// ─── Capture Pipeline + Write Semantics Tests ───────────────────────
// Covers the v0.3 machinery that is easy to break silently:
//   - transcript slicing (what survives a Claude Code JSONL, what must not)
//   - arbitration application (ADD/UPDATE/DELETE/NOOP, and hallucinated targets)
//   - goal in-place update (no duplicate goals, createdAt preserved)
//   - the 571a01b inject regression (direct hits must not exclude themselves)
//   - touch discipline (display must not feed promotion)
//
// Run: npx tsx src/tests/pipeline.test.ts
//
// Hits real Qdrant/Redis/Ollama but writes only to its own collection and Redis
// namespace. The two LLM calls are injected, never spawned — these tests assert
// how verdicts are APPLIED, which is the part that can corrupt memory. Whether a
// model produces good verdicts is a prompt question, not a unit-test question.

import { sessionDirectory } from '../session-files.js';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync, existsSync, utimesSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { QdrantClient } from '@qdrant/js-client-rest';
import { EMBEDDING_DIM } from '../types/memory.js';
// First: sets the stores' passwords in the environment, when the stores have any (see the module).
import { suiteStoreEnv } from './suite-credentials.js';

// Two runs on one machine destroy each other's data unless each names its own
// collection and prefix. Without JARILO_TEST_SUFFIX the names are the usual ones.
const SUFFIX = (process.env.JARILO_TEST_SUFFIX ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24);
const TEST_COLLECTION = SUFFIX ? `jarilo_pipeline_test_${SUFFIX}` : 'jarilo_pipeline_test';
const TEST_REDIS_PREFIX = SUFFIX ? `jarilo-pipetest-${SUFFIX}` : 'jarilo-pipetest';
console.log(`[isolation] collection=${TEST_COLLECTION} redis=${TEST_REDIS_PREFIX}`);
const QDRANT_URL = process.env.QDRANT_URL ?? 'http://localhost:6333';

// Point the modules at test storage BEFORE importing them: store.ts and
// extract.ts read the collection name, Redis prefix and JARILO_HOME at module
// load. JARILO_HOME matters because processSession() writes a state file per
// session — without this, running the tests would litter the real ~/.jarilo.
const fixtureDir = mkdtempSync(join(tmpdir(), 'jarilo-pipeline-'));
mkdirSync(join(fixtureDir, 'home'), { recursive: true });

process.env.QDRANT_COLLECTION = TEST_COLLECTION;
process.env.REDIS_PREFIX = TEST_REDIS_PREFIX;
process.env.JARILO_HOME = join(fixtureDir, 'home');
// The suite's own jarilo.log, so "real ~/.jarilo untouched" covers it too — and
// so the privacy assertions below read a file only this run writes to. Hook
// children inherit it.
process.env.JARILO_LOG = join(fixtureDir, 'jarilo.log');
const FIXTURE_HOME = join(fixtureDir, 'home');
const FIXTURE_LOG = join(fixtureDir, 'jarilo.log');
// Where a spawned hook keeps its markers, unless its test gives it another.
const HOOK_TMP = join(fixtureDir, 'tmp');
mkdirSync(HOOK_TMP, { recursive: true });
// A tag no other run has, on every line this run logs, here and in its children:
// a line in the real logs is then ours whatever process wrote it. Set before
// anything that reads it is imported.
const LOG_TAG = `${process.env.JARILO_LOG_SOURCE || 'test'}-${SUFFIX ? `${SUFFIX}-` : ''}${randomUUID().slice(0, 8)}`;
process.env.JARILO_LOG_SOURCE = LOG_TAG;
// Automatic backups off for the whole run: the pipeline would otherwise snapshot
// the test collection at its first sweep. testBackup() calls the module directly.
process.env.JARILO_BACKUP = '0';
// The suite spawns the real hooks and expects them to run. A developer — or an
// executor session — whose own environment carries the pipeline marker would make
// every one of them exit at its first line.
delete process.env.JARILO_PIPELINE;

// The suite's own client, for looking at what the code under test stored. Wrapped
// like the product's: a connection the store dropped while idle fails the next
// request sent on it, and one unhandled failure ends the whole run with no result.
const { withSocketRetry } = await import('../memory/db.js');
const { qdrantClientOptions } = await import('../store-credentials.js');
const qdrant = withSocketRetry(new QdrantClient(qdrantClientOptions(QDRANT_URL)));

const { getActiveMemoryCount } = await import('../memory/store.js');
const { embed } = await import('../memory/embeddings.js');
const { searchByEmbedding, ensureCollection } = await import('../memory/store.js');
const { EMBED_VERSION } = await import('../memory/embeddings.js');
const { getEmbedVersion, setEmbedVersion } = await import('../cache/redis.js');
const { closeRedis, getRedis } = await import('../cache/redis.js');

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

// What every child is started with, said at the spawn and not left to
// inheritance: a child given an environment object of its own would otherwise
// fall back to the real ~/.jarilo.
function childEnv() {
  return { JARILO_LOG: FIXTURE_LOG, JARILO_HOME: FIXTURE_HOME, JARILO_LOG_SOURCE: LOG_TAG, ...suiteStoreEnv() };
}

/** A hook's: a temporary directory inside the fixture too. A test with its own says so after this. */
function hookEnv() {
  return { ...childEnv(), TMPDIR: HOOK_TMP };
}

/** No TLS files from whoever runs the suite. A test that serves HTTPS sets them after this. */
const NO_GATEWAY_TLS = { JARILO_GATEWAY_TLS_CERT: undefined, JARILO_GATEWAY_TLS_KEY: undefined };

function gatewayEnv() {
  // No sweep of the gateway's own: a test that wants one says so after this.
  return { ...childEnv(), ...NO_GATEWAY_TLS, JARILO_GATEWAY_SWEEP_MS: '0' };
}

async function setup() {
  console.log('\n--- Setup ---');
  try {
    await retryOnSocketError('deleteCollection', () => qdrant.deleteCollection(TEST_COLLECTION));
  } catch { /* not there yet */ }

  await qdrant.createCollection(TEST_COLLECTION, {
    vectors: { size: EMBEDDING_DIM, distance: 'Cosine' },
  });
  for (const [field, schema] of [
    ['importance', 'float'], ['confidence', 'float'],
    ['kind', 'keyword'], ['tier', 'keyword'], ['tags', 'keyword'],
    ['sessionId', 'keyword'],
  ] as const) {
    await qdrant.createPayloadIndex(TEST_COLLECTION, { field_name: field, field_schema: schema });
  }

  console.log(`  test collection ready; fixtures in ${fixtureDir}`);
}

