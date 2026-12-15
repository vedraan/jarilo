// Purge and the team space: which copies a purge withdraws, a copy whose source
// is gone, removing an owner whole, and the rotation of shown.log.
// The rules for parts are at the top of version.test.ts.

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { QdrantClient } from '@qdrant/js-client-rest';
import { getIncomingLinks, getOutgoingLinks, getRedis, storeLink } from '../../cache/redis.js';
import { addUser } from '../../identity.js';
import { withSocketRetry } from '../../memory/db.js';
import { qdrantClientOptions } from '../../store-credentials.js';
import { embed } from '../../memory/embeddings.js';
import { buildContextBundle } from '../../memory/inject.js';
import { storeEpisode, storeMemory } from '../../memory/store.js';
import { recordShown, shareMemory, shownTo } from '../../memory/team.js';
import { purgeOwner, purgeSession } from '../../ops/purge.js';
import { configuredOwner, runAsOwner, TEAM_OWNER } from '../../owner.js';
import type { TestKit } from '../pipeline.test.js';

const PURGE = new URL('../../../dist/ops/purge.js', import.meta.url).pathname;
const TEAM = new URL('../../../dist/ops/team.js', import.meta.url).pathname;

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[purge-team] Purge and the team space: withdrawn copies are named and found, an owner is removed whole, shown.log is bounded');

  const assert: TestKit['assert'] = kit.assert;
  const qdrant = withSocketRetry(new QdrantClient(qdrantClientOptions(process.env.QDRANT_URL ?? 'http://localhost:6333')));
  const redis = getRedis();
  const as = <T>(owner: string, fn: () => Promise<T>): Promise<T> => runAsOwner(owner, fn);
  const run = (script: string, args: string[], env: Record<string, string> = {}) =>
    spawnSync('node', [script, ...args], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...kit.childEnv(), ...env } });
  const payloadOf = async (id: string) =>
    ((await qdrant.retrieve(kit.TEST_COLLECTION, { ids: [id], with_payload: true }))[0]?.payload as Record<string, unknown> | undefined);
  const countWhere = async (key: string, value: string) =>
    (await qdrant.count(kit.TEST_COLLECTION, { filter: { must: [{ key, match: { value } }] }, exact: true })).count;

  const stamp = Date.now();
  const ann = `pt74-ann-${stamp}`;
  const bob = `pt74-bob-${stamp}`;
  const owners: string[] = [ann, bob];
  const loose: string[] = [];

  const store = async (owner: string, content: string, extra: Record<string, unknown> = {}) =>
    as(owner, () => storeMemory({
      content, tier: 'mid', tags: ['project:pt74'], sessionId: `pt74-none-${stamp}`, importance: 0.7, ...extra,
    } as Parameters<typeof storeMemory>[0]));
  const publish = async (owner: string, id: string): Promise<string> => {
    const published = await as(owner, () => shareMemory(id));
    if (published.status !== 'published') throw new Error(`setup: not published (${published.status})`);
    loose.push(published.id);
    return published.id;
  };
  const drop = (id: string) => qdrant.delete(kit.TEST_COLLECTION, { wait: true, points: [id] });

  const savedHome = process.env.JARILO_HOME;
  const home = mkdtempSync(join(kit.fixtureDir, 'purge-team-'));

  try {
    if (process.env.QDRANT_COLLECTION !== kit.TEST_COLLECTION) throw new Error('setup: the commands would not use the test collection');

    // ── purge names the copies it withdraws ──
    const byCall = `pt74-call-${stamp}`;
    const source = await store(ann, 'The gannet exporter writes parquet files every hour.', { sessionId: byCall });
    const copy = await publish(ann, source.id);
    assert((await payloadOf(copy))?.publishedSession === byCall && (await payloadOf(copy))?.sessionId === 'published',
      "a copy records the session its source came from, beside the unchanged sessionId 'published'");
    const result = await as(ann, () => purgeSession(byCall));
    assert(result.withdrawn === 1 && result.withdrawnIds.join() === copy && result.withdrawnBySession === 0 && !(await payloadOf(copy)),
      `purging a session names the copy it withdrew, and counts it once (ids ${result.withdrawnIds.length}, by session ${result.withdrawnBySession})`);

    const byCommand = `pt74-command-${stamp}`;
    const listedSource = await store(ann, 'Invoices for the lighthouse tenant are rounded to two decimals.', { sessionId: byCommand });
    const listedCopy = await publish(ann, listedSource.id);
    const dry = run(PURGE, ['--owner', ann, '--session', byCommand]);
    assert(dry.status === 0 && dry.stdout.includes('left 1 record(s), 0 of them from outside content')
      && dry.stdout.includes(`  ${listedCopy}\n`) && dry.stdout.includes('would be withdrawn')
      && !!(await payloadOf(listedCopy)) && !!(await payloadOf(listedSource.id)),
      `the listing without --delete names the copy that would be withdrawn, and withdraws nothing (exit ${dry.status})`);
    const deleted = run(PURGE, ['--owner', ann, '--session', byCommand, '--delete']);
    assert(deleted.status === 0 && deleted.stdout.includes(`Deleted 1 record(s) of session ${byCommand}; `)
      && deleted.stdout.includes("1 of them had been published: the team's copy was withdrawn too.")
      && deleted.stdout.includes(`  ${listedCopy}\n`) && !(await payloadOf(listedCopy)),
      `and with --delete the command prints the id under the lines it already printed (exit ${deleted.status})`);

    // ── a copy whose source is gone ──
    const gone = `pt74-gone-${stamp}`;
    const pruned = await store(ann, 'The puffin scheduler pauses itself during database failovers.', { sessionId: gone });
    const orphan = await publish(ann, pruned.id);
    await drop(pruned.id);
    const unmarked = await store(TEAM_OWNER, 'Marketing screenshots are kept in the shared drive under brand assets.',
      { sessionId: 'published', extraPayload: { publishedBy: ann, publishedFrom: randomUUID() } });
    loose.push(unmarked.id);

    const byBob = await as(bob, () => purgeSession(gone));
    assert(byBob.withdrawn === 0 && !!(await payloadOf(orphan)),
      "another person purging a session of the same id does not withdraw it: the field alone reaches nothing that is not the caller's");
    const lookOnly = run(PURGE, ['--owner', ann, '--session', gone]);
    assert(lookOnly.status === 0 && lookOnly.stdout.includes(`Session ${gone} left nothing in memory.`)
      && lookOnly.stdout.includes(`  ${orphan}\n`) && !!(await payloadOf(orphan)),
      'the listing finds the copy even though the session has no record left, and leaves it');
    const found = run(PURGE, ['--owner', ann, '--session', gone, '--delete']);
    assert(found.status === 0 && found.stdout.includes('Deleted 0 record(s)') && !found.stdout.includes('of them had been published')
      && found.stdout.includes('1 more team copy(ies) published from that session') && found.stdout.includes(`  ${orphan}\n`)
      && !(await payloadOf(orphan)),
      `its publisher's purge of that session withdraws it (exit ${found.status})`);
    assert(!!(await payloadOf(unmarked.id)), 'a copy without the field is left alone');

    const narrow = `pt74-narrow-${stamp}`;
    const ownWords = await store(ann, 'The cormorant API accepts at most forty uploads per batch.', { sessionId: narrow, origin: 'session' });
    const fromOutside = await store(ann, 'A supplier web page claims their pallets weigh nineteen kilograms.',
      { sessionId: narrow, origin: 'external' });
    const ownCopy = await publish(ann, ownWords.id);
    const outsideCopy = await publish(ann, fromOutside.id);
    await drop(ownWords.id);
    await drop(fromOutside.id);
    const onlyExternal = await as(ann, () => purgeSession(narrow, { externalOnly: true }));
    assert(onlyExternal.withdrawnIds.join() === outsideCopy && !!(await payloadOf(ownCopy)) && !(await payloadOf(outsideCopy)),
      'with external-only, a copy found by its session is withdrawn only if it is external itself');

    // ── the field is never shown ──
    const hiddenSession = `pt74-neverrendered-${stamp}`;
    const sentence = 'The albatross dashboard refreshes its tide tables every quarter hour.';
    const shownSource = await store(ann, sentence, { sessionId: hiddenSession });
    const shownCopy = await publish(ann, shownSource.id);
    const bundle = await as(bob, () => buildContextBundle('how often does the albatross dashboard refresh', 20, 'pt74', { consolidate: false }));
    const searched = await as(bob, () => kit.callTool('memory_search', { query: 'how often does the albatross dashboard refresh' }));
    const listed = run(TEAM, []);
    const renderings = [bundle.compact, bundle.full, searched.text, listed.stdout];
    assert((await payloadOf(shownCopy))?.publishedSession === hiddenSession
      && [bundle.full, searched.text, listed.stdout].every((text) => text.includes('albatross dashboard'))
      && renderings.every((text) => !text.includes(hiddenSession) && !text.includes('publishedSession')),
      "publishedSession is in no rendering of the copy: another person's injection, memory_search, npm run team");

    // ── removing an owner whole ──
    const x = `pt74-x-${stamp}`;
    const y = `pt74-y-${stamp}`;
    owners.push(x, y);
    const xa = await store(x, 'The tern service stores sessions in a sqlite file.');
    const xb = await store(x, 'Friday deploys of the tern service need a second reviewer.');
    const xOld = await store(x, 'The skua relay listens on port 9100.');
    const xNew = await store(x, 'The skua relay listens on port 9200.', { supersedes: [xOld.id] });
    const xEpisode = await as(x, () => storeEpisode({
      sessionId: `pt74-x-ep-${stamp}`, summary: 'Worked on the tern service.', keyDecisions: [], newFacts: [], memoryIds: [], sentiment: 'neutral',
    }));
    const xGoal = await store(x, 'Migrate the tern service off sqlite.', { tags: ['project:pt74', 'goal:active'] });
    const xPattern = await store(x, 'Invented pattern: example-pt74 postpones the migration.',
      { tags: ['pattern:active'], extraPayload: { patternName: `example-pt74-${stamp}`, patternCues: [] } });
    const xCopy = await publish(x, xa.id);
    await storeLink({ sourceId: xa.id, targetId: xb.id, linkType: 'related_to' });

    const ya = await store(y, 'The petrel importer runs on the analytics host.');
    const yb = await store(y, 'Coffee for the office is ordered on the first Monday.');
    const yGoal = await store(y, 'Write the petrel importer runbook.', { tags: ['project:pt74', 'goal:active'] });
    const yCopy = await publish(y, ya.id);
    await storeLink({ sourceId: ya.id, targetId: yb.id, linkType: 'related_to' });

    // A record from before owners existed: the operator's, on a single-user install.
    const unowned = randomUUID();
    loose.push(unowned);
    await qdrant.upsert(kit.TEST_COLLECTION, {
      wait: true,
      points: [{ id: unowned, vector: await embed('pt74 unowned', 'document'), payload: {
        content: 'pt74 a record with no owner', tier: 'mid', tags: [], confidence: 0.8, importance: 0.5, kind: 'fact',
        sessionId: `pt74-unowned-${stamp}`, createdAt: new Date().toISOString(),
      } }],
    });

    const xIds = [xa.id, xb.id, xOld.id, xNew.id, xEpisode.id, xGoal.id, xPattern.id];
    const cacheKeys = [...xIds, xCopy].map((id) => `${kit.TEST_REDIS_PREFIX}:mem:${id}`);
    const xLinks = [...await getOutgoingLinks(xa.id), ...await getOutgoingLinks(xOld.id)];
    assert(xLinks.length === 2 && (await redis.exists(...cacheKeys)) >= xIds.length - 1,
      `setup: two links, and cached copies of the records (${xLinks.length} links)`);

    const looked = run(PURGE, ['--owner', x, '--all'], { JARILO_HOME: home });
    assert(looked.status === 0 && /facts +4\n/.test(looked.stdout) && /episodes +1\n/.test(looked.stdout)
      && /goals +1\n/.test(looked.stdout) && /patterns +1\n/.test(looked.stdout)
      && looked.stdout.includes('1 publication(s) in the team space.') && looked.stdout.includes('Nothing was changed.')
      && !looked.stdout.includes('tern service'),
      `--all without --delete prints counts per kind and the publications, and no content (exit ${looked.status})`);
    assert((await countWhere('owner', x)) === 7 && !!(await payloadOf(xCopy)) && (await getOutgoingLinks(xa.id)).length === 1,
      'and changes nothing');

    const both = run(PURGE, ['--owner', x, '--all', '--external-only', '--delete'], { JARILO_HOME: home });
    const noOwner = run(PURGE, ['--all', '--delete'], { JARILO_HOME: home });
    assert(both.status === 2 && noOwner.status === 2 && (await countWhere('owner', x)) === 7,
      '--all refuses a flag that would narrow it, and refuses to run without --owner');

    const removed = run(PURGE, ['--owner', x, '--all', '--delete'], { JARILO_HOME: home });
    assert(removed.status === 0 && removed.stdout.includes(`Removed everything of ${x}:`)
      && removed.stdout.includes('1 publication(s) withdrawn from the team space.') && removed.stdout.includes(`  ${xCopy}\n`)
      && removed.stdout.includes('the sweep prunes them') && !removed.stdout.includes('tern service'),
      `--all --delete says what it removed, and what it left to the sweep (exit ${removed.status}) ${removed.stderr.slice(0, 200)}`);
    assert((await countWhere('owner', x)) === 0 && (await countWhere('publishedBy', x)) === 0 && !(await payloadOf(xCopy)),
      'nothing of that owner is left: no fact, episode, goal, pattern or team copy');
    const linkKeys = [
      ...xLinks.map((link) => `${kit.TEST_REDIS_PREFIX}:link:${link.id}`),
      ...xIds.flatMap((id) => [`${kit.TEST_REDIS_PREFIX}:links:out:${id}`, `${kit.TEST_REDIS_PREFIX}:links:in:${id}`]),
    ];
    assert((await redis.exists(...linkKeys)) === 0 && (await redis.exists(...cacheKeys)) === 0,
      'their links are gone, and so are the cached copies of their records');
    assert((await countWhere('owner', y)) === 3 && !!(await payloadOf(yGoal.id)) && !!(await payloadOf(yCopy))
      && (await payloadOf(ya.id))?.sharedAs === yCopy && (await getOutgoingLinks(ya.id)).length === 1
      && (await getIncomingLinks(yb.id)).length === 1,
      "another owner's records, links and publication are untouched");
    assert(!!(await payloadOf(unowned)), 'a record with no owner is not the removed owner\'s, and stays');
    const log = readFileSync(join(home, 'pipeline.log'), 'utf8');
    assert(log.includes(`purge owner=${x} all=1 facts=4 episodes=1 goals=1 patterns=1 links=2 withdrawn=1`) && !log.includes('tern service'),
      'the removal is logged as counts, never content');

    // ── the three refusals ──
    const tok = `pt74-tok-${stamp}`;
    owners.push(tok);
    addUser(tok, {}, home);
    await store(tok, 'The shearwater job archives logs after ninety days.');
    const operatorFact = await store(configuredOwner(), 'The fulmar proxy terminates TLS for the staging site.');
    loose.push(operatorFact.id);
    const operatorBefore = await countWhere('owner', configuredOwner());
    const teamBefore = await countWhere('owner', TEAM_OWNER);
    const refusal = async (owner: string): Promise<string> => {
      process.env.JARILO_HOME = home;
      try {
        await purgeOwner(owner, { delete: true });
        return '';
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      } finally {
        process.env.JARILO_HOME = savedHome;
      }
    };
    const operator = await refusal(configuredOwner());
    const team = await refusal(TEAM_OWNER);
    const token = await refusal(tok);
    assert(operator.includes("the operator's own memory is not removed by a flag"), `refused for the configured owner (${operator})`);
    assert(team.includes('is the team space, not a person'), `refused for the team space (${team})`);
    assert(token.includes('still has a token on record') && token.includes(`npm run user -- revoke ${tok}`),
      `refused for an id with a token, naming the command that revokes it (${token})`);
    const viaCommand = [configuredOwner(), TEAM_OWNER, tok].map((id) => run(PURGE, ['--owner', id, '--all', '--delete'], { JARILO_HOME: home }));
    assert(viaCommand.every((r) => r.status === 1) && (await countWhere('owner', configuredOwner())) === operatorBefore
      && (await countWhere('owner', TEAM_OWNER)) === teamBefore && (await countWhere('owner', tok)) === 1,
      `the command exits 1 for each, and nothing is changed (${viaCommand.map((r) => r.status).join(',')})`);

    // ── shown.log ──
    const logHome = join(home, 'shown');
    mkdirSync(logHome);
    const current = join(logHome, 'shown.log');
    const older = `${current}.1`;
    const onlyOld = randomUUID();
    const onlyNew = randomUUID();
    const line = (id: string) => `${JSON.stringify({ at: '2026-01-01T00:00:00.000Z', owner: 'pt74-reader', where: 'search', ids: [id] })}\n`;
    const filler = line(onlyOld) + line(randomUUID()).repeat(Math.ceil((5 * 1024 * 1024) / line(randomUUID()).length));
    writeFileSync(current, filler, { mode: 0o600 });
    writeFileSync(older, 'an older rotation\n', { mode: 0o600 });

    process.env.JARILO_HOME = logHome;
    await as('pt74-reader', async () => recordShown([onlyNew], 'injection'));
    const rotated = readFileSync(older, 'utf8');
    const fresh = readFileSync(current, 'utf8').split('\n').filter(Boolean);
    assert(rotated === filler && fresh.length === 1 && fresh[0].includes(onlyNew),
      `past 5 MB the log becomes shown.log.1, replacing the older one, and a new one is started (${fresh.length} line)`);
    assert((statSync(current).mode & 0o777) === 0o600 && (statSync(older).mode & 0o777) === 0o600, 'both are readable by their owner only');
    assert(shownTo(onlyOld).length === 1 && shownTo(onlyNew).length === 1, 'who was shown a record is read from both files');
    const shown = run(TEAM, ['shown', onlyOld], { JARILO_HOME: logHome });
    assert(shown.status === 0 && shown.stdout.includes('pt74-reader'),
      `npm run team -- shown finds an id that is only in the older file (exit ${shown.status})`);
    await as('pt74-reader', async () => recordShown([onlyOld], 'search'));
    assert(readFileSync(older, 'utf8') === filler && shownTo(onlyOld).map((s) => s.where).join() === 'search,search'
      && shownTo(onlyOld)[0].at === '2026-01-01T00:00:00.000Z',
      'a log under the limit is not rotated, and the older showing is listed first');

    // A directory where shown.log.1 has to go: the rename cannot happen.
    rmSync(older);
    mkdirSync(join(older, 'in-the-way'), { recursive: true });
    writeFileSync(current, filler, { mode: 0o600 });
    const after = randomUUID();
    await as('pt74-reader', async () => recordShown([after], 'search'));
    const appended = readFileSync(current, 'utf8');
    assert(appended.startsWith(filler) && appended.slice(filler.length).includes(after),
      'a rotation that fails loses nothing and fails nothing: the line is appended to the log as it is');
  } finally {
    if (savedHome === undefined) delete process.env.JARILO_HOME;
    else process.env.JARILO_HOME = savedHome;
    for (const owner of owners) {
      for (const key of ['owner', 'publishedBy']) {
        await qdrant.delete(kit.TEST_COLLECTION, { wait: true, filter: { must: [{ key, match: { value: owner } }] } });
      }
    }
    if (loose.length) await qdrant.delete(kit.TEST_COLLECTION, { wait: true, points: loose });
  }
}
