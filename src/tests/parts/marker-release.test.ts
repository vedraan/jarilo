// T68: the injection marker has one owner. `inject-context.mjs --release` removes
// a session's files; SessionStart runs it, and both capture hooks delegate to it.
//
// Every hook spawned here gets a temp directory of this part's own as TMPDIR,
// so the residue rule can only ever see files made here.

import { sessionDirectory } from '../../session-files.js';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestKit } from '../pipeline.test.js';

const HOOKS = fileURLToPath(new URL('../../hooks/', import.meta.url));
const REPO = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '');
const INJECT = join(HOOKS, 'inject-context.mjs');

/** The files a session half can leave, by the suffix after its marker. */
const SUFFIXES = ['', '.context', '.patterns', '.fired', '.reclaim', '.context.4242.tmp'];

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[marker-release] One owner for the injection marker: --release, SessionStart, both capture hooks');

  const { assert } = kit;
  const base = join(kit.fixtureDir, 'marker-release');
  const tmp = join(base, 'tmp');
  const home = join(base, 'jarilo-home');
  // A HOME with no .claude.json: the container-side capture hook has no gateway
  // to upload to, whatever the machine running the suite has registered.
  const userHome = join(base, 'user-home');
  for (const dir of [tmp, join(home, 'queue'), userHome]) mkdirSync(dir, { recursive: true });

  const env = {
    ...process.env, ...kit.hookEnv(), TMPDIR: tmp, HOME: userHome, JARILO_HOME: home, JARILO_EXTRACTOR: '/nonexistent/extract.js',
  };
  const marker = (id: string) => join(sessionDirectory(tmp).dir, `jarilo-injected-${id}`);
  const plant = (id: string, suffixes: string[] = SUFFIXES) => {
    for (const suffix of suffixes) writeFileSync(`${marker(id)}${suffix}`, '');
  };
  const left = (id: string) => SUFFIXES.filter((suffix) => existsSync(`${marker(id)}${suffix}`));
  const age = (path: string, days: number) => {
    const then = (Date.now() - days * 86_400_000) / 1000;
    utimesSync(path, then, then);
  };
  const release = (input: string, extra: Record<string, string> = {}) =>
    spawnSync('node', [INJECT, '--release'], { input, encoding: 'utf8', timeout: 20_000, env: { ...env, ...extra } });
  const silent = (run: { status: number | null; stdout: string }) => run.status === 0 && run.stdout === '';

  // ── the whole family of one session, and only that one ─────────────
  for (const source of ['startup', 'resume', 'clear', 'compact']) {
    const id = `rel-${source}-0001`;
    // `<id>-more` shares a prefix with `<id>` and is another session.
    plant(id);
    plant(`${id}-more`);
    const run = release(JSON.stringify({ session_id: id, source, hook_event_name: 'SessionStart' }));
    assert(silent(run), `source=${source}: exit 0 and nothing on stdout (${run.status}, ${JSON.stringify(run.stdout)})`);
    assert(left(id).length === 0, `source=${source}: every file of the session is removed (left: ${JSON.stringify(left(id))})`);
    assert(left(`${id}-more`).length === SUFFIXES.length, `source=${source}: another session's files are left alone`);
  }

  // ── payloads that name no usable session remove nothing ────────────
  // An old family shows that not even the residue rule runs for these.
  plant('rel-bystander-1');
  plant('rel-bystander-old');
  for (const suffix of SUFFIXES) age(`${marker('rel-bystander-old')}${suffix}`, 30);
  writeFileSync(join(base, 'x'), 'do not touch');
  plant('short', ['']);
  const before = readdirSync(tmp).sort().join();
  for (const [label, input] of [
    ['no session_id', JSON.stringify({ source: 'resume' })],
    ['a numeric session_id', JSON.stringify({ session_id: 123456789 })],
    ['a malformed payload', '{not json'],
    ['an empty payload', ''],
    ['a payload that is null', 'null'],
    ['a session id with a path in it', JSON.stringify({ session_id: '../x' })],
    ['a session id that is too short', JSON.stringify({ session_id: 'short' })],
  ] as const) {
    const run = release(input);
    assert(silent(run) && readdirSync(tmp).sort().join() === before && existsSync(join(base, 'x')),
      `${label}: exit 0, nothing on stdout, nothing removed (${run.status}, ${JSON.stringify(run.stdout)})`);
  }

  const piped = release(JSON.stringify({ session_id: 'rel-bystander-1', source: 'startup' }), { JARILO_PIPELINE: '1' });
  assert(silent(piped) && readdirSync(tmp).sort().join() === before,
    'JARILO_PIPELINE=1: nothing is removed, neither the session named nor residue');

  // ── residue: dead sessions, judged by the marker ───────────────────
  plant('rel-dead-8days');
  age(marker('rel-dead-8days'), 8);                        // its other files are new: the marker decides
  plant('rel-idle-6days');
  for (const suffix of SUFFIXES) age(`${marker('rel-idle-6days')}${suffix}`, 6);
  plant('rel-live-oldfile');
  age(`${marker('rel-live-oldfile')}.context`, 20);        // written once, long ago, by a live session
  plant('rel-orphan-old', ['.context']);
  age(`${marker('rel-orphan-old')}.context`, 8);
  plant('rel-orphan-new', ['.context']);
  age(`${marker('rel-orphan-new')}.context`, 6);
  const foreign = join(tmp, 'someone-elses-file');
  writeFileSync(foreign, '');
  age(foreign, 40);

  const swept = release(JSON.stringify({ session_id: 'rel-releaser-1', source: 'startup' }));
  assert(silent(swept), 'a release of a session with no files exits 0 and says nothing');
  assert(left('rel-dead-8days').length === 0, `a family whose marker is 8 days old is removed (left: ${JSON.stringify(left('rel-dead-8days'))})`);
  assert(left('rel-bystander-old').length === 0, 'and so is one that is 30 days old');
  assert(left('rel-idle-6days').length === SUFFIXES.length, 'a family whose marker is 6 days old is kept');
  assert(left('rel-live-oldfile').length === SUFFIXES.length, 'an old file beside a fresh marker is kept');
  assert(!existsSync(`${marker('rel-orphan-old')}.context`), 'an orphan .context 8 days old is removed');
  assert(existsSync(`${marker('rel-orphan-new')}.context`), 'an orphan .context 6 days old is kept');
  assert(existsSync(foreign) && left('rel-bystander-1').length === SUFFIXES.length,
    'a file outside the family name and a live session are untouched');

  // A file that cannot be removed does not stop the rest or fail the hook.
  plant('rel-blocked-001', ['', '.patterns', '.fired']);
  mkdirSync(join(`${marker('rel-blocked-001')}.context`, 'inside'), { recursive: true });
  const blocked = release(JSON.stringify({ session_id: 'rel-blocked-001' }));
  assert(silent(blocked) && !existsSync(marker('rel-blocked-001')) && !existsSync(`${marker('rel-blocked-001')}.fired`),
    'something that cannot be unlinked is skipped, and the rest of the family still goes');

  // ── after a release the next prompt injects again ──────────────────
  const stub = kit.makeStubDist('stub-dist-marker-release', 'ok');
  const hookEnv = { TMPDIR: tmp, JARILO_HOME: home, JARILO_DIST: stub.dist, JARILO_STUB_LOG: stub.log };
  const session = 'rel-reinject-01';
  const prompt = (text: string) => kit.runInjectHook('local', { session_id: session, prompt: text, cwd: '/x/storefront' }, hookEnv);
  assert((await prompt('first prompt')).stdout.includes('STUB COMPACT'), 'the first prompt of a session injects');
  assert((await prompt('second prompt')).stdout === '', 'the second does not');
  release(JSON.stringify({ session_id: session, source: 'resume' }));
  assert((await prompt('after the resume')).stdout.includes('STUB COMPACT'), 'after a release the next prompt claims and injects again');
  assert(existsSync(marker(session)), 'and the fresh claim is in place');

  // ── both capture hooks delegate ────────────────────────────────────
  // The container pair is laid out as its installer copies it in, under the
  // installed names.
  const container = join(base, 'container-hooks');
  mkdirSync(container, { recursive: true });
  copyFileSync(join(HOOKS, 'sandbox-capture.mjs'), join(container, 'jarilo-capture.mjs'));
  copyFileSync(INJECT, join(container, 'jarilo-inject.mjs'));
  const captures = [
    ['capture-session.sh', 'bash', join(HOOKS, 'capture-session.sh')],
    ['sandbox-capture.mjs', 'node', join(HOOKS, 'sandbox-capture.mjs')],
    ['the container copy, jarilo-capture.mjs', 'node', join(container, 'jarilo-capture.mjs')],
  ] as const;
  let n = 0;
  for (const [label, cmd, script] of captures) {
    for (const event of ['PreCompact', 'SessionEnd']) {
      const id = `rel-capture-${++n}-${event}`;
      plant(id);
      const run = spawnSync(cmd, [script], {
        input: JSON.stringify({ session_id: id, transcript_path: join(base, 'none.jsonl'), cwd: '/x/storefront', hook_event_name: event }),
        encoding: 'utf8', timeout: 20_000, env,
      });
      assert(silent(run), `${label}, ${event}: exit 0 and nothing on stdout`);
      assert(left(id).length === 0, `${label}, ${event}: no file of the family is left (left: ${JSON.stringify(left(id))})`);
    }
  }

  // Without the inject hook beside them, or with one that fails, they carry on.
  const alone = join(base, 'alone', 'src', 'hooks');
  mkdirSync(alone, { recursive: true });
  copyFileSync(join(HOOKS, 'capture-session.sh'), join(alone, 'capture-session.sh'));
  chmodSync(join(alone, 'capture-session.sh'), 0o755);
  const transcript = kit.writeFixture('marker-release.jsonl', [{ type: 'user', message: { role: 'user', content: 'one' } }]);
  for (const [label, install] of [
    ['missing', () => {}],
    ['failing', () => writeFileSync(join(alone, 'inject-context.mjs'), 'process.stdout.write("noise"); process.exit(3);\n')],
  ] as const) {
    install();
    const id = `rel-alone-${label}`;
    const run = spawnSync('bash', [join(alone, 'capture-session.sh')], {
      input: JSON.stringify({ session_id: id, transcript_path: transcript, cwd: '/x/storefront' }),
      encoding: 'utf8', timeout: 20_000, env,
    });
    assert(silent(run) && existsSync(join(home, 'queue', `${id}.json`)),
      `capture-session.sh with the inject hook ${label}: exit 0, silent, and the session is still queued`);
  }

  const named = readdirSync(HOOKS).filter((file) => readFileSync(join(HOOKS, file), 'utf8').includes('jarilo-injected-'));
  assert(JSON.stringify(named) === '["inject-context.mjs"]', `only inject-context.mjs names the files (got ${JSON.stringify(named)})`);

  // ── the fourth hook entry ──────────────────────────────────────────
  const hostCapture = `[ -x "${REPO}/src/hooks/capture-session.sh" ] || exit 0; exec "${REPO}/src/hooks/capture-session.sh"`;
  const hostInject = `[ -f "${REPO}/src/hooks/inject-context.mjs" ] || exit 0; exec node "${REPO}/src/hooks/inject-context.mjs" --mode local`;
  const hostRelease = `[ -f "${REPO}/src/hooks/inject-context.mjs" ] || exit 0; exec node "${REPO}/src/hooks/inject-context.mjs" --release`;
  const entry = (command: string, timeout: number) => [{ hooks: [{ type: 'command', command, timeout }] }];
  const claudeDir = join(base, 'claude');
  mkdirSync(claudeDir, { recursive: true });
  const settingsPath = join(claudeDir, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({
    hooks: {
      SessionEnd: entry(hostCapture, 10),
      PreCompact: entry(hostCapture, 10),
      UserPromptSubmit: entry(hostInject, 30),
      SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo not ours', timeout: 5 }] }],
    },
  }));

  const doctor = await import('../../ops/doctor.js');
  const without = doctor.checkHooks(REPO, claudeDir, userHome);
  assert(without.level === 'warn' && without.detail.includes('SessionStart is not registered')
    && without.remedy === `cd ${REPO} && npm run install:host`,
    `doctor: three hooks without SessionStart is a warning with the installer as remedy (${without.level}: ${without.detail})`);

  const merge = () => spawnSync('node', [join(HOOKS, 'install-merge.cjs')], {
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      ...env,
      JARILO_CLAUDE_DIR: claudeDir,
      JARILO_CAPTURE_COMMAND: hostCapture,
      JARILO_INJECT_COMMAND: hostInject,
      JARILO_RELEASE_COMMAND: hostRelease,
      JARILO_CAPTURE_MARKER: 'capture-session.sh',
      JARILO_INJECT_MARKER: 'inject-context.mjs',
      JARILO_DIRECTIVE: 'directive',
    },
  });
  type Groups = Array<{ matcher?: string; hooks: Array<{ command: string; timeout: number }> }>;
  const groups = (path: string, event: string): Groups =>
    (JSON.parse(readFileSync(path, 'utf8')) as { hooks: Record<string, Groups> }).hooks[event] ?? [];

  const added = merge();
  const starts = groups(settingsPath, 'SessionStart');
  assert(added.status === 0 && added.stdout.includes('added 1 hook entries') && !added.stdout.includes('updated'),
    `the merge adds exactly the fourth entry to a settings file with three (${added.stdout.trim()})`);
  assert(starts.length === 2 && starts[0].hooks[0].command === 'echo not ours' && starts[1].matcher === undefined
    && starts[1].hooks[0].command === hostRelease && starts[1].hooks[0].timeout === 10,
    'it has no matcher and runs the release command, and somebody else\'s SessionStart hook is left alone');
  const written = readFileSync(settingsPath, 'utf8');
  const again = merge();
  assert(again.status === 0 && again.stdout.includes('hook entries already installed') && readFileSync(settingsPath, 'utf8') === written,
    'a second run changes nothing');
  const withIt = doctor.checkHooks(REPO, claudeDir, userHome);
  assert(withIt.level === 'ok', `doctor: with all four it is ok (${withIt.level}: ${withIt.detail})`);
  const moved = doctor.checkHooks('/srv/jarilo', claudeDir, userHome);
  assert(moved.level === 'fail' && moved.detail.includes('SessionStart points at another checkout'),
    'doctor: for another checkout it fails, and names SessionStart too');

  // ── what the installers write ──────────────────────────────────────
  // The entry is run as written, against a planted family.
  const runEntry = (command: string, id: string) => {
    plant(id);
    const run = spawnSync('bash', ['-c', command], {
      input: JSON.stringify({ session_id: id, source: 'resume' }), encoding: 'utf8', timeout: 20_000, env,
    });
    return silent(run) && left(id).length === 0;
  };
  for (const [label, script, registered] of [
    ['host installer', 'install-host.sh', false],
    ['client installer', 'install-client.sh', true],
  ] as const) {
    const machine = join(base, script);
    mkdirSync(machine, { recursive: true });
    if (registered) {
      writeFileSync(join(machine, '.claude.json'), JSON.stringify({
        mcpServers: { jarilo: { type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer stub-token' } } },
      }));
    }
    const installed = spawnSync('bash', [join(HOOKS, script)], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...env, HOME: machine, CLAUDE_CONFIG_DIR: '', JARILO_HOME: join(machine, '.jarilo'),
        JARILO_OPERATOR_NAME: '',
      },
    });
    const command = installed.status === 0
      ? groups(join(machine, '.claude', 'settings.json'), 'SessionStart')[0]?.hooks[0].command ?? ''
      : '';
    assert(command === hostRelease, `${label}: SessionStart runs this checkout's inject hook with --release (${command || installed.stderr})`);
    assert(runEntry(command, `rel-installed-${label[0]}`), `${label}: and that entry, run as written, releases the session`);
  }

  // The container installer talks to docker; a stand-in records what it passes.
  const bin = join(base, 'bin');
  mkdirSync(bin, { recursive: true });
  const calls = join(base, 'docker-args');
  // Answers what the installer asks of a user (home, passwd, ownership) and records every argument.
  writeFileSync(join(bin, 'docker'), [
    '#!/usr/bin/env bash',
    'printf "%s\\0" "$@" >>"$DOCKER_LOG"',
    'script="$*"',
    'case "$script" in',
    '  *CLAUDE_CONFIG_DIR*) printf "/home/node\\n\\n"; exit 0;;',
    '  *getent*|*"-O"*|*"! -d"*) exit 0;;',
    'esac',
    'cat >/dev/null 2>&1 </dev/stdin || true',
    '',
  ].join('\n'));
  chmodSync(join(bin, 'docker'), 0o755);
  const sandbox = spawnSync('bash', [join(HOOKS, 'install-sandbox-capture.sh'), 'example-box', 'storefront'], {
    encoding: 'utf8', timeout: 30_000, input: '',
    env: { ...env, PATH: `${bin}:${process.env.PATH}`, DOCKER_LOG: calls, JARILO_OPERATOR_NAME: '' },
  });
  const passed = existsSync(calls) ? readFileSync(calls, 'utf8').split('\0') : [];
  const inBox = '/home/node/.claude/hooks/jarilo-inject.mjs';
  assert(sandbox.status === 0
    && passed.includes(`JARILO_RELEASE_COMMAND=[ -f ${inBox} ] || exit 0; exec node ${inBox} --release`),
    `container installer: the release command uses the path inside the container (exit ${sandbox.status})`);
}
