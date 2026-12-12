// The real gateway: a container's whole loop, who is calling, and what a token holder can send.

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { storeMemory, getMemoriesByTag } from '../../memory/store.js';
import { embed } from '../../memory/embeddings.js';
import type { TestKit, HookRun } from '../pipeline.test.js';

// Taken from the kit when the part runs, so the tests below read as they did in pipeline.test.ts.
let fixtureDir: TestKit['fixtureDir'];
let assert: TestKit['assert'];
let makeGatewayHome: TestKit['makeGatewayHome'];
let runInjectHook: TestKit['runInjectHook'];
let writeFixture: TestKit['writeFixture'];
let SANDBOX_HOOK: TestKit['SANDBOX_HOOK'];
let qdrant: TestKit['qdrant'];
let TEST_COLLECTION: TestKit['TEST_COLLECTION'];
let gatewayEnv: TestKit['gatewayEnv'];
let hookEnv: TestKit['hookEnv'];
let LOG_TAG: TestKit['LOG_TAG'];

export default async function (kit: TestKit): Promise<void> {
  ({
    fixtureDir, assert, makeGatewayHome, runInjectHook, writeFixture, SANDBOX_HOOK, qdrant,
    TEST_COLLECTION, gatewayEnv, hookEnv, LOG_TAG,
  } = kit);

  await testRealGateway();
  await testGatewayIdentities();
  await testGatewayRobustness();
}

// ── The real gateway: a container's whole loop, without a container ──

