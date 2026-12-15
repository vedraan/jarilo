// Operator and gateway loose ends: the timeline and the team space, directory
// modes, an oversize body without a length, what a purge clears besides the
// records, and the Qdrant version check.
// The rules for parts are at the top of version.test.ts.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { QdrantClient } from '@qdrant/js-client-rest';
import { getIncomingLinks, getOutgoingLinks, getRedis, storeLink } from '../../cache/redis.js';
import { ingestTranscript, MAX_INGEST_BODY_BYTES, MAX_MCP_BODY_BYTES } from '../../mcp/gateway-ingest.js';
import { withSocketRetry } from '../../memory/db.js';
import { qdrantClientOptions } from '../../store-credentials.js';
import { storeMemory } from '../../memory/store.js';
import { shareMemory } from '../../memory/team.js';
import { checkQdrantVersion } from '../../ops/doctor.js';
import { purgeSession } from '../../ops/purge.js';
import { runAsOwner } from '../../owner.js';
import { TEAM_LEGEND } from '../../types/memory.js';
import type { TestKit } from '../pipeline.test.js';

const SERVER = new URL('../../../dist/mcp/http-server.js', import.meta.url).pathname;
const EXTRACT = new URL('../../../dist/pipeline/extract.js', import.meta.url).pathname;
const PURGE = new URL('../../../dist/ops/purge.js', import.meta.url).pathname;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * A POST with no Content-Length, so it goes chunked. No HTTP answer — refused,
 * cut off or silent — is `status: 0`. With `end: false` the client never says
 * it has finished; `closed` tells when the server hung up on it.
 */
function chunkedPost(
  port: number,
  path: string,
  headers: Record<string, string>,
  bytes: number,
  opts: { end: boolean } = { end: true },
): { answered: Promise<{ status: number; body: string }>; closed: Promise<boolean>; abort: () => void } {
  const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers, agent: false });
  const answered = new Promise<{ status: number; body: string }>((resolve) => {
    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', (err) => resolve({ status: 0, body: err.message }));
    });
    req.on('error', (err) => resolve({ status: 0, body: err.message }));
    req.setTimeout(20_000, () => req.destroy(new Error('timed out')));
  });
  const closed = new Promise<boolean>((resolve) => {
    req.on('socket', (socket) => {
      const timer = setTimeout(() => resolve(false), 15_000);
      socket.once('close', () => { clearTimeout(timer); resolve(true); });
    });
  });
  const chunk = Buffer.alloc(100_000, 'x');
  for (let sent = 0; sent < bytes; sent += chunk.length) req.write(chunk);
  if (opts.end) req.end();
  return { answered, closed, abort: () => req.destroy() };
}

const mode = (path: string): string => (statSync(path).mode & 0o777).toString(8);

