// ─── Capture Pipeline ───────────────────────────────────────────────
// Memory formation, moved off the in-session agent.
//
// Why this exists: every save used to be voluntary — the agent had to decide,
// mid-task, to stop and call memory_save. It mostly didn't. Six months of
// sessions produced 121 memories and zero saves in July and August. Reminder
// hooks were tried and made the problem worse (they nag without capturing).
// The industry answer (mem0, LangMem, Letta, Zep) is deterministic capture plus
// background extraction plus arbitrated writes, which is what this is.
//
// Flow:
//   SessionEnd/PreCompact hook → queue entry + detached spawn of this script
//   → slice transcript → extract candidate facts (LLM)
//   → arbitrate each against its stored neighbours (LLM): ADD/UPDATE/DELETE/NOOP
//   → consolidateSession (stores facts, creates episode, promotes, prunes)
//
// Failure policy: a queue entry is deleted only after a successful run. Anything
// that goes wrong — unreadable transcript, model returning garbage, Qdrant down —
// leaves the entry in place for --sweep to retry. Losing a session's memories to
// a transient failure is the outcome this whole phase exists to prevent, so
// nothing here is allowed to fail silently-and-forget.
//
// CLI:
//   node dist/pipeline/extract.js --session <id>   process one queue entry
//   node dist/pipeline/extract.js --sweep          process stale entries only
//   node dist/pipeline/extract.js --requeue        put set-aside entries back, then sweep
// Every invocation sweeps stale entries first, so a crashed run self-heals on
// the next session end.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { appendFileSync, chmodSync, closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { ensureCollection, searchByEmbedding, getMemoriesByTag, promoteMemories, pruneMemories } from '../memory/store.js';
import { embed } from '../memory/embeddings.js';
import { consolidateSession, type ExtractedMemory } from '../memory/consolidation.js';
import { updateGoal, createOrUpdateGoal } from '../memory/goals.js';
import { closeRedis } from '../cache/redis.js';
import { SESSION_FILE_PREFIX, currentUid, sessionDirectory } from '../session-files.js';
import { db, QDRANT_URL } from '../memory/db.js';
import { probeRedis, qdrantFetch, redisAuthOptions, redisUrlHasPassword } from '../store-credentials.js';
import { createLogger } from '../logger.js';
import { maybeBackup } from '../ops/backup.js';
import { isMain } from '../is-main.js';
import { fileKey } from '../mcp/gateway-ingest.js';
import { configuredOwner, isValidOwner, runAsOwner, TEAM_OWNER } from '../owner.js';
import { followPublished, setPublishedSession } from '../memory/team.js';
import { strictWhenShared } from '../identity.js';
import { isProjectName, privateProjectAt, privateProjects, sameDomain, shownTo, writtenTags } from '../scope.js';
import { GOAL_TAGS, PATTERN_TAGS, type MemoryOrigin } from '../types/memory.js';
import { sliceTranscript, isTrivial, type SlicedMessage, type TranscriptSlice } from './transcript.js';
import { DUPLICATE_SIMILARITY } from '../types/memory.js';
import {
  buildExtractionPrompt,
  buildExternalExtractionPrompt,
  buildArbitrationPrompt,
  STATE_MAX_LENGTH,
  type ExtractionOutput,
  type ArbitrationVerdict,
} from './prompts.js';

const log = createLogger('pipeline');

const JARILO_HOME = process.env.JARILO_HOME ?? `${process.env.HOME}/.jarilo`;
const QUEUE_DIR = join(JARILO_HOME, 'queue');
const STATE_DIR = join(JARILO_HOME, 'state');
/** Where the gateway lands transcripts uploaded by sandbox containers. */
const INGEST_DIR = join(JARILO_HOME, 'ingest');
const PIPELINE_LOG = join(JARILO_HOME, 'pipeline.log');

/** Model used for extraction and arbitration. Small and cheap by design. */
const EXTRACT_MODEL = process.env.JARILO_EXTRACT_MODEL ?? 'claude-haiku-4-5-20251001';

/**
 * Whole-command override for the headless call, space-separated. Exists so an
 * alternative backend can be tried without touching this file; only the
 * claude-CLI path is implemented and supported.
 */
const EXTRACT_CMD = process.env.JARILO_EXTRACT_CMD;

/**
 * Wall-clock ceiling on a single headless call. 5 minutes is generous for a
 * 150K-char slice through a small model, and the run is a detached background
 * job, so a long tail costs nothing — the failure being guarded against is a
 * child that never exits at all.
 */
const EXTRACT_TIMEOUT_MS = Number(process.env.JARILO_EXTRACT_TIMEOUT_MS ?? 300_000);

/** How long a queue entry must sit before a sweep considers it abandoned. */
const SWEEP_AGE_MS = 30 * 60 * 1000;

/**
 * How old a queue file that does not parse must be before a sweep removes it.
 * Younger, it may be one a producer is writing.
 */
const UNPARSEABLE_GRACE_MS = 10 * 60 * 1000;

/**
 * How old a temporary file in the queue must be before a sweep removes it. A
 * write-then-rename takes an instant: an older one's writer is gone.
 */
const ABANDONED_TEMPORARY_MS = 10 * 60 * 1000;

/** How long a session's state file is kept before the sweep deletes it. */
const STATE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Neighbours shown to arbitration per candidate fact. */
const ARBITRATION_NEIGHBORS = 10;

/**
 * How alike a session's own fact and an external memory must read before the
 * question "is this already stored?" is put. The same number consolidation's
 * duplicate check uses (findNearDuplicate's default): below it, the fact is
 * simply stored; at or above it, consolidation would replace the external
 * memory with it.
 */
const RESTATEMENT_SIMILARITY = DUPLICATE_SIMILARITY;

// ─── Queue + state ──────────────────────────────────────────────────

export interface QueueEntry {
  sessionId: string;
  transcriptPath: string;
  cwd: string;
  project: string;
  enqueuedAt: string;
  /**
   * Whose session this is. Written by the gateway, which knows its caller.
   * Absent on entries from the host's own capture hook: those run as the owner
   * this installation is configured as.
   */
  owner?: string;
  /** Set by the gateway on an upload it started no extractor for: a sweep takes it at once. */
  deferred?: boolean;
  /**
   * Runs of this entry that were started and did not finish it: counted when a
   * run starts, so one that dies with its process counts too. A new capture of
   * the session starts the count again.
   */
  attempts?: number;
  /** When the last of those runs started. */
  lastAttemptAt?: string;
  /**
   * Runs that ended because the model could not be called. Those use up no
   * attempt: the model being away says nothing about the entry.
   */
  modelFailures?: number;
}

interface SessionState {
  lastProcessedLine: number;
  completedAt: string;
}

function ensureDirs(): void {
  for (const dir of [QUEUE_DIR, STATE_DIR]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A mode applies on creation only: a directory from before kept its own.
    try {
      if (statSync(dir).mode & 0o077) chmodSync(dir, 0o700);
    } catch {
      // Not ours to change: the run goes on with the mode it has.
    }
  }
}

// The functions below that name a file take its KEY, not a session id: the
// session id itself for the configured owner, a hash of owner and session id for
// anyone else (fileKey). One person's session id then cannot name another's
// files. What an entry records, logs and stores under is still the session id.

function queuePath(key: string): string {
  return join(QUEUE_DIR, `${key}.json`);
}

function statePath(key: string): string {
  return join(STATE_DIR, `${key}.json`);
}

/** The key of an entry's own files: where its state is kept, and where it is queued from now on. */
function keyOf(entry: Pick<QueueEntry, 'owner' | 'sessionId'>): string {
  return fileKey(entry.owner, entry.sessionId);
}

function readQueueEntry(sessionId: string): QueueEntry | null {
  try {
    return JSON.parse(readFileSync(queuePath(sessionId), 'utf8')) as QueueEntry;
  } catch {
    return null;
  }
}

function readState(key: string): SessionState | null {
  try {
    return JSON.parse(readFileSync(statePath(key), 'utf8')) as SessionState;
  } catch {
    return null;
  }
}

/**
 * Record how far into the transcript we got, so a PreCompact run followed by
 * SessionEnd does not re-extract the same turns.
 *
 * Creates the directory itself rather than relying on ensureDirs() having run:
 * processSession() is called directly by tests and could be called by any future
 * caller, and a module function should not depend on a CLI entry point.
 */
export function writeState(key: string, lastProcessedLine: number, transcriptPath: string): void {
  mkdirSync(STATE_DIR, { recursive: true });
  // Never backwards for one and the same file: a run that started from less than
  // another run finished (a re-upload, a session captured twice at once) would
  // otherwise have its turns extracted again. A transcript now SHORTER than the
  // recorded line is another one, and starts over.
  const recorded = readState(key)?.lastProcessedLine ?? 0;
  if (recorded > lastProcessedLine && transcriptLines(transcriptPath) >= recorded) return;
  writeFileSync(
    statePath(key),
    JSON.stringify({ lastProcessedLine, completedAt: new Date().toISOString() }, null, 2),
  );
}

/** How many lines the transcript has, counted as the slicer numbers them. 0 when it cannot be read. */
function transcriptLines(path: string): number {
  try {
    const raw = readFileSync(path, 'utf8');
    return raw.split('\n').length - (raw.endsWith('\n') ? 1 : 0);
  } catch {
    return 0;
  }
}

