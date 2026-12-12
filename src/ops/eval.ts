// ─── npm run eval ───────────────────────────────────────────────────
// Scores the system against a labelled set, so that a change to a similarity
// threshold, to retrieval or to the extraction prompt has a number before and a
// number after. Three parts, each with its own input file in the set directory:
//
//   retrieval   queries.jsonl       where the expected memories rank
//   pairs       pairs.jsonl         what each similarity threshold would catch
//   extraction  extraction/*.json   what the extraction prompt takes from a transcript
//
// The set is personal data, so it lives outside the repository
// ($JARILO_HOME/eval unless --set says otherwise).
//
// This command NEVER changes the store: no payload field, no access count, no
// "last shown" date, no record of who was shown what. It reads through the same
// searches injection uses and calls nothing that marks what it returns.
//
// Query and memory text may appear on stdout — the operator is looking at their
// own data — and never in a log file. That is why nothing that logs is imported
// statically here: see load().

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isMain } from '../is-main.js';
import {
  AUTO_LINK_SIMILARITY,
  CONTRADICTION_MAX_SIMILARITY,
  CONTRADICTION_MIN_SIMILARITY,
  CONTRADICTION_UNSIGNALLED_SIMILARITY,
  DUPLICATE_SIMILARITY,
  oneLine,
  originMark,
} from '../types/memory.js';
import type { RetrievalResult } from '../memory/retrieval.js';

/** Document cosine at or above which an extracted fact matches a labelled line. */
const MATCH_SIMILARITY = 0.80;

/** How much of a ranking is scored: injection's own number of "relevant context" hits. */
const TOP = 20;

const PARTS = ['retrieval', 'pairs', 'extraction'] as const;
type PartName = (typeof PARTS)[number];

const LABELS = ['same', 'related', 'contradicts', 'unrelated'] as const;
type Label = (typeof LABELS)[number];

const USAGE = 'usage: npm run eval -- [retrieval|pairs|extraction|all] [--set <dir>] [--save]';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ─── Loading the code under measurement ─────────────────────────────

/**
 * Import everything that logs, AFTER the log level is settled: the logger reads
 * JARILO_LOG_LEVEL once, when it is first imported. At `debug` the search logs
 * the query and the store logs content, so `debug` — and any value that is not
 * a level, which the logger treats as "write everything" — becomes `info`.
 */
async function load() {
  if (!['info', 'warn', 'error'].includes(process.env.JARILO_LOG_LEVEL ?? '')) {
    process.env.JARILO_LOG_LEVEL = 'info';
  }
  const [identity, owner, db, embeddings, retrieval, scope, redis, extract, prompts, transcript] = await Promise.all([
    import('../identity.js'),
    import('../owner.js'),
    import('../memory/db.js'),
    import('../memory/embeddings.js'),
    import('../memory/retrieval.js'),
    import('../scope.js'),
    import('../cache/redis.js'),
    import('../pipeline/extract.js'),
    import('../pipeline/prompts.js'),
    import('../pipeline/transcript.js'),
  ]);
  return { identity, owner, db, embeddings, retrieval, scope, redis, extract, prompts, transcript };
}

type Code = Awaited<ReturnType<typeof load>>;

// ─── Reports ────────────────────────────────────────────────────────

/** One headline number. `of` turns a count into "value of of". */
interface Metric {
  key: string;
  label: string;
  value: number | null;
  of?: number;
  /** A ratio or a score, printed with three decimals. */
  ratio?: boolean;
}

interface Report {
  part: PartName;
  notes: string[];
  metrics: Metric[];
  detail: string[];
  /** What --save keeps: numbers and ids, never text. */
  numbers: unknown;
}

