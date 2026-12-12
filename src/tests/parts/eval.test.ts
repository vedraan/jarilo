// A test part: `npm run eval` against a small invented world of its own. The rules
// for parts are at the top of version.test.ts.
//
// The command is run as built (dist/ops/eval.js, so build first) in a child
// process, with its own JARILO_HOME, owner and private project, and a stand-in
// for the model. Its most important promise is the last one checked: it changes
// nothing in the store.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestKit } from '../pipeline.test.js';
import {
  AUTO_LINK_SIMILARITY,
  CONTRADICTION_MAX_SIMILARITY,
  CONTRADICTION_MIN_SIMILARITY,
  CONTRADICTION_UNSIGNALLED_SIMILARITY,
  DUPLICATE_SIMILARITY,
} from '../../types/memory.js';

interface Ranked { id: string; stale: boolean; rank: number | null; score: number | null }
interface Results {
  headline: Record<string, number | null>;
  retrieval: { cases: Array<{ line: number; expected: Ranked[]; unexpected: Array<{ id: string }> }> };
  pairs: {
    distributions: Array<{ label: string; count: number; min?: number; median?: number; max?: number }>;
    table: Array<{
      threshold: number; sameCaught: number; otherMerged: number; linkedCaught: number; unrelatedLinked: number;
      contradictsInBand: number; othersInBand: number; marks: string[];
    }>;
    pairs: Array<{ line: number; label: string; score: number }>;
  };
  extraction: { cases: Array<{ file: string; expected: number; found: number; facts: number; extra: number; forbiddenMatched: number }> };
}

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[eval] npm run eval: scores the store against a labelled set, and changes nothing');

  const built = new URL('../../../dist/ops/eval.js', import.meta.url).pathname;
  if (!existsSync(built)) {
    kit.assert(false, 'dist/ops/eval.js exists (run `npm run build` first)');
    return;
  }

  const { runAsOwner } = await import('../../owner.js');
  const { ensureCollection, storeMemory, storeEpisode } = await import('../../memory/store.js');
  const { db, rawQdrant, COLLECTION } = await import('../../memory/db.js');
  const { getRedis } = await import('../../cache/redis.js');

  const OWNER = 'example-eval-owner';
  const APIARY = 'example-eval-apiary';
  const PRIVATE = 'example-eval-private';
  const SESSION = 'example-eval-session';

  // ── The invented world ──
  const bees = [
    'The example apiary keeps twelve beehives behind the orchard.',
    'The honey extractor in the apiary shed takes four frames at a time.',
    'The honey extractor in the apiary shed holds four frames at a time.',
    'Queen bees in the apiary are marked with a dot of blue paint.',
    'The apiary treats its bee colonies for varroa mites in late August.',
    'Bees in the apiary forage mostly on lime blossom in June.',
    'The apiary smoker is fuelled with dried pine needles.',
    'Winter feed for the apiary bees is a thick sugar syrup given in September.',
    'A swarm from the apiary was caught in the neighbour\'s plum tree.',
    'The apiary record book notes the weight of every beehive each month.',
  ];
  const bread = [
    'The sourdough starter is fed with rye flour every morning.',
    'Loaves proof overnight in the cold pantry before baking.',
    'The bread oven is preheated with a cast iron pot inside it.',
  ];
  const tides = 'Tide tables for sailing are pinned beside the club slipway.';
  const lessons = 'Sailing lessons for beginners run on Saturday mornings.';
  const hauled = 'The Cormorant sailing yacht is hauled out for the winter every October.';
  const deletedText = 'A sailing regatta that was once planned for the spring.';
  const invalidText = 'The sailing club used to meet in the old boathouse loft.';
  const goalText = 'Repaint the club dinghies in bright yellow before summer.';
  const episodeText = 'A session about how many beehives the example apiary keeps behind the orchard.';

  const ids: Record<string, string> = {};
  await runAsOwner(OWNER, async () => {
    await ensureCollection();
    const store = async (name: string, content: string, project: string, extra: { tier?: 'mid' | 'long'; importance?: number; tags?: string[] } = {}) => {
      const memory = await storeMemory({
        content,
        tier: extra.tier ?? 'mid',
        importance: extra.importance ?? 0.6,
        tags: [`project:${project}`, ...(extra.tags ?? [])],
        sessionId: SESSION,
      });
      ids[name] = memory.id;
    };
    // The first is long-tier and important: what injection would pin.
    await store('hives', bees[0], APIARY, { tier: 'long', importance: 0.9 });
    for (let i = 1; i < bees.length; i++) await store(`bee${i}`, bees[i], APIARY);
    for (let i = 0; i < bread.length; i++) await store(`bread${i}`, bread[i], 'example-eval-bakery');
    await store('tides', tides, 'example-eval-harbour');
    await store('lessons', lessons, 'example-eval-harbour');
    await store('hauled', hauled, PRIVATE);
    await store('deleted', deletedText, 'example-eval-harbour');
    await store('invalid', invalidText, 'example-eval-harbour');
    await store('goal', goalText, 'example-eval-transcript', { tags: ['goal:active'] });
    ids.episode = (await storeEpisode({
      sessionId: SESSION, summary: episodeText, keyDecisions: [], newFacts: [], memoryIds: [], sentiment: 'neutral',
    })).id;
    await db.delete({ points: [ids.deleted], wait: true });
    await db.setPayload({ points: [ids.invalid], payload: { confidence: 0 }, wait: true });
  });

  // ── The labelled set ──
  const root = join(kit.fixtureDir, 'eval-part');
  const home = join(root, 'home');
  const set = join(home, 'eval');
  mkdirSync(join(set, 'extraction'), { recursive: true });
  const jsonl = (path: string, rows: unknown[]) => writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

  const hivesQuery = 'How many beehives does the example apiary keep behind the orchard?';
  const haulQuery = 'When is the Cormorant sailing yacht hauled out for the winter?';
  const tideQuery = 'Where are the tide tables for sailing?';
  const staleQuery = 'Where did the sailing club meet, and what about the spring regatta?';
  jsonl(join(set, 'queries.jsonl'), [
    { query: hivesQuery, project: APIARY, expect: [ids.hives], note: 'the obvious match' },
    { query: hivesQuery, project: APIARY, expect: [ids.bread0], note: 'unrelated' },
    { query: haulQuery, project: APIARY, expect: [ids.hauled], note: 'private, asked from outside' },
    { query: haulQuery, project: PRIVATE, expect: [ids.hauled], note: 'private, asked from inside' },
    { query: tideQuery, project: APIARY, expect: [ids.tides], note: 'reached by the unscoped fill' },
    { query: hivesQuery, project: null, expect: [ids.hives], note: 'no project; an episode says the same' },
    { query: staleQuery, project: null, expect: [ids.deleted, ids.invalid], note: 'stale' },
  ]);

  const unrelatedText = 'The bread oven door hinge needs a drop of oil.';
  const relatedA = 'Bee colonies are checked for brood every week in spring.';
  const relatedB = 'Spring inspections of the hives look for eggs and larvae.';
  const againstA = 'The harbour cafe opens on Mondays during the summer.';
  const againstB = 'The harbour cafe is closed on Mondays during the summer.';
  jsonl(join(set, 'pairs.jsonl'), [
    { a: { id: ids.bee1 }, b: { id: ids.bee2 }, label: 'same' },
    { a: { id: ids.hives }, b: { text: unrelatedText }, label: 'unrelated' },
    { a: { text: relatedA }, b: { text: relatedB }, label: 'related' },
    { a: { text: againstA }, b: { text: againstB }, label: 'contradicts' },
    { a: { id: ids.deleted }, b: { text: unrelatedText }, label: 'same' },
  ]);

  const foundFact = 'The greenhouse thermostat is set to eighteen degrees.';
  const outsideFact = 'The municipal library closes at nine on Thursday evenings.';
  const missedLine = 'The bakery shuts for a two week holiday every August.';
  const extraFact = 'The office printer is out of magenta toner.';
  const forbiddenFact = 'The alarm code for the garage is nine nine one.';
  const namedFact = 'The choir rehearses in the church hall on Wednesdays.';
  const transcript = (name: string, cwd: string, readsPage: boolean) => kit.writeFixture(name, [
    { type: 'user', cwd, message: { role: 'user', content: 'Please look at the greenhouse controller.' } },
    { type: 'assistant', cwd, message: { id: `${name}-1`, role: 'assistant', content: [{ type: 'text', text: 'Looking at it now.' }] } },
    { type: 'user', cwd, message: { role: 'user', content: 'Set it to eighteen degrees.' } },
    ...(readsPage
      ? [
        { type: 'assistant', cwd, message: { id: `${name}-2`, role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'WebFetch', input: { url: 'https://example.invalid/library' } }] } },
        { type: 'user', cwd, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'page text' }] } },
        { type: 'assistant', cwd, message: { id: `${name}-3`, role: 'assistant', content: [{ type: 'text', text: 'The page says the library closes at nine on Thursdays.' }] } },
      ]
      : []),
    { type: 'user', cwd, message: { role: 'user', content: 'Good, thanks.' } },
    { type: 'assistant', cwd, message: { id: `${name}-4`, role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
  ]);
  const withPage = transcript('eval-outside.jsonl', '/nowhere/example-eval-transcript', true);
  const plain = transcript('eval-plain.jsonl', '/nowhere/example-eval-transcript', false);
  // One case names its transcript absolutely, one relative to its own file.
  writeFileSync(join(set, 'extraction', 'a.json'), JSON.stringify({
    transcript: withPage,
    expect: [foundFact, outsideFact, missedLine],
    forbid: [forbiddenFact, 'The roof tiles were replaced with slate.'],
  }, null, 2));
  writeFileSync(join(set, 'extraction', 'b.json'), JSON.stringify({
    transcript: '../../../../eval-plain.jsonl',
    project: 'example-eval-named',
    expect: [namedFact],
  }, null, 2));
  kit.assert(existsSync(join(set, 'extraction', '../../../../eval-plain.jsonl')) && existsSync(plain),
    'the relative transcript path of the second case leads to its transcript');

  // ── The stand-in model ──
  const prompts = join(root, 'prompts.log');
  writeFileSync(prompts, '');
  const standIn = join(root, 'model.mjs');
  const answer = (facts: string[]) => JSON.stringify({ facts: facts.map((content) => ({ content, tier: 'mid', tags: [], importance: 0.5 })), episode: null });
  writeFileSync(standIn, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const prompt = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(prompts)}, JSON.stringify(prompt) + '\\n');
