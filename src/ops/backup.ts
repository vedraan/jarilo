// ─── Backups ────────────────────────────────────────────────────────
// A backup is a directory under $JARILO_HOME/backups named by its UTC timestamp:
//
//   2026-12-11T13-40-05Z/
//     qdrant-<collection>.snapshot   the collection, as Qdrant snapshots it
//     redis-<prefix>.jsonl           every key under the prefix: {key, ttl, dump}
//     manifest.json                  counts and checksums, written last
//
// Three properties matter more than the format:
//   - OFF the server. Qdrant writes a snapshot into its container's writable
//     layer, where recreating the container deletes it. The snapshot is
//     downloaded and the server-side copy removed.
//   - Complete or absent. Everything is written into <name>.partial and renamed
//     at the end, so a directory with a manifest is a whole backup.
//   - Never the reason anything else fails. maybeBackup() is what the pipeline
//     calls, and it reports failure as a value.
//
// CLI: node dist/ops/backup.js            take a backup now
//      node dist/ops/backup.js --drill    prove the newest one restores

import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { closeRedis, getRedis } from '../cache/redis.js';
import { asStoreError, qdrantFetch as authedFetch } from '../store-credentials.js';
import { createLogger } from '../logger.js';
import { isMain } from '../is-main.js';

const log = createLogger('backup');

// Read at module load, like store.ts and redis.ts, so a backup always describes
// the same collection and namespace the rest of the process is using.
const QDRANT_URL = process.env.QDRANT_URL ?? 'http://localhost:6333';
const COLLECTION = process.env.QDRANT_COLLECTION ?? 'jarilo_memories';
const REDIS_PREFIX = process.env.REDIS_PREFIX ?? 'jarilo';
const JARILO_HOME = process.env.JARILO_HOME ?? `${process.env.HOME}/.jarilo`;
const BACKUP_ROOT = join(JARILO_HOME, 'backups');
const LOCK_PATH = join(BACKUP_ROOT, '.lock');

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;
const DEFAULT_KEEP = 14;
const DEFAULT_INTERVAL_MS = 86_400_000;
const STALE_LOCK_MS = 3_600_000;

export interface BackupManifest {
  version: 1;
  createdAt: string;
  collection: string;
  points: number;
  snapshot: { file: string; bytes: number; sha256: string };
  redis: { file: string; prefix: string; keys: number };
  /** Set once the backup has passed a restore drill. */
  verifiedAt?: string;
}

export interface BackupResult {
  dir: string;
  points: number;
  redisKeys: number;
  bytes: number;
}

export interface DrillResult {
  ok: boolean;
  backup: string;
  expected: number;
  restored: number;
  redisKeys: number;
}

/** Another backup holds the lock. Not a failure: that run is doing the work. */
class BackupBusy extends Error {}

/**
 * The collection does not exist and nothing was ever backed up: a new install, where the
 * collection is made on first use. Not a failure, and nothing to write.
 */
export class NothingToBackUp extends Error {
  constructor() {
    super('there is nothing to back up yet: the collection does not exist, because nothing has been stored');
  }
}

function envInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function stampOf(date: Date): string {
  return `${date.toISOString().slice(0, 19).replace(/:/g, '-')}Z`;
}

function stampToMs(stamp: string): number {
  return Date.parse(`${stamp.slice(0, 10)}T${stamp.slice(11, 19).replace(/-/g, ':')}Z`);
}

/** Complete backups, oldest first. A directory counts once it has a manifest. */
function completeBackups(): string[] {
  try {
    return readdirSync(BACKUP_ROOT)
      .filter((name) => STAMP.test(name) && existsSync(join(BACKUP_ROOT, name, 'manifest.json')))
      .sort();
  } catch {
    return [];
  }
}

/**
 * fetch against Qdrant, retried once through a dropped keep-alive socket.
 *
 * Qdrant closes pooled connections that sat idle through a slow operation (a
 * snapshot upload takes seconds), and the next request undici sends on one
 * fails with UND_ERR_SOCKET. Nothing is wrong on either side; the client reused
 * a socket a moment too late.
 */
async function qdrantFetch(path: string, init: RequestInit = {}, retry = true): Promise<Response> {
  try {
    return await authedFetch(`${QDRANT_URL}${path}`, init);
  } catch (err) {
    const code = (err as { cause?: { code?: string } })?.cause?.code;
    if (retry && (code === 'UND_ERR_SOCKET' || code === 'ECONNRESET')) return qdrantFetch(path, init, false);
    throw err;
  }
}

