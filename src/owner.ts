// ─── Whose memory is this? ──────────────────────────────────────────
// Every record belongs to one owner. Reads are filtered by the current owner and
// writes are stamped with it; this module is the only place that decides who the
// current owner is.
//
//   - One user, one machine (the default): the owner is a constant for the whole
//     process — JARILO_OWNER, else `owner` in $JARILO_HOME/config.json, else
//     "local". Nothing has to be passed around.
//   - Several users behind one process (a gateway): each request runs inside
//     runAsOwner(), and JARILO_REQUIRE_OWNER_CONTEXT=1 turns any memory operation
//     outside such a scope into an error instead of a silent fall-back to the
//     process-wide owner.
//
// A context rather than an `owner` parameter on every function: the store has
// about thirty call sites behind a dozen entry points, and a parameter that can
// be forgotten at one of them is exactly the failure this exists to prevent.

import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_OWNER = 'local';

/**
 * The owner of the team space: records published for everyone who uses this
 * store. Nobody signs in as it — ids beginning "@" are never issued to a user —
 * and nothing is written under it except by an explicit publish.
 */
export const TEAM_OWNER = '@team';

/** Letters, digits and . _ @ - — long enough for an email address. */
const OWNER_PATTERN = /^[A-Za-z0-9._@-]{1,128}$/;

export function isValidOwner(owner: unknown): owner is string {
  return typeof owner === 'string' && OWNER_PATTERN.test(owner);
}

const scope = new AsyncLocalStorage<{ owner: string; admin: boolean }>();

let cached: { env: string | undefined; owner: string } | null = null;

/**
 * The process-wide owner. Resolved once and reused; resolved again only when
 * JARILO_OWNER itself changes, which is what lets a test switch it.
 *
 * A configured value that is not a valid id, or a config.json that exists but
 * cannot be read, is an ERROR and not a fall-back to the default: quietly
 * reading and writing under "local" is worse than refusing.
 */
function processOwner(): string {
  const env = process.env.JARILO_OWNER;
  if (cached && cached.env === env) return cached.owner;

  let owner: unknown = env?.trim() || undefined;
  let from = 'JARILO_OWNER';
  if (owner === undefined) {
    try {
      const home = process.env.JARILO_HOME || join(homedir(), '.jarilo');
      const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { owner?: unknown };
      if (config !== null && typeof config === 'object' && config.owner !== undefined) {
        owner = typeof config.owner === 'string' ? config.owner.trim() : config.owner;
        from = 'config.json';
      }
    } catch (err) {
      // No config file is the normal case. One that is there but unreadable is not.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`cannot read the owner from config.json: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (owner === undefined) {
    owner = DEFAULT_OWNER;
  } else if (!isValidOwner(owner)) {
    throw new Error(`invalid owner id from ${from}: ${JSON.stringify(owner).slice(0, 80)} `
      + '(allowed: A-Z a-z 0-9 . _ @ - and at most 128 characters)');
  }

  cached = { env, owner: owner as string };
  return cached.owner;
}

/**
 * The owner this installation is configured as — whatever scope the caller is
 * in, and whether or not strict mode is on. For code that has to NAME the
 * operator (the gateway mapping its own token, the sweep); never for a memory
 * operation, which goes through currentOwner().
 */
export function configuredOwner(): string {
  return processOwner();
}

/** The owner every read is filtered by and every write is stamped with. */
export function currentOwner(): string {
  const scoped = scope.getStore();
  if (scoped) return scoped.owner;
  if (process.env.JARILO_REQUIRE_OWNER_CONTEXT === '1') {
    throw new Error('no owner in scope: with JARILO_REQUIRE_OWNER_CONTEXT=1 every memory operation '
      + 'must run inside runAsOwner()');
  }
  return processOwner();
}

/**
 * Run `fn`, and everything it awaits, as `owner`. Scopes nest; the innermost wins.
 *
 * `admin` travels with the scope: the gateway sets it from the caller's
 * identity, and it is false unless said otherwise.
 */
export function runAsOwner<T>(owner: string, fn: () => T, opts: { admin?: boolean } = {}): T {
  if (!isValidOwner(owner)) {
    throw new Error(`invalid owner id: ${JSON.stringify(owner).slice(0, 80)}`);
  }
  return scope.run({ owner, admin: opts.admin === true }, fn);
}

/**
 * May the caller act on what other people published? Inside a scope it is
 * whatever was established for that caller. Outside any scope the process is
 * the operator's own — the stdio server, a command — and the operator is the
 * admin. In strict mode there is no "outside", so the answer is no.
 */
export function callerIsAdmin(): boolean {
  const scoped = scope.getStore();
  if (scoped) return scoped.admin;
  return process.env.JARILO_REQUIRE_OWNER_CONTEXT !== '1';
}
