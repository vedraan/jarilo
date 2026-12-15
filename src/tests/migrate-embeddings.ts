// ─── Embedding Migration (one-time) ─────────────────────────────────
// Re-embeds every point in the collection with the nomic-embed-text
// "search_document: " task prefix (see src/memory/embeddings.ts for why).
//
// Vectors written before v0.3 were produced from raw text. Mixing prefixed
// and unprefixed vectors in one HNSW graph is worse than either alone:
// cosine similarity is only meaningful between vectors from the same
// distribution, so a query lands closer to whichever half happens to match
// its own prefixing. This script converts the whole collection at once.
//
// Payloads are untouched — same point IDs, same content, new vector. Nothing
// is deleted, so a failure part-way through leaves a collection that is
// merely mixed (the state it was already in) rather than damaged. Re-running
// finishes the job.
//
// Usage:
//   npm run migrate:embeddings            # refuses if already at version 2
//   npm run migrate:embeddings -- --force # re-run anyway
//
// Take a Qdrant snapshot first:
//   curl -X POST http://localhost:6333/collections/jarilo_memories/snapshots

import { QdrantClient } from '@qdrant/js-client-rest';
import { qdrantClientOptions } from '../store-credentials.js';
import { embed, EMBED_VERSION } from '../memory/embeddings.js';
import { searchMemories } from '../memory/store.js';
import { getEmbedVersion, setEmbedVersion, closeRedis } from '../cache/redis.js';
import { createLogger } from '../logger.js';

const log = createLogger('migrate');
const QDRANT_URL = process.env.QDRANT_URL ?? 'http://localhost:6333';
const COLLECTION = process.env.QDRANT_COLLECTION ?? 'jarilo_memories';

/** Points per scroll page. Matches the batch size used by pruneWithThreshold. */
const PAGE_SIZE = 100;

/**
 * Fixed probe queries for the before/after sanity metric. These are not
 * assertions — embedding changes legitimately move scores — but a collapse
 * in top-1 score or a completely different top-3 is a signal to restore the
 * snapshot and investigate.
 */
const PROBES = [
  'inject bug fix',
  'user communication style preferences',
  'Qdrant scaling stress test results',
];

interface ProbeResult {
  query: string;
  top1: number;
  top3Ids: string[];
}

