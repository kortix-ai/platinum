// Platinum MCP server — stdio entry point.
//
// This is the transport shell around buildServer() (src/server.ts) for
// env-configured use (npx / raw bun). The first-party path is `pt mcp start`,
// which builds the same server with credentials from the OS keychain.
//
//   PT_API_URL=https://api.platinum.dev PT_TOKEN=pt_live_… bun packages/mcp/index.ts

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Platinum } from '@platinum-dev/sdk';
import { buildServer, mcpFetch, VERSION, DEFAULT_PERMISSIONS, type BuildServerOpts } from './src/server.js';
import { serverOptionsFromEnv } from './src/envOptions.js';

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

// PT_MCP_PERMISSIONS, PT_MCP_CONFINE_SANDBOX, PT_MCP_SANDBOX and
// PT_MCP_ALLOW_PUBLIC_EXPOSE, as `pt mcp start` reads them. Parsed before
// connect: a bad value must stop the server, never start it unconfined.
let opts: BuildServerOpts;
try {
  opts = serverOptionsFromEnv(process.env);
} catch (e) {
  console.error(`[platinum-mcp] ${(e as Error).message} — refusing to start.`);
  process.exit(2);
}

// mcpFetch tags every control-plane call (user-agent: pt-mcp/<version>) so
// agent-driven actions are attributable in the audit log.
const client = new Platinum({ apiUrl: API, token: TOKEN, fetch: mcpFetch() });
const server = buildServer(client, opts);
await server.connect(new StdioServerTransport());
// stdout is the JSON-RPC channel — all logging goes to stderr.
const scope = opts.confinedSandboxId ? ` · confined=${opts.confinedSandboxId}`
  : (opts.pinnedSandboxId ? ` · pin=${opts.pinnedSandboxId}` : '');
process.stderr.write(`[platinum-mcp] ready · API=${API} · v${VERSION} · tools=${(opts.permissions ?? DEFAULT_PERMISSIONS).join(',')}${scope}\n`);