const clipped = (text: string, max: number): string => {
  const flat = oneLine(text);
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

const num = (value: number | null): string => (value === null ? 'n/a' : value.toFixed(3));

const ratio = (part: number, whole: number): number | null => (whole ? part / whole : null);

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// ─── Reading the set ────────────────────────────────────────────────

interface QueryCase {
  query: string;
  project: string | null;
  expect: string[];
  note?: string;
}

type Side = { text: string } | { id: string };

interface PairCase {
  a: Side;
  b: Side;
  label: Label;
}

interface ExtractionCase {
  transcript: string;
  expect: string[];
  forbid?: string[];
  project?: string;
  note?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

/** Why a value is not a case of this kind, or null when it is one. */
type Check = (value: unknown) => string | null;

const checkQuery: Check = (value) => {
  if (!isObject(value)) return 'not an object';
  if (!isText(value.query)) return '"query" must be a non-empty string';
  if (value.project !== undefined && value.project !== null && !isText(value.project)) return '"project" must be a name or null';
  if (!isTexts(value.expect) || !value.expect.length) return '"expect" must list at least one memory id';
  return null;
};

const checkPair: Check = (value) => {
  if (!isObject(value)) return 'not an object';
  for (const side of ['a', 'b']) {
    const given = value[side];
    if (!isObject(given) || isText(given.text) === isText(given.id)) return `"${side}" must be {"text": …} or {"id": …}`;
  }
  if (!(LABELS as readonly unknown[]).includes(value.label)) return `"label" must be one of ${LABELS.join(', ')}`;
  return null;
};

const checkExtraction: Check = (value) => {
  if (!isObject(value)) return 'not an object';
  if (!isText(value.transcript)) return '"transcript" must be a path';
  if (!isTexts(value.expect)) return '"expect" must be a list of strings';
  if (value.forbid !== undefined && !isTexts(value.forbid)) return '"forbid" must be a list of strings';
  if (value.project !== undefined && !isText(value.project)) return '"project" must be a name';
  return null;
};

interface Read<T> {
  cases: Array<{ line: number; file: string; value: T }>;
  problems: string[];
}

function readLines<T>(path: string, check: Check): Read<T> {
  const read: Read<T> = { cases: [], problems: [] };
  readFileSync(path, 'utf8').split('\n').forEach((raw, index) => {
    if (!raw.trim()) return;
    const line = index + 1;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      read.problems.push(`${path}:${line}: not valid JSON`);
      return;
    }
    const why = check(value);
    if (why) read.problems.push(`${path}:${line}: ${why}`);
    else read.cases.push({ line, file: path, value: value as T });
  });
  return read;
}

/**
 * The line of the first thing in `text` that is not JSON. A case file is written
 * by hand over several lines, and the parser's own message does not always say
 * where it stopped.
 */
function errorLine(text: string): number {
  const STRING = /"(?:\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})|[^"\\\u0000-\u001f])*"/y;
  const SCALAR = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
  let at = 0;
  const fail = (): never => { throw new SyntaxError('not JSON'); };
  const space = () => { while (at < text.length && ' \t\r\n'.includes(text[at])) at++; };
  const token = (pattern: RegExp) => {
    pattern.lastIndex = at;
    if (!pattern.test(text)) fail();
    at = pattern.lastIndex;
  };
  const value = (): void => {
    space();
    const open = text[at];
    if (open !== '{' && open !== '[') {
      token(open === '"' ? STRING : SCALAR);
      return;
    }
    const close = open === '{' ? '}' : ']';
    at++;
    space();
    if (text[at] === close) { at++; return; }
    for (;;) {
      if (open === '{') {
        space();
        token(STRING);
        space();
        if (text[at] !== ':') fail();
        at++;
      }
      value();
      space();
      if (text[at] === close) { at++; return; }
      if (text[at] !== ',') fail();
      at++;
    }
  };
  try {
    value();
    space();
    if (at < text.length) fail();
  } catch {
    // `at` is where it stopped.
  }
  return text.slice(0, at).split('\n').length;
}

function readCaseFiles(dir: string): Read<ExtractionCase> {
  const read: Read<ExtractionCase> = { cases: [], problems: [] };
  for (const name of caseFiles(dir)) {
    const path = join(dir, name);
    const text = readFileSync(path, 'utf8');
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      read.problems.push(`${path}:${errorLine(text)}: not valid JSON`);
      continue;
    }
    const why = checkExtraction(value);
    if (why) read.problems.push(`${path}:1: ${why}`);
    else read.cases.push({ line: 1, file: path, value: value as ExtractionCase });
  }
  return read;
}

function caseFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

// ─── The store, read only ───────────────────────────────────────────

interface Stored {
  active: boolean;
  vector: number[];
}

/** The records behind these ids, as this caller may read them. An id that is no id has none. */
async function storedRecords(code: Code, ids: string[]): Promise<Map<string, Stored>> {
  const wanted = [...new Set(ids.filter((id) => UUID.test(id)))];
  const points = await code.db.db.retrieve({ ids: wanted, with_payload: ['confidence'], with_vector: true }, { shared: true });
  return new Map(points.map((point) => [String(point.id), {
    active: Number((point.payload as Record<string, unknown> | null | undefined)?.confidence) > 0,
    vector: point.vector as number[],
  }]));
}

