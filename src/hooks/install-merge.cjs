// ─── Jarilo installer merge ─────────────────────────────────────────
// Merges the four hook entries into <claude dir>/settings.json and writes the
// behavioral directive into <claude dir>/CLAUDE.md between its markers.
//
// Run by BOTH installers, so the host's install and a container's cannot drift:
//   - install-sandbox-capture.sh feeds this file to node on stdin inside the
//     container (`node --input-type=commonjs -`);
//   - install-host.sh runs it directly.
// Everything it needs arrives in the environment: JARILO_CLAUDE_DIR,
// JARILO_CAPTURE_COMMAND, JARILO_INJECT_COMMAND, JARILO_RELEASE_COMMAND,
// JARILO_DIRECTIVE, and optionally JARILO_CAPTURE_MARKER / JARILO_INJECT_MARKER.
//
// CommonJS on purpose (.cjs, `require`): fed on stdin it must not depend on the
// module type of whatever package.json the working directory sits under.

const {
  readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, readlinkSync, statSync,
  openSync, closeSync, fchmodSync, fsyncSync,
} = require("node:fs");
const { dirname, isAbsolute } = require("node:path");

// The installer always passes this explicitly, pinned to the container path, so
// a stray JARILO_CLAUDE_DIR in the containers own environment cannot redirect
// the merge. The fallback is the same value, and the variable exists so the test
// suite can run this exact script against a fixture directory rather than a copy
// of it — a copy is what would drift.
const claudeDir = process.env.JARILO_CLAUDE_DIR || "/home/node/.claude";
const settingsPath = claudeDir + "/settings.json";
const claudeMdPath = claudeDir + "/CLAUDE.md";

// An entry written with no command would be a hook that does nothing, silently.
if (!process.env.JARILO_CAPTURE_COMMAND || !process.env.JARILO_INJECT_COMMAND || !process.env.JARILO_RELEASE_COMMAND) {
  console.error("refusing to run: JARILO_CAPTURE_COMMAND, JARILO_INJECT_COMMAND and JARILO_RELEASE_COMMAND must all be set");
  process.exit(1);
}

// One spec per event, each naming the substring that identifies its own past
// work. A third event meant extending this list, not a second copy of the merge
// below — the capture and inject entries differ in command and timeout, and
// nothing else about how they are installed.
// The markers are the file names of the hooks, which differ between a container
// (jarilo-capture.mjs, jarilo-inject.mjs — the defaults) and the host
// (capture-session.sh, inject-context.mjs — install-host.sh passes those).
const captureMarker = process.env.JARILO_CAPTURE_MARKER || "jarilo-capture";
const injectMarker = process.env.JARILO_INJECT_MARKER || "jarilo-inject";
const specs = [
  { event: "SessionEnd",       marker: captureMarker, command: process.env.JARILO_CAPTURE_COMMAND, timeout: 10 },
  { event: "PreCompact",       marker: captureMarker, command: process.env.JARILO_CAPTURE_COMMAND, timeout: 10 },
  { event: "UserPromptSubmit", marker: injectMarker,  command: process.env.JARILO_INJECT_COMMAND,  timeout: 30 },
  // The inject hook again, with --release. No matcher: every source of a
  // session start (startup, resume, clear, compact) releases.
  { event: "SessionStart",     marker: injectMarker,  command: process.env.JARILO_RELEASE_COMMAND, timeout: 10 },
];

mkdirSync(claudeDir, { recursive: true });

// Both files are read and validated before either is written. Writing
// settings.json and only then discovering that CLAUDE.md must be refused would
// leave the install half applied, with set -e aborting before it said so.

// ── settings.json: merge the hook entries ────────────────────────────

let settings = {};
try {
  const raw = readFileSync(settingsPath, "utf8").trim();
  if (raw) settings = JSON.parse(raw);
} catch (err) {
  if (err.code !== "ENOENT") {
    // A settings file that exists but does not parse is the users problem to
    // fix; overwriting it would destroy whatever is in there.
    console.error("refusing to touch unparseable " + settingsPath + ": " + err.message);
    process.exit(1);
  }
}
if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
  console.error("refusing to touch " + settingsPath + ": not a JSON object");
  process.exit(1);
}

if (!settings.hooks || typeof settings.hooks !== "object") settings.hooks = {};

let added = 0;
let updated = 0;
for (const spec of specs) {
  if (!Array.isArray(settings.hooks[spec.event])) settings.hooks[spec.event] = [];

  // Any entry whose command mentions this specs marker is ours from a previous
  // run. Re-running must not stack duplicates — but it must be able to CORRECT
  // one. Installing with the wrong project and then re-running with the right
  // one has to change the baked-in JARILO_PROJECT, or the documented remedy
  // silently does nothing and every future session in this container is
  // attributed to the wrong project. So: matching command, skip; ours but
  // different, rewrite in place.
  let seen = false;
  for (const group of settings.hooks[spec.event]) {
    if (!Array.isArray(group && group.hooks)) continue;
    for (const h of group.hooks) {
      if (typeof (h && h.command) !== "string" || !h.command.includes(spec.marker)) continue;
      seen = true;
      if (h.command !== spec.command || h.timeout !== spec.timeout) {
        h.command = spec.command;
        h.timeout = spec.timeout;
        updated++;
      }
    }
  }
  if (seen) continue;

  settings.hooks[spec.event].push({ hooks: [{ type: "command", command: spec.command, timeout: spec.timeout }] });
  added++;
}

