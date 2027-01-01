// An app's other port, at <slug>--<name>: which VM and port a visit to it goes to, and what it costs the database.
// The host edge is a stand-in and the database a stub that counts; apps/ports.int.test.ts has a real one.
// Run on its own (CI does: xargs -n1 bun test): env and module mocks are process-global.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

/** Where the edge was asked to go, as VM:port, newest last. */
const went: string[] = [];
/** What no one listens on, as VM:port; and the VMs that are gone. */
const closed = new Set<string>();
const edge = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  async fetch(req) {
    const { decodeRouteHint } = await import('../../edge/src/routeHint');
    const [, port, id] = /^(\d+)-([^.]+)/.exec(req.headers.get('host')!)!, vm = id!.at(-1)!.toUpperCase();
    const says = (why: string, status: number) => new Response(why, { status, headers: { 'x-pt-edge-verdict': why } });
    const hint = await decodeRouteHint(req.headers.get('x-pt-route'), req.headers.get('x-pt-route-sig'), id!, { secret: process.env.EDGE_HINT_SECRET! });
    if (!hint?.ports?.includes(Number(port))) return says('port-not-exposed', 404);
    went.push(`${vm}:${port}`);
    if (closed.has(vm)) return says('not-running', 404);
    if (closed.has(`${vm}:${port}`)) return says('upstream-unreachable', 502);
    return new Response(hint.publicHost, { headers: { 'x-pt-edge-served': '1' } });
  },
});
process.env.PT_SBX_DOMAIN = 'sbx-ports.example';
process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.EDGE_HINT_SECRET ||= 'app-ports-hint-secret';
process.env.PT_EDGE_PORT = String(edge.port);

/** The apps there are, by slug, and the names that were asked for. */
let apps: Record<string, { vms: string[]; ports?: Record<string, number>; [column: string]: unknown }> = {};
const asked: string[] = [];
const real = await import('./db/client');
mock.module('./db/client', () => ({
  ...real,
  sql: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!strings.join('').includes('FROM apps')) return [];
    const slug = String(values[0]), app = apps[slug];
    asked.push(slug);
    if (!app) return [];
    const { vms, ports, ...columns } = app;
    return (vms.length ? vms : [null]).map((v) => ({
      sbx_id: v && `sbx_01TEST${v.repeat(20)}`, public_ip: '127.0.0.1', state: 'running', internal_ip: '10.0.0.1', org_id: 'org_a', user_id: null, internal_org: false, deleted_at: null,
      app_port: 80, app_ports: ports ?? null, app_stopped: false, app_sleep: 0, app_id: `app_${slug}`, access_mode: 'public', access_secret_enc: null, well: true, release: 1, ...columns,
    }));
  },
  db: { execute: () => Promise.resolve([]) },
}));
const realConfig = await import('./config');
mock.module('./config', () => ({ ...realConfig, cfgBool: (k: string) => (k === realConfig.K.APPS_ENABLED ? true : realConfig.cfgBool(k)), appsEnabled: () => true }));

const { proxySandboxRequest, resolveSandboxWebSocketUpgrade, PREVIEW_MISS_BURST } = await import('./sandboxProxy');
const { appRouteChanged, routeCache } = await import('./previewRouteCache');
const { __forgetShunnedForTests } = await import('./apps/spread');

const visit = async (label: string, headers: Record<string, string> = {}): Promise<[number, string]> => {
  const host = `${label}.apps.sbx-ports.example`;
  const r = await proxySandboxRequest(new Request(`http://${host}/`, { headers: { host, ...headers } }));
  return [r.status, r.status === 200 ? await r.text() : ''];
};
const visits = async (label: string, n: number) => { went.length = 0; for (let i = 0; i < n; i++) expect((await visit(label))[0]).toBe(200); return new Set(went); };
const expire = () => { for (const e of routeCache.values()) e.until = 0; };

beforeEach(() => { apps = { shop: { vms: ['A'], ports: { admin: 81 } } }; closed.clear(); went.length = 0; asked.length = 0; routeCache.clear(); __forgetShunnedForTests(); });
afterAll(() => { edge.stop(true); });

test('each address goes to its own port, and the app is told the address its visitor used', async () => {
  expect([await visit('shop'), await visit('shop--admin')]).toEqual([[200, 'shop.apps.sbx-ports.example'], [200, 'shop--admin.apps.sbx-ports.example']]);
  expect(went).toEqual(['A:80', 'A:81']);
  const host = 'shop--admin.apps.sbx-ports.example';
  const ws = await resolveSandboxWebSocketUpgrade(new Request(`http://${host}/live`, { headers: { host, upgrade: 'websocket', connection: 'upgrade' } }));
  if (ws.kind !== 'upgrade') throw new Error('a WebSocket was refused');
  ws.data.release?.();
  expect([ws.data.upstreamHeaders.host!.split('-')[0], ws.data.upstreamHeaders['x-forwarded-host']]).toEqual(['81', host]);
});

