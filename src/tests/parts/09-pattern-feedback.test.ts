// Pattern tripwires: the feedback loop, intuition naming, the review fixes; goals have one door.

import { sessionDirectory } from '../../session-files.js';
import { statSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sliceTranscript, isTrivial } from '../../pipeline/transcript.js';
import { buildExtractionPrompt } from '../../pipeline/prompts.js';
import { processSession, arbitrate } from '../../pipeline/extract.js';
import { storeEpisode, getMemoriesByTag, storeMemory, searchByEmbedding } from '../../memory/store.js';
import { buildContextWindow, buildContextBundle } from '../../memory/inject.js';
import { EMBEDDING_DIM } from '../../types/memory.js';
import { createOrUpdateGoal } from '../../memory/goals.js';
import { embed } from '../../memory/embeddings.js';
import type { TestKit } from '../pipeline.test.js';

// Taken from the kit when the part runs, so the tests below read as they did in pipeline.test.ts.
let warmStoreClients: TestKit['warmStoreClients'];
let SIGNAL_AVOID: TestKit['SIGNAL_AVOID'];
let writeFixture: TestKit['writeFixture'];
let hookAttachment: TestKit['hookAttachment'];
let SIGNAL_DEFER: TestKit['SIGNAL_DEFER'];
let assert: TestKit['assert'];
let qdrant: TestKit['qdrant'];
let TEST_COLLECTION: TestKit['TEST_COLLECTION'];
let callTool: TestKit['callTool'];
let deleteAllPatterns: TestKit['deleteAllPatterns'];
let fixtureDir: TestKit['fixtureDir'];
let runDetect: TestKit['runDetect'];
let signalledName: TestKit['signalledName'];
let CORPUS: TestKit['CORPUS'];
let makeStubDist: TestKit['makeStubDist'];
let runInjectHook: TestKit['runInjectHook'];
let patternPoints: TestKit['patternPoints'];

export default async function (kit: TestKit): Promise<void> {
  ({
    warmStoreClients, SIGNAL_AVOID, writeFixture, hookAttachment, SIGNAL_DEFER, assert, qdrant,
    TEST_COLLECTION, callTool, deleteAllPatterns, fixtureDir, runDetect, signalledName, CORPUS,
    makeStubDist, runInjectHook, patternPoints,
  } = kit);

  await testPatternFeedbackLoop();
  await testIntuitionNaming();
  await testPatternReviewFixes();
  await testGoalsOneDoor();
}

