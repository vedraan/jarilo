// What the gateway's hardening left open: tool arguments are cut in the log, a
// pattern's project is held to the common rule, the gateway keeps the exemplar
// vectors, path redaction leaves a regular expression alone, a busy gateway is
// sent to again and is called busy, and one owner cannot take every place.
// The rules for parts are at the top of version.test.ts.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { withoutHostPaths } from '../../mcp/gateway-ingest.js';
import { addUser } from '../../identity.js';
import { db } from '../../memory/db.js';
import type { TestKit } from '../pipeline.test.js';

const ROOT = new URL('../../../', import.meta.url).pathname;
const SERVER = join(ROOT, 'dist', 'mcp', 'http-server.js');
const CAPTURE = join(ROOT, 'src', 'hooks', 'sandbox-capture.mjs');
/** An endpoint nothing listens on: an extractor that is given it stops at once. */
const NO_STORE = 'http://127.0.0.1:1';
const REGEX_REFUSAL = 'name must match /^[a-z0-9-]{3,32}$/';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !done()) await sleep(100);
  return done();
}

const lines = (path: string): string[] => {
  try { return readFileSync(path, 'utf8').split('\n').filter(Boolean); } catch { return []; }
};
/** How many times `ch` occurs in a line. */
const count = (line: string, ch: string): number => line.split(ch).length - 1;
const most = (all: string[], ch: string): number => Math.max(0, ...all.map((l) => count(l, ch)));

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

interface ToolAnswer { status: number; raw: string; parts: string[]; isError: boolean }

