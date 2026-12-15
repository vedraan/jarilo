// The injection marker's life cycle, and the two renderings of one context.

import { sessionDirectory } from '../../session-files.js';
import { join, basename } from 'node:path';
import {
  mkdirSync, writeFileSync, existsSync, rmSync, utimesSync, statSync, readFileSync, readdirSync,
} from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { storeMemory, storeEpisode, touchMemory } from '../../memory/store.js';
import { createOrUpdateGoal } from '../../memory/goals.js';
import { buildContextWindow, buildContextBundle, COMPACT_PATH_PLACEHOLDER } from '../../memory/inject.js';
import type { TestKit } from '../pipeline.test.js';

// Taken from the kit when the part runs, so the tests below read as they did in pipeline.test.ts.
let fixtureDir: TestKit['fixtureDir'];
let makeStubDist: TestKit['makeStubDist'];
let CAPTURE_HOOK_SH: TestKit['CAPTURE_HOOK_SH'];
let SANDBOX_HOOK: TestKit['SANDBOX_HOOK'];
let assert: TestKit['assert'];
let runInjectHook: TestKit['runInjectHook'];
let qdrant: TestKit['qdrant'];
let TEST_COLLECTION: TestKit['TEST_COLLECTION'];
let INJECT_HOOK: TestKit['INJECT_HOOK'];
let startStubGateway: TestKit['startStubGateway'];
let makeGatewayHome: TestKit['makeGatewayHome'];
let hookEnv: TestKit['hookEnv'];
let childEnv: TestKit['childEnv'];

export default async function (kit: TestKit): Promise<void> {
  ({
    fixtureDir, makeStubDist, CAPTURE_HOOK_SH, SANDBOX_HOOK, assert, runInjectHook, qdrant,
    TEST_COLLECTION, INJECT_HOOK, startStubGateway, makeGatewayHome, hookEnv, childEnv,
  } = kit);

  await testMarkerLifecycle();
  await testRenderIdentity();
  await testCompactRendering();
  await testConsolidateFlag();
  await testContextFile();
  await testReviewRegressions();
}

// ── Test 18: marker lifecycle — release, TTL reclaim, sweep ─────────

/**
 * v0.3.4 claimed the marker once and never let it go, so the two events that
 * destroy the injected context also destroyed any way of getting it back: the
 * half of a session after a compaction ran with no memory, and a `--resume`
 * reuses the session id so it never re-injected either. Three mechanisms now
 * give memory a way back, and each is checked here against the real hooks.
 */
