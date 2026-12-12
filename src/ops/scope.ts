// ─── Private projects, for the operator ─────────────────────────────
//
//   npm run scope                       the private projects, and what each keeps in
//   npm run scope -- list <project>     that project's records, long-tier first, with ids
//   npm run scope -- release <id>       show ONE record of a private project in every session
//   npm run scope -- hold <id>          take that back
//
// Which projects are private is configuration: `privateProjects` in
// $JARILO_HOME/config.json, or JARILO_PRIVATE_PROJECTS. This command does not
// change that. It is the only writer of the tag that lets a single record out:
// storeMemory strips it from every save, so a model cannot release anything.
//
// In a store several people share, add --owner <id>: a release is one person's.

import { strictWhenShared } from '../identity.js';
import { isMain } from '../is-main.js';
import { db } from '../memory/db.js';
import { isValidOwner, runAsOwner } from '../owner.js';
import { RELEASED_TAG, declaredProjectName, privateProjects } from '../scope.js';
import { oneLine } from '../types/memory.js';

const USAGE = 'usage: npm run scope | npm run scope -- list <project> | release <id> | hold <id>   [--owner <id>]';

export interface ScopedRecord {
  id: string;
  tier: string;
  released: boolean;
  content: string;
}

const TIER_ORDER: Record<string, number> = { long: 0, mid: 1, short: 2 };

/** Every active record carrying a project's tag: long-tier first, then by text. */
export async function projectRecords(project: string): Promise<ScopedRecord[]> {
  const points = await db.scrollAll({
    filter: { must: [{ key: 'tags', match: { value: `project:${project}` } }, { key: 'confidence', range: { gt: 0 } }] },
    with_payload: true,
    with_vector: false,
    limit: 250,
  });
  return points
    .map((point) => {
      const p = (point.payload ?? {}) as Record<string, unknown>;
      const tags = Array.isArray(p.tags) ? (p.tags as unknown[]).filter((t): t is string => typeof t === 'string') : [];
      return { id: String(point.id), tier: String(p.tier ?? ''), released: tags.includes(RELEASED_TAG), content: String(p.content ?? '') };
    })
    .sort((a, b) => (TIER_ORDER[a.tier] ?? 9) - (TIER_ORDER[b.tier] ?? 9) || a.content.localeCompare(b.content));
}

/**
 * How many active records carry a private project's name in another letter case
 * and not as declared. Tags are compared exactly, so these are NOT private. A
 * count and nothing else; 0 for a project that is not declared private.
 */
export async function caseStrays(project: string): Promise<number> {
  const declared = privateProjects();
  if (!declared.includes(project)) return 0;
  const own = `project:${project}`;
  const points = await db.scrollAll({
    filter: { must: [{ key: 'confidence', range: { gt: 0 } }] },
    with_payload: ['tags'],
    with_vector: false,
    limit: 250,
  });
  return points.filter((point) => {
    const raw = ((point.payload ?? {}) as Record<string, unknown>).tags;
    const tags = Array.isArray(raw) ? (raw as unknown[]).filter((t): t is string => typeof t === 'string') : [];
    return !tags.includes(own) && tags.some((t) => t.toLowerCase() === own.toLowerCase());
  }).length;
}

/** How many episodes narrate a session of this project. */
export async function projectEpisodes(project: string): Promise<number> {
  return (await db.count({ filter: { must: [{ key: 'project', match: { value: project } }] }, exact: true })).count;
}

/**
 * Release one record of a private project to every session, or take that back.
 *
 * @throws if the id is not one of the caller's records, or the record is not in
 *   a private project — there is nothing to release, and a tag that means
 *   nothing today would start to mean something the day its project is declared.
 */
export async function setReleased(id: string, released: boolean): Promise<{ changed: boolean; tags: string[] }> {
  const [point] = await db.retrieve({ ids: [id], with_payload: true, with_vector: false });
  if (!point) throw new Error(`no record of yours has the id ${id}`);
  const raw = ((point.payload ?? {}) as Record<string, unknown>).tags;
  const tags = Array.isArray(raw) ? (raw as unknown[]).filter((t): t is string => typeof t === 'string') : [];
  const declared = privateProjects().map((name) => `project:${name}`);
  if (!tags.some((tag) => declared.includes(tag))) {
    throw new Error('that record is not in a private project: there is nothing to release');
  }
  if (tags.includes(RELEASED_TAG) === released) return { changed: false, tags };
  const next = released ? [...tags, RELEASED_TAG] : tags.filter((tag) => tag !== RELEASED_TAG);
  await db.setPayload({ points: [id], payload: { tags: next }, wait: true });
  return { changed: true, tags: next };
}

// Only when run as a script — importing this module must change nothing.
if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const ownerAt = args.indexOf('--owner');
  const owner = ownerAt === -1 ? undefined : args[ownerAt + 1];
  const [command, target] = ownerAt === -1 ? args : args.filter((_, i) => i !== ownerAt && i !== ownerAt + 1);

  if (ownerAt !== -1 && !isValidOwner(owner)) {
    console.error('--owner needs an owner id');
    process.exit(2);
  }
  strictWhenShared();
  if (!owner && process.env.JARILO_REQUIRE_OWNER_CONTEXT === '1') {
    console.error('This store is shared by several people: say whose records with --owner <id>.');
    process.exit(2);
  }
  const scoped = <T>(fn: () => Promise<T>): Promise<T> => (owner ? runAsOwner(owner, fn) : fn());

  try {
    if (command === undefined) {
      const names = privateProjects();
      if (!names.length) {
        console.log('No private projects. Declare them as "privateProjects": ["<name>"] in config.json, or in JARILO_PRIVATE_PROJECTS.');
      }
      for (const name of names) {
        const records = await scoped(() => projectRecords(name));
        const episodes = await scoped(() => projectEpisodes(name));
        const out = records.filter((r) => r.released).length;
        console.log(`  ${name}  ${records.length} record(s) and ${episodes} episode(s) kept to its own sessions; ${out} record(s) released`);
      }
    } else if (command === 'list' && target) {
      const records = await scoped(() => projectRecords(target));
      if (!records.length) console.log(`No active record carries project:${target}.`);
      for (const r of records) {
        const flat = oneLine(r.content);
        console.log(`${r.id}  ${r.tier.padEnd(5)} ${r.released ? 'released' : '        '}  ${flat.length > 100 ? `${flat.slice(0, 100)}…` : flat}`);
      }
      const name = declaredProjectName(target);
      const strays = await scoped(() => caseStrays(name));
      if (strays) console.log(`${strays} record(s) carry a tag that differs from project:${name} only in letter case: they are NOT private until retagged.`);
    } else if ((command === 'release' || command === 'hold') && target) {
      const result = await scoped(() => setReleased(target, command === 'release'));
      console.log(command === 'release'
        ? (result.changed ? `Released ${target}: it is shown in every project's sessions from now on.` : `${target} was already released.`)
        : (result.changed ? `Holding ${target}: it is shown in its own project's sessions only.` : `${target} was not released.`));
    } else {
      console.error(USAGE);
      process.exit(2);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  process.exit(0);
}
