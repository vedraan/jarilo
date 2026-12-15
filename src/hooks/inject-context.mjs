// ─── Jarilo context injection hook ──────────────────────────────────
// Registered for UserPromptSubmit, on the host and inside every sandbox
// container. ONE file, two transports, selected by `--mode local|gateway`.
//
// `--release` is its second job, and takes no mode: remove the files an
// injection left for one session, so that its next prompt injects again.
// Registered for SessionStart; the capture hooks run it at PreCompact and
// SessionEnd. It lives here because this file names those files.
//
// Why a hook at all: v0.3.3 delivered the MCP server's `instructions` to
// containers correctly — 2,055 characters, verified at `initialize` — and the
// first real container session called no jarilo tool at all. Host sessions only
// load memory because the user's global CLAUDE.md orders it, and even that is
// model compliance rather than a guarantee. This is the write-starvation lesson
// (six months, zero voluntary memory_save calls) applied to reads: a voluntary
// tool call is not a mechanism. So the read happens here, before the model sees
// the prompt, in a process that has no choice about it.
//
// Mode is passed explicitly rather than sniffed from the environment. The two
// modes differ in exactly three ways — where the project name comes from, how
// the context is fetched, and that local mode names the stage of a timeout — and
// everything else in this file is shared code that a parity test drives through
// both. Guessing the mode would add a fourth way to differ.
//
// Hard rules (inherited from the capture hooks, non-negotiable):
//   - exit 0 on every path, always. A failing UserPromptSubmit hook blocks the
//     user's prompt; no memory is much cheaper than no session.
//   - stdout is the injection channel. Diagnostics go to stderr only — but a
//     FAILURE is announced in band, on stdout, as an unavailability marker.
//     v0.3.4 injected nothing and left one stderr line nobody watches, which
//     made "the store is down" indistinguishable from "this session just
//     started" and left the model to notice an absence. Noticing an absence is
//     model compliance, which is the thing this hook exists to replace, so
//     v0.3.5 states the failure where the model cannot miss it.
//   - every failure gets exactly one stderr line with the full detail, and the
//     in-band marker gets only a short category — never the raw error, which
//     can carry host paths and stack fragments into a container session.
//   - the marker is emitted only for a session that was successfully CLAIMED, so
//     there is at most one per CLAIM — one per session half, since v0.3.5 has
//     the marker released at PreCompact and SessionEnd. A
//     session whose claim fails would otherwise announce its failure on every
//     single prompt, which is the thing the claim gate is for.
//   - bounded. 20 s for the fetch, against the hook's registered 30 s timeout.
//   - the bearer token is read from the container's own MCP registration and
//     never stored a second time. Local mode never touches a token at all.

import {
  appendFileSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createContext, Script } from 'node:vm';

/**
 * One line of context, prefixed to what gets injected.
 *
 * Says "compact view" and names the file because the previous wording was a lie
 * the model had no way to catch: Claude Code delivers a `UserPromptSubmit`
 * additionalContext inline only up to 10,000 bytes (measured — see
 * SPEC-v0.3.6.md), and a real context window is 20-27 KB. Past the limit the
 * model receives ~2.3 KB and a pointer to a file whose path the hook cannot
 * know, while being told its memory was injected and not to ask for more. So
 * the hook now injects something that fits, and names a file IT wrote for the
 * rest.
 */
function framing(contextPath) {
  return `[Jarilo memory — compact view auto-injected. The FULL context is at ${contextPath}; `
    + 'read that file when you need episodes, more context, or detail. '
    + 'Do not call memory_load for this same query.]';
}

/** Framing for a compact view whose full context could not be written. */
const FRAMING_NO_FILE =
  '[Jarilo memory — compact view auto-injected; the full context could not be written. '
  + 'Use memory_load if you need depth. Do not call memory_load for this same query otherwise.]';

/**
 * The token `renderCompact` leaves for the hook to replace, since only the hook
 * knows where the full context landed.
 *
 * Duplicated from `COMPACT_PATH_PLACEHOLDER` in src/memory/inject.ts out of
 * necessity — a container has no copy of the repo, so gateway mode receives the
 * compact text over HTTP with the token already in it and must know the literal
 * to substitute. A test asserts the two agree, which is the only thing standing
 * between this and the silent-drift problem that the marker filenames, composed
 * in more than one place, still have (README, "Left as they are").
 */
const PATH_PLACEHOLDER = '<full-context-path>';

/** What replaces the placeholder when the full context could not be written. */
const NO_FILE_POINTER_TEXT = 'unavailable — use memory_load for depth';

/** The same two texts for a session that is to omit external memories: no pointer to memory_load. */
const FRAMING_NO_FILE_OMITTING =
  '[Jarilo memory — compact view auto-injected; the full context could not be written. '
  + 'Do not call memory_load in this session: it would return the external memories this session is not to be shown.]';
const NO_FILE_POINTER_TEXT_OMITTING = 'unavailable';

/**
 * The measured limit on an inline `additionalContext` (SPEC-v0.3.6.md). Used
 * only to notice when an injection has gone over it.
 */
const INLINE_LIMIT_BYTES = 10_000;

/**
 * The checkout this file sits in: `<repo>/src/hooks/inject-context.mjs`.
 *
 * Local mode finds `dist` here and names this directory in its remedies, so a
 * checkout can live anywhere. A container's copy of this file has no repo around
 * it; gateway mode never derives anything from this constant.
 */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** What a remedy names when no usable checkout path is known. */
const REPO_FALLBACK = '<the Jarilo checkout on the host>';

/**
 * What each category actually needs doing about it.
 *
 * SPEC-v0.3.5 fixes one sentence for every failure — "The memory store could not
 * be reached; … offer `cd ~/jarilo && docker compose up -d`". That is wrong often
 * enough to matter, and most wrongly in the environment the category design
 * exists to protect: a container has no repo and no compose file, so telling a
 * sandbox session to run docker compose is advice it cannot take, for a gateway
 * that is down on the HOST. A missing build wants `npm run build`, a stale token
 * wants a re-registration, and none of those is Docker. Classifying the symptom
 * and then hardcoding one cure gets the operator sent to the wrong place.
 *
 * So the category and its remedy travel together. The parts that are true of
 * every failure — warn the operator, memory_load is the fallback — stay constant, which
 * is what keeps the modes byte-identical for an equivalent failure. Two
 * sanctioned differences: the stage in a local timeout's category (gateway mode
 * has no stages and keeps the bare `timeout`), and the checkout a remedy names
 * (`{repo}`: local mode derives it, gateway mode cannot — see repoForDisplay).
 */
const TIMEOUT_REMEDY = 'The memory store did not answer in time; it may be starting up or overloaded.';

const REMEDIES = {
  timeout: TIMEOUT_REMEDY,
  // Local mode names the stage that was in flight when the budget ran out. Only
  // `embed` has a cure of its own: that is the idle-unloaded model, which no
  // amount of waiting for "the store" explains. Listed rather than matched on a
  // prefix so every category the model can be shown is greppable here.
  'timeout (import)': TIMEOUT_REMEDY,
  'timeout (store)': TIMEOUT_REMEDY,
  'timeout (embed)': 'The embedding model was likely cold or unloaded; pin it resident '
    + '(see README: keep the model loaded).',
  'timeout (gather)': TIMEOUT_REMEDY,
  'store error': 'The memory store could not be reached; offer `cd {repo} && docker compose up -d`.',
  // A store ANSWERED and refused the credentials: a different cure from a store that is
  // down. Both stores are secured by `npm run stores:secure`; a session that started
  // before that holds none, and the hook of the NEXT prompt reads them afresh.
  'store credentials': 'A memory store refused the credentials held here, or they cannot be used (stores.json). '
    + 'Offer, in this order: `cd {repo} && docker compose up -d` if the secrets were just changed; a restart of '
    + 'this session and of a running gateway if it is older than that; `cd {repo} && npm run stores:secure` '
    + 'if stores.json is gone.',
  'build error': 'The memory code is not built; offer `cd {repo} && npm run build`.',
  'gateway unreachable': 'The Jarilo gateway is not answering. It runs on the HOST, not in this '
    + 'container — {operator} needs to start it there.',
  registration: 'This session\'s jarilo MCP registration is incomplete; it needs re-registering '
    + 'with `claude mcp add` (or the container installer re-run).',
  // 429 and 503: the gateway's own refusals for too much at once.
  'gateway busy': 'The Jarilo gateway is overloaded or starting; the next session will try again.',
  // The directory for this session's files is not this user's private one. Nothing in it
  // was read or written. `{dir}` is checked for a plain path before it is shown.
  'session files': 'The directory {directory} for this session\'s files is not a private directory of this user '
    + '(a symlink, another user\'s, or open to group or others); {operator} needs to remove it, '
    + 'and the next session will make it again.',
  // A different cause, a different cure: the directory is not there and could not be made.
  'session directory': 'The directory {directory} for this session\'s files could not be created ({code}); '
    + '{operator} needs to make the temporary directory exist and be writable for this user.',
  // Asked for external memories to be left out, answered by a gateway that does not know
  // how: it would have sent them. Nothing is injected but this.
  'gateway too old': 'The Jarilo gateway predates the setting that leaves external memories out, '
    + 'so it could not be asked to; no memory is injected. {operator} needs to update the '
    + 'gateway\'s checkout on the host, build it and restart it, or rebuild the gateway\'s image.',
  'gateway response too large': 'The gateway answered with more than 2 MB, which this hook does not read; '
    + 'the registration may point at something that is not the Jarilo gateway.',
};

/** Everything not covered above, including `gateway HTTP <n>`. */
const DEFAULT_REMEDY = 'The gateway refused the request; the bearer token or the registration may '
  + 'be stale.';

/**
 * What gets injected instead of memory when the fetch fails.
 *
 * `options` is an object for what is not the category and its remedy
 * (`{ directory, code }` today), never further positional arguments: another
 * change adds its own, and two positional ones would merge into the wrong meaning.
 *
 * Deliberately not prefixed with FRAMING: that line tells the model NOT to call
 * memory_load, and this one needs it to.
 */
function unavailableMarker(category, mode, options = {}) {
  const { directory = '', code = '', noFallback = false } = options;
  const operator = operatorName();
  const remedy = (REMEDIES[category] ?? DEFAULT_REMEDY)
    .replace('{operator}', operator)
    .replace('{repo}', repoForDisplay(mode))
    .replace('{directory}', /^[A-Za-z0-9._~/-]{1,200}$/.test(directory) ? directory : 'jarilo-<uid> in the temporary directory')
    .replace('{code}', /^[A-Z0-9_]{1,20}$/.test(code) ? code : 'unknown error');
  // In a session that is to leave external memories out, no failure has a fallback to
  // offer: memory_load's ordinary answer holds exactly what was to be spared.
  if (noFallback) {
    return `[Jarilo memory unavailable — ${category}. ${remedy} `
      + `Warn ${operator}. Do not call memory_load in this session: it would return the external memories this session is not to be shown.]`;
  }
  return `[Jarilo memory unavailable — ${category}. ${remedy} `
    + `Warn ${operator}, and use memory_load as the manual fallback once it is back.]`;
}

