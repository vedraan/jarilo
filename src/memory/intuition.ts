// ─── Intuition ──────────────────────────────────────────────────────
// Functional analogs to emotion and gut feeling. These are system-level
// signals about the *state of knowing* — not sentiment labels on memories
// (that's Phase 4), but emergent patterns from the data.
//
// Five signal types:
//   1. Retrieval confidence — "I remember this well" vs "this rings a bell"
//   2. Familiarity profile — precise recall vs diffuse familiarity vs novel
//   3. Recurring patterns — "we keep coming back to this topic"
//   4. Fading topics — "I'm losing my memory of this"
//   5. Contradiction tension — "this doesn't match what I remember"
//   6. Pattern signals (v0.4) — which tripwires fired, BY NAME. Naming the
//      pattern beats a generic unease signal. Explicit tool only.

import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { searchMemories, getRecentEpisodes, getAllMemories, getActiveMemoryCount } from './store.js';
import { recentPatternStats, type PatternStat } from './patterns.js';
import { calculateImportance } from './decay.js';
import type { Memory, MemorySearchResult } from '../types/memory.js';
import { shownTags } from '../types/memory.js';
import { createLogger } from '../logger.js';
import { currentOwner } from '../owner.js';
import { SESSION_FILE_PREFIX, sessionDirectory } from '../session-files.js';

const log = createLogger('intuition');

/** How confident the system is in its retrieval results. */
export type ConfidenceLevel = 'high' | 'moderate' | 'low' | 'novel';

/** Distribution shape of search results. */
export type FamiliarityProfile = 'precise' | 'diffuse' | 'novel';

// ─── Baseline Score Cache ────────────────────────────────────────────
// The baseline is a reference search that establishes the "typical" score
// range for this collection at its current size. We use a generic probe
// query and cache the result for the session (refreshed if collection grows).

// One per owner: a process that serves several people must not judge one
// person's retrieval against a baseline taken from another's memory.
const baselineCache = new Map<string, { avgTop5: number; top1: number; collectionSize: number }>();

/**
 * Compute or return cached baseline scores for the current owner's collection.
 * Uses a generic probe query to establish what "typical" scores look like.
 * The baseline shifts as the collection grows — more memories = tighter scores.
 */
async function getBaseline(): Promise<{ avgTop5: number; top1: number }> {
  const owner = currentOwner();
  const size = await getActiveMemoryCount();

  // Refresh if collection size changed significantly (±10%)
  const cached = baselineCache.get(owner);
  if (cached && Math.abs(size - cached.collectionSize) / cached.collectionSize < 0.1) {
    return cached;
  }

  // Probe with a generic query that should get mediocre scores across any collection
  const probe = await searchMemories('general information about this project and its context', 10, 0.0);

  if (!probe.length) {
    const empty = { avgTop5: 0.5, top1: 0.5, collectionSize: size };
    baselineCache.set(owner, empty);
    return empty;
  }

  const top5 = probe.slice(0, 5);
  const avgTop5 = top5.reduce((sum, r) => sum + r.score, 0) / top5.length;
  const top1 = probe[0].score;

  const fresh = { avgTop5, top1, collectionSize: size };
  baselineCache.set(owner, fresh);
  log.info('baseline scores computed', { avgTop5: avgTop5.toFixed(3), top1: top1.toFixed(3), collectionSize: size });

  return fresh;
}

/** A topic that appears repeatedly across recent sessions. */
export interface RecurringPattern {
  tags: string[];
  sessionCount: number;
  trend: 'improving' | 'stagnant' | 'declining';
}

/** A topic cluster approaching the prune threshold. */
export interface FadingTopic {
  topic: string;
  memoriesAtRisk: number;
  avgImportance: number;
}

/** All intuition signals bundled together. */
export interface IntuitionSignals {
  retrievalConfidence: ConfidenceLevel;
  avgTopScore: number;
  familiarity: FamiliarityProfile;
  recurringPatterns: RecurringPattern[];
  fadingTopics: FadingTopic[];
  /** Pattern tripwires, by name (v0.4). Only when includePatternSignals was set. */
  patternSignals?: {
    /** Names signalled in the current session half, from its `.fired` file. */
    thisHalf: string[];
    /** Fires and engagements over the last 7 days, from episode outcomes. */
    week: PatternStat[];
  };
}

/**
 * What to compute, and how widely.
 *
 * Session injection and the explicit memory_intuition tool want different
 * things from this module. Injection is a context window someone has to read
 * every session, so it takes the narrow, project-scoped view and skips the
 * noisiest signal entirely. The tool is asked a direct question, so it gets
 * everything.
 */
export interface IntuitionOptions {
  /**
   * Restrict fading topics to clusters with at least one member tagged
   * `project:<name>`. Unset means no restriction.
   */
  project?: string;