// ─── Retrieval ──────────────────────────────────────────────────────

/**
 * What injection would put in "relevant context" for this query in this project,
 * in its order: the project-scoped search, then — when that returned fewer than
 * TOP — an unscoped one for the remaining places, minus what the first already
 * brought.
 *
 * The same two multiHopRetrieve calls, filters and visibility as gatherContext
 * (src/memory/inject.ts). Not gatherContext itself, which marks what it shows.
 * Two differences on purpose: pinned memories are not removed, so an expected id
 * is scored on retrieval alone, and episodes are left out.
 */
async function relevantContext(code: Code, query: string, project: string | null): Promise<RetrievalResult[]> {
  const { multiHopRetrieve } = code.retrieval;
  const { hiddenFrom, hiddenProjectTags } = code.scope;
  const scope = { includeShared: true, visibleTo: project };

  const retrieved = await multiHopRetrieve(
    query,
    { maxDirectHits: TOP },
    project ? { tags: [`project:${project}`], ...scope } : scope,
  );
  const fill = project && retrieved.direct.length < TOP
    ? await multiHopRetrieve(query, { maxDirectHits: TOP - retrieved.direct.length, maxLinkedExpansion: 5 }, scope)
    : null;

  const hidden = hiddenProjectTags(project);
  const shown = (results: RetrievalResult[]) => results.filter((r) => !hiddenFrom(project, r.memory, hidden));
  const first = shown(retrieved.direct);
  // What the first search reached through links is shown under its own heading,
  // and is not repeated by the fill.
  const taken = new Set([...first, ...shown(retrieved.linked)].map((r) => r.memory.id));
  const rest = fill ? shown(fill.direct).filter((r) => !taken.has(r.memory.id)) : [];

  return [...first, ...rest].filter((r) => r.memory.kind !== 'episode');
}

async function runRetrieval(code: Code, cases: Read<QueryCase>['cases']): Promise<Report> {
  const detail: string[] = [];
  const numbers: unknown[] = [];
  let expectedTotal = 0;
  const found = { 5: 0, 10: 0, 20: 0 };
  let scored = 0;
  let reciprocal = 0;
  let nothing = 0;
  let stale = 0;
  let lowest: number | null = null;

  for (const { line, value } of cases) {
    const project = value.project ?? null;
    const expected = [...new Set(value.expect.map((id) => id.toLowerCase()))];
    const records = await storedRecords(code, expected);
    const ranking = await relevantContext(code, value.query, project);

    const results = expected.map((id) => {
      const at = ranking.findIndex((r) => r.memory.id === id);
      const isStale = records.get(id)?.active !== true;
      return {
        id,
        stale: isStale,
        rank: isStale || at < 0 ? null : at + 1,
        score: isStale || at < 0 ? null : ranking[at].vectorScore,
      };
    });
    const unexpected = ranking.filter((r) => !expected.includes(r.memory.id)).slice(0, 3);

    const live = results.filter((r) => !r.stale);
    stale += results.length - live.length;
    if (live.length) {
      scored++;
      expectedTotal += live.length;
      const ranks = live.flatMap((r) => (r.rank === null ? [] : [r.rank]));
      for (const k of [5, 10, 20] as const) found[k] += ranks.filter((rank) => rank <= k).length;
      if (ranks.length) reciprocal += 1 / Math.min(...ranks);
      else nothing++;
      for (const r of live) {
        if (r.score !== null && (lowest === null || r.score < lowest)) lowest = r.score;
      }
    }

    detail.push(`queries.jsonl:${line}  [${project ?? 'no project'}]  ${clipped(value.query, 120)}`);
    if (value.note) detail.push(`  note: ${clipped(value.note, 120)}`);
    for (const r of results) {
      const outcome = r.stale ? 'stale label' : r.rank === null ? `not in top ${TOP}` : `rank ${r.rank}, score ${num(r.score)}`;
      detail.push(`  expected ${r.id}: ${outcome}`);
    }
    for (const r of unexpected) {
      detail.push(`  also    ${r.memory.id}  ${num(r.vectorScore)}  ${originMark(r.memory)}${clipped(r.memory.content, 90)}`);
    }
    numbers.push({ line, expected: results, unexpected: unexpected.map((r) => ({ id: r.memory.id, score: r.vectorScore })) });
  }

  return {
    part: 'retrieval',
    notes: [
      `Ranks what injection puts in "relevant context": the project's search, then the unscoped fill, one list of at most ${TOP}.`,
      'Pinned memories are not removed; episodes are left out.',
    ],
    metrics: [
      { key: 'retrieval.cases', label: 'cases scored', value: scored, of: cases.length },
      { key: 'retrieval.recall@5', label: 'recall@5', value: ratio(found[5], expectedTotal), ratio: true },
      { key: 'retrieval.recall@10', label: 'recall@10', value: ratio(found[10], expectedTotal), ratio: true },
      { key: 'retrieval.recall@20', label: 'recall@20', value: ratio(found[20], expectedTotal), ratio: true },
      { key: 'retrieval.mrr', label: 'mean reciprocal rank', value: ratio(reciprocal, scored), ratio: true },
      { key: 'retrieval.casesWithNothing', label: `cases with nothing in top ${TOP}`, value: nothing },
      { key: 'retrieval.lowestFoundScore', label: 'lowest score found at', value: lowest, ratio: true },
      { key: 'retrieval.staleLabels', label: 'stale labels', value: stale },
    ],
    detail,
    numbers: { cases: numbers },
  };
}

