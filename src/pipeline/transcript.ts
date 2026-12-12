// ─── Transcript Slicing ─────────────────────────────────────────────
// Turns a Claude Code JSONL transcript into a compact conversation slice for
// the extraction model.
//
// A raw transcript is mostly not conversation: tool results, thinking blocks,
// file snapshots, mode changes, slash-command echoes. Feeding that to an
// extractor buries the few sentences that actually carry a fact, and costs
// tokens by the megabyte (a routine session here is 1.2 MB of JSONL).
//
// What survives:
//   - user text (what the user actually typed)
//   - assistant text (what was concluded, not how it was reasoned)
//   - tool_use NAMES only, as a one-line trace of what was done
//
// What is dropped, and why:
//   - tool_result payloads — file contents and command output, the bulk of the
//     bytes, and a fact worth keeping will have been restated in prose
//   - thinking blocks — private reasoning, not conclusions
//   - isMeta entries and slash-command wrappers — UI plumbing, not speech
//   - isSidechain entries — subagent conversations, whose conclusions reach the
//     main thread as assistant text anyway
//   - system-reminder blocks — injected instructions, not something the user said
//   - task notifications and compaction summaries — user-ROLE entries that the
//     harness wrote. One is a background task's output, the other restates turns
//     that were already sliced; kept, both were read as things the user said
//   - attachments — EXCEPT pattern-signal lines from hook additional context
//     (v0.4), which are kept as bracketed system notes at their position so the
//     extractor can judge whether the conversation engaged with them. Nothing
//     else in an attachment survives: the injected memory context in particular
//     must not be re-extracted as if it were something said this session.
//
// What is kept but MARKED `external`, because it came from outside the
// conversation and nobody in it vouched for it:
//   - pasted text — the user chose it and did not write it
//   - assistant text written after outside content entered the session (a web
//     page, a search, another MCP server's tool, a message from another
//     session, a paste) and before the user next typed: it restates that content
// A slice carries three renderings: `text` (everything), `trustedText` (without
// the marked messages) and `externalText` (only them, with what the user had
// asked). Which one a prompt reads is the pipeline's decision, not this module's.
//
// What this cannot see: outside content fetched by a shell command, or read
// from a downloaded file. Those tools are also how every local file is read;
// counting network-looking commands marked a quarter of all assistant text on
// real sessions, against under 4% without them.

import { readFileSync } from 'node:fs';
import { createLogger } from '../logger.js';

const log = createLogger('pipeline');

/** Max characters kept from any single message. */
export const MAX_MESSAGE_CHARS = 2_000;

/** Max characters in the whole slice. The tail is kept — recent turns matter most. */
export const MAX_SLICE_CHARS = 150_000;

/** Below this many messages a session has nothing worth extracting. */
export const MIN_MESSAGES = 4;

export interface SlicedMessage {
  /** 'system' is a pattern-signal note (v0.4), never counted as conversation. */
  role: 'user' | 'assistant' | 'system';
  text: string;
  /** Source line number in the JSONL, used for incremental re-runs. */
  line: number;
  /**
   * The id of the assistant message this entry is part of. The CLI writes one
   * message as several entries — its text, and each tool call, separately — and
   * they share this. Absent on user entries and in transcripts without ids.
   */
  turn?: string;
  /**
   * Set when the text came from outside the conversation:
   *   'pasted'  — the user pasted it (role 'user', rendered as PASTED)
   *   'derived' — the assistant wrote it after outside content entered the
   *               session and before the user next typed
   */
  external?: 'pasted' | 'derived';
  /**
   * A user-role text that came in the same entry as a tool result: it is kept
   * as conversation, and it is not something the user typed.
   */
  untyped?: true;
}

export interface TranscriptSlice {
  messages: SlicedMessage[];
  /** Last JSONL line number consumed, recorded so a later run can resume past it. */
  lastLine: number;
  /** The whole kept conversation, external messages included. */
  text: string;
  /** The conversation without its external messages: each run of them is one OMITTED line. */
  trustedText: string;
  /** Only the external messages, each run led by what the user last typed. '' when there are none. */
  externalText: string;
  /**
   * Memories the session saved itself, through memory_save or memory_consolidate,
   * within the lines read: each id the tool answered with — `episode` when it names the episode
   * a memory_consolidate call created — and whether the call was made after
   * the session read something the user was never shown — a page, another
   * tool, another session. A paste does not count here: the user chose that
   * text and typed the request around it.
   */
  toolWrites: Array<{ id: string; external: boolean; episode?: true }>;
  /**
   * Pattern names that were signalled within the kept slice, in order, one
   * per signal note. The allowlist for the extractor's patternOutcomes: a name
   * that is not here was never signalled, so no outcome can be recorded for it.
   */
  patternSignals: string[];
}

