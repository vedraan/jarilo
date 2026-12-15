// A `docker` for the container installer's tests: a directory stands in for the
// container's filesystem, and a model for its users.
//
//   FAKE_CONTAINER  the directory that is the container's root
//   FAKE_USERS      JSON: { "<user>": "<home>" | { home, passwd, config, notOwned } }
//                   `home` is HOME in that user's environment, `passwd` the home in
//                   passwd (default: `home`), `config` CLAUDE_CONFIG_DIR in the
//                   environment (default: none), `notOwned` the directories that
//                   exist but are not the user's.
//   FAKE_LOG        one JSON line per call: { program, user, home, violation? }
//
// What the installer must never do is refused with exit 99 and a `violation` in the
// log: any call without `-u`, any `-u root`, any `docker cp`. The scripts the
// installer sends to `sh -c` to WRITE files are run for real, against the paths
// inside the container directory, so a symlink left at a target behaves as it would
// in a container; the questions about users are answered from the model.
//
// Written without template literals, so that it can sit in String.raw.

export const FAKE_DOCKER = String.raw`#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const { appendFileSync, existsSync, lstatSync, statSync, mkdirSync, readFileSync } = require('node:fs');
const inside = (path) => process.env.FAKE_CONTAINER + path;
const users = JSON.parse(process.env.FAKE_USERS);
const [command, ...args] = process.argv.slice(2);
const log = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + '\n');
if (command !== 'exec') {
  log({ program: command, violation: 'docker ' + command });
  process.stderr.write('stand-in docker: ' + command + ' is not allowed\n');
  process.exit(99);
}
const env = {};
let user = '';
while (args[0].startsWith('-')) {
  const flag = args.shift();
  if (flag === '-u') user = args.shift();
  if (flag === '-e') { const pair = args.shift(); env[pair.slice(0, pair.indexOf('='))] = pair.slice(pair.indexOf('=') + 1); }
}
args.shift(); // the container
const [program, ...rest] = args;
log({ program, user, home: env.HOME, violation: user && user !== 'root' ? undefined : 'no -u, or root' });
if (!user || user === 'root') {
  process.stderr.write('stand-in docker: every exec must name a user other than root\n');
  process.exit(99);
}
if (!(user in users)) {
  process.stderr.write('unable to find user ' + user + ': no matching entries in passwd file\n');
  process.exit(126);
}
const model = typeof users[user] === 'string' ? { home: users[user] } : users[user];
const passwd = model.passwd === undefined ? model.home : model.passwd;
if (program === 'sh') {
  const script = rest[1];
  const scriptArgs = rest.slice(3);
  if (script.includes('CLAUDE_CONFIG_DIR')) process.stdout.write((model.home || '') + '\n' + (model.config || '') + '\n');
  else if (script.includes('getent')) process.stdout.write(user + ':x:1000:1000::' + passwd + ':/bin/sh\n');
  else if (script.includes('! -d')) {
    const isDirectory = (() => { try { return statSync(inside(scriptArgs[0])).isDirectory(); } catch { return false; } })();
    process.exit(isDirectory ? 1 : 0);
  } else if (script.includes('-O')) {
    const path = scriptArgs[0];
    const isDirectory = (() => { try { return lstatSync(inside(path)).isDirectory(); } catch { return false; } })();
    process.exit(isDirectory && !(model.notOwned || []).includes(path) ? 0 : 1);
  } else if (script.includes('cat >')) {
    const run = spawnSync('sh', ['-c', script, 'sh', inside(scriptArgs[0])], { input: readFileSync(0), stdio: ['pipe', 'inherit', 'inherit'] });
    process.exit(run.status === null ? 1 : run.status);
  } else process.exit(64);
} else if (program === 'mkdir') mkdirSync(inside(rest.at(-1)), { recursive: true });
else if (program === 'node') {
  env.JARILO_CLAUDE_DIR = inside(env.JARILO_CLAUDE_DIR);
  const run = spawnSync(process.execPath, rest, { input: readFileSync(0), env: { ...process.env, ...env }, stdio: ['pipe', 'inherit', 'inherit'] });
  process.exit(run.status ?? 1);
} else process.exit(64);
`;