/** Is everything in `shorter` the start of `longer`, byte for byte? Both must exist; an empty one is not. */
function isPrefixOfFile(shorter: string, longer: string): boolean {
  try {
    const head = readFileSync(shorter);
    if (!head.length) return false;
    const fd = openSync(longer, 'r');
    try {
      const buf = Buffer.alloc(head.length);
      const got = readSync(fd, buf, 0, head.length, 0);
      return got === head.length && buf.equals(head);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * The state of a session whose entry is queued under its KEY but that was
 * started before files were named per owner. A PreCompact run before the upgrade
 * left `state/<session>.json`, and the upload it extracted is still at
 * `ingest/<session>.jsonl`; the entry's transcript begins with exactly those
 * bytes when it is the same conversation, which is also the same person's. Then
 * that state is theirs. Anything else — no upload, another conversation — and
 * nothing says whose a state file under a bare session id is: it is taken to be
 * the configured owner's, and not read.
 */
function adoptedState(entry: QueueEntry): SessionState | null {
  const old = readState(entry.sessionId);
  if (!old) return null;
  return isPrefixOfFile(join(INGEST_DIR, `${entry.sessionId}.jsonl`), entry.transcriptPath) ? old : null;
}

/** Append one line to the operator-facing pipeline log. Never throws. */
function logLine(line: string): void {
  try {
    mkdirSync(JARILO_HOME, { recursive: true });
    appendFileSync(PIPELINE_LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // A log write must never take down a background run.
  }
}

// ─── Headless LLM calls ─────────────────────────────────────────────

/**
 * The model call itself failed: it could not be started, exited non-zero or
 * reported an error of its own. Running out of time is not this, nor is a
 * failure after the model answered.
 */
export class ModelCallError extends Error {}

/**
 * Run a prompt through headless Claude and return the raw text response.
 *
 * The prompt goes over stdin, not argv: a 150K-char transcript slice exceeds
 * the argument length limit on Linux.
 *
 * Bounded by JARILO_EXTRACT_TIMEOUT_MS. Without a timeout a wedged `claude -p`
 * holds the run open forever, and because the sweep retries the queue entry
 * after 30 minutes, a hung run that later woke up could double-process the same
 * session. Killing it converts that into an ordinary failure, which the
 * queue-survives-for-sweep policy already handles.
 *
 * SIGKILL rather than SIGTERM: the point of the timer is that this process is
 * not responding, so asking politely is not a plan.
 *
 * JARILO_PIPELINE=1 marks the child as the pipeline's own. Claude Code's hooks
 * fire for `claude -p` exactly as they do for an interactive session, so without
 * the marker this extraction call would trigger a UserPromptSubmit injection
 * (memory context, with its consolidation side effect, prepended to the
 * extraction prompt) and a SessionEnd capture of the extractor's own session.
 * Every hook checks for it and exits immediately, which is why this is set here
 * and not somewhere more convenient: the env var crossing the process boundary
 * IS the exclusion mechanism.
 */
export function runHeadless(prompt: string): Promise<string> {
  const [cmd, ...args] = EXTRACT_CMD
    ? EXTRACT_CMD.split(/\s+/)
    // --no-session-persistence: without it every extraction and arbitration call
    // leaves a transcript under ~/.claude/projects — a second, plaintext copy of
    // the whole sliced conversation per call, which nothing ever reads.
    : ['claude', '-p', '--model', EXTRACT_MODEL, '--output-format', 'json', '--no-session-persistence',
      '--disallowed-tools', '*',
      // And no MCP servers. Disallowing every tool leaves the model none to
      // call, but Claude Code still STARTS each server the operator has
      // registered (measured: ten connected, 3.6 s a call against 2.2 s with
      // none) — each a process holding the operator's credentials, started for
      // a call whose input is somebody's transcript.
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];

  // The extractor's own environment, marked as the pipeline's, minus the
  // gateway's bearer token. An extractor the gateway started inherits that
  // token, and the model's process has no use for a credential that opens
  // everyone's memory.
  const env: NodeJS.ProcessEnv = { ...process.env, JARILO_PIPELINE: '1' };
  delete env.JARILO_GATEWAY_TOKEN;
  // Likewise the stores' own credentials: the model's process opens no store.
  delete env.JARILO_QDRANT_API_KEY;
  delete env.JARILO_REDIS_PASSWORD;
  if (env.REDIS_URL && redisUrlHasPassword(env.REDIS_URL)) delete env.REDIS_URL;

  return new Promise((resolve, reject) => {
    const cannotStart = (err: unknown) =>
      new ModelCallError(`failed to spawn ${cmd}: ${err instanceof Error ? err.message : String(err)}`);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        // Not inherited. The extractor is started by a session's hook and so sits
        // in that session's directory, which for a worktree or a temp directory is
        // often deleted right after the session ends; `claude -p` then refuses to
        // start ("the current directory no longer exists") on this run and on
        // every retry. JARILO_HOME exists — ensureDirs() made it — and has no
        // project CLAUDE.md or .mcp.json for an extraction call to load.
        cwd: JARILO_HOME,
      });
    } catch (err) {
      reject(cannotStart(err));
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      log.error('headless call timed out, killing child', { cmd, timeoutMs: EXTRACT_TIMEOUT_MS, pid: child.pid });
      child.kill('SIGKILL');
    }, EXTRACT_TIMEOUT_MS);

    // Do not hold the event loop open on the timer alone.
    timer.unref?.();

    const settle = (fn: () => void) => {
      clearTimeout(timer);
      fn();
    };

    child.stdout!.on('data', (d) => { stdout += d.toString(); });
    child.stderr!.on('data', (d) => { stderr += d.toString(); });

    child.on('error', (err) => settle(() => reject(cannotStart(err))));

    child.on('close', (code) => settle(() => {
      if (timedOut) {
        // Not a ModelCallError: a slice the model never finishes is the entry's
        // own trouble, so it uses one of the entry's attempts.
        reject(new Error(
          `${cmd} exceeded JARILO_EXTRACT_TIMEOUT_MS (${EXTRACT_TIMEOUT_MS}ms) and was killed; ` +
          'the queue entry is left for --sweep to retry',
        ));
        return;
      }
      if (code !== 0) {
        // `claude -p` says why on stdout, in its envelope, when it has nothing on stderr.
        const said = reportedError(stdout) ?? '';
        reject(new ModelCallError(withLoginCause(`${cmd} exited ${code}: ${(stderr.trim() ? stderr : said).slice(0, 500)}`, `${stderr} ${said}`)));
        return;
      }
      const failure = reportedError(stdout);
      if (failure !== null) {
        reject(new ModelCallError(withLoginCause(`${cmd} reported an error: ${failure.slice(0, 500)}`, failure)));
        return;
      }
      resolve(stdout);
    }));

    // A child that exits before reading stdin makes this write fail; that is the
    // spawn/close path's business, not an unhandled error.
    child.stdin!.on('error', () => { /* reported via close/error above */ });
    child.stdin!.write(prompt);
    child.stdin!.end();
  });
}

/**
 * Find the first balanced JSON object in a string.
 *
 * Models wrap JSON in prose or fences no matter how firmly asked not to, and
 * `claude -p --output-format json` wraps the answer in its own envelope on top.
 * Brace-matching (string- and escape-aware) is more robust than a regex here.
 */
export function firstJsonObject(text: string): unknown {
  const start = text.indexOf('{');
  if (start === -1) throw new Error('no JSON object found in model output');

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];

    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
  }

  throw new Error('unterminated JSON object in model output');
}

/**
 * What `claude -p` says when its login is missing, expired or refused. It is
 * matched on the CLI's own words, so a failure that only mentions the word
 * "token" somewhere is not taken for one.
 */
const LOGIN_REJECTED = /not logged in|please run \/login|invalid api key|invalid x-api-key|oauth (?:access )?token (?:has )?(?:expired|revoked|is (?:invalid|not valid))|invalid (?:oauth )?(?:bearer )?token|authentication[_ ]error|failed to authenticate|\b401\b/i;

/**
 * A model failure's text, led by the login as its cause when `evidence` says so.
 * The cause is cut to 200 characters when it is logged, so the lead goes first;
 * anything shaped like a key is cut out, though the CLI does not print one.
 */
export function withLoginCause(message: string, evidence: string): string {
  const text = message.replace(/sk-ant-[A-Za-z0-9_-]+/g, '<key>');
  return LOGIN_REJECTED.test(evidence)
    ? `login rejected (see: npm run doctor -- --gateway): ${text}`
    : text;
}

/**
 * What the CLI says went wrong when it fails and still exits 0: its envelope,
 * with `is_error: true`. Null for any other output.
 */
function reportedError(output: string): string | null {
  try {
    const envelope = firstJsonObject(output) as { is_error?: unknown; result?: unknown; subtype?: unknown };
    if (envelope.is_error !== true) return null;
    return String(envelope.result ?? envelope.subtype ?? 'no detail given');
  } catch {
    return null;
  }
}

/**
 * Unwrap the `claude -p --output-format json` envelope, then find the payload
 * inside the model's own answer. Falls back to treating the whole output as the
 * answer when the override command emits bare text.
 */
export function parseModelJson(raw: string): unknown {
  let answer = raw;
  try {
    const envelope = firstJsonObject(raw) as Record<string, unknown>;
    if (typeof envelope.result === 'string') {
      answer = envelope.result;
    } else if (envelope.facts !== undefined || envelope.verdicts !== undefined) {
      // Already the payload — an override command that returns bare JSON.
      return envelope;
    }
  } catch {
    // Not an envelope; treat the output as the answer itself.
  }
  return firstJsonObject(answer);
}

/** Default extraction call. Replaceable for tests. */
export async function runExtractionViaClaude(prompt: string): Promise<ExtractionOutput> {
  const raw = await runHeadless(prompt);
  const parsed = parseModelJson(raw) as ExtractionOutput;
  if (!parsed || !Array.isArray(parsed.facts)) {
    throw new Error('extraction output missing facts array');
  }
  return parsed;
}

/** Default arbitration call. Replaceable for tests. */
export async function runArbitrationViaClaude(prompt: string): Promise<ArbitrationVerdict[]> {
  const raw = await runHeadless(prompt);
  const parsed = parseModelJson(raw) as { verdicts?: ArbitrationVerdict[] };
  if (!parsed || !Array.isArray(parsed.verdicts)) {
    throw new Error('arbitration output missing verdicts array');
  }
  return parsed.verdicts;
}

// ─── Arbitration ────────────────────────────────────────────────────

/**
 * Whether a candidate is about how things stand right now. Read strictly: only
 * the boolean `true` counts, and outside content is never state.
 */
const isStateFact = (fact: { state?: unknown; external?: boolean }): boolean =>
  fact.state === true && fact.external !== true;

export interface ArbitrationCounts {
  add: number;
  update: number;
  delete: number;
  noop: number;
}

/**
 * What became of the arbitration calls whose failure a run survives: the one
 * about outside facts, and the "is this already stored?" question. `none` means
 * the run had no need of it. The call about the session's own facts is not here:
 * when it fails, the run does.
 */
export interface ArbitrationCalls {
  outside: 'ok' | 'failed' | 'none';
  stored: 'ok' | 'failed' | 'none';
}

/**
 * Decide and apply what each candidate fact does to the store.
 *
 * Each candidate is embedded once, as a document — it is a statement, not a
 * question — and that same vector is reused for neighbour lookup and for the
 * eventual write, so nothing is embedded twice.
 *
 * DELETEs are applied here (a payload flag on an existing point); ADDs and
 * UPDATEs are returned for consolidateSession to store, so they pass through
 * the existing auto-linking and episode wiring rather than a second write path.
 *
 * @param sessionId - Whose run this is. Recorded on whatever a DELETE retires, so
 *   that a purge of that session can bring it back.
 * @param holdClaim - Called before anything is written here; it throws when the
 *   queue entry is no longer this run's.
 */
