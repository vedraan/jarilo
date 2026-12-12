// Private projects: how a record is SHOWN outside its project, which goals a
// session is given a handle on, and the doors a project name comes in by.
// The rules for parts are at the top of version.test.ts.
//
// Everything here runs in strict mode under owners of its own, so that no other
// part's records crowd the capped lists. A tool call is made "as a session of
// project X" by running it from a directory named X.

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TestKit } from '../pipeline.test.js';

const OWNER = 'pvs-ann';
/** A second owner whose store holds nothing of any private project. */
const PLAIN = 'pvs-bea';
/** A third, who publishes a public record to the team space. */
const PUBLISHER = 'pvs-cal';
const TEAM_TEXT = 'The avocet ferry runs at weekends only.';
const REFUSED = 'No memory with that id in this project.';
const TASK = 'anything known about the avocet';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const SCOPE_CLI = new URL('../../../dist/ops/scope.js', import.meta.url).pathname;

// Released records of example-private, by a fragment of their text.
const TIDE = 'tide table is pinned';
const TIN = 'kept in a tin box';
const PENCIL = 'written in pencil';
const R_GOAL = 'Relabel every avocet specimen drawer';
const R_EPISODE = 'sorting the avocet ringing sheets';
// Unreleased ones: in no text outside their project.
const SECRETS = ['cash box combination', 'avocet tenancy dispute', 'avocet lease papers'];
// Public goals and episode.
const O_GOAL = 'Repaint the avocet viewing screen';
const LOOSE_GOAL = 'Renew the avocet society membership';
const O_EPISODE = 'Walked the avocet boardwalk';

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[private-shown] Private projects: anonymous when released, no handle on what cannot be changed, one spelling');

  const { assert } = kit;
  const { runAsOwner, TEAM_OWNER } = await import('../../owner.js');
  const { db } = await import('../../memory/db.js');
  const { storeMemory, storeEpisode, ensureCollection, searchByEmbedding, searchByTimeRange } = await import('../../memory/store.js');
  const { multiHopRetrieve } = await import('../../memory/retrieval.js');
  const { buildContextBundle } = await import('../../memory/inject.js');
  const { listPatterns } = await import('../../memory/patterns.js');
  const { shareMemory } = await import('../../memory/team.js');
  const { embed } = await import('../../memory/embeddings.js');
  const { storeLink } = await import('../../cache/redis.js');
  const { processSession } = await import('../../pipeline/extract.js');
  const { sanitizeProject } = await import('../../mcp/gateway-ingest.js');
  const { resolveProject } = await import('../../mcp/server-core.js');
  const scope = await import('../../scope.js');

  const saved = {
    JARILO_PRIVATE_PROJECTS: process.env.JARILO_PRIVATE_PROJECTS,
    JARILO_REQUIRE_OWNER_CONTEXT: process.env.JARILO_REQUIRE_OWNER_CONTEXT,
    JARILO_GOALS_ALL: process.env.JARILO_GOALS_ALL,
  };
  const savedCwd = process.cwd();
  const teamCopies: string[] = [];

  const as = <T>(fn: () => Promise<T>): Promise<T> => runAsOwner(OWNER, fn);
  const tool = async (project: string, name: string, args: Record<string, unknown>) => {
    const dir = join(kit.fixtureDir, 'pvs', project);
    mkdirSync(dir, { recursive: true });
    process.chdir(dir);
    try {
      return await as(() => kit.callTool(name, args));
    } finally {
      process.chdir(savedCwd);
    }
  };
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const mk = (content: string, tags: string[], extra: Record<string, unknown> = {}, owner = OWNER) => runAsOwner(owner, () => storeMemory({
    content, tier: 'mid', tags, sessionId: 's-pvstest', importance: 0.7, ...extra,
  } as Parameters<typeof storeMemory>[0]));
  const release = (id: string, tags: string[]) =>
    as(() => db.setPayload({ points: [id], payload: { tags: [...tags, scope.RELEASED_TAG] }, wait: true }));
  const records = async (owner = OWNER) => (await runAsOwner(owner, () => db.scrollAll({ with_payload: true, limit: 200 })))
    .map((point) => ({ id: String(point.id), payload: point.payload as Record<string, unknown> }));
  const tagsOf = async (id: string) => ((await records()).find((r) => r.id === id)?.payload.tags as string[] | undefined) ?? [];
  const tagsOfText = async (text: string) => (await records()).find((r) => r.payload.content === text)?.payload.tags as string[] | undefined;
  const projectTags = (tags: string[] | undefined) => (tags ?? []).filter((t) => t.toLowerCase().startsWith('project:')).join();
  const idOf = (text: string) => /^(?:Memory saved:|Goal active:) ([0-9a-f-]{36})/.exec(text)?.[1] ?? '';
  const section = (text: string, header: string) => {
    const from = text.indexOf(`## ${header}`);
    if (from === -1) return '';
    const to = text.indexOf('\n## ', from + 1);
    return text.slice(from, to === -1 ? undefined : to);
  };
  const lineWith = (text: string, fragment: string) => text.split('\n').find((l) => l.includes(fragment)) ?? '';

  const human = (content: string) => ({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content } });
  const says = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  /** Run the pipeline for a session of `project`, with a stand-in model; returns the prompt it was given. */
  const session = async (project: string, facts: Array<{ content: string; tags: string[] }> = []): Promise<string> => {
    const prompts: string[] = [];
    const name = `pvs-${project}-${Date.now()}`;
    await as(() => processSession({
      sessionId: name,
      transcriptPath: kit.writeFixture(`${name}.jsonl`, [human('How is the hide log?'), says('Up to date.'), human('And the roof?'), says('Sound.')]),
      cwd: `/tmp/pvs/${project}`, project, enqueuedAt: new Date().toISOString(),
    }, {
      runExtraction: async (prompt: string) => {
        prompts.push(prompt);
        return { facts: facts.map((f) => ({ ...f, tier: 'mid' as const, importance: 0.6 })), episode: null };
      },
      runArbitration: async () => [],
    }));
    return prompts[0] ?? '';
  };

  /** Every text a session of `project` can be handed, each under its name. */
  const sweep = async (project: string): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    const call = async (label: string, name: string, args: Record<string, unknown>) => {
      const result = await tool(project, name, args);
      if (result.isError) throw new Error(`setup: ${label} failed: ${result.text.slice(0, 80)}`);
      out[label] = result.text;
    };
    // Reflect first: it reports what nothing has touched for a week, and showing a record touches it.
    await call('reflect', 'memory_reflect', { scope: 'full' });
    const bundle = await as(() => buildContextBundle(TASK, 20, project, { consolidate: false, budgetBytes: 60_000 }));
    out['injection full'] = bundle.full;
    out['injection compact'] = bundle.compact;
    out['injection patterns'] = bundle.patterns;
    await call('load', 'memory_load', { currentTask: TASK });
    await call('load bundle', 'memory_load', { currentTask: TASK, format: 'bundle' });
    await call('load by name', 'memory_load', { currentTask: TASK, project: 'example-private' });
    await call('load bundle by name', 'memory_load', { currentTask: TASK, project: 'example-private', format: 'bundle' });
    await call('search', 'memory_search', { query: TASK, topK: 50 });
    await call('search links', 'memory_search', { query: TASK, topK: 50, followLinks: true });
    await call('search two hops', 'memory_search', { query: TASK, topK: 50, followLinks: true, maxHops: 2 });
    await call('timeline', 'memory_timeline', { startDate: '2000-01-01' });
    await call('timeline query', 'memory_timeline', { startDate: '2000-01-01', query: TASK });
    await call('episodes', 'memory_episodes', { query: TASK, topK: 20 });
    await call('intuition', 'memory_intuition', {});
    await call('intuition query', 'memory_intuition', { query: TASK });
    out['extraction prompt'] = await session(project);
    return out;
  };

  try {
    await ensureCollection();
    process.env.JARILO_REQUIRE_OWNER_CONTEXT = '1';
    delete process.env.JARILO_GOALS_ALL;
    mkdirSync(join(process.env.JARILO_HOME!, 'state'), { recursive: true });

    // ── Rule C: the innermost directory decides ──
    const nested = '/x/example-private/y/example-private-2/z';
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private,example-private-2';
    const inOrder = scope.privateProjectAt(nested);
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private-2,example-private';
    const reversed = scope.privateProjectAt(nested);
    assert(inOrder === 'example-private-2' && reversed === 'example-private-2',
      `a directory inside two private projects belongs to the deeper one, whichever is declared first (${inOrder} / ${reversed})`);
    assert(scope.privateProjectAt('/x/example-private/y') === 'example-private'
      && scope.privateProjectAt('/x/y/Example-Private-2') === 'example-private-2' && scope.privateProjectAt('/x/y') === undefined,
      'and inside one, or none, it is as before');

    // ── Rule A, the one function ──
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private,example-private-2';
    const both = { tags: ['project:example-private', 'project:example-private-2', 'topic', scope.RELEASED_TAG] };
    const open = { tags: ['project:example-open', 'topic'] };
    const seen = <T extends { tags?: string[]; project?: string }>(session: string, record: T): T | undefined =>
      scope.shownTo(session, [record])[0];
    assert(seen('example-open', both)?.tags.join() === 'project:private,topic'
      && seen('example-private', both)?.tags.join() === 'project:example-private,project:private,topic'
      && seen('example-open', { project: 'example-private', tags: [scope.RELEASED_TAG] })?.project === 'private'
      && seen('example-open', open) === open && seen('example-private', { project: 'example-private' })?.project === 'example-private',
      "outside its project a private record is anonymous; its own session's records, and every other record, are left as they are");
    process.env.JARILO_PRIVATE_PROJECTS = '';
    assert(seen('example-open', both) === both && scope.declaredProjectName('Example-Private') === 'Example-Private',
      'with nothing declared private the function does nothing, and no name is rewritten');

    // ── the store ──
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';
    const stale = { importance: 0.11, extraPayload: { createdAt: daysAgo(30), lastAccessed: daysAgo(30) } };
    const tide = await mk('The avocet tide table is pinned beside the hide door.', ['project:example-private'], stale);
    const tin = await mk('The avocet spare lens is kept in a tin box.', ['project:example-private'], stale);
    const pencil = await mk('The avocet warden likes notes written in pencil.', ['project:example-private'], { tier: 'long', importance: 0.52 });
    const rGoal = await mk(`${R_GOAL}.`, ['goal:active', 'project:example-private'], { ...stale, progressAt: daysAgo(40) });
    for (const r of [tide, tin, pencil]) await release(r.id, ['project:example-private']);
    await release(rGoal.id, ['goal:active', 'project:example-private']);
    const secretFact = await mk('The avocet cash box combination is written inside the ledger.', ['project:example-private'], { tier: 'long', importance: 0.95 });
    const secretGoal = await mk('Settle the avocet tenancy dispute before winter.', ['goal:active', 'project:example-private'], { progressAt: daysAgo(30) });
    const openFact = await mk('The avocet car park closes at dusk.', ['project:example-open']);
    const openGoal = await mk(`${O_GOAL} this season.`, ['goal:active', 'project:example-open'], { progressAt: daysAgo(40) });
    const looseGoal = await mk(`${LOOSE_GOAL}.`, ['goal:active'], { progressAt: daysAgo(40) });
    const episode = (summary: string, project: string) => as(() => storeEpisode({
      sessionId: 's-pvstest', summary, keyDecisions: [], newFacts: [], memoryIds: [], sentiment: 'neutral', project,
    }));
    const rEpisode = await episode('Spent an evening sorting the avocet ringing sheets.', 'example-private');
    const secretEpisode = await episode('Argued alone over the avocet lease papers.', 'example-private');
    await episode(`${O_EPISODE} and listed the repairs.`, 'example-open');
    // The operator's command cannot release an episode (it carries no project tag): by hand.
    await as(() => db.setPayload({ points: [rEpisode.id], payload: { tags: [scope.RELEASED_TAG] }, wait: true }));
    for (const id of [rEpisode.id, secretEpisode.id, secretFact.id]) {
      await storeLink({ sourceId: openFact.id, targetId: id, linkType: 'related_to' });
    }

    const ferry = await mk(TEAM_TEXT, ['project:example-open'], { temporalRef: '2024-05-17' }, PUBLISHER);
    const published = await runAsOwner(PUBLISHER, () => shareMemory(ferry.id));
    if (published.status !== 'published') throw new Error(`setup: not published (${published.status})`);
    teamCopies.push(published.id);

    const before = await records();

    // ── the load points hand over anonymous records ──
    const vector = await embed(TASK, 'query');
    const found = await as(() => searchByEmbedding(vector, 50, 0, { visibleTo: 'example-open' }));
    // A released episode is found by the search itself or through a link to it.
    const retrieved = await as(() => multiHopRetrieve(TASK, {}, { visibleTo: 'example-open' }));
    const linked = [...retrieved.direct, ...retrieved.linked];
    const timed = await as(() => searchByTimeRange('2000-01-01', undefined, undefined, { visibleTo: 'example-open' }));
    const linkedEpisode = linked.find((r) => r.memory.id === rEpisode.id)?.memory;
    const timedEpisode = timed.find((r) => r.memory.id === rEpisode.id)?.memory;
    assert(found.find((r) => r.memory.id === tide.id)?.memory.tags.join() === 'project:private'
      && linkedEpisode?.project === 'private' && linkedEpisode.tags.length === 0 && timedEpisode?.project === 'private'
      && !linked.some((r) => r.memory.id === secretFact.id || r.memory.id === secretEpisode.id),
      'search, link-following and the time range hand over a released record without its project, and no unreleased one');

    // ── the sweep, from another project ──
    const outside = await sweep('example-open');
    const forbidden = ['example-private', 'scope:everywhere', ...SECRETS];
    const leaks = Object.entries(outside).flatMap(([label, text]) => forbidden.filter((f) => text.includes(f)).map((f) => `${label}: ${f}`));
    assert(leaks.length === 0 && Object.keys(outside).length === 17,
      `none of ${Object.keys(outside).length} texts a session elsewhere is handed names the private project, its release mark or an unreleased record (${leaks.join('; ')})`);
    const expect: Record<string, string[]> = {
      reflect: [TIDE, '**project:private**'],
      'injection full': [TIDE, TIN, PENCIL, R_GOAL, R_EPISODE],
      // Not the released episode: it is one of the recent sessions, and the compact view prints only the latest.
      'injection compact': [TIDE, TIN, PENCIL, R_GOAL],
      load: [TIDE, TIN, PENCIL, R_GOAL, R_EPISODE],
      'load bundle': [TIDE, TIN, PENCIL, R_GOAL],
      'load by name': [TIDE, TIN, PENCIL, R_GOAL],
      'load bundle by name': [TIDE, TIN, PENCIL, R_GOAL],
      search: [TIDE, TIN, PENCIL, R_GOAL, 'project:private'],
      'search links': [TIDE, TIN, PENCIL, R_GOAL, R_EPISODE, 'project:private'],
      'search two hops': [TIDE, TIN, PENCIL, R_GOAL, R_EPISODE],
      timeline: [TIDE, TIN, PENCIL, R_GOAL, R_EPISODE, 'project:private'],
      'timeline query': [TIDE, TIN, PENCIL, R_GOAL, R_EPISODE],
      // A released episode is shown by the episode queries as by every other door.
      episodes: [O_EPISODE, R_EPISODE],
      'extraction prompt': [O_GOAL, LOOSE_GOAL],
    };
    const missing = Object.entries(expect).flatMap(([label, wanted]) => wanted.filter((w) => !outside[label]?.includes(w)).map((w) => `${label}: ${w}`));
    assert(missing.length === 0, `and each shows what it would show of the released records, under no name (${missing.join('; ')})`);
    assert(!outside['extraction prompt'].includes(R_GOAL), 'the extraction prompt of another project is not offered a released goal');
    assert(['timeline', 'timeline query'].every((label) => lineWith(outside[label]!, TEAM_TEXT).includes(`[2024-05-17] (team: ${PUBLISHER}) `)
      && forbidden.every((f) => !outside[label]!.includes(f))),
      `the timeline there shows another owner's team record with its mark, and still nothing forbidden (${lineWith(outside.timeline!, TEAM_TEXT)})`);

    // ── Rule B, from another project ──
    for (const label of ['injection full', 'injection compact'] as const) {
      const stalled = section(outside[label], 'Other Projects — Stalled Goals');
      const released = lineWith(stalled, R_GOAL);
      const prompts = section(outside[label], 'Session Prompts');
      assert(released.includes('[private]') && released.includes('(read-only here)') && !UUID.test(released)
        && !prompts.includes(R_GOAL) && prompts.includes(O_GOAL)
        && lineWith(section(outside[label], 'Active Goals'), O_GOAL).includes(`id: ${openGoal.id}`)
        && stalled.includes('(id: not shown here)'),
        `${label}: a released goal is listed read-only and nobody is asked about it; the session's own goal has its id and its prompt (${released.slice(0, 90)})`);
    }
    // With no project of its own a session is shown every goal as active: the same rule on that list.
    const nowhere = await as(() => buildContextBundle(TASK, 20, undefined, { consolidate: false, budgetBytes: 60_000 }));
    for (const [label, text] of Object.entries({ full: nowhere.full, compact: nowhere.compact })) {
      const line = lineWith(section(text, 'Active Goals'), R_GOAL);
      assert(line.includes('(read-only here)') && !UUID.test(line) && !line.includes('**[') && !section(text, 'Session Prompts').includes(R_GOAL),
        `${label}: among Active Goals too it has no id, no staleness marker and no prompt (${line.slice(0, 90)})`);
    }

    // ── the sweep, from the private project itself ──
    const inside = await sweep('example-private');
    const own: Record<string, string[]> = {
      'injection full': [TIDE, TIN, PENCIL, R_GOAL, R_EPISODE, ...SECRETS],
      'injection compact': [TIDE, PENCIL, R_GOAL, ...SECRETS.slice(0, 2)],
      load: [TIDE, PENCIL, R_GOAL, ...SECRETS],
      search: [TIDE, TIN, PENCIL, R_GOAL, ...SECRETS, 'project:example-private', 'scope:everywhere'],
      timeline: [TIDE, R_EPISODE, ...SECRETS, 'project:example-private', 'scope:everywhere'],
      episodes: [R_EPISODE, SECRETS[2]!, O_EPISODE],
      'extraction prompt': [R_GOAL, SECRETS[1]!],
    };
    const lost = Object.entries(own).flatMap(([label, wanted]) => wanted.filter((w) => !inside[label]?.includes(w)).map((w) => `${label}: ${w}`));
    const renamed = Object.entries(inside).filter(([, text]) => text.includes('project:private')).map(([label]) => label);
    assert(lost.length === 0 && renamed.length === 0,
      `the project's own sessions are shown its records under its own name (${lost.join('; ')}${renamed.join(', ')})`);
    for (const label of ['injection full', 'injection compact'] as const) {
      const active = section(inside[label], 'Active Goals');
      const stalled = section(inside[label], 'Other Projects — Stalled Goals');
      const prompts = section(inside[label], 'Session Prompts');
      const loose = lineWith(active, LOOSE_GOAL);
      const other = lineWith(stalled, O_GOAL);
      assert(loose.includes('(read-only here)') && !UUID.test(loose) && !loose.includes('**[')
        && other.includes('(read-only here)') && !UUID.test(other)
        && !prompts.includes(LOOSE_GOAL) && !prompts.includes(O_GOAL) && prompts.includes(SECRETS[1]!)
        && lineWith(active, R_GOAL).includes(`id: ${rGoal.id}`) && lineWith(active, SECRETS[1]!).includes(`id: ${secretGoal.id}`),
        `${label}: in a private project's session the goals from outside it are read-only, and its own have their ids (${loose.slice(0, 70)})`);
    }
    assert(!inside['extraction prompt'].includes(O_GOAL) && !inside['extraction prompt'].includes(LOOSE_GOAL),
      "and its extraction is offered none of the goals from outside it");

    // ── nothing shown was written back ──
    // Excluded: lastAccessed, which showing a record moves on purpose.
    const comparable = (list: Array<{ id: string; payload: Record<string, unknown> }>) => JSON.stringify(list
      .map((r) => [r.id, Object.keys(r.payload).filter((k) => k !== 'lastAccessed').sort().map((k) => [k, r.payload[k]])])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
    assert(comparable(await records()) === comparable(before),
      `after both sweeps every one of the ${before.length} records is stored as it was: tags, project and all but lastAccessed`);

    // ── nothing declared private ──
    process.env.JARILO_PRIVATE_PROJECTS = '';
    const undeclared = await as(() => buildContextBundle(TASK, 20, 'example-open', { consolidate: false, budgetBytes: 60_000 }));
    assert([undeclared.full, undeclared.compact].every((text) => !text.includes('read-only here') && !text.includes('[private]')
      && lineWith(section(text, 'Other Projects — Stalled Goals'), R_GOAL).includes('[example-private]')
      && lineWith(section(text, 'Other Projects — Stalled Goals'), R_GOAL).includes(`id: ${rGoal.id}`)),
      'with nothing declared private, every goal has its id and every project its name');
    const plainMk = (content: string, tags: string[], extra: Record<string, unknown> = {}) => mk(content, tags, extra, PLAIN);
    await plainMk('The bittern hide opens at seven.', ['project:example-open'], { tier: 'long', importance: 0.9 });
    await plainMk('The bittern logbook lives by the stove.', []);
    await plainMk('Clear the bittern path before spring.', ['goal:active', 'project:example-open'], { progressAt: daysAgo(40) });
    await plainMk('Count the bittern booms each April.', ['goal:active'], { progressAt: daysAgo(10) });
    await plainMk('Order new bittern hide benches.', ['goal:active', 'project:example-other'], { progressAt: daysAgo(20) });
    const plain = () => runAsOwner(PLAIN, () =>
      buildContextBundle('the bittern', 20, 'example-open', { consolidate: false, budgetBytes: 60_000 }));
    const without = await plain();
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';
    const withOne = await plain();
    assert(without.full === withOne.full && without.compact === withOne.compact && without.full.includes('Order new bittern hide benches'),
      'and a store with nothing of a private project renders byte for byte the same with a declaration as without');

    // ── memory_pattern create ──
    const pattern = (project: string, name: string, named: string) => tool(project, 'memory_pattern', {
      action: 'create', name, description: 'An invented tripwire about the avocet.', cues: [`${name} cue`], reaction: 'Say so.', project: named,
    });
    await pattern('example-open', 'example-pvs-open', 'example-private');
    await pattern('example-private', 'example-pvs-own', 'Example-Private');
    const patterns = await as(() => listPatterns());
    const tagged = (name: string) => projectTags(patterns.find((p) => p.name === name)?.tags);
    assert(tagged('example-pvs-open') === 'project:example-open' && tagged('example-pvs-own') === 'project:example-private',
      `a pattern cannot be tagged with a private project from another session, and takes the session's own (${tagged('example-pvs-open')} / ${tagged('example-pvs-own')})`);

    // ── memory_share ──
    const fromOpen = await tool('example-open', 'memory_share', { id: tin.id });
    const unknown = await tool('example-open', 'memory_share', { id: '00000000-0000-4000-8000-00000000d0d0' });
    const unreleased = await tool('example-open', 'memory_share', { id: secretFact.id });
    const outward = await tool('example-private', 'memory_share', { id: openFact.id });
    assert([fromOpen, unknown, unreleased, outward].every((r) => r.isError && r.text === REFUSED),
      `memory_share of a record outside the session's domain is refused with the words for an unknown id (${fromOpen.text.slice(0, 50)})`);
    const fromOwn = await tool('example-private', 'memory_share', { id: tin.id });
    const teamId = /team space as ([0-9a-f-]{36})/.exec(fromOwn.text)?.[1];
    if (teamId) teamCopies.push(teamId);
    assert(!fromOwn.isError && !!teamId, `and a released record is published from its own project's session (${fromOwn.text.slice(0, 50)})`);

    // ── upper and lower case ──
    const savedOwn = await tool('example-private', 'memory_save', {
      content: 'The avocet nest camera is charged overnight.', tier: 'mid', tags: ['project:EXAMPLE-PRIVATE'], project: 'Example-Private',
    });
    const savedOpen = await tool('example-open', 'memory_save', {
      content: 'The avocet feeder is refilled on alternate days.', tier: 'mid', tags: ['project:EXAMPLE-PRIVATE'], project: 'Example-Private',
    });
    const ownTags = projectTags(await tagsOf(idOf(savedOwn.text)));
    const openTags = projectTags(await tagsOf(idOf(savedOpen.text)));
    assert(ownTags === 'project:example-private' && openTags === 'project:example-open',
      `memory_save stores the declared spelling in the project's own session, and neither spelling elsewhere (${ownTags} / ${openTags})`);
    const goalOwn = await tool('example-private', 'memory_goal', { description: 'Survey the avocet islands by boat.', status: 'active', project: 'Example-Private' });
    const goalOpen = await tool('example-open', 'memory_goal', { description: 'Paint new avocet depth markers.', status: 'active', project: 'Example-Private' });
    await tool('example-open', 'memory_consolidate', {
      sessionId: 'pvs-batch', memories: [{ content: 'The avocet sluice gate sticks in frost.', tier: 'mid', tags: ['project:Example-Private'] }],
    });
    const batch = await tagsOfText('The avocet sluice gate sticks in frost.');
    const goalTags = [projectTags(await tagsOf(idOf(goalOwn.text))), projectTags(await tagsOf(idOf(goalOpen.text)))];
    // memory_consolidate drops a private project named from elsewhere and files under the session's own, as memory_save does.
    assert(goalTags.join(' / ') === 'project:example-private / project:example-open' && !!batch && projectTags(batch) === 'project:example-open',
      `so do memory_goal's project argument and memory_consolidate's tags (${goalTags.join(' / ')} / ${JSON.stringify(batch)})`);
    await session('example-open', [{ content: 'The avocet ramp was resurfaced with gravel.', tags: ['project:EXAMPLE-PRIVATE'] }]);
    await session('example-private', [{ content: 'The avocet strongroom key hangs behind the clock.', tags: ['project:EXAMPLE-PRIVATE'] }]);
    const extracted = [
      projectTags(await tagsOfText('The avocet ramp was resurfaced with gravel.')),
      projectTags(await tagsOfText('The avocet strongroom key hangs behind the clock.')),
    ];
    assert(extracted.join(' / ') === 'project:example-open / project:example-private',
      `and so do the tags of extracted facts (${extracted.join(' / ')})`);
    assert(sanitizeProject('Example-Private') === 'example-private' && sanitizeProject('Example-Open') === 'Example-Open'
      && resolveProject('EXAMPLE-PRIVATE', undefined) === 'example-private',
      "the gateway's project header and a project argument resolve to the declared spelling; other names are left alone");

    // ── what was stored under another spelling before ──
    const list = () => spawnSync('node', [SCOPE_CLI, 'list', 'example-private', '--owner', OWNER], {
      encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...kit.childEnv(), JARILO_PRIVATE_PROJECTS: 'example-private' },
    });
    const clean = list();
    await mk('The avocet weather station reports hourly.', ['project:Example-Private']);
    const strayed = list();
    assert(clean.status === 0 && !clean.stdout.includes('letter case') && strayed.status === 0
      && strayed.stdout.includes('1 record(s) carry a tag that differs from project:example-private only in letter case: they are NOT private until retagged.')
      && !strayed.stdout.includes('Example-Private'),
      `npm run scope -- list counts the records tagged in another case, and prints neither their tags nor their text (exit ${strayed.status})`);

    // ── a goal released under two private projects ──
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private,example-private-2';
    const shared = await mk('Mend the avocet fence with both wardens.', ['goal:active', 'project:example-private-2', 'project:example-private']);
    await release(shared.id, ['goal:active', 'project:example-private-2', 'project:example-private']);
    const prompt = await session('example-private');
    assert(lineWith(prompt, 'Mend the avocet fence').includes('(project: private)') && !prompt.includes('example-private-2'),
      "an extraction prompt does not label a goal with another private project's name");
  } finally {
    process.chdir(savedCwd);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const owner of [OWNER, PLAIN, PUBLISHER]) {
      const left = (await records(owner)).map((r) => r.id);
      if (left.length) await runAsOwner(owner, () => db.delete({ points: left, wait: true }));
    }
    if (teamCopies.length) await runAsOwner(TEAM_OWNER, () => db.delete({ points: teamCopies, wait: true }));
  }
}
