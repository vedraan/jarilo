// ─── MCP Server (HTTP entry — sandbox gateway) ───────────────────────
// Lets the existing per-project sandbox containers reach Jarilo
// over the docker bridge, without rebuilding the sandbox image or recreating
// those containers. Integration is host-side: run this, then one
// `claude mcp add` per container (see README).
//
// The memory model, and why this is a separate entry point rather than a port
// on the personal server:
//
//   - One shared memory universe. The gateway serves the PERSONAL collection
//     (jarilo_memories) and the personal Redis namespace, exactly like the
//     stdio entry. Sandboxes are the operator's own projects running in danger mode;
//     the sandboxing exists to stop accidental writes outside the workspace,
//     not to contain a hostile agent. Separation between sandboxes is by
//     `project:` tag, the same mechanism host sessions already use.
//   - That shared universe is the point, not a compromise: host sessions get to
//     nag about sandbox projects' stalled goals, and sandbox sessions see
//     cross-project context. A per-sandbox collection would wall off both.
//   - The trust boundary is the bearer token plus the 127.0.0.1 port lockdown
//     in docker-compose.yml. Anyone on the docker bridge holding the token can
//     read and write personal memory. That is accepted, and stated plainly in
//     the README rather than papered over.
//   - Isolation mode remains one env var away: set QDRANT_COLLECTION and
//     REDIS_PREFIX before starting the gateway and it serves a universe of its
//     own again. It is not the default.
//
// Who is calling (identity.ts): the operator's token is the owner this
// installation is configured as; a per-user token is that user. A whole request
// runs inside its caller's scope, and from the moment any user is on record the
// process is in strict mode — a memory operation outside a scope is an error,
// and a record with no owner is nobody's.
//
// Plain HTTP by default, which is right for the default bind address: only
// containers on this host reach it. Given a certificate and key it serves HTTPS
// instead, and it warns at start when other machines can reach it without them.
// See gateway-listen.ts.
//
// Two routes, both POST, both behind a bearer token that says who is calling:
//
//   /mcp     — MCP requests, stateless, one server per request, 1 MB body cap,
//              at most 16 in flight per owner and 64 in all (one more: 503).
//   /ingest  — a container's session transcript, queued for the same extractor
//              host sessions use, 25 MB body cap, at most 4 being received per
//              owner and 16 in all (one more: 429). This is what makes sandbox
//              work visible to host-side accountability. See gateway-ingest.ts.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { openSync, closeSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { declaredProjectName, privateProjects } from '../scope.js';
import {
  cwdFromTarget,
  directoryProject,
  flushClients,
  forLog,
  headerText,
  hookVersionFrom,
  ingestTranscript,
  projectCharacters,
  recordClient,
  refusalBuckets,
  sanitizeCwd,
  sanitizeProject,
  sanitizeSessionId,
  withoutHostPaths,
  MAX_MCP_BODY_BYTES,
  MAX_INGEST_BODY_BYTES,
} from './gateway-ingest.js';
import { exposureNotice, guardPrivateProjects, PLAIN_HTTP, readTlsSettings, storeLabel, sweepSettings } from './gateway-listen.js';
import { createLogger } from '../logger.js';
import { isStoreAuthError, probeRedis, redisAuthOptions } from '../store-credentials.js';
import { COLLECTION, QDRANT_URL, rawQdrant } from '../memory/db.js';
import { authenticate, loadUsers, strictWhenShared, usersFile } from '../identity.js';
import { configuredOwner, currentOwner, runAsOwner } from '../owner.js';

// Every caller of this process is a gateway caller, whatever the environment it
// was started in says: without this, tool calls ignore the project header and
// directory, and every session is the gateway's own working directory.
// server-core reads it once, when it is loaded — hence the import from here.
process.env.JARILO_GATEWAY = '1';
const { buildServer, projectFromCwd } = await import('./server-core.js');

const log = createLogger('gateway');
/** Refused requests are logged at a limited rate, each kind apart: see refusalBuckets(). */
const refusals = refusalBuckets(log);

/** Default docker bridge gateway address — reachable from containers as the host. */
const HOST = process.env.JARILO_GATEWAY_HOST ?? '172.17.0.1';
const PORT = Number(process.env.JARILO_GATEWAY_PORT ?? 8801);
const TOKEN = process.env.JARILO_GATEWAY_TOKEN;

const JARILO_HOME = process.env.JARILO_HOME ?? `${process.env.HOME}/.jarilo`;

