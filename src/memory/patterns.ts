// ─── Pattern tripwires ──────────────────────────────────────────────
// A pattern is a recurring self-defeating phrasing the operator wants flagged
// when it shows up in their own prompts. Patterns are DATA, not code: created
// and edited at runtime through memory_pattern, stored as ordinary memories, and
// matched by the UserPromptSubmit hook against a per-session snapshot.
//
// The model is goals.ts, deliberately: an ordinary memory, a tag lifecycle
// (`pattern:active` / `pattern:muted`, like `goal:{status}`), extra payload
// fields outside the Memory contract (like `goalDescription`), and one module
// that owns identity-preserving updates — setPayload + updateVectors on the same
// point, never a new point and never a supersede chain.
//
// Where it departs from goals, and why:
//   - tier 'long', exempt from pruning (store.ts). A pattern is authored, not
//     observed; it is never "accessed" in the decay formula's sense because the
//     hook reads a snapshot, and a pruned tripwire disappears without a sound.
//   - excluded from Core Memories, dedup and arbitration neighbours, so nothing
//     automatic can crowd it, swallow a fact as its duplicate, or supersede it.
//   - identity by NAME as well as id. The name is the public handle — the only
//     part of a pattern that logs, audit lines and signals may carry beyond the
//     signal itself — so it is unique among patterns, checked at create.
//
// Privacy: everything except the name is personal data. Nothing in this module
// logs a description, cue, reaction or exemplar. Errors returned to the caller
// may quote what the caller just sent, which is the caller's own input.

import { PATTERN_TAG_ACTIVE, PATTERN_TAG_MUTED, PATTERN_TAGS } from '../types/memory.js';
import { embed } from './embeddings.js';
import { storeMemory, getRecentPatternOutcomes, type ShownTo } from './store.js';
import { SCOPE_TAG_PREFIX, hiddenProjectTags, privateProjects, shownTo, writtenTags } from '../scope.js';
import { recacheMemory } from '../cache/redis.js';
import { createLogger } from '../logger.js';
import { db } from './db.js';

const log = createLogger('patterns');

export type PatternStatus = 'active' | 'muted';

/** Field limits, from SPEC-v0.4 Phase 1. Counted in code points. */
export const PATTERN_LIMITS = {
  name: /^[a-z0-9-]{3,32}$/,
  cuesMin: 1,
  cuesMax: 12,
  cueMinChars: 4,
  cueMaxChars: 120,
  reactionMaxChars: 200,
  exemplarsMax: 4,
  exemplarMaxChars: 300,
  linksMax: 8,
} as const;

/** Link ids are reading pointers, not validated against the store — but they
 *  are rendered into the signal, so they must at least look like ids. */
const LINK_ID = /^[A-Za-z0-9-]{8,64}$/;

/** A validation failure. The message is returned to the caller verbatim. */
export class PatternValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatternValidationError';
  }
}

function chars(s: string): number {
  return Array.from(s).length;
}

/**
 * Typographic apostrophes folded to ASCII. Applied to cues at compile time and
 * to prompts at match time (the hook does the same), so a cue typed with ' still
 * matches a prompt typed on a keyboard that substitutes ’.
 */
export function foldQuotes(s: string): string {
  return s.replace(/[‘’ʼ]/g, "'");
}

/** A cue in `/…/` form, with its flags. */
const REGEX_CUE = /^\/(.+)\/([A-Za-z]*)$/s;

/** One "word character", Unicode-aware: letters, digits, underscore. */
const WORD_CHAR = /[\p{L}\p{N}_]/u;

/**
 * Escape regex syntax characters. Exactly the set the `u` flag permits as
 * identity escapes — escaping anything else (`-`, say) is a SyntaxError under
 * `u`, which a phrase cue is compiled with.
 */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * Shapes that make a regex backtrack exponentially, found by a small scan of
 * the source rather than by running it: a group that contains a repetition
 * and is itself repeated (`(a+)+`, `(\w+\s?)*`, `(x*){2,}`), and
 * backreferences, which defeat linear matching outright.
 *
 * A heuristic — `(a|a)*` slips through — which is why the hook also runs every
 * regex cue under a hard time limit. This is the cheap, explainable half: it
 * turns the common mistake into a save-time error instead of a disabled
 * pattern the operator never hears about.
 *
 * @returns the offending construct, or null.
 */
