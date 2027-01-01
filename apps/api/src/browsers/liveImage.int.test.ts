// The home region keeps one live template per class (browsers/liveImage.ts keepLiveTemplates),
// against a REAL Postgres:
//   - nothing while browsers.live_image is off everywhere and none exists;
//   - on (here for one org), each class gets one, derived from the ready headless template as a
//     global template by an admin, with its recipe's capture env; a second pass derives nothing;
//   - the next bake starts LIVE_REBAKE_LEAD_MS before the newest ages out, and the older one stays
//     until it is past the maximum age;
//   - a live template that can no longer serve (too old, or the flag off everywhere) is deleted
//     through the templates route, which refuses while a sandbox uses it (kept, retried);
//   - only the home region bakes or deletes.
//
// The templates route is faked at its one entry point: a derive lands a ready row as the real one
// does, a delete deprecates the row or answers 409 for one marked in use. The headless template's
// name is unique to this run, so the live recipes (named from it) are too.
// Installs module mocks: run in its own process.
//
// Run: `bun test src/browsers/liveImage.int.test.ts`
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, setSystemTime } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';

const pg = intPg(2);
const run = `${process.pid.toString(36)}${Date.now().toString(36)}`;
const PARENT = `zztest-browser-${run}`;

const realImage = await import('./image');
mock.module('./image', () => ({ ...realImage, BROWSER_TEMPLATE: PARENT }));
let home = true;
const realCpRegion = await import('../cpRegion');
mock.module('../cpRegion', () => ({ ...realCpRegion, isHomeRegion: () => home }));

