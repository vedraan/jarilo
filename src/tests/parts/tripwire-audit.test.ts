// T77: the semantic tier can run in audit mode — scored and logged, never
// signalled — set by the variable or by config.json, and `patterns:report` reads
// the log back.
//
// Every hook spawned here gets a temp directory and a JARILO_HOME of this part's
// own. Every pattern is invented.

import { sessionDirectory } from '../../session-files.js';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TestKit } from '../pipeline.test.js';

const INJECT = fileURLToPath(new URL('../../hooks/inject-context.mjs', import.meta.url));
const REPORT = fileURLToPath(new URL('../../../dist/ops/patterns-report.js', import.meta.url));
const SIGNAL = '[Jarilo pattern signal — ';

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[tripwire-audit] Tier 2 in audit mode: scored and logged, never signalled; patterns:report');

  const { assert } = kit;
  const base = join(kit.fixtureDir, 'tripwire-audit');
  const tmp = join(base, 'tmp');
  mkdirSync(tmp, { recursive: true });

  const snapshot = [
    { name: 'example-audit-tier1', cues: ['one more tweak'], reaction: 'Tier one', links: [] },
    {
      name: 'example-audit-semantic', cues: ['a cue nobody will ever type'], reaction: 'Ask what the delay protects',
      links: [], exemplarVectors: [[1, 0, 0]],
    },
  ];
  // The exemplar sits on the x axis, so the first component IS the score.
  const stub = kit.makeStubDist('stub-dist-tripwire-audit', 'ok', {
    patterns: JSON.stringify(snapshot),
    embedBody: [
      'const at = (c) => [c, Math.sqrt(1 - c * c), 0];',
      'if (text.includes("paraphrase")) return at(0.85);',
      'if (text.includes("nearby")) return at(0.7);',
      'if (text.includes("verbatim")) return at(0.98);',
      'return [0, 0, 1];',
    ].join('\n  '),
  });
  const embedded = () => {
    try {
      return readFileSync(stub.log, 'utf8').split('\n').filter((l) => l.startsWith('{"embed"')).length;
    } catch { return 0; }
  };

  const long = (s: string) => `${s} ${'and some more ordinary words to carry it past the minimum length'.repeat(2)}`;
  const paraphrase = long('here is a paraphrase of the exemplar');

  let homes = 0;
  /** A JARILO_HOME of its own, so its pipeline.log holds only one scenario. */
  const makeHome = (config?: string) => {
    const home = join(base, `home-${++homes}`);
    mkdirSync(home, { recursive: true });
    if (config !== undefined) writeFileSync(join(home, 'config.json'), config);
    return home;
  };
  const logOf = (home: string) => {
    try { return readFileSync(join(home, 'pipeline.log'), 'utf8'); } catch { return ''; }
  };
  /** The tier-2 score lines of a home, without their timestamps. */
  const scoreLines = (home: string) => logOf(home).split('\n')
    .map((l) => l.slice(l.indexOf(' ') + 1))
    .filter((l) => /^inject pattern=\S+ semscore=/.test(l));

  const marker = (id: string) => join(sessionDirectory(tmp).dir, `jarilo-injected-${id}`);
  const forget = (id: string) => {
    for (const file of readdirSync(sessionDirectory(tmp).dir)) {
      if (file.startsWith(`jarilo-injected-${id}`)) rmSync(join(sessionDirectory(tmp).dir, file), { force: true });
    }
  };

  let sessions = 0;
  const run = (prompt: string, opts: {
    home: string;
    /** JARILO_PATTERN_SEMANTIC. Left out: the variable is not set at all. */
    setting?: string;
    mode?: 'local' | 'gateway';
    /** Run the INJECTION prompt of this session, whatever it left before. */
    inject?: string;
    nodeArgs?: string[];
    env?: Record<string, string>;
  }) => {
    const id = opts.inject ?? `t77-later-${String(++sessions).padStart(4, '0')}`;
    if (opts.inject !== undefined) {
      forget(id);
    } else {
      writeFileSync(marker(id), '');
      writeFileSync(`${marker(id)}.patterns`, JSON.stringify(snapshot));
    }
    const env: NodeJS.ProcessEnv = { ...process.env, ...kit.hookEnv() };
    for (const name of ['JARILO_PATTERN_SEMANTIC', 'JARILO_PATTERN_THRESHOLD', 'JARILO_PATTERN_NAG', 'JARILO_COMPACT_BUDGET']) {
      delete env[name];
    }
    Object.assign(env, { TMPDIR: tmp, JARILO_HOME: opts.home, JARILO_DIST: stub.dist }, opts.env);
    if (opts.setting !== undefined) env.JARILO_PATTERN_SEMANTIC = opts.setting;
    const child = spawnSync('node', [...(opts.nodeArgs ?? []), INJECT, '--mode', opts.mode ?? 'local'], {
      input: JSON.stringify({ session_id: id, prompt, cwd: '/workspace/demo' }), encoding: 'utf8', timeout: 30_000, env,
    });
    const context = child.stdout ? String(JSON.parse(child.stdout).hookSpecificOutput.additionalContext) : '';
    return { id, context, stdout: child.stdout, stderr: child.stderr, status: child.status };
  };

  const scored = (mode: 'audit' | 'live', score: string, would: 0 | 1) =>
    `inject pattern=example-audit-semantic semscore=${score} mode=${mode} would_fire=${would}`;

  // ── audit on the injection prompt: byte-identical to tier 2 off ────
  const injectId = 't77-inject-0001';
  const offHome = makeHome();
  const off = run(paraphrase, { home: offHome, inject: injectId });
  assert(off.context.includes('STUB COMPACT') && !off.context.includes(SIGNAL) && embedded() === 0,
    'tier 2 off: the injection prompt carries no signal and embeds nothing');
  const auditHome = makeHome();
  const audited = run(paraphrase, { home: auditHome, inject: injectId, setting: 'audit' });
  assert(audited.status === 0 && audited.stdout === off.stdout,
    'audit: the injected text is byte-identical to the same run with tier 2 off');
  assert(embedded() === 1 && !existsSync(`${marker(injectId)}.fired`), 'it embeds once and writes no .fired');
  assert(scoreLines(auditHome).join() === scored('audit', '0.850', 1),
    `and audits the score as a would-be fire (got ${JSON.stringify(scoreLines(auditHome))})`);
  assert(!/tier=2/.test(logOf(auditHome)), 'no line claims a tier-2 fire');
  assert(!logOf(auditHome).includes('paraphrase') && !logOf(auditHome).includes('delay protects'),
    'the log carries neither the prompt nor the reaction');

  // ── audit on a later prompt ────────────────────────────────────────
  const laterHome = makeHome();
  const later = run(paraphrase, { home: laterHome, setting: 'audit' });
  assert(later.status === 0 && later.stdout === '' && !existsSync(`${marker(later.id)}.fired`),
    'audit, later prompt: nothing is emitted and nothing recorded');
  assert(scoreLines(laterHome).join() === scored('audit', '0.850', 1), 'the line says mode=audit would_fire=1');
  const tier1 = run(long('one more tweak and a paraphrase'), { home: makeHome(), setting: 'audit' });
  assert(tier1.context.startsWith(`${SIGNAL}"example-audit-tier1"`), 'tier 1 signals as before under audit');

  // ── live ───────────────────────────────────────────────────────────
  const liveHome = makeHome();
  const live = run(paraphrase, { home: liveHome, setting: '1' });
  assert(live.context.startsWith(`${SIGNAL}"example-audit-semantic": matched exemplar.`), 'with 1, the same prompt signals');
  assert(scoreLines(liveHome).join() === scored('live', '0.850', 1), 'and its line says mode=live would_fire=1');
  assert(readFileSync(`${marker(live.id)}.fired`, 'utf8') === '["example-audit-semantic"]', 'and it is recorded in .fired');
  assert(/ inject pattern=example-audit-semantic tier=2 semscore=0\.850\n/.test(logOf(liveHome)),
    'the fire line itself is unchanged');

  // ── below the threshold, and above the band ────────────────────────
  for (const [setting, mode] of [['audit', 'audit'], ['1', 'live']] as const) {
    const home = makeHome();
    const near = run(long('something nearby'), { home, setting });
    assert(near.stdout === '' && scoreLines(home).join() === scored(mode, '0.700', 0),
      `${mode}: a score in the band under the threshold says would_fire=0`);
  }
  const highAudit = makeHome();
  assert(run(long('a verbatim repeat'), { home: highAudit, setting: 'audit' }).stdout === ''
    && scoreLines(highAudit).join() === scored('audit', '0.980', 1),
  'audit: a score above 0.95 is logged too, because it would have fired');
  const highLive = makeHome();
  assert(run(long('a verbatim repeat'), { home: highLive, setting: '1' }).context.startsWith(SIGNAL)
    && scoreLines(highLive).length === 0,
  'live: the band is as before — above 0.95 the fire line alone records it');
  const lowThreshold = makeHome();
  run(long('nothing alike'), { home: lowThreshold, setting: 'audit', env: { JARILO_PATTERN_THRESHOLD: '0.9' } });
  const strict = run(paraphrase, { home: lowThreshold, setting: 'audit', env: { JARILO_PATTERN_THRESHOLD: '0.9' } });
  assert(strict.stdout === '' && scoreLines(lowThreshold).join() === scored('audit', '0.850', 0),
    'would_fire follows JARILO_PATTERN_THRESHOLD');

  // ── where the setting comes from ───────────────────────────────────
  const cases: Array<{ label: string; config?: string; setting?: string; want: 'audit' | 'live' | 'off' }> = [
    { label: 'config "audit", variable unset', config: '{"patternSemantic":"audit"}', want: 'audit' },
    { label: 'config "1", variable unset', config: '{"patternSemantic":"1"}', want: 'live' },
    { label: 'config 1, variable unset', config: '{"patternSemantic":1}', want: 'live' },
    { label: 'config true, variable unset', config: '{"patternSemantic":true}', want: 'off' },
    { label: 'config "Audit", variable unset', config: '{"patternSemantic":"Audit"}', want: 'off' },
    { label: 'variable 1 over config "audit"', config: '{"patternSemantic":"audit"}', setting: '1', want: 'live' },
    { label: 'variable audit over config 1', config: '{"patternSemantic":1}', setting: 'audit', want: 'audit' },
    { label: 'empty variable over config "audit"', config: '{"patternSemantic":"audit"}', setting: '', want: 'off' },
    { label: 'variable 0 over config "audit"', config: '{"patternSemantic":"audit"}', setting: '0', want: 'off' },
    { label: 'broken config.json', config: '{"patternSemantic": "audit"', want: 'off' },
    { label: 'config.json that is null', config: 'null', want: 'off' },
  ];
  for (const c of cases) {
    const home = makeHome(c.config);
    const before = embedded();
    const r = run(paraphrase, { home, setting: c.setting });
    const got = embedded() === before ? 'off' : r.context.startsWith(SIGNAL) ? 'live' : 'audit';
    const lines = scoreLines(home).join();
    assert(r.status === 0 && r.stderr === '' && got === c.want && lines === (c.want === 'off' ? '' : scored(c.want, '0.850', 1)),
      `${c.label}: ${c.want} (got ${got}, ${JSON.stringify(lines)}, stderr ${JSON.stringify(r.stderr)})`);
  }

  // ── gateway mode ignores all of it ─────────────────────────────────
  const gatewayHome = makeHome('{"patternSemantic":"audit"}');
  const beforeGateway = embedded();
  const gateway = [undefined, 'audit', '1'].map((setting) => run(paraphrase, { home: gatewayHome, setting, mode: 'gateway' }));
  assert(gateway.every((r) => r.status === 0 && r.stdout === '') && embedded() === beforeGateway && logOf(gatewayHome) === '',
    'gateway mode: no embed, no signal, no audit line, from the variable or from config.json');

  // ── what a later prompt reads ──────────────────────────────────────
  const probeLog = join(base, 'probe.log');
  const probe = join(base, 'probe.mjs');
  writeFileSync(probe, [
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const append = fs.appendFileSync;',
    'const orig = fs.readFileSync;',
    `fs.readFileSync = function (p, ...rest) { append(${JSON.stringify(probeLog)}, String(p) + "\\n"); return orig.call(this, p, ...rest); };`,
    'syncBuiltinESMExports();',
    '',
  ].join('\n'));
  const reads = (prompt: string, opts: { config?: string; setting?: string }) => {
    rmSync(probeLog, { force: true });
    const r = run(prompt, { home: makeHome(opts.config), setting: opts.setting, nodeArgs: ['--import', pathToFileURL(probe).href] });
    return readFileSync(probeLog, 'utf8').trim().split('\n')
      .map((p) => basename(p).replace(`jarilo-injected-${r.id}`, '')).sort().join(' ');
  };
  const two = '.fired .patterns';
  const three = '.fired .patterns config.json';
  const fromConfig = reads(paraphrase, { config: '{"patternSemantic":"audit"}' });
  assert(fromConfig === three, `set in config.json: the two session files and config.json once (read: ${fromConfig})`);
  const unset = reads(paraphrase, {});
  assert(unset === three, `set nowhere: a long tier-1 miss has to ask config.json to learn that (read: ${unset})`);
  const fromVariable = reads(paraphrase, { config: '{"patternSemantic":"audit"}', setting: '' });
  assert(fromVariable === two, `the variable set, even empty: config.json is not read (read: ${fromVariable})`);
  const short = reads('a short paraphrase', { config: '{"patternSemantic":"audit"}' });
  assert(short === two, `a prompt too short for tier 2: config.json is not read (read: ${short})`);
  const hit = reads(long('one more tweak'), { config: '{"patternSemantic":"audit"}' });
  assert(hit === two, `a tier-1 hit: config.json is not read (read: ${hit})`);

  // ── patterns:report ────────────────────────────────────────────────
  const report = (home: string, args: string[] = []) => spawnSync('node', [REPORT, ...args], {
    encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...kit.childEnv(), JARILO_HOME: home },
  });

  const reportHome = makeHome();
  const stamp = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  const line = (rest: string, daysAgo = 1) => `${stamp(daysAgo)} ${rest}`;
  const score = (name: string, value: string, mode: string, would: 0 | 1, daysAgo = 1) =>
    line(`inject pattern=${name} semscore=${value} mode=${mode} would_fire=${would}`, daysAgo);
  writeFileSync(join(reportHome, 'pipeline.log'), [
    line('inject status=ok chars=100 bytes=200 full=300 patterns=2'),
    line('inject status=ok-legacy chars=100'),
    line('inject status=failed category="store error" detail="inject pattern=example-forged cue=1"'),
    line('inject status=empty'),
    line('inject status=ok chars=100 bytes=200 full=300 patterns=2', 45),
    line('inject pattern=example-audit-tier1 cue=1'),
    line('inject pattern=example-audit-tier1 cue=2'),
    line('inject pattern=example-audit-tier1 cue=1', 45),
    line('inject pattern=example-audit-slow cue=1 status=timeout'),
    score('example-audit-semantic', '0.850', 'audit', 1),
    score('example-audit-semantic', '0.610', 'audit', 0),
    score('example-audit-semantic', '0.720', 'live', 0),
    score('example-audit-semantic', '0.990', 'audit', 1, 45),
    score('example-audit-even', '0.600', 'audit', 0),
    score('example-audit-even', '0.700', 'audit', 0),
    line('inject pattern=example-audit-even tier=2 semscore=0.900'),
    line('run session=aaaaaaaa status=stored extracted=1 goals=0 patterns=2 external=0 episode=x project=demo'),
    line('sweep session=bbbbbbbb status=trivial extracted=0 goals=0 patterns=0 external=0 project=demo'),
    'not a log line',
    '',
  ].join('\n'));

  const month = report(reportHome);
  const out = month.stdout;
  assert(month.status === 0 && out.includes('last 30 day(s)') && out.includes('Injections: 2 ok, 1 failed, 1 empty'),
    `the report counts the injections of the window (status ${month.status}, ${month.stderr})`);
  assert(out.includes('  example-audit-tier1  fired=2') && !out.includes('example-audit-slow') && !out.includes('example-forged'),
    'tier-1 fires per name: a timed-out cue is not one, and a quoted line is not one');
  assert(out.includes('  example-audit-semantic  lines=3 would_fire=1 min=0.610 median=0.720 max=0.850'),
    `count, would-fire and the three score figures per pattern (got ${out})`);
  assert(out.includes('  example-audit-even  lines=2 would_fire=0 min=0.600 median=0.650 max=0.700'),
    'the median of an even number of scores is the mean of the middle two');
  assert(out.includes('Tier-2 fires (signalled):\n  example-audit-even  fired=1')
    && out.includes('Fired signals recorded at session capture: 2 (engagement is not in this log)'),
  'live tier-2 fires, and the fired count the run lines carry');
  const wider = report(reportHome, ['--days', '90']).stdout;
  assert(wider.includes('Injections: 3 ok') && wider.includes('fired=3')
    && wider.includes('lines=4 would_fire=2 min=0.610 median=0.785 max=0.990'), '--days widens the window');

  // What the hook really wrote is what the report reads.
  const fromHook = report(auditHome).stdout;
  assert(fromHook.includes('Injections: 1 ok')
    && fromHook.includes('  example-audit-semantic  lines=1 would_fire=1 min=0.850 median=0.850 max=0.850'),
  `the hook's own audit lines are read back (got ${fromHook})`);

  const quietHome = makeHome();
  writeFileSync(join(quietHome, 'pipeline.log'), `${line('inject status=ok chars=1 bytes=1 full=1 patterns=2')}\n`);
  const quiet = report(quietHome);
  assert(quiet.status === 0 && quiet.stdout.includes('tier 2 was not running')
    && quiet.stdout.includes('JARILO_PATTERN_SEMANTIC=audit')
    && quiet.stdout.includes(`"patternSemantic": "audit" in ${join(quietHome, 'config.json')}`),
  'no tier-2 lines: it says tier 2 was not running and how to turn the audit on');
  const empty = report(makeHome());
  assert(empty.status === 0 && empty.stdout.includes('Injections: 0 ok'), 'no pipeline.log at all is an empty report');
  assert([['--days'], ['--days', '0'], ['--days', 'x'], ['--weeks', '1']].every((args) => report(reportHome, args).status === 2),
    'an argument it does not understand: usage, exit 2');
}
