// State facts and the duplicate check: how things stand and a lasting fact are
// never duplicates of each other, the newer state replaces the older, and none of
// that changes what happens to outside content.

import type { TestKit } from '../pipeline.test.js';

const OWNER = 'std-owner';
const PROJECT = 'example-state';
const PRIVATE = 'example-private';

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[state-duplicates] State and lasting facts are never duplicates; the newer state replaces the older');

  const { assert } = kit;
  const { runAsOwner, TEAM_OWNER } = await import('../../owner.js');
  const { db } = await import('../../memory/db.js');
  const { storeMemory, ensureCollection, pruneMemories } = await import('../../memory/store.js');
  const { consolidateSession } = await import('../../memory/consolidation.js');
  const { calculateImportance, shouldPrune } = await import('../../memory/decay.js');
  const { createOrUpdateGoal } = await import('../../memory/goals.js');
  const { shareMemory } = await import('../../memory/team.js');
  const { embed } = await import('../../memory/embeddings.js');
  const { arbitrate } = await import('../../pipeline/extract.js');

  const declared = process.env.JARILO_PRIVATE_PROJECTS;
  const declare = (names: string | undefined) => {
    if (names === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
    else process.env.JARILO_PRIVATE_PROJECTS = names;
  };

  const as = <T>(fn: () => Promise<T>): Promise<T> => runAsOwner(OWNER, fn);
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const today = () => new Date().toISOString().slice(0, 10);
  const mk = (content: string, extra: Record<string, unknown> = {}) => as(() => storeMemory({
    content, tier: 'mid', tags: [`project:${PROJECT}`], sessionId: 's-stdtest', importance: 0.5, ...extra,
  } as Parameters<typeof storeMemory>[0]));
  const set = (id: string, payload: Record<string, unknown>) =>
    as(() => db.setPayload({ points: [id], payload, wait: true }));
  const payload = async (id: string) =>
    ((await as(() => db.retrieve({ ids: [id], with_payload: true })))[0]?.payload ?? {}) as Record<string, unknown>;
  const all = async () => (await as(() => db.scrollAll({ with_payload: true, limit: 200 })))
    .map((point) => ({ id: String(point.id), ...(point.payload as Record<string, unknown>) }) as Record<string, unknown> & { id: string });
  const believed = async (id: string) => Number((await payload(id)).confidence ?? 0) > 0;
  const unchanged = async (id: string, before: Record<string, unknown>) => JSON.stringify(await payload(id)) === JSON.stringify(before);
  /** Each scenario starts from nothing: templated sentences read alike across scenarios. */
  const reset = async () => {
    const ids = (await all()).filter((r) => r.owner === OWNER).map((r) => r.id);
    if (ids.length) await as(() => db.delete({ points: ids, wait: true }));
  };
  const similarity = async (a: string, b: string) => {
    const [x, y] = [await embed(a, 'document'), await embed(b, 'document')];
    const dot = (p: number[], q: number[]) => p.reduce((sum, value, i) => sum + value * q[i], 0);
    return dot(x, y) / Math.sqrt(dot(x, x) * dot(y, y));
  };

  const fact = (content: string, extra: Record<string, unknown> = {}) =>
    ({ content, tier: 'mid' as const, tags: [`project:${PROJECT}`], importance: 0.5, origin: 'session' as const, ...extra });
  const consolidate = (memory: ReturnType<typeof fact>, visibleTo?: string) => as(() => consolidateSession({
    sessionId: 's-stdsession', memories: [memory], ...(visibleTo !== undefined ? { visibleTo } : {}),
  }));
  /** Arbitrate one candidate and answer that it is already stored. */
  const alreadyStored = async (candidate: { content: string; state?: boolean }, targetId: string) => as(() => arbitrate(
    [{ content: candidate.content, tier: 'mid', tags: [`project:${PROJECT}`], importance: 0.5, ...(candidate.state ? { state: true } : {}) }],
    async () => [{ index: 0, action: 'NOOP', targetId }],
  ));

  const THREE = 'Three heron importer tests are failing on the main branch.';
  const ONE = 'One heron importer test is failing on the main branch.';

  try {
    await ensureCollection();
    declare(undefined);
    await reset();
    assert(await similarity(THREE, ONE) >= 0.87, 'the two states used below read as duplicates');

    // ── S1: two kinds ──
    const stateFirst = await mk(THREE, { state: true });
    let before = await payload(stateFirst.id);
    const lasting = await consolidate(fact(THREE));
    assert(lasting.stored === 1 && !('state' in await payload(lasting.storedIds[0])) && await unchanged(stateFirst.id, before),
      'a lasting fact that reads like a stored state record is stored, and both exist');

    await reset();
    const lastingFirst = await mk(THREE);
    before = await payload(lastingFirst.id);
    const stated = await consolidate(fact(THREE, { state: true }));
    assert(stated.stored === 1 && (await payload(stated.storedIds[0])).state === true && await unchanged(lastingFirst.id, before),
      'a state fact that reads like a stored lasting record is stored, and both exist');

    // ── S2: the newer state replaces the older ──
    for (const [text, what] of [[THREE, 'an identical text'], [ONE, 'a text that differs by a number']] as const) {
      await reset();
      const old = await mk(THREE, {
        state: true, importance: 0.9, tags: [`project:${PROJECT}`, 'topic:heron'], snippet: 'an excerpt about three tests',
      });
      await set(old.id, { createdAt: daysAgo(5), lastAccessed: daysAgo(5) });
      const newer = await consolidate(fact(text, { state: true }));
      const oldNow = await payload(old.id);
      const stored = await payload(newer.storedIds[0] ?? old.id);
      assert(newer.stored === 1 && newer.stateStored === 1 && oldNow.confidence === 0 && typeof oldNow.invalidatedAt === 'string'
        && (stored.supersedes as string[]).join() === old.id && stored.state === true && String(stored.createdAt).startsWith(today()),
        `a state fact replaces the stored state record it reads like, with today's date: ${what}`);
      assert((stored.tags as string[]).includes('topic:heron') && stored.importance === 0.9 && stored.snippet === null,
        `and keeps its tags and importance, not the excerpt of how things stood: ${what}`);
    }

    // ── S2 and the tool write ──
    await reset();
    const stateRecord = await mk(THREE, { state: true });
    const savedState = await as(() => kit.callTool('memory_save', { content: ONE, tier: 'mid', tags: [] }));
    assert(savedState.text.startsWith('Memory saved: ') && await believed(stateRecord.id),
      `memory_save of a text that repeats a state record gets no near-duplicate notice (${savedState.text.slice(0, 40)})`);

    await reset();
    const lastingRecord = await mk(THREE);
    const savedAgain = await as(() => kit.callTool('memory_save', { content: ONE, tier: 'mid', tags: [] }));
    assert(savedAgain.text.startsWith(`Near-duplicate of ${lastingRecord.id}`),
      'one that repeats a lasting record still gets the notice');

    // ── private projects ──
    await reset();
    declare(PRIVATE);
    const publicState = await mk(THREE, { state: true });
    before = await payload(publicState.id);
    const fromPrivate = () => fact(ONE, { state: true, tags: [`project:${PRIVATE}`] });
    const beside = await consolidate(fromPrivate(), PRIVATE);
    assert(beside.stored === 1 && ((await payload(beside.storedIds[0])).supersedes as string[]).length === 0
      && await unchanged(publicState.id, before),
      'in a private session a state fact is stored beside a public state record, which is untouched');
    const again = await consolidate(fromPrivate(), PRIVATE);
    assert(again.stored === 1 && !await believed(beside.storedIds[0]) && await unchanged(publicState.id, before),
      'and replaces the one of its own project');
    declare(undefined);

    // ── S3: "already stored" does not drop a state ──
    await reset();
    const neighbour = await mk(THREE, { state: true });
    const restated = await alreadyStored({ content: ONE, state: true }, neighbour.id);
    assert(restated.counts.add === 1 && restated.counts.noop === 0 && restated.memories.length === 1,
      'a NOOP for a state candidate with a state neighbour at 0.87+ is counted as an ADD');
    await as(() => consolidateSession({ sessionId: 's-stdsession', memories: restated.memories }));
    assert(!await believed(neighbour.id) && (await all()).some((r) => r.content === ONE && r.state === true && Number(r.confidence) > 0),
      'and ends with that neighbour replaced');

    await reset();
    const onlyLasting = await mk(THREE);
    before = await payload(onlyLasting.id);
    const honoured = await alreadyStored({ content: ONE, state: true }, onlyLasting.id);
    assert(honoured.counts.noop === 1 && honoured.counts.add === 0 && honoured.memories.length === 0
      && (await all()).length === 1 && await unchanged(onlyLasting.id, before),
      'with only a lasting neighbour the NOOP is honoured and nothing is written');

    await reset();
    const stateNeighbour = await mk(THREE, { state: true });
    const plain = await alreadyStored({ content: ONE }, stateNeighbour.id);
    assert(plain.counts.noop === 1 && plain.memories.length === 0, 'a NOOP for a candidate that is not state is honoured as before');

    // ── outside content: the external check is blind to kind and decides first ──
    const PAGE = 'The heron API is down for all importers at the moment.';
    const NEAR = 'The heron API is down for all the importers right now.';
    assert(await similarity(PAGE, NEAR) >= 0.87, 'the page and its restatement read as duplicates');

    await reset();
    let page = await mk(PAGE, { origin: 'external' });
    let outcome = await consolidate(fact(PAGE, { state: true }));
    let written = await payload(outcome.storedIds[0]);
    assert(outcome.converted === 1 && written.origin === 'external' && !('state' in written) && !await believed(page.id),
      'a state fact that reads like an external record replaces it and is stored external, not state');

    await reset();
    page = await mk(PAGE, { origin: 'external' });
    let old = await mk(PAGE, { state: true });
    before = await payload(old.id);
    outcome = await consolidate(fact(PAGE, { state: true }));
    written = await payload(outcome.storedIds[0]);
    assert(written.origin === 'external' && (written.supersedes as string[]).join() === page.id && await unchanged(old.id, before),
      'and leaves alone a state record it also reads like');

    for (const [candidate, nearer, what] of [
      [fact(PAGE), { state: true }, 'a lasting fact, with a state record'],
      [fact(PAGE, { state: true }), {}, 'a state fact, with a lasting record'],
    ] as const) {
      await reset();
      page = await mk(NEAR, { origin: 'external' });
      old = await mk(PAGE, nearer);
      outcome = await consolidate(candidate);
      written = await payload(outcome.storedIds[0]);
      assert(written.origin === 'external' && !await believed(page.id) && await believed(old.id),
        `a nearer record of the session's own words does not hide the external one: ${what}`);
    }

    await reset();
    declare(PRIVATE);
    page = await mk(PAGE, { origin: 'external' });
    old = await mk(PAGE, { state: true, tags: [`project:${PRIVATE}`] });
    const [pageBefore, oldBefore] = [await payload(page.id), await payload(old.id)];
    outcome = await consolidate(fact(PAGE, { state: true, tags: [`project:${PRIVATE}`] }), PRIVATE);
    written = await payload(outcome.storedIds[0]);
    assert(written.origin === 'external' && !('state' in written)
      && await unchanged(page.id, pageBefore) && await unchanged(old.id, oldBefore),
      'an external record outside the domain: stored external beside it, and no state record is replaced');
    declare(undefined);

    await reset();
    await mk(PAGE, { state: true });
    outcome = await consolidate(fact(PAGE, { origin: 'external' }));
    assert(outcome.stored === 0, 'an external fact that repeats a state record is still dropped');

    // ── S5: one lookup where one is enough ──
    const lookups = async (visibleTo: string) => {
      await reset();
      const query = db.query;
      let count = 0;
      db.query = ((...args: Parameters<typeof query>) => { count++; return query(...args); }) as typeof query;
      try {
        await consolidate(fact('The bittern scheduler reads its jobs from a single table.'), visibleTo);
      } finally {
        db.query = query;
      }
      return count;
    };
    const open = await lookups(PROJECT);
    declare(PRIVATE);
    const narrowed = await lookups(PROJECT);
    declare(undefined);
    assert(open === 2 && narrowed === 3,
      `with nothing private the external record is looked for once, with a private project declared twice (${open}, ${narrowed})`);

    // ── S6: state fades whatever it was used ──
    await reset();
    const used = await mk(THREE, { state: true, importance: 0.9 });
    const kept = await mk('The egret report is rendered from a template.', { tier: 'short', importance: 0.9 });
    for (const record of [used, kept]) await set(record.id, { accessCount: 6, lastAccessed: daysAgo(150) });
    const asUsed = { ...used, accessCount: 6, lastAccessed: daysAgo(150) };
    const { state: _state, ...asLasting } = asUsed;
    assert(shouldPrune(asUsed) && !shouldPrune(asLasting) && calculateImportance(asLasting) > calculateImportance(asUsed),
      'a state fact used six times and unused for 150 days is prunable, and the same record without state is not');
    await as(() => pruneMemories());
    assert((await payload(used.id)).content === undefined && (await payload(kept.id)).content !== undefined,
      'the prune pass deletes the one and keeps the other');

    // ── D: a state fact is not published ──
    await reset();
    const unpublished = await mk('The curlew migration is waiting for a sign-off today.', { state: true });
    let refusal = '';
    try {
      await as(() => shareMemory(unpublished.id));
    } catch (err) {
      refusal = err instanceof Error ? err.message : String(err);
    }
    const copies = async (from: string) => (await runAsOwner(TEAM_OWNER, () => db.scrollAll({ with_payload: true, limit: 200 })))
      .filter((point) => (point.payload as Record<string, unknown>).publishedFrom === from);
    assert(refusal.includes('lasting fact') && !('sharedAs' in await payload(unpublished.id)) && (await copies(unpublished.id)).length === 0,
      `a state fact is refused publication, and told what to do instead (${refusal})`);
    const shareable = await mk('Curlew exports are reviewed by a second person before release.');
    const published = await as(() => shareMemory(shareable.id));
    const [copy] = await copies(shareable.id);
    assert(published.status === 'published' && !!copy && !('state' in (copy.payload as Record<string, unknown>)),
      'a lasting fact is still published');

    // ── the goal fold ──
    await reset();
    const GOAL = 'Ship the plover exporter to the reporting team.';
    const alike = await mk(GOAL, { state: true });
    before = await payload(alike.id);
    const goal = () => as(() => createOrUpdateGoal({ description: GOAL, status: 'active', tags: [`project:${PROJECT}`], sessionProject: PROJECT }));
    const first = await goal();
    const second = await goal();
    assert(first.id === second.id && first.id !== alike.id && await unchanged(alike.id, before),
      'a restated goal is still folded into the goal, and a state record that reads like it is left alone');
  } finally {
    declare(declared);
    await reset();
    const mine = (await runAsOwner(TEAM_OWNER, () => db.scrollAll({ with_payload: true, limit: 200 })))
      .filter((point) => (point.payload as Record<string, unknown>).publishedBy === OWNER)
      .map((point) => String(point.id));
    if (mine.length) await runAsOwner(TEAM_OWNER, () => db.delete({ points: mine, wait: true }));
  }
}
