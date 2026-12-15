// ─── The suites and the stores' passwords ───────────────────────────
// The suites run against the machine's own Qdrant and Redis with a FIXTURE
// $JARILO_HOME, so the machine's stores.json is not what they read. Once those
// stores have passwords they would lock themselves out. This gives them the two
// values: from the environment, else from the `.env` of the checkout, else from
// the `.env` of the MAIN checkout (a worktree has none of its own; git knows
// where the main one is).
//
// Import it before anything that connects. It sets nothing when no store has a
// password, and it never prints a value.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEYS = ['JARILO_QDRANT_API_KEY', 'JARILO_REDIS_PASSWORD'] as const;

function valueIn(path: string, key: string): string | undefined {
  let found: string | undefined;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || match[1] !== key) continue;
    found = /^(['"]).*\1$/.test(match[2]) && match[2].length >= 2 ? match[2].slice(1, -1) : match[2];
  }
  return found || undefined;
}

/** The `.env` files that may hold the passwords: this checkout's, then the main one's. */
function candidates(): string[] {
  const here = fileURLToPath(new URL('../..', import.meta.url));
  const out = [join(here, '.env')];
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: here, encoding: 'utf8' });
  if (git.status === 0 && git.stdout.trim()) out.push(join(dirname(resolve(git.stdout.trim())), '.env'));
  return out.filter((path, i) => out.indexOf(path) === i && existsSync(path));
}

/** Put the passwords into this process's environment, unless the environment already has them. */
export function applySuiteStoreCredentials(): void {
  const files = candidates();
  for (const key of KEYS) {
    if (process.env[key]) continue;
    for (const file of files) {
      const value = valueIn(file, key);
      if (value) {
        process.env[key] = value;
        break;
      }
    }
  }
}

/** What a child is given to reach the stores, said at the spawn like the rest of its environment. */
export function suiteStoreEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of KEYS) if (process.env[key]) out[key] = process.env[key] as string;
  return out;
}

/** Headers for a plain `fetch` the suite makes to the vector store. */
export function suiteQdrantHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return process.env.JARILO_QDRANT_API_KEY ? { ...extra, 'api-key': process.env.JARILO_QDRANT_API_KEY } : { ...extra };
}

applySuiteStoreCredentials();