const settingsAfter = JSON.stringify(settings, null, 2) + "\n";

// ── CLAUDE.md: work out the directive block between markers ──────────

const BEGIN = "<!-- jarilo:begin -->";
const END = "<!-- jarilo:end -->";
const block = BEGIN + "\n" + String(process.env.JARILO_DIRECTIVE || "").replace(/\s+$/, "") + "\n" + END;

let existing = null;
try {
  existing = readFileSync(claudeMdPath, "utf8");
} catch (err) {
  if (err.code !== "ENOENT") {
    console.error("refusing to touch " + claudeMdPath + ": " + err.message);
    process.exit(1);
  }
}

let mdAfter = null;
let mdStatus;
if (existing === null) {
  mdAfter = block + "\n";
  mdStatus = "created CLAUDE.md";
} else {
  const begin = existing.indexOf(BEGIN);
  const end = existing.indexOf(END);
  if (begin !== -1 && end > begin) {
    // Replace only between the markers, inclusive. Everything the user wrote
    // around the block is none of our business.
    const next = existing.slice(0, begin) + block + existing.slice(end + END.length);
    if (next === existing) {
      mdStatus = "CLAUDE.md block already current";
    } else {
      mdAfter = next;
      mdStatus = "updated CLAUDE.md block";
    }
  } else if (begin !== -1 || end !== -1) {
    // One marker without its partner means someone edited the block by hand and
    // left it half there. Guessing where it ends could eat their text. Nothing
    // has been written yet, so refusing here leaves the install untouched
    // rather than half done.
    console.error("refusing to touch " + claudeMdPath + ": one jarilo marker without the other");
    process.exit(1);
  } else {
    const separator = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
    mdAfter = existing + separator + block + "\n";
    mdStatus = "appended CLAUDE.md block";
  }
}

// ── both validated; now write ────────────────────────────────────────
// Only what actually changed. The test is whether the merge did anything, not
// whether the serialized text differs: a hand-formatted settings.json whose
// entries are already correct would differ from our pretty-printed form every
// time, and reformatting a file to change nothing in it is not this scripts
// business. Everything outside the hook entries belongs to the user.
//
// Written whole, flushed, then renamed into place: a crash half way through a
// plain write would leave the user's settings.json or CLAUDE.md truncated, and
// those are not this script's to lose. In every other respect it does what the
// plain write would have done: through a symlink to the file it names — a
// dotfiles checkout must not be replaced by a copy — with the mode the file
// had, and not at all over a file that is read-only.

// The file a plain write to `path` would land in: symlinks followed to the end,
// also to one that names nothing yet. A relative link is joined as text, not
// normalised, so that the kernel resolves any ".." in it as it would have.
function targetOf(path) {
  let current = path;
  for (let hops = 0; hops < 40; hops++) {
    let link;
    try {
      link = readlinkSync(current);
    } catch (err) {
      // EINVAL: not a link. ENOENT: nothing there yet.
      if (err.code === "EINVAL" || err.code === "ENOENT") return current;
      throw err;
    }
    current = isAbsolute(link) ? link : dirname(current) + "/" + link;
  }
  const err = new Error("ELOOP: too many symbolic links, open '" + path + "'");
  err.code = "ELOOP";
  throw err;
}

// targetOf(), refused with the error a plain write would get. Renaming over a
// read-only file succeeds wherever the directory is writable, so the file is
// opened for writing first, without truncating it.
function writableTarget(path) {
  const target = targetOf(path);
  try {
    closeSync(openSync(target, "r+"));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  return target;
}

function writeFlushed(path, text, mode) {
  const fd = openSync(path, "w", mode);
  try {
    writeFileSync(fd, text);
    if (mode !== undefined) fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeWhole(path, text) {
  const target = writableTarget(path);
  let mode;
  try {
    mode = statSync(target).mode & 0o777;
  } catch (err) {
    // Not there yet: a new file, with the default mode.
    if (err.code !== "ENOENT") throw err;
  }
  const tmp = target + ".jarilo-" + process.pid + ".tmp";
  try {
    try {
      writeFlushed(tmp, text, mode);
    } catch (err) {
      // A writable file in a directory that takes no new one: written in place,
      // as the plain write would have.
      if (err.code !== "EACCES" && err.code !== "EROFS") throw err;
      writeFlushed(target, text);
      return;
    }
    try {
      renameSync(tmp, target);
    } catch (err) {
      // A file that is itself a mount point (one file bound into a container)
      // cannot be renamed over. Written in place, which keeps its mode.
      if (err.code !== "EBUSY" && err.code !== "EXDEV") throw err;
      writeFlushed(target, text);
      unlinkSync(tmp);
    }
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* never created */ }
    throw err;
  }
}

const writes = [];
if (added || updated) writes.push([settingsPath, settingsAfter]);
if (mdAfter !== null) writes.push([claudeMdPath, mdAfter]);
// Part of the validation above: a CLAUDE.md that may not be written must be
// found out before settings.json is, or the install is left half applied.
for (const [path] of writes) {
  try {
    writableTarget(path);
  } catch (err) {
    console.error("refusing to touch " + path + ": " + err.message);
    process.exit(1);
  }
}
for (const [path, text] of writes) writeWhole(path, text);

const parts = [];
if (added) parts.push("added " + added);
if (updated) parts.push("updated " + updated);
console.log((parts.length ? parts.join(", ") + " hook entries" : "hook entries already installed") + ", " + mdStatus);
