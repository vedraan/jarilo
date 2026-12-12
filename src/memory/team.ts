// ─── The team space ─────────────────────────────────────────────────
// Records that everyone who uses this store can read, owned by the reserved
// owner "@team". Two operations, and no others, put anything there or take it
// away:
//
//   shareMemory    — publish a COPY of one of the caller's own facts
//   unshareMemory  — withdraw a published record: its publisher, or an admin
//
// Everything else treats the team space as readable at most (see `shared` in
// db.ts): no pipeline run, no duplicate check and no maintenance pass reaches
// it. Episodes, goals and patterns are never published — they are one person's
// narrative, commitments and tripwires, not knowledge.

import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { db } from './db.js';
import { findNearDuplicate, storeMemory } from './store.js';
import { currentOwner, runAsOwner, TEAM_OWNER } from '../owner.js';
// `shownTo` here is the shown.log reader below, so the other one is renamed.
import { shownTo as shownToSession } from '../scope.js';
import { isGoalTagged, isPatternTagged, isPlainTag, oneLine, type MemoryOrigin, type MemoryTier } from '../types/memory.js';
import { createLogger } from '../logger.js';

const log = createLogger('team');

/** A refusal the caller should be told about, as opposed to a failure. */
export class TeamError extends Error {}

type Payload = Record<string, unknown>;

const payloadOf = (point: { payload?: Payload | null } | undefined): Payload => point?.payload ?? {};

