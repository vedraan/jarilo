// Ownership loose ends, the pipeline run as its owner, identities, and a host several people use.

import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { storeMemory, getMemoriesByTag } from '../../memory/store.js';
import { embed } from '../../memory/embeddings.js';
import type { TestKit } from '../pipeline.test.js';

// Taken from the kit when the part runs, so the tests below read as they did in pipeline.test.ts.
let qdrant: TestKit['qdrant'];
let TEST_COLLECTION: TestKit['TEST_COLLECTION'];
let callTool: TestKit['callTool'];
let assert: TestKit['assert'];
let writeFixture: TestKit['writeFixture'];
let childEnv: TestKit['childEnv'];
let LOG_TAG: TestKit['LOG_TAG'];

export default async function (kit: TestKit): Promise<void> {
  ({ qdrant, TEST_COLLECTION, callTool, assert, writeFixture, childEnv, LOG_TAG } = kit);

  await testOwnershipLooseEnds();
  await testGoalDoor();
  await testPipelineOwners();
  await testIdentities();
  await testSharedHost();
}

// ── Ownership: what a second review found ───────────────────────────

async function testOwnershipLooseEnds() {
  console.log('\n[owners] Loose ends: supersede links, the team space and records with no owner, an id that only published');

  const { runAsOwner, TEAM_OWNER } = await import('../../owner.js');
  const { db } = await import('../../memory/db.js');
  const { getOutgoingLinks, getIncomingLinks } = await import('../../cache/redis.js');
  const { teamRecords } = await import('../../ops/team.js');
  const identity = await import('../../identity.js');
  const as = <T>(owner: string, fn: () => Promise<T>): Promise<T> => runAsOwner(owner, fn);
  const payloadOf = async (id: string) =>
    ((await qdrant.retrieve(TEST_COLLECTION, { ids: [id], with_payload: true }))[0]?.payload as Record<string, unknown> | undefined);
  const created: string[] = [];
  const store = async (owner: string, content: string, extra: Record<string, unknown> = {}) => {
    const memory = await as(owner, () => storeMemory({
      content, tier: 'mid', tags: ['project:loosetest'], sessionId: 's-loosetest', importance: 0.7, ...extra,
    } as Parameters<typeof storeMemory>[0]));
    created.push(memory.id);
    return memory;
  };
  const savedIdOf = (text: string) => /^Memory saved: ([0-9a-f-]{36})/.exec(text)?.[1] ?? '';
  const home = mkdtempSync(join(tmpdir(), 'jarilo-loose-'));
  const users = (args: string[]) =>
    spawnSync('node', ['dist/ops/users.js', ...args], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...childEnv(), JARILO_HOME: home } });

  try {
    // ── supersedes: only the caller's own is replaced, and only it is linked ──
    const mine = await store('lse-ann', 'The osprey queue retries three times.');
    const theirs = await store('lse-bob', 'The osprey queue is drained at midnight.');
    const shared = await store(TEAM_OWNER, 'The osprey queue has two partitions.',
      { extraPayload: { publishedBy: 'lse-bob', publishedAt: new Date().toISOString() } });
    const saved = await as('lse-ann', () => callTool('memory_save', {
      content: 'The osprey queue retries five times, with backoff.', tier: 'mid', tags: ['project:loosetest'],
      supersedes: [mine.id, theirs.id, shared.id, mine.id],
    }));
    const newId = savedIdOf(saved.text);
    if (newId) created.push(newId);
    assert(!!newId && (await payloadOf(mine.id))?.confidence === 0
      && Number((await payloadOf(theirs.id))?.confidence) > 0 && Number((await payloadOf(shared.id))?.confidence) > 0,
      `supersedes replaces the caller's own memory and leaves the others as they were (${saved.text.slice(0, 40)})`);
    const out = async (id: string) => (await getOutgoingLinks(id)).length;
    const counts = [await out(mine.id), await out(theirs.id), await out(shared.id), (await getIncomingLinks(newId)).length];
    assert(counts.join() === '1,0,0,1',
      `a link is written for that one, once: none onto another person's memory or a team record (${counts.join()})`);
    const tooMany = await as('lse-ann', () => callTool('memory_save', {
      content: 'The osprey queue has a dead-letter topic.', tier: 'mid', tags: ['project:loosetest'], supersedes: Array(101).fill(mine.id),
    })).then((result) => {
      const id = savedIdOf(result.text);
      if (id) created.push(id);
      return result.isError;
    }, () => true);
    assert(tooMany, 'a supersedes list of more than a hundred ids is refused, and nothing is written');

    // ── a record with no owner is the single user's, never the team space's ──
    const unownedId = randomUUID();
    created.push(unownedId);
    const now = new Date().toISOString();
    await qdrant.upsert(TEST_COLLECTION, {
      wait: true,
      points: [{
        id: unownedId,
        vector: await embed('The osprey queue predates owners.', 'document'),
        payload: {
          content: 'The osprey queue predates owners.', tier: 'mid', importance: 0.7,
          createdAt: now, lastAccessed: now, accessCount: 0, tags: ['project:loosetest'],
          sessionId: 'lse-unowned', supersedes: [], confidence: 0.8, kind: 'fact',
        },
      }],
    });
    const asTeam = await as(TEAM_OWNER, () => db.retrieve({ ids: [unownedId], with_payload: false }));
    const asSelf = await db.retrieve({ ids: [unownedId], with_payload: false });
    assert(asTeam.length === 0 && asSelf.length === 1 && !(await teamRecords()).some((r) => r.id === unownedId),
      "outside strict mode a record with no owner is still the single user's, and is not in the team space");

    // ── the pipeline marks the team's copy before the source ──
    const extractSource = readFileSync(new URL('../../pipeline/extract.ts', import.meta.url).pathname, 'utf8');
    const follows = extractSource.indexOf("await followPublished(demote.map(String), 'external')");
    const demotes = extractSource.indexOf("await db.setPayload({ points: demote, payload: { origin: 'external' } })");
    assert(follows !== -1 && demotes !== -1 && follows < demotes,
      'a demoted save marks its published copy first: if that fails the source is still `tool`, and the next run does both');

    // ── an id whose own memories are gone but whose publications remain ──
    await store(TEAM_OWNER, 'The osprey queue was sized by a contractor.',
      { extraPayload: { publishedBy: 'lse-gone', publishedAt: new Date().toISOString() } });
    const refused = users(['add', 'lse-gone']);
    assert(refused.status === 1 && refused.stderr.includes('already in the store') && identity.loadUsers(home).length === 0,
      `an id that owns nothing but still has publications is not handed to a new user either (exit ${refused.status})`);
    const optionFirst = users(['add', '--inherit', 'lse-gone']);
    assert(optionFirst.status === 2 && optionFirst.stderr.includes('The id comes first') && identity.loadUsers(home).length === 0,
      `and an option where the id belongs is a usage error, not a user called "--inherit" (exit ${optionFirst.status})`);
  } finally {
    await qdrant.delete(TEST_COLLECTION, { wait: true, points: created });
    rmSync(home, { recursive: true, force: true });
  }
}

