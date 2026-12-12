#!/usr/bin/env bash
# ─── Install the Jarilo container integration ───────────────────────
#
#   install-sandbox-capture.sh <container> [project] [operator-name]
#
# One command per container, run on the host. The project defaults to the
# container name, minus a leading `claude-omc-` if it has one; pass it
# explicitly to use a different name. The operator name is optional — see
# the OPERATOR block below.
#
# What it does:
#   1. creates /home/node/.claude/hooks in the container
#   2. copies sandbox-capture.mjs in as jarilo-capture.mjs  (write path)
#      and  inject-context.mjs  in as jarilo-inject.mjs     (read path),
#      and writes this checkout's version beside them as .jarilo-version, which
#      the hooks send to the gateway so `npm run doctor` can tell who is behind
#   3. merges SessionEnd + PreCompact + UserPromptSubmit + SessionStart entries
#      into the container's ~/.claude/settings.json
#   4. writes the canonical Jarilo directive block into the container's
#      ~/.claude/CLAUDE.md, between markers
#
# Steps 3 and 4 are the delicate parts, for the same reason: both files belong
# to the container's user, may not exist, may already carry their own content,
# and the installer may be re-run. So each one reads, merges and writes rather
# than templating a file; each detects its own previous work (the hook entries by
# a substring of their command, the CLAUDE.md block by its markers) so a re-run
# changes nothing; and each can CORRECT its previous work, because installing
# with the wrong project and re-running with the right one has to actually fix
# the project name. Anything it does not recognise, it leaves alone or refuses to
# touch.
#
# The bearer token is NOT installed here. It comes from the container's
# `claude mcp add` registration, which both hooks read at runtime — one copy of
# the token in the container, not three. Register the MCP server first:
#
#   docker exec -u node <container> \
#     claude mcp add --transport http --scope user jarilo http://172.17.0.1:8801/mcp \
#     --header "Authorization: Bearer $JARILO_GATEWAY_TOKEN" \
#     --header "X-Jarilo-Project: <project>"

set -euo pipefail

CONTAINER="${1:-}"
if [ -z "$CONTAINER" ]; then
  echo "usage: install-sandbox-capture.sh <container> [project] [operator-name]" >&2
  exit 1
fi

PROJECT="${2:-${CONTAINER#claude-omc-}}"

# Same character class sanitizeProject() enforces on the gateway. Checking it
# here as well turns "the header is silently dropped and every memory lands
# untagged" into an error at install time, and keeps a name with a space or a
# shell metacharacter out of the `JARILO_PROJECT=<p> node …` hook commands.
case "$PROJECT" in
  '' | *[!A-Za-z0-9._-]* )
    echo "invalid project name '$PROJECT' — allowed: A-Z a-z 0-9 . _ -" >&2
    exit 1
    ;;
esac
if [ "${#PROJECT}" -gt 64 ]; then
  echo "project name too long (max 64 characters): $PROJECT" >&2
  exit 1
fi

# Who the unavailability marker and the directive tell the model to warn.
# Optional: the third argument, else JARILO_OPERATOR_NAME from the host
# environment, else empty — which the hook and the directive both render as
# "the user". Same character class as the project name, for the same reason: it
# is baked into a shell-interpreted hook command.
OPERATOR="${3:-${JARILO_OPERATOR_NAME:-}}"
case "$OPERATOR" in
  *[!A-Za-z0-9._-]* )
    echo "invalid operator name '$OPERATOR' — allowed: A-Z a-z 0-9 . _ -" >&2
    exit 1
    ;;
esac
if [ "${#OPERATOR}" -gt 40 ]; then
  echo "operator name too long (max 40 characters): $OPERATOR" >&2
  exit 1
fi

HOOK_DIR="$(cd "$(dirname "$0")" && pwd)"
CAPTURE_SRC="$HOOK_DIR/sandbox-capture.mjs"
INJECT_SRC="$HOOK_DIR/inject-context.mjs"
DIRECTIVE_SRC="$HOOK_DIR/jarilo-directive.md"
MERGE_SRC="$HOOK_DIR/install-merge.cjs"

for f in "$CAPTURE_SRC" "$INJECT_SRC" "$DIRECTIVE_SRC" "$MERGE_SRC"; do
  if [ ! -f "$f" ]; then
    echo "source not found at $f" >&2
    exit 1
  fi