/** An HTTP failure from the vector store; a refusal of the credentials is said as one. */
function httpFailure(message: string, status: number): unknown {
  return asStoreError(Object.assign(new Error(message), { status }), 'qdrant');
}

async function qdrantJson(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await qdrantFetch(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    throw httpFailure(`qdrant ${method} ${path} answered HTTP ${res.status}`, res.status);
  }
  return ((await res.json()) as { result: unknown }).result;
}

async function countPoints(collection: string): Promise<number> {
  const result = (await qdrantJson('POST', `/collections/${collection}/points/count`, { exact: true })) as { count: number };
  return result.count;
}

/**
 * Does the collection exist? Asked of the collection itself, never inferred from the
 * snapshot call. Only a 404 whose body says the collection is missing is `false`: a
 * refusal of the credentials, an answer that is not HTTP, and a 404 for any other
 * reason (a wrong URL, a proxy) throw, so the caller reports a failure.
 */
async function collectionExists(collection: string): Promise<boolean> {
  const res = await qdrantFetch(`/collections/${encodeURIComponent(collection)}`);
  if (res.ok) return true;
  if (res.status === 404) {
    const body = await res.text().catch(() => '');
    if (/collection.{0,80}doesn't exist|does not exist/i.test(body)) return false;
  }
  throw httpFailure(`qdrant GET /collections/${collection} answered HTTP ${res.status}`, res.status);
}

/** One backup at a time. A lock older than an hour was left by a run that died. */
function acquireLock(): void {
  mkdirSync(BACKUP_ROOT, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      closeSync(openSync(LOCK_PATH, 'wx', 0o600));
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let age: number;
      try {
        age = Date.now() - statSync(LOCK_PATH).mtimeMs;
      } catch {
        continue;   // it vanished between the two calls: try again
      }
      if (age < STALE_LOCK_MS) throw new BackupBusy('another backup is running');
      rmSync(LOCK_PATH, { force: true });
    }
  }
  throw new BackupBusy('another backup is running');
}

/**
 * Take a backup now. Throws on failure — the pipeline calls maybeBackup().
 *
 * `now` names the backup and `keep` overrides JARILO_BACKUP_KEEP; both exist for
 * the tests, which need distinct names and a small retention.
 */
