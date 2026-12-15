// ─── Doctor ─────────────────────────────────────────────────────────
// One command that answers "is this installation healthy, and if not, what do
// I run?". Every failure so far was diagnosed by hand, by someone who already
// knew which log to read.
//
//   npm run doctor             a checklist; exits 1 if anything FAILs
//   npm run doctor -- --json   the same findings as JSON
//   npm run doctor -- --gateway   for a gateway container (the default where
//                                 JARILO_CONTAINER=1): leaves out what belongs
//                                 to a workstation, adds `model login`
//
// It only reads. Nothing here creates, repairs or deletes anything: every
// finding that is not "ok" names the command that fixes it.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeRedis, getEmbedVersion, getRedis } from '../cache/redis.js';
import {
  isStoreAuthError, probeRedis, qdrantFetch, redisAuthOptions, redisConnectionOf, STORE_CURES, storeCredentials,
} from '../store-credentials.js';
import { isMain } from '../is-main.js';
import { clientsFile, readClients, type ClientSeen } from '../mcp/gateway-ingest.js';
import { EMBED_VERSION } from '../memory/embeddings.js';
import { multiUser } from '../identity.js';
import { currentOwner } from '../owner.js';
import { PAYLOAD_INDEXES } from '../types/memory.js';
import { privateProjects } from '../scope.js';

export type Level = 'ok' | 'warn' | 'fail';

export interface Finding {
  check: string;
  level: Level;
  detail: string;
  /** What to run or do. Present on every finding that is not "ok". */
  remedy?: string;
}

const QDRANT_URL = process.env.QDRANT_URL ?? 'http://localhost:6333';
const COLLECTION = process.env.QDRANT_COLLECTION ?? 'jarilo_memories';
const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://localhost:11435';
const EMBED_MODEL = process.env.EMBED_MODEL ?? 'nomic-embed-text';

/** The payload fields searches filter on: the same list the store creates them from. */
export const EXPECTED_INDEXES = PAYLOAD_INDEXES.map((index) => index.field);

const ok = (check: string, detail: string): Finding => ({ check, level: 'ok', detail });
const warn = (check: string, detail: string, remedy: string): Finding => ({ check, level: 'warn', detail, remedy });
const fail = (check: string, detail: string, remedy: string): Finding => ({ check, level: 'fail', detail, remedy });
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The checkout this file belongs to: two levels up from src/ops or dist/ops. */
export function repoRoot(): string {
  return fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
}

/** Who the directive names: the same resolution the hooks and installers use. */
export function configuredOperator(jariloHome: string): string {
  let name = (process.env.JARILO_OPERATOR_NAME ?? '').trim();
  if (!name) {
    try {
      const config = JSON.parse(readFileSync(join(jariloHome, 'config.json'), 'utf8')) as { operatorName?: unknown };
      if (typeof config.operatorName === 'string') name = config.operatorName.trim();
    } catch {
      // No config file is the normal case.
    }
  }
  return /^[A-Za-z0-9._-]{1,40}$/.test(name) ? name : 'the user';
}

// ── checks that only read files ──────────────────────────────────────

function newestSource(dir: string): number {
  let newest = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) newest = Math.max(newest, newestSource(path));
    else if (name.endsWith('.ts')) newest = Math.max(newest, stat.mtimeMs);
  }
  return newest;
}

/** Is `dist` there, and at least as new as the source it was built from? */
export function checkBuild(root: string): Finding {
  const check = 'build';
  const remedy = `cd ${root} && npm run build`;
  const built = join(root, 'dist', 'mcp', 'server.js');
  if (!existsSync(built)) return fail(check, 'dist is missing: the hooks have no code to run', remedy);
  if (newestSource(join(root, 'src')) > statSync(built).mtimeMs) {
    return fail(check, 'the source is newer than dist: the hooks are running old code', remedy);
  }
  return ok(check, 'dist is up to date with the source');
}

function hookCommands(settings: unknown, event: string): string[] {
  const groups = (settings as { hooks?: Record<string, unknown> } | null)?.hooks?.[event];
  if (!Array.isArray(groups)) return [];
  return groups
    .flatMap((group) => {
      const hooks = (group as { hooks?: unknown } | null)?.hooks;
      return Array.isArray(hooks) ? hooks : [];
    })
    .map((hook) => (hook as { command?: unknown } | null)?.command)
    .filter((command): command is string => typeof command === 'string');
}

