#!/usr/bin/env bash
# ─── Install the Jarilo client integration ──────────────────────────
#
#   install-client.sh [your-name]
#
# For a machine that USES a Jarilo gateway somebody else runs — a teammate's
# laptop. It needs this checkout (for the two hook files) and node, and nothing
# else: no stores, no build.
#
# First register the gateway with the token you were given:
#
#   claude mcp add --transport http --scope user jarilo <gateway-url>/mcp \
#     --header "Authorization: Bearer <your token>"
#
# Then run this. It:
#   1. checks that the registration is there. It never sees or stores the token:
#      both hooks read it from the registration each time they run
#   2. merges four hook entries into ~/.claude/settings.json
#        SessionEnd, PreCompact → src/hooks/sandbox-capture.mjs   (uploads the transcript)
#        UserPromptSubmit       → src/hooks/inject-context.mjs --mode gateway
#        SessionStart           → src/hooks/inject-context.mjs --release
#   3. writes src/hooks/jarilo-directive.md into ~/.claude/CLAUDE.md between
#      <!-- jarilo:begin --> and <!-- jarilo:end -->
#
# Safe to re-run. The merge is install-merge.cjs, the file the other two
# installers use. The project a session belongs to is the name of the directory
# it runs in, unless the registration carries an X-Jarilo-Project header. The
# hooks send that directory; for the tool calls to be filed by it too, register
# the URL as '<gateway-url>/mcp?cwd=${PWD}&end' (single quotes: Claude Code
# expands it, not the shell) or add --header 'X-Jarilo-Cwd: ${PWD}'. The `&end`
# says the path arrived whole: the gateway ignores a `cwd` without it. The
# installer says so, with what each form cannot carry.
#
# It refuses on a machine that has the HOST integration: that machine runs
# Jarilo itself, and these hooks on top would capture every session twice.

set -euo pipefail

HOOK_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$HOOK_DIR/../.." && pwd)"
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

# The checkout path is written inside double quotes in a shell-interpreted hook
# command. These four characters would end or reinterpret that quoting; a path
# containing one is refused rather than escaped.
case "$REPO_ROOT" in
  *'"'* | *'$'* | *'`'* | *'\'* )
    echo "cannot install from $REPO_ROOT: the path contains a double quote, dollar sign, backtick or backslash" >&2
    exit 1
    ;;
esac

# Who the unavailability marker and the directive tell the model to warn.
# Optional; a narrow character class, because it is baked into a hook command.
OPERATOR="${1:-${JARILO_OPERATOR_NAME:-}}"
case "$OPERATOR" in
  *[!A-Za-z0-9._-]* )
    echo "invalid name '$OPERATOR' — allowed: A-Z a-z 0-9 . _ -" >&2
    exit 1
    ;;
esac
if [ "${#OPERATOR}" -gt 40 ]; then
  echo "name too long (max 40 characters): $OPERATOR" >&2
  exit 1
fi

CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"

# A machine that runs Jarilo itself has the host's capture hook registered.
if [ -f "$CLAUDE_DIR/settings.json" ] && grep -q 'capture-session.sh' "$CLAUDE_DIR/settings.json"; then
  echo "this machine has the Jarilo HOST integration (capture-session.sh is registered in $CLAUDE_DIR/settings.json)." >&2
  echo "A client install is for a machine that only talks to a gateway; here it would capture every session twice. Nothing was changed." >&2
  exit 1
fi

# Where Claude Code keeps the registration: $CLAUDE_CONFIG_DIR/.claude.json when
# that is set and not empty — and then nowhere else, a token of another set-up
# must not be used silently — otherwise ~/.claude.json. Shown with the home as ~.
if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
  REGISTRATION_FILE="$CLAUDE_CONFIG_DIR/.claude.json"
else
  REGISTRATION_FILE="$HOME/.claude.json"