export async function arbitrate(
  candidates: Array<ExtractionOutput['facts'][number] & { external?: boolean }>,
  runArbitration: (prompt: string) => Promise<ArbitrationVerdict[]>,
  sessionProject?: string | null,
  sessionId?: string,
  holdClaim?: () => void,
): Promise<{
  memories: ExtractedMemory[];
  counts: ArbitrationCounts;
  calls: ArbitrationCalls;
  /** The text of each external memory this run deleted or replaced. */
  retiredExternal: string[];
}> {
  const counts: ArbitrationCounts = { add: 0, update: 0, delete: 0, noop: 0 };
  const calls: ArbitrationCalls = { outside: 'none', stored: 'none' };
  const privateTags = privateProjects().map((name) => `project:${name}`);
  const memories: ExtractedMemory[] = [];

  if (!candidates.length) return { memories, counts, calls, retiredExternal: [] };

  // Step 1: neighbours for every candidate.
  const withNeighbors = [];
  for (let i = 0; i < candidates.length; i++) {
    const fact = candidates[i];
    const embedding = await embed(fact.content, 'document');
    // Episodes are excluded: arbitration may issue UPDATE or DELETE against a
    // neighbour, and an episode is a session narrative, not a claim that can be
    // corrected or falsified by a later fact. Superseding one would destroy the
    // record of what happened.
    //
    // excludeKind rather than kind:'fact' — a positive match would also drop the
    // pre-v0.3 memories that have no `kind` field, and a fact that cannot be seen
    // as a neighbour gets duplicated by ADD instead of merged by UPDATE.
    //
    // Patterns are excluded for the same reason: they are operator-authored
    // data, and an UPDATE or DELETE against one would disarm a tripwire with
    // nothing to say it had happened.
    //
    // Goals too. A fact resembling a goal would otherwise retire it by UPDATE or
    // DELETE, with no goal left behind: goalUpdates is how the pipeline moves a
    // goal, and it changes the goal in place. The cost is that a fact restating a
    // goal is stored beside it once, since it cannot NOOP against it; repeats then
    // match that stored fact. consolidateSession's dedup skips goals to match, or
    // the fact would be dropped there instead.
    //
    // And private projects. A neighbour is something a model may be told to
    // UPDATE, with its text in front of it, so the neighbours of a session's
    // facts are records of that session's own domain: nothing of a private
    // project it is not in, and — from a private project's session — nothing
    // but that project's own. `sessionProject` undefined is a caller that is
    // not a session, and it compares with everything.
    const neighbors = await searchByEmbedding(embedding, ARBITRATION_NEIGHBORS, 0.0, {
      excludeKind: 'episode',
      excludeTags: [...PATTERN_TAGS, ...GOAL_TAGS],
      ...(sessionProject !== undefined ? { domainOf: sessionProject } : {}),
    });
    withNeighbors.push({
      index: i,
      fact,
      embedding,
      // A candidate in the session's own words is never SHOWN outside content,
      // and a memory it was not shown is not a valid target. See step 2.
      neighbors: neighbors.filter((n) => fact.external === true || n.memory.origin !== 'external').map((n) => ({
        id: n.memory.id,
        content: n.memory.content,
        createdAt: n.memory.createdAt,
        tier: n.memory.tier,
        score: n.score,
        external: n.memory.origin === 'external',
        tags: n.memory.tags,
        state: n.memory.state === true,
      })),
      // The external memories a candidate in the session's own words reads
      // almost exactly like. It is not shown them above; see step 4.
      restated: fact.external === true ? [] : neighbors
        .filter((n) => n.memory.origin === 'external' && n.score >= RESTATEMENT_SIMILARITY)
        .map((n) => ({ id: n.memory.id, content: n.memory.content, createdAt: n.memory.createdAt, tier: n.memory.tier, score: n.score })),
    });
  }

  // Step 2: one batched call per KIND of candidate. Batched, because it is
  // cheaper than N calls and lets the model see candidates that should merge
  // into one memory. Per kind, because of what a verdict can do.
  //
  // The call that decides for the session's own facts writes TRUSTED memories:
  // an UPDATE stores the content the model returns. So that call must contain
  // no outside text at all — no fact drawn from outside content, and no
  // external memory as a neighbour (filtered in step 1). Extraction is already
  // split this way; one shared arbitration call was where a page's words and a
  // trusted write still met in the same prompt. The second call reads the
  // outside facts, and nothing it returns can be trusted or can touch a trusted
  // memory — the rules below see to that.
  //
  // A verdict counts only for a candidate that was IN the call that returned
  // it: the outside call must not be able to answer for a trusted candidate.
  //
  // Each call numbers its candidates from 0, as the prompt's example does, and
  // an answer is mapped back by position. Numbering across both calls made the
  // second one start at 3 or 7, and a model that renumbered from 0 had every
  // one of its verdicts thrown away.
  const today = new Date().toISOString().split('T')[0];
  const byIndex = new Map<number, ArbitrationVerdict>();
  const groups = [
    withNeighbors.filter((c) => c.fact.external !== true),
    withNeighbors.filter((c) => c.fact.external === true),
  ];
  for (const [which, group] of groups.entries()) {
    if (!group.length) continue;
    let answered: ArbitrationVerdict[];
    try {
      answered = await runArbitration(buildArbitrationPrompt({
        today,
        candidates: group.map((c, position) => ({
          index: position,
          content: c.fact.content,
          state: isStateFact(c.fact),
          neighbors: c.neighbors,
        })),
      }));
    } catch (err) {
      // The outside call failing must not cost the session its own facts, any
      // more than the outside extraction pass may. Its candidates get no
      // verdict, and a candidate with no verdict is stored as new.
      if (which === 0) throw err;
      calls.outside = 'failed';
      log.warn('arbitration of outside facts failed; storing them as new', {
        candidates: group.length,
        error: err instanceof Error ? err.message : err,
      });
      continue;
    }
    if (which === 1) calls.outside = 'ok';
    let dropped = 0;
    for (const verdict of answered) {
      const candidate = Number.isInteger(verdict?.index) ? group[verdict.index] : undefined;
      if (candidate) byIndex.set(candidate.index, verdict);
      else dropped++;
    }
    if (dropped) log.warn('arbitration verdicts naming no candidate of their own call dropped', { dropped });
  }

  // Step 3: apply.
  const now = new Date().toISOString();
  // State candidates called "already stored" that are stored all the same.
  let restatedStates = 0;
  // What each candidate would be stored as if it is stored as NEW. Step 4 looks
  // for these very objects in `memories`: an update is a different object.
  const stored = new Map<number, ExtractedMemory>();
  // What an honoured DELETE or UPDATE of this run targets. Step 4 must not call
  // a fact "already stored" on the strength of a memory that is on its way out.
  const retired = new Set<string>();
  // Of those, the external ones, by id. Consolidation sees active records only,
  // so it is told what these said: a page retracting its own claim must not turn
  // the assistant's restatement of that claim into a trusted fact.
  const retiredExternal = new Map<string, string>();
  const retire = (candidate: { neighbors: Array<{ id: string; content: string; external: boolean }> }, targetId: string) => {
    retired.add(targetId);
    const target = candidate.neighbors.find((n) => n.id === targetId);
    if (target?.external) retiredExternal.set(targetId, target.content);
  };

  for (const candidate of withNeighbors) {
    const verdict = byIndex.get(candidate.index);
    const validTargets = new Set(candidate.neighbors.map((n) => n.id));

    // A missing verdict means the model skipped the candidate. Default to ADD:
    // the whole point of the pipeline is that facts get recorded, and a
    // redundant memory is recoverable while a dropped one is not.
    const action = verdict?.action ?? 'ADD';

    // Origin is decided here, by which extraction pass the candidate came out
    // of — never by anything a model returned.
    const origin: MemoryOrigin = candidate.fact.external === true ? 'external' : 'session';
    const externalTargets = new Set(candidate.neighbors.filter((n) => n.external).map((n) => n.id));
    const state = isStateFact(candidate.fact);
    const stateTargets = new Set(candidate.neighbors.filter((n) => n.state).map((n) => n.id));

    const base = {
      content: candidate.fact.content,
      tier: candidate.fact.tier,
      tags: candidate.fact.tags,
      importance: candidate.fact.importance,
      origin,
      ...(state ? { state } : {}),
    };
    stored.set(candidate.index, base);

    // Outside content may add to memory, and may correct what earlier outside
    // content said. It may not rewrite or retire anything else: a web page that
    // says "the deploy command is now X" must not be able to replace what the
    // user said the deploy command is. The VERDICT is refused, not the fact —
    // it is stored beside the memory it tried to change, marked external.
    if (
      origin === 'external' && (action === 'UPDATE' || action === 'DELETE')
      && !!verdict?.targetId && validTargets.has(verdict.targetId) && !externalTargets.has(verdict.targetId)
    ) {
      log.warn('external fact may not change a trusted memory, treating as ADD', { action, targetId: verdict.targetId });
      memories.push(base);
      counts.add++;
      continue;
    }

    // How things stand may replace or end how things stood, and nothing else:
    // "the branch is merged now" must not overwrite or retire a decision about
    // that branch. Refused the same way — the fact is stored beside its target,
    // still state.
    if (
      state && (action === 'UPDATE' || action === 'DELETE')
      && !!verdict?.targetId && validTargets.has(verdict.targetId) && !stateTargets.has(verdict.targetId)
    ) {
      log.warn('state fact may not change a memory that is not state, treating as ADD', { action, targetId: verdict.targetId });
      memories.push(base);
      counts.add++;
      continue;
    }

    if (action === 'NOOP') {
      // How things stand, said again, is stored again: dropped here, the older
      // record would fade though it is still true. Consolidation replaces the
      // state neighbour with it. Against a lasting neighbour alone the NOOP
      // stands — a short-lived copy beside it would add nothing.
      if (state && candidate.neighbors.some((n) => n.state && n.score >= DUPLICATE_SIMILARITY)) {
        memories.push(base);
        counts.add++;
        restatedStates++;
        continue;
      }
      counts.noop++;
      continue;
    }

    if (action === 'DELETE') {
      // Only a neighbour the model was actually shown may be invalidated —
      // a hallucinated id must never reach a write.
      if (!verdict?.targetId || !validTargets.has(verdict.targetId)) {
        log.warn('arbitration DELETE with invalid target, treating as ADD', {
          targetId: verdict?.targetId,
        });
        memories.push(base);
        counts.add++;
        continue;
      }
      holdClaim?.();
      await invalidate(verdict.targetId, now, sessionId);
      retire(candidate, verdict.targetId);
      log.info('arbitration invalidated memory', { targetId: verdict.targetId });
      counts.delete++;
      continue;
    }

    if (action === 'UPDATE') {
      if (!verdict?.targetId || !validTargets.has(verdict.targetId) || !verdict.content) {
        log.warn('arbitration UPDATE missing target or content, treating as ADD', {
          targetId: verdict?.targetId,
          hasContent: !!verdict?.content,
        });
        memories.push(base);
        counts.add++;
        continue;
      }
      // supersedes makes consolidateSession skip dedup for this memory and set
      // confidence 0 + invalidatedAt on the target.
      // An update onto outside content stays outside content, whoever wrote the
      // update: otherwise the assistant restating an external memory in a later
      // session would launder it into a trusted one. Trust is raised on purpose
      // (memory_save with supersedes), never as a side effect. Since the calls
      // were split, a candidate in the session's own words is not shown external
      // memories and cannot name one here; the rule stays as the last line.
      // An update onto a record of a private project stays in that project:
      // the merged text is that record's text too, and the new fact's own tags
      // may name another project only. Then held to what the session may write
      // (writtenTags()).
      const kept = (candidate.neighbors.find((n) => n.id === verdict.targetId)?.tags ?? [])
        .filter((tag) => privateTags.includes(tag));
      const merged = kept.length ? [...new Set([...base.tags, ...kept])] : base.tags;
      retire(candidate, verdict.targetId);
      // The length guard again, on what is stored: this text is the model's, and
      // nothing has measured it. Too long to be state, it is an ordinary fact,
      // and replaces the neighbour all the same.
      const tooLong = state && verdict.content.length > STATE_MAX_LENGTH;
      memories.push({
        ...base,
        ...(tooLong ? { state: false } : {}),
        tags: sessionProject === undefined ? merged : writtenTags(sessionProject, merged),
        content: verdict.content,
        supersedes: [verdict.targetId],
        origin: externalTargets.has(verdict.targetId) ? 'external' : origin,
      });
      counts.update++;
      continue;
    }

    memories.push(base);
    counts.add++;
  }
  if (restatedStates) log.debug('state facts called already stored, stored to replace the older', { count: restatedStates });

  // Step 4: "is this already stored?" — for a fact in the session's own words
  // that is about to be stored as new and reads almost exactly like an EXTERNAL
  // memory it was never shown. Consolidation will replace that memory with it
  // and keep it external, because code cannot tell a correction from an echo;
  // and the commonest case by far is the echo — the assistant saved a memory
  // after reading a page, and extraction found the same fact in the
  // conversation. Replacing the save with its echo cost it the tier it was
  // saved with, every time.
  //
  // So a model is asked, in a call of its own that holds only these candidates
  // and the external memories they resemble. The one answer that is honoured is
  // NOOP: what is stored already says this, the stored memory stays as it is
  // and the candidate is dropped. Any other verdict, none, or a failed call
  // leaves everything as it was. The call cannot raise trust and writes no
  // text. What it can do wrong is keep an external memory that a correction
  // should have replaced — and that memory is still marked external.
  //
  // A memory this run has just deleted or replaced is not offered for comparison,
  // and a candidate left with none is not asked about.
  const asked = withNeighbors
    .map((c) => ({ ...c, restated: c.restated.filter((r) => !retired.has(r.id)) }))
    .filter((c) => c.restated.length > 0 && memories.includes(stored.get(c.index) as ExtractedMemory));
  if (asked.length) {
    let answered: ArbitrationVerdict[] = [];
    try {
      answered = await runArbitration(buildArbitrationPrompt({
        today,
        candidates: asked.map((c, position) => ({
          index: position,
          content: c.fact.content,
          state: isStateFact(c.fact),
          neighbors: c.restated,
        })),
      }));
      calls.stored = 'ok';
    } catch (err) {
      calls.stored = 'failed';
      log.warn('the already-stored question failed; storing the facts as before', {
        candidates: asked.length,
        error: err instanceof Error ? err.message : err,
      });
    }
    let kept = 0;
    for (const verdict of answered) {
      const candidate = Number.isInteger(verdict?.index) ? asked[verdict.index] : undefined;
      if (!candidate || verdict.action !== 'NOOP') continue;
      const at = memories.indexOf(stored.get(candidate.index) as ExtractedMemory);
      if (at === -1) continue;
      memories.splice(at, 1);
      counts.add--;
      counts.noop++;
      kept++;
    }
    log.info('already-stored question', { asked: asked.length, kept });
  }

  log.info('arbitration complete', counts);
  return { memories, counts, calls, retiredExternal: [...retiredExternal.values()] };
}

/**
 * Retire a memory on a DELETE verdict, recording which session's run did it and
 * what the confidence was, so that a purge of that session can undo it.
 *
 * One that is already retired is left as it is: a second verdict on it in the
 * same run would record 0 as what it was.
 */
async function invalidate(id: string, at: string, sessionId: string | undefined): Promise<void> {
  const [point] = await db.retrieve({ ids: [id], with_payload: ['confidence'] });
  const confidence = Number((point?.payload as Record<string, unknown> | null | undefined)?.confidence ?? 0);
  if (!(confidence > 0)) return;
  await db.setPayload({
    points: [id],
    payload: {
      confidence: 0,
      invalidatedAt: at,
      ...(sessionId ? { invalidatedBy: sessionId, invalidatedConfidence: confidence } : {}),
    },
  });
}

// ─── Reserved tag families ──────────────────────────────────────────

/**
 * Tag families that mean something to a subsystem, so a fact may not carry them.
 *
 * `goal:*` would mint a goal outside memory_goal and goalUpdates, skipping the
 * dedup-against-goals in createOrUpdateGoal. `pattern:*` would forge a tripwire.
 * storeMemory drops pattern tags as its last line, but it cannot do the same for
 * goals: memory_goal writes through it, with those tags, on purpose. So the
 * pipeline's door is guarded here and both families sit in this one list, which
 * is where the next family belongs. goalUpdates does not pass through here.
 */
// `scope:` since private projects: the tag that releases a private record to
// every session is the operator's to set. storeMemory strips it as the last line.
const RESERVED_FACT_TAG_PREFIXES = ['goal:', 'pattern:', 'scope:'];

