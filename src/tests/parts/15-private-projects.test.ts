// Private projects: what is written, what is shown, and what may be changed.

import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { storeMemory, searchByEmbedding, getMemoriesByTag } from '../../memory/store.js';
import { embed } from '../../memory/embeddings.js';
import { processSession, arbitrate } from '../../pipeline/extract.js';
import { buildContextBundle } from '../../memory/inject.js';
import type { TestKit } from '../pipeline.test.js';

// Taken from the kit when the part runs, so the tests below read as they did in pipeline.test.ts.
let assert: TestKit['assert'];
let qdrant: TestKit['qdrant'];
let TEST_COLLECTION: TestKit['TEST_COLLECTION'];
let writeFixture: TestKit['writeFixture'];
let callTool: TestKit['callTool'];
let childEnv: TestKit['childEnv'];

export default async function (kit: TestKit): Promise<void> {
  ({ assert, qdrant, TEST_COLLECTION, writeFixture, callTool, childEnv } = kit);

  await testPrivateProjects();
  await testPrivateProjectWrites();
  await testPrivateProjectInjection();
  await testPrivateProjectTools();
  await testPrivateProjectOperator();
  await testPrivateProjectHandles();
  await testPrivateProjectDomain();
  await testPrivateProjectIdentity();
}

// ── Private projects ────────────────────────────────────────────────

async function testPrivateProjects() {
  console.log("\n[scope] Private projects: declared by the operator, left out of other projects' sessions unless released");

  const { runAsOwner } = await import('../../owner.js');
  const scope = await import('../../scope.js');
  const as = <T>(owner: string, fn: () => Promise<T>): Promise<T> => runAsOwner(owner, fn);
  const savedDeclared = process.env.JARILO_PRIVATE_PROJECTS;
  const savedHome = process.env.JARILO_HOME;
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const configHome = mkdtempSync(join(tmpdir(), 'jarilo-scope-'));
  const created: string[] = [];
  const errorOf = (fn: () => unknown): string => {
    try { fn(); return ''; } catch (err) { return err instanceof Error ? err.message : String(err); }
  };

  try {
    // ── who decides: the operator, in the environment or in config.json ──
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private, example-vault';
    assert(scope.privateProjects().join() === 'example-private,example-vault'
      && scope.hiddenProjectTags('example-vault').join() === 'project:example-private'
      && scope.hiddenProjectTags(null).length === 2,
      'private projects are declared by the operator, and a session is not kept from its own');
    process.env.JARILO_PRIVATE_PROJECTS = 'not a project name!';
    const refused = errorOf(() => scope.privateProjects());
    delete process.env.JARILO_PRIVATE_PROJECTS;
    process.env.JARILO_HOME = configHome;
    const withoutFile = scope.privateProjects().length;
    writeFileSync(join(configHome, 'config.json'), JSON.stringify({ privateProjects: ['example-private'] }));
    const fromFile = scope.privateProjects().join();
    writeFileSync(join(configHome, 'config.json'), '{ not json');
    const unreadable = errorOf(() => scope.privateProjects());
    restore('JARILO_HOME', savedHome);
    assert(refused.includes('invalid private projects') && withoutFile === 0 && fromFile === 'example-private'
      && unreadable.includes('cannot read the private projects'),
      `a value that is not a list of project names, or a config file that cannot be read, is an error — never "nothing is private" (from the file: ${fromFile})`);

    // ── which records ──
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';
    const mine = { tags: ['project:example-private', 'topic'] };
    assert(scope.hiddenFrom('example-open', mine) && scope.hiddenFrom(null, mine) && !scope.hiddenFrom('example-private', mine)
      && scope.hiddenFrom('example-open', { tags: ['project:example-private', 'project:example-open'] })
      && !scope.hiddenFrom('example-open', { tags: ['project:example-private', scope.RELEASED_TAG] })
      && scope.hiddenFrom('example-open', { tags: [], project: 'example-private' })
      && !scope.hiddenFrom('example-open', { tags: ['project:example-open'] }) && !scope.hiddenFrom('example-open', {}),
      "a record is private by its project tag — or, for an episode, its project — even when it carries another project's tag too, and not once it is released");

    // ── search, where memory is shown ──
    const store = async (content: string, tags: string[]) => {
      const memory = await as('prv-ann', () => storeMemory({ content, tier: 'mid', tags, sessionId: 's-scopetest', importance: 0.7 }));
      created.push(memory.id);
      return memory;
    };
    const tagsOf = async (id: string) =>
      (((await qdrant.retrieve(TEST_COLLECTION, { ids: [id], with_payload: true }))[0]?.payload as Record<string, unknown> | undefined)?.tags as string[] | undefined) ?? [];
    const open = await store('The lapwing ledger is reconciled on Mondays.', ['project:example-open']);
    const hidden = await store('The lapwing ledger has a private annex.', ['project:example-private']);
    const released = await store('The lapwing ledger uses double entry.', ['project:example-private', scope.RELEASED_TAG]);
    assert((await tagsOf(released.id)).join() === 'project:example-private',
      `no save can release a record: the reserved tag is stripped on the way in (stored tags: ${(await tagsOf(released.id)).join()})`);
    await qdrant.setPayload(TEST_COLLECTION, { points: [released.id], payload: { tags: ['project:example-private', scope.RELEASED_TAG] }, wait: true });

    const query = await embed('the lapwing ledger', 'query');
    const ours = [open.id, hidden.id, released.id];
    const seenBy = async (visibleTo: string | null | undefined) =>
      (await as('prv-ann', () => searchByEmbedding(query, 10, 0, visibleTo === undefined ? undefined : { visibleTo })))
        .map((r) => r.memory.id).filter((id) => ours.includes(id)).sort().join();
    const all = [...ours].sort().join();
    const outside = [open.id, released.id].sort().join();
    assert((await seenBy('example-open')) === outside && (await seenBy(null)) === outside,
      "a session in another project, or in none, is not shown a private project's records — except a released one");
    assert((await seenBy('example-private')) === all && (await seenBy(undefined)) === all,
      "the project's own sessions see all of it, and so does everything that is not a session: arbitration, deduplication, pruning");
  } finally {
    restore('JARILO_PRIVATE_PROJECTS', savedDeclared);
    restore('JARILO_HOME', savedHome);
    if (created.length) await qdrant.delete(TEST_COLLECTION, { wait: true, points: created });
    rmSync(configHome, { recursive: true, force: true });
  }
}

