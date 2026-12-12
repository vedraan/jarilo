// ─── What the tripwires did, read back from pipeline.log ────────────
//
//   npm run patterns:report                 the last 30 days
//   npm run patterns:report -- --days 7     another window
//
// Reads $JARILO_HOME/pipeline.log and nothing else: no store, no model. It
// prints pattern NAMES and numbers only, which is all the audit lines carry.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMain } from '../is-main.js';

const USAGE = 'usage: npm run patterns:report [-- --days <n>]';
const DEFAULT_DAYS = 30;

// The hook's audit lines, after the timestamp. Anchored at both ends, so a line
// that is not exactly one of these shapes is never counted or echoed.
const INJECTION = /^inject status=(ok|ok-legacy|failed|empty)(?: |$)/;
const TIER1_FIRE = /^inject pattern=([a-z0-9-]{3,32}) cue=\d+$/;
const TIER2_FIRE = /^inject pattern=([a-z0-9-]{3,32}) tier=2 semscore=-?\d+\.\d+$/;
const TIER2_SCORE = /^inject pattern=([a-z0-9-]{3,32}) semscore=(-?\d+\.\d+)(?: mode=(?:audit|live) would_fire=([01]))?$/;
// The extractor's run lines: how many fired signals the capture recorded.
const CAPTURE = /^(?:run|sweep) session=\S+ .*? patterns=(\d+)(?: |$)/;

function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function bump(counts: Map<string, number>, name: string): void {
  counts.set(name, (counts.get(name) ?? 0) + 1);
}

function byName<T>(map: Map<string, T>): Array<[string, T]> {
  return [...map].sort(([a], [b]) => a.localeCompare(b));
}

/** The report for the lines of `log` written in the `days` before `now`. */
export function patternsReport(log: string, opts: { days: number; now: number; home: string }): string {
  const since = opts.now - opts.days * 86_400_000;
  const injections = { ok: 0, failed: 0, empty: 0 };
  const tier1 = new Map<string, number>();
  const tier2Fires = new Map<string, number>();
  const tier2 = new Map<string, { scores: number[]; wouldFire: number }>();
  let recorded = 0;

  for (const line of log.split('\n')) {
    const space = line.indexOf(' ');
    const at = Date.parse(line.slice(0, space));
    if (Number.isNaN(at) || at < since) continue;
    const rest = line.slice(space + 1);

    let m: RegExpExecArray | null;
    if ((m = INJECTION.exec(rest))) {
      injections[m[1] === 'failed' ? 'failed' : m[1] === 'empty' ? 'empty' : 'ok']++;
    } else if ((m = TIER1_FIRE.exec(rest))) {
      bump(tier1, m[1]);
    } else if ((m = TIER2_FIRE.exec(rest))) {
      bump(tier2Fires, m[1]);
    } else if ((m = TIER2_SCORE.exec(rest))) {
      const entry = tier2.get(m[1]) ?? { scores: [], wouldFire: 0 };
      entry.scores.push(Number(m[2]));
      if (m[3] === '1') entry.wouldFire++;
      tier2.set(m[1], entry);
    } else if ((m = CAPTURE.exec(rest))) {
      recorded += Number(m[1]);
    }
  }

  const fires = (map: Map<string, number>) => (map.size
    ? byName(map).map(([name, n]) => `  ${name}  fired=${n}`)
    : ['  none']);

  const out = [
    `Pattern tripwires, last ${opts.days} day(s)`,
    '',
    `Injections: ${injections.ok} ok, ${injections.failed} failed, ${injections.empty} empty`,
    '',
    'Tier-1 fires:',
    ...fires(tier1),
    '',
    'Tier-2 scores:',
  ];

  if (tier2.size) {
    for (const [name, { scores, wouldFire }] of byName(tier2)) {
      const sorted = [...scores].sort((a, b) => a - b);
      out.push(`  ${name}  lines=${sorted.length} would_fire=${wouldFire} min=${sorted[0].toFixed(3)} `
        + `median=${median(sorted).toFixed(3)} max=${sorted[sorted.length - 1].toFixed(3)}`);
    }
  } else {
    out.push(
      '  none — tier 2 was not running (or nothing it scored reached 0.60).',
      '  To score prompts without signalling, set JARILO_PATTERN_SEMANTIC=audit, or',
      `  "patternSemantic": "audit" in ${join(opts.home, 'config.json')}. Host sessions only.`,
    );
  }

  if (tier2Fires.size) out.push('', 'Tier-2 fires (signalled):', ...fires(tier2Fires));
  // Engagement is stored on the episode, not logged: only the fired count is here.
  if (recorded) out.push('', `Fired signals recorded at session capture: ${recorded} (engagement is not in this log)`);

  return out.join('\n');
}

// Only when run as a script — importing this module must change nothing.
if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const days = args.length === 0 ? DEFAULT_DAYS
    : args.length === 2 && args[0] === '--days' ? Number(args[1]) : NaN;
  if (!Number.isFinite(days) || days <= 0) {
    console.error(USAGE);
    process.exit(2);
  }

  const home = process.env.JARILO_HOME || join(homedir(), '.jarilo');
  let log = '';
  try {
    log = readFileSync(join(home, 'pipeline.log'), 'utf8');
  } catch (err) {
    // No log yet is an empty one; a log that is there and cannot be read is not.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`Could not read ${join(home, 'pipeline.log')}: ${(err as Error).message}`);
      process.exit(1);
    }
  }
  console.log(patternsReport(log, { days, now: Date.now(), home }));
}