async function testMarkerLifecycle() {
  console.log('\n[18] Marker lifecycle: released at compaction and session end, TTL, sweep');

  const tmp = join(fixtureDir, 'lifecycle-tmp');
  const home = join(fixtureDir, 'lifecycle-home');
  mkdirSync(join(home, 'queue'), { recursive: true });
  mkdirSync(tmp, { recursive: true });
  const marker = (sessionId: string) => join(sessionDirectory(tmp).dir, `jarilo-injected-${sessionId}`);

  const okStub = makeStubDist('stub-dist-lifecycle', 'ok');
  const env = {
    ...hookEnv(),
    TMPDIR: tmp,
    JARILO_HOME: home,
    JARILO_DIST: okStub.dist,
    JARILO_STUB_LOG: okStub.log,
    JARILO_EXTRACTOR: '/nonexistent/extract.js',
  };

  const capturePayload = (sessionId: string) => JSON.stringify({
    session_id: sessionId,
    transcript_path: join(fixtureDir, 'transcript.jsonl'),
    cwd: '/home/ubuntu/jarilo',
  });

  // ── both capture hooks release, and touch nothing else ─────────────
  // A sentinel that merely shares the prefix, and one whose name would be the
  // marker for an id the hooks must refuse to build a path from.
  const sentinels = [
    join(sessionDirectory(tmp).dir, 'jarilo-injected-short'),           // valid chars, too short to be a session id
    join(sessionDirectory(tmp).dir, 'jarilo-injected-has.dots.in.it'),  // dots are outside the character class
    join(tmp, 'unrelated-file'),
  ];

  for (const [label, run] of [
    ['capture-session.sh', (sessionId: string) => spawnSync('bash', [CAPTURE_HOOK_SH], {
      input: capturePayload(sessionId), encoding: 'utf8', timeout: 20_000, env: { ...process.env, ...env },
    })],
    ['sandbox-capture.mjs', (sessionId: string) => spawnSync('node', [SANDBOX_HOOK], {
      input: capturePayload(sessionId), encoding: 'utf8', timeout: 20_000, env: { ...process.env, ...env },
    })],
  ] as const) {
    const sessionId = `release-${label.startsWith('capture') ? 'host' : 'cont'}-01`;
    writeFileSync(marker(sessionId), '');
    for (const s of sentinels) writeFileSync(s, 'do not touch');

    const run2 = run(sessionId);
    assert(run2.status === 0, `${label}: exit 0`);
    assert(!existsSync(marker(sessionId)), `${label}: releases this session's marker`);
    for (const s of sentinels) {
      assert(existsSync(s), `${label}: leaves ${basename(s)} alone`);
    }
  }

  // An id outside the character class must not become a path to remove. Both
  // hooks are fed one whose marker file genuinely exists.
  for (const [label, cmd, args] of [
    ['capture-session.sh', 'bash', [CAPTURE_HOOK_SH]],
    ['sandbox-capture.mjs', 'node', [SANDBOX_HOOK]],
  ] as const) {
    for (const badId of ['short', 'has.dots.in.it']) {
      const path = join(sessionDirectory(tmp).dir, `jarilo-injected-${badId}`);
      writeFileSync(path, 'do not touch');
      const run = spawnSync(cmd, [...args], {
        input: capturePayload(badId), encoding: 'utf8', timeout: 20_000, env: { ...process.env, ...env },
      });
      assert(run.status === 0, `${label}: exit 0 on session id "${badId}"`);
      assert(existsSync(path), `${label}: removes nothing for session id "${badId}"`);
    }
  }

  // ── the release is after the pipeline guard ───────────────────────
  // A pipeline child claimed nothing, so it must not unlink a marker that
  // belongs to the session that spawned it.
  for (const [label, cmd, args] of [
    ['capture-session.sh', 'bash', [CAPTURE_HOOK_SH]],
    ['sandbox-capture.mjs', 'node', [SANDBOX_HOOK]],
  ] as const) {
    const sessionId = 'pipeline-keeps-01';
    writeFileSync(marker(sessionId), '');
    const run = spawnSync(cmd, [...args], {
      input: capturePayload(sessionId),
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, ...env, JARILO_PIPELINE: '1' },
    });
    assert(run.status === 0, `${label}: exit 0 under the pipeline guard`);
    assert(existsSync(marker(sessionId)),
      `${label}: a pipeline child releases nothing — it claimed nothing`);
    rmSync(marker(sessionId), { force: true });
  }

  // ── release really does restore injection ─────────────────────────
  // The property that matters, end to end: inject, release as PreCompact would,
  // inject again.
  const cycle = 'recycle-0001';
  const first = await runInjectHook('local', { session_id: cycle, prompt: 'first half', cwd: '/x/storefront' }, env);
  assert(first.stdout.includes('STUB COMPACT'), 'first prompt of the session injects');

  const duringSameHalf = await runInjectHook('local', { session_id: cycle, prompt: 'still the first half', cwd: '/x/storefront' }, env);
  assert(duringSameHalf.stdout === '', 'and a later prompt in the same half does not');

  spawnSync('bash', [CAPTURE_HOOK_SH], {
    input: capturePayload(cycle), encoding: 'utf8', timeout: 20_000, env: { ...process.env, ...env },
  });
  const afterCompact = await runInjectHook('local', { session_id: cycle, prompt: 'after the compact', cwd: '/x/storefront' }, env);
  assert(afterCompact.stdout.includes('STUB COMPACT'),
    'after PreCompact releases the marker, the next prompt injects again');
  assert(existsSync(marker(cycle)), 'and the fresh claim is in place');

  // ── TTL reclaim, for the session that was killed ──────────────────
  const stale = 'stale-sess-01';
  writeFileSync(marker(stale), '');

  const fresh = await runInjectHook('local', { session_id: stale, prompt: 'fresh marker', cwd: '/x' }, env);
  assert(fresh.stdout === '', 'a marker inside the TTL is left alone');

  // Backdate past the default six hours.
  const old = Date.now() - 7 * 60 * 60 * 1000;
  utimesSync(marker(stale), old / 1000, old / 1000);
  const reclaimed = await runInjectHook('local', { session_id: stale, prompt: 'stale marker', cwd: '/x' }, env);
  assert(reclaimed.stdout.includes('STUB COMPACT'), 'a marker past the TTL is reclaimed and re-injects');
  assert(/no prompt in this session for over/.test(reclaimed.stderr), 'and says so once on stderr');
  assert(statSync(marker(stale)).mtimeMs > old + 1000, 'the reclaimed marker is a new claim, not the old file');

  // The TTL is configurable, and the reclaim is a single wx open — so the prompt
  // immediately after a reclaim is an ordinary second prompt.
  const after = await runInjectHook('local', { session_id: stale, prompt: 'right after a reclaim', cwd: '/x' }, env);
  assert(after.stdout === '', 'the prompt after a reclaim claims nothing new');

  const ttlSession = 'ttlcfg-sess-1';
  writeFileSync(marker(ttlSession), '');
  const immediate = await runInjectHook(
    'local',
    { session_id: ttlSession, prompt: 'zero-length ttl', cwd: '/x' },
    { ...env, JARILO_INJECT_TTL_MS: '1' },
  );
  assert(immediate.stdout.includes('STUB COMPACT'), 'JARILO_INJECT_TTL_MS shortens the window');

  // ── the TTL measures idleness, not the age of the first prompt ─────
  // A session open past the TTL must not reclaim its own marker mid-session: the
  // cost is a duplicate context block AND a second promote+prune. Every prompt
  // refreshes the marker, so only a session nobody is using goes stale. This
  // conversation reclaimed its own marker nine hours in, before the fix.
  const live = 'liveness-001';
  writeFileSync(marker(live), '');
  const backdated = Date.now() - 5 * 60 * 60 * 1000; // inside the 6 h default
  utimesSync(marker(live), backdated / 1000, backdated / 1000);

  const laterPrompt = await runInjectHook('local', { session_id: live, prompt: 'hours in', cwd: '/x' }, env);
  assert(laterPrompt.stdout === '', 'a prompt in a live session still injects nothing');
  assert(statSync(marker(live)).mtimeMs > backdated + 1000,
    'but it refreshes the marker, so the TTL counts idleness rather than age');

  // ── the reclaim arbitrates, and the lock is what does it ──────────
  // SPEC-v0.3.5 prescribes "unlink and retry the wx open ONCE" and asserts that
  // races safely. It does not: unlink + open(wx) is not atomic as a pair, so the
  // LOSER's unlink removes the winner's fresh claim and the wx never sees a
  // conflict. Both inject. Measured at 12 of 25 rounds with 16 processes.
  const held = 'lockheld-01';
  writeFileSync(marker(held), '');
  utimesSync(marker(held), (Date.now() - 7 * 60 * 60 * 1000) / 1000, (Date.now() - 7 * 60 * 60 * 1000) / 1000);
  writeFileSync(`${marker(held)}.reclaim`, '');
  const blocked = await runInjectHook('local', { session_id: held, prompt: 'someone else is reclaiming', cwd: '/x' }, env);
  assert(blocked.status === 0 && blocked.stdout === '',
    'a stale marker is NOT reclaimed while another process holds the reclaim lock');
  assert(existsSync(marker(held)), 'and the marker is left in place, never momentarily absent');
  rmSync(`${marker(held)}.reclaim`, { force: true });

  // And the real thing: N prompts racing one stale marker, exactly one injects.
  const raceId = 'ttlrace-001';
  writeFileSync(marker(raceId), '');
  const longAgo = (Date.now() - 7 * 60 * 60 * 1000) / 1000;
  utimesSync(marker(raceId), longAgo, longAgo);

  const contenders = await Promise.all(Array.from({ length: 12 }, () =>
    runInjectHook('local', { session_id: raceId, prompt: 'racing a stale marker', cwd: '/x' }, env)));
  const injected = contenders.filter((r) => r.stdout.includes('STUB COMPACT')).length;
  assert(injected === 1, `exactly one of 12 concurrent prompts reclaims and injects (got ${injected})`);
  assert(contenders.every((r) => r.status === 0), 'and all twelve exit 0');
  assert(existsSync(marker(raceId)), 'and the marker survives the race');

  // ── sweep prunes what the hooks could not ─────────────────────────
  // A session that was killed never fires SessionEnd, so its marker is residue.
  const sweepTmp = join(fixtureDir, 'sweep-tmp');
  mkdirSync(sweepTmp, { recursive: true });
  const keep = join(sessionDirectory(sweepTmp).dir, 'jarilo-injected-keep-this-1');
  const drop = join(sessionDirectory(sweepTmp).dir, 'jarilo-injected-drop-this-1');
  const foreign = join(sweepTmp, 'someone-elses-file');
  // v0.4: the tripwire files ride the same family, so the same prefix sweeps them.
  const dropPatterns = `${drop}.patterns`;
  const dropFired = `${drop}.fired`;
  for (const f of [keep, drop, foreign, dropPatterns, dropFired]) writeFileSync(f, '');
  const ancient = Date.now() - 40 * 24 * 60 * 60 * 1000;
  for (const f of [drop, foreign, dropPatterns, dropFired]) utimesSync(f, ancient / 1000, ancient / 1000);

  const sweepRun = spawnSync('npx', ['tsx', 'src/pipeline/extract.ts', '--sweep'], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, ...childEnv(), JARILO_HOME: join(fixtureDir, 'sweep-home'), TMPDIR: sweepTmp, JARILO_LOG_LEVEL: 'error' },
  });
  assert(sweepRun.status === 0, `--sweep exits 0 (${sweepRun.stderr?.slice(0, 200)})`);
  assert(!existsSync(drop), 'sweep prunes a marker past the retention window');
  assert(!existsSync(dropPatterns) && !existsSync(dropFired),
    'and the .patterns / .fired files beside it (v0.4)');
  assert(existsSync(keep), 'and leaves a recent one');
  assert(existsSync(foreign), 'and never touches a file that is not ours');
}

