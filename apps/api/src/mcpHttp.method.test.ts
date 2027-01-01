// /mcp is stateless: only POST carries JSON-RPC. A GET opened the transport's standalone SSE stream, which nothing
// wrote to or closed, each holding a whole server + transport + client (~733 KB).
import { expect, mock, test } from 'bun:test';

let built = 0;
let handled = 0;
let authed: unknown = { orgId: 'org_mcp', userId: 'u', role: 'owner' };
mock.module('./auth', () => ({ authenticateRequest: async () => authed }));
mock.module('./dashboardOrigins', () => ({ isDashboardOrigin: () => true }));
mock.module('./sandboxProxy', () => ({ matchSandboxHost: () => null }));
mock.module('./mcpTransport', () => ({ newMcpTransport: () => ({ handleRequest: async () => { handled++; return new Response('{}', { status: 200 }); } }) }));
mock.module('../../../packages/mcp/src/server.ts', () => ({
  buildServer: () => { built++; return { connect: async () => {} }; },
  mcpFetch: () => fetch,
  Platinum: class { constructor(_: unknown) {} },
  BrowserPool: class { constructor(_: unknown) {} },
}));
const { handleMcpHttp } = await import('./mcpHttp');

const req = (method: string, auth = true) => new Request('https://api.platinum.dev/mcp', {
  method, headers: { ...(auth ? { authorization: 'Bearer pt_live_test' } : {}), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
  body: method === 'POST' ? '{"jsonrpc":"2.0","id":1,"method":"ping"}' : undefined,
});

test('GET and DELETE are 405 with Allow: POST, and build no server', async () => {
  for (const m of ['GET', 'DELETE']) {
    const r = await handleMcpHttp(req(m));
    expect(r.status).toBe(405);
    expect(r.headers.get('allow')).toBe('POST');
  }
  expect(built).toBe(0);
  expect(handled).toBe(0);
});

test('POST still reaches the transport', async () => {
  const r = await handleMcpHttp(req('POST'));
  expect(r.status).toBe(200);
  expect(built).toBe(1);
  expect(handled).toBe(1);
});

test('an unauthenticated GET still gets the 401 that points at the OAuth metadata', async () => {
  authed = null;
  const r = await handleMcpHttp(req('GET', false));
  expect(r.status).toBe(401);
  expect(r.headers.get('www-authenticate') ?? '').toContain('resource_metadata=');
  authed = { orgId: 'org_mcp', userId: 'u', role: 'owner' };
});

test('the 401 challenge names the scopes to request, offline_access included', async () => {
  authed = null;
  const r = await handleMcpHttp(req('POST', false));
  expect(r.status).toBe(401);
  const challenge = r.headers.get('www-authenticate') ?? '';
  const scope = /scope="([^"]*)"/.exec(challenge)?.[1]?.split(' ') ?? [];
  expect(scope).toContain('offline_access');
  expect(scope).toContain('sandboxes:write');
  expect(challenge).toContain('resource_metadata="https://api.platinum.dev/.well-known/oauth-protected-resource/mcp"');
  authed = { orgId: 'org_mcp', userId: 'u', role: 'owner' };
});

test("an unauthenticated request for the apps toolset is challenged for the apps scopes too", async () => {
  authed = null;
  const r = await handleMcpHttp(new Request('https://api.platinum.dev/mcp?toolsets=apps&permissions=read', {
    method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, body: '{}',
  }));
  expect(r.status).toBe(401);
  const scope = /scope="([^"]*)"/.exec(r.headers.get('www-authenticate') ?? '')?.[1]?.split(' ') ?? [];
  expect(scope).toContain('offline_access');
  expect(scope).toContain('apps:read');
  expect(scope).not.toContain('apps:write');
  authed = { orgId: 'org_mcp', userId: 'u', role: 'owner' };
});
