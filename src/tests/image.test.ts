// ─── The gateway container image, end to end ────────────────────────
// Opt-in, for a machine with Docker:  npm run test:image
//
// Builds the image and starts a WHOLE SECOND STACK (docker-compose.yml plus docker-compose.gateway.yml) — its own Qdrant, Redis, Ollama and gateway —
// under the compose project `jarilo-image-test`, every published port on a free one, throwaway
// tokens, and a stand-in model for extraction. Then it drives it the way a client does.
//
// Safety, in this order:
//   - every compose call goes through compose(), which puts `-p jarilo-image-test` first; there is
//     no other way in this file to run one
//   - nothing is removed except by that project name (`down -v`, and the image it built)
//   - the containers of project `jarilo` — the live stack — are listed before and after, with the
//     time each was started, and must be the same
// It pulls only what is not present (docker does that on its own), plus the embedding model,
// which the new stack's own volume does not have yet. The model is deleted with the volume.
//
// Nothing here is real: the facts are about an invented harbour, the tokens are made up, and the
// "real" `claude -p` is given a token that was never valid.

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
const PROJECT = 'jarilo-image-test';
const LIVE_PROJECT = 'jarilo';
const IMAGE = `${PROJECT}-gateway`;

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  PASS: ${message}`);
    passed++;
  } else {
    console.error(`  FAIL: ${message}`);
    failed++;
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(done: () => boolean | Promise<boolean>, ms: number, every = 1_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await done()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(every);
  }
}
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const address = probe.address();
    probe.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no port'))));
  });
});

function precondition(ok: boolean, message: string): void {
  if (ok) return;
  console.error(`cannot run the image test: ${message}`);
  process.exit(2);
}
precondition(spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0, 'docker compose is not available');
precondition(spawnSync('docker', ['info'], { encoding: 'utf8' }).status === 0, 'the docker daemon does not answer');

// ── what is on this machine and must stay as it is ──

/** The live stack's containers: id and the time each was last started. */
function liveStack(): string {
  const ids = spawnSync('docker', ['ps', '-a', '-q', '--filter', `label=com.docker.compose.project=${LIVE_PROJECT}`], { encoding: 'utf8' })
    .stdout.split('\n').filter(Boolean).sort();
  if (!ids.length) return '';
  return spawnSync('docker', ['inspect', '--format', '{{.Id}} {{.Name}} {{.State.Status}} {{.State.StartedAt}}', ...ids], { encoding: 'utf8' })
    .stdout.split('\n').filter(Boolean).sort().join('\n');
}
const liveBefore = liveStack();

// ── the stack ──

const work = mkdtempSync(join(tmpdir(), 'jarilo-image-'));
chmodSync(work, 0o755);
const standIn = join(work, 'stand-in');
mkdirSync(standIn);
chmodSync(standIn, 0o755);
const token = randomBytes(24).toString('hex');
const ports = {
  JARILO_QDRANT_PUBLISH_PORT: String(await freePort()),
  JARILO_QDRANT_GRPC_PUBLISH_PORT: String(await freePort()),
  JARILO_REDIS_PUBLISH_PORT: String(await freePort()),
  JARILO_OLLAMA_PUBLISH_PORT: String(await freePort()),
  JARILO_GATEWAY_PUBLISH_PORT: String(await freePort()),
};
// The second stack runs WITH both passwords (T110): the gateway has to work against stores that
// want them, and a container on this machine must be refused by those stores. Made up here, like the token.
const storeSecrets = { JARILO_QDRANT_API_KEY: randomBytes(24).toString('hex'), JARILO_REDIS_PASSWORD: randomBytes(24).toString('hex') };
const GATEWAY = `http://127.0.0.1:${ports.JARILO_GATEWAY_PUBLISH_PORT}`;

