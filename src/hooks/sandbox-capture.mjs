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
//   - bounded. One 5 s fetch against a host on the docker bridge; the hook's
//     registered timeout is 10 s.
//
// The bearer token is NEVER stored here. It lives in exactly one place in the
// container — the `claude mcp add` registration in ~/.claude.json — and this
// hook reads it back out, so rotating the token is one command, not two.

import { readFileSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';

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
 * Pull the gateway URL and Authorization header out of the container's own MCP
 * registration, and turn the MCP URL into the ingest URL.
 *
 * Returns null whenever anything is missing, which is the normal state in a
 * container that was never registered — not an error worth surfacing.
 */
function readGatewayConfig() {
  try {
    const config = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8'));
    const entry = config?.mcpServers?.jarilo;
    const mcpUrl = entry?.url;
    const authorization = entry?.headers?.Authorization;
    if (typeof mcpUrl !== 'string' || typeof authorization !== 'string') return null;
    if (!mcpUrl.endsWith('/mcp')) return null;
    return { ingestUrl: `${mcpUrl.slice(0, -'/mcp'.length)}/ingest`, authorization };
  } catch {
    return null;
  }
}

/**
 * Release this session's injection marker, so memory can come back.
 *
 * The container-side half of the same job capture-session.sh does on the host.
 * inject-context.mjs claims one marker per session and does not release it
 * itself; the two events that destroy the injected context both arrive here,
 * PreCompact and SessionEnd, so unlinking at both lets the post-compaction half
 * and any later resume each claim afresh.
 *
 * The session id is checked against the same character class the inject hook
 * uses before it becomes a path component — this removes a file whose name comes
 * from hook input. Best-effort: a marker that will not go costs this session its
 * re-injection and nothing else.
 */
function releaseMarker(sessionId) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(sessionId)) return;
  const marker = join(tmpdir(), `jarilo-injected-${sessionId}`);
  // The marker, and the full context the injection wrote beside it. The context
  // file matters more here than on the host: sweep prunes it host-side, but the
  // extractor runs on the host and reads ITS tmpdir, so nothing inside a
  // container would ever remove a 25 KB plaintext memory dump per session half.
  // Likewise the pattern tripwire files (v0.4): the snapshot carries cues, which
  // are personal data, and removing .fired is what resets "once per pattern"
  // at the half boundary.
  for (const path of [marker, `${marker}.context`, `${marker}.patterns`, `${marker}.fired`]) {
    try {
      unlinkSync(path);
    } catch {
      // Already gone, or not ours to remove. Either way, nothing to do.
    }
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
  releaseMarker(sessionId);

  if (typeof transcriptPath !== 'string' || !transcriptPath) return;

  const gateway = readGatewayConfig();
  if (!gateway) return;

  // The installer bakes JARILO_PROJECT into the hook command, so the project a
  // container reports matches the one its MCP registration sends in
  // X-Jarilo-Project. The cwd basename is a fallback for a hand-edited setup.
  const project = process.env.JARILO_PROJECT
    || (typeof input?.cwd === 'string' && input.cwd ? basename(input.cwd) : '');
  if (!project) return;

  let body;
  try {
    body = readFileSync(transcriptPath);
  } catch {
    return;
  }
  if (!body.length) return;

  const url = `${gateway.ingestUrl}?session=${encodeURIComponent(sessionId)}`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: gateway.authorization,
        'X-Jarilo-Project': project,
        'Content-Type': 'application/x-ndjson',
      },
      body,
      signal: AbortSignal.timeout(5000),
    });

    // A rejected upload leaves no trace on the host — the request never reached
    // the point where the gateway logs anything — so without this line a
    // container with a rotated token or an oversize transcript looks exactly
    // like one that is working. stderr, never stdout: SessionEnd stdout would
    // be injected as context, and the exit code stays 0 either way.
    if (!res.ok) note(`jarilo-capture: gateway refused the transcript (HTTP ${res.status})`);
  } catch (err) {
    // Gateway down, token rotated, bridge unreachable — all the same from here.
    // There is no retry: the host is the only place that can recover, and it
    // cannot recover a transcript it never received. Still worth one line.
    note(`jarilo-capture: could not reach ${gateway.ingestUrl} (${err?.name ?? 'error'})`);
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
