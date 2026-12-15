// ─── Passwords on Qdrant and Redis, against real containers ─────────
// Opt-in: it starts a stack of its own and removes it. The part
// src/tests/parts/store-passwords.test.ts needs no Docker; this is the proof
// from outside — what a container on the host's bridge is answered, and what
// happens to data and to running processes when the passwords are switched on.
//
//   npm run test:secure-stores                 the checks below
//   npm run test:secure-stores -- --pipeline   and the pipeline suite once against the secured stack
//
// The stack is the compose project `jarilo-secure-test` (Qdrant and Redis from
// docker-compose.yml, every port on a free one, a fixture `.env` and a fixture
// $JARILO_HOME). Embeddings come from the machine's Ollama, which has no
// credentials and holds no memory. NOTHING touches the project `jarilo`, the real
// `.env`, or the real ~/.jarilo: every compose command below goes through
// compose(), which always names the project, and `docker ps` is compared before
// and after.
//
// Steps:
//   1  the stack without passwords: a container reaches both stores
//   2  a memory is saved; one long-lived process searches (its clients now exist)
//   3  `stores:secure` writes the fixture .env and stores.json — the stores are still
//      open and the code already sends a password: save and search must work
//   4  `docker compose up -d`: both stores are recreated with passwords
//   5  a container is refused by both; save, search, backup with its restore drill,
//      the doctor and injection work with credentials; what was written before is
//      still there; the process from step 2 fails with the message that says to
//      restart it, never as an empty memory
//   6  everything of the project is removed

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
const PROJECT = 'jarilo-secure-test';
const WITH_PIPELINE = process.argv.includes('--pipeline');

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string): void {
  if (condition) {
    console.log(`  PASS: ${message}`);
    passed += 1;
  } else {
    console.error(`  FAIL: ${message}`);
    failed += 1;
  }
}
function precondition(ok: boolean, message: string): void {
  if (ok) return;
  console.error(`cannot run the secure-stores test: ${message}`);
  process.exit(2);
}

precondition(spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' }).status === 0, 'docker is not available');
precondition(existsSync(join(REPO, 'dist', 'ops', 'stores-secure.js')), 'dist is not built — run `npm run build` first');

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'jarilo-secure-stores-')));
const home = join(scratch, 'home');
mkdirSync(home, { recursive: true, mode: 0o700 });
const envFile = join(scratch, 'stack.env');
writeFileSync(envFile, '', { mode: 0o600 });
const tmp = join(scratch, 'tmp');
mkdirSync(tmp);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}
const QPORT = await freePort();
const RPORT = await freePort();
const override = join(scratch, 'ports.yml');
writeFileSync(override, [
  'services:',
  '  qdrant:',
  '    ports: !override',
  `      - "127.0.0.1:${QPORT}:6333"`,
  '  redis:',
  '    ports: !override',
  `      - "127.0.0.1:${RPORT}:6379"`,
  '',
].join('\n'));

/**
 * The caller's environment minus what would take precedence over the fixture `.env`
 * (compose reads a variable from the environment before the file) and the
 * COMPOSE_FILE a checkout's own `.env` may set (the -f flags name the files).
 */
function composeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, COMPOSE_FILE: '' };
  delete env.JARILO_QDRANT_API_KEY;
  delete env.JARILO_REDIS_PASSWORD;
  return env;
}

/** The ONLY way this script runs compose: always the test project, never the live one. */
function compose(args: string[]): { status: number | null; out: string } {
  const run = spawnSync('docker', [
    'compose', '-p', PROJECT, '--env-file', envFile, '-f', join(REPO, 'docker-compose.yml'), '-f', override, ...args,
  ], { encoding: 'utf8', cwd: REPO, env: composeEnv() });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}

const liveBefore = spawnSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout
  .split('\n').filter((name) => name && !name.startsWith(PROJECT)).sort();

const COLLECTION = `jarilo_securetest_${process.pid}`;
const PREFIX = `jarilo-securetest-${process.pid}`;
const baseEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // The credentials come from the fixture stores.json, which is what is under test.
  for (const key of ['JARILO_QDRANT_API_KEY', 'JARILO_REDIS_PASSWORD', 'JARILO_PIPELINE', 'JARILO_REQUIRE_OWNER_CONTEXT']) delete env[key];
  return {
    ...env,
    QDRANT_URL: `http://127.0.0.1:${QPORT}`,
    REDIS_URL: `redis://127.0.0.1:${RPORT}`,
    QDRANT_COLLECTION: COLLECTION,
    REDIS_PREFIX: PREFIX,
    JARILO_HOME: home,
    JARILO_LOG: join(scratch, 'jarilo.log'),
    JARILO_LOG_SOURCE: 'secure-stores-test',
    JARILO_BACKUP: '0',
    TMPDIR: tmp,
  };
};

