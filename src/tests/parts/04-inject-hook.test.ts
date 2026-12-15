// The inject hook: where the checkout is, the operator name, parity of the two modes, self-exclusion.
//
// testPipelineSelfExclusion names the transcript.jsonl that the first part writes. With this part run
// alone the file is not there, and the capture hook would queue nothing for that reason too.

import { sessionDirectory } from '../../session-files.js';
import {
  realpathSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { embed } from '../../memory/embeddings.js';
import type { TestKit, HookRun } from '../pipeline.test.js';

// Taken from the kit when the part runs, so the tests below read as they did in pipeline.test.ts.
let INJECT_HOOK: TestKit['INJECT_HOOK'];
let runInjectHook: TestKit['runInjectHook'];
let assert: TestKit['assert'];
let fixtureDir: TestKit['fixtureDir'];
let makeStubDist: TestKit['makeStubDist'];
let startStubGateway: TestKit['startStubGateway'];
let makeGatewayHome: TestKit['makeGatewayHome'];
let FRAMING_PREFIX: TestKit['FRAMING_PREFIX'];
let FRAMING_OK_PREFIX: TestKit['FRAMING_OK_PREFIX'];
let ALLOWED_CATEGORIES: TestKit['ALLOWED_CATEGORIES'];
let CAPTURE_HOOK_SH: TestKit['CAPTURE_HOOK_SH'];
let SANDBOX_HOOK: TestKit['SANDBOX_HOOK'];
let hookEnv: TestKit['hookEnv'];

export default async function (kit: TestKit): Promise<void> {
  ({
    INJECT_HOOK, runInjectHook, assert, fixtureDir, makeStubDist, startStubGateway,
    makeGatewayHome, FRAMING_PREFIX, FRAMING_OK_PREFIX, ALLOWED_CATEGORIES, CAPTURE_HOOK_SH,
    SANDBOX_HOOK, hookEnv,
  } = kit);

  await testRepoLocation();
  await testOperatorName();
  await testInjectHook();
  await testPipelineSelfExclusion();
}

// ── Checkout location: derived from the hook file, never assumed ───

async function testRepoLocation() {
  console.log('\n[repo] Checkout location in remedies and the default dist');

  // realpath: node resolves the main module's symlinks, so the hook reports its
  // real location, and a symlinked temp directory would not match.
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'jarilo-repo-')));
  const home = homedir();
  const display = (p: string) => (p === home || p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p);
  let n = 0;
  const payload = () => ({
    session_id: `repo-loc-${Date.now()}-${n++}`,
    prompt: 'checkout location check',
    cwd: '/tmp',
  });

  // A copy of the hook inside a fake checkout that has no dist. With neither
  // JARILO_DIST nor JARILO_REPO set, the dist it tries to load and the path its
  // remedy names must both come from where the FILE is.
  const runCopyIn = (checkout: string) => {
    mkdirSync(join(checkout, 'src', 'hooks'), { recursive: true });
    const hookCopy = join(checkout, 'src', 'hooks', 'inject-context.mjs');
    writeFileSync(hookCopy, readFileSync(INJECT_HOOK));
    const run = spawnSync('node', [hookCopy, '--mode', 'local'], {
      input: JSON.stringify(payload()),
      encoding: 'utf8',
      env: { ...process.env, ...hookEnv(), TMPDIR: tmp, JARILO_OPERATOR_NAME: '', JARILO_REPO: '', JARILO_DIST: '' },
    });
    return {
      run,
      marker: JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string,
    };
  };

  // The real hook, where it really is, against a dist that does not exist.
  const markerWith = async (env: Record<string, string>): Promise<string> => {
    const run = await runInjectHook('local', payload(), {
      JARILO_DIST: '/nonexistent-dist', TMPDIR: tmp, ...env,
    });
    return JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string;
  };

  try {
    const plain = join(tmp, 'checkout');
    const derived = runCopyIn(plain);
    assert(derived.run.status === 0, 'a hook in a checkout with no dist still exits 0');
    assert(derived.marker.includes(`\`cd ${display(plain)} && npm run build\``),
      `the build remedy names the directory the hook file sits in (got ${JSON.stringify(derived.marker.slice(0, 160))})`);
    assert(derived.run.stderr.includes(join(plain, 'dist')),
      'and the dist it tried to load is that checkout\'s own');

    const spaced = runCopyIn(join(tmp, 'check out'));
    assert(spaced.marker.includes('`cd <the Jarilo checkout on the host> && npm run build`'),
      `a path outside the allowed characters becomes the placeholder, not an escaped path (got ${JSON.stringify(spaced.marker.slice(0, 160))})`);

    assert((await markerWith({ JARILO_REPO: '/srv/jarilo' })).includes('`cd /srv/jarilo && npm run build`'),
      'JARILO_REPO wins over the derived location');
    const hostile = await markerWith({ JARILO_REPO: 'a b; rm -rf' });
    assert(hostile.includes('<the Jarilo checkout on the host>') && !hostile.includes('rm -rf'),
      'a JARILO_REPO outside the allowed characters is ignored, not escaped');

    const realRoot = new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
    const real = await markerWith({ JARILO_REPO: '' });
    assert(real.includes(`\`cd ${display(realRoot)} && npm run build\``),
      `with no JARILO_REPO the real hook names its own checkout, home written as ~ (got ${JSON.stringify(real.slice(0, 160))})`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── Operator name: a setting, with a safe default ──────────────────

async function testOperatorName() {
  console.log('\n[op] Operator name in the unavailability marker');

  const home = process.env.JARILO_HOME!;
  const configPath = join(home, 'config.json');
  const tmp = mkdtempSync(join(tmpdir(), 'jarilo-op-'));
  let n = 0;

  // A local run against a dist that does not exist fails with a build error,
  // which is the cheapest way to get an unavailability marker.
  const markerWith = async (env: Record<string, string>): Promise<string> => {
    const run = await runInjectHook('local', {
      session_id: `op-name-${Date.now()}-${n++}`,
      prompt: 'operator name check',
      cwd: '/tmp',
    }, { JARILO_DIST: '/nonexistent-dist', TMPDIR: tmp, ...env });
    return JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string;
  };

  try {
    rmSync(configPath, { force: true });

    assert((await markerWith({})).includes('Warn the user,'),
      'no setting anywhere: the marker says "the user"');
    assert((await markerWith({ JARILO_OPERATOR_NAME: 'Alex' })).includes('Warn Alex,'),
      'JARILO_OPERATOR_NAME is used');
    assert((await markerWith({ JARILO_OPERATOR_NAME: 'a b; rm -rf' })).includes('Warn the user,'),
      'a name outside the allowed characters is ignored, not escaped');

    mkdirSync(home, { recursive: true });
    writeFileSync(configPath, JSON.stringify({ operatorName: 'Robin' }));
    assert((await markerWith({})).includes('Warn Robin,'),
      'operatorName in $JARILO_HOME/config.json is used when the env var is empty');
    assert((await markerWith({ JARILO_OPERATOR_NAME: 'Alex' })).includes('Warn Alex,'),
      'the env var wins over config.json');

    writeFileSync(configPath, '{ not json');
    assert((await markerWith({})).includes('Warn the user,'),
      'an unparseable config.json falls back to the default');
  } finally {
    rmSync(configPath, { force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function testInjectHook() {
  console.log('\n[15] Inject hook: parity across modes, markers, truncation, fail-open');

  // Local mode reaches the built code through one typed entry,
  // src/hooks/inject-local.ts, so a changed signature underneath it is a compile
  // error there. The hook that calls the entry is still a file TypeScript never
  // sees, and the stub-driven assertions below say nothing about what the real
  // dist holds. So: one smoke check against the real dist, which also pins the
  // worktree rule the hook relies on rather than reimplements.
  const realDist = join(new URL('../../..', import.meta.url).pathname, 'dist');
  if (existsSync(realDist)) {
    const core = await import(join(realDist, 'mcp/server-core.js'));
    const store = await import(join(realDist, 'memory/store.js'));
    const injectMod = await import(join(realDist, 'memory/inject.js'));
    assert(typeof core.projectNameFromPath === 'function', 'dist still exports projectNameFromPath');
    assert(typeof store.ensureCollection === 'function', 'dist still exports ensureCollection');
    assert(typeof injectMod.buildContextWindow === 'function', 'dist still exports buildContextWindow');
    // The one the HOOK calls. It is new in v0.3.6, and a missing export from a
    // dynamic import is `undefined` rather than a link error — so a stale dist
    // became a TypeError at call time, categorised as a store outage, telling
    // the operator to restart Docker for an unbuilt repo.
    assert(typeof injectMod.buildContextBundle === 'function', 'dist still exports buildContextBundle');
    assert(core.projectNameFromPath('/home/ubuntu/jarilo/.claude/worktrees/v0.3.4') === 'jarilo',
      'and the worktree rule the hook borrows still holds in dist');
  } else {
    assert(false, 'dist is built, so the hook has something to import');
  }

  const tmp = join(fixtureDir, 'inject-tmp');
  mkdirSync(tmp, { recursive: true });
  const marker = (sessionId: string) => join(sessionDirectory(tmp).dir, `jarilo-injected-${sessionId}`);

  // One payload, both modes. The prompt is longer than the cap so the same
  // fixture also drives the truncation assertions.
  const prompt = `${'q'.repeat(600)}TAIL`;
  const payload = (sessionId: string) => ({
    session_id: sessionId,
    prompt,
    cwd: '/workspace/storefront',
    transcript_path: '/workspace/.claude/transcript.jsonl',
  });

  // ── the happy path, in both modes ──────────────────────────────────
  const localStub = makeStubDist('stub-dist-ok', 'ok');
  const gateway = await startStubGateway('ok');
  const gatewayHome = makeGatewayHome('gw-home-ok', gateway.url, { project: 'storefront' });

  const runs: Record<string, HookRun> = {
    local: await runInjectHook('local', payload('local-ok-0001'), {
      TMPDIR: tmp, JARILO_DIST: localStub.dist, JARILO_STUB_LOG: localStub.log,
    }),
    gateway: await runInjectHook('gateway', payload('gatew-ok-0001'), {
      TMPDIR: tmp, HOME: gatewayHome,
    }),
  };

  for (const [mode, run] of Object.entries(runs)) {
    assert(run.status === 0, `${mode}: exits 0`);
    assert(run.stdout.length > 0, `${mode}: injects something`);
  }

  // Identical output JSON shape. Parsed and compared structurally, so a
  // divergence in key order or nesting fails here rather than in production.
  const parsed: Record<string, { hookSpecificOutput: { hookEventName: string; additionalContext: string } }> = {};
  for (const [mode, run] of Object.entries(runs)) {
    parsed[mode] = JSON.parse(run.stdout);
    assert(parsed[mode].hookSpecificOutput.hookEventName === 'UserPromptSubmit',
      `${mode}: hookEventName is UserPromptSubmit`);
    assert(parsed[mode].hookSpecificOutput.additionalContext.startsWith(FRAMING_PREFIX),
      `${mode}: context carries the framing line first`);
    assert(Object.keys(parsed[mode]).length === 1
      && JSON.stringify(Object.keys(parsed[mode].hookSpecificOutput).sort())
        === JSON.stringify(['additionalContext', 'hookEventName']),
      `${mode}: exactly the two documented output keys`);
  }

  // Both stubs return the same text, so each mode's output is checked against
  // one computed expectation rather than against the other — comparing the two
  // to each other would pass even if both were wrong in the same way.
  // What is injected is the COMPACT head, with the real path of the full context
  // substituted into both the framing line and the trailing pointer — the full
  // context itself goes to the file, not into the prompt.
  for (const [mode, sessionId] of [['local', 'local-ok-0001'], ['gateway', 'gatew-ok-0001']] as const) {
    const ctx = parsed[mode].hookSpecificOutput.additionalContext;
    const contextPath = `${marker(sessionId)}.context`;

    assert(ctx.startsWith(FRAMING_OK_PREFIX),
      `${mode}: starts with the SUCCESS framing line, not an unavailability marker`);
    assert(ctx.includes(contextPath), `${mode}: the framing names the real path of the full context`);
    assert(!ctx.includes('<full-context-path>'), `${mode}: no placeholder survives into the injection`);
    assert(ctx.includes('STUB COMPACT'), `${mode}: the compact rendering is what got injected`);
    assert(!ctx.includes('STUB CONTEXT'), `${mode}: the full context did NOT go into the prompt`);
    assert(ctx.trimEnd().endsWith(`(compact view — full context: ${contextPath})`),
      `${mode}: the pointer line carries the path too`);

    assert(existsSync(contextPath), `${mode}: the full context was written to that path`);
    assert(readFileSync(contextPath, 'utf8') === 'STUB CONTEXT',
      `${mode}: and the file holds the full context verbatim`);
  }

  // Parity: both modes assemble the same head from the same bundle, and write
  // the same file. Only the paths differ, because the session ids do.
  const headOf = (mode: string, sessionId: string) =>
    parsed[mode].hookSpecificOutput.additionalContext.split(`${marker(sessionId)}.context`).join('<PATH>');
  assert(headOf('local', 'local-ok-0001') === headOf('gateway', 'gatew-ok-0001'),
    'both modes produce byte-identical compact heads (paths normalised)');
  assert(readFileSync(`${marker('local-ok-0001')}.context`, 'utf8')
    === readFileSync(`${marker('gatew-ok-0001')}.context`, 'utf8'),
    'and byte-identical .context files');

  // ── truncation, asserted on what each mode actually sent ───────────
  const localCall = JSON.parse(readFileSync(localStub.log, 'utf8').trim()) as
    { query: string; topK: number; project: string; opts?: { consolidate?: boolean } };
  assert(localCall.query.length === 500, `local: query truncated to 500 chars (got ${localCall.query.length})`);
  assert(!localCall.query.includes('TAIL'), 'local: the tail past the cap is gone');
  assert(localCall.topK === 20, 'local: asks for the same topK memory_load does');
  assert(localCall.project === 'storefront', 'local: project from the cwd');
  assert(localCall.opts?.consolidate === false,
    'local: the hook asks for NO store maintenance — injection runs once per session half');

  const sentArgs = (gateway.requests[0] as {
    params: { name: string; arguments: { currentTask: string; project?: string } };
  }).params;
  assert(sentArgs.name === 'memory_load', 'gateway: calls memory_load');
  assert((sentArgs.arguments as { format?: string }).format === 'bundle',
    'gateway: asks for the bundle format');
  assert(sentArgs.arguments.currentTask.length === 500,
    `gateway: query truncated to 500 chars (got ${sentArgs.arguments.currentTask.length})`);
  assert(!sentArgs.arguments.currentTask.includes('TAIL'), 'gateway: the tail past the cap is gone');
  assert(localCall.query === sentArgs.arguments.currentTask,
    'both modes truncate to exactly the same query');
  assert(sentArgs.arguments.project === 'storefront',
    'gateway: project from the registered header');
  assert(gateway.headers[0]?.['x-jarilo-project'] === 'storefront',
    'gateway: the project also travels as the header every other write uses');
  assert(String(gateway.headers[0]?.accept ?? '').includes('text/event-stream'),
    'gateway: accepts both framings');

  // ── once per session, in both modes ────────────────────────────────
  assert(existsSync(marker('local-ok-0001')) && existsSync(marker('gatew-ok-0001')),
    'both modes leave a marker keyed by session id');

  const second: Record<string, HookRun> = {
    local: await runInjectHook('local', payload('local-ok-0001'), {
      TMPDIR: tmp, JARILO_DIST: localStub.dist, JARILO_STUB_LOG: localStub.log,
    }),
    gateway: await runInjectHook('gateway', payload('gatew-ok-0001'), {
      TMPDIR: tmp, HOME: gatewayHome,
    }),
  };
  for (const [mode, run] of Object.entries(second)) {
    assert(run.stdout === '' && run.status === 0, `${mode}: a second prompt injects nothing, exit 0`);
  }
  assert(readFileSync(localStub.log, 'utf8').trim().split('\n').length === 1,
    'local: the second prompt did not re-fetch');
  assert(gateway.requests.length === 1, 'gateway: the second prompt did not re-fetch');

  await gateway.close();

  // ── the marker is claimed BEFORE the fetch ─────────────────────────
  // A hook whose fetch hangs must still block the next prompt, or a session
  // against a dead store stalls on every message instead of just the first.
  const hangStub = makeStubDist('stub-dist-hang', 'hang');
  const hangSession = 'local-hang-0001';
  // Killed well before the hook's own 20 s race would fire; the race itself is
  // asserted separately below.
  const slow = await runInjectHook('local', payload(hangSession), {
    TMPDIR: tmp, JARILO_DIST: hangStub.dist, JARILO_STUB_LOG: hangStub.log,
  }, 4_000);
  assert(slow.status === null, 'the hanging fetch really was killed, not merely slow');
  assert(slow.stdout === '', 'a killed fetch injects nothing');
  assert(existsSync(marker(hangSession)), 'the marker exists even though the fetch never returned');

  const during = await runInjectHook('local', payload(hangSession), {
    TMPDIR: tmp, JARILO_DIST: hangStub.dist, JARILO_STUB_LOG: hangStub.log,
  });
  assert(during.stdout === '' && during.status === 0,
    'a prompt arriving while the first fetch is still out injects nothing');

  // ── fail-open: every failure is empty stdout, exit 0, one stderr line ──
  const failures: Array<[string, HookRun]> = [];

  const throwStub = makeStubDist('stub-dist-throw', 'throw');
  failures.push(['local store down', await runInjectHook('local', payload('local-thrw-001'), {
    TMPDIR: tmp, JARILO_DIST: throwStub.dist, JARILO_STUB_LOG: throwStub.log,
  })]);

  failures.push(['local dist missing', await runInjectHook('local', payload('local-nods-001'), {
    TMPDIR: tmp, JARILO_DIST: join(fixtureDir, 'no-such-dist'),
  })]);

  for (const behavior of ['unauthorized', 'malformed', 'rpc-error', 'tool-error', 'no-text'] as const) {
    const stub = await startStubGateway(behavior);
    const home = makeGatewayHome(`gw-home-${behavior}`, stub.url, { project: 'storefront' });
    failures.push([`gateway ${behavior}`, await runInjectHook('gateway', payload(`gatew-${behavior.slice(0, 4)}-01`), {
      TMPDIR: tmp, HOME: home,
    })]);
    await stub.close();
  }

  // The one that mattered most. The MCP SDK answers a tool that threw with a
  // SUCCESSFUL JSON-RPC result carrying isError: true, so without the isError
  // check the hook injected "Qdrant unreachable: ECONNREFUSED …" AS the
  // session's memory — and the framing line then told the model not to call
  // memory_load again. Asserted on content, not just on silence.
  const toolErrorRun = failures.find(([label]) => label === 'gateway tool-error')![1];
  assert(!toolErrorRun.stdout.includes('ECONNREFUSED'),
    'a tool-level error is never injected as memory');
  assert(/memory_load failed on the gateway/.test(toolErrorRun.stderr),
    'and it is reported as a failure, naming the tool');

  // With no JARILO_REPO, gateway mode has no checkout to derive — the stores are
  // on the host — so the remedy names a placeholder instead of a container path.
  {
    const stub = await startStubGateway('tool-error');
    const home = makeGatewayHome('gw-home-norepo', stub.url, { project: 'storefront' });
    const run = await runInjectHook('gateway', payload('gatew-nore-001'), {
      TMPDIR: tmp, HOME: home, JARILO_REPO: '',
    });
    await stub.close();
    const marker = JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string;
    assert(marker.includes('`cd <the Jarilo checkout on the host> && docker compose up -d`'),
      `gateway mode without JARILO_REPO names a placeholder, not a path (got ${JSON.stringify(marker.slice(0, 160))})`);
  }

  // A registration that exists but cannot be used is loud, unlike one that was
  // never written at all.
  const corruptHome = join(fixtureDir, 'gw-home-corrupt');
  mkdirSync(corruptHome, { recursive: true });
  writeFileSync(join(corruptHome, '.claude.json'), '{"mcpServers":{"jarilo":{"url":"http://x/mcp"}}}');
  failures.push(['gateway registration without a token', await runInjectHook('gateway', payload('gatew-notk-001'), {
    TMPDIR: tmp, HOME: corruptHome,
  })]);

  const unreadableHome = join(fixtureDir, 'gw-home-unreadable');
  mkdirSync(unreadableHome, { recursive: true });
  writeFileSync(join(unreadableHome, '.claude.json'), 'not json at all');
  failures.push(['gateway unreadable registration', await runInjectHook('gateway', payload('gatew-badj-001'), {
    TMPDIR: tmp, HOME: unreadableHome,
  })]);

  // Nothing listening: port 9 (discard) is reserved and refuses immediately.
  const deadHome = makeGatewayHome('gw-home-dead', 'http://127.0.0.1:9/mcp');
  failures.push(['gateway unreachable', await runInjectHook('gateway', payload('gatew-dead-001'), {
    TMPDIR: tmp, HOME: deadHome,
  })]);

  // v0.3.5 changed this contract deliberately: a CLAIMED session whose fetch
  // fails now announces it in band, because an empty injection was
  // indistinguishable from a session that simply started and left the model to
  // notice an absence. Still exit 0, still one stderr line with the full detail,
  // and still nothing that could block the prompt.
  for (const [label, run] of failures) {
    assert(run.status === 0, `${label}: exit 0`);
    assert(run.stderr.trim().split('\n').filter(Boolean).length === 1,
      `${label}: exactly one stderr line (got ${JSON.stringify(run.stderr.slice(0, 120))})`);

    let marker: string | null = null;
    try {
      marker = (JSON.parse(run.stdout) as typeof parsed[string]).hookSpecificOutput.additionalContext;
    } catch { /* asserted next */ }
    assert(marker !== null, `${label}: the failure is injected as valid hook JSON`);
    assert(marker?.startsWith('[Jarilo memory unavailable — ') === true,
      `${label}: injects the unavailability marker (got ${JSON.stringify((marker ?? run.stdout).slice(0, 80))})`);
    // The CONSTANT half of the marker — true of every failure. The remedy
    // varies by category and is asserted per category further down.
    assert(marker?.includes('Warn the user,') === true,
      `${label}: the marker tells the model to warn the operator (default name)`);
    assert(marker?.includes('{operator}') === false,
      `${label}: no unrendered operator placeholder reaches the marker`);
    assert(marker?.includes('{repo}') === false,
      `${label}: no unrendered repo placeholder reaches the marker`);
    // The success framing forbids calling memory_load again; the failure marker
    // must ask for it. (Both open with "[Jarilo memory", so the substance is
    // which instruction is carried, not which prefix.)
    assert(marker?.includes('Do not call memory_load again') === false,
      `${label}: does not carry the instruction that would forbid the memory_load fallback`);
    assert(marker?.includes('use memory_load as the manual fallback') === true,
      `${label}: asks for memory_load as the fallback instead`);

    // The category is a classification, never the raw error: a message can carry
    // host paths or a stack fragment, and the marker crosses into containers.
    // An exact allowlist, not a regex for the leaks seen so far — a future
    // category forwarding a /workspace path or a statusText would slip a regex.
    const category = (marker ?? '').slice(
      '[Jarilo memory unavailable — '.length,
      (marker ?? '').indexOf('.'),
    );
    assert(
      ALLOWED_CATEGORIES.includes(category) || /^gateway HTTP \d{3}$/.test(category),
      `${label}: category is one of the fixed set (got ${JSON.stringify(category)})`,
    );
  }

  // The categories themselves, per failure shape.
  const categoryOf = (label: string) => {
    const run = failures.find(([l]) => l === label)?.[1];
    const ctx = JSON.parse(run!.stdout).hookSpecificOutput.additionalContext as string;
    return ctx.slice('[Jarilo memory unavailable — '.length, ctx.indexOf('.'));
  };
  assert(categoryOf('gateway unauthorized') === 'gateway HTTP 401',
    `a 401 is reported as such (got ${categoryOf('gateway unauthorized')})`);
  assert(categoryOf('gateway tool-error') === 'store error',
    `a tool-level error is a store error (got ${categoryOf('gateway tool-error')})`);
  assert(categoryOf('gateway no-text') === 'store error',
    `a result with no text part is a malformed answer (got ${categoryOf('gateway no-text')})`);
  assert(categoryOf('local store down') === 'store error',
    `a local throw is a store error (got ${categoryOf('local store down')})`);

  // Each category must carry a remedy that actually fixes ITS fault. One
  // hardcoded "run docker compose" was wrong for three of these, and most
  // wrongly in a container, which has no repo to run it in.
  assert(categoryOf('local dist missing') === 'build error',
    `an unbuilt dist is a build error (got ${categoryOf('local dist missing')})`);
  assert(categoryOf('gateway unreachable') === 'gateway unreachable',
    `a refused connection names the gateway (got ${categoryOf('gateway unreachable')})`);
  assert(categoryOf('gateway registration without a token') === 'registration',
    `an incomplete registration says so (got ${categoryOf('gateway registration without a token')})`);

  const markerFor = (label: string) =>
    JSON.parse(failures.find(([l]) => l === label)![1].stdout).hookSpecificOutput.additionalContext as string;
  assert(/npm run build/.test(markerFor('local dist missing')),
    'a build error tells the operator to build, not to restart Docker');
  assert(/docker compose up -d/.test(markerFor('local store down')),
    'a store error does tell him to restart Docker');
  assert(markerFor('local dist missing').includes('`cd ~/jarilo && npm run build`'),
    'the build remedy names the checkout it was given');
  assert(markerFor('local store down').includes('`cd ~/jarilo && docker compose up -d`'),
    'and so does the store remedy');
  assert(!/docker compose/.test(markerFor('gateway unreachable'))
    && /on the HOST/.test(markerFor('gateway unreachable')),
    'an unreachable gateway does not send a container session to run docker compose');
  assert(/claude mcp add/.test(markerFor('gateway registration without a token')),
    'a bad registration tells him to re-register');

  // Parity on the marker: for a failure BOTH modes can have, the injected text
  // must be byte-identical. 'store error' is that failure — a local throw and a
  // gateway tool error are the same category by design.
  assert(
    JSON.parse(failures.find(([l]) => l === 'local store down')![1].stdout)
      .hookSpecificOutput.additionalContext
    === JSON.parse(failures.find(([l]) => l === 'gateway tool-error')![1].stdout)
      .hookSpecificOutput.additionalContext,
    'both modes produce byte-identical marker text for an equivalent failure',
  );

  // A request-scoped notification arriving after the result must not be mistaken
  // for the answer.
  const chatty = await startStubGateway('notification-after-result');
  const chattyHome = makeGatewayHome('gw-home-chatty', chatty.url, { project: 'storefront' });
  const chattyRun = await runInjectHook('gateway', payload('gatew-chat-001'), {
    TMPDIR: tmp, HOME: chattyHome,
  });
  await chatty.close();
  assert(chattyRun.stdout.includes('STUB CONTEXT'),
    'the result frame is found even when a notification follows it');

  // A successful fetch that found nothing: silent in BOTH modes. The local half
  // is asserted further down with the 'empty' stub dist; this is the gateway
  // half, which used to inject "the memory store could not be reached" at a
  // store that had answered.
  const blank = await startStubGateway('blank-text');
  const blankHome = makeGatewayHome('gw-home-blank', blank.url, { project: 'storefront' });
  const blankRun = await runInjectHook('gateway', payload('gatew-blnk-001'), { TMPDIR: tmp, HOME: blankHome });
  await blank.close();
  assert(blankRun.status === 0 && blankRun.stdout === '',
    'gateway: a successful but blank result injects nothing, exit 0');
  assert(blankRun.stderr === '', 'and says nothing — it is not a failure');

  // A container that was never registered is the normal state, not a fault:
  // silent, and not even a stderr line.
  const bareHome = join(fixtureDir, 'gw-home-bare');
  mkdirSync(bareHome, { recursive: true });
  writeFileSync(join(bareHome, '.claude.json'), '{}');
  const unregistered = await runInjectHook('gateway', payload('gatew-bare-001'), { TMPDIR: tmp, HOME: bareHome });
  assert(unregistered.status === 0 && unregistered.stdout === '' && unregistered.stderr === '',
    'gateway with no registration: silent, exit 0, no diagnostic');

  // An empty context must not become a framing line with nothing behind it.
  const emptyStub = makeStubDist('stub-dist-empty', 'empty');
  const emptyRun = await runInjectHook('local', payload('local-mpty-001'), {
    TMPDIR: tmp, JARILO_DIST: emptyStub.dist, JARILO_STUB_LOG: emptyStub.log,
  });
  assert(emptyRun.stdout === '' && emptyRun.status === 0,
    'an empty context injects nothing rather than a bare framing line');

  // ── a large context must arrive whole ──────────────────────────────
  // process.exit(0) discards whatever libuv still has queued, so before the
  // flush was awaited this truncated mid-string at 256 KB — invalid JSON on the
  // injection channel, with exit 0 hiding it.
  const hugeStub = makeStubDist('stub-dist-huge', 'huge');
  const hugeRun = await runInjectHook('local', payload('local-huge-001'), {
    TMPDIR: tmp, JARILO_DIST: hugeStub.dist, JARILO_STUB_LOG: hugeStub.log,
  });
  assert(hugeRun.status === 0, 'a 400 KB context still exits 0');
  let hugeParsed: { hookSpecificOutput: { additionalContext: string } } | null = null;
  try { hugeParsed = JSON.parse(hugeRun.stdout); } catch { /* asserted below */ }
  assert(hugeParsed !== null, `a 400 KB injection is still valid JSON (got ${hugeRun.stdout.length} bytes)`);
  // Count H only in the body, past the framing line. The framing now embeds the
  // temp path, and `mkdtempSync` draws 6 chars from a 62-char alphabet — so any
  // random `H` in the fixture directory name inflated the count and failed this
  // assertion about 9 % of runs, making a real truncation regression
  // indistinguishable from a flake.
  const hugeBody = (hugeParsed?.hookSpecificOutput.additionalContext ?? '')
    .slice((hugeParsed?.hookSpecificOutput.additionalContext ?? '').indexOf('\n\n') + 2);
  assert((hugeBody.match(/H/g)?.length ?? 0) === 400 * 1024,
    'every byte of the context survived the flush');

  // ── malformed and missing input ────────────────────────────────────
  const badInputs: Array<[string, unknown]> = [
    ['no prompt', { session_id: 'local-nopr-001', cwd: '/workspace' }],
    ['blank prompt', { session_id: 'local-blnk-001', prompt: '   \n ', cwd: '/workspace' }],
    ['no session id', { prompt: 'hello', cwd: '/workspace' }],
    ['path traversal in session id', { session_id: '../../escape', prompt: 'hello', cwd: '/workspace' }],
  ];
  for (const [label, bad] of badInputs) {
    const run = await runInjectHook('local', bad, {
      TMPDIR: tmp, JARILO_DIST: localStub.dist, JARILO_STUB_LOG: localStub.log,
    });
    assert(run.status === 0 && run.stdout === '', `${label}: exit 0, injects nothing`);
  }
  assert(!existsSync(join(tmp, '..', '..', 'escape')) && !existsSync(join(sessionDirectory(tmp).dir, 'jarilo-injected-../../escape')),
    'a session id cannot point the marker outside the temp directory');

  const badMode = await runInjectHook('elsewhere', payload('local-mode-001'), { TMPDIR: tmp });
  assert(badMode.status === 0 && badMode.stdout === '', 'an unknown --mode injects nothing, exit 0');

  // The realistic mis-registration is not a wrong mode but a forgotten flag.
  const noMode = await new Promise<HookRun>((resolve) => {
    const child = spawn('node', [INJECT_HOOK], { env: { ...process.env, ...hookEnv(), TMPDIR: tmp } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (status) => resolve({ stdout: out, stderr: err, status }));
    child.stdin.on('error', () => { /* ignored here */ });
    child.stdin.end(JSON.stringify(payload('local-nomd-001')));
  });
  assert(noMode.status === 0 && noMode.stdout === '', 'no --mode at all injects nothing, exit 0');
  assert(noMode.stderr.trim().split('\n').filter(Boolean).length === 1, 'and says so once');

  // ── the 20 s race, for real, in both modes ─────────────────────────
  // Deliberately not shortened by an env knob: the number in the file is the
  // number the hook ships with, and the property under test is that it fires at
  // all. Both modes are raced CONCURRENTLY so the suite pays the 20 s once
  // rather than twice.
  const raceStub = makeStubDist('stub-dist-race', 'hang');
  const raceGateway = await startStubGateway('hang');
  const raceHome = makeGatewayHome('gw-home-race', raceGateway.url, { project: 'storefront' });

  // Every local stage is hung in the same race. Each run gets its own JARILO_HOME
  // so its audit line can be read in isolation.
  const stageRun = (name: string, behavior: Parameters<typeof makeStubDist>[1]) => {
    const home = join(fixtureDir, `stage-home-${name}`);
    mkdirSync(home, { recursive: true });
    const stub = makeStubDist(`stub-dist-stage-${name}`, behavior);
    const started = Date.now();
    return runInjectHook('local', payload(`local-stage-${name}`), {
      TMPDIR: tmp, JARILO_DIST: stub.dist, JARILO_STUB_LOG: stub.log, JARILO_HOME: home,
    }).then((run) => ({ run, home, elapsed: Date.now() - started }));
  };
  const auditOf = (home: string) => readFileSync(join(home, 'pipeline.log'), 'utf8')
    .split('\n').filter((l) => l.includes('inject status=')).pop() ?? '';
  const injected = (run: HookRun) => JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string;

  const raceStarted = Date.now();
  const [localRace, gatewayRace, hungImport, hungStore, hungEmbed, hungGather, hungAfterEmbed] = await Promise.all([
    runInjectHook('local', payload('local-race-001'), {
      TMPDIR: tmp, JARILO_DIST: raceStub.dist, JARILO_STUB_LOG: raceStub.log,
    }),
    runInjectHook('gateway', payload('gatew-race-001'), { TMPDIR: tmp, HOME: raceHome }),
    stageRun('import', 'hang-import'),
    stageRun('store', 'hang-store'),
    stageRun('embed', 'hang-embed'),
    stageRun('gather', 'hang'),
    stageRun('after-embed', 'hang-after-embed'),
  ]);
  const raceElapsed = Date.now() - raceStarted;
  await raceGateway.close();

  assert(raceElapsed >= 19_000 && raceElapsed < 40_000,
    `fails open at the 20 s bound, not at the hook timeout (${raceElapsed}ms for both modes)`);

  const raceMarkers: Record<string, string> = {};
  for (const [mode, run] of [['local', localRace], ['gateway', gatewayRace]] as const) {
    assert(run.status === 0, `${mode}: a fetch that never resolves still exits 0`);
    // Which bound trips differs by mode and that is fine: local mode has only
    // withTimeout, while gateway mode also carries AbortSignal.timeout at the
    // same 20 s and the signal gets there first ("aborted due to timeout"). The
    // race is belt and braces there — it catches a socket that connects and then
    // says nothing, which the signal alone does not. Either way it is a timeout;
    // only local mode can go on to say where it stalled.
    assert(/exceeded 20000ms|aborted due to timeout/i.test(run.stderr),
      `${mode}: stderr names a timeout (got ${run.stderr.trim().slice(0, 120)})`);
    raceMarkers[mode] = JSON.parse(run.stdout).hookSpecificOutput.additionalContext;
  }
  assert(raceMarkers.local.startsWith('[Jarilo memory unavailable — timeout (gather).'),
    'local: a timeout names the stage that was in flight');
  assert(raceMarkers.gateway.startsWith('[Jarilo memory unavailable — timeout.'),
    'gateway: a timeout stays the bare category — stage names are local-only');
  assert(!/\((import|store|embed|gather)\)/.test(raceMarkers.gateway),
    'gateway: no stage name anywhere in the marker');
  // Parity narrowed by exactly the stage name: strip that one parenthetical and
  // the two modes must still be byte-identical.
  assert(raceMarkers.local.replace('timeout (gather).', 'timeout.') === raceMarkers.gateway,
    'apart from the stage name, both modes inject byte-identical marker text for a timeout');

  // ── each hung stage names itself; completed stages carry their timings ──
  const TIMEOUT_REMEDY_TEXT = 'The memory store did not answer in time; it may be starting up or overloaded.';
  const stageCases: Array<[string, typeof hungImport, RegExp]> = [
    ['import', hungImport, / stage=import$/],
    ['store', hungStore, / stage=store t_import=\d+$/],
    ['embed', hungEmbed, / stage=embed t_import=\d+ t_store=\d+$/],
    ['gather', hungGather, / stage=gather t_import=\d+ t_store=\d+$/],
  ];
  for (const [stage, { run, home, elapsed }, tail] of stageCases) {
    assert(run.status === 0, `stage ${stage}: a hang still exits 0`);
    assert(elapsed >= 19_000, `stage ${stage}: no sub-timeout, the whole 20 s budget was spent (${elapsed}ms)`);
    const marker = injected(run);
    assert(marker.startsWith(`[Jarilo memory unavailable — timeout (${stage}). `),
      `stage ${stage}: the category names the stage (got ${marker.slice(0, 60)})`);
    assert(marker.includes('use memory_load as the manual fallback'),
      `stage ${stage}: the marker keeps its fixed tail`);
    assert(!/\/home\/|\/tmp\/|stub-dist/.test(marker), `stage ${stage}: no path in the marker`);
    assert(marker.includes(TIMEOUT_REMEDY_TEXT) === (stage !== 'embed'),
      `stage ${stage}: ${stage === 'embed' ? 'has its own remedy' : 'keeps the existing timeout remedy'}`);
    const line = auditOf(home);
    assert(line.includes(`status=failed category="timeout (${stage})" `), `stage ${stage}: audited under that category`);
    // Anchored at the end of the new fields: names and milliseconds, nothing else.
    assert(tail.test(line), `stage ${stage}: the audit line ends in the stage and completed timings (got ${line.slice(-60)})`);
  }

  const coldMarker = injected(hungEmbed.run);
  assert(coldMarker.includes('The embedding model was likely cold or unloaded; pin it resident (see README: keep the model loaded).'),
    'timeout (embed) names the cold model and points at the README');
  const registrationMarker = injected(failures.find(([l]) => l === 'gateway registration without a token')![1]);
  assert(Buffer.byteLength(coldMarker) <= Buffer.byteLength(registrationMarker),
    `the longest new marker stays within the longest existing one (${Buffer.byteLength(coldMarker)} vs ${Buffer.byteLength(registrationMarker)} bytes)`);

  // A stall AFTER the first embed is retrieval, not a cold model — the
  // distinction the whole stage split exists to make.
  assert(injected(hungAfterEmbed.run).startsWith('[Jarilo memory unavailable — timeout (gather).'),
    'a hang after the embed finished is a gather timeout');
  assert(/ stage=gather t_import=\d+ t_store=\d+ t_embed=\d+$/.test(auditOf(hungAfterEmbed.home)),
    'and the embed shows up among the completed stages');

  // ── no budget spent, so no race needed ─────────────────────────────
  const quickRun = async (name: string, behavior: Parameters<typeof makeStubDist>[1]) => {
    const result = await stageRun(name, behavior);
    return { ...result, line: auditOf(result.home) };
  };

  const normal = await quickRun('normal', 'ok');
  assert(/ status=ok .* t_import=\d+ t_store=\d+ t_embed=\d+ t_gather=\d+$/.test(normal.line),
    `a normal run's ok line carries all four timings (got ${normal.line.slice(-80)})`);

  // t_gather excludes the embed: four numbers that add up to the fetch, not a
  // stage counted twice. 400 ms of fake embed is far above the rest of the stub.
  const slowRun = await quickRun('slow', 'slow-embed');
  const slowEmbed = Number(/ t_embed=(\d+)/.exec(slowRun.line)?.[1]);
  const slowGather = Number(/ t_gather=(\d+)/.exec(slowRun.line)?.[1]);
  assert(slowEmbed >= 390, `t_embed measures the embed (${slowEmbed}ms of a 400 ms stub)`);
  assert(slowGather < 300, `t_gather excludes it (${slowGather}ms)`);

  // A refused embed is not a timeout, so the category stays what it was — the
  // stage goes to the audit line only, where it says Ollama and not Qdrant.
  const refused = await quickRun('refused', 'embed-refused');
  assert(injected(refused.run).startsWith('[Jarilo memory unavailable — store error.'),
    'a failed embed keeps the store error category');
  assert(/category="store error" .* stage=embed t_import=\d+ t_store=\d+$/.test(refused.line),
    `and is audited at the embed stage (got ${refused.line.slice(-60)})`);

  // Ollama answering with an error is the same failure, but fetch RESOLVES on it.
  const httpError = await quickRun('httperror', 'embed-http-error');
  assert(/category="store error" .* stage=embed t_import=\d+ t_store=\d+$/.test(httpError.line),
    `an embed answered with an HTTP error is audited at the embed stage too (got ${httpError.line.slice(-60)})`);

  const stageHome = join(fixtureDir, 'stage-home-nodist');
  mkdirSync(stageHome, { recursive: true });
  await runInjectHook('local', payload('local-stage-nodist'), {
    TMPDIR: tmp, JARILO_DIST: join(fixtureDir, 'no-such-dist'), JARILO_HOME: stageHome,
  });
  assert(/category="build error" .* stage=import$/.test(auditOf(stageHome)),
    'a build error is audited at the import stage, with nothing completed');

  // The seam under all of the above. The stubs call fetch because the REAL
  // embed() does; this holds it to that. If embed() moved to a client library,
  // every stub-driven stage assertion would stay green while t_embed silently
  // vanished from production and a cold model read as `timeout (gather)`.
  const realFetch = globalThis.fetch;
  const embedRequests: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    embedRequests.push(String(input));
    return new Response(JSON.stringify({ embeddings: [[0.5]] }));
  }) as typeof fetch;
  try {
    await embed('the seam the hook times', 'query');
  } finally {
    globalThis.fetch = realFetch;
  }
  assert(embedRequests.length === 1 && embedRequests[0].includes('/api/embed'),
    `embed() goes through the global fetch to /api/embed, which is what the hook watches (got ${embedRequests})`);
}

// ── Test 16: JARILO_PIPELINE=1 short-circuits all three hooks ───────

/**
 * The extractor's own `claude -p` calls run hooks like any other session.
 * Without this guard each extraction prompt would arrive with the memory
 * context prepended — and a consolidation run per LLM call — while SessionEnd
 * would queue the extractor's session and spawn an extractor to extract
 * memories from the act of extracting memories.
 */
async function testPipelineSelfExclusion() {
  console.log('\n[16] JARILO_PIPELINE=1 short-circuits every hook');

  const home = join(fixtureDir, 'pipeline-guard-home');
  const tmp = join(fixtureDir, 'pipeline-guard-tmp');
  mkdirSync(join(home, 'queue'), { recursive: true });
  mkdirSync(tmp, { recursive: true });

  const sessionId = 'pipeguard-0001';
  const payload = JSON.stringify({
    session_id: sessionId,
    transcript_path: join(fixtureDir, 'transcript.jsonl'),
    cwd: '/home/ubuntu/jarilo',
    prompt: 'extract facts from the following transcript',
  });

  const env = { ...process.env, ...hookEnv(), JARILO_PIPELINE: '1', JARILO_HOME: home, TMPDIR: tmp };

  // The host capture hook.
  const capture = spawnSync('bash', [CAPTURE_HOOK_SH], { input: payload, encoding: 'utf8', env, timeout: 20_000 });
  assert(capture.status === 0, 'capture-session.sh: exit 0');
  assert(capture.stdout === '', 'capture-session.sh: no stdout');
  assert(!existsSync(join(home, 'queue', `${sessionId}.json`)),
    'capture-session.sh: no queue entry for a pipeline session');
  assert(!existsSync(join(home, 'state', `${sessionId}.json`)),
    'capture-session.sh: no state file for a pipeline session');

  // The container capture hook.
  const sandbox = spawnSync('node', [SANDBOX_HOOK], { input: payload, encoding: 'utf8', env, timeout: 20_000 });
  assert(sandbox.status === 0 && sandbox.stdout === '', 'sandbox-capture.mjs: exit 0, no stdout');

  // The inject hook, in both modes. Both are pointed at stubs that WOULD answer
  // — a working stub dist and a live stub gateway — so empty output is caused by
  // the guard and not by a fetch that was going to fail anyway. The marker
  // assertion below is the load-bearing one either way: it is the only thing a
  // fetch failure could not also produce.
  const guardStub = makeStubDist('stub-dist-guard', 'ok');
  const guardGateway = await startStubGateway('ok');
  const guardHome = makeGatewayHome('gw-home-guard', guardGateway.url, { project: 'storefront' });
  for (const mode of ['local', 'gateway']) {
    const run = await runInjectHook(mode, JSON.parse(payload), {
      ...env, JARILO_DIST: guardStub.dist, JARILO_STUB_LOG: guardStub.log, HOME: guardHome,
    });
    assert(run.status === 0 && run.stdout === '', `inject-context.mjs --mode ${mode}: exit 0, no injection`);
  }
  assert(guardGateway.requests.length === 0, 'the guarded hook never reached the gateway at all');
  await guardGateway.close();
  assert(!existsSync(join(sessionDirectory(tmp).dir, `jarilo-injected-${sessionId}`)),
    'inject-context.mjs: a pipeline session is not even marked');

  // The guards must drain stdin before exiting. In a pipeline session the
  // UserPromptSubmit payload IS the extraction prompt — a sliced transcript,
  // routinely past the 64 KB pipe buffer — so a guard that returned before
  // reading handed the extractor EPIPE on every single LLM call. That would have
  // traded a polluted extraction prompt for a broken extractor.
  const bigPayload = {
    session_id: 'pipeguard-0002',
    transcript_path: join(fixtureDir, 'transcript.jsonl'),
    cwd: '/home/ubuntu/jarilo',
    prompt: `extract facts from the following transcript:\n${'t'.repeat(2 * 1024 * 1024)}`,
  };
  const drained = await runInjectHook('local', bigPayload, {
    ...env, JARILO_DIST: guardStub.dist, JARILO_STUB_LOG: guardStub.log,
  });
  assert(drained.stdinError === undefined,
    `a guarded hook drains a 2 MB payload without EPIPE (got ${drained.stdinError})`);
  assert(drained.status === 0 && drained.stdout === '', 'and still injects nothing, exit 0');

  // And the guard is what is doing it: the same payload without the env var
  // does reach the store.
  const unguarded = spawnSync('node', [INJECT_HOOK, '--mode', 'local'], {
    input: payload,
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      ...process.env,
      ...hookEnv(),
      JARILO_HOME: home,
      TMPDIR: tmp,
      JARILO_DIST: makeStubDist('stub-dist-unguarded', 'ok').dist,
      JARILO_STUB_LOG: join(fixtureDir, 'unguarded.log'),
    },
  });
  assert(unguarded.stdout.includes('additionalContext'),
    'without JARILO_PIPELINE the same payload does inject — the guard is the cause');
}
