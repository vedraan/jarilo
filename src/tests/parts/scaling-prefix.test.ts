// The scaling suite keeps its Redis keys outside the live namespace. It is read
// here and not run: what is checked is the line that names the prefix.

import { readFileSync } from 'node:fs';
import type { TestKit } from '../pipeline.test.js';

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[scaling-prefix] The scaling suite\'s Redis keys are not inside the live prefix');
  const { assert } = kit;

  const source = readFileSync(new URL('../scaling.test.ts', import.meta.url).pathname, 'utf8');
  const expression = /^const TEST_REDIS_PREFIX = (.+);$/m.exec(source)?.[1] ?? "''";
  const prefix = new Function('SUFFIX', `return ${expression};`) as (suffix: string) => string;

  assert(prefix('') === 'jarilo-scaletest' && prefix('abc') === 'jarilo-scaletest-abc',
    `it is jarilo-scaletest, with the run's suffix when there is one (${prefix('')}, ${prefix('abc')})`);
  assert(!`${prefix('')}:`.startsWith('jarilo:') && !`${prefix('abc')}:`.startsWith('jarilo:'),
    'so no key under it begins with the live jarilo:');
}