/**
 * Resolved against this module's own location so it works from `dist/`, which
 * is where the gateway runs. Running the gateway in dev mode (`tsx src/...`)
 * will not resolve it — there is no `src/pipeline/extract.js` — and that is
 * accepted: ingest is a production path.
 */
const EXTRACTOR = fileURLToPath(new URL('../pipeline/extract.js', import.meta.url));

/**
 * How many of one owner's uploads may START an extractor inside the window.
 * `JARILO_INGEST_LIMIT=0` switches the limit off; anything unreadable is the default.
 */
function ingestLimit(): number {
  const raw = (process.env.JARILO_INGEST_LIMIT ?? '').trim();
  const n = Math.floor(Number(raw));
  if (raw === '' || !Number.isFinite(n) || n < 0) return 60;
  return n === 0 ? Infinity : n;
}
const INGEST_LIMIT = ingestLimit();
/** Ten times that many are ACCEPTED. The limit above bounds processes; this one bounds the disk. */
const INGEST_HARD_LIMIT = INGEST_LIMIT * 10;
const INGEST_WINDOW_MS = 10 * 60 * 1000;
/** Per owner, inside the window: the uploads taken, and the extractors started for them. */
const uploadsTaken = new Map<string, number[]>();
const extractorsStarted = new Map<string, number[]>();

/**
 * One owner's entries in one of those lists that are still inside the window.
 *
 * Two lists, because they bound different things. Every upload used to start
 * an extractor — a node process, and model calls on the operator's login — so
 * an owner who posted in a loop spent the host on everyone's behalf: the first
 * limit is on extractors STARTED. Counting every upload against it instead
 * meant that at a steady rate above the limit nothing was started again until
 * the uploads stopped. The second limit, on uploads TAKEN, is for the disk. A
 * session uploads twice in ordinary use: before a compaction and when it ends.
 */
function inWindow(list: Map<string, number[]>, owner: string, now: number = Date.now()): number[] {
  const recent = (list.get(owner) ?? []).filter((at) => now - at < INGEST_WINDOW_MS);
  if (recent.length) list.set(owner, recent);
  else list.delete(owner);
  return recent;
}

/** Add one entry to one of the lists. The caller keeps the value, to give it back. */
function note(list: Map<string, number[]>, owner: string, now: number = Date.now()): number {
  const recent = inWindow(list, owner, now);
  recent.push(now);
  list.set(owner, recent);
  return now;
}

/** Give back an entry taken for a request that then failed. */
function giveBack(list: Map<string, number[]>, owner: string, at: number): void {
  const recent = list.get(owner);
  const position = recent ? recent.indexOf(at) : -1;
  if (recent && position !== -1) recent.splice(position, 1);
}

/**
 * Bounds on what is open at once. An upload buffers up to 25 MB while it is
 * received, and the two limits above count uploads over time, not at once.
 */
const UPLOADS_RECEIVING_PER_OWNER = 4;
const UPLOADS_RECEIVING = 16;
const MCP_IN_FLIGHT_PER_OWNER = 16;
const MCP_IN_FLIGHT = 64;
/**
 * The Retry-After of a refusal for what is open at once, in seconds. Short: an
 * upload being received is done in about a second, and the capture hook, which
 * has ten in all, sends again only for a short one.
 */
const BUSY_RETRY_AFTER = '2';
/** Per owner, and in all: uploads whose body is still arriving. */
const receiving = new Map<string, number>();
let receivingAll = 0;
/** Per owner, and in all: /mcp requests being answered. */
const calling = new Map<string, number>();
let mcpInFlight = 0;

/**
 * A place among the uploads being received, or null when there is none. The
 * function returned gives the place back; calling it again does nothing.
 */
function takeUploadPlace(owner: string): (() => void) | null {
  const own = receiving.get(owner) ?? 0;
  if (own >= UPLOADS_RECEIVING_PER_OWNER || receivingAll >= UPLOADS_RECEIVING) return null;
  receiving.set(owner, own + 1);
  receivingAll += 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    receivingAll -= 1;
    const left = (receiving.get(owner) ?? 1) - 1;
    if (left > 0) receiving.set(owner, left);
    else receiving.delete(owner);
  };
}

/**
 * A place among the /mcp requests in flight, or null when there is none for this
 * owner or for anyone. The function returned gives the place back, once. The
 * per-owner limit is what keeps one caller from taking every place there is.
 */
