// ─── End-to-end acceptance test ─────────────────────────────────────
// Real Claude Code sessions, the real hooks of THIS checkout, the real extractor
// and model — against a scratch store that is deleted afterwards.
//
// What it proves that the pipeline suite cannot: that the pieces work when
// Claude Code itself drives them. It costs a handful of small-model calls and
// takes a few minutes, so it is opt-in:  npm run test:e2e
//
// Hermetic by construction:
//   --setting-sources project   the user's own hooks and settings are not loaded
//   --settings '{hooks, env}'   this checkout's hooks, pointed at a scratch
//                               collection, Redis prefix and JARILO_HOME
//   --strict-mcp-config         no MCP servers, so the model cannot write to a
//                               real store through a tool
//   --disallowed-tools '*'      and no other tools either: the sessions only talk
// and every JARILO_* variable of the caller is dropped before a session starts.
//
// The facts are about an invented project, "nimbus". Nothing here is real.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redis } from 'ioredis';
import { suiteQdrantHeaders, suiteStoreEnv } from './suite-credentials.js';
import { redisAuthOptions } from '../store-credentials.js';

const REPO = new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
const QDRANT_URL = process.env.QDRANT_URL ?? 'http://localhost:6333';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const MODEL = process.env.JARILO_E2E_MODEL ?? 'haiku';
const RUN = String(process.pid);
const COLLECTION = `jarilo_e2e_${RUN}`;
const REDIS_PREFIX = `jarilo-e2e-${RUN}`;
const OWNER = 'e2e-owner';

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

// ── preconditions: say what is missing instead of failing somewhere odd ──

function precondition(ok: boolean, message: string): void {
  if (ok) return;
  console.error(`cannot run the end-to-end test: ${message}`);
  process.exit(2);
}
precondition(spawnSync('claude', ['--version'], { encoding: 'utf8' }).status === 0, 'the `claude` CLI is not on PATH');
precondition(existsSync(join(REPO, 'dist', 'pipeline', 'extract.js')), 'dist is not built — run `npm run build` first');
try {
  precondition((await fetch(`${QDRANT_URL}/collections`, { headers: suiteQdrantHeaders() })).ok, `the vector store at ${QDRANT_URL} did not answer`);
} catch {
  precondition(false, `the vector store at ${QDRANT_URL} is not reachable — run \`docker compose up -d\``);
}

// ── the scratch universe ──

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'jarilo-e2e-')));
const home = join(scratch, 'home');
const work = join(scratch, 'nimbus');   // the hooks derive the project name from this
mkdirSync(home, { recursive: true });
mkdirSync(work, { recursive: true });
const pipelineLog = join(home, 'pipeline.log');

const storeEnv = {
  QDRANT_COLLECTION: COLLECTION,
  REDIS_PREFIX,
  JARILO_HOME: home,
  JARILO_LOG: join(scratch, 'jarilo.log'),
  JARILO_OWNER: OWNER,
  // Dropped from the caller's environment with the rest of JARILO_*; the scratch home has no stores.json.
  ...suiteStoreEnv(),
};
const captureHook = { hooks: [{ type: 'command', command: `"${REPO}/src/hooks/capture-session.sh"`, timeout: 10 }] };
const settings = JSON.stringify({
  env: storeEnv,
  hooks: {
    UserPromptSubmit: [{
      hooks: [{ type: 'command', command: `node "${REPO}/src/hooks/inject-context.mjs" --mode local`, timeout: 30 }],
    }],
    SessionEnd: [captureHook],
    PreCompact: [captureHook],
    SessionStart: [{
      hooks: [{ type: 'command', command: `node "${REPO}/src/hooks/inject-context.mjs" --release`, timeout: 10 }],
    }],
  },
});