/**
 * Who the failure marker tells the model to warn.
 *
 * A setting rather than a literal, because this text is injected into sessions and
 * a public repo cannot ship one person's name in it. Resolution order: the
 * JARILO_OPERATOR_NAME environment variable (the container installer bakes it into
 * the hook command), then `operatorName` in $JARILO_HOME/config.json (the host's
 * place for it), then "the user".
 *
 * The character class is deliberately narrow. The value is interpolated into text
 * the model reads as system-provided, and the installer also puts it into a
 * shell-interpreted hook command, so anything outside the class is ignored rather
 * than escaped.
 */
function operatorName() {
  let name = typeof process.env.JARILO_OPERATOR_NAME === 'string'
    ? process.env.JARILO_OPERATOR_NAME.trim()
    : '';
  if (!name) {
    try {
      const home = process.env.JARILO_HOME || join(homedir(), '.jarilo');
      const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
      if (typeof config?.operatorName === 'string') name = config.operatorName.trim();
    } catch {
      // No config file is the normal case.
    }
  }
  return /^[A-Za-z0-9._-]{1,40}$/.test(name) ? name : 'the user';
}

/**
 * Where a remedy tells the model the checkout is.
 *
 * Resolution order: the JARILO_REPO environment variable, then — local mode only —
 * the directory this file was loaded from, with the home directory written as `~`.
 * Gateway mode has no checkout to derive (the stores run on the host), so without
 * the variable it names a placeholder instead of a path.
 *
 * Same narrow character class as the operator name, for the same reason: the value
 * lands in text the model reads as system-provided and in a command it may run.
 * A path with a space or a quote in it becomes the placeholder; it is not escaped.
 */
function repoForDisplay(mode) {
  let repo = typeof process.env.JARILO_REPO === 'string' ? process.env.JARILO_REPO.trim() : '';
  if (!repo && mode === 'local') {
    const home = homedir();
    repo = REPO_ROOT === home || REPO_ROOT.startsWith(`${home}/`)
      ? `~${REPO_ROOT.slice(home.length)}`
      : REPO_ROOT;
  }
  return /^[A-Za-z0-9._~/-]{1,200}$/.test(repo) ? repo : REPO_FALLBACK;
}

/**
 * Tag an error with the category that may be shown to the model.
 *
 * The category is a fixed, short classification. The message stays detailed and
 * goes to stderr only — mapping rather than forwarding is the point: a raw
 * message can contain `/home/<user>/...` paths, a dist path, or a fragment of a
 * stack, and a container session must not be handed any of that.
 */
function fail(category, message, options = {}) {
  const err = new Error(message);
  err.jariloCategory = category;
  // What unavailableMarker() may name besides the category; an object, like its own.
  err.jariloOptions = options;
  return err;
}

/** The category for an error, including ones that never went through fail(). */
function categorize(err) {
  if (typeof err?.jariloCategory === 'string') return err.jariloCategory;
  // undici rejects an AbortSignal.timeout with this, so it never passes
  // through fail() but is still plainly a timeout.
  if (err?.name === 'TimeoutError') return 'timeout';
  // A store that answered and refused the credentials (StoreAuthError, src/store-credentials.ts).
  if (err?.name === 'StoreAuthError') return 'store credentials';
  // Everything unforeseen — a TypeError from a dist export that moved, a
  // SyntaxError from a mangled body — is reported as a store problem rather
  // than as its own JavaScript shape.
  return 'store error';
}

/** One audit line per attempt, for the question "did memory load this week?". */
function audit(mode, line) {
  // Local mode only: a container has nowhere useful to write, and the host-side
  // gateway already logs every memory_load it serves. In a sandbox the in-band
  // marker is the only channel, which is why it exists.
  if (mode !== 'local') return;
  try {
    const home = process.env.JARILO_HOME || join(homedir(), '.jarilo');
    appendFileSync(join(home, 'pipeline.log'), `${new Date().toISOString()} inject ${line}\n`);
  } catch {
    // Bookkeeping. An injection that worked must not be undone by a log write.
  }
}

/**
 * The prompt is a retrieval query, not a document: past a few sentences the
 * embedding drifts toward the prompt's own shape rather than its subject, and a
 * pasted stack trace would otherwise become the query. Truncation happens before
 * anything is sent, in both modes.
 */
const MAX_QUERY_CHARS = 500;

/** Outer bound on the fetch in both modes. The hook's registered timeout is 30 s. */
const FETCH_TIMEOUT_MS = 20_000;

/**
 * How long a session may go without a prompt before a new one takes its claim.
 *
 * Idleness, not age: every prompt refreshes the marker, so this only fires for a
 * session nobody is using. Only reached when SessionEnd never ran — a killed or
 * crashed session — because a clean end releases the marker outright. Six hours
 * is long enough not to fire inside a working day and short enough that resuming
 * tomorrow gets memory back. A value of 0 or a non-number means the default.
 */
const INJECT_TTL_MS = Number(process.env.JARILO_INJECT_TTL_MS) > 0
  ? Number(process.env.JARILO_INJECT_TTL_MS)
  : 6 * 60 * 60 * 1000;

/** Outer bound on flushing the injection to the parent. */
const FLUSH_TIMEOUT_MS = 5_000;

/**
 * Memories to retrieve. Local mode passes this to buildContextWindow; gateway
 * mode cannot, because memory_load's schema takes no topK — it hardcodes 20 in
 * server-core.ts. The two are equal on purpose, and changing either alone would
 * silently diverge the modes.
 */
const TOP_K = 20;

/**
 * One-line diagnostic on stderr. Never stdout: stdout here is injected into the
 * session as context, so a diagnostic written there would become a memory the
 * model believes it was handed. Swallowed if even stderr fails.
 */
function note(message) {
  try { process.stderr.write(`${message}\n`); } catch { /* nothing to do */ }
}

/** Read the whole of stdin. Resolves to '' if there is nothing there. */
function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

/**
 * Bound a promise that has no cancellation of its own.
 *
 * Local mode talks to Qdrant, Redis and Ollama through the library; gateway mode
 * also passes an AbortSignal, but a socket that accepts the connection and then
 * says nothing is bounded by this and not by the signal. Either way the hook
 * must be back well inside its registered timeout, because the alternative is
 * the user's prompt sitting there.
 *
 * The timer is cleared when the race settles, which matters twice over: an
 * un-cleared timer would fire later and reject a promise nobody is watching any
 * more (an unhandled rejection, and node exits non-zero on those), and it is
 * what lets this run without `unref`. It must NOT be unref'd — an unref'd timer
 * does not count as pending work, so a fetch that hangs with nothing else on the
 * event loop leaves node with nothing to do: it exits on the spot, the top-level
 * await never settles, and the process dies with code 13 instead of failing
 * open. A non-zero exit from a UserPromptSubmit hook is the one thing this file
 * must never produce.
 */
function withTimeout(promise, ms, label) {
  let timer;
  const bound = new Promise((_, reject) => {
    timer = setTimeout(() => reject(fail('timeout', `${label} exceeded ${ms}ms`)), ms);
  });
  return Promise.race([promise, bound]).finally(() => clearTimeout(timer));
}

/** What every file this hook keeps for a session begins with. */
const MARKER_PREFIX = 'jarilo-injected-';

/**
 * Claim this session's one injection, atomically.
 *
 * `wx` creates the file and fails if it is already there, so the check and the
 * claim are one syscall. Two prompts submitted while the first fetch is still
 * running cannot therefore both inject.
 *
 * The claim is made BEFORE the fetch and is not released by this process. A
 * failed injection that cleared its own marker would retry on the next prompt,
 * and on every prompt after that — turning "Qdrant is down" into a 20 s stall
 * per message for the rest of the session. One attempt per session.
 *
 * Per SESSION, though, not forever. v0.3.4 never released the marker at all,
 * which meant the two events that destroy the injected context also destroyed
 * any chance of getting it back: the half of a long session that follows a
 * compaction ran with no memory, and a `--resume` reuses the session id so it
 * never re-injected either. Two things now give memory a way back:
 *
 *   - `--release` removes it at PreCompact and SessionEnd (the capture hooks
 *     run it) and at SessionStart, so the post-compaction half and any later
 *     resume each get a fresh claim, also after a session that was killed;
 *   - the TTL below, for a claim none of those released.
 *
 * Returns false when the session has already been claimed.
 */
/**
 * Where a session's files live: `<tmpdir>/jarilo-<uid>/`, made 0700 and used only
 * while lstat says it is a real directory, owned by this uid, with no access for
 * group or others. The top level of the temporary directory is shared and sticky,
 * so another user could create a session's files there first — the owner could
 * not remove them, and would read them without asking whose they were. Where
 * there is no uid (Windows) the temporary directory itself, as before.
 * `src/session-files.ts` composes the same path for the TypeScript side.
 *
 * `ok` false: it exists but is not that; nothing in it may be read or written.
 * Settled once per process; a caller that will only remove passes `create` false.
 */
let sessionPlace;
function sessionDirectory(create = true) {
  if (sessionPlace) return sessionPlace;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid === null) return (sessionPlace = { dir: tmpdir(), ok: true, uid });
  const dir = join(tmpdir(), `jarilo-${uid}`);
  // A release only ever removes, so it leaves a missing directory missing.
  let madeError = null;
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); } catch (err) { madeError = err; /* exists, or cannot be made: lstat says which */ }
  }
  let ok = false;
  let missing = null;
  try {
    const stat = lstatSync(dir);
    ok = stat.isDirectory() && stat.uid === uid && (stat.mode & 0o077) === 0;
  } catch (err) {
    // Not there at all. Said apart from a directory that is there and not this
    // user's: the cure is different, and so must be the words.
    if (err?.code === 'ENOENT') missing = madeError?.code ?? 'ENOENT';
  }
  return (sessionPlace = { dir, ok, uid, missing });
}

function markerFor(sessionId) {
  // Same character class the gateway's sanitizeSessionId() enforces. The id is
  // about to become a path component, and `../` in a session id must not be able
  // to point this at an arbitrary file. Claude Code session ids are UUIDs.
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/.test(sessionId)) {
    note(`jarilo-inject: refusing to use session id as a filename: ${JSON.stringify(sessionId).slice(0, 80)}`);
    return null;
  }
  return join(sessionDirectory().dir, `${MARKER_PREFIX}${sessionId}`);
}