// ── Goals have one door; a save says what it replaced ───────────────

async function testGoalDoor() {
  console.log('\n[goals] One door: memory_save and memory_consolidate do not mint goals, and a save reports only what it replaced');

  const { runAsOwner } = await import('../../owner.js');
  const as = <T>(owner: string, fn: () => Promise<T>): Promise<T> => runAsOwner(owner, fn);
  const tagsOf = async (id: string) =>
    (((await qdrant.retrieve(TEST_COLLECTION, { ids: [id], with_payload: true }))[0]?.payload as Record<string, unknown> | undefined)?.tags as string[] | undefined) ?? [];
  const idOf = (text: string) => /^Memory saved: ([0-9a-f-]{36})/.exec(text)?.[1] ?? '';

  try {
    const saved = await as('gdr-ann', () => callTool('memory_save', {
      content: 'Ship the wheatear exporter by the end of the quarter.', tier: 'mid', tags: ['goal:active', 'project:goaldoor'],
    }));
    const savedTags = await tagsOf(idOf(saved.text));
    assert(saved.text.startsWith('Memory saved: ') && saved.text.includes('memory_goal')
      && savedTags.includes('project:goaldoor') && !savedTags.some((t) => t.startsWith('goal:')),
      `memory_save stores the memory without the goal tag and says which tool sets a goal (${JSON.stringify(savedTags)})`);

    await as('gdr-ann', () => callTool('memory_consolidate', {
      sessionId: 'gdr-session',
      memories: [{ content: 'Retire the wheatear importer next month.', tier: 'mid', tags: ['goal:active', 'project:goaldoor'] }],
    }));
    const consolidated = (await as('gdr-ann', () => getMemoriesByTag('project:goaldoor'))).find((m) => m.content.includes('wheatear importer'));
    assert(!!consolidated && !consolidated.tags.some((t) => t.startsWith('goal:')),
      `memory_consolidate does the same (${JSON.stringify(consolidated?.tags)})`);
    assert((await as('gdr-ann', () => getMemoriesByTag('goal:active'))).length === 0, 'so neither tool has put a goal on the board');

    const mine = await as('gdr-ann', () => storeMemory({
      content: 'The wheatear exporter writes parquet.', tier: 'mid', tags: ['project:goaldoor'], sessionId: 's-goaldoor', importance: 0.6,
    }));
    const theirs = await as('gdr-bob', () => storeMemory({
      content: 'The wheatear exporter is owned by the data team.', tier: 'mid', tags: ['project:goaldoor'], sessionId: 's-goaldoor', importance: 0.6,
    }));
    const replacing = await as('gdr-ann', () => callTool('memory_save', {
      content: 'The wheatear exporter writes parquet and a manifest.', tier: 'mid', tags: ['project:goaldoor'], supersedes: [mine.id, theirs.id],
    }));
    assert(replacing.text.includes(`superseded: ${mine.id}`) && !replacing.text.includes(theirs.id) && replacing.text.includes('1 named id(s) were not replaced'),
      `a save reports the ids it replaced, and that it passed one by (${replacing.text.slice(50, 170)})`);
  } finally {
    for (const owner of ['gdr-ann', 'gdr-bob']) {
      const left = await qdrant.scroll(TEST_COLLECTION, {
        filter: { must: [{ key: 'owner', match: { value: owner } }] }, limit: 200, with_payload: false, with_vector: false,
      });
      if (left.points.length) await qdrant.delete(TEST_COLLECTION, { wait: true, points: left.points.map((p) => p.id) });
    }
  }
}

