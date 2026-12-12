// Injection marks what it shows as shown, once: one store call for everything,
// each id in it one time, and no access counted (showing is not using).
//
// Runs as an owner of its own, so that what is shown is what was seeded here.

import { db } from '../../memory/db.js';
import { embed } from '../../memory/embeddings.js';
import { buildContextBundle } from '../../memory/inject.js';
import { storeEpisode, storeMemory } from '../../memory/store.js';
import { runAsOwner } from '../../owner.js';
import type { TestKit } from '../pipeline.test.js';

const OWNER = 'injection-touch';

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[injection-touch] Everything an injection shows is marked shown in one call, each record once');
  const { assert } = kit;

  await runAsOwner(OWNER, async () => {
    const seeded: Array<{ id: string; text: string }> = [];
    const facts = [
      { text: 'The ibis relay keeps its outbound queue in a file named ibis.spool.', tier: 'long' as const, importance: 0.95 },
      { text: 'The ibis relay retries a failed delivery after ninety seconds.', tier: 'long' as const, importance: 0.9 },
      { text: 'The ibis relay reads its routing table once at start.', tier: 'mid' as const, importance: 0.6 },
      { text: 'Deliveries from the ibis relay are signed with a key that rotates monthly.', tier: 'mid' as const, importance: 0.55 },
    ];
    for (const fact of facts) {
      const memory = await storeMemory({
        content: fact.text, tier: fact.tier, importance: fact.importance, tags: ['project:ibistouch'],
        sessionId: 's-injection-touch', embedding: await embed(fact.text, 'document'),
      });
      seeded.push({ id: memory.id, text: fact.text });
    }
    const summary = 'Worked through why the ibis relay dropped deliveries at night.';
    const episode = await storeEpisode({
      sessionId: 's-injection-touch', summary, keyDecisions: [], newFacts: [], memoryIds: [], sentiment: 'neutral',
      project: 'ibistouch',
    });
    seeded.push({ id: episode.id, text: summary });

    const calls: Array<{ points: Array<string | number>; payload: Record<string, unknown> }> = [];
    const original = db.setPayload;
    let full = '';
    db.setPayload = async (args) => {
      calls.push(args);
      return original(args);
    };
    try {
      ({ full } = await buildContextBundle('how does the ibis relay deliver', 20, 'ibistouch', { consolidate: false }));
    } finally {
      db.setPayload = original;
    }

    try {
      const missing = seeded.filter((record) => !full.includes(record.text));
      assert(missing.length === 0,
        `the context shows every record seeded for it, pinned, episode and retrieved (${missing.length} missing)`);
      assert(calls.length === 1 && typeof calls[0].payload.lastAccessed === 'string',
        `the "last shown" update is one store call (got ${calls.length})`);
      const points = (calls[0]?.points ?? []).map(String);
      const counts = seeded.map((record) => points.filter((id) => id === record.id).length);
      assert(counts.every((count) => count === 1) && new Set(points).size === points.length,
        `every shown memory id is in it exactly once, and no id twice (seeded: ${counts.join(',')}; ${points.length} ids)`);
      assert(calls.every((call) => !('accessCount' in call.payload)),
        `and accessCount is not in its payload (${Object.keys(calls[0]?.payload ?? {}).join(', ')})`);
    } finally {
      await db.delete({ points: seeded.map((record) => record.id), wait: true });
    }
  });
}