// ─── Pairs ──────────────────────────────────────────────────────────

/** The quantile `q` of an ascending list, interpolated. */
function quantile(sorted: number[], q: number): number {
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low);
}

/** The thresholds the code uses today, each marked on its row of the table. */
const IN_USE: ReadonlyArray<{ name: string; value: number }> = [
  { name: 'DUPLICATE_SIMILARITY', value: DUPLICATE_SIMILARITY },
  { name: 'AUTO_LINK_SIMILARITY', value: AUTO_LINK_SIMILARITY },
  { name: 'CONTRADICTION_MIN_SIMILARITY', value: CONTRADICTION_MIN_SIMILARITY },
  { name: 'CONTRADICTION_MAX_SIMILARITY', value: CONTRADICTION_MAX_SIMILARITY },
  { name: 'CONTRADICTION_UNSIGNALLED_SIMILARITY', value: CONTRADICTION_UNSIGNALLED_SIMILARITY },
];

async function runPairs(code: Code, cases: Read<PairCase>['cases']): Promise<Report> {
  const ids = cases.flatMap(({ value }) => [value.a, value.b].flatMap((side) => ('id' in side ? [side.id.toLowerCase()] : [])));
  const records = await storedRecords(code, ids);
  // A text that stands in several pairs is embedded once.
  const embedded = new Map<string, number[]>();
  const vectorOf = async (side: Side): Promise<number[] | null> => {
    if ('id' in side) return records.get(side.id.toLowerCase())?.vector ?? null;
    let vector = embedded.get(side.text);
    if (!vector) {
      vector = await code.embeddings.embed(side.text, 'document');
      embedded.set(side.text, vector);
    }
    return vector;
  };
  const describe = (side: Side): string => ('id' in side ? side.id : clipped(side.text, 60));

  const pairs: Array<{ line: number; label: Label; score: number }> = [];
  const perPair: string[] = [];
  let stale = 0;
  for (const { line, value } of cases) {
    const a = await vectorOf(value.a);
    const b = await vectorOf(value.b);
    const where = `pairs.jsonl:${line}  ${value.label.padEnd(11)}`;
    if (!a || !b) {
      stale++;
      perPair.push(`  ${where}  stale label  ${describe(value.a)}  |  ${describe(value.b)}`);
      continue;
    }
    const score = cosine(a, b);
    pairs.push({ line, label: value.label, score });
    perPair.push(`  ${where}  ${score.toFixed(4)}  ${describe(value.a)}  |  ${describe(value.b)}`);
  }

  const of = (...labels: Label[]) => pairs.filter((p) => labels.includes(p.label));
  const same = of('same');
  const notSame = of('related', 'contradicts', 'unrelated');
  const linkable = of('related', 'same');
  const unrelated = of('unrelated');
  const contradicting = of('contradicts');
  const rest = of('same', 'related', 'unrelated');

  // Each count compares the way the code that uses the threshold compares.
  const duplicate = (list: typeof pairs, t: number) => list.filter((p) => p.score >= t).length;
  const linked = (list: typeof pairs, t: number) => list.filter((p) => p.score > t).length;
  const banded = (list: typeof pairs, t: number) =>
    list.filter((p) => p.score >= t && p.score <= CONTRADICTION_MAX_SIMILARITY).length;

  const distributions = LABELS.map((label) => {
    const scores = of(label).map((p) => p.score).sort((a, b) => a - b);
    return {
      label,
      count: scores.length,
      ...(scores.length
        ? {
          min: scores[0],
          p25: quantile(scores, 0.25),
          median: quantile(scores, 0.5),
          p75: quantile(scores, 0.75),
          max: scores[scores.length - 1],
        }
        : {}),
    };
  });

  const table = [];
  for (let step = 60; step <= 95; step++) {
    const t = step / 100;
    table.push({
      threshold: t,
      sameCaught: duplicate(same, t),
      otherMerged: duplicate(notSame, t),
      linkedCaught: linked(linkable, t),
      unrelatedLinked: linked(unrelated, t),
      contradictsInBand: banded(contradicting, t),
      othersInBand: banded(rest, t),
      marks: IN_USE.filter((u) => Math.round(u.value * 100) === step).map((u) => u.name),
    });
  }

  const cell = (value: number, whole: number, width: number) => `${value}/${whole}`.padStart(width);
  const detail = [
    'Cosine by label:',
    `  ${'label'.padEnd(11)} count    min    25%  median    75%    max`,
    ...distributions.map((d) => `  ${d.label.padEnd(11)} ${String(d.count).padStart(5)}  `
      + [d.min, d.p25, d.median, d.p75, d.max].map((v) => (v === undefined ? '-' : v.toFixed(3)).padStart(5)).join('  ')),
    '',
    'Thresholds. Each pair of columns counts pairs that pass threshold t, out of all of that kind:',
    `  duplicate (score >= t): "same" caught, other labels wrongly merged`,
    `  auto-link (score > t): "related"+"same" linked, "unrelated" linked`,
    `  contradiction band (t <= score <= ${CONTRADICTION_MAX_SIMILARITY}, inclusive): "contradicts" inside, the rest inside`,
    `     t    same   other |  linked   unrel | contra    rest`,
    ...table.map((row) => `  ${row.threshold.toFixed(2)}`
      + `  ${cell(row.sameCaught, same.length, 6)}  ${cell(row.otherMerged, notSame.length, 6)} |`
      + ` ${cell(row.linkedCaught, linkable.length, 7)} ${cell(row.unrelatedLinked, unrelated.length, 7)} |`
      + ` ${cell(row.contradictsInBand, contradicting.length, 6)}  ${cell(row.othersInBand, rest.length, 6)}`
      + (row.marks.length ? `  <- ${row.marks.join(', ')}` : '')),
    '',
    'Pairs:',
    ...perPair,
  ];

  const metric = (key: string, label: string, value: number, whole: number): Metric =>
    ({ key: `pairs.${key}`, label, value, of: whole });
  const dup = `duplicate >= ${DUPLICATE_SIMILARITY}`;
  const link = `auto-link > ${AUTO_LINK_SIMILARITY}`;
  const band = `contradiction band ${CONTRADICTION_MIN_SIMILARITY}..${CONTRADICTION_MAX_SIMILARITY}`;
  const bare = `no signal, ${CONTRADICTION_UNSIGNALLED_SIMILARITY}..${CONTRADICTION_MAX_SIMILARITY}`;

  return {
    part: 'pairs',
    notes: [
      `Comparisons as the code makes them: duplicate is >=, auto-link is >, the contradiction band includes both ends.`,
    ],
    metrics: [
      metric('scored', 'pairs scored', pairs.length, cases.length),
      metric('duplicateSameCaught', `${dup}: "same" caught`, duplicate(same, DUPLICATE_SIMILARITY), same.length),
      metric('duplicateOtherMerged', `${dup}: others merged`, duplicate(notSame, DUPLICATE_SIMILARITY), notSame.length),
      metric('autoLinkCaught', `${link}: "related"+"same"`, linked(linkable, AUTO_LINK_SIMILARITY), linkable.length),
      metric('autoLinkUnrelated', `${link}: "unrelated"`, linked(unrelated, AUTO_LINK_SIMILARITY), unrelated.length),
      metric('bandContradicts', `${band}: "contradicts"`, banded(contradicting, CONTRADICTION_MIN_SIMILARITY), contradicting.length),
      metric('bandOthers', `${band}: others`, banded(rest, CONTRADICTION_MIN_SIMILARITY), rest.length),
      metric('unsignalledContradicts', `${bare}: "contradicts"`, banded(contradicting, CONTRADICTION_UNSIGNALLED_SIMILARITY), contradicting.length),
      metric('unsignalledOthers', `${bare}: others`, banded(rest, CONTRADICTION_UNSIGNALLED_SIMILARITY), rest.length),
      { key: 'pairs.staleLabels', label: 'stale labels', value: stale },
    ],
    detail,
    numbers: { distributions, table, pairs },
  };
}

