#!/usr/bin/env bash
# ─── Install the Jarilo container integration ───────────────────────
#
#   install-sandbox-capture.sh <container> [project] [operator-name] [user]
#
# One command per container, run on the host. The project defaults to the
# container name, minus a leading `claude-omc-` if it has one; pass it
# explicitly to use a different name. The operator name is optional — see
# the OPERATOR block below. The user is the OS user in the container whose
# hooks, settings and directive these are: the fourth argument, else
# JARILO_CONTAINER_USER, else `node`. Its home directory is asked from the
# container, not assumed, and must be a directory that user owns; where that
# user's environment sets CLAUDE_CONFIG_DIR, the files go there. Run once per user
# for a container with several; each run writes only under that user's own
# directory, every step as that user — none as root.
#
# What it does:
#   1. creates ~/.claude/hooks in the container, as that user
#   2. copies sandbox-capture.mjs in as jarilo-capture.mjs  (write path)
#      and  inject-context.mjs  in as jarilo-inject.mjs     (read path),
#      and writes this checkout's version beside them as .jarilo-version, which
#      the hooks send to the gateway so `npm run doctor` can tell who is behind
#   3. merges SessionEnd + PreCompact + UserPromptSubmit + SessionStart entries
#      into that user's ~/.claude/settings.json
#   4. writes the canonical Jarilo directive block into that user's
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
#   docker exec -u <user> <container> \
#     claude mcp add --transport http --scope user jarilo http://172.17.0.1:8801/mcp \
#     --header "Authorization: Bearer $JARILO_GATEWAY_TOKEN" \
#     --header "X-Jarilo-Project: <project>"

set -euo pipefail

CONTAINER="${1:-}"
if [ -z "$CONTAINER" ]; then
  echo "usage: install-sandbox-capture.sh <container> [project] [operator-name] [user]" >&2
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

# The container's OS user: the fourth argument, else JARILO_CONTAINER_USER, else
# `node`. A user name is baked into `docker exec -u`, so the class is
# narrow; one beginning with `-` would be read as an option.
CUSER="${4:-${JARILO_CONTAINER_USER:-node}}"
case "$CUSER" in
  '' | -* | *[!A-Za-z0-9._-]* )
    echo "invalid container user '$CUSER' — allowed: A-Z a-z 0-9 . _ - (not at the start: -)" >&2
    exit 1
    ;;
esac
if [ "${#CUSER}" -gt 32 ]; then
  echo "container user name too long (max 32 characters): $CUSER" >&2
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

# Read before anything is copied: a checkout whose version cannot be read
# installs nothing.
VERSION="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "$HOOK_DIR/../../package.json")"

# Who the user is and whose home it is, asked from the container, one exec per
# question and every one of them as the user: nothing in this installer runs as
# root, and no file is made by `docker cp`, because the user controls the paths
# those would write through (a symlink at ~/.claude/hooks/jarilo-capture.mjs would
# have root create or hand over any file in the container).
#
# A user the container does not have ends the installer here, before anything is
# written. `docker exec -u` may take HOME from the container's environment rather
# than from passwd, so the environment's HOME is believed only if it is a directory
# the user owns; else the home in passwd (getent, else /etc/passwd) is tried the
# same way; else the installer refuses, naming both. The home, and CLAUDE_CONFIG_DIR
# where the user's environment has one, are written into hook commands that a shell
# interprets: absolute paths of plain characters, a trailing slash dropped.
refuse() {
  echo "$1 Nothing was changed." >&2
  exit 1
}
if ! ENV_ANSWER="$(docker exec -u "$CUSER" "$CONTAINER" sh -c 'printf "%s\n%s\n" "$HOME" "${CLAUDE_CONFIG_DIR:-}"')"; then
  refuse "cannot run as user '$CUSER' in $CONTAINER — does the container have that user?"
fi
ENV_HOME="$(printf '%s\n' "$ENV_ANSWER" | sed -n 1p)"
ENV_CONFIG="$(printf '%s\n' "$ENV_ANSWER" | sed -n 2p)"

# An absolute path of plain characters, without its trailing slashes.
plain_path() {
  local path="$1"
  while [ "${#path}" -gt 1 ] && [ "${path%/}" != "$path" ]; do path="${path%/}"; done
  case "$path" in /?*) ;; *) return 1 ;; esac
  case "$path" in *[!A-Za-z0-9._/-]*) return 1 ;; esac
  printf '%s' "$path"
}
# A directory, and the user's own.
owned_dir() {
  docker exec -u "$CUSER" "$CONTAINER" sh -c '[ -d "$1" ] && [ -O "$1" ]' sh "$1"
}

PASSWD_HOME="$(docker exec -u "$CUSER" "$CONTAINER" sh -c 'u=$(id -un); getent passwd "$u" 2>/dev/null || grep "^$u:" /etc/passwd' 2>/dev/null | head -n 1 | cut -d: -f6 || true)"
USER_HOME=""
for candidate in "$ENV_HOME" "$PASSWD_HOME"; do
  if path="$(plain_path "$candidate")" && owned_dir "$path"; then USER_HOME="$path"; break; fi
