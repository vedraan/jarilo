// The installers and what follows from them: whole-file writes that survive every
// kind of file, hooks that say which version they are and a gateway and doctor
// that notice, an upload kept through a configuration error, and the marker that
// closes a directory given in a URL.
// The rules for parts are at the top of version.test.ts.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { clientsFile, cwdFromTarget, directoryProject, readClients, recordClient } from '../../mcp/gateway-ingest.js';
import { db } from '../../memory/db.js';
import { checkClientHooks, runDoctor } from '../../ops/doctor.js';
import { runAsOwner } from '../../owner.js';
import { processSession } from '../../pipeline/extract.js';
import type { TestKit } from '../pipeline.test.js';

const ROOT = new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const SERVER = join(ROOT, 'dist', 'mcp', 'http-server.js');
const HOOKS = join(ROOT, 'src', 'hooks');
const MERGE = join(HOOKS, 'install-merge.cjs');
const VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;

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

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !done()) await new Promise((resolve) => setTimeout(resolve, 200));
  return done();
}

const read = (path: string): string => {
  try { return readFileSync(path, 'utf8'); } catch { return ''; }
};

/** kit.hookEnv(), for the helper below; set when the part runs. */
let hookDefaults: Record<string, string> = {};

/** Run one hook file as Claude Code does. Asynchronous: the stub gateway is in this process. */
function runHook(file: string, args: string[], payload: unknown, env: Record<string, string>): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file, ...args], {
      env: { ...process.env, ...hookDefaults, ...env }, stdio: ['pipe', 'ignore', 'ignore'],
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('close', (status) => { clearTimeout(timer); resolve(status); });
    child.stdin.on('error', () => { /* a hook that exits before reading */ });
    child.stdin.end(JSON.stringify(payload));
  });
}

// ── 1. whole-file writes ─────────────────────────────────────────────

/**
 * Loaded before the merge script: records each flush and rename, in order, and
 * makes rename fail with PROBE_RENAME_FAILS — a mount point cannot be made here.
 */
const PROBE = `
const fs = require('node:fs');
const { openSync, fsyncSync, renameSync, appendFileSync } = fs;
const paths = new Map();
let inside = false;
const record = (line) => { inside = true; appendFileSync(process.env.PROBE_LOG, line + '\\n'); inside = false; };
fs.openSync = (path, ...rest) => { const fd = openSync(path, ...rest); if (!inside) paths.set(fd, String(path)); return fd; };
fs.fsyncSync = (fd) => { record('fsync ' + paths.get(fd)); return fsyncSync(fd); };
fs.renameSync = (from, to) => {
  record('rename ' + from + ' ' + to);
  const code = process.env.PROBE_RENAME_FAILS;
  if (code) throw Object.assign(new Error(code + ': injected'), { code });
  return renameSync(from, to);
};
`;

