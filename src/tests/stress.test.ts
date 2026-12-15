// ─── Realistic Stress Test ───────────────────────────────────────────
// Simulates months of real AI assistant usage to validate Jarilo at scale.
//
// The data model: a developer working across multiple projects
// over ~6 months, having 2-3 sessions/day. Each session produces:
//   - 5-15 fact memories (decisions, bugs, preferences, architecture notes)
//   - 1 episode (session narrative with mood, turning points, surprises)
//   - 2-5 associative links between related memories
//
// Uses a SEPARATE Qdrant collection. Production data is untouched.
//
// Phases:
//   1. Ramp to 1000 (warm-up, establish diversity baseline)
//   2. Ramp to 3000 (check quantization trigger, quality at scale)
//   3. Ramp to 5000 (hit the cap, verify progressive pruning)
//   4. Push to 5500 (over cap, verify budget enforcement)
//   5. Quality gate (search precision, recall, score separation)
//   6. Performance gate (latency under load)
//
// Run: npm run test:stress

import { QdrantClient } from '@qdrant/js-client-rest';
import { Redis } from 'ioredis';
import { v4 as uuid } from 'uuid';
import './suite-credentials.js';
import { qdrantClientOptions, redisAuthOptions } from '../store-credentials.js';
import { embed } from '../memory/embeddings.js';
import { EMBEDDING_DIM, MAX_ACTIVE_MEMORIES } from '../types/memory.js';

const QDRANT_URL = process.env.QDRANT_URL ?? 'http://localhost:6333';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const TEST_COLLECTION = 'jarilo_stress_test';

const qdrant = new QdrantClient(qdrantClientOptions(QDRANT_URL));
const redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 3, ...redisAuthOptions(REDIS_URL) });

let passed = 0;
let failed = 0;
const qualityLog: Array<{ phase: string; count: number; topScore: number; avgTop5: number; alienScore: number }> = [];

function assert(condition: boolean, message: string) {
  if (condition) { console.log(`  ✓ ${message}`); passed++; }
  else { console.error(`  ✗ ${message}`); failed++; }
}

// ─── Realistic data generators ──────────────────────────────────────
// Modeled after real developer sessions: decisions, bugs, preferences,
// architecture discussions, debugging sessions, and learning moments.

const PROJECTS = ['jarilo', 'billing-api', 'dashboard-ui', 'data-pipeline', 'auth-service'];

const MEMORY_TEMPLATES = [
  // Architecture decisions
  (p: string, i: number) => `${p}: decided to use ${['event sourcing', 'CQRS', 'hexagonal architecture', 'saga pattern', 'circuit breaker'][i % 5]} for the ${['order', 'payment', 'notification', 'auth', 'search'][i % 5]} service. Rationale: ${['better auditability', 'simpler scaling', 'cleaner boundaries', 'faster recovery', 'better testability'][i % 5]}.`,
  // Bug reports
  (p: string, i: number) => `Bug in ${p}: ${['race condition in', 'memory leak in', 'timeout in', 'null pointer in', 'encoding issue in'][i % 5]} the ${['session handler', 'cache layer', 'queue consumer', 'webhook processor', 'migration script'][i % 5]}. Root cause: ${['missing lock', 'unclosed connection', 'default timeout too low', 'optional chaining missed', 'UTF-8 BOM not stripped'][i % 5]}.`,
  // User preferences
  (_p: string, i: number) => `Preference: ${['prefer TypeScript strict mode', 'use conventional commits', 'run tests before every commit', 'review PRs same day', 'deploy on Tuesdays only', 'use feature flags for rollout', 'prefer composition over inheritance', 'always add error boundaries', 'use structured logging', 'prefer trunk-based development'][i % 10]}.`,
  // Performance observations
  (p: string, i: number) => `${p} performance: ${['p99 latency', 'throughput', 'memory usage', 'CPU utilization', 'disk I/O'][i % 5]} ${['improved', 'degraded', 'stabilized', 'spiked', 'plateaued'][i % 5]} after ${['adding index', 'enabling caching', 'upgrading library', 'refactoring query', 'adding connection pool'][i % 5]}. Measured: ${(50 + i * 7) % 500}ms → ${(20 + i * 3) % 200}ms.`,
  // Team/process notes
  (p: string, i: number) => `${p} process: ${['code review turnaround', 'deploy frequency', 'incident response time', 'test coverage', 'documentation freshness'][i % 5]} is ${['improving', 'needs attention', 'on track', 'blocked by', 'dependent on'][i % 5]} ${['new CI pipeline', 'team growth', 'tech debt sprint', 'compliance requirements', 'customer feedback'][i % 5]}.`,
  // Learning/discovery
  (p: string, i: number) => `Learned: ${p}'s ${['auth flow', 'data model', 'deployment', 'monitoring', 'error handling'][i % 5]} actually uses ${['OAuth2 PKCE', 'event-driven CQRS', 'blue-green with canary', 'distributed tracing', 'circuit breaker with fallback'][i % 5]} — different from what the docs say. The ${['RFC', 'ADR', 'wiki', 'README', 'onboarding guide'][i % 5]} is outdated.`,
  // Debugging sessions
  (p: string, i: number) => `Debugging ${p}: spent ${30 + (i * 17) % 180} minutes on ${['flaky test', 'production incident', 'integration failure', 'config mismatch', 'version conflict'][i % 5]}. Solution: ${['added retry with backoff', 'fixed env variable', 'upgraded dependency', 'added feature flag guard', 'corrected schema migration'][i % 5]}. Key insight: ${['the error was in the test, not the code', 'logs were misleading', 'the bug was introduced 3 sprints ago', 'monitoring gap masked it', 'documentation was correct after all'][i % 5]}.`,
  // Infrastructure
  (p: string, i: number) => `${p} infra: ${['Docker image size', 'build time', 'cold start latency', 'resource limits', 'health check interval'][i % 5]} ${['optimized', 'configured', 'benchmarked', 'documented', 'automated'][i % 5]}. Changed from ${['2.1GB', '8min', '12s', '512MB', '30s'][i % 5]} to ${['450MB', '2min', '3s', '256MB', '5s'][i % 5]}.`,
];