// The stand-in model: a facts answer carrying one fact the test then looks for. The fact is
// whatever sentence the transcript's first user message says after "Harbour note:".
writeFileSync(join(standIn, 'model.sh'), [
  '#!/bin/sh',
  'prompt=$(cat)',
  `case "$prompt" in *'"verdicts"'*) printf '%s\\n' '{"verdicts":[]}'; exit 0 ;; esac`,
  // An entry whose transcript says SLOWMARK keeps its extractor inside the model call for ten minutes.
  `case "$prompt" in *SLOWMARK*) sleep 600 ;; esac`,
  `fact=$(printf '%s' "$prompt" | grep -o 'Harbour note: [^"]*' | head -1 | sed 's/^Harbour note: //; s/\\\\n.*//')`,
  `printf '{"facts":[{"content":"%s","tier":"mid","tags":["project:image-test"],"importance":0.7}],"episode":null}\\n' "$fact"`,
  '',
].join('\n'), { mode: 0o755 });
// The compose files are copied beside a gateway.env of the test's own, so that nothing is written into the
// checkout; the override gives the copy the checkout as its build context and the stand-in as its model.
copyFileSync(join(REPO, 'docker-compose.yml'), join(work, 'docker-compose.yml'));
copyFileSync(join(REPO, 'docker-compose.gateway.yml'), join(work, 'docker-compose.gateway.yml'));
writeFileSync(join(work, 'gateway.env'), `JARILO_GATEWAY_TOKEN=${token}\n`, { mode: 0o600 });
writeFileSync(join(work, 'override.yml'), [
  'services:',
  '  gateway:',
  `    build:`,
  `      context: ${REPO}`,
  '    environment:',
  '      JARILO_EXTRACT_CMD: /stand-in/model.sh',
  '    volumes:',
  `      - ${standIn}:/stand-in:ro`,
  '',
].join('\n'));

/** The only way this file runs compose. */
function compose(args: string[], opts: { input?: string; timeout?: number; env?: Record<string, string> } = {}) {
  const run = spawnSync('docker', [
    'compose', '-p', PROJECT, '-f', join(work, 'docker-compose.yml'), '-f', join(work, 'docker-compose.gateway.yml'),
    '-f', join(work, 'override.yml'), ...args,
  ], {
    encoding: 'utf8', input: opts.input, timeout: opts.timeout ?? 600_000, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...ports, ...storeSecrets, ...opts.env },
  });
  return { status: run.status, out: `${run.stdout ?? ''}`, err: `${run.stderr ?? ''}` };
}
/** A command in the gateway container. */
const inGateway = (cmd: string[], opts: { input?: string; env?: string[]; timeout?: number } = {}) =>
  compose(['exec', '-T', ...(opts.env ?? []).flatMap((e) => ['-e', e]), 'gateway', ...cmd], { input: opts.input, timeout: opts.timeout });
const containerId = () => compose(['ps', '-q', 'gateway']).out.trim();
const health = () => {
  const id = containerId();
  return id ? spawnSync('docker', ['inspect', '--format', '{{.State.Health.Status}}', id], { encoding: 'utf8' }).stdout.trim() : 'none';
};

// ── talking to the gateway the way a client does ──

async function mcp(tokenToUse: string, name: string, args: Record<string, unknown>): Promise<{ status: number; raw: string }> {
  // A pooled connection the server closed while idle fails once with "other side closed": send again.
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${GATEWAY}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${tokenToUse}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        signal: AbortSignal.timeout(120_000),
      });
      return { status: res.status, raw: await res.text() };
    } catch (err) {
      if (attempt >= 3) throw err;
      await sleep(500);
    }
  }
}
const found = async (query: string, needle: string, tokenToUse = token) => {
  try { return (await mcp(tokenToUse, 'memory_search', { query })).raw.includes(needle); } catch { return false; }
};

function turns(fact: string) {
  return [
    { type: 'user', message: { role: 'user', content: `Harbour note: ${fact}` } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted, I will keep that in mind.' }] } },
    { type: 'user', message: { role: 'user', content: 'Good. And where is it written down?' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'In the harbour log.' }] } },
  ].map((line) => JSON.stringify(line)).join('\n') + '\n';
}

const FACT_A = 'The quasar pump at the example harbour is serviced every third Friday.';
const FACT_B = 'The example harbour crane is inspected by the night shift on Sundays.';
const FACT_C = 'The tideway gauge at the example harbour is calibrated each spring.';

