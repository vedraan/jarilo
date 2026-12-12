// The capture side's plumbing: the headless call, project precedence, state files, ingest.

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, realpathSync, utimesSync, readdirSync,
} from 'node:fs';
import { projectNameFromPath, resolveProject } from '../../mcp/server-core.js';
import { isMain } from '../../is-main.js';
import { storeEpisode, searchByEmbedding } from '../../memory/store.js';
import { embed } from '../../memory/embeddings.js';
import { arbitrate } from '../../pipeline/extract.js';
import {
  sanitizeSessionId, sanitizeProject, MAX_MCP_BODY_BYTES, MAX_INGEST_BODY_BYTES, ingestTranscript,
} from '../../mcp/gateway-ingest.js';
import type { TestKit } from '../pipeline.test.js';

// Taken from the kit when the part runs, so the tests below read as they did in pipeline.test.ts.
let CAPTURE_HOOK_SH: TestKit['CAPTURE_HOOK_SH'];
let fixtureDir: TestKit['fixtureDir'];
let assert: TestKit['assert'];
let writeFixture: TestKit['writeFixture'];
let qdrant: TestKit['qdrant'];
let TEST_COLLECTION: TestKit['TEST_COLLECTION'];
let suiteUrl: TestKit['suiteUrl'];
let hookEnv: TestKit['hookEnv'];
let childEnv: TestKit['childEnv'];

export default async function (kit: TestKit): Promise<void> {
  ({
    CAPTURE_HOOK_SH, fixtureDir, assert, writeFixture, qdrant, TEST_COLLECTION, suiteUrl,
    hookEnv, childEnv,
  } = kit);

  testCaptureHookNoTranscript();
  testResolveProject();
  testExtractTimeout();
  testHeadlessCwd();
  testIsMain();
  await testArbitrationExcludesEpisodes();
  testStatePruning();
  testGatewaySanitizers();
  testIngestTranscript();
}

// ── Test 8d: a session that wrote no transcript is not a failure ────

function testCaptureHookNoTranscript() {
  console.log('\n[8d] The capture hook does not queue a session that wrote no transcript');

  const home = process.env.JARILO_HOME!;
  const run = spawnSync('bash', [CAPTURE_HOOK_SH], {
    input: JSON.stringify({
      session_id: 'notranscript-0001',
      transcript_path: join(fixtureDir, 'never-written.jsonl'),
      cwd: '/home/ubuntu/demo',
    }),
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, ...hookEnv(), JARILO_EXTRACTOR: '/nonexistent/extract.js' },
  });
  assert(run.status === 0, `the hook exits 0 (got ${run.status})`);
  assert(!existsSync(join(home, 'queue', 'notranscript-0001.json')),
    'no queue entry is written for a transcript that does not exist');
  const logged = readFileSync(join(home, 'pipeline.log'), 'utf8');
  assert(logged.includes('skipped: no transcript file session=notranscript-0001'), 'the skip is recorded as a skip');
  assert(!/session=notranscript-0001 status=failed/.test(logged), 'and not as a failed run');
}

// ── Test 8b: resolveProject precedence ─────────────────────────────

/**
 * The gateway half runs in a child process: `IS_GATEWAY` is read once at module
 * load, so gateway and stdio behavior cannot both be exercised in one process.
 * The child imports the same source file this suite does.
 */
