// ─── Who is calling? ────────────────────────────────────────────────
// The gateway's question, answered from a bearer token.
//
//   - The OPERATOR token (JARILO_GATEWAY_TOKEN) is the person who runs the
//     gateway. It maps to the configured owner — a team of one, which is all a
//     single-user install ever needs.
//   - Per-USER tokens live in $JARILO_HOME/users.json as SHA-256 hashes, each
//     mapped to an owner id. A token is shown once, when it is issued, and is
//     stored nowhere: a copy of the file lets nobody in.
//
// `authenticate()` is the seam. A deployment that verifies signed tokens from a
// company sign-in replaces what this function looks a token up in, not the
// code that calls it.
//
// SHA-256 and not a slow password hash: these are 192 random bits, not
// something a person chose, so there is nothing to brute-force faster.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from './logger.js';
import { configuredOwner, isValidOwner } from './owner.js';

const log = createLogger('identity');

export interface Identity {
  /** The owner every memory operation of this request runs as. */
  owner: string;
  /** May withdraw what others published, and act on other owners' records through admin commands. */
  admin: boolean;
  via: 'operator' | 'user';
}

export interface UserRecord {
  id: string;
  /** SHA-256 of the token, hex. Never the token. */
  tokenHash: string;
  admin: boolean;
  createdAt: string;
}

const TOKEN_PREFIX = 'jrl_';

function defaultHome(): string {
  return process.env.JARILO_HOME || join(homedir(), '.jarilo');
}

export function usersFile(home: string = defaultHome()): string {
  return join(home, 'users.json');
}

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

let cache: { path: string; mtimeMs: number; size: number; users: UserRecord[] } | null = null;

/**
 * The users on record. No file means no users — the single-user case. A file
 * that is there and cannot be read as a users file is an ERROR: treating it as
 * "no users" would quietly turn a team gateway back into a single-user one.
 *
 * Re-read when the file changes, so a running gateway picks up a new or revoked
 * user without a restart.
 */
export function loadUsers(home: string = defaultHome()): UserRecord[] {
  const path = usersFile(home);
  let stat;
  try {
    stat = statSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  if (cache && cache.path === path && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) return cache.users;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`users.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const list = (parsed as { users?: unknown } | null)?.users;
  if (!Array.isArray(list)) throw new Error('users.json has no "users" list');
  const users = list.map((entry, index): UserRecord => {
    const u = entry as Partial<UserRecord> | null;
    if (!u || !isUserId(u.id) || typeof u.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(u.tokenHash)) {
      throw new Error(`users.json: entry ${index} is not a user record`);
    }
    return { id: u.id, tokenHash: u.tokenHash, admin: u.admin === true, createdAt: typeof u.createdAt === 'string' ? u.createdAt : '' };
  });

  cache = { path, mtimeMs: stat.mtimeMs, size: stat.size, users };
  return users;
}

/** Written whole, to a temporary file and renamed, readable by its owner only. */
function saveUsers(users: UserRecord[], home: string): void {
  mkdirSync(home, { recursive: true });
  const path = usersFile(home);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ users }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  cache = null;
}

/** A user id is an owner id that is not reserved: names beginning "@" belong to the system. */
function isUserId(id: unknown): id is string {
  return isValidOwner(id) && !id.startsWith('@');
}

function newToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(24).toString('hex')}`;
}

/**
 * May a user by this id be added? Says why not by throwing, and returns the
 * users already on record. Separate from addUser() so that a caller with a
 * further question of its own — the command asks the store whether the id
 * already owns memories — asks it only about an id that could be added.
 *
 * @throws if the id is not a valid user id, is the operator's own owner id (the
 *   new user would be handed the operator's memory), or is already taken.
 */
export function assertNewUser(id: string, home: string = defaultHome()): UserRecord[] {
  if (!isUserId(id)) {
    throw new Error(`"${id}" is not a valid user id (letters, digits and . _ @ -, at most 128 characters, not starting with "@")`);
  }
  if (id === configuredOwner()) {
    throw new Error(`"${id}" is the owner this installation itself runs as: a user by that name would read the operator's memory`);
  }
  const users = loadUsers(home);
  if (users.some((u) => u.id === id)) throw new Error(`user "${id}" already exists; rotate their token instead`);
  return users;
}

/**
 * Add a user and issue their token. The token is RETURNED and not kept: only its
 * hash is written.
 *
 * @throws whatever assertNewUser() throws.
 */
export function addUser(id: string, opts: { admin?: boolean } = {}, home: string = defaultHome()): { user: UserRecord; token: string } {
  const users = assertNewUser(id, home);

  const token = newToken();
  const user: UserRecord = { id, tokenHash: sha256(token).toString('hex'), admin: opts.admin === true, createdAt: new Date().toISOString() };
  saveUsers([...users, user], home);
  return { user, token };
}

/** Replace a user's token. The old one stops working at once. */
export function rotateUser(id: string, home: string = defaultHome()): string {
  const users = loadUsers(home);
  if (!users.some((u) => u.id === id)) throw new Error(`no user "${id}"`);
  const token = newToken();
  saveUsers(users.map((u) => (u.id === id ? { ...u, tokenHash: sha256(token).toString('hex') } : u)), home);
  return token;
}

/** Remove a user. Their token stops working; their memories are not touched. */
export function revokeUser(id: string, home: string = defaultHome()): boolean {
  const users = loadUsers(home);
  if (!users.some((u) => u.id === id)) return false;
  saveUsers(users.filter((u) => u.id !== id), home);
  return true;
}

/** Is this a gateway for several people? */
export function multiUser(home: string = defaultHome()): boolean {
  return loadUsers(home).length > 0;
}

/**
 * Strict owner mode for THIS process from the moment anyone besides the
 * operator is on record, and never back off: a process that has acted for
 * several owners must not go back to treating a record with no owner as its
 * own. The gateway asks on every request. The extractor and the purge command
 * ask once, when they start: the host's own hooks start an extractor too, with
 * no gateway above it to inherit the setting from, and its sweep runs whatever
 * the gateway left in the queue.
 *
 * @returns true when this call is what switched it on.
 */
export function strictWhenShared(home: string = defaultHome()): boolean {
  if (process.env.JARILO_REQUIRE_OWNER_CONTEXT === '1') return false;
  let several: boolean;
  try {
    several = multiUser(home);
  } catch {
    // A users file that cannot be read is still a users file.
    several = true;
  }
  if (several) process.env.JARILO_REQUIRE_OWNER_CONTEXT = '1';
  return several;
}

/**
 * Who a bearer token belongs to, or null.
 *
 * Every candidate is compared, in constant time, whether or not an earlier one
 * matched. A users file that cannot be read lets no user in — and says so in
 * the log — while the operator's own token keeps working, so the person who
 * can fix the file is not locked out by it.
 */
export function authenticate(presented: string, home: string = defaultHome()): Identity | null {
  if (!presented) return null;
  const digest = sha256(presented);
  let match: Identity | null = null;

  const operator = process.env.JARILO_GATEWAY_TOKEN;
  if (operator && timingSafeEqual(digest, sha256(operator))) {
    match = { owner: configuredOwner(), admin: true, via: 'operator' };
  }

  let users: UserRecord[] = [];
  try {
    users = loadUsers(home);
  } catch (err) {
    log.warn('users file unreadable: no user token is accepted', { error: err instanceof Error ? err.message : String(err) });
  }
  for (const user of users) {
    const same = timingSafeEqual(digest, Buffer.from(user.tokenHash, 'hex'));
    if (same && !match) match = { owner: user.id, admin: user.admin, via: 'user' };
  }
  return match;
}