/**
 * A pattern signal as the inject hook renders it — one line, strictly shaped.
 * Anything looser would let a memory that merely quotes the prefix be taken for
 * a signal.
 */
const SIGNAL_LINE = /^\[Jarilo pattern signal — "([a-z0-9-]{3,32})": matched (?:exemplar|".*?")\..*\]$/;

/**
 * The pattern-signal lines in a `hook_additional_context` attachment, and
 * nothing else from it. On the injection prompt the signal is the last block
 * after the whole compact memory view; on later prompts it is the only line.
 */
export function extractSignalLines(attachment: unknown): Array<{ line: string; name: string }> {
  if (!attachment || typeof attachment !== 'object') return [];
  const a = attachment as Record<string, unknown>;
  if (a.type !== 'hook_additional_context') return [];
  const content = Array.isArray(a.content) ? a.content : typeof a.content === 'string' ? [a.content] : [];
  const out: Array<{ line: string; name: string }> = [];
  for (const block of content) {
    if (typeof block !== 'string') continue;
    for (const raw of block.split('\n')) {
      const line = raw.trim();
      const m = SIGNAL_LINE.exec(line);
      if (m) out.push({ line, name: m[1] });
    }
  }
  return out;
}

// ─── What counts as outside content ─────────────────────────────────

const MCP_SERVER_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The MCP servers whose results are NOT outside content: the memory system's
 * own, plus any the operator names in JARILO_TRUSTED_MCP (comma-separated
 * server names). An entry that is not a plain server name is ignored.
 */
export function parseTrustedMcp(raw: string | undefined): Set<string> {
  const named = (raw ?? '').split(',').map((name) => name.trim()).filter((name) => MCP_SERVER_NAME.test(name));
  return new Set(['jarilo', ...named]);
}

const TRUSTED_MCP = parseTrustedMcp(process.env.JARILO_TRUSTED_MCP);

/**
 * Does calling this tool bring text into the session that nobody in the
 * conversation wrote? The web tools do, and so does every MCP server except the
 * trusted ones: a calendar entry, a ticket or an inbox is written by other
 * people. A subagent counts only when its whole job is fetching a page.
 */
export function isExternalTool(name: string, input?: unknown, trusted: Set<string> = TRUSTED_MCP): boolean {
  if (name === 'WebFetch' || name === 'WebSearch') return true;
  if (name.startsWith('mcp__')) return !trusted.has(name.split('__')[1] ?? '');
  if (name === 'Agent' || name === 'Task') {
    return (input as { subagent_type?: unknown } | null | undefined)?.subagent_type === 'web-fetch';
  }
  return false;
}

/**
 * Who wrote a user-role entry. The harness records it in `origin`; a transcript
 * from before it did has no such field and is read as typed.
 *
 *   human   — the user
 *   harness — a task notification or a compaction summary
 *   other   — another session, or a kind this code has never seen. Not the
 *             user either way.
 */
function senderOf(entry: Record<string, unknown>): 'human' | 'harness' | 'other' {
  if (entry.isCompactSummary === true) return 'harness';
  const origin = entry.origin;
  const kind = origin && typeof origin === 'object' ? (origin as { kind?: unknown }).kind : undefined;
  if (kind === undefined || kind === 'human') return 'human';
  if (kind === 'task-notification') return 'harness';
  return 'other';
}

const PASTE_OPEN = /<pasted_content\b([^>]*)>/;

/**
 * Separate what the user typed from what they pasted.
 *
 * The closing tag repeats the opening tag's attributes, a random id included,
 * so pasted text cannot close its own block and pass the rest of itself off as
 * typed. A block that is never closed runs to the end of the message.
 */
