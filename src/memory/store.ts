// ─── Memory Store ───────────────────────────────────────────────────
// All Qdrant CRUD operations live here. This is the primary persistence
// layer — Redis is just a cache on top (see cache/redis.ts).
//
// Data flow:
//   memory_save → embed → findNearDuplicate → storeMemory → Qdrant + Redis
//   memory_load (default format) / --sweep → promoteMemories → pruneMemories → searchMemories → touchMemory
//   memory_consolidate → (per memory: embed → dedup → store) → promote → prune

import { v4 as uuid } from 'uuid';
import type { Memory, MemoryTier, MemorySearchResult, SearchFilters, Episode, MemoryKind, MemoryOrigin, SessionSentiment } from '../types/memory.js';
import { EMBEDDING_DIM, MAX_ACTIVE_MEMORIES, MEMORY_CAP_WARNING_THRESHOLD, PATTERN_TAGS, PAYLOAD_INDEXES, isGoalTagged, isPatternTagged } from '../types/memory.js';
import { embed, EMBED_VERSION } from './embeddings.js';
import { calculateImportance, shouldPrune, shouldPromote, nextTier } from './decay.js';
import { cacheMemory, recacheMemory, storeLink, getEmbedVersion, setEmbedVersion } from '../cache/redis.js';
import { createLogger } from '../logger.js';
import { SCOPE_TAG_PREFIX, domainConditions, filtersOnHidden, hiddenProjectTags, privateProjects, shownTo, visibilityConditions } from '../scope.js';
import { db, rawQdrant, COLLECTION } from './db.js';
import { currentOwner, runAsOwner, TEAM_OWNER } from '../owner.js';
import { DUPLICATE_SIMILARITY } from '../types/memory.js';

const log = createLogger('store');

/** Max characters of memory content, or of a query, to include in a log line.
 *  The text can be a gateway caller's, and as large as the request. */
export const LOG_CONTENT_LIMIT = 300;

// Points are read and written through `db` (src/memory/db.ts), which scopes every
// operation to the current owner. `rawQdrant()` is for collection administration
// only — see ensureCollection().

// ─── Payload → Memory helper ────────────────────────────────────────
// Qdrant returns payload as Record<string, unknown>. This function
// hydrates it into a typed Memory object. Used by every read path.

function pointToMemory(point: { id: string | number; payload?: Record<string, unknown> | null; vector?: number[] | Record<string, number[]> | null }): Memory {
  const p = point.payload as Record<string, unknown>;
  return {
    id: point.id as string,
    content: p.content as string,
    embedding: point.vector as number[],
    tier: p.tier as MemoryTier,
    importance: p.importance as number,
    createdAt: p.createdAt as string,
    lastAccessed: p.lastAccessed as string,
    accessCount: p.accessCount as number,
    tags: p.tags as string[],
    sessionId: p.sessionId as string,
    supersedes: p.supersedes as string[] | undefined,
    confidence: p.confidence as number,
    kind: (p.kind as MemoryKind) ?? 'fact',
    episodeId: p.episodeId as string | undefined,
    sentiment: p.sentiment as Memory['sentiment'],
    temporalRef: p.temporalRef as string | undefined,
    snippet: p.snippet as string | undefined,
    invalidatedAt: (p.invalidatedAt as string | null) ?? undefined,
    invalidatedBy: (p.invalidatedBy as string | null) ?? undefined,
    invalidatedConfidence: (p.invalidatedConfidence as number | null) ?? undefined,
    progressAt: (p.progressAt as string | null) ?? undefined,
    origin: (p.origin as MemoryOrigin | null) ?? undefined,
    publishedBy: (p.publishedBy as string | null) ?? undefined,
    publishedFrom: (p.publishedFrom as string | null) ?? undefined,
    project: typeof p.project === 'string' ? p.project : undefined,
    ...(p.state === true ? { state: true } : {}),
  };
}

// ─── What a session is shown ────────────────────────────────────────

/** SearchFilters, plus the declaration when the caller has already read it. */
export type LoadFilters = SearchFilters & { privates?: readonly string[] };

/** For a load on behalf of a session: `visibleTo` undefined is no session, and no rule. */
export interface ShownTo {
  visibleTo?: string | null;
  privates?: readonly string[];
  /** Leave out external records, as SearchFilters.omitExternal does. */
  omitExternal?: boolean;
}

/** The clause that leaves out records of outside origin. */
const NOT_EXTERNAL = { key: 'origin', match: { value: 'external' } };

/** What one load for `visibleTo` hides, in code and in the query, from one reading of the declaration. */
function visibility({ visibleTo, privates }: ShownTo = {}): {
  hidden: string[];
  mustNot: Array<Record<string, unknown>>;
} {
  if (visibleTo === undefined) return { hidden: [], mustNot: [] };
  const declared = privates ?? privateProjects();
  return {
    hidden: hiddenProjectTags(visibleTo, declared),
    mustNot: visibilityConditions(visibleTo, declared).mustNot,
  };
}

/**
 * An episode as a session is to see it, or nothing. `tags` is what the stored
 * point carries: an Episode has none of its own, and the release is one.
 */
function episodeShownTo(
  visibleTo: string | null | undefined,
  episode: Episode,
  tags: unknown,
  hidden: readonly string[],
): Episode | undefined {
  if (visibleTo === undefined) return episode;
  const [shown] = shownTo(visibleTo, [{ ...episode, tags: Array.isArray(tags) ? tags as string[] : [] }], hidden);
  if (!shown) return undefined;
  const { tags: _judgedBy, ...seen } = shown;
  return seen;
}

// ─── Collection Setup ───────────────────────────────────────────────

/**
 * Ensure the Qdrant collection exists with correct indexes.
 * Called before every MCP tool handler. Idempotent — skips if already created.
 *
 * Creates payload indexes on tier (keyword), tags (keyword), and importance (float)
 * to enable filtered search without full scans.
 *
 * RACE NOTE: if two MCP server processes start simultaneously (which we've
 * seen in logs), both may try to create the collection. One will succeed,
 * the other will get an error from Qdrant. This is harmless — the check-then-act
 * pattern is imperfect but the worst case is a logged error, not data loss.
 */