/**
 * Are the four hooks registered, and for THIS checkout? SessionStart alone is a
 * warning: the capture hooks release the injection marker without it.
 */
export function checkHooks(root: string, claudeDir: string, home: string): Finding {
  const check = 'hooks';
  const remedy = `cd ${root} && npm run install:host`;
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8'));
  } catch (err) {
    return fail(check, `cannot read ${join(claudeDir, 'settings.json')} (${reason(err)})`, remedy);
  }
  const wanted: Array<[string, string]> = [
    ['SessionEnd', 'src/hooks/capture-session.sh'],
    ['PreCompact', 'src/hooks/capture-session.sh'],
    ['UserPromptSubmit', 'src/hooks/inject-context.mjs'],
  ];
  const problem = (event: string, file: string, argument = ''): string | null => {
    // The installer writes a checkout under the home directory as $HOME/…
    const commands = hookCommands(settings, event)
      .map((command) => command.split('$HOME').join(home))
      .filter((command) => command.includes(argument));
    if (commands.some((command) => command.includes(`${root}/${file}`))) return null;
    return commands.some((command) => command.includes(file))
      ? `${event} points at another checkout`
      : `${event} is not registered`;
  };
  const problems = wanted.map(([event, file]) => problem(event, file)).filter((found) => found !== null);
  const release = problem('SessionStart', 'src/hooks/inject-context.mjs', '--release');
  if (problems.length) return fail(check, [...problems, ...(release ? [release] : [])].join('; '), remedy);
  return release
    ? warn(check, `${release}: a resumed session whose end was never captured gets no memory until the idle limit`, remedy)
    : ok(check, 'all four hooks are registered for this checkout');
}

/** Is the behavioral directive in CLAUDE.md the one this checkout ships? */
export function checkDirective(root: string, claudeDir: string, operator: string): Finding {
  const check = 'directive';
  const remedy = `cd ${root} && npm run install:host`;
  const BEGIN = '<!-- jarilo:begin -->';
  const END = '<!-- jarilo:end -->';
  let text = '';
  try {
    text = readFileSync(join(claudeDir, 'CLAUDE.md'), 'utf8');
  } catch {
    // No CLAUDE.md at all: reported as "no block" below.
  }
  const begin = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (begin === -1 || end <= begin) return fail(check, 'CLAUDE.md has no Jarilo block', remedy);
  const installed = text.slice(begin + BEGIN.length, end).trim();
  const canonical = readFileSync(join(root, 'src', 'hooks', 'jarilo-directive.md'), 'utf8')
    .split('{{operator}}').join(operator).trim();
  return installed === canonical
    ? ok(check, 'the behavioral directive in CLAUDE.md is current')
    : warn(check, 'the behavioral directive in CLAUDE.md differs from the one this checkout ships', remedy);
}

/**
 * Is the MCP server registered, and for THIS checkout (or a gateway)?
 * `registrationFile` is where Claude Code keeps `.claude.json`: in
 * `$CLAUDE_CONFIG_DIR` when that is set and not empty, else in the home.
 */
export function checkMcpRegistration(
  root: string, home: string, claudeDir: string, registrationFile: string = join(home, '.claude.json'),
): Finding {
  const check = 'mcp server';
  const wanted = `${root}/dist/mcp/server.js`;
  const remedy = `claude mcp add jarilo --scope user -- node "${wanted}"`;
  let elsewhere: string[] | null = null;
  for (const file of [registrationFile, join(claudeDir, '.mcp.json')]) {
    try {
      const entry = (JSON.parse(readFileSync(file, 'utf8')) as {
        mcpServers?: Record<string, { args?: unknown; url?: unknown }>;
      }).mcpServers?.jarilo;
      if (!entry) continue;
      if (typeof entry.url === 'string') return ok(check, `registered against a gateway (${entry.url})`);
      const args = Array.isArray(entry.args) ? entry.args.filter((arg): arg is string => typeof arg === 'string') : [];
      if (args.includes(wanted)) return ok(check, 'registered for this checkout');
      elsewhere = args;
    } catch {
      // Not there, or not JSON: try the next file.
    }
  }
  return elsewhere
    ? warn(check, `registered, but not for this checkout (${elsewhere.join(' ')})`, remedy)
    : fail(check, 'the jarilo MCP server is not registered', remedy);
}