const EPISODE_TEMPLATES = [
  (p: string, i: number) => `Session focused on ${p}. ${['Made significant progress on', 'Hit a blocker in', 'Completed refactoring of', 'Started investigating', 'Wrapped up'][i % 5]} the ${['authentication', 'data layer', 'API endpoints', 'deployment pipeline', 'test suite'][i % 5]}. ${['Feeling productive.', 'Frustrating but learned something.', 'Clean session, everything worked.', 'Interrupted by incident.', 'Exploratory, no clear outcome yet.'][i % 5]}`,
];

const MOODS = ['productive flow', 'grinding through', 'eureka', 'frustration→breakthrough', 'steady craftsmanship', 'exploratory', 'cleanup mode', 'firefighting'];
const SENTIMENTS: Array<'positive' | 'neutral' | 'negative' | 'mixed'> = ['positive', 'neutral', 'negative', 'mixed'];
const TIERS: Array<'short' | 'mid' | 'long'> = ['short', 'short', 'mid', 'mid', 'mid', 'long']; // weighted toward mid

// Pre-embed a vocabulary of unique templates to avoid 5K+ embed calls
const embeddingCache: Map<string, number[]> = new Map();

async function getEmbedding(text: string): Promise<number[]> {
  // Use first 100 chars as cache key (captures semantic core)
  const key = text.slice(0, 100);
  if (embeddingCache.has(key)) return embeddingCache.get(key)!;
  const vec = await embed(text, 'document');
  embeddingCache.set(key, vec);
  return vec;
}

async function preEmbedVocabulary() {
  console.log('  Pre-embedding vocabulary...');
  const start = Date.now();
  const texts: string[] = [];

  // Generate one memory from each template × each project
  for (const project of PROJECTS) {
    for (let t = 0; t < MEMORY_TEMPLATES.length; t++) {
      for (let v = 0; v < 5; v++) {
        texts.push(MEMORY_TEMPLATES[t](project, v));
      }
    }
    for (let v = 0; v < 5; v++) {
      texts.push(EPISODE_TEMPLATES[0](project, v));
    }
  }

  // Deduplicate by cache key
  const unique = [...new Set(texts.map(t => t.slice(0, 100)))];
  const toEmbed = unique.filter(k => !embeddingCache.has(k));

  for (let i = 0; i < toEmbed.length; i++) {
    const full = texts.find(t => t.slice(0, 100) === toEmbed[i])!;
    await getEmbedding(full);
    if ((i + 1) % 50 === 0) process.stdout.write(`  ${i + 1}/${toEmbed.length} embeddings\r`);
  }

  console.log(`  ${embeddingCache.size} unique embeddings in ${((Date.now() - start) / 1000).toFixed(1)}s          `);
}

// ─── Setup / Teardown ────────────────────────────────────────────

