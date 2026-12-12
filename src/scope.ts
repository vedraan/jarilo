// ─── Private projects ───────────────────────────────────────────────
// Memory is retrieved across projects on purpose: what was learned in one is
// often what another needs. A PRIVATE project is the exception. Its records
// are shown in its own sessions and nowhere else.
//
//   who decides   the operator: JARILO_PRIVATE_PROJECTS, or `privateProjects`
//                 in $JARILO_HOME/config.json. Never a model.
//   which records any record carrying `project:<name>` for a private project
//                 — also when it carries another project's tag too, which is
//                 how a private line used to reach an unrelated session — and
//                 any episode whose `project` is one
//   the way out   one tag, `scope:everywhere`, on a single record. The
//                 operator's command sets it; no save, no extraction and no
//                 update can.
//
// This module only answers questions. Which one is asked depends on what is
// about to happen to a record:
//
//   showing it    shownTo(): what the session may not see is dropped, and a
//                 released record is anonymous outside its project. Asked
//                 where records are LOADED for a session, so that no renderer
//                 has to remember it. visibilityConditions() is the same rule
//                 as conditions of a store query, and filtersOnHidden() says
//                 that a tag filter on a hidden project matches nothing.
//   changing it   sameDomain(): the tools that name an id, publishing to the
//                 team, the goal fold, arbitration, what consolidation
//                 replaces. domainConditions() is its query form.
//   writing it    writtenTags(): which `project:` tags a record is written
//                 with. projectNamed(): which project a call that names one
//                 files under, or asks about.
//   neither       promotion, pruning, purge, backup and export see every
//                 record, as stored.
//
// Every function takes the declaration as an optional last argument, so that a
// caller that asks several questions reads it once and cannot get two answers.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** On a record of a private project: shown everywhere all the same. */
export const RELEASED_TAG = 'scope:everywhere';

/** Tags of this family are reserved. See storeMemory and the pipeline's reserved list. */
export const SCOPE_TAG_PREFIX = 'scope:';

/** What a project name is wherever it is a tag fragment (sanitizeProject in gateway-ingest.ts). */
const PROJECT_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The projects the operator declared private: JARILO_PRIVATE_PROJECTS
 * (comma-separated; empty means none) → `privateProjects` in
 * $JARILO_HOME/config.json → none.
 *
 * Read every time it is asked, so an edit to config.json holds from the next
 * session on with nothing to restart. A declared value that is not a list of
 * project names is an ERROR, and so is a config.json that exists and cannot be
 * read: answering "nothing is private" instead would show exactly what the
 * operator meant to keep in.
 */
