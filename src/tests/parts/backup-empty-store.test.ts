// A new install has no collection until something is stored, so the first sweeps found nothing
// to snapshot: HTTP 404, an ERROR in jarilo.log and `backup status=failed` in pipeline.log.
// With no earlier backup that is nothing to back up. Every other failure stays a failure.
// The rules for parts are at the top of version.test.ts.
//
// backup.ts reads its settings when it is loaded, so each case is a child process with a
// collection name and a home of its own. The collection is never `jarilo_memories`, and is
// never created.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestKit } from '../pipeline.test.js';

const BACKUP = new URL('../../../dist/ops/backup.js', import.meta.url).pathname;

interface Ran { code: number | null; out: string; err: string; log: string; home: string }

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[backup-empty-store] An empty new store is nothing to back up, not a failed backup');

  const base = mkdtempSync(join(tmpdir(), 'jarilo-backup-empty-'));
  let n = 0;
  const run = (mode: 'maybe' | 'cli', extra: Record<string, string | undefined>, prepare?: (home: string) => void): Promise<Ran> => {
    const home = join(base, `home-${n++}`);
    mkdirSync(home, { recursive: true });
    prepare?.(home);
    const logFile = join(home, 'jarilo.log');
    const env: NodeJS.ProcessEnv = { ...process.env, ...kit.childEnv(), JARILO_HOME: home, JARILO_LOG: logFile,
      QDRANT_COLLECTION: `jarilo_backup_empty_${process.pid}`, ...extra };
    delete env.JARILO_BACKUP;   // the suite sets 0 for itself
    for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
    const script = mode === 'cli' ? undefined : `
      const { maybeBackup } = await import(${JSON.stringify(BACKUP)});
      console.log('RESULT=' + await maybeBackup(Date.parse('2026-06-01T12:00:00Z')));
      process.exit(0);`;
    const child = script
      ? spawn(process.execPath, ['--input-type=module', '-e', script], { env })
      : spawn(process.execPath, [BACKUP], { env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    return new Promise((resolve) => {
      child.on('close', (code) => resolve({ code, out, err, log: existsSync(logFile) ? readFileSync(logFile, 'utf8') : '', home }));
    });
  };
  const noBackupDirectory = (home: string) => !existsSync(join(home, 'backups'));

  // ── a new, empty store: the real Qdrant, a collection that does not exist ──
  const empty = await run('maybe', {});
  kit.assert(/RESULT=skipped/.test(empty.out) && !/RESULT=failed/.test(empty.out),
    `no collection and no backup: skipped, not failed (${empty.out.trim()} ${empty.err.slice(0, 120)})`);
  kit.assert(!/ERROR|backup failed/.test(empty.log), 'and no ERROR reaches the log');
  kit.assert(/nothing to back up/.test(empty.log) && empty.log.split('\n').filter((l) => /nothing to back up/.test(l)).length === 1,
    'at most one line says why, and it is an info line');
  kit.assert(noBackupDirectory(empty.home), 'no backups directory, no .partial and no lock is left behind');

  // ── `npm run backup`, typed by a person on that store ──
  const person = await run('cli', {});
  kit.assert(person.code === 1 && /nothing to back up yet/i.test(person.out) && person.out.trim().split('\n').length === 1,
    `typed by a person: one sentence that there is nothing to back up yet, exit code 1 (${person.code}: ${person.out.trim()})`);
  kit.assert(!/failed/i.test(`${person.out}${person.err}`) && noBackupDirectory(person.home), 'it does not call that a failure, and writes nothing');

  // ── earlier backups, and the collection is gone: not a new install ──
  const earlier = await run('maybe', {}, (home) => {
    const dir = join(home, 'backups', '2026-01-01T00-00-00Z');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), '{}');
  });
  kit.assert(/RESULT=failed/.test(earlier.out) && /ERROR/.test(earlier.log) && /backup failed/.test(earlier.log),
    `a missing collection with earlier backups present stays failed (${earlier.out.trim()})`);

  // ── a store that answers, but not with "the collection does not exist" ──
  const answers = (status: number, body: string) => new Promise<{ url: string; close: () => void }>((resolve) => {
    const server = createServer((req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body);
    });
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      close: () => server.close(),
    }));
  });
  const refusing = await answers(401, '{"status":{"error":"Invalid api-key"}}');
  const refused = await run('maybe', { QDRANT_URL: refusing.url });
  refusing.close();
  kit.assert(/RESULT=failed/.test(refused.out) && /ERROR/.test(refused.log),
    `refused credentials with no earlier backup: failed, never "nothing to back up" (${refused.out.trim()})`);
  const elsewhere = await answers(404, '404 page not found');
  const other404 = await run('maybe', { QDRANT_URL: elsewhere.url });
  elsewhere.close();
  kit.assert(/RESULT=failed/.test(other404.out) && /ERROR/.test(other404.log),
    `a 404 that does not say the collection is missing: failed (${other404.out.trim()})`);
  const silent = await run('maybe', { QDRANT_URL: 'http://127.0.0.1:9' });
  kit.assert(/RESULT=failed/.test(silent.out) && /ERROR/.test(silent.log), 'a store that does not answer: failed');
}
