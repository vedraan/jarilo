// ─── Which project a directory is ───────────────────────────────────
// A module of its own so that the inject hook can ask without loading the MCP
// server. server-core re-exports projectNameFromPath for every other caller.
// Import nothing heavy here: it is on the path of a session's first prompt.

import { basename } from 'node:path';

import { privateProjectAt } from './scope.js';

/** Path marker Claude Code uses for session worktrees. */
const WORKTREE_MARKER = '/.claude/worktrees/';

/**
 * Derive a project name from a working directory.
 *
 * A plain basename is wrong inside a session worktree: working in
 * `~/jarilo/.claude/worktrees/spec-v0.3` would tag memories `project:spec-v0.3`,
 * splitting one project's memory across a new pseudo-project per branch. The
 * worktree is the same project as its parent repo, so resolve to the repo the
 * worktree lives under.
 *
 * Pure string handling, no `git` spawn — the capture hook runs the same logic on
 * a sub-100ms budget, and the two must agree.
 */
export function projectNameFromPath(cwd: string): string {
  // A directory inside a private project is that project, under the name it
  // was declared with. A session started in a subdirectory, or in a checkout
  // whose name differs only in case, would otherwise be another project — a
  // public one — and everything it wrote would be shown everywhere.
  const inside = privateProjectAt(cwd);
  if (inside) return inside;
  const marker = cwd.indexOf(WORKTREE_MARKER);
  if (marker !== -1) {
    // Everything before `/.claude/` is the repo root that owns the worktree.
    return basename(cwd.slice(0, marker));
  }
  return basename(cwd);
}
