// Any OS user in a container, and several of them: where the hooks and the client
// installer look for the registration (CLAUDE_CONFIG_DIR), the container installer's
// user argument and the home it asks the container for, two users installed one after
// the other, and the client installer run for two homes from one read-only checkout.
// The rules for parts are at the top of version.test.ts.

import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { runDoctor } from '../../ops/doctor.js';
import { sessionDirectory } from '../../session-files.js';
import { FAKE_DOCKER } from '../fake-docker.js';
import type { TestKit } from '../pipeline.test.js';

const ROOT = new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const HOOKS = join(ROOT, 'src', 'hooks');

type Env = Record<string, string | undefined>;
type Result = { status: number | null; stdout: string; stderr: string };

const read = (path: string): string => {
  try { return readFileSync(path, 'utf8'); } catch { return ''; }
};

/** Every file and directory under `dir` with its mode, size and mtime: what "nothing was written" compares. */
function snapshot(dir: string): string {
  const lines: string[] = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const stat = lstatSync(path);
      lines.push(`${relative(dir, path)}|${(stat.mode & 0o7777).toString(8)}|${stat.size}|${stat.mtimeMs}`);
      if (stat.isDirectory()) walk(path);
    }
  };
  if (existsSync(dir)) walk(dir);
  return lines.join('\n');
}

/** The contents of every file under `dir`, by relative path. */
function contents(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isSymbolicLink()) out[relative(dir, path)] = `-> ${readlinkSync(path)}`;
      else out[relative(dir, path)] = readFileSync(path, 'utf8');
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

function makeWritable(dir: string): void {
  if (!existsSync(dir)) return;
  chmodSync(dir, 0o755);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (lstatSync(path).isDirectory()) makeWritable(path);
    else chmodSync(path, 0o644);
  }
}