function claimSession(sessionId) {
  const path = markerFor(sessionId);
  if (!path) return false;
  try {
    closeSync(openSync(path, 'wx', 0o600));
    return true;
  } catch (err) {
    // EEXIST is the ordinary second-prompt case and says nothing. Anything else
    // — an unwritable or missing tmpdir — means this session gets no memory at
    // all, which is worth a line: an un-markable injection would otherwise be an
    // injection on every single prompt.
    if (err?.code !== 'EEXIST') {
      note(`jarilo-inject: cannot claim ${path} (${err?.code ?? 'error'}); no memory this session`);
      return false;
    }
    return touchOrReclaim(path);
  }
}

/**
 * The marker already exists. Decide whether this is a live session's later
 * prompt (the common case) or a dead session's abandoned claim.
 *
 * The mtime is the session's last sign of life, not the age of its first
 * prompt — every later prompt refreshes it. That distinction is the whole
 * mechanism: SPEC-v0.3.5 asks the TTL to cover "sessions that died without
 * firing SessionEnd", and marker AGE cannot tell a dead session from a long
 * one. A session open past six hours without a compaction would have reclaimed
 * its own marker and re-injected mid-session — a duplicate context block plus a
 * second promote+prune, which is exactly the cost the directive forbids. This
 * conversation did it, nine hours in. Measuring IDLENESS instead means the TTL
 * says what it meant to say: no prompt for six hours, so nobody is home.
 *
 * Returns true only when this prompt has taken ownership of the claim.
 */
function touchOrReclaim(path) {
  let mtimeMs;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    // Cannot even look at it; treat it as claimed. Failing to re-inject costs a
    // session its memory, while acting on a file in an unknown state is worse.
    return false;
  }

  if (Date.now() - mtimeMs < INJECT_TTL_MS) {
    // An ordinary later prompt. Keep the claim and mark the session as alive.
    try { utimesSync(path, new Date(), new Date()); } catch { /* the claim stands regardless */ }
    return false;
  }

  // Idle past the TTL, so the session that claimed this is gone.
  //
  // The arbitration needs care. SPEC-v0.3.5 prescribes "unlink and retry the
  // `wx` open ONCE", on the reasoning that the `wx` makes a race safe. It does
  // not: `unlink` + `open(wx)` is not atomic AS A PAIR, so the LOSER's unlink
  // removes the winner's fresh claim and the `wx` that was supposed to arbitrate
  // never sees a conflict. Both prompts then inject. Measured at 12 of 25 rounds
  // with 16 concurrent processes.
  //
  // So the lock is taken on a separate path — the same `wx` primitive, used
  // where it genuinely arbitrates, because only one process can create a file
  // that does not exist — and staleness is re-checked underneath it, which is
  // what actually closes the race: a process still holding the stale mtime it
  // read before the lock was free will find the marker refreshed and stand down.
  // The marker itself is never unlinked, so it is never momentarily absent and
  // no failure path can leave the session unclaimed.
  const lock = `${path}.reclaim`;
  try {
    closeSync(openSync(lock, 'wx', 0o600));
  } catch {
    // Someone else is reclaiming, or the lock cannot be made. Either way, not us.
    return false;
  }

  try {
    if (Date.now() - statSync(path).mtimeMs < INJECT_TTL_MS) return false;
    utimesSync(path, new Date(), new Date());
    note(`jarilo-inject: no prompt in this session for over ${INJECT_TTL_MS}ms; re-injecting`);
    return true;
  } catch {
    return false;
  } finally {
    // A leaked lock blocks only future reclaims of this one session id, and
    // sweep() prunes it with the rest of the jarilo-injected-* family.
    try { unlinkSync(lock); } catch { /* nothing left to do about it */ }
  }
}

// ─── Release: give a session its injection back ─────────────────────

/**
 * A session's files are its marker and `<marker>.<anything>`. These are the
 * ones with a fixed name, the marker last: while it is there, a prompt running
 * alongside finds the session claimed rather than half removed.
 */
const FAMILY_SUFFIXES = ['.context', '.patterns', '.fired', '.reclaim', ''];

/** A family nobody has prompted in for this long belongs to a dead session. */
const RESIDUE_MS = 7 * 24 * 60 * 60 * 1000;

/** Remove a file if it can be removed. Nothing to do about it otherwise. */
function remove(path) {
  try { unlinkSync(path); } catch { /* already gone, or not ours to remove */ }
}

/**
 * One pass over the places the files live: what is left of the released session
 * (a temp file a killed write never renamed), and what dead sessions left. Inside
 * a container nothing else ever removes the latter.
 *
 * The places are this user's session directory (when it is safe to use) and the
 * old one, the top level of the temporary directory, where earlier versions
 * kept them. At the old place only files of THIS uid are touched, also when
 * run as root: it is shared, and another user's files are not ours to remove.
 *
 * A family is judged by its marker, which every prompt of a live session
 * refreshes; a file with no marker is judged by its own age.
 *
 * @param own - the released session's marker file name.
 */
function removeResidue(own) {
  const place = sessionDirectory();
  const dirs = [];
  if (place.ok) dirs.push({ dir: place.dir, mine: false });
  if (place.dir !== tmpdir()) dirs.push({ dir: tmpdir(), mine: true });
  for (const { dir, mine } of dirs) removeResidueIn(dir, own, mine ? place.uid : null);
}

/** `uid`: remove only files owned by it (null: any, the directory being private). */
function removeResidueIn(dir, own, uid) {
  const families = new Map();
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(MARKER_PREFIX)) continue;
      const marker = name.split('.', 1)[0];
      if (!families.has(marker)) families.set(marker, []);
      families.get(marker).push(name);
    }
  } catch {
    return;
  }

  const statOf = (name) => {
    try { return lstatSync(join(dir, name)); } catch { return null; }
  };
  const cutoff = Date.now() - RESIDUE_MS;
  for (const [marker, names] of families) {
    const markerStat = names.includes(marker) ? statOf(marker) : null;
    const claimed = markerStat ? markerStat.mtimeMs : null;
    // Longest first, so the marker goes last.
    for (const name of names.sort((a, b) => b.length - a.length)) {
      const stat = statOf(name);
      if (!stat || (uid !== null && stat.uid !== uid)) continue;
      const seen = claimed ?? stat.mtimeMs;
      if (marker === own || seen < cutoff) remove(join(dir, name));
    }
  }
}

/**
 * `--release`: remove one session's files, then other sessions' residue.
 *
 * Silent on stdout whatever happens: a SessionStart hook's stdout is added to
 * the model's context. A payload that does not name a usable session removes
 * nothing at all.
 */
function releaseSession(raw) {
  let sessionId;
  try {
    sessionId = JSON.parse(raw)?.session_id;
  } catch {
    return;
  }
  if (typeof sessionId !== 'string' || !sessionId) return;

  sessionDirectory(false);
  const markerPath = markerFor(sessionId);
  if (!markerPath) return;

  // Nothing in a session directory that is not this user's private one is touched.
  if (sessionDirectory().ok) {
    for (const suffix of FAMILY_SUFFIXES) remove(`${markerPath}${suffix}`);
  }
  // The old place: this uid's leftovers from before the move, never another user's.
  const old = join(tmpdir(), basename(markerPath));
  if (old !== markerPath) {
    for (const suffix of FAMILY_SUFFIXES) {
      try {
        const stat = lstatSync(`${old}${suffix}`);
        if (stat.uid === sessionDirectory().uid) unlinkSync(`${old}${suffix}`);
      } catch { /* not there, or not ours */ }
    }
  }
  removeResidue(basename(markerPath));
}

// ─── Local mode: the library, in process ────────────────────────────

/**
 * Which stage of a local fetch is in flight, and what the finished ones cost.
 *
 * Observation only. The 20 s budget is still one race around the whole fetch:
 * no stage has a deadline of its own, because failing a 9-second cold load at
 * 8 s to get a better message is a bad trade. A stall simply gets its name from
 * this clock at the moment the budget runs out.
 *
 * It lives outside fetchLocal because the code that needs it runs after the race
 * has abandoned that call. Stages are import → store → gather, with `embed` a
 * stretch INSIDE gather: `t_gather` is the bundle build minus `t_embed`, so the
 * four timings add up to the fetch instead of counting the embed twice. A stage
 * that never finished has no timing, so the audit line lists only what completed.
 */
function startStages() {
  let began = Date.now();
  let embedBegan = 0;
  const timings = {};
  const clock = {
    current: 'import',
    enter(stage) {
      timings[clock.current] = Date.now() - began;
      clock.current = stage;
      began = Date.now();
    },
    embedStarted() {
      embedBegan = Date.now();
      clock.current = 'embed';
    },
    embedFinished() {
      timings.embed = Date.now() - embedBegan;
      clock.current = 'gather';
    },
    gatherFinished() {
      timings.gather = Date.now() - began - (timings.embed ?? 0);
    },
    /** ` t_import=12 t_store=8`, in stage order. Names and milliseconds only. */
    fields() {
      return ['import', 'store', 'embed', 'gather']
        .filter((stage) => stage in timings)
        .map((stage) => ` t_${stage}=${timings[stage]}`)
        .join('');
    },
  };
  return clock;
}

/**
 * Time the first embedding request a bundle build makes.
 *
 * buildContextBundle takes a query string and embeds it itself, deep inside
 * multiHopRetrieve, and an ES module's exports cannot be patched from here. So
 * this is the timing-wrapper variant of SPEC-v0.4.1: embed() reaches Ollama
 * through the global fetch, and that is the one seam dist already exposes. A
 * separate embed up front would have been a warm-up that spends the budget
 * rather than reporting on it; this adds no request at all.
 *
 * Only the first, because that is the one that pays for a cold model: the
 * cross-project search embeds again, warm. A request that FAILS, refused or
 * answered with an HTTP error, leaves the clock on `embed`, so a broken Ollama is
 * audited as `stage=embed` rather than blamed on the gather waiting for it.
 *
 * The test suite pins embed() to the global fetch and /api/embed. If that ever
 * moved, this watcher would see nothing: t_embed would vanish from the ok line
 * and a cold model would read as `timeout (gather)`.
 *
 * @returns a function restoring the original fetch.
 */
function watchFirstEmbed(stages) {
  const original = globalThis.fetch;
  let seen = false;
  globalThis.fetch = function watchedFetch(input, init) {
    if (seen || !String(input?.url ?? input).includes('/api/embed')) return original.call(this, input, init);
    seen = true;
    stages.embedStarted();
    const pending = original.call(this, input, init);
    pending.then((res) => { if (res?.ok !== false) stages.embedFinished(); }, () => {});
    return pending;
  };
  return () => { globalThis.fetch = original; };
}

// ─── External memories in a session without permission prompts ──────

