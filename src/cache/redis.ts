// ─── Redis Cache ────────────────────────────────────────────────────
// Short-term cache layer on top of Qdrant (the source of truth).
//
// Purpose: fast reads for recently-saved memories without hitting Qdrant.
// Each memory is cached as a JSON blob with a tier-dependent TTL.
//
// Cache lifecycle:
//   - Written on storeMemory() (every save)
//   - Updated on recacheMemory() (tier promotion changes TTL)
//   - Expires naturally per TTL (short=1d, mid=2w, long=never)
//   - NOT updated by touchMemory() — Qdrant payload updates don't sync
//     to Redis, so cached data can drift from Qdrant on lastAccessed/accessCount.
//     This is acceptable because the cache is only used for fast reads,
//     not for decay calculations (which always read from Qdrant).
//
// NOTE: getCachedMemory() is currently unused — all reads go through Qdrant.
// It's here for future optimization (check cache before Qdrant query).

import { Redis } from 'ioredis';
import { v4 as uuid } from 'uuid';
import type { Memory } from '../types/memory.js';
import type { MemoryLink, LinkType } from '../types/memory.js';
import { createLogger } from '../logger.js';
import { redisAuthOptions, withStoreAuthErrors } from '../store-credentials.js';

const log = createLogger('redis');

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

let client: Redis | null = null;

/**
 * Get or create the Redis client. Uses lazy connect — the TCP connection
 * isn't established until the first command. maxRetriesPerRequest=3 means
 * a failed command retries 3 times before throwing.
 */
export function getRedis(): Redis {
  if (!client) {
    client = withStoreAuthErrors(
      new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 3, ...redisAuthOptions(REDIS_URL) }),
      'redis',
    );
  }
  return client;
}

/**
 * Namespace for every Redis key this module writes.
 *
 * Configurable so a second Jarilo instance can share one Redis without its
 * keys colliding with the personal one. The sandbox gateway does NOT set it:
 * sandboxes share the personal universe and separate by `project:` tag. Setting
 * REDIS_PREFIX (with QDRANT_COLLECTION on the vector side) is how an isolated
 * instance is opted into, not the default.
 */
const KEY_NS = process.env.REDIS_PREFIX ?? 'jarilo';

/** Redis key prefix for individual memory cache entries. */
export const PREFIX = `${KEY_NS}:mem:`;

/** Redis key prefix for session context cache (1-day TTL). */
const SESSION_PREFIX = `${KEY_NS}:session:`;

/**
 * TTLs in seconds, per tier.
 *   short: 1 day — ephemeral, evicted quickly
 *   mid:   2 weeks — project-scoped, matches the tier's intended lifespan
 *   long:  0 (no expiry) — persistent memories live in Redis indefinitely.
 *          They're also in Qdrant, so this is just a convenience cache.
 */
const TIER_TTL: Record<Memory['tier'], number> = {
  short: 60 * 60 * 24,       // 1 day
  mid: 60 * 60 * 24 * 14,    // 2 weeks
  long: 0,                    // no expiry
};

/**
 * Cache a newly stored memory with the correct tier TTL.
 * Called by storeMemory() after writing to Qdrant.
 */
export async function cacheMemory(memory: Memory): Promise<void> {
  const redis = getRedis();
  const ttl = TIER_TTL[memory.tier];
  const value = JSON.stringify(memory);

  if (ttl > 0) {
    await redis.set(`${PREFIX}${memory.id}`, value, 'EX', ttl);
  } else {
    await redis.set(`${PREFIX}${memory.id}`, value);
  }
}

/**
 * Update a cached memory in-place (e.g., after tier promotion).
 * Merges `updates` into the existing cached object and resets the TTL
 * to match the new tier.
 *
 * If the cache entry has already expired (e.g., a short-tier memory
 * promoted after its 1-day TTL), this is a no-op — the memory still
 * exists in Qdrant (source of truth), just not in the cache.
 */
export async function recacheMemory(id: string, updates: Partial<Memory>): Promise<void> {
  const redis = getRedis();
  const key = `${PREFIX}${id}`;
  const raw = await redis.get(key);
  if (!raw) return; // Already expired or never cached — Qdrant is source of truth

  const memory = JSON.parse(raw) as Memory;
  Object.assign(memory, updates);

  const ttl = TIER_TTL[memory.tier];
  const value = JSON.stringify(memory);

  if (ttl > 0) {
    await redis.set(key, value, 'EX', ttl);
  } else {
    await redis.set(key, value);
  }
}