function takeCallPlace(owner: string): (() => void) | null {
  const own = calling.get(owner) ?? 0;
  if (own >= MCP_IN_FLIGHT_PER_OWNER || mcpInFlight >= MCP_IN_FLIGHT) return null;
  calling.set(owner, own + 1);
  mcpInFlight += 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    mcpInFlight -= 1;
    const left = (calling.get(owner) ?? 1) - 1;
    if (left > 0) calling.set(owner, left);
    else calling.delete(owner);
  };
}

/** A body that grew past its limit. Reading has stopped; the request still has to be answered. */
class BodyTooLarge extends Error {}

function readBody(req: import('node:http').IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limit) {
        req.off('data', onData);
        req.pause();
        chunks.length = 0;
        reject(new BodyTooLarge(`request body too large (limit ${limit})`));
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
    // A client that goes away must not leave this waiting, and a place taken.
    req.on('close', () => {
      if (!req.complete) reject(new Error('the client went away before the body was complete'));
    });
  });
}

/** How long the rest of a refused body is thrown away before the connection is closed on it. */
const REFUSED_BODY_LINGER_MS = 5_000;

/**
 * Answer a refusal while the body is unread or still arriving, then close.
 *
 * The whole answer is written at once. The response is ENDED only when the
 * client has finished sending, or after a few seconds: ending it closes the
 * socket, and a socket closed with unread data is reset, which the client
 * reports as a connection error in place of the status. What arrives meanwhile
 * is discarded, not kept.
 */
function refuseUnread(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    Connection: 'close',
  });
  res.write(body);
  const close = (): void => {
    clearTimeout(timer);
    res.end();
  };
  const timer = setTimeout(close, REFUSED_BODY_LINGER_MS);
  req.once('end', close);
  res.once('close', () => clearTimeout(timer));
  req.resume();
}

function jsonRpcError(code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null });
}

/** /ingest speaks plain JSON, not JSON-RPC — its caller is a shell hook, not an MCP client. */
function plainError(res: import('node:http').ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: message }));
}

/**
 * Hand a queued session to the extractor, detached.
 *
 * Failure is logged and otherwise ignored: the queue entry is already on disk,
 * so `--sweep` retries it on the next run. That is the same failure policy the
 * host-side capture hook uses, and the reason the endpoint can answer 202
 * before the extractor has done anything.
 */
function spawnExtractor(sessionId: string, key: string): void {
  let logFd: number | undefined;
  try {
    mkdirSync(JARILO_HOME, { recursive: true });
    logFd = openSync(join(JARILO_HOME, 'pipeline.log'), 'a');
    const child = spawn(process.execPath, [EXTRACTOR, '--session', key], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });

    // spawn() reports EAGAIN, EMFILE, ENOMEM and ENOENT ASYNCHRONOUSLY on the
    // 'error' event, not by throwing — the try/catch below never sees them.
    // Without a listener, EventEmitter rethrows into an uncaught exception and
    // the whole gateway dies, taking MCP down for every container because one
    // of them posted a transcript while the host was under process pressure.
    child.on('error', (err) => {
      log.error('extractor failed to spawn; queue entry left for --sweep', {
        sessionId,
        error: err.message,
      });
    });

    child.unref();
  } catch (err) {
    log.error('could not spawn extractor; queue entry left for --sweep', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    // The child has its own duplicate of the descriptor once spawn() returns,
    // so the parent's copy is dead weight. Node does not close it for us, and a
    // long-lived gateway would otherwise leak one descriptor per ingest until
    // it hit its file limit and stopped being able to serve anything.
    if (logFd !== undefined) {
      try { closeSync(logFd); } catch { /* already gone */ }
    }
  }
}

/** The sweep this gateway started and has not seen end. At most one. */
let sweeping = false;

/**
 * Start `extract.js --sweep`, unless one of this gateway's own is still running.
 *
 * Without it an entry that waits (an upload past the ingest limit, a failed
 * run's retry) is picked up only when some other extractor starts, which on a
 * quiet server is never — and the sweep is also what takes the daily backup.
 * Output goes where an ingest's extractor's does.
 */
