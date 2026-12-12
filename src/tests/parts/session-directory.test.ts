// A gateway caller says which directory its session runs in (the X-Jarilo-Cwd
// header, or `cwd` in the URL), and the project is worked out from it as on the
// host: the checks, the real gateway, the two client hooks and the client
// installer's advice.
// The rules for parts are at the top of version.test.ts.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { cwdFromTarget, headerText, sanitizeCwd } from '../../mcp/gateway-ingest.js';
import { projectFromCwd } from '../../mcp/server-core.js';
import { db } from '../../memory/db.js';
import type { TestKit } from '../pipeline.test.js';

const SERVER = new URL('../../../dist/mcp/http-server.js', import.meta.url).pathname;
const CAPTURE = new URL('../../hooks/sandbox-capture.mjs', import.meta.url).pathname;
const INSTALLER = new URL('../../hooks/install-client.sh', import.meta.url).pathname;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object'
        ? resolve(address.port)
        : reject(new Error('could not find a free port'))));
    });
  });
}

/** A header value carries bytes: a path goes as its UTF-8. */
const bytes = (text: string): string => Buffer.from(text, 'utf8').toString('latin1');

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !done()) await new Promise((resolve) => setTimeout(resolve, 200));
  return done();
}

const read = (path: string): string => {
  try { return readFileSync(path, 'utf8'); } catch { return ''; }
};

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[session-dir] A gateway caller says which directory its session runs in');

  const dir = join(kit.fixtureDir, 'session-directory');
  const tmp = join(dir, 'hook-tmp');
  mkdirSync(tmp, { recursive: true });

  // ── the check, on its own ──
  const accepted = [
    '/', '/home/someone/code/example-open', `/${'a'.repeat(1023)}`, 'C:\\Users\\someone\\code\\example-open', 'd:/code/example-open',
  ];
  kit.assert(accepted.every((path) => sanitizeCwd(path) === path),
    `an absolute path of at most 1024 characters is accepted as it is, also a Windows one (${accepted.filter((p) => sanitizeCwd(p) !== p)})`);
  const refused: unknown[] = [
    '', 'code/example-open', './example-open', 'C:example-open', '\\\\server\\share', '${PWD}', '/home/${USER}/example-open',
    `/${'a'.repeat(1024)}`, '/home/someone\n/example-open', '/home/someone\t/example-open', '/home/\u0000', '/home/\u0085x',
    undefined, ['/home/someone'],
  ];
  kit.assert(refused.every((value) => sanitizeCwd(value) === null),
    `anything else is refused: relative, unexpanded, too long, a control character, not a string (${
      JSON.stringify(refused.filter((v) => sanitizeCwd(v) !== null))})`);
  kit.assert(headerText(bytes('/home/Šime/example-open')) === '/home/Šime/example-open'
    && headerText('/home/café/example-open') === '/home/café/example-open',
  'a header is read as UTF-8 where it is that, and as it stands where each byte was one character');
  const taken: Array<[string, string]> = [
    ['/mcp?cwd=/home/someone/example-open&end', '/home/someone/example-open'],
    ['/mcp?cwd=%2Fhome%2Fsomeone%2Ftwo%20words&end', '/home/someone/two words'],
    ['/mcp?cwd=/home/%C4%8D%C3%A9/example-open&end', '/home/čé/example-open'],
    // Claude Code leaves `+` and `&` as they are.
    ['/mcp?cwd=/home/a+b/R&D/x=1&end', '/home/a+b/R&D/x=1'],
    ['/ingest?session=abc&cwd=/home/R&D/app&project=example-header&end', '/home/R&D/app'],
    ['/ingest?cwd=C%3A%5Ccode%5Cexample-open&session=abc&end', 'C:\\code\\example-open'],
  ];
  kit.assert(taken.every(([target, path]) => cwdFromTarget(target) === path),
    `the URL's cwd parameter is decoded, a plus and an ampersand staying part of the path (${
      JSON.stringify(taken.map(([target]) => cwdFromTarget(target)))})`);
  const notTaken = [
    undefined, '/mcp', '/mcp?cwd=&end', '/mcp?mycwd=/home/x&end', '/mcp?cwd=${PWD}&end', '/mcp?cwd=$%7BPWD%7D&end',
    '/mcp?cwd=code/example-open&end', '/mcp?cwd=/home/100%/example-open&end', '/mcp?cwd=/home/%FF/example-open&end',
    '/mcp?cwd=/home/a%0Ab/example-open&end', `/mcp?cwd=/${'a'.repeat(1024)}&end`,
  ];
  kit.assert(notTaken.every((target) => cwdFromTarget(target) === null),
    `and ignored when it is absent, does not decode, or decodes to what the header check refuses (${
      JSON.stringify(notTaken.filter((target) => cwdFromTarget(target) !== null))})`);
  const derived = [
    'C:\\Users\\someone\\code\\example-open', '/home/someone/code/example-open/',
    '/home/someone/example-open/.claude/worktrees/a-branch',
  ].map((path) => projectFromCwd(path));
  kit.assert(derived.every((name) => name === 'example-open'),
    `the project is the directory's name, for a Windows path and a session worktree too (${derived})`);
  kit.assert(projectFromCwd('/home/someone/Example Open') === 'Example-Open' && projectFromCwd('/') === 'unknown',
    'a directory whose name could not be a header value has one made for it, and unknown where nothing is left');

  // ── the real gateway, with a private project only it knows of ──
  const token = randomUUID().replace(/-/g, '');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const gatewayHome = join(dir, 'host-home');
  mkdirSync(gatewayHome, { recursive: true });
  const fact = (content: string) =>
    `{"facts":[{"content":"${content}","tier":"mid","tags":["session-directory"],"importance":0.6}],"episode":null,"goalUpdates":[]}`;
  const fakeModel = join(dir, 'fake-model.sh');
  writeFileSync(fakeModel, [
    '#!/usr/bin/env bash',
    'prompt=$(cat)',
    'case "$prompt" in',
    `  *'"verdicts"'*) printf '%s\\n' '{"verdicts":[]}' ;;`,
    `  *glacier*) printf '%s\\n' '${fact('Glacier samples are thawed for nine hours before weighing.')}' ;;`,
    `  *orchard*) printf '%s\\n' '${fact('The orchard sprayer nozzle is replaced every April.')}' ;;`,
    `  *harbour*) printf '%s\\n' '${fact('The harbour crane is greased before the first frost.')}' ;;`,
    `  *) printf '%s\\n' '${fact('Invoices for the choir robes are due on the second Friday.')}' ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });

  const gateway = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      ...kit.gatewayEnv(),
      JARILO_HOME: gatewayHome,
      JARILO_LOG: join(dir, 'gateway.log'),
      JARILO_LOG_SOURCE: `${kit.LOG_TAG}.session-directory-test`,
      JARILO_GATEWAY: '1',
      JARILO_GATEWAY_HOST: '127.0.0.1',
      JARILO_GATEWAY_PORT: String(port),
      JARILO_GATEWAY_TOKEN: token,
      JARILO_GATEWAY_TLS_CERT: '',
      JARILO_GATEWAY_TLS_KEY: '',
      JARILO_PRIVATE_PROJECTS: 'example-private',
      JARILO_EXTRACT_CMD: fakeModel,
      QDRANT_COLLECTION: kit.TEST_COLLECTION,
      REDIS_PREFIX: kit.TEST_REDIS_PREFIX,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  gateway.stderr.setEncoding('utf8');
  gateway.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => gateway.once('close', resolve));
  const pipelineLog = () => read(join(gatewayHome, 'pipeline.log'));

  /**
   * One tool call. `text` is what the tool answered, `raw` the whole response.
   * `query` goes into the URL as it is given: fetch encodes it as Claude Code
   * encodes the `${PWD}` it writes there.
   */
  const tool = async (headers: Record<string, string>, name: string, args: Record<string, unknown>, query = '') => {
    const res = await fetch(`${base}/mcp${query}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`, ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const raw = await res.text();
    const frame = raw.split('\n')
      .map((line) => (line.startsWith('data:') ? line.slice('data:'.length).trim() : line.trim()))
      .find((line) => line.startsWith('{') && line.includes('"result"')) ?? '';
    let text = `(status ${res.status}: ${raw.slice(0, 200)})`;
    try {
      text = ((JSON.parse(frame) as { result?: { content?: Array<{ text?: string }> } }).result?.content ?? [])
        .map((part) => part.text ?? '').join('\n');
    } catch {
      // Not a tool result: keep the raw start of the body for the assertion message.
    }
    return { text, raw };
  };

  const created: string[] = [];
  const tagsOf = async (id: string): Promise<string[]> => {
    const [point] = await db.retrieve({ ids: [id] });
    return (point?.payload as { tags?: string[] } | undefined)?.tags ?? [];
  };
  const projectsOf = async (id: string) => (await tagsOf(id)).filter((tag) => tag.startsWith('project:')).join(',');
  /** Save through the gateway, and say which project the record was filed under. */
  const save = async (headers: Record<string, string>, content: string, query = '') => {
    const answer = await tool(headers, 'memory_save', { content, tier: 'mid', tags: ['session-directory'] }, query);
    const id = /^Memory saved: ([0-9a-f-]{36})/.exec(answer.text)?.[1];
    if (id) created.push(id);
    return { answer, filed: id ? await projectsOf(id) : `(not saved: ${answer.text.slice(0, 160)})` };
  };
  const cwd = (path: string) => ({ 'X-Jarilo-Cwd': bytes(path) });
  const openDir = '/home/someone/code/example-open';
  const privateDir = '/home/someone/code/Example-Private/docs';

  try {
    kit.assert(await until(() => stderr.includes('redis prefix:'), 20_000),
      `the gateway process started (stderr: ${JSON.stringify(stderr.slice(-160))})`);

    // ── tool calls ──
    const open = await save(cwd(openDir), 'The lighthouse rota starts with the night watch on Mondays.');
    kit.assert(open.filed === 'project:example-open',
      `a save with only the directory is filed under the directory's name (${open.filed})`);
    const secretText = 'The falconry permit number is kept in the blue folder behind the desk.';
    const secret = await save(cwd(privateDir), secretText);
    kit.assert(secret.filed === 'project:example-private',
      `a directory inside a private project, in another case, is that project (${secret.filed})`);

    const query = { query: 'where is the falconry permit number kept' };
    const fromOpen = await tool(cwd(openDir), 'memory_search', query);
    kit.assert(!fromOpen.text.includes('falconry'),
      `a search from another project's directory does not find it (${fromOpen.text.slice(0, 160)})`);
    const fromPrivate = await tool(cwd(privateDir), 'memory_search', query);
    kit.assert(fromPrivate.text.includes('falconry permit number'),
      `and a search from the private project's own directory does (${fromPrivate.text.slice(0, 160)})`);

    const both = await save({ ...cwd(privateDir), 'X-Jarilo-Project': 'example-header' },
      'Beekeeping smoker fuel is stored in the tin trunk.');
    kit.assert(both.filed === 'project:example-header', `with both headers, X-Jarilo-Project wins (${both.filed})`);

    const goal = await tool(cwd(openDir), 'memory_goal',
      { description: 'Repaint the rowing club boathouse shutters before autumn', status: 'active', project: 'example-third' });
    const goalId = /^Goal active: ([0-9a-f-]{36})/.exec(goal.text)?.[1];
    if (goalId) created.push(goalId);
    const goalFiled = goalId ? await projectsOf(goalId) : goal.text.slice(0, 160);
    kit.assert(goalFiled === 'project:example-third',
      `an explicit project argument still decides where a record is filed (${goalFiled})`);
    const load = { currentTask: secretText, project: 'example-private' };
    const namedFromOpen = await tool(cwd(openDir), 'memory_load', load);
    const namedFromPrivate = await tool(cwd(privateDir), 'memory_load', load);
    kit.assert(namedFromOpen.text.includes('## ') && !namedFromOpen.text.includes('falconry permit number is kept'),
      'but not what the session may be shown: naming the private project from another directory shows nothing of it');
    kit.assert(namedFromPrivate.text.includes('falconry permit number is kept'),
      `the same call from inside the private project does show it (${namedFromPrivate.text.slice(0, 120)})`);

    const unicode = await save(cwd('/home/someone/Šime čuva/example-open'), 'The pottery kiln needs a new thermocouple.');
    kit.assert(unicode.filed === 'project:example-open', `a path with letters outside ASCII is read as UTF-8 (${unicode.filed})`);

    // ── values that are ignored ──
    // Where it can, the value ends in a good directory name: believed, it would file the save.
    const ignored: Array<[string, string, string]> = [
      ['an unexpanded ${PWD}', '${PWD}', 'Accordion bellows are repaired with bookbinding cloth.'],
      ['an unexpanded variable inside a path', '/home/${USER}/example-open', 'The tide table is pinned next to the ferry kiosk.'],
      ['a relative path', 'code/example-open', 'Sourdough starter is fed with rye flour every evening.'],
      ['2,000 characters', `/${'a/'.repeat(1000)}example-open`, 'The planetarium projector bulb lasts two hundred shows.'],
      ['a control character in the path', '/home/someone\t/example-open', 'Marathon water stations are spaced five kilometres apart.'],
      ['an empty value', '', 'The chess club borrows the library hall on Thursdays.'],
    ];
    for (const [what, value, content] of ignored) {
      const got = await save({ 'X-Jarilo-Cwd': value }, content);
      kit.assert(got.filed === '' && (value === '' || !got.answer.raw.includes(value)),
        `${what} is ignored: no project, and not echoed back (filed ${JSON.stringify(got.filed)})`);
    }

    const escaped = await save({ 'X-Jarilo-Cwd': '/home/someone/code\\nexample-open' },
      'Stained glass lead is soldered at both sides of each joint.');
    kit.assert(escaped.filed === 'project:code-nexample-open',
      `a backslash and an n are two characters of a name, not a newline: one is made from them (${escaped.filed})`);

    // ── the directory in the URL ──
    const marker = '/home/someone/zz-cwd-marker';
    const inUrl = await save({}, 'The observatory dome motor needs a new drive belt.', `?cwd=${marker}/two words/example-open&end`);
    kit.assert(inUrl.filed === 'project:example-open', `a save with the directory in the URL is filed under its name (${inUrl.filed})`);
    const inUrlPrivate = await save({}, 'The apiary inspection certificate expires in June.', `?cwd=${marker}/čuvar/Example-Private/docs&end`);
    kit.assert(inUrlPrivate.filed === 'project:example-private',
      `and inside a private project it is that project's session (${inUrlPrivate.filed})`);
    const ampersand = await save({}, 'Kite string is wound on the walnut spool.', `?cwd=${marker}/R&D/example-open&end`);
    kit.assert(ampersand.filed === 'project:example-open', `an ampersand in the path does not cut it (${ampersand.filed})`);
    const headerWins = await save(cwd(openDir), 'The fencing club orders new masks in September.', `?cwd=${marker}/example-third&end`);
    kit.assert(headerWins.filed === 'project:example-open', `with a valid header and parameter, the header wins (${headerWins.filed})`);
    const fallback = await save({ 'X-Jarilo-Cwd': '${PWD}' }, 'Cello rosin is kept away from the radiator.', `?cwd=${marker}/example-third&end`);
    kit.assert(fallback.filed === 'project:example-third', `a header that is ignored leaves the parameter (${fallback.filed})`);
    const badParams: Array<[string, string, string]> = [
      ['an unexpanded ${PWD} in the URL', '?cwd=${PWD}&end', 'The bakery flour order goes out on Wednesdays.'],
      ['a relative path in the URL', '?cwd=code/zz-cwd-marker&end', 'Model railway points are oiled twice a year.'],
      ['a parameter that does not decode', `?cwd=${marker}/100%/example-open&end`, 'The sundial reads eleven minutes slow in February.'],
    ];
    for (const [what, query, content] of badParams) {
      const got = await save({}, content, query);
      kit.assert(got.filed === '' && !got.answer.raw.includes('zz-cwd-marker'),
        `${what} is ignored (filed ${JSON.stringify(got.filed)})`);
    }
    const anonymous = await fetch(`${base}/mcp?cwd=${marker}/example-open&end`, { method: 'POST', body: '{}' });
    const posted = await fetch(`${base}/ingest?session=sessiondir-param-001&cwd=${encodeURIComponent(`${marker}/Example-Private`)}&end`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: readFileSync(kit.writeFixture('session-directory-harbour.jsonl', [
        { type: 'user', message: { role: 'user', content: 'When is the harbour crane serviced?' } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Before winter.' }] } },
        { type: 'user', message: { role: 'user', content: 'Remember that.' } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } },
      ])),
    });
    const postedAnswer = await posted.text();

    // ── uploads, through the container hook ──
    // Registered in the URL form, which the hook must strip to reach /ingest.
    const bare = kit.makeGatewayHome('session-directory-bare-home', `${base}/mcp?cwd=\${PWD}&end`, { token });
    const transcript = (subject: string) => kit.writeFixture(`session-directory-${subject}.jsonl`, [
      { type: 'user', message: { role: 'user', content: `How is the ${subject} job done?` } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The usual way.' }] } },
      { type: 'user', message: { role: 'user', content: 'Remember that.' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } },
    ]);
    const stored = async (word: string) => {
      const found = await db.scrollAll({ filter: { must: [{ key: 'tags', match: { value: 'session-directory' } }] }, limit: 100 });
      return found
        .map((p) => ({ id: String(p.id), ...(p.payload as { content: string; tags: string[] }) }))
        .filter((p) => p.content.includes(word));
    };
    const finished = async (sessionId: string) => {
      await until(() => new RegExp(`run session=${sessionId} status=`).test(pipelineLog()), 90_000);
      return pipelineLog().split('\n').filter((l) => l.includes(`run session=${sessionId}`)).pop() ?? '(no run line)';
    };
    const storedUnder = async (word: string) => {
      const records = await stored(word);
      created.push(...records.map((r) => r.id));
      return records.map((r) => r.tags.filter((t) => t.startsWith('project:')).join(',')).join(';');
    };

    const upload = spawnSync(process.execPath, [CAPTURE], {
      input: JSON.stringify({
        session_id: 'sessiondir-private-01', transcript_path: transcript('glacier'), hook_event_name: 'SessionEnd',
        cwd: '/home/someone/Čakovec/Example-Private/docs/notes',
      }),
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, ...kit.hookEnv(), HOME: bare, TMPDIR: tmp, JARILO_PROJECT: '' },
    });
    kit.assert(upload.status === 0 && /ingest session=sessiondir-private-01 project=example-private /.test(pipelineLog()),
      `a container with no project header uploads under the project of its directory (stderr: ${JSON.stringify(upload.stderr.slice(-160))})`);
    const privateRun = await finished('sessiondir-private-01');
    const privateFiled = await storedUnder('Glacier samples');
    kit.assert(/status=stored/.test(privateRun) && privateFiled === 'project:example-private',
      `and what was extracted from it is that project's (${privateFiled}; ${privateRun.slice(25, 160)})`);

    // The upload names its own project: the directory must not overrule it, or
    // the session would be filed apart from its own tool calls.
    const named = await fetch(`${base}/ingest?session=sessiondir-named-01`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-Jarilo-Project': 'example-header', ...cwd(privateDir) },
      body: readFileSync(transcript('orchard')),
    });
    const namedRun = await finished('sessiondir-named-01');
    const namedFiled = await storedUnder('orchard sprayer');
    kit.assert(named.status === 202 && namedFiled === 'project:example-header',
      `an upload that names its project stays in it, whatever its directory (${named.status} ${namedFiled}; ${namedRun.slice(25, 160)})`);

    await until(() => /run session=sessiondir-param-001 status=/.test(pipelineLog()), 90_000);
    const paramFiled = await storedUnder('harbour crane');
    kit.assert(posted.status === 202 && paramFiled === 'project:example-private' && !postedAnswer.includes('zz-cwd-marker'),
      `an upload may give the directory in its URL (${posted.status} ${paramFiled})`);
    const logs = [read(join(dir, 'gateway.log')), pipelineLog(), stderr];
    kit.assert(anonymous.status === 401 && logs[0].includes('rejected unauthenticated request')
      && !logs.some((log) => log.includes('zz-cwd-marker')),
      'no log line holds the URL\'s directory, also for a request that was refused');

    const nothing = await fetch(`${base}/ingest?session=sessiondir-none-0001`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-Jarilo-Cwd': '${PWD}' },
      body: 'x\n',
    });
    const nothingBody = await nothing.text();
    kit.assert(nothing.status === 202 && nothingBody.includes('"project":"unknown"') && !nothingBody.includes('${PWD}'),
      `an upload with no project and an ignored directory is queued under unknown (${nothing.status} ${nothingBody})`);

    // ── what the two hooks send ──
    // A stub of its own: it records the URL a request came to.
    const calls: Array<{ url: string; headers: IncomingHttpHeaders; body: string }> = [];
    const stub = createHttpServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        calls.push({ url: req.url ?? '', headers: req.headers, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [
          { type: 'text', text: 'STUB COMPACT' }, { type: 'text', text: 'STUB CONTEXT' }, { type: 'text', text: '[]' },
        ] } }));
      });
    });
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
    try {
      const stubUrl = `http://127.0.0.1:${(stub.address() as { port: number }).port}/mcp`;
      const urlForm = `${stubUrl}?cwd=\${PWD}&end`;
      /** A container-shaped home with exactly this url and these headers. */
      const registered = (name: string, url: string, headers: Record<string, string> = {}) => {
        const home = join(dir, name);
        mkdirSync(home, { recursive: true });
        writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { jarilo: {
          type: 'http', url, headers: { Authorization: 'Bearer stub-token', ...headers },
        } } }));
        return home;
      };
      // What the registration itself holds is Claude Code's to expand, never a hook's to repeat.
      const unnamed = registered('stub-unnamed', urlForm, { 'X-Jarilo-Cwd': '${PWD}' });
      const headed = registered('stub-headed', urlForm, { 'x-jarilo-project': 'example-header' });
      const variable = registered('stub-variable', stubUrl, { 'X-Jarilo-Project': '${PROJECT}' });

      const summary = () => {
        const call = calls.at(-1);
        const raw = call?.headers['x-jarilo-cwd'];
        return {
          url: call?.url,
          project: call?.headers['x-jarilo-project'],
          cwd: typeof raw === 'string' ? Buffer.from(raw, 'latin1').toString('utf8') : raw,
        };
      };
      let n = 0;
      const injected = async (home: string, payload: Record<string, unknown>, project = '') => {
        n += 1;
        await kit.runInjectHook('gateway', { session_id: `sessiondir-inject-${n}`, prompt: 'what is the plan', ...payload },
          { TMPDIR: tmp, HOME: home, JARILO_PROJECT: project });
        const args = (JSON.parse(calls.at(-1)?.body || '{}') as { params?: { arguments?: { project?: string } } }).params?.arguments;
        return { ...summary(), arg: args?.project };
      };
      const captured = async (home: string, payload: Record<string, unknown>, project = '') => {
        n += 1;
        const session = `sessiondir-capture-${n}`;
        await new Promise<void>((resolve) => {
          const child = spawn(process.execPath, [CAPTURE], {
            env: { ...process.env, ...kit.hookEnv(), HOME: home, TMPDIR: tmp, JARILO_PROJECT: project }, stdio: ['pipe', 'ignore', 'ignore'],
          });
          child.on('close', () => resolve());
          child.stdin.end(JSON.stringify({ session_id: session, transcript_path: transcript('choir'), ...payload }));
        });
        return { ...summary(), session };
      };

      const where = '/home/someone/Čakovec/example-open';
      const orders: Array<[string, string, string, string | undefined, string | undefined]> = [
        // what, registration, JARILO_PROJECT, the project sent, the directory sent
        ['no project header: the directory, and no name of the hook\'s own', unnamed, '', undefined, where],
        ['no project header, JARILO_PROJECT set: it overrides', unnamed, 'example-chosen', 'example-chosen', where],
        ['a project header: its value, and no directory', headed, '', 'example-header', undefined],
        ['a project header and JARILO_PROJECT: the header comes first', headed, 'example-chosen', 'example-header', undefined],
        ['a project header that is an unexpanded variable: not sent', variable, '', undefined, where],
      ];
      for (const [what, home, env, project, sentCwd] of orders) {
        const a = await injected(home, { cwd: where }, env);
        const b = await captured(home, { cwd: where }, env);
        kit.assert(a.project === project && a.arg === project && a.cwd === sentCwd && b.project === project && b.cwd === sentCwd,
          `both hooks, ${what} (${JSON.stringify([a.project, a.arg, a.cwd, b.project, b.cwd])})`);
        kit.assert(a.url === '/mcp' && b.url === `/ingest?session=${b.session}`,
          `and both drop the registration's cwd parameter from their own requests (${a.url} ${b.url})`);
      }
      const noCwd = await injected(unnamed, {});
      kit.assert(noCwd.url === '/mcp' && noCwd.cwd === undefined && noCwd.project === undefined,
        `a payload with no directory sends none, and never the registration's \${PWD} (${JSON.stringify(noCwd)})`);
    } finally {
      await new Promise<void>((resolve) => stub.close(() => resolve()));
    }
  } finally {
    if (gateway.exitCode === null) gateway.kill('SIGTERM');
    await exited;
    if (created.length) await db.delete({ points: created, wait: true });
  }

  // ── the client installer's advice ──
  const install = (name: string, headers: Record<string, string>, query = '') => {
    const home = join(dir, name);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { jarilo: {
      type: 'http', url: `http://127.0.0.1:9/mcp${query}`, headers: { Authorization: 'Bearer example-secret-token', ...headers },
    } } }));
    return spawnSync('bash', [INSTALLER], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env, ...kit.childEnv(), HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), JARILO_HOME: join(home, '.jarilo'),
        JARILO_OPERATOR_NAME: '',
      },
    });
  };
  const advice = (out: string) => out.split('\n').filter((line) => line.includes('X-Jarilo-Cwd'));
  const urlForm = "'<gateway-url>/mcp?cwd=${PWD}&end'";
  const neither = install('install-neither', {});
  const lines = advice(neither.stdout);
  kit.assert(neither.status === 0 && lines.length === 1 && lines[0].includes("--header 'X-Jarilo-Cwd: ${PWD}'")
    && lines[0].includes("'unknown'") && !(neither.stdout + neither.stderr).includes('example-secret-token'),
  `with neither header the installer says what follows and which header to add, without the token (${neither.status} ${JSON.stringify(lines)})`);
  kit.assert(lines.length === 1 && lines[0].indexOf(urlForm) > 0 && lines[0].indexOf(urlForm) < lines[0].indexOf('--header')
    && lines[0].includes('#') && lines[0].includes('cannot connect'),
  'it names the URL form first and the header as the alternative, each with its limit');
  const inUrl = install('install-url-form', {}, '?cwd=${PWD}&end');
  kit.assert(inUrl.status === 0 && advice(inUrl.stdout).length === 0,
    `a registration with cwd in its URL is accepted, and nothing is said (${inUrl.status} ${JSON.stringify(inUrl.stderr.slice(0, 120))})`);
  for (const [name, headers] of [
    ['a project header', { 'X-Jarilo-Project': 'example-header' }],
    ['the directory header', { 'x-jarilo-cwd': '${PWD}' }],
  ] as Array<[string, Record<string, string>]>) {
    const run = install(`install-${Object.keys(headers)[0]}`, headers);
    kit.assert(run.status === 0 && advice(run.stdout).length === 0,
      `with ${name} it says nothing of the kind (${run.status} ${JSON.stringify(advice(run.stdout))})`);
  }
}