const isReservedFactTag = (tag: unknown): boolean =>
  typeof tag === 'string' && RESERVED_FACT_TAG_PREFIXES.some((prefix) => tag.startsWith(prefix));

/**
 * Every fact a session leaves carries that session's project, written by code.
 *
 * The extraction prompt asks the model for the tag, and a fact without one —
 * from a private project's session — would be shown in every project. A fact
 * the model filed under ANOTHER project stays there, since sessions do report
 * on other projects; unless this session's project is private, in which case it
 * carries this one as well: nothing said in a private project's session leaves
 * it by being filed elsewhere. And a private project is named only by its own
 * sessions: from any other the name is dropped, and the fact is filed as if the
 * model had not given it.
 */
function stampProject(memories: ExtractedMemory[], project: string): ExtractedMemory[] {
  const privates = privateProjects();
  const here = isProjectName(project) ? project : null;
  return memories.map((memory) => {
    let tags = writtenTags(here, memory.tags, undefined, privates);
    // The session's own project on a fact that names none. Added after, not
    // handed over as `named`: a fact whose other-project tag was just dropped
    // counts as naming none.
    if (here && !tags.some((tag) => tag.startsWith('project:'))) tags = [...tags, `project:${here}`];
    return tags === memory.tags ? memory : { ...memory, tags };
  });
}

/**
 * Strip reserved tags from what arbitration decided to store, ADD and UPDATE
 * alike. A warn with a count only: tags are model-authored text.
 */
function stripReservedTags(memories: ExtractedMemory[]): ExtractedMemory[] {
  let stripped = 0;
  const clean = memories.map((memory) => {
    if (!Array.isArray(memory.tags) || !memory.tags.some(isReservedFactTag)) return memory;
    stripped++;
    return { ...memory, tags: memory.tags.filter((tag) => !isReservedFactTag(tag)) };
  });
  if (stripped) log.warn('reserved tags stripped from extracted facts', { facts: stripped });
  return clean;
}

// ─── Goal updates ───────────────────────────────────────────────────

/**
 * Apply goal updates the extractor reported.
 *
 * Goes through the shared updateGoal() so the in-place semantics are identical
 * to memory_goal's. A goalId that does not resolve is reported and skipped —
 * guessing which goal was meant is worse than doing nothing.
 *
 * @param allowedGoalIds - The ids that were actually offered in the prompt.
 *   Anything else is discarded, mirroring arbitration's targetId discipline: the
 *   prompt forbids inventing ids, and this makes that a guarantee rather than a
 *   request. A hallucinated id here would silently rewrite an unrelated goal.
 */
async function applyGoalUpdates(
  updates: NonNullable<ExtractionOutput['goalUpdates']>,
  allowedGoalIds: Set<string>,
  project: string,
): Promise<number> {
  let applied = 0;
  for (const update of updates) {
    if (!update?.goalId) continue;

    if (!allowedGoalIds.has(update.goalId)) {
      log.warn('goal update dropped: goalId was not offered to the extractor', {
        goalId: update.goalId,
        offered: allowedGoalIds.size,
      });
      continue;
    }

    try {
      const result = await updateGoal({
        goalId: update.goalId,
        status: update.status,
        progress: update.progress,
        sessionProject: isProjectName(project) ? project : null,
      });
      if (result) applied++;
      else log.warn('goal update skipped: unknown goalId', { goalId: update.goalId });
    } catch (err) {
      log.warn('goal update failed', { goalId: update.goalId, error: err instanceof Error ? err.message : err });
    }
  }
  return applied;
}

// ─── Stated goals ───────────────────────────────────────────────────

/** Shortest quote that counts as evidence that the user stated a goal. */
const GOAL_QUOTE_MIN = 12;
/** Longest description a proposed goal may have. */
const GOAL_DESCRIPTION_MAX = 500;
/** Goals one run may take from its proposals. */
const NEW_GOALS_PER_RUN = 2;

/** How a quote and what the user typed are compared: spacing and case aside. */
const comparable = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Which proposed goals count. The model proposes; this decides.
 *
 * The evidence is a quote that occurs in one message the USER typed in this
 * slice — not in pasted text, not in anything the assistant wrote, not in text
 * that rode on a tool result. A description that names a signalled pattern is
 * refused like a fact that does: a tripwire causes no write.
 *
 * @returns The descriptions to create, at most NEW_GOALS_PER_RUN.
 */
function statedGoals(
  proposals: ExtractionOutput['newGoals'],
  messages: SlicedMessage[],
  fromSignal: (text: string) => boolean,
): string[] {
  if (!Array.isArray(proposals)) return [];

  const typed = messages
    .filter((m) => m.role === 'user' && !m.external && !m.untyped)
    // The slicer's own mark on a long message is not something the user typed.
    .map((m) => comparable(m.text.replace(/…\[truncated\]$/, '')));

  const accepted: string[] = [];
  for (const proposal of proposals) {
    if (accepted.length === NEW_GOALS_PER_RUN) break;
    const description = typeof proposal?.description === 'string' ? proposal.description.trim() : '';
    const quote = typeof proposal?.quote === 'string' ? comparable(proposal.quote) : '';
    if (!description || description.length > GOAL_DESCRIPTION_MAX || fromSignal(description)) continue;
    if (quote.length < GOAL_QUOTE_MIN || !typed.some((text) => text.includes(quote))) continue;
    accepted.push(description);
  }

  // A count only: a dropped proposal is model-authored text.
  const dropped = proposals.length - accepted.length;
  if (dropped) log.warn('proposed goals dropped', { dropped });
  return accepted;
}

/**
 * Create the goals that count, through the door memory_goal uses: a restated
 * goal of the session's domain is folded into the one it restates, and never
 * stored beside it.
 *
 * @returns How many are new records.
 */
async function createStatedGoals(descriptions: string[], project: string): Promise<number> {
  const here = isProjectName(project) ? project : null;
  let created = 0;
  for (const description of descriptions) {
    try {
      const goal = await createOrUpdateGoal({
        description,
        status: 'active',
        tags: ['goal:active', ...(here ? [`project:${here}`] : [])],
        sessionProject: here,
      });
      if (goal.created) created++;
    } catch (err) {
      log.warn('goal create failed', { error: err instanceof Error ? err.message : err });
    }
  }
  return created;
}

// ─── Pattern outcomes ───────────────────────────────────────────────

/**
 * Turn the extractor's patternOutcomes into what is stored on the episode.
 *
 * The SIGNALS decide which patterns fired — they are in the transcript, so the
 * fire count never depends on the model. The model only decides "engaged", and
 * only for names that were actually signalled: anything else is dropped with a
 * warning, the goalUpdates allowlist discipline. A signalled pattern the model
 * said nothing about is recorded as not engaged — "when unclear, false".
 *
 * Exported for testing.
 */
export function resolvePatternOutcomes(
  reported: ExtractionOutput['patternOutcomes'],
  signalled: string[],
): Array<{ name: string; engaged: boolean }> {
  const allowed = new Set(signalled);
  const engaged = new Map<string, boolean>();
  let dropped = 0;

  for (const outcome of Array.isArray(reported) ? reported : []) {
    const name = typeof outcome?.name === 'string' ? outcome.name : '';
    if (!allowed.has(name)) {
      dropped++;
      continue;
    }
    engaged.set(name, engaged.get(name) === true || outcome.engaged === true);
  }

  // A count, not the names: an unsignalled "name" came from the model and could
  // be anything — a cue phrase included — so it does not go to the log.
  if (dropped) log.warn('pattern outcomes dropped: names were not signalled in this session', { dropped });

  // One outcome per signal NOTE, not per name: a slice that spans both halves
  // of a session (PreCompact's run never completed) can hold the same pattern
  // twice, and "fired N×" must count both.
  return signalled.map((name) => ({ name, engaged: engaged.get(name) === true }));
}

// ─── What the session saved itself ──────────────────────────────────

/**
 * Attribute the memories a session saved through memory_save.
 *
 * A tool write is made by the session's model, with nothing recording what led
 * to it — and a model that has just read a web page can be talked into saving
 * what the page said. The tool cannot know that; the transcript does. So every
 * such memory is given its real session id (the tool only had a generated one),
 * which is what makes "remove what that session left behind" possible, and the
 * ones saved while outside content was in play become `external`.
 *
 * Only memories the tool itself stamped `tool` are touched: an id in a
 * transcript is text, and text must not be able to relabel an arbitrary memory.
 * Demotion changes the origin and nothing else. The tier stays, which is why
 * Core Memories excludes external memories whatever their tier.
 *
 * Safe to repeat: a run that fails later is retried, and a memory already
 * turned external is no longer `tool`, so it is not counted or touched again.
 *
 * The episode a memory_consolidate call created takes the session id too, and is
 * RETIRED when the call was made after an outside read: the pipeline writes the
 * session's narrative itself, from what the user said. An episode carries no
 * `tool` stamp, so only the slicer's mark and the record's kind name one. It is
 * not counted in what is returned, which is about memories.
 */
export async function attributeToolWrites(
  sessionId: string,
  writes: TranscriptSlice['toolWrites'],
): Promise<{ saved: number; demoted: number }> {
  if (!writes.length) return { saved: 0, demoted: 0 };

  await attributeEpisodes(sessionId, writes.filter((w) => w.episode));

  const marked = new Set(writes.filter((w) => w.external).map((w) => w.id));
  const points = await db.retrieve({ ids: [...new Set(writes.map((w) => w.id))], with_payload: true });
  const tool = points
    .filter((p) => (p.payload as Record<string, unknown> | null | undefined)?.origin === 'tool')
    .map((p) => p.id);
  if (!tool.length) return { saved: 0, demoted: 0 };

  await db.setPayload({ points: tool, payload: { sessionId } });
  // And on the team's copy of any that were published before this ran: it says
  // which session it came from, and at the time only the id the model supplied
  // was there to say. Before the demotion below, which ends the retries.
  const published = points.filter((p) => tool.includes(p.id)
    && typeof (p.payload as Record<string, unknown> | null | undefined)?.sharedAs === 'string');
  await setPublishedSession(published.map((p) => String(p.id)), sessionId);

  const demote = tool.filter((id) => marked.has(String(id)));
  if (demote.length) {
    // The team's copy first. A memory saved after an outside read may have been
    // published in the same session, before this ran, and the copy takes the
    // mark too. In this order a failure half way leaves the source still
    // `tool`, so the next run does both again; the other way round the source
    // was already `external`, the retry passed it by, and the copy stayed
    // unmarked for good.
    const copies = await followPublished(demote.map(String), 'external');
    await db.setPayload({ points: demote, payload: { origin: 'external' } });
    log.info('tool writes made after an outside read marked external', { sessionId, demoted: demote.length, copies });
  }
  return { saved: tool.length, demoted: demote.length };
}

/** The episode half of attributeToolWrites(). */
async function attributeEpisodes(sessionId: string, writes: TranscriptSlice['toolWrites']): Promise<void> {
  if (!writes.length) return;
  const marked = new Set(writes.filter((w) => w.external).map((w) => w.id));
  const points = (await db.retrieve({ ids: [...new Set(writes.map((w) => w.id))], with_payload: ['kind', 'confidence'] }))
    .map((p) => ({ id: p.id, payload: (p.payload ?? {}) as Record<string, unknown> }))
    .filter((p) => p.payload.kind === 'episode');
  if (!points.length) return;

  await db.setPayload({ points: points.map((p) => p.id), payload: { sessionId } });
  // Retired as a superseded record is. No `invalidatedBy`: that is what a purge
  // restores by.
  const retire = points.filter((p) => marked.has(String(p.id)) && Number(p.payload.confidence ?? 0) > 0).map((p) => p.id);
  if (retire.length) {
    await db.setPayload({ points: retire, payload: { confidence: 0, invalidatedAt: new Date().toISOString() } });
    log.info('episodes created after an outside read retired', { sessionId, retired: retire.length });
  }
}

// ─── Processing one session ─────────────────────────────────────────

export interface ProcessResult {
  status: 'stored' | 'trivial' | 'empty';
  extracted: number;
  counts: ArbitrationCounts;
  episodeId?: string;
  goalsUpdated: number;
  /** Goals this run created from what the user stated. A folded restatement is not one. */
  goalsNew: number;
  /** Pattern signals recorded on the episode (v0.4). */
  patternOutcomes: number;
  /** Facts taken from outside content, or 'failed' when that pass threw. */
  external: number | 'failed';
  /** Memories the session saved through memory_save, now carrying its session id. */
  saved: number;
  /** Of those, how many were saved after an outside read and became external. */
  demoted: number;
  /** State facts this run stored. */
  state: number;
  /** The arbitration call about outside facts. */
  arbOutside: ArbitrationCalls['outside'];
  /** The "is this already stored?" call. */
  arbStored: ArbitrationCalls['stored'];
  /** Session facts stored as external because they read like an external record. */
  converted: number;
}

