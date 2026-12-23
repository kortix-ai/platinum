// Offline tests for `pt org`. The HTTP calls go to a throwaway server this file
// starts, so `bun test` needs no control plane, no network and no credentials.
// The answers have the shapes of GET /v1/auth/orgs and GET /v1/auth/me
// (apps/api/src/api/auth.ts).
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

const pt = (...args: string[]) => ptEnv({}, ...args);
async function ptEnv(env: Record<string, string | undefined>, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, NO_COLOR: '1', PLATINUM_OUTPUT: '', ...env },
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

test('rename sends the name alone and says what it renamed', async () => {
  answers['PATCH /v1/auth/orgs/current'] = () => Response.json({ id: 'org_A', name: 'New\u001b Name', slug: 'acme-abc123', my_role: 'owner' });
  const r = await pt('org', 'rename', 'New Name');
  expect(r.code).toBe(0);
  expect(r.err).toContain('renamed org_A to New? Name');
  expect(bodies).toEqual([{ name: 'New Name' }]);
  const json = await pt('org', 'rename', 'New Name', '-o', 'json');
  expect(JSON.parse(json.out)).toMatchObject({ id: 'org_A', slug: 'acme-abc123', my_role: 'owner' });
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

test('a flag every command has may stand in front', async () => {
  const r = await pt('-o', 'json', 'org', 'current');
  expect(JSON.parse(r.out).id).toBe('org_A');
});

test('rename shows the API refusal and its code', async () => {
  answers['PATCH /v1/auth/orgs/current'] = () => Response.json({ error: 'owner/admin only', code: 'forbidden' }, { status: 403 });
  const r = await pt('org', 'rename', 'New Name');
  expect(r.code).toBe(1);
  expect(r.err).toContain('(403) owner/admin only [forbidden]');
});

const TOKEN = 'pt_live_abcdefgh_thesecretpart';
const MADE = { id: 'org_N', name: 'Side Project', slug: 'side-project-xyz789', my_role: 'owner' };
const KEY = { id: 'key_N', name: 'pt on box', prefix: 'pt_live_abcdefgh', token: TOKEN, scopes: ['*'], expiresAt: null };

/** A config directory of its own, with a stored key for `default` and no config.toml, as `pt auth oidc exchange` leaves it. */
async function withHome(fn: (env: Record<string, string | undefined>, dir: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'pt-org-'));
  const dir = join(home, 'platinum');
  await Bun.write(join(dir, 'credentials'), 'default = pt_live_old\n');
  try { await fn({ XDG_CONFIG_HOME: home, PLATINUM_API_KEY: undefined, PT_TOKEN: undefined, PLATINUM_PROFILE: undefined }, dir); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

test('create asks for no key unless told to, prints the id, and says how to use the organization', async () => {
  answers['POST /v1/auth/orgs'] = () => Response.json(MADE);
  const r = await pt('org', 'create', 'Side Project');
  expect(r.code).toBe(0);
  expect(r.out).toBe('org_N\n');
  expect(r.err).toContain('pt login --org org_N');
  expect(bodies).toEqual([{ name: 'Side Project' }]);
});

test('create --save-profile saves the key and never prints it, in any output, with --debug too', async () => {
  answers['POST /v1/auth/orgs'] = () => Response.json({ ...MADE, api_key: KEY });
  await withHome(async (env, dir) => {
    for (const [i, extra] of [['--debug'], ['-o', 'json', '--debug'], ['-o', 'yaml', '--debug']].entries()) {
      const r = await ptEnv(env, 'org', 'create', 'Side Project', '--save-profile', `side${i}`, ...extra);
      expect(r.code).toBe(0);
      expect(r.out + r.err).not.toContain('thesecretpart');
      if (i === 1) expect(JSON.parse(r.out)).toEqual({ ...MADE, profile: 'side1', key_id: 'key_N', expires_at: null, stored_in: join(dir, 'credentials') });
    }
    expect(bodies[0]).toEqual({ name: 'Side Project', api_key: { name: expect.stringMatching(/^pt on /) } });
    const creds = readFileSync(join(dir, 'credentials'), 'utf8');
    expect(creds).toContain(`side0 = ${TOKEN}\n`);
    expect(creds).toContain('default = pt_live_old\n');
    expect(statSync(join(dir, 'credentials')).mode & 0o777).toBe(0o600);
    // The new profile keeps the API it was made on, and is not what a plain `pt` uses from now on.
    const cfg = readFileSync(join(dir, 'config.toml'), 'utf8');
    expect(cfg).toContain('default_profile = "default"');
    expect(cfg).toContain(`api_url = "http://127.0.0.1:${server.port}"`);
  });
});

test('create: a taken profile, or a line that is not read whole, makes nothing', async () => {
  await withHome(async (env) => {
    const taken = await ptEnv(env, 'org', 'create', 'Side Project', '--save-profile', 'default');
    expect(taken.code).toBe(1);
    expect(taken.err).toContain('already has a key');
    for (const line of [
      ['Side Project', '--save-profile', 'a b'], ['Side Project', '--save-profile', 'a=b'], ['Side Project', '--save-profile', '__proto__'],
      ['Side Project', '--save-profile'], ['Side Project', '--save-profile='], ['Side Project', '--save-profile', 'a', '--save-profile', 'b'],
      ['Side Project', '--saveprofile', 'side'], ['Side Project', '-save-profile', 'side'], ['Side', 'Project'], [], ['Side Project', '-dry-run'],
      ['Side Project', '--save-profile', 'side', '-o', 'jsn'],
    ]) {
      const r = await ptEnv(env, 'org', 'create', ...line);
      expect({ line, code: r.code }).toEqual({ line, code: 1 });
    }
    expect(seen).toEqual([]);
  });
});

test('create --save-profile says what was made when the key is missing or cannot be saved', async () => {
  answers['POST /v1/auth/orgs'] = () => Response.json(MADE);   // an API from before api_key drops the field
  await withHome(async (env) => {
    const r = await ptEnv(env, 'org', 'create', 'Side Project', '--save-profile', 'side');
    expect(r.code).toBe(1);
    expect(r.err).toContain('created org_N, but this API gave no key for it');
    expect(r.err).toContain('pt login --org org_N --profile side');
  });
  answers['POST /v1/auth/orgs'] = () => Response.json({ ...MADE, api_key: KEY });
  const file = join(mkdtempSync(join(tmpdir(), 'pt-org-')), 'not-a-directory');
  writeFileSync(file, '');
  const r = await ptEnv({ XDG_CONFIG_HOME: file }, 'org', 'create', 'Side Project', '--save-profile', 'side');
  expect(r.code).toBe(1);
  expect(r.err).toContain('created org_N, but its key could not be saved');
  expect(r.out + r.err).not.toContain('thesecretpart');
});

test('create shows the API refusal and its code', async () => {
  answers['POST /v1/auth/orgs'] = () => Response.json({ error: 'You can have up to 3 organizations. Delete one to create another.', code: 'org_limit_reached' }, { status: 409 });
  const r = await pt('org', 'create', 'Side Project');
  expect(r.code).toBe(1);
  expect(r.err).toContain('(409) You can have up to 3 organizations');
  expect(r.err).toContain('[org_limit_reached]');
});
