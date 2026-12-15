// ─── Gateway ingest ─────────────────────────────────────────────────
// The container-side half of host awareness: a sandbox session ends inside its
// container, where the host's SessionEnd hook never runs, so the container
// POSTs its transcript here and the gateway hands it to the SAME extractor host
// sessions use. Nothing about the downstream pipeline changes — only how the
// transcript and its queue entry arrive on disk.
//
// This lives outside http-server.ts on purpose: that module calls main() at
// import, so a test cannot import it. Everything here is pure enough to test.
//
// Both sanitizers run BEFORE any path is built from their input. A session id
// becomes a filename in two directories; a project name reaches a tag and a
// log line. Neither is allowed to carry a separator or a traversal segment.

import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { configuredOwner } from '../owner.js';
import { declaredProjectName } from '../scope.js';

/**
 * Max /mcp body. Memory content is prose; anything larger is a mistake or an
 * attack.
 *
 * The two limits live here, beside the ingest logic, rather than in
 * http-server.ts — that module runs main() at import, so nothing can assert
 * against its constants, and silently swapping these two is exactly the kind of
 * refactor that would otherwise ship green.
 */
export const MAX_MCP_BODY_BYTES = 1_000_000;

/**
 * Max /ingest body. Transcripts are megabytes of JSONL — a long session is
 * routinely past the /mcp cap — and the slicer caps the downstream cost anyway,
 * so this limit only needs to stop a container from filling the disk.
 */
export const MAX_INGEST_BODY_BYTES = 25_000_000;

/**
 * Read per call rather than at module load, so a test can point this module at
 * a fixture directory without having to control import order. extract.ts, which
 * consumes what is written here, resolves the same variable at module load.
 */
const jariloHome = (): string => process.env.JARILO_HOME ?? `${process.env.HOME}/.jarilo`;

/**
 * Accept a session id only if it is safe as a filename.
 *
 * Claude Code session ids are UUIDs, so the character class is deliberately
 * narrower than "anything without a slash": no dots means no `..`, no path
 * separator on any platform, and a length floor that rejects the empty and
 * near-empty strings that would collide across sessions. It may not begin with
 * `-`: the id is an argument on the extractor's command line, where that is a flag.
 */
export function sanitizeSessionId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  return /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/.test(v) ? v : null;
}

/**
 * What begins a file key that is not a session id. A session id may not hold an
 * underscore (sanitizeSessionId), so no session id, and no upload, can equal one.
 */
export const FILE_KEY_PREFIX = 'o_';

/**
 * The name of the queue entry, uploaded transcript, state file and claim of one
 * owner's session: a session id alone is not enough where several people share a
 * gateway, since anyone with a token who learns another's session id could
 * replace their waiting upload and move their state.
 *
 * For the configured owner (and an entry with no owner) it IS the session id: the
 * host's own hook, a single-user install and every file written before owners
 * existed keep their names. For anyone else it is the prefix and 48 hex digits
 * of a hash of both, so it is of fixed length and safe as a filename.
 */
export function fileKey(owner: string | undefined, sessionId: string): string {
  if (owner === undefined || owner === configuredOwner()) return sessionId;
  return FILE_KEY_PREFIX + createHash('sha256').update(`${owner}\0${sessionId}`).digest('hex').slice(0, 48);
}

/**
 * Accept a project name only if it is safe as a tag fragment and as a path
 * component. Rejecting is always safe: an absent project leaves the gateway at
 * 'unknown', which tags nothing rather than tagging wrongly. A private project's
 * name in another letter case is returned as declared.
 */
export function sanitizeProject(v: unknown): string | null {
  const name = projectCharacters(v);
  return name === null ? null : declaredProjectName(name);
}

/**
 * The character half of sanitizeProject(), which reads no configuration. For an
 * upload while the private projects cannot be read: it is kept under the name as
 * it came, and the run that extracts it resolves the name again.
 */
export function projectCharacters(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v) ? v : null;
}

/**
 * A directory's base name as a project name. One that could be a header value is
 * taken as it is. From any other one is made, since an upload without a project
 * name is a session lost: each run of other characters becomes one `-`, those at
 * the ends are dropped, and it is cut to 64. With nothing left it is `unknown`.
 */
export function projectNameFromBase(base: string): string {
  return projectCharacters(base)
    ?? (base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'unknown');
}