function node(args: string[], input?: string, env: NodeJS.ProcessEnv = baseEnv()): { status: number | null; out: string; stdout: string } {
  const run = spawnSync('node', args, { cwd: REPO, env, encoding: 'utf8', input, timeout: 180_000 });
  return { status: run.status, out: `${run.stdout}${run.stderr}`, stdout: run.stdout };
}

// ── small programs that use the product's own code ──
const dist = (path: string): string => JSON.stringify(`file://${join(REPO, 'dist', path)}`);
const common = `
const { storeMemory, ensureCollection, searchByEmbedding } = await import(${dist('memory/store.js')});
const { embed } = await import(${dist('memory/embeddings.js')});
const find = async (text) => {
  const hits = await searchByEmbedding(await embed(text, 'query'), 5, 0);
  return hits.filter((hit) => hit.memory.content.includes('secure-test marker'));
};
`;
const saveJs = join(scratch, 'save.mjs');
writeFileSync(saveJs, `${common}
await ensureCollection();
const saved = await storeMemory({ content: process.argv[2], tier: 'mid', tags: ['project:example-open'], sessionId: 'secure-test' });
console.log('SAVED ' + (saved.id ?? JSON.stringify(saved)));
process.exit(0);
`);
const searchJs = join(scratch, 'search.mjs');
writeFileSync(searchJs, `${common}
try {
  const found = await find(process.argv[2]);
  console.log('FOUND ' + found.length);
  process.exit(0);
} catch (err) {
  console.log('ERROR ' + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
}
`);
// A process that stays alive: it searches once now and again on each line of input.
const oldJs = join(scratch, 'old.mjs');
writeFileSync(oldJs, `${common}
import { createInterface } from 'node:readline';
const ask = async () => {
  try {
    const found = await find(process.argv[2]);
    console.log('FOUND ' + found.length);
  } catch (err) {
    console.log('ERROR ' + (err instanceof Error ? err.message : String(err)));
  }
};
await ask();
console.log('READY');
for await (const line of createInterface({ input: process.stdin })) {
  if (line === 'again') await ask();
  if (line === 'quit') process.exit(0);
}
`);

const FACT = 'The example-open invoices are sent on the first of every month (secure-test marker 7f3a).';
const QUESTION = 'when are the example-open invoices sent every month';