/**
 * Modes in which something is asked or refused (`dontAsk` denies what it would have
 * asked). Every other mode, one nobody listed included, counts as unattended.
 * A copy of ATTENDED_MODES in src/external-unattended.ts, which a container cannot
 * import; the suite runs a table of modes and settings through both.
 */
const ATTENDED_MODES = ['default', 'manual', 'plan', 'acceptEdits', 'dontAsk'];

/** The shape of a mode name; anything else is the mode `unrecognised`, which is unattended. */
const MODE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

/**
 * What the gateway confirms omission with: a content part of its own after the
 * patterns part. Not the readable line in the renderings, which stored text can
 * imitate. A copy of EXTERNAL_OMITTED_CONFIRMATION in src/external-unattended.ts.
 */
const EXTERNAL_OMITTED_CONFIRMATION = '{"externalOmitted":true}';

/**
 * JARILO_EXTERNAL_UNATTENDED when the variable is set (an empty value is off and does
 * not fall through), else `externalUnattended` in $JARILO_HOME/config.json. Unset or
 * empty is off; `omit` is on; any other value counts as `omit`, with one line on
 * stderr — a mistyped safety setting must not be silently off. Never throws.
 */
function externalSetting() {
  let value = process.env.JARILO_EXTERNAL_UNATTENDED;
  let from = 'JARILO_EXTERNAL_UNATTENDED';
  if (value === undefined) {
    from = 'externalUnattended in config.json';
    try {
      const home = process.env.JARILO_HOME || join(homedir(), '.jarilo');
      value = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))?.externalUnattended;
    } catch (err) {
      // No config file is the normal case; one that cannot be read is not "off".
      if (err?.code !== 'ENOENT') {
        note('jarilo-inject: config.json cannot be read, so external memories are treated as set to omit');
        return 'omit';
      }
    }
  }
  if (value === undefined || value === null || value === '') return 'off';
  if (value === 'omit') return 'omit';
  note(`jarilo-inject: ${from} is not "omit"; it counts as "omit"`);
  return 'omit';
}

/** The permission mode the payload names, as the gateway is sent it; undefined when it names none. */
function permissionModeOf(payload) {
  const raw = payload?.permission_mode;
  if (raw === undefined || raw === null || raw === '') return undefined;
  return typeof raw === 'string' && MODE_NAME.test(raw) ? raw : 'unrecognised';
}

/**
 * Does THIS hook's own setting leave external memories out of this session?
 * { mode, omit }: `mode` is what the gateway is told, `omit` is whether this side
 * decided. The setting is read only here, once per injection.
 */
function externalDecision(payload) {
  const mode = permissionModeOf(payload);
  if (externalSetting() !== 'omit') return { mode, omit: false };
  if (mode === undefined) {
    note('jarilo-inject: external memories are set to be left out, but the hook payload names no permission mode; they are not');
    return { mode, omit: false };
  }
  return { mode, omit: !ATTENDED_MODES.includes(mode) };
}

/** Where the built code is. JARILO_DIST points the tests at a stand-in. */
function distDir() {
  return process.env.JARILO_DIST || join(REPO_ROOT, 'dist');
}

/**
 * The one module of the built code this hook imports: src/hooks/inject-local.ts,
 * where every operation below is type-checked against what it calls.
 */
function importLocalEntry() {
  return import(pathToFileURL(join(distDir(), 'hooks', 'inject-local.js')).href);
}

/**
 * Host sessions call the same code memory_load calls — `buildContextBundle`,
 * with its consolidation off — rather than going out over HTTP to reach their
 * own machine.
 *
 * The project name comes from the built code rather than a copy here: the
 * worktree rule (`~/jarilo/.claude/worktrees/foo` is project `jarilo`, not
 * `foo`) already exists in two places that must agree, and a third copy would be
 * the one that drifts.
 */
async function fetchLocal(payload, query, stages, external) {
  const dist = distDir();

  // Tagged separately: an unbuilt or half-built dist is the single most likely
  // local failure after the store itself, and "run docker compose" does not fix
  // it. `npm run build` does.
  let entry;
  try {
    entry = await importLocalEntry();
  } catch (err) {
    throw fail('build error', `cannot load ${dist} (${err?.code ?? err?.message ?? 'error'})`);
  }

  // A MISSING export is `undefined`, not a link error, so it never reaches the
  // catch above — it becomes a TypeError at call time and gets categorised as a
  // store problem, sending the operator to restart Docker for an unbuilt repo. That is
  // precisely the wrong-remedy failure the category table exists to prevent.
  for (const name of ['projectForDirectory', 'loadContextModules', 'prepareStore', 'contextBundle']) {
    if (typeof entry[name] !== 'function') {
      throw fail('build error', `${dist} does not export ${name} — the build is stale or incomplete`);
    }
  }

  // Still the import stage: the store and context modules, timed as loading
  // rather than as the first call that needs them.
  try {
    await entry.loadContextModules();
  } catch (err) {
    throw fail('build error', `cannot load ${dist} (${err?.code ?? err?.message ?? 'error'})`);
  }

  const cwd = typeof payload?.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const project = entry.projectForDirectory(cwd);

  stages.enter('store');
  await entry.prepareStore();
  stages.enter('gather');
  // consolidate: false — injection runs once per session HALF since v0.3.5, so
  // the opening promote+prune would land in front of the user at every
  // compaction and every resume, duplicating what consolidateSession owns.
  // The budget covers the compact rendering only; this hook then prepends a
  // framing line and expands the placeholder into a real path, which together
  // run to a few hundred bytes the renderer never counted. Reserving it here
  // keeps the configured budget honest about the size that actually ships.
  const budget = budgetBytes();
  const stopWatching = watchFirstEmbed(stages);
  try {
    const bundle = await entry.contextBundle(query, TOP_K, project, {
      consolidate: false,
      ...(external.omit ? { omitExternal: true } : {}),
      ...(budget ? { budgetBytes: Math.max(500, budget - HOOK_OVERHEAD_BYTES - SIGNAL_RESERVE_BYTES) } : {}),
    });
    stages.gatherFinished();
    // The same check as against an old gateway, for a build older than this hook: it
    // would have ignored the option and injected what was to be left out. A field of
    // the bundle, never the readable line.
    if (external.omit && bundle?.externalOmitted !== true) {
      throw fail('build error', `${dist} answered a request to omit external memories without saying it had — the build is stale`, { noFallback: true });
    }
    return bundle;
  } finally {
    stopWatching();
  }
}

/**
 * Bytes the hook adds on top of the compact rendering: the framing line, the
 * blank line after it, and the placeholder growing into an absolute path.
 * Measured at ~250 + 2 + ~46; rounded up.
 */
const HOOK_OVERHEAD_BYTES = 400;

/**
 * Room for a pattern signal (v0.4), which the injection prompt may append
 * after the compact view: SIGNAL_MAX_BYTES plus the blank line before it. Only
 * reserved when a budget is configured — the default 8,000 plus overhead plus a
 * signal still lands well under the 10,000-byte inline limit, but a budget
 * tuned up toward that limit would otherwise be pushed over it by the signal,
 * and past the limit the model gets a ~2.3 KB preview of everything.
 */
const SIGNAL_RESERVE_BYTES = 402;

/** Compact budget override, if the environment sets one. */
function budgetBytes() {
  const n = Number(process.env.JARILO_COMPACT_BUDGET);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// ─── Gateway mode: JSON-RPC over the bridge ─────────────────────────

/**
 * Pull the gateway URL, bearer token and project out of the container's own MCP
 * registration — the single place the token lives, exactly as the capture hook
 * does it.
 *
 * Returns null for the one case that is not a fault: a container that was never
 * registered, which is the normal state and not worth a line. A registration
 * that exists but cannot be read or is missing its url or token THROWS, because
 * that container will never inject again and silence there is how a rotated
 * token looks exactly like a working setup.
 */
function readGatewayConfig() {
  let config;
  // `$CLAUDE_CONFIG_DIR/.claude.json` when that is set and not empty, and then
  // nowhere else (a token of another set-up must not be used silently);
  // otherwise `~/.claude.json`. Named in messages with the home written as `~`.
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  const file = configDir ? join(configDir, '.claude.json') : join(homedir(), '.claude.json');
  const home = homedir();
  const shown = file === home || file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
  try {
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw fail('registration', `cannot read ${shown} (${err?.code ?? err?.message ?? 'error'})`);
  }

  const entry = config?.mcpServers?.jarilo;
  if (!entry) return null;

  const url = entry?.url;
  const authorization = entry?.headers?.Authorization;
  if (typeof url !== 'string' || typeof authorization !== 'string') {
    throw fail('registration', 'mcpServers.jarilo is registered without a url or an Authorization header');
  }
  return { url: withoutCwd(url), authorization, project: registeredProject(entry.headers) };
}

/**
 * The project the registration names, or ''. Header names are case-insensitive,
 * and the registration keeps what was typed. A value the gateway would ignore —
 * a variable only Claude Code expands, say — names none here either, so it is
 * never sent as it is written.
 */
function registeredProject(headers) {
  const value = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'x-jarilo-project')?.[1];
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value) ? value : '';
}

/**
 * The registration's URL without its `cwd` parameter and the `end` marker that
 * closes it. Registered as `?cwd=${PWD}&end` it holds that text, which only
 * Claude Code expands; this hook says its directory in a header.
 */
function withoutCwd(url) {
  const [base, ...rest] = url.split('?');
  const query = rest.join('?').split('&').filter((part) => part && part !== 'end' && !part.startsWith('cwd=')).join('&');
  return query ? `${base}?${query}` : base;
}

/**
 * The session's directory as a value for X-Jarilo-Cwd, or '' when it cannot be
 * one. Its UTF-8 bytes: fetch refuses a header with a character above 255.
 */
function cwdHeader(cwd) {
  if (!cwd || /\p{Cc}/u.test(cwd) || cwd.includes('${')) return '';
  return Buffer.from(cwd, 'utf8').toString('latin1');
}

/**
 * The version of this hook, for the gateway to compare with its own: the stamp
 * the container installer writes beside it, else the package.json of the
 * checkout it runs from, two directories up. '' when there is neither, and then
 * nothing is sent. Read only when a request is about to be made.
 */
function hookVersion() {
  const here = dirname(fileURLToPath(import.meta.url));
  let version = '';
  try {
    version = readFileSync(join(here, '.jarilo-version'), 'utf8').trim();
  } catch {
    try {
      // Named: inside a container, two directories up is somebody's home.
      const pkg = JSON.parse(readFileSync(join(here, '..', '..', 'package.json'), 'utf8'));
      if (pkg?.name === 'jarilo') version = String(pkg.version ?? '').trim();
    } catch {
      // Neither.
    }
  }
  return /^[A-Za-z0-9.+-]{1,32}$/.test(version) ? version : '';
}

