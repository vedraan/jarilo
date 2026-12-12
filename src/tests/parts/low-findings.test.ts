// The last low findings of the review of the fixes: a claim lost at renewal is
// noticed, clients.json is shared between owners and written at a bounded rate,
// refusals of one kind do not hide another, reconcile --undo checks what it
// touches, a dead writer's temporary file goes, a timeout is an attempt and an
// error envelope an outage, the inject hook tries a busy gateway once more, an
// empty project is no project, and four log lines are cut. Then: a waiting
// clients.json change is written by a timer, and a stale takeover right is
// cleared by whoever meets it.
// The rules for parts are at the top of version.test.ts.
//
// The extractor, reconcile and the gateway are run as built (so build first).

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import * as ingest from '../../mcp/gateway-ingest.js';
import { resolveProject } from '../../mcp/server-core.js';
import { getRedis, LINK_PREFIX } from '../../cache/redis.js';
import { consolidateSession } from '../../memory/consolidation.js';
import { db } from '../../memory/db.js';
import { ensureCollection, storeMemory } from '../../memory/store.js';
import { runAsOwner } from '../../owner.js';
import type { TestKit } from '../pipeline.test.js';

const built = (path: string) => new URL(`../../../dist/${path}`, import.meta.url).pathname;
const EXTRACTOR = built('pipeline/extract.js');
const RECONCILE = built('ops/reconcile.js');
const SERVER = built('mcp/http-server.js');
/** An endpoint nothing listens on. */
const NO_STORE = 'http://127.0.0.1:1';

type Payload = Record<string, unknown>;
type Note = { note(message: string, data: Record<string, unknown>): void };
type Buckets = { unauthenticated: Note; authenticated: Note; broken: Note; flush(): void };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !done()) await sleep(100);
  return done();
}
const read = (path: string): string => {
  try { return readFileSync(path, 'utf8'); } catch { return ''; }
};
const lines = (path: string): string[] => read(path).split('\n').filter(Boolean);
const json = (path: string): Payload => JSON.parse(read(path) || '{}') as Payload;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object'
        ? resolve(address.port)
        : reject(new Error('could not find a free port'))));
    });
  });
}

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[low-findings] The last low findings of the review of the fixes');
  await ensureCollection();
  const dir = join(kit.fixtureDir, 'low-findings');
  mkdirSync(dir, { recursive: true });
  const created: string[] = [];
  try {
    await testExtractor(kit, dir);
    testClientFile(kit, dir);
    await testClientTimer(kit, dir);
    await testGatewayClients(kit, dir);
    testRefusalBuckets(kit);
    await testGatewayRefusals(kit, dir);
    await testUndo(kit, dir);
    await testBusyGateway(kit, dir);
    await testEmptyProject(kit, created);
    await testCutLogs(kit, created);
  } finally {
    if (created.length) await db.delete({ points: created, wait: true });
  }
}

// ── points 1, 5 and 6: the extractor ─────────────────────────────────