done

CAPTURE_DEST=/home/node/.claude/hooks/jarilo-capture.mjs
INJECT_DEST=/home/node/.claude/hooks/jarilo-inject.mjs
VERSION_DEST=/home/node/.claude/hooks/.jarilo-version

# Read before anything is copied: a checkout whose version cannot be read
# installs nothing.
VERSION="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "$HOOK_DIR/../../package.json")"

# JARILO_PROJECT is baked into both commands so a container reports the same
# project its MCP registration sends in X-Jarilo-Project. In the inject hook it
# is only the second-choice source — the registered header wins — but a
# hand-edited registration without the header then still gets it right.
#
# Both commands carry the same `[ -f … ] || exit 0` guard the host entries use.
# SPEC-v0.3.4 phase 4 gives the container commands without one, and scopes that
# ground rule to the host's files — this is a deliberate, flagged deviation,
# because a container that loses /home/node/.claude (image rebuild, wiped
# volume) would otherwise run `node` against a missing file on EVERY prompt:
# non-zero exit, a MODULE_NOT_FOUND dump on stderr, and a read path that is
# neither failing open nor identical to the host's, which is the one thing the
# symmetry contract is for. `exec env` rather than a bare assignment so the
# prefix survives exec in every shell.
CAPTURE_COMMAND="[ -f $CAPTURE_DEST ] || exit 0; exec env JARILO_PROJECT=$PROJECT node $CAPTURE_DEST"
OPERATOR_ENV=""
if [ -n "$OPERATOR" ]; then OPERATOR_ENV=" JARILO_OPERATOR_NAME=$OPERATOR"; fi
INJECT_COMMAND="[ -f $INJECT_DEST ] || exit 0; exec env JARILO_PROJECT=$PROJECT$OPERATOR_ENV node $INJECT_DEST --mode gateway"
# No project or operator here: releasing reads neither.
RELEASE_COMMAND="[ -f $INJECT_DEST ] || exit 0; exec node $INJECT_DEST --release"

echo "installing the Jarilo integration into $CONTAINER (project: $PROJECT)"

docker exec -u node "$CONTAINER" mkdir -p /home/node/.claude/hooks
docker cp "$CAPTURE_SRC" "$CONTAINER:$CAPTURE_DEST"
docker cp "$INJECT_SRC" "$CONTAINER:$INJECT_DEST"
# Best-effort: `docker cp` writes with the host uid, which is usually already
# `node` in these images. Not fatal if root exec is unavailable — the hooks only
# need to be readable.
docker exec -u root "$CONTAINER" chown node:node "$CAPTURE_DEST" "$INJECT_DEST" 2>/dev/null || true
# After both copies, so that it never vouches for hooks that did not arrive.
printf '%s\n' "$VERSION" | docker exec -i -u node "$CONTAINER" tee "$VERSION_DEST" >/dev/null

# The merges run inside the container, in node, against the container's own
# files. The script is install-merge.cjs, fed to node on stdin so nothing is left
# behind in the container; install-host.sh runs the same file directly, which is
# what keeps the host's merge and a container's from drifting. The commands and
# the directive text are passed through the environment rather than interpolated,
# which also keeps a project name with a shell metacharacter from becoming one.
# --input-type=commonjs because a script on stdin inherits the module type of
# whatever package.json the container's cwd sits under, and `require` must work.
docker exec -i -u node \
  -e "JARILO_CLAUDE_DIR=/home/node/.claude" \
  -e "JARILO_CAPTURE_COMMAND=$CAPTURE_COMMAND" \
  -e "JARILO_INJECT_COMMAND=$INJECT_COMMAND" \
  -e "JARILO_RELEASE_COMMAND=$RELEASE_COMMAND" \
  -e "JARILO_DIRECTIVE=$(sed "s/{{operator}}/${OPERATOR:-the user}/g" "$DIRECTIVE_SRC")" \
  "$CONTAINER" node --input-type=commonjs - < "$MERGE_SRC"

echo "done. Verify with:"
echo "  docker exec -u node $CONTAINER cat /home/node/.claude/settings.json"
echo "  docker exec -u node $CONTAINER cat /home/node/.claude/CLAUDE.md"