async function testPatternFeedbackLoop() {
  console.log('\n[28] Feedback loop: slicer keeps signal lines only, outcomes on the episode, a bare 7-day count');
  await warmStoreClients();
  const { resolvePatternOutcomes } = await import('../../pipeline/extract.js');
  const logFile = process.env.JARILO_LOG!;
  const logOffset = (() => { try { return statSync(logFile).size; } catch { return 0; } })();

  // ── the slicer ──
  const injectionText = [
    '[Jarilo memory — compact view auto-injected. The FULL context is at /tmp/x.context; read it.]',
    '',
    '## Remember',
    '- MEMORY TEXT THAT MUST NOT BE RE-EXTRACTED',
    '- a memory quoting [Jarilo pattern signal — "example-quoted": matched "x". not a signal.]',
    '',
    '(compact view — full context: /tmp/x.context)',
    '',
    SIGNAL_AVOID,
  ].join('\n');
  const transcript = writeFixture('pattern-feedback.jsonl', [
    { type: 'user', message: { role: 'user', content: 'Let me do one more tweak on the exporter.' } },
    hookAttachment(injectionText),
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Before that tweak: which deliverable does it unblock?' }] } },
    { type: 'user', message: { role: 'user', content: 'Fair. None — shipping the exporter as is.' } },
    hookAttachment(SIGNAL_DEFER),
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Shipped. Moving on to the docs.' }] } },
    { type: 'attachment', attachment: { type: 'some_other_attachment', content: [SIGNAL_AVOID] } },
    hookAttachment('[Jarilo pattern signal — "example-sidechain": matched "x". y.]', { isSidechain: true }),
    { type: 'user', message: { role: 'user', content: 'Great, done for today.' } },
  ]);
  const slice = sliceTranscript(transcript);
  assert(slice.text.includes(`SYSTEM NOTE: ${SIGNAL_AVOID}`) && slice.text.includes(`SYSTEM NOTE: ${SIGNAL_DEFER}`),
    'the slice carries each signal line as a SYSTEM NOTE');
  assert(!slice.text.includes('MEMORY TEXT THAT MUST NOT') && !slice.text.includes('Jarilo memory — compact view'),
    'and NOTHING else from the attachment — the injected memory is not re-extracted');
  assert(!slice.text.includes('example-quoted'), 'a memory that merely quotes the prefix is not a signal');
  assert(!slice.text.includes('example-sidechain'), 'sidechain attachments are dropped');
  assert((slice.text.match(/SYSTEM NOTE/g) ?? []).length === 2, 'only hook_additional_context attachments count');
  const order = ['one more tweak on the exporter', `SYSTEM NOTE: ${SIGNAL_AVOID}`, 'which deliverable does it unblock',
    'shipping the exporter as is', `SYSTEM NOTE: ${SIGNAL_DEFER}`, 'Moving on to the docs'].map((t) => slice.text.indexOf(t));
  assert(order.every((pos, i) => pos >= 0 && (i === 0 || pos > order[i - 1])), 'each note sits at its position in the conversation');
  assert(JSON.stringify(slice.patternSignals) === '["example-avoidance","example-deferral"]', 'patternSignals lists the signalled names in order');

  const shortTranscript = writeFixture('pattern-trivial.jsonl', [
    { type: 'user', message: { role: 'user', content: 'one more tweak' } },
    hookAttachment(SIGNAL_AVOID),
    hookAttachment(SIGNAL_DEFER),
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
    { type: 'user', message: { role: 'user', content: 'bye' } },
  ]);
  assert(isTrivial(sliceTranscript(shortTranscript)), 'signal notes do not count toward the triviality threshold');

  // ── the prompt asks only when there is something to ask about ──
  const base = { project: 'test', today: '2026-10-09', conversation: 'USER: hi' };
  const without = buildExtractionPrompt(base);
  assert(!without.includes('patternOutcomes') && without === buildExtractionPrompt({ ...base, patternSignals: [] }),
    'no signals: the extraction prompt is exactly what it was');
  const withSignals = buildExtractionPrompt({ ...base, patternSignals: ['example-avoidance', 'example-deferral', 'example-avoidance'] });
  assert(withSignals.includes('"patternOutcomes"') && withSignals.includes('The signalled names are exactly: "example-avoidance", "example-deferral".'),
    'with signals: patternOutcomes is asked for, naming exactly the signalled patterns');
  assert(/When it is unclear, false/.test(withSignals), 'and "when unclear, false" is in the rules');

  // ── the allowlist, in code ──
  const resolved = resolvePatternOutcomes(
    [{ name: 'example-deferral', engaged: true }, { name: 'example-invented', engaged: true }],
    ['example-avoidance', 'example-deferral'],
  );
  assert(JSON.stringify(resolved) === '[{"name":"example-avoidance","engaged":false},{"name":"example-deferral","engaged":true}]',
    `a signalled pattern with no verdict is recorded as not engaged; an invented name is dropped (got ${JSON.stringify(resolved)})`);
  const twice = resolvePatternOutcomes([{ name: 'example-avoidance', engaged: true }], ['example-avoidance', 'example-avoidance']);
  assert(twice.length === 2 && twice.every((o) => o.engaged),
    'a pattern signalled in both halves of one slice records two fires, not one');

  // ── end to end: transcript → extractor verdict → episode ──
  let promptSeen = '';
  const result = await processSession({
    sessionId: 'pattern-feedback-01',
    transcriptPath: transcript,
    cwd: '/home/ubuntu/test',
    project: 'test',
    enqueuedAt: new Date().toISOString(),
  }, {
    runExtraction: async (prompt: string) => {
      promptSeen = prompt;
      return {
        facts: [],
        episode: {
          summary: 'Invented session: shipped the exporter instead of tweaking it further.',
          keyDecisions: [], newFacts: [], sentiment: 'positive' as const,
        },
        patternOutcomes: [
          { name: 'example-avoidance', engaged: true },
          { name: 'example-unsignalled', engaged: true },
        ],
      };
    },
    runArbitration: async () => [],
  });
  assert(promptSeen.includes(`SYSTEM NOTE: ${SIGNAL_AVOID}`) && promptSeen.includes('Rules for patternOutcomes'),
    'the extractor saw the notes and was asked about them');
  assert(result.status === 'stored' && !!result.episodeId && result.patternOutcomes === 2,
    `the episode was stored with two outcomes (status ${result.status}, outcomes ${result.patternOutcomes})`);
  const stored = (await qdrant.retrieve(TEST_COLLECTION, { ids: [result.episodeId!], with_payload: true }))[0].payload as Record<string, unknown>;
  assert(JSON.stringify(stored.patternOutcomes) === '[{"name":"example-avoidance","engaged":true},{"name":"example-deferral","engaged":false}]',
    `the verdict landed on the episode (got ${JSON.stringify(stored.patternOutcomes)})`);
  let tail = '';
  try { tail = readFileSync(logFile).subarray(logOffset).toString('utf8'); } catch { /* no log */ }
  assert(/pattern outcomes dropped: names were not signalled in this session/.test(tail),
    'an outcome naming an unsignalled pattern is dropped with a warning');
  assert(!tail.includes('example-unsignalled'), 'which logs a count, never the model-supplied name');

  // ── backward compatible ──
  const plain = await storeEpisode({
    sessionId: 'pattern-feedback-plain', summary: 'Invented session with no signals at all.',
    keyDecisions: [], newFacts: [], memoryIds: [], sentiment: 'neutral',
  });
  const plainPayload = (await qdrant.retrieve(TEST_COLLECTION, { ids: [plain.id], with_payload: true }))[0].payload as Record<string, unknown>;
  assert(!('patternOutcomes' in plainPayload), 'an episode without signals is stored without the field');
  const { getRecentEpisodes } = await import('../../memory/store.js');
  const hydrated = (await getRecentEpisodes(10)).find((e) => e.id === plain.id);
  assert(!!hydrated && hydrated.patternOutcomes === undefined, 'and reads back without it');

  // ── surfacing: a bare count, two patterns at most, last 7 days only ──
  const more = await storeEpisode({
    sessionId: 'pattern-feedback-02', summary: 'Invented second session.', keyDecisions: [], newFacts: [], memoryIds: [],
    sentiment: 'neutral',
    patternOutcomes: [{ name: 'example-deferral', engaged: false }, { name: 'example-zeta', engaged: false }],
  });
  const old = await storeEpisode({
    sessionId: 'pattern-feedback-03', summary: 'Invented old session.', keyDecisions: [], newFacts: [], memoryIds: [],
    sentiment: 'neutral', patternOutcomes: [{ name: 'example-ancient', engaged: true }],
  });
  await qdrant.setPayload(TEST_COLLECTION, {
    points: [old.id], payload: { createdAt: new Date(Date.now() - 8 * 86_400_000).toISOString() },
  });

  const expectedLine = '- Pattern signals (7d): example-deferral fired 2×, engaged 0×; example-avoidance fired 1×, engaged 1×';
  const full = await buildContextWindow('exporter shipping', 20, 'test');
  assert(full.includes(`## Session Prompts`) && full.includes(expectedLine),
    `the full context carries the line in Session Prompts (most-fired first, two at most)`);
  assert(!full.includes('example-zeta') && !full.includes('example-ancient'),
    'a third pattern and an 8-day-old fire are not counted');
  const promptsSection = full.split('## Session Prompts')[1].split('\n## ')[0];
  assert(promptsSection.includes(expectedLine), 'inside the prompts area specifically');
  const bundle = await buildContextBundle('exporter shipping', 20, 'test', { consolidate: false });
  assert(bundle.compact.includes(expectedLine), 'the compact rendering carries the same line (section 5)');
  assert(!/Pattern signals \(7d\):[^\n]*(should|try|consider|because)/i.test(full), 'no advice is attached to the count');

  // memory_pattern list reports fires this week, when there are any.
  await callTool('memory_pattern', {
    action: 'create', name: 'example-avoidance', description: 'Invented: test pattern for the fire count.',
    cues: ['one more tweak'], reaction: 'Ask what it unblocks',
  });
  const listed = await callTool('memory_pattern', { action: 'list' });
  assert(/example-avoidance \[active\] — 1 cue, 0 exemplars, 0 links, fired 1× this week \(engaged 1×\)/.test(listed.text),
    `memory_pattern list shows fired-this-week (got ${listed.text.slice(0, 200)})`);

  // Without fires the line is absent and the render is as before.
  await qdrant.delete(TEST_COLLECTION, { points: [result.episodeId!, more.id, old.id, plain.id] });
  const quiet = await buildContextWindow('exporter shipping', 20, 'test');
  assert(!quiet.includes('Pattern signals'), 'no fires in the window: no line at all');
  await deleteAllPatterns();
}