/**
 * The name of the directory an upload came from, or of the repository that owns
 * its session worktree: projectFromCwd() without the private projects, for the
 * same case as projectCharacters(). No name is MADE here: whether a made one is
 * a private project's cannot be asked, so it is `unknown`.
 */
export function directoryProject(cwd: string): string {
  const path = /^[A-Za-z]:/.test(cwd) ? cwd.replaceAll('\\', '/') : cwd;
  const worktree = path.indexOf('/.claude/worktrees/');
  return projectCharacters(basename(worktree === -1 ? path : path.slice(0, worktree))) ?? 'unknown';
}

/**
 * A header value as text. Node reads header bytes as latin1. The hooks send a
 * path as its UTF-8 bytes; Claude Code, expanding `${PWD}`, sends one byte per
 * character (measured with 2.1.346, which does not connect at all when a
 * character is above U+00FF). Bytes that are not UTF-8 are left as they were read.
 */
export function headerText(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const text = Buffer.from(v, 'latin1').toString('utf8');
  return text.includes('�') ? v : text;
}

/**
 * Accept a session's directory (X-Jarilo-Cwd) only if it is an absolute path,
 * POSIX or with a drive letter, of at most 1024 characters, with no control
 * character and no `${` — a variable nobody expanded. Anything else counts as
 * no directory: it is never an error, and never repeated to the caller.
 */
export function sanitizeCwd(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 1024) return null;
  if (/\p{Cc}/u.test(v) || v.includes('${')) return null;
  return /^(\/|[A-Za-z]:[\\/])/.test(v) ? v : null;
}

/**
 * The directory from a request target's `cwd` query parameter, decoded and then
 * checked like the header. Looked for in the query only: what follows the first
 * `?` and comes before any `#`.
 *
 * Only when that query, as it came, ENDS with `&end`. A `#` in the path cuts the
 * URL before it is sent, and what arrives is a shorter path that names another
 * project; the marker that closes the registered URL is lost with the rest. So
 * the final `&end` is taken off and the parameter is read from what is left: an
 * `&end` with anything after it is part of the path.
 *
 * Read from the target as it came, not through URLSearchParams. Claude Code
 * writes `${PWD}` into a registered URL percent-encoding spaces and letters but
 * not `&`, `+`, `#` or `%` (measured with 2.1.346). So `+` is a plus, and the
 * value ends only at a parameter this gateway knows: `R&D` stays one path.
 */
export function cwdFromTarget(target: string | undefined): string | null {
  const sent = target?.split('#', 1)[0] ?? '';
  const start = sent.indexOf('?');
  const query = start === -1 ? '' : sent.slice(start);
  if (!query.endsWith('&end')) return null;
  const raw = /[?&]cwd=(.*?)(?=&(?:cwd|session|project)=|$)/.exec(query.slice(0, -'&end'.length))?.[1];
  if (raw === undefined) return null;
  try {
    return sanitizeCwd(decodeURIComponent(raw));
  } catch {
    return null;
  }
}

// ── which clients run which hooks ────────────────────────────────────
// The container-side hooks reach a container only when an installer is run in
// it, so after an upgrade here they can stay behind with nothing to show it.
// Each hook says its version; the gateway keeps the last one seen per client in
// $JARILO_HOME/clients.json, and `npm run doctor` reads it. A client is an owner
// and a project. Never a token, an address or a path.

export interface ClientSeen {
  owner: string;
  project: string;
  /** The hook version last sent; null when the request carried none. */
  version: string | null;
  /** When it was sent, ISO. */
  seenAt: string;
}

export const clientsFile = (home: string = jariloHome()): string => join(home, 'clients.json');

/** How long one client's entry stands before a request may rewrite it. */
const CLIENT_WRITE_INTERVAL_MS = 60_000;

/** How long, at the least, between two writes of clients.json. */
const CLIENTS_FILE_INTERVAL_MS = 5_000;

/** The most entries clients.json holds; past it the least recently seen are dropped. */
export const MAX_CLIENTS = 500;

/**
 * The most of them one owner holds: that owner's least recently seen is dropped
 * first. The project in an entry is the caller's word, so without this one token
 * holder could push everyone else's entries out.
 */
export const MAX_CLIENTS_PER_OWNER = 50;

/** The X-Jarilo-Hook-Version header, or null when it is absent or not a version. */
export function hookVersionFrom(header: unknown): string | null {
  return typeof header === 'string' && /^[A-Za-z0-9.+-]{1,32}$/.test(header) ? header : null;
}

