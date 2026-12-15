// ─── The credentials of Qdrant and Redis ────────────────────────────
// On Docker Desktop a loopback port is no boundary: every container reaches the
// host's 127.0.0.1 through host.docker.internal, past the gateway's token and
// past every owner filter. So the two stores take passwords of their own, and
// THIS module is the one place that says what they are. Every connection to a
// store gets its credentials from here: the store client, Redis, backup and the
// restore drill, the doctor, the extractor's availability check, export, import,
// eval, the gateway. A test lists every file of `src/` that contacts a store and
// fails for one that does not use it.
//
//   JARILO_QDRANT_API_KEY, JARILO_REDIS_PASSWORD   the environment, else
//   $JARILO_HOME/stores.json                       {"qdrantApiKey": "...", "redisPassword": "..."}
//                                                  mode 0600 — refused when group or others can read it
//   neither                                        no credentials, as before this existed
//
// The names carry the project's prefix on purpose: a bare QDRANT_API_KEY or
// REDIS_PASSWORD belongs to whatever else runs on the machine, Compose prefers the
// shell's value over `.env`, and this module the environment over stores.json —
// a collision would send another project's secret here and lock the install out.
// The generic names are never read.
//
// A password inside REDIS_URL keeps working and wins over both.
//
// A value is never part of a log line, an error or an answer, and no child
// process gets one unless it needs it (the `claude -p` calls get neither).
//
// Resolved ONCE per process (and again only when the environment or JARILO_HOME
// changes, which is what lets a test switch them). That is deliberate: a process
// that started before the stores were secured keeps what it had, fails with
// StoreAuthError, and says to restart it. Reading the file on every call would
// make such a process work by accident and hide that it holds a stale view.

import { readFileSync, statSync } from 'node:fs';
import { Redis } from 'ioredis';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface StoreCredentials {
  qdrantApiKey?: string;
  redisPassword?: string;
}

/**
 * What a secret may be made of. ONE rule for the ones this code generates and for
 * the ones an operator wrote: a value goes into a compose `.env` (where quotes,
 * `$` and `#` mean something), into a Redis config line, and into a header. The
 * generated ones are hex, well inside it.
 */
export const SECRET_PATTERN = /^[A-Za-z0-9._~+/=@:-]{1,512}$/;
export const SECRET_RULE = 'letters, digits and . _ ~ + / = @ : - only, at most 512 — no quotes, $, #, spaces';

export function storesFile(): string {
  return join(process.env.JARILO_HOME || join(homedir(), '.jarilo'), 'stores.json');
}

function checked(value: unknown, where: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !SECRET_PATTERN.test(value)) {
    // Never the value: a pasted secret in the wrong field would be printed.
    throw new StoreCredentialsError(`${where} is not a usable secret (${SECRET_RULE})`);
  }
  return value;
}

/**
 * Read stores.json: nothing when it is not there, an ERROR when it is there and
 * cannot be used — a file that is readable by others, unparseable or malformed
 * must not silently mean "no password", because the stores would then answer
 * 401 and the cause would look like an outage.
 */
