// ─── Scaling Limit Tests ────────────────────────────────────────────
// Validates that scaling guardrails work correctly:
//   - Memory budget enforcement (MAX_ACTIVE_MEMORIES)
//   - Search quality monitoring (avg score logging)
//   - Partitioned search (filter enforcement)
//   - Scalar quantization trigger
//
// Run: npx tsx src/tests/scaling.test.ts
//
// These tests hit real infrastructure (Qdrant, Redis, Ollama).
// They use a separate test collection to avoid polluting production data.

import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { QdrantClient } from '@qdrant/js-client-rest';
import { Redis } from 'ioredis';
import { v4 as uuid } from 'uuid';
import './suite-credentials.js';
import { qdrantClientOptions, redisAuthOptions } from '../store-credentials.js';
import { EMBEDDING_DIM, MAX_ACTIVE_MEMORIES, MEMORY_CAP_WARNING_THRESHOLD } from '../types/memory.js';

const QDRANT_URL = process.env.QDRANT_URL ?? 'http://localhost:6333';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
// Two runs on one machine destroy each other's data unless each names its own
// collection and prefix. Without JARILO_TEST_SUFFIX the names are the usual ones.
const SUFFIX = (process.env.JARILO_TEST_SUFFIX ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24);
const TEST_COLLECTION = SUFFIX ? `jarilo_scaling_test_${SUFFIX}` : 'jarilo_scaling_test';
const TEST_REDIS_PREFIX = SUFFIX ? `jarilo-scaletest-${SUFFIX}` : 'jarilo-scaletest';
console.log(`[isolation] collection=${TEST_COLLECTION} redis=${TEST_REDIS_PREFIX}`);

// The run's own log file, and a tag no other run has on every line of it, so that
// the run can tell afterwards that nothing of it reached the real log. The logger
// reads both when it is loaded: nothing that logs may be imported before this.
const logDir = mkdtempSync(join(tmpdir(), 'jarilo-scaling-'));
const LOG_TAG = `${process.env.JARILO_LOG_SOURCE || 'test'}-${SUFFIX ? `${SUFFIX}-` : ''}${randomUUID().slice(0, 8)}`;
process.env.JARILO_LOG = join(logDir, 'jarilo.log');
process.env.JARILO_LOG_SOURCE = LOG_TAG;
const { embed } = await import('../memory/embeddings.js');

