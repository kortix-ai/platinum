// What a visit to an app is counted as, over the real proxy and a stand-in for
// the host edge. The database is a stub. Run on its own (CI does: xargs -n1 bun
// test): env and module mocks are process-global.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

const edge = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  async fetch(req) {
    const url = new URL(req.url), vm = /^\d+-([^.]+)/.exec(req.headers.get('host')!)![1]!.at(-1)!.toUpperCase();
    seen.push(vm);
    const says = (why: string, status: number) => new Response(why, { status, headers: { 'x-pt-edge-verdict': why } });
    if (gone.has(vm)) return says('upstream-unreachable', 502);
    if (url.pathname === '/refused') return says('port-not-exposed', 404);
    const app = (body: ConstructorParameters<typeof Response>[0], status = 200) => new Response(body, { status, headers: { 'x-pt-edge-served': '1' } });
    if (url.pathname === '/slow') return app(new ReadableStream({ async start(c) { c.enqueue(new Uint8Array(1000)); await more; c.enqueue(new Uint8Array(234)); c.close(); } }));
    if (req.body) return app(`${(await req.arrayBuffer()).byteLength}`);
    return app('hello', Number(url.searchParams.get('s') ?? 200));
  },
});
process.env.PT_SBX_DOMAIN = 'sbx-counts.example';
process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.EDGE_HINT_SECRET ||= 'app-counts-hint-secret';
process.env.PT_EDGE_PORT = String(edge.port);

const seen: string[] = [];
const gone = new Set<string>();
let more: Promise<void>;
let row: Record<string, unknown> = {};
let vms = ['A'];
const real = await import('./db/client');
mock.module('./db/client', () => ({
  ...real,
  sql: async (strings: TemplateStringsArray) => {
    const text = strings.join('');
    const base = { public_ip: '127.0.0.1', state: 'running', internal_ip: '10.0.0.1', org_id: 'org_a', user_id: null, internal_org: false, deleted_at: null };
    if (text.includes('FROM apps')) {
      return vms.map((v) => ({ ...base, sbx_id: `sbx_01TEST${v.repeat(20)}`, app_port: 80, app_stopped: false, app_sleep: 0, app_id: 'app_a', access_mode: 'public', access_secret_enc: null, well: true, release: 7, ...row }));
    }
    return text.includes('exposed_ports') ? [{ ...base, sbx_id: `sbx_01TEST${'A'.repeat(20)}`, exposed_ports: [80], metadata: { exposures: { 80: { public: true } } }, auto_resume: true }] : [];
  },
  db: { execute: () => Promise.resolve([]) },
}));
const realConfig = await import('./config');
mock.module('./config', () => ({ ...realConfig, cfgBool: (k: string) => (k === realConfig.K.APPS_ENABLED ? true : realConfig.cfgBool(k)), appsEnabled: () => true }));
let on = true;
const offered: any[] = [];
mock.module('./telemetry/store', () => ({ telemetryOn: () => on }));
mock.module('./telemetry/client', () => ({ markLost: () => true, offer: (kind: string, rows: any[]) => { if (kind === 'requests') offered.push(...rows); return rows.length; } }));

let wake: () => boolean, asked: number;
mock.module('./apps/wakeElsewhere', () => ({ wakeElsewhere: async () => { if (++asked > 3) throw new Error('asked again and again'); routeCache.clear(); return wake(); } }));
const { __setTcpConnectForTests, proxySandboxRequest } = await import('./sandboxProxy');
const { flushRequestCounts, requestCountsHeld } = await import('./telemetry/requests');
const { routeCache } = await import('./previewRouteCache');
const { __forgetShunnedForTests } = await import('./apps/spread');

const host = 'shop.apps.sbx-counts.example';
const ask = (path = '/', init: RequestInit = {}, h = host, signal?: AbortSignal) =>
  proxySandboxRequest(new Request(`http://${h}${path}`, { ...init, headers: { host: h, ...init.headers } }), signal);
const visit = async (...a: Parameters<typeof ask>) => { const r = await ask(...a); await r.arrayBuffer(); return r.status; };
const counted = async () => { offered.length = 0; await flushRequestCounts(); return offered; };
const short = async () => (await counted()).map((r) => [r.kind, r.answered_by, r.status, r.requests]);

beforeEach(async () => { on = true; row = {}; vms = ['A']; gone.clear(); seen.length = 0; more = Promise.resolve(); routeCache.clear(); __forgetShunnedForTests(); await counted(); });
afterAll(() => { edge.stop(true); });

test('the exact status, who answered, the VM and its release, and the bytes both ways', async () => {
  for (let i = 0; i < 40; i++) expect(await visit()).toBe(200);
  for (let i = 0; i < 10; i++) expect(await visit('/?s=500')).toBe(500);
  await visit('/', { method: 'POST', body: 'x'.repeat(3000), headers: { 'content-length': '3000' } });
  await visit('/', { method: 'HEAD' });
  const rows = await counted();
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ org_id: 'org_a', app_id: 'app_a', sandbox_id: `sbx_01TEST${'A'.repeat(20)}`, release: 7, kind: 'http', answered_by: 'app', status: 200, requests: 42, bytes_in: 3000, bytes_out: 40 * 5 + 4 });
  expect(rows[1]).toMatchObject({ answered_by: 'app', status: 500, requests: 10, bytes_out: 50 });
  expect(requestCountsHeld().open).toBe(0);
});