/** Is there a recent backup that has passed a restore drill? */
export function checkBackups(jariloHome: string, now: number, intervalMs: number): Finding {
  const check = 'backups';
  const root = join(jariloHome, 'backups');
  const stamp = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;
  let names: string[] = [];
  try {
    names = readdirSync(root).filter((name) => stamp.test(name) && existsSync(join(root, name, 'manifest.json'))).sort();
  } catch {
    // No backups directory yet.
  }
  const newest = names.at(-1);
  if (!newest) return warn(check, 'no backup has been taken yet', 'npm run backup');
  const taken = Date.parse(`${newest.slice(0, 10)}T${newest.slice(11, 19).replace(/-/g, ':')}Z`);
  const ageHours = Math.round((now - taken) / 3_600_000);
  let verified = false;
  try {
    const manifest = JSON.parse(readFileSync(join(root, newest, 'manifest.json'), 'utf8')) as { verifiedAt?: unknown };
    verified = typeof manifest.verifiedAt === 'string';
  } catch {
    // An unreadable manifest is an unverified backup.
  }
  if (now - taken > 2 * intervalMs) {
    return warn(check, `the newest backup is ${ageHours} h old (${names.length} kept)`, 'npm run backup');
  }
  if (!verified) {
    return warn(check, `the newest backup (${newest}) has not passed a restore drill`, 'npm run restore:drill');
  }
  return ok(check, `${names.length} kept; the newest is ${ageHours} h old and passed its restore drill`);
}

/** Is the capture pipeline draining its queue and storing what it extracts? */
export function checkPipeline(jariloHome: string, now: number): Finding {
  const check = 'capture pipeline';
  let waiting = 0;
  try {
    for (const name of readdirSync(join(jariloHome, 'queue'))) {
      if (!name.endsWith('.json')) continue;
      if (now - statSync(join(jariloHome, 'queue', name)).mtimeMs > 30 * 60_000) waiting++;
    }
  } catch {
    // No queue directory: nothing is waiting.
  }
  let setAside = 0;
  try {
    setAside = readdirSync(join(jariloHome, 'queue', 'failed')).filter((name) => name.endsWith('.json')).length;
  } catch {
    // No failed directory: nothing was ever set aside.
  }
  let stored = 0;
  let failed = 0;
  let lastInjection = '';
  try {
    for (const line of readFileSync(join(jariloHome, 'pipeline.log'), 'utf8').split('\n')) {
      const at = Date.parse(line.slice(0, 24));
      if (Number.isNaN(at) || now - at > 86_400_000) continue;
      if (/ (run|sweep) session=/.test(line)) {
        if (line.includes(' status=failed')) failed++;
        else if (line.includes(' status=stored')) stored++;
      } else if (line.includes(' inject status=')) {
        lastInjection = line.slice(line.indexOf(' inject status=') + ' inject '.length).split(' ')[0];
      }
    }
  } catch {
    // No log yet.
  }
  const summary = `last 24 h: ${stored} sessions stored, ${failed} failed; ${waiting} waiting for more than 30 min`
    + (lastInjection ? `; last injection ${lastInjection}` : '');
  if (setAside > 0) {
    // --requeue sweeps too, so it is the remedy for anything waiting as well.
    return warn(check, `${summary}; ${setAside} set aside in queue/failed after repeated failures`,
      `node ${repoRoot()}/dist/pipeline/extract.js --requeue   (after fixing what the error lines in ${join(jariloHome, 'pipeline.log')} name)`);
  }
  if (waiting > 0 || failed > stored) {
    return warn(check, summary,
      `node ${repoRoot()}/dist/pipeline/extract.js --sweep   (details: ${join(jariloHome, 'pipeline.log')})`);
  }
  return ok(check, summary);
}

/** A client not seen for this long is left out: its container may be gone. */
const CLIENT_SEEN_WITHIN_MS = 30 * 86_400_000;

/** The most clients one finding names. */
const CLIENTS_LISTED = 20;

/**
 * A client's project as a finding may print it. A private project is `private`,
 * never its name; while the declaration cannot be read, no name is printed.
 */
function clientProjectNames(): (project: string) => string {
  let privates: string[];
  try {
    privates = privateProjects().map((name) => name.toLowerCase());
  } catch {
    return () => '(project withheld)';
  }
  return (project) => (privates.includes(project.toLowerCase()) ? 'private' : project);
}

/**
 * Do the machines and containers that use this host's gateway run its version of
 * the hooks? The gateway records what each one sends (clients.json).
 */