async function testExtractor(kit: TestKit, dir: string): Promise<void> {
  const home = join(dir, 'extract-home');
  const queue = join(home, 'queue');
  const tmp = join(dir, 'extract-tmp');
  for (const path of [queue, tmp]) mkdirSync(path, { recursive: true });

  const fact = 'The wigeon sluice is greased on the first Monday.';
  const stub = join(home, 'stand-in.mjs');
  writeFileSync(stub, [
    '#!/usr/bin/env node',
    "import { readFileSync } from 'node:fs';",
    "const prompt = readFileSync(0, 'utf8');",
    'const mode = process.env.LF_MODE;',
    "if (mode === 'sleep') await new Promise((r) => setTimeout(r, 30000));",
    "else if (mode === 'envelope') console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded' }));",
    "else if (prompt.includes('\"verdicts\"')) console.log(JSON.stringify({ verdicts: [] }));",
    `else console.log(JSON.stringify({ facts: [{ content: ${JSON.stringify(fact)}, tier: 'mid', tags: ['project:lowf-extract'], importance: 0.6 }], episode: null }));`,
    '',
  ].join('\n'), { mode: 0o755 });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...kit.childEnv(),
    JARILO_HOME: home,
    JARILO_LOG: join(home, 'jarilo.log'),
    JARILO_LOG_SOURCE: `${kit.LOG_TAG}.low-findings-test`,
    JARILO_EXTRACT_CMD: stub,
    JARILO_BACKUP: '0',
    TMPDIR: tmp,
  };
  const run = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [EXTRACTOR, ...args], { env: { ...env, ...extra }, stdio: 'ignore', timeout: 120_000 });

  const entryFile = (id: string) => join(queue, `${id}.json`);
  const lineOf = (id: string) => lines(join(home, 'pipeline.log')).filter((l) => l.includes(`session=${id} `)).pop() ?? '';
  const enqueue = (id: string) => writeFileSync(entryFile(id), JSON.stringify({
    sessionId: id, cwd: '/home/ubuntu/lowf-extract', project: 'lowf-extract', enqueuedAt: new Date().toISOString(),
    transcriptPath: kit.writeFixture(`${id}.jsonl`, [
      { type: 'user', message: { role: 'user', content: 'When is the sluice greased?' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'On the first Monday.' }] } },
      { type: 'user', message: { role: 'user', content: 'Good, note that.' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } },
    ]),
  }));
  const storedFacts = async () => (await db.scrollAll({
    filter: { must: [{ key: 'tags', match: { value: 'project:lowf-extract' } }] },
    with_payload: true, with_vector: false, limit: 100,
  })).map((p) => String(p.id));

  // ── point 1: the takeover right is held by somebody else ──
  const busy = 'lowf-renew-0001';
  enqueue(busy);
  writeFileSync(join(queue, `${busy}.claim.takeover`), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  run(['--session', busy]);
  const afterBusy = await storedFacts();
  kit.assert(lineOf(busy).includes(' status=skipped reason=claim-lost ') && afterBusy.length === 0 && existsSync(entryFile(busy)),
    `a claim that cannot be renewed under the takeover right is taken as lost: nothing is stored (${lineOf(busy).slice(25, 110)})`);
  if (afterBusy.length) await db.delete({ points: afterBusy, wait: true });

  // ── a takeover right left by a killed run ──
  const stale = 'lowf-stale-0001';
  const lock = join(queue, `${stale}.claim.takeover`);
  enqueue(stale);
  writeFileSync(lock, '{}');
  const twoMinutesAgo = new Date(Date.now() - 120_000);
  utimesSync(lock, twoMinutesAgo, twoMinutesAgo);
  run(['--session', stale]);
  kit.assert(lineOf(stale).includes(' status=stored ') && !existsSync(lock) && !existsSync(`${lock}.break`),
    `a takeover right older than a minute is cleared by the run that meets it, which keeps its claim (${lineOf(stale).slice(25, 110)})`);
  const afterStale = await storedFacts();
  if (afterStale.length) await db.delete({ points: afterStale, wait: true });

  // ── point 5: temporary files of writers that died ──
  const old = [join(queue, 'lowf-dead.json.4242.tmp'), join(queue, 'lowf-dead.claim.4242.tmp')];
  const young = join(queue, 'lowf-live.json.4243.tmp');
  for (const [path, minutes] of [[old[0], 11], [old[1], 60], [young, 9]] as const) {
    writeFileSync(path, '{');
    const then = new Date(Date.now() - minutes * 60_000);
    utimesSync(path, then, then);
  }
  run(['--sweep']);
  kit.assert(old.every((path) => !existsSync(path)) && existsSync(young),
    `a sweep removes a .tmp file in the queue older than 10 minutes and leaves a younger one (${
      old.map((p) => existsSync(p))}, ${existsSync(young)})`);

  // ── point 6: a timeout is the entry's attempt ──
  const slow = 'lowf-timeout-0001';
  enqueue(slow);
  run(['--session', slow], { LF_MODE: 'sleep', JARILO_EXTRACT_TIMEOUT_MS: '1500' });
  const timedOut = json(entryFile(slow));
  kit.assert(timedOut.attempts === 1 && timedOut.modelFailures === undefined
    && lineOf(slow).includes('JARILO_EXTRACT_TIMEOUT_MS') && !lineOf(slow).includes('model-unavailable'),
  `a model call that times out counts as an ordinary attempt (attempts ${String(timedOut.attempts)}, modelFailures ${String(timedOut.modelFailures)})`);

  // ── point 6: an error envelope with exit 0 is an outage ──
  const down = 'lowf-envelope-0001';
  enqueue(down);
  run(['--session', down], { LF_MODE: 'envelope' });
  const outage = json(entryFile(down));
  kit.assert(outage.modelFailures === 1 && outage.attempts === undefined
    && lineOf(down).includes(' error=model-unavailable ') && lineOf(down).includes('API Error: 529 overloaded'),
  `the CLI's own error envelope with exit 0 is a model failure, not a parse failure (${lineOf(down).slice(25, 150)})`);
}

