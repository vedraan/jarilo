// Where the inject hook keeps a session's files (marker, `.context`, `.patterns`,
// `.fired`): `<tmpdir>/jarilo-<uid>/`, created 0700 and used only while `lstat`
// says it is a real directory, owned by this uid, with no access for group or
// others. The temporary directory's top level is shared and sticky: another OS user
// could create a session's files there first, and the owner could neither remove
// nor trust them. The hook (`src/hooks/inject-context.mjs`) composes the same
// path; a test asserts the two agree. This module is for the code that reads or
// prunes the files from the TypeScript side: `memory_intuition` and the extractor.
//
// Where there is no uid (Windows) the old place, the temporary directory itself,
// stays.

import { lstatSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** What every file the hook keeps for a session begins with. */
export const SESSION_FILE_PREFIX = 'jarilo-injected-';

export interface SessionDirectory {
  /** The directory the files live in. */
  dir: string;
  /** False when it exists but is not a private directory of this user: nothing in it may be read or written. */
  ok: boolean;
}

/** This process's uid, or null where the platform has none. */
export function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

/**
 * The session directory under `base` (the temporary directory by default). With
 * `create`, a missing one is made 0700; a reader passes false and leaves nothing behind.
 */
export function sessionDirectory(base: string = tmpdir(), create = true): SessionDirectory {
  const uid = currentUid();
  if (uid === null) return { dir: base, ok: true };
  const dir = join(base, `jarilo-${uid}`);
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); } catch { /* exists, or cannot be made: lstat says which */ }
  }
  try {
    const stat = lstatSync(dir);
    return { dir, ok: stat.isDirectory() && stat.uid === uid && (stat.mode & 0o077) === 0 };
  } catch {
    return { dir, ok: false };
  }
}
