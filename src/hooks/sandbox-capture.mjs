// ─── Jarilo sandbox capture hook (container side) ───────────────────
// Registered for SessionEnd and PreCompact inside a sandbox container by
// install-sandbox-capture.sh.
//
// Job: POST this session's transcript to the host gateway's /ingest endpoint,
// which queues it for the same extractor host sessions use. Everything after
// that — slicing, extraction, arbitration, consolidation — happens on the host.
//
// Node rather than shell, unlike the host's capture-session.sh: the containers
// are not guaranteed to have jq, and a JSON hook payload without jq in bash is
// a parsing exercise nobody should repeat. Node is guaranteed — Claude Code
// itself runs on it.
//
// Hard rules:
//   - exit 0 on every path, always. A hook that fails breaks session teardown,
//     and losing one session's capture is much cheaper than that.
//   - no stdout. SessionEnd output would be injected as context.
//   - bounded. A 5 s fetch against a host on the docker bridge, sent again only
//     for a gateway that says it is busy for a moment, and over 8 s after the
//     process started in any case; the hook's registered timeout is 10 s.
//
// The bearer token is NEVER stored here. It lives in exactly one place in the
// container — the `claude mcp add` registration in ~/.claude.json (or $CLAUDE_CONFIG_DIR/.claude.json) — and this
// hook reads it back out, so rotating the token is one command, not two.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

/** One attempt at the upload. */
const ATTEMPT_MS = 5_000;
/** Attempts, and the time since the process started after which none is running. */
const MAX_ATTEMPTS = 3;
const DEADLINE_MS = 8_000;
/** The longest Retry-After, in seconds, that is waited for; and the one meant by none. */
const MAX_RETRY_AFTER_S = 3;
const DEFAULT_RETRY_AFTER_S = 2;

/**
 * How long to wait before sending again, in ms, or null when this answer is not
 * to be retried: only a 429 or a 503 whose Retry-After is short. A longer one,
 * or one that is not a number of seconds, is more than this hook has.
 */
function retryDelay(res) {
  if (res.status !== 429 && res.status !== 503) return null;
  const header = (res.headers.get('retry-after') ?? '').trim();
  if (header && !/^\d+$/.test(header)) return null;
  const seconds = header ? Number(header) : DEFAULT_RETRY_AFTER_S;
  return seconds <= MAX_RETRY_AFTER_S ? seconds * 1000 : null;
}

/**
 * fetch(), sent again while the answer asks for a short wait: at most
 * MAX_ATTEMPTS times, and with every wait and attempt over by DEADLINE_MS. The
 * last answer is returned. A request that throws is not sent again.
 */
async function fetchRetrying(url, init) {
  for (let attempt = 1; ; attempt += 1) {
    const left = Math.max(1, Math.floor(DEADLINE_MS - performance.now()));
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(Math.min(ATTEMPT_MS, left)) });
    const delay = retryDelay(res);
    if (delay === null || attempt >= MAX_ATTEMPTS || performance.now() + delay >= DEADLINE_MS) return res;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

/**
 * One-line diagnostic, on stderr and never stdout: SessionEnd stdout is
 * injected into the session as context, stderr is not. Swallowed if even that
 * fails — nothing in this file is allowed to become the reason a hook throws.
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
 * Where Claude Code keeps the registration: `$CLAUDE_CONFIG_DIR/.claude.json`
 * when that is set and not empty, and then nowhere else — a token of another
 * set-up must not be used silently — otherwise `~/.claude.json`.
 */
function registrationFile() {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  return dir ? join(dir, '.claude.json') : join(homedir(), '.claude.json');
}

/**
 * Pull the gateway URL and Authorization header out of the container's own MCP
 * registration, and turn the MCP URL into the ingest URL.
 *
 * Returns null whenever anything is missing, which is the normal state in a
 * container that was never registered — not an error worth surfacing.
 */