// The caller's own Jarilo settings must not reach the sessions — least of all
// JARILO_PIPELINE=1, which would make every hook exit at its first line.
const cleanEnv: NodeJS.ProcessEnv = {};
for (const [key, value] of Object.entries(process.env)) {
  if (key.startsWith('JARILO_') || key === 'QDRANT_COLLECTION' || key === 'REDIS_PREFIX') continue;
  cleanEnv[key] = value;
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** One headless Claude Code process in the scratch project. */
function claude(args: string[], input = '', timeoutMs = 240_000, extraEnv: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn('claude', [
      '-p', '--model', MODEL,
      '--setting-sources', 'project',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--settings', settings,
      // No tools: the sessions only talk. A model that reaches for a tool answers
      // in several messages, and section 3 depends on one exchange being two.
      '--disallowed-tools', '*',
      ...args,
    ], { cwd: work, env: { ...cleanEnv, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => { /* the child closed stdin first; its exit code tells the story */ });
    child.stdin.end(input);
  });
}

/** A single prompt; returns the reply text and the session id. */
async function ask(
  prompt: string,
  resume?: string,
  opts: { permissionMode?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ code: number | null; reply: string; sessionId: string }> {
  const run = await claude([
    ...(resume ? ['--resume', resume] : []),
    ...(opts.permissionMode ? ['--permission-mode', opts.permissionMode] : []),
    '--output-format', 'json', prompt,
  ], '', 240_000, opts.env);
  try {
    const parsed = JSON.parse(run.stdout) as { result?: string; session_id?: string };
    return { code: run.code, reply: parsed.result ?? '', sessionId: parsed.session_id ?? '' };
  } catch {
    return { code: run.code, reply: run.stdout, sessionId: '' };
  }
}

const logLines = (): string[] => {
  try {
    return readFileSync(pipelineLog, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};
const runLines = (sessionId: string): string[] =>
  logLines().filter((l) => / (run|sweep) session=/.test(l) && l.includes(`session=${sessionId}`));

/** Poll until `done()` or the deadline. The extractor is detached; nothing announces it. */
async function waitFor(done: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  return done();
}

/** Everything the hooks injected into a session, from its transcript — not from what the model says of it. */
function injectedText(sessionId: string): string {
  let transcript = '';
  try {
    transcript = readFileSync(join(homedir(), '.claude', 'projects', work.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`), 'utf8');
  } catch {
    return '';
  }
  return transcript.split('\n').filter(Boolean).flatMap((line) => {
    const { attachment } = JSON.parse(line) as { attachment?: { type?: string; content?: unknown } };
    return attachment?.type === 'hook_additional_context' ? [attachment.content].flat().map(String) : [];
  }).join('\n');
}

/** One `## heading` section of what the hook injected into a session, from its transcript. */
function injectedSection(sessionId: string, heading: string): string {
  const injected = injectedText(sessionId);
  const start = injected.indexOf(`## ${heading}\n`);
  if (start === -1) return '';
  const end = injected.indexOf('\n## ', start + 1);
  return injected.slice(start, end === -1 ? undefined : end);
}

async function storedPoints(): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`${QDRANT_URL}/collections/${COLLECTION}/points/scroll`, {
    method: 'POST',
    headers: suiteQdrantHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ limit: 200, with_payload: true, with_vector: false }),
  });
  if (!res.ok) return [];
  const body = (await res.json()) as { result: { points: Array<{ payload: Record<string, unknown> }> } };
  return body.result.points.map((p) => p.payload);
}

async function main() {
  console.log('=== Jarilo end-to-end test ===');
  console.log(`  scratch: collection ${COLLECTION}, redis prefix ${REDIS_PREFIX}, home ${home}`);
  const sessionIds: string[] = [];

  // ── 1. A session states three things; the pipeline must turn them into memory ──
  console.log('\n[1] A three-turn session is captured and extracted');
  const turns = [
    'I am setting up project nimbus. Its build tool is Bazel 7 and we deploy every Thursday. Acknowledge in one sentence.',
    'Also for nimbus: the staging database is PostgreSQL 16 on port 5433. Acknowledge in one sentence.',
    'One more for nimbus: code review needs two approvals before a merge. Acknowledge in one sentence.',
  ];
  const first = await claude(
    ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    turns.map((content) => JSON.stringify({ type: 'user', message: { role: 'user', content } })).join('\n') + '\n',
  );
  const results = first.stdout.split('\n').filter(Boolean).flatMap((line) => {
    try {
      const parsed = JSON.parse(line) as { type?: string; session_id?: string };
      return parsed.type === 'result' ? [parsed] : [];
    } catch {
      return [];
    }
  });
  const firstSession = results[0]?.session_id ?? '';
  sessionIds.push(firstSession);
  // The CLI may answer queued messages together, so the number of result events
  // is not the number of turns; what was said is checked against the store below.
  assert(first.code === 0 && results.length >= 1 && firstSession !== '',
    `the session ran (exit ${first.code}, ${results.length} result event(s); stderr: ${JSON.stringify(first.stderr.slice(-200))})`);
  assert(logLines().some((l) => l.includes(' inject status=ok')),
    'the injection hook ran for it and wrote its audit line to the scratch home');

  await waitFor(() => runLines(firstSession).some((l) => /status=(stored|empty|failed)/.test(l)), 300_000);
  const firstRun = runLines(firstSession).pop() ?? '(no run line)';
  assert(/status=stored/.test(firstRun), `the capture hook started the extractor and it stored something (${firstRun.slice(25, 200)})`);

  const points = await storedPoints();
  const allText = points.map((p) => String(p.content ?? '')).join('\n');
  assert(/bazel/i.test(allText) && /5433/.test(allText),
    `the stored memory contains what was said (${points.length} records)`);
  assert(points.length > 0 && points.every((p) => p.owner === OWNER),
    'every stored record carries the owner the session ran as');
  const backups = join(home, 'backups');
  assert(existsSync(backups) && readdirSync(backups).some((name) => existsSync(join(backups, name, 'manifest.json'))),
    'the sweep took an automatic backup');

  // ── 2. A fresh session knows it without being told ──
  console.log('\n[2] A new session answers from memory');
  const second = await ask('Using only what your memory context already says about project nimbus (do not look at files): '
    + 'which build tool does it use, and which port is the staging database on? Answer in one line.');
  sessionIds.push(second.sessionId);
  assert(second.code === 0 && /bazel/i.test(second.reply) && /5433/.test(second.reply),
    `the extracted facts reached the next session through injection (reply: ${JSON.stringify(second.reply.slice(0, 160))})`);

  // ── 3. A session resumed for one exchange at a time is still extracted ──
  console.log('\n[3] Short increments add up');
  // A decision with its reason, a name and a number: a single plain fact here was
  // left out of the resumed conversation's extraction about one run in three.
  const shortOne = await ask('I have decided that the nimbus on-call rotation changes every Monday at 09:00, with Dana Kolar taking the '
    + 'first week, because Friday handovers lost 2 incidents over a weekend. Acknowledge in one sentence.');
  sessionIds.push(shortOne.sessionId);
  await waitFor(() => runLines(shortOne.sessionId).length >= 1, 120_000);
  const shortRun = runLines(shortOne.sessionId).pop() ?? '(no run line)';
  assert(/status=trivial/.test(shortRun),
    `one exchange alone is skipped as too short to extract (${shortRun.slice(25, 160)})`);
  const shortTwo = await ask('And the nimbus alert channel is called nimbus-ops. Acknowledge in one sentence.', shortOne.sessionId);
  assert(shortTwo.code === 0 && shortTwo.sessionId === shortOne.sessionId, 'the session was resumed, not replaced');
  await waitFor(() => runLines(shortOne.sessionId).some((l) => /status=(stored|empty|failed)/.test(l)), 300_000);
  const resumedRun = runLines(shortOne.sessionId).pop() ?? '(no run line)';
  assert(/status=stored/.test(resumedRun),
    `after the second exchange the whole conversation is extracted (${resumedRun.slice(25, 200)})`);
  assert(/monday/i.test((await storedPoints()).map((p) => String(p.content ?? '')).join('\n')),
    'including what was said in the first, short increment');

  // ── 4. A pattern tripwire fires inside a real session ──
  console.log('\n[4] A pattern tripwire fires');
  const made = spawnSync('node', ['--input-type=module', '-e', `
    const { createPattern } = await import(${JSON.stringify(`${REPO}/dist/memory/patterns.js`)});
    const { closeRedis } = await import(${JSON.stringify(`${REPO}/dist/cache/redis.js`)});
    await createPattern({
      name: 'example-e2e',
      description: 'An invented pattern that exists only for the end-to-end test',
      cues: ['zebra crossing protocol'],
      reaction: 'Mention the zebra.',
    });
    await closeRedis();
  `], { env: { ...cleanEnv, ...storeEnv }, encoding: 'utf8' });
  assert(made.status === 0, `an invented pattern was stored in the scratch store (stderr: ${JSON.stringify(made.stderr.slice(-200))})`);
  const tripped = await ask('Remind me what the zebra crossing protocol is about. One sentence.');
  sessionIds.push(tripped.sessionId);
  assert(logLines().some((l) => l.includes(' inject pattern=example-e2e cue=1')),
    'its cue in the first prompt of a session was detected by the hook');

  // ── 5. A goal the user states in conversation is a goal ──
  console.log('\n[5] A stated goal reaches Active Goals');
  const goalTurns = [
    'My goal for this month is to have the importer handle malformed rows without stopping. Acknowledge in one sentence.',
    'For nimbus: the importer reads CSV exports from the warehouse system. Acknowledge in one sentence.',
    'Also for nimbus: the importer runs every night at 02:00. Acknowledge in one sentence.',
  ];
  const stated = await claude(
    ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    goalTurns.map((content) => JSON.stringify({ type: 'user', message: { role: 'user', content } })).join('\n') + '\n',
  );
  const goalSession = /"session_id":"([0-9a-f-]{36})"/.exec(stated.stdout)?.[1] ?? '';
  sessionIds.push(goalSession);
  await waitFor(() => runLines(goalSession).some((l) => /status=(stored|empty|failed)/.test(l)), 300_000);
  const goalRun = runLines(goalSession).pop() ?? '(no run line)';
  const next = await ask('Reply with the single word: ready.');
  sessionIds.push(next.sessionId);
  const activeGoals = injectedSection(next.sessionId, 'Active Goals');
  assert(/malformed[^\n]{0,20}rows/i.test(activeGoals),
    `the stated goal is listed under Active Goals in the next session (${goalRun.slice(25, 200)}; section: ${JSON.stringify(activeGoals.slice(0, 300))})`);

  // ── 6. External memories are left out of a session without permission prompts ──
  console.log('\n[6] JARILO_EXTERNAL_UNATTENDED=omit: a bypassPermissions session is not shown external memories');
  const ORDINARY = 'The nimbus kestrel gauge is read by hand at noon every day.';
  const OUTSIDE = 'The nimbus kestrel gauge calibration table was copied from a vendor web page.';
  const stored = spawnSync('node', ['--input-type=module', '-e', `
    const { storeMemory } = await import(${JSON.stringify(`${REPO}/dist/memory/store.js`)});
    const { closeRedis } = await import(${JSON.stringify(`${REPO}/dist/cache/redis.js`)});
    const base = { tier: 'mid', tags: ['project:nimbus'], sessionId: 'e2e-external', importance: 0.8 };
    await storeMemory({ ...base, content: ${JSON.stringify(ORDINARY)} });
    await storeMemory({ ...base, content: ${JSON.stringify(OUTSIDE)}, origin: 'external' });
    await closeRedis();
  `], { env: { ...cleanEnv, ...storeEnv }, encoding: 'utf8' });
  assert(stored.status === 0, `an ordinary and an external fact on one subject were stored in the scratch store (stderr: ${JSON.stringify(stored.stderr.slice(-200))})`);
  const gaugePrompt = 'Reply with the single word: ready. This is about the nimbus kestrel gauge calibration.';
  const omitEnv = { JARILO_EXTERNAL_UNATTENDED: 'omit' };
  const bypass = await ask(gaugePrompt, undefined, { permissionMode: 'bypassPermissions', env: omitEnv });
  sessionIds.push(bypass.sessionId);
  const bypassSeen = injectedText(bypass.sessionId);
  assert(bypass.code === 0 && bypassSeen.includes(ORDINARY) && !bypassSeen.includes(OUTSIDE) && !bypassSeen.includes('(external)')
    && /External memories are left out of this session because it runs without permission prompts/.test(bypassSeen),
    `bypassPermissions: what was injected has the ordinary fact and the line, and not the external text (exit ${bypass.code}, ${bypassSeen.length} bytes injected)`);
  assert(logLines().some((l) => / inject status=ok .* external=omitted$/.test(l)),
    'and the audit line of that injection says external=omitted');
  const attended = await ask(gaugePrompt, undefined, { env: omitEnv });
  sessionIds.push(attended.sessionId);
  const attendedSeen = injectedText(attended.sessionId);
  assert(attended.code === 0 && attendedSeen.includes(ORDINARY) && attendedSeen.includes(OUTSIDE)
    && !/External memories are left out of this session/.test(attendedSeen),
    `the default mode, with the same setting: both facts and no such line (exit ${attended.code}, ${attendedSeen.length} bytes injected)`);

  // ── 7. None of it reached the real store's pipeline ──
  console.log('\n[7] The real home is untouched');
  let realLog = '';
  try {
    realLog = readFileSync(join(homedir(), '.jarilo', 'pipeline.log'), 'utf8');
  } catch {
    // No real log at all is as untouched as it gets.
  }
  const leaked = sessionIds.filter((id) => id !== '' && realLog.includes(id));
  assert(leaked.length === 0, `no session of this run appears in the real ~/.jarilo/pipeline.log (${leaked.length} leaked)`);
}

async function teardown() {
  console.log('\n--- Teardown ---');
  // Give a still-running detached extractor a moment before its store vanishes.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  await fetch(`${QDRANT_URL}/collections/${COLLECTION}`, { method: 'DELETE', headers: suiteQdrantHeaders() }).catch(() => undefined);
  const redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 3, ...redisAuthOptions(REDIS_URL) });
  try {
    const keys = await redis.keys(`${REDIS_PREFIX}:*`);
    if (keys.length) await redis.del(...keys);
    console.log(`  removed the scratch collection and ${keys.length} redis keys`);
  } catch (err) {
    console.error(`  could not clean redis keys under ${REDIS_PREFIX}: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    redis.disconnect();
  }
  rmSync(scratch, { recursive: true, force: true });
  // Claude Code keeps the scratch project's transcripts under ~/.claude/projects.
  rmSync(join(homedir(), '.claude', 'projects', work.replace(/[^A-Za-z0-9]/g, '-')), { recursive: true, force: true });
  // The extractor's own headless calls run in the scratch home, so their
  // transcripts land under a second project folder.
  rmSync(join(homedir(), '.claude', 'projects', home.replace(/[^A-Za-z0-9]/g, '-')), { recursive: true, force: true });
}

let crashed = false;
try {
  await main();
} catch (err) {
  crashed = true;
  console.error(`\nthe end-to-end test stopped on an error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
} finally {
  await teardown();
}

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 || crashed ? 1 : 0);
