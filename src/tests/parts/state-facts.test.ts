// State facts: "how things stand right now" is stored as state — always mid-tier,
// replaced by the next state, not kept alive by being shown, shown with its date.

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestKit } from '../pipeline.test.js';

const OWNER = 'stf-owner';
const PROJECT = 'example-state';
const RULE = '- A [state] memory says how something stood when it was written. When a candidate shows that state has moved on, UPDATE the [state] neighbour with the candidate\'s statement alone (the old state is over; do not merge it in), or DELETE it when the candidate only shows that it is over. A [state] candidate never updates a neighbour that is not [state].';
const ENDED = '- If the session itself later corrected or reversed something, record only where it ended — never the version that was abandoned.';
const SPLIT = '- When a moment has both — something was done or decided, and something is still pending — write TWO facts: the lasting one with its reason and figures, and, only if the pending part matters, a second short one marked as state.';

/** The arbitration prompt for UNLABELLED, as it was written before state facts existed. */
const BEFORE = "You are the write-arbitration step of a persistent memory system. For each candidate fact extracted from a finished session, decide how it should change what is already stored.\n\nToday's date: 2026-01-02\n\nReturn ONLY a JSON object, no prose before or after:\n\n{\n  \"verdicts\": [\n    { \"index\": 0, \"action\": \"ADD\" | \"UPDATE\" | \"DELETE\" | \"NOOP\", \"targetId\": \"...\", \"content\": \"...\" }\n  ]\n}\n\nEmit exactly one verdict per candidate, using the candidate's index.\n\nActions:\n- ADD — genuinely new information. No stored memory covers this subject. Omit targetId and content.\n- UPDATE — a stored memory covers the same subject but is now incomplete, outdated, or wrong. Set targetId to that memory's id, and content to the full merged statement that should replace it. The merged content must stand alone and must preserve any still-true detail from the old memory: it REPLACES the old one, so anything you leave out is forgotten.\n- DELETE — a stored memory is now false and the session establishes that, with nothing to keep. Set targetId. The candidate itself is discarded.\n- NOOP — a stored memory already says this. Nothing is written.\n\nJudgement:\n- Prefer UPDATE over ADD whenever a neighbour is about the same subject. Two memories on one subject is the failure mode being avoided; a single current memory is the goal.\n- Prefer NOOP over ADD when the candidate adds no information a neighbour lacks, even if worded differently.\n- Only UPDATE or DELETE when you are confident the neighbour is really the same subject. High similarity is not the same thing: two different preferences, two different bugs, or two different dates can score alike. When in doubt, ADD.\n- Never use a targetId that does not appear in that candidate's neighbour list.\n\nCANDIDATE 0\n  new fact: The heron export is weekly.\n  already stored, most similar first:\n    - id: n-1\n      created: 2026-01-01T00:00:00.000Z  tier: mid  similarity: 0.900\n      content: The heron export is monthly.\n    - id: n-2\n      created: 2025-12-01T00:00:00.000Z  tier: long  similarity: 0.750\n      content: The heron export uses CSV.\n\nCANDIDATE 1\n  new fact: The stork importer is written in Go.\n  already stored, most similar first:\n    (nothing similar is stored)\n\nJSON only.";

