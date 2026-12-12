// The settings and directive merge, and the host installer.

import {
  readFileSync, mkdirSync, writeFileSync, chmodSync, symlinkSync, lstatSync, statSync, readdirSync, existsSync, mkdtempSync, rmSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import type { TestKit } from '../pipeline.test.js';

// Taken from the kit when the part runs, so the tests below read as they did in pipeline.test.ts.
let INSTALLER: TestKit['INSTALLER'];
let assert: TestKit['assert'];
let MERGE_SCRIPT: TestKit['MERGE_SCRIPT'];
let HOST_INSTALLER: TestKit['HOST_INSTALLER'];
let DIRECTIVE: TestKit['DIRECTIVE'];
let fixtureDir: TestKit['fixtureDir'];
let childEnv: TestKit['childEnv'];

export default async function (kit: TestKit): Promise<void> {
  ({ INSTALLER, assert, MERGE_SCRIPT, HOST_INSTALLER, DIRECTIVE, fixtureDir, childEnv } = kit);

  testInstallerMerge();
  testHostInstaller();
}

// ── Test 17: the installer's merge, including the third event ───────

/**
 * Runs the installer's REAL merge script — extracted from the shell file rather
 * than copied — against a fixture directory. A copy here would be the thing
 * that drifts, which is the whole failure mode this test exists to catch.
 */
function testInstallerMerge() {
  console.log('\n[17] Installer merge: three events, CLAUDE.md block, idempotence');

  // The merge is its own file, run by BOTH installers: fed to node on stdin
  // inside a container, executed directly on the host. One file is what keeps
  // the two from drifting, so each installer is pinned to it here.
  const shell = readFileSync(INSTALLER, 'utf8');
  assert(shell.includes('node --input-type=commonjs - < "$MERGE_SRC"'),
    'the container installer feeds install-merge.cjs to node on stdin');
  const script = readFileSync(MERGE_SCRIPT, 'utf8');
  assert(script.includes('const specs = ['), 'install-merge.cjs is the merge script, not something else');
  assert(readFileSync(HOST_INSTALLER, 'utf8').includes('node "$HOOK_DIR/install-merge.cjs"'),
    'the host installer runs the same file');

  const directive = readFileSync(DIRECTIVE, 'utf8');
  // Both carry the same existence guard the host entries use, so a container
  // that lost /home/node/.claude exits 0 instead of dumping MODULE_NOT_FOUND on
  // every prompt.
  const capture = '[ -f /home/node/.claude/hooks/jarilo-capture.mjs ] || exit 0; '
    + 'exec env JARILO_PROJECT=storefront node /home/node/.claude/hooks/jarilo-capture.mjs';
  const inject = '[ -f /home/node/.claude/hooks/jarilo-inject.mjs ] || exit 0; '
    + 'exec env JARILO_PROJECT=storefront node /home/node/.claude/hooks/jarilo-inject.mjs --mode gateway';
  const release = '[ -f /home/node/.claude/hooks/jarilo-inject.mjs ] || exit 0; '
    + 'exec node /home/node/.claude/hooks/jarilo-inject.mjs --release';

  const runMerge = (dir: string, commands: { capture: string; inject: string } = { capture, inject }) =>
    // The container's exact invocation: the file on stdin, CommonJS forced.
    spawnSync('node', ['--input-type=commonjs', '-'], {
      input: script,
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env, ...childEnv(),
        JARILO_CLAUDE_DIR: dir,
        JARILO_CAPTURE_COMMAND: commands.capture,
        JARILO_INJECT_COMMAND: commands.inject,
        JARILO_RELEASE_COMMAND: release,
        JARILO_DIRECTIVE: directive,
      },
    });

  const readSettings = (dir: string) =>
    JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout: number }> }>>;
      [k: string]: unknown;
    };
  const entriesFor = (dir: string, event: string) =>
    (readSettings(dir).hooks[event] ?? []).flatMap((g) => g.hooks ?? []);

  // ── a container that already has the v0.3.3 pair, plus unrelated settings ──
  const upgrade = join(fixtureDir, 'installer-upgrade');
  mkdirSync(upgrade, { recursive: true });
  writeFileSync(join(upgrade, 'settings.json'), JSON.stringify({
    model: 'claude-fable-5-1',
    theme: 'light',
    hooks: {
      SessionEnd: [{ hooks: [{ type: 'command', command: capture, timeout: 10 }] }],
      PreCompact: [{ hooks: [{ type: 'command', command: capture, timeout: 10 }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'echo not ours', timeout: 5 }] }],
    },
  }, null, 2));

  const first = runMerge(upgrade);
  assert(first.status === 0, `upgrade run exits 0 (${first.stderr?.slice(0, 200)})`);
  assert(/added 2 hook entries/.test(first.stdout), `adds exactly the two new events (got: ${first.stdout.trim()})`);

  for (const event of ['SessionEnd', 'PreCompact', 'UserPromptSubmit']) {
    assert(entriesFor(upgrade, event).length === 1, `${event}: exactly one entry`);
  }
  assert(entriesFor(upgrade, 'UserPromptSubmit')[0].command === inject,
    'UserPromptSubmit carries the inject command, in gateway mode');
  for (const event of ['SessionEnd', 'PreCompact', 'UserPromptSubmit']) {
    assert(entriesFor(upgrade, event)[0].command.startsWith('[ -f '),
      `${event}: the command is guarded against a missing hook file`);
  }
  assert(entriesFor(upgrade, 'UserPromptSubmit')[0].timeout === 30,
    'UserPromptSubmit gets its own 30 s timeout, not the capture hooks 10 s');
  assert(entriesFor(upgrade, 'SessionEnd')[0].timeout === 10, 'SessionEnd keeps its 10 s timeout');

  const upgraded = readSettings(upgrade);
  assert(upgraded.model === 'claude-fable-5-1' && upgraded.theme === 'light',
    'unrelated settings survive the merge');
  assert(Array.isArray(upgraded.hooks.Stop) && upgraded.hooks.Stop[0].hooks[0].command === 'echo not ours',
    'a hook that is not ours is left alone');

  // ── a no-op run must not reformat a file it did not change ────────
  const handFormatted = join(fixtureDir, 'installer-preserve');
  mkdirSync(handFormatted, { recursive: true });
  const verbatim = `{"hooks":{"SessionEnd":[{"hooks":[{"type":"command","command":${JSON.stringify(capture)},"timeout":10}]}],`
    + `"PreCompact":[{"hooks":[{"type":"command","command":${JSON.stringify(capture)},"timeout":10}]}],`
    + `"UserPromptSubmit":[{"hooks":[{"type":"command","command":${JSON.stringify(inject)},"timeout":30}]}],`
    + `"SessionStart":[{"hooks":[{"type":"command","command":${JSON.stringify(release)},"timeout":10}]}]}}`;
  writeFileSync(join(handFormatted, 'settings.json'), verbatim);
  runMerge(handFormatted);
  assert(readFileSync(join(handFormatted, 'settings.json'), 'utf8') === verbatim,
    'a run that changes nothing leaves the users own formatting alone');

  // ── idempotence ───────────────────────────────────────────────────
  const afterFirst = readFileSync(join(upgrade, 'settings.json'), 'utf8');
  const mdAfterFirst = readFileSync(join(upgrade, 'CLAUDE.md'), 'utf8');
  const second = runMerge(upgrade);
  assert(/already installed|already current/.test(second.stdout),
    `a re-run reports nothing to do (got: ${second.stdout.trim()})`);
  assert(readFileSync(join(upgrade, 'settings.json'), 'utf8') === afterFirst,
    'a re-run changes settings.json not at all');
  assert(readFileSync(join(upgrade, 'CLAUDE.md'), 'utf8') === mdAfterFirst,
    'a re-run changes CLAUDE.md not at all');

  // ── correction: a wrong project reaches all three places ──────────
  const wrongCapture = capture.replace('storefront', 'wrongname');
  const wrongInject = inject.replace('storefront', 'wrongname');
  const corrected = runMerge(upgrade, { capture: wrongCapture, inject: wrongInject });
  assert(/updated 3 hook entries/.test(corrected.stdout),
    `a changed project corrects all three events (got: ${corrected.stdout.trim()})`);
  for (const event of ['SessionEnd', 'PreCompact', 'UserPromptSubmit']) {
    assert(entriesFor(upgrade, event).length === 1, `${event}: still exactly one entry after correction`);
    assert(entriesFor(upgrade, event)[0].command.includes('wrongname'), `${event}: command corrected`);
  }

  // ── the files are replaced whole: through a symlink, with the mode they had ──
  const linkedDir = join(fixtureDir, 'merge-linked');
  const dotfiles = join(fixtureDir, 'merge-dotfiles');
  mkdirSync(linkedDir, { recursive: true });
  mkdirSync(dotfiles, { recursive: true });
  writeFileSync(join(dotfiles, 'settings.json'), '{"theme":"dark"}\n', { mode: 0o600 });
  chmodSync(join(dotfiles, 'settings.json'), 0o600);
  symlinkSync(join(dotfiles, 'settings.json'), join(linkedDir, 'settings.json'));
  const viaLink = runMerge(linkedDir);
  const linkedSettings = JSON.parse(readFileSync(join(dotfiles, 'settings.json'), 'utf8')) as { theme?: string; hooks?: Record<string, unknown> };
  assert(viaLink.status === 0 && lstatSync(join(linkedDir, 'settings.json')).isSymbolicLink()
    && linkedSettings.theme === 'dark' && !!linkedSettings.hooks?.UserPromptSubmit
    && (statSync(join(dotfiles, 'settings.json')).mode & 0o777) === 0o600
    && ![...readdirSync(linkedDir), ...readdirSync(dotfiles)].some((name) => name.endsWith('.tmp')),
    `the installer writes through a symlink to the file it names, keeps its mode, and leaves no temporary file (exit ${viaLink.status})`);

  // ── CLAUDE.md: the four cases ─────────────────────────────────────
  const BEGIN = '<!-- jarilo:begin -->';
  const END = '<!-- jarilo:end -->';
  const blockOf = (text: string) => {
    const b = text.indexOf(BEGIN);
    const e = text.indexOf(END);
    return b === -1 || e === -1 ? null : text.slice(b + BEGIN.length, e).trim();
  };

  assert(blockOf(mdAfterFirst) === directive.trim(),
    'the written block is byte-identical to the canonical directive file');
  assert(mdAfterFirst.split(BEGIN).length - 1 === 1, 'exactly one block');

  // Existing file with no markers: appended, nothing of the users text touched.
  const appendDir = join(fixtureDir, 'installer-append');
  mkdirSync(appendDir, { recursive: true });
  const userText = '# storefront\n\nRun the backtest before every commit.\n';
  writeFileSync(join(appendDir, 'CLAUDE.md'), userText);
  const appended = runMerge(appendDir);
  assert(/appended CLAUDE.md block/.test(appended.stdout), 'a file without markers gets the block appended');
  const appendedText = readFileSync(join(appendDir, 'CLAUDE.md'), 'utf8');
  assert(appendedText.startsWith(userText), 'the users own text is still there, first and unchanged');
  assert(blockOf(appendedText) === directive.trim(), 'the appended block is the canonical text');

  // Replacement touches nothing outside the markers.
  const surroundDir = join(fixtureDir, 'installer-surround');
  mkdirSync(surroundDir, { recursive: true });
  writeFileSync(join(surroundDir, 'CLAUDE.md'),
    `BEFORE\n\n${BEGIN}\nstale text from an older version\n${END}\n\nAFTER\n`);
  const replaced = runMerge(surroundDir);
  assert(/updated CLAUDE.md block/.test(replaced.stdout), 'a stale block is updated');
  const surroundText = readFileSync(join(surroundDir, 'CLAUDE.md'), 'utf8');
  assert(surroundText.startsWith('BEFORE\n') && surroundText.trimEnd().endsWith('AFTER'),
    'content before and after the markers is preserved exactly');
  assert(!surroundText.includes('stale text'), 'the stale block is gone');
  assert(blockOf(surroundText) === directive.trim(), 'and replaced with the canonical text');

  // Half a block means a hand edit went wrong; guessing could eat their text.
  const halfDir = join(fixtureDir, 'installer-half');
  mkdirSync(halfDir, { recursive: true });
  writeFileSync(join(halfDir, 'CLAUDE.md'), `${BEGIN}\nsomeone deleted the end marker\n\nmy own notes\n`);
  const half = runMerge(halfDir);
  assert(half.status !== 0, 'one marker without its partner is refused');
  assert(/one jarilo marker without the other/.test(half.stderr), 'and says why');
  assert(readFileSync(join(halfDir, 'CLAUDE.md'), 'utf8').includes('my own notes'),
    'the users text is untouched by the refusal');
  assert(!existsSync(join(halfDir, 'settings.json')),
    'and the refusal happens before settings.json is written, so no half install');

  // An unparseable settings.json is the users problem, not ours to overwrite.
  const brokenDir = join(fixtureDir, 'installer-broken');
  mkdirSync(brokenDir, { recursive: true });
  writeFileSync(join(brokenDir, 'settings.json'), '{ this is not json');
  const broken = runMerge(brokenDir);
  assert(broken.status !== 0, 'an unparseable settings.json is refused');
  assert(readFileSync(join(brokenDir, 'settings.json'), 'utf8') === '{ this is not json',
    'and left exactly as it was');
  assert(!existsSync(join(brokenDir, 'CLAUDE.md')),
    'the refusal stops before CLAUDE.md is touched');
}