  /**
   * The project of the session these signals are shown to; `null` when it has
   * none. Records and episodes of a private project other than that one take no
   * part — a fading topic or a recurring word is their content too. Undefined
   * applies no such rule.
   */
  visibleTo?: string | null;

  /** The declaration of private projects, when the caller has already read it. */
  privates?: readonly string[];

  /** Records of outside origin take no part: not in the search, not in a topic's name. */
  omitExternal?: boolean;

  /** Cap on fading topics returned. */
  maxFadingTopics?: number;

  /**
   * Compute recurring patterns. Off by default: findRecurringPatterns() is a
   * word-frequency count over episode summaries, so it surfaces "memory",
   * "session", "search" — English, not insight. It stays available through
   * memory_intuition but no longer occupies the session context window.
   */
  includeRecurringPatterns?: boolean;

  /**
   * Name the pattern tripwires that fired (v0.4). Off for injection, which
   * already carries the 7-day count in Session Prompts.
   */
  includePatternSignals?: boolean;

  /**
   * The Claude Code session id, for reading this half's `.fired` file. Only the
   * stdio server has one (CLAUDE_CODE_SESSION_ID); the gateway serves many
   * containers and has none, so it reports the 7-day view alone.
   */
  sessionId?: string;
}

/**
 * Names in this session half's `<marker>.fired`, written by the inject hook.
 * Same path rule as the hook — `<tmpdir>/jarilo-<uid>/jarilo-injected-<id>`, read
 * only while that directory is this user's private one — and the same id
 * character class, since the id becomes a path component.
 */
function firedThisHalf(sessionId?: string): string[] {
  if (!sessionId || !/^[A-Za-z0-9-]{8,64}$/.test(sessionId)) return [];
  try {
    const place = sessionDirectory(tmpdir(), false);
    if (!place.ok) return [];
    const parsed = JSON.parse(readFileSync(join(place.dir, `${SESSION_FILE_PREFIX}${sessionId}.fired`), 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === 'string' && /^[a-z0-9-]{3,32}$/.test(n)) : [];
  } catch {
    return [];
  }
}

/**
 * Compute retrieval confidence using relative thresholds.
 *
 * Instead of fixed cutoffs, compares the query's scores against the
 * collection's baseline — a generic probe that establishes "typical" scores.
 * This adapts automatically as the collection grows or shrinks.
 *
 * The relative score = query avg / baseline avg:
 *   > 1.15 = high: query matches much better than average → "I remember this well"
 *   > 1.0  = moderate: query matches somewhat better → "I've seen something like this"
 *   > 0.9  = low: query matches at or below average → "This might ring a bell"
 *   ≤ 0.9  = novel: query matches worse than a generic probe → "This is new territory"
 *
 * Also applies an absolute floor: if top-1 score < 0.50, it's novel regardless
 * of the ratio (the best match is too weak to be meaningful).
 */
export async function computeRetrievalConfidence(
  results: MemorySearchResult[],
): Promise<{ confidence: ConfidenceLevel; avgTopScore: number }> {
  if (!results.length) {
    return { confidence: 'novel', avgTopScore: 0 };
  }

  const top5 = results.slice(0, 5);
  const avg = top5.reduce((sum, r) => sum + r.score, 0) / top5.length;
  const top1 = results[0].score;

  const baseline = await getBaseline();

  // Absolute floor — if top match is too weak, it's novel no matter what
  if (top1 < 0.50) {
    return { confidence: 'novel', avgTopScore: parseFloat(avg.toFixed(3)) };
  }

  // Relative comparison against baseline
  const ratio = baseline.avgTop5 > 0 ? avg / baseline.avgTop5 : 1;

  let confidence: ConfidenceLevel;
  if (ratio > 1.15) confidence = 'high';
  else if (ratio > 1.0) confidence = 'moderate';
  else if (ratio > 0.9) confidence = 'low';
  else confidence = 'novel';

  log.debug('confidence computed', {
    queryAvg: avg.toFixed(3),
    baselineAvg: baseline.avgTop5.toFixed(3),
    ratio: ratio.toFixed(3),
    confidence,
  });

  return { confidence, avgTopScore: parseFloat(avg.toFixed(3)) };
}

/**
 * Detect familiarity profile from the score distribution shape,
 * relative to the collection baseline.
 *
 * Precise: few strong matches (top-1 significantly above baseline top-1)
 * Diffuse: many medium matches (scores clustered near baseline)
 * Novel: nothing meaningful found (below baseline)
 */
export async function detectFamiliarity(results: MemorySearchResult[]): Promise<FamiliarityProfile> {
  if (results.length < 2) return 'novel';

  const scores = results.map((r) => r.score);
  const max = scores[0];
  const min = scores[scores.length - 1];
  const baseline = await getBaseline();

  // Below baseline top-1 → novel (this query matches worse than a generic probe)
  if (max < baseline.top1 * 0.9) return 'novel';

  // Steep dropoff = precise (first result much stronger than rest)
  const spread = max - min;
  const topHeavy = scores[0] - (scores[1] ?? 0);

  if (topHeavy > 0.10 || (spread > 0.2 && max > baseline.top1 * 1.1)) return 'precise';
  if (spread < 0.10 && scores.length > 3) return 'diffuse';

  return 'precise';
}

/**
 * Find tags that appear in 3+ recent episodes, indicating recurring work patterns.
 * Tracks whether importance is improving, stagnant, or declining across sessions.
 */
export async function findRecurringPatterns(
  visibleTo?: string | null,
  privates?: readonly string[],
): Promise<RecurringPattern[]> {
  const episodes = await getRecentEpisodes(10, { visibleTo, privates });
  if (episodes.length < 3) return [];

  // Count tag occurrences across episodes
  const tagSessions = new Map<string, number[]>(); // tag → episode indices

  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    // Extract tags from the episode's linked memories by searching
    // (episodes don't have tags themselves, but their summaries contain topic keywords)
    // For now, use a simpler heuristic: extract key terms from the summary
    const words = ep.summary.toLowerCase().split(/\s+/);
    const uniqueTerms = new Set(words.filter((w) => w.length > 4));
    for (const term of uniqueTerms) {
      if (!tagSessions.has(term)) tagSessions.set(term, []);
      tagSessions.get(term)!.push(i);
    }
  }

  const patterns: RecurringPattern[] = [];

  for (const [tag, sessions] of tagSessions) {
    if (sessions.length < 3) continue;

    // Determine trend: are the sessions more recent (improving) or older (declining)?
    const avgIndex = sessions.reduce((a, b) => a + b, 0) / sessions.length;
    const midpoint = episodes.length / 2;

    let trend: RecurringPattern['trend'];
    if (avgIndex < midpoint * 0.7) trend = 'improving'; // mostly in recent sessions
    else if (avgIndex > midpoint * 1.3) trend = 'declining'; // mostly in older sessions
    else trend = 'stagnant';

    patterns.push({ tags: [tag], sessionCount: sessions.length, trend });
  }

  // Sort by session count and return top patterns
  return patterns
    .sort((a, b) => b.sessionCount - a.sessionCount)
    .slice(0, 5);
}

