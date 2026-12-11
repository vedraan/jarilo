#!/usr/bin/env bash
# ─── Jarilo session capture hook ────────────────────────────────────
# Registered for SessionEnd and PreCompact in ~/.claude/settings.json.
#
# Job: record where the transcript is, kick off the extractor detached, get out
# of the way. All the real work happens in dist/pipeline/extract.js, which runs
# after this script has already exited.
#
# Hard rules:
#   - exit 0 on every path. A hook that fails breaks session teardown, and
#     losing one session's memories is much cheaper than that.
#   - no stdout. SessionEnd output would be injected as context.
#   - under 100 ms. It writes one small file and spawns one detached process.
#
# Missing jq or node is treated as "not installed yet", not as an error: the
# queue entry is still written when possible, so --sweep picks the session up
# once the tooling is there.

set -u

# The pipeline's own headless `claude -p` calls run hooks like any other session.
# Capturing them would queue a session whose entire content is an extraction
# prompt, and spawn an extractor to extract memories from the act of extracting
# memories. runHeadless() in src/pipeline/extract.ts sets this on every child it
# spawns; one env check is deterministic where "does this look like an extractor
# session?" would be a heuristic.
#
# stdin is drained before exiting. Exiting without reading closes the pipe under
# a parent that may still be writing, and the parent then gets EPIPE — which is
# a poor way to repay a hook whose entire job here is to stay out of the way.
if [ "${JARILO_PIPELINE:-}" = "1" ]; then
  cat >/dev/null 2>&1
  exit 0
fi

JARILO_DIR="${JARILO_HOME:-$HOME/.jarilo}"
QUEUE_DIR="$JARILO_DIR/queue"
PIPELINE_LOG="$JARILO_DIR/pipeline.log"
# The checkout this script sits in (<repo>/src/hooks/), so it can live anywhere.
REPO_ROOT="$(cd "$(dirname "$0")/../.." >/dev/null 2>&1 && pwd)"
EXTRACTOR="${JARILO_EXTRACTOR:-$REPO_ROOT/dist/pipeline/extract.js}"

log_hook() {
  printf '%s hook %s\n' "$(date -Iseconds 2>/dev/null || echo unknown)" "$1" >>"$PIPELINE_LOG" 2>/dev/null || true
}

# Release this session's injection marker, so memory can come back.
#
# inject-context.mjs claims `$TMPDIR/jarilo-injected-<session_id>` once per
# session and does not release it itself — releasing on failure would retry on
# every prompt. But the two events that destroy the injected context arrive
# here: PreCompact, after which the rest of the session has no memory, and
# SessionEnd, after which a `--resume` reuses the same session id. Unlinking at
# both means the post-compaction half and any later resume each get a fresh
# claim on their next prompt.
#
# This builds a path out of hook input and then removes it, so the session id is
# checked against the same character class the inject hook and the gateway use
# BEFORE it becomes a path component. Best-effort throughout: a marker that
# cannot be removed costs this session its re-injection, and nothing more.
release_marker() {
  case "$1" in
    *[!A-Za-z0-9-]* ) return 0 ;;
  esac
  [ "${#1}" -ge 8 ] && [ "${#1}" -le 64 ] || return 0
  # The full fallback chain node's os.tmpdir() uses, not just TMPDIR. With TMPDIR
  # unset and TMP (or TEMP) set, `${TMPDIR:-/tmp}` and the inject hook would
  # compute different paths, the unlink would quietly match nothing, and v0.3.4's
  # never-released behaviour would be back with nothing to show it. A silent
  # no-op is the worst possible failure for this particular fix.
  _dir="${TMPDIR:-${TMP:-${TEMP:-/tmp}}}"
  rm -f "$_dir/jarilo-injected-$1" 2>/dev/null || true
  # And the full context the injection wrote beside it. On the host, sweep would
  # eventually prune this; in a container nothing ever does, because the
  # extractor that runs sweep lives on the host and reads ITS tmpdir. So a
  # sandbox accumulated a 25 KB plaintext memory dump per session half, forever.
  # Removing it here bounds the file's life to the session half that wrote it.
  rm -f "$_dir/jarilo-injected-$1.context" 2>/dev/null || true
  # The pattern tripwire files (v0.4): the snapshot of active patterns — cues
  # are personal data — and the names already signalled this half. Removing
  # .fired is what makes "once per pattern" mean once per session HALF.
  rm -f "$_dir/jarilo-injected-$1.patterns" "$_dir/jarilo-injected-$1.fired" 2>/dev/null || true
}

# Read the hook payload from stdin. Empty input means nothing to do.
INPUT=$(cat 2>/dev/null) || exit 0
[ -n "$INPUT" ] || exit 0

