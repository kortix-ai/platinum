// Offline tests for `pt org`. The HTTP calls go to a throwaway server this file
// starts, so `bun test` needs no control plane, no network and no credentials.
// The answers have the shapes of GET /v1/auth/orgs and GET /v1/auth/me
// (apps/api/src/api/auth.ts).
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
let idems: Array<string | null> = [];
let hold: (() => Promise<void>) | undefined;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const route = `${req.method} ${new URL(req.url).pathname}`;
      if (!route.includes(' /v1/')) return new Response(null, { status: 404 });
      seen.push(route);
      if (req.method !== 'GET') { bodies.push(await req.json()); idems.push(req.headers.get('idempotency-key')); await hold?.(); }
      return answers[route]?.() ?? Response.json({ error: 'no such route' }, { status: 404 });
    },
  });
});
afterAll(() => server?.stop(true));
beforeEach(() => {
  seen = [];
  bodies = [];
  idems = [];
  answers = { 'GET /v1/auth/orgs': () => Response.json(ORGS), 'GET /v1/auth/me': () => Response.json(ME) };
});

const pt = (...args: string[]) => ptEnv({}, ...args);
async function ptEnv(env: Record<string, string | undefined>, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, NO_COLOR: '1', NODE_ENV: '', PLATINUM_OUTPUT: '', ...env },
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

test('create --save-profile says what was made when the API gave no key, and makes nothing when no key can be stored', async () => {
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
  expect(r.err).toContain('the stored keys could not be read');
  expect(seen).toHaveLength(1);   // refused before a second organization was made
  expect(r.out + r.err).not.toContain('thesecretpart');
});

test('create: two at once with one new profile keep one key, and the other says which organization and key it made', async () => {
  let n = 0, arrived = 0;
  // Neither is answered before both have asked: both have found the profile free by then.
  answers['POST /v1/auth/orgs'] = () => { n++; return Response.json({ ...MADE, id: `org_${n}`, api_key: { ...KEY, id: `key_${n}`, token: `${TOKEN}${n}` } }); };
  const both = new Promise<void>((r) => { hold = async () => { if (++arrived === 2) r(); await both; }; });
  try {
    await withHome(async (env, dir) => {
      const rs = await Promise.all([1, 2].map(() => ptEnv(env, 'org', 'create', 'Side Project', '--save-profile', 'side')));
      expect(rs.map((r) => r.code).sort()).toEqual([0, 1]);
      const won = rs.find((r) => r.code === 0)!.out.trim(), lost = rs.find((r) => r.code === 1)!;
      expect(lost.err).toMatch(/created org_[12], but its key key_[12] could not be saved: profile "side" has a key by now/);
      expect(lost.err).not.toContain(`created ${won},`);
      const lines = readFileSync(join(dir, 'credentials'), 'utf8').split('\n').filter(Boolean);
      expect(lines).toEqual(['default = pt_live_old', `side = ${TOKEN}${won.slice(4)}`]);
      expect(readdirSync(dir).sort()).toEqual(['config.toml', 'credentials']);   // no lock and no part of a file left
    });
  } finally { hold = undefined; }
});

test('a stored key is never lost to another pt: writers wait for the lock, and one left behind is named', async () => {
  await withHome(async (env, dir) => {
    const auth = join(import.meta.dir, '..', 'src', 'auth.ts');
    const write = (code: string) => Bun.spawn([process.execPath, '-e', `const a = await import(${JSON.stringify(auth)}); ${code}`],
      { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
    const ps = Array.from({ length: 6 }, (_, i) => write(`for (let j = 0; j < 20; j++) a.setToken('p${i}-' + j, 'pt_live_x');`));
    expect(await Promise.all(ps.map((p) => p.exited))).toEqual(Array(6).fill(0));
    expect(readFileSync(join(dir, 'credentials'), 'utf8').split('\n').filter(Boolean)).toHaveLength(121);
    writeFileSync(join(dir, 'credentials.lock'), '');
    const stuck = write(`try { a.setToken('late', 'pt_live_x'); } catch (e) { console.log(e.message); }`);
    expect(await new Response(stuck.stdout).text()).toContain('credentials.lock');
    expect(readFileSync(join(dir, 'credentials'), 'utf8')).not.toContain('late');
  });
}, 30_000);

test('create: an answer that was lost names the key that finishes it, and a repeat makes the lost key known', async () => {
  answers['POST /v1/auth/orgs'] = () => new Response('<html>gateway</html>', { status: 504 });
  await withHome(async (env) => {
    const lost = await ptEnv(env, 'org', 'create', 'Side Project', '--save-profile', 'side');
    expect(lost.code).toBe(1);
    const sent = idems.at(-1)!;
    expect(lost.err).toContain(`--idempotency-key ${sent}`);
    answers['POST /v1/auth/orgs'] = () => Response.json({ ...MADE, api_key: { ...KEY, token: null } });
    const again = await ptEnv(env, 'org', 'create', 'Side Project', '--save-profile', 'side', '--idempotency-key', sent);
    expect(idems.at(-1)).toBe(sent);
    expect(again.code).toBe(1);
    expect(again.err).toContain('org_N was made by an earlier try');
    expect(again.err).toContain('pt key rm key_N --profile side');
    for (const bad of ['short', 'has a space']) expect((await ptEnv(env, 'org', 'create', 'Side Project', '--idempotency-key', bad)).err).toContain('8 to 128');
  });
});

test('create shows the API refusal and its code', async () => {
  answers['POST /v1/auth/orgs'] = () => Response.json({ error: 'You can have up to 3 organizations. Delete one to create another.', code: 'org_limit_reached' }, { status: 409 });
  const r = await pt('org', 'create', 'Side Project');
  expect(r.code).toBe(1);
  expect(r.err).toContain('(409) You can have up to 3 organizations');
  expect(r.err).toContain('[org_limit_reached]');
});
