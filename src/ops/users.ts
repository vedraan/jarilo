// ─── Users ──────────────────────────────────────────────────────────
// Who may use this gateway, besides the operator.
//
//   npm run user -- add <id> [--admin]    issue a token for a new user (shown once)
//   npm run user -- rotate <id>           replace a user's token
//   npm run user -- revoke <id>           remove a user; their memories stay
//   npm run user -- list                  the users on record
//
// With no users, the gateway is what it always was: one token, one owner.

import { isMain } from '../is-main.js';
import { addUser, loadUsers, revokeUser, rotateUser, usersFile } from '../identity.js';

const USAGE = 'usage: npm run user -- add <id> [--admin] | rotate <id> | revoke <id> | list';

function showToken(id: string, token: string): void {
  console.log(`Token for "${id}" — shown once, and stored nowhere:\n\n  ${token}\n`);
  console.log('It goes in the Authorization header of that person\'s Jarilo registration ("Bearer <token>").');
}

// Only when run as a script — importing this module must change nothing.
if (isMain(import.meta.url)) {
  const [command, id, ...rest] = process.argv.slice(2);
  try {
    if (command === 'list') {
      const users = loadUsers();
      if (!users.length) console.log(`No users. The gateway accepts the operator's token only (${usersFile()} does not list anyone).`);
      for (const user of users) console.log(`  ${user.id}${user.admin ? '  (admin)' : ''}  added ${user.createdAt.slice(0, 10)}`);
    } else if (command === 'add' && id) {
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