function startSweep(): void {
  if (sweeping) return;
  let logFd: number | undefined;
  try {
    mkdirSync(JARILO_HOME, { recursive: true });
    logFd = openSync(join(JARILO_HOME, 'pipeline.log'), 'a');
    const child = spawn(process.execPath, [EXTRACTOR, '--sweep'], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
    sweeping = true;
    const over = () => { sweeping = false; };
    child.once('close', over);
    child.once('error', (err) => {
      over();
      log.error('sweep failed to spawn', { error: err.message });
    });
    child.unref();
  } catch (err) {
    sweeping = false;
    log.error('could not spawn the sweep', { error: err instanceof Error ? err.message : String(err) });
  } finally {
    if (logFd !== undefined) {
      try { closeSync(logFd); } catch { /* already gone */ }
    }
  }
}

/**
 * The directory the caller says its session runs in: the X-Jarilo-Cwd header,
 * else the URL's `cwd` parameter. It is a path on somebody's machine: never
 * logged, never answered.
 */
function sessionCwd(req: import('node:http').IncomingMessage): string | undefined {
  return sanitizeCwd(headerText(req.headers['x-jarilo-cwd'])) ?? cwdFromTarget(req.url) ?? undefined;
}

/**
 * Note which hook version this client sends, for `npm run doctor`. It is
 * bookkeeping: nothing that goes wrong here reaches the request.
 */
function noteClient(req: import('node:http').IncomingMessage, project: string, owner: string = currentOwner()): void {
  try {
    recordClient(owner, project, hookVersionFrom(req.headers['x-jarilo-hook-version']));
  } catch (err) {
    log.warn('could not record the client version', { error: forLog(err instanceof Error ? err.message : String(err)) });
  }
}

/**
 * noteClient(), once, for an /mcp body with a memory_load among its calls that
 * says something about the hooks. A model loads memory mid-session too, through
 * Claude Code's own client, which sends no version: a call without one counts
 * only when it asks for the bundle, as the inject hook does.
 *
 * The client is recorded when such a call is answered as a tool call: a body
 * that only looks like one is refused before that, or answered with the SDK's
 * own `MCP error` for its arguments. A call that ran and failed counts.
 *
 * The client is the request's own session: the project its header or directory
 * names. A `project` argument is the caller's free text, and one body can hold
 * any number of them.
 */
function noteLoads(
  req: import('node:http').IncomingMessage,
  body: unknown,
  defaultProject: string | undefined,
  transport: StreamableHTTPServerTransport,
): void {
  const awaited = new Set<unknown>();
  for (const message of Array.isArray(body) ? body : [body]) {
    const call = message as { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: { format?: unknown } } } | null;
    if (call?.method === 'tools/call' && call.params?.name === 'memory_load'
      && (req.headers['x-jarilo-hook-version'] !== undefined || call.params.arguments?.format === 'bundle')) {
      awaited.add(call.id);
    }
  }
  if (!awaited.size) return;
  const owner = currentOwner();
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    const { id, result } = message as { id?: unknown; result?: { isError?: unknown; content?: Array<{ text?: string }> } };
    if (result && awaited.has(id) && !(result.isError === true && result.content?.[0]?.text?.startsWith('MCP error '))) {
      awaited.clear();
      noteClient(req, defaultProject ?? 'unknown', owner);
    }
    return send(message, options);
  };
}

/** Put in place of an error whose own text is about this host. */
const WITHHELD = 'The gateway could not do this; see the gateway log';

/**
 * A tool that threw is answered by the MCP SDK with the error's own text. What
 * goes out of that text is its head with every absolute path taken out
 * (withoutHostPaths); while this host's configuration cannot be read it is a
 * fixed sentence instead. The log keeps the head of what was changed.
 */
function withholdInternalErrors(transport: StreamableHTTPServerTransport): void {
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    const result = (message as { result?: { isError?: unknown; content?: Array<{ type?: string; text?: string }> } }).result;
    if (result?.isError === true) {
      const text = (result.content ?? []).map((part) => part.text ?? '').join('\n');
      let configured = true;
      try {
        privateProjects();
        configuredOwner();
      } catch {
        configured = false;
      }
      const answer = configured ? withoutHostPaths(text) : WITHHELD;
      if (answer !== text) log.error('a tool failed', { error: forLog(text) });
      return send({ ...message, result: { isError: true, content: [{ type: 'text', text: answer }] } } as typeof message, options);
    }
    return send(message, options);
  };
}

/**
 * POST /ingest?session=<id> — a container uploading its session transcript.
 *
 * Auth has already been checked by the caller: /ingest gets no exemption, since
 * it is a write path into the same memory the MCP route serves.
 */
