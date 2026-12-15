# Jarilo — AI Persistent Memory System

## What is this?
A self-maintaining semantic memory layer for Claude sessions. Replaces flat CLAUDE.md with vector-backed, auto-consolidating memory that injects relevant context at session start. Features episodic memory with mood/turning points, associative links, multi-hop retrieval, reflection, and relative intuition signals.

## Tech Stack
- **TypeScript** (strict mode, ES modules)
- **Qdrant** — vector database for memory storage + semantic search
- **Redis** — short-term session cache with TTL + associative link graph
- **Ollama** (`nomic-embed-text`) — local embeddings (CPU by default, GPU optional), no external API calls
- **MCP SDK** — exposes memory as tools Claude Code can call natively

## Quick Start
```bash
# 1. Install deps & build
npm install
npm run build

# 2. Give Qdrant and Redis passwords BEFORE the first start (writes .env and ~/.jarilo/stores.json;
#    a loopback port is no boundary on Docker Desktop, see the store-credentials bullet below)
npm run stores:secure

# 3. Start infrastructure (CPU by default; docker-compose.gpu.yml adds an NVIDIA GPU;
#    docker-compose.gateway.yml adds the gateway as a container)
docker compose up -d

# 4. Pull the embedding model (first time only)
docker compose exec ollama ollama pull nomic-embed-text

# 5. Register the hooks and the directive with Claude Code (once per machine)
npm run install:host

# 6. Run MCP server (stdio transport)
npm start
```

## Project Structure
```
Dockerfile               — The gateway as an image (node:24-bookworm-slim, Claude CLI pinned, user `node`)
.dockerignore            — Keeps .git, .env*, gateway.env, logs out of the build context
docker-compose.yml       — Qdrant, Redis, Ollama, warm-up sidecar; loopback ports; store passwords
docker-compose.gpu.yml   — NVIDIA override for Ollama
docker-compose.gateway.yml — Opt-in gateway container: `default` + `clients` networks, `jarilo_home` + `jarilo_backups` volumes
gateway.env.example      — Settings and secrets of the gateway container (copy to the git-ignored gateway.env)
src/
  mcp/
    server-core.ts       — Tool registration shared by both entry points (buildServer())
    server.ts            — stdio entry (what Claude Code spawns)
    http-server.ts       — HTTP entry: authenticated sandbox gateway (/mcp + /ingest + /healthz, its own sweep)
    gateway-listen.ts    — TLS settings, bind-address classes, guardPrivateProjects, sweepSettings (no side effects on import)
    gateway-ingest.ts    — Transcript upload: sanitizers, fileKey, queue entry writing (testable core)
  memory/
    db.ts                — The ONE door to the vector store: owner filter on reads, owner stamp on writes, socket retry
    store.ts             — Memory CRUD, search, promote, prune, episodes, budget enforcement (through db)
    embeddings.ts        — Ollama embedding client (port 11435, mutex, task prefixes)
    consolidation.ts     — Session-end consolidation with episode + auto-linking
    decay.ts             — Importance scoring + exponential decay
    inject.ts            — gatherContext + renderFull/renderCompact; buildContextWindow, buildContextBundle
    retrieval.ts         — Multi-hop retrieval engine (vector + graph)
    reflection.ts        — Memory health analysis (two-tier contradiction detection)
    intuition.ts         — Intuition signals (relative baseline, familiarity, patterns)
    goals.ts             — Goal identity + in-place update (shared by memory_goal and the pipeline)
    patterns.ts          — Pattern tripwires: validation, compileCue, in-place updates, fire stats (v0.4)
    team.ts              — The team space: shareMemory / unshareMemory, recordShown / shownTo
  pipeline/
    extract.ts           — Capture pipeline CLI: slice → extract → arbitrate → consolidate
    transcript.ts        — Claude Code JSONL slicing (drops tool output, thinking, plumbing; marks outside content)
    prompts.ts           — Extraction + arbitration prompts
  ops/
    backup.ts            — Backups: runBackup / maybeBackup / restoreDrill (npm run backup, npm run restore:drill)
    doctor.ts            — npm run doctor: read-only health checks, each with the command that fixes it
    purge.ts             — npm run purge: list / delete what one session left (memoriesOfSession, purgeSession)
    users.ts             — npm run user: add / rotate / revoke / list per-user tokens
    team.ts              — npm run team: list the team space, who was shown a record, withdraw one
    scope.ts             — npm run scope: private projects; list, release one record, hold it again
    export.ts            — npm run export / import: the store as JSON lines
    eval.ts              — npm run eval: retrieval, thresholds, extraction against a labelled set (read-only)
    reconcile.ts         — npm run reconcile: find stored facts that were state, and with --apply mark them
    patterns-report.ts   — npm run patterns:report: tripwire numbers from pipeline.log
    stores-secure.ts     — npm run stores:secure: make / rotate the stores' passwords; writes .env and stores.json
    healthcheck.ts       — The image's HEALTHCHECK: GET /healthz on this container's own gateway
  cache/redis.ts         — Redis cache + associative link graph (REDIS_PREFIX namespaced)
  logger.ts              — File-based logger with source tags (~/.jarilo/jarilo.log)
  is-main.ts             — isMain(import.meta.url): run or imported, by resolved path (never a substring of argv[1])
  project.ts             — projectNameFromPath(), apart from server-core so the inject hook can use it
  owner.ts               — currentOwner() / runAsOwner() / configuredOwner() / callerIsAdmin(), TEAM_OWNER
  scope.ts               — Private projects: privateProjects() / hiddenProjectTags() / hiddenFrom(), RELEASED_TAG
  identity.ts            — authenticate(token): the operator, or a user in $JARILO_HOME/users.json (hashes only)
  store-credentials.ts   — The ONE place that says what the stores' passwords are; StoreAuthError, probeRedis, SECRET_PATTERN
  external-unattended.ts — JARILO_EXTERNAL_UNATTENDED: the setting, the modes, omitExternalFor / gatewayOmits, the confirmation part
  session-files.ts       — sessionDirectory(): <tmp>/jarilo-<uid>/ where the inject hook keeps a session's files
  types/memory.ts        — All interfaces, constants, and type contracts
  tests/
    scaling.test.ts      — Scaling limit validation (19 tests)
    stress.test.ts       — Realistic stress test to 5.6K+ vectors (20 tests)
    pipeline.test.ts     — The pipeline suite: set-up, helpers, the kit, the part loader and four order-bound tests (2567 with its parts)
    parts/               — Its tests: 01- to 15- are the former built-in ones in their old order, then named parts
    e2e.test.ts          — End-to-end acceptance: real Claude Code sessions against a scratch store (19 checks)
    image.test.ts        — The gateway image end to end, in compose project `jarilo-image-test` (52 checks; opt-in, Docker)
    secure-stores.test.ts — Store passwords against real containers, project `jarilo-secure-test` (39 checks; opt-in, Docker)
    suite-credentials.ts — Gives the suites the stores' passwords (environment, else the main checkout's .env)
    fake-docker.ts       — A `docker` stand-in (a directory as the container's root) for the container installer's tests
    migrate-embeddings.ts — One-time re-embed with task prefixes (embed_version marker)
    measure-inline-threshold.mjs — Re-derive Claude Code's inline additionalContext limit
    fixtures/pattern-corpus.json — INVENTED tier-1 detection corpus (~30 positives, ~30 near-miss negatives)
  hooks/
    capture-session.sh   — SessionEnd + PreCompact: queue the transcript, spawn the extractor
    sandbox-capture.mjs  — The container-side equivalent: POSTs the transcript to /ingest
    inject-context.mjs   — UserPromptSubmit: injects the compact view, writes the full context (--mode local|gateway); --release removes a session's files
    inject-local.ts      — The one module of dist the inject hook imports: a typed function per operation
    jarilo-directive.md  — Canonical behavioral block, written into both CLAUDE.md files
    install-sandbox-capture.sh — One-time per-container, per-user install of the whole integration; every step runs as that user
    install-host.sh      — The same for the host (npm run install:host): hook entries, directive, operator name
    install-client.sh    — The same for a machine that only talks to a gateway (npm run install:client)
    install-merge.cjs    — The settings.json / CLAUDE.md merge that all three installers run
```

## MCP Tools
| Tool | Purpose |
|---|---|
| `memory_load` | Load relevant memories for a task. The inject hook's code path — call it directly only mid-session, or as a manual fallback |
| `memory_save` | Store a memory with tier, tags, importance, sentiment, temporal ref, snippet. Pass `supersedes: [id]` to correct/replace an existing memory. A `goal:*` tag is left off, here and by `memory_consolidate`: a goal is set with `memory_goal` |
| `memory_search` | Semantic search with optional multi-hop link-following |
| `memory_consolidate` | End-of-session: store memories, create episode (mood/surprises), promote, prune. Answers with one `Stored: <uuid>` line per memory, and `Episode: <uuid>` when it creates one |
| `memory_episodes` | Search session episodes (narrative summaries) |
| `memory_link` | Create explicit typed link between two of the caller's own memories that the session may change |
| `memory_timeline` | Time-range queries ("what happened last week?"), team records included |
| `memory_reflect` | Analyze memory health: contradictions, stale clusters, orphans |
| `memory_intuition` | Check intuition signals: confidence, familiarity, patterns |
| `memory_goal` | Create/update goals (active/completed/abandoned) — surfaced at every session start. Pass `goalId` to update in place |
| `memory_pattern` | Pattern tripwires: create / update / mute / unmute / list. Edits take effect at the next injection |
| `memory_share` | Publish a copy of one of the caller's own facts to the team space (never an episode, goal, pattern or state fact) |
| `memory_unshare` | Withdraw a team record: its publisher, or an admin, from a session that may change its source |

## Architecture Notes
- All data stays local — embeddings via Ollama (port 11435; CPU by default, `docker-compose.gpu.yml` adds a GPU), storage via Qdrant + Redis in Docker
- Embed calls serialized via mutex (~20ms/call) — prevents latency spikes from parallel queuing
- `embed(text, mode)` requires an explicit mode: nomic-embed-text needs asymmetric task prefixes
  (`search_document:` for stored content, `search_query:` for queries) and Ollama adds neither.
  The Redis key `{REDIS_PREFIX}:embed_version` records which scheme the vectors use (2 = prefixed);
  `ensureCollection` warns on a mismatch, `npm run migrate:embeddings` converts the collection
- Logs written to `~/.jarilo/jarilo.log` with source tags — control verbosity with `JARILO_LOG_LEVEL` env var
- Memories have three tiers: `short`, `mid`, `long`. Their Redis CACHE lifetimes are 1 day, 2 weeks
  and none; a memory leaves the STORE by decay (`src/memory/decay.ts`), a short one after about 9
  to 15 days unused, a mid one after about 90 to 145
- Episodes are session narratives with mood, turning points, and surprises — stored in same Qdrant collection with `kind: 'episode'`
- Associative links stored in Redis sorted sets for fast graph traversal (0.5ms/link)
- Multi-hop retrieval: vector search + link graph walk + composite scoring
- Importance decays exponentially per tier; access reinforces importance
- Near-duplicate detection (cosine > 0.87) prevents redundant memories. A near-dup with different
  wording is NOT silently dropped — `memory_save` returns the match id and tells the caller to
  re-call with `supersedes`. `findNearDuplicate` logs every score in [0.80, 0.95]
- The five similarity constants are in `src/types/memory.ts`: `DUPLICATE_SIMILARITY` 0.87 (`>=`),
  `AUTO_LINK_SIMILARITY` 0.7 (`>`), `CONTRADICTION_MIN_SIMILARITY` 0.65 and
  `CONTRADICTION_MAX_SIMILARITY` 0.85 (the band, both ends included), and
  `CONTRADICTION_UNSIGNALLED_SIMILARITY` 0.75. `RESTATEMENT_SIMILARITY` in extract.ts is the first
  of them. They were numbers in five files, tuned on unprefixed embeddings and never checked. First
  measured 2026-12-12 with `npm run eval` (README has the table): they stay, and similarity alone
  does not find contradictions (6 of 9 labelled ones score 0.85 or more). A model labelled that set
  and nobody reviewed it
- 8K memory hard cap prevents semantic collapse; scalar quantization at 3K+; progressive pruning if over budget
- Intuition uses relative baseline comparison (adapts to collection size), not fixed thresholds
- Reflection uses two-tier contradiction detection: structural signal (sentiment divergence or contradicts link) at cosine 0.65+, pure similarity at 0.75+
- Types in `src/types/memory.ts` are the contract — read them first
- Goals use tagging convention (`goal:active`, `goal:completed`, `goal:abandoned`) — regular memories, no separate kind.
  One door (v0.4.1): the pipeline moves goals through `goalUpdates` (allowlisted, in place) and creates
  stated ones through `createOrUpdateGoal` (`newGoals`, below) alongside the interactive
  `memory_goal`, never as a side effect of fact storage. `stripReservedTags` in
  `processSession` removes `goal:*` and `pattern:*` from what arbitration decided to store, ADD and
  UPDATE alike, with one count-only warn. Both families share `RESERVED_FACT_TAG_PREFIXES` in
  extract.ts, which is where the next family goes; `storeMemory` keeps its own `pattern:*` guard as
  the last line but cannot hold the `goal:*` one, because `memory_goal` writes through it. Goals are
  also excluded from arbitration neighbours (`GOAL_TAGS`), like patterns: as neighbours, an UPDATE or
  DELETE retired the goal, and with the tag stripped nothing would have replaced it. That in turn
  requires `consolidateSession`'s dedup to skip goals for non-goal memories, or a completion fact,
  which reads almost exactly like its goal (0.94 measured), is ADDed and then dropped at debug level
- Goals have stable identity: `goalId` is the Qdrant point id, and `memory_goal` with a `goalId`
  mutates that point in place (content, status tag, `progressAt`) keeping `createdAt`. No new point,
  no supersede chain. Goal staleness is measured from `progressAt`, never `lastAccessed`
