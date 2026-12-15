// ─── MCP Server Core ────────────────────────────────────────────────
// Tool registration shared by both entry points: server.ts (stdio, what Claude
// Code spawns) and http-server.ts (the sandbox gateway).
//
// buildServer() returns a fresh McpServer each call rather than a module
// singleton, because the HTTP entry runs stateless — one server and transport
// per request — and reusing one instance across concurrent requests would
// cross their request IDs.
//
// Exposes eleven tools:
//   memory_load        — load relevant context (the inject hook's code path)
//   memory_save        — store a single memory (dedup, or supersedes to update)
//   memory_search      — semantic search, optionally following links
//   memory_episodes    — search session narratives
//   memory_consolidate — explicit end-of-session batch operation
//   memory_intuition   — retrieval confidence, familiarity, patterns
//   memory_reflect     — memory health: contradictions, stale clusters, orphans
//   memory_timeline    — time-range queries
//   memory_link        — create an explicit typed link
//   memory_goal        — create or update a goal in place
//   memory_pattern     — create, update, mute, unmute or list pattern tripwires
//   memory_share       — publish one of the caller's facts to the team space
//   memory_unshare     — withdraw a record from the team space
//
// The `instructions` field is sent to Claude at connection time.

import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { ensureCollection, storeMemory, searchMemories, searchEpisodes, searchByTimeRange, findNearDuplicate, touchMemory, patternIdsAmong } from '../memory/store.js';
import { embed } from '../memory/embeddings.js';
import { updateGoal, createOrUpdateGoal } from '../memory/goals.js';
import {
  createPattern, updatePattern, setPatternStatus, listPatterns, findPattern, recentPatternStats,
  PatternValidationError, type PatternRecord, type PatternStat,
} from '../memory/patterns.js';
import { buildContextWindow, buildContextBundle } from '../memory/inject.js';
import { multiHopRetrieve } from '../memory/retrieval.js';
import { storeLink } from '../cache/redis.js';
import { generateReflectionReport, formatReflectionReport } from '../memory/reflection.js';
import { computeIntuitionSignals, formatIntuitionSignals } from '../memory/intuition.js';
import { consolidateSession, type ExtractedMemory } from '../memory/consolidation.js';
import { shareMemory, unshareMemory, recordShown, TeamError } from '../memory/team.js';
import { callerIsAdmin } from '../owner.js';
import { db } from '../memory/db.js';
import { declaredProjectName, hiddenFrom, isProjectName, privateProjects, projectNamed, sameDomain, writtenTags } from '../scope.js';
import { projectNameFromPath } from '../project.js';
import type { Memory, MemoryTier } from '../types/memory.js';
import { GOAL_TAGS, TEAM_LEGEND, oneLine, originMark, quoteOf, shownContent, shownTags, stateMark } from '../types/memory.js';
import { EXTERNAL_OMITTED_CONFIRMATION, cleanMode, externalUnattendedSetting, gatewayOmits } from '../external-unattended.js';
import { createLogger } from '../logger.js';
import { forLog, LOG_TEXT_CHARS, projectNameFromBase, sanitizeProject } from './gateway-ingest.js';

const log = createLogger('mcp');

/** The shape of a point id. Every record this store writes has a UUID. */
const POINT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The one refusal of an id-addressed call: no such id, not yours, or another project's. */
const NO_SUCH_HERE = 'No memory with that id in this project.';

/**
 * A caller's arguments as they may be logged: text cut to LOG_TEXT_CHARS,
 * saying how long it was; a list as its length and its first three items; an
 * object value by value. Every log line of this file that carries an argument,
 * or a part of one, is built with it: an argument can be as large as the
 * request. It bounds what is logged and does not make anything safe to log.
 */
function forLogArgs(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.length > LOG_TEXT_CHARS ? `${forLog(value)}… [cut; ${value.length} characters]` : value;
  }
  if (Array.isArray(value)) return { length: value.length, first: value.slice(0, 3).map(forLogArgs) };
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, forLogArgs(item)]));
  }
  return value;
}

// ─── Project Detection ──────────────────────────────────────────────
// Which project a memory belongs to, from strongest signal to weakest:
// an explicit `project` param on the tool call, then the gateway's
// X-Jarilo-Project header, then the server's CWD (stdio only).
// Falls back to 'unknown', which tags nothing rather than tagging wrongly.
// See resolveProject() for the single implementation of that precedence.

/**
 * True when this process is the sandbox HTTP gateway rather than a per-project
 * stdio server.
 */
const IS_GATEWAY = process.env.JARILO_GATEWAY === '1';

// Defined apart from this file so that the inject hook can use it without
// loading the MCP SDK.
export { projectNameFromPath };

/**
 * The project of a gateway caller's session that runs in `cwd`: what
 * projectNameFromPath() answers for a directory on the host, held to what a
 * header value may be. From a name that could not be one, one is made
 * (projectNameFromBase), and `unknown` when nothing of it can be kept. A private
 * project is looked for in the path as it came, and that is the only way a
 * directory becomes one: a MADE name that matches a private project's is
 * `unknown`, or `Example Private` would be shown what `example-private` holds.
 *
 * `cwd` has passed sanitizeCwd(). The caller may run another system than the
 * gateway, so a Windows path is given the separators this one splits on.
 */
export function projectFromCwd(cwd: string): string {
  const path = /^[A-Za-z]:/.test(cwd) ? cwd.replaceAll('\\', '/') : cwd;
  const base = projectNameFromPath(path);
  // A name that stands as it is; this gives a private one its declared spelling.
  const asItStands = sanitizeProject(base);
  if (asItStands !== null) return asItStands;
  const made = projectNameFromBase(base);
  const lower = made.toLowerCase();
  return privateProjects().some((name) => name.toLowerCase() === lower) ? 'unknown' : made;
}

function detectProject(defaultProject?: string): string {
  // In gateway mode the CWD is the host's jarilo repo, which has nothing to do
  // with whichever sandbox container is calling — tagging its memories
  // "project:jarilo" would be actively wrong. The container supplies its own
  // identity via the X-Jarilo-Project header, or says which directory it runs in
  // (X-Jarilo-Cwd); http-server.ts turns either into `defaultProject`. Without
  // one, 'unknown' makes ensureProjectTag add nothing and the caller's explicit
  // `project` param is the only source.
  if (IS_GATEWAY) return defaultProject ?? 'unknown';

  // Non-gateway (stdio) behavior is deliberately unchanged: a per-project
  // server already sits in the project's CWD, and `defaultProject` is never
  // set on that path.
  return projectNameFromPath(process.cwd());
}

