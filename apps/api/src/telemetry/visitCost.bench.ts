// What counting visits costs: a visit through the proxy with and without it, one
// count, and what a flush with every counter in use does to the visits of that
// moment. Not run by CI.
// Run: bun test ./src/telemetry/visitCost.bench.ts
import { afterAll, expect, mock, test } from 'bun:test';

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
let refuses = false;
mock.module('./client', () => ({ markLost: () => true, offer: (_: string, r: unknown[]) => { if (refuses) return 0; rows += r.length; return r.length; } }));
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
      await flushRequestCounts();
    }
    for (const mode of ['off', 'on'] as const) {
      const s = took[mode]!.sort((a, b) => a - b);
      console.log(`${atOnce} at once, counting ${mode}: n=${s.length} p50=${at(s, 0.5).toFixed(4)} ms p99=${at(s, 0.99).toFixed(4)} ms ${(s.length / spent[mode] * 1000).toFixed(0)}/s`);
    }
  }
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

test('one count', () => {
  const routes = Array.from({ length: 2000 }, (_, i) => to(i)), N = 1_000_000;
  for (let round = 0; round < 3; round++) {
    const t = performance.now();
    for (let i = 0; i < N; i++) { const v = new Visit(); v.to = routes[i % 2000]; v.byApp = true; v.answered(200); }
    console.log(`one visit, 2,000 counters: ${((performance.now() - t) / N * 1e6).toFixed(0)} ns`);
  }
});

test('visits while a full flush runs: every counter in use, taken or refused', async () => {
  on = true;
  await flushRequestCounts();
  const line = (what: string, all: number[]) => { const s = all.sort((a, b) => a - b); return `${what} p50=${at(s, 0.5).toFixed(3)} p99=${at(s, 0.99).toFixed(3)} max=${s.at(-1)!.toFixed(3)} ms n=${s.length}`; };
  for (let i = 0; i < 2000; i++) await visit();
  for (const mode of ['none', 'taken', 'refused'] as const) {
    refuses = mode === 'refused';
    const took: number[] = [], turns: number[] = [], whole: number[] = [];
    for (let round = 0; round < 60; round++) {
      if (mode !== 'none') for (let i = 0; i < COUNTERS_MAX.process; i++) { const v = new Visit(); v.to = to(i); v.byApp = true; v.answered(200); }
      Bun.gc(true); // of filling them up at once, which no visitor does
      await Bun.sleep(5);
      let done = false, last = performance.now();
      const began = last;
      const tick = () => { if (done) return; const now = performance.now(); turns.push(now - last); last = now; setImmediate(tick); };
      setImmediate(tick);
      const flush = (mode === 'none' ? Bun.sleep(40) : flushRequestCounts()).then(() => { done = true; whole.push(performance.now() - began); });
      await Promise.all(Array.from({ length: 8 }, async () => { while (!done) { const t = performance.now(); await visit(); took.push(performance.now() - t); } }));
      await flush;
    }
    console.log(`flush ${mode}: ${line('a visit, 8 at once,', took)}; ${line('one turn', turns)}; ${line('the flush', whole)}`);
  }
}, 60_000);

test('the turns of a full flush alone', async () => {
  for (const mode of ['taken', 'refused'] as const) {
    refuses = mode === 'refused';
    const turns: number[] = [];
    for (let round = 0; round < 30; round++) {
      for (let i = 0; i < COUNTERS_MAX.process; i++) { const v = new Visit(); v.to = to(i); v.byApp = true; v.answered(200); }
      Bun.gc(true); // of filling them up at once, which no visitor does
      await Bun.sleep(5);
      let done = false, last = performance.now();
      const tick = () => { if (done) return; const now = performance.now(); turns.push(now - last); last = now; setImmediate(tick); };
      setImmediate(tick);
      await flushRequestCounts(); done = true;
    }
    const s = turns.sort((a, b) => a - b);
    console.log(`full flush alone, ${mode}: one turn p50=${at(s, 0.5).toFixed(3)} p99=${at(s, 0.99).toFixed(3)} max=${s.at(-1)!.toFixed(3)} ms n=${s.length}, over 2 ms: ${s.filter((x) => x > 2).length}`);
  }
}, 60_000);

afterAll(() => edge.kill());
