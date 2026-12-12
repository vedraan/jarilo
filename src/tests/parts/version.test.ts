// A test part. pipeline.test.ts loads every file in this directory, in file-name
// order, the numbered ones first. After them come only its order-bound tests:
// doctor, backup, payload indexes, embed version.
//
//   - Use only what the kit gives you, plus imports from node: built-ins and from
//     ../../ (the code under test).
//   - Assume nothing about what is in the store: the parts before this one ran
//     first and left their records, and with JARILO_TEST_ONLY=<name> they did not
//     run at all. Use session ids, tags and texts that are your own.
//   - Leave nothing another part could trip over: no changed environment variable
//     left set, no server left listening, no private project left declared.
//   - Never drop a payload index and never recreate the collection.

import { readFileSync } from 'node:fs';
import type { TestKit } from '../pipeline.test.js';

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[version] One version: package.json has it, and the MCP server reports it');

  await kit.callTool('memory_pattern', { action: 'list' }); // ensures the client exists
  const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url).pathname, 'utf8')) as { version: string };
  const reported = (kit.mcpClient as unknown as { getServerVersion(): { name: string; version: string } | undefined }).getServerVersion();
  kit.assert(/^\d+\.\d+\.\d+$/.test(pkg.version) && pkg.version !== '0.1.0' && reported?.name === 'jarilo' && reported.version === pkg.version,
    `the MCP server reports the version written in package.json, and nothing else states one (${reported?.version} / ${pkg.version})`);
}