export async function runBackup(opts: { now?: Date; keep?: number } = {}): Promise<BackupResult> {
  const stamp = stampOf(opts.now ?? new Date());
  const finalDir = join(BACKUP_ROOT, stamp);
  const workDir = `${finalDir}.partial`;
  const snapshotFile = `qdrant-${COLLECTION}.snapshot`;
  const redisFile = `redis-${REDIS_PREFIX}.jsonl`;

  // A new install has no collection until something is stored. With no earlier backup
  // that is nothing to back up; with earlier backups a missing collection is a loss, and
  // goes on to fail below. Before the lock and the directories, so nothing is left behind.
  if (completeBackups().length === 0 && !(await collectionExists(COLLECTION))) throw new NothingToBackUp();

  acquireLock();
  try {
    if (existsSync(finalDir)) throw new Error(`a backup named ${stamp} already exists`);
    mkdirSync(workDir, { recursive: true, mode: 0o700 });

    // ── Qdrant: snapshot, download, remove the server-side copy ──
    const created = (await qdrantJson('POST', `/collections/${COLLECTION}/snapshots?wait=true`)) as { name: string; checksum?: string };
    const snapshotPath = `/collections/${COLLECTION}/snapshots/${encodeURIComponent(created.name)}`;
    let snapshot: Buffer;
    try {
      const res = await qdrantFetch(snapshotPath);
      if (!res.ok) throw httpFailure(`snapshot download answered HTTP ${res.status}`, res.status);
      snapshot = Buffer.from(await res.arrayBuffer());
    } finally {
      await qdrantFetch(`${snapshotPath}?wait=true`, { method: 'DELETE' }).catch((err) => {
        log.warn('could not remove the server-side snapshot', { name: created.name, error: err instanceof Error ? err.message : String(err) });
      });
    }
    const sha256 = createHash('sha256').update(snapshot).digest('hex');
    if (created.checksum && created.checksum !== sha256) {
      throw new Error('the downloaded snapshot does not match the checksum Qdrant reported');
    }
    writeFileSync(join(workDir, snapshotFile), snapshot, { mode: 0o600 });
    // Counted right after the snapshot. A write landing between the two would
    // make the drill report a mismatch; it prints both numbers when it does.
    const points = await countPoints(COLLECTION);

    // ── Redis: every key under the prefix, as DUMP payloads ──
    const redis = getRedis();
    const keys = new Set<string>();
    let cursor = '0';
    do {
      const [next, batch] = await redis.scan(cursor, 'MATCH', `${REDIS_PREFIX}:*`, 'COUNT', 500);
      cursor = next;
      for (const key of batch) keys.add(key);
    } while (cursor !== '0');
    const lines: string[] = [];
    for (const key of [...keys].sort()) {
      const dump = await redis.dumpBuffer(key);
      if (!dump) continue;   // expired between SCAN and DUMP
      const ttl = await redis.pttl(key);
      lines.push(JSON.stringify({ key, ttl, dump: dump.toString('base64') }));
    }
    writeFileSync(join(workDir, redisFile), lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 });

    const manifest: BackupManifest = {
      version: 1,
      createdAt: new Date(stampToMs(stamp)).toISOString(),
      collection: COLLECTION,
      points,
      snapshot: { file: snapshotFile, bytes: snapshot.length, sha256 },
      redis: { file: redisFile, prefix: REDIS_PREFIX, keys: lines.length },
    };
    writeFileSync(join(workDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    renameSync(workDir, finalDir);

    // ── retention: the newest N complete backups, and no leftovers ──
    const keep = Math.max(1, opts.keep ?? envInt('JARILO_BACKUP_KEEP', DEFAULT_KEEP));
    const all = completeBackups();
    for (const old of all.slice(0, Math.max(0, all.length - keep))) {
      rmSync(join(BACKUP_ROOT, old), { recursive: true, force: true });
    }
    for (const name of readdirSync(BACKUP_ROOT)) {
      // Left by a run that died or failed. Anything else in this directory — a
      // hand-made backup, say — is not ours to remove.
      if (name.endsWith('.partial') && STAMP.test(name.slice(0, -'.partial'.length))) {
        rmSync(join(BACKUP_ROOT, name), { recursive: true, force: true });
      }
    }

    log.info('backup written', { dir: finalDir, points, redisKeys: lines.length, bytes: snapshot.length });
    return { dir: finalDir, points, redisKeys: lines.length, bytes: snapshot.length };
  } finally {
    rmSync(LOCK_PATH, { force: true });
  }
}

/**
 * What the pipeline calls: a backup if the newest is older than the interval.
 *
 * Never throws. `JARILO_BACKUP=0` turns it off; `JARILO_BACKUP_INTERVAL_MS`
 * (default one day) and `JARILO_BACKUP_KEEP` (default 14) tune it.
 */
export async function maybeBackup(
  now: number = Date.now(),
  deps: { drill: (name: string) => Promise<DrillResult> } = { drill: restoreDrill },
): Promise<'disabled' | 'skipped' | 'done' | 'failed'> {
  if (process.env.JARILO_BACKUP === '0') return 'disabled';
  try {
    const newest = completeBackups().at(-1);
    if (newest && now - stampToMs(newest) < envInt('JARILO_BACKUP_INTERVAL_MS', DEFAULT_INTERVAL_MS)) return 'skipped';
    const backup = await runBackup({ now: new Date(now) });
    await verifyBackup(backup.dir, deps.drill);
    return 'done';
  } catch (err) {
    if (err instanceof BackupBusy) return 'skipped';
    if (err instanceof NothingToBackUp) {
      log.info('backup skipped: the collection does not exist yet, so there is nothing to back up');
      return 'skipped';
    }
    log.error('backup failed', { error: err instanceof Error ? err.message : String(err) });
    return 'failed';
  }
}

/**
 * A backup that does not restore is not a backup. Drill it: a pass is recorded
 * in its manifest, a failure removes it — so the next sweep takes another, and
 * nothing that cannot be restored is ever counted as the newest backup.
 *
 * This is not caution for its own sake. On 2026-12-11 a vector-store bug wrote
 * snapshots that could not be restored, and the drill was the only thing that
 * noticed (see the note at the top of src/memory/db.ts).
 */
async function verifyBackup(dir: string, drill: (name: string) => Promise<DrillResult>): Promise<void> {
  const name = basename(dir);
  let reason: string;
  try {
    const result = await drill(name);
    if (result.ok) {
      const manifestPath = join(dir, 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
      manifest.verifiedAt = new Date().toISOString();
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
      return;
    }
    reason = `restored ${result.restored} of ${result.expected} points, ${result.redisKeys} redis keys readable`;
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  rmSync(dir, { recursive: true, force: true });
  throw new Error(`backup ${name} failed its restore drill and was removed: ${reason}`);
}

/**
 * Prove a backup restores: upload its snapshot into a SCRATCH collection, count
 * the points, drop the scratch collection; parse every redis line and RESTORE a
 * sample under scratch keys. The live collection and namespace are never touched.
 */
export async function restoreDrill(name?: string): Promise<DrillResult> {
  const backup = name ?? completeBackups().at(-1);
  if (!backup) throw new Error(`no complete backup under ${BACKUP_ROOT}`);
  const dir = join(BACKUP_ROOT, backup);
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as BackupManifest;

  const snapshot = readFileSync(join(dir, manifest.snapshot.file));
  if (createHash('sha256').update(snapshot).digest('hex') !== manifest.snapshot.sha256) {
    throw new Error(`the snapshot in ${backup} does not match its manifest checksum`);
  }

  const scratch = `${manifest.collection}_restore_drill_${process.pid}`;
  let restored = -1;
  try {
    const form = new FormData();
    form.append('snapshot', new Blob([new Uint8Array(snapshot)]), manifest.snapshot.file);
    const res = await qdrantFetch(`/collections/${scratch}/snapshots/upload?priority=snapshot&wait=true`, { method: 'POST', body: form });
    if (!res.ok) throw httpFailure(`snapshot upload answered HTTP ${res.status}`, res.status);
    restored = await countPoints(scratch);
  } finally {
    await qdrantFetch(`/collections/${scratch}`, { method: 'DELETE' }).catch(() => undefined);
  }

  const lines = readFileSync(join(dir, manifest.redis.file), 'utf8').split('\n').filter(Boolean);
  const redis = getRedis();
  let n = 0;
  for (const line of lines.slice(0, 20)) {
    const entry = JSON.parse(line) as { key: string; ttl: number; dump: string };
    const scratchKey = `__jarilo_restore_drill__:${process.pid}:${n++}`;
    await redis.restore(scratchKey, 60_000, Buffer.from(entry.dump, 'base64'), 'REPLACE');
    await redis.del(scratchKey);
  }
  for (const line of lines.slice(20)) JSON.parse(line);

  return {
    ok: restored === manifest.points && lines.length === manifest.redis.keys,
    backup,
    expected: manifest.points,
    restored,
    redisKeys: lines.length,
  };
}

// Only when invoked as a script — importing this module must not take a backup.
const invokedDirectly = isMain(import.meta.url);
if (invokedDirectly) {
  const args = process.argv.slice(2);
  const run = async (): Promise<number> => {
    if (args[0] === '--drill') {
      const drill = await restoreDrill(args[1]);
      console.log(`restore drill ${drill.ok ? 'PASSED' : 'FAILED'}: backup ${drill.backup}, `
        + `${drill.restored} of ${drill.expected} points restored into a scratch collection, `
        + `${drill.redisKeys} redis keys readable`);
      return drill.ok ? 0 : 1;
    }
    let result: BackupResult;
    try {
      result = await runBackup();
    } catch (err) {
      if (!(err instanceof NothingToBackUp)) throw err;
      console.log('There is nothing to back up yet: the collection does not exist until something has been stored.');
      return 1;
    }
    await verifyBackup(result.dir, restoreDrill);
    console.log(`backup written to ${result.dir} and verified by a restore drill: `
      + `${result.points} points, ${result.redisKeys} redis keys, ${result.bytes} bytes`);
    return 0;
  };
  run()
    .then(async (code) => {
      await closeRedis();
      process.exit(code);
    })
    .catch(async (err) => {
      console.error(`backup failed: ${err instanceof Error ? err.message : String(err)}`);
      await closeRedis();
      process.exit(1);
    });
}
