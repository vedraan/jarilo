// ─── Export and import ──────────────────────────────────────────────
// The whole store as JSON lines: a copy a person can read and diff, and that can
// be loaded into a different store — another machine, a newer engine, another
// embedding model. The backup (backup.ts) stays the exact copy; this is the
// portable one.
//
//   <dir>/
//     memories.jsonl   one record per line: {id, owner, payload}, no vectors
//     links.jsonl      one associative link per line, as Redis holds it
//     manifest.json    format, versions and counts, written last
//
//   npm run export -- [--out <dir>] [--owner <id>]
//   npm run import -- <dir> [--skip-existing] [--dry-run] [--allow-undeclared]
//
// Vectors are left out because they are derived: an import computes them again.
// An import REPRODUCES, it does not judge — no deduplication, no tag stripping,
// no tier cap, no pruning, no new dates — and it never overwrites a record.
//
// The other Redis key families are not exported. `mem:` is a cache of records,
// `links:out:` and `links:in:` are indexes rebuilt from the links, `session:` is
// session cache, and `embed_version` describes the vectors (the manifest
// records it).
//
// Everything printed and logged here is counts and names, never contents.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { closeRedis, getEmbedVersion, listLinks, restoreLink } from '../cache/redis.js';
import { strictWhenShared } from '../identity.js';
import { isMain } from '../is-main.js';
import { createLogger } from '../logger.js';
import { COLLECTION, db, rawQdrant } from '../memory/db.js';
import { embed } from '../memory/embeddings.js';
import { embedAll } from '../memory/patterns.js';
import { ensureCollection } from '../memory/store.js';
import { configuredOwner, isValidOwner, runAsOwner } from '../owner.js';
import { privateProjects } from '../scope.js';
import { isGoalTagged, isPatternTagged } from '../types/memory.js';

const log = createLogger('export');

const FORMAT = 1;
const RECORDS_FILE = 'memories.jsonl';
const LINKS_FILE = 'links.jsonl';
const MANIFEST_FILE = 'manifest.json';

/** Payload fields that are vector data derived from other fields. */
const EXEMPLAR_VECTORS = 'patternExemplarVectors';

const PAGE = 256;
const ID_BATCH = 500;
const PROGRESS_EVERY = 100;

/** The two forms the store hands ids back in. Any other spelling of an id would
 *  slip past the "does it exist" check and then overwrite the record. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type PointId = string | number;
type Payload = Record<string, unknown>;
type Link = Record<string, string>;

export interface ExportRecord {
  id: PointId;
  /** The owner it was read as. A record stored before owners existed has none in its payload. */
  owner: string;
  payload: Payload;
}

export interface ExportManifest {
  format: typeof FORMAT;
  version: string;
  createdAt: string;
  embedModel: string;
  embedVersion: number | null;
  /**
   * The projects the source declared private. The export holds their records in plain text
   * already, so naming them adds nothing; an import into a store that does not declare them
   * would show those records everywhere. Absent in an export made before this field.
   */
  privateProjects?: string[];
  counts: {
    records: number;
    owners: Record<string, number>;
    kinds: Record<string, number>;
    links: number;
  };
}

export interface ImportResult {
  /** Records written — on a dry run, the number that would be. */
  written: number;
  /** Records left as they are because their id is already in the target. */
  skipped: number;
  links: number;
  linksPresent: number;
  linksOrphaned: number;
  /** Things to say that are not refusals: the export names no private projects, say. */
  warnings: string[];
  owners: Record<string, number>;
  kinds: Record<string, number>;
}

/** An import that will not start: nothing has been written. */
export class ImportRefused extends Error {}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The same value with every object's keys in one order, so equal data is equal bytes. */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => compare(a, b)).map(([key, child]) => [key, ordered(child)]),
  );
}

const jsonLines = (items: unknown[]): string => items.map((item) => `${JSON.stringify(ordered(item))}\n`).join('');

function kindOf(payload: Payload): string {
  const tags = Array.isArray(payload.tags) ? payload.tags.filter((t): t is string => typeof t === 'string') : [];
  if (payload.kind === 'episode') return 'episode';
  if (isGoalTagged(tags)) return 'goal';
  if (isPatternTagged(tags)) return 'pattern';
  return 'fact';
}

