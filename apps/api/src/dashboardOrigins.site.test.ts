// The public site may call the API from a browser: same trust level as the
// cookie domain, never a wildcard. Before this, only PT_DASHBOARD_ORIGINS was
// consulted and it is empty in production, so a fetch from platinum.dev to
// api.platinum.dev got no access-control-allow-origin at all (audit 2026-10-23).
import { afterEach, expect, test } from 'bun:test';
import { __resetDashboardOriginsForTests, dashboardCorsHeaders } from './dashboardOrigins';

const saved = {
  production: process.env.PT_PRODUCTION,
  site: process.env.PT_SITE_ORIGINS,
  dashboard: process.env.PT_DASHBOARD_ORIGINS,
};

function setEnv(next: { production?: string; site?: string; dashboard?: string }) {
  for (const [key, env] of [
    ['PT_PRODUCTION', 'production'],
    ['PT_SITE_ORIGINS', 'site'],
    ['PT_DASHBOARD_ORIGINS', 'dashboard'],
  ] as const) {
    const value = next[env];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  __resetDashboardOriginsForTests();
}

afterEach(() => {
  if (saved.production === undefined) delete process.env.PT_PRODUCTION;
  else process.env.PT_PRODUCTION = saved.production;
  if (saved.site === undefined) delete process.env.PT_SITE_ORIGINS;
  else process.env.PT_SITE_ORIGINS = saved.site;
  if (saved.dashboard === undefined) delete process.env.PT_DASHBOARD_ORIGINS;
  else process.env.PT_DASHBOARD_ORIGINS = saved.dashboard;
  __resetDashboardOriginsForTests();
});

test('production allows the public site to call the API, by name', () => {
  setEnv({ production: '1' });
  for (const origin of ['https://platinum.dev', 'https://www.platinum.dev']) {
    const headers = dashboardCorsHeaders(origin);
    expect(headers?.['access-control-allow-origin']).toBe(origin);
    expect(headers?.['vary']).toBe('Origin');
  }
});

test('the default is still a list, not a pattern', () => {
  setEnv({ production: '1' });
  expect(dashboardCorsHeaders('https://evil.example')).toBeNull();
  expect(dashboardCorsHeaders('https://api.platinum.dev')).toBeNull();
  expect(dashboardCorsHeaders(null)).toBeNull();
});

test('a self-hoster replaces the site origins instead of inheriting ours', () => {
  setEnv({ production: '1', site: 'https://pt.example.test' });
  expect(dashboardCorsHeaders('https://pt.example.test')).not.toBeNull();
  expect(dashboardCorsHeaders('https://platinum.dev')).toBeNull();
});

test('dashboard origins and site origins are both honoured', () => {
  setEnv({ production: '1', dashboard: 'https://docs.example.test' });
  expect(dashboardCorsHeaders('https://docs.example.test')).not.toBeNull();
  expect(dashboardCorsHeaders('https://www.platinum.dev')).not.toBeNull();
});

test('outside production nothing is allowed implicitly', () => {
  setEnv({});
  expect(dashboardCorsHeaders('https://www.platinum.dev')).toBeNull();
});