- `touchMemory(id, { countAccess })` splits reinforcement from display. Injection passes `false`:
  being shown resets the decay clock but must not increment `accessCount`, which drives promotion
  at >= 5. Counting display as access is how 72 of 116 facts reached long-tier. A state fact is left
  out of the touch altogether
- `invalidatedAt` is stamped wherever confidence drops to 0, so the believed-set at a past date can
  be reconstructed. `confidence > 0` remains the only active-set filter
- Injection hygiene: episode headers carry a relative age past 14 days, emotional priming only
  renders within 7 days, Active Goals are scoped to the current project (`JARILO_GOALS_ALL=1` to
  restore), and direct hits are ranked by `vectorScore` alone (composite ranking let stale-but-
  important memories outrank relevant ones)
- Global accountability: other projects' goals reappear compactly once STALLED (7+ days without
  progress) under "Other Projects — Stalled Goals", and the two stalest (14+ days) get
  cross-project engagement prompts. Fresh goals stay with their own project's sessions.
  `JARILO_GOALS_NAG=0` disables both. The extractor is likewise offered ALL active goals
  (with project labels) so cross-project progress mentioned in any session can be attributed
- The FULL context window contains: emotional priming, core memories, episodes, relevant context, related-via-links, cross-project insights, intuition, active goals, engagement prompts, behavioral directive. Since v0.3.6 that full rendering goes to a FILE and only a budgeted compact head is injected — see the next two bullets for what the model actually receives
- Injection is a COMPACT VIEW plus a named file (v0.3.6). Claude Code delivers an injected
  `additionalContext` whole only up to 10,000 bytes — measured exactly (inline at 10,000,
  ~2.3 KB preview at 10,001; re-derive with `node src/tests/measure-inline-threshold.mjs`), and
  a real context window is 24–45 KB (measured 2026-12-12). So `buildContextBundle` renders the same single retrieval
  pass twice: `compact` (≤ `JARILO_COMPACT_BUDGET`, default 8000) goes inline, `full` (byte-for-byte
  what `buildContextWindow` always produced) goes to `<marker>.context` via write-then-rename, and
  the framing line names that path. The compact ORDER is inverted deliberately — priming,
  3-line directive, Active Goals, stalled goals, Session Prompts, then core memories/episode/
  relevant context while they fit — because the full rendering put the behaviour-driving
  sections last, which is exactly where the cut falls. Sections 1–5 survive even an impossible
  budget; goal lines trim content but never the `goalId`; the compact directive is DERIVED from
  `DIRECTIVE_LINES` (select by index, strip emphasis, condense at a sentence boundary) rather
  than written twice. `memory_load` grew `format: 'bundle'` returning `[compact, full]` as two
  text parts for the gateway; a gateway that predates it answers with one part and the hook
  degrades to v0.3.5 behaviour with no `.context` file. The path placeholder literal is
  necessarily duplicated in the hook (a container has no repo to import from) and a test asserts
  the two agree. The compact spends its budget across ALL FOUR retrieval buckets — direct,
  cross-project, and both link expansions — not just `uniqueDirect`: a project with no
  `project:`-tagged memories of its own retrieves everything into `crossProjectDirect`, and
  reading only the first bucket left such sessions with no topical memory inline at all while
  14 KB of it sat in the file (measured live at 2,057 bytes against an 8,000 budget). Active
  goals are capped at 10, stalest first, with a `+N more` line: every other section is bounded,
  and since sections 1–5 overrun the budget rather than drop, an uncapped one was a slow path to
  the very collapse this release prevents. Engagement-prompt lines are clipped too — they
  interpolate goal content raw, which was over half of all goal-driven bytes. Intuition signals
  render last, only if budget remains, so they can never displace a spec-mandated section.
  The pointer substitution happens in the LAST LINE ONLY: `String.replace` takes the first
  match and the pointer is last, so a memory whose own text quotes the placeholder used to steal
  it — a memory about this repo's injection design does exactly that — and `replaceAll` would
  instead rewrite that memory's stored text, which is data, not a template
- `.context` hygiene: written mode 0600 (it is the whole personal context in a world-readable
  directory, which is what the gateway's bearer token exists to protect), with its atime
  deliberately backdated a day below mtime so a later read is DETECTABLE — most mounts are
  `relatime`, which does not move atime on a file whose atime already equals mtime, so the read
  probe would otherwise report "never read" forever. The audit line carries
  `chars=`/`bytes=`/`full=` and `prev_read=0|1`, because the file half of this design rests on
  the model choosing to read it and that is worth measuring rather than assuming. `--release`
  removes it with the marker, inside the container too: host-side `sweep()` reads the HOST's tmpdir,
  so it never cleans a container — a sandbox accumulated a 25 KB plaintext memory dump per session
  half
- Local mode imports ONE module of dist, `hooks/inject-local.js` (`src/hooks/inject-local.ts`):
  the hook is JavaScript tsc never reads, so each operation is one typed function there and a
  changed signature is a compile error. It must not load the MCP SDK (first-prompt `t_import` went
  from 208 ms to 103.5 ms without it), and it imports the store and context modules inside its
  functions, so tier 2 loads the embedder alone. A new operation also goes in the hook's list of
  expected exports and in `makeStubDist`. A missing export is checked explicitly: it is
  `undefined`, not a link error, so it became a TypeError at call time categorised `store error` —
  telling the operator to restart Docker for a repo that merely needs `npm run build`
- Injection runs NO store maintenance (v0.3.6): `gatherContext(..., consolidate)` is false on the
  hook path and the `format: 'bundle'` path, true for `buildContextWindow` and the default
  `memory_load`. Since v0.3.5 releases the marker per session half, the opening promote+prune
  would otherwise run at every compaction and resume, in front of the user, duplicating what
  `consolidateSession` owns. Taking it off that path left a gap, so `sweep()` now runs
  promote+prune unconditionally once per extractor invocation: `consolidateSession` only reaches
  maintenance when a session was non-trivial AND produced something to store, so a run of trivial
  sessions or failing extractions meant no promotion and no pruning at all
- Claude Code hooks in `~/.claude/settings.json` (registered by `npm run install:host`): SessionEnd + PreCompact both run
  `src/hooks/capture-session.sh`, which queues the transcript and spawns the extractor detached;
  UserPromptSubmit runs `src/hooks/inject-context.mjs --mode local`, which injects the context
  window; SessionStart runs the same file with `--release`. The old UserPromptSubmit/Stop
  *reminder* hooks are gone — nagging did not produce saves. The read hook is not a reminder: it
  does the work itself
- The read side is deterministic, host and container alike (v0.3.4). ONE hook file,
  `src/hooks/inject-context.mjs`, with `--mode local|gateway`; the only sanctioned differences
  are where the project name comes from, how the store is reached (dynamic import of `dist`'s one entry
  vs JSON-RPC to the gateway's `/mcp`, which accepts a bare `tools/call` with no `initialize`
  and answers in SSE framing), the stage name in a local timeout's category, and the checkout
  path a failure remedy names (see the publish-prep bullet below). Everything else — the 500-char truncation, the marker, the
  output shape, the fail-open policy — is shared code, and the parity suite drives the same
  fixture stdin through both modes to keep it that way. README has the symmetry table
- Nothing asks the model for a session-start `memory_load` any more: not the server
  `instructions`, not the tool description, not either `CLAUDE.md`. Asking would double-load —
  two copies of the context, two consolidations. The behavioral text lives once, in
  `src/hooks/jarilo-directive.md`, and is written into the host's `~/.claude/CLAUDE.md` and
  each container's between `<!-- jarilo:begin -->` / `<!-- jarilo:end -->` markers, so the two
  cannot drift
- Inject-hook invariants, each one load-bearing: the marker is claimed with `open(…, 'wx')`
  BEFORE the fetch (one syscall for check-and-claim, so two prompts racing a slow fetch cannot
  both inject) and never released BY THE RUN THAT INJECTS (clearing it on failure would retry on
  every prompt, turning a down store into a 20 s stall per message) — `--release` and
  the TTL release it instead, see the marker-lifecycle bullet below; the 20 s race timer is
  deliberately NOT
  unref'd, because an unref'd timer leaves node with nothing pending when the fetch hangs, so
  it exits with code 13 on an unsettled top-level await instead of failing open; the stdout
  write is awaited to completion before `process.exit(0)`, which otherwise discards whatever
  libuv has queued and truncates a context past ~200 KB into invalid JSON; stdin is drained
  before any guard returns, because exiting first hands the parent EPIPE and in a pipeline
  session the payload is the whole extraction prompt; a tool-level `isError` result is a
  failure, not an answer — the MCP SDK reports a thrown tool as a SUCCESSFUL result, so
  without that check "Qdrant unreachable" gets injected as the session's memory; the SSE
  parser takes the first frame carrying a result, not the last, because notifications share
  that stream. An empty context injects nothing rather than a bare framing line — defensive
  only, since `buildContextWindow` always appends its directive
- A read failure is announced IN BAND (v0.3.5), not just on stderr: a claimed session whose
  fetch fails injects `[Jarilo memory unavailable — <category>. …]`, which supersedes v0.3.4's
  "empty stdout on every failure path". That rule was the right non-blocking output and a poor
  signal — it made "the store is down" indistinguishable from "this session just started" and
  left the model to notice an absence, which is the model compliance this hook exists to
  replace. Each category carries its OWN remedy, because classifying the symptom and printing
  one fixed cure sends the operator to the wrong place — `store error` → `docker compose up -d`,
  `build error` → `npm run build`, `gateway unreachable` → start it on the host (a container
  has no repo to run compose in, which is the case the category design existed to protect),
  `gateway HTTP <n>` → stale token/registration, `registration` → re-run `claude mcp add`,
  `timeout` → starting up or overloaded. Local timeouts are stage-named (v0.4.1):
  `timeout (import|store|embed|gather)`, the stage in flight when the one 20 s race expired, with
  no per-stage deadlines. Only `timeout (embed)` has its own remedy (cold or unloaded model, see
  README), and `startStages` keeps the stage in `main`, since the race abandons `fetchLocal`.
  dist cannot be handed an embedding, so `watchFirstEmbed` times the first `/api/embed` request
  by wrapping the global fetch that `embed()` uses for the duration of the bundle build, adding no
  request; a test pins `embed()` to that seam. Audit lines carry names and ms only: `status=ok` ends in
  `t_import= t_store= t_embed= t_gather=` (`t_gather` excludes `t_embed`), `status=failed` in
  `stage=` plus the completed stages, for every failure category. Gateway mode keeps bare `timeout`;
  the parity race asserts the markers are byte-identical once the stage name is removed. Categories are tagged at each throw site via `fail()`; the raw
  message stays on stderr because it carries host paths and stack fragments and the marker
  crosses into containers. Emitted only after a successful CLAIM, so at most one per claim —
  one per session half — and deliberately without the success framing, which forbids the
  `memory_load` fallback this case needs. Still silent, identically in both modes: the
  pipeline guard, a missing/invalid mode, an empty prompt, a second prompt, a never-registered
  container, and a successful-but-blank context. Local mode also appends one audit line per
  attempt to `$JARILO_HOME/pipeline.log` (`inject status=ok|failed|empty …`), so read failures
  are answerable after the fact; a container has nowhere useful to write and the gateway
  already logs the `memory_load` it served
- Marker lifecycle (v0.3.5, one owner since T68): the claim is per session HALF, not per session
  id forever. The release is `inject-context.mjs --release`, the only hook that composes these
  file names: it reads the payload, needs no `--mode`, store or build, prints nothing, exits 0,
  does nothing under `JARILO_PIPELINE=1` or without a valid session id (a filename is built from
  hook input and removed), and removes the marker, `.context`, `.patterns`, `.fired`, `.reclaim`
  and leftover `*.tmp`. SessionStart runs it (no matcher, 10 s timeout); both capture hooks run it
  at PreCompact AND SessionEnd, before their transcript check (a session with no transcript still
  had memory injected). So the post-compaction half re-injects on its next prompt and a `--resume`
  on its first, whether or not the session before ended cleanly. It used to be composed three
  times, and the sh copy had to reproduce node's whole `os.tmpdir()` fallback chain or release
  silently nothing. A container installs the inject hook as `jarilo-inject.mjs`, so
  `sandbox-capture.mjs` looks for both names: with one, containers silently stopped releasing.
  `capture-session.sh` still skips the release without `jq`, and starting node took it from 22 to
  43 ms. After releasing, one pass over the session directory (and this uid's files at the old place,
  see the session-directory bullet) removes every family whose marker is older than 7 days, and
  unmarked files that old, since nothing else cleans a container. `intuition.ts` (reads `.fired`)
  and `pruneOldInjectMarkers` (by prefix) still compose the names themselves, through
  `src/session-files.ts`, which the hook's own `sessionDirectory()` must agree with (a test asserts it). Measured on Claude Code 2.1.346, headless: SessionStart precedes the first
  UserPromptSubmit on `startup` and `resume`, and the prompt waits for it; `/compact` gives
  PreCompact then `source=compact`; `/clear` gives SessionEnd then `source=clear` under a new id.
  One automatic compaction was observed (Claude Code 2.1.346, 2026-12-15, a long background session): it
  was prepared while the session went on; the capture ran and the marker was gone at 17:54, the next
  prompt injected again, the compaction took effect at 18:39:34 (`compact_boundary`) and released the
  marker a second time, so one automatic compaction can cost one extra injection and loses nothing.
  That PreCompact fired at the start is inferred from the capture run and the marker, not observed.
  Interactive sessions, any other automatic compaction and a killed-then-resumed session were not measured.
  `JARILO_INJECT_TTL_MS` (default 6 h) covers a session nothing released, and measures IDLENESS
  not age: every
  prompt that finds the marker claimed refreshes its mtime, because marker age cannot tell a
  dead session from a long one — a session open past 6 h without a compaction used to reclaim
  its own marker and re-inject mid-session, duplicate context plus a second promote+prune.
  The reclaim does NOT unlink and retry `wx` as the original v0.3.5 spec prescribed: `unlink` + `open(wx)`
  is not atomic as a pair, so the LOSER's unlink destroys the winner's fresh claim and the
  `wx` never sees a conflict (measured, 12 of 25 rounds at 16 processes). Instead the reclaim
  right is taken with `wx` on a separate `<marker>.reclaim` path — the same primitive where it
  genuinely arbitrates — staleness is RE-CHECKED under that lock, and the marker's mtime is
  refreshed rather than the file being recreated, so it is never momentarily absent and no
  failure path can leave a session unclaimed. `sweep()` prunes markers past the
  state-retention window; that is residue only, the TTL is what handles correctness
- Pipeline self-exclusion: `runHeadless()` stamps `JARILO_PIPELINE=1` on every `claude -p`
  child and every hook exits 0 on sight of it. Hooks fire for headless calls exactly as
  they do for interactive sessions, so without it every extraction prompt would arrive with
  the memory context prepended and a consolidation per LLM call, and SessionEnd would queue
  the extractor's own session. This is also what keeps extractor sessions out of the store —
  the trivial-skip used to do that, at the cost of a node spawn plus queue and state writes
  per call; it still exists, but only for genuinely trivial sessions
- Pattern tripwires (v0.4). **Privacy ground rule, absolute: no real pattern's name, cues,
  exemplars or situations anywhere in this repo** — spec, code, tests, docs and the corpus use
  invented `example-*` patterns; real ones are data in the store. A pattern is a memory tagged
  `pattern:active|muted` (the goals convention) with payload fields `patternName`, `patternCues`,
  `patternReaction`, `patternExemplars` + `patternExemplarVectors` (document prefix), `patternLinks`,
  written in the SAME upsert as the point (`storeMemory`'s `extraPayload`). `memory_pattern` owns
  identity-preserving updates (setPayload + updateVectors, re-embed only what changed; names are
  immutable, mute is a tag swap that keeps every field). Patterns are long-tier, EXEMPT from pruning,
  and excluded from Core Memories, `findNearDuplicate` and arbitration neighbours (`excludeTags`), so
  nothing automatic can drop, swallow or supersede one; `memory_save`/`memory_consolidate` refuse a
  pattern in `supersedes` BEFORE writing anything (`patternIdsAmong`), `storeMemory` drops one as the
  last line, `updateGoal` refuses a pattern id, and `pattern:*` tags are stripped from anything without
  a `patternName` (no forged patterns); `storeMemory(redactLog)` keeps their content out of jarilo.log.
  Save-time `compileCue` also refuses nested repetition and backreferences (`catastrophicShape`). Logs and audit lines carry the pattern NAME and cue INDEX only — never cue text,
  reaction, description or the prompt
- The patterns snapshot is the THIRD part of `memory_load format:'bundle'` (`buildContextBundle().patterns`,
  active only, creation order, `{name,cues,reaction,links,exemplarVectors?}`) — appended, so a v0.3.6
  hook ignores it; a two-part bundle or a stale dist means detection off for the half plus one stderr
  note. The hook writes it to `<marker>.patterns` (write-then-rename, 0600) after the blank/legacy
  early returns; a fresh CLAIM unlinks `.patterns` and `.fired` first, so a failed fetch leaves
  detection off rather than matching stale cues. The `jarilo-injected-` family is four lasting
  files: marker, `.context`, `.patterns`, `.fired` — `--release` removes all four (and `.reclaim`);
  sweep's prefix covers them
- Tier-1 detection runs on EVERY prompt: later prompts right after the claim check (two file reads,
  nothing else — a preload probe in the suite asserts no other file read, no connection, no dist
  import), the injection prompt after its snapshot is written (signal appended LAST, after the
  pointer line; a configured compact budget reserves `SIGNAL_RESERVE_BYTES`). `compileCue` is
  duplicated in the hook (a container has no repo) and a test runs the committed corpus plus 88
  generated edge cases through both and asserts they agree. The hook checks phrase boundaries BY
  HAND (`phraseHit`) instead of with a leading Unicode lookbehind, which blocks V8's literal scan
  (20 ms vs 1.2 ms at 72 cues). Regex cues run in ONE `vm` pass under a 50 ms timeout — the only
  thing that can interrupt a backtracking regex (all cues of one prompt get 150 ms together); a
  timed-out cue is skipped on that prompt and audited
  `status=timeout`, never written to `.fired` (that file means "signalled"). Maximum snapshot cost is
  asserted under 10 ms on the hook itself. Phrases: case-insensitive, Unicode-aware
  boundaries asserted only on word-character ends, whitespace runs, typographic apostrophes folded.
  First match in snapshot order wins; one signal per prompt; once per pattern per half via `.fired`,
  written BEFORE emit (an unrecordable fire is not emitted); ≤ 400 bytes in code (reaction cut
  first, name never); only the first 4,000 code points of a prompt are matched (precision: pastes
  are where cues match by accident). `JARILO_PATTERN_NAG=0` kills the signal, not the snapshot.
  Zero false positives on the corpus negatives is an ASSERTION
- Tier 2 (`JARILO_PATTERN_SEMANTIC=1` or `audit`) is local-mode only regardless of env,
  tier-1-miss only, prompts ≥ 80 chars: one document-prefix embed via dist's embeddings module
  (1.5 s bound), cosine against snapshot exemplar vectors, fires at `JARILO_PATTERN_THRESHOLD`
  (0.80), audits every score in [0.60, 0.95]. Any failure skips silently (stderr only — never the
  unavailability marker)
- Tripwire audit mode (T77). Two months of real use gave zero fires, so tier 2 can score without
  signalling: `semanticSetting()` in the inject hook takes `JARILO_PATTERN_SEMANTIC` when set (an
  empty string or `0` is off and does not fall through), else `patternSemantic` in config.json,
  asked last because it is a file read on the prompt path. `audit` never emits, never writes
  `.fired`; score lines end `mode=audit|live would_fire=0|1`, and audit also logs a would-be fire
  above the band. Its `would_fire` counts run higher than live signals (live: one per prompt, once
  per pattern per half). `JARILO_PATTERN_NAG=0` returns before detection, so it stops the audit
  too. `src/ops/patterns-report.ts` reads pipeline.log only, matching whole lines against anchored
  shapes, so nothing else in the log is counted or echoed. Audit first, then decide on the feature
- Feedback is observational: the slicer keeps ONLY strictly-shaped signal lines from
  `hook_additional_context` attachments, as `SYSTEM NOTE`s (not counted toward triviality); the
  extraction prompt asks for `patternOutcomes` only when notes exist (byte-identical otherwise);
  `resolvePatternOutcomes` takes WHAT fired from the notes (one outcome per note) and only `engaged`
  from the model, dropping unsignalled names with a warn that logs a count, never the name. Extracted
  facts naming a signalled pattern (whole token) or quoting a signal are dropped: a tripwire causes no
  write beyond `.fired`. Local `inject status=ok` audit lines end in `patterns=<n>|absent`. `Episode.patternOutcomes` is optional and written only when
  something fired. Session Prompts shows `Pattern signals (7d): <name> fired N×, engaged M×` (two
  at most, both renderings); `memory_intuition` names this half's fires (host, via
  `CLAUDE_CODE_SESSION_ID`) and the week's
- Sandbox containers share ONE memory universe with the host (v0.3.3). The gateway serves
  `jarilo_memories` / the `jarilo` Redis prefix, not an isolated pair: the containers run
  the operator's own projects, so isolation would only wall off host-side nagging about sandbox
  projects and sandbox access to cross-project context. Separation is by `project:` tag, as
  everywhere else. The trust boundary is the bearer token plus the store passwords, NOT the
  127.0.0.1 port lockdown: that keeps other machines out, and on plain Linux containers, but on
  Docker Desktop every container reaches the host's loopback through `host.docker.internal` (measured,
  see the store-credentials bullet). Anyone holding the token can read/write personal memory. Isolation mode is still
  reachable by setting `QDRANT_COLLECTION` / `REDIS_PREFIX` explicitly. Per-sandbox collections
  were considered and rejected; do not build them
