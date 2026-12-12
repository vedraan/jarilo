// ─── File Logger ────────────────────────────────────────────────────
// Simple append-only file logger. All output goes to a single log file
// (default: ~/.jarilo/jarilo.log). No external logging dependencies.
//
// Format:  {ISO-8601} [{LEVEL}] [{module}] [pid:{N}] {message} {JSON data}
// Example: 2026-03-23T20:34:42.541Z [INFO ] [store] [pid:39690] memory stored {"id":"..."}
//
// The PID field disambiguates log lines when the MCP host accidentally
// spawns multiple server processes (which we've observed in practice).
//
// Configuration via env vars:
//   JARILO_LOG       — log file path (default: ~/.jarilo/jarilo.log)
//   JARILO_LOG_LEVEL — minimum level to write: debug|info|warn|error (default: info)

import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

type Level = 'debug' | 'info' | 'warn' | 'error';

/** Numeric rank for level comparison. Higher = more severe. */
const LEVEL_RANK: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

const LOG_FILE = process.env.JARILO_LOG ?? `${process.env.HOME}/.jarilo/jarilo.log`;
const MIN_LEVEL: Level = (process.env.JARILO_LOG_LEVEL as Level) ?? 'info';

/** Ensure the log directory exists (once per process). */
let dirEnsured = false;

function ensureDir() {
  if (dirEnsured) return;
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
  } catch {
    // Already exists — ignore
  }
  // The log quotes memory content, and on a gateway that is several people's.
  // Once per process: a log created before this mode was set is brought into
  // line, and one that does not exist yet is created with it below.
  try {
    chmodSync(LOG_FILE, 0o600);
  } catch {
    // Not there yet, or not ours to change.
  }
  dirEnsured = true;
}

/**
 * Process source tag. Set via JARILO_LOG_SOURCE env var to distinguish
 * MCP server logs from test runner logs in the same log file.
 * Default: 'mcp'. Tests should set JARILO_LOG_SOURCE=test.
 */
const SOURCE = process.env.JARILO_LOG_SOURCE ?? 'mcp';

/**
 * Write a single log line to the file. Synchronous to avoid interleaving
 * in multi-line scenarios. If the write fails (permissions, disk full),
 * it's silently swallowed — we never crash the MCP server over a log write.
 */
function write(level: Level, module: string, msg: string, data?: unknown) {
  if (LEVEL_RANK[level] < LEVEL_RANK[MIN_LEVEL]) return;

  ensureDir();
  const ts = new Date().toISOString();
  const prefix = `${ts} [${level.toUpperCase().padEnd(5)}] [${module}] [${SOURCE}:${process.pid}]`;
  let line = `${prefix} ${msg}`;
  if (data !== undefined) {
    line += ' ' + JSON.stringify(data);
  }
  line += '\n';

  try {
    appendFileSync(LOG_FILE, line, { mode: 0o600 });
  } catch {
    // If we can't write logs, don't crash the server
  }
}

/**
 * Create a logger scoped to a module name.
 * Usage: const log = createLogger('store');
 *        log.info('memory stored', { id, tier });
 */
export function createLogger(module: string) {
  return {
    debug: (msg: string, data?: unknown) => write('debug', module, msg, data),
    info:  (msg: string, data?: unknown) => write('info',  module, msg, data),
    warn:  (msg: string, data?: unknown) => write('warn',  module, msg, data),
    error: (msg: string, data?: unknown) => write('error', module, msg, data),
  };
}
