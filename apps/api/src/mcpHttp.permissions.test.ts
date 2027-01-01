// /mcp?permissions= picks the tool groups of a hosted request, as --permissions does for `pt mcp start`. Without it
// the server's defaults apply (read, exec, write). browser_captcha_solve sits in the opt-in `solve` group and the
// create/delete tools in `manage`, so a hosted client gets them only by asking. A bad value is a 400 before any
// server is built. /mcp?toolsets= picks the product areas the same way; without it the server's DEFAULT_TOOLSETS
// register (every area but the opt-in apps), or only sandbox, volumes and runners for an org with the lean default
// on (flags.mcp_hosted_lean_default). The 401 challenge asks for the apps scopes only when the URL names apps.
import { expect, mock, test } from 'bun:test';

const builtWith: unknown[] = [];
const toolsetsWith: unknown[] = [];
let lean = false;
let browsers = false;
mock.module('./config', () => ({
  mcpHostedLeanDefaultEnabled: (orgId: string) => lean && orgId === 'org_mcp',
  browsersEnabled: (orgId: string) => browsers && orgId === 'org_mcp',
}));
mock.module('./auth', () => ({ authenticateRequest: async () => ({ orgId: 'org_mcp', userId: 'u', role: 'owner' }) }));
mock.module('./dashboardOrigins', () => ({ isDashboardOrigin: () => true }));
mock.module('./sandboxProxy', () => ({ matchSandboxHost: () => null }));
mock.module('./mcpTransport', () => ({ newMcpTransport: () => ({ handleRequest: async () => new Response('{}', { status: 200 }) }) }));
mock.module('../../../packages/mcp/src/server.ts', () => ({
  buildServer: (_client: unknown, opts: { permissions?: unknown; toolsets?: unknown }) => {
    builtWith.push(opts.permissions); toolsetsWith.push(opts.toolsets); return { connect: async () => {} };
  },
  mcpFetch: () => fetch,
  Platinum: class { constructor(_: unknown) {} },
  BrowserPool: class { constructor(_: unknown) {} },
}));
const { handleMcpHttp, mcpChallenge } = await import('./mcpHttp');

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

test('?permissions=...,manage opts the request into the manage group', async () => {
  builtWith.length = 0;
  expect((await post('?permissions=read,exec,write,manage')).status).toBe(200);
  expect(builtWith).toEqual([['read', 'exec', 'write', 'manage']]);
});

test('an unknown group or an empty value is a 400 and builds no server', async () => {
  builtWith.length = 0;
  for (const q of ['?permissions=root', '?permissions=', '?permissions=,']) {
    const r = await post(q);
    expect(r.status).toBe(400);
    const b = await r.json() as { code: string; error: string };
    expect(b.code).toBe('invalid_permissions');
    expect(b.error).toContain('read, exec, write, manage, solve');
  }
  expect(builtWith).toEqual([]);
});

test('without ?toolsets= the default areas register, or the lean set when the org has the lean default', async () => {
  toolsetsWith.length = 0;
  lean = false;
  expect((await post()).status).toBe(200);
  lean = true;
  expect((await post()).status).toBe(200);
  // An org with browsers keeps the browser tools in its lean default.
  browsers = true;
  expect((await post()).status).toBe(200);
  lean = false; browsers = false;
  expect(toolsetsWith).toEqual([undefined, ['sandbox', 'volumes', 'runners'], ['sandbox', 'volumes', 'runners', 'browser']]);
});

test('a combination that registers no tool is a 400 that says so', async () => {
  builtWith.length = 0;
  for (const q of ['?permissions=write&toolsets=runners', '?permissions=exec&toolsets=secrets', '?permissions=solve&toolsets=sandbox']) {
    const r = await post(q);
    expect(r.status).toBe(400);
    expect((await r.json() as { code: string }).code).toBe('no_tools');
  }
  expect(builtWith).toEqual([]);
  expect((await post('?permissions=read&toolsets=secrets')).status).toBe(200);
});

test('?toolsets= picks areas, all restores every one, and it wins over the lean default', async () => {
  toolsetsWith.length = 0;
  lean = true;
  expect((await post('?toolsets=sandbox,browser')).status).toBe(200);
  expect((await post('?toolsets=all')).status).toBe(200);
  expect((await post('?toolsets=%20Volumes%20,volumes&permissions=read')).status).toBe(200);
  lean = false;
  expect(toolsetsWith).toEqual([['sandbox', 'browser'], ['sandbox', 'volumes', 'browser', 'runners', 'secrets', 'apps'], ['volumes']]);
});

test('an unknown toolset or an empty value is a 400 and builds no server', async () => {
  builtWith.length = 0;
  for (const q of ['?toolsets=shell', '?toolsets=', '?toolsets=all,browser']) {
    const r = await post(q);
    expect(r.status).toBe(400);
    const b = await r.json() as { code: string; error: string };
    expect(b.code).toBe('invalid_toolsets');
    expect(b.error).toContain('sandbox, volumes, browser, runners, secrets');
  }
  expect(builtWith).toEqual([]);
});

test('the 401 challenge asks for the apps scopes only when the URL names the apps toolset', () => {
  const scope = (q: string) => /scope="([^"]*)"/.exec(mcpChallenge(new URL(`https://api.platinum.dev/mcp${q}`)))![1]!.split(' ');
  const base = /scope="([^"]*)"/.exec(mcpChallenge())![1]!.split(' ');
  expect(base).toContain('offline_access');
  expect(base.some((s) => s.startsWith('apps:'))).toBe(false);
  for (const q of ['', '?toolsets=sandbox,volumes', '?permissions=read,exec,write,manage', '?toolsets=apps,shell', '?toolsets=apps&permissions=root']) {
    expect(scope(q)).toEqual(base);
  }
  expect(scope('?toolsets=apps')).toEqual([...base, 'apps:read', 'apps:write']);
  expect(scope('?toolsets=all&permissions=read,exec,write,manage')).toEqual([...base, 'apps:read', 'apps:write']);
  expect(scope('?toolsets=sandbox,apps&permissions=read')).toEqual([...base, 'apps:read']);
  expect(scope('?toolsets=apps&permissions=read,exec')).toEqual([...base, 'apps:read', 'apps:write']);
  expect(scope('?toolsets=apps&permissions=manage')).toEqual([...base, 'apps:read', 'apps:write']);
});
