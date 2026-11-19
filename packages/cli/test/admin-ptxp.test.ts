// `pt admin ptxp list|enable|disable` (src/commands/box/admin.ts): the real CLI
// against a stand-in control plane. The admin token comes only from
// PT_ADMIN_TOKEN and is never printed; the user's own key is never used; an
// org that is not internal needs --external; the operator is named for the
// audit row; enabling says how a member starts.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ADMIN = 'admintok-ptxp-cli-test-0123456789';
const USER_KEY = 'pt_live_ptxpadmincli_userkey';
type Seen = { method: string; path: string; auth: string | null; operator: string | null; body: any };
let seen: Seen[] = [];
let server: ReturnType<typeof Bun.serve>;
let dir = '';
const org = (o: Record<string, unknown> = {}) => ({ id: 'org_k', name: 'Kortix', slug: 'kortix', created_at: '2026-01-02T03:04:05.000Z', members: 4, internal: true, ptxp: false, ...o });

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const text = await req.text();
      seen.push({ method: req.method, path: decodeURIComponent(u.pathname), auth: req.headers.get('authorization'), operator: req.headers.get('x-pt-operator'), body: text ? JSON.parse(text) : undefined });
      if (req.headers.get('authorization') !== `Bearer ${ADMIN}`) return Response.json({ error: 'admin or confined machine credential required' }, { status: 403 });
      const ref = decodeURIComponent(u.pathname.split('/').pop() ?? '');
      if (req.method === 'GET' && u.pathname === '/internal/admin/ptxp/orgs') {
        return Response.json({ default_enabled: false, orgs: [org({ ptxp: true }), org({ id: 'org_x', name: 'Acme', slug: 'acme', internal: false, ptxp: true, members: 1 })] });
      }
      if (req.method === 'PUT' && ref === 'acme' && !JSON.parse(text || '{}').external) {
        return Response.json({ error: 'not internal', code: 'external_org', org: org({ id: 'org_x', name: 'Acme', internal: false }) }, { status: 409 });
      }
      if (req.method === 'PUT') return Response.json({ ok: true, changed: true, org: org({ ptxp: true, internal: ref !== 'acme' }) });
      if (req.method === 'DELETE') return Response.json({ ok: true, changed: ref !== 'org_off', org: org({ ptxp: false }) });
      return Response.json({ error: 'no such route' }, { status: 404 });
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => {
  seen = [];
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(join(tmpdir(), 'pt-admin-ptxp-'));
});

async function pt(args: string[], opts: { admin?: boolean } = {}) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '', HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'),
    PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PLATINUM_API_KEY: USER_KEY,
    PT_OPERATOR: 'ops@kortix.ai', NO_COLOR: '1',
  };
  if (opts.admin !== false) env.PT_ADMIN_TOKEN = ADMIN;
  const p = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'main.ts'), ...args], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(out + err).not.toContain(ADMIN);
  expect(out + err).not.toContain(USER_KEY);
  return { out, err, code };
}

test('list shows each enabled org with its internal/external status, using the admin token only', async () => {
  const r = await pt(['admin', 'ptxp', 'list']);
  expect(r.code).toBe(0);
  expect(r.out).toMatch(/org_k\s+Kortix\s+kortix\s+4\s+2026-01-02\s+internal/);
  expect(r.out).toMatch(/org_x\s+Acme\s+acme\s+1\s+2026-01-02\s+external/);
  expect(seen).toEqual([{ method: 'GET', path: '/internal/admin/ptxp/orgs', auth: `Bearer ${ADMIN}`, operator: null, body: undefined }]);
  const json = await pt(['admin', 'ptxp', 'list', '-o', 'json']);
  expect(JSON.parse(json.out).map((o: any) => [o.id, o.internal])).toEqual([['org_k', true], ['org_x', false]]);
});

test('enable by email sends one PUT, names the operator, and says how members start', async () => {
  const r = await pt(['admin', 'ptxp', 'enable', 'tester@kortix.ai']);
  expect(r.code).toBe(0);
  expect(seen).toEqual([{ method: 'PUT', path: '/internal/admin/ptxp/orgs/tester@kortix.ai', auth: `Bearer ${ADMIN}`, operator: 'ops@kortix.ai', body: {} }]);
  expect(r.out).toContain('PTXP on for Kortix (org_k, internal, 4 members)');
  expect(r.out).toContain('curl -fsSL -H "Authorization: Bearer $PLATINUM_API_KEY"');
  expect(r.out).toContain('/ptxp/install.sh | sh && ptxp');
});

test('an org that is not internal is refused with a hint, and changes only with --external --yes', async () => {
  const refused = await pt(['admin', 'ptxp', 'enable', 'acme']);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain('Acme (org_x) is not an internal org; PTXP is an internal beta, nothing changed');
  expect(refused.err).toContain('--external');
  expect(seen.map((s) => s.body)).toEqual([{}]);

  seen = [];
  // No terminal to ask in (stdin is not a TTY here): refused, nothing sent.
  const noTty = await pt(['admin', 'ptxp', 'enable', 'acme', '--external']);
  expect(noTty.code).toBe(1);
  expect(noTty.err).toContain('pass --yes');
  expect(seen).toEqual([]);

  const ok = await pt(['admin', 'ptxp', 'enable', 'acme', '--external', '--yes']);
  expect(ok.code).toBe(0);
  expect(seen.map((s) => [s.method, s.body])).toEqual([['PUT', { external: true }]]);
  expect(ok.err).toContain('external beta');
});

test('disable sends one DELETE and reports a no-op as such', async () => {
  const r = await pt(['admin', 'ptxp', 'disable', 'org_k']);
  expect(r.code).toBe(0);
  expect(seen.map((s) => [s.method, s.path, s.operator])).toEqual([['DELETE', '/internal/admin/ptxp/orgs/org_k', 'ops@kortix.ai']]);
  expect(r.out).toContain('PTXP off for Kortix');
  const again = await pt(['admin', 'ptxp', 'disable', 'org_off']);
  expect(again.out).toContain('nothing changed');
});

test('without PT_ADMIN_TOKEN nothing is sent, and the user key is never tried', async () => {
  for (const args of [['list'], ['enable', 'org_k'], ['disable', 'org_k']]) {
    const r = await pt(['admin', 'ptxp', ...args], { admin: false });
    expect(r.code).toBe(1);
    expect(r.err).toContain('PT_ADMIN_TOKEN is not set');
  }
  expect(seen).toEqual([]);
});

test('a refused admin token surfaces the server error', async () => {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'main.ts'), 'admin', 'ptxp', 'list'], {
    env: { PATH: process.env.PATH ?? '', HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'), PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PT_ADMIN_TOKEN: 'wrong', NO_COLOR: '1' },
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  expect(code).toBe(1);
  expect(err).toContain('admin or confined machine credential required');
  expect(err).not.toContain('wrong');
});
