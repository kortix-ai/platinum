// /mcp?permissions= picks the tool groups of a hosted request, as --permissions does for `pt mcp start`. Without it
// the server's defaults apply (read, exec, write). browser_captcha_solve sits in the opt-in `solve` group, so a hosted
// client gets it only by asking. manage is not offered here, and a bad value is a 400 before any server is built.
import { expect, mock, test } from 'bun:test';

const builtWith: unknown[] = [];
mock.module('./auth', () => ({ authenticateRequest: async () => ({ orgId: 'org_mcp', userId: 'u', role: 'owner' }) }));
mock.module('./dashboardOrigins', () => ({ isDashboardOrigin: () => true }));
mock.module('./sandboxProxy', () => ({ matchSandboxHost: () => null }));
mock.module('./mcpTransport', () => ({ newMcpTransport: () => ({ handleRequest: async () => new Response('{}', { status: 200 }) }) }));
mock.module('../../../packages/mcp/src/server.ts', () => ({
  buildServer: (_client: unknown, opts: { permissions?: unknown }) => { builtWith.push(opts.permissions); return { connect: async () => {} }; },
  mcpFetch: () => fetch,
  Platinum: class { constructor(_: unknown) {} },
  BrowserPool: class { constructor(_: unknown) {} },
}));
const { handleMcpHttp } = await import('./mcpHttp');

const post = (query = '') => handleMcpHttp(new Request(`https://api.platinum.dev/mcp${query}`, {
  method: 'POST',
  headers: { authorization: 'Bearer pt_live_test', accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
  body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
}));

test('no ?permissions= builds the server with its default groups', async () => {
  builtWith.length = 0;
  expect((await post()).status).toBe(200);
  expect(builtWith).toEqual([undefined]);
});

test('?permissions=read,exec,write,solve opts the request into the solve group', async () => {
  builtWith.length = 0;
  expect((await post('?permissions=read,exec,write,solve')).status).toBe(200);
  expect((await post('?permissions=%20Read%20,exec,exec')).status).toBe(200);
  expect(builtWith).toEqual([['read', 'exec', 'write', 'solve'], ['read', 'exec']]);
});

test('manage, an unknown group or an empty value is a 400 and builds no server', async () => {
  builtWith.length = 0;
  for (const q of ['?permissions=read,manage', '?permissions=root', '?permissions=', '?permissions=,']) {
    const r = await post(q);
    expect(r.status).toBe(400);
    const b = await r.json() as { code: string; error: string };
    expect(b.code).toBe('invalid_permissions');
    expect(b.error).toContain('read, exec, write, solve');
  }
  expect(builtWith).toEqual([]);
});