test('a visit its first VM did not take is one visit, to the VM that answered', async () => {
  vms = ['A', 'B'];
  gone.add('A');
  for (let i = 0; i < 20 && !seen.includes('A'); i++) { await counted(); routeCache.clear(); expect(await visit()).toBe(200); }
  expect(seen.slice(-2)).toEqual(['A', 'B']);
  expect(await counted()).toMatchObject([{ requests: 1, status: 200, answered_by: 'app', sandbox_id: `sbx_01TEST${'B'.repeat(20)}`, bytes_out: 5 }]);
});

test('a visit to a host that cannot be reached goes on to another VM, and is one visit; to none, it is one the platform answered', async () => {
  vms = ['A', 'B'];
  let dials = 0;
  __setTcpConnectForTests((() => { dials++; return Promise.reject(new Error('refused')); }) as any);
  try { expect(await visit()).toBe(502); } finally { __setTcpConnectForTests(null); }
  expect(dials).toBe(2);
  expect(await short()).toEqual([['http', 'platform', 502, 1]]);
});

test('a VM that is gone, with no other: one visit nobody answered', async () => {
  gone.add('A');
  expect(await visit()).toBe(503);
  expect(await visit('/refused')).toBe(503);
  expect(await short()).toEqual([['http', 'platform', 503, 2]]);
  gone.clear();
  expect(await visit('/refused')).toBe(404);
  expect(await short()).toEqual([['http', 'platform', 404, 1]]);
});

test('a visit that finds the app asleep is a wake', async () => {
  row = { state: 'stopped', app_sleep: 5 };
  await visit();
  expect(await short()).toEqual([['wake', 'app', 200, 1]]);
});

test('so it is when the app has to be woken on another host, and that is asked for once', async () => {
  const runs = () => { row = { app_sleep: 5 }; return true; };
  for (const [what, status, by] of [[() => false, 503, 'platform'], [() => true, 503, 'platform'], [runs, 200, 'app']] as const) {
    row = { state: 'stopped', app_sleep: 5, host_unavailable: true };
    [wake, asked] = [what, 0];
    __forgetShunnedForTests();
    expect([await visit(), asked]).toEqual([status, 1]);
    expect(await short()).toEqual([['wake', by, status, 1]]);
  }
  // It runs, or never sleeps: whoever answers there, or nobody, is asked as before.
  asked = 0;
  for (const other of [{ app_sleep: 5 }, { app_sleep: 0, state: 'stopped' }]) {
    row = { ...other, host_unavailable: true };
    routeCache.clear();
    expect([await visit(), asked]).toEqual([200, 0]);
  }
});

test('whom the gate turns away, a stopped app, a sandbox\'s own preview and an unknown host are no visits', async () => {
  row = { access_mode: 'token' };
  expect(await visit()).toBe(401);
  routeCache.clear(); row = { app_stopped: true };
  expect(await visit()).toBe(503);
  routeCache.clear(); vms = [];
  expect(await visit()).toBe(404);
  expect(await visit('/', {}, `80-01test${'a'.repeat(20)}.sbx-counts.example`)).toBe(200);
  expect(await counted()).toEqual([]);
});

test('a long answer: the visit at its first byte, the bytes as they pass, none lost and none twice', async () => {
  let go!: () => void;
  more = new Promise((r) => { go = r; });
  const body = (await ask('/slow')).body!.getReader();
  await body.read();
  expect(await counted()).toMatchObject([{ requests: 1, bytes_out: 1000 }]);
  expect(requestCountsHeld().open).toBe(1);
  go();
  while (!(await body.read()).done);
  expect(await counted()).toMatchObject([{ requests: 0, bytes_out: 234 }]);
  expect(requestCountsHeld().open).toBe(0);
});

test('a visitor who leaves in the middle of the answer lets go of it', async () => {
  more = new Promise(() => {});
  const r = await ask('/slow');
  await r.body!.cancel();
  expect(requestCountsHeld().open).toBe(0);
  expect(await counted()).toMatchObject([{ requests: 1, status: 200, bytes_out: 1000 }]);
});

test('a visit that fails before it is sent is one 500, and is let go of', async () => {
  const req = new Request(`http://${host}/`, { method: 'POST', body: 'x', headers: { host, 'content-length': '1' } });
  req.body!.getReader();                                   // whoever sends it on finds it taken
  await expect(proxySandboxRequest(req)).rejects.toThrow();
  expect(requestCountsHeld().open).toBe(0);
  expect(await short()).toEqual([['http', 'platform', 500, 1]]);
  expect(requestCountsHeld().armed).toBe(false);
});

test('no store: nothing is held, and no timer runs', async () => {
  on = false;
  await visit();
  expect(requestCountsHeld()).toMatchObject({ counters: 0, apps: 0, leftOut: 0, open: 0, armed: false });
});
