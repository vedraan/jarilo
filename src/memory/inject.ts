// ─── Context Injection ──────────────────────────────────────────────
// Builds the context window that gets returned by memory_load at session start.
//
// Steps (in order):
//   1. Auto-consolidate: promote eligible memories, then prune dead ones
//   2. Fetch pinned memories: long-tier, high importance, top 5
//
// NOTE (v0.3.6): step 1 is CONDITIONAL and off on the injection path —
// `gatherContext(..., consolidate)` — and the flow now ends in TWO renderings,
// not one. `renderFull` is what buildContextWindow has always produced;
// `renderCompact` is a budgeted head that fits Claude Code's 10,000-byte inline
// limit, ordered so the behaviour-driving sections lead. See buildContextBundle.
//   3. Fetch recent episodes: latest 3 session narratives
//   4. Semantic search: find memories relevant to the current task
//   5. Deduplicate: remove search results that overlap with pinned memories
//   6. Touch: reset the decay clock on what was shown, WITHOUT counting access
//   7. Format: output "Core Memories", "Recent Sessions", and "Relevant Context"
//   8. Intuition signals (project-scoped, when interesting)
//   9. Emotional priming from most recent episode, only if it is recent
//  10. Active goals (goal:active, scoped to this project), plus a compact
//      view of OTHER projects' stalled goals (global accountability)
//  11. Engagement prompts (accountability, stale goals, mood continuity)
//  12. Behavioral directive (save reminders, engagement instructions)
//
// The output is a markdown string that Claude reads at session start to
// understand the user, the project, and any relevant prior context.
//
// Everything here competes for the same scarce resource: the reader's attention
// at the start of a session. A section that is usually noise costs more than it
// saves, because it teaches the reader to skim past the section next to it. So
// stale things are labelled as stale (episode ages), things that only apply
// elsewhere are dropped (other projects' goals), and signals that were really
// word-frequency counts are gone (recurring patterns).

import { touchDisplayed, getAllMemories, getMemoriesByTag, getRecentEpisodes, promoteMemories, pruneMemories, countExternalShown } from './store.js';
import { multiHopRetrieve } from './retrieval.js';
import type { RetrievalResult } from './retrieval.js';
import { computeIntuitionSignals, formatIntuitionSignals } from './intuition.js';
import type { IntuitionSignals } from './intuition.js';
import type { Memory } from '../types/memory.js';
import { EXTERNAL_LEGEND, TEAM_LEGEND, isPatternTagged, oneLine, originMark, shownContent, shownTags, stateMark } from '../types/memory.js';
import { recordShown } from './team.js';
import { hiddenFrom, hiddenProjectTags, privateProjects, sameDomain, shownTo } from '../scope.js';
import type { Episode } from '../types/memory.js';
import { calculateImportance } from './decay.js';
import { listPatterns, recentPatternStats } from './patterns.js';
import type { PatternStat } from './patterns.js';
import { externalOmittedLine } from '../external-unattended.js';
import { createLogger } from '../logger.js';

const log = createLogger('inject');

/**
 * Fetch "pinned" memories: long-tier memories with high effective importance.
 * These form the stable core of every session — user identity, preferences,
 * key architectural facts that should always be present.
 *
 * Uses calculateImportance() (decayed value), not the stored importance,
 * so truly stale long-tier memories don't get pinned.
 *
 * Returns at most 5 to keep the core section focused.
 */
async function getPinnedMemories(
  sessionProject: string | null = null,
  privates: readonly string[] = privateProjects(),
): Promise<Memory[]> {
  // A record of a private project is core to no session but its own, and a
  // released one is core everywhere, anonymous. Decided as they are loaded, so
  // before the top five are taken, and those five are five.
  const all = await getAllMemories('long', { withVector: false, visibleTo: sessionProject, privates });

  // Pre-calculate importance once per memory to avoid redundant calls
  // in the filter and sort (calculateImportance is pure but not free).
  // confidence > 0 excludes superseded memories: getAllMemories does not
  // filter them, so a corrected fact could still be pinned into every
  // session's Core Memories alongside its own replacement.
  //
  // Goals are excluded too. They have their own section, with their own
  // project scoping and progress-based staleness, and a goal that drifted into
  // long-tier was appearing in Core Memories as well — presented twice, and
  // the Core Memories copy bypassed the project filter entirely, so a jarilo
  // session opened with two goals from an unrelated project as its core context.
  const withImportance = all
    .filter((m) => m.confidence > 0)
    .filter((m) => !m.tags.some((t) => t.startsWith('goal:')))
    // Patterns too: long-tier and important by construction, so they would
    // otherwise take Core Memories slots in every session, and they have their
    // own channel (the snapshot the hook matches against).
    .filter((m) => !isPatternTagged(m.tags))
    // Outside content is never core. It is capped below the long tier when it
    // is stored; this is the same rule for one that got there some other way.
    .filter((m) => m.origin !== 'external')
    .map((m) => ({
      memory: m,
      effective: calculateImportance(m),
    }));

  return withImportance
    .filter((item) => item.effective > 0.5)
    .sort((a, b) => b.effective - a.effective)
    .slice(0, 5)
    .map((item) => item.memory);
}

/** Format a memory as a markdown bullet point with optional tags, score, and metadata. */
function formatMemory(m: Memory, score?: number): string {
  const shown = shownTags(m);
  const tags = shown.length ? ` [${shown.join(', ')}]` : '';
  const scoreStr = score !== undefined ? ` (relevance: ${score.toFixed(2)})` : '';
  const sentimentStr = m.sentiment && m.sentiment !== 'neutral' ? ` [${m.sentiment}]` : '';
  let line = `- ${originMark(m)}${stateMark(m)}${shownContent(m)}${tags}${sentimentStr}${scoreStr}`;
  if (m.snippet) {
    // The excerpt follows the rule of the text it belongs to: one line when marked.
    line += `\n  > ${(originMark(m) ? oneLine(m.snippet) : m.snippet).slice(0, 200)}`;
  }
  return line;
}

const DAY_MS = 86_400_000;

/** Whole days between now and an ISO timestamp. */
function daysAgo(iso: string, now: number): number {
  return Math.floor((now - new Date(iso).getTime()) / DAY_MS);
}

/**
 * Human-readable age, for episode headers.
 *
 * Only rendered past 14 days. Under the heading "Recent Sessions", a bare date
 * reads as recent — six-month-old episodes were being presented as if they were
 * last week's, which is actively misleading about what the system knows.
 */
function relativeAge(days: number): string {
  if (days < 45) return `${days} days ago`;
  const months = Math.round(days / 30);
  if (months < 18) return `${months} month${months === 1 ? '' : 's'} ago`;
  const years = Math.round(days / 365);
  return `${years} year${years === 1 ? '' : 's'} ago`;
}

/** Episodes older than this get an explicit age in their header. */
const EPISODE_AGE_LABEL_DAYS = 14;

/** Past this, the newest episode is old enough that the section needs a caveat. */
const EPISODE_SECTION_WARN_DAYS = 30;

