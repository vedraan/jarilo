// Owners: the owner context, the one door to the vector store, and two owners in one store.

import { join, basename } from 'node:path';
import { rmSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { embed } from '../../memory/embeddings.js';
import {
  storeMemory, ensureCollection, storeEpisode, searchByEmbedding, getMemoriesByTag, getActiveMemoryCount, touchMemory,
} from '../../memory/store.js';
import { createOrUpdateGoal, updateGoal } from '../../memory/goals.js';
import { multiHopRetrieve } from '../../memory/retrieval.js';
import { buildContextWindow } from '../../memory/inject.js';
import type { TestKit } from '../pipeline.test.js';

// Taken from the kit when the part runs, so the tests below read as they did in pipeline.test.ts.
let assert: TestKit['assert'];
let qdrant: TestKit['qdrant'];
let TEST_COLLECTION: TestKit['TEST_COLLECTION'];

export default async function (kit: TestKit): Promise<void> {
  ({ assert, qdrant, TEST_COLLECTION } = kit);

  await testOwnerContext();
  await testSocketRetry();
  await testOwnedDb();
  await testStoreUsesDb();
  testOneDoor();
  await testOwnerIsolation();
}

// ── Owner context: who a memory operation runs as ──────────────────

async function testOwnerContext() {
  console.log('\n[owner] Owner context: process-wide, scoped, and refusing to guess');

  const { currentOwner, runAsOwner, isValidOwner, DEFAULT_OWNER } = await import('../../owner.js');
  const configPath = join(process.env.JARILO_HOME!, 'config.json');
  const savedOwner = process.env.JARILO_OWNER;
  const errorOf = (fn: () => unknown): string | null => {
    try {
      fn();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };

  try {
    // ── the process-wide owner: env, then config.json, then the default ──
    rmSync(configPath, { force: true });
    delete process.env.JARILO_OWNER;
    assert(currentOwner() === 'local' && DEFAULT_OWNER === 'local', 'with nothing configured the owner is "local"');

    process.env.JARILO_OWNER = 'alex';
    assert(currentOwner() === 'alex', 'JARILO_OWNER names the owner');

    writeFileSync(configPath, JSON.stringify({ operatorName: 'Robin', owner: 'robin@example.com' }));
    delete process.env.JARILO_OWNER;
    assert(currentOwner() === 'robin@example.com', '`owner` in $JARILO_HOME/config.json is used when the variable is unset');

    process.env.JARILO_OWNER = 'alex';
    assert(currentOwner() === 'alex', 'the variable wins over config.json');

    process.env.JARILO_OWNER = 'not a valid id!';
    assert(/invalid owner id from JARILO_OWNER/.test(errorOf(currentOwner) ?? ''),
      'an invalid configured owner is an error, not a silent fall-back to the default');

    writeFileSync(configPath, '{ not json');
    delete process.env.JARILO_OWNER;
    assert(/cannot read the owner from config\.json/.test(errorOf(currentOwner) ?? ''),
      'a config.json that exists but does not parse is an error too');

    // ── a scope: one request, one owner ──
    rmSync(configPath, { force: true });
    process.env.JARILO_OWNER = 'alex';
    assert(runAsOwner('sam', () => currentOwner()) === 'sam', 'inside runAsOwner the scoped owner wins');
    const acrossAwait = await runAsOwner('sam', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return currentOwner();
    });
    assert(acrossAwait === 'sam', 'the scope survives an await');
    const nested = runAsOwner('sam', () => [runAsOwner('kim', () => currentOwner()), currentOwner()]);
    assert(nested[0] === 'kim' && nested[1] === 'sam', 'scopes nest, and the outer one is restored');
    assert(currentOwner() === 'alex', 'outside any scope it is the process-wide owner again');
    assert(/invalid owner id/.test(errorOf(() => runAsOwner('two words', () => 1)) ?? ''),
      'runAsOwner refuses an invalid id');

    // ── a multi-user process must never fall back to the process-wide owner ──
    process.env.JARILO_REQUIRE_OWNER_CONTEXT = '1';
    try {
      assert(/no owner in scope/.test(errorOf(currentOwner) ?? ''),
        'with JARILO_REQUIRE_OWNER_CONTEXT=1 an operation outside a scope is an error');
      assert(runAsOwner('sam', () => currentOwner()) === 'sam', 'and inside a scope it works as before');
    } finally {
      delete process.env.JARILO_REQUIRE_OWNER_CONTEXT;
    }

    assert(isValidOwner('robin@example.com') && isValidOwner('svc-runtime_1') && !isValidOwner('') && !isValidOwner('a b')
      && !isValidOwner('x'.repeat(129)) && !isValidOwner(42),
      'owner ids: letters, digits, . _ @ - ; 1 to 128 characters');
  } finally {
    if (savedOwner === undefined) delete process.env.JARILO_OWNER;
    else process.env.JARILO_OWNER = savedOwner;
    rmSync(configPath, { force: true });
  }
}

// ── A dropped keep-alive socket is retried once, and only that ─────

async function testSocketRetry() {
  console.log('\n[db0] Dropped connections: one retry for a closed socket, none for a real error');

  const { withSocketRetry, isDroppedSocket } = await import('../../memory/db.js');
  const dropped = () =>
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET', message: 'other side closed' } });
  const calls = { once: 0, always: 0, other: 0 };
  const client = withSocketRetry({
    label: 'fake client',
    async once() {
      calls.once++;
      if (calls.once === 1) throw dropped();
      return 'answer';
    },
    async always(): Promise<string> {
      calls.always++;
      throw dropped();
    },
    async other(): Promise<string> {
      calls.other++;
      throw new Error('Bad Request: wrong input');
    },
    plain() {
      return 42;
    },
  });
  const failure = async (fn: () => Promise<unknown>): Promise<unknown> => {
    try {
      await fn();
      return null;
    } catch (err) {
      return err;
    }
  };

  assert((await client.once()) === 'answer' && calls.once === 2,
    'a call that hit a closed socket is repeated and its answer returned');
  assert(isDroppedSocket(await failure(() => client.always())) && calls.always === 2,
    'it is repeated once, not forever: a second drop surfaces');
  assert((await failure(() => client.other())) instanceof Error && calls.other === 1,
    'an ordinary error is not retried');
  assert(client.plain() === 42 && client.label === 'fake client',
    'synchronous methods and plain properties pass through untouched');
  assert(isDroppedSocket(Object.assign(new Error('x'), { cause: { code: 'ECONNRESET' } }))
    && isDroppedSocket(new Error('socket hang up'))
    && !isDroppedSocket(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))
    && !isDroppedSocket(new Error('Not found')),
    'a refused connection — the store being down — is not mistaken for a dropped socket');
  const source = readFileSync(new URL('../../memory/db.ts', import.meta.url).pathname, 'utf8');
  assert(source.includes('withSocketRetry(new QdrantClient(qdrantClientOptions(QDRANT_URL)))'),
    'the one vector-store client is created wrapped');
}

