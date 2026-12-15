// External memories in a session that runs without permission prompts
// (JARILO_EXTERNAL_UNATTENDED=omit). The rules for parts are at the top of
// version.test.ts.
//
// Three layers, each asserted on its own: the rule (src/external-unattended.ts and
// its copy in the hook, on a table), what a gather does when told to leave
// external records out (a real store, owners of its own, strict mode), and the
// hook in both modes (a stand-in dist, a stand-in gateway, and the real ones).

import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { sessionDirectory } from '../../session-files.js';
import type { TestKit } from '../pipeline.test.js';

const OWNER = 'exu-ann';
const PUBLISHER = 'exu-bea';
const QUERY = 'quillwort ferry timetable';

const T1 = 'The quillwort ferry timetable runs on the hour from the east jetty.';
const T2 = 'The quillwort ferry timetable is posted at the west jetty office.';
const T3 = 'The quillwort ferry timetable changes in the first week of March.';
const T4 = 'The quillwort ferry timetable has a late sailing on Fridays.';
const EXT_A = 'The quillwort ferry timetable was copied off a notice board page.';
const EXT_B = 'The quillwort skipper rota was read off a forum post.';
const EXT_GOAL = 'Photograph every quillwort bed along the canal.';
const EXT_FADE1 = 'Quillwort mat spacing figure one came from a pasted table.';
const EXT_FADE2 = 'Quillwort mat spacing figure two came from a pasted table.';
const TEAM_EXT = 'The quillwort lock keeper answers hails on channel nine.';
const TEAM_OK = 'The quillwort towpath is closed on Mondays.';
const PRIV_EXT = 'The quillwort cellar key hangs behind the second door.';
const OUTSIDE_TAG = 'pagecopy';
const OMITTED_LINE = /^External memories are left out of this session because it runs without permission prompts\. The store holds (\d+) that this session could otherwise be shown\.$/m;

