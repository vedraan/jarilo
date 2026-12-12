#!/usr/bin/env bash
# ─── Install the Jarilo host integration ────────────────────────────
#
#   install-host.sh [operator-name]
#
# Run once on the machine that runs the stores, from any directory. It registers
# this checkout's hooks with Claude Code and writes the behavioral directive:
#
#   1. merges four hook entries into ~/.claude/settings.json
#        SessionEnd, PreCompact → src/hooks/capture-session.sh     (write path)
#        UserPromptSubmit       → src/hooks/inject-context.mjs     (read path)
#        SessionStart           → the same file with --release     (memory again after a resume)
#   2. writes src/hooks/jarilo-directive.md into ~/.claude/CLAUDE.md between
#      <!-- jarilo:begin --> and <!-- jarilo:end -->
#   3. with an operator name, records it in $JARILO_HOME/config.json
#
# Safe to re-run: entries that are already correct are left alone, entries from
# an older install or another checkout location are corrected in place, and
# nothing outside the hook entries and the marked block is touched. The merge
# itself is install-merge.cjs — the same file the container installer uses.
#
# It does NOT build the code, start the stores or register the MCP server; it
# prints those steps at the end. CLAUDE_CONFIG_DIR is honoured, as Claude Code
# honours it.

set -euo pipefail

HOOK_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$HOOK_DIR/../.." && pwd)"
CAPTURE_SRC="$HOOK_DIR/capture-session.sh"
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

# Same rules as the container installer: optional, narrow character class.
OPERATOR="${1:-${JARILO_OPERATOR_NAME:-}}"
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

# A checkout under the home directory is written as $HOME/…, expanded by the
# shell each time the hook runs, so the entry reads the same on every machine.
# Anything else is written as an absolute path.
case "$REPO_ROOT" in
  "$HOME"/*) REPO_REF="\$HOME/${REPO_ROOT#"$HOME"/}" ;;
  *)         REPO_REF="$REPO_ROOT" ;;
esac

# The same existence guards the container entries carry: a checkout that has
# been moved or deleted must make the hook exit 0, not fail on every prompt.
CAPTURE_COMMAND="[ -x \"$REPO_REF/src/hooks/capture-session.sh\" ] || exit 0; exec \"$REPO_REF/src/hooks/capture-session.sh\""
INJECT_COMMAND="[ -f \"$REPO_REF/src/hooks/inject-context.mjs\" ] || exit 0; exec node \"$REPO_REF/src/hooks/inject-context.mjs\" --mode local"
RELEASE_COMMAND="[ -f \"$REPO_REF/src/hooks/inject-context.mjs\" ] || exit 0; exec node \"$REPO_REF/src/hooks/inject-context.mjs\" --release"

CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"

echo "installing the Jarilo host integration from $REPO_ROOT into $CLAUDE_DIR"

JARILO_CLAUDE_DIR="$CLAUDE_DIR" \
JARILO_CAPTURE_COMMAND="$CAPTURE_COMMAND" \
JARILO_INJECT_COMMAND="$INJECT_COMMAND" \
JARILO_RELEASE_COMMAND="$RELEASE_COMMAND" \
JARILO_CAPTURE_MARKER="capture-session.sh" \
JARILO_INJECT_MARKER="inject-context.mjs" \
JARILO_DIRECTIVE="$(sed "s/{{operator}}/${OPERATOR:-the user}/g" "$DIRECTIVE_SRC")" \
  node "$HOOK_DIR/install-merge.cjs"

# The host hook reads the operator name from config.json (the container hook has
# it baked into its command instead). Single-quoted, so the script below must not
# contain a single quote.
if [ -n "$OPERATOR" ]; then
  JARILO_CONFIG_DIR="${JARILO_HOME:-$HOME/.jarilo}" JARILO_OPERATOR="$OPERATOR" node --input-type=commonjs -e '
const { readFileSync, writeFileSync, mkdirSync } = require("node:fs");
const dir = process.env.JARILO_CONFIG_DIR;
const path = dir + "/config.json";
let config = {};
try {
  const raw = readFileSync(path, "utf8").trim();
  if (raw) config = JSON.parse(raw);
} catch (err) {
  if (err.code !== "ENOENT") {
    console.error("refusing to touch unparseable " + path + ": " + err.message);
    process.exit(1);
  }
}
if (typeof config !== "object" || config === null || Array.isArray(config)) {
  console.error("refusing to touch " + path + ": not a JSON object");
  process.exit(1);
}
if (config.operatorName === process.env.JARILO_OPERATOR) {
  console.log("operator name already recorded in " + path);
} else {
  config.operatorName = process.env.JARILO_OPERATOR;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
  console.log("recorded the operator name in " + path);
}
'
fi

cat <<EOF
done. Still to do, if not done already:
  cd "$REPO_ROOT"
  docker compose up -d                                       # the stores
  docker compose exec ollama ollama pull nomic-embed-text    # first time only
  npm install && npm run build                               # the code the hooks run
  claude mcp add jarilo --scope user -- node "$REPO_ROOT/dist/mcp/server.js"
New Claude Code sessions pick the hooks up; sessions already running need a restart.
EOF
