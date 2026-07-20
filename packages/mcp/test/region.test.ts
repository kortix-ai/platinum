// T8 — region on sandbox_create (C3).
// region passes through to the create body and is echoed in the output; an
// unknown region (non-5xx failure) is enriched with the live region list, and a
// failure of THAT enrichment falls back to the original error. Pure-TS.

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });
const CREATE = '/v1/sandboxes';
const REGIONS = '/v1/regions';
const opts = { permissions: ALL_PERMISSIONS };

describe('T8 region', () => {
  it('T8.1 create {region:"fr-par"} → POST body region:"fr-par"; output echoes it', async () => {
    const m = routeMock([
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'sbx_new', state: 'running', host_id: 'h1' } }) },
      { method: 'GET', path: '/v1/sandboxes/sbx_new', respond: () => ({ json: { id: 'sbx_new', name: null, state: 'running', region: 'fr-par' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), opts);
    const res = await callTool(client, 'sandbox_create', { template: 'pt-base', region: 'fr-par' });
    expect(res.isError).toBeFalsy();
    const post = m.calls.find((c) => c.method === 'POST' && c.path === CREATE)!;
    expect((post.body as { region?: string }).region).toBe('fr-par');
    expect(res.structuredContent!.region).toBe('fr-par');
    await close();
  });

  it('T8.2 create 400 with region → error lists available regions; regions.list not called when region omitted', async () => {
    const m = routeMock([
      { method: 'POST', path: CREATE, respond: () => ({ status: 400, json: { error: 'unknown region zz-zz' } }) },
      { method: 'GET', path: REGIONS, respond: () => ({ json: [{ region: 'fr-par' }, { region: 'nl-ams' }] }) },
    ]);
    const c1 = await connectServer(pt(m.fetch), opts);
    const r1 = await callTool(c1.client, 'sandbox_create', { template: 'pt-base', region: 'zz-zz' });
    expect(r1.isError).toBe(true);
    expect(r1.text).toContain('available regions');
    expect(r1.text).toContain('fr-par');
    expect(m.count('GET', REGIONS)).toBe(1);
    await c1.close();

    // Region omitted → the enrichment branch is skipped entirely.
    const m2 = routeMock([
      { method: 'POST', path: CREATE, respond: () => ({ status: 400, json: { error: 'bad template' } }) },
      { method: 'GET', path: REGIONS, respond: () => ({ json: [] }) },
    ]);
    const c2 = await connectServer(pt(m2.fetch), opts);
    const r2 = await callTool(c2.client, 'sandbox_create', { template: 'nope' });
    expect(r2.isError).toBe(true);
    expect(m2.count('GET', REGIONS)).toBe(0);
    await c2.close();
  });

  it('T8.3 regions.list failing during enrichment → the original create error still surfaces', async () => {
    const m = routeMock([
      { method: 'POST', path: CREATE, respond: () => ({ status: 400, json: { error: 'unknown region zz-zz' } }) },
      { method: 'GET', path: REGIONS, respond: () => ({ status: 500, json: { error: 'regions down' } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), opts);
    const res = await callTool(client, 'sandbox_create', { template: 'pt-base', region: 'zz-zz' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Invalid request (400)'); // the original create error
    expect(res.text).not.toContain('available regions'); // enrichment was abandoned
    await close();
  });
});