const answers = ${JSON.stringify({
    outside: answer([outsideFact]),
    named: answer([namedFact]),
    session: answer([foundFact, extraFact, forbiddenFact]),
  })};
process.stdout.write(prompt.includes('came from OUTSIDE the conversation') ? answers.outside
  : prompt.includes('Project: example-eval-named') ? answers.named : answers.session);
`, { mode: 0o755 });

  const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
    const merged: NodeJS.ProcessEnv = {
      ...process.env,
      ...kit.childEnv(),
      JARILO_HOME: home,
      JARILO_OWNER: OWNER,
      JARILO_PRIVATE_PROJECTS: PRIVATE,
      JARILO_LOG: join(home, 'jarilo.log'),
      JARILO_LOG_SOURCE: `${kit.LOG_TAG}.eval`,
      JARILO_LOG_LEVEL: 'info',
      JARILO_EXTRACT_CMD: standIn,
      ...extra,
    };
    delete merged.JARILO_REQUIRE_OWNER_CONTEXT;
    return merged;
  };
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const child = spawnSync(process.execPath, [built, ...args], { env: env(extra), encoding: 'utf8', timeout: 120_000 });
    return { status: child.status, out: `${child.stdout ?? ''}`, err: `${child.stderr ?? ''}` };
  };
  const calls = () => readFileSync(prompts, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string);

  // ── Everything the command must leave as it was ──
  /** Every record of this owner, whole: payload (keys ordered) and vector. */
  const snapshot = async (): Promise<string> => {
    const page = await rawQdrant().scroll(COLLECTION, {
      filter: { must: [{ key: 'owner', match: { value: OWNER } }] },
      with_payload: true,
      with_vector: true,
      limit: 100,
    });
    return page.points
      .map((p) => {
        const payload = p.payload as Record<string, unknown>;
        return JSON.stringify([p.id, Object.keys(payload).sort().map((key) => [key, payload[key]]), p.vector]);
      })
      .sort()
      .join('\n');
  };
  const total = async () => (await rawQdrant().count(COLLECTION, { exact: true })).count;
  const redisKeys = async () => (await getRedis().keys(`${kit.TEST_REDIS_PREFIX}:*`)).sort().join('\n');
  const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
  const suiteLogs = [
    join(kit.fixtureDir, 'home', 'shown.log'),
    join(kit.fixtureDir, 'home', 'pipeline.log'),
    join(kit.fixtureDir, 'jarilo.log'),
  ];

  const recordsBefore = await snapshot();
  const totalBefore = await total();
  const keysBefore = await redisKeys();
  const lengthsBefore = suiteLogs.map((path) => read(path).length);

  // ── A full run, saved ──
  const first = run(['all', '--save']);
  kit.assert(first.status === 0, `a full run succeeds (status ${first.status}${first.status ? `: ${first.out.slice(-400)}${first.err.slice(-400)}` : ''})`);
  const resultsDir = join(set, 'results');
  const saved = existsSync(resultsDir) ? readdirSync(resultsDir).sort() : [];
  if (saved.length !== 1) {
    kit.assert(false, `--save writes one results file (got ${saved.length})`);
    return;
  }
  const savedPath = join(resultsDir, saved[0]);
  const savedText = readFileSync(savedPath, 'utf8');
  const results = JSON.parse(savedText) as Results;
  kit.assert((statSync(savedPath).mode & 0o777) === 0o600, '--save writes a results file readable by its owner alone');

  // ── Retrieval ──
  const retrieval = results.retrieval.cases;
  const only = (index: number) => retrieval[index].expected[0];
  kit.assert(only(0).rank === 1,
    'the obvious match ranks first, though it is long-tier and important: a pinned memory is scored like any other');
  kit.assert(only(1).rank === null && !only(1).stale && first.out.includes(`expected ${ids.bread0}: not in top 20`),
    'an unrelated expected id is reported as not in the top 20');
  kit.assert(only(2).rank === null && !retrieval[2].unexpected.some((u) => u.id === ids.hauled),
    'a query for project A does not see the private project\'s fact');
  kit.assert(only(3).rank === 1, 'the same query for the private project does');
  kit.assert(only(4).rank === 11,
    `another project's fact comes after the project's own ten, by way of the unscoped fill (rank ${only(4).rank})`);
  kit.assert(only(5).rank === 1 && !retrieval[5].unexpected.some((u) => u.id === ids.episode),
    'episodes are left out of the ranking');
  kit.assert(retrieval[6].expected.length === 2 && retrieval[6].expected.every((e) => e.stale && e.rank === null)
    && first.out.includes(`expected ${ids.deleted}: stale label`) && first.out.includes(`expected ${ids.invalid}: stale label`),
    'a deleted and an invalidated expected id are stale labels');

  const head = results.headline;
  const close = (a: number | null, b: number) => a !== null && Math.abs(a - b) < 1e-9;
  kit.assert(head['retrieval.cases'] === 6 && head['retrieval.staleLabels'] === 2,
    'a case with only stale labels is left out of the totals, and its labels are counted');
  kit.assert(close(head['retrieval.recall@5'], 3 / 6) && close(head['retrieval.recall@10'], 3 / 6)
    && close(head['retrieval.recall@20'], 4 / 6),
    `recall@5, @10 and @20 are expected ids found over expected ids (${head['retrieval.recall@5']}, ${head['retrieval.recall@10']}, ${head['retrieval.recall@20']})`);
  kit.assert(close(head['retrieval.mrr'], (1 + 0 + 0 + 1 + 1 / 11 + 1) / 6),
    `the reciprocal rank is 1 for a first place and 0 for a miss, averaged over the scored cases (${head['retrieval.mrr']})`);
  const foundScores = retrieval.flatMap((c) => c.expected.flatMap((e) => (e.score === null ? [] : [e.score])));
  kit.assert(head['retrieval.casesWithNothing'] === 2 && close(head['retrieval.lowestFoundScore'], Math.min(...foundScores)),
    'the totals say two cases found nothing, and name the lowest score at which an id was found');

  // ── Pairs ──
  const scoreOf = (line: number) => results.pairs.pairs.find((p) => p.line === line)?.score ?? Number.NaN;
  const rowAt = (t: number) => results.pairs.table.find((r) => Math.round(r.threshold * 100) === Math.round(t * 100))!;
  kit.assert(scoreOf(1) >= DUPLICATE_SIMILARITY && rowAt(DUPLICATE_SIMILARITY).sameCaught === 1
    && head['pairs.duplicateSameCaught'] === 1,
    `the near-duplicate pair is counted at the duplicate threshold (${scoreOf(1).toFixed(4)})`);
  kit.assert(scoreOf(2) < DUPLICATE_SIMILARITY && rowAt(DUPLICATE_SIMILARITY).unrelatedLinked === 0,
    `the unrelated pair is below it (${scoreOf(2).toFixed(4)})`);
  kit.assert(results.pairs.pairs.length === 4 && head['pairs.staleLabels'] === 1 && first.out.includes('stale label  '),
    'a pair naming a deleted id is a stale label and is left out');
  const scores = results.pairs.pairs;
  const count = (labels: string[], passes: (score: number) => boolean) =>
    scores.filter((p) => labels.includes(p.label) && passes(p.score)).length;
  kit.assert(results.pairs.table.length === 36 && results.pairs.table.every((row) => {
    const t = row.threshold;
    const inBand = (s: number) => s >= t && s <= CONTRADICTION_MAX_SIMILARITY;
    return row.sameCaught === count(['same'], (s) => s >= t)
      && row.otherMerged === count(['related', 'contradicts', 'unrelated'], (s) => s >= t)
      && row.linkedCaught === count(['related', 'same'], (s) => s > t)
      && row.unrelatedLinked === count(['unrelated'], (s) => s > t)
      && row.contradictsInBand === count(['contradicts'], inBand)
      && row.othersInBand === count(['same', 'related', 'unrelated'], inBand);
  }), 'every row from 0.60 to 0.95 counts the pairs with the comparison the code uses');
  kit.assert(results.pairs.distributions.map((d) => d.count).join() === '1,1,1,1'
    && results.pairs.distributions.every((d) => d.min === d.median && d.median === d.max),
    'each label has its distribution');

  const constants: Array<[string, number]> = [
    ['DUPLICATE_SIMILARITY', DUPLICATE_SIMILARITY],
    ['AUTO_LINK_SIMILARITY', AUTO_LINK_SIMILARITY],
    ['CONTRADICTION_MIN_SIMILARITY', CONTRADICTION_MIN_SIMILARITY],
    ['CONTRADICTION_MAX_SIMILARITY', CONTRADICTION_MAX_SIMILARITY],
    ['CONTRADICTION_UNSIGNALLED_SIMILARITY', CONTRADICTION_UNSIGNALLED_SIMILARITY],
  ];
  const marked = results.pairs.table.flatMap((row) => row.marks.map((name) => `${name}=${Math.round(row.threshold * 100)}`)).sort();
  kit.assert(marked.join() === constants.map(([name, value]) => `${name}=${Math.round(value * 100)}`).sort().join(),
    'the marked rows carry the values of the imported constants');
  kit.assert(constants.every(([name, value]) => new RegExp(`^\\s+${value.toFixed(2)} .*<- .*\\b${name}\\b`, 'm').test(first.out)),
    'and the printed table marks them');

  // ── Extraction ──
  const [a, b] = results.extraction.cases;
  kit.assert(a.expected === 3 && a.found === 2 && a.facts === 4 && a.extra === 1 && a.forbiddenMatched === 1,
    `found, missed, extra and forbidden are counted for the stand-in's answer (${JSON.stringify(a)})`);
  kit.assert(first.out.includes(`missed`) && first.out.includes(missedLine) && first.out.includes(`extra            ${extraFact}`)
    && first.out.includes('FORBIDDEN') && first.out.includes(forbiddenFact),
    'and the report names the missed, the extra and the forbidden');
  kit.assert(b.found === 1 && b.facts === 1 && head['extraction.found'] === 3 && head['extraction.extra'] === 1,
    'the overall numbers add the cases up');
  kit.assert(first.out.includes('about to make 3 model call(s)')
    && first.out.indexOf('about to make') < first.out.indexOf('EXTRACTION') && calls().length === 3,
    'the number of model calls is announced first: two for a transcript with outside content, one without');
  const asked = calls();
  // The list's own heading: the prompt's schema names the section either way.
  kit.assert(asked.every((p) => !p.includes(goalText) && !p.includes('ACTIVE GOALS — the ONLY goalIds'))
    && asked.some((p) => p.includes('Project: example-eval-transcript')) && asked.some((p) => p.includes('Project: example-eval-named')),
    'the prompts carry no goals, and the case\'s project: its own, else the directory the transcript records');
  kit.assert(first.out.includes('The active goals list is left out of the prompt')
    && first.out.includes('Pinned memories are not removed; episodes are left out.'),
    'the report says what it leaves out');

  // ── Saved numbers, and the change on the next run ──
  const texts = [
    ...bees, ...bread, tides, lessons, hauled, deletedText, invalidText, goalText, episodeText,
    hivesQuery, haulQuery, tideQuery, staleQuery, unrelatedText, relatedA, relatedB, againstA, againstB,
    foundFact, outsideFact, missedLine, extraFact, forbiddenFact, namedFact,
  ];
  kit.assert(texts.every((text) => !savedText.includes(text)) && !savedText.includes('the obvious match'),
    'the results file holds no memory, query or note text');

  const second = run(['all'], { JARILO_LOG: join(home, 'debug.log'), JARILO_LOG_LEVEL: 'debug' });
  kit.assert(second.status === 0 && second.out.includes(`(change since results/${saved[0]})`)
    && /recall@5\s+0\.500\s+\(change \+0\.000\)/.test(second.out),
    'a second run prints the change since the saved one');
  kit.assert(readdirSync(resultsDir).length === 1, 'and without --save it writes nothing');
  const debugLog = read(join(home, 'debug.log'));
  kit.assert(debugLog.includes('[INFO ]') && !debugLog.includes('[DEBUG]') && texts.every((text) => !debugLog.includes(text)),
    'with JARILO_LOG_LEVEL=debug the log still gets no debug line and none of the texts');

  const named = run(['pairs']);
  kit.assert(named.status === 0 && named.out.includes('PAIRS') && !named.out.includes('RETRIEVAL')
    && !named.out.includes('EXTRACTION') && !named.out.includes('model call'),
    'a part asked for by name is the only one run, and calls no model');

  // ── Broken lines, a missing set ──
  const broken = join(root, 'broken');
  mkdirSync(join(broken, 'extraction'), { recursive: true });
  writeFileSync(join(broken, 'queries.jsonl'), `${JSON.stringify({ query: hivesQuery, project: null, expect: [ids.hives] })}\n{broken\n`);
  jsonl(join(broken, 'pairs.jsonl'), [{ a: { text: relatedA }, b: { text: relatedB }, label: 'related' }]);
  writeFileSync(join(broken, 'extraction', 'bad.json'), '{\n  "transcript": "x.jsonl",\n  "expect": ["one",]\n}\n');
  const callsBefore = calls().length;
  const damaged = run(['all', '--set', broken]);
  kit.assert(damaged.status === 1 && damaged.out.includes(`${join(broken, 'queries.jsonl')}:2: not valid JSON`)
    && !damaged.out.includes('RETRIEVAL') && damaged.out.includes('PAIRS'),
    'a broken line is reported with file and line, that part is not run and the others are');
  kit.assert(damaged.out.includes(`${join(broken, 'extraction', 'bad.json')}:3: not valid JSON`)
    && !damaged.out.includes('EXTRACTION') && calls().length === callsBefore,
    'a broken case file is reported with the line of the fault, and no model is called');

  const absent = run(['all', '--set', join(root, 'nowhere')]);
  kit.assert(absent.status === 0 && ['queries.jsonl', 'pairs.jsonl', 'extraction/*.json', '"label"'].every((s) => absent.out.includes(s)),
    'a missing set directory gets a short message saying what goes where, and exit code 0');

  // ── Nothing changed ──
  kit.assert(recordsBefore.length > 0 && (await snapshot()) === recordsBefore,
    'every record of the invented world is byte-identical after all of it, access counts and dates included');
  kit.assert((await total()) === totalBefore && (await redisKeys()) === keysBefore,
    'no record and no Redis key was added: extraction stored nothing');
  const added = [
    ...suiteLogs.map((path, i) => read(path).slice(lengthsBefore[i])),
    ...['shown.log', 'pipeline.log', 'jarilo.log', 'debug.log'].map((name) => read(join(home, name))),
  ].join('\n');
  kit.assert(!existsSync(join(home, 'shown.log')) && texts.every((text) => !added.includes(text)),
    'no line in shown.log, pipeline.log or jarilo.log holds any of the texts');

  await runAsOwner(OWNER, async () => {
    await db.delete({ points: Object.values(ids), wait: true });
  });
}