/**
 * The project of a captured session. The hook that queued it names the project
 * after the directory the session ENDED in, and a session is private if any
 * part of it was. Every transcript line says which directory it was written in:
 * one inside a private project's directory (privateProjectAt) makes the session
 * that project's — of several, the one with the most lines. With no such line,
 * the queued directory decides in the same way, and then the queued name.
 */
function capturedProject(queued: QueueEntry): string {
  const privates = privateProjects();
  if (!privates.length) return queued.project;

  const lines = new Map<string, number>();
  // A transcript that is not there is the slicer's to report.
  const transcript = existsSync(queued.transcriptPath) ? readFileSync(queued.transcriptPath, 'utf8') : '';
  for (const line of transcript.split('\n')) {
    let cwd: unknown;
    try {
      cwd = (JSON.parse(line) as { cwd?: unknown } | null)?.cwd;
    } catch {
      continue; // A blank or partial line says nothing about where it was written.
    }
    const name = typeof cwd === 'string' ? privateProjectAt(cwd, privates) : undefined;
    if (name) lines.set(name, (lines.get(name) ?? 0) + 1);
  }

  const most = [...lines].sort((a, b) => b[1] - a[1])[0]?.[0];
  return most ?? privateProjectAt(queued.cwd, privates) ?? queued.project;
}

/**
 * Process a single queue entry end to end.
 *
 * @param deps - Injectable LLM calls, so tests can drive the pipeline without
 *   spawning a model.
 * @throws on any failure, leaving the queue entry in place for a later sweep.
 */
export async function processSession(
  queued: QueueEntry,
  deps: {
    runExtraction: (prompt: string) => Promise<ExtractionOutput>;
    runArbitration: (prompt: string) => Promise<ArbitrationVerdict[]>;
    /**
     * Renews the run's claim on the queue entry, and throws when the claim is no
     * longer its own. Called before anything is stored. A caller with no queue
     * entry to claim leaves it out.
     */
    holdClaim?: () => void;
    /**
     * The entry was queued under its bare session id by another owner, before
     * files were named per owner: a state file under that name is read as the
     * entry's owner's. Without it a state file under the bare id is read only
     * when the earlier upload it belongs to is the start of this transcript
     * (adoptedState); otherwise it is taken to be the configured owner's.
     */
    legacyName?: boolean;
  },
): Promise<ProcessResult> {
  // The session's project, for everything below: what a session of a private
  // project leaves is stamped, compared and narrated as that project's.
  const entry: QueueEntry = { ...queued, project: capturedProject(queued) };
  const stateKey = keyOf(entry);
  const prior = readState(stateKey)
    ?? (deps.legacyName ? readState(entry.sessionId) : stateKey !== entry.sessionId ? adoptedState(entry) : null);
  const slice: TranscriptSlice = sliceTranscript(entry.transcriptPath, prior?.lastProcessedLine ?? 0);

  const empty: ArbitrationCounts = { add: 0, update: 0, delete: 0, noop: 0 };

  if (isTrivial(slice)) {
    // Too short to extract, but not too short to have SAVED something: a
    // one-exchange session can read a page and call memory_save. Attribution
    // needs no model call, so it is not skipped with the rest — or that memory
    // kept its `tool` origin, and its trust, for good.
    let saved = 0;
    let demoted = 0;
    if (slice.toolWrites.length) {
      await ensureCollection();
      deps.holdClaim?.();
      ({ saved, demoted } = await attributeToolWrites(entry.sessionId, slice.toolWrites));
    }
    log.info('session skipped as trivial', {
      sessionId: entry.sessionId,
      messages: slice.messages.length,
      saved,
      demoted,
    });
    // Progress is deliberately NOT recorded. A trivial slice is one too short to
    // extract YET: a session resumed for a few short exchanges at a time, or
    // closed and reopened, arrives here in increments that are each under the
    // threshold. Recording them as processed meant no run ever saw enough of the
    // conversation at once, and the whole session was lost (measured: three
    // two-message increments, three "trivial" runs, nothing stored). Left
    // pending, the next run slices them together with whatever came after.
    // Re-slicing a short tail is a file read; it costs no model call.
    return {
      status: 'trivial', extracted: 0, counts: empty, goalsUpdated: 0, goalsNew: 0, patternOutcomes: 0, external: 0, saved, demoted, state: 0,
      arbOutside: 'none', arbStored: 'none', converted: 0,
    };
  }

  await ensureCollection();

  // What the session saved itself is attributed before anything is extracted:
  // it needs no model call, and a run that fails later repeats it harmlessly.
  deps.holdClaim?.();
  const toolWrites = await attributeToolWrites(entry.sessionId, slice.toolWrites);

  // Active goals come from Qdrant, not from the transcript. The only place a
  // goalId appears in a session is memory_load's output, which is a tool_result,
  // and the slicer drops tool_results — so before this the extractor never saw an
  // id and goalUpdates could not fire even in principle.
  //
  // A failed fetch must not cost us the session's facts: extract without the
  // section, and goalUpdates degrade to the empty allowlist below.
  //
  // Deliberately NOT project-scoped (a design decision, 2026-09-30): accountability
  // is global — injection nags about other projects' stalled goals, so sessions
  // legitimately mention cross-project progress, and the extractor must be able
  // to attribute it. Each goal carries its project label so the model can tell
  // whose goal it is touching.
  let activeGoals: Array<{ id: string; content: string; project?: string }> = [];
  try {
    // Not a goal-tagged memory the pipeline has marked external. Its text was
    // written after an outside read; this prompt is the one that must hold no
    // outside text, and goalUpdates must not be able to move it.
    // Nor a goal outside this session's domain: a private project's goal is not
    // listed, text and all, in another project's extraction prompt, and a
    // private project's session cannot write its progress onto a public goal.
    // The list below is also the allowlist for goalUpdates.
    const here = isProjectName(entry.project) ? entry.project : null;
    // A record in the domain can still be another private project's too, so
    // what is listed is listed as the session is to see it.
    const goals = shownTo(here, (await getMemoriesByTag('goal:active'))
      .filter((g) => g.origin !== 'external' && sameDomain(here, g)));
    activeGoals = goals.map((g) => ({
      id: g.id,
      content: g.content,
      project: g.tags.find((t) => t.startsWith('project:'))?.slice('project:'.length),
    }));
  } catch (err) {
    log.warn('active goal fetch failed; extracting without the goals section', {
      error: err instanceof Error ? err.message : err,
    });
  }

  const extraction = await deps.runExtraction(
    buildExtractionPrompt({
      project: entry.project,
      today: new Date().toISOString().split('T')[0],
      conversation: slice.trustedText,
      activeGoals,
      patternSignals: slice.patternSignals,
    }),
  );

  // `external` is set here, false, whatever the model returned under that name.
  // `state` needs the model's word AND a short text: a longer one is an ordinary
  // fact, with the tier the model gave it (STATE_MAX_LENGTH says why).
  let tooLongForState = 0;
  const trustedFacts = (Array.isArray(extraction.facts) ? extraction.facts : [])
    .filter((f) => f?.content)
    .map((f) => {
      const state = f.state === true && f.content.length <= STATE_MAX_LENGTH;
      if (f.state === true && !state) tooLongForState++;
      return { ...f, external: false, state };
    });
  if (tooLongForState) log.debug('facts marked state but too long to be one, stored as ordinary facts', { count: tooLongForState });

  // Outside content gets its own pass, and everything that pass returns is
  // stored as external. Trust is decided by WHICH CALL a fact came out of — the
  // first call never saw the material — not by asking a model where a fact came
  // from. A failure here costs the outside facts only: the session's own are
  // already in hand, and losing those to a page that would not parse is worse.
  let outsideFacts: Array<ExtractionOutput['facts'][number] & { external: boolean }> = [];
  let outsideFailed = false;
  if (slice.externalText) {
    try {
      const outside = await deps.runExtraction(
        buildExternalExtractionPrompt({
          project: entry.project,
          today: new Date().toISOString().split('T')[0],
          material: slice.externalText,
        }),
      );
      outsideFacts = (Array.isArray(outside.facts) ? outside.facts : [])
        .filter((f) => f?.content)
        // Whatever the model returned under `state`: outside content is never state.
        .map((f) => ({ ...f, external: true, state: false }));
    } catch (err) {
      outsideFailed = true;
      log.warn('external extraction failed; storing the session without it', {
        sessionId: entry.sessionId,
        error: err instanceof Error ? err.message : err,
      });
    }
  }

  const extractedFacts = [...trustedFacts, ...outsideFacts];

  // A tripwire must never cause a write beyond its own .fired file. The prompt
  // forbids turning a SYSTEM NOTE into a fact; this makes it a guarantee: a fact
  // naming a signalled pattern, or quoting the signal, is dropped — it would
  // otherwise carry cue or reaction text into the store and into jarilo.log.
  // Names are matched as whole tokens: a pattern named `scope` must not take
  // down a fact about something "scoped", and a dropped fact is unrecoverable.
  const namePatterns = [...new Set(slice.patternSignals)]
    .map((name) => new RegExp(`(?<![a-z0-9-])${name}(?![a-z0-9-])`, 'i'));
  const fromSignal = (text: string): boolean => namePatterns.length > 0
    && (text.includes('Jarilo pattern signal') || namePatterns.some((re) => re.test(text)));
  const facts = extractedFacts.filter((f) => !fromSignal(f.content));
  if (facts.length !== extractedFacts.length) {
    log.warn('facts derived from pattern signals dropped', { dropped: extractedFacts.length - facts.length });
  }
  const external: ProcessResult['external'] = outsideFailed ? 'failed' : facts.filter((f) => f.external).length;
  const arbitrated = await arbitrate(
    facts, deps.runArbitration, isProjectName(entry.project) ? entry.project : null, entry.sessionId, deps.holdClaim,
  );
  const { counts } = arbitrated;
  const calls = { arbOutside: arbitrated.calls.outside, arbStored: arbitrated.calls.stored };
  const memories = stampProject(stripReservedTags(arbitrated.memories), entry.project);

  // From the session's own pass only: what the outside pass returns under this
  // name is never read. Created before the updates are applied, so that where a
  // restatement folds into a goal the session also closed, closed wins.
  deps.holdClaim?.();
  const goalsNew = await createStatedGoals(
    statedGoals(extraction.newGoals, slice.messages, fromSignal),
    entry.project,
  );

  const goalsUpdated = extraction.goalUpdates?.length
    ? await applyGoalUpdates(extraction.goalUpdates, new Set(activeGoals.map((g) => g.id)), entry.project)
    : 0;

  const patternOutcomes = slice.patternSignals.length
    ? resolvePatternOutcomes(extraction.patternOutcomes, slice.patternSignals)
    : [];

  // Nothing to write and no episode: record progress and stop before creating
  // an empty episode that would pollute "Recent Sessions".
  if (!memories.length && !extraction.episode) {
    if (patternOutcomes.length) {
      // Outcomes live on the episode, and a session the extractor judged not
      // worth one has nowhere to put them. Counted here so the loss is visible.
      log.info('pattern outcomes not recorded: no episode', { signals: patternOutcomes.length });
    }
    writeState(stateKey, slice.lastLine, entry.transcriptPath);
    return {
      status: 'empty', extracted: facts.length, counts, goalsUpdated, goalsNew, patternOutcomes: 0, external, ...toolWrites, state: 0,
      ...calls, converted: 0,
    };
  }

  const episode = extraction.episode;
  deps.holdClaim?.();
  const result = await consolidateSession({
    sessionId: entry.sessionId,
    memories,
    sessionSummary: episode?.summary,
    keyDecisions: episode?.keyDecisions,
    newFacts: episode?.newFacts,
    sentiment: episode?.sentiment,
    mood: episode?.mood,
    turningPoints: episode?.turningPoints,
    surprises: episode?.surprises,
    patternOutcomes: patternOutcomes.length ? patternOutcomes : undefined,
    project: isProjectName(entry.project) ? entry.project : undefined,
    visibleTo: isProjectName(entry.project) ? entry.project : null,
    retiredExternal: arbitrated.retiredExternal,
  });

  writeState(stateKey, slice.lastLine, entry.transcriptPath);

  return {
    status: 'stored',
    extracted: facts.length,
    counts,
    episodeId: result.episodeId,
    goalsUpdated,
    goalsNew,
    patternOutcomes: result.episodeId ? patternOutcomes.length : 0,
    external,
    ...toolWrites,
    state: result.stateStored,
    ...calls,
    converted: result.converted,
  };
}