export function checkClientHooks(root: string, jariloHome: string, now: number): Finding {
  const check = 'client hooks';
  let clients: ClientSeen[];
  try {
    clients = readClients(jariloHome);
  } catch (err) {
    return warn(check, `cannot read ${clientsFile(jariloHome)} (${reason(err)})`,
      `remove ${clientsFile(jariloHome)}; the gateway writes it again`);
  }
  const recent = clients.filter((c) => now - Date.parse(c.seenAt) <= CLIENT_SEEN_WITHIN_MS);
  if (!recent.length) return ok(check, 'no gateway client seen in the last 30 days');
  let version: string;
  try {
    version = String((JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown }).version);
  } catch (err) {
    return warn(check, `cannot read this checkout's version (${reason(err)})`, `restore ${join(root, 'package.json')}`);
  }
  const behind = recent.filter((c) => c.version !== version);
  if (!behind.length) return ok(check, `${recent.length} seen in the last 30 days, all with hooks of version ${version}`);
  // The most recently seen first, so that those left out are the oldest.
  const shown = clientProjectNames();
  const listed = behind
    .sort((a, b) => Date.parse(b.seenAt) - Date.parse(a.seenAt))
    .slice(0, CLIENTS_LISTED)
    .map((c) => `${c.owner}/${shown(c.project)}: ${c.version ?? 'unversioned'}, last seen ${c.seenAt}`)
    .join('; ');
  const more = behind.length > CLIENTS_LISTED ? `; and ${behind.length - CLIENTS_LISTED} more` : '';
  return warn(check, `not on this checkout's version ${version}: ${listed}${more}`,
    `for a container, re-run ${join(root, 'src', 'hooks', 'install-sandbox-capture.sh')} <container> [project]; `
    + 'on a client machine, update its checkout and run `npm run install:client`');
}

// ── checks that ask a service ────────────────────────────────────────

/** The compose command that recreates the stack with the gateway container: BOTH files. */
export const GATEWAY_COMPOSE_UP = 'docker compose -f docker-compose.yml -f docker-compose.gateway.yml up -d';

/**
 * What to do about a store that refuses this machine's credentials: the cures in the order to try
 * them. In a gateway container the cure runs on the HOST — the container has no checkout of the
 * host's and does not hold the secrets' source (the checkout's .env) — and recreates the stack with
 * both compose files, or the gateway would be left out of it.
 */
function refusedRemedy(container = false): string {
  if (container) {
    return 'On the HOST, in the checkout: if the secrets were just changed, recreate the stack with '
      + `\`${GATEWAY_COMPOSE_UP}\`; if .env lost them, run \`npm run stores:secure\` first (it writes .env back `
      + 'from stores.json) and then that command.';
  }
  return `${STORE_CURES.replace(/^In this order: /, 'In this order, in ' + repoRoot() + ': ')}`;
}

export async function checkVectorStore(container = false): Promise<Finding> {
  const check = 'vector store';
  const remedy = `cd ${repoRoot()} && docker compose up -d`;
  const secureRemedy = refusedRemedy(container);
  const refusedDetail = `${QDRANT_URL} refused the credentials this machine holds (HTTP 401)`;
  try {
    const res = await qdrantFetch(`${QDRANT_URL}/collections/${COLLECTION}`);
    if (res.status === 404) {
      return warn(check, `reachable, but the collection ${COLLECTION} does not exist yet`, 'it is created on first use');
    }
    if (res.status === 401 || res.status === 403) return fail(check, refusedDetail, secureRemedy);
    if (!res.ok) return fail(check, `${QDRANT_URL} answered HTTP ${res.status}`, remedy);
    const info = ((await res.json()) as {
      result: { points_count?: number; payload_schema?: Record<string, unknown> };
    }).result;
    const missing = EXPECTED_INDEXES.filter((field) => !info.payload_schema?.[field]);
    const detail = `${info.points_count ?? 0} records in ${COLLECTION}`;
    return missing.length
      ? warn(check, `${detail}; no payload index on ${missing.join(', ')}`,
        'they are created the next time a session starts or ends; nothing to run')
      : ok(check, detail);
  } catch (err) {
    return fail(check, `${QDRANT_URL} is not reachable (${reason(err)})`, remedy);
  }
}

/**
 * Qdrant 1.17.0 can fail to start again after one kind of write. The repository
 * pins a later one, but a container created earlier keeps the old image.
 */
