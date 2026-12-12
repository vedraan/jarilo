// ─── Session Consolidation ──────────────────────────────────────────
// Called by memory_consolidate (explicit end-of-session tool).
//
// Four-phase process:
//   1. STORE: embed each memory, check for near-duplicates, store if unique
//   2. EPISODE: if session summary provided, store an episode linking the facts
//   3. PROMOTE: scan ALL memories ('*') and promote eligible ones
//   4. PRUNE: delete memories whose importance has decayed below threshold
//
// Phases run sequentially — promote MUST complete before prune starts,
// because the rescue path in shouldPromote() can save a decaying memory
// by upgrading its tier (which changes its decay rate).
//
// This is also called automatically on every memory_load via inject.ts,
// which runs the same promote→prune sequence (without the store phase).

import { storeMemory, storeEpisode, promoteMemories, pruneMemories, findNearDuplicate, isStateKind, LOG_CONTENT_LIMIT } from './store.js';
import { embed } from './embeddings.js';
import { storeLink, pruneWeakLinks } from '../cache/redis.js';
import { domainConditions, writtenTags } from '../scope.js';
import { GOAL_TAGS, isGoalTagged, type Memory, type MemoryOrigin, type MemoryTier, type SessionSentiment } from '../types/memory.js';
import { createLogger } from '../logger.js';
import { AUTO_LINK_SIMILARITY, DUPLICATE_SIMILARITY } from '../types/memory.js';

const log = createLogger('consolidation');

/** A memory extracted from a session, ready to be stored. */
export interface ExtractedMemory {
  /** The memory text. */
  content: string;
  /** Target tier — caller (Claude) decides based on the tier guide. */
  tier: MemoryTier;
  /** Categorization tags for filtered retrieval. */
  tags: string[];
  /** Importance 0.0–1.0. Defaults to 0.7 if omitted, clamped to min 0.1. */
  importance?: number;
  /** IDs of older memories this one replaces (sets their confidence to 0). */
  supersedes?: string[];
  /** Where the content came from. Set by the capture pipeline, never from model output. */
  origin?: MemoryOrigin;
  /**
   * The caller said this replaces something, whether or not any id it named
   * could be replaced. It is not then dropped as a duplicate.
   */
  declaresUpdate?: boolean;
  /** About how things stand right now. See Memory.state. */
  state?: boolean;
}

export interface ConsolidationInput {
  /** Session identifier — groups memories for potential scoped queries. */
  sessionId: string;
  /** Memories to store (each gets dedup-checked first). */
  memories: ExtractedMemory[];
  /** Optional session narrative — if provided, an episode is created. */
  sessionSummary?: string;
  /** Key decisions made during the session (stored on the episode). */
  keyDecisions?: string[];
  /** New facts discovered (stored on the episode). */
  newFacts?: string[];
  /** Overall emotional tone of the session. */
  sentiment?: SessionSentiment;
  /** Emotional arc / mood of the session (e.g. "eureka", "frustration→breakthrough"). */
  mood?: string;
  /** Moments where the session direction changed significantly. */
  turningPoints?: string[];
  /** Things that were unexpected or challenged prior assumptions. */
  surprises?: string[];
  /** Pattern signals in the session and whether they were engaged with (v0.4). */
  patternOutcomes?: Array<{ name: string; engaged: boolean }>;
  /** The project of the session. Recorded on the episode; see Episode.project. */
  project?: string;
  /**
   * The project of the session, for private projects: `null` when it has none.
   * The duplicate check compares with what that session may be shown, so a
   * fact stated in one project is not dropped because a private project's
   * record already says it; and only a record of that session's own domain is
   * ever replaced. Undefined compares with everything.
   */
  visibleTo?: string | null;
  /**
   * The text of external memories this run retired. A memory that is not external
   * and reads like one of them is stored external, replacing nothing: the check
   * against external records sees active ones only.
   */
  retiredExternal?: string[];
}

/**
 * Run full end-of-session consolidation.
 *
 * For each memory:
 *   1. Embed the content (one embedding call)
 *   2. Check for near-duplicates using that embedding (cosine > 0.87 = skip).
 *      State and lasting facts are never duplicates of each other, and a state
 *      fact that reads like a stored state record replaces it
 *   3. Store if unique (reuses the same embedding — no double-embed)
 *
 * If a session summary is provided, an episode is created linking all stored facts.
 *
 * Then run promote (all sessions) → prune (all memories), sequentially. A failure
 * there is warned about and does not fail the call: by then the memories are
 * stored, and a caller that retried would store them again.
 *
 * @returns Counts of stored (and of those, state facts), promoted, pruned, and
 *   whether an episode was created; the ids of what was stored; and `converted`,
 *   how many memories that were not external were stored as external because they
 *   read like an external record.
 */
