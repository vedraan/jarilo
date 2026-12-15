// ─── Purge by session ───────────────────────────────────────────────
// Remove what one session left in memory.
//
//   npm run purge                                 sessions that left external memories, newest first
//   npm run purge -- --session <id>               what that session left (nothing is changed)
//   npm run purge -- --session <id> --delete      delete it
//   npm run purge -- --session <id> --delete --external-only
//                                                 delete only what came from outside content
//   npm run purge -- --owner <id> ...             the same, for one person's records, in a
//                                                 store several people share
//   npm run purge -- --owner <id> --all           everything that owner has (nothing is changed)
//   npm run purge -- --owner <id> --all --delete  remove that owner whole
//
// The case this exists for: a session read something hostile — a page, a
// ticket, a pasted document — and by the time anyone notices, the capture
// pipeline has turned it into memories that every later session is handed.
// Every pipeline-written memory carries the session it came from, and so does
// every memory_save the pipeline attributed, so "what did that session leave
// behind" is one filter.
//
// Without --delete this only lists. A purge by session never deletes goals or
// patterns: they have their own tools, and a purge that silently dropped a goal
// would be worse than the thing it was cleaning up. --all is the other case —
// somebody is being removed, and nothing of theirs stays.

import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isMain } from '../is-main.js';
import { db } from '../memory/db.js';
import { isGoalTagged, isPatternTagged, oneLine, type MemoryOrigin } from '../types/memory.js';
import { configuredOwner, currentOwner, isValidOwner, runAsOwner, TEAM_OWNER } from '../owner.js';
import { copiesOfPurged, followPublished, unshareMemory } from '../memory/team.js';
import { loadUsers, strictWhenShared } from '../identity.js';
import { claimIsLive } from '../pipeline/extract.js';
import { FILE_KEY_PREFIX } from '../mcp/gateway-ingest.js';
import { getIncomingLinks, getOutgoingLinks, getRedis, LINK_IN_PREFIX, LINK_OUT_PREFIX, LINK_PREFIX, PREFIX as CACHE_PREFIX } from '../cache/redis.js';

export interface SessionMemory {
  id: string;
  kind: string;
  origin?: MemoryOrigin;
  tier: string;
  content: string;
  createdAt: string;
  /** Still believed (confidence > 0), as opposed to superseded or invalidated. */
  active: boolean;
  /** Ids this memory replaced when it was stored. */
  supersedes: string[];
  /** A goal or a pattern: listed, never deleted by a purge. */
  protected: boolean;
}

type Point = { id: string | number; payload?: Record<string, unknown> | null };