export async function ensureCollection(): Promise<void> {
  const qdrant = rawQdrant();
  const collections = await qdrant.getCollections();
  const exists = collections.collections.some((c) => c.name === COLLECTION);

  if (!exists) {
    log.info('creating collection', { name: COLLECTION, dim: EMBEDDING_DIM });
    await qdrant.createCollection(COLLECTION, {
      vectors: { size: EMBEDDING_DIM, distance: 'Cosine' },
    });

    for (const { field, schema } of PAYLOAD_INDEXES) {
      await qdrant.createPayloadIndex(COLLECTION, { field_name: field, field_schema: schema, wait: true });
    }
    // A collection created now can only ever receive prefixed vectors, so record
    // the current scheme rather than leaving the marker unset and warning about a
    // migration that has nothing to migrate. Best-effort: Redis is a cache, and
    // losing this marker must never fail collection creation.
    try {
      await setEmbedVersion(EMBED_VERSION);
    } catch (err) {
      log.warn('could not record embed version for new collection', {
        error: err instanceof Error ? err.message : err,
      });
    }

    log.info('collection created with indexes');
  } else {
    log.debug('collection already exists', { name: COLLECTION });

    // Whichever indexes this collection lacks: one created before a field was
    // indexed never gained it, and searched that field unindexed from then on.
    // Checked rather than simply re-created: asking Qdrant to create an index
    // that exists is accepted, but takes a few hundred milliseconds, and this
    // function runs in front of every injection. `wait`, so that the index is
    // there when this returns: without it the call comes back first, and the
    // next process to look still finds it missing and creates it again.
    try {
      const info = await qdrant.getCollection(COLLECTION);
      const missing = PAYLOAD_INDEXES.filter(({ field }) => !info.payload_schema?.[field]);
      for (const { field, schema } of missing) {
        await qdrant.createPayloadIndex(COLLECTION, { field_name: field, field_schema: schema, wait: true });
      }
      if (missing.length) log.info('payload indexes created', { fields: missing.map(({ field }) => field) });
    } catch (err) {
      log.warn('could not ensure the payload indexes', { error: err instanceof Error ? err.message : err });
    }

    // Scalar quantization trigger: when the collection exceeds 3000 vectors,
    // enable int8 quantization for ~4x memory reduction with minimal accuracy loss.
    // This is idempotent — Qdrant ignores the update if quantization is already enabled.
    try {
      const count = await qdrant.count(COLLECTION, { exact: true });
      if (count.count > 3000) {
        const info = await qdrant.getCollection(COLLECTION);
        if (!info.config?.quantization_config) {
          log.info('enabling scalar quantization', { vectors: count.count, reason: 'collection exceeds 3000 vectors' });
          await qdrant.updateCollection(COLLECTION, {
            quantization_config: {
              scalar: {
                type: 'int8',
                always_ram: true,
              },
            },
          });
          log.info('scalar quantization enabled');
        }
      }
    } catch (err) {
      // Non-fatal — quantization is an optimization, not a requirement
      log.warn('failed to check/enable quantization', { error: err instanceof Error ? err.message : err });
    }

    // Embedding-scheme drift check. Vectors written before v0.3 have no task
    // prefix; querying them with a "search_query: " embedding still works but
    // ranks worse. Warn only — the server must stay usable on an unmigrated
    // collection, and the marker lives in Redis, which can legitimately be empty.
    try {
      const version = await getEmbedVersion();
      if (version !== EMBED_VERSION) {
        log.warn('embedding version mismatch', {
          found: version ?? 'unset',
          expected: EMBED_VERSION,
          hint: 'run `npm run migrate:embeddings` to re-embed the collection with task prefixes',
        });
      }
    } catch (err) {
      log.warn('failed to check embed version', { error: err instanceof Error ? err.message : err });
    }
  }
}

// ─── Near-Duplicate Detection ───────────────────────────────────────

/**
 * Is a write of this stored as state? Only what says so, and never outside
 * content, a goal or a pattern, which have lifecycles of their own. Asked by
 * storeMemory, and by consolidation, which has to know the kind before it writes.
 */
export function isStateKind(input: { state?: boolean; origin?: MemoryOrigin; tags: string[] }): boolean {
  return input.state === true && input.origin !== 'external'
    && !isGoalTagged(input.tags) && !isPatternTagged(input.tags);
}

/**
 * Check if a memory with similar content already exists.
 * Uses the pre-computed embedding to find the nearest neighbor in Qdrant,
 * then checks if the cosine similarity exceeds the threshold.
 *
 * @param embedding - Pre-computed embedding vector (avoids double-embedding)
 * @param threshold - Cosine similarity above which we consider it a duplicate.
 *                    Default 0.87 catches rephrases while allowing genuinely
 *                    different content through. Tested: exact match ≈ 1.0,
 *                    close rephrase ≈ 0.93, different topic < 0.6.
 * @param filters - Optional tag restriction. Passing `{ tags: ['goal:active'] }`
 *                  scopes the comparison to goals, which is what goal creation
 *                  needs: a new goal should be matched against other goals, not
 *                  against whatever unrelated fact happens to be nearest.
 *                  `state` keeps the two kinds apart: how things stand and a
 *                  lasting fact are never duplicates of each other. An external
 *                  record has no kind, so `state: false` still finds it.
 * @param sampled - Ids already written to the calibration log for this
 *                  embedding. A caller that looks more than once for one memory
 *                  passes the same set each time, so that a pair is logged once.
 * @returns The matching memory + score if duplicate found, null otherwise.
 */