export async function checkQdrantVersion(url: string = QDRANT_URL): Promise<Finding> {
  const check = 'qdrant version';
  let version: unknown;
  try {
    const res = await qdrantFetch(`${url}/`);
    if (res.ok) version = ((await res.json()) as { version?: unknown } | null)?.version;
  } catch {
    // The vector-store check reports an unreachable store; no need to say it twice.
  }
  if (typeof version !== 'string') return ok(check, 'the version could not be read');
  return version === '1.17.0'
    ? warn(check, 'the running Qdrant is 1.17.0, which can fail to start again after one kind of write',
      `cd ${repoRoot()} && npm run backup && docker compose up -d qdrant`)
    : ok(check, `Qdrant ${version}`);
}

export async function checkRedis(container = false): Promise<Finding> {
  const check = 'redis';
  const refused = (): Finding => fail(check, 'Redis refused the credentials this machine holds', refusedRemedy(container));
  try {
    await getRedis().ping();
    const version = await getEmbedVersion();
    if (version !== null && version !== EMBED_VERSION) {
      return fail(check, `the vectors were embedded with scheme ${version}, this code expects ${EMBED_VERSION}`,
        `cd ${repoRoot()} && npm run migrate:embeddings`);
    }
    return ok(check, version === null ? 'reachable (no embedding-scheme marker yet)' : `reachable; embedding scheme ${version}`);
  } catch (err) {
    if (isStoreAuthError(err)) return refused();
    // A refusal can arrive as nothing but "Connection is closed". Ask again, and listen for what the server said.
    const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
    try {
      if (await probeRedis(redisAuthOptions(url), url) === 'refused') return refused();
    } catch {
      // Fall through to the plain report.
    }
    return fail(check, `not reachable (${reason(err)})`, `cd ${repoRoot()} && docker compose up -d`);
  }
}

/**
 * Can anyone who reaches the stores' ports use them WITHOUT credentials? Both are
 * asked the way a container on Docker Desktop would ask: no key, no password.
 *
 * Refused is the good answer. On Docker Desktop (WSL2, macOS) a container reaches
 * the host's loopback through host.docker.internal, past the gateway's token and
 * every owner filter, so a store that answers here lets any container read and
 * write all memory. With users on record that is not a warning: their memory is
 * in the same collection.
 */
export async function checkStoreAccess(
  qdrantUrl: string = QDRANT_URL,
  redisUrl: string = process.env.REDIS_URL ?? 'redis://localhost:6379',
  users: boolean | null = null,
  held: { qdrant: boolean; redis: boolean } | null = null,
  container = false,
): Promise<Finding> {
  const check = 'store access';
  type Answer = 'answered' | 'refused' | 'unasked';

  let qdrant: Answer = 'unasked';
  try {
    const res = await fetch(`${qdrantUrl}/collections`, { signal: AbortSignal.timeout(5_000) });
    if (res.ok) qdrant = 'answered';
    else if (res.status === 401 || res.status === 403) qdrant = 'refused';
  } catch {
    // Not reachable: said below, and by the vector-store check.
  }

  // The one connection made deliberately without credentials: it asks what a container would be
  // answered. The URL is read the way ioredis reads it (a scheme-less host:port included), and
  // only where to connect is kept.
  let redis: Answer = 'unasked';
  try {
    const { host, port, tls } = redisConnectionOf(redisUrl);
    const answer = await probeRedis({ host, port, ...(tls ? { tls } : {}) }, null);
    redis = answer === 'ok' ? 'answered' : answer === 'refused' ? 'refused' : 'unasked';
  } catch {
    // Not parseable or not reachable: unasked.
  }

  const answered = [qdrant === 'answered' ? 'Qdrant' : '', redis === 'answered' ? 'Redis' : ''].filter(Boolean);
  const unasked = [qdrant === 'unasked' ? 'Qdrant' : '', redis === 'unasked' ? 'Redis' : ''].filter(Boolean);
  const secure = container
    ? `On the HOST, in the checkout: npm run stores:secure, then npm run backup, then \`${GATEWAY_COMPOSE_UP}\` (BOTH files), and restart sessions`
    : `cd ${repoRoot()} && npm run stores:secure   (then npm run backup, docker compose up -d, and restart sessions and the gateway)`;

  if (answered.length === 0) {
    if (unasked.length) {
      return warn(check, `${unasked.join(' and ')} could not be asked (not reachable): whether a container could read ${unasked.length === 2 ? 'them' : 'it'} is unknown`,
        container ? `On the HOST, in the checkout: \`${GATEWAY_COMPOSE_UP}\`, then run the doctor again`
          : `cd ${repoRoot()} && docker compose up -d   (then run the doctor again)`);
    }
    return ok(check, 'both stores refuse a request without credentials');
  }

  // Secrets are on record here, and a store answers without them: it was recreated without its
  // password (a lost or moved .env), and what looks secured is not.
  let holds = held;
  if (holds === null) {
    try {
      const credentials = storeCredentials();
      holds = { qdrant: credentials.qdrantApiKey !== undefined, redis: credentials.redisPassword !== undefined };
    } catch {
      holds = { qdrant: false, redis: false };
    }
  }
  const lost = answered.filter((name) => (name === 'Qdrant' ? holds.qdrant : holds.redis));
  if (lost.length) {
    return fail(check, `stores.json holds a secret for ${lost.join(' and ')}, but ${lost.length === 2 ? 'they answer' : 'it answers'} without one: `
      + 'the container was recreated without its password (a lost or moved .env?), so every container can read and write all memory',
    container
      ? `On the HOST, in the checkout: npm run stores:secure (it writes .env back from stores.json), then \`${GATEWAY_COMPOSE_UP}\``
      : `cd ${repoRoot()} && npm run stores:secure   (it writes .env back from stores.json), then docker compose up -d`);
  }

  let usersOn = users;
  if (usersOn === null) {
    try {
      usersOn = multiUser(process.env.JARILO_HOME || join(homedir(), '.jarilo'));
    } catch {
      usersOn = false;
    }
  }
  const detail = `${answered.join(' and ')} answer${answered.length === 1 ? 's' : ''} without credentials: on Docker Desktop `
    + 'every container can read and write all memory through host.docker.internal'
    + (usersOn ? ', and other people\'s memory is in the same store' : '')
    + (unasked.length ? `; ${unasked.join(' and ')} could not be asked` : '');
  return usersOn ? fail(check, detail, secure) : warn(check, detail, secure);
}