async function handleIngest(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  url: URL,
): Promise<void> {
  const sessionId = sanitizeSessionId(url.searchParams.get('session'));
  if (!sessionId) {
    plainError(res, 400, 'Missing or invalid `session` query param (expected [A-Za-z0-9-]{8,64}, not beginning with `-`)');
    return;
  }

  // The header is the container's own identity, set once at registration. The
  // query param exists for curl and for a hook that cannot set headers. An
  // upload that names neither is filed by its directory, as its tool calls are.
  // One with no directory either is filed under `unknown`: an upload is never
  // refused for want of a name, since the hook does not send it again.
  const named = projectCharacters(req.headers['x-jarilo-project'])
    ?? projectCharacters(url.searchParams.get('project'));
  let cwd = named ? undefined : sessionCwd(req);
  let project: string;
  try {
    project = named ? declaredProjectName(named) : (cwd ? projectFromCwd(cwd) : 'unknown');
  } catch (err) {
    // The private projects cannot be read: the host's fault. Refusing would
    // lose the session, which the hook does not send again. It is queued under
    // the name as it came; the run that extracts it fails until the declaration
    // can be read.
    log.error('private projects unreadable: an upload is queued under the name as it came', {
      error: forLog(err instanceof Error ? err.message : String(err)),
    });
    project = named ?? (cwd ? directoryProject(cwd) : 'unknown');
    // That run resolves the project from the entry's `cwd`, where it looks for a
    // private name among the path's parts. Written as one, the name the header
    // gave is found there and takes its declared spelling.
    if (named) cwd = `gateway:/${named}`;
  }
  // Refused only far past the limit: this bound is for the disk. The slot is
  // TAKEN here, before the body is read. Reading is an await, and counting
  // after it let any number of concurrent uploads pass this check together,
  // each buffering up to 25 MB. A request that fails below gives its slot back.
  const owner = currentOwner();
  if (inWindow(uploadsTaken, owner).length >= INGEST_HARD_LIMIT) {
    refusals.authenticated.note('ingest refused: far too many uploads from one owner', { owner, limit: INGEST_HARD_LIMIT });
    refuseUnread(req, res, 429, JSON.stringify({ error: 'Too many uploads; try again later' }),
      { 'Retry-After': String(INGEST_WINDOW_MS / 1000) });
    return;
  }
  // And only so many bodies arrive at once: each is held in memory as it does.
  const leave = takeUploadPlace(owner);
  if (!leave) {
    refusals.authenticated.note('ingest refused: too many uploads at once', { owner });
    refuseUnread(req, res, 429, JSON.stringify({ error: 'Too many uploads at once; try again shortly' }),
      { 'Retry-After': BUSY_RETRY_AFTER });
    return;
  }
  const slot = note(uploadsTaken, owner);

  // Reject on the announced size before reading a single byte. Without this a
  // client can make the gateway buffer the full 25 MB before being cut off.
  const announced = Number(req.headers['content-length']);
  if (Number.isFinite(announced) && announced > MAX_INGEST_BODY_BYTES) {
    leave();
    giveBack(uploadsTaken, owner, slot);
    plainError(res, 413, `Transcript too large (${announced} bytes; limit ${MAX_INGEST_BODY_BYTES})`);
    return;
  }

  let body: string;
  try {
    body = await readBody(req, MAX_INGEST_BODY_BYTES);
  } catch (err) {
    giveBack(uploadsTaken, owner, slot);
    if (err instanceof BodyTooLarge) {
      refuseUnread(req, res, 413, JSON.stringify({ error: `Transcript too large (limit ${MAX_INGEST_BODY_BYTES} bytes)` }));
      return;
    }
    throw err;
  } finally {
    leave();
  }
  if (!body.length) {
    giveBack(uploadsTaken, owner, slot);
    plainError(res, 400, 'Empty transcript body');
    return;
  }
  // Past authentication, validation and the limits: the client is on record,
  // whatever becomes of the upload.
  noteClient(req, project);

  const deferred = inWindow(extractorsStarted, owner).length >= INGEST_LIMIT;

  // Past this point a failure is the HOST's, not the caller's: a full disk, a
  // read-only $JARILO_HOME, a broken permission. Answering 400 would tell a
  // container to stop retrying something that is not its fault, and the raw
  // errno text hands it the host's absolute filesystem layout.
  let key: string;
  try {
    ({ key } = ingestTranscript(sessionId, project, body, currentOwner(), deferred, cwd));
  } catch (err) {
    log.error('could not land ingested transcript', {
      sessionId,
      project,
      error: forLog(err instanceof Error ? err.message : String(err)),
    });
    giveBack(uploadsTaken, owner, slot);
    plainError(res, 500, 'Could not store the transcript; see the gateway log');
    return;
  }

  // Stored and queued either way. Past the limit it gets no extractor of its
  // own: the entry waits for the next sweep, which every extractor runs first.
  // Refusing the upload instead lost the session — the hook that sends it does
  // not retry, and every container of one operator shares one owner.
  if (deferred) {
    log.warn('extractor not started: too many started for one owner; queued for the next sweep', { sessionId, owner });
  } else {
    note(extractorsStarted, owner);
    spawnExtractor(sessionId, key);
  }

  log.info('transcript ingested', { sessionId, project, owner: currentOwner(), bytes: Buffer.byteLength(body), deferred });
  res.writeHead(202, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    status: 'queued',
    sessionId,
    project,
    bytes: Buffer.byteLength(body),
    ...(deferred ? { deferred: true } : {}),
  }));
}