// ── Intuition naming (v0.4 Phase 6) ─────────────────────────────────

async function testIntuitionNaming() {
  console.log('\n[29] memory_intuition names the tripwires that fired, never their cues');
  await warmStoreClients();

  const tmp = join(fixtureDir, 'intuition-tmp');
  mkdirSync(tmp, { recursive: true });
  const saved = { TMPDIR: process.env.TMPDIR, CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID };
  process.env.TMPDIR = tmp;
  process.env.CLAUDE_CODE_SESSION_ID = 'intuition-sess-0001';
  try {
    await callTool('memory_pattern', {
      action: 'create', name: 'example-alpha', description: 'Invented: intuition naming pattern.',
      cues: ['a secret cue phrase'], reaction: 'Invented reaction',
    });
    const quiet = await callTool('memory_intuition', {});
    assert(!quiet.text.includes('Pattern signals'), 'nothing fired: no pattern line');

    writeFileSync(join(sessionDirectory(tmp).dir, 'jarilo-injected-intuition-sess-0001.fired'), '["example-alpha"]');
    const ep = await storeEpisode({
      sessionId: 'intuition-naming', summary: 'Invented session for intuition naming.', keyDecisions: [], newFacts: [],
      memoryIds: [], sentiment: 'neutral',
      patternOutcomes: [{ name: 'example-beta', engaged: true }, { name: 'example-alpha', engaged: false }],
    });

    const named = await callTool('memory_intuition', {});
    assert(named.text.includes('- Pattern signals this session half: example-alpha'),
      `this half's fires are named, from the hook's .fired file (got ${named.text.slice(0, 300)})`);
    assert(named.text.includes('- Pattern signals (7d): example-alpha fired 1× (engaged 0×); example-beta fired 1× (engaged 1×)'),
      'the last 7 days are named with counts');
    assert(!named.text.includes('a secret cue phrase') && !named.text.includes('Invented reaction'),
      'no cue and no reaction in the output');

    process.env.CLAUDE_CODE_SESSION_ID = '../../etc/passwd';
    const hostile = await callTool('memory_intuition', {});
    assert(!hostile.text.includes('this session half'), 'a session id outside the character class reads nothing');

    const injected = await buildContextWindow('intuition naming', 20, 'test');
    assert(!injected.includes('Pattern signals this session half'),
      'injection does not repeat it — Session Prompts already carries the 7-day count');

    await qdrant.delete(TEST_COLLECTION, { points: [ep.id] });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await deleteAllPatterns();
  }
}