/**
 * The suite must not touch the real ~/.jarilo. Fable's v0.3.5 merge review ran a
 * line-count sentinel on the real pipeline.log and got delta 0; this keeps a
 * variant of it standing.
 *
 * Not a raw line count, deliberately: a live session's own hooks append to that
 * file while the suite runs — the inject hook audits every attempt since
 * v0.3.5 — so a count would be flaky for reasons that are not pollution. What
 * cannot legitimately appear there is anything naming the fixture directory or
 * the test collection, so that is what is asserted.
 */
function assertRealHomeUntouched() {
  const realLog = join(homedir(), '.jarilo', 'pipeline.log');
  let lines: string[];
  try {
    lines = readFileSync(realLog, 'utf8').split('\n');
  } catch {
    console.log('  PASS: the real pipeline.log does not exist, so nothing leaked into it');
    passed++;
    return;
  }

  const leaked = lines.filter((l) => l.includes(fixtureDir) || l.includes(TEST_COLLECTION) || l.includes(LOG_TAG));
  assert(leaked.length === 0,
    `nothing from this suite reached the real ~/.jarilo/pipeline.log (${leaked.length} leaked line(s)`
    + `${leaked.length ? `: ${JSON.stringify(leaked[0].slice(0, 160))}` : ''})`);

  // jarilo.log too: every line this run writes, from any of its processes, carries its tag.
  let jariloLines: string[] = [];
  try { jariloLines = readFileSync(join(homedir(), '.jarilo', 'jarilo.log'), 'utf8').split('\n'); } catch { /* none */ }
  // By the run's tag, not by collection name: runs from before this sentinel
  // existed logged there legitimately, and their lines are history, not leaks.
  const ours = jariloLines.filter((l) => l.includes(`[${LOG_TAG}`));
  assert(ours.length === 0, `nothing from this suite reached the real ~/.jarilo/jarilo.log (${ours.length} line(s))`);
}

async function teardown() {
  console.log('\n--- Teardown ---');
  await retryOnSocketError('deleteCollection', () => qdrant.deleteCollection(TEST_COLLECTION));

  // Clear this run's Redis namespace so repeated runs stay clean.
  const redis = getRedis();
  const keys = await redis.keys(`${TEST_REDIS_PREFIX}:*`);
  if (keys.length) await redis.del(...keys);
  await closeRedis();

  rmSync(fixtureDir, { recursive: true, force: true });
  console.log(`  cleaned up (${keys.length} redis keys)`);
}

/**
 * Retry a Qdrant call through a dropped keep-alive connection.
 *
 * Deleting a populated collection takes Qdrant several seconds (measured: 7.2s
 * for ~30 points). The pooled HTTP connection goes idle for that whole time, the
 * server closes it, and the next request undici sends on it fails with
 * UND_ERR_SOCKET "other side closed". Nothing is wrong on either side — the
 * client just reused a socket a moment too late.
 *
 * Only socket-level failures are retried; a real Qdrant error still surfaces.
 * Every call site here is idempotent (existence check, delete, ensureCollection).
 */