// ── Host installer: the same merge, host commands, safe to re-run ──

function testHostInstaller() {
  console.log('\n[host] Host installer: hook entries, directive, operator, idempotence');

  const repoRoot = new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
  const base = mkdtempSync(join(tmpdir(), 'jarilo-host-'));
  // Every run is pointed at a fixture: CLAUDE_CONFIG_DIR and JARILO_HOME are
  // explicit, so nothing here can reach the real ~/.claude or ~/.jarilo.
  const install = (dir: string, args: string[] = [], home = base) =>
    spawnSync('bash', [HOST_INSTALLER, ...args], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env, ...childEnv(),
        HOME: home,
        CLAUDE_CONFIG_DIR: join(dir, 'claude'),
        JARILO_HOME: join(dir, 'jarilo-home'),
        JARILO_OPERATOR_NAME: '',
      },
    });
  type Settings = {
    hooks: Record<string, Array<{ hooks: Array<{ type?: string; command: string; timeout?: number }> }>>;
    [k: string]: unknown;
  };
  const settingsOf = (dir: string) =>
    JSON.parse(readFileSync(join(dir, 'claude', 'settings.json'), 'utf8')) as Settings;
  const commandsFor = (dir: string, event: string) =>
    (settingsOf(dir).hooks[event] ?? []).flatMap((g) => g.hooks ?? []).map((h) => h.command);

  const captureAt = (ref: string) =>
    `[ -x "${ref}/src/hooks/capture-session.sh" ] || exit 0; exec "${ref}/src/hooks/capture-session.sh"`;
  const injectAt = (ref: string) =>
    `[ -f "${ref}/src/hooks/inject-context.mjs" ] || exit 0; exec node "${ref}/src/hooks/inject-context.mjs" --mode local`;

  try {
    // ── a fresh machine, checkout outside the home directory ──
    const fresh = join(base, 'fresh');
    const first = install(fresh, ['Robin']);
    assert(first.status === 0, `a fresh install exits 0 (stderr: ${JSON.stringify(first.stderr.slice(0, 200))})`);
    assert(commandsFor(fresh, 'SessionEnd').length === 1 && commandsFor(fresh, 'SessionEnd')[0] === captureAt(repoRoot),
      'SessionEnd runs this checkout\'s capture hook, by absolute path');
    assert(commandsFor(fresh, 'PreCompact')[0] === captureAt(repoRoot), 'PreCompact runs the same capture hook');
    assert(commandsFor(fresh, 'UserPromptSubmit')[0] === injectAt(repoRoot),
      'UserPromptSubmit runs this checkout\'s inject hook in local mode');
    const md = readFileSync(join(fresh, 'claude', 'CLAUDE.md'), 'utf8');
    assert(md.includes('<!-- jarilo:begin -->') && md.includes('<!-- jarilo:end -->'),
      'the directive block is written between its markers');
    assert(md.includes('Warn Robin immediately') && !md.includes('{{operator}}'),
      'with the operator name substituted');
    assert(JSON.parse(readFileSync(join(fresh, 'jarilo-home', 'config.json'), 'utf8')).operatorName === 'Robin',
      'and the operator name is recorded where the host hook reads it');

    // ── running it again changes nothing ──
    const before = readFileSync(join(fresh, 'claude', 'settings.json'), 'utf8');
    const second = install(fresh, ['Robin']);
    assert(second.status === 0 && second.stdout.includes('hook entries already installed')
      && second.stdout.includes('CLAUDE.md block already current')
      && second.stdout.includes('operator name already recorded'),
      `a second run reports nothing to do (got ${JSON.stringify(second.stdout.slice(0, 300))})`);
    assert(readFileSync(join(fresh, 'claude', 'settings.json'), 'utf8') === before,
      'and leaves settings.json byte-identical');

    // ── a checkout under the home directory is written as $HOME/… ──
    // HOME is pointed at the checkout's parent, which is what "under home" means
    // to the installer. The entry must carry a literal $HOME for the shell to
    // expand when the hook runs — not the expanded path.
    const underHome = join(base, 'under-home');
    const relative = install(underHome, [], join(repoRoot, '..'));
    const ref = `$HOME/${basename(repoRoot)}`;
    assert(relative.status === 0 && commandsFor(underHome, 'SessionEnd')[0] === captureAt(ref)
      && commandsFor(underHome, 'UserPromptSubmit')[0] === injectAt(ref),
      `a checkout under home is referenced through a literal $HOME (got ${JSON.stringify(commandsFor(underHome, 'SessionEnd')[0])})`);
    assert(!existsSync(join(underHome, 'jarilo-home', 'config.json')),
      'no operator name given: no config.json is written');
    assert(readFileSync(join(underHome, 'claude', 'CLAUDE.md'), 'utf8').includes('Warn the user immediately'),
      'and the directive falls back to "the user"');

    // ── an entry from another checkout location is corrected in place ──
    const moved = join(base, 'moved');
    mkdirSync(join(moved, 'claude'), { recursive: true });
    writeFileSync(join(moved, 'claude', 'settings.json'), JSON.stringify({
      theme: 'dark',
      hooks: {
        SessionEnd: [
          { hooks: [{ type: 'command', command: 'echo unrelated', timeout: 5 }] },
          { hooks: [{ type: 'command', command: captureAt('$HOME/elsewhere'), timeout: 10 }] },
        ],
      },
    }, null, 2));
    const correction = install(moved);
    assert(correction.status === 0 && correction.stdout.includes('added 3') && correction.stdout.includes('updated 1'),
      `the old SessionEnd entry is updated and the three missing events added (got ${JSON.stringify(correction.stdout.slice(0, 300))})`);
    const movedCommands = commandsFor(moved, 'SessionEnd');
    assert(movedCommands.length === 2 && movedCommands[0] === 'echo unrelated' && movedCommands[1] === captureAt(repoRoot),
      'corrected in place: no duplicate, and the unrelated hook is untouched');
    assert(settingsOf(moved).theme === 'dark', 'settings outside the hook entries are untouched');

    // ── refusals write nothing ──
    const refused = join(base, 'refused');
    const badName = install(refused, ['bad name']);
    assert(badName.status === 1 && !existsSync(join(refused, 'claude', 'settings.json')),
      'an operator name outside the allowed characters is refused before anything is written');

    const noCommands = join(base, 'no-commands');
    const bare = spawnSync('node', [MERGE_SCRIPT], {
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, ...childEnv(), JARILO_CLAUDE_DIR: noCommands, JARILO_CAPTURE_COMMAND: '', JARILO_INJECT_COMMAND: '' },
    });
    assert(bare.status === 1 && !existsSync(join(noCommands, 'settings.json')),
      'the merge refuses to run without both commands rather than writing an entry with none');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}