let size = 0;
let built = 0;
try {
  // ── build ──
  console.log('\n[image] Build');
  const began = Date.now();
  const build = compose(['build', 'gateway'], { timeout: 1_200_000 });
  built = Math.round((Date.now() - began) / 1000);
  assert(build.status === 0, `the image builds (${built} s)${build.status === 0 ? '' : `: ${build.err.split('\n').slice(-6).join(' | ')}`}`);
  if (build.status !== 0) throw new Error('no image');
  size = Number(spawnSync('docker', ['image', 'inspect', IMAGE, '--format', '{{.Size}}'], { encoding: 'utf8' }).stdout.trim());
  console.log(`  image ${IMAGE}: ${(size / 1_000_000).toFixed(0)} MB`);
  const manifest = spawnSync('docker', ['image', 'inspect', IMAGE, '--format', '{{json .Config.Env}} {{.Config.User}}'], { encoding: 'utf8' }).stdout;
  assert(!/sk-ant|oat01/.test(manifest) && !new RegExp(token).test(manifest) && !/(?:TOKEN|KEY)=[^"]+/.test(manifest.replace(/DISABLE_AUTOUPDATER|JARILO_[A-Z_]+|NODE_[A-Z_]+/g, '')),
    'no secret in the image\'s environment');

  // ── up ──
  console.log('\n[image] Start');
  const up = compose(['up', '-d'], { timeout: 600_000 });
  assert(up.status === 0, `the second stack starts${up.status === 0 ? '' : `: ${up.err.split('\n').slice(-6).join(' | ')}`}`);
  if (up.status !== 0) throw new Error('no stack');
  const modelReady = await until(() => {
    const pulled = compose(['exec', '-T', 'ollama', 'ollama', 'pull', 'nomic-embed-text'], { timeout: 600_000 });
    return pulled.status === 0;
  }, 300_000, 5_000);
  assert(modelReady, 'the embedding model is in the new stack\'s own volume');
  assert(await until(() => health() === 'healthy', 120_000, 2_000), `the gateway container reports healthy (${health()})`);

  const hz = await fetch(`${GATEWAY}/healthz`);
  assert(hz.status === 200 && (await hz.text()) === 'ok\n', 'GET /healthz answers from the host through the published port, no token');
  const ownPorts = spawnSync('docker', ['ps', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--format', '{{.Ports}}'], { encoding: 'utf8' }).stdout;
  assert(!/(^|[ ,])0\.0\.0\.0:|\[::\]:/.test(ownPorts) && /127\.0\.0\.1:/.test(ownPorts), `every published port is on 127.0.0.1 (${ownPorts.trim().replace(/\n/g, ' | ')})`);
  assert(inGateway(['id', '-u']).out.trim() !== '0' && inGateway(['id', '-u']).out.trim() !== '', `the gateway runs as a non-root user (uid ${inGateway(['id', '-u']).out.trim()})`);
  const startLog = compose(['logs', 'gateway']).out + compose(['logs', 'gateway']).err;
  assert(/behind-proxy/.test(startLog) && !/cross the network in clear/.test(startLog), 'on 0.0.0.0 it says one info line, not the TLS warning');
  const anon = await fetch(`${GATEWAY}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert(anon.status === 401, `/mcp without the token is refused (${anon.status})`);

  const firstConfig = inGateway(['sh', '-c', 'cat /data/config.json']).out;
  assert(/"privateProjects":\s*\[\s*\]/.test(firstConfig), 'on an empty store the first start wrote config.json with an empty list of private projects');

  // ── a client container on this machine ──
  console.log('\n[image] Client network');
  const clientProbe = (network: string) => spawnSync('docker', [
    'run', '--rm', '--network', network, '--entrypoint', 'node', IMAGE, '-e', `
      const net = require('net');
      const tryConnect = (host, port) => new Promise((resolve) => {
        const s = net.connect({ host, port, timeout: 3000 });
        s.on('connect', () => { s.destroy(); resolve('reachable'); });
        s.on('timeout', () => { s.destroy(); resolve('timeout'); });
        s.on('error', (e) => resolve(e.code || 'error'));
      });
      (async () => {
        const out = {};
        try { const r = await fetch('http://gateway:8801/healthz'); out.gateway = r.status + ' ' + JSON.stringify(await r.text()); } catch (e) { out.gateway = 'none'; }
        try { const r = await fetch('http://gateway:8801/mcp', { method: 'POST' }); out.mcp = r.status; } catch (e) { out.mcp = 'none'; }
        out.lookup = {};
        for (const name of ['qdrant', 'redis', 'ollama']) out.lookup[name] = await require('dns').promises.lookup(name).then((r) => r.address, (e) => e.code);
        out.qdrant = await tryConnect('qdrant', 6333);
        out.redis = await tryConnect('redis', 6379);
        out.ollama = await tryConnect('ollama', 11434);
        console.log(JSON.stringify(out));
      })();`,
  ], { encoding: 'utf8', timeout: 120_000 });
  const viaClients = clientProbe(`${PROJECT}_clients`);
  let seen: Record<string, unknown> = {};
  try { seen = JSON.parse(viaClients.stdout.trim().split('\n').pop() ?? '{}'); } catch { /* asserted below */ }
  assert(seen.gateway === '200 "ok\\n"' && seen.mcp === 401, `a container on the clients network reaches the gateway at http://gateway:8801 (${viaClients.stdout.trim().slice(0, 200)} ${viaClients.stderr.slice(0, 100)})`);
  assert(['qdrant', 'redis', 'ollama'].every((name) => seen[name] !== 'reachable'),
    `and cannot reach Qdrant, Redis or Ollama: they are not on that network (${seen.qdrant} ${seen.redis} ${seen.ollama}; names resolve to ${JSON.stringify(seen.lookup)})`);
  const networks = spawnSync('docker', ['inspect', '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}', containerId()], { encoding: 'utf8' }).stdout.trim().split(/\s+/).sort();
  const storeNets = ['qdrant', 'redis', 'ollama'].map((svc) => spawnSync('docker', ['inspect', '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}', compose(['ps', '-q', svc]).out.trim()], { encoding: 'utf8' }).stdout.trim());
  assert(networks.join(' ') === `${PROJECT}_clients ${PROJECT}_default` && storeNets.every((n) => n === `${PROJECT}_default`),
    `the gateway is on both networks and the stores on the default one only (${networks.join(',')} | ${storeNets.join(',')})`);

  // ── the stores have passwords: a container on this machine is refused ──
  console.log('\n[image] Store passwords');
  // The same client container as above, asking through host.docker.internal, which is where Docker Desktop
  // lets any container reach the host's loopback and so the published store ports.
  const throughHost = spawnSync('docker', [
    'run', '--rm', '-e', `RIGHT=${storeSecrets.JARILO_QDRANT_API_KEY}`, '--network', `${PROJECT}_clients`, '--add-host', 'host.docker.internal:host-gateway', '--entrypoint', 'node', IMAGE, '-e', `
      const net = require('net');
      const ask = (port, text) => new Promise((resolve) => {
        const s = net.connect({ host: 'host.docker.internal', port, timeout: 4000 });
        s.on('connect', () => s.write(text));
        s.on('data', (d) => { s.destroy(); resolve(String(d).split('\\r\\n')[0]); });
        s.on('timeout', () => { s.destroy(); resolve('timeout'); });
        s.on('error', (e) => resolve(e.code || 'error'));
      });
      (async () => {
        const out = {};
        for (const [label, key] of [['none', null], ['wrong', 'wrong-key-0000000000'], ['right', process.env.RIGHT]]) {
          try { const r = await fetch('http://host.docker.internal:${ports.JARILO_QDRANT_PUBLISH_PORT}/collections', { headers: key ? { 'api-key': key } : {} }); out['qdrant_' + label] = r.status; } catch (e) { out['qdrant_' + label] = 'none'; }
        }
        out.redis = await ask(${ports.JARILO_REDIS_PUBLISH_PORT}, 'PING\\r\\n');
        console.log(JSON.stringify(out));
      })();`,
  ], { encoding: 'utf8', timeout: 120_000 });
  let hostSeen: Record<string, unknown> = {};
  try { hostSeen = JSON.parse(throughHost.stdout.trim().split('\n').pop() ?? '{}'); } catch { /* asserted below */ }
  assert(hostSeen.qdrant_none === 401 && hostSeen.qdrant_wrong === 401 && hostSeen.qdrant_right === 200,
    `a container on the clients network, through host.docker.internal, is answered 401 by Qdrant without the key and with a wrong one — and the right one still opens it, so the port was reachable (${throughHost.stdout.trim().slice(0, 200)} ${throughHost.stderr.slice(0, 120)})`);
  assert(typeof hostSeen.redis === 'string' && /^-NOAUTH/.test(hostSeen.redis as string), `and Redis answers it NOAUTH (${String(hostSeen.redis)})`);
  const gatewayEnv = spawnSync('docker', ['inspect', '--format', '{{json .Config.Env}}', containerId()], { encoding: 'utf8' }).stdout;
  assert(gatewayEnv.includes(storeSecrets.JARILO_QDRANT_API_KEY) && gatewayEnv.includes(storeSecrets.JARILO_REDIS_PASSWORD),
    'the gateway container was given both values by docker-compose.gateway.yml');
  const psText = spawnSync('docker', ['ps', '--no-trunc', '--format', '{{.Names}} {{.Command}}'], { encoding: 'utf8' }).stdout;
  assert(!psText.includes(storeSecrets.JARILO_QDRANT_API_KEY) && !psText.includes(storeSecrets.JARILO_REDIS_PASSWORD), 'neither value is in what `docker ps` shows');

  // ── tools ──
  console.log('\n[image] Memory');
  const saved = await mcp(token, 'memory_save', { content: FACT_B, tier: 'mid', tags: ['project:image-test'], importance: 0.7 });
  assert(saved.status === 200 && /Memory saved/.test(saved.raw), `memory_save works with the token (${saved.status} ${saved.raw.slice(-120).replace(/\s+/g, ' ')})`);
  assert(await until(() => found('when does the night shift inspect the crane', 'night shift'), 120_000, 3_000), 'and memory_search finds it');

  // A session in a container: the capture hook uploads it, the stand-in extracts it, the next injection shows it.
  const fixtureHome = join(work, 'client-home');
  mkdirSync(join(fixtureHome, 'tmp'), { recursive: true });
  writeFileSync(join(fixtureHome, '.claude.json'), JSON.stringify({
    mcpServers: { jarilo: { type: 'http', url: `${GATEWAY}/mcp`, headers: { Authorization: `Bearer ${token}`, 'X-Jarilo-Project': 'image-test' } } },
  }));
  const transcript = join(fixtureHome, 'session-a.jsonl');
  writeFileSync(transcript, turns(FACT_A));
  const clientEnv = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: fixtureHome, TMPDIR: join(fixtureHome, 'tmp'), JARILO_HOME: join(fixtureHome, 'jh'), JARILO_LOG: join(fixtureHome, 'log') };
    for (const name of Object.keys(env)) if (/^JARILO_(PIPELINE|GATEWAY|OWNER|PRIVATE|PATTERN|INJECT)/.test(name)) delete env[name];
    return env;
  };
  const hook = (script: string, args: string[], payload: unknown) => new Promise<{ status: number | null; stdout: string }>((resolve) => {
    const child = spawn(process.execPath, [join(REPO, 'src', 'hooks', script), ...args], { env: clientEnv() });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify(payload));
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout }); });
  });
  const upload = await hook('sandbox-capture.mjs', [], { session_id: 'image-session-a', transcript_path: transcript, cwd: '/home/someone/image-test', hook_event_name: 'SessionEnd' });
  assert(upload.status === 0 && upload.stdout === '', 'the container capture hook uploads the transcript and says nothing');
  assert(await until(() => found('when is the quasar pump serviced', 'quasar'), 180_000, 3_000), 'the upload is extracted by the gateway\'s own extractor and stored');
  const injected = await hook('inject-context.mjs', ['--mode', 'gateway'],
    { session_id: 'image-session-next', prompt: 'when is the quasar pump at the example harbour serviced?', cwd: '/home/someone/image-test', hook_event_name: 'UserPromptSubmit' });
  const contextFile = (() => { try { return readFileSync(`${JSON.parse(injected.stdout).hookSpecificOutput?.additionalContext?.match(/(\/\S*\.context)/)?.[1] ?? '/none'}`, 'utf8'); } catch { return ''; } })();
  assert(injected.status === 0 && (injected.stdout.includes('quasar') || contextFile.includes('quasar')), 'the next session\'s injection shows it');

  // ── restart ──
  console.log('\n[image] Restart');
  // A queue entry nobody has run: it was written, and the gateway went away before anything started it.
  const stamp = new Date(Date.now() - 45 * 60_000).toISOString();
  const place = inGateway(['sh', '-c', 'mkdir -p /data/ingest /data/queue && cat > /data/ingest/image-session-c.jsonl'], { input: turns(FACT_C) });
  const entry = JSON.stringify({ sessionId: 'image-session-c', cwd: '/home/someone/image-test', project: 'image-test', enqueuedAt: stamp, transcriptPath: '/data/ingest/image-session-c.jsonl' });
  const queued = inGateway(['sh', '-c', 'cat > /data/queue/image-session-c.json'], { input: entry });
  assert(place.status === 0 && queued.status === 0, 'an entry is waiting in the queue');
  const restart = compose(['restart', 'gateway']);
  assert(restart.status === 0, 'docker compose restart gateway');
  assert(await until(() => health() === 'healthy', 120_000, 2_000), 'the gateway is healthy again');
  assert(await found('when is the quasar pump serviced', 'quasar') && await found('when does the night shift inspect the crane', 'night shift'),
    'nothing stored before the restart is lost');
  assert(await until(() => found('when is the tideway gauge calibrated', 'tideway'), 180_000, 3_000),
    'the entry that was waiting is swept at start, extracted and stored');

  // ── operator commands ──
  console.log('\n[image] Operator commands');
  const doctor = inGateway(['npm', 'run', 'doctor'], { timeout: 180_000 });
  assert(doctor.status === 0 && !/^FAIL/m.test(doctor.out) && /model login/.test(doctor.out), `doctor has no FAIL (${doctor.out.split('\n').filter((l) => /^(WARN|FAIL)/.test(l)).join(' | ')})`);
  assert(!doctor.out.includes(token), 'and does not print the gateway token');
  const backup = inGateway(['npm', 'run', 'backup'], { timeout: 600_000 });
  const manifestText = inGateway(['sh', '-c', 'cat /data/backups/*/manifest.json']).out;
  assert(backup.status === 0 && /"verifiedAt"/.test(manifestText), `npm run backup ends verified (${backup.out.trim().split('\n').slice(-1)[0]?.slice(0, 120)})`);
  const volume = spawnSync('docker', ['run', '--rm', '--entrypoint', 'ls', '-v', `${PROJECT}_jarilo_backups:/b:ro`, IMAGE, '/b'], { encoding: 'utf8' });
  const stampOfBackup = (backup.out.match(/\/data\/backups\/(\S+)/) ?? [])[1] ?? 'none';
  assert(volume.status === 0 && volume.stdout.split('\n').includes(stampOfBackup), `the backup ${stampOfBackup} is in the second volume (${volume.stdout.trim().replace(/\n/g, ' ')})`);
  const added = inGateway(['npm', 'run', 'user', '--', 'add', 'alice']);
  assert(added.status === 0, `npm run user -- add works (${added.status})`);
  const aliceToken = (added.out.match(/\S*[0-9a-f]{48}/) ?? [])[0];
  assert(!!aliceToken && (await mcp(aliceToken, 'memory_search', { query: 'harbour' })).status === 200 && (await mcp('wrong', 'memory_search', { query: 'x' })).status === 401,
    'the new user\'s token is accepted at once and a wrong one is not');

  // ── the CLI ──
  // ── a claim held when the container goes away ──
  // Measured, not changed: which rule the claim a killed extractor leaves falls under after a plain
  // restart and after a recreate, and whether the next sweep takes the entry over.
  console.log('\n[image] Claims across a restart (measured)');
  const readClaim = (id: string): { pid?: number; at?: string; ns?: string; start?: number; token?: string } | null => {
    try { return JSON.parse(inGateway(['sh', '-c', `cat /data/queue/${id}.claim`]).out); } catch { return null; }
  };
  const nsHere = () => inGateway(['readlink', '/proc/self/ns/pid']).out.trim();
  const measure = async (label: string, id: string, disturb: () => boolean) => {
    const stampThen = new Date(Date.now() - 45 * 60_000).toISOString();
    inGateway(['sh', '-c', `cat > /data/ingest/${id}.jsonl`], { input: turns(`SLOWMARK ${id} is a slow one.`) });
    inGateway(['sh', '-c', `cat > /data/queue/${id}.json`], { input: JSON.stringify({ sessionId: id, cwd: '/home/someone/image-test', project: 'image-test', enqueuedAt: stampThen, transcriptPath: `/data/ingest/${id}.jsonl` }) });
    inGateway(['sh', '-c', 'nohup node dist/pipeline/extract.js --sweep >/dev/null 2>&1 &']);
    await until(() => readClaim(id)?.token !== undefined, 90_000, 1_000);
    const before = readClaim(id);
    const nsBefore = nsHere();
    assert(!!before?.ns && Number.isInteger(before.start) && before.ns === nsBefore, `[${label}] an extractor holds a claim that names its namespace and start time (${before?.ns} pid ${before?.pid})`);
    assert(disturb(), `[${label}] the container is disturbed`);
    assert(await until(() => health() === 'healthy', 120_000, 2_000), `[${label}] the gateway is healthy again`);
    const nsAfter = nsHere();
    const alive = inGateway(['node', '-e', `try{const s=require('fs').readFileSync('/proc/${before?.pid}/stat','utf8');console.log(s.slice(s.lastIndexOf(')')+2).split(' ')[19])}catch{console.log('none')}`]).out.trim();
    const verdict = inGateway(['node', '-e', `import('/app/dist/pipeline/extract.js').then((m)=>console.log(m.claimIsLive('/data/queue/${id}.claim')))`]).out.trim();
    const rule = before?.ns === nsAfter
      ? `same namespace; pid ${before?.pid} ${alive === 'none' ? 'is not running' : alive === String(before?.start) ? 'is running with the recorded start time' : 'runs, started at another time'}`
      : `another namespace (${before?.ns} then ${nsAfter}); the pid is ${alive === 'none' ? 'not running here' : 'a different process here'} and cannot be checked from here`;
    await until(() => readClaim(id)?.token !== before?.token, 60_000, 2_000);
    const after = readClaim(id);
    const taken = !!after && after.token !== before?.token;
    const log = inGateway(['sh', '-c', 'cat /data/pipeline.log']).out.split('\n').filter((l) => l.includes(`session=${id} `));
    let entryNow: { attempts?: number; lastAttemptAt?: string } = {};
    try { entryNow = JSON.parse(inGateway(['sh', '-c', `cat /data/queue/${id}.json`]).out); } catch { /* gone */ }
    console.log(`  MEASURED [${label}] namespace ${before?.ns} -> ${nsAfter}; entry attempts=${entryNow.attempts} lastAttemptAt=${entryNow.lastAttemptAt}`);
    console.log(`  MEASURED [${label}] rule: ${rule}; claimIsLive right after the restart: ${verdict}; claim renewed ${before?.at}; `
      + `taken over by the start sweep within 60 s: ${taken ? 'yes' : 'no'}; log: ${log.map((l) => l.replace(/^\S+ /, '').slice(0, 90)).join(' | ') || 'nothing'}`);
    assert(verdict === 'true' || verdict === 'false', `[${label}] the rule's answer was read`);
    inGateway(['sh', '-c', `rm -f /data/queue/${id}.*`]);
  };
  await measure('docker compose restart', 'image-session-slow-restart', () => compose(['restart', 'gateway']).status === 0);
  await measure('up -d --force-recreate', 'image-session-slow-recreate', () => compose(['up', '-d', '--force-recreate', 'gateway']).status === 0);

  // ── an existing store and an empty /data ──
  console.log('\n[image] An existing store, an empty /data');
  compose(['stop', 'gateway']);
  const remove = compose(['run', '--rm', '--no-deps', '-T', 'gateway', 'sh', '-c', 'rm -f /data/config.json; wc -l < /data/pipeline.log'], { timeout: 120_000 });
  const linesBefore = Number(remove.out.trim().split('\n').pop());
  const refused = compose(['run', '--rm', '--no-deps', '-T', 'gateway'], { timeout: 180_000 });
  const linesAfter = Number(compose(['run', '--rm', '--no-deps', '-T', 'gateway', 'sh', '-c', 'wc -l < /data/pipeline.log'], { timeout: 120_000 }).out.trim().split('\n').pop());
  assert(refused.status === 1 && /already holds \d+ records/.test(refused.err) && /JARILO_PRIVATE_PROJECTS/.test(refused.err) && /config\.json/.test(refused.err),
    `a gateway started on a store that holds records, with no declaration, refuses and names both ways out (${refused.status} ${refused.err.trim().split('\n').pop()?.slice(0, 160)})`);
  // The same start with a store that REFUSES this container's key: not a missing declaration, and not a store that is down.
  const wrongKey = compose(['run', '--rm', '--no-deps', '-T', '-e', 'JARILO_QDRANT_API_KEY=wrong-key-0000000000', 'gateway'], { timeout: 180_000 });
  assert(wrongKey.status === 1 && /REFUSED the credentials/.test(wrongKey.err) && /npm run stores:secure/.test(wrongKey.err)
    && wrongKey.err.includes('-f docker-compose.yml -f docker-compose.gateway.yml') && !/JARILO_PRIVATE_PROJECTS|privateProjects|cannot be asked/.test(wrongKey.err)
    && !wrongKey.err.includes('wrong-key-0000000000') && !wrongKey.err.includes(storeSecrets.JARILO_QDRANT_API_KEY),
    `a gateway whose key the store refuses says so, names the host cure with both compose files, and does not advise the private-projects declaration (${wrongKey.status} ${wrongKey.err.trim().split('\n').pop()?.slice(0, 160)})`);
  assert(Number.isInteger(linesBefore) && linesAfter === linesBefore, `and ran nothing first: no sweep line was added to pipeline.log (${linesBefore} -> ${linesAfter})`);
  const declared = compose(['run', '--rm', '--no-deps', '-T', '-e', 'JARILO_PRIVATE_PROJECTS=', 'gateway', 'node', '-e',
    `import('/app/dist/mcp/gateway-listen.js').then(async (m) => { const r = await m.guardPrivateProjects({ env: process.env, home: '/data', count: async () => 5 }); console.log(JSON.stringify(r)); })`], { timeout: 120_000 });
  assert(/"ok":true/.test(declared.out), 'an empty JARILO_PRIVATE_PROJECTS counts as a declaration: "none"');
  compose(['run', '--rm', '--no-deps', '-T', 'gateway', 'sh', '-c', `echo '{"privateProjects":[]}' > /data/config.json`], { timeout: 120_000 });
  assert(compose(['up', '-d', 'gateway']).status === 0 && await until(() => health() === 'healthy', 120_000, 2_000), 'with config.json restored it starts and is healthy');

  console.log('\n[image] The model CLI');
  const version = inGateway(['claude', '--version']);
  assert(version.status === 0 && /2\.1\.346/.test(version.out), `claude --version runs in the image (${version.out.trim()})`);
  const lead = inGateway(['sh', '-c', 'cat > /data/ingest/image-session-d.jsonl'], { input: turns('The harbour bell is rung at noon.') });
  const dentry = inGateway(['sh', '-c', 'cat > /data/queue/image-session-d.json'], { input: JSON.stringify({ sessionId: 'image-session-d', cwd: '/home/someone/image-test', project: 'image-test', enqueuedAt: stamp, transcriptPath: '/data/ingest/image-session-d.jsonl' }) });
  const realRun = inGateway(['node', 'dist/pipeline/extract.js', '--session', 'image-session-d'],
    { env: ['JARILO_EXTRACT_CMD=', 'CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-never-valid-0000', 'ANTHROPIC_API_KEY='], timeout: 300_000 });
  const pipelineLog = inGateway(['sh', '-c', 'cat /data/pipeline.log']).out;
  const line = pipelineLog.split('\n').find((l) => l.includes('session=image-session-d ') && l.includes('model-unavailable')) ?? '';
  assert(lead.status === 0 && dentry.status === 0 && /error=model-unavailable login rejected/.test(line),
    `a real claude -p with a made-up token is logged as a rejected login (${line.slice(line.indexOf('error='), line.indexOf('error=') + 140) || realRun.err.slice(0, 200)})`);
  console.log(`  cause as logged: ${line.slice(line.indexOf('error=') + 6, line.indexOf('error=') + 330)}`);
  assert(!pipelineLog.includes('never-valid-0000'), 'and the token itself is not in the log');
} catch (err) {
  if (!(err instanceof Error && /^no (image|stack)$/.test(err.message))) {
    console.error(`  FAIL: the test stopped: ${err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause ?? '')}` : String(err)}`);
    failed++;
    const tail = compose(['logs', '--tail', '25', 'gateway']);
    console.error(`  gateway log tail:\n${(tail.out + tail.err).split('\n').map((l) => `    ${l.slice(0, 220)}`).join('\n')}`);
  }
} finally {
  // Only this project, by name.
  console.log('\n[image] Cleanup');
  compose(['down', '-v', '--remove-orphans', '--rmi', 'local'], { timeout: 300_000 });
  rmSync(work, { recursive: true, force: true });
  const left = spawnSync('sh', ['-c', [
    `docker ps -a -q --filter label=com.docker.compose.project=${PROJECT}`,
    `docker network ls -q --filter label=com.docker.compose.project=${PROJECT}`,
    `docker volume ls -q --filter label=com.docker.compose.project=${PROJECT}`,
  ].join('; ')], { encoding: 'utf8' }).stdout.trim();
  const imageLeft = spawnSync('docker', ['image', 'inspect', IMAGE], { encoding: 'utf8' }).status === 0;
  assert(left === '' && !imageLeft, `no container, network, volume or image of ${PROJECT} is left${left ? ` (${left.replace(/\n/g, ' ')})` : ''}`);
  const liveAfter = liveStack();
  assert(liveAfter === liveBefore, `the containers of project ${LIVE_PROJECT} are the same, and were not restarted (${liveBefore.split('\n').length} before, ${liveAfter.split('\n').length} after)`);
}

console.log(`\n=== Image: ${size ? `${(size / 1_000_000).toFixed(0)} MB, build ${built} s; ` : ''}${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
