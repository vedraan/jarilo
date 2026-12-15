// The gateway as a container image — everything about it that can be checked without Docker
// running: /healthz, the gateway's own sweep, claims across restarts and namespaces, the bind
// notice behind a proxy, the doctor for a server, a rejected model login named as such; and the
// static files (Dockerfile, compose, example env). `npm run test:image` is the one with Docker.
// Compose is read with `docker compose config` when the CLI is there; that renders text and
// starts nothing. Every value that looks like a secret in here is invented.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { claimIsLive, processIdentity, withLoginCause } from '../../pipeline/extract.js';
import { exposureNotice, exposureWarning, guardPrivateProjects, storeLabel, sweepSettings } from '../../mcp/gateway-listen.js';
import { containerRemedy } from '../../ops/doctor.js';
import type { TestKit } from '../pipeline.test.js';

const ROOT = new URL('../../../', import.meta.url).pathname;
const SERVER = join(ROOT, 'dist', 'mcp', 'http-server.js');
const EXTRACTOR = join(ROOT, 'dist', 'pipeline', 'extract.js');
const DOCTOR = join(ROOT, 'dist', 'ops', 'doctor.js');
const NO_STORE = 'http://127.0.0.1:1';
const NO_REDIS = 'redis://127.0.0.1:1';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !done()) await sleep(100);
  return done();
}
const text = (path: string): string => {
  try { return readFileSync(path, 'utf8'); } catch { return ''; }
};
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const address = probe.address();
    probe.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no port'))));
  });
});

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[gateway-image] The gateway as a container: health, sweep, claims, bind notice, doctor, login cause, static files');
  const dir = join(kit.fixtureDir, 'gateway-image');
  mkdirSync(dir, { recursive: true });
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

  // ── a gateway process with a home of its own, no store behind it ──
  async function startGateway(name: string, host: string, extra: Record<string, string> = {}) {
    const home = join(dir, name);
    mkdirSync(home, { recursive: true });
    const port = await freePort();
    const token = randomUUID().replace(/-/g, '');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...kit.gatewayEnv(),
      JARILO_HOME: home,
      JARILO_LOG: join(home, 'gateway.log'),
      JARILO_LOG_SOURCE: `${kit.LOG_TAG}.gateway-image-test`,
      JARILO_GATEWAY_HOST: host,
      JARILO_GATEWAY_PORT: String(port),
      JARILO_GATEWAY_TOKEN: token,
      JARILO_BACKUP: '0',
      // The suite may use a short interval; the floor of 60 s is asserted on the function.
      JARILO_GATEWAY_SWEEP_FLOOR_MS: '100',
      QDRANT_URL: NO_STORE,
      OLLAMA_URL: NO_STORE,
      REDIS_URL: NO_REDIS,
      QDRANT_COLLECTION: kit.TEST_COLLECTION,
      REDIS_PREFIX: kit.TEST_REDIS_PREFIX,
      ...extra,
    };
    delete env.JARILO_GATEWAY;
    const child = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
    await until(() => stderr.includes('redis prefix:') || child.exitCode !== null, 20_000);
    await sleep(300); // the notice is printed right after that line
    return {
      home, port, token, stderr: () => stderr, up: () => stderr.includes('redis prefix:'), url: `http://127.0.0.1:${port}`,
      log: join(home, 'gateway.log'), pipelineLog: join(home, 'pipeline.log'),
      async stop() {
        if (child.exitCode === null) child.kill('SIGTERM');
        await exited;
      },
    };
  }
  const sweepLines = (home: string) =>
    text(join(home, 'pipeline.log')).split('\n').filter((l) => l.includes('sweep status=skipped reason=store-unavailable')).length;

  // ── 3. /healthz ──
  {
    const gateway = await startGateway('health', '127.0.0.1');
    try {
      const plain = await fetch(`${gateway.url}/healthz`);
      const body = await plain.text();
      kit.assert(plain.status === 200 && body === 'ok\n',
        `GET /healthz answers 200 and a fixed body without a token (${plain.status} ${JSON.stringify(body)})`);
      const withToken = await fetch(`${gateway.url}/healthz`, { headers: { Authorization: `Bearer ${gateway.token}` } });
      kit.assert(withToken.status === 200 && await withToken.text() === body, 'and the same with a token');
      for (let i = 0; i < 20; i++) await fetch(`${gateway.url}/healthz`);
      await sleep(300);
      kit.assert(!/healthz/.test(text(gateway.log)), '22 health checks leave no line about themselves in the log');
      kit.assert(!/version|qdrant|redis|user|owner|collection/i.test(body)
        && [...plain.headers.keys()].every((h) => !/version|powered/i.test(h)),
      'it says nothing about stores, users or version');
      const post = await fetch(`${gateway.url}/healthz`, { method: 'POST' });
      const other = await fetch(`${gateway.url}/mcp`, { method: 'GET' });
      const near = await fetch(`${gateway.url}/healthz/x`);
      kit.assert(post.status === 401 && other.status === 401 && near.status === 401,
        `every other path and method is as before: 401 without a token (${post.status} ${other.status} ${near.status})`);
    } finally {
      await gateway.stop();
    }
  }

  // ── 6. the bind notice ──
  {
    const invented = {};
    const warning = exposureWarning('0.0.0.0', false, invented);
    const proxied = exposureNotice('0.0.0.0', false, 'behind-proxy', invented);
    kit.assert(proxied?.level === 'info' && !!proxied.message && !/cross the network in clear/.test(proxied.message),
      'behind-proxy: one info line instead of the warning');
    kit.assert(exposureNotice('0.0.0.0', false, undefined, invented)?.message === warning
      && exposureNotice('0.0.0.0', false, 'yes', invented)?.message === warning
      && exposureNotice('0.0.0.0', false, '', invented)?.level === 'warn'
      && exposureNotice('0.0.0.0', false, 'Behind-Proxy-ish', invented)?.level === 'warn',
    'any other value, or none: the warning as today');
    kit.assert(exposureNotice('0.0.0.0', true, 'behind-proxy', invented) === null
      && exposureNotice('127.0.0.1', false, 'behind-proxy', invented) === null,
    'with TLS, or on loopback, there is nothing to say either way');

    const warned = await startGateway('bind-warn', '0.0.0.0');
    const quiet = await startGateway('bind-proxy', '0.0.0.0', { JARILO_GATEWAY_PLAIN_HTTP: 'behind-proxy' });
    try {
      kit.assert(warned.stderr().includes('cross the network in clear'),
        'the process, on 0.0.0.0 without the setting, still prints the warning');
      kit.assert(!quiet.stderr().includes('cross the network in clear') && quiet.stderr().includes('behind-proxy')
        && text(quiet.log).includes('behind-proxy') && !/"level":"warn"[^\n]*without TLS/.test(text(quiet.log)),
      `and with it prints one line saying so, not the warning (${quiet.stderr().trim().split('\n').slice(-1)[0].slice(0, 120)})`);
    } finally {
      await warned.stop();
      await quiet.stop();
    }
  }

  // ── 4. the gateway's own sweep ──
  {
    // Stores that do not answer: every sweep says so in pipeline.log, one line each, and does no more.
    const once = await startGateway('sweep-once', '127.0.0.1', { JARILO_GATEWAY_SWEEP_MS: '' });
    const never = await startGateway('sweep-never', '127.0.0.1', { JARILO_GATEWAY_SWEEP_MS: '0' });
    try {
      const began = await until(() => sweepLines(once.home) >= 1, 15_000);
      await sleep(1500);
      kit.assert(began && sweepLines(once.home) === 1,
        `a sweep is started when the gateway is listening, and the default interval is not seconds (${sweepLines(once.home)} line(s))`);
      kit.assert(sweepLines(never.home) === 0, 'JARILO_GATEWAY_SWEEP_MS=0 starts none');
    } finally {
      await once.stop();
      await never.stop();
    }

    const often = await startGateway('sweep-often', '127.0.0.1', { JARILO_GATEWAY_SWEEP_MS: '400' });
    try {
      const repeated = await until(() => sweepLines(often.home) >= 3, 20_000);
      kit.assert(repeated, `and with a short interval, again and again (${sweepLines(often.home)} line(s))`);
    } finally {
      await often.stop();
    }

    // One that cannot finish at once: the embedding endpoint takes the whole 5 s probe to give up.
    const hang = createServer(() => { /* accepts, never answers */ });
    await new Promise<void>((resolve) => hang.listen(0, '127.0.0.1', resolve));
    const hangPort = (hang.address() as { port: number }).port;
    const slow = await startGateway('sweep-slow', '127.0.0.1', {
      JARILO_GATEWAY_SWEEP_MS: '200', OLLAMA_URL: `http://127.0.0.1:${hangPort}`,
    });
    const own = (home: string) => readdirSync('/proc').filter((n) => /^\d+$/.test(n)).filter((pid) => {
      try {
        return text(`/proc/${pid}/cmdline`).includes('extract.js\0--sweep')
          && text(`/proc/${pid}/environ`).split('\0').includes(`JARILO_HOME=${home}`);
      } catch { return false; }
    }).length;
    try {
      let most = 0;
      const until3 = Date.now() + 3_500;
      while (Date.now() < until3) { most = Math.max(most, own(slow.home)); await sleep(50); }
      kit.assert(most === 1, `while a sweep runs the timer starts no second one (at most ${most} at once, over 17 ticks)`);
      kit.assert(sweepLines(slow.home) === 0, 'and it had not finished meanwhile, so that proves something');
    } finally {
      await slow.stop();
      hang.close();
    }
  }

  // ── 5. claims ──
  {
    const here = processIdentity();
    const file = join(dir, 'claim.json');
    const claim = (fields: Record<string, unknown>) => {
      writeFileSync(file, JSON.stringify(fields));
      return claimIsLive(file);
    };
    const gone = 2_147_000_000; // beyond any pid_max
    const linux = here.ns !== undefined && here.start !== undefined;
    kit.assert(linux, `this process has a namespace and a start time (${here.ns} ${here.start})`);
    kit.assert(here.ns === readlinkSync('/proc/self/ns/pid'), 'the namespace is what /proc/self/ns/pid says');
    const fresh = minutesAgo(1);
    const table: Array<[string, boolean, boolean]> = [
      ['same namespace, same start time, fresh', claim({ pid: process.pid, at: fresh, ns: here.ns, start: here.start }), true],
      ['same namespace, the pid is running but started at another time (reused)', claim({ pid: process.pid, at: fresh, ns: here.ns, start: (here.start ?? 0) + 7 }), false],
      ['same namespace, no such process', claim({ pid: gone, at: fresh, ns: here.ns, start: here.start }), false],
      ['same namespace, same start time, but dated 61 minutes ago', claim({ pid: process.pid, at: minutesAgo(61), ns: here.ns, start: here.start }), false],
      ['another namespace, fresh: the pid cannot be checked, so it is live', claim({ pid: gone, at: fresh, ns: 'pid:[1]', start: 5 }), true],
      ['another namespace, fresh, a pid that happens to run here', claim({ pid: process.pid, at: fresh, ns: 'pid:[1]', start: (here.start ?? 0) + 7 }), true],
      ['another namespace, 61 minutes old', claim({ pid: gone, at: minutesAgo(61), ns: 'pid:[1]', start: 5 }), false],
      ['old format, its pid is running and it is fresh', claim({ pid: process.pid, at: fresh }), true],
      ['old format, no such process', claim({ pid: gone, at: fresh }), false],
      ['old format, running but 61 minutes old', claim({ pid: process.pid, at: minutesAgo(61) }), false],
      ['same boot, same namespace, same start time', claim({ pid: process.pid, at: fresh, ns: here.ns, start: here.start, boot: here.boot }), true],
      ['another boot, same namespace: the pid cannot be checked, so fresh is live', claim({ pid: gone, at: fresh, ns: here.ns, start: here.start, boot: 'a-boot-of-another-day' }), true],
      ['another boot, 61 minutes old', claim({ pid: gone, at: minutesAgo(61), ns: here.ns, start: here.start, boot: 'a-boot-of-another-day' }), false],
      ['same boot, the pid reused', claim({ pid: process.pid, at: fresh, ns: here.ns, start: (here.start ?? 0) + 7, boot: here.boot }), false],
    ];
    const future = (minutes: number, extra: Record<string, unknown>) => claim({ pid: gone, at: new Date(Date.now() + minutes * 60_000).toISOString(), ...extra });
    kit.assert(future(30, { ns: 'pid:[1]', start: 5 }) === false && future(30, { ns: here.ns, start: here.start, boot: 'another' }) === false,
      'a claim dated 30 minutes ahead is not live where its pid cannot be checked (another namespace, another boot)');
    kit.assert(future(2, { ns: 'pid:[1]', start: 5 }) === true, 'a couple of minutes of clock difference is allowed');
    kit.assert(claim({ pid: process.pid, at: new Date(Date.now() + 30 * 60_000).toISOString(), ns: here.ns, start: here.start, boot: here.boot }) === true,
      'where the pid can be checked, the date does not matter: this process, at its own start time, is live');
    process.env.JARILO_CONTAINER = '1';
    const futureOld = claim({ pid: process.pid, at: new Date(Date.now() + 30 * 60_000).toISOString() });
    delete process.env.JARILO_CONTAINER;
    kit.assert(futureOld === false, 'and an old-format claim read in a container, dated ahead, is not live either');
    kit.assert(typeof here.boot === 'string' && here.boot.length > 8, `the identity holds the boot id (${here.boot})`);
    // Inside a container (JARILO_CONTAINER=1) a claim with no namespace came from somewhere whose pids are not these.
    process.env.JARILO_CONTAINER = '1';
    const inContainer = [
      claim({ pid: gone, at: fresh }), claim({ pid: gone, at: minutesAgo(61) }), claim({ pid: process.pid, at: fresh }),
    ];
    delete process.env.JARILO_CONTAINER;
    kit.assert(inContainer.join() === 'true,false,true',
      `in a container, a claim without a namespace cannot be checked: live while under an hour old, dead pid or not (${inContainer.join()})`);
    kit.assert(claim({ pid: gone, at: fresh }) === false, 'outside a container the same claim keeps the older rule: the pid is gone, so dead');
    for (const [what, got, want] of table) kit.assert(got === want, `claim table: ${what} is ${want ? 'live' : 'not live'}`);

    // A claim the extractor writes carries them. The stand-in model copies it while the run holds it.
    const home = join(dir, 'claims-home');
    const queue = join(home, 'queue');
    mkdirSync(queue, { recursive: true });
    const seen = join(home, 'claim-seen');
    const stand = join(home, 'stand-in.sh');
    writeFileSync(stand, [
      '#!/bin/sh',
      'prompt=$(cat)',
      `case "$prompt" in *'"verdicts"'*) printf '%s\\n' '{"verdicts":[]}'; exit 0 ;; esac`,
      `cp "${join(queue, 'gwimg-claim.claim')}" "${seen}"`,
      `printf '%s\\n' '{"facts":[],"episode":null}'`,
      '',
    ].join('\n'), { mode: 0o755 });
    const transcript = kit.writeFixture('gwimg-claim.jsonl', [
      { type: 'user', message: { role: 'user', content: 'Where is the harbour manual kept?' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'In the cabinet.' }] } },
      { type: 'user', message: { role: 'user', content: 'Good, keep that in mind.' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } },
    ]);
    writeFileSync(join(queue, 'gwimg-claim.json'), JSON.stringify({
      sessionId: 'gwimg-claim', cwd: '/home/someone/gwimg', project: 'gwimg', enqueuedAt: minutesAgo(45), transcriptPath: transcript,
    }));
    const run = spawnSync(process.execPath, [EXTRACTOR, '--session', 'gwimg-claim'], {
      env: {
        ...process.env, ...kit.childEnv(), JARILO_HOME: home, JARILO_LOG: join(home, 'jarilo.log'),
        JARILO_EXTRACT_CMD: stand, JARILO_BACKUP: '0',
        QDRANT_COLLECTION: kit.TEST_COLLECTION, REDIS_PREFIX: kit.TEST_REDIS_PREFIX,
      },
      timeout: 120_000, encoding: 'utf8',
    });
    let written: { pid?: number; ns?: string; start?: number } = {};
    try { written = JSON.parse(text(seen)); } catch { /* asserted below */ }
    kit.assert(run.status === 0 && written.ns === here.ns && Number.isInteger(written.start) && Number.isInteger(written.pid),
      `the claim a run writes names its pid namespace and its start time (${text(seen).replace(/"token":"[^"]*"/, '')})`);
  }

  // ── 8. a rejected login says so ──
  {
    const login = withLoginCause('claude exited 1: Invalid API key · Please run /login', 'Invalid API key · Please run /login');
    const plain = withLoginCause('claude exited 1: segmentation fault', 'segmentation fault');
    kit.assert(login.startsWith('login rejected') && plain === 'claude exited 1: segmentation fault',
      'a failure that names the login is led by it, any other is as it was');
    kit.assert(!withLoginCause('claude exited 1: sk-ant-oat01-AAAA_bbb-CCC', 'x').includes('sk-ant'),
      'a key-shaped string is cut out of the cause');

    const home = join(dir, 'login-home');
    const queue = join(home, 'queue');
    mkdirSync(queue, { recursive: true });
    const transcript = kit.writeFixture('gwimg-login.jsonl', [
      { type: 'user', message: { role: 'user', content: 'Where is the harbour manual kept?' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'In the cabinet.' }] } },
      { type: 'user', message: { role: 'user', content: 'Good, keep that in mind.' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } },
    ]);
    const attempt = (id: string, script: string[]) => {
      const stand = join(home, `${id}.sh`);
      writeFileSync(stand, ['#!/bin/sh', 'cat >/dev/null', ...script, ''].join('\n'), { mode: 0o755 });
      writeFileSync(join(queue, `${id}.json`), JSON.stringify({
        sessionId: id, cwd: '/home/someone/gwimg', project: 'gwimg', enqueuedAt: minutesAgo(45), transcriptPath: transcript,
      }));
      spawnSync(process.execPath, [EXTRACTOR, '--session', id], {
        env: {
          ...process.env, ...kit.childEnv(), JARILO_HOME: home, JARILO_LOG: join(home, 'jarilo.log'),
          JARILO_EXTRACT_CMD: stand, JARILO_BACKUP: '0',
          QDRANT_COLLECTION: kit.TEST_COLLECTION, REDIS_PREFIX: kit.TEST_REDIS_PREFIX,
        },
        timeout: 120_000,
      });
      const line = text(join(home, 'pipeline.log')).split('\n').find((l) => l.includes(`session=${id} `) && l.includes('model-unavailable')) ?? '';
      let kept: { modelFailures?: number } = {};
      try { kept = JSON.parse(text(join(queue, `${id}.json`))); } catch { /* gone */ }
      return { line, kept };
    };
    const refused = attempt('gwimg-login-a', ['echo "Invalid API key · Please run /login" >&2', 'exit 1']);
    kit.assert(/error=model-unavailable login rejected/.test(refused.line) && refused.kept.modelFailures === 1,
      `claude -p exiting on a rejected login: the cause names the login, the entry is kept and counted as a model failure (${refused.line.slice(40, 200)})`);
    const expired = attempt('gwimg-login-b', [`printf '%s\\n' '{"type":"result","is_error":true,"result":"OAuth token has expired. Please run /login"}'`]);
    kit.assert(/error=model-unavailable login rejected/.test(expired.line) && expired.kept.modelFailures === 1,
      'the same in the envelope of a run that exits 0 with is_error');
    const silent = attempt('gwimg-login-d', [`printf '%s\\n' '{"type":"result","is_error":true,"api_error_status":401,"result":"Failed to authenticate. API Error: 401 OAuth access token is invalid."}'`, 'exit 1']);
    kit.assert(/error=model-unavailable login rejected/.test(silent.line) && /Failed to authenticate/.test(silent.line) && silent.kept.modelFailures === 1,
      'what the real CLI does with a bad token — exit 1, the reason only in its stdout envelope — is named, with that reason');
    const other = attempt('gwimg-login-c', ['echo "something else broke" >&2', 'exit 1']);
    kit.assert(/error=model-unavailable claude|error=model-unavailable \S+ exited 1/.test(other.line) && !/login rejected/.test(other.line),
      `a failure that is not the login does not claim to be (${other.line.slice(40, 160)})`);
  }

  // ── 7. the doctor for a server ──
  {
    const home = join(dir, 'doctor-home');
    const claudeDir = join(dir, 'doctor-claude');
    mkdirSync(home, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });
    const SECRET_KEY = 'sk-ant-api03-invented-key-0000';
    const SECRET_TOKEN = 'sk-ant-oat01-invented-token-1111';
    const doctor = (args: string[], env: Record<string, string>) => {
      const clean: NodeJS.ProcessEnv = { ...process.env, ...kit.childEnv(), JARILO_HOME: home, JARILO_BACKUP: '0',
        HOME: home, CLAUDE_CONFIG_DIR: claudeDir, QDRANT_URL: NO_STORE, OLLAMA_URL: NO_STORE, REDIS_URL: NO_REDIS, ...env };
      for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'JARILO_CONTAINER']) if (!(name in env)) delete clean[name];
      const run = spawnSync(process.execPath, [DOCTOR, ...args], { env: clean, encoding: 'utf8', timeout: 60_000 });
      return { out: run.stdout, err: run.stderr, status: run.status };
    };
    const checks = (out: string): Array<{ check: string; level: string; detail: string; remedy?: string }> => {
      try { return JSON.parse(out); } catch { return []; }
    };
    const names = (args: string[], env: Record<string, string> = {}) =>
      checks(doctor([...args, '--json'], env).out).map((f) => f.check);

    const gw = names(['--gateway']);
    kit.assert(gw.includes('model login') && gw.includes('vector store') && gw.includes('backups')
      && !['hooks', 'directive', 'mcp server', 'build'].some((c) => gw.includes(c)),
    `--gateway leaves out hooks, directive, mcp server and build, and adds model login (${gw.join(', ')})`);
    const plain = names([]);
    kit.assert(['hooks', 'directive', 'mcp server', 'build'].every((c) => plain.includes(c)) && !plain.includes('model login'),
      'without the flag the checklist is as it was');
    kit.assert(names([], { JARILO_CONTAINER: '1' }).includes('model login'), 'JARILO_CONTAINER=1 is the flag by default');

    const both = doctor(['--gateway', '--json'], { ANTHROPIC_API_KEY: SECRET_KEY, CLAUDE_CODE_OAUTH_TOKEN: SECRET_TOKEN });
    const bothLogin = checks(both.out).find((f) => f.check === 'model login');
    kit.assert(bothLogin?.level === 'warn' && /ANTHROPIC_API_KEY/.test(bothLogin.detail) && /CLAUDE_CODE_OAUTH_TOKEN/.test(bothLogin.detail)
      && /ignores the token|wins|uses ANTHROPIC_API_KEY/.test(bothLogin.detail),
    'both variables set: a warning that says the key wins over the token');
    const token = doctor(['--gateway', '--json'], { CLAUDE_CODE_OAUTH_TOKEN: SECRET_TOKEN });
    const tokenLogin = checks(token.out).find((f) => f.check === 'model login');
    kit.assert(tokenLogin?.level === 'ok' && tokenLogin.detail.includes('CLAUDE_CODE_OAUTH_TOKEN'), 'the token alone: ok, named');
    kit.assert(/has not tried it/.test(tokenLogin?.detail ?? '') && /claude -p "Reply with ok"/.test(tokenLogin?.detail ?? ''),
      'the right shape stays ok, and says the doctor has not tried it and how to');
    // The shape of CLAUDE_CODE_OAUTH_TOKEN: invented values only, one warning per shape, never a part of the value.
    const shapes: Array<[string, string, RegExp, string]> = [
      ['the browser code (has a #)', 'invented-browser-aaaa#invented-state-bbbb', /code the browser shows/, 'invented-browser'],
      ['an API key in the wrong variable', 'sk-ant-api03-invented-wrongvar-2222', /API key.*ANTHROPIC_API_KEY/, 'invented-wrongvar'],
      ['quotes around it', '"sk-ant-oat01-invented-quoted-3333"', /quotes or whitespace/, 'invented-quoted'],
      ['whitespace inside it', 'sk-ant-oat01-invented-split 4444', /quotes or whitespace/, 'invented-split'],
      ['no known prefix', 'invented-other-shape-5555', /does not look like a token from `claude setup-token`/, 'invented-other'],
    ];
    shapes.forEach(([label, value, detail, mark]) => {
      const run = doctor(['--gateway', '--json'], { CLAUDE_CODE_OAUTH_TOKEN: value });
      const f = checks(run.out).find((x) => x.check === 'model login');
      kit.assert(f?.level === 'warn' && detail.test(f.detail) && /sk-ant-oat01-/.test(f.remedy ?? '') && /recreate/.test(f.remedy ?? '')
        && /ONE line/.test(f.remedy ?? '') && /docker compose -f docker-compose\.yml -f docker-compose\.gateway\.yml up -d gateway/.test(f.remedy ?? ''),
      `a token with ${label}: a warning, never a FAIL, with the one remedy (${f?.level} ${f?.detail})`);
      kit.assert(!`${run.out}${run.err}`.includes(mark) && !new RegExp(`\\b${value.length}\\b`).test(`${f?.detail} ${f?.remedy}`),
        `and ${label}: no part of the value, no length, in the output`);
    });
    const keyWins = checks(doctor(['--gateway', '--json'], { ANTHROPIC_API_KEY: SECRET_KEY, CLAUDE_CODE_OAUTH_TOKEN: 'a#b' }).out).find((f) => f.check === 'model login');
    kit.assert(/uses ANTHROPIC_API_KEY and ignores the token/.test(keyWins?.detail ?? ''), 'with ANTHROPIC_API_KEY set too, the key-wins warning is unchanged whatever the token looks like');
    const key = doctor(['--gateway', '--json'], { ANTHROPIC_API_KEY: SECRET_KEY });
    kit.assert(!!checks(key.out).find((f) => f.check === 'model login')?.detail.includes('ANTHROPIC_API_KEY'), 'the key alone: named');
    const none = doctor(['--gateway', '--json'], {});
    const noneLogin = checks(none.out).find((f) => f.check === 'model login');
    kit.assert(noneLogin?.level === 'warn' && /docker compose/.test(noneLogin.remedy ?? '') && /setup-token/.test(noneLogin.remedy ?? ''),
      'none at all: a warning whose remedy is worded for compose and names claude setup-token');
    writeFileSync(join(claudeDir, '.credentials.json'), '{}');
    kit.assert(checks(doctor(['--gateway', '--json'], {}).out).find((f) => f.check === 'model login')?.level === 'ok',
      'a stored login counts');
    const all = [both, token, key, none, doctor(['--gateway'], { ANTHROPIC_API_KEY: SECRET_KEY, CLAUDE_CODE_OAUTH_TOKEN: SECRET_TOKEN })];
    kit.assert(all.every((r) => !`${r.out}${r.err}`.includes('invented-key') && !`${r.out}${r.err}`.includes('invented-token')),
      'no secret value in any doctor output, as text or as JSON');
    kit.assert(/docker compose -f docker-compose\.yml -f docker-compose\.gateway\.yml up -d gateway/.test(noneLogin?.remedy ?? ''),
      'the remedy that restarts the gateway names both compose files');
    kit.assert(/^# The Jarilo gateway as a container image:\n#   docker compose -f docker-compose\.yml -f docker-compose\.gateway\.yml/.test(readFileSync(join(ROOT, 'Dockerfile'), 'utf8')) && !/--profile/.test(readFileSync(join(ROOT, 'Dockerfile'), 'utf8')),
      'the first lines of the Dockerfile name the files, not a profile');
    kit.assert(/^# JARILO_EXTERNAL_UNATTENDED /m.test(readFileSync(join(ROOT, 'gateway.env.example'), 'utf8')), 'the example file names JARILO_EXTERNAL_UNATTENDED, commented out');
    const backups = checks(none.out).find((f) => f.check === 'backups');
    kit.assert(/^docker compose exec gateway npm run backup/.test(backups?.remedy ?? ''),
      `remedies are worded for docker compose exec (${backups?.remedy})`);
  }

  // ── 4 (amendment). the interval is held to 60 s .. 24 h ──
  {
    const at = (raw: string | undefined, floor?: string) => sweepSettings(raw, floor);
    kit.assert(at(undefined).ms === 1_800_000 && at('').ms === 1_800_000 && at('abc').ms === 1_800_000 && at('-5').ms === 1_800_000,
      'unset or unreadable: 30 minutes');
    kit.assert(at('0').ms === 0 && at('0').note === undefined, '0 is never, and says nothing');
    kit.assert(at('100').ms === 60_000 && !!at('100').note && at('1').ms === 60_000, 'below 60 s: 60 s, with a note');
    kit.assert(at('99999999999').ms === 86_400_000 && !!at('99999999999').note && at('2147483648').ms === 86_400_000,
      'above 24 h (and above 2^31 ms, where Node fires a timer at once and for ever): 24 h, with a note');
    kit.assert(at('60000').ms === 60_000 && at('60000').note === undefined && at('86400000').note === undefined && at('300000').ms === 300_000,
      'inside the range: as given, no note');
    kit.assert(at('100', '50').ms === 100 && at('30', '50').ms === 50, 'the floor can be lowered, for this suite only');
    const huge = await startGateway('sweep-huge', '127.0.0.1', { JARILO_GATEWAY_SWEEP_MS: '99999999999', JARILO_GATEWAY_SWEEP_FLOOR_MS: '' });
    try {
      await until(() => sweepLines(huge.home) >= 1, 15_000);
      await sleep(1500);
      kit.assert(text(huge.log).split('\n').filter((l) => l.includes('JARILO_GATEWAY_SWEEP_MS=99999999999 is outside')).length === 1
        && sweepLines(huge.home) === 1, 'a value past 2^31 gives one log line and one sweep at start, not a timer firing for ever');
    } finally {
      await huge.stop();
    }
  }

  // ── 2 (amendment). an existing store and an empty home ──
  {
    const home = (name: string) => { const h = join(dir, `guard-${name}`); mkdirSync(h, { recursive: true }); return h; };
    const inImage = { JARILO_CONTAINER: '1' } as Record<string, string | undefined>;
    const never = async () => { throw new Error('the store must not be asked'); };
    kit.assert((await guardPrivateProjects({ env: {}, home: home('outside'), count: never })).ok === true,
      'outside the image the guard asks nothing');
    kit.assert((await guardPrivateProjects({ env: { ...inImage, JARILO_PRIVATE_PROJECTS: '' }, home: home('env-empty'), count: never })).ok === true,
      'in the image, JARILO_PRIVATE_PROJECTS set to an empty value is a declaration ("none")');
    const declaredHome = home('declared');
    writeFileSync(join(declaredHome, 'config.json'), JSON.stringify({ privateProjects: ['example-private'] }));
    kit.assert((await guardPrivateProjects({ env: inImage, home: declaredHome, count: never })).ok === true, 'and so is privateProjects in config.json');
    const withRecords = await guardPrivateProjects({ env: inImage, home: home('records'), count: async () => 42 });
    kit.assert(!withRecords.ok && /already holds 42 records/.test(withRecords.ok ? '' : withRecords.message)
      && /JARILO_PRIVATE_PROJECTS/.test(withRecords.ok ? '' : withRecords.message) && /config\.json/.test(withRecords.ok ? '' : withRecords.message)
      && !existsSync(join(dir, 'guard-records', 'config.json')),
    'a store that holds records and no declaration: refused, naming both ways out, and nothing written');
    const unknown = await guardPrivateProjects({ env: inImage, home: home('unknown'), count: async () => null });
    kit.assert(!unknown.ok, 'a store that cannot be asked refuses too');
    const emptyHome = home('empty');
    writeFileSync(join(emptyHome, 'config.json'), JSON.stringify({ owner: 'example-owner' }));
    const empty = await guardPrivateProjects({ env: inImage, home: emptyHome, count: async () => 0 });
    const written = JSON.parse(text(join(emptyHome, 'config.json'))) as Record<string, unknown>;
    kit.assert(empty.ok && empty.wrote && Array.isArray(written.privateProjects) && written.privateProjects.length === 0 && written.owner === 'example-owner'
      && (statSync(join(emptyHome, 'config.json')).mode & 0o077) === 0,
    'an empty store: config.json gets an empty list, keeps what else it held, and is private to its owner');
    kit.assert((await guardPrivateProjects({ env: inImage, home: emptyHome, count: never })).ok === true, 'and later starts pass without asking');

    // What the guard wrote on an empty store was an assumption about THAT store.
    const A = 'http://qdrant-a:6333 jarilo_memories';
    const B = 'http://qdrant-b:6333 jarilo_memories';
    const moved = home('moved');
    await guardPrivateProjects({ env: inImage, home: moved, store: A, count: async () => 0 });
    const marker = JSON.parse(text(join(moved, 'config.json'))) as { privateProjectsAssumed?: { store?: string } };
    kit.assert(marker.privateProjectsAssumed?.store === A, 'the file the guard writes says it is an assumption, and for which store');
    kit.assert((await guardPrivateProjects({ env: inImage, home: moved, store: A, count: never })).ok === true, 'at a later start with the same store it counts, and nothing is asked');
    const other = await guardPrivateProjects({ env: inImage, home: moved, store: B, count: async () => 9 });
    kit.assert(!other.ok && /already holds 9 records/.test(other.ok ? '' : other.message),
      'with ANOTHER store configured it does not count: the store is asked, and refuses when it holds records');
    const otherEmpty = await guardPrivateProjects({ env: inImage, home: moved, store: B, count: async () => 0 });
    kit.assert(otherEmpty.ok && otherEmpty.wrote && (JSON.parse(text(join(moved, 'config.json'))) as typeof marker).privateProjectsAssumed?.store === B,
      'and when that store is empty too, the assumption is made again, for it');
    const edited = home('edited');
    writeFileSync(join(edited, 'config.json'), JSON.stringify({ privateProjects: ['example-private'], privateProjectsAssumed: { store: A } }));
    kit.assert((await guardPrivateProjects({ env: inImage, home: edited, store: B, count: never })).ok === true,
      'an operator who edits the list makes it a declaration, whatever store');
    const unmarked = home('unmarked');
    writeFileSync(join(unmarked, 'config.json'), JSON.stringify({ privateProjects: [] }));
    kit.assert((await guardPrivateProjects({ env: inImage, home: unmarked, store: B, count: never })).ok === true,
      'and so does one who removes the marker: an empty list of their own is "none"');
    const label = storeLabel('http://someone:invented-password@qdrant.example:6333/?api-key=invented-key', 'jarilo_memories');
    kit.assert(label === 'http://qdrant.example:6333/ jarilo_memories' && !/someone|invented/.test(label), `the label of a store holds no credentials (${label})`);

    // The real process, on a scratch collection of its own.
    const scratch = `${kit.TEST_COLLECTION}_gwimg`;
    const processIn = async (name: string, extra: Record<string, string>) => {
      const gateway = await startGateway(name, '127.0.0.1', {
        JARILO_CONTAINER: '1', QDRANT_URL: process.env.QDRANT_URL ?? 'http://localhost:6333', QDRANT_COLLECTION: scratch, ...extra,
      });
      const exit = gateway.stderr();
      const up = gateway.up();
      await gateway.stop();
      return { up, exit, home: gateway.home };
    };
    try { await kit.qdrant.deleteCollection(scratch); } catch { /* not there */ }
    try {
      const none = await processIn('guard-proc-empty', {});
      kit.assert(none.up && existsSync(join(none.home, 'config.json')), 'a gateway in the image on an empty store starts and writes config.json');
      await kit.qdrant.createCollection(scratch, { vectors: { size: 4, distance: 'Cosine' } });
      await kit.qdrant.upsert(scratch, { wait: true, points: [{ id: randomUUID(), vector: [1, 0, 0, 0], payload: { content: 'invented' } }] });
      const refused = await processIn('guard-proc-records', {});
      kit.assert(!refused.up && /already holds 1 records/.test(refused.exit) && !existsSync(join(refused.home, 'pipeline.log')),
        `on a store with records and an empty home it does not start, and ran nothing, the sweep included (${refused.exit.trim().slice(0, 120)})`);
      const declared = await processIn('guard-proc-declared', { JARILO_PRIVATE_PROJECTS: '' });
      kit.assert(declared.up, 'with JARILO_PRIVATE_PROJECTS set (empty) it starts');
    } finally {
      try { await kit.qdrant.deleteCollection(scratch); } catch { /* gone */ }
    }
  }

  // ── 6 (amendment). the health check follows the port and the scheme ──
  {
    const HEALTH = join(ROOT, 'dist', 'ops', 'healthcheck.js');
    const check = (env: Record<string, string>) => spawnSync(process.execPath, [HEALTH], { env: { ...process.env, ...kit.childEnv(), ...env }, timeout: 15_000 }).status;
    const plain = await startGateway('health-port', '127.0.0.1');
    try {
      kit.assert(check({ JARILO_GATEWAY_PORT: String(plain.port) }) === 0, 'the health check follows JARILO_GATEWAY_PORT (not 8801)');
      kit.assert(check({ JARILO_GATEWAY_PORT: String(plain.port + 1) }) === 1 && check({ JARILO_GATEWAY_PORT: '1' }) === 1, 'and fails where nothing answers');
    } finally {
      await plain.stop();
    }
    const certDir = join(dir, 'health-tls');
    mkdirSync(certDir, { recursive: true });
    const cert = join(certDir, 'cert.pem');
    const key = join(certDir, 'key.pem');
    const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert,
      '-days', '2', '-subj', '/CN=gateway.example'], { encoding: 'utf8' });
    kit.assert(made.status === 0, 'a certificate for the test was made');
    const secure = await startGateway('health-https', '127.0.0.1', { JARILO_GATEWAY_TLS_CERT: cert, JARILO_GATEWAY_TLS_KEY: key });
    try {
      const tls = { JARILO_GATEWAY_PORT: String(secure.port), JARILO_GATEWAY_TLS_CERT: cert, JARILO_GATEWAY_TLS_KEY: key };
      kit.assert(check(tls) === 0, 'a gateway serving HTTPS itself, with a certificate no client here trusts, is healthy');
      kit.assert(check({ JARILO_GATEWAY_PORT: String(secure.port) }) === 1, 'and is not when the check is not told it is HTTPS');
    } finally {
      await secure.stop();
    }
  }

  // ── 7 (amendment). doctor remedies, said for the container ──
  {
    const root = ROOT.replace(/\/$/, '');
    const said = (remedy: string) => containerRemedy(remedy, root);
    kit.assert(said(`node ${root}/dist/pipeline/extract.js --requeue   (after fixing what the error lines in /data/pipeline.log name)`)
      === 'docker compose exec gateway node dist/pipeline/extract.js --requeue   (after fixing what the error lines in /data/pipeline.log name)',
    'the --requeue remedy runs in the container, through exec, and is not labelled as a host command');
    kit.assert(said(`node ${root}/dist/pipeline/extract.js --sweep   (details: /data/pipeline.log)`).startsWith('docker compose exec gateway node dist/'),
      'so does the --sweep one');
    kit.assert(said('npm run backup') === 'docker compose exec gateway npm run backup', 'npm run backup is an exec, no host label');
    kit.assert(said(`cd ${root} && npm run backup && docker compose up -d qdrant`)
      === 'on the host, in the compose project: docker compose exec gateway npm run backup && docker compose up -d qdrant',
    'a remedy of two commands is said as two compose commands, labelled once');
    kit.assert(said(`cd ${root} && docker compose up -d`) === 'on the host, in the compose project: docker compose up -d', 'a compose command is the host\'s');
    kit.assert(!said(`for a container, re-run ${root}/src/hooks/install-sandbox-capture.sh <container>`).includes(root),
      'a path of the image\'s checkout is not printed');
    // And through the real doctor, with a set-aside entry.
    const home = join(dir, 'remedy-home');
    mkdirSync(join(home, 'queue', 'failed'), { recursive: true });
    writeFileSync(join(home, 'queue', 'failed', 'gwimg-set-aside.json'), '{}');
    const run = spawnSync(process.execPath, [DOCTOR, '--gateway', '--json'], {
      env: { ...process.env, ...kit.childEnv(), JARILO_HOME: home, JARILO_BACKUP: '0', HOME: home, QDRANT_URL: NO_STORE, OLLAMA_URL: NO_STORE, REDIS_URL: NO_REDIS },
      encoding: 'utf8', timeout: 60_000,
    });
    let pipeline: { remedy?: string } | undefined;
    try { pipeline = (JSON.parse(run.stdout) as Array<{ check: string; remedy?: string }>).find((f) => f.check === 'capture pipeline'); } catch { /* asserted below */ }
    kit.assert(/^docker compose exec gateway node dist\/pipeline\/extract\.js --requeue/.test(pipeline?.remedy ?? '') && !(pipeline?.remedy ?? '').includes(ROOT),
      `the doctor's own requeue remedy in gateway mode (${pipeline?.remedy?.slice(0, 90)})`);
  }

  // ── static files ──
  {
    const read = (name: string) => text(join(ROOT, name));
    const docker = read('Dockerfile');
    kit.assert(existsSync(join(ROOT, 'Dockerfile')), 'there is a Dockerfile');
    const from = docker.match(/^(?:ARG NODE_IMAGE=|FROM )(\S+)/gm) ?? [];
    kit.assert(/ARG NODE_IMAGE=node:\d+\S*-\S+/.test(docker) && !/:latest/.test(docker) && /FROM \$\{NODE_IMAGE\} AS build/.test(docker)
      && from.length >= 2, 'multi-stage, from a base image pinned by tag');
    kit.assert(/ARG CLAUDE_CODE_VERSION=2\.1\.346/.test(docker) && /npm install -g "@anthropic-ai\/claude-code@\$\{CLAUDE_CODE_VERSION\}"/.test(docker)
      && /DISABLE_AUTOUPDATER=1/.test(docker), 'the claude CLI at a pinned version, auto-update off');
    kit.assert(/^USER node$/m.test(docker) && /JARILO_HOME=\/data/.test(docker) && /JARILO_CONTAINER=1/.test(docker)
      && /mkdir -p \/data\/backups/.test(docker) && /chown -R node:node \/data/.test(docker),
    'runs as a non-root user; /data and /data/backups exist and belong to it');
    kit.assert(/src\/hooks/.test(docker) && /npm prune --omit=dev/.test(docker), 'the runtime has src/hooks and production dependencies only');
    const secretShapes = /sk-ant-|[A-Fa-f0-9]{32,}|(?:ENV|ARG)\s+\S*(?:TOKEN|KEY|SECRET|PASSWORD)\S*\s*=?\s*\S+/;
    const example = read('gateway.env.example').replace(/sk-ant-oat01-(?![A-Za-z0-9_-])/g, '');
    kit.assert(!secretShapes.test(docker) && !secretShapes.test(example), 'neither the Dockerfile nor the example file holds a secret');
    kit.assert(/^JARILO_GATEWAY_TOKEN=$/m.test(example) && /^CLAUDE_CODE_OAUTH_TOKEN=$/m.test(example)
      && /openssl rand/.test(example) && /claude setup-token/.test(example),
    'the example names both variables, empty, each with the command that makes it');
    const ignored = read('.dockerignore').split('\n');
    kit.assert(['.git', '.claude', 'node_modules', 'dist', '.env*', 'gateway.env'].every((p) => ignored.includes(p)),
      '.dockerignore keeps out .git, .claude, node_modules, dist and the env files');
    kit.assert(read('.gitignore').split('\n').includes('gateway.env'), 'gateway.env is git-ignored');
    kit.assert(/"test:image":/.test(read('package.json')), 'npm run test:image exists');

    kit.assert(/HEALTHCHECK[^\n]*\\\n\s*CMD \["node", "dist\/ops\/healthcheck\.js"\]/.test(docker), 'the image\'s health check is the script that follows port and scheme');
    kit.assert(/does not hold secrets|PRINTS|prints what/i.test(example) && /JARILO_OWNER/.test(example) && /JARILO_PRIVATE_PROJECTS/.test(example),
      'the example file says that `docker compose config` prints the env file, and explains JARILO_OWNER and JARILO_PRIVATE_PROJECTS');
    kit.assert(existsSync(join(ROOT, 'docker-compose.gateway.yml')), 'the gateway has a compose file of its own, like the GPU one');
    const baseText = read('docker-compose.yml');
    kit.assert(!/gateway|profiles|required:\s*false|path:\s*gateway/.test(baseText.replace(/^\s*#.*$/gm, '')),
      'and the default file holds nothing of it: no profile, no long-form env_file for an older Compose to choke on');

    const have = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0;
    if (!have) {
      kit.assert(true, 'skipped: no docker compose CLI here, so the compose files are not rendered');
    } else {
      // Rendered from copies beside a gateway.env of invented values, so the checkout gets no file.
      const side = join(dir, 'compose');
      mkdirSync(side, { recursive: true });
      for (const name of ['docker-compose.yml', 'docker-compose.gateway.yml']) copyFileSync(join(ROOT, name), join(side, name));
      writeFileSync(join(side, 'gateway.env'), 'JARILO_GATEWAY_TOKEN=invented-token-for-the-render-0000\n', { mode: 0o600 });
      type Rendered = { services: Record<string, Record<string, unknown>>; networks?: Record<string, { name?: string }>; volumes: Record<string, unknown> };
      const config = (files: string[], env: Record<string, string> = {}): Rendered | null => {
        const run = spawnSync('docker', ['compose', '-p', 'jarilo-image-test', ...files.flatMap((f) => ['-f', join(side, f)]), 'config', '--format', 'json'], {
          encoding: 'utf8', env: { ...process.env, ...env }, cwd: side,
        });
        try { return JSON.parse(run.stdout) as Rendered; } catch { return null; }
      };
      const base = config(['docker-compose.yml']);
      const both = config(['docker-compose.yml', 'docker-compose.gateway.yml']);
      kit.assert(!!base && !!both, 'both compose files parse, alone and together');
      kit.assert(!!base && Object.keys(base.services).sort().join() === 'ollama,ollama-warmup,qdrant,redis' && !Object.keys(base.volumes).some((v) => v.startsWith('jarilo_')),
        `the default stack is the same four services, with its own volumes (${Object.keys(base?.services ?? {}).join(',')})`);
      kit.assert(!!both && 'gateway' in both.services && !!base && !('gateway' in base.services),
        'the gateway service exists only when the second file is given');
      type Port = { host_ip?: string; published?: string; target?: number };
      const ports = (cfg: Rendered | null) => Object.entries(cfg?.services ?? {}).flatMap(([name, svc]) =>
        ((svc.ports ?? []) as Port[]).map((p) => ({ name, ...p })));
      kit.assert(ports(both).length >= 5 && ports(both).every((p) => p.host_ip === '127.0.0.1'),
        `every published port is on 127.0.0.1 (${ports(both).map((p) => `${p.name}:${p.host_ip}:${p.published}`).join(' ')})`);
      const published = (name: string, target: number) => ports(base).find((p) => p.name === name && p.target === target)?.published;
      kit.assert(published('qdrant', 6333) === '6333' && published('qdrant', 6334) === '6334'
        && published('redis', 6379) === '6379' && published('ollama', 11434) === '11435', 'the defaults are today\'s ports');
      const moved = config(['docker-compose.yml', 'docker-compose.gateway.yml'], {
        JARILO_QDRANT_PUBLISH_PORT: '17001', JARILO_QDRANT_GRPC_PUBLISH_PORT: '17002', JARILO_REDIS_PUBLISH_PORT: '17003',
        JARILO_OLLAMA_PUBLISH_PORT: '17004', JARILO_GATEWAY_PUBLISH_PORT: '17005', JARILO_GATEWAY_PORT: '8899',
      });
      const got = ports(moved).map((p) => `${p.name}:${p.published}->${p.target}`).sort().join(' ');
      kit.assert(got === 'gateway:17005->8899 ollama:17004->11434 qdrant:17001->6333 qdrant:17002->6334 redis:17003->6379',
        `each host port is a variable, and the gateway's inside port follows JARILO_GATEWAY_PORT (${got})`);
      const gw = both?.services.gateway as Record<string, unknown> | undefined;
      const mounts = ((gw?.volumes ?? []) as Array<{ source?: string; target?: string }>).map((v) => `${v.source}:${v.target}`).sort().join(' ');
      const environment = (gw?.environment ?? {}) as Record<string, string>;
      kit.assert(gw?.init === true && mounts === 'jarilo_backups:/data/backups jarilo_home:/data'
        && environment.JARILO_GATEWAY_PLAIN_HTTP === 'behind-proxy' && !!gw?.healthcheck
        && environment.QDRANT_URL === 'http://qdrant:6333' && environment.REDIS_URL === 'redis://redis:6379'
        && environment.OLLAMA_URL === 'http://ollama:11434',
      `the gateway: init, two volumes, store URLs on the services, behind-proxy, a health check (${mounts})`);

      // Two networks: the stores on `default`, the gateway on both.
      const netsOf = (cfg: Rendered | null, name: string) => Object.keys((cfg?.services[name]?.networks ?? {}) as Record<string, unknown>).sort().join(',');
      kit.assert(netsOf(both, 'gateway') === 'clients,default' && ['qdrant', 'redis', 'ollama', 'ollama-warmup'].every((n) => netsOf(both, n) === 'default'),
        `the gateway is on default and clients, and no other service is on clients (${netsOf(both, 'gateway')} | ${['qdrant', 'redis', 'ollama'].map((n) => netsOf(both, n)).join(' ')})`);
      kit.assert(both?.networks?.clients?.name === 'jarilo-image-test_clients', `clients is named from the project (${both?.networks?.clients?.name})`);
      kit.assert(Object.keys(base?.networks ?? {}).every((n) => n === 'default'), 'the default file declares no network of its own');

      // What the rendered file really holds: `docker compose config` copies env_file into it.
      const rendered = JSON.stringify(both);
      kit.assert(rendered.includes('invented-token-for-the-render-0000'),
        'WHAT THIS COVERS: the rendered config contains whatever gateway.env holds (here an invented token), which is why the example file warns that `docker compose config` must not be pasted anywhere');
      // The example file may NAME the prefix a token begins with; a prefix with anything after it is still a value.
      const bareHint = (text: string) => text.replace(/sk-ant-oat01-(?![A-Za-z0-9_-])/g, '');
      const committed = bareHint(['docker-compose.yml', 'docker-compose.gateway.yml', 'Dockerfile', 'gateway.env.example'].map(read).join('\n'));
      kit.assert(!/sk-ant-|invented-token/.test(committed) && !/TOKEN|SECRET|API_KEY|OAUTH/.test(read('docker-compose.gateway.yml').replace(/^\s*#.*$/gm, '').replace(/^\s*JARILO_(QDRANT_API_KEY|REDIS_PASSWORD): \$\{JARILO_\1:-\}$/gm, '')),
        'the committed files hold no secret, and the compose file names no secret variable but the two store passwords it passes on from .env, with no value (the rendered environment holds the rest, through env_file: see above)');
    }
  }
}