function testResolveProject() {
  console.log('\n[8b] resolveProject precedence');

  // ── stdio mode (this process). `defaultProject` is never set on that path,
  // and must not displace the CWD if something passes one anyway — that is
  // what keeps stdio behavior identical to before the header existed.
  const cwdName = projectNameFromPath(process.cwd());
  assert(resolveProject('webapp', undefined) === 'webapp',
    'stdio: explicit param wins');
  assert(resolveProject('webapp', 'storefront') === 'webapp',
    'stdio: explicit param beats defaultProject');
  assert(resolveProject(undefined, undefined) === cwdName,
    `stdio: falls back to CWD (${cwdName})`);
  assert(resolveProject(undefined, 'storefront') === cwdName,
    'stdio: defaultProject does not displace the CWD');

  // ── gateway mode (child process with JARILO_GATEWAY=1).
  // `.mts`, not `.ts`: the probe lives in a tmp dir with no package.json above
  // it, so tsx would otherwise transform it as CJS and reject the top-level
  // await.
  const probe = join(fixtureDir, 'resolve-probe.mts');
  const coreUrl = new URL('../../mcp/server-core.ts', import.meta.url).href;
  writeFileSync(probe, [
    `const { resolveProject } = await import(${JSON.stringify(coreUrl)});`,
    'console.log(JSON.stringify({',
    "  explicitOverHeader: resolveProject('webapp', 'storefront'),",
    "  headerOverUnknown: resolveProject(undefined, 'storefront'),",
    '  neither: resolveProject(undefined, undefined),',
    "  explicitOnly: resolveProject('webapp', undefined),",
    '}));',
    '',
  ].join('\n'));

  const run = spawnSync('npx', ['tsx', probe], {
    encoding: 'utf8',
    // The child imports server-core, which pulls in store.ts and redis.ts.
    // Those are lazy today so it exits on its own; the day one of them opens a
    // connection at module load, this must fail rather than hang the suite.
    timeout: 60_000,
    env: { ...process.env, ...childEnv(), JARILO_GATEWAY: '1' },
  });

  if (run.status !== 0) {
    assert(false, `gateway probe exits cleanly (status ${run.status}: ${run.stderr?.slice(0, 300)})`);
    return;
  }

  const out = JSON.parse(run.stdout.trim().split('\n').pop()!) as Record<string, string>;
  assert(out.explicitOverHeader === 'webapp', 'gateway: explicit param beats the header');
  assert(out.headerOverUnknown === 'storefront', 'gateway: header beats unknown');
  assert(out.neither === 'unknown', 'gateway: no signal at all leaves it unknown');
  assert(out.explicitOnly === 'webapp', 'gateway: explicit param with no header');
}

// ── Test 9: headless call timeout ──────────────────────────────────

/**
 * Runs the real extractor CLI in a child process with a wedged JARILO_EXTRACT_CMD
 * and a short JARILO_EXTRACT_TIMEOUT_MS.
 *
 * A child process rather than an in-process call, because the timeout and the
 * command override are read at module load — and because the property that
 * matters is not just "the promise rejects" but "the run fails and the queue
 * entry survives for the sweep", which only the CLI path exercises.
 */