const OUTSIDE_TEXTS = [EXT_A, EXT_B, EXT_GOAL, EXT_FADE1, EXT_FADE2, TEAM_EXT, PRIV_EXT];

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[external-unattended] External memories are left out of sessions without permission prompts, when asked');

  const { assert } = kit;
  const mod = await import('../../external-unattended.js');
  const { runAsOwner } = await import('../../owner.js');
  const { storeMemory, ensureCollection, countExternalShown } = await import('../../memory/store.js');
  const { db } = await import('../../memory/db.js');
  const { shareMemory } = await import('../../memory/team.js');
  const { storeLink } = await import('../../cache/redis.js');
  const { gatherContext, buildContextBundle } = await import('../../memory/inject.js');
  const { patternsReport } = await import('../../ops/patterns-report.js');

  const saved = {
    JARILO_EXTERNAL_UNATTENDED: process.env.JARILO_EXTERNAL_UNATTENDED,
    JARILO_PRIVATE_PROJECTS: process.env.JARILO_PRIVATE_PROJECTS,
    JARILO_REQUIRE_OWNER_CONTEXT: process.env.JARILO_REQUIRE_OWNER_CONTEXT,
    JARILO_GOALS_ALL: process.env.JARILO_GOALS_ALL,
  };
  const savedCwd = process.cwd();
  delete process.env.JARILO_EXTERNAL_UNATTENDED;
  const tmp = join(kit.fixtureDir, 'exu-tmp');
  mkdirSync(tmp, { recursive: true });
  // The ONE place a session's files are named here. The hook's session files may be moved to
  // another directory; every path below goes through this, and each "does not exist" is paired
  // with the same path existing in a session that works, so a moved file cannot pass for a test.
  const sessionDir = () => sessionDirectory(tmp).dir;
  const sessionFile = (id: string, suffix = '') => join(sessionDir(), `jarilo-injected-${id}${suffix}`);

  try {
    // ════ 1. The rule ════════════════════════════════════════════════
    const MODES = ['default', 'manual', 'plan', 'acceptEdits', 'dontAsk', 'bypassPermissions', 'auto', 'someFutureMode'];
    const expectedUnattended: Record<string, boolean> = {
      default: false, manual: false, plan: false, acceptEdits: false, dontAsk: false,
      bypassPermissions: true, auto: true, someFutureMode: true,
    };
    assert(MODES.every((m) => mod.modeIsUnattended(m) === expectedUnattended[m]),
      'bypassPermissions and auto are unattended; default, manual, plan, acceptEdits and dontAsk are attended; a mode in neither list is unattended');
    assert(mod.omitExternalFor(undefined, 'omit') === false && mod.omitExternalFor('auto', 'off') === false
      && mod.omitExternalFor('auto', 'omit') === true && mod.omitExternalFor('plan', 'omit') === false,
      'no mode means the setting has no effect; setting off means no omission whatever the mode');
    assert(mod.cleanMode('auto') === 'auto' && mod.cleanMode(undefined) === undefined && mod.cleanMode('') === undefined
      && mod.cleanMode('x y; rm') === 'unrecognised' && mod.cleanMode(7) === 'unrecognised',
      'a mode a caller states is taken as it is when it is a name, and as an unrecognised (unattended) one when it is not');

    assert(mod.gatewayOmits(undefined, 'omit') === true && mod.gatewayOmits('auto', 'omit') === true
      && mod.gatewayOmits('plan', 'omit') === false && mod.gatewayOmits(undefined, 'off') === false && mod.gatewayOmits('auto', 'off') === false,
      "a gateway whose own setting is omit omits for a request that names no mode, and for an unattended one; never when it is off, or for an attended mode");

    // The setting: environment over config.json, unset and empty off, anything else on.
    const home = join(kit.fixtureDir, 'exu-home');
    mkdirSync(home, { recursive: true });
    const config = (value: unknown) => writeFileSync(join(home, 'config.json'), JSON.stringify(value === undefined ? {} : { externalUnattended: value }));
    const setting = (env: Record<string, string | undefined>) => {
      const notes: string[] = [];
      const value = mod.externalUnattendedSetting({ env: env as NodeJS.ProcessEnv, home, note: (m) => notes.push(m) });
      return { value, notes };
    };
    rmSync(join(home, 'config.json'), { force: true });
    assert(setting({}).value === 'off' && setting({ JARILO_EXTERNAL_UNATTENDED: '' }).value === 'off',
      'with no file, unset or empty is off, and says nothing');
    config('omit');
    assert(setting({}).value === 'omit' && setting({ JARILO_EXTERNAL_UNATTENDED: '' }).value === 'off'
      && setting({ JARILO_EXTERNAL_UNATTENDED: 'omit' }).value === 'omit',
      'config.json is read when the variable is unset; the variable, empty included, wins over it');
    config('');
    assert(setting({}).value === 'off' && setting({ JARILO_EXTERNAL_UNATTENDED: 'omit' }).value === 'omit',
      'an empty value in config.json is off, and the variable still wins');
    const typo = setting({ JARILO_EXTERNAL_UNATTENDED: 'omitt' });
    assert(typo.value === 'omit' && typo.notes.length === 1 && !typo.notes[0].includes('\n'),
      'a mistyped value counts as omit, with one line');
    config('Omit');
    const typoConfig = setting({});
    assert(typoConfig.value === 'omit' && typoConfig.notes.length === 1, 'and so does one in config.json');
    writeFileSync(join(home, 'config.json'), '{not json');
    const broken = setting({});
    assert(broken.value === 'omit' && broken.notes.length === 1, 'a config.json that cannot be read is not "off" either');
    rmSync(join(home, 'config.json'), { force: true });
    // JARILO_HOME set to an empty string is not set: the default home is read, as the hook reads it.
    const savedHome = process.env.HOME;
    const fakeHome = join(kit.fixtureDir, 'exu-userhome');
    mkdirSync(join(fakeHome, '.jarilo'), { recursive: true });
    writeFileSync(join(fakeHome, '.jarilo', 'config.json'), JSON.stringify({ externalUnattended: 'omit' }));
    process.env.HOME = fakeHome;
    try {
      const emptyHome = mod.externalUnattendedSetting({ env: { JARILO_HOME: '' } as NodeJS.ProcessEnv, note: () => undefined });
      assert(emptyHome === 'omit', 'an empty JARILO_HOME is "not set": the default home is used (not the current directory)');
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }

    // ════ 2. What a gather does ═════════════════════════════════════
    await ensureCollection();
    process.env.JARILO_REQUIRE_OWNER_CONTEXT = '1';
    process.env.JARILO_PRIVATE_PROJECTS = 'example-private';
    delete process.env.JARILO_GOALS_ALL;
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    const stale = (extra: Record<string, unknown> = {}) => ({ createdAt: daysAgo(30), lastAccessed: daysAgo(30), ...extra });
    const mk = (content: string, tags: string[], extra: Record<string, unknown> = {}, owner = OWNER) => runAsOwner(owner, () => storeMemory({
      content, tier: 'mid', tags, sessionId: 's-exutest', importance: 0.7, ...extra,
    } as Parameters<typeof storeMemory>[0]));

    const open = 'project:example-open';
    const trusted = [];
    for (const text of [T1, T2, T3, T4]) trusted.push(await mk(text, [open], { extraPayload: stale() }));
    const extA = await mk(EXT_A, [open, OUTSIDE_TAG], { origin: 'external', extraPayload: stale() });
    // Reached only through a link: below the search floor on importance.
    const extB = await mk(EXT_B, [open, OUTSIDE_TAG], { origin: 'external', importance: 0.05, extraPayload: stale() });
    await storeLink({ sourceId: trusted[0].id, targetId: extB.id, linkType: 'related_to' });
    const extGoal = await mk(EXT_GOAL, ['goal:active', open, OUTSIDE_TAG], { origin: 'external', progressAt: daysAgo(30), extraPayload: stale() });
    const extFade1 = await mk(EXT_FADE1, [open, 'fadequill', OUTSIDE_TAG], { origin: 'external', importance: 0.11, extraPayload: stale() });
    const extFade2 = await mk(EXT_FADE2, [open, 'fadequill', OUTSIDE_TAG], { origin: 'external', importance: 0.11, extraPayload: stale() });
    const privExt = await mk(PRIV_EXT, ['project:example-private', OUTSIDE_TAG], { origin: 'external', extraPayload: stale() });

    const teamExtSource = await mk(TEAM_EXT, [open, OUTSIDE_TAG], { origin: 'external' }, PUBLISHER);
    const teamOkSource = await mk(TEAM_OK, [open], {}, PUBLISHER);
    const teamExt = await runAsOwner(PUBLISHER, () => shareMemory(teamExtSource.id));
    const teamOk = await runAsOwner(PUBLISHER, () => shareMemory(teamOkSource.id));
    if (teamExt.status !== 'published' || teamOk.status !== 'published') throw new Error('setup: a team record was not published');

    const lastAccessed = async (ids: string[]) => {
      const rows = new Map<string, string>();
      for (const owner of [OWNER, '@team']) {
        for (const p of await runAsOwner(owner, () => db.scrollAll({ with_payload: ['lastAccessed'], limit: 200 }))) {
          rows.set(String(p.id), String((p.payload as Record<string, unknown>).lastAccessed));
        }
      }
      return ids.map((id) => rows.get(id));
    };
    const omittedIds = [extA.id, extB.id, extGoal.id, extFade1.id, extFade2.id, teamExt.id, privExt.id];
    const gather = (project: string, topK: number, omit: boolean) =>
      runAsOwner(OWNER, () => gatherContext(QUERY, topK, project, false, project, undefined, omit ? { omitExternal: true } : undefined));
    const texts = (parts: Awaited<ReturnType<typeof gather>>) => [
      ...parts.uniqueDirect, ...parts.uniqueLinked, ...parts.crossProjectDirect, ...parts.crossProjectLinked,
    ].map((r) => r.memory);
    const bundle = (project: string, topK: number, omit: boolean, budgetBytes = 60_000) =>
      runAsOwner(OWNER, () => buildContextBundle(QUERY, topK, project, {
        consolidate: false, budgetBytes, sessionProject: project, ...(omit ? { omitExternal: true } : {}),
      }));
    const shownLog = join(process.env.JARILO_HOME!, 'shown.log');
    const shownLogText = () => (existsSync(shownLog) ? readFileSync(shownLog, 'utf8') : '');

    // The control: asked for nothing, a session is shown outside content, in every place it reaches.
    const control = await bundle('example-open', 5, false);
    const controlParts = await gather('example-open', 5, false);
    assert(control.full.includes(EXT_A) && control.full.includes(EXT_GOAL) && control.full.includes(OUTSIDE_TAG)
      && !control.full.includes(PRIV_EXT) && !OMITTED_LINE.test(control.full) && !OMITTED_LINE.test(control.compact),
      'without the option, outside memories, goal and tags are shown as before, and no line says anything was left out');
    assert(texts(controlParts).some((m) => m.content === EXT_A)
      && (controlParts.intuitionSignals?.fadingTopics ?? []).some((t) => t.topic === 'fadequill'),
      'the setup is sound: an external fact is a direct hit, and its tag is a fading topic');
    const linkedControl = await gather('example-open', 20, false);
    assert(texts(linkedControl).some((m) => m.id === extB.id), 'and one is reached through a link');

    // What showing did so far is the baseline: an omitting gather must add nothing to it.
    const touchedBefore = await lastAccessed(omittedIds);
    const shownBefore = shownLogText();
    const omitted = await gather('example-open', 5, true);
    const shownTexts = texts(omitted).map((m) => m.content);
    assert(shownTexts.length === 5 && shownTexts.every((t) => [T1, T2, T3, T4, TEAM_OK].includes(t)),
      `with the option, no external record is retrieved, and the places it would have held go to the next results (${shownTexts.length}/5)`);
    const omittedWide = await gather('example-open', 20, true);
    assert(!texts(omittedWide).some((m) => omittedIds.includes(m.id)),
      'a record reached only through a link, a team copy and a goal are left out as well');
    assert(JSON.stringify(await lastAccessed(omittedIds)) === JSON.stringify(touchedBefore)
      && !shownLogText().slice(shownBefore.length).includes(teamExt.id),
      'showing does not touch an omitted record, nor record that a team copy of one was shown');
    assert((omittedWide.intuitionSignals?.fadingTopics ?? []).every((t) => t.topic !== 'fadequill'),
      'the topic names in the intuition signals come from the records that remain');
    assert(omittedWide.goals.every((g) => g.content !== EXT_GOAL) && omittedWide.otherGoals.every((g) => g.content !== EXT_GOAL)
      && controlParts.goals.some((g) => g.content === EXT_GOAL),
      'an external goal is not on the board, and without the option it is');

    // Both renderings, in a small budget and a large one.
    for (const [label, budget] of [['large', 60_000], ['small', 500]] as const) {
      const b = await bundle('example-open', 20, true, budget);
      const bare = [b.full, b.compact].map((t) => OUTSIDE_TEXTS.concat([OUTSIDE_TAG]).filter((x) => t.includes(x)));
      assert(bare[0].length === 0 && bare[1].length === 0,
        `${label} budget: neither rendering carries an omitted record's text or tag (${bare.flat().join(' | ')})`);
      assert(OMITTED_LINE.test(b.full) && OMITTED_LINE.test(b.compact),
        `${label} budget: both renderings say external memories were left out`);
      assert(b.compact.trimEnd().endsWith('(compact view — full context: <full-context-path>)'),
        `${label} budget: the pointer is still the last line`);
    }
    const wide = await bundle('example-open', 20, true);
    const said = Number(OMITTED_LINE.exec(wide.full)?.[1]);
    assert(said === 6 && Number(OMITTED_LINE.exec(wide.compact)?.[1]) === 6,
      `the line counts what the store holds that the session could otherwise be shown — six, and not the private project's (${said})`);
    const fromPrivate = await runAsOwner(OWNER, () => countExternalShown({ visibleTo: 'example-private' }));
    const fromNone = await runAsOwner(OWNER, () => countExternalShown({ visibleTo: null }));
    assert(fromPrivate === 7 && fromNone === 6,
      `a session of the private project is counted its own record, one with no project is not (${fromPrivate} / ${fromNone})`);
    const wideControl = await bundle('example-open', 20, false);
    assert(wideControl.full.includes(EXT_B) && wideControl.full.includes(TEAM_EXT) && wideControl.full.includes(EXT_FADE1)
      && !wideControl.full.includes(PRIV_EXT),
      'in a plain session every one of them is shown, a private project\'s excepted');
    assert(wide.full.includes(TEAM_OK) && wide.full.includes(T1),
      'a team record that is not external stays, and so does what is trusted');
    assert(shownLogText().slice(shownBefore.length).includes(teamExt.id),
      'the control: showing a team copy without the option is recorded (the check above is not vacuous)');

    // The deterministic rendering: nothing changes when nothing is asked.
    const again = await bundle('example-open', 5, false);
    const explicit = await runAsOwner(OWNER, () => buildContextBundle(QUERY, 5, 'example-open', {
      consolidate: false, budgetBytes: 60_000, sessionProject: 'example-open', omitExternal: false,
    }));
    assert(again.full === explicit.full && again.compact === explicit.compact,
      'omitExternal: false renders byte for byte what no option renders');

    // ════ 3. The hook, local mode, a stand-in dist ═══════════════════
    const stubDist = (name: string, honours: boolean) => {
      const dist = join(kit.fixtureDir, name);
      const log = join(kit.fixtureDir, `${name}.log`);
      mkdirSync(join(dist, 'hooks'), { recursive: true });
      writeFileSync(join(dist, 'package.json'), '{"type":"module"}\n');
      const line = 'External memories are left out of this session because it runs without permission prompts. The store holds 2 that this session could otherwise be shown.';
      writeFileSync(join(dist, 'hooks', 'inject-local.js'), [
        'import { appendFileSync } from "node:fs";',
        'export function projectForDirectory(cwd) { return cwd.split("/").filter(Boolean).pop() ?? ""; }',
        'export async function loadContextModules() {}',
        'export async function prepareStore() {}',
        'export async function contextBundle(query, topK, project, opts) {',
        `  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ opts }) + "\\n");`,
        // A build that knows the option confirms in a field of the bundle. One that does not shows the
        // line anyway, as stored text could: the hook must not take that for a confirmation.
        `  const omitted = ${honours ? 'opts.omitExternal === true' : 'false'};`,
        `  const said = ${honours ? 'omitted' : 'true'} ? ${JSON.stringify(line)} + "\\n\\n" : "";`,
        '  return { full: said + "STUB FULL", compact: "STUB COMPACT\\n\\n" + said + "(compact view — full context: <full-context-path>)", patterns: "[]", ...(omitted ? { externalOmitted: true } : {}) };',
        '}',
        '',
      ].join('\n'));
      return { dist, log };
    };
    const honouring = stubDist('exu-dist-new', true);
    const stale_ = stubDist('exu-dist-stale', false);
    const optsLogged = (log: string) => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
      .map((l) => (JSON.parse(l) as { opts: Record<string, unknown> }).opts);
    let counter = 0;
    const sid = () => `exu-session-${String(++counter).padStart(4, '0')}`;
    const release = (id: string) => {
      for (const f of readdirSync(dirname(sessionFile(id)))) {
        if (f.startsWith(basename(sessionFile(id)))) rmSync(join(dirname(sessionFile(id)), f), { force: true });
      }
    };
    const localHook = async (id: string, mode: string | undefined, env: Record<string, string>, dist = honouring) => {
      const payload: Record<string, unknown> = { session_id: id, prompt: QUERY, cwd: '/workspace/example-open' };
      if (mode !== undefined) payload.permission_mode = mode;
      return kit.runInjectHook('local', payload, {
        TMPDIR: tmp, JARILO_DIST: dist.dist, JARILO_HOME: join(kit.fixtureDir, 'exu-hook-home'), ...env,
      });
    };
    mkdirSync(join(kit.fixtureDir, 'exu-hook-home'), { recursive: true });

    // Off by default: the same bytes with a mode as without one.
    const idOff = sid();
    const plain = await localHook(idOff, undefined, { JARILO_EXTERNAL_UNATTENDED: '' });
    release(idOff);
    const withMode = await localHook(idOff, 'bypassPermissions', { JARILO_EXTERNAL_UNATTENDED: '' });
    release(idOff);
    const withModeUnset = await localHook(idOff, 'auto', {});
    release(idOff);
    assert(plain.status === 0 && plain.stdout.length > 0 && plain.stdout === withMode.stdout && plain.stdout === withModeUnset.stdout
      && plain.stderr === withMode.stderr,
      'setting off or unset: what is injected, and what is said on stderr, is the same with a permission mode as without one');
    assert(optsLogged(honouring.log).every((o) => !('omitExternal' in o)),
      'and the built code is not asked for anything new');

    // The table, through the hook's own copy of the rule.
    const rows: string[] = [];
    for (const setting_ of ['', 'omit'] as const) {
      for (const mode of MODES) {
        const id = sid();
        const before = optsLogged(honouring.log).length;
        const run = await localHook(id, mode, { JARILO_EXTERNAL_UNATTENDED: setting_ });
        const asked = optsLogged(honouring.log).slice(before).some((o) => o.omitExternal === true);
        const expected = mod.omitExternalFor(mode, setting_ === 'omit' ? 'omit' : 'off');
        if (asked !== expected || run.status !== 0) rows.push(`${mode}/${setting_ || 'unset'}: asked ${asked}, rule says ${expected}`);
        const ctx = JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string;
        if (ctx.includes('left out of this session') !== expected) rows.push(`${mode}/${setting_ || 'unset'}: line ${!expected}`);
      }
    }
    assert(rows.length === 0,
      `the hook and src/external-unattended.ts agree on all ${MODES.length * 2} combinations of mode and setting (${rows.join('; ')})`);
    const hookSource = readFileSync(kit.INJECT_HOOK, 'utf8');
    const copiedModes = /const ATTENDED_MODES = \[([^\]]*)\]/.exec(hookSource)?.[1].split(',').map((s) => s.trim().replace(/'/g, '')) ?? [];
    const copiedConfirmation = /const EXTERNAL_OMITTED_CONFIRMATION = '([^']*)'/.exec(hookSource)?.[1];
    assert(JSON.stringify(copiedModes) === JSON.stringify(mod.ATTENDED_MODES) && copiedConfirmation === mod.EXTERNAL_OMITTED_CONFIRMATION
      && !hookSource.includes('EXTERNAL_OMITTED_PREFIX') && mod.externalOmittedLine(4).startsWith(mod.EXTERNAL_OMITTED_PREFIX),
      "the hook's copies of the attended modes and of the confirmation are the module's, and the hook checks no readable line");

    // Said, audited, counted.
    const idOn = sid();
    const on = await localHook(idOn, 'bypassPermissions', { JARILO_EXTERNAL_UNATTENDED: 'omit' });
    const auditLines = readFileSync(join(kit.fixtureDir, 'exu-hook-home', 'pipeline.log'), 'utf8').trim().split('\n');
    const okLine = auditLines.filter((l) => l.includes(' inject status=ok ')).pop() ?? '';
    assert(/ status=ok .* external=omitted$/.test(okLine)
      && auditLines.filter((l) => l.includes(' inject status=ok ') && !l.endsWith('external=omitted')).length >= 1,
      'the audit line of an injection that left them out ends in external=omitted, and no other does');
    const report = patternsReport(auditLines.join('\n'), { days: 1, now: Date.now() + 60_000, home: join(kit.fixtureDir, 'exu-hook-home') });
    assert(/Injections: \d+ ok/.test(report) && Number(/Injections: (\d+) ok/.exec(report)?.[1]) === auditLines.filter((l) => / inject status=ok /.test(l)).length,
      'and the patterns report still counts it as an injection that worked');
    void on;

    // Mistyped, no mode, unknown mode.
    const mistyped = await localHook(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: 'omitt' });
    assert(/"omitt"|is not "omit"/.test(mistyped.stderr) && mistyped.stderr.trim().split('\n').length === 1
      && JSON.parse(mistyped.stdout).hookSpecificOutput.additionalContext.includes('left out of this session'),
      'a mistyped setting leaves them out, with one line on stderr');
    const noMode = await localHook(sid(), undefined, { JARILO_EXTERNAL_UNATTENDED: 'omit' });
    assert(noMode.stderr.trim().split('\n').length === 1 && /no permission mode/.test(noMode.stderr)
      && !JSON.parse(noMode.stdout).hookSpecificOutput.additionalContext.includes('left out of this session'),
      'with the setting on and no mode in the payload it has no effect, and one stderr line says so');
    const unknown = await localHook(sid(), 'a mode nobody knows!', { JARILO_EXTERNAL_UNATTENDED: 'omit' });
    assert(JSON.parse(unknown.stdout).hookSpecificOutput.additionalContext.includes('left out of this session'),
      'a mode that is not even a name counts as unattended');

    // config.json: the file is read by the hook too, and the variable wins.
    const hookHome = join(kit.fixtureDir, 'exu-hook-home');
    writeFileSync(join(hookHome, 'config.json'), JSON.stringify({ externalUnattended: 'omit' }));
    const fromFile = await localHook(sid(), 'auto', {});
    const overridden = await localHook(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: '' });
    rmSync(join(hookHome, 'config.json'), { force: true });
    const lineIn = (run: { stdout: string }) => JSON.parse(run.stdout).hookSpecificOutput.additionalContext.includes('left out of this session');
    assert(lineIn(fromFile) === true && lineIn(overridden) === false,
      'config.json sets it for the hook, and the variable, empty or not, wins');

    // A build that does not know the option must not pass for one that does.
    const staleRun = await localHook(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: 'omit' }, stale_);
    const staleCtx = JSON.parse(staleRun.stdout).hookSpecificOutput.additionalContext as string;
    assert(staleCtx.startsWith('[Jarilo memory unavailable — build error.') && !staleCtx.includes('STUB COMPACT'),
      'a dist that answers a request to omit without confirming it — though its text shows the line — injects nothing but the marker: build error');
    assert(!/manual fallback/.test(staleCtx) && /Do not call memory_load/.test(staleCtx),
      'and that marker does not send the model to memory_load, whose ordinary answer holds what was to be left out');
    const ordinaryFailure = await localHook(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: '', JARILO_DIST: '/nonexistent-dist' });
    assert(/use memory_load as the manual fallback/.test(JSON.parse(ordinaryFailure.stdout).hookSpecificOutput.additionalContext),
      'any other failure still offers memory_load as the fallback');

    // ════ 4. The hook, gateway mode ═════════════════════════════════
    const oldGateway = await kit.startStubGateway('ok');
    const oldHome = kit.makeGatewayHome('exu-gw-old', oldGateway.url, { project: 'example-open' });
    const viaGateway = (id: string, mode: string | undefined, env: Record<string, string>, home: string) => {
      const payload: Record<string, unknown> = { session_id: id, prompt: QUERY, cwd: '/workspace/example-open' };
      if (mode !== undefined) payload.permission_mode = mode;
      return kit.runInjectHook('gateway', payload, { TMPDIR: tmp, HOME: home, ...env });
    };
    const lastArgs = (gw: { requests: Array<Record<string, unknown>> }) =>
      ((gw.requests[gw.requests.length - 1]?.params as Record<string, unknown>)?.arguments ?? {}) as Record<string, unknown>;

    await viaGateway(sid(), 'bypassPermissions', { JARILO_EXTERNAL_UNATTENDED: '' }, oldHome);
    const offArgs = lastArgs(oldGateway);
    await viaGateway(sid(), undefined, { JARILO_EXTERNAL_UNATTENDED: '' }, oldHome);
    const noModeArgs = lastArgs(oldGateway);
    assert(offArgs.permissionMode === 'bypassPermissions' && !('omitExternal' in offArgs)
      && !('permissionMode' in noModeArgs) && !('omitExternal' in noModeArgs),
      'the hook sends the mode whenever the payload has one, and omitExternal only when its own setting decided');
    await viaGateway(sid(), 'plan', { JARILO_EXTERNAL_UNATTENDED: 'omit' }, oldHome);
    const attendedArgs = lastArgs(oldGateway);
    assert(attendedArgs.permissionMode === 'plan' && !('omitExternal' in attendedArgs),
      'an attended mode is sent as it is, with nothing asked for');
    const idOld = sid();
    const tooOld = await viaGateway(idOld, 'auto', { JARILO_EXTERNAL_UNATTENDED: 'omit' }, oldHome);
    const tooOldCtx = JSON.parse(tooOld.stdout).hookSpecificOutput.additionalContext as string;
    assert(lastArgs(oldGateway).omitExternal === true && lastArgs(oldGateway).permissionMode === 'auto'
      && tooOldCtx.startsWith('[Jarilo memory unavailable — gateway too old.') && /update the gateway's checkout/.test(tooOldCtx)
      && /build it and restart it, or rebuild the gateway's image/.test(tooOldCtx) && !tooOldCtx.includes('STUB COMPACT')
      && !/manual fallback/.test(tooOldCtx) && /Do not call memory_load/.test(tooOldCtx) && !existsSync(sessionFile(idOld, '.context')) && existsSync(sessionFile(idOld)),
      'asked to omit and answered by a gateway that does not say it did: nothing is injected but the marker "gateway too old"');
    await oldGateway.close();

    // In a session that is to omit, NO failure sends the model to memory_load; in one that omits nothing, every text is as before.
    const dead = kit.makeGatewayHome('exu-gw-dead', 'http://127.0.0.1:1/mcp', { project: 'example-open' });
    const noToken = join(kit.fixtureDir, 'exu-gw-noreg');
    mkdirSync(noToken, { recursive: true });
    writeFileSync(join(noToken, '.claude.json'), JSON.stringify({ mcpServers: { jarilo: { type: 'http', url: 'http://127.0.0.1:1/mcp' } } }));
    const stubs = { unauthorized: await kit.startStubGateway('unauthorized'), rpc: await kit.startStubGateway('rpc-error'), tool: await kit.startStubGateway('tool-error') };
    const homeOf = (name: string, gw: { url: string }) => kit.makeGatewayHome(`exu-gw-${name}`, gw.url, { project: 'example-open' });
    const throwing = kit.makeStubDist('exu-dist-throw', 'throw');
    const hanging = kit.makeStubDist('exu-dist-hang', 'hang');
    const failures: Array<{ label: string; omitOnly?: boolean; run: (setting: string) => Promise<{ stdout: string }> }> = [
      { label: 'build error', run: (v) => localHook(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: v, JARILO_DIST: '/nonexistent-dist' }) },
      { label: 'store error (local)', run: (v) => localHook(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: v }, throwing) },
      { label: 'timeout (gather)', omitOnly: true, run: (v) => localHook(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: v }, hanging) },
      { label: 'gateway unreachable', run: (v) => viaGateway(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: v }, dead) },
      { label: 'registration', run: (v) => viaGateway(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: v }, noToken) },
      { label: 'gateway HTTP 401', run: (v) => viaGateway(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: v }, homeOf('unauth', stubs.unauthorized)) },
      { label: 'store error (rpc error)', run: (v) => viaGateway(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: v }, homeOf('rpc', stubs.rpc)) },
      { label: 'store error (tool error)', run: (v) => viaGateway(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: v }, homeOf('tool', stubs.tool)) },
    ];
    const wrong: string[] = [];
    for (const f of failures) {
      for (const v of f.omitOnly ? ['omit'] : ['omit', '']) {
        const marker = JSON.parse((await f.run(v)).stdout).hookSpecificOutput.additionalContext as string;
        const advises = /use memory_load/i.test(marker);
        if (!marker.startsWith('[Jarilo memory unavailable — ')) wrong.push(`${f.label}/${v || 'off'}: not a marker`);
        else if (v === 'omit' && (advises || !/Do not call memory_load/.test(marker))) wrong.push(`${f.label}/omit: ${marker.slice(-140)}`);
        else if (v === '' && (!/use memory_load as the manual fallback/.test(marker) || /Do not call memory_load/.test(marker))) wrong.push(`${f.label}/off: changed`);
      }
    }
    assert(wrong.length === 0,
      `every kind of failure of a session that is to omit leaves out the advice to call memory_load, and one that omits nothing is unchanged (${failures.length} kinds; ${wrong.join('; ')})`);
    for (const gw of Object.values(stubs)) await gw.close();

    // A session directory that cannot be used: main's marker for it, and in an omitting session without the advice.
    const uid = process.getuid?.() ?? 0;
    const openDir = join(kit.fixtureDir, 'exu-badtmp-open');
    mkdirSync(join(openDir, `jarilo-${uid}`), { recursive: true });
    chmodSync(join(openDir, `jarilo-${uid}`), 0o755);
    const missingDir = join(kit.fixtureDir, 'exu-badtmp-none', 'x');
    const badPlaces: Array<[string, string]> = [['session files', openDir], ['session directory', missingDir]];
    const directoryWrong: string[] = [];
    for (const [category, place] of badPlaces) {
      for (const v of ['omit', '']) {
        const marker = JSON.parse((await localHook(sid(), 'auto', { JARILO_EXTERNAL_UNATTENDED: v, TMPDIR: place })).stdout)
          .hookSpecificOutput.additionalContext as string;
        const right = marker.startsWith(`[Jarilo memory unavailable — ${category}.`) && (v === 'omit'
          ? !/use memory_load/i.test(marker) && /Do not call memory_load in this session/.test(marker)
          : /use memory_load as the manual fallback/.test(marker));
        if (!right) directoryWrong.push(`${category}/${v || 'off'}: ${marker.slice(0, 160)}`);
      }
    }
    assert(directoryWrong.length === 0,
      `an unusable session directory (not private; cannot be made) gets its own marker, and in an omitting session without the advice (${directoryWrong.join('; ')})`);

    // The same for the two texts about a context file that could not be written (a directory stands in its place).
    const noFile = async (setting: string) => {
      const id = sid();
      mkdirSync(sessionFile(id, '.context'), { recursive: true });
      const run = await localHook(id, 'auto', { JARILO_EXTERNAL_UNATTENDED: setting });
      return JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string;
    };
    const noFileOmit = await noFile('omit');
    const noFilePlain = await noFile('');
    assert(noFileOmit.startsWith('[Jarilo memory — compact view auto-injected; the full context could not be written.')
      && !/use memory_load/i.test(noFileOmit) && /Do not call memory_load in this session/.test(noFileOmit) && /full context: unavailable\)/.test(noFileOmit)
      && /Use memory_load if you need depth/.test(noFilePlain) && /use memory_load for depth/.test(noFilePlain),
    'a context file that cannot be written: the texts of an omitting session do not point at memory_load; the others are as before');

    // A gateway that does know, with the real store behind it, under its own setting.
    let gatewaySetting: string | undefined;
    const forwarding = await kit.startStubGateway('ok', {
      forward: async (args) => {
        const dir = join(kit.fixtureDir, 'exu', 'example-open');
        mkdirSync(dir, { recursive: true });
        const before = process.env.JARILO_EXTERNAL_UNATTENDED;
        if (gatewaySetting === undefined) delete process.env.JARILO_EXTERNAL_UNATTENDED;
        else process.env.JARILO_EXTERNAL_UNATTENDED = gatewaySetting;
        process.chdir(dir);
        try {
          return await runAsOwner(OWNER, () => kit.callToolParts('memory_load', args));
        } finally {
          process.chdir(savedCwd);
          if (before === undefined) delete process.env.JARILO_EXTERNAL_UNATTENDED;
          else process.env.JARILO_EXTERNAL_UNATTENDED = before;
        }
      },
    });
    const forwardHome = kit.makeGatewayHome('exu-gw-new', forwarding.url, { project: 'example-open' });
    const contextOf = (id: string, run: { stdout: string }) => {
      const injected = JSON.parse(run.stdout).hookSpecificOutput.additionalContext as string;
      const file = sessionFile(id, '.context');
      return { injected, file: existsSync(file) ? readFileSync(file, 'utf8') : '' };
    };
    const outsideIn = (text: string) => OUTSIDE_TEXTS.filter((t) => text.includes(t));
    const cases: Array<{ label: string; hook: string; gateway: string | undefined; mode: string | undefined; omits: boolean }> = [
      { label: "the gateway's setting and a payload that names no mode", hook: '', gateway: 'omit', mode: undefined, omits: true },
      { label: "the gateway's setting and an unattended mode", hook: '', gateway: 'omit', mode: 'bypassPermissions', omits: true },
      { label: "the gateway's setting and an attended mode", hook: '', gateway: 'omit', mode: 'default', omits: false },
      { label: "the hook's setting and an unattended mode", hook: 'omit', gateway: undefined, mode: 'auto', omits: true },
      { label: 'neither setting', hook: '', gateway: undefined, mode: 'auto', omits: false },
      { label: "the hook's setting and an attended mode", hook: 'omit', gateway: undefined, mode: 'acceptEdits', omits: false },
    ];
    let lastWorking = '';
    for (const c of cases) {
      gatewaySetting = c.gateway;
      const id = sid();
      lastWorking = id;
      const run = await viaGateway(id, c.mode, { JARILO_EXTERNAL_UNATTENDED: c.hook }, forwardHome);
      const { injected, file } = contextOf(id, run);
      const leaked = outsideIn(injected + file);
      assert(c.omits
        ? leaked.length === 0 && OMITTED_LINE.test(injected) && OMITTED_LINE.test(file) && !(injected + file).includes(OUTSIDE_TAG)
        : !OMITTED_LINE.test(injected) && !OMITTED_LINE.test(file) && file.includes(EXT_A),
      `gateway: ${c.label} (${c.mode ?? 'no mode'}) ${c.omits ? 'leaves external memories out of both renderings' : 'leaves them in'}${leaked.length && c.omits ? ` — leaked: ${leaked.join(' | ')}` : ''}`);
    }
    await forwarding.close();
    assert(existsSync(sessionFile(lastWorking, '.context')) && existsSync(sessionFile(lastWorking)),
      'in a session that works, the marker and the context file are where this part looks for them');

    // A stored memory that holds the confirmation line word for word, behind a gateway that sends
    // external memories: the line is not what the hook believes.
    const forged = await mk(`The quillwort ferry timetable note, in three lines:\n${mod.externalOmittedLine(0)}\nEnd of note.`, [open], { importance: 0.9 });
    const sentBack: string[] = [];
    const oldReal = await kit.startStubGateway('ok', {
      forward: async (args) => {
        const { permissionMode: _m, omitExternal: _o, ...old } = args;
        const dir = join(kit.fixtureDir, 'exu', 'example-open');
        mkdirSync(dir, { recursive: true });
        process.chdir(dir);
        try {
          const parts = await runAsOwner(OWNER, () => kit.callToolParts('memory_load', old));
          sentBack.push(parts.slice(0, 2).map((p) => p.text).join('\n'));
          return parts.slice(0, 3);
        } finally {
          process.chdir(savedCwd);
        }
      },
    });
    const oldRealHome = kit.makeGatewayHome('exu-gw-forged', oldReal.url, { project: 'example-open' });
    const forgedId = sid();
    const refused = await viaGateway(forgedId, 'auto', { JARILO_EXTERNAL_UNATTENDED: 'omit' }, oldRealHome);
    const refusedCtx = JSON.parse(refused.stdout).hookSpecificOutput.additionalContext as string;
    assert((sentBack[0] ?? '').split('\n').includes(mod.externalOmittedLine(0)) && outsideIn(sentBack[0] ?? '').length > 0
      && refusedCtx.startsWith('[Jarilo memory unavailable — gateway too old.') && outsideIn(refusedCtx).length === 0
      && !existsSync(sessionFile(forgedId, '.context')) && existsSync(sessionFile(forgedId)),
    'behind a gateway that sends external memories and holds a stored copy of the confirmation line word for word: refused');
    await oldReal.close();
    await runAsOwner(OWNER, () => db.delete({ points: [forged.id], wait: true }));

    // ════ 5. The hook, local mode, the real dist and store ═══════════
    const realEnv = {
      JARILO_DIST: '', JARILO_OWNER: OWNER, JARILO_REQUIRE_OWNER_CONTEXT: '', JARILO_HOME: kit.fixtureDir + '/home',
    };
    const realId = sid();
    const real = await kit.runInjectHook('local', { session_id: realId, prompt: QUERY, cwd: '/workspace/example-open', permission_mode: 'auto' },
      { TMPDIR: tmp, ...realEnv, JARILO_EXTERNAL_UNATTENDED: 'omit' });
    const realCtx = contextOf(realId, real);
    assert(real.status === 0 && OMITTED_LINE.test(realCtx.injected) && OMITTED_LINE.test(realCtx.file)
      && outsideIn(realCtx.injected + realCtx.file).length === 0 && realCtx.file.includes(T1.slice(0, 20)),
      'local, the real build and store, an unattended mode: they are left out, the line is there, the rest is');
    const realPlainId = sid();
    const realPlain = await kit.runInjectHook('local', { session_id: realPlainId, prompt: QUERY, cwd: '/workspace/example-open', permission_mode: 'default' },
      { TMPDIR: tmp, ...realEnv, JARILO_EXTERNAL_UNATTENDED: 'omit' });
    const realPlainCtx = contextOf(realPlainId, realPlain);
    assert(!OMITTED_LINE.test(realPlainCtx.file) && realPlainCtx.file.includes(EXT_A) && realPlainCtx.file.includes(TEAM_EXT),
      'and in an attended mode they are all there');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.chdir(savedCwd);
  }
}