/** Emotional priming is only meaningful while the mood it describes is current. */
const PRIMING_MAX_AGE_DAYS = 7;

/** Format an episode as a markdown block with full experiential detail. */
function formatEpisode(ep: Episode, now: number): string {
  const lines: string[] = [];
  const date = ep.createdAt.split('T')[0];
  const age = daysAgo(ep.createdAt, now);
  const ageMarker = age > EPISODE_AGE_LABEL_DAYS ? ` (${relativeAge(age)})` : '';
  const sentimentMarker = ep.sentiment !== 'neutral' ? ` [${ep.sentiment}]` : '';
  const moodMarker = ep.mood ? ` — ${ep.mood}` : '';

  lines.push(`### ${date}${ageMarker}${sentimentMarker}${moodMarker}`);
  lines.push(ep.summary);

  if (ep.keyDecisions.length) {
    lines.push('**Decisions:** ' + ep.keyDecisions.join('; '));
  }
  if (ep.turningPoints?.length) {
    lines.push('**Turning points:** ' + ep.turningPoints.join('; '));
  }
  if (ep.surprises?.length) {
    lines.push('**Surprises:** ' + ep.surprises.join('; '));
  }

  return lines.join('\n');
}

/**
 * Generate a 1-line emotional priming note from the most recent episode.
 * Contextual adaptation — uses past session mood to inform current approach.
 */
function buildEmotionalPriming(episodes: Episode[], now: number): string | null {
  if (!episodes.length) return null;
  const latest = episodes[0];
  if (!latest.mood && latest.sentiment === 'neutral') return null;

  // A mood only primes while it is still the current mood. "Last session was
  // solid, keep the rhythm going" opening a session six months later is worse
  // than no priming at all — it asserts continuity that does not exist.
  if (daysAgo(latest.createdAt, now) > PRIMING_MAX_AGE_DAYS) return null;

  const date = latest.createdAt.split('T')[0];
  const mood = latest.mood ?? latest.sentiment;

  // Map mood/sentiment to a forward-looking priming note
  const moodLower = mood.toLowerCase();
  let priming: string;
  if (moodLower.includes('frustrat') || moodLower.includes('negative') || moodLower.includes('stuck')) {
    priming = 'Last session was rough. Check in on how things are going before diving in.';
  } else if (moodLower.includes('breakthrough') || moodLower.includes('eureka') || moodLower.includes('triumph')) {
    priming = 'Last session ended on a high. Build on that momentum.';
  } else if (moodLower.includes('positive') || moodLower.includes('steady') || moodLower.includes('craft')) {
    priming = 'Last session was solid. Keep the rhythm going.';
  } else {
    priming = `Last session mood: ${mood}.`;
  }

  return `*${date} — ${priming}*`;
}

/**
 * Days since a goal last saw actual progress.
 *
 * Deliberately NOT `lastAccessed`: injection touches every goal it displays,
 * so lastAccessed measures days-since-last-session and every goal reads as
 * fresh no matter how long it has been stalled. progressAt only moves when
 * memory_goal is called, and falls back to createdAt for goals that predate
 * the field — a goal nobody has updated since creation is, correctly, as stale
 * as it is old.
 */
function daysSinceProgress(goal: Memory, now: number): number {
  const reference = new Date(goal.progressAt ?? goal.createdAt).getTime();
  return Math.floor((now - reference) / DAY_MS);
}

/**
 * Keep goals that belong to the current project, plus goals with no project tag
 * at all (they are life-level or predate project tagging, so they apply
 * everywhere).
 *
 * A jarilo session was being handed another project's goals and asked to
 * hold the user accountable for them. Accountability prompts about work the
 * session cannot touch train the reader to skip the section.
 *
 * JARILO_GOALS_ALL=1 restores the old cross-project behaviour.
 */
function scopeGoalsToProject(goals: Memory[], project?: string): Memory[] {
  if (process.env.JARILO_GOALS_ALL === '1') return goals;
  if (!project) return goals;

  const own = `project:${project}`;
  return goals.filter((g) => {
    const projectTags = g.tags.filter((t) => t.startsWith('project:'));
    return projectTags.length === 0 || projectTags.includes(own);
  });
}

/**
 * A goal as the board carries it. `readOnly` marks one this session may not
 * change (sameDomain()): it is listed without its id, and nobody is asked about
 * it — memory_goal would refuse whatever the answer was.
 */
type BoardGoal = Memory & { readOnly?: boolean };

/** What stands on a goal's line where its id goes. */
function goalHandle(goal: BoardGoal): string {
  return goal.readOnly ? 'read-only here' : `id: ${goal.id}`;
}

/** Trim long goal content for the compact cross-project listing. */
function trimContent(content: string, max = 140): string {
  const cut = clipChars(content, max);
  return cut === content ? content : `${cut}…`;
}

/**
 * A goal of a private project, as a session in another project may see it:
 * that there is one, and how long it has been still. Not its text, not its
 * project's name. The id stays, and so do the dates the staleness is read from.
 */
function concealGoal(goal: Memory): Memory {
  // No id either. The id of a goal is a handle: memory_goal updates the goal it
  // names, and this line is an invitation to do something about it.
  return { ...goal, id: 'not shown here', content: 'A goal in a private project', tags: ['goal:active', 'project:private'], snippet: undefined };
}

/** Name of the first project tag, for labelling a goal outside the current project. */
function projectLabel(goal: Memory): string {
  const tag = goal.tags.find((t) => t.startsWith('project:'));
  return tag ? tag.slice('project:'.length) : 'general';
}

/** Days idle before a cross-project goal earns a line in someone else's session. */
const CROSS_PROJECT_NAG_DAYS = 7;

/** Cap on cross-project lines — this is accountability, not a second goal board. */
const CROSS_PROJECT_NAG_LIMIT = 5;

/**
 * Compact accountability view of OTHER projects' stalled goals.
 *
 * Project scoping keeps Active Goals focused, but it also made every session
 * blind to the rest of the board — and the intended dynamic is a peer who
 * notices that a goal elsewhere went quiet regardless of which repo is
 * open (a design decision, 2026-09-30). The compromise: goals from other
 * projects appear only once they have STALLED. A fresh goal belongs to its own
 * project's sessions; a stalled one is exactly what a friend would bring up.
 *
 * JARILO_GOALS_NAG=0 disables the section and its prompts.
 */
function formatCrossProjectGoals(otherGoals: BoardGoal[], now: number): string | null {
  if (process.env.JARILO_GOALS_NAG === '0') return null;

  const stalled = otherGoals
    .map((goal) => ({ goal, idle: daysSinceProgress(goal, now) }))
    .filter((e) => e.idle >= CROSS_PROJECT_NAG_DAYS)
    .sort((a, b) => b.idle - a.idle)
    .slice(0, CROSS_PROJECT_NAG_LIMIT);

  if (!stalled.length) return null;

  const lines = stalled.map(({ goal, idle }) =>
    `- [${projectLabel(goal)}] ${trimContent(goal.content)} — ${idle} days without progress (${goalHandle(goal)})`);

  return '## Other Projects — Stalled Goals\n' + lines.join('\n');
}