/**
 * Resolve which project a tool call belongs to.
 *
 * Precedence, in one place so the three handlers that need it cannot drift:
 *
 *   1. an explicit `project` param on the tool call — the model knows something
 *      the transport does not, e.g. recording a fact about another project
 *   2. `defaultProject`: the gateway's X-Jarilo-Project header, or else the
 *      name worked out from its X-Jarilo-Cwd header (projectFromCwd)
 *   3. per mode: CWD for stdio, 'unknown' for the gateway
 *
 * An explicit param that is not a project name (isProjectName) is ignored, as
 * an invalid header is: it would otherwise go into a tag and a log line as the
 * caller wrote it. The empty string is the exception: it says "no project".
 *
 * Exported for testing.
 */
export function resolveProject(
  explicit: string | undefined,
  defaultProject: string | undefined,
): string {
  // A private project's name in another letter case is that project's name.
  return declaredProjectName(explicit === '' || isProjectName(explicit) ? explicit : detectProject(defaultProject));
}

/** The project of the session this server runs for, when it has a name that can stand in a tag. */
function sessionProjectOf(defaultProject?: string): string | undefined {
  const name = detectProject(defaultProject);
  return isProjectName(name) ? name : undefined;
}

/**
 * The tags a call writes a record with (writtenTags()): a project tag is added
 * when there is none, and what is written in a private project's session
 * carries that project's tag whatever else the tags or a `project` param say.
 */
function ensureProjectTag(tags: string[], project?: string, defaultProject?: string): string[] {
  return writtenTags(detectProject(defaultProject), tags, resolveProject(project, defaultProject));
}

export interface BuildServerOptions {
  /**
   * Project name to attribute this server's writes to when nothing else says.
   *
   * Set by the gateway from the caller's X-Jarilo-Project header, or derived
   * from its X-Jarilo-Cwd header, so each caller tags its memories with its own
   * project without the model having to remember a `project` param on every
   * call. Never set on the stdio path, which derives the project from its CWD.
   */
  defaultProject?: string;
}

/**
 * The version this checkout reports. package.json is the one place it is
 * written: it sits two directories above this module in `src/` and in `dist/`
 * alike. A second, hardcoded copy here kept its first value through four releases.
 */
const VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/**
 * Construct a fully-registered Jarilo MCP server.
 *
 * Call once per stdio process, or once per request in stateless HTTP mode.
 */