function toSessionMemory(point: Point): SessionMemory {
  const payload = point.payload ?? {};
  const strings = (value: unknown): string[] =>
    (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  const tags = strings(payload.tags);
  return {
    id: String(point.id),
    kind: typeof payload.kind === 'string' ? payload.kind : 'fact',
    origin: (payload.origin as MemoryOrigin | null | undefined) ?? undefined,
    tier: String(payload.tier ?? ''),
    content: String(payload.content ?? ''),
    createdAt: String(payload.createdAt ?? ''),
    active: Number(payload.confidence ?? 0) > 0,
    supersedes: strings(payload.supersedes),
    protected: isGoalTagged(tags) || isPatternTagged(tags),
  };
}

/** Every record the current owner has, or the ones matching `must`. Paged. */
async function scrollAll(must?: Array<Record<string, unknown>>): Promise<Point[]> {
  const out: Point[] = [];
  let offset: string | number | undefined;
  for (;;) {
    const page = await db.scroll({
      ...(must ? { filter: { must } } : {}),
      with_payload: true,
      with_vector: false,
      limit: 200,
      offset,
    });
    out.push(...(page.points as Point[]));
    offset = page.next_page_offset as string | number | undefined;
    if (!offset || !page.points.length) break;
  }
  return out;
}

/** What a session left behind, oldest first: its facts, its episode, what it saved through tools. */
export async function memoriesOfSession(sessionId: string): Promise<SessionMemory[]> {
  const points = await scrollAll([{ key: 'sessionId', match: { value: sessionId } }]);
  return points.map(toSessionMemory).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Sessions that left at least one external memory, newest first. */
export async function sessionsWithExternal(limit = 20): Promise<Array<{ sessionId: string; newest: string; external: number; total: number }>> {
  const sessions = new Map<string, { sessionId: string; newest: string; external: number; total: number }>();
  for (const point of await scrollAll()) {
    const sessionId = typeof point.payload?.sessionId === 'string' ? point.payload.sessionId : '';
    if (!sessionId) continue;
    const memory = toSessionMemory(point);
    const entry = sessions.get(sessionId) ?? { sessionId, newest: '', external: 0, total: 0 };
    entry.total++;
    if (memory.origin === 'external') entry.external++;
    if (memory.createdAt > entry.newest) entry.newest = memory.createdAt;
    sessions.set(sessionId, entry);
  }
  return [...sessions.values()]
    .filter((entry) => entry.external > 0)
    .sort((a, b) => b.newest.localeCompare(a.newest))
    .slice(0, limit);
}

/** One line in the operator-facing pipeline log. Counts only, never content. Never throws. */
function logLine(line: string): void {
  try {
    const home = process.env.JARILO_HOME || join(homedir(), '.jarilo');
    mkdirSync(home, { recursive: true });
    appendFileSync(join(home, 'pipeline.log'), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // The log is a record of the purge, not a condition of it.
  }
}

/** Which of a session's records a purge deletes. */
function doomedBy(memories: SessionMemory[], externalOnly: boolean): SessionMemory[] {
  return memories.filter((m) => !m.protected && (!externalOnly || m.origin === 'external'));
}

/** A record a purge brings back, and the confidence it gets. */
interface Restorable {
  id: string | number;
  confidence: number;
}

/**
 * What a purge of this session brings back, from two sources:
 *
 *   - what a deleted memory had replaced (the replacement's `supersedes` says so);
 *   - what a DELETE verdict of that session's runs retired (`invalidatedBy`),
 *     with the confidence it had. A record some memory replaced as well is left
 *     to the first rule, whether or not that memory is being deleted.
 *
 * With `externalOnly`, the second takes external records only: a verdict may
 * retire one only when it came from outside content, and may retire nothing else.
 */
async function restorableBy(sessionId: string, doomed: SessionMemory[], externalOnly: boolean): Promise<Restorable[]> {
  const doomedIds = new Set(doomed.map((m) => m.id));
  const back = new Map<string, Restorable>();

  const replaced = [...new Set(doomed.filter((m) => m.active).flatMap((m) => m.supersedes))]
    .filter((id) => !doomedIds.has(id));
  if (replaced.length) {
    for (const point of await db.retrieve({ ids: replaced, with_payload: true })) {
      const p = (point.payload ?? {}) as Record<string, unknown>;
      if (Number(p.confidence ?? 0) !== 0) continue;
      const before = p.invalidatedBy === sessionId ? Number(p.invalidatedConfidence) : NaN;
      back.set(String(point.id), { id: point.id, confidence: before > 0 ? before : 0.8 });
    }
  }

  // Not what a memory that survives this purge had replaced as well: it stays retired.
  if (back.size) {
    const holders = await scrollAll([{ key: 'supersedes', match: { any: [...back.keys()] } }]);
    for (const holder of holders.map(toSessionMemory)) {
      if (!doomedIds.has(holder.id)) for (const id of holder.supersedes) back.delete(id);
    }
  }

  const retired = (await scrollAll([{ key: 'invalidatedBy', match: { value: sessionId } }])).filter((point) => {
    const record = toSessionMemory(point);
    return !record.active && !record.protected && !doomedIds.has(record.id)
      && (!externalOnly || record.origin === 'external');
  });
  if (retired.length) {
    const superseded = new Set((await scrollAll([{ key: 'supersedes', match: { any: retired.map((p) => String(p.id)) } }]))
      .flatMap((point) => toSessionMemory(point).supersedes));
    for (const point of retired) {
      if (superseded.has(String(point.id))) continue;
      const before = Number(point.payload?.invalidatedConfidence);
      back.set(String(point.id), { id: point.id, confidence: before > 0 ? before : 0.8 });
    }
  }
  return [...back.values()];
}

/**
 * How many records a purge of this session would bring back. Reads only: what
 * the listing without --delete says.
 */
export async function restorableCount(sessionId: string, opts: { externalOnly?: boolean } = {}): Promise<number> {
  const externalOnly = opts.externalOnly === true;
  return (await restorableBy(sessionId, doomedBy(await memoriesOfSession(sessionId), externalOnly), externalOnly)).length;
}

/**
 * Delete what a session left: everything, or only what came from outside content.
 *
 * What a deleted memory had replaced comes back — "as if the session had not
 * happened" — but only when the deleted memory was itself still believed. If it
 * had already been replaced by something later, that later memory stands and
 * nothing is revived behind its back.
 *
 * So does what the session's DELETE verdicts retired without replacing. One
 * retired before verdicts recorded their session stays as it is.
 */
export async function purgeSession(
  sessionId: string,
  opts: { externalOnly?: boolean } = {},
): Promise<{
  deleted: number;
  restored: number;
  kept: number;
  /** Team copies withdrawn, and their ids. */
  withdrawn: number;
  withdrawnIds: string[];
  /** How many of those were found by the session alone, not from a record deleted here. */
  withdrawnBySession: number;
}> {
  assertPurgeableSession(sessionId, currentOwner());
  const all = await memoriesOfSession(sessionId);
  const externalOnly = opts.externalOnly === true;
  const doomed = doomedBy(all, externalOnly);
  // Before anything is deleted: a copy is followed from its source.
  const copies = await copiesOfPurged(doomed.map((m) => m.id), { id: sessionId, externalOnly });
  const withdrawnIds = [...copies.ofSources, ...copies.ofSession];
  const back = await restorableBy(sessionId, doomed, externalOnly);
  if (!doomed.length && !withdrawnIds.length && !back.length) {
    return { deleted: 0, restored: 0, kept: all.length, withdrawn: 0, withdrawnIds, withdrawnBySession: 0 };
  }

  const doomedIds = new Set(doomed.map((m) => m.id));
  for (const confidence of new Set(back.map((r) => r.confidence))) {
    await db.setPayload({
      points: back.filter((r) => r.confidence === confidence).map((r) => r.id),
      payload: { confidence, invalidatedAt: null, invalidatedBy: null, invalidatedConfidence: null },
      wait: true,
    });
  }
  const restored = back.length;

  // What a purged memory had published goes with it: the team's copy is the
  // same text shown to more people, and a search by session does not find it.
  // A copy whose source is already gone is found by the session it names.
  await followPublished([...doomedIds], 'withdraw');
  for (const id of copies.ofSession) await unshareMemory(id, { admin: false });
  const withdrawn = withdrawnIds.length;

  // Their cached copies and links, and those of the withdrawn team copies.
  // Before the records, so a run that stops half way can be run again.
  await removeTraces([...doomedIds, ...withdrawnIds]);

  await db.delete({ points: [...doomedIds], wait: true });
  logLine(`purge session=${sessionId} deleted=${doomed.length} restored=${restored} external_only=${externalOnly ? 1 : 0} withdrawn=${withdrawn}`);
  return {
    deleted: doomed.length, restored, kept: all.length - doomed.length,
    withdrawn, withdrawnIds, withdrawnBySession: copies.ofSession.length,
  };
}

// ── Removing an owner whole ─────────────────────────────────────────

/** A removal that is refused, with the reason the operator is told. */
export class PurgeRefusal extends Error {}

/**
 * Every record of the team space carries the session id `published`, so a purge
 * by session there would take the whole space with it.
 */
function assertPurgeableSession(sessionId: string | undefined, owner: string | undefined): void {
  if (owner === TEAM_OWNER || sessionId === 'published') {
    throw new PurgeRefusal(`${TEAM_OWNER} is the team space, and every record in it carries the session id "published": `
      + 'it is not purged by session. Withdraw a record with: npm run team -- withdraw <id>. Nothing was changed.');
  }
}

export interface OwnerPurge {
  facts: number;
  episodes: number;
  goals: number;
  patterns: number;
  /** Ids of the team copies this owner published. */
  publications: string[];
  /** Associative links removed; 0 when nothing was deleted. */
  links: number;
  /** This owner's sessions still waiting in the capture queue. */
  queued: number;
}

function assertRemovable(owner: string): void {
  if (owner === TEAM_OWNER) {
    throw new PurgeRefusal(`${TEAM_OWNER} is the team space, not a person: it is not removed whole. `
      + 'Withdraw a record with: npm run team -- withdraw <id>');
  }
  if (owner === configuredOwner()) {
    throw new PurgeRefusal(`"${owner}" is the owner this installation itself runs as: `
      + "the operator's own memory is not removed by a flag. Nothing was changed.");
  }
  if (loadUsers().some((user) => user.id === owner)) {
    throw new PurgeRefusal(`"${owner}" still has a token on record. Revoke it first: npm run user -- revoke ${owner}`);
  }
}

/** The links into and out of these records, and their cached copies. Returns how many links there were. */
async function removeTraces(ids: string[]): Promise<number> {
  const redis = getRedis();
  const links = new Set<string>();
  for (const id of ids) {
    for (const link of [...await getOutgoingLinks(id), ...await getIncomingLinks(id)]) {
      await redis.pipeline()
        .del(`${LINK_PREFIX}${link.id}`)
        .zrem(`${LINK_OUT_PREFIX}${link.sourceId}`, link.id)
        .zrem(`${LINK_IN_PREFIX}${link.targetId}`, link.id)
        .exec();
      links.add(link.id);
    }
    await redis.del(`${LINK_OUT_PREFIX}${id}`, `${LINK_IN_PREFIX}${id}`, `${CACHE_PREFIX}${id}`);
  }
  return links.size;
}

/**
 * The queue entries waiting for one owner, and those set aside in queue/failed/
 * — which --requeue would run again — each with the uploaded transcript it
 * names. Only a transcript directly under `ingest/` is returned: a host
 * session's entry names Claude Code's own file, which is not ours to delete.
 * An entry with no owner is the configured owner's, who is never removed.
 */
function queuedFor(owner: string): Array<{ entry: string; claim: string; upload?: string; state?: string }> {
  const home = process.env.JARILO_HOME || join(homedir(), '.jarilo');
  const queueDir = join(home, 'queue');
  const ingestDir = resolve(home, 'ingest');
  const entries = [queueDir, join(queueDir, 'failed')].flatMap((dir) => {
    try {
      return readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => join(dir, name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  });
  const found: Array<{ entry: string; claim: string; upload?: string; state?: string }> = [];
  for (const entry of entries) {
    let parsed: { owner?: unknown; transcriptPath?: unknown } | null;
    try {
      parsed = JSON.parse(readFileSync(entry, 'utf8')) as typeof parsed;
    } catch {
      continue; // Unreadable or already gone: it names nobody, and the sweep drops it.
    }
    if (parsed?.owner !== owner) continue;
    const path = typeof parsed.transcriptPath === 'string' ? resolve(parsed.transcriptPath) : '';
    // A run claims its session in queue/, whichever directory the entry is in.
    const name = basename(entry, '.json');
    const claim = join(queueDir, `${name}.claim`);
    // The state file is named like the entry. Only one named by a key is this
    // owner's alone: under a bare session id it may be the operator's.
    const state = name.startsWith(FILE_KEY_PREFIX) ? join(home, 'state', `${name}.json`) : undefined;
    found.push({
      entry, claim, ...(path && dirname(path) === ingestDir ? { upload: path } : {}), ...(state ? { state } : {}),
    });
  }
  return found;
}

/**
 * Everything one owner has — every record of every kind, their links, what
 * they published to the team space, and their sessions still in the capture
 * queue. Counted; with `delete`, removed as well.
 * What the removed records had superseded is not restored: it goes too.
 *
 * @throws PurgeRefusal for the configured owner, the team space, and an owner
 *   who still has a token on record, and — with `delete` — while a run holds one
 *   of this owner's queued sessions. Nothing is changed.
 */
export async function purgeOwner(owner: string, opts: { delete?: boolean } = {}): Promise<OwnerPurge> {
  assertRemovable(owner);

  // The owner is named in the filter as well as being the scope: on a
  // single-user install a scope also lets through records that have no owner
  // yet, and those are the operator's.
  const records = await runAsOwner(owner, () => db.scrollAll({
    filter: { must: [{ key: 'owner', match: { value: owner } }] },
    with_payload: ['kind', 'tags'],
    with_vector: false,
    limit: 200,
  }));
  const published = await runAsOwner(TEAM_OWNER, () => db.scrollAll({
    filter: { must: [{ key: 'publishedBy', match: { value: owner } }] },
    with_payload: false,
    with_vector: false,
    limit: 200,
  }));

  const waiting = queuedFor(owner);
  const result: OwnerPurge = {
    facts: 0, episodes: 0, goals: 0, patterns: 0, publications: published.map((p) => String(p.id)), links: 0,
    queued: waiting.length,
  };
  for (const point of records) {
    const tags = (point.payload?.tags ?? []) as string[];
    if (point.payload?.kind === 'episode') result.episodes++;
    else if (isPatternTagged(tags)) result.patterns++;
    else if (isGoalTagged(tags)) result.goals++;
    else result.facts++;
  }
  if (!opts.delete) return result;
  // A run in progress would store under this owner again after the removal.
  if (waiting.some(({ claim }) => claimIsLive(claim))) {
    throw new PurgeRefusal(`A run is processing a queued session of "${owner}" right now. `
      + 'Try again when that run has finished. Nothing was changed.');
  }

  // The queue first: a sweep that ran meanwhile would store these sessions
  // under the removed id again.
  for (const { entry, upload, state } of waiting) {
    if (upload) rmSync(upload, { force: true });
    if (state) rmSync(state, { force: true });
    rmSync(entry, { force: true });
  }

  // Links and cache first, the records last: a run that stops half way can
  // still find, by the records, what is left to do.
  const ids = records.map((point) => point.id);
  result.links = await removeTraces([...ids.map(String), ...result.publications]);
  await runAsOwner(owner, async () => {
    for (const id of result.publications) await unshareMemory(id, { admin: false });
    for (let at = 0; at < ids.length; at += 200) await db.delete({ points: ids.slice(at, at + 200), wait: true });
  });

  logLine(`purge owner=${owner} all=1 facts=${result.facts} episodes=${result.episodes} goals=${result.goals} `
    + `patterns=${result.patterns} links=${result.links} withdrawn=${result.publications.length} queued=${result.queued}`);
  return result;
}

function describe(memory: SessionMemory): string {
  const what = memory.protected ? 'kept' : memory.kind === 'episode' ? 'episode' : (memory.origin ?? 'no origin');
  // One line and no control characters: stored text, on the operator's terminal.
  const flat = oneLine(memory.content);
  const text = flat.length > 100 ? `${flat.slice(0, 100)}…` : flat;
  return `  ${what.padEnd(9)} ${memory.tier.padEnd(5)} ${memory.createdAt.slice(0, 10)}  ${memory.active ? '' : '(superseded) '}${text}`;
}

// Only when run as a script — importing this module must change nothing.
if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--session');
  const sessionId = at === -1 ? undefined : args[at + 1];
  const externalOnly = args.includes('--external-only');
  const ownerAt = args.indexOf('--owner');
  const owner = ownerAt === -1 ? undefined : args[ownerAt + 1];

  if (at !== -1 && !sessionId) {
    console.error('--session needs a session id');
    process.exit(2);
  }
  if (ownerAt !== -1 && !isValidOwner(owner)) {
    console.error('--owner needs an owner id');
    process.exit(2);
  }
  // Decided from the users on record, not only from the environment: this
  // command is typed by hand, in a shell where nobody set the variable.
  strictWhenShared();
  if (!owner && process.env.JARILO_REQUIRE_OWNER_CONTEXT === '1') {
    console.error('This store is shared by several people: say whose records with --owner <id>.');
    process.exit(2);
  }
  // Said before anything is read: the listing of such a session is refused too.
  if (!args.includes('--all')) {
    try {
      assertPurgeableSession(sessionId, owner);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }
  // In a store several people share, the operator names whose records to act on.
  const scoped = <T>(fn: () => Promise<T>): Promise<T> => (owner ? runAsOwner(owner, fn) : fn());
  const everything = args.includes('--all');
  // Refused rather than ignored: a flag that narrows a purge must not be passed
  // over by the command that removes the most.
  if (everything && (!owner || sessionId || externalOnly)) {
    console.error('--all goes with --owner <id>, and with --delete to remove; not with --session or --external-only');
    process.exit(2);
  }

  if (everything && owner) {
    const remove = args.includes('--delete');
    try {
      const found = await purgeOwner(owner, { delete: remove });
      console.log(remove ? `Removed everything of ${owner}:` : `Owner ${owner} has:`);
      console.log(`  facts     ${found.facts}`);
      console.log(`  episodes  ${found.episodes}`);
      console.log(`  goals     ${found.goals}`);
      console.log(`  patterns  ${found.patterns}`);
      console.log(`  queued    ${found.queued}`);
      if (remove) {
        console.log(`  links     ${found.links}`);
        console.log(`${found.publications.length} publication(s) withdrawn from the team space.`);
        for (const id of found.publications) console.log(`  ${id}`);
      } else {
        console.log(`${found.publications.length} publication(s) in the team space.`);
        console.log('\nNothing was changed. Add --delete to remove all of it.');
      }
      console.log('State files and already processed uploads are keyed by session id only and are left alone; the sweep prunes them.');
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  } else if (!sessionId) {
    const sessions = await scoped(() => sessionsWithExternal());
    if (!sessions.length) {
      console.log('No session has left a memory drawn from outside content.');
    } else {
      console.log('Sessions that left memories drawn from outside content, newest first:\n');
      for (const s of sessions) {
        console.log(`  ${s.newest.slice(0, 16).replace('T', ' ')}  ${s.sessionId}  ${s.external} external of ${s.total}`);
      }
      console.log('\nnpm run purge -- --session <id>   shows what one of them left. Nothing is changed without --delete.');
    }
  } else if (!args.includes('--delete')) {
    const memories = await scoped(() => memoriesOfSession(sessionId));
    const copies = await scoped(() => copiesOfPurged(
      doomedBy(memories, externalOnly).map((m) => m.id), { id: sessionId, externalOnly }));
    const published = [...copies.ofSources, ...copies.ofSession];
    const back = await scoped(() => restorableCount(sessionId, { externalOnly }));
    if (!memories.length) {
      console.log(back ? `Session ${sessionId} left no record of its own.` : `Session ${sessionId} left nothing in memory.`);
    } else {
      const external = memories.filter((m) => m.origin === 'external').length;
      console.log(`Session ${sessionId} left ${memories.length} record(s), ${external} of them from outside content:\n`);
      for (const memory of memories) console.log(describe(memory));
      console.log('\nNothing was changed. Add --delete to remove them, and --external-only to remove only the external ones.');
      if (memories.some((m) => m.protected)) console.log('Lines marked "kept" are goals or patterns: a purge never deletes those.');
    }
    if (back) console.log(`\nWith --delete, ${back} memory(ies) that session had replaced or deleted would be active again.`);
    if (published.length) {
      console.log(`\nWith --delete, ${published.length} team copy(ies) published from this session would be withdrawn:`);
      for (const id of published) console.log(`  ${id}`);
    }
  } else {
    const result = await scoped(() => purgeSession(sessionId, { externalOnly }));
    console.log(`Deleted ${result.deleted} record(s) of session ${sessionId}${externalOnly ? ' (external only)' : ''}; `
      + `${result.restored} memory(ies) it had replaced or deleted are active again; ${result.kept} record(s) of that session remain.`);
    const ofDeleted = result.withdrawn - result.withdrawnBySession;
    if (ofDeleted) console.log(`${ofDeleted} of them had been published: the team's copy was withdrawn too.`);
    if (result.withdrawnBySession) {
      console.log(`${result.withdrawnBySession} more team copy(ies) published from that session, of no record deleted here, were withdrawn.`);
    }
    if (result.withdrawn) {
      console.log('Withdrawn team copies:');
      for (const id of result.withdrawnIds) console.log(`  ${id}`);
    }
  }
  process.exit(0);
}
