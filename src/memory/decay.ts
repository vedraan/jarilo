// ─── Importance Decay & Lifecycle ────────────────────────────────────
// Memories lose importance over time unless they're accessed. This module
// calculates effective importance, and decides whether a memory should be
// promoted to a higher tier or pruned from the system entirely.
//
// The core formula:
//   effective = stored_importance * exp(-decay_rate * days_since_access)
//             + log1p(access_count) * 0.05
//
// The first term decays exponentially — unused memories fade.
// The second term reinforces — frequently accessed memories resist decay.
// A state fact has the first term only: how things stood stops being true
// however often it was asked about.

import { type Memory, DECAY_RATES } from '../types/memory.js';

/** Milliseconds → fractional days. */
function diffDays(a: Date, b: Date): number {
  return (a.getTime() - b.getTime()) / (1000 * 60 * 60 * 24);
}

/**
 * Calculate the effective importance of a memory right now.
 *
 * This is the "true" importance after decay + reinforcement, distinct from
 * the stored `memory.importance` field which is the initial value at creation.
 *
 * IMPORTANT: Qdrant search filters use the STORED importance, not this value.
 * That means search can return memories whose effective importance is very low.
 * See searchMemories() in store.ts for details on this limitation.
 *
 * @returns Clamped to [0.0, 1.0]
 */
export function calculateImportance(memory: Memory, now: Date = new Date()): number {
  const daysSinceAccess = diffDays(now, new Date(memory.lastAccessed));
  const decayRate = DECAY_RATES[memory.tier];

  // Exponential decay: importance halves every (ln2 / rate) days
  //   short: ~3.5 days    mid: ~35 days    long: ~347 days
  const decayed = memory.importance * Math.exp(-decayRate * daysSinceAccess);

  // Reinforcement: each access adds diminishing returns (logarithmic).
  // 5 accesses ≈ +0.09, 10 ≈ +0.12, 50 ≈ +0.20
  // None for a state fact: from two accesses the term alone is above the prune
  // threshold, and such a record would never fade.
  const reinforcement = memory.state ? 0 : Math.log1p(memory.accessCount) * 0.05;

  return Math.min(1.0, Math.max(0, decayed + reinforcement));
}

/**
 * Should this memory be deleted?
 *
 * Memories below the threshold are considered dead — their information
 * has either decayed from disuse or was never important to begin with.
 * Default threshold 0.05 means even a single access (reinforcement +0.03)
 * won't rescue a fully-decayed memory.
 *
 * Called during prune passes in both memory_load (auto-consolidation)
 * and memory_consolidate (explicit end-of-session).
 */
export function shouldPrune(memory: Memory, threshold = 0.05): boolean {
  return calculateImportance(memory) < threshold;
}

/**
 * Should this memory move up a tier?
 *
 * Two paths to promotion:
 *
 * 1. HIGH-ACCESS PATH: accessed >= 5 times AND effective importance > 0.6.
 *    This is the standard path — a memory proves its value through repeated use.
 *
 * 2. RESCUE PATH (short-tier only): the memory was saved with high initial
 *    importance (>= 0.7) but is decaying fast because short-tier rate is 0.2/day.
 *    If effective importance drops below 60% of the initial value (~3 days),
 *    promote to mid-tier where the decay rate is 10x slower.
 *    This prevents important-but-infrequently-accessed short memories from
 *    being pruned before anyone has a chance to use them.
 *
 * ORDERING DEPENDENCY: promotion must run BEFORE pruning. If they run in
 * parallel (as inject.ts previously did with Promise.all), a memory eligible
 * for rescue can be pruned before the promotion takes effect.
 * consolidation.ts runs them sequentially (correct). inject.ts now does too.
 */
export function shouldPromote(memory: Memory): boolean {
  // Long-tier is the final tier — nowhere to promote to
  if (memory.tier === 'long') return false;

  const currentImportance = calculateImportance(memory);

  // Path 1: high-access — frequently used and still relevant
  if (memory.accessCount >= 5 && currentImportance > 0.6) return true;

  // Path 2: rescue — short-tier aging out despite high initial importance.
  // Only applies to short→mid. Mid→long requires the high-access path.
  if (memory.tier === 'short' && memory.importance >= 0.7 && currentImportance < memory.importance * 0.6) {
    return true;
  }

  return false;
}

/**
 * Promotion goes one step at a time: short → mid → long.
 * Never skips (short → long) to ensure memories earn each tier.
 */
export function nextTier(tier: Memory['tier']): Memory['tier'] {
  if (tier === 'short') return 'mid';
  return 'long';
}
