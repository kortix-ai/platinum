// Platinum MCP server — stdio entry point.
//
// This is the transport shell around buildServer() (src/server.ts) for
// env-configured use (npx / raw bun). The first-party path is `pt mcp start`,
// which builds the same server with credentials from the OS keychain.
//
//   PT_API_URL=https://api.platinum.dev PT_TOKEN=pt_live_… bun packages/mcp/index.ts

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Platinum } from '@platinum-dev/sdk';
import { buildServer, mcpFetch, VERSION } from './src/server.js';

const API = process.env.PLATINUM_API_URL || process.env.PT_API_URL || 'https://api.platinum.dev';
const TOKEN = process.env.PT_TOKEN;
if (!TOKEN) {
  // Fail loud, not silent. A hardcoded dev fallback in an MCP server that ends
  // up in a user's agent config could quietly authenticate against a
  // production cluster if the operator forgot to rotate the dev token.
  console.error('[platinum-mcp] PT_TOKEN env var is required — refusing to start.');
  console.error('[platinum-mcp] Run `pt login` then `pt mcp start` (reads the saved credentials file), or mint a key in the dashboard and set PT_TOKEN.');
  process.exit(2);
}

// mcpFetch tags every control-plane call (user-agent: pt-mcp/<version>) so
// agent-driven actions are attributable in the audit log.
const client = new Platinum({ apiUrl: API, token: TOKEN, fetch: mcpFetch() });
const server = buildServer(client);
await server.connect(new StdioServerTransport());
// stdout is the JSON-RPC channel — all logging goes to stderr.
process.stderr.write(`[platinum-mcp] ready · API=${API} · v${VERSION}\n`);
