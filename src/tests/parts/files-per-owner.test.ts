// Queue entries, uploaded transcripts, state files and claims are named by the
// owner as well as the session id: one user's upload cannot replace another's
// session, and one's state cannot move another's.
// The rules for parts are at the top of version.test.ts.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { addUser } from '../../identity.js';
import { configuredOwner } from '../../owner.js';
import { fileKey, FILE_KEY_PREFIX, sanitizeSessionId } from '../../mcp/gateway-ingest.js';
import { purgeOwner } from '../../ops/purge.js';
import type { TestKit } from '../pipeline.test.js';

const ROOT = new URL('../../../', import.meta.url).pathname;
const SERVER = join(ROOT, 'dist', 'mcp', 'http-server.js');
const EXTRACTOR = join(ROOT, 'dist', 'pipeline', 'extract.js');
const TAG = 'fpofact';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !done()) await sleep(100);
  return done();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no free port'))));
    });
  });
}

/** Stands in for `claude -p` (once `gate` exists): which fact comes back depends on the words in the transcript. */
function writeModel(path: string, gate: string | null): void {
  const fact = (content: string) =>
    `{"facts":[{"content":"${content}","tier":"mid","tags":["${TAG}"],"importance":0.6}],"episode":null,"goalUpdates":[]}`;
  writeFileSync(path, [
    '#!/usr/bin/env bash',
    'prompt=$(cat)',
    ...(gate ? [`while [ ! -f '${gate}' ]; do sleep 0.2; done`] : []),
    'case "$prompt" in',
    `  *'"verdicts"'*) printf '%s\\n' '{"verdicts":[]}' ;;`,
    `  *saffron*) printf '%s\\n' '${fact('The saffron ledger is kept in the blue cabinet.')}' ;;`,
    `  *indigo*) printf '%s\\n' '${fact('The indigo ledger is kept in the green cabinet.')}' ;;`,
    `  *quince*) printf '%s\\n' '${fact('The quince press stands in the east shed.')}' ;;`,
    `  *walnut*) printf '%s\\n' '${fact('The walnut crate is stacked behind the mill.')}' ;;`,
    `  *) printf '%s\\n' '${fact('The crimson ledger is kept in the grey cabinet.')}' ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
}

/** Two lines a turn, two turns: four lines, which is as little as a session may be and still be extracted. */
function turns(word: string, rounds = 1): string {
  return Array.from({ length: rounds }, () => [
    { type: 'user', message: { role: 'user', content: `Where is the ${word} kept?` } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'In its cabinet.' }] } },
    { type: 'user', message: { role: 'user', content: 'Good, keep that in mind.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } },
  ].map((line) => JSON.stringify(line)).join('\n')).join('\n') + '\n';
}

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[files-per-owner] Queue, upload and state files are kept per owner');

  const dir = join(kit.fixtureDir, 'files-per-owner');
  mkdirSync(dir, { recursive: true });

  testKeys(kit);
  try {
    await testGateway(kit, dir);
    await testOldNames(kit, dir);
    await testStateAndClaims(kit, dir);
    await testSetAside(kit, dir);
  } finally {
    await removeFacts(kit);
  }
}

async function removeFacts(kit: TestKit): Promise<void> {
  const left = await kit.qdrant.scroll(kit.TEST_COLLECTION, {
    filter: { must: [{ key: 'tags', match: { value: TAG } }] }, limit: 200, with_payload: false, with_vector: false,
  });
  if (left.points.length) await kit.qdrant.delete(kit.TEST_COLLECTION, { wait: true, points: left.points.map((p) => p.id) });
}

async function factsOf(kit: TestKit): Promise<Array<{ content: string; owner?: string }>> {
  const found = await kit.qdrant.scroll(kit.TEST_COLLECTION, {
    filter: { must: [{ key: 'tags', match: { value: TAG } }] }, limit: 200, with_payload: true, with_vector: false,
  });
  return found.points.map((p) => p.payload as { content: string; owner?: string });
}

// ── the key ──────────────────────────────────────────────────────────

function testKeys(kit: TestKit): void {
  const operator = configuredOwner();
  const sid = 'fpo-session-0001';
  kit.assert(fileKey(operator, sid) === sid && fileKey(undefined, sid) === sid,
    'for the configured owner, and for an entry with no owner, the key is the session id itself');
  const ann = fileKey('fpo-ann', sid);
  const bob = fileKey('fpo-bob', sid);
  kit.assert(/^o_[0-9a-f]{48}$/.test(ann) && ann.startsWith(FILE_KEY_PREFIX),
    `for anyone else it is a prefix and a fixed-length hash (${ann})`);
  kit.assert(ann !== bob && ann === fileKey('fpo-ann', sid) && ann !== fileKey('fpo-ann', 'fpo-session-0002'),
    'it differs by owner and by session, and is the same each time');
  kit.assert(sanitizeSessionId(ann) === null && sanitizeSessionId(`${FILE_KEY_PREFIX}abcdefgh`) === null
    && sanitizeSessionId(sid) === sid,
  'a session id carrying the prefix is not one: no upload can name a key');
}

// ── two users, one session id, the real gateway ──────────────────────

async function testGateway(kit: TestKit, dir: string): Promise<void> {
  const home = join(dir, 'gateway-home');
  mkdirSync(home, { recursive: true });
  const ann = addUser('fpo-ann', {}, home).token;
  const bob = addUser('fpo-bob', {}, home).token;
  const gate = join(dir, 'gate');
  const model = join(dir, 'model.sh');
  writeModel(model, gate);
  const port = await freePort();
  const operatorToken = randomUUID().replace(/-/g, '');
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      ...kit.gatewayEnv(),
      JARILO_HOME: home,
      JARILO_LOG: join(dir, 'gateway.log'),
      JARILO_LOG_SOURCE: `${kit.LOG_TAG}.files-per-owner-test`,
      JARILO_OWNER: configuredOwner(),
      JARILO_GATEWAY_HOST: '127.0.0.1',
      JARILO_GATEWAY_PORT: String(port),
      JARILO_GATEWAY_TOKEN: operatorToken,
      JARILO_GATEWAY_TLS_CERT: '',
      JARILO_GATEWAY_TLS_KEY: '',
      JARILO_EXTRACT_CMD: model,
      QDRANT_COLLECTION: kit.TEST_COLLECTION,
      REDIS_PREFIX: kit.TEST_REDIS_PREFIX,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.once('close', resolve));

  const upload = async (token: string, session: string, body: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/ingest?session=${session}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Jarilo-Project': 'fpo-files' }, body,
    });
    return { status: res.status, text: await res.text() };
  };
  const list = (sub: string, end: string) => {
    try { return readdirSync(join(home, sub)).filter((n) => n.endsWith(end)).sort(); } catch { return []; }
  };
  const sid = 'fpo-shared-session-0001';

  try {
    kit.assert(await until(() => stderr.includes('redis prefix:'), 20_000),
      `the gateway started (stderr: ${JSON.stringify(stderr.slice(-160))})`);

    // The model waits at the gate, so what the uploads left can be looked at.
    const first = await Promise.all([
      upload(ann, sid, turns('saffron ledger')),
      upload(bob, sid, turns('indigo ledger')),
      upload(operatorToken, sid, turns('crimson ledger')),
    ]);
    kit.assert(first.every((r) => r.status === 202), `three callers upload one session id and all are accepted (${first.map((r) => r.status)})`);

    const annKey = fileKey('fpo-ann', sid);
    const bobKey = fileKey('fpo-bob', sid);
    const entries = list('queue', '.json');
    kit.assert(entries.length === 3 && entries.includes(`${sid}.json`) && entries.includes(`${annKey}.json`) && entries.includes(`${bobKey}.json`),
      `there are three queue entries, one each (${entries.join(', ')})`);
    const uploads = list('ingest', '.jsonl');
    kit.assert(uploads.length === 3 && uploads.includes(`${sid}.jsonl`) && uploads.includes(`${annKey}.jsonl`) && uploads.includes(`${bobKey}.jsonl`),
      `and three transcripts: the configured owner's under the session id, the others' under their keys (${uploads.join(', ')})`);
    const text = (name: string) => readFileSync(join(home, 'ingest', name), 'utf8');
    kit.assert(text(`${annKey}.jsonl`).includes('saffron') && !text(`${annKey}.jsonl`).includes('indigo')
      && text(`${bobKey}.jsonl`).includes('indigo') && text(`${sid}.jsonl`).includes('crimson'),
    "each holds what its own caller sent: nobody's upload replaced another's");
    const entry = (name: string) => JSON.parse(readFileSync(join(home, 'queue', name), 'utf8')) as Record<string, unknown>;
    kit.assert(entry(`${annKey}.json`).sessionId === sid && entry(`${annKey}.json`).owner === 'fpo-ann'
      && entry(`${bobKey}.json`).sessionId === sid && entry(`${bobKey}.json`).owner === 'fpo-bob',
    'and each entry keeps the real session id and its owner');

    kit.assert(await until(() => list('queue', '.claim').length === 3, 30_000),
      `three extractors hold three claims at once, none refused for another's (${list('queue', '.claim').join(', ')})`);

    writeFileSync(gate, '');
    kit.assert(await until(() => list('queue', '.json').length === 0 && list('queue', '.claim').length === 0, 120_000),
      `all three are extracted and their entries removed (${list('queue', '.json').join(', ')})`);

    const facts = await factsOf(kit);
    const ownerOf = (word: string) => facts.filter((f) => f.content.includes(word)).map((f) => f.owner).join(',');
    kit.assert(ownerOf('saffron') === 'fpo-ann' && ownerOf('indigo') === 'fpo-bob' && ownerOf('crimson') === configuredOwner(),
      `each is stored under its own owner (${ownerOf('saffron')} / ${ownerOf('indigo')} / ${ownerOf('crimson')})`);

    // ── state ──
    const states = list('state', '.json');
    kit.assert(states.length === 3 && states.includes(`${sid}.json`) && states.includes(`${annKey}.json`) && states.includes(`${bobKey}.json`),
      `each owner has a state file of their own, the configured owner's under the session id (${states.join(', ')})`);
    const state = (name: string) => readFileSync(join(home, 'state', name), 'utf8');
    const bobState = state(`${bobKey}.json`);
    const operatorState = state(`${sid}.json`);
    const annLines = () => (JSON.parse(state(`${annKey}.json`)) as { lastProcessedLine: number }).lastProcessedLine;
    kit.assert(annLines() === 4, `ann's state is at the end of what she sent (${annLines()})`);

    const second = await upload(ann, sid, turns('saffron ledger', 2));
    kit.assert(second.status === 202 && await until(() => annLines() === 8 && list('queue', '.json').length === 0, 120_000),
      `her longer upload of the same session moves her state on (${annLines()})`);
    kit.assert(state(`${bobKey}.json`) === bobState && state(`${sid}.json`) === operatorState,
      "and nobody else's state moved");

    // ── an upload cannot name a key ──
    const named = await upload(ann, `${FILE_KEY_PREFIX}${'0'.repeat(48)}`, turns('saffron ledger'));
    kit.assert(named.status === 400 && !list('queue', '.json').length,
      `a session id carrying the prefix is refused, and nothing is queued (${named.status})`);
  } finally {
    writeFileSync(gate, '');
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
  }
}

// ── entries and state written before files were named per owner ──────

async function testOldNames(kit: TestKit, dir: string): Promise<void> {
  const home = join(dir, 'old-home');
  for (const sub of ['queue', 'state', 'ingest']) mkdirSync(join(home, sub), { recursive: true });
  const model = join(dir, 'model-open.sh');
  writeModel(model, null);
  const extract = (args: string[]) => spawnSync(process.execPath, [EXTRACTOR, ...args], {
    encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, ...kit.childEnv(), JARILO_HOME: home, JARILO_EXTRACT_CMD: model, JARILO_LOG_SOURCE: `${kit.LOG_TAG}.files-per-owner-old` },
  });
  const queue = (sub: string) => join(home, sub);
  const write = (path: string, body: string) => writeFileSync(path, body);
  const entryFor = (sessionId: string, transcriptPath: string, owner: string) => JSON.stringify({
    sessionId, transcriptPath, cwd: 'gateway:fpo-old', project: 'fpo-old', enqueuedAt: new Date(Date.now() - 3_600_000).toISOString(), owner,
  });
  const state = (lines: number) => JSON.stringify({ lastProcessedLine: lines, completedAt: new Date().toISOString() });

  // One written by an earlier gateway: the bare session id, an owner, and a state file that is that owner's.
  const old = 'fpo-old-session-0001';
  write(join(queue('ingest'), `${old}.jsonl`), turns('quince press') + turns('walnut crate'));
  write(join(queue('queue'), `${old}.json`), entryFor(old, join(queue('ingest'), `${old}.jsonl`), 'fpo-dave'));
  write(join(queue('state'), `${old}.json`), state(4));
  const ran = extract(['--session', old]);
  const oldKey = fileKey('fpo-dave', old);
  const facts = await factsOf(kit);
  kit.assert(ran.status === 0 && !existsSync(join(queue('queue'), `${old}.json`)),
    `an entry under the old name, with an owner, is still found and worked off (exit ${ran.status})`);
  kit.assert(facts.some((f) => f.content.includes('walnut') && f.owner === 'fpo-dave') && !facts.some((f) => f.content.includes('quince')),
    'from where its old state file said it had got to, which is the entry owner\'s');
  kit.assert(existsSync(join(queue('state'), `${oldKey}.json`))
    && (JSON.parse(readFileSync(join(queue('state'), `${oldKey}.json`), 'utf8')) as { lastProcessedLine: number }).lastProcessedLine === 8,
  'and its state is written under the key from then on');

  // A new-named entry with no earlier upload to show it is the same conversation: a state file under the bare session id is not read, because nothing says whose it is.
  const fresh = 'fpo-old-session-0002';
  const freshKey = fileKey('fpo-erin', fresh);
  write(join(queue('ingest'), `${freshKey}.jsonl`), turns('quince press') + turns('walnut crate'));
  write(join(queue('queue'), `${freshKey}.json`), entryFor(fresh, join(queue('ingest'), `${freshKey}.jsonl`), 'fpo-erin'));
  write(join(queue('state'), `${fresh}.json`), state(4));
  const ranFresh = extract(['--session', freshKey]);
  const after = await factsOf(kit);
  kit.assert(ranFresh.status === 0 && after.some((f) => f.content.includes('quince') && f.owner === 'fpo-erin'),
    'a key is accepted by --session, and a state file under the bare id with no earlier upload behind it is taken to be the configured owner\'s: not read for it');

  // A session open across the upgrade: PreCompact left a state file and an upload under the bare id,
  // and SessionEnd comes in under the key with the whole conversation.
  const across = 'fpo-old-session-0003';
  const acrossKey = fileKey('fpo-fay', across);
  write(join(queue('ingest'), `${across}.jsonl`), turns('quince press'));
  write(join(queue('state'), `${across}.json`), state(4));
  write(join(queue('ingest'), `${acrossKey}.jsonl`), turns('quince press') + turns('walnut crate'));
  write(join(queue('queue'), `${acrossKey}.json`), entryFor(across, join(queue('ingest'), `${acrossKey}.jsonl`), 'fpo-fay'));
  const ranAcross = extract(['--session', acrossKey]);
  const afterAcross = await factsOf(kit);
  kit.assert(ranAcross.status === 0 && afterAcross.some((f) => f.content.includes('walnut') && f.owner === 'fpo-fay')
    && !afterAcross.some((f) => f.content.includes('quince') && f.owner === 'fpo-fay'),
  'a session open across the upgrade is not extracted twice: the old state is adopted when the old upload is the start of the new transcript');
  kit.assert((JSON.parse(readFileSync(join(queue('state'), `${acrossKey}.json`), 'utf8')) as { lastProcessedLine: number }).lastProcessedLine === 8,
    'and the state is then kept under the key');

  // The same, but the earlier upload is another conversation: not adopted.
  const other = 'fpo-old-session-0004';
  const otherKey = fileKey('fpo-gus', other);
  write(join(queue('ingest'), `${other}.jsonl`), turns('indigo ledger'));
  write(join(queue('state'), `${other}.json`), state(4));
  write(join(queue('ingest'), `${otherKey}.jsonl`), turns('quince press') + turns('walnut crate'));
  write(join(queue('queue'), `${otherKey}.json`), entryFor(other, join(queue('ingest'), `${otherKey}.jsonl`), 'fpo-gus'));
  extract(['--session', otherKey]);
  kit.assert((await factsOf(kit)).some((f) => f.content.includes('quince') && f.owner === 'fpo-gus'),
    'an earlier upload that is not the start of the new transcript is another conversation: its state is not adopted, and the session starts at line 0');
}