async function retryOnSocketError<T>(label: string, fn: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const message = err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause ?? '')}` : String(err);
      const isSocket = /fetch failed|UND_ERR_SOCKET|other side closed|ECONNRESET|socket hang up/i.test(message);
      if (!isSocket || i >= attempts) throw err;
      console.log(`    (retrying ${label} after a dropped connection, attempt ${i + 1}/${attempts})`);
      await new Promise((r) => setTimeout(r, 250 * i));
    }
  }
}

// ── Test 1: transcript slicing ─────────────────────────────────────

function writeFixture(name: string, entries: unknown[]): string {
  const path = join(fixtureDir, name);
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return path;
}

// ── Test 7: project name from path (worktree handling) ─────────────

/**
 * Cases both implementations must agree on. The pairs are (cwd, expected project).
 */
const PROJECT_PATH_CASES: Array<[string, string]> = [
  ['/home/ubuntu/jarilo', 'jarilo'],
  ['/home/ubuntu/jarilo/.claude/worktrees/spec-v0.3', 'jarilo'],
  ['/home/ubuntu/jarilo/.claude/worktrees/v0.3.1-followups', 'jarilo'],
  ['/home/ubuntu/team-planner/.claude/worktrees/feature/nested-name', 'team-planner'],
  ['/home/ubuntu/webapp/src/deep/subdir', 'subdir'],
  ['/home/ubuntu/.claude/worktrees/loose', 'ubuntu'],
];

// ── Test 11: embed_version on a freshly created collection ─────────

/**
 * Runs LAST: it deletes and recreates the test collection, so anything after it
 * would be looking at an empty one.
 */
async function testEmbedVersionOnCreate() {
  console.log('\n[11] embed_version recorded at collection creation');

  const redis = getRedis();

  // Deleting and immediately recreating the same collection name races inside
  // Qdrant — it closes the connection mid-request. Wait for the name to actually
  // disappear before asking for it back.
  const dropCollection = async () => {
    await retryOnSocketError('deleteCollection', () => qdrant.deleteCollection(TEST_COLLECTION));
    for (let i = 0; i < 20; i++) {
      const listed = await retryOnSocketError('getCollections', () => qdrant.getCollections());
      if (!listed.collections.some((c) => c.name === TEST_COLLECTION)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 200));
  };

  // Start from genuinely absent: no collection, no marker.
  await dropCollection();
  await redis.del(`${TEST_REDIS_PREFIX}:embed_version`);
  assert(await getEmbedVersion() === null, 'marker starts unset');

  await retryOnSocketError('ensureCollection', () => ensureCollection());

  const recorded = await getEmbedVersion();
  assert(recorded === EMBED_VERSION,
    `creation records embed_version=${EMBED_VERSION} (got ${recorded})`);

  // Second call takes the existing-collection branch and must leave it alone
  // rather than re-stamping or warning.
  await setEmbedVersion(EMBED_VERSION);
  await retryOnSocketError('ensureCollection', () => ensureCollection());
  assert(await getEmbedVersion() === EMBED_VERSION, 'a matching marker survives the existing-collection path');

  // Redis being unavailable must not stop a collection being created. Simulated
  // by pointing the marker write at a key type that cannot take a string.
  await redis.del(`${TEST_REDIS_PREFIX}:embed_version`);
  await redis.lpush(`${TEST_REDIS_PREFIX}:embed_version`, 'wrong-type');
  await dropCollection();
  let threw = false;
  try {
    await retryOnSocketError('ensureCollection', () => ensureCollection());
  } catch {
    threw = true;
  }
  assert(!threw, 'a failing marker write does not fail collection creation');
  const exists = (await retryOnSocketError('getCollections', () => qdrant.getCollections()))
    .collections.some((c) => c.name === TEST_COLLECTION);
  assert(exists, 'the collection was still created');
  await redis.del(`${TEST_REDIS_PREFIX}:embed_version`);
}

// ── Runner ─────────────────────────────────────────────────────────

// ── Test 15: the inject hook — parity, markers, truncation, fail-open ─

/**
 * The hook is driven as a child process, like the extractor timeout test: mode
 * comes from argv, the payload from stdin, and the properties that matter are
 * what reaches stdout (the injection channel) and what the marker file does.
 * None of that is observable from inside this process.
 *
 * Isolation: TMPDIR redirects os.tmpdir(), so the markers these tests create
 * cannot collide with a real session's and are thrown away with the fixture.
 */
const INJECT_HOOK = new URL('../hooks/inject-context.mjs', import.meta.url).pathname;
const CAPTURE_HOOK_SH = new URL('../hooks/capture-session.sh', import.meta.url).pathname;
const SANDBOX_HOOK = new URL('../hooks/sandbox-capture.mjs', import.meta.url).pathname;
const INSTALLER = new URL('../hooks/install-sandbox-capture.sh', import.meta.url).pathname;
const HOST_INSTALLER = new URL('../hooks/install-host.sh', import.meta.url).pathname;
const MERGE_SCRIPT = new URL('../hooks/install-merge.cjs', import.meta.url).pathname;
const DIRECTIVE = new URL('../hooks/jarilo-directive.md', import.meta.url).pathname;

/** What the hook prefixes to every injection. Asserted, not assumed. */
const FRAMING_PREFIX = '[Jarilo memory';

/**
 * The SUCCESS framing specifically. `FRAMING_PREFIX` also matches
 * `[Jarilo memory unavailable — …`, so asserting only the prefix is satisfied by
 * a total failure — which is the wrong reason for a success test to pass.
 */
const FRAMING_OK_PREFIX = '[Jarilo memory — compact view auto-injected';

/** Every category the hook may put in front of the model, exactly. */
const ALLOWED_CATEGORIES = [
  'timeout', 'store error', 'build error', 'gateway unreachable', 'registration',
  // Local mode only, and asserted so below: the stage in flight when the budget ran out.
  'timeout (import)', 'timeout (store)', 'timeout (embed)', 'timeout (gather)',
  // A store answered and refused the credentials (T110).
  'store credentials',
];

export interface HookRun {
  stdout: string;
  stderr: string;
  status: number | null;
  /** Set when writing the payload to the hook's stdin failed, e.g. EPIPE. */
  stdinError?: string;
}

/**
 * Asynchronous on purpose. The stub gateway below listens inside this process,
 * and spawnSync would block the event loop that has to answer the hook's
 * request — the hook would see a connection that is accepted and then silent,
 * and every gateway assertion would pass for the wrong reason.
 */
function runInjectHook(
  mode: string,
  payload: unknown,
  env: Record<string, string> = {},
  killAfterMs?: number,
): Promise<HookRun> {
  return new Promise((resolve) => {
    const child = spawn('node', [INJECT_HOOK, '--mode', mode], {
      // Pinned so a developer's own settings cannot leak into assertions: no operator
      // name, and one fixed checkout path — which is also what keeps the local and
      // gateway markers byte-identical here (local would otherwise derive its own).
      env: { ...process.env, ...hookEnv(), JARILO_OPERATOR_NAME: '', JARILO_REPO: '~/jarilo', ...env },
    });

    let stdout = '';
    let stderr = '';
    let stdinError: string | undefined;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });

    const timer = setTimeout(() => child.kill('SIGKILL'), killAfterMs ?? 60_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, status, stdinError });
    });

    // Recorded rather than swallowed: a hook that exits without draining stdin
    // hands the parent EPIPE, and the parent here is standing in for Claude Code.
    child.stdin.on('error', (err: NodeJS.ErrnoException) => { stdinError = err.code ?? err.message; });
    child.stdin.end(JSON.stringify(payload));
  });
}

/**
 * A stand-in for `dist`, so local mode can be driven without a built repo and
 * without touching the live store. `behavior` picks what buildContextWindow
 * does; every variant records its arguments first, which is how the truncation
 * and marker-ordering assertions see the outgoing query.
 */
function makeStubDist(
  name: string,
  behavior: 'ok' | 'hang' | 'throw' | 'empty' | 'huge'
    | 'hang-import' | 'hang-store' | 'hang-embed' | 'hang-after-embed' | 'slow-embed' | 'embed-refused'
    | 'embed-http-error' | 'store-refused',
  opts: {
    /** The patterns snapshot the bundle carries (v0.4). Default '[]'; null omits it, as a stale dist would. */
    patterns?: string | null;
    /** Source of the entry's `embedText` body, for tier 2. Omitted: no such export. */
    embedBody?: string;
  } = {},
): { dist: string; log: string } {
  const dist = join(fixtureDir, name);
  const log = join(fixtureDir, `${name}.log`);
  mkdirSync(join(dist, 'hooks'), { recursive: true });

  // The stub files are loaded by URL from a tmp dir with no package.json above
  // it, so without this node would treat them as CommonJS and reject `export`.
  writeFileSync(join(dist, 'package.json'), '{"type":"module"}\n');
  // What loading the built code costs, and what making the store ready does.
  const load = ({
    // A top-level await that never settles: the import itself is what hangs.
    'hang-import': 'await new Promise(() => {});',
  } as Record<string, string>)[behavior];
  const prepare = ({
    'hang-store': 'export function prepareStore() { return new Promise(() => {}); }',
  } as Record<string, string>)[behavior] ?? 'export async function prepareStore() {}';

  const patternsField = opts.patterns === null ? '' : `, patterns: ${JSON.stringify(opts.patterns ?? '[]')}`;
  const bundle = (full: string, compact: string) => `return { full: ${full}, compact: ${compact}${patternsField} };`;
  const COMPACT = '"STUB COMPACT\\n\\n(compact view — full context: <full-context-path>)"';
  // What the real embed() does, down to the seam the hook times: a global fetch
  // to Ollama's /api/embed, from inside the bundle build. The fake is installed
  // at import, so the hook's watcher wraps it exactly as it wraps the real one.
  const EMBED_CALL = 'await fetch("http://stub.invalid/api/embed", { method: "POST" });';
  const OK = bundle('"STUB CONTEXT"', COMPACT);
  const fakeFetch = ({
    'hang-embed': 'new Promise(() => {})',
    'slow-embed': 'new Promise((done) => setTimeout(() => done(new Response("{}")), 400))',
    'embed-http-error': 'Promise.resolve(new Response("model not found", { status: 404 }))',
    'embed-refused': 'Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:11435"))',
  } as Record<string, string>)[behavior] ?? 'Promise.resolve(new Response("{}"))';
  const body = {
    ok: `${EMBED_CALL} ${OK}`,
    hang: 'return new Promise(() => {});',
    'hang-import': OK,
    'hang-store': OK,
    'hang-embed': `${EMBED_CALL} ${OK}`,
    'hang-after-embed': `${EMBED_CALL} return new Promise(() => {});`,
    'slow-embed': `${EMBED_CALL} ${OK}`,
    'embed-refused': `${EMBED_CALL} ${OK}`,
    // fetch resolves on an HTTP error; it is embed() that throws, afterwards.
    'embed-http-error': `const res = await fetch("http://stub.invalid/api/embed", { method: "POST" });
      if (!res.ok) throw new Error("Ollama embed failed (404)"); ${OK}`,
    throw: 'throw new Error("qdrant is down");',
    // What src/store-credentials.ts throws when a store answers 401 / NOAUTH.
    'store-refused': 'const refused = new Error("Store credentials refused: stub"); refused.name = "StoreAuthError"; throw refused;',
    empty: bundle('"   \\n "', COMPACT),
    // Past the pipe buffer by a wide margin: measured intact to ~200 KB and
    // truncated at 256 KB before the flush was awaited. The COMPACT head is what
    // gets injected, so the oversize string goes in the compact half here.
    huge: `return { full: "F", compact: "H".repeat(${400 * 1024}) };`,
  }[behavior];

  // The one file the hook imports: a stand-in for src/hooks/inject-local.ts.
  writeFileSync(join(dist, 'hooks', 'inject-local.js'), [
    'import { appendFileSync } from "node:fs";',
    ...(load ? [load] : []),
    `globalThis.fetch = () => ${fakeFetch};`,
    'export function projectForDirectory(cwd) { return cwd.split("/").filter(Boolean).pop() ?? ""; }',
    'export async function loadContextModules() {}',
    prepare,
    'export async function contextBundle(query, topK, project, opts) {',
    `  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ query, topK, project, opts }) + "\\n");`,
    `  ${body}`,
    '}',
    // Tier 2's embedder. Every call is recorded, which is how "tier 2 never
    // ran" is asserted rather than inferred.
    ...(opts.embedBody === undefined ? [] : [
      'export async function embedText(text, mode) {',
      `  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ embed: text, mode }) + "\\n");`,
      `  ${opts.embedBody}`,
      '}',
    ]),
    '',
  ].join('\n'));

  return { dist, log };
}

/**
 * A stand-in for the gateway. `behavior` picks the answer; every request is
 * recorded, which is how the gateway half of the truncation assertion works.
 */
async function startStubGateway(behavior:
  | 'ok' | 'unauthorized' | 'malformed' | 'rpc-error' | 'hang'
  | 'tool-error' | 'no-text' | 'blank-text' | 'notification-after-result' | 'legacy-single'
  | 'two-part' | 'tool-error-credentials',
  opts: {
    /** Third part of an 'ok' bundle (v0.4). Default '[]'. */
    patterns?: string;
    /** Answer with the REAL memory_load result for each request, in process. */
    forward?: (args: Record<string, unknown>) => Promise<Array<{ type: string; text: string }>>;
  } = {},
): Promise<{
  url: string;
  requests: Array<Record<string, unknown>>;
  headers: Array<Record<string, string | string[] | undefined>>;
  close: () => Promise<void>;
}> {
  const { createServer } = await import('node:http');
  const requests: Array<Record<string, unknown>> = [];
  const headers: Array<Record<string, string | string[] | undefined>> = [];

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      headers.push({ ...req.headers });
      try { requests.push(JSON.parse(body) as Record<string, unknown>); } catch { /* recorded as absent */ }

      if (behavior === 'unauthorized') { res.writeHead(401).end('unauthorized'); return; }
      if (behavior === 'malformed') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{not json at all');
        return;
      }
      if (behavior === 'rpc-error') {
        res.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'store unreachable' } }));
        return;
      }
      if (behavior === 'hang') { /* accept and say nothing, ever */ return; }

      // The MCP SDK turns a throw inside a tool handler into a SUCCESSFUL
      // JSON-RPC result carrying isError — which is how a down store arrives
      // looking like an answer.
      if (behavior === 'tool-error') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'Qdrant unreachable: connect ECONNREFUSED 127.0.0.1:6333' }],
          },
        }));
        return;
      }

      if (behavior === 'tool-error-credentials') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'Store credentials refused: the vector store (Qdrant) did not accept the credentials this process holds (HTTP 401).' }],
          },
        }));
        return;
      }

      // A successful fetch that found nothing. Must be silent, exactly as local
      // mode is when buildContextWindow returns nothing — before v0.3.5's review
      // this injected "the memory store could not be reached" at a store that
      // had answered perfectly well, and only in gateway mode.
      if (behavior === 'blank-text') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: '   \n ' }, { type: 'text', text: '   \n ' }] },
        }));
        return;
      }

      if (behavior === 'no-text') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'image', data: 'nope', mimeType: 'image/png' }] },
        }));
        return;
      }

      // The answer, followed by a request-scoped notification. MCP allows this
      // and the SDK routes notifications onto the same stream, so a parser that
      // takes the LAST frame throws the context away.
      if (behavior === 'notification-after-result') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: 'STUB CONTEXT' }] },
        })}\n\n`);
        res.end(`event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/message',
          params: { level: 'info', data: 'done' },
        })}\n\n`);
        return;
      }

      // A gateway that predates format:'bundle' answers with ONE text part. The
      // hook must degrade to v0.3.5's behaviour rather than inventing a compact
      // rendering client-side.
      if (behavior === 'legacy-single') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: 'STUB CONTEXT' }] },
        }));
        return;
      }

      // A v0.3.6 gateway: the bundle without the patterns snapshot. The hook must
      // inject as normal and switch detection off for the half.
      if (behavior === 'two-part') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [
            { type: 'text', text: 'STUB COMPACT\n\n(compact view — full context: <full-context-path>)' },
            { type: 'text', text: 'STUB CONTEXT' },
          ] },
        }));
        return;
      }

      // A real store behind the stub: the in-process memory_load answers.
      if (opts.forward) {
        const args = ((requests[requests.length - 1]?.params as Record<string, unknown>)?.arguments ?? {}) as Record<string, unknown>;
        opts.forward(args).then((content) => {
          res.writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content } }));
        }, () => { res.writeHead(500).end(); });
        return;
      }

      // The live gateway answers a single tools/call in SSE framing when the
      // client accepts it, so the stub does too — this is the shape the parser
      // has to handle in production. Three text parts: [compact, full, patterns].
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`event: message\ndata: ${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            { type: 'text', text: 'STUB COMPACT\n\n(compact view — full context: <full-context-path>)' },
            { type: 'text', text: 'STUB CONTEXT' },
            { type: 'text', text: opts.patterns ?? '[]' },
          ],
        },
      })}\n\n`);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    headers,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