function testWrites(kit: TestKit, dir: string): void {
  const base = join(dir, 'writes');
  mkdirSync(base, { recursive: true });
  const probe = join(base, 'probe.cjs');
  writeFileSync(probe, PROBE);

  const merge = (claudeDir: string, env: Record<string, string> = {}) => {
    const log = `${claudeDir}.probe`;
    rmSync(log, { force: true });
    const run = spawnSync(process.execPath, ['-r', probe, MERGE], {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env, ...kit.childEnv(),
        JARILO_CLAUDE_DIR: claudeDir,
        JARILO_CAPTURE_COMMAND: 'node jarilo-capture.mjs',
        JARILO_INJECT_COMMAND: 'node jarilo-inject.mjs --mode gateway',
        JARILO_RELEASE_COMMAND: 'node jarilo-inject.mjs --release',
        JARILO_DIRECTIVE: 'An example directive.',
        PROBE_LOG: log,
        PROBE_RENAME_FAILS: '',
        ...env,
      },
    });
    return { ...run, log: read(log).split('\n').filter(Boolean) };
  };
  const fresh = (name: string) => {
    const claudeDir = join(base, name);
    mkdirSync(claudeDir, { recursive: true });
    return claudeDir;
  };
  const hooked = (path: string) => read(path).includes('jarilo-inject.mjs --release');
  const leftovers = (...dirs: string[]) => dirs.flatMap((d) => readdirSync(d)).filter((name) => name.endsWith('.tmp'));
  const mode = (path: string) => statSync(path).mode & 0o777;
  const isLink = (path: string) => lstatSync(path).isSymbolicLink();

  // ── a dangling symlink ──
  const dangling = fresh('dangling');
  const dotfiles = fresh('dangling-dotfiles');
  symlinkSync('../dangling-dotfiles/settings.json', join(dangling, 'settings.json'));
  // A link to a link to nothing, with an absolute target.
  symlinkSync(join(dotfiles, 'CLAUDE.md'), join(dotfiles, 'CLAUDE.link'));
  symlinkSync(join(dotfiles, 'CLAUDE.link'), join(dangling, 'CLAUDE.md'));
  const through = merge(dangling);
  kit.assert(through.status === 0 && isLink(join(dangling, 'settings.json')) && hooked(join(dotfiles, 'settings.json'))
    && !isLink(join(dotfiles, 'settings.json')),
  `a relative symlink to a file that is not there yet is written through: the target is created, the link stays (exit ${through.status})`);
  kit.assert(isLink(join(dangling, 'CLAUDE.md')) && isLink(join(dotfiles, 'CLAUDE.link'))
    && read(join(dotfiles, 'CLAUDE.md')).includes('An example directive.') && leftovers(dangling, dotfiles).length === 0,
  'so is a chain of absolute links, and no temporary file is left');

  // ── a read-only file ──
  if (process.getuid?.() === 0) {
    console.log('  (running as root: a read-only file does not refuse a write, so those checks are left out)');
  } else {
    const readOnly = fresh('read-only');
    writeFileSync(join(readOnly, 'settings.json'), '{"theme":"dark"}\n');
    chmodSync(join(readOnly, 'settings.json'), 0o444);
    const refused = merge(readOnly);
    kit.assert(refused.status === 1 && refused.stderr.includes('EACCES') && read(join(readOnly, 'settings.json')) === '{"theme":"dark"}\n'
      && mode(join(readOnly, 'settings.json')) === 0o444 && !existsSync(join(readOnly, 'CLAUDE.md'))
      && refused.log.length === 0 && leftovers(readOnly).length === 0,
    `a read-only settings.json is not replaced: EACCES, the file untouched, nothing else written (exit ${refused.status})`);

    const second = fresh('read-only-md');
    writeFileSync(join(second, 'CLAUDE.md'), '# Mine\n');
    chmodSync(join(second, 'CLAUDE.md'), 0o444);
    const half = merge(second);
    kit.assert(half.status === 1 && half.stderr.includes('EACCES') && read(join(second, 'CLAUDE.md')) === '# Mine\n'
      && !existsSync(join(second, 'settings.json')),
    `a read-only CLAUDE.md refuses before settings.json is written, so no half install (exit ${half.status})`);

    const settled = fresh('read-only-settled');
    merge(settled);
    chmodSync(join(settled, 'settings.json'), 0o444);
    chmodSync(join(settled, 'CLAUDE.md'), 0o444);
    const again = merge(settled);
    kit.assert(again.status === 0 && again.log.length === 0,
      `a read-only file that needs no change is no obstacle (exit ${again.status})`);
  }

  // ── a mount point ──
  for (const code of ['EBUSY', 'EXDEV']) {
    const mounted = fresh(`mounted-${code}`);
    const settings = join(mounted, 'settings.json');
    writeFileSync(settings, '{"theme":"dark"}\n');
    writeFileSync(join(mounted, 'CLAUDE.md'), '# Mine\n');
    chmodSync(settings, 0o640);
    const inode = statSync(settings).ino;
    const inPlace = merge(mounted, { PROBE_RENAME_FAILS: code });
    kit.assert(inPlace.status === 0 && hooked(settings) && read(settings).includes('"theme": "dark"')
      && statSync(settings).ino === inode && mode(settings) === 0o640
      && read(join(mounted, 'CLAUDE.md')).includes('An example directive.') && leftovers(mounted).length === 0,
    `where rename fails with ${code} the file is written in place, its mode kept and the temporary file removed (exit ${inPlace.status})`);
  }
  const forbidden = fresh('rename-forbidden');
  writeFileSync(join(forbidden, 'settings.json'), '{"theme":"dark"}\n');
  const failed = merge(forbidden, { PROBE_RENAME_FAILS: 'EPERM' });
  kit.assert(failed.status !== 0 && read(join(forbidden, 'settings.json')) === '{"theme":"dark"}\n' && leftovers(forbidden).length === 0,
    `any other rename error is still an error: the file as it was, no temporary file (exit ${failed.status})`);

  // ── flushed, and what was already true ──
  const flushed = fresh('flushed');
  const real = fresh('flushed-real');
  writeFileSync(join(real, 'settings.json'), '{}\n');
  chmodSync(join(real, 'settings.json'), 0o600);
  symlinkSync(join(real, 'settings.json'), join(flushed, 'settings.json'));
  const ordered = merge(flushed);
  const renames = ordered.log.filter((line) => line.startsWith('rename '));
  kit.assert(ordered.status === 0 && renames.length === 2
    && renames.every((line) => ordered.log.indexOf(`fsync ${line.split(' ')[1]}`) === ordered.log.indexOf(line) - 1),
  `each temporary file is flushed to disk right before it is renamed (${ordered.log.map((l) => l.split(' ')[0]).join(', ')})`);
  kit.assert(isLink(join(flushed, 'settings.json')) && hooked(join(real, 'settings.json')) && mode(join(real, 'settings.json')) === 0o600,
    'a symlink to an existing file is written through, and the file keeps its mode');
  const before = statSync(join(real, 'settings.json'));
  const unchanged = merge(flushed);
  const after = statSync(join(real, 'settings.json'));
  kit.assert(unchanged.status === 0 && unchanged.log.length === 0 && after.ino === before.ino && after.mtimeMs === before.mtimeMs,
    'a run that changes nothing writes nothing');
}

// ── 2. versions: the installers and the hooks ────────────────────────

