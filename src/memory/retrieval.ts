// ─── Multi-Hop Retrieval ────────────────────────────────────────────
// The primary defense against semantic collapse. Instead of relying
// purely on vector similarity (which degrades at scale), we:
//   1. Vector search for direct hits (bounded by filters from Phase 0)
//   2. Follow associative links via Redis graph (NOT vector search)
//   3. Batch-fetch linked memories from Qdrant by ID (point lookup)
//   4. Re-rank everything with a composite score
//
// As the link graph grows, retrieval quality IMPROVES (more paths)
// rather than degrades (unlike HNSW with crowded vector spaces).

import { searchMemories, type LoadFilters } from './store.js';
import { getLinkedMemoryIds, getOutgoingLinks, getIncomingLinks } from '../cache/redis.js';
import { calculateImportance } from './decay.js';
import type { Memory, MemorySearchResult } from '../types/memory.js';
import { createLogger } from '../logger.js';
import { db } from './db.js';
import { hiddenProjectTags, shownTo } from '../scope.js';

const log = createLogger('retrieval');

/**
 * Configuration for multi-hop retrieval.
 * Controls the balance between breadth (more results) and precision (higher quality).
 */
export interface RetrievalConfig {
  /** Max direct vector search hits (default 20). */
  maxDirectHits: number;
  /** Max link-following depth (default 1 = direct neighbors only). */
  maxHops: number;
  /** Max memories to add via link expansion (default 10). */
  maxLinkedExpansion: number;
  /** Hard cap on total results returned (default 40). */
  maxTotal: number;
  /** Weight for recency in composite score (default 0.2). */
  recencyWeight: number;
}

export const DEFAULT_CONFIG: RetrievalConfig = {
  maxDirectHits: 20,
  maxHops: 1,
  maxLinkedExpansion: 10,
  maxTotal: 40,
  recencyWeight: 0.2,
};

/** A retrieval result with composite scoring metadata. */
export interface RetrievalResult {
  memory: Memory;
  /** Cosine similarity from vector search (0 if found via links). */
  vectorScore: number;
  /** Aggregate link strength to the query result set. */
  linkScore: number;
  /** Decayed importance. */
  effectiveImportance: number;
  /** 0 = direct vector hit, 1+ = discovered via links. */
  hopDistance: number;
  /** Weighted combination used for final ranking. */
  compositeScore: number;
}

/**
 * Multi-hop retrieval: vector search + link graph expansion + composite ranking.
 *
 * @param query - Natural language search query.
 * @param config - Retrieval configuration (uses defaults if omitted).
 * @param filters - Optional Qdrant payload filters to partition the search space.
 * @returns Ranked results with composite scores, split into direct and linked.
 */