async function runProbes(label: string): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  for (const query of PROBES) {
    const hits = await searchMemories(query, 3, 0.0);
    const probe: ProbeResult = {
      query,
      top1: hits.length ? hits[0].score : 0,
      top3Ids: hits.map((h) => h.memory.id),
    };
    results.push(probe);
    console.log(`  [${label}] "${query}" → top1=${probe.top1.toFixed(4)} ids=${probe.top3Ids.map((id) => id.slice(0, 8)).join(',')}`);
  }
  return results;
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force');
  const qdrant = new QdrantClient(qdrantClientOptions(QDRANT_URL));

  // ── Idempotency guard ──
  // The marker lives in Redis, which can be flushed. An unset marker is
  // "unknown", and re-embedding an already-migrated collection is harmless
  // (same input, same prefix, same vector), so unknown means proceed.
  const current = await getEmbedVersion();
  if (current === EMBED_VERSION && !force) {
    console.log(`Already at embed version ${EMBED_VERSION}. Nothing to do (use --force to re-run).`);
    await closeRedis();
    return;
  }
  if (current !== null && current !== EMBED_VERSION) {
    console.log(`Recorded embed version is ${current}, migrating to ${EMBED_VERSION}.`);
  }

  const total = (await qdrant.count(COLLECTION, { exact: true })).count;
  console.log(`\nCollection "${COLLECTION}": ${total} points to re-embed.\n`);
  console.log('Before:');
  const before = await runProbes('before');

  // ── Re-embed every point, page by page ──
  // Vectors are not fetched: we only need payload.content to re-embed, and
  // skipping with_vector keeps each page ~768 floats × 100 lighter.
  let migrated = 0;
  let skipped = 0;
  let offset: string | number | undefined = undefined;
  const started = Date.now();

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const page = await qdrant.scroll(COLLECTION, {
      with_payload: true,
      with_vector: false,
      limit: PAGE_SIZE,
      offset,
    });

    if (!page.points.length) break;

    for (const point of page.points) {
      const content = (point.payload as Record<string, unknown> | null)?.content;
      if (typeof content !== 'string' || !content.length) {
        // An episode stores its text under both `content` and `summary`, so
        // every point we care about has `content`. Anything without it is
        // debris we must not silently blank the vector of.
        log.warn('skipping point with no content', { id: point.id });
        skipped++;
        continue;
      }

      const vector = await embed(content, 'document');

      // updateVectors (PUT /points/vectors), NOT upsert. upsert REPLACES the
      // whole point: sending {id, vector} with no payload blanks the payload,
      // which drops every point out of the confidence/importance search
      // filters — the collection looks intact by point count and returns
      // nothing. updateVectors patches the vector and leaves the payload alone.
      await qdrant.updateVectors(COLLECTION, {
        points: [{ id: point.id, vector }],
      });

      migrated++;
      if (migrated % 25 === 0) {
        console.log(`  … ${migrated}/${total}`);
      }
    }

    offset = page.next_page_offset as string | number | undefined;
    if (!offset) break;
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\nRe-embedded ${migrated} points in ${elapsed}s (${skipped} skipped).\n`);

  // ── Integrity gate ──
  // A vector rewrite must not touch payloads or point count. If either moved,
  // or if every probe suddenly returns nothing, stop before recording the
  // version — a migration marked "done" over a broken collection is far worse
  // than one that visibly failed. (The first cut of this script used upsert()
  // and silently blanked all 123 payloads; hence the gate.)
  const totalAfter = (await qdrant.count(COLLECTION, { exact: true })).count;
  if (totalAfter !== total) {
    throw new Error(`point count changed: ${total} → ${totalAfter}`);
  }

  const sample = await qdrant.scroll(COLLECTION, {
    with_payload: true,
    with_vector: false,
    limit: 5,
  });
  const blankPayloads = sample.points.filter(
    (p) => !p.payload || typeof (p.payload as Record<string, unknown>).content !== 'string',
  );
  if (blankPayloads.length) {
    throw new Error(
      `${blankPayloads.length}/${sample.points.length} sampled points lost their payload ` +
      `(e.g. ${blankPayloads[0].id}) — restore the snapshot`,
    );
  }

  console.log('After:');
  const after = await runProbes('after');

  if (after.every((p) => p.top1 === 0)) {
    throw new Error('every probe query returned zero hits after migration — restore the snapshot');
  }

  console.log('\nProbe comparison:');
  for (let i = 0; i < before.length; i++) {
    const b = before[i];
    const a = after[i];
    const delta = a.top1 - b.top1;
    const sameTop1 = b.top3Ids[0] === a.top3Ids[0];
    console.log(
      `  "${b.query}": top1 ${b.top1.toFixed(4)} → ${a.top1.toFixed(4)} ` +
      `(${delta >= 0 ? '+' : ''}${delta.toFixed(4)}), top-1 hit ${sameTop1 ? 'unchanged' : 'CHANGED'}`,
    );
  }

  await setEmbedVersion(EMBED_VERSION);
  console.log(`\nembed_version set to ${EMBED_VERSION}. Restart the MCP server to pick up the new code.`);

  log.info('migration complete', { migrated, skipped, elapsedSeconds: elapsed });
  await closeRedis();
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    log.error('migration failed', err instanceof Error ? err.message : err);
    console.error('\nMigration failed:', err instanceof Error ? err.message : err);
    console.error('The collection is left partially migrated (mixed vectors) — re-run to finish,');
    console.error('or restore the snapshot taken before the run.');
    process.exit(1);
  });