/** A `docker` that runs the container installer's calls against a directory. */
const FAKE_DOCKER = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const { copyFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const inside = (path) => process.env.FAKE_CONTAINER + path;
const [command, ...args] = process.argv.slice(2);
if (command === 'cp') {
  copyFileSync(args[0], inside(args[1].slice(args[1].indexOf(':') + 1)));
  process.exit(0);
}
const env = {};
while (args[0].startsWith('-')) {
  const flag = args.shift();
  if (flag === '-u') args.shift();
  if (flag === '-e') { const pair = args.shift(); env[pair.slice(0, pair.indexOf('='))] = pair.slice(pair.indexOf('=') + 1); }
}
args.shift(); // the container
const [program, ...rest] = args;
if (program === 'mkdir') mkdirSync(inside(rest.at(-1)), { recursive: true });
else if (program === 'tee') writeFileSync(inside(rest[0]), readFileSync(0));
else if (program === 'node') {
  env.JARILO_CLAUDE_DIR = inside(env.JARILO_CLAUDE_DIR);
  const run = spawnSync(process.execPath, rest, { input: readFileSync(0), env: { ...process.env, ...env }, stdio: ['pipe', 'inherit', 'inherit'] });
  process.exit(run.status ?? 1);
} else if (program !== 'chown') process.exit(64);
`;

async function testHookVersions(kit: TestKit, dir: string): Promise<void> {
  const base = join(dir, 'versions');
  const bin = join(base, 'bin');
  const container = join(base, 'container');
  const tmp = join(base, 'tmp');
  for (const d of [bin, container, tmp]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });

  const installed = spawnSync('bash', [join(HOOKS, 'install-sandbox-capture.sh'), 'example-container', 'example-open'], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env, ...kit.childEnv(),
      PATH: `${bin}:${process.env.PATH}`,
      HOME: join(base, 'host-home'),
      CLAUDE_CONFIG_DIR: join(base, 'host-claude'),
      JARILO_HOME: join(base, 'host-jarilo'),
      JARILO_OPERATOR_NAME: '',
      FAKE_CONTAINER: container,
    },
  });
  const hooks = join(container, 'home', 'node', '.claude', 'hooks');
  const stamp = join(hooks, '.jarilo-version');
  kit.assert(installed.status === 0 && read(stamp) === `${VERSION}\n` && existsSync(join(hooks, 'jarilo-inject.mjs'))
    && existsSync(join(hooks, 'jarilo-capture.mjs')),
  `the container installer leaves the package version beside the hooks it copies (exit ${installed.status}; ${JSON.stringify(read(stamp))})`);

  const gateway = await kit.startStubGateway('ok');
  try {
    const home = kit.makeGatewayHome('installers-version-home', `${gateway.url}?cwd=\${PWD}&end`, { project: 'example-open' });
    const transcript = kit.writeFixture('installers-version.jsonl', [
      { type: 'user', message: { role: 'user', content: 'one' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'two' }] } },
    ]);
    const env = { HOME: home, TMPDIR: tmp, JARILO_PROJECT: '' };
    let n = 0;
    /** What the gateway heard from one inject request and one upload, from hooks at these paths. */
    const sent = async (inject: string, capture: string) => {
      n += 1;
      const from = gateway.headers.length;
      await runHook(inject, ['--mode', 'gateway'], { session_id: `installers-inject-${n}`, prompt: 'what is the plan', cwd: '/x/p' }, env);
      await runHook(capture, [], { session_id: `installers-capture-${n}`, transcript_path: transcript, cwd: '/x/p' }, env);
      const heard = gateway.headers.slice(from);
      return { requests: heard.length, versions: heard.map((h) => h['x-jarilo-hook-version'] ?? '(none)').join(' ') };
    };
    const inContainer = () => sent(join(hooks, 'jarilo-inject.mjs'), join(hooks, 'jarilo-capture.mjs'));

    writeFileSync(stamp, '9.8.7\n');
    const stamped = await inContainer();
    kit.assert(stamped.requests === 2 && stamped.versions === '9.8.7 9.8.7',
      `installed in a container, both hooks send the version of their stamp (${stamped.versions})`);
    const checkout = await sent(join(HOOKS, 'inject-context.mjs'), join(HOOKS, 'sandbox-capture.mjs'));
    kit.assert(checkout.requests === 2 && checkout.versions === `${VERSION} ${VERSION}`,
      `run from a checkout, both send its package.json's version (${checkout.versions})`);
    rmSync(stamp);
    const bare = await inContainer();
    kit.assert(bare.requests === 2 && bare.versions === '(none) (none)',
      `with neither a stamp nor a package.json they ask as before, with no such header (${bare.requests}: ${bare.versions})`);
    writeFileSync(join(container, 'home', 'node', 'package.json'), '{"name":"somebody-elses","version":"3.0.0"}');
    const stranger = await inContainer();
    kit.assert(stranger.versions === '(none) (none)',
      `a package.json two directories up that is not Jarilo's is not believed (${stranger.versions})`);
    kit.assert(!existsSync(join(HOOKS, '.jarilo-version')), 'nothing writes a stamp into the checkout');
  } finally {
    await gateway.close();
  }
}

// ── 3. the real gateway, and the doctor ──────────────────────────────