/**
 * The clients on record. No file is none.
 *
 * @throws when a file is there and cannot be read as one.
 */
export function readClients(home: string = jariloHome()): ClientSeen[] {
  let text: string;
  try {
    text = readFileSync(clientsFile(home), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const list = (JSON.parse(text) as { clients?: unknown } | null)?.clients;
  if (!Array.isArray(list)) throw new Error('clients.json has no "clients" list');
  return list.filter((entry): entry is ClientSeen => {
    const c = entry as Partial<ClientSeen> | null;
    return typeof c?.owner === 'string' && typeof c.project === 'string' && typeof c.seenAt === 'string'
      && (c.version === null || typeof c.version === 'string');
  });
}

/** One clients.json this process writes. */
interface Book {
  /** The one recorded longest ago first. */
  entries: Map<string, ClientSeen>;
  /** When a write was last tried. */
  writtenAt: number;
  /** Whether the entries hold a change the file does not. */
  pending: boolean;
  /** Set while a change waits for its write. */
  timer?: NodeJS.Timeout;
}

/**
 * The entries of each clients.json this process writes, by path. Read from the
 * file once; after that this is what the file is written from.
 */
const books = new Map<string, Book>();
/** When a clients.json that could not be opened was last tried. */
const unopened = new Map<string, number>();

/** The entries for one home, or null while its file is not to be tried again. */
function bookFor(home: string, now: number): Book | null {
  const path = clientsFile(home);
  const known = books.get(path);
  if (known) return known;
  const since = now - (unopened.get(path) ?? NaN);
  if (since >= 0 && since < CLIENT_WRITE_INTERVAL_MS) return null;

  let clients: ClientSeen[];
  try {
    clients = readClients(home);
  } catch (err) {
    // Ours, and a record of what was last seen: unreadable as JSON, it is
    // started again. A file that cannot be opened at all is left alone.
    if ((err as NodeJS.ErrnoException).code !== undefined) {
      unopened.set(path, now);
      throw err;
    }
    clients = [];
  }
  const seen = (c: ClientSeen): number => Date.parse(c.seenAt) || 0;
  const entries = new Map(clients.sort((a, b) => seen(a) - seen(b)).map((c) => [`${c.owner}\n${c.project}`, c]));
  const book: Book = { entries, writtenAt: -Infinity, pending: false };
  books.set(path, book);
  return book;
}

/** Write one book's file whole, renamed into place, readable by its owner only. */
function writeBook(path: string, book: Book, now: number): void {
  clearTimeout(book.timer);
  book.timer = undefined;
  // Dated before the write: one that fails is not tried again at once either.
  book.writtenAt = now;
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify({ clients: [...book.entries.values()] }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    writeLater(path, book, CLIENTS_FILE_INTERVAL_MS);
    rmSync(tmp, { force: true });
    throw err;
  }
  book.pending = false;
}

/** See that a waiting change is written `wait` ms from now, with no further call to bring it. */
function writeLater(path: string, book: Book, wait: number): void {
  // Unref'd: bookkeeping keeps no process alive.
  book.timer ??= setTimeout(() => {
    book.timer = undefined;
    try {
      writeBook(path, book, Date.now());
    } catch {
      // writeBook() has set the next try.
    }
  }, wait).unref();
}

/**
 * Put one client's request on record, at most once a minute — a rule answered
 * from memory, before the file is touched. The file is written at most once in
 * five seconds: a change made sooner waits in memory, and a timer writes it when
 * the five seconds are up.
 *
 * @returns true when the file was written.
 * @throws when it cannot be written; the caller's request must not fail for it.
 */
export function recordClient(owner: string, project: string, version: string | null, now: number = Date.now()): boolean {
  const home = jariloHome();
  const book = bookFor(home, now);
  if (!book) return false;
  const { entries } = book;
  const key = `${owner}\n${project}`;
  const before = entries.get(key);
  const age = before ? now - Date.parse(before.seenAt) : NaN;
  if (!(age >= 0 && age < CLIENT_WRITE_INTERVAL_MS)) {
    entries.delete(key);
    entries.set(key, { owner, project, version, seenAt: new Date(now).toISOString() });
    const own = [...entries].filter(([, client]) => client.owner === owner);
    for (const [oldest] of own.slice(0, Math.max(0, own.length - MAX_CLIENTS_PER_OWNER))) entries.delete(oldest);
    for (const oldest of entries.keys()) {
      if (entries.size <= MAX_CLIENTS) break;
      entries.delete(oldest);
    }
    book.pending = true;
  }
  if (!book.pending) return false;
  const since = now - book.writtenAt;
  if (since >= 0 && since < CLIENTS_FILE_INTERVAL_MS) {
    writeLater(clientsFile(home), book, CLIENTS_FILE_INTERVAL_MS - since);
    return false;
  }
  writeBook(clientsFile(home), book, now);
  return true;
}

/** Write what is still only in memory, for a process about to exit. Never throws. */
export function flushClients(): void {
  for (const [path, book] of books) {
    if (!book.pending) continue;
    try {
      writeBook(path, book, Date.now());
    } catch {
      // Bookkeeping, and the process is leaving.
    }
  }
}

// ── what leaves this host, and what reaches its log ──────────────────

/** The most of a tool's error text that is sent to its caller. */
export const ERROR_ANSWER_CHARS = 2_000;

/** The most of any text a caller can influence that goes into one log line. */
export const LOG_TEXT_CHARS = 300;

export const forLog = (text: string): string => text.slice(0, LOG_TEXT_CHARS);

/** A directory or file name, as far as a path is recognised by one. */
const PATH_NAME = '[\\p{L}\\p{M}\\p{N}._~-]+';

/**
 * An absolute path: `/name/name`, or a drive letter, `:\` and `name\name`, and
 * then whatever follows up to the next whitespace or quote. A run of slashes is
 * one separator. A single name is not a path, so a regular expression quoted in
 * a refusal is left as it is.
 *
 * A match may begin only where a run of slashes does, or the pass over a long
 * run would start again at each of its characters.
 */
const HOST_PATH = new RegExp(
  `(?<!/)(?:/+${PATH_NAME}/+|/*[A-Za-z]:\\\\+${PATH_NAME}[\\\\/]+)`
    + `[\\p{L}\\p{M}\\p{N}._~-][^\\s'"\`]*`,
  'gu',
);

/**
 * A tool's error text as its caller may see it: the head of it, with every
 * absolute path (HOST_PATH) replaced by `<path>`.
 *
 * The text quotes the caller — an unknown tool's name is in it — so it is cut
 * first. Neighbouring repetitions of the pattern share no character, so there
 * is nothing to backtrack into, and the pass is linear.
 */
export function withoutHostPaths(text: string): string {
  return text.slice(0, ERROR_ANSWER_CHARS).replace(HOST_PATH, '<path>');
}

/** How many refused requests are logged one by one within a minute. */
export const REFUSALS_LOGGED_PER_MINUTE = 10;

/**
 * A log of refused requests of one kind (refusalBuckets()). Anyone who can reach
 * the port can be refused, as often as they like, so only so many a minute get a
 * line of their own; the rest are counted, and the count is one line a minute
 * for as long as there is something to count.
 */
export interface RefusalLog {
  note(message: string, data: Record<string, unknown>): void;
  flush(): void;
}

export function refusalLog(
  write: (message: string, data: Record<string, unknown>) => void,
  /** Milliseconds on a clock that does not go back. */
  clock: () => number = () => performance.now(),
  /** The line that gives the count of the rest. */
  remainder = 'more requests were refused than are logged one by one',
): RefusalLog {
  let began = -Infinity;
  let written = 0;
  let counted = 0;
  let timer: NodeJS.Timeout | undefined;
  const flush = (): void => {
    clearTimeout(timer);
    timer = undefined;
    if (counted) write(remainder, { count: counted });
    counted = 0;
  };
  return {
    note(message, data) {
      const now = clock();
      if (now - began >= 60_000) {
        flush();
        began = now;
        written = 0;
      }
      if (written < REFUSALS_LOGGED_PER_MINUTE) {
        written += 1;
        write(message, data);
        return;
      }
      counted += 1;
      timer ??= setTimeout(flush, began + 60_000 - now).unref();
    },
    flush,
  };
}

/**
 * The gateway's refusals by kind, each with its own lines a minute and its own
 * count of the rest: ten knocks without a token a minute must not reduce a
 * refused upload, which is a lost session, to a number.
 */
export function refusalBuckets(
  log: {
    warn(message: string, data: Record<string, unknown>): void;
    error(message: string, data: Record<string, unknown>): void;
  },
  clock?: () => number,
): { unauthenticated: RefusalLog; authenticated: RefusalLog; broken: RefusalLog; flush(): void } {
  const warn = (message: string, data: Record<string, unknown>) => log.warn(message, data);
  const unauthenticated = refusalLog(warn, clock,
    'more unauthenticated requests were refused than are logged one by one');
  const authenticated = refusalLog(warn, clock,
    'more requests of authenticated callers were refused than are logged one by one');
  const broken = refusalLog((message, data) => log.error(message, data), clock,
    'authentication could not run more often than is logged one by one');
  return {
    unauthenticated,
    authenticated,
    broken,
    flush() {
      for (const bucket of [unauthenticated, authenticated, broken]) bucket.flush();
    },
  };
}

/** Append one audit line to the pipeline log. Never throws — this is bookkeeping. */
function auditLine(line: string): void {
  try {
    appendFileSync(join(jariloHome(), 'pipeline.log'), `${line}\n`);
  } catch {
    /* the ingest succeeded; losing its log line must not undo that */
  }
}

/**
 * Create a directory readable by its owner only, and tighten one that exists
 * with a wider mode: a mode applies on creation only.
 */
function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    if (statSync(dir).mode & 0o077) chmodSync(dir, 0o700);
  } catch {
    // Not ours to change: the upload goes on with the mode it has.
  }
}