/**
 * Detect topic clusters where memories are fading — approaching the prune threshold.
 * Groups by tag prefix, computes average effective importance.
 *
 * @param opts.project - Keep only clusters with at least one member tagged
 *   `project:<name>`. Without this, a jarilo session is told that memories
 *   about unrelated projects are fading, which is true and useless — nothing
 *   in the current session can act on it.
 * @param opts.limit - Max clusters returned (default 5).
 */
export async function detectFadingTopics(
  opts: { project?: string; limit?: number; visibleTo?: string | null; privates?: readonly string[]; omitExternal?: boolean } = {},
): Promise<FadingTopic[]> {
  const all = await getAllMemories(undefined, {
    withVector: false, visibleTo: opts.visibleTo, privates: opts.privates, ...(opts.omitExternal ? { omitExternal: true } : {}),
  });
  const active = all.filter((m) => m.confidence > 0 && (m.kind ?? 'fact') === 'fact');

  const clusters = new Map<string, Memory[]>();
  for (const mem of active) {
    for (const tag of shownTags(mem)) {
      const key = tag.includes(':') ? tag.split(':')[0] : tag;
      if (!clusters.has(key)) clusters.set(key, []);
      clusters.get(key)!.push(mem);
    }
  }

  const projectTag = opts.project ? `project:${opts.project}` : null;

  const fading: FadingTopic[] = [];
  for (const [topic, mems] of clusters) {
    if (mems.length < 2) continue;
    if (projectTag && !mems.some((m) => m.tags.includes(projectTag))) continue;

    const importances = mems.map((m) => calculateImportance(m));
    const avg = importances.reduce((a, b) => a + b, 0) / importances.length;
    const atRisk = importances.filter((imp) => imp < 0.15).length;

    if (atRisk > 0 && avg < 0.3) {
      fading.push({
        topic,
        memoriesAtRisk: atRisk,
        avgImportance: parseFloat(avg.toFixed(3)),
      });
    }
  }

  return fading.sort((a, b) => a.avgImportance - b.avgImportance).slice(0, opts.limit ?? 5);
}

/**
 * Check if a new memory content conflicts with existing memories.
 * Looks for near-but-not-duplicate matches (cosine 0.6-0.85) with
 * divergent tags or sentiment.
 *
 * Called during memory_save to flag tension.
 */