- Project attribution over the gateway comes from the `X-Jarilo-Project` header, registered once
  per container alongside the bearer token, or else from the session's directory (below).
  `resolveProject(explicit, defaultProject)` in server-core.ts is the single implementation of the
  precedence: explicit `project` param > `defaultProject` > CWD (stdio) / 'unknown' (gateway). An
  explicit value counts only if it is a project name (`unknown` is not) or empty, which means none;
  http-server.ts builds `defaultProject` from the header, then the directory. stdio behavior is
  unchanged — `defaultProject` is never set on that path
- Sandbox sessions feed the SAME capture pipeline: `src/hooks/sandbox-capture.mjs` (installed per
  container by `install-sandbox-capture.sh`) POSTs the transcript to `POST /ingest`, which lands
  it in `$JARILO_HOME/ingest/<key>.jsonl` (the file key: the session id for the configured owner, a
  hash for anyone else — see the file-key bullet), writes the ordinary queue entry and spawns the
  ordinary extractor. Overwrite, never append — PreCompact posts a prefix and SessionEnd posts
  the whole file, and `lastProcessedLine` keeps re-runs incremental. Body caps are per route:
  1 MB for `/mcp`, 25 MB for `/ingest`, answered 413 with or without a `Content-Length`
  (`refuseOversize` sends the status, discards what still arrives for up to 5 s and then closes:
  a socket closed with unread data is reset, and the client saw a connection error instead of the
  status). A spawn failure still answers 202 and leaves the queue
  entry for `--sweep`. The container stores the token exactly once, in its `claude mcp add`
  registration; the hook reads it back out and never holds a copy. An upload refused with 429 or
  503 and a `Retry-After` of 3 s or less is sent again, 3 times at most within 8 s
- Nothing personal is hardcoded (publish prep, 2026-12). Three things that used to be literals are
  settings with safe defaults. The OPERATOR NAME in the unavailability marker and the directive:
  `JARILO_OPERATOR_NAME` → `operatorName` in `$JARILO_HOME/config.json` → "the user"; the directive
  file carries `{{operator}}` and both installers substitute it. The CHECKOUT LOCATION: both host
  hooks derive the repo root from their own file path, so `dist` and the extractor are found wherever
  the repo is cloned (`JARILO_DIST` / `JARILO_EXTRACTOR` still override). The path a failure REMEDY
  names: `JARILO_REPO` → local mode derives it, home written as `~` → otherwise the placeholder
  `<the Jarilo checkout on the host>`, which is what a container prints. Values that reach
  model-visible text or a shell-interpreted hook command are checked against a narrow character
  class and IGNORED when they fail it, never escaped. `runInjectHook` in the suite pins
  `JARILO_OPERATOR_NAME=''` and `JARILO_REPO='~/jarilo'`, which is also what keeps the local/gateway
  marker parity assertion byte-identical
- The installers write both files whole, validating both first and keeping the mode: through a
  symlink, never over a read-only file (`EACCES`, before anything is written), and in place on a
  mount point or where no temporary file can be made beside it
- The installers' merge. `src/hooks/install-merge.cjs` merges FOUR hook entries (SessionEnd,
  PreCompact, UserPromptSubmit, and SessionStart with `JARILO_RELEASE_COMMAND`, all of which must
  be set) into `settings.json` and writes the directive block into `CLAUDE.md`.
  `install-sandbox-capture.sh` feeds it to node on stdin inside the container, as the user (`node --input-type=commonjs -`, nothing left behind);
  `install-host.sh` (`npm run install:host`) runs it directly with the host's commands and markers
  (`JARILO_CAPTURE_MARKER` / `JARILO_INJECT_MARKER`; the defaults are the container file names). The
  host installer writes a checkout under `$HOME` as a literal `$HOME/…` in the hook command, honours
  `CLAUDE_CONFIG_DIR`, and records the operator name in `config.json`. Never run it in a test without
  `CLAUDE_CONFIG_DIR` and `JARILO_HOME` pointing at a fixture. An upgrade reaches the SessionStart
  entry only when the installer is re-run; host and client hooks run from the checkout and release
  at PreCompact and SessionEnd meanwhile, while a container keeps its old copies altogether
- Infra: image versions are pinned in `docker-compose.yml` (upgrade by editing the tag, after a
  backup); Ollama is CPU-only in the base file and `docker-compose.gpu.yml` is the NVIDIA override;
  the `ollama-warmup` sidecar re-checks every 30 s that the embedding model is loaded, because a
  load-once sidecar does not notice an Ollama container restarted or recreated on its own. A Qdrant
  snapshot left inside the container sits in its writable layer and is lost on recreate — download it
- Backups are sweep-driven (`src/ops/backup.ts`). Data only changes when the pipeline or a tool writes,
  and `sweep()` runs once per extractor invocation, so its last step is `maybeBackup()`: a backup when
  the newest is older than `JARILO_BACKUP_INTERVAL_MS` (one day) — no cron, no daemon. A backup is
  `$JARILO_HOME/backups/<UTC stamp>/` holding the Qdrant snapshot (created, DOWNLOADED, then deleted
  server-side), every Redis key under the prefix as DUMP payloads, and a manifest written last;
  everything goes into `<stamp>.partial` and is renamed, so a directory with a manifest is a whole
  backup. `maybeBackup()` NEVER throws — busy (lock held, stale after an hour) is `skipped`, an error is
  `failed` and one `backup status=…` line in pipeline.log. Retention keeps the newest
  `JARILO_BACKUP_KEEP` (14) stamp-named directories and removes its own `.partial` leftovers; anything
  else in that directory is never touched. `restoreDrill()` uploads the snapshot into a SCRATCH
  collection, compares the count with the manifest and drops it — never the live collection. Its
  Qdrant calls retry once through a dropped keep-alive socket (a snapshot upload takes seconds and
  the pooled connection dies meanwhile). The suite pins `JARILO_BACKUP=0`, because its extractor
  spawns would otherwise snapshot the test collection; `testBackup()` calls the module directly