// ─── Embedding Version Marker ───────────────────────────────────────
// Records which embedding scheme the vectors in Qdrant were produced with,
// so a half-migrated collection is detectable. Version 1 = raw text (pre-v0.3),
// version 2 = nomic-embed-text task prefixes. Stored in Redis rather than
// Qdrant because it is operational state, not memory data.
//
// Redis is a cache, so this key can be lost (flush, eviction, fresh volume).
// A missing key therefore means "unknown", never "unmigrated" — callers warn
// but must not act destructively on it.

const EMBED_VERSION_KEY = `${KEY_NS}:embed_version`;

/** Read the recorded embedding version, or null if never set / Redis unreachable. */
export async function getEmbedVersion(): Promise<number | null> {
  const redis = getRedis();
  const raw = await redis.get(EMBED_VERSION_KEY);
  if (raw === null) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Record the embedding version. Called by the migration script on success. */
export async function setEmbedVersion(version: number): Promise<void> {
  const redis = getRedis();
  await redis.set(EMBED_VERSION_KEY, String(version));
  log.info('embed version recorded', { version });
}

/**
 * Shut down the Redis connection cleanly.
 * Called during graceful server shutdown (if implemented).
 */
export async function closeRedis(): Promise<void> {
  if (client) {
    await client.quit();
    client = null;
  }
}

// ─── Associative Links ──────────────────────────────────────────────
// Links form a graph between memories, stored in Redis sorted sets for
// fast traversal. Qdrant is for vectors; Redis is for relationships.
//
// Key patterns:
//   {ns}:links:out:{sourceId}  — sorted set (member=linkId, score=strength)
//   {ns}:links:in:{targetId}   — sorted set (member=linkId, score=strength)
//   {ns}:link:{linkId}         — hash with full link object
// where {ns} is REDIS_PREFIX (default 'jarilo').

export const LINK_OUT_PREFIX = `${KEY_NS}:links:out:`;
export const LINK_IN_PREFIX = `${KEY_NS}:links:in:`;
export const LINK_PREFIX = `${KEY_NS}:link:`;

/**
 * Store a link between two memories. Creates sorted set entries in both
 * directions (out from source, in to target) for bidirectional traversal.
 */
export async function storeLink(input: {
  sourceId: string;
  targetId: string;
  linkType: LinkType;
  strength?: number;
}): Promise<MemoryLink> {
  const redis = getRedis();
  const link: MemoryLink = {
    id: uuid(),
    sourceId: input.sourceId,
    targetId: input.targetId,
    linkType: input.linkType,
    strength: input.strength ?? 0.7,
    createdAt: new Date().toISOString(),
  };

  const pipeline = redis.pipeline();

  // Store the full link object
  pipeline.hset(`${LINK_PREFIX}${link.id}`, {
    id: link.id,
    sourceId: link.sourceId,
    targetId: link.targetId,
    linkType: link.linkType,
    strength: String(link.strength),
    createdAt: link.createdAt,
  });

  // Add to outgoing sorted set (source → target)
  pipeline.zadd(`${LINK_OUT_PREFIX}${link.sourceId}`, link.strength, link.id);

  // Add to incoming sorted set (target ← source)
  pipeline.zadd(`${LINK_IN_PREFIX}${link.targetId}`, link.strength, link.id);

  await pipeline.exec();

  log.debug('link stored', {
    id: link.id,
    type: link.linkType,
    source: link.sourceId,
    target: link.targetId,
    strength: link.strength,
  });

  return link;
}

/**
 * Get all outgoing links from a memory (source → targets).
 * Returns links sorted by strength (highest first).
 */
export async function getOutgoingLinks(sourceId: string): Promise<MemoryLink[]> {
  const redis = getRedis();
  // ZREVRANGE returns highest score first
  const linkIds = await redis.zrevrange(`${LINK_OUT_PREFIX}${sourceId}`, 0, -1);
  return fetchLinks(redis, linkIds);
}

/**
 * Get all incoming links to a memory (sources → target).
 */
export async function getIncomingLinks(targetId: string): Promise<MemoryLink[]> {
  const redis = getRedis();
  const linkIds = await redis.zrevrange(`${LINK_IN_PREFIX}${targetId}`, 0, -1);
  return fetchLinks(redis, linkIds);
}

/**
 * Get IDs of memories linked to the given memory, up to `depth` hops away.
 * Depth 1 = direct neighbors only. Depth 2 = neighbors of neighbors, etc.
 *
 * Returns a Set of unique memory IDs (excludes the starting ID).
 */
export async function getLinkedMemoryIds(
  memoryId: string,
  depth = 1,
): Promise<Set<string>> {
  const visited = new Set<string>();
  const result = new Set<string>();
  let frontier = [memoryId];
  visited.add(memoryId);

  for (let hop = 0; hop < depth; hop++) {
    const nextFrontier: string[] = [];

    for (const id of frontier) {
      const outgoing = await getOutgoingLinks(id);
      const incoming = await getIncomingLinks(id);

      for (const link of [...outgoing, ...incoming]) {
        const neighborId = link.sourceId === id ? link.targetId : link.sourceId;
        if (!visited.has(neighborId)) {
          visited.add(neighborId);
          result.add(neighborId);
          nextFrontier.push(neighborId);
        }
      }
    }

    frontier = nextFrontier;
    if (!frontier.length) break;
  }

  return result;
}

/**
 * Prune links with strength below threshold.
 * Called during consolidation alongside memory pruning.
 */
export async function pruneWeakLinks(threshold = 0.05): Promise<number> {
  const redis = getRedis();
  let pruned = 0;

  // Scan all link keys to find weak ones.
  // This is a full scan — acceptable for a single-user system.
  let cursor = '0';
  do {
    const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', `${LINK_PREFIX}*`, 'COUNT', 100);
    cursor = nextCursor;

    for (const key of keys) {
      const data = await redis.hgetall(key);
      if (!data.strength) continue;

      const strength = parseFloat(data.strength);
      if (strength < threshold) {
        const linkId = data.id;
        const pipeline = redis.pipeline();
        pipeline.del(key);
        pipeline.zrem(`${LINK_OUT_PREFIX}${data.sourceId}`, linkId);
        pipeline.zrem(`${LINK_IN_PREFIX}${data.targetId}`, linkId);
        await pipeline.exec();
        pruned++;
      }
    }
  } while (cursor !== '0');

  if (pruned) {
    log.info('pruned weak links', { pruned, threshold });
  }

  return pruned;
}

/**
 * Get total link count. Used by reflection/stats.
 */
export async function getLinkCount(): Promise<number> {
  const redis = getRedis();
  let count = 0;
  let cursor = '0';
  do {
    const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', `${LINK_PREFIX}*`, 'COUNT', 100);
    cursor = nextCursor;
    count += keys.length;
  } while (cursor !== '0');
  return count;
}

/** Every link in the namespace, each with its fields as stored. For export and import. */
export async function listLinks(): Promise<Array<Record<string, string>>> {
  const redis = getRedis();
  const keys = new Set<string>();
  let cursor = '0';
  do {
    const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', `${LINK_PREFIX}*`, 'COUNT', 500);
    cursor = nextCursor;
    for (const key of batch) keys.add(key);
  } while (cursor !== '0');

  const links: Array<Record<string, string>> = [];
  for (const key of keys) {
    const data = await redis.hgetall(key);
    if (data.id) links.push(data);
  }
  return links;
}

/** Write a link back exactly as listLinks() returned it, with both of its index entries. */
export async function restoreLink(link: Record<string, string>): Promise<void> {
  const pipeline = getRedis().pipeline();
  pipeline.hset(`${LINK_PREFIX}${link.id}`, link);
  pipeline.zadd(`${LINK_OUT_PREFIX}${link.sourceId}`, Number(link.strength), link.id);
  pipeline.zadd(`${LINK_IN_PREFIX}${link.targetId}`, Number(link.strength), link.id);
  await pipeline.exec();
}

/** Helper: fetch full link objects from a list of link IDs. */
async function fetchLinks(redis: Redis, linkIds: string[]): Promise<MemoryLink[]> {
  if (!linkIds.length) return [];

  const links: MemoryLink[] = [];
  for (const linkId of linkIds) {
    const data = await redis.hgetall(`${LINK_PREFIX}${linkId}`);
    if (data.id) {
      links.push({
        id: data.id,
        sourceId: data.sourceId,
        targetId: data.targetId,
        linkType: data.linkType as LinkType,
        strength: parseFloat(data.strength),
        createdAt: data.createdAt,
      });
    }
  }
  return links;
}