/**
 * Format active goals as a markdown section.
 * Goals are regular memories tagged with goal:active.
 *
 * Each line carries its full goalId so the model can update the goal in place
 * via memory_goal rather than creating a near-duplicate of it.
 */
function formatGoals(goals: BoardGoal[]): string | null {
  if (!goals.length) return null;

  const now = Date.now();
  const lines: string[] = [];

  for (const goal of goals) {
    const created = goal.createdAt.split('T')[0];
    const idle = daysSinceProgress(goal, now);

    let staleness = '';
    if (goal.origin === 'external' || goal.readOnly) {
      // Listed — with its mark, or without its id. Nobody is to be asked why it
      // has not moved.
    } else if (idle >= 30) {
      staleness = ` **[${idle} days without progress — ask if this should be kept or abandoned]**`;
    } else if (idle >= 7) {
      staleness = ` **[${idle} days without progress — ask what's blocking progress]**`;
    }

    const set = goal.readOnly ? `(set: ${created}) (${goalHandle(goal)})` : `(set: ${created}, ${goalHandle(goal)})`;
    lines.push(`- ${originMark(goal)}${shownContent(goal)} ${set}${staleness}`);
  }

  return '## Active Goals\n' + lines.join('\n');
}

/** Most patterns the "Pattern signals" line names, by fire count. */
const PATTERN_LINE_LIMIT = 2;

/**
 * The 7-day pattern-signal line (v0.4), or null when nothing fired.
 *
 * Strictly a count. Jarilo raised each flag at the time; what the assistant
 * does with a weekly tally is its own call, so no advice is attached here.
 */
function patternSignalsLine(stats: PatternStat[] | undefined): string | null {
  const fired = (stats ?? []).filter((s) => s.fired > 0).slice(0, PATTERN_LINE_LIMIT);
  if (!fired.length) return null;
  return `Pattern signals (7d): ${fired.map((s) => `${s.name} fired ${s.fired}×, engaged ${s.engaged}×`).join('; ')}`;
}

/**
 * Build engagement prompts — direct, honest conversation starters.
 * These push the user on stale goals, acknowledge mood, and surface patterns.
 * Tone: trusted collaborator who cares, not cautious assistant.
 */
function buildEngagementPrompts(
  goals: BoardGoal[],
  otherGoals: BoardGoal[],
  episodes: Episode[],
  now: number,
  patternStats?: PatternStat[],
): string | null {
  const prompts: string[] = [];

  // 1. Stale goals — direct accountability, measured from real progress
  for (const goal of goals) {
    // Nobody is asked about "a goal you set" when the pipeline marked it as
    // drawn from outside content. It is listed, with its mark, and that is all.
    // Nor about one this session cannot change.
    if (goal.origin === 'external' || goal.readOnly) continue;
    const idle = daysSinceProgress(goal, now);

    if (idle >= 30) {
      prompts.push(
        `You set a goal "${goal.content}" but haven't made progress on it in ${idle} days. Should we keep it, rework it, or drop it?`,
      );
    } else if (idle >= 7) {
      prompts.push(
        `"${goal.content}" hasn't had progress in ${idle} days. What's blocking you?`,
      );
    }
  }

  // 1b. Cross-project accountability — the two stalest goals from elsewhere.
  // Deliberately global (a design decision, 2026-09-30): a peer keeps the whole
  // board in view. But two lines of it, not the board itself — the section
  // above already lists the stalled goals; this is the voice that asks.
  if (process.env.JARILO_GOALS_NAG !== '0') {
    const crossStalled = otherGoals
      .filter((goal) => !goal.readOnly)
      .map((goal) => ({ goal, idle: daysSinceProgress(goal, now) }))
      .filter((e) => e.idle >= 14)
      .sort((a, b) => b.idle - a.idle)
      .slice(0, 2);

    for (const { goal, idle } of crossStalled) {
      prompts.push(
        idle >= 30
          ? `Cross-project check-in: "${trimContent(goal.content, 100)}" (${projectLabel(goal)}) has had nothing for ${idle} days. Keep it, rework it, or admit it's dead?`
          : `Cross-project check-in: "${trimContent(goal.content, 100)}" (${projectLabel(goal)}) has been quiet for ${idle} days — what's blocking it?`,
      );
    }
  }

  // 2. Episode mood continuity — only while "last session" is still recent.
  // Asking whether to pick up where we left off, about a session from March,
  // is not continuity.
  if (episodes.length && daysAgo(episodes[0].createdAt, now) <= PRIMING_MAX_AGE_DAYS) {
    const latest = episodes[0];
    const mood = latest.mood ?? latest.sentiment;
    const moodLower = mood.toLowerCase();

    if (moodLower.includes('frustrat') || moodLower.includes('negative') || moodLower.includes('stuck')) {
      prompts.push(
        `Last session was tough (${mood}). Want to pick up where we left off or start fresh?`,
      );
    }

    // Surface unresolved surprises
    if (latest.surprises?.length) {
      const surprise = latest.surprises[0];
      prompts.push(`Last session had a surprise: "${surprise}" — any follow-up needed?`);
    }
  }

  // Recurring "patterns" deliberately omitted: findRecurringPatterns() counts
  // words in episode summaries, so it produced prompts asking why "memory" and
  // "session" weren't progressing. Available via memory_intuition.

  // 3. Pattern tripwires (v0.4): how often each fired this week, and how often
  // the conversation engaged. Last, and only when something fired, so a
  // context without signals renders exactly as it did before.
  const patternLine = patternSignalsLine(patternStats);
  if (patternLine) prompts.push(patternLine);

  if (!prompts.length) return null;
  return '## Session Prompts\n' + prompts.map((p) => `- ${p}`).join('\n');
}

/**
 * Behavioral directive, as its lines rather than as one blob.
 *
 * The compact rendering needs a three-line version of this, and a three-line
 * version written out by hand would be a second copy of the same instructions —
 * free to drift from this one, and nothing would notice. So the lines are the
 * source and the compact form is DERIVED from them: pick the three that carry
 * the behaviours injection exists to drive, strip the markdown emphasis, and
 * condense each at a sentence boundary.
 */
const DIRECTIVE_LINES = [
  "- **Save memories as you go** (memory_save). Don't batch to end of session — sessions end without warning.",
  '- When you learn something new about the user, the project, or a decision — save it immediately.',
  '- When a goal is achieved or abandoned, call `memory_goal` with its `goalId` — it updates that\n'
    + '  goal in place. Do NOT save a new memory tagged goal:completed; that creates a duplicate goal.',
  '- **Be an accountability partner.** Ask about goals, call out stalled progress, push when needed.',
  '- The user wants to be challenged, not coddled. Direct honesty over cautious hedging.',
];

/** Behavioral directive — re-injects save/engagement instructions every session. */
const BEHAVIORAL_DIRECTIVE = `## Remember\n${DIRECTIVE_LINES.join('\n')}`;