// ── Test 19: the refactor did not change the full rendering ─────────

/**
 * v0.3.6 split buildContextWindow into gatherContext + renderFull so a second
 * rendering (the compact head) could be built from the same retrieval pass.
 * The public output had to come through that unchanged, and "unchanged" is only
 * worth anything if it is compared against the real previous implementation
 * rather than against a retyped copy of it.
 *
 * So the baseline is extracted straight from git at the spec's baseline commit,
 * its relative imports rewritten to absolute paths, and imported alongside the
 * current one. Both render the same fixture store, back to back, in this
 * process — close enough in time that nothing date-dependent can differ.
 *
 * The fixture deliberately has no links: the "Related (via links)" section
 * prints compositeScore, which depends on importance, and importance moves when
 * the first call touches what it displayed. Direct hits print vectorScore, which
 * is a property of the embeddings and does not move.
 */
async function testRenderIdentity() {
  console.log('\n[19] buildContextWindow output is byte-identical after the refactor');

  const BASELINE_COMMIT = '7ad59af';
  const srcDir = new URL('../../', import.meta.url).pathname;

  let baselineSource: string;
  try {
    baselineSource = execFileSync('git', ['show', `${BASELINE_COMMIT}:src/memory/inject.ts`], {
      encoding: 'utf8',
      cwd: new URL('../../../', import.meta.url).pathname,
    });
  } catch (err) {
    assert(false, `could not read the baseline implementation from git (${(err as Error).message.slice(0, 120)})`);
    return;
  }

  // `./x.js` → `<src>/memory/x.ts`, `../x.js` → `<src>/x.ts`. The baseline runs
  // against the SAME store/retrieval/intuition modules this build uses, so the
  // only thing being compared is the rendering.
  const rewritten = baselineSource
    .replace(/from '\.\/([A-Za-z0-9_-]+)\.js'/g, (_m, n) => `from '${srcDir}memory/${n}.ts'`)
    .replace(/from '\.\.\/([A-Za-z0-9_/-]+)\.js'/g, (_m, n) => `from '${srcDir}${n}.ts'`);

  const baselinePath = join(fixtureDir, 'inject-baseline.mts');
  writeFileSync(baselinePath, rewritten);

  const baseline = await import(baselinePath) as {
    buildContextWindow: (q: string, topK?: number, project?: string) => Promise<string>;
  };

  // A fixture with pinned memories, one episode, one goal and several
  // retrievable facts — enough to exercise every section the renderer has.
  const seeded = [
    { content: 'The zephyr scheduler batches jobs into 200ms windows.', tier: 'long' as const, importance: 0.9 },
    { content: 'Morgan prefers blunt pushback over agreement.', tier: 'long' as const, importance: 0.95 },
    { content: 'The parser ring buffer holds 64 slots and wraps on overflow.', tier: 'mid' as const, importance: 0.6 },
    { content: 'Batching windows were tuned against the staging replay set.', tier: 'mid' as const, importance: 0.55 },
  ];
  for (const m of seeded) {
    await storeMemory({
      content: m.content,
      tier: m.tier,
      tags: ['project:identity-test'],
      sessionId: 'identity-fixture',
      importance: m.importance,
    });
  }
  await createOrUpdateGoal({
    description: 'Ship the zephyr scheduler rewrite',
    status: 'active',
    tags: ['project:identity-test'],
  });
  await storeEpisode({
    sessionId: 'identity-fixture',
    summary: 'Tuned the batching window and measured the replay set.',
    keyDecisions: ['200ms windows'],
    newFacts: [],
    memoryIds: [],
    sentiment: 'positive',
    mood: 'steady progress',
  });

  const query = 'how does the zephyr scheduler batch jobs';

  const before = await baseline.buildContextWindow(query, 20, 'identity-test');
  const after = await buildContextWindow(query, 20, 'identity-test');

  assert(before.length > 200, `the fixture renders something substantial (${before.length} chars)`);
  assert(after === before,
    'the refactored renderer is byte-identical to the baseline implementation'
    + (after === before ? '' : `\n    first difference at ${[...before].findIndex((c, i) => after[i] !== c)}`
      + `\n    baseline: ${JSON.stringify(before.slice(0, 400))}`
      + `\n    current : ${JSON.stringify(after.slice(0, 400))}`));

  // And the bundle's full rendering is the same string again — one retrieval
  // pass producing two renderings must not alter the one that already existed.
  const bundle = await buildContextBundle(query, 20, 'identity-test', { consolidate: false });
  assert(bundle.full === after, "the bundle's full rendering matches buildContextWindow");
  assert(bundle.compact.length > 0 && bundle.compact.length < bundle.full.length,
    `the compact rendering is smaller than the full one (${bundle.compact.length} vs ${bundle.full.length})`);
}