export function readStoresFile(path: string = storesFile()): StoreCredentials {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new StoreCredentialsError(`cannot read stores.json (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  if ((mode & 0o077) !== 0) {
    throw new StoreCredentialsError(`stores.json can be read by group or others (mode ${(mode & 0o777).toString(8)}); `
      + 'run `chmod 600` on it, or `npm run stores:secure -- --rotate` to make new secrets');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new StoreCredentialsError(`stores.json is not readable JSON (${err instanceof SyntaxError ? 'syntax error' : 'cannot be read'})`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StoreCredentialsError('stores.json must be a JSON object');
  }
  const file = parsed as Record<string, unknown>;
  const out: StoreCredentials = {};
  const qdrant = checked(file.qdrantApiKey, 'qdrantApiKey in stores.json');
  const redis = checked(file.redisPassword, 'redisPassword in stores.json');
  if (qdrant) out.qdrantApiKey = qdrant;
  if (redis) out.redisPassword = redis;
  return out;
}

let cached: { key: string; value: StoreCredentials } | null = null;

/** The credentials this process holds: environment first, then stores.json. */
export function storeCredentials(): StoreCredentials {
  const qEnv = process.env.JARILO_QDRANT_API_KEY ?? '';
  const rEnv = process.env.JARILO_REDIS_PASSWORD ?? '';
  const key = `${process.env.JARILO_HOME ?? ''}\u0000${qEnv}\u0000${rEnv}`;
  if (cached && cached.key === key) return cached.value;

  const fromEnv: StoreCredentials = {};
  const q = checked(qEnv, 'JARILO_QDRANT_API_KEY');
  const r = checked(rEnv, 'JARILO_REDIS_PASSWORD');
  if (q) fromEnv.qdrantApiKey = q;
  if (r) fromEnv.redisPassword = r;

  // The file is only opened when something is still missing.
  const value: StoreCredentials = { ...fromEnv };
  if (!q || !r) {
    const file = readStoresFile();
    if (!q && file.qdrantApiKey) value.qdrantApiKey = file.qdrantApiKey;
    if (!r && file.redisPassword) value.redisPassword = file.redisPassword;
  }
  cached = { key, value };
  return value;
}

/** For a test that changes the files under a running process. */
export function forgetStoreCredentials(): void {
  cached = null;
}

/** Options for QdrantClient, which has none to set when there is no key. */
export function qdrantClientOptions(url: string): { url: string; headers?: Record<string, string> } {
  // `apiKey` would make the client print a warning for every http:// URL, and
  // the store is on loopback by design: the header is the same thing.
  const apiKey = storeCredentials().qdrantApiKey;
  return apiKey ? { url, headers: { 'api-key': apiKey } } : { url };
}

/** Headers for a plain `fetch` to the vector store. */
export function qdrantHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const apiKey = storeCredentials().qdrantApiKey;
  return apiKey ? { ...extra, 'api-key': apiKey } : { ...extra };
}

/** `fetch` to the vector store with its credentials. */
export function qdrantFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = qdrantHeaders(Object.fromEntries(new Headers(init.headers ?? {}).entries()));
  return fetch(url, { ...init, headers });
}

/**
 * What ioredis makes of a Redis URL — a scheme-less `host:port` included. Asked
 * of ioredis itself (a lazy client opens no connection) rather than parsed here,
 * so that what this code believes the URL says is what the client will do.
 */
export function redisConnectionOf(url: string): { host?: string; port?: number; db?: number; username?: string; password?: string; tls?: object } {
  const probe = new Redis(url, { lazyConnect: true });
  const { host, port, db, username, password, tls } = probe.options as {
    host?: string; port?: number; db?: number; username?: string | null; password?: string | null; tls?: object;
  };
  probe.disconnect();
  // ioredis fills what the URL leaves out with null; here, absent is absent.
  return {
    host, port, db, ...(tls ? { tls } : {}),
    ...(typeof username === 'string' && username !== '' ? { username } : {}),
    ...(typeof password === 'string' && password !== '' ? { password } : {}),
  };
}

/** Does this Redis URL carry a password of its own? That one wins. */
export function redisUrlHasPassword(url: string): boolean {
  try {
    const { password } = redisConnectionOf(url);
    return typeof password === 'string' && password !== '';
  } catch {
    return false;
  }
}

/** The options a Redis connection takes from here: the password, unless the URL has one. */
export function redisAuthOptions(url: string): { password?: string } {
  if (redisUrlHasPassword(url)) return {};
  const password = storeCredentials().redisPassword;
  return password ? { password } : {};
}

/**
 * Ask Redis whether it lets a connection in: `ok`, `refused` (it answered and wants
 * credentials this connection does not have, or has wrong), or `down`.
 *
 * A refusal does not always come back as the reply to the command. With a ready
 * check pending it arrives as an `error` EVENT, and `connect()` then rejects with
 * only "Connection is closed" — which says nothing about the cause. So the events
 * are collected, and the refusal is recognised from them.
 */
export async function probeRedis(
  options: Record<string, unknown>,
  url: string | null,
  timeoutMs = 5_000,
): Promise<'ok' | 'refused' | 'down'> {
  const probe = url === null
    ? new Redis({ lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null, connectTimeout: timeoutMs, ...options })
    : new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null, connectTimeout: timeoutMs, ...options });
  let refused = false;
  probe.on('error', (err: Error) => { if (isRedisRefusal(err)) refused = true; });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      probe.connect().then(() => probe.ping()),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    return 'ok';
  } catch (err) {
    return refused || isRedisRefusal(err) ? 'refused' : 'down';
  } finally {
    clearTimeout(timer);
    probe.disconnect();
  }
}

// ── when a store refuses ─────────────────────────────────────────────

export type StoreName = 'qdrant' | 'redis';

/** A store answered, and did not accept the credentials this process holds. */
export class StoreAuthError extends Error {
  readonly store: StoreName;
  constructor(store: StoreName, how: string) {
    super(
      `${STORE_AUTH_PREFIX} the ${store === 'qdrant' ? 'vector store (Qdrant)' : 'cache store (Redis)'} `
      + `did not accept the credentials this process holds (${how}). ${STORE_CURES}`,
    );
    this.name = 'StoreAuthError';
    this.store = store;
  }
}

/** The text every surface can recognise a StoreAuthError by, when only text travels. */
export const STORE_AUTH_PREFIX = 'Store credentials refused:';

/** The cures, in the order to try them. Said the same wherever a refusal is reported. */
export const STORE_CURES = 'In this order: if the secrets were just changed, recreate the stores with '
  + '`docker compose up -d`; if this process is older than that, restart it (a Claude Code session, the '
  + 'gateway); if stores.json is gone, run `npm run stores:secure`.';

/**
 * The credentials THEMSELVES cannot be used: a stores.json that others can read,
 * that is not JSON, or that holds something that is not a secret. The same cure
 * and the same category as a refusal (`npm run stores:secure`), and the same
 * name, which is what the inject hook sorts by — it is not an outage.
 */
export class StoreCredentialsError extends Error {
  constructor(detail: string) {
    super(`Store credentials unusable: ${detail}`);
    this.name = 'StoreAuthError';
  }
}

/** Is this an HTTP 401/403 from the vector store? */
export function isQdrantRefusal(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return status === 401 || status === 403;
}

/** Is this a Redis reply that says the connection is not authenticated, or wrongly? */
export function isRedisRefusal(err: unknown): boolean {
  const message = err instanceof Error ? err.message : '';
  return /^(NOAUTH|WRONGPASS)\b/.test(message) || /^ERR invalid password/i.test(message);
}

/** An error as it should be reported: a refusal becomes StoreAuthError, the rest is unchanged. */
export function asStoreError(err: unknown, store: StoreName): unknown {
  if (err instanceof StoreAuthError) return err;
  if (store === 'qdrant' && isQdrantRefusal(err)) return new StoreAuthError('qdrant', `HTTP ${(err as { status: number }).status}`);
  if (store === 'redis' && isRedisRefusal(err)) return new StoreAuthError('redis', /^WRONGPASS/.test((err as Error).message) ? 'WRONGPASS' : 'NOAUTH');
  return err;
}

/** Either store: for a caller that does not know which one answered. */
export function isStoreAuthError(err: unknown): boolean {
  return err instanceof StoreAuthError || err instanceof StoreCredentialsError
    || (err instanceof Error && /^Store credentials (refused|unusable):/.test(err.message));
}

/**
 * Wrap a client so that a refusal comes out as StoreAuthError, whichever method
 * made the call. A result that is a promise is translated; a result that is the
 * client itself (a chained pipeline) stays wrapped; the pipeline's `exec` is
 * checked per command, because it resolves with the errors instead of throwing.
 */
export function withStoreAuthErrors<T extends object>(target: T, store: StoreName): T {
  const wrap = (obj: object): object => new Proxy(obj, {
    get(inner, prop, receiver) {
      const value: unknown = Reflect.get(inner, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const result: unknown = (value as (...a: unknown[]) => unknown).apply(inner, args);
        if (result === inner) return receiver;
        if (prop === 'pipeline' || prop === 'multi') {
          return result !== null && typeof result === 'object' ? wrap(result) : result;
        }
        if (result instanceof Promise) {
          return result.then(
            (answer: unknown) => {
              if (prop === 'exec' && Array.isArray(answer)) {
                for (const entry of answer) {
                  const refused = Array.isArray(entry) ? asStoreError(entry[0], store) : null;
                  if (refused instanceof StoreAuthError) throw refused;
                }
              }
              return answer;
            },
            (err: unknown) => { throw asStoreError(err, store); },
          );
        }
        return result;
      };
    },
  });
  return wrap(target) as T;
}