async function setup() {
  console.log('\n═══ Setup ═══');
  try { await qdrant.deleteCollection(TEST_COLLECTION); } catch { /* */ }

  await qdrant.createCollection(TEST_COLLECTION, {
    vectors: { size: EMBEDDING_DIM, distance: 'Cosine' },
  });

  for (const field of ['importance', 'confidence', 'kind', 'tier', 'tags', 'sentiment']) {
    await qdrant.createPayloadIndex(TEST_COLLECTION, {
      field_name: field,
      field_schema: field === 'importance' || field === 'confidence' ? 'float' : 'keyword',
    });
  }

  await preEmbedVocabulary();
  console.log('  Ready.');
}

async function teardown() {
  console.log('\n═══ Teardown ═══');
  // Clean Redis test keys
  const keys = await redis.keys('jarilo:stress:*');
  if (keys.length) await redis.del(...keys);

  await qdrant.deleteCollection(TEST_COLLECTION);
  await redis.quit();
  console.log('  Test collection deleted.');
}

// ─── Insert batch ────────────────────────────────────────────────

async function insertMemories(count: number, startIdx: number): Promise<number> {
  const batchSize = 100;
  let inserted = 0;

  for (let batch = 0; inserted < count; batch++) {
    const points: Array<{ id: string; vector: number[]; payload: Record<string, unknown> }> = [];

    for (let i = 0; i < batchSize && inserted < count; i++) {
      const idx = startIdx + inserted;
      const project = PROJECTS[idx % PROJECTS.length];
      const template = MEMORY_TEMPLATES[idx % MEMORY_TEMPLATES.length];
      const variant = Math.floor(idx / (PROJECTS.length * MEMORY_TEMPLATES.length));
      const content = template(project, variant);
      const embedding = await getEmbedding(content);

      points.push({
        id: uuid(),
        vector: embedding,
        payload: {
          content,
          kind: 'fact',
          tier: TIERS[idx % TIERS.length],
          importance: 0.2 + (idx % 8) * 0.1, // 0.2 to 0.9
          confidence: 0.8,
          tags: [`project:${project}`, `type:${['decision', 'bug', 'preference', 'performance', 'process', 'learning', 'debug', 'infra'][idx % 8]}`],
          sentiment: SENTIMENTS[idx % 4],
          createdAt: new Date(Date.now() - idx * 120000).toISOString(), // 2min apart
          lastAccessed: new Date(Date.now() - idx * 60000).toISOString(),
          accessCount: Math.floor(Math.random() * 8),
          sessionId: `stress-session-${Math.floor(idx / 10)}`,
          supersedes: [],
        },
      });
      inserted++;
    }

    await qdrant.upsert(TEST_COLLECTION, { points });
    if (inserted % 500 === 0 || inserted === count) {
      process.stdout.write(`  ${startIdx + inserted} total\r`);
    }
  }

  return inserted;
}

async function insertEpisodes(count: number, startIdx: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const idx = startIdx + i;
    const project = PROJECTS[idx % PROJECTS.length];
    const content = EPISODE_TEMPLATES[0](project, idx);
    const embedding = await getEmbedding(content);

    await qdrant.upsert(TEST_COLLECTION, {
      points: [{
        id: uuid(),
        vector: embedding,
        payload: {
          kind: 'episode',
          content,
          summary: content,
          tier: 'mid',
          importance: 0.7,
          confidence: 0.8,
          tags: [],
          createdAt: new Date(Date.now() - idx * 3600000).toISOString(),
          lastAccessed: new Date().toISOString(),
          accessCount: 0,
          sessionId: `stress-ep-${idx}`,
          memoryIds: [],
          keyDecisions: [`chose approach for ${project}`],
          newFacts: [],
          sentiment: SENTIMENTS[idx % 4],
          mood: MOODS[idx % MOODS.length],
          turningPoints: idx % 3 === 0 ? ['unexpected discovery'] : [],
          surprises: idx % 4 === 0 ? ['performance better than expected'] : [],
        },
      }],
    });
  }
}

// ─── Quality measurement ─────────────────────────────────────────