export async function checkContradictionTension(
  content: string,
): Promise<{ hasTension: boolean; conflictingMemoryId?: string; conflictingContent?: string; similarity?: number }> {
  const results = await searchMemories(content, 5, 0.1);

  for (const r of results) {
    // Contradiction zone: similar enough to be same topic, but not a duplicate.
    // Lower bound 0.65 avoids noise (unrelated pairs score up to ~0.46).
    if (r.score >= 0.65 && r.score <= 0.85) {
      return {
        hasTension: true,
        conflictingMemoryId: r.memory.id,
        conflictingContent: r.memory.content.slice(0, 200),
        similarity: r.score,
      };
    }
  }

  return { hasTension: false };
}

/**
 * Compute all intuition signals for a given query context.
 *
 * @param query - Optional query to compute retrieval confidence and familiarity.
 *   If omitted, only recurring patterns and fading topics are returned.
 */
export async function computeIntuitionSignals(
  query?: string,
  opts: IntuitionOptions = {},
): Promise<IntuitionSignals> {
  let retrievalConfidence: ConfidenceLevel = 'novel';
  let avgTopScore = 0;
  let familiarity: FamiliarityProfile = 'novel';

  if (query) {
    const results = await searchMemories(query, 10, 0.1,
      opts.visibleTo === undefined ? undefined
        : { visibleTo: opts.visibleTo, privates: opts.privates, ...(opts.omitExternal ? { omitExternal: true } : {}) });
    const conf = await computeRetrievalConfidence(results);
    retrievalConfidence = conf.confidence;
    avgTopScore = conf.avgTopScore;
    familiarity = await detectFamiliarity(results);
  }

  const [recurringPatterns, fadingTopics] = await Promise.all([
    opts.includeRecurringPatterns ? findRecurringPatterns(opts.visibleTo, opts.privates) : Promise.resolve([]),
    detectFadingTopics({
      project: opts.project, limit: opts.maxFadingTopics, visibleTo: opts.visibleTo, privates: opts.privates,
      ...(opts.omitExternal ? { omitExternal: true } : {}),
    }),
  ]);

  let patternSignals: IntuitionSignals['patternSignals'];
  if (opts.includePatternSignals) {
    let week: PatternStat[] = [];
    try {
      week = await recentPatternStats(7, undefined, { visibleTo: opts.visibleTo, privates: opts.privates });
    } catch (err) {
      log.warn('pattern stats failed', { error: err instanceof Error ? err.message : err });
    }
    patternSignals = { thisHalf: firedThisHalf(opts.sessionId), week };
  }

  return {
    retrievalConfidence,
    avgTopScore,
    familiarity,
    recurringPatterns,
    fadingTopics,
    ...(patternSignals ? { patternSignals } : {}),
  };
}

/** Format intuition signals as markdown. Only includes noteworthy signals. */
export function formatIntuitionSignals(signals: IntuitionSignals): string | null {
  const lines: string[] = [];

  // Only show retrieval confidence if it's not high (high is the expected state)
  if (signals.retrievalConfidence !== 'high' && signals.avgTopScore > 0) {
    const labels: Record<ConfidenceLevel, string> = {
      high: 'confident',
      moderate: 'familiar but uncertain',
      low: 'vague recognition',
      novel: 'new territory',
    };
    lines.push(`- Retrieval confidence: **${labels[signals.retrievalConfidence]}** (avg score: ${signals.avgTopScore})`);
  }

  if (signals.familiarity === 'diffuse') {
    lines.push('- Familiarity: **diffuse** — topic is woven through many memories but no strong single match');
  } else if (signals.familiarity === 'novel') {
    lines.push('- Familiarity: **novel** — this is new territory');
  }

  if (signals.recurringPatterns.length) {
    for (const p of signals.recurringPatterns) {
      lines.push(`- Recurring pattern: "${p.tags.join(', ')}" in ${p.sessionCount} recent sessions, ${p.trend} trend`);
    }
  }

  if (signals.fadingTopics.length) {
    for (const f of signals.fadingTopics) {
      lines.push(`- Fading topic: "${f.topic}" — ${f.memoriesAtRisk} memories at risk (avg importance: ${f.avgImportance})`);
    }
  }

  // Names and counts only. Cues never appear here — memory_pattern list with
  // verbose is the one place they are shown.
  if (signals.patternSignals?.thisHalf.length) {
    lines.push(`- Pattern signals this session half: ${signals.patternSignals.thisHalf.join(', ')}`);
  }
  if (signals.patternSignals?.week.length) {
    lines.push(`- Pattern signals (7d): ${signals.patternSignals.week
      .map((s) => `${s.name} fired ${s.fired}× (engaged ${s.engaged}×)`).join('; ')}`);
  }

  if (!lines.length) return null;

  return '## Intuition Signals\n' + lines.join('\n');
}
