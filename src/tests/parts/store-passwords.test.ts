// A test part (rules: see version.test.ts). Passwords on Qdrant and Redis (T110).
//
// Needs no Docker: the stores are stood in for by a small HTTP server and a small
// RESP server in this process, which is also how "a store that refuses" and "a
// store with no password" can be had on demand. The real thing — containers
// reaching host.docker.internal, a recreate, a restore drill — is the opt-in
// script src/tests/secure-stores.test.ts.

import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingHttpHeaders } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { QdrantClient } from '@qdrant/js-client-rest';
import { Redis } from 'ioredis';
import { guardPrivateProjects } from '../../mcp/gateway-listen.js';
import { checkStoreAccess, GATEWAY_COMPOSE_UP } from '../../ops/doctor.js';
import { secureStores, writeWhole } from '../../ops/stores-secure.js';
import {
  asStoreError, forgetStoreCredentials, isStoreAuthError, qdrantClientOptions, qdrantFetch, qdrantHeaders,
  probeRedis, readStoresFile, redisAuthOptions, redisConnectionOf, redisUrlHasPassword, StoreAuthError, StoreCredentialsError, storeCredentials, withStoreAuthErrors,
} from '../../store-credentials.js';
import type { TestKit } from '../pipeline.test.js';

const ROOT = new URL('../../../', import.meta.url).pathname.replace(/\/$/, '');
const SECURE = join(ROOT, 'dist/ops/stores-secure.js');
const EXTRACTOR = join(ROOT, 'dist/pipeline/extract.js');
const COMPOSE = join(ROOT, 'docker-compose.yml');

// Invented secrets: nothing here is a real credential.
const QKEY = 'example-qdrant-key-0123456789abcdef';
const RPASS = 'example-redis-pass-0123456789abcdef';

/** A vector store that wants `key` (or nothing, when key is null). Records every request's headers. */
async function qdrantStub(key: string | null): Promise<{ url: string; seen: IncomingHttpHeaders[]; close: () => Promise<void> }> {
  const seen: IncomingHttpHeaders[] = [];
  const server = createHttpServer((req, res) => {
    seen.push({ ...req.headers });
    if (key !== null && req.headers['api-key'] !== key) {
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"status":{"error":"Must provide an API key or an Authorization bearer token"}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(req.url === '/' ? '{"title":"qdrant","version":"1.17.1"}' : '{"result":{"collections":[]},"status":"ok"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** What a Redis answers to the few commands a client sends, with the password the real one would want. */
async function redisStub(password: string | null): Promise<{ url: string; commands: string[][]; close: () => Promise<void> }> {
  const commands: string[][] = [];
  const sockets = new Set<import('node:net').Socket>();
  const server: NetServer = createNetServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let authed = password === null;
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        // One RESP array of bulk strings: *N\r\n($len\r\nvalue\r\n)xN
        const head = /^\*(\d+)\r\n/.exec(buffer);
        if (!head) return;
        let at = head[0].length;
        const parts: string[] = [];
        for (let i = 0; i < Number(head[1]); i += 1) {
          const len = /^\$(\d+)\r\n/.exec(buffer.slice(at));
          if (!len) return;
          const start = at + len[0].length;
          if (buffer.length < start + Number(len[1]) + 2) return;
          parts.push(buffer.slice(start, start + Number(len[1])));
          at = start + Number(len[1]) + 2;
        }
        buffer = buffer.slice(at);
        commands.push(parts);
        const name = (parts[0] ?? '').toUpperCase();
        if (name === 'AUTH') {
          if (password === null) {
            socket.write('-ERR AUTH <password> called without any password configured for the default user. Are you sure your configuration is correct?\r\n');
          } else if (parts[parts.length - 1] === password) {
            authed = true;
            socket.write('+OK\r\n');
          } else {
            socket.write('-WRONGPASS invalid username-password pair or user is disabled.\r\n');
          }
        } else if (!authed) {
          socket.write('-NOAUTH Authentication required.\r\n');
        } else if (name === 'INFO') {
          const info = 'redis_version:7.4.8\r\nloading:0\r\n';
          socket.write(`$${info.length}\r\n${info}\r\n`);
        } else if (name === 'PING') {
          socket.write('+PONG\r\n');
        } else {
          socket.write('+OK\r\n');
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `redis://127.0.0.1:${(server.address() as AddressInfo).port}`,
    commands,
    close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }),
  };
}

function run(args: string[], env: Record<string, string | undefined>, cwd = ROOT): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('node', args, { cwd, env: { ...process.env, ...env } as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, out }); });
  });
}