export async function findNearDuplicate(
  embedding: number[],
  threshold = DUPLICATE_SIMILARITY,
  filters?: {
    tags?: string[];
    excludeTags?: readonly string[];
    excludeOrigin?: MemoryOrigin;
    /** Only records of this origin. */
    onlyOrigin?: MemoryOrigin;
    /** true: only state records. false: none, unless external. Undefined: both. */
    state?: boolean;
    /**
     * Only records a session of this project may be shown. Named apart from
     * `visibleTo` of the searches, which hand a record back AS SEEN: the match
     * here comes back AS STORED, since the caller compares its tags and decides
     * whether it may be replaced. It must not be shown without shownTo().
     */
    storedVisibleTo?: string | null;
    /** Only records a session of this project may change. See SearchFilters.domainOf. */
    domainOf?: string | null;
  },
  sampled?: Set<string>,
): Promise<MemorySearchResult | null> {

  // Only compare against active memories (confidence > 0).
  // Superseded memories (confidence = 0) should not block new saves.
  const must: Array<Record<string, unknown>> = [{ key: 'confidence', range: { gt: 0 } }];
  for (const tag of filters?.tags ?? []) {
    must.push({ key: 'tags', match: { value: tag } });
  }

  // Patterns never take part in dedup, in either direction. A fact that happens
  // to sit near a pattern's description must not be dropped as its duplicate,
  // memory_save must not hand the model a pattern's id with "re-call with
  // supersedes" — which would disarm the tripwire — and the calibration log
  // below would otherwise write a pattern's description into jarilo.log, where
  // only its name may ever appear.
  const mustNot: Array<Record<string, unknown>> = [...PATTERN_TAGS, ...(filters?.excludeTags ?? [])]
    .map((tag) => ({ key: 'tags', match: { value: tag } }));
  // Private projects, for a caller that will QUOTE the match to a session:
  // memory_save names its near-duplicate. A record the session may not be shown
  // is no match at all. A caller that leaves this unset compares with everything.
  mustNot.push(...visibility({ visibleTo: filters?.storedVisibleTo }).mustNot);
  // For a caller whose memory must not be judged a duplicate of one of these.
  // See consolidateSession: what the session said is not a duplicate of what a
  // page said.
  if (filters?.excludeOrigin) mustNot.push({ key: 'origin', match: { value: filters.excludeOrigin } });
  // For a caller looking for one origin, however near a record of another is.
  if (filters?.onlyOrigin) must.push({ key: 'origin', match: { value: filters.onlyOrigin } });
  // Kind. A lasting record has no `state` field at all, so it is excluded by
  // what it lacks and not matched by a value.
  const isState = { key: 'state', match: { value: true } };
  if (filters?.state === true) must.push(isState);
  if (filters?.state === false) {
    mustNot.push({ must: [isState], must_not: [{ key: 'origin', match: { value: 'external' } }] });
  }
  // For a caller that will CHANGE the match: the nearest record of the domain,
  // not the nearest record and then a question about it.
  if (filters?.domainOf !== undefined) {
    const domain = domainConditions(filters.domainOf);
    must.push(...domain.must);
    mustNot.push(...domain.mustNot);
  }

  const results = await db.query({
    query: embedding,
    limit: 1,
    filter: { must, must_not: mustNot },
    with_payload: true,
    with_vector: true,
  });

  if (!results.points.length) return null;

  const point = results.points[0];
  const score = point.score ?? 0;
  const p = point.payload as Record<string, unknown>;

  log.debug('nearest neighbor check', {
    score: score.toFixed(4),
    threshold,
    isDuplicate: score >= threshold,
    matchedContent: (p.content as string).slice(0, LOG_CONTENT_LIMIT),
  });

  // Threshold recalibration data. The 0.87 dedup cutoff (and the 0.7 auto-link
  // and 0.65–0.85 contradiction bands) were calibrated on raw, unprefixed
  // embeddings. Adding the shared "search_document: " prefix shifts doc↔doc
  // cosine similarity upward by some amount we have not measured. Rather than
  // guess a new number, log every score in the decision zone at info level so
  // the real distribution can be read out of ~/.jarilo/jarilo.log later.
  if (score >= 0.80 && score <= 0.95 && !sampled?.has(String(point.id))) {
    sampled?.add(String(point.id));
    log.info('dedup calibration sample', {
      score: score.toFixed(4),
      threshold,
      verdict: score >= threshold ? 'duplicate' : 'allowed',
      matchedContent: (p.content as string).slice(0, LOG_CONTENT_LIMIT),
    });
  }

  if (score < threshold) return null;

  return {
    memory: pointToMemory(point as { id: string; payload: Record<string, unknown>; vector: number[] }),
    score,
  };
}

// ─── Store ──────────────────────────────────────────────────────────

/** Which of these ids are patterns. Unknown ids are simply not patterns. */
export async function patternIdsAmong(ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const points = await db.retrieve({ ids, with_payload: ['tags'], with_vector: false });
  return points
    .filter((p) => isPatternTagged((p.payload as Record<string, unknown> | null)?.tags as string[] | undefined))
    .map((p) => String(p.id));
}

/**
 * Write a new memory to Qdrant and Redis.
 *
 * @param input.embedding - Optional pre-computed embedding. If provided, skips
 *   the embed() call. Used by memory_save (embeds once for dedup + store) and
 *   consolidation (same pattern). If omitted, embeds the content on the fly.
 *
 * @param input.supersedes - IDs of older memories this one replaces. Those
 *   memories get their confidence set to 0, hiding them from search results.
 *   They are NOT deleted — they still occupy space in Qdrant and get scanned
 *   during promote/prune passes. Future optimization: delete them outright.
 */