// ── The owner-scoped data-access layer ─────────────────────────────

async function testOwnedDb() {
  console.log('\n[db] Owner-scoped data access: reads filtered, writes stamped, foreign records untouchable');

  const { db, rawQdrant, COLLECTION } = await import('../../memory/db.js');
  const { currentOwner, runAsOwner } = await import('../../owner.js');

  const vector = await embed('owner isolation probe', 'document');
  const otherVector = await embed('something else entirely, about gardening', 'document');
  const id = { ann: randomUUID(), bob: randomUUID(), legacy: randomUUID(), mine: randomUUID() };
  const payload = (content: string) => ({ content, confidence: 1, kind: 'fact', tags: ['dbtest'] });
  const tagged = { must: [{ key: 'tags', match: { value: 'dbtest' } }] };
  const raw = async (pointId: string) =>
    (await rawQdrant().retrieve(COLLECTION, { ids: [pointId], with_payload: true, with_vector: true }))[0];
  const idsOf = (points: Array<{ id: string | number }>) => points.map((p) => String(p.id)).sort();
  const sameVector = (x: unknown, y: unknown) =>
    Array.isArray(x) && Array.isArray(y) && x.length === y.length
    && x.every((v, i) => Math.abs((v as number) - (y[i] as number)) < 1e-6);
  const rejects = async (fn: () => unknown): Promise<string | null> => {
    try {
      await fn();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };
  const me = currentOwner();

  try {
    await runAsOwner('ann', () => db.upsert({
      wait: true,
      points: [{ id: id.ann, vector, payload: { ...payload('ann fact'), owner: 'mallory' } }],
    }));
    await runAsOwner('bob', () => db.upsert({ wait: true, points: [{ id: id.bob, vector, payload: payload('bob fact') }] }));
    await db.upsert({ wait: true, points: [{ id: id.mine, vector, payload: payload('my fact') }] });
    await rawQdrant().upsert(COLLECTION, {
      wait: true,
      points: [{ id: id.legacy, vector, payload: payload('a fact from before owners') }],
    });

    assert((await raw(id.ann))?.payload?.owner === 'ann' && (await raw(id.mine))?.payload?.owner === me,
      'a write is stamped with the current owner, whatever owner the payload claimed');

    // ── several owners, one store: a record without an owner is nobody's ──
    process.env.JARILO_REQUIRE_OWNER_CONTEXT = '1';
    try {
      const asAnn = <T>(fn: () => T) => runAsOwner('ann', fn);

      const scrolled = await asAnn(() => db.scroll({ filter: tagged, limit: 50, with_payload: false, with_vector: false }));
      assert(idsOf(scrolled.points).join() === id.ann, 'scroll returns only the caller\'s records');
      const searched = await asAnn(() => db.query({ query: vector, filter: tagged, limit: 50, with_payload: false }));
      assert(idsOf(searched.points).join() === id.ann, 'vector search returns only the caller\'s records');
      assert((await asAnn(() => db.count({ filter: tagged, exact: true }))).count === 1,
        'count counts only the caller\'s records');
      const fetched = await asAnn(() => db.retrieve({ ids: [id.ann, id.bob, id.legacy, id.mine] }));
      assert(idsOf(fetched).join() === id.ann, 'fetching by id returns only the caller\'s records, even when it names others');

      await asAnn(() => db.setPayload({ points: [id.ann, id.bob], payload: { note: 'set by ann' }, wait: true }));
      assert((await raw(id.ann))?.payload?.note === 'set by ann' && (await raw(id.bob))?.payload?.note === undefined,
        'a payload update reaches the caller\'s record and not another owner\'s');
      await asAnn(() => db.setPayload({ points: [id.ann], payload: { owner: 'bob', note: 'still ann' }, wait: true }));
      assert((await raw(id.ann))?.payload?.owner === 'ann' && (await raw(id.ann))?.payload?.note === 'still ann',
        'ownership cannot be changed through a payload update');

      const bobBefore = (await raw(id.bob))?.vector;
      const annBefore = (await raw(id.ann))?.vector;
      await asAnn(() => db.updateVectors({
        wait: true,
        points: [{ id: id.ann, vector: otherVector }, { id: id.bob, vector: otherVector }],
      }));
      assert(sameVector((await raw(id.bob))?.vector, bobBefore) && !sameVector((await raw(id.ann))?.vector, annBefore),
        'a vector update reaches the caller\'s record and not another owner\'s');

      await asAnn(() => db.delete({ points: [id.bob, id.legacy, id.mine], wait: true }));
      assert(Boolean(await raw(id.bob)) && Boolean(await raw(id.legacy)) && Boolean(await raw(id.mine)),
        'deleting by id cannot remove records the caller does not own');

      assert(/owned by someone else/.test(await rejects(() => asAnn(() =>
        db.upsert({ wait: true, points: [{ id: id.bob, vector, payload: payload('overwrite attempt') }] }))) ?? ''),
        'writing over another owner\'s record id is refused');
      assert(/no owner in scope/.test(await rejects(() => db.scroll({ limit: 1 })) ?? ''),
        'outside any scope nothing can be read at all');
      assert((await asAnn(() => db.adoptUnowned())) === 0 && (await raw(id.legacy))?.payload?.owner === undefined,
        'unowned records are never adopted when several owners share the store');

      await asAnn(() => db.delete({ points: [id.ann], wait: true }));
      assert(!(await raw(id.ann)), 'and the caller can delete its own');
    } finally {
      delete process.env.JARILO_REQUIRE_OWNER_CONTEXT;
    }

    // ── one user: what has no owner yet is theirs ──
    const solo = await db.scroll({ filter: tagged, limit: 50, with_payload: false, with_vector: false });
    assert(idsOf(solo.points).join() === [id.legacy, id.mine].sort().join(),
      'on a single-user install records without an owner are visible, and another owner\'s still are not');
    const adopted = await db.adoptUnowned();
    assert(adopted >= 1 && (await raw(id.legacy))?.payload?.owner === me && (await db.adoptUnowned()) === 0,
      `adoptUnowned stamps what had no owner with the current one, once (${adopted} adopted)`);
  } finally {
    await rawQdrant().delete(COLLECTION, { wait: true, points: [id.ann, id.bob, id.legacy, id.mine] });
  }
}

// ── The store goes through the owner-scoped layer ──────────────────

async function testStoreUsesDb() {
  console.log('\n[db2] The store reads and writes points through db');

  const { currentOwner } = await import('../../owner.js');
  const { touchDisplayed } = await import('../../memory/store.js');
  const read = async (pointId: string) =>
    (await qdrant.retrieve(TEST_COLLECTION, { ids: [pointId], with_payload: true }))[0]?.payload;

  const stored = await storeMemory({
    content: `Owner stamp probe ${Date.now()}: the lighthouse keeper logs the tide twice a day.`,
    tier: 'short', tags: ['project:test', 'dbtest'], sessionId: 'store-db-test', importance: 0.5,
  });
  const written = await read(stored.id);
  assert(written?.owner === currentOwner(),
    `a memory written by storeMemory carries the current owner (got ${JSON.stringify(written?.owner)})`);

  await new Promise((resolve) => setTimeout(resolve, 15));
  await touchDisplayed([stored.id, stored.id]);
  const shown = await read(stored.id);
  assert(String(shown?.lastAccessed) > String(written?.lastAccessed), 'touchDisplayed resets the decay clock');
  assert(shown?.accessCount === written?.accessCount, 'and being displayed does not count as an access');

  await ensureCollection();
  const info = await qdrant.getCollection(TEST_COLLECTION);
  assert(Boolean(info.payload_schema?.owner), 'ensureCollection gives an existing collection its owner index');

  const source = readFileSync(new URL('../../memory/store.ts', import.meta.url).pathname, 'utf8');
  assert(!source.includes('new QdrantClient') && !source.includes('getQdrant'),
    'store.ts no longer has a vector-store client of its own');

  // Qdrant 1.17.0 cannot read back an update whose FILTER selects points with
  // `has_id`: the write-ahead-log entry fails to deserialize, and a snapshot
  // taken afterwards does not restore. db therefore resolves the ids first and
  // updates by id. The regression test is the real thing: change and delete
  // through db, back up immediately, and prove that backup restores.
  const { db } = await import('../../memory/db.js');
  const { runBackup, restoreDrill } = await import('../../ops/backup.js');
  const doomed = await storeMemory({
    content: `Restore probe ${Date.now()}: the harbour master counts the ferries before dawn.`,
    tier: 'short', tags: ['project:test', 'dbtest'], sessionId: 'store-db-test', importance: 0.5,
  });
  await db.setPayload({ points: [stored.id], payload: { probe: 'changed through db' }, wait: true });
  await db.delete({ points: [doomed.id], wait: true });
  const backup = await runBackup({ now: new Date('2025-06-01T00:00:00Z') });
  const drill = await restoreDrill(basename(backup.dir));
  assert(drill.ok, `a backup taken right after id-addressed changes through db restores (${drill.restored} of ${drill.expected} points)`);

  await qdrant.delete(TEST_COLLECTION, { wait: true, points: [stored.id] });
}

// ── One door: only db.ts talks to the vector store ─────────────────

function testOneDoor() {
  console.log('\n[db3] One door to the vector store');

  // Every source file outside the tests. A file that imports the client, or
  // creates one, has a way around the owner filter.
  const root = new URL('../..', import.meta.url).pathname;
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== 'tests') walk(path);
      } else if (name.endsWith('.ts') || name.endsWith('.mjs')) {
        const relative = path.slice(root.length);
        if (relative === 'memory/db.ts') continue;
        if (/new QdrantClient|@qdrant\/js-client-rest/.test(readFileSync(path, 'utf8'))) offenders.push(relative);
      }
    }
  };
  walk(root);
  assert(offenders.length === 0,
    `only src/memory/db.ts creates a vector-store client (also found in: ${offenders.join(', ') || 'nowhere'})`);
}

