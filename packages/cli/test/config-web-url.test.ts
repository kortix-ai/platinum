// `pt config` / `pt login` / `pt open`: the dashboard origin derived from the
// API URL. Prod docs run, 2026-11-17: `pt config get --profile <staging>`
// printed web_url https://api-staging.platinum.dev, the API host, because only
// the bare `api.` label was stripped. The three lanes are
// api-dev.platinum.dev -> dev.platinum.dev, api-staging.platinum.dev ->
// staging.platinum.dev and api.platinum.dev -> platinum.dev (AGENTS.md).
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultWebUrl } from '../src/config';

test('the three Platinum lanes pair with their dashboards', () => {
  expect(defaultWebUrl('https://api.platinum.dev')).toBe('https://platinum.dev');
  expect(defaultWebUrl('https://api-dev.platinum.dev')).toBe('https://dev.platinum.dev');
  expect(defaultWebUrl('https://api-staging.platinum.dev')).toBe('https://staging.platinum.dev');
});

test('a regional API origin pairs with the same dashboard', () => {
  expect(defaultWebUrl('https://us-east.api.platinum.dev')).toBe('https://platinum.dev');
  expect(defaultWebUrl('https://us-east.api-staging.platinum.dev')).toBe('https://staging.platinum.dev');
});

test('a custom domain follows the same rule', () => {
  expect(defaultWebUrl('https://api.example.com')).toBe('https://example.com');
  expect(defaultWebUrl('https://api-qa.example.com')).toBe('https://qa.example.com');
  expect(defaultWebUrl('http://api.localhost:8080')).toBe('http://localhost:8080');
});

test('case and a trailing slash do not matter', () => {
  expect(defaultWebUrl('https://API-Staging.platinum.dev/')).toBe('https://staging.platinum.dev');
  expect(defaultWebUrl('https://api.platinum.dev///')).toBe('https://platinum.dev');
});

test('a host with no api label has no rule: it stays the API origin', () => {
  for (const u of ['https://cp.example.com', 'http://localhost:3000', 'http://127.0.0.1:3000', 'https://apis.example.com',
    'https://rapi.example.com', 'https://api', 'https://my.api', 'not a url']) {
    expect({ u, web: defaultWebUrl(u) }).toEqual({ u, web: u });
  }
});

// The reported path end to end: a staging profile, `pt config get --profile`.
let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pt-web-url-'));
  mkdirSync(join(dir, 'platinum'), { recursive: true });
  writeFileSync(join(dir, 'platinum', 'config.toml'), [
    'default_profile = "default"',
    '[profile.default]', 'api_url = "https://api.platinum.dev"',
    '[profile.stg]', 'api_url = "https://api-staging.platinum.dev"',
    '[profile.dev]', 'api_url = "https://api-dev.platinum.dev"',
    '[profile.custom]', 'api_url = "https://api-staging.platinum.dev"', 'web_url = "https://preview.platinum.dev"',
    '',
  ].join('\n'));
});
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

async function configGet(profile: string): Promise<Record<string, string>> {
  const env: Record<string, string> = { ...process.env as Record<string, string>, XDG_CONFIG_HOME: dir, NO_COLOR: '1' };
  for (const k of ['PLATINUM_WEB_URL', 'PLATINUM_API_URL', 'PT_API_URL', 'PLATINUM_PROFILE', 'PLATINUM_OUTPUT']) delete env[k];
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'main.ts'), 'config', 'get', '--profile', profile, '-o', 'json'], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe', env,
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect({ code, err }).toEqual({ code: 0, err: '' });
  return JSON.parse(out);
}

test('`pt config get --profile` shows each lane\'s dashboard, and an explicit web_url wins', async () => {
  expect(await configGet('stg')).toMatchObject({ profile: 'stg', api_url: 'https://api-staging.platinum.dev', web_url: 'https://staging.platinum.dev' });
  expect(await configGet('dev')).toMatchObject({ profile: 'dev', web_url: 'https://dev.platinum.dev' });
  expect(await configGet('default')).toMatchObject({ profile: 'default', web_url: 'https://platinum.dev' });
  expect(await configGet('custom')).toMatchObject({ profile: 'custom', web_url: 'https://preview.platinum.dev' });
}, 30_000);