- The extractor and its headless calls run from `JARILO_HOME`, never the session's directory.
  `capture-session.sh` `cd`s there before spawning, and `runHeadless()` passes `cwd: JARILO_HOME`. A
  session in a git worktree or temp directory has that directory deleted as it ends; `claude -p` then
  fails with "the current directory no longer exists", and so did every retry, because the retry was
  spawned by the next session's hook from the same kind of directory (measured 2026-12-11: every
  executor session's extraction failed until a sweep was run from a directory that existed). A
  neutral directory also means an extraction call loads no project CLAUDE.md or .mcp.json

- Owners (step 2). Every record has an `owner`. `src/owner.ts` decides who the
  current one is: a process-wide constant on a single-user install (`JARILO_OWNER` → `owner` in
  `$JARILO_HOME/config.json` → `local`; an INVALID configured value or an unparseable config.json is
  an error, never a silent fall-back), or a per-request scope under `runAsOwner()` for a gateway. A
  context (AsyncLocalStorage) rather than a parameter on every function, because a parameter can be
  forgotten at one of thirty call sites. `JARILO_REQUIRE_OWNER_CONTEXT=1` is STRICT mode: a memory
  operation outside a scope throws, and a record with no owner belongs to nobody
- `src/memory/db.ts` is the one door to the vector store. `db.query/scroll/count/retrieve` add the
  owner condition INSIDE the store query; `db.upsert` stamps the owner and ignores any `owner` in the
  payload; `db.setPayload/delete/updateVectors` first ask which of the named ids are the caller's
  (`ownedIds`, a read) and then change only those, by id. Non-strict mode treats a record without an
  owner as the owner's (everything stored before owners existed stays visible) and `adoptUnowned()`
  stamps it; strict mode never returns it and refuses an upsert onto another owner's id.
  `rawQdrant()` is for collection ADMINISTRATION only. Everything goes through `db` — store, goals,
  patterns, retrieval, the pipeline — and `testOneDoor` fails if any other source file imports or
  creates a vector-store client. `testOwnerIsolation` is the proof from outside: one owner's facts,
  episode, goal and pattern, then a second owner through fifteen read paths and every id-addressed
  write (a mutation check with the owner clause removed fails 19 of its 21 assertions). The sweep
  calls `adoptUnowned()` on single-user installs
- NEVER put point ids in the FILTER of an update. Qdrant 1.17.0 cannot read back a set-payload or
  delete whose filter contains `has_id` with UUID ids: the write-ahead-log entry fails to deserialize
  ("corrupted WAL or version mismatch", panic in wal.rs), and a snapshot taken afterwards cannot be
  restored. Measured 2026-12-11 — the restore drill found it before it shipped; ids in `points`, a
  field filter, integer ids, and `has_id` in a READ are fine. Measured 2026-12-12 in throwaway
  containers: after such a write the 1.17.0 SERVER DOES NOT START AGAIN (exit code 101, panic at
  `lib/shard/src/wal.rs:150`), and every collection is down with it. Fixed in 1.17.1 (upstream PR
  8455, "Fix WAL reading issue introduced in 1.17.0"), which `docker-compose.yml` pins: 1.17.1
  started on a copy of that storage and kept the data, 1.17.1 and 1.20.3 both restore the snapshot
  1.17.0 could not, and 1.20.3 is fine too. The rule stays: it costs nothing, and an older server may
  be what is running. The regression test changes and deletes through `db`, backs up at once and
  drills that backup
- One client, one retry. The store closes pooled connections that sat idle, and the request that
  next reuses one fails with `UND_ERR_SOCKET` / "other side closed" though nothing is wrong.
  `withSocketRetry()` wraps the single client in db.ts so any call is repeated ONCE for that cause
  only (a refused connection is not retried). Injection used to mark each shown memory as displayed
  with its own request — thirty-odd parallel connections per session, which is where the idle sockets
  came from; `touchDisplayed(ids)` now does it in one call
- Backups are verified before they count. `maybeBackup()` drills what it just wrote (`verifyBackup`):
  a pass sets `verifiedAt` in the manifest, a failure REMOVES the backup and reports `failed`, so an
  unrestorable snapshot is never the newest backup. The drill is injectable (`deps.drill`) for tests.
  `npm run backup` does the same
- Extraction calls leave no transcript: `runHeadless()` passes `--no-session-persistence`. Without it
  each extraction and arbitration call wrote a ~200 KB transcript — a second plaintext copy of the
  sliced conversation — under `~/.claude/projects/<slug of JARILO_HOME>/`
- A trivial slice stays PENDING. A slice under `MIN_MESSAGES` is skipped, and the skip no longer
  records the transcript position: a session resumed for one exchange at a time arrives in increments
  that are each trivial, and marking them processed meant no run ever saw the conversation together
  (measured end to end: three resumes, three `status=trivial`, nothing stored)
- Origins (step 2). Every extracted fact has an `origin`, and CODE decides it — a model is never
  asked where a fact came from. `sliceTranscript` marks a message `external`: `'pasted'` (text inside
  `<pasted_content id>` tags; only the closing tag with the SAME attributes ends a block, so pasted
  text cannot close itself) or `'derived'` (assistant PROSE written after outside content entered the
  session and before the user next typed — a bare tool trace is not marked). Outside content is
  `isExternalTool()`: `WebFetch`, `WebSearch`, every MCP server except `jarilo` and those in
  `JARILO_TRUSTED_MCP`, an `Agent` whose `subagent_type` is `web-fetch`; plus a paste, plus a
  user-role entry whose `origin.kind` is neither `human` nor `task-notification` (another session).
  Only the HUMAN typing clears the mark: a task notification does not, text riding on a tool result
  does not, dropped plumbing does not. The state is followed from line 1, not from `afterLine`
- The slice has three renderings: `text` (everything, a paste labelled `PASTED`), `trustedText`
  (each run of external messages is one `OMITTED` line; with nothing external it is byte-identical to
  `text`, so those prompts did not change) and `externalText` (only the external messages, each run
  led once by what the user last typed). Triviality counts transcript LINES, so a message split into
  typed and pasted is one turn
- The same change drops user-ROLE entries the harness wrote: task notifications
  (`origin.kind`, or the `<task-notification>` prefix on older transcripts), compaction summaries
  (`isCompactSummary`) and `<bash-*>` shell echoes. They were being extracted as things the user
  said — 32 lines across the transcripts measured
- Trust by construction: `processSession` extracts twice. The first call reads `trustedText` and
  never sees outside content; its facts are `session`. The second, only when `externalText` is not
  empty, reads that through `buildExternalExtractionPrompt` (facts only, no episode, no goals, tier
  short|mid) and its facts are `external`. The flag is set in code on both lists, overwriting
  anything a model returned under that name. A second-pass failure is caught: the run stores the
  session's own facts and logs `external=failed`; every run line carries `external=<n>|failed`