export async function checkEmbedding(): Promise<Finding> {
  const check = 'embedding model';
  const remedy = `cd ${repoRoot()} && docker compose up -d   (first time: docker compose exec ollama ollama pull ${EMBED_MODEL})`;
  try {
    const listing = await fetch(`${OLLAMA_URL}/api/ps`);
    if (!listing.ok) return fail(check, `${OLLAMA_URL} answered HTTP ${listing.status}`, remedy);
    const models = ((await listing.json()) as { models?: Array<{ name?: string }> }).models ?? [];
    const loaded = models.some((model) => (model.name ?? '').startsWith(EMBED_MODEL));
    const started = Date.now();
    const res = await fetch(`${OLLAMA_URL}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EMBED_MODEL, input: 'search_query: doctor' }),
    });
    if (!res.ok) return fail(check, `${EMBED_MODEL} did not embed (HTTP ${res.status})`, remedy);
    const ms = Date.now() - started;
    return loaded
      ? ok(check, `${EMBED_MODEL} is loaded; one embedding took ${ms} ms`)
      : warn(check, `${EMBED_MODEL} was not loaded (it is now: that took ${ms} ms)`,
        'the ollama-warmup sidecar should keep it loaded: docker compose ps');
  } catch (err) {
    return fail(check, `${OLLAMA_URL} is not reachable (${reason(err)})`, remedy);
  }
}

export async function checkOwner(): Promise<Finding> {
  const check = 'owner';
  let owner: string;
  try {
    owner = currentOwner();
  } catch (err) {
    return fail(check, reason(err), 'fix JARILO_OWNER, or `owner` in config.json');
  }
  try {
    const res = await qdrantFetch(`${QDRANT_URL}/collections/${COLLECTION}/points/count`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ exact: true, filter: { must: [{ is_empty: { key: 'owner' } }] } }),
    });
    if (res.ok) {
      const unowned = ((await res.json()) as { result: { count: number } }).result.count;
      if (unowned > 0) {
        return warn(check, `this process runs as "${owner}"; ${unowned} records have no owner yet`,
          'on a single-user install the next sweep stamps them');
      }
      return ok(check, `every record has an owner; this process runs as "${owner}"`);
    }
  } catch {
    // The vector-store check reports an unreachable store; no need to say it twice.
  }
  return ok(check, `this process runs as "${owner}"`);
}

/**
 * Private projects: can the declaration be read? Which projects it names is
 * the operator's business and is not printed — a count is.
 */
export function checkPrivateProjects(): Finding {
  const check = 'private projects';
  try {
    const names = privateProjects();
    return ok(check, names.length
      ? `${names.length} declared; their records are kept to their own sessions (npm run scope)`
      : 'none declared');
  } catch (err) {
    return fail(check, reason(err), 'fix `privateProjects` in config.json (a list of project names), or JARILO_PRIVATE_PROJECTS');
  }
}

export function checkClaudeCli(): Finding {
  const run = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 15_000 });
  return run.status === 0
    ? ok('claude cli', run.stdout.trim().split('\n')[0])
    : fail('claude cli', 'the `claude` command is not available', 'extraction needs it on PATH for the user the hooks run as');
}

/**
 * What is wrong with the SHAPE of a CLAUDE_CODE_OAUTH_TOKEN, as a phrase, or '' when
 * nothing is. The shape is Anthropic's and may change, so a caller only warns. The
 * phrase never holds any part of the value, or its length.
 */
function tokenShapeProblem(raw: string): string {
  if (raw.includes('#')) return 'looks like the code the browser shows, not the token the terminal prints';
  if (raw.trim().startsWith('sk-ant-api')) return 'is an API key, which belongs in ANTHROPIC_API_KEY';
  if (/["'\s]/.test(raw.trim())) return 'holds quotes or whitespace (compose passes quotes of some forms on as they are)';
  if (!raw.trim().startsWith('sk-ant-oat')) return 'does not look like a token from `claude setup-token`';
  return '';
}

/**
 * Which login `claude -p` would use, by NAME. A value is never read into a
 * finding, so nothing here can print a secret.
 *
 * The CLI takes an API key before an OAuth token, and a token before a stored
 * login: with both variables set the token is ignored without a word.
 */
export function checkModelLogin(
  env: Record<string, string | undefined> = process.env,
  claudeDir: string = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
): Finding {
  const check = 'model login';
  const set = (name: string) => (env[name] ?? '').trim() !== '';
  const apiKey = set('ANTHROPIC_API_KEY');
  const token = set('CLAUDE_CODE_OAUTH_TOKEN');
  const stored = existsSync(join(claudeDir, '.credentials.json'));
  const edit = 'edit gateway.env on the host, then `docker compose -f docker-compose.yml -f docker-compose.gateway.yml up -d gateway`';
  if (apiKey && token) {
    return warn(check, 'ANTHROPIC_API_KEY and CLAUDE_CODE_OAUTH_TOKEN are both set: claude -p uses ANTHROPIC_API_KEY and ignores the token',
      `${edit}: remove the one you do not mean`);
  }
  if (apiKey) return ok(check, 'claude -p will use ANTHROPIC_API_KEY');
  if (token) {
    const shape = tokenShapeProblem(env.CLAUDE_CODE_OAUTH_TOKEN ?? '');
    if (shape) {
      return warn(check, `CLAUDE_CODE_OAUTH_TOKEN ${shape}: claude -p would answer 401 Invalid bearer token`,
        `run \`claude setup-token\` on a machine with a browser, paste the code the browser shows back into that terminal, `
        + `put the line the TERMINAL then prints (it begins sk-ant-oat01-, on ONE line) into gateway.env as CLAUDE_CODE_OAUTH_TOKEN, `
        + `and recreate the gateway (a plain restart does not read gateway.env again): ${edit}`);
    }
    return ok(check, 'claude -p will use CLAUDE_CODE_OAUTH_TOKEN (the doctor has not tried it; try: `docker compose exec gateway claude -p "Reply with ok"`)');
  }
  if (stored) return ok(check, `claude -p will use the login stored in ${claudeDir}`);
  return warn(check, 'no ANTHROPIC_API_KEY, no CLAUDE_CODE_OAUTH_TOKEN and no stored login: extraction cannot run',
    `${edit}: set CLAUDE_CODE_OAUTH_TOKEN (made with \`claude setup-token\`)`);
}