export async function multiHopRetrieve(
  query: string,
  config: Partial<RetrievalConfig> = {},
  filters?: LoadFilters,
): Promise<{ direct: RetrievalResult[]; linked: RetrievalResult[] }> {
  const cfg = { ...DEFAULT_CONFIG, ...config };

  // ── Step 1: Vector search for direct hits ──
  const directResults = await searchMemories(query, cfg.maxDirectHits, 0.1, filters);

  log.debug('direct search results', { count: directResults.length });

  // Build a map of all direct hit IDs for dedup
  const directIds = new Set(directResults.map((r) => r.memory.id));

  // ── Step 2: Follow links from direct hits ──
  // This bypasses HNSW entirely — it's a Redis graph walk + Qdrant point lookup.
  const linkedIds = new Set<string>();

  for (const result of directResults) {
    const neighbors = await getLinkedMemoryIds(result.memory.id, cfg.maxHops);
    for (const neighborId of neighbors) {
      if (!directIds.has(neighborId) && !linkedIds.has(neighborId)) {
        linkedIds.add(neighborId);
      }
    }
    // Cap expansion to avoid excessive fetches
    if (linkedIds.size >= cfg.maxLinkedExpansion) break;
  }

  // ── Step 3: Batch-fetch linked memories from Qdrant by ID ──
  const fetched: Memory[] = [];
  // Private projects. What a link leads to is fetched by id, past the filter in
  // the query, so the rule is applied to what was loaded. Read before the fetch.
  const hidden = filters?.visibleTo === undefined ? [] : hiddenProjectTags(filters.visibleTo, filters.privates);
  if (linkedIds.size > 0) {
    const idsToFetch = [...linkedIds].slice(0, cfg.maxLinkedExpansion);
    const points = await db.retrieve({
      ids: idsToFetch,
      with_payload: true,
      with_vector: true,
    }, { shared: filters?.includeShared === true });

    for (const point of points) {
      const p = point.payload as Record<string, unknown>;
      // Skip superseded memories
      if ((p.confidence as number) <= 0) continue;
      // Reached by link, so past the filter of the search: left out here as there.
      if (filters?.omitExternal && p.origin === 'external') continue;

      const memory: Memory = {
        id: point.id as string,
        content: p.content as string,
        embedding: point.vector as number[],
        tier: p.tier as Memory['tier'],
        importance: p.importance as number,
        createdAt: p.createdAt as string,
        lastAccessed: p.lastAccessed as string,
        accessCount: p.accessCount as number,
        tags: p.tags as string[],
        sessionId: p.sessionId as string,
        supersedes: p.supersedes as string[] | undefined,
        confidence: p.confidence as number,
        kind: (p.kind as Memory['kind']) ?? 'fact',
        episodeId: p.episodeId as string | undefined,
        // What a memory is marked with when it is shown. Left out here, a memory
        // reached through a link arrived without its (external) mark.
        origin: (p.origin as Memory['origin'] | null) ?? undefined,
        publishedBy: (p.publishedBy as string | null) ?? undefined,
        publishedFrom: (p.publishedFrom as string | null) ?? undefined,
        project: typeof p.project === 'string' ? p.project : undefined,
        ...(p.state === true ? { state: true } : {}),
      };
      fetched.push(memory);
    }
  }
  const linkedMemories = filters?.visibleTo === undefined ? fetched : shownTo(filters.visibleTo, fetched, hidden);

  log.debug('linked expansion', { linkedFetched: linkedMemories.length });

  // ── Step 4: Compute link scores for linked memories ──
  // For each linked memory, compute aggregate link strength to the direct hit set.
  const linkScoreMap = new Map<string, number>();
  for (const mem of linkedMemories) {
    let totalStrength = 0;
    const outgoing = await getOutgoingLinks(mem.id);
    const incoming = await getIncomingLinks(mem.id);

    for (const link of [...outgoing, ...incoming]) {
      const otherId = link.sourceId === mem.id ? link.targetId : link.sourceId;
      if (directIds.has(otherId)) {
        totalStrength += link.strength;
      }
    }
    linkScoreMap.set(mem.id, Math.min(1.0, totalStrength));
  }

  // ── Step 5: Score and rank everything ──
  const now = new Date();
  const maxAgeDays = 365; // normalization ceiling for recency

  const scoreResult = (
    memory: Memory,
    vectorScore: number,
    linkScore: number,
    hopDistance: number,
  ): RetrievalResult => {
    const effectiveImportance = calculateImportance(memory);
    const daysSinceAccess = (now.getTime() - new Date(memory.lastAccessed).getTime()) / 86400000;
    const recencyScore = Math.max(0, 1 - daysSinceAccess / maxAgeDays);

    const compositeScore =
      0.4 * vectorScore +
      0.2 * linkScore +
      0.2 * effectiveImportance +
      cfg.recencyWeight * recencyScore;

    return {
      memory,
      vectorScore,
      linkScore,
      effectiveImportance,
      hopDistance,
      compositeScore,
    };
  };

  const directScored = directResults.map((r) =>
    scoreResult(r.memory, r.score, 0, 0),
  );

  const linkedScored = linkedMemories.map((mem) =>
    scoreResult(mem, 0, linkScoreMap.get(mem.id) ?? 0, 1),
  );

  // Direct hits are ranked by vector score alone. The composite score blends in
  // importance and recency, which at this collection's size lets an old,
  // high-importance memory outrank the memory that actually answers the query —
  // the ranking optimises for "what matters generally" when the caller asked
  // "what matters here". compositeScore is still computed and returned; only the
  // ordering of direct hits changes.
  //
  // Linked results keep composite ordering: they have no vector score at all
  // (they were reached through the graph, not the query), so link strength,
  // importance and recency are the only signals available to rank them by.
  directScored.sort((a, b) => b.vectorScore - a.vectorScore);
  linkedScored.sort((a, b) => b.compositeScore - a.compositeScore);

  // Apply total cap
  const totalBudget = cfg.maxTotal;
  const directCapped = directScored.slice(0, totalBudget);
  const linkedBudget = totalBudget - directCapped.length;
  const linkedCapped = linkedScored.slice(0, Math.max(0, linkedBudget));

  log.info('multi-hop retrieval complete', {
    directHits: directCapped.length,
    linkedHits: linkedCapped.length,
    total: directCapped.length + linkedCapped.length,
  });

  return { direct: directCapped, linked: linkedCapped };
}