/**
 * Which directive lines survive the compact budget: deliberate saves, goal
 * identity, and the accountability stance. Indices into DIRECTIVE_LINES, so a
 * reordering there is a one-line fix here rather than a silent change of
 * meaning.
 */
const COMPACT_DIRECTIVE_LINES = [0, 2, 3];

/**
 * Longest a condensed directive line may be before it is cut.
 *
 * 200 rather than 120 because at 120 the goal-identity line lost its second
 * sentence — "Do NOT save a new memory tagged goal:completed; that creates a
 * duplicate goal." That sentence is the whole reason the line is in the compact
 * set: without it a complying model creates the duplicate the in-place update
 * exists to prevent. 80 bytes to keep an instruction that works.
 */
const COMPACT_DIRECTIVE_MAX = 200;

/**
 * Shorten a line at the last sentence boundary that fits, falling back to a
 * hard cut. Cutting mid-clause reads as damage; cutting at a full stop reads as
 * brevity.
 */
function condense(line: string, max: number): string {
  const flat = line.replace(/\*\*/g, '').replace(/\s*\n\s+/g, ' ');
  if (flat.length <= max) return flat;

  // Every cut is marked, including a tidy one: SPEC-v0.3.6 requires it, and a
  // sentence that merely stops reads as the whole instruction.
  const boundary = flat.lastIndexOf('. ', max);
  if (boundary > max * 0.4) return `${flat.slice(0, boundary + 1)}…`;
  return `${clipChars(flat, max)}…`;
}

/** The three-line directive the compact rendering carries. */
function compactDirective(): string {
  const lines = COMPACT_DIRECTIVE_LINES
    .map((i) => condense(DIRECTIVE_LINES[i], COMPACT_DIRECTIVE_MAX));
  return `## Remember\n${lines.join('\n')}`;
}

/**
 * Build the full context window for a new session.
 *
 * @param sessionQuery - Brief description of the current task (from memory_load).
 *   Used as the semantic search query to find relevant context.
 * @param topK - Max number of search results to include.
 * @param project - Optional project name. When provided, search prioritizes
 *   memories tagged with this project, then supplements with cross-project results.
 */
/**
 * Everything one injection retrieves, assembled once.
 *
 * The split exists because v0.3.6 needs TWO renderings of the same session's
 * memory — the full context, and a compact head that fits inside Claude Code's
 * 10,000-byte inline limit — and building them from two retrieval passes would
 * double every side effect this function has: two consolidations, two sets of
 * touches, two sets of embeddings. So retrieval happens here, once, and the
 * renderers below are pure.
 *
 * Exported for tests only: the byte-identity check for the refactor needs to
 * render the same parts through both the new renderer and a frozen copy of the
 * old one.
 */
export interface ContextParts {
  now: number;
  pinned: Memory[];
  episodes: Episode[];
  uniqueDirect: RetrievalResult[];
  uniqueLinked: RetrievalResult[];
  crossProjectDirect: RetrievalResult[];
  crossProjectLinked: RetrievalResult[];
  intuitionSignals: IntuitionSignals | null;
  goals: BoardGoal[];
  otherGoals: BoardGoal[];
  /** Pattern fires over the last 7 days (v0.4). Optional: absent renders as before. */
  patternStats?: PatternStat[];
  /**
   * Present only when external memories were left out of this gather, with how many
   * the store holds that the session could otherwise be shown. Absent renders as before.
   */
  externalOmitted?: { count: number };
}

/** What a gather can be asked beyond its arguments. */
export interface GatherOptions {
  /** Leave out every memory of outside origin, and say so. For a session without permission prompts. */
  omitExternal?: boolean;
}

/** The project of the session being served: `sessionProject` where the caller knows it, else `project`. */
function servedSession(project: string | undefined, sessionProject: string | null | undefined): string | null {
  return sessionProject !== undefined ? sessionProject : (project ?? null);
}

/**
 * Retrieve and assemble, without rendering.
 *
 * `consolidate` controls the opening promote+prune pass. It must be FALSE for
 * the injection hook. Until v0.3.5 the marker was claimed once per session id
 * forever, so this maintenance ran once per session; now the capture hooks
 * release the marker at every PreCompact and SessionEnd, so injection happens
 * once per session HALF and would pay for promote+prune at every compaction and
 * every resume — in front of the user, duplicating work `consolidateSession`
 * already owns at the end of the pipeline. The `memory_load` tool keeps it on:
 * a deliberate mid-session call may be the only maintenance a tool-only session
 * ever runs.
 *
 * Exported for tests only.
 */
