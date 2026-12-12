// ─── Users ──────────────────────────────────────────────────────────
// Who may use this gateway, besides the operator.
//
//   npm run user -- add <id> [--admin]    issue a token for a new user (shown once)
//                   [--inherit]           ...even if memories owned by that id are already stored
//   npm run user -- rotate <id>           replace a user's token
//   npm run user -- revoke <id>           remove a user; their memories stay
//   npm run user -- list                  the users on record
//
// With no users, the gateway is what it always was: one token, one owner.

import { isMain } from '../is-main.js';
import { addUser, assertNewUser, loadUsers, revokeUser, rotateUser, usersFile } from '../identity.js';
import { db } from '../memory/db.js';
import { runAsOwner, TEAM_OWNER } from '../owner.js';

const USAGE = 'usage: npm run user -- add <id> [--admin] [--inherit] | rotate <id> | revoke <id> | list';

/**
 * Does anything in the store already belong to this id? null when the store
 * could not be asked.
 *
 * An owner id is all that ties a memory to a person. A user who is removed
 * keeps their memories, so the next person added under the same id would be
 * handed all of them.
 */
async function ownsMemories(id: string): Promise<boolean | null> {
  try {
    if ((await db.listOwners()).includes(id)) return true;
    // What they published outlives their own memories: a team record stays
    // until it is withdrawn, and only its publisher — by id — or an admin may
    // withdraw it.
    const published = await runAsOwner(TEAM_OWNER, () =>
      db.count({ filter: { must: [{ key: 'publishedBy', match: { value: id } }] }, exact: true }));
    return published.count > 0;
  } catch (err) {
    // No collection yet: nothing is stored, so nothing is owned.
    if ((err as { status?: unknown } | null)?.status === 404) return false;
    return null;
  }
}

function showToken(id: string, token: string): void {
  console.log(`Token for "${id}" — shown once, and stored nowhere:\n\n  ${token}\n`);
  console.log('It goes in the Authorization header of that person\'s Jarilo registration ("Bearer <token>").');
}

// Only when run as a script — importing this module must change nothing.
if (isMain(import.meta.url)) {
  const [command, id, ...rest] = process.argv.slice(2);
  try {
    if (id?.startsWith('-')) {
      // `add --inherit bob` would otherwise add a user called "--inherit".
      console.error(`The id comes first, then the options.\n${USAGE}`);
      process.exit(2);
    }
    if (command === 'list') {
      const users = loadUsers();
      if (!users.length) console.log(`No users. The gateway accepts the operator's token only (${usersFile()} does not list anyone).`);
      for (const user of users) console.log(`  ${user.id}${user.admin ? '  (admin)' : ''}  added ${user.createdAt.slice(0, 10)}`);
    } else if (command === 'add' && id) {
      // Its own reasons first: the store is asked only about an id that could be added.
      assertNewUser(id);
      if (!rest.includes('--inherit')) {
        const owns = await ownsMemories(id);
        if (owns === null) {
          console.error(`Could not ask the store whether "${id}" already owns memories — is it running? (docker compose up -d)\n`
            + 'Run this again once it answers, or add --inherit to skip the question: whatever that id already owns becomes this user\'s.');
          process.exit(1);
        }
        if (owns) {
          console.error(`Memories owned by "${id}", or records published under that id, are already in the store — left by a user of that name who was removed, or by an installation that ran as that owner.\n`
            + 'A new user by that id would be handed all of them. Choose another id, or add --inherit if they are this person\'s to have.');
          process.exit(1);
        }
      }
      const { user, token } = addUser(id, { admin: rest.includes('--admin') });
      console.log(`User "${user.id}" added${user.admin ? ' as an admin' : ''}.`);
      showToken(user.id, token);
    } else if (command === 'rotate' && id) {
      const token = rotateUser(id);
      console.log(`The previous token for "${id}" no longer works.`);
      showToken(id, token);
    } else if (command === 'revoke' && id) {
      console.log(revokeUser(id)
        ? `User "${id}" removed: their token no longer works. Their memories were not touched.`
        : `No user "${id}".`);
    } else {
      console.error(USAGE);
      process.exit(2);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  process.exit(0);
}
