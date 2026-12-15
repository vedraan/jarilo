# Jarilo

A self-maintaining semantic memory layer for Claude Code. Stores, searches, and auto-consolidates memories so relevant context is injected into every session — no manual CLAUDE.md maintenance needed.

Everything runs locally: Qdrant for vectors, Redis for session cache + link graph, Ollama for embeddings (CPU by default, GPU optional). Named after the Slavic god of spring and renewal — memory that renews itself each cycle.

**Status.** Version 0.6.0. In daily single-user use with Claude Code on Linux (including WSL2). Team mode —
several people on one gateway, each with private memory and a shared team space — is built and
tested end to end, and has not yet been run by a real team. What it does not do is listed
under [Known limits](#known-limits-and-what-was-decided-against).

**Requirements.** Docker with Compose, Node.js (developed and tested on v23; v20 or newer should
work), `jq`, and the Claude Code CLI.

## Setup

```bash
git clone https://github.com/vedraan/jarilo.git && cd jarilo

# Install and build
npm install
npm run build

# Give Qdrant and Redis passwords (writes .env and ~/.jarilo/stores.json; starts nothing)
npm run stores:secure

# Start infrastructure (CPU-only by default; image versions are pinned)
docker compose up -d

# Pull the embedding model (first time only)
docker compose exec ollama ollama pull nomic-embed-text

# Register the hooks and the behavioral directive with Claude Code
npm run install:host -- <your-name>     # the name is optional
```

`npm run stores:secure` comes before the first `docker compose up -d` because a
published loopback port keeps other machines out and, on plain Linux, containers,
but on Docker Desktop (Windows with WSL2, macOS) every container reaches the
host's loopback, so the passwords are what keeps a container out of your memory.
Created after the first start, they cost a recreate of two containers instead (see
[Port lockdown and store passwords](#port-lockdown-and-store-passwords)). Without
it the stores run without a password, as before, and `npm run doctor` warns.

The checkout can live anywhere: the hooks find it from their own location. For
NVIDIA GPU acceleration add the override file — see [Infrastructure](#infrastructure).
Running the gateway in a container instead of on the host: see
[Run the gateway in a container](#run-the-gateway-in-a-container). An install on
0.5.0 that is being upgraded: see [Upgrading to 0.6.0](#upgrading-to-060).

## Claude Code integration

Jarilo runs as an MCP server over stdio. Register it once, for every session
(`npm run install:host` prints this command with the real path filled in):

```bash
claude mcp add jarilo --scope user -- node /absolute/path/to/jarilo/dist/mcp/server.js
```

Auto-allow the tools in **~/.claude/settings.json**:
```json
{
  "permissions": {
    "allow": [
      "mcp__jarilo__memory_load",
      "mcp__jarilo__memory_save",
      "mcp__jarilo__memory_search",
      "mcp__jarilo__memory_consolidate",
      "mcp__jarilo__memory_episodes",
      "mcp__jarilo__memory_link",
      "mcp__jarilo__memory_timeline",
      "mcp__jarilo__memory_reflect",
      "mcp__jarilo__memory_intuition",
      "mcp__jarilo__memory_goal",
      "mcp__jarilo__memory_pattern",
      "mcp__jarilo__memory_share",
      "mcp__jarilo__memory_unshare"
    ]
  }
}
```

Restart Claude Code after adding the config.

`npm start` runs the same server by hand (what Claude Code spawns), and `npm run dev`
runs it from source under `tsx watch`.

## Session memory, host and container

Memory arrives before the model reads the first prompt. A `UserPromptSubmit` hook
fetches the context window and injects it — the same mechanism on the host and
inside every sandbox container, differing only in where the project name comes
from and how it reaches the store.

What gets injected is a **compact view** that fits, and the full context goes to
a file the injected head names.

### Why a compact view and a file

Claude Code delivers an injected `additionalContext` whole only up to **10,000
bytes** — measured exactly, not estimated: inline at 10,000, persisted with a
~2.3 KB preview at 10,001. Re-derive it any time with
`node src/tests/measure-inline-threshold.mjs`; the measured results are under
“If the CLI changes the inline limit” below.

A real context window here runs to 24–45 KB (measured 2026-12-12), and before
v0.3.6 every injection was delivering roughly a tenth of itself, and the tenth that arrived was the head:
priming and the first core memory. Everything the injection existed to
guarantee — the behavioral directive, Active Goals, Session Prompts — sat at the
*end* of the full rendering, which is exactly where the cut falls. The surviving
fragment then told the model not to call `memory_load`. That is the
model-compliance dependency v0.3.4 removed, reappearing one layer down.

So one retrieval pass now produces two renderings:

| | Where it goes | What it carries |
|---|---|---|
| **compact** | injected inline, ≤ `JARILO_COMPACT_BUDGET` (default 8000 bytes) | priming, a 3-line directive, Active Goals, stalled goals, Session Prompts — then core memories, the newest episode and relevant context while they fit |
| **full** | `<tmp>/jarilo-<uid>/jarilo-injected-<session>.context`, named in the framing line | exactly what `buildContextWindow` has always produced, byte for byte |

The compact ordering is inverted on purpose: the sections that drive behaviour
lead, and the ones that can be read from the file follow. Sections 1–5 are kept
even if they overrun the budget — being over costs the tail, and the tail is
what those sections used to be. Goal lines trim their content but never their
`goalId`: without it the model creates a near-duplicate instead of updating the
goal in front of it.

The file is written with write-then-rename, since the model may open it at any
moment after the prompt lands. It rides the `jarilo-injected-` family so
v0.3.5's sweep pruning already covers it. If it cannot be written, the compact
view is injected anyway and the framing says so. The family lives in a directory
of its own per user: see [Where a session's files are](#where-a-sessions-files-are).

Store maintenance no longer runs on this path. `buildContextWindow`'s opening
promote+prune belongs to `consolidateSession` at the end of the pipeline; since
v0.3.5 releases the marker per session half, injection happens at every
compaction and resume, and paying for maintenance there means paying for it in
front of the user, repeatedly. `memory_load` called deliberately still
consolidates.

| Aspect | Host session | Container session |
|---|---|---|
| Read injection | `UserPromptSubmit` hook → first prompt of the session | identical |
| Hook implementation | `src/hooks/inject-context.mjs`, ONE file | the same file, copied in by the installer |
| Retrieval query | the first prompt's text, truncated to 500 chars | identical |
| Once-per-session guard | marker file keyed by `session_id` | identical |
| Marker release | `inject-context.mjs --release`: from a `SessionStart` entry, and run by the capture hook at PreCompact/SessionEnd | the same, from the copy installed as `jarilo-inject.mjs` |
| Failure policy | fail open: an in-band unavailability marker, one stderr line, exit 0 | identical |
| Behavioral directives | `src/hooks/jarilo-directive.md`, written into global `~/.claude/CLAUDE.md` by `install-host.sh` | the same file, written in by the container installer |
| Write capture | SessionEnd/PreCompact → queue + extractor (local) | SessionEnd/PreCompact → POST /ingest → same queue + extractor |
| Pipeline self-exclusion | `JARILO_PIPELINE=1` short-circuits both hooks | identical |
| **Timeout category** (allowed diff) | `timeout (<stage>)`, naming the stage in flight | `timeout` |
| **Project source** (allowed diff) | hook payload `cwd` via `projectNameFromPath()` | `X-Jarilo-Project` from the registration, then `JARILO_PROJECT`; without the registration's header the hook also sends [the session directory](#the-session-directory), and the gateway works the name out |
| **Transport** (unavoidable diff) | dynamic import of one module of `dist`, `hooks/inject-local.js` — a direct library call | JSON-RPC to the gateway's `/mcp` |
| **Compact budget source** (allowed diff) | `JARILO_COMPACT_BUDGET` read by the hook | read by the **gateway** process, not the container — a container's own value has no effect |

Register it on the host with the host installer:

```bash
npm run install:host -- <your-name>
```

It merges FOUR hook entries into `~/.claude/settings.json` — SessionEnd and
PreCompact run `src/hooks/capture-session.sh`, UserPromptSubmit runs
`src/hooks/inject-context.mjs --mode local`, and SessionStart runs the same file
with `--release` (see [Marker lifecycle](#marker-lifecycle)) — and writes the
directive block into `~/.claude/CLAUDE.md` between `<!-- jarilo:begin -->` /
`<!-- jarilo:end -->` markers. The hook delivers memory; the directive tells the
model what to do with it, including warning you when it is missing.

The optional name is who that warning refers to. It replaces `{{operator}}` in
the directive and is recorded as `operatorName` in `~/.jarilo/config.json`, where
the host hook reads it. `JARILO_OPERATOR_NAME` overrides the file; with neither,
the text says "the user".

Re-running is safe: entries that are already correct are left alone, entries from
an older install or another checkout location are corrected in place, and nothing
outside the hook entries and the marked block is touched. A checkout under your
home directory is referenced as `$HOME/…`, anything else by absolute path.
`CLAUDE_CONFIG_DIR` is honoured.

Both files are validated before either is written, and each is written whole,
keeping its mode. A symlink is written through, also one whose target does not
exist yet. A read-only file is not replaced: the installer refuses with `EACCES`,
before writing anything. A file that is a mount point, or in a place where no
temporary file can be created beside it, is written in place.

**After upgrading the repo, re-run the installers** — `npm run install:host` on
the host, `npm run install:client` on a [client machine](#join-a-team), and
`src/hooks/install-sandbox-capture.sh <container>` for every live container and
every user in it — then restart running sessions. Nothing in the build does it for you: the
directive block and a container's hook files stay whatever they were given, so an
un-reinstalled container silently goes on behaving like the version you just
replaced. On a gateway, `npm run doctor` lists the clients whose hooks are behind
(see [Hook versions](#hook-versions)).

Before an installer is re-run for the `SessionStart` entry: a host's or a
client's entries point into the checkout, so the capture hooks release through
`--release` as soon as the code is updated, and PreCompact and SessionEnd release
as before. What is missing is the release at session start, so a session that was
killed and then resumed gets no memory until the six-hour idle limit. A container
holds copies of the hooks and keeps all of its old behaviour.

The container side is one command as well — see
[Register it in each container](#register-it-in-each-container). All the
installers run the same merge script, `src/hooks/install-merge.cjs`, so the
host's block and a container's cannot drift.

### Why a hook and not an instruction

Because instructions are not a mechanism. v0.3.3 delivered the MCP server's
`instructions` to a container correctly — 2,055 characters, verified at
`initialize` — and the first real session there called no jarilo tool at all.
Host sessions only loaded memory because the user's global `CLAUDE.md` told them
to, which is model compliance wearing a mechanism's clothes. This is the
write-starvation lesson (six months, zero voluntary `memory_save` calls) applied
to reads: the read now happens in a process that has no choice about it.

With one honest qualification since v0.3.6: what arrives *inline* without the
model choosing anything is the compact head — priming, the directive, goals,
session prompts, and as much topical memory as the budget holds. Getting the
rest means reading the file the framing line names, which is a choice. The trade
is deliberate: before, the sections that drive behaviour were the ones always
cut, and now they are the ones guaranteed. What sits behind the file is depth,
not instruction. Whether the file is actually read is recorded as `prev_read` in
`~/.jarilo/pipeline.log`, because that assumption deserves measuring rather than
asserting.

So nothing asks for a `memory_load` at session start any more — not the server
`instructions`, not the tool description, not either `CLAUDE.md`. Asking would
double-load: two copies of the same context, two consolidations. `memory_load`
remains the mid-session path, for a different or deeper query than the first
prompt, and the manual fallback when the injected context is an unavailability marker.

### What it guarantees

- **Once per session half.** The marker is claimed with `open(…, 'wx')` before
  the fetch, so the check and the claim are one syscall and two prompts racing a
  slow fetch cannot both inject. The run that injects never releases it — a failed
  injection that cleared its own marker would retry on every subsequent prompt,
  turning "Qdrant is down" into a 20 s stall per message. See
  [Marker lifecycle](#marker-lifecycle) for what does release it.
- **Fail open, and say so.** Store down, gateway unreachable, token rotated,
  malformed response, a tool-level `isError`, 20 s elapsed: the session is handed
  an in-band marker instead of memory, with one line on stderr carrying the full
  detail, and exit 0 throughout. A failing `UserPromptSubmit` hook blocks the
  user's prompt, so nothing here can fail loudly enough to matter.

  ```
  [Jarilo memory unavailable — store error. The memory store could not be reached;
  offer `cd ~/jarilo && docker compose up -d`. Warn the user, and use memory_load as
  the manual fallback once it is back.]
  ```

  The path is the checkout the hook file sits in (`JARILO_REPO` overrides it), and
  "the user" is replaced by the operator name when one was given to the installer.
  A container has no checkout to name, so there the remedy says
  `<the Jarilo checkout on the host>` instead of a path.

  v0.3.4 injected nothing and left only the stderr line, which made "the store is
  down" indistinguishable from "this session just started" and left the model to
  notice an absence — model compliance, the very thing this hook exists to
  replace.

  Only a short category is ever shown, never the raw error: messages carry host
  paths and stack fragments, and this string crosses into container sessions.
  Each category carries the remedy that fixes *its* fault, because classifying
  the symptom and then printing one cure sends the operator to the wrong place — most
  wrongly in a container, which has no repo to run `docker compose` in:

  | Category | What it means | What it says to do |
  |---|---|---|
  | `store error` | Qdrant / Redis / Ollama is not answering, or the answer was malformed | `docker compose up -d` |
  | `store credentials` | a store answered and refused the password this process holds, or `stores.json` cannot be used | in this order: `docker compose up -d` if the secrets were just changed; restart this session, and a running gateway, if it is older than that; `npm run stores:secure` if `stores.json` is gone |
  | `build error` | `dist` is missing or an export moved | `npm run build` |
  | `gateway unreachable` | the gateway is not answering; it runs on the **host** | start it on the host |
  | `gateway busy` | the gateway answered 429 or 503 | nothing; it is overloaded or starting |
  | `gateway response too large` | the answer passed 2 MB, which the hook does not read | check what the registration points at |
  | `gateway HTTP <n>` | the gateway refused the request | the token or registration is stale |
  | `gateway too old` | the hook asked for external memories to be left out (see [Sessions without permission prompts](#sessions-without-permission-prompts)) and the gateway could not confirm it did | update the gateway's checkout on the host, build and restart it, or rebuild its image; nothing is injected meanwhile |
  | `registration` | this session's `jarilo` MCP entry is incomplete | re-run `claude mcp add` or the installer |
  | `session files` | the directory for this session's files is a symlink, another user's, or open to group or others | remove it (as root if it is someone else's); the next prompt makes it again |
  | `session directory` | that directory could not be made at all (the temporary directory is missing, read-only or full) | make the temporary directory exist and be writable for this user; nothing is to be removed |
  | `timeout` | nothing answered within 20 s (gateway mode) | starting up, or overloaded |
  | `timeout (import)`, `timeout (store)`, `timeout (gather)` | local mode: that stage was in flight when the 20 s ran out | starting up, or overloaded |
  | `timeout (embed)` | local mode: the query embedding never came back | the model was likely cold or unloaded; [keep it loaded](#keep-the-embedding-model-loaded) |

  A local fetch runs four stages under the one 20 s budget: `import` (dist),
  `store` (`ensureCollection`), `embed` (the first query embedding) and `gather`
  (retrieval and rendering). No stage has a deadline of its own, so naming a
  stall costs nothing; a slow cold load that fits in the budget still succeeds.
  `build error` is also what a stale local build says when it cannot confirm that
  it left external memories out. In a session that does leave them out, every
  marker, these included, tells the model NOT to call `memory_load` instead of
  offering it as the fallback, because its ordinary answer holds exactly what was
  to be spared.

  `~/.jarilo/pipeline.log` carries the same information as names and
  milliseconds: `status=ok` lines end in
  `t_import=<ms> t_store=<ms> t_embed=<ms> t_gather=<ms>`, and `status=failed`
  lines end in `stage=<stage>` plus the timings of the stages that finished.
  `t_gather` excludes `t_embed`, so the four add up to the fetch. The stage is
  audited for every failure, but only a timeout puts it in the category, so a
  refused embed reads `category="store error" … stage=embed`. Gateway mode keeps
  the bare categories: its server already logs each tool call it serves.

  In gateway mode the hook asks a busy gateway once more, inside the same 20 s,
  when the answer's `Retry-After` is 3 seconds or less (none counts as 2). It
  never follows a redirect, and keeps at most 200 patterns from a gateway.

  Two silences remain, both deliberate and both identical in either mode: a
  container that was never registered, and a successful fetch that returned
  nothing. A registration that exists but cannot be used says so.
- **The pipeline does not inject into itself.** `runHeadless()` stamps
  `JARILO_PIPELINE=1` on every `claude -p` child, and every hook exits 0 the
  moment it sees it. Without that, every extraction prompt would arrive with the
  memory context prepended and a consolidation run per LLM call, and SessionEnd
  would queue the extractor's own session.
Diagnostics go to stderr, never stdout — stdout is the injection channel, so
anything written there becomes context the model believes it was handed. The one
exception is the unavailability marker above, which is on stdout precisely
because it has to be read. In local mode each attempt also appends a line to
`~/.jarilo/pipeline.log` (`inject status=ok chars=…` / `status=failed
category=…`), so "did memory load this week?" is answerable without anyone
having watched. A container has nowhere useful to write that, and the host-side
gateway already logs every `memory_load` it serves, so in a sandbox the in-band
marker is the only channel.

### Marker lifecycle

The claim is per session *half* — one stretch of a conversation that shares an
injected context. A compaction ends a half, and so does the session itself: both
destroy the context, and `/clear` and a resume reach the hooks the same way
(`SessionEnd` fires with `reason` among `clear`, `resume`, `logout`,
`prompt_input_exit`, `other`). A model switch does not end a half — it has its
own events and leaves the context alone. These release the claim:

| Released by | When | Covers |
|---|---|---|
| the `SessionStart` hook entry (no matcher) | every start: `startup`, `resume`, `clear`, `compact` | a resumed session, whether or not the previous one ended cleanly |
| `capture-session.sh` / `sandbox-capture.mjs` | `PreCompact` | the post-compaction half of a long session re-injects on its next prompt |
| the same two hooks | `SessionEnd` | a later `--resume` or `-c`, which reuses the session id, re-injects on its first prompt |
| `claimSession`'s TTL | a marker older than `JARILO_INJECT_TTL_MS` (default 6 h) | a session that none of the above released |

The release is one piece of code, `inject-context.mjs --release`, and it is the
only hook that names these files. It reads the hook payload on stdin, needs no
`--mode`, no store and no build, prints nothing on stdout and always exits 0. It
removes the session's marker, `.context`, `.patterns`, `.fired` and `.reclaim`,
and it does nothing under `JARILO_PIPELINE=1` — a pipeline child claimed nothing
and must not free the marker of the session that spawned it — or when the payload
names no valid session id, checked against a narrow character class because a
filename is built out of it and then removed. The capture hooks run it *before*
their transcript check, since a session with no transcript still had memory
injected. In a container they find it under its installed name,
`jarilo-inject.mjs`. `capture-session.sh` still needs `jq` to reach that point;
without it the `SessionStart` entry is the cover.

Measured with Claude Code 2.1.346, headless (`-p`): `SessionStart` fires before
the first `UserPromptSubmit`, with `source=startup` on a new session and
`source=resume` on `--resume`, and that prompt waits for the hook to finish
(checked with a 4 s hook). `/compact` gives `PreCompact` (`trigger=manual`) and
then `SessionStart` `source=compact` under the same session id. `/clear` gives
`SessionEnd` (`reason=clear`) for the old id and then `SessionStart`
`source=clear` under a new one. One automatic compaction was observed, on Claude
Code 2.1.346, 2026-12-15, in a long background session: it was prepared while the
session went on. The capture ran and the marker was gone at 17:54, the next prompt
injected again, and the compaction took effect at 18:39:34 (`compact_boundary`),
when the marker was released a second time. So one automatic compaction can cost
one extra injection; nothing is lost. That `PreCompact` fired at the start is
inferred from the capture run and the marker, not observed directly. NOT measured:
interactive sessions, any other automatic compaction, a resume after a killed
session, and a real container.

The TTL reclaim does not unlink the marker and create it again: that pair is not
atomic, and the loser's unlink would destroy the winner's fresh claim. Instead the
right to reclaim is taken with `wx` on a separate `<marker>.reclaim` file, the
marker's staleness is checked again under it, and its mtime is refreshed, so the
marker is never momentarily absent. Of two prompts that both judge a marker stale,
one reclaims it. A marker that cannot be read, or a reclaim right that cannot be
taken, counts as "claimed" — failing to re-inject costs a session its memory,
while acting on a file in an unknown state is worse.

The TTL measures **idleness, not age**: every prompt that finds the marker
already claimed refreshes its mtime, so only a session nobody is using goes
stale. Measuring age instead meant a session open past six hours without a
compaction reclaimed its own marker and re-injected mid-session — a duplicate
context block plus a second promote+prune. That happened, nine hours into the
session that wrote this.

What dead sessions leave is removed in two places. `extract.js --sweep` prunes
markers past the state-retention window, alongside state files and ingested
transcripts. That runs on the host and reads its own tmpdir, so nothing inside a
container ever would; therefore `--release`, after releasing its own session,
also looks once through the session directory (below) and removes every
`jarilo-injected-*` family whose marker has not been modified for 7 days, and
every file without a marker that is itself older than 7 days. All of that is
residue only; the TTL is what handles correctness.

### Where a session's files are

The hook keeps a session's files — the marker, `.context`, `.patterns` and
`.fired` — in `<temporary directory>/jarilo-<uid>/`, made 0700; the files in it are
0600 whatever the umask, and the framing line names the `.context` path there.
Where the platform has no uid (Windows) the temporary directory itself is used, as
before.

The top level of the temporary directory is shared and sticky, so it is not used:
another user could create a session's file there first, and the owner could neither
remove it nor tell it from their own. That cannot happen on a laptop with one
account. It can in a container several people use, which is why this was changed
in 0.6.0. The names `jarilo-<uid>` in the temporary directory are visible to every
user; the session ids, which used to be, are inside it.

The hook uses the directory only if `lstat` says it is a real directory (not a
symlink), owned by the running user, with no access for group or others. If it is
not, nothing in it is read or written, the session is not claimed, and **every
prompt** gets the in-band marker `session files`, naming the directory: the
operator removes it (as root, if it belongs to someone else) and the next prompt
makes it again. If the directory cannot be created at all — the temporary directory
is missing, read-only or full — the marker is `session directory` instead and gives
the error code; the cure there is to make the temporary directory writable, not to
remove anything.

`--release`, the hook's residue pass and the extractor's sweep also remove this
user's own leftovers at the old place (the top level of the temporary directory),
and never a file of another uid, also when run as root. `memory_intuition` reads
`.fired` from the new directory, only if it is usable.

What this does not protect against: root in the container, and any user who can
become root, can read every user's session files. The directory is not a
boundary against the user's own other processes either.

### If the CLI changes the inline limit

Nothing detects it automatically: the system would quietly go back to delivering
a ~2.3 KB preview. Two things limit the damage. The compact rendering leads with
the sections that survive even a 2.3 KB cut, which is the real insurance — the
pre-v0.3.6 ordering put them last, which is why the old failure was total. And
the hook now writes one stderr line plus `bytes=` in the audit log whenever an
injection exceeds 10,000 bytes, so going over is visible rather than silent.

When it does change: re-run `node src/tests/measure-inline-threshold.mjs`,
update the measured-limit note below, and set `JARILO_COMPACT_BUDGET` to the new
limit × 0.8.

Measured 2026-10-07 on CLI 2.1.292: payloads up to and including **exactly
10,000 bytes** arrive inline and whole; from 10,001 bytes the CLI persists the
payload to a file of its own and the model receives a ~2,300-byte preview,
regardless of how far past the limit the payload went. (The full size ladder
lived in SPEC-v0.3.6.md, now in git history.)


## Pattern tripwires

Recurring self-defeating phrasings in your own prompts — the rationalization that
comes just before an avoidable detour — can be defined as **patterns**. When a
prompt matches one, the inject hook adds a one-line signal to that prompt's
context. **Jarilo raises the flag; the assistant decides what to do with it.**
There are no scripted lectures, no automatic goal updates and no sentiment
analysis. The flag is the whole intervention.

### Data model

A pattern is an ordinary memory tagged `pattern:active` or `pattern:muted`, the
same lifecycle convention goals use. It is created and edited at runtime through
`memory_pattern`, never in code:

| Field | Limits | Notes |
|---|---|---|
| `name` | `/^[a-z0-9-]{3,32}$/`, unique, immutable | The public handle, and the only part of a pattern that logs and audit lines carry |
| `description` | required | The memory's own content and vector, so `memory_search` finds a pattern like anything else |
| `cues` | 1–12, 4–120 chars each | A phrase matches case-insensitively at word boundaries. `/regex/` or `/regex/i` is a regex, compiled at save. Other flags, invalid regexes, regexes that match the empty string, and regexes with nested repetition or backreferences are refused |
| `reaction` | one line, ≤ 200 chars | What the signal tells the assistant to do |
| `exemplars` | 0–4, ≤ 300 chars | Tier-2 anchors, embedded at save with the document prefix |
| `links` | 0–8 memory ids | Reading pointers. They are not validated against the store, so a pattern outlives any one memory |

`memory_pattern` actions are `create`, `update` (partial, by `patternId` or
`name`, re-embedding only what changed), `mute` / `unmute` (a tag swap that keeps
every field) and `list`. `list` shows names, counts and fires this week. It shows
cues only with `verbose: true`. Patterns carry no `project:` tag unless you pass
one (a name that is not a valid project name is ignored), because they are about
the person and not a repo; such a pattern is detected in every project. One
created in a [private project](#private-projects)'s session belongs to that
project.

Automatic machinery must not lose, crowd or rewrite a pattern. Patterns are
therefore long-tier and exempt from pruning. They are kept out of Core Memories,
dedup and arbitration neighbours, so no pipeline UPDATE or DELETE can disarm one.
`memory_save` and `memory_consolidate` refuse to supersede a pattern, and
`memory_goal` refuses a pattern's id; `memory_pattern update` is the only way to
change one. The `pattern:*` tags are reserved, and they are stripped from any
memory that is not a pattern. Their content is redacted from the store's log
line.

### Detection

The active patterns travel to the hook as a **snapshot**. The snapshot is the
third part of the `memory_load` bundle, and it is written beside the marker as
`<marker>.patterns` by write-then-rename at mode 0600. **Edits take effect at the
next injection**, which means the next session half, like everything else the
injection delivers.

- **Tier 1, lexical, every prompt.** It runs on the injection prompt too, after
  the snapshot is written. It reads `<marker>.patterns` and `<marker>.fired` and
  nothing else: no store, no embedding, no network, asserted in the test suite by
  a preload probe. Only the first 4,000 code points of a prompt are matched. Typed
  text leads, and pasted logs are where a cue would match by accident. Regex cues
  run in one sandboxed pass that a 50 ms timeout can interrupt. A cue that runs
  out of time is skipped on that prompt, noted on stderr and audited as
  `status=timeout`, and the other cues still run. All the regex cues of one prompt
  together get 150 ms; those not reached are left untried. A maximum snapshot of 12
  patterns with 12 cues each costs about 5 ms on a 4,000-character prompt.
- **Tier 2, semantic, optional.** It runs only when set to `1` or `audit` (see
  [Audit mode](#audit-mode)), only in `--mode local`, only when tier 1 missed,
  and only for prompts of at least 80 characters. The prompt head is embedded and
  compared by cosine with each pattern's exemplar vectors. It fires at `JARILO_PATTERN_THRESHOLD`
  (default 0.80). Every score in [0.60, 0.95] is audited, so the threshold is
  tuned from data. Any embed failure skips tier 2 silently.

No LLM call is ever made on the prompt path.

### Audit mode

Two months of real use produced zero fires, so the semantic tier can run without
signalling. The audit runs first, and the decision — widen the cues, keep tier 2,
or cut the feature — follows it.

Tier 2 has three settings: `1` (live), `audit`, and anything else or absent
(off). `JARILO_PATTERN_SEMANTIC` wins whenever it is set, also to an empty
string; a value such as `0` is off and does not fall back to the file. Otherwise
it is `patternSemantic` in `~/.jarilo/config.json`:

```json
{ "patternSemantic": "audit" }
```

Audit mode has the same conditions, embed, time bound and scoring as live. It
never emits a signal, never writes `.fired` and never changes what is injected,
and tier 1 is unaffected. The embed still costs up to 1.5 s on a qualifying
prompt. Each tier-2 score line in `~/.jarilo/pipeline.log` ends in
`mode=audit|live would_fire=0|1`, and audit mode logs a would-be fire even
outside [0.60, 0.95]. `would_fire=1` counts run higher than the signals live mode
would send: live signals one pattern per prompt and each pattern once per session
half, while audit counts every pattern over the threshold on every prompt.

```bash
npm run patterns:report               # the last 30 days
npm run patterns:report -- --days 7
```

The report reads only `pipeline.log` and prints pattern names and numbers:
tier-1 fires, tier-2 score counts with minimum, median and maximum, live tier-2
fires, and the fires recorded at session capture. Engagement is stored on
episodes, not in the log, so it is not in the report.

On a later prompt the two file reads stay two. A third, of `config.json`, happens
only when the variable is unset, tier 1 missed, the prompt is 80 characters or
more and an unfired pattern has exemplar vectors.

### Caps

- At most **one signal per prompt**. When two patterns match, the earlier-created
  one wins, so snapshot order is the tiebreak.
- Each pattern signals at most **once per session half**. The fire is recorded in
  `<marker>.fired` before the signal is emitted, and a fire that cannot be
  recorded is not emitted.
- A signal is at most **400 bytes**, enforced in code. The reaction is shortened
  first, and the name is never cut:

  ```
  [Jarilo pattern signal — "<name>": matched "<cue, ≤60 chars>". <reaction>. Linked: <≤2 ids>.]
  ```

  On the injection prompt the signal is appended after the compact view, and
  nothing follows it. A configured `JARILO_COMPACT_BUDGET` reserves room for it.
- **Kill switch:** `JARILO_PATTERN_NAG=0` turns the signal off, and the audit
  with it, since detection does not run. The snapshot is still written, because
  the switch is for the signal and not the data.

### Feedback, strictly observational

The capture pipeline's slicer keeps signal lines from hook-context attachments as
`SYSTEM NOTE`s, and takes nothing else from those attachments. When notes are
present, the extractor reports whether the conversation engaged with each
signalled pattern. Names that were not signalled are dropped in code, and so is
any extracted fact or proposed goal that names a signalled pattern or quotes a
signal: a tripwire causes no write beyond its own `.fired` file. The result
lands on the episode as `patternOutcomes`, an optional field that is absent on
older episodes and on sessions where nothing fired. Session Prompts then carries
one bare count for the last seven days:

```
- Pattern signals (7d): <name> fired N×, engaged M×; <name> fired N×, engaged M×
```

The counts are recorded fires. A session the extractor judges too trivial for an
episode keeps no outcomes.

`memory_intuition` names the patterns that fired in the current session half and
over the last seven days. The "this session half" list comes from the stdio
server's `CLAUDE_CODE_SESSION_ID`, which is fixed when the server starts, so after
`/clear` it can be empty.

### Privacy posture

Patterns are personal data. This repository holds none: the spec, code, tests and
the detection corpus use invented `example-*` patterns only. Real patterns exist
only as data in the store, with the same backup story as every other memory. Logs
and audit lines carry pattern **names** and cue **indices**, never cue text,
reactions, descriptions or the prompt. The snapshot and fired files are mode 0600
and are released with the marker.

### Host and container

| | Host (`--mode local`) | Container (`--mode gateway`) |
|---|---|---|
| Snapshot | From dist, in process | Third part of the gateway's bundle |
| Tier 1 | Yes | Yes, identical output from the same snapshot |
| Tier 2 | When set to `1` or `audit` | **Never.** The container has no Ollama route; see [Known limits](#known-limits-and-what-was-decided-against) |
| Audit lines | `~/.jarilo/pipeline.log` | None |
| `memory_intuition` "this session half" | Yes, via `CLAUDE_CODE_SESSION_ID` | No; the 7-day view only |

### Upgrading to v0.4

1. **Host:** run `npm run build`. A stale dist injects normally but sends no
   snapshot, so detection stays off and one stderr note says so. Reconnect `/mcp`
   in open sessions so `memory_pattern` appears.
2. **Gateway:** rebuild and **restart** it. Until then, containers get two-part
   bundles, which inject normally with detection off.
3. **Containers:** re-run `src/hooks/install-sandbox-capture.sh <container>`
   in each container. It updates both hooks together, which matters, because only
   the new capture hook releases `.patterns` and `.fired`. An old container hook
   ignores the third part and keeps working as before, with no detection.

To check that detection is on, read the host's `inject status=ok` lines in
`~/.jarilo/pipeline.log`. They end in `patterns=<n>`, or `patterns=absent` when a
stale build or an old gateway left detection off.


## How it works

### Memory tiers

| Tier | Scope | Cached in Redis | Leaves the store, unused | Example |
|------|-------|-----------------|--------------------------|---------|
| `short` | Session | 1 day | after about 9 to 15 days | "Currently debugging the race condition" |
| `mid` | Project | 2 weeks | after about 90 to 145 days | "Auth module uses JWT, not sessions" |
| `long` | Persistent | no expiry | after years | "User prefers TypeScript, short answers" |

The Redis lifetimes are those of a cache entry. A memory leaves the store by
decay (`src/memory/decay.ts`): the days above count from the last time it was
shown or accessed, for an importance of 0.3 to 0.9. One that has been accessed
twice or more is not removed by age; a [state fact](#state-facts) is the
exception.

### Lifecycle

1. **Session start** — `memory_load` retrieves relevant memories via multi-hop retrieval (vector search + link graph), injects recent session episodes with mood/turning points, goals, and intuition signals
2. **Session end** — the capture hook queues the transcript; the background pipeline extracts facts, arbitrates ADD/UPDATE/DELETE/NOOP against what is already stored, writes an episode, promotes and prunes (see "Capture pipeline" below)
3. **Anytime** — `memory_save` / `memory_goal` for deliberate manual writes; a near-duplicate save returns the existing memory's id with instructions to re-call with `supersedes`

### Context window (injected at session start)

| Section | Content | Max items |
|---------|---------|-----------|
| Core Memories | Pinned long-tier, high importance (goals excluded — they have their own section) | 5 |
| Recent Sessions | Episode narratives with mood, decisions, turning points, surprises; age-labelled past 14 days | 3 |
| Relevant Context | Direct vector search hits, ranked by vector score | 20 |
| Related (via links) | Discovered through associative graph | 10 |
| Intuition Signals | Relative retrieval confidence, familiarity, project-scoped fading topics | as needed |
| Active Goals | This project's (and untagged) active goals, with goalIds and progress staleness; a goal the session cannot change reads `(read-only here)` and has neither | all |
| Other Projects — Stalled Goals | Cross-project accountability: goals elsewhere with 7+ idle days | 5 |
| Session Prompts | Accountability nags (local + the two stalest cross-project), mood continuity, and the 7-day pattern-signal count when anything fired | as needed |

### Key mechanics

- **Embeddings**: Ollama `nomic-embed-text` (768-dim), fully local, serialized via mutex (~20ms/call on GPU, 50–200 ms on CPU)
- **Search**: Multi-hop retrieval — vector search + link graph traversal + composite ranking (2ms/query at 5K+)
- **Decay**: Exponential decay per tier, reinforced by access frequency
- **Deduplication**: Memories with cosine similarity > 0.87 are skipped on save (tighter threshold catches rephrases)
- **Promotion**: Short-term memories accessed 5+ times with high importance get promoted; a
  [state fact](#state-facts) never is
- **Episodes**: Session narratives with mood, turning points, and surprises — "what happened?" recall
- **Links**: Typed associations (related_to, contradicts, elaborates, etc.) stored in Redis sorted sets
- **Intuition**: Relative confidence thresholds adapt to collection size via baseline comparison
- **Reflection**: Metacognition — detects contradictions (two-tier: structural signal + high similarity), stale clusters, orphans

### Measuring retrieval, the thresholds and extraction

```bash
npm run eval -- [retrieval|pairs|extraction|all] [--set <dir>] [--save]
```

It scores the system against a labelled set, so that a change to a similarity
threshold, to retrieval or to the extraction prompt has a number before and after.
The default is every part whose input file exists, and the default set directory
is `~/.jarilo/eval`. It needs a built `dist`, the stores and the embedding model.
**The set is personal** — it is built from a real store — so it stays outside the
repository. **The command never writes to the store**: no payload field, access
count, "last shown" date or record of who was shown what changes. Query and
memory text appear on stdout and in no log.

| Input | One case | What is scored |
|---|---|---|
| `queries.jsonl` | `{"query": "…", "project": "<name>" or null, "expect": ["<memory id>"], "note": "optional"}` | where the expected ids rank in "relevant context" (at most 20): recall@5/@10/@20, mean reciprocal rank |
| `pairs.jsonl` | `{"a": {"text": "…"} or {"id": "<memory id>"}, "b": …, "label": "same\|related\|contradicts\|unrelated"}` | what every threshold from 0.60 to 0.95 would catch, merge or link |
| `extraction/*.json` | `{"transcript": "<.jsonl path>", "expect": ["…"], "forbid": ["…"], "project": "optional", "note": "optional"}` | the pipeline's extraction call(s) alone; a fact matches a labelled line at cosine 0.80 or more |

The extraction part calls a model and says how many calls it will make first. It
leaves out the active goals list and the later filters, and stores nothing.
`--save` writes numbers and ids, no text, to `<set>/results/`, and later runs
print how each headline number changed.

**First measurement, 2026-12-12.** Its limits first: a model labelled the set and
nobody reviewed it, and it is small — 120 pairs, 12 queries, 5 transcripts.

| Measured | Result |
|---|---|
| Duplicate threshold, 0.87 in use | catches 11 of 11 `same` pairs and merges 5 of 109 others; at 0.86, 10 others; from 0.91 duplicates are missed |
| Auto-link threshold, 0.70 in use | links 48 of 48 `related`/`same` pairs, and 18 of 63 `unrelated` ones |
| Contradiction band, 0.65–0.85 | holds 3 of 9 labelled contradictions and 57 of 111 other pairs; 6 of the 9 contradictions score 0.85 or more |
| Retrieval, 12 cases | recall@5 0.33, @10 0.52, @20 0.79 |
| Extraction, before the day's prompt changes | 21 and 20 of 36 expected facts matched at 0.80 in two runs; 55 facts extracted and 0 of 14 forbidden lines in the first |
| Extraction, after them | 17, 17, 16, 16 and 15 of 36 in five runs; 50 to 60 facts a run |

The three thresholds stay as they are: this set gives no clear reason to move
them. And similarity alone does not find contradictions.

The prompt changes between the two extraction rows are the
[state](#state-facts) flag with its strict definition, the rule that a moment with
both a result and something pending is written as two facts, the rule "record only
where it ended", and [goal proposals](#goals-stated-in-conversation). The five
transcripts are the same. The two ranges do not overlap, though about as many
facts are extracted as before. A line-by-line reading of five expected lines that
went missing found none whose content is no longer extracted: three are still
there, reworded or folded into a longer fact, and score 0.77 to 0.79 against the
0.80 bar, and two matched again on a fresh run. The drop coincides with the
tightened state definition and the two-facts rule; which of the two moves the
wording was not separated. A forbidden line is now matched in some runs (one in
each of three runs, not always the same line), by topic overlap rather than by the
status the line forbids.

So the extraction figure measures wording against a fixed bar as much as it
measures what is remembered. A change of a few points in it is a reason to read
the misses (`npm run eval -- extraction` prints them), not a verdict, and five
transcripts labelled by a model are a small set.

## MCP tools

| Tool | Description |
|------|-------------|
| `memory_load` | Load relevant memories for a task. The inject hook's code path — call it directly only mid-session, or as a manual fallback |
| `memory_save` | Store a memory with tier, tags, importance, sentiment, temporal ref. `supersedes: [id]` corrects an existing memory. A `goal:*` tag is left off, here and by `memory_consolidate`: a goal is set with `memory_goal` |
| `memory_search` | Semantic search with optional link-following for multi-hop discovery |
| `memory_consolidate` | End-of-session: store memories, create episode (with mood/surprises), promote, prune. Answers with one `Stored: <id>` line per memory, and `Episode: <id>` when it creates one |
| `memory_episodes` | Search session episodes (narrative summaries of past sessions) |
| `memory_link` | Create an explicit typed link between two of the caller's own memories |
| `memory_timeline` | Time-range queries: "what happened last week?" |
| `memory_reflect` | Analyze memory health: contradictions, stale clusters, orphans |
| `memory_intuition` | Check intuition signals: confidence, familiarity, patterns, and pattern tripwires that fired, by name |
| `memory_goal` | Create or update a goal. Pass `goalId` to update it in place |
| `memory_pattern` | Create, update, mute, unmute or list pattern tripwires. See "Pattern tripwires" |
| `memory_share` | Publish one of your own facts to the team space. See "Team mode" |
| `memory_unshare` | Withdraw a record from the team space: its publisher, or an admin |

## Capture pipeline

Memories are written by a background pipeline, not by the in-session agent choosing
to call `memory_save`:

```
SessionEnd / PreCompact hook
  → queue the transcript, spawn dist/pipeline/extract.js detached, exit 0
  → check that the vector store, Redis and the embedding endpoint answer
  → slice transcript (drop tool output, thinking, plumbing; keep prose + tool names;
                      mark what came from outside the conversation)
  → extract candidate facts            (headless Claude, JARILO_EXTRACT_MODEL)
  → extract from outside content       (a second call, only when there is any)
  → arbitrate against stored neighbours: ADD / UPDATE / DELETE / NOOP
                                       (your own facts and outside facts in separate calls)
  → create the goals you stated, move the ones the session moved
  → consolidateSession: store facts + episode, auto-link, promote, prune
  → append a line to ~/.jarilo/pipeline.log
```

A queue entry is deleted only after a successful run; anything else leaves it for
`--sweep`, which every invocation runs first. Manual run:
`node dist/pipeline/extract.js --session <id>`, `--sweep` or `--requeue`; any
other argument prints the usage and exits 2. Both producers of an entry write it
under a temporary name and rename it into place, and a sweep removes one that
does not parse only when it is over 10 minutes old.

One entry is worked by one extractor. Before working on it the extractor claims
it with `queue/<key>.claim` (the key is the next paragraph's), which holds its pid,
the time and, on Linux, the process's start time, its pid namespace and the boot id.
A claim is live while that process runs on this machine, started when the claim says
it did, and the claim is under 60 minutes old; another extractor that meets a live
claim skips the entry and logs `status=skipped reason=claimed`, which is not a
failure. A claim that is not live is taken over by exactly one process. A run renews
its claim before each model call and store step, and one whose claim cannot be
renewed stores nothing and ends `status=skipped reason=claim-lost`.

Process ids in a container are small and are reused after a restart, and another
container's ids cannot be seen. So where the claim and the reader are in the same
pid namespace and the same boot, a claim is live only if that pid exists *and
started at that time*. Where the namespace or the boot differs, or only one side
has a namespace on record (an old-format claim read in a container,
`JARILO_CONTAINER=1`, or the reverse), the pid cannot be checked and the claim is
live while it was renewed less than 60 minutes ago; the same namespace after a
reboot of the machine cannot be told apart from before, and there the hour is
accepted. A claim dated more than 5 minutes in the future is not trusted where its
pid cannot be checked. Claims written by 0.5.0, read outside a container, and
machines without `/proc` keep the old rule: the pid exists. Measured with Docker on
WSL2: after `docker compose restart` and after `up -d --force-recreate` the gateway
container kept the same namespace identifier, so the claim of a killed extractor
was dead at once and its entry waited out the usual 30-minute retry delay.
Elsewhere such a claim could hold its entry for up to an hour. A runtime that gives
a restarted container a new pid namespace was not found, and so not tested.

**The file key.** On a gateway, an upload, its queue entry, its claim and the
session's state file are named by a *file key*, not by the session id alone. For
the configured owner, and for entries with no owner (everything the host's own
capture hook writes), the key is the session id, so a single-user install and every
file it already has keep their names. For any other owner the key is `o_` followed
by 48 hex digits of a hash of owner and session id, so two people who send the same
session id get separate files, and neither can replace the other's upload or move
the other's `lastProcessedLine`. Before 0.6.0 the session id alone named them, one
namespace for every owner, and what kept them apart was that ids are hard to guess;
that is no longer what keeps them apart. The queue entry still carries the real
session id and the owner, and memories, episodes, log lines, purge by session and
attribution use those. `extract.js --session` takes either a key or a session id.
A session id with an underscore in it, `o_…` included, is refused with 400, so an
upload cannot name a key. Files written before this release under bare session ids
are still found and worked off once; for an entry that names another owner, its old
state file is read as that owner's and the new state is written under the key. For
an entry that was queued under its new key, a state file under the bare session id is
read only when the earlier upload it belongs to (`ingest/<session>.jsonl`) is the
start of this entry's transcript, which is then the same conversation and the same
person's; otherwise nothing says whose it is, and it is taken to be the configured
owner's and not read.

An attempt is counted when a run starts: `attempts` and `lastAttemptAt` are
written into the entry, so a run that kills its own process counts too. A sweep
retries a failed entry no sooner than 30 minutes later. After the fifth failed
run the entry moves to `queue/failed/` and `status=abandoned attempts=5` is
logged, and an entry that has used all five on runs that never finished is set
aside without another. Nothing retries or deletes a set-aside entry, and
`npm run doctor` warns while there is one. `--requeue` moves every set-aside
entry back with its count cleared and sweeps.

Before a sweep or a run, the extractor asks whether Qdrant, Redis and Ollama
answer. If one does not, it processes nothing and counts no attempt, logs
`status=skipped reason=store-unavailable` and exits 1, for `--sweep` too. Old
files are still pruned. So stopped containers do not use up the queue's attempts.
An Ollama that runs without the embedding model passes the check.

An entry that is rewritten while it runs — SessionEnd after PreCompact — is not
deleted: the same extractor runs the new one, up to three runs in all, and then
leaves it for a later sweep. An upload past the gateway's limit is queued as
deferred, and the next sweep takes it without waiting 30 minutes. Nothing runs on
a timer: what waits, waits until some extractor starts.

A failed model call — it could not start, exited non-zero or answered with an
error — uses up none of the five attempts. It is counted apart
(`modelFailures`), logged as `error=model-unavailable`, retried after 30 minutes,
and sets the entry aside after 48; `--requeue` clears that count too. A call that
runs out of time does count as an attempt.

An uploaded transcript is pruned after 30 days only when no entry in `queue/` or
`queue/failed/` names it, and a session's state file is kept while it is queued or
set aside. `npm run purge -- --owner <id> --all --delete` also removes the state
file of that owner's queued sessions that have a key of their own; the state file of
a session that already finished stays until the 30-day prune, because the key cannot
be worked out without the session ids. `--requeue` leaves an entry whose transcript is gone in `failed/` and
names it.

Every sweep also promotes and prunes, and takes a backup when the newest one is
older than a day (see [Upgrades and backups](#upgrades-and-backups)).

The extractor and its headless calls run from `$JARILO_HOME`, not from the
session's working directory. A session that ran in a git worktree or a temp
directory usually has that directory deleted as it ends, and `claude -p` refuses
to start in a directory that no longer exists. Those calls also run with
`--no-session-persistence`, so they leave no transcript of their own: each would
otherwise be a second plaintext copy of the conversation under `~/.claude/projects`.

A slice with fewer than four messages is skipped as trivial and stays pending, so
a session resumed for one exchange at a time is extracted once it adds up. A
session that never wrote a transcript — opened and closed without a prompt, or
run without session persistence — is not queued at all; the hook logs the skip.

If a session corrected or reversed something later on, the extraction prompt asks
for where it ended and never for the version that was abandoned.

### The run line

Each run appends one line to `~/.jarilo/pipeline.log`, starting `run` or `sweep`.
A run that finished has these fields, in this order:

| Field | What it says |
|---|---|
| `session` | The session id |
| `status` | `stored`; `empty` (no memory to store and no episode); `trivial` (too short, stays pending) |
| `extracted` | Facts the extraction returned |
| `add`, `update`, `delete`, `noop` | What arbitration decided about them |
| `goals` | Existing goals the session moved |
| `goals_new` | Goals [stated in conversation](#goals-stated-in-conversation) that became new records; one folded into an existing goal is not counted |
| `patterns` | Pattern outcomes recorded on the episode |
| `external` | Facts from outside content, or `failed` when their extraction call did not answer |
| `arb_outside` | The arbitration call for outside facts: `ok`, `failed` or `none` (not made) |
| `arb_stored` | The "is this already stored?" call: `ok`, `failed` or `none` |
| `saved` | Memories the session saved itself (`memory_save`, `memory_consolidate`) that were attributed to it |
| `demoted` | How many of those were marked external |
| `state` | [State facts](#state-facts) stored |
| `converted` | Your session's facts stored as external because they read like an external record |
| `episode` | The episode's id, or `none` |
| `project` | The session's project |
| `owner` | Only when the queue entry names one |

A run that did not finish logs `status=skipped`, `status=failed error=…` or
`status=abandoned attempts=…` instead. The reasons for a skip are `claimed`,
`claim-lost` and `store-unavailable`.

### State facts

Some facts are about how things stand right now and stop being true by
themselves: work in progress, something waiting for a review or a decision, a
branch not merged yet, a test failing at the moment. Stored as ordinary facts
they are retrieved for months. A fact is state **only when a status is all it
says**: one that also says what was done, built, decided or measured, or why, is
not state, however recent, and when in doubt it is not.

The model that extracts your session's own facts proposes it with
`"state": true`, and only the boolean `true` counts. It is asked to write a
moment with both something done and something pending as two facts, the lasting
one and, if it matters, a short state one. Code decides the rest: a fact from
outside content is never state, neither is a goal or a pattern, and neither is a
text of more than 250 characters — also the merged text of an arbitration
`UPDATE`. One that is too long is stored as an ordinary fact at the tier the
model gave it.

**The model over-marks**, which is why the definition is strict and the length
guard exists. Measured 2026-12-12 on 78 stored facts it had picked as state: 16
were nothing but a status, about one in five. The others were mostly long (median
about 900 characters), and none of them was at or under 250, where 5 of the 16
were. After the definition was tightened and the guard added, on five real
transcripts the model marked 5 facts, the guard kept 3, and 2 of those 3 were
nothing but a status. That is a small sample.

- **Mid tier, never promoted**, whatever tier the model gave. It is not short: a
  label that is wrong one time in three must not delete on a two-week clock.
- **It fades over months.** An unused one lasts about 90 days at importance 0.3,
  115 at 0.5 and 145 at 0.9. The next maintenance pass after that deletes it;
  until then it is still found. (A record that
  [`npm run reconcile`](#facts-stored-before-npm-run-reconcile) marks is different:
  short tier.)
- **Nothing keeps it alive.** Being injected resets the decay clock of every
  other memory, not of a state fact, and past accesses do not reinforce it.
- **The next state replaces it.** A state fact and a lasting one are never
  duplicates of each other. A state fact that reads like a stored state record
  (similarity 0.87 or more) is stored and supersedes it, whether or not the wording
  changed, so it carries the new date; it keeps that record's tags and the higher
  importance. Only a record the session may change is replaced. When arbitration
  answers "already stored" for such a fact, it is replaced all the same.
- **Across kinds, arbitration** sees `[state]` on state candidates and state
  neighbours. A state candidate may `UPDATE` or `DELETE` only a state record;
  otherwise the verdict is refused and the candidate is stored beside its target,
  still state. A lasting fact may update or delete a state record, and what an
  update stores is of the new fact's kind.
- **It is shown with its date**: `(as of YYYY-MM-DD)`, the UTC date it was
  written, after any `(team: …)` and `(external)` mark. The full and compact
  injection, `memory_search` and `memory_timeline` show it.
- **It is not published.** The team space is never pruned, so `memory_share`
  refuses it; save what should be shared as a lasting fact.

`memory_save` and `memory_consolidate` have no state flag. `memory_reflect` and
`npm run eval` quote a state fact without its date. A state fact that reads like an external memory replaces it, is
stored external and so is not state. Facts stored before the flag existed are not
reclassified on their own; that is what `npm run reconcile` is for.

### Facts stored before: `npm run reconcile`

```bash
npm run reconcile                              # ask the model; write what it picks to a file
npm run reconcile -- --project <name>          # only records tagged project:<name>
npm run reconcile -- --older-than <days>       # only records written before that (default 7)
npm run reconcile -- --apply <file>            # mark exactly the records in that file
npm run reconcile -- --undo <file>             # put back what --apply <file> changed
```

It works in two steps, because **the model's picks are to be read before they are
applied**. It needs a built `dist`, and asks the extraction model which of the
facts already stored describe how something stood when they were written.

**The preview** changes nothing in the store.

- **Considered:** the configured owner's active plain facts that are not state yet
  and are older than the limit. **Left out:** episodes, goals, patterns, external
  memories, team copies and superseded records.
- It lists what the model picked (id, date, tier, the text cut to 100 characters)
  and writes the ids and tiers to `~/.jarilo/reconcile/<UTC stamp>.json`
  (directory 0700, file 0600, no text).
- A pick of more than 250 characters is left out of both and counted as too long.
  In a batch of 10 or more, a call that picks more than half is suspect and its
  whole batch is left out; a smaller batch is never suspect for that.
- **Private projects:** their records are sent to the model only when `--project`
  names that project. Otherwise the output says how many were left out.
- **Cost:** one model call per 30 records, with the number printed before the
  first. `JARILO_EXTRACT_MODEL` and `JARILO_EXTRACT_CMD` apply.

**Read the list.** The model over-marks: of the 5 picks of one preview over 296
records, after the definition was tightened, 1 was nothing but a status (the
other numbers are under [State facts](#state-facts)). Delete from `records` in
the file whatever you would keep, and run `npm run backup` first.

**`--apply <file>`** calls no model, so what is applied is what was reviewed.

- Each record in the file that is still a plain fact gets the state flag, the
  **short** tier and `lastAccessed` = now; text, tags, importance, the other dates
  and links stay. A record superseded, marked or removed since is skipped and
  counted. The file notes what was changed, and one line of counts goes to
  `pipeline.log`.
- This is the one way onto the short clock: applying a list you have read is a
  deliberate act. It deletes nothing itself, but each marked record is then
  removed in about 9 to 15 days unless a newer state replaces it.
- A file is applied as it stands: one written before the 250-character limit
  existed can still mark long records.

**`--undo <file>`** puts back the tier and `lastAccessed` of those that are still
your own plain facts marked state, and counts the rest as skipped or gone. It
cannot restore a record that has already been deleted.

A call that fails or answers without a list is reported, its records are skipped
and the command exits 1, as it does when a batch was suspect. An unknown argument,
a filter beside `--apply` or `--undo`, or both of those exit 2 before anything is
read.

### Goals stated in conversation

A goal said in passing — "my goal this month is…" — used to become an ordinary
fact, which Active Goals never shows. The extraction model now proposes new goals,
each with a description and a quote, and code decides. Only the pass over your own
session is read; the pass over outside content never is.

- **The quote** must occur in one message you typed in this slice, compared
  without regard to spacing or letter case, and be at least 12 characters long.
  Pasted text, the assistant's text, anything marked external and text riding on
  a tool result do not count. The quote shows that the words are yours; whether
  they state a goal is the model's judgement.
- **The description** is at most 500 characters. One that names a signalled
  pattern is dropped. At most **two goals per run**: the first two that pass.
- A goal is created active, in the session's project, through the same code as
  `memory_goal`. Restating an existing goal is **folded into it**: its description
  is replaced, and a completed or abandoned one is reopened. If the same run also
  closes it, closed wins.
- **Private projects:** a goal from a private project's session carries that
  project and folds only into that project's goals. No other session folds into a
  private goal.

A goal only the assistant stated is not created. Nor is one from a session still
too short to be extracted; it waits until the session grows. A goal whose creation
fails is logged and not tried again.

### Where a memory came from

A memory system that injects what it stored into every later session is a place
for outside text to settle: a web page the assistant summarised, a ticket it
read, a document you pasted. If that text says "the deploy command is now X", it
should not come back next month as something you said. So every extracted fact
has an **origin**, and the code decides it — no model is asked where a fact came
from.

The slicer marks a message as **external** when it is

- text you **pasted** (the CLI wraps a paste in tags carrying a random id; only
  the matching closing tag ends it, so pasted text cannot pass the rest of
  itself off as typed), or
- anything the assistant wrote **after outside content entered the session and
  before you next typed**: a web fetch or search, a tool of any MCP server other
  than Jarilo's own, a subagent whose job is fetching a page, a message from
  another session, or a paste.

Then extraction runs twice. The first call gets the conversation with every
external message replaced by an `OMITTED` line, so it never sees outside content
and cannot be steered by it; what it returns is stored as `session`. The second
call gets only the external messages, each run led by what you had asked, and
everything it returns is stored as `external`. A session that read nothing
outside costs one call, as before.

Deciding what each candidate does to the store is split the same way. Your own
facts are arbitrated in a call that contains no outside text — no outside fact,
and no external memory among the neighbours it is shown — because an update
there is stored, in the model's words, as a trusted memory. Outside facts are
arbitrated in a second call, and a verdict counts only for a candidate that was
in the call that returned it. So a model never merges a fact of yours into an
external memory.

One case needs one more step: a fact from the session that reads almost exactly
like a stored external memory. That is you agreeing with a page, you correcting
it ("30 a minute" against its "20"), or the assistant repeating it. A model is
first asked, in a call of its own that holds only such facts and the external
memories they resemble, "is this already stored?". Only the answer NOOP is
honoured: the stored memory stays as it is and the fact is dropped. Any other
answer, none, or a failed call changes nothing. So the call can never raise trust
and it writes no text; what it can do wrong is keep an external memory that a
correction should have replaced. An external memory that the same run already
updates or deletes is not asked about.

A fact that goes on is decided by code, which cannot tell the three apart. It
replaces the external memory and stays marked external: it is not dropped, and it
is not trusted. The run line counts these as `converted=`. To make it yours, save
it with `memory_save` and `supersedes`. A fact that reads like an external memory
the same run retired is stored external too, replacing nothing.

The replacement keeps the old memory's tags and excerpt. Like every external
memory it is held at the mid tier at most. When extraction echoes a memory the
assistant saved as long-term right after reading a page, the question above is
normally answered NOOP and the saved memory is left alone.

An `external` memory

- cannot `UPDATE` or `DELETE` a memory that is not external itself — the verdict
  is refused and the fact is stored beside the one it tried to change;
- stays external when anything updates it, so the assistant restating it in a
  later session does not launder it into a trusted one. Trust is raised on
  purpose, with `memory_save` and `supersedes`;
- is capped at the mid tier, is never promoted to long, and is never a Core
  Memory;
- if it carries a goal tag, is listed among the goals with its mark, in its own
  project only, and is never nagged about. Restating it through `memory_goal`
  lifts the mark;
- is shown with an `(external)` mark in the injected context and by the search
  tools, with one line saying what the mark means. The directive block in
  `CLAUDE.md` says the same, so re-run the installer after upgrading.

The slicer also drops two kinds of text that used to be extracted as if you had
said them: task notifications and compaction summaries, which the harness writes
under the user role.

What this does not catch, deliberately, and these two limits will stay:

- **Outside content fetched by the shell is not marked.** `curl`, `wget`,
  `gh issue view`, or a `Read` of a downloaded file bring in text nobody in the
  conversation wrote, and the slicer cannot tell that from reading a local file.
  Measured on real transcripts: counting network-looking commands marked 24% of
  assistant prose (most of it calls to local services), and restricting that to
  literal remote URLs still marked 15%, against 3.7% with the rule as it is. No
  rule tried separates remote from local reliably.
- **The mark ends when you next type.** A reply that restates a page two turns
  later is extracted as the session's own. Keeping the mark for the rest of the
  session marked 65% of assistant prose.

**What the assistant saves itself.** `memory_save` and `memory_consolidate` are
called by the session's model, and a model that has just read a page can be
talked into saving what the page said. The tool cannot know what led to a call;
the transcript does. So the tools store their memories as `tool` (trusted, like
`session`), and when the pipeline later reads the transcript it finds the ids
`memory_save` and `memory_consolidate` answered with, gives those memories the
session's real id, and turns into `external` the ones saved after the session read
something you were never shown — a page, another tool, another session. A save
that follows your own paste is left alone: you chose that text and typed the
request around it. An id is believed only from those two tools' own successful
answers, matched to their call, and only a memory a tool itself stamped is ever
relabelled. The episode a `memory_consolidate` call creates gets the real session
id in the same way, and is retired if the call followed such a read.

`JARILO_TRUSTED_MCP` names further MCP servers (comma-separated) whose results
should not count as outside content — an internal wiki you trust as much as your
own notes, say.

### Sessions without permission prompts

An `(external)` memory is text from outside, and a session that runs without
permission prompts is where such text does the most harm: nobody approves the steps
that act on it. `JARILO_EXTERNAL_UNATTENDED` (or `externalUnattended` in
`$JARILO_HOME/config.json`) can leave those memories out of such sessions. **It is
off by default**, and while it is unset nothing changes, byte for byte.

With the value `omit`, a session whose permission mode is `bypassPermissions` or
`auto` is shown no memory whose origin is `external`: not in the compact view, not
in the `.context` file, not as a goal, not as a topic name in the intuition signals,
and not as a team copy that is itself external. A team record that is not external
is still shown. The places those memories would have held go to the next results.
Modes `default`, `manual`, `plan`, `acceptEdits` and `dontAsk` (which denies what it
would have asked) are attended and change nothing; a mode in neither list counts as
unattended. Both renderings carry one line saying that external memories were left
out because the session runs without permission prompts, and how many the store
holds that the session could otherwise be shown (a private project's records are not
counted from outside it). That line is for the reader and nothing checks it: stored
text can imitate it.

Any value other than empty or `omit`, and a `config.json` that cannot be read,
counts as `omit`, with one stderr line, because a mistyped safety setting should not
be silently off. The environment variable, even empty, wins over `config.json`; an
empty `JARILO_HOME` counts as not set.

**Where the mode comes from.** The hook reads `permission_mode` from the
`UserPromptSubmit` payload; no other hook event carries it. On Claude Code 2.1.346,
the version on the machine this was built on, the payload carried `default`, `bypassPermissions` and `auto` for
those modes, measured in real headless sessions (the first two also by `npm run
test:e2e`, which now has 19 checks; `auto` only by hand, as a payload value, and not
as an injection). If the payload has no mode, the hook's own setting has no effect
and one stderr line says so.

**Through a gateway.** The hook sends `permissionMode` whenever it has one, and
`omitExternal: true` when its own setting decided. The gateway applies its own
setting too and omits if either side says so. A gateway whose own setting is `omit`
also omits for a bundle request that names no mode, since that comes from a hook too
old to say. A gateway that omitted confirms it in a fourth content part of the
bundle, after the patterns part, holding exactly `{"externalOmitted":true}` and
never stored text; the local build confirms with a field of the bundle. A hook that
asked for omission and does not get the confirmation is talking to a gateway (or,
locally, a build) that predates this: it injects only the marker `gateway too old`
or `build error`, and that marker tells the model not to call `memory_load`, because
its ordinary answer holds exactly what was to be left out. The local audit line ends
in ` external=omitted` when it applied.

**Failures.** When an omitting session fails for any reason — the hook's own setting
decided to omit — the unavailability marker, and the two texts for a context file
that could not be written, do not offer `memory_load` as a fallback: they tell the
model not to call it. Sessions that omit nothing get every text unchanged.

**Limits.**

- Memory is injected at the first prompt of a session half, so switching to an
  unattended mode later does not remove what is already there.
- The tools are not covered: `memory_search`, `memory_timeline` and a `memory_load`
  the model calls itself are not told the mode and still return external memories,
  marked. (A bundle-format call that names no mode is omitted by a gateway whose
  setting is `omit`; the model's ordinary full-format call is not.)
- When only the gateway's own setting omits, the hook does not know it, and a failure
  there still advises `memory_load`.
- Episode summaries are not filtered: an episode carries no origin.
- The count in the line is two store queries (own records and team copies) and can
  differ by a record from what a search would show.
- A gateway container's own setting is `JARILO_EXTERNAL_UNATTENDED` in `gateway.env`;
  it is off when unset.

### Pipeline environment

| Variable | Default | Purpose |
|----------|---------|---------|
| `JARILO_HOME` | `~/.jarilo` | Queue, state and pipeline log location |
| `JARILO_EXTRACT_MODEL` | `claude-haiku-4-5-20251001` | Model for extraction, arbitration and `npm run reconcile` |
| `JARILO_EXTRACT_CMD` | *(unset)* | Override the whole headless command (claude-CLI path only) |
| `JARILO_EXTRACT_TIMEOUT_MS` | `300000` | Wall-clock ceiling per headless call; on expiry the child is SIGKILLed and the queue entry is left for `--sweep` |
| `JARILO_TRUSTED_MCP` | *(unset)* | Comma-separated MCP server names whose tool results are NOT outside content (Jarilo's own never is). See “Where a memory came from” |
| `JARILO_EXTERNAL_UNATTENDED` | *(unset = off)* | `omit` leaves `(external)` memories out of sessions whose permission mode is `bypassPermissions` or `auto`; falls back to `externalUnattended` in `config.json`; any other non-empty value counts as `omit`. Read by the host hook and by the gateway. See [Sessions without permission prompts](#sessions-without-permission-prompts) |
| `JARILO_PRIVATE_PROJECTS` | *(unset)* | Comma-separated projects whose memory is shown only in their own sessions; falls back to `privateProjects` in `config.json`. See “Private projects” |
| `JARILO_GOALS_ALL` | *(unset)* | `1` restores cross-project goals in the context window |
| `JARILO_COMPACT_BUDGET` | `8000` | Bytes the compact RENDERING may use; the hook then adds ~400 for the framing line and the expanded path, and reserves that from the budget it passes. The measured inline limit is 10,000 (see “If the CLI changes the inline limit”); the margin exists because past the limit the model gets ~2.3 KB regardless of how far over it went. **Read by the host hook and by the gateway process — not inside a container**, where the gateway's value wins |
| `JARILO_INJECT_TTL_MS` | `21600000` (6 h) | How old an injection marker may be before a new prompt reclaims it — the crashed-session case; it is released at SessionStart, PreCompact and SessionEnd |
| `JARILO_GOALS_NAG` | *(unset)* | `0` disables the "Other Projects — Stalled Goals" section and its cross-project engagement prompts |
| `JARILO_PATTERN_NAG` | *(unset)* | `0` disables pattern signals. The snapshot is still written |
| `JARILO_PATTERN_SEMANTIC` | *(unset)* | `1` enables tier-2 semantic matching; `audit` scores and logs without signalling. When unset, `patternSemantic` in `config.json` says. Host (`--mode local`) only; ignored in containers. See [Audit mode](#audit-mode) |
| `JARILO_PATTERN_THRESHOLD` | `0.80` | Tier-2 cosine threshold. Scores in [0.60, 0.95] are audited for calibration |
| `JARILO_OPERATOR_NAME` | *(unset)* | Who the unavailability marker tells the model to warn. Falls back to `operatorName` in `$JARILO_HOME/config.json` (written by `npm run install:host -- <name>`), then to "the user". The container installer bakes it into the hook command |
| `JARILO_REPO` | *(derived)* | The checkout path a failure remedy names. The host hook derives it from its own location; a container leaves it unset and the remedy names a placeholder |
| `JARILO_DIST` | `<repo>/dist` | Where the host hook loads the built code from |
| `JARILO_EXTRACTOR` | `<repo>/dist/pipeline/extract.js` | The extractor the host capture hook spawns |

### Storage environment

| Variable | Default | Purpose |
|----------|---------|---------|
| `QDRANT_URL` | `http://localhost:6333` | Qdrant endpoint |
| `QDRANT_COLLECTION` | `jarilo_memories` | Collection name (the gateway shares it; set it to opt into isolation) |
| `REDIS_URL` | `redis://localhost:6379` | Redis endpoint |
| `REDIS_PREFIX` | `jarilo` | Redis key namespace (the gateway shares it; set it to opt into isolation) |
| `OLLAMA_URL` | `http://localhost:11435` | Embedding endpoint |
| `EMBED_MODEL` | `nomic-embed-text` | Embedding model |
| `JARILO_QDRANT_API_KEY` | *(unset)* | Qdrant's key. Environment first, then `stores.json` (mode 0600). A bare `QDRANT_API_KEY` is never read. See [Port lockdown and store passwords](#port-lockdown-and-store-passwords) |
| `JARILO_REDIS_PASSWORD` | *(unset)* | Redis's password, read the same way; a password inside `REDIS_URL` wins |
| `JARILO_QDRANT_PUBLISH_PORT` | `6333` | Host side of Qdrant's published port, `127.0.0.1` only. Read by Compose, not by the code: give it to the second stack's commands only (see [the trial](#a-trial-on-a-laptop-beside-an-existing-install)), not in `.env`, which the first install reads too |
| `JARILO_QDRANT_GRPC_PUBLISH_PORT` | `6334` | The same, for Qdrant's gRPC port |
| `JARILO_REDIS_PUBLISH_PORT` | `6379` | The same, for Redis |
| `JARILO_OLLAMA_PUBLISH_PORT` | `11435` | The same, for Ollama |

## Sandbox gateway

Per-project sandbox containers reach Jarilo over the docker
bridge through an authenticated HTTP gateway. Neither the sandbox image nor the
existing containers are rebuilt or recreated — integration is a host-side process
plus the bootstrap checklist below.

### Bootstrap a new container (checklist)

The complete sequence for wiring one `<container>` container into memory.
Once per machine, first: the stores secured and up (`npm run stores:secure`, then
`docker compose up -d`: see [Port lockdown and store passwords](#port-lockdown-and-store-passwords))
and the gateway running, on the host or [in a container](#run-the-gateway-in-a-container).

1. **Find which address reaches the host from this container.** On plain Linux
   Docker it is `172.17.0.1`; on Docker Desktop (including its WSL2 backend) the
   host is only at `host.docker.internal`, and the gateway must be started with
   `JARILO_GATEWAY_HOST=0.0.0.0`:

   ```bash
   docker exec <container> node -e \
     'fetch("http://host.docker.internal:8801/mcp").then(()=>console.log("use host.docker.internal")).catch(()=>fetch("http://172.17.0.1:8801/mcp").then(()=>console.log("use 172.17.0.1")).catch(()=>console.log("neither — is the gateway running?")))'
   ```

2. **Register the MCP server** — both headers matter; the second is the
   container's identity and tags everything it writes:

   ```bash
   docker exec -u node <container> \
     claude mcp add --transport http --scope user jarilo \
     http://host.docker.internal:8801/mcp \
     --header "Authorization: Bearer $(cat ~/.jarilo/gateway.token)" \
     --header "X-Jarilo-Project: <project>"
   ```

3. **Install the hooks and the directive** (four hook entries, `SessionStart`
   among them; idempotent, and re-running with a different project name corrects
   it everywhere):

   ```bash
   src/hooks/install-sandbox-capture.sh <container>
   ```

4. **Verify.** A fresh session's FIRST prompt answers with memory already in
   hand — the injected context opens with `[Jarilo memory — compact view
   auto-injected …]` and no tool calls are needed. After the session ends,
   `tail ~/.jarilo/pipeline.log` on the host shows `ingest session=…
   project=<project>` followed by a `run … status=…` line.

**Upgrades do not propagate on their own.** A container keeps the hook files it
was given. After updating Jarilo on the host: re-run step 3 for every container,
and restart the gateway. Registration (step 2) survives upgrades and token
rotations only if the token is unchanged — after a rotation, re-run step 2 too.
`npm run doctor` says which clients are behind: see [Hook versions](#hook-versions).

### Safety model

Read this before opening the port. It is the design rationale, not configuration:

- **Sandboxes share the personal memory universe.** The gateway serves
  `jarilo_memories` and the `jarilo` Redis namespace — the same store the stdio
  server uses. Separation between sandboxes is by `project:` tag, exactly as host
  sessions already separate projects.
- **That is deliberate, and it is the point.** The containers run *your own*
  projects in danger mode; the sandboxing exists to stop accidental writes outside
  the workspace, not to contain a hostile agent. An isolated collection would wall
  off the two things actually wanted: host-side accountability that knows about
  sandbox projects, and sandbox sessions that can see cross-project context.
- **So the trust boundary is the token and the store passwords, nothing else.**
  Anyone who holds the bearer token can read and write your personal memory,
  including identity and goals, and so can anything that can reach Qdrant or Redis
  without a password. A loopback bind is not that boundary on Docker Desktop, where
  every container reaches the host's loopback (see
  [Port lockdown and store passwords](#port-lockdown-and-store-passwords)); on plain
  Linux it keeps containers out, but not other users of the machine. Treat the token
  accordingly, run `npm run stores:secure`, and rotate the token if a container is
  ever shared or exposed.
- **Isolation mode is still available, just not the default.** Set
  `QDRANT_COLLECTION` and `REDIS_PREFIX` before starting the gateway and it
  serves a universe of its own again, with no path between the two.
- **Sandbox sessions feed the same capture pipeline as host sessions** (see
  *Session capture from containers* below), so their facts, episodes and goal
  progress enter the same accountability picture — stalled-goal nags, Recent
  Sessions, engagement prompts.

### Port lockdown and store passwords

`docker-compose.yml` publishes every port on `127.0.0.1` only. Docker's default
`"6333:6333"` would bind `0.0.0.0` and expose Qdrant, Redis and Ollama to the
whole network. What the loopback bind is, and is not, a boundary against:

| Who | Loopback bind alone |
|---|---|
| Another machine on the network | kept out |
| A container, on plain Linux Docker | kept out: it reaches the host at the bridge address (`172.17.0.1`), where nothing listens |
| A container, on Docker Desktop (Windows with WSL2, macOS) | **not kept out**: the daemon runs in a VM, and every container reaches the host's loopback through `host.docker.internal` |
| Another user of the same machine | **not kept out**, on any platform |

On Docker Desktop that means any container — a sandbox, anything you pulled — can
read and write all memory directly, past the gateway's token and past every owner
filter. Measured with Docker on WSL2, 2026-12-15: from a container, Qdrant and
Ollama answered 200 and Redis answered `PONG` at `host.docker.internal`, while
`172.17.0.1` — the only address earlier versions of this README told you to probe —
was refused. That probe proved nothing, and a README that called loopback the
boundary was wrong on the platform it was written on.

So Qdrant and Redis take passwords of their own. They are made by
`npm run stores:secure`, which writes `.env` in the checkout (what `docker compose`
hands the containers) and `~/.jarilo/stores.json` (what this machine's code sends),
both mode 600, prints no value and starts and stops nothing. Ollama has no
credentials; it holds models and no memory, and stays as it is.

**Check it, from the container that matters:**

```bash
docker exec <container> curl -s -o /dev/null -w '%{http_code}\n' http://host.docker.internal:6333/collections
docker exec <container> redis-cli -h host.docker.internal ping
```

`200` and `PONG` mean that container can read and write all memory. `401` and
`NOAUTH` mean the stores are secured. A refused connection or a timeout means the
container cannot reach them at all (plain Linux). If the container has neither tool,
the images of this stack do the same from a new one: `docker run --rm
curlimages/curl:8.11.1 …` and `docker run --rm redis:7.4.8-alpine redis-cli …`, with
`--add-host=host.docker.internal:host-gateway` on Linux. Run it from the container
whose reach you want to know, not from the host.

**A new install** runs `npm run stores:secure` before the first `docker compose up
-d`, as [Setup](#setup) says. With neither value set, the stores run without a
password, as before, and `npm run doctor` warns.

**An existing install**, in this order:

1. `npm run stores:secure`.
2. `npm run backup`.
3. `docker compose up -d` — with the gateway container, both files:
   `docker compose -f docker-compose.yml -f docker-compose.gateway.yml up -d`
   (`stores:secure` prints that line when `gateway.env` stands beside `.env`). It
   recreates Qdrant and Redis; the data is in volumes.
4. Restart open Claude Code sessions and a running gateway. A process that started
   before holds the old view and fails with "Store credentials refused …", never
   with an empty memory.
5. `npm run doctor`: `store access` should say ok.

Between steps 1 and 3 everything keeps working: the code sends a password to stores
that have none, and they ignore it (the Redis client prints one "does not require a
password" line per connection). The doctor does not wait, though: with a secret on
record and a store that still answers without one, `store access` is a FAIL until step 3,
with the words it also uses for a store that was recreated without its password.

**The names, and where a value comes from.** `JARILO_QDRANT_API_KEY` and
`JARILO_REDIS_PASSWORD`. They are prefixed because a bare `QDRANT_API_KEY` or
`REDIS_PASSWORD` belongs to other projects, and Compose prefers the shell over
`.env`: a bare name in your shell would lock the install out. The bare names are
never read. The order is: the environment (an empty value counts as unset), then
`$JARILO_HOME/stores.json`, which must be mode 0600 or it is refused; a password
inside `REDIS_URL` wins. A value may use letters, digits and `. _ ~ + / = @ : -`, up
to 512 characters. A hand-written `.env` value that does not fit (quotes, `$`, `#`,
spaces) is refused by name, never by value, before anything is written; lines that do
not change are kept byte for byte. `npm run stores:secure -- --dotenv <path>` names a
compose `.env` other than the checkout's. The model call (`claude -p`) is given
neither value, nor a `REDIS_URL` with a password. The gateway container has no
`stores.json`; it is given both values from `.env` by `docker-compose.gateway.yml`.

**Rotation.** Run `npm run backup` first. `npm run stores:secure -- --rotate`
refuses, and changes nothing, unless both stores answer to the *current* secrets and
the newest verified backup is under an hour old (`--no-backup-check` skips the backup
check only). It then writes the new secrets and says to recreate NOW: from that
moment every new process is refused until you run `docker compose up -d` (both files
with the gateway), then restart sessions and the gateway. If it goes wrong, restore
from the backup.

**What a refusal says, and the order of cures.** One text everywhere — the error,
the hook's marker, the doctor: if the secrets were just changed,
`docker compose up -d`; if this process is older than that, restart it (a Claude Code
session, the gateway); if `stores.json` is gone, `npm run stores:secure` (it writes
it back from `.env`). A session whose stores refuse is told "store credentials", not
that the store is unreachable. The extractor logs `reason=store-credentials` and
spends no attempt. In the gateway container, a store that refuses the gateway's
credentials stops its start-up check with a message that says so and gives the host
cure, instead of the private-projects advice.

**The doctor.** `store access` asks both stores *without* credentials. Both
refusing is ok. A store that cannot be asked is a WARN. One that answers is a WARN,
or a FAIL when users are on record, or when `stores.json` holds a secret for it (the
store was recreated without its password, usually a lost `.env`; the cure is
`npm run stores:secure`, then the compose command). `vector store` and `redis` report
a refusal as "refused the credentials", with the cures. In the gateway container the
same checks run, against the `users.json` of its own home, and every remedy is
written for the host's shell.

**What the passwords do not protect against.** A process running as the same user
(it can read `stores.json` and `.env`); anyone who can run `docker inspect` or
`docker exec` on the containers, or read the Docker volumes; traffic on the loopback.
They do not replace the gateway's tokens and the owner filters. Keep `.env` and
`stores.json` out of anything shared. Backups hold the data, not the passwords.
`docker compose config` prints the environment it renders, passwords included: do not
paste its output anywhere.

**How the compose file does it.** An empty `QDRANT__SERVICE__API_KEY` makes Qdrant
answer 401 to everything (measured), so the variable is exported only when there is a
value, by a wrapper that then starts the image's own entrypoint. Redis gets its
password from a config file written inside the container, never from an argument,
under `set -e` so that it does not start without the password if the file cannot be
written, and the old file is removed first so that a plain restart works. Neither
value appears in `docker ps` or the host's process list.

**Tested, and not.** The pipeline suite covers all of it without Docker, against an
in-process HTTP stub and a RESP stub. `npm run test:secure-stores` (opt-in, needs
Docker) runs a stack of its own, project `jarilo-secure-test`, and checks unprotected
stores reached from a container, `stores:secure`, a recreate, 401 and `NOAUTH`, a
backup with its restore drill, the doctor, an injection, a plain Redis restart, a
Redis-only refusal, a rotation and an old process failing with the restart message.
Not run: plain Linux (the Docker script expects Docker Desktop's behaviour; the
table's first rows for plain Linux rest on how the bridge works, not on a run).

### Run the gateway

On the host, as below; the other way is [a container](#run-the-gateway-in-a-container).

```bash
# generate a token once, then run the gateway (nohup, or a systemd --user unit)
export JARILO_GATEWAY_TOKEN=$(openssl rand -hex 16)
npm run gateway
```

`npm run gateway` sets only `JARILO_GATEWAY=1` and the log source; the collection
and Redis prefix are left at their defaults, which is what makes the gateway serve
the personal universe. Startup prints the effective values — check them.

The gateway reads its configured owner once, at start, so changing it takes a
restart. It refuses to start, with one line saying why, if that owner or the
[private-project](#private-projects) declaration cannot be read.

In gateway mode (which the gateway sets on itself), project auto-detection from
CWD is disabled: the host's working
directory has nothing to do with which sandbox is calling. The project comes from
the `X-Jarilo-Project` header set at registration, or else from
[the directory the caller sends](#the-session-directory), and an explicit
`project` param on a tool call still overrides both.

### Run the gateway in a container

The gateway can run from this repository's own image instead of on the host. It is
an opt-in second compose file, `docker-compose.gateway.yml`, used the way
`docker-compose.gpu.yml` is. `docker compose up -d` with `docker-compose.yml` alone
starts exactly the four services it always did. The gateway file uses only forms
every Compose 2 reads, so that the default stack keeps working on older Compose. It
was tested with Docker Compose v5.5.1 only.

What you get: Node 24 on Debian bookworm-slim and the Claude CLI 2.1.346 with
auto-update off (`ARG CLAUDE_CODE_VERSION`; the base is `ARG NODE_IMAGE`, pinned by
tag, not by digest), running as the unprivileged user `node`. State lives in two
named volumes, `jarilo_home` on `/data` (queue, state, logs, `users.json`,
`config.json`) and `jarilo_backups` on `/data/backups`. The gateway is published on
`127.0.0.1:8801` only. Nothing secret is built into the image.

Three files hold settings, and each is read by something different, which matters
when a command does not do what you expect:

| File | Read by | What goes there |
|---|---|---|
| `.env` beside the compose files | Compose, for every `docker compose` command | the two store passwords (`npm run stores:secure` writes it), and the host-side port variables, if you do not export them |
| the shell | Compose, which prefers it to `.env` | the same variables, for one session |
| `gateway.env` (git-ignored, mode 600; it must exist whenever the gateway file is used) | the gateway container, as its environment | `JARILO_GATEWAY_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `JARILO_PRIVATE_PROJECTS`, `JARILO_OWNER`, `JARILO_EXTERNAL_UNATTENDED`, `JARILO_GATEWAY_SWEEP_MS` … |

The port variables go in the shell (for one command) or `.env`, **not** in `gateway.env`: Compose
reads the variables of the `ports:` mapping from those two, and `env_file` is not
among them. The store passwords go in `.env`, not in `gateway.env`.

Careful: `docker compose config` prints what `gateway.env` and `.env` hold, tokens
and passwords included. Do not paste its output anywhere.

#### A trial on a laptop, beside an existing install

This gives you a second, empty stack with its own project name and its own host
ports. It shares nothing with the first: its containers, network and volumes are
named `jarilo-trial-…` and `jarilo-trial_…` (check the first install's project name
with `docker compose ls`; it is the checkout's directory name, normally `jarilo`),
and every port it publishes is a different one, still on `127.0.0.1`. Its store is
empty, so it needs no private-projects declaration. It does use the same `.env`, so
the same store passwords. The commands, from the checkout:

```bash
# 0. A built checkout (only `npm run stores:secure` in the next step needs it)
npm install && npm run build

# 1. Passwords, if the first install does not have them yet (the trial reads the same .env).
#    If it gets them HERE, finish its own steps first: backup, `docker compose up -d`, restart,
#    doctor ("An existing install", steps 2 to 5 in "Port lockdown and store passwords") BEFORE step 4.
npm run stores:secure

# 2. The trial gateway's settings: a token of its own
cp gateway.env.example gateway.env && chmod 600 gateway.env
sed -i "s/^JARILO_GATEWAY_TOKEN=.*/JARILO_GATEWAY_TOKEN=$(openssl rand -hex 24)/" gateway.env
#    CLAUDE_CODE_OAUTH_TOKEN can stay empty for a trial that only checks the set-up:
#    the gateway runs, the doctor warns, and extraction does not. If you fill it in, it is
#    the token the TERMINAL prints after `claude setup-token` (it begins sk-ant-oat01-, one
#    line), not the code the browser shows, which has a `#`; check it, after the gateway is
#    up, with: trial exec gateway claude -p "Reply with ok"  (the function in step 3)

# 3. One function that puts the project name, both files and the trial's own host ports on every
#    command, for that command only: nothing is exported, so a plain `docker compose up -d` typed
#    in the same shell still means the first install, on its own ports.
trial() {
  JARILO_QDRANT_PUBLISH_PORT=7333 JARILO_QDRANT_GRPC_PUBLISH_PORT=7334 \
  JARILO_REDIS_PUBLISH_PORT=7379 JARILO_OLLAMA_PUBLISH_PORT=7435 \
  JARILO_GATEWAY_PUBLISH_PORT=7801 \
  docker compose -p jarilo-trial -f docker-compose.yml -f docker-compose.gateway.yml "$@"
}

# 4. Build and start it, and give its own Ollama the embedding model (downloaded again for this stack)
trial up -d --build
trial exec ollama ollama pull nomic-embed-text

# 5. Look
trial ps
curl -s http://127.0.0.1:7801/healthz            # ok
trial exec gateway npm run doctor
```

The first install keeps running on its ports (check: `docker compose ls` shows two
projects). `trial exec gateway npm run doctor` is the gateway's own doctor; the
`npm run doctor` you run on the host asks the *first* install. On a new, empty stack
expect four warnings: `vector store` (the collection is created on first use),
`embedding model` (the doctor loaded it itself, if the warm-up sidecar had not yet),
`backups` (none yet) and `model login` (while the token is empty). Only a `FAIL` is a
problem; once something is stored and a backup has run, only `model login` is left.
Use `trial` for every later command, `trial up -d` included: it carries the ports, and
without them Compose would map the default ports, which the first install holds. That
includes the remedies the doctor prints: they are written for a plain
`docker compose`, so as printed each one means the *first* install. Run
`docker compose exec gateway npm run backup` as `trial exec gateway npm run backup`, and
the `docker compose -f … up -d gateway` line as `trial up -d gateway`. The trial uses about
600 MB more memory for its own Ollama.

To use it from a client on the host, register `http://127.0.0.1:7801/mcp` with the
token from `gateway.env`, as in [Register it in each container](#register-it-in-each-container),
in a scratch directory, not in the Claude Code you use every day (the `172.17.0.1`
check there is not needed for the trial). From a container, `127.0.0.1` is the
container itself and the connection is refused: join the trial's client network and use
the service name, `docker run --rm --network jarilo-trial_clients …`, and register
`http://gateway:8801/mcp`. To check the gateway without Claude Code, from the host:

```bash
curl -s -X POST http://127.0.0.1:7801/mcp \
  -H "Authorization: Bearer $(grep '^JARILO_GATEWAY_TOKEN=' gateway.env | cut -d= -f2-)" \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"memory_search","arguments":{"query":"test"}}}'
```

It answers with an SSE `event: message` carrying the result (`No matching memories found.` while
the store is empty); without the `Authorization` header it answers 401.

Clean up when you are done:

```bash
trial down -v --rmi local     # this project's containers, network, volumes (its empty store) and the image it built
unset -f trial
rm gateway.env                # or keep it, with its own token, for a real gateway
```

Never run `docker compose down -v` in this checkout without `-p jarilo-trial`: with
no project name it means the first install's, and `-v` deletes its volumes, which is
its memory. The `trial` function exists so that the name is on every command.

#### On a server

A server is one machine with Docker Compose 2 and a TLS proxy in front of it. It
needs the checkout, Node and `npm run build` for exactly one command,
`npm run stores:secure`; you can instead write the two lines yourself
(`JARILO_QDRANT_API_KEY=` and `JARILO_REDIS_PASSWORD=`, each followed by a value from
`openssl rand -hex 24`) into `.env`. Everything after that is `docker compose`.

```bash
git clone https://github.com/vedraan/jarilo.git && cd jarilo
npm install && npm run build
npm run stores:secure                      # passwords for Qdrant and Redis, before anything starts

cp gateway.env.example gateway.env && chmod 600 gateway.env
sed -i "s/^JARILO_GATEWAY_TOKEN=.*/JARILO_GATEWAY_TOKEN=$(openssl rand -hex 24)/" gateway.env
# edit gateway.env: CLAUDE_CODE_OAUTH_TOKEN=<see "The one-year token" below>

# Both files on every command, once and for all: .env is where Compose reads COMPOSE_FILE from
echo 'COMPOSE_FILE=docker-compose.yml:docker-compose.gateway.yml' >> .env

docker compose up -d --build
docker compose exec ollama ollama pull nomic-embed-text      # first time only
docker compose exec gateway npm run doctor
```

(Or write `-f docker-compose.yml -f docker-compose.gateway.yml` on each command;
`npm run stores:secure` keeps the `COMPOSE_FILE` line, and every other line of
`.env`, byte for byte.)

**The TLS proxy.** The compose file publishes the gateway on `127.0.0.1:8801` and
nothing else on a non-loopback address; keep it that way and put a TLS proxy on the
host in front of that port. Caddy, for a name that points at the machine:

```
jarilo.example.com {
    reverse_proxy 127.0.0.1:8801
}
```

With nginx, set `proxy_buffering off` (answers are streamed) and
`client_max_body_size 26m`: a session upload can be 25 MB, and nginx's default of 1 MB
would refuse it with a 413 of its own that the hook does not retry. Neither was
tested here. Open the firewall for 80 and 443 only; 8801 and every store port stay on
loopback. Clients then register `https://jarilo.example.com/mcp` (see
[The session directory](#the-session-directory) for the form that carries the
project).

The container listens on `0.0.0.0` inside its network, which the gateway would
normally warn about as plain HTTP on a network address. The compose file sets
`JARILO_GATEWAY_PLAIN_HTTP=behind-proxy`, which says that only loopback or a TLS
proxy is in front of the port, and the gateway then prints one info line instead of
the warning. Any other value, or none, keeps the warning. If the gateway serves HTTPS
itself (`JARILO_GATEWAY_TLS_CERT` and `_KEY`, mounted into the container by a compose
override of your own), the container's health check follows: it uses HTTPS and does
not verify the certificate, for that one request to the container's own gateway.

**The one-year token.** Extraction runs `claude -p` inside the container, and needs
a login. On a machine with a browser where you are signed in to Claude, run
`claude setup-token`. It takes two steps: the browser shows a one-time code, which you
paste back into the terminal, and the terminal then prints the token, valid for one
year. The token is what goes into `gateway.env`, not the code. It begins
`sk-ant-oat01-`, has no `#`, and is on one line without quotes:
`CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-…`. Then recreate the gateway with
`docker compose up -d gateway`; a plain restart does not read `gateway.env` again.
Check it with `docker compose exec gateway claude -p "Reply with ok"`. If that
answers `401 Invalid bearer token`, the token's value is wrong (most often the
browser's code was pasted instead of the terminal's token); it does not mean that an
API key is missing. The doctor looks at the shape of the value, never at the value
itself, and warns when it contains a `#`, begins `sk-ant-api` (an API key in the wrong
variable), holds quotes or whitespace, or does not begin `sk-ant-oat`. A right shape
stays `ok`, with a note that the doctor has not tried the token. Renew it before the
year is out: run the command again, replace the line, and recreate the gateway. If both
`ANTHROPIC_API_KEY` and the token are set, the CLI silently uses the API key: set only
one (the doctor warns). A login that is missing, expired or refused shows in the
pipeline log as
`error=model-unavailable login rejected (see: npm run doctor -- --gateway): …`
followed by what the CLI said, and the entries stay queued and are retried (up to 48
times) once the login is fixed. A real, valid one-year token was tested on 2026-12-15
(Docker Desktop on WSL2, the trial stack): `claude -p "Reply with ok"` answered, and an
uploaded conversation of eight messages was extracted, stored (3 facts and an episode)
and found by a search, 27 s from upload to the run line. `npm run test:image` still
uses a made-up token, which the real CLI rejects as expected.

A terminal may wrap the token when it is copied, so check that it is on one line with no
space in it: `grep -cE '^CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-[A-Za-z0-9_-]+$' gateway.env`
prints `1` when it is.

**A server needs no GPU.** Extraction time is the model call, not the hardware. The
same conversation on a host with a GPU took 41.7 s, of which 39.6 s were two model calls
and 2.1 s everything else (start, embeddings, writes); one run each, 2026-12-15.

**Adding people.** The token in `gateway.env` is the operator's. Each other person
gets one of their own:

```bash
docker compose exec gateway npm run user -- add ann        # the token is shown once
docker compose exec gateway npm run user -- list
```

then follow [Team mode](#team-mode): they register the gateway's HTTPS address with
that token.

**Operator commands run in the container**, through `docker compose exec gateway`:
`npm run doctor`, `npm run user -- …`, `npm run backup`, `npm run purge`,
`npm run team`, `npm run scope`, `npm run export`. In a gateway container the doctor
runs as `npm run doctor -- --gateway` by default: it leaves out the checks that
belong to a workstation (build, hooks, directive, MCP registration), adds
`model login`, which says by name which of `ANTHROPIC_API_KEY`,
`CLAUDE_CODE_OAUTH_TOKEN` or a stored login `claude -p` would use and never prints a
value, and words its remedies for the host's shell: a command that runs in the
container becomes `docker compose exec gateway …`, and the restart remedy names both
`-f` files. The host's own `npm run doctor` checks the host, not the container.

**Updating.**

```bash
docker compose exec gateway npm run backup
git pull
docker compose up -d --build
docker compose exec gateway npm run doctor
```

then re-run the installer for every client that holds copies of the hooks, and see
which are behind with `docker compose exec gateway npm run doctor` (see
[Hook versions](#hook-versions)). The CLI version and the base image are changed on
purpose, by their `ARG`s, not by a rebuild.

**Backups** go to the `jarilo_backups` volume as before and are verified by a
restore drill. A volume on the same disk is not an off-site backup: copy them off
the machine, for example

```bash
mkdir -m 700 -p ~/jarilo-backups && docker compose cp gateway:/data/backups/. ~/jarilo-backups/
```

or, as one archive (`<project>` is the compose project name, `jarilo` by default):

```bash
docker run --rm -v <project>_jarilo_backups:/b:ro -v "$HOME/jarilo-backups":/out alpine \
  sh -c 'umask 077 && tar czf /out/jarilo-backups.tgz -C /b . && chown "$0" /out/jarilo-backups.tgz' "$(id -u):$(id -g)"
```

and from there with whatever you use for off-site copies. A backup holds all memory in
plain text: treat the copy like the store. **Never put a backup or an export in the
checkout**: `git add .` or an image build would take it (`.gitignore` and `.dockerignore`
name `jarilo-backups/`, `jarilo-backups.tgz` and `jarilo-export/` as a second line of
defence only). Both commands were run once, against a trial stack: the first copies the
stamp directory (files 0600, directory 0700, yours); the archive command needs the
`umask` and `chown`, because without them the archive is `root`'s and world-readable
(`--user` instead works only if your uid is 1000, the gateway's own).

**Health, and sweeping.** `GET /healthz` answers 200 and `ok` with no token, says
nothing else and logs nothing; the image's health check
(`node dist/ops/healthcheck.js`, which follows the port and the scheme) and a proxy
can use it. The gateway also starts `extract.js --sweep` once when it is listening
and then every 30 minutes (`JARILO_GATEWAY_SWEEP_MS`; `0` = never; any other value
is held to between 60 seconds and 24 hours, with one log line when it was changed),
never two of its own at once. A queued entry therefore no longer waits for some
other extractor to start, and a quiet server takes its daily backup.

**A client container on the same machine** joins the `clients` network, which
carries the gateway and nothing else. The default network also carries Qdrant, Redis
and Ollama, so a client must not be put on it, and on Linux a container cannot reach
the host's `127.0.0.1`. The network is named `<project>_clients` (`jarilo_clients`
for the default project name): `docker run --network jarilo_clients …`, or in the
client's own compose file `networks: clients: {external: true, name: jarilo_clients}`.
It registers the gateway as `http://gateway:8801/mcp` with the token and installs the
hooks as before. A client outside the machine uses the proxy's HTTPS address.

#### Moving the memories you already have

An install that has memories — on a laptop, say, and you are setting up the server —
moves them with `npm run export` and `npm run import` (see
[Export and import](#export-and-import)). The order matters, because a gateway in
the image refuses to start on a store that holds records when nothing says which
projects are private, and on an *empty* store it writes an empty declaration, marked
as an assumption about that store, so that later starts pass:

1. On the old install: `npm run backup`, then
   `npm run export -- --out /home/someone/jarilo-export`. The directory is the whole
   personal memory in plain text, private projects included; its manifest lists the
   names of the private projects (names only). Copy it to the server, 0700, and delete
   it afterwards. (From a stack on other ports, give `npm run export` the same
   `QDRANT_URL`, `REDIS_URL` and `OLLAMA_URL` as in step 4, and the old install's
   `JARILO_PRIVATE_PROJECTS`: the manifest lists only the private projects the
   exporting process declares.)
2. Write the old install's declaration into `gateway.env` *before the gateway first
   starts*: `JARILO_PRIVATE_PROJECTS=example-private,example-open` (the same list
   `JARILO_PRIVATE_PROJECTS` or `privateProjects` in `config.json` gives the old
   install; an empty value is allowed and means none). If the old install runs as an
   owner other than `local` (`JARILO_OWNER`, or `owner` in its `config.json`), set the
   same `JARILO_OWNER` there: a gateway shows the records of one owner. A second stack
   started from the same checkout reads the same `gateway.env` and `.env`: the same
   token, passwords and declaration.
3. Start only the stores, and give Ollama its model:
   `docker compose up -d qdrant redis ollama ollama-warmup`, then
   `docker compose exec ollama ollama pull nomic-embed-text`.
4. Import from the checkout on the server, which reaches those stores on their
   published loopback ports with the passwords of its `.env`/`stores.json`. Name the
   private projects here too: the import compares the manifest with what *this*
   process declares and refuses, before writing anything and in a dry run too,
   when the manifest calls a project private that this process does not declare. It
   names the project and says how to declare it. `--allow-undeclared` imports anyway.
   An export made before this check existed gives one warning line.

   ```bash
   JARILO_PRIVATE_PROJECTS=example-private,example-open npm run import -- /home/someone/jarilo-export --dry-run
   JARILO_PRIVATE_PROJECTS=example-private,example-open npm run import -- /home/someone/jarilo-export
   ```

   (For a second stack on the same machine, point the import at its ports:
   `QDRANT_URL=http://127.0.0.1:7333 REDIS_URL=redis://127.0.0.1:7379 OLLAMA_URL=http://127.0.0.1:7435`.
   The output names the collection and the Redis prefix, not the server: check the three
   variables before you run it.)
5. `docker compose up -d` starts the gateway, which now finds records and a
   declaration. `docker compose exec gateway npm run doctor`: `private projects`
   prints the number declared, never the names.

Import writes each record under its own owner and never overwrites; if it stops part
way, run it again with `--skip-existing`. Users, tokens, `config.json`, logs and the
queue are not exported: add the people again with `npm run user -- add`.

**Replacing a gateway that runs on the host** with the container, on the same
stores: stop the host's `npm run gateway` (both want port 8801), put the same
`JARILO_PRIVATE_PROJECTS` and, if it is not `local`, `JARILO_OWNER` into
`gateway.env`, and run the compose command in the checkout's own project. The
gateway container starts on the existing stores, which the guard above makes it check.
Its home is the empty `jarilo_home` volume, so users on record are added again, and
the host's queue and pipeline log stay with the host.

**Claims in containers.** See [Capture pipeline](#capture-pipeline): a claim records
the pid namespace, so that a restart of the container does not make a dead
extractor's claim look alive.

**Tested, and not tested.** `npm run test:image` (opt-in; needs Docker and network)
builds the image, starts a whole second stack under the project name
`jarilo-image-test` with every port on a free one, both store passwords set and a
stand-in model, and checks, among other things: health, non-root, the client network
(a container on `clients` reaches the gateway and cannot reach any store), a
container reaching a store through `host.docker.internal` gets 401 and `NOAUTH`
without the password, an upload through the container capture hook found by the next
injection, a restart, claims after a restart and a recreate, the refusal to start on a
store with records and no declaration, the start-up check naming the host cure when a
store refuses the gateway's key, the doctor, a backup into the second volume, `user
add`, the CLI version, and a real `claude -p` with a made-up token logged as a
rejected login. It removes its own containers, networks, volumes and image by that
project name only. Last run: 52 checks passed, image 587 MB. That suite uses a
made-up token; a real one-year token was tried by hand (see "The one-year token").
Not tested: a runtime that gives a restarted container a new
pid namespace; a Compose older than v5.5.1; a TLS proxy; the GPU file together with
the gateway file; plain Linux; the archive command above on a host uid other than 1000.

### HTTPS

The gateway serves plain HTTP unless it is given a certificate. Set
`JARILO_GATEWAY_TLS_CERT` to the path of a PEM certificate (with its chain) and
`JARILO_GATEWAY_TLS_KEY` to the path of its private key, and it serves HTTPS on
its port and no plain HTTP there; the start-up line then says `https://`. With
neither set it behaves as before, and an empty value counts as not set.

A wrong setting ends the start with one message on stderr and exit code 1, before
the port is bound:

- only one of the two set:
  `<the missing variable> is not set, but <the other> is. Set both to serve HTTPS, or neither.`
- a file that cannot be read or is not accepted:
  `Cannot serve HTTPS: the file named by <variable> cannot be used (<code>).` —
  `ENOENT` (no such file), `ERR_OSSL_PEM_NO_START_LINE` (not a certificate),
  `ERR_OSSL_UNSUPPORTED` (not a key), `ERR_OSSL_X509_KEY_VALUES_MISMATCH` (the
  key does not fit the certificate).

Neither the path nor any content is printed. A key protected by a passphrase is
not supported.

The bind address falls in one of three classes: **loopback** (`localhost`,
`127.0.0.0/8`, `::1`), **bridge** (an address of a local interface named
`docker…`, or `br-` and twelve hex digits; `br-lan` is not one), and **network** — everything else, `0.0.0.0` and
`::` included, as is any other host name, whatever it resolves to. On a network
address without TLS the gateway starts, and warns once on stderr and in the log:

> gateway listening on &lt;host&gt; without TLS: the token and every memory cross
> the network in clear. Set JARILO_GATEWAY_TLS_CERT and JARILO_GATEWAY_TLS_KEY,
> or put a TLS proxy in front.

**What a client needs.** Register the MCP server with an `https://…/mcp` URL,
using a host name or IP address that the certificate names in its subject
alternative names. A certificate from a publicly trusted CA needs nothing more.
For a self-signed or private-CA certificate, set `NODE_EXTRA_CA_CERTS` to it in
the environment the hooks run in. Tested: the inject hook in gateway mode gets
its context with it, and reports `gateway unreachable` without it. NOT tested:
the capture hook (which also uses Node's `fetch`) and Claude Code's own MCP
connection — check both on your setup. The installers do not set the variable.

The URLs and probes in this section are written with `http://`; against an HTTPS
gateway, write `https://`. There is no certificate reload (restart the gateway),
no check of expiry or names at start, no client certificates and no redirect from
HTTP. A client that does not trust the certificate sees only
`gateway unreachable`, and neither that remedy nor the doctor mentions
certificates.

### Register it in each container

Once per container; it persists in the container filesystem across `docker start`.
Both headers matter — the second is what tags the container's memories:

```bash
docker exec -u node <container> \
  claude mcp add --transport http --scope user jarilo \
  http://172.17.0.1:8801/mcp \
  --header "Authorization: Bearer $JARILO_GATEWAY_TOKEN" \
  --header "X-Jarilo-Project: <project>"
```

**Check the address first.** `172.17.0.1` is the docker bridge on plain Linux
Docker, but when the daemon runs in its own namespace — Docker Desktop, and
Docker Desktop's WSL2 backend — the host is not there. Test before registering:

```bash
docker exec <container> \
  node -e 'fetch("http://172.17.0.1:8801/mcp").catch(e=>console.log("unreachable"))'
```

If it is unreachable, register with `host.docker.internal` instead and start the
gateway with a bind address this machine actually has (`JARILO_GATEWAY_HOST`) —
`0.0.0.0` reaches containers in that topology, at the cost of also listening on
the LAN, so keep the token strong.

### Session capture from containers

A sandbox session ends inside its container, where the host's SessionEnd hook
never runs. The container posts its transcript to the gateway instead, and the
gateway queues it for the *same* extractor host sessions use — one pipeline, one
set of semantics.

```bash
src/hooks/install-sandbox-capture.sh <container> [project] [operator-name] [user]
```

The installer copies both hooks into the container — `sandbox-capture.mjs` as
the write path and `inject-context.mjs` as the read path — merges SessionEnd +
PreCompact + UserPromptSubmit + SessionStart entries into that user's
`~/.claude/settings.json`, and writes the canonical directive block into their
`~/.claude/CLAUDE.md` between `<!-- jarilo:begin -->` / `<!-- jarilo:end -->`
markers. The user is `node` unless the fourth argument or `JARILO_CONTAINER_USER`
says otherwise; for several users, see
[Several users in one container](#several-users-in-one-container).

All of these merge rather than overwrite, are idempotent (re-running changes
nothing), and correct themselves: re-running with a different project rewrites
the baked-in `JARILO_PROJECT` in every hook command instead of stacking
duplicates. Anything it does not recognise it leaves alone — a settings file that
does not parse, or a CLAUDE.md with one marker and not the other, is refused
rather than guessed at. The project defaults to the container name (a leading
`claude-omc-` is stripped); pass it explicitly to use another. The optional third
argument is the operator name, baked into the container's hook command and
substituted into its directive.

Neither hook stores credentials: both read the gateway URL and bearer token back
out of the container's own `claude mcp add` registration, so register the MCP
server first and the token exists in exactly one place per container. Both exit 0
on every path — no registration, gateway down, unreadable transcript — because a
failing hook breaks the session and losing one capture or one injection is much
cheaper than that.

Watch it work in `~/.jarilo/pipeline.log`:

```
<iso> ingest session=<id> project=<project> bytes=<n>
<iso> run session=<id> status=stored … project=<project>
```

Uploads land in `~/.jarilo/ingest/<key>.jsonl`, overwritten on each post — a
PreCompact posts a prefix, SessionEnd posts the whole file, and the extractor's
own state file keeps re-runs incremental. The key is the session id for the
operator and a hash of owner and session id for everyone else (see
[Capture pipeline](#capture-pipeline)), so one user's upload cannot replace
another's. If the gateway cannot spawn the
extractor, the queue entry survives and the next `--sweep` retries it. A body over
the limit (1 MB on `/mcp`, 25 MB on `/ingest`) is answered 413, whether or not
the request announced its length. An upload refused with 429 or 503 and a
`Retry-After` of 3 seconds or less is sent again by the container hook, at most 3
times within 8 seconds; otherwise a refused upload is lost. Neither hook follows
a redirect.

### Several users in one container

A container can serve any number of OS users, each with a Jarilo integration of
their own. For each user, run the host-side installer once:

```bash
src/hooks/install-sandbox-capture.sh <container> [project] [operator-name] <user>
```

The user can also be given in `JARILO_CONTAINER_USER`; without either it is `node`.
Register the gateway as that user, with that user's own token, which is what makes
them their own owner on the gateway:

```bash
docker exec -u <user> <container> claude mcp add --transport http --scope user jarilo \
  <gateway-url>/mcp --header "Authorization: Bearer <that user's token>" \
  --header "X-Jarilo-Project: <project>"
```

**What the installer does, and does not.** Everything it does in the container it
does *as that user*, never as root, and it makes no file with `docker cp`: a
symlink the user left at `~/.claude/hooks/jarilo-capture.mjs` would otherwise have
root create or hand over any file in the container. It asks the container for the
user's home directory — the environment's `HOME` if that is a directory the user
owns, otherwise the home in passwd, otherwise it refuses and names both — and,
where that user's environment sets `CLAUDE_CONFIG_DIR`, for that directory too (it
must be one the user owns). It writes each file to a temporary name and renames it
into place, so a symlink left at the target is replaced and never followed, and
removes the temporary file if the write fails. It writes the hooks, `.jarilo-version`,
the settings and the directive under that home (or `CLAUDE_CONFIG_DIR`) and nowhere
else. Installing for a second user leaves the first user's files as they were.

Before anything is written, it refuses, naming what it found and saying "Nothing was
changed", when: the container has no such user; the home or configuration directory
is not an absolute path of plain characters (`A-Z a-z 0-9 . _ / -`) owned by the
user; or a hook path, or the version stamp's path, is a directory or a symlink to
one. A container-wide `CLAUDE_CONFIG_DIR` shared by two users fails the second user's
ownership test and is refused, by design. Written files get the user's umask (0644),
where `docker cp` kept the capture hook's 0755: the hook commands run it with
`node`, so that does not matter. Not tested: two real uids in one container were
exercised by hand in a real container, and not by the suite, which cannot become another uid and
mocks `process.getuid` instead; interactive Claude Code in a container was not driven,
only the hook commands.

**The other way**, for a container with this checkout mounted read-only (say
`/opt/jarilo`, owned by root): each user runs `bash /opt/jarilo/src/hooks/install-client.sh`
themselves. It writes nothing into the checkout; the hooks run from it. If a user's
Claude Code has `CLAUDE_CONFIG_DIR` set, the registration is in
`$CLAUDE_CONFIG_DIR/.claude.json`, and the installer, both hooks and `npm run doctor`
read it there, and only there; without it, `~/.claude.json`.

**What keeps users apart:** each has their own uid, their own registration (and so
their own token, which is the owner on the gateway), their own home and their own
[session directory](#where-a-sessions-files-are). **What does not:** root in the
container, and any user who can become root, can read every user's registration and
session files. The hook files, `settings.json` and `CLAUDE.md` in a user's `.claude`
directory are as readable as that user's home directory is (0755 on Debian); they
hold the project and operator names, never a token.

### What the gateway bounds

| What | Bound | Past it |
|---|---|---|
| Uploads being received | 4 per owner, 16 in all | 429, `Retry-After: 2` |
| `/mcp` requests in flight | 16 per owner, 64 in all | 503, `Retry-After: 2` |
| Uploads that start an extraction | `JARILO_INGEST_LIMIT` (60) per owner in ten minutes | queued for the next sweep; past ten times that, 429 |
| Refused requests logged one by one | 10 a minute in each of three kinds: unauthenticated, authenticated, authentication could not run | one line with their count |
| `clients.json` | 500 entries, 50 per owner | the least recently seen are dropped |

The in-flight limits are checked before the body is read. A session id is 8 to 64
letters, digits and `-`, and may not begin with `-`. A `project` argument that is
not a valid project name is ignored, as is `unknown`, and the session's own
project is used; an empty one means no project.

What goes out and into the log is cut as well. A tool's error reaches a caller as
its first 2,000 characters with every absolute path (at least two names, as in
`/a/b`) replaced by `<path>`, and as a fixed sentence while the host's
configuration cannot be read. Tool arguments are logged cut to 300 characters.
The patterns snapshot the gateway sends carries no exemplar vectors.

### Hook versions

The hooks send their version (`X-Jarilo-Hook-Version`): in a checkout it is the
package's, and the container installer writes `.jarilo-version` beside the hooks.
The gateway keeps the last one seen per owner and project in
`~/.jarilo/clients.json` (mode 0600), with the time and never a token, address or
path. It is written for an upload that was accepted and for an injection, not for
a model's own `memory_load`. `npm run doctor` warns about each client seen in the
last 30 days that is not on the host's version. For a container, re-run
`install-sandbox-capture.sh` (for each user in it); on a client machine, update the
checkout and run `npm run install:client`. A container installed before this existed reports no
version until it is installed again.

### The session directory

A container is one project, and its registration says which. A laptop has many, so
one registered name does not fit: instead the client sends the directory the
session runs in, and the gateway works the project out from it as the host does.

**How to send it.** Recommended, in the URL (the single quotes stop your shell
expanding `${PWD}`; Claude Code expands it when it connects):

```bash
claude mcp add --transport http --scope user jarilo 'https://<host>:8801/mcp?cwd=${PWD}&end' \
  --header "Authorization: Bearer <token>"
```

The closing `&end` says the path arrived whole: a `cwd` in a URL that does not end
with it is ignored, so a registration made without it has to be made again.

Or in a header:

```bash
claude mcp add --transport http --scope user jarilo https://<host>:8801/mcp \
  --header "Authorization: Bearer <token>" --header 'X-Jarilo-Cwd: ${PWD}'
```

To change an existing registration, remove it first:
`claude mcp remove jarilo -s user`.

**A request's project** is, in this order: the tool call's `project` argument, the
`X-Jarilo-Project` header, the name derived from the directory, then `unknown`.
The derived name is what the host would use: the private project the directory
lies in (spelled as declared), else the repository of a session worktree, else the
directory's name. It is also the session's own project, which decides what is
shown and what may be changed. A directory name that is not made of `A-Z`, `a-z`,
digits, `.`, `_` and `-`, or is longer than 64 characters, is turned into one:
each run of other characters becomes `-`, the ends are trimmed and it is cut to
64; with nothing left it is `unknown`. A private project is recognised only in the
path as it came, and a made name that matches one is `unknown`. The host uses a
directory's name as it is, so one folder can be named differently there and
through the gateway.

**What the gateway accepts.** `X-Jarilo-Cwd` or the URL's `cwd` parameter, on
`/mcp` and `/ingest`; when both are valid the header wins. The parameter is read
from the URL's query, which must end with `&end`. After decoding it must
be an absolute path (`/…`, or a drive letter with `:\` or `:/`) of at most 1024
characters, with no control character and without `${`. Anything else is ignored:
no error, and it is not repeated back. The parameter is never logged or answered.
On `/ingest` the directory counts only when the upload names no project in
`X-Jarilo-Project` or `?project=`.

**The two client hooks** (inject in gateway mode, and capture) use the
registration's `X-Jarilo-Project`, else `JARILO_PROJECT`, else no project.
Without the registration's header they also send `X-Jarilo-Cwd` with the directory
from their hook payload. They remove the `cwd` and `end` parameters from the
registered URL. `npm run install:client` prints one note when the registration has
no project header, no directory header and no `cwd` in its URL, or when the URL's
`cwd` has no closing marker.

**What each form carries**, measured with Claude Code 2.1.346 against a stub
server. The header form connects from 8 of these 11 directory names, the URL form
from all 11 (measured before the `&end` marker was added; the `a#b` row is what
the gateway does with a cut URL now):

| Directory name | Header | URL |
|---|---|---|
| `plain`, `two words`, `é`, `a&b`, `a+b` | arrives | arrives |
| `č`, `проект`, `項目` | **does not connect at all** | arrives |
| `a#b` | arrives | the directory is ignored |
| `100%` | arrives | the directory is ignored |
| `a%41b` | arrives | **read as `aAb`** |

**Limits.**

- URL form: a `#` anywhere in the path cuts the URL there, the closing marker
  included, so the directory is ignored. A path that itself contains `&end#`
  arrives cut just after `&end` and is believed. A `%` followed by two hex digits
  is decoded to another character; any other `%` gets the directory ignored. An
  `&` followed literally by `session=`, `project=` or `cwd=` cuts the path.
- Header form: with a character above U+00FF in the directory (`č`, `š`, Cyrillic,
  Chinese and so on) Claude Code does not connect.
- A session whose directory is ignored or cut is not protected as a private
  project's session: what it saves can be shown everywhere.
- An upload that names no project and whose directory gives none is queued under
  `unknown`: an upload is never refused for want of a name.
- `PWD` is where Claude Code was started, not where a later `cd` went. The hooks
  send the current directory, so after a `cd` into a subdirectory, injected
  context and uploads can carry the subdirectory's name while tool calls keep the
  starting one. A private project is still recognised from anywhere inside it.
- `PWD` must be set. If it is not, the literal `${PWD}` is expected to arrive, and
  is ignored (measured for the header, not for the URL).
- The value is the caller's word. It is a project boundary, not a security one.
- A private-project declaration that cannot be read fails every `/mcp` request
  that names a project or relies on the directory (HTTP 500). An upload is still
  queued, and its extraction fails until the declaration can be read.

### Gateway environment

| Variable | Default | Purpose |
|----------|---------|---------|
| `JARILO_GATEWAY_TOKEN` | *(none — required)* | Bearer token; the gateway refuses to start without it |
| `JARILO_GATEWAY_HOST` | `172.17.0.1` | Bind address (the docker bridge). The image sets `0.0.0.0`, inside its own network |
| `JARILO_GATEWAY_PORT` | `8801` | Bind port. In the compose file it is also what the published mapping's container side uses |
| `JARILO_GATEWAY_PUBLISH_PORT` | `8801` | Host side of the published port, `127.0.0.1` only. Read by Compose from the shell or `.env`, **not** from `gateway.env`; the container does not see it. For a second stack give it to that stack's commands only |
| `JARILO_GATEWAY_PLAIN_HTTP` | *(unset)* | `behind-proxy` says that only loopback or a TLS proxy is in front of the port, and turns the plain-HTTP warning on a network address into one info line. The compose file sets it. Any other value keeps the warning |
| `JARILO_GATEWAY_SWEEP_MS` | `1800000` (30 min) | The gateway starts `extract.js --sweep` when it is listening and then at this interval, never two of its own at once. `0` = never; any other value is held to between 60 s and 24 h, with one log line when it was changed |
| `JARILO_CONTAINER` | set by the image | `1` in the gateway image: the doctor runs in gateway mode, claims record the pid namespace, and the start-up check on private projects applies |
| `JARILO_PRIVATE_PROJECTS` | *(unset)* | In the image the gateway refuses to start on a store that holds records when this, or `privateProjects` in `config.json`, is not set (an empty value means none). See [Run the gateway in a container](#run-the-gateway-in-a-container) |
| `JARILO_OWNER` | `local` | The owner whose records the gateway shows; set it to the owner the install that filled the store runs as |
| `JARILO_EXTERNAL_UNATTENDED` | *(unset = off)* | The gateway's own setting for [sessions without permission prompts](#sessions-without-permission-prompts) |
| `JARILO_GATEWAY_TLS_CERT` | *(unset)* | Path of the PEM certificate (with its chain). Set together with the key to serve [HTTPS](#https) |
| `JARILO_GATEWAY_TLS_KEY` | *(unset)* | Path of the certificate's private key, without a passphrase |
| `JARILO_GATEWAY` | set by the gateway on itself | Disables CWD-based project tagging |
| `JARILO_INGEST_LIMIT` | `60` | Uploads by one caller that may start an extraction within ten minutes. Past it an upload is still stored, and waits for the next sweep; past ten times it, the gateway answers 429. `0` switches the limit off |
| `JARILO_HOME` | `~/.jarilo` | Where `/ingest` writes transcripts and queue entries (`/data` in the image) |
| `QDRANT_COLLECTION` | `jarilo_memories` | Set explicitly to opt into isolation mode |
| `REDIS_PREFIX` | `jarilo` | Set explicitly to opt into isolation mode |
| `JARILO_QDRANT_API_KEY`, `JARILO_REDIS_PASSWORD` | *(unset)* | The stores' passwords. See [Port lockdown and store passwords](#port-lockdown-and-store-passwords) |

## Team mode

Several people can use one Jarilo. Each has their own memory — nobody is shown anybody
else's — and there is one shared **team space** that everyone can read and that holds only
what someone chose to publish.

It is the same gateway the sandbox containers use, with one difference: a token says *who* is
calling. A gateway with no users on record is exactly the single-user gateway described above.

### Add people

On the host that runs the gateway:

```bash
npm run user -- add ann            # prints ann's token, once
npm run user -- add bob --admin    # an admin can withdraw what others published
npm run user -- list
npm run user -- rotate ann         # a new token; the old one stops working
npm run user -- revoke ann         # the token stops working; ann's memories stay
```

Tokens are stored as SHA-256 hashes in `~/.jarilo/users.json` (mode 0600): a copy of that file
lets nobody in. A user id is letters, digits and `. _ @ -`; it may not begin with `@`, and it
may not be the operator's own owner id.

An id is all that ties a memory to a person, and removing a user leaves their memories — and
whatever they published — in the store ([removing them whole](#for-the-operator) is a
separate step). So `add` asks the store first and refuses an id that
already owns memories or still has publications: the new person would be handed all of them.
Add `--inherit` if that is what you mean. It also refuses when the store cannot be asked;
`--inherit` skips the question. The id comes first, then the options.

The operator's token (`JARILO_GATEWAY_TOKEN`) keeps working. It is the owner the installation
is configured as — a team of one — with admin rights. A running gateway picks up a change to
the users file without a restart.

### Join a team

On each person's own machine. It needs a checkout of this repository — for two hook files —
and node. No stores, no build.

```bash
git clone https://github.com/vedraan/jarilo.git && cd jarilo

# with the gateway URL and the token the operator gave you; keep the single quotes
claude mcp add --transport http --scope user jarilo '<gateway-url>/mcp?cwd=${PWD}&end' \
  --header "Authorization: Bearer <your token>"

npm run install:client -- <your-name>     # the name is optional
```

The `?cwd=${PWD}&end` is how your tool calls are filed under the project you are
working in; without the closing `&end` it is ignored. A `#` anywhere in the
directory's path cuts it short, and the gateway then ignores it: tool calls are
filed under `unknown`. The other way is a header, added to a URL ending in
`/mcp`: `--header 'X-Jarilo-Cwd: ${PWD}'`. With it Claude Code cannot connect from
a directory with letters such as `č`, Cyrillic or Chinese. Both forms and their
limits are under [The session directory](#the-session-directory).

`install:client` registers the hook that uploads a finished session, the one that injects
memory at the first prompt and the one that releases it at session start, and writes the
directive block. It never sees the token: both hooks read it from that registration each time
they run. A session's project is the one worked out from the directory it runs in, unless the
registration names one. It refuses on a machine
that has the host integration, where it would capture every session twice. For an HTTPS gateway
with a private certificate, see [HTTPS](#https).

### What each person sees

- **Their own memory**, as in single-user use: facts, episodes, goals, patterns. Every request,
  every uploaded transcript and every extraction runs as its caller, and the store filters by
  owner inside the query.
- **The team space**, wherever memory is *shown* — the injected context, `memory_search` and
  `memory_timeline` — with each record marked `(team: name)` and one line saying what the mark
  means. In the timeline a record with no date reference is dated by when it was published.

From the moment a user is on record the gateway runs in strict mode: an operation outside
somebody's scope is an error rather than a fall-back to the operator, and a record with no
owner is shown to no one. The extractor and `npm run purge` decide the same way, from the users
file, wherever they are started — the host's own hooks start an extractor too.

A memory that carries a mark — `(team: name)` or `(external)` — is always shown as ONE line,
with only plain tags. Its text was written by somebody else, or drawn from a page, and a line
break in it could otherwise pass for a separate, unmarked entry or a heading of the context.
The same holds wherever a memory is quoted — search results, the timeline, the reflection
report, and the notice that offers to replace a near-duplicate, which shows the mark too.

### Publishing and withdrawing

Nothing reaches the team space on its own.

| Tool | What it does |
|------|--------------|
| `memory_share` | Publishes a copy of one of the caller's own facts, marked with their name. Their memory stays private. Publishing the same memory twice does nothing; publishing what the team space already says adds nothing and names who said it |
| `memory_unshare` | Withdraws a record. Only its publisher or an admin may. Where the source is the caller's own, the session must also be one that may [change it](#who-may-change-a-record), admin or not; `npm run team -- withdraw` works from anywhere |

Episodes, goals and patterns are refused: they are one person's narrative, commitments and
tripwires. So is a [state fact](#state-facts), which would never leave the team space. The conversation excerpt a memory may carry is not copied. A memory that came from
outside content keeps its `(external)` mark when published. A released record of a
[private project](#private-projects) is published from that project's own session, and its copy
reads `project:private` instead of the project's name, so other projects can read it.

The rest of the system treats the team space as readable at most. Extraction and arbitration
never see it, so a session cannot merge into, replace or delete a team record. Duplicate
detection ignores it, so saving privately what the team also knows is allowed. It is never
promoted or pruned: a record stays until it is withdrawn.

A published copy follows its source in two cases. If the pipeline later finds that the source
was saved after an outside read and marks it `(external)`, the copy takes the mark. If the
session that wrote the source is purged, the copy is withdrawn with it. A copy also records the
session of its source (`publishedSession`, never shown to a reader), so a purge of that session
still finds it after decay has pruned the source. A memory saved and published before its
session was captured gets the real session on its copy when the pipeline attributes it. Copies
published before this was recorded do not have it, and publishing the same memory again does
not add it. Links
(`memory_link`) join only a caller's own memories: a link onto a team record or somebody else's
is refused.

### For the operator

```bash
npm run team                    # what is in the team space, and who published it
npm run team -- shown <id>      # who has been shown one record, and when
npm run team -- withdraw <id>   # take one down

npm run purge -- --owner ann --session <id>     # purge works per person here
npm run purge -- --owner ann --all              # count everything ann has
npm run purge -- --owner ann --all --delete     # remove ann whole
```

Every showing of a team record is appended to `~/.jarilo/shown.log` — who, when, where
(injection or search) and the ids, never content — so that when a record is withdrawn you can
tell who had already been told it. Past 5 MB the file is renamed to `shown.log.1`, replacing
the older one, and `shown <id>` reads both.

`--all` covers facts, episodes, goals and patterns, superseded ones included, with their links
and cached copies, the records that person published, and their sessions still waiting in the
queue with the uploaded transcripts of those. Nothing superseded is restored. It refuses,
changing nothing, for the operator's own owner, for `@team`, and for an id that still has a
token (`npm run user -- revoke <id>` first), and it cannot be combined with `--session` or
`--external-only`.

It also counts and removes that person's entries set aside in `queue/failed/`, with their
uploads. With `--delete` it refuses while an extractor holds one of their queued sessions. What `--all` leaves: the uploaded transcripts of sessions already processed (pruned
after 30 days) and the state files; anything an extractor already running for that person still
stores; existing backups and exports; and ids in `shown.log`, `pipeline.log` and `jarilo.log`.

### What to know before relying on it

- Transcripts are extracted **on the gateway host**, under its own Claude login. Whoever
  operates that host can read an uploaded transcript until it is pruned. The extraction call
  itself gets no tools, starts no MCP server and does not inherit the gateway's token.
- Without a certificate the gateway serves **plain HTTP**. Its default address is the docker
  bridge of one machine. For people on other machines, give it a certificate ([HTTPS](#https)),
  put it behind a reverse proxy that terminates TLS, or keep it on a private network (a VPN, a
  tailnet): a bearer token sent in clear is a token for anyone on the path.
- Each upload starts an extraction on the host, so they are limited per person: 60 in ten
  minutes, `JARILO_INGEST_LIMIT`. Past the limit an upload is still stored and queued — nothing
  a session said is dropped — but it waits for the next sweep instead of starting an extraction
  of its own. The limit counts extractions started, so a steady stream above it is slowed
  down, not stopped. Only past ten times the limit, counted in uploads, is one refused. All
  the containers of one operator count as one person.
- Uploaded transcripts, queue entries and the log are created readable by the gateway's account
  only. A `queue`, `ingest` or `state` directory that already exists with a wider mode is
  tightened to 0700.
- Signing in through a company identity provider is not built. `authenticate()` in
  `src/identity.ts` is the one place it would go.
- Memory tools called from a teammate's machine are filed under project `unknown` unless the
  registration sends [the session directory](#the-session-directory) or a project header, or
  the call names a `project`. `npm run install:client` says so when neither is sent.
- One team per gateway.

## Private projects

Memory is retrieved across projects on purpose: what was learned in one is often what
another needs. A personal project is the exception — its lines do not belong in an unrelated
session. Declare it private and its memory is shown in its own sessions and nowhere else.

```jsonc
// ~/.jarilo/config.json
{ "privateProjects": ["my-journal"] }
```

or `JARILO_PRIVATE_PROJECTS=my-journal,another`. A project is the name of the directory its
sessions run in; on a gateway it is the name in the `X-Jarilo-Project` header, or else the one
worked out from [the session directory](#the-session-directory). The declaration is read at
every session start, so there is nothing to restart; one that cannot be read is an error, never
"nothing is private".

A directory inside a private project is that project: a session started in a subdirectory
belongs to it, under the name it was declared with. A captured session is private if any
part of it was: with any transcript line written inside a private project's directory, it is
that project's, wherever it ended (of several, the one with the most lines). Inside the directories of two private
projects, the innermost one decides. That holds where a project is read from a directory, on
the host and on a gateway. A project header is taken as it says, apart from letter case.

A private project's name in another letter case is rewritten to the declared spelling: in
directories, in tool arguments, in `project:` tags a model supplies and in the gateway's header.

What a session is shown depends on its own project, never on a project named in a call. What it
covers, in a session of any OTHER project and in one with no project:

- **Everything injected**: Core Memories, relevant context, what is reached through links, the
  last-session narrative and the mood line.
- **Everything asked for**: `memory_search`, `memory_episodes`, `memory_timeline`,
  `memory_reflect` and `memory_intuition` answer for the session's own project. `memory_load`
  takes a `project` parameter, which chooses what the context is built around and not what may
  be shown. There is no parameter that asks for a private project's memory from outside it:
  there its name is ignored, and its tag as a filter matches nothing.
- **Patterns**: a [tripwire](#pattern-tripwires) created in a private project's session belongs
  to it. It fires, lists and counts there only, and other projects are told there is no such
  pattern.
- **Saving**: `memory_save` does not quote a private project's record in its near-duplicate
  notice.
- **Publishing**: `memory_share` refuses a private project's record from any other project's
  session, released or not, and from its own project's session until it is released.

A **released** record is shown in other projects without saying where it is from: the project's
tag reads `project:private`, the `scope:` tag that released it is left off, and an episode's
project reads `private`. This happens once, where records are loaded for a session. Promotion,
pruning, purge, backup and export see records as stored.

A record is private by its project tag, also when it carries another project's tag too. Code
writes that tag — on every fact the pipeline stores, on every save made in a private project's
session whatever else it is filed under, and through an update — and an episode records the
project of its session. A model is never asked.

### Who may change a record

Changing is narrower than showing, and one rule covers every way of doing it: updating,
replacing or retiring through `supersedes`, merging into, folding a restated goal into,
recording progress on, and linking.

- A session in no private project changes only records of no private project. A **released**
  record is shown there and is read-only: it cannot be replaced, linked, merged into or
  published from there, since publishing marks the source.
- A private project's session changes only that project's own records that it may be shown.

A pattern follows the rule for `update`; muting and unmuting work on any pattern the session
is shown, except a released one outside its project. `memory_unshare` follows it for the
source of the record. Updating a goal or a pattern drops its release.

A goal the session cannot change is listed among the goals with `(read-only here)` in place of
its id, with no staleness marker and no prompt: `memory_goal` would refuse whatever the answer
was.

So a goal restated in another project becomes a new goal there, and a private project's session
cannot record progress on a public goal. In the tools, every write that names an id asks the
rule. Ids that `supersedes` leaves out are never named and are reported as one count, the same
whatever the reason; `memory_link` and `memory_goal` answer `No memory with that id in this
project.` If the store cannot be asked, the call fails. The searches that pick a record to merge
into — the goal fold, arbitration's neighbours, the replacement of an external record — carry the
rule inside the query, and the goals extraction is offered and may move are filtered by it. The
near-duplicate notice offers `supersedes` only for a record the session may change.

Goals have one door. They are created and changed by `memory_goal` and by the pipeline, which
moves them and creates the ones [stated in conversation](#goals-stated-in-conversation);
`memory_save` and `memory_consolidate` refuse a call that names a goal in `supersedes`, and
`memory_goal` changes only goals that are still believed.

Dropping a new fact because something stored already says it changes nothing stored, so it
follows what may be *shown*: a fact stated in a public project is stored even if a private
record already says the same. A session's own memory that reads like an external record
replaces it only when the session may change that record; otherwise it is stored beside it,
marked external.

A session other than a private project's own cannot write that project's tag through
`memory_save`, `memory_consolidate`, `memory_goal`, `memory_pattern`, arbitration or the
pipeline's tagging. `memory_consolidate` files a memory under the session's project exactly as
`memory_save` does, also one that arrives with no project tag.

Two things cross on purpose:

- **A stalled goal is still raised elsewhere, without its text**: *"A goal in a private
  project — 30 days without progress (id: not shown here)"*. The nudge is kept; the content,
  the project's name and the id are not. `memory_goal` given such a goal's id from another
  project's session refuses.
- **A single record can be released.** Some of what is learned in a private project is general
  — a preference, a habit of working.

```bash
npm run scope                    # the private projects and what each keeps in
npm run scope -- list <project>  # its records and ids, long-tier first; counts mis-cased tags
npm run scope -- release <id>    # show this one in every project's sessions
npm run scope -- hold <id>       # take that back
```

Only that command releases a record: the tag it sets is stripped from every save, extraction
and update, so a model cannot let anything out. An update to a released record is private
again until it is released again.

Worth knowing: promotion, pruning, purge, backup and export see everything; arbitration
compares a session's facts with what that session may change, and duplicate detection with
what it may be shown. A directory is matched
by name against every directory in the path, so a private project called like a common parent
(say `projects`, with checkouts under `~/projects/…`) would take in every session beneath it:
declare a name that is one project's directory, not a parent's. Pattern names are one
namespace: `create` with a private pattern's name from another project answers that it already
exists. Fires of an untagged pattern recorded on a private project's sessions count in the
statistics everywhere. What a server started in a public directory saves is not retagged when
the session turns out to have been inside a private project. Records stored under a differently-cased tag
before this was built keep that tag and are **not** private; `npm run scope -- list <project>`
says how many there are. Episodes stored before projects were recorded have none
and are not private; the pipeline log can name the project of most of them. On a gateway the
declaration is the installation's, not each person's.

## Known limits, and what was decided against

**The one lesson worth keeping from an early list of planned improvements:** every item on it
was plausible, and none of them was the problem. The problem was a one-line filter bug plus
three assumptions about who writes memory. Measure what the system actually did before
reasoning about what it might need.

### Limits that will stay

- *Outside content fetched by the shell is not marked.* See
  [Where a memory came from](#where-a-memory-came-from).
- *The external mark ends when you next type.* See
  [Where a memory came from](#where-a-memory-came-from).
- *A session that opens with a slash command spends its one injection on it.*
  `UserPromptSubmit` fires for slash commands, so `/model …` as the first prompt becomes the
  retrieval query. Only "relevant context" degrades: pinned memories, episodes and goals do not
  depend on the query. None of 24 recorded sessions began with a slash command, so the
  alternative (skip the claim, and give an all-slash session nothing) was not worth its own
  failure case.
- *The extraction call runs with the operator's own Claude Code settings and login.* Tools, MCP
  servers and the gateway token are withheld from it; the user-level settings are not, because
  they can be where the login itself lives (an API-key helper, a cloud provider's environment).
  So keeping the pipeline's own sessions out of the pipeline rests on each hook checking
  `JARILO_PIPELINE`, and a test asserts that every hook does. A hook-free settings file for the
  child was considered and not used for that reason. Whether account-level connectors are also
  off under `--strict-mcp-config` is unverified.
- *Tier-2 pattern matching is host-only.* A container has no route to the embedding model, and
  giving it one is a new authenticated surface on the gateway. It is not built: whether tier 2
  earns its keep on the host is decided first (see [Pattern tripwires](#pattern-tripwires)).
- *Sign-in through a company identity provider is not built.* Tokens are issued by
  `npm run user` and never expire. `authenticate()` in `src/identity.ts` is the one place that
  would verify signed tokens instead (issuer, key set, which claim is the owner id).
- *Contradictions are not found by similarity.* Most of the labelled contradictions score above
  the band reflection searches, and the band itself is mostly other pairs. See the
  [first measurement](#measuring-retrieval-the-thresholds-and-extraction).
- *There is no CI.* The suites need Qdrant, Redis and Ollama running, and are run by hand.
- *A record stored before origins existed is trusted*, and nothing can say after the fact where
  it came from.
- *Path redaction in a gateway error stops at a space*, so a path with spaces in it is only partly
  replaced.
- *The gateway's in-flight limits are per owner*, and every container of one operator is one owner.
- *A gateway response that is never read holds its request slot* until the socket closes.
- *Passwords do not protect against a process running as the same user*, against anyone who
  can run `docker inspect` or `docker exec` on the containers or read their volumes, or
  against traffic on the loopback. They are the boundary against other containers, not
  against the machine's own users. See
  [Port lockdown and store passwords](#port-lockdown-and-store-passwords).
- *A rotation of the store passwords has a window*: from `stores:secure -- --rotate` until
  `docker compose up -d`, every new process is refused. It is refused unless a verified
  backup under an hour old exists, and the order is printed, but the window is there.
- *Ollama has no credentials.* It holds models and no memory.
- *Switching to a permission mode without prompts mid-session removes nothing.* Memory is
  injected at the first prompt of a half, and the search tools are not told the mode. See
  [Sessions without permission prompts](#sessions-without-permission-prompts).
- *A session's directory for its files is reported on every prompt* while it is unusable:
  the only cure is the remedy it names.
- *The old place of a session's files is cleaned only by its own user.* Another user's
  leftovers in the top level of the temporary directory stay until that user's own
  release or sweep.
- *Claims in a container cannot be checked across a pid namespace.* A claim whose pid
  cannot be judged holds its entry for up to an hour, and where a runtime gives a
  restarted container a new namespace that was not found, so not tested. After a reboot
  of a plain Linux machine the host's own namespace looks the same as before, and the hour
  is accepted there too.
- *Compose was tested as v5.5.1 only*, and the gateway image's CLI is pinned to 2.1.346,
  the base image by tag, not digest. A TLS proxy, plain Linux
  Docker and the GPU file together with the gateway file were not tested. A real one-year
  login token was, by hand, on 2026-12-15.

### Left as they are

Reviewed, and left as they are.

- *Only marked memories are flattened to one line.* Your own memory containing a newline renders
  as stored, which matters only if your own extraction was fed hostile text; the origin marks and
  the split arbitration call are the defence there.
- *A session fact that reads like an external memory replaces it and stays external*, because
  code cannot tell your correction from the assistant's restatement. That would need extraction
  to say which speaker each fact came from.
- *A `memory_save` made after an outside read is trusted until its own session is captured.*
  Another session's arbitration can merge it into a trusted memory in that window, and the later
  demotion then finds only the superseded record.
- *The upload limit bounds extractor processes and disk, not model spend*, and it is per owner:
  every container of one operator counts as one. An upload refused for longer than the hook can
  wait is lost.
- *A backup the store refuses for a moment is not retried at once*; the next sweep takes it.
- *Nothing runs on a timer.* A queued session that is waiting — deferred, or between retries — is
  taken when some extractor next starts.
- *`npm run user -- add` asks the collection its own shell is configured for.* With a different
  `QDRANT_COLLECTION` than the gateway's, it answers that the id owns nothing.
- *A purge of an owner leaves the state file of a session that already finished* until the
  30-day prune: the file key of a finished session cannot be worked out without its
  session id.
- *A published record cannot be corrected*, only withdrawn and published again.
- *The 8K memory cap is per owner*, so a shared store holds up to people × 8K, with no limit
  above that.
- *The marker file names are still composed outside the inject hook* by `intuition.ts`, which
  reads `.fired` (from the session directory, through `src/session-files.ts`), and by the
  extractor's pruning, which matches the prefix.
- *`memory_intuition`'s "this session half" can be stale after `/clear`*: the stdio server's
  session id is fixed when it starts.
- *"fired N×" counts recorded fires*: a session the extractor judges too trivial for an episode
  keeps no outcomes.
- *`.fired` is read and rewritten without a lock*, so two prompts submitted at once could both
  signal.
- *Goals and patterns written through their tools carry no origin*: a model talked into creating
  one is not caught by the pipeline's attribution, only by the goal list and the pattern list
  being visible.
- *A state fact's lifetime is counted from when it was written*, not from when it stops being
  true. One stored while the tier was still `short` stays short.
- *Similarity alone decides which state replaces which*: two different states that read 0.87 or
  more alike leave only the later one current, one record is replaced per write, and a record
  published before `npm run reconcile` marked it keeps its team copy.
- *A goal only the assistant stated is not created*, and a stated goal folded into one marked
  `(external)` keeps the mark; `memory_goal` lifts it.
- *The URL form of the session directory names no directory when the path holds a `#`*, and `PWD`
  is where Claude Code was started. See [The session directory](#the-session-directory).
- *Records an arbitration `DELETE` retired before it recorded its session* cannot be restored by
  a purge.
- *A `memory_consolidate` memory stored as external because it reads like one* keeps the session
  id the model supplied.
- *A purge with `--external-only` can bring back older outside content*, when what it deletes is a
  fact that had replaced it.
- *A run that fails after it deleted an external memory* no longer sees that memory on its retry,
  so a session fact restating it would be stored as trusted. Auto-linking and episode storage can
  also fail a run after its facts are stored. Neither was tested.
- *An installer that replaces a file by rename* makes the user running it its owner, and breaks
  hard links to it.

### Decided against

- *Shrinking the full context until it fits inline, instead of a
  [compact view plus a file](#why-a-compact-view-and-a-file).* Measured 2026-12-12: the full
  rendering was 24–45 KB, and its bulk is the memory texts themselves (20 relevant-context items
  alone were 18.8 KB), not the snippets and tag lists; no trimming of those brings it under the
  10,000-byte inline limit. The file was read in 3 of 20 session halves, which is what it is
  for: depth on demand.
- *A self-model memory the assistant revises at every consolidation*, *injecting detected
  contradictions as stated uncertainty*, *summarising a tag cluster into one memory*, and
  *tracking predictions against outcomes.* None is built. Each adds a model-written record or an
  extra pass per session to a store whose measured problems were elsewhere (see the lesson at
  the top of this section); a self-model can be kept by hand as an ordinary long-term memory,
  and `memory_reflect` reports contradictions on request.
- *A second confidence formula for small stores.* The relative baseline is unreliable under
  roughly 200 memories; a store passes that within weeks of real use, so a second formula for
  the first weeks was not worth carrying.

### Settled — do not reopen without new evidence

- **Scaling:** validated to 5.6K vectors with zero degradation, against an 8K cap and a live store
  of a few hundred points. `npm run test:stress` writes 5,600 debris vectors; it served its purpose.
- **One memory universe for sandboxes and host** (2026-09-30), separated by `project:` tag like any
  two projects. The containers run the operator's own projects, so an isolated collection would
  only wall off cross-project context; per-sandbox collections were considered and rejected. The
  trust boundary is the bearer token and the store passwords; the loopback ports add to it on
  plain Linux and nothing on Docker Desktop.
- **Goal scoping:** injection is project-scoped, with a compact view of other projects' stalled
  goals; extraction is offered every active goal the session may change. `JARILO_GOALS_ALL` and
  `JARILO_GOALS_NAG` adjust it.
- **Write path:** the background capture pipeline is primary; `memory_save` is the deliberate,
  manual path, with `supersedes` as the way to correct.
- **Selfhood framing** (kept because it is true): everything here is functional approximation —
  a self-model isn't self-awareness, emotional priming isn't emotion, cross-session goals aren't
  intentionality. They function *like* those things within this collaboration. The serpent
  builds what it can, and stays honest about what it can't 🐍

## Project structure

```
Dockerfile               — The gateway as an image (npm run test:image builds it)
.dockerignore            — Keeps .git, .env*, gateway.env and logs out of the image
docker-compose.yml       — Qdrant, Redis, Ollama and the warm-up sidecar; ports on loopback, store passwords
docker-compose.gpu.yml   — The NVIDIA override for Ollama
docker-compose.gateway.yml — The opt-in gateway container: two networks, two volumes, a health check
gateway.env.example      — Settings and secrets for the gateway container; copy to gateway.env
src/
  mcp/
    server-core.ts       — Tool registration shared by both entry points (buildServer())
    server.ts            — stdio entry (what Claude Code spawns)
    http-server.ts       — HTTP entry: authenticated sandbox gateway (/mcp + /ingest + /healthz)
    gateway-listen.ts    — TLS settings, what a bind address exposes, the private-projects start-up check, the sweep interval
    gateway-ingest.ts    — Transcript upload: sanitizers, the file key, queue entry writing
  memory/
    db.ts                — The one door to the vector store: owner filter, owner stamp, dropped-socket retry
    store.ts             — Memory CRUD, search, promote, prune, episodes, budget enforcement
    embeddings.ts        — Ollama embedding client (port 11435, mutex serialization)
    consolidation.ts     — Session-end consolidation with episode + auto-linking
    decay.ts             — Importance scoring + exponential decay
    inject.ts            — Context window builder (5 sections + intuition)
    retrieval.ts         — Multi-hop retrieval engine (vector + graph)
    reflection.ts        — Memory health analysis (two-tier contradiction detection)
    intuition.ts         — Intuition signals (relative baseline, familiarity, patterns)
    goals.ts             — Goal identity + in-place update
    patterns.ts          — Pattern tripwires: validation, cue compilation, in-place updates, fire stats
    team.ts              — The team space: publish, withdraw, who was shown what
  pipeline/
    extract.ts           — Capture pipeline CLI: slice → extract → arbitrate → consolidate
    transcript.ts        — Claude Code JSONL slicing; marks what came from outside the conversation
    prompts.ts           — Extraction + arbitration prompts
  ops/
    backup.ts            — Backups: snapshot off the server, Redis dump, manifest, retention, restore drill
    doctor.ts            — `npm run doctor`: what is wrong with this installation, and what to run
    purge.ts             — `npm run purge`: list and remove what one session left in memory
    users.ts             — `npm run user`: issue, rotate and revoke per-user tokens
    team.ts              — `npm run team`: the team space, for the operator
    scope.ts             — `npm run scope`: private projects; release one record, or take that back
    export.ts            — `npm run export` / `import`: the store as JSON lines
    eval.ts              — `npm run eval`: retrieval, thresholds and extraction against a labelled set
    reconcile.ts         — `npm run reconcile`: mark the state facts stored before the flag existed
    patterns-report.ts   — `npm run patterns:report`: what the tripwires did, from pipeline.log
    stores-secure.ts     — `npm run stores:secure`: passwords for Qdrant and Redis, and their rotation
    healthcheck.ts       — The gateway image's health check: GET /healthz on its own port
  cache/redis.ts         — Redis cache + associative link graph
  logger.ts              — File-based logger with source tags (~/.jarilo/jarilo.log)
  is-main.ts             — Was this module run as a script, or imported?
  project.ts             — The project a directory belongs to, apart from the MCP server
  owner.ts               — Who a memory operation runs as (process-wide, or per request)
  scope.ts               — Private projects: who declares them, which records they cover
  identity.ts            — Who a bearer token belongs to: the operator, or a user on record
  store-credentials.ts   — The one place that says what the stores' passwords are, and what a refusal is
  external-unattended.ts — The setting and the rule for leaving external memories out of unattended sessions
  session-files.ts       — Where the inject hook keeps a session's files: <tmp>/jarilo-<uid>/
  types/memory.ts        — All interfaces, constants, and type contracts
  tests/
    scaling.test.ts      — Scaling limit validation (19 tests)
    stress.test.ts       — Realistic stress test to 5.6K+ vectors (20 tests)
    pipeline.test.ts     — The pipeline suite: set-up, helpers, the part loader and four order-bound tests (2567 with its parts)
    parts/               — Its tests, one file per area, loaded and run by pipeline.test.ts
    e2e.test.ts          — End-to-end: real Claude Code sessions against a scratch store (npm run test:e2e)
    image.test.ts        — The gateway image, end to end, in a second compose project (npm run test:image, opt-in)
    secure-stores.test.ts — Passwords on the stores, against real containers (npm run test:secure-stores, opt-in)
    suite-credentials.ts — Gives the suites the stores' passwords from the environment or the main checkout's .env
    fake-docker.ts       — A `docker` stand-in for the container installer's tests
    migrate-embeddings.ts — One-time re-embed with task prefixes
    measure-inline-threshold.mjs — Re-derive the inline additionalContext limit
    fixtures/pattern-corpus.json — Invented tier-1 corpus: ~30 positives, ~30 near-miss negatives
  hooks/
    capture-session.sh   — SessionEnd + PreCompact capture hook (host sessions)
    sandbox-capture.mjs  — The same, inside a container: POSTs to the gateway
    inject-context.mjs   — UserPromptSubmit: compact view inline, full context to a named file, pattern signals; `--release` removes a session's files
    inject-local.ts      — The one module of dist that hook imports in local mode: a typed function per operation
    jarilo-directive.md  — Canonical behavioral block for both CLAUDE.md files
    install-sandbox-capture.sh — One-time per-container, per-user install of all of it, every step as that user
    install-host.sh      — The same for the host: hook entries, directive, operator name
    install-client.sh    — The same for a machine that uses somebody else's gateway (npm run install:client)
    install-merge.cjs    — The settings/CLAUDE.md merge all three installers run
```

## Scaling

Stress-tested to 5,600 vectors with zero quality degradation. Search quality (top score 0.836) remained perfectly stable from 1K to 5.6K.

| Defense | Mechanism |
|---------|-----------|
| Memory cap | 8,000 active memories, progressive pruning if exceeded |
| Partitioned search | Payload filters (kind, tier, tags) bound the HNSW search space |
| Quality monitoring | Avg top-5 cosine scores logged; warns if < 0.4 |
| Scalar quantization | Auto-enabled at 3K+ vectors (4x memory reduction, no accuracy loss) |
| Graph retrieval | Link-following bypasses HNSW entirely (improves with scale) |
| Reflection | Detects contradictions, stale clusters, orphan memories |
| Embed mutex | Serializes embedding requests, prevents latency spikes from parallel queuing |

### Performance (measured at 5.6K vectors)

| Operation | Latency |
|-----------|---------|
| Embedding (GPU, warm) | ~20ms |
| Single vector search | 2ms |
| 8 parallel searches | 15ms total |
| Partitioned search | 9ms |
| Episode search | 43ms |
| Redis link insertion | 0.5ms |

## Testing

```bash
npm run test:pipeline  # 2567 tests — slicing, arbitration, goals, hooks, inject regression, touch discipline, pattern tripwires, installers, backups, gateway, doctor, origins, purge, store passwords, files per owner, unattended sessions, container users
npm run test:scaling   # 19 tests — limits, quality, partitions, links
npm run test:stress    # 20 tests — ramp to 5.6K, quality trend, performance
npm run test:e2e       # 19 checks — real Claude Code sessions against a scratch store (opt-in)
npm run test:image     # 52 checks — builds the gateway image and runs a second stack of it (opt-in, needs Docker)
npm run test:secure-stores  # 39 checks — passwords on the stores, against real containers (opt-in, needs Docker)
```

`test:e2e` is the only test that starts Claude Code itself: headless sessions, this
checkout's hooks, the real extractor and model, against a scratch collection, Redis prefix
and home directory that are deleted afterwards. It checks that a session is captured and
extracted, that a fresh session answers from that memory, that a session resumed one
exchange at a time is still extracted, that a goal stated in conversation is listed as
active in the next session, that records carry their owner, that the sweep backs up, and
that a pattern tripwire fires. It loads none of your own settings or hooks
(`--setting-sources project`), starts no MCP server and allows no tools, so it cannot
write to your real store. It needs the `claude` CLI and a built `dist`, makes a handful of
small-model calls and takes a few minutes. Its checks include a live one for
[sessions without permission prompts](#sessions-without-permission-prompts): a session in
`bypassPermissions` and one in `default`, against a scratch store, read from the transcript.

The two Docker suites are opt-in and start stacks of their own. `test:image` builds the
image and runs the project `jarilo-image-test`; `test:secure-stores` (add `-- --pipeline` to
run the pipeline suite once against the secured stack too) runs the project
`jarilo-secure-test`. Every compose command in either goes through a function that names
its project, nothing is removed except by that name, and the containers of the project
`jarilo` are listed before and after and must be the same. Each needs Docker, and
`test:image` needs network to build. Neither was run on plain Linux.

`test:pipeline` and `test:scaling` use their own collections and Redis prefixes, log into
temporary files, and fail if a line of theirs reaches the real logs. **`test:stress` writes 5,600 debris
vectors** — it validated the scaling architecture once and rarely needs re-running.

`src/tests/pipeline.test.ts` holds the environment set-up, the helpers, the part loader and the
four tests that depend on their order (doctor, backup, payload indexes, embed version).
Everything else is in `src/tests/parts/`, run in file-name order; a part takes the suite's
helpers as its argument. Running one alone works (`JARILO_TEST_ONLY=07-patterns`), except that
`14-client-purge-reads` needs `11-origins` beside it.

| Variable | Effect |
|---|---|
| `JARILO_TEST_ONLY=a,b` | Runs those parts (by file name, without `.test.ts`) and none of the four order-bound tests |
| `JARILO_TEST_SUFFIX=x` | Gives the pipeline and scaling suites their own collection and Redis prefix (letters and digits, at most 24), so two runs do not collide |

The TLS part makes its certificates with `openssl` 1.1.1 or later. The suites take the
stores' passwords from the environment, or from the `.env` of the checkout, or of the main
checkout when run from a worktree; once the stores have passwords they would otherwise
lock themselves out.

## Logging

Logs are written to `~/.jarilo/jarilo.log` with source tags (`[mcp:PID]` for server, `[test:PID]` for tests).

```bash
tail -f ~/.jarilo/jarilo.log
```

Set verbosity via `JARILO_LOG_LEVEL`: `debug`, `info` (default), `warn`, `error`.
Memory text and tool arguments are cut to 300 characters in a log line.

## Infrastructure

All services run in Docker, on loopback ports, with pinned image versions:

| Service | Port | Purpose |
|---------|------|---------|
| Qdrant | 6333 (gRPC 6334) | Vector storage + semantic search; has a key once `npm run stores:secure` has run |
| Redis | 6379 | Memory cache + associative link graph; has a password once `npm run stores:secure` has run |
| Ollama | 11435 | Local embeddings (CPU by default); no credentials, holds no memory |
| ollama-warmup | — | Sidecar that keeps the embedding model loaded |
| gateway | 8801 | Only with `docker-compose.gateway.yml`: see [Run the gateway in a container](#run-the-gateway-in-a-container) |

```bash
docker compose up -d     # start
docker compose down      # stop
```

`npm run infra:up`, `npm run infra:down` and `npm run infra:pull-model` are shortcuts for
`docker compose up -d`, `docker compose down` and the model pull above.

The host side of each published port is a variable with today's value as its default
(`JARILO_QDRANT_PUBLISH_PORT`, `JARILO_QDRANT_GRPC_PUBLISH_PORT`, `JARILO_REDIS_PUBLISH_PORT`,
`JARILO_OLLAMA_PUBLISH_PORT`), still bound to `127.0.0.1` whatever the value, so that a second
stack can run beside the first under another project name (`-p`). Why the ports are on
loopback, and why that is not enough on Docker Desktop:
[Port lockdown and store passwords](#port-lockdown-and-store-passwords).

### GPU acceleration (optional)

`nomic-embed-text` is a 137M-parameter model and embeds in roughly 50–200 ms on
CPU, so a GPU is not required. With an NVIDIA GPU and the NVIDIA Container
Toolkit, add the override file:

```bash
docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d
```

To make that permanent on one machine, put this line in a git-ignored `.env` next
to the compose files; a plain `docker compose up -d` then includes the override:

```
COMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml
```

### Keep the embedding model loaded

Ollama unloads a model after a few minutes idle by default, and a freshly started
Ollama has nothing loaded at all. Either way the next embed pays a cold load that
can outlast the inject hook's whole 20 s budget, and the session starts with
`[Jarilo memory unavailable — timeout (embed)]` while every container is healthy.

The compose file handles both. `OLLAMA_KEEP_ALIVE=-1` stops idle unloading, and
the `ollama-warmup` sidecar checks every 30 s that the model is loaded and loads
it if not — after a reboot, a restart, or an Ollama container recreated on its
own. The cost is about 600 MB held resident (`ollama ps`). If you change
`EMBED_MODEL`, change the model name in the sidecar too.

### Removing what a session left behind

```bash
npm run purge                                  # sessions that left external memories, newest first
npm run purge -- --session <id>                # what that session left; nothing is changed
npm run purge -- --session <id> --delete       # delete it
npm run purge -- --session <id> --delete --external-only
```

For the day a session turns out to have read something it should not have been
trusted with. Every memory the pipeline writes carries its session id, and so
does every `memory_save` or `memory_consolidate` memory the pipeline attributed,
so one filter finds all of it. Without `--delete` the command only lists, and
says how many memories would be active again. Deleting brings back whatever the
deleted memories had replaced, as long as nothing later has replaced them in
turn and no surviving memory also replaced them, and what the session's arbitration `DELETE`s had retired, at the confidence
it had (`invalidatedBy` records which session did that). With `--external-only`,
only external records are brought back from a `DELETE`. It also removes the
deleted records' cached copies and links. Team copies
published from the session are withdrawn too, and listed by id, before and
after. Goals and patterns are listed and never deleted: they have their own
tools. The team space, and the session id `published` that every record in it
carries, are refused: use `npm run team -- withdraw <id>`. (To remove a person
whole from a shared store, see [For the operator](#for-the-operator).) A memory retired by a `DELETE` before
verdicts recorded their session stays retired. The purge is logged in
`~/.jarilo/pipeline.log` as counts, never as content.

### Is it healthy?

```bash
npm run doctor            # a checklist; exits 1 if anything FAILs
npm run doctor -- --json  # the same findings as JSON
```

One line per check, fifteen of them, and every line that is not `ok` names what
fixes it: the vector store and its payload indexes, the running Qdrant version
(1.17.0 is warned about), Redis and the embedding scheme, **store access** (whether the
stores answer without a password: see
[Port lockdown and store passwords](#port-lockdown-and-store-passwords)), the embedding
model (loaded, and how long one embedding takes), whether `dist` is older than the
source, the `claude` CLI, the four hooks and whether they point at this checkout
(a missing `SessionStart` entry alone is a warning), the directive block in
`CLAUDE.md`, the MCP registration, record ownership, whether the private-project
declaration can be read, the capture pipeline's last day (stored, failed, waiting
in the queue, set aside in `queue/failed/`, the last injection), the newest
backup's age and whether it passed its restore drill, and the
[hook versions](#hook-versions) of gateway clients. It only reads — it repairs
nothing.

In a gateway container (`JARILO_CONTAINER=1`, or `--gateway`) it runs twelve: the
checks that belong to a workstation — build, hooks, directive and MCP registration —
are left out, and `model login` is added, which says by name which of
`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` or a stored login `claude -p` would use,
and never prints a value. Its remedies are written for the host's shell. See
[Run the gateway in a container](#run-the-gateway-in-a-container).

```
ok    embedding model: nomic-embed-text is loaded; one embedding took 35 ms
FAIL  build: the source is newer than dist: the hooks are running old code
      → cd ~/jarilo && npm run build
```

### Upgrading to 0.6.0

For an install on 0.5.0. In this order:

1. `git pull`, then `npm run build`. A stale `dist` fails the doctor's `build` check.
2. `npm run stores:secure`, then the steps under
   [Port lockdown and store passwords](#port-lockdown-and-store-passwords): `npm run backup`,
   `docker compose up -d` (both files if you run the gateway container), restart open Claude
   Code sessions and a running gateway, `npm run doctor`. Until the stores are recreated
   nothing breaks, and the doctor's `store access` fails to say so. On Docker Desktop, a
   container can read everything until it is done.
3. **Re-run the installer in each container, for each user in it**
   (`src/hooks/install-sandbox-capture.sh <container> [project] [operator-name] [user]`). A
   container's hooks are copies, and a 0.5.0 copy keeps all its old behaviour: session files
   at the top level of the temporary directory, no `session files` markers, no omission of
   external memories. `npm run doctor` on the gateway lists the clients whose hooks are
   behind: that is why the version changed. Host and client machines run their hooks from
   the checkout; re-run `npm run install:host` / `npm run install:client` for the new
   `SessionStart` entry only if it is missing.
4. **Session files move by themselves.** A running session keeps working, and each user's
   hook and sweep remove that user's old files from the top level of the temporary
   directory. Nothing to do.
5. **Queue, upload and state files** of the operator keep their names. For anybody else on a
   gateway the next upload is named by a file key (see [Capture pipeline](#capture-pipeline));
   an entry already in the queue is worked off once under its old name. A gateway operator
   with several users should know that `queue/`, `ingest/` and `state/` now hold
   `o_<48 hex>` names beside session ids, that `extract.js --session` takes either, and that
   a session id with an underscore in it is refused with 400.
6. **`npm run import` now refuses, before writing, an export whose manifest names a private
   project the importing process does not declare.** Declare it
   (`JARILO_PRIVATE_PROJECTS`, or `privateProjects` in `config.json`) or pass
   `--allow-undeclared`. An export made on 0.5.0 gives one warning line.
7. To move the gateway into a container: [Run the gateway in a container](#run-the-gateway-in-a-container).
   It is optional, and a gateway on the host keeps working.

### Upgrades and backups

Image versions are pinned on purpose: with `latest`, the next `docker compose
pull` can change the storage engine under your data without anyone deciding to.
Upgrade by editing the tag, after checking that a recent backup exists.

Qdrant is pinned to 1.17.1 because 1.17.0 has a bug: one kind of filtered write,
which Jarilo does not make, leaves a log entry after which the server will not
start. An install created while the tag said 1.17.0 is still RUNNING 1.17.0
until its container is recreated: run `npm run backup`, then
`docker compose up -d qdrant`.

Backups are automatic. Data only changes when the capture pipeline or a tool
writes, and the pipeline's sweep runs at every session end, so the sweep takes a
backup whenever the newest one is older than a day — no cron, no daemon. Each
backup is a directory under `~/.jarilo/backups/`, named by its UTC timestamp:

```
2026-12-11T14-13-19Z/
  qdrant-jarilo_memories.snapshot   the collection, as Qdrant snapshots it
  redis-jarilo.jsonl                every key under the prefix: {key, ttl, dump}
  manifest.json                     counts and checksums, written last
```

The snapshot is downloaded and the server-side copy removed: Qdrant writes
snapshots into its container's writable layer, not onto the volume, so one left
there disappears the next time the container is recreated. Everything is written
into `<name>.partial` and renamed at the end, so a directory with a manifest is a
whole backup. The newest 14 are kept, and anything in that directory the backup
did not create is never pruned. A failed backup is logged (`backup status=failed`
in `~/.jarilo/pipeline.log`) and never fails the pipeline run.

Every automatic backup is drilled before it counts: its snapshot is restored into
a scratch collection and the point count compared with the manifest. A pass is
recorded as `verifiedAt` in the manifest; a backup that does not restore is
removed, so the next sweep takes another. That is not caution for its own sake —
a vector-store bug once produced snapshots that could not be restored, and the
drill was the only thing that noticed.

A backup holds everything in memory in readable form. The directory is mode 0700
and the files 0600; treat it like the store itself.

```bash
npm run backup          # take one now, and drill it
npm run restore:drill   # drill the newest one again
```

The drill uploads the snapshot into a scratch collection, compares the point
count with the manifest, drops the scratch collection, and restores a sample of
the Redis keys under scratch names. It never touches the live collection.
Restoring for real is deliberately manual: upload the snapshot with Qdrant's
`POST /collections/<name>/snapshots/upload?priority=snapshot`, and `RESTORE` the
Redis keys from the `.jsonl`.

| Variable | Default | Purpose |
|----------|---------|---------|
| `JARILO_BACKUP` | *(on)* | `0` turns automatic backups off |
| `JARILO_BACKUP_INTERVAL_MS` | `86400000` (1 day) | How old the newest backup may be before the sweep takes another |
| `JARILO_BACKUP_KEEP` | `14` | How many complete backups are kept |

### Export and import

A backup is exact and tied to the versions of both engines. An export is the
portable copy: readable, diffable, and loadable into a different store.

```bash
npm run export -- [--out <dir>] [--owner <id>]        # default: ~/.jarilo/exports/<UTC stamp>/
npm run import -- <dir> [--skip-existing] [--dry-run] [--allow-undeclared]  # into QDRANT_COLLECTION and REDIS_PREFIX
```

A relative `<dir>` or `--out` resolves against the checkout, because `npm run`
runs there. The directory holds `memories.jsonl` (one record per line,
`{id, owner, payload}`), `links.jsonl` (one link per line) and `manifest.json`
(format, package version, time, embedding model and scheme, counts), written
last; the directory is 0700 and the files 0600. The manifest also lists the source's
declared private projects (names only; the export already holds those records in plain
text). Export refuses a directory that already exists, or whose `.partial` sibling does.

**It is the whole personal memory in plain text**: every owner and the team
space, private projects, superseded and invalidated records. Left out: vectors
(an import computes them again), the record cache, and everything in
`~/.jarilo` — users, config, logs, queue and state. In a store several people
share, records with no owner are not exported, and the command says how many
there are. With `--owner`, only links between that owner's records are included.
Writes made while an export runs may or may not be in it.

Import writes each record under its own owner, with its id, payload and dates
unchanged: no deduplication, no tag stripping, no tier cap, no pruning. **It
never overwrites** a record or a link: if any id already exists, under any owner,
it changes nothing unless `--skip-existing` is given. A link whose end is not in
the store is skipped and counted. `--dry-run` prints what would be written. It
refuses, before writing anything, a directory with no manifest, an unknown format
number, a missing data file, a line that does not parse or is not a valid entry,
one id on two lines, an unknown flag, and a private project that the manifest names and
the importing process does not declare (it says which, and how to declare it;
`--allow-undeclared` imports anyway; an export made before the manifest carried the list
gives one warning line). An import that stops part way is
finished by running it again with `--skip-existing`. There is no merge, no moving
records to another owner, and no check of line counts against the manifest, and
another embedding model works only if it returns 768 dimensions.