// ── Private projects: what is written ───────────────────────────────

async function testPrivateProjectWrites() {
  console.log('\n[scope] Private projects: the project is written by code — on episodes, on pipeline facts, through an update, and on tool writes');

  const { runAsOwner } = await import('../../owner.js');
  const { consolidateSession } = await import('../../memory/consolidation.js');
  const { getRecentEpisodes } = await import('../../memory/store.js');
  const { projectNameFromPath } = await import('../../mcp/server-core.js');
  const as = <T>(owner: string, fn: () => Promise<T>): Promise<T> => runAsOwner(owner, fn);
  const savedDeclared = process.env.JARILO_PRIVATE_PROJECTS;
  const human = (content: string) => ({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content } });
  const says = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const tagsOf = async (id: string) =>
    (((await qdrant.retrieve(TEST_COLLECTION, { ids: [id], with_payload: true }))[0]?.payload as Record<string, unknown> | undefined)?.tags as string[] | undefined) ?? [];
  const mine = () => as('prw-ann', () => getMemoriesByTag('prwtest'));
  mkdirSync(join(process.env.JARILO_HOME!, 'state'), { recursive: true });
  const run = (project: string, facts: Array<{ content: string; tags: string[] }>) => as('prw-ann', () => processSession({
    sessionId: `prw-${project}-${Date.now()}`,
    transcriptPath: writeFixture(`prw-${project}.jsonl`, [human('How is the siskin index?'), says('Rebuilt.'), human('And the cache?'), says('Warm.')]),
    cwd: '/tmp/prwtest', project, enqueuedAt: new Date().toISOString(),
  }, {
    runExtraction: async () => ({ facts: facts.map((f) => ({ ...f, tier: 'mid' as const, importance: 0.6 })), episode: null }),
    runArbitration: async () => [],
  }));

  try {
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';

    // ── an episode knows which project's session it narrates ──
    const narrated = await as('prw-ann', () => consolidateSession({
      sessionId: 'prw-episode', memories: [], sessionSummary: 'Rebuilt the siskin index and warmed its cache.', project: 'example-private',
    }));
    const episodes = await as('prw-ann', () => getRecentEpisodes(5));
    assert(!!narrated.episodeId && episodes.find((e) => e.id === narrated.episodeId)?.project === 'example-private',
      'an episode records the project of its session, as a field');

    // ── the pipeline stamps the session's project on what it stores ──
    await run('example-open', [
      { content: 'The siskin index is rebuilt every night at two.', tags: ['prwtest'] },
      { content: 'The linnet exporter moved to the new cluster.', tags: ['prwtest', 'project:example-other'] },
    ]);
    const fromOpen = await mine();
    const untagged = fromOpen.find((m) => m.content.includes('siskin index is rebuilt'));
    const elsewhere = fromOpen.find((m) => m.content.includes('linnet exporter'));
    assert(untagged?.tags.includes('project:example-open') === true
      && elsewhere?.tags.includes('project:example-other') === true && elsewhere.tags.includes('project:example-open') === false,
      `a fact the model left untagged gets its session's project; one filed under another project stays there (${JSON.stringify(untagged?.tags)} / ${JSON.stringify(elsewhere?.tags)})`);
    await run('example-private', [{ content: 'The redpoll ledger was closed for the year.', tags: ['prwtest', 'project:example-other'] }]);
    const fromPrivate = (await mine()).find((m) => m.content.includes('redpoll ledger'));
    assert(fromPrivate?.tags.includes('project:example-private') === true && fromPrivate.tags.includes('project:example-other') === true,
      `in a private project's session even a fact filed elsewhere carries the private project too (${JSON.stringify(fromPrivate?.tags)})`);

    // ── an update onto a private record stays private ──
    const target = await as('prw-ann', () => storeMemory({
      content: 'The dunlin vault code is rotated monthly.', tier: 'mid', tags: ['prwtest', 'project:example-private'], sessionId: 's-prwtest', importance: 0.6,
    }));
    const updated = await as('prw-ann', () => arbitrate(
      [{ content: 'The dunlin vault code is rotated weekly.', tier: 'mid' as const, tags: ['prwtest', 'project:example-open'], importance: 0.6 }],
      async () => [{ index: 0, action: 'UPDATE' as const, targetId: target.id, content: 'The dunlin vault code is rotated weekly.' }],
    ));
    assert(updated.counts.update === 1 && updated.memories[0]?.tags.includes('project:example-private') === true,
      `an update onto a record of a private project keeps that project's tag, whichever session wrote it (${JSON.stringify(updated.memories[0]?.tags)})`);

    // ── a tool write in a private project's session ──
    const here = projectNameFromPath(process.cwd());
    process.env.JARILO_PRIVATE_PROJECTS = here;
    const saved = await as('prw-ann', () => callTool('memory_save', {
      content: 'The whinchat roster is kept on paper.', tier: 'mid', tags: ['prwtest', 'project:example-other'],
    }));
    const savedId = /^Memory saved: ([0-9a-f-]{36})/.exec(saved.text)?.[1] ?? '';
    assert(!!savedId && (await tagsOf(savedId)).includes(`project:${here}`) && (await tagsOf(savedId)).includes('project:example-other'),
      `a save made in a private project's session carries that project even when it names another (${JSON.stringify(await tagsOf(savedId))})`);
  } finally {
    if (savedDeclared === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
    else process.env.JARILO_PRIVATE_PROJECTS = savedDeclared;
    // Everything this owner has: facts, the episode, whatever the runs stored.
    const left = await qdrant.scroll(TEST_COLLECTION, {
      filter: { must: [{ key: 'owner', match: { value: 'prw-ann' } }] }, limit: 200, with_payload: false, with_vector: false,
    });
    if (left.points.length) await qdrant.delete(TEST_COLLECTION, { wait: true, points: left.points.map((p) => p.id) });
  }
}