/** A home with no users.json and never one: authenticate() then answers for the operator only. */
const NO_USERS_HOME = join(JARILO_HOME, `no-users-${randomUUID()}`);
/** The state of a users file that could not be read, when it was last logged. */
let brokenUsersFile: string | undefined;

/**
 * authenticate(), with a users file that cannot be read logged once for each
 * state of that file rather than once for each request: a request can be sent
 * by anyone, as often as they like. While the file is unreadable no user token
 * is accepted and the operator's still is.
 */
function identify(presented: string): ReturnType<typeof authenticate> {
  let state: string | undefined;
  let reason = '';
  try {
    loadUsers();
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
    let stamp = '';
    try {
      const stat = statSync(usersFile());
      stamp = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
    } catch {
      // The reason alone tells one state from another.
    }
    state = `${stamp} ${reason}`;
  }
  if (state !== undefined && state !== brokenUsersFile) {
    log.warn('users file unreadable: no user token is accepted', { error: forLog(reason) });
  }
  brokenUsersFile = state;
  return authenticate(presented, state === undefined ? undefined : NO_USERS_HOME);
}

/**
 * One authenticated request. Called inside its caller's scope (see main), so
 * every memory operation below is that person's.
 */
async function serve(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    // Stateless mode has no server-initiated messages, so there is no SSE
    // stream to GET and no session to DELETE. /ingest is POST-only too.
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
    res.end(jsonRpcError(-32000, 'Only POST is supported in stateless mode'));
    return;
  }

  // A base is required to parse a request-target, which is path-only. The
  // host part is never read. Parsing can THROW — "//" is not a valid target —
  // and an exception here used to escape the async listener as an unhandled
  // rejection, which ends the process: one request, from anyone holding a
  // token, took the gateway down for everybody.
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://x');
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(jsonRpcError(-32600, 'Bad request: not a valid request target'));
    return;
  }

  if (url.pathname === '/ingest') {
    try {
      await handleIngest(req, res, url);
    } catch (err) {
      log.error('ingest failed', { error: forLog(err instanceof Error ? err.message : String(err)) });
      if (!res.headersSent) plainError(res, 400, 'Bad request: the upload could not be taken; see the gateway log');
      else res.end();
    }
    return;
  }

  // One more than the gateway holds open is turned away before its body is read.
  // The place is given back when the response closes, however that comes about.
  const owner = currentOwner();
  const leave = takeCallPlace(owner);
  if (!leave) {
    refusals.authenticated.note('request refused: too many in flight', {
      owner, limitPerOwner: MCP_IN_FLIGHT_PER_OWNER, limit: MCP_IN_FLIGHT,
    });
    refuseUnread(req, res, 503, jsonRpcError(-32000, 'The gateway is busy; try again shortly'),
      { 'Retry-After': BUSY_RETRY_AFTER });
    return;
  }
  res.once('close', leave);

  // Which project this caller's session is: the one its header names, else the
  // one its directory is. Node lowercases incoming header names. Absent or
  // malformed headers are not an error — they leave the gateway where only an
  // explicit `project` param on the tool call attributes the write.
  const cwd = sessionCwd(req);
  const defaultProject = sanitizeProject(req.headers['x-jarilo-project'])
    ?? (cwd ? projectFromCwd(cwd) : undefined);

  // A fresh server and transport per request: stateless mode, so nothing is
  // shared between concurrent callers.
  const server = buildServer({ defaultProject });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  // Tear both down when the response finishes, or a long-lived gateway leaks
  // one server per request.
  res.on('close', () => {
    // Nobody awaits these, so a rejection here would be nobody's to catch.
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });

  try {
    // Refused on the announced size, with a status. Reading first and cutting
    // the socket once the limit was passed gave the client a connection error
    // and nothing to tell it why.
    const announced = Number(req.headers['content-length']);
    if (Number.isFinite(announced) && announced > MAX_MCP_BODY_BYTES) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(jsonRpcError(-32600, `Request too large (${announced} bytes; limit ${MAX_MCP_BODY_BYTES})`));
      return;
    }
    const raw = await readBody(req, MAX_MCP_BODY_BYTES);
    let body: unknown;
    try {
      body = raw.length ? JSON.parse(raw) : undefined;
    } catch {
      // Not the parser's message: it quotes the body.
      log.warn('request body is not JSON', { length: raw.length });
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(jsonRpcError(-32700, 'Bad request: the request could not be handled; see the gateway log'));
      return;
    }
    withholdInternalErrors(transport);
    // After it, so that it sees an answer as the tool gave it.
    noteLoads(req, body, defaultProject, transport);
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error('request failed', { error: forLog(message) });
    if (err instanceof BodyTooLarge) {
      refuseUnread(req, res, 413, jsonRpcError(-32600, `Request too large (limit ${MAX_MCP_BODY_BYTES} bytes)`));
      return;
    }
    if (!res.headersSent) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(jsonRpcError(-32700, 'Bad request: the request could not be handled; see the gateway log'));
    } else {
      res.end();
    }
  }
}