# jq is needed to get the session id out of the payload, so it gates the marker
# release as well as the queue entry. Without it this hook can do nothing at all,
# and the inject hook's idle TTL is the only cover.
if ! command -v jq >/dev/null 2>&1; then
  log_hook "skipped: jq not installed"
  exit 0
fi

# One jq invocation for all three fields, not three: process spawns dominate
# this script's runtime, and the whole thing has a sub-100ms budget.
IFS=$'\t' read -r SESSION_ID TRANSCRIPT CWD <<EOF
$(printf '%s' "$INPUT" | jq -r '[(.session_id // ""), (.transcript_path // ""), (.cwd // "")] | @tsv' 2>/dev/null)
EOF

# Without a session id there is nothing to key the queue entry on.
[ -n "$SESSION_ID" ] || { log_hook "skipped: no session_id"; exit 0; }

# Before the transcript check, not after: a session with no transcript still had
# its memory injected, and still needs that released.
release_marker "$SESSION_ID"

[ -n "$TRANSCRIPT" ] || { log_hook "skipped: no transcript_path session=$SESSION_ID"; exit 0; }

# A path to a file that was never written is a session with nothing to extract:
# one opened and closed without a prompt, or run without session persistence.
# Every "transcript-missing" failure on record was this, logged at the moment
# the hook fired and never by a later sweep. Not queued, and said so — so that a
# failure of that name now means a transcript that existed and then did not.
[ -f "$TRANSCRIPT" ] || { log_hook "skipped: no transcript file session=$SESSION_ID"; exit 0; }

[ -n "$CWD" ] || CWD="$PWD"

# Project name from the CWD, resolving session worktrees to their parent repo.
# A plain basename would tag a session in ~/jarilo/.claude/worktrees/spec-v0.3 as
# project "spec-v0.3", splitting one project's memory per branch. Must agree with
# projectNameFromPath() in src/mcp/server-core.ts.
#
# Pure shell parameter expansion — no git spawn, no subshell beyond basename.
case "$CWD" in
  */.claude/worktrees/*)
    # Strip from "/.claude/" onwards, leaving the repo root that owns the worktree.
    PROJECT=$(basename "${CWD%%/.claude/worktrees/*}")
    ;;
  *)
    PROJECT=$(basename "$CWD")
    ;;
esac

# Overwrite any existing entry: PreCompact may have written one mid-session, and
# the extractor resumes from its own state file rather than from the queue entry,
# so the newest transcript path is the one that matters.
# Deliberately here and not at the top: the marker release above must not be
# gated on $JARILO_HOME being writable, which is a write-path concern.
mkdir -p "$QUEUE_DIR" 2>/dev/null || { log_hook "skipped: no queue dir session=$SESSION_ID"; exit 0; }

QUEUE_FILE="$QUEUE_DIR/$SESSION_ID.json"
jq -n \
  --arg sessionId "$SESSION_ID" \
  --arg transcriptPath "$TRANSCRIPT" \
  --arg cwd "$CWD" \
  --arg project "$PROJECT" \
  --arg enqueuedAt "$(date -Iseconds)" \
  '{sessionId: $sessionId, transcriptPath: $transcriptPath, cwd: $cwd, project: $project, enqueuedAt: $enqueuedAt}' \
  >"$QUEUE_FILE" 2>/dev/null || { log_hook "skipped: could not write queue entry session=$SESSION_ID"; exit 0; }

if ! command -v node >/dev/null 2>&1; then
  log_hook "queued only: node not installed session=$SESSION_ID"
  exit 0
fi

if [ ! -f "$EXTRACTOR" ]; then
  log_hook "queued only: extractor not built at $EXTRACTOR session=$SESSION_ID"
  exit 0
fi

# Start the extractor from a directory that will still exist. It inherits this
# hook's working directory, which is the session's — and a session that ran in
# a git worktree or a temp directory often has that directory deleted moments
# after it ends. A process whose working directory is gone cannot even ask
# where it is, and neither can anything it starts. The queue directory was
# created under this one above, so it is there.
cd "$JARILO_DIR" 2>/dev/null || cd / 2>/dev/null || true

# setsid detaches from this process group so the extractor survives session
# teardown; without it, the shutting-down session takes the child with it.
# Fall back to a plain background nohup where setsid is unavailable.
if command -v setsid >/dev/null 2>&1; then
  setsid nohup node "$EXTRACTOR" --session "$SESSION_ID" >>"$PIPELINE_LOG" 2>&1 &
else
  nohup node "$EXTRACTOR" --session "$SESSION_ID" >>"$PIPELINE_LOG" 2>&1 &
fi
disown 2>/dev/null || true

exit 0
