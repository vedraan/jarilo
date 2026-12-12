// Stated goals: a goal the user states in their own words is created through the
// goal door. The model proposes it with a quote; code decides whether it counts.

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestKit } from '../pipeline.test.js';

const OWNER = 'stg-owner';
const PROJECT = 'example-goals';

type Proposal = { description: string; quote: string };

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[stated-goals] A goal the user states in their own words becomes a goal, on quoted evidence');

  const { assert } = kit;
  const { runAsOwner } = await import('../../owner.js');
  const { db } = await import('../../memory/db.js');
  const { ensureCollection } = await import('../../memory/store.js');
  const { createOrUpdateGoal } = await import('../../memory/goals.js');
  const { buildContextBundle } = await import('../../memory/inject.js');
  const { processSession } = await import('../../pipeline/extract.js');

  const savedDeclared = process.env.JARILO_PRIVATE_PROJECTS;
  const as = <T>(fn: () => Promise<T>): Promise<T> => runAsOwner(OWNER, fn);
  const all = async () => (await as(() => db.scrollAll({ with_payload: true, limit: 200 })))
    .map((point) => ({ id: String(point.id), ...(point.payload as Record<string, unknown>) }) as Record<string, unknown> & { id: string });
  const tagsOf = (record: Record<string, unknown>) => (record.tags as string[] | undefined) ?? [];
  const goals = async () => (await all()).filter((r) => tagsOf(r).some((t) => t.startsWith('goal:')));
  const goalNamed = async (text: string) => (await goals()).filter((r) => r.content === text);

  const human = (content: string) => ({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content } });
  const says = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

  let sessions = 0;
  /** One session: what the user typed, what the assistant said, and what each extraction pass returns. */
  const run = async (
    typed: string,
    proposals: unknown,
    options: { reply?: string; project?: string; outside?: Proposal[]; entries?: unknown[] } = {},
  ) => {
    const sessionId = `stg-${++sessions}`;
    const project = options.project ?? PROJECT;
    const prompts: string[] = [];
    const result = await as(() => processSession({
      sessionId,
      transcriptPath: kit.writeFixture(`${sessionId}.jsonl`, options.entries ?? [
        human(typed), says(options.reply ?? 'Noted.'), human('Thanks, carry on.'), says('Carrying on.'),
      ]),
      cwd: `/tmp/stg/${project}`, project, enqueuedAt: new Date().toISOString(),
    }, {
      runExtraction: async (prompt: string) => {
        prompts.push(prompt);
        const outside = prompt.includes('came from OUTSIDE');
        return {
          facts: [],
          episode: null,
          ...(outside
            ? (options.outside ? { newGoals: options.outside } : {})
            : (proposals === undefined ? {} : { newGoals: proposals as Proposal[] })),
        };
      },
      runArbitration: async () => [],
    }));
    return { result, prompts };
  };
  /** A run that must create nothing. */
  const nothing = async (message: string, typed: string, proposals: unknown, options: Parameters<typeof run>[2] = {}) => {
    const before = (await goals()).length;
    const { result } = await run(typed, proposals, options);
    assert(result.goalsNew === 0 && (await goals()).length === before, message);
  };

  try {
    await ensureCollection();
    delete process.env.JARILO_PRIVATE_PROJECTS;

    // ── a stated goal ──
    const GUIDE = 'Publish the heron field guide before the spring migration.';
    const GUIDE_SAID = 'My goal is to publish the heron field guide before the spring migration.';
    const first = await run(`${GUIDE_SAID} Where were we?`, [{ description: GUIDE, quote: GUIDE_SAID }]);
    const [guide] = await goalNamed(GUIDE);
    assert(first.result.goalsNew === 1 && (await goalNamed(GUIDE)).length === 1
      && tagsOf(guide).includes('goal:active') && tagsOf(guide).includes(`project:${PROJECT}`)
      && guide.goalDescription === GUIDE,
      'a quote the user typed creates one active goal in the session\'s project');
    const bundle = await as(() => buildContextBundle('field guide', 20, PROJECT, { consolidate: false, budgetBytes: 60_000 }));
    const listed = (text: string) => text.slice(text.indexOf('## Active Goals')).split('\n## ')[0];
    assert(listed(bundle.full).includes(GUIDE) && listed(bundle.compact).includes(GUIDE),
      'and the injection lists it under Active Goals for that project');

    const prompt = first.prompts[0] ?? '';
    assert(prompt.includes('"newGoals": [ { "description": "the goal, self-contained", "quote": "the user\'s own words, copied exactly" } ]')
      && prompt.includes('Rules for newGoals:') && prompt.includes('in their own words: something they intend to achieve')
      && prompt.includes('No quote, no goal.') && prompt.includes('do not repeat it here: report movement through goalUpdates')
      && prompt.includes('Omit the key when there is nothing.'),
      'the extraction prompt shows the key and states the rules for newGoals');
    assert(prompt.split('Rules for the episode:')[0].includes('- A goal you put under newGoals is not also a fact.'),
      'and the rules for facts say a new goal is not also a fact');

    // ── the quote ──
    await nothing('a quote that appears only in assistant text creates nothing', 'What should I do next?',
      [{ description: 'Catalogue the plover nests.', quote: 'catalogue the plover nests this summer' }],
      { reply: 'You could catalogue the plover nests this summer.' });
    await nothing('a quote that appears only inside a pasted block creates nothing',
      'Look at this:\n<pasted_content id="stg1">\nWe will band every curlew by October.\n</pasted_content id="stg1">',
      [{ description: 'Band every curlew by October.', quote: 'We will band every curlew by October.' }]);
    await nothing('nor one in text that rode on a tool result', '', [{ description: 'Map the dunlin roosts.', quote: 'I will map the dunlin roosts.' }], {
      entries: [
        human('Check the roosts.'), says('Checking.'),
        { type: 'user', message: { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'toolu_stg', content: 'ok' }, { type: 'text', text: 'I will map the dunlin roosts.' },
        ] } },
        says('Done.'), human('Thanks.'), says('Welcome.'),
      ],
    });
    await nothing('an 8-character quote creates nothing', 'I will ski. Nothing else to say.',
      [{ description: 'Learn to ski.', quote: 'will ski' }]);
    await nothing('nor does a proposal with no quote, a blank or over-long description, or one that is no object',
      'This year I intend to learn to repair accordions.',
      [
        { description: 'Learn to repair accordions.' },
        { description: '   ', quote: 'learn to repair accordions' },
        { description: 'x'.repeat(501), quote: 'learn to repair accordions' },
        null,
      ]);
    await nothing('a newGoals that is not a list is ignored', 'This year I intend to learn to repair accordions.',
      { description: 'Learn to repair accordions.', quote: 'learn to repair accordions' });

    const SPACED = 'Finish the gannet census report.';
    const spaced = await run('I want to  FINISH the Gannet\n\ncensus report this month.',
      [{ description: SPACED, quote: 'i want to finish the gannet census REPORT' }]);
    assert(spaced.result.goalsNew === 1 && (await goalNamed(SPACED)).length === 1,
      'a quote differing only in whitespace and case counts');

    // ── two a run ──
    const THREE = [
      'Run a half marathon in the autumn.',
      'Learn enough Portuguese to order dinner.',
      'Replace the kitchen window frames.',
    ];
    const three = await run(THREE.join(' '), [{ description: 'Not said at all.', quote: 'nobody typed these words' },
      ...THREE.map((text) => ({ description: text, quote: text }))]);
    const made = await Promise.all(THREE.map(async (text) => (await goalNamed(text)).length));
    assert(three.result.goalsNew === 2 && made.join() === '1,1,0',
      `three valid proposals create two goals, the first two that pass (${made.join()})`);

    // ── restating ──
    const before = String((await goalNamed(GUIDE))[0].progressAt);
    const count = (await goals()).length;
    const again = await run(GUIDE_SAID, [{ description: GUIDE, quote: GUIDE_SAID }]);
    const restated = await goalNamed(GUIDE);
    assert(again.result.goalsNew === 0 && (await goals()).length === count && restated.length === 1
      && restated[0].id === guide.id && String(restated[0].progressAt) > before,
      'a restated goal is folded into the one it restates, and its progressAt moves');

    // ── private projects ──
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';
    const SHARED = 'Restore the old lighthouse lantern.';
    const open = await as(() => createOrUpdateGoal({
      description: SHARED, status: 'active', tags: ['goal:active', 'project:example-open'], sessionProject: 'example-open',
    }));
    const untouched = (await all()).find((r) => r.id === open.id)!;
    const secret = await run(`My goal: ${SHARED}`, [{ description: SHARED, quote: SHARED }], { project: 'example-private' });
    const twins = await goalNamed(SHARED);
    const own = twins.find((r) => r.id !== open.id);
    assert(secret.result.goalsNew === 1 && twins.length === 2 && !!own
      && tagsOf(own).includes('project:example-private') && !tagsOf(own).includes('project:example-open')
      && (await all()).find((r) => r.id === open.id)!.progressAt === untouched.progressAt,
      'a private project\'s goal carries that project, and a public goal it restates is not folded into');
    delete process.env.JARILO_PRIVATE_PROJECTS;

    // ── the outside pass, and a tripwire ──
    const PASTE = 'Read this:\n<pasted_content id="stg2">\nSome vendor text.\n</pasted_content id="stg2">';
    const beforeOutside = (await goals()).length;
    const outside = await run('', undefined, {
      outside: [{ description: 'Repaint the pier railings.', quote: 'I will repaint the pier railings.' }],
      entries: [human('I will repaint the pier railings.'), says('Noted.'), human(PASTE), says('A vendor page.')],
    });
    assert(outside.prompts.length === 2 && outside.result.goalsNew === 0 && (await goals()).length === beforeOutside,
      'what the outside pass returns under newGoals is never read');
    await nothing('a goal whose description names a signalled pattern is not created', '',
      [{ description: 'Stop the example-dithering habit.', quote: 'I want to stop dithering.' }], {
        entries: [
          { type: 'attachment', attachment: { type: 'hook_additional_context',
            content: ['[Jarilo pattern signal — "example-dithering": matched "dithering". Say so.]'] } },
          human('I want to stop dithering.'), says('Noted.'), human('Thanks.'), says('Welcome.'),
        ],
      });

    // ── no proposals ──
    const count2 = (await goals()).length;
    const none = await run('How is the field guide?', undefined);
    assert(none.result.goalsNew === 0 && none.result.goalsUpdated === 0 && none.result.status === 'empty'
      && none.result.extracted === 0 && (await goals()).length === count2,
      'a run with no proposals is what it was before');

    // ── the run line ──
    const home = process.env.JARILO_HOME!;
    const fake = join(kit.fixtureDir, 'stg-model.mjs');
    const LINE_GOAL = 'Build a birdhouse for the allotment.';
    writeFileSync(fake, `process.stdin.resume();
process.stdin.on('end', () => console.log(${JSON.stringify(JSON.stringify({ facts: [], episode: null, newGoals: [{ description: LINE_GOAL, quote: LINE_GOAL }] }))}));
`);
    mkdirSync(join(home, 'queue'), { recursive: true });
    writeFileSync(join(home, 'queue', 'stg-run.json'), JSON.stringify({
      sessionId: 'stg-run',
      transcriptPath: kit.writeFixture('stg-run.jsonl', [human(LINE_GOAL), says('Noted.'), human('And that is all.'), says('Fine.')]),
      cwd: `/tmp/stg/${PROJECT}`, project: PROJECT, enqueuedAt: new Date().toISOString(), owner: OWNER,
    }));
    spawnSync('npx', ['tsx', 'src/pipeline/extract.ts', '--session', 'stg-run'], {
      env: { ...process.env, ...kit.childEnv(), JARILO_EXTRACT_CMD: `${process.execPath} ${fake}`, JARILO_LOG_LEVEL: 'error' },
      encoding: 'utf8', timeout: 60_000,
    });
    const line = readFileSync(join(home, 'pipeline.log'), 'utf8').split('\n').find((l) => l.includes('session=stg-run')) ?? '';
    assert(line.includes(' goals=0 goals_new=1 patterns='), `the run line has goals_new=<n> directly after goals=<n> (${line.slice(25)})`);
  } finally {
    // Only what is stamped as this part's own.
    const left = (await all()).filter((r) => r.owner === OWNER).map((r) => r.id);
    if (left.length) await as(() => db.delete({ points: left, wait: true }));
    if (savedDeclared === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
    else process.env.JARILO_PRIVATE_PROJECTS = savedDeclared;
  }
}