export async function storeMemory(input: {
  content: string;
  tier: MemoryTier;
  tags: string[];
  sessionId: string;
  importance?: number;
  confidence?: number;
  supersedes?: string[];
  embedding?: number[];
  kind?: MemoryKind;
  episodeId?: string;
  sentiment?: Memory['sentiment'];
  temporalRef?: string;
  snippet?: string;
  progressAt?: string;
  /** Where the content came from. Set by the writing code path, never from model output. */
  origin?: MemoryOrigin;
  /**
   * Fields written in the same upsert that are not part of the Memory
   * contract — a pattern's cues and reaction, say. Same upsert rather than a
   * setPayload afterwards, so a crash cannot leave a half-made record.
   */
  extraPayload?: Record<string, unknown>;
  /** Keep the content out of the log line. Patterns are personal data. */
  redactLog?: boolean;
  /** About how things stand right now. See Memory.state. */
  state?: boolean;
}): Promise<Memory> {
  const now = new Date().toISOString();

  // `pattern:*` tags are reserved for patterns.ts, the only writer that also
  // stamps a patternName. Anywhere else — a model's memory_save tags, an
  // extracted fact — they would forge a pattern: exempt from pruning, invisible
  // to dedup and arbitration, and never matched by anything. `goal:*` cannot be
  // guarded here because memory_goal writes through this function; the pipeline
  // strips both families itself, see stripReservedTags in extract.ts.
  if (typeof input.extraPayload?.patternName !== 'string' && input.tags.some((t) => t.startsWith('pattern:'))) {
    log.warn('reserved pattern:* tags stripped from a non-pattern memory');
    input = { ...input, tags: input.tags.filter((t) => !t.startsWith('pattern:')) };
  }

  // `scope:*` is reserved as well. The one tag of that family releases a record
  // of a private project to every session, and that is the operator's to
  // decide, record by record: not a model's memory_save tags, not an extracted
  // fact, and not an update inheriting the tags of what it replaces.
  if (input.tags.some((t) => t.startsWith(SCOPE_TAG_PREFIX))) {
    log.warn('reserved scope:* tags stripped');
    input = { ...input, tags: input.tags.filter((t) => !t.startsWith(SCOPE_TAG_PREFIX)) };
  }

  // A pattern is never superseded. Its id is visible through memory_search and
  // memory_pattern list, and a model asked to "change that pattern" can
  // plausibly reach for memory_save — which would set its confidence to 0 and
  // disarm the tripwire silently. The tools refuse such a call before writing
  // anything (patternIdsAmong); this is the last line, before the upsert, for
  // every other caller.
  if (input.supersedes?.length) {
    const patterns = await patternIdsAmong(input.supersedes);
    if (patterns.length) {
      log.warn('refused to supersede a pattern; use memory_pattern update', { ids: patterns });
      input = { ...input, supersedes: input.supersedes.filter((id) => !patterns.includes(id)) };
    }
  }

  // Reuse pre-computed embedding when available (saves ~25ms per call)
  // Outside content never becomes a permanent memory on its own word: a fact
  // drawn from a web page or a paste stays in a tier that decay can still clear.
  if (input.origin === 'external' && input.tier === 'long') {
    input = { ...input, tier: 'mid' };
  }

  // How things stand right now is mid-tier whatever the caller asked for, so
  // that it fades over months. Not short: which facts are state is a small
  // model's call, wrong often enough that the mark must not delete in two weeks,
  // and the short tier is close to what a model calls such a fact anyway.
  // `npm run reconcile` sets short by id, on a list an operator has read, and
  // does not come through here. See isStateKind for what is never state.
  const state = isStateKind(input);
  if (state) input = { ...input, tier: 'mid' };

  const embedding = input.embedding ?? await embed(input.content, 'document');

  const memory: Memory = {
    id: uuid(),
    content: input.content,
    embedding,
    tier: input.tier,
    // Clamp to min 0.1 — a memory at importance 0 would be permanently
    // invisible to search (minImportance filter is 0.1) and just sit in
    // Qdrant waiting for the next prune pass to delete it.
    importance: Math.max(0.1, input.importance ?? 0.7),
    createdAt: now,
    lastAccessed: now,
    accessCount: 0,
    tags: input.tags,
    sessionId: input.sessionId,
    supersedes: input.supersedes,
    confidence: input.confidence ?? 0.8,
    kind: input.kind ?? 'fact',
    episodeId: input.episodeId,
    sentiment: input.sentiment,
    temporalRef: input.temporalRef,
    snippet: input.snippet?.slice(0, 500),
    progressAt: input.progressAt,
    origin: input.origin,
    ...(state ? { state } : {}),
  };

  await db.upsert({
    points: [
      {
        id: memory.id,
        vector: memory.embedding,
        payload: {
          content: memory.content,
          tier: memory.tier,
          importance: memory.importance,
          createdAt: memory.createdAt,
          lastAccessed: memory.lastAccessed,
          accessCount: memory.accessCount,
          tags: memory.tags,
          sessionId: memory.sessionId,
          supersedes: memory.supersedes ?? [],
          confidence: memory.confidence,
          kind: memory.kind ?? 'fact',
          episodeId: memory.episodeId ?? null,
          sentiment: memory.sentiment ?? null,
          temporalRef: memory.temporalRef ?? null,
          snippet: memory.snippet ?? null,
          invalidatedAt: memory.invalidatedAt ?? null,
          progressAt: memory.progressAt ?? null,
          origin: memory.origin ?? null,
          // Present only on a state fact.
          ...(memory.state ? { state: true } : {}),
          ...(input.extraPayload ?? {}),
        },
      },
    ],
  });

  // Mark superseded memories as inactive (confidence=0).
  // They stop appearing in search but aren't deleted from Qdrant.
  // Also create superseded_by links in the associative graph.
  if (memory.supersedes?.length) {
    // Only what is the caller's own, and each id once however often it was
    // named. db.setPayload already passes by an id that is somebody else's, but
    // a link used to be written for EVERY id named — onto a team record, onto
    // another person's memory — and the link graph is one namespace, walked by
    // retrieval for whoever is shown the record at the other end.
    const own = (await db.ownedIds([...new Set(memory.supersedes)])).map(String);
    log.info('superseding memories', { newId: memory.id, superseded: own, named: memory.supersedes.length });
    for (const oldId of own) {
      // invalidatedAt records WHEN belief changed, so the active set at any
      // past date can be reconstructed. confidence alone only says "not now".
      await db.setPayload({
        points: [oldId],
        payload: { confidence: 0, invalidatedAt: now },
      });
      await storeLink({
        sourceId: oldId,
        targetId: memory.id,
        linkType: 'superseded_by',
        strength: 1.0,
      });
    }
  }

  // Cache in Redis with tier-appropriate TTL (short=1d, mid=2w, long=forever)
  await cacheMemory(memory);

  log.info('memory stored', {
    id: memory.id,
    tier: memory.tier,
    importance: memory.importance,
    tags: { length: memory.tags.length, first: memory.tags.slice(0, 3).map((tag) => tag.slice(0, LOG_CONTENT_LIMIT)) },
    content: input.redactLog ? '[redacted]' : memory.content.slice(0, LOG_CONTENT_LIMIT),
  });
  return memory;
}

// ─── Episode Store ──────────────────────────────────────────────────

/**
 * Store a session episode in Qdrant. Episodes are stored as points in the same
 * collection as fact-memories, distinguished by `kind: 'episode'`.
 *
 * The summary is embedded for semantic search. keyDecisions, newFacts, and
 * memoryIds are stored as payload fields for retrieval but not embedded.
 */
export async function storeEpisode(input: {
  sessionId: string;
  summary: string;
  keyDecisions: string[];
  newFacts: string[];
  memoryIds: string[];
  sentiment: SessionSentiment;
  importance?: number;
  tier?: 'mid' | 'long';
  mood?: string;
  turningPoints?: string[];
  surprises?: string[];
  patternOutcomes?: Array<{ name: string; engaged: boolean }>;
  project?: string;
}): Promise<Episode> {
  const now = new Date().toISOString();
  const embedding = await embed(input.summary, 'document');

  const episode: Episode = {
    id: uuid(),
    sessionId: input.sessionId,
    summary: input.summary,
    keyDecisions: input.keyDecisions,
    newFacts: input.newFacts,
    embedding,
    createdAt: now,
    lastAccessed: now,
    accessCount: 0,
    importance: Math.max(0.1, input.importance ?? 0.7),
    memoryIds: input.memoryIds,
    sentiment: input.sentiment,
    tier: input.tier ?? 'mid',
    confidence: 0.8,
    mood: input.mood,
    turningPoints: input.turningPoints,
    surprises: input.surprises,
    patternOutcomes: input.patternOutcomes?.length ? input.patternOutcomes : undefined,
    project: input.project || undefined,
  };

  await db.upsert({
    points: [
      {
        id: episode.id,
        vector: episode.embedding,
        payload: {
          kind: 'episode' as const,
          content: episode.summary,
          summary: episode.summary,
          keyDecisions: episode.keyDecisions,
          newFacts: episode.newFacts,
          tier: episode.tier,
          importance: episode.importance,
          createdAt: episode.createdAt,
          lastAccessed: episode.lastAccessed,
          accessCount: episode.accessCount,
          tags: [],
          sessionId: episode.sessionId,
          memoryIds: episode.memoryIds,
          sentiment: episode.sentiment,
          confidence: episode.confidence,
          mood: episode.mood ?? null,
          turningPoints: episode.turningPoints ?? [],
          surprises: episode.surprises ?? [],
          // Written only when something fired, so an episode from a session
          // without signals has exactly the payload it had before v0.4.
          ...(episode.patternOutcomes ? { patternOutcomes: episode.patternOutcomes } : {}),
          ...(episode.project ? { project: episode.project } : {}),
        },
      },
    ],
  });

  // Cache in Redis with mid-tier TTL
  await cacheMemory({
    ...episode,
    content: episode.summary,
    tags: [],
    kind: 'episode',
  } as unknown as Memory);

  // Create part_of links from each fact-memory to this episode
  for (const memId of episode.memoryIds) {
    await storeLink({
      sourceId: memId,
      targetId: episode.id,
      linkType: 'part_of',
      strength: 1.0,
    });
  }

  log.info('episode stored', {
    id: episode.id,
    sessionId: episode.sessionId.slice(0, LOG_CONTENT_LIMIT),
    sentiment: episode.sentiment,
    memoryCount: episode.memoryIds.length,
    linksCreated: episode.memoryIds.length,
    summary: episode.summary.slice(0, LOG_CONTENT_LIMIT),
  });

  return episode;
}

