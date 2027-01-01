// forgetRoute (sandboxProxy.ts) against the two lookups that can outlive it:
// one already running when an unexpose commits, and a database error that
// would serve the route cached before it. Either one hands a revoked token the
// generation it was minted for. The route query is held and released by hand.

import { expect, mock, test } from 'bun:test';
import { ulid } from 'ulid';

process.env.PT_SBX_DOMAIN = 'sbx.test';
const exposed = (id: string) => ({ sbx_id: id, public_ip: '127.0.0.1', internal_ip: '10.42.1.16', org_id: 'org_test',
  state: 'running', exposed_ports: [8080], metadata: { exposures: { '8080': { public: false, has_token: true, generation: 0 } } }, deleted_at: null });
const unexposed = (id: string) => ({ ...exposed(id), exposed_ports: [], metadata: { exposures: {} } });

let rowFor: (id: string) => unknown = exposed;
let currentId = '';
let hold = false;
const held: { id: string; resolve: (rows: unknown[]) => void; reject: (e: Error) => void }[] = [];
let routeQueries = 0;
mock.module('./db/client', () => ({
  url: 'postgres://127.0.0.1:1/unused_test', db: { execute: async () => [] },
  sql: (parts: TemplateStringsArray, ...values: unknown[]) => {
    const text = parts.join('');
    if (!text.includes('FROM sandboxes s')) return Promise.resolve([]);
    routeQueries++;
    if (!hold) return Promise.resolve([rowFor(currentId)]);
    return new Promise((resolve, reject) => held.push({ id: currentId, resolve, reject }));
  },
}));
const { resolveSandboxWebSocketUpgrade, forgetRoute, ROUTE_CACHE_TTL_MS } = await import('./sandboxProxy');
const { mintHmacToken } = await import('./hmac');

const verdict = async (id: string, token: string) => {
  const host = `8080-${id.slice(4).toLowerCase()}.sbx.test`;
  const r = await resolveSandboxWebSocketUpgrade(new Request(`http://${host}/?t=${token}`, { headers: { host } }));
  if (r.kind === 'upgrade') return 'upgrade';
  return `${r.response.status} ${(await r.response.text()).match(/(bad-token|port-not-exposed|route-lookup-unavailable)/)?.[1] ?? '?'}`;
};
const tick = () => new Promise((r) => setTimeout(r, 5));

test('a lookup running when the route is forgotten answers its own request but is not cached, and is not joined', async () => {
  const id = currentId = `sbx_${ulid()}`;
  const token = await mintHmacToken(id, 8080, 600, 0);
  rowFor = exposed; hold = true; held.length = 0; routeQueries = 0;
  const before = verdict(id, token);                  // started before the unexpose committed
  await tick();
  expect(held).toHaveLength(1);
  rowFor = unexposed;                                 // the unexpose commits...
  forgetRoute(id);                                    // ...and forgets the route
  const after = verdict(id, token);                   // a new request does not join the old lookup
  await tick();
  expect(held).toHaveLength(2);
  held[1]!.resolve([unexposed(id)]);
  expect(await after).toBe('404 port-not-exposed');
  held[0]!.resolve([exposed(id)]);                    // the old lookup lands last, with the old row
  expect(await before).toBe('upgrade');
  hold = false;
  expect(await verdict(id, token)).toBe('404 port-not-exposed');   // the old row was never cached
});

test('a route cached before forgetRoute is not served stale when the database then errors', async () => {
  const id = currentId = `sbx_${ulid()}`;
  const token = await mintHmacToken(id, 8080, 600, 0);
  rowFor = exposed; hold = false;
  expect(await verdict(id, token)).toBe('upgrade');   // cached
  await new Promise((r) => setTimeout(r, ROUTE_CACHE_TTL_MS + 50));   // expired, still kept for a DB outage
  hold = true; held.length = 0;
  const during = verdict(id, token);                  // its lookup holds the expired entry
  await tick();
  expect(held).toHaveLength(1);
  forgetRoute(id);                                    // an unexpose commits while it runs
  held[0]!.reject(new Error('write CONNECT_TIMEOUT'));
  expect(await during).toBe('503 route-lookup-unavailable');
  hold = false;
});

test('without a forget, a database error still serves the last-known route (the outage fallback is kept)', async () => {
  const id = currentId = `sbx_${ulid()}`;
  const token = await mintHmacToken(id, 8080, 600, 0);
  rowFor = exposed; hold = false;
  expect(await verdict(id, token)).toBe('upgrade');
  await new Promise((r) => setTimeout(r, ROUTE_CACHE_TTL_MS + 50));
  hold = true; held.length = 0;
  const during = verdict(id, token);
  await tick();
  held[0]!.reject(new Error('write CONNECT_TIMEOUT'));
  expect(await during).toBe('upgrade');
  hold = false;
});
