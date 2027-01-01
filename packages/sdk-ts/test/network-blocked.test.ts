// The two network read-backs a stopped-box policy and the blocked-connections
// buffer added: the route each method calls, and the shapes it hands back.
import { expect, test } from 'bun:test';
import { Platinum, type BlockedConnections, type NetworkView } from '../src/index';

function client(answer: (url: URL) => unknown) {
  const calls: Array<{ method: string; path: string }> = [];
  const f = (async (url: any, init?: any) => {
    const u = new URL(String(url));
    calls.push({ method: init?.method ?? 'GET', path: u.pathname });
    return Response.json(answer(u));
  }) as typeof fetch;
  return { calls, dn: new Platinum({ token: 'pt_live_x_y', apiUrl: 'http://localhost:3000', fetch: f }) };
}

test('getBlockedConnections reads GET /v1/sandboxes/:id/network/blocked', async () => {
  const body: BlockedConnections = {
    sandbox_id: 'sbx_01', live: true, state: 'running', capacity: 200, evicted: 0,
    entries: [{ destination: 'example.org', port: 443, protocol: 'tcp', via: 'proxy', count: 2,
      first_seen: '2026-11-30T00:00:00.000Z', last_seen: '2026-11-30T00:00:01.000Z' }],
  };
  const { calls, dn } = client((u) => (u.pathname.endsWith('/blocked') ? body : { id: 'sbx_01', state: 'running' }));
  const sbx = await dn.sandboxes.connect('sbx_01');
  const r = await sbx.getBlockedConnections();
  expect(calls.at(-1)).toEqual({ method: 'GET', path: '/v1/sandboxes/sbx_01/network/blocked' });
  expect(r).toEqual(body);
});

test('getNetwork carries pending and a null applied_at for a stored policy', async () => {
  const view = { allow_internet_access: false, allow_out: [], deny_out: ['0.0.0.0/0'], rules: {}, proxy: false, applied_at: null, pending: true };
  const { dn } = client((u) => (u.pathname.endsWith('/network') ? view : { id: 'sbx_01', state: 'stopped' }));
  const sbx = await dn.sandboxes.connect('sbx_01');
  const r: NetworkView = await sbx.getNetwork();
  expect(r.pending).toBe(true);
  expect(r.applied_at).toBeNull();
});