export function privateProjects(): string[] {
  const env = process.env.JARILO_PRIVATE_PROJECTS;
  let declared: unknown;
  let from = 'JARILO_PRIVATE_PROJECTS';

  if (env !== undefined) {
    declared = env.split(',').map((name) => name.trim()).filter(Boolean);
  } else {
    from = 'config.json';
    try {
      const home = process.env.JARILO_HOME || join(homedir(), '.jarilo');
      const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { privateProjects?: unknown } | null;
      declared = config?.privateProjects;
    } catch (err) {
      // No config file is the normal case. One that is there but unreadable is not.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`cannot read the private projects from config.json: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (declared === undefined) return [];
  if (!Array.isArray(declared) || !declared.every((name) => typeof name === 'string' && PROJECT_PATTERN.test(name))) {
    throw new Error(`invalid private projects from ${from}: expected a list of project names (letters, digits and . _ -, at most 64 characters each)`);
  }
  return [...new Set(declared as string[])];
}

/**
 * A project name that can stand in a tag. `unknown` is what a session with no
 * project is called, and it names none.
 */
export function isProjectName(name: unknown): name is string {
  return typeof name === 'string' && PROJECT_PATTERN.test(name) && name !== 'unknown';
}

/**
 * A project name as a write is to carry it: one that equals a declared private
 * project in everything but letter case is that project, spelled as declared.
 * Tags are compared exactly, so any other spelling would be stored as an
 * ordinary public project beside the private one. Every other name is returned
 * as it came.
 */
export function declaredProjectName(name: string, privates: readonly string[] = privateProjects()): string {
  if (privates.includes(name)) return name;
  const lower = name.toLowerCase();
  return privates.find((declared) => declared.toLowerCase() === lower) ?? name;
}

/** declaredProjectName() over `project:` tags. The same array when nothing needed rewriting. */
export function declaredProjectTags(tags: string[], privates: readonly string[] = privateProjects()): string[] {
  const spelled = tags.map((tag) => (tag.startsWith('project:')
    ? `project:${declaredProjectName(tag.slice('project:'.length), privates)}`
    : tag));
  return spelled.every((tag, i) => tag === tags[i]) ? tags : [...new Set(spelled)];
}

/**
 * The project tags a session in `sessionProject` must not be shown: those of
 * every private project but its own. `null` or undefined is a session whose
 * project is not known, and it is shown none of them.
 */
export function hiddenProjectTags(
  sessionProject: string | null | undefined,
  privates: readonly string[] = privateProjects(),
): string[] {
  return privates.filter((name) => name !== sessionProject).map((name) => `project:${name}`);
}

/**
 * Is this record out of bounds for a session in `sessionProject`?
 *
 * `tags` is what a memory has; `project` is what an episode has. Pass `hidden`
 * when asking about many records, so the configuration is read once.
 */
export function hiddenFrom(
  sessionProject: string | null | undefined,
  record: { tags?: readonly string[]; project?: string },
  hidden: readonly string[] = hiddenProjectTags(sessionProject),
): boolean {
  if (!hidden.length) return false;
  if (record.tags?.includes(RELEASED_TAG)) return false;
  if (record.project !== undefined && hidden.includes(`project:${record.project}`)) return true;
  return (record.tags ?? []).some((tag) => hidden.includes(tag));
}

/**
 * May a session in `sessionProject` CHANGE this record — update it, replace or
 * retire it, merge into it, fold a goal into it, record progress on it, link it?
 *
 * Narrower than "may be shown". A session whose project is not private, or has
 * no project, changes only records of NO private project: a released record is
 * shown outside its project but is read-only there. A private project's session
 * changes only that project's own records, and of those only what it may be
 * shown. Text written in such a session must not come to rest in a record every
 * other session is shown.
 *
 * Dropping a NEW fact because something already stored says the same changes
 * nothing that is stored, and is governed by hiddenFrom() alone.
 */
export function sameDomain(
  sessionProject: string | null | undefined,
  record: { tags?: readonly string[]; project?: string },
  privates: readonly string[] = privateProjects(),
): boolean {
  const of = (name: string): boolean => (record.tags ?? []).includes(`project:${name}`) || record.project === name;
  if (!sessionProject || !privates.includes(sessionProject)) return !privates.some(of);
  return of(sessionProject) && !hiddenFrom(sessionProject, record, hiddenProjectTags(sessionProject, privates));
}

/**
 * hiddenFrom() as conditions of a store query: what a session in
 * `sessionProject` may not be shown. Inside the query rather than after it, so
 * that hidden records do not use up a top-K. It must agree with hiddenFrom() on
 * every shape of record: a record names its project in a tag (a memory) or in a
 * `project` field (an episode), and the release tag holds for either. With
 * nothing hidden there is no condition.
 */
export function visibilityConditions(
  sessionProject: string | null | undefined,
  privates: readonly string[] = privateProjects(),
): { must: Array<Record<string, unknown>>; mustNot: Array<Record<string, unknown>> } {
  const hidden = privates.filter((name) => name !== sessionProject);
  if (!hidden.length) return { must: [], mustNot: [] };
  const released = { key: 'tags', match: { value: RELEASED_TAG } };
  return {
    must: [],
    mustNot: [
      { must: [{ key: 'tags', match: { any: hidden.map((name) => `project:${name}`) } }], must_not: [released] },
      { must: [{ key: 'project', match: { any: hidden } }], must_not: [released] },
    ],
  };
}

/**
 * Does a tag filter name a project the session is not shown? Such a filter
 * matches nothing: to a session outside it no record carries that tag, and
 * answering with the released ones as a group would say which project they are
 * from, and confirm a guessed name.
 */
export function filtersOnHidden(tags: readonly string[] | undefined, hidden: readonly string[]): boolean {
  return (tags ?? []).some((tag) => hidden.includes(tag));
}

/**
 * sameDomain() as conditions of a store query, for a search that picks the
 * record to merge into. Asked of the single best hit afterwards, a nearer
 * record outside the domain would hide the right one just behind it. With
 * nothing declared private there is no condition.
 */
export function domainConditions(sessionProject: string | null, privates: readonly string[] = privateProjects()): {
  must: Array<Record<string, unknown>>;
  mustNot: Array<Record<string, unknown>>;
} {
  if (!privates.length) return { must: [], mustNot: [] };
  if (!sessionProject || !privates.includes(sessionProject)) {
    return {
      must: [],
      mustNot: [
        { key: 'tags', match: { any: privates.map((name) => `project:${name}`) } },
        { key: 'project', match: { any: [...privates] } },
      ],
    };
  }
  // The project's own records, less what hiddenFrom() hides from it: a record
  // that is also another private project's, unless released.
  const own = {
    should: [
      { key: 'tags', match: { value: `project:${sessionProject}` } },
      { key: 'project', match: { value: sessionProject } },
    ],
  };
  return { must: [own], mustNot: visibilityConditions(sessionProject, privates).mustNot };
}

/**
 * The private project a directory belongs to, under the name it was declared
 * with — or nothing. A directory belongs to a private project when it IS that
 * project's directory or lies anywhere inside it, compared without regard to
 * case. A session's project is otherwise the name of the directory it runs in,
 * and a session started one level down would be a different, public project.
 * Inside the directories of two of them, the deeper one decides.
 */
export function privateProjectAt(
  cwd: string | null | undefined,
  names: readonly string[] = privateProjects(),
): string | undefined {
  if (!cwd) return undefined;
  if (!names.length) return undefined;
  const parts = cwd.split(/[\\/]+/).filter(Boolean).map((part) => part.toLowerCase());
  for (let i = parts.length - 1; i >= 0; i--) {
    const name = names.find((declared) => declared.toLowerCase() === parts[i]);
    if (name) return name;
  }
  return undefined;
}

/** What a private project is called wherever one of its records is shown outside it. */
export const PRIVATE_LABEL = 'private';

/**
 * A private record's tags outside its project: the tag that names the project
 * reads `project:private`, and the mark that released it is left off.
 */
function tagsShownTo(tags: readonly string[], hidden: readonly string[]): string[] {
  return [...new Set(tags
    .filter((tag) => !tag.startsWith(SCOPE_TAG_PREFIX))
    .map((tag) => (hidden.includes(tag) ? `project:${PRIVATE_LABEL}` : tag)))];
}

/**
 * The anonymising half of shownTo(). Not for a record the session may not be
 * shown: it would be relabelled, not dropped.
 *
 * A record of a private project other than the session's own reaches it only
 * because it was released, and is shown anonymous: the project's tag reads
 * `project:private`, `scope:*` tags are gone, and an episode's `project` reads
 * `private`. Any other record is returned as it is.
 *
 * What comes out no longer says which project it is in, so it must neither be
 * asked about again nor written back.
 *
 * Exported for one caller that has already asked hiddenFrom() (shareMemory) and
 * for its test. Everything that loads records for a session calls shownTo().
 */
export function asSeenBy<T extends { tags?: readonly string[]; project?: string }>(
  sessionProject: string | null | undefined,
  record: T,
  hidden: readonly string[] = hiddenProjectTags(sessionProject),
): T {
  if (!hidden.length) return record;
  const byProject = record.project !== undefined && hidden.includes(`project:${record.project}`);
  if (!byProject && !record.tags?.some((tag) => hidden.includes(tag))) return record;
  return {
    ...record,
    ...(record.tags ? { tags: tagsShownTo(record.tags, hidden) } : {}),
    ...(byProject ? { project: PRIVATE_LABEL } : {}),
  };
}

/**
 * Loaded records as a session in `sessionProject` is to see them: what it may
 * not be shown is dropped, and what is left is anonymous where it has to be.
 * The one way records are loaded for showing. Pass `hidden` when the caller has
 * already read the declaration, or `[]` for a caller that is not a session.
 *
 * A record must carry what it is judged by: its `tags`, and an episode its
 * `project`.
 */
export function shownTo<T extends { tags?: readonly string[]; project?: string }>(
  sessionProject: string | null | undefined,
  records: readonly T[],
  hidden: readonly string[] = hiddenProjectTags(sessionProject),
): T[] {
  return records
    .filter((record) => !hiddenFrom(sessionProject, record, hidden))
    .map((record) => asSeenBy(sessionProject, record, hidden));
}

/**
 * The project a call by a session in `sessionProject` files under, or asks
 * about, when it NAMES one: spelled as declared, and a private project only
 * from its own sessions. From any other, the session's own project takes its
 * place — nothing, when it has none.
 */
export function projectNamed(
  sessionProject: string | null | undefined,
  name: string,
  privates: readonly string[] = privateProjects(),
): string | undefined {
  const spelled = declaredProjectName(name, privates);
  return spelled !== sessionProject && privates.includes(spelled) ? sessionProject ?? undefined : spelled;
}

/**
 * The tags a session in `sessionProject` writes a record with, whatever it was
 * handed: no tag of a private project other than its own, in any letter case;
 * its own private project's tag present; and `named`, a project the call names
 * outright, filed under only when no tag files the record already, and held to
 * projectNamed(). `null` and `unknown` are a session with no project.
 *
 * The array it was given, when nothing needed changing.
 */
export function writtenTags(
  sessionProject: string | null | undefined,
  tags: string[],
  named?: string,
  privates: readonly string[] = privateProjects(),
): string[] {
  const here = sessionProject && sessionProject !== 'unknown' ? sessionProject : undefined;
  // Spelled as declared first, so that the rules below see the project meant.
  const spelled = declaredProjectTags(tags, privates);
  const foreign = hiddenProjectTags(here, privates);
  let kept = spelled.some((tag) => foreign.includes(tag)) ? spelled.filter((tag) => !foreign.includes(tag)) : spelled;
  if (here && privates.includes(here) && !kept.includes(`project:${here}`)) kept = [...kept, `project:${here}`];
  if (named !== undefined && !kept.some((tag) => tag.startsWith('project:'))) {
    const name = projectNamed(here, named, privates);
    if (name && name !== 'unknown') kept = [...kept, `project:${name}`];
  }
  return kept;
}