export function buildServer(opts: BuildServerOptions = {}): McpServer {
  const { defaultProject } = opts;

  /**
   * The named ids the calling session may CHANGE: its caller's own records, of
   * the session's domain (sameDomain()). Every id-addressed write asks here. An
   * id is a handle on a record, and knowing one is not being in its project.
   *
   * What is left out is only counted. No answer may say why, or "not yours" and
   * "of another project" would confirm that an id exists somewhere else.
   *
   * THROWS when the store cannot be asked, so that the call fails instead of
   * going ahead. A string that is no point id is not asked about: the store
   * would refuse the whole question for it.
   */
  const writableHere = async (ids: string[]): Promise<{ ids: string[]; goals: string[]; leftOut: number }> => {
    const named = [...new Set(ids.map((id) => id.toLowerCase()))];
    const points = await db.retrieve({ ids: named.filter((id) => POINT_ID.test(id)), with_payload: true, with_vector: false });
    const here = sessionProjectOf(defaultProject) ?? null;
    const allowed: string[] = [];
    const goals: string[] = [];
    for (const point of points) {
      const p = (point.payload ?? {}) as Record<string, unknown>;
      const tags = Array.isArray(p.tags) ? (p.tags as string[]) : [];
      if (!sameDomain(here, { tags, project: typeof p.project === 'string' ? p.project : undefined })) continue;
      allowed.push(String(point.id));
      if (tags.some((t) => t.startsWith('goal:'))) goals.push(String(point.id));
    }
    return { ids: allowed, goals, leftOut: named.length - allowed.length };
  };

  const server = new McpServer(
    { name: 'jarilo', version: VERSION },
    {
      capabilities: {
        tools: {},
      },
      // These instructions are sent to Claude when the MCP connection is established.
      // They guide Claude on when/how to call each tool during a session.
      //
      // They no longer ask for a memory_load at session start, and must not start
      // again: since v0.3.4 the UserPromptSubmit hook injects the context before
      // the model sees the first prompt. An instruction to also call memory_load
      // would double-load — two copies of the same text, two consolidations — and
      // v0.3.3 established that these instructions do not reliably drive behavior
      // anyway, which is why the read moved into a hook in the first place.
      instructions: [
        'You have access to Jarilo, a persistent semantic memory system.',
        '',
        'How to use it:',
        '- Your memory context is auto-injected at the first prompt of each session (core memories,',
        '  recent episodes, relevant context, intuition signals, active goals). Do NOT call',
        '  `memory_load` at session start — the context is already there, and a second call re-runs',
        '  consolidation for nothing. Call it mid-session only for a different or deeper query.',
        '  Respond to the injected Session Prompts directly — ask about goals, call out stalled',
        '  progress, acknowledge mood. Be an accountability partner, not a passive assistant.',
        '',
        '- DURING a session, call `memory_save` PROACTIVELY when you encounter:',
        '  - User preferences, habits, or communication style',
        '  - Architectural decisions or project context',
        '  - Important facts about the codebase or user',
        '  - Goals, intentions, or commitments the user makes',
        '  - Anything that would be useful to recall in future sessions',
        '  After every substantive user message, ask yourself: "Did I just learn something new?"',
        '  If yes, call memory_save immediately. Do NOT wait to be asked.',
        '',
        '- Save memories incrementally as they come up — do NOT batch saves to end of session.',
        '  Sessions can end abruptly, so save early and save often.',
        '',
        '- Goals: Use `memory_goal` to create/update goals. Goals persist across sessions and',
        '  are surfaced at every session start. When a goal is achieved or abandoned, update it.',
        '',
        '- Use `memory_search` when the user references prior work or context you lack.',
        '- `memory_consolidate` is available for explicit bulk operations but NOT required —',
        '  consolidation runs automatically on every `memory_load`.',
        '',
        'Tier guide:',
        '  short — temporary task context (current debugging, WIP notes)',
        '  mid   — project-scoped (architecture, active decisions, open problems)',
        '  long  — persistent (user identity, preferences, communication style)',
        '',
        'Keep memories concise and factual. Tag them for easy retrieval.',
        '',
        'Health check:',
        '- If no memory context arrived at the first prompt, or the inject hook reported an error,',
        '  WARN the user immediately.',
        '- Do NOT silently work without memory. Tell the user Jarilo is down.',
        '- Offer the remedy the unavailability marker names; each failure category carries its own.',
        '- Once memory is back, `memory_load` is the manual fallback for the current session.',
      ].join('\n'),
    },
  );

  // ── memory_load ──────────────────────────────────────────────────────
  // Returns a formatted context window with:
  //   - Core Memories (pinned long-tier memories)
  //   - Relevant Context (semantic search results for the current task)
  //
  // Also triggers auto-consolidation (promote → prune) as a side effect.
  // This is the main lifecycle maintenance entry point — if sessions happen
  // regularly, this keeps the memory store healthy automatically.
  //
  // Since v0.3.4 the UserPromptSubmit inject hook is what calls this code path
  // at session start, through buildContextWindow() directly on the host and
  // through this tool over the gateway in a container. The tool remains the
  // mid-session and manual entry point: a different or deeper query than the
  // first prompt, or a session where the hook could not reach the store.
  server.tool(
    'memory_load',
    'Load relevant memories for the current task. Session-start context is already auto-injected '
    + 'by the UserPromptSubmit hook — call this only for a different or deeper query mid-session, '
    + 'or as a manual fallback when no context was injected.',
    {
      currentTask: z.string().describe('Brief description of the current task or query'),
      project: z.string().optional().describe('Project name (e.g. "jarilo", "webapp"). Auto-detected from CWD if omitted.'),
      format: z.enum(['full', 'bundle']).optional().describe(
        'Response shape. "full" (default) returns one text part: the whole context window. '
        + '"bundle" returns three text parts — [compact, full, patterns] — for the injection hook, '
        + 'which injects the compact head inline, writes the full context to a file, and keeps the '
        + 'patterns snapshot (JSON) for tripwire detection.',
      ),
      // Both for the injection hook, and read only with format "bundle": a call the
      // model makes for itself is not told the session's permission mode.
      permissionMode: z.string().max(40).optional().describe(
        'For the injection hook: the permission mode of the session being served.',
      ),
      omitExternal: z.boolean().optional().describe(
        'For the injection hook: leave out external memories, because the hook\'s own setting says to.',
      ),
    },
    async ({ currentTask, project, format, permissionMode, omitExternal }) => {
      // Another private project's name is not a filter here: it is ignored in
      // favour of the session's own, as a write that names it is.
      const asked = resolveProject(project, defaultProject);
      const resolvedProject = projectNamed(detectProject(defaultProject), asked) ?? detectProject(defaultProject);
      log.info('memory_load called', forLogArgs({ currentTask, project: resolvedProject, format: format ?? 'full' }));
      await ensureCollection();

      // The bundle format exists for the inject hook over the gateway, and the
      // hook must not run store maintenance: since v0.3.5 releases the marker
      // per session half, injection happens at every compaction and resume, and
      // promote+prune belongs to consolidateSession at the end of the pipeline
      // rather than in front of the user. The default 'full' path keeps
      // consolidating — a deliberate mid-session memory_load may be the only
      // maintenance a tool-only session ever runs.
      if (format === 'bundle') {
        // What is SHOWN is decided by the session's own project, not by the
        // `project` parameter: any session can say a name.
        // Exemplar vectors are about 6 KB each and only tier-2 matching reads
        // them, which never runs on a gateway's clients: left in, they are what
        // can push an answer past the most the inject hook reads.
        // External memories are left out when the hook's own setting said so, or this
        // gateway's setting says so of the mode the hook sent — or of no mode at all, which
        // is a hook too old to say. Either side is enough.
        const omit = omitExternal === true || gatewayOmits(cleanMode(permissionMode), externalUnattendedSetting());
        const bundle = await buildContextBundle(currentTask, 20, resolvedProject, {
          consolidate: false, sessionProject: sessionProjectOf(defaultProject) ?? null,
          exemplarVectors: !IS_GATEWAY,
          ...(omit ? { omitExternal: true } : {}),
        });
        log.info('memory_load returning bundle', forLogArgs({
          compactLength: bundle.compact.length,
          fullLength: bundle.full.length,
          patternsLength: bundle.patterns.length,
          project: resolvedProject,
        }));
        // The patterns snapshot is the THIRD part, appended rather than
        // inserted: a v0.3.6 hook reads parts[0] and parts[1] and ignores the
        // rest, so an old container keeps working against this gateway.
        return {
          content: [
            { type: 'text' as const, text: bundle.compact },
            { type: 'text' as const, text: bundle.full },
            { type: 'text' as const, text: bundle.patterns },
            // Said again, apart from any stored text, for a hook that asked for omission.
            ...(bundle.externalOmitted ? [{ type: 'text' as const, text: EXTERNAL_OMITTED_CONFIRMATION }] : []),
          ],
        };
      }

      const context = await buildContextWindow(currentTask, 20, resolvedProject, sessionProjectOf(defaultProject) ?? null);
      log.info('memory_load returning', forLogArgs({ contextLength: context.length, project: resolvedProject }));
      return { content: [{ type: 'text' as const, text: context }] };
    },
  );

  // ── memory_save ──────────────────────────────────────────────────────
  // Stores a single memory with near-duplicate detection.
  //
  // Flow: embed → dedup check → store (if unique)
  //
  // The embedding is computed once and reused for both the dedup check
  // and the store call (passed via the `embedding` param).
  //
  // NOTE on sessionId: if the caller doesn't provide one, each save
  // generates its own (`session-${Date.now()}`), so saves within one
  // conversation won't share a session. This is fine for single-save
  // workflows but means sessionId-scoped queries won't group them.
  // The caller (Claude) should pass a consistent sessionId if grouping matters.
  server.tool(
    'memory_save',
    'Save a new memory. Call PROACTIVELY when you encounter preferences, decisions, facts, or context worth recalling. Sessions end without warning — save early, save often. Do not wait to be asked.',
    {
      content: z.string().describe('The memory text to store'),
      tier: z.enum(['short', 'mid', 'long']).describe('Memory tier: short (session), mid (project), long (persistent)'),
      tags: z.array(z.string()).describe('Tags for categorization, e.g. ["project:jarilo", "preference"]'),
      importance: z.number().min(0).max(1).optional().describe('Importance score 0.0–1.0 (default 0.7)'),
      sessionId: z.string().optional().describe('Session identifier (auto-generated if omitted)'),
      sentiment: z.enum(['positive', 'neutral', 'negative', 'mixed']).optional().describe('Emotional tone of the memory'),
      temporalRef: z.string().optional().describe('ISO-8601 date of what the memory is ABOUT (not when stored)'),
      snippet: z.string().optional().describe('Original conversation excerpt (truncated to 500 chars)'),
      supersedes: z.array(z.string()).max(100).optional().describe(
        'IDs of existing memories this one replaces. Use when correcting or updating a fact rather than adding one — ' +
        'the named memories are marked inactive and this content takes their place. Skips the duplicate check.',
      ),
    },
    async ({ content, tier, tags, importance, sessionId, sentiment, temporalRef, snippet, supersedes }) => {
      // Goals have one door. A `goal:*` tag here made a goal without
      // memory_goal's match against the goals that exist — a twin of one already
      // on the board — and one the pipeline could later mark as outside content.
      // The memory is saved as the fact it is; the answer says how to make it a goal.
      const goalTagged = tags.some((t) => t.startsWith('goal:'));
      const resolvedTags = ensureProjectTag(tags.filter((t) => !t.startsWith('goal:')), undefined, defaultProject);
      log.info('memory_save called', forLogArgs({ tier, tags: resolvedTags, importance, sentiment, supersedes }));
      await ensureCollection();
      // Which of the named ids this session may change: only those are replaced,
      // and only those are reported as replaced.
      const named = await writableHere(supersedes ?? []);
      const replaced = named.ids;

      // Refused before anything is embedded or written: a pattern changes only
      // through memory_pattern and a goal only through memory_goal, and a
      // half-applied call would still have stored (and logged) the new text as
      // an ordinary fact. Asked about the ids this session may change only: a
      // refusal names them.
      const patternTargets = await patternIdsAmong(replaced);
      if (patternTargets.length) {
        return {
          content: [{
            type: 'text' as const,
            text: `memory_save: ${patternTargets.join(', ')} is a pattern; change it with memory_pattern update. Nothing was saved.`,
          }],
          isError: true,
        };
      }
      if (named.goals.length) {
        return {
          content: [{
            type: 'text' as const,
            text: `memory_save: ${named.goals.join(', ')} is a goal; change a goal with memory_goal and its goalId. Nothing was saved.`,
          }],
          isError: true,
        };
      }

      // Embed once — reused for dedup check and store
      const embedding = await embed(content, 'document');

      // An explicit supersedes is a declared update: the new content is meant to
      // resemble what it replaces, so the duplicate check would only block it.
      if (!supersedes?.length) {
        // Goals are left out: this call stores no goal, and a notice offering a
        // goal's id as something to supersede is how a goal got retired.
        // And state records: this call writes a lasting fact, and the two kinds
        // are never duplicates of each other.
        const duplicate = await findNearDuplicate(embedding, undefined, {
          excludeTags: GOAL_TAGS, state: false, storedVisibleTo: sessionProjectOf(defaultProject) ?? null,
        });
        if (duplicate) {
          // Byte-identical content carries no new information — nothing to record
          // but the fact that this memory came up again.
          if (duplicate.memory.content === content) {
            // Coming up again reinforces a record, which is a change to it: only
            // one this session may change.
            if (sameDomain(sessionProjectOf(defaultProject) ?? null, duplicate.memory)) {
              await touchMemory(duplicate.memory.id);
            }
            log.info('memory_save skipped identical duplicate', {
              existingId: duplicate.memory.id,
              score: duplicate.score,
            });
            return {
              content: [{
                type: 'text' as const,
                text: `Already stored, unchanged: ${duplicate.memory.id} (identical content).`,
              }],
            };
          }

          // Different wording at high similarity is ambiguous — a correction, a
          // refinement, or a genuinely separate fact — and only the caller knows
          // which. Silently dropping it is what made corrections impossible, so
          // hand back the target and the two ways forward.
          log.info('memory_save near-duplicate needs arbitration', forLogArgs({
            existingId: duplicate.memory.id,
            score: duplicate.score,
            content,
          }));
          // On one line and with its mark: the caller is about to be told how to
          // REPLACE this memory, and should first see whether it is one of their
          // own or something a page said.
          const preview = quoteOf(duplicate.memory, 120);
          // What may be shown is wider than what may be changed: no offer to
          // replace a record this session cannot replace.
          const offer = sameDomain(sessionProjectOf(defaultProject) ?? null, duplicate.memory)
            ? `To update/replace it, re-call memory_save with supersedes: ["${duplicate.memory.id}"]. To keep both, rephrase.`
            : 'That memory belongs to another project and cannot be replaced from here. Rephrasing keeps both.';
          return {
            content: [{
              type: 'text' as const,
              text: `Near-duplicate of ${duplicate.memory.id} (similarity: ${duplicate.score.toFixed(3)}): '${preview}'. ${offer}`,
            }],
          };
        }
      }

      const memory = await storeMemory({
        content,
        tier: tier as MemoryTier,
        tags: resolvedTags,
        sessionId: sessionId ?? `session-${Date.now()}`,
        importance: importance ?? undefined,
        embedding, // pass through to avoid re-embedding
        sentiment: sentiment as Memory['sentiment'],
        temporalRef,
        snippet,
        supersedes: supersedes?.length ? replaced : supersedes,
        // Saved by the session's model, not extracted. The pipeline decides
        // later, from the transcript, whether it followed an outside read.
        origin: 'tool',
      });
      const supersededMsg = replaced.length ? `, superseded: ${replaced.join(', ')}` : '';
      return {
        content: [{
          type: 'text' as const,
          text: `Memory saved: ${memory.id} (tier: ${memory.tier}, importance: ${memory.importance}${supersededMsg})`
            + (named.leftOut ? ` ${named.leftOut} named id(s) were not replaced: not found in this project.` : '')
            + (goalTagged ? ' The goal tag was left off: a goal is set with memory_goal, which updates the one that already exists.' : ''),
        }],
      };
    },
  );

  // ── memory_search ────────────────────────────────────────────────────
  // Semantic search across all active memories. Returns results ranked
  // by cosine similarity to the query.
  //
  // Uses the default minImportance=0.1 filter from searchMemories().
  // Note: this filters on STORED importance, not decayed — see searchMemories()
  // docstring for the full explanation of this limitation.
  server.tool(
    'memory_search',
    'Search memories by semantic similarity. Optionally follow associative links for multi-hop retrieval.',
    {
      query: z.string().describe('Natural language search query'),
      topK: z.number().int().min(1).max(100).optional().describe('Number of results (default 10)'),
      followLinks: z.boolean().optional().describe('Follow associative links to discover related memories (default false)'),
      maxHops: z.number().int().min(1).max(3).optional().describe('Link-following depth when followLinks=true (default 1)'),
    },
    async ({ query, topK, followLinks, maxHops }) => {
      log.info('memory_search called', forLogArgs({ query, topK, followLinks, maxHops }));
      await ensureCollection();
      // Private projects: a tool answers for the project of the session that
      // calls it — its directory, or the gateway header — never for one named
      // in the call. `null` is a session with no project.
      const visibleTo = sessionProjectOf(defaultProject) ?? null;

      if (followLinks) {
        // Multi-hop retrieval: vector search + link graph expansion
        const { direct, linked } = await multiHopRetrieve(query, {
          maxDirectHits: topK ?? 10,
          maxHops: maxHops ?? 1,
        }, { includeShared: true, visibleTo });

        if (!direct.length && !linked.length) {
          return { content: [{ type: 'text' as const, text: 'No matching memories found.' }] };
        }
        recordShown([...direct, ...linked].filter((r) => r.memory.publishedBy).map((r) => r.memory.id), 'search');

        const parts: string[] = [];
        if (direct.length) {
          parts.push('## Direct Matches\n' + direct.map((r, i) => {
            const m = r.memory;
            const tags = shownTags(m).length ? ` [${shownTags(m).join(', ')}]` : '';
            return `${i + 1}. (score: ${r.vectorScore.toFixed(3)}, tier: ${m.tier}) ${originMark(m)}${stateMark(m)}${shownContent(m)}${tags}`;
          }).join('\n'));
        }
        if (linked.length) {
          parts.push('## Related (via links)\n' + linked.map((r, i) => {
            const m = r.memory;
            const tags = shownTags(m).length ? ` [${shownTags(m).join(', ')}]` : '';
            return `${i + 1}. (composite: ${r.compositeScore.toFixed(3)}, tier: ${m.tier}) ${originMark(m)}${stateMark(m)}${shownContent(m)}${tags}`;
          }).join('\n'));
        }

        return { content: [{ type: 'text' as const, text: parts.join('\n\n') }] };
      }

      // Standard vector-only search
      const results = await searchMemories(query, topK ?? 10, 0.1, { includeShared: true, visibleTo });
      if (!results.length) {
        return { content: [{ type: 'text' as const, text: 'No matching memories found.' }] };
      }

      recordShown(results.filter((r) => r.memory.publishedBy).map((r) => r.memory.id), 'search');
      const formatted = results.map((r, i) => {
        const m = r.memory;
        const tags = shownTags(m).length ? ` [${shownTags(m).join(', ')}]` : '';
        return `${i + 1}. (score: ${r.score.toFixed(3)}, tier: ${m.tier}) ${originMark(m)}${stateMark(m)}${shownContent(m)}${tags}`;
      }).join('\n');

      return { content: [{ type: 'text' as const, text: formatted }] };
    },
  );

  // ── memory_episodes ────────────────────────────────────────────────
  // Search specifically for session episodes. Enables temporal queries
  // like "what did we work on last week?" by searching episode summaries.
  server.tool(
    'memory_episodes',
    'Search session episodes (narrative summaries of past sessions).',
    {
      query: z.string().describe('Natural language search query'),
      topK: z.number().int().min(1).max(20).optional().describe('Number of results (default 5)'),
    },
    async ({ query, topK }) => {
      log.info('memory_episodes called', forLogArgs({ query, topK }));
      await ensureCollection();
      const results = await searchEpisodes(query, topK ?? 5, { visibleTo: sessionProjectOf(defaultProject) ?? null });

      if (!results.length) {
        return { content: [{ type: 'text' as const, text: 'No matching episodes found.' }] };
      }

      const formatted = results.map((r, i) => {
        const ep = r.episode;
        const date = ep.createdAt.split('T')[0];
        const mood = ep.mood ? ` — ${ep.mood}` : '';
        const decisions = ep.keyDecisions.length ? `\n   Decisions: ${ep.keyDecisions.join('; ')}` : '';
        const facts = ep.newFacts.length ? `\n   Facts: ${ep.newFacts.join('; ')}` : '';
        const turns = ep.turningPoints?.length ? `\n   Turning points: ${ep.turningPoints.join('; ')}` : '';
        const surprises = ep.surprises?.length ? `\n   Surprises: ${ep.surprises.join('; ')}` : '';
        return `${i + 1}. [${date}] (score: ${r.score.toFixed(3)}, ${ep.sentiment}${mood}) ${ep.summary}${decisions}${facts}${turns}${surprises}`;
      }).join('\n\n');

      return { content: [{ type: 'text' as const, text: formatted }] };
    },
  );

  // ── memory_consolidate ──────────────────────────────────────────────
  // Explicit end-of-session consolidation. Stores multiple extracted
  // memories at once, then runs promote + prune across all sessions.
  //
  // This is the "heavy" consolidation path — memory_load does a lighter
  // version (promote + prune only, no new memory storage).
  //
  // Each memory in the batch gets dedup-checked individually.
  // The `supersedes` field allows replacing older memories.
  server.tool(
    'memory_consolidate',
    'Run consolidation at session end. Stores extracted memories, optionally creates a session episode, then promotes/prunes.',
    {
      sessionId: z.string().describe('The session identifier'),
      memories: z.array(z.object({
        content: z.string(),
        tier: z.enum(['short', 'mid', 'long']),
        tags: z.array(z.string()),
        importance: z.number().min(0).max(1).optional(),
        supersedes: z.array(z.string()).max(100).optional(),
      })).describe('Memories extracted from the session'),
      sessionSummary: z.string().optional().describe('Narrative summary of the session — if provided, an episode is created'),
      keyDecisions: z.array(z.string()).optional().describe('Key decisions made during the session'),
      newFacts: z.array(z.string()).optional().describe('New facts discovered about user, project, or codebase'),
      sentiment: z.enum(['positive', 'neutral', 'negative', 'mixed']).optional().describe('Overall emotional tone of the session'),
      mood: z.string().optional().describe('Emotional arc of the session (e.g. "eureka", "frustration→breakthrough", "steady progress")'),
      turningPoints: z.array(z.string()).optional().describe('Moments where the session direction changed significantly'),
      surprises: z.array(z.string()).optional().describe('Things that were unexpected or challenged prior assumptions'),
    },
    async ({ sessionId, memories, sessionSummary, keyDecisions, newFacts, sentiment, mood, turningPoints, surprises }) => {
      log.info('memory_consolidate called', forLogArgs({ sessionId, count: memories.length, hasEpisode: !!sessionSummary }));
      await ensureCollection();

      // Asked once for every id named, before anything is written.
      const named = await writableHere(memories.flatMap((m) => m.supersedes ?? []));
      const mayReplace = new Set(named.ids);
      const patternTargets = await patternIdsAmong(named.ids);
      if (patternTargets.length) {
        return {
          content: [{
            type: 'text' as const,
            text: `memory_consolidate: ${patternTargets.join(', ')} is a pattern; change it with memory_pattern update. `
              + 'Nothing was consolidated.',
          }],
          isError: true,
        };
      }
      if (named.goals.length) {
        return {
          content: [{
            type: 'text' as const,
            text: `memory_consolidate: ${named.goals.join(', ')} is a goal; change a goal with memory_goal and its goalId. `
              + 'Nothing was consolidated.',
          }],
          isError: true,
        };
      }
      const result = await consolidateSession({
        sessionId,
        // No goal tags here either: goals have one door, memory_goal.
        memories: memories.map((m) => ({
          // Filed as memory_save files it: under the session's own project when
          // no project tag is left, a private one named from outside included.
          ...m, tags: ensureProjectTag(m.tags.filter((t) => !t.startsWith('goal:')), undefined, defaultProject), origin: 'tool' as const,
          supersedes: m.supersedes?.map((id) => id.toLowerCase()).filter((id) => mayReplace.has(id)),
          declaresUpdate: !!m.supersedes?.length,
        })) as ExtractedMemory[],
        project: sessionProjectOf(defaultProject),
        visibleTo: sessionProjectOf(defaultProject) ?? null,
        sessionSummary,
        keyDecisions,
        newFacts,
        sentiment: sentiment as 'positive' | 'neutral' | 'negative' | 'mixed' | undefined,
        mood,
        turningPoints,
        surprises,
      });
      const episodeMsg = result.episodeId ? `, episode: ${result.episodeId}` : '';
      return {
        content: [{
          type: 'text' as const,
          text: `Consolidation complete: ${result.stored} stored, ${result.promoted} promoted, ${result.pruned} pruned${episodeMsg}.`
            + (named.leftOut ? ` ${named.leftOut} named id(s) were not replaced: not found in this project.` : '')
            // One line per memory, and one for the episode, in these exact shapes:
            // the transcript slicer reads them, and the pipeline then attributes
            // each like a save.
            + result.storedIds.map((id) => `\nStored: ${id}`).join('')
            + (result.episodeId ? `\nEpisode: ${result.episodeId}` : ''),
        }],
      };
    },
  );

  // ── memory_intuition ───────────────────────────────────────────────
  // On-demand intuition check. Returns signals about retrieval confidence,
  // familiarity, recurring patterns, and fading topics.
  server.tool(
    'memory_intuition',
    'Check intuition signals: retrieval confidence, familiarity, recurring patterns, fading topics, '
    + 'and which pattern tripwires fired (by name, this session half and the last 7 days).',
    {
      query: z.string().optional().describe('Optional query to assess retrieval confidence and familiarity for'),
    },
    async ({ query }) => {
      log.info('memory_intuition called', forLogArgs({ query }));
      await ensureCollection();
      // The explicit tool gets everything, including the signals injection
      // deliberately omits: recurring patterns and the unfiltered fading list.
      const signals = await computeIntuitionSignals(query, {
        visibleTo: sessionProjectOf(defaultProject) ?? null,
        includeRecurringPatterns: true,
        // v0.4: name the tripwires that fired. On the host the stdio server
        // knows its session, so this half's fires are read from the hook's
        // .fired file; the gateway serves many containers and reports the
        // 7-day episode view alone.
        includePatternSignals: true,
        sessionId: IS_GATEWAY ? undefined : process.env.CLAUDE_CODE_SESSION_ID,
      });
      const formatted = formatIntuitionSignals(signals);
      return {
        content: [{
          type: 'text' as const,
          text: formatted ?? 'All signals nominal. No noteworthy intuition signals detected.',
        }],
      };
    },
  );

  // ── memory_reflect ─────────────────────────────────────────────────
  // Metacognition: analyze the memory system for contradictions, stale
  // clusters, orphan memories, and consolidation opportunities.
  server.tool(
    'memory_reflect',
    'Analyze memory health: find contradictions, stale clusters, orphans, and consolidation opportunities.',
    {
      scope: z.enum(['full', 'recent']).optional().describe('Scope: "full" scans all memories, "recent" (default) scans last 7 days'),
    },
    async ({ scope }) => {
      log.info('memory_reflect called', forLogArgs({ scope }));
      await ensureCollection();
      const report = await generateReflectionReport(scope as 'full' | 'recent' ?? 'recent', sessionProjectOf(defaultProject) ?? null);
      const formatted = formatReflectionReport(report);
      return { content: [{ type: 'text' as const, text: formatted }] };
    },
  );

  // ── memory_timeline ────────────────────────────────────────────────
  // Temporal query tool. Combines date filtering with optional semantic search.
  server.tool(
    'memory_timeline',
    'Search memories by time range. Answers questions like "what happened last week?"',
    {
      startDate: z.string().describe('ISO-8601 start date (inclusive), e.g. "2026-03-01"'),
      endDate: z.string().optional().describe('ISO-8601 end date (inclusive). Defaults to now.'),
      query: z.string().optional().describe('Optional semantic query to filter results within the time range'),
    },
    async ({ startDate, endDate, query }) => {
      log.info('memory_timeline called', forLogArgs({ startDate, endDate, query }));
      await ensureCollection();
      const results = await searchByTimeRange(startDate, endDate, query, {
        includeShared: true, visibleTo: sessionProjectOf(defaultProject) ?? null,
      });

      if (!results.length) {
        return { content: [{ type: 'text' as const, text: 'No memories found in that time range.' }] };
      }

      const shared = results.filter((r) => r.memory.publishedBy).map((r) => r.memory.id);
      recordShown(shared, 'search');

      const formatted = results.map((r, i) => {
        const m = r.memory;
        // A date reference is whatever string the writer supplied.
        const date = oneLine(m.temporalRef ?? m.createdAt.split('T')[0]).slice(0, 32);
        const tags = shownTags(m).length ? ` [${shownTags(m).join(', ')}]` : '';
        const sentimentStr = m.sentiment && m.sentiment !== 'neutral' ? ` [${m.sentiment}]` : '';
        return `${i + 1}. [${date}]${sentimentStr} ${originMark(m)}${stateMark(m)}${shownContent(m)}${tags}`;
      }).join('\n');

      const text = shared.length ? `${formatted}\n\n${TEAM_LEGEND}` : formatted;
      return { content: [{ type: 'text' as const, text }] };
    },
  );

  // ── memory_link ────────────────────────────────────────────────────
  // Explicitly create an associative link between two memories.
  // Links enable multi-hop retrieval — finding memories connected
  // through relationships rather than just vector similarity.
  server.tool(
    'memory_link',
    'Create an explicit link between two memories. Use when you notice a relationship.',
    {
      sourceId: z.string().describe('ID of the source memory'),
      targetId: z.string().describe('ID of the target memory'),
      linkType: z.enum(['related_to', 'caused_by', 'contradicts', 'elaborates', 'superseded_by', 'part_of'])
        .describe('Relationship type between the memories'),
      strength: z.number().min(0).max(1).optional().describe('Link strength 0.0–1.0 (default 0.7)'),
    },
    async ({ sourceId, targetId, linkType, strength }) => {
      log.info('memory_link called', forLogArgs({ sourceId, targetId, linkType, strength }));
      // Both ends must be records this session may change. The link graph is one
      // namespace for everyone who uses the store, and retrieval follows links: a
      // link onto a record other people are shown puts the linked text in front
      // of them too, and a hundred thousand links are walked at every injection.
      await ensureCollection();
      const allowed = new Set((await writableHere([sourceId, targetId])).ids);
      if (!allowed.has(sourceId) || !allowed.has(targetId)) {
        return { content: [{ type: 'text' as const, text: NO_SUCH_HERE }], isError: true };
      }
      const link = await storeLink({
        sourceId,
        targetId,
        linkType: linkType as 'related_to' | 'caused_by' | 'contradicts' | 'elaborates' | 'superseded_by' | 'part_of',
        strength,
      });
      return {
        content: [{
          type: 'text' as const,
          text: `Link created: ${link.id} (${linkType}: ${sourceId} → ${targetId}, strength: ${link.strength})`,
        }],
      };
    },
  );

  // ── memory_goal ──────────────────────────────────────────────────────
  // Convenience tool for managing goals. Goals are regular memories with
  // goal:{status} tags, but this tool reduces friction for creating and
  // updating them. Goals are surfaced at every session start in the
  // Active Goals section.
  // Setting or restating a goal through this tool is the deliberate act that
  // makes it the user's. If the record it landed on had been marked external by
  // the pipeline — saved through memory_save with a goal tag, after an outside
  // read — the mark is lifted here, as memory_save with `supersedes` raises
  // trust. The key is REMOVED rather than set to `tool`: the session that saved
  // the record may be attributed again, and attribution touches only `tool`.
  const claimGoal = async (id: string): Promise<void> => {
    const [point] = await db.retrieve({ ids: [id], with_payload: true, with_vector: false });
    // `tool` too: a goal-tagged memory_save that has not been attributed yet
    // would be marked external LATER, when its session is captured — undoing a
    // claim the user had already made.
    const origin = (point?.payload as Record<string, unknown> | undefined)?.origin;
    if (origin === 'external' || origin === 'tool') {
      await db.setPayload({ points: [id], payload: { origin: null }, wait: true });
    }
  };

  server.tool(
    'memory_goal',
    'Create or update a goal. Goals persist across sessions and are surfaced at every session start for accountability. ' +
      'Pass goalId (from the Active Goals section or a prior memory_goal result) when updating an existing goal — ' +
      'every Active Goals entry includes its goalId. Updating mutates the goal in place, so its history stays in one record.',
    {
      description: z.string().describe('What the goal is — clear and specific'),
      status: z.enum(['active', 'completed', 'abandoned']).describe('Goal status'),
      progress: z.string().optional().describe('Current progress or notes on this goal (replaces the previous note)'),
      goalId: z.string().optional().describe('ID of the goal to update in place. Omit only when creating a genuinely new goal.'),
      project: z.string().optional().describe('Project this goal belongs to (auto-detected if omitted)'),
    },
    async ({ description, status, progress, goalId, project }) => {
      log.info('memory_goal called', forLogArgs({ status, goalId, description }));
      await ensureCollection();

      if (goalId) {
        // A goal of a private project is changed from that project's sessions.
        // Elsewhere it is a line with no text and no id; an id that reached this
        // call anyway does not open it.
        if (!(await writableHere([goalId])).ids.length) {
          return { content: [{ type: 'text' as const, text: NO_SUCH_HERE }], isError: true };
        }
        const updated = await updateGoal({
          goalId, status, description, progress, sessionProject: sessionProjectOf(defaultProject) ?? null,
        });
        if (!updated) {
          return {
            content: [{
              type: 'text' as const,
              text: `No goal found with id ${goalId}. Check the goalId in the Active Goals section, ` +
                'or omit goalId to create a new goal.',
            }],
          };
        }
        await claimGoal(updated.id);
        return {
          content: [{
            type: 'text' as const,
            text: `Goal updated in place: ${updated.id} (${status}) — "${updated.content}"`,
          }],
        };
      }

      const result = await createOrUpdateGoal({
        description,
        status,
        progress,
        tags: ensureProjectTag([`goal:${status}`], project, defaultProject),
        sessionProject: sessionProjectOf(defaultProject) ?? null,
      });

      await claimGoal(result.id);
      return {
        content: [{
          type: 'text' as const,
          text: result.created
            ? `Goal ${status}: ${result.id} — "${description}"`
            : `Matched an existing goal and updated it in place: ${result.id} (${status}) — "${result.content}". ` +
              `Pass goalId: "${result.id}" next time to update it directly.`,
        }],
      };
    },
  );

  // ── memory_pattern ───────────────────────────────────────────────────
  // Pattern tripwires (v0.4): user-defined phrasings the inject hook flags in
  // the user's own prompts. The goals discipline — ordinary memories, a tag
  // lifecycle, in-place updates — with all the logic in patterns.ts.
  //
  // Logs carry the action and the NAME only. Cues, reactions, exemplars and
  // descriptions are personal data and never reach jarilo.log.
  server.tool(
    'memory_pattern',
    'Manage pattern tripwires: recurring phrasings in the USER\'s prompts that the inject hook flags '
    + 'with a one-line signal. Actions: create (name, description, cues, reaction required; exemplars, '
    + 'links optional), update (by patternId or name; partial), mute / unmute, list. Edits take effect '
    + 'at the next injection (the next session half).',
    {
      action: z.enum(['create', 'update', 'mute', 'unmute', 'list']).describe('What to do'),
      name: z.string().optional().describe('Pattern name, kebab-case, 3-32 chars. Unique; cannot be changed.'),
      patternId: z.string().optional().describe('Pattern id, as an alternative to name for update/mute/unmute'),
      description: z.string().optional().describe('One paragraph: what the pattern is. Required for create.'),
      cues: z.array(z.string()).optional().describe(
        '1-12 cues, 4-120 chars each. A phrase matches case-insensitively at word boundaries; '
        + '"/regex/" or "/regex/i" is a regex (no other flags).',
      ),
      reaction: z.string().optional().describe('One line, at most 200 chars: what the signal tells the assistant to do'),
      exemplars: z.array(z.string()).optional().describe('0-4 example utterances, at most 300 chars each (semantic tier)'),
      links: z.array(z.string()).optional().describe('0-8 memory ids worth reading when the signal fires'),
      project: z.string().optional().describe('Project tag. Omit — patterns are about the person, not a repo.'),
      verbose: z.boolean().optional().describe('list only: include cues, reaction, exemplars and links'),
    },
    async ({ action, name, patternId, description, cues, reaction, exemplars, links, project, verbose }) => {
      log.info('memory_pattern called', forLogArgs({ action, name, patternId }));
      await ensureCollection();

      const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
      const refused = (t: string) => ({ content: [{ type: 'text' as const, text: t }], isError: true });
      const label = (p: PatternRecord) => `"${p.name}" (${p.status}, id: ${p.id})`;

      try {
        if (action === 'list') {
          const visibleTo = sessionProjectOf(defaultProject) ?? null;
          const patterns = await listPatterns({ visibleTo });
          if (!patterns.length) return text('No patterns defined.');
          // Fires from episode outcomes, when the capture pipeline has recorded
          // any. A stats failure costs the counts, never the listing.
          let stats: PatternStat[] = [];
          try { stats = await recentPatternStats(7, undefined, { visibleTo }); } catch { /* listed without counts */ }
          const lines = patterns.map((p) => {
            const stat = stats.find((s) => s.name === p.name);
            const fired = stat ? `, fired ${stat.fired}× this week (engaged ${stat.engaged}×)` : '';
            const head = `- ${p.name} [${p.status}] — ${p.cues.length} cue${p.cues.length === 1 ? '' : 's'}, `
              + `${p.exemplars.length} exemplar${p.exemplars.length === 1 ? '' : 's'}, `
              + `${p.links.length} link${p.links.length === 1 ? '' : 's'}${fired} (id: ${p.id})`;
            if (!verbose) return head;
            return [
              head,
              `  description: ${p.description}`,
              ...p.cues.map((c, i) => `  cue ${i + 1}: ${c}`),
              `  reaction: ${p.reaction}`,
              ...p.exemplars.map((e, i) => `  exemplar ${i + 1}: ${e}`),
              ...(p.links.length ? [`  links: ${p.links.join(', ')}`] : []),
            ].join('\n');
          });
          return text(`Patterns (${patterns.length}), in creation order — the tiebreak when two match:\n${lines.join('\n')}`);
        }

        if (action === 'create') {
          const created = await createPattern({
            name: name ?? '',
            description: description ?? '',
            cues: cues ?? [],
            reaction: reaction ?? '',
            exemplars,
            links,
            // A project named here is held to the rule every other write is
            // (one that is no project name is ignored), and a private
            // project's session files the pattern under it.
            project: isProjectName(project) ? project : undefined,
            sessionProject: detectProject(defaultProject),
          });
          return text(`Pattern created: ${label(created)} — ${created.cues.length} cue(s), `
            + `${created.exemplars.length} exemplar(s). Active from the next injection.`);
        }

        if (!patternId && !name) return refused('memory_pattern: pass patternId or name');
        const unknown = () => refused(`memory_pattern: no pattern ${patternId ? `with id ${patternId}` : `named "${name}"`}`);

        // A pattern of no private project is muted and unmuted from anywhere.
        // One that is a private project's is like every other record of it:
        // unknown where it is not shown, and read-only where it is only shown,
        // being released. An update writes text, so it keeps to the session's
        // domain: a private project's words must not reach a pattern that every
        // other project is shown.
        const target = await findPattern({ patternId, name });
        const here = sessionProjectOf(defaultProject) ?? null;
        if (target && !sameDomain(here, target) && (action === 'update' || !sameDomain(null, target))) {
          return hiddenFrom(here, target) ? unknown() : refused(NO_SUCH_HERE);
        }

        if (action === 'update') {
          const updated = await updatePattern({ patternId, name, description, cues, reaction, exemplars, links });
          if (!updated) return unknown();
          return text(`Pattern updated in place: ${label(updated)}. Takes effect at the next injection.`);
        }

        const status = action === 'mute' ? 'muted' : 'active';
        const result = await setPatternStatus({ patternId, name }, status);
        if (!result) return unknown();
        return text(`Pattern ${action}d: ${label(result)}. All its data is kept. Takes effect at the next injection.`);
      } catch (err) {
        if (err instanceof PatternValidationError) return refused(`memory_pattern: ${err.message}`);
        throw err;
      }
    },
  );

  // ── memory_share / memory_unshare ──
  // The team space is the one place a memory is visible to everyone who uses
  // this store, and these two tools are the only way in and out of it.
  server.tool(
    'memory_share',
    'Publish ONE of your own memories to the team space, where everyone who uses this store can read it. '
      + 'A copy is published, marked with your name; your own memory stays private and unchanged. Facts only — '
      + 'never an episode, a goal or a pattern. Call this only when the user asks for something to be shared with the team.',
    { id: z.string().describe('Id of your memory to publish (from memory_save, memory_search or the injected context)') },
    async ({ id }) => {
      log.info('memory_share called', forLogArgs({ id }));
      await ensureCollection();
      // Publishing marks the source as published: a change to it, so it is
      // asked like every other change made by id.
      if (!(await writableHere([id])).ids.length) {
        return { content: [{ type: 'text' as const, text: NO_SUCH_HERE }], isError: true };
      }
      try {
        const result = await shareMemory(id);
        const said = result.status === 'published'
          ? `Published to the team space as ${result.id}. Everyone using this store can now read it; memory_unshare withdraws it.`
          : result.status === 'already'
            ? `Already published, as ${result.id}. Nothing changed.`
            : `The team space already says this (record ${result.id}, published by ${result.publishedBy}). Nothing was added.`;
        return { content: [{ type: 'text' as const, text: said }] };
      } catch (err) {
        if (err instanceof TeamError) {
          return { content: [{ type: 'text' as const, text: `memory_share: ${err.message}` }], isError: true };
        }
        throw err;
      }
    },
  );

  server.tool(
    'memory_unshare',
    'Withdraw a record from the team space. Only the person who published it, or an admin, can. '
      + "The publisher's own private memory is not touched.",
    { id: z.string().describe('Id of the team record, or of your own memory it was published from') },
    async ({ id }) => {
      log.info('memory_unshare called', forLogArgs({ id }));
      await ensureCollection();
      const elsewhere = new Error(NO_SUCH_HERE);
      // Withdrawing changes the memory the record was published from, so it is
      // asked like every other change made by id — of every session, an admin's
      // too: on a single-user install every session is one. A source that is
      // gone is changed by nothing, and its publisher may still withdraw.
      const asPublisher = {
        admin: false,
        assertMayChange: async (sourceId: string) => {
          if ((await db.ownedIds([sourceId])).length && !(await writableHere([sourceId])).ids.length) throw elsewhere;
        },
      };
      try {
        // As the publisher first, and only then as an admin: an admin's right is
        // needed for somebody else's record alone, and withdrawing that one
        // changes nothing of theirs.
        const result = await unshareMemory(id, asPublisher).catch((err: unknown) => {
          if (err instanceof TeamError && callerIsAdmin()) return unshareMemory(id, { admin: true });
          throw err;
        });
        return {
          content: [{ type: 'text' as const, text: `Withdrawn from the team space: ${result.id} (published by ${result.publishedBy}).` }],
        };
      } catch (err) {
        if (err === elsewhere) return { content: [{ type: 'text' as const, text: NO_SUCH_HERE }], isError: true };
        if (err instanceof TeamError) {
          return { content: [{ type: 'text' as const, text: `memory_unshare: ${err.message}` }], isError: true };
        }
        throw err;
      }
    },
  );

  return server;
}
