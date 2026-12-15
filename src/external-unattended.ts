// ─── External memories in sessions without permission prompts ───────
// A memory marked `(external)` came from outside: a page, another tool, a paste.
// In a session that runs without permission prompts, nobody approves each step
// that acts on its context, so that text carries the most risk exactly there.
// JARILO_EXTERNAL_UNATTENDED=omit leaves such memories out of the injected context
// of a session whose permission mode is one of those.
//
// The rule lives here ONCE, for the gateway and the tools. The inject hook is plain
// JavaScript that a container runs without a checkout, so it carries its own copy,
// and a test runs a table of modes and settings through both and compares.
//
// Nothing in this file reads the store. It decides; src/memory/inject.ts omits.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Modes in which nobody approves what the session does. */
export const UNATTENDED_MODES: readonly string[] = ['bypassPermissions', 'auto'];

/**
 * Modes in which something is asked or refused. `dontAsk` is here because it
 * denies what it would have asked: nothing runs unapproved.
 */
export const ATTENDED_MODES: readonly string[] = ['default', 'manual', 'plan', 'acceptEdits', 'dontAsk'];

/** The shape of a mode name the hook sends. Anything else is read as a mode nobody knows. */
const MODE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

export type ExternalSetting = 'off' | 'omit';

/**
 * Is a session in this mode one without permission prompts? A mode in neither
 * list counts as unattended: a mode added later is not known to ask.
 */
export function modeIsUnattended(mode: string): boolean {
  if (ATTENDED_MODES.includes(mode)) return false;
  return true;
}

/**
 * A mode as a caller may state it, or undefined when there is none. A value that is
 * not a plausible mode name is returned as the name `unrecognised`, which is in
 * neither list and so counts as unattended.
 */
export function cleanMode(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'string' && MODE_NAME.test(raw)) return raw;
  return 'unrecognised';
}

const told = new Set<string>();

/** One line on stderr, once per process for each wording. */
function noteOnce(message: string): void {
  if (told.has(message)) return;
  told.add(message);
  try { process.stderr.write(`${message}\n`); } catch { /* nothing to do */ }
}

/**
 * The setting: JARILO_EXTERNAL_UNATTENDED when the variable is set (an empty value
 * is off and does not fall through to the file), else `externalUnattended` in
 * $JARILO_HOME/config.json. Unset or empty is OFF. `omit` is on. Any OTHER value
 * counts as `omit`, with one line on stderr: a mistyped safety setting must not be
 * silently off. A config.json that exists and cannot be read is treated the same.
 */
export function externalUnattendedSetting(
  opts: { env?: NodeJS.ProcessEnv; home?: string; note?: (message: string) => void } = {},
): ExternalSetting {
  const env = opts.env ?? process.env;
  const note = opts.note ?? noteOnce;
  let value: unknown = env.JARILO_EXTERNAL_UNATTENDED;
  let from = 'JARILO_EXTERNAL_UNATTENDED';
  if (value === undefined) {
    from = 'externalUnattended in config.json';
    try {
      // An empty JARILO_HOME is no JARILO_HOME, as in the hook.
      const home = opts.home ?? (env.JARILO_HOME || join(homedir(), '.jarilo'));
      const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { externalUnattended?: unknown } | null;
      value = config?.externalUnattended;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        note('jarilo: config.json cannot be read, so external memories are treated as set to omit');
        return 'omit';
      }
    }
  }
  if (value === undefined || value === null || value === '') return 'off';
  if (value === 'omit') return 'omit';
  note(`jarilo: ${from} is not "omit"; it counts as "omit"`);
  return 'omit';
}

/** Whether a setting and a mode, together, leave external memories out. No mode, no effect. */
export function omitExternalFor(mode: string | undefined, setting: ExternalSetting): boolean {
  if (setting !== 'omit' || mode === undefined) return false;
  return modeIsUnattended(mode);
}

/**
 * Whether a gateway's own setting leaves external memories out of a bundle request.
 * Unlike omitExternalFor, a request that names no mode counts: it comes from a hook
 * too old to say, and a gateway whose operator asked for omission must not send
 * outside text to a session nobody can say is attended.
 */
export function gatewayOmits(mode: string | undefined, setting: ExternalSetting): boolean {
  if (setting !== 'omit') return false;
  return mode === undefined || modeIsUnattended(mode);
}

/**
 * What the gateway confirms with, as a content part of its own after the patterns
 * part (the local build: the `externalOmitted` field of the bundle). The hook checks
 * THIS and not the readable line, which stored text can imitate: a part is written
 * by the gateway and holds no stored text. The hook's copy is asserted equal in the
 * suite.
 */
export const EXTERNAL_OMITTED_CONFIRMATION = '{"externalOmitted":true}';

/**
 * The start of the line both renderings carry when external memories were left
 * out. For the reader: nothing checks it.
 */
export const EXTERNAL_OMITTED_PREFIX = 'External memories are left out of this session';

/** The one line: why, and how many the store holds that this session could otherwise be shown. */
export function externalOmittedLine(count: number): string {
  return `${EXTERNAL_OMITTED_PREFIX} because it runs without permission prompts. `
    + `The store holds ${count} that this session could otherwise be shown.`;
}