/**
 * Land an uploaded transcript on disk and queue it for the extractor.
 *
 * Callers must pass already-sanitized values.
 *
 * The transcript is OVERWRITTEN, never appended: PreCompact posts mid-session
 * and SessionEnd posts the whole file again, so an append would duplicate every
 * earlier turn. Incrementality comes from the extractor's own state file
 * (`lastProcessedLine`), exactly as it does for host sessions.
 *
 * The queue entry is the shape extract.ts already consumes. Its `cwd` is the
 * caller's directory only when the project was worked out from it: the pipeline
 * reads a private project from `cwd` over `project`, so an upload that names its
 * project carries a `gateway:<project>` marker instead, and is filed where its
 * tool calls were.
 */
export function ingestTranscript(
  sessionId: string,
  project: string,
  body: string,
  /** Whose session this is. The pipeline extracts the entry inside that owner's scope. */
  owner?: string,
  /** No extractor will be started for this upload, so a sweep need not wait for one. */
  deferred?: boolean,
  /** The directory `project` was derived from, when the upload named none. */
  cwd?: string,
): { transcriptPath: string; key: string } {
  const home = jariloHome();
  const key = fileKey(owner, sessionId);
  const ingestDir = join(home, 'ingest');
  const queueDir = join(home, 'queue');
  // Transcripts are whole conversations, and on a shared gateway they are
  // several people's: readable by the account that runs the gateway, and by
  // nobody else on the host.
  ensurePrivateDir(ingestDir);
  ensurePrivateDir(queueDir);

  const transcriptPath = join(ingestDir, `${key}.jsonl`);

  // Write-then-rename, not a plain overwrite. PreCompact posts a prefix and
  // spawns an extractor; SessionEnd can post the full file while that run is
  // still inside sliceTranscript(). A truncating write would hand the running
  // extractor a half-empty file, and the `lastProcessedLine` it then persists
  // would permanently skip the turns it never saw. rename(2) is atomic within
  // a directory, so the in-flight reader keeps the file it opened.
  const tmpPath = `${transcriptPath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmpPath, body, { mode: 0o600 });
    renameSync(tmpPath, transcriptPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }

  const entry = {
    sessionId,
    transcriptPath,
    cwd: cwd ?? `gateway:${project}`,
    project,
    enqueuedAt: new Date().toISOString(),
    ...(owner ? { owner } : {}),
    ...(deferred ? { deferred: true } : {}),
  };
  // Write-then-rename for the entry too: a sweep that reads it half written
  // takes it for one nobody can use.
  const entryPath = join(queueDir, `${key}.json`);
  const entryTmp = `${entryPath}.${process.pid}.tmp`;
  try {
    writeFileSync(entryTmp, JSON.stringify(entry), { mode: 0o600 });
    renameSync(entryTmp, entryPath);
  } catch (err) {
    rmSync(entryTmp, { force: true });
    throw err;
  }

  auditLine(
    `${entry.enqueuedAt} ingest session=${sessionId} project=${project} ` +
    `${owner ? `owner=${owner} ` : ''}bytes=${Buffer.byteLength(body)}`,
  );

  return { transcriptPath, key };
}