// ─── Extraction ─────────────────────────────────────────────────────

/** The directory name of the `cwd` a transcript records, as the capture hook names a project. */
function transcriptProject(path: string): string | undefined {
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    try {
      const cwd = (JSON.parse(line) as { cwd?: unknown } | null)?.cwd;
      if (isText(cwd)) return basename(cwd) || undefined;
    } catch {
      // A blank or partial line records nothing.
    }
  }
  return undefined;
}

async function runExtraction(code: Code, cases: Read<ExtractionCase>['cases']): Promise<Report> {
  const { sliceTranscript, isTrivial } = code.transcript;
  const { buildExtractionPrompt, buildExternalExtractionPrompt } = code.prompts;
  const { runExtractionViaClaude } = code.extract;

  // Everything is sliced first, so the number of calls is known before one is made.
  const prepared = cases.map(({ file, value }) => {
    const path = resolve(dirname(file), value.transcript);
    if (!existsSync(path)) return { file, value, run: null };
    const slice = sliceTranscript(path);
    return { file, value, run: { slice, project: value.project ?? transcriptProject(path) ?? 'unknown' } };
  });
  const calls = prepared.reduce((n, c) => n + (c.run ? (c.run.slice.externalText ? 2 : 1) : 0), 0);
  console.log(`extraction: about to make ${calls} model call(s) for ${prepared.length} case(s)`);

  // The model's process is started in JARILO_HOME, so that has to exist.
  mkdirSync(jariloHome(), { recursive: true });

  const today = new Date().toISOString().split('T')[0];
  const detail: string[] = [];
  const numbers: unknown[] = [];
  let scored = 0;
  let expectedTotal = 0;
  let foundTotal = 0;
  let factTotal = 0;
  let extraTotal = 0;
  let forbidTotal = 0;
  let forbidMatched = 0;
  let failed = 0;

  const factsOf = async (prompt: string): Promise<string[]> =>
    (await runExtractionViaClaude(prompt)).facts.map((f) => f?.content).filter(isText);
  const reason = (err: unknown): string => clipped(err instanceof Error ? err.message : String(err), 200);

  for (const { file, value, run } of prepared) {
    const name = basename(file);
    detail.push(`extraction/${name}${value.note ? `  — ${clipped(value.note, 100)}` : ''}`);
    if (!run) {
      failed++;
      detail.push(`  transcript not found: ${value.transcript}`);
      numbers.push({ file: name, failed: true });
      continue;
    }
    const { slice, project } = run;
    if (isTrivial(slice)) detail.push('  (the pipeline would skip this transcript as too short to extract)');

    let facts: string[];
    try {
      facts = await factsOf(buildExtractionPrompt({
        project,
        today,
        conversation: slice.trustedText,
        activeGoals: [],
        patternSignals: slice.patternSignals,
      }));
    } catch (err) {
      failed++;
      detail.push(`  extraction failed: ${reason(err)}`);
      numbers.push({ file: name, failed: true });
      continue;
    }
    // As in the pipeline, a failed outside-content call costs its own facts only.
    if (slice.externalText) {
      try {
        facts.push(...await factsOf(buildExternalExtractionPrompt({ project, today, material: slice.externalText })));
      } catch (err) {
        detail.push(`  outside-content extraction failed: ${reason(err)}`);
      }
    }

    const vectors: number[][] = [];
    for (const fact of facts) vectors.push(await code.embeddings.embed(fact, 'document'));
    const matched = new Set<number>();
    /** The best score any fact has against this line; marks every fact that matches it. */
    const match = async (line: string): Promise<number> => {
      const vector = await code.embeddings.embed(line, 'document');
      let best = 0;
      vectors.forEach((fact, index) => {
        const score = cosine(fact, vector);
        if (score > best) best = score;
        if (score >= MATCH_SIMILARITY) matched.add(index);
      });
      return best;
    };

    const expected: number[] = [];
    for (const line of value.expect) {
      const best = await match(line);
      expected.push(best);
      detail.push(`  ${best >= MATCH_SIMILARITY ? 'found    ' : 'missed   '} ${best.toFixed(3)}  ${clipped(line, 110)}`);
    }
    const forbidden: number[] = [];
    for (const line of value.forbid ?? []) {
      const best = await match(line);
      forbidden.push(best);
      if (best >= MATCH_SIMILARITY) detail.push(`  FORBIDDEN ${best.toFixed(3)}  ${clipped(line, 110)}`);
    }
    const extra = facts.filter((_, index) => !matched.has(index));
    for (const fact of extra) detail.push(`  extra            ${clipped(fact, 110)}`);

    const found = expected.filter((s) => s >= MATCH_SIMILARITY).length;
    const hits = forbidden.filter((s) => s >= MATCH_SIMILARITY).length;
    scored++;
    expectedTotal += expected.length;
    foundTotal += found;
    factTotal += facts.length;
    extraTotal += extra.length;
    forbidTotal += forbidden.length;
    forbidMatched += hits;
    numbers.push({
      file: name, expected: expected.length, found, facts: facts.length, extra: extra.length,
      forbidden: forbidden.length, forbiddenMatched: hits, expectedScores: expected, forbiddenScores: forbidden,
    });
  }

  return {
    part: 'extraction',
    notes: [
      `A fact matches a labelled line at cosine >= ${MATCH_SIMILARITY}.`,
      'The active goals list is left out of the prompt, and the pipeline\'s later filters',
      '(pattern-name drop, reserved tags, arbitration) are not applied.',
    ],
    metrics: [
      { key: 'extraction.cases', label: 'cases scored', value: scored, of: prepared.length },
      { key: 'extraction.found', label: 'expected facts found', value: foundTotal, of: expectedTotal },
      { key: 'extraction.recall', label: 'recall', value: ratio(foundTotal, expectedTotal), ratio: true },
      { key: 'extraction.facts', label: 'facts extracted', value: factTotal },
      { key: 'extraction.extra', label: 'facts that matched nothing', value: extraTotal },
      { key: 'extraction.forbiddenMatched', label: 'forbidden lines matched', value: forbidMatched, of: forbidTotal },
      { key: 'extraction.failed', label: 'cases that did not run', value: failed },
    ],
    detail,
    numbers: { cases: numbers },
  };
}