// ── state never goes back; the two names of one session do not run at once ──

async function testStateAndClaims(kit: TestKit, dir: string): Promise<void> {
  // writeState on its own, in the suite's own home.
  const { writeState } = await import('../../pipeline/extract.js');
  const stateDir = join(process.env.JARILO_HOME ?? kit.childEnv().JARILO_HOME, 'state');
  const nomove = 'fpo-nomove-0001';
  const eight = join(dir, 'eight.jsonl');
  const three = join(dir, 'three.jsonl');
  writeFileSync(eight, turns('quince press', 2));
  writeFileSync(three, turns('quince press').split('\n').slice(0, 3).join('\n') + '\n');
  const at = () => (JSON.parse(readFileSync(join(stateDir, `${nomove}.json`), 'utf8')) as { lastProcessedLine: number }).lastProcessedLine;
  try {
    writeState(nomove, 8, eight);
    writeState(nomove, 4, eight);
    kit.assert(at() === 8, `a run that ends lower than the state on record does not move it back (${at()})`);
    writeState(nomove, 8, eight);
    writeState(nomove, 12, eight);
    kit.assert(at() === 12, `one that ends higher does (${at()})`);
    writeState(nomove, 3, three);
    kit.assert(at() === 3, `and a transcript now shorter than the state is another one, which starts over (${at()})`);
  } finally {
    rmSync(join(stateDir, `${nomove}.json`), { force: true });
  }

  // Two names, one session: the run of either respects a live claim of the other.
  const model = join(dir, 'model-open-2.sh');
  writeModel(model, null);
  const scenario = (name: string): { home: string; run: (arg: string) => ReturnType<typeof spawnSync> } => {
    const home = join(dir, name);
    for (const sub of ['queue', 'state', 'ingest']) mkdirSync(join(home, sub), { recursive: true });
    return {
      home,
      run: (arg) => spawnSync(process.execPath, [EXTRACTOR, '--session', arg], {
        encoding: 'utf8', timeout: 120_000,
        env: { ...process.env, ...kit.childEnv(), JARILO_HOME: home, JARILO_EXTRACT_CMD: model, JARILO_LOG_SOURCE: `${kit.LOG_TAG}.files-per-owner-claims` },
      }),
    };
  };
  const queueEntry = (home: string, stem: string, sessionId: string, word: string, owner?: string) => {
    const upload = join(home, 'ingest', `${stem}.jsonl`);
    writeFileSync(upload, turns(word));
    writeFileSync(join(home, 'queue', `${stem}.json`), JSON.stringify({
      sessionId, transcriptPath: upload, cwd: 'gateway:fpo-claims', project: 'fpo-claims',
      enqueuedAt: new Date(Date.now() - 3_600_000).toISOString(), ...(owner ? { owner } : {}),
    }));
  };
  const liveClaim = (home: string, stem: string) =>
    writeFileSync(join(home, 'queue', `${stem}.claim`), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  const has = async (word: string, owner: string) => (await factsOf(kit)).some((f) => f.content.includes(word) && f.owner === owner);

  // A run holds the old name: the key-named entry waits.
  const a = scenario('claims-a');
  const sidA = 'fpo-claims-session-0001';
  const keyA = fileKey('fpo-hal', sidA);
  queueEntry(a.home, sidA, sidA, 'quince press', 'fpo-hal');
  queueEntry(a.home, keyA, sidA, 'quince press', 'fpo-hal');
  liveClaim(a.home, sidA);
  a.run(keyA);
  kit.assert(existsSync(join(a.home, 'queue', `${keyA}.json`)) && !await has('quince', 'fpo-hal') && !existsSync(join(a.home, 'queue', `${keyA}.claim`)),
    'a run of the key-named entry stands aside while the old-name entry of the same owner and session is being run, and leaves no claim');

  // A run holds the key: the old-name entry waits.
  const b = scenario('claims-b');
  const sidB = 'fpo-claims-session-0002';
  const keyB = fileKey('fpo-ida', sidB);
  queueEntry(b.home, sidB, sidB, 'walnut crate', 'fpo-ida');
  queueEntry(b.home, keyB, sidB, 'walnut crate', 'fpo-ida');
  liveClaim(b.home, keyB);
  b.run(sidB);
  kit.assert(existsSync(join(b.home, 'queue', `${sidB}.json`)) && !await has('walnut', 'fpo-ida') && !existsSync(join(b.home, 'queue', `${sidB}.claim`)),
    'and the other way round');

  // Somebody else's entry under the bare id is no reason to wait.
  const c = scenario('claims-c');
  const sidC = 'fpo-claims-session-0003';
  const keyC = fileKey('fpo-jon', sidC);
  queueEntry(c.home, sidC, sidC, 'indigo ledger');
  queueEntry(c.home, keyC, sidC, 'quince press', 'fpo-jon');
  liveClaim(c.home, sidC);
  c.run(keyC);
  kit.assert(!existsSync(join(c.home, 'queue', `${keyC}.json`)) && await has('quince', 'fpo-jon'),
    "while a run of the configured owner's entry of the same session id does not hold another owner's back");
}

// ── set aside, requeued, purged ──────────────────────────────────────

async function testSetAside(kit: TestKit, dir: string): Promise<void> {
  const home = join(dir, 'aside-home');
  for (const sub of ['queue/failed', 'state', 'ingest']) mkdirSync(join(home, sub), { recursive: true });
  const sid = 'fpo-aside-session-0001';
  const key = fileKey('fpo-carol', sid);
  const transcript = (name: string) => join(home, 'ingest', `${name}.jsonl`);
  const entry = (name: string, owner?: string, attempts?: number) => JSON.stringify({
    sessionId: sid, transcriptPath: transcript(name), cwd: 'gateway:fpo-aside', project: 'fpo-aside',
    enqueuedAt: new Date(Date.now() - 3_600_000).toISOString(), ...(attempts ? { attempts } : {}), ...(owner ? { owner } : {}),
  });
  // Carol's entry is set aside; the configured owner has one of the same session id waiting.
  writeFileSync(transcript(key), turns('walnut crate'));
  writeFileSync(join(home, 'queue', 'failed', `${key}.json`), entry(key, 'fpo-carol', 5));
  writeFileSync(transcript(sid), turns('walnut crate'));
  writeFileSync(join(home, 'queue', `${sid}.json`), entry(sid));

  const refusing = join(dir, 'model-refusing.sh');
  writeFileSync(refusing, '#!/bin/sh\ncat >/dev/null\nexit 1\n', { mode: 0o755 });
  const requeue = spawnSync(process.execPath, [EXTRACTOR, '--requeue'], {
    encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, ...kit.childEnv(), JARILO_HOME: home, JARILO_EXTRACT_CMD: refusing, JARILO_LOG_SOURCE: `${kit.LOG_TAG}.files-per-owner-aside` },
  });
  kit.assert(requeue.status === 0 && existsSync(join(home, 'queue', `${key}.json`)) && !existsSync(join(home, 'queue', 'failed', `${key}.json`)),
    `a set-aside entry of another owner is requeued under its key (exit ${requeue.status}: ${requeue.stdout.trim().slice(0, 120)})`);

  // Left by earlier runs, and written now: with them the requeued entries would have had nothing new to extract.
  writeFileSync(join(home, 'state', `${key}.json`), '{"lastProcessedLine":4,"completedAt":"2026-01-01T00:00:00.000Z"}');
  writeFileSync(join(home, 'state', `${sid}.json`), '{"lastProcessedLine":4,"completedAt":"2026-01-01T00:00:00.000Z"}');

  const savedHome = process.env.JARILO_HOME;
  process.env.JARILO_HOME = home;
  try {
    const counted = await purgeOwner('fpo-carol');
    kit.assert(counted.queued === 1, `purge --owner finds her one queued session, and not the configured owner's of the same id (${counted.queued})`);
    await purgeOwner('fpo-carol', { delete: true });
  } finally {
    if (savedHome === undefined) delete process.env.JARILO_HOME; else process.env.JARILO_HOME = savedHome;
  }
  kit.assert(!existsSync(join(home, 'queue', `${key}.json`)) && !existsSync(transcript(key)) && !existsSync(join(home, 'state', `${key}.json`)),
    'purge --owner --all removes her entry, her uploaded transcript and her state file');
  kit.assert(existsSync(join(home, 'queue', `${sid}.json`)) && existsSync(transcript(sid)) && existsSync(join(home, 'state', `${sid}.json`)),
    "and none of the configured owner's, which has the same session id");
  rmSync(home, { recursive: true, force: true });
}