/** Does this source contact a store without getting its credentials from the one place? */
export function bypassesCredentials(source: string, isPart: boolean): boolean {
  const gives = /store-credentials|suite-credentials/.test(source);
  // A client made with its credentials: every `new QdrantClient(` is followed by the options.
  const bareQdrant = /new\s+QdrantClient\s*\((?!\s*qdrantClientOptions\()/.test(source);
  // A Redis connection that is made WITHOUT credentials on purpose (the doctor's access check) says so.
  const bareRedis = !/redisAuthOptions/.test(source)
    && [...source.matchAll(/new\s+Redis\s*\(/g)].some((m) => !/deliberately without credentials/.test(source.slice(Math.max(0, (m.index ?? 0) - 240), m.index)));
  if (isPart) return bareQdrant || bareRedis;
  // A file that only NAMES the URL (a label, a log line) contacts nothing; one that asks it with fetch does.
  // (Sending explicit credentials of its own, as the rotation check does with the CURRENT secrets, says so.)
  const fetches = /\bfetch\([^)\n]*(QDRANT_URL|qdrantUrl)/.test(source)
    && !/qdrantFetch|authedFetch|qdrantHeaders|suiteQdrantHeaders|deliberately with explicit credentials/.test(source);
  return bareQdrant || bareRedis || fetches || (/localhost:(6333|6379)\b/.test(source) && !gives);
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|mjs|cjs|sh)$/.test(name)) out.push(path);
  }
  return out;
}

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[store-passwords] Qdrant and Redis take passwords: one place, every connection, and what a refusal says');
  const assert = kit.assert;

  const saved = {
    q: process.env.JARILO_QDRANT_API_KEY, r: process.env.JARILO_REDIS_PASSWORD, home: process.env.JARILO_HOME, url: process.env.REDIS_URL,
  };
  const restore = () => {
    for (const [key, value] of [['JARILO_QDRANT_API_KEY', saved.q], ['JARILO_REDIS_PASSWORD', saved.r], ['JARILO_HOME', saved.home], ['REDIS_URL', saved.url]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    forgetStoreCredentials();
  };
  const base = mkdtempSync(join(tmpdir(), 'jarilo-storepw-'));
  const homeWith = (name: string, file?: unknown, mode = 0o600): string => {
    const dir = join(base, name);
    mkdirSync(dir, { recursive: true });
    if (file !== undefined) {
      const path = join(dir, 'stores.json');
      writeFileSync(path, typeof file === 'string' ? file : JSON.stringify(file));
      chmodSync(path, mode);
    }
    return dir;
  };
  const resolveWith = (home: string, env: { q?: string; r?: string } = {}) => {
    process.env.JARILO_HOME = home;
    if (env.q === undefined) delete process.env.JARILO_QDRANT_API_KEY; else process.env.JARILO_QDRANT_API_KEY = env.q;
    if (env.r === undefined) delete process.env.JARILO_REDIS_PASSWORD; else process.env.JARILO_REDIS_PASSWORD = env.r;
    forgetStoreCredentials();
    return storeCredentials();
  };
  const throws = (fn: () => unknown): string => {
    try { fn(); return ''; } catch (err) { return err instanceof Error ? err.message : String(err); }
  };

  try {
    // ── 1. the one place: environment, else stores.json (0600), else none ──
    {
      const file = { qdrantApiKey: 'file-qdrant-key-aaaa', redisPassword: 'file-redis-pass-aaaa' };
      assert(Object.keys(resolveWith(homeWith('none'))).length === 0, 'no environment and no stores.json: no credentials, as before');
      const fromFile = resolveWith(homeWith('file', file));
      assert(fromFile.qdrantApiKey === file.qdrantApiKey && fromFile.redisPassword === file.redisPassword,
        'stores.json is read when the environment has nothing');
      const mixed = resolveWith(homeWith('file-mixed', file), { q: QKEY });
      assert(mixed.qdrantApiKey === QKEY && mixed.redisPassword === file.redisPassword,
        'the environment wins per value; the file fills in the other');
      assert(resolveWith(homeWith('file-empty-env', file), { q: '', r: '' }).qdrantApiKey === file.qdrantApiKey,
        'an EMPTY environment variable is no value (compose passes empty ones)');

      const open = homeWith('file-open', file, 0o644);
      const refusal = throws(() => resolveWith(open));
      assert(refusal.includes('stores.json') && /group or others/.test(refusal) && refusal.includes('644')
        && !refusal.includes(file.qdrantApiKey) && !refusal.includes(file.redisPassword),
        `a stores.json that others can read is refused, with the reason and without a value (${JSON.stringify(refusal.slice(0, 90))})`);
      assert(/group or others/.test(throws(() => resolveWith(homeWith('file-040', file, 0o640)))),
        'group-readable is refused too');
      let unusable: unknown;
      try { resolveWith(open); } catch (err) { unusable = err; }
      assert(unusable instanceof StoreCredentialsError && isStoreAuthError(unusable) && (unusable as Error).name === 'StoreAuthError'
        && /^Store credentials unusable:/.test((unusable as Error).message),
        'an unusable credentials file is reported in the same category as a refusal: the cure is the same command');
      const envOnly = resolveWith(open, { q: QKEY, r: RPASS });
      assert(envOnly.qdrantApiKey === QKEY && envOnly.redisPassword === RPASS,
        'with both values in the environment the file is not even opened');

      const broken = throws(() => resolveWith(homeWith('file-broken', '{"qdrantApiKey": "' + QKEY)));
      assert(/not readable JSON/.test(broken) && !broken.includes(QKEY),
        'a stores.json that is not JSON is an error, never "no password", and says nothing of its content');
      const spaced = throws(() => resolveWith(homeWith('file-spaced', { qdrantApiKey: `${QKEY} with a space` })));
      assert(/not a usable secret/.test(spaced) && !spaced.includes(QKEY), 'a value with a space is refused without being printed');
      assert(/must be a JSON object/.test(throws(() => resolveWith(homeWith('file-array', '[1]')))), 'a stores.json that is not an object is refused');

      // The first resolution stands for the life of the process: an old process stays old.
      const stayHome = homeWith('stay', { qdrantApiKey: 'first-key-first-key', redisPassword: 'first-pass-first-pass' });
      resolveWith(stayHome);
      writeFileSync(join(stayHome, 'stores.json'), JSON.stringify({ qdrantApiKey: 'second-key-second', redisPassword: 'second-pass-second' }), { mode: 0o600 });
      assert(storeCredentials().qdrantApiKey === 'first-key-first-key',
        'a process that resolved its credentials keeps them when the file changes (it must be restarted, and says so)');
      assert(readStoresFile(join(stayHome, 'stores.json')).qdrantApiKey === 'second-key-second', 'a fresh read sees the new file');
    }

    // ── 2. Qdrant: the key goes on every request, and a refusal is said as one ──
    {
      resolveWith(homeWith('q-none'));
      assert(Object.keys(qdrantHeaders()).length === 0 && qdrantClientOptions('http://x:1').headers === undefined,
        'no key: no header, nothing sent');
      resolveWith(homeWith('q-key'), { q: QKEY });
      assert(qdrantHeaders({ a: 'b' })['api-key'] === QKEY && qdrantHeaders({ a: 'b' }).a === 'b' && qdrantClientOptions('http://x:1').headers?.['api-key'] === QKEY,
        'with a key every helper carries it, extra headers kept');

      const secured = await qdrantStub(QKEY);
      try {
        const warned: string[] = [];
        const warn = console.warn;
        console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')); };
        let client: QdrantClient;
        try {
          client = withStoreAuthErrors(new QdrantClient(qdrantClientOptions(secured.url)), 'qdrant');
          const listed = await client.getCollections();
          await new Promise((resolve) => setTimeout(resolve, 100));
          assert(Array.isArray(listed.collections), 'a client built from the options is let in by a store that wants the key');
          assert(!warned.some((line) => /unsecure|insecure/i.test(line)), 'and does not print the client library\'s warning about a key over http');
        } finally {
          console.warn = warn;
        }
        assert((await qdrantFetch(`${secured.url}/collections`)).status === 200, 'qdrantFetch carries the key');
        assert(secured.seen.every((headers) => headers['api-key'] === QKEY), 'every request the stub saw carried the key');

        resolveWith(homeWith('q-old'));
        const quiet = console.warn;
        console.warn = () => undefined; // the client library says it could not read the version
        const old = withStoreAuthErrors(new QdrantClient(qdrantClientOptions(secured.url)), 'qdrant');
        let caught: unknown;
        try { await old.getCollections(); } catch (err) { caught = err; }
        await new Promise((resolve) => setTimeout(resolve, 100));
        console.warn = quiet;
        const text = caught instanceof Error ? caught.message : '';
        assert(caught instanceof StoreAuthError && isStoreAuthError(caught) && /restart/.test(text) && /stores:secure/.test(text)
          && !text.includes(QKEY) && text.startsWith('Store credentials refused:'),
          `a process without the key gets a StoreAuthError that says to restart it, not an empty answer (${JSON.stringify(text.slice(0, 70))})`);
        const order = [text.indexOf('docker compose up -d'), text.indexOf('restart it'), text.indexOf('npm run stores:secure')];
        assert(order[0] > 0 && order[0] < order[1] && order[1] < order[2],
          'the refusal names the cures in order: recreate the stores if the secrets were just changed, restart an old process, run stores:secure if stores.json is gone');
        assert(asStoreError(new Error('socket hang up'), 'qdrant') instanceof Error && !(asStoreError(new Error('x'), 'qdrant') instanceof StoreAuthError),
          'an error that is not a refusal passes through unchanged');
      } finally {
        await secured.close();
      }

      const open = await qdrantStub(null);
      try {
        resolveWith(homeWith('q-sends'), { q: QKEY });
        assert((await qdrantFetch(`${open.url}/collections`)).status === 200,
          'a key sent to a store that has none is ignored: between writing the files and recreating the container, everything works');
      } finally {
        await open.close();
      }
    }

    // ── 3. Redis: the password, a URL password that wins, and a server that rejects AUTH ──
    {
      assert(redisUrlHasPassword('redis://:urlpass@h:1') && redisUrlHasPassword('redis://u:urlpass@h:1') && !redisUrlHasPassword('redis://h:1') && !redisUrlHasPassword('not a url'),
        'a password inside REDIS_URL is recognised');
      resolveWith(homeWith('r-env'), { r: RPASS });
      assert(redisAuthOptions('redis://h:1').password === RPASS && redisAuthOptions('redis://:urlpass@h:1').password === undefined,
        'the configured password is used, except where the URL carries its own, which wins');
      resolveWith(homeWith('r-none'));
      assert(redisAuthOptions('redis://h:1').password === undefined, 'no password configured: none sent');

      const secured = await redisStub(RPASS);
      const bare = await redisStub(null);
      const clients: Redis[] = [];
      const connect = (url: string, extra: { password?: string }) => {
        const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null, ...extra });
        redis.on('error', () => undefined);
        clients.push(redis);
        return withStoreAuthErrors(redis, 'redis');
      };
      const warn = console.warn;
      console.warn = () => undefined; // ioredis says "no password is set" when it is sent one anyway
      try {
        resolveWith(homeWith('r-ok'), { r: RPASS });
        const ok = connect(secured.url, redisAuthOptions(secured.url));
        assert((await ok.ping()) === 'PONG', 'a client with the password is let in');
        assert(secured.commands.some((c) => c[0].toUpperCase() === 'AUTH' && c[c.length - 1] === RPASS), 'it authenticated with the configured password');

        const old = connect(secured.url, {});
        let caught: unknown;
        try { await old.ping(); } catch (err) { caught = err; }
        assert(caught instanceof StoreAuthError && /restart/.test((caught as Error).message) && !(caught as Error).message.includes(RPASS),
          'a client with none gets a StoreAuthError that says to restart it');

        const wrong = connect(secured.url, { password: 'not-the-password-0000' });
        let wrongCaught: unknown;
        try { await wrong.ping(); } catch (err) { wrongCaught = err; }
        assert(wrongCaught instanceof StoreAuthError, 'a wrong password is a refusal too (WRONGPASS)');

        const piped = connect(secured.url, {});
        let pipeCaught: unknown;
        try { await piped.pipeline().set('k', 'v').exec(); } catch (err) { pipeCaught = err; }
        assert(pipeCaught instanceof StoreAuthError, 'and so is a pipeline, whose errors come back inside its result');

        // Before the container is recreated: the server has no password, the client already sends one.
        const early = connect(bare.url, redisAuthOptions(bare.url));
        assert((await early.ping()) === 'PONG' && bare.commands.some((c) => c[0].toUpperCase() === 'AUTH'),
          'a server with NO password rejects AUTH, and the client works anyway');
      } finally {
        console.warn = warn;
        for (const redis of clients) redis.disconnect();
        await secured.close();
        await bare.close();
      }
    }

    // ── 4. npm run stores:secure ──
    {
      const dir = join(base, 'secure');
      mkdirSync(dir, { recursive: true });
      const env = join(dir, '.env');
      writeFileSync(env, '# local\nCOMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml\nOTHER=keep me\n');
      const json = join(dir, 'home', 'stores.json');
      mkdirSync(join(dir, 'home'));
      const cli = (extra: string[] = []) => run([SECURE, '--dotenv', env, ...extra], { JARILO_HOME: join(dir, 'home'), JARILO_QDRANT_API_KEY: undefined, JARILO_REDIS_PASSWORD: undefined });

      const first = await cli();
      const envText = readFileSync(env, 'utf8');
      const stored = JSON.parse(readFileSync(json, 'utf8')) as { qdrantApiKey: string; redisPassword: string };
      assert(first.status === 0 && /JARILO_QDRANT_API_KEY=\S{32,}/.test(envText) && /JARILO_REDIS_PASSWORD=\S{32,}/.test(envText)
        && stored.qdrantApiKey.length >= 32 && stored.redisPassword.length >= 32 && stored.qdrantApiKey !== stored.redisPassword,
        'it makes both secrets and writes them to .env and stores.json');
      assert(envText.includes('# local\nCOMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml\nOTHER=keep me\n'), 'other lines of .env are kept');
      assert((statSync(env).mode & 0o777) === 0o600 && (statSync(json).mode & 0o777) === 0o600, 'both files are mode 0600');
      assert(envText.includes(`JARILO_QDRANT_API_KEY=${stored.qdrantApiKey}`) && envText.includes(`JARILO_REDIS_PASSWORD=${stored.redisPassword}`),
        'the two files say the same');
      assert(!first.out.includes(stored.qdrantApiKey) && !first.out.includes(stored.redisPassword), 'no value is printed');
      assert(/npm run backup/.test(first.out) && /docker compose up -d/.test(first.out) && /restart open Claude Code sessions/.test(first.out) && /gateway/.test(first.out),
        'it says what to run: backup, docker compose up -d, restart sessions and the gateway');
      assert(readdirSync(dir).every((name) => !name.endsWith('.tmp')) && readdirSync(join(dir, 'home')).every((name) => !name.endsWith('.tmp')),
        'no temporary file is left behind');

      const before = [statSync(env).mtimeMs, statSync(json).mtimeMs, readFileSync(env, 'utf8'), readFileSync(json, 'utf8')];
      const again = await cli();
      assert(again.status === 0 && statSync(env).mtimeMs === before[0] && statSync(json).mtimeMs === before[1]
        && readFileSync(env, 'utf8') === before[2] && readFileSync(json, 'utf8') === before[3] && /Nothing changed/.test(again.out),
        'run again: nothing changes');

      // stores.json lost: it is restored from .env, with the same values.
      writeFileSync(json, '{}\n', { mode: 0o600 });
      await cli();
      assert((JSON.parse(readFileSync(json, 'utf8')) as typeof stored).qdrantApiKey === stored.qdrantApiKey && readFileSync(env, 'utf8') === before[2],
        'a stores.json that lost its values is restored from .env; .env wins');

      // ── rotation: only when the stores answer to the CURRENT secrets and a verified backup is fresh ──
      const backups = join(dir, 'home', 'backups');
      const backup = (name: string, at: number | null) => {
        mkdirSync(join(backups, name), { recursive: true });
        writeFileSync(join(backups, name, 'manifest.json'), JSON.stringify(at === null ? {} : { verifiedAt: new Date(at).toISOString() }));
      };
      const stubsFor = async (qdrantKey: string, redisPass: string) => ({ q: await qdrantStub(qdrantKey), r: await redisStub(redisPass) });
      const rotateWith = (stubs: { q: { url: string }; r: { url: string } }, extra: string[] = []) =>
        run([SECURE, '--dotenv', env, '--rotate', ...extra], { JARILO_HOME: join(dir, 'home'), QDRANT_URL: stubs.q.url, REDIS_URL: stubs.r.url, JARILO_QDRANT_API_KEY: undefined, JARILO_REDIS_PASSWORD: undefined });
      const snapshot = () => `${readFileSync(env, 'utf8')}\n${readFileSync(json, 'utf8')}`;

      let stubs = await stubsFor(stored.qdrantApiKey, stored.redisPassword);
      try {
        const frozen = snapshot();
        const noBackup = await rotateWith(stubs);
        assert(noBackup.status === 1 && /no verified backup/.test(noBackup.out) && /npm run backup/.test(noBackup.out) && snapshot() === frozen,
          '--rotate with no verified backup refuses, says to run npm run backup first, and changes nothing');
        backup('2026-01-01T00-00-00Z', Date.now() - 2 * 3_600_000);
        backup('2026-01-02T00-00-00Z', null);
        const stale = await rotateWith(stubs);
        assert(stale.status === 1 && /older than an hour/.test(stale.out) && snapshot() === frozen,
          'a backup older than an hour, or one never verified, does not count');
        const overridden = await rotateWith(stubs, ['--no-backup-check']);
        const overriddenNow = JSON.parse(readFileSync(json, 'utf8')) as typeof stored;
        assert(overridden.status === 0 && overriddenNow.qdrantApiKey !== stored.qdrantApiKey, '--no-backup-check overrides the backup, and only that');
      } finally {
        await stubs.q.close(); await stubs.r.close();
      }
      const current = JSON.parse(readFileSync(json, 'utf8')) as typeof stored;
      // The stores must answer to the CURRENT secrets: these two still hold the old ones.
      stubs = await stubsFor(stored.qdrantApiKey, stored.redisPassword);
      try {
        backup('2026-01-03T00-00-00Z', Date.now() - 60_000);
        const frozen = snapshot();
        const outOfStep = await rotateWith(stubs);
        assert(outOfStep.status === 1 && /CURRENT/.test(outOfStep.out) && /Qdrant/.test(outOfStep.out) && /Redis/.test(outOfStep.out)
          && /docker compose up -d/.test(outOfStep.out) && snapshot() === frozen,
          '--rotate when the stores do not accept the current secrets (the containers are not in step) refuses, and says to recreate them');
      } finally {
        await stubs.q.close(); await stubs.r.close();
      }
      stubs = await stubsFor(current.qdrantApiKey, current.redisPassword);
      try {
        const rotated = await rotateWith(stubs);
        const after = JSON.parse(readFileSync(json, 'utf8')) as typeof stored;
        assert(rotated.status === 0 && after.qdrantApiKey !== current.qdrantApiKey && after.redisPassword !== current.redisPassword
          && readFileSync(env, 'utf8').includes(`JARILO_QDRANT_API_KEY=${after.qdrantApiKey}`)
          && !rotated.out.includes(after.qdrantApiKey) && !rotated.out.includes(after.redisPassword),
          '--rotate with the stores in step and a fresh backup makes new secrets in both files, printing none');
        assert(/OLD secrets/.test(rotated.out) && /1\. docker compose up -d[^\n]*NOW/.test(rotated.out) && /2\. restart open Claude Code sessions/.test(rotated.out)
          && !/1\. npm run backup/.test(rotated.out),
          'and prints its own order: recreate NOW, then restart sessions — not "back up first"');
      } finally {
        await stubs.q.close(); await stubs.r.close();
      }
      assert((await cli(['--bogus'])).status === 2, 'an unknown argument is a usage error');

      // The library call, with its own generator, for the file contents without a process.
      const lib = join(base, 'lib');
      mkdirSync(join(lib, 'home'), { recursive: true });
      let n = 0;
      const result = secureStores({ envFile: join(lib, '.env'), storesFile: join(lib, 'home', 'stores.json'), generate: () => `generated-${(n += 1)}-xxxxxxxxxxxxxxxx` });
      assert(result.written.join() === 'stores.json,.env' && result.created.join() === 'qdrant,redis'
        && existsSync(join(lib, '.env')), 'with no .env at all it makes one');
      writeFileSync(join(lib, 'home', 'stores.json'), 'not json', { mode: 0o600 });
      assert(/cannot be read as JSON/.test(throws(() => secureStores({ envFile: join(lib, '.env'), storesFile: join(lib, 'home', 'stores.json') }))),
        'a stores.json it cannot read is not overwritten without --rotate');
    }

    // ── 4b. what is already in .env is held to the same rule, and what does not change stays as it was ──
    {
      const dir = join(base, 'secure-envs');
      mkdirSync(dir, { recursive: true });
      const target = (name: string, text: string) => {
        const env = join(dir, `${name}.env`);
        writeFileSync(env, text);
        return { env, json: join(dir, name, 'stores.json') };
      };
      for (const [label, line] of [['quotes', 'JARILO_REDIS_PASSWORD="quoted-value-1234567890"'], ['a $', 'JARILO_REDIS_PASSWORD=abc$def1234567890'],
        ['a trailing comment', 'JARILO_REDIS_PASSWORD=abcdefgh12345678 # note'], ['a space', 'JARILO_REDIS_PASSWORD=abc def1234567890'],
        ['single quotes', "JARILO_REDIS_PASSWORD='abcdefgh12345678'"]] as const) {
        const { env, json } = target(label.replace(/\W/g, ''), `COMPOSE_FILE=a.yml\n${line}\n`);
        const before = readFileSync(env, 'utf8');
        const out = await run([SECURE, '--dotenv', env], { JARILO_HOME: join(json, '..') });
        assert(out.status === 1 && out.out.includes('JARILO_REDIS_PASSWORD') && !out.out.includes(line.split('=')[1].replace(/["']/g, '').slice(0, 10))
          && readFileSync(env, 'utf8') === before && !existsSync(json),
          `a hand-written value with ${label} is refused by NAME, never by value, and nothing is written`);
      }
      // A value that fits is kept, and everything else is byte for byte what it was (CRLF, a missing final newline, odd lines).
      const odd = 'COMPOSE_FILE=a.yml:b.yml\r\n  # indented comment\r\nexport OTHER=\'a b\'\r\nJARILO_QDRANT_API_KEY=hand-written-key-0123456789\r\nLAST=1';
      const { env, json } = target('keep', odd);
      const out = await run([SECURE, '--dotenv', env], { JARILO_HOME: join(json, '..') });
      const text = readFileSync(env, 'utf8');
      assert(out.status === 0 && text.startsWith(`${odd}\n`) && /^JARILO_REDIS_PASSWORD=[A-Za-z0-9]{48}\r$/.test(text.slice(odd.length + 1)),
        'lines that do not change are kept byte for byte, CRLF and a missing final newline included; the new line follows the file\'s own style');
      assert((JSON.parse(readFileSync(json, 'utf8')) as { qdrantApiKey: string }).qdrantApiKey === 'hand-written-key-0123456789',
        'a hand-written value that fits is taken as it is, and goes to stores.json');
      // The home directory is made when it is missing.
      const fresh = join(dir, 'no', 'such', 'home');
      const made = await run([SECURE, '--dotenv', join(dir, 'fresh.env')], { JARILO_HOME: fresh });
      assert(made.status === 0 && existsSync(join(fresh, 'stores.json')) && (statSync(fresh).mode & 0o777) === 0o700, 'a missing $JARILO_HOME is made, mode 0700');
      // A rename that fails leaves no temporary file with secrets in it.
      const blocker = join(dir, 'blocker');
      mkdirSync(join(blocker, 'inside'), { recursive: true });
      assert(/./.test(throws(() => writeWhole(blocker, 'JARILO_REDIS_PASSWORD=secretvalue0123456789\n'))) && readdirSync(dir).every((name) => !name.endsWith('.tmp')),
        'a write whose rename fails removes its temporary file');
    }

    // ── 4c. the generic names are never read ──
    {
      process.env.QDRANT_API_KEY = 'another-project-key-0123456789';
      process.env.REDIS_PASSWORD = 'another-project-pass-0123456789';
      try {
        const none = resolveWith(homeWith('generic'));
        assert(none.qdrantApiKey === undefined && none.redisPassword === undefined && redisAuthOptions('redis://h:1').password === undefined
          && qdrantHeaders()['api-key'] === undefined,
          'QDRANT_API_KEY and REDIS_PASSWORD, which belong to whatever else runs here, are not read');
      } finally {
        delete process.env.QDRANT_API_KEY;
        delete process.env.REDIS_PASSWORD;
        forgetStoreCredentials();
      }
    }

    // ── 4d. a Redis refusal that arrives only as "Connection is closed" is still a refusal ──
    {
      const secured = await redisStub(RPASS);
      const bare = await redisStub(null);
      const warn = console.warn;
      console.warn = () => undefined;
      try {
        assert(await probeRedis({}, secured.url) === 'refused' && await probeRedis({ password: 'wrong-pass-0000000000' }, secured.url) === 'refused',
          'a Redis that wants a password and is given none, or a wrong one, is "refused"');
        assert(await probeRedis({ password: RPASS }, secured.url) === 'ok' && await probeRedis({ password: RPASS }, bare.url) === 'ok',
          'with the password it is ok (one without a password too)');
        assert(await probeRedis({}, 'redis://127.0.0.1:1') === 'down', 'and one that does not answer is "down", which is a different thing');
        assert(redisConnectionOf('127.0.0.1:6380').port === 6380 && redisConnectionOf('127.0.0.1:6380').host === '127.0.0.1'
          && redisConnectionOf('redis://:pw1234567890@h:1').password === 'pw1234567890',
          'a REDIS_URL is read as ioredis reads it, a scheme-less host:port included');
      } finally {
        console.warn = warn;
        await secured.close(); await bare.close();
      }
    }

    // ── 5. the doctor asks both stores WITHOUT credentials ──
    {
      const open = await qdrantStub(null);
      const locked = await qdrantStub(QKEY);
      const openRedis = await redisStub(null);
      const lockedRedis = await redisStub(RPASS);
      try {
        const good = await checkStoreAccess(locked.url, lockedRedis.url, false);
        assert(good.level === 'ok' && !good.remedy, `both refuse a request without credentials: ok (${good.detail})`);
        assert(locked.seen.every((headers) => headers['api-key'] === undefined), 'and the doctor really sent no key');
        assert(lockedRedis.commands.every((c) => c[0].toUpperCase() !== 'AUTH'), 'and no password');

        const warnOne = await checkStoreAccess(open.url, lockedRedis.url, false);
        assert(warnOne.level === 'warn' && /Qdrant/.test(warnOne.detail) && !/Redis answer/.test(warnOne.detail)
          && /host\.docker\.internal/.test(warnOne.detail) && /every container can read and write all memory/.test(warnOne.detail)
          && /npm run stores:secure/.test(warnOne.remedy ?? ''), 'Qdrant answering: WARN, saying what that means, remedy npm run stores:secure');
        const warnRedis = await checkStoreAccess(locked.url, openRedis.url, false);
        assert(warnRedis.level === 'warn' && /Redis/.test(warnRedis.detail), 'Redis answering: WARN');
        const both = await checkStoreAccess(open.url, openRedis.url, false);
        assert(both.level === 'warn' && /Qdrant and Redis/.test(both.detail), 'both answering: one WARN naming both');
        const users = await checkStoreAccess(open.url, lockedRedis.url, true);
        assert(users.level === 'fail' && /other people's memory/.test(users.detail) && /stores:secure/.test(users.remedy ?? ''),
          'with users on record the same finding is a FAIL');
        // Users are read from users.json when the caller does not say.
        process.env.JARILO_HOME = homeWith('doctor-users');
        writeFileSync(join(process.env.JARILO_HOME, 'users.json'), JSON.stringify({ users: [{ id: 'example-user', tokenHash: 'a'.repeat(64), admin: false, createdAt: new Date().toISOString() }] }), { mode: 0o600 });
        assert((await checkStoreAccess(open.url, lockedRedis.url)).level === 'fail', 'the users on record are found in users.json');
        const unreachable = await checkStoreAccess('http://127.0.0.1:1', 'redis://127.0.0.1:1', false);
        assert(unreachable.level === 'warn' && /could not be asked/.test(unreachable.detail) && /docker compose up -d/.test(unreachable.remedy ?? ''),
          'stores that cannot be asked are a WARN, never ok: "nothing answered" is not "nothing is open"');
        const half = await checkStoreAccess(locked.url, 'redis://127.0.0.1:1', false);
        assert(half.level === 'warn' && /Redis could not be asked/.test(half.detail), 'one refusing and one not asked is still a WARN');
        const bareHost = await checkStoreAccess(locked.url, `${openRedis.url.replace('redis://', '')}`, false);
        assert(bareHost.level === 'warn' && /Redis/.test(bareHost.detail) && /answer/.test(bareHost.detail),
          'a REDIS_URL without a scheme (host:port) is understood as ioredis understands it');
        const lostEnv = await checkStoreAccess(open.url, lockedRedis.url, false, { qdrant: true, redis: true });
        assert(lostEnv.level === 'fail' && /stores\.json holds a secret for Qdrant/.test(lostEnv.detail) && /recreated without its password/.test(lostEnv.detail)
          && /npm run stores:secure/.test(lostEnv.remedy ?? '') && /docker compose up -d/.test(lostEnv.remedy ?? ''),
          'secrets on record while a store answers without them (a lost .env, then a recreate) is a FAIL, whoever the users are');
        const noneHeld = await checkStoreAccess(open.url, lockedRedis.url, false, { qdrant: false, redis: true });
        assert(noneHeld.level === 'warn', 'and only where a secret is on record for the store that answers');
      } finally {
        await open.close(); await locked.close(); await openRedis.close(); await lockedRedis.close();
      }
    }

    // ── 6. the unavailability marker: a refusal is its own category ──
    {
      const tmp = join(kit.fixtureDir, 'storepw-tmp');
      mkdirSync(tmp, { recursive: true });
      const payload = (id: string) => ({ session_id: id, prompt: 'what did we decide about the example project', cwd: '/workspace/example-open' });
      const stub = kit.makeStubDist('stub-dist-store-refused', 'store-refused');
      const local = await kit.runInjectHook('local', payload('storepw-local-0001'), { TMPDIR: tmp, JARILO_DIST: stub.dist, JARILO_STUB_LOG: stub.log });
      const localMarker = (JSON.parse(local.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
      const at = (text: string) => localMarker.indexOf(text);
      assert(localMarker.startsWith('[Jarilo memory unavailable — store credentials.') && at('docker compose up -d') > 0
        && at('docker compose up -d') < at('restart') && at('restart') < at('npm run stores:secure')
        && !localMarker.includes('could not be reached') && kit.ALLOWED_CATEGORIES.includes('store credentials'),
        `local mode: a refusing store is "store credentials", with the cures in order (recreate if just changed, restart if old, stores:secure if stores.json is gone) (${JSON.stringify(localMarker.slice(0, 120))})`);

      const gateway = await kit.startStubGateway('tool-error-credentials');
      try {
        const home = kit.makeGatewayHome('gw-home-store-refused', gateway.url, { project: 'storefront' });
        const remote = await kit.runInjectHook('gateway', payload('storepw-gate-0001'), { TMPDIR: tmp, HOME: home });
        const remoteMarker = (JSON.parse(remote.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
        assert(remoteMarker === localMarker, 'the gateway-mode marker for the same failure is byte-identical');
      } finally {
        await gateway.close();
      }
      const down = kit.makeStubDist('stub-dist-store-down', 'throw');
      const downRun = await kit.runInjectHook('local', payload('storepw-down-0001'), { TMPDIR: tmp, JARILO_DIST: down.dist, JARILO_STUB_LOG: down.log });
      const downMarker = (JSON.parse(downRun.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
      assert(downMarker.includes('store error') && downMarker.includes('docker compose up -d'), 'a store that is DOWN still says to start Docker');
    }

    // ── 6b. the gateway container (T110 point 8) ──
    {
      const open = await qdrantStub(null);
      const lockedRedis = await redisStub(RPASS);
      try {
        const host = await checkStoreAccess(open.url, lockedRedis.url, false, { qdrant: true, redis: false }, true);
        assert(host.level === 'fail' && (host.remedy ?? '').startsWith('On the HOST') && (host.remedy ?? '').includes(GATEWAY_COMPOSE_UP)
          && GATEWAY_COMPOSE_UP.includes('-f docker-compose.yml -f docker-compose.gateway.yml') && !(host.remedy ?? '').includes('cd /'),
          'in the gateway container the doctor\'s store access remedy runs on the HOST: stores:secure in the checkout, then the compose command with BOTH files');
        const warned = await checkStoreAccess(open.url, lockedRedis.url, false, { qdrant: false, redis: false }, true);
        assert(warned.level === 'warn' && /memory/.test(warned.detail), 'and it is the same check, with the same levels, in container mode');
      } finally {
        await open.close(); await lockedRedis.close();
      }
      const doctorSource = readFileSync(join(ROOT, 'src/ops/doctor.ts'), 'utf8');
      const gatewayList = doctorSource.slice(doctorSource.indexOf('if (opts.gateway) {'), doctorSource.indexOf('return findings.map((finding) => forContainer'));
      assert(/checkStoreAccess\(undefined, undefined, null, null, true\)/.test(gatewayList) && /checkVectorStore\(true\)/.test(gatewayList) && /checkRedis\(true\)/.test(gatewayList),
        'the container\'s list of checks includes store access, and its refusal remedies are the host\'s');

      // The start-up guard: a refused credential is not a missing declaration, and is not "the store does not answer".
      const gh = homeWith('guard-home');
      const refused = await guardPrivateProjects({ env: { JARILO_CONTAINER: '1' }, home: gh, count: async () => 'refused' });
      const refusedText = refused.ok ? '' : refused.message;
      assert(!refused.ok && /REFUSED the credentials/.test(refusedText) && /npm run stores:secure/.test(refusedText) && refusedText.includes(GATEWAY_COMPOSE_UP)
        && !/JARILO_PRIVATE_PROJECTS|privateProjects|private/.test(refusedText) && !/cannot be asked/.test(refusedText) && !existsSync(join(gh, 'config.json')),
        'the guard says a refused credential is one, names the host cure with both compose files, never advises the private-projects declaration, and writes nothing');
      const silent = await guardPrivateProjects({ env: { JARILO_CONTAINER: '1' }, home: homeWith('guard-home-2'), count: async () => null });
      assert(!silent.ok && /cannot be asked/.test(silent.message) && /JARILO_PRIVATE_PROJECTS/.test(silent.message) && !/REFUSED/.test(silent.message),
        'a store that does not answer is still the old message');

      const gatewayCompose = readFileSync(join(ROOT, 'docker-compose.gateway.yml'), 'utf8');
      assert(/JARILO_QDRANT_API_KEY: \$\{JARILO_QDRANT_API_KEY:-\}/.test(gatewayCompose) && /JARILO_REDIS_PASSWORD: \$\{JARILO_REDIS_PASSWORD:-\}/.test(gatewayCompose),
        'docker-compose.gateway.yml gives the gateway both values');

      // stores:secure names the compose command with both files when gateway.env stands beside .env.
      const withGw = join(base, 'secure-gw');
      mkdirSync(withGw, { recursive: true });
      writeFileSync(join(withGw, 'gateway.env'), 'JARILO_GATEWAY_TOKEN=example\n');
      const gwRun = await run([SECURE, '--dotenv', join(withGw, '.env')], { JARILO_HOME: join(withGw, 'home') });
      const noGwDir = join(base, 'secure-nogw');
      mkdirSync(noGwDir, { recursive: true });
      const noGwRun = await run([SECURE, '--dotenv', join(noGwDir, '.env')], { JARILO_HOME: join(noGwDir, 'home') });
      assert(gwRun.status === 0 && gwRun.out.includes('docker compose -f docker-compose.yml -f docker-compose.gateway.yml up -d')
        && noGwRun.status === 0 && !noGwRun.out.includes('docker-compose.gateway.yml'),
        'stores:secure prints the compose command with BOTH files when gateway.env exists, and not otherwise');

      // A session that omits external memories is not sent to memory_load by the new marker either.
      const tmp2 = join(kit.fixtureDir, 'storepw-tmp');
      mkdirSync(tmp2, { recursive: true });
      const omitPayload = (id: string) => ({ session_id: id, prompt: 'what did we decide about the example project', cwd: '/workspace/example-open', permission_mode: 'auto' });
      const stubOmit = kit.makeStubDist('stub-dist-store-refused-omit', 'store-refused');
      const omitLocal = await kit.runInjectHook('local', omitPayload('storepw-omit-0001'), { TMPDIR: tmp2, JARILO_DIST: stubOmit.dist, JARILO_STUB_LOG: stubOmit.log, JARILO_EXTERNAL_UNATTENDED: 'omit' });
      const omitMarker = (JSON.parse(omitLocal.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
      assert(omitMarker.startsWith('[Jarilo memory unavailable — store credentials.') && /Do not call memory_load/.test(omitMarker) && !/use memory_load/i.test(omitMarker),
        'in a session that omits external memories, the store credentials marker leaves out the memory_load advice, like every other');
      const gwStub = await kit.startStubGateway('tool-error-credentials');
      try {
        const gwHome = kit.makeGatewayHome('gw-home-store-refused-omit', gwStub.url, { project: 'storefront' });
        const omitGw = await kit.runInjectHook('gateway', omitPayload('storepw-omit-0002'), { TMPDIR: tmp2, HOME: gwHome, JARILO_EXTERNAL_UNATTENDED: 'omit' });
        const gwMarker = (JSON.parse(omitGw.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
        assert(/store credentials/.test(gwMarker) && /Do not call memory_load/.test(gwMarker) && !/use memory_load/i.test(gwMarker), 'and so does the gateway-mode marker');
      } finally {
        await gwStub.close();
      }
    }

    // ── 7. the extractor: a refusal spends no attempt and says what it is ──
    {
      const home = homeWith('extractor');
      mkdirSync(join(home, 'queue'), { recursive: true });
      const refusing = await qdrantStub(QKEY);
      const redisOk = await redisStub(null);
      const ollama = createHttpServer((_req, res) => { res.writeHead(200).end('{}'); });
      await new Promise<void>((resolve) => ollama.listen(0, '127.0.0.1', resolve));
      try {
        const swept = await run([EXTRACTOR, '--sweep'], {
          ...kit.childEnv(), JARILO_HOME: home, JARILO_BACKUP: '0', JARILO_QDRANT_API_KEY: undefined, JARILO_REDIS_PASSWORD: undefined,
          QDRANT_URL: refusing.url, REDIS_URL: redisOk.url, OLLAMA_URL: `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`,
        });
        const log = existsSync(join(home, 'pipeline.log')) ? readFileSync(join(home, 'pipeline.log'), 'utf8') : '';
        assert(swept.status === 1 && /sweep status=skipped reason=store-credentials/.test(log) && !/reason=store-unavailable/.test(log),
          `a store that refuses the credentials is not "unavailable": nothing runs, and the log line says why (exit ${swept.status})`);
        assert(!swept.out.includes(QKEY) && !log.includes(QKEY), 'and no secret reaches the output or the log');
        // Redis alone refusing: connect() says only "Connection is closed", and that is still a refusal.
        const open = await qdrantStub(null);
        const lockedRedis = await redisStub(RPASS);
        try {
          const before = log.split('\n').filter(Boolean).length;
          const redisOnly = await run([EXTRACTOR, '--sweep'], {
            ...kit.childEnv(), JARILO_HOME: home, JARILO_BACKUP: '0', JARILO_QDRANT_API_KEY: undefined, JARILO_REDIS_PASSWORD: undefined,
            QDRANT_URL: open.url, REDIS_URL: lockedRedis.url, OLLAMA_URL: `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`,
          });
          const added = readFileSync(join(home, 'pipeline.log'), 'utf8').split('\n').filter(Boolean).slice(before);
          assert(redisOnly.status === 1 && added.length === 1 && /reason=store-credentials/.test(added[0]),
            `a refusal by Redis alone is "store-credentials" too, not "store-unavailable" (${added[0]?.split(' ').slice(1, 4).join(' ')})`);
        } finally {
          await open.close(); await lockedRedis.close();
        }
      } finally {
        await refusing.close(); await redisOk.close();
        await new Promise<void>((resolve) => { ollama.closeAllConnections(); ollama.close(() => resolve()); });
      }
    }

    // ── 8. the model call gets neither ──
    {
      const home = homeWith('headless');
      const dump = join(home, 'child-env.txt');
      const stub = join(home, 'dump-env.sh');
      writeFileSync(stub, `#!/bin/sh\nenv > ${dump}\nexit 3\n`, { mode: 0o755 });
      const probe = join(home, 'probe.mjs');
      writeFileSync(probe, [
        `import { runHeadless } from ${JSON.stringify(join(ROOT, 'dist/pipeline/extract.js'))};`,
        'await runHeadless("hello").catch(() => undefined);',
      ].join('\n'));
      const ran = await run([probe], {
        JARILO_HOME: home, JARILO_EXTRACT_CMD: stub, JARILO_QDRANT_API_KEY: QKEY, JARILO_REDIS_PASSWORD: RPASS,
        REDIS_URL: 'redis://:url-password-0123456789@127.0.0.1:1', JARILO_GATEWAY_TOKEN: 'example-token-0123456789',
      }, home);
      const childEnv = existsSync(dump) ? readFileSync(dump, 'utf8') : null;
      assert(childEnv !== null && /^JARILO_PIPELINE=1$/m.test(childEnv)
        && !/^JARILO_QDRANT_API_KEY=/m.test(childEnv) && !/^JARILO_REDIS_PASSWORD=/m.test(childEnv)
        && !/^REDIS_URL=/m.test(childEnv) && !/^JARILO_GATEWAY_TOKEN=/m.test(childEnv),
        `the headless model call is given neither store credential, nor a Redis URL with a password (exit ${ran.status})`);
    }

    // ── 9. every place that contacts a store gets its credentials from the one module ──
    {
      assert(bypassesCredentials('const c = new QdrantClient({ url });', false) && bypassesCredentials('const r = new Redis(process.env.REDIS_URL);', false)
        && bypassesCredentials("fetch(`${QDRANT_URL}/collections`)", false) && bypassesCredentials('const c = new QdrantClient({ url });', true)
        && !bypassesCredentials("import { qdrantClientOptions } from '../store-credentials.js';\nnew QdrantClient(qdrantClientOptions(url))", false)
        && bypassesCredentials("import './store-credentials.js';\nnew QdrantClient({ url })", false)
        && !bypassesCredentials("// deliberately without credentials\nconst r = new Redis(url);", true)
        && !bypassesCredentials('const label = `${QDRANT_URL}/${COLLECTION}`;', false)
        && !bypassesCredentials('const a = 1;', false) && !bypassesCredentials('process.env.QDRANT_URL', true),
        'the detector flags a connection that bypasses the module, and passes one that does not');

      const offenders: string[] = [];
      const files = walk(join(ROOT, 'src'));
      for (const path of files) {
        const name = relative(ROOT, path);
        // The module itself; this part (it names the patterns); and the Docker script, which probes the
        // containers from outside on purpose and gives its child processes the credentials through stores.json.
        if (['src/store-credentials.ts', 'src/tests/parts/store-passwords.test.ts', 'src/tests/secure-stores.test.ts'].includes(name)) continue;
        const source = readFileSync(path, 'utf8');
        if (bypassesCredentials(source, name.startsWith('src/tests/parts/'))) offenders.push(name);
        // A fetch to the vector store must carry the key as well.
      }
      assert(files.length > 40 && offenders.length === 0,
        `every file of src/ that contacts a store takes its credentials from store-credentials (${files.length} files read; bypassing: ${offenders.join(', ') || 'none'})`);
      for (const mustUse of ['src/memory/db.ts', 'src/cache/redis.ts', 'src/ops/backup.ts', 'src/ops/doctor.ts', 'src/pipeline/extract.ts', 'src/tests/pipeline.test.ts', 'src/tests/scaling.test.ts', 'src/tests/e2e.test.ts']) {
        assert(/store-credentials|suite-credentials/.test(readFileSync(join(ROOT, mustUse), 'utf8')), `${mustUse} is among them`);
      }
    }

    // ── 10. compose: unset means no password; set never reaches a command line ──
    {
      const compose = readFileSync(COMPOSE, 'utf8');
      assert(!/^\s*QDRANT__SERVICE__API_KEY\s*:/m.test(compose) && /JARILO_QDRANT_API_KEY: \$\{JARILO_QDRANT_API_KEY:-\}/.test(compose)
        && /if \[ -n "\$\$JARILO_QDRANT_API_KEY" \]; then export QDRANT__SERVICE__API_KEY=/.test(compose),
        'Qdrant\'s key variable is exported only when there is a value: an EMPTY one makes it answer 401 to everything (measured)');
      assert(/exec \.\/entrypoint\.sh/.test(compose), 'and the image\'s own entrypoint is what runs');
      assert(!/--requirepass/.test(compose) && /printf 'requirepass %s\\n' "\$\$JARILO_REDIS_PASSWORD" > \/tmp\/jarilo-auth\.conf/.test(compose)
        && /umask 077/.test(compose) && /exec docker-entrypoint\.sh redis-server\n/.test(compose),
        'Redis gets its password from a config file written inside the container, never from an argument; unset it runs as before');
      assert(/JARILO_REDIS_PASSWORD: \$\{JARILO_REDIS_PASSWORD:-\}/.test(compose), 'both values come from compose\'s own .env, under the prefixed names');
      assert(!/\$\{(QDRANT_API_KEY|REDIS_PASSWORD)/.test(compose), 'and the generic names are not read by compose');
      const redisScript = compose.slice(compose.indexOf('redis:'));
      assert(/^\s*set -e$/m.test(redisScript) && redisScript.indexOf('set -e') < redisScript.indexOf('printf')
        && redisScript.indexOf('rm -f /tmp/jarilo-auth.conf') < redisScript.indexOf('printf'),
        'the Redis wrapper fails closed (set -e: if its config cannot be written, Redis does not start) and removes the old file first, for a plain restart');
    }
  } finally {
    restore();
  }
}