/** A container-shaped HOME: one .claude.json holding the whole registration. */
function makeGatewayHome(name: string, url: string, opts: { token?: string; project?: string } = {}): string {
  const home = join(fixtureDir, name);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      jarilo: {
        type: 'http',
        url,
        headers: {
          Authorization: `Bearer ${opts.token ?? 'stub-token'}`,
          ...(opts.project ? { 'X-Jarilo-Project': opts.project } : {}),
        },
      },
    },
  }));
  return home;
}

// ── Pattern tripwires (v0.4) ───────────────────────────────────────
//
// Every pattern in this suite is invented. SPEC-v0.4's privacy rule: no real
// pattern's name, cues, exemplars or situations anywhere in the repo.

let mcpClient: { callTool: (req: { name: string; arguments: Record<string, unknown> }) => Promise<unknown> } | null = null;

/** Drive a tool through a real MCP client/server pair, in process; every text part. */
async function callToolParts(name: string, args: Record<string, unknown>): Promise<Array<{ type: string; text: string }>> {
  await callTool('memory_pattern', { action: 'list' }); // ensures the client exists
  const result = await mcpClient!.callTool({ name, arguments: args }) as { content?: Array<{ type: string; text?: string }> };
  return (result.content ?? []).filter((p) => p.type === 'text').map((p) => ({ type: 'text', text: p.text ?? '' }));
}

