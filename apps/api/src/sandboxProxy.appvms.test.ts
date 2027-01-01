// What a visit to an app costs the database: one query for as long as the route
// is cached, however many VMs serve it, and none while it is.
// The database is a stub that counts. Run on its own (CI does: xargs -n1 bun test).
import { beforeEach, expect, mock, test } from 'bun:test';

process.env.PT_SBX_DOMAIN = 'sbx-vms.example';
process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.EDGE_HINT_SECRET ||= 'app-vms-hint-secret';

let vms = ['A'];
/** What happens while a route is being read, once. */
let meanwhile: (() => void) | null = null;
const asked: string[] = [];
const real = await import('./db/client');
const note = (q: string) => { asked.push(q.replace(/\s+/g, ' ').trim().slice(0, 60)); };
mock.module('./db/client', () => ({
  ...real,
  sql: async (strings: TemplateStringsArray) => {
    note(strings.join('?'));
    // public_ip null: a visitor who is let in gets 503 not-placed, and nothing is dialled.
    const read = [...vms], then = meanwhile;
    meanwhile = null;
    if (then) { await Bun.sleep(1); then(); }
    return strings.join('').includes('FROM apps') ? read.map((v) => ({ sbx_id: `sbx_01TEST${v.repeat(20)}`, public_ip: null, state: 'running', internal_ip: null, org_id: 'org_a', user_id: null,
      internal_org: false, deleted_at: null, app_port: 80, app_stopped: false, app_org_id: 'org_a', app_id: 'app_a', access_mode: 'public', access_secret_enc: null, well: true })) : [];
  },
  db: { execute: async (q: unknown) => { note(String(q)); return []; } },
}));
const realConfig = await import('./config');
mock.module('./config', () => ({
  ...realConfig,
  cfgBool: (key: string) => (key === realConfig.K.APPS_ENABLED ? true : realConfig.cfgBool(key)),
  appsEnabled: () => true,
}));
const { proxySandboxRequest } = await import('./sandboxProxy');
const { ROUTE_CACHE_MAX_ENTRIES, __indexedSandboxes, cacheRoute, forgetPreviewRoute, routeCache } = await import('./previewRouteCache');

const host = 'shop.apps.sbx-vms.example';
const visit = async () => { const r = await proxySandboxRequest(new Request(`http://${host}/`, { headers: { host } })); expect(await r.text()).toContain('not-placed'); };
beforeEach(() => { routeCache.clear(); asked.length = 0; });

for (const n of [1, 20]) {
  test(`${n} VM${n > 1 ? 's' : ''}: one query for fifty visits`, async () => {
    vms = [...'ABCDEFGHJKMNPQRSTVWX'].slice(0, n);
    for (let i = 0; i < 50; i++) await visit();
    expect(asked).toHaveLength(1);
    routeCache.get('app:shop')!.until = 0;
    await visit();
    expect(asked).toHaveLength(2);
  });
}

test('a change while its route is being read: that visitor too is sent to what serves by then', async () => {
  const { appRouteChanged } = await import('./previewRouteCache');
  vms = ['A', 'B'];
  meanwhile = () => { vms = ['C']; appRouteChanged({ id: 'app_a', slug: 'shop' }); };
  await visit();
  expect(asked).toHaveLength(2);
  expect(routeCache.get('app:shop')!.row.sbxId).toBe(`sbx_01TEST${'C'.repeat(20)}`);
});

test('a change to any of its VMs drops the route', async () => {
  vms = ['A', 'B', 'C'];
  await visit();
  forgetPreviewRoute(`sbx_01TEST${'C'.repeat(20)}`);
  await visit();
  expect(asked).toHaveLength(2);
});

test('with the cache full, a change to a VM still drops the route it is cached for, and the index grows no larger than the cache', () => {
  const vm = (i: number, n: number) => `sbx_${i}X${n}`;
  const until = Date.now() + 60_000, before = __indexedSandboxes();
  // Three VMs each: the index would hold three times what the cache does.
  const total = ROUTE_CACHE_MAX_ENTRIES + 500;
  for (let i = 0; i < total; i++) cacheRoute(`app:s${i}`, { row: { sbxId: vm(i, 0), vms: [0, 1, 2].map((n) => ({ sbxId: vm(i, n) })) }, until });
  expect(routeCache.size).toBe(ROUTE_CACHE_MAX_ENTRIES);
  expect(__indexedSandboxes()).toBe(before + 3 * ROUTE_CACHE_MAX_ENTRIES);
  for (const i of [500, 20_000, total - 1]) {
    expect(routeCache.has(`app:s${i}`)).toBe(true);
    forgetPreviewRoute(vm(i, 2));
    expect(routeCache.has(`app:s${i}`)).toBe(false);
  }
  expect(__indexedSandboxes()).toBe(before + 3 * (ROUTE_CACHE_MAX_ENTRIES - 3));
});
