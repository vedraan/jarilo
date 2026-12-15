// What one caller may cost the gateway and everyone behind it: no request stalls
// it, grows a file without bound or hands the extractor a flag; uploads and
// calls in flight are bounded; refusals are logged at a limited rate. And the
// smaller points of the same review.
// The rules for parts are at the top of version.test.ts.

import { sessionDirectory } from '../../session-files.js';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import { join, relative } from 'node:path';
import {
  clientsFile, cwdFromTarget, flushClients, readClients, recordClient, refusalLog, sanitizeSessionId, withoutHostPaths,
} from '../../mcp/gateway-ingest.js';
import { classifyBindAddress } from '../../mcp/gateway-listen.js';
import { projectNameFromPath, resolveProject } from '../../mcp/server-core.js';
import { addUser } from '../../identity.js';
import { db } from '../../memory/db.js';
import { checkClientHooks } from '../../ops/doctor.js';
import type { TestKit } from '../pipeline.test.js';

const ROOT = new URL('../../../', import.meta.url).pathname;
const SERVER = join(ROOT, 'dist', 'mcp', 'http-server.js');
const EXTRACT = join(ROOT, 'dist', 'pipeline', 'extract.js');
const HOOKS = join(ROOT, 'src', 'hooks');
/** An endpoint nothing listens on: an extractor that is given it stops at once. */
const NO_STORE = 'http://127.0.0.1:1';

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

/** A request whose body is announced and never finished, until the test says so. */
function stalled(port: number, path: string, token: string) {
  const state: { status?: number; headers?: IncomingHttpHeaders } = {};
  const req = httpRequest({
    host: '127.0.0.1', port, path, method: 'POST', agent: false,
    headers: { Authorization: `Bearer ${token}`, 'Content-Length': '64' },
  });
  req.on('response', (res) => {
    state.status = res.statusCode;
    state.headers = res.headers;
    res.resume();
  });
  req.on('error', () => undefined);
  req.write('x\n');
  return {
    state,
    finish: () => req.end('y'.repeat(62)),
    abort: () => req.destroy(),
  };
}

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[gw-hard] One caller cannot stall the gateway, fill its disk or memory, or steer the extractor');

  const dir = join(kit.fixtureDir, 'gateway-hardening');
  const tmp = join(dir, 'tmp');
  mkdirSync(tmp, { recursive: true });

  testPure(kit);
  testClientRecords(kit, dir);
  testDoctor(kit, dir);
  testArguments(kit, dir);
  testCaptureHook(kit, dir, tmp);
  await testStart(kit, dir);
  await testRequests(kit, dir);
  await testFlood(kit, dir);
  await testInFlight(kit, dir);
  await testRefusals(kit, dir);
  await testClientHooks(kit, dir, tmp);
}

// ── the gateway process ──────────────────────────────────────────────

/**
 * The real gateway on 127.0.0.1, with a home and a log of its own. Without
 * JARILO_GATEWAY: it has to set that on itself.
 */
async function startGateway(
  kit: TestKit,
  home: string,
  opts: { env?: Record<string, string>; keepOwnerUnset?: boolean } = {},
) {
  mkdirSync(home, { recursive: true });
  const port = await freePort();
  const token = randomUUID().replace(/-/g, '');
  const log = join(home, 'gateway.log');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...kit.gatewayEnv(),
    JARILO_HOME: home,
    JARILO_LOG: log,
    JARILO_LOG_SOURCE: `${kit.LOG_TAG}.gateway-hardening-test`,
    JARILO_GATEWAY_HOST: '127.0.0.1',
    JARILO_GATEWAY_PORT: String(port),
    JARILO_GATEWAY_TOKEN: token,
    JARILO_GATEWAY_TLS_CERT: '',
    JARILO_GATEWAY_TLS_KEY: '',
    QDRANT_COLLECTION: kit.TEST_COLLECTION,
    REDIS_PREFIX: kit.TEST_REDIS_PREFIX,
    ...opts.env,
  };
  delete env.JARILO_GATEWAY;
  if (opts.keepOwnerUnset) {
    delete env.JARILO_OWNER;
    delete env.JARILO_PRIVATE_PROJECTS;
  }
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  let code: number | null | undefined;
  const exited = new Promise<number | null>((resolve) => child.once('close', (c) => { code = c; resolve(c); }));
  const up = () => stderr.includes('redis prefix:');
  await until(() => up() || code !== undefined, 20_000);
  const url = `http://127.0.0.1:${port}`;

  return {
    home, port, token, url, log, up, stderr: () => stderr, exited,
    async stop() {
      if (code === undefined) child.kill('SIGTERM');
      await exited;
    },
    async upload(session: string, headers: Record<string, string> = {}, body = 'x\n') {
      const res = await fetch(`${url}/ingest?session=${session}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, ...headers }, body,
      });
      return { status: res.status, raw: await res.text() };
    },
    async post(body: string, headers: Record<string, string> = {}) {
      const res = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`, ...headers,
        },
        body,
      });
      return { status: res.status, raw: await res.text() };
    },
    async tool(name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) {
      return this.post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), headers);
    },
  };
}

