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
// This module only answers questions. What is SHOWN asks them: injection and
// the read tools. What maintains the store — arbitration, duplicate detection,
// promotion, pruning, purge, backup — never does, and sees everything.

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
 * The project tags a session in `sessionProject` must not be shown: those of
 * every private project but its own. `null` or undefined is a session whose
 * project is not known, and it is shown none of them.
 */
export function hiddenProjectTags(sessionProject: string | null | undefined): string[] {
  return privateProjects().filter((name) => name !== sessionProject).map((name) => `project:${name}`);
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
 * May a session in `sessionProject` MERGE INTO this record — fold a goal into
 * it, update it in place, record progress on it, hand it to a model as
 * something to update?
 *
 * Narrower than "may be shown". The record must be one the session may be shown;
 * and if the session's own project is private, the record must be that
 * project's. Text written in a private project's session must not come to rest
 * in a record every other session is shown.
 */
export function sameDomain(
  sessionProject: string | null | undefined,
  record: { tags?: readonly string[]; project?: string },
): boolean {
  if (hiddenFrom(sessionProject, record)) return false;
  if (!sessionProject || !privateProjects().includes(sessionProject)) return true;
  return (record.tags ?? []).includes(`project:${sessionProject}`) || record.project === sessionProject;
}

/**
 * The private project a directory belongs to, under the name it was declared
 * with — or nothing. A directory belongs to a private project when it IS that
 * project's directory or lies anywhere inside it, compared without regard to
 * case. A session's project is otherwise the name of the directory it runs in,
 * and a session started one level down would be a different, public project.
 */
export function privateProjectAt(cwd: string | null | undefined): string | undefined {
  if (!cwd) return undefined;
  const names = privateProjects();
  if (!names.length) return undefined;
  const parts = cwd.split(/[\\/]+/).filter(Boolean).map((part) => part.toLowerCase());
  return names.find((name) => parts.includes(name.toLowerCase()));
}

/**
 * A record's tags as a session in `sessionProject` may see them. A RELEASED
 * record of a private project is shown everywhere, but not under its project's
 * name: the tag that names the project and the mark that released it are left
 * off. With no private project to hide, the tags are returned as they are.
 */
export function tagsShownTo(
  sessionProject: string | null | undefined,
  tags: readonly string[],
  hidden: readonly string[] = hiddenProjectTags(sessionProject),
): string[] {
  if (!hidden.length || !tags.some((tag) => hidden.includes(tag))) return [...tags];
  return tags.filter((tag) => !hidden.includes(tag) && !tag.startsWith(SCOPE_TAG_PREFIX));
}
