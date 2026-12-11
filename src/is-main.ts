// ─── "Was this file run, or imported?" ──────────────────────────────

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * True when `metaUrl` (a module's `import.meta.url`) is the script node was
 * started with. For the modules that are both a library and a CLI, so that
 * importing one never starts its CLI.
 *
 * Compared by resolved path, not by a substring of argv[1]. The check this
 * replaces was `includes('extract')`, true for ANY script under a directory
 * with "extract" in its name: the test suite, run from a worktree called
 * `…-extractor-…`, started the pipeline's CLI on import and exited with its
 * usage message.
 */
export function isMain(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}