// ── Private projects: what injection shows ──────────────────────────

async function testPrivateProjectInjection() {
  console.log("\n[scope] Private projects: injection keeps a private project's memory to its own sessions, and names a stalled goal without its text");

  const { runAsOwner } = await import('../../owner.js');
  const { consolidateSession } = await import('../../memory/consolidation.js');
  const as = <T>(owner: string, fn: () => Promise<T>): Promise<T> => runAsOwner(owner, fn);
  const savedDeclared = process.env.JARILO_PRIVATE_PROJECTS;
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const mk = (content: string, extra: Record<string, unknown>) => as('pri-ann', () => storeMemory({
    content, tier: 'mid', sessionId: 's-pritest', importance: 0.7, tags: [], ...extra,
  } as Parameters<typeof storeMemory>[0]));
  const bundleFor = (project: string | undefined) => as('pri-ann', () =>
    buildContextBundle('the curlew diary and the plover roster', 20, project, { consolidate: false, budgetBytes: 60_000 }));
  const holds = (bundle: { full: string; compact: string }, text: string) => bundle.full.includes(text) || bundle.compact.includes(text);

  try {
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';

    await mk('The curlew diary is written every evening before nine.', { tier: 'long', importance: 0.95, tags: ['project:example-private'] });
    await mk('The curlew diary has a locked appendix.', { tags: ['project:example-private'] });
    await mk('The plover roster is published on Fridays.', { tier: 'long', importance: 0.95, tags: ['project:example-open'] });
    await mk('The plover roster lists six volunteers.', { tags: ['project:example-open'] });
    const goal = await mk('Finish the curlew diary index by spring.', {
      tags: ['goal:active', 'project:example-private'], extraPayload: { createdAt: tenDaysAgo },
    });
    await as('pri-ann', () => consolidateSession({
      sessionId: 'pri-open', memories: [], sessionSummary: 'Sorted the plover roster and fixed two names.', project: 'example-open',
    }));
    await as('pri-ann', () => consolidateSession({
      sessionId: 'pri-private', memories: [], sessionSummary: 'Wrote three curlew diary entries about a hard week.', project: 'example-private',
    }));

    const elsewhere = await bundleFor('example-open');
    assert(!holds(elsewhere, 'written every evening') && !holds(elsewhere, 'locked appendix') && !holds(elsewhere, 'about a hard week')
      && !holds(elsewhere, 'Finish the curlew diary index'),
      "a session in another project is shown none of a private project's core memories, context, episodes or goal text");
    assert(holds(elsewhere, 'published on Fridays') && holds(elsewhere, 'lists six volunteers') && elsewhere.full.includes('Sorted the plover roster'),
      "and all of its own: the private project's records took none of its places");
    assert(elsewhere.full.includes('- [private] A goal in a private project — 10 days without progress (id: not shown here)')
      && elsewhere.compact.includes('A goal in a private project') && !elsewhere.full.includes(goal.id) && !elsewhere.compact.includes(goal.id),
      'a stalled goal of a private project is still on the board elsewhere, as a line without its text, its project, or an id that could be used on it');

    const own = await bundleFor('example-private');
    assert(holds(own, 'written every evening') && holds(own, 'locked appendix') && own.full.includes('about a hard week')
      && own.full.includes('Finish the curlew diary index by spring. (set:'),
      "the private project's own sessions are shown all of it, as before");

    const nowhere = await bundleFor(undefined);
    assert(!holds(nowhere, 'written every evening') && !holds(nowhere, 'about a hard week') && !nowhere.full.includes('Finish the curlew diary index'),
      'a session with no project is not shown it either');
  } finally {
    if (savedDeclared === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
    else process.env.JARILO_PRIVATE_PROJECTS = savedDeclared;
    const left = await qdrant.scroll(TEST_COLLECTION, {
      filter: { must: [{ key: 'owner', match: { value: 'pri-ann' } }] }, limit: 200, with_payload: false, with_vector: false,
    });
    if (left.points.length) await qdrant.delete(TEST_COLLECTION, { wait: true, points: left.points.map((p) => p.id) });
  }
}

// ── Private projects: the read tools ────────────────────────────────

async function testPrivateProjectTools() {
  console.log("\n[scope] Private projects: the read tools answer for the session's project");

  const { runAsOwner } = await import('../../owner.js');
  const { consolidateSession } = await import('../../memory/consolidation.js');
  const { projectNameFromPath } = await import('../../mcp/server-core.js');
  const as = <T>(owner: string, fn: () => Promise<T>): Promise<T> => runAsOwner(owner, fn);
  const savedDeclared = process.env.JARILO_PRIVATE_PROJECTS;
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const mk = (content: string, extra: Record<string, unknown>) => as('prt-ann', () => storeMemory({
    content, tier: 'mid', sessionId: 's-prttest', importance: 0.7, tags: [], ...extra,
  } as Parameters<typeof storeMemory>[0]));
  const tool = (name: string, args: Record<string, unknown>) => as('prt-ann', () => callTool(name, args));

  try {
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';
    await mk('The godwit ledger has a hidden second book.', {
      tags: ['project:example-private'], temporalRef: '2032-06-05', extraPayload: { lastAccessed: tenDaysAgo },
    });
    await mk('The godwit ledger is balanced every week.', {
      tags: ['project:example-open'], temporalRef: '2032-06-06', extraPayload: { lastAccessed: tenDaysAgo },
    });
    await as('prt-ann', () => consolidateSession({
      sessionId: 'prt-private', memories: [], sessionSummary: 'Went through the godwit ledger second book alone.', project: 'example-private',
    }));
    await as('prt-ann', () => consolidateSession({
      sessionId: 'prt-open', memories: [], sessionSummary: 'Balanced the godwit ledger for the week.', project: 'example-open',
    }));

    // Reflect first: it reports memories nothing has touched for a week, and a search touches what it returns.
    const reflected = await tool('memory_reflect', { scope: 'full' });
    assert(reflected.text.includes('balanced every week') && !reflected.text.includes('hidden second book'),
      "memory_reflect quotes none of a private project's memories to a session elsewhere");

    const searched = await tool('memory_search', { query: 'the godwit ledger' });
    const followed = await tool('memory_search', { query: 'the godwit ledger', followLinks: true });
    assert(searched.text.includes('balanced every week') && !searched.text.includes('hidden second book')
      && followed.text.includes('balanced every week') && !followed.text.includes('hidden second book')
      && !searched.text.includes('second book alone') && !followed.text.includes('second book alone'),
      'memory_search does not return them, with or without following links — and not the episode either');

    const episodes = await tool('memory_episodes', { query: 'going through the godwit ledger' });
    assert(episodes.text.includes('Balanced the godwit ledger') && !episodes.text.includes('second book alone'),
      'memory_episodes does not find a private project\'s session');

    const timeline = await tool('memory_timeline', { startDate: '2032-06-01', endDate: '2032-06-30' });
    assert(timeline.text.includes('balanced every week') && !timeline.text.includes('hidden second book'),
      'memory_timeline leaves them out of the range');

    const intuition = await tool('memory_intuition', { query: 'the godwit ledger' });
    assert(!intuition.isError && !intuition.text.includes('second book'), 'memory_intuition answers, and says nothing of them');

    // ── the project's own sessions ──
    const here = projectNameFromPath(process.cwd());
    process.env.JARILO_PRIVATE_PROJECTS = `example-private,${here}`;
    await mk('The godwit ledger key is kept in the desk.', { tags: [`project:${here}`] });
    const own = await tool('memory_search', { query: 'where is the godwit ledger key' });
    assert(own.text.includes('kept in the desk') && !own.text.includes('hidden second book'),
      "a session in a private project is shown its own records, and still not another private project's");
  } finally {
    if (savedDeclared === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
    else process.env.JARILO_PRIVATE_PROJECTS = savedDeclared;
    const left = await qdrant.scroll(TEST_COLLECTION, {
      filter: { must: [{ key: 'owner', match: { value: 'prt-ann' } }] }, limit: 200, with_payload: false, with_vector: false,
    });
    if (left.points.length) await qdrant.delete(TEST_COLLECTION, { wait: true, points: left.points.map((p) => p.id) });
  }
}

// ── Private projects: the operator's side ───────────────────────────

async function testPrivateProjectOperator() {
  console.log('\n[scope] Private projects: the operator releases a record, nothing unreleased is published, and the doctor reads the declaration');

  const { shareMemory } = await import('../../memory/team.js');
  const scope = await import('../../scope.js');
  const doctor = await import('../../ops/doctor.js');
  const savedDeclared = process.env.JARILO_PRIVATE_PROJECTS;
  const created: string[] = [];
  const mk = async (content: string, tier: 'mid' | 'long', tags: string[]) => {
    const memory = await storeMemory({ content, tier, tags, sessionId: 's-proptest', importance: 0.7 });
    created.push(memory.id);
    return memory;
  };
  const tagsOf = async (id: string) =>
    (((await qdrant.retrieve(TEST_COLLECTION, { ids: [id], with_payload: true }))[0]?.payload as Record<string, unknown> | undefined)?.tags as string[] | undefined) ?? [];
  const run = (args: string[]) => spawnSync('node', ['dist/ops/scope.js', ...args], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...childEnv(), JARILO_PRIVATE_PROJECTS: 'example-private' },
  });
  const errorOf = async (fn: () => Promise<unknown>): Promise<string> => {
    try { await fn(); return ''; } catch (err) { return err instanceof Error ? err.message : String(err); }
  };

  try {
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';
    const habit = await mk('The stonechat prefers reviews in the morning.', 'long', ['project:example-private']);
    const secret = await mk('The stonechat vault opens with the brass key.', 'mid', ['project:example-private']);
    const open = await mk('The stonechat feeder is filled on Sundays.', 'mid', ['project:example-open']);

    const summary = run([]);
    const listed = run(['list', 'example-private']);
    assert(summary.status === 0 && /example-private\s+2 record\(s\) and 0 episode\(s\) kept to its own sessions; 0 record\(s\) released/.test(summary.stdout),
      `npm run scope says what each private project keeps in (${summary.stdout.trim().slice(0, 90)})`);
    assert(listed.status === 0 && listed.stdout.indexOf(habit.id) !== -1 && listed.stdout.indexOf(habit.id) < listed.stdout.indexOf(secret.id)
      && !listed.stdout.includes(open.id),
      "and lists a project's records with their ids, long-tier first");

    // ── release, and take it back ──
    const released = run(['release', habit.id]);
    const query = await embed('when does the stonechat prefer reviews', 'query');
    const seenElsewhere = async () => (await searchByEmbedding(query, 10, 0, { visibleTo: 'example-open' })).some((r) => r.memory.id === habit.id);
    assert(released.status === 0 && (await tagsOf(habit.id)).includes(scope.RELEASED_TAG) && (await seenElsewhere()),
      `a released record is shown in another project's sessions (${released.stdout.trim().slice(0, 60)})`);
    const again = run(['release', habit.id]);
    const held = run(['hold', habit.id]);
    assert(again.stdout.includes('already released') && held.status === 0 && !(await tagsOf(habit.id)).includes(scope.RELEASED_TAG) && !(await seenElsewhere()),
      'releasing twice changes nothing, and hold takes it back');
    const notPrivate = run(['release', open.id]);
    const unknown = run(['release', randomUUID()]);
    assert(notPrivate.status === 1 && notPrivate.stderr.includes('not in a private project') && !(await tagsOf(open.id)).includes(scope.RELEASED_TAG)
      && unknown.status === 1 && unknown.stderr.includes('no record of yours'),
      'a record that is not in a private project is not tagged, and an id that is not a record is an error');

    // ── the team space is as far outside as a record can go ──
    const refused = await errorOf(() => shareMemory(secret.id));
    assert(refused.includes('private project') && !(await tagsOf(secret.id)).includes('sharedAs'),
      `an unreleased record of a private project is not published (${refused.slice(0, 50)})`);
    run(['release', secret.id]);
    const published = await shareMemory(secret.id);
    created.push(published.id);
    assert(published.status === 'published', 'once released it may be published like any other');

    // ── the doctor ──
    const readable = doctor.checkPrivateProjects();
    process.env.JARILO_PRIVATE_PROJECTS = 'not a project name!';
    const broken = doctor.checkPrivateProjects();
    assert(readable.level === 'ok' && readable.detail.startsWith('1 declared') && !readable.detail.includes('example-private')
      && broken.level === 'fail' && !!broken.remedy,
      'the doctor says how many are declared without naming them, and fails on a declaration it cannot read');
  } finally {
    if (savedDeclared === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
    else process.env.JARILO_PRIVATE_PROJECTS = savedDeclared;
    await qdrant.delete(TEST_COLLECTION, { wait: true, points: created });
  }
}

// ── Private projects: names and handles ─────────────────────────────

async function testPrivateProjectHandles() {
  console.log("\n[scope] Private projects: a session cannot name its way in, and an id is not a way in either");

  const { runAsOwner } = await import('../../owner.js');
  const as = <T>(owner: string, fn: () => Promise<T>): Promise<T> => runAsOwner(owner, fn);
  const savedDeclared = process.env.JARILO_PRIVATE_PROJECTS;
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const mk = (content: string, extra: Record<string, unknown>) => as('prh-ann', () => storeMemory({
    content, tier: 'mid', sessionId: 's-prhtest', importance: 0.7, tags: ['project:example-private'], ...extra,
  } as Parameters<typeof storeMemory>[0]));
  const tool = (name: string, args: Record<string, unknown>) => as('prh-ann', () => callTool(name, args));
  const payloadOf = async (id: string) =>
    ((await qdrant.retrieve(TEST_COLLECTION, { ids: [id], with_payload: true }))[0]?.payload as Record<string, unknown> | undefined);

  try {
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';
    await mk('The pipit ledger has a second key in the blue box.', { tier: 'long', importance: 0.95 });
    const quoted = await mk('The pipit ledger is closed on the last Friday.', {});
    const goal = await mk('Finish the pipit ledger audit by June.', {
      tags: ['goal:active', 'project:example-private'], extraPayload: { createdAt: tenDaysAgo },
    });

    // ── saying the project's name ──
    const named = await tool('memory_load', { currentTask: 'the pipit ledger', project: 'example-private' });
    const bundled = await tool('memory_load', { currentTask: 'the pipit ledger', project: 'example-private', format: 'bundle' });
    assert(!named.text.includes('blue box') && !named.text.includes('last Friday') && !named.text.includes('pipit ledger audit')
      && !bundled.text.includes('blue box') && !bundled.text.includes('last Friday') && !bundled.text.includes('pipit ledger audit'),
      "memory_load asked for a private project BY NAME, from a session elsewhere, shows none of it — in either format");
    assert(named.text.includes('A goal in a private project') && !named.text.includes(goal.id) && !bundled.text.includes(goal.id),
      'and the line that stands for its stalled goal carries no id');

    // ── an id is not a way in ──
    const forced = await tool('memory_goal', { goalId: goal.id, description: 'Overwritten from outside.', status: 'active' });
    assert(forced.isError && forced.text === 'No memory with that id in this project.' && (await payloadOf(goal.id))?.content === 'Finish the pipit ledger audit by June.',
      `memory_goal does not change a private project's goal from a session elsewhere, even given its id (${forced.text.slice(0, 50)})`);

    const alike = await tool('memory_save', { content: 'The pipit ledger is closed on the last Friday!', tier: 'mid', tags: ['project:example-open'] });
    assert(alike.text.startsWith('Memory saved: ') && !alike.text.includes(quoted.id) && !alike.text.includes('Near-duplicate'),
      `a save that reads like a private record is simply saved: no notice quoting that record, no offer to replace it (${alike.text.slice(0, 40)})`);

    const replacing = await tool('memory_save', {
      content: 'The pipit ledger is closed on the first Monday.', tier: 'mid', tags: ['project:example-open'], supersedes: [quoted.id],
    });
    assert(replacing.text.startsWith('Memory saved: ') && !replacing.text.includes(`superseded: ${quoted.id}`)
      && Number((await payloadOf(quoted.id))?.confidence) > 0,
      'and supersedes does not retire a private record from outside its project, whoever knows the id');
  } finally {
    if (savedDeclared === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
    else process.env.JARILO_PRIVATE_PROJECTS = savedDeclared;
    const left = await qdrant.scroll(TEST_COLLECTION, {
      filter: { must: [{ key: 'owner', match: { value: 'prh-ann' } }] }, limit: 200, with_payload: false, with_vector: false,
    });
    if (left.points.length) await qdrant.delete(TEST_COLLECTION, { wait: true, points: left.points.map((p) => p.id) });
  }
}

// ── Private projects: merges stay inside one domain ─────────────────

async function testPrivateProjectDomain() {
  console.log('\n[scope] Private projects: goals, pipeline goal updates, arbitration and deduplication stay inside one domain');

  const { runAsOwner } = await import('../../owner.js');
  const { consolidateSession } = await import('../../memory/consolidation.js');
  const { projectNameFromPath } = await import('../../mcp/server-core.js');
  const scope = await import('../../scope.js');
  const as = <T>(owner: string, fn: () => Promise<T>): Promise<T> => runAsOwner(owner, fn);
  const savedDeclared = process.env.JARILO_PRIVATE_PROJECTS;
  const here = projectNameFromPath(process.cwd());
  const human = (content: string) => ({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content } });
  const says = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const mk = (content: string, tags: string[]) => as('prd-ann', () => storeMemory({ content, tier: 'mid', tags, sessionId: 's-prdtest', importance: 0.7 }));
  const tool = (name: string, args: Record<string, unknown>) => as('prd-ann', () => callTool(name, args));
  const payloadOf = async (id: string) =>
    ((await qdrant.retrieve(TEST_COLLECTION, { ids: [id], with_payload: true }))[0]?.payload as Record<string, unknown> | undefined);
  mkdirSync(join(process.env.JARILO_HOME!, 'state'), { recursive: true });
  const extractionPromptFor = async (project: string, goalUpdates: Array<{ goalId: string; progress: string; status: 'active' }> = []) => {
    const prompts: string[] = [];
    await as('prd-ann', () => processSession({
      sessionId: `prd-${project}-${Date.now()}`,
      transcriptPath: writeFixture(`prd-${project}.jsonl`, [human('How is the dotterel work going?'), says('Slowly.'), human('What is next?'), says('The survey.')]),
      cwd: '/tmp/prdtest', project, enqueuedAt: new Date().toISOString(),
    }, {
      runExtraction: async (prompt: string) => { prompts.push(prompt); return { facts: [], episode: null, goalUpdates }; },
      runArbitration: async () => [],
    }));
    return prompts[0] ?? '';
  };

  try {
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';
    assert(scope.sameDomain('example-open', { tags: ['project:example-open'] }) && scope.sameDomain('example-open', { tags: [] })
      && !scope.sameDomain('example-open', { tags: ['project:example-private'] })
      && scope.sameDomain('example-private', { tags: ['project:example-private'] })
      && !scope.sameDomain('example-private', { tags: ['project:example-open'] }) && !scope.sameDomain('example-private', { tags: [] }),
      "a session merges only into what it may be shown, and a private project's session only into that project's own records");

    const hiddenGoal = await mk('Finish the dotterel survey by May.', ['goal:active', 'project:example-private']);
    const openGoal = await mk('Publish the dotterel atlas this year.', ['goal:active', 'project:example-open']);

    // ── a goal restated elsewhere is a new goal ──
    const restated = await tool('memory_goal', { description: 'Finish the dotterel survey by May!', status: 'active' });
    assert(!restated.isError && !restated.text.includes(hiddenGoal.id) && (await payloadOf(hiddenGoal.id))?.content === 'Finish the dotterel survey by May.'
      && restated.text.startsWith('Goal active:'),
      `a goal stated in another project is not folded into a private project's goal that reads the same (${restated.text.slice(0, 30)})`);

    // ── the extraction prompt, and what goalUpdates may touch ──
    const elsewhere = await extractionPromptFor('example-open', [{ goalId: hiddenGoal.id, progress: 'written from another project', status: 'active' }]);
    assert(elsewhere.includes('Publish the dotterel atlas') && !elsewhere.includes('Finish the dotterel survey by May.')
      && !String((await payloadOf(hiddenGoal.id))?.content).includes('written from another project'),
      "another project's extraction is not shown a private project's goal, and cannot record progress on it");
    const inside = await extractionPromptFor('example-private', [{ goalId: openGoal.id, progress: 'written from the private project', status: 'active' }]);
    assert(inside.includes('Finish the dotterel survey by May.') && !inside.includes('Publish the dotterel atlas')
      && !String((await payloadOf(openGoal.id))?.content).includes('written from the private project'),
      "a private project's extraction is offered that project's goals only, and cannot write its progress onto a public goal");

    // ── arbitration: the neighbours a model is shown ──
    await mk('The dotterel count was forty on the north ridge.', ['project:example-private']);
    await mk('The dotterel count was thirty on the south ridge.', ['project:example-open']);
    const shownTo = async (project: string) => {
      let prompt = '';
      await as('prd-ann', () => arbitrate(
        [{ content: 'The dotterel count was fifty on the east ridge.', tier: 'mid' as const, tags: [], importance: 0.6 }],
        async (p: string) => { prompt = p; return []; },
        project,
      ));
      return prompt;
    };
    const fromOpen = await shownTo('example-open');
    const fromPrivate = await shownTo('example-private');
    assert(fromOpen.includes('south ridge') && !fromOpen.includes('north ridge') && fromPrivate.includes('north ridge') && !fromPrivate.includes('south ridge'),
      "arbitration shows a session's facts the records of its own domain, and no others");

    // ── deduplication ──
    await mk('The dotterel nest map is kept in the red folder.', ['project:example-private']);
    const stated = await as('prd-ann', () => consolidateSession({
      sessionId: 'prd-dedup', visibleTo: 'example-open',
      memories: [{ content: 'The dotterel nest map is kept in the red folder!', tier: 'mid', tags: ['project:example-open'], importance: 0.6, origin: 'session' }],
    }));
    assert(stated.stored === 1, `a fact stated in one project is not dropped because a private project's record already says it (stored ${stated.stored})`);

    // ── from inside a private project ──
    process.env.JARILO_PRIVATE_PROJECTS = `example-private,${here}`;
    const inPrivate = await tool('memory_goal', { description: 'Publish the dotterel atlas this year.', status: 'active' });
    const byId = await tool('memory_goal', { goalId: openGoal.id, description: 'Overwritten from a private session.', status: 'active' });
    assert(!inPrivate.isError && !inPrivate.text.includes(openGoal.id) && byId.isError
      && (await payloadOf(openGoal.id))?.content === 'Publish the dotterel atlas this year.',
      "a goal stated in a private project's session is not folded into a public goal, and that session cannot change one by id");
  } finally {
    if (savedDeclared === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
    else process.env.JARILO_PRIVATE_PROJECTS = savedDeclared;
    const left = await qdrant.scroll(TEST_COLLECTION, {
      filter: { must: [{ key: 'owner', match: { value: 'prd-ann' } }] }, limit: 200, with_payload: false, with_vector: false,
    });
    if (left.points.length) await qdrant.delete(TEST_COLLECTION, { wait: true, points: left.points.map((p) => p.id) });
  }
}

// ── Private projects: which project a session is in, and names ──────

async function testPrivateProjectIdentity() {
  console.log("\n[scope] Private projects: a directory inside one is that project, and a released record does not carry its name");

  const { runAsOwner } = await import('../../owner.js');
  const { updateGoal } = await import('../../memory/goals.js');
  const { projectNameFromPath } = await import('../../mcp/server-core.js');
  const scope = await import('../../scope.js');
  const as = <T>(owner: string, fn: () => Promise<T>): Promise<T> => runAsOwner(owner, fn);
  const savedDeclared = process.env.JARILO_PRIVATE_PROJECTS;
  const human = (content: string) => ({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content } });
  const says = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const tagsOf = async (id: string) =>
    (((await qdrant.retrieve(TEST_COLLECTION, { ids: [id], with_payload: true }))[0]?.payload as Record<string, unknown> | undefined)?.tags as string[] | undefined) ?? [];
  mkdirSync(join(process.env.JARILO_HOME!, 'state'), { recursive: true });

  try {
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';

    // ── which project a directory is ──
    assert(scope.privateProjectAt('/srv/work/example-private') === 'example-private'
      && scope.privateProjectAt('/srv/work/Example-Private/notes/2031') === 'example-private'
      && scope.privateProjectAt('/srv/work/example-private-old') === undefined && scope.privateProjectAt(undefined) === undefined
      && projectNameFromPath('/srv/work/Example-Private/notes') === 'example-private'
      && projectNameFromPath('/srv/work/example-open/notes') === 'notes',
      "a directory inside a private project is that project, whatever its case; a name that merely starts the same is not");

    // ── a session queued from a subdirectory ──
    await as('pid-ann', () => processSession({
      sessionId: `pid-${Date.now()}`,
      transcriptPath: writeFixture('pid-sub.jsonl', [human('What did we decide about the wagtail notes?'), says('To keep them on paper.'), human('Good.'), says('Noted.')]),
      cwd: '/srv/work/Example-Private/notes', project: 'notes', enqueuedAt: new Date().toISOString(),
    }, {
      runExtraction: async () => ({ facts: [{ content: 'The wagtail notes are kept on paper.', tier: 'mid' as const, tags: ['pidtest'], importance: 0.6 }], episode: null }),
      runArbitration: async () => [],
    }));
    const fromSub = (await as('pid-ann', () => getMemoriesByTag('pidtest'))).find((m) => m.content.includes('wagtail notes are kept'));
    assert(fromSub?.tags.includes('project:example-private') === true && !fromSub.tags.includes('project:notes'),
      `what a session in a subdirectory of a private project leaves is that project's, not a project named after the subdirectory (${JSON.stringify(fromSub?.tags)})`);

    // ── a released record, seen from elsewhere ──
    const general = await as('pid-ann', () => storeMemory({
      content: 'The wagtail prefers short written summaries.', tier: 'long', tags: ['project:example-private', 'habit'], sessionId: 's-pidtest', importance: 0.95,
    }));
    await qdrant.setPayload(TEST_COLLECTION, { points: [general.id], payload: { tags: ['project:example-private', 'habit', scope.RELEASED_TAG] }, wait: true });
    const bundle = await as('pid-ann', () =>
      buildContextBundle('how does the wagtail like its summaries', 20, 'example-open', { consolidate: false, budgetBytes: 60_000 }));
    const injected = bundle.full.split('\n').find((l) => l.includes('prefers short written summaries')) ?? '';
    const searched = await as('pid-ann', () => callTool('memory_search', { query: 'how does the wagtail like its summaries' }));
    const listed = searched.text.split('\n').find((l) => l.includes('prefers short written summaries')) ?? '';
    assert(injected.includes('habit') && !injected.includes('example-private') && !injected.includes('scope:')
      && listed.includes('habit') && !listed.includes('example-private') && !listed.includes('scope:'),
      `a released record is shown elsewhere with its own tags, and without its project's name or the release mark (${injected.slice(0, 80)} / ${listed.slice(0, 80)})`);

    // ── a goal that is rewritten is not released any more ──
    const goal = await as('pid-ann', () => storeMemory({
      content: 'Sort the wagtail notes by year.', tier: 'mid', tags: ['goal:active', 'project:example-private'], sessionId: 's-pidtest', importance: 0.7,
    }));
    await qdrant.setPayload(TEST_COLLECTION, { points: [goal.id], payload: { tags: ['goal:active', 'project:example-private', scope.RELEASED_TAG] }, wait: true });
    await as('pid-ann', () => updateGoal({ goalId: goal.id, status: 'active', description: 'Sort the wagtail notes by year and by place.' }));
    const goalTags = await tagsOf(goal.id);
    assert(!goalTags.includes(scope.RELEASED_TAG) && goalTags.includes('project:example-private') && goalTags.includes('goal:active'),
      `a goal updated in place keeps its project and loses the release (${JSON.stringify(goalTags)})`);
  } finally {
    if (savedDeclared === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
    else process.env.JARILO_PRIVATE_PROJECTS = savedDeclared;
    const left = await qdrant.scroll(TEST_COLLECTION, {
      filter: { must: [{ key: 'owner', match: { value: 'pid-ann' } }] }, limit: 200, with_payload: false, with_vector: false,
    });
    if (left.points.length) await qdrant.delete(TEST_COLLECTION, { wait: true, points: left.points.map((p) => p.id) });
  }
}