async function testRealGateway() {
  console.log('\n[gw] The real gateway process: its door, injection, upload, extraction, injection again');

  const net = await import('node:net');
  const port = await new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object'
        ? resolve(address.port)
        : reject(new Error('could not find a free port'))));
    });
  });
  const token = randomUUID().replace(/-/g, '');
  const base = `http://127.0.0.1:${port}`;
  const gatewayHome = join(fixtureDir, 'gw-real-host-home');
  mkdirSync(gatewayHome, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), 'jarilo-gwreal-'));

  // Stands in for `claude -p` inside the extractor the gateway starts: one fact
  // for an extraction prompt, no verdicts — which means ADD — for arbitration.
  const fakeModel = join(fixtureDir, 'fake-model.sh');
  writeFileSync(fakeModel, [
    '#!/bin/sh',
    'prompt=$(cat)',
    'case "$prompt" in',
    `  *'"verdicts"'*) printf '%s\\n' '{"verdicts":[]}' ;;`,
    `  *) printf '%s\\n' '{"facts":[{"content":"The night bus from the tram depot leaves at 00:15.","tier":"mid","tags":["project:gwproj","transport"],"importance":0.8}],"episode":null,"goalUpdates":[]}' ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });

  const gateway = spawn('node', [new URL('../../../dist/mcp/http-server.js', import.meta.url).pathname], {
    env: {
      ...process.env,
      ...gatewayEnv(),
      JARILO_HOME: gatewayHome,
      JARILO_GATEWAY: '1',
      JARILO_GATEWAY_HOST: '127.0.0.1',
      JARILO_GATEWAY_PORT: String(port),
      JARILO_GATEWAY_TOKEN: token,
      JARILO_EXTRACT_CMD: fakeModel,
      JARILO_LOG_SOURCE: `${LOG_TAG}.gateway`,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let gatewayStderr = '';
  gateway.stderr.setEncoding('utf8');
  gateway.stderr.on('data', (d) => { gatewayStderr += d; });

  const until = async (done: () => boolean, ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !done()) await new Promise((resolve) => setTimeout(resolve, 200));
    return done();
  };
  const gatewayLog = (): string => {
    try {
      return readFileSync(join(gatewayHome, 'pipeline.log'), 'utf8');
    } catch {
      return '';
    }
  };
  const contextOf = (run: HookRun): string => {
    try {
      return JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string;
    } catch {
      return `(no injected context; stdout ${JSON.stringify(run.stdout.slice(0, 80))}, stderr ${JSON.stringify(run.stderr.slice(0, 160))})`;
    }
  };
  const cleanupIds: string[] = [];

  try {
    assert(await until(() => gatewayStderr.includes(`Jarilo sandbox gateway on ${base}/mcp`), 20_000),
      `the gateway process started and is listening (stderr: ${JSON.stringify(gatewayStderr.slice(-160))})`);

    // ── the door ──
    const knock = (headers: Record<string, string>, method = 'POST') => fetch(`${base}/mcp`, {
      method,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
      ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) } : {}),
    });
    assert((await knock({})).status === 401, 'a request without a token is refused');
    assert((await knock({ Authorization: 'Bearer not-the-token' })).status === 401, 'a request with the wrong token is refused');
    assert((await knock({ Authorization: `Bearer ${token}` }, 'GET')).status === 405, 'and only POST is served');

    // ── what a container session gets at its first prompt ──
    const seeded = await storeMemory({
      content: 'The tram depot closes its gates at 23:40 every night.',
      tier: 'long', tags: ['project:gwproj'], sessionId: 'gw-real-seed', importance: 0.9,
    });
    cleanupIds.push(seeded.id);
    const containerHome = makeGatewayHome('gw-real-container-home', `${base}/mcp`, { token, project: 'gwproj' });
    const firstPrompt = await runInjectHook('gateway',
      { session_id: 'gwreal-inject-01', prompt: 'when does the tram depot close its gates', cwd: '/workspace/gwproj' },
      { TMPDIR: tmp, HOME: containerHome });
    assert(firstPrompt.status === 0 && contextOf(firstPrompt).includes('tram depot closes its gates at 23:40'),
      `the inject hook in gateway mode gets real memory from the real gateway (${contextOf(firstPrompt).slice(0, 120)})`);

    // ── what happens when that session ends ──
    const transcript = writeFixture('gw-real-session.jsonl', [
      { type: 'user', message: { role: 'user', content: 'When is the last connection from the depot?' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The night bus leaves at 00:15.' }] } },
      { type: 'user', message: { role: 'user', content: 'Good, remember that.' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } },
    ]);
    const capture = spawnSync('node', [SANDBOX_HOOK], {
      input: JSON.stringify({
        session_id: 'gwreal-capture-01', transcript_path: transcript, cwd: '/workspace/gwproj', hook_event_name: 'SessionEnd',
      }),
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, ...hookEnv(), HOME: containerHome, JARILO_PROJECT: 'gwproj', TMPDIR: tmp },
    });
    assert(capture.status === 0 && /ingest session=gwreal-capture-01 project=gwproj/.test(gatewayLog()),
      `the container capture hook uploaded the transcript and the gateway recorded it (stderr: ${JSON.stringify(capture.stderr.slice(-160))})`);
    assert(existsSync(join(gatewayHome, 'ingest', 'gwreal-capture-01.jsonl')),
      'the transcript landed in the gateway\'s ingest directory');

    await until(() => /run session=gwreal-capture-01 status=/.test(gatewayLog()), 90_000);
    const runLine = gatewayLog().split('\n').filter((l) => l.includes('run session=gwreal-capture-01')).pop() ?? '(no run line)';
    assert(/status=stored/.test(runLine),
      `the gateway started the ordinary extractor and it stored the session (${runLine.slice(25, 170)})`);
    const learned = (await getMemoriesByTag('project:gwproj')).filter((m) => m.content.includes('night bus'));
    cleanupIds.push(...learned.map((m) => m.id));
    assert(learned.length === 1, `the extracted fact is in the store under the container's project (${learned.length} found)`);

    // ── and the next container session knows it ──
    const nextPrompt = await runInjectHook('gateway',
      { session_id: 'gwreal-inject-02', prompt: 'when does the night bus leave the depot', cwd: '/workspace/gwproj' },
      { TMPDIR: tmp, HOME: containerHome });
    assert(contextOf(nextPrompt).includes('night bus from the tram depot leaves at 00:15'),
      `what one container session said reaches the next one through the gateway (${contextOf(nextPrompt).slice(0, 120)})`);
  } finally {
    if (gateway.exitCode === null) {
      gateway.kill('SIGTERM');
      await new Promise((resolve) => gateway.once('exit', resolve));
    }
    if (cleanupIds.length) await qdrant.delete(TEST_COLLECTION, { wait: true, points: cleanupIds });
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── The gateway knows who is calling ────────────────────────────────

async function testGatewayIdentities() {
  console.log('\n[gw-id] The real gateway with two users: every request, upload and injection is its caller\'s');

  const identity = await import('../../identity.js');
  const net = await import('node:net');
  const port = await new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object'
        ? resolve(address.port)
        : reject(new Error('could not find a free port'))));
    });
  });
  const operatorToken = randomUUID().replace(/-/g, '');
  const base = `http://127.0.0.1:${port}`;
  const gatewayHome = join(fixtureDir, 'gw-id-host-home');
  rmSync(gatewayHome, { recursive: true, force: true });
  mkdirSync(gatewayHome, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), 'jarilo-gwid-'));

  // Two people on record before the gateway starts.
  const ann = identity.addUser('ann', {}, gatewayHome);
  const bob = identity.addUser('bob', {}, gatewayHome);

  // Stands in for `claude -p` inside the extractor: the fact depends on the transcript.
  const fact = (content: string) =>
    `{"facts":[{"content":"${content}","tier":"mid","tags":["project:gwteam"],"importance":0.6}],"episode":null}`;
  const fakeModel = join(gatewayHome, 'fake-model.sh');
  writeFileSync(fakeModel, [
    '#!/bin/sh',
    'prompt=$(cat)',
    'case "$prompt" in',
    `  *'"verdicts"'*) printf '%s\\n' '{"verdicts":[]}' ;;`,
    `  *saffron*) printf '%s\\n' '${fact('The saffron ledger is kept in the blue cabinet.')}' ;;`,
    `  *) printf '%s\\n' '${fact('The indigo ledger is kept in the green cabinet.')}' ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });

  const gateway = spawn('node', [new URL('../../../dist/mcp/http-server.js', import.meta.url).pathname], {
    env: {
      ...process.env,
      ...gatewayEnv(),
      JARILO_HOME: gatewayHome,
      JARILO_GATEWAY: '1',
      JARILO_GATEWAY_HOST: '127.0.0.1',
      JARILO_GATEWAY_PORT: String(port),
      JARILO_GATEWAY_TOKEN: operatorToken,
      JARILO_EXTRACT_CMD: fakeModel,
      JARILO_LOG_SOURCE: `${LOG_TAG}.gateway-id`,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let gatewayStderr = '';
  gateway.stderr.setEncoding('utf8');
  gateway.stderr.on('data', (d) => { gatewayStderr += d; });

  const until = async (done: () => boolean, ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !done()) await new Promise((resolve) => setTimeout(resolve, 200));
    return done();
  };
  const gatewayLog = (): string => {
    try {
      return readFileSync(join(gatewayHome, 'pipeline.log'), 'utf8');
    } catch {
      return '';
    }
  };
  const contextOf = (run: HookRun): string => {
    try {
      return JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string;
    } catch {
      return `(no injected context; stdout ${JSON.stringify(run.stdout.slice(0, 80))})`;
    }
  };
  // One tool call over HTTP, as the holder of a token. The gateway answers in SSE framing.
  const tool = async (token: string, name: string, args: Record<string, unknown>): Promise<{ status: number; text: string }> => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`, 'X-Jarilo-Project': 'gwteam',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const raw = await res.text();
    const frame = raw.split('\n')
      .map((line) => (line.startsWith('data:') ? line.slice('data:'.length).trim() : line.trim()))
      .find((line) => line.startsWith('{') && line.includes('"result"')) ?? '';
    let text = raw.slice(0, 200);
    try {
      text = ((JSON.parse(frame) as { result?: { content?: Array<{ text?: string }> } }).result?.content ?? [])
        .map((part) => part.text ?? '').join('\n');
    } catch {
      // Not a tool result: keep the raw start of the body for the assertion message.
    }
    return { status: res.status, text };
  };
  const session = (subject: string) => writeFixture(`gw-id-${subject}.jsonl`, [
    { type: 'user', message: { role: 'user', content: `Where is the ${subject} ledger kept?` } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'In its cabinet.' }] } },
    { type: 'user', message: { role: 'user', content: 'Remember that.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } },
  ]);
  const upload = (home: string, sessionId: string, transcript: string) => spawnSync('node', [SANDBOX_HOOK], {
    input: JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd: '/workspace/gwteam', hook_event_name: 'SessionEnd' }),
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, ...hookEnv(), HOME: home, JARILO_PROJECT: 'gwteam', TMPDIR: tmp },
  });
  const records = async () => (await qdrant.scroll(TEST_COLLECTION, {
    filter: { must: [{ key: 'tags', match: { value: 'project:gwteam' } }] }, with_payload: true, limit: 50,
  })).points.map((p) => ({ id: p.id, ...(p.payload as { content: string; owner?: string }) }));
  const unownedId = randomUUID();

  try {
    assert(await until(() => gatewayStderr.includes(`Jarilo sandbox gateway on ${base}/mcp`), 20_000),
      `the gateway process started with two users on record (stderr: ${JSON.stringify(gatewayStderr.slice(-160))})`);

    // ── a token is a person ──
    assert((await tool(`jrl_${'0'.repeat(48)}`, 'memory_search', { query: 'anything' })).status === 401,
      'a token that belongs to nobody is refused');
    const saved = await tool(ann.token, 'memory_save', { content: 'The amber ledger is kept in the oak drawer.', tier: 'mid', tags: ['project:gwteam'] });
    const savedId = /^Memory saved: ([0-9a-f-]{36})/.exec(saved.text)?.[1] ?? '';
    assert(saved.status === 200 && !!savedId, `ann saves a memory through the gateway (${saved.status}: ${saved.text.slice(0, 60)})`);
    const savedOwner = ((await qdrant.retrieve(TEST_COLLECTION, { ids: [savedId], with_payload: true }))[0]?.payload as Record<string, unknown> | undefined)?.owner;
    assert(savedOwner === 'ann', `and it is stored as hers (owner ${String(savedOwner)})`);

    const question = { query: 'where is the amber ledger kept' };
    assert((await tool(ann.token, 'memory_search', question)).text.includes('oak drawer'), 'ann finds it');
    const bobLooks = await tool(bob.token, 'memory_search', question);
    const operatorLooks = await tool(operatorToken, 'memory_search', question);
    assert(bobLooks.status === 200 && !bobLooks.text.includes('oak drawer') && operatorLooks.status === 200 && !operatorLooks.text.includes('oak drawer'),
      'bob does not, and neither does the operator: each is served from their own memory');

    // ── with users on record, a record with no owner is nobody's ──
    const now = new Date().toISOString();
    await qdrant.upsert(TEST_COLLECTION, {
      wait: true,
      points: [{
        id: unownedId,
        vector: await embed('The pewter ledger with no owner sits on the shelf.', 'document'),
        payload: {
          content: 'The pewter ledger with no owner sits on the shelf.', tier: 'mid', importance: 0.7,
          createdAt: now, lastAccessed: now, accessCount: 0, tags: ['project:gwteam'],
          sessionId: 'gw-id-unowned', supersedes: [], confidence: 0.8, kind: 'fact',
        },
      }],
    });
    const strictLook = await tool(operatorToken, 'memory_search', { query: 'the pewter ledger with no owner on the shelf' });
    assert(strictLook.status === 200 && !strictLook.text.includes('pewter ledger'),
      'the gateway is in strict mode: a record with no owner is shown to no one, the operator included');

    // ── ann's session ends: uploaded with her token, extracted as hers ──
    const annHome = makeGatewayHome('gw-id-ann-home', `${base}/mcp`, { token: ann.token, project: 'gwteam' });
    const bobHome = makeGatewayHome('gw-id-bob-home', `${base}/mcp`, { token: bob.token, project: 'gwteam' });
    upload(annHome, 'gwid-ann-0001', session('saffron'));
    await until(() => /run session=gwid-ann-0001 status=/.test(gatewayLog()), 90_000);
    const annLine = gatewayLog().split('\n').filter((l) => l.includes('run session=gwid-ann-0001')).pop() ?? '(no run line)';
    assert(/status=stored/.test(annLine) && annLine.includes(' owner=ann'),
      `her upload is queued under her name and extracted in her scope (${annLine.slice(25, 190)})`);
    const saffron = (await records()).filter((r) => r.content.includes('saffron'));
    assert(saffron.length === 1 && saffron[0].owner === 'ann', `the extracted fact is hers (owner ${JSON.stringify(saffron.map((r) => r.owner))})`);

    // ── the next first prompt: hers knows it, his does not ──
    const prompt = { prompt: 'where is the saffron ledger kept', cwd: '/workspace/gwteam' };
    const annNext = await runInjectHook('gateway', { session_id: 'gwid-inject-ann', ...prompt }, { TMPDIR: tmp, HOME: annHome });
    assert(contextOf(annNext).includes('saffron ledger is kept in the blue cabinet'),
      `ann's next session is told what her last one learned (${contextOf(annNext).slice(0, 100)})`);
    const bobNext = await runInjectHook('gateway', { session_id: 'gwid-inject-bob', ...prompt }, { TMPDIR: tmp, HOME: bobHome });
    assert(bobNext.status === 0 && !contextOf(bobNext).includes('blue cabinet') && !contextOf(bobNext).includes('oak drawer'),
      "bob's session, asking the same thing, is told none of it");

    // ── and bob's own session is his ──
    upload(bobHome, 'gwid-bob-0001', session('indigo'));
    await until(() => /run session=gwid-bob-0001 status=/.test(gatewayLog()), 90_000);
    const indigo = (await records()).filter((r) => r.content.includes('indigo'));
    assert(indigo.length === 1 && indigo[0].owner === 'bob', `bob's upload is extracted as bob's (owner ${JSON.stringify(indigo.map((r) => r.owner))})`);

    // ── publishing and withdrawing, over HTTP, between the same two people ──
    const shared = await tool(ann.token, 'memory_share', { id: savedId });
    const teamId = /^Published to the team space as ([0-9a-f-]{36})/.exec(shared.text)?.[1] ?? '';
    assert(shared.status === 200 && !!teamId, `ann publishes her memory through the gateway (${shared.text.slice(0, 60)})`);
    const bobFinds = await tool(bob.token, 'memory_search', question);
    assert(bobFinds.text.includes('(team: ann) The amber ledger is kept in the oak drawer.'),
      `bob now finds it, marked as hers (${bobFinds.text.slice(0, 90)})`);
    const bobTold = await runInjectHook('gateway',
      { session_id: 'gwid-inject-bob-2', prompt: 'where is the amber ledger kept', cwd: '/workspace/gwteam' },
      { TMPDIR: tmp, HOME: bobHome });
    assert(contextOf(bobTold).includes('(team: ann) The amber ledger is kept in the oak drawer.'),
      `and his next session is told it, marked (${contextOf(bobTold).slice(0, 80)})`);
    let shownLog = '';
    try {
      shownLog = readFileSync(join(gatewayHome, 'shown.log'), 'utf8');
    } catch {
      // Asserted on below: an absent log fails the assertion.
    }
    assert(shownLog.includes('"owner":"bob"') && shownLog.includes(teamId) && !shownLog.includes('amber ledger'),
      'the gateway recorded that bob was shown it, by id and without its content');
    const bobWithdraws = await tool(bob.token, 'memory_unshare', { id: teamId });
    assert(bobWithdraws.text.includes('only they or an admin'), 'bob, who is neither the publisher nor an admin, cannot withdraw it');
    const operatorWithdraws = await tool(operatorToken, 'memory_unshare', { id: teamId });
    assert(operatorWithdraws.text.includes('Withdrawn from the team space')
      && !(await tool(bob.token, 'memory_search', question)).text.includes('oak drawer'),
      "the operator's token is an admin's and can; after that bob no longer finds it");
  } finally {
    if (gateway.exitCode === null) {
      gateway.kill('SIGTERM');
      await new Promise((resolve) => gateway.once('exit', resolve));
    }
    const ids = [...(await records()).map((r) => r.id), unownedId];
    await qdrant.delete(TEST_COLLECTION, { wait: true, points: ids });
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── The gateway survives what a token holder can send it ────────────

async function testGatewayRobustness() {
  console.log('\n[gw-safe] The real gateway: a bad request, a flood of uploads, and who can read what it stores');

  const net = await import('node:net');
  const port = await new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object'
        ? resolve(address.port)
        : reject(new Error('could not find a free port'))));
    });
  });
  const token = randomUUID().replace(/-/g, '');
  const base = `http://127.0.0.1:${port}`;
  const gatewayHome = join(fixtureDir, 'gw-safe-host-home');
  rmSync(gatewayHome, { recursive: true, force: true });
  mkdirSync(gatewayHome, { recursive: true });
  const gatewayLogFile = join(gatewayHome, 'gateway-jarilo.log');

  const gateway = spawn('node', [new URL('../../../dist/mcp/http-server.js', import.meta.url).pathname], {
    env: {
      ...process.env,
      ...gatewayEnv(),
      JARILO_HOME: gatewayHome,
      JARILO_LOG: gatewayLogFile,
      JARILO_GATEWAY: '1',
      JARILO_GATEWAY_HOST: '127.0.0.1',
      JARILO_GATEWAY_PORT: String(port),
      JARILO_GATEWAY_TOKEN: token,
      JARILO_INGEST_LIMIT: '2',
      // The uploads below are two lines long: the extractor skips them as trivial.
      JARILO_EXTRACT_CMD: '/bin/false',
      JARILO_LOG_SOURCE: `${LOG_TAG}.gateway-safe`,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let gatewayStderr = '';
  gateway.stderr.setEncoding('utf8');
  gateway.stderr.on('data', (d) => { gatewayStderr += d; });
  const until = async (done: () => boolean, ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !done()) await new Promise((resolve) => setTimeout(resolve, 200));
    return done();
  };
  const authed = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const listTools = () => fetch(`${base}/mcp`, { method: 'POST', headers: authed, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  const upload = (sessionId: string) => fetch(`${base}/ingest?session=${sessionId}&project=gwsafe`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-ndjson' },
    body: `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'one' } })}\n`,
  });
  const modeOf = (path: string) => (statSync(path).mode & 0o777).toString(8);

  try {
    assert(await until(() => gatewayStderr.includes(`Jarilo sandbox gateway on ${base}/mcp`), 20_000),
      `the gateway process started (stderr: ${JSON.stringify(gatewayStderr.slice(-120))})`);

    // ── a request target that cannot be parsed ──
    // fetch() normalises "//" away, so this one is written to the socket by hand.
    const rawStatus = await new Promise<string>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(`POST // HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      });
      let data = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => { data += chunk; });
      socket.on('close', () => resolve(data.split('\r\n')[0] ?? ''));
      socket.on('error', () => resolve('(connection error)'));
    });
    assert(rawStatus.includes(' 400 '), `a request for a target that cannot be parsed is answered 400 (got ${JSON.stringify(rawStatus)})`);
    const after = await listTools();
    assert(after.status === 200 && gateway.exitCode === null, 'and the gateway is still serving: one bad request ends nothing');

    // ── a body that announces more than /mcp will read ──
    const tooLarge = await new Promise<string>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 5000000\r\nConnection: close\r\n\r\n`);
      });
      let data = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => { data += chunk; });
      socket.on('close', () => resolve(data.split('\r\n')[0] ?? ''));
      socket.on('error', () => resolve('(connection error)'));
    });
    assert(tooLarge.includes(' 413 '), `a request announcing an oversize body is answered 413, not cut off (got ${JSON.stringify(tooLarge)})`);

    // ── uploads: private files, and a limit per owner ──
    const first = await upload('gwsafe-0001');
    const second = await upload('gwsafe-0002');
    assert(first.status === 202 && second.status === 202, `uploads within the limit are accepted (${first.status}, ${second.status})`);
    assert(modeOf(join(gatewayHome, 'ingest', 'gwsafe-0001.jsonl')) === '600' && modeOf(join(gatewayHome, 'ingest')) === '700'
      && modeOf(join(gatewayHome, 'queue')) === '700',
      `an uploaded transcript is readable by the gateway's account only (file ${modeOf(join(gatewayHome, 'ingest', 'gwsafe-0001.jsonl'))}, directory ${modeOf(join(gatewayHome, 'ingest'))})`);
    // A request that fails validation takes no slot: the count below would be off by one.
    const empty = await fetch(`${base}/ingest?session=gwsafe-empty&project=gwsafe`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-ndjson' }, body: '',
    });
    const third = await upload('gwsafe-0003');
    const thirdAnswer = await third.json() as { status?: string; deferred?: boolean };
    assert(empty.status === 400 && third.status === 202 && thirdAnswer.deferred === true && existsSync(join(gatewayHome, 'ingest', 'gwsafe-0003.jsonl')),
      `past the limit an upload is still stored and queued, with no extractor of its own: nothing a session said is dropped (status ${third.status}, deferred ${String(thirdAnswer.deferred)})`);
    // Thirty at once, with seventeen slots left. Counting after the body was read let all of them through.
    const burst = await Promise.all(Array.from({ length: 30 }, (_, n) => upload(`gwsafe-${String(n + 4).padStart(4, '0')}`)));
    const taken = burst.filter((r) => r.status === 202).length;
    const refused = burst.filter((r) => r.status === 429);
    const stored = readdirSync(join(gatewayHome, 'ingest')).filter((name) => name.endsWith('.jsonl')).length;
    assert(taken === 17 && refused.length === 13 && refused.every((r) => r.headers.get('retry-after') === '600') && stored === 20,
      `at ten times the limit an owner is told to come back later, however many uploads arrive at once, and those are not stored (taken ${taken}, refused ${refused.length}, stored ${stored})`);
    assert((await listTools()).status === 200, 'the limit is on uploads: memory tools keep working');

    assert(existsSync(gatewayLogFile) && modeOf(gatewayLogFile) === '600', `the log, which quotes memory, is private too (mode ${existsSync(gatewayLogFile) ? modeOf(gatewayLogFile) : 'absent'})`);
  } finally {
    if (gateway.exitCode === null) {
      gateway.kill('SIGTERM');
      await new Promise((resolve) => gateway.once('exit', resolve));
    }
  }
}
