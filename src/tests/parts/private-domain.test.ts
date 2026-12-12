// Private projects: ONE rule for who may change a record, at every door.
//
// A tool call is made "as a session of project X" by running it from a directory
// named X: that is how the stdio server decides which project its session is in.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TestKit } from '../pipeline.test.js';

const OWNER = 'pdw-ann';
const DECLARED = 'example-private,example-private-2';
const REFUSED = 'No memory with that id in this project.';
const PASSED_BY = '1 named id(s) were not replaced: not found in this project.';
const UNKNOWN_ID = '00000000-0000-4000-8000-00000000d0d0';

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[scope] Private projects: one rule for who may change a record, applied at every door');

  const { assert } = kit;
  const { runAsOwner } = await import('../../owner.js');
  const { db } = await import('../../memory/db.js');
  const { storeMemory, findNearDuplicate, ensureCollection } = await import('../../memory/store.js');
  const { consolidateSession } = await import('../../memory/consolidation.js');
  const { embed } = await import('../../memory/embeddings.js');
  const { getOutgoingLinks, getIncomingLinks } = await import('../../cache/redis.js');
  const { arbitrate, processSession } = await import('../../pipeline/extract.js');
  const scope = await import('../../scope.js');

  const savedDeclared = process.env.JARILO_PRIVATE_PROJECTS;
  const savedCwd = process.cwd();

  const as = <T>(fn: () => Promise<T>): Promise<T> => runAsOwner(OWNER, fn);
  const tool = async (project: string, name: string, args: Record<string, unknown>) => {
    const dir = join(kit.fixtureDir, 'pdw', project);
    mkdirSync(dir, { recursive: true });
    process.chdir(dir);
    try {
      return await as(() => kit.callTool(name, args));
    } finally {
      process.chdir(savedCwd);
    }
  };
  const mk = (content: string, tags: string[], extra: Record<string, unknown> = {}) => as(() => storeMemory({
    content, tier: 'mid', tags, sessionId: 's-pdwtest', importance: 0.7, ...extra,
  } as Parameters<typeof storeMemory>[0]));
  const release = (id: string, tags: string[]) =>
    as(() => db.setPayload({ points: [id], payload: { tags: [...tags, scope.RELEASED_TAG] }, wait: true }));
  const payload = async (id: string) =>
    ((await as(() => db.retrieve({ ids: [id], with_payload: true })))[0]?.payload ?? {}) as Record<string, unknown>;
  const tagsOf = async (id: string) => ((await payload(id)).tags as string[] | undefined) ?? [];
  const believed = async (id: string) => Number((await payload(id)).confidence ?? 0) > 0;
  const all = async () => (await as(() => db.scrollAll({ with_payload: true, limit: 200 })))
    .map((point) => ({ id: String(point.id), ...(point.payload as Record<string, unknown>) }) as Record<string, unknown> & { id: string });
  const byContent = async (text: string) => (await all()).find((r) => r.content === text);
  const links = async (id: string) => (await getOutgoingLinks(id)).length + (await getIncomingLinks(id)).length;
  const idOf = (text: string) => /^Memory saved: ([0-9a-f-]{36})/.exec(text)?.[1] ?? '';
  const one = (content: string, tags: string[], extra: Record<string, unknown> = {}) =>
    ({ content, tier: 'mid' as const, tags, importance: 0.6, ...extra });

  try {
    await ensureCollection();
    process.env.JARILO_PRIVATE_PROJECTS = DECLARED;

    // ── from a public session, a private record cannot be named into anything ──
    const secret = await mk('The bittern inventory is counted every Sunday.', ['project:example-private']);
    const openFact = await mk('The bittern hide has two windows.', ['project:example-open']);
    const secretGoal = await mk('Repair the bittern hide roof this winter.', ['goal:active', 'project:example-private']);

    const consolidated = await tool('example-open', 'memory_consolidate', {
      sessionId: 'pdw-open-1',
      memories: [one('The bittern inventory is counted every Monday.', [], { supersedes: [secret.id] })],
    });
    assert(!consolidated.isError && consolidated.text.includes(PASSED_BY) && !consolidated.text.includes(secret.id)
      && consolidated.text.includes('1 stored') && await believed(secret.id) && await links(secret.id) === 0,
      `memory_consolidate from elsewhere neither replaces nor links a private record, and says one id was passed by (${consolidated.text})`);

    const linkPrivate = await tool('example-open', 'memory_link', { sourceId: openFact.id, targetId: secret.id, linkType: 'related_to' });
    const linkUnknown = await tool('example-open', 'memory_link', { sourceId: openFact.id, targetId: UNKNOWN_ID, linkType: 'related_to' });
    const linkGarbage = await tool('example-open', 'memory_link', { sourceId: openFact.id, targetId: 'not-an-id', linkType: 'related_to' });
    assert(linkPrivate.isError && linkPrivate.text === REFUSED && linkUnknown.text === REFUSED && linkGarbage.text === REFUSED
      && await links(secret.id) === 0,
      `memory_link with a private record's id is refused with the words it has for an unknown id (${linkPrivate.text})`);

    const goalPrivate = await tool('example-open', 'memory_goal', { goalId: secretGoal.id, description: 'Overwritten from outside.', status: 'active' });
    const goalUnknown = await tool('example-open', 'memory_goal', { goalId: UNKNOWN_ID, description: 'Overwritten from outside.', status: 'active' });
    assert(goalPrivate.isError && goalPrivate.text === REFUSED && goalUnknown.text === REFUSED
      && (await payload(secretGoal.id)).content === 'Repair the bittern hide roof this winter.',
      `memory_goal does the same (${goalPrivate.text})`);

    // ── from a private session, a public record is shown and not changed ──
    const publicFact = await mk('The curlew roster is drawn up on Fridays.', ['project:example-open']);
    const notice = await tool('example-private', 'memory_save', {
      content: 'The curlew roster is drawn up on Fridays!', tier: 'mid', tags: [],
    });
    assert(notice.text.startsWith(`Near-duplicate of ${publicFact.id}`) && !notice.text.includes('supersedes')
      && notice.text.includes('another project'),
      `the near-duplicate notice does not offer to replace a record of another domain (${notice.text.slice(-90)})`);
    const replacing = await tool('example-private', 'memory_save', {
      content: 'The curlew roster is drawn up on Thursdays.', tier: 'mid', tags: [], supersedes: [publicFact.id],
    });
    assert(replacing.text.startsWith('Memory saved: ') && !replacing.text.includes('superseded:') && replacing.text.includes(PASSED_BY)
      && await believed(publicFact.id) && await links(publicFact.id) === 0
      && (await tagsOf(idOf(replacing.text))).includes('project:example-private'),
      `supersedes from a private project's session does not retire a public record (${replacing.text.slice(50)})`);

    // ── a released record is found elsewhere, and is read-only there ──
    const released = await mk('The shoveler feeding chart is pinned by the door.', ['project:example-private']);
    await release(released.id, ['project:example-private']);
    const releasedGoal = await mk('Complete the shoveler ringing report by autumn.', ['goal:active', 'project:example-private']);
    await release(releasedGoal.id, ['goal:active', 'project:example-private']);
    const mine = await mk('The shoveler count starts at dawn.', ['project:example-open']);

    const found = await tool('example-open', 'memory_search', { query: 'where is the shoveler feeding chart' });
    assert(found.text.includes('pinned by the door'), 'a released record is found by search from another project');
    const offered = await tool('example-open', 'memory_save', {
      content: 'The shoveler feeding chart is pinned by the door!', tier: 'mid', tags: [],
    });
    assert(offered.text.startsWith(`Near-duplicate of ${released.id}`) && !offered.text.includes('supersedes'),
      `and a save that reads like it is not offered to replace it (${offered.text.slice(-90)})`);
    const bySave = await tool('example-open', 'memory_save', {
      content: 'The shoveler feeding chart is kept in a drawer.', tier: 'mid', tags: [], supersedes: [released.id],
    });
    const byBatch = await tool('example-open', 'memory_consolidate', {
      sessionId: 'pdw-open-2', memories: [one('The shoveler feeding chart was thrown away.', [], { supersedes: [released.id] })],
    });
    const byLink = await tool('example-open', 'memory_link', { sourceId: mine.id, targetId: released.id, linkType: 'related_to' });
    const byId = await tool('example-open', 'memory_goal', { goalId: releasedGoal.id, description: 'Overwritten from outside.', status: 'active' });
    assert(bySave.text.includes(PASSED_BY) && byBatch.text.includes(PASSED_BY) && byLink.text === REFUSED && byId.text === REFUSED
      && await believed(released.id) && await links(released.id) === 0,
      'it cannot be replaced or linked from there');
    const restated = await tool('example-open', 'memory_goal', { description: 'Complete the shoveler ringing report by autumn!', status: 'active' });
    assert(!restated.isError && restated.text.startsWith('Goal active:') && !restated.text.includes(releasedGoal.id)
      && (await payload(releasedGoal.id)).content === 'Complete the shoveler ringing report by autumn.',
      `nor is a restated goal folded into it (${restated.text.slice(0, 40)})`);
    assert((await tagsOf(released.id)).includes(scope.RELEASED_TAG) && (await tagsOf(releasedGoal.id)).includes(scope.RELEASED_TAG),
      'and both records are still released afterwards');

    // ── goals have one door ──
    const goal = await mk('Ship the goosander importer this month.', ['goal:active', 'project:example-open']);
    const before = (await all()).length;
    const savedOver = await tool('example-open', 'memory_save', {
      content: 'The goosander importer shipped on Friday.', tier: 'mid', tags: [], supersedes: [goal.id],
    });
    const batchedOver = await tool('example-open', 'memory_consolidate', {
      sessionId: 'pdw-open-3',
      memories: [one('The goosander importer is written in Rust.', []), one('The goosander importer shipped.', [], { supersedes: [goal.id] })],
      sessionSummary: 'Shipped the goosander importer.',
    });
    assert(savedOver.isError && savedOver.text.includes('memory_goal') && batchedOver.isError && batchedOver.text.includes('memory_goal')
      && (await all()).length === before && await believed(goal.id)
      && (await payload(goal.id)).content === 'Ship the goosander importer this month.',
      `memory_save and memory_consolidate refuse the whole call when supersedes names a goal (${savedOver.text})`);

    const echo = await tool('example-open', 'memory_save', { content: 'Ship the goosander importer this month!', tier: 'mid', tags: [] });
    assert(echo.text.startsWith('Memory saved: ') && !echo.text.includes(goal.id),
      `a save that repeats a goal is stored, and no notice offers the goal's id (${echo.text.slice(0, 60)})`);

    const fact = await mk('The goosander nest box faces east.', ['project:example-open']);
    const factAsGoal = await tool('example-open', 'memory_goal', { goalId: fact.id, description: 'Turn the box around.', status: 'active' });
    assert(factAsGoal.text.startsWith('No goal found') && !(await tagsOf(fact.id)).some((t) => t.startsWith('goal:'))
      && (await payload(fact.id)).content === 'The goosander nest box faces east.',
      `memory_goal given a plain fact's id is refused, and the fact stays a fact (${factAsGoal.text.slice(0, 40)})`);
    const retired = await mk('Paint the goosander hide green.', ['goal:active', 'project:example-open'], { confidence: 0 });
    const revived = await tool('example-open', 'memory_goal', { goalId: retired.id, description: 'Paint it blue.', status: 'active' });
    assert(revived.text.startsWith('No goal found') && (await payload(retired.id)).content === 'Paint the goosander hide green.',
      `and given a retired goal's id (${revived.text.slice(0, 40)})`);

    // ── duplicates at consolidation ──
    const page = await mk('The smew hotline answers thirty calls a day.', ['project:example-open'], { origin: 'external' });
    const fromPrivate = await as(() => consolidateSession({
      sessionId: 'pdw-private-1', visibleTo: 'example-private',
      memories: [one('The smew hotline answers thirty calls a day!', ['project:example-private'], { origin: 'session' })],
    }));
    const beside = await byContent('The smew hotline answers thirty calls a day!');
    assert(fromPrivate.stored === 1 && await believed(page.id) && await links(page.id) === 0 && beside?.origin === 'external'
      && (beside.tags as string[]).includes('project:example-private') && (beside.supersedes as string[]).length === 0,
      `a private session's echo of a public external record is stored external beside it, and replaces nothing (${JSON.stringify(beside?.tags)})`);
    await mk('The smew hotline opens at nine in the morning.', ['project:example-open']);
    const repeated = await as(() => consolidateSession({
      sessionId: 'pdw-private-2', visibleTo: 'example-private',
      memories: [one('The smew hotline opens at nine in the morning!', ['project:example-private'], { origin: 'session' })],
    }));
    assert(repeated.stored === 0, `one that repeats a public trusted record is dropped (stored ${repeated.stored})`);

    const nearer = await mk('The garganey mailbox receives twenty letters a week.', ['project:example-open'], { origin: 'external' });
    const own = await mk('The garganey mailbox receives twenty letters per week.', ['project:example-private'], { origin: 'external' });
    await as(() => consolidateSession({
      sessionId: 'pdw-private-3', visibleTo: 'example-private',
      memories: [one('The garganey mailbox receives twenty letters a week!', ['project:example-private'], { origin: 'session' })],
    }));
    assert(await believed(nearer.id) && !(await believed(own.id)),
      "a nearer record outside the domain does not hide the session's own external record behind it");

    // ── the goal fold is part of the search ──
    const openGoal = await mk('Draft the pochard handbook before July.', ['goal:active', 'project:example-open']);
    const privateGoal = await mk('Draft the pochard handbook before July, please.', ['goal:active', 'project:example-private']);
    const nearest = await as(async () => findNearDuplicate(await embed('Draft the pochard handbook before July!', 'document'), 0.87, { tags: ['goal:active'] }));
    assert(nearest?.memory.id === openGoal.id, 'premise: of the two goals the public one reads nearer the restatement');
    const goalsBefore = (await all()).length;
    const inPrivate = await tool('example-private', 'memory_goal', { description: 'Draft the pochard handbook before July!', status: 'active' });
    const inOpen = await tool('example-open', 'memory_goal', { description: 'Draft the pochard handbook before July!', status: 'active' });
    assert(inPrivate.text.includes(privateGoal.id) && !inPrivate.text.includes(openGoal.id) && inOpen.text.includes(openGoal.id)
      && (await all()).length === goalsBefore,
      "a restated goal folds into the goal of the session's own domain, and no third one is made");

    // ── no session writes another private project's name ──
    mkdirSync(join(process.env.JARILO_HOME!, 'state'), { recursive: true });
    const human = (content: string) => ({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content } });
    const says = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    const run = (project: string, content: string, tags: string[]) => as(() => processSession({
      sessionId: `pdw-${project}-${Date.now()}`,
      transcriptPath: kit.writeFixture(`pdw-${project}.jsonl`, [human('How is the scaup survey?'), says('Done.'), human('And the map?'), says('Drawn.')]),
      cwd: '/tmp/pdwtest', project, enqueuedAt: new Date().toISOString(),
    }, {
      runExtraction: async () => ({ facts: [one(content, tags)], episode: null }),
      runArbitration: async () => [],
    }));
    await run('example-private', 'The scaup survey covered nine lakes.', ['project:example-private-2']);
    const filed = (await byContent('The scaup survey covered nine lakes.'))?.tags as string[] | undefined;
    assert(filed?.includes('project:example-private') === true && !filed.includes('project:example-private-2'),
      `a private session's fact filed under another private project keeps its own only (${JSON.stringify(filed)})`);
    await run('example-open', 'The scaup map is drawn on waxed paper.', ['project:example-private']);
    const refiled = (await byContent('The scaup map is drawn on waxed paper.'))?.tags as string[] | undefined;
    const searched = await tool('example-open', 'memory_search', { query: 'what is the scaup map drawn on' });
    assert(refiled?.includes('project:example-open') === true && !refiled.includes('project:example-private')
      && searched.text.includes('drawn on waxed paper'),
      `a public session's fact filed under a private project gets its own project, and that session finds it (${JSON.stringify(refiled)})`);

    const named = await tool('example-open', 'memory_save', {
      content: 'The scaup rings are stored in the shed.', tier: 'mid', tags: ['project:example-private'],
    });
    const namedTags = await tagsOf(idOf(named.text));
    assert(namedTags.includes('project:example-open') && !namedTags.includes('project:example-private'),
      `memory_save does not store another session's private project tag (${JSON.stringify(namedTags)})`);
    await tool('example-open', 'memory_consolidate', {
      sessionId: 'pdw-open-4', memories: [one('The scaup boat needs a new oar.', ['project:example-private'])],
    });
    const batchTags = (await byContent('The scaup boat needs a new oar.'))?.tags as string[] | undefined;
    assert(!!batchTags && !batchTags.includes('project:example-private'),
      `nor does memory_consolidate (${JSON.stringify(batchTags)})`);
    const namedGoal = await tool('example-open', 'memory_goal', {
      description: 'Count every scaup on the estuary.', status: 'active', project: 'example-private',
    });
    const namedGoalId = /^Goal active: ([0-9a-f-]{36})/.exec(namedGoal.text)?.[1] ?? '';
    const loaded = await tool('example-open', 'memory_load', { currentTask: 'counting scaup on the estuary' });
    assert(!!namedGoalId && (await tagsOf(namedGoalId)).includes('project:example-open')
      && !(await tagsOf(namedGoalId)).includes('project:example-private') && loaded.text.includes(namedGoalId),
      `memory_goal naming a private project from elsewhere makes a goal of the session's own, and that session lists it`);

    const both = await mk('The scaup ledger lists forty rings.', ['project:example-private', 'project:example-private-2']);
    await release(both.id, ['project:example-private', 'project:example-private-2']);
    const merged = await as(() => arbitrate(
      [one('The scaup ledger lists fifty rings.', [])],
      async () => [{ index: 0, action: 'UPDATE' as const, targetId: both.id, content: 'The scaup ledger lists fifty rings.' }],
      'example-private',
    ));
    assert(merged.counts.update === 1 && merged.memories[0]?.tags.includes('project:example-private') === true
      && !merged.memories[0].tags.includes('project:example-private-2'),
      `an arbitration update does not carry another private project's tag along (${JSON.stringify(merged.memories[0]?.tags)})`);
    await mk('The scaup ledger is bound in green cloth.', ['project:example-private', 'project:example-private-2'], { origin: 'external' })
      .then((r) => release(r.id, ['project:example-private', 'project:example-private-2']));
    await as(() => consolidateSession({
      sessionId: 'pdw-private-4', visibleTo: 'example-private',
      memories: [one('The scaup ledger is bound in green cloth!', ['project:example-private'], { origin: 'session' })],
    }));
    const inherited = (await byContent('The scaup ledger is bound in green cloth!'))?.tags as string[] | undefined;
    assert(!!inherited && inherited.includes('project:example-private') && !inherited.includes('project:example-private-2'),
      `nor does a replacement decided by consolidation (${JSON.stringify(inherited)})`);

    // ── the store cannot be asked: the call fails instead of going ahead ──
    const target = await mk('The tufted duck log is weekly.', ['project:example-open']);
    const openTarget = await mk('Index the tufted duck log this spring.', ['goal:active', 'project:example-open']);
    const count = (await all()).length;
    const realRetrieve = db.retrieve;
    let failed: Array<{ text: string; isError: boolean }>;
    try {
      db.retrieve = (async () => { throw new Error('store unreachable'); }) as typeof db.retrieve;
      failed = [
        await tool('example-open', 'memory_save', { content: 'The tufted duck log is daily.', tier: 'mid', tags: [], supersedes: [target.id] }),
        await tool('example-open', 'memory_consolidate', {
          sessionId: 'pdw-open-5', memories: [one('The tufted duck log is monthly.', [], { supersedes: [target.id] })],
        }),
        await tool('example-open', 'memory_link', { sourceId: target.id, targetId: openTarget.id, linkType: 'related_to' }),
        await tool('example-open', 'memory_goal', { goalId: openTarget.id, description: 'Changed blind.', status: 'active' }),
      ];
    } finally {
      db.retrieve = realRetrieve;
    }
    assert(failed.every((r) => r.isError && r.text.includes('store unreachable')) && (await all()).length === count
      && await believed(target.id) && await links(target.id) === 0
      && (await payload(openTarget.id)).content === 'Index the tufted duck log this spring.',
      `when the store cannot be asked, all four id-addressed calls fail and write nothing (${failed.map((r) => r.isError)})`);

    // ── nothing declared private: across projects as before ──
    process.env.JARILO_PRIVATE_PROJECTS = '';
    const alpha = await mk('The wigeon tally is kept in ink.', ['project:example-private']);
    const beta = await mk('The wigeon tally is copied on Sundays.', ['project:example-open']);
    const across = await tool('example-open', 'memory_save', {
      content: 'The wigeon tally is kept in pencil.', tier: 'mid', tags: [], supersedes: [alpha.id],
    });
    assert(across.text.includes(`superseded: ${alpha.id}`) && !(await believed(alpha.id)),
      'with nothing declared private, supersedes works across projects');
    const linked = await tool('example-private-2', 'memory_link', { sourceId: beta.id, targetId: idOf(across.text), linkType: 'related_to' });
    assert(!linked.isError && linked.text.startsWith('Link created'), `and linking does (${linked.text.slice(0, 40)})`);
    const farGoal = await mk('Publish the wigeon almanac next year.', ['goal:active', 'project:example-private']);
    const folded = await tool('example-open', 'memory_goal', { description: 'Publish the wigeon almanac next year!', status: 'active' });
    assert(folded.text.startsWith('Matched an existing goal') && folded.text.includes(farGoal.id),
      `and so does the goal fold (${folded.text.slice(0, 40)})`);
  } finally {
    process.chdir(savedCwd);
    if (savedDeclared === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
    else process.env.JARILO_PRIVATE_PROJECTS = savedDeclared;
    const left = (await all()).map((r) => r.id);
    if (left.length) await as(() => db.delete({ points: left, wait: true }));
  }
}