/**
 * A remedy written for a workstation, said for someone at the host's shell with a
 * gateway container: what runs in the container goes through
 * `docker compose exec gateway`, what is a compose command stays one, and a path of
 * the checkout inside the image (which is not the host's) is not printed. The line
 * is labelled as a host command only when it holds a compose command that is not
 * an exec.
 */
export function containerRemedy(remedy: string, root: string): string {
  const exec = 'docker compose exec gateway';
  const segments = remedy.replace(`cd ${root} && `, '').split(' && ').map((segment) => {
    if (/^npm run /.test(segment)) return `${exec} ${segment}`;
    if (segment.startsWith(`node ${root}/`)) return `${exec} node ${segment.slice(`node ${root}/`.length)}`;
    return segment;
  });
  const text = segments.join(' && ').split(`${root}/`).join('<checkout>/');
  const onHost = segments.some((segment) => segment.startsWith('docker compose ') && !segment.startsWith(exec));
  return onHost ? `on the host, in the compose project: ${text}` : text;
}

function forContainer(finding: Finding, root: string): Finding {
  // Already written for the host's shell.
  if (finding.remedy?.startsWith('On the HOST')) return finding;
  return finding.remedy ? { ...finding, remedy: containerRemedy(finding.remedy, root) } : finding;
}