/** Drive a tool through a real MCP client/server pair, in process. */
async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  if (!mcpClient) {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { buildServer } = await import('../mcp/server-core.js');
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildServer().connect(serverSide);
    const client = new Client({ name: 'pipeline-test', version: '0' });
    await client.connect(clientSide);
    mcpClient = client as unknown as typeof mcpClient;
  }
  const result = await mcpClient!.callTool({ name, arguments: args }) as {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  return {
    text: (result.content ?? []).filter((p) => p.type === 'text').map((p) => p.text ?? '').join('\n'),
    isError: result.isError === true,
  };
}

/** A token that appears ONLY inside pattern data, so the log can be searched for it. */
const PATTERN_SECRET = 'zorbleflux';

const EXAMPLE_PATTERN = {
  name: 'example-avoidance',
  description: `Invented test pattern ${PATTERN_SECRET}: postponing the real task behind a preparatory refactor that nobody asked for.`,
  cues: ['just need to refactor first', '/\\bone more (tweak|pass) before\\b/i'],
  reaction: `Ask which concrete deliverable the refactor unblocks ${PATTERN_SECRET}`,
  exemplars: [`I should clean up the module layout before I start on the actual feature ${PATTERN_SECRET}`],
  links: ['00000000-0000-4000-8000-000000000001'],
};

type PatternPoint = { id: string | number; payload: Record<string, unknown>; vector: number[] };

async function patternPoints(): Promise<PatternPoint[]> {
  const page = await qdrant.scroll(TEST_COLLECTION, {
    filter: { should: [
      { key: 'tags', match: { value: 'pattern:active' } },
      { key: 'tags', match: { value: 'pattern:muted' } },
    ] },
    with_payload: true,
    with_vector: true,
    limit: 100,
  });
  return page.points as PatternPoint[];
}

async function deleteAllPatterns(): Promise<void> {
  const ids = (await patternPoints()).map((p) => p.id);
  if (ids.length) await qdrant.delete(TEST_COLLECTION, { points: ids as string[] });
}

// ── Tier-1 detection (v0.4 Phase 3) ─────────────────────────────────

const CORPUS = JSON.parse(readFileSync(new URL('./fixtures/pattern-corpus.json', import.meta.url), 'utf8')) as {
  patterns: Array<{ name: string; cues: string[]; reaction: string; links: string[] }>;
  positives: Array<{ prompt: string; expect: string }>;
  negatives: string[];
};

const SIGNAL_PREFIX = '[Jarilo pattern signal';

let detectSeq = 0;

/**
 * Run the hook on a LATER prompt of a session: the marker is already claimed
 * and the snapshot is already there, so this exercises detection and nothing
 * else. Returns the injected text ('' when nothing was emitted).
 */
async function runDetect(
  mode: 'local' | 'gateway',
  prompt: string,
  opts: {
    tmp: string;
    snapshot?: unknown;
    sessionId?: string;
    env?: Record<string, string>;
    nodeArgs?: string[];
    /** false: leave the marker unclaimed, so this is an INJECTION prompt. */
    claimed?: boolean;
  },
): Promise<HookRun & { context: string; sessionId: string }> {
  const sessionId = opts.sessionId ?? `detect-${mode.slice(0, 1)}-${String(++detectSeq).padStart(5, '0')}`;
  const marker = join(sessionDirectory(opts.tmp).dir, `jarilo-injected-${sessionId}`);
  if (opts.claimed !== false && !existsSync(marker)) writeFileSync(marker, '');
  if (opts.snapshot !== undefined) writeFileSync(`${marker}.patterns`, JSON.stringify(opts.snapshot));

  const run = await new Promise<HookRun>((resolve) => {
    const child = spawn('node', [...(opts.nodeArgs ?? []), INJECT_HOOK, '--mode', mode], {
      env: { ...process.env, ...hookEnv(), TMPDIR: opts.tmp, ...(opts.env ?? {}) },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('close', (status) => { clearTimeout(timer); resolve({ stdout, stderr, status }); });
    child.stdin.on('error', () => { /* recorded by status */ });
    child.stdin.end(JSON.stringify({ session_id: sessionId, prompt, cwd: '/workspace/demo' }));
  });

  let context = '';
  if (run.stdout) {
    try { context = JSON.parse(run.stdout).hookSpecificOutput.additionalContext; } catch { context = '<unparseable>'; }
  }
  return { ...run, context, sessionId };
}

/** Run many detection calls with bounded concurrency. */
async function inBatches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
  }
  return out;
}

/** Which pattern a signal names, or null. */
function signalledName(context: string): string | null {
  const m = /\[Jarilo pattern signal — "([a-z0-9-]+)"/.exec(context);
  return m ? m[1] : null;
}

// ── Feedback loop (v0.4 Phase 5) ────────────────────────────────────

/** A hook_additional_context attachment as Claude Code records it. */
function hookAttachment(text: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'attachment',
    isSidechain: false,
    attachment: { type: 'hook_additional_context', content: [text], hookName: 'UserPromptSubmit', hookEvent: 'UserPromptSubmit' },
    ...extra,
  };
}

const SIGNAL_AVOID = '[Jarilo pattern signal — "example-avoidance": matched "one more tweak". Ask which deliverable this unblocks.]';
const SIGNAL_DEFER = '[Jarilo pattern signal — "example-deferral": matched exemplar. Ask what would make now the right time.]';