// ── functions on their own ───────────────────────────────────────────

function testPure(kit: TestKit): void {
  const quoted = withoutHostPaths("open '/home/someone/x' and \"C:\\Users\\x\" or file:///etc/passwd now");
  kit.assert(quoted === "open '<path>' and \"<path>\" or file:<path> now",
    `every run that looks like an absolute path becomes <path>, up to a space or a quote (${quoted})`);
  const long = withoutHostPaths(`${'a'.repeat(5_000)} /home/someone`);
  kit.assert(long === 'a'.repeat(2_000), `only the first 2,000 characters are kept (${long.length})`);
  const began = performance.now();
  withoutHostPaths(`EAA '${'/'.repeat(2_000_000)}`);
  withoutHostPaths(`EAA '${'a:\\'.repeat(700_000)}`);
  const took = performance.now() - began;
  kit.assert(took < 200, `and the pass is quick whatever they are (${Math.round(took)} ms)`);

  kit.assert(sanitizeSessionId('--requeue') === null && sanitizeSessionId('-abcdefgh') === null
    && sanitizeSessionId('abcd-fgh') === 'abcd-fgh',
  'a session id may hold a dash and may not begin with one');

  kit.assert(cwdFromTarget('/mcp&cwd=/home/a&end') === null && cwdFromTarget('/mcp/cwd=/home/a&end') === null
    && cwdFromTarget('/mcp#?cwd=/home/a&end') === null,
  'the cwd parameter is not looked for before the first ? or after a #');
  kit.assert(cwdFromTarget('/mcp?cwd=/home/a&end#more') === '/home/a', 'and the query ends where a # begins');

  const nic = (address: string) => ({ address }) as NetworkInterfaceInfo;
  const classes = ['br-lan', 'br-0a1b2c3d', 'br-0a1b2c3d4e5f6', 'br-0a1b2c3d4e5g', 'br-0a1b2c3d4e5f', 'docker0', 'docker_gwbridge']
    .map((name) => `${name}=${classifyBindAddress('198.51.100.1', { [name]: [nic('198.51.100.1')] })}`);
  kit.assert(classes.join(' ') === 'br-lan=network br-0a1b2c3d=network br-0a1b2c3d4e5f6=network br-0a1b2c3d4e5g=network '
    + 'br-0a1b2c3d4e5f=bridge docker0=bridge docker_gwbridge=bridge',
  `only docker… and br- with twelve hex digits are bridges (${classes.join(' ')})`);

  // ── the refusal log, on a clock of the test's own ──
  const written: Array<[string, Record<string, unknown>]> = [];
  let now = 1_000;
  const refusals = refusalLog((message, data) => written.push([message, data]), () => now);
  for (let i = 0; i < 500; i += 1) refusals.note('refused', { i });
  const inFirstMinute = written.length;
  now += 60_000;
  refusals.note('refused', { i: 500 });
  kit.assert(inFirstMinute === 10 && written.length === 12 && written[10][1].count === 490 && written[11][1].i === 500,
    `ten a minute are written, the rest become one line with their count (${inFirstMinute}, ${JSON.stringify(written.slice(10))})`);
  refusals.flush();
  kit.assert(written.length === 12, 'and with nothing left to count, nothing is written');

  const here = projectNameFromPath(process.cwd());
  const ignored = ['bad name', '/home/x', 'a'.repeat(65), 'unknown'].map((value) => resolveProject(value, undefined));
  kit.assert(ignored.every((name) => name === here) && resolveProject('webapp', undefined) === 'webapp',
    `a project argument that is no project name is ignored, on stdio too (${JSON.stringify(ignored)})`);
}

// ── clients.json ─────────────────────────────────────────────────────

