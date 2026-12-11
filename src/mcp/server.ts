// ─── MCP Server (stdio entry) ───────────────────────────────────────
// What Claude Code spawns: a child process speaking MCP over stdin/stdout.
// Tool registration lives in server-core.ts, shared with the HTTP gateway.
//
// Each MCP client (CLI, extension) gets its own server process with its own
// stdio pipes — no singleton enforcement needed.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './server-core.js';
import { createLogger } from '../logger.js';

const log = createLogger('mcp');

async function main() {
  log.info('starting Jarilo MCP server', { pid: process.pid });

  const server = buildServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info('server connected via stdio', { pid: process.pid });
}

main().catch((err) => {
  log.error('fatal error', err instanceof Error ? err.message : err);
  process.exit(1);
});
