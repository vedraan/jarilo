// Private projects: each rule exists once, the places that apply it fail closed,
// and patterns, unshare, name filters and a session's identity follow the same
// rules. The rules for parts are at the top of version.test.ts.
//
// Strict mode, under an owner of its own. A tool call is made "as a session of
// project X" by running it from a directory named X. Each point is a block of
// its own, so that one that fails does not hide the others.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestKit } from '../pipeline.test.js';

const OWNER = 'pon-ann';
const DECLARED = 'example-private,example-private-2';
const REFUSED = 'No memory with that id in this project.';

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[private-once] Private projects: one implementation per rule, failing closed');

  const { assert } = kit;
  const { runAsOwner, callerIsAdmin, TEAM_OWNER } = await import('../../owner.js');
  const { db } = await import('../../memory/db.js');
  const store = await import('../../memory/store.js');
  const { storeMemory, storeEpisode, ensureCollection } = store;
  const { buildContextBundle } = await import('../../memory/inject.js');
  const { createPattern, listPatterns } = await import('../../memory/patterns.js');
  const { updateGoal } = await import('../../memory/goals.js');
  const { embed } = await import('../../memory/embeddings.js');
  const { processSession } = await import('../../pipeline/extract.js');
  const scope = await import('../../scope.js');

  const saved = {
    JARILO_PRIVATE_PROJECTS: process.env.JARILO_PRIVATE_PROJECTS,
    JARILO_REQUIRE_OWNER_CONTEXT: process.env.JARILO_REQUIRE_OWNER_CONTEXT,
    JARILO_GOALS_ALL: process.env.JARILO_GOALS_ALL,
  };
  const savedCwd = process.cwd();
  const configFile = join(process.env.JARILO_HOME!, 'config.json');
  const savedConfig = existsSync(configFile) ? readFileSync(configFile, 'utf8') : undefined;
  const teamCopies: string[] = [];

  const as = <T>(fn: () => Promise<T>, admin = false): Promise<T> => runAsOwner(OWNER, fn, { admin });
  const tool = async (project: string, name: string, args: Record<string, unknown>, admin = false) => {
    const dir = join(kit.fixtureDir, 'pon', project);
    mkdirSync(dir, { recursive: true });
    process.chdir(dir);
    try {
      return await as(() => kit.callTool(name, args), admin);
    } finally {
      process.chdir(savedCwd);
    }
  };
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const mk = (content: string, tags: string[], extra: Record<string, unknown> = {}) => as(() => storeMemory({
    content, tier: 'mid', tags, sessionId: 's-pontest', importance: 0.7, ...extra,
  } as Parameters<typeof storeMemory>[0]));
  const setPayload = (id: string, payload: Record<string, unknown>) =>
    as(() => db.setPayload({ points: [id], payload, wait: true }));
  const release = (id: string, tags: string[]) => setPayload(id, { tags: [...tags, scope.RELEASED_TAG] });
  const records = async (owner = OWNER) => (await runAsOwner(owner, () => db.scrollAll({ with_payload: true, limit: 200 })))
    .map((point) => ({ id: String(point.id), payload: point.payload as Record<string, unknown> }));
  const payloadOf = async (id: string) => (await records()).find((r) => r.id === id)?.payload ?? {};
  const tagsOf = async (id: string) => ((await payloadOf(id)).tags as string[] | undefined) ?? [];
  const byText = async (text: string) => (await records()).find((r) => r.payload.content === text)?.payload;
  const wipe = async () => {
    for (const owner of [OWNER]) {
      const left = (await records(owner)).map((r) => r.id);
      if (left.length) await runAsOwner(owner, () => db.delete({ points: left, wait: true }));
    }
  };

  const human = (content: string, cwd?: string) =>
    ({ type: 'user', origin: { kind: 'human' }, ...(cwd ? { cwd } : {}), message: { role: 'user', content } });
  const says = (text: string, cwd?: string) =>
    ({ type: 'assistant', ...(cwd ? { cwd } : {}), message: { role: 'assistant', content: [{ type: 'text', text }] } });

  /** One point of the task: from an empty store, and a throw is one failed assertion. */
  const point = async (name: string, run: () => Promise<void>): Promise<void> => {
    process.env.JARILO_PRIVATE_PROJECTS = DECLARED;
    try {
      await wipe();
      await run();
    } catch (err) {
      assert(false, `${name} threw: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      process.chdir(savedCwd);
    }
  };

  try {
    await ensureCollection();
    process.env.JARILO_REQUIRE_OWNER_CONTEXT = '1';
    delete process.env.JARILO_GOALS_ALL;
    mkdirSync(join(process.env.JARILO_HOME!, 'state'), { recursive: true });

    // ── A.1: what may be shown, in code and as a query ──
    await point('A.1', async () => {
      const P = 'project:example-private';
      const P2 = 'project:example-private-2';
      const R = scope.RELEASED_TAG;
      const shapes: Array<{ tags?: string[]; project?: string }> = [
        { tags: [] },
        { tags: ['project:example-open'] },
        { tags: [P] },
        { tags: [P, R] },
        { tags: [R] },
        { tags: [], project: 'example-private' },
        { tags: [R], project: 'example-private' },
        { tags: [], project: 'example-open' },
        { tags: [P, P2] },
        { tags: [P, P2, R] },
        { tags: [P], project: 'example-private-2' },
        { tags: [P, R], project: 'example-private-2' },
        { tags: ['project:Example-Private'] },
        { project: 'example-private' },
        { tags: ['project:example-open'], project: 'example-private' },
      ];
      const ids: string[] = [];
      for (let i = 0; i < shapes.length; i++) {
        const made = await mk(`Shape ${i} of the dunlin record table.`, []);
        ids.push(made.id);
        // `null` removes a key: the shape with no tags at all.
        await setPayload(made.id, { tags: shapes[i]!.tags ?? null, ...(shapes[i]!.project ? { project: shapes[i]!.project } : {}) });
      }

      const disagreements: string[] = [];
      let hiddenRows = 0;
      for (const declared of [DECLARED, '']) {
        process.env.JARILO_PRIVATE_PROJECTS = declared;
        for (const session of [null, 'example-open', 'example-private', 'example-private-2']) {
          const { mustNot } = scope.visibilityConditions(session);
          const shown = new Set((await as(() => db.scrollAll({
            filter: { must: [{ has_id: ids }], ...(mustNot.length ? { must_not: mustNot } : {}) },
            with_payload: false, limit: 200,
          }))).map((p) => String(p.id)));
          shapes.forEach((shape, i) => {
            const hidden = scope.hiddenFrom(session, shape);
            if (hidden) hiddenRows++;
            if (hidden === shown.has(ids[i]!)) disagreements.push(`shape ${i} for ${session} declared "${declared}"`);
          });
        }
      }
      assert(disagreements.length === 0 && hiddenRows > 10,
        `hiddenFrom and visibilityConditions agree on every one of ${shapes.length} shapes, for every session (${disagreements.join('; ')})`);
    });

    await point('A.1 queries', async () => {
      const episode = await as(() => storeEpisode({
        sessionId: 's-pontest', summary: 'Mapped the dunlin roosts along the estuary.', keyDecisions: [], newFacts: [],
        memoryIds: [], sentiment: 'neutral', project: 'example-private',
      }));
      await setPayload(episode.id, { tags: [scope.RELEASED_TAG] });
      const vector = await embed('Mapped the dunlin roosts along the estuary.', 'document');
      const found = await as(() => store.searchByEmbedding(vector, 10, 0, { visibleTo: 'example-open' }));
      const episodes = await as(() => store.searchEpisodes('dunlin roosts', 5, { visibleTo: 'example-open' }));
      const recent = await as(() => store.getRecentEpisodes(3, { visibleTo: 'example-open' }));
      const duplicate = await as(() => store.findNearDuplicate(vector, 0.87, { storedVisibleTo: 'example-open' }));
      assert(found.some((r) => r.memory.id === episode.id && r.memory.project === 'private')
        && episodes.some((r) => r.episode.id === episode.id && r.episode.project === 'private' && !('tags' in r.episode))
        && recent.some((e) => e.id === episode.id && e.project === 'private' && !('tags' in e))
        && duplicate?.memory.id === episode.id,
        'a released record that names its project only in the project field is shown by all four queries, anonymous where it is shown');
    });

    // ── A.2 and A.3: loading for a session, and the two meanings ──
    await point('A.2', async () => {
      const open = await mk('The sanderling tide count is weekly.', ['project:example-open', 'topic']);
      const hidden = await mk('The sanderling key safe code is private.', ['project:example-private', 'topic']);
      const released = await mk('The sanderling leaflet is printed in blue.', ['project:example-private', 'topic']);
      await release(released.id, ['project:example-private', 'topic']);
      const all = await as(() => store.getAllMemories(undefined, { visibleTo: 'example-open' }));
      const tagged = await as(() => store.getMemoriesByTag('topic', { visibleTo: 'example-open' }));
      const asStored = await as(() => store.getAllMemories());
      const ok = (list: typeof all) => list.length === 2 && list.some((m) => m.id === open.id)
        && list.find((m) => m.id === released.id)?.tags.join() === 'project:private,topic'
        && !list.some((m) => m.id === hidden.id);
      assert(ok(all) && ok(tagged) && asStored.length === 3,
        'getAllMemories and getMemoriesByTag load for a session: unreleased records dropped, released ones anonymous');
    });

    await point('A.3', async () => {
      const hidden = await mk('The sanderling ringing permit number is on the shelf.', ['project:example-private']);
      const released = await mk('The sanderling hut kettle is descaled monthly.', ['project:example-private']);
      await release(released.id, ['project:example-private']);
      const at = async (text: string) => as(async () => store.findNearDuplicate(
        await embed(text, 'document'), 0.87, { storedVisibleTo: 'example-open' }));
      const none = await at('The sanderling ringing permit number is on the shelf.');
      const stored = await at('The sanderling hut kettle is descaled monthly.');
      assert(!none && stored?.memory.id === released.id && stored.memory.tags.includes('project:example-private')
        && hidden.id !== released.id,
        'findNearDuplicate with storedVisibleTo leaves out what the session may not be shown, and returns the match as stored');
    });

    // ── A.4: the tags a session may write ──
    await point('A.4 function', async () => {
      const w = (session: string | null, tags: string[], named?: string) => scope.writtenTags(session, tags, named).join();
      const untouched = ['project:example-open', 'topic'];
      const got = [
        w(null, ['project:example-private', 'topic']),
        w('example-open', ['project:Example-Private-2', 'project:example-open']),
        w('example-private', ['project:example-private-2', 'topic']),
        w('example-private', ['project:EXAMPLE-PRIVATE']),
        w('example-open', [], 'Example-Private'),
        w('example-private', [], 'example-open'),
        w(null, [], 'example-private'),
        w('unknown', ['topic'], 'unknown'),
        w('example-open', [], 'example-other'),
      ];
      const want = ['topic', 'project:example-open', 'topic,project:example-private', 'project:example-private',
        'project:example-open', 'project:example-private', '', 'topic', 'project:example-other'];
      assert(JSON.stringify(got) === JSON.stringify(want) && scope.writtenTags('example-open', untouched) === untouched,
        `writtenTags: no other private project's tag, the session's own when private, a named one only from inside (${JSON.stringify(got)})`);
    });

    await point('A.4 updateGoal', async () => {
      const both = ['goal:active', 'project:example-private', 'project:example-private-2'];
      const goal = await mk('Relay the turnstone boardwalk.', both);
      await release(goal.id, both);
      const updated = await tool('example-private', 'memory_goal', {
        goalId: goal.id, description: 'Relay the turnstone boardwalk.', status: 'active', progress: 'timber ordered',
      });
      const tags = await tagsOf(goal.id);
      const again = await tool('example-private', 'memory_goal', {
        goalId: goal.id, description: 'Relay the turnstone boardwalk.', status: 'active', progress: 'timber delivered',
      });
      const listed = await tool('example-private', 'memory_load', { currentTask: 'the turnstone boardwalk' });
      assert(!updated.isError && !again.isError && again.text.startsWith('Goal updated in place')
        && tags.join() === 'project:example-private,goal:active' && listed.text.includes(`id: ${goal.id}`),
        `a goal of two private projects updated from one of them stays in it, seen and changeable (${tags.join()})`);

      // A caller that is not a session keeps the tags it found.
      const plain = await mk('Paint the turnstone rail.', ['goal:active', 'project:example-private']);
      await as(() => updateGoal({ goalId: plain.id, status: 'active', progress: 'primer on' }));
      assert((await tagsOf(plain.id)).includes('project:example-private'), 'updateGoal without a session leaves the tags');
    });

    await point('A.4 pipeline goal update', async () => {
      const both = ['goal:active', 'project:example-private', 'project:example-private-2'];
      const goal = await mk('Index the turnstone logbooks.', both);
      await release(goal.id, both);
      await as(() => processSession({
        sessionId: `pon-goal-${Date.now()}`,
        transcriptPath: kit.writeFixture('pon-goal.jsonl', [human('How is the index?'), says('Halfway.'), human('Note it.'), says('Noted.')]),
        cwd: '/x/pon/example-private', project: 'example-private', enqueuedAt: new Date().toISOString(),
      }, {
        runExtraction: async () => ({ facts: [], episode: null, goalUpdates: [{ goalId: goal.id, status: 'active' as const, progress: 'halfway' }] }),
        runArbitration: async () => [],
      }));
      const tags = await tagsOf(goal.id);
      assert(tags.join() === 'project:example-private,goal:active',
        `and so does one the pipeline records progress on (${tags.join()})`);
    });

    // ── B.5: the goal board is whole or empty ──
    const goalFixture = async () => {
      await mk('Settle the knot lease quarrel.', ['goal:active', 'project:example-private'], { progressAt: daysAgo(30) });
      await mk('Repaint the knot viewing screen.', ['goal:active', 'project:example-open'], { progressAt: daysAgo(30) });
    };
    const isGoalRead = (args: unknown) => JSON.stringify(args).includes('goal:active');
    const gather = () => as(() => buildContextBundle('the knot', 20, 'example-open', { consolidate: false, budgetBytes: 60_000 }));

    await point('B.5 unreadable declaration', async () => {
      delete process.env.JARILO_PRIVATE_PROJECTS;
      writeFileSync(configFile, JSON.stringify({ privateProjects: ['example-private'] }));
      await goalFixture();
      const real = db.scrollAll;
      let broken = false;
      let bundle: Awaited<ReturnType<typeof gather>>;
      try {
        // The declaration goes bad after the gather has started, before the goals are sorted out.
        db.scrollAll = (async (args: Parameters<typeof real>[0]) => {
          const points = await real(args);
          if (isGoalRead(args)) { writeFileSync(configFile, '{ not json'); broken = true; }
          return points;
        }) as typeof real;
        bundle = await gather();
      } finally {
        db.scrollAll = real;
        rmSync(configFile, { force: true });
      }
      const texts = [bundle.full, bundle.compact];
      assert(broken && texts.every((t) => !t.includes('lease quarrel') && !t.includes('[example-private]')
        && t.includes('A goal in a private project') && t.includes('viewing screen')),
        'a declaration that goes unreadable during a gather does not reach the goal board: it was read once');
    });

    await point('B.5 failing step', async () => {
      await goalFixture();
      const logFile = process.env.JARILO_LOG!;
      const warns = () => readFileSync(logFile, 'utf8').split('goal fetch failed').length - 1;
      const before = warns();
      const real = db.scrollAll;
      let bundle: Awaited<ReturnType<typeof gather>>;
      try {
        // One more goal, whose tags cannot be read by the step that conceals.
        db.scrollAll = (async (args: Parameters<typeof real>[0]) => {
          const points = await real(args);
          if (!isGoalRead(args)) return points;
          const tags = Object.assign(['goal:active', 'project:example-private'], { some: () => { throw new Error('unreadable'); } });
          const bad = { ...points[0]!, id: '00000000-0000-4000-8000-00000000b0b0', payload: { ...points[0]!.payload, tags } };
          return [...points, bad];
        }) as typeof real;
        bundle = await gather();
      } finally {
        db.scrollAll = real;
      }
      const texts = [bundle.full, bundle.compact];
      // The open goal is still found by the search, as any record is; the board is what must be empty.
      assert(texts.every((t) => !t.includes('## Active Goals') && !t.includes('## Other Projects')
        && !t.includes('lease quarrel')) && warns() === before + 1,
        `a step that fails leaves both goal lists empty in both renderings, with one warn (${warns() - before})`);
    });

    // ── C.7: memory_unshare ──
    await point('C.7', async () => {
      const fact = await mk('The godwit rota starts in April.', ['project:example-private']);
      await release(fact.id, ['project:example-private']);
      const publish = async () => {
        const said = await tool('example-private', 'memory_share', { id: fact.id });
        const id = /team space as ([0-9a-f-]{36})/.exec(said.text)?.[1] ?? '';
        if (!id) throw new Error(`setup: not published (${said.text.slice(0, 60)})`);
        teamCopies.push(id);
        return id;
      };
      const there = async (id: string) => (await runAsOwner(TEAM_OWNER, () => db.retrieve({ ids: [id], with_payload: false }))).length === 1;

      const first = await publish();
      const byCopy = await tool('example-open', 'memory_unshare', { id: first });
      const bySource = await tool('example-open', 'memory_unshare', { id: fact.id });
      assert([byCopy, bySource].every((r) => r.isError && r.text === REFUSED) && await there(first)
        && (await payloadOf(fact.id)).sharedAs === first,
        `memory_unshare from another project is refused with the common text, and the copy is still there (${byCopy.text.slice(0, 60)})`);
      const own = await tool('example-private', 'memory_unshare', { id: first });
      assert(!own.isError && !(await there(first)), "it works from the record's own project");
      const second = await publish();
      const admin = await tool('example-open', 'memory_unshare', { id: second }, true);
      const adminOwn = await tool('example-private', 'memory_unshare', { id: second }, true);
      assert(admin.isError && admin.text === REFUSED && !adminOwn.isError && !(await there(second)),
        `an admin's session is held to the same rule (${admin.text.slice(0, 60)})`);
      const third = await publish();
      await as(() => db.delete({ points: [fact.id], wait: true }));
      const orphan = await tool('example-open', 'memory_unshare', { id: third });
      assert(!orphan.isError && !(await there(third)), 'a publisher still withdraws a copy whose source is gone');
    });

    // ── C.8: a private project's name is not a filter outside it ──
    await point('C.8', async () => {
      const released = await mk('The whimbrel board is repainted each May.', ['project:example-private']);
      await release(released.id, ['project:example-private']);
      await mk('The whimbrel gate is oiled in autumn.', ['project:example-open']);
      const load = async (project?: string) => (await tool('example-open', 'memory_load', {
        currentTask: 'the whimbrel board', ...(project ? { project } : {}),
      })).text;
      await load(); // Showing moves access times; the two compared come after.
      const without = await load();
      const named = await load('example-private');
      const otherCase = await load('Example-Private');
      assert(without === named && without === otherCase && without.includes('repainted each May'),
        "memory_load naming another private project returns what it returns without the name");

      const vector = await embed('the whimbrel board', 'query');
      const filter = { tags: ['project:example-private'], visibleTo: 'example-open' };
      const filtered = await as(() => store.searchByEmbedding(vector, 10, 0, filter));
      const byTag = await as(() => store.getMemoriesByTag('project:example-private', { visibleTo: 'example-open' }));
      const unfiltered = await as(() => store.searchByEmbedding(vector, 10, 0, { visibleTo: 'example-open' }));
      const inside = await as(() => store.searchByEmbedding(vector, 10, 0, { ...filter, visibleTo: 'example-private' }));
      assert(filtered.length === 0 && byTag.length === 0 && unfiltered.some((r) => r.memory.id === released.id)
        && inside.some((r) => r.memory.id === released.id),
        `a tag filter on another private project matches nothing; the released record is found without it (${filtered.length}/${byTag.length})`);
    });

    // ── C.9: patterns are records like any other ──
    await point('C.9', async () => {
      const own = 'example-pon-own';
      const all = 'example-pon-all';
      const create = (project: string, name: string, description: string) => tool(project, 'memory_pattern', {
        action: 'create', name, description, cues: [`${name} cue`], reaction: 'Say so.',
      });
      await create('example-private', own, 'An invented tripwire about the greenshank ledger.');
      await create('example-open', all, 'An invented tripwire about the greenshank ferry.');
      const patterns = await as(() => listPatterns());
      const ownId = patterns.find((p) => p.name === own)!.id;
      assert(patterns.find((p) => p.name === own)!.tags.includes('project:example-private')
        && !patterns.find((p) => p.name === all)!.tags.some((t) => t.startsWith('project:')),
        "a pattern created in a private project's session carries its tag, and one created elsewhere carries none");

      await as(() => storeEpisode({
        sessionId: 's-pontest', summary: 'Both tripwires fired.', keyDecisions: [], newFacts: [], memoryIds: [],
        sentiment: 'neutral', project: 'example-private', patternOutcomes: [{ name: own, engaged: true }, { name: all, engaged: false }],
      }));

      const seenBy = async (project: string) => {
        const bundle = await as(() => buildContextBundle('the greenshank', 20, project, { consolidate: false, budgetBytes: 60_000 }));
        return {
          snapshot: bundle.patterns,
          injection: bundle.full + bundle.compact,
          list: (await tool(project, 'memory_pattern', { action: 'list' })).text,
          search: (await tool(project, 'memory_search', { query: 'greenshank tripwire', topK: 20 })).text,
          timeline: (await tool(project, 'memory_timeline', { startDate: '2000-01-01' })).text,
          intuition: (await tool(project, 'memory_intuition', {})).text,
        };
      };
      const outside = await seenBy('example-open');
      const outsideLeaks = Object.entries(outside).filter(([, t]) => t.includes(own) || t.includes('greenshank ledger')).map(([k]) => k);
      assert(outsideLeaks.length === 0 && outside.snapshot.includes(all) && outside.list.includes(all)
        && outside.search.includes('greenshank ferry') && outside.timeline.includes('greenshank ferry')
        && outside.injection.includes(`${all} fired`) && outside.intuition.includes(all),
        `it is absent from another project's snapshot, list, statistics, search and timeline, where the untagged one is (${outsideLeaks.join()})`);
      const inside = await seenBy('example-private');
      assert(inside.snapshot.includes(own) && inside.snapshot.includes(all) && inside.list.includes(own) && inside.list.includes(all)
        && inside.search.includes('greenshank ledger') && inside.timeline.includes('greenshank ledger')
        && inside.injection.includes(`${own} fired`) && inside.intuition.includes(own),
        'and present in its own, with the untagged one');

      const muteOutside = await tool('example-open', 'memory_pattern', { action: 'mute', name: own });
      const updateById = await tool('example-open', 'memory_pattern', { action: 'update', patternId: ownId, reaction: 'Changed.' });
      assert(muteOutside.isError && muteOutside.text === `memory_pattern: no pattern named "${own}"`
        && updateById.isError && updateById.text === `memory_pattern: no pattern with id ${ownId}`
        && (await payloadOf(ownId)).patternReaction === 'Say so.' && !(await tagsOf(ownId)).includes('pattern:muted'),
        `another project cannot mute or update it, and is told there is none (${muteOutside.text})`);

      await release(ownId, await tagsOf(ownId));
      const released = await seenBy('example-open');
      assert(released.snapshot.includes(own) && released.list.includes(own) && released.search.includes('greenshank ledger')
        && released.timeline.includes('greenshank ledger') && !Object.values(released).some((t) => t.includes('project:example-private')),
        'released, it is everywhere, and names no project');
      const muteReleased = await tool('example-open', 'memory_pattern', { action: 'mute', name: own });
      assert(muteReleased.isError && muteReleased.text === REFUSED, `and read-only outside its own (${muteReleased.text})`);
      const muteOwn = await tool('example-private', 'memory_pattern', { action: 'mute', name: own });
      const muteAll = await tool('example-private', 'memory_pattern', { action: 'mute', name: all });
      assert(!muteOwn.isError && !muteAll.isError && (await tagsOf(ownId)).includes('pattern:muted'),
        "its own session changes it, and a pattern of no private project as before");

      const direct = await as(() => createPattern({
        name: 'example-pon-direct', description: 'An invented tripwire about the greenshank map.',
        cues: ['greenshank map cue'], reaction: 'Say so.', project: 'example-private',
      }));
      assert(direct.tags.includes('project:example-private'), 'createPattern without a session keeps the project it is given');
    });

    // ── C.10: an identical save from outside ──
    await point('C.10', async () => {
      const text = 'The redshank scope lives in the blue cupboard.';
      const fact = await mk(text, ['project:example-private']);
      await release(fact.id, ['project:example-private']);
      const save = (project: string) => tool(project, 'memory_save', { content: text, tier: 'mid', tags: [] });
      const before = await payloadOf(fact.id);
      const outside = await save('example-open');
      const after = await payloadOf(fact.id);
      assert(outside.text.startsWith('Already stored') && after.accessCount === before.accessCount
        && after.lastAccessed === before.lastAccessed,
        `an identical save from outside the domain reinforces nothing (${before.accessCount} -> ${after.accessCount})`);
      await save('example-private');
      assert((await payloadOf(fact.id)).accessCount === Number(before.accessCount) + 1, 'from inside it counts as before');
    });

    // ── C.11: the timeline's query search ──
    await point('C.11', async () => {
      const query = 'curlew sandpiper passage dates';
      const vector = await embed(query, 'query');
      // More hidden records than the search has places, each as near the query as can be.
      for (let i = 0; i < 52; i++) await mk(`Hidden passage note ${i}.`, ['project:example-private'], { embedding: vector });
      const open = await mk('The curlew sandpiper passage is logged on the wall chart.', ['project:example-open']);
      const results = await as(() => store.searchByTimeRange('2000-01-01', undefined, query, { visibleTo: 'example-open' }));
      assert(results.length === 1 && results[0]!.memory.id === open.id,
        `hidden records do not use up the places of the timeline's search (${results.length})`);
    });

    // ── C.12: private if any part was ──
    await point('C.12', async () => {
      const run = (name: string, entries: unknown[], fact: string) => as(() => processSession({
        sessionId: `pon-${name}-${Date.now()}`,
        transcriptPath: kit.writeFixture(`pon-${name}.jsonl`, entries),
        cwd: '/x/pon/example-open', project: 'example-open', enqueuedAt: new Date().toISOString(),
      }, {
        runExtraction: async () => ({
          facts: [{ content: fact, tier: 'mid' as const, tags: [], importance: 0.6 }],
          episode: { summary: `${fact} (episode)`, keyDecisions: [], newFacts: [], sentiment: 'neutral' as const },
        }),
        runArbitration: async () => [],
      }));

      const inPrivate = '/x/pon/example-private/sub';
      const inOpen = '/x/pon/example-open';
      await run('moved', [
        human('Where is the hide key?', inPrivate), says('On the hook.', inPrivate),
        human('Now the other project.', inOpen), says('Done.', inOpen), human('Thanks.', inOpen), says('Welcome.', inOpen),
      ], 'The spotted redshank key hangs on a hook.');
      const fact = await byText('The spotted redshank key hangs on a hook.');
      const episode = await byText('The spotted redshank key hangs on a hook. (episode)');
      assert((fact?.tags as string[] | undefined)?.includes('project:example-private') === true
        && episode?.project === 'example-private',
        `a session that began inside a private project is that project's, wherever it ended (${JSON.stringify(fact?.tags)})`);

      const second = '/x/pon/Example-Private-2';
      await run('several', [
        human('One.', inPrivate), says('Two.', second), human('Three.', second), says('Four.', second), human('Five.', inOpen),
      ], 'The spotted redshank ladder is aluminium.');
      const most = (await byText('The spotted redshank ladder is aluminium.'))?.tags as string[] | undefined;
      assert(most?.join() === 'project:example-private-2',
        `of several private projects, the one on the most lines (${JSON.stringify(most)})`);

      await run('public', [human('One.', inOpen), says('Two.', inOpen), human('Three.', inOpen), says('Four.', inOpen)],
        'The spotted redshank bench is oak.');
      const open = (await byText('The spotted redshank bench is oak.'))?.tags as string[] | undefined;
      assert(open?.join() === 'project:example-open', `and one that was never inside is as before (${JSON.stringify(open)})`);
    });

    // ── D.1: one reading of the declaration per injection ──
    await point('D.1', async () => {
      await goalFixture();
      await mk('The pintail feeder is filled on Mondays.', ['project:example-private']);
      await mk('The pintail blind has a new hinge.', ['project:example-open']);
      await as(() => createPattern({
        name: 'example-pon-once', description: 'An invented tripwire about the pintail feeder.',
        cues: ['pintail feeder cue'], reaction: 'Say so.', project: 'example-private',
      }));
      await as(() => storeEpisode({
        sessionId: 's-pontest', summary: 'Filled the pintail feeder.', keyDecisions: [], newFacts: [], memoryIds: [],
        sentiment: 'neutral', project: 'example-open', patternOutcomes: [{ name: 'example-pon-once', engaged: true }],
      }));
      // privateProjects() looks at this variable once each time it is asked.
      const env = process.env;
      let reads = 0;
      let bundle: Awaited<ReturnType<typeof gather>>;
      try {
        process.env = new Proxy(env, {
          get: (target, name) => {
            if (name === 'JARILO_PRIVATE_PROJECTS') reads++;
            return Reflect.get(target, name) as string | undefined;
          },
        });
        bundle = await as(() => buildContextBundle('the pintail', 20, 'example-open', { budgetBytes: 60_000 }));
      } finally {
        process.env = env;
      }
      assert(reads === 1 && bundle.patterns === '[]' && bundle.full.includes('new hinge'),
        `buildContextBundle reads the declaration once, for the context and the snapshot (${reads} reads)`);

      delete process.env.JARILO_PRIVATE_PROJECTS;
      writeFileSync(configFile, '{ not json');
      let failed = '';
      try {
        await gather();
      } catch (err) {
        failed = err instanceof Error ? err.message : String(err);
      } finally {
        rmSync(configFile, { force: true });
      }
      assert(failed.startsWith('cannot read the private projects'), `and fails when it cannot be read (${failed.slice(0, 60)})`);
    });

    // ── D.2 and D.3: updating a pattern ──
    const pattern = async (project: string, name: string) => {
      await tool(project, 'memory_pattern', {
        action: 'create', name, description: `An invented tripwire about the smew survey (${name}).`,
        cues: [`${name} cue`], reaction: 'Say so.',
      });
      const made = (await as(() => listPatterns())).find((p) => p.name === name);
      if (!made) throw new Error(`setup: no pattern ${name}`);
      return made.id;
    };
    const snapshotFor = async (project: string) =>
      (await as(() => buildContextBundle('the smew', 20, project, { consolidate: false, budgetBytes: 60_000 }))).patterns;

    await point('D.2', async () => {
      const updated = await pattern('example-private', 'example-pon-upd');
      const muted = await pattern('example-private', 'example-pon-mute');
      await release(updated, await tagsOf(updated));
      await release(muted, await tagsOf(muted));

      const said = await tool('example-private', 'memory_pattern', { action: 'update', patternId: updated, reaction: 'Say more.' });
      await tool('example-private', 'memory_pattern', { action: 'mute', patternId: muted });
      await tool('example-private', 'memory_pattern', { action: 'unmute', patternId: muted });
      const outside = await snapshotFor('example-open');
      const tags = await tagsOf(updated);
      assert(!said.isError && tags.join() === 'project:example-private,pattern:active' && !outside.includes('example-pon-upd'),
        `a released pattern updated in its own project is private again (${tags.join()})`);
      assert((await tagsOf(muted)).includes(scope.RELEASED_TAG) && outside.includes('example-pon-mute'),
        'one that was muted and unmuted is still released');
    });

    await point('D.3', async () => {
      const id = await pattern('example-open', 'example-pon-open');
      const before = JSON.stringify(await payloadOf(id));
      const update = await tool('example-private', 'memory_pattern', { action: 'update', patternId: id, reaction: 'Private words.' });
      const byName = await tool('example-private', 'memory_pattern', { action: 'update', name: 'example-pon-open', cues: ['private words'] });
      assert([update, byName].every((r) => r.isError && r.text === REFUSED) && JSON.stringify(await payloadOf(id)) === before,
        `a private project's session does not rewrite a pattern from outside it (${update.text.slice(0, 60)})`);
      const mute = await tool('example-private', 'memory_pattern', { action: 'mute', patternId: id });
      const muted = (await tagsOf(id)).includes('pattern:muted');
      const unmute = await tool('example-private', 'memory_pattern', { action: 'unmute', patternId: id });
      assert(!mute.isError && muted && !unmute.isError && (await tagsOf(id)).includes('pattern:active'),
        'it may still mute and unmute it');
    });

    // ── D.4: a single-user install, where every session is an admin ──
    await point('D.4', async () => {
      const made: string[] = [];
      const local = async (project: string, name: string, args: Record<string, unknown>) => {
        const dir = join(kit.fixtureDir, 'pon', project);
        mkdirSync(dir, { recursive: true });
        process.chdir(dir);
        try {
          return await kit.callTool(name, args);
        } finally {
          process.chdir(savedCwd);
        }
      };
      delete process.env.JARILO_REQUIRE_OWNER_CONTEXT;
      try {
        const fact = await storeMemory({
          content: 'The goosander nest box faces north.', tier: 'mid', tags: ['project:example-private'],
          sessionId: 's-pontest', importance: 0.7,
        });
        made.push(fact.id);
        await db.setPayload({ points: [fact.id], payload: { tags: ['project:example-private', scope.RELEASED_TAG] }, wait: true });
        const said = await local('example-private', 'memory_share', { id: fact.id });
        const copy = /team space as ([0-9a-f-]{36})/.exec(said.text)?.[1];
        if (!copy) throw new Error(`setup: not published (${said.text.slice(0, 60)})`);
        teamCopies.push(copy);
        const there = async () => (await runAsOwner(TEAM_OWNER, () => db.retrieve({ ids: [copy], with_payload: false }))).length === 1;

        const byCopy = await local('example-open', 'memory_unshare', { id: copy });
        const bySource = await local('example-open', 'memory_unshare', { id: fact.id });
        assert(callerIsAdmin() && [byCopy, bySource].every((r) => r.isError && r.text === REFUSED) && await there(),
          `on a single-user install another project's session cannot withdraw it either (${byCopy.text.slice(0, 60)})`);
        const own = await local('example-private', 'memory_unshare', { id: copy });
        assert(!own.isError && !(await there()), "and the record's own project's session can");
      } finally {
        if (made.length) await db.delete({ points: made, wait: true });
        process.env.JARILO_REQUIRE_OWNER_CONTEXT = '1';
      }
    });

    // ── D.5: one way to load for showing ──
    await point('D.5', async () => {
      assert(!('asSeenBy' in scope) && 'shownTo' in scope, 'src/scope.ts does not export asSeenBy');
    });
  } finally {
    process.chdir(savedCwd);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (savedConfig === undefined) rmSync(configFile, { force: true });
    else writeFileSync(configFile, savedConfig);
    await wipe();
    if (teamCopies.length) await runAsOwner(TEAM_OWNER, () => db.delete({ points: teamCopies, wait: true }));
  }
}