async function main(): Promise<void> {
  // Refuse to start unauthenticated. An open gateway is worse than no gateway:
  // it is a write path into memory reachable by every container on the bridge.
  if (!TOKEN) {
    console.error(
      'JARILO_GATEWAY_TOKEN is not set. Refusing to start an unauthenticated gateway.\n' +
      'Generate one with:  export JARILO_GATEWAY_TOKEN=$(openssl rand -hex 16)',
    );
    process.exit(1);
  }

  // The configured owner and the private projects are read now, so that a
  // config.json that cannot be read stops the start and is not found out by
  // every request after it. The owner read here is the one requests run as.
  try {
    configuredOwner();
    privateProjects();
  } catch (err) {
    console.error(`Refusing to start the gateway: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  // In the image: no start on a store that holds records while nobody has said which projects
  // are private. Before the port is bound, so before anything runs, the start-up sweep included.
  {
    const guard = await guardPrivateProjects({
      env: process.env,
      home: JARILO_HOME,
      store: storeLabel(QDRANT_URL, COLLECTION),
      count: async () => {
        // The store may still be starting beside this container: ask for up to 30 s.
        for (let attempt = 0; attempt < 15; attempt++) {
          try {
            // A store that answers and refuses is not one to wait for: said at once, and said as what it is.
            const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
            if (await probeRedis(redisAuthOptions(redisUrl), redisUrl, 3_000) === 'refused') return 'refused';
            const qdrant = rawQdrant();
            if (!(await qdrant.collectionExists(COLLECTION)).exists) return 0;
            return (await qdrant.count(COLLECTION, { exact: true })).count;
          } catch (err) {
            if (isStoreAuthError(err)) return 'refused';
            await new Promise((resolve) => setTimeout(resolve, 2_000));
          }
        }
        return null;
      },
    });
    if (!guard.ok) {
      console.error(guard.message);
      process.exit(1);
    }
    if (guard.wrote) log.info('the store is empty: config.json now says no project is private', { home: JARILO_HOME });
  }

  // Read once, here: a new certificate takes a restart.
  const tls = readTlsSettings(process.env);
  if (tls.mode === 'error') {
    console.error(tls.message);
    process.exit(1);
  }

  // The last line of defence. Everything a request does is inside a try, but a
  // promise nobody awaited — inside a dependency, on a socket that closed — is
  // outside all of them, and node's answer to an unhandled rejection is to end
  // the process, for everyone. It is logged, and survived.
  process.on('unhandledRejection', (reason) => {
    log.error('unhandled rejection survived', { error: forLog(reason instanceof Error ? reason.message : String(reason)) });
  });

  const onRequest = async (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ): Promise<void> => {
    // The container's health check, and a proxy's. No token, no work, no log
    // line, and nothing in the answer about stores, users or version.
    if (req.method === 'GET' && (req.url ?? '').split('?')[0] === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok\n');
      return;
    }

    const auth = req.headers.authorization ?? '';
    const presented = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';

    let identity: ReturnType<typeof authenticate> = null;
    try {
      identity = presented ? identify(presented) : null;
    } catch (err) {
      // An installation whose own owner is misconfigured cannot say who anyone
      // is. Refuse the request, in the log too, rather than die on it.
      refusals.broken.note('authentication could not run', { error: forLog(err instanceof Error ? err.message : String(err)) });
    }
    if (!identity) {
      refusals.unauthenticated.note('rejected unauthenticated request', {
        method: req.method,
        // Without the query: it can hold the caller's directory.
        url: req.url?.split('?')[0].slice(0, 200),
        remote: req.socket.remoteAddress,
      });
      res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
      res.end(jsonRpcError(-32001, 'Unauthorized: valid bearer token required'));
      return;
    }

    // Strict from the moment anyone besides the operator is on record, and never
    // switched back off: a process that has served several owners must not go
    // back to treating records with no owner as its own.
    if (strictWhenShared()) log.info('users are on record: strict owner mode is on for this process');

    // Everything the request does — the tools it calls, the transcript it
    // uploads — it does as its caller, and as nobody else.
    // Nothing a request does may end the process. serve() answers its own
    // errors; this is for the one it did not expect.
    try {
      await runAsOwner(identity.owner, () => serve(req, res), { admin: identity.admin });
    } catch (err) {
      log.error('request failed outside its own error handling', {
        error: forLog(err instanceof Error ? err.message : String(err)),
      });
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(jsonRpcError(-32603, 'Internal error'));
      } else {
        res.end();
      }
    }
  };

  const httpServer = tls.mode === 'on' ? createHttpsServer(tls.options, onRequest) : createServer(onRequest);

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRNOTAVAIL' || err.code === 'EADDRINUSE') {
      console.error(
        `Cannot bind ${HOST}:${PORT} (${err.code}).\n` +
        'Set JARILO_GATEWAY_HOST to an address this machine actually has — the docker bridge ' +
        'is 172.17.0.1 on Linux, host.docker.internal on Docker Desktop — and ' +
        'JARILO_GATEWAY_PORT if 8801 is taken.',
      );
      process.exit(1);
    }
    console.error('gateway error:', err.message);
    process.exit(1);
  });

  httpServer.listen(PORT, HOST, () => {
    // Mirror the module-level defaults in store.ts / redis.ts so the operator
    // sees what the gateway will actually talk to, not an empty env var.
    const collection = process.env.QDRANT_COLLECTION ?? 'jarilo_memories';
    const redisPrefix = process.env.REDIS_PREFIX ?? 'jarilo';
    const scheme = tls.mode === 'on' ? 'https' : 'http';
    log.info('gateway listening', {
      host: HOST, port: PORT, collection, redisPrefix, ...(tls.mode === 'on' ? { scheme } : {}),
    });
    console.error(`Jarilo sandbox gateway on ${scheme}://${HOST}:${PORT}/mcp`);
    // The defaults ARE the intended configuration now — shared personal
    // universe — so these print the effective values, not a warning.
    console.error(`  collection: ${collection}`);
    console.error(`  redis prefix: ${redisPrefix}`);
    const notice = exposureNotice(HOST, tls.mode === 'on', process.env[PLAIN_HTTP]);
    if (notice) {
      if (notice.level === 'warn') log.warn(notice.message);
      else log.info(notice.message);
      console.error(notice.message);
    }

    // Once now, and then on a timer: what waits in the queue does not need the
    // next upload to be found.
    const sweep = sweepSettings(process.env.JARILO_GATEWAY_SWEEP_MS, process.env.JARILO_GATEWAY_SWEEP_FLOOR_MS);
    if (sweep.note) log.warn(sweep.note);
    if (sweep.ms > 0) {
      startSweep();
      setInterval(startSweep, sweep.ms).unref();
    }
  });

  // What clients.json is still owed goes out with a clean exit.
  process.on('exit', flushClients);

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      log.info('gateway shutting down', { signal });
      refusals.flush();
      httpServer.close(() => process.exit(0));
    });
  }
}

main().catch((err) => {
  log.error('gateway fatal', err instanceof Error ? err.message : err);
  console.error('gateway fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