// ── Test 20: the compact rendering — order, budget, and what never drops ──

/**
 * The compact head is the whole point of v0.3.6: Claude Code delivers an
 * injected context whole only up to 10,000 bytes (measured, SPEC-v0.3.6.md),
 * and a real context window is two to three times that. What survives the
 * budget, and in what order, is therefore the behaviour under test — not a
 * formatting preference.
 */
async function testCompactRendering() {
  console.log('\n[20] Compact rendering: priority order, budget, and the sections that never drop');

  const project = 'compact-test';
  const tag = `project:${project}`;

  // Enough bulk to overflow any sane budget several times over.
  for (let i = 0; i < 40; i++) {
    await storeMemory({
      content: `Fact ${i}: the zephyr scheduler batches jobs into ${100 + i}ms windows `
        + `and the reason is a long explanation that exists purely to make this line wide `
        + `enough to be worth trimming when the compact rendering gets to it. `.repeat(2),
      tier: i < 3 ? 'long' : 'mid',
      tags: [tag],
      sessionId: 'compact-fixture',
      importance: i < 3 ? 0.95 : 0.6,
    });
  }

  const goal = await createOrUpdateGoal({
    description: 'Ship the zephyr rewrite, a goal whose description is deliberately long enough '
      + 'that the compact rendering has to trim it before putting it in front of the model, '
      + 'which must not cost it its id',
    status: 'active',
    tags: [tag],
  });

  await storeEpisode({
    sessionId: 'compact-fixture',
    summary: `A long session summary. ${'It went on at some length about batching windows. '.repeat(20)}`,
    keyDecisions: ['200ms windows'],
    newFacts: [],
    memoryIds: [],
    sentiment: 'positive',
    mood: 'steady progress',
  });

  const query = 'how does the zephyr scheduler batch jobs';

  // ── the budget is respected, and the full rendering blows through it ──
  const budgeted = await buildContextBundle(query, 20, project, { consolidate: false, budgetBytes: 4000 });
  const compactBytes = Buffer.byteLength(budgeted.compact);
  const fullBytes = Buffer.byteLength(budgeted.full);

  assert(fullBytes > 4000, `the full rendering overflows the budget it is not bound by (${fullBytes} bytes)`);
  assert(compactBytes <= 4000,
    `the compact rendering stays within its budget (${compactBytes} bytes against 4000)`);
  assert(compactBytes < fullBytes, 'and is smaller than the full rendering');

  // ── priority order: the sections that drive behaviour lead ──
  const indexOf = (needle: string) => budgeted.compact.indexOf(needle);
  assert(indexOf('## Remember') !== -1, 'the behavioral directive is present');
  assert(indexOf('## Active Goals') !== -1, 'Active Goals is present');
  assert(indexOf('## Remember') < indexOf('## Active Goals'),
    'the directive leads the goals');
  if (indexOf('## Core Memories') !== -1) {
    assert(indexOf('## Active Goals') < indexOf('## Core Memories'),
      'and the goals lead the core memories — the full rendering had this backwards, which is '
      + 'why a 2 KB preview cut exactly the sections that matter');
  }
  if (indexOf('## Relevant Context') !== -1) {
    assert(indexOf('## Core Memories') < indexOf('## Relevant Context')
      || indexOf('## Core Memories') === -1,
      'relevant context comes last of the optional sections');
  }
  assert(budgeted.compact.trimEnd().endsWith(`(compact view — full context: ${COMPACT_PATH_PLACEHOLDER})`),
    'and the pointer line is always last, since it is the route to everything left out');

  // ── trimming marks itself, and never eats a goalId ──
  assert(budgeted.compact.includes('…'), 'trimmed elements are marked with an ellipsis');
  assert(budgeted.compact.includes(`(id: ${goal.id})`),
    'a trimmed goal line still carries its full goalId');

  // The three directive lines are derived, not a second copy: each must appear
  // in the full directive too, so the two cannot drift apart.
  const directiveBlock = budgeted.compact.slice(indexOf('## Remember')).split('\n');
  const compactDirectiveLines: string[] = [];
  for (const line of directiveBlock.slice(1)) {
    if (line.startsWith('## ')) break;   // the next section, not ours
    if (line.startsWith('- ')) compactDirectiveLines.push(line);
  }
  assert(compactDirectiveLines.length === 3, `the compact directive is three lines (got ${compactDirectiveLines.length})`);

  // WHICH three, not just how many. COMPACT_DIRECTIVE_LINES selects by index, so
  // reordering DIRECTIVE_LINES without touching it would silently change what
  // the model is told while a count-only assertion stayed green — the exact
  // drift the index-based design claims to prevent.
  const expectedStems = ['Save memories as you go', 'When a goal is achieved or abandoned', 'Be an accountability partner'];
  for (const [i, stem] of expectedStems.entries()) {
    assert(compactDirectiveLines[i]?.includes(stem),
      `compact directive line ${i + 1} is the one about "${stem}" (got ${JSON.stringify((compactDirectiveLines[i] ?? '').slice(0, 60))})`);
  }
  assert(compactDirectiveLines[1].includes('goalId'),
    'the goal-identity line keeps the goalId instruction');
  assert(compactDirectiveLines[1].includes('duplicate goal'),
    'and its duplicate-goal warning, which a 120-char cap used to drop');

  // Derived, not retyped: each compact line must be a prefix of one of the full
  // directive's lines once emphasis is stripped from both. Stripping is the
  // whole derivation, so comparing the stripped forms is comparing the source.
  const fullStripped = budgeted.full.replace(/\*\*/g, '').replace(/\s*\n\s+/g, ' ');
  for (const line of compactDirectiveLines) {
    const stem = line.replace(/…$/, '').slice(2, 40);
    assert(fullStripped.includes(stem),
      `compact directive line is derived from the full one (${JSON.stringify(stem)})`);
  }

  // ── an impossible budget keeps the non-negotiable sections anyway ──
  const squeezed = await buildContextBundle(query, 20, project, { consolidate: false, budgetBytes: 1 });
  assert(squeezed.compact.includes('## Remember'), 'an impossible budget still carries the directive');
  assert(squeezed.compact.includes('## Active Goals'), 'and still carries Active Goals');
  assert(squeezed.compact.includes(`(id: ${goal.id})`), 'and the goalId with them');
  assert(!squeezed.compact.includes('## Relevant Context'),
    'but drops the optional sections, which is what the budget is for');
  assert(squeezed.compact.trimEnd().endsWith(`(compact view — full context: ${COMPACT_PATH_PLACEHOLDER})`),
    'and the pointer still survives — it is reserved, never dropped');

  // ── JARILO_COMPACT_BUDGET is the default source ──
  const envProbe = join(fixtureDir, 'budget-probe.mts');
  writeFileSync(envProbe, [
    `const { buildContextBundle } = await import(${JSON.stringify(new URL('../../memory/inject.ts', import.meta.url).href)});`,
    `const b = await buildContextBundle(${JSON.stringify(query)}, 20, ${JSON.stringify(project)}, { consolidate: false });`,
    'console.log(JSON.stringify({ bytes: Buffer.byteLength(b.compact) }));',
    // Redis stays connected after importing inject.ts, so the probe has to say
    // when it is done.
    'process.exit(0);',
    '',
  ].join('\n'));
  const run = spawnSync('npx', ['tsx', envProbe], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, ...childEnv(), JARILO_COMPACT_BUDGET: '2500', JARILO_LOG_LEVEL: 'error' },
  });
  if (run.status === 0) {
    const { bytes } = JSON.parse(run.stdout.trim().split('\n').pop()!) as { bytes: number };
    assert(bytes <= 2500, `JARILO_COMPACT_BUDGET is honoured (${bytes} bytes against 2500)`);
  } else {
    assert(false, `budget probe exits cleanly (${run.status}: ${run.stderr?.slice(0, 200)})`);
  }
}