export async function gatherContext(
  sessionQuery: string,
  topK = 20,
  project?: string,
  consolidate = true,
  sessionProject?: string | null,
  declared?: readonly string[],
  options: GatherOptions = {},
): Promise<ContextParts> {
  // ── Step 1: Auto-consolidate from previous sessions ──
  // Promote THEN prune, sequentially. Order matters: the rescue path in
  // shouldPromote() can save decaying short-tier memories by promoting them
  // to mid-tier (10x slower decay). If prune ran first or in parallel,
  // those memories would be deleted before promotion could rescue them.
  if (consolidate) {
    const promoted = await promoteMemories('*');
    const pruned = await pruneMemories();
    if (promoted || pruned) {
      log.info('auto-consolidation on load', { promoted, pruned });
    }
  }

  // ── Step 2 + 3 + 4: Fetch pinned + episodes + multi-hop search in parallel ──
  // These are independent reads — safe to parallelize.
  // When a project is specified, do project-scoped search first, then supplement
  // with unscoped cross-project results for serendipitous knowledge transfer.
  // The team space is read here and by the search tool — where memory is shown
  // — and nowhere else.
  // Private projects: the project this session may see, `null` when it has none.
  // Everything gathered below is for showing, so every load is told that project:
  // what it may not see is left out there, and what it sees from outside the
  // project arrives anonymous (shownTo()).
  // The SESSION's project where the caller knows it, and not the one the
  // context is built around: memory_load takes a `project` parameter, and what
  // a session may be shown must not depend on a name it can simply say.
  const visibleTo = servedSession(project, sessionProject);
  // The declaration is read ONCE, here, and handed to everything that asks. A
  // gather that read it again could get a second answer, or none, half way. A
  // caller that has read it already passes it as `declared`.
  const privates = declared ?? privateProjects();
  const hiddenTags = hiddenProjectTags(visibleTo, privates);
  // Left out inside every query below, so that an omitted record does not use up
  // a place; nothing omitted is loaded, so nothing omitted is touched or recorded.
  const omitExternal = options.omitExternal === true;
  const scope = { includeShared: true, visibleTo, privates, ...(omitExternal ? { omitExternal: true } : {}) };

  const projectFilter = project
    ? { tags: [`project:${project}`], ...scope }
    : scope;

  const [pinned, episodes, retrieved] = await Promise.all([
    getPinnedMemories(visibleTo, privates),
    getRecentEpisodes(3, { visibleTo, privates }),
    multiHopRetrieve(sessionQuery, { maxDirectHits: topK }, projectFilter),
  ]);

  // If project-scoped search returned fewer than topK, supplement with cross-project
  let crossProjectResults: typeof retrieved | null = null;
  if (project && retrieved.direct.length < topK) {
    const remaining = topK - retrieved.direct.length;
    crossProjectResults = await multiHopRetrieve(sessionQuery, {
      maxDirectHits: remaining,
      maxLinkedExpansion: 5,
    }, scope);
  }

  // ── Step 5: Deduplicate BEFORE touching ──
  // Pinned memories and episodes take priority — remove from retrieval results.
  // NOTE: retrieved.direct/linked must NOT be seeded here — doing so made every
  // direct hit exclude itself, so "Relevant Context" never rendered (bug shipped
  // in 571a01b). Their IDs are added below, after filtering, so the
  // cross-project supplement still dedupes against them.
  const excludeIds = new Set([
    ...pinned.map((m: Memory) => m.id),
    ...episodes.map((e: Episode) => e.id),
  ]);
  const uniqueDirect = retrieved.direct.filter((r) => !excludeIds.has(r.memory.id));
  // Re-add to excludeIds now that we've filtered
  uniqueDirect.forEach((r) => excludeIds.add(r.memory.id));

  const uniqueLinked = retrieved.linked.filter((r) => !excludeIds.has(r.memory.id));
  uniqueLinked.forEach((r) => excludeIds.add(r.memory.id));

  // Merge cross-project results (if any), excluding already-shown
  const crossProjectDirect = crossProjectResults
    ? crossProjectResults.direct.filter((r) => !excludeIds.has(r.memory.id))
    : [];
  const crossProjectLinked = crossProjectResults
    ? crossProjectResults.linked.filter((r) => !excludeIds.has(r.memory.id))
    : [];

  // ── Step 6: Touch shown memories, WITHOUT counting the access ──
  // Being displayed at session start resets the decay clock (these memories are
  // demonstrably still in play) but must not increment accessCount, which
  // drives promotion at >= 5. Counting display as access meant a memory shown
  // in five sessions promoted itself to long-tier regardless of whether it was
  // ever used — injection manufacturing its own justification.
  //
  // State facts are left out: being shown must not keep "how things stand" alive
  // past the days it was true for. Restating it does (consolidateSession).
  const shownMemories: Memory[] = [
    ...pinned,
    ...uniqueDirect.map((r) => r.memory),
    ...uniqueLinked.map((r) => r.memory),
    ...crossProjectDirect.map((r) => r.memory),
    ...crossProjectLinked.map((r) => r.memory),
  ];
  const allShownIds = [
    ...episodes.map((e: Episode) => e.id),
    ...shownMemories.filter((m) => !m.state).map((m) => m.id),
  ];
  await touchDisplayed(allShownIds);

  // Which team records this reader has now been told. See recordShown.
  recordShown(
    [...uniqueDirect, ...uniqueLinked, ...crossProjectDirect, ...crossProjectLinked]
      .filter((r) => r.memory.publishedBy)
      .map((r) => r.memory.id),
    'injection',
    project,
  );

  // ── Step 7: Fetch active goals (in parallel with nothing — fast scroll) ──
  // Goals are deliberately NOT touched. Their staleness now comes from
  // progressAt, and resetting their decay clock on display is backwards: a goal
  // nobody has moved in two months *should* decay, and refreshing it on sight
  // is how a stalled goal kept looking healthy.
  // Both lists are built whole or not at all: they are assigned only when every
  // step has succeeded, so a failure shows no goals, and never goals as stored.
  let goals: BoardGoal[] = [];
  let otherGoals: BoardGoal[] = [];
  try {
    // A goal-tagged memory the pipeline marked external — saved through
    // memory_save with a goal tag, after an outside read — is NOT filtered out
    // here. Hiding it left no way back: memory_goal folds a new goal into the
    // hidden record and reports success. It is listed with its mark instead,
    // and the prompts below do not speak of it as a goal the user set.
    const allGoals = await getMemoriesByTag('goal:active', omitExternal ? { omitExternal: true } : {});
    const own = scopeGoalsToProject(allGoals, project);
    let elsewhere: Memory[] = [];
    if (allGoals.length !== own.length) {
      // The dropped goals are not discarded: the stalled ones come back as the
      // compact cross-project accountability view further down.
      const kept = new Set(own.map((g) => g.id));
      // Not the goal-tagged memories the pipeline marked external: those are
      // listed, with their mark, in their own project's sessions and nowhere else.
      elsewhere = allGoals.filter((g) => !kept.has(g.id) && g.origin !== 'external');
      log.debug('goals scoped to project', { project, kept: own.length, elsewhere: elsewhere.length });
    }

    // Private projects. A goal of one is never listed in full outside its own
    // sessions — not as this session's (a session with no project is shown
    // every goal, and so is one with JARILO_GOALS_ALL), not as another
    // project's. It stays on the board as a line without its text or its
    // project's name: the nudge is kept, the content is not.
    const concealed = [...own, ...elsewhere].filter((g) => hiddenFrom(visibleTo, g, hiddenTags));

    // The rest is listed. Whether the session may CHANGE each is asked of the
    // record as stored; after that it is shown as shownTo() has it.
    const listed = (from: Memory[]): BoardGoal[] => from.flatMap((g) => shownTo(visibleTo, [g], hiddenTags)
      .map((seen): BoardGoal => (sameDomain(visibleTo, g, privates) ? seen : { ...seen, readOnly: true })));
    const board = listed(own);
    const others = [...listed(elsewhere), ...concealed.map(concealGoal)];
    goals = board;
    otherGoals = others;
  } catch (err) {
    log.warn('goal fetch failed; no goals are listed', { error: err instanceof Error ? err.message : err });
  }

  // ── Step 8: Intuition signals ──
  // Project-scoped, and without recurring patterns — see IntuitionOptions.
  let intuitionSignals: IntuitionSignals | null = null;
  try {
    intuitionSignals = await computeIntuitionSignals(sessionQuery, {
      project,
      visibleTo,
      privates,
      maxFadingTopics: 3,
      includeRecurringPatterns: false,
      ...(omitExternal ? { omitExternal: true } : {}),
    });
  } catch (err) {
    log.warn('intuition signals failed', { error: err instanceof Error ? err.message : err });
  }

  // ── Step 9: Pattern fires over the last week (v0.4) ──
  let patternStats: PatternStat[] = [];
  try {
    patternStats = await recentPatternStats(7, undefined, { visibleTo, privates });
  } catch (err) {
    log.warn('pattern stats failed', { error: err instanceof Error ? err.message : err });
  }

  // What the line says the store holds. Not in the try above: a count that cannot
  // be made is a store that cannot be asked, and a line with a made-up number would
  // be worse than a failed injection, which says so.
  const externalOmitted = omitExternal ? { count: await countExternalShown({ visibleTo, privates }) } : undefined;

  return {
    now: Date.now(),
    pinned,
    episodes,
    uniqueDirect,
    uniqueLinked,
    crossProjectDirect,
    crossProjectLinked,
    intuitionSignals,
    goals,
    otherGoals,
    patternStats,
    ...(externalOmitted ? { externalOmitted } : {}),
  };
}