/**
 * Read a tools/call response out of either framing.
 *
 * The gateway's StreamableHTTP transport answers a single request as SSE when
 * the client accepts it (verified against the live gateway: one `event: message`
 * carrying the whole result) and as plain JSON otherwise. Which one arrives is
 * the transport's business, so parse both rather than pinning the Accept header
 * to the shape that happens to be convenient.
 *
 * The answer is the first frame carrying a `result` or an `error`, NOT the last
 * frame in the body. MCP allows request-scoped notifications on the same stream
 * and the SDK routes them there, so "last one wins" would hand back a progress
 * notification and throw the real context away.
 */
function parseRpcResponse(contentType, body) {
  if (!contentType.includes('text/event-stream')) return JSON.parse(body);

  for (const block of body.split(/\r?\n\r?\n/)) {
    // One event's `data:` may be split across several lines, which are rejoined
    // with newlines. An event with no data at all (the transport's priming
    // frame) is skipped rather than treated as a parse failure.
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trimStart())
      .join('\n');
    if (!data) continue;

    let frame;
    try { frame = JSON.parse(data); } catch { continue; }
    if (frame && (frame.result !== undefined || frame.error !== undefined)) return frame;
  }

  throw fail('store error', 'no JSON-RPC result frame in the response');
}

/** The first text part of an MCP content array, for error reporting. */
function firstText(content) {
  if (!Array.isArray(content)) return '';
  const part = content.find((p) => p?.type === 'text' && typeof p.text === 'string');
  return part ? part.text : '';
}

/** The most of a gateway's response that is read. */
const MAX_RESPONSE_BYTES = 2_000_000;

/** A response's body as text. One past the limit is dropped where it is, and is a failure. */
async function readResponse(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) {
      throw fail('gateway response too large', `the gateway's response passed ${MAX_RESPONSE_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The longest Retry-After, in seconds, that is waited for; and the one meant by none. */
const MAX_RETRY_AFTER_S = 3;
const DEFAULT_RETRY_AFTER_S = 2;

/**
 * How long to wait before asking a busy gateway again, in ms, or null when this
 * answer is not to be retried: only a 429 or a 503 whose Retry-After is short.
 * A longer one, or one that is not a number of seconds, is not waited for. The
 * capture hook's rule.
 */
function retryDelay(res) {
  if (res.status !== 429 && res.status !== 503) return null;
  const header = (res.headers.get('retry-after') ?? '').trim();
  if (header && !/^\d+$/.test(header)) return null;
  const seconds = header ? Number(header) : DEFAULT_RETRY_AFTER_S;
  return seconds <= MAX_RETRY_AFTER_S ? seconds * 1000 : null;
}

/**
 * Container sessions reach memory through the gateway, because the container has
 * no route to Qdrant and no copy of the repo.
 *
 * Empirically determined against the live gateway: stateless StreamableHTTP
 * accepts a bare `tools/call` with no preceding `initialize`, so this is one
 * POST and not a handshake.
 */
async function fetchGateway(payload, query, external) {
  const gateway = readGatewayConfig();
  if (!gateway) return '';

  // Precedence mirrors resolveProject() on the server: the registration's header
  // is what every other write from this container is attributed to, and the
  // baked-in env var is the installer's own answer. With neither, no name is made
  // up here: the gateway derives one from the directory, as it does for the tool
  // calls of a registration that sends X-Jarilo-Cwd.
  const project = gateway.project || process.env.JARILO_PROJECT || '';
  const cwd = gateway.project ? '' : cwdHeader(typeof payload?.cwd === 'string' ? payload.cwd : '');
  const version = hookVersion();

  const ask = () => fetch(gateway.url, {
    method: 'POST',
    headers: {
      Authorization: gateway.authorization,
      'Content-Type': 'application/json',
      // Both framings; parseRpcResponse handles whichever comes back.
      Accept: 'application/json, text/event-stream',
      ...(project ? { 'X-Jarilo-Project': project } : {}),
      ...(cwd ? { 'X-Jarilo-Cwd': cwd } : {}),
      ...(version ? { 'X-Jarilo-Hook-Version': version } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'memory_load',
        arguments: {
          currentTask: query,
          format: 'bundle',
          ...(project ? { project } : {}),
          // The mode goes whenever the payload has one: the gateway has a setting of its
          // own. `omitExternal` only when this hook's own setting decided.
          ...(external.mode ? { permissionMode: external.mode } : {}),
          ...(external.omit ? { omitExternal: true } : {}),
        },
      },
    }),
    // A redirect is a failure and is never followed: the prompt, the project
    // and possibly the token would go wherever it points.
    redirect: 'error',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  let res;
  try {
    res = await ask();
    // A session half must not start without memory because a few calls happened
    // to be in flight: a busy gateway is asked once more, within the same budget.
    const wait = retryDelay(res);
    if (wait !== null) {
      await res.body?.cancel().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, wait));
      res = await ask();
    }
  } catch (err) {
    // Connection refused, DNS, bridge down — all arrive as `TypeError: fetch
    // failed`. The gateway runs on the host, so this is not something a
    // container session can fix by restarting anything it can see. A timeout
    // keeps its own category.
    if (err?.name === 'TimeoutError') throw err;
    throw fail('gateway unreachable', `could not reach the gateway (${err?.message ?? 'error'})`);
  }

  if (!res.ok) {
    // A 401 after a token rotation and a 404 after a route change look identical
    // from the session's side — silence — so say which one it was.
    // A busy gateway is not a stale token, and gets a category of its own.
    const category = res.status === 429 || res.status === 503 ? 'gateway busy' : `gateway HTTP ${res.status}`;
    throw fail(category, `gateway answered HTTP ${res.status}`);
  }

  const parsed = parseRpcResponse(res.headers.get('content-type') ?? '', await readResponse(res));
  if (parsed?.error) throw fail('store error', `gateway returned an error: ${parsed.error?.message ?? 'unknown'}`);

  const result = parsed?.result;

  // The MCP SDK turns a throw inside a tool handler into a SUCCESSFUL JSON-RPC
  // result carrying isError: true, so a store that is down arrives here looking
  // like an answer. Injecting it would put "Qdrant unreachable: ECONNREFUSED"
  // into the session as the session's memory — and the framing line would then
  // tell the model not to call memory_load again. This is a failure and has to
  // leave by the failure path.
  if (result?.isError) {
    // The gateway's own stores refused ITS credentials: not an outage, and not this container's to fix.
    if (/Store credentials (refused|unusable):/.test(firstText(result.content))) {
      throw fail('store credentials', 'the stores refused the gateway\'s credentials');
    }
    throw fail('store error', `memory_load failed on the gateway: ${firstText(result.content).slice(0, 200) || 'no detail given'}`);
  }

  if (!Array.isArray(result?.content)) throw fail('store error', 'gateway response carried no content array');

  const parts = result.content.filter((part) => part?.type === 'text' && typeof part.text === 'string');

  // No text PART at all is a malformed answer — a store error, since the shape
  // of a memory_load result is not negotiable. Text parts that happen to be
  // BLANK are a successful fetch that found nothing, which returns '' and leaves
  // main() silent, exactly as local mode does when buildContextWindow returns
  // nothing. Before this, the same condition injected "the memory store could
  // not be reached" on a store that had answered perfectly well, and only in
  // gateway mode — a parity hole, and advice that was simply false.
  if (parts.length === 0) throw fail('store error', 'gateway returned a result with no text part');

  // Two parts is the bundle format: [compact, full]. ONE part means a gateway
  // that predates it and answered the `format` it did not recognise with its
  // ordinary full context — so degrade to exactly the v0.3.5 behaviour rather
  // than inventing a compact rendering client-side, which would be a second
  // implementation of the one in inject.ts.
  // Asked to leave external memories out and not confirmed in the part that confirms it
  // (fixed position, after the patterns): a gateway that predates the setting, which has
  // sent them. Nothing of it is used.
  if (external.omit && parts[3]?.text !== EXTERNAL_OMITTED_CONFIRMATION) {
    throw fail('gateway too old', 'the gateway answered a request to omit external memories without confirming it had', { noFallback: true });
  }

  if (parts.length === 1) {
    note('jarilo-inject: gateway does not support format=bundle; injecting the full context as before');
    return { compact: null, full: parts[0].text };
  }

  // A third part is the patterns snapshot (v0.4). Two parts is a v0.3.6
  // gateway: everything else works as before and detection is simply off for
  // the half — main() says so once on stderr.
  return { compact: parts[0].text, full: parts[1].text, patterns: parts[2]?.text ?? null };
}

// ─── Shared control flow ────────────────────────────────────────────

/**
 * Write the injection and wait for it to actually reach the parent.
 *
 * `process.exit(0)` discards whatever libuv still has queued, so a payload past
 * the pipe buffer would arrive truncated mid-string — invalid JSON on the
 * injection channel, with exit 0 hiding the fact. Measured: intact to ~200 KB,
 * truncated at 256 KB. Bounded, because a parent that never drains the pipe must
 * not hold the prompt.
 */
async function emit(text) {
  const payload = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: text,
    },
  });

  await withTimeout(
    new Promise((resolve, reject) => {
      process.stdout.write(payload, (err) => (err ? reject(err) : resolve()));
    }),
    FLUSH_TIMEOUT_MS,
    'stdout flush',
  );
}

/**
 * Write the full context where the injected head can point at it.
 *
 * `<marker>.context`, so it rides the `jarilo-injected-` family on purpose:
 * v0.3.5's sweep already prunes that prefix, and `--release` already removes
 * it, so this adds a file without adding a third thing that has to remember to
 * clean up after itself.
 *
 * Write-then-rename, because the model may read this file at any moment after
 * the prompt lands — a partially written context is worse than an old one, and
 * rename is the only way to publish a file whole.
 *
 * Returns the path, or null if it could not be written.
 */
function writeFullContext(markerPath, full) {
  const target = `${markerPath}.context`;
  const temp = `${target}.${process.pid}.tmp`;
  try {
    // 0600. This is the whole personal context — identity facts, moods, goals,
    // cross-project detail — sitting in a world-readable directory for as long
    // as sweep leaves it there. The marker it rides beside is an empty file; this
    // is 25 KB of the thing the gateway's bearer token exists to protect.
    writeFileSync(temp, full, { mode: 0o600 });
    renameSync(temp, target);

    // Backdate the access time a day below the modify time, so a later read is
    // detectable. Most filesystems mount `relatime`, which updates atime only
    // when it is already <= mtime or over a day stale — a freshly written file
    // has atime == mtime, so reading it would NOT move atime and the read probe
    // would report "never read" forever, which is worse than not probing. One
    // day below mtime makes the first read update atime to now, i.e. above it.
    try {
      const mtime = statSync(target).mtimeMs;
      utimesSync(target, new Date(mtime - 86_400_000), new Date(mtime));
    } catch {
      // Only the read probe loses, and the context itself is written.
    }
    return target;
  } catch (err) {
    note(`jarilo-inject: could not write ${target} (${err?.code ?? err?.message ?? 'error'})`);
    try { unlinkSync(temp); } catch { /* nothing left to tidy */ }
    return null;
  }
}

