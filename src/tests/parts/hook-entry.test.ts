// T82: local mode of the inject hook reaches the built code through one typed
// entry, dist/hooks/inject-local.js, and no longer loads the MCP SDK for a
// project name.
//
// The import graph is read from the built files, so `npm run build` comes first.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EMBEDDING_DIM } from '../../types/memory.js';
import type { TestKit } from '../pipeline.test.js';

const DIST = fileURLToPath(new URL('../../../dist', import.meta.url));
const HOOK = fileURLToPath(new URL('../../hooks/inject-context.mjs', import.meta.url));

/** What the hook calls on an injection, and then what tier 2 calls. */
const INJECTION_EXPORTS = ['projectForDirectory', 'loadContextModules', 'prepareStore', 'contextBundle'];
const ENTRY_EXPORTS = [...INJECTION_EXPORTS, 'embedText'];

const HEAVY = /^(@modelcontextprotocol\/|zod($|\/|-))/;

/**
 * Every built file reachable from `entry` through relative imports, and every
 * package any of them imports. With `dynamic` off, `import('…')` is not
 * followed: what is left is what loading the file alone loads.
 */
function importGraph(entry: string, dynamic = true) {
  const files = new Set<string>();
  const packages = new Set<string>();
  const missing: string[] = [];
  const statements = [
    /^\s*(?:import|export)\b[^'";]*?\bfrom\s*['"]([^'"]+)['"]/gm,
    /^\s*import\s*['"]([^'"]+)['"]/gm,
    ...(dynamic ? [/\bimport\(\s*['"]([^'"]+)['"]/g] : []),
  ];
  const visit = (file: string) => {
    const name = relative(DIST, file);
    if (files.has(name)) return;
    if (!existsSync(file)) { missing.push(name); return; }
    files.add(name);
    const source = readFileSync(file, 'utf8');
    for (const pattern of statements) {
      for (const match of source.matchAll(pattern)) {
        if (match[1].startsWith('.')) visit(join(dirname(file), match[1]));
        else packages.add(match[1]);
      }
    }
  };
  visit(join(DIST, entry));
  return { files, packages: [...packages], missing };
}

export default async function (kit: TestKit): Promise<void> {
  console.log('\n[hook-entry] One typed entry to the built code, and no MCP SDK on the way to it');

  const { assert } = kit;
  const base = join(kit.fixtureDir, 'hook-entry');
  const tmp = join(base, 'tmp');
  mkdirSync(tmp, { recursive: true });

  // ── the import graph ───────────────────────────────────────────────
  const graph = importGraph('hooks/inject-local.js');
  assert(['project.js', 'scope.js', 'memory/store.js', 'memory/inject.js', 'memory/embeddings.js']
    .every((f) => graph.files.has(f)) && graph.missing.length === 0,
  `the walk from the entry reaches what the hook runs on (${graph.files.size} files, missing: ${JSON.stringify(graph.missing)})`);
  const heavy = graph.packages.filter((p) => HEAVY.test(p));
  assert(heavy.length === 0, `no file reachable from the entry imports the MCP SDK or zod (${JSON.stringify(heavy)})`);
  assert(!graph.files.has('mcp/server-core.js'), 'and dist/mcp/server-core.js is not reachable from it');

  const control = importGraph('mcp/server-core.js');
  assert(control.packages.some((p) => p.startsWith('@modelcontextprotocol/')) && control.packages.includes('zod'),
    'control: the same walk from server-core does find the SDK and zod');

  const atLoad = importGraph('hooks/inject-local.js', false);
  assert(atLoad.files.has('project.js') && !atLoad.files.has('memory/store.js')
    && !atLoad.files.has('memory/inject.js') && !atLoad.files.has('memory/db.js'),
  `loading the entry alone loads no store client, so tier 2 pays for the embedder only (${JSON.stringify([...atLoad.files])})`);

  // ── the hook's side ────────────────────────────────────────────────
  const code = readFileSync(HOOK, 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\/?\*)/.test(line)).join('\n');
  const paths = [...code.matchAll(/['"`]([^'"`\n]*\.js)['"`]/g)].map((m) => m[1]);
  assert(JSON.stringify(paths) === '["inject-local.js"]' && code.includes("join(distDir(), 'hooks', 'inject-local.js')")
    && (code.match(/\bimport\(/g) ?? []).length === 1,
  `the hook names one path under dist and has one dynamic import (${JSON.stringify(paths)})`);

  // ── the entry, the stand-in, and the move ──────────────────────────
  const real = await import(pathToFileURL(join(DIST, 'hooks', 'inject-local.js')).href) as Record<string, unknown>;
  assert(JSON.stringify(Object.keys(real).sort()) === JSON.stringify([...ENTRY_EXPORTS].sort())
    && ENTRY_EXPORTS.every((name) => typeof real[name] === 'function'),
  `the built entry exports the five operations and nothing else (${JSON.stringify(Object.keys(real))})`);
  const full = kit.makeStubDist('stub-dist-entry-shape', 'ok', { embedBody: 'return [1];' });
  const stubbed = await import(pathToFileURL(join(full.dist, 'hooks', 'inject-local.js')).href) as Record<string, unknown>;
  // Importing the stand-in replaces global fetch, as it does in the hook's process.
  globalThis.fetch = realFetch;
  assert(JSON.stringify(Object.keys(stubbed).sort()) === JSON.stringify(Object.keys(real).sort()),
    'the stand-in the hook tests use exports the same names as the real entry');

  const vector = await (real.embedText as (text: string, mode: string) => Promise<number[]>)('an ordinary sentence', 'document');
  assert(Array.isArray(vector) && vector.length === EMBEDDING_DIM, `embedText reaches the real embedder (${vector.length} dimensions)`);

  const { projectNameFromPath: fromServer } = await import('../../mcp/server-core.js');
  const { projectNameFromPath: fromModule } = await import('../../project.js');
  assert(fromServer === fromModule, 'projectNameFromPath from server-core and from src/project.ts is one function');

  // ── a dist that lacks the entry, or part of it ─────────────────────
  let n = 0;
  const run = async (dist: string) => {
    const home = join(base, `home-${++n}`);
    mkdirSync(home, { recursive: true });
    const result = await kit.runInjectHook('local',
      { session_id: `hook-entry-${String(n).padStart(4, '0')}`, prompt: 'what was I doing', cwd: '/workspace/demo' },
      { TMPDIR: tmp, JARILO_HOME: home, JARILO_DIST: dist });
    const context = result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string : '';
    let audit = '';
    try { audit = readFileSync(join(home, 'pipeline.log'), 'utf8').trim(); } catch { /* no line written */ }
    return { ...result, context, audit };
  };
  const isBuildError = (r: { status: number | null; context: string; audit: string }) => r.status === 0
    && r.context.startsWith('[Jarilo memory unavailable — build error.') && r.context.includes('npm run build')
    && / inject status=failed category="build error" .* stage=import$/.test(r.audit);

  const noEntry = kit.makeStubDist('stub-dist-entry-missing', 'ok');
  rmSync(join(noEntry.dist, 'hooks', 'inject-local.js'));
  const missing = await run(noEntry.dist);
  assert(isBuildError(missing) && /cannot load .*ERR_MODULE_NOT_FOUND/.test(missing.stderr),
    `no entry file: the build error marker, at the import stage (got ${JSON.stringify(missing.context.slice(0, 90))})`);

  for (const name of INJECTION_EXPORTS) {
    const stub = kit.makeStubDist(`stub-dist-entry-no-${name}`, 'ok');
    const file = join(stub.dist, 'hooks', 'inject-local.js');
    const source = readFileSync(file, 'utf8');
    const without = source.replace(new RegExp(`export (async )?function ${name}\\(`), `$1function ${name}(`);
    writeFileSync(file, without);
    const result = await run(stub.dist);
    assert(without !== source && isBuildError(result) && result.stderr.includes(`does not export ${name}`)
      && !existsSync(stub.log),
    `without ${name}: the build error marker naming it, and nothing gathered (got ${JSON.stringify(result.stderr.slice(0, 120))})`);
  }

  // The built entry itself, over a module left from an older build.
  const old = join(base, 'dist-old-module');
  for (const dir of ['hooks', 'memory']) mkdirSync(join(old, dir), { recursive: true });
  writeFileSync(join(old, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(old, 'hooks', 'inject-local.js'), readFileSync(join(DIST, 'hooks', 'inject-local.js'), 'utf8'));
  writeFileSync(join(old, 'project.js'), 'export function projectNameFromPath() { return "p"; }\n');
  writeFileSync(join(old, 'memory', 'store.js'), 'export async function ensureCollection() {}\n');
  writeFileSync(join(old, 'memory', 'inject.js'), 'export async function buildContextWindow() { return "OLD"; }\n');
  const outdated = await run(old);
  assert(isBuildError(outdated) && outdated.stderr.includes('does not export buildContextBundle'),
    `an older module under the entry is a build error too (got ${JSON.stringify(outdated.context.slice(0, 90))})`);

  // ── the real hook against the real dist ────────────────────────────
  const injected = await run('');
  assert(injected.status === 0 && injected.context.startsWith('[Jarilo memory — compact view auto-injected')
    && / inject status=ok .* t_import=\d+ t_store=\d+ t_embed=\d+ t_gather=\d+$/.test(injected.audit),
  `the real hook on the real dist injects a context and times all four stages (${injected.stderr.slice(0, 160)} ${injected.audit.slice(-80)})`);
}

/** Taken before any stand-in is imported. */
const realFetch = globalThis.fetch;