const strings = (value: unknown): string[] =>
  (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

const shownLog = (): string => join(process.env.JARILO_HOME || join(homedir(), '.jarilo'), 'shown.log');

/** Past this size shown.log becomes shown.log.1, replacing the one before. */
const SHOWN_LOG_LIMIT = 5 * 1024 * 1024;

/** A rotation lock this old was left by a process that died holding it. */
const ROTATE_LOCK_STALE_MS = 60 * 1000;

/** Take the lock file, or a stale one in its place. False when another process holds it. */
function takeRotateLock(lock: string): boolean {
  const take = (): boolean => {
    try {
      writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  };
  if (take()) return true;
  if (!(Date.now() - statSync(lock).mtimeMs > ROTATE_LOCK_STALE_MS)) return false;
  rmSync(lock, { force: true });
  return take();
}

function rotateShownLog(file: string): void {
  try {
    if (!(statSync(file).size > SHOWN_LOG_LIMIT)) return;
    // Two processes that both saw a full log would rename twice, the second one
    // putting the new log of one line over everything just rotated.
    const lock = `${file}.lock`;
    if (!takeRotateLock(lock)) return;
    try {
      // Looked at again under the lock: it may have been rotated meanwhile.
      if (statSync(file).size > SHOWN_LOG_LIMIT) renameSync(file, `${file}.1`);
    } finally {
      rmSync(lock, { force: true });
    }
  } catch {
    // No log yet, or one that cannot be moved: the line is appended to what is there.
  }
}

/**
 * Note which team records a reader was just shown: one JSON line per showing —
 * who, when, where and the ids. Never content.
 *
 * A published record reaches other people. When one is withdrawn because it was
 * wrong, or worse, this is how its publisher or an admin finds out who has
 * already been told it. A reader's own memories are their own business and are
 * not logged.
 *
 * Never throws: a log must not be the reason memory is not shown.
 */
export function recordShown(ids: string[], where: 'injection' | 'search', project?: string): void {
  if (!ids.length) return;
  try {
    const file = shownLog();
    mkdirSync(join(file, '..'), { recursive: true });
    const line = { at: new Date().toISOString(), owner: currentOwner(), where, ...(project ? { project } : {}), ids };
    rotateShownLog(file);
    appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch {
    // Unwritable log, or no owner to name: the showing itself is what matters.
  }
}

/**
 * Every recorded showing of one team record, oldest first: what was rotated out,
 * then the current log.
 */
export function shownTo(id: string): Array<{ at: string; owner: string; where: string }> {
  const read = (file: string): string => {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  };
  const text = `${read(`${shownLog()}.1`)}\n${read(shownLog())}`;
  const out: Array<{ at: string; owner: string; where: string }> = [];
  for (const raw of text.split('\n')) {
    if (!raw.includes(id)) continue;
    try {
      const line = JSON.parse(raw) as { at?: unknown; owner?: unknown; where?: unknown; ids?: unknown };
      if (Array.isArray(line.ids) && line.ids.includes(id)) {
        out.push({ at: String(line.at ?? ''), owner: String(line.owner ?? ''), where: String(line.where ?? '') });
      }
    } catch {
      // A partial line from a write in progress.
    }
  }
  return out;
}

/** A record of the team space by id, or nothing. */
async function teamRecord(id: string) {
  return (await runAsOwner(TEAM_OWNER, () => db.retrieve({ ids: [id], with_payload: true })))[0];
}

/**
 * The team's copy of one of the caller's own memories — if there is one and it
 * really is theirs: the source points at it (`sharedAs`), and the copy points
 * back (`publishedFrom`) and names the caller as its publisher. Anything less
 * is not followed. A pointer is a payload field, and one field on a memory of
 * mine must not be enough to reach a record somebody else published.
 */
async function ownCopyOf(sourceId: string) {
  const [source] = await db.retrieve({ ids: [sourceId], with_payload: true });
  const sharedAs = payloadOf(source).sharedAs;
  if (typeof sharedAs !== 'string') return undefined;
  const copy = await teamRecord(sharedAs);
  const p = payloadOf(copy);
  return copy && p.publishedFrom === sourceId && p.publishedBy === currentOwner() ? copy : undefined;
}

/**
 * What happens to a memory happens to the team's copy of it.
 *
 *   external — the source turned out to have been saved after an outside read;
 *              the copy is the same text for more readers, and takes the mark
 *   withdraw — the source is being purged; the copy goes with it
 *
 * @returns how many copies were changed.
 */
export async function followPublished(sourceIds: string[], change: 'external' | 'withdraw'): Promise<number> {
  let changed = 0;
  for (const sourceId of sourceIds) {
    const copy = await ownCopyOf(sourceId);
    if (!copy) continue;
    const id = copy.id;
    if (change === 'external') {
      await runAsOwner(TEAM_OWNER, () => db.setPayload({ points: [id], payload: { origin: 'external' }, wait: true }));
    } else {
      await runAsOwner(TEAM_OWNER, () => db.delete({ points: [id], wait: true }));
    }
    changed++;
  }
  if (changed) log.info('published copies followed their sources', { change, copies: changed });
  return changed;
}

/**
 * The pipeline has learnt which session saved these memories. A copy published
 * before then names the id the model supplied, so it takes the real one too —
 * or a purge of that session would not find it once its source was gone.
 */
export async function setPublishedSession(sourceIds: string[], sessionId: string): Promise<void> {
  for (const sourceId of sourceIds) {
    const copy = await ownCopyOf(sourceId);
    if (!copy) continue;
    const id = copy.id;
    await runAsOwner(TEAM_OWNER, () => db.setPayload({ points: [id], payload: { publishedSession: sessionId }, wait: true }));
  }
}

/**
 * The team copies that go when records of one session are purged, among the
 * caller's own. Reads only: purge withdraws them.
 *
 *   ofSources — copies of the records being deleted, found the way
 *               followPublished() finds them
 *   ofSession — others that say they were published from that session
 *               (`publishedSession`) by the caller: the only trace left once the
 *               source is gone. With `externalOnly`, only the external ones.
 */
export async function copiesOfPurged(
  sourceIds: string[],
  session: { id: string; externalOnly: boolean },
): Promise<{ ofSources: string[]; ofSession: string[] }> {
  const ofSources: string[] = [];
  for (const sourceId of sourceIds) {
    const copy = await ownCopyOf(sourceId);
    if (copy) ofSources.push(String(copy.id));
  }

  const must = [
    { key: 'publishedSession', match: { value: session.id } },
    { key: 'publishedBy', match: { value: currentOwner() } },
    ...(session.externalOnly ? [{ key: 'origin', match: { value: 'external' } }] : []),
  ];
  const points = await runAsOwner(TEAM_OWNER, () =>
    db.scrollAll({ filter: { must }, with_payload: false, with_vector: false }));
  return { ofSources, ofSession: points.map((p) => String(p.id)).filter((id) => !ofSources.includes(id)) };
}

/**
 * Publish a copy of one of the caller's own facts.
 *
 * The copy carries who published it and which memory it came from; the
 * caller's memory stays private and gains only a pointer to the copy. The
 * conversation excerpt a memory may carry (`snippet`) is NOT copied: it is raw
 * session text, and the caller is sharing a fact, not their transcript.
 *
 * @returns `published` with the new record's id; `already` if this memory is
 *   already published; `exists` if the team space already says the same thing
 *   (nothing is added, and the existing record's id and publisher come back).
 * @throws TeamError when the memory is not the caller's, is superseded, or is
 *   an episode, a goal, a pattern or a state fact.
 */
export async function shareMemory(
  id: string,
): Promise<{ id: string; status: 'published' | 'already' | 'exists'; publishedBy: string }> {
  const publisher = currentOwner();
  if (publisher === TEAM_OWNER) throw new TeamError('the team space does not publish to itself');

  const [source] = await db.retrieve({ ids: [id], with_payload: true, with_vector: true });
  if (!source) throw new TeamError(`no memory of yours has the id ${id}`);
  const p = payloadOf(source);
  const tags = strings(p.tags);
  if (Number(p.confidence ?? 0) <= 0) throw new TeamError('that memory has been superseded; share the one that replaced it');
  if (p.kind === 'episode') throw new TeamError('an episode is the story of your session and stays yours; share a fact instead');
  if (isGoalTagged(tags) || isPatternTagged(tags)) throw new TeamError('goals and patterns are yours alone and are never shared');
  // How things stand stops being true by itself, and nothing prunes the team space.
  if (p.state === true) {
    throw new TeamError('that memory says how things stand right now and the team space is never pruned, so save what should be shared as a lasting fact and share that');
  }
  // A record of a private project is kept to that project's own sessions, and
  // the team space is every session there is. A released one may go: releasing
  // it was the decision that it can be seen anywhere.
  const [outside] = shownToSession(null, [{ tags }]);
  if (!outside) {
    throw new TeamError('that memory belongs to a private project; release it first (npm run scope -- release <id>)');
  }

  if (typeof p.sharedAs === 'string') {
    const existing = await teamRecord(p.sharedAs);
    if (existing) return { id: String(existing.id), status: 'already', publishedBy: publisher };
  }

  const vector = source.vector as number[];
  const twin = await runAsOwner(TEAM_OWNER, () => findNearDuplicate(vector));
  if (twin) return { id: twin.memory.id, status: 'exists', publishedBy: twin.memory.publishedBy ?? 'someone' };

  // The team space is outside every project. The copy of a released record names
  // no private project — and so is not hidden from everyone outside it, which is
  // what the project's tag without the release on it would make it: `outside`
  // is the record as a session of no project is shown it.
  const copy = await runAsOwner(TEAM_OWNER, () => storeMemory({
    // One line, and only tags that are plainly tags: a published record is
    // shown to other people under one mark, and must not be able to look like
    // more than one entry. Rendering flattens too; this is the stored half.
    content: oneLine(String(p.content ?? '')),
    tier: (p.tier as MemoryTier | undefined) ?? 'mid',
    tags: outside.tags.filter(isPlainTag),
    // Not the publisher's session id. Nothing that reads the copy needs it, and
    // a session id is what addresses that person's pending transcript. It is
    // kept below as `publishedSession`, which no reader is ever shown.
    sessionId: 'published',
    importance: typeof p.importance === 'number' ? p.importance : undefined,
    embedding: vector,
    origin: (p.origin as MemoryOrigin | null | undefined) ?? undefined,
    temporalRef: typeof p.temporalRef === 'string' ? p.temporalRef : undefined,
    extraPayload: {
      publishedBy: publisher,
      publishedFrom: String(source.id),
      publishedAt: new Date().toISOString(),
      // So that a purge of that session finds this copy after its source has
      // been pruned. Not part of Memory, so no rendering can carry it.
      ...(typeof p.sessionId === 'string' && p.sessionId ? { publishedSession: p.sessionId } : {}),
    },
  }));
  await db.setPayload({ points: [source.id], payload: { sharedAs: copy.id }, wait: true });

  log.info('memory published to the team space', { id: copy.id, from: String(source.id), publishedBy: publisher });
  return { id: copy.id, status: 'published', publishedBy: publisher };
}

/**
 * Withdraw a record from the team space.
 *
 * @param id - The team record's id, or the id of the caller's own memory it
 *   was published from.
 * @param caller.assertMayChange - Asked, of someone who is not an admin, about
 *   the memory the record was published from: withdrawing changes it. It throws
 *   to refuse, and nothing is withdrawn.
 * @throws TeamError when nothing answers to the id, or the caller is neither
 *   the publisher nor an admin.
 */
export async function unshareMemory(
  id: string,
  caller: { admin: boolean; assertMayChange?: (sourceId: string) => Promise<void> },
): Promise<{ id: string; publishedBy: string }> {
  const me = currentOwner();

  let record = await teamRecord(id);
  if (!record) {
    const [mine] = await db.retrieve({ ids: [id], with_payload: true });
    const sharedAs = payloadOf(mine).sharedAs;
    if (typeof sharedAs === 'string') record = await teamRecord(sharedAs);
  }
  if (!record) throw new TeamError(`nothing in the team space answers to the id ${id}`);

  const p = payloadOf(record);
  const publishedBy = typeof p.publishedBy === 'string' ? p.publishedBy : '';
  if (publishedBy !== me && !caller.admin) {
    throw new TeamError(`${publishedBy || 'someone else'} published that; only they or an admin can withdraw it`);
  }

  if (!caller.admin && typeof p.publishedFrom === 'string') await caller.assertMayChange?.(p.publishedFrom);

  const teamId = record.id;
  await runAsOwner(TEAM_OWNER, () => db.delete({ points: [teamId], wait: true }));
  // The publisher's own memory stops saying it is shared. For an admin
  // withdrawing someone else's record this changes nothing: that id is not theirs.
  if (typeof p.publishedFrom === 'string') {
    await db.setPayload({ points: [p.publishedFrom], payload: { sharedAs: null }, wait: true });
  }

  log.info('memory withdrawn from the team space', { id: String(teamId), publishedBy, by: me });
  return { id: String(teamId), publishedBy };
}