/**
 * Refresh the store modules' pooled Qdrant connections after a long stretch of
 * hook-only tests. Tests 26-27 spawn hooks for tens of seconds without the
 * suite touching Qdrant, the server closes the idle keep-alive sockets, and the
 * next library call fails with UND_ERR_SOCKET — the flake retryOnSocketError
 * documents. Each module has its own client, so each is warmed through its own
 * read, with the retry absorbing the one dead socket.
 */
async function warmStoreClients(): Promise<void> {
  const { listPatterns } = await import('../memory/patterns.js');
  await retryOnSocketError('warm store client', () => getActiveMemoryCount());
  await retryOnSocketError('warm patterns client', () => listPatterns());
}

// ── Payload indexes: the same list for a new collection and an old one ──

async function testPayloadIndexes() {
  console.log('\n[indexes] Payload indexes: an existing collection is given whichever it lacks');

  const { PAYLOAD_INDEXES } = await import('../types/memory.js');
  const doctor = await import('../ops/doctor.js');
  const indexed = async () => Object.keys((await qdrant.getCollection(TEST_COLLECTION)).payload_schema ?? {});

  assert(PAYLOAD_INDEXES.some((index) => index.field === 'confidence' && index.schema === 'float')
    && doctor.EXPECTED_INDEXES.join(',') === PAYLOAD_INDEXES.map((index) => index.field).join(','),
    'every search filters on confidence, so it is indexed; and the doctor checks the list the store creates from');

  // A collection from before some of these fields were indexed.
  await qdrant.deletePayloadIndex(TEST_COLLECTION, 'sentiment', { wait: true });
  await qdrant.deletePayloadIndex(TEST_COLLECTION, 'kind', { wait: true });
  const before = await indexed();
  assert(!before.includes('sentiment') && !before.includes('kind'), 'setup: two indexes are gone');
  const finding = await doctor.checkVectorStore();
  assert(finding.level === 'warn' && finding.detail.includes('kind') && finding.detail.includes('sentiment'),
    `the doctor says which are missing (${finding.detail})`);

  await ensureCollection();
  const after = await indexed();
  assert(PAYLOAD_INDEXES.every((index) => after.includes(index.field)),
    `ensureCollection creates whichever an existing collection lacks (now: ${after.sort().join(', ')})`);
  assert((await doctor.checkVectorStore()).level === 'ok', 'and then the doctor has nothing to say about indexes');

  const found = await searchByEmbedding(await embed('anything at all', 'query'), 3, 0.0, { excludeKind: 'episode' });
  assert(Array.isArray(found), 'searches still run against the re-indexed collection');
}

// ── Doctor: what is wrong, and what to run ─────────────────────────

async function testDoctor() {
  console.log('\n[doctor] Doctor: each check, against fixtures and against the test stores');

  const doctor = await import('../ops/doctor.js');
  const base = mkdtempSync(join(tmpdir(), 'jarilo-doctor-'));
  const write = (path: string, text: string) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };
  const level = (finding: { level: string }) => finding.level;

  try {
    // ── build: is dist there, and newer than the source? ──
    const checkout = join(base, 'checkout');
    write(join(checkout, 'src', 'memory', 'a.ts'), 'export {};\n');
    assert(level(doctor.checkBuild(checkout)) === 'fail', 'build: a checkout with no dist fails');
    write(join(checkout, 'dist', 'mcp', 'server.js'), '');
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(checkout, 'dist', 'mcp', 'server.js'), old, old);
    const stale = doctor.checkBuild(checkout);
    assert(stale.level === 'fail' && stale.remedy === `cd ${checkout} && npm run build`,
      'build: source newer than dist fails, and the remedy is the build command for that checkout');
    utimesSync(join(checkout, 'src', 'memory', 'a.ts'), new Date(Date.now() - 7_200_000), new Date(Date.now() - 7_200_000));
    assert(level(doctor.checkBuild(checkout)) === 'ok', 'build: dist newer than the source is fine');

    // ── hooks: registered, and for THIS checkout ──
    const home = '/home/someone';
    const root = '/home/someone/jarilo';
    const claudeDir = join(base, 'claude');
    const hook = (command: string) => [{ hooks: [{ type: 'command', command }] }];
    const settingsFor = (prefix: string) => JSON.stringify({
      hooks: {
        SessionEnd: hook(`[ -x "${prefix}/src/hooks/capture-session.sh" ] || exit 0; exec "${prefix}/src/hooks/capture-session.sh"`),
        PreCompact: hook(`[ -x "${prefix}/src/hooks/capture-session.sh" ] || exit 0; exec "${prefix}/src/hooks/capture-session.sh"`),
        UserPromptSubmit: hook(`exec node "${prefix}/src/hooks/inject-context.mjs" --mode local`),
        SessionStart: hook(`exec node "${prefix}/src/hooks/inject-context.mjs" --release`),
      },
    });
    write(join(claudeDir, 'settings.json'), settingsFor('$HOME/jarilo'));
    assert(level(doctor.checkHooks(root, claudeDir, home)) === 'ok',
      'hooks: entries written as $HOME/… are recognised as this checkout');
    const moved = doctor.checkHooks('/srv/jarilo', claudeDir, home);
    assert(moved.level === 'fail' && moved.detail.includes('points at another checkout'),
      'hooks: entries for another checkout are reported as such');
    write(join(claudeDir, 'settings.json'), JSON.stringify({ hooks: {} }));
    const none = doctor.checkHooks(root, claudeDir, home);
    assert(none.level === 'fail' && none.detail.includes('UserPromptSubmit is not registered') && none.remedy?.includes('npm run install:host') === true,
      'hooks: missing entries fail, with the installer as the remedy');

    // ── directive: the block in CLAUDE.md against the shipped text ──
    const realRoot = doctor.repoRoot();
    const canonical = readFileSync(join(realRoot, 'src', 'hooks', 'jarilo-directive.md'), 'utf8').split('{{operator}}').join('Robin');
    write(join(claudeDir, 'CLAUDE.md'), `# Mine\n\n<!-- jarilo:begin -->\n${canonical.trim()}\n<!-- jarilo:end -->\n`);
    assert(level(doctor.checkDirective(realRoot, claudeDir, 'Robin')) === 'ok', 'directive: the current block is fine');
    assert(level(doctor.checkDirective(realRoot, claudeDir, 'Alex')) === 'warn', 'directive: a block that differs is a warning');
    write(join(claudeDir, 'CLAUDE.md'), '# Mine\n');
    assert(level(doctor.checkDirective(realRoot, claudeDir, 'Robin')) === 'fail', 'directive: no block at all fails');

    // ── mcp registration ──
    const fakeHome = join(base, 'home');
    write(join(fakeHome, '.claude.json'), JSON.stringify({ mcpServers: { jarilo: { command: 'node', args: [`${root}/dist/mcp/server.js`] } } }));
    assert(level(doctor.checkMcpRegistration(root, fakeHome, claudeDir)) === 'ok', 'mcp: registered for this checkout');
    assert(level(doctor.checkMcpRegistration('/srv/jarilo', fakeHome, claudeDir)) === 'warn', 'mcp: registered for another checkout is a warning');
    write(join(fakeHome, '.claude.json'), JSON.stringify({ mcpServers: {} }));
    assert(level(doctor.checkMcpRegistration(root, fakeHome, claudeDir)) === 'fail', 'mcp: not registered fails');

    // ── backups ──
    const jariloHome = join(base, 'jarilo-home');
    const now = Date.parse('2026-03-10T12:00:00Z');
    const day = 86_400_000;
    assert(level(doctor.checkBackups(jariloHome, now, day)) === 'warn', 'backups: none yet is a warning');
    write(join(jariloHome, 'backups', '2026-03-10T06-00-00Z', 'manifest.json'), JSON.stringify({ points: 5 }));
    const undrilled = doctor.checkBackups(jariloHome, now, day);
    assert(undrilled.level === 'warn' && undrilled.remedy === 'npm run restore:drill', 'backups: a recent backup that was never drilled is a warning');
    write(join(jariloHome, 'backups', '2026-03-10T06-00-00Z', 'manifest.json'), JSON.stringify({ points: 5, verifiedAt: '2026-03-10T06:00:09.000Z' }));
    assert(level(doctor.checkBackups(jariloHome, now, day)) === 'ok', 'backups: recent and drilled is fine');
    assert(level(doctor.checkBackups(jariloHome, now + 3 * day, day)) === 'warn', 'backups: older than two intervals is a warning');

    // ── capture pipeline ──
    write(join(jariloHome, 'pipeline.log'), [
      '2026-03-10T10:00:00.000Z run session=aaa status=stored extracted=2 add=2',
      '2026-03-10T11:00:00.000Z inject status=ok chars=100 bytes=120',
      '2026-03-01T10:00:00.000Z run session=old status=failed error=long ago',
      '',
    ].join('\n'));
    const healthy = doctor.checkPipeline(jariloHome, now);
    assert(healthy.level === 'ok' && healthy.detail.includes('1 sessions stored, 0 failed') && healthy.detail.includes('last injection status=ok'),
      `pipeline: counts the last day only, and names the last injection (${healthy.detail})`);
    write(join(jariloHome, 'queue', 'stuck.json'), '{}');
    utimesSync(join(jariloHome, 'queue', 'stuck.json'), new Date(now - 2 * 3_600_000), new Date(now - 2 * 3_600_000));
    assert(level(doctor.checkPipeline(jariloHome, now)) === 'warn', 'pipeline: an entry waiting for hours is a warning');

    // ── the service checks, against the stores this suite runs on ──
    const services = [await doctor.checkVectorStore(), await doctor.checkRedis(), await doctor.checkEmbedding(), await doctor.checkOwner()];
    assert(services.every((finding) => finding.level !== 'fail'),
      `services: the vector store, redis, the embedding model and the owner all answer (${services.map((f) => `${f.check}=${f.level}`).join(', ')})`);

    // ── the report ──
    const report = doctor.formatFindings([
      { check: 'build', level: 'ok', detail: 'fine' },
      { check: 'hooks', level: 'fail', detail: 'missing', remedy: 'npm run install:host' },
      { check: 'backups', level: 'warn', detail: 'old', remedy: 'npm run backup' },
    ]);
    assert(report.includes('FAIL  hooks: missing') && report.includes('→ npm run install:host')
      && report.endsWith('1 thing(s) need fixing, and 1 warning(s).'),
      'report: every finding that is not ok carries its remedy, and the last line is the verdict');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