test('a closed second port keeps nobody from the main one: its VM goes on being chosen there, and is passed over on the port that is closed', async () => {
  apps.shop!.vms = ['A', 'B'];
  closed.add('A:81');
  for (let i = 0; i < 40 && !went.includes('A:81'); i++) expect((await visit('shop--admin'))[0]).toBe(200);
  expect(went.slice(-2)).toEqual(['A:81', 'B:81']);
  expect(await visits('shop', 40)).toEqual(new Set(['A:80', 'B:80']));
  expect(await visits('shop--admin', 40)).toEqual(new Set(['B:81']));
});

test('a closed main port is passed over on the main address alone', async () => {
  apps.shop!.vms = ['A', 'B'];
  closed.add('A:80');
  for (let i = 0; i < 40 && !went.includes('A:80'); i++) expect((await visit('shop'))[0]).toBe(200);
  expect(await visits('shop', 40)).toEqual(new Set(['B:80']));
  expect(await visits('shop--admin', 40)).toEqual(new Set(['A:81', 'B:81']));
});

test('a VM that is gone is passed over on both, whichever found out', async () => {
  apps.shop!.vms = ['A', 'B'];
  closed.add('A');
  for (let i = 0; i < 40 && !went.includes('A:81'); i++) expect((await visit('shop--admin'))[0]).toBe(200);
  expect(await visits('shop', 40)).toEqual(new Set(['B:80']));
});

test('a second port that is closed on the only VM: 503 there, and the main address answers', async () => {
  closed.add('A:81');
  expect([(await visit('shop--admin'))[0], (await visit('shop'))[0]]).toEqual([503, 200]);
});

test('visitors of the main address cost what they did, and those of the other port nothing on top', async () => {
  for (let i = 0; i < 50; i++) await visit('shop');
  expect(asked).toEqual(['shop']);
  for (let i = 0; i < 50; i++) expect((await visit('shop--admin'))[0]).toBe(200);
  expect(asked).toEqual(['shop']);
  expire();
  await Promise.all(Array.from({ length: 20 }, (_, i) => visit(i % 2 ? 'shop' : 'shop--admin')));
  expect(asked).toEqual(['shop', 'shop']);
});

test('a change to the app reaches its other port at once', async () => {
  await visit('shop--admin');
  apps.shop!.vms = ['C']; apps.shop!.ports = { admin: 82 };
  appRouteChanged({ id: 'app_shop', slug: 'shop' });
  went.length = 0;
  await visit('shop--admin');
  expect(went).toEqual(['C:82']);
  apps.shop!.ports = undefined;
  appRouteChanged({ id: 'app_shop', slug: 'shop' });
  expect((await visit('shop--admin'))[0]).toBe(404);
});

test('an app from before, with "--" in its slug, keeps its address: beside an app of the first part, and without one', async () => {
  apps['shop--old'] = { vms: ['B'] };
  apps['lone--old'] = { vms: ['C'] };
  for (const [slug, vm] of [['shop--old', 'B:80'], ['lone--old', 'C:80']] as const) {
    went.length = 0;
    expect(await visit(slug)).toEqual([200, `${slug}.apps.sbx-ports.example`]);
    expect(went).toEqual([vm]);
    // Once seen it is read as any other: one query each time the route is due.
    asked.length = 0;
    for (let i = 0; i < 3; i++) { expire(); await visit(slug); await visit(slug); }
    expect(asked).toEqual([slug, slug, slug]);
  }
});

test('a name the app has not given a port is no app, and is charged to who asks', async () => {
  for (const name of ['shop--other', 'shop--constructor', 'shop--', 'nobody--admin', 'shop--admin--admin']) expect([name, (await visit(name))[0]]).toEqual([name, 404]);
  const from = { 'x-pt-peer-ip': '198.51.100.9' };
  await visit('shop', from);
  asked.length = 0;
  for (let i = 0; i < PREVIEW_MISS_BURST + 20; i++) expect((await visit(`nobody${i}--admin`, from))[0]).toBe(404);
  expect(asked.length).toBeLessThanOrEqual(PREVIEW_MISS_BURST + 5);
});

test('it is stopped, without a VM, and closed to strangers as its app is', async () => {
  const both = async () => { routeCache.clear(); return [(await visit('shop'))[0], (await visit('shop--admin'))[0]]; };
  apps.shop!.app_stopped = true;
  expect(await both()).toEqual([503, 503]);
  apps.shop!.app_stopped = false; apps.shop!.vms = [];
  expect(await both()).toEqual([503, 503]);
  apps.shop!.vms = ['A']; apps.shop!.access_mode = 'token';
  expect(await both()).toEqual([401, 401]);
  expect(went).toEqual([]);
});