// ── the whole examination ────────────────────────────────────────────

/** For a gateway container: the flag, or the image's own JARILO_CONTAINER=1. */
export function gatewayMode(argv: string[] = process.argv.slice(2), env: Record<string, string | undefined> = process.env): boolean {
  return argv.includes('--gateway') || env.JARILO_CONTAINER === '1';
}

export async function runDoctor(now: number = Date.now(), opts: { gateway?: boolean } = {}): Promise<Finding[]> {
  const root = repoRoot();
  const home = homedir();
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const jariloHome = process.env.JARILO_HOME || join(home, '.jarilo');
  const configured = Number(process.env.JARILO_BACKUP_INTERVAL_MS);
  const interval = Number.isFinite(configured) && configured > 0 ? configured : 86_400_000;
  if (opts.gateway) {
    // No hooks, directive, MCP registration or build: those belong to a
    // workstation, and a container has no source tree to compare dist with.
    const findings = [
      await checkVectorStore(true),
      await checkQdrantVersion(),
      await checkRedis(true),
      // From inside the stack's network, asked the way any other container would be answered; users.json
      // is the one in this container's own home.
      await checkStoreAccess(undefined, undefined, null, null, true),
      await checkEmbedding(),
      checkClaudeCli(),
      checkModelLogin(process.env, claudeDir),
      await checkOwner(),
      checkPrivateProjects(),
      checkPipeline(jariloHome, now),
      checkBackups(jariloHome, now, interval),
      checkClientHooks(root, jariloHome, now),
    ];
    return findings.map((finding) => forContainer(finding, root));
  }
  return [
    await checkVectorStore(),
    await checkQdrantVersion(),
    await checkRedis(),
    await checkStoreAccess(),
    await checkEmbedding(),
    checkBuild(root),
    checkClaudeCli(),
    checkHooks(root, claudeDir, home),
    checkDirective(root, claudeDir, configuredOperator(jariloHome)),
    checkMcpRegistration(root, home, claudeDir,
      process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : join(home, '.claude.json')),
    await checkOwner(),
    checkPrivateProjects(),
    checkPipeline(jariloHome, now),
    checkBackups(jariloHome, now, interval),
    checkClientHooks(root, jariloHome, now),
  ];
}

export function formatFindings(findings: Finding[]): string {
  const mark = { ok: 'ok  ', warn: 'WARN', fail: 'FAIL' } as const;
  const lines = findings.flatMap((finding) => [
    `${mark[finding.level]}  ${finding.check}: ${finding.detail}`,
    ...(finding.remedy ? [`      → ${finding.remedy}`] : []),
  ]);
  const fails = findings.filter((finding) => finding.level === 'fail').length;
  const warns = findings.filter((finding) => finding.level === 'warn').length;
  const verdict = fails
    ? `${fails} thing(s) need fixing${warns ? `, and ${warns} warning(s)` : ''}.`
    : warns ? `Working, with ${warns} warning(s).` : 'Everything checks out.';
  return [...lines, '', verdict].join('\n');
}

// Only when run as a script — importing this module must examine nothing.
if (isMain(import.meta.url)) {
  const findings = await runDoctor(Date.now(), { gateway: gatewayMode() });
  console.log(process.argv.includes('--json') ? JSON.stringify(findings, null, 2) : formatFindings(findings));
  await closeRedis();
  process.exit(findings.some((finding) => finding.level === 'fail') ? 1 : 0);
}
