// A test part: `npm run reconcile` against a small invented world of its own. The
// rules for parts are at the top of version.test.ts.
//
// The command is run as built (dist/ops/reconcile.js, so build first) in a child
// process, with its own JARILO_HOME, log, owner and private project, and a
// stand-in for the model that answers from a plan. The child is strict, so that
// only the records of this part's owner are its business.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestKit } from '../pipeline.test.js';

const OWNER = 'example-rec-owner';
const PROJECT = 'example-rec';
const ELSEWHERE = 'example-rec-other';
const PRIVATE = 'example-private';
const SESSION = 'example-rec-session';

type Payload = Record<string, unknown>;

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[reconcile] npm run reconcile: finds stored state facts, and with --apply lets them fade');

  const built = new URL('../../../dist/ops/reconcile.js', import.meta.url).pathname;
  if (!existsSync(built)) {
    kit.assert(false, 'dist/ops/reconcile.js exists (run `npm run build` first)');
    return;
  }

  const { assert } = kit;
  const { runAsOwner, TEAM_OWNER } = await import('../../owner.js');
  const { ensureCollection, storeMemory, storeEpisode } = await import('../../memory/store.js');
  const { db } = await import('../../memory/db.js');
  const { STATE_DEFINITION } = await import('../../pipeline/prompts.js');

  const as = <T>(fn: () => Promise<T>): Promise<T> => runAsOwner(OWNER, fn);
  const daysAgo = (n: number, minutes = 0) => new Date(Date.now() - n * 86_400_000 + minutes * 60_000).toISOString();

  // ── The invented world. Every text carries "recnote-", to be looked for in the logs. ──
  const mk = async (content: string, ageDays: number, extra: Record<string, unknown> = {}, minutes = 0) => {
    const memory = await as(() => storeMemory({
      content, tier: 'mid', tags: [`project:${PROJECT}`], sessionId: SESSION, importance: 0.5, ...extra,
    } as Parameters<typeof storeMemory>[0]));
    await as(() => db.setPayload({ points: [memory.id], payload: { createdAt: daysAgo(ageDays, minutes) }, wait: true }));
    return { id: memory.id, content };
  };

  let teamId = '';
  try {
    await ensureCollection();

    // 33 plain facts, oldest first; the last is another project's.
    const facts: Array<{ id: string; content: string }> = [];
    const LONG_TAIL = 'and this tail lies past the hundredth character';
    for (let i = 1; i <= 33; i++) {
      const tag = `recnote-${String(i).padStart(2, '0')}`;
      const content = i === 3
        ? `The ${tag} grebe survey is still being written up, with every count of every pond checked twice over, ${LONG_TAIL}.`
        : `The ${tag} grebe hut has a door of its own.`;
      facts.push(await mk(content, 100, i === 33 ? { tags: [`project:${ELSEWHERE}`] } : {}, i));
    }

    const episodeText = 'A recnote-episode session about the grebe huts.';
    const episode = await as(() => storeEpisode({
      sessionId: SESSION, summary: episodeText, keyDecisions: [], newFacts: [], memoryIds: [], sentiment: 'neutral',
    }));
    await as(() => db.setPayload({ points: [episode.id], payload: { createdAt: daysAgo(100) }, wait: true }));

    const goal = await mk('Paint every recnote-goal grebe hut.', 100, { tags: [`project:${PROJECT}`, 'goal:active'] });
    const pattern = await mk('An invented recnote-pattern tripwire.', 100, {
      tags: [`project:${PROJECT}`, 'pattern:active'], extraPayload: { patternName: 'example-recnote' },
    });
    const external = await mk('A page says the recnote-external hut is shut today.', 100, { origin: 'external' });
    const young = await mk('The recnote-young hut roof is being mended.', 2);
    const superseded = await mk('The recnote-superseded hut was green once.', 100);
    await as(() => db.setPayload({ points: [superseded.id], payload: { confidence: 0 }, wait: true }));
    const already = await mk('The recnote-already hut key is missing right now.', 100, { state: true });
    const hidden = await mk('The recnote-private hut lease awaits a signature.', 100, { tags: [`project:${PRIVATE}`] }, 1);
    const both = await mk('The recnote-both hut fence is half built.', 100, { tags: [`project:${PROJECT}`, `project:${PRIVATE}`] }, 2);

    const teamText = 'A recnote-team copy about a grebe hut.';
    teamId = (await runAsOwner(TEAM_OWNER, () => storeMemory({
      content: teamText, tier: 'mid', tags: [`project:${PROJECT}`], sessionId: 'published',
      extraPayload: { publishedBy: OWNER, createdAt: daysAgo(100) },
    }))).id;

    const excluded = [episodeText, goal.content, pattern.content, external.content, young.content,
      superseded.content, already.content, hidden.content, both.content, teamText];

    /** Every record of this part, the team copy included, as stored. */
    const snapshot = async (): Promise<Map<string, Payload>> => {
      const mine = (await as(() => db.scrollAll({ with_payload: true, limit: 200 })))
        .filter((point) => (point.payload as Payload).owner === OWNER);
      const team = await runAsOwner(TEAM_OWNER, () => db.retrieve({ ids: [teamId], with_payload: true }));
      return new Map([...mine, ...team].map((point) => [String(point.id), point.payload as Payload]));
    };
    const text = (payload: Payload | undefined) =>
      JSON.stringify(Object.keys(payload ?? {}).sort().map((key) => [key, payload![key]]));
    /** The ids whose payload differs between two snapshots, sorted. */
    const changed = (a: Map<string, Payload>, b: Map<string, Payload>) =>
      [...new Set([...a.keys(), ...b.keys()])].filter((id) => text(a.get(id)) !== text(b.get(id))).sort();
    /** Exactly these records became state and short, fading from now, and nothing else anywhere moved. */
    const onlyMarked = (before: Map<string, Payload>, after: Map<string, Payload>, ids: string[]) =>
      changed(before, after).join() === [...ids].sort().join()
      && ids.every((id) => text(after.get(id))
        === text({ ...before.get(id), state: true, tier: 'short', lastAccessed: after.get(id)?.lastAccessed }));

    // ── The command and its stand-in model ──
    const root = join(kit.fixtureDir, 'reconcile-part');
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const log = join(root, 'jarilo.log');
    const promptsFile = join(root, 'prompts.log');
    const planFile = join(root, 'plan.json');
    const standIn = join(root, 'model.mjs');
    writeFileSync(standIn, `import { appendFileSync, readFileSync } from 'node:fs';
const prompt = readFileSync(0, 'utf8');
const call = readFileSync(${JSON.stringify(promptsFile)}, 'utf8').split('\\n').filter(Boolean).length;
appendFileSync(${JSON.stringify(promptsFile)}, JSON.stringify(prompt) + '\\n');
process.stdout.write(JSON.parse(readFileSync(${JSON.stringify(planFile)}, 'utf8'))[call] ?? '{"state": []}');
`);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...kit.childEnv(),
      JARILO_HOME: home,
      JARILO_LOG: log,
      JARILO_LOG_LEVEL: 'debug',
      JARILO_OWNER: OWNER,
      JARILO_REQUIRE_OWNER_CONTEXT: '1',
      JARILO_PRIVATE_PROJECTS: PRIVATE,
      JARILO_EXTRACT_CMD: `${process.execPath} ${standIn}`,
    };
    const run = (plan: string[], ...args: string[]) => {
      writeFileSync(planFile, JSON.stringify(plan));
      writeFileSync(promptsFile, '');
      const result = spawnSync(process.execPath, [built, ...args], { env, encoding: 'utf8', timeout: 90_000 });
      return {
        status: result.status,
        out: `${result.stdout}${result.stderr}`,
        prompts: readFileSync(promptsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string),
      };
    };
    const picks = (...numbers: unknown[]) => JSON.stringify({ state: numbers });
    /** A run that writes its file, then --apply of that file. */
    const runAndApply = (plan: string[], ...args: string[]) => {
      const listed = run(plan, ...args);
      return { listed, applied: run([], '--apply', /Written to (\S+)/.exec(listed.out)?.[1] ?? 'no-file') };
    };
    const file = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
    const logged = () => file(join(home, 'pipeline.log')).split('\n').filter((line) => line.includes(' reconcile '));

    // ── without --apply ──
    const start = await snapshot();
    const dry = run([picks(1, 3), picks(2)]);
    const asked = dry.prompts.join('\n');
    assert(dry.status === 0 && dry.out.includes('33 record(s) to consider') && dry.out.includes('About to make 2 model call(s).')
      && dry.prompts.length === 2,
      `33 records are put to the model in two calls, announced first (status ${dry.status}, ${dry.prompts.length} calls)`);
    assert(facts.every((f, i) => dry.prompts[i < 30 ? 0 : 1]?.includes(`RECORD ${(i % 30) + 1} (written ${daysAgo(100, i + 1).slice(0, 10)})\n  ${f.content}`)),
      'each plain fact stands in its batch of 30, numbered, with the date it was written');
    assert(asked !== '' && excluded.every((content) => !asked.includes(content)),
      `no episode, goal, pattern, external fact, team copy, young, superseded, state or private record is put to it (${excluded.filter((c) => asked.includes(c)).join(' | ')})`);
    assert(dry.prompts.every((p) => p.includes(STATE_DEFINITION) && p.includes(`Today's date: ${new Date().toISOString().slice(0, 10)}`) && p.includes('{"state": [numbers]}')),
      'the prompt gives the extraction prompt\'s definition of state, today\'s date and the answer it wants');
    assert(dry.out.includes('2 more record(s) of a private project were left out') && dry.out.includes('--project <name>')
      && !dry.out.includes(PRIVATE),
      'the private records left out are counted, with how to include them, and the project is not named');
    const listed = facts.filter((f) => dry.out.includes(f.id)).map((f) => f.content);
    assert(listed.join() === [facts[0], facts[2], facts[31]].map((f) => f.content).join() && dry.out.includes('Picked as state: 3 of 33'),
      `it lists what the model picked, and no other record (${listed.length})`);
    assert(dry.out.includes(`${facts[2].id}  ${daysAgo(100, 3).slice(0, 10)}  mid   ${facts[2].content.slice(0, 100)}…`) && !dry.out.includes(LONG_TAIL),
      'with id, date, tier and the text clipped to 100 characters');
    assert(changed(start, await snapshot()).length === 0 && logged().length === 0,
      'and changes nothing: every payload is byte-identical, and pipeline.log has no line');

    const misspelled = run([picks(1)], '--aply');
    assert(misspelled.status === 2 && misspelled.prompts.length === 0 && misspelled.out.includes('usage:'),
      'an unknown argument is refused before any call');

    // ── --apply, with a batch that fails and numbers that are not the batch's ──
    const { listed: broken, applied: brokenApplied } = runAndApply(['I would rather talk about it.', picks(1, 2, 99, 0, -1, '3', 31)]);
    const afterBroken = await snapshot();
    assert(broken.status === 1 && broken.prompts.length === 2 && broken.out.includes('Call 1 of 2 failed, 30 record(s) skipped'),
      `a batch whose answer is not JSON is reported, and the next is still asked (status ${broken.status})`);
    assert(brokenApplied.status === 0 && brokenApplied.prompts.length === 0 && onlyMarked(start, afterBroken, [facts[30].id, facts[31].id]),
      `with --apply the picked records get state and the short tier and are otherwise identical; the others, and numbers not in the batch, change nothing (${changed(start, afterBroken).length} changed)`);
    assert(logged().length === 1 && logged()[0].endsWith(' reconcile considered=33 picked=2 applied=2 skipped=0 calls=2 failed=1 private_left_out=2'),
      `one line of counts in pipeline.log (${logged().join(' | ')})`);

    const { listed: rest } = runAndApply([picks(1, 3), picks()]);
    const afterRest = await snapshot();
    assert(rest.status === 0 && rest.out.includes('31 record(s) to consider') && rest.prompts.length === 2
      && !rest.prompts.join().includes(facts[30].content) && !rest.prompts.join().includes(facts[31].content),
      'records that are state by now are not considered again');
    assert(onlyMarked(afterBroken, afterRest, [facts[0].id, facts[2].id]), 'and the two picked now are marked the same way');

    // ── --project and --older-than ──
    const narrowed = run([], '--project', PROJECT, '--older-than', '1');
    const narrowedAsked = narrowed.prompts.join('\n');
    assert(narrowed.status === 0 && narrowed.out.includes('29 record(s) to consider') && narrowedAsked.includes(young.content)
      && !narrowedAsked.includes(facts[32].content),
      '--older-than 1 takes in the two-day-old fact, and --project leaves another project\'s out');
    assert(narrowed.out.includes('1 more record(s) of a private project') && !narrowedAsked.includes(both.content),
      'a record also tagged with a private project is left out unless that project is the one named');

    // ── a private project, named ──
    const { listed: named } = runAndApply([picks(1, 2)], '--project', PRIVATE);
    const afterNamed = await snapshot();
    const namedAsked = named.prompts.join('\n');
    assert(named.status === 0 && named.out.includes('2 record(s) to consider') && namedAsked.includes(hidden.content)
      && namedAsked.includes(both.content) && !namedAsked.includes('grebe hut has a door')
      && !named.out.includes('were left out'),
      `--project ${PRIVATE} considers that project's records, and only those`);
    assert(onlyMarked(afterRest, afterNamed, [hidden.id, both.id]), 'and marks them');

    const again = run([picks(1, 2)], '--project', PRIVATE);
    assert(again.status === 0 && again.prompts.length === 0 && again.out.includes('About to make 0 model call(s).')
      && again.out.includes('Picked as state: 0 of 0') && changed(afterNamed, await snapshot()).length === 0,
      'a second run picks nothing and asks nothing');

    // ── a pick too long to be nothing but a status ──
    const LONG_PROJECT = 'example-rec-long';
    const exactly = (length: number, start: string) => `${start.padEnd(length - 1, ' and it is still so')}.`;
    const longOne = await mk(exactly(300, 'The recnote-long grebe hut is waiting for paint'), 100, { tags: [`project:${LONG_PROJECT}`] }, 1);
    const atLimit = await mk(exactly(250, 'The recnote-limit grebe jetty is closed this week'), 100, { tags: [`project:${LONG_PROJECT}`] }, 2);
    const guarded = run([picks(1, 2)], '--project', LONG_PROJECT);
    const preview = JSON.parse(file(/Written to (\S+)/.exec(guarded.out)?.[1] ?? 'no-file') || '{}') as { records?: Array<{ id: string }> };
    assert(longOne.content.length === 300 && atLimit.content.length === 250 && guarded.status === 0
      && preview.records?.map((r) => r.id).join() === atLimit.id && !guarded.out.includes(longOne.id)
      && guarded.out.includes('Picked as state: 1 of 2; 1 more too long to be nothing but a status.'),
      `a picked record of 300 characters is left out of the file and the list, and counted; one of 250 is in (${preview.records?.length} in the file)`);

    const written = `${file(log)}\n${file(join(home, 'pipeline.log'))}`;
    assert(logged().length === 3 && !written.includes('recnote-'),
      'no record text reaches jarilo.log, at debug level, or pipeline.log');

    // Extracted state facts keep the model's tier up to mid; a list an operator
    // has read and applies does not.
    const appliedLimit = run([], '--apply', /Written to (\S+)/.exec(guarded.out)?.[1] ?? 'no-file');
    const afterLimit = (await as(() => db.retrieve({ ids: [atLimit.id], with_payload: true })))[0]?.payload as Payload | undefined;
    assert(appliedLimit.status === 0 && afterLimit?.state === true && afterLimit.tier === 'short',
      `--apply still sets the short tier (${String(afterLimit?.tier)}, ${String(afterLimit?.state)})`);
  } finally {
    const left = (await as(() => db.scrollAll({ with_payload: ['owner'], limit: 200 })))
      .filter((point) => (point.payload as Payload).owner === OWNER).map((point) => point.id);
    if (left.length) await as(() => db.delete({ points: left, wait: true }));
    if (teamId) await runAsOwner(TEAM_OWNER, () => db.delete({ points: [teamId], wait: true }));
  }
}
