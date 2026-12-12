// ─── The team space, for the operator ───────────────────────────────
//
//   npm run team                      what is in the team space
//   npm run team -- shown <id>        who has been shown one record, and when
//   npm run team -- withdraw <id>     remove one record (the operator is an admin)
//
// Publishing is done by the people who use the store, through memory_share.
// This is the other side: seeing what has been published, finding out who has
// already been told a record that should not have been, and taking it down.

import { isMain } from '../is-main.js';
import { db } from '../memory/db.js';
import { shownTo, unshareMemory, TeamError } from '../memory/team.js';
import { configuredOwner, runAsOwner, TEAM_OWNER } from '../owner.js';
import { oneLine } from '../types/memory.js';

const USAGE = 'usage: npm run team | npm run team -- shown <id> | npm run team -- withdraw <id>';

/** Every record in the team space, oldest first. */
export async function teamRecords(): Promise<Array<{ id: string; publishedBy: string; publishedAt: string; origin: string; content: string }>> {
  const points = await runAsOwner(TEAM_OWNER, () => db.scrollAll({ with_payload: true, with_vector: false, limit: 250 }));
  return points
    .map((point) => {
      const p = (point.payload ?? {}) as Record<string, unknown>;
      return {
        id: String(point.id),
        publishedBy: String(p.publishedBy ?? ''),
        publishedAt: String(p.publishedAt ?? p.createdAt ?? ''),
        origin: String(p.origin ?? ''),
        content: String(p.content ?? ''),
      };
    })
    .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
}

// Only when run as a script — importing this module must change nothing.
if (isMain(import.meta.url)) {
  const [command, id] = process.argv.slice(2);
  try {
    if (command === undefined || command === 'list') {
      const records = await teamRecords();
      if (!records.length) console.log('The team space is empty. Nothing has been published.');
      for (const r of records) {
        // One line and no control characters: somebody else's text, on the operator's terminal.
        const flat = oneLine(r.content);
        const text = flat.length > 90 ? `${flat.slice(0, 90)}…` : flat;
        console.log(`${r.id}  ${r.publishedAt.slice(0, 10)}  ${r.publishedBy}${r.origin === 'external' ? '  (external)' : ''}\n    ${text}`);
      }
    } else if (command === 'shown' && id) {
      const showings = shownTo(id);
      if (!showings.length) console.log(`No record of ${id} having been shown to anyone.`);
      for (const s of showings) console.log(`${s.at.slice(0, 16).replace('T', ' ')}  ${s.owner}  (${s.where})`);
    } else if (command === 'withdraw' && id) {
      const result = await runAsOwner(configuredOwner(), () => unshareMemory(id, { admin: true }), { admin: true });
      console.log(`Withdrawn from the team space: ${result.id} (published by ${result.publishedBy}).`);
      const told = new Set(shownTo(result.id).map((s) => s.owner));
      if (told.size) console.log(`Already shown to: ${[...told].join(', ')}. \`npm run team -- shown ${result.id}\` has the dates.`);
    } else {
      console.error(USAGE);
      process.exit(2);
    }
  } catch (err) {
    console.error(err instanceof TeamError ? err.message : `team: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  process.exit(0);
}
