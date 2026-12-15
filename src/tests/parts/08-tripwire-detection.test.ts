// Pattern tripwires: tier-1 and tier-2 detection in the hook.

import { sessionDirectory } from '../../session-files.js';
import { join, basename } from 'node:path';
import { mkdirSync, readFileSync, statSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import type { TestKit } from '../pipeline.test.js';

// Taken from the kit when the part runs, so the tests below read as they did in pipeline.test.ts.
let fixtureDir: TestKit['fixtureDir'];
let assert: TestKit['assert'];
let CORPUS: TestKit['CORPUS'];
let inBatches: TestKit['inBatches'];
let runDetect: TestKit['runDetect'];
let signalledName: TestKit['signalledName'];
let CAPTURE_HOOK_SH: TestKit['CAPTURE_HOOK_SH'];
let makeStubDist: TestKit['makeStubDist'];
let runInjectHook: TestKit['runInjectHook'];
let FRAMING_OK_PREFIX: TestKit['FRAMING_OK_PREFIX'];
let SIGNAL_PREFIX: TestKit['SIGNAL_PREFIX'];
let startStubGateway: TestKit['startStubGateway'];
let makeGatewayHome: TestKit['makeGatewayHome'];
let INJECT_HOOK: TestKit['INJECT_HOOK'];
let hookEnv: TestKit['hookEnv'];

export default async function (kit: TestKit): Promise<void> {
  ({
    fixtureDir, assert, CORPUS, inBatches, runDetect, signalledName, CAPTURE_HOOK_SH,
    makeStubDist, runInjectHook, FRAMING_OK_PREFIX, SIGNAL_PREFIX, startStubGateway,
    makeGatewayHome, INJECT_HOOK, hookEnv,
  } = kit);

  await testTier1Detection();
  await testTier2Semantic();
}

async function testTier1Detection() {
  console.log('\n[26] Tier-1 detection: corpus precision, boundaries, caps, once per half, no store access');
  const { compileCue: tsCompileCue, foldQuotes: tsFoldQuotes } = await import('../../memory/patterns.js');

  const tmp = join(fixtureDir, 'detect-tmp');
  const home = join(fixtureDir, 'detect-home');
  mkdirSync(tmp, { recursive: true });
  mkdirSync(home, { recursive: true });
  const env = { JARILO_HOME: home };

  // The committed corpus must itself be invented. A cheap, standing guard: every
  // pattern name is an example-* name.
  assert(CORPUS.patterns.every((p) => p.name.startsWith('example-')), 'the corpus uses invented example-* patterns only');
  assert(CORPUS.positives.length >= 30 && CORPUS.negatives.length >= 30,
    `the corpus has ~30 positives and ~30 negatives (${CORPUS.positives.length} / ${CORPUS.negatives.length})`);

  // ── the precision bar: ZERO false positives, in both modes ──
  for (const mode of ['local', 'gateway'] as const) {
    const negRuns = await inBatches(CORPUS.negatives, 10, (prompt) => runDetect(mode, prompt, { tmp, snapshot: CORPUS.patterns, env }));
    const falsePositives = negRuns
      .map((r, i) => ({ prompt: CORPUS.negatives[i], name: signalledName(r.context), status: r.status }))
      .filter((r) => r.name !== null);
    assert(falsePositives.length === 0,
      `${mode}: ZERO false positives on the ${CORPUS.negatives.length} near-miss negatives`
      + `${falsePositives.length ? ` — fired: ${JSON.stringify(falsePositives.slice(0, 3))}` : ''}`);
    assert(negRuns.every((r) => r.status === 0 && r.stdout === ''), `${mode}: a miss is silent, exit 0`);

    const posRuns = await inBatches(CORPUS.positives, 10, (p) => runDetect(mode, p.prompt, { tmp, snapshot: CORPUS.patterns, env }));
    const misses = posRuns
      .map((r, i) => ({ prompt: CORPUS.positives[i].prompt, expect: CORPUS.positives[i].expect, got: signalledName(r.context) }))
      .filter((r) => r.got !== r.expect);
    assert(misses.length === 0,
      `${mode}: every positive fires exactly its expected pattern (${CORPUS.positives.length - misses.length}/${CORPUS.positives.length})`
      + `${misses.length ? ` — ${JSON.stringify(misses.slice(0, 3))}` : ''}`);
    assert(posRuns.every((r) => (r.context.match(/\[Jarilo pattern signal/g) ?? []).length === 1),
      `${mode}: exactly one signal per prompt, including the prompts that match two patterns`);
  }

  // ── the TS compiler and the hook's copy agree, prompt for prompt ──
  const tsMatch = (prompt: string) => {
    const text = tsFoldQuotes(prompt);
    for (const p of CORPUS.patterns) for (const c of p.cues) if (tsCompileCue(c).test(text)) return p.name;
    return null;
  };
  const allPrompts = [...CORPUS.positives.map((p) => p.prompt), ...CORPUS.negatives];
  const hookRuns = await inBatches(allPrompts, 10, (prompt) => runDetect('local', prompt, { tmp, snapshot: CORPUS.patterns, env }));
  const disagreements = allPrompts.filter((prompt, i) => tsMatch(prompt) !== signalledName(hookRuns[i].context));
  assert(disagreements.length === 0,
    `compileCue in patterns.ts and in the hook agree on all ${allPrompts.length} corpus prompts`
    + `${disagreements.length ? ` — ${JSON.stringify(disagreements.slice(0, 3))}` : ''}`);

  // Beyond the corpus: generated edge cases for the boundary rules, where the
  // two compilers (lookarounds in patterns.ts, a hand check in the hook) are
  // most likely to part ways.
  const edgeCues = ['well-known fact', 'why not?', '(aside) note', 'brže sad', 'naïve approach', 'C++ first',
    'e-mail it', '—dash lead', 'it’s fine', '/\\bre-?run it\\b/i', '/don’t wait/i'];
  const edgeCases = edgeCues.flatMap((cue) => {
    const bare = cue.startsWith('/') ? cue.slice(1).replace(/\/i?$/, '').replace(/\\b|-\?/g, '') : cue;
    return [`x ${bare} y`, `x${bare}y`, bare, `X ${bare.toUpperCase()}!`, `pre-${bare}-post`, `${bare}s`, `_${bare}`, `don't wait, ${bare}`]
      .map((prompt) => ({ cue, prompt }));
  });
  const edgeRuns = await inBatches(edgeCases, 10, ({ cue, prompt }) =>
    runDetect('local', prompt, { tmp, snapshot: [{ name: 'example-edge', cues: [cue], reaction: 'r', links: [] }], env }));
  const edgeDisagreements = edgeCases.filter(({ cue, prompt }, i) =>
    tsCompileCue(cue).test(tsFoldQuotes(prompt)) !== (signalledName(edgeRuns[i].context) === 'example-edge'));
  assert(edgeDisagreements.length === 0,
    `and on ${edgeCases.length} generated edge cases (punctuation ends, hyphens, non-ASCII, apostrophes)`
    + `${edgeDisagreements.length ? ` — ${JSON.stringify(edgeDisagreements.slice(0, 3))}` : ''}`);

  // ── word boundaries, the spec's own example ──
  // The hook does not enforce memory_pattern's 4-character minimum (the
  // snapshot is trusted data), which lets the spec's literal case be run.
  const ratSnapshot = [{ name: 'example-rodent', cues: ['rat'], reaction: 'x', links: [] }];
  for (const prompt of ['the rate is fine', 'pirates ahead', 'rats', 'ratio', 'karate', 'RATE']) {
    const r = await runDetect('local', prompt, { tmp, snapshot: ratSnapshot, env });
    assert(r.stdout === '', `"${prompt}" does not fire a "rat" cue`);
  }
  for (const prompt of ['a rat ran', 'RAT!', 'rat', '(rat)', 'the rat-catcher']) {
    const r = await runDetect('local', prompt, { tmp, snapshot: ratSnapshot, env });
    assert(signalledName(r.context) === 'example-rodent', `"${prompt}" does fire it`);
  }
  const unicode = [{ name: 'example-unicode', cues: ['brže'], reaction: 'x', links: [] }];
  assert((await runDetect('local', 'malo bržeg tempa', { tmp, snapshot: unicode, env })).stdout === '',
    'boundaries are Unicode-aware: "brže" does not fire inside "bržeg" (where \\b would)');
  assert(signalledName((await runDetect('local', 'Malo BRŽE, molim', { tmp, snapshot: unicode, env })).context) === 'example-unicode',
    'and case-folding is Unicode-aware too');

  // ── the signal: exact format, then the 400-byte cap ──
  const exact = await runDetect('local', 'ok, I just need to refactor first', { tmp, snapshot: CORPUS.patterns, env });
  assert(exact.context === '[Jarilo pattern signal — "example-avoidance": matched "just need to refactor first". '
    + 'Ask which concrete deliverable the preparation unblocks. '
    + 'Linked: 00000000-0000-4000-8000-0000000000a1, 00000000-0000-4000-8000-0000000000a2.]',
  `the signal has the specified shape, at most two linked ids (got ${exact.context})`);
  const noLinks = await runDetect('local', 'how hard can it be', { tmp, snapshot: CORPUS.patterns, env });
  assert(noLinks.context === '[Jarilo pattern signal — "example-overpromise": matched "how hard can it be". '
    + 'Ask for the smallest version that could ship.]', `no links, no "Linked:" (got ${noLinks.context})`);
  const punct = await runDetect('local', 'maybe next week', { tmp, snapshot: CORPUS.patterns, env });
  assert(punct.context.includes('Ask what would make now the right time. Linked:'),
    'a reaction that already ends in a full stop does not get a second one');

  const longName = 'example-long-name-thirty-two-ch';
  const oversized = [{
    name: longName,
    cues: [`/${'é'.repeat(30)}|trip this wire${'ž'.repeat(20)}|trip this wire/i`],
    reaction: 'Ž'.repeat(1000),
    links: ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'],
  }];
  const big = await runDetect('local', 'please trip this wire now', { tmp, snapshot: oversized, env });
  assert(Buffer.byteLength(big.context) <= 400, `an oversized reaction is cut to fit 400 bytes (got ${Buffer.byteLength(big.context)})`);
  assert(big.context.startsWith(`[Jarilo pattern signal — "${longName}"`), 'the name is never truncated');
  assert(big.context.endsWith(']') && big.context.includes('…'), 'the cut is marked and the line still closes');

  // ── once per pattern per half; one signal per prompt ──
  const sid = 'detect-once-00001';
  const first = await runDetect('local', 'one more tweak', { tmp, snapshot: CORPUS.patterns, sessionId: sid, env });
  assert(signalledName(first.context) === 'example-avoidance', 'first match fires');
  const firedPath = join(sessionDirectory(tmp).dir, `jarilo-injected-${sid}.fired`);
  assert(readFileSync(firedPath, 'utf8') === '["example-avoidance"]', '.fired records the name');
  assert((statSync(firedPath).mode & 0o777) === 0o600, '.fired is mode 0600');
  const again = await runDetect('local', 'one more pass', { tmp, sessionId: sid, env });
  assert(again.stdout === '', 'the same pattern does not fire twice in one half');
  const both = await runDetect('local', 'one more tweak — how hard can it be', { tmp, sessionId: sid, env });
  assert(signalledName(both.context) === 'example-overpromise',
    'with the first pattern spent, the next matching pattern fires instead');
  assert(readFileSync(firedPath, 'utf8') === '["example-avoidance","example-overpromise"]', 'and is appended to .fired');
  // A new half: the capture hook releases .fired with the marker.
  spawnSync('bash', [CAPTURE_HOOK_SH], {
    input: JSON.stringify({ session_id: sid }), encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, ...hookEnv(), TMPDIR: tmp, JARILO_HOME: home, JARILO_EXTRACTOR: '/nonexistent' },
  });
  assert(!existsSync(firedPath), 'PreCompact/SessionEnd releases .fired');
  const nextHalf = await runDetect('local', 'one more tweak', { tmp, snapshot: CORPUS.patterns, sessionId: sid, env });
  assert(signalledName(nextHalf.context) === 'example-avoidance', 'so the pattern can fire again in the next half');

  // A fire that cannot be recorded is not emitted (it would repeat forever).
  const blockedId = 'detect-blocked-001';
  mkdirSync(join(sessionDirectory(tmp).dir, `jarilo-injected-${blockedId}.fired`), { recursive: true });
  const blocked = await runDetect('local', 'one more tweak', { tmp, snapshot: CORPUS.patterns, sessionId: blockedId, env });
  assert(blocked.status === 0 && blocked.stdout === '', 'an unrecordable fire emits nothing, exit 0');

  // ── kill switch, absent snapshot ──
  const killed = await runDetect('local', 'one more tweak', { tmp, snapshot: CORPUS.patterns, env: { ...env, JARILO_PATTERN_NAG: '0' } });
  assert(killed.stdout === '' && !existsSync(join(sessionDirectory(tmp).dir, `jarilo-injected-${killed.sessionId}.fired`)),
    'JARILO_PATTERN_NAG=0: no signal, nothing recorded');
  const noSnap = await runDetect('local', 'one more tweak', { tmp, env });
  assert(noSnap.status === 0 && noSnap.stdout === '' && noSnap.stderr === '', 'no snapshot: detection silently off');
  const badSnapId = 'detect-badsnap-01';
  writeFileSync(join(sessionDirectory(tmp).dir, `jarilo-injected-${badSnapId}`), '');
  writeFileSync(join(sessionDirectory(tmp).dir, `jarilo-injected-${badSnapId}.patterns`), '{broken');
  const badSnap = await runDetect('local', 'one more tweak', { tmp, sessionId: badSnapId, env });
  assert(badSnap.status === 0 && badSnap.stdout === '', 'unparseable snapshot: detection silently off');

  // ── audit: local only, name and index only ──
  const auditHome = join(fixtureDir, 'detect-audit-home');
  mkdirSync(auditHome, { recursive: true });
  await runDetect('local', 'how hard can it be, really', { tmp, snapshot: CORPUS.patterns, env: { JARILO_HOME: auditHome } });
  await runDetect('gateway', 'how hard can it be, really', { tmp, snapshot: CORPUS.patterns, env: { JARILO_HOME: auditHome } });
  const auditLog = readFileSync(join(auditHome, 'pipeline.log'), 'utf8').trim().split('\n');
  assert(auditLog.length === 1 && / inject pattern=example-overpromise cue=3$/.test(auditLog[0]),
    `local mode audits "pattern=<name> cue=<index>", gateway mode not at all (got ${JSON.stringify(auditLog)})`);
  assert(!auditLog.join('').includes('how hard'), 'the audit line carries neither the prompt nor the cue text');

  // ── the injection prompt: signal appended after the compact view ──
  const stub = makeStubDist('stub-dist-detect', 'ok', { patterns: JSON.stringify(CORPUS.patterns) });
  const injected = await runInjectHook('local', { session_id: 'detect-inject-0001', prompt: 'maybe next week?', cwd: '/w/demo' },
    { TMPDIR: tmp, JARILO_DIST: stub.dist, JARILO_HOME: home });
  const injCtx = JSON.parse(injected.stdout).hookSpecificOutput.additionalContext as string;
  assert(injCtx.startsWith(FRAMING_OK_PREFIX), 'injection prompt: the framing still comes first');
  assert(injCtx.split('\n\n').pop()!.startsWith(SIGNAL_PREFIX) && injCtx.endsWith(']'),
    'injection prompt: the signal is the LAST block, after the compact view');
  assert(injCtx.indexOf('STUB COMPACT') < injCtx.indexOf(SIGNAL_PREFIX), 'and follows the compact view');
  const killedInject = await runInjectHook('local', { session_id: 'detect-inject-0002', prompt: 'maybe next week?', cwd: '/w/demo' },
    { TMPDIR: tmp, JARILO_DIST: stub.dist, JARILO_HOME: home, JARILO_PATTERN_NAG: '0' });
  assert(!killedInject.stdout.includes(SIGNAL_PREFIX), 'kill switch on the injection prompt: no signal');
  assert(existsSync(join(sessionDirectory(tmp).dir, 'jarilo-injected-detect-inject-0002.patterns')),
    'but the snapshot is still written — the kill switch is for the signal, not the data');

  // ── identical in both modes from the same snapshot ──
  const local = await runDetect('local', 'Later, I\'ll look at it.', { tmp, snapshot: CORPUS.patterns, env });
  const gateway = await runDetect('gateway', 'Later, I\'ll look at it.', { tmp, snapshot: CORPUS.patterns, env });
  assert(local.stdout !== '' && local.stdout === gateway.stdout, 'local and gateway emit byte-identical signals');

  // ── tier 1 touches nothing but the two session files ──
  // Every file read, every open, every connection and every fetch this process
  // makes is recorded by a preload, and the dist it would import records itself
  // being loaded. A later prompt must show reads of .patterns and .fired only.
  const probeLog = join(fixtureDir, 'detect-probe.log');
  const probe = join(fixtureDir, 'detect-probe.mjs');
  writeFileSync(probe, [
    "import fs from 'node:fs';",
    "import net from 'node:net';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const LOG = process.env.JARILO_PROBE_LOG;',
    'const append = fs.appendFileSync;',
    'const rec = (o) => append(LOG, JSON.stringify(o) + "\\n");',
    'for (const name of ["readFileSync", "openSync", "readdirSync", "statSync", "existsSync"]) {',
    '  const orig = fs[name];',
    '  fs[name] = function (p, ...rest) { rec({ op: name, path: String(p), flags: rest[0] }); return orig.call(this, p, ...rest); };',
    '}',
    'syncBuiltinESMExports();',
    'const connect = net.Socket.prototype.connect;',
    'net.Socket.prototype.connect = function (...a) { rec({ op: "connect" }); return connect.apply(this, a); };',
    'globalThis.fetch = async () => { rec({ op: "fetch" }); throw new Error("network forbidden on the detection path"); };',
    '',
  ].join('\n'));
  const tripwireDist = join(fixtureDir, 'detect-tripwire-dist');
  for (const f of ['hooks/inject-local.js', 'memory/store.js', 'memory/inject.js', 'memory/embeddings.js']) {
    mkdirSync(join(tripwireDist, f, '..'), { recursive: true });
    writeFileSync(join(tripwireDist, f), `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ op: 'import', path: ${JSON.stringify(f)} }) + '\\n');\n`);
  }
  writeFileSync(join(tripwireDist, 'package.json'), '{"type":"module"}\n');
  const gw = await startStubGateway('ok');
  const gwHome = makeGatewayHome('detect-probe-home', gw.url);
  for (const mode of ['local', 'gateway'] as const) {
    rmSync(probeLog, { force: true });
    const r = await runDetect(mode, 'one more tweak', {
      tmp,
      snapshot: CORPUS.patterns,
      nodeArgs: ['--import', pathToFileURL(probe).href],
      env: { ...env, JARILO_PROBE_LOG: probeLog, JARILO_DIST: tripwireDist, HOME: gwHome, JARILO_PATTERN_SEMANTIC: '1' },
    });
    assert(signalledName(r.context) === 'example-avoidance', `${mode} (probed): the signal still fires`);
    const events = readFileSync(probeLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { op: string; path?: string; flags?: unknown });
    const reads = events.filter((e) => e.op === 'readFileSync').map((e) => basename(e.path ?? ''));
    const sessionFiles = new Set([`jarilo-injected-${r.sessionId}.patterns`, `jarilo-injected-${r.sessionId}.fired`]);
    assert(reads.length > 0 && reads.every((p) => sessionFiles.has(p)),
      `${mode}: the only files read are .patterns and .fired (read: ${JSON.stringify([...new Set(reads)])})`);
    assert(!events.some((e) => e.op === 'connect' || e.op === 'fetch'), `${mode}: no network connection, no fetch`);
    assert(!events.some((e) => e.op === 'import'), `${mode}: nothing from dist is even imported — no store access`);
  }
  assert(gw.requests.length === 0, 'the gateway received no request from a detection-only prompt');

  // Negative control: the same probe on an INJECTION prompt must see the
  // registration read and the fetch, or the assertions above prove nothing.
  rmSync(probeLog, { force: true });
  await runDetect('gateway', 'one more tweak', {
    tmp, claimed: false, nodeArgs: ['--import', pathToFileURL(probe).href],
    env: { ...env, JARILO_PROBE_LOG: probeLog, HOME: gwHome },
  });
  const control = readFileSync(probeLog, 'utf8');
  assert(control.includes('"op":"fetch"') && control.includes('.claude.json'),
    'control: the probe does catch a fetch and a foreign read when they happen');
  await gw.close();

  // Single-digit milliseconds past node startup, measured on the HOOK itself:
  // a maximum-size snapshot (12 patterns x 12 cues, half of them regex) against
  // no snapshot, on a 4,000-character prompt that matches nothing. Interleaved
  // runs, medians compared, so machine load affects both sides alike.
  const maxSnapshot = Array.from({ length: 12 }, (_, p) => ({
    name: `example-max-${p}`,
    cues: Array.from({ length: 12 }, (_, c) => (c % 2 ? `/\\bword${p}x${c}(alpha|beta)\\b/i` : `some phrase ${p} ${c} here`)),
    reaction: 'r',
    links: [],
  }));
  const timing = { none: [] as number[], max: [] as number[] };
  const longPrompt = 'x '.repeat(2000);
  for (let i = 0; i < 7; i++) {
    for (const kind of ['none', 'max'] as const) {
      const id = `detect-time-${kind}-${String(i).padStart(3, '0')}`;
      writeFileSync(join(sessionDirectory(tmp).dir, `jarilo-injected-${id}`), '');
      if (kind === 'max') writeFileSync(join(sessionDirectory(tmp).dir, `jarilo-injected-${id}.patterns`), JSON.stringify(maxSnapshot));
      const started = process.hrtime.bigint();
      spawnSync('node', [INJECT_HOOK, '--mode', 'local'], {
        input: JSON.stringify({ session_id: id, prompt: longPrompt, cwd: '/w' }),
        env: { ...process.env, ...hookEnv(), TMPDIR: tmp, JARILO_HOME: home },
      });
      timing[kind].push(Number(process.hrtime.bigint() - started) / 1e6);
    }
  }
  const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const cost = median(timing.max) - median(timing.none);
  assert(cost < 10, `tier 1 on a maximum snapshot costs under 10 ms past node startup (${cost.toFixed(1)} ms)`);
}

// ── Tier-2 semantic match (v0.4 Phase 4) ───────────────────────────

async function testTier2Semantic() {
  console.log('\n[27] Tier-2 semantic match: gated, local-only, strict, calibration band, embed failure silent');

  const tmp = join(fixtureDir, 'semantic-tmp');
  const home = join(fixtureDir, 'semantic-home');
  mkdirSync(tmp, { recursive: true });
  mkdirSync(home, { recursive: true });

  // A stub embedder over a 3-dimensional space. The exemplar sits on the x
  // axis; a "paraphrase" lands at cosine 0.85 from it, anything else is
  // orthogonal. "explode" and "stall" drive the failure paths.
  const stub = makeStubDist('stub-dist-semantic', 'ok', {
    embedBody: [
      'if (text.includes("explode")) throw new Error("ollama is down");',
      'if (text.includes("stall")) return new Promise(() => {});',
      'if (text.includes("paraphrase")) return [0.85, Math.sqrt(1 - 0.85 * 0.85), 0];',
      'return [0, 0, 1];',
    ].join('\n  '),
  });
  const embedCalls = () => {
    try {
      return readFileSync(stub.log, 'utf8').trim().split('\n').filter(Boolean)
        .map((l) => JSON.parse(l) as { embed?: string; mode?: string }).filter((e) => e.embed !== undefined);
    } catch { return []; }
  };

  const snapshot = [
    { name: 'example-tier1', cues: ['one more tweak'], reaction: 'Tier one', links: [] },
    {
      name: 'example-semantic', cues: ['a cue nobody will ever type'], reaction: 'Ask what the delay protects',
      links: [], exemplarVectors: [[1, 0, 0]],
    },
  ];
  const long = (s: string) => `${s} ${'and some more ordinary words to carry it past the minimum length'.repeat(2)}`;
  const paraphrase = long('here is a paraphrase of the exemplar');
  const env = (extra: Record<string, string> = {}) => ({ JARILO_HOME: home, JARILO_DIST: stub.dist, ...extra });
  const auditLines = () => {
    try { return readFileSync(join(home, 'pipeline.log'), 'utf8').trim().split('\n'); } catch { return []; }
  };

  // ── off by default ──
  const off = await runDetect('local', paraphrase, { tmp, snapshot, env: env() });
  assert(off.stdout === '' && embedCalls().length === 0, 'off by default: no signal, no embedding');

  // ── on, local: a paraphrase at >= threshold fires ──
  const on = await runDetect('local', paraphrase, { tmp, snapshot, env: env({ JARILO_PATTERN_SEMANTIC: '1' }) });
  assert(on.context === '[Jarilo pattern signal — "example-semantic": matched exemplar. Ask what the delay protects.]',
    `JARILO_PATTERN_SEMANTIC=1: a paraphrase fires, and the signal says "matched exemplar" (got ${on.context})`);
  const calls = embedCalls();
  assert(calls.length === 1 && calls[0].mode === 'document', 'one embedding, with the DOCUMENT prefix');
  assert(readFileSync(join(sessionDirectory(tmp).dir, `jarilo-injected-${on.sessionId}.fired`), 'utf8') === '["example-semantic"]',
    'the same .fired rules apply');
  assert(auditLines().some((l) => / inject pattern=example-semantic semscore=0\.850 mode=live would_fire=1$/.test(l)),
    'the score sits in the [0.60, 0.95] calibration band, so it is logged: name and score only');
  assert(auditLines().every((l) => !l.includes('paraphrase')), 'and the prompt never is');
  const again = await runDetect('local', paraphrase, { tmp, snapshot, sessionId: on.sessionId, env: env({ JARILO_PATTERN_SEMANTIC: '1' }) });
  assert(again.stdout === '', 'once per pattern per half, tier 2 included');

  // ── the threshold is strict and configurable; the band is logged regardless ──
  const before = auditLines().length;
  const strict = await runDetect('local', paraphrase, { tmp, snapshot, env: env({ JARILO_PATTERN_SEMANTIC: '1', JARILO_PATTERN_THRESHOLD: '0.9' }) });
  assert(strict.stdout === '', 'JARILO_PATTERN_THRESHOLD=0.9: a 0.85 paraphrase does not fire');
  assert(auditLines().slice(before).some((l) => /semscore=0\.850 mode=live would_fire=0$/.test(l)), 'but its score is still logged for calibration');
  const far = await runDetect('local', long('something entirely unrelated'), { tmp, snapshot, env: env({ JARILO_PATTERN_SEMANTIC: '1' }) });
  assert(far.stdout === '', 'an unrelated prompt does not fire');

  // ── gateway: off regardless of env ──
  rmSync(stub.log, { force: true });
  const gw = await runDetect('gateway', paraphrase, { tmp, snapshot, env: env({ JARILO_PATTERN_SEMANTIC: '1' }) });
  assert(gw.stdout === '' && embedCalls().length === 0, 'gateway mode: tier 2 never runs, whatever the env says');

  // ── only when tier 1 missed, only for long prompts ──
  rmSync(stub.log, { force: true });
  const t1 = await runDetect('local', long('one more tweak and a paraphrase'), { tmp, snapshot, env: env({ JARILO_PATTERN_SEMANTIC: '1' }) });
  assert(signalledName(t1.context) === 'example-tier1' && embedCalls().length === 0, 'a tier-1 hit never reaches tier 2');
  const short = await runDetect('local', 'a short paraphrase', { tmp, snapshot, env: env({ JARILO_PATTERN_SEMANTIC: '1' }) });
  assert(short.stdout === '' && embedCalls().length === 0, 'a prompt under 80 characters is not embedded');

  // ── embed failure: silent to the model, exit 0 ──
  const boom = await runDetect('local', long('paraphrase that will explode'), { tmp, snapshot, env: env({ JARILO_PATTERN_SEMANTIC: '1' }) });
  assert(boom.status === 0 && boom.stdout === '', 'an embed failure leaves the prompt unsignalled, exit 0');
  assert(/semantic tier skipped \(ollama is down\)/.test(boom.stderr), 'and says why on stderr only — never a failure marker');
  const started = Date.now();
  const stall = await runDetect('local', long('paraphrase that will stall'), { tmp, snapshot, env: env({ JARILO_PATTERN_SEMANTIC: '1' }) });
  assert(stall.status === 0 && stall.stdout === '' && Date.now() - started < 10_000,
    `a hung embedder is bounded: skipped, exit 0 (${Date.now() - started} ms)`);
  const noEmbed = makeStubDist('stub-dist-no-embed', 'ok');
  const missing = await runDetect('local', paraphrase, { tmp, snapshot, env: { JARILO_HOME: home, JARILO_DIST: noEmbed.dist, JARILO_PATTERN_SEMANTIC: '1' } });
  assert(missing.status === 0 && missing.stdout === '', 'a dist without embeddings.js: skipped, exit 0');
}