function testClientRecords(kit: TestKit, dir: string): void {
  const home = join(dir, 'clients-home');
  mkdirSync(home, { recursive: true });
  const before = process.env.JARILO_HOME;
  process.env.JARILO_HOME = home;
  try {
    const now = Date.parse('2026-03-01T00:00:00Z');
    recordClient('robin', 'example-one', '1.0.0', now);
    writeFileSync(clientsFile(home), '{"clients":[]}');
    const again = recordClient('robin', 'example-one', '2.0.0', now + 1_000);
    kit.assert(!again && read(clientsFile(home)) === '{"clients":[]}',
      'within a minute the answer comes from memory: the file is not touched');
    recordClient('robin', 'example-two', '1.0.0', now + 6_000);
    kit.assert(readClients(home).map((c) => c.project).join() === 'example-one,example-two',
      'and the file is written from what is held, not read again');
    for (let i = 0; i < 600; i += 1) recordClient(`robin-${Math.floor(i / 50)}`, `example-many-${i}`, null, now + 7_000 + i);
    flushClients();
    const kept = readClients(home);
    kit.assert(kept.length === 500 && kept[0].project === 'example-many-100' && kept.at(-1)?.project === 'example-many-599',
      `the file holds 500, the least recently seen dropped (${kept.length}, first ${kept[0]?.project})`);
  } finally {
    process.env.JARILO_HOME = before;
  }

  const blocked = join(dir, 'clients-blocked-home');
  mkdirSync(join(blocked, 'clients.json'), { recursive: true });
  process.env.JARILO_HOME = blocked;
  try {
    const now = Date.parse('2026-03-01T00:00:00Z');
    const attempt = (at: number) => {
      try { return String(recordClient('robin', 'example-one', '1.0.0', at)); } catch { return 'threw'; }
    };
    const got = [attempt(now), attempt(now + 1_000), attempt(now + 61_000)];
    kit.assert(got.join() === 'threw,false,threw',
      `a file that cannot be opened is tried once a minute, not once a request (${got})`);
  } finally {
    process.env.JARILO_HOME = before;
  }
}

function testDoctor(kit: TestKit, dir: string): void {
  const home = join(dir, 'doctor-home');
  mkdirSync(home, { recursive: true });
  const now = Date.parse('2026-03-31T12:00:00Z');
  const entry = (project: string, minutesAgo: number) =>
    ({ owner: 'robin', project, version: '0.0.1', seenAt: new Date(now - minutesAgo * 60_000).toISOString() });
  writeFileSync(join(home, 'clients.json'), JSON.stringify({
    clients: [entry('example-private', 0), ...Array.from({ length: 29 }, (_, i) => entry(`example-client-${i}`, i + 1))],
  }));
  const declared = process.env.JARILO_PRIVATE_PROJECTS;
  try {
    process.env.JARILO_PRIVATE_PROJECTS = 'Example-Private';
    const finding = checkClientHooks(ROOT, home, now);
    const named = finding.detail.split('; ').filter((part) => part.includes('robin/'));
    kit.assert(finding.level === 'warn' && named.length === 20 && finding.detail.endsWith('; and 10 more'),
      `the doctor names 20 of 30 stale clients and says how many more (${named.length}: …${finding.detail.slice(-60)})`);
    kit.assert(finding.detail.includes('robin/private:') && !finding.detail.includes('example-private'),
      'a private project is printed as "private", never by name');
    process.env.JARILO_PRIVATE_PROJECTS = 'not a project name!';
    const unread = checkClientHooks(ROOT, home, now);
    kit.assert(!unread.detail.includes('example-') && unread.detail.includes('robin/(project withheld)'),
      'while the declaration cannot be read, no project is named at all');
  } finally {
    if (declared === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
    else process.env.JARILO_PRIVATE_PROJECTS = declared;
  }
}

// ── the extractor's arguments ────────────────────────────────────────

function testArguments(kit: TestKit, dir: string): void {
  const home = join(dir, 'args-home');
  const failed = join(home, 'queue', 'failed');
  mkdirSync(failed, { recursive: true });
  const transcript = join(dir, 'args-transcript.jsonl');
  writeFileSync(transcript, '{}\n');
  writeFileSync(join(failed, 'gwhard-aside-01.json'), JSON.stringify({
    sessionId: 'gwhard-aside-01', transcriptPath: transcript, cwd: dir, project: 'example-open', enqueuedAt: new Date().toISOString(),
  }));
  const run = (args: string[], runHome: string = home) => spawnSync(process.execPath, [EXTRACT, ...args], {
    encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, ...kit.childEnv(), JARILO_HOME: runHome, JARILO_LOG: join(dir, 'args.log'), QDRANT_URL: NO_STORE },
  });
  const aside = () => existsSync(join(failed, 'gwhard-aside-01.json')) && !existsSync(join(home, 'queue', 'gwhard-aside-01.json'));

  const asValue = run(['--session', '--requeue']);
  kit.assert(aside() && !asValue.stdout.includes('requeued'),
    `after --session, "--requeue" is an id and requeues nothing (${asValue.status} ${asValue.stdout.trim()})`);

  const untouched = join(dir, 'args-never-home');
  const unknown = [['--bogus'], ['--requeue', '--bogus'], ['--session'], ['--sweep=1'], ['gwhard-aside-01']]
    .map((args) => run(args, args[0] === '--requeue' ? home : untouched));
  kit.assert(unknown.every((r) => r.status === 2 && r.stderr.includes('usage: extract.js')) && aside() && !existsSync(untouched),
    `an argument it does not know is exit 2 with the usage, before any work (${unknown.map((r) => r.status)})`);

  const real = run(['--requeue']);
  kit.assert(real.stdout.includes('requeued 1 entry'), `while --requeue on its own still requeues (${real.stdout.trim()})`);
}

