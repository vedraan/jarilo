// A test part: `npm run export` and `npm run import`, run as the built program.
// The rules for parts are at the top of version.test.ts.
//
// The source is the suite's own collection and namespace; the target is a scratch
// collection and namespace derived from their names, deleted when the part ends.

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { TestKit } from '../pipeline.test.js';
import { getRedis, listLinks, storeLink } from '../../cache/redis.js';
import { db, rawQdrant } from '../../memory/db.js';
import { embed } from '../../memory/embeddings.js';
import { createOrUpdateGoal } from '../../memory/goals.js';
import { createPattern } from '../../memory/patterns.js';
import { ensureCollection, storeEpisode, storeMemory } from '../../memory/store.js';
import { runAsOwner, TEAM_OWNER } from '../../owner.js';
import { setReleased } from '../../ops/scope.js';
import { EMBEDDING_DIM } from '../../types/memory.js';

type Payload = Record<string, unknown>;
type Link = Record<string, string>;
interface Line { id: string; owner: string; payload: Payload }
interface Stored { payload: Payload; vector: number[] }

const CLI = fileURLToPath(new URL('../../../dist/ops/export.js', import.meta.url));

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[export] Export and import: the whole store as JSON lines, and back');
  const { assert } = kit;

  const stamp = Date.now();
  const owner = `example-exporter-${stamp}`;
  const work = join(kit.fixtureDir, `export-${stamp}`);
  const target = { collection: `${kit.TEST_COLLECTION}_import`, prefix: `${kit.TEST_REDIS_PREFIX}-import` };
  // Never written to by anything that succeeds: dry runs and refused imports.
  const untouched = { collection: `${kit.TEST_COLLECTION}_untouched_import`, prefix: `${kit.TEST_REDIS_PREFIX}-untouched` };

  const run = (args: string[], into?: { collection: string; prefix: string }, more: Record<string, string> = {}) => {
    const env = into
      ? { ...process.env, ...kit.childEnv(), ...more, QDRANT_COLLECTION: into.collection, REDIS_PREFIX: into.prefix }
      : { ...process.env, ...kit.childEnv(), ...more };
    const result = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 180_000 });
    return { code: result.status, out: `${result.stdout}${result.stderr}` };
  };
  const exportTo = (dir: string, ...more: string[]) => run(['--out', dir, ...more]);
  const importFrom = (into: typeof target, dir: string, ...flags: string[]) => run(['--import', dir, ...flags], into);
  /** What a command printed, for the message of an assertion that failed. */
  const said = (ok: boolean, out: string): string => (ok ? '' : ` — ${out.slice(-400)}`);

  const lines = <T>(dir: string, file: string): T[] =>
    readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as T);

  const collections = async () => (await rawQdrant().getCollections()).collections.map((c) => c.name);
  const keysOf = async (prefix: string) => getRedis().keys(`${prefix}:*`);
  const wrote = async (into: typeof target) =>
    (await collections()).includes(into.collection) || (await keysOf(into.prefix)).length > 0;

  /** Every record of a collection, by id — payload and vector. */
  const contents = async (collection: string, ofOwner?: string): Promise<Map<string, Stored>> => {
    const page = await rawQdrant().scroll(collection, {
      ...(ofOwner ? { filter: { must: [{ key: 'owner', match: { value: ofOwner } }] } } : {}),
      with_payload: true,
      with_vector: true,
      limit: 1000,
    });
    return new Map(page.points.map((p) => [String(p.id), { payload: p.payload as Payload, vector: p.vector as number[] }]));
  };
  const withoutVectors = (payload: Payload): Payload => {
    const { patternExemplarVectors: _vectors, ...rest } = payload;
    return rest;
  };
  const linksUnder = async (prefix: string): Promise<Link[]> => {
    const redis = getRedis();
    const found: Link[] = [];
    for (const key of await redis.keys(`${prefix}:link:*`)) found.push(await redis.hgetall(key));
    return found.sort((a, b) => a.id.localeCompare(b.id));
  };

  const sourceIds: string[] = [];
  let teamId = '';

  try {
    // ── A small invented world, under an owner of its own ──
    await ensureCollection();
    const ids = await runAsOwner(owner, async () => {
      const mk = (content: string, extra: Record<string, unknown> = {}) =>
        storeMemory({ content, tier: 'mid', tags: ['project:example-open'], sessionId: `export-${stamp}`, importance: 0.6, ...extra });
      const old = await mk('The lantern relay retries a failed frame twice.');
      const current = await mk('The lantern relay retries a failed frame five times.', { supersedes: [old.id] });
      const external = await mk('A vendor page says the lantern relay needs a 9 volt supply.', { origin: 'external' });
      const secret = await mk('The orchard ledger closes its books on the ninth of the month.', {
        tags: ['project:example-private'], snippet: 'we close on the ninth',
      });
      const declared = process.env.JARILO_PRIVATE_PROJECTS;
      process.env.JARILO_PRIVATE_PROJECTS = 'example-private';
      try {
        await setReleased(secret.id, true);
      } finally {
        if (declared === undefined) delete process.env.JARILO_PRIVATE_PROJECTS;
        else process.env.JARILO_PRIVATE_PROJECTS = declared;
      }
      const episode = await storeEpisode({
        sessionId: `export-${stamp}`,
        summary: 'Worked on the lantern relay and settled how often it retries.',
        keyDecisions: ['retry five times'],
        newFacts: ['the relay needs 9 volts'],
        memoryIds: [current.id, external.id],
        sentiment: 'positive',
        project: 'example-open',
      });
      const goal = await createOrUpdateGoal({
        description: 'Ship the lantern relay firmware.', status: 'active', tags: ['project:example-open'],
      });
      const pattern = await createPattern({
        name: 'example-export',
        description: 'An invented habit of rewiring the lantern instead of testing it.',
        cues: ['rewire the whole lantern'],
        reaction: 'Ask what the last test showed.',
        exemplars: ['let me just rewire it again', 'one more pass at the wiring first'],
      });
      await storeLink({ sourceId: external.id, targetId: current.id, linkType: 'related_to', strength: 0.6 });
      return {
        old: old.id, current: current.id, external: external.id, secret: secret.id,
        episode: episode.id, goal: goal.id, pattern: pattern.id,
      };
    });
    sourceIds.push(...Object.values(ids));

    // A second owner, and a link that crosses to it.
    teamId = (await runAsOwner(TEAM_OWNER, () => storeMemory({
      content: 'Everyone labels the lantern relay cables at both ends.',
      tier: 'mid', tags: [], sessionId: 'published', importance: 0.5,
    }))).id;
    await storeLink({ sourceId: ids.current, targetId: teamId, linkType: 'related_to', strength: 0.3 });

    const source = await contents(kit.TEST_COLLECTION, owner);
    const ownLinks = (await listLinks())
      .filter((l) => source.has(l.sourceId) && source.has(l.targetId))
      .sort((a, b) => a.id.localeCompare(b.id));
    assert(source.size === 7 && ownLinks.length === 4,
      `setup: seven records and four links among them (got ${source.size} and ${ownLinks.length})`);

    // ── Export ──
    const first = join(work, 'first');
    const second = join(work, 'second');
    const exported = exportTo(first, '--owner', owner);
    const again = exportTo(second, '--owner', owner);
    const both = exported.code === 0 && again.code === 0;
    assert(both, `export succeeds, twice${said(both, `${exported.out}${again.out}`)}`);
    assert(exported.out.includes('7 record(s), 4 link(s)') && exported.out.includes('Private projects are included')
      && !exported.out.includes('lantern') && !exported.out.includes('orchard'),
      'it prints counts and says private projects are included, never contents');
    assert(['memories.jsonl', 'links.jsonl'].every((f) => readFileSync(join(first, f)).equals(readFileSync(join(second, f)))),
      'two exports of an unchanged store are byte-identical');

    const records = lines<Line>(first, 'memories.jsonl');
    assert(records.length === 7 && records.every((r) => r.owner === owner && source.has(r.id)
      && isDeepStrictEqual(r.payload, withoutVectors(source.get(r.id)!.payload))),
      'every record is one line: its id, owner and payload as stored');
    const sortKey = (r: Line) => `${r.owner}\n${String(r.payload.createdAt)}\n${r.id}`;
    assert(isDeepStrictEqual(records.map(sortKey), records.map(sortKey).sort())
      && records.every((r) => isDeepStrictEqual(Object.keys(r.payload), Object.keys(r.payload).sort())),
      'lines are sorted by owner, creation time and id, and keys within a line are sorted');

    const holdsVector = (value: unknown): boolean => {
      if (Array.isArray(value)) return (value.length > 16 && value.every((v) => typeof v === 'number')) || value.some(holdsVector);
      if (value === null || typeof value !== 'object') return false;
      return Object.entries(value).some(([k, v]) => /vector|embedding/i.test(k) || holdsVector(v));
    };
    assert(![...records, ...lines(first, 'links.jsonl')].some(holdsVector), 'no line contains a vector');
    assert(isDeepStrictEqual(lines<Link>(first, 'links.jsonl').sort((a, b) => a.id.localeCompare(b.id)),
      ownLinks.map((l) => ({ ...l }))),
      "one person's export holds the links among their own records, with every field, and no one else's ids");

    const manifest = JSON.parse(readFileSync(join(first, 'manifest.json'), 'utf8')) as Record<string, any>;
    const version = (JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
    assert(manifest.format === 1 && manifest.version === version && !Number.isNaN(Date.parse(manifest.createdAt))
      && typeof manifest.embedModel === 'string' && 'embedVersion' in manifest,
      'the manifest names the format, the version, when, and the embedding model and scheme');
    assert(isDeepStrictEqual(manifest.counts, {
      records: 7, owners: { [owner]: 7 }, kinds: { episode: 1, fact: 4, goal: 1, pattern: 1 }, links: 4,
    }), `and counts per owner, per kind and of links (${JSON.stringify(manifest.counts)})`);

    const mode = (path: string) => statSync(path).mode & 0o777;
    assert(mode(first) === 0o700 && ['memories.jsonl', 'links.jsonl', 'manifest.json'].every((f) => mode(join(first, f)) === 0o600)
      && !existsSync(`${first}.partial`),
      'the directory is 0700, the files are 0600, and no .partial is left');

    const home = join(work, 'home');
    const dflt = run(['--owner', owner], undefined, { JARILO_HOME: home });
    const stamps = existsSync(join(home, 'exports')) ? readdirSync(join(home, 'exports')) : [];
    assert(dflt.code === 0 && stamps.length === 1 && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/.test(stamps[0])
      && existsSync(join(home, 'exports', stamps[0], 'manifest.json'))
      && exportTo(first, '--owner', owner).code === 1,
      'without --out it writes $JARILO_HOME/exports/<UTC stamp>/, and it never writes over an existing directory');

    // ── Dry run and refusals: nothing is written ──
    await rawQdrant().deleteCollection(target.collection).catch(() => undefined);
    await rawQdrant().deleteCollection(untouched.collection).catch(() => undefined);
    const dry = importFrom(untouched, first, '--dry-run');
    const dryOk = dry.code === 0 && dry.out.includes('Would write: 7 record(s), 4 link(s)') && !(await wrote(untouched));
    assert(dryOk, `--dry-run prints what it would write and writes nothing${said(dryOk, dry.out)}`);

    const variant = (name: string, change: (dir: string) => void): string => {
      const dir = join(work, name);
      cpSync(first, dir, { recursive: true });
      change(dir);
      return dir;
    };
    const refused = async (dir: string, why: string) => {
      const result = importFrom(untouched, dir);
      return result.code === 1 && result.out.includes('refused') && result.out.includes(why) && !(await wrote(untouched));
    };
    assert(await refused(variant('no-manifest', (d) => rmSync(join(d, 'manifest.json'))), 'no manifest.json'),
      'a directory without a manifest is refused before any write');
    const broken = variant('broken', (d) => appendFileSync(join(d, 'memories.jsonl'), '{"id":"cut off in the orchard\n'));
    assert(await refused(broken, 'memories.jsonl line 8 does not parse') && !importFrom(untouched, broken).out.includes('orchard'),
      'a line that does not parse is refused before any write, by number and not by content');
    assert(await refused(variant('format', (d) =>
      writeFileSync(join(d, 'manifest.json'), JSON.stringify({ ...manifest, format: 2 }))), 'unknown export format 2'),
      'an unknown format number is refused before any write');
    assert(await refused(variant('twice', (d) =>
      appendFileSync(join(d, 'memories.jsonl'), `${readFileSync(join(d, 'memories.jsonl'), 'utf8').split('\n')[0]}\n`)),
      'more than once'),
      'one id on two lines is refused: the second would overwrite the first');
    const typo = importFrom(untouched, first, '--dryrun');
    assert(typo.code === 2 && !(await wrote(untouched)), 'a misspelled flag stops the command instead of being ignored');

    // ── Import ──
    const imported = importFrom(target, first);
    const importedOk = imported.code === 0 && imported.out.includes('imported: 7 record(s), 4 link(s)')
      && !imported.out.includes('lantern');
    assert(importedOk, `import succeeds and prints counts only${said(importedOk, imported.out)}`);
    const copy = await contents(target.collection);
    assert(copy.size === 7 && [...source].every(([id, record]) => copy.has(id)
      && copy.get(id)!.payload.owner === owner
      && isDeepStrictEqual(withoutVectors(copy.get(id)!.payload), withoutVectors(record.payload))),
      'every record is in the target under the same id and owner with an identical payload');
    const exemplarVectors = copy.get(ids.pattern)?.payload.patternExemplarVectors as number[][] | undefined;
    assert([...copy.values()].every((r) => r.vector.length === EMBEDDING_DIM)
      && exemplarVectors?.length === 2 && exemplarVectors.every((v) => v.length === EMBEDDING_DIM),
      'every record has a vector of the right size, and the pattern its exemplar vectors');

    const copiedLinks = await linksUnder(target.prefix);
    const indexed = await Promise.all(copiedLinks.map(async (l) =>
      (await getRedis().zscore(`${target.prefix}:links:out:${l.sourceId}`, l.id)) === l.strength
      && (await getRedis().zscore(`${target.prefix}:links:in:${l.targetId}`, l.id)) === l.strength));
    assert(isDeepStrictEqual(copiedLinks, ownLinks.map((l) => ({ ...l }))) && indexed.every(Boolean),
      'the links are the same set, indexed from both ends');

    const found = await rawQdrant().query(target.collection, {
      query: await embed('The lantern relay retries a failed frame five times.', 'query'), limit: 1,
    });
    assert(String(found.points[0]?.id) === ids.current, "a search for one fact's text returns that fact first");
    assert(copy.get(ids.old)?.payload.confidence === 0 && typeof copy.get(ids.old)?.payload.invalidatedAt === 'string'
      && copy.get(ids.current)?.payload.confidence !== 0,
      'the superseded record is still superseded');
    assert((copy.get(ids.secret)?.payload.tags as string[]).includes('scope:everywhere'),
      'the released record is still released');

    // ── Importing again ──
    const snapshot = async () => ({ records: await contents(target.collection), links: await linksUnder(target.prefix) });
    const before = await snapshot();
    const twice = importFrom(target, first);
    assert(twice.code === 1 && twice.out.includes('7 of 7 record(s) already exist') && isDeepStrictEqual(await snapshot(), before),
      'a second import refuses and changes nothing');
    const skipped = importFrom(target, first, '--skip-existing');
    const skippedOk = skipped.code === 0 && skipped.out.includes('imported: 0 record(s), 0 link(s)')
      && skipped.out.includes('skipped: 7 record(s) already there, 4 link(s) already there')
      && isDeepStrictEqual(await snapshot(), before);
    assert(skippedOk, `--skip-existing reports everything skipped and changes nothing${said(skippedOk, skipped.out)}`);

    await rawQdrant().delete(target.collection, { points: [ids.goal], wait: true });
    await rawQdrant().setPayload(target.collection, { points: [ids.external], payload: { importance: 0.11 }, wait: true });
    const dangling = variant('dangling', (d) => appendFileSync(join(d, 'links.jsonl'), `${JSON.stringify({
      createdAt: new Date().toISOString(), id: randomUUID(), linkType: 'related_to',
      sourceId: ids.current, strength: '0.5', targetId: randomUUID(),
    })}\n`));
    const partial = importFrom(target, dangling, '--skip-existing');
    const after = await contents(target.collection);
    assert(partial.code === 0 && partial.out.includes('imported: 1 record(s)') && after.has(ids.goal)
      && after.get(ids.external)?.payload.importance === 0.11,
      '--skip-existing imports the records that are missing and never overwrites one that is there');
    assert(partial.out.includes('1 link(s) with a missing end') && (await linksUnder(target.prefix)).length === 4,
      'a link whose end is not in the store is skipped and counted');

    // ── Every owner ──
    const whole = join(work, 'whole');
    const all = exportTo(whole);
    assert(all.code === 0, `export without --owner succeeds${said(all.code === 0, all.out)}`);
    const everything = lines<Line>(whole, 'memories.jsonl');
    assert(isDeepStrictEqual(everything.filter((r) => r.owner === owner), records)
      && everything.some((r) => r.id === teamId && r.owner === TEAM_OWNER)
      && new Set(everything.map((r) => r.id)).size === everything.length,
      'it holds every owner, the team space too, and each record once');
    const owners = everything.map((r) => r.owner);
    assert(isDeepStrictEqual(owners, [...owners].sort())
      && lines<Link>(whole, 'links.jsonl').some((l) => l.sourceId === ids.current && l.targetId === teamId),
      'its lines are grouped by owner, and it has the links that cross owners');

    // ── A project the source called private must be private in the target ──
    const withPrivate = join(work, 'private');
    const declaredHere = { JARILO_PRIVATE_PROJECTS: 'example-private-a,example-private-b' };
    const made = run(['--out', withPrivate, '--owner', owner], undefined, declaredHere);
    const manifestOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    assert(made.code === 0 && isDeepStrictEqual(manifestOf(withPrivate).privateProjects, ['example-private-a', 'example-private-b']),
      `the manifest names the projects the source declared private${said(made.code === 0, made.out)}`);
    assert(Array.isArray(manifestOf(first).privateProjects), 'and holds the field, as a list, when there are none');

    const priv = { collection: `${kit.TEST_COLLECTION}_priv_import`, prefix: `${kit.TEST_REDIS_PREFIX}-priv` };
    const scratchPrivate = async () => { await rawQdrant().deleteCollection(priv.collection).catch(() => undefined); };
    await scratchPrivate();
    const none = importFrom(priv, withPrivate);
    assert(none.code === 1 && none.out.includes('refused') && none.out.includes('"example-private-a"') && none.out.includes('"example-private-b"')
      && none.out.includes('JARILO_PRIVATE_PROJECTS=example-private-a,example-private-b') && none.out.includes('--allow-undeclared')
      && !(await wrote(priv)),
    `an import into a target that declares nothing is refused before anything is written, naming the projects and how to declare them${said(none.code === 1, none.out)}`);
    const dryNone = importFrom(priv, withPrivate, '--dry-run');
    assert(dryNone.code === 1 && dryNone.out.includes('refused') && !(await wrote(priv)), 'a dry run is refused too');
    const partly = run(['--import', withPrivate], priv, { JARILO_PRIVATE_PROJECTS: 'example-private-a' });
    assert(partly.code === 1 && /the export calls "example-private-b" private/.test(partly.out) && !(await wrote(priv)),
      'one declared and one not: refused, naming only the one that is not');
    const allowed = run(['--import', withPrivate, '--allow-undeclared'], priv);
    assert(allowed.code === 0 && allowed.out.includes('imported:'), `--allow-undeclared imports anyway${said(allowed.code === 0, allowed.out)}`);
    await scratchPrivate();
    for (const key of await keysOf(priv.prefix)) await getRedis().del(key);
    const declared = run(['--import', withPrivate], priv, { JARILO_PRIVATE_PROJECTS: 'Example-Private-A, example-private-b' });
    assert(declared.code === 0 && declared.out.includes('imported:'), `declared in the target (in any letter case), it imports${said(declared.code === 0, declared.out)}`);
    await scratchPrivate();
    for (const key of await keysOf(priv.prefix)) await getRedis().del(key);

    // An export made before the field existed: one warning line, and the import goes on.
    const old = join(work, 'private-old');
    cpSync(withPrivate, old, { recursive: true });
    const oldManifest = manifestOf(old);
    delete oldManifest.privateProjects;
    writeFileSync(join(old, 'manifest.json'), `${JSON.stringify(oldManifest, null, 2)}\n`);
    const warned = importFrom(priv, old);
    assert(warned.code === 0 && warned.out.split('\n').filter((l) => l.startsWith('WARNING:')).length === 1 && warned.out.includes('does not say which projects were private'),
      `a manifest without the field gives one warning line and imports${said(warned.code === 0, warned.out)}`);
    await scratchPrivate();
    for (const key of await keysOf(priv.prefix)) await getRedis().del(key);
  } finally {
    // The scratch target, and this part's own records in the suite's store.
    for (const scratch of [target, untouched, { collection: `${kit.TEST_COLLECTION}_priv_import`, prefix: `${kit.TEST_REDIS_PREFIX}-priv` }]) {
      await rawQdrant().deleteCollection(scratch.collection).catch(() => undefined);
      const keys = await keysOf(scratch.prefix);
      if (keys.length) await getRedis().del(...keys);
    }
    const mine = new Set([...sourceIds, teamId]);
    for (const link of await listLinks()) {
      if (!mine.has(link.sourceId) && !mine.has(link.targetId)) continue;
      await getRedis().del(`${kit.TEST_REDIS_PREFIX}:link:${link.id}`);
      await getRedis().zrem(`${kit.TEST_REDIS_PREFIX}:links:out:${link.sourceId}`, link.id);
      await getRedis().zrem(`${kit.TEST_REDIS_PREFIX}:links:in:${link.targetId}`, link.id);
    }
    if (sourceIds.length) await runAsOwner(owner, () => db.delete({ points: sourceIds, wait: true }));
    if (teamId) await runAsOwner(TEAM_OWNER, () => db.delete({ points: [teamId], wait: true }));
    rmSync(work, { recursive: true, force: true });
  }
}
