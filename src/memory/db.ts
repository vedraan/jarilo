// ─── The owner-scoped door to the vector store ──────────────────────
// Every read and write of POINTS goes through `db`. It exists so that the owner
// filter is applied in one place instead of being remembered at thirty:
//
//   - a read (query, scroll, count, retrieve) only ever sees the current
//     owner's records — the condition is part of the store query, not a filter
//     over its results;
//   - a write (upsert) is stamped with the current owner, whatever the payload
//     claimed;
//   - an id-addressed change (setPayload, delete, updateVectors) first asks which
//     of the named ids are the caller's and then changes only those, so naming
//     someone else's record changes nothing. Ask-then-change rather than one
//     filtered update, because Qdrant 1.17.0 (fixed in 1.17.1) cannot read back
//     an update whose FILTER selects points with `has_id`: the write-ahead-log
//     entry does not deserialize, and a snapshot taken afterwards cannot be
//     restored (measured 2026-12-11; the restore drill found it). Ids in
//     `points` are safe.
//
// Who "the current owner" is comes from src/owner.ts and nowhere else.
//
// Two modes, decided by JARILO_REQUIRE_OWNER_CONTEXT:
//   - unset (one user, one machine): a record with no owner yet is the owner's.
//     Everything stored before owners existed stays visible, and adoptUnowned()
//     stamps it in the background.
//   - "1" (several owners behind one process): a record with no owner belongs to
//     nobody and is never returned.

import { QdrantClient } from '@qdrant/js-client-rest';
import { currentOwner, isValidOwner, TEAM_OWNER } from '../owner.js';
import { qdrantClientOptions, withStoreAuthErrors } from '../store-credentials.js';

export const QDRANT_URL = process.env.QDRANT_URL ?? 'http://localhost:6333';
export const COLLECTION = process.env.QDRANT_COLLECTION ?? 'jarilo_memories';

/**
 * A pooled keep-alive connection the server closed while it sat idle.
 *
 * Not "the store is down": a refused connection (ECONNREFUSED) fails the same
 * way a second time and is reported as it is.
 */
export function isDroppedSocket(err: unknown): boolean {
  const cause = (err as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  const code = String(cause?.code ?? (err as { code?: unknown } | null)?.code ?? '');
  if (code === 'UND_ERR_SOCKET' || code === 'ECONNRESET' || code === 'EPIPE') return true;
  const text = `${err instanceof Error ? err.message : ''} ${String(cause?.message ?? '')}`;
  return /other side closed|socket hang up/i.test(text);
}

/**
 * Wrap a client so that a call which failed on a dropped socket is made once
 * more. The vector store closes connections that sat idle in the pool, and the
 * request that next reuses one fails though nothing is wrong on either side.
 *
 * One retry, for that one cause. Everything sent through this client can be
 * repeated safely: reads, and writes that name their ids or their filter.
 */
export function withSocketRetry<T extends object>(target: T): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value: unknown = Reflect.get(obj, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const call = (): unknown => (value as (...a: unknown[]) => unknown).apply(obj, args);
        const result = call();
        if (!(result instanceof Promise)) return result;
        return result.catch((err: unknown) => {
          if (!isDroppedSocket(err)) throw err;
          return call();
        });
      };
    },
  });
}

let client: QdrantClient | null = null;

/**
 * The raw client, for collection ADMINISTRATION only: creating the collection
 * and its indexes, collection-wide counts, snapshots. Anything that reads or
 * writes points uses `db`, or it bypasses the owner filter.
 */
export function rawQdrant(): QdrantClient {
  if (!client) client = withStoreAuthErrors(withSocketRetry(new QdrantClient(qdrantClientOptions(QDRANT_URL))), 'qdrant');
  return client;
}

type ScrollArgs = NonNullable<Parameters<QdrantClient['scroll']>[1]>;
type ScrollPage = Awaited<ReturnType<QdrantClient['scroll']>>;
type QueryArgs = Parameters<QdrantClient['query']>[1];
type CountArgs = NonNullable<Parameters<QdrantClient['count']>[1]>;
export type Filter = NonNullable<ScrollArgs['filter']>;
type PointId = string | number;