export function splitPasted(text: string): { typed: string; pasted: string[] } {
  if (!PASTE_OPEN.test(text)) return { typed: text, pasted: [] };

  const typed: string[] = [];
  const pasted: string[] = [];
  let rest = text;
  for (;;) {
    const open = PASTE_OPEN.exec(rest);
    if (!open) break;
    typed.push(rest.slice(0, open.index));
    const after = rest.slice(open.index + open[0].length);
    const closer = `</pasted_content${open[1]}>`;
    const end = after.indexOf(closer);
    if (end === -1) {
      pasted.push(after);
      rest = '';
      break;
    }
    pasted.push(after.slice(0, end));
    rest = after.slice(end + closer.length);
  }
  typed.push(rest);

  return {
    typed: typed.map((part) => part.trim()).filter(Boolean).join('\n'),
    pasted: pasted.map((part) => part.trim()).filter(Boolean),
  };
}

/** Strip injected <system-reminder> blocks — instructions, not user speech. */
function stripSystemReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
}

/**
 * Slash-command plumbing arrives as ordinary user messages, and so do the
 * user's own shell commands with their output, and — in transcripts that carry
 * no `origin` — task notifications. They describe the UI, not the work.
 */
function isCommandPlumbing(text: string): boolean {
  return /^<(command-name|command-message|command-args|local-command-stdout|local-command-caveat|task-notification|bash-input|bash-stdout|bash-stderr)>/.test(text.trim());
}

/** The tools whose results name the memories they stored. */
const WRITE_TOOLS = { mcp__jarilo__memory_save: 'save', mcp__jarilo__memory_consolidate: 'consolidate' } as const;
type WriteTool = (typeof WRITE_TOOLS)[keyof typeof WRITE_TOOLS];

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SAVED_ID = new RegExp(`^Memory saved: (${UUID})\\b`);
const CONSOLIDATED = 'Consolidation complete: ';
const STORED_LINE = new RegExp(`^Stored: (${UUID})$`, 'gm');
const EPISODE_LINE = new RegExp(`^Episode: (${UUID})$`, 'gm');

/**
 * The ids a write tool's result answered with. Only the exact shapes count, and
 * each only for its own tool: a result that opens as that tool's success does.
 * A near-duplicate notice names a memory too — the one that was NOT written.
 */
function writtenIds(content: unknown): Record<WriteTool, string[]> & { episodes: string[] } {
  const text = (typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
            ? (part as { text: string }).text
            : ''))
          .join('\n')
      : '').trim();
  const saved = SAVED_ID.exec(text)?.[1];
  const lines = (shape: RegExp) => (text.startsWith(CONSOLIDATED) ? [...text.matchAll(shape)].map((m) => m[1]) : []);
  return {
    save: saved ? [saved] : [],
    consolidate: lines(STORED_LINE),
    episodes: lines(EPISODE_LINE),
  };
}

/** Pull the text out of a message's content, which is either a string or a block array. */
function extractText(content: unknown): {
  text: string;
  toolNames: string[];
  externalCall: boolean;
  hasToolResult: boolean;
  /** The memory_save and memory_consolidate calls in this message. */
  writeCalls: Array<{ id: string; tool: WriteTool }>;
  /** What the tool results in this message name, should they answer such a call. */
  results: Array<{ toolUseId: string; ids: ReturnType<typeof writtenIds> }>;
} {
  if (typeof content === 'string') {
    return { text: content, toolNames: [], externalCall: false, hasToolResult: false, writeCalls: [], results: [] };
  }
  if (!Array.isArray(content)) {
    return { text: '', toolNames: [], externalCall: false, hasToolResult: false, writeCalls: [], results: [] };
  }

  const parts: string[] = [];
  const toolNames: string[] = [];
  const writeCalls: Array<{ id: string; tool: WriteTool }> = [];
  const results: Array<{ toolUseId: string; ids: ReturnType<typeof writtenIds> }> = [];
  let externalCall = false;
  let hasToolResult = false;

  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text);
    } else if (b.type === 'tool_use' && typeof b.name === 'string') {
      toolNames.push(b.name);
      if (isExternalTool(b.name, b.input)) externalCall = true;
      if (Object.hasOwn(WRITE_TOOLS, b.name) && typeof b.id === 'string') {
        writeCalls.push({ id: b.id, tool: WRITE_TOOLS[b.name as keyof typeof WRITE_TOOLS] });
      }
    } else if (b.type === 'tool_result') {
      // The payload is intentionally ignored, like thinking: an entry carrying
      // one is not the user typing, and that is all it says. One exception —
      // memory_save and memory_consolidate answer with the ids they stored
      // under, which is how the pipeline finds what the session saved itself.
      hasToolResult = true;
      if (b.is_error !== true && typeof b.tool_use_id === 'string') {
        results.push({ toolUseId: b.tool_use_id, ids: writtenIds(b.content) });
      }
    }
  }

  return { text: parts.join('\n'), toolNames, externalCall, hasToolResult, writeCalls, results };
}