/**
 * The full rendering — byte-for-byte what buildContextWindow has always
 * produced. Pure: every input comes from ContextParts.
 */
function renderFull(parts: ContextParts): string {
  const {
    now, pinned, episodes, uniqueDirect, uniqueLinked,
    crossProjectDirect, crossProjectLinked, intuitionSignals, goals, otherGoals,
  } = parts;
  const sections: string[] = [];


  // Emotional priming at the top — sets the tone for the session
  const priming = buildEmotionalPriming(episodes, now);
  if (priming) {
    sections.push(priming);
  }

  // Said where it is read first: what is missing is not for the model to guess at.
  if (parts.externalOmitted) sections.push(externalOmittedLine(parts.externalOmitted.count));

  if (pinned.length) {
    sections.push(
      '## Core Memories\n' + pinned.map((m: Memory) => formatMemory(m)).join('\n'),
    );
  }

  if (episodes.length) {
    // When even the newest episode is old, say so plainly. A stale
    // "Recent Sessions" section otherwise reads as "nothing much has happened",
    // when the truth is that nothing was being recorded — a very different
    // thing, and the one worth acting on.
    const newestAge = daysAgo(episodes[0].createdAt, now);
    const header = newestAge > EPISODE_SECTION_WARN_DAYS
      ? `## Recent Sessions\n*No episodes recorded since ${episodes[0].createdAt.split('T')[0]} — consolidation was not running.*\n`
      : '## Recent Sessions';

    sections.push(
      header + '\n' + episodes.map((e: Episode) => formatEpisode(e, now)).join('\n\n'),
    );
  }

  if (uniqueDirect.length) {
    sections.push(
      '## Relevant Context\n' +
        uniqueDirect.map((r) => formatMemory(r.memory, r.vectorScore)).join('\n'),
    );
  }

  if (uniqueLinked.length) {
    sections.push(
      '## Related (via links)\n' +
        uniqueLinked.map((r) => formatMemory(r.memory, r.compositeScore)).join('\n'),
    );
  }

  if (crossProjectDirect.length || crossProjectLinked.length) {
    const crossItems = [
      ...crossProjectDirect.map((r) => formatMemory(r.memory, r.vectorScore)),
      ...crossProjectLinked.map((r) => formatMemory(r.memory, r.compositeScore)),
    ];
    sections.push('## Cross-Project Insights\n' + crossItems.join('\n'));
  }

  // The mark is explained wherever it appears, once.
  if ([...uniqueDirect, ...uniqueLinked, ...crossProjectDirect, ...crossProjectLinked].some((r) => r.memory.origin === 'external')) {
    sections.push(EXTERNAL_LEGEND);
  }
  if ([...uniqueDirect, ...uniqueLinked, ...crossProjectDirect, ...crossProjectLinked].some((r) => r.memory.publishedBy)) {
    sections.push(TEAM_LEGEND);
  }

  // Intuition signals (only rendered when interesting)
  if (intuitionSignals) {
    const intuitionSection = formatIntuitionSignals(intuitionSignals);
    if (intuitionSection) {
      sections.push(intuitionSection);
    }
  }

  // Active goals section
  const goalsSection = formatGoals(goals);
  if (goalsSection) {
    sections.push(goalsSection);
  }

  // Other projects' stalled goals — global accountability, compactly
  const crossGoalsSection = formatCrossProjectGoals(otherGoals, now);
  if (crossGoalsSection) {
    sections.push(crossGoalsSection);
  }

  // Engagement prompts — accountability (local and global) and mood continuity
  const engagementSection = buildEngagementPrompts(goals, otherGoals, episodes, now, parts.patternStats);
  if (engagementSection) {
    sections.push(engagementSection);
  }

  // Behavioral directive — always present as a save/engagement reminder
  sections.push(BEHAVIORAL_DIRECTIVE);

  if (sections.length === 1 && sections[0] === BEHAVIORAL_DIRECTIVE) {
    return 'No memories found yet. This appears to be a fresh start.\n\n' + BEHAVIORAL_DIRECTIVE;
  }

  return sections.join('\n\n');
}

/** Default compact budget: the measured 10,000-byte inline limit, with headroom. */
const DEFAULT_COMPACT_BUDGET = 8000;

/**
 * How many bytes the compact rendering may use.
 *
 * The number is measured, not chosen: `src/tests/measure-inline-threshold.mjs`
 * found Claude Code delivers a `UserPromptSubmit` additionalContext inline and
 * whole up to exactly 10,000 bytes, and from 10,001 persists it to a file and
 * hands the model a ~2.3 KB preview instead. Past the limit there is no partial
 * credit — 10 KB and 24 KB both arrive as ~2.3 KB — so the budget keeps 20 %
 * headroom rather than sitting on the line.
 */
function compactBudget(): number {
  const configured = Number(process.env.JARILO_COMPACT_BUDGET);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_COMPACT_BUDGET;
}

/** Trim limits for the compact rendering, per section. */
const COMPACT_GOAL_CHARS = 160;
/** Most active goals the compact view lists before deferring to the file. */
const COMPACT_GOAL_LIMIT = 10;
const COMPACT_CORE_CHARS = 200;
const COMPACT_EPISODE_CHARS = 300;
const COMPACT_RELEVANT_CHARS = 160;
/** Engagement-prompt lines repeat goal content verbatim; clip them too. */
const COMPACT_PROMPT_CHARS = 180;

/** The placeholder the hook replaces with the real path of the full context. */
export const COMPACT_PATH_PLACEHOLDER = '<full-context-path>';

/**
 * Cut to a length in CODE POINTS, never mid-surrogate.
 *
 * `slice` counts UTF-16 units, so a cut landing inside an emoji leaves a lone
 * surrogate that becomes U+FFFD in the written file. The hook already slices the
 * prompt by code point for exactly this reason; these two halves should not
 * disagree about it.
 */
function clipChars(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join('') : text;
}

/** Trim to a character budget, marking the cut so it does not read as the whole thing. */
function clip(text: string, max: number): string {
  const flat = text.replace(/\s*\n\s*/g, ' ').trim();
  const cut = clipChars(flat, max);
  return cut === flat ? flat : `${cut}…`;
}

/**
 * Active goals, compactly — content trimmed, goalId and staleness never.
 *
 * The id is the whole point of the section: without it the model creates a
 * near-duplicate goal instead of updating the one in front of it, which is the
 * failure `memory_goal`'s in-place update exists to prevent. The staleness
 * marker is the accountability signal and is equally not negotiable, so a line
 * may exceed the per-line trim — the trim applies to the CONTENT, which is the
 * part that can be long without being load-bearing.
 */
