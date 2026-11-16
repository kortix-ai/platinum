// PT_ADMIN_IP_ALLOWLIST holds every admin action, not only /internal/admin/*.
//
// makeAdminGate covered /internal/admin/* alone, while host and cache-node
// bootstrap tokens and host deletes (/v1/admin), the CAS sweep (/internal/gc),
// admin-role /v1 access and better-auth's /api/auth/admin/* (set-role,
// set-user-password, impersonate-user) answered a leaked admin credential from
// any address. Review 2026-11-16.
// Run: bun test src/adminGate.coverage.test.ts
import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

process.env.PT_ADMIN_IP_ALLOWLIST = '198.51.100.0/24,2001:db8::7';
const denied: string[] = [];
mock.module('./db/global', () => ({
  dbGlobal: { insert: () => ({ values: async (v: any) => { denied.push(v.resourceId); } }) },
}));
const { adminIpAllowed, adminIpGate, adminAllowlistEnabled } = await import('./adminGate');

const app = new Hono();
app.use('/api/auth/admin/*', adminIpGate());
app.post('/api/auth/admin/set-role', (c) => c.json({ ok: true }));
app.get('/v1/admin/hosts', (c) => (adminIpAllowed(c) ? c.json({ ok: true }) : c.text('forbidden', 403)));
const from = (ip: string) => ({ 'x-pt-peer-ip': ip });

test('an allowlisted address passes; any other is 403 and logged', async () => {
  expect(adminAllowlistEnabled()).toBe(true);
  expect((await app.request('/api/auth/admin/set-role', { method: 'POST', headers: from('198.51.100.20') })).status).toBe(200);
  expect((await app.request('/v1/admin/hosts', { headers: from('2001:db8::7') })).status).toBe(200);
  expect((await app.request('/api/auth/admin/set-role', { method: 'POST', headers: from('203.0.113.9') })).status).toBe(403);
  expect((await app.request('/v1/admin/hosts', { headers: from('203.0.113.9') })).status).toBe(403);
  await Bun.sleep(10);
  expect(denied).toEqual(['/api/auth/admin/set-role', '/v1/admin/hosts']);
});

test('server.ts asks it for every admin-role request and fronts better-auth\'s admin routes with it', async () => {
  const src = await Bun.file(new URL('./server.ts', import.meta.url)).text();
  const mw = src.slice(src.indexOf('const authMiddleware = async'), src.indexOf('// ── Better Auth mount'));
  expect(mw).toContain("if (auth.role === 'admin' && !adminIpAllowed(c)) return c.text('forbidden', 403);");
  expect(mw.indexOf("!adminIpAllowed(c)")).toBeLessThan(mw.indexOf("c.set('auth', auth);"));
  const gate = src.indexOf("app.use('/api/auth/admin/*', adminIpGate());");
  expect(gate).toBeGreaterThan(0);
  expect(gate).toBeLessThan(src.indexOf("app.all('/api/auth/*'"));
});

test('the paths that authenticate before Hono ask it too: the terminal WebSocket and the compat planes', async () => {
  const { adminIpAllowedFor } = await import('./adminGate');
  expect(adminIpAllowedFor(new Headers({ 'x-pt-peer-ip': '198.51.100.9' }), '/v1/sandboxes/sbx_x/terminal')).toBe(true);
  expect(adminIpAllowedFor(new Headers({ 'x-pt-peer-ip': '203.0.113.9' }), '/v1/sandboxes/sbx_x/terminal')).toBe(false);
  const src = await Bun.file(new URL('./server.ts', import.meta.url)).text();
  const term = src.slice(src.indexOf("// WS upgrades for terminal"), src.indexOf("srv.upgrade(req, { data: { sandboxId"));
  expect(term).toContain("auth.role === 'admin' && !adminIpAllowedFor(reqWithPeer.headers, url.pathname)");
  const compat = await Bun.file(new URL('./compat/core/auth.ts', import.meta.url)).text();
  expect(compat).toContain("auth?.role === 'admin' && !adminIpAllowedFor(req.headers, new URL(req.url).pathname)) return null;");
});