// ── Test 21: consolidate:false really skips store maintenance ──

/**
 * Observable rather than spied: a memory that QUALIFIES for promotion is only
 * promoted if the maintenance pass actually ran. Since v0.3.5 releases the
 * marker per session half, the hook's injection happens at every compaction and
 * every resume — paying for promote+prune there means paying for it in front of
 * the user, repeatedly, for work consolidateSession already owns.
 */
async function testConsolidateFlag() {
  console.log('\n[21] consolidate:false runs no promote/prune');

  const project = 'consolidate-test';
  const stored = await storeMemory({
    content: 'A mid-tier memory that has earned promotion to long.',
    tier: 'mid',
    tags: [`project:${project}`],
    sessionId: 'consolidate-fixture',
    importance: 0.95,
  });

  // accessCount >= 5 with importance > 0.6 is shouldPromote()'s high-access path.
  for (let i = 0; i < 5; i++) await touchMemory(stored.id, { countAccess: true });

  const tierOf = async (id: string) => {
    const points = await qdrant.retrieve(TEST_COLLECTION, { ids: [id], with_payload: true });
    return (points[0]?.payload as { tier?: string } | undefined)?.tier;
  };

  assert(await tierOf(stored.id) === 'mid', 'the fixture starts mid-tier and qualifies for promotion');

  await buildContextBundle('anything at all', 5, project, { consolidate: false });
  assert(await tierOf(stored.id) === 'mid',
    'consolidate:false left it alone — no promote/prune ran');

  await buildContextBundle('anything at all', 5, project, { consolidate: true });
  assert(await tierOf(stored.id) === 'long',
    'consolidate:true promoted it, so the flag is what made the difference');
}