const UNLABELLED = {
  today: '2026-01-02',
  candidates: [
    { index: 0, content: 'The heron export is weekly.', neighbors: [
      { id: 'n-1', content: 'The heron export is monthly.', createdAt: '2026-01-01T00:00:00.000Z', tier: 'mid', score: 0.9 },
      { id: 'n-2', content: 'The heron export uses CSV.', createdAt: '2025-12-01T00:00:00.000Z', tier: 'long', score: 0.75 },
    ] },
    { index: 1, content: 'The stork importer is written in Go.', neighbors: [] },
  ],
};

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[state-facts] How things stand is stored as state: mid-tier, replaced, not kept alive by being shown');

  const { assert } = kit;
  const { runAsOwner } = await import('../../owner.js');
  const { db } = await import('../../memory/db.js');
  const { storeMemory, ensureCollection, promoteMemories, pruneMemories } = await import('../../memory/store.js');
  const { consolidateSession } = await import('../../memory/consolidation.js');
  const { multiHopRetrieve } = await import('../../memory/retrieval.js');
  const { calculateImportance } = await import('../../memory/decay.js');
  const { buildContextBundle } = await import('../../memory/inject.js');
  const { storeLink } = await import('../../cache/redis.js');
  const { arbitrate, processSession } = await import('../../pipeline/extract.js');
  const { buildArbitrationPrompt } = await import('../../pipeline/prompts.js');

  const as = <T>(fn: () => Promise<T>): Promise<T> => runAsOwner(OWNER, fn);
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const mk = (content: string, extra: Record<string, unknown> = {}) => as(() => storeMemory({
    content, tier: 'mid', tags: [`project:${PROJECT}`], sessionId: 's-stftest', importance: 0.5, ...extra,
  } as Parameters<typeof storeMemory>[0]));
  const set = (id: string, payload: Record<string, unknown>) =>
    as(() => db.setPayload({ points: [id], payload, wait: true }));
  const payload = async (id: string) =>
    ((await as(() => db.retrieve({ ids: [id], with_payload: true })))[0]?.payload ?? {}) as Record<string, unknown>;
  const all = async () => (await as(() => db.scrollAll({ with_payload: true, limit: 200 })))
    .map((point) => ({ id: String(point.id), ...(point.payload as Record<string, unknown>) }) as Record<string, unknown> & { id: string });
  const byContent = async (text: string) => (await all()).find((r) => r.content === text);
  const believed = async (id: string) => Number((await payload(id)).confidence ?? 0) > 0;
  const lineWith = (text: string, fragment: string) => text.split('\n').find((l) => l.includes(fragment)) ?? '';

  const fact = (content: string, extra: Record<string, unknown> = {}) =>
    ({ content, tier: 'mid' as const, tags: [`project:${PROJECT}`], importance: 0.5, ...extra });
  /** Arbitrate one candidate, answering with one verdict, and store what it decides. */
  const decide = async (candidate: ReturnType<typeof fact>, verdict: Record<string, unknown>) => {
    const prompts: string[] = [];
    const { memories } = await as(() => arbitrate([candidate], async (prompt) => {
      prompts.push(prompt);
      return [{ index: 0, ...verdict } as { index: number; action: 'ADD' | 'UPDATE' | 'DELETE' | 'NOOP' }];
    }));
    const result = await as(() => consolidateSession({ sessionId: 's-stfdecide', memories }));
    return { prompt: prompts[0] ?? '', memories, result };
  };

  const human = (content: string) => ({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content } });
  const says = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

  try {
    await ensureCollection();

    // ── extraction: who is state, decided by code ──
    const STATE = 'The dotterel ingest rewrite is waiting for a review.';
    const LOOSE = 'The wigeon dashboard colours were chosen for colour-blind readers.';
    const OUTSIDE = 'A vendor page says the pochard API allows twenty requests a minute.';
    const prompts: string[] = [];
    const processed = await as(() => processSession({
      sessionId: 'stf-extract',
      transcriptPath: kit.writeFixture('stf-extract.jsonl', [
        human('How is the rewrite?'), says('It is waiting for a review.'),
        human('Look at this:\n<pasted_content id="stf1">\nThe pochard API allows twenty requests a minute.\n</pasted_content id="stf1">'),
        says('The page gives a limit of twenty a minute.'),
      ]),
      cwd: `/tmp/stf/${PROJECT}`, project: PROJECT, enqueuedAt: new Date().toISOString(),
    }, {
      runExtraction: async (prompt: string) => {
        prompts.push(prompt);
        const outside = prompt.includes('came from OUTSIDE');
        return {
          facts: outside
            ? [fact(OUTSIDE, { state: true })]
            : [fact(STATE, { state: true }), fact(LOOSE, { state: 'yes' as unknown as boolean })],
          episode: null,
        };
      },
      runArbitration: async () => [],
    }));

    const [own, outsidePrompt] = [prompts[0] ?? '', prompts[1] ?? ''];
    assert(own.includes('"state": true (optional)') && own.includes('- state: set "state": true for a fact that is state by this rule')
      && own.includes('A fact is state ONLY when a status is ALL it says: how something stands right now'),
      'the extraction prompt asks which facts are state, and shows the key');
    const rules = own.split('\n');
    assert(rules[rules.findIndex((l) => l.startsWith('- state:')) + 1] === SPLIT,
      'and, directly after, to write a mixed moment as two facts');
    assert(rules[rules.findIndex((l) => l.startsWith('- Do NOT record:')) + 1] === ENDED,
      'and says to record where the session ended, directly after "Do NOT record"');
    assert(outsidePrompt !== '' && !outsidePrompt.includes('"state"'), 'the outside pass is not asked about state');

    const stated = (await byContent(STATE))!;
    assert(stated.tier === 'mid' && stated.state === true,
      `a fact extracted as state with tier mid is stored mid, with state: true (${stated.tier}, ${stated.state})`);
    const loose = (await byContent(LOOSE))!;
    assert(loose.tier === 'mid' && !('state' in loose), `"state": "yes" is not state, and the field is absent (${loose.tier})`);
    const outsideRecord = (await byContent(OUTSIDE))!;
    assert(outsideRecord.origin === 'external' && !('state' in outsideRecord) && outsideRecord.tier === 'mid',
      'a fact from the outside pass is never state, whatever the key says');
    assert(processed.state === 1, `the run counts the state facts it stored (${processed.state})`);

    // ── the tier: mid, whatever the model gave ──
    const CAPPED = 'The smew onboarding flow is half migrated at the moment.';
    const BRIEF = 'A reply from the accountant about the quarterly filing is still outstanding.';
    await as(() => processSession({
      sessionId: 'stf-tiers',
      transcriptPath: kit.writeFixture('stf-tiers.jsonl', [
        human('What is open?'), says('Two things.'), human('Fine.'), says('Noted.'),
      ]),
      cwd: `/tmp/stf/${PROJECT}`, project: PROJECT, enqueuedAt: new Date().toISOString(),
    }, {
      runExtraction: async () => ({
        facts: [fact(CAPPED, { tier: 'long', state: true }), fact(BRIEF, { tier: 'short', state: true })],
        episode: null,
      }),
      runArbitration: async () => [],
    }));
    const [capped, brief] = [(await byContent(CAPPED))!, (await byContent(BRIEF))!];
    assert(capped.state === true && capped.tier === 'mid', `one with tier long is stored mid (${capped.tier}, ${capped.state})`);
    assert(brief.state === true && brief.tier === 'mid', `and so is one with tier short (${brief.tier}, ${brief.state})`);

    // ── the length guard ──
    const exactly = (length: number, start: string) => `${start.padEnd(length - 1, ' and it is still so')}.`;
    const AT_LIMIT = exactly(250, 'The ruff invoice importer is waiting for a review');
    const OVER_LIMIT = exactly(251, 'Release notes for the bittern mobile app are being drafted');
    const guarded = await as(() => processSession({
      sessionId: 'stf-length',
      transcriptPath: kit.writeFixture('stf-length.jsonl', [
        human('Where are we?'), says('Both are under way.'), human('Fine.'), says('Noted.'),
      ]),
      cwd: `/tmp/stf/${PROJECT}`, project: PROJECT, enqueuedAt: new Date().toISOString(),
    }, {
      runExtraction: async () => ({
        facts: [fact(AT_LIMIT, { tier: 'long', state: true }), fact(OVER_LIMIT, { tier: 'long', state: true })],
        episode: null,
      }),
      runArbitration: async () => [],
    }));
    const atLimit = (await byContent(AT_LIMIT))!;
    assert(AT_LIMIT.length === 250 && atLimit.state === true && atLimit.tier === 'mid',
      `a fact of 250 characters marked state is state (${atLimit.tier}, ${atLimit.state})`);
    const overLimit = (await byContent(OVER_LIMIT))!;
    assert(OVER_LIMIT.length === 251 && !('state' in overLimit) && overLimit.tier === 'long' && guarded.state === 1,
      `one of 251 is an ordinary fact with the tier the model gave it (${overLimit.tier}, ${overLimit.state}, run state=${guarded.state})`);

    const goalTagged = await mk('Finish the smew migration by Friday.', { state: true, tags: ['goal:active'] });
    const patternTagged = await mk('An invented tripwire about the smew.', { state: true, tags: ['pattern:active'], extraPayload: { patternName: 'example-smew' } });
    const external = await mk('A page says the smew service is down today.', { state: true, origin: 'external' });
    assert(!goalTagged.state && !patternTagged.state && !external.state && external.tier === 'mid'
      && !('state' in await payload(goalTagged.id)) && !('state' in await payload(patternTagged.id)),
      'a goal, a pattern and an external memory are never state, whoever asks');

    // ── lifecycle ──
    const rescued = await mk('The garganey queue holds forty jobs right now.', { state: true, importance: 0.9 });
    const used = await mk('The gadwall release is blocked on a sign-off.', { state: true, importance: 0.9 });
    const control = await mk('The scaup parser reads its input line by line.', { tier: 'short', importance: 0.9 });
    // Only a short record can be rescued, and the store writes no short state
    // record: the tier is set by hand, as `reconcile --apply` leaves one.
    await set(rescued.id, { tier: 'short', accessCount: 6, createdAt: daysAgo(5), lastAccessed: daysAgo(5) });
    await set(used.id, { accessCount: 6 });
    await set(control.id, { accessCount: 6, createdAt: daysAgo(5), lastAccessed: daysAgo(5) });
    await as(() => promoteMemories('*'));
    assert((await payload(rescued.id)).tier === 'short' && (await payload(used.id)).tier === 'mid',
      'a state fact is promoted by neither path: not rescued when backdated, not for being used');
    assert((await payload(control.id)).tier === 'mid', 'while the same record without state is');

    const younger = await mk('The eider backfill is half done.', { state: true });
    const older = await mk('The velvet scoter crawl is still running.', { state: true });
    await set(younger.id, { lastAccessed: daysAgo(100) });
    await set(older.id, { lastAccessed: daysAgo(120) });
    await as(() => pruneMemories());
    assert((await payload(younger.id)).content !== undefined && (await payload(older.id)).content === undefined,
      'at importance 0.5 an unused mid-tier state fact is still there after 100 days and gone after 120');
    // The same on a fixed clock, against the decay function itself.
    const written = '2026-01-01T00:00:00.000Z';
    const left = (days: number) => calculateImportance(
      { ...younger, lastAccessed: written }, new Date(Date.parse(written) + days * 86_400_000));
    assert(younger.tier === 'mid' && left(100) >= 0.05 && left(120) < 0.05,
      `its effective importance crosses the prune threshold between day 100 and day 120 (${left(100).toFixed(3)}, ${left(120).toFixed(3)})`);

    // ── being shown ──
    const TASK = 'the merganser build pipeline';
    const SHOWN_STATE = 'The merganser build pipeline is failing on its lint step at the moment.';
    const SHOWN_PLAIN = 'The merganser build pipeline caches dependencies between runs.';
    const shownState = await mk(SHOWN_STATE, { state: true });
    const shownPlain = await mk(SHOWN_PLAIN);
    const both = 'The merganser build pipeline was slow last week, a page says.';
    const marked = await mk(both, { state: true });
    // Cannot happen through the pipeline, which never makes an external state fact.
    await set(marked.id, { origin: 'external' });
    await set(shownState.id, { createdAt: '2026-03-04T23:30:00.000Z', lastAccessed: daysAgo(3) });
    await set(shownPlain.id, { lastAccessed: daysAgo(3) });
    const before = [(await payload(shownState.id)).lastAccessed, (await payload(shownPlain.id)).lastAccessed];
    const bundle = await as(() => buildContextBundle(TASK, 20, PROJECT, { consolidate: false, budgetBytes: 60_000 }));
    assert(bundle.full.includes(SHOWN_STATE) && (await payload(shownState.id)).lastAccessed === before[0],
      'a gather that shows a state fact leaves its lastAccessed alone');
    assert((await payload(shownPlain.id)).lastAccessed !== before[1], 'and moves a normal fact\'s');

    const dated = `(as of 2026-03-04) ${SHOWN_STATE}`;
    const markedDate = String((await payload(marked.id)).createdAt).slice(0, 10);
    const ordered = `(external) (as of ${markedDate}) ${both}`;
    assert(bundle.full.includes(`- ${dated}`) && lineWith(bundle.full, SHOWN_PLAIN) !== '' && !lineWith(bundle.full, SHOWN_PLAIN).includes('(as of '),
      'the full rendering gives a state fact the date it was written, and no other fact one');
    assert(bundle.compact.includes(`- ${dated}`), 'so does the compact rendering');
    assert(bundle.full.includes(ordered) && bundle.compact.includes(ordered), 'after (external) where both apply');

    const found = await as(() => kit.callTool('memory_search', { query: TASK }));
    assert(found.text.includes(dated) && found.text.includes(ordered), 'memory_search lists it the same way');
    const followed = await as(() => kit.callTool('memory_search', { query: TASK, followLinks: true }));
    const timeline = await as(() => kit.callTool('memory_timeline', { startDate: '2026-01-01' }));
    assert(followed.text.includes(dated) && timeline.text.includes(dated), 'so do the search that follows links and the timeline');

    const anchor = await mk('The tufted duck census is taken at the north lake.');
    const linked = await mk('Invoices for the printing shop are overdue this week.', { state: true });
    await storeLink({ sourceId: anchor.id, targetId: linked.id, linkType: 'related_to', strength: 0.9 });
    const hops = await as(() => multiHopRetrieve('tufted duck census at the north lake', { maxDirectHits: 1 }));
    assert(hops.linked.find((r) => r.memory.id === linked.id)?.memory.state === true,
      'a memory reached through a link carries state');

    // ── arbitration: the prompt ──
    assert(buildArbitrationPrompt(UNLABELLED) === BEFORE, 'with no state candidate and no state neighbour the arbitration prompt is what it was');
    const labelled = buildArbitrationPrompt({
      ...UNLABELLED,
      candidates: UNLABELLED.candidates.map((c) => ({ ...c, state: c.index === 1 })),
    });
    assert(labelled.includes('new fact: [state] The stork importer') && labelled.includes(RULE)
      && !labelled.includes('new fact: [state] The heron'), 'a state candidate is labelled, and the rule is said');
    const neighbourOnly = buildArbitrationPrompt({
      ...UNLABELLED,
      candidates: [{ ...UNLABELLED.candidates[0], neighbors: UNLABELLED.candidates[0].neighbors.map((n) => ({ ...n, state: n.id === 'n-1' })) }],
    });
    assert(neighbourOnly.includes('- [state] id: n-1\n') && neighbourOnly.includes('- id: n-2\n') && neighbourOnly.includes(RULE),
      'so is a state neighbour');

    // ── arbitration: what a verdict may do ──
    const old = await mk('The goosander branch is not merged yet.', { state: true });
    const MOVED = 'The goosander branch is merged and waiting for a release.';
    const moved = await decide(fact(MOVED, { state: true }), { action: 'UPDATE', targetId: old.id, content: MOVED });
    const movedRecord = (await byContent(MOVED))!;
    assert(moved.prompt.includes(`new fact: [state] ${MOVED}`) && moved.prompt.includes(`- [state] id: ${old.id}`) && moved.prompt.includes(RULE),
      'arbitrate labels the candidate and the neighbour it found');
    assert(movedRecord.state === true && movedRecord.tier === 'mid' && !await believed(old.id),
      'a state candidate\'s UPDATE onto a state neighbour is honoured, and the stored record is state');

    // The merged text is the model's, so the length guard is asked of it too.
    for (const [length, bird] of [[250, 'smew'], [251, 'bittern']] as const) {
      const target = await mk(`The ${bird} certificate renewal is waiting on the registrar.`, { state: true });
      const merged = exactly(length, `The ${bird} certificate renewal is now waiting on a signature`);
      await decide(fact(`The ${bird} certificate renewal now needs a signature.`, { state: true }),
        { action: 'UPDATE', targetId: target.id, content: merged });
      const record = (await byContent(merged))!;
      assert(merged.length === length && !await believed(target.id)
        && (length === 250 ? record.state === true : !('state' in record)) && record.tier === 'mid',
        `an honoured state UPDATE whose merged text is ${length} characters is stored ${length === 250 ? 'as state' : 'without state'}, `
          + `and replaces the neighbour (${record.state}, ${record.tier})`);
    }

    const decision = await mk('We decided that the shelduck exporter writes Parquet files.');
    const FAILING = 'A shelduck exporter test is failing this morning.';
    const refused = await decide(fact(FAILING, { state: true }), { action: 'UPDATE', targetId: decision.id, content: FAILING });
    assert(refused.memories.length === 1 && !refused.memories[0].supersedes && await believed(decision.id)
      && (await byContent(FAILING))?.state === true,
      'onto a neighbour that is not state it is refused: both exist, and the new one is still state');
    const notDeleted = await as(() => arbitrate([fact('The shelduck exporter run is stuck right now.', { state: true })],
      async () => [{ index: 0, action: 'DELETE', targetId: decision.id }]));
    assert(notDeleted.counts.delete === 0 && notDeleted.counts.add === 1 && await believed(decision.id),
      'so is its DELETE');

    const pending = await mk('The whimbrel schema change is awaiting a decision.', { state: true });
    const DECIDED = 'We decided the whimbrel schema change adds a column instead of a table.';
    await decide(fact(DECIDED), { action: 'UPDATE', targetId: pending.id, content: DECIDED });
    const decided = (await byContent(DECIDED))!;
    assert(!('state' in decided) && decided.tier === 'mid' && !await believed(pending.id),
      'a candidate that is not state may UPDATE a state neighbour, and what is stored takes its kind');
    const over = await mk('The knot load test is still running.', { state: true });
    const ended = await as(() => arbitrate([fact('The knot load test has finished.')],
      async () => [{ index: 0, action: 'DELETE', targetId: over.id }]));
    assert(ended.counts.delete === 1 && !await believed(over.id), 'and may DELETE one');

    // ── the run line ──
    const home = process.env.JARILO_HOME!;
    const fake = join(kit.fixtureDir, 'stf-model.mjs');
    writeFileSync(fake, [
      "let input = '';",
      "process.stdin.on('data', (d) => { input += d; });",
      "process.stdin.on('end', () => {",
      "  const facts = [{ content: 'The sanderling docs rewrite is in progress.', tier: 'long', tags: [], importance: 0.5, state: true }];",
      "  console.log(JSON.stringify(input.includes('write-arbitration') ? { verdicts: [] } : { facts, episode: null }));",
      '});',
    ].join('\n'));
    mkdirSync(join(home, 'queue'), { recursive: true });
    writeFileSync(join(home, 'queue', 'stf-run.json'), JSON.stringify({
      sessionId: 'stf-run',
      transcriptPath: kit.writeFixture('stf-run.jsonl', [human('How are the docs?'), says('In progress.'), human('And the examples?'), says('Not started.')]),
      cwd: `/tmp/stf/${PROJECT}`, project: PROJECT, enqueuedAt: new Date().toISOString(), owner: OWNER,
    }));
    spawnSync('npx', ['tsx', 'src/pipeline/extract.ts', '--session', 'stf-run'], {
      env: { ...process.env, ...kit.childEnv(), JARILO_EXTRACT_CMD: `${process.execPath} ${fake}`, JARILO_LOG_LEVEL: 'error' },
      encoding: 'utf8', timeout: 60_000,
    });
    const line = lineWith(readFileSync(join(home, 'pipeline.log'), 'utf8'), 'session=stf-run');
    assert(line.includes(' demoted=0 state=1 converted=0 episode='), `the run line has state=<n> directly after demoted=<n> (${line.slice(25)})`);
  } finally {
    // Only what is stamped as this part's own.
    const left = (await all()).filter((r) => r.owner === OWNER).map((r) => r.id);
    if (left.length) await as(() => db.delete({ points: left, wait: true }));
  }
}
