# Jarilo

A self-maintaining semantic memory layer for Claude Code. Stores, searches, and auto-consolidates memories so relevant context is injected into every session — no manual CLAUDE.md maintenance needed.

Everything runs locally: Qdrant for vectors, Redis for session cache + link graph, Ollama for embeddings (CPU by default, GPU optional). Named after the Slavic god of spring and renewal — memory that renews itself each cycle.

**Status.** Version 0.5.0. In daily single-user use with Claude Code on Linux (including WSL2). Team mode —
several people on one gateway, each with private memory and a shared team space — is built and
tested end to end, and has not yet been run by a real team. What is open is listed in
[IMPROVEMENTS.md](IMPROVEMENTS.md).

**Requirements.** Docker with Compose, Node.js (developed and tested on v23; v20 or newer should
work), `jq`, and the Claude Code CLI.

## Setup

```bash
git clone https://github.com/vedraan/jarilo.git && cd jarilo

# Start infrastructure (CPU-only by default; image versions are pinned)
docker compose up -d

# Pull the embedding model (first time only)
docker compose exec ollama ollama pull nomic-embed-text

# Install and build
npm install
npm run build

# Register the hooks and the behavioral directive with Claude Code
npm run install:host -- <your-name>     # the name is optional
```

The checkout can live anywhere: the hooks find it from their own location. For
NVIDIA GPU acceleration add the override file — see [Infrastructure](#infrastructure).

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

A real context window here is 20–27 KB, so before v0.3.6 every injection was
delivering roughly a tenth of itself, and the tenth that arrived was the head:
priming and the first core memory. Everything the injection existed to
guarantee — the behavioral directive, Active Goals, Session Prompts — sat at the
*end* of the full rendering, which is exactly where the cut falls. The surviving
fragment then told the model not to call `memory_load`. That is the
model-compliance dependency v0.3.4 removed, reappearing one layer down.

So one retrieval pass now produces two renderings:

| | Where it goes | What it carries |
|---|---|---|
| **compact** | injected inline, ≤ `JARILO_COMPACT_BUDGET` (default 8000 bytes) | priming, a 3-line directive, Active Goals, stalled goals, Session Prompts — then core memories, the newest episode and relevant context while they fit |
| **full** | `$TMPDIR/jarilo-injected-<session>.context`, named in the framing line | exactly what `buildContextWindow` has always produced, byte for byte |

The compact ordering is inverted on purpose: the sections that drive behaviour
lead, and the ones that can be read from the file follow. Sections 1–5 are kept
even if they overrun the budget — being over costs the tail, and the tail is
what those sections used to be. Goal lines trim their content but never their
`goalId`: without it the model creates a near-duplicate instead of updating the
goal in front of it.

The file is written with write-then-rename, since the model may open it at any
moment after the prompt lands. It rides the `jarilo-injected-` family so
v0.3.5's sweep pruning already covers it. If it cannot be written, the compact
view is injected anyway and the framing says so.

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
| Failure policy | fail open: an in-band unavailability marker, one stderr line, exit 0 | identical |
| Behavioral directives | `src/hooks/jarilo-directive.md`, written into global `~/.claude/CLAUDE.md` by `install-host.sh` | the same file, written in by the container installer |
| Write capture | SessionEnd/PreCompact → queue + extractor (local) | SessionEnd/PreCompact → POST /ingest → same queue + extractor |
| Pipeline self-exclusion | `JARILO_PIPELINE=1` short-circuits both hooks | identical |
| **Timeout category** (allowed diff) | `timeout (<stage>)`, naming the stage in flight | `timeout` |
| **Project source** (allowed diff) | hook payload `cwd` via `projectNameFromPath()` | `X-Jarilo-Project` from the registration, then `JARILO_PROJECT`, then `basename(cwd)` |
| **Transport** (unavoidable diff) | dynamic import of `dist` — a direct library call | JSON-RPC to the gateway's `/mcp` |
| **Compact budget source** (allowed diff) | `JARILO_COMPACT_BUDGET` read by the hook | read by the **gateway** process, not the container — a container's own value has no effect |

Register it on the host with the host installer:

```bash
npm run install:host -- <your-name>
```

It merges three hook entries into `~/.claude/settings.json` — SessionEnd and
PreCompact run `src/hooks/capture-session.sh`, UserPromptSubmit runs
`src/hooks/inject-context.mjs --mode local` — and writes the directive block into
`~/.claude/CLAUDE.md` between `<!-- jarilo:begin -->` / `<!-- jarilo:end -->`
markers. The hook delivers memory; the directive tells the model what to do with
it, including warning you when it is missing.

The optional name is who that warning refers to. It replaces `{{operator}}` in
the directive and is recorded as `operatorName` in `~/.jarilo/config.json`, where
the host hook reads it. `JARILO_OPERATOR_NAME` overrides the file; with neither,
the text says "the user".

Re-running is safe: entries that are already correct are left alone, entries from
an older install or another checkout location are corrected in place, and nothing
outside the hook entries and the marked block is touched. A checkout under your
home directory is referenced as `$HOME/…`, anything else by absolute path.
`CLAUDE_CONFIG_DIR` is honoured.

**After upgrading the repo, re-run both installers** — `npm run install:host` on
the host, and `src/hooks/install-sandbox-capture.sh <container>` for every live
container. Nothing in the build does it for you: the host's directive block and a
container's hook files stay whatever they were given, so an un-reinstalled
container silently goes on behaving like the version you just replaced.

The container side is one command as well — see
[Register it in each container](#register-it-in-each-container). Both installers
run the same merge script, `src/hooks/install-merge.cjs`, so the host's block and
a container's cannot drift.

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
  slow fetch cannot both inject. The hook never releases it itself — a failed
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
  | `build error` | `dist` is missing or an export moved | `npm run build` |
  | `gateway unreachable` | the gateway is not answering; it runs on the **host** | start it on the host |
  | `gateway HTTP <n>` | the gateway refused the request | the token or registration is stale |
  | `registration` | this session's `jarilo` MCP entry is incomplete | re-run `claude mcp add` or the installer |
  | `timeout` | nothing answered within 20 s (gateway mode) | starting up, or overloaded |
  | `timeout (import)`, `timeout (store)`, `timeout (gather)` | local mode: that stage was in flight when the 20 s ran out | starting up, or overloaded |
  | `timeout (embed)` | local mode: the query embedding never came back | the model was likely cold or unloaded; [keep it loaded](#keep-the-embedding-model-loaded) |

  A local fetch runs four stages under the one 20 s budget: `import` (dist),
  `store` (`ensureCollection`), `embed` (the first query embedding) and `gather`
  (retrieval and rendering). No stage has a deadline of its own, so naming a
  stall costs nothing; a slow cold load that fits in the budget still succeeds.
  `~/.jarilo/pipeline.log` carries the same information as names and
  milliseconds: `status=ok` lines end in
  `t_import=<ms> t_store=<ms> t_embed=<ms> t_gather=<ms>`, and `status=failed`
  lines end in `stage=<stage>` plus the timings of the stages that finished.
  `t_gather` excludes `t_embed`, so the four add up to the fetch. The stage is
  audited for every failure, but only a timeout puts it in the category, so a
  refused embed reads `category="store error" … stage=embed`. Gateway mode keeps
  the bare categories: its server already logs each tool call it serves.

  Two silences remain, both deliberate and both identical in either mode: a
  container that was never registered, and a successful fetch that returned
  nothing. A registration that exists but cannot be used says so.
- **The pipeline does not inject into itself.** `runHeadless()` stamps
  `JARILO_PIPELINE=1` on every `claude -p` child, and all three hooks exit 0 the
  moment they see it. Without that, every extraction prompt would arrive with the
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
own events and leaves the context alone. Three things release the claim:

| Released by | When | Covers |
|---|---|---|
| `capture-session.sh` / `sandbox-capture.mjs` | `PreCompact` | the post-compaction half of a long session re-injects on its next prompt |
| the same two hooks | `SessionEnd` | a later `--resume` or `-c`, which reuses the session id, re-injects on its first prompt |
| `claimSession`'s TTL | a marker older than `JARILO_INJECT_TTL_MS` (default 6 h) | the session that was killed and never fired `SessionEnd` |

Both hooks release *after* the `JARILO_PIPELINE` guard — a pipeline child claimed
nothing and must not free the marker of the session that spawned it — and *before*
their transcript check, since a session with no transcript still had memory
injected. The shell side validates the session id against the same character class
the inject hook uses before composing the path, because this builds a filename out
of hook input and then removes it.

The TTL reclaim is a single `wx` retry, which preserves the atomicity the claim
rests on: if two prompts both judge a marker stale, exactly one creates the file
and the other gets an ordinary second-prompt `EEXIST`. Any stat or unlink error
degrades to "claimed" — failing to re-inject costs a session its memory, while
acting on a file in an unknown state is worse.

The TTL measures **idleness, not age**: every prompt that finds the marker
already claimed refreshes its mtime, so only a session nobody is using goes
stale. Measuring age instead meant a session open past six hours without a
compaction reclaimed its own marker and re-injected mid-session — a duplicate
context block plus a second promote+prune. That happened, nine hours into the
session that wrote this.

`extract.js --sweep` prunes markers past the state-retention window, alongside
state files and ingested transcripts. That is residue only; the TTL is what
handles correctness. Both capture hooks also unlink `<marker>.context` with the
marker — host-side sweep would get there eventually, but the extractor runs on
the host and reads its own tmpdir, so nothing inside a container ever would.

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

The capture hooks own the release because they are the only components already
present at both events — but they are the *write* path reaching into the read
path's state, and that is a borrowed arrangement rather than the right one. The
CLI also exposes `SessionStart` with a `source` of `startup`, `resume`, `clear`,
`compact` or `fork`, which is a strictly larger and more exact set, and would
let the read path own its own lifecycle. See IMPROVEMENTS.md.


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
one, because they are about the person and not a repo. Detection is
project-agnostic either way.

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
  `status=timeout`, and the other cues still run. A maximum snapshot of 12
  patterns with 12 cues each costs about 5 ms on a 4,000-character prompt.
- **Tier 2, semantic, optional.** It runs only with `JARILO_PATTERN_SEMANTIC=1`,
  only in `--mode local`, only when tier 1 missed, and only for prompts of at
  least 80 characters. The prompt head is embedded and compared by cosine with
  each pattern's exemplar vectors. It fires at `JARILO_PATTERN_THRESHOLD`
  (default 0.80). Every score in [0.60, 0.95] is audited, so the threshold is
  tuned from data. Any embed failure skips tier 2 silently.

No LLM call is ever made on the prompt path.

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
- **Kill switch:** `JARILO_PATTERN_NAG=0` turns the signal off. The snapshot is
  still written, because the switch is for the signal and not the data.

### Feedback, strictly observational

The capture pipeline's slicer keeps signal lines from hook-context attachments as
`SYSTEM NOTE`s, and takes nothing else from those attachments. When notes are
present, the extractor reports whether the conversation engaged with each
signalled pattern. Names that were not signalled are dropped in code, and so is
any extracted fact that names a signalled pattern or quotes a signal: a tripwire
causes no write beyond its own `.fired` file. The result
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
| Tier 2 | When `JARILO_PATTERN_SEMANTIC=1` | **Never.** The container has no Ollama route; see [Known limits](#known-limits-and-what-was-decided-against) |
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

| Tier | Scope | Decay | Example |
|------|-------|-------|---------|
| `short` | Session | 1 day TTL | "Currently debugging the race condition" |
| `mid` | Project | Weeks | "Auth module uses JWT, not sessions" |
| `long` | Persistent | Months | "User prefers TypeScript, short answers" |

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
| Active Goals | This project's (and untagged) active goals, with goalIds and progress staleness | all |
| Other Projects — Stalled Goals | Cross-project accountability: goals elsewhere with 7+ idle days | 5 |
| Session Prompts | Accountability nags (local + the two stalest cross-project), mood continuity, and the 7-day pattern-signal count when anything fired | as needed |

### Key mechanics

- **Embeddings**: Ollama `nomic-embed-text` (768-dim), fully local, serialized via mutex (~20ms/call on GPU, 50–200 ms on CPU)
- **Search**: Multi-hop retrieval — vector search + link graph traversal + composite ranking (2ms/query at 5K+)
- **Decay**: Exponential decay per tier, reinforced by access frequency
- **Deduplication**: Memories with cosine similarity > 0.87 are skipped on save (tighter threshold catches rephrases)
- **Promotion**: Short-term memories accessed 5+ times with high importance get promoted
- **Episodes**: Session narratives with mood, turning points, and surprises — "what happened?" recall
- **Links**: Typed associations (related_to, contradicts, elaborates, etc.) stored in Redis sorted sets
- **Intuition**: Relative confidence thresholds adapt to collection size via baseline comparison
- **Reflection**: Metacognition — detects contradictions (two-tier: structural signal + high similarity), stale clusters, orphans

## MCP tools

| Tool | Description |
|------|-------------|
| `memory_load` | Load relevant memories for a task. The inject hook's code path — call it directly only mid-session, or as a manual fallback |
| `memory_save` | Store a memory with tier, tags, importance, sentiment, temporal ref. `supersedes: [id]` corrects an existing memory. A `goal:*` tag is left off, here and by `memory_consolidate`: a goal is set with `memory_goal` |
| `memory_search` | Semantic search with optional link-following for multi-hop discovery |
| `memory_consolidate` | End-of-session: store memories, create episode (with mood/surprises), promote, prune |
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
  → slice transcript (drop tool output, thinking, plumbing; keep prose + tool names;
                      mark what came from outside the conversation)
  → extract candidate facts            (headless Claude, JARILO_EXTRACT_MODEL)
  → extract from outside content       (a second call, only when there is any)
  → arbitrate against stored neighbours: ADD / UPDATE / DELETE / NOOP
                                       (your own facts and outside facts in separate calls)
  → consolidateSession: store facts + episode, auto-link, promote, prune
  → append a line to ~/.jarilo/pipeline.log
```

A queue entry is deleted only after a successful run; anything else leaves it for
`--sweep`, which every invocation runs first. Manual run:
`node dist/pipeline/extract.js --session <id>` or `--sweep`.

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
correction should have replaced.

A fact that goes on is decided by code, which cannot tell the three apart. It
replaces the external memory and stays marked external: it is not dropped, and it
is not trusted. To make it yours, save it with `memory_save` and `supersedes`.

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
`memory_save` answered with, gives those memories the session's real id, and
turns into `external` the ones saved after the session read something you were
never shown — a page, another tool, another session. A save that follows your
own paste is left alone: you chose that text and typed the request around it.
An id is believed only from `memory_save`'s own successful answer, matched to
its call, and only a memory the tool itself stamped is ever relabelled.

`JARILO_TRUSTED_MCP` names further MCP servers (comma-separated) whose results
should not count as outside content — an internal wiki you trust as much as your
own notes, say.

### Pipeline environment

| Variable | Default | Purpose |
|----------|---------|---------|
| `JARILO_HOME` | `~/.jarilo` | Queue, state and pipeline log location |
| `JARILO_EXTRACT_MODEL` | `claude-haiku-4-5-20251001` | Model for extraction + arbitration |
| `JARILO_EXTRACT_CMD` | *(unset)* | Override the whole headless command (claude-CLI path only) |
| `JARILO_EXTRACT_TIMEOUT_MS` | `300000` | Wall-clock ceiling per headless call; on expiry the child is SIGKILLed and the queue entry is left for `--sweep` |
| `JARILO_TRUSTED_MCP` | *(unset)* | Comma-separated MCP server names whose tool results are NOT outside content (Jarilo's own never is). See “Where a memory came from” |
| `JARILO_PRIVATE_PROJECTS` | *(unset)* | Comma-separated projects whose memory is shown only in their own sessions; falls back to `privateProjects` in `config.json`. See “Private projects” |
| `JARILO_GOALS_ALL` | *(unset)* | `1` restores cross-project goals in the context window |
| `JARILO_COMPACT_BUDGET` | `8000` | Bytes the compact RENDERING may use; the hook then adds ~400 for the framing line and the expanded path, and reserves that from the budget it passes. The measured inline limit is 10,000 (see “If the CLI changes the inline limit”); the margin exists because past the limit the model gets ~2.3 KB regardless of how far over it went. **Read by the host hook and by the gateway process — not inside a container**, where the gateway's value wins |
| `JARILO_INJECT_TTL_MS` | `21600000` (6 h) | How old an injection marker may be before a new prompt reclaims it — the crashed-session case; the capture hooks release it at PreCompact and SessionEnd |
| `JARILO_GOALS_NAG` | *(unset)* | `0` disables the "Other Projects — Stalled Goals" section and its cross-project engagement prompts |
| `JARILO_PATTERN_NAG` | *(unset)* | `0` disables pattern signals. The snapshot is still written |
| `JARILO_PATTERN_SEMANTIC` | *(unset)* | `1` enables tier-2 semantic matching. Host (`--mode local`) only; ignored in containers |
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

## Sandbox gateway

Per-project sandbox containers reach Jarilo over the docker
bridge through an authenticated HTTP gateway. Neither the sandbox image nor the
existing containers are rebuilt or recreated — integration is a host-side process
plus the bootstrap checklist below.

### Bootstrap a new container (checklist)

The complete sequence for wiring one `<container>` container into memory.
Once per machine, first: infra up with the loopback bindings (`docker compose up -d`)
and the gateway running — both covered in the next two subsections.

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

3. **Install the hooks and the directive** (idempotent; re-running with a
   different project name corrects it everywhere):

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
- **So the trust boundary is the token and the port lockdown, nothing else.**
  Anyone on the docker bridge holding the bearer token can read and write your
  personal memory, including identity and goals. Treat the token accordingly:
  keep the infra ports on `127.0.0.1`, and rotate the token if a container is
  ever shared or exposed.
- **Isolation mode is still available, just not the default.** Set
  `QDRANT_COLLECTION` and `REDIS_PREFIX` before starting the gateway and it
  serves a universe of its own again, with no path between the two.
- **Sandbox sessions feed the same capture pipeline as host sessions** (see
  *Session capture from containers* below), so their facts, episodes and goal
  progress enter the same accountability picture — stalled-goal nags, Recent
  Sessions, engagement prompts.

### Port lockdown (do this first)

`docker-compose.yml` binds all published ports to loopback. Docker's default
`"6333:6333"` binds `0.0.0.0`, which exposes Qdrant, Redis and Ollama — all
unauthenticated — to every container on the bridge and to the LAN.

```bash
docker compose up -d   # recreates the three infra containers; volumes persist,
                       # sandbox containers are untouched
```

Verify a container can no longer reach Qdrant directly:

```bash
docker exec <container> curl -sm2 http://172.17.0.1:6333   # should FAIL
```

### Run the gateway

```bash
# generate a token once, then run the gateway (nohup, or a systemd --user unit)
export JARILO_GATEWAY_TOKEN=$(openssl rand -hex 16)
npm run gateway
```

`npm run gateway` sets only `JARILO_GATEWAY=1` and the log source; the collection
and Redis prefix are left at their defaults, which is what makes the gateway serve
the personal universe. Startup prints the effective values — check them.

In gateway mode, project auto-detection from CWD is disabled: the host's working
directory has nothing to do with which sandbox is calling. The project comes from
the `X-Jarilo-Project` header set at registration, and an explicit `project`
param on a tool call still overrides it.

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
src/hooks/install-sandbox-capture.sh <container> [project] [operator-name]
```

The installer copies both hooks into the container — `sandbox-capture.mjs` as
the write path and `inject-context.mjs` as the read path — merges SessionEnd +
PreCompact + UserPromptSubmit entries into its `~/.claude/settings.json`, and
writes the canonical directive block into its `~/.claude/CLAUDE.md` between
`<!-- jarilo:begin -->` / `<!-- jarilo:end -->` markers.

All three merges rather than overwrite, are idempotent (re-running changes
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

Uploads land in `~/.jarilo/ingest/<session>.jsonl`, overwritten on each post — a
PreCompact posts a prefix, SessionEnd posts the whole file, and the extractor's
own state file keeps re-runs incremental. If the gateway cannot spawn the
extractor, the queue entry survives and the next `--sweep` retries it.

### Gateway environment

| Variable | Default | Purpose |
|----------|---------|---------|
| `JARILO_GATEWAY_TOKEN` | *(none — required)* | Bearer token; the gateway refuses to start without it |
| `JARILO_GATEWAY_HOST` | `172.17.0.1` | Bind address (the docker bridge) |
| `JARILO_GATEWAY_PORT` | `8801` | Bind port |
| `JARILO_GATEWAY` | `1` via `npm run gateway` | Disables CWD-based project tagging |
| `JARILO_INGEST_LIMIT` | `60` | Uploads by one caller that may start an extraction within ten minutes. Past it an upload is still stored, and waits for the next sweep; past ten times it, the gateway answers 429. `0` switches the limit off |
| `JARILO_HOME` | `~/.jarilo` | Where `/ingest` writes transcripts and queue entries |
| `QDRANT_COLLECTION` | `jarilo_memories` | Set explicitly to opt into isolation mode |
| `REDIS_PREFIX` | `jarilo` | Set explicitly to opt into isolation mode |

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
whatever they published — in the store. So `add` asks the store first and refuses an id that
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

# with the gateway URL and the token the operator gave you
claude mcp add --transport http --scope user jarilo <gateway-url>/mcp \
  --header "Authorization: Bearer <your token>"

npm run install:client -- <your-name>     # the name is optional
```

`install:client` registers the hook that uploads a finished session and the one that injects
memory at the first prompt, and writes the directive block. It never sees the token: both
hooks read it from that registration each time they run. A session's project is the name of
the directory it runs in. It refuses on a machine that has the host integration, where it
would capture every session twice.

### What each person sees

- **Their own memory**, as in single-user use: facts, episodes, goals, patterns. Every request,
  every uploaded transcript and every extraction runs as its caller, and the store filters by
  owner inside the query.
- **The team space**, wherever memory is *shown* — the injected context and `memory_search` —
  with each record marked `(team: name)` and one line saying what the mark means.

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
| `memory_unshare` | Withdraws a record. Only its publisher or an admin may |

Episodes, goals and patterns are refused: they are one person's narrative, commitments and
tripwires. The conversation excerpt a memory may carry is not copied. A memory that came from
outside content keeps its `(external)` mark when published.

The rest of the system treats the team space as readable at most. Extraction and arbitration
never see it, so a session cannot merge into, replace or delete a team record. Duplicate
detection ignores it, so saving privately what the team also knows is allowed. It is never
promoted or pruned: a record stays until it is withdrawn.

A published copy follows its source in two cases. If the pipeline later finds that the source
was saved after an outside read and marks it `(external)`, the copy takes the mark. If the
session that wrote the source is purged, the copy is withdrawn with it. Links (`memory_link`)
join only a caller's own memories: a link onto a team record or somebody else's is refused.

### For the operator

```bash
npm run team                    # what is in the team space, and who published it
npm run team -- shown <id>      # who has been shown one record, and when
npm run team -- withdraw <id>   # take one down

npm run purge -- --owner ann --session <id>     # purge works per person here
```

Every showing of a team record is appended to `~/.jarilo/shown.log` — who, when, where
(injection or search) and the ids, never content — so that when a record is withdrawn you can
tell who had already been told it.

### What to know before relying on it

- Transcripts are extracted **on the gateway host**, under its own Claude login. Whoever
  operates that host can read an uploaded transcript until it is pruned. The extraction call
  itself gets no tools, starts no MCP server and does not inherit the gateway's token.
- The gateway speaks **plain HTTP**. Its default address is the docker bridge of one machine.
  For people on other machines, put it behind a reverse proxy that terminates TLS, or on a
  private network (a VPN, a tailnet): a bearer token sent in clear is a token for anyone on
  the path.
- Each upload starts an extraction on the host, so they are limited per person: 60 in ten
  minutes, `JARILO_INGEST_LIMIT`. Past the limit an upload is still stored and queued — nothing
  a session said is dropped — but it waits for the next sweep instead of starting an extraction
  of its own. The limit counts extractions started, so a steady stream above it is slowed
  down, not stopped. Only past ten times the limit, counted in uploads, is one refused. All
  the containers of one operator count as one person.
- Uploaded transcripts, queue entries and the log are created readable by the gateway's account
  only. A directory that already existed keeps its mode: on a host that ran the gateway before,
  `chmod 700 ~/.jarilo/ingest ~/.jarilo/queue` once.
- Signing in through a company identity provider is not built. `authenticate()` in
  `src/identity.ts` is the one place it would go.
- Memory tools called from a teammate's machine are filed under project `unknown` unless the
  call names a `project`: the project of a tool call comes from a header fixed at
  registration. The hooks do not have this limit. See IMPROVEMENTS.md.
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
sessions run in, or on a gateway the name in the `X-Jarilo-Project` header. The declaration is
read at every session start, so there is nothing to restart; one that cannot be read is an
error, never "nothing is private".

A directory inside a private project is that project: a session started in a subdirectory
belongs to it, under the name it was declared with, compared without regard to case. That holds
where the host reads a project from a directory. A gateway caller's project is whatever its
header says, and a container registered without one falls back to `JARILO_PROJECT` and then the
directory's base name, because a container has no declaration to consult.

What a session is shown depends on its own project, never on a project named in a call. What it
covers, in a session of any OTHER project and in one with no project:

- **Everything injected**: Core Memories, relevant context, what is reached through links, the
  last-session narrative and the mood line.
- **Everything asked for**: `memory_search`, `memory_episodes`, `memory_timeline`,
  `memory_reflect` and `memory_intuition` answer for the session's own project. `memory_load`
  takes a `project` parameter, which chooses what the context is built around and not what may
  be shown. There is no parameter that asks for a private project's memory from outside it.
- **Saving**: `memory_save` does not quote a private project's record in its near-duplicate
  notice, and its `supersedes` does not retire one.
- **Publishing**: `memory_share` refuses a private project's record.

A record is private by its project tag, also when it carries another project's tag too. Code
writes that tag — on every fact the pipeline stores, on every save made in a private project's
session whatever else it is filed under, and through an update — and an episode records the
project of its session. A model is never asked.

Merging is narrower than showing. When a restated goal is folded into an existing one, when
`memory_goal` is given an id, in the goals extraction is offered and may move, and in the
neighbours arbitration shows a model, a session merges only into what it may be shown, and a
private project's session only into that project's own records. So a goal restated in another
project becomes a new goal there, and a private project's session cannot record progress on a
public goal. A fact stated in a public project is stored even if a private record already says
the same.

Two things cross on purpose:

- **A stalled goal is still raised elsewhere, without its text**: *"A goal in a private
  project — 30 days without progress (id: not shown here)"*. The nudge is kept; the content,
  the project's name and the id are not. `memory_goal` given such a goal's id from another
  project's session refuses.
- **A single record can be released.** Some of what is learned in a private project is general
  — a preference, a habit of working.

```bash
npm run scope                    # the private projects and what each keeps in
npm run scope -- list <project>  # its records with their ids, long-tier first
npm run scope -- release <id>    # show this one in every project's sessions
npm run scope -- hold <id>       # take that back
```

Only that command releases a record: the tag it sets is stripped from every save, extraction
and update, so a model cannot let anything out. An update to a released record is private
again until it is released again.

Worth knowing: promotion, pruning, purge and backup see everything; arbitration and duplicate
detection compare a session's facts with what that session may be shown. A directory is matched
by name against every directory in the path, so a private project called like a common parent
(say `projects`, with checkouts under `~/projects/…`) would take in every session beneath it:
declare a name that is one project's directory, not a parent's. Pattern tripwires are not
project-scoped: one created in a private project's session is a tripwire everywhere, and its
name can appear in the weekly pattern statistics. Records stored under a differently-cased tag
before this was built keep that tag. Episodes stored before projects were recorded have none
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
  child was considered and not used for that reason.
- *Tier-2 pattern matching is host-only.* A container has no route to the embedding model, and
  giving it one is a new authenticated surface on the gateway. It is not built: whether tier 2
  earns its keep on the host is decided first (see [Pattern tripwires](#pattern-tripwires)).
- *Sign-in through a company identity provider is not built.* Tokens are issued by
  `npm run user` and never expire. `authenticate()` in `src/identity.ts` is the one place that
  would verify signed tokens instead (issuer, key set, which claim is the owner id).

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

## Project structure

```
src/
  mcp/
    server-core.ts       — Tool registration shared by both entry points (buildServer())
    server.ts            — stdio entry (what Claude Code spawns)
    http-server.ts       — HTTP entry: authenticated sandbox gateway (/mcp + /ingest)
    gateway-ingest.ts    — Transcript upload: sanitizers + queue entry writing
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
  cache/redis.ts         — Redis cache + associative link graph
  logger.ts              — File-based logger with source tags (~/.jarilo/jarilo.log)
  is-main.ts             — Was this module run as a script, or imported?
  owner.ts               — Who a memory operation runs as (process-wide, or per request)
  scope.ts               — Private projects: who declares them, which records they cover
  identity.ts            — Who a bearer token belongs to: the operator, or a user on record
  types/memory.ts        — All interfaces, constants, and type contracts
  tests/
    scaling.test.ts      — Scaling limit validation (18 tests)
    stress.test.ts       — Realistic stress test to 5.6K+ vectors (20 tests)
    pipeline.test.ts     — Capture pipeline + write semantics, pattern tripwires, installers, backups, owners, the real gateway, doctor, origins, purge, team mode (1303 tests)
    e2e.test.ts          — End-to-end: real Claude Code sessions against a scratch store (npm run test:e2e)
    migrate-embeddings.ts — One-time re-embed with task prefixes
    measure-inline-threshold.mjs — Re-derive the inline additionalContext limit
    fixtures/pattern-corpus.json — Invented tier-1 corpus: ~30 positives, ~30 near-miss negatives
  hooks/
    capture-session.sh   — SessionEnd + PreCompact capture hook (host sessions)
    sandbox-capture.mjs  — The same, inside a container: POSTs to the gateway
    inject-context.mjs   — UserPromptSubmit: compact view inline, full context to a named file, pattern signals
    jarilo-directive.md  — Canonical behavioral block for both CLAUDE.md files
    install-sandbox-capture.sh — One-time per-container install of all of it
    install-host.sh      — The same for the host: hook entries, directive, operator name
    install-client.sh    — The same for a machine that uses somebody else's gateway (npm run install:client)
    install-merge.cjs    — The settings/CLAUDE.md merge both installers run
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
npm run test:pipeline  # 1303 tests — slicing, arbitration, goals, hooks, inject regression, touch discipline, pattern tripwires, installers, backups, gateway, doctor, origins, purge
npm run test:scaling   # 18 tests — limits, quality, partitions, links
npm run test:stress    # 20 tests — ramp to 5.6K, quality trend, performance
npm run test:e2e       # 14 checks — real Claude Code sessions against a scratch store (opt-in)
```

`test:e2e` is the only test that starts Claude Code itself: headless sessions, this
checkout's hooks, the real extractor and model, against a scratch collection, Redis prefix
and home directory that are deleted afterwards. It checks that a session is captured and
extracted, that a fresh session answers from that memory, that a session resumed one
exchange at a time is still extracted, that records carry their owner, that the sweep
backs up, and that a pattern tripwire fires. It loads none of your own settings or hooks
(`--setting-sources project`), starts no MCP server and allows no tools, so it cannot
write to your real store. It needs the `claude` CLI and a built `dist`, makes a handful of
small-model calls and takes a few minutes.

`test:pipeline` and `test:scaling` use their own collections. **`test:stress` writes 5,600 debris
vectors** — it validated the scaling architecture once and rarely needs re-running.

## Logging

Logs are written to `~/.jarilo/jarilo.log` with source tags (`[mcp:PID]` for server, `[test:PID]` for tests).

```bash
tail -f ~/.jarilo/jarilo.log
```

Set verbosity via `JARILO_LOG_LEVEL`: `debug`, `info` (default), `warn`, `error`.

## Infrastructure

All services run in Docker, on loopback ports, with pinned image versions:

| Service | Port | Purpose |
|---------|------|---------|
| Qdrant | 6333 | Vector storage + semantic search |
| Redis | 6379 | Memory cache + associative link graph |
| Ollama | 11435 | Local embeddings (CPU by default) |
| ollama-warmup | — | Sidecar that keeps the embedding model loaded |

```bash
docker compose up -d     # start
docker compose down      # stop
```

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
does every `memory_save` the pipeline attributed, so one filter finds all of it.
Without `--delete` the command only lists. Deleting brings back whatever the
deleted memories had replaced, as long as nothing later has replaced them in
turn. Goals and patterns are listed and never deleted: they have their own
tools. A memory the session invalidated without replacing is not restored —
nothing records which session did that. The purge is logged in
`~/.jarilo/pipeline.log` as counts, never as content.

### Is it healthy?

```bash
npm run doctor            # a checklist; exits 1 if anything FAILs
npm run doctor -- --json  # the same findings as JSON
```

One line per check, and every line that is not `ok` names the command that fixes
it: the vector store and its payload indexes, Redis and the embedding scheme, the
embedding model (loaded, and how long one embedding takes), whether `dist` is
older than the source, the `claude` CLI, the three hooks and whether they point at
this checkout, the directive block in `CLAUDE.md`, the MCP registration, record
ownership, the capture pipeline's last day (stored, failed, waiting in the queue,
the last injection), and the newest backup's age and whether it passed its
restore drill. It only reads — it repairs nothing.

```
ok    embedding model: nomic-embed-text is loaded; one embedding took 35 ms
FAIL  build: the source is newer than dist: the hooks are running old code
      → cd ~/jarilo && npm run build
```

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
