// browser_create with a targeted managed proxy: the targeting is passed through as given, and the
// result names the exit's city and says when the lookup placed it outside what was asked.

import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';
import { BrowserPool } from '../src/browserPool.js';

const row = { id: 'brw_1', name: 'b', status: 'running', sandbox_id: 'sbx_1', region: 'fr-par', idle_timeout_minutes: 15,
  last_error: null, created_at: '2026-12-04T00:00:00Z', updated_at: '2026-12-04T00:00:00Z' };
const view = (over: Record<string, unknown>) => ({
  type: 'managed', server: null, authenticated: false, exit_ip: '198.51.100.30', country: 'US', timezone: 'America/Los_Angeles', locale: 'en-US',
  state: 'US-CA', city: 'Los Angeles', asn: null, network: 'mobile', exit_city: 'Los Angeles', exit_region: 'California', exit_in_target: true, ...over,
});

describe('browser_create with proxy targeting', () => {
  it('passes state, city, asn and network through, and names the exit city; flags an exit outside the target', async () => {
    let answer = view({});
    const m = routeMock([{ method: 'POST', path: '/v1/browsers', respond: () => ({ status: 201, json: { ...row, proxy: answer, cdp_url: 'wss://x', cdp_url_expires_at: '2099-01-01T00:00:00Z' } }) }]);
    const c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }),
      { permissions: ALL_PERMISSIONS, browserPool: new BrowserPool({ connectTimeoutMs: 2_000 }) });
    const proxy = { type: 'managed', state: 'US-CA', city: 'Los Angeles', network: 'mobile', asn: 'AS7922' };
    const r = await callTool(c.client, 'browser_create', { proxy }) as any;
    expect(r.isError).toBeFalsy();
    expect(m.calls[0].body.proxy).toEqual(proxy);
    expect(r.structuredContent.proxy).toEqual(answer);
    expect(r.text).toContain('via the residential proxy (exit 198.51.100.30, Los Angeles, US)');
    expect(r.text).not.toContain('outside');
    answer = view({ exit_city: 'Fresno', exit_in_target: false });
    const off = await callTool(c.client, 'browser_create', { proxy }) as any;
    expect(off.text).toContain('(exit 198.51.100.30, Fresno, US) [the exit lookup places it outside the state, city or ASN asked for]');
    // strict_target goes through as given, and the exit's ASN reads back.
    answer = view({ strict_target: true, exit_asn: 7922 });
    const strict = await callTool(c.client, 'browser_create', { proxy: { ...proxy, strict_target: true } }) as any;
    expect(strict.isError).toBeFalsy();
    expect(m.calls.at(-1).body.proxy).toEqual({ ...proxy, strict_target: true });
    expect([strict.structuredContent.proxy.strict_target, strict.structuredContent.proxy.exit_asn]).toEqual([true, 7922]);
    const bad = await callTool(c.client, 'browser_create', { proxy: { type: 'managed', network: 'satellite' } }) as any;
    expect(bad.isError).toBe(true);
    await c.close();
  });
});