function testExtractTimeout() {
  console.log('\n[9] Headless call timeout');

  const transcript = writeFixture('timeout.jsonl', [
    { type: 'user', message: { role: 'user', content: 'A session long enough not to be trivial.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it.' }] } },
    { type: 'user', message: { role: 'user', content: 'Any progress?' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Yes, done.' }] } },
    { type: 'user', message: { role: 'user', content: 'Good.' } },
  ]);

  const sessionId = 'timeout-test';
  const queueDir = join(process.env.JARILO_HOME!, 'queue');
  mkdirSync(queueDir, { recursive: true });
  const queueFile = join(queueDir, `${sessionId}.json`);
  writeFileSync(queueFile, JSON.stringify({
    sessionId,
    transcriptPath: transcript,
    cwd: '/home/ubuntu/test',
    project: 'test',
    enqueuedAt: new Date().toISOString(),
  }));

  const started = Date.now();
  const run = spawnSync('npx', ['tsx', 'src/pipeline/extract.ts', '--session', sessionId], {
    env: {
      ...process.env,
      ...childEnv(),
      JARILO_EXTRACT_CMD: 'sleep 30',
      JARILO_EXTRACT_TIMEOUT_MS: '800',
      JARILO_LOG_LEVEL: 'error',
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const elapsed = Date.now() - started;

  assert(run.status !== 0, `a timed-out extraction exits non-zero (got ${run.status})`);
  assert(elapsed < 25_000, `killed well before the wedged child would finish (${elapsed}ms, child sleeps 30s)`);

  // The whole point: the session is not lost.
  assert(existsSync(queueFile), 'the queue entry survives a timeout, for --sweep to retry');

  const pipelineLog = readFileSync(join(process.env.JARILO_HOME!, 'pipeline.log'), 'utf8');
  const line = pipelineLog.split('\n').filter((l) => l.includes(sessionId)).pop() ?? '';
  assert(/status=failed/.test(line), `failure recorded in pipeline.log (got: ${line.slice(0, 120)})`);
  assert(/JARILO_EXTRACT_TIMEOUT_MS/.test(line), 'the log line names the timeout as the cause');

  rmSync(queueFile, { force: true });
}

// ── Test 9b: headless calls do not inherit the extractor's directory ──

function testHeadlessCwd() {
  console.log('\n[9b] Headless calls start in $JARILO_HOME');

  const transcript = writeFixture('headless-cwd.jsonl', [
    { type: 'user', message: { role: 'user', content: 'A session long enough not to be trivial.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it.' }] } },
    { type: 'user', message: { role: 'user', content: 'Any progress?' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Yes, done.' }] } },
    { type: 'user', message: { role: 'user', content: 'Good.' } },
  ]);

  const sessionId = 'headless-cwd-test';
  const queueDir = join(process.env.JARILO_HOME!, 'queue');
  mkdirSync(queueDir, { recursive: true });
  const queueFile = join(queueDir, `${sessionId}.json`);
  writeFileSync(queueFile, JSON.stringify({
    sessionId,
    transcriptPath: transcript,
    cwd: '/home/ubuntu/test',
    project: 'test',
    enqueuedAt: new Date().toISOString(),
  }));

  // Stands in for `claude -p`: records where it was started, then fails, which
  // is all this test needs from it.
  const probe = join(fixtureDir, 'headless-cwd.txt');
  const fake = join(fixtureDir, 'fake-headless.sh');
  writeFileSync(fake, '#!/bin/sh\npwd > "$JARILO_CWD_PROBE"\nprintf \'%s\' "${JARILO_GATEWAY_TOKEN:-absent}" > "$JARILO_CWD_PROBE.token"\nexit 3\n', { mode: 0o755 });

  const run = spawnSync('npx', ['tsx', 'src/pipeline/extract.ts', '--session', sessionId], {
    env: {
      ...process.env,
      ...childEnv(),
      JARILO_EXTRACT_CMD: fake,
      JARILO_CWD_PROBE: probe,
      // What an extractor started by the gateway inherits.
      JARILO_GATEWAY_TOKEN: 'a-token-the-model-has-no-use-for',
      JARILO_LOG_LEVEL: 'error',
    },
    encoding: 'utf8',
    timeout: 60_000,
  });

  assert(run.status !== 0 && existsSync(queueFile), 'the stand-in fails the run, and the queue entry survives');
  const where = existsSync(probe) ? readFileSync(probe, 'utf8').trim() : '(the headless command never ran)';
  assert(where === realpathSync(process.env.JARILO_HOME!),
    `the headless command starts in $JARILO_HOME, not where the extractor was started (got ${where})`);

  // The real command, not the stand-in: it must ask for no transcript.
  const extractSource = readFileSync(new URL('../../pipeline/extract.ts', import.meta.url).pathname, 'utf8');
  assert(/'claude', '-p',[^\n]*'--no-session-persistence'/.test(extractSource),
    'the headless model call asks Claude Code not to persist a transcript of the conversation');
  assert(extractSource.includes(`'--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'`),
    'and to start no MCP server: none of the servers the operator has registered runs for an extraction call');
  const tokenSeen = existsSync(`${probe}.token`) ? readFileSync(`${probe}.token`, 'utf8') : '(the headless command never ran)';
  assert(tokenSeen === 'absent', `the gateway's bearer token is not in the environment of the model's process (got ${tokenSeen})`);

  rmSync(queueFile, { force: true });
}

// ── Test 9c: a module that is also a CLI never starts it on import ──

function testIsMain() {
  console.log('\n[9c] isMain: run, or imported?');

  const extractUrl = new URL('../../pipeline/extract.ts', import.meta.url);
  assert(isMain(suiteUrl), 'the script node was started with is main');

  const saved = process.argv[1];
  try {
    // The old check was `process.argv[1]?.includes('extract')`, true for ANY
    // script under a path with "extract" in it — a worktree named
    // t06-extractor-cwd started the pipeline CLI when the suite imported it.
    process.argv[1] = '/somewhere/extract-tools/another-script.js';
    assert(!isMain(extractUrl.href), 'a script that merely has "extract" in its path does not make extract.ts main');
    process.argv[1] = extractUrl.pathname;
    assert(isMain(extractUrl.href), 'extract.ts started directly is main');
  } finally {
    process.argv[1] = saved;
  }

  const uses = (file: string) =>
    readFileSync(new URL(file, import.meta.url).pathname, 'utf8').includes('const invokedDirectly = isMain(import.meta.url);');
  assert(uses('../../pipeline/extract.ts') && uses('../../ops/backup.ts'),
    'both CLI modules decide it with isMain, not with a substring of argv[1]');
}

// ── Test 10: arbitration never targets an episode ──────────────────

async function testArbitrationExcludesEpisodes() {
  console.log('\n[10] Arbitration neighbours exclude episodes');

  const subject = 'The zephyr scheduler batches jobs into 200ms windows.';

  // An episode whose text is nearly identical to the candidate, so it would be
  // the single closest neighbour if kinds were not filtered.
  const episode = await storeEpisode({
    sessionId: 'ep-session',
    summary: subject,
    keyDecisions: [],
    newFacts: [],
    memoryIds: [],
    sentiment: 'neutral',
    importance: 0.9,
  });

  // A legacy fact with NO `kind` field, written the way pre-v0.3 memories were.
  // It must still be offered as a neighbour: a positive kind:'fact' filter would
  // hide it, and a fact that cannot be seen gets duplicated rather than updated.
  const legacyId = '11111111-2222-4333-8444-555555555555';
  const legacyContent = 'The zephyr scheduler batches jobs, window size unconfirmed.';
  await qdrant.upsert(TEST_COLLECTION, {
    wait: true,
    points: [{
      id: legacyId,
      vector: await embed(legacyContent, 'document'),
      payload: {
        content: legacyContent,
        tier: 'mid',
        importance: 0.6,
        createdAt: new Date().toISOString(),
        lastAccessed: new Date().toISOString(),
        accessCount: 0,
        tags: ['project:test'],
        sessionId: 'legacy',
        supersedes: [],
        confidence: 0.8,
        // deliberately no `kind` key
      },
    }],
  });

  // Confirm the episode really is the nearest thing, unfiltered — otherwise this
  // test would pass for the wrong reason.
  const unfiltered = await searchByEmbedding(await embed(subject, 'document'), 5, 0.0);
  assert(unfiltered.some((r) => r.memory.id === episode.id),
    'unfiltered search does surface the episode (test premise holds)');

  let seenNeighborIds: string[] = [];
  const { counts } = await arbitrate(
    [{ content: subject, tier: 'mid', tags: ['project:test'], importance: 0.7 }],
    async (prompt: string) => {
      seenNeighborIds = [...prompt.matchAll(/id: ([0-9a-f-]{36})/g)].map((m) => m[1]);
      // Try to target the episode anyway; it must be refused.
      return [{ index: 0, action: 'DELETE' as const, targetId: episode.id }];
    },
  );

  assert(!seenNeighborIds.includes(episode.id), 'the episode is not offered as an arbitration neighbour');
  assert(seenNeighborIds.includes(legacyId), 'a legacy fact with no `kind` field IS still offered');

  // A DELETE naming something never offered falls back to ADD, and the episode
  // must be untouched.
  assert(counts.delete === 0, `no DELETE applied to an unoffered target (got ${counts.delete})`);
  assert(counts.add === 1, `refused DELETE downgraded to ADD (got add=${counts.add})`);

  const epAfter = (await qdrant.retrieve(TEST_COLLECTION, { ids: [episode.id], with_payload: true }))[0]
    .payload as Record<string, unknown>;
  assert(epAfter.confidence !== 0, 'the episode was not invalidated');
  assert(epAfter.invalidatedAt === null || epAfter.invalidatedAt === undefined,
    'the episode has no invalidatedAt stamp');

  await qdrant.delete(TEST_COLLECTION, { points: [episode.id, legacyId], wait: true });
}

// ── Test 12: sweep prunes stale state files ────────────────────────

function testStatePruning() {
  console.log('\n[12] Sweep prunes old state files');

  const stateDir = join(process.env.JARILO_HOME!, 'state');
  mkdirSync(stateDir, { recursive: true });

  const write = (name: string, ageDays: number) => {
    const path = join(stateDir, name);
    writeFileSync(path, JSON.stringify({ lastProcessedLine: 10, completedAt: new Date().toISOString() }));
    const when = new Date(Date.now() - ageDays * 86_400_000);
    utimesSync(path, when, when);
    return path;
  };

  const ancient = write('ancient-session.json', 90);
  const justOver = write('just-over-session.json', 31);
  const justUnder = write('just-under-session.json', 29);
  const fresh = write('fresh-session.json', 0);

  // Transcripts uploaded through the gateway are COPIES the gateway made, and a
  // successful run deletes only the queue entry — so they need the same
  // retention sweep or the directory grows by one file per sandbox session,
  // forever, at up to 25 MB each.
  const ingestDir = join(process.env.JARILO_HOME!, 'ingest');
  mkdirSync(ingestDir, { recursive: true });
  const writeIngest = (name: string, ageDays: number) => {
    const path = join(ingestDir, name);
    writeFileSync(path, '{"type":"user","message":{"role":"user","content":"x"}}\n');
    const when = new Date(Date.now() - ageDays * 86_400_000);
    utimesSync(path, when, when);
    return path;
  };
  const oldIngest = writeIngest('prune-old-session.jsonl', 90);
  const freshIngest = writeIngest('prune-fresh-session.jsonl', 0);

  // --sweep with an empty queue does nothing but housekeeping.
  const run = spawnSync('npx', ['tsx', 'src/pipeline/extract.ts', '--sweep'], {
    env: { ...process.env, ...childEnv(), JARILO_LOG_LEVEL: 'error' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert(run.status === 0, `--sweep exits cleanly (got ${run.status})`);

  assert(!existsSync(ancient), 'a 90-day-old state file is pruned');
  assert(!existsSync(justOver), 'a 31-day-old state file is pruned');
  assert(existsSync(justUnder), 'a 29-day-old state file is kept');
  assert(existsSync(fresh), 'a fresh state file is kept');

  assert(!existsSync(oldIngest), 'a 90-day-old ingested transcript is pruned');
  assert(existsSync(freshIngest), 'a fresh ingested transcript is kept');

  rmSync(justUnder, { force: true });
  rmSync(fresh, { force: true });
  rmSync(freshIngest, { force: true });
}

// ── Test 13: gateway ingest ────────────────────────────────────────

function testGatewaySanitizers() {
  console.log('\n[13] Gateway ingest sanitizers');

  // Session ids become filenames in two directories, so the only interesting
  // question is what CANNOT get through.
  assert(sanitizeSessionId('01997e2c-8a1d-7f3b-9c44-2f1e5d6a7b8c') !== null,
    'a real Claude Code session UUID is accepted');
  assert(sanitizeSessionId('abcd1234') === 'abcd1234', 'an 8-char id is accepted (floor)');
  assert(sanitizeSessionId('abcd123') === null, 'a 7-char id is rejected (below floor)');
  assert(sanitizeSessionId('') === null, 'empty is rejected');
  assert(sanitizeSessionId('../../etc/passwd') === null, 'path traversal is rejected');
  assert(sanitizeSessionId('..') === null, 'bare .. is rejected');
  assert(sanitizeSessionId('sess/ion-id') === null, 'a path separator is rejected');
  assert(sanitizeSessionId('session..id') === null, 'a dot is rejected at all (no .. anywhere)');
  assert(sanitizeSessionId('a'.repeat(65)) === null, 'oversize is rejected (65 chars)');
  assert(sanitizeSessionId('a'.repeat(64)) !== null, 'exactly 64 chars is accepted (ceiling)');
  assert(sanitizeSessionId(undefined) === null, 'a missing value is rejected');
  assert(sanitizeSessionId(['a', 'b']) === null, 'a repeated header (array) is rejected');

  assert(sanitizeProject('storefront') === 'storefront', 'a plain project name is accepted');
  assert(sanitizeProject('jarilo.v2_x-1') === 'jarilo.v2_x-1', 'dots, underscores and dashes are fine');
  assert(sanitizeProject('') === null, 'empty project is rejected');
  assert(sanitizeProject('../other') === null, 'project path traversal is rejected');
  assert(sanitizeProject('a/b') === null, 'a project separator is rejected');
  assert(sanitizeProject('proj ect') === null, 'a space is rejected');
  assert(sanitizeProject('a'.repeat(65)) === null, 'oversize project is rejected');
  assert(sanitizeProject(42) === null, 'a non-string is rejected');

  // The per-route body caps. Pinned here because http-server.ts runs main() at
  // import and cannot be tested directly — without this, silently swapping the
  // two constants would ship with every test green.
  assert(MAX_MCP_BODY_BYTES === 1_000_000, `/mcp cap is 1 MB (got ${MAX_MCP_BODY_BYTES})`);
  assert(MAX_INGEST_BODY_BYTES === 25_000_000, `/ingest cap is 25 MB (got ${MAX_INGEST_BODY_BYTES})`);
  assert(MAX_INGEST_BODY_BYTES > MAX_MCP_BODY_BYTES,
    'the ingest cap is the larger of the two — transcripts are routinely past the mcp cap');
}

function testIngestTranscript() {
  console.log('\n[14] ingestTranscript writes what the extractor consumes');

  const home = process.env.JARILO_HOME!;
  const sessionId = 'ingest-test-0001';
  const first = '{"type":"user","message":{"role":"user","content":"hello"}}\n';

  const { transcriptPath } = ingestTranscript(sessionId, 'storefront', first);

  assert(transcriptPath === join(home, 'ingest', `${sessionId}.jsonl`),
    'transcript lands in $JARILO_HOME/ingest/<session>.jsonl');
  assert(readFileSync(transcriptPath, 'utf8') === first, 'body written verbatim');

  const entryPath = join(home, 'queue', `${sessionId}.json`);
  const entry = JSON.parse(readFileSync(entryPath, 'utf8')) as Record<string, string>;
  assert(entry.sessionId === sessionId, 'queue entry carries the session id');
  assert(entry.transcriptPath === transcriptPath, 'queue entry points at the transcript');
  assert(entry.project === 'storefront', 'queue entry carries the project');
  assert(entry.cwd === 'gateway:storefront', 'cwd is the informational gateway marker');
  assert(!Number.isNaN(Date.parse(entry.enqueuedAt)), 'enqueuedAt is a parseable timestamp');

  // The shape must match what the host-side hook writes, or the extractor will
  // read one of the two wrong.
  assert(
    JSON.stringify(Object.keys(entry).sort()) ===
      JSON.stringify(['cwd', 'enqueuedAt', 'project', 'sessionId', 'transcriptPath']),
    'queue entry has exactly the fields QueueEntry declares',
  );

  // Overwrite, not append: PreCompact posts a prefix, SessionEnd posts the
  // whole file. Appending would duplicate every turn before the compact.
  const second = first + '{"type":"assistant","message":{"role":"assistant","content":[]}}\n';
  ingestTranscript(sessionId, 'storefront', second);
  assert(readFileSync(transcriptPath, 'utf8') === second,
    're-posting overwrites the transcript rather than appending');

  // Write-then-rename: an extractor already reading the file must keep the
  // bytes it opened rather than watching them truncate underneath it. The
  // observable guarantee is that the path never exists in a partial state and
  // no .tmp file is left behind.
  assert(
    !readdirSync(join(home, 'ingest')).some((n) => n.endsWith('.tmp')),
    'no temporary file is left behind by the rename',
  );
  const openedBefore = readFileSync(transcriptPath, 'utf8');
  ingestTranscript(sessionId, 'storefront', first);
  assert(openedBefore === second, 'the previously read content was never truncated in place');
  assert(readFileSync(transcriptPath, 'utf8') === first, 'the newest post is what the path now resolves to');
  ingestTranscript(sessionId, 'storefront', second);

  const audit = readFileSync(join(home, 'pipeline.log'), 'utf8')
    .split('\n')
    .filter((l) => l.includes(`ingest session=${sessionId}`));
  assert(audit.length === 4, `every ingest is audited (got ${audit.length})`);
  assert(audit[1].includes('project=storefront'), 'audit line names the project');
  assert(audit[1].includes(`bytes=${Buffer.byteLength(second)}`), 'audit line records the byte count');

  rmSync(entryPath, { force: true });
  rmSync(transcriptPath, { force: true });
}
