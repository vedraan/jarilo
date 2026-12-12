// The client installer, purge, and reads that have to return the whole store.
//
// testWholeStoreReads asserts that the store holds a long-tier record and stores none itself. In a full
// run 11-origins and earlier parts leave some; the two files between leave none, and one file for all of
// it would be far too long. So this part fails that one assertion when it runs alone.

import { mkdtempSync, readFileSync, mkdirSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { storeMemory, getMemoriesByTag, storeEpisode } from '../../memory/store.js';
import { embed } from '../../memory/embeddings.js';
import { EMBEDDING_DIM } from '../../types/memory.js';
import type { TestKit } from '../pipeline.test.js';

// Taken from the kit when the part runs, so the tests below read as they did in pipeline.test.ts.
let startStubGateway: TestKit['startStubGateway'];
let assert: TestKit['assert'];
let makeGatewayHome: TestKit['makeGatewayHome'];
let writeFixture: TestKit['writeFixture'];
let qdrant: TestKit['qdrant'];
let TEST_COLLECTION: TestKit['TEST_COLLECTION'];
let childEnv: TestKit['childEnv'];
let hookEnv: TestKit['hookEnv'];

export default async function (kit: TestKit): Promise<void> {
  ({
    startStubGateway, assert, makeGatewayHome, writeFixture, qdrant, TEST_COLLECTION, childEnv,
    hookEnv,
  } = kit);

  await testClientInstaller();
  await testPurge();
  await testWholeStoreReads();
}

// ── The client installer: a machine that uses somebody else's gateway ──

async function testClientInstaller() {
  console.log('\n[client] Client installer: gateway hooks for a teammate\'s machine, and nothing that needs the token');

  const installer = new URL('../../hooks/install-client.sh', import.meta.url).pathname;
  const repoRoot = new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
  const tmp = mkdtempSync(join(tmpdir(), 'jarilo-client-'));
  const gateway = await startStubGateway('two-part');
  // HOME is a fixture throughout: the installer checks ~/.claude.json, and the
  // hooks it installs read the registration from there.
  const install = (home: string, args: string[] = []) => spawnSync('bash', [installer, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, ...childEnv(), HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), JARILO_OPERATOR_NAME: '' },
  });
  type Settings = { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  const commandsFor = (home: string, event: string) =>
    ((JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8')) as Settings).hooks[event] ?? [])
      .flatMap((group) => group.hooks ?? []).map((hook) => hook.command);
  // Asynchronous on purpose: the stub gateway lives in THIS process, and a
  // synchronous spawn would stop it answering the hook it is waiting on.
  const runHook = (home: string, command: string, payload: Record<string, unknown>) =>
    new Promise<{ status: number | null; stdout: string }>((resolve) => {
      const child = spawn('bash', ['-c', command], { env: { ...process.env, ...hookEnv(), HOME: home, TMPDIR: tmp, JARILO_PROJECT: '' } });
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => { stdout += d; });
      child.stdin.on('error', () => { /* a hook that exits before reading its input */ });
      child.on('close', (status) => resolve({ status, stdout }));
      child.stdin.end(JSON.stringify(payload));
    });

  try {
    // ── a machine where the gateway is not registered ──
    const bare = join(tmp, 'bare-home');
    mkdirSync(bare, { recursive: true });
    const unregistered = install(bare);
    assert(unregistered.status === 1 && unregistered.stderr.includes('claude mcp add') && !existsSync(join(bare, '.claude', 'settings.json')),
      `without the registration it says how to register and changes nothing (exit ${unregistered.status})`);

    // ── a registered machine ──
    const home = makeGatewayHome('client-installer-home', gateway.url, { token: 'jrl_token-of-this-person' });
    rmSync(join(home, '.claude'), { recursive: true, force: true });
    const first = install(home, ['Robin']);
    assert(first.status === 0, `a registered machine installs (exit ${first.status}; ${JSON.stringify(first.stderr.slice(0, 160))})`);
    const capture = `[ -f "${repoRoot}/src/hooks/sandbox-capture.mjs" ] || exit 0; exec node "${repoRoot}/src/hooks/sandbox-capture.mjs"`;
    const inject = `[ -f "${repoRoot}/src/hooks/inject-context.mjs" ] || exit 0; exec env JARILO_OPERATOR_NAME=Robin node "${repoRoot}/src/hooks/inject-context.mjs" --mode gateway`;
    assert(commandsFor(home, 'SessionEnd').length === 1 && commandsFor(home, 'SessionEnd')[0] === capture
      && commandsFor(home, 'PreCompact')[0] === capture,
      'SessionEnd and PreCompact upload the transcript with the container-side capture hook');
    assert(commandsFor(home, 'UserPromptSubmit').length === 1 && commandsFor(home, 'UserPromptSubmit')[0] === inject,
      'UserPromptSubmit runs the inject hook in gateway mode');
    const md = readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8');
    assert(md.includes('<!-- jarilo:begin -->') && md.includes('Warn Robin immediately') && !md.includes('{{operator}}'),
      'the directive block is written, with the name filled in');
    const written = readFileSync(join(home, '.claude', 'settings.json'), 'utf8') + md + first.stdout + first.stderr;
    assert(!written.includes('jrl_token-of-this-person'), 'the token appears in nothing the installer wrote or printed');

    const before = readFileSync(join(home, '.claude', 'settings.json'), 'utf8');
    const second = install(home, ['Robin']);
    assert(second.status === 0 && readFileSync(join(home, '.claude', 'settings.json'), 'utf8') === before,
      'running it again changes nothing');

    // ── the entries it wrote actually work ──
    const injected = await runHook(home, commandsFor(home, 'UserPromptSubmit')[0],
      { session_id: 'client-inject-0001', prompt: 'what do we know about widgets', cwd: '/home/someone/widgets' });
    const asked = gateway.headers.at(-1);
    assert(injected.status === 0 && injected.stdout.includes('STUB COMPACT')
      && asked?.['x-jarilo-cwd'] === '/home/someone/widgets' && asked['x-jarilo-project'] === undefined,
      `the installed inject entry asks the gateway, saying which directory it runs in (exit ${injected.status})`);
    const transcript = writeFixture('client-session.jsonl', [
      { type: 'user', message: { role: 'user', content: 'one' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'two' }] } },
    ]);
    const requestsBefore = gateway.headers.length;
    const uploaded = await runHook(home, commandsFor(home, 'SessionEnd')[0],
      { session_id: 'client-capture-0001', transcript_path: transcript, cwd: '/home/someone/widgets', hook_event_name: 'SessionEnd' });
    const upload = gateway.headers.slice(requestsBefore).find((h) => h['x-jarilo-cwd'] === '/home/someone/widgets');
    assert(uploaded.status === 0 && upload?.authorization === 'Bearer jrl_token-of-this-person',
      `the installed capture entry uploads the transcript with the registered token (exit ${uploaded.status})`);

    // ── a machine that runs Jarilo itself ──
    const host = makeGatewayHome('client-installer-host-home', gateway.url, { token: 'jrl_other' });
    mkdirSync(join(host, '.claude'), { recursive: true });
    const hostSettings = JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'exec "/opt/jarilo/src/hooks/capture-session.sh"' }] }] } });
    writeFileSync(join(host, '.claude', 'settings.json'), hostSettings);
    const refused = install(host);
    assert(refused.status === 1 && refused.stderr.includes('HOST integration')
      && readFileSync(join(host, '.claude', 'settings.json'), 'utf8') === hostSettings,
      'on a machine with the host integration it refuses and changes nothing');
    assert(install(home, ['two words']).status === 1, 'a name that could not be written into a hook command is refused');
  } finally {
    await gateway.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── Purge: what one session left behind ─────────────────────────────

async function testPurge() {
  console.log('\n[purge] Purge: list and remove what one session left in memory');

  const { memoriesOfSession, purgeSession, sessionsWithExternal } = await import('../../ops/purge.js');
  const sid = `purge-${Date.now()}`;
  const other = `${sid}-other`;
  const mk = (content: string, sessionId: string, extra: Record<string, unknown> = {}) =>
    storeMemory({ content, tier: 'mid', tags: ['project:purgetest'], sessionId, importance: 0.6, ...extra });
  const exists = async (id: string) =>
    ((await qdrant.retrieve(TEST_COLLECTION, { ids: [id], with_payload: true }))[0]?.payload as Record<string, unknown> | undefined);

  const before = await mk('The quorum service listens on port 7000.', other);
  const elsewhere = await mk('The quorum service is owned by the storage team.', other);
  const outsideA = await mk('A wiki page says the quorum service needs three replicas.', sid, { origin: 'external' });
  const outsideB = await mk('A wiki page says the quorum service port is 7100.', sid, { origin: 'external', supersedes: [before.id] });
  const own = await mk('The quorum service is restarted every Sunday.', sid, { origin: 'session' });
  const goal = await storeMemory({
    content: 'Ship the quorum service dashboard.',
    tier: 'mid', tags: ['project:purgetest', 'goal:active'], sessionId: sid, importance: 0.6,
  });

  assert((await exists(before.id))?.confidence === 0, 'setup: the external memory replaced an older one');

  // ── listing changes nothing ──
  const listed = await memoriesOfSession(sid);
  assert(listed.length === 4 && listed.filter((m) => m.origin === 'external').length === 2 && listed.filter((m) => m.protected).length === 1,
    `a session's records are listed with their origin, and a goal is marked as kept (got ${listed.length})`);
  const sessions = await sessionsWithExternal(500);
  assert(sessions.some((s) => s.sessionId === sid && s.external === 2 && s.total === 4) && !sessions.some((s) => s.sessionId === other),
    'sessions that left external memories are listed; one that left none is not');

  // ── external only ──
  const first = await purgeSession(sid, { externalOnly: true });
  assert(first.deleted === 2 && first.restored === 1 && first.kept === 2,
    `external-only deletes the external memories and nothing else (deleted ${first.deleted}, restored ${first.restored}, kept ${first.kept})`);
  assert(!(await exists(outsideA.id)) && !(await exists(outsideB.id)) && !!(await exists(own.id)),
    'the external memories are gone, the session memory is not');
  const revived = await exists(before.id);
  // The store drops a key that is set to null, so "cleared" reads back as absent.
  assert(revived?.confidence === 0.8 && !revived?.invalidatedAt,
    `what a deleted memory had replaced is believed again (confidence ${revived?.confidence}, invalidatedAt ${String(revived?.invalidatedAt)})`);

  // ── everything ──
  const second = await purgeSession(sid);
  assert(second.deleted === 1 && second.kept === 1 && !(await exists(own.id)),
    `a full purge deletes the rest (deleted ${second.deleted}, kept ${second.kept})`);
  assert(!!(await exists(goal.id)), 'a goal is never deleted by a purge');
  assert(!!(await exists(elsewhere.id)) && !!(await exists(before.id)), "another session's memories are untouched");
  const third = await purgeSession(sid);
  assert(third.deleted === 0 && third.kept === 1, 'purging again deletes nothing');

  const logged = readFileSync(join(process.env.JARILO_HOME!, 'pipeline.log'), 'utf8');
  assert(logged.includes(`purge session=${sid} deleted=2 restored=1 external_only=1`) && !logged.includes('quorum service'),
    'the purge is recorded in pipeline.log, as counts and never as content');
}

// ── Reads that mean "all of them" read all of them ──────────────────

async function testWholeStoreReads() {
  console.log('\n[paging] Reads that mean "all of them" read past the first page');

  const { db } = await import('../../memory/db.js');
  const { getAllMemories, getRecentEpisodes } = await import('../../memory/store.js');

  // ── the helper: every page, whatever the page size ──
  // 210 of its own, so that neither page size nor the old limits (50, 200) can
  // be satisfied by accident, whatever else the suite has stored by now.
  const vector = await embed('paging fixture', 'document');
  for (let i = 1; i <= 210; i++) {
    await storeMemory({
      content: `Paging fixture memory ${i}.`,
      tier: 'mid', tags: ['pagebulk'], sessionId: 's-paging', importance: 0.5, embedding: vector,
    });
  }
  const byTag = { must: [{ key: 'tags', match: { value: 'pagebulk' } }] };
  const paged = await db.scrollAll({ filter: byTag, with_payload: false, with_vector: false, limit: 7 });
  assert(paged.length === 210 && new Set(paged.map((p) => p.id)).size === 210,
    `scrollAll walks every page and returns each record once (got ${paged.length})`);

  // ── memories by tag ──
  assert((await getMemoriesByTag('pagebulk')).length === 210,
    `getMemoriesByTag returns all 210, not the first page of 50 (got ${(await getMemoriesByTag('pagebulk')).length})`);

  // ── all memories ──
  const total = (await db.count({ exact: true })).count;
  const all = await getAllMemories(undefined, { withVector: false });
  assert(total > 200 && all.length === total,
    `getAllMemories returns the whole store, not the first 200 (got ${all.length} of ${total})`);
  assert(all.every((m) => Array.isArray(m.embedding) && m.embedding.length === 0),
    'without vectors, a memory carries an empty embedding');
  const long = await getAllMemories('long');
  assert(long.length > 0 && long.every((m) => m.tier === 'long' && m.embedding.length === EMBEDDING_DIM),
    `by default the vectors come too, and the tier filter still applies (got ${long.length} long-tier)`);

  // ── recent episodes ──
  for (let i = 1; i <= 55; i++) {
    await storeEpisode({
      sessionId: `s-paging-${i}`, summary: `Paging episode ${i}.`, keyDecisions: [], newFacts: [], memoryIds: [], sentiment: 'neutral',
    });
  }
  const episodeCount = (await db.count({
    exact: true,
    filter: { must: [{ key: 'kind', match: { value: 'episode' } }, { key: 'confidence', range: { gt: 0 } }] },
  })).count;
  const everyEpisode = await getRecentEpisodes(10_000);
  assert(episodeCount > 50 && everyEpisode.length === episodeCount,
    `getRecentEpisodes can see every episode, not an arbitrary 50 (got ${everyEpisode.length} of ${episodeCount})`);
  const recent = await getRecentEpisodes(3);
  assert(recent.map((e) => e.summary).join(' | ') === 'Paging episode 55. | Paging episode 54. | Paging episode 53.',
    `and the most recent are the ones stored last (got ${recent.map((e) => e.summary).join(' | ')})`);
}