export async function consolidateSession(input: ConsolidationInput): Promise<{
  stored: number;
  stateStored: number;
  promoted: number;
  pruned: number;
  episodeId?: string;
  storedIds: string[];
  converted: number;
}> {
  const { sessionId, memories } = input;
  log.info('consolidation started', {
    sessionId: sessionId.slice(0, LOG_CONTENT_LIMIT),
    memoryCount: memories.length,
    hasEpisode: !!input.sessionSummary,
  });

  // Phase 1: Store new memories (with dedup)
  let stored = 0;
  let stateStored = 0;
  let converted = 0;
  const storedMemoryIds: string[] = [];
  const storedEmbeddings: Map<string, number[]> = new Map();
  const retiredEmbeddings: number[][] = [];
  for (const content of input.retiredExternal ?? []) retiredEmbeddings.push(await embed(content, 'document'));

  for (const mem of memories) {
    // Embed once — reused for both the dedup check and the store call
    const embedding = await embed(mem.content, 'document');

    // What this memory replaces and what it is stored as: normally what
    // arbitration decided. One case below is decided here instead.
    let supersedes = mem.supersedes;
    let origin = mem.origin;
    let replaced: Memory | undefined;
    // This memory's calibration samples: it may be looked up more than once.
    const sampled = new Set<string>();

    // A memory carrying `supersedes` is an UPDATE, not a new fact: it is a
    // corrected version of the memories it names, so it is *expected* to be
    // highly similar to them. Running dedup on it lets the target veto its own
    // replacement, which made corrections impossible to record.
    if (!mem.supersedes?.length && !mem.declaresUpdate) {
      // A fact is not a duplicate of a goal, however alike they read: "the
      // exporter shipped on Friday" scores 0.94 against "Ship the exporter", and
      // dropping it loses the only record of that. A memory that is itself
      // goal-tagged, which memory_consolidate permits, keeps deduping against
      // goals so that it cannot mint a twin.
      //
      // First against everything that is not outside content, and of that only
      // the lasting records: how things stood fades (over months if the pipeline
      // marked it, about two weeks if an operator did), and must not be the
      // reason a lasting fact is never written. An external fact is compared
      // with everything: one that repeats anything already stored is dropped.
      //
      // A state fact is not dropped at all. Lasting records are not its kind,
      // and a state record it reads like is replaced further down.
      const goalScope = isGoalTagged(mem.tags) ? {} : { excludeTags: GOAL_TAGS };
      const scope = input.visibleTo !== undefined ? { storedVisibleTo: input.visibleTo } : {};
      const state = isStateKind(mem);
      if (!state) {
        const duplicate = await findNearDuplicate(
          embedding,
          undefined,
          { ...goalScope, ...scope, ...(mem.origin === 'external' ? {} : { excludeOrigin: 'external' as const, state: false }) },
          sampled,
        );
        if (duplicate) {
          log.debug('skipping near-duplicate', { content: mem.content.slice(0, LOG_CONTENT_LIMIT), score: duplicate.score });
          continue;
        }
      }

      // Then: a memory from the session's own words that reads like an EXTERNAL
      // memory. Arbitration did not show it that memory — the call that writes
      // trusted content holds no outside text — so nothing has decided this yet,
      // and code cannot tell three things apart: the user agreeing with a page,
      // the user correcting it, and the assistant repeating it. Dropping it here
      // lost the correction ("30 a minute" against a page's "20" scores 0.998).
      // Storing it as trusted let a restatement launder the page. So it REPLACES
      // the external memory and stays external, which is what an update onto an
      // external memory has always meant. Trust is raised on purpose — by
      // memory_save with `supersedes` — never as a side effect.
      //
      // This look is blind to kind, and asks the store for external records
      // only: a nearer record of the session's own words must not hide one.
      //
      // Only a record of the session's own domain is replaced. One it may be
      // shown but not change is left exactly as it is, and the memory is stored
      // beside it, still external. With nothing declared private the two looks
      // are one query, and it is made once.
      if (mem.origin !== 'external') {
        const reads = { ...goalScope, ...scope, onlyOrigin: 'external' as const };
        const domain = input.visibleTo !== undefined ? domainConditions(input.visibleTo) : undefined;
        const narrower = !!domain && (domain.must.length > 0 || domain.mustNot.length > 0);
        const mine = await findNearDuplicate(
          embedding,
          undefined,
          { ...reads, ...(narrower ? { domainOf: input.visibleTo } : {}) },
          sampled,
        );
        const outside = !mine && narrower ? await findNearDuplicate(embedding, undefined, reads, sampled) : null;
        if (mine) {
          supersedes = [mine.memory.id];
          origin = 'external';
          replaced = mine.memory;
        } else if (outside || retiredEmbeddings.some((r) => cosineSimilarity(r, embedding) >= DUPLICATE_SIMILARITY)) {
          origin = 'external';
        } else if (state) {
          // Last, the newer state replaces the older, whether or not the wording
          // changed: it was said today. Only when no external record matched —
          // what ends up external may not retire a trusted record — and only a
          // record of the session's own domain.
          const older = await findNearDuplicate(
            embedding,
            undefined,
            {
              ...goalScope,
              state: true,
              excludeOrigin: 'external' as const,
              ...(input.visibleTo !== undefined ? { domainOf: input.visibleTo } : {}),
            },
            sampled,
          );
          if (older) {
            supersedes = [older.memory.id];
            replaced = older.memory;
          }
        }
      }
    }

    // A replacement decided HERE was merged by nobody, so what the replaced
    // record carried besides its text is kept: its tags, its excerpt, its tone,
    // and the higher of the two importances. Often that record is a memory the
    // session itself saved a moment ago, and this is extraction echoing it.
    // An older STATE is the exception for excerpt and tone: they are about how
    // things stood, not about what is being written.
    // Both records' tags, held to what the session may write: a released record
    // can carry a second private project's name.
    let tags = mem.tags;
    if (replaced) {
      const both = [...new Set([...mem.tags, ...replaced.tags])];
      tags = input.visibleTo === undefined ? both : writtenTags(input.visibleTo, both);
    }

    const memory = await storeMemory({
      content: mem.content,
      tier: mem.tier,
      tags,
      sessionId,
      importance: replaced ? Math.max(mem.importance ?? 0.7, replaced.importance) : mem.importance,
      supersedes,
      origin,
      // storeMemory drops it from what ended up external, a goal or a pattern.
      state: mem.state,
      ...(replaced?.snippet && !replaced.state ? { snippet: replaced.snippet } : {}),
      ...(replaced?.sentiment && !replaced.state ? { sentiment: replaced.sentiment } : {}),
      embedding, // pass through to avoid re-embedding
    });
    storedMemoryIds.push(memory.id);
    storedEmbeddings.set(memory.id, embedding);
    stored++;
    if (memory.state) stateStored++;
    if (mem.origin !== 'external' && origin === 'external') converted++;
  }

  // Phase 2a: Auto-link related memories within this batch.
  // If two stored memories have cosine similarity > 0.7, create a related_to link.
  // Uses already-computed embeddings — no extra embedding calls.
  let autoLinked = 0;
  const ids = [...storedEmbeddings.keys()];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const sim = cosineSimilarity(storedEmbeddings.get(ids[i])!, storedEmbeddings.get(ids[j])!);
      if (sim > AUTO_LINK_SIMILARITY) {
        await storeLink({
          sourceId: ids[i],
          targetId: ids[j],
          linkType: 'related_to',
          strength: sim,
        });
        autoLinked++;
      }
    }
  }
  if (autoLinked) {
    log.info('auto-linked related memories', { autoLinked });
  }

  // Phase 2b: Create episode if session summary was provided.
  // The episode links to all fact-memories via part_of links (created in storeEpisode).
  let episodeId: string | undefined;

  if (input.sessionSummary) {
    const episode = await storeEpisode({
      sessionId,
      summary: input.sessionSummary,
      keyDecisions: input.keyDecisions ?? [],
      newFacts: input.newFacts ?? [],
      memoryIds: storedMemoryIds,
      sentiment: input.sentiment ?? 'neutral',
      mood: input.mood,
      turningPoints: input.turningPoints,
      surprises: input.surprises,
      patternOutcomes: input.patternOutcomes,
      project: input.project,
    });
    episodeId = episode.id;
  }

  // Phases 3 and 4 are housekeeping over what was stored before, and everything
  // of this call is stored by now.
  let promoted = 0;
  let pruned = 0;
  try {
    // Phase 3: Promote eligible memories across ALL sessions.
    // Uses '*' instead of sessionId because memories from older sessions
    // may now meet promotion criteria (e.g., accumulated enough accesses).
    promoted = await promoteMemories('*');

    // Phase 4: Prune dead memories and weak links. MUST run after promote —
    // the rescue path can save a memory by promoting it to a slower-decay tier.
    pruned = await pruneMemories();
    await pruneWeakLinks();
  } catch (err) {
    log.warn('housekeeping after consolidation failed', {
      sessionId: sessionId.slice(0, LOG_CONTENT_LIMIT), error: err instanceof Error ? err.message : err,
    });
  }

  log.info('consolidation complete', {
    sessionId: sessionId.slice(0, LOG_CONTENT_LIMIT), stored, converted, promoted, pruned, autoLinked, episodeId,
  });
  return { stored, stateStored, promoted, pruned, episodeId, storedIds: storedMemoryIds, converted };
}

/** Cosine similarity between two vectors. Used for auto-linking related memories. */
function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}
