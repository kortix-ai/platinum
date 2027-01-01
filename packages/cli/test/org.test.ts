// Offline tests for `pt org`. The HTTP calls go to a throwaway server this file
// starts, so `bun test` needs no control plane, no network and no credentials.
// The answers have the shapes of GET /v1/auth/orgs and GET /v1/auth/me
// (apps/api/src/api/auth.ts).
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');

const ORGS = [
  { id: 'org_A', name: 'Acme', slug: 'acme-abc123', metadata: null, my_role: 'owner', created_at: '2026-08-01T10:00:00.000Z' },
  { id: 'org_B', name: 'Evil\u001b]0;pwned\u0007', slug: 'evil-def456', metadata: null, my_role: 'member', created_at: '2026-09-02T10:00:00.000Z' },
];
const ME = {
  userId: 'usr_1', orgId: 'org_A', activeOrgId: 'org_A', role: 'org', orgRole: 'owner', apiKeyId: 'key_1',
  activeOrg: { id: 'org_A', name: 'Acme', slug: 'acme-abc123' },
};

let server: ReturnType<typeof Bun.serve>;
let answers: Record<string, () => Response>;
let seen: string[] = [];
let bodies: unknown[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const route = `${req.method} ${new URL(req.url).pathname}`;
      if (!route.includes(' /v1/')) return new Response(null, { status: 404 });
      seen.push(route);
      if (req.method !== 'GET') bodies.push(await req.json());
      return answers[route]?.() ?? Response.json({ error: 'no such route' }, { status: 404 });
    },
  });
});
afterAll(() => server?.stop(true));
beforeEach(() => {
  seen = [];
  bodies = [];
  answers = { 'GET /v1/auth/orgs': () => Response.json(ORGS), 'GET /v1/auth/me': () => Response.json(ME) };
});

async function pt(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, NO_COLOR: '1', NODE_ENV: '', PLATINUM_OUTPUT: '' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

test('list marks the organization the key acts in, and prints names terminal-safe', async () => {
  const r = await pt('org', 'list');
  expect(r.code).toBe(0);
  const lines = r.out.trimEnd().split('\n');
  expect(lines[0]).toMatch(/NAME\s+ID\s+SLUG\s+ROLE\s+CREATED/);
  expect(lines[1]).toMatch(/^\*\s+Acme\s+org_A\s+acme-abc123\s+owner\s+2026-08-01/);
  expect(lines[2]).toMatch(/^\s+Evil\?\]0;pwned\?\s+org_B\s+evil-def456\s+member/);
  expect(r.out).not.toMatch(/[\u001b\u0007]/);
});

test('list -o json is the API answer, in one request', async () => {
  const r = await pt('org', 'ls', '-o', 'json');
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toEqual(ORGS);
  expect(seen).toEqual(['GET /v1/auth/orgs']);
});

test('a key tied to no user gets an empty list and is told why', async () => {
  answers['GET /v1/auth/orgs'] = () => Response.json([]);
  answers['GET /v1/auth/me'] = () => Response.json({ ...ME, userId: null, orgRole: undefined });
  const r = await pt('org', 'list');
  expect(r.code).toBe(0);
  expect(r.out).toContain('(none)');
  expect(r.err).toContain('not tied to a user');
});

test('list with a scoped key shows the API refusal and its code', async () => {
  answers['GET /v1/auth/orgs'] = () => Response.json({ error: 'this API key is scoped to specific resources and cannot access /v1/auth/orgs', code: 'insufficient_scope' }, { status: 403 });
  const r = await pt('org', 'list');
  expect(r.code).toBe(1);
  expect(r.err).toContain('(403) this API key is scoped to specific resources');
  expect(r.err).toContain('[insufficient_scope]');
});

test('current shows id, name, slug and role, in every output', async () => {
  const want = { id: 'org_A', name: 'Acme', slug: 'acme-abc123', role: 'owner' };
  const json = await pt('org', 'current', '-o', 'json');
  expect(JSON.parse(json.out)).toEqual(want);
  const table = await pt('org', 'current');
  expect(table.out).toMatch(/name\s+Acme/);
  const yaml = await pt('org', 'current', '-o', 'yaml');
  expect(yaml.out).toBe('id: org_A\nname: Acme\nslug: acme-abc123\nrole: owner\n');
  expect(seen).toEqual(['GET /v1/auth/me', 'GET /v1/auth/me', 'GET /v1/auth/me']);
});

