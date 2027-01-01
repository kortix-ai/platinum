// The MCP tools call the control plane that served /mcp, never the hosted API: a self-hosted control plane runs
// with PT_PRODUCTION=1 too. PT_PUBLIC_API_URL wins; unset, production uses https://<Host>, dev the request origin.
import { afterEach, expect, mock, test } from 'bun:test';

const apiUrls: string[] = [];
mock.module('./auth', () => ({ authenticateRequest: async () => ({ orgId: 'org_mcp', userId: 'u', role: 'owner' }) }));
mock.module('./dashboardOrigins', () => ({ isDashboardOrigin: () => true }));
mock.module('./sandboxProxy', () => ({ matchSandboxHost: () => null }));
mock.module('./mcpTransport', () => ({ newMcpTransport: () => ({ handleRequest: async () => new Response('{}', { status: 200 }) }) }));
mock.module('../../../packages/mcp/src/server.ts', () => ({
  buildServer: () => ({ connect: async () => {} }),
  mcpFetch: () => fetch,
  Platinum: class { constructor(o: { apiUrl: string }) { apiUrls.push(o.apiUrl); } },
  BrowserPool: class { constructor(_: unknown) {} },
}));
const { handleMcpHttp } = await import('./mcpHttp');

const saved = { prod: process.env.PT_PRODUCTION, url: process.env.PT_PUBLIC_API_URL };
afterEach(() => {
  for (const [k, v] of [['PT_PRODUCTION', saved.prod], ['PT_PUBLIC_API_URL', saved.url]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

async function apiUrlFor(url: string, env: { prod?: string; publicUrl?: string }): Promise<string> {
  if (env.prod === undefined) delete process.env.PT_PRODUCTION; else process.env.PT_PRODUCTION = env.prod;
  if (env.publicUrl === undefined) delete process.env.PT_PUBLIC_API_URL; else process.env.PT_PUBLIC_API_URL = env.publicUrl;
  apiUrls.length = 0;
  const r = await handleMcpHttp(new Request(url, {
    method: 'POST',
    headers: { authorization: 'Bearer pt_live_test', accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  }));
  expect(r.status).toBe(200);
  return apiUrls[0]!;
}

test('a self-hosted production control plane calls itself, not the hosted API', async () => {
  expect(await apiUrlFor('http://api.example.com/mcp', { prod: '1' })).toBe('https://api.example.com');
  expect(await apiUrlFor('http://api.example.com/mcp', { prod: '1', publicUrl: 'https://api.example.com' })).toBe('https://api.example.com');
});

test('hosted production keeps its configured URL', async () => {
  expect(await apiUrlFor('http://api.platinum.dev/mcp', { prod: '1', publicUrl: 'https://api.platinum.dev' })).toBe('https://api.platinum.dev');
});

test('dev with no URL configured uses the request origin', async () => {
  expect(await apiUrlFor('http://localhost:3000/mcp', {})).toBe('http://localhost:3000');
});