async function testPatternReviewFixes() {
  console.log('\n[30] v0.4 review: regex time bound, signal round trip, no tripwire-caused writes, pattern guards');
  await warmStoreClients();
  const { extractSignalLines } = await import('../../pipeline/transcript.js');

  const tmp = join(fixtureDir, 'review04-tmp');
  const home = join(fixtureDir, 'review04-home');
  mkdirSync(tmp, { recursive: true });
  mkdirSync(home, { recursive: true });
  const env = { JARILO_HOME: home };

  // ── a catastrophic regex cannot stall the prompt ──
  // The hook trusts its snapshot, so a cue memory_pattern would now refuse can
  // still be planted — exactly the case the time bound exists for.
  const evil = [
    { name: 'example-backtrack', cues: ['/(\\w+\\s?)+$/'], reaction: 'never', links: [] },
    { name: 'example-after', cues: ['plain phrase here'], reaction: 'Still reachable', links: [] },
  ];
  const stallPrompt = `${'a'.repeat(60)}! plain phrase here`;
  const t0 = Date.now();
  const stalled = await runDetect('local', stallPrompt, { tmp, snapshot: evil, env });
  const elapsed = Date.now() - t0;
  assert(stalled.status === 0 && elapsed < 5_000, `a backtracking regex is cut off: exit 0 in ${elapsed} ms (unbounded: minutes)`);
  assert(signalledName(stalled.context) === 'example-after', 'and the next pattern is still evaluated on the same prompt');
  assert(/example-backtrack cue 1 exceeded 50 ms; skipped on this prompt/.test(stalled.stderr),
    'the timeout is noted on stderr, by name and index');
  assert(JSON.stringify(JSON.parse(readFileSync(join(sessionDirectory(tmp).dir, `jarilo-injected-${stalled.sessionId}.fired`), 'utf8'))) === '["example-after"]',
    '.fired records only what signalled — a timeout is not a fire (memory_intuition reads that file)');
  assert(readFileSync(join(home, 'pipeline.log'), 'utf8').includes('pattern=example-backtrack cue=1 status=timeout'),
    'and audited as a timeout');
  const t1 = Date.now();
  const later = await runDetect('local', stallPrompt, { tmp, sessionId: stalled.sessionId, env });
  assert(later.status === 0 && Date.now() - t1 < 5_000, `a later prompt is bounded the same way (${Date.now() - t1} ms)`);
  // Two pathological cues, one healthy one between them: each costs at most
  // its own timeout and the healthy one is still evaluated.
  const twoBad = [{ name: 'example-twobad', cues: ['/(\\w+\\s?)+$/', '/\\bhealthy cue\\b/', '/(\\w+\\s?)*$/'], reaction: 'r', links: [] }];
  const both = await runDetect('local', `${'b'.repeat(60)}! healthy cue`, { tmp, snapshot: twoBad, env });
  assert(signalledName(both.context) === 'example-twobad' && (both.stderr.match(/exceeded 50 ms/g) ?? []).length === 2,
    'a timed-out cue never takes the cues after it down with it');

  // ── the signal the hook renders is the signal the slicer parses ──
  // Hand-written strings in the slicer tests would stay green if the hook's
  // format changed; real hook output cannot.
  const plain = await runDetect('local', 'one more tweak', { tmp, snapshot: CORPUS.patterns, env });
  const oversized = await runDetect('local', 'please trip this wire now', {
    tmp, env,
    snapshot: [{ name: 'example-long-name-thirty-two-ch', cues: ['trip this wire'], reaction: 'Ž'.repeat(1000),
      links: ['00000000-0000-4000-8000-000000000001'] }],
  });
  const semanticStub = makeStubDist('stub-dist-roundtrip', 'ok', { embedBody: 'return [1, 0, 0];' });
  const exemplar = await runDetect('local', `${'an utterance long enough to be embedded by the semantic tier '.repeat(2)}`, {
    tmp, env: { ...env, JARILO_DIST: semanticStub.dist, JARILO_PATTERN_SEMANTIC: '1' },
    snapshot: [{ name: 'example-exemplar', cues: ['never typed cue'], reaction: 'r', links: [], exemplarVectors: [[1, 0, 0]] }],
  });
  const injStub = makeStubDist('stub-dist-roundtrip-inject', 'ok', { patterns: JSON.stringify(CORPUS.patterns) });
  const inj = await runInjectHook('local', { session_id: 'review04-inject-01', prompt: 'how hard can it be', cwd: '/w/demo' },
    { TMPDIR: tmp, JARILO_DIST: injStub.dist, JARILO_HOME: home });
  const injCtx = JSON.parse(inj.stdout).hookSpecificOutput.additionalContext as string;
  for (const [label, ctx, name] of [
    ['plain', plain.context, 'example-avoidance'],
    ['truncated', oversized.context, 'example-long-name-thirty-two-ch'],
    ['exemplar', exemplar.context, 'example-exemplar'],
    ['injection block', injCtx, 'example-overpromise'],
  ] as const) {
    const parsed = extractSignalLines({ type: 'hook_additional_context', content: [ctx] });
    assert(parsed.length === 1 && parsed[0].name === name, `round trip, ${label}: the slicer parses the hook's own signal`);
  }
  assert(/ patterns=3( |$)/m.test(readFileSync(join(home, 'pipeline.log'), 'utf8')),
    'the status=ok audit line says how many patterns this half carries');
  const stale = makeStubDist('stub-dist-review04-stale', 'ok', { patterns: null });
  await runInjectHook('local', { session_id: 'review04-stale-01', prompt: 'hi there', cwd: '/w/demo' },
    { TMPDIR: tmp, JARILO_DIST: stale.dist, JARILO_HOME: home });
  assert(/status=ok .* patterns=absent/.test(readFileSync(join(home, 'pipeline.log'), 'utf8')),
    'and patterns=absent when detection is off — the degradation is greppable');

  // ── a tripwire causes no write beyond .fired ──
  await warmStoreClients();
  const transcript = writeFixture('review04-feedback.jsonl', [
    { type: 'user', message: { role: 'user', content: 'Let me do one more tweak on the exporter.' } },
    hookAttachment(SIGNAL_AVOID),
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'What does the tweak unblock?' }] } },
    { type: 'user', message: { role: 'user', content: 'Nothing. Shipping it; the exporter uses gzip framing.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Shipped with gzip framing.' }] } },
  ]);
  let promptSeen = '';
  const result = await processSession({
    sessionId: 'review04-feedback', transcriptPath: transcript, cwd: '/w/test', project: 'test',
    enqueuedAt: new Date().toISOString(),
  }, {
    runExtraction: async (prompt: string) => {
      promptSeen = prompt;
      return {
        facts: [
          { content: 'The review04 exporter uses gzip framing.', tier: 'mid' as const, tags: ['project:test'], importance: 0.5 },
          { content: 'The user showed example-avoidance by asking for one more tweak.', tier: 'long' as const, tags: [], importance: 0.7 },
          { content: 'A Jarilo pattern signal fired about a tweak.', tier: 'mid' as const, tags: [], importance: 0.5 },
        ],
        episode: { summary: 'Invented: shipped the review04 exporter.', keyDecisions: [], newFacts: [], sentiment: 'positive' as const },
        patternOutcomes: [{ name: 'example-avoidance', engaged: true }],
      };
    },
    runArbitration: async (prompt: string) => {
      const indices = [...prompt.matchAll(/CANDIDATE (\d+)/g)].map((m) => Number(m[1]));
      return indices.map((index) => ({ index, action: 'ADD' as const }));
    },
  });
  assert(/never use a note, or the cue or reaction it quotes, as material/i.test(promptSeen),
    'the extraction prompt forbids using a SYSTEM NOTE as material');
  assert(result.extracted === 1 && result.counts.add === 1,
    `facts naming the signalled pattern or quoting the signal are dropped in code (extracted ${result.extracted})`);
  await qdrant.delete(TEST_COLLECTION, {
    filter: { must: [{ key: 'sessionId', match: { value: 'review04-feedback' } }] },
  });

  // ── patterns cannot be superseded, goal-updated or forged ──
  await deleteAllPatterns();
  await callTool('memory_pattern', {
    action: 'create', name: 'example-guarded', description: 'Invented: a pattern the guards must protect.',
    cues: ['guarded phrase'], reaction: 'r',
  });
  const guarded = (await patternPoints())[0];
  const guardedId = String(guarded.id);
  await callTool('memory_save', {
    content: 'Invented replacement text aimed at a pattern.', tier: 'mid', tags: ['project:test'], supersedes: [guardedId],
  });
  let after = (await qdrant.retrieve(TEST_COLLECTION, { ids: [guardedId], with_payload: true }))[0].payload as Record<string, unknown>;
  assert((after.confidence as number) > 0 && (after.tags as string[]).includes('pattern:active'),
    'memory_save supersedes: [patternId] does not disarm the pattern');
  const goalHit = await callTool('memory_goal', { goalId: guardedId, description: 'hijack', status: 'completed' });
  after = (await qdrant.retrieve(TEST_COLLECTION, { ids: [guardedId], with_payload: true }))[0].payload as Record<string, unknown>;
  assert(/No goal found/.test(goalHit.text) && after.content === 'Invented: a pattern the guards must protect.',
    'memory_goal with a pattern id is refused and changes nothing');
  const forged = await callTool('memory_save', {
    content: 'Invented memory that tries to tag itself as a pattern.', tier: 'mid', tags: ['pattern:active', 'project:test'],
  });
  const forgedId = /Memory saved: ([0-9a-f-]{36})/.exec(forged.text)?.[1] ?? '';
  const forgedPayload = (await qdrant.retrieve(TEST_COLLECTION, { ids: [forgedId], with_payload: true }))[0]?.payload as Record<string, unknown>;
  assert(!!forgedPayload && JSON.stringify(forgedPayload.tags) === '["project:test"]',
    `reserved pattern:* tags are stripped from anything that is not a pattern (tags: ${JSON.stringify(forgedPayload?.tags)})`);
  await qdrant.delete(TEST_COLLECTION, { points: [forgedId] });

  // ── the snapshot's vectors are rounded ──
  await callTool('memory_pattern', { action: 'update', name: 'example-guarded', exemplars: ['an invented exemplar utterance'] });
  const { patternsSnapshot } = await import('../../memory/inject.js');
  const snap = JSON.parse(await patternsSnapshot()) as Array<{ exemplarVectors?: number[][] }>;
  const values = snap[0].exemplarVectors?.[0] ?? [];
  assert(values.length === EMBEDDING_DIM && values.every((x) => Math.round(x * 1e4) / 1e4 === x),
    'snapshot exemplar vectors are rounded to 4 decimals');
  await deleteAllPatterns();
}