function catastrophicShape(source: string): string | null {
  if (/\\(?:[1-9]|k<)/.test(source)) return 'a backreference';
  const groupHasRepeat: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') { groupHasRepeat.push(false); continue; }
    const repeats = ch === '+' || ch === '*' || (ch === '{' && /^\{\d*,?\d*\}/.test(source.slice(i)));
    if (ch === ')') {
      const inner = groupHasRepeat.pop() ?? false;
      const next = source[i + 1];
      const repeated = next === '+' || next === '*' || (next === '{' && /^\{\d*,?\d*\}/.test(source.slice(i + 1)));
      if (inner && repeated) return 'a repeated group inside a repetition';
      // A group that repeats, or contains a repeat, makes its parent contain one.
      if (groupHasRepeat.length && (inner || repeated)) groupHasRepeat[groupHasRepeat.length - 1] = true;
      continue;
    }
    if (repeats && groupHasRepeat.length) groupHasRepeat[groupHasRepeat.length - 1] = true;
  }
  return null;
}

/**
 * Compile one cue to the RegExp the hook will run.
 *
 * A PHRASE matches case-insensitively at word boundaries on its ends: a
 * boundary is asserted at an end only when that end is itself a word
 * character, which is what `\b` means for an ASCII word and the only meaning
 * that survives a phrase ending in punctuation (`\b` after a `?` would demand
 * a following word character — the opposite of intent). The boundary is
 * Unicode-aware rather than `\b`, because `\b` treats every non-ASCII letter as
 * a non-word character, so a cue ending in "č" would match inside a longer
 * word. Internal whitespace matches any whitespace run.
 *
 * A REGEX cue is `/source/` or `/source/i`, compiled as written. Any other flag
 * is refused — `g` and `y` make `.test` stateful, which is a match that works
 * on alternate prompts. A regex that matches the empty string is refused too:
 * it fires on every prompt, which is the precision failure this whole feature
 * is built to avoid.
 *
 * MUST agree with compileCue() in src/hooks/inject-context.mjs, which a
 * container runs without a copy of this repo. A test drives both over the
 * committed corpus.
 *
 * @param index - 0-based position, for the error message.
 * @throws PatternValidationError with an exact, caller-facing message.
 */