// ── Backups: off the server, complete or absent, never fatal ───────

async function testBackup() {
  console.log('\n[backup] Backups: snapshot off the server, redis dump, manifest, retention, drill');

  const { runBackup, maybeBackup, restoreDrill } = await import('../ops/backup.js');
  const root = join(process.env.JARILO_HOME!, 'backups');
  const redis = getRedis();
  await redis.set(`${TEST_REDIS_PREFIX}:backup-probe`, 'x');   // at least one key, whatever ran before

  const expected = (await qdrant.count(TEST_COLLECTION, { exact: true })).count;
  const first = await runBackup({ now: new Date('2026-01-01T00:00:00Z') });
  assert(first.dir === join(root, '2026-01-01T00-00-00Z'), 'a backup is a directory named by its UTC timestamp');
  const manifest = JSON.parse(readFileSync(join(first.dir, 'manifest.json'), 'utf8'));
  assert(manifest.collection === TEST_COLLECTION && manifest.points === expected,
    `the manifest records the collection and its exact point count (${manifest.points} of ${expected})`);
  const snapshot = readFileSync(join(first.dir, manifest.snapshot.file));
  assert(snapshot.length === manifest.snapshot.bytes
    && createHash('sha256').update(snapshot).digest('hex') === manifest.snapshot.sha256,
    'the snapshot file matches the size and checksum in the manifest');
  assert((await qdrant.listSnapshots(TEST_COLLECTION)).length === 0,
    'no snapshot is left on the server, where a recreated container would lose it');
  const dumped = readFileSync(join(first.dir, manifest.redis.file), 'utf8').split('\n').filter(Boolean);
  const live = await redis.keys(`${TEST_REDIS_PREFIX}:*`);
  assert(dumped.length === manifest.redis.keys && dumped.length === live.length && live.length > 0,
    `every redis key under the prefix is dumped (${dumped.length} of ${live.length})`);
  assert((statSync(join(first.dir, manifest.snapshot.file)).mode & 0o077) === 0
    && (statSync(join(first.dir, manifest.redis.file)).mode & 0o077) === 0,
    'the files are readable by the owner only');
  assert(!readdirSync(root).some((name) => name.endsWith('.partial')) && !existsSync(join(root, '.lock')),
    'nothing partial and no lock is left behind');

  // ── the drill restores into a scratch collection and drops it ──
  const drill = await restoreDrill();
  assert(drill.ok && drill.restored === expected && drill.redisKeys === dumped.length,
    `the newest backup restores completely (${drill.restored} of ${drill.expected} points)`);
  const collections = (await qdrant.getCollections()).collections.map((c) => c.name);
  assert(!collections.some((name) => name.startsWith(`${TEST_COLLECTION}_restore_drill_`)), 'and the scratch collection is gone afterwards');
  assert((await redis.keys(`__jarilo_restore_drill__:${process.pid}:*`)).length === 0, 'as are the scratch redis keys');

  // ── maybeBackup: what the pipeline calls ──
  assert((await maybeBackup()) === 'disabled', 'JARILO_BACKUP=0, which this suite sets, turns automatic backups off');
  delete process.env.JARILO_BACKUP;
  try {
    assert((await maybeBackup(Date.parse('2026-01-01T12:00:00Z'))) === 'skipped',
      'a backup younger than the interval is not repeated');
    assert((await maybeBackup(Date.parse('2026-01-02T00:00:01Z'))) === 'done'
      && existsSync(join(root, '2026-01-02T00-00-01Z', 'manifest.json')),
      'one older than the interval is');
    const drilled = JSON.parse(readFileSync(join(root, '2026-01-02T00-00-01Z', 'manifest.json'), 'utf8'));
    assert(typeof drilled.verifiedAt === 'string',
      'an automatic backup is drilled, and its manifest records that it passed');

    // Held by another run: skipped, and the other run's lock is left alone.
    writeFileSync(join(root, '.lock'), '');
    assert((await maybeBackup(Date.parse('2026-01-05T00:00:00Z'))) === 'skipped' && existsSync(join(root, '.lock')),
      'a backup already in progress is not doubled');
    // …unless that run died long ago.
    const longAgo = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(join(root, '.lock'), longAgo, longAgo);
    assert((await maybeBackup(Date.parse('2026-01-05T00:00:00Z'))) === 'done' && !existsSync(join(root, '.lock')),
      'a lock left by a dead run is taken over');

    // A failure is a value, not an exception: the pipeline must never fail on it.
    // A regular FILE where the work directory has to go makes the backup fail.
    writeFileSync(join(root, '2026-01-07T00-00-00Z.partial'), 'not a directory');
    assert((await maybeBackup(Date.parse('2026-01-07T00:00:00Z'))) === 'failed' && !existsSync(join(root, '.lock')),
      'a failed backup is reported as "failed" and releases its lock');

    // A backup that does not restore is removed, so the next sweep takes another
    // and nothing unrestorable is ever counted as the newest backup.
    const undrillable = await maybeBackup(Date.parse('2026-01-07T12:00:00Z'), {
      drill: async (name: string) => ({ ok: false, backup: name, expected: 5, restored: 0, redisKeys: 0 }),
    });
    assert(undrillable === 'failed' && !existsSync(join(root, '2026-01-07T12-00-00Z')) && !existsSync(join(root, '.lock')),
      'a backup that fails its restore drill is reported as failed and removed');

    // ── retention, which also clears what the failed run left ──
    mkdirSync(join(root, 'manual-keepsake'));
    await runBackup({ now: new Date('2026-01-08T00:00:00Z'), keep: 2 });
    const kept = readdirSync(root).filter((name) => /^\d{4}-/.test(name)).sort();
    assert(kept.length === 2 && kept[0] === '2026-01-05T00-00-00Z' && kept[1] === '2026-01-08T00-00-00Z',
      `retention keeps the newest N complete backups and removes leftovers (kept: ${kept.join(', ')})`);
    assert(existsSync(join(root, 'manual-keepsake')), 'a directory it did not create is never pruned');
  } finally {
    process.env.JARILO_BACKUP = '0';
  }
}

