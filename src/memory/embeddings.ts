// ─── Embedding Client ───────────────────────────────────────────────
// Talks to Ollama's /api/embed endpoint to convert text → 768-dim vectors.
// Fully local — no external API calls. Ollama runs in Docker on port 11435.
//
// The embedding model (nomic-embed-text) must be pulled before first use:
//   docker compose exec ollama ollama pull nomic-embed-text
//
// Concurrency: Ollama's GPU inference serializes requests internally —
// parallel HTTP calls just queue and add overhead. We enforce a mutex so
// only one embed call hits Ollama at a time. This prevents the 1-2.5s
// latency spikes seen when parallel batches pile up behind each other.
//
// Task prefixes: nomic-embed-text is trained with asymmetric instruction
// prefixes (see the model card). Documents must be embedded as
// "search_document: <text>" and queries as "search_query: <text>".
// Ollama does NOT add them for us. Sending raw text puts the model out of
// distribution and produces ranking inversions — a stored fact and the
// question that should retrieve it end up in slightly different subspaces.
// Hence embed() has no default mode: every call site must state whether it
// is indexing content or asking a question.

import { createLogger } from '../logger.js';

const log = createLogger('embeddings');

/** Ollama HTTP endpoint. Docker maps host 11435 → container 11434. */
const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://localhost:11435';

/** Model name for embedding. Must match what's pulled in Ollama. */
const MODEL = process.env.EMBED_MODEL ?? 'nomic-embed-text';

/**
 * Which side of the asymmetric retrieval pair the text belongs to.
 *   document — content being indexed (memory content, episode summaries)
 *   query    — a question being asked against the index
 *
 * Doc↔doc comparisons (dedup, auto-linking) use 'document' on both sides:
 * the prefixes must match for the cosine score to mean anything.
 */
export type EmbedMode = 'document' | 'query';

/** Instruction prefix per mode, exactly as the nomic-embed-text card specifies. */
const TASK_PREFIX: Record<EmbedMode, string> = {
  document: 'search_document: ',
  query: 'search_query: ',
};

/** Embedding version written to Redis by the migration script. Bump when prefixes change. */
export const EMBED_VERSION = 2;

// ─── Concurrency limiter (mutex) ────────────────────────────────────
// Ensures only one embed request is in flight at a time.
// Parallel callers queue up and run sequentially.

let embedQueue: Promise<void> = Promise.resolve();

function withMutex<T>(fn: () => Promise<T>): Promise<T> {
  let resolve: (value: T) => void;
  let reject: (err: unknown) => void;
  const result = new Promise<T>((res, rej) => { resolve = res; reject = rej; });

  embedQueue = embedQueue
    .then(() => fn().then(resolve!).catch(reject!))
    .catch(() => {}); // prevent unhandled rejection on queue chain

  return result;
}

/**
 * Embed a single text string into a 768-dimensional vector.
 *
 * Serialized via mutex — only one Ollama request in flight at a time.
 * Typical latency: ~20-60ms warm, >1s on cold start (model loading).
 *
 * @param text - Raw text, WITHOUT a task prefix. This function adds it.
 * @param mode - 'document' when indexing content, 'query' when searching.
 *   Deliberately has no default: picking the wrong side silently degrades
 *   retrieval, so the choice belongs at the call site.
 * @throws Error if Ollama is unreachable, the model isn't pulled, or the
 *   caller already prefixed the text (a double prefix is a caller bug).
 */
export async function embed(text: string, mode: EmbedMode): Promise<number[]> {
  for (const prefix of Object.values(TASK_PREFIX)) {
    if (text.startsWith(prefix)) {
      throw new Error(
        `embed() received text that already starts with "${prefix.trim()}" — ` +
        'pass raw text and let embed() apply the task prefix',
      );
    }
  }

  const input = TASK_PREFIX[mode] + text;

  return withMutex(async () => {
    log.debug('embed request', { model: MODEL, mode, textLength: text.length });
    const start = Date.now();

    const res = await fetch(`${OLLAMA_URL}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, input }),
    });

    if (!res.ok) {
      const body = await res.text();
      log.error('embed failed', { status: res.status, body });
      throw new Error(`Ollama embed failed (${res.status}): ${body}`);
    }

    const data = (await res.json()) as { embeddings: number[][] };
    const ms = Date.now() - start;

    // Log at warn level if latency exceeds 500ms — indicates cold start or GPU contention
    if (ms > 500) {
      log.warn('embed slow', { ms, mode, dim: data.embeddings[0].length, hint: 'possible cold start or GPU memory pressure' });
    } else {
      log.info('embed done', { ms, mode, dim: data.embeddings[0].length });
    }

    return data.embeddings[0];
  });
}