const clip = (body: string): string =>
  body.length > MAX_MESSAGE_CHARS ? `${body.slice(0, MAX_MESSAGE_CHARS)}…[truncated]` : body;

/**
 * Parse and slice a transcript file.
 *
 * @param path - Path to the JSONL transcript.
 * @param afterLine - Only keep lines beyond this 1-based line number.
 *   PreCompact fires mid-session and SessionEnd fires again at the end, so the
 *   second run should only see what the first did not.
 */
export function sliceTranscript(path: string, afterLine = 0): TranscriptSlice {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    log.warn('transcript unreadable', { path, error: err instanceof Error ? err.message : err });
    return { messages: [], lastLine: afterLine, text: '', trustedText: '', externalText: '', toolWrites: [], patternSignals: [] };
  }

  const lines = raw.split('\n');
  const messages: SlicedMessage[] = [];
  let lastLine = afterLine;

  // Has outside content entered the session since the user last typed? Followed
  // from the FIRST line, not from afterLine: a page read just before a
  // compaction is still what the first reply after it is about. Lines up to
  // afterLine are read for this and for nothing else.
  // Two kinds, because they are not the same risk: 'read' is something the
  // session read that the user was never shown (a page, another tool, another
  // session); 'paste' is only what the user pasted themselves. Either one marks
  // the assistant's prose; only 'read' marks a memory_save.
  let tainted: false | 'paste' | 'read' = false;

  // memory_save and memory_consolidate calls seen so far, by tool_use id, with
  // whether each was made after such a read. The answer arrives in a later entry.
  const writeCalls = new Map<string, { tool: WriteTool; external: boolean }>();
  const toolWrites: TranscriptSlice['toolWrites'] = [];

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const emit = lineNo > afterLine;

    const line = lines[i].trim();
    if (!line) continue;

    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // A transcript being written concurrently can end in a partial line.
      continue;
    }

    if (emit) lastLine = lineNo;

    if (entry.type === 'attachment' && entry.isSidechain !== true) {
      if (emit) {
        for (const signal of extractSignalLines(entry.attachment)) {
          messages.push({ role: 'system', text: signal.line, line: lineNo });
        }
      }
      continue;
    }

    if (entry.type !== 'user' && entry.type !== 'assistant') continue;
    if (entry.isSidechain === true) continue;

    if (entry.type === 'user') {
      const sender = senderOf(entry);
      // Checked before isMeta: a message from another session is meta — it is
      // not shown — and outside content all the same. What the assistant writes
      // next answers it.
      if (sender === 'other') {
        tainted = 'read';
        continue;
      }
      if (sender === 'harness') continue;
    }

    if (entry.isMeta === true || entry.isApiErrorMessage === true) continue;

    const message = entry.message as Record<string, unknown> | undefined;
    if (!message) continue;

    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const { text, toolNames, externalCall, hasToolResult, writeCalls: calls, results } = extractText(message.content);

    // A save is judged by the moment it was CALLED, and its answer is matched to
    // that call by id: an id that no such call in this transcript led to is
    // text, and is not believed.
    for (const { id, tool } of calls) writeCalls.set(id, { tool, external: tainted === 'read' });
    for (const { toolUseId, ids } of results) {
      const call = writeCalls.get(toolUseId);
      if (!call || !emit) continue;
      for (const id of ids[call.tool]) toolWrites.push({ id, external: call.external });
      if (call.tool === 'consolidate') {
        for (const id of ids.episodes) toolWrites.push({ id, external: call.external, episode: true });
      }
    }

    let cleaned = stripSystemReminders(text);
    if (isCommandPlumbing(cleaned)) cleaned = '';

    if (role === 'user') {
      // No text left: a tool result, or plumbing. Not the user typing, so it
      // changes nothing about what the session has read.
      if (!cleaned) continue;
      const { typed, pasted } = splitPasted(cleaned);
      // The user typing is where "since outside content entered" starts over —
      // unless the message itself brings a paste, or is text riding on a tool
      // result rather than something typed.
      tainted = pasted.length > 0 ? 'paste' : hasToolResult ? tainted : false;
      if (!emit) continue;
      if (typed) {
        messages.push({ role, text: clip(typed), line: lineNo, ...(hasToolResult ? { untyped: true as const } : {}) });
      }
      for (const block of pasted) {
        messages.push({ role, text: clip(block), line: lineNo, external: 'pasted' });
      }
      continue;
    }

    // A turn that only called tools still carries signal — which tools ran —
    // so keep it as a one-line trace rather than dropping the turn entirely.
    const toolTrace = toolNames.length ? `[used: ${[...new Set(toolNames)].join(', ')}]` : '';
    const body = [cleaned, toolTrace].filter(Boolean).join('\n');
    if (body && emit) {
      // Only prose restates what was read; a bare tool trace does not.
      messages.push({
        role,
        text: clip(body),
        line: lineNo,
        ...(typeof message.id === 'string' && message.id ? { turn: message.id } : {}),
        ...(tainted && cleaned ? { external: 'derived' as const } : {}),
      });
    }
    // After the message, not before it: its own text was written before the
    // call returned anything.
    if (externalCall) tainted = 'read';
  }

  // Render newest-last, then trim from the front if over budget: the end of a
  // session holds the conclusions, so the tail is what must survive.
  let kept = messages;
  let text = render(kept);
  while (text.length > MAX_SLICE_CHARS && conversational(kept) > MIN_MESSAGES) {
    kept = kept.slice(1);
    text = render(kept);
  }

  log.info('transcript sliced', {
    path,
    afterLine,
    lastLine,
    messages: kept.length,
    external: kept.filter((m) => m.external).length,
    chars: text.length,
    dropped: messages.length - kept.length,
  });

  const patternSignals = kept
    .filter((m) => m.role === 'system')
    .map((m) => SIGNAL_LINE.exec(m.text)?.[1])
    .filter((n): n is string => !!n);

  return {
    messages: kept,
    lastLine,
    text,
    trustedText: renderTrusted(kept),
    externalText: renderExternal(kept),
    toolWrites,
    patternSignals,
  };
}