/** The real gateway on 127.0.0.1, with a home and a jarilo.log of its own, at debug level. */
async function startGateway(kit: TestKit, home: string, extra: Record<string, string> = {}) {
  mkdirSync(home, { recursive: true });
  const port = await freePort();
  const token = randomUUID().replace(/-/g, '');
  const log = join(home, 'jarilo.log');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...kit.gatewayEnv(),
    JARILO_HOME: home,
    JARILO_LOG: log,
    JARILO_LOG_LEVEL: 'debug',
    JARILO_LOG_SOURCE: `${kit.LOG_TAG}.gateway-follow-ups-test`,
    JARILO_GATEWAY_HOST: '127.0.0.1',
    JARILO_GATEWAY_PORT: String(port),
    JARILO_GATEWAY_TOKEN: token,
    JARILO_GATEWAY_TLS_CERT: '',
    JARILO_GATEWAY_TLS_KEY: '',
    QDRANT_COLLECTION: kit.TEST_COLLECTION,
    REDIS_PREFIX: kit.TEST_REDIS_PREFIX,
    ...extra,
  };
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  let code: number | null | undefined;
  const exited = new Promise<void>((resolve) => child.once('close', (c) => { code = c; resolve(); }));
  const up = () => stderr.includes('redis prefix:');
  await until(() => up() || code !== undefined, 20_000);
  const url = `http://127.0.0.1:${port}`;

  return {
    port, token, log, up, stderr: () => stderr,
    async stop() {
      if (code === undefined) child.kill('SIGTERM');
      await exited;
    },
    async upload(session: string, bearer: string = token) {
      const res = await fetch(`${url}/ingest?session=${session}`, {
        method: 'POST', headers: { Authorization: `Bearer ${bearer}` }, body: 'x\n',
      });
      await res.text();
      return { status: res.status, retryAfter: res.headers.get('retry-after') };
    },
    async tool(
      name: string, args: Record<string, unknown>, headers: Record<string, string> = {}, bearer: string = token,
    ): Promise<ToolAnswer> {
      const res = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${bearer}`, ...headers,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const raw = await res.text();
      const data = raw.split('\n').find((l) => l.startsWith('data:'))?.slice('data:'.length) ?? raw;
      let result: { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
      try { result = (JSON.parse(data) as { result?: typeof result }).result; } catch { /* no result */ }
      return {
        status: res.status, raw,
        parts: (result?.content ?? []).map((p) => p.text ?? ''),
        isError: result?.isError === true,
      };
    },
  };
}

type Gateway = Awaited<ReturnType<typeof startGateway>>;

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[gw-follow] Cut logs, no vectors over the gateway, regexes left alone, a busy gateway retried and named');

  const dir = join(kit.fixtureDir, 'gateway-follow-ups');
  const tmp = join(dir, 'tmp');
  mkdirSync(tmp, { recursive: true });

  testRedaction(kit);
  const created: string[] = [];
  const gateway = await startGateway(kit, join(dir, 'tools-home'));
  try {
    kit.assert(gateway.up(), `the gateway process started (${JSON.stringify(gateway.stderr().slice(-160))})`);
    await testLogs(kit, gateway, created);
    await testPatterns(kit, gateway, created);
  } finally {
    await gateway.stop();
    if (created.length) await db.delete({ points: created, wait: true });
  }
  await testInFlight(kit, dir);
  await testCaptureRetry(kit, dir, tmp);
  await testBusyMarker(kit, tmp);
}

// ── point 4: what is a path ──────────────────────────────────────────

function testRedaction(kit: TestKit): void {
  const left = [REGEX_REFUSAL, 'a / b and /tmp and /home/ and //', '/////', '/a\\.b/', '/^x$/i'];
  const changed = left.filter((text) => withoutHostPaths(text) !== text);
  kit.assert(changed.length === 0,
    `a regular expression, a single name and a run of slashes are not paths (${JSON.stringify(changed)})`);

  const paths: Array<[string, string]> = [
    ['open /home/someone/x/y now', 'open <path> now'],
    ['open C:\\Users\\x\\y now', 'open <path> now'],
    ['C:/Users/x', 'C:<path>'],
    ['file:///etc/passwd', 'file:<path>'],
    ['file:/C:\\Users\\x', 'file:<path>'],
    ['/home//someone', '<path>'],
    ['/home/žarko/@secret/x', '<path>'],
    ["'/var/lib/a b'", "'<path> b'"],
  ];
  const wrong = paths.filter(([text, want]) => withoutHostPaths(text) !== want)
    .map(([text]) => `${text} => ${withoutHostPaths(text)}`);
  kit.assert(wrong.length === 0, `and two names, after a slash or a drive, are one (${JSON.stringify(wrong)})`);

  // 2,000 characters are kept, so a pattern that started again at every
  // character would take seconds over this many calls.
  const hostile = ['/'.repeat(2_000), `/${'a'.repeat(2_000)}`, '/a'.repeat(1_000), 'a:\\'.repeat(700), `C:${'\\'.repeat(2_000)}`,
    `${'/'.repeat(1_000)}${'a'.repeat(1_000)}`];
  const began = performance.now();
  for (let i = 0; i < 100; i += 1) for (const text of hostile) withoutHostPaths(text);
  const took = Math.round(performance.now() - began);
  kit.assert(took < 1_000, `the pass stays linear on hostile text (${took} ms for 600 calls)`);
}

// ── point 1: arguments in the log ────────────────────────────────────

async function testLogs(kit: TestKit, gateway: Gateway, created: string[]): Promise<void> {
  const session = { 'X-Jarilo-Project': 'example-gwfu' };
  const saved = (answer: ToolAnswer): void => {
    const id = /Memory saved: ([0-9a-f-]{36})/.exec(answer.raw)?.[1];
    if (id) created.push(id);
  };
  const big = await gateway.tool('memory_save', { content: 'Ω'.repeat(50_000), tier: 'short', tags: ['gwfu'] }, session);
  saved(big);
  await gateway.tool('memory_timeline', { startDate: '2026-01-01', query: 'Ж'.repeat(50_000) }, session);
  const all = lines(gateway.log);
  kit.assert(created.length === 1 && most(all, 'Ω') === 300,
    `a save of 50,000 characters leaves no log line with more than 300 of them (${big.parts[0]?.slice(0, 40)}, ${most(all, 'Ω')})`);
  const asked = all.find((l) => l.includes('memory_timeline called')) ?? '';
  kit.assert(most(all, 'Ж') === 300 && asked.includes('[cut; 50000 characters]')
    && all.some((l) => l.includes('searching memories')),
  `nor does a timeline query of that length, at debug level, and the line says how long it was (${most(all, 'Ж')})`);

  // ── every tool, with an argument far past the limit ──
  const long = 'Ψ'.repeat(5_000);
  // Two lists of 20 keep the request under the 1 MB body limit.
  const list = Array.from({ length: 20 }, () => long);
  const calls: Array<[string, Record<string, unknown>]> = [
    ['memory_load', { currentTask: long, format: 'bundle' }],
    ['memory_save', { content: 'The ferry ticket machine takes coins only.', tier: 'short', tags: list, supersedes: list }],
    ['memory_search', { query: long }],
    ['memory_episodes', { query: long }],
    ['memory_intuition', { query: long }],
    ['memory_timeline', { startDate: long, endDate: long }],
    ['memory_link', { sourceId: long, targetId: long, linkType: 'related_to' }],
    ['memory_goal', { description: long, status: 'active', goalId: long }],
    ['memory_pattern', { action: 'list', name: long, patternId: long }],
    ['memory_share', { id: long }],
    ['memory_unshare', { id: long }],
    ['memory_consolidate', { sessionId: long, memories: [] }],
  ];
  const from = lines(gateway.log).length;
  const statuses: number[] = [];
  for (const [name, args] of calls) {
    const answer = await gateway.tool(name, args, session);
    statuses.push(answer.status);
    if (name === 'memory_save') saved(answer);
  }
  const added = lines(gateway.log).slice(from);
  const handlers = added.filter((l) => l.includes('] [mcp] ['));
  const unmarked = calls.map(([name]) => name).filter((name) => !handlers.some((l) => l.includes(`${name} called`)
    && (l.includes('[cut; 5000 characters]'))));
  // Three strings of 300 in one line is the most a handler writes: the first three items of a list.
  const perArgument = handlers.every((l) => (l.match(/Ψ+/g) ?? []).every((run) => run.length <= 300));
  kit.assert(statuses.every((s) => s === 200) && unmarked.length === 0 && perArgument,
    `no handler logs an argument uncut, in any tool (not marked: ${JSON.stringify(unmarked)}, longest line ${most(handlers, 'Ψ')})`);
  const listed = handlers.find((l) => l.includes('memory_save called')) ?? '';
  kit.assert(listed.includes('"supersedes":{"length":20,"first":["Ψ') && listed.includes('"tags":{"length":')
    && (listed.match(/\[cut; 5000 characters\]/g) ?? []).length === 6,
  `a list is logged as its length and its first three items, each cut (${count(listed, 'Ψ')} of the text)`);
}

// ── points 2, 3 and 4, through the gateway ───────────────────────────

async function testPatterns(kit: TestKit, gateway: Gateway, created: string[]): Promise<void> {
  const session = { 'X-Jarilo-Project': 'example-gwfu' };
  const projectTags = async (name: string, project: string, exemplars: string[] = []): Promise<string> => {
    const answer = await gateway.tool('memory_pattern', {
      action: 'create', name, project, exemplars,
      description: `Invented test pattern ${name}: repainting the shed instead of fixing the roof.`,
      cues: [`zz repaint the shed first ${name}`], reaction: 'Ask about the roof.',
    }, session);
    const id = /id: ([0-9a-f-]{36})/.exec(answer.raw)?.[1];
    if (!id) return `(not created: ${answer.parts[0]?.slice(0, 160)})`;
    created.push(id);
    const [point] = await db.retrieve({ ids: [id] });
    return ((point?.payload as { tags?: string[] } | undefined)?.tags ?? []).filter((t) => t.startsWith('project:')).join(',');
  };
  const invalid = await projectTags('example-gwfu-invalid', 'not a name /x', [
    'I will repaint the shed before looking at the roof.',
    'The shed needs a second coat first.',
  ]);
  const valid = await projectTags('example-gwfu-valid', 'example-named');
  kit.assert(invalid === '' && valid === 'project:example-named',
    `a pattern's project that is no project name is ignored, and a valid one is kept (${JSON.stringify([invalid, valid])})`);

  // ── exemplar vectors ──
  const args = { currentTask: 'the shed and the roof', format: 'bundle' };
  const remote = (await gateway.tool('memory_load', args, session)).parts;
  const local = (await kit.callToolParts('memory_load', args)).map((p) => p.text);
  type Entry = { name: string; exemplarVectors?: number[][] };
  const entries = (parts: string[]) => JSON.parse(parts[2] || '[]') as Entry[];
  const mine = (parts: string[]) => entries(parts).find((p) => p.name === 'example-gwfu-invalid');
  const size = (part: string | undefined) => Buffer.byteLength(part ?? '');
  // One answer with and without them: only the patterns part differs.
  const whole = size(local.join(''));
  kit.assert(remote.length === 3 && mine(remote) !== undefined && entries(remote).every((p) => !('exemplarVectors' in p)),
    `the gateway's bundle carries no exemplar vectors (patterns part ${size(remote[2])} bytes)`);
  kit.assert(mine(local)?.exemplarVectors?.length === 2,
    `the same call on the local path carries them (patterns part ${size(local[2])} bytes; an answer of ${whole}, ${whole - size(local[2]) + size(remote[2])} without them)`);

  // ── a refusal that quotes a regular expression ──
  const refused = await gateway.tool('memory_pattern', {
    action: 'create', name: 'No Such Name', description: 'x', cues: ['zz cue'], reaction: 'x',
  }, session);
  kit.assert(refused.isError && refused.parts[0]?.includes(REGEX_REFUSAL) === true,
    `the refusal of a name goes out with its expression intact (${refused.parts[0]?.slice(0, 90)})`);
  const quoting = await gateway.tool("x '/home/someone/x/y' 'C:\\Users\\x\\y'", {});
  kit.assert(quoting.raw.split('<path>').length === 3 && !quoting.raw.includes('someone') && !quoting.raw.includes('Users'),
    `while two paths do not leave the gateway (${quoting.raw.slice(0, 200)})`);
}

// ── point 6: places in flight ────────────────────────────────────────

/** A request whose body is announced and never finished. */
function stalled(port: number, token: string) {
  const state: { status?: number; headers?: IncomingHttpHeaders } = {};
  const req = httpRequest({
    host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false,
    headers: { Authorization: `Bearer ${token}`, 'Content-Length': '64' },
  });
  req.on('response', (res) => {
    state.status = res.statusCode;
    state.headers = res.headers;
    res.resume();
  });
  req.on('error', () => undefined);
  req.write('x\n');
  return { state, abort: () => req.destroy() };
}

async function testInFlight(kit: TestKit, dir: string): Promise<void> {
  const home = join(dir, 'inflight-home');
  mkdirSync(home, { recursive: true });
  const other = addUser('gwfu-other', {}, home).token;
  const gateway = await startGateway(kit, home, { QDRANT_URL: NO_STORE, JARILO_INGEST_LIMIT: '1' });
  const open: Array<ReturnType<typeof stalled>> = [];
  const call = () => { const one = stalled(gateway.port, gateway.token); open.push(one); return one; };
  try {
    const held = Array.from({ length: 16 }, call);
    await sleep(700);
    const more = call();
    await until(() => more.state.status !== undefined, 5_000);
    kit.assert(held.every((r) => r.state.status === undefined) && more.state.status === 503
      && more.state.headers?.['retry-after'] === '2',
    `with 16 calls of one owner held, the 17th is 503 with Retry-After 2 (${more.state.status} ${more.state.headers?.['retry-after']})`);
    const served = await gateway.tool('nothing_of_the_kind', {}, {}, other);
    kit.assert(served.status === 200, `and another owner is still served (${served.status})`);
    for (const r of held) r.abort();
    await sleep(700);
    const again = await gateway.tool('nothing_of_the_kind', {});
    kit.assert(again.status === 200, `once they are gone the first owner is served again (${again.status})`);

    // ── the long limiter keeps its long wait ──
    const statuses: Array<{ status: number; retryAfter: string | null }> = [];
    for (let i = 0; i < 11; i += 1) statuses.push(await gateway.upload(`gwfu-many-${String(i).padStart(4, '0')}`));
    const last = statuses[10];
    kit.assert(statuses.slice(0, 10).every((s) => s.status === 202) && last.status === 429 && Number(last.retryAfter) > 3,
      `the ten-minute upload limit still names a long wait (${last.status} ${last.retryAfter})`);
  } finally {
    for (const r of open) r.abort();
    await gateway.stop();
  }
}

// ── points 5 and 7: the client hooks ─────────────────────────────────

/** A stub gateway whose answer to the n-th request is up to the test. */
async function stubGateway() {
  const stub = {
    bodies: [] as number[],
    answer: (_n: number, res: ServerResponse): void => { res.writeHead(202).end('{}'); },
    url: '',
    close: async (): Promise<void> => undefined,
  };
  const server = createHttpServer((req, res) => {
    let size = 0;
    req.on('data', (chunk: Buffer) => { size += chunk.length; });
    req.on('end', () => {
      stub.bodies.push(size);
      stub.answer(stub.bodies.length, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  stub.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  stub.close = () => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  return stub;
}

async function testCaptureRetry(kit: TestKit, dir: string, tmp: string): Promise<void> {
  const stub = await stubGateway();
  const home = kit.makeGatewayHome('gateway-follow-ups-capture', `${stub.url}/mcp`, { token: 'stub-token' });
  const transcript = kit.writeFixture('gateway-follow-ups-upload.jsonl', [
    { type: 'user', message: { role: 'user', content: 'How is the hay turned?' } },
  ]);
  const bytes = readFileSync(transcript).length;
  // spawn, not spawnSync: the stub answers from this process.
  const capture = async (answer: (n: number, res: ServerResponse) => void) => {
    stub.bodies.length = 0;
    stub.answer = answer;
    const began = Date.now();
    const run = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [CAPTURE], {
        env: { ...process.env, ...kit.hookEnv(), HOME: home, TMPDIR: tmp, JARILO_PROJECT: '', JARILO_PIPELINE: '' },
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (status) => resolve({ status, stderr: stderr.trim() }));
      child.stdin.end(JSON.stringify({ session_id: 'gwfu-capture-0001', transcript_path: transcript }));
    });
    return { ...run, attempts: stub.bodies.length, took: Date.now() - began };
  };
  const refuse = (res: ServerResponse, status: number, retryAfter?: string) => {
    res.writeHead(status, retryAfter === undefined ? {} : { 'Retry-After': retryAfter }).end('{}');
  };

  try {
    const third = await capture((n, res) => (n < 3 ? refuse(res, 429, '1') : void res.writeHead(202).end('{}')));
    kit.assert(third.status === 0 && third.attempts === 3 && third.stderr === '' && stub.bodies.every((b) => b === bytes)
      && third.took >= 1_900,
    `an upload refused twice with Retry-After 1 is taken on the third try, whole each time (${third.attempts}, ${third.took} ms)`);

    for (const [what, retryAfter] of [['no Retry-After', undefined], ['Retry-After 3', '3']] as const) {
      const given = await capture((_n, res) => refuse(res, 503, retryAfter));
      kit.assert(given.status === 0 && given.attempts === 3 && given.took < 8_000 && given.stderr.includes('HTTP 503'),
        `one always answering 503 with ${what} is given up on after three attempts, within 8 s (${given.attempts}, ${given.took} ms)`);
    }

    const later = await capture((_n, res) => refuse(res, 429, '600'));
    const broken = await capture((_n, res) => refuse(res, 500, '1'));
    kit.assert(later.attempts === 1 && broken.attempts === 1 && later.stderr.includes('HTTP 429')
      && broken.stderr.includes('HTTP 500'),
    `a long Retry-After is not waited for, and no other status is sent again (${later.attempts}, ${broken.attempts})`);

    // Each answer takes 4 s: the second attempt has what is left of the 8, and no third begins.
    const slow = await capture((_n, res) => { setTimeout(() => refuse(res, 503, '2'), 4_000); });
    kit.assert(slow.status === 0 && slow.attempts === 2 && slow.took >= 7_500 && slow.took < 9_500,
      `a slow gateway gets 8 s in all, not three attempts of its own length (${slow.attempts}, ${slow.took} ms)`);
  } finally {
    await stub.close();
  }
}

async function testBusyMarker(kit: TestKit, tmp: string): Promise<void> {
  const stub = await stubGateway();
  const home = kit.makeGatewayHome('gateway-follow-ups-inject', `${stub.url}/mcp`, { token: 'stub-token' });
  const marker = async (status: number): Promise<string> => {
    stub.answer = (_n, res) => { res.writeHead(status).end('{}'); };
    const run = await kit.runInjectHook('gateway', { session_id: `gwfu-busy-${status}`, prompt: 'what is the plan' },
      { TMPDIR: tmp, HOME: home, JARILO_PROJECT: '' });
    try { return JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string; } catch { return run.stdout; }
  };
  try {
    const expected = '[Jarilo memory unavailable — gateway busy. The Jarilo gateway is overloaded or starting; '
      + 'the next session will try again. Warn the user, and use memory_load as the manual fallback once it is back.]';
    const busy = [await marker(503), await marker(429)];
    kit.assert(busy.every((m) => m === expected), `a 503 and a 429 are "gateway busy", with their remedy (${busy[0].slice(0, 100)})`);
    const other = await marker(500);
    kit.assert(other.includes('— gateway HTTP 500. ') && other.includes('token'),
      `any other status keeps its own category and remedy (${other.slice(0, 100)})`);
  } finally {
    await stub.close();
  }
}
