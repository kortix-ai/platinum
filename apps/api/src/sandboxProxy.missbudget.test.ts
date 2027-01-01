// A random, valid ULID per preview request used to be a SELECT on the request
// pool per request: preview hosts take no credential, the pre-auth gate skips
// them, and the 1 s miss cache never hits a fresh id. Each client address now
// has a budget of not-found lookups (PREVIEW_MISS_BURST, refilled at
// PREVIEW_MISS_RATE_PER_S); with it empty the same 404 is answered without a
// query. Lookups that find a sandbox never spend it.
//
// Run on its own (CI does: xargs -n1 bun test): the env and module mock are process-global.
import { expect, mock, test } from 'bun:test';

process.env.PT_SBX_DOMAIN = 'sbx-miss.example';
const live = new Set<string>();
let queries = 0;
let queryDelayMs = 0;
const real = await import('./db/client');
mock.module('./db/client', () => ({
  ...real,
  sql: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    queries++;
    if (queryDelayMs) await Bun.sleep(queryDelayMs);
    if (strings.join('').includes('FROM apps')) return [];
    const id = String(values.find((v) => typeof v === 'string' && v.startsWith('sbx_')) ?? '');
    // public_ip null: the proxy answers 503 not-placed without dialling anything.
    return live.has(id) ? [{ sbx_id: id, public_ip: null, state: 'running', internal_ip: null, org_id: 'org_m', user_id: null,
      exposed_ports: [8080], metadata: { exposures: {} }, internal_org: false, deleted_at: null, auto_resume: true }] : [];
  },
  db: { execute: () => Promise.resolve([]) },
}));
// App hosts route only while the apps feature is on (lookupAppRoute).
const realConfig = await import('./config');
mock.module('./config', () => ({
  ...realConfig,
  cfgBool: (key: string) => (key === realConfig.K.APPS_ENABLED ? true : realConfig.cfgBool(key)),
  appsEnabled: () => true,
}));
const { proxySandboxRequest, resolveSandboxWebSocketUpgrade, PREVIEW_MISS_BURST, PREVIEW_MISS_RATE_PER_S } = await import('./sandboxProxy');

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const ulid = () => Array.from({ length: 26 }, () => ALPHABET[Math.floor(Math.random() * 32)]).join('');
const hostOf = (id: string) => `8080-${id}.eu-west.sbx-miss.example`;
const get = (id: string, ip: string, host = hostOf(id)) =>
  proxySandboxRequest(new Request(`http://${host}/`, { headers: { host, 'x-pt-peer-ip': ip } }));
const ws = (id: string, ip: string) => resolveSandboxWebSocketUpgrade(new Request(`http://${hostOf(id)}/`, {
  headers: { host: hostOf(id), 'x-pt-peer-ip': ip, upgrade: 'websocket', connection: 'upgrade' },
}));
const liveId = () => { const id = ulid(); live.add('sbx_' + id); return id; };

test('the budget: 10 not-found lookups a second, 200 at once', () => {
  expect(PREVIEW_MISS_RATE_PER_S).toBe(10);
  expect(PREVIEW_MISS_BURST).toBe(200);
});

test('random ULIDs from one address cost at most the burst, then the same 404 without a query', async () => {
  const before = queries;
  for (let i = 0; i < PREVIEW_MISS_BURST + 30; i++) {
    const res = await get(ulid(), '198.51.100.1');
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('no-such-sandbox');
  }
  expect(queries - before).toBe(PREVIEW_MISS_BURST);
  // Another address has its own budget.
  await get(ulid(), '198.51.100.2');
  expect(queries - before).toBe(PREVIEW_MISS_BURST + 1);
  // An exhausted address is still served a live sandbox that is cached...
  const id = liveId();
  expect((await get(id, '198.51.100.2')).status).toBe(503);   // found: not-placed, not 404
  expect((await get(id, '198.51.100.1')).status).toBe(503);
  // ...and the bucket refills.
  await Bun.sleep(150);
  const refill = queries;
  await get(ulid(), '198.51.100.1');
  expect(queries - refill).toBe(1);
});

test('a client hitting live sandboxes never spends it', async () => {
  const before = queries;
  for (let i = 0; i < 200; i++) expect((await get(liveId(), '198.51.100.3')).status).toBe(503);
  expect(queries - before).toBe(200);
  for (let i = 0; i < PREVIEW_MISS_BURST; i++) await get(ulid(), '198.51.100.3');
  expect(queries - before).toBe(200 + PREVIEW_MISS_BURST);
  await get(ulid(), '198.51.100.3');
  expect(queries - before).toBe(200 + PREVIEW_MISS_BURST);
});

test('concurrent misses are bounded by the bucket, not by how many arrive before the first answer', async () => {
  queryDelayMs = 20;
  try {
    const before = queries;
    const res = await Promise.all(Array.from({ length: 2 * PREVIEW_MISS_BURST }, () => get(ulid(), '198.51.100.4')));
    expect(queries - before).toBe(PREVIEW_MISS_BURST);
    // Turned away while its own lookups were running: retry, never "no such sandbox" for an id never looked up.
    for (const r of res) expect([404, 503]).toContain(r.status);
    expect(res.filter((r) => r.status === 404).length).toBe(PREVIEW_MISS_BURST);
    expect(res.filter((r) => r.status === 503).every((r) => r.headers.get('retry-after') === '2')).toBe(true);
  } finally { queryDelayMs = 0; }
});

test('a page load on a live, uncached preview is one query and spends nothing', async () => {
  queryDelayMs = 20;
  try {
    const id = liveId();
    const before = queries;
    const res = await Promise.all(Array.from({ length: 100 }, () => get(id, '198.51.100.5')));
    expect(res.every((r) => r.status === 503 && r.headers.get('retry-after') === null)).toBe(true);   // all found
    expect(queries - before).toBe(1);
  } finally { queryDelayMs = 0; }
  const before = queries;
  for (let i = 0; i < PREVIEW_MISS_BURST; i++) await get(ulid(), '198.51.100.5');
  expect(queries - before).toBe(PREVIEW_MISS_BURST);
});

test('WebSocket upgrades share the budget', async () => {
  const before = queries;
  for (let i = 0; i < PREVIEW_MISS_BURST / 2 + 10; i++) await get(ulid(), '198.51.100.6');
  for (let i = 0; i < PREVIEW_MISS_BURST / 2 + 10; i++) {
    const r = await ws(ulid(), '198.51.100.6');
    expect(r.kind).toBe('response');
    if (r.kind === 'response') expect(r.response.status).toBe(404);
  }
  expect(queries - before).toBe(PREVIEW_MISS_BURST);
  const id = liveId();
  const r = await ws(id, '198.51.100.7');
  expect(r.kind === 'response' && r.response.status).toBe(503);   // found
});

test('unknown app slugs are charged the same way', async () => {
  const before = queries;
  for (let i = 0; i < PREVIEW_MISS_BURST + 10; i++) {
    const host = `app-${ulid()}.apps.sbx-miss.example`;
    const res = await get('', '198.51.100.8', host);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('no-such-app');
  }
  expect(queries - before).toBe(PREVIEW_MISS_BURST);
});
