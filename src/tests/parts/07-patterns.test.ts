// Pattern tripwires: create, update, mute, and the snapshot the hook writes. Every pattern is invented.

import { sessionDirectory } from '../../session-files.js';
import { statSync, readFileSync, mkdirSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { EMBEDDING_DIM } from '../../types/memory.js';
import { embed } from '../../memory/embeddings.js';
import { searchByEmbedding } from '../../memory/store.js';
import { buildContextWindow } from '../../memory/inject.js';
import type { TestKit } from '../pipeline.test.js';

// Taken from the kit when the part runs, so the tests below read as they did in pipeline.test.ts.
let deleteAllPatterns: TestKit['deleteAllPatterns'];
let callTool: TestKit['callTool'];
let EXAMPLE_PATTERN: TestKit['EXAMPLE_PATTERN'];
let assert: TestKit['assert'];
let patternPoints: TestKit['patternPoints'];
let qdrant: TestKit['qdrant'];
let TEST_COLLECTION: TestKit['TEST_COLLECTION'];
let PATTERN_SECRET: TestKit['PATTERN_SECRET'];
let fixtureDir: TestKit['fixtureDir'];
let runInjectHook: TestKit['runInjectHook'];
let startStubGateway: TestKit['startStubGateway'];
let callToolParts: TestKit['callToolParts'];
let makeGatewayHome: TestKit['makeGatewayHome'];
let FRAMING_OK_PREFIX: TestKit['FRAMING_OK_PREFIX'];
let CAPTURE_HOOK_SH: TestKit['CAPTURE_HOOK_SH'];
let SANDBOX_HOOK: TestKit['SANDBOX_HOOK'];
let makeStubDist: TestKit['makeStubDist'];
let hookEnv: TestKit['hookEnv'];

export default async function (kit: TestKit): Promise<void> {
  ({
    deleteAllPatterns, callTool, EXAMPLE_PATTERN, assert, patternPoints, qdrant,
    TEST_COLLECTION, PATTERN_SECRET, fixtureDir, runInjectHook, startStubGateway,
    callToolParts, makeGatewayHome, FRAMING_OK_PREFIX, CAPTURE_HOOK_SH, SANDBOX_HOOK,
    makeStubDist, hookEnv,
  } = kit);

  await testPatternLifecycle();
  await testPatternsSnapshot();
}

async function testPatternLifecycle() {
  console.log('\n[24] Patterns as data: memory_pattern round-trips, refusals, protections');
  const { listPatterns } = await import('../../memory/patterns.js');
  const { pruneMemories, findNearDuplicate } = await import('../../memory/store.js');
  const logFile = process.env.JARILO_LOG!;
  const logOffset = (() => { try { return statSync(logFile).size; } catch { return 0; } })();

  await deleteAllPatterns();

  // ── create ──
  const created = await callTool('memory_pattern', { action: 'create', ...EXAMPLE_PATTERN });
  assert(!created.isError && /^Pattern created: "example-avoidance" \(active, id: [0-9a-f-]{36}\)/.test(created.text),
    `create succeeds and names the pattern (got: ${created.text.slice(0, 120)})`);
  let points = await patternPoints();
  assert(points.length === 1, `exactly one pattern point exists (got ${points.length})`);
  const point = points[0];
  const id = String(point.id);
  const p = point.payload;
  assert(p.patternName === 'example-avoidance', 'patternName is stamped on the payload');
  assert(JSON.stringify(p.patternCues) === JSON.stringify(EXAMPLE_PATTERN.cues), 'patternCues stored verbatim');
  assert(p.patternReaction === EXAMPLE_PATTERN.reaction, 'patternReaction stored');
  assert(Array.isArray(p.patternExemplarVectors) && (p.patternExemplarVectors as number[][]).length === 1
    && (p.patternExemplarVectors as number[][])[0].length === EMBEDDING_DIM,
    'one exemplar vector of the embedding dimension, computed at save');
  const docVector = await embed(EXAMPLE_PATTERN.exemplars[0], 'document');
  const storedEx = (p.patternExemplarVectors as number[][])[0];
  assert(storedEx.every((v, i) => Math.abs(v - docVector[i]) < 1e-6),
    'the exemplar vector uses the DOCUMENT prefix (identical to embed(…, "document"))');
  assert(JSON.stringify(p.patternLinks) === JSON.stringify(EXAMPLE_PATTERN.links), 'patternLinks stored');
  assert(p.content === EXAMPLE_PATTERN.description, "the memory's content is the description");
  assert(JSON.stringify(p.tags) === '["pattern:active"]',
    `no project tag by default — patterns are about the person (tags: ${JSON.stringify(p.tags)})`);
  assert(p.tier === 'long', 'stored long-tier');
  const createdAt = p.createdAt as string;
  const descVector = point.vector;

  const withProject = await callTool('memory_pattern', {
    action: 'create', ...EXAMPLE_PATTERN, name: 'example-scoped', project: 'demo',
  });
  points = await patternPoints();
  const scoped = points.find((x) => x.payload.patternName === 'example-scoped');
  assert(!withProject.isError && JSON.stringify(scoped?.payload.tags) === '["project:demo","pattern:active"]',
    'an explicit project param does tag the pattern');

  // ── refusals, with exact messages, and nothing written ──
  const refusals: Array<[string, Record<string, unknown>, string]> = [
    ['duplicate name', { ...EXAMPLE_PATTERN },
      'memory_pattern: a pattern named "example-avoidance" already exists; use action "update"'],
    ['invalid regex', { ...EXAMPLE_PATTERN, name: 'example-two', cues: ['/(unclosed/'] },
      'memory_pattern: cue 1: invalid regex: Invalid regular expression: /(unclosed/: Unterminated group'],
    ['regex flag beyond i', { ...EXAMPLE_PATTERN, name: 'example-two', cues: ['ok cue', '/x+y/g'] },
      'memory_pattern: cue 2: regex flags "g" are not allowed; only "i" is'],
    ['empty-matching regex', { ...EXAMPLE_PATTERN, name: 'example-two', cues: ['/(maybe)?/'] },
      'memory_pattern: cue 1: regex matches the empty string, so it would fire on every prompt'],
    ['bad name', { ...EXAMPLE_PATTERN, name: 'Bad_Name' },
      'memory_pattern: name must match /^[a-z0-9-]{3,32}$/ (kebab-case, 3-32 characters); got "Bad_Name"'],
    ['name too short', { ...EXAMPLE_PATTERN, name: 'ab' },
      'memory_pattern: name must match /^[a-z0-9-]{3,32}$/ (kebab-case, 3-32 characters); got "ab"'],
    ['no cues', { ...EXAMPLE_PATTERN, name: 'example-two', cues: [] },
      'memory_pattern: cues must be a list of 1-12 strings; got 0'],
    ['13 cues', { ...EXAMPLE_PATTERN, name: 'example-two', cues: Array.from({ length: 13 }, (_, i) => `cue number ${i}`) },
      'memory_pattern: cues must be a list of 1-12 strings; got 13'],
    ['cue too short', { ...EXAMPLE_PATTERN, name: 'example-two', cues: ['abc'] },
      'memory_pattern: cue 1: must be 4-120 characters; got 3'],
    ['cue too long', { ...EXAMPLE_PATTERN, name: 'example-two', cues: ['x'.repeat(121)] },
      'memory_pattern: cue 1: must be 4-120 characters; got 121'],
    ['reaction too long', { ...EXAMPLE_PATTERN, name: 'example-two', reaction: 'r'.repeat(201) },
      'memory_pattern: reaction must be at most 200 characters; got 201'],
    ['multi-line reaction', { ...EXAMPLE_PATTERN, name: 'example-two', reaction: 'line one\nline two' },
      'memory_pattern: reaction must be a single line'],
    ['missing reaction', { ...EXAMPLE_PATTERN, name: 'example-two', reaction: undefined },
      'memory_pattern: reaction is required: one line telling the assistant what to do'],
    ['missing description', { ...EXAMPLE_PATTERN, name: 'example-two', description: undefined },
      'memory_pattern: description is required: one paragraph saying what the pattern is'],
    ['5 exemplars', { ...EXAMPLE_PATTERN, name: 'example-two', exemplars: ['a', 'b', 'c', 'd', 'e'] },
      'memory_pattern: exemplars must be a list of at most 4 strings; got 5'],
    ['exemplar too long', { ...EXAMPLE_PATTERN, name: 'example-two', exemplars: ['e'.repeat(301)] },
      'memory_pattern: exemplar 1: must be at most 300 characters; got 301'],
    ['9 links', { ...EXAMPLE_PATTERN, name: 'example-two', links: Array.from({ length: 9 }, () => EXAMPLE_PATTERN.links[0]) },
      'memory_pattern: links must be a list of at most 8 memory ids; got 9'],
    ['malformed link', { ...EXAMPLE_PATTERN, name: 'example-two', links: ['not an id!'] },
      'memory_pattern: link 1: must be a memory id; got "not an id!"'],
    ['nested quantifier', { ...EXAMPLE_PATTERN, name: 'example-two', cues: ['/(\\w+\\s?)+$/'] },
      'memory_pattern: cue 1: regex contains a repeated group inside a repetition, which can take exponential time; rewrite it without one'],
    ['backreference', { ...EXAMPLE_PATTERN, name: 'example-two', cues: ['/(ab)c\\1/'] },
      'memory_pattern: cue 1: regex contains a backreference, which can take exponential time; rewrite it without one'],
  ];
  for (const [label, args, expected] of refusals) {
    const r = await callTool('memory_pattern', { action: 'create', ...args });
    assert(r.isError && r.text === expected, `${label}: refused with the exact message (got: ${JSON.stringify(r.text)})`);
  }
  assert((await patternPoints()).length === 2, 'no refused call wrote anything');

  // ── update in place ──
  const upd = await callTool('memory_pattern', {
    action: 'update', name: 'example-avoidance', reaction: 'Ask what ships first', cues: ['just need to refactor first'],
  });
  assert(!upd.isError && upd.text.startsWith('Pattern updated in place: "example-avoidance"'), 'update by name succeeds');
  points = await patternPoints();
  let mine = points.find((x) => String(x.id) === id)!;
  assert(points.length === 2, 'update wrote no new point');
  assert(mine.payload.patternReaction === 'Ask what ships first', 'the reaction changed');
  assert(JSON.stringify(mine.payload.patternCues) === '["just need to refactor first"]', 'the cues changed');
  assert(mine.payload.createdAt === createdAt, 'createdAt is preserved');
  assert(mine.payload.patternName === 'example-avoidance', 'the name is unchanged');
  assert(mine.vector.every((v, i) => v === descVector[i]), 'description unchanged, so its vector was not recomputed');
  assert((mine.payload.patternExemplarVectors as number[][])[0].every((v, i) => v === storedEx[i]),
    'exemplars unchanged, so their vectors were kept');

  await callTool('memory_pattern', {
    action: 'update', patternId: id,
    exemplars: ['Before the feature I want the folder structure tidy', 'Let me polish the helpers first'],
    description: 'Invented test pattern: deferring delivery behind preparation work.',
  });
  mine = (await patternPoints()).find((x) => String(x.id) === id)!;
  assert((mine.payload.patternExemplarVectors as number[][]).length === 2, 'an exemplar change re-embeds every exemplar');
  assert(!mine.vector.every((v, i) => v === descVector[i]), 'a description change re-embeds the content vector');
  assert(mine.payload.content === 'Invented test pattern: deferring delivery behind preparation work.', 'content updated');

  const rename = await callTool('memory_pattern', { action: 'update', patternId: id, name: 'something-else' });
  assert(rename.isError && rename.text === `memory_pattern: pattern ${id} is named "example-avoidance", not "something-else"; names cannot be changed`,
    `names are immutable (got: ${rename.text})`);
  const missing = await callTool('memory_pattern', { action: 'update', name: 'no-such-pattern', reaction: 'x' });
  assert(missing.isError && missing.text === 'memory_pattern: no pattern named "no-such-pattern"', 'an unknown name is reported, not guessed');
  const badUpdate = await callTool('memory_pattern', { action: 'update', name: 'example-avoidance', cues: ['/[ab/'] });
  assert(badUpdate.isError && /^memory_pattern: cue 1: invalid regex: /.test(badUpdate.text), 'update validates too');
  mine = (await patternPoints()).find((x) => String(x.id) === id)!;
  assert(JSON.stringify(mine.payload.patternCues) === '["just need to refactor first"]', 'a refused update changed nothing');

  // ── mute / unmute ──
  const before = JSON.stringify({ ...mine.payload, tags: undefined, patternUpdatedAt: undefined });
  const muted = await callTool('memory_pattern', { action: 'mute', name: 'example-avoidance' });
  assert(!muted.isError && muted.text.startsWith('Pattern muted: "example-avoidance" (muted'), 'mute succeeds');
  mine = (await patternPoints()).find((x) => String(x.id) === id)!;
  assert(JSON.stringify(mine.payload.tags) === '["pattern:muted"]', 'mute is a tag swap');
  assert(JSON.stringify({ ...mine.payload, tags: undefined, patternUpdatedAt: undefined }) === before,
    'a muted pattern keeps every other field — cues, reaction, exemplars, vectors, links, description');
  assert((await listPatterns({ status: 'active' })).every((x) => x.name !== 'example-avoidance'), 'muted is not active');
  const unmuted = await callTool('memory_pattern', { action: 'unmute', patternId: id });
  mine = (await patternPoints()).find((x) => String(x.id) === id)!;
  assert(!unmuted.isError && JSON.stringify(mine.payload.tags) === '["pattern:active"]', 'unmute swaps it back');

  // ── list ──
  const list = await callTool('memory_pattern', { action: 'list' });
  assert(/- example-avoidance \[active\] — 1 cue, 2 exemplars, 1 link/.test(list.text), `list shows names and counts (got: ${list.text.slice(0, 200)})`);
  assert(!list.text.includes('just need to refactor first'), 'list does NOT show cues without verbose');
  const verbose = await callTool('memory_pattern', { action: 'list', verbose: true });
  assert(verbose.text.includes('cue 1: just need to refactor first'), 'verbose list does');
  assert(list.text.indexOf('example-avoidance') < list.text.indexOf('example-scoped'), 'list is in creation order');

  // ── findable like anything else ──
  const search = await callTool('memory_search', { query: 'deferring delivery behind preparation work' });
  assert(search.text.includes('Invented test pattern: deferring delivery behind preparation work.'),
    'memory_search finds a pattern by its description');

  // ── protections ──
  const nearDup = await findNearDuplicate(mine.vector);
  assert(nearDup === null || !nearDup.memory.tags.some((t) => t.startsWith('pattern:')),
    'dedup never matches a pattern, even against its own vector');
  const neighbours = await searchByEmbedding(mine.vector, 10, 0, { excludeKind: 'episode', excludeTags: ['pattern:active', 'pattern:muted'] });
  assert(neighbours.every((n) => !n.memory.tags.some((t) => t.startsWith('pattern:'))),
    'arbitration neighbours (excludeTags) never include a pattern');
  await qdrant.setPayload(TEST_COLLECTION, {
    points: [id], payload: { lastAccessed: '2000-01-01T00:00:00.000Z', importance: 0.1, accessCount: 0 },
  });
  await pruneMemories();
  assert((await patternPoints()).some((x) => String(x.id) === id), 'a fully decayed pattern is NOT pruned');
  await qdrant.setPayload(TEST_COLLECTION, { points: [id], payload: { lastAccessed: new Date().toISOString(), importance: 0.8 } });
  const ctx = await buildContextWindow('deferring delivery behind preparation work', 20);
  const core = ctx.split('## Core Memories')[1]?.split('\n## ')[0] ?? '';
  assert(!core.includes('Invented test pattern'), 'a pattern is never pinned into Core Memories');

  // ── privacy: nothing but the name in the log ──
  let tail = '';
  try { tail = readFileSync(logFile).subarray(logOffset).toString('utf8'); } catch { /* no log, nothing leaked */ }
  assert(!tail.includes(PATTERN_SECRET) && !tail.includes('just need to refactor first'),
    'no description, cue, reaction or exemplar text reached jarilo.log');

  await deleteAllPatterns();
}

async function testPatternsSnapshot() {
  console.log('\n[25] The patterns snapshot rides the bundle: both modes, 0600, released, degradation');
  await deleteAllPatterns();

  // Two active patterns (one with exemplars), one muted. Creation order is the
  // snapshot order, so they are created in a known sequence.
  await callTool('memory_pattern', {
    action: 'create', name: 'example-first', description: 'Invented: first test pattern.',
    cues: ['just need to refactor first'], reaction: 'Ask what ships first',
    exemplars: ['tidy the folders before the feature'], links: ['00000000-0000-4000-8000-000000000001'],
  });
  await callTool('memory_pattern', {
    action: 'create', name: 'example-second', description: 'Invented: second test pattern.',
    cues: ['/\\bmaybe next week\\b/i'], reaction: 'Name the date',
  });
  await callTool('memory_pattern', {
    action: 'create', name: 'example-muted', description: 'Invented: muted test pattern.',
    cues: ['some muted phrase'], reaction: 'Should never appear',
  });
  await callTool('memory_pattern', { action: 'mute', name: 'example-muted' });

  const tmp = join(fixtureDir, 'snapshot-tmp');
  mkdirSync(tmp, { recursive: true });
  const marker = (id: string) => join(sessionDirectory(tmp).dir, `jarilo-injected-${id}`);
  const payload = (id: string) => ({ session_id: id, prompt: 'what was I doing with the scheduler', cwd: '/workspace/demo' });

  // ── the same store, through both modes ──
  const realDist = join(new URL('../../..', import.meta.url).pathname, 'dist');
  const localRun = await runInjectHook('local', payload('snap-local-0001'), { TMPDIR: tmp, JARILO_DIST: realDist });
  const forwarding = await startStubGateway('ok', { forward: (args) => callToolParts('memory_load', args) });
  const home = makeGatewayHome('gw-home-snapshot', forwarding.url, { project: 'demo' });
  const gatewayRun = await runInjectHook('gateway', payload('snap-gatew-0001'), { TMPDIR: tmp, HOME: home });
  await forwarding.close();

  assert(localRun.status === 0 && localRun.stdout.includes(FRAMING_OK_PREFIX), `local: injected from the real store (${localRun.stderr.slice(0, 160)})`);
  assert(gatewayRun.status === 0 && gatewayRun.stdout.includes(FRAMING_OK_PREFIX), `gateway: injected from the real store (${gatewayRun.stderr.slice(0, 160)})`);

  const localSnap = `${marker('snap-local-0001')}.patterns`;
  const gatewaySnap = `${marker('snap-gatew-0001')}.patterns`;
  assert(existsSync(localSnap) && existsSync(gatewaySnap), 'both modes wrote <marker>.patterns on injection');
  const localBytes = readFileSync(localSnap);
  assert(localBytes.equals(readFileSync(gatewaySnap)), 'the snapshot is byte-identical across modes for the same store');
  for (const f of [localSnap, gatewaySnap]) {
    assert((statSync(f).mode & 0o777) === 0o600, `${basename(f)} is mode 0600`);
  }
  assert(readdirSync(sessionDirectory(tmp).dir).every((n) => !n.endsWith('.tmp')), 'no temp file is left behind (write-then-rename)');

  const snap = JSON.parse(localBytes.toString('utf8')) as Array<Record<string, unknown>>;
  assert(JSON.stringify(snap.map((e) => e.name)) === '["example-first","example-second"]',
    `active patterns only, in creation order (got ${JSON.stringify(snap.map((e) => e.name))})`);
  assert(JSON.stringify(Object.keys(snap[0])) === '["name","cues","reaction","links","exemplarVectors"]',
    `entry shape is { name, cues, reaction, links, exemplarVectors? } (got ${JSON.stringify(Object.keys(snap[0]))})`);
  assert(!('exemplarVectors' in snap[1]), 'exemplarVectors is absent for a pattern without exemplars');
  assert((snap[0].exemplarVectors as number[][])[0].length === EMBEDDING_DIM, 'exemplar vectors travel in full');
  assert(!localBytes.toString('utf8').includes('example-muted') && !localBytes.toString('utf8').includes('Should never appear'),
    'a muted pattern is absent entirely');
  assert(!localBytes.toString('utf8').includes('Invented:'), 'descriptions do not travel — the hook has no use for them');

  // ── released by both capture hooks, with the marker ──
  const captureEnv = {
    ...process.env, ...hookEnv(), TMPDIR: tmp, JARILO_HOME: join(fixtureDir, 'snapshot-home'), JARILO_EXTRACTOR: '/nonexistent/extract.js',
  };
  for (const [label, cmd, args, id] of [
    ['capture-session.sh', 'bash', [CAPTURE_HOOK_SH], 'snap-local-0001'],
    ['sandbox-capture.mjs', 'node', [SANDBOX_HOOK], 'snap-gatew-0001'],
  ] as const) {
    writeFileSync(`${marker(id)}.fired`, '["example-first"]');
    const r = spawnSync(cmd, [...args], {
      input: JSON.stringify({ session_id: id, transcript_path: join(fixtureDir, 'none.jsonl'), cwd: '/workspace/demo' }),
      encoding: 'utf8', timeout: 20_000, env: captureEnv,
    });
    assert(r.status === 0, `${label}: exit 0`);
    for (const suffix of ['', '.context', '.patterns', '.fired']) {
      assert(!existsSync(`${marker(id)}${suffix}`), `${label}: releases <marker>${suffix}`);
    }
  }

  // ── a v0.3.6 gateway: two parts, everything else intact ──
  const old = await startStubGateway('two-part');
  const oldHome = makeGatewayHome('gw-home-two-part', old.url, { project: 'demo' });
  const oldRun = await runInjectHook('gateway', payload('snap-old-gw-001'), { TMPDIR: tmp, HOME: oldHome });
  await old.close();
  assert(oldRun.status === 0 && oldRun.stdout.includes('STUB COMPACT') && oldRun.stdout.includes(FRAMING_OK_PREFIX),
    'old gateway: the compact view is still injected');
  assert(existsSync(`${marker('snap-old-gw-001')}.context`), 'old gateway: the full context file is still written');
  assert(!existsSync(`${marker('snap-old-gw-001')}.patterns`), 'old gateway: no snapshot, so detection is off');
  assert(/no patterns snapshot in this bundle/.test(oldRun.stderr), 'old gateway: says so once on stderr');
  assert(!oldRun.stdout.includes('pattern'), 'and nothing about it reaches the model');

  // A stale dist on the host is the same case.
  const staleDist = makeStubDist('stub-dist-no-patterns', 'ok', { patterns: null });
  const staleRun = await runInjectHook('local', payload('snap-stale-0001'), { TMPDIR: tmp, JARILO_DIST: staleDist.dist });
  assert(staleRun.stdout.includes('STUB COMPACT') && !existsSync(`${marker('snap-stale-0001')}.patterns`)
    && /no patterns snapshot/.test(staleRun.stderr), 'a dist without the snapshot: injected, detection off, one note');

  // A third part that is not a JSON array is refused, not published.
  const garbage = makeStubDist('stub-dist-garbage-patterns', 'ok', { patterns: '{"not":"an array"}' });
  const garbageRun = await runInjectHook('local', payload('snap-garbg-0001'), { TMPDIR: tmp, JARILO_DIST: garbage.dist });
  assert(!existsSync(`${marker('snap-garbg-0001')}.patterns`) && /not a JSON array/.test(garbageRun.stderr),
    'a snapshot that is not a JSON array is not written');

  // ── a fresh claim never inherits a stale snapshot ──
  // The TTL-reclaim case: no SessionEnd ran, so last half's files are still
  // there. A failed fetch must leave detection OFF, not matching old cues.
  const staleId = 'snap-reclm-0001';
  writeFileSync(`${marker(staleId)}.patterns`, '[{"name":"stale","cues":["stale cue"],"reaction":"x","links":[]}]');
  writeFileSync(`${marker(staleId)}.fired`, '["stale"]');
  const throwing = makeStubDist('stub-dist-snap-throw', 'throw');
  await runInjectHook('local', payload(staleId), { TMPDIR: tmp, JARILO_DIST: throwing.dist });
  assert(!existsSync(`${marker(staleId)}.patterns`) && !existsSync(`${marker(staleId)}.fired`),
    'a claim resets the half: a failed fetch leaves no snapshot and no fired list behind');

  await deleteAllPatterns();
}