function asArray<T>(value: T | T[] | null | undefined): T[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** Several owners share this store, so a record without an owner is nobody's. */
function strict(): boolean {
  return process.env.JARILO_REQUIRE_OWNER_CONTEXT === '1';
}

/**
 * "Mine" — and, on a single-user install, "or not yet anyone's". With `shared`,
 * also the team space: records anyone may READ. No write passes it, so a team
 * record stays out of reach of everything that changes or deletes by id.
 */
function ownerClause(shared = false): Filter {
  const owner = currentOwner();
  const mine = { key: 'owner', match: { value: owner } };
  const team = { key: 'owner', match: { value: TEAM_OWNER } };
  if (strict()) return shared ? { should: [mine, team] } : { must: [mine] };
  // "Not yet anyone's" is the single user's, never a reserved owner's. A process
  // acting as `@team` outside strict mode — the operator's team command,
  // publishing on a single-user install — must not be shown, or be able to
  // delete, a record that merely has no owner yet.
  const unowned = owner.startsWith('@') ? [] : [{ is_empty: { key: 'owner' } }];
  return { should: [mine, ...unowned, ...(shared ? [team] : [])] };
}

/** `filter`, narrowed to the current owner's records — and, with `shared`, the team space. */
export function ownedFilter(filter?: Filter | null, shared = false): Filter {
  return { ...(filter ?? {}), must: [...asArray(filter?.must), ownerClause(shared)] };
}

export const db = {
  query(args: QueryArgs, opts: { shared?: boolean } = {}) {
    return rawQdrant().query(COLLECTION, { ...args, filter: ownedFilter(args.filter, opts.shared === true) });
  },

  scroll(args: ScrollArgs = {}) {
    return rawQdrant().scroll(COLLECTION, { ...args, filter: ownedFilter(args.filter) });
  },

  /**
   * Every record that matches, across pages. `limit` is the PAGE SIZE here, not
   * a cap. A read that takes one page is correct until the store outgrows the
   * page, and from then on returns an arbitrary subset without saying so — use
   * this whenever the caller means "all of them".
   */
  async scrollAll(args: ScrollArgs = {}): Promise<ScrollPage['points']> {
    const points: ScrollPage['points'] = [];
    let offset = args.offset;
    for (;;) {
      const page: ScrollPage = await db.scroll({ ...args, limit: args.limit ?? 100, offset });
      points.push(...page.points);
      if (page.next_page_offset === null || page.next_page_offset === undefined || !page.points.length) break;
      offset = page.next_page_offset as ScrollArgs['offset'];
    }
    return points;
  },

  count(args: CountArgs = {}) {
    return rawQdrant().count(COLLECTION, { ...args, filter: ownedFilter(args.filter) });
  },

  /**
   * By id, but only the caller's own. A scroll with `has_id` rather than the
   * client's retrieve(), which takes no filter and would hand back any id asked for.
   */
  async retrieve(
    args: { ids: PointId[]; with_payload?: ScrollArgs['with_payload']; with_vector?: ScrollArgs['with_vector'] },
    opts: { shared?: boolean } = {},
  ) {
    if (!args.ids.length) return [];
    const page = await rawQdrant().scroll(COLLECTION, {
      filter: ownedFilter({ must: [{ has_id: args.ids }] }, opts.shared === true),
      with_payload: args.with_payload ?? true,
      with_vector: args.with_vector ?? false,
      limit: args.ids.length,
    });
    return page.points;
  },

  /** Stamped with the current owner. An `owner` in the payload is overwritten, never trusted. */
  async upsert(args: { points: Array<{ id: PointId; vector: number[]; payload?: Record<string, unknown> | null }>; wait?: boolean }) {
    const owner = currentOwner();
    if (strict()) {
      // upsert replaces whatever has that id, so an id that exists under another
      // owner — or under nobody — must not be writable.
      const existing = await rawQdrant().retrieve(COLLECTION, {
        ids: args.points.map((p) => p.id),
        with_payload: ['owner'],
        with_vector: false,
      });
      const foreign = existing.filter((p) => (p.payload as Record<string, unknown> | null | undefined)?.owner !== owner);
      if (foreign.length) throw new Error(`refusing to overwrite ${foreign.length} record(s) owned by someone else`);
    }
    return rawQdrant().upsert(COLLECTION, {
      ...(args.wait === undefined ? {} : { wait: args.wait }),
      points: args.points.map((p) => ({ ...p, payload: { ...(p.payload ?? {}), owner } })),
    });
  },

  /**
   * Which of these ids are the caller's. Every id-addressed change goes through
   * this and then names the surviving ids in `points` — never in a filter (see
   * the note at the top of this file).
   */
  async ownedIds(ids: PointId[]): Promise<PointId[]> {
    return (await db.retrieve({ ids, with_payload: false })).map((p) => p.id);
  },

  /** Ownership is not something a payload update can change: `owner` is dropped from it. */
  async setPayload(args: { points: PointId[]; payload: Record<string, unknown>; wait?: boolean }) {
    const { owner: _dropped, ...payload } = args.payload;
    const points = await db.ownedIds(args.points);
    if (!points.length) return null;
    return rawQdrant().setPayload(COLLECTION, {
      ...(args.wait === undefined ? {} : { wait: args.wait }),
      payload,
      points,
    });
  },

  async delete(args: { points: PointId[]; wait?: boolean }) {
    const points = await db.ownedIds(args.points);
    if (!points.length) return null;
    return rawQdrant().delete(COLLECTION, {
      ...(args.wait === undefined ? {} : { wait: args.wait }),
      points,
    });
  },

  /** updateVectors takes ids and no filter, so ownership is checked first. */
  async updateVectors(args: { points: Array<{ id: PointId; vector: number[] }>; wait?: boolean }) {
    const owned = new Set((await db.ownedIds(args.points.map((p) => p.id))).map((id) => String(id)));
    const points = args.points.filter((p) => owned.has(String(p.id)));
    if (!points.length) return null;
    return rawQdrant().updateVectors(COLLECTION, {
      ...(args.wait === undefined ? {} : { wait: args.wait }),
      points,
    });
  },

  /**
   * Single-user installs only: give every record that has no owner the current
   * one. Returns how many there were. With several owners it does nothing — an
   * unowned record there is nobody's, and guessing would hand it to whoever
   * happened to run first.
   */
  async adoptUnowned(): Promise<number> {
    if (strict()) return 0;
    const unowned: Filter = { must: [{ is_empty: { key: 'owner' } }] };
    const { count } = await rawQdrant().count(COLLECTION, { filter: unowned, exact: true });
    if (count > 0) {
      await rawQdrant().setPayload(COLLECTION, { payload: { owner: currentOwner() }, filter: unowned, wait: true });
    }
    return count;
  },

  /**
   * Which of these ids exist, whoever owns them. ADMINISTRATION, like
   * listOwners(): it sees across owners and returns ids only. It exists so that
   * an import can refuse to write over ANY record, whoever's it is.
   */
  async existingIds(ids: PointId[]): Promise<PointId[]> {
    if (!ids.length) return [];
    const points = await rawQdrant().retrieve(COLLECTION, { ids, with_payload: false, with_vector: false });
    return points.map((p) => p.id);
  },

  /**
   * Every owner that has at least one record. ADMINISTRATION, like rawQdrant():
   * it sees across owners. It exists so that maintenance in a store several
   * people share can run once per person, inside that person's scope.
   */
  async listOwners(): Promise<string[]> {
    const result = await rawQdrant().facet(COLLECTION, { key: 'owner', limit: 10_000, exact: true });
    const hits = (result as { hits?: Array<{ value?: unknown }> } | null | undefined)?.hits ?? [];
    return hits.map((hit) => hit.value).filter(isValidOwner).sort();
  },
};
