// GET /api/daytona/config: both Daytona SDKs read it before getMetrics(); a 404
// made getMetrics() throw before its own fallback (giga C8, 2026-10-16). The
// Python client validates the body against DaytonaConfiguration, so every field
// that model requires must be present with the right type.

import { describe, it, expect } from 'bun:test';
import { Hono } from 'hono';
import { daytonaConfig } from './config';

const app = new Hono();
app.get('/api/daytona/config', (c) => daytonaConfig(c));

describe('daytona /config', () => {
  it('has every field the Python DaytonaConfiguration model requires', async () => {
    const res = await app.request('https://api.example.dev/api/daytona/config', { headers: { 'x-forwarded-proto': 'https' } });
    expect(res.status).toBe(200);
    const b: any = await res.json();
    for (const k of ['version', 'proxyTemplateUrl', 'proxyToolboxUrl', 'defaultSnapshot', 'dashboardUrl', 'environment']) {
      expect(typeof b[k]).toBe('string');
    }
    for (const k of ['issuer', 'clientId', 'audience', 'provider']) expect(typeof b.oidc[k]).toBe('string');
    expect(typeof b.linkedAccountsEnabled).toBe('boolean');
    expect(typeof b.maintananceMode).toBe('boolean');
    expect(typeof b.maxAutoArchiveInterval).toBe('number');
    expect(b.announcements).toEqual({});
    expect(b.proxyToolboxUrl).toBe('https://api.example.dev/api/daytona/toolbox');
  });

  it('has no analyticsApiUrl, so getMetrics() takes the /telemetry/metrics fallback', async () => {
    const b: any = await (await app.request('https://api.example.dev/api/daytona/config')).json();
    expect(b.analyticsApiUrl).toBeUndefined();
  });
});