// ── v0.4 review fixes ──────────────────────────────────────────────

async function testGoalsOneDoor() {
  console.log('\n[31] Goals have one door: extracted facts cannot mint or retire one');

  const logFile = process.env.JARILO_LOG!;
  const logFrom = (offset: number) => {
    try { return readFileSync(logFile).subarray(offset).toString('utf8'); } catch { return ''; }
  };
  const logSize = () => { try { return statSync(logFile).size; } catch { return 0; } };
  const stripWarnings = (text: string) => text.split('\n').filter((l) => l.includes('reserved tags stripped'));

  const transcript = writeFixture('onedoor.jsonl', [
    { type: 'user', message: { role: 'user', content: 'Moved the archive exporter along today.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Recorded; the exporter now emits.' }] } },
    { type: 'user', message: { role: 'user', content: 'Good, carry on tomorrow.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Will do.' }] } },
    { type: 'user', message: { role: 'user', content: 'Thanks.' } },
  ]);
  const entry = (sessionId: string) => ({
    sessionId, transcriptPath: transcript, cwd: '/home/ubuntu/test', project: 'test',
    enqueuedAt: new Date().toISOString(),
  });

  const goal = await createOrUpdateGoal({
    description: 'Ship the quarterly archive exporter',
    status: 'active',
    tags: ['project:test'],
  });
  const goalsBefore = (await getMemoriesByTag('goal:active')).map((g) => g.id).sort();
  const stale = await storeMemory({
    content: 'The zebra crossing sensor reports in millimetres.',
    tier: 'mid', tags: ['project:test'], sessionId: 'onedoor-seed', importance: 0.5,
  });

  // ── ADD and UPDATE alike, with goalUpdates through the same run ──
  const added = 'Invented fact that tries to mint a goal by tagging itself.';
  const updated = 'The zebra crossing sensor reports in centimetres since the firmware update.';
  const before = logSize();
  const result = await processSession(entry('onedoor-01'), {
    runExtraction: async () => ({
      facts: [
        { content: added, tier: 'mid' as const, tags: ['project:test', 'goal:active', 'pattern:active', 'exporter'], importance: 0.6 },
        { content: updated, tier: 'mid' as const, tags: ['project:test', 'goal:completed', 'sensor'], importance: 0.6 },
      ],
      episode: null,
      goalUpdates: [{ goalId: goal.id, progress: 'exporter now emitting', status: 'active' as const }],
    }),
    runArbitration: async () => [
      { index: 0, action: 'ADD' as const },
      { index: 1, action: 'UPDATE' as const, targetId: stale.id, content: updated },
    ],
  });
  assert(result.status === 'stored', `the run stored (got ${result.status})`);

  const stored = await searchByEmbedding(await embed(added, 'document'), 5, 0);
  const mintAttempt = stored.find((r) => r.memory.content === added);
  assert(JSON.stringify(mintAttempt?.memory.tags) === '["project:test","exporter"]',
    `the ADD stored the fact with its reserved tags gone and the rest intact (got ${JSON.stringify(mintAttempt?.memory.tags)})`);

  const successors = await searchByEmbedding(await embed(updated, 'document'), 5, 0);
  const successor = successors.find((r) => r.memory.content === updated);
  assert(JSON.stringify(successor?.memory.tags) === '["project:test","sensor"]',
    `so did the UPDATE (got ${JSON.stringify(successor?.memory.tags)})`);
  const staleAfter = (await qdrant.retrieve(TEST_COLLECTION, { ids: [stale.id], with_payload: true }))[0].payload as Record<string, unknown>;
  assert(staleAfter.confidence === 0, 'and that UPDATE still retired its target');

  const activeGoals = await getMemoriesByTag('goal:active');
  assert(JSON.stringify(activeGoals.map((g) => g.id).sort()) === JSON.stringify(goalsBefore),
    `no goal was minted: the active set is unchanged (${goalsBefore.length} before, ${activeGoals.length} after)`);
  assert(result.goalsUpdated === 1, `goalUpdates in the same run still applied (got ${result.goalsUpdated})`);
  assert(activeGoals.find((g) => g.id === goal.id)?.content.includes('exporter now emitting') === true,
    'and its progress landed in place');

  const warnings = stripWarnings(logFrom(before));
  assert(warnings.length === 1, `exactly one warn for the run (got ${warnings.length})`);
  assert(/"facts":2/.test(warnings[0] ?? ''), `carrying the count (got ${warnings[0]})`);
  assert(!/goal:|pattern:|exporter|zebra/.test(warnings[0] ?? ''), 'and nothing but the count');

  // ── nothing reserved, nothing said ──
  const quiet = logSize();
  await processSession(entry('onedoor-02'), {
    runExtraction: async () => ({
      facts: [{ content: 'A perfectly ordinary fact about the walrus enclosure.', tier: 'mid' as const, tags: ['project:test', 'goals'], importance: 0.5 }],
      episode: null,
    }),
    runArbitration: async () => [{ index: 0, action: 'ADD' as const }],
  });
  assert(stripWarnings(logFrom(quiet)).length === 0, 'a run with nothing reserved logs no warn');
  const walrus = (await searchByEmbedding(await embed('walrus enclosure', 'document'), 5, 0))
    .find((r) => r.memory.content.includes('walrus'));
  assert(walrus?.memory.tags.includes('goals') === true, 'and a tag merely starting with "goal" is kept');

  // ── and a fact cannot retire one either ──
  // The strip would otherwise make this worse than it was. A goal-tagged fact
  // that arbitration merges into the goal it resembles used to retire the goal
  // and leave a tagged successor; stripped, it would retire the goal and leave a
  // plain fact, and the goal would be gone with nothing to say so.
  const lookalike = 'Ship the quarterly archive exporter, now emitting to the bucket';
  await processSession(entry('onedoor-03'), {
    runExtraction: async () => ({
      facts: [{ content: lookalike, tier: 'mid' as const, tags: ['project:test', 'goal:active'], importance: 0.6 }],
      episode: null,
    }),
    runArbitration: async () => [{ index: 0, action: 'UPDATE' as const, targetId: goal.id, content: lookalike }],
  });
  const goalAfter = (await qdrant.retrieve(TEST_COLLECTION, { ids: [goal.id], with_payload: true }))[0].payload as Record<string, unknown>;
  assert((goalAfter.confidence as number) > 0, `an UPDATE aimed at a goal does not retire it (confidence ${goalAfter.confidence})`);
  assert((await getMemoriesByTag('goal:active')).some((g) => g.id === goal.id), 'the goal is still active');

  // Hiding goals from arbitration must not lose the fact instead. Dedup ran
  // against goals too, so a completion fact, which reads almost exactly like
  // its goal, was ADDed and then dropped at debug level.
  const stored3 = (await searchByEmbedding(await embed(lookalike, 'document'), 5, 0))
    .filter((r) => r.memory.content === lookalike);
  assert(stored3.length === 1, `the fact itself is stored, not dropped as a duplicate of the goal (got ${stored3.length})`);
  assert(JSON.stringify(stored3[0]?.memory.tags) === '["project:test"]',
    `and stored as a plain fact (got ${JSON.stringify(stored3[0]?.memory.tags)})`);

  // Dedup still bounds it: the repeat matches the fact stored above.
  await processSession(entry('onedoor-03b'), {
    runExtraction: async () => ({
      facts: [{ content: lookalike, tier: 'mid' as const, tags: ['project:test'], importance: 0.6 }],
      episode: null,
    }),
    runArbitration: async () => [{ index: 0, action: 'ADD' as const }],
  });
  const repeated = (await searchByEmbedding(await embed(lookalike, 'document'), 5, 0))
    .filter((r) => r.memory.content === lookalike);
  assert(repeated.length === 1, `saying it again adds nothing (got ${repeated.length})`);

  // memory_consolidate can still carry a goal tag. That one IS claiming to be a
  // goal, so it keeps deduping against them rather than minting a twin.
  const goalsNow = (await getMemoriesByTag('goal:active')).map((g) => g.id).sort();
  const liveGoal = (await getMemoriesByTag('goal:active')).find((g) => g.id === goal.id)!;
  const { consolidateSession } = await import('../../memory/consolidation.js');
  await consolidateSession({
    sessionId: 'onedoor-tool',
    memories: [{ content: liveGoal.content, tier: 'mid', tags: ['project:test', 'goal:active'], importance: 0.6 }],
  });
  assert(JSON.stringify((await getMemoriesByTag('goal:active')).map((g) => g.id).sort()) === JSON.stringify(goalsNow),
    'a goal-tagged memory from the tool still dedups against goals');

  await processSession(entry('onedoor-04'), {
    runExtraction: async () => ({
      facts: [{ content: 'The quarterly archive exporter goal no longer applies at all', tier: 'mid' as const, tags: ['project:test'], importance: 0.6 }],
      episode: null,
    }),
    runArbitration: async () => [{ index: 0, action: 'DELETE' as const, targetId: goal.id }],
  });
  const goalAfterDelete = (await qdrant.retrieve(TEST_COLLECTION, { ids: [goal.id], with_payload: true }))[0].payload as Record<string, unknown>;
  assert((goalAfterDelete.confidence as number) > 0, `a DELETE aimed at a goal does not retire it (confidence ${goalAfterDelete.confidence})`);

  // Completed and abandoned goals are records, and are out of reach the same way.
  const finished = await createOrUpdateGoal({ description: 'Migrate the walrus telemetry to the new bucket', status: 'completed', tags: ['project:test'] });
  let shown = '';
  await arbitrate(
    [{ content: 'Migrate the walrus telemetry to the new bucket', tier: 'mid', tags: ['project:test'], importance: 0.5 }],
    async (prompt: string) => { shown = prompt; return []; },
  );
  assert(!shown.includes(goal.id) && !shown.includes(finished.id), 'goals are never offered to arbitration as neighbours');
}