/**
 * Turns of conversation, not signal notes and not transcript entries. A user
 * message split into what was typed and what was pasted is one turn (one line);
 * an assistant message written as several entries is one turn (one message id).
 * Counting entries made a single question and answer look like four turns more
 * than a quarter of the time.
 */
function conversational(messages: SlicedMessage[]): number {
  return new Set(messages.filter((m) => m.role !== 'system').map((m) => m.turn ?? `line:${m.line}`)).size;
}

const LABEL = { user: 'USER', assistant: 'ASSISTANT', system: 'SYSTEM NOTE' } as const;

const labelOf = (m: SlicedMessage): string => (m.external === 'pasted' ? 'PASTED' : LABEL[m.role]);

/** Render a slice as conversation text: everything kept, pasted text labelled as such. */
export function render(messages: SlicedMessage[]): string {
  return messages.map((m) => `${labelOf(m)}: ${m.text}`).join('\n\n');
}

const OMITTED = "OMITTED: text from outside the conversation (pasted, or written after reading a web page or another tool's output)";

/**
 * The conversation without its external messages. Each run of them becomes one
 * OMITTED line, so a reader can tell something was there. With nothing external
 * this is exactly `render`.
 */
export function renderTrusted(messages: SlicedMessage[]): string {
  const out: string[] = [];
  let omitting = false;
  for (const m of messages) {
    if (m.external) {
      if (!omitting) out.push(OMITTED);
      omitting = true;
      continue;
    }
    omitting = false;
    out.push(`${LABEL[m.role]}: ${m.text}`);
  }
  return out.join('\n\n');
}

/**
 * Only the external messages, each run led by what the user last typed before
 * it — the question the material answers. Empty when there are none.
 */
export function renderExternal(messages: SlicedMessage[]): string {
  const out: string[] = [];
  let lastTyped: SlicedMessage | undefined;
  let shown: SlicedMessage | undefined;
  for (const m of messages) {
    if (m.role === 'user' && !m.external) {
      lastTyped = m;
      continue;
    }
    if (!m.external) continue;
    if (lastTyped && lastTyped !== shown) {
      out.push(`USER: ${lastTyped.text}`);
      shown = lastTyped;
    }
    out.push(`${labelOf(m)}: ${m.text}`);
  }
  return out.join('\n\n');
}

/** A session with almost no conversation has nothing worth extracting. */
export function isTrivial(slice: TranscriptSlice): boolean {
  // Signal notes are not conversation: a session of three short turns does not
  // become worth extracting because a tripwire fired in it.
  return conversational(slice.messages) < MIN_MESSAGES;
}