// ─── Working off the queue: claims, retries, changed entries ────────

/** A claim this old is not live, whatever its pid says. */
const CLAIM_LIVE_MS = 60 * 60 * 1000;

/** A claim dated further ahead than this is not believed where its pid cannot be checked. */
const CLAIM_FUTURE_MS = 5 * 60 * 1000;

/** How long a claim with nothing readable in it counts as one being written. */
const CLAIM_WRITE_GRACE_MS = 60 * 1000;

/**
 * A takeover right is held for an instant. One dated longer ago than this was
 * left by a run that was killed while it held it.
 */
const TAKEOVER_STALE_MS = 60 * 1000;

/** Runs that did not finish, after which an entry is set aside. */
const MAX_ATTEMPTS = 5;

/**
 * Runs that failed in a model call, after which an entry is set aside: a day of
 * half-hourly tries.
 */
const MAX_MODEL_FAILURES = 48;

/** Runs of one entry, in one invocation, while it keeps changing under them. */
const MAX_ROUNDS = 3;

/** Where entries that failed every attempt are kept. Only `--requeue` reads it. */
const FAILED_DIR = join(QUEUE_DIR, 'failed');

function claimPath(sessionId: string): string {
  return join(QUEUE_DIR, `${sessionId}.claim`);
}

/** The token of each claim this process has taken, by session. */
const claimTokens = new Map<string, string>();

/** The claim was taken over: the entry is another run's now. */
class ClaimLost extends Error {}

/**
 * Where a process runs and when it started, on Linux: the pid namespace and the
 * start time `/proc` gives it (field 22 of its stat, in clock ticks since boot).
 * A pid means something only inside its namespace, and in a container pids are
 * small and come back after a restart. Absent where `/proc` has no such thing.
 */
export interface ProcessIdentity {
  ns?: string;
  start?: number;
  /** The kernel's id of this boot: pids and start times mean nothing across two of them. */
  boot?: string;
}

/** The start time in `/proc/<pid>/stat`, or null when that process is not there or it cannot be read. */
function startTimeOf(pid: number | 'self'): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // `pid (comm) state ppid …`: comm may hold spaces and brackets, so count from the LAST ")".
    // After it the fields begin at the third; the start time is the twenty-second.
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const start = Number(rest[19]);
    return Number.isInteger(start) && start >= 0 ? start : null;
  } catch {
    return null;
  }
}

let ownIdentity: ProcessIdentity | undefined;

/** This process's namespace and start time; an empty object where `/proc` does not say. */
export function processIdentity(): ProcessIdentity {
  if (ownIdentity) return ownIdentity;
  const identity: ProcessIdentity = {};
  try {
    const ns = readlinkSync('/proc/self/ns/pid');
    const start = startTimeOf('self');
    if (ns && start !== null) {
      identity.ns = ns;
      identity.start = start;
      try {
        const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
        if (boot) identity.boot = boot;
      } catch {
        // Without it, two boots cannot be told apart: the claim is judged as before.
      }
    }
  } catch {
    // No /proc: claims are written, and read, as they always were.
  }
  ownIdentity = identity;
  return identity;
}

function claimText(token?: string): string {
  return JSON.stringify({
    pid: process.pid, at: new Date().toISOString(), ...processIdentity(), ...(token ? { token } : {}),
  });
}

/**
 * Live: under an hour since it was last dated, and its pid is a running process.
 *
 * Where the claim and this process both record a pid namespace and a start time,
 * the pid can be judged: in the same namespace it must also have STARTED at that
 * time (a pid reused after a restart is another process). It cannot be judged,
 * and the claim is live while it is fresh, when
 *   - the namespaces differ (another container),
 *   - the boot ids differ (another boot of this machine; the host's own namespace
 *     has the same inode on every Linux machine, so after a reboot the namespace
 *     alone cannot say — the hour is accepted there), or
 *   - only ONE side has a namespace on record: a claim without one read inside a
 *     container (JARILO_CONTAINER=1: its writer was somewhere else), or a claim
 *     with one read where this process has none.
 * Claims without a namespace read outside a container, and machines without
 * `/proc`, keep the older rule: the pid exists.
 */