/** Directories as they were left by a version that did not set their mode. */
function wideDirs(home: string, names: string[]): void {
  for (const name of names) {
    mkdirSync(join(home, name), { recursive: true });
    chmodSync(join(home, name), 0o755);
  }
}

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[ops-ends] Timeline and team space, directory modes, chunked 413, purge of queue and Redis, Qdrant version');

  const assert: TestKit['assert'] = kit.assert;
  const qdrant = withSocketRetry(new QdrantClient(qdrantClientOptions(process.env.QDRANT_URL ?? 'http://localhost:6333')));
  const redis = getRedis();
  const as = <T>(owner: string, fn: () => Promise<T>): Promise<T> => runAsOwner(owner, fn);
  const exists = async (id: string) => (await qdrant.retrieve(kit.TEST_COLLECTION, { ids: [id] })).length === 1;

  const stamp = Date.now();
  const ann = `pt85-ann-${stamp}`;
  const bob = `pt85-bob-${stamp}`;
  const loose: string[] = [];
  const base = mkdtempSync(join(kit.fixtureDir, 'ops-ends-'));

  const store = async (owner: string, content: string, extra: Record<string, unknown> = {}) =>
    as(owner, () => storeMemory({
      content, tier: 'mid', tags: ['project:pt85'], sessionId: `pt85-none-${stamp}`, importance: 0.7, ...extra,
    } as Parameters<typeof storeMemory>[0]));
  const publish = async (owner: string, id: string): Promise<string> => {
    const published = await as(owner, () => shareMemory(id));
    if (published.status !== 'published') throw new Error(`setup: not published (${published.status})`);
    loose.push(published.id);
    return published.id;
  };

  /** One point's assertions. A throw fails that point and lets the others run. */
  const point = async (name: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      assert(false, `${name} threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  try {
    if (process.env.QDRANT_COLLECTION !== kit.TEST_COLLECTION) throw new Error('setup: the commands would not use the test collection');

    // ── 1: memory_timeline reads the team space ──
    await point('timeline', async () => {
      const first = 'The pt85 lapwing ledger is closed on the tenth of each month.';
      const second = 'The pt85 dunlin cache is warmed before the morning shift.';
      const a = await store(ann, first, { temporalRef: '2034-03-10' });
      const b = await store(ann, second, { temporalRef: '2034-03-11' });
      const copies = [await publish(ann, a.id), await publish(ann, b.id)];
      const range = { startDate: '2034-03-01', endDate: '2034-03-31' };

      const shownFile = join(process.env.JARILO_HOME!, 'shown.log');
      const lines = () => (existsSync(shownFile) ? readFileSync(shownFile, 'utf8').split('\n').filter(Boolean) : []);
      const before = lines().length;
      const seen = await as(bob, () => kit.callTool('memory_timeline', range));
      const added = lines().slice(before);
      assert(seen.text.includes(`(team: ${ann}) ${first}`) && seen.text.includes(`(team: ${ann}) ${second}`),
        `another owner's timeline shows the published records dated in the range, with their mark (${seen.text.slice(0, 160)})`);
      assert(seen.text.split(TEAM_LEGEND).length === 2, 'and says once what the mark means');
      assert(added.length === 1 && added[0].includes(`"owner":"${bob}"`) && copies.every((id) => added[0].includes(id)),
        `the read is recorded in shown.log (${added.length} line(s))`);

      const queried = await as(bob, () => kit.callTool('memory_timeline', { ...range, query: first }));
      assert(queried.text.includes(`(team: ${ann}) ${first}`) && queried.text.includes(TEAM_LEGEND),
        'with a query it reads the team space too');

      const own = await as(ann, () => kit.callTool('memory_timeline', range));
      assert(own.text.split(first).length === 2 && !own.text.includes('(team:') && !own.text.includes(TEAM_LEGEND),
        'the publisher sees the original once, not the copy beside it, and no legend');
    });

    // ── 2: directories that existed before are tightened ──
    await point('directory modes', async () => {
      const home = join(base, 'modes-extractor');
      const tmp = join(base, 'modes-tmp');
      mkdirSync(tmp, { recursive: true });
      wideDirs(home, ['queue', 'state']);
      const run = spawnSync(process.execPath, [EXTRACT, '--sweep'], {
        encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, ...kit.childEnv(), JARILO_HOME: home, TMPDIR: tmp, JARILO_EXTRACT_CMD: 'false' },
      });
      assert(run.status === 0 && mode(join(home, 'queue')) === '700' && mode(join(home, 'state')) === '700',
        `the extractor's start-up tightens queue/ and state/ (exit ${run.status}, ${mode(join(home, 'queue'))} ${mode(join(home, 'state'))})`);

      const uploadHome = join(base, 'modes-upload');
      wideDirs(uploadHome, ['queue', 'ingest']);
      const saved = process.env.JARILO_HOME;
      process.env.JARILO_HOME = uploadHome;
      try {
        ingestTranscript(`pt85-modes-${stamp}`, 'pt85', '{}\n');
      } finally {
        process.env.JARILO_HOME = saved;
      }
      assert(mode(join(uploadHome, 'queue')) === '700' && mode(join(uploadHome, 'ingest')) === '700',
        `an upload tightens queue/ and ingest/ (${mode(join(uploadHome, 'queue'))} ${mode(join(uploadHome, 'ingest'))})`);
    });

    // ── 3: an oversize body without a length is answered 413 ──
    await point('chunked 413', async () => {
      const token = randomUUID().replace(/-/g, '');
      const home = join(base, 'gateway-home');
      mkdirSync(home, { recursive: true });
      const port = await freePort();
      const child = spawn(process.execPath, [SERVER], {
        env: {
          ...process.env,
          ...kit.gatewayEnv(),
          JARILO_HOME: home,
          JARILO_LOG: join(base, 'gateway.log'),
          JARILO_LOG_SOURCE: `${kit.LOG_TAG}.ops-ends-test`,
          JARILO_GATEWAY: '1',
          JARILO_GATEWAY_HOST: '127.0.0.1',
          JARILO_GATEWAY_PORT: String(port),
          JARILO_GATEWAY_TOKEN: token,
          JARILO_GATEWAY_TLS_CERT: '',
          JARILO_GATEWAY_TLS_KEY: '',
          JARILO_EXTRACT_CMD: 'false',
          QDRANT_COLLECTION: kit.TEST_COLLECTION,
          REDIS_PREFIX: kit.TEST_REDIS_PREFIX,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderr += d; });
      const exited = new Promise((resolve) => child.once('close', resolve));
      try {
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline && !stderr.includes('redis prefix:') && child.exitCode === null) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const headers = {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'X-Jarilo-Project': 'pt85',
        };

        const mcp = await chunkedPost(port, '/mcp', headers, 2 * MAX_MCP_BODY_BYTES).answered;
        assert(mcp.status === 413 && mcp.body.includes('"jsonrpc"') && mcp.body.includes('Request too large'),
          `/mcp: a chunked body past the limit is answered 413 (${mcp.status} ${mcp.body.slice(0, 120)})`);

        const ingest = await chunkedPost(port, `/ingest?session=pt85-big-${stamp}`, headers, MAX_INGEST_BODY_BYTES + 1_000_000).answered;
        assert(ingest.status === 413 && ingest.body.includes('Transcript too large'),
          `/ingest: and so is one past the upload limit (${ingest.status} ${ingest.body.slice(0, 120)})`);
        const landed = ['ingest', 'queue'].flatMap((dir) => (existsSync(join(home, dir)) ? readdirSync(join(home, dir)) : []));
        assert(landed.length === 0, `nothing of the refused upload is stored or queued (${landed.length} file(s))`);

        const unfinished = chunkedPost(port, '/mcp', headers, 2 * MAX_MCP_BODY_BYTES, { end: false });
        const early = await unfinished.answered;
        const hungUp = await unfinished.closed;
        unfinished.abort();
        assert(early.status === 413 && hungUp,
          `a client that never finishes still gets the status, and is then disconnected (${early.status}, closed ${hungUp})`);

        const after = await chunkedPost(port, '/mcp', headers, 1).answered;
        assert(after.status === 400 && child.exitCode === null, `the gateway goes on answering (${after.status})`);
      } finally {
        if (child.exitCode === null) child.kill('SIGTERM');
        await exited;
      }
    });

    // ── 4: removing an owner removes what is queued for them ──
    await point('queued sessions', async () => {
      const x = `pt85-gone-${stamp}`;
      const y = `pt85-stays-${stamp}`;
      const home = join(base, 'purge-home');
      const queue = join(home, 'queue');
      const ingest = join(home, 'ingest');
      mkdirSync(queue, { recursive: true });
      mkdirSync(ingest, { recursive: true });
      const enqueue = (name: string, transcriptPath: string, owner?: string) => {
        writeFileSync(transcriptPath, '{}\n');
        writeFileSync(join(queue, `${name}.json`), JSON.stringify({
          sessionId: name, transcriptPath, cwd: 'gateway:pt85', project: 'pt85', enqueuedAt: new Date().toISOString(),
          ...(owner ? { owner } : {}),
        }));
        return { entry: join(queue, `${name}.json`), transcript: transcriptPath };
      };
      const theirs = enqueue('pt85-queued-theirs', join(ingest, 'pt85-queued-theirs.jsonl'), x);
      // An entry whose transcript is not an upload: the file is not the purge's to delete.
      const elsewhere = enqueue('pt85-queued-elsewhere', join(base, 'pt85-host-transcript.jsonl'), x);
      const others = enqueue('pt85-queued-others', join(ingest, 'pt85-queued-others.jsonl'), y);
      const nobodys = enqueue('pt85-queued-nobody', join(ingest, 'pt85-queued-nobody.jsonl'));
      const all = [theirs, elsewhere, others, nobodys].flatMap((q) => [q.entry, q.transcript]);
      const run = (args: string[]) => spawnSync(process.execPath, [PURGE, '--owner', x, '--all', ...args],
        { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...kit.childEnv(), JARILO_HOME: home } });

      const listed = run([]);
      assert(listed.status === 0 && /queued +2\n/.test(listed.stdout) && all.every((file) => existsSync(file)),
        `--all lists the sessions queued for that owner and changes nothing (exit ${listed.status}) ${listed.stderr.slice(0, 160)}`);

      const removed = run(['--delete']);
      assert(removed.status === 0 && /queued +2\n/.test(removed.stdout)
        && !existsSync(theirs.entry) && !existsSync(theirs.transcript) && !existsSync(elsewhere.entry),
      `--all --delete removes their entries and the upload one names (exit ${removed.status})`);
      assert(existsSync(elsewhere.transcript), 'a transcript outside ingest/ is left where it is');
      assert([others, nobodys].every((q) => existsSync(q.entry) && existsSync(q.transcript)),
        "another owner's entry and one with no owner stay, with their transcripts");
      assert(!removed.stdout.includes('still waiting in the queue') && removed.stdout.includes('the sweep prunes them'),
        'the warning about queued sessions is gone, the note about state files is not');
    });

    // ── 5: a purge by session clears Redis ──
    await point('session purge', async () => {
      const gone = `pt85-session-gone-${stamp}`;
      const kept = `pt85-session-kept-${stamp}`;
      const a1 = await store(ann, 'The pt85 sanderling worker retries three times.', { sessionId: gone });
      const a2 = await store(ann, 'The pt85 sanderling worker logs to its own file.', { sessionId: gone });
      const goal = await store(ann, 'Retire the pt85 sanderling worker.', { sessionId: gone, tags: ['project:pt85', 'goal:active'] });
      const b1 = await store(ann, 'The pt85 whimbrel form validates postcodes.', { sessionId: kept });
      const b2 = await store(ann, 'The pt85 whimbrel form keeps drafts for a week.', { sessionId: kept });
      const copy = await publish(ann, a1.id);
      const inside = await storeLink({ sourceId: a1.id, targetId: a2.id, linkType: 'related_to' });
      const across = await storeLink({ sourceId: b1.id, targetId: a1.id, linkType: 'related_to' });
      const theirs = await storeLink({ sourceId: b1.id, targetId: b2.id, linkType: 'related_to' });

      const cache = (id: string) => `${kit.TEST_REDIS_PREFIX}:mem:${id}`;
      const doomedKeys = [a1.id, a2.id, copy].map(cache);
      const keptKeys = [goal.id, b1.id, b2.id].map(cache);
      assert((await redis.exists(...doomedKeys)) === 3 && (await redis.exists(...keptKeys)) === 3,
        'setup: every record has a cached copy');

      await as(ann, () => purgeSession(gone));
      const linkKeys = [inside, across].map((link) => `${kit.TEST_REDIS_PREFIX}:link:${link.id}`);
      const listKeys = [a1.id, a2.id].flatMap((id) => [`${kit.TEST_REDIS_PREFIX}:links:out:${id}`, `${kit.TEST_REDIS_PREFIX}:links:in:${id}`]);
      assert(!(await exists(a1.id)) && !(await exists(a2.id)) && (await redis.exists(...doomedKeys)) === 0,
        'the deleted records and the withdrawn copy have no cached copy left');
      assert((await redis.exists(...linkKeys, ...listKeys)) === 0,
        'and no link into or out of them');
      const left = await getOutgoingLinks(b1.id);
      assert((await redis.exists(...keptKeys)) === 3 && left.length === 1 && left[0].id === theirs.id
        && (await getIncomingLinks(b2.id)).length === 1,
      "another session's cached copies and link remain, and so does the cache of the goal the purge keeps");
      loose.push(goal.id, b1.id, b2.id);
    });

    // ── 6: the doctor notices Qdrant 1.17.0 ──
    await point('qdrant version', async () => {
      let reply = { status: 200, body: '' };
      let asked = '';
      const stub = createHttpServer((req, res) => {
        asked = `${req.method} ${req.url}`;
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(reply.body);
      });
      await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
      const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
      const ask = async (status: number, body: string) => {
        reply = { status, body };
        return checkQdrantVersion(url);
      };
      try {
        const old = await ask(200, JSON.stringify({ title: 'qdrant', version: '1.17.0' }));
        assert(old.check === 'qdrant version' && old.level === 'warn' && asked === 'GET /'
          && /npm run backup && docker compose up -d qdrant$/.test(old.remedy ?? ''),
        `1.17.0 is a warning that says to back up and then recreate the container (${old.level} ${old.remedy})`);
        const fixed = await ask(200, JSON.stringify({ title: 'qdrant', version: '1.17.1' }));
        assert(fixed.level === 'ok' && fixed.detail.includes('1.17.1'), `1.17.1 is ok (${fixed.level} ${fixed.detail})`);
        const unreadable = [await ask(200, 'not json'), await ask(500, '{}'), await ask(200, '{}')];
        assert(unreadable.every((f) => f.level === 'ok' && f.detail.includes('could not be read')),
          `an unreadable answer is ok, with a note (${unreadable.map((f) => f.level).join(',')})`);
      } finally {
        await new Promise((resolve) => stub.close(resolve));
      }
      const silent = await checkQdrantVersion(url);
      assert(silent.level === 'ok' && silent.detail.includes('could not be read'),
        `and so is a store that does not answer at all (${silent.level} ${silent.detail})`);
    });
  } finally {
    for (const key of ['owner', 'publishedBy']) {
      for (const owner of [ann, bob]) {
        await qdrant.delete(kit.TEST_COLLECTION, { wait: true, filter: { must: [{ key, match: { value: owner } }] } });
      }
    }
    if (loose.length) await qdrant.delete(kit.TEST_COLLECTION, { wait: true, points: loose });
  }
}