/**
 * Search for episodes by semantic similarity to a query.
 * Filters to `kind: 'episode'` to exclude fact-memories.
 */
export async function searchEpisodes(
  query: string,
  topK = 5,
  opts: ShownTo = {},
): Promise<Array<{ episode: Episode; score: number }>> {
  const queryEmbedding = await embed(query, 'query');

  // Private projects: an episode of one is found from its own sessions, and a
  // released one everywhere.
  const { hidden, mustNot } = visibility(opts);

  const results = await db.query({
    query: queryEmbedding,
    limit: topK,
    filter: {
      must: [
        { key: 'kind', match: { value: 'episode' } },
        { key: 'confidence', range: { gt: 0 } },
      ],
      ...(mustNot.length ? { must_not: mustNot } : {}),
    },
    with_payload: true,
    with_vector: true,
  });

  return results.points.flatMap((point) => {
    const p = point.payload as Record<string, unknown>;
    const episode = episodeShownTo(opts.visibleTo, {
      id: point.id as string,
      sessionId: p.sessionId as string,
      summary: p.summary as string ?? p.content as string,
      keyDecisions: p.keyDecisions as string[] ?? [],
      newFacts: p.newFacts as string[] ?? [],
      embedding: point.vector as number[],
      createdAt: p.createdAt as string,
      lastAccessed: p.lastAccessed as string,
      accessCount: p.accessCount as number,
      importance: p.importance as number,
      memoryIds: p.memoryIds as string[] ?? [],
      sentiment: p.sentiment as SessionSentiment ?? 'neutral',
      tier: p.tier as 'mid' | 'long',
      confidence: p.confidence as number,
      mood: p.mood as string | undefined,
      turningPoints: p.turningPoints as string[] | undefined,
      surprises: p.surprises as string[] | undefined,
      patternOutcomes: hydrateOutcomes(p.patternOutcomes),
      project: typeof p.project === 'string' ? p.project : undefined,
    } as Episode, p.tags, hidden);
    return episode ? [{ episode, score: point.score ?? 0 }] : [];
  });
}

/** Read a stored patternOutcomes field defensively; absent or malformed → undefined. */
function hydrateOutcomes(raw: unknown): Episode['patternOutcomes'] {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const outcomes = raw
    .filter((o): o is { name: string; engaged: unknown } => !!o && typeof (o as { name?: unknown }).name === 'string')
    .map((o) => ({ name: o.name, engaged: o.engaged === true }));
  return outcomes.length ? outcomes : undefined;
}

/**
 * Pattern outcomes from episodes created at or after `since` (v0.4), flattened
 * — one entry per signal. Feeds the 7-day "Pattern signals" line and the
 * intuition naming.
 *
 * Only episodes that carry the field are scrolled, so the cost is bounded by
 * how often tripwires fire rather than by how many sessions there were.
 */
export async function getRecentPatternOutcomes(since: string): Promise<Array<{ name: string; engaged: boolean; createdAt: string }>> {
  const out: Array<{ name: string; engaged: boolean; createdAt: string }> = [];
  let offset: string | number | undefined;
  for (;;) {
    const page = await db.scroll({
      filter: {
        must: [
          { key: 'kind', match: { value: 'episode' } },
          { key: 'confidence', range: { gt: 0 } },
        ],
        must_not: [{ is_empty: { key: 'patternOutcomes' } }],
      },
      with_payload: ['patternOutcomes', 'createdAt'],
      with_vector: false,
      limit: 100,
      offset,
    });
    for (const point of page.points) {
      const p = point.payload as Record<string, unknown>;
      const createdAt = p.createdAt as string;
      if (!createdAt || createdAt < since) continue;
      for (const o of hydrateOutcomes(p.patternOutcomes) ?? []) out.push({ ...o, createdAt });
    }
    offset = page.next_page_offset as string | number | undefined;
    if (!offset) break;
  }
  return out;
}

/**
 * Fetch the most recent episodes by creation date.
 * Used by inject.ts to populate the "Recent Sessions" context section.
 */
export async function getRecentEpisodes(limit = 3, opts: ShownTo = {}): Promise<Episode[]> {

  // Private projects: an episode of one is nobody else's "last session". Left
  // out BEFORE the newest few are chosen, so that a session elsewhere is shown
  // its own most recent episodes and not one fewer.
  const { hidden, mustNot } = visibility(opts);

  // Qdrant's scroll cannot order by a payload field, so the ordering is done
  // here, in application code.
  const stamps = await db.scrollAll({
    filter: {
      must: [
        { key: 'kind', match: { value: 'episode' } },
        { key: 'confidence', range: { gt: 0 } },
      ],
      ...(mustNot.length ? { must_not: mustNot } : {}),
    },
    with_payload: ['createdAt'],
    with_vector: false,
    limit: 200,
  });

  // Dates first, across ALL pages, then the newest few in full. One page of
  // fifty in id order was every episode until the fifty-first was stored; after
  // that it was an arbitrary fifty, and "the last session" was the newest of
  // those — right only while the newest happened to be among them.
  const newest = stamps
    .map((point) => ({
      id: point.id,
      createdAt: String((point.payload as Record<string, unknown> | null | undefined)?.createdAt ?? ''),
    }))
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, limit)
    .map((stamp) => stamp.id);
  const results = { points: await db.retrieve({ ids: newest, with_payload: true, with_vector: true }) };

  const episodes: Episode[] = results.points.map((point) => {
    const p = point.payload as Record<string, unknown>;
    return {
      id: point.id as string,
      sessionId: p.sessionId as string,
      summary: p.summary as string ?? p.content as string,
      keyDecisions: p.keyDecisions as string[] ?? [],
      newFacts: p.newFacts as string[] ?? [],
      embedding: point.vector as number[],
      createdAt: p.createdAt as string,
      lastAccessed: p.lastAccessed as string,
      accessCount: p.accessCount as number,
      importance: p.importance as number,
      memoryIds: p.memoryIds as string[] ?? [],
      sentiment: p.sentiment as SessionSentiment ?? 'neutral',
      tier: p.tier as 'mid' | 'long',
      confidence: p.confidence as number,
      mood: p.mood as string | undefined,
      turningPoints: p.turningPoints as string[] | undefined,
      surprises: p.surprises as string[] | undefined,
      patternOutcomes: hydrateOutcomes(p.patternOutcomes),
      project: typeof p.project === 'string' ? p.project : undefined,
    };
  });
  const tags = new Map(results.points.map((point) => [String(point.id), (point.payload as Record<string, unknown>).tags]));

  // Sort newest first, take top N
  return episodes
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, limit)
    .flatMap((episode) => episodeShownTo(opts.visibleTo, episode, tags.get(episode.id), hidden) ?? []);
}

// ─── Timeline Search ────────────────────────────────────────────────