const requests: { method: string; path: string; body: any; auth: any }[] = [];
const inUse = new Set<string>();
// When set, the derive route refuses (as with no healthy host), without a row.
let refuseDerive = false;
const realTemplates = await import('../api/templates');
mock.module('../api/templates', () => ({
  ...realTemplates,
  templatesRoute: new Hono<any>()
    .post('/:id/derive', async (c: any) => {
      const body = await c.req.json();
      requests.push({ method: 'POST', path: c.req.path, body, auth: c.get('auth') });
      if (refuseDerive) return c.json({ error: 'no healthy host available', code: 'unavailable' }, 503);
      const id = `tpl_zztest_${run}_live_${Math.random().toString(36).slice(2, 10)}`;
      await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, capture, capture_env, created_at)
               VALUES (${id}, ${body.name}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 2, 2048, 10, 'ready', 'stateful', ${pg.json(body.capture_env)}, now())`;
      return c.json({ id, name: body.name, parent_id: c.req.param('id'), state: 'ready' }, 201);
    })
    .delete('/:id', async (c: any) => {
      const id = c.req.param('id');
      requests.push({ method: 'DELETE', path: c.req.path, body: null, auth: c.get('auth') });
      if (inUse.has(id)) return c.json({ error: 'template still in use by 1 sandbox(es); delete those first', code: 'template_in_use', in_use: 1 }, 409);
      await pg`UPDATE templates SET state = 'deprecated' WHERE id = ${id}`;
      return c.json({ id, state: 'deprecated' });
    }),
}));

const { keepLiveTemplates, liveTemplateNow, liveRecipe, liveRecipeId, LIVE_CLASSES, LIVE_REBAKE_LEAD_MS, __setFleetForTest, __resetKeeperForTest } = await import('./liveImage');
const { K, __setConfigValueForTest, loadConfig } = await import('../config');

const HOUR = 3_600_000;
const seed = async (name: string, ageMs: number, state = 'ready') => {
  const id = `tpl_zztest_${run}_seed_${Math.random().toString(36).slice(2, 10)}`;
  await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, created_at)
           VALUES (${id}, ${name}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 2, 2048, 10, ${state}, now() - ${`${Math.round(ageMs / 1000)} seconds`}::interval)`;
  return id;
};
const live = async () => (await pg`SELECT id, name, state, capture_env FROM templates WHERE org_id IS NULL AND name LIKE 'live-browser-%' ORDER BY created_at`) as unknown as
  { id: string; name: string; state: string; capture_env: Record<string, string> }[];
const derives = () => requests.filter((r) => r.method === 'POST');
const deletes = () => requests.filter((r) => r.method === 'DELETE').map((r) => r.path.slice(1));
const on = () => __setConfigValueForTest(K.ORG_OVERRIDES, { org_zztest_live: { browserLiveImage: true } });

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  // This file's DB sees no live template but its own.
  await pg`UPDATE templates SET state = 'deprecated' WHERE org_id IS NULL AND name LIKE 'live-browser-%'`;
});
// Every ready host qualifies (Intel with RDRAND) unless a test says otherwise.
beforeEach(() => { __setFleetForTest([true]); __resetKeeperForTest(); });
afterEach(async () => {
  for (const k of [K.ORG_OVERRIDES, K.BROWSERS_LIVE_IMAGE, K.BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS, K.BROWSERS_LIVE_IMAGE_ANY_CPU]) __setConfigValueForTest(k, undefined);
  __setFleetForTest(null);
  __resetKeeperForTest();
  setSystemTime();
  refuseDerive = false;
  home = true;
  requests.length = 0;
  inUse.clear();
  if (DB_READY) await pg`DELETE FROM templates WHERE org_id IS NULL AND (name = ${PARENT} OR name LIKE 'live-browser-%')`;
});
afterAll(async () => {
  if (DB_READY) await pg`DELETE FROM templates WHERE id LIKE ${`tpl_zztest_${run}%`}`;
  await pg.end();
});

describe('the home region keeps one live template per class', () => {
  dbTest('off everywhere with none: nothing is read into a request, nothing is baked', async () => {
    await seed(PARENT, HOUR);
    await keepLiveTemplates();
    expect(requests).toEqual([]);
    expect(await live()).toEqual([]);
  });

  dbTest('on for one org: one per class, derived from the ready headless template, global, as an admin, with its recipe; a second pass bakes nothing', async () => {
    on();
    // The headless template is not ready: nothing to derive from.
    await keepLiveTemplates();
    expect(derives()).toEqual([]);
    const parent = await seed(PARENT, HOUR);
    await keepLiveTemplates();
    expect(derives().map((r) => r.path)).toEqual([`/${parent}/derive`, `/${parent}/derive`]);
    for (const r of derives()) {
      expect(r.auth).toMatchObject({ role: 'admin', apiKeyId: null, orgId: expect.any(String) });
      expect(r.body.global).toBe(true);
    }
    const rows = await live();
    expect(rows.map((r) => r.name.replace(/-\d{12}$/, '')).sort()).toEqual(LIVE_CLASSES.map((c) => `live-browser-${liveRecipeId(c)}`).sort());
    for (const cls of LIVE_CLASSES) {
      const row = rows.find((r) => r.name.startsWith(`live-browser-${liveRecipeId(cls)}-`))!;
      expect(row.capture_env).toEqual(liveRecipe(cls).capture_env);
      // The bake time is in the name: UTC, to the minute.
      expect(row.name).toMatch(new RegExp(`-${new Date().toISOString().slice(0, 13).replace(/[-T]/g, '')}\\d{2}$`));
    }
    expect(liveRecipe('us-en-managed').capture_env).toMatchObject({ PT_BROWSER_CAPTURE: '1', PT_BROWSER_LIVE_CLASS: 'us-en-managed',
      PT_BROWSER_LAUNCH_FLAGS: '--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic' });
    expect(liveRecipe('us-en-bare').capture_env.PT_BROWSER_LAUNCH_FLAGS).toBeUndefined();
    requests.length = 0;
    await keepLiveTemplates();
    expect(requests).toEqual([]);
    // Another region never bakes.
    await pg`DELETE FROM templates WHERE org_id IS NULL AND name LIKE 'live-browser-%'`;
    home = false;
    await keepLiveTemplates();
    expect(requests).toEqual([]);
  });

  dbTest('the next bake starts before the newest ages out; the older one serves until its maximum age, then goes once no sandbox uses it', async () => {
    on();
    __setConfigValueForTest(K.BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS, 24);
    await seed(PARENT, HOUR);
    const name = (cls: 'us-en-bare' | 'us-en-managed', ageMs: number) =>
      `live-browser-${liveRecipeId(cls)}-${new Date(Date.now() - ageMs).toISOString().slice(0, 16).replace(/[-T:]/g, '')}`;
    // bare: inside the lead (23.5 h): baked again, kept. managed: young (2 h): nothing.
    const bareOld = await seed(name('us-en-bare', 23.5 * HOUR), 23.5 * HOUR);
    await seed(name('us-en-managed', 2 * HOUR), 2 * HOUR);
    await keepLiveTemplates();
    expect(derives().length).toBe(1);
    expect(derives()[0].body.name).toStartWith(`live-browser-${liveRecipeId('us-en-bare')}-`);
    expect(deletes()).toEqual([]);
    expect(LIVE_REBAKE_LEAD_MS).toBe(HOUR);
    // Past the maximum age and in use: refused, kept, asked again on the next pass.
    await pg`UPDATE templates SET created_at = now() - interval '25 hours' WHERE id = ${bareOld}`;
    inUse.add(bareOld);
    requests.length = 0;
    await keepLiveTemplates();
    expect(derives()).toEqual([]);
    expect(deletes()).toEqual([bareOld]);
    expect((await live()).find((r) => r.id === bareOld)!.state).toBe('ready');
    inUse.clear();
    requests.length = 0;
    await keepLiveTemplates();
    expect(deletes()).toEqual([bareOld]);
    expect((await live()).find((r) => r.id === bareOld)!.state).toBe('deprecated');
  });

  dbTest('an older recipe of a class, and every live template once the flag is off everywhere, is deleted', async () => {
    on();
    await seed(PARENT, HOUR);
    const stale = await seed('live-browser-us-en-bare-00000000-202612010000', 2 * HOUR);
    await keepLiveTemplates();
    expect(deletes()).toEqual([stale]);
    const current = (await live()).filter((r) => r.state === 'ready').map((r) => r.id);
    expect(current.length).toBe(2);
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
    requests.length = 0;
    // Off everywhere: the ones just baked stay until an hour old (the operator path or a check may
    // be using one), then go.
    await keepLiveTemplates();
    expect(requests).toEqual([]);
    await pg`UPDATE templates SET created_at = now() - interval '2 hours' WHERE id IN ${pg(current)}`;
    __resetKeeperForTest();
    await keepLiveTemplates();
    expect(derives()).toEqual([]);
    expect(deletes().sort()).toEqual([...current].sort());
    expect((await live()).filter((r) => r.state === 'ready')).toEqual([]);
  });

  dbTest('off everywhere, the keeper looks for live templates at boot and then every 6 h, not every pass', async () => {
    await seed(PARENT, HOUR);
    await keepLiveTemplates();
    const stale = await seed(`live-browser-${liveRecipeId('us-en-bare')}-202612010000`, 3 * HOUR);
    await keepLiveTemplates();
    expect(deletes()).toEqual([]);
    setSystemTime(new Date(Date.now() + 6 * HOUR + 60_000));
    await keepLiveTemplates();
    expect(deletes()).toEqual([stale]);
  });

  dbTest('no bake where a host does not qualify (AMD, or Intel without RDRAND): no create could use it, and every host would capture it', async () => {
    on();
    await seed(PARENT, HOUR);
    for (const fleet of [[false], [true, false], []]) {
      __setFleetForTest(fleet);
      await keepLiveTemplates();
      expect(derives()).toEqual([]);
    }
    __setFleetForTest([true, true]);
    await keepLiveTemplates();
    expect(derives().length).toBe(2);
  });

  dbTest('on any CPU for an org that has live images: hosts that do not qualify are baked for; the grant alone, or with no ready host, bakes nothing', async () => {
    await seed(PARENT, HOUR);
    __setFleetForTest([false, false]);
    // The grant alone (live images off): nothing to bake for.
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_zztest_live: { browserLiveImageAnyCpu: true } });
    await keepLiveTemplates();
    expect(derives()).toEqual([]);
    // Live images for one org and the grant for another: still none.
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_zztest_live: { browserLiveImage: true }, org_zztest_other: { browserLiveImageAnyCpu: true } });
    await keepLiveTemplates();
    expect(derives()).toEqual([]);
    // No ready host: none.
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_zztest_live: { browserLiveImage: true, browserLiveImageAnyCpu: true } });
    __setFleetForTest([]);
    await keepLiveTemplates();
    expect(derives()).toEqual([]);
    // Both for one org, on AMD hosts: one per class.
    __setFleetForTest([false, false]);
    await keepLiveTemplates();
    expect(derives().length).toBe(2);
  });

  dbTest('a refused bake waits 10 min before the next, then 20; a headless template still building is no refusal', async () => {
    on();
    // Still building: waited for, then baked at once when ready.
    await keepLiveTemplates();
    expect(derives()).toEqual([]);
    await seed(PARENT, HOUR);
    refuseDerive = true;
    const T = Date.now(), at = (min: number) => setSystemTime(new Date(T + min * 60_000));
    await keepLiveTemplates();
    expect(derives().length).toBe(2);
    requests.length = 0;
    await keepLiveTemplates();
    at(9);
    await keepLiveTemplates();
    expect(derives()).toEqual([]);
    at(11);
    await keepLiveTemplates();
    expect(derives().length).toBe(2);
    requests.length = 0;
    at(11 + 15);
    await keepLiveTemplates();
    expect(derives()).toEqual([]);
    refuseDerive = false;
    at(11 + 21);
    await keepLiveTemplates();
    expect(derives().length).toBe(2);
    expect((await live()).filter((r) => r.state === 'ready').length).toBe(2);
  });

  dbTest('the operator path names the class\'s newest live template, and bakes one when there is none, whatever the flag', async () => {
    const parent = await seed(PARENT, HOUR);
    const made = await liveTemplateNow('us-en-bare');
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ state: 'ready', parent_id: parent, recipe: liveRecipeId('us-en-bare') });
    const again = await liveTemplateNow('us-en-bare');
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: made.body.id, state: 'ready', recipe: liveRecipeId('us-en-bare') });
    expect(derives().length).toBe(1);
  });
});