// ─── Results over time ──────────────────────────────────────────────

const RESULT_FILE = /^\d{8}T\d{9}Z\.json$/;

interface Earlier {
  name: string;
  headline: Record<string, unknown>;
}

/** The newest saved results that hold any number of this part. */
function earlierResults(dir: string, part: PartName): Earlier | null {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => RESULT_FILE.test(name)).sort().reverse();
  } catch {
    return null;
  }
  for (const name of names) {
    try {
      const { headline } = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { headline?: Record<string, unknown> };
      if (headline && Object.keys(headline).some((key) => key.startsWith(`${part}.`))) return { name, headline };
    } catch {
      // Not a results file after all.
    }
  }
  return null;
}

function headlineLines(report: Report, earlier: Earlier | null): string[] {
  const lines = [
    `${report.part.toUpperCase()}${earlier ? `  (change since results/${earlier.name})` : ''}`,
    ...report.notes.map((note) => `  ${note}`),
  ];
  for (const m of report.metrics) {
    let shown = m.ratio ? num(m.value) : String(m.value);
    if (m.of !== undefined) shown += ` of ${m.of}`;
    const before = earlier?.headline[m.key];
    if (typeof before === 'number' && m.value !== null) {
      const change = m.value - before;
      shown += `  (change ${change < 0 ? '-' : '+'}${m.ratio ? Math.abs(change).toFixed(3) : Math.abs(change)})`;
    }
    lines.push(`  ${m.label.padEnd(44)} ${shown}`);
  }
  return lines;
}

