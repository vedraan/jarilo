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

import { appendFileSync, chmodSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
 * near-empty strings that would collide across sessions.
 */
export function sanitizeSessionId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  return /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : null;
}

/**
 * Accept a project name only if it is safe as a tag fragment and as a path
 * component. Rejecting is always safe: an absent project leaves the gateway at
 * 'unknown', which tags nothing rather than tagging wrongly. A private project's
 * name in another letter case is returned as declared.
 */
export function sanitizeProject(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  return /^[A-Za-z0-9._-]{1,64}$/.test(v) ? declaredProjectName(v) : null;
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
 * The queue entry is the shape extract.ts already consumes. `cwd` has no
 * meaning here — the session ran in a container — so it carries a
 * `gateway:<project>` marker for anyone reading the queue by hand; the
 * `project` field is what the pipeline actually uses.
 */
export function ingestTranscript(
  sessionId: string,
  project: string,
  body: string,
  /** Whose session this is. The pipeline extracts the entry inside that owner's scope. */
  owner?: string,
  /** No extractor will be started for this upload, so a sweep need not wait for one. */
  deferred?: boolean,
): { transcriptPath: string } {
  const home = jariloHome();
  const ingestDir = join(home, 'ingest');
  const queueDir = join(home, 'queue');
  // Transcripts are whole conversations, and on a shared gateway they are
  // several people's: readable by the account that runs the gateway, and by
  // nobody else on the host.
  ensurePrivateDir(ingestDir);
  ensurePrivateDir(queueDir);

  const transcriptPath = join(ingestDir, `${sessionId}.jsonl`);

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
    cwd: `gateway:${project}`,
    project,
    enqueuedAt: new Date().toISOString(),
    ...(owner ? { owner } : {}),
    ...(deferred ? { deferred: true } : {}),
  };
  writeFileSync(join(queueDir, `${sessionId}.json`), JSON.stringify(entry), { mode: 0o600 });

  auditLine(
    `${entry.enqueuedAt} ingest session=${sessionId} project=${project} ` +
    `${owner ? `owner=${owner} ` : ''}bytes=${Buffer.byteLength(body)}`,
  );

  return { transcriptPath };
}
