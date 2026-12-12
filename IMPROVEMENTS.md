# Jarilo — Open Improvements

Everything shipped so far is described in the README; this file holds only what is still open.
Spec and task files are removed once executed and reviewed.

**The one lesson worth keeping from the old version of this file:** every item on it was
plausible, and none of them was the problem. The problem was a one-line filter bug plus three
assumptions about who writes memory. Measure what the system actually did before reasoning
about what it might need.

## Agreed order (2026-12-11)

1. **Publish prep** — done: no personal names, paths or project names in code or fixtures; the
   operator name and the checkout location are settings; a host installer; pinned images.
2. **Automatic backups** — done: sweep-driven, off the server, with a restore drill.
3. **Owner + origin foundations** — the owner half is done (one data-access layer, every record
   stamped, two-owner isolation tests), and so is the core of the origin half: the pipeline marks
   every fact `session` or `external` in code, external facts cannot update or delete anything
   else, they stay below the long tier and out of Core Memories, they are shown marked, what the
   assistant saves through `memory_save` after an outside read is demoted from the transcript, and
   `npm run purge` removes what a session left. The scope filter is built as private projects.
   Still to do: the origin loose ends below. Existing records are deliberately NOT
   migrated: a missing origin means trusted, and nothing can say after the fact where an old
   memory came from.
4. **Team mode proper** — done in code and tests: per-user tokens behind an `authenticate()`
   seam, every request and every extraction run as its caller, strict mode once anyone is on
   record, a team space that is published to on purpose (`memory_share` / `memory_unshare`), a
   record of who was shown what, operator commands, and a two-person end-to-end test through the
   real gateway. An independent review of the whole change (2026-12-12) found twelve issues, and
   the ones that were holes are closed: text that could forge an unmarked entry, a request that
   ended the gateway, unlimited uploads, a published copy that outlived its source, links across
   owners, and MCP servers started for every extraction call. A second review, of those fixes,
   found eight more — supersede links across owners, outside text in the arbitration call, other
   places a marked memory was quoted raw, uploads lost at the limit — closed the same night. A third
   pass, over those fixes, found three regressions they had introduced: the split arbitration
   let deduplication drop a user's correction of a page, a goal could be hidden with no way
   back, and the upload limiter stopped extraction instead of slowing it. All three corrected, and a
   fourth read settled the two rules that had by then changed three times: a session fact that
   reads like an external memory, and a goal marked external. Not done: it has never been run by
   an actual team, and the rows below marked "team" are what a first deployment will want. Sole-user mode is "team mode with one owner":
   the stdio and local paths did not change.
5. Then the rest of the table, roughly in the order listed.

## Open