async function testGateway(kit: TestKit, dir: string): Promise<void> {
  const base = join(dir, 'gateway');
  const gatewayHome = join(base, 'host-home');
  mkdirSync(gatewayHome, { recursive: true });
  const token = randomUUID().replace(/-/g, '');
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const fakeModel = join(base, 'fake-model.sh');
  writeFileSync(fakeModel, '#!/usr/bin/env bash\ncat >/dev/null\necho \'{"facts":[],"episode":null,"goalUpdates":[]}\'\n', { mode: 0o755 });

  const gatewayEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...kit.gatewayEnv(),
    JARILO_HOME: gatewayHome,
    JARILO_LOG: join(base, 'gateway.log'),
    JARILO_LOG_SOURCE: `${kit.LOG_TAG}.installers-test`,
    JARILO_GATEWAY: '1',
    JARILO_GATEWAY_HOST: '127.0.0.1',
    JARILO_GATEWAY_PORT: String(port),
    JARILO_GATEWAY_TOKEN: token,
    JARILO_GATEWAY_TLS_CERT: '',
    JARILO_GATEWAY_TLS_KEY: '',
    JARILO_EXTRACT_CMD: fakeModel,
    QDRANT_COLLECTION: kit.TEST_COLLECTION,
    REDIS_PREFIX: kit.TEST_REDIS_PREFIX,
  };
  // The declaration has to come from config.json here, which is what gets broken.
  delete gatewayEnv.JARILO_PRIVATE_PROJECTS;
  delete gatewayEnv.JARILO_OWNER;
  let stderr = '';
  const start = () => {
    const child = spawn(process.execPath, [SERVER], { env: gatewayEnv, stdio: ['ignore', 'ignore', 'pipe'] });
    stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });
    return { child, exited: new Promise((resolve) => child.once('close', resolve)) };
  };
  let gateway = start();
  /** The gateway reads clients.json once: a file changed under it is seen by the next one. */
  const restart = async () => {
    gateway.child.kill('SIGTERM');
    await gateway.exited;
    gateway = start();
    await until(() => stderr.includes('redis prefix:'), 20_000);
  };
  const pipelineLog = () => read(join(gatewayHome, 'pipeline.log'));

  const call = async (name: string, args: Record<string, unknown>, headers: Record<string, string> = {}, query = '') => {
    const res = await fetch(`${url}/mcp${query}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`, ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const raw = await res.text();
    return { status: res.status, raw, failed: res.status !== 200 || raw.includes('"isError":true') };
  };
  const turns = (subject: string, long = false) => kit.writeFixture(`installers-${subject}.jsonl`, [
    { type: 'user', message: { role: 'user', content: `How is the ${subject} job done?` } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The usual way.' }] } },
    ...(long ? [
      { type: 'user', message: { role: 'user', content: 'Remember that.' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } },
    ] : []),
  ]);
  const upload = async (session: string, headers: Record<string, string>, opts: { long?: boolean; query?: string } = {}) => {
    const res = await fetch(`${url}/ingest?session=${session}${opts.query ?? ''}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, ...headers },
      body: readFileSync(turns(session, opts.long)),
    });
    return { status: res.status, raw: await res.text() };
  };
  const extracted = (session: string) =>
    until(() => new RegExp(`run session=${session} status=`).test(pipelineLog()), 60_000);
  const clients = () => readClients(gatewayHome);
  const entryOf = (project: string) => clients().find((c) => c.project === project);
  /** Make an entry old enough for the next request to rewrite it. */
  const age = async (project: string) => {
    writeFileSync(clientsFile(gatewayHome), JSON.stringify({
      clients: clients().map((c) => (c.project === project ? { ...c, seenAt: '2026-01-01T00:00:00.000Z' } : c)),
    }));
    await restart();
  };

  const created: string[] = [];
  const save = async (content: string, headers: Record<string, string> = {}, query = '') => {
    const answer = await call('memory_save', { content, tier: 'mid', tags: ['installers-part'] }, headers, query);
    const id = /Memory saved: ([0-9a-f-]{36})/.exec(answer.raw)?.[1];
    if (!id) return `(not saved: ${answer.raw.slice(0, 160)})`;
    created.push(id);
    const [point] = await db.retrieve({ ids: [id] });
    return ((point?.payload as { tags?: string[] } | undefined)?.tags ?? []).filter((t) => t.startsWith('project:')).join(',');
  };
  const privateBefore = process.env.JARILO_PRIVATE_PROJECTS;

  try {
    kit.assert(await until(() => stderr.includes('redis prefix:'), 20_000),
      `the gateway process started (stderr: ${JSON.stringify(stderr.slice(-160))})`);

    // ── clients.json ──
    const first = await upload('installers-clients-0001', { 'X-Jarilo-Project': 'example-one', 'X-Jarilo-Hook-Version': '0.0.1' });
    const written = read(clientsFile(gatewayHome));
    kit.assert(first.status === 202 && entryOf('example-one')?.version === '0.0.1' && entryOf('example-one')?.owner === 'local'
      && !Number.isNaN(Date.parse(entryOf('example-one')?.seenAt ?? '')),
    `an upload records its client: owner, project, hook version and when (${first.status} ${JSON.stringify(entryOf('example-one'))})`);
    kit.assert((statSync(clientsFile(gatewayHome)).mode & 0o777) === 0o600
      && !written.includes(token) && !written.includes('127.0.0.1') && !written.includes(gatewayHome)
      && JSON.stringify(Object.keys(clients()[0]).sort()) === JSON.stringify(['owner', 'project', 'seenAt', 'version']),
    'clients.json is readable by its owner only, and holds no token, address or path');
    await upload('installers-clients-0002', { 'X-Jarilo-Project': 'example-one', 'X-Jarilo-Hook-Version': '0.0.2' });
    kit.assert(read(clientsFile(gatewayHome)) === written, 'a second request within a minute does not rewrite it');
    await age('example-one');
    await upload('installers-clients-0003', { 'X-Jarilo-Project': 'example-one', 'X-Jarilo-Hook-Version': '0.0.2' });
    kit.assert(entryOf('example-one')?.version === '0.0.2' && clients().length === 1,
      `after a minute the one entry is updated (${JSON.stringify(clients().map((c) => [c.project, c.version]))})`);

    const load = { currentTask: 'what is planned', format: 'bundle' };
    const loaded = await call('memory_load', load, { 'X-Jarilo-Project': 'example-two' });
    // Within five seconds of the write before it: it is written as the gateway exits.
    await restart();
    kit.assert(!loaded.failed && entryOf('example-two')?.version === null,
      `a hook's memory_load without the header, asking for the bundle, is recorded as unversioned (${
        JSON.stringify(entryOf('example-two'))})`);
    await age('example-one');
    const own = { currentTask: 'what is planned' };
    await call('memory_load', own, { 'X-Jarilo-Project': 'example-one' });
    await call('memory_load', own, { 'X-Jarilo-Project': 'example-model' });
    kit.assert(entryOf('example-one')?.version === '0.0.2' && entryOf('example-one')?.seenAt === '2026-01-01T00:00:00.000Z'
      && !entryOf('example-model'),
    `a model's own load, with no header and no bundle, records nothing and marks no client unversioned (${
      JSON.stringify(entryOf('example-one'))})`);
    await call('memory_load', own, { 'X-Jarilo-Project': 'example-five', 'X-Jarilo-Hook-Version': '0.0.5' });
    kit.assert(entryOf('example-five')?.version === '0.0.5', 'a load that says its version is recorded, bundle or not');
    await call('memory_load', load, { 'X-Jarilo-Cwd': '/home/someone/code/example-three', 'X-Jarilo-Hook-Version': '0.0.3' });
    await call('memory_load', { ...load, project: '/home/someone/a path' }, { 'X-Jarilo-Hook-Version': 'not a version /x' });
    await call('memory_search', { query: 'anything' }, { 'X-Jarilo-Project': 'example-four', 'X-Jarilo-Hook-Version': '0.0.4' });
    await restart();
    kit.assert(entryOf('example-three')?.version === '0.0.3' && entryOf('unknown')?.version === null
      && !entryOf('example-four') && !read(clientsFile(gatewayHome)).includes('/home/'),
    `the project is the one the request resolved to, junk is not stored, and only memory_load counts (${
      JSON.stringify(clients().map((c) => [c.project, c.version]))})`);

    rmSync(clientsFile(gatewayHome));
    mkdirSync(clientsFile(gatewayHome));
    // A client not seen yet, so that both requests have something to write.
    const blocked = await upload('installers-clients-0004', { 'X-Jarilo-Project': 'example-blocked' });
    const blockedLoad = await call('memory_load', load, { 'X-Jarilo-Project': 'example-blocked-too' });
    kit.assert(blocked.status === 202 && !blockedLoad.failed,
      `a clients.json that cannot be written affects no request (${blocked.status} ${blockedLoad.status})`);
    rmSync(clientsFile(gatewayHome), { recursive: true });
    for (const n of ['0001', '0002', '0003', '0004']) await extracted(`installers-clients-${n}`);

    // ── the directory in the URL, closed by its marker ──
    const open = '/home/someone/code/example-open';
    const marked = await save('The greenhouse vents are oiled in early spring.', {}, `?cwd=${open}&end`);
    kit.assert(marked === 'project:example-open', `with the closing marker the directory is used (${marked})`);
    const unmarked = await save('The rowing eights are stored upside down on trestles.', {}, `?cwd=${open}`);
    kit.assert(unmarked === '', `without it the directory is ignored (${JSON.stringify(unmarked)})`);
    // `/home/someone/c#/example-private` as it arrives: cut at the `#`, marker and all.
    const cut = await save('The bell ropes are replaced every seventh year.', {}, '?cwd=/home/someone/c');
    kit.assert(cut === '', `a path cut at a # ends as unknown, never as its parent's name (${JSON.stringify(cut)})`);
    const nameless = await upload('installers-cwd-0001', {}, { query: '&cwd=/home/someone/c' });
    kit.assert(nameless.status === 202 && nameless.raw.includes('"project":"unknown"'),
      `and an upload with only such a path is queued under unknown, not under the parent (${nameless.status} ${nameless.raw.slice(0, 120)})`);
    writeFileSync(join(gatewayHome, 'config.json'), '{"privateProjects":["example-private"]}');
    const ended = await save('The kiln shelves are washed with alumina.', {}, '?cwd=/home/someone/example-private/x&end&end');
    kit.assert(ended === 'project:example-private',
      `a path that itself ends in &end, followed by the marker, is read whole (${ended})`);

    // ── a directory whose name is no project name ──
    const names: Array<[string, string, string, string]> = [
      // directory, project, what it is, a sentence saved from there
      ['/home/someone/code/My Project', 'My-Project', 'a space', 'The harp strings are changed in pairs.'],
      ['/home/someone/code/  (Draft) Plan #2 ', 'Draft-Plan-2', 'runs and ends', 'The canoe paddles hang in the second shed.'],
      ['/home/someone/code/Građa', 'Gra-a', 'one letter outside the set', 'The loom shuttle is waxed on Fridays.'],
      ['/home/someone/code/проект', 'unknown', 'only letters outside the set', 'The lantern wicks come in bundles of ten.'],
      [`/home/someone/code/${'long name '.repeat(9)}`, 'long-name-'.repeat(7).slice(0, 64), 'too long', 'The anvil is bolted to an oak stump.'],
      ['/home/someone/Example-Private/Šime čuva/My Project', 'example-private', 'inside a private project', 'The vault key hangs behind the ledger.'],
    ];
    let n = 0;
    for (const [path, project, what, sentence] of names) {
      n += 1;
      const headers = { 'X-Jarilo-Cwd': Buffer.from(path, 'utf8').toString('latin1') };
      const up = await upload(`installers-names-000${n}`, headers);
      const queued = `ingest session=installers-names-000${n} project=${project} `;
      const filed = await save(sentence, headers);
      kit.assert(up.status === 202 && pipelineLog().includes(queued)
        && filed === (project === 'unknown' ? '' : `project:${project}`),
      `${what}: an upload and a save from there are both filed as ${project} (${up.status} ${up.raw.slice(0, 100)}; saved ${JSON.stringify(filed)})`);
    }
    const nowhere = await upload('installers-nowhere-001', {});
    const misnamed = await upload('installers-nowhere-002', { 'X-Jarilo-Project': 'two words' });
    kit.assert(nowhere.status === 202 && nowhere.raw.includes('"project":"unknown"')
      && misnamed.status === 202 && misnamed.raw.includes('"project":"unknown"')
      && pipelineLog().includes('ingest session=installers-nowhere-001 project=unknown '),
    `an upload with no directory and no usable project is queued under unknown (${nowhere.status} ${misnamed.status})`);
    const unnamed = await fetch(`${url}/ingest`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: 'x\n' });
    const empty = await fetch(`${url}/ingest?session=installers-nowhere-003`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '',
    });
    kit.assert(unnamed.status === 400 && empty.status === 400,
      `a missing session id and an empty body are still refused (${unnamed.status} ${empty.status})`);
    for (const id of ['names-0001', 'names-0002', 'names-0003', 'names-0004', 'names-0005', 'names-0006', 'nowhere-001', 'nowhere-002']) {
      await extracted(`installers-${id}`);
    }

    // ── a made name never joins a private project ──
    const from = (path: string) => ({ 'X-Jarilo-Cwd': Buffer.from(path, 'utf8').toString('latin1') });
    const inside = from('/home/someone/example-private');
    const lookalike = from('/home/someone/Example Private');
    const secret = 'The falconry licence is kept in the green folder.';
    const secretFiled = await save(secret, inside);
    const question = { query: 'where is the falconry licence kept' };
    const found = await call('memory_search', question, inside);
    const searched = await call('memory_search', question, lookalike);
    const bundled = await call('memory_load', { currentTask: secret, project: 'example-private', format: 'bundle' }, lookalike);
    kit.assert(secretFiled === 'project:example-private' && found.raw.includes('green folder')
      && !searched.failed && !searched.raw.includes('green folder')
      && !bundled.failed && !bundled.raw.includes('green folder'),
    'a session in "Example Private" is shown nothing of the private project example-private');
    const lookalikeSave = await save('The beeswax blocks are stacked by the window.', lookalike);
    const lookalikeUpload = await upload('installers-lookalike-001', lookalike);
    kit.assert(lookalikeSave === '' && lookalikeUpload.raw.includes('"project":"unknown"'),
      `it is unknown: a save carries no project and an upload is queued under unknown (${
        JSON.stringify(lookalikeSave)} ${lookalikeUpload.raw.slice(0, 120)})`);

    // ── a container with neither a project nor a directory ──
    const containerHome = kit.makeGatewayHome('installers-nameless-home', `${url}/mcp`, { token });
    const hookEnv = { HOME: containerHome, TMPDIR: base, JARILO_PROJECT: '' };
    for (const [session, payload] of [
      ['installers-nameless-001', {}],
      ['installers-nameless-002', { cwd: '/home/${USER}/code' }],
    ] as Array<[string, Record<string, string>]>) {
      await runHook(join(HOOKS, 'sandbox-capture.mjs'), [],
        { session_id: session, transcript_path: turns(session), ...payload }, hookEnv);
    }
    kit.assert(['installers-nameless-001', 'installers-nameless-002']
      .every((session) => pipelineLog().includes(`ingest session=${session} project=unknown `)),
    'the capture hook sends a session it can name no project or directory for, and it is queued under unknown');
    for (const id of ['lookalike-001', 'nameless-001', 'nameless-002']) await extracted(`installers-${id}`);

    // ── a configuration that cannot be read ──
    writeFileSync(join(gatewayHome, 'config.json'), '{ this is not json');
    const kept = await upload('installers-broken-0001', { 'X-Jarilo-Project': 'Example-Private' }, { long: true });
    const entry = JSON.parse(read(join(gatewayHome, 'queue', 'installers-broken-0001.json')) || '{}') as
      { sessionId: string; transcriptPath: string; cwd: string; project: string; enqueuedAt: string; owner: string };
    kit.assert(kept.status === 202 && entry.project === 'Example-Private' && existsSync(entry.transcriptPath),
      `with a broken config.json an upload is answered 202 and queued under the name the header gave (${kept.status} ${entry.project})`);
    const byDirectory = await upload('installers-broken-0002', { 'X-Jarilo-Cwd': '/home/someone/code/example-open' });
    kit.assert(byDirectory.status === 202 && byDirectory.raw.includes('"project":"example-open"'),
      `so is one that only gives its directory (${byDirectory.status} ${byDirectory.raw.slice(0, 120)})`);
    const unchecked = await upload('installers-broken-0003', from('/home/someone/Example Private'));
    kit.assert(unchecked.status === 202 && unchecked.raw.includes('"project":"unknown"'),
      `and a name that would have to be made is unknown, since it cannot be checked (${unchecked.raw.slice(0, 120)})`);
    await extracted('installers-broken-0001');
    await extracted('installers-broken-0002');
    await extracted('installers-broken-0003');
    kit.assert(/run session=installers-broken-0001 status=failed/.test(pipelineLog())
      && existsSync(join(gatewayHome, 'queue', 'installers-broken-0001.json')),
    'the run that extracts it fails, and leaves it queued');

    const headed = await call('memory_search', { query: 'anything' }, { 'X-Jarilo-Project': 'example-one' });
    kit.assert(headed.failed && !headed.raw.includes('config.json') && !headed.raw.includes(gatewayHome),
      `a tools/call with a project header is still an error, and says nothing of the host (${headed.status} ${headed.raw.slice(0, 120)})`);
    const headless = await call('memory_search', { query: 'anything' });
    kit.assert(headless.failed && headless.raw.includes('see the gateway log') && !headless.raw.includes('config.json'),
      `without one the tool fails with a fixed sentence, not the error's own text (${headless.raw.slice(0, 200)})`);
    kit.assert(read(join(base, 'gateway.log')).includes('a tool failed'), 'and the text is in the gateway log');
    if (process.getuid?.() !== 0) {
      chmodSync(join(gatewayHome, 'config.json'), 0o000);
      const locked = await call('memory_search', { query: 'anything' });
      chmodSync(join(gatewayHome, 'config.json'), 0o644);
      kit.assert(locked.failed && !locked.raw.includes(gatewayHome) && !locked.raw.includes('EACCES'),
        `nor does a file that may not be opened put its path in an answer (${locked.raw.slice(0, 200)})`);
    }
    const garbled = await fetch(`${url}/mcp`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{"broken": zz-marker-zz',
    });
    const garbledBody = await garbled.text();
    kit.assert(garbled.status === 400 && !/zz-marker-zz|Unexpected token|SyntaxError/.test(garbledBody),
      `a body that does not parse is answered with a fixed sentence (${garbled.status} ${garbledBody.slice(0, 160)})`);

    // ── the entry, once the declaration can be read ──
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';
    const result = await runAsOwner(entry.owner, () => processSession(entry, {
      runExtraction: async () => ({
        facts: [{ content: 'The dovecote ladder is inspected before every autumn.', tier: 'mid', tags: ['installers-part'], importance: 0.6 }],
        episode: null,
        goalUpdates: [],
      }),
      runArbitration: async () => [],
    }));
    const stored = (await db.scrollAll({ filter: { must: [{ key: 'tags', match: { value: 'installers-part' } }] }, limit: 100 }))
      .filter((p) => String((p.payload as { content: string }).content).includes('dovecote'));
    created.push(...stored.map((p) => String(p.id)));
    const filed = stored.map((p) => (p.payload as { tags: string[] }).tags.filter((t) => t.startsWith('project:')).join(',')).join(';');
    kit.assert(result.status === 'stored' && filed === 'project:example-private',
      `then it is extracted under the private project's declared spelling, not the header's (${result.status} ${filed})`);
  } finally {
    if (privateBefore === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
    else process.env.JARILO_PRIVATE_PROJECTS = privateBefore;
    if (gateway.child.exitCode === null) gateway.child.kill('SIGTERM');
    await gateway.exited;
    if (created.length) await db.delete({ points: created, wait: true });
  }
}