/**
 * Search memories by time range using the temporalRef field.
 * Falls back to createdAt for memories without temporalRef.
 *
 * Since Qdrant keyword indexes don't support range queries on strings,
 * we scroll and filter in application code. Acceptable for single-user scale.
 *
 * @param startDate - ISO-8601 date string (inclusive).
 * @param endDate - ISO-8601 date string (inclusive). Defaults to now.
 * @param query - Optional semantic query to further filter results.
 */
export async function searchByTimeRange(
  startDate: string,
  endDate?: string,
  query?: string,
  opts: { includeShared?: boolean } & ShownTo = {},
): Promise<MemorySearchResult[]> {
  const end = endDate ?? new Date().toISOString();

  // Private projects: left out, and a released record shown anonymous.
  const { hidden } = visibility(opts);

  // If a query is provided, do semantic search first then filter by date.
  // Otherwise, scroll all memories and filter by date.
  if (query) {
    // The rule goes into the search, so that hidden records do not use up its
    // fifty places.
    const results = await searchMemories(query, 50, 0.1, { includeShared: opts.includeShared, visibleTo: opts.visibleTo });
    return results.filter((r) => {
      const date = r.memory.temporalRef ?? r.memory.createdAt;
      return date >= startDate && date <= end;
    });
  }

  // No query — scroll and filter by date
  let matches: MemorySearchResult[] = [];

  const collect = async (): Promise<void> => {
    let offset: string | number | undefined = undefined;

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const results: Awaited<ReturnType<typeof db.scroll>> = await db.scroll({
        filter: { must: [{ key: 'confidence', range: { gt: 0 } }] },
        with_payload: true,
        with_vector: true,
        limit: 100,
        offset,
      });

      if (!results.points.length) break;

      for (const point of results.points) {
        const mem = pointToMemory(point as { id: string; payload: Record<string, unknown>; vector: number[] });
        const date = mem.temporalRef ?? mem.createdAt;
        if (date >= startDate && date <= end) {
          matches.push({ memory: mem, score: 0 });
        }
      }

      offset = results.next_page_offset as string | number | undefined;
      if (!offset) break;
    }
  };

  await collect();
  if (opts.includeShared) {
    // The team space is read as its own owner: `db.scroll` only ever sees one.
    if (currentOwner() !== TEAM_OWNER) await runAsOwner(TEAM_OWNER, collect);
    // As in searchByEmbedding: a publisher still has the original, and the
    // team's copy of it beside it would only say the same thing twice.
    const present = new Set(matches.map((match) => match.memory.id));
    matches = matches.filter((match) => !(match.memory.publishedFrom && present.has(match.memory.publishedFrom)));
  }

  // Sort by date, newest first
  matches.sort((a, b) => {
    const dateA = a.memory.temporalRef ?? a.memory.createdAt;
    const dateB = b.memory.temporalRef ?? b.memory.createdAt;
    return dateB.localeCompare(dateA);
  });
  if (opts.visibleTo === undefined) return matches;
  return matches.flatMap((r) => shownTo(opts.visibleTo, [r.memory], hidden).map((memory) => ({ ...r, memory })));
}

// ─── Search ─────────────────────────────────────────────────────────

/**
 * Semantic search across all active memories.
 *
 * KNOWN LIMITATION: The importance filter uses the STORED value in Qdrant,
 * not the dynamically calculated (decayed) value. This means a memory saved
 * at importance 0.7 will pass the minImportance=0.1 filter even if it has
 * effectively decayed to 0.01. The caller should re-rank results using
 * calculateImportance() if decay-aware ordering is needed.
 *
 * Fixing this properly would require either:
 *   (a) a background job that updates stored importance periodically, or
 *   (b) post-filtering in application code (already done for pinned memories)
 *
 * The confidence > 0 filter excludes superseded memories.
 */
export async function searchMemories(
  query: string,
  topK = 20,
  minImportance = 0.1,
  filters?: LoadFilters,
): Promise<MemorySearchResult[]> {
  const queryEmbedding = await embed(query, 'query');
  // The declaration a caller passes along is not for the log: it names projects.
  const { privates: _declared, ...logged } = filters ?? {};
  log.debug('searching memories', { query: query.slice(0, LOG_CONTENT_LIMIT), topK, minImportance, filters: filters ? logged : filters });
  return searchByEmbedding(queryEmbedding, topK, minImportance, filters);
}

/**
 * Semantic search from a pre-computed embedding.
 *
 * Exists for callers that already hold a vector and must not re-embed the text
 * as a query — the capture pipeline embeds each candidate fact once with the
 * 'document' prefix (it is a fact, not a question) and uses that same vector
 * both to store it and to find the neighbours arbitration compares it against.
 * Re-embedding it as a query would compare a question to documents, which is
 * the right thing for search and the wrong thing for "what do I already know
 * that says this?".
 */
export async function searchByEmbedding(
  queryEmbedding: number[],
  topK = 20,
  minImportance = 0.1,
  filters?: LoadFilters,
): Promise<MemorySearchResult[]> {

  // Private projects: what a session in `visibleTo` may not be shown.
  const { hidden, mustNot: unshown } = visibility(filters);
  if (filtersOnHidden(filters?.tags, hidden)) return [];

  // Build filter conditions — always include importance + confidence baseline,
  // then layer on any caller-provided partition filters to bound the HNSW search space.
  const must: Array<Record<string, unknown>> = [
    // NOTE: filters on stored importance, not decayed. See docstring above.
    { key: 'importance', range: { gte: minImportance } },
    // Exclude superseded memories (confidence set to 0 by storeMemory)
    { key: 'confidence', range: { gt: 0 } },
  ];

  if (filters?.kind) {
    must.push({ key: 'kind', match: { value: filters.kind } });
  }
  if (filters?.tier) {
    must.push({ key: 'tier', match: { value: filters.tier } });
  }
  if (filters?.tags) {
    for (const tag of filters.tags) {
      must.push({ key: 'tags', match: { value: tag } });
    }
  }

  // must_not, so points with no `kind` field still qualify — see SearchFilters.
  const mustNot: Array<Record<string, unknown>> = [];
  if (filters?.excludeKind) {
    mustNot.push({ key: 'kind', match: { value: filters.excludeKind } });
  }
  for (const tag of filters?.excludeTags ?? []) {
    mustNot.push({ key: 'tags', match: { value: tag } });
  }

  // Inside the query rather than after it, so that hidden records do not use up
  // the top-K and leave a session in another project with nothing. That goes for
  // episodes too, which come back from this search like any other record.
  mustNot.push(...unshown);
  if (filters?.omitExternal) mustNot.push(NOT_EXTERNAL);
  if (filters?.domainOf !== undefined) {
    const domain = domainConditions(filters.domainOf, filters.privates);
    must.push(...domain.must);
    mustNot.push(...domain.mustNot);
  }

  const results = await db.query({
    query: queryEmbedding,
    limit: topK,
    filter: mustNot.length ? { must, must_not: mustNot } : { must },
    with_payload: true,
    with_vector: true,
  }, { shared: filters?.includeShared === true });

  // Search quality monitoring: log avg top-5 cosine score for degradation detection.
  // If avg drops below 0.4, it may indicate semantic collapse (vector space crowding).
  if (results.points.length > 0) {
    const top5Scores = results.points.slice(0, 5).map((p) => p.score ?? 0);
    const avgTop5 = top5Scores.reduce((a, b) => a + b, 0) / top5Scores.length;
    if (avgTop5 < 0.4) {
      log.warn('search quality degrading', { avgTop5Score: avgTop5.toFixed(4), hint: 'consider collection maintenance or review memory cap' });
    } else {
      log.debug('search quality', { avgTop5Score: avgTop5.toFixed(4) });
    }
  }

  log.info('search returned', { hits: results.points.length });

  // A released record of a private project is found, and is anonymous.
  const found = results.points.map((point) => ({
    memory: pointToMemory(point as { id: string; payload: Record<string, unknown>; vector: number[] }),
    score: point.score ?? 0,
  }));
  const hits = filters?.visibleTo === undefined
    ? found
    : found.flatMap((hit) => shownTo(filters.visibleTo, [hit.memory], hidden).map((memory) => ({ ...hit, memory })));
  if (filters?.includeShared !== true) return hits;

  // A publisher still has the original of what they published. The team's copy
  // of it, arriving in the same results, would only say the same thing twice.
  const present = new Set(hits.map((hit) => hit.memory.id));
  return hits.filter((hit) => !(hit.memory.publishedFrom && present.has(hit.memory.publishedFrom)));
}

