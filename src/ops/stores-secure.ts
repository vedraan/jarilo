// ─── npm run stores:secure ──────────────────────────────────────────
// Gives Qdrant and Redis passwords. On Docker Desktop a loopback port is no
// boundary (every container reaches it through host.docker.internal), so the
// stores carry credentials of their own.
//
//   npm run stores:secure               make both secrets when they do not exist
//   npm run stores:secure -- --rotate   make new ones
//   --dotenv <path>                   a compose `.env` other than the checkout's
//   --no-backup-check                   with --rotate: do not insist on a recent backup
//
// It writes two files, both WHOLE and mode 0600, and prints no value:
//
//   <checkout>/.env          what `docker compose` hands the containers (other
//                            lines are kept byte for byte, COMPOSE_FILE for one)
//   $JARILO_HOME/stores.json what this machine's code sends (src/store-credentials.ts)
//
// It starts and stops nothing. After it: `npm run backup`, `docker compose up -d`,
// then restart open Claude Code sessions and a running gateway.
//
// Run again, nothing changes. Where `.env` and stores.json disagree, `.env` wins:
// it is what the containers were (or will be) started with.
//
// A value already in `.env` is held to the same rule as one made here, BEFORE
// anything is written: a quote, a `$`, a `#` or a space would be read by compose
// as something else, and the containers would start with a secret nobody sent.
//
// The code already sends a password before the containers are recreated, and that
// works: Qdrant ignores a key it was not configured with, and Redis answers AUTH
// without a password configured with an error the client tolerates.
//
// ROTATION is the dangerous one: the new secrets are written while the containers
// still run with the old ones, so from that moment every new process is refused
// until the stores are recreated. So `--rotate` first asks that the stores answer
// to the CURRENT secrets and that the newest verified backup is under an hour old
// (a rotation that goes wrong is restored from it), and says to recreate NOW.

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../is-main.js';
import { probeRedis, SECRET_PATTERN, SECRET_RULE, storesFile } from '../store-credentials.js';

const USAGE = 'usage: stores:secure [--rotate [--no-backup-check]] [--dotenv <path>]';

const ENV_KEYS = { qdrant: 'JARILO_QDRANT_API_KEY', redis: 'JARILO_REDIS_PASSWORD' } as const;
const FILE_KEYS = { qdrant: 'qdrantApiKey', redis: 'redisPassword' } as const;
type Store = 'qdrant' | 'redis';

/** How recent the newest verified backup must be for a rotation. */
const BACKUP_MAX_AGE_MS = 3_600_000;

export interface SecureOptions {
  rotate?: boolean;
  /** The compose `.env`. Default: the checkout's. */
  envFile?: string;
  /** stores.json. Default: `$JARILO_HOME/stores.json`. */
  storesFile?: string;
  /** Secret generator, for a test that needs the same ones twice. */
  generate?: () => string;
}

export interface SecureResult {
  /** Which files were written (never their contents). */
  written: Array<'.env' | 'stores.json'>;
  /** Which secrets are new. */
  created: Store[];
}

export function repoEnvFile(): string {
  return join(fileURLToPath(new URL('../..', import.meta.url)), '.env');
}

function newSecret(): string {
  return randomBytes(24).toString('hex');
}

// ── .env, edited line by line so that what does not change stays as it was ──

const keyLine = (key: string) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=(.*?)\\r?$`);

/** The raw value of the LAST line for a key (the one compose uses), or undefined. Empty is unset. */
function envRaw(lines: string[], key: string): string | undefined {
  let found: string | undefined;
  for (const line of lines) {
    const match = keyLine(key).exec(line);
    if (match) found = match[1].replace(/\r$/, '').trim();
  }
  return found === '' ? undefined : found;
}

/** Replace the last line for a key, or append one; every other byte stays. */
function withEnvValue(lines: string[], key: string, value: string): string[] {
  const out = [...lines];
  const crlf = (out[0] ?? '').endsWith('\r');
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (keyLine(key).test(out[i])) {
      out[i] = `${key}=${value}${out[i].endsWith('\r') ? '\r' : ''}`;
      return out;
    }
  }
  const line = `${key}=${value}${crlf ? '\r' : ''}`;
  if (out.length === 0) return [line, ''];
  if (out[out.length - 1] === '') out.splice(out.length - 1, 0, line);
  else out.push(line);
  return out;
}

/** Write a file whole, mode 0600, through a symlink, and never leave a temporary one with secrets in it. */
export function writeWhole(path: string, content: string): void {
  const target = existsSync(path) && lstatSync(path).isSymbolicLink() ? realpathSync(path) : path;
  const temp = join(dirname(target), `.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(temp, content, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, target);
  } catch (err) {
    try { unlinkSync(temp); } catch { /* it was never made, or is gone */ }
    throw err;
  }
}

function readFileLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n') : [];
}

function readStores(path: string, rotate: boolean | undefined): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    // Overwriting what cannot be read would throw away something the operator may want.
    if (!rotate) throw new Error('stores.json cannot be read as JSON; fix or remove it, or run with --rotate to replace it');
    return {};
  }
}

/** The secrets as they stand now: `.env` first, then stores.json. Each held to the rule, by name. */
function currentSecrets(envLines: string[], file: Record<string, unknown>): Partial<Record<Store, string>> {
  const out: Partial<Record<Store, string>> = {};
  for (const store of ['qdrant', 'redis'] as const) {
    const fromEnv = envRaw(envLines, ENV_KEYS[store]);
    if (fromEnv !== undefined && !SECRET_PATTERN.test(fromEnv)) {
      throw new Error(`${ENV_KEYS[store]} in .env holds a value that cannot be used (${SECRET_RULE}); `
        + 'nothing was written. Remove that line, or replace the value with one of that kind.');
    }
    const raw = file[FILE_KEYS[store]];
    const fromFile = raw === undefined || raw === null || raw === '' ? undefined : raw;
    if (fromFile !== undefined && (typeof fromFile !== 'string' || !SECRET_PATTERN.test(fromFile))) {
      throw new Error(`${FILE_KEYS[store]} in stores.json holds a value that cannot be used (${SECRET_RULE}); nothing was written. `
        + 'Remove that entry, or run with --rotate.');
    }
    const value = fromEnv ?? (fromFile as string | undefined);
    if (value !== undefined) out[store] = value;
  }
  return out;
}

export function secureStores(options: SecureOptions = {}): SecureResult {
  const envPath = options.envFile ?? repoEnvFile();
  const jsonPath = options.storesFile ?? storesFile();
  const generate = options.generate ?? newSecret;

  const envLines = readFileLines(envPath);
  const file = readStores(jsonPath, options.rotate);
  // Everything is checked before anything is written. Under --rotate the values being replaced
  // need not be usable, so a rotation is also the way out of an unusable one.
  const existing = options.rotate ? {} : currentSecrets(envLines, file);

  const created: Store[] = [];
  const secrets = {} as Record<Store, string>;
  for (const store of ['qdrant', 'redis'] as const) {
    if (existing[store] === undefined) created.push(store);
    secrets[store] = existing[store] ?? generate();
    if (!SECRET_PATTERN.test(secrets[store])) throw new Error('the generated secret does not fit the rule; this is a bug');
  }

  const written: Array<'.env' | 'stores.json'> = [];

  // stores.json first. If the second write failed, the code would send a password to stores that
  // have none (which works) and not the other way round.
  const jsonText = `${JSON.stringify({ ...file, [FILE_KEYS.qdrant]: secrets.qdrant, [FILE_KEYS.redis]: secrets.redis }, null, 2)}\n`;
  const jsonCurrent = existsSync(jsonPath) ? readFileSync(jsonPath, 'utf8') : null;
  if (jsonCurrent !== jsonText || (lstatSync(jsonPath).mode & 0o777) !== 0o600) {
    mkdirSync(dirname(jsonPath), { recursive: true, mode: 0o700 });
    writeWhole(jsonPath, jsonText);
    written.push('stores.json');
  }

  let nextLines = envLines;
  for (const store of ['qdrant', 'redis'] as const) {
    if (envRaw(nextLines, ENV_KEYS[store]) !== secrets[store]) nextLines = withEnvValue(nextLines, ENV_KEYS[store], secrets[store]);
  }
  const envText = nextLines.join('\n');
  const envCurrent = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null;
  if (envCurrent !== envText) {
    writeWhole(envPath, envText);
    written.push('.env');
  } else if ((lstatSync(envPath).mode & 0o777) !== 0o600) {
    chmodSync(envPath, 0o600);
    written.push('.env');
  }

  return { written, created };
}

// ── rotation: only when it can be undone, and the stores are in step ──

export interface RotationCheck {
  envFile?: string;
  storesFile?: string;
  qdrantUrl?: string;
  redisUrl?: string;
  /** `$JARILO_HOME/backups`. */
  backupsDir?: string;
  now?: number;
  skipBackupCheck?: boolean;
}