async function testDoctorCheck(kit: TestKit, dir: string): Promise<void> {
  const home = join(dir, 'doctor-home');
  mkdirSync(home, { recursive: true });
  const now = Date.parse('2026-03-31T12:00:00Z');
  const day = 86_400_000;
  const entry = (project: string, version: string | null, daysAgo: number) =>
    ({ owner: 'robin', project, version, seenAt: new Date(now - daysAgo * day).toISOString() });
  const check = (...list: unknown[]) => {
    writeFileSync(join(home, 'clients.json'), JSON.stringify({ clients: list }));
    return checkClientHooks(ROOT, home, now);
  };

  kit.assert(checkClientHooks(ROOT, home, now).level === 'ok', 'doctor: no clients.json is fine');
  const current = check(entry('example-open', VERSION, 1), entry('example-two', VERSION, 29));
  kit.assert(current.level === 'ok' && current.check === 'client hooks', `doctor: every client on this version is fine (${current.detail})`);
  const behind = check(entry('example-open', VERSION, 1), entry('example-old', '0.0.1', 2), entry('example-bare', null, 3));
  kit.assert(behind.level === 'warn' && behind.detail.includes('robin/example-old: 0.0.1, last seen 2026-03-29T12:00:00.000Z')
    && behind.detail.includes('robin/example-bare: unversioned') && !behind.detail.includes('example-open'),
  `doctor: one that differs or sends none is a warning naming owner, project, version and when (${behind.detail})`);
  kit.assert(!!behind.remedy?.includes('install-sandbox-capture.sh') && behind.remedy.includes('npm run install:client'),
    `doctor: with the remedy for a container and for a client machine (${behind.remedy})`);
  const stale = check(entry('example-open', VERSION, 1), entry('example-old', '0.0.1', 31));
  kit.assert(stale.level === 'ok', `doctor: a client not seen for 30 days is left out (${stale.detail})`);
  writeFileSync(join(home, 'clients.json'), 'not json');
  const broken = checkClientHooks(ROOT, home, now);
  kit.assert(broken.level === 'warn' && !!broken.remedy, `doctor: an unreadable clients.json is a warning (${broken.detail})`);

  // recordClient, with a clock of the test's own.
  const before = process.env.JARILO_HOME;
  process.env.JARILO_HOME = home;
  try {
    const wrote = [
      recordClient('robin', 'example-open', '1.0.0', now),
      recordClient('robin', 'example-open', '2.0.0', now + 59_000),
      recordClient('alex', 'example-open', '1.0.0', now + 59_000),
      recordClient('robin', 'example-open', '2.0.0', now + 65_000),
    ];
    kit.assert(wrote.join(',') === 'true,false,true,true'
      && readClients(home).map((c) => `${c.owner}:${c.version}`).sort().join(',') === 'alex:1.0.0,robin:2.0.0',
    `one entry per owner and project, rewritten at most once a minute, and an unreadable file is started again (${wrote})`);
  } finally {
    process.env.JARILO_HOME = before;
  }

  // ── wired into the whole examination, which only reads ──
  const saved = { home: process.env.HOME, claude: process.env.CLAUDE_CONFIG_DIR };
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  try {
    const findings = await runDoctor();
    kit.assert(findings.length === 14 && findings.at(-1)?.check === 'client hooks',
      `doctor: the examination includes it (${findings.length} checks)`);
  } finally {
    process.env.HOME = saved.home;
    if (saved.claude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved.claude;
  }
}

// ── 4. the marker: the checks, the hooks and the installer's advice ──

async function testMarker(kit: TestKit, dir: string): Promise<void> {
  const taken: Array<[string, string]> = [
    ['/mcp?cwd=/home/someone/example-open&end', '/home/someone/example-open'],
    ['/ingest?session=abc&cwd=/home/R&D/app&end', '/home/R&D/app'],
    ['/ingest?cwd=/home/R&D/app&session=abc&end', '/home/R&D/app'],
    ['/mcp?cwd=/home/a&end&end', '/home/a&end'],
    ['/mcp?cwd=/home/a&end/b&end', '/home/a&end/b'],
  ];
  kit.assert(taken.every(([target, path]) => cwdFromTarget(target) === path),
    `a target that ends with &end gives its cwd, an &end inside the path staying part of it (${
      JSON.stringify(taken.map(([target]) => cwdFromTarget(target)))})`);
  const ignored = [
    '/mcp?cwd=/home/someone/example-open', '/mcp?cwd=/home/a&end/b', '/mcp?cwd=/home/x&end&session=abc',
    '/mcp?cwd=/home/x&ending', '/mcp?cwd=/home/x%26end', '/mcp?cwd=&end', '/mcp?cwd=${PWD}&end',
  ];
  kit.assert(ignored.every((target) => cwdFromTarget(target) === null),
    `without the marker last it is ignored (${JSON.stringify(ignored.filter((t) => cwdFromTarget(t) !== null))})`);
  kit.assert(directoryProject('C:\\code\\example-open') === 'example-open'
    && directoryProject('/home/x/example-open/.claude/worktrees/b') === 'example-open'
    && directoryProject('/home/x/two words') === 'unknown',
  'while the declaration cannot be read a directory name is used only as it stands, none being made');

  const base = join(dir, 'marker');
  const tmp = join(base, 'tmp');
  mkdirSync(tmp, { recursive: true });

  // A stand-in that records the path each request came to, which the kit's stub does not.
  const paths: string[] = [];
  const recorder = createHttpServer((req, res) => {
    paths.push(req.url ?? '');
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'STUB' }] } }));
    });
  });
  await new Promise<void>((resolve) => recorder.listen(0, '127.0.0.1', () => resolve()));
  try {
    const home = kit.makeGatewayHome('installers-marker-home',
      `http://127.0.0.1:${(recorder.address() as { port: number }).port}/mcp?cwd=\${PWD}&end`);
    const transcript = kit.writeFixture('installers-marker.jsonl', [{ type: 'user', message: { role: 'user', content: 'one' } }]);
    const env = { HOME: home, TMPDIR: tmp, JARILO_PROJECT: '' };
    await runHook(join(HOOKS, 'inject-context.mjs'), ['--mode', 'gateway'],
      { session_id: 'installers-marker-0001', prompt: 'what is the plan', cwd: '/x/p' }, env);
    await runHook(join(HOOKS, 'sandbox-capture.mjs'), [],
      { session_id: 'installers-marker-0002', transcript_path: transcript, cwd: '/x/p' }, env);
  } finally {
    await new Promise<void>((resolve) => recorder.close(() => resolve()));
  }
  kit.assert(paths.join(' ') === '/mcp /ingest?session=installers-marker-0002',
    `both hooks drop the parameter and its marker from the registered URL (${paths.join(' ')})`);

  const install = (name: string, query: string, headers: Record<string, string> = {}) => {
    const client = join(base, name);
    mkdirSync(client, { recursive: true });
    writeFileSync(join(client, '.claude.json'), JSON.stringify({ mcpServers: { jarilo: {
      type: 'http', url: `http://127.0.0.1:9/mcp${query}`, headers: { Authorization: 'Bearer example-secret-token', ...headers },
    } } }));
    const run = spawnSync('bash', [join(HOOKS, 'install-client.sh')], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env, ...kit.childEnv(), HOME: client, CLAUDE_CONFIG_DIR: join(client, '.claude'), JARILO_HOME: join(client, '.jarilo'),
        JARILO_OPERATOR_NAME: '',
      },
    });
    return { ...run, notes: run.stdout.split('\n').filter((line) => line.startsWith('note:')) };
  };
  const marked = install('marked', '?cwd=${PWD}&end');
  kit.assert(marked.status === 0 && marked.notes.length === 0,
    `a registration with the marker is accepted and nothing is said (${marked.status} ${JSON.stringify(marked.notes)})`);
  for (const [name, query, headers] of [
    ['unmarked', '?cwd=${PWD}', {}],
    ['unmarked-with-header', '?cwd=${PWD}', { 'X-Jarilo-Project': 'example-header' }],
  ] as Array<[string, string, Record<string, string>]>) {
    const run = install(name, query, headers);
    kit.assert(run.status === 0 && run.notes.length === 1 && run.notes[0].includes("'<gateway-url>/mcp?cwd=${PWD}&end'")
      && run.notes[0].includes('Register') && !(run.stdout + run.stderr).includes('example-secret-token'),
    `${name}: it installs and says to register again with the marker (${run.status} ${JSON.stringify(run.notes)})`);
  }
  const nothing = install('nothing', '');
  kit.assert(nothing.notes.length === 1 && nothing.notes[0].includes("'<gateway-url>/mcp?cwd=${PWD}&end'"),
    `a registration naming neither is advised the marked form (${JSON.stringify(nothing.notes)})`);
}

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[installers] Installer writes, hook versions, uploads through a config error, the URL marker');

  const dir = join(kit.fixtureDir, 'installers');
  mkdirSync(dir, { recursive: true });
  hookDefaults = kit.hookEnv();
  testWrites(kit, dir);
  await testHookVersions(kit, dir);
  await testGateway(kit, dir);
  await testDoctorCheck(kit, dir);
  await testMarker(kit, dir);
}