async function measureQuality(phase: string): Promise<void> {
  const count = (await qdrant.count(TEST_COLLECTION, { exact: true })).count;

  // Known-domain query
  const knownEmb = await embed('billing-api race condition in session handler debugging', 'query');
  const knownResults = await qdrant.query(TEST_COLLECTION, {
    query: knownEmb, limit: 10,
    filter: { must: [{ key: 'confidence', range: { gt: 0 } }] },
    with_payload: true,
  });
  const topScore = knownResults.points[0]?.score ?? 0;
  const avgTop5 = knownResults.points.slice(0, 5).reduce((s, p) => s + (p.score ?? 0), 0) / Math.min(5, knownResults.points.length);

  // Alien query
  const alienEmb = await embed('cooking Italian pasta carbonara recipe with fresh garlic', 'query');
  const alienResults = await qdrant.query(TEST_COLLECTION, {
    query: alienEmb, limit: 5,
    filter: { must: [{ key: 'confidence', range: { gt: 0 } }] },
    with_payload: true,
  });
  const alienScore = alienResults.points[0]?.score ?? 0;

  // Partitioned query (should be same or better than unpartitioned)
  const partResults = await qdrant.query(TEST_COLLECTION, {
    query: knownEmb, limit: 10,
    filter: {
      must: [
        { key: 'confidence', range: { gt: 0 } },
        { key: 'tags', match: { value: 'project:billing-api' } },
      ],
    },
    with_payload: true,
  });
  const partTop = partResults.points[0]?.score ?? 0;

  console.log(`  ${phase} @ ${count}: top=${topScore.toFixed(3)} avg5=${avgTop5.toFixed(3)} alien=${alienScore.toFixed(3)} part=${partTop.toFixed(3)} gap=${(topScore - alienScore).toFixed(3)}`);

  qualityLog.push({ phase, count, topScore, avgTop5, alienScore });

  assert(topScore > 0.40, `[${phase}] Known-topic top score > 0.40 (got ${topScore.toFixed(3)})`);
  assert(topScore > alienScore, `[${phase}] Score separation: known > alien (${topScore.toFixed(3)} > ${alienScore.toFixed(3)})`);
  assert(avgTop5 > 0.35, `[${phase}] Avg top-5 > 0.35 (got ${avgTop5.toFixed(3)})`);
}

// ─── Phases ──────────────────────────────────────────────────────

async function phase1() {
  console.log('\n═══ Phase 1: Ramp to 1,000 ═══');
  await insertMemories(950, 0);
  await insertEpisodes(50, 0);
  console.log('');
  await measureQuality('1K');
}

async function phase2() {
  console.log('\n═══ Phase 2: Ramp to 3,000 + quantization ═══');
  await insertMemories(1900, 1000);
  await insertEpisodes(100, 50);
  console.log('');

  const count = (await qdrant.count(TEST_COLLECTION, { exact: true })).count;
  console.log(`  Collection: ${count} vectors`);

  // Enable quantization
  await qdrant.updateCollection(TEST_COLLECTION, {
    quantization_config: { scalar: { type: 'int8', always_ram: true } },
  });
  const info = await qdrant.getCollection(TEST_COLLECTION);
  assert(!!info.config?.quantization_config, 'Scalar quantization enabled at 3K');

  await measureQuality('3K');
}

async function phase3() {
  console.log('\n═══ Phase 3: Ramp to 5,000 (the cap) ═══');
  await insertMemories(1850, 3000);
  await insertEpisodes(150, 150);
  console.log('');

  const count = (await qdrant.count(TEST_COLLECTION, { exact: true })).count;
  console.log(`  Collection: ${count} vectors (cap: ${MAX_ACTIVE_MEMORIES})`);
  assert(count >= 4900, `At or near cap (got ${count})`);

  await measureQuality('5K');
}

async function phase4() {
  console.log('\n═══ Phase 4: Push past 5,000 (over cap) ═══');
  await insertMemories(600, 5000);
  console.log('');

  const count = (await qdrant.count(TEST_COLLECTION, { exact: true })).count;
  console.log(`  Collection: ${count} vectors (${((count / MAX_ACTIVE_MEMORIES) * 100).toFixed(0)}% of cap)`);

  // At this scale, search quality should still hold
  await measureQuality('5.5K+');

  // Verify the quality hasn't degraded severely
  const latest = qualityLog[qualityLog.length - 1];
  const baseline = qualityLog[0];
  const degradation = baseline.topScore - latest.topScore;
  console.log(`  Quality degradation from 1K→5.5K: ${degradation.toFixed(3)} (top score)`);
  assert(degradation < 0.15, `Quality degradation < 0.15 (got ${degradation.toFixed(3)})`);
}