function compactGoals(goals: BoardGoal[], now: number): string | null {
  if (!goals.length) return null;

  // Capped, stalest first. Every other section is bounded — stalled goals at 5,
  // pinned at 5, one episode, relevant context by budget — and this was the
  // only term that grew without limit. Since sections 1-5 overrun the budget
  // rather than drop, enough active goals would push the whole injection past
  // the 10,000-byte inline limit, and past it there is no partial credit: the
  // model gets ~2.3 KB regardless. Uncapped goals were therefore a slow path to
  // the exact failure this release exists to end. Stalest first because that is
  // also the accountability ordering.
  const ordered = [...goals].sort((a, b) => daysSinceProgress(b, now) - daysSinceProgress(a, now));
  const shown = ordered.slice(0, COMPACT_GOAL_LIMIT);

  const lines = shown.map((goal) => {
    const idle = daysSinceProgress(goal, now);
    const staleness = idle >= 7 && goal.origin !== 'external' && !goal.readOnly ? ` **[${idle}d no progress]**` : '';
    return `- ${originMark(goal)}${clip(shownContent(goal), COMPACT_GOAL_CHARS)} (${goalHandle(goal)})${staleness}`;
  });

  if (ordered.length > shown.length) {
    lines.push(`- +${ordered.length - shown.length} more active goals in the full context`);
  }

  return `## Active Goals\n${lines.join('\n')}`;
}

/** Other projects' stalled goals, compactly. Same rule about ids. */
function compactStalledGoals(otherGoals: BoardGoal[], now: number): string | null {
  if (process.env.JARILO_GOALS_NAG === '0') return null;

  const stalled = otherGoals
    .map((goal) => ({ goal, idle: daysSinceProgress(goal, now) }))
    .filter((e) => e.idle >= CROSS_PROJECT_NAG_DAYS)
    .sort((a, b) => b.idle - a.idle)
    .slice(0, CROSS_PROJECT_NAG_LIMIT);

  if (!stalled.length) return null;

  const lines = stalled.map(({ goal, idle }) =>
    `- [${projectLabel(goal)}] ${clip(goal.content, COMPACT_GOAL_CHARS)} — ${idle}d idle (${goalHandle(goal)})`);

  return `## Other Projects — Stalled Goals\n${lines.join('\n')}`;
}

/**
 * The compact rendering: what actually reaches the model.
 *
 * Ordered by what injection exists to guarantee, not by what reads nicely. The
 * full context put the directive, the goals and the session prompts LAST, which
 * is exactly where a 2 KB preview cuts them off — so for months the sections
 * that drive behaviour were the ones never delivered. Here they lead.
 *
 * Sections 1-5 are kept even if they overrun the budget. A slightly-previewed
 * context whose head carries the goals and the directive still beats a
 * perfectly-sized one that dropped them: being over the limit costs the tail,
 * and the tail is what these sections used to be.
 */
function renderCompact(parts: ContextParts, budgetBytes: number): string {
  const {
    now, pinned, episodes, uniqueDirect, uniqueLinked,
    crossProjectDirect, crossProjectLinked, intuitionSignals, goals, otherGoals,
  } = parts;

  const priming = buildEmotionalPriming(episodes, now);

  // Engagement prompts interpolate each stale goal's content RAW — the same text
  // Active Goals just clipped to 160 — and measured out at over half of all
  // goal-driven bytes. Clipped per line here, since this section is mandatory
  // and mandatory sections are what can push the whole injection over the limit.
  const promptsRaw = buildEngagementPrompts(goals, otherGoals, episodes, now, parts.patternStats);
  const prompts = promptsRaw
    ? promptsRaw.split('\n').map((line) => (line.startsWith('- ') ? `- ${clip(line.slice(2), COMPACT_PROMPT_CHARS)}` : line)).join('\n')
    : null;

  const pointer = `(compact view — full context: ${COMPACT_PATH_PLACEHOLDER})`;

  // (1)-(5): non-negotiable, in priority order.
  const kept: string[] = [];
  if (priming) kept.push(priming);
  kept.push(compactDirective());
  // Mandatory like the directive: a view that leaves something out says so, however small the budget.
  if (parts.externalOmitted) kept.push(externalOmittedLine(parts.externalOmitted.count));
  const goalsSection = compactGoals(goals, now);
  if (goalsSection) kept.push(goalsSection);
  const stalledSection = compactStalledGoals(otherGoals, now);
  if (stalledSection) kept.push(stalledSection);
  if (prompts) kept.push(prompts);

  // (6)-(8): added while they fit. The pointer line is reserved up front — it is
  // the only route to everything being left out here, so it is never the thing
  // the budget drops.
  const separator = 2; // the '\n\n' between sections
  const reserved = Buffer.byteLength(pointer) + separator;
  let used = kept.reduce((n, section) => n + Buffer.byteLength(section) + separator, 0) + reserved;

  const fits = (section: string) => {
    const cost = Buffer.byteLength(section) + separator;
    if (used + cost > budgetBytes) return false;
    used += cost;
    return true;
  };

  if (pinned.length) {
    const section = `## Core Memories\n${pinned.map((m) => `- ${clip(m.content, COMPACT_CORE_CHARS)}`).join('\n')}`;
    if (fits(section)) kept.push(section);
  }

  if (episodes.length) {
    const ep = episodes[0];
    const date = ep.createdAt.split('T')[0];
    const age = daysAgo(ep.createdAt, now);
    const ageMarker = age > EPISODE_AGE_LABEL_DAYS ? ` (${relativeAge(age)})` : '';
    const mood = ep.mood ? ` — ${ep.mood}` : '';
    const section = `## Last Session\n### ${date}${ageMarker}${mood}\n${clip(ep.summary, COMPACT_EPISODE_CHARS)}`;
    if (fits(section)) kept.push(section);
  }

  // Every retrieved bucket, not just the project-scoped direct hits.
  //
  // This was the hole that mattered. renderCompact read `uniqueDirect` alone,
  // and a project with no `project:`-tagged memories of its own retrieves
  // everything into crossProjectDirect instead — so its compact view carried no
  // topical memory at all while 14 KB of it sat in the file. Measured on a live
  // session: 2,057 chars emitted against an 8,000-byte budget, 58 % of the
  // context in Cross-Project Insights, the compact's relevant slot empty. That
  // is most of this user's projects, not an edge case.
  //
  // Direct hits by vectorScore first (the ordering v0.3.4 settled on — composite
  // ranking let stale-but-important memories outrank relevant ones), then the
  // cross-project hits, then the link-graph expansions by compositeScore, which
  // is the only score those have.
  const byVector = (a: RetrievalResult, b: RetrievalResult) => b.vectorScore - a.vectorScore;
  const byComposite = (a: RetrievalResult, b: RetrievalResult) => b.compositeScore - a.compositeScore;
  const buckets: Array<{ header: string; items: RetrievalResult[] }> = [
    { header: '## Relevant Context', items: [...uniqueDirect].sort(byVector) },
    { header: '## Cross-Project Insights', items: [...crossProjectDirect].sort(byVector) },
    { header: '## Related (via links)', items: [...uniqueLinked].sort(byComposite) },
    { header: '## Cross-Project (via links)', items: [...crossProjectLinked].sort(byComposite) },
  ];

  let externalShown = false;
  let teamShown = false;
  for (const { header, items } of buckets) {
    const lines: string[] = [];
    for (const r of items) {
      const line = `- ${originMark(r.memory)}${stateMark(r.memory)}${clip(shownContent(r.memory), COMPACT_RELEVANT_CHARS)}`;
      const headerCost = lines.length ? 0 : Buffer.byteLength(`${header}\n`) + separator;
      const cost = Buffer.byteLength(line) + (lines.length ? 1 : 0) + headerCost;
      if (used + cost > budgetBytes) break;
      used += cost;
      lines.push(line);
      if (r.memory.origin === 'external') externalShown = true;
      if (r.memory.publishedBy) teamShown = true;
    }
    if (lines.length) kept.push(`${header}\n${lines.join('\n')}`);
  }

  // The mark is explained wherever it appears, once — ahead of intuition, which
  // is the section that only ever takes what is left.
  if (externalShown && fits(EXTERNAL_LEGEND)) kept.push(EXTERNAL_LEGEND);
  if (teamShown && fits(TEAM_LEGEND)) kept.push(TEAM_LEGEND);

  // Intuition last, and only if the budget still has room. Not in the spec's
  // priority list, so it can never displace anything the spec mandated — but at
  // ~185 bytes it is the cheapest section in the rendering and "I am uncertain
  // about this area" is behavioural, which is what the compact view is for.
  if (intuitionSignals) {
    const section = formatIntuitionSignals(intuitionSignals);
    if (section && fits(section)) kept.push(section);
  }

  kept.push(pointer);
  return kept.join('\n\n');
}