// ── Parts: tests that live in their own files under ./parts ────────

/** What a part is given. A part imports only types from this file. */
const kit = {
  assert, fixtureDir, TEST_COLLECTION, TEST_REDIS_PREFIX,
  retryOnSocketError, writeFixture, runInjectHook, makeStubDist, startStubGateway, makeGatewayHome,
  callToolParts, callTool, warmStoreClients, hookAttachment, inBatches,
  get mcpClient() { return mcpClient; },
  qdrant, suiteUrl: import.meta.url,
  LOG_TAG, childEnv, hookEnv, gatewayEnv, NO_GATEWAY_TLS,
  PROJECT_PATH_CASES, INJECT_HOOK, CAPTURE_HOOK_SH, SANDBOX_HOOK, INSTALLER, HOST_INSTALLER, MERGE_SCRIPT, DIRECTIVE,
  FRAMING_PREFIX, FRAMING_OK_PREFIX, ALLOWED_CATEGORIES,
  EXAMPLE_PATTERN, PATTERN_SECRET, patternPoints, deleteAllPatterns,
  CORPUS, SIGNAL_PREFIX, SIGNAL_AVOID, SIGNAL_DEFER, runDetect, signalledName,
};
export type TestKit = typeof kit;

const PARTS_DIR = new URL('./parts/', import.meta.url);

/** The names of the parts, in file-name order. */
function partNames(): string[] {
  return readdirSync(PARTS_DIR).filter((file) => file.endsWith('.test.ts')).sort()
    .map((file) => file.slice(0, -'.test.ts'.length));
}

async function runParts(names: string[]): Promise<void> {
  for (const name of names) {
    console.log(`\n── part: ${name} ──`);
    try {
      const part = await import(new URL(`${name}.test.ts`, PARTS_DIR).href) as { default?: unknown };
      if (typeof part.default !== 'function') {
        assert(false, `src/tests/parts/${name}.test.ts: the default export is not a function`);
        continue;
      }
      await part.default(kit);
    } catch (err) {
      assert(false, `part ${name} threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

async function main() {
  console.log('=== Jarilo Pipeline + Write Semantics Tests ===');

  // JARILO_TEST_ONLY=a,b runs those parts and none of the built-in tests.
  const only = (process.env.JARILO_TEST_ONLY ?? '').split(',').map((name) => name.trim()).filter(Boolean);
  const parts = partNames();
  const unknown = only.filter((name) => !parts.includes(name));
  if (unknown.length) {
    console.error(`JARILO_TEST_ONLY: no part named ${unknown.join(', ')}. The parts are: ${parts.join(', ')}`);
    rmSync(fixtureDir, { recursive: true, force: true });
    process.exit(1);
  }

  const everything = async () => {
    await runParts(parts);
    await testDoctor();
    await testBackup();
    // After every test that takes a snapshot. This one DROPS two payload indexes,
    // and Qdrant 1.17.0 can refuse the next snapshot when an index is dropped
    // while writes are still waiting for a background flush (HTTP 500, "last
    // background flush failed"; gone a quarter of a second later). Measured on a
    // scratch collection: refused 1 time in 14 after a drop, 0 in 30 after index
    // creation only — which is all the store itself ever does.
    await testPayloadIndexes();
    // Last: recreates the collection.
    await testEmbedVersionOnCreate();
  };

  await setup();
  try {
    await (only.length ? runParts(parts.filter((name) => only.includes(name))) : everything());
  } finally {
    assertRealHomeUntouched();
    await teardown();
  }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}

await main();