// ── The pipeline runs each session as its owner ─────────────────────

async function testPipelineOwners() {
  console.log('\n[owners] Pipeline: each session is extracted as its owner, in a store several people share');

  const { db } = await import('../../memory/db.js');
  const { runAsOwner, configuredOwner } = await import('../../owner.js');
  const home = mkdtempSync(join(tmpdir(), 'jarilo-pipeowners-'));
  mkdirSync(join(home, 'queue'), { recursive: true });

  // Stands in for `claude -p`: which fact comes back depends on the transcript.
  const fact = (content: string) =>
    `{"facts":[{"content":"${content}","tier":"mid","tags":["project:pipeowners"],"importance":0.6}],"episode":null}`;
  const fakeModel = join(home, 'fake-model.sh');
  writeFileSync(fakeModel, [
    '#!/bin/sh',
    'prompt=$(cat)',
    'case "$prompt" in',
    `  *'"verdicts"'*) printf '%s\\n' '{"verdicts":[]}' ;;`,
    `  *saffron*) printf '%s\\n' '${fact('The saffron ledger is kept in the blue cabinet.')}' ;;`,
    `  *indigo*) printf '%s\\n' '${fact('The indigo ledger is kept in the green cabinet.')}' ;;`,
    `  *) printf '%s\\n' '${fact('The crimson ledger is kept in the grey cabinet.')}' ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });

  const enqueue = (sessionId: string, subject: string, owner?: string) => {
    const transcriptPath = writeFixture(`${sessionId}.jsonl`, [
      { type: 'user', message: { role: 'user', content: `Where is the ${subject} ledger kept?` } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'In its cabinet.' }] } },
      { type: 'user', message: { role: 'user', content: 'Remember that.' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } },
    ]);
    writeFileSync(join(home, 'queue', `${sessionId}.json`), JSON.stringify({
      sessionId, transcriptPath, cwd: 'gateway:pipeowners', project: 'pipeowners',
      enqueuedAt: new Date().toISOString(), ...(owner ? { owner } : {}),
    }));
  };
  // The real extractor, as a process, in STRICT mode: nothing may run outside an owner's scope.
  const extract = (args: string[]) => spawnSync('node', ['dist/pipeline/extract.js', ...args], {
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      ...process.env,
      ...childEnv(), JARILO_HOME: home, JARILO_EXTRACT_CMD: fakeModel,
      JARILO_REQUIRE_OWNER_CONTEXT: '1', JARILO_LOG_SOURCE: `${LOG_TAG}.pipeowners-test`,
    },
  });
  const runLog = (): string => {
    try { return readFileSync(join(home, 'pipeline.log'), 'utf8'); } catch { return ''; }
  };
  const stored = async () => (await qdrant.scroll(TEST_COLLECTION, {
    filter: { must: [{ key: 'tags', match: { value: 'project:pipeowners' } }] }, with_payload: true, limit: 50,
  })).points.map((p) => ({ id: p.id, ...(p.payload as { content: string; owner?: string }) }));

  try {
    enqueue('pipeowners-ann-0001', 'saffron', 'ann');
    enqueue('pipeowners-bob-0001', 'indigo', 'bob');
    enqueue('pipeowners-host-0001', 'crimson');
    const annRun = extract(['--session', 'pipeowners-ann-0001']);
    const bobRun = extract(['--session', 'pipeowners-bob-0001']);
    const hostRun = extract(['--session', 'pipeowners-host-0001']);

    assert(annRun.status === 0 && /run session=pipeowners-ann-0001 status=stored .* owner=ann/.test(runLog()),
      `a session queued for ann is extracted in strict mode, and the run line says whose it was (exit ${annRun.status}; ${runLog().split('\n').filter((l) => l.includes('ann-0001')).pop()?.slice(25, 150)})`);
    assert(bobRun.status === 0 && hostRun.status === 0, `so are bob's and one with no owner (exit ${bobRun.status}, ${hostRun.status})`);

    const records = await stored();
    const ownersOf = (word: string) => records.filter((r) => r.content.includes(word)).map((r) => r.owner);
    assert(ownersOf('saffron').length === 1 && ownersOf('saffron')[0] === 'ann', `ann's fact is stored as ann's (got ${JSON.stringify(ownersOf('saffron'))})`);
    assert(ownersOf('indigo').length === 1 && ownersOf('indigo')[0] === 'bob', `bob's fact is stored as bob's (got ${JSON.stringify(ownersOf('indigo'))})`);
    assert(ownersOf('crimson').length === 1 && ownersOf('crimson')[0] === configuredOwner(),
      `an entry with no owner runs as the owner the installation is configured as (got ${JSON.stringify(ownersOf('crimson'))})`);

    const annSees = await runAsOwner('ann', () => getMemoriesByTag('project:pipeowners'));
    assert(annSees.some((m) => m.content.includes('saffron')) && !annSees.some((m) => m.content.includes('indigo') || m.content.includes('crimson')),
      "read back as ann: her session's fact, and nobody else's");

    // ── maintenance, once per owner ──
    const owners = await db.listOwners();
    assert(['ann', 'bob', configuredOwner()].every((owner) => owners.includes(owner)),
      `every owner with a record is listed for maintenance (got ${owners.join(', ')})`);
    const sweep = extract(['--sweep']);
    const logged = readFileSync(process.env.JARILO_LOG!, 'utf8').split('\n').filter((l) => l.includes('pipeowners-test'));
    assert(sweep.status === 0 && logged.length > 0
      && !logged.some((l) => l.includes('maintenance on sweep failed') || l.includes('no owner in scope')),
      `the sweep's promotion and pruning run inside each owner's scope: nothing ran outside one (exit ${sweep.status})`);

    // ── an owner that cannot be one ──
    enqueue('pipeowners-bad-0001', 'saffron', 'not a valid owner!');
    const badRun = extract(['--session', 'pipeowners-bad-0001']);
    assert(badRun.status === 1 && /run session=pipeowners-bad-0001 status=failed error=invalid-owner/.test(runLog())
      && !existsSync(join(home, 'queue', 'pipeowners-bad-0001.json')),
      `an entry naming an invalid owner fails once and is dropped, not retried for ever (exit ${badRun.status})`);

    const ids = (await stored()).map((r) => r.id);
    if (ids.length) await qdrant.delete(TEST_COLLECTION, { wait: true, points: ids });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// ── Identities: a token says who is calling ─────────────────────────

async function testIdentities() {
  console.log('\n[identity] Identities: per-user tokens, hashed, each mapped to an owner');

  const identity = await import('../../identity.js');
  const { configuredOwner } = await import('../../owner.js');
  const home = mkdtempSync(join(tmpdir(), 'jarilo-users-'));
  const file = identity.usersFile(home);
  const savedOperator = process.env.JARILO_GATEWAY_TOKEN;
  process.env.JARILO_GATEWAY_TOKEN = 'operator-token-for-this-test';
  const throws = (fn: () => unknown): string => {
    try { fn(); return ''; } catch (err) { return err instanceof Error ? err.message : String(err); }
  };

  try {
    // ── nobody on record: the single-user case ──
    assert(identity.loadUsers(home).length === 0 && !identity.multiUser(home), 'no users file means no users');
    const operator = identity.authenticate('operator-token-for-this-test', home);
    assert(operator?.owner === configuredOwner() && operator.admin && operator.via === 'operator',
      `the operator's token is the configured owner, and an admin (got ${JSON.stringify(operator)})`);
    assert(identity.authenticate('', home) === null && identity.authenticate('not-a-token', home) === null,
      'an empty or unknown token is nobody');

    // ── issuing a token ──
    const ann = identity.addUser('ann', {}, home);
    assert(/^jrl_[0-9a-f]{48}$/.test(ann.token), `a token is 192 random bits behind a prefix (got ${ann.token.slice(0, 8)}…)`);
    const onDisk = readFileSync(file, 'utf8');
    assert(!onDisk.includes(ann.token) && onDisk.includes(createHash('sha256').update(ann.token).digest('hex')),
      'the file holds the hash of the token, never the token');
    assert((statSync(file).mode & 0o777) === 0o600, `the users file is readable by its owner only (mode ${(statSync(file).mode & 0o777).toString(8)})`);
    assert(identity.multiUser(home), 'with a user on record this is a gateway for several people');

    const asAnn = identity.authenticate(ann.token, home);
    assert(asAnn?.owner === 'ann' && asAnn.admin === false && asAnn.via === 'user', "a user's token is that user, and not an admin");
    const bob = identity.addUser('bob@example.com', { admin: true }, home);
    assert(identity.authenticate(bob.token, home)?.admin === true && identity.authenticate(bob.token, home)?.owner === 'bob@example.com',
      'an admin is marked as one');
    assert(identity.authenticate('operator-token-for-this-test', home)?.via === 'operator',
      "the operator's token still works beside user tokens");

    // ── ids that may not be users ──
    assert(throws(() => identity.addUser('ann', {}, home)).includes('already exists'), 'an id is issued once');
    assert(throws(() => identity.addUser('@team', {}, home)) !== '' && throws(() => identity.addUser('two words', {}, home)) !== ''
      && throws(() => identity.addUser('', {}, home)) !== '', 'a reserved, malformed or empty id is refused');
    assert(throws(() => identity.addUser(configuredOwner(), {}, home)).includes("operator's memory"),
      "the operator's own owner id cannot be issued to a user");

    // ── rotating and revoking ──
    const rotated = identity.rotateUser('ann', home);
    assert(identity.authenticate(ann.token, home) === null && identity.authenticate(rotated, home)?.owner === 'ann',
      'after a rotation the old token is nobody and the new one is the user');
    assert(identity.revokeUser('ann', home) && identity.authenticate(rotated, home) === null && !identity.revokeUser('ann', home),
      'a revoked user is nobody; revoking twice reports there was nobody to revoke');

    // ── a change made by another process is seen without a restart ──
    const carol = createHash('sha256').update('carol-token').digest('hex');
    const now = JSON.parse(readFileSync(file, 'utf8')) as { users: unknown[] };
    writeFileSync(file, JSON.stringify({ users: [...now.users, { id: 'carol', tokenHash: carol, admin: false, createdAt: '2026-01-01T00:00:00.000Z' }] }));
    assert(identity.authenticate('carol-token', home)?.owner === 'carol', 'a user added by another process is recognised at once');

    // ── a broken file locks users out, and not the operator ──
    writeFileSync(file, '{ not json');
    assert(identity.authenticate(bob.token, home) === null && identity.authenticate('operator-token-for-this-test', home)?.via === 'operator',
      "an unreadable users file lets no user in, and still lets the operator in");
    assert(throws(() => identity.loadUsers(home)).includes('not valid JSON'), 'and reading it is an error, not an empty list');

    // ── the command ──
    rmSync(file, { force: true });
    const env = { ...process.env, ...childEnv(), JARILO_HOME: home };
    const added = spawnSync('node', ['dist/ops/users.js', 'add', 'dana', '--admin'], { encoding: 'utf8', env });
    const issued = /jrl_[0-9a-f]{48}/.exec(added.stdout)?.[0] ?? '';
    assert(added.status === 0 && !!issued && identity.authenticate(issued, home)?.owner === 'dana' && identity.authenticate(issued, home)?.admin === true,
      `npm run user -- add issues a working token (exit ${added.status})`);
    const listed = spawnSync('node', ['dist/ops/users.js', 'list'], { encoding: 'utf8', env });
    assert(listed.stdout.includes('dana') && listed.stdout.includes('(admin)') && !listed.stdout.includes(issued),
      'list names the users and never shows a token');
    const refused = spawnSync('node', ['dist/ops/users.js', 'add', '@team'], { encoding: 'utf8', env });
    assert(refused.status === 1 && refused.stderr.includes('not a valid user id'), 'a refused id exits 1 and says why');
  } finally {
    if (savedOperator === undefined) delete process.env.JARILO_GATEWAY_TOKEN;
    else process.env.JARILO_GATEWAY_TOKEN = savedOperator;
    rmSync(home, { recursive: true, force: true });
  }
}

// ── A host several people use, outside the gateway ──────────────────

async function testSharedHost() {
  console.log('\n[shared] Users on record: the extractor and purge are strict on their own, and an id that owns memories is not handed out again');

  const { runAsOwner, configuredOwner } = await import('../../owner.js');
  const identity = await import('../../identity.js');
  const shared = mkdtempSync(join(tmpdir(), 'jarilo-shared-'));
  const single = mkdtempSync(join(tmpdir(), 'jarilo-single-'));
  const run = (script: string, args: string[], env: Record<string, string> = {}) =>
    spawnSync('node', [script, ...args], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...childEnv(), ...env } });
  const ownerOf = async (id: string) =>
    ((await qdrant.retrieve(TEST_COLLECTION, { ids: [id], with_payload: true }))[0]?.payload as Record<string, unknown> | undefined)?.owner;
  const usersOn = (home: string) => identity.loadUsers(home).map((u) => u.id).join(',');
  const unownedId = randomUUID();
  const created: string[] = [unownedId];

  try {
    identity.addUser('shr-ann', {}, shared);

    // ── a record with no owner, and two sweeps nobody set a variable for ──
    const now = new Date().toISOString();
    await qdrant.upsert(TEST_COLLECTION, {
      wait: true,
      points: [{
        id: unownedId,
        vector: await embed('The cobalt ledger with no owner sits in the hall.', 'document'),
        payload: {
          content: 'The cobalt ledger with no owner sits in the hall.', tier: 'mid', importance: 0.7,
          createdAt: now, lastAccessed: now, accessCount: 0, tags: ['project:sharedhost'],
          sessionId: 'shr-unowned', supersedes: [], confidence: 0.8, kind: 'fact',
        },
      }],
    });
    const strictSweep = run('dist/pipeline/extract.js', ['--sweep'], { JARILO_HOME: shared, JARILO_LOG_SOURCE: `${LOG_TAG}.sharedhost` });
    assert(strictSweep.status === 0 && (await ownerOf(unownedId)) === undefined,
      `with users on record, a sweep with no gateway above it is strict by itself: a record with no owner is not handed to the operator (exit ${strictSweep.status})`);
    const plainSweep = run('dist/pipeline/extract.js', ['--sweep'], { JARILO_HOME: single, JARILO_LOG_SOURCE: `${LOG_TAG}.sharedhost` });
    assert(plainSweep.status === 0 && (await ownerOf(unownedId)) === configuredOwner(),
      `and with none it is what it was: the same record becomes the operator's (exit ${plainSweep.status}, owner ${String(await ownerOf(unownedId))})`);

    const unsaid = run('dist/ops/purge.js', ['--session', 'shr-unowned'], { JARILO_HOME: shared });
    assert(unsaid.status === 2 && unsaid.stderr.includes('say whose records with --owner'),
      `purge, typed in a shell where nobody set the variable, still refuses to guess whose records are meant (exit ${unsaid.status})`);

    // ── an id that already owns memories ──
    const left = await runAsOwner('shr-erin', () => storeMemory({
      content: 'The cobalt ledger is audited every March.', tier: 'mid', tags: ['project:sharedhost'], sessionId: 's-sharedhost', importance: 0.7,
    }));
    created.push(left.id);
    const refused = run('dist/ops/users.js', ['add', 'shr-erin'], { JARILO_HOME: shared });
    assert(refused.status === 1 && refused.stderr.includes('already in the store') && usersOn(shared) === 'shr-ann',
      `an id that already owns memories is not handed to a new user (exit ${refused.status})`);
    const inherited = run('dist/ops/users.js', ['add', 'shr-erin', '--inherit'], { JARILO_HOME: shared });
    assert(inherited.status === 0 && /jrl_[0-9a-f]{48}/.test(inherited.stdout) && usersOn(shared) === 'shr-ann,shr-erin',
      `unless the operator says the memories are theirs to have (exit ${inherited.status})`);
    const fresh = run('dist/ops/users.js', ['add', 'shr-frank'], { JARILO_HOME: shared });
    assert(fresh.status === 0 && usersOn(shared) === 'shr-ann,shr-erin,shr-frank', `an id that owns nothing is added as before (exit ${fresh.status})`);

    // ── a store that cannot be asked ──
    const down = { JARILO_HOME: shared, QDRANT_URL: 'http://127.0.0.1:1' };
    const unasked = run('dist/ops/users.js', ['add', 'shr-gina'], down);
    assert(unasked.status === 1 && unasked.stderr.includes('Could not ask the store') && !usersOn(shared).includes('shr-gina'),
      `when the store cannot be asked the user is not added, and the message says how to go on (exit ${unasked.status})`);
    const skipped = run('dist/ops/users.js', ['add', 'shr-gina', '--inherit'], down);
    const invalid = run('dist/ops/users.js', ['add', '@team'], down);
    assert(skipped.status === 0 && usersOn(shared).endsWith('shr-gina') && invalid.status === 1 && invalid.stderr.includes('not a valid user id'),
      `--inherit skips the question, and an id that could never be added is refused for its own reason first (exit ${skipped.status}, ${invalid.status})`);
  } finally {
    await qdrant.delete(TEST_COLLECTION, { wait: true, points: created });
    rmSync(shared, { recursive: true, force: true });
    rmSync(single, { recursive: true, force: true });
  }
}
