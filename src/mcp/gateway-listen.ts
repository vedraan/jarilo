// ─── Gateway listening: TLS settings and bind address ───────────────
// What the HTTP gateway decides before it listens, kept out of http-server.ts
// because that file starts a server when it is imported.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';

const CERT = 'JARILO_GATEWAY_TLS_CERT';
const KEY = 'JARILO_GATEWAY_TLS_KEY';

export type TlsSettings =
  | { mode: 'off' }
  | { mode: 'on'; options: { cert: Buffer; key: Buffer } }
  | { mode: 'error'; message: string };

/**
 * The certificate and key the two settings name. Both files are read here, once.
 *
 * A message names the variable and the reason's code and nothing else — not the
 * path either: a key pasted where its path belongs would be printed with it.
 */
export function readTlsSettings(env: Record<string, string | undefined>): TlsSettings {
  const certPath = env[CERT] ?? '';
  const keyPath = env[KEY] ?? '';
  if (!certPath && !keyPath) return { mode: 'off' };
  if (!certPath || !keyPath) {
    const [set, missing] = certPath ? [CERT, KEY] : [KEY, CERT];
    return { mode: 'error', message: `${missing} is not set, but ${set} is. Set both to serve HTTPS, or neither.` };
  }

  // Each file is tried on its own first, so that the failure names the right one.
  // What fails only with both together is a key that does not fit the certificate.
  let variable = CERT;
  try {
    const cert = readFileSync(certPath);
    createSecureContext({ cert });
    variable = KEY;
    const key = readFileSync(keyPath);
    createSecureContext({ key });
    createSecureContext({ cert, key });
    return { mode: 'on', options: { cert, key } };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown';
    return { mode: 'error', message: `Cannot serve HTTPS: the file named by ${variable} cannot be used (${code}).` };
  }
}

/** Who can reach an address: this machine, its containers, or other machines. */
export type BindClass = 'loopback' | 'bridge' | 'network';

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

export function classifyBindAddress(
  host: string,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): BindClass {
  const address = host.toLowerCase();
  if (address === 'localhost') return 'loopback';
  const family = isIP(address);
  if (family && LOOPBACK.check(address, family === 6 ? 'ipv6' : 'ipv4')) return 'loopback';
  for (const [name, entries] of Object.entries(interfaces)) {
    // `br-` and twelve hex digits is what Docker names a bridge of its own;
    // `br-lan` and the like are somebody's network.
    if (/^(?:docker|br-[0-9a-f]{12}$)/.test(name) && entries?.some((entry) => entry.address.toLowerCase() === address)) {
      return 'bridge';
    }
  }
  return 'network';
}

/** The setting that says only loopback or a TLS proxy is in front of a plain-HTTP gateway. */
export const PLAIN_HTTP = 'JARILO_GATEWAY_PLAIN_HTTP';
const BEHIND_PROXY = 'behind-proxy';

/**
 * What to say at start about listening on `host`, or null when there is nothing to say.
 *
 * In a container the gateway must listen on 0.0.0.0, which is `network`, though
 * compose publishes the port on loopback. `JARILO_GATEWAY_PLAIN_HTTP=behind-proxy`
 * is the operator saying so: one info line instead of the warning. Any other
 * value leaves the warning as it was.
 */
export function exposureNotice(
  host: string,
  tls: boolean,
  plainHttp: string | undefined,
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>,
): { level: 'info' | 'warn'; message: string } | null {
  if (tls || classifyBindAddress(host, interfaces) !== 'network') return null;
  if ((plainHttp ?? '').trim() === BEHIND_PROXY) {
    return {
      level: 'info',
      message: `gateway listening on ${host} without TLS, as ${PLAIN_HTTP}=${BEHIND_PROXY} says: `
        + 'only loopback or a TLS proxy may be in front of this port.',
    };
  }
  return { level: 'warn', message: exposureWarning(host, tls, interfaces)! };
}

/** What to say at start about listening on `host`, or null when there is nothing to say. */
export function exposureWarning(
  host: string,
  tls: boolean,
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>,
): string | null {
  if (tls || classifyBindAddress(host, interfaces) !== 'network') return null;
  return `gateway listening on ${host} without TLS: the token and every memory cross the network in clear. `
    + `Set ${CERT} and ${KEY}, or put a TLS proxy in front.`;
}

// ─── The gateway's own sweep ────────────────────────────────────────

const SWEEP_DEFAULT_MS = 30 * 60 * 1000;
const SWEEP_CEILING_MS = 24 * 60 * 60 * 1000;
/** The shortest interval. `JARILO_GATEWAY_SWEEP_FLOOR_MS` lowers it for the test suite only. */
const SWEEP_FLOOR_MS = 60 * 1000;

/**
 * `JARILO_GATEWAY_SWEEP_MS`: the time between sweeps. 0 is never; unset or unreadable is
 * 30 minutes; anything else is held to 60 s .. 24 h, and `note` says so. Above 2^31 ms
 * Node fires a timer at once and for ever, and a sweep every few ms is no sweep.
 */