/** Numbers and ids only, readable by the operator alone. */
function saveResults(dir: string, reports: Report[]): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const path = join(dir, `${stamp}.json`);
  const headline = Object.fromEntries(reports.flatMap((r) => r.metrics.map((m) => [m.key, m.value])));
  const parts = Object.fromEntries(reports.map((r) => [r.part, r.numbers]));
  writeFileSync(path, `${JSON.stringify({ stamp, headline, ...parts }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return path;
}

// ─── The command ────────────────────────────────────────────────────

const jariloHome = (): string => process.env.JARILO_HOME || join(homedir(), '.jarilo');

interface Options {
  part: PartName | 'all';
  set: string;
  save: boolean;
}

function parseArgs(args: string[]): Options | null {
  const options: Options = { part: 'all', set: join(jariloHome(), 'eval'), save: false };
  let named = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--save') {
      options.save = true;
    } else if (arg === '--set' && args[i + 1] && !args[i + 1].startsWith('--')) {
      options.set = resolve(args[++i]);
    } else if (!named && (arg === 'all' || (PARTS as readonly string[]).includes(arg))) {
      options.part = arg as Options['part'];
      named = true;
    } else {
      return null;
    }
  }
  return options;
}

const INPUTS: Record<PartName, { path: string; looks: string }> = {
  retrieval: {
    path: 'queries.jsonl',
    looks: '{"query": "…", "project": "<name>" or null, "expect": ["<memory id>"], "note": "optional"}',
  },
  pairs: {
    path: 'pairs.jsonl',
    looks: '{"a": {"text": "…"} or {"id": "<memory id>"}, "b": …, "label": "same|related|contradicts|unrelated"}',
  },
  extraction: {
    path: 'extraction/*.json',
    looks: '{"transcript": "<path to .jsonl>", "expect": ["…"], "forbid": ["…"], "project": "optional", "note": "optional"}',
  },
};

function howTo(set: string, parts: readonly PartName[]): string {
  return [
    `Nothing to evaluate. Put the labelled set in ${set} (or name another with --set):`,
    ...parts.flatMap((part) => [
      `  ${INPUTS[part].path}  (${part}${part === 'extraction' ? ', one case per file' : ', one case per line'})`,
      `    ${INPUTS[part].looks}`,
    ]),
  ].join('\n');
}

export async function runEval(args: string[]): Promise<number> {
  const options = parseArgs(args);
  if (!options) {
    console.error(USAGE);
    return 2;
  }

  const wanted: readonly PartName[] = options.part === 'all' ? PARTS : [options.part];
  const queries = join(options.set, 'queries.jsonl');
  const pairsFile = join(options.set, 'pairs.jsonl');
  const caseDir = join(options.set, 'extraction');
  const present = wanted.filter((part) => (part === 'retrieval'
    ? existsSync(queries)
    : part === 'pairs' ? existsSync(pairsFile) : caseFiles(caseDir).length > 0));
  if (!present.length) {
    console.log(howTo(options.set, wanted));
    return 0;
  }

  // Read and checked before anything is loaded or run: a part with a bad line is
  // not run at all, since numbers over part of a set compare with nothing.
  const problems: string[] = [];
  const usable = <T>(read: Read<T>): Read<T>['cases'] | null => {
    problems.push(...read.problems);
    return read.problems.length ? null : read.cases;
  };
  const queryCases = present.includes('retrieval') ? usable(readLines<QueryCase>(queries, checkQuery)) : null;
  const pairCases = present.includes('pairs') ? usable(readLines<PairCase>(pairsFile, checkPair)) : null;
  const extractionCases = present.includes('extraction') ? usable(readCaseFiles(caseDir)) : null;
  for (const problem of problems) console.log(`${problem} — that part is not run`);
  if (!queryCases && !pairCases && !extractionCases) return 1;

  const code = await load();
  try {
    // Strict wherever users are on record, as every operator command is.
    code.identity.strictWhenShared();
    const reports = await code.owner.runAsOwner(code.owner.configuredOwner(), async () => {
      const done: Report[] = [];
      if (queryCases) done.push(await runRetrieval(code, queryCases));
      if (pairCases) done.push(await runPairs(code, pairCases));
      if (extractionCases) done.push(await runExtraction(code, extractionCases));
      return done;
    });

    const results = join(options.set, 'results');
    console.log(`\nJarilo eval — ${options.set}\n`);
    for (const report of reports) {
      console.log(`${headlineLines(report, earlierResults(results, report.part)).join('\n')}\n`);
    }
    if (options.save) console.log(`saved: ${saveResults(results, reports)}\n`);
    for (const report of reports) {
      console.log(`── ${report.part}, in detail ──\n${report.detail.join('\n')}\n`);
    }
  } finally {
    await code.redis.closeRedis();
  }
  return problems.length ? 1 : 0;
}

if (isMain(import.meta.url)) {
  // Exit once stdout has drained: a long report through a pipe is written in pieces.
  const exit = (code: number) => process.stdout.write('', () => process.exit(code));
  runEval(process.argv.slice(2)).then(exit, (err) => {
    console.error(`eval failed: ${err instanceof Error ? err.message : String(err)}`);
    exit(1);
  });
}