// ── the host capture hook and the release ────────────────────────────

/** Every file under a directory, with its content's hash. */
function snapshot(root: string): string {
  const found: string[] = [];
  const walk = (at: string) => {
    for (const item of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, item.name);
      if (item.isDirectory()) walk(path);
      else found.push(`${relative(root, path)}:${createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 8)}`);
    }
  };
  walk(root);
  return found.sort().join(' ');
}

function testCaptureHook(kit: TestKit, dir: string, tmp: string): void {
  const root = join(dir, 'capture');
  const home = join(root, '.jarilo');
  const settings = join(root, '.claude', 'settings.json');
  mkdirSync(join(root, '.claude'), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(settings, '{"keep":true}\n');
  const transcript = kit.writeFixture('gateway-hardening-capture.jsonl', [
    { type: 'user', message: { role: 'user', content: 'How is the ferry ramp greased?' } },
  ]);
  const hook = (sessionId: string) => spawnSync('bash', [join(HOOKS, 'capture-session.sh')], {
    input: JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd: root, hook_event_name: 'SessionEnd' }),
    encoding: 'utf8', timeout: 30_000,
    env: {
      ...process.env, ...kit.hookEnv(), HOME: root, TMPDIR: tmp, JARILO_HOME: home, JARILO_PIPELINE: '',
      JARILO_EXTRACTOR: join(dir, 'no-extractor.js'),
    },
  });
  const queued = () => (existsSync(join(home, 'queue')) ? readdirSync(join(home, 'queue')) : []);

  const bad = ['../../.claude/settings', '-abcdefgh', '--requeue', 'short', 'gwhard.dotted-id', `gwhard-${'a'.repeat(64)}`];
  const runs = bad.map(hook);
  const log = read(join(home, 'pipeline.log'));
  kit.assert(runs.every((r) => r.status === 0 && r.stdout === '') && queued().length === 0
    && read(settings) === '{"keep":true}\n' && snapshot(root).split(' ').map((f) => f.split(':')[0]).join()
      === '.claude/settings.json,.jarilo/pipeline.log',
  `an id that is not one writes nothing outside JARILO_HOME and nothing into queue/ (${snapshot(root)})`);
  const said = log.split('\n').filter(Boolean);
  kit.assert(said.length === bad.length && said.every((l) => l.endsWith(' hook skipped: invalid session id'))
    && !/settings|abcdefgh|requeue|dotted/.test(log),
  `each says so in one line of pipeline.log that holds no part of the id (${said.length}: ${said[0]})`);
  const good = hook('gwhard-capture-0001');
  kit.assert(good.status === 0 && queued().join() === 'gwhard-capture-0001.json',
    `and an ordinary id is queued as before (${queued()})`);

  // ── the release ──
  const marker = join(sessionDirectory(tmp).dir, 'jarilo-injected--abcdefgh');
  writeFileSync(marker, '');
  spawnSync(process.execPath, [join(HOOKS, 'inject-context.mjs'), '--release'], {
    input: JSON.stringify({ session_id: '-abcdefgh' }), timeout: 30_000,
    env: { ...process.env, ...kit.hookEnv(), TMPDIR: tmp, JARILO_PIPELINE: '' },
  });
  kit.assert(existsSync(marker), 'the release takes no id that begins with a dash');
}

// ── the start ────────────────────────────────────────────────────────

async function testStart(kit: TestKit, dir: string): Promise<void> {
  const refused = async (name: string, config: string) => {
    const home = join(dir, name);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), config);
    const gateway = await startGateway(kit, home, { keepOwnerUnset: true });
    const up = gateway.up();
    const timer = setTimeout(() => void gateway.stop(), 5_000);
    const code = await gateway.exited;
    clearTimeout(timer);
    return { up, code, stderr: gateway.stderr().trim() };
  };
  for (const [what, config] of [
    ['a config.json that is not JSON', '{ not json'],
    ['an owner that is no owner id', '{"owner":"two words"}'],
    ['private projects that are no list of names', '{"privateProjects":"example-private"}'],
  ]) {
    const got = await refused(`start-${what.split(' ').join('-')}`, config);
    kit.assert(!got.up && got.code === 1 && got.stderr.split('\n').length === 1
      && got.stderr.startsWith('Refusing to start the gateway: '),
    `with ${what} the gateway does not start, and says why in one line (${got.code} ${got.stderr.slice(0, 140)})`);
  }

  const home = join(dir, 'start-read-once');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.json'), '{"owner":"gwhard-owner"}');
  const gateway = await startGateway(kit, home, { keepOwnerUnset: true });
  try {
    writeFileSync(join(home, 'config.json'), '{ broken after the start');
    const call = await gateway.tool('nothing_of_the_kind', {});
    kit.assert(gateway.up() && call.status === 200,
      `requests run as the owner read at start, whatever the file says later (${call.status} ${call.raw.slice(0, 100)})`);
  } finally {
    await gateway.stop();
  }
}

