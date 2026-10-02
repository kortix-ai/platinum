// `pt login --org`: the org reaches the authorize page, and a key for another
// org is refused BEFORE anything is stored.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliAuthUrl, orgLabel, orgMatches } from '../src/login-org';

test('the org is passed to /cli-auth as ?org=, encoded, next to callback/state/name', () => {
  const u = new URL(cliAuthUrl('https://platinum.dev/', 'http://127.0.0.1:5555/callback', 'abc', 'my-mac', 'Platinum CI'));
  expect(u.origin + u.pathname).toBe('https://platinum.dev/cli-auth');
  expect(u.searchParams.get('callback')).toBe('http://127.0.0.1:5555/callback');
  expect(u.searchParams.get('state')).toBe('abc');
  expect(u.searchParams.get('name')).toBe('my-mac');
  expect(u.searchParams.get('org')).toBe('Platinum CI');
});

test('no --org means no org param: the page keeps the session\'s active org', () => {
  const u = new URL(cliAuthUrl('https://platinum.dev', 'http://127.0.0.1:1/callback', 's', 'h'));
  expect(u.searchParams.has('org')).toBe(false);
  expect(new URL(cliAuthUrl('https://platinum.dev', 'http://127.0.0.1:1/callback', 's', 'h', '   ')).searchParams.has('org')).toBe(false);
});

const ME = { userId: 'u1', orgId: 'org_ci', activeOrg: { id: 'org_ci', name: 'Platinum CI', slug: 'platinum-ci-k30e4w' } };

test('a key matches --org by exact id, exact slug, or case-insensitive name', () => {
  expect(orgMatches(ME, 'org_ci')).toBe(true);
  expect(orgMatches(ME, 'platinum-ci-k30e4w')).toBe(true);
  expect(orgMatches(ME, 'platinum ci')).toBe(true);
  expect(orgMatches(ME, 'Platinum CI')).toBe(true);
  expect(orgMatches(ME, 'Vukasin Kubet\'s Workspace')).toBe(false);
  expect(orgMatches(ME, 'org_other')).toBe(false);
  expect(orgMatches({ orgId: 'org_x' }, 'org_x')).toBe(true);   // API-key /me with no activeOrg object
  expect(orgLabel(ME)).toBe('Platinum CI (org_ci)');
});

// performLogin end to end with a stubbed /v1/auth/me and a throwaway config dir.
let dir = '';
const realFetch = globalThis.fetch;
const realXdg = process.env.XDG_CONFIG_HOME;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'pt-login-org-')); process.env.XDG_CONFIG_HOME = dir; });
afterEach(() => { globalThis.fetch = realFetch; });
afterAll(() => {
  if (realXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = realXdg;
  rmSync(dir, { recursive: true, force: true });
});

function meReturns(me: unknown) {
  globalThis.fetch = (async () => new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
}

const ctx = (profile: string) => ({ profile, noInput: true, quiet: true, output: 'json' } as any);

test('--org with a key from ANOTHER org fails and stores nothing', async () => {
  const { performLogin } = await import('../src/commands/login');
  meReturns({ userId: 'u1', orgId: 'org_ws', activeOrg: { id: 'org_ws', name: "Vukasin Kubet's Workspace", slug: 'vukasin-3qhj6y' } });
  await expect(performLogin(ctx('wrong'), { token: 'pt_live_aaaa_bbbb', org: 'Platinum CI', 'api-url': 'https://api.example.test' }))
    .rejects.toThrow(/belongs to Vukasin Kubet's Workspace \(org_ws\), not "Platinum CI"; nothing was saved/);
  const creds = join(dir, 'platinum', 'credentials');
  expect(existsSync(creds) ? readFileSync(creds, 'utf8') : '').not.toContain('wrong');
});

test('--org with a key from that org logs in and stores the key', async () => {
  const { performLogin } = await import('../src/commands/login');
  meReturns(ME);
  const me = await performLogin(ctx('ci'), { token: 'pt_live_cccc_dddd', org: 'platinum-ci-k30e4w', 'api-url': 'https://api.example.test' });
  expect(me.orgId).toBe('org_ci');
  expect(readFileSync(join(dir, 'platinum', 'credentials'), 'utf8')).toContain('ci');
});