// ── point 2: clients.json ────────────────────────────────────────────

/** recordClient() against a home of its own. */
function inHome<T>(home: string, fn: () => T): T {
  mkdirSync(home, { recursive: true });
  const before = process.env.JARILO_HOME;
  process.env.JARILO_HOME = home;
  try {
    return fn();
  } finally {
    process.env.JARILO_HOME = before;
  }
}

function testClientFile(kit: TestKit, dir: string): void {
  const flush = (ingest as unknown as { flushClients?: () => void }).flushClients;
  const now = Date.parse('2026-04-01T00:00:00Z');

  const shared = join(dir, 'clients-shared');
  inHome(shared, () => {
    ingest.recordClient('lowf-other', 'example-kept', '1.0.0', now);
    for (let i = 0; i < 60; i += 1) ingest.recordClient('lowf-many', `example-p${i}`, null, now + 10_000 * (i + 1));
    flush?.();
  });
  const all = ingest.readClients(shared);
  const many = all.filter((c) => c.owner === 'lowf-many');
  kit.assert(many.length === 50 && many[0]?.project === 'example-p10' && all.some((c) => c.owner === 'lowf-other'),
    `one owner holds at most 50 entries, its least recently seen dropped first, and another owner's stays (${
      many.length}, first ${many[0]?.project})`);

  const paced = join(dir, 'clients-paced');
  const seen = () => ingest.readClients(paced).map((c) => c.project).join();
  const got = inHome(paced, () => {
    const wrote = [ingest.recordClient('robin', 'example-a', null, now)];
    wrote.push(ingest.recordClient('robin', 'example-b', null, now + 1_000));
    const early = seen();
    wrote.push(ingest.recordClient('robin', 'example-c', null, now + 6_000));
    return { wrote: wrote.join(), early, late: seen() };
  });
  kit.assert(got.wrote === 'true,false,true' && got.early === 'example-a' && got.late === 'example-a,example-b,example-c',
    `the file is written at most once in 5 seconds, and what waited goes out with the next write (${JSON.stringify(got)})`);
}

async function testClientTimer(kit: TestKit, dir: string): Promise<void> {
  const home = join(dir, 'clients-idle');
  const seen = () => ingest.readClients(home).map((c) => c.project).join();
  const began = Date.now();
  inHome(home, () => {
    ingest.recordClient('robin', 'example-a', null);
    ingest.recordClient('robin', 'example-b', null);
  });
  const atOnce = seen();
  await until(() => seen() !== atOnce, 8_000);
  const took = Date.now() - began;
  kit.assert(atOnce === 'example-a' && seen() === 'example-a,example-b' && took >= 4_500,
    `a change that waits is written when the five seconds are up, with no further call (${atOnce}; ${seen()}, ${took} ms)`);
}