/** Why a rotation must not go ahead now, or null. Reads only; sends the CURRENT secrets, prints nothing. */
export async function rotationRefusal(options: RotationCheck = {}): Promise<string | null> {
  const envLines = readFileLines(options.envFile ?? repoEnvFile());
  const current = currentSecrets(envLines, readStores(options.storesFile ?? storesFile(), false));
  if (current.qdrant === undefined && current.redis === undefined) return null; // nothing to rotate: first-time setup

  const problems: string[] = [];
  const qdrantUrl = options.qdrantUrl ?? process.env.QDRANT_URL ?? 'http://localhost:6333';
  try {
    // Sent deliberately with explicit credentials: the CURRENT ones from .env, not the process's own.
    const res = await fetch(`${qdrantUrl}/collections`, {
      headers: current.qdrant ? { 'api-key': current.qdrant } : {},
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) problems.push(`Qdrant answered HTTP ${res.status} to the CURRENT key`);
  } catch {
    problems.push('Qdrant does not answer');
  }
  const redisUrl = options.redisUrl ?? process.env.REDIS_URL ?? 'redis://localhost:6379';
  try {
    const answer = await probeRedis(current.redis ? { password: current.redis } : {}, redisUrl);
    if (answer === 'refused') problems.push('Redis refuses the CURRENT password');
    else if (answer === 'down') problems.push('Redis does not answer');
  } catch {
    problems.push('Redis does not answer');
  }
  if (problems.length) {
    return `the stores must answer to the CURRENT secrets first (${problems.join('; ')}). `
      + 'Start or recreate them with `docker compose up -d`, then try again.';
  }

  if (!options.skipBackupCheck) {
    const dir = options.backupsDir ?? join(process.env.JARILO_HOME || join(homedir(), '.jarilo'), 'backups');
    const now = options.now ?? Date.now();
    let newest = 0;
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        try {
          const manifest = JSON.parse(readFileSync(join(dir, name, 'manifest.json'), 'utf8')) as { verifiedAt?: unknown };
          const at = typeof manifest.verifiedAt === 'string' ? Date.parse(manifest.verifiedAt) : NaN;
          if (Number.isFinite(at) && at > newest) newest = at;
        } catch {
          // Not a backup directory, or one that was never finished.
        }
      }
    }
    if (newest === 0 || now - newest > BACKUP_MAX_AGE_MS) {
      return (newest === 0 ? 'there is no verified backup' : 'the newest verified backup is older than an hour')
        + '. Run `npm run backup` first: a rotation that goes wrong is restored from it. '
        + '(`--no-backup-check` skips this.)';
    }
  }
  return null;
}

async function main(argv: string[]): Promise<number> {
  const options: SecureOptions = {};
  let skipBackupCheck = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--rotate') options.rotate = true;
    else if (argv[i] === '--no-backup-check') skipBackupCheck = true;
    else if (argv[i] === '--dotenv' && i + 1 < argv.length) options.envFile = argv[++i];
    else {
      console.error(USAGE);
      return 2;
    }
  }
  if (skipBackupCheck && !options.rotate) {
    console.error(USAGE);
    return 2;
  }

  let result: SecureResult;
  try {
    if (options.rotate) {
      const refusal = await rotationRefusal({ envFile: options.envFile, skipBackupCheck });
      if (refusal) {
        console.error(`stores:secure --rotate: refused, and nothing was changed: ${refusal}`);
        return 1;
      }
    }
    result = secureStores(options);
  } catch (err) {
    console.error(`stores:secure: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (result.written.length === 0) {
    console.log('Both stores already have credentials, in .env and in stores.json. Nothing changed.');
    return 0;
  }
  console.log(`Wrote ${result.written.join(' and ')} (mode 600).`
    + (result.created.length ? ` New secrets: ${result.created.join(', ')}.` : ''));
  console.log('Nothing was started or stopped, and no value is printed.');
  // The gateway container is part of the stack where gateway.env stands beside .env: its recreate
  // needs BOTH compose files, or `up -d` leaves the gateway out and running with the old secrets.
  const withGateway = existsSync(join(dirname(options.envFile ?? repoEnvFile()), 'gateway.env'));
  const gatewayUp = '     with the gateway container: docker compose -f docker-compose.yml -f docker-compose.gateway.yml up -d';
  if (options.rotate) {
    console.log('The stores still run with the OLD secrets, so every new process is refused until they are recreated:');
    console.log('  1. docker compose up -d        (recreate NOW; the data is in volumes)');
    if (withGateway) console.log(gatewayUp);
    console.log('  2. restart open Claude Code sessions and a running gateway');
    console.log('(A verified backup under an hour old was checked before this ran; if the recreate goes wrong, restore from it.)');
    return 0;
  }
  console.log('To put the passwords on the stores:');
  console.log('  1. npm run backup');
  console.log('  2. docker compose up -d        (recreates Qdrant and Redis; the data is in volumes)');
  if (withGateway) console.log(gatewayUp);
  console.log('  3. restart open Claude Code sessions and a running gateway: a process that started before');
  console.log('     holds the old view and will say so instead of showing an empty memory.');
  console.log('Until step 2 the stores have no password and the code already sends one: that works.');
  return 0;
}

if (isMain(import.meta.url)) process.exit(await main(process.argv.slice(2)));
