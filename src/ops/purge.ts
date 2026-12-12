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
//
// The case this exists for: a session read something hostile — a page, a
// ticket, a pasted document — and by the time anyone notices, the capture
// pipeline has turned it into memories that every later session is handed.
// Every pipeline-written memory carries the session it came from, and so does
// every memory_save the pipeline attributed, so "what did that session leave
// behind" is one filter.
//
// Without --delete this only lists. Goals and patterns are never deleted here:
// they have their own tools, and a purge that silently dropped a goal would be
// worse than the thing it was cleaning up.

import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMain } from '../is-main.js';
import { db } from '../memory/db.js';
import { isGoalTagged, isPatternTagged, oneLine, type MemoryOrigin } from '../types/memory.js';
import { isValidOwner, runAsOwner } from '../owner.js';
import { followPublished } from '../memory/team.js';
import { strictWhenShared } from '../identity.js';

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

/**
 * Delete what a session left: everything, or only what came from outside content.
 *
 * What a deleted memory had replaced comes back — "as if the session had not
 * happened" — but only when the deleted memory was itself still believed. If it
 * had already been replaced by something later, that later memory stands and
 * nothing is revived behind its back.
 *
 * Not undone: a memory the session invalidated without replacing it (an
 * arbitration DELETE). Nothing records which session did that.
 */
export async function purgeSession(
  sessionId: string,
  opts: { externalOnly?: boolean } = {},
): Promise<{ deleted: number; restored: number; kept: number; withdrawn: number }> {
  const all = await memoriesOfSession(sessionId);
  const doomed = all.filter((m) => !m.protected && (!opts.externalOnly || m.origin === 'external'));
  if (!doomed.length) return { deleted: 0, restored: 0, kept: all.length, withdrawn: 0 };

  const doomedIds = new Set(doomed.map((m) => m.id));
  const replaced = [...new Set(doomed.filter((m) => m.active).flatMap((m) => m.supersedes))]
    .filter((id) => !doomedIds.has(id));

  let restored = 0;
  if (replaced.length) {
    const targets = await db.retrieve({ ids: replaced, with_payload: true });
    const dormant = targets
      .filter((p) => Number((p.payload as Record<string, unknown> | null | undefined)?.confidence ?? 0) === 0)
      .map((p) => p.id);
    if (dormant.length) {
      await db.setPayload({ points: dormant, payload: { confidence: 0.8, invalidatedAt: null }, wait: true });
      restored = dormant.length;
    }
  }

  // What a purged memory had published goes with it: the team's copy is the
  // same text shown to more people, and a search by session does not find it.
  const withdrawn = await followPublished([...doomedIds], 'withdraw');

  await db.delete({ points: [...doomedIds], wait: true });
  logLine(`purge session=${sessionId} deleted=${doomed.length} restored=${restored} external_only=${opts.externalOnly ? 1 : 0} withdrawn=${withdrawn}`);
  return { deleted: doomed.length, restored, kept: all.length - doomed.length, withdrawn };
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
  // In a store several people share, the operator names whose records to act on.
  const scoped = <T>(fn: () => Promise<T>): Promise<T> => (owner ? runAsOwner(owner, fn) : fn());

  if (!sessionId) {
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
    if (!memories.length) {
      console.log(`Session ${sessionId} left nothing in memory.`);
    } else {
      const external = memories.filter((m) => m.origin === 'external').length;
      console.log(`Session ${sessionId} left ${memories.length} record(s), ${external} of them from outside content:\n`);
      for (const memory of memories) console.log(describe(memory));
      console.log('\nNothing was changed. Add --delete to remove them, and --external-only to remove only the external ones.');
      if (memories.some((m) => m.protected)) console.log('Lines marked "kept" are goals or patterns: a purge never deletes those.');
    }
  } else {
    const result = await scoped(() => purgeSession(sessionId, { externalOnly }));
    console.log(`Deleted ${result.deleted} record(s) of session ${sessionId}${externalOnly ? ' (external only)' : ''}; `
      + `${result.restored} memory(ies) they had replaced are active again; ${result.kept} record(s) of that session remain.`);
    if (result.withdrawn) console.log(`${result.withdrawn} of them had been published: the team's copy was withdrawn too.`);
  }
  process.exit(0);
}