/** The real gateway on 127.0.0.1, with a home and a log of its own. */
async function startGateway(kit: TestKit, home: string, extra: Record<string, string> = {}) {
  mkdirSync(home, { recursive: true });
  const port = await freePort();
  const token = randomUUID().replace(/-/g, '');
  const log = join(home, 'gateway.log');
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      ...kit.gatewayEnv(),
      JARILO_HOME: home,
      JARILO_LOG: log,
      JARILO_LOG_SOURCE: `${kit.LOG_TAG}.low-findings-test`,
      JARILO_GATEWAY_HOST: '127.0.0.1',
      JARILO_GATEWAY_PORT: String(port),
      JARILO_GATEWAY_TOKEN: token,
      JARILO_GATEWAY_TLS_CERT: '',
      JARILO_GATEWAY_TLS_KEY: '',
      QDRANT_COLLECTION: kit.TEST_COLLECTION,
      REDIS_PREFIX: kit.TEST_REDIS_PREFIX,
      ...extra,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  let gone = false;
  const exited = new Promise<void>((resolve) => child.once('close', () => { gone = true; resolve(); }));
  await until(() => stderr.includes('redis prefix:') || gone, 20_000);
  const url = `http://127.0.0.1:${port}`;
  return {
    port, token, log, url, up: () => stderr.includes('redis prefix:'),
    clients: () => ingest.readClients(home).map((c) => c.project),
    async stop() {
      if (!gone) child.kill('SIGTERM');
      await exited;
    },
    async post(path: string, body: string, headers: Record<string, string> = {}) {
      const res = await fetch(`${url}${path}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, ...headers }, body,
      });
      return { status: res.status, raw: await res.text() };
    },
  };
}

async function testGatewayClients(kit: TestKit, dir: string): Promise<void> {
  const MCP = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const load = (args: Record<string, unknown>) => JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_load', arguments: args },
  });
  const valid = load({ currentTask: 'what is planned', format: 'bundle' });
  const from = (project: string) => ({ 'X-Jarilo-Project': project, 'X-Jarilo-Hook-Version': '0.0.1' });

  const gateway = await startGateway(kit, join(dir, 'accepted-home'));
  try {
    const invalid = await gateway.post('/mcp', load({ format: 'bundle' }), { ...MCP, ...from('example-lowf-invalid') });
    const refused = await gateway.post('/mcp', valid, { 'Content-Type': 'application/json', ...from('example-lowf-refused') });
    const before = gateway.clients().join();
    const accepted = await gateway.post('/mcp', valid, { ...MCP, ...from('example-lowf-ok') });
    kit.assert(invalid.raw.includes('"isError":true') && refused.status === 406 && accepted.status === 200
      && before === '' && gateway.clients().join() === 'example-lowf-ok',
    `on /mcp a client is recorded for an accepted tool call, not for a body that only looks like one (${
      refused.status}; before "${before}", after "${gateway.clients().join()}")`);
  } finally {
    await gateway.stop();
  }

  const home = join(dir, 'exit-home');
  const paced = await startGateway(kit, home, { QDRANT_URL: NO_STORE });
  try {
    const one = await paced.post('/ingest?session=lowf-exit-0001', 'x\n', from('example-first'));
    const two = await paced.post('/ingest?session=lowf-exit-0002', 'x\n', from('example-second'));
    const running = paced.clients().join();
    // At once: left running, the gateway's timer would write it.
    await paced.stop();
    await until(() => lines(join(home, 'pipeline.log')).filter((l) => l.includes('reason=store-unavailable')).length >= 2, 30_000);
    kit.assert(one.status === 202 && two.status === 202 && running === 'example-first'
      && paced.clients().join() === 'example-first,example-second',
    `a change still in memory is written when the gateway exits (running "${running}", stopped "${paced.clients().join()}")`);
  } finally {
    await paced.stop();
  }

  const failing = await startGateway(kit, join(dir, 'failing-home'), { QDRANT_URL: NO_STORE });
  try {
    const answer = await failing.post('/mcp', valid, { ...MCP, ...from('example-lowf-down') });
    kit.assert(answer.raw.includes('"isError":true') && failing.clients().join() === 'example-lowf-down',
      `a valid call that ran and failed, with the store down, still records its client (${failing.clients().join()})`);
  } finally {
    await failing.stop();
  }
}

// ── point 3: refusals of different kinds ─────────────────────────────

function testRefusalBuckets(kit: TestKit): void {
  const make = (ingest as unknown as {
    refusalBuckets?: (
      log: { warn(m: string, d: Payload): void; error(m: string, d: Payload): void },
      clock: () => number,
    ) => Buckets;
  }).refusalBuckets;
  const written: Array<[string, string, Payload]> = [];
  const buckets = make?.({
    warn: (message, data) => written.push(['warn', message, data]),
    error: (message, data) => written.push(['error', message, data]),
  }, () => 1_000);
  if (buckets) {
    for (let i = 0; i < 25; i += 1) buckets.unauthenticated.note('unauthenticated', { i });
    for (let i = 0; i < 13; i += 1) buckets.authenticated.note('refused', { owner: 'robin' });
    buckets.broken.note('authentication could not run', { error: 'x' });
    buckets.flush();
  }
  const of = (message: string) => written.filter((w) => w[1] === message);
  const rest = written.filter((w) => typeof w[2].count === 'number');
  kit.assert(of('unauthenticated').length === 10 && of('refused').length === 10 && of('refused')[0]?.[2].owner === 'robin'
    && rest.map((w) => w[2].count).join() === '15,3' && new Set(rest.map((w) => w[1])).size === 2,
  `each kind of refusal has its own ten a minute and its own counted remainder (${written.length} lines, ${rest.map((w) => w[2].count)})`);
  kit.assert(of('authentication could not run')[0]?.[0] === 'error' && of('refused')[0]?.[0] === 'warn',
    '"authentication could not run" is logged as an error, a refused caller as a warning');
}

/** An upload whose body is announced and never finished. */
function stalled(port: number, token: string, session: string) {
  const state: { status?: number } = {};
  const req = httpRequest({
    host: '127.0.0.1', port, path: `/ingest?session=${session}`, method: 'POST', agent: false,
    headers: { Authorization: `Bearer ${token}`, 'Content-Length': '64' },
  });
  req.on('response', (res) => { state.status = res.statusCode; res.resume(); });
  req.on('error', () => undefined);
  req.write('x\n');
  return { state, abort: () => req.destroy() };
}

async function testGatewayRefusals(kit: TestKit, dir: string): Promise<void> {
  const gateway = await startGateway(kit, join(dir, 'refusals-home'), { QDRANT_URL: NO_STORE });
  const open: Array<ReturnType<typeof stalled>> = [];
  try {
    for (let i = 0; i < 12; i += 1) await gateway.post('/mcp', '{}', { Authorization: 'Bearer no-such-token' });
    for (let i = 0; i < 4; i += 1) open.push(stalled(gateway.port, gateway.token, `lowf-stall-000${i}`));
    await sleep(500);
    const fifth = stalled(gateway.port, gateway.token, 'lowf-stall-0004');
    open.push(fifth);
    await until(() => fifth.state.status !== undefined, 5_000);
    const said = lines(gateway.log).filter((l) => l.includes('too many uploads at once'));
    kit.assert(fifth.state.status === 429 && said.length === 1 && said[0].includes('"owner"'),
      `after twelve unauthenticated requests a refused upload still has its line, with the owner (${fifth.state.status}, ${said.length})`);
  } finally {
    for (const r of open) r.abort();
    await gateway.stop();
  }
}

// ── point 4: reconcile --undo ────────────────────────────────────────

async function testUndo(kit: TestKit, dir: string): Promise<void> {
  const home = join(dir, 'undo-home');
  mkdirSync(home, { recursive: true });
  const owner = `lowf-undo-${Date.now()}`;
  const as = <T>(fn: () => Promise<T>): Promise<T> => runAsOwner(owner, fn);
  const earlier = '2026-01-02T03:04:05.000Z';

  const make = async (content: string, payload: Payload, tags: string[] = ['project:lowf-undo']) => as(async () => {
    const memory = await storeMemory({ content, tier: 'mid', tags, sessionId: 'lowf-undo', importance: 0.5 });
    await db.setPayload({ points: [memory.id], payload, wait: true });
    return memory.id;
  });
  const state = { state: true, tier: 'short' };
  const good = await make('The pochard barrier is down this week.', state);
  const goal = await make('Repaint the pochard lodge before spring.', state, ['project:lowf-undo', 'goal:active']);
  const lasting = await make('The pochard lodge has a slate roof.', { tier: 'mid' });
  const outside = await make('A leaflet says the pochard cafe is shut today.', { ...state, origin: 'external' });
  const beside = await make('The pochard ferry is out of service today.', state);
  const odd = await make('The pochard path is closed this month.', state);
  const applied = await make('The pochard kiosk is closed for stocktaking today.', { lastAccessed: earlier });
  const ids = [good, goal, lasting, outside, beside, odd, applied];

  const fileWith = (name: string, fields: Payload) => {
    const path = join(home, name);
    writeFileSync(path, JSON.stringify({
      createdAt: new Date().toISOString(),
      run: { considered: 0, picked: 0, calls: 0, failed: 0, privateLeftOut: 0 },
      records: [], ...fields,
    }));
    return path;
  };
  const reconcile = (...args: string[]) => {
    const out = spawnSync(process.execPath, [RECONCILE, ...args], {
      encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, ...kit.childEnv(), JARILO_HOME: home, JARILO_OWNER: owner, JARILO_REQUIRE_OWNER_CONTEXT: '1' },
    });
    return { status: out.status, out: `${out.stdout}${out.stderr}`.trim() };
  };
  const payloads = async () => as(async () => new Map((await db.retrieve({ ids, with_payload: true }))
    .map((p) => [String(p.id), (p.payload ?? {}) as Payload])));
  const shape = (p?: Payload) => `${p?.state === true ? 'state' : 'fact'}/${String(p?.tier)}`;

  try {
    const first = reconcile('--undo', fileWith('edited.json', {
      applied: [
        { id: good, tier: 'mid', lastAccessed: earlier }, { id: goal, tier: 'long' },
        { id: lasting, tier: 'long' }, { id: outside, tier: 'long' }, { id: randomUUID(), tier: 'mid' },
      ],
    }));
    const after = await payloads();
    kit.assert([goal, lasting, outside].map((id) => shape(after.get(id))).join() === 'state/short,fact/mid,state/short',
      `--undo touches only the owner's plain facts that are state now (${[goal, lasting, outside].map((id) => shape(after.get(id)))})`);
    kit.assert(first.status === 0 && first.out.includes('1 record(s)') && first.out.includes('3 record(s) skipped')
      && first.out.includes('Already gone: 1.'),
    `and counts what it skipped and what is gone (${first.out})`);
    kit.assert(shape(after.get(good)) === 'fact/mid' && after.get(good)?.lastAccessed === earlier,
      `the one it takes gets its tier and its lastAccessed back (${String(after.get(good)?.lastAccessed)})`);

    const second = reconcile('--undo', fileWith('tier.json', { applied: [{ id: beside, tier: 'mid' }, { id: odd, tier: 'forever' }] }));
    const then = await payloads();
    kit.assert(second.status === 0 && shape(then.get(beside)) === 'fact/mid' && shape(then.get(odd)) === 'state/short'
      && second.out.includes('1 record(s) skipped'),
    `a tier to restore that is not short, mid or long is skipped and counted, the rest undone (${shape(then.get(odd))}; ${second.out})`);

    const path = fileWith('apply.json', { records: [{ id: applied, tier: 'mid' }] });
    reconcile('--apply', path);
    const noted = (json(path).applied as Array<{ lastAccessed?: string }> | undefined)?.[0]?.lastAccessed;
    reconcile('--undo', path);
    const back = (await payloads()).get(applied);
    kit.assert(noted === earlier && back?.lastAccessed === earlier && shape(back) === 'fact/mid',
      `--apply records lastAccessed before it changes it, and --undo puts it back (${String(noted)}, ${String(back?.lastAccessed)})`);
  } finally {
    await as(() => db.delete({ points: ids, wait: true }));
  }
}

// ── point 7: the inject hook and a busy gateway ──────────────────────

async function testBusyGateway(kit: TestKit, dir: string): Promise<void> {
  const tmp = join(dir, 'inject-tmp');
  mkdirSync(tmp, { recursive: true });
  let asked = 0;
  let answer = (_n: number, res: ServerResponse): void => { res.writeHead(500).end('{}'); };
  const server = createHttpServer((req, res) => {
    req.resume();
    req.on('end', () => { asked += 1; answer(asked, res); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  const home = kit.makeGatewayHome('low-findings-inject', url, { token: 'stub-token' });

  const busy = (res: ServerResponse, status: number, retryAfter?: string) => {
    res.writeHead(status, retryAfter === undefined ? {} : { 'Retry-After': retryAfter }).end('{}');
  };
  const bundle = (res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [
      { type: 'text', text: 'STUB COMPACT' }, { type: 'text', text: 'STUB FULL' }, { type: 'text', text: '[]' },
    ] } }));
  };
  let session = 0;
  const inject = async (handler: typeof answer) => {
    asked = 0;
    answer = handler;
    const began = Date.now();
    const run = await kit.runInjectHook('gateway', { session_id: `lowf-inject-000${(session += 1)}`, prompt: 'what is the plan' },
      { TMPDIR: tmp, HOME: home, JARILO_PROJECT: '' });
    let context = run.stdout;
    try { context = JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string; } catch { /* nothing injected */ }
    return { context, asked, took: Date.now() - began };
  };

  try {
    const once = await inject((n, res) => (n === 1 ? busy(res, 503, '1') : bundle(res)));
    kit.assert(once.context.includes('STUB COMPACT') && once.asked === 2 && once.took >= 900,
      `a 503 with a short Retry-After is tried once more, after the wait (${once.asked} requests, ${once.took} ms)`);
    const still = await inject((_n, res) => busy(res, 429));
    kit.assert(still.context.includes('— gateway busy.') && still.asked === 2 && still.took >= 1_900,
      `a 429 with no Retry-After waits 2 s and is tried once, not more (${still.asked} requests, ${still.took} ms)`);
    const long = await inject((_n, res) => busy(res, 503, '4'));
    const other = await inject((_n, res) => busy(res, 500, '1'));
    kit.assert(long.asked === 1 && other.asked === 1 && long.context.includes('gateway busy') && other.context.includes('gateway HTTP 500'),
      `a longer Retry-After is not waited for, and no other status is sent again (${long.asked}, ${other.asked})`);
  } finally {
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  }
}

// ── point 8: an empty project ────────────────────────────────────────

async function testEmptyProject(kit: TestKit, created: string[]): Promise<void> {
  const none = [resolveProject('', undefined), resolveProject('', 'storefront')];
  kit.assert(none.every((name) => name === '') && resolveProject('unknown', undefined) !== 'unknown'
    && resolveProject('not a name', undefined) !== 'not a name',
  `an empty project argument is "no project"; "unknown" and junk still fall back (${JSON.stringify(none)})`);

  const answer = await kit.callTool('memory_goal', {
    description: 'Catalogue every smew nesting box along the northern dyke', status: 'active', project: '',
  });
  const id = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(answer.text)?.[0] ?? '';
  if (id) created.push(id);
  const [point] = id ? await db.retrieve({ ids: [id], with_payload: true }) : [];
  const tags = (point?.payload as { tags?: string[] } | undefined)?.tags;
  kit.assert(!!tags && tags.includes('goal:active') && !tags.some((t) => t.startsWith('project:')),
    `and a goal set with it is filed under no project (${JSON.stringify(tags)})`);
}

// ── point 9: three log lines ─────────────────────────────────────────

async function testCutLogs(kit: TestKit, created: string[]): Promise<void> {
  const log = process.env.JARILO_LOG!;
  const before = lines(log).length;
  const tags = Array.from({ length: 5 }, (_, i) => `lowf-${i}-${'Ξ'.repeat(2_000)}`);
  const memory = await storeMemory({
    content: 'The garganey weather vane points north when it is stuck.', tier: 'short', tags, sessionId: 'lowf-logs', importance: 0.3,
  });
  const result = await consolidateSession({
    sessionId: `lowf-${'Ϟ'.repeat(2_000)}`, sessionSummary: 'Looked at the garganey rain gauge.', memories: [],
  });
  created.push(memory.id, ...result.storedIds, ...(result.episodeId ? [result.episodeId] : []));

  const added = lines(log).slice(before);
  const count = (line: string, ch: string) => line.split(ch).length - 1;
  const stored = added.find((l) => l.includes('memory stored') && l.includes(memory.id)) ?? '';
  const cut = count(stored, 'Ξ');
  kit.assert(stored.includes('"tags":{"length":5,"first":[') && cut > 0 && cut <= 900,
    `"memory stored" logs tags as their number and the first three, cut (${cut} of the text)`);
  const named = ['consolidation started', 'consolidation complete', 'episode stored']
    .map((message) => added.find((l) => l.includes(message) && l.includes('Ϟ')) ?? '');
  const most = named.map((l) => count(l, 'Ϟ'));
  kit.assert(named.every((l) => l !== '') && most.every((n) => n === 295),
    `the consolidation and episode lines log at most 300 characters of a session id (${most})`);

  // A link key of the wrong type makes the housekeeping after a consolidation throw.
  const badLink = `${LINK_PREFIX}lowf-wrong-type`;
  await getRedis().set(badLink, 'a string where a hash is expected');
  try {
    const house = await consolidateSession({
      sessionId: `lowf-${'Ҕ'.repeat(2_000)}`, sessionSummary: 'Checked the garganey bilge pump.', memories: [],
    });
    created.push(...(house.episodeId ? [house.episodeId] : []));
  } finally {
    await getRedis().del(badLink);
  }
  const failed = lines(log).find((l) => l.includes('housekeeping after consolidation failed') && l.includes('Ҕ')) ?? '';
  kit.assert(count(failed, 'Ҕ') === 295,
    `and so does the line for housekeeping that failed (${count(failed, 'Ҕ')})`);
}