// ─── Touch (access reinforcement) ───────────────────────────────────

/**
 * Record that a memory was accessed — updates lastAccessed, and optionally
 * increments accessCount. This feeds the decay formula:
 *   - lastAccessed resets the decay clock
 *   - accessCount increases the reinforcement term AND drives promotion (>= 5)
 *
 * The two effects are deliberately separable. Being *displayed* at session
 * start is not evidence that a memory earned its keep, but memory_load shows
 * ~30 memories every session, so counting those accesses promoted almost
 * everything to long-tier (72 of 116 facts, measured 2026-09-30) — a feedback
 * loop where injection manufactured the importance that justified injection.
 *
 * So: injection passes `countAccess: false` (decay clock resets, promotion
 * does not advance), while a deliberate read — memory_search, an explicit
 * tool call — passes the default `true`.
 *
 * RACE NOTE: This is a read-then-write (retrieve count, increment, set).
 * If two concurrent calls touch the same memory, one increment is lost.
 * Acceptable because sessions are sequential — only one memory_load runs
 * at a time. If that changes, use Qdrant's point update with a script.
 */
export async function touchMemory(
  id: string,
  opts: { countAccess?: boolean } = {},
): Promise<void> {
  const countAccess = opts.countAccess ?? true;

  // Only the counting path needs the current value; a display touch can skip
  // the read entirely.
  const payload: Record<string, unknown> = { lastAccessed: new Date().toISOString() };

  if (countAccess) {
    const points = await db.retrieve({ ids: [id], with_payload: true });
    if (!points.length) return;
    const p = points[0].payload as Record<string, unknown>;
    payload.accessCount = (p.accessCount as number) + 1;
  }

  await db.setPayload({ points: [id], payload });
}

/**
 * Record that these memories were DISPLAYED: one request that resets the decay
 * clock on all of them, and nothing else.
 *
 * Injection shows thirty-odd memories and used to touch each with its own
 * request, in parallel — thirty connections opened at once in front of every
 * session, most of which then sat idle in the pool until the server closed them
 * (see the dropped-socket retry in db.ts). Being displayed never counts as an
 * access (see touchMemory), so there is nothing per-memory to read first.
 */
export async function touchDisplayed(ids: string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  await db.setPayload({ points: unique, payload: { lastAccessed: new Date().toISOString() } });
}

// ─── Promotion ──────────────────────────────────────────────────────

/**
 * Scan memories and promote any that meet the promotion criteria.
 *
 * @param sessionId - '*' to scan ALL memories (used by auto-consolidation
 *   on memory_load and by explicit memory_consolidate). Pass a specific
 *   sessionId to scope the scan (currently unused — always called with '*').
 *
 * IMPORTANT: Must run BEFORE pruneMemories(). The rescue path in
 * shouldPromote() can save a decaying short-tier memory by promoting it
 * to mid (slower decay). If prune runs first or in parallel, the memory
 * gets deleted before promotion can rescue it.
 *
 * Paginates through all memories in batches of 100 to handle large collections.
 */
export async function promoteMemories(sessionId: string): Promise<number> {
  let promoted = 0;

  const filter = sessionId === '*'
    ? undefined
    : { must: [{ key: 'sessionId', match: { value: sessionId } }] };

  // Paginate through ALL memories — a single scroll(limit:100) would miss
  // memories beyond the first page.
  let offset: string | number | undefined = undefined;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const results = await db.scroll({
      filter,
      with_payload: true,
      with_vector: true,
      limit: 100,
      offset,
    });

    if (!results.points.length) break;

    for (const point of results.points) {
      const mem = pointToMemory(point as { id: string; payload: Record<string, unknown>; vector: number[] });

      // Outside content can earn its way from short to mid by being used. It
      // never earns long: being retrieved often is not the same as being true.
      // A state fact is never promoted by either path: however often it was
      // asked about or however important, it stops being true by itself.
      if (!mem.state && shouldPromote(mem) && !(mem.origin === 'external' && nextTier(mem.tier) === 'long')) {
        const newTier = nextTier(mem.tier);
        await db.setPayload({
          points: [mem.id],
          payload: { tier: newTier },
        });
        // Update Redis cache to reflect new tier + correct TTL
        await recacheMemory(mem.id, { tier: newTier });
        log.info('memory promoted', {
          id: mem.id,
          from: mem.tier,
          to: newTier,
          accessCount: mem.accessCount,
          importance: mem.importance,
          content: mem.content.slice(0, LOG_CONTENT_LIMIT),
        });
        promoted++;
      }
    }

    offset = results.next_page_offset as string | number | undefined;
    if (!offset) break;
  }

  log.info('promotion pass done', { sessionId, promoted });
  return promoted;
}

// ─── Pruning ────────────────────────────────────────────────────────

/**
 * Delete memories whose effective importance has decayed below the threshold.
 *
 * Scans ALL memories in paginated batches, calculates effective importance
 * (with decay + reinforcement), and deletes any below 0.05.
 *
 * Must run AFTER promoteMemories() — promotion can rescue memories that
 * would otherwise be pruned (see shouldPromote rescue path).
 *
 * Logs each pruned memory with full context for debugging.
 */
