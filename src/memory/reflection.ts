// ─── Memory Reflection ──────────────────────────────────────────────
// Metacognition: the memory system thinking about its own memories.
// Detects contradictions, stale clusters, orphan memories, and suggests
// consolidation opportunities. Called on-demand via memory_reflect.

import { getAllMemories, getActiveMemoryCount, searchMemories } from './store.js';
import { getLinkedMemoryIds, getLinkCount } from '../cache/redis.js';
import { calculateImportance } from './decay.js';
import type { Memory, MemoryTier, SearchFilters } from '../types/memory.js';
import { asSeenBy, hiddenFrom, hiddenProjectTags } from '../scope.js';
import { quoteOf, shownTags } from '../types/memory.js';
import { createLogger } from '../logger.js';
import { CONTRADICTION_MIN_SIMILARITY, CONTRADICTION_MAX_SIMILARITY, CONTRADICTION_UNSIGNALLED_SIMILARITY } from '../types/memory.js';

const log = createLogger('reflection');

export interface ReflectionReport {
  contradictions: Array<{
    memoryAId: string;
    memoryAContent: string;
    memoryBId: string;
    memoryBContent: string;
    similarity: number;
  }>;
  staleClusters: Array<{
    tag: string;
    memoryCount: number;
    avgImportance: number;
    suggestion: 'prune' | 'consolidate' | 'review';
  }>;
  orphanMemories: Array<{
    id: string;
    content: string;
    daysSinceAccess: number;
  }>;
  consolidationSuggestions: Array<{
    memoryIds: string[];
    topic: string;
    avgSimilarity: number;
  }>;
  stats: {
    totalMemories: number;
    byTier: Record<MemoryTier, number>;
    avgImportance: number;
    totalLinks: number;
    totalEpisodes: number;
  };
}

/**
 * Generate a full reflection report on the memory system.
 *
 * @param scope - 'full' scans all memories, 'recent' limits to last 7 days.
 */
export async function generateReflectionReport(
  scope: 'full' | 'recent' = 'recent',
  visibleTo?: string | null,
): Promise<ReflectionReport> {
  log.info('generating reflection report', { scope });

  // Private projects: this report QUOTES memories. Asked for by a session, it
  // is drawn from what that session may be shown — the memories it analyses and
  // the neighbours it compares them with alike.
  const hidden = visibleTo === undefined ? [] : hiddenProjectTags(visibleTo);
  const scoped: SearchFilters | undefined = visibleTo === undefined ? undefined : { visibleTo };
  const allMemories = (await getAllMemories())
    .filter((m) => !hiddenFrom(visibleTo, m, hidden))
    .map((m) => asSeenBy(visibleTo, m, hidden));
  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86400000);

  // Filter to scope
  const memories = scope === 'recent'
    ? allMemories.filter((m) => new Date(m.createdAt) >= sevenDaysAgo)
    : allMemories;

  // Only consider active (non-superseded) fact memories
  const active = memories.filter((m) =>
    m.confidence > 0 && (m.kind ?? 'fact') === 'fact',
  );

  const [contradictions, staleClusters, orphans, consolidations, stats] = await Promise.all([
    detectContradictions(active, scoped),
    findStaleClusters(allMemories.filter((m) => m.confidence > 0)),
    findOrphans(active, now),
    suggestConsolidations(active, scoped),
    computeStats(allMemories),
  ]);

  const report: ReflectionReport = {
    contradictions,
    staleClusters,
    orphanMemories: orphans,
    consolidationSuggestions: consolidations,
    stats,
  };

  log.info('reflection report generated', {
    contradictions: report.contradictions.length,
    staleClusters: report.staleClusters.length,
    orphans: report.orphanMemories.length,
    consolidations: report.consolidationSuggestions.length,
  });

  return report;
}

/**
 * Detect potential contradictions: pairs of memories that are semantically
 * similar but might say different things.
 *
 * Uses a two-tier approach to reduce false positives:
 *   1. High-confidence contradictions (cosine 0.65-0.85 AND structural signal):
 *      - Opposite sentiments (positive vs negative)
 *      - Existing 'contradicts' link in the graph
 *   2. Possible contradictions (cosine 0.75-0.85 without structural signal):
 *      Only very high similarity without structural evidence, since at this
 *      range they're clearly about the same thing but differ in content.
 *
 * Calibrated against nomic-embed-text noise floor: unrelated pairs score
 * up to ~0.46, same-domain pairs ~0.47, truly related pairs 0.57-0.68.
 * The 0.65 lower bound avoids flagging merely-related memories.
 */