// ── Two owners, one store: nothing of one is visible to the other ──

async function testOwnerIsolation() {
  console.log('\n[iso] Two owners in one store: every read path, and the writes that could cross');

  const { runAsOwner } = await import('../../owner.js');
  const { rawQdrant, COLLECTION } = await import('../../memory/db.js');
  const {
    searchMemories, searchEpisodes, getRecentEpisodes, searchByTimeRange, getAllMemories, findNearDuplicate,
  } = await import('../../memory/store.js');
  const { listPatterns, findPattern, createPattern, setPatternStatus } = await import('../../memory/patterns.js');
  const { generateReflectionReport } = await import('../../memory/reflection.js');
  const { storeLink } = await import('../../cache/redis.js');

  // A word that occurs nowhere else in the store marks everything Ann writes.
  // Bob searches with wording that is close in meaning but does not contain it,
  // so finding the word in anything Bob gets back is a leak, not an echo.
  const stamp = Date.now();
  const secret = `Quillfeather${stamp}`;
  const annText = `The ${secret} ledger is reconciled every second Tuesday.`;
  const bobProbe = 'the ledger is reconciled every second Tuesday';
  const asAnn = <T>(fn: () => T) => runAsOwner('iso-ann', fn);
  const asBob = <T>(fn: () => T) => runAsOwner('iso-bob', fn);
  const mentions = (value: unknown) => JSON.stringify(value ?? null).includes(secret);
  const created: string[] = [];

  process.env.JARILO_REQUIRE_OWNER_CONTEXT = '1';
  try {
    // ── Ann's memory: two linked facts, an episode, a goal, a pattern ──
    const annFact = await asAnn(() => storeMemory({
      content: annText, tier: 'long', tags: ['project:iso'], sessionId: 'iso-ann-1', importance: 0.9,
    }));
    const annSecond = await asAnn(() => storeMemory({
      content: `Closing the ${secret} books needs two signatures from finance.`,
      tier: 'mid', tags: ['project:iso'], sessionId: 'iso-ann-1', importance: 0.7,
    }));
    await asAnn(() => storeLink({ sourceId: annFact.id, targetId: annSecond.id, linkType: 'related_to' }));
    const annEpisode = await asAnn(() => storeEpisode({
      sessionId: 'iso-ann-1', summary: `Worked through the ${secret} ledger backlog with finance.`,
      keyDecisions: [], newFacts: [], memoryIds: [annFact.id], sentiment: 'neutral',
    }));
    const annGoal = await asAnn(() => createOrUpdateGoal({
      description: `Close the ${secret} ledger for the quarter`, status: 'active', tags: ['project:iso'],
    }));
    const annPattern = await asAnn(() => createPattern({
      name: `example-iso-${stamp}`, description: `Putting off the ${secret} ledger until the deadline`,
      cues: [`${secret.toLowerCase()} can wait`], reaction: 'Name it, then do ten minutes of it.',
    }));
    created.push(annFact.id, annSecond.id, annEpisode.id, annGoal.id, annPattern.id);

    // Ann can find her own — otherwise "Bob finds nothing" would prove nothing.
    const annSees = await asAnn(() => searchMemories(bobProbe, 20, 0));
    assert(annSees.some((r) => r.memory.id === annFact.id), 'the owner finds her own fact by meaning');

    // ── Bob looks for it every way there is ──
    const queryVector = await embed(bobProbe, 'query');
    const documentVector = await embed(annText, 'document');
    const seen: Record<string, unknown> = await asBob(async () => ({
      'semantic search': await searchMemories(bobProbe, 20, 0),
      'search by embedding': await searchByEmbedding(queryVector, 20, 0),
      'near-duplicate check': await findNearDuplicate(documentVector, 0.5),
      'all memories': await getAllMemories(),
      'memories by project tag': await getMemoriesByTag('project:iso'),
      'active goals': await getMemoriesByTag('goal:active'),
      'recent episodes': await getRecentEpisodes(50),
      'episode search': await searchEpisodes('ledger backlog with finance', 10),
      'timeline': await searchByTimeRange('2000-01-01T00:00:00.000Z'),
      'multi-hop retrieval': await multiHopRetrieve(bobProbe, { maxDirectHits: 20 }),
      'injected context': await buildContextWindow(bobProbe, 20, 'iso'),
      'pattern list': await listPatterns(),
      'pattern by name': await findPattern({ name: annPattern.name }),
      'pattern by id': await findPattern({ patternId: annPattern.id }),
      'memory health report': await generateReflectionReport('full'),
    }));
    for (const [path, value] of Object.entries(seen)) {
      assert(!mentions(value), `${path}: returns nothing of another owner's memory`);
    }
    assert((await asBob(() => getActiveMemoryCount())) === 0, 'the active-memory count is the caller\'s own');

    // ── and tries the writes that name Ann's records by id ──
    const snapshotOf = async () => JSON.stringify(
      (await rawQdrant().retrieve(COLLECTION, { ids: [annFact.id, annGoal.id, annPattern.id], with_payload: true }))
        .map((p) => [String(p.id), p.payload]).sort(),
    );
    const before = await snapshotOf();
    const goalAttempt = await asBob(async () => {
      await touchMemory(annFact.id);
      await setPatternStatus({ patternId: annPattern.id }, 'muted');
      return updateGoal({ goalId: annGoal.id, status: 'abandoned', progress: 'changed by someone else' });
    });
    assert(goalAttempt === null, 'updating another owner\'s goal by id reports that there is no such goal');
    assert((await snapshotOf()) === before, 'touching, muting or updating another owner\'s records by id changes nothing');

    // ── the same fact, stated by Bob, is simply Bob's ──
    const bobFact = await asBob(() => storeMemory({
      content: annText, tier: 'long', tags: ['project:iso'], sessionId: 'iso-bob-1', importance: 0.9,
    }));
    created.push(bobFact.id);
    const bobDuplicate = await asBob(() => findNearDuplicate(documentVector, 0.5));
    assert(bobFact.id !== annFact.id && bobDuplicate?.memory.id === bobFact.id,
      'a fact another owner already has is stored again for this owner, and his duplicate check finds only his own');
    const annAfter = await asAnn(() => searchMemories(bobProbe, 20, 0));
    assert(annAfter.some((r) => r.memory.id === annFact.id) && !annAfter.some((r) => r.memory.id === bobFact.id),
      'and the first owner still sees her record and not his');
  } finally {
    delete process.env.JARILO_REQUIRE_OWNER_CONTEXT;
    if (created.length) await rawQdrant().delete(COLLECTION, { wait: true, points: created });
  }
}
