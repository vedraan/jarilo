// ─── Gateway listening: TLS settings and bind address ───────────────
// What the HTTP gateway decides before it listens, kept out of http-server.ts
// because that file starts a server when it is imported.

import { readFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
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