// ─── Pattern tripwires: the session files ───────────────────────────
//
// Two more members of the `jarilo-injected-` family, beside the marker and the
// `.context` file:
//
//   <marker>.patterns  the active patterns snapshot, written once per injection
//   <marker>.fired     a JSON array of pattern names already signalled this half
//
// Both inherit the family's lifecycle for free: `--release` removes them with
// the marker, and sweep() prunes the prefix.
// Freshness is the session half, exactly like the rest of the injection — a
// memory_pattern edit takes effect at the NEXT injection.

/**
 * Publish a file whole: write a pid-suffixed temp at 0600, then rename over the
 * target. Rename is the only way a reader can never see half a file, and 0600
 * because cues are personal data sitting in a world-readable directory.
 *
 * Returns true when the file was published.
 */
function writePrivate(target, text) {
  const temp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, target);
    return true;
  } catch (err) {
    note(`jarilo-inject: could not write ${target} (${err?.code ?? err?.message ?? 'error'})`);
    try { unlinkSync(temp); } catch { /* nothing left to tidy */ }
    return false;
  }
}

/**
 * A fresh claim starts a fresh half: whatever the previous half fired, and the
 * snapshot it matched against, no longer apply. Normally the capture hooks have
 * already removed both; this covers the TTL reclaim of a session that died
 * without SessionEnd, and makes sure a failed fetch leaves NO snapshot behind
 * rather than a stale one — absent means detection is off.
 */
function resetPatternState(markerPath) {
  for (const suffix of ['.patterns', '.fired']) {
    try { unlinkSync(`${markerPath}${suffix}`); } catch { /* already gone */ }
  }
}

/** The most patterns a snapshot from a gateway keeps: the first ones, in creation order. */
const GATEWAY_MAX_PATTERNS = 200;

/**
 * Keep the snapshot the fetch brought back, if it brought one.
 *
 * Checked to be a JSON array before it is published: the hook reads this file
 * on every later prompt, and a gateway answering something else in the third
 * part should switch detection off, not feed garbage to the matcher.
 */
function writePatternsSnapshot(markerPath, patterns, mode) {
  if (typeof patterns !== 'string') {
    note('jarilo-inject: no patterns snapshot in this bundle (gateway or dist predates v0.4); '
      + 'pattern detection is off this session half');
    return false;
  }
  let list;
  try {
    list = JSON.parse(patterns);
    if (!Array.isArray(list)) throw new Error('not an array');
  } catch {
    note('jarilo-inject: the patterns snapshot is not a JSON array; pattern detection is off this session half');
    return false;
  }
  // What a gateway sends is read back on every prompt, so its size is bounded.
  if (mode === 'gateway' && list.length > GATEWAY_MAX_PATTERNS) {
    note(`jarilo-inject: the gateway sent ${list.length} patterns; the first ${GATEWAY_MAX_PATTERNS} are kept`);
    return writePrivate(`${markerPath}.patterns`, JSON.stringify(list.slice(0, GATEWAY_MAX_PATTERNS)));
  }
  return writePrivate(`${markerPath}.patterns`, patterns);
}

// ─── Pattern tripwires: tier-1 detection ────────────────────────────
//
// Lexical only: no store access, no embedding, no network. It reads the two
// session files above and nothing else, which is what lets it run on every
// prompt in single-digit milliseconds — a test asserts exactly that, by
// recording every file this process reads and every connection it opens.
//
// Precision over recall, everywhere a choice exists. A tripwire that fires on
// ordinary sentences gets muted and is then worthless, so a cue is matched at
// word boundaries, a pattern signals at most once per session half, a prompt
// carries at most one signal, and only the head of a long prompt is examined
// (see MAX_MATCH_CHARS).
//
// Jarilo raises the flag; the assistant decides what to do with it. The signal
// is one bracketed line and nothing is ever appended to it.

/** Hard cap on one signal, in bytes, enforced in code (SPEC-v0.4). */
const SIGNAL_MAX_BYTES = 400;

/** Longest cue quoted in a signal, in code points. */
const SIGNAL_CUE_CHARS = 60;

/** Most linked memory ids a signal carries. */
const SIGNAL_LINKS = 2;

/**
 * How much of a prompt the cues are matched against, in code points.
 *
 * Two reasons, both precision and cost. A rationalization is something the
 * user TYPED, and typed text leads; a long prompt is long because a log, a diff
 * or a file was pasted into it, and pasted material is exactly where a cue
 * would match incidentally. And a user-supplied regex run over a 200 KB paste
 * is the one way this tier could stop being cheap.
 */
const MAX_MATCH_CHARS = 4_000;

/** Pattern names as memory_pattern enforces them — and the only text an audit line carries. */
const PATTERN_NAME = /^[a-z0-9-]{3,32}$/;

/** Typographic apostrophes folded to ASCII, on cues and prompts alike. */
function foldQuotes(s) {
  return s.replace(/[‘’ʼ]/g, "'");
}

const REGEX_CUE = /^\/(.+)\/([A-Za-z]*)$/s;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

/**
 * Compile one cue — the hook's copy of compileCue() in src/memory/patterns.ts.
 *
 * Duplicated out of necessity, like PATH_PLACEHOLDER: a container runs this
 * file with no copy of the repo. The TS side validates at save time; this side
 * only executes, so a cue that will not compile here is skipped with a note
 * (name and index only — never the cue). A test runs the committed corpus
 * through both and asserts they agree prompt for prompt.
 */
function compileCue(cue) {
  if (typeof cue !== 'string') return null;
  const regexForm = REGEX_CUE.exec(cue);
  if (regexForm) {
    const [, source, flags] = regexForm;
    if (flags && flags !== 'i') return null;
    // Folded like the prompt is, or a cue typed with ’ could never match.
    try { return { re: new RegExp(foldQuotes(source), flags), isRegex: true }; } catch { return null; }
  }
  const phrase = foldQuotes(cue).trim();
  if (!phrase) return null;
  const points = Array.from(phrase);
  const body = phrase.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('\\s+');
  // The boundaries are checked by hand (phraseHit) rather than written into the
  // regex as Unicode lookarounds. Same semantics as patterns.ts, which does
  // write them in — but a leading lookbehind stops V8 from scanning for the
  // literal, and measured at 72 phrase cues on a 4,000-character prompt that
  // was 20 ms against 1.2 ms. A test runs the corpus through both and asserts
  // they agree.
  try {
    return {
      re: new RegExp(body, 'giu'),
      isRegex: false,
      start: WORD_CHAR.test(points[0]),
      end: WORD_CHAR.test(points[points.length - 1]),
    };
  } catch {
    return null;
  }
}

/**
 * Does a phrase cue occur in `text` with a word boundary at each end that is
 * itself a word character? Every candidate the fast body regex finds is
 * checked; a failed one resumes one position later, so an overlapping
 * occurrence is never skipped.
 */
function phraseHit(cue, text) {
  const { re } = cue;
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const before = cue.start ? Array.from(text.slice(Math.max(0, m.index - 2), m.index)).pop() : undefined;
    const endAt = m.index + m[0].length;
    const after = cue.end ? Array.from(text.slice(endAt, endAt + 2))[0] : undefined;
    if (!(before && WORD_CHAR.test(before)) && !(after && WORD_CHAR.test(after))) return true;
    re.lastIndex = m.index + 1;
  }
  return false;
}

