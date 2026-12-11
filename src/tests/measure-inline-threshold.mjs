// ─── Measure Claude Code's inline additionalContext limit ───────────
//
//   node src/tests/measure-inline-threshold.mjs [size ...]
//
// Why this is committed rather than thrown away: the compact injection budget
// (JARILO_COMPACT_BUDGET) is derived from a CLI behavior, not from anything in
// this repo, so it will go stale without warning when Claude Code changes. This
// script re-derives it in a couple of minutes.
//
// What it measures: a `UserPromptSubmit` hook returning a large
// `additionalContext` is not delivered inline. Past a threshold, Claude Code
// persists the text to a file and hands the model
// `Output too large (…) … Preview (first 2KB)` instead. Everything past the
// preview never reaches the model at all.
//
// How, without disturbing anything: each probe runs `claude -p` with
// CLAUDE_CONFIG_DIR pointed at a scratch directory holding nothing but a
// UserPromptSubmit hook that emits a payload of exactly N bytes, bracketed by
// MEASUREHEAD<n> / MEASURETAIL<n>. The probe then reads the session transcript
// the CLI wrote in that scratch directory and looks for the tail marker: present
// means the whole payload was delivered inline, absent means it was previewed.
//
// It needs no credentials. The hook runs, and the CLI records its
// `hook_additional_context` attachment, before the API call that would need
// logging in — so an unauthenticated run still yields the measurement.
//
// Results as of 2026-10-07, CLI 2.1.292, recorded in SPEC-v0.3.6.md:
// inline and whole up to and including 10000 bytes, previewed from 10001.
//
// One ambiguity this does not settle: the filler is ASCII, so a 10,000-BYTE
// limit and a 10,000-CHARACTER limit are indistinguishable here. The budget is
// enforced in `Buffer.byteLength`, which is the safe side of that — a
// multi-byte-heavy rendering is counted as larger than a character count would
// make it, never smaller. Pass a multi-byte filler through this probe if the
// distinction ever matters.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SIZES = process.argv.slice(2).map(Number).filter((n) => n > 0);
const DEFAULT_SIZES = [1024, 2048, 4096, 6144, 8192, 10000, 10001, 10240, 16384, 24576];
const sizes = SIZES.length ? SIZES : DEFAULT_SIZES;

const root = mkdtempSync(join(tmpdir(), 'jarilo-measure-'));
const cfg = join(root, 'cfg');
const work = join(root, 'work');
const emitter = join(root, 'emit.mjs');
mkdirSync(cfg, { recursive: true });
mkdirSync(work, { recursive: true });

writeFileSync(emitter, [
  'const size = Number(process.env.MEASURE_SIZE || 1024);',
  'const head = `MEASUREHEAD${size}`;',
  'const tail = `MEASURETAIL${size}`;',
  "const filler = 'x'.repeat(Math.max(0, size - head.length - tail.length - 2));",
  'const text = `${head}\\n${filler}\\n${tail}`;',
  // Drain stdin before answering: the hook payload is written to us, and exiting
  // without reading hands the parent EPIPE.
  'process.stdin.resume();',
  "process.stdin.on('end', () => {",
  '  process.stdout.write(JSON.stringify({',
  "    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text },",
  '  }));',
  '  process.exit(0);',
  '});',
  '',
].join('\n'));

writeFileSync(join(cfg, 'settings.json'), `${JSON.stringify({
  hooks: {
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: `node ${emitter}`, timeout: 20 }] }],
  },
}, null, 2)}\n`);

/** The text Claude Code actually handed the model, from its own transcript. */
function deliveredContext() {
  const projects = join(cfg, 'projects');
  let files = [];
  try {
    for (const dir of readdirSync(projects)) {
      for (const name of readdirSync(join(projects, dir))) {
        if (name.endsWith('.jsonl')) files.push(join(projects, dir, name));
      }
    }
  } catch {
    return null;
  }

  for (const file of files) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.attachment?.type !== 'hook_additional_context') continue;
      const content = entry.attachment.content;
      return Array.isArray(content) ? content.join('\n') : String(content ?? '');
    }
  }
  return null;
}

const version = spawnSync('claude', ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? 'unknown';
console.log(`CLI: ${version}\n`);
console.log('bytes\tdelivery\tdelivered_chars');

let largestInline = 0;
for (const size of sizes) {
  rmSync(join(cfg, 'projects'), { recursive: true, force: true });

  spawnSync('claude', ['-p', 'ok', '--model', 'claude-haiku-4-5-20251001', '--disallowed-tools', '*'], {
    cwd: work,
    env: { ...process.env, MEASURE_SIZE: String(size), CLAUDE_CONFIG_DIR: cfg },
    stdio: 'ignore',
    timeout: 120_000,
  });

  const delivered = deliveredContext();
  if (delivered === null) {
    console.log(`${size}\tNO ATTACHMENT\t-`);
    continue;
  }

  const whole = delivered.includes(`MEASURETAIL${size}`);
  const previewed = delivered.includes('Output too large');
  const inline = whole && !previewed;
  if (inline) largestInline = Math.max(largestInline, size);
  console.log(`${size}\t${inline ? 'inline+whole' : 'PERSISTED/preview'}\t${delivered.length}`);
}

console.log(`\nlargest inline payload observed: ${largestInline} bytes`);
console.log(`suggested JARILO_COMPACT_BUDGET (x0.8): ${Math.floor(largestInline * 0.8)}`);

rmSync(root, { recursive: true, force: true });