// ── one request ──────────────────────────────────────────────────────

async function testRequests(kit: TestKit, dir: string): Promise<void> {
  const gateway = await startGateway(kit, join(dir, 'requests-home'), {
    env: { JARILO_PRIVATE_PROJECTS: 'example-private', QDRANT_URL: process.env.QDRANT_URL ?? 'http://localhost:6333' },
  });
  const created: string[] = [];
  try {
    kit.assert(gateway.up(), `the gateway process started (${JSON.stringify(gateway.stderr().slice(-160))})`);

    // ── H1 ──
    let began = performance.now();
    const stall = await gateway.tool(`EAA '${'/'.repeat(200_000)}`, {});
    const took = Math.round(performance.now() - began);
    kit.assert(stall.status === 200 && took < 1_000, `a tool name of 200,000 slashes is answered in under a second (${took} ms)`);
    kit.assert(stall.raw.length < 2_500 && stall.raw.includes("EAA '////") && !stall.raw.includes('<path>'),
      `cut to its beginning, and a run of slashes with no name is no path (${stall.raw.length} bytes)`);
    began = performance.now();
    const next = await gateway.tool('nothing_of_the_kind', {});
    kit.assert(next.status === 200 && performance.now() - began < 1_000, `and the next request is answered too (${next.status})`);

    const quoting = await gateway.tool("x '/home/someone/x' 'C:\\Users\\x'", {});
    kit.assert(quoting.raw.split('<path>').length === 3 && !quoting.raw.includes('/home/someone') && !quoting.raw.includes('Users'),
      `an error text quoting two paths goes out with <path> twice (${quoting.raw.slice(0, 200)})`);
    await gateway.tool(`/zz/long ${'q'.repeat(5_000)}`, {});
    const logged = lines(gateway.log).filter((l) => l.includes('a tool failed'));
    kit.assert(logged.length > 0 && logged.every((l) => l.length < 500),
      `no log line holds more than 300 characters of it (${logged.map((l) => l.length)})`);

    // ── L5, a body that does not parse ──
    const garbled = await gateway.post('{"broken": zz-marker-zz');
    const said = lines(gateway.log).find((l) => l.includes('request body is not JSON')) ?? '';
    kit.assert(garbled.status === 400 && said.endsWith('{"length":23}') && !read(gateway.log).includes('zz-marker-zz'),
      `a body that does not parse is logged with a fixed sentence and its length, not quoted (${said.slice(-80)})`);

    // ── L3 and L5, a project argument ──
    const save = async (content: string, args: Record<string, unknown>) => {
      const answer = await gateway.tool('memory_save', { content, tier: 'mid', tags: ['gateway-hardening'], ...args },
        { 'X-Jarilo-Project': 'example-header' });
      const id = /Memory saved: ([0-9a-f-]{36})/.exec(answer.raw)?.[1];
      if (!id) return `(not saved: ${answer.raw.slice(0, 160)})`;
      created.push(id);
      const [point] = await db.retrieve({ ids: [id] });
      return ((point?.payload as { tags?: string[] } | undefined)?.tags ?? []).filter((t) => t.startsWith('project:')).join(',');
    };
    const plain = await save('The weathervane bearing is packed with grease each spring.', {});
    kit.assert(plain === 'project:example-header',
      `started without JARILO_GATEWAY, a call is still filed under the caller's project (${plain})`);
    await gateway.tool('memory_load', { currentTask: 'what is planned', project: 'zz not-a-name /x' },
      { 'X-Jarilo-Project': 'example-header' });
    const loaded = lines(gateway.log).filter((l) => l.includes('memory_load called')).pop() ?? '';
    kit.assert(loaded.includes('"project":"example-header"') && !read(gateway.log).includes('zz not-a-name'),
      `a project argument that is no project name is ignored and never logged (${loaded.slice(-120)})`);

    // ── H2, a batch ──
    const file = clientsFile(gateway.home);
    let writes = 0;
    const watcher = watch(gateway.home, (_event, name) => { if (name === 'clients.json') writes += 1; });
    // The most the SDK takes in one batch; a longer one is refused whole.
    const batch = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({
      jsonrpc: '2.0', id: i, method: 'tools/call',
      params: { name: 'memory_load', arguments: { currentTask: 'x', format: 'bundle', project: `example-arg-${i}` } },
    })));
    const answered = await gateway.post(batch, { 'X-Jarilo-Project': 'example-batch' });
    await sleep(500);
    watcher.close();
    const entries = readClients(gateway.home);
    kit.assert(entries.filter((c) => c.project.startsWith('example-arg')).length === 0
      && entries.filter((c) => c.project === 'example-batch').length === 1 && writes <= 1,
    `a batch of 100 loads naming 100 projects leaves the session's one entry and at most one write (${
      answered.status}, ${entries.length} entries, ${writes} writes)`);

    // ── H2, refused uploads ──
    const bad = await gateway.upload('short', { 'X-Jarilo-Project': 'example-refused' });
    const flag = await gateway.upload('--requeue', { 'X-Jarilo-Project': 'example-refused' });
    const dash = await gateway.upload('-abcdefgh', { 'X-Jarilo-Project': 'example-refused' });
    const empty = await gateway.upload('gwhard-empty-0001', { 'X-Jarilo-Project': 'example-refused' }, '');
    kit.assert([bad, flag, dash, empty].every((r) => r.status === 400)
      && !read(file).includes('example-refused') && !existsSync(join(gateway.home, 'queue')),
    `a refused upload (bad id, leading dash, empty) is 400, queues nothing and records no client (${
      [bad, flag, dash, empty].map((r) => r.status)})`);
  } finally {
    await gateway.stop();
    if (created.length) await db.delete({ points: created, wait: true });
  }
}