function makeReadOnly(dir: string): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (lstatSync(path).isDirectory()) makeReadOnly(path);
    else chmodSync(path, 0o444);
  }
  chmodSync(dir, 0o555);
}

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[container-users] Registration where CLAUDE_CONFIG_DIR keeps it, a container user other than node, several users');

  const base = join(kit.fixtureDir, 'container-users');
  rmSync(base, { recursive: true, force: true });
  mkdirSync(base, { recursive: true });

  /** The environment of a hook or installer: this suite's, with only what the caller sets of the Claude Code and Jarilo variables. */
  const envOf = (overrides: Env): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...kit.hookEnv(), JARILO_OPERATOR_NAME: '', JARILO_PROJECT: '' };
    delete env.CLAUDE_CONFIG_DIR;
    delete env.JARILO_CONTAINER_USER;
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key]; else env[key] = value;
    }
    return env;
  };

  /** Run a program as Claude Code runs a hook. Asynchronous: the stub gateway is in this process. */
  const run = (file: string, args: string[], payload: unknown, env: NodeJS.ProcessEnv): Promise<Result> =>
    new Promise((resolve) => {
      const child = spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
      child.stdin.on('error', () => undefined);
      child.stdin.end(JSON.stringify(payload));
    });

  let sessions = 0;
  const nextSession = () => `container-users-${(sessions += 1)}`;
  const registration = (url: string, token: string) => JSON.stringify({
    mcpServers: { jarilo: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } },
  });
  const authorizations = (headers: Array<Record<string, string | string[] | undefined>>) =>
    headers.map((h) => String(h.authorization ?? '(none)'));

  const transcript = kit.writeFixture('container-users.jsonl', [
    { type: 'user', message: { role: 'user', content: 'one' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'two' }] } },
  ]);

  const gateway = await kit.startStubGateway('ok');
  const readOnlyRoots: string[] = [];
  try {
    // ── 1. the registration is read where Claude Code keeps it ───────────
    {
      const home = join(base, 'lookup-home');
      const cfg = join(home, 'cfg');
      const emptyCfg = join(home, 'cfg-empty');
      const badCfg = join(home, 'cfg-bad');
      for (const dir of [cfg, emptyCfg, badCfg]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(home, '.claude.json'), registration(gateway.url, 'home-token'));
      writeFileSync(join(cfg, '.claude.json'), registration(gateway.url, 'config-dir-token'));
      writeFileSync(join(badCfg, '.claude.json'), '{ not json');

      const hooks = [
        { name: 'inject', file: join(HOOKS, 'inject-context.mjs'), args: ['--mode', 'gateway'], payload: () => ({ session_id: nextSession(), prompt: 'what is the plan', cwd: '/x/p' }) },
        { name: 'capture', file: join(HOOKS, 'sandbox-capture.mjs'), args: [] as string[], payload: () => ({ session_id: nextSession(), transcript_path: transcript, cwd: '/x/p' }) },
      ];
      for (const hook of hooks) {
        const sent = async (overrides: Env) => {
          const from = gateway.headers.length;
          const result = await run(process.execPath, [hook.file, ...hook.args], hook.payload(), envOf({ HOME: home, ...overrides }));
          return { auth: authorizations(gateway.headers.slice(from)), ...result };
        };
        const withDir = await sent({ CLAUDE_CONFIG_DIR: cfg });
        kit.assert(withDir.auth.length >= 1 && withDir.auth.every((a) => a === 'Bearer config-dir-token'),
          `${hook.name}: with CLAUDE_CONFIG_DIR set, the registration in that directory is the one used (${withDir.auth.join(', ')})`);
        const without = await sent({});
        kit.assert(without.auth.length >= 1 && without.auth.every((a) => a === 'Bearer home-token'),
          `${hook.name}: without it, ~/.claude.json as before (${without.auth.join(', ')})`);
        const empty = await sent({ CLAUDE_CONFIG_DIR: '' });
        kit.assert(empty.auth.length >= 1 && empty.auth.every((a) => a === 'Bearer home-token'),
          `${hook.name}: an empty CLAUDE_CONFIG_DIR counts as not set (${empty.auth.join(', ')})`);
        const missing = await sent({ CLAUDE_CONFIG_DIR: emptyCfg });
        kit.assert(missing.auth.length === 0,
          `${hook.name}: a directory with no registration is not made up for from the home file — nothing is sent (${missing.auth.join(', ')})`);
      }

      const corrupt = await run(process.execPath, [join(HOOKS, 'inject-context.mjs'), '--mode', 'gateway'],
        { session_id: nextSession(), prompt: 'what is the plan', cwd: '/x/p' }, envOf({ HOME: home, CLAUDE_CONFIG_DIR: badCfg }));
      kit.assert(corrupt.stderr.includes('cannot read ~/cfg-bad/.claude.json') && !corrupt.stderr.includes(home),
        `the inject hook names the file it looked at, the home as ~ (${JSON.stringify(corrupt.stderr.slice(0, 200))})`);
      writeFileSync(join(home, '.claude.json'), '{ not json');
      const corruptHome = await run(process.execPath, [join(HOOKS, 'inject-context.mjs'), '--mode', 'gateway'],
        { session_id: nextSession(), prompt: 'what is the plan', cwd: '/x/p' }, envOf({ HOME: home }));
      kit.assert(corruptHome.stderr.includes('cannot read ~/.claude.json'),
        `and without CLAUDE_CONFIG_DIR it is ~/.claude.json (${JSON.stringify(corruptHome.stderr.slice(0, 200))})`);

      // The client installer: the same lookup, and a refusal that names the file and writes nothing.
      const clientHome = join(base, 'client-lookup-home');
      const clientCfg = join(clientHome, 'cfg');
      const wrongCfg = join(clientHome, 'cfg-wrong');
      for (const dir of [clientCfg, wrongCfg]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(clientCfg, '.claude.json'), registration('http://127.0.0.1:9/mcp?cwd=${PWD}&end', 'config-dir-token'));
      const install = (overrides: Env) => spawnSync('bash', [join(HOOKS, 'install-client.sh')], {
        encoding: 'utf8', timeout: 30_000,
        env: envOf({ HOME: clientHome, JARILO_HOME: join(clientHome, '.jarilo'), ...overrides }),
      });
      const ok = install({ CLAUDE_CONFIG_DIR: clientCfg });
      kit.assert(ok.status === 0 && existsSync(join(clientCfg, 'settings.json')),
        `install-client.sh finds the registration in CLAUDE_CONFIG_DIR and installs there (exit ${ok.status}: ${JSON.stringify(ok.stderr.slice(0, 200))})`);
      writeFileSync(join(clientHome, '.claude.json'), registration('http://127.0.0.1:9/mcp?cwd=${PWD}&end', 'home-token'));
      const wrong = install({ CLAUDE_CONFIG_DIR: wrongCfg });
      kit.assert(wrong.status !== 0 && wrong.stderr.includes('looked in ~/cfg-wrong/.claude.json') && !wrong.stderr.includes(clientHome)
        && !existsSync(join(wrongCfg, 'settings.json')),
      `with a directory that has none, the registration in the home is not used: it refuses, names the file, writes nothing (exit ${wrong.status}: ${JSON.stringify(wrong.stderr.slice(0, 200))})`);
      const homeOnly = install({});
      kit.assert(homeOnly.status === 0 && existsSync(join(clientHome, '.claude', 'settings.json')),
        'without CLAUDE_CONFIG_DIR the registration in ~/.claude.json is accepted as before');
      rmSync(join(clientHome, '.claude.json'));
      const none = install({});
      kit.assert(none.status !== 0 && none.stderr.includes('looked in ~/.claude.json'),
        `and without any, the refusal names ~/.claude.json (${JSON.stringify(none.stderr.slice(0, 200))})`);
    }

    // ── 2. the container installer takes a user ──────────────────────────
    {
      const bin = join(base, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
      const installer = join(HOOKS, 'install-sandbox-capture.sh');
      type UserModel = string | { home: string; passwd?: string; config?: string; notOwned?: string[] };
      const usersFor = (extra: Record<string, UserModel> = {}) => JSON.stringify({
        node: '/home/node', alice: '/home/alice', bob: '/srv/bob', ...extra,
      });
      let n = 0;
      /** One installer run against a container directory of its own, or the given one. */
      const install = (args: string[], opts: { container?: string; users?: string; env?: Env; extraDirs?: string[] } = {}) => {
        n += 1;
        const container = opts.container ?? join(base, `container-${n}`);
        mkdirSync(container, { recursive: true });
        // The directories the model says exist: homes (environment and passwd), configuration directories.
        const model = JSON.parse(opts.users ?? usersFor()) as Record<string, UserModel>;
        const exist = [...(opts.extraDirs ?? [])];
        for (const user of Object.values(model)) {
          const m = typeof user === 'string' ? { home: user } : user;
          exist.push(m.home, m.passwd ?? m.home, ...(m.config ? [m.config] : []));
        }
        for (const dir of exist) if (dir.startsWith('/') && dir !== '/') mkdirSync(join(container, dir), { recursive: true });
        const log = join(base, `docker-${n}.log`);
        const result = spawnSync('bash', [installer, ...args], {
          encoding: 'utf8', timeout: 60_000,
          env: envOf({
            PATH: `${bin}:${process.env.PATH}`,
            HOME: join(base, 'host-home'), CLAUDE_CONFIG_DIR: join(base, 'host-claude'), JARILO_HOME: join(base, 'host-jarilo'),
            FAKE_CONTAINER: container, FAKE_USERS: opts.users ?? usersFor(), FAKE_LOG: log,
            ...opts.env,
          }),
        });
        const calls = read(log).split('\n').filter(Boolean).map((line) => JSON.parse(line) as { program: string; user?: string; home?: string; violation?: string });
        return { ...result, container, calls, files: contents(container) };
      };
      const settingsOf = (files: Record<string, string>, home: string) =>
        JSON.parse(files[`${home.slice(1)}/.claude/settings.json`] ?? '{}') as { hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
      const commands = (files: Record<string, string>, home: string) =>
        Object.values(settingsOf(files, home).hooks ?? {}).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));

      // the default is the node user at /home/node, however it is asked for
      const byDefault = install(['example-container', 'example-open']);
      const named = install(['example-container', 'example-open', '', 'node']);
      const fromEnv = install(['example-container', 'example-open'], { env: { JARILO_CONTAINER_USER: 'node' } });
      const nodeCommands = commands(byDefault.files, '/home/node');
      kit.assert(byDefault.status === 0 && nodeCommands.length === 4
        && nodeCommands.some((c) => c === '[ -f /home/node/.claude/hooks/jarilo-inject.mjs ] || exit 0; exec env JARILO_PROJECT=example-open node /home/node/.claude/hooks/jarilo-inject.mjs --mode gateway')
        && nodeCommands.some((c) => c === '[ -f /home/node/.claude/hooks/jarilo-capture.mjs ] || exit 0; exec env JARILO_PROJECT=example-open node /home/node/.claude/hooks/jarilo-capture.mjs')
        && Object.keys(byDefault.files).every((f) => f.startsWith('home/node/.claude/')),
      `with no user given it installs for node at /home/node, as before (exit ${byDefault.status}: ${JSON.stringify(byDefault.stderr.slice(0, 200))})`);
      kit.assert(JSON.stringify(named.files) === JSON.stringify(byDefault.files) && JSON.stringify(fromEnv.files) === JSON.stringify(byDefault.files),
        'naming node as the user, in the fourth argument or in JARILO_CONTAINER_USER, writes the very same files');

      // another user, another home
      const alice = install(['example-container', 'example-open', '', 'alice']);
      const aliceCommands = commands(alice.files, '/home/alice');
      kit.assert(alice.status === 0 && aliceCommands.length === 4
        && aliceCommands.every((c) => !c.includes('/home/node') && c.includes('/home/alice/.claude/hooks/'))
        && Object.keys(alice.files).every((f) => f.startsWith('home/alice/.claude/'))
        && Object.keys(alice.files).some((f) => f.endsWith('hooks/jarilo-inject.mjs')) && Object.keys(alice.files).some((f) => f.endsWith('hooks/.jarilo-version'))
        && Object.keys(alice.files).some((f) => f.endsWith('CLAUDE.md')),
      `a fourth argument names the user: hooks, settings and directive go under that user's own home (exit ${alice.status}: ${JSON.stringify(alice.stderr.slice(0, 200))})`);
      kit.assert(alice.calls.length > 5 && alice.calls.every((c) => c.user === 'alice' && !c.violation) && !alice.calls.some((c) => c.program === 'cp' || c.program === 'chown'),
        `every call runs as that user: no root, no exec without -u, no docker cp, no chown (${JSON.stringify(alice.calls.map((c) => `${c.program}:${c.user}`))})`);
      const firstWrite = alice.calls.findIndex((c) => c.program === 'mkdir');
      kit.assert(firstWrite > 0 && alice.calls.slice(firstWrite).every((c) => c.home === '/home/alice'),
        `and once the home is settled, every later exec passes it explicitly (${JSON.stringify(alice.calls.slice(firstWrite).map((c) => c.home))})`);
      kit.assert(alice.stdout.includes('docker exec -u alice example-container cat /home/alice/.claude/settings.json')
        && !alice.stdout.includes('/home/node'),
      `the closing advice names the user and the paths (${JSON.stringify(alice.stdout.slice(-300))})`);
      const bob = install(['example-container', 'example-open', '', 'bob']);
      kit.assert(bob.status === 0 && Object.keys(bob.files).every((f) => f.startsWith('srv/bob/.claude/'))
        && commands(bob.files, '/srv/bob').every((c) => c.includes('/srv/bob/.claude/hooks/')),
      `a home outside /home is used as the container says it is (exit ${bob.status}: ${JSON.stringify(bob.stderr.slice(0, 200))})`);
      const precedence = install(['example-container', 'example-open', '', 'alice'], { env: { JARILO_CONTAINER_USER: 'bob' } });
      const fromVariable = install(['example-container', 'example-open'], { env: { JARILO_CONTAINER_USER: 'alice' } });
      kit.assert(Object.keys(precedence.files).every((f) => f.startsWith('home/alice/')) && Object.keys(fromVariable.files).every((f) => f.startsWith('home/alice/'))
        && Object.keys(fromVariable.files).length > 0,
      'the argument wins over JARILO_CONTAINER_USER, and the variable over node');

      // refusals: before anything is written
      const refusals: Array<[string, string[], UserModel?]> = [
        ['a user name with a space', ['c', 'p', '', 'bad user']],
        ['a user name starting with a dash', ['c', 'p', '', '-x']],
        ['a user name with a slash', ['c', 'p', '', 'a/b']],
        ['a user name with a shell character', ['c', 'p', '', 'a;b']],
        ['a user name over 32 characters', ['c', 'p', '', 'a'.repeat(33)]],
        ['a user the container does not have', ['c', 'p', '', 'ghost']],
        ['a relative home', ['c', 'p', '', 'alice'], 'home/alice'],
        ['an empty home', ['c', 'p', '', 'alice'], ''],
        ['the root as a home', ['c', 'p', '', 'alice'], '/'],
        ['a home with a space', ['c', 'p', '', 'alice'], '/home/al ice'],
        ['a home with a dollar sign', ['c', 'p', '', 'alice'], '/home/$alice'],
        ['a home with a semicolon', ['c', 'p', '', 'alice'], '/home/a;b'],
        ['a home with a quote', ['c', 'p', '', 'alice'], "/home/a'b"],
        ['a home that is not the user\'s own', ['c', 'p', '', 'alice'], { home: '/home/alice', notOwned: ['/home/alice'] }],
        ['a CLAUDE_CONFIG_DIR that is not the user\'s own', ['c', 'p', '', 'alice'], { home: '/home/alice', config: '/srv/shared-config', notOwned: ['/srv/shared-config'] }],
        ['a CLAUDE_CONFIG_DIR with a shell character', ['c', 'p', '', 'alice'], { home: '/home/alice', config: '/srv/a;b' }],
        ['a relative CLAUDE_CONFIG_DIR', ['c', 'p', '', 'alice'], { home: '/home/alice', config: 'cfg' }],
      ];
      for (const [what, args, home] of refusals) {
        const refused = install(args, { users: usersFor(home === undefined ? {} : { alice: home }) });
        kit.assert(refused.status !== 0 && Object.keys(refused.files).length === 0
          && refused.calls.every((c) => c.program === 'sh' && !c.violation) && refused.stderr.length > 0,
        `${what}: refused before anything is written (exit ${refused.status}; wrote ${Object.keys(refused.files).length} files; ran ${JSON.stringify(refused.calls.map((c) => c.program))}; ${JSON.stringify(refused.stderr.slice(0, 120))})`);
      }
      const ghost = install(['c', 'p', '', 'ghost']);
      kit.assert(ghost.stderr.includes("'ghost'") && ghost.stderr.includes('Nothing was changed'), 'a missing user is named in the refusal');

      // two users, one container: the second leaves the first's files as they were
      const shared = join(base, 'container-shared');
      const first = install(['example-container', 'example-one', 'Robin', 'alice'], { container: shared });
      const aliceBefore = contents(join(shared, 'home', 'alice'));
      const second = install(['example-container', 'example-two', 'Sam', 'bob'], { container: shared });
      const aliceAfter = contents(join(shared, 'home', 'alice'));
      kit.assert(first.status === 0 && second.status === 0 && Object.keys(aliceBefore).length >= 5
        && JSON.stringify(aliceBefore) === JSON.stringify(aliceAfter),
      `installing for a second user leaves the first user's files byte for byte as they were (${Object.keys(aliceBefore).length} files)`);
      const bobFiles = contents(join(shared, 'srv', 'bob'));
      const bobMd = bobFiles['.claude/CLAUDE.md'] ?? '';
      const aliceMd = aliceAfter['.claude/CLAUDE.md'] ?? '';
      kit.assert(Object.keys(bobFiles).length === Object.keys(aliceAfter).length
        && bobMd.includes('Warn Sam immediately') && aliceMd.includes('Warn Robin immediately')
        && (bobFiles['.claude/settings.json'] ?? '').includes('JARILO_PROJECT=example-two')
        && (aliceAfter['.claude/settings.json'] ?? '').includes('JARILO_PROJECT=example-one')
        && !(aliceAfter['.claude/settings.json'] ?? '').includes('/srv/bob'),
      'each user has hooks, settings and a directive of their own, with their own project and name');
      const again = install(['example-container', 'example-one', 'Robin', 'alice'], { container: shared });
      kit.assert(again.status === 0 && JSON.stringify(contents(join(shared, 'srv', 'bob'))) === JSON.stringify(bobFiles)
        && JSON.stringify(contents(join(shared, 'home', 'alice'))) === JSON.stringify(aliceAfter),
      'running the first user again changes neither');

      // ── nothing runs as root: a symlink the user left at a target is replaced, never followed ──
      {
        const container = join(base, 'container-symlinks');
        const hooksDir = join(container, 'home', 'alice', '.claude', 'hooks');
        mkdirSync(hooksDir, { recursive: true });
        mkdirSync(join(container, 'etc'), { recursive: true });
        writeFileSync(join(container, 'etc', 'victim'), 'ORIGINAL');
        symlinkSync(join(container, 'etc', 'victim'), join(hooksDir, 'jarilo-capture.mjs'));
        symlinkSync(join(container, 'etc', 'planted'), join(hooksDir, 'jarilo-inject.mjs'));
        symlinkSync(join(container, 'etc', 'stamped'), join(hooksDir, '.jarilo-version'));
        const run1 = install(['example-container', 'example-open', '', 'alice'], { container });
        const isFile = (name: string) => lstatSync(join(hooksDir, name)).isFile();
        kit.assert(run1.status === 0 && read(join(container, 'etc', 'victim')) === 'ORIGINAL'
          && !existsSync(join(container, 'etc', 'planted')) && !existsSync(join(container, 'etc', 'stamped'))
          && isFile('jarilo-capture.mjs') && isFile('jarilo-inject.mjs') && isFile('.jarilo-version')
          && run1.calls.every((c) => c.user === 'alice' && !c.violation),
        `a symlink at a hook path (to a file, to nothing) is replaced by the file and never followed: the targets are untouched, and every call was the user's (exit ${run1.status})`);
        kit.assert(readdirSync(hooksDir).every((name) => !name.includes('.tmp.')),
          'no temporary file is left beside the hooks');
      }

      // ── a hook path that is a directory, or a symlink to one: refused before anything is written ──
      for (const how of ['a directory', 'a symlink to a directory']) {
        const container = join(base, `container-dir-${how.includes('symlink') ? 'link' : 'dir'}`);
        const hooksDir = join(container, 'home', 'alice', '.claude', 'hooks');
        mkdirSync(hooksDir, { recursive: true });
        const elsewhere = join(container, 'elsewhere');
        mkdirSync(elsewhere);
        if (how === 'a directory') mkdirSync(join(hooksDir, 'jarilo-inject.mjs'));
        else symlinkSync(elsewhere, join(hooksDir, 'jarilo-inject.mjs'));
        const refused = install(['example-container', 'example-open', '', 'alice'], { container });
        kit.assert(refused.status !== 0 && refused.stderr.includes('/home/alice/.claude/hooks/jarilo-inject.mjs') && refused.stderr.includes('Nothing was changed')
          && Object.keys(refused.files).every((f) => f === 'home/alice/.claude/hooks/jarilo-inject.mjs') && readdirSync(elsewhere).length === 0
          && !refused.calls.some((c) => c.program === 'mkdir' || c.program === 'node'),
        `a hook path that is ${how}: refused naming the path, before anything is written (exit ${refused.status}: ${JSON.stringify(refused.stderr.slice(0, 200))})`);
      }

      // ── the home is the user's own: a container-wide HOME of somebody else is not believed ──
      {
        const container = join(base, 'container-env-home');
        const users = JSON.stringify({ alice: { home: '/home/bob', passwd: '/home/alice', notOwned: ['/home/bob'] } });
        const wrongHome = install(['example-container', 'example-open', '', 'alice'], { container, users, extraDirs: ['/home/bob'] });
        kit.assert(wrongHome.status === 0 && Object.keys(wrongHome.files).every((f) => f.startsWith('home/alice/.claude/'))
          && !existsSync(join(container, 'home', 'bob', '.claude'))
          && wrongHome.calls.slice(wrongHome.calls.findIndex((c) => c.program === 'mkdir')).every((c) => c.home === '/home/alice'),
        `with HOME in the environment naming another user's directory, the home from passwd is used, and passed explicitly (exit ${wrongHome.status}: ${JSON.stringify(wrongHome.stderr.slice(0, 200))})`);
        const neither = install(['example-container', 'example-open', '', 'alice'], {
          users: JSON.stringify({ alice: { home: '/home/bob', passwd: '/home/carol', notOwned: ['/home/bob', '/home/carol'] } }),
          extraDirs: ['/home/bob', '/home/carol'],
        });
        kit.assert(neither.status !== 0 && Object.keys(neither.files).length === 0 && neither.stderr.includes("'/home/bob'") && neither.stderr.includes("'/home/carol'")
          && neither.stderr.includes('Nothing was changed'),
        `with neither home the user's own, it refuses, naming both (${JSON.stringify(neither.stderr.slice(0, 260))})`);
      }

      // ── CLAUDE_CONFIG_DIR in the user's environment in the container ──
      {
        const configured = install(['example-container', 'example-open', '', 'alice'], {
          users: JSON.stringify({ alice: { home: '/home/alice', config: '/home/alice/claude-config' } }),
        });
        const inConfig = Object.keys(configured.files);
        kit.assert(configured.status === 0 && inConfig.length >= 5 && inConfig.every((f) => f.startsWith('home/alice/claude-config/'))
          && inConfig.some((f) => f.endsWith('/settings.json')) && inConfig.some((f) => f.endsWith('/CLAUDE.md'))
          && Object.values(configured.files).some((text) => text.includes('/home/alice/claude-config/hooks/jarilo-inject.mjs'))
          && !Object.values(configured.files).some((text) => text.includes('/home/alice/.claude/')),
        `where the user's environment has CLAUDE_CONFIG_DIR, hooks, settings and directive go there and the commands name it (exit ${configured.status}: ${JSON.stringify(configured.stderr.slice(0, 200))})`);
        kit.assert(configured.stdout.includes('cat /home/alice/claude-config/settings.json'),
          'and the closing advice names that directory');
      }
    }

    // ── 3. + 4. install-client.sh, two homes, one read-only checkout ──────
    {
      const checkout = join(base, 'opt', 'jarilo');
      mkdirSync(join(checkout, 'src'), { recursive: true });
      cpSync(HOOKS, join(checkout, 'src', 'hooks'), { recursive: true });
      cpSync(join(ROOT, 'package.json'), join(checkout, 'package.json'));
      makeReadOnly(checkout);
      readOnlyRoots.push(checkout);
      const before = snapshot(checkout);

      const homes = [
        { name: 'one', token: 'example-token-one', home: join(base, 'user-one'), configDir: undefined as string | undefined },
        { name: 'two', token: 'example-token-two', home: join(base, 'user-two'), configDir: join(base, 'user-two', 'claude-dir') },
      ];
      const envFor = (h: typeof homes[number]): NodeJS.ProcessEnv =>
        envOf({ HOME: h.home, JARILO_HOME: join(h.home, '.jarilo'), CLAUDE_CONFIG_DIR: h.configDir });
      for (const h of homes) {
        mkdirSync(h.configDir ?? h.home, { recursive: true });
        writeFileSync(join(h.configDir ?? h.home, '.claude.json'), registration(`${gateway.url}?cwd=\${PWD}&end`, h.token));
      }
      const installed = homes.map((h) => spawnSync('bash', [join(checkout, 'src', 'hooks', 'install-client.sh')], { encoding: 'utf8', timeout: 30_000, env: envFor(h) }));
      kit.assert(installed.every((r) => r.status === 0),
        `install-client.sh runs for each user from one read-only checkout (${installed.map((r) => `${r.status}: ${r.stderr.slice(0, 100)}`).join(' | ')})`);
      kit.assert(snapshot(checkout) === before, 'and writes nothing into the checkout');

      const settingsOf = (h: typeof homes[number]) => JSON.parse(read(join(h.configDir ?? join(h.home, '.claude'), 'settings.json'))) as {
        hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
      };
      const commandOf = (h: typeof homes[number], event: string) => settingsOf(h).hooks[event]?.[0]?.hooks?.[0]?.command ?? '';
      kit.assert(homes.every((h) => commandOf(h, 'UserPromptSubmit').includes(`"${checkout}/src/hooks/inject-context.mjs"`)
        && commandOf(h, 'SessionEnd').includes(`"${checkout}/src/hooks/sandbox-capture.mjs"`)),
      'each user\'s hook commands run the shared checkout');
      kit.assert(existsSync(join(homes[0].home, '.claude', 'CLAUDE.md')) && existsSync(join(homes[0].home, '.claude', 'settings.json'))
        && !existsSync(join(homes[1].home, '.claude')) && existsSync(join(homes[1].configDir!, 'CLAUDE.md')),
      'each installed into its own configuration directory, and neither touched the other\'s');
      const oneBefore = contents(join(homes[0].home, '.claude'));
      const twoFiles = contents(homes[1].configDir!);
      const reinstall = spawnSync('bash', [join(checkout, 'src', 'hooks', 'install-client.sh')], { encoding: 'utf8', timeout: 30_000, env: envFor(homes[1]) });
      kit.assert(reinstall.status === 0 && JSON.stringify(contents(join(homes[0].home, '.claude'))) === JSON.stringify(oneBefore)
        && JSON.stringify(contents(homes[1].configDir!)) === JSON.stringify(twoFiles),
      'installing for the second user again changes neither user\'s files');

      // the hooks as installed, run as each user, send that user's token
      for (const h of homes) {
        const env = envFor(h);
        const from = gateway.headers.length;
        const inject = await run('sh', ['-c', commandOf(h, 'UserPromptSubmit')], { session_id: nextSession(), prompt: 'what is the plan', cwd: '/x/p' }, env);
        const capture = await run('sh', ['-c', commandOf(h, 'SessionEnd')], { session_id: nextSession(), transcript_path: transcript, cwd: '/x/p' }, env);
        const sent = authorizations(gateway.headers.slice(from));
        kit.assert(inject.status === 0 && capture.status === 0 && sent.length >= 2 && sent.every((a) => a === `Bearer ${h.token}`),
          `user ${h.name}: the installed inject and capture hooks send that user's token and no other (${sent.join(', ')})`);
      }
      kit.assert(snapshot(checkout) === before, 'and running the hooks writes nothing into the checkout either');
    }

    // ── 5. every file of the injection family is private, whatever the umask ──
    {
      const tmp = join(base, 'family-tmp');
      mkdirSync(tmp, { recursive: true });
      const home = join(base, 'family-home');
      mkdirSync(home, { recursive: true });
      const patternGateway = await kit.startStubGateway('ok', {
        patterns: JSON.stringify([{ name: 'example-family', cues: ['one more tweak'], reaction: 'Tier one', links: [] }]),
      });
      try {
        writeFileSync(join(home, '.claude.json'), registration(patternGateway.url, 'family-token'));
        const probe = join(base, 'open-probe.cjs');
        const probeLog = join(base, 'open-probe.log');
        // Records how each file of the family is opened, for the one that is gone again by the time the hook exits.
        writeFileSync(probe, [
          "const fs = require('node:fs');",
          'const real = fs.openSync;',
          'fs.openSync = function (path, flags, mode) {',
          "  try { fs.appendFileSync(process.env.PROBE_LOG, JSON.stringify({ path: String(path), flags, mode }) + '\\n'); } catch {}",
          '  return real.apply(this, arguments);',
          '};',
        ].join('\n'));
        const id = nextSession();
        const marker = join(sessionDirectory(tmp).dir, `jarilo-injected-${id}`);
        // umask 000: a file made without an explicit mode would come out 0666, so 0600 can only be the code's own.
        const inject = (prompt: string, extra: Env = {}) => run('sh', ['-c', `umask 000; exec node "${join(HOOKS, 'inject-context.mjs')}" --mode gateway`],
          { session_id: id, prompt, cwd: '/x/p' }, envOf({ HOME: home, TMPDIR: tmp, PROBE_LOG: probeLog, NODE_OPTIONS: `--require ${probe}`, ...extra }));
        const first = await inject('one more tweak and then I am done');
        const modeOf = (path: string) => existsSync(path) ? (statSync(path).mode & 0o777).toString(8) : '(absent)';
        kit.assert(first.status === 0 && modeOf(marker) === '600' && modeOf(`${marker}.context`) === '600' && modeOf(`${marker}.patterns`) === '600',
          `after an injection the marker, .context and .patterns are 0600 (${modeOf(marker)} ${modeOf(`${marker}.context`)} ${modeOf(`${marker}.patterns`)})`);
        kit.assert(modeOf(`${marker}.fired`) === '600' && read(`${marker}.fired`).includes('example-family'),
          `after a pattern has fired, .fired is 0600 too (${modeOf(`${marker}.fired`)})`);
        // A marker idle past the TTL is reclaimed under a lock, which is gone again when the hook exits.
        const old = new Date(Date.now() - 3_600_000);
        utimesSync(marker, old, old);
        await inject('and what is next', { JARILO_INJECT_TTL_MS: '1000' });
        const opened = read(probeLog).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { path: string; flags: string; mode?: number });
        const lock = opened.find((o) => o.path === `${marker}.reclaim`);
        kit.assert(lock !== undefined && lock.flags === 'wx' && lock.mode === 0o600,
          `the reclaim lock is created 0600 (${JSON.stringify(lock)})`);
        const claim = opened.find((o) => o.path === marker && o.flags === 'wx');
        kit.assert(claim?.mode === 0o600, `and so is the marker's claim (${JSON.stringify(claim)})`);
      } finally {
        await patternGateway.close();
      }
    }

    // ── 5b. the session files leave the shared temp directory's top level ──
    {
      const dirGateway = await kit.startStubGateway('ok', {
        patterns: JSON.stringify([{ name: 'example-family', cues: ['one more tweak'], reaction: 'Tier one', links: [] }]),
      });
      try {
        const home = join(base, 'dir-home');
        mkdirSync(home, { recursive: true });
        writeFileSync(join(home, '.claude.json'), registration(dirGateway.url, 'dir-token'));
        const uid = process.getuid!();
        // Makes the hook believe it runs as another uid: the directory then belongs to somebody else.
        const asOther = join(base, 'as-other-uid.cjs');
        writeFileSync(asOther, 'process.getuid = () => Number(process.env.FAKE_UID);\n');
        const hook = join(HOOKS, 'inject-context.mjs');
        const newTmp = (name: string) => { const dir = join(base, name); mkdirSync(dir, { recursive: true }); return dir; };
        const inject = (tmp: string, id: string, extra: Env = {}) =>
          run(process.execPath, [hook, '--mode', 'gateway'], { session_id: id, prompt: 'one more tweak please', cwd: '/x/p' },
            envOf({ HOME: home, TMPDIR: tmp, ...extra }));
        const release = (tmp: string, id: string, extra: Env = {}) =>
          run(process.execPath, [hook, '--release'], { session_id: id }, envOf({ HOME: home, TMPDIR: tmp, ...extra }));

        // the layout
        const tmpA = newTmp('dir-tmp-a');
        const idA = nextSession();
        const first = await inject(tmpA, idA);
        const wanted = join(tmpA, `jarilo-${uid}`);
        kit.assert(readdirSync(tmpA).join() === `jarilo-${uid}` && (statSync(wanted).mode & 0o777) === 0o700
          && existsSync(join(wanted, `jarilo-injected-${idA}`)) && existsSync(join(wanted, `jarilo-injected-${idA}.context`))
          && existsSync(join(wanted, `jarilo-injected-${idA}.patterns`)) && existsSync(join(wanted, `jarilo-injected-${idA}.fired`)),
        `the session files are in <tmpdir>/jarilo-<uid>/, made 0700, and nothing else is in the temp directory (${readdirSync(tmpA).join()})`);
        kit.assert(first.stdout.includes(join(wanted, `jarilo-injected-${idA}.context`)),
          'and the framing line names the context file there');
        kit.assert(sessionDirectory(tmpA, false).dir === wanted && sessionDirectory(tmpA, false).ok,
          'the TypeScript side composes the same directory');

        // a directory that cannot be MADE is not described as somebody else's
        const noTmp = join(base, 'dir-tmp-missing', 'not-there');
        const missing = await inject(noTmp, nextSession());
        kit.assert(missing.stdout.includes('memory unavailable — session directory') && missing.stdout.includes('could not be created (ENOENT)')
          && missing.stdout.includes(join(noTmp, `jarilo-${uid}`)) && !missing.stdout.includes('not a private directory') && !missing.stdout.includes('symlink'),
        `a temp directory that is not there: the marker says the session directory could not be created, with the error code (${JSON.stringify(missing.stdout.slice(0, 260))})`);
        const readOnlyTmp = newTmp('dir-tmp-readonly');
        chmodSync(readOnlyTmp, 0o555);
        try {
          const denied = await inject(readOnlyTmp, nextSession());
          kit.assert(process.getuid!() === 0 || (denied.stdout.includes('memory unavailable — session directory') && denied.stdout.includes('could not be created (EACCES)')
            && !denied.stdout.includes('not a private directory')),
          `a read-only temp directory: the same, with EACCES (${JSON.stringify(denied.stdout.slice(0, 260))})`);
        } finally { chmodSync(readOnlyTmp, 0o755); }

        // two uids, two directories
        const realGetuid = process.getuid;
        process.getuid = () => 4242;
        let otherOne: string;
        try { otherOne = sessionDirectory(newTmp('dir-tmp-uid'), false).dir; } finally { process.getuid = realGetuid; }
        kit.assert(otherOne.endsWith('/jarilo-4242') && !otherOne.endsWith(`/jarilo-${uid}`), `another uid is another directory (${otherOne})`);

        // a directory that is not this user's private one: refused, and nothing of its content is read
        const decoyPatterns = JSON.stringify([{ name: 'example-planted', cues: ['one more tweak'], reaction: 'PLANTED REACTION', links: [] }]);
        const plant = (dir: string, id: string) => {
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, `jarilo-injected-${id}.patterns`), decoyPatterns);
          writeFileSync(join(dir, `jarilo-injected-${id}.context`), 'PLANTED CONTEXT');
        };
        const cases: Array<{ what: string; prepare: (tmp: string, id: string) => string; extra?: Env }> = [
          { what: "another user's directory", extra: { FAKE_UID: String(uid + 1), NODE_OPTIONS: `--require ${asOther}` },
            prepare: (tmp, id) => { const dir = join(tmp, `jarilo-${uid + 1}`); plant(dir, id); return dir; } },
          { what: 'a symlink to a directory', prepare: (tmp, id) => {
            const target = join(tmp, 'elsewhere'); plant(target, id); symlinkSync(target, join(tmp, `jarilo-${uid}`)); return target; } },
          { what: 'a directory open to the group', prepare: (tmp, id) => {
            const dir = join(tmp, `jarilo-${uid}`); plant(dir, id); chmodSync(dir, 0o750); return dir; } },
          { what: 'a directory open to others', prepare: (tmp, id) => {
            const dir = join(tmp, `jarilo-${uid}`); plant(dir, id); chmodSync(dir, 0o705); return dir; } },
        ];
        for (const c of cases) {
          const tmp = newTmp(`dir-tmp-${c.what.replace(/\W+/g, '-')}`);
          const id = nextSession();
          const decoyDir = c.prepare(tmp, id);
          const listing = () => readdirSync(decoyDir).sort().join();
          const before = listing();
          const first = await inject(tmp, id, c.extra);
          const second = await inject(tmp, id, c.extra);
          const text = first.stdout + second.stdout;
          kit.assert(first.stdout.includes('memory unavailable — session files') && second.stdout.includes('memory unavailable — session files')
            && first.stdout.includes('is not a private directory of this user') && !first.stdout.includes('could not be created')
            && first.stdout.includes('jarilo-') && !text.includes('PLANTED') && !text.includes('Tier one'),
          `${c.what}: refused with the in-band marker on every prompt, and nothing of its content appears (${JSON.stringify(first.stdout.slice(0, 200))})`);
          kit.assert(listing() === before && read(join(decoyDir, `jarilo-injected-${id}.context`)) === 'PLANTED CONTEXT'
            && !existsSync(join(decoyDir, `jarilo-injected-${id}`)),
          `${c.what}: nothing was written into it, and no marker was claimed`);
          const released = await release(tmp, id, c.extra);
          kit.assert(released.status === 0 && released.stdout === '' && listing() === before,
            `${c.what}: --release leaves it alone as well`);
        }

        // the old place: this uid's leftovers go on release; another uid's never do
        const tmpOld = newTmp('dir-tmp-old');
        const idOld = nextSession();
        const leftovers = ['', '.context', '.patterns', '.fired'].map((suffix) => join(tmpOld, `jarilo-injected-${idOld}${suffix}`));
        for (const file of leftovers) writeFileSync(file, 'old');
        const idOther = nextSession();
        const otherFile = join(tmpOld, `jarilo-injected-${idOther}`);
        writeFileSync(otherFile, 'old');
        const dead = new Date(Date.now() - 30 * 24 * 3_600_000);
        utimesSync(otherFile, dead, dead);
        await release(tmpOld, idOld, { FAKE_UID: String(uid + 1), NODE_OPTIONS: `--require ${asOther}` });
        kit.assert(leftovers.every((f) => existsSync(f)) && existsSync(otherFile),
          "run as another uid, --release (and the residue pass) removes none of this uid's files at the old place");
        await release(tmpOld, idOld);
        kit.assert(leftovers.every((f) => !existsSync(f)) && !existsSync(otherFile),
          "run as the owner, it removes the session's own leftovers and this uid's dead sessions' at the old place");

        // the extractor's sweep: the private directory and this uid's old-place files, never an unsafe directory
        const ancient = new Date(Date.now() - 40 * 24 * 3_600_000);
        const sweepOf = (tmp: string) => spawnSync('npx', ['tsx', 'src/pipeline/extract.ts', '--sweep'], {
          encoding: 'utf8', timeout: 120_000, cwd: ROOT,
          env: envOf({ JARILO_HOME: join(base, 'sweep-home'), TMPDIR: tmp, JARILO_LOG_LEVEL: 'error' }),
        });
        const old = (file: string) => { writeFileSync(file, ''); utimesSync(file, ancient, ancient); };
        const sweepGood = newTmp('dir-tmp-sweep');
        const goodDir = sessionDirectory(sweepGood).dir;
        old(join(goodDir, 'jarilo-injected-sweep-new-0001'));
        old(join(sweepGood, 'jarilo-injected-sweep-old-0001'));
        const swept = sweepOf(sweepGood);
        kit.assert(swept.status === 0 && !existsSync(join(goodDir, 'jarilo-injected-sweep-new-0001')) && !existsSync(join(sweepGood, 'jarilo-injected-sweep-old-0001')),
          `the sweep prunes dead sessions' files in the private directory and this uid's at the old place (exit ${swept.status})`);
        const sweepBad = newTmp('dir-tmp-sweep-bad');
        const badDir = join(sweepBad, `jarilo-${uid}`);
        mkdirSync(badDir);
        chmodSync(badDir, 0o750);
        old(join(badDir, 'jarilo-injected-sweep-bad-0001'));
        const sweptBad = sweepOf(sweepBad);
        kit.assert(sweptBad.status === 0 && existsSync(join(badDir, 'jarilo-injected-sweep-bad-0001')),
          'and leaves a directory that is not this user\'s private one alone');
      } finally {
        await dirGateway.close();
      }
    }

    // ── 6. the doctor reads the registration where CLAUDE_CONFIG_DIR keeps it ──
    {
      const home = join(base, 'doctor-home');
      const cfg = join(home, 'cfg');
      mkdirSync(cfg, { recursive: true });
      const saved = { home: process.env.HOME, claude: process.env.CLAUDE_CONFIG_DIR };
      const mcp = async () => (await runDoctor()).find((f) => f.check === 'mcp server');
      try {
        process.env.HOME = home;
        writeFileSync(join(cfg, '.claude.json'), registration('http://127.0.0.1:9/mcp', 'doctor-token'));
        process.env.CLAUDE_CONFIG_DIR = cfg;
        const inDir = await mcp();
        kit.assert(inDir?.level === 'ok' && inDir.detail.includes('gateway'),
          `with CLAUDE_CONFIG_DIR set, the doctor finds the registration in that directory (${inDir?.level}: ${inDir?.detail})`);
        rmSync(join(cfg, '.claude.json'));
        writeFileSync(join(home, '.claude.json'), registration('http://127.0.0.1:9/mcp', 'doctor-token'));
        const homeOnly = await mcp();
        kit.assert(homeOnly?.level === 'fail',
          `and not in the home when that directory has none (${homeOnly?.level}: ${homeOnly?.detail})`);
        delete process.env.CLAUDE_CONFIG_DIR;
        const unset = await mcp();
        kit.assert(unset?.level === 'ok' && unset.detail.includes('gateway'),
          `without the variable it reads ~/.claude.json as before (${unset?.level}: ${unset?.detail})`);
      } finally {
        process.env.HOME = saved.home;
        if (saved.claude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.claude;
      }
    }
  } finally {
    await gateway.close();
    for (const dir of readOnlyRoots) makeWritable(dir);
  }
}