function fromContainer(image: string, args: string[]): string {
  const run = spawnSync('docker', ['run', '--rm', '--add-host', 'host.docker.internal:host-gateway', image, ...args], { encoding: 'utf8', timeout: 120_000 });
  return `${run.stdout}${run.stderr}`.trim();
}
const CURL = 'curlimages/curl:8.11.1';
const REDIS_IMAGE = 'redis:7.4.8-alpine';

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return check();
}
async function storesAnswer(headers: Record<string, string> = {}): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${QPORT}/collections`, { headers, signal: AbortSignal.timeout(3_000) });
    return res.status === 200 || res.status === 401;
  } catch {
    return false;
  }
}

async function waitForQdrant(): Promise<boolean> {
  for (let i = 0; i < 60; i += 1) {
    if (await storesAnswer()) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

let oldProcess: ReturnType<typeof spawn> | null = null;
let oldOutput = '';

try {
  console.log(`\n=== Secure stores: project ${PROJECT}, Qdrant :${QPORT}, Redis :${RPORT} ===`);

  // ── 1. without passwords, a container reaches both ──
  console.log('\n--- 1. the stack without passwords ---');
  const up = compose(['up', '-d', 'qdrant', 'redis']);
  precondition(up.status === 0, `the test stack did not start: ${up.out.slice(-300)}`);
  precondition(await waitForQdrant(), 'Qdrant did not answer');
  assert(fromContainer(CURL, ['-s', '-m', '5', '-o', '/dev/null', '-w', '%{http_code}', `http://host.docker.internal:${QPORT}/collections`]) === '200',
    'a container reaches Qdrant through host.docker.internal with no credentials');
  assert(fromContainer(REDIS_IMAGE, ['redis-cli', '-h', 'host.docker.internal', '-p', String(RPORT), 'ping']) === 'PONG',
    'and Redis (the situation this change closes)');

  // ── 2. a memory, and a process that already holds clients ──
  console.log('\n--- 2. data, and an old process ---');
  const saved = node([saveJs, FACT]);
  assert(saved.status === 0 && /SAVED /.test(saved.out), `a memory is saved (${saved.out.trim().split('\n').pop()})`);
  assert(/FOUND 1/.test(node([searchJs, QUESTION]).out), 'and found');
  oldProcess = spawn('node', [oldJs, QUESTION], { cwd: REPO, env: baseEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  oldProcess.stdout?.on('data', (d) => { oldOutput += d.toString(); });
  oldProcess.stderr?.on('data', (d) => { oldOutput += d.toString(); });
  assert(await until(() => /READY/.test(oldOutput), 60_000) && /FOUND 1/.test(oldOutput), 'a long-lived process searched once: its clients exist, without credentials');

  // ── 3. credentials first, stores still open ──
  console.log('\n--- 3. stores:secure, before the containers are recreated ---');
  const secured = node(['dist/ops/stores-secure.js', '--dotenv', envFile]);
  let stores = existsSync(join(home, 'stores.json')) ? JSON.parse(readFileSync(join(home, 'stores.json'), 'utf8')) as { qdrantApiKey: string; redisPassword: string } : null;
  assert(secured.status === 0 && stores !== null && /docker compose up -d/.test(secured.out), 'stores:secure wrote stores.json and said what to run');
  assert(stores !== null && !secured.out.includes(stores.qdrantApiKey) && !secured.out.includes(stores.redisPassword), 'and printed no value');
  const early = node([saveJs, `${FACT} (second, before the recreate)`]);
  assert(early.status === 0 && /SAVED /.test(early.out), 'the code sends a password and the stores have none: a save still works (Qdrant ignores the key; Redis AUTH is tolerated)');
  assert(/FOUND [12]/.test(node([searchJs, QUESTION]).out), 'and a search');

  // ── 4. recreate with the passwords ──
  console.log('\n--- 4. docker compose up -d ---');
  const recreated = compose(['up', '-d', 'qdrant', 'redis']);
  assert(recreated.status === 0, 'the two stores are recreated');
  assert(await waitForQdrant(), 'Qdrant answers again');
  await new Promise((resolve) => setTimeout(resolve, 1_500));

  // ── 5. refused from outside, working from inside ──
  console.log('\n--- 5. secured ---');
  assert(fromContainer(CURL, ['-s', '-m', '5', '-o', '/dev/null', '-w', '%{http_code}', `http://host.docker.internal:${QPORT}/collections`]) === '401',
    'a container is answered 401 by Qdrant');
  const noauth = fromContainer(REDIS_IMAGE, ['redis-cli', '-h', 'host.docker.internal', '-p', String(RPORT), 'ping']);
  assert(/NOAUTH/.test(noauth), `and NOAUTH by Redis (${noauth.split('\n')[0]})`);
  assert(fromContainer(CURL, ['-s', '-m', '5', '-o', '/dev/null', '-w', '%{http_code}', '-H', 'api-key: not-the-key', `http://host.docker.internal:${QPORT}/collections`]) === '401',
    'a wrong key is refused too');
  const inspect = spawnSync('docker', ['ps', '--no-trunc', '--format', '{{.Names}} {{.Command}}', '--filter', `name=${PROJECT}`], { encoding: 'utf8' }).stdout;
  assert(stores !== null && !inspect.includes(stores.qdrantApiKey) && !inspect.includes(stores.redisPassword), 'neither value is in what `docker ps` shows');
  const processes = spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).stdout;
  assert(stores !== null && !processes.includes(stores.redisPassword) && !processes.includes(stores.qdrantApiKey), 'nor in the host\'s process list');

  const search = node([searchJs, QUESTION]);
  assert(/FOUND [12]/.test(search.out), `a fresh process finds what was written before the passwords (${search.out.trim().split('\n').pop()})`);
  const after = node([saveJs, `${FACT} (third, after)`]);
  assert(after.status === 0 && /SAVED /.test(after.out), 'and saves');

  // A rotation needs a fresh VERIFIED backup; there is none yet in this home.
  const frozen = readFileSync(join(home, 'stores.json'), 'utf8');
  const tooSoon = node(['dist/ops/stores-secure.js', '--dotenv', envFile, '--rotate']);
  assert(tooSoon.status === 1 && /no verified backup/.test(tooSoon.out) && /npm run backup/.test(tooSoon.out) && readFileSync(join(home, 'stores.json'), 'utf8') === frozen,
    '--rotate with no verified backup refuses, against the real stores, and changes nothing');

  const backup = node(['dist/ops/backup.js']);
  assert(backup.status === 0 && /verified by a restore drill/.test(backup.out), `backup with its restore drill works against the secured stores (${backup.out.trim().split('\n').pop()?.slice(0, 100)})`);
  const manifests = existsSync(join(home, 'backups')) ? readdirSync(join(home, 'backups')) : [];
  assert(manifests.length >= 1, 'and left a backup');

  const doctor = node(['dist/ops/doctor.js', '--json'], undefined, { ...baseEnv(), HOME: scratch, CLAUDE_CONFIG_DIR: join(scratch, '.claude') });
  let findings: Array<{ check: string; level: string }> = [];
  try { findings = JSON.parse(doctor.stdout) as typeof findings; } catch { /* asserted below */ }
  const level = (check: string) => findings.find((finding) => finding.check === check)?.level;
  assert(level('store access') === 'ok' && level('vector store') === 'ok' && level('redis') === 'ok',
    `the doctor: both stores refuse without credentials and answer with them (store access ${level('store access')}, vector store ${level('vector store')}, redis ${level('redis')})`);

  const hook = spawnSync('node', ['src/hooks/inject-context.mjs', '--mode', 'local'], {
    cwd: REPO, env: baseEnv(), encoding: 'utf8', timeout: 60_000,
    input: JSON.stringify({ session_id: `securetest-${process.pid}`, prompt: QUESTION, cwd: '/workspace/example-open' }),
  });
  const injected = hook.stdout.includes('secure-test marker') || (existsSync(join(tmp)) && readdirSync(tmp).some((name) => name.endsWith('.context')
    && readFileSync(join(tmp, name), 'utf8').includes('secure-test marker')));
  assert(hook.status === 0 && injected && !/memory unavailable/.test(hook.stdout), 'injection works against the secured stores and carries the memory');

  // The same hook with no credentials at all says what is wrong, in its own category.
  const noCreds = spawnSync('node', ['src/hooks/inject-context.mjs', '--mode', 'local'], {
    cwd: REPO, env: { ...baseEnv(), JARILO_HOME: join(scratch, 'empty-home') }, encoding: 'utf8', timeout: 60_000,
    input: JSON.stringify({ session_id: `securetest-none-${process.pid}`, prompt: QUESTION, cwd: '/workspace/example-open' }),
  });
  assert(/store credentials/.test(noCreds.stdout) && /npm run stores:secure/.test(noCreds.stdout) && !/could not be reached/.test(noCreds.stdout),
    'a hook that holds no credentials is told "store credentials" (with the cures in order), not that the store is unreachable');

  // The process from step 2.
  oldOutput = '';
  oldProcess.stdin?.write('again\n');
  assert(await until(() => /ERROR|FOUND/.test(oldOutput), 60_000), 'the old process answered');
  assert(/ERROR Store credentials refused/.test(oldOutput) && /restart/.test(oldOutput) && !/FOUND/.test(oldOutput),
    `the process that started before fails with the message that says to restart it, and does not find an empty memory (${oldOutput.trim().slice(0, 100)})`);
  oldProcess.stdin?.write('quit\n');

  // A plain restart of Redis: the wrapper finds its old config file and must still come up with the password.
  console.log('\n--- 5b. restart, a Redis-only refusal, rotation ---');
  const restarted = compose(['restart', 'redis']);
  assert(restarted.status === 0, 'Redis is restarted (a plain restart: the old config file is still in the container)');
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  assert(/NOAUTH/.test(fromContainer(REDIS_IMAGE, ['redis-cli', '-h', 'host.docker.internal', '-p', String(RPORT), 'ping'])),
    'after the restart a container is still answered NOAUTH: it did not come back without its password');
  assert(/FOUND [123]/.test(node([searchJs, QUESTION]).out), 'and the code, with the password, still works');

  // Only Redis refusing: a home that holds the Qdrant key and not the Redis password.
  const half = join(scratch, 'half-home');
  mkdirSync(half, { recursive: true, mode: 0o700 });
  writeFileSync(join(half, 'stores.json'), JSON.stringify({ qdrantApiKey: stores?.qdrantApiKey }), { mode: 0o600 });
  const halfEnv = { ...baseEnv(), JARILO_HOME: half };
  const sweep = node(['dist/pipeline/extract.js', '--sweep'], undefined, halfEnv);
  const halfLog = existsSync(join(half, 'pipeline.log')) ? readFileSync(join(half, 'pipeline.log'), 'utf8') : '';
  assert(sweep.status === 1 && /reason=store-credentials/.test(halfLog) && !/reason=store-unavailable/.test(halfLog),
    'the extractor, refused by Redis alone, says store-credentials (the refusal arrives as "Connection is closed")');
  const halfDoctor = node(['dist/ops/doctor.js', '--json'], undefined, { ...halfEnv, HOME: scratch, CLAUDE_CONFIG_DIR: join(scratch, '.claude') });
  let halfFindings: Array<{ check: string; level: string; detail: string; remedy?: string }> = [];
  // stdout only: the client library may print an unhandled-error stack to stderr.
  try { halfFindings = JSON.parse(halfDoctor.stdout) as typeof halfFindings; } catch { /* asserted below */ }
  const redisFinding = halfFindings.find((finding) => finding.check === 'redis');
  assert(redisFinding?.level === 'fail' && /refused/.test(redisFinding.detail) && /docker compose up -d/.test(redisFinding.remedy ?? '')
    && halfFindings.find((finding) => finding.check === 'vector store')?.level === 'ok',
    'and the doctor says Redis refused (not "not reachable"), naming the cures, while the vector store is ok');

  // Rotation, for real: new secrets are written while the containers still run with the old ones.
  const rotated = node(['dist/ops/stores-secure.js', '--dotenv', envFile, '--rotate']);
  const newStores = JSON.parse(readFileSync(join(home, 'stores.json'), 'utf8')) as { qdrantApiKey: string; redisPassword: string };
  assert(rotated.status === 0 && stores !== null && newStores.qdrantApiKey !== stores.qdrantApiKey && newStores.redisPassword !== stores.redisPassword
    && /recreate NOW/.test(rotated.out) && !rotated.out.includes(newStores.qdrantApiKey), '--rotate (stores in step, fresh backup) writes new secrets and prints the order');
  const locked = node([searchJs, QUESTION]);
  assert(/ERROR Store credentials refused/.test(locked.out) && locked.out.indexOf('docker compose up -d') < locked.out.indexOf('restart it'),
    'until the stores are recreated every new process is refused, and the message names docker compose up -d FIRST');
  const recreatedAgain = compose(['up', '-d', 'qdrant', 'redis']);
  assert(recreatedAgain.status === 0 && await waitForQdrant(), 'the stores are recreated with the new secrets');
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert(/FOUND [123]/.test(node([searchJs, QUESTION]).out), 'a fresh process finds the data with the new secrets');
  assert(stores !== null && fromContainer(CURL, ['-s', '-m', '5', '-o', '/dev/null', '-w', '%{http_code}', '-H', `api-key: ${stores.qdrantApiKey}`, `http://host.docker.internal:${QPORT}/collections`]) === '401',
    'and the OLD key no longer opens Qdrant');
  stores = newStores;

  if (WITH_PIPELINE) {
    console.log('\n--- the pipeline suite, once, against the secured stack ---');
    const pipeline = spawnSync('npm', ['run', 'test:pipeline'], {
      cwd: REPO, encoding: 'utf8', timeout: 1_800_000, maxBuffer: 256 * 1024 * 1024,
      env: {
        ...process.env,
        QDRANT_URL: `http://127.0.0.1:${QPORT}`, REDIS_URL: `redis://127.0.0.1:${RPORT}`,
        JARILO_QDRANT_API_KEY: stores?.qdrantApiKey ?? '', JARILO_REDIS_PASSWORD: stores?.redisPassword ?? '',
        JARILO_TEST_SUFFIX: 'secure',
      },
    });
    const results = /=== Results: (\d+) passed, (\d+) failed ===/.exec(`${pipeline.stdout}${pipeline.stderr}`);
    console.log(`  pipeline suite: ${results ? `${results[1]} passed, ${results[2]} failed` : 'no Results line'}`);
    for (const line of `${pipeline.stdout}${pipeline.stderr}`.split('\n').filter((l) => /^\s+FAIL:/.test(l))) console.log(line);
    if (results === null) console.log(`  no Results line (status ${pipeline.status}, signal ${pipeline.signal}, error ${pipeline.error?.message ?? 'none'}); last output:\n${`${pipeline.stdout}${pipeline.stderr}`.split('\n').slice(-15).join('\n')}`);
    assert(results !== null && results[2] === '0', 'the pipeline suite passes against the secured stack');
  }
} finally {
  console.log('\n--- 6. teardown ---');
  try { oldProcess?.kill('SIGKILL'); } catch { /* gone */ }
  const down = compose(['down', '-v', '--remove-orphans']);
  assert(down.status === 0, 'the test project is removed, with its volumes');
  rmSync(scratch, { recursive: true, force: true });
  const liveAfter = spawnSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout
    .split('\n').filter((name) => name && !name.startsWith(PROJECT)).sort();
  assert(JSON.stringify(liveAfter) === JSON.stringify(liveBefore), 'the other containers are the same as before');
  assert(!spawnSync('docker', ['ps', '-a', '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout.split('\n').some((name) => name.startsWith(PROJECT)),
    'nothing of the test project is left');
}

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