/** 600 uploads under 600 names, on a gateway of their own: they use up its hourly allowance. */
async function testFlood(kit: TestKit, dir: string): Promise<void> {
  const gateway = await startGateway(kit, join(dir, 'flood-home'), { env: { QDRANT_URL: NO_STORE } });
  try {
    const statuses = new Set<number>();
    for (let i = 0; i < 600; i += 1) {
      const id = `gwhard-flood-${String(i).padStart(4, '0')}`;
      statuses.add((await gateway.upload(id, { 'X-Jarilo-Project': `example-flood-${i}` })).status);
    }
    const over = await gateway.upload('gwhard-flood-over', { 'X-Jarilo-Project': 'example-over' });
    // The extractors it started find no store and end; let them, before the next test.
    await until(() => lines(join(gateway.home, 'pipeline.log')).filter((l) => l.includes('reason=store-unavailable')).length >= 60, 60_000);
    // What still waited is written as the gateway exits.
    await gateway.stop();
    const entries = readClients(gateway.home);
    kit.assert([...statuses].join() === '202' && entries.length === 50,
      `600 uploads of one owner under 600 project names leave 50 entries (${[...statuses]}, ${entries.length})`);
    kit.assert(over.status === 429 && !read(clientsFile(gateway.home)).includes('example-over'),
      `one past the upload limit is still 429, and records nothing (${over.status})`);
  } finally {
    await gateway.stop();
  }
}

// ── what is in flight ────────────────────────────────────────────────

async function testInFlight(kit: TestKit, dir: string): Promise<void> {
  const home = join(dir, 'inflight-home');
  mkdirSync(home, { recursive: true });
  const users = ['gwhard-u1', 'gwhard-u2', 'gwhard-u3', 'gwhard-u4'].map((id) => addUser(id, {}, home).token);
  const gateway = await startGateway(kit, home, { env: { QDRANT_URL: NO_STORE } });
  const open: Array<ReturnType<typeof stalled>> = [];
  let n = 0;
  const uploading = (token: string) => {
    n += 1;
    const one = stalled(gateway.port, `/ingest?session=gwhard-stall-${String(n).padStart(4, '0')}`, token);
    open.push(one);
    return one;
  };
  const statuses = (list: Array<ReturnType<typeof stalled>>) => list.map((r) => r.state.status ?? '-').join('');
  try {
    // ── per owner ──
    const four = Array.from({ length: 4 }, () => uploading(gateway.token));
    await sleep(500);
    const fifth = uploading(gateway.token);
    await until(() => fifth.state.status !== undefined, 5_000);
    kit.assert(statuses(four) === '----' && fifth.state.status === 429 && Number(fifth.state.headers?.['retry-after']) > 0,
      `while four uploads of one owner stall, a fifth is 429 with Retry-After, its body unread (${
        statuses(four)} ${fifth.state.status} ${fifth.state.headers?.['retry-after']})`);
    four[0].finish();
    await until(() => four[0].state.status !== undefined, 5_000);
    const after = uploading(gateway.token);
    await sleep(500);
    kit.assert(four[0].state.status === 202 && after.state.status === undefined,
      `once one of them ends, another is taken (${four[0].state.status} ${after.state.status ?? 'taken'})`);

    // ── for the whole gateway ──
    const others = users.slice(0, 3).flatMap((token) => Array.from({ length: 4 }, () => uploading(token)));
    await sleep(500);
    const seventeenth = uploading(users[3]);
    await until(() => seventeenth.state.status !== undefined, 5_000);
    kit.assert(others.every((r) => r.state.status === undefined) && seventeenth.state.status === 429,
      `with 16 arriving in all, one more is 429, also from an owner with none (${statuses(others)} ${seventeenth.state.status})`);

    // ── aborted, the places come back ──
    for (const r of open) r.abort();
    await sleep(1_000);
    const again = [gateway.token, ...users.slice(0, 3)].flatMap((token) => Array.from({ length: 4 }, () => uploading(token)));
    await sleep(700);
    kit.assert(again.every((r) => r.state.status === undefined),
      `after 16 aborted uploads there is room for 16 again (${statuses(again)})`);
    for (const r of again) r.abort();

    // ── /mcp ──
    const calling = (token: string) => { const one = stalled(gateway.port, '/mcp', token); open.push(one); return one; };
    const holders = [gateway.token, ...users.slice(0, 3)];
    for (let round = 1; round <= 2; round += 1) {
      const calls = holders.flatMap((token) => Array.from({ length: 16 }, () => calling(token)));
      await sleep(1_000);
      const more = calling(users[3]);
      await until(() => more.state.status !== undefined, 5_000);
      kit.assert(calls.every((r) => r.state.status === undefined) && more.state.status === 503,
        round === 1
          ? `64 calls in flight are held, the next is 503 (${calls.filter((r) => r.state.status !== undefined).length} answered, ${more.state.status})`
          : `after 64 aborted calls, 64 are held again and the next is 503 (${more.state.status})`);
      for (const r of calls) r.abort();
      await sleep(1_000);
    }
    const real = await gateway.tool('nothing_of_the_kind', {});
    kit.assert(real.status === 200, `and with none open a call is answered (${real.status})`);
  } finally {
    for (const r of open) r.abort();
    await gateway.stop();
  }
}