export function compileCue(cue: string, index = 0): RegExp {
  const n = index + 1;
  const regexForm = REGEX_CUE.exec(cue);
  if (regexForm) {
    const [, source, flags] = regexForm;
    if (flags && flags !== 'i') {
      throw new PatternValidationError(`cue ${n}: regex flags "${flags}" are not allowed; only "i" is`);
    }
    let re: RegExp;
    try {
      // Typographic apostrophes folded, as in the prompt the regex will meet —
      // otherwise a cue typed with ’ could never match anything.
      re = new RegExp(foldQuotes(source), flags);
    } catch (err) {
      throw new PatternValidationError(`cue ${n}: invalid regex: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (re.test('')) {
      throw new PatternValidationError(`cue ${n}: regex matches the empty string, so it would fire on every prompt`);
    }
    const shape = catastrophicShape(source);
    if (shape) {
      throw new PatternValidationError(
        `cue ${n}: regex contains ${shape}, which can take exponential time; rewrite it without one`,
      );
    }
    return re;
  }

  const phrase = foldQuotes(cue).trim();
  const points = Array.from(phrase);
  const body = phrase.split(/\s+/).map(escapeRegExp).join('\\s+');
  const start = WORD_CHAR.test(points[0] ?? '') ? '(?<![\\p{L}\\p{N}_])' : '';
  const end = WORD_CHAR.test(points[points.length - 1] ?? '') ? '(?![\\p{L}\\p{N}_])' : '';
  return new RegExp(`${start}${body}${end}`, 'iu');
}

/** Validate and normalise a pattern name. */
export function validateName(name: unknown): string {
  if (typeof name !== 'string' || !PATTERN_LIMITS.name.test(name)) {
    throw new PatternValidationError(
      `name must match /^[a-z0-9-]{3,32}$/ (kebab-case, 3-32 characters); got ${JSON.stringify(name)}`,
    );
  }
  return name;
}

/** Validate the cue list; every cue must compile. Returns the trimmed cues. */
export function validateCues(cues: unknown): string[] {
  if (!Array.isArray(cues) || cues.length < PATTERN_LIMITS.cuesMin || cues.length > PATTERN_LIMITS.cuesMax) {
    throw new PatternValidationError(
      `cues must be a list of ${PATTERN_LIMITS.cuesMin}-${PATTERN_LIMITS.cuesMax} strings; got ${Array.isArray(cues) ? cues.length : typeof cues}`,
    );
  }
  return cues.map((raw, i) => {
    if (typeof raw !== 'string') throw new PatternValidationError(`cue ${i + 1}: must be a string`);
    const cue = raw.trim();
    const len = chars(cue);
    if (len < PATTERN_LIMITS.cueMinChars || len > PATTERN_LIMITS.cueMaxChars) {
      throw new PatternValidationError(
        `cue ${i + 1}: must be ${PATTERN_LIMITS.cueMinChars}-${PATTERN_LIMITS.cueMaxChars} characters; got ${len}`,
      );
    }
    compileCue(cue, i);
    return cue;
  });
}

/** Validate the reaction: required, one line, at most 200 characters. */
export function validateReaction(reaction: unknown): string {
  if (typeof reaction !== 'string' || !reaction.trim()) {
    throw new PatternValidationError('reaction is required: one line telling the assistant what to do');
  }
  if (/[\r\n]/.test(reaction.trim())) {
    throw new PatternValidationError('reaction must be a single line');
  }
  const trimmed = reaction.trim();
  if (chars(trimmed) > PATTERN_LIMITS.reactionMaxChars) {
    throw new PatternValidationError(
      `reaction must be at most ${PATTERN_LIMITS.reactionMaxChars} characters; got ${chars(trimmed)}`,
    );
  }
  return trimmed;
}

/** Validate exemplars: 0-4 non-empty strings of at most 300 characters. */
export function validateExemplars(exemplars: unknown): string[] {
  if (exemplars === undefined) return [];
  if (!Array.isArray(exemplars) || exemplars.length > PATTERN_LIMITS.exemplarsMax) {
    throw new PatternValidationError(
      `exemplars must be a list of at most ${PATTERN_LIMITS.exemplarsMax} strings; got ${Array.isArray(exemplars) ? exemplars.length : typeof exemplars}`,
    );
  }
  return exemplars.map((raw, i) => {
    const e = typeof raw === 'string' ? raw.trim() : '';
    if (!e) throw new PatternValidationError(`exemplar ${i + 1}: must be a non-empty string`);
    if (chars(e) > PATTERN_LIMITS.exemplarMaxChars) {
      throw new PatternValidationError(
        `exemplar ${i + 1}: must be at most ${PATTERN_LIMITS.exemplarMaxChars} characters; got ${chars(e)}`,
      );
    }
    return e;
  });
}

/** Validate links: 0-8 memory ids. Not checked against the store. */
export function validateLinks(links: unknown): string[] {
  if (links === undefined) return [];
  if (!Array.isArray(links) || links.length > PATTERN_LIMITS.linksMax) {
    throw new PatternValidationError(
      `links must be a list of at most ${PATTERN_LIMITS.linksMax} memory ids; got ${Array.isArray(links) ? links.length : typeof links}`,
    );
  }
  return links.map((raw, i) => {
    if (typeof raw !== 'string' || !LINK_ID.test(raw)) {
      throw new PatternValidationError(`link ${i + 1}: must be a memory id; got ${JSON.stringify(raw)}`);
    }
    return raw;
  });
}

/** Validate the description: the memory's own content, required. */
export function validateDescription(description: unknown): string {
  if (typeof description !== 'string' || !description.trim()) {
    throw new PatternValidationError('description is required: one paragraph saying what the pattern is');
  }
  return description.trim();
}

// ─── Records ────────────────────────────────────────────────────────

export interface PatternRecord {
  id: string;
  name: string;
  status: PatternStatus;
  description: string;
  cues: string[];
  reaction: string;
  exemplars: string[];
  exemplarVectors: number[][];
  links: string[];
  createdAt: string;
  tags: string[];
}

function statusFromTags(tags: string[]): PatternStatus {
  return tags.includes(PATTERN_TAG_MUTED) ? 'muted' : 'active';
}

function withPatternStatusTag(tags: string[], status: PatternStatus): string[] {
  const kept = tags.filter((t) => !t.startsWith('pattern:'));
  return [...kept, status === 'active' ? PATTERN_TAG_ACTIVE : PATTERN_TAG_MUTED];
}

function toRecord(id: string | number, payload: Record<string, unknown>): PatternRecord | null {
  const name = payload.patternName;
  if (typeof name !== 'string') return null;
  const tags = (payload.tags as string[]) ?? [];
  return {
    id: String(id),
    name,
    status: statusFromTags(tags),
    description: (payload.content as string) ?? '',
    cues: (payload.patternCues as string[]) ?? [],
    reaction: (payload.patternReaction as string) ?? '',
    exemplars: (payload.patternExemplars as string[]) ?? [],
    exemplarVectors: (payload.patternExemplarVectors as number[][]) ?? [],
    links: (payload.patternLinks as string[]) ?? [],
    createdAt: (payload.createdAt as string) ?? '',
    tags,
  };
}

/**
 * Every pattern, in creation order — which is also the hook's tiebreak when
 * two patterns match one prompt, so the order is part of the behaviour.
 *
 * With `visibleTo` it is what a session of that project is shown: a private
 * project's patterns are its own, like its other records, and a released one
 * comes anonymous. Those records are for showing and are not written back.
 */
export async function listPatterns(opts: { status?: PatternStatus } & ShownTo = {}): Promise<PatternRecord[]> {
  const hidden = opts.visibleTo === undefined ? [] : hiddenProjectTags(opts.visibleTo, opts.privates);
  const tags = opts.status ? [opts.status === 'active' ? PATTERN_TAG_ACTIVE : PATTERN_TAG_MUTED] : [...PATTERN_TAGS];

  const records: PatternRecord[] = [];
  let offset: string | number | undefined;
  for (;;) {
    const page = await db.scroll({
      filter: {
        must: [{ key: 'confidence', range: { gt: 0 } }],
        should: tags.map((tag) => ({ key: 'tags', match: { value: tag } })),
      },
      with_payload: true,
      with_vector: false,
      limit: 100,
      offset,
    });
    for (const point of page.points) {
      const record = toRecord(point.id, point.payload as Record<string, unknown>);
      if (record) records.push(record);
      else log.warn('pattern-tagged memory has no patternName; ignored', { id: point.id });
    }
    offset = page.next_page_offset as string | number | undefined;
    if (!offset) break;
  }

  records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return opts.visibleTo === undefined ? records : shownTo(opts.visibleTo, records, hidden);
}

/** Resolve a pattern by id or by unique name. Null when there is no such pattern. */
export async function findPattern(ref: { patternId?: string; name?: string }): Promise<PatternRecord | null> {
  if (ref.patternId) {
    const points = await db.retrieve({
      ids: [ref.patternId],
      with_payload: true,
      with_vector: false,
    });
    const payload = points[0]?.payload as Record<string, unknown> | undefined;
    if (!payload || !((payload.confidence as number) > 0)) return null;
    return toRecord(points[0].id, payload);
  }
  if (ref.name) {
    return (await listPatterns()).find((p) => p.name === ref.name) ?? null;
  }
  return null;
}

export async function embedAll(texts: string[]): Promise<number[][]> {
  const out: number[][] = [];
  // Document prefix on both sides: an exemplar is an utterance and so is the
  // prompt it will be compared with — the dedup precedent, not search.
  for (const t of texts) out.push(await embed(t, 'document'));
  return out;
}

export interface CreatePatternInput {
  name: string;
  description: string;
  cues: string[];
  reaction: string;
  exemplars?: string[];
  links?: string[];
  /** Explicit project only. Patterns are about the person, not a repo. */
  project?: string;
  /**
   * The project of the session creating it; `null` when it has none. A private
   * project's session files it under that project (writtenTags()). Undefined is
   * a caller that is not a session.
   */
  sessionProject?: string | null;
}

/**
 * Create a pattern. Validates everything before any write, so a refused call
 * leaves nothing behind.
 */
export async function createPattern(input: CreatePatternInput): Promise<PatternRecord> {
  const name = validateName(input.name);
  const description = validateDescription(input.description);
  const cues = validateCues(input.cues);
  const reaction = validateReaction(input.reaction);
  const exemplars = validateExemplars(input.exemplars);
  const links = validateLinks(input.links);

  if ((await listPatterns()).some((p) => p.name === name)) {
    throw new PatternValidationError(`a pattern named "${name}" already exists; use action "update"`);
  }

  const embedding = await embed(description, 'document');
  const exemplarVectors = await embedAll(exemplars);

  const asked = input.project ? [`project:${input.project}`] : [];
  const tags = withPatternStatusTag(
    input.sessionProject === undefined ? asked : writtenTags(input.sessionProject, [], input.project),
    'active',
  );
  const memory = await storeMemory({
    content: description,
    tier: 'long',
    tags,
    sessionId: `pattern-${Date.now()}`,
    importance: 0.8,
    embedding,
    redactLog: true,
    extraPayload: {
      patternName: name,
      patternCues: cues,
      patternReaction: reaction,
      patternExemplars: exemplars,
      patternExemplarVectors: exemplarVectors,
      patternLinks: links,
    },
  });

  log.info('pattern created', { id: memory.id, name, cues: cues.length, exemplars: exemplars.length });
  return {
    id: memory.id,
    name,
    status: 'active',
    description,
    cues,
    reaction,
    exemplars,
    exemplarVectors,
    links,
    createdAt: memory.createdAt,
    tags,
  };
}

export interface UpdatePatternInput {
  patternId?: string;
  name?: string;
  description?: string;
  cues?: string[];
  reaction?: string;
  exemplars?: string[];
  links?: string[];
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * Update a pattern in place. Partial: omitted fields are kept.
 *
 * Re-embeds only what changed — the description's vector when the description
 * changed, the exemplar vectors when the exemplars did — and writes through
 * setPayload + updateVectors on the same point, the goals.ts discipline.
 *
 * Names are immutable: the name is the handle logs, audit lines and episodes
 * refer to the pattern by, and a rename would orphan all of it.
 *
 * An update drops the pattern's release (`scope:*`), as a goal's does: what was
 * written afterwards is not what the operator released.
 *
 * @returns the updated record, or null when no such pattern exists.
 */
export async function updatePattern(input: UpdatePatternInput): Promise<PatternRecord | null> {
  const existing = await findPattern({ patternId: input.patternId, name: input.name });
  if (!existing) return null;
  if (input.patternId && input.name && input.name !== existing.name) {
    throw new PatternValidationError(
      `pattern ${existing.id} is named "${existing.name}", not "${input.name}"; names cannot be changed`,
    );
  }

  const description = input.description === undefined ? existing.description : validateDescription(input.description);
  const cues = input.cues === undefined ? existing.cues : validateCues(input.cues);
  const reaction = input.reaction === undefined ? existing.reaction : validateReaction(input.reaction);
  const exemplars = input.exemplars === undefined ? existing.exemplars : validateExemplars(input.exemplars);
  const links = input.links === undefined ? existing.links : validateLinks(input.links);

  const exemplarsChanged = !sameList(exemplars, existing.exemplars);
  const tags = existing.tags.filter((tag) => !tag.startsWith(SCOPE_TAG_PREFIX));
  const payload: Record<string, unknown> = {
    tags,
    content: description,
    patternCues: cues,
    patternReaction: reaction,
    patternExemplars: exemplars,
    patternLinks: links,
    patternUpdatedAt: new Date().toISOString(),
  };
  const exemplarVectors = exemplarsChanged ? await embedAll(exemplars) : existing.exemplarVectors;
  if (exemplarsChanged) payload.patternExemplarVectors = exemplarVectors;

  await db.setPayload({ points: [existing.id], payload });
  if (tags.length !== existing.tags.length) await recacheMemory(existing.id, { tags });

  const descriptionChanged = description !== existing.description;
  if (descriptionChanged) {
    const vector = await embed(description, 'document');
    // updateVectors, not upsert: upsert would replace the point and drop the
    // payload just written.
    await db.updateVectors({ points: [{ id: existing.id, vector }] });
    await recacheMemory(existing.id, { content: description });
  }

  log.info('pattern updated in place', {
    id: existing.id,
    name: existing.name,
    reEmbedded: descriptionChanged,
    exemplarsReEmbedded: exemplarsChanged,
  });

  return { ...existing, description, cues, reaction, exemplars, exemplarVectors, links, tags };
}

// ─── Fire statistics (v0.4 Phase 5) ─────────────────────────────────

export interface PatternStat {
  name: string;
  /** Signals recorded on episodes in the window. */
  fired: number;
  /** Of those, how many the conversation engaged with. */
  engaged: number;
}

/**
 * Fires and engagements per pattern over the last `days` days, from the
 * outcomes the capture pipeline recorded on episodes. Most-fired first, name
 * as the tiebreak so the ordering is stable.
 *
 * A bare count. Nothing here interprets it.
 *
 * With `visibleTo`, a pattern that session is not shown is not counted for it
 * either: its name is as much the private project's as its cues are.
 */
export async function recentPatternStats(
  days = 7,
  now = Date.now(),
  opts: ShownTo = {},
): Promise<PatternStat[]> {
  const since = new Date(now - days * 86_400_000).toISOString();
  const byName = new Map<string, PatternStat>();
  for (const o of await getRecentPatternOutcomes(since)) {
    const stat = byName.get(o.name) ?? { name: o.name, fired: 0, engaged: 0 };
    stat.fired++;
    if (o.engaged) stat.engaged++;
    byName.set(o.name, stat);
  }
  if (opts.visibleTo !== undefined && byName.size) {
    const privates = opts.privates ?? privateProjects();
    if (privates.length) {
      const all = await listPatterns();
      const hidden = hiddenProjectTags(opts.visibleTo, privates);
      const shown = new Set(shownTo(opts.visibleTo, all, hidden).map((p) => p.name));
      for (const pattern of all) if (!shown.has(pattern.name)) byName.delete(pattern.name);
    }
  }
  return [...byName.values()].sort((a, b) => b.fired - a.fired || a.name.localeCompare(b.name));
}

/**
 * Mute or unmute: a tag swap and nothing else, like a goal's status. A muted
 * pattern keeps every field — muting is "stop signalling", not "forget".
 *
 * @returns the updated record, or null when no such pattern exists.
 */
export async function setPatternStatus(
  ref: { patternId?: string; name?: string },
  status: PatternStatus,
): Promise<PatternRecord | null> {
  const existing = await findPattern(ref);
  if (!existing) return null;
  const tags = withPatternStatusTag(existing.tags, status);
  await db.setPayload({ points: [existing.id], payload: { tags } });
  await recacheMemory(existing.id, { tags });
  log.info('pattern status set', { id: existing.id, name: existing.name, status });
  return { ...existing, tags, status };
}