async function detectContradictions(
  memories: Memory[],
  filters?: SearchFilters,
): Promise<ReflectionReport['contradictions']> {
  const contradictions: ReflectionReport['contradictions'] = [];
  const highImportance = memories.filter((m) => calculateImportance(m) > 0.4);

  for (const mem of highImportance.slice(0, 20)) {
    const results = await searchMemories(mem.content, 5, 0.1, filters);
    for (const r of results) {
      if (r.memory.id === mem.id) continue;

      // Must be in the "same topic but not duplicate" zone
      if (r.score < CONTRADICTION_MIN_SIMILARITY || r.score > CONTRADICTION_MAX_SIMILARITY) continue;

      // Check for structural contradiction signals
      const hasSentimentDivergence = mem.sentiment && r.memory.sentiment
        && mem.sentiment !== 'neutral' && r.memory.sentiment !== 'neutral'
        && mem.sentiment !== 'mixed' && r.memory.sentiment !== 'mixed'
        && mem.sentiment !== r.memory.sentiment;

      const hasContradictLink = await checkContradictLink(mem.id, r.memory.id);

      // Two tiers:
      // Tier 1: structural signal present — report at 0.65+
      // Tier 2: no structural signal — only report at 0.75+ (very high similarity)
      const structuralSignal = hasSentimentDivergence || hasContradictLink;
      if (!structuralSignal && r.score < CONTRADICTION_UNSIGNALLED_SIMILARITY) continue;

      // Deduplicate pairs
      const exists = contradictions.some(
        (c) =>
          (c.memoryAId === mem.id && c.memoryBId === r.memory.id) ||
          (c.memoryAId === r.memory.id && c.memoryBId === mem.id),
      );
      if (!exists) {
        contradictions.push({
          memoryAId: mem.id,
          memoryAContent: quoteOf(mem, 200),
          memoryBId: r.memory.id,
          memoryBContent: quoteOf(r.memory, 200),
          similarity: r.score,
        });
      }
    }
    if (contradictions.length >= 10) break;
  }

  return contradictions;
}

/** Check if a 'contradicts' link exists between two memories (in either direction). */
async function checkContradictLink(idA: string, idB: string): Promise<boolean> {
  const linksFromA = await getLinkedMemoryIds(idA, 1);
  if (linksFromA.has(idB)) return true;
  const linksFromB = await getLinkedMemoryIds(idB, 1);
  return linksFromB.has(idA);
}

/**
 * Find clusters of memories (grouped by tag prefix) where the average
 * effective importance is low — indicating a stale topic.
 */
async function findStaleClusters(
  memories: Memory[],
): Promise<ReflectionReport['staleClusters']> {
  const clusters = new Map<string, Memory[]>();

  for (const mem of memories) {
    for (const tag of shownTags(mem)) {
      const prefix = tag.includes(':') ? tag : `tag:${tag}`;
      if (!clusters.has(prefix)) clusters.set(prefix, []);
      clusters.get(prefix)!.push(mem);
    }
  }

  const stale: ReflectionReport['staleClusters'] = [];
  for (const [tag, mems] of clusters) {
    if (mems.length < 2) continue; // skip singletons
    const avgImportance = mems.reduce((sum, m) => sum + calculateImportance(m), 0) / mems.length;
    if (avgImportance < 0.2) {
      stale.push({
        tag,
        memoryCount: mems.length,
        avgImportance: parseFloat(avgImportance.toFixed(3)),
        suggestion: mems.length > 5 ? 'prune' : avgImportance < 0.1 ? 'prune' : 'consolidate',
      });
    }
  }

  return stale.sort((a, b) => a.avgImportance - b.avgImportance);
}

/**
 * Find orphan memories: no associative links, low access count,
 * and older than 7 days. These are isolated and potentially forgotten.
 */
async function findOrphans(
  memories: Memory[],
  now: Date,
): Promise<ReflectionReport['orphanMemories']> {
  const orphans: ReflectionReport['orphanMemories'] = [];

  for (const mem of memories) {
    const daysSinceAccess = (now.getTime() - new Date(mem.lastAccessed).getTime()) / 86400000;
    if (mem.accessCount < 2 && daysSinceAccess > 7) {
      const links = await getLinkedMemoryIds(mem.id, 1);
      if (links.size === 0) {
        orphans.push({
          id: mem.id,
          content: quoteOf(mem, 200),
          daysSinceAccess: parseFloat(daysSinceAccess.toFixed(1)),
        });
      }
    }
    // Cap
    if (orphans.length >= 20) break;
  }

  return orphans.sort((a, b) => b.daysSinceAccess - a.daysSinceAccess);
}