// ── refusals in the log ──────────────────────────────────────────────

async function testRefusals(kit: TestKit, dir: string): Promise<void> {
  const home = join(dir, 'refusals-home');
  const gateway = await startGateway(kit, home, { env: { QDRANT_URL: NO_STORE } });
  const knock = async (path: string, token = 'no-such-token') => {
    const res = await fetch(`${gateway.url}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{}' });
    await res.text();
    return res.status;
  };
  try {
    const before = lines(gateway.log).length;
    const statuses = [await knock(`/${'z'.repeat(5_000)}`)];
    statuses.push(...await Promise.all(Array.from({ length: 499 }, () => knock('/mcp'))));
    const added = lines(gateway.log).slice(before);
    kit.assert(statuses.every((s) => s === 401) && added.length >= 1 && added.length <= 11,
      `500 refused requests add at most 11 lines (${added.length})`);
    const first = added[0] ?? '';
    kit.assert(first.includes(`"url":"/${'z'.repeat(199)}"`), `the path is cut to 200 characters (line of ${first.length})`);

    // ── a users file that cannot be read ──
    const unreadable = () => lines(gateway.log).filter((l) => l.includes('users file unreadable')).length;
    writeFileSync(join(home, 'users.json'), 'not json');
    for (let i = 0; i < 20; i += 1) await knock('/mcp');
    const once = unreadable();
    const operator = await gateway.tool('nothing_of_the_kind', {});
    writeFileSync(join(home, 'users.json'), 'still not json, and longer');
    for (let i = 0; i < 20; i += 1) await knock('/mcp');
    kit.assert(once === 1 && unreadable() === 2 && operator.status === 200,
      `"users file unreadable" is logged once for each state of the file, and the operator still gets in (${once}, ${
        unreadable()}, ${operator.status})`);
    writeFileSync(join(home, 'users.json'), '{"users":[]}');
    await knock('/mcp');
    writeFileSync(join(home, 'users.json'), 'not json');
    await knock('/mcp');
    kit.assert(unreadable() === 3, `and again when it breaks after being read (${unreadable()})`);
  } finally {
    await gateway.stop();
  }
}

// ── the client hooks ─────────────────────────────────────────────────

async function testClientHooks(kit: TestKit, dir: string, tmp: string): Promise<void> {
  const seen: string[] = [];
  let answer: (res: ServerResponse) => void = () => undefined;
  const serve = async (handle: (url: string, res: ServerResponse) => void) => {
    const server = createHttpServer((req, res) => {
      req.resume();
      req.on('end', () => handle(req.url ?? '', res));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  };
  const stub = await serve((url, res) => { seen.push(url); answer(res); });
  const elsewhere: string[] = [];
  const other = await serve((url, res) => { elsewhere.push(url); res.writeHead(200).end('{}'); });

  const bundle = (patterns: unknown[], full = 'STUB CONTEXT') => (res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [
      { type: 'text', text: 'STUB COMPACT' }, { type: 'text', text: full }, { type: 'text', text: JSON.stringify(patterns) },
    ] } }));
  };
  const redirect = (res: ServerResponse) => { res.writeHead(307, { location: `${other.url}/mcp` }).end(); };

  const home = kit.makeGatewayHome('gateway-hardening-container', `${stub.url}/mcp`, { token: 'stub-token' });
  let n = 0;
  const inject = async (prompt = 'what is the plan', session = `gwhard-inject-${(n += 1)}`) => {
    const run = await kit.runInjectHook('gateway', { session_id: session, prompt }, { TMPDIR: tmp, HOME: home, JARILO_PROJECT: '' });
    let context = '';
    try { context = JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string; } catch { /* nothing injected */ }
    return { ...run, context, session };
  };
  const transcript = kit.writeFixture('gateway-hardening-upload.jsonl', [
    { type: 'user', message: { role: 'user', content: 'How is the kiln loaded?' } },
  ]);
  // spawn, not spawnSync: the stub answers from this process.
  const capture = (containerHome: string, session: string) => new Promise<{ status: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [join(HOOKS, 'sandbox-capture.mjs')], {
      env: { ...process.env, ...kit.hookEnv(), HOME: containerHome, TMPDIR: tmp, JARILO_PROJECT: '', JARILO_PIPELINE: '' },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stderr }));
    child.stdin.end(JSON.stringify({ session_id: session, transcript_path: transcript }));
  });

  try {
    // ── L7: a redirect ──
    answer = redirect;
    const redirected = await inject();
    const captured = await capture(home, 'gwhard-capture-redirect');
    kit.assert(seen.length === 2 && elsewhere.length === 0,
      `neither hook follows a redirect (${seen.length} asked, ${elsewhere.length} elsewhere)`);
    kit.assert(redirected.status === 0 && redirected.context.includes('[Jarilo memory unavailable — gateway unreachable')
      && captured.status === 0 && captured.stderr.includes('could not reach'),
    `it is a failure in both (${redirected.context.slice(0, 70)} / ${captured.stderr.trim()})`);

    // ── L7: a response past 2 MB ──
    answer = bundle([], 'x'.repeat(2_100_000));
    const huge = await inject();
    kit.assert(huge.context.includes('[Jarilo memory unavailable — gateway response too large') && huge.context.length < 600,
      `a response past 2 MB is a failure (${huge.context.slice(0, 90)})`);
    answer = bundle([], 'x'.repeat(1_500_000));
    const large = await inject();
    kit.assert(large.context.includes('STUB COMPACT'), `and one below it is read (${large.context.slice(-20)})`);

    // ── L7: too many patterns ──
    answer = bundle(Array.from({ length: 250 }, (_, i) => ({ name: `example-many-${i}`, cues: ['zz never said'], reaction: '', links: [] })));
    const many = await inject();
    const held = JSON.parse(read(join(sessionDirectory(tmp).dir, `jarilo-injected-${many.session}.patterns`)) || '[]') as Array<{ name: string }>;
    kit.assert(held.length === 200 && held.at(-1)?.name === 'example-many-199',
      `of 250 patterns from a gateway the first 200 are kept (${held.length})`);

    // ── L7: many slow regex cues ──
    answer = bundle(Array.from({ length: 40 }, (_, i) => ({
      name: `example-slow-${i}`, cues: ['/(\\w+\\s?)+$/'], reaction: 'never', links: [],
    })));
    await inject('nothing to match yet', 'gwhard-inject-slow');
    const began = Date.now();
    const slow = await inject(`${'a'.repeat(60)}!`, 'gwhard-inject-slow');
    const took = Date.now() - began;
    const cut = slow.stderr.split('\n').filter((l) => l.includes('exceeded 50 ms')).length;
    kit.assert(slow.status === 0 && cut >= 1 && cut <= 4 && /not tried on this prompt/.test(slow.stderr) && took < 1_500,
      `40 cues that backtrack for good cost one prompt 150 ms, not 40 × 50 (${cut} timed out, ${took} ms)`);

    // ── L8: the upload URL ──
    answer = (res) => { res.writeHead(202).end('{}'); };
    const registered = kit.makeGatewayHome('gateway-hardening-params', `${stub.url}/mcp?cwd=\${PWD}&end&trace=1`, { token: 'stub-token' });
    seen.length = 0;
    await capture(registered, 'gwhard-capture-params');
    kit.assert(seen.join() === '/ingest?trace=1&session=gwhard-capture-params',
      `/mcp becomes /ingest, cwd and end go, any other parameter stays (${seen})`);
  } finally {
    await new Promise<void>((resolve) => stub.server.close(() => resolve()));
    await new Promise<void>((resolve) => other.server.close(() => resolve()));
  }
}