test('a line that is not read whole sends nothing', async () => {
  for (const line of [
    ['current', '--profiel', 'test'], ['current', 'oops'], ['current', '-debug'], ['current', '--profile'], ['current', '-o', 'jsn'],
    ['list', '--limit', '5'], ['ls', 'oops'], ['list', '-o', 'json', '-o', 'yaml'], ['--profile', 'test', 'current'], ['currant'],
  ]) {
    const r = await pt('org', ...line);
    expect({ line, code: r.code, out: r.out }).toEqual({ line, code: 1, out: '' });
  }
  expect(seen).toEqual([]);
});

test('a flag every command has may stand in front, and --help sends nothing', async () => {
  const r = await pt('-o', 'json', 'org', 'current');
  expect(JSON.parse(r.out).id).toBe('org_A');
  seen = [];
  expect((await pt('org', 'list', '--help')).code).toBe(0);
  expect(seen).toEqual([]);
});

test('rename sends the name alone, and says which organization was renamed: old name, new name and id', async () => {
  const renamed = { id: 'org_A', name: 'New\u001b Name', previous_name: 'Acme\u0007', slug: 'acme-abc123', my_role: 'owner' };
  answers['PATCH /v1/auth/orgs/current'] = () => Response.json(renamed);
  const r = await pt('org', 'rename', 'New Name');
  expect(r.code).toBe(0);
  expect(r.err).toContain('renamed "Acme?" to "New? Name" (org_A)');
  expect(seen).toEqual(['PATCH /v1/auth/orgs/current']);
  expect(bodies).toEqual([{ name: 'New Name' }]);
  expect(JSON.parse((await pt('org', 'rename', 'New Name', '-o', 'json')).out)).toEqual(renamed);
});

test('a name that starts with a dash goes after --, and the help says so', async () => {
  answers['PATCH /v1/auth/orgs/current'] = () => Response.json({ id: 'org_A', name: '-Acme', previous_name: 'Acme', slug: 'acme-abc123', my_role: 'owner' });
  for (const line of [['--', '-Acme'], ['-o', 'json', '--', '-Acme'], ['--', '--acme=x y']]) expect((await pt('org', 'rename', ...line)).code).toBe(0);
  expect(bodies).toEqual([{ name: '-Acme' }, { name: '-Acme' }, { name: '--acme=x y' }]);
  seen = [];
  expect((await pt('org', 'rename', '-Acme')).code).toBe(1);
  // citty prints no usage when NODE_ENV is test.
  for (const line of [['org', '--help'], ['org', 'rename', '--help']]) expect((await pt(...line)).out).toContain('pt org rename -- "-Name"');
  expect(seen).toEqual([]);
});

test('a rename line that is not read whole sends nothing', async () => {
  for (const line of [
    ['rename'], ['rename', ''], ['rename', 'New', 'Name'], ['rename', 'New Name', '-dry-run'], ['rename', 'New Name', '--dry-run'],
    ['rename', 'New Name', '--name', 'Other'], ['rename', 'New Name', '--quiet=no'], ['rename', 'New Name', '-o', 'jsn'],
    ['rename', 'New Name', '--profile'], ['rename', 'New Name', '-o', 'json', '-o', 'yaml'], ['--force', 'rename', 'New Name'],
  ]) {
    const r = await pt('org', ...line);
    expect({ line, code: r.code }).toEqual({ line, code: 1 });
  }
  expect(seen).toEqual([]);
});

test('rename shows the API refusal and its code', async () => {
  answers['PATCH /v1/auth/orgs/current'] = () => Response.json({ error: 'owner/admin only', code: 'forbidden' }, { status: 403 });
  const r = await pt('org', 'rename', 'New Name');
  expect(r.code).toBe(1);
  expect(r.err).toContain('(403) owner/admin only [forbidden]');
});