// ── Test 22: the hook's .context file and its path protocol ──

async function testContextFile() {
  console.log('\n[22] The hook writes the full context and names it');

  const tmp = join(fixtureDir, 'ctxfile-tmp');
  mkdirSync(tmp, { recursive: true });
  const stub = makeStubDist('stub-dist-ctxfile', 'ok');
  const env = { TMPDIR: tmp, JARILO_DIST: stub.dist, JARILO_STUB_LOG: stub.log };

  // The placeholder is defined in BOTH inject.ts and the hook, because a
  // container receives the compact text over HTTP and has no repo to import
  // from. This is the only thing standing between that and silent drift.
  const hookSource = readFileSync(INJECT_HOOK, 'utf8');
  assert(hookSource.includes(`const PATH_PLACEHOLDER = '${COMPACT_PATH_PLACEHOLDER}'`),
    `the hook's placeholder literal matches inject.ts (${COMPACT_PATH_PLACEHOLDER})`);

  const sessionId = 'ctxfile-0001';
  const run = await runInjectHook('local', { session_id: sessionId, prompt: 'write me a file', cwd: '/x/p' }, env);
  const contextPath = join(sessionDirectory(tmp).dir, `jarilo-injected-${sessionId}.context`);

  assert(run.status === 0, 'exit 0');
  assert(existsSync(contextPath), 'the full context is written beside the marker');
  assert(readFileSync(contextPath, 'utf8') === 'STUB CONTEXT', 'and holds the full rendering');
  assert(!existsSync(`${contextPath}.${process.pid}.tmp`), 'no temp file is left behind');
  assert(readdirSync(sessionDirectory(tmp).dir).filter((n) => n.endsWith('.tmp')).length === 0,
    'the write-then-rename leaves no .tmp residue at all');

  // It rides the jarilo-injected- family so v0.3.5's sweep already covers it.
  assert(contextPath.includes('jarilo-injected-'),
    'the name rides the jarilo-injected- family, which sweep already prunes');

  const audit = readFileSync(join(process.env.JARILO_HOME!, 'pipeline.log'), 'utf8')
    .split('\n').filter((l) => l.includes('inject status=ok')).pop() ?? '';
  assert(/chars=\d+ bytes=\d+ full=\d+/.test(audit),
    `the audit line carries the compact chars, the injected bytes and the full size (got ${audit.slice(0, 140)})`);

  // ── unwritable target: inject the compact anyway, say so, drop the pointer ──
  const blocked = 'ctxblock-001';
  mkdirSync(join(sessionDirectory(tmp).dir, `jarilo-injected-${blocked}.context`), { recursive: true });
  const degraded = await runInjectHook('local', { session_id: blocked, prompt: 'cannot write', cwd: '/x/p' }, env);
  assert(degraded.status === 0, 'an unwritable full context still exits 0');
  const head = JSON.parse(degraded.stdout).hookSpecificOutput.additionalContext as string;
  assert(head.includes('STUB COMPACT'), 'the compact head is injected regardless');
  assert(head.includes('could not be written'), 'the framing says the full context is missing');
  assert(head.includes('use memory_load for depth'), 'and the pointer line is replaced with the fallback');
  assert(!head.includes(COMPACT_PATH_PLACEHOLDER), 'no placeholder survives that path either');
  assert(degraded.stderr.includes('could not write'), 'and it is reported once on stderr');

  // ── a gateway too old for the bundle format degrades to v0.3.5 ──
  const legacy = await startStubGateway('legacy-single');
  const legacyHome = makeGatewayHome('gw-home-legacy', legacy.url, { project: 'storefront' });
  const legacyRun = await runInjectHook('gateway',
    { session_id: 'legacyone-01', prompt: 'old gateway', cwd: '/workspace/storefront' },
    { TMPDIR: tmp, HOME: legacyHome });
  await legacy.close();

  const legacyHead = JSON.parse(legacyRun.stdout).hookSpecificOutput.additionalContext as string;
  assert(legacyHead.includes('STUB CONTEXT'),
    'a single-part gateway response injects the full context, as v0.3.5 did');
  assert(legacyHead.startsWith('[Jarilo memory — auto-injected at session start.'),
    'with the old framing line, not a pointer to a file that was never written');
  assert(!existsSync(join(sessionDirectory(tmp).dir, 'jarilo-injected-legacyone-01.context')),
    'and no .context file — half the new behaviour is worse than all of the old');
  assert(/does not support format=bundle/.test(legacyRun.stderr), 'and it says so once');
}