function readGatewayConfig() {
  try {
    const config = JSON.parse(readFileSync(registrationFile(), 'utf8'));
    const entry = config?.mcpServers?.jarilo;
    const authorization = entry?.headers?.Authorization;
    if (typeof entry?.url !== 'string' || typeof authorization !== 'string') return null;
    const ingestUrl = uploadUrl(entry.url);
    if (!ingestUrl) return null;
    const project = registeredProject(entry.headers);
    return { ingestUrl, authorization, project };
  } catch {
    return null;
  }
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
 * The URL to upload to, from the registration's: `/mcp` becomes `/ingest`, the
 * `cwd` parameter and the `end` marker that closes it are dropped, and any
 * other parameter is kept. Registered as `?cwd=${PWD}&end` it holds that text,
 * which only Claude Code expands; this hook says its directory in a header.
 *
 * Null for a URL that does not end in `/mcp`. Throws on one that is no URL.
 */
function uploadUrl(registered) {
  const url = new URL(registered);
  if (!url.pathname.endsWith('/mcp')) return null;
  url.pathname = `${url.pathname.slice(0, -'/mcp'.length)}/ingest`;
  url.searchParams.delete('cwd');
  url.searchParams.delete('end');
  return url;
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
 * The inject hook beside this file: its own name in a checkout, and the name
 * install-sandbox-capture.sh copies it in as inside a container.
 */
const INJECT_HOOK_NAMES = ['inject-context.mjs', 'jarilo-inject.mjs'];

/**
 * Release this session's injection marker, so memory can come back.
 *
 * The container-side half of the same job capture-session.sh does on the host:
 * the two events that destroy the injected context, PreCompact and SessionEnd,
 * both arrive here. The files and the session-id check are the inject hook's,
 * so it does the removing and is handed the payload this hook received.
 *
 * Best-effort: if it is missing or fails, this session loses its re-injection
 * and nothing else. Bounded, so it cannot eat the upload's share of the hook's
 * timeout.
 */
function releaseMarker(payload) {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const hook = INJECT_HOOK_NAMES.map((name) => join(here, name)).find((path) => existsSync(path));
    if (!hook) return;
    spawnSync(process.execPath, [hook, '--release'], { input: payload, stdio: ['pipe', 'ignore', 'ignore'], timeout: 3000 });
  } catch {
    // Carry on: the transcript still has to be uploaded.
  }
}

async function main() {
  // stdin first, then the guard: returning without reading closes the pipe under
  // a parent that may still be writing, and the parent gets EPIPE for its
  // trouble. Draining costs nothing here.
  const raw = await readStdin();

  // Pipeline self-exclusion, identical to the host hook's guard. The extractor
  // runs on the host today, so nothing in a container sets this — but the two
  // capture hooks are meant to be behaviourally equivalent, and a guard that is
  // only on one of them is the kind of asymmetry that becomes a bug the first
  // time an extraction call happens anywhere else.
  if (process.env.JARILO_PIPELINE === '1') return;

  if (!raw) return;

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return;
  }

  const sessionId = input?.session_id;
  const transcriptPath = input?.transcript_path;
  if (typeof sessionId !== 'string' || !sessionId) return;

  // Before the transcript check, not after: a session with no transcript still
  // had its memory injected, and still needs that released.
  releaseMarker(raw);

  if (typeof transcriptPath !== 'string' || !transcriptPath) return;

  const gateway = readGatewayConfig();
  if (!gateway) return;

  // The inject hook's order: the registration's X-Jarilo-Project, which the tool
  // calls are filed under, then JARILO_PROJECT (the container installer bakes it
  // into the hook command). With neither, no name is made up here: the gateway
  // derives one from the directory, as it does for tool calls, and files an
  // upload that gives no usable directory either under `unknown`. So it is
  // always sent: there is no second chance to send it.
  const project = gateway.project || process.env.JARILO_PROJECT || '';
  const cwd = gateway.project ? '' : cwdHeader(typeof input?.cwd === 'string' ? input.cwd : '');
  let body;
  try {
    body = readFileSync(transcriptPath);
  } catch {
    return;
  }
  if (!body.length) return;

  const url = new URL(gateway.ingestUrl);
  url.searchParams.set('session', sessionId);
  const version = hookVersion();
  try {
    const res = await fetchRetrying(url, {
      method: 'POST',
      headers: {
        Authorization: gateway.authorization,
        ...(project ? { 'X-Jarilo-Project': project } : {}),
        ...(cwd ? { 'X-Jarilo-Cwd': cwd } : {}),
        ...(version ? { 'X-Jarilo-Hook-Version': version } : {}),
        'Content-Type': 'application/x-ndjson',
      },
      body,
      // A redirect is a failure and is never followed: the transcript, the
      // project and possibly the token would go wherever it points.
      redirect: 'error',
    });

    // A rejected upload leaves no trace on the host — the request never reached
    // the point where the gateway logs anything — so without this line a
    // container with a rotated token or an oversize transcript looks exactly
    // like one that is working. stderr, never stdout: SessionEnd stdout would
    // be injected as context, and the exit code stays 0 either way.
    if (!res.ok) note(`jarilo-capture: gateway refused the transcript (HTTP ${res.status})`);
  } catch (err) {
    // Gateway down, token rotated, bridge unreachable — all the same from here.
    // There is no retry of this: the host is the only place that can recover, and it
    // cannot recover a transcript it never received. Still worth one line.
    // Without the query: a kept parameter is the registration's own business.
    const { origin, pathname } = gateway.ingestUrl;
    note(`jarilo-capture: could not reach ${origin}${pathname} (${err?.name ?? 'error'})`);
  }
}

// Belt and braces around the exit-0 rule: a rejection anywhere above, or an
// error thrown outside the promise chain, must still leave teardown alone.
try {
  await main();
} catch {
  /* deliberately silent */
}
process.exit(0);