function tally(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of [...values].sort()) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

async function collectionExists(): Promise<boolean> {
  const { collections } = await rawQdrant().getCollections();
  return collections.some((c) => c.name === COLLECTION);
}

// ─── Export ─────────────────────────────────────────────────────────

/** One owner's records, read inside that owner's scope. */
async function recordsOf(owner: string): Promise<ExportRecord[]> {
  const points = await runAsOwner(owner, () => db.scrollAll({ with_payload: true, with_vector: false, limit: PAGE }));
  // On a single-user install a record without an owner is visible to whoever
  // asks. It is the configured owner's, and must be written once.
  const unownedIsTheirs = owner === configuredOwner();
  const records: ExportRecord[] = [];
  for (const point of points) {
    const { [EXEMPLAR_VECTORS]: _vectors, ...payload } = (point.payload ?? {}) as Payload;
    if (payload.owner !== owner && !(payload.owner == null && unownedIsTheirs)) continue;
    records.push({ id: point.id, owner, payload });
  }
  return records;
}

/**
 * Write the store to `out` (default `$JARILO_HOME/exports/<UTC stamp>/`): every
 * owner, or one.
 *
 * @returns the directory, the manifest, and how many records have no owner and
 *   so could not be read (only ever non-zero in a store several people share).
 */