describe('the hosts\' CPUs, as the keeper and a create read them', () => {
  dbTest('every ready host must be Intel offering RDRAND, read from the host rows: one AMD host stops the bakes', async () => {
    on();
    await seed(PARENT, HOUR);
    const host = async (cpuModel: string, ecx: number) => {
      const id = `host_zztest_${run}_${Math.random().toString(36).slice(2, 8)}`;
      await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, metadata)
               VALUES (${id}, 'zztest-dc', 'tz', '203.0.113.98', 'ready', 0, 0, 0, now(), now(),
                       ${pg.json({ cpuModel, cpuFeatures: { '0x1.0.ecx': ecx, '0x7.0.ebx': 0 } })})`;
      return id;
    };
    const ids = [await host('Intel(R) Xeon(R) CPU E5-2620 v3 @ 2.40GHz', 0x7ffa3203)];
    try {
      // The other ready hosts of this database, if any, are not this test's: only on its own.
      const others = Number((await pg`SELECT count(*)::int n FROM hosts WHERE state = 'ready' AND id NOT IN ${pg(ids)}`)[0].n);
      if (others) return;
      ids.push(await host('AMD EPYC 8434P 48-Core Processor', 0x7ffa3203));
      __setFleetForTest(null);
      await keepLiveTemplates();
      expect(derives()).toEqual([]);
      // Intel without RDRAND (bit 30 of CPUID 1 ECX) does not qualify either.
      await pg`UPDATE hosts SET metadata = ${pg.json({ cpuModel: 'Intel(R) Xeon(R) Gold 6338', cpuFeatures: { '0x1.0.ecx': 0x7ffa3203 & ~(1 << 30) } })} WHERE id = ${ids[1]}`;
      __setFleetForTest(null);
      await keepLiveTemplates();
      expect(derives()).toEqual([]);
      await pg`DELETE FROM hosts WHERE id = ${ids[1]}`;
      __setFleetForTest(null);
      await keepLiveTemplates();
      expect(derives().length).toBe(2);
    } finally {
      await pg`DELETE FROM hosts WHERE id IN ${pg(ids)}`;
    }
  });
});