done
if [ -z "$USER_HOME" ]; then
  refuse "no home directory of '$CUSER' in $CONTAINER can be used: the environment says '$ENV_HOME' and passwd says '$PASSWD_HOME', and neither is an absolute path of A-Z a-z 0-9 . _ / - that is a directory owned by '$CUSER'."
fi

CLAUDE_HOME="$USER_HOME/.claude"
if [ -n "$ENV_CONFIG" ]; then
  if ! path="$(plain_path "$ENV_CONFIG")" || ! owned_dir "$path"; then
    refuse "CLAUDE_CONFIG_DIR is '$ENV_CONFIG' in the environment of '$CUSER' in $CONTAINER, which is not an absolute path of A-Z a-z 0-9 . _ / - that is a directory owned by '$CUSER'."
  fi
  # Claude Code reads its settings and CLAUDE.md there, so the hooks must be set up there.
  CLAUDE_HOME="$path"
fi
CAPTURE_DEST="$CLAUDE_HOME/hooks/jarilo-capture.mjs"
INJECT_DEST="$CLAUDE_HOME/hooks/jarilo-inject.mjs"
VERSION_DEST="$CLAUDE_HOME/hooks/.jarilo-version"

# JARILO_PROJECT is baked into both commands so a container reports the same
# project its MCP registration sends in X-Jarilo-Project. In the inject hook it
# is only the second-choice source — the registered header wins — but a
# hand-edited registration without the header then still gets it right.
#
# Both commands carry the same `[ -f … ] || exit 0` guard the host entries use.
# SPEC-v0.3.4 phase 4 gives the container commands without one, and scopes that
# ground rule to the host's files — this is a deliberate, flagged deviation,
# because a container that loses the user's ~/.claude (image rebuild, wiped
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

# A hook path that is a directory, or a symlink to one, would make the rename move
# the file INTO it: the hook would never run and the installer would say "done".
for dest in "$CAPTURE_DEST" "$INJECT_DEST" "$VERSION_DEST"; do
  if ! docker exec -u "$CUSER" -e "HOME=$USER_HOME" "$CONTAINER" sh -c '[ ! -d "$1" ]' sh "$dest"; then
    refuse "$dest in $CONTAINER is a directory (or a symlink to one), where a file is to be written."
  fi
done

# Everything is written as the user, to a temporary name beside the target and
# renamed over it, so a symlink the user left at the target is replaced and never
# followed. Every exec from here on says the home explicitly.
put_file() { # <destination in the container>; the content on stdin
  docker exec -i -u "$CUSER" -e "HOME=$USER_HOME" "$CONTAINER" \
    sh -c 't="$1.tmp.$$"; cat > "$t" && mv -f "$t" "$1" || { rm -f "$t"; exit 1; }' sh "$1"
}

docker exec -u "$CUSER" -e "HOME=$USER_HOME" "$CONTAINER" mkdir -p "$CLAUDE_HOME/hooks"
put_file "$CAPTURE_DEST" < "$CAPTURE_SRC"
put_file "$INJECT_DEST" < "$INJECT_SRC"
# After both copies, so that it never vouches for hooks that did not arrive.
printf '%s\n' "$VERSION" | put_file "$VERSION_DEST"

# The merges run inside the container, in node, against the container's own
# files. The script is install-merge.cjs, fed to node on stdin so nothing is left
# behind in the container; install-host.sh runs the same file directly, which is
# what keeps the host's merge and a container's from drifting. The commands and
# the directive text are passed through the environment rather than interpolated,
# which also keeps a project name with a shell metacharacter from becoming one.
# --input-type=commonjs because a script on stdin inherits the module type of
# whatever package.json the container's cwd sits under, and `require` must work.
docker exec -i -u "$CUSER" \
  -e "HOME=$USER_HOME" \
  -e "JARILO_CLAUDE_DIR=$CLAUDE_HOME" \
  -e "JARILO_CAPTURE_COMMAND=$CAPTURE_COMMAND" \
  -e "JARILO_INJECT_COMMAND=$INJECT_COMMAND" \
  -e "JARILO_RELEASE_COMMAND=$RELEASE_COMMAND" \
  -e "JARILO_DIRECTIVE=$(sed "s/{{operator}}/${OPERATOR:-the user}/g" "$DIRECTIVE_SRC")" \
  "$CONTAINER" node --input-type=commonjs - < "$MERGE_SRC"

echo "done. Verify with:"
echo "  docker exec -u $CUSER $CONTAINER cat $CLAUDE_HOME/settings.json"
echo "  docker exec -u $CUSER $CONTAINER cat $CLAUDE_HOME/CLAUDE.md"