export async function runExport(
  opts: { out?: string; owner?: string } = {},
): Promise<{ dir: string; manifest: ExportManifest; unowned: number }> {
  const now = new Date();
  const stamp = `${now.toISOString().slice(0, 19).replace(/:/g, '-')}Z`;
  const home = process.env.JARILO_HOME || join(homedir(), '.jarilo');
  const dir = resolve(opts.out ?? join(home, 'exports', stamp));
  const work = `${dir}.partial`;

  if (existsSync(dir)) throw new Error(`${dir} already exists`);
  if (existsSync(work)) throw new Error(`${work} already exists: another export is writing it, or one died; remove it`);
  if (!(await collectionExists())) throw new Error(`there is no collection ${COLLECTION} to export`);
  // Listing owners needs the owner index, which an old collection may lack.
  await ensureCollection();

  const strict = process.env.JARILO_REQUIRE_OWNER_CONTEXT === '1';
  let owners: string[];
  let unowned = 0;
  if (opts.owner) {
    owners = [opts.owner];
  } else {
    owners = await db.listOwners();
    if (strict) {
      // Nobody's, so no owner's scope shows them. Said rather than dropped quietly.
      unowned = (await rawQdrant().count(COLLECTION, { filter: { must: [{ is_empty: { key: 'owner' } }] }, exact: true })).count;
    } else if (!owners.includes(configuredOwner())) {
      owners.push(configuredOwner());
    }
  }

  const records: ExportRecord[] = [];
  for (const owner of owners) records.push(...await recordsOf(owner));
  records.sort((a, b) => compare(a.owner, b.owner)
    || compare(String(a.payload.createdAt ?? ''), String(b.payload.createdAt ?? ''))
    || compare(String(a.id), String(b.id)));

  let links: Link[] = await listLinks();
  if (opts.owner) {
    // The link graph is one namespace: one person's export holds the links
    // among their own records and no one else's ids.
    const ids = new Set(records.map((r) => String(r.id)));
    links = links.filter((l) => ids.has(l.sourceId) && ids.has(l.targetId));
  }
  links.sort((a, b) => compare(a.sourceId ?? '', b.sourceId ?? '')
    || compare(a.targetId ?? '', b.targetId ?? '')
    || compare(a.linkType ?? '', b.linkType ?? '')
    || compare(a.id ?? '', b.id ?? ''));

  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  const manifest: ExportManifest = {
    format: FORMAT,
    version: pkg.version,
    createdAt: now.toISOString(),
    embedModel: process.env.EMBED_MODEL ?? 'nomic-embed-text',
    embedVersion: await getEmbedVersion(),
    privateProjects: privateProjects(),
    counts: {
      records: records.length,
      owners: tally(records.map((r) => r.owner)),
      kinds: tally(records.map((r) => kindOf(r.payload))),
      links: links.length,
    },
  };

  // This is the whole personal memory in plain text: the owner's eyes only.
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  mkdirSync(work, { mode: 0o700 });
  try {
    chmodSync(work, 0o700);
    writeFileSync(join(work, RECORDS_FILE), jsonLines(records), { mode: 0o600 });
    writeFileSync(join(work, LINKS_FILE), jsonLines(links), { mode: 0o600 });
    writeFileSync(join(work, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    renameSync(work, dir);
  } catch (err) {
    rmSync(work, { recursive: true, force: true });
    throw err;
  }

  log.info('export written', { dir, records: records.length, links: links.length, owners: Object.keys(manifest.counts.owners).length });
  return { dir, manifest, unowned };
}

// ─── Import ─────────────────────────────────────────────────────────

const isObject = (value: unknown): value is Payload =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function isRecord(value: unknown): value is ExportRecord {
  if (!isObject(value) || !isObject(value.payload) || !isValidOwner(value.owner)) return false;
  const { id, owner, payload } = value;
  const idOk = typeof id === 'string' ? UUID.test(id) : Number.isSafeInteger(id) && (id as number) >= 0;
  const exemplars = payload.patternExemplars;
  return idOk
    && typeof payload.content === 'string'
    && (payload.owner == null || payload.owner === owner)
    && (exemplars === undefined || (Array.isArray(exemplars) && exemplars.every((e) => typeof e === 'string')));
}

function isLink(value: unknown): value is Link {
  return isObject(value)
    && Object.values(value).every((v) => typeof v === 'string')
    && ['id', 'sourceId', 'targetId', 'linkType', 'strength'].every((field) => Boolean(value[field]))
    && Number.isFinite(Number(value.strength));
}

function readText(dir: string, file: string): string {
  try {
    return readFileSync(join(dir, file), 'utf8');
  } catch (err) {
    throw new ImportRefused(`cannot read ${file} in ${dir} (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
  }
}

/** Every line, or a refusal naming the line number — never what was on it. */
function readLines<T>(dir: string, file: string, valid: (value: unknown) => value is T): T[] {
  const items: T[] = [];
  readText(dir, file).split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new ImportRefused(`${file} line ${i + 1} does not parse`);
    }
    if (!valid(value)) throw new ImportRefused(`${file} line ${i + 1} is not a valid entry`);
    items.push(value);
  });
  return items;
}

/** Read and validate a whole export. Touches no store. */
function readExport(dir: string): { records: ExportRecord[]; links: Link[]; privates: string[] | null } {
  if (!existsSync(join(dir, MANIFEST_FILE))) throw new ImportRefused(`${dir} has no ${MANIFEST_FILE}: not a complete export`);
  let format: unknown;
  let privates: string[] | null = null;
  try {
    const manifest = JSON.parse(readText(dir, MANIFEST_FILE)) as { format?: unknown; privateProjects?: unknown } | null;
    format = manifest?.format;
    if (Array.isArray(manifest?.privateProjects) && manifest.privateProjects.every((n) => typeof n === 'string')) {
      privates = manifest.privateProjects as string[];
    } else if (manifest?.privateProjects !== undefined) {
      throw new ImportRefused(`${MANIFEST_FILE}: privateProjects is not a list of names`);
    }
  } catch (err) {
    if (err instanceof ImportRefused) throw err;
    throw new ImportRefused(`${MANIFEST_FILE} does not parse`);
  }
  if (format !== FORMAT) {
    throw new ImportRefused(`unknown export format ${JSON.stringify(format)?.slice(0, 20)}: this version reads format ${FORMAT}`);
  }
  const records = readLines(dir, RECORDS_FILE, isRecord);
  if (new Set(records.map((r) => String(r.id))).size !== records.length) {
    // The second line would overwrite the first.
    throw new ImportRefused(`${RECORDS_FILE} names one id more than once`);
  }
  return { records, links: readLines(dir, LINKS_FILE, isLink), privates };
}

/** Which of these ids are in the target, under any owner. */
async function presentIds(ids: PointId[]): Promise<Set<string>> {
  const present = new Set<string>();
  for (let i = 0; i < ids.length; i += ID_BATCH) {
    for (const id of await db.existingIds(ids.slice(i, i + ID_BATCH))) present.add(String(id));
  }
  return present;
}

/** One record under its owner, its payload as exported and its vectors computed again. */
async function writeRecord(record: ExportRecord): Promise<void> {
  const payload: Payload = { ...record.payload };
  if (typeof payload.patternName === 'string' && Array.isArray(payload.patternExemplars)) {
    payload[EXEMPLAR_VECTORS] = await embedAll(payload.patternExemplars as string[]);
  }
  const vector = await embed(payload.content as string, 'document');
  await runAsOwner(record.owner, () => db.upsert({ points: [{ id: record.id, vector, payload }], wait: true }));
}

/**
 * Load an export into the configured store (`QDRANT_COLLECTION`, `REDIS_PREFIX`).
 *
 * @throws ImportRefused, before anything is written, if the directory is not a
 *   readable export or — without `skipExisting` — any of its ids is already in
 *   the target. A failure after that leaves part of it imported; running again
 *   with `skipExisting` completes it.
 */
export async function runImport(
  dir: string,
  opts: { skipExisting?: boolean; dryRun?: boolean; allowUndeclared?: boolean; onProgress?: (done: number, total: number) => void } = {},
): Promise<ImportResult> {
  const { records, links, privates } = readExport(resolve(dir));

  // A project the source kept private must be private here too, or its records are shown in every
  // other project. Before anything is read from the store, so nothing has been written.
  const warnings: string[] = [];
  if (privates === null) {
    warnings.push('this export does not say which projects were private (it was made before that was recorded): '
      + 'check that the target declares them, or their records are shown everywhere');
  } else {
    const declared = new Set(privateProjects().map((name) => name.toLowerCase()));
    const missing = privates.filter((name) => !declared.has(name.toLowerCase()));
    if (missing.length && !opts.allowUndeclared) {
      throw new ImportRefused(`the export calls ${missing.map((n) => `"${n}"`).join(', ')} private, and the target does not declare `
        + `${missing.length === 1 ? 'it' : 'them'} private, so ${missing.length === 1 ? 'its' : 'their'} records would be shown in every project. `
        + `Declare ${missing.length === 1 ? 'it' : 'them'} first: JARILO_PRIVATE_PROJECTS=${privates.join(',')} in the environment, or `
        + `"privateProjects": ${JSON.stringify(privates)} in config.json in JARILO_HOME. Nothing was changed; --allow-undeclared imports anyway.`);
    }
  }

  const exists = await collectionExists();
  const inExport = new Set(records.map((r) => String(r.id)));
  const present = exists ? await presentIds(records.map((r) => r.id)) : new Set<string>();
  if (present.size && !opts.skipExisting) {
    throw new ImportRefused(`${present.size} of ${records.length} record(s) already exist in the target. `
      + 'Nothing was changed; --skip-existing imports the rest and leaves those as they are.');
  }
  const fresh = records.filter((r) => !present.has(String(r.id)));

  // A link may only join records that are in the store once this is done: the
  // exported ones, and any it names that the target already holds.
  const elsewhere = [...new Set(links.flatMap((l) => [l.sourceId, l.targetId]))]
    .filter((id) => !inExport.has(id) && UUID.test(id));
  const inTarget = exists ? await presentIds(elsewhere) : new Set<string>();
  const stored = (id: string): boolean => inExport.has(id) || inTarget.has(id);
  const linked = new Set((await listLinks()).map((l) => l.id));
  const joinable = links.filter((l) => stored(l.sourceId) && stored(l.targetId));
  const newLinks = joinable.filter((l) => !linked.has(l.id));

  const result: ImportResult = {
    written: fresh.length,
    skipped: present.size,
    links: newLinks.length,
    linksPresent: joinable.length - newLinks.length,
    linksOrphaned: links.length - joinable.length,
    warnings,
    owners: tally(fresh.map((r) => r.owner)),
    kinds: tally(fresh.map((r) => kindOf(r.payload))),
  };
  if (opts.dryRun) return result;

  await ensureCollection();
  let done = 0;
  try {
    for (const record of fresh) {
      await writeRecord(record);
      done++;
      if (done % PROGRESS_EVERY === 0) opts.onProgress?.(done, fresh.length);
    }
    for (const link of newLinks) await restoreLink(link);
  } catch (err) {
    log.error('import stopped', { written: done, of: fresh.length });
    throw new Error(`stopped after ${done} of ${fresh.length} record(s); run again with --skip-existing to finish: `
      + `${err instanceof Error ? err.message : String(err)}`);
  }

  log.info('import done', { written: result.written, skipped: result.skipped, links: result.links, orphaned: result.linksOrphaned });
  return result;
}

// ─── CLI ────────────────────────────────────────────────────────────

const USAGE = 'usage: npm run export -- [--out <dir>] [--owner <id>]\n'
  + '       npm run import -- <dir> [--skip-existing] [--dry-run] [--allow-undeclared]';

/** A command line that was not understood. An unknown flag must not be ignored:
 *  a misspelled --dry-run would otherwise import for real. */
function usage(): never {
  console.error(USAGE);
  process.exit(2);
}

const counted = (counts: Record<string, number>): string =>
  Object.entries(counts).map(([name, n]) => `${name} ${n}`).join(', ') || 'none';

async function exportCommand(args: string[]): Promise<void> {
  const opts: { out?: string; owner?: string } = {};
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!value || value.startsWith('--')) usage();
    if (flag === '--out') opts.out = value;
    else if (flag === '--owner' && isValidOwner(value)) opts.owner = value;
    else usage();
  }
  const { dir, manifest, unowned } = await runExport(opts);
  const { counts } = manifest;
  console.log(`export written to ${dir}: ${counts.records} record(s), ${counts.links} link(s)`);
  console.log(`  by owner: ${counted(counts.owners)}`);
  console.log(`  by kind:  ${counted(counts.kinds)}`);
  console.log('Private projects are included: this is the operator\'s own copy, in plain text.');
  if (unowned) console.log(`NOT exported: ${unowned} record(s) have no owner, so no one can read them in a shared store.`);
}

async function importCommand(args: string[]): Promise<void> {
  const flags = args.filter((a) => a.startsWith('--'));
  const dirs = args.filter((a) => !a.startsWith('--'));
  if (dirs.length !== 1 || flags.some((f) => f !== '--skip-existing' && f !== '--dry-run' && f !== '--allow-undeclared')) usage();

  const dryRun = flags.includes('--dry-run');
  console.log(`target: collection ${COLLECTION}, redis prefix ${process.env.REDIS_PREFIX ?? 'jarilo'}`);
  const result = await runImport(dirs[0], {
    skipExisting: flags.includes('--skip-existing'),
    dryRun,
    allowUndeclared: flags.includes('--allow-undeclared'),
    onProgress: (done, total) => console.log(`  ${done}/${total} records`),
  });
  console.log(`${dryRun ? 'dry run, nothing changed. Would write' : 'imported'}: `
    + `${result.written} record(s), ${result.links} link(s)`);
  for (const warning of result.warnings) console.log(`WARNING: ${warning}`);
  console.log(`  by owner: ${counted(result.owners)}`);
  console.log(`  by kind:  ${counted(result.kinds)}`);
  console.log(`  skipped: ${result.skipped} record(s) already there, ${result.linksPresent} link(s) already there, `
    + `${result.linksOrphaned} link(s) with a missing end`);
}

// Only when run as a script — importing this module must change nothing.
if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const importing = args[0] === '--import';
  // Decided from the users on record, not only from the environment: these
  // commands are typed by hand, in a shell where nobody set the variable.
  strictWhenShared();
  (importing ? importCommand(args.slice(1)) : exportCommand(args))
    .then(async () => {
      await closeRedis();
      process.exit(0);
    })
    .catch(async (err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`${importing ? 'import' : 'export'} ${err instanceof ImportRefused ? 'refused' : 'failed'}: ${message}`);
      await closeRedis();
      process.exit(1);
    });
}