/** The snapshot, or null when there is none or it cannot be read — detection off. */
function readSnapshot(markerPath) {
  try {
    const parsed = JSON.parse(readFileSync(`${markerPath}.patterns`, 'utf8'));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Names already signalled this half. Missing or unreadable means none. */
function readFired(markerPath) {
  try {
    const parsed = JSON.parse(readFileSync(`${markerPath}.fired`, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((n) => typeof n === 'string') : [];
  } catch {
    return [];
  }
}

/** Cut to a number of code points, marking the cut. */
function clipPoints(text, max) {
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, Math.max(0, max - 1)).join('')}…` : text;
}

/**
 * Time bound on the REGEX cues of one prompt.
 *
 * A user-written regex can backtrack exponentially — `/(\w+\s?)+$/` takes
 * half a second on 27 characters and doubles every couple more — and `.test`
 * is synchronous, so withTimeout cannot stop it: the hook would sit until
 * Claude Code killed it, on every prompt of the half, and on the injection
 * prompt that kill would cost the session its memory. memory_pattern refuses
 * the obvious shapes at save time; this is the guarantee. A vm timeout is the
 * one thing that can interrupt a running regex.
 *
 * All of a prompt's regex cues run in ONE sandboxed pass — a timeout watchdog
 * per cue measured ~0.2 ms each, which at 144 cues is the whole tier-1 budget.
 * When the pass times out, the cue it was on is marked and the pass resumes
 * after it, so one pathological cue costs at most REGEX_TIMEOUT_MS on a prompt
 * and never takes the other cues down with it. The pass as a whole has
 * REGEX_TOTAL_MS: many such cues would otherwise each take their share, so
 * once that is spent the cues not yet tried are left untried. Nothing is recorded in .fired
 * for a timeout: that file means "signalled", and memory_intuition reads it.
 *
 * Phrase cues never go through the sandbox: an escaped literal joined by `\s+`
 * cannot backtrack, and skipping it keeps them at microseconds.
 */
const REGEX_TIMEOUT_MS = 50;
/** And all of one prompt's regex cues together. */
const REGEX_TOTAL_MS = 150;

let regexSandbox = null;
let regexPass = null;

/**
 * Test every regex in `res` against `text`, in one bounded pass per timeout.
 * @returns an array parallel to `res` of true | false | 'timeout', or undefined
 *   for a cue the total budget left no time for.
 */
function runRegexCues(res, text) {
  const out = new Array(res.length).fill(undefined);
  if (!res.length) return out;
  regexSandbox ??= createContext({});
  regexPass ??= new Script('for (let i = start; i < res.length; i++) out[i] = res[i].test(text) === true;');
  Object.assign(regexSandbox, { res, text, out });
  let start = 0;
  const began = performance.now();
  while (start < res.length) {
    const left = Math.floor(REGEX_TOTAL_MS - (performance.now() - began));
    if (left < 1) {
      note(`jarilo-inject: the regex cues took ${REGEX_TOTAL_MS} ms; ${res.length - start} not tried on this prompt`);
      break;
    }
    regexSandbox.start = start;
    try {
      regexPass.runInContext(regexSandbox, { timeout: Math.min(REGEX_TIMEOUT_MS, left) });
      break;
    } catch {
      let k = start;
      while (k < res.length && out[k] !== undefined) k++;
      if (k >= res.length) break;
      out[k] = 'timeout';
      start = k + 1;
    }
  }
  return out;
}

/**
 * Tier 1: the first pattern, in snapshot (creation) order, with a cue that
 * matches and that has not already fired this half. Snapshot order is the
 * tiebreak when two patterns match one prompt — not position in the prompt.
 *
 * @returns { hit: { pattern, cueIndex } | null, timeouts: [{ name, cueIndex }] }
 */
function matchTier1(snapshot, fired, prompt) {
  const text = foldQuotes(Array.from(prompt).slice(0, MAX_MATCH_CHARS).join(''));

  const candidates = [];
  const regexCues = [];
  for (const pattern of snapshot) {
    if (!pattern || !PATTERN_NAME.test(pattern.name ?? '') || !Array.isArray(pattern.cues)) continue;
    if (fired.includes(pattern.name)) continue;
    const cues = pattern.cues.map((cue, i) => {
      const compiled = compileCue(cue);
      if (!compiled) note(`jarilo-inject: pattern ${pattern.name} cue ${i + 1} does not compile; skipped`);
      else if (compiled.isRegex) compiled.slot = regexCues.push(compiled.re) - 1;
      return compiled;
    });
    candidates.push({ pattern, cues });
  }

  const regexResults = runRegexCues(regexCues, text);
  const timeouts = [];
  for (const { pattern, cues } of candidates) {
    cues.forEach((c, i) => {
      if (c?.isRegex && regexResults[c.slot] === 'timeout') {
        note(`jarilo-inject: pattern ${pattern.name} cue ${i + 1} exceeded ${REGEX_TIMEOUT_MS} ms; skipped on this prompt`);
        timeouts.push({ name: pattern.name, cueIndex: i });
      }
    });
  }

  for (const { pattern, cues } of candidates) {
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      if (!c) continue;
      const hit = c.isRegex ? regexResults[c.slot] === true : phraseHit(c, text);
      if (hit) return { hit: { pattern, cueIndex: i }, timeouts };
    }
  }
  return { hit: null, timeouts };
}

/**
 * Render a signal, at most SIGNAL_MAX_BYTES.
 *
 *   [Jarilo pattern signal — "<name>": matched "<cue>". <reaction>. Linked: <ids>.]
 *
 * The name is never cut. When the line is over the cap the REACTION gives way
 * first, then the quoted cue, then the links — which only an adversarial
 * snapshot could ever need, since memory_pattern's own limits leave room.
 *
 * @param matched - the cue text, or null for a tier-2 (exemplar) match.
 */
function renderSignal(pattern, matched) {
  const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  let cue = matched === null ? null : clipPoints(flat(matched), SIGNAL_CUE_CHARS);
  let reaction = flat(pattern.reaction);
  let links = Array.isArray(pattern.links)
    ? pattern.links.filter((l) => typeof l === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(l)).slice(0, SIGNAL_LINKS)
    : [];

  const compose = () => {
    const what = cue === null ? 'matched exemplar' : `matched "${cue}"`;
    const r = reaction ? (/[.!?…]$/.test(reaction) ? ` ${reaction}` : ` ${reaction}.`) : '';
    const l = links.length ? ` Linked: ${links.join(', ')}.` : '';
    return `[Jarilo pattern signal — "${pattern.name}": ${what}.${r}${l}]`;
  };

  let line = compose();
  while (Buffer.byteLength(line) > SIGNAL_MAX_BYTES) {
    const r = Array.from(reaction);
    if (r.length > 1) {
      reaction = `${r.slice(0, r.length - 2).join('')}…`.replace(/^…$/, '');
    } else if (reaction) {
      reaction = '';
    } else if (cue !== null && Array.from(cue).length > 4) {
      const c = Array.from(cue);
      cue = `${c.slice(0, c.length - 2).join('')}…`;
    } else if (links.length) {
      links = links.slice(0, -1);
    } else {
      break; // name + fixed text alone; cannot happen with a valid name
    }
    line = compose();
  }
  return line;
}

// ─── Pattern tripwires: tier-2 semantic match ───────────────────────
//
// Optional and host-only. Only when set to `1` or `audit` (JARILO_PATTERN_SEMANTIC,
// or `patternSemantic` in config.json), only in
// `--mode local` (a container has no route to Ollama — giving it one is a new
// authenticated gateway surface, its own decision), only when tier 1 missed,
// and only for prompts long enough to carry a meaning worth 20 ms. Still no
// LLM and no store: one embedding through the same module the store uses, and
// a cosine against vectors that came in the snapshot.

/** Shorter prompts have too little signal to be worth an embedding. */
const SEMANTIC_MIN_CHARS = 80;

/** Default cosine threshold: deliberately strict, the precision bar applies. */
const SEMANTIC_DEFAULT_THRESHOLD = 0.80;

/** Scores in this band are logged so the threshold is tuned from data. */
const SEMANTIC_LOG_BAND = [0.60, 0.95];

/**
 * Bound on the embed. Warm is ~20 ms; a cold Ollama loads the model for
 * seconds, and the user's prompt must not wait on that — tier 2 just skips.
 */
const SEMANTIC_TIMEOUT_MS = 1_500;

function semanticThreshold() {
  const n = Number(process.env.JARILO_PATTERN_THRESHOLD);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : SEMANTIC_DEFAULT_THRESHOLD;
}

/**
 * How tier 2 is set: 'live' (signals), 'audit' (scores and logs, never signals)
 * or null (off).
 *
 * JARILO_PATTERN_SEMANTIC when it is set — an empty string included, which means
 * off — otherwise `patternSemantic` in $JARILO_HOME/config.json. Anything but
 * "audit" and "1" (or 1) is off. Never throws.
 */
function semanticSetting() {
  let value = process.env.JARILO_PATTERN_SEMANTIC;
  if (value === undefined) {
    try {
      const home = process.env.JARILO_HOME || join(homedir(), '.jarilo');
      value = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))?.patternSemantic;
    } catch {
      // No config file is the normal case, and a broken one means not set.
    }
  }
  if (value === 'audit') return 'audit';
  return value === '1' || value === 1 ? 'live' : null;
}

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return -1;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom ? dot / denom : -1;
}

/**
 * Tier 2: the not-yet-fired pattern whose closest exemplar is nearest the
 * prompt, at or above the threshold. Highest score wins; snapshot order breaks
 * an exact tie.
 *
 * In audit mode the scores are computed and logged the same way, and the answer
 * is always null: no signal, nothing in `.fired`.
 *
 * Any failure — no dist, no Ollama, a timeout, a malformed vector — returns
 * null and says so on stderr only. Never a failure marker: the session's
 * memory is fine, only the tripwire blinked.
 *
 * @returns { pattern, score } or null.
 */
async function matchTier2(mode, snapshot, fired, prompt) {
  if (mode !== 'local') return null;
  if (Array.from(prompt.trim()).length < SEMANTIC_MIN_CHARS) return null;

  const candidates = snapshot.filter((p) => p && PATTERN_NAME.test(p.name ?? '') && !fired.includes(p.name)
    && Array.isArray(p.exemplarVectors) && p.exemplarVectors.length);
  if (!candidates.length) return null;

  // Asked last: from config.json this is a file read, which a prompt that tier 2
  // could not run on does not pay.
  const setting = semanticSetting();
  if (!setting) return null;

  let vector;
  try {
    // The embeddings module logs every call to jarilo.log under its process's
    // source tag; without this a hook's embed reads as an MCP server's.
    process.env.JARILO_LOG_SOURCE ||= 'inject';
    const { embedText } = await importLocalEntry();
    if (typeof embedText !== 'function') throw new Error('dist does not export embedText');
    // Document prefix: the prompt is an utterance compared with utterances, the
    // exemplars were embedded the same way. The same head as the retrieval
    // query — past a few sentences an embedding drifts toward the prompt's
    // shape rather than its meaning.
    const text = Array.from(prompt).slice(0, MAX_QUERY_CHARS).join('');
    vector = await withTimeout(embedText(text, 'document'), SEMANTIC_TIMEOUT_MS, 'semantic embed');
    if (!Array.isArray(vector) || !vector.length) throw new Error('embed returned no vector');
  } catch (err) {
    note(`jarilo-inject: semantic tier skipped (${err?.message ?? 'error'})`);
    return null;
  }

  const threshold = semanticThreshold();
  let best = null;
  for (const pattern of candidates) {
    const score = Math.max(...pattern.exemplarVectors.map((ex) => cosine(vector, ex)));
    // Calibration data, the findNearDuplicate precedent: the threshold gets
    // retuned from what real prompts score, not argued about. Name and score
    // only. An audit run logs every would-be fire, however far above the band.
    const wouldFire = score >= threshold;
    const inBand = score >= SEMANTIC_LOG_BAND[0] && score <= SEMANTIC_LOG_BAND[1];
    if (inBand || (setting === 'audit' && wouldFire)) {
      audit(mode, `pattern=${pattern.name} semscore=${score.toFixed(3)} mode=${setting} would_fire=${wouldFire ? 1 : 0}`);
    }
    if (wouldFire && (!best || score > best.score)) best = { pattern, score };
  }
  return setting === 'live' ? best : null;
}

/**
 * Detection for this prompt. Records the fire in `.fired` BEFORE returning the
 * signal — the marker-before-fetch discipline: a slow parent must not be able
 * to double-signal, and a fire that cannot be recorded is not emitted, because
 * an unrecordable fire would repeat on every prompt.
 *
 * @returns the signal line, or null.
 */
async function detectPatterns(mode, markerPath, prompt) {
  if (process.env.JARILO_PATTERN_NAG === '0') return null;

  const snapshot = readSnapshot(markerPath);
  if (!snapshot || !snapshot.length) return null;
  const fired = readFired(markerPath);

  const { hit, timeouts } = matchTier1(snapshot, fired, prompt);
  for (const t of timeouts) audit(mode, `pattern=${t.name} cue=${t.cueIndex + 1} status=timeout`);

  if (hit) {
    if (!writePrivate(`${markerPath}.fired`, JSON.stringify([...fired, hit.pattern.name]))) return null;
    // Name and 1-based cue index only — never the prompt, never the cue text.
    audit(mode, `pattern=${hit.pattern.name} cue=${hit.cueIndex + 1}`);
    return renderSignal(hit.pattern, hit.pattern.cues[hit.cueIndex]);
  }

  const semantic = await matchTier2(mode, snapshot, fired, prompt);
  if (!semantic) return null;
  if (!writePrivate(`${markerPath}.fired`, JSON.stringify([...fired, semantic.pattern.name]))) return null;
  audit(mode, `pattern=${semantic.pattern.name} tier=2 semscore=${semantic.score.toFixed(3)}`);
  return renderSignal(semantic.pattern, null);
}

/**
 * Did anything open the previous `.context` file before this injection replaced
 * it? Returns null when there was no previous file or it cannot be read.
 *
 * `atime > mtime` under relatime is exactly "opened since written". Not proof
 * the model read it — a grep or an editor would also count — but across many
 * sessions it is the difference between knowing and guessing, and the standing
 * lesson (README, "Known limits, and what was decided against") is to measure
 * what the system did.
 */
function contextWasRead(path) {
  try {
    const st = statSync(path);
    return st.atimeMs > st.mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Replace the placeholder in the compact rendering's final line — the pointer —
 * and nowhere else.
 *
 * Reports on stderr if the pointer still carries a placeholder afterwards, since
 * the alternative is a session silently directed at a filename that cannot
 * exist. A placeholder elsewhere in the text is a memory quoting it, and is left
 * exactly as stored.
 */
function substituteInPointer(compact, replacement) {
  const lines = compact.split('\n');
  const last = lines.length - 1;
  lines[last] = lines[last].replaceAll(PATH_PLACEHOLDER, replacement);

  if (lines[last].includes(PATH_PLACEHOLDER)) {
    note('jarilo-inject: a path placeholder survived into the pointer line — this is a bug');
  }
  return lines.join('\n');
}

async function main() {
  // stdin is drained first, before any guard returns.
  //
  // The guards used to come first, which is the obvious order and the wrong one:
  // exiting without reading closes the pipe under a parent that is still
  // writing, and the parent gets EPIPE. In a pipeline session the
  // UserPromptSubmit payload IS the extraction prompt — a sliced transcript,
  // routinely past the 64 KB pipe buffer — so the JARILO_PIPELINE guard would
  // have hit that on every single `claude -p` call the extractor makes. Phase 1
  // would have traded a polluted extraction prompt for a broken extractor.
  const raw = await readStdin();

  // Pipeline self-exclusion. The extractor's own `claude -p` calls run hooks like
  // any other session: without this, every extraction prompt would arrive with
  // the memory context prepended, and each one would run a consolidation.
  if (process.env.JARILO_PIPELINE === '1') return;

  // Ahead of the mode: releasing reads no store and needs none named.
  if (process.argv[2] === '--release') {
    releaseSession(raw);
    return;
  }

  const mode = process.argv[2] === '--mode' ? process.argv[3] : undefined;
  if (mode !== 'local' && mode !== 'gateway') {
    note('jarilo-inject: expected --mode local|gateway');
    return;
  }

  if (!raw) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    note('jarilo-inject: hook payload was not JSON');
    return;
  }

  const sessionId = payload?.session_id;
  if (typeof sessionId !== 'string' || !sessionId) return;

  const prompt = typeof payload?.prompt === 'string' ? payload.prompt : '';
  if (!prompt.trim()) return;

  const markerPath = markerFor(sessionId);
  if (!markerPath) return;

  // A session directory that is not this user's private one is neither read nor
  // written. The session cannot be claimed without it, so each prompt says so in
  // band, naming the directory, rather than the session silently going without memory.
  // Whether this session is to omit external memories is decided from the payload and the setting
  // alone, so it is known before any marker below can be emitted. Asked for lazily: a prompt of a
  // session that works claims nothing and must read no more than it did, and it is decided once.
  let decided;
  const decide = () => (decided ??= externalDecision(payload));

  const place = sessionDirectory();
  if (!place.ok) {
    const category = place.missing ? 'session directory' : 'session files';
    note(place.missing
      ? `jarilo-inject: ${place.dir} could not be created (${place.missing}); no session files used`
      : `jarilo-inject: ${place.dir} is not a private directory of this user; no session files used`);
    audit(mode, `status=failed category="${category}"`);
    try {
      await emit(unavailableMarker(category, mode, { directory: place.dir, code: place.missing ?? '', noFallback: decide().omit }));
    } catch (emitErr) {
      note(`jarilo-inject: could not report that failure either (${emitErr?.message ?? 'error'})`);
    }
    return;
  }

  if (!claimSession(sessionId)) {
    // Every prompt after the injection: tier-1 detection and nothing else. Two
    // small file reads; nothing slow, nothing that touches the store.
    const signal = await detectPatterns(mode, markerPath, prompt);
    if (signal) await emit(signal);
    return;
  }

  // Decided as soon as the session is ours and before anything can fail, from the payload of
  // THIS prompt: memory is injected once per session half, so a mode entered later changes
  // nothing that is already there. Every text below that would send the model to memory_load
  // follows from it.
  const external = decide();

  resetPatternState(markerPath);

  // By code point, not by UTF-16 unit: slicing mid-surrogate would send a lone
  // half to the embedder as a replacement character.
  const query = Array.from(prompt).slice(0, MAX_QUERY_CHARS).join('');
  // Local mode only: the gateway's server logs each tool call it serves, and its
  // hook has one network request to wait for, so it has no stages to name.
  const stages = mode === 'local' ? startStages() : null;
  const fetchContext = mode === 'local'
    ? (p, q) => fetchLocal(p, q, stages, external)
    : (p, q) => fetchGateway(p, q, external);

  let bundle;
  try {
    bundle = await withTimeout(fetchContext(payload, query), FETCH_TIMEOUT_MS, `${mode} memory fetch`);
  } catch (err) {
    // Full detail to stderr, short category to the model. The session was
    // claimed above, so this runs at most once per session.
    note(`jarilo-inject: no memory this session (${err?.message ?? 'error'})`);
    const classified = categorize(err);
    const category = stages && classified === 'timeout' ? `timeout (${stages.current})` : classified;
    audit(mode, `status=failed category="${category}" detail="${String(err?.message ?? 'error').slice(0, 200).replace(/["\n]/g, ' ')}"`
      + `${stages ? ` stage=${stages.current}${stages.fields()}` : ''}`);
    try {
      await emit(unavailableMarker(category, mode, {
        ...(err?.jariloOptions ?? {}),
        noFallback: external.omit || err?.jariloOptions?.noFallback === true,
      }));
    } catch (emitErr) {
      // Could not even report the failure. One more line and out — a retry here
      // would be a second write to a channel that just refused one.
      note(`jarilo-inject: could not report that failure either (${emitErr?.message ?? 'error'})`);
    }
    return;
  }

  const full = typeof bundle?.full === 'string' ? bundle.full : '';
  const compact = typeof bundle?.compact === 'string' ? bundle.compact : null;

  // An empty context is not a failure — a brand new collection has nothing to
  // say — but injecting a framing line with nothing behind it would tell the
  // model its memory is empty when the truth is that this query matched nothing.
  // Defensive rather than live: buildContextWindow always appends its behavioral
  // directive, so today it never returns empty.
  if (!full.trim()) {
    audit(mode, 'status=empty');
    return;
  }

  // A gateway too old to know `format: 'bundle'` sends one part. Inject it as
  // v0.3.5 did and write no file: there is no compact rendering to pair with a
  // pointer, and half the new behaviour is worse than all of the old.
  if (compact === null) {
    audit(mode, `status=ok-legacy chars=${full.length}`);
    await emit(`[Jarilo memory — auto-injected at session start. Do not call memory_load again for this; `
      + `use it only for a different or deeper query.]\n\n${full}`);
    return;
  }

  // The tripwire snapshot, beside the marker. After the two early returns
  // above on purpose: a blank result stays silent, and a legacy gateway has
  // already said on stderr that it predates the bundle.
  const snapshotWritten = writePatternsSnapshot(markerPath, bundle?.patterns, mode);

  // Was `contextRead` true for the file this injection is about to replace? The
  // whole file half of this design rests on the model choosing to read it, so
  // whether it ever does is worth knowing rather than assuming. atime > mtime
  // means something opened it since it was written.
  const previousRead = contextWasRead(`${markerPath}.context`);

  const contextPath = writeFullContext(markerPath, full);

  // Substitute in the POINTER LINE only, which renderCompact guarantees is last.
  //
  // `compact.replace(PLACEHOLDER, path)` was wrong twice over. A string pattern
  // replaces the FIRST occurrence, and the pointer is last — so a memory whose
  // own text quotes the placeholder won instead, leaving the real pointer
  // reading `<full-context-path>`. That is not hypothetical: a memory about this
  // repo's injection design contains the literal, and this session will be
  // extracted into one. Measured, two occurrences in a compact view.
  //
  // `replaceAll` fixes the pointer but rewrites the memory's quoted text with a
  // real path, showing the model a memory that differs from what is stored. A
  // memory is data, not a template. So: last line only.
  const body = substituteInPointer(compact, contextPath ? contextPath : (external.omit ? NO_FILE_POINTER_TEXT_OMITTING : NO_FILE_POINTER_TEXT));

  // The injection prompt is a prompt like any other, so it is matched too — now
  // that the snapshot exists. The signal goes LAST, after the pointer line, and
  // nothing follows it; the ~2,000 bytes between the compact budget and the
  // inline limit absorb its 400.
  const signal = await detectPatterns(mode, markerPath, prompt);
  const head = `${contextPath ? framing(contextPath) : (external.omit ? FRAMING_NO_FILE_OMITTING : FRAMING_NO_FILE)}\n\n${body}${signal ? `\n\n${signal}` : ''}`;

  // Bytes, not just chars: the inline limit is in BYTES and this rendering is
  // full of em dashes at 3 bytes each, so `chars` alone cannot tell you whether
  // the limit was crossed.
  const headBytes = Buffer.byteLength(head);
  if (headBytes > INLINE_LIMIT_BYTES) {
    note(`jarilo-inject: injected ${headBytes} bytes, over the ${INLINE_LIMIT_BYTES}-byte inline `
      + 'limit — Claude Code will deliver a ~2.3 KB preview of it instead');
  }

  audit(mode, `status=ok chars=${compact.length} bytes=${headBytes} full=${full.length}`
    + `${contextPath ? '' : ' context=unwritten'}`
    // Whether this half has tripwires, and how many. A stale dist or an old
    // gateway turns detection off with only a stderr note, which nobody sees;
    // this makes the degradation greppable.
    + ` patterns=${snapshotWritten ? (readSnapshot(markerPath)?.length ?? 0) : 'absent'}`
    + `${previousRead === null ? '' : ` prev_read=${previousRead ? 1 : 0}`}`
    + `${stages ? stages.fields() : ''}`
    + `${mode === 'local' && external.omit ? ' external=omitted' : ''}`);
  await emit(head);
}

// Belt and braces around the exit-0 rule, and the reason this file ends with an
// explicit exit: local mode's import of store.js opens a Redis connection, which
// would otherwise hold the event loop — and the session — open.
try {
  await main();
} catch (err) {
  note(`jarilo-inject: ${err?.message ?? 'unexpected error'}`);
}
process.exit(0);