- What an external fact may do, in `arbitrate`: ADD always; UPDATE or DELETE only a neighbour that
  is itself external — otherwise the VERDICT is refused and the fact is stored beside its target, as
  external. An UPDATE onto an external memory stays external whoever wrote the update: the assistant
  restating an external memory in a clean position would otherwise launder it. Trust is raised
  deliberately (`memory_save` with `supersedes`), never as a side effect. Arbitration is TWO
  calls, like extraction, and sometimes a third. The session's own candidates are decided in a
  call that holds no outside text — no outside fact, and external memories are filtered out of the
  neighbours they are shown — because an UPDATE there stores the MODEL'S content as a trusted
  memory; one shared prompt was where a page's words and a trusted write still met. The outside
  candidates go in a second call, and a verdict counts only for a candidate that was in the call
  that returned it (each call numbers its candidates from 0, as the prompt's example does, and
  answers are mapped back by position — numbering across both calls made the second start at 3 or
  7, and a model that renumbered lost every verdict). A failure of the outside call is caught: its
  candidates get no verdict and are stored as new. The cost: a session fact can no longer merge
  into or retire an external memory THROUGH THE MODEL. Hence the third call: a session fact about to
  be stored as new that reads like an external memory (>= 0.87, `RESTATEMENT_SIMILARITY`) is
  first asked "is this already stored?", in a call holding only such candidates and the external
  memories they resemble. Only NOOP is honoured: the stored memory stays and the candidate is
  dropped. Any other answer, none, or a failed call changes nothing. The call cannot raise trust
  and writes no text; what it can do wrong is keep an external memory that a correction should
  have replaced. It exists because the commonest such fact is extraction echoing a memory the
  session itself saved after a web read, and replacing the save with its echo cost it the tier it
  was saved with. What goes on after that, `consolidateSession` decides in code, in two steps. A
  non-external memory is first checked against everything that is not external
  (`findNearDuplicate` with `excludeOrigin: 'external'`; a hit drops it, as always). If it then
  reads like an EXTERNAL memory (>= 0.87) it REPLACES that memory and is stored external — what an
  update onto an external memory has meant since origins existed. Code cannot tell the user
  correcting a page from the assistant repeating it, and both other answers were tried the same
  night: dropping it lost the correction ("30 a minute" against a page's "20" scores 0.998), and
  storing it as trusted let a restatement launder the page. An external fact that repeats
  anything already stored is still dropped. Do not change this rule without a way to know which
  SPEAKER a fact came from. The replacement inherits the replaced record's tags, snippet,
  sentiment and the higher importance — nobody merged the two — but NOT its tier: what replaces a
  `long` external record is a `mid` one
- `storeMemory` caps an external memory at the mid tier, `promoteMemories` lets one climb short → mid
  and never to long, and `getPinnedMemories` excludes it. Behaviour keys on `origin === 'external'`
  ONLY: `session`, `tool` and a missing origin (everything stored before origins) are all trusted
- Tool writes. `memory_save` and `memory_consolidate` stamp `origin: 'tool'`. The tool cannot know
  what led to a call, so the PIPELINE attributes them from the transcript: the slicer records
  `toolWrites` — the id from a `memory_save` result that begins exactly `Memory saved: <uuid>`
  (a near-duplicate notice names the memory that was NOT written; an `is_error` result is ignored),
  and each `Stored: <uuid>` line of a `memory_consolidate` answer, matched by `tool_use_id` to a
  call of that same tool seen in the same transcript, so an id printed by any other tool's output
  is text and is not believed — and whether that call was
  made after a READ. `attributeToolWrites` then sets the real `sessionId` on those memories and
  `origin: 'external'` on the ones saved after a read; it touches only memories whose origin is
  `tool`, so a transcript cannot relabel anything else, and it is safe to repeat. Demotion changes
  the origin only: the tier stays, which is why Core Memories excludes external whatever the tier
- Two kinds of mark in the slicer: `tainted` is `false | 'paste' | 'read'`. Either marks the
  assistant's prose for extraction; only `'read'` (web, another MCP server, another session)
  demotes a `memory_save`. Measured before choosing: 12 of 79 past saves followed outside content,
  7 of them a paste — the user's own decisions about what they had pasted — and 5 a read. Run
  lines carry `saved=<n> demoted=<n>`
- `npm run purge` (`src/ops/purge.ts`) lists and deletes by `sessionId`, through `db` so ownership
  holds. No `--delete`, no change. It restores what a deleted memory had superseded only when the
  deleted memory was itself still active (a later replacement stands), restores what that session's
  DELETE verdicts retired (`invalidatedBy`), skips goals and patterns, and logs counts only.
  Setting a payload key to null REMOVES it in Qdrant (probed): a "cleared"
  `invalidatedAt` reads back absent, not null. A session purge refuses the team space and the
  session id `published`, and restores a replaced record only when no surviving memory also
  replaced it; `--owner <id> --all --delete` refuses while a run holds one of that owner's queued
  sessions
- The mark is `(external) ` — `originMark()` in types/memory.ts, one spelling for `formatMemory`,
  the compact bucket lines and the four listings in server-core.ts (search ×3, timeline).
  `EXTERNAL_LEGEND` is rendered once in any view that shows a marked memory: unconditionally in the
  full rendering, in the compact one if it `fits`, ahead of intuition. The directive file has the
  paragraph too, so both installers must be re-run after this release (doctor's `directive` check
  says so)
- Known limits of the mark, each measured or deliberate: content fetched by a shell command or read
  from a downloaded file is not outside content (counting `curl`/`wget`/`gh` marked 24% of assistant
  prose on real transcripts, 3.7% without; a rule that never cleared the mark reached 65%); a reply
  that restates a page AFTER the user typed again is not marked; goals and patterns written through
  their tools carry no origin, and `memory_consolidate`'s answer names no ids, so its memories keep
  the session id the model supplied. The first two will stay: see the README, "Known limits, and what
  was decided against"
- Team mode (step 3). Identity: `src/identity.ts` answers "who is calling" from a bearer token.
  The operator's `JARILO_GATEWAY_TOKEN` is `configuredOwner()` and an admin; a per-user token is
  looked up by SHA-256 in `$JARILO_HOME/users.json` (hashes only, 0600, re-read when mtime or size
  changes, so a running gateway sees `npm run user` at once). SHA-256 and not a slow hash: the
  tokens are 192 random bits. Every candidate is compared with `timingSafeEqual` whether or not an
  earlier one matched. A users file that cannot be read lets no USER in and still lets the
  operator in. A user id may not begin with `@` and may not equal the configured owner.
  `authenticate()` is the seam for a company sign-in
- The gateway runs the whole request inside `runAsOwner(identity.owner, …, { admin })` — `serve()`
  is everything after the token check — and sets `JARILO_REQUIRE_OWNER_CONTEXT=1` on ITSELF the
  first time any user is on record, never back off. `/ingest` writes `owner` on the queue entry.
  `runOne` wraps `processSession` in the entry's owner (absent → `configuredOwner()`, which is
  every entry the host's own hook writes), drops an entry naming an invalid owner instead of
  retrying it for ever, and the sweep's promote+prune run once per owner from `db.listOwners()`
  (a facet on the `owner` index; ADMINISTRATION, like `rawQdrant()`), skipping `@team`. Strict
  mode is decided in ONE place, `strictWhenShared()` in identity.ts: the gateway asks on every
  request, the extractor and `npm run purge` once when they start. Inheriting it from the
  gateway's environment was not enough — the host's own hook starts an extractor with no gateway
  above it, and its sweep runs whatever the gateway left queued
- The team space is the reserved owner `TEAM_OWNER` (`@team`). Reads take `{ shared }` at the data
  layer (`db.query`, `db.retrieve`; `ownedFilter(filter, shared)`), set through
  `SearchFilters.includeShared` ONLY where memory is shown: `gatherContext`, `memory_search` and
  `memory_timeline`.
  Arbitration neighbours, `findNearDuplicate`, promote, prune, counts and every write by id stay
  owner-only — `ownedIds` never passes `shared` — so nothing merges into, replaces, expires or
  edits a team record in passing. `searchByEmbedding` drops a team copy whose `publishedFrom` is
  in the same result set: the publisher has the original
- `src/memory/team.ts` holds the only two writers. `shareMemory` copies one of the caller's ACTIVE
  facts into `@team` (inside `runAsOwner(TEAM_OWNER)`) with `publishedBy` / `publishedFrom` /
  `publishedAt`, never the `snippet`, keeping `origin`; refuses episodes, goals, patterns and
  superseded memories and state facts; answers `already` when the source's `sharedAs` still resolves and `exists`
  when the team space has a near-duplicate. `unshareMemory` needs the publisher or an admin;
  whether the caller is one travels with the owner scope (`callerIsAdmin()`: outside any scope,
  in a non-strict process, the caller is the operator). The mark is `(team: <who>) ` from
  `originMark()`, ahead of `(external) `; `TEAM_LEGEND` once per rendering
- `recordShown()` appends who/when/where/ids — never content — to `$JARILO_HOME/shown.log` each
  time team records are shown (injection or search); `npm run team -- shown <id>` reads it. A
  reader's own memories are not logged. `npm run purge -- --owner <id>` scopes the purge commands,
  and in strict mode purge refuses to run without it
- Purge and the team space (T74). A purge lists the ids of the copies it will withdraw and has
  withdrawn. `shareMemory` records `publishedSession` on the copy, read from the raw payload only
  and never part of `Memory`: a copy whose source decay had pruned was otherwise not found
  (`copiesOfPurged`; older copies lack it, and a tool write shared before its session was captured
  gets the real id at attribution, `setPublishedSession`). `--owner <id> --all` (`purgeOwner`)
  filters by owner NAME as well as scope, because a single-user scope also lets through unowned
  records, which are the operator's. It refuses the configured owner, `@team` and an id with a token, and `--session` or
  `--external-only` beside it. `shown.log` becomes `shown.log.1` past 5 MB; `shownTo` reads both
- Operator and gateway loose ends (T85), each found in review: the timeline did not read the team
  space; `queue/`, `ingest/` and `state/` made before the 0700 mode kept the old one (now
  tightened); removing an owner left their queued sessions, which the next sweep stored under the
  removed id (`queuedFor`, queue first); a session purge left Redis cache entries and links.
  `queuedFor` reads `queue/` and `queue/failed/`: an entry set aside would otherwise survive
  `--all`, and `--requeue` would bring it back under the removed id
- `retrieval.ts` builds linked memories by hand, not through `pointToMemory`: a field added to
  `Memory` that matters when a memory is SHOWN has to be added there too. `origin` was missing, so
  a memory reached through a link arrived without its `(external)` mark until step 3
- A worktree created by name starts from `origin/main`, which is BEHIND local `main` between
  pushes. Create executor worktrees from local `main` and have the executor enter them by path
- The third installer. `install-client.sh` (`npm run install:client`) is for a machine
  that only talks to a gateway: the container-side capture hook and the inject hook in gateway
  mode, run from the checkout, plus the directive. It checks that the `claude mcp add` registration
  exists WITHOUT reading the token out of it (both hooks read it at run time), and refuses where
  `capture-session.sh` is registered — the host integration — because both capture hooks would
  then fire. A test runs the entries it wrote against a stub gateway; that test spawns the hooks
  ASYNCHRONOUSLY, because the stub lives in the test process and `spawnSync` would stop it answering
- Payload indexes come from ONE list, `PAYLOAD_INDEXES` in types/memory.ts: a new collection is
  created with all of them, `ensureCollection` gives an existing one whichever it lacks, and the
  doctor checks the same list. `createPayloadIndex` is called with `wait: true` — without it the
  call returns before the index exists, so the caller reports done while a search still runs
  unindexed and the next process creates the index a second time. `confidence` is on the list:
  every search filters on it
- The capture hook skips a session whose transcript FILE does not exist (`skipped: no transcript
  file` in pipeline.log) instead of queueing it. A path with no file is a session opened and closed
  without a prompt, or run without session persistence. All 28 `transcript-missing` failures on
  record were that, logged by `run` at the moment the hook fired and never by a sweep; the marker
  is still released first. The extractor keeps its own check: a `transcript-missing` failure now
  means a transcript that existed when queued and was gone when read
- One queue entry, one extractor (T67, the queue section of extract.ts). `runOne` claims
  `<key>.claim` (`wx`; pid, time and, on Linux, the process start time, pid namespace and boot id)
  before reading the entry; a claim is live while its pid runs on this machine (and, in the same
  namespace and boot, STARTED when the claim says: a pid is reused after a container restart) and
  it is under 60 minutes old, an unreadable one for 1 minute (it is being written). Where the pid
  cannot be judged (another namespace or boot, or only one side has a namespace) the claim is live
  while fresh, and one dated more than 5 minutes ahead is not trusted; an old-format claim read
  under `JARILO_CONTAINER=1` is such a case, one read outside a container keeps the old rule. A dead claim is taken over under `.claim.takeover`, never unlink-then-create, the same
  race the inject marker had. The sixteen-process race test cannot detect that mistake (planted,
  it passed 6 of 6: the processes do not start close enough), so a deterministic assertion holds a
  fresh `.takeover`. Five runs (`attempts`, counted as each STARTS, 30 minutes apart) move the
  entry to `queue/failed/`; `--requeue` links it back, never over a newer one. An entry rewritten
  while it runs is kept and run again, three runs at most, and takes no `attempts` from the run it
  replaced. A `deferred` upload is due at once. A failed MODEL call (`ModelCallError`: could not
  start, non-zero exit, an `is_error` answer) gives the attempt back and counts in `modelFailures`,
  set aside at 48; a timeout is an ordinary attempt. Before this the sweep took no claim and
  a failing entry was retried for ever
- A read that means "all of them" goes through `db.scrollAll`, where `limit` is the PAGE SIZE, not
  a cap. Three reads took one page and treated it as everything — `getRecentEpisodes` (50),
  `getAllMemories` (200), `getMemoriesByTag` (50) — and each was right until the store outgrew its
  page, then returned an arbitrary subset in id order without saying so. Measured at 527 records
  and 54 episodes: four episodes invisible to "last session" (old ones, by luck), and fading topics
  and `memory_reflect` computed over 200 of 527. `getRecentEpisodes` now reads every episode's date
  and retrieves only the newest few in full; `getAllMemories(tier, { withVector: false })` is what
  injection and intuition call, so the whole store without vectors (34–75 ms) costs less than one
  page with them did (116 ms). A new `db.scroll` call with a fixed limit and no offset loop is the
  same bug with a delay
- A run holds its claim or stores nothing: `renewClaim` dates it before each model call and store
  step, and one taken over, or whose takeover lock is held, ends `status=skipped reason=claim-lost`.
  A takeover lock older than a minute is written over in place under `<lock>.break` (`wx`), never
  removed and created again. Queue entries are written under a temporary name and renamed; a sweep
  removes an unparseable one only past 10 minutes, and `*.tmp` files past 10 minutes. `extract.js`
  takes `--session <id>`, `--sweep`, `--requeue` and nothing else (exit 2), and a session id may not
  begin with `-`
- `npm run doctor` (`src/ops/doctor.ts`) is the first thing to run when something seems off. Fifteen
  checks (twelve in a gateway container: `build`, `hooks`, `directive` and `mcp server` are left out,
  `model login` is added, and every remedy is rewritten for the host's shell), each a pure function
  of paths or one request, each non-`ok` finding carrying its remedy;
  exit 1 only on a FAIL. It READS only — a doctor that repairs would need the judgement it exists to
  replace. A worktree always fails `hooks` and warns on `mcp server`: both are registered for the
  main checkout, which is the point of the check. Add a check when a failure is diagnosed by hand
- `testRealGateway` starts the real `dist/mcp/http-server.js` (random port and token, a stand-in
  model through `JARILO_EXTRACT_CMD`) and walks a container's whole loop: 401 without the token,
  injection through `/mcp`, a transcript upload through the container hook, extraction, and the next
  session's injection seeing what was said. The parity tests use a stub gateway; this is the only
  test of the process a container actually talks to
- A MARKED memory is shown as one line. `shownContent()` / `shownTags()` in types/memory.ts
  collapse every whitespace run (newlines included) and keep only plain tags (`isPlainTag`)
  whenever `originMark(m)` is non-empty — team or external — in `formatMemory` (the snippet too)
  and the four listings in server-core.ts; `shareMemory` stores the copy already flattened. Text
  somebody else wrote could otherwise carry a newline plus `- [mid|…]` or a `## ` heading and be
  read as an unmarked entry of the reader's own. An independent review found this, not the
  tests. The reader's own unmarked memories are rendered as stored
- Nothing a request does may end the gateway. `new URL()` throws on a target such as `//`, and an
  exception that escapes the async listener is an unhandled rejection, which ends the process —
  for everybody, from one request by anyone holding a token. URL parsing answers 400,
  `authenticate()` is wrapped (an error there refuses the request), and the
  `runAsOwner(… serve …)` call has a last catch that answers 500, and the gateway process logs an
  unhandled rejection instead of dying of it. `/ingest` is limited per owner, in two tiers over
  a ten-minute window: past `JARILO_INGEST_LIMIT` (60) an upload is still stored and queued but
  starts NO extractor — the entry waits for the next sweep — and only past ten times that is it
  refused (429, `Retry-After`). Two lists per owner, because they bound different things:
  extractors STARTED (the limit) and uploads TAKEN (ten times it). Counting every upload
  against the first meant that at a steady rate above the limit nothing was started again
  until the uploads stopped. The slot for the second is taken BEFORE the body is read and
  given back if the request fails — counting after that await let any number of concurrent
  uploads through together. The first version refused at the limit, and a refused upload is
  a session lost: the container hook does not retry, and every container of one operator is one
  owner. A request that fails validation takes no slot; `0` switches the limit off. Uploaded
  transcripts and queue entries are written 0600 in 0700 directories (a mode applies on creation
  only, so existing wider ones are chmodded), the logger chmods `jarilo.log` to 0600 once per
  process, and the intuition baseline cache is keyed by owner
- A published copy follows its source. `followPublished(ids, 'external' | 'withdraw')` in team.ts
  is called by `attributeToolWrites` (a save demoted after an outside read marks its team copy
  external too — the copy may have been published in the same session, before the pipeline
  looked) and by `purgeSession` (the copy is withdrawn; the result and the log line carry
  `withdrawn`). It follows only a copy that is really the caller's: the source's `sharedAs` names
  it AND the copy's `publishedFrom` is that source AND its `publishedBy` is the caller. A
  `sharedAs` field alone reaches nothing — it is a payload field, and a tool can write those.
  Team copies carry `sessionId: 'published'`, never the publisher's session id. `memory_link`
  requires both ids to be the caller's own (`db.ownedIds`): the link graph is one Redis
  namespace and retrieval follows links
- The extraction call is sealed. `--disallowed-tools '*'` leaves the model no tool;
  `--strict-mcp-config --mcp-config '{"mcpServers":{}}'` starts no MCP server (without it Claude
  Code still connected every server the operator had registered — ten measured, 3.6 s a call
  against 2.2 s); and `JARILO_GATEWAY_TOKEN` is deleted from the child's environment.
  `npm run user -- add` refuses an id that already owns memories (`db.listOwners()`; a removed
  user's memories stay under their id) unless `--inherit`, and refuses when the store cannot be
  asked. `assertNewUser()` runs first, so an id that could never be added gets its own reason
- Dropping a payload index while writes wait for a background flush can make Qdrant 1.17.0 refuse
  the NEXT snapshot: HTTP 500, "last background flush failed: Failed to flush payload_index".
  Measured on a scratch collection: 1 in 14 after a drop, 0 in 30 after index creation only, and
  gone a quarter of a second later. The store never drops an index. The suite's index test does,
  to stand in for an old collection, so it runs after every test that takes a snapshot — keep it
  there. It killed one whole suite run with no Results line before it was understood
- The version is written ONCE, in package.json (0.6.0 since store passwords, the gateway container,
  several users in one container and unattended sessions, so that a container whose hooks are 0.5.0
  copies shows up in the doctor's `client hooks`; 0.5.0 was owners, origins and team mode; the
  docs name the earlier ones). The MCP server reads it from there — the file sits
  two directories above `server-core` in `src/` and `dist/` alike — and a test asserts the two
  agree. Bump with `npm version <x> --no-git-tag-version`
- Private projects (`src/scope.ts`). The operator declares them — `JARILO_PRIVATE_PROJECTS`, or
  `privateProjects` in config.json, read on EVERY call so an edit holds from the next session; a
  declaration that cannot be read is an error, never "nothing is private". **No real project
  name goes in this repo**: code, tests and docs use `example-private` and the like. A record is
  private by its `project:<name>` tag, also when it carries another project's tag as well; an
  episode by its `project` FIELD (a tag would make episodes match project-scoped searches).
  `hiddenFrom(sessionProject, record)` is the one predicate; `null` is a session with no project.
  Each rule exists ONCE in scope.ts and its callers fail closed: `visibilityConditions` (inside a
  query), `shownTo` (records loaded to be shown), `storedVisibleTo` (duplicate checks),
  `writtenTags` (every write), `sameDomain` (every change)
- What is SHOWN asks, and so does what changes; what only maintains the store never does.
  `SearchFilters.visibleTo` puts the rule INSIDE the query (`searchByEmbedding`, `searchEpisodes`)
  so hidden records do not use up the top-K; `getPinnedMemories` and `getRecentEpisodes` filter
  BEFORE they take their top few; what arrives through links is fetched by id, and `retrieval.ts`
  filters it where it loads it. The read tools pass the session's own project
  (`sessionProjectOf`), never one named in the call. Promotion, pruning, purge, backup and export leave `visibleTo` undefined and
  see everything; arbitration compares a session's facts with what that session may CHANGE, the
  pipeline's duplicate check with what it may be shown
- Episodes are returned by the ordinary memory search too. The first version of the filter keyed
  on tags only, and a private project's session narrative arrived in another project as a
  "relevant memory" — the dry run caught it. So the query excludes by the `project` field as well,
  and `Memory.project` exists so that an episode that reached a memory path can be recognised.
  `retrieval.ts` builds linked memories by hand: the field is set there too
- The project is written by CODE, because a missing tag is a leak. `stampProject` in extract.ts
  adds the session's project to every fact the pipeline stores (a fact filed under another
  project stays there, unless the session's own project is private — then it carries both);
  `writtenTags` does the same for tool writes made in a private project's session;
  an arbitration UPDATE onto a private record keeps that record's private tag whichever session
  wrote it; `storeEpisode` records `project`. Existing episodes were given theirs from the
  pipeline log, where it could be read. No session but a private project's own writes that
  project's tag (`writtenTags`: tool writes, goal creation and updates, the pipeline, the
  consolidation replacement and `createPattern`). A replacement or goal update drops a private tag
  spelled in another letter case
- Patterns are records like any other: one made in a private project's session belongs to it and
  fires, lists and counts there only. `memory_pattern update` follows `sameDomain`, so a private
  project's session cannot rewrite a pattern outside its own; mute and unmute work on any it is
  shown. An update drops the release, as a goal's does. Open: pattern names are one namespace (a
  refused `create` confirms a private name)
- Two things cross on purpose. A private project's stalled goal is replaced, at gather time, by
  `concealGoal()`: the same dates and no id, the text "A goal in a private project", the label
  `private` — so every renderer downstream has nothing to leak. And one record can be RELEASED: the tag
  `scope:everywhere`, set only by `npm run scope -- release <id>` (`src/ops/scope.ts`).
  `storeMemory` strips `scope:*` from every write and the pipeline lists the family as
  reserved, so no save, extraction or inherited tag can release anything; an update to a released
  record is private again. `shareMemory` refuses an unreleased private record. The doctor's
  `private projects` check prints a count, never the names
- What may be shown follows the SESSION's project — its directory, or on a gateway the
  `X-Jarilo-Project` header, else the directory the caller sends (`sessionProjectOf`, and
  `sessionProject` in `gatherContext` / `BundleOptions`) — never
  a name in a call. `memory_load`'s `project` still chooses what the context is built around.
  Before, any session could ask for a private project's whole context by name
- Hiding the text is not enough, because an id is a handle on the record. The line that stands for
  a concealed goal carries none, and `memory_save`'s duplicate search is scoped
  (`findNearDuplicate(..., { visibleTo })`), since its notice quotes the match
- CHANGING is narrower than showing, by one rule (`sameDomain()` in `src/scope.ts`): update,
  replace or retire through `supersedes`, merge, goal fold, progress, link. A session in no
  private project changes only records of no private project, so a released record is read-only
  there, and `memory_share` refuses it too, since publishing writes `sharedAs` on the source; a
  private project's session changes only its own project's records that it may be shown. A goal the
  session cannot change is listed `(read-only here)`: no id, no staleness marker, no prompt,
  because an id and a nag invite a call `memory_goal` would refuse. So a goal restated in another
  project becomes a new goal there, and `example-private`'s session cannot record progress on a goal of `example-open`.
  Every id-addressed write in the tools asks `writableHere` in server-core.ts, which THROWS when
  the store cannot be asked; what it leaves out is one count, and `memory_link` / `memory_goal`
  answer `No memory with that id in this project.` — a reason would confirm the id exists.
  `memory_unshare` asks it of the source for EVERY session, admin or not (every stdio session is
  an admin); `npm run team -- withdraw` is not a session and works from anywhere.
  Searches that pick a merge target carry the rule in the query (`SearchFilters.domainOf`,
  `domainConditions()`): asked of the best hit afterwards, a nearer record outside hid the right
  one behind it. The goals offered to the extraction prompt, also the allowlist for `goalUpdates`,
  are filtered by it too: a private project's goal used to be listed, text and all, in another
  project's prompt. `memory_save` / `memory_consolidate` refuse a goal in `supersedes`, and
  `updateGoal` changes only a goal still believed. The duplicate check asks what may be SHOWN,
  since dropping a new fact changes nothing stored; a session's memory that reads like an external
  record outside its domain is stored external beside it. The near-duplicate notice offers
  `supersedes` only inside the domain. Before, `memory_consolidate` and `memory_link` took any of
  the caller's ids, and a save from elsewhere could retire a released record
- A directory inside a private project is that project (`privateProjectAt()`), compared without
  regard to case, under the declared name: in `projectNameFromPath` (the stdio server and the
  inject hook's local mode) and in `processSession`, which re-derives the project from the queue
  entry's `cwd` — and from every transcript line's: a session with any line written inside a
  private project's directory is that project's (`capturedProject`). A session one level down, or in a checkout differing only in case, was another,
  public project, and what it wrote was shown everywhere. The match is by name against every
  directory in the path, and inside two private projects the innermost decides. On a gateway a
  project header is taken as it says (letter case aside); a directory the caller sends goes through
  `projectNameFromPath` like a local one. A private name in another letter case is rewritten to the
  declared spelling in tool arguments, model-supplied `project:` tags and the header
  (`declaredProjectName`); records stored under another spelling stay public, and
  `npm run scope -- list` counts them
- A goal updated in place loses its release (`updateGoal` drops `scope:*`): text rewritten after
  the operator released the record is not what they released
- A memory QUOTED anywhere is one line, with its mark. `quoteOf(m, max)` in types/memory.ts is
  for a memory's text inside a line ABOUT it — `memory_reflect` (contradictions, orphans,
  consolidation topics), the near-duplicate notice of `memory_save` (which offers to REPLACE the
  memory, so it must show whether it is a marked one) — and the operator listings of
  `npm run team` and `npm run purge` print `oneLine()`. `oneLine` collapses control characters
  too (`\p{Cc}`: NEL, escape) and drops the bidirectional overrides; `\s` alone missed them. The
  COMPACT view's lines go through `shownContent` — its `clip()` only collapsed newlines, so a
  bare carriage return or a line separator survived in the one rendering that is actually
  injected. `memory_timeline` flattens the date reference (a free string), and fading topics and
  stale clusters read `shownTags`. A `goal:active` memory whose origin is `external` is listed
  WITH its mark in both renderings, skipped by the stale-goal prompts ("You set a goal…"), and
  not offered to the extraction call — its text was written after an outside read. Hiding it
  was tried and reverted the same night: `memory_goal` folds a new goal into the hidden record
  and reports success, so there was no way back. It carries no staleness marker, is left out of
  other projects' sessions (`otherGoals`), and `memory_goal` — by id, or by folding a restated
  goal into it — REMOVES its `origin` key (`claimGoal` in server-core.ts). Removed, not set to
  `tool`: the session that saved it may be attributed again, and attribution touches only `tool`.
  It does the same for a record that is STILL `tool`: claimed before its session is captured, it
  would otherwise be demoted afterwards and the claim undone
- Ownership, the second pass. `storeMemory` writes `superseded_by` links only for the ids
  `db.ownedIds` returns, each once, and both tools cap `supersedes` at 100: a link used to be
  written for every id NAMED, which was the hole `memory_link` had just had closed. `ownerClause`
  in db.ts never counts a record with no owner as a reserved owner's (`@team`), strict or not —
  the operator's team command runs non-strict. `attributeToolWrites` calls `followPublished`
  BEFORE it demotes the source, so a failure between the two is retried instead of leaving the
  copy unmarked for good. `npm run user -- add` also refuses an id that still has publications
  (`publishedBy`), and an id that begins with `-`
- A trivial slice still has its tool writes attributed. Attribution needs no model call, and
  skipping it with the rest left a memory saved after a web read, in a one-exchange session,
  `tool` — trusted — for good. What remains, and is not closed: a `memory_save` made after an
  outside read is `tool` until its OWN session is captured, and in that window another
  session's arbitration can merge it into a trusted memory; the later demotion then finds only
  the superseded record. See the README, "Known limits, and what was decided against"
- The gateway serves HTTPS itself given `JARILO_GATEWAY_TLS_CERT` and `_KEY`
  (`src/mcp/gateway-listen.ts`, apart from http-server.ts because that one starts a server on
  import). One without the other, or a file Node rejects, ends the start before the port is bound;
  the message names the variable and the error code, never the path, since a key pasted where its
  path belongs would be printed. A bind address is `loopback`, `bridge` (an interface named
  `docker*`, or `br-` and twelve hex digits) or `network`; only `network` without TLS warns, and it still starts.
  Clients with a private certificate need `NODE_EXTRA_CA_CERTS`: tested for the inject hook only,
  not the capture hook or Claude Code's MCP connection
- Export and import (`src/ops/export.ts`): `memories.jsonl`, `links.jsonl`, manifest last, no
  vectors, every owner and private projects included. Import reproduces — no dedup, strip, cap or
  prune — and never overwrites: `db.existingIds` asks across owners, an id in a non-canonical form
  is refused because it would pass that check and then overwrite, and an unknown flag is refused
  because a misspelled `--dry-run` would import for real. Only links are exported from Redis; the
  rest is cache, derived indexes, or recorded in the manifest
- `npm run eval` (`src/ops/eval.ts`) never writes to the store: it calls `multiHopRetrieve`, not
  `gatherContext`, which touches what it shows, and it imports everything that logs only after
  raising a `debug` log level to `info`. The labelled set is personal and lives outside the repo.
  It showed that the cross-project fill is unscoped and re-returns the project's own records
  (dropped as duplicates), so it can add fewer than the free places: 0 lost in 12 cases, 3 in an
  earlier one. Injection was left as it is
- A released record is ANONYMOUS outside its project (`shownTo()` in `src/scope.ts`): the
  project's tag reads `project:private`, `scope:*` tags are gone, an episode's `project` reads
  `private`. Releasing a record was a decision about its text, not about naming the project. It is
  done in one place, where records are LOADED for a session, so no renderer has to remember it,
  and what comes out is never written back. It is not applied to `findNearDuplicate`:
  consolidation copies the matched record's tags into a new memory. The team copy of a released
  record is stored the same way, or the project's tag without the release would hide it
- State facts (`Memory.state`). A fact such as "awaiting review" is true for days and was
  retrieved for months (21 of 354 active facts). The session's own extraction call proposes it
  (`"state": true`, the boolean only) and code decides. **The model over-marks**: of 78 stored facts
  it had picked, 16 were nothing but a status (2026-12-12), which is why `STATE_DEFINITION` says a
  fact is state only when a status is ALL it says (in doubt, not), why the prompt asks a mixed
  moment to be written as two facts, and why `STATE_MAX_LENGTH` (250, in prompts.ts) guards the
  candidate, an UPDATE's merged text and reconcile's picks. 5 of the 16 and none of the others were
  at or under it. After the tightening, on five transcripts: 5 marked, 3 past the guard, 2 of them
  status only. `storeMemory` never marks an external memory, a goal or a pattern, and stores a
  state fact at MID whatever tier the model gave — a label wrong one time in three must not delete
  on a two-week clock. Unused, it fades in about 90 / 115 / 145 days at importance 0.3 / 0.5 / 0.9.
  Neither promotion path takes it, a gather does not touch it, and past accesses do not reinforce
  it (from two accesses that term alone is above the prune line). A rejected one keeps the model's
  tier. Arbitration labels `[state]` (ahead of `id:`, so it cannot be copied into a `targetId`) and
  says the rule only when a label is there. A state candidate may UPDATE or DELETE only a state
  record; a lasting one may do either to a state record, and what an UPDATE stores is of the
  candidate's kind. Shown as `(as of YYYY-MM-DD) ` (`stateMark`) after the origin marks.
  `retrieval.ts` sets the field on linked records. `memory_share` refuses one: nothing prunes the
  team space
- The two kinds and duplicates, among records that are NOT external: a state fact and a lasting one
  are never duplicates of each other (consolidation and `memory_save`'s notice), and a state fact
  that reads like a stored state record (>= 0.87) supersedes it, whatever the wording, keeping its
  tags and higher importance but not its excerpt. Arbitration's NOOP for a state candidate with
  such a neighbour counts as ADD for the same reason. The EXTERNAL check comes first: a session
  fact of either kind that reads like an external record replaces it and is stored external, so not
  state, and the lookup asks for external records only, or a nearer trusted record would hide the
  page's. An external fact is still compared with everything
- `npm run reconcile` (`src/ops/reconcile.ts`) finds facts stored before the flag existed: the
  configured owner's active plain facts older than 7 days, 30 to a model call, with the same
  definition. A run changes nothing: it writes ids and tiers to `$JARILO_HOME/reconcile/<stamp>.json`,
  leaving out picks over 250 characters and any batch of 10 or more in which more than half were
  picked (one record's text can talk the model into naming every number). `--apply <file>` calls no
  model, so what is applied is what was reviewed: `state`, the SHORT tier (an operator's deliberate
  act) and `lastAccessed` = now, by id, noted in the file before the store is changed; nothing is
  deleted there. `--undo <file>` puts tier and `lastAccessed` back on records that are still the
  owner's plain state facts. A private project's records go to the model only when `--project`
  names it. An unknown argument is refused, since a misspelled `--older-than` would widen the list.
  The output is to be READ before `--apply`: 1 of 5 picks in one preview was nothing but a status
- Goals stated in conversation. "My goal this month is…" became a `goal`-tagged fact that Active
  Goals never showed. The session's own extraction call now proposes `newGoals` (description and
  quote; the outside pass is never read), and `statedGoals` in extract.ts decides: the quote, at
  least 12 characters, spacing and case aside, must occur in one message the USER typed in this
  slice — not pasted, not external, not text riding on a tool result (`untyped` in
  transcript.ts). Description at most 500 characters and naming no signalled pattern; two per run.
  Each goes through `createOrUpdateGoal`, so a restatement folds into the goal of the session's
  domain, before `goalUpdates` is applied, so a close wins. `claimGoal` is not called: a goal
  marked external that one folds into keeps its mark
- The session directory (gateway). A laptop has many projects and one registration, so its tool
  calls were filed under `unknown`. The caller sends `?cwd=${PWD}&end` in the registered URL or
  `X-Jarilo-Cwd` (header wins; `sanitizeCwd`: absolute, ≤ 1024, no control character, no `${`;
  anything else is ignored, and it is never logged or echoed), and `projectFromCwd` names the
  project as the host would. Measured on Claude Code 2.1.346: it does not connect at all with a
  header value above U+00FF, and it leaves `&`, `+`, `#`, `%` unencoded in a URL — so
  `cwdFromTarget` reads the raw query, not `URLSearchParams`. A `#` cuts the URL, so a `cwd` is
  taken only from a query ENDING in `&end`: without the marker it is ignored rather than read as
  a parent directory. The client hooks send the header only when the registration names no
  project, strip `cwd` and `end` from the registered URL, and make up no name from the base name.
  A directory name that is no project name is made into one (`projectNameFromBase`), a made name
  matching a private project is `unknown`, and `/ingest` queues `unknown` rather than refuse an
  upload the hook would not send again
- Gateway bounds. Uploads being received: 4 per owner, 16 in all (429); `/mcp` requests in
  flight: 16 and 64 (503), both with `Retry-After: 2` and both before the body is read. Refusals
  are logged 10 a minute per kind (unauthenticated, authenticated, authentication could not run).
  A tool error goes out as its first 2,000 characters with absolute paths as `<path>`, or as a
  fixed sentence while the configuration cannot be read; caller text in a log line is cut to 300
  (`LOG_CONTENT_LIMIT` too). The patterns snapshot goes out without exemplar vectors. The gateway
  refuses to start on an unreadable owner or private-project declaration, reads the owner once, and
  sets `JARILO_GATEWAY=1` on itself. The client hooks never follow a redirect; the inject hook
  reads at most 2 MB and keeps at most 200 patterns, and both hooks retry a 429 or 503 whose
  `Retry-After` is 3 s or less. Open: path redaction stops at a space; the in-flight limits are per
  owner and every container of one operator is one; a response never read holds its slot until the
  socket closes
- Hook versions: the hooks send `X-Jarilo-Hook-Version` (the checkout's `package.json`, or the
  `.jarilo-version` the container installer writes), and the gateway keeps `clients.json` (0600;
  500 entries, 50 per owner, written at most once in 5 s and at a clean exit) for the doctor's
  `client hooks` check
- What the pipeline says and can undo. The run line carries `arb_outside` / `arb_stored`
  (ok|failed|none) and `converted=`, because a failed call and a conversion to external left no
  trace. `invalidate()` records `invalidatedBy` and `invalidatedConfidence`, so a purge undoes a
  DELETE. `storeAvailable()` asks Qdrant, Redis and Ollama before any run, so stopped containers
  no longer spend every entry's attempts; attempts are counted when a run STARTS, so a run that
  kills its process counts. An uploaded transcript a queue or `failed/` entry names is not pruned,
  and a state file is kept while its session is queued or set aside. Promotion and pruning after
  consolidation cannot fail a run.
  `memory_consolidate` answers `Stored:` lines and `Episode:`, and files under the session's
  project as `memory_save` does; the pipeline gives that episode the real session id and retires
  it if the call followed an outside read. The "already stored?" call leaves out memories this run retires, and the
  calibration log holds each pair once per consolidation
- Store credentials (0.6.0; `src/store-credentials.ts`, `src/ops/stores-secure.ts`). **A loopback port is
  not a boundary on Docker Desktop**: every container reaches the host's 127.0.0.1 through
  `host.docker.internal`, past the gateway's token and every owner filter. Measured with Docker on
  WSL2, 2026-12-15: Qdrant and Ollama 200 and Redis PONG from a container, while `172.17.0.1` — the one
  address the old README told you to probe — was refused, so that check proved nothing and the old
  "trust boundary is the token and the port lockdown" was wrong where it was written. So Qdrant and
  Redis take passwords, and ONE module says what they are: `JARILO_QDRANT_API_KEY` and
  `JARILO_REDIS_PASSWORD` (prefixed: a bare `QDRANT_API_KEY` or `REDIS_PASSWORD` is another project's,
  and Compose prefers the shell over `.env`; the bare names are never read, a test sets them), the
  environment (empty = unset) first, then `$JARILO_HOME/stores.json`, which must be 0600 or is refused;
  a password in `REDIS_URL` wins. A test lists every file of `src/` that contacts a store and fails for
  one that does not use the module; a file that only names the URL is no contact. `SECRET_PATTERN`
  (letters, digits and `. _ ~ + / = @ : -`, 512 at most) holds for generated and written values
  alike, and a hand-written `.env` value outside it is refused BY NAME before anything is written. `.env`
  is edited by line, so every other line (`COMPOSE_FILE`, CRLF, a missing final newline) stays byte for
  byte. The path option is `--dotenv`: Node intercepts `--env-file` itself and exits 9 for a missing file
- Store credentials, continued. Compose: an EMPTY `QDRANT__SERVICE__API_KEY` is a key (every request
  answered 401, measured), so a wrapper exports it only when there is a value and then runs the image's
  own entrypoint; Redis reads `requirepass` from a file written inside the container, never from an
  argument (`docker ps` would show it), under `set -e` so a failed write ends the container instead of
  starting Redis without a password, and `rm -f` first, because a plain restart finds the old file
  owned by `redis`. A Redis refusal reaches `connect()` as only "Connection is closed"; the NOAUTH or
  WRONGPASS is in an `error` event, which `probeRedis()` collects (`ok | refused | down`) for the
  extractor's availability check, the doctor and the rotation. A refused store is `StoreAuthError`
  (and an unusable `stores.json` `StoreCredentialsError`, same name, same marker category
  `store credentials`), one text everywhere (`STORE_CURES`): `docker compose up -d` if the secrets were
  just changed, restart the process if it is older, `npm run stores:secure` if `stores.json` is gone.
  The extractor logs `reason=store-credentials` and spends no attempt; the hook's marker is the generic
  failure path, so an omitting session's carries no `memory_load` advice. `--rotate` refuses, changing
  nothing, unless both stores answer to the CURRENT secrets and the newest verified backup is under an
  hour old (`--no-backup-check` skips only that), because from the write until `docker compose up -d`
  every new process is refused. The doctor's `store access` asks WITHOUT credentials: both refusing is
  ok; one that answers is a WARN, a FAIL with users on record or with a held secret for it (so it FAILS
  between `stores:secure` and the recreate, deliberately: it is the lost-`.env` case). The model call
  gets neither value and no `REDIS_URL` with a password. Not run: plain Linux
- The gateway as a container (0.6.0; `Dockerfile`, `docker-compose.gateway.yml`, `gateway.env.example`).
  A second compose file used like the GPU one, not a profile and not the newer optional `env_file`
  form, so that `docker compose up -d` with the base file keeps working on a Compose older than
  v5.5.1, the only one tested. Three places of settings, each read by something else: `.env` and the
  shell (Compose, for `${…}`: the store passwords, every `*_PUBLISH_PORT` and `JARILO_GATEWAY_PORT`,
  which the `ports:` mapping needs) and `gateway.env` (the container's environment). `docker compose
  config` PRINTS both. The gateway publishes on 127.0.0.1 only and joins `default` (the stores) and
  `clients` (nothing else: a client container joins `<project>_clients`; putting it on `default` would
  hand it the stores). Image: `node:24-bookworm-slim` by tag, the CLI at `CLAUDE_CODE_VERSION`
  (2.1.346) with auto-update off, user `node`, `JARILO_CONTAINER=1`, `/data` and `/data/backups` as
  two volumes. `JARILO_GATEWAY_PLAIN_HTTP=behind-proxy` (set by the compose file) turns the
  plain-HTTP-on-a-network-address warning into one info line. `GET /healthz` answers `ok` with no token
  and logs nothing; `src/ops/healthcheck.ts` follows port and scheme and is the one place in the
  repository that skips certificate verification, for that one request. The gateway starts
  `extract.js --sweep` when listening and every `JARILO_GATEWAY_SWEEP_MS` (30 min; 0 = never; held to
  60 s–24 h; never two at once; `JARILO_GATEWAY_SWEEP_FLOOR_MS` lowers the floor for the suite only).
  `npm run doctor` there is `--gateway` (see the doctor bullet)
- The gateway in the image shares what it is pointed at but not the configuration of the install
  that filled it, so `guardPrivateProjects` (gateway-listen.ts) refuses to start, before anything
  else runs, on a store that holds records when no declaration exists (`JARILO_PRIVATE_PROJECTS`,
  empty allowed, or `privateProjects` in `config.json`), and on an EMPTY store writes `[]` marked
  `privateProjectsAssumed` with the store's label (URL without credentials, and collection): the
  assumption does not carry to another store. The order of a migration follows from it: declare
  BEFORE the first start, import before it too. A store that REFUSES the gateway's credentials stops
  the same check with its own message (host cure, both `-f` files), never the declaration advice.
  `npm run export` writes the source's declared private projects into the manifest; `npm run import`
  refuses before writing (a dry run too) when the manifest names one the importing process does not
  declare, `--allow-undeclared` imports anyway. Before this an import into a target that did not
  declare them left a private project's records visible to every session, without a word
- Files are named by a key, not by the session id alone (0.6.0; `fileKey` in gateway-ingest.ts). The key
  is the session id for the configured owner and for an entry with no owner (the host's own hook), so
  nothing on a single-user install is renamed; for any other owner it is `o_` + 48 hex digits of
  sha256(`owner\0sessionId`). Upload, queue entry, claim, takeover files, `failed/`, `--requeue` and
  the prunes follow the entry's FILE NAME and needed no change; the state file is named by `keyOf(entry)`;
  log lines, memories, episodes, purge by session and attribution use the entry's real `sessionId`.
  `sanitizeSessionId` already refuses `_`, so an upload cannot name a key (400, a test pins it). The
  mistake: one namespace for all owners, kept apart only because ids are hard to guess — a second
  user sending the same id replaced the first user's upload and moved their `lastProcessedLine`.
  Old names: an entry that names another owner under a bare session id reads its old state file
  (`legacyName`); one queued under a key reads a bare-id state file only when `ingest/<session>.jsonl`
  is a prefix of its transcript (`adoptedState`: the same conversation, so the same person), else
  nothing says whose it is and it is taken to be the configured owner's. `npm run purge -- --owner
  <id> --all --delete` removes the state file of key-named queued sessions; a finished session's stays
  to the 30-day prune. `extract.js --session` takes a key or a session id
- Container users and the session directory (0.6.0; `install-sandbox-capture.sh`,
  `src/session-files.ts`, `sessionDirectory()` in the inject hook). The container installer used `docker
  cp` and a root exec: a symlink the user left at `~/.claude/hooks/jarilo-capture.mjs` would have had
  root create or hand over any file in the container. Now EVERY call is `docker exec -u <user>` (the
  fourth argument, `JARILO_CONTAINER_USER`, else `node`): home asked from the container (the
  environment's `HOME` only if `[ -d ] && [ -O ]`, else passwd, else refuse naming both),
  `CLAUDE_CONFIG_DIR` the same, each file written to a temporary name beside the target and `mv`ed
  over it (a symlink is replaced, never followed), a hook path that is a directory refused, nothing
  changed on any refusal. `src/tests/fake-docker.ts` exits 99 and logs a `violation` for any call without
  `-u`, `-u root` or `docker cp`. The session's files moved from the shared sticky top of the temp
  directory (another user could create one first, and the owner could neither remove nor trust it) to
  `<tmp>/jarilo-<uid>/`, 0700, used only if `lstat` says a real directory owned by this uid with no
  group or other access; otherwise nothing is read or written, the session is not claimed and EVERY
  prompt gets the marker `session files`; a directory that cannot be made at all is `session directory`
  with the error code, because the cure differs. `unavailableMarker` and `fail` take ONE options object
  (`{ directory, code, noFallback }`), never further positional arguments: three changes added one each.
  `--release` and the residue pass remove this uid's leftovers at the old place and never another uid's,
  as root too. Not covered: root in the container reads everything; two real uids in one container were
  tried by hand only, because the suite mocks `process.getuid`
- External memories in sessions without permission prompts (0.6.0; `src/external-unattended.ts`).
  `JARILO_EXTERNAL_UNATTENDED=omit` (or `externalUnattended` in `config.json`; unset or empty is off, any
  other value counts as `omit` with one stderr line, an unreadable `config.json` too; the variable, even
  empty, beats the file) leaves every `origin: 'external'` memory out of a session whose
  `permission_mode` is neither attended (`default manual plan acceptEdits dontAsk`) — so
  `bypassPermissions`, `auto` and any unknown mode. It is applied inside the queries
  (`SearchFilters.omitExternal`, `ShownTo.omitExternal`, linked records, intuition) and not by hiding
  after the fact; both renderings carry one line with a count. The hook carries its OWN copy of the rule
  (a container has no checkout); a test runs a table of modes and settings through both. The hook sends
  `permissionMode` and, when its own setting decided, `omitExternal: true`; the gateway applies its own
  setting too, and a gateway whose setting is `omit` also omits for a bundle request naming no mode. The
  mistake that shaped it: the first confirmation was the readable line in the text, which stored text
  can imitate, so a forged memory made an old gateway look as if it had omitted. A gateway that omitted
  now answers a FOURTH content part, exactly `{"externalOmitted":true}` (the local build a bundle field),
  and a hook that asked and did not get it injects only `gateway too old` / `build error`. In a session
  the HOOK decided to omit, every failure marker and both "context file could not be written" texts say
  not to call `memory_load` instead of offering it, because its ordinary answer holds what was to be
  spared; a hook cannot know a gateway-only setting, so there the old text stands. Not covered: the
  tools (`memory_search`, `memory_timeline`, a full-format `memory_load`), episodes (no origin), what
  was injected before a mode switch. The mode is in the `UserPromptSubmit` payload only; measured on
  2.1.346 for `default` and `bypassPermissions` end to end, for `auto` by hand

## Testing
```bash
npm run test:pipeline  # 2567 tests — slicing, arbitration, goals, hooks, inject regression, touch discipline, pattern tripwires, installers, backups, gateway, doctor, origins, purge, store passwords, files per owner, unattended sessions, container users
npm run test:scaling   # 19 tests — limits, quality, partitions, links
npm run test:stress    # 20 tests — ramp to 5.6K, quality trend, performance
npm run test:e2e       # 19 checks — real Claude Code sessions, this checkout's hooks, a scratch store (opt-in)
npm run test:image     # 52 checks — builds the gateway image, runs a second stack of it (opt-in; Docker and network)
npm run test:secure-stores  # 39 checks — the stores' passwords against real containers (opt-in; Docker); `-- --pipeline` also runs the pipeline suite against that stack
```

The two Docker suites each start a compose project of their own (`jarilo-image-test`,
`jarilo-secure-test`), run EVERY compose call through one function that names it, remove nothing
except by that name, and compare the containers of the live project `jarilo` before and after. Last
run on Docker Compose v5.5.1 and Docker on WSL2: 52 and 39 passed. Plain Linux, a TLS
proxy and a Compose older than v5.5.1 were not tested. A real one-year `CLAUDE_CODE_OAUTH_TOKEN` was, by hand on
2026-12-15 (the trial stack: extraction, storage and a search worked, 27 s from upload to the run line); the suites
still use a made-up one.
The suites read the stores' passwords through `src/tests/suite-credentials.ts`: environment, else
the `.env` of the checkout, else the main checkout's (a worktree has none), and set nothing when no
store has a password.

`test:e2e` is hermetic: `--setting-sources project` (the user's hooks are not loaded), its own
hooks and store through `--settings`, `--strict-mcp-config` with no servers, `--disallowed-tools '*'`
(a model that reaches for a tool answers in several messages, and one check depends on an exchange
being two), and every `JARILO_*` variable of the caller dropped. It costs a handful of small-model
calls. Run it before a release and after touching a hook, the extractor or the injection path.

`test:pipeline` and `test:scaling` use their own collections and are safe to run any time.
`test:pipeline` also points `JARILO_LOG` and `JARILO_HOME` into its fixture directory and asserts
the real `~/.jarilo/pipeline.log` and `jarilo.log` received nothing from the run. Both suites tag
  every line they log with a tag of the run and fail if the real logs hold it; a test that spawns
  puts `kit.childEnv()`, `kit.hookEnv()` or `kit.gatewayEnv()` after `...process.env`. There is no
  CI: the suites need the three services and are run by hand.

`pipeline.test.ts` holds the environment set-up, the helpers, the kit, the part loader and the four
order-bound tests (doctor, backup, payload indexes, embed version). Parts `01-` to `15-` are the
former built-in tests; `14-client-purge-reads` needs `11-origins` run with it.

New tests go in `src/tests/parts/<name>.test.ts`: the default export takes the suite's kit
(`TestKit`, a type-only import from `pipeline.test.ts`), parts run in file-name order, and one that
throws is one failed assertion. `JARILO_TEST_ONLY=a,b` runs those parts alone. The suite was one
file on one collection, where one test's setup could break the next. `JARILO_TEST_SUFFIX` gives the
pipeline and scaling suites their own collection and Redis prefix, so two runs do not collide;
`testBackup()` had asserted that no restore-drill collection existed on the whole server.
**Do not run `test:stress` casually** — it writes 5.6K debris vectors. Scaling work is done and
deprioritized (README, "Known limits, and what was decided against"); the cap is not the bottleneck.

## Capture pipeline (how memories actually get written)

Memory formation does not depend on the in-session agent choosing to call `memory_save`. That was
tried and it failed: six months produced 121 memories, with zero fact saves in July and August.

```
SessionEnd / PreCompact hook
  → writes ~/.jarilo/queue/<session_id>.json, spawns dist/pipeline/extract.js detached, exits 0
  → check that Qdrant, Redis and Ollama answer (if not: nothing runs, no attempt is counted)
  → slice transcript (drop tool output, thinking, plumbing; keep prose + tool names; mark outside content)
  → extract candidate facts            (headless Claude, JARILO_EXTRACT_MODEL)
  → extract from outside content       (a second call, only when the slice has any; stored as external)
  → arbitrate against stored neighbours (one batched call per kind of candidate — the session's
    own, then the outside ones): ADD / UPDATE / DELETE / NOOP
  → create the goals the user stated (quote required), apply goalUpdates
  → consolidateSession: store facts + episode, auto-link, promote, prune
  → append a summary line to ~/.jarilo/pipeline.log
```

Guarantees that matter:
- A queue entry is deleted only after a successful run. Anything else leaves it for `--sweep`,
  which every invocation runs first — so a crashed or killed run self-heals. One extractor holds
  an entry at a time, and five runs that did not finish set it aside in `queue/failed/`; runs that
  failed in a model call are counted apart, up to 48.
- With the store or the embedding endpoint down nothing is processed and no attempt is spent.
- A `targetId` that was not in the candidate's own neighbour list is refused and downgraded to ADD.
  A hallucinated id must never reach a write.
- A candidate with no verdict defaults to ADD. A redundant memory is recoverable; a dropped one is not.
- `~/.jarilo/state/<key>.json` (the key is the session id on a single-user install) records `lastProcessedLine`, so PreCompact mid-session
  followed by SessionEnd does not re-extract the same turns.

Manual run: `node dist/pipeline/extract.js --session <id>`, `--sweep` or `--requeue`; any other
argument is a usage error.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `QDRANT_URL` | `http://localhost:6333` | Qdrant endpoint |
| `QDRANT_COLLECTION` | `jarilo_memories` | Collection name (the gateway shares it; set it to opt into isolation) |
| `REDIS_URL` | `redis://localhost:6379` | Redis endpoint |
| `REDIS_PREFIX` | `jarilo` | Redis key namespace (the gateway shares it; set it to opt into isolation) |
| `OLLAMA_URL` | `http://localhost:11435` | Embedding endpoint |
| `EMBED_MODEL` | `nomic-embed-text` | Embedding model |
| `JARILO_LOG` / `JARILO_LOG_LEVEL` / `JARILO_LOG_SOURCE` | `~/.jarilo/jarilo.log` / `info` / `mcp` | Logging |
| `JARILO_HOME` | `~/.jarilo` | Queue, state and pipeline log location |
| `JARILO_EXTRACT_MODEL` | `claude-haiku-4-5-20251001` | Model for extraction, arbitration and `npm run reconcile` |
| `JARILO_EXTRACT_CMD` | *(unset)* | Override the whole headless command (documented, claude-CLI path only) |
| `JARILO_QDRANT_API_KEY` / `JARILO_REDIS_PASSWORD` | *(unset)* | The stores' passwords; environment (empty = unset), then `$JARILO_HOME/stores.json` (0600). Written by `npm run stores:secure`; the bare `QDRANT_API_KEY` / `REDIS_PASSWORD` are never read. The gateway container gets them from `.env` through `docker-compose.gateway.yml` |
| `JARILO_QDRANT_PUBLISH_PORT` / `JARILO_QDRANT_GRPC_PUBLISH_PORT` / `JARILO_REDIS_PUBLISH_PORT` / `JARILO_OLLAMA_PUBLISH_PORT` / `JARILO_GATEWAY_PUBLISH_PORT` | `6333` / `6334` / `6379` / `11435` / `8801` | Host side of a published port (always 127.0.0.1). Read by COMPOSE from the shell or `.env`, not by any code and not from `gateway.env`; a second stack sets them per command, never exported or in `.env` (the first install reads both), together with `-p` |
| `JARILO_EXTERNAL_UNATTENDED` | *(unset = off)* | `omit` leaves external memories out of sessions whose permission mode is `bypassPermissions`, `auto` or unknown; falls back to `externalUnattended` in `config.json`; any other non-empty value counts as `omit`. Read by the hook and by the gateway |
| `JARILO_CONTAINER_USER` | `node` | The OS user `install-sandbox-capture.sh` installs for, when no fourth argument says |
| `JARILO_CONTAINER` | *(set by the image)* | `1` in the gateway image: doctor in gateway mode, claims check the pid namespace, the private-projects start-up check |
| `JARILO_GATEWAY_PLAIN_HTTP` | *(unset)* | `behind-proxy`: only loopback or a TLS proxy is in front of the port; the warning for plain HTTP on a network address becomes one info line. The compose file sets it |
| `JARILO_GATEWAY_SWEEP_MS` | `1800000` | The gateway's own sweep interval; `0` = never; held to 60 s–24 h |
| `JARILO_EXTRACT_TIMEOUT_MS` | `300000` | Wall-clock ceiling per headless call; on expiry the child is SIGKILLed and the queue entry is left for `--sweep` |
| `JARILO_TRUSTED_MCP` | *(unset)* | Comma-separated MCP server names whose tool results are not outside content (`jarilo` never is) |
| `JARILO_PRIVATE_PROJECTS` | *(unset)* | Comma-separated projects whose records are shown only in their own sessions; falls back to `privateProjects` in `$JARILO_HOME/config.json`. Empty means none |
| `JARILO_GOALS_ALL` | *(unset)* | `1` restores cross-project goals in the context window |
| `JARILO_COMPACT_BUDGET` | `8000` | Bytes the compact injection may use; the measured inline limit is 10,000 (re-derive with `src/tests/measure-inline-threshold.mjs`) |
| `JARILO_INJECT_TTL_MS` | `21600000` (6 h) | How old an injection marker may be before a new prompt reclaims it — the crashed-session case; it is released at SessionStart, PreCompact and SessionEnd |
| `JARILO_GOALS_NAG` | *(unset)* | `0` disables the "Other Projects — Stalled Goals" section and cross-project prompts |
| `JARILO_PATTERN_NAG` | *(unset)* | `0` disables pattern signals (the snapshot is still written) |
| `JARILO_PATTERN_SEMANTIC` | *(unset)* | `1` enables tier-2 semantic matching, `audit` scores and logs without signalling; when unset, `patternSemantic` in config.json says. Host `--mode local` only |
| `JARILO_PATTERN_THRESHOLD` | `0.80` | Tier-2 cosine threshold; scores in [0.60, 0.95] are audited for calibration |
| `JARILO_OPERATOR_NAME` | *(unset)* | Who the unavailability marker says to warn; falls back to `operatorName` in `$JARILO_HOME/config.json`, then "the user" |
| `JARILO_REPO` | *(derived)* | Checkout path a failure remedy names; derived from the hook file on the host, a placeholder in containers |
| `JARILO_DIST` / `JARILO_EXTRACTOR` | `<repo>/dist` / `<repo>/dist/pipeline/extract.js` | Overrides for where the host hooks find the built code |
| `JARILO_BACKUP` | *(on)* | `0` turns the sweep's automatic backup off (the test suite sets it) |
| `JARILO_OWNER` | `local` | The owner every read is filtered by and every write is stamped with on a single-user install; falls back to `owner` in `$JARILO_HOME/config.json` |
| `JARILO_REQUIRE_OWNER_CONTEXT` | *(unset)* | `1` = strict mode for a process serving several owners: operations must run inside `runAsOwner()`, unowned records are invisible |
| `JARILO_BACKUP_INTERVAL_MS` / `JARILO_BACKUP_KEEP` | `86400000` / `14` | How old the newest backup may be before another is taken; how many are kept |
| `JARILO_GATEWAY` | *(set by the gateway on itself)* | `1` disables CWD-based project tagging (gateway mode) |
| `JARILO_GATEWAY_TOKEN` | *(none — required for gateway)* | Bearer token; gateway refuses to start without it |
| `JARILO_GATEWAY_HOST` / `JARILO_GATEWAY_PORT` | `172.17.0.1` / `8801` | Gateway bind address |
| `JARILO_GATEWAY_TLS_CERT` / `JARILO_GATEWAY_TLS_KEY` | *(unset)* | PEM certificate (with chain) and its key: both set, the gateway serves HTTPS |
| `JARILO_TEST_ONLY` | *(unset)* | Comma-separated part names: `test:pipeline` runs those parts and nothing else |
| `JARILO_TEST_SUFFIX` | *(unset)* | Own collection and Redis prefix for the pipeline and scaling suites |
| `JARILO_INGEST_LIMIT` | `60` | Uploads by one owner that may start an extractor within ten minutes; past it they are queued for the next sweep, past ten times it refused (429). `0` = no limit |

## Performance (measured at 5.6K vectors)
- Embedding: ~20ms (GPU, warm)
- Vector search: 2ms/query
- 8 parallel searches: 15ms total
- Episode search: 43ms
- Redis link ops: 0.5ms
- Zero quality degradation from 1K to 5.6K (top score stable at 0.836)
