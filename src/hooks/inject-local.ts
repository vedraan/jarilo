// ─── The built code, as the inject hook uses it ─────────────────────
// Local mode of inject-context.mjs imports this file and nothing else from dist.
// The hook is plain JavaScript that tsc never reads, so each operation it needs
// is one typed function here: a changed signature underneath is a compile error
// in this file instead of every session silently losing its memory.
//
// Nothing here may import server-core or anything else that loads the MCP SDK,
// directly or through another module: this is on the path of a session's first
// prompt. The store and context modules are imported inside the functions, so
// that each operation loads only what it needs — tier 2 runs on later prompts
// and needs the embedder alone, without the store clients.
//
// A function added here has to be added to the hook's list of expected exports.

import type { BundleOptions, ContextBundle } from '../memory/inject.js';
import type { EmbedMode } from '../memory/embeddings.js';
import { projectNameFromPath } from '../project.js';

/** The project of a session that runs in `cwd`. */
export function projectForDirectory(cwd: string): string {
  return projectNameFromPath(cwd);
}

/**
 * Load what an injection runs on, ahead of running it: the hook times module
 * loading apart from the store and the gather.
 */
export async function loadContextModules(): Promise<void> {
  const { ensureCollection } = await import('../memory/store.js');
  const { buildContextBundle } = await import('../memory/inject.js');
  // A module older than this file lacks an export without failing to load. The
  // hook reports a throw from here as a build error, not as a store error.
  for (const [name, fn] of Object.entries({ ensureCollection, buildContextBundle })) {
    if (typeof fn !== 'function') throw new Error(`the build does not export ${name}`);
  }
}

/** Make the store ready to be read. */
export async function prepareStore(): Promise<void> {
  const { ensureCollection } = await import('../memory/store.js');
  await ensureCollection();
}

/** Both renderings of a session's memory, and the patterns snapshot. */
export async function contextBundle(
  query: string,
  topK: number,
  project: string,
  options: BundleOptions,
): Promise<ContextBundle> {
  const { buildContextBundle } = await import('../memory/inject.js');
  return buildContextBundle(query, topK, project, options);
}

/** One embedding, for tier 2. */
export async function embedText(text: string, mode: EmbedMode): Promise<number[]> {
  const { embed } = await import('../memory/embeddings.js');
  return embed(text, mode);
}
