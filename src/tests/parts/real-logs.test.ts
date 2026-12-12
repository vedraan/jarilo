// A test run cannot write to the real log. A child given an environment object
// of its own inherits nothing, so every spawn says where its lines go: with
// kit.childEnv(), kit.hookEnv() or kit.gatewayEnv(). And every line of a run
// carries the run's tag, which is how assertRealHomeUntouched knows a leak
// whatever process wrote it.
//
// The child's HOME is a directory of this part's, so that a fall-back to
// $HOME/.jarilo is something this part can see, and never the real one.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestKit } from '../pipeline.test.js';

const LOGGER = new URL('../../../dist/logger.js', import.meta.url).href;

const CHILD = `
const { createLogger } = await import(${JSON.stringify(LOGGER)});
createLogger('real-logs').info('a line from a child');
process.stdout.write(JSON.stringify({ pid: process.pid, env: process.env }));
`;

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[real-logs] A child with an environment of its own still logs into the fixture, under the run\'s tag');
  const { assert } = kit;

  const home = join(kit.fixtureDir, 'real-logs-home');
  mkdirSync(home, { recursive: true });

  const run = (env: NodeJS.ProcessEnv) => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], {
      env, encoding: 'utf8', timeout: 60_000,
    });
    return JSON.parse(child.stdout || '{}') as { pid?: number; env?: Record<string, string> };
  };

  assert(process.env.JARILO_LOG_SOURCE === kit.LOG_TAG && /-[0-9a-f]{8}$/.test(kit.LOG_TAG),
    `the run's log source is a tag of its own (${kit.LOG_TAG})`);

  // Nothing of this process's environment but what the kit says.
  const bare = run({ PATH: process.env.PATH, HOME: home, ...kit.childEnv() });
  const line = readFileSync(kit.childEnv().JARILO_LOG, 'utf8').split('\n')
    .find((l) => l.includes(`[${kit.LOG_TAG}:${bare.pid}]`));
  assert(Boolean(line?.includes('a line from a child')),
    'its line is in the fixture log, under the run\'s tag and its own pid');
  assert(!existsSync(join(home, '.jarilo')), 'and it did not fall back to $HOME/.jarilo');
  assert(kit.childEnv().JARILO_HOME.startsWith(kit.fixtureDir) && kit.childEnv().JARILO_LOG.startsWith(kit.fixtureDir),
    'the home and the log it was given are inside the fixture');

  const hook = run({ PATH: process.env.PATH, HOME: home, ...kit.hookEnv() });
  assert(Boolean(hook.env?.TMPDIR?.startsWith(kit.fixtureDir)) && existsSync(hook.env!.TMPDIR),
    `a hook's temporary directory is inside the fixture (${hook.env?.TMPDIR})`);

  const saved = [process.env.JARILO_GATEWAY_TLS_CERT, process.env.JARILO_GATEWAY_TLS_KEY];
  process.env.JARILO_GATEWAY_TLS_CERT = '/nonexistent/operator-cert.pem';
  process.env.JARILO_GATEWAY_TLS_KEY = '/nonexistent/operator-key.pem';
  try {
    const gateway = run({ ...process.env, ...kit.gatewayEnv() });
    assert(gateway.env !== undefined && !('JARILO_GATEWAY_TLS_CERT' in gateway.env) && !('JARILO_GATEWAY_TLS_KEY' in gateway.env),
      'a gateway is started without the TLS files of whoever runs the suite');
  } finally {
    for (const [index, name] of ['JARILO_GATEWAY_TLS_CERT', 'JARILO_GATEWAY_TLS_KEY'].entries()) {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    }
  }
}