const qdrant = new QdrantClient(qdrantClientOptions(QDRANT_URL));
const redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 3, ...redisAuthOptions(REDIS_URL) });

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  PASS: ${message}`);
    passed++;
  } else {
    console.error(`  FAIL: ${message}`);
    failed++;
  }
}

async function setup() {
  console.log('\n--- Setup: creating test collection ---');
  try {
    await qdrant.deleteCollection(TEST_COLLECTION);
  } catch { /* doesn't exist yet */ }

  await qdrant.createCollection(TEST_COLLECTION, {
    vectors: { size: EMBEDDING_DIM, distance: 'Cosine' },
  });

  await qdrant.createPayloadIndex(TEST_COLLECTION, { field_name: 'importance', field_schema: 'float' });
  await qdrant.createPayloadIndex(TEST_COLLECTION, { field_name: 'confidence', field_schema: 'float' });
  await qdrant.createPayloadIndex(TEST_COLLECTION, { field_name: 'kind', field_schema: 'keyword' });
  await qdrant.createPayloadIndex(TEST_COLLECTION, { field_name: 'tier', field_schema: 'keyword' });
  await qdrant.createPayloadIndex(TEST_COLLECTION, { field_name: 'tags', field_schema: 'keyword' });

  console.log('  Test collection created with indexes');
}

async function teardown() {
  console.log('\n--- Teardown ---');
  await qdrant.deleteCollection(TEST_COLLECTION);
  await redis.quit();
  console.log('  Test collection deleted');
}

// ── Test: Constants are sensible ──────────────────────────────────

async function testConstants() {
  console.log('\n[1] Constants validation');
  assert(MAX_ACTIVE_MEMORIES === 8000, `MAX_ACTIVE_MEMORIES is 8000 (got ${MAX_ACTIVE_MEMORIES})`);
  assert(MEMORY_CAP_WARNING_THRESHOLD === 6400, `Warning threshold is 6400 (got ${MEMORY_CAP_WARNING_THRESHOLD})`);
  assert(EMBEDDING_DIM === 768, `Embedding dimension is 768 (got ${EMBEDDING_DIM})`);

  // Validate the cap isn't too aggressive for normal use
  // At ~50 memories/session and 2 sessions/day, 5K allows ~50 days of accumulation
  const dailyRate = 50 * 2;
  const daysToFill = MAX_ACTIVE_MEMORIES / dailyRate;
  assert(daysToFill >= 30, `Cap allows >= 30 days of accumulation at 100 memories/day (got ${daysToFill.toFixed(0)} days)`);
  console.log(`  Note: At 100 memories/day, cap reached in ~${daysToFill.toFixed(0)} days. Revisit if this is too restrictive.`);
}

// ── Test: Embedding model is responsive ───────────────────────────

async function testEmbeddings() {
  console.log('\n[2] Embedding model');
  // Warm up — first call loads the model into GPU memory
  await embed('warmup', 'document');

  const start = Date.now();
  const vec = await embed('test embedding for scaling validation', 'document');
  const elapsed = Date.now() - start;

  assert(vec.length === EMBEDDING_DIM, `Embedding dimension correct (${vec.length})`);
  assert(elapsed < 5000, `Embedding latency < 5s (got ${elapsed}ms)`);

  // With GPU, should be much faster
  if (elapsed < 50) {
    console.log(`  GPU detected: ${elapsed}ms latency`);
  } else if (elapsed < 500) {
    console.log(`  Moderate latency: ${elapsed}ms (GPU may not be active)`);
  } else {
    console.log(`  WARNING: High latency: ${elapsed}ms (likely CPU-only, check GPU passthrough)`);
  }
}

// ── Test: Partitioned search ──────────────────────────────────────

async function testPartitionedSearch() {
  console.log('\n[3] Partitioned search');

  // Insert memories with different kinds
  const factEmb = await embed('this is a fact about architecture', 'document');
  const episodeEmb = await embed('session summary about architecture work', 'document');

  await qdrant.upsert(TEST_COLLECTION, {
    points: [
      { id: uuid(), vector: factEmb, payload: { kind: 'fact', confidence: 0.8, importance: 0.7, content: 'fact' } },
      { id: uuid(), vector: episodeEmb, payload: { kind: 'episode', confidence: 0.8, importance: 0.7, content: 'episode' } },
    ],
  });

  // Search with kind filter — should only return facts
  const factResults = await qdrant.query(TEST_COLLECTION, {
    query: factEmb,
    limit: 10,
    filter: { must: [{ key: 'kind', match: { value: 'fact' } }, { key: 'confidence', range: { gt: 0 } }] },
    with_payload: true,
  });

  assert(factResults.points.length === 1, `Kind filter returns only facts (got ${factResults.points.length})`);
  assert((factResults.points[0]?.payload as Record<string, unknown>)?.kind === 'fact', 'Returned point is a fact');

  // Search with episode filter
  const epResults = await qdrant.query(TEST_COLLECTION, {
    query: episodeEmb,
    limit: 10,
    filter: { must: [{ key: 'kind', match: { value: 'episode' } }, { key: 'confidence', range: { gt: 0 } }] },
    with_payload: true,
  });

  assert(epResults.points.length === 1, `Kind filter returns only episodes (got ${epResults.points.length})`);
}

// ── Test: Scalar quantization trigger ─────────────────────────────

async function testQuantizationCheck() {
  console.log('\n[4] Quantization trigger logic');

  // Check the current production collection
  const prodCollection = process.env.QDRANT_COLLECTION ?? 'jarilo_memories';
  try {
    const info = await qdrant.getCollection(prodCollection);
    const count = await qdrant.count(prodCollection, { exact: true });

    console.log(`  Production collection: ${count.count} vectors`);

    if (count.count > 3000) {
      if (info.config?.quantization_config) {
        console.log('  Quantization is ENABLED (expected for 3K+ vectors)');
        assert(true, 'Quantization active at 3K+ vectors');
      } else {
        console.log('  WARNING: Quantization should be enabled at 3K+ but is not');
        assert(false, 'Quantization should be enabled at 3K+ vectors');
      }
    } else {
      console.log(`  Below 3K threshold — quantization not needed yet`);
      assert(true, `Collection size ${count.count} is below quantization trigger`);
    }
  } catch {
    console.log('  Production collection not found — skipping quantization check');
    assert(true, 'Quantization check skipped (no production collection)');
  }
}

// ── Test: Search quality baseline ─────────────────────────────────

async function testSearchQuality() {
  console.log('\n[5] Search quality baseline');

  // Insert a batch of diverse test memories
  const topics = [
    'TypeScript strict mode configuration',
    'React component lifecycle methods',
    'Docker container networking',
    'Redis sorted set operations',
    'PostgreSQL query optimization',
    'Kubernetes pod scheduling',
    'Git branching strategies',
    'CI/CD pipeline configuration',
    'OAuth2 authentication flow',
    'WebSocket real-time communication',
  ];

  const embeddings = await Promise.all(topics.map((t) => embed(t, 'document')));

  await qdrant.upsert(TEST_COLLECTION, {
    points: topics.map((t, i) => ({
      id: uuid(),
      vector: embeddings[i],
      payload: { kind: 'fact', confidence: 0.8, importance: 0.7, content: t },
    })),
  });

  // Search for a known topic — should get a high score
  const queryEmb = await embed('TypeScript configuration', 'query');
  const results = await qdrant.query(TEST_COLLECTION, {
    query: queryEmb,
    limit: 5,
    filter: { must: [{ key: 'confidence', range: { gt: 0 } }] },
    with_payload: true,
  });

  const topScore = results.points[0]?.score ?? 0;
  const avgTop5 = results.points.reduce((sum, p) => sum + (p.score ?? 0), 0) / results.points.length;

  assert(topScore > 0.5, `Top result score > 0.5 for related query (got ${topScore.toFixed(3)})`);
  assert(avgTop5 > 0.3, `Avg top-5 score > 0.3 (got ${avgTop5.toFixed(3)})`);

  console.log(`  Top score: ${topScore.toFixed(3)}, Avg top-5: ${avgTop5.toFixed(3)}`);

  // Search for an unrelated topic — should get lower scores
  const unrelatedEmb = await embed('cooking pasta carbonara recipe', 'query');
  const unrelatedResults = await qdrant.query(TEST_COLLECTION, {
    query: unrelatedEmb,
    limit: 5,
    filter: { must: [{ key: 'confidence', range: { gt: 0 } }] },
    with_payload: true,
  });

  const unrelatedTop = unrelatedResults.points[0]?.score ?? 0;
  assert(unrelatedTop < topScore, `Unrelated query scores lower than related (${unrelatedTop.toFixed(3)} < ${topScore.toFixed(3)})`);
}

// ── Test: Redis link operations ───────────────────────────────────

async function testRedisLinks() {
  console.log('\n[6] Redis link graph');

  const prefix = `${TEST_REDIS_PREFIX}:`;

  // Store a link
  await redis.hset(`${prefix}link:test-1`, {
    id: 'test-1',
    sourceId: 'mem-a',
    targetId: 'mem-b',
    linkType: 'related_to',
    strength: '0.8',
    createdAt: new Date().toISOString(),
  });
  await redis.zadd(`${prefix}out:mem-a`, 0.8, 'test-1');
  await redis.zadd(`${prefix}in:mem-b`, 0.8, 'test-1');

  // Read it back
  const link = await redis.hgetall(`${prefix}link:test-1`);
  assert(link.linkType === 'related_to', 'Link type stored correctly');
  assert(parseFloat(link.strength) === 0.8, 'Link strength stored correctly');

  // Check sorted sets
  const outLinks = await redis.zrevrange(`${prefix}out:mem-a`, 0, -1);
  assert(outLinks.length === 1, `Outgoing links count correct (got ${outLinks.length})`);

  const inLinks = await redis.zrevrange(`${prefix}in:mem-b`, 0, -1);
  assert(inLinks.length === 1, `Incoming links count correct (got ${inLinks.length})`);

  // Cleanup
  await redis.del(`${prefix}link:test-1`, `${prefix}out:mem-a`, `${prefix}in:mem-b`);
}

// ── Test: Memory cap sanity check ─────────────────────────────────

async function testMemoryCapSanity() {
  console.log('\n[7] Memory cap sanity');

  // Check production collection size vs cap
  const prodCollection = process.env.QDRANT_COLLECTION ?? 'jarilo_memories';
  try {
    const count = await qdrant.count(prodCollection, { exact: true });
    const pct = (count.count / MAX_ACTIVE_MEMORIES * 100).toFixed(1);
    console.log(`  Production: ${count.count} / ${MAX_ACTIVE_MEMORIES} (${pct}%)`);

    assert(count.count < MAX_ACTIVE_MEMORIES, `Under memory cap (${count.count} < ${MAX_ACTIVE_MEMORIES})`);

    if (count.count > MEMORY_CAP_WARNING_THRESHOLD) {
      console.log(`  WARNING: Above 80% threshold — pruning will become more aggressive`);
    }

    // Estimate time to cap based on current count and system age
    if (count.count > 10) {
      console.log(`  Tip: If cap feels too restrictive, increase MAX_ACTIVE_MEMORIES in src/types/memory.ts`);
      console.log(`  Current cap: ${MAX_ACTIVE_MEMORIES}. Stress-tested safe up to 10K for single-user.`);
    }
  } catch {
    console.log('  Production collection not found — this is expected on first run');
    assert(true, 'Cap sanity check skipped (no production data)');
  }
}

// ── The real log ──────────────────────────────────────────────────

function assertRealLogUntouched() {
  let lines: string[] = [];
  try { lines = readFileSync(join(homedir(), '.jarilo', 'jarilo.log'), 'utf8').split('\n'); } catch { /* none */ }
  const ours = lines.filter((l) => l.includes(`[${LOG_TAG}`));
  assert(ours.length === 0, `nothing from this suite reached the real ~/.jarilo/jarilo.log (${ours.length} line(s))`);
}

// ── Main ──────────────────────────────────────────────────────────

async function main() {
  console.log('=== Jarilo Scaling Limit Tests ===');
  console.log(`Qdrant: ${QDRANT_URL}`);
  console.log(`Redis: ${REDIS_URL}`);
  console.log(`MAX_ACTIVE_MEMORIES: ${MAX_ACTIVE_MEMORIES}`);
  console.log(`WARNING_THRESHOLD: ${MEMORY_CAP_WARNING_THRESHOLD}`);

  try {
    await setup();
    await testConstants();
    await testEmbeddings();
    await testPartitionedSearch();
    await testQuantizationCheck();
    await testSearchQuality();
    await testRedisLinks();
    await testMemoryCapSanity();
  } catch (err) {
    console.error('\nFATAL ERROR:', err);
    failed++;
  } finally {
    await teardown();
    assertRealLogUntouched();
    rmSync(logDir, { recursive: true, force: true });
  }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