// ── Test 23: regressions for the three bugs self-review found ───────

/**
 * Each of these shipped in the committed phases and was caught by review. A
 * named test per bug, because all three were invisible to the suite as written.
 */
async function testReviewRegressions() {
  console.log('\n[23] Review regressions: placeholder poisoning, stale dist, budget spend');

  const tmp = join(fixtureDir, 'regress-tmp');
  mkdirSync(tmp, { recursive: true });

  // ── 1. a memory quoting the placeholder must not steal the substitution ──
  // `String.replace` with a string pattern replaces the FIRST occurrence and the
  // pointer line is LAST, so a memory whose own text contains the literal won —
  // leaving the real pointer reading `<full-context-path>`. A memory about this
  // repo's injection design contains it, and this session becomes one.
  const poisonDist = join(fixtureDir, 'stub-dist-poison');
  mkdirSync(join(poisonDist, 'hooks'), { recursive: true });
  writeFileSync(join(poisonDist, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(poisonDist, 'hooks', 'inject-local.js'), [
    'export function projectForDirectory() { return "p"; }',
    'export async function loadContextModules() {}',
    'export async function prepareStore() {}',
    'export async function contextBundle() {',
    '  return {',
    '    full: "FULL",',
    // A core memory that quotes the pointer, then the real pointer last.
    '    compact: "## Core Memories\\n- renderCompact ends with (compact view — full context: '
      + `${COMPACT_PATH_PLACEHOLDER}) which the hook substitutes.\\n\\n(compact view — full context: ${COMPACT_PATH_PLACEHOLDER})",`,
    '  };',
    '}',
    '',
  ].join('\n'));

  const poisonSession = 'poisoned-001';
  const poisonRun = await runInjectHook('local',
    { session_id: poisonSession, prompt: 'about renderCompact', cwd: '/x/p' },
    { TMPDIR: tmp, JARILO_DIST: poisonDist });
  const poisonPath = join(sessionDirectory(tmp).dir, `jarilo-injected-${poisonSession}.context`);
  const poisonHead = JSON.parse(poisonRun.stdout).hookSpecificOutput.additionalContext as string;
  const poisonLines = poisonHead.trimEnd().split('\n');

  assert(poisonLines[poisonLines.length - 1] === `(compact view — full context: ${poisonPath})`,
    'the POINTER line gets the real path, even when an earlier line quotes the placeholder');
  assert(poisonHead.includes(`(compact view — full context: ${COMPACT_PATH_PLACEHOLDER}) which the hook substitutes`),
    "and the memory's own text is left exactly as stored — a memory is data, not a template");
  assert(!poisonRun.stderr.includes('survived into the pointer line'),
    'and the pointer guard stays quiet when substitution worked');

  // ── 2. a stale dist is a BUILD error, not a store outage ──
  // A missing export from a dynamic import is `undefined`, not a link error, so
  // it used to surface as a TypeError categorised as `store error` — telling
  // the operator to restart Docker for a repo that simply needs building.
  const staleDist = join(fixtureDir, 'stub-dist-stale');
  mkdirSync(join(staleDist, 'hooks'), { recursive: true });
  writeFileSync(join(staleDist, 'package.json'), '{"type":"module"}\n');
  // An entry without one of its operations, as an older build would leave it.
  writeFileSync(join(staleDist, 'hooks', 'inject-local.js'), [
    'export function projectForDirectory() { return "x"; }',
    'export async function loadContextModules() {}',
    'export async function prepareStore() {}',
    '',
  ].join('\n'));

  const stale = await runInjectHook('local',
    { session_id: 'staledist-01', prompt: 'hello', cwd: '/x/p' },
    { TMPDIR: tmp, JARILO_DIST: staleDist });
  const staleHead = JSON.parse(stale.stdout).hookSpecificOutput.additionalContext as string;

  assert(stale.status === 0, 'a stale dist still exits 0');
  assert(staleHead.includes('[Jarilo memory unavailable — build error.'),
    `a stale dist is reported as a build error (got ${JSON.stringify(staleHead.slice(0, 90))})`);
  assert(/npm run build/.test(staleHead), 'and the remedy is to build, not to restart Docker');
  assert(!/docker compose/.test(staleHead), 'specifically NOT to restart Docker');
  assert(/does not export contextBundle/.test(stale.stderr), 'and stderr names the missing export');

  // ── 3. the compact spends its budget across every retrieved bucket ──
  // renderCompact read `uniqueDirect` alone, so a project with no
  // project:-tagged memories of its own — which retrieves everything into
  // crossProjectDirect — got a compact view with no topical memory at all while
  // 14 KB of it sat in the file. Measured live at 2,057 bytes against 8,000.
  const lonely = 'cross-only-project';
  for (let i = 0; i < 25; i++) {
    await storeMemory({
      content: `Cross fact ${i}: the zephyr scheduler batches jobs into ${100 + i}ms windows, `
        + 'recorded under a different project entirely.',
      tier: 'mid',
      tags: ['project:somewhere-else'],
      sessionId: 'cross-fixture',
      importance: 0.6,
    });
  }

  const cross = await buildContextBundle('zephyr scheduler batching windows', 20, lonely,
    { consolidate: false, budgetBytes: 6000 });
  const crossBytes = Buffer.byteLength(cross.compact);

  assert(cross.compact.includes('## Cross-Project Insights'),
    'a project with no memories of its own still gets topical memory inline');
  assert(crossBytes > 2500,
    `and spends its budget rather than a fraction of it (${crossBytes} bytes against 6000)`);
  assert(crossBytes <= 6000, `while still respecting the budget (${crossBytes} bytes)`);

  // ── 4. active goals are capped, so sections 1-5 cannot grow without limit ──
  const goalProject = 'goalcap-project';
  // Distinct subjects, not one sentence with a counter: createOrUpdateGoal does
  // near-duplicate detection, and 14 variations on the same text collapse into
  // one goal — which made the cap assertion pass for entirely the wrong reason.
  const goalSubjects = [
    'rewrite the order-book replay', 'ship the Atlas onboarding flow', 'cut the staging bill',
    'migrate the parser ring buffer', 'write the search index postmortem', 'automate the weekly tracker',
    'move the gateway behind a socket', 'replace the cron sweeper', 'document the embedding migration',
    'add backup export for memories', 'tune the dedup threshold', 'retire the legacy reminder hooks',
    'build the self-model document', 'measure extraction fact quality',
  ];
  for (const subject of goalSubjects) {
    await createOrUpdateGoal({
      description: `Goal: ${subject} — ${'with a long explanation of why it matters and what blocks it. '.repeat(2)}`,
      status: 'active',
      tags: [`project:${goalProject}`],
    });
  }
  const capped = await buildContextBundle('anything', 5, goalProject, { consolidate: false, budgetBytes: 8000 });
  const goalLines = capped.compact
    .slice(capped.compact.indexOf('## Active Goals'))
    .split('\n')
    .filter((l) => l.startsWith('- ') && l.includes('(id: '));
  assert(goalLines.length <= 10, `active goals are capped (${goalLines.length} lines)`);
  assert(capped.compact.includes('more active goals in the full context'),
    'and the overflow is named rather than silently dropped');
  assert(Buffer.byteLength(capped.compact) < 10_000,
    `so the mandatory sections cannot push the injection past the inline limit `
    + `(${Buffer.byteLength(capped.compact)} bytes)`);

  // ── 5. the audit line carries bytes, and whether the last file was read ──
  const auditSession = 'auditing-01';
  const okStub = makeStubDist('stub-dist-audit', 'ok');
  const auditEnv = { TMPDIR: tmp, JARILO_DIST: okStub.dist, JARILO_STUB_LOG: okStub.log };
  await runInjectHook('local', { session_id: auditSession, prompt: 'first', cwd: '/x/p' }, auditEnv);

  // Read the file, then inject again — the second audit line should say so.
  readFileSync(join(sessionDirectory(tmp).dir, `jarilo-injected-${auditSession}.context`), 'utf8');
  rmSync(join(sessionDirectory(tmp).dir, `jarilo-injected-${auditSession}`), { force: true });
  await runInjectHook('local', { session_id: auditSession, prompt: 'second half', cwd: '/x/p' }, auditEnv);

  // The last two lines this session produced, not the global tail — other tests
  // inject too, and which one lands last depends on ordering.
  const auditLines = readFileSync(join(process.env.JARILO_HOME!, 'pipeline.log'), 'utf8')
    .split('\n').filter((l) => l.includes('inject status=ok'));
  const latest = auditLines[auditLines.length - 1] ?? '';
  assert(/bytes=\d+/.test(latest), `the audit line carries BYTES, not just chars (got ${latest.slice(0, 160)})`);
  assert(/prev_read=1/.test(latest),
    `and records that the previous full context was read (got ${latest.slice(0, 160)})`);
}
