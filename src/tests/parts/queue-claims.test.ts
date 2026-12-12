// The capture queue: one extractor per entry, five attempts and then set aside,
// an entry rewritten mid-run not deleted, and deferred uploads taken at once.
// Drives the BUILT extractor as child processes, with a JARILO_HOME of its own.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { TestKit } from '../pipeline.test.js';

const FACT_HEAD = 'The marlin turbine is serviced every second Thursday.';
const FACT_TAIL = 'Payroll exports are countersigned by the harbour office.';

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[queue-claims] The capture queue: claims, retries, changed entries, deferred uploads');

  const home = join(kit.fixtureDir, 'qclaims-home');
  const queue = join(home, 'queue');
  const failedDir = join(queue, 'failed');
  const tmp = join(kit.fixtureDir, 'qclaims-tmp');
  mkdirSync(queue, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  const EXTRACTOR = new URL('../../../dist/pipeline/extract.js', import.meta.url).pathname;

  // Stands in for `claude -p`. It records which extractor called it (its parent),
  // and on request sleeps, fails, or changes the queue entry under the run.
  const calls = join(home, 'calls');
  const fake = join(home, 'stand-in.sh');
  const answer = (content: string) =>
    `{"facts":[{"content":"${content}","tier":"mid","tags":["project:qclaims"],"importance":0.6}],"episode":null}`;
  writeFileSync(fake, [
    '#!/bin/sh',
    'prompt=$(cat)',
    `case "$prompt" in *'"verdicts"'*) printf '%s\\n' '{"verdicts":[]}'; exit 0 ;; esac`,
    'echo "$PPID" >> "$QC_CALLS"',
    'if [ -n "$QC_SEEN" ]; then cp "$QC_ENTRY" "$QC_SEEN"; fi',
    'if [ -n "$QC_GROW" ]; then cat "$QC_TURNS" >> "$QC_GROW"; printf \' \' >> "$QC_ENTRY"; fi',
    'if [ -n "$QC_SLEEP" ]; then sleep "$QC_SLEEP"; fi',
    // An answer that cannot be parsed: a failure that uses up an attempt, which a failed model CALL does not.
    `if [ -n "$QC_FAIL" ]; then echo 'stand-in failure'; exit 0; fi`,
    'case "$prompt" in',
    `  *quokka-tail*) printf '%s\\n' '${answer(FACT_TAIL)}' ;;`,
    `  *quokka-head*) printf '%s\\n' '${answer(FACT_HEAD)}' ;;`,
    `  *) printf '%s\\n' '{"facts":[],"episode":null}' ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...kit.childEnv(),
    JARILO_HOME: home,
    JARILO_LOG: join(home, 'jarilo.log'),
    JARILO_LOG_SOURCE: `${kit.LOG_TAG}.queue-claims-test`,
    JARILO_EXTRACT_CMD: fake,
    JARILO_BACKUP: '0',
    TMPDIR: tmp,
    QC_CALLS: calls,
  };

  const run = (args: string[], extra: Record<string, string> = {}) =>
    new Promise<{ status: number | null; stdout: string }>((resolve) => {
      const child = spawn('node', [EXTRACTOR, ...args], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'ignore'] });
      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d.toString(); });
      const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
      child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout }); });
    });

  const until = async (done: () => boolean, ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !done()) await new Promise((resolve) => setTimeout(resolve, 100));
    return done();
  };

  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const turns = (word: string) => [
    { type: 'user', message: { role: 'user', content: `Where is the ${word} manual kept?` } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'In the cabinet.' }] } },
    { type: 'user', message: { role: 'user', content: 'Good, keep that in mind.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } },
  ];
  const transcript = (id: string, ...words: string[]) => kit.writeFixture(`${id}-${words.length}.jsonl`, words.flatMap(turns));

  const entryFile = (id: string) => join(queue, `${id}.json`);
  const claimFile = (id: string) => join(queue, `${id}.claim`);
  const failedFile = (id: string) => join(failedDir, `${id}.json`);
  const enqueue = (id: string, fields: Record<string, unknown> = {}) => {
    writeFileSync(entryFile(id), JSON.stringify({
      sessionId: id, cwd: '/home/ubuntu/qclaims', project: 'qclaims', enqueuedAt: minutesAgo(45), ...fields,
      // Only when the caller brings none: writing it anyway would overwrite theirs, which has the same name.
      transcriptPath: fields.transcriptPath ?? transcript(id, id),
    }));
  };
  const entry = (id: string) => JSON.parse(readFileSync(entryFile(id), 'utf8')) as Record<string, unknown>;
  const text = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
  const claim = (id: string, pid: number, minutes: number) =>
    writeFileSync(claimFile(id), JSON.stringify({ pid, at: minutesAgo(minutes) }));

  const logged = (id: string, what: RegExp) =>
    text(join(home, 'pipeline.log')).split('\n').filter((l) => l.includes(`session=${id} `) && what.test(l));
  const SUCCEEDED = / status=(stored|empty|trivial) /;
  const CLAIMED = / status=skipped reason=claimed project=qclaims$/;
  const reset = () => writeFileSync(calls, '');
  const callers = () => text(calls).split('\n').filter(Boolean);
  const leftovers = () => readdirSync(queue).filter((n) => /\.(claim|takeover|tmp)$/.test(n));
  const dead = spawnSync('true').pid!;

  // ── two extractors, one old entry ──
  enqueue('qclaims-two');
  reset();
  const both = await Promise.all([run(['--sweep'], { QC_SLEEP: '4' }), run(['--sweep'], { QC_SLEEP: '4' })]);
  kit.assert(both.every((r) => r.status === 0) && logged('qclaims-two', SUCCEEDED).length === 1
    && logged('qclaims-two', CLAIMED).length === 1 && !existsSync(entryFile('qclaims-two')),
    `two sweeps started together: one runs the entry, one says it is claimed (${logged('qclaims-two', /status=/).map((l) => l.slice(25, 90)).join(' | ')})`);
  kit.assert(callers().length === 1 && leftovers().length === 0,
    `the model was called for it by one process only, and no claim or takeover file is left (${callers().length} call(s); left: ${leftovers().join(', ') || 'none'})`);

  // ── claims that are and are not live ──
  enqueue('qclaims-dead');
  claim('qclaims-dead', dead, 0);
  await run(['--sweep']);
  kit.assert(logged('qclaims-dead', SUCCEEDED).length === 1 && !existsSync(claimFile('qclaims-dead')),
    'a claim naming a process that is not running is taken over');

  enqueue('qclaims-hour');
  claim('qclaims-hour', process.pid, 61);
  await run(['--sweep']);
  kit.assert(logged('qclaims-hour', SUCCEEDED).length === 1 && !existsSync(claimFile('qclaims-hour')),
    'so is one naming a running process but dated 61 minutes ago');

  enqueue('qclaims-held');
  claim('qclaims-held', process.pid, 0);
  const heldClaim = text(claimFile('qclaims-held'));
  const heldEntry = text(entryFile('qclaims-held'));
  reset();
  await run(['--sweep']);
  const heldRun = await run(['--session', 'qclaims-held']);
  kit.assert(callers().length === 0 && logged('qclaims-held', / sweep session=.*reason=claimed/).length === 1
    && logged('qclaims-held', / run session=.*reason=claimed/).length === 1
    && text(entryFile('qclaims-held')) === heldEntry && text(claimFile('qclaims-held')) === heldClaim,
    'a claim naming a running process and dated now is respected by --sweep and by --session: entry and claim untouched');
  kit.assert(heldRun.status === 0, `being turned away by a claim is not a failure (exit ${heldRun.status})`);
  writeFileSync(claimFile('qclaims-held'), '');
  await run(['--sweep']);
  kit.assert(callers().length === 0 && existsSync(entryFile('qclaims-held')),
    'a claim file just created and still empty is one being written, not a dead one');
  rmSync(claimFile('qclaims-held'), { force: true });
  rmSync(entryFile('qclaims-held'), { force: true });

  // The race below cannot hit the instant between looking at a claim and taking it
  // over, so the rule that closes it is asserted directly.
  enqueue('qclaims-contested');
  claim('qclaims-contested', dead, 0);
  const contested = text(claimFile('qclaims-contested'));
  writeFileSync(`${claimFile('qclaims-contested')}.takeover`, '{}');
  reset();
  await run(['--sweep']);
  kit.assert(callers().length === 0 && logged('qclaims-contested', CLAIMED).length === 1
    && text(claimFile('qclaims-contested')) === contested && existsSync(`${claimFile('qclaims-contested')}.takeover`),
    'a dead claim somebody else is taking over is left to them: skipped, claim and takeover file untouched');
  for (const path of [entryFile('qclaims-contested'), claimFile('qclaims-contested'), `${claimFile('qclaims-contested')}.takeover`]) {
    rmSync(path, { force: true });
  }

  claim('qclaims-orphan', dead, 0);
  claim('qclaims-owned', process.pid, 0);
  const oldTakeover = join(queue, 'qclaims-stuck.claim.takeover');
  writeFileSync(oldTakeover, '{}');
  utimesSync(oldTakeover, new Date(Date.now() - 2 * 3_600_000), new Date(Date.now() - 2 * 3_600_000));
  await run(['--sweep']);
  kit.assert(!existsSync(claimFile('qclaims-orphan')) && existsSync(claimFile('qclaims-owned')) && !existsSync(oldTakeover),
    `a sweep removes a dead claim with no entry and an old takeover file, and keeps a live claim (left: ${leftovers().join(', ')})`);
  rmSync(claimFile('qclaims-owned'), { force: true });

  // ── sixteen processes, one stale claim ──
  enqueue('qclaims-race');
  claim('qclaims-race', dead, 0);
  reset();
  const all = await Promise.all(Array.from({ length: 16 }, () => run(['--sweep'], { QC_SLEEP: '5' })));
  const ran = logged('qclaims-race', SUCCEEDED).length;
  const skipped = logged('qclaims-race', CLAIMED).length;
  kit.assert(all.every((r) => r.status === 0) && callers().length === 1 && ran === 1
    && !existsSync(entryFile('qclaims-race')) && leftovers().length === 0,
    `sixteen processes on one stale claim: exactly one runs it (model called by ${callers().length}; ${ran} ran, ${skipped} skipped as claimed, ${16 - ran - skipped} found nothing to do)`);

  // ── five attempts ──
  const retry = 'qclaims-retry';
  const failing = { QC_FAIL: '1' };
  const backdate = (minutes: number, fields: Record<string, unknown> = {}) =>
    writeFileSync(entryFile(retry), JSON.stringify({ ...entry(retry), ...fields, lastAttemptAt: minutesAgo(minutes) }));
  enqueue(retry);
  reset();
  await run(['--sweep'], failing);
  const once = entry(retry);
  kit.assert(once.attempts === 1 && Date.now() - Date.parse(String(once.lastAttemptAt)) < 60_000
    && logged(retry, / status=failed /).length === 1,
    `a failed run leaves the entry with attempts: 1 and the time of the attempt (${String(once.attempts)}, ${String(once.lastAttemptAt)})`);
  reset();
  await run(['--sweep'], failing);
  kit.assert(callers().length === 0 && entry(retry).attempts === 1, 'a sweep straight afterwards does not retry it');
  backdate(1, { deferred: true });
  await run(['--sweep'], failing);
  kit.assert(callers().length === 0 && entry(retry).attempts === 1,
    'nor if it is a deferred entry: once it has failed, the retry delay applies to it too');
  backdate(31);
  await run(['--sweep'], failing);
  kit.assert(callers().length === 1 && entry(retry).attempts === 2,
    `31 minutes after the last attempt it is retried (attempts ${String(entry(retry).attempts)})`);
  for (let i = 0; i < 2; i++) {
    backdate(31);
    await run(['--sweep'], failing);
  }
  const fourth = entry(retry).attempts;
  backdate(31);
  await run(['--sweep'], failing);
  const abandoned = logged(retry, / sweep session=\S+ status=abandoned attempts=5 error=.*no JSON object.* project=qclaims$/);
  kit.assert(fourth === 4 && !existsSync(entryFile(retry)) && existsSync(failedFile(retry)) && abandoned.length === 1,
    `the fifth failure moves the entry to queue/failed/ and logs status=abandoned attempts=5 (after four: ${String(fourth)})`);
  const modeOf = (path: string) => (existsSync(path) ? (statSync(path).mode & 0o777).toString(8) : 'missing');
  kit.assert(modeOf(failedDir) === '700' && modeOf(failedFile(retry)) === '600',
    `queue/failed/ is 0700 and the file in it 0600 (got ${modeOf(failedDir)} and ${modeOf(failedFile(retry))})`);

  // ── the doctor ──
  const doctor = await import('../../ops/doctor.js');
  const warned = doctor.checkPipeline(home, Date.now());
  kit.assert(warned.level === 'warn' && warned.detail.includes('1 set aside in queue/failed')
    && (warned.remedy ?? '').includes('dist/pipeline/extract.js --requeue'),
    `the doctor warns with the count and names --requeue (${warned.detail})`);
  const doctorHome = join(kit.fixtureDir, 'qclaims-doctor');
  mkdirSync(join(doctorHome, 'queue', 'failed'), { recursive: true });
  const before = doctor.checkPipeline(doctorHome, Date.now());
  writeFileSync(join(doctorHome, 'queue', 'failed', 'one.json'), '{}');
  const after = doctor.checkPipeline(doctorHome, Date.now());
  kit.assert(before.level === 'ok' && after.level === 'warn' && after.detail.includes('1 set aside'),
    'with nothing else wrong, one file in queue/failed/ is what turns the capture-pipeline check into a warning');

  // ── set aside means set aside ──
  const aside = text(failedFile(retry));
  reset();
  await run(['--sweep']);
  kit.assert(callers().length === 0 && text(failedFile(retry)) === aside && !existsSync(entryFile(retry)),
    'a later sweep does not touch what was set aside');

  enqueue(retry, { enqueuedAt: minutesAgo(0) });
  const newer = text(entryFile(retry));
  const blocked = await run(['--requeue']);
  kit.assert(blocked.stdout.includes('requeued 0 entries') && blocked.stdout.includes('1 left')
    && text(entryFile(retry)) === newer && text(failedFile(retry)) === aside,
    `--requeue does not replace a newer entry of the same session with the one set aside (${blocked.stdout.trim()})`);
  rmSync(entryFile(retry), { force: true });

  const seen = join(home, 'seen.json');
  const requeued = await run(['--requeue'], { QC_SEEN: seen, QC_ENTRY: entryFile(retry) });
  const asRun = JSON.parse(text(seen) || '{}') as Record<string, unknown>;
  kit.assert(requeued.status === 0 && requeued.stdout.includes('requeued 1 entry')
    && asRun.sessionId === retry && asRun.attempts === 1,
    `--requeue says how many it moved and brings the entry back with its attempts cleared: the run that follows is the first (${requeued.stdout.trim()})`);
  kit.assert(logged(retry, SUCCEEDED).length === 1 && !existsSync(failedFile(retry)) && !existsSync(entryFile(retry)),
    'and then sweeps: with a model that now answers, the entry is processed');

  // ── an entry rewritten while it runs ──
  const grow = 'qclaims-grow';
  enqueue(grow, { transcriptPath: transcript(grow, 'quokka-head') });
  reset();
  const growing = run(['--session', grow], { QC_SLEEP: '4' });
  await until(() => callers().length > 0, 60_000);
  writeFileSync(entryFile(grow), JSON.stringify({
    ...entry(grow), transcriptPath: transcript(grow, 'quokka-head', 'quokka-tail'), enqueuedAt: minutesAgo(0),
  }));
  const grown = await growing;
  kit.assert(grown.status === 0 && callers().length === 2 && new Set(callers()).size === 1
    && logged(grow, / run session=\S+ status=stored /).length === 2,
    `an entry overwritten mid-run is processed again by the same invocation (${callers().length} calls, ${logged(grow, SUCCEEDED).length} runs)`);
  const { getMemoriesByTag } = await import('../../memory/store.js');
  const stored = (await getMemoriesByTag('project:qclaims')).map((m) => m.content);
  kit.assert(stored.includes(FACT_HEAD) && stored.includes(FACT_TAIL), `facts from both halves are stored (${stored.length} record(s))`);
  kit.assert(!existsSync(entryFile(grow)) && leftovers().length === 0, 'and the queue is empty afterwards');

  const changed = 'qclaims-changed';
  enqueue(changed);
  reset();
  const doomed = run(['--session', changed], { QC_SLEEP: '4', QC_FAIL: '1' });
  await until(() => callers().length > 0, 60_000);
  const replacement = JSON.stringify({ ...entry(changed), enqueuedAt: minutesAgo(0) });
  writeFileSync(entryFile(changed), replacement);
  const doomedRun = await doomed;
  kit.assert(doomedRun.status === 1 && callers().length === 1 && text(entryFile(changed)) === replacement,
    'a failed run writes no attempts into an entry that replaced its own');
  rmSync(entryFile(changed), { force: true });

  const rounds = 'qclaims-rounds';
  const growingTranscript = transcript(rounds, rounds);
  const more = kit.writeFixture(`${rounds}-more.jsonl`, turns('further'));
  enqueue(rounds, { transcriptPath: growingTranscript });
  reset();
  await run(['--session', rounds], { QC_GROW: growingTranscript, QC_TURNS: more, QC_ENTRY: entryFile(rounds) });
  kit.assert(callers().length === 3 && existsSync(entryFile(rounds)) && leftovers().length === 0,
    `an entry that changes during every run gets three rounds, then is left for a later sweep (${callers().length} calls)`);
  rmSync(entryFile(rounds), { force: true });

  // ── deferred entries ──
  enqueue('qclaims-deferred', { deferred: true, enqueuedAt: minutesAgo(0) });
  enqueue('qclaims-fresh', { enqueuedAt: minutesAgo(0) });
  await run(['--sweep']);
  kit.assert(logged('qclaims-deferred', SUCCEEDED).length === 1 && !existsSync(entryFile('qclaims-deferred')),
    'a deferred entry queued just now is taken by the next sweep');
  kit.assert(logged('qclaims-fresh', /status=/).length === 0 && existsSync(entryFile('qclaims-fresh')),
    'one without deferred, queued just now, is left to its own extractor');
  rmSync(entryFile('qclaims-fresh'), { force: true });

  const { ingestTranscript } = await import('../../mcp/gateway-ingest.js');
  const oneLine = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'one' } })}\n`;
  const savedHome = process.env.JARILO_HOME;
  process.env.JARILO_HOME = home;
  try {
    ingestTranscript('qclaims-writer-0001', 'qclaims', oneLine, undefined, true);
    ingestTranscript('qclaims-writer-0002', 'qclaims', oneLine);
  } finally {
    process.env.JARILO_HOME = savedHome;
  }
  kit.assert(entry('qclaims-writer-0001').deferred === true && !('deferred' in entry('qclaims-writer-0002')),
    'the gateway writer puts deferred: true in the entry when told to, and nothing when not');
  await run(['--sweep']);
  kit.assert(!existsSync(entryFile('qclaims-writer-0001')) && existsSync(entryFile('qclaims-writer-0002')),
    'and a sweep takes the deferred one of the two at once');
  rmSync(entryFile('qclaims-writer-0002'), { force: true });

  // ── the real gateway, past its limit ──
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no free port'))));
    });
  });
  const token = randomUUID().replace(/-/g, '');
  const gateway = spawn('node', [new URL('../../../dist/mcp/http-server.js', import.meta.url).pathname], {
    env: {
      ...env,
      ...kit.NO_GATEWAY_TLS,
      JARILO_GATEWAY: '1',
      JARILO_GATEWAY_HOST: '127.0.0.1',
      JARILO_GATEWAY_PORT: String(port),
      JARILO_GATEWAY_TOKEN: token,
      JARILO_INGEST_LIMIT: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let gatewayStderr = '';
  gateway.stderr.on('data', (d) => { gatewayStderr += d.toString(); });
  const upload = (id: string) => fetch(`http://127.0.0.1:${port}/ingest?session=${id}&project=qclaims`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-ndjson' },
    body: oneLine,
  });
  try {
    await until(() => gatewayStderr.includes('Jarilo sandbox gateway on'), 20_000);
    await upload('qclaims-gw-0001');
    // Its extractor must be done before the second arrives, or its sweep could take that too.
    const firstDone = await until(() => !existsSync(entryFile('qclaims-gw-0001')) && !existsSync(claimFile('qclaims-gw-0001')), 60_000);
    await upload('qclaims-gw-0002');
    kit.assert(firstDone && existsSync(entryFile('qclaims-gw-0002')) && entry('qclaims-gw-0002').deferred === true,
      'the entry of an upload past the gateway\'s limit carries deferred: true on disk');
  } finally {
    gateway.kill();
  }
  await run(['--sweep']);
  kit.assert(logged('qclaims-gw-0002', SUCCEEDED).length === 1 && !existsSync(entryFile('qclaims-gw-0002')),
    'and the next sweep processes it without waiting half an hour');
}