export async function pruneMemories(): Promise<number> {
  let pruned = 0;
  let threshold = 0.05;

  pruned = await pruneWithThreshold(threshold);

  // Budget enforcement: if still over cap after normal prune, progressively
  // raise the threshold until under budget. This prevents semantic collapse
  // by keeping the HNSW search space bounded.
  let totalActive = await getActiveMemoryCount();

  if (totalActive >= MEMORY_CAP_WARNING_THRESHOLD) {
    log.warn('approaching memory cap', { active: totalActive, cap: MAX_ACTIVE_MEMORIES, warningThreshold: MEMORY_CAP_WARNING_THRESHOLD });
  }

  while (totalActive > MAX_ACTIVE_MEMORIES && threshold < 0.5) {
    threshold += 0.05;
    log.warn('over memory cap, raising prune threshold', { active: totalActive, cap: MAX_ACTIVE_MEMORIES, newThreshold: threshold });
    const extra = await pruneWithThreshold(threshold);
    pruned += extra;
    totalActive = await getActiveMemoryCount();
  }

  log.info('prune pass done', { pruned, finalThreshold: threshold, activeMemories: totalActive });
  return pruned;
}

/**
 * Run a single prune pass at the given importance threshold.
 * Extracted to support progressive threshold raising for budget enforcement.
 */
async function pruneWithThreshold(threshold: number): Promise<number> {
  let pruned = 0;
  let offset: string | number | undefined = undefined;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const results = await db.scroll({
      with_payload: true,
      with_vector: true,
      limit: 100,
      offset,
    });

    if (!results.points.length) break;

    const toDelete: string[] = [];
    for (const point of results.points) {
      const mem = pointToMemory(point as { id: string; payload: Record<string, unknown>; vector: number[] });

      // Patterns are exempt. They are authored by the operator as data, they
      // are never "accessed" in the decay formula's sense (the hook reads a
      // snapshot, not the point), and a pruned tripwire disappears silently —
      // nothing would ever say it had stopped working. Budget enforcement
      // raising the threshold must not reach them either.
      if (isPatternTagged(mem.tags)) continue;

      if (shouldPrune(mem, threshold)) {
        log.info('memory pruned', {
          id: mem.id,
          tier: mem.tier,
          importance: mem.importance,
          calculatedImportance: calculateImportance(mem),
          threshold,
          daysSinceAccess: ((Date.now() - new Date(mem.lastAccessed).getTime()) / 86400000).toFixed(1),
          content: mem.content.slice(0, LOG_CONTENT_LIMIT),
        });
        toDelete.push(mem.id);
      }
    }

    if (toDelete.length) {
      await db.delete({ points: toDelete });
      pruned += toDelete.length;
    }

    offset = results.next_page_offset as string | number | undefined;
    if (!offset) break;
  }

  return pruned;
}

/**
 * Count total active (non-superseded) memories in the collection.
 * Used by budget enforcement to determine if we're over the memory cap.
 */
export async function getActiveMemoryCount(): Promise<number> {
  const result = await db.count({
    filter: { must: [{ key: 'confidence', range: { gt: 0 } }] },
    exact: true,
  });
  return result.count;
}

/**
 * How many external records a session could be shown, which one that leaves
 * them out is told. The visibility rule is the one every other load applies:
 * a private project's record is not counted from outside it. The team space is
 * counted as its own owner, as searchByTimeRange reads it (`db.count` sees one
 * owner), without the copies of what the caller published themselves: a search
 * drops those beside the original, so they would be counted twice.
 */
export async function countExternalShown(opts: ShownTo = {}): Promise<number> {
  const { mustNot } = visibility(opts);
  const owner = currentOwner();
  const count = (extraNot: Array<Record<string, unknown>>) => db.count({
    filter: {
      must: [{ key: 'confidence', range: { gt: 0 } }, { key: 'origin', match: { value: 'external' } }],
      must_not: [...PATTERN_TAGS.map((tag) => ({ key: 'tags', match: { value: tag } })), ...mustNot, ...extraNot],
    },
    exact: true,
  });
  let total = (await count([])).count;
  if (owner !== TEAM_OWNER) {
    total += (await runAsOwner(TEAM_OWNER, () => count([{ key: 'publishedBy', match: { value: owner } }]))).count;
  }
  return total;
}

// ─── Bulk Read ──────────────────────────────────────────────────────

/**
 * Fetch all memories, optionally filtered by tier.
 * Used by getPinnedMemories() in inject.ts to load long-tier core memories.
 *
 * Every page: one scroll of 200 was the whole store once, and later an
 * arbitrary 200 of it — and everything built on "all memories" (core memories,
 * fading topics, reflection) was computed over a sample without saying so.
 *
 * @param opts.withVector - Pass false when the embeddings are not needed (they
 *   are most of the bytes). The memories then carry an empty `embedding`.
 * @param opts.visibleTo - Load for a session: what it may not be shown is left
 *   out, and the rest is as it is to see it (shownTo()).
 */
export async function getAllMemories(
  tier?: MemoryTier,
  opts: { withVector?: boolean } & ShownTo = {},
): Promise<Memory[]> {
  const { hidden } = visibility(opts);
  const filter = tier || opts.omitExternal
    ? {
      ...(tier ? { must: [{ key: 'tier', match: { value: tier } }] } : {}),
      ...(opts.omitExternal ? { must_not: [NOT_EXTERNAL] } : {}),
    }
    : undefined;
  const withVector = opts.withVector ?? true;

  // A page of 250: on a store of 527 records, without vectors, the whole read
  // took 75 ms — less than the single page of 200 with vectors it replaces.
  const points = await db.scrollAll({
    filter,
    with_payload: true,
    with_vector: withVector,
    limit: 250,
  });

  const memories = points.map((point) => {
    const memory = pointToMemory(point as { id: string; payload: Record<string, unknown>; vector: number[] });
    return withVector ? memory : { ...memory, embedding: [] };
  });
  return opts.visibleTo === undefined ? memories : shownTo(opts.visibleTo, memories, hidden);
}

/**
 * Fetch memories that have a specific tag.
 * Used by inject.ts to fetch goal:active memories for the Active Goals section.
 *
 * Qdrant indexes tags as keyword, so exact-match filtering is fast.
 * Every page: a tag has no natural ceiling, and a goal past the fiftieth would
 * otherwise have vanished from Active Goals without a word.
 *
 * @param opts.visibleTo - Load for a session, as for getAllMemories(). The tag
 *   of a private project it is not in matches nothing.
 */
export async function getMemoriesByTag(tag: string, opts: ShownTo = {}): Promise<Memory[]> {
  const { hidden } = visibility(opts);
  if (filtersOnHidden([tag], hidden)) return [];

  const points = await db.scrollAll({
    filter: {
      must: [
        { key: 'tags', match: { value: tag } },
        { key: 'confidence', range: { gt: 0 } },
      ],
      ...(opts.omitExternal ? { must_not: [NOT_EXTERNAL] } : {}),
    },
    with_payload: true,
    with_vector: true,
    limit: 100,
  });

  const memories = points.map((point) =>
    pointToMemory(point as { id: string; payload: Record<string, unknown>; vector: number[] }),
  );
  return opts.visibleTo === undefined ? memories : shownTo(opts.visibleTo, memories, hidden);
}
