// What counting visits costs: a visit through the proxy with and without it, one
// count, and a flush with every counter in use. Not run by CI.
// Run: bun test ./src/telemetry/visitCost.bench.ts
import { expect, mock, test } from 'bun:test';

const edge = Bun.spawn([process.execPath, '-e', `
  const body = 'x'.repeat(2048);
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(body, { headers: { 'x-pt-edge-served': '1' } }) });
  console.log(s.port);`], { stdout: 'pipe' });
const port = new TextDecoder().decode((await edge.stdout.getReader().read()).value).trim();
process.env.PT_SBX_DOMAIN = 'sbx-bench.example';
process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.EDGE_HINT_SECRET ||= 'bench-hint-secret';
process.env.PT_EDGE_PORT = port;
const real = await import('../db/client');
mock.module('../db/client', () => ({
  ...real,
  sql: async () => [{ public_ip: '127.0.0.1', state: 'running', internal_ip: '10.0.0.1', org_id: 'org_a', user_id: null, internal_org: false, deleted_at: null, sbx_id: `sbx_01TEST${'A'.repeat(20)}`,
    app_port: 80, app_stopped: false, app_sleep: 0, app_id: 'app_a', access_mode: 'public', access_secret_enc: null, well: true, release: 7 }],
  db: { execute: () => Promise.resolve([]) },
}));
const realConfig = await import('../config');
mock.module('../config', () => ({ ...realConfig, cfgBool: (k: string) => (k === realConfig.K.APPS_ENABLED ? true : realConfig.cfgBool(k)), appsEnabled: () => true }));
const { telemetryOn: ask } = { ...(await import('./store')) };
let on = false;
let rows = 0;
mock.module('./store', () => ({ telemetryOn: () => on }));
mock.module('./client', () => ({ offer: (_: string, r: unknown[]) => { rows += r.length; return r.length; } }));
const { proxySandboxRequest } = await import('../sandboxProxy');
const { COUNTERS_MAX, flushRequestCounts, Visit } = await import('./requests');

const host = 'shop.apps.sbx-bench.example';
const visit = async () => { const r = await proxySandboxRequest(new Request(`http://${host}/`, { headers: { host } })); await r.arrayBuffer(); };
const at = (sorted: number[], q: number) => sorted[Math.floor(q * (sorted.length - 1))]!;

test('a visit through the proxy, blocks with and without counting by turns', async () => {
  for (let i = 0; i < 3000; i++) await visit();
  for (const [atOnce, blocks, each] of [[1, 80, 500], [32, 80, 1600]] as const) {
    const took: Record<string, number[]> = { off: [], on: [] }, spent = { off: 0, on: 0 };
    for (let b = 0; b < blocks; b++) {
      on = (b + (b >> 1)) % 2 === 1; // off on on off: a drift falls on both alike
      const mode = on ? 'on' : 'off', began = performance.now();
      await Promise.all(Array.from({ length: atOnce }, async () => {
        for (let i = 0; i < each / atOnce; i++) { const t = performance.now(); await visit(); took[mode]!.push(performance.now() - t); }
      }));
      spent[mode] += performance.now() - began;
      flushRequestCounts();
    }
    for (const mode of ['off', 'on'] as const) {
      const s = took[mode]!.sort((a, b) => a - b);
      console.log(`${atOnce} at once, counting ${mode}: n=${s.length} p50=${at(s, 0.5).toFixed(4)} ms p99=${at(s, 0.99).toFixed(4)} ms ${(s.length / spent[mode] * 1000).toFixed(0)}/s`);
    }
  }
  edge.kill();
}, 120_000);

const to = (i: number) => ({ orgId: `org_${i % 20}`, sbxId: `sbx_${i}`, state: 'running', autoResume: false, release: 1, appAccess: { appId: `app_${i % 2000}` } });
test('without a store: one question a request', () => {
  const N = 1_000_000;
  let yes = 0;
  for (let round = 0; round < 3; round++) {
    const t = performance.now();
    for (let i = 0; i < N; i++) if (ask()) yes++;
    console.log(`is there a store: ${((performance.now() - t) / N * 1e6).toFixed(0)} ns`);
  }
  expect(yes).toBe(0);
});

test('one count, and a flush of all there may be', () => {
  const routes = Array.from({ length: 2000 }, (_, i) => to(i)), N = 1_000_000;
  for (let round = 0; round < 3; round++) {
    const t = performance.now();
    for (let i = 0; i < N; i++) { const v = new Visit(); v.to = routes[i % 2000]; v.byApp = true; v.answered(200); }
    console.log(`one visit, 2,000 counters: ${((performance.now() - t) / N * 1e6).toFixed(0)} ns`);
    flushRequestCounts();
  }
  for (let round = 0; round < 5; round++) {
    for (let i = 0; i < COUNTERS_MAX.process; i++) { const v = new Visit(); v.to = to(i); v.byApp = true; v.answered(200); }
    rows = 0;
    const t = performance.now();
    flushRequestCounts();
    console.log(`flush of ${rows} rows: ${(performance.now() - t).toFixed(1)} ms`);
  }
  expect(rows).toBe(COUNTERS_MAX.process);
}, 60_000);