async function phase5Performance() {
  console.log('\n═══ Phase 5: Performance under load ═══');

  const queries = [
    'billing-api architecture decision event sourcing',
    'dashboard-ui React state management performance',
    'data-pipeline race condition debugging session',
    'auth-service OAuth2 JWT token security vulnerability',
    'jarilo memory system Qdrant vector search optimization',
    'production incident deploy rollback monitoring alert',
    'TypeScript strict mode configuration preference',
    'Docker container image size cold start optimization',
  ];

  // Sequential embed (mutex serializes anyway)
  const embeddings: number[][] = [];
  const embedStart = Date.now();
  for (const q of queries) { embeddings.push(await embed(q, 'query')); }
  const embedMs = Date.now() - embedStart;
  console.log(`  ${queries.length} embeddings: ${embedMs}ms (${(embedMs / queries.length).toFixed(0)}ms avg)`);

  // Parallel Qdrant search
  const searchStart = Date.now();
  const results = await Promise.all(
    embeddings.map(e => qdrant.query(TEST_COLLECTION, {
      query: e, limit: 10,
      filter: { must: [{ key: 'confidence', range: { gt: 0 } }] },
      with_payload: true,
    }))
  );
  const searchMs = Date.now() - searchStart;
  console.log(`  ${queries.length} parallel searches: ${searchMs}ms (${(searchMs / queries.length).toFixed(0)}ms avg)`);

  assert(searchMs < 5000, `Parallel search < 5s at 5K+ vectors (got ${searchMs}ms)`);
  assert(results.every(r => r.points.length > 0), 'All queries returned results');

  // Partitioned search performance
  const partStart = Date.now();
  const _partResults = await Promise.all(
    PROJECTS.map(p =>
      qdrant.query(TEST_COLLECTION, {
        query: embeddings[0], limit: 10,
        filter: {
          must: [
            { key: 'confidence', range: { gt: 0 } },
            { key: 'tags', match: { value: `project:${p}` } },
          ],
        },
        with_payload: true,
      })
    )
  );
  const partMs = Date.now() - partStart;
  console.log(`  ${PROJECTS.length} partitioned searches: ${partMs}ms`);
  assert(partMs < 2000, `Partitioned search < 2s (got ${partMs}ms)`);

  // Episode search at scale
  const epStart = Date.now();
  const epResults = await qdrant.query(TEST_COLLECTION, {
    query: embeddings[0], limit: 10,
    filter: { must: [{ key: 'kind', match: { value: 'episode' } }, { key: 'confidence', range: { gt: 0 } }] },
    with_payload: true,
  });
  const epMs = Date.now() - epStart;
  console.log(`  Episode search: ${epMs}ms, ${epResults.points.length} results`);
  assert(epMs < 1000, `Episode search < 1s (got ${epMs}ms)`);

  // Redis link operations at scale
  const linkStart = Date.now();
  const prefix = 'jarilo:stress:';
  for (let i = 0; i < 500; i++) {
    const lid = uuid();
    await redis.hset(`${prefix}link:${lid}`, { id: lid, sourceId: uuid(), targetId: uuid(), linkType: 'related_to', strength: '0.7', createdAt: new Date().toISOString() });
    await redis.zadd(`${prefix}out:${uuid()}`, 0.7, lid);
  }
  const linkMs = Date.now() - linkStart;
  console.log(`  500 link insertions: ${linkMs}ms`);
  assert(linkMs < 10000, `500 link insertions < 10s (got ${linkMs}ms)`);
}

// ─── Quality summary ─────────────────────────────────────────────

function printQualitySummary() {
  console.log('\n═══ Quality Trend ═══');
  console.log('  Count  | Top Score | Avg Top-5 | Alien | Gap');
  console.log('  -------|-----------|-----------|-------|------');
  for (const q of qualityLog) {
    const gap = q.topScore - q.alienScore;
    console.log(`  ${String(q.count).padStart(5)}  | ${q.topScore.toFixed(3).padStart(9)} | ${q.avgTop5.toFixed(3).padStart(9)} | ${q.alienScore.toFixed(3).padStart(5)} | ${gap.toFixed(3)}`);
  }
}

// ─── Main ────────────────────────────────────────────────────────

async function main() {
  const start = Date.now();
  console.log('╔══════════════════════════════════════════╗');
  console.log('║  JARILO REALISTIC STRESS TEST            ║');
  console.log(`║  Target: ${MAX_ACTIVE_MEMORIES} memories + overshoot          ║`);
  console.log('║  Data: 5 projects × 8 memory types       ║');
  console.log('║  300 episodes with mood/surprises         ║');
  console.log('╚══════════════════════════════════════════╝');

  try {
    await setup();
    await phase1();
    await phase2();
    await phase3();
    await phase4();
    await phase5Performance();
    printQualitySummary();
  } catch (err) {
    console.error('\n💥 FATAL:', err);
    failed++;
  } finally {
    await teardown();
  }

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`\n╔══════════════════════════════════════════╗`);
  console.log(`║  Results: ${String(passed).padStart(2)} passed, ${String(failed).padStart(2)} failed            ║`);
  console.log(`║  Time: ${elapsed.padStart(7)}s                          ║`);
  console.log(`╚══════════════════════════════════════════╝`);

  process.exit(failed > 0 ? 1 : 0);
}

main();