/**
 * Suggest groups of 3+ memories with high mutual cosine similarity (>0.75)
 * that could be merged into a single consolidated memory.
 */
async function suggestConsolidations(
  memories: Memory[],
  filters?: SearchFilters,
): Promise<ReflectionReport['consolidationSuggestions']> {
  const suggestions: ReflectionReport['consolidationSuggestions'] = [];
  const checked = new Set<string>();

  for (const mem of memories.slice(0, 30)) {
    if (checked.has(mem.id)) continue;

    const results = await searchMemories(mem.content, 5, 0.1, filters);
    const similar = results.filter(
      (r) => r.memory.id !== mem.id && r.score > 0.75 && !checked.has(r.memory.id),
    );

    if (similar.length >= 2) {
      const group = [mem.id, ...similar.map((r) => r.memory.id)];
      const avgSim = similar.reduce((sum, r) => sum + r.score, 0) / similar.length;
      group.forEach((id) => checked.add(id));

      suggestions.push({
        memoryIds: group,
        topic: quoteOf(mem, 100),
        avgSimilarity: parseFloat(avgSim.toFixed(3)),
      });
    }

    if (suggestions.length >= 5) break;
  }

  return suggestions;
}

/** Compute aggregate stats about the memory system. */
async function computeStats(
  allMemories: Memory[],
): Promise<ReflectionReport['stats']> {
  const active = allMemories.filter((m) => m.confidence > 0);
  const byTier: Record<MemoryTier, number> = { short: 0, mid: 0, long: 0 };
  let totalImportance = 0;
  let episodeCount = 0;

  for (const m of active) {
    byTier[m.tier]++;
    totalImportance += calculateImportance(m);
    if ((m.kind ?? 'fact') === 'episode') episodeCount++;
  }

  const totalLinks = await getLinkCount();

  return {
    totalMemories: active.length,
    byTier,
    avgImportance: active.length ? parseFloat((totalImportance / active.length).toFixed(3)) : 0,
    totalLinks,
    totalEpisodes: episodeCount,
  };
}

/** Format a reflection report as readable markdown. */
export function formatReflectionReport(report: ReflectionReport): string {
  const sections: string[] = [];

  sections.push('# Memory Reflection Report');

  // Stats
  const s = report.stats;
  sections.push([
    '## Stats',
    `- **Total memories:** ${s.totalMemories} (short: ${s.byTier.short}, mid: ${s.byTier.mid}, long: ${s.byTier.long})`,
    `- **Episodes:** ${s.totalEpisodes}`,
    `- **Links:** ${s.totalLinks}`,
    `- **Avg importance:** ${s.avgImportance}`,
  ].join('\n'));

  // Contradictions
  if (report.contradictions.length) {
    sections.push('## Potential Contradictions\n' + report.contradictions.map((c) =>
      `- **${c.memoryAId.slice(0, 8)}** vs **${c.memoryBId.slice(0, 8)}** (similarity: ${c.similarity.toFixed(2)})\n  A: "${c.memoryAContent}"\n  B: "${c.memoryBContent}"`,
    ).join('\n\n'));
  }

  // Stale clusters
  if (report.staleClusters.length) {
    sections.push('## Stale Clusters\n' + report.staleClusters.map((c) =>
      `- **${c.tag}**: ${c.memoryCount} memories, avg importance ${c.avgImportance} -> ${c.suggestion}`,
    ).join('\n'));
  }

  // Orphans
  if (report.orphanMemories.length) {
    sections.push('## Orphan Memories\n' + report.orphanMemories.map((o) =>
      `- **${o.id.slice(0, 8)}** (${o.daysSinceAccess} days since access): "${o.content}"`,
    ).join('\n'));
  }

  // Consolidation suggestions
  if (report.consolidationSuggestions.length) {
    sections.push('## Consolidation Suggestions\n' + report.consolidationSuggestions.map((c) =>
      `- ${c.memoryIds.length} memories about "${c.topic}" (avg similarity: ${c.avgSimilarity})`,
    ).join('\n'));
  }

  if (!report.contradictions.length && !report.staleClusters.length &&
      !report.orphanMemories.length && !report.consolidationSuggestions.length) {
    sections.push('\nMemory system looks healthy. No issues detected.');
  }

  return sections.join('\n\n');
}