/**
 * Build the full context window for a new session.
 *
 * Unchanged in behaviour and output: the gather/render split underneath it is
 * invisible to callers, and a test asserts the rendering is byte-identical to
 * the pre-refactor one on the same parts.
 */
export async function buildContextWindow(
  sessionQuery: string,
  topK = 20,
  project?: string,
  sessionProject?: string | null,
): Promise<string> {
  return renderFull(await gatherContext(sessionQuery, topK, project, true, sessionProject));
}

export interface ContextBundle {
  /** Everything — written to a file the injected head names. */
  full: string;
  /** What fits inline, leading with the sections that drive behaviour. */
  compact: string;
  /**
   * The active pattern tripwires, as JSON — see patternsSnapshot(). The hook
   * writes it beside the marker and matches every later prompt of the session
   * half against it, so detection never costs a store round-trip.
   */
  patterns: string;
  /**
   * Present, and true, only when external memories were left out. The hook checks
   * this, never the readable line, which stored text can imitate.
   */
  externalOmitted?: true;
}

/** One pattern as the hook sees it. Key order is fixed: the snapshot must be
 *  byte-identical whichever mode fetched it, the vectors aside. */
export interface PatternSnapshotEntry {
  name: string;
  cues: string[];
  reaction: string;
  links: string[];
  /** Present only when the pattern has exemplars (tier 2 anchors), and never from a gateway. */
  exemplarVectors?: number[][];
}

/**
 * The patterns snapshot: every ACTIVE pattern, in creation order (the hook's
 * tiebreak), muted ones absent entirely. Project-agnostic — patterns are about
 * the person, not the repo — except that a private project's patterns go only
 * to its own sessions, so they fire nowhere else. `visibleTo` undefined is a
 * caller that is not a session.
 *
 * Freshness is the session half, like everything else injection delivers: a
 * memory_pattern edit takes effect at the next injection, not mid-half.
 *
 * A failed fetch is NOT a failed injection — the session's memory is fine, only
 * the tripwire is off — so it degrades to an empty list rather than throwing.
 *
 * `exemplarVectors: false` leaves the vectors out, for a caller that will not
 * match against them.
 */
export async function patternsSnapshot(
  visibleTo?: string | null,
  privates?: readonly string[],
  exemplarVectors = true,
): Promise<string> {
  try {
    const active = await listPatterns({ status: 'active', visibleTo, privates });
    const entries: PatternSnapshotEntry[] = active.map((p) => ({
      name: p.name,
      cues: p.cues,
      reaction: p.reaction,
      links: p.links,
      // Rounded to 4 decimals: a full-precision 768-dim vector is ~15 KB of JSON,
      // the hook parses the snapshot on every prompt, and containers receive it
      // too. Cosine at this precision moves in the 4th decimal — far below the
      // threshold's resolution. Both modes round identically, so parity holds.
      ...(exemplarVectors && p.exemplarVectors.length
        ? { exemplarVectors: p.exemplarVectors.map((v) => v.map((x) => Math.round(x * 1e4) / 1e4)) }
        : {}),
    }));
    return JSON.stringify(entries);
  } catch (err) {
    log.warn('patterns snapshot failed; detection is off this session half', {
      error: err instanceof Error ? err.message : err,
    });
    return '[]';
  }
}

export interface BundleOptions {
  /** Run the opening promote+prune. FALSE for the hook — see gatherContext. */
  consolidate?: boolean;
  /** Compact budget in bytes. Defaults to JARILO_COMPACT_BUDGET, then 8000. */
  budgetBytes?: number;
  /**
   * The project of the session being served, when it is not `project` — the
   * memory_load tool, whose `project` is a parameter. Decides what private
   * projects' records may be shown; `null` is a session with no project.
   */
  sessionProject?: string | null;
  /** FALSE leaves the exemplar vectors out of the patterns snapshot: a gateway's answer. */
  exemplarVectors?: boolean;
  /** Leave out memories of outside origin, and say so: the session runs without permission prompts. */
  omitExternal?: boolean;
}

/**
 * Both renderings of one session's memory, from ONE retrieval pass.
 *
 * One pass is the whole point: two calls would mean two consolidations, two sets
 * of touches and two sets of embeddings for a single injection, and the touch
 * discipline in particular is load-bearing (see touchMemory's countAccess).
 */
export async function buildContextBundle(
  sessionQuery: string,
  topK = 20,
  project?: string,
  opts: BundleOptions = {},
): Promise<ContextBundle> {
  // The declaration is read once for both: a context and a snapshot filtered
  // under two readings of it could disagree. Unreadable, the bundle fails.
  const privates = privateProjects();
  const [parts, patterns] = await Promise.all([
    gatherContext(sessionQuery, topK, project, opts.consolidate ?? true, opts.sessionProject, privates,
      opts.omitExternal ? { omitExternal: true } : {}),
    patternsSnapshot(servedSession(project, opts.sessionProject), privates, opts.exemplarVectors ?? true),
  ]);
  return {
    full: renderFull(parts),
    compact: renderCompact(parts, opts.budgetBytes ?? compactBudget()),
    patterns,
    ...(parts.externalOmitted ? { externalOmitted: true as const } : {}),
  };
}