export function claimIsLive(path: string): boolean {
  let claim: { pid?: unknown; at?: unknown; ns?: unknown; start?: unknown; boot?: unknown };
  try {
    const text = readFileSync(path, 'utf8');
    try {
      claim = (JSON.parse(text) ?? {}) as typeof claim;
    } catch {
      // `wx` creates the file before the bytes land in it, and a rewrite in
      // place empties it first. Reading it just then must not look like death.
      return Date.now() - statSync(path).mtimeMs < CLAIM_WRITE_GRACE_MS;
    }
  } catch {
    return false;
  }
  const { pid, at } = claim;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  const age = Date.now() - Date.parse(String(at));
  if (!(age < CLAIM_LIVE_MS)) return false;

  const here = processIdentity();
  const claimHasNs = typeof claim.ns === 'string' && typeof claim.start === 'number';
  const hereHasNs = here.ns !== undefined;
  // Dated in the future (a clock set back, or another machine's): "fresh" would then last for
  // longer than an hour. Where the pid cannot be checked, that is not a live claim.
  const unchecked = age < -CLAIM_FUTURE_MS ? false : true;
  if (claimHasNs && !hereHasNs) return unchecked;
  if (!claimHasNs && hereHasNs && process.env.JARILO_CONTAINER === '1') return unchecked;
  if (claimHasNs && hereHasNs) {
    if (claim.ns !== here.ns) return unchecked;
    if (typeof claim.boot === 'string' && here.boot !== undefined && claim.boot !== here.boot) return unchecked;
    const start = startTimeOf(pid);
    if (start !== null) return start === claim.start;
    // The start time could not be read: the pid's existence is all there is to go by.
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process is there, and belongs to somebody else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Create a file that must not exist yet. False when it does. */
function createExclusive(path: string, text: string): boolean {
  try {
    writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

/** How long ago a file was written, in ms; null when it cannot be asked. */
function ageOf(path: string): number | null {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Take the takeover right at `lock` by writing `text` there. False when another
 * process holds it.
 *
 * A stale one is written over where it lies, not removed and created again: of
 * two processes doing that, the second removes the first's new one. The right to
 * write over it is taken with `wx` on a path of its own, and the lock is looked
 * at again under that.
 */
function takeRight(lock: string, text: string): boolean {
  if (createExclusive(lock, text)) return true;
  const stale = () => (ageOf(lock) ?? 0) > TAKEOVER_STALE_MS;
  if (!stale()) return false;
  const breaker = `${lock}.break`;
  if (!createExclusive(breaker, claimText())) return false;
  try {
    // Released meanwhile: whoever creates it first has it.
    if (!existsSync(lock)) return createExclusive(lock, text);
    if (!stale()) return false;
    writeFileSync(lock, text);
    return true;
  } finally {
    rmSync(breaker, { force: true });
  }
}

/**
 * Run `fn` holding the right to rewrite or remove somebody else's claim. False,
 * without running it, when another process holds that right.
 */
function underTakeover(claim: string, fn: () => boolean): boolean {
  const lock = `${claim}.takeover`;
  const text = claimText(randomUUID());
  if (!takeRight(lock, text)) return false;
  try {
    return fn();
  } finally {
    // Only its own: a run suspended past the minute may find another's here.
    let found: string | undefined;
    try { found = readFileSync(lock, 'utf8'); } catch { /* gone */ }
    if (found === text) rmSync(lock, { force: true });
  }
}

/** Claim an entry for this process. False when another run holds it. */
function takeClaim(sessionId: string): boolean {
  const path = claimPath(sessionId);
  const token = randomUUID();
  claimTokens.set(sessionId, token);
  if (createExclusive(path, claimText(token))) return true;
  if (claimIsLive(path)) return false;
  // Not unlink-and-create: the loser of that race deletes the winner's fresh
  // claim. The right to take over is claimed first, and the claim looked at
  // again under it.
  return underTakeover(path, () => {
    if (claimIsLive(path)) return false;
    // Released in the meantime: whoever creates it first has it.
    if (!existsSync(path)) return createExclusive(path, claimText(token));
    writeFileSync(path, claimText(token));
    return true;
  });
}

function holdsClaim(sessionId: string): boolean {
  try {
    const claim = JSON.parse(readFileSync(claimPath(sessionId), 'utf8')) as { pid?: unknown; token?: unknown };
    return claim.pid === process.pid && claim.token === claimTokens.get(sessionId);
  } catch {
    return false;
  }
}

/**
 * Date this run's claim now, so that a run that is working does not look dead.
 * A run can outlast the hour a claim is good for: the model timeout is
 * configurable, it makes several calls, and a laptop can be suspended.
 *
 * @throws ClaimLost when the claim is no longer this run's: it must then store
 *   nothing and leave the entry to whoever holds it.
 */
function renewClaim(sessionId: string): void {
  const lost = () => new ClaimLost('the claim on this entry was taken over');
  if (!holdsClaim(sessionId)) throw lost();
  const path = claimPath(sessionId);
  // Under the takeover right, so that this cannot write over one that is being
  // taken over at this moment. Held by another, that may be what is happening:
  // the claim counts as lost, as it does when the look under it says so.
  const renewed = underTakeover(path, () => {
    if (!holdsClaim(sessionId)) return false;
    writeWhole(path, claimText(claimTokens.get(sessionId)));
    return true;
  });
  if (!renewed) throw lost();
}

/** Remove this process's claim — never one that has since been taken over. */
function releaseClaim(sessionId: string): void {
  if (holdsClaim(sessionId)) rmSync(claimPath(sessionId), { force: true });
}

/**
 * What killed runs leave: a claim on no entry, a takeover right never given
 * back, or the temporary file of a write that was never renamed into place.
 */
function pruneDeadClaims(): void {
  let names: string[];
  try {
    names = readdirSync(QUEUE_DIR);
  } catch {
    return;
  }

  for (const name of names) {
    const path = join(QUEUE_DIR, name);
    try {
      if (name.endsWith('.claim.takeover')) {
        // A stale one is cleared by whoever meets it. Under a live claim that is
        // left to the claim's run: held here, the right to clear it could turn
        // that run away at its renewal.
        const claim = path.slice(0, -'.takeover'.length);
        if ((ageOf(path) ?? 0) > TAKEOVER_STALE_MS && !claimIsLive(claim)) underTakeover(claim, () => true);
      } else if (name.endsWith('.claim.takeover.break')) {
        // Held for an instant too, with nothing above it to arbitrate who
        // removes it: so only when it is very old.
        if ((ageOf(path) ?? 0) > CLAIM_LIVE_MS) rmSync(path, { force: true });
      } else if (name.endsWith('.claim')) {
        const entry = queuePath(name.slice(0, -'.claim'.length));
        const dead = () => !existsSync(entry) && !claimIsLive(path);
        if (!dead()) continue;
        underTakeover(path, () => {
          if (!dead()) return false;
          rmSync(path, { force: true });
          return true;
        });
      } else if (name.endsWith('.tmp')) {
        if (Date.now() - statSync(path).mtimeMs > ABANDONED_TEMPORARY_MS) rmSync(path, { force: true });
      }
    } catch {
      // Vanished underneath us. Housekeeping, not our problem.
    }
  }
}

function queueBytes(sessionId: string): Buffer | null {
  try {
    return readFileSync(queuePath(sessionId));
  } catch {
    return null;
  }
}

/** The entry in these bytes, or null when they are not one (half written). */
function parseEntry(bytes: Buffer): QueueEntry | null {
  try {
    return JSON.parse(bytes.toString('utf8')) as QueueEntry;
  } catch {
    return null;
  }
}

/** Is the queue file still, byte for byte, the one a run started from? */
function entryUnchanged(sessionId: string, bytes: Buffer): boolean {
  return queueBytes(sessionId)?.equals(bytes) ?? false;
}

/** Write a queue file whole: a sweep that reads half an entry deletes it. */
function writeWhole(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

/** May a sweep take this entry now? */
function dueForSweep(entry: QueueEntry): boolean {
  // A failed entry waits out the retry delay, deferred or not.
  if (entry.lastAttemptAt) return !(Date.now() - Date.parse(entry.lastAttemptAt) < SWEEP_AGE_MS);
  // Deferred: the gateway started no extractor for it, so none is on the way.
  if (entry.deferred) return true;
  // Its own extractor may still be starting.
  return !(Date.now() - Date.parse(entry.enqueuedAt) < SWEEP_AGE_MS);
}

/**
 * Count an attempt in the entry as its run STARTS. A run that kills the process
 * (out of memory, a signal) never gets as far as handling its failure, and one
 * counted only there was retried without limit. Returns the entry as it now
 * stands in the queue.
 */
function countAttempt(sessionId: string, entry: QueueEntry, bytes: Buffer): { entry: QueueEntry; bytes: Buffer } {
  const counted = { ...entry, attempts: (entry.attempts ?? 0) + 1, lastAttemptAt: new Date().toISOString() };
  const text = JSON.stringify(counted);
  try {
    writeWhole(queuePath(sessionId), text);
  } catch (err) {
    // The entry stays as it was, and is run all the same.
    log.warn('could not count the attempt', { sessionId, error: err instanceof Error ? err.message : err });
    return { entry, bytes };
  }
  return { entry: counted, bytes: Buffer.from(text) };
}

/** Move an entry that used every attempt out of the queue, and say so. */
function setAside(sessionId: string, entry: QueueEntry, label: string, message: string): void {
  mkdirSync(FAILED_DIR, { recursive: true });
  chmodSync(FAILED_DIR, 0o700);
  writeWhole(join(FAILED_DIR, `${sessionId}.json`), JSON.stringify(entry));
  rmSync(queuePath(sessionId), { force: true });
  logLine(
    `${label} session=${entry.sessionId} status=abandoned attempts=${entry.attempts ?? 0} ` +
    `error=${message.slice(0, 300).replace(/\s+/g, ' ')} project=${entry.project}`,
  );
}

/** `--requeue`: every entry set aside goes back into the queue, its count cleared. */
function requeueFailed(): { moved: number; left: number; gone: string[] } {
  let names: string[];
  try {
    names = readdirSync(FAILED_DIR).filter((n) => n.endsWith('.json'));
  } catch {
    return { moved: 0, left: 0, gone: [] };
  }

  let moved = 0;
  // Sessions whose transcript is no longer there: queued again, a run would find
  // nothing to read and drop the entry as trivial.
  const gone: string[] = [];
  for (const name of names) {
    const from = join(FAILED_DIR, name);
    const to = join(QUEUE_DIR, name);
    const tmp = `${to}.${process.pid}.tmp`;
    try {
      const { attempts, lastAttemptAt, modelFailures, ...entry } = JSON.parse(readFileSync(from, 'utf8')) as QueueEntry;
      if (!existsSync(entry.transcriptPath)) {
        gone.push(name.slice(0, -'.json'.length));
        continue;
      }
      writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 });
      // A link, not a rename: where a newer capture of the session is already
      // queued it fails, instead of replacing that with the older entry.
      linkSync(tmp, to);
      rmSync(from, { force: true });
      moved++;
    } catch (err) {
      log.warn('entry left in queue/failed', { name, error: err instanceof Error ? err.message : err });
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  return { moved, left: names.length - moved - gone.length, gone };
}

/**
 * The claim of the same owner's same session under its other name: a session
 * queued under its bare id before files were named per owner and again under its
 * key since. Null when there is no other name — the configured owner's has one
 * only — or when the entry under the bare id is somebody else's.
 */
function otherNameClaim(stem: string): string | null {
  const entry = readQueueEntry(stem);
  if (!entry || entry.owner === undefined) return null;
  try {
    if (entry.owner === configuredOwner()) return null;
    const key = keyOf(entry);
    if (stem === key) return readQueueEntry(entry.sessionId)?.owner === entry.owner ? claimPath(entry.sessionId) : null;
    return stem === entry.sessionId ? claimPath(key) : null;
  } catch {
    // The configured owner cannot be read: the run itself fails on that, and says so.
    return null;
  }
}

/** 'skipped' is not a failure: somebody else has the entry, or it is gone. */
type RunOutcome = 'done' | 'failed' | 'skipped';

/**
 * Claim a queue entry and work it off. An entry that is rewritten while it runs
 * is run again at once, under the same claim.
 */
async function runOne(sessionId: string, label: 'run' | 'sweep'): Promise<RunOutcome> {
  if (!takeClaim(sessionId)) {
    const held = readQueueEntry(sessionId);
    logLine(`${label} session=${held?.sessionId ?? sessionId} status=skipped reason=claimed project=${held?.project ?? 'unknown'}`);
    return 'skipped';
  }

  // With our own claim taken, the other name of this session: of two runs that
  // each take their own and then look at the other's, at least one sees it.
  const other = otherNameClaim(sessionId);
  if (other && claimIsLive(other)) {
    releaseClaim(sessionId);
    const held = readQueueEntry(sessionId);
    logLine(`${label} session=${held?.sessionId ?? sessionId} status=skipped reason=claimed project=${held?.project ?? 'unknown'}`);
    return 'skipped';
  }

  try {
    let outcome: RunOutcome = 'skipped';
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      // Read under the claim: what the caller saw may have been finished, or
      // failed, by another run since.
      const found = queueBytes(sessionId);
      const read = found ? parseEntry(found) : null;
      if (!found || !read) break;
      if (round === 1) {
        if (label === 'sweep' && !dueForSweep(read)) break;
      } else {
        // Lost between rounds: the entry is somebody else's now.
        if (!holdsClaim(sessionId)) break;
        log.info('queue entry changed during its run, processing it again', { sessionId, round });
      }

      // Every attempt used by runs that never got to say they had failed.
      if ((read.attempts ?? 0) >= MAX_ATTEMPTS) {
        setAside(sessionId, read, label, 'every attempt was used by runs that did not finish');
        return 'failed';
      }
      const { entry, bytes } = countAttempt(sessionId, read, found);

      outcome = await runEntry(sessionId, entry, bytes, label, read.attempts);
      // A failure waits for the retry delay; a deleted entry is finished.
      if (outcome !== 'done' || !existsSync(queuePath(sessionId))) break;
    }
    return outcome;
  } finally {
    releaseClaim(sessionId);
  }
}

/**
 * Run one queue entry and report it. The entry is deleted only on success, and
 * only while it is still the one the run started from.
 *
 * @param attemptsBefore - The entry's count before this run was counted: what it
 *   goes back to when the run fails in a model call.
 */
async function runEntry(
  sessionId: string,
  entry: QueueEntry,
  bytes: Buffer,
  label: string,
  attemptsBefore: number | undefined,
): Promise<RunOutcome> {
  // An entry naming an owner that cannot be one will never succeed, and must
  // not be retried at every sweep for ever.
  if (entry.owner !== undefined && !isValidOwner(entry.owner)) {
    log.error('queue entry names an invalid owner, dropping it', { sessionId: entry.sessionId });
    logLine(`${label} session=${entry.sessionId} status=failed error=invalid-owner project=${entry.project}`);
    rmSync(queuePath(sessionId), { force: true });
    return 'failed';
  }

  try {
    // Everything this run reads and writes is the session owner's: the facts it
    // stores, the neighbours arbitration is shown, the goals it may move, the
    // memories it attributes. One scope around the whole run, not a parameter
    // threaded through it.
    const holdClaim = () => renewClaim(sessionId);
    const result = await runAsOwner(entry.owner ?? configuredOwner(), () => processSession(entry, {
      runExtraction: async (prompt) => {
        holdClaim();
        return runExtractionViaClaude(prompt);
      },
      runArbitration: async (prompt) => {
        holdClaim();
        return runArbitrationViaClaude(prompt);
      },
      holdClaim,
      legacyName: sessionId !== keyOf(entry),
    }));

    logLine(
      `${label} session=${entry.sessionId} status=${result.status} extracted=${result.extracted} ` +
      `add=${result.counts.add} update=${result.counts.update} delete=${result.counts.delete} ` +
      `noop=${result.counts.noop} goals=${result.goalsUpdated} goals_new=${result.goalsNew} patterns=${result.patternOutcomes} external=${result.external} ` +
      `arb_outside=${result.arbOutside} arb_stored=${result.arbStored} ` +
      `saved=${result.saved} demoted=${result.demoted} state=${result.state} converted=${result.converted} ` +
      `episode=${result.episodeId ?? 'none'} project=${entry.project}${entry.owner ? ` owner=${entry.owner}` : ''}`,
    );

    // Rewritten since (SessionEnd after a PreCompact run): that one is not done.
    if (entryUnchanged(sessionId, bytes)) rmSync(queuePath(sessionId), { force: true });
    return 'done';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Whatever was thrown: with the claim gone, the entry is not this run's to touch.
    if (err instanceof ClaimLost || !holdsClaim(sessionId)) {
      log.warn('the claim was taken over; this run stops', { sessionId, error: message });
      logLine(`${label} session=${entry.sessionId} status=skipped reason=claim-lost project=${entry.project}`);
      return 'skipped';
    }
    log.error('session processing failed', { sessionId, error: message });
    if (err instanceof ModelCallError) {
      modelFailed(sessionId, entry, bytes, label, attemptsBefore, message);
      return 'failed';
    }
    logLine(`${label} session=${entry.sessionId} status=failed error=${message.slice(0, 300)} project=${entry.project}`);
    // The entry stays for --sweep to retry, its attempt already counted, unless
    // that was the last one. A rewritten one is left as it is: the failure
    // belonged to the entry it replaced.
    if ((entry.attempts ?? 0) >= MAX_ATTEMPTS && entryUnchanged(sessionId, bytes)) {
      try {
        setAside(sessionId, entry, label, message);
      } catch (writeErr) {
        // The entry stays as it was. The rest of the sweep must still run.
        log.warn('could not set the entry aside', { sessionId, error: writeErr instanceof Error ? writeErr.message : writeErr });
      }
    }
    return 'failed';
  }
}

/**
 * A run that failed in a model call. The attempt counted at its start is given
 * back and a count of its own goes up; the retry delay applies as after any
 * failure. A rewritten entry is left as it is.
 */
function modelFailed(
  sessionId: string,
  entry: QueueEntry,
  bytes: Buffer,
  label: string,
  attemptsBefore: number | undefined,
  message: string,
): void {
  const cause = message.replace(/\s+/g, ' ').slice(0, 200);
  logLine(`${label} session=${entry.sessionId} status=failed error=model-unavailable ${cause} project=${entry.project}`);
  if (!entryUnchanged(sessionId, bytes)) return;

  const next: QueueEntry = { ...entry, attempts: attemptsBefore, modelFailures: (entry.modelFailures ?? 0) + 1 };
  try {
    if (next.modelFailures! >= MAX_MODEL_FAILURES) {
      setAside(sessionId, next, label, `model unavailable in ${next.modelFailures} runs: ${cause}`);
    } else {
      writeWhole(queuePath(sessionId), JSON.stringify(next));
    }
  } catch (err) {
    log.warn('could not record the model failure', { sessionId, error: err instanceof Error ? err.message : err });
  }
}

/** Process the queue entries that are due. Crash recovery, retries, deferred uploads. */
async function sweep(skipSessionId?: string): Promise<void> {
  let names: string[];
  try {
    names = readdirSync(QUEUE_DIR).filter((n) => n.endsWith('.json'));
  } catch {
    return;
  }

  for (const name of names) {
    const sessionId = name.replace(/\.json$/, '');
    if (sessionId === skipSessionId) continue;

    const entry = readQueueEntry(sessionId);
    if (!entry) {
      // Finished by another extractor since the listing: nothing to remove. A
      // young one is left, unlogged: it may be still being written.
      try {
        if (Date.now() - statSync(join(QUEUE_DIR, name)).mtimeMs < UNPARSEABLE_GRACE_MS) continue;
      } catch {
        continue;
      }
      log.warn('removing unparseable queue entry', { name });
      rmSync(join(QUEUE_DIR, name), { force: true });
      continue;
    }

    // The attempt a run counts as it starts must not hide that run from a sweep
    // beside it. An entry somebody holds is judged as it was before it was
    // counted, and runOne then says who has it.
    const held = claimIsLive(claimPath(sessionId));
    if (!dueForSweep(held ? { ...entry, lastAttemptAt: undefined } : entry)) continue;

    const age = Date.now() - new Date(entry.enqueuedAt).getTime();
    log.info('sweeping stale queue entry', { sessionId: entry.sessionId, ageMinutes: Math.round(age / 60000) });
    await runOne(sessionId, 'sweep');
  }

  pruneFiles();

  // Store maintenance, unconditionally, once per invocation.
  //
  // Until v0.3.6 injection ran promote+prune on every session half, so it
  // happened constantly. Taking it off that path was right — it belongs in the
  // background, not in front of the user — but it left a gap: consolidateSession
  // only reaches it when a session was non-trivial AND produced something to
  // store, so a run of trivial sessions, or a stretch of failing extractions,
  // meant no promotion and no pruning at all. Here it is owned by the background
  // path outright rather than being a side effect of having had facts to write.
  try {
    // Once per owner. On a single-user install that is the configured owner and
    // nothing changes. Where several people share the store, promotion and
    // pruning are each person's own and run inside that person's scope — the
    // only way they can run at all in strict mode.
    // The team space is nobody's to promote or prune: a record there stays until
    // its publisher or an admin withdraws it.
    const owners = (process.env.JARILO_REQUIRE_OWNER_CONTEXT === '1' ? await db.listOwners() : [configuredOwner()])
      .filter((owner) => owner !== TEAM_OWNER);
    let promoted = 0;
    let pruned = 0;
    for (const owner of owners) {
      await runAsOwner(owner, async () => {
        promoted += await promoteMemories('*');
        pruned += await pruneMemories();
      });
    }
    // Single-user installs: records written before owners existed get the owner
    // now. Does nothing when several owners share the store, and costs one count
    // query once everything is stamped.
    const adopted = await db.adoptUnowned();
    if (promoted || pruned || adopted) log.info('maintenance on sweep', { promoted, pruned, adopted, owners: owners.length });
  } catch (err) {
    // Housekeeping must never be the reason a sweep fails.
    log.warn('maintenance on sweep failed', { error: err instanceof Error ? err.message : err });
  }

  // A backup when the newest one is older than a day. Data only changes when
  // this pipeline or a tool writes, and a sweep runs at every session end, so
  // this needs no cron and no daemon. maybeBackup() never throws.
  const backup = await maybeBackup();
  if (backup === 'done' || backup === 'failed') logLine(`backup status=${backup}`);
}

/** Housekeeping that needs no store: it runs even when the store is down. */
function pruneFiles(): void {
  pruneDeadClaims();
  pruneOldState();
  pruneOldIngests();
  pruneOldInjectMarkers();
}

/**
 * Delete state files for sessions that ended long ago.
 *
 * One file accumulates per session forever, and its only job is to let a
 * SessionEnd run resume past what a PreCompact run already processed. A session
 * a month dead will never be re-processed — its transcript is what it is — so the
 * file is pure residue after that.
 *
 * One whose session still has an entry in queue/ or queue/failed/ is kept however
 * old: without it, running that entry would extract the session from its start.
 *
 * Entirely best-effort: this is housekeeping, and nothing about it is worth
 * failing an extraction run over.
 */
function pruneOldState(): void {
  let names: string[];
  try {
    names = readdirSync(STATE_DIR).filter((n) => n.endsWith('.json'));
  } catch {
    return;
  }

  const cutoff = Date.now() - STATE_RETENTION_MS;
  // State files and queue entries are both named <session>.json.
  const waiting = new Set([QUEUE_DIR, FAILED_DIR].flatMap((dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  }));
  let removed = 0;

  for (const name of names) {
    const path = join(STATE_DIR, name);
    try {
      if (statSync(path).mtimeMs < cutoff && !waiting.has(name)) {
        rmSync(path, { force: true });
        removed++;
      }
    } catch {
      // Vanished underneath us, or unreadable. Either way, not our problem.
    }
  }

  if (removed) log.info('pruned old state files', { removed, retentionDays: STATE_RETENTION_MS / 86_400_000 });
}

/** The transcripts that entries waiting in queue/, or set aside, still name. */
function transcriptsNamed(): Set<string> {
  const named = new Set<string>();
  for (const dir of [QUEUE_DIR, FAILED_DIR]) {
    let names: string[];
    try {
      names = readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const { transcriptPath } = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<QueueEntry>;
        if (typeof transcriptPath === 'string') named.add(resolve(transcriptPath));
      } catch {
        // Unreadable, or gone since the listing: it names nothing.
      }
    }
  }
  return named;
}

/**
 * Delete transcripts uploaded through the gateway's /ingest endpoint once they
 * are older than the state retention window.
 *
 * Host sessions reference Claude Code's own transcript where it already lives,
 * so nothing accumulates. An ingested session is a COPY the gateway wrote, and
 * a successful run deletes only the queue entry — without this the directory
 * grows by one file per sandbox session forever, up to 25 MB each.
 *
 * One that an entry in queue/ or queue/failed/ still names is kept however old:
 * it is the only copy of a session that has not been captured yet.
 *
 * Same window and same forgiving failure handling as pruneOldState(): anything
 * still in flight is far younger than the cutoff, and housekeeping must never
 * be the reason a sweep fails.
 */
function pruneOldIngests(): void {
  let names: string[];
  try {
    names = readdirSync(INGEST_DIR).filter((n) => n.endsWith('.jsonl'));
  } catch {
    return;
  }

  const cutoff = Date.now() - STATE_RETENTION_MS;
  const named = transcriptsNamed();
  let removed = 0;

  for (const name of names) {
    const path = join(INGEST_DIR, name);
    try {
      if (statSync(path).mtimeMs < cutoff && !named.has(resolve(path))) {
        rmSync(path, { force: true });
        removed++;
      }
    } catch {
      // Vanished underneath us, or unreadable. Either way, not our problem.
    }
  }

  if (removed) log.info('pruned old ingested transcripts', { removed, retentionDays: STATE_RETENTION_MS / 86_400_000 });
}

/**
 * Delete injection markers left behind in the temp directory.
 *
 * `inject-context.mjs` claims one `jarilo-injected-<session>` file per session
 * and the capture hooks unlink it at PreCompact and SessionEnd — but a session
 * that was killed never fires SessionEnd, so its marker stays. The hook's own
 * TTL already stops a stale marker from blocking a resume; this is purely about
 * the files themselves not accumulating one per dead session forever.
 *
 * Same window and the same forgiving per-file handling as the other two
 * pruners. The directory is read from `os.tmpdir()` rather than JARILO_HOME
 * because that is where the hook puts them, and both run with the same TMPDIR; since
 * the hook moved them into `<tmpdir>/jarilo-<uid>/` the old top-level place is swept only for this uid's own files.
 */
function pruneOldInjectMarkers(): void {
  // This user's session directory, when it is a private one (it is never created
  // here), and the old place, the temporary directory's top level, where only files
  // of THIS uid are removed, also when run as root: it is shared.
  const places: Array<{ dir: string; uid: number | null }> = [];
  const place = sessionDirectory(tmpdir(), false);
  const uid = currentUid();
  if (place.ok) places.push({ dir: place.dir, uid: null });
  if (place.dir !== tmpdir()) places.push({ dir: tmpdir(), uid });

  const cutoff = Date.now() - STATE_RETENTION_MS;
  let removed = 0;

  for (const { dir, uid: only } of places) {
    let names: string[];
    try {
      names = readdirSync(dir).filter((n) => n.startsWith(SESSION_FILE_PREFIX));
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      try {
        const stat = lstatSync(path);
        if (only !== null && stat.uid !== only) continue;
        if (stat.mtimeMs < cutoff) {
          rmSync(path, { force: true });
          removed++;
        }
      } catch {
        // Vanished underneath us, or unreadable. Either way, not our problem.
      }
    }
  }

  if (removed) log.info('pruned old inject markers', { removed, retentionDays: STATE_RETENTION_MS / 86_400_000 });
}

// ─── Is there a store to write to? ──────────────────────────────────

/** How long the store and the embedding endpoint each have to answer. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Do the vector store, Redis and the embedding endpoint answer at all? One cheap
 * request each. Containers that were never started would otherwise fail every
 * waiting entry at every session end, and after a few of those the whole queue
 * would have been set aside.
 *
 * Redis is asked through a client of its own, which does not retry: the shared
 * one would be left reconnecting, and could not then be closed cleanly.
 */
async function storeAvailable(): Promise<'ok' | 'down' | 'refused'> {
  // A store that ANSWERS and refuses the credentials is not down: nothing is run
  // and no attempt is spent, but the log says which it is.
  let refused = false;
  const answers = async (url: string, authed = false): Promise<boolean> => {
    try {
      const res = await (authed ? qdrantFetch : fetch)(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (res.status === 401 || res.status === 403) refused = true;
      return res.ok;
    } catch {
      return false;
    }
  };
  const redisAnswers = async (): Promise<boolean> => {
    const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
    const answer = await probeRedis(redisAuthOptions(url), url, PROBE_TIMEOUT_MS);
    if (answer === 'refused') refused = true;
    return answer === 'ok';
  };

  const up = await Promise.all([
    answers(`${QDRANT_URL}/collections`, true),
    redisAnswers(),
    answers(`${process.env.OLLAMA_URL ?? 'http://localhost:11435'}/api/version`),
  ]);
  if (up.every(Boolean)) return 'ok';
  return refused ? 'refused' : 'down';
}

const USAGE = 'usage: extract.js --session <id> | --sweep | --requeue';

/**
 * The command line, or null when it holds an argument this does not know.
 *
 * Read one argument at a time: what follows `--session` is its value whatever it
 * looks like, and a flag counts only as an argument of its own. The id can come
 * from outside this machine (an upload), and looking for the flags anywhere in
 * the list let it name one.
 */
function parseArgs(args: string[]): { sessionId?: string; sweep: boolean; requeue: boolean } | null {
  const parsed: { sessionId?: string; sweep: boolean; requeue: boolean } = { sweep: false, requeue: false };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--session' && i + 1 < args.length) parsed.sessionId = args[++i];
    else if (args[i] === '--sweep') parsed.sweep = true;
    else if (args[i] === '--requeue') parsed.requeue = true;
    else return null;
  }
  return parsed;
}

async function main(): Promise<number> {
  // Before any work: a command line that is not understood does nothing.
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed) {
    console.error(USAGE);
    return 2;
  }

  ensureDirs();

  // Strict wherever users are on record, not only under a gateway: the host's
  // own hook starts this too, and the sweep below runs whatever is queued.
  if (strictWhenShared()) log.info('users are on record: strict owner mode is on for this run');

  const { sessionId, requeue } = parsed;
  const sweepOnly = parsed.sweep || requeue;

  if (requeue) {
    const { moved, left, gone } = requeueFailed();
    console.log(`requeued ${moved} ${moved === 1 ? 'entry' : 'entries'} from queue/failed` +
      (left ? `; ${left} left there (already queued again, or unreadable)` : '') +
      (gone.length ? `; ${gone.length} left there because the transcript no longer exists: ${gone.join(', ')}` : ''));
  }

  // Asked once, before anything is run: with no store there is nothing to do,
  // and nothing to count against any entry.
  const available = await storeAvailable();
  if (available !== 'ok') {
    const reason = available === 'refused' ? 'store-credentials' : 'store-unavailable';
    pruneFiles();
    const waiting = sessionId && !sweepOnly ? readQueueEntry(sessionId) : null;
    logLine(sessionId && !sweepOnly
      ? `run session=${waiting?.sessionId ?? sessionId} status=skipped reason=${reason} project=${waiting?.project ?? 'unknown'}`
      : `sweep status=skipped reason=${reason}`);
    log.warn(available === 'refused'
      ? 'a store refused the credentials this machine holds (run `npm run stores:secure`); nothing was processed'
      : 'the store or the embedding endpoint did not answer; nothing was processed');
    return 1;
  }

  // Always sweep first: a previous run may have died before finishing, and the
  // only thing that retries it is the next invocation.
  await sweep(sessionId);

  if (sweepOnly) return 0;

  if (!sessionId) {
    console.error(USAGE);
    return 2;
  }

  const entry = readQueueEntry(sessionId);
  if (!entry) {
    log.warn('no queue entry for session', { sessionId });
    return 0;
  }

  if (!existsSync(entry.transcriptPath)) {
    log.error('transcript missing, dropping queue entry', { sessionId: entry.sessionId, path: entry.transcriptPath });
    logLine(`run session=${entry.sessionId} status=failed error=transcript-missing project=${entry.project}`);
    rmSync(queuePath(sessionId), { force: true });
    return 1;
  }

  return (await runOne(sessionId, 'run')) === 'failed' ? 1 : 0;
}

// Only run when invoked as a script — importing this module (tests) must not
// start processing.
const invokedDirectly = isMain(import.meta.url);
if (invokedDirectly) {
  main()
    .then(async (code) => {
      await closeRedis();
      process.exit(code);
    })
    .catch(async (err) => {
      log.error('pipeline fatal', err instanceof Error ? err.message : err);
      logLine(`fatal error=${err instanceof Error ? err.message : String(err)}`);
      await closeRedis();
      process.exit(1);
    });
}