| Priority | Item | Notes | Effort |
|---|---|---|---|
| P2 | Team: tools called from a laptop are filed under no project | The project a tool call belongs to comes from the `X-Jarilo-Project` header, fixed when the gateway is registered. That suits a container, which is one project; on a laptop with many, `memory_save` and `memory_search` run as project `unknown` unless the model passes `project`. The hooks do not have the problem (they use the session's directory). Either a project-scoped registration per repository, or the directive telling the model to pass `project` | Small |
| P3 | Team: what the 2026-12-12 reviews left open | (n) Outside facts whose arbitration call failed still pass through deduplication, and the run line does not say that the call failed. (o) A session fact stored as the replacement of an external memory is `external` in the store while its run line says `external=0`; nothing logs the conversion, and `npm run purge -- --external-only` on that session deletes it and reactivates what it replaced. (r) The calibration log counts the scores of the second duplicate lookup again | Small |
| P3 | Origin loose ends | (a) `memory_goal` and `memory_pattern` writes carry no origin: a model talked into creating a goal or a tripwire is not caught by the pipeline's attribution, only by the goal list and the pattern list being visible. (b) `memory_consolidate` answers with counts, not ids, so its memories are stamped `tool` but never attributed to their real session or demoted. (c) An arbitration DELETE, or a supersede, records WHEN a memory stopped being believed and not WHICH session did it, so `npm run purge` cannot undo an invalidation — an `invalidatedBy` beside `invalidatedAt` would close that | Small |
| P1 | State facts are stored as durable facts | A fact like "awaiting review" or "branch unmerged" is true for days and then retrieved for months (21 of 354 active facts on 2026-12-11). Have extraction mark point-in-time state, and let the next state fact about the same subject supersede it instead of sitting beside it; add a reconciliation pass for what is already stored | Medium |
| P2 | Goals stated in conversation are stored as facts | The pipeline can UPDATE a goal but never create one — goals have one door, `memory_goal`. Measured end to end: "my goal this month is…" became a `goal`-tagged fact, invisible to Active Goals and to accountability. Either let extraction propose new goals behind the same dedup, or have the injected directive ask for `memory_goal` | Medium |
| P3 | Split the test file; CI once public | One ~7,500-line file on one shared collection means two suite runs cannot overlap, and one test's setup can break the next (the index test had to move behind the backup test, see CLAUDE.md). Per-area files with per-file collections, then GitHub Actions with Qdrant/Redis/Ollama as service containers | Medium |
| P3 | One retrieval pass is asserted for consolidation but not for touches | SPEC-v0.3.6 asked for both "via the test collection's counters". The consolidation half is observable (test 21: a promotion-eligible memory moves tier only when `consolidate: true`), but `touchMemory` is called with `countAccess: false`, so a double touch is indistinguishable from a single one — it only resets `lastAccessed`. Asserting it needs either a spy (hard with ESM imports) or a counting wrapper injected for tests. One retrieval pass is currently guaranteed by inspection: `buildContextBundle` calls `gatherContext` once and both renderers are pure | Small |
| P3 | The real-log sentinel misses hook-child writes | The suite redirects `JARILO_LOG`/`JARILO_HOME` to fixtures and asserts its pid never reaches the real logs — but a spawned hook child in the tier-2 real-dist smoke test inherits `JARILO_LOG_SOURCE` from npm while missing the fixture `JARILO_LOG` (set on `process.env` after startup, test spawns with its own env object), so each full-suite run leaks ~16 benign `[test:<pid>] [embeddings]` lines into the real `~/.jarilo/jarilo.log`. Fix: pass explicit `JARILO_LOG` in every hook spawn env and extend the assertion to child pids. Found in v0.4 review | Small |
| P3 | Containers silently keep old hooks after an upgrade | Both container-side hooks reach a container only through `install-sandbox-capture.sh`, and nothing in the build or docs ran it for you — so a live container keeps the previous release's behaviour. The README now says to re-run it per container after upgrading, but there is no version stamp in the installed files, so drift is not greppable from the host. Fix: have the installer write `/home/node/.claude/hooks/.jarilo-version`. Found in v0.3.5 architect review | Small |
| P2 | Extraction prompt quality | The pipeline works; nobody has iterated on fact quality across many real sessions yet. Review `~/.jarilo/pipeline.log` and the stored facts after a few weeks of live use | Medium |
| P2 | The hook reaches into `dist` by path, untyped | `fetchLocal` imports three modules from `dist` and calls `buildContextWindow(query, 20, project)` positionally from a `.mjs` TypeScript never checks. Re-sign it and tsc stays green, the stub-driven parity tests stay green, and production fails open on every session forever; a test-15 smoke check against the real dist is the current mitigation. A compiled `src/hooks/inject-local.ts` exporting one `buildInjectionContext(cwd, query)` would make tsc the guard — and would drop the `dist/mcp/server-core.js` import, measured at ~254 ms of MCP-SDK/zod loading on the first prompt purely to reach a six-line pure function. Found in v0.3.4 architect review | Medium |

## Settled — do not reopen without new evidence

- **Scaling:** validated to 5.6K vectors with zero degradation; the live collection is a few
  hundred points against an 8K cap. `npm run test:stress` writes 5,600 debris vectors — it served its purpose.
- **Sandbox memory universe** (decided 2026-09-30, shipped v0.3.3): sandboxes share the
  personal collection and Redis namespace, separated by `project:` tag like every other project.
  The old isolated pair (`jarilo_sandbox` / `jarilo-sb`) assumed an adversarial agent; the
  containers actually run the operator's own projects, and isolation walled off exactly what was
  wanted — host-side nagging about sandbox projects, and sandboxes seeing cross-project context.
  Per-sandbox collections were considered and rejected. Sandbox→host promotion tooling is moot:
  there is no second universe to promote from. The trust boundary is the bearer token plus the
  127.0.0.1 port lockdown, and isolation mode remains one `QDRANT_COLLECTION` /`REDIS_PREFIX`
  away for anything that genuinely needs it.
- **Goal scoping:** injection is project-scoped, with a compact "Other Projects — Stalled Goals"
  view for global accountability (decided 2026-09-30); the extractor is offered all
  active goals, project-labelled. `JARILO_GOALS_ALL` / `JARILO_GOALS_NAG` adjust it.
- **Write path:** the background capture pipeline is primary; in-session `memory_save` is the
  deliberate/manual path, with `supersedes` as the correction mechanism.
- **Selfhood framing** (kept because it is true): everything here is functional approximation —
  a self-model isn't self-awareness, emotional priming isn't emotion, cross-session goals aren't
  intentionality. They function *like* those things within this collaboration. The serpent
  builds what it can, and stays honest about what it can't 🐍