fi
case "$REGISTRATION_FILE" in
  "$HOME"/*) REGISTRATION_SHOWN="~/${REGISTRATION_FILE#"$HOME"/}" ;;
  *)         REGISTRATION_SHOWN="$REGISTRATION_FILE" ;;
esac

# The registration must be there — checked without printing or keeping the token.
# Single-quoted, so the script below must not contain a single quote. All it
# prints is one word: the registration names no project and no directory, or
# holds a directory in its URL without the closing marker.
if ! REGISTRATION="$(JARILO_REGISTRATION_FILE="$REGISTRATION_FILE" node --input-type=commonjs -e '
const { readFileSync } = require("node:fs");
try {
  const config = JSON.parse(readFileSync(process.env.JARILO_REGISTRATION_FILE, "utf8"));
  const entry = config && config.mcpServers && config.mcpServers.jarilo;
  const auth = entry && entry.headers && entry.headers.Authorization;
  const parts = entry && typeof entry.url === "string" ? entry.url.split("?") : [""];
  const params = parts.slice(1).join("?").split("&").filter(Boolean);
  const rest = params.filter((p) => p !== "end" && !p.startsWith("cwd="));
  const ok = entry && parts[0].endsWith("/mcp") && rest.length === 0
    && typeof auth === "string" && auth.startsWith("Bearer ") && auth.length > 7;
  if (ok) {
    const names = Object.keys(entry.headers).map((name) => name.toLowerCase());
    const inHeader = names.includes("x-jarilo-project") || names.includes("x-jarilo-cwd");
    const inUrl = params.some((p) => p.startsWith("cwd="));
    // The rule of the gateway: the URL as registered ends with the marker.
    if (inUrl && !entry.url.endsWith("&end")) process.stdout.write("no-marker");
    else if (!inUrl && !inHeader) process.stdout.write("no-project");
  }
  process.exitCode = ok ? 0 : 1;
} catch (err) {
  process.exitCode = 1;
}
')"; then
  echo "the Jarilo gateway is not registered with Claude Code on this machine yet (looked in $REGISTRATION_SHOWN). Register it first:" >&2
  cat >&2 <<'EOF'

  claude mcp add --transport http --scope user jarilo <gateway-url>/mcp \
    --header "Authorization: Bearer <your token>"

then run this again. Nothing was changed.
EOF
  exit 1
fi

if [ "$REGISTRATION" = "no-marker" ]; then
  echo "note: the registered URL gives a directory without the closing marker, so the gateway ignores it. Register the jarilo server again with the URL '<gateway-url>/mcp?cwd=\${PWD}&end' (claude mcp remove jarilo -s user, then claude mcp add)."
fi

if [ "$REGISTRATION" = "no-project" ]; then
  echo "note: the registration names no project and no directory, so tool calls are filed under 'unknown'. Register it again with the URL '<gateway-url>/mcp?cwd=\${PWD}&end' (a # or a % in a directory name can get the directory ignored), or else add --header 'X-Jarilo-Cwd: \${PWD}' (Claude Code cannot connect from a directory with letters such as č, Cyrillic or Chinese)."
fi

# A checkout under the home directory is written as $HOME/…, expanded by the
# shell each time the hook runs. Anything else is written as an absolute path.
case "$REPO_ROOT" in
  "$HOME"/*) REPO_REF="\$HOME/${REPO_ROOT#"$HOME"/}" ;;
  *)         REPO_REF="$REPO_ROOT" ;;
esac

# The same existence guard every other entry carries: a checkout that has been
# moved or deleted must make the hook exit 0, not fail on every prompt.
CAPTURE_COMMAND="[ -f \"$REPO_REF/src/hooks/sandbox-capture.mjs\" ] || exit 0; exec node \"$REPO_REF/src/hooks/sandbox-capture.mjs\""
OPERATOR_ENV=""
if [ -n "$OPERATOR" ]; then OPERATOR_ENV="env JARILO_OPERATOR_NAME=$OPERATOR "; fi
INJECT_COMMAND="[ -f \"$REPO_REF/src/hooks/inject-context.mjs\" ] || exit 0; exec ${OPERATOR_ENV}node \"$REPO_REF/src/hooks/inject-context.mjs\" --mode gateway"
RELEASE_COMMAND="[ -f \"$REPO_REF/src/hooks/inject-context.mjs\" ] || exit 0; exec node \"$REPO_REF/src/hooks/inject-context.mjs\" --release"

echo "installing the Jarilo client integration from $REPO_ROOT into $CLAUDE_DIR"

JARILO_CLAUDE_DIR="$CLAUDE_DIR" \
JARILO_CAPTURE_COMMAND="$CAPTURE_COMMAND" \
JARILO_INJECT_COMMAND="$INJECT_COMMAND" \
JARILO_RELEASE_COMMAND="$RELEASE_COMMAND" \
JARILO_CAPTURE_MARKER="sandbox-capture.mjs" \
JARILO_INJECT_MARKER="inject-context.mjs" \
JARILO_DIRECTIVE="$(sed "s/{{operator}}/${OPERATOR:-the user}/g" "$DIRECTIVE_SRC")" \
  node "$HOOK_DIR/install-merge.cjs"

echo "done. New Claude Code sessions pick the hooks up; sessions already running need a restart."