export function sweepSettings(
  raw: string | undefined,
  floorRaw: string | undefined = undefined,
): { ms: number; note?: string } {
  const text = (raw ?? '').trim();
  if (!/^\d+$/.test(text)) return { ms: SWEEP_DEFAULT_MS };
  const wanted = Number(text);
  if (wanted === 0) return { ms: 0 };
  const floor = /^\d+$/.test((floorRaw ?? '').trim()) && Number(floorRaw) > 0 ? Number(floorRaw) : SWEEP_FLOOR_MS;
  const ms = Math.min(Math.max(wanted, floor), SWEEP_CEILING_MS);
  return ms === wanted ? { ms } : { ms, note: `JARILO_GATEWAY_SWEEP_MS=${text} is outside ${floor / 1000} s to 24 h: sweeping every ${ms / 1000} s` };
}

// ─── An existing store and an empty /data ───────────────────────────

/**
 * The store a gateway is pointed at, as a label for what was assumed about it: URL without
 * credentials, and the collection.
 */
export function storeLabel(url: string, collection: string): string {
  let shown = url;
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    shown = parsed.toString();
  } catch {
    shown = url.replace(/\/\/[^/@]*@/, '//');
  }
  return `${shown} ${collection}`;
}

/**
 * Is it said which projects are private? JARILO_PRIVATE_PROJECTS counts when it is set at
 * all (empty means none), or `privateProjects` in $JARILO_HOME/config.json.
 *
 * One exception: the empty list this guard wrote itself on an empty store
 * (`privateProjectsAssumed`, naming that store). It was an assumption about THAT store; at
 * another one it does not count, and the store is asked again. An operator who edits the list
 * (or removes the marker) has made it a declaration.
 */
export function privateProjectsDeclared(env: Record<string, string | undefined>, home: string, store?: string): boolean {
  if (env.JARILO_PRIVATE_PROJECTS !== undefined) return true;
  try {
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as Record<string, unknown> | null;
    if (config === null || typeof config !== 'object' || !('privateProjects' in config)) return false;
    const assumed = config.privateProjectsAssumed as { store?: unknown } | undefined;
    const list = config.privateProjects;
    if (assumed === undefined || (Array.isArray(list) && list.length > 0)) return true;
    return store !== undefined && assumed?.store === store;
  } catch {
    return false;
  }
}

/**
 * A gateway in the image shares whatever store it is pointed at, but not the configuration
 * of the install that filled it: with an empty /data no project is private, and a private
 * project's records would be shown. So, in the image, it will not start on a store that
 * holds records unless something says which projects are private. On an empty store it
 * writes `privateProjects: []` into config.json, so that later starts pass.
 *
 * `count` is the number of records, or null when the store cannot be asked: that refuses too.
 */
export async function guardPrivateProjects(opts: {
  env: Record<string, string | undefined>;
  home: string;
  /** Which store this is: storeLabel(url, collection). */
  store?: string;
  /** `refused`: the store ANSWERED and did not accept the gateway's credentials. */
  count: () => Promise<number | 'refused' | null>;
}): Promise<{ ok: true; wrote: boolean } | { ok: false; message: string }> {
  if (opts.env.JARILO_CONTAINER !== '1') return { ok: true, wrote: false };
  if (privateProjectsDeclared(opts.env, opts.home, opts.store)) return { ok: true, wrote: false };
  const records = await opts.count();
  if (records === 'refused') {
    // Not a missing declaration, and not a store that is down: the cure is a different one, and
    // advising the private-projects declaration here would send the operator to the wrong file.
    return { ok: false, message: 'Refusing to start the gateway: a store answered and REFUSED the credentials this container holds '
      + '(JARILO_QDRANT_API_KEY, JARILO_REDIS_PASSWORD: docker-compose.gateway.yml passes them from the .env of the checkout). '
      + 'On the HOST, in the checkout: run `npm run stores:secure` (it writes .env back from stores.json), then '
      + '`docker compose -f docker-compose.yml -f docker-compose.gateway.yml up -d`.' };
  }
  const ways = 'Say which projects are private, either way: set JARILO_PRIVATE_PROJECTS in gateway.env '
    + '(comma-separated; an empty value means none), or put "privateProjects": [...] in config.json '
    + `in the JARILO_HOME volume (${opts.home}). Copy the declaration of the install that filled the store.`;
  if (records === null) {
    return { ok: false, message: `Refusing to start the gateway: the store cannot be asked whether it already holds records, and nothing says which projects are private. ${ways}` };
  }
  if (records > 0) {
    return { ok: false, message: `Refusing to start the gateway: the store already holds ${records} records, and nothing says which projects are private, so a private project's records would be shown. ${ways}` };
  }
  try {
    mkdirSync(opts.home, { recursive: true });
    const path = join(opts.home, 'config.json');
    let config: Record<string, unknown> = {};
    if (existsSync(path)) config = (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null) ?? {};
    const tmp = `${path}.${process.pid}.tmp`;
    const assumed = opts.store === undefined ? {} : { privateProjectsAssumed: { store: opts.store, note: 'written by the gateway on an empty store; edit privateProjects, or delete this, to make it your declaration' } };
    writeFileSync(tmp, `${JSON.stringify({ ...config, privateProjects: [], ...assumed }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'error';
    return { ok: false, message: `Refusing to start the gateway: the store is empty, but config.json in ${opts.home} cannot be written (${code}). ${ways}` };
  }
  return { ok: true, wrote: true };
}
