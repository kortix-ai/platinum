// An app whose host is lost: a new VM on another host, by the real verdict
// (reconciler.ts), the real monitor and deploy worker, over a real Postgres
// (apps/testRig.ts). The hosts are stood in for. And what no host can do now,
// which an app waits for, and how long it waits for a host to end a VM.
// Run: bun test src/apps/lostHost.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, setSystemTime } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { proxyAdmissionStats, proxyWebSocketStats } from '../proxyAdmission';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { isShunned } from './spread';
import { Rig, openAppSocket, serveAppSockets } from './testRig';

// Volumes need object storage configured (config.ts volumesAvailable); nothing here reaches it.
process.env.PT_S3_BUCKET ||= 'apps-volumes-test';
process.env.PT_S3_ENDPOINT ||= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ||= 'test';
process.env.PT_S3_SECRET_KEY ||= 'test';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let other = '';
let monitorPass: typeof import('./monitor').monitorPass;
let HEALTH: typeof import('./monitor').HEALTH;
let TUNING: typeof import('./worker').TUNING;
let reconciler: typeof import('../reconciler');
let was: Partial<typeof TUNING>;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  other = await rig.addHost();
  await pg`UPDATE hosts SET vol_v = 9, family = 'rig', metadata = metadata || ${pg.json({ sharedfsV: 1 })} WHERE id IN (${rig.host}, ${other})`;
  ({ TUNING } = await import('./worker'));
  was = { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000, bootMaxMs: 10 * 60_000, roomMs: 60_000, perProcess: 4 };
  Object.assign(TUNING, was);
  ({ monitorPass, HEALTH } = await import('./monitor'));
  reconciler = await import('../reconciler');
});
afterEach(async () => {
  rig.answers.clear(); rig.holdBoots = rig.holdDeletes = false; rig.full.clear(); rig.dark.clear();
  if (!DB_READY) return;
  Object.assign(TUNING, was);
  reconciler.__setListeningSinceForTest(null);
  (await import('./worker')).__setAppsPlatformForTests(null);
  (await import('./monitor')).__setMonitorPlatformForTests(null);
  for (const { id } of await pg`SELECT id FROM apps WHERE org_id = ${rig.org} AND deleted_at IS NULL`) {
    await rig.call('DELETE', `/${id}`); await rig.settled(id, 10_000).catch(() => {});
  }
});
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM volume_mounts WHERE org_id = ${rig.org}`;
    await pg`DELETE FROM volumes WHERE org_id = ${rig.org}`;
    await rig.down();
  }
  await pg.end();
});

const at = (ms: number) => new Date(Date.now() + ms);
const MIN = 60_000;
const vmRow = async (id: string) => (await pg`SELECT state, host_id, deleted_at, error_message FROM sandboxes WHERE id = ${id}`)[0] as any;
const runtime = async (id: string) => (await pg`SELECT * FROM app_runtime WHERE app_id = ${id}`)[0] as any;
const serving = async (id: string) => pg`SELECT v.sandbox_id AS vm, s.host_id AS host FROM app_vms v JOIN sandboxes s ON s.id = v.sandbox_id AND s.state = 'running' AND s.deleted_at IS NULL WHERE v.app_id = ${id} AND v.state = 'serving' ORDER BY v.created_at` as Promise<any[]>;
const releases = async (id: string) => Number((await pg`SELECT count(*) AS n FROM app_deployments WHERE app_id = ${id}`)[0]!.n);
const told = (vm: string, op: string) => pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${vm} AND op = ${op}`;
/** A live app, every VM of it on the first host. */
async function live(release: string, extra: Record<string, unknown> = {}): Promise<{ id: string; slug: string; d: string; vm: string }> {
  rig.full.add(other);
  await rig.until('one host to take VMs', async () => (await pg`SELECT 1 FROM hosts WHERE id = ${other} AND state = 'draining'`).length);
  const a = await rig.create('web:1', release, extra);
  const d = await rig.ended(a.d);
  expect(d.status).toBe('live');
  await rig.settled(a.id);
  await monitorPass();
  return { ...a, vm: d.sandbox_id };
}
/** From here the other host takes VMs, too or alone. */
async function open(): Promise<void> {
  rig.full.delete(other);
  await rig.until('the other host to take VMs', async () => (await pg`SELECT 1 FROM hosts WHERE id = ${other} AND state = 'ready'`).length);
}
/** From here no host takes a VM. */
async function noRoom(): Promise<void> {
  rig.full.add(rig.host); rig.full.add(other);
  await rig.until('no host to take VMs', async () => !(await pg`SELECT 1 FROM hosts WHERE id = ANY(${[rig.host, other]}) AND state = 'ready'`).length);
}
/** A shared volume of the organization: any host can mount it, beside whatever else does. */
async function sharedVolume(): Promise<string> {
  const id = `vol_${ulid()}`;
  await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, fs_type) VALUES (${id}, ${rig.org}, ${id.toLowerCase().replace('_', '-')}, 1, 'available', 'vol', 'vold', 'sharedfs')`;
  return id;
}
/** It fell asleep an hour ago, and all that another host needs to wake it was stored. */
async function asleep(vm: string): Promise<void> {
  const gen = `1700000000000-${'a'.repeat(32)}`, key = (n: string) => `snaps/${vm}/generations/${gen}/${n}`;
  await pg`UPDATE sandboxes SET state = 'stopped', stopped_at = now() - interval '1 hour', snap_refs_uploaded_at = now(), snap_refs_generation = ${gen}, snap_refs_rootfs_key = ${key('rootfs.json')}, snap_refs_mem_key = ${key('mem.json')},
    snap_refs_sidecar_key = ${key('sidecar.tar')}, snap_refs_descriptor_key = ${key('resume-v2.json')}, snap_refs_bucket = 'b', snap_refs_descriptor_etag = 'e',
    snap_refs_rootfs_size = 1048576, snap_refs_mem_size = 1048576, snap_refs_sidecar_size = 1024 WHERE id = ${vm}`;
}
/** What the reconciler does about these VMs on each of its passes. */
const verdict = async (...vms: string[]) => { for (const vm of vms) await reconciler.reconcileLostHostSandboxes(vm); };
/** The first host is back, and lists the disks it still has. */
async function back(dirs: string[]): Promise<void> {
  const { hostsRoute } = await import('../api/hosts');
  const api = new Hono<{ Variables: { auth: any } }>();
  api.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId: rig.host, apiKeyId: 'key_test', orgId: 'org_admin' }); await next(); });
  api.route('/h', hostsRoute);
  const [host] = await pg`SELECT * FROM hosts WHERE id = ${rig.host}`;
  const r = await api.request(`/h/${rig.host}/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ vms: [], diskJailDirs: dirs }) });
  expect(r.status).toBe(200);
  // What a real one says of its size and its parts besides, and this one did not.
  await pg`UPDATE hosts SET ${pg({ ...host, state: 'ready', last_heartbeat: new Date() })} WHERE id = ${rig.host}`;
  rig.dark.delete(rig.host);
}

describe('an app on a host that is lost', () => {
  dbTest('serves again from another host; the old VM is deleted, and stays so when its host is back', async () => {
    const a = await live('x');
    await open();
    await rig.loseHost(rig.host);
    await verdict(a.vm);
    expect(await vmRow(a.vm)).toMatchObject({ state: 'failed-start', host_id: rig.host });
    await monitorPass();
    const [now] = await rig.until('it to serve from the other host', async () => { const s = await serving(a.id); return s.length === 1 && s[0].host === other && s; });
    await rig.until('a visitor to be answered', async () => (await rig.visit(a.slug)).body === `sandbox ${now.vm}`);
    expect(await told(a.vm, 'sandbox.start')).toHaveLength(0);
    await rig.settled(a.id);
    expect((await vmRow(a.vm)).deleted_at).not.toBeNull();
    const billed = () => pg`SELECT id FROM billing_events WHERE sandbox_id = ${a.vm}`;
    const bill = (await billed()).length;

    await back([a.vm]);
    await rig.until('its host to have deleted it', async () => (await vmRow(a.vm)).state === 'deleted');
    for (const m of [1, 5, 60]) await monitorPass(at(m * MIN));
    expect((await rig.vms()).map((v) => v.id)).toEqual([now.vm]);
    expect(await told(a.vm, 'sandbox.start')).toHaveLength(0);
    expect(await pg`SELECT 1 FROM sandbox_billing_watermark WHERE sandbox_id = ${a.vm} AND finalized_at IS NULL`).toHaveLength(0);
    expect(await billed()).toHaveLength(bill);
    expect((await rig.visit(a.slug)).body).toBe(`sandbox ${now.vm}`);
  });

  dbTest('a visitor with an open WebSocket to the old VM is let go once that is given up, and meets the new one', async () => {
    const a = await live('x');
    await open();
    const cp = await serveAppSockets(), ws = await openAppSocket(cp.port!, a.slug);
    await rig.loseHost(rig.host);
    await ws.echo('cut off from the platform, it still answers this visitor');
    await verdict(a.vm);
    await monitorPass();
    await rig.until('it to serve from the other host', async () => { const s = await serving(a.id); return s.length === 1 && s[0].host === other; });
    await rig.until('the visitor to be let go', async () => ws.closed, 12_000);
    expect(ws.closed).toEqual({ code: 1001, reason: 'the app runs elsewhere now' });
    await (await openAppSocket(cp.port!, a.slug)).echo('the new one');
    void cp.stop(true);
  });

  dbTest('of several VMs only the one on that host is made again: no release, and the other is not touched', async () => {
    const a = await live('x');
    await pg`UPDATE apps SET replicas = 2 WHERE id = ${a.id}`;
    rig.full.add(rig.host); rig.full.delete(other);
    await rig.until('the other host to take VMs alone', async () => (await pg`SELECT 1 FROM hosts WHERE (id = ${other} AND state = 'ready') OR (id = ${rig.host} AND state = 'draining')`).length === 2);
    await monitorPass();
    const [, well] = await rig.until('two VMs', async () => { const s = await serving(a.id); return s.length === 2 && s; });
    expect(well.host).toBe(other);
    // Its last recovery is spent: that says nothing about a VM on another host.
    await pg`UPDATE app_vms SET restarts = ${HEALTH.maxRecoveries - 1} WHERE sandbox_id = ${a.vm}`;
    await rig.loseHost(rig.host);
    await verdict(a.vm);
    await monitorPass();
    const now = await rig.until('two VMs on the other host', async () => { const s = await serving(a.id); return s.length === 2 && s.every((v) => v.host === other) && s; });
    expect(now.map((v) => v.vm)).toContain(well.vm);
    expect(await releases(a.id)).toBe(1);
    expect(await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${well.vm} AND op <> 'sandbox.create'`).toHaveLength(0);
    await rig.settled(a.id);
    expect((await vmRow(a.vm)).deleted_at).not.toBeNull();
  });

  dbTest('with a volume it keeps its VM: a second one on its disk would be worse than being down', async () => {
    // A shared one: another host could mount it too, so nothing but the rule keeps a second VM from it.
    const vol = await sharedVolume();
    const a = await live('x', { volumes: { '/data': { volume: vol } } });
    expect(await pg`SELECT 1 FROM volume_mounts WHERE sandbox_id = ${a.vm} AND volume_id = ${vol}`).toHaveLength(1);
    await open();
    await rig.loseHost(rig.host);
    await verdict(a.vm);
    for (const m of [0, 3, 10, 30]) await monitorPass(at(m * MIN));
    expect([await releases(a.id), (await vmRow(a.vm)).deleted_at, (await rig.vms()).map((v) => v.id)]).toEqual([1, null, [a.vm]]);
    // Its host is asked for it again and again: that is no fault of the app's, and none of its tries.
    expect(await runtime(a.id)).toMatchObject({ restarts: 0, health: 'unhealthy', detail: expect.stringMatching(/^the VM is stopped, and its start waits: ./) });
    // Its host is back: so is it, with what it had.
    await back([a.vm]);
    await monitorPass(at(120 * MIN));
    await rig.until('the same VM to run', async () => (await vmRow(a.vm)).state === 'running');
  });

  dbTest('its owner restarts it: another VM, not the old host asked once more', async () => {
    const a = await live('x');
    await open();
    await rig.loseHost(rig.host);
    await verdict(a.vm);
    expect((await rig.call('POST', `/${a.id}/restart`)).status).toBeLessThan(300);
    await rig.until('it to serve from the other host', async () => { const s = await serving(a.id); return s.length === 1 && s[0].host === other; });
    expect(await releases(a.id)).toBe(2);
  });

  dbTest('its owner restarted it before the host was given up: the stop that no one answers does not keep it down', async () => {
    const a = await live('x');
    await open();
    await rig.loseHost(rig.host, 6 * MIN);
    expect((await rig.call('POST', `/${a.id}/restart`)).status).toBeLessThan(300);
    await rig.until('it to be told to stop', async () => (await vmRow(a.vm)).state === 'stopping');
    for (const m of [0, 1, 3]) await monitorPass(at(m * MIN));
    expect([(await vmRow(a.vm)).state, await releases(a.id)]).toEqual(['stopping', 1]);
    await rig.loseHost(rig.host);
    await verdict(a.vm);
    await monitorPass(at(4 * MIN));
    await rig.until('it to serve from the other host', async () => { const s = await serving(a.id); return s.length === 1 && s[0].host === other; });
    await rig.settled(a.id);
    expect((await vmRow(a.vm)).deleted_at).not.toBeNull();
    expect(await runtime(a.id)).toMatchObject({ detail: null });
  });

  dbTest('asleep it stays when a stored copy can wake elsewhere, and gets another VM when none can', async () => {
    const a = await live('x', { sleep_after_minutes: 5 });
    await monitorPass();
    await asleep(a.vm);
    const { platform } = await import('./platform');
    expect(await platform.wakesElsewhere(a.vm)).toBe(true);
    await open();
    await rig.loseHost(rig.host);
    for (const m of [0, 5]) await monitorPass(at(m * MIN));
    expect([await releases(a.id), (await runtime(a.id)).health]).toEqual([1, 'sleeping']);
    // It was uploaded for an earlier stop: nothing to wake.
    await pg`UPDATE sandboxes SET snap_refs_uploaded_at = now() - interval '2 hours' WHERE id = ${a.vm}`;
    await monitorPass();
    await rig.until('it to serve from the other host', async () => { const s = await serving(a.id); return s.length === 1 && s[0].host === other; });
  });
});

describe('a visit to an app that sleeps on a host which will not start it again', () => {
  const sleeps = async (extra: Record<string, unknown> = {}) => {
    const a = await live('x', { sleep_after_minutes: 5, ...extra });
    await monitorPass();
    await asleep(a.vm);
    await open();
    return a;
  };
  const silent = async (host = rig.host) => { rig.dark.add(host); await pg`UPDATE hosts SET last_heartbeat = now() - interval '40 seconds' WHERE id = ${host}`; };
  const drained = async () => { rig.full.add(rig.host); await rig.until('its host to take no VM', async () => (await pg`SELECT 1 FROM hosts WHERE id = ${rig.host} AND state = 'draining'`).length); };
  const claimed = async (vm: string) => (await pg`SELECT lifecycle_claimed_at::text AS at FROM sandboxes WHERE id = ${vm}`)[0]!.at;

  for (const [host, away] of [['is silent', silent], ['takes no VM', drained]] as const) dbTest(`which ${host}: the same VM answers it on another host, one start for all who come, each with its own request`, async () => {
    const { proxySandboxRequest } = await import('../sandboxProxy');
    const a = await sleeps(), own = `${a.slug}.example.com`;
    await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at) VALUES (${`dom_${a.id}`}, ${a.id}, ${rig.org}, ${own}, 't', 'verified', now())`;
    await away();
    const seen = rig.seen.length;
    const answers = await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => rig.request(a.slug, `/${i}`, { method: 'POST', body: `body ${i}` })),
      proxySandboxRequest(new Request(`http://${own}/own`, { headers: { host: own } })),
    ]);
    expect(await Promise.all(answers.map(async (r) => [r.status, await r.text()]))).toEqual(answers.map(() => [200, `sandbox ${a.vm}`]));
    expect(rig.seen.slice(seen).map((s) => `${s.path} ${s.body}`).sort()).toEqual([...Array.from({ length: 10 }, (_, i) => `/${i} body ${i}`), '/own ']);
    expect(proxyAdmissionStats().active).toBe(0);
    expect(await vmRow(a.vm)).toMatchObject({ state: 'running', host_id: other });
    expect([(await told(a.vm, 'sandbox.start')).length, await releases(a.id)]).toEqual([1, 1]);
    await monitorPass();
    expect((await runtime(a.id)).health).toBe('healthy');
    expect((await rig.visit(a.slug)).status).toBe(200);
  });

  dbTest('a WebSocket wakes it too, but not one that says it is no use of the app', async () => {
    const a = await sleeps(), srv = await serveAppSockets();
    await silent();
    try {
      await expect(openAppSocket(srv.port!, a.slug, { 'x-pt-activity': 'none' })).rejects.toThrow();
      expect([(await vmRow(a.vm)).state, isShunned(a.vm, 8080)], 'it does not keep the next visitor away').toEqual(['stopped', false]);
      // Nor does one who has left already.
      const before = await claimed(a.vm);
      expect(await (await import('./wakeElsewhere')).wakeElsewhere(a.vm, AbortSignal.abort())).toBe(false);
      await Bun.sleep(300);
      expect([(await vmRow(a.vm)).state, await claimed(a.vm)]).toEqual(['stopped', before]);
      await (await openAppSocket(srv.port!, a.slug)).echo('hello');
      expect(proxyWebSocketStats().active).toBe(1);
      expect(await vmRow(a.vm)).toMatchObject({ state: 'running', host_id: other });
    } finally { srv.stop(true); }
  });

  dbTest('nothing stored to wake it from: every visitor is told at once, and it is asked for once in a while, not each time', async () => {
    const a = await sleeps();
    await pg`UPDATE sandboxes SET snap_refs_uploaded_at = now() - interval '2 hours' WHERE id = ${a.vm}`;
    await silent();
    const before = await claimed(a.vm), start = Date.now();
    expect(await rig.visit(a.slug)).toEqual({ status: 503, body: expect.stringContaining('This app is not available right now') });
    const once = await claimed(a.vm);
    expect(once).not.toBe(before);
    for (let i = 0; i < 5; i++) expect((await rig.visit(a.slug)).status).toBe(503);
    expect([await claimed(a.vm), (await vmRow(a.vm)).state, await told(a.vm, 'sandbox.start')]).toEqual([once, 'stopped', []]);
    expect(Date.now() - start).toBeLessThan(5_000);
  });

  dbTest('whom its gate turns away wakes nothing, nor does anyone once its owner stopped it, also while it was waking', async () => {
    const a = await sleeps({ access_mode: 'token', access_secret: 'hunter2-hunter2' });
    await silent();
    const before = await claimed(a.vm);
    expect((await rig.visit(a.slug)).status).toBe(401);
    expect(await claimed(a.vm)).toBe(before);
    // It is on its way, and the host it goes to has not answered yet.
    rig.dark.add(other);
    const visitor = rig.request(a.slug, '/', { headers: { authorization: 'Bearer hunter2-hunter2' } });
    await rig.until('it to move', async () => (await vmRow(a.vm)).state === 'migrating');
    expect((await rig.call('POST', `/${a.id}/stop`)).status).toBe(200);
    rig.dark.delete(other);
    await rig.until('the move to end', async () => (await vmRow(a.vm)).state === 'stopped');
    await Bun.sleep(300);
    expect([(await vmRow(a.vm)).state, await told(a.vm, 'sandbox.start')]).toEqual(['stopped', []]);
    // Its visitor waits no longer than there is a VM to wait for.
    const start = Date.now();
    await rig.call('DELETE', `/${a.id}`);
    expect([(await visitor).status, Date.now() - start < 5_000]).toEqual([503, true]);
  });

  /** It is on its way to the other host, which says nothing until `go`. */
  const onItsWay = async (vm: string) => {
    await rig.until('it to move', async () => (await vmRow(vm)).state === 'migrating');
    return { go: () => { rig.dark.delete(other); } };
  };

  dbTest('the move to the other host fails: those who wait are told then, and not after half a minute', async () => {
    const a = await sleeps();
    await silent(); rig.dark.add(other);
    const visitors = [1, 2, 3].map(() => rig.visit(a.slug));
    await onItsWay(a.vm);
    const start = Date.now();
    await rig.until('the move to fail', async () => {
      await pg`UPDATE host_commands SET status = 'failed', error_message = 'no room' WHERE sandbox_id = ${a.vm} AND status IN ('pending', 'in_progress')`;
      return (await vmRow(a.vm)).state === 'stopped';
    });
    expect((await Promise.all(visitors)).map((v) => v.status)).toEqual([503, 503, 503]);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect([(await vmRow(a.vm)).host_id, await told(a.vm, 'sandbox.start')]).toEqual([rig.host, []]);
  });

  dbTest('its name is another app\'s by the time it runs: that one gets nothing of the visit, whoever it belongs to', async () => {
    const { K, cfgJson, setConfig } = await import('../config'), overrides = cfgJson<any>(K.ORG_OVERRIDES);
    const srv = await serveAppSockets(), stranger = await makeOrg(pg), templateId = await makeTemplate(pg), b = `app_${ulid()}`;
    const vms: string[] = [];
    try {
      await setConfig(K.ORG_OVERRIDES, { ...overrides, [stranger]: { apps: 20 } }, 'apps-rig');
      for (const orgId of [rig.org, stranger]) {
        const a = await sleeps(), vm = await makeSandbox(pg, { orgId, templateId, hostId: other }, { state: 'running', id: `sbx_${ulid()}` });
        vms.push(vm);
        await pg`UPDATE sandboxes SET internal_ip = '10.99.7.9', exposed_ports = ${pg.json([8080])} WHERE id = ${vm}`;
        await silent(); rig.dark.add(other);
        const posted = rig.request(a.slug, '/', { method: 'POST', body: 'for a alone' }), socket = openAppSocket(srv.port!, a.slug).then(() => 'open', () => 'refused');
        const { go } = await onItsWay(a.vm), seen = rig.seen.length;
        await pg`UPDATE apps SET slug = ${`${a.slug}-was`} WHERE id = ${a.id}`;
        await pg`INSERT INTO apps (id, org_id, slug, source, port, current_sandbox_id) VALUES (${b}, ${orgId}, ${a.slug}, ${pg.json({ kind: 'image', image: 'web:1' })}, 8080, ${vm})`;
        go();
        expect([(await posted).status, await socket, rig.seen.slice(seen)]).toEqual([503, 'refused', []]);
        expect(await rig.visit(a.slug)).toEqual({ status: 200, body: `sandbox ${vm}` });
        await pg`DELETE FROM apps WHERE id = ${b}`;
        rig.dark.clear();
      }
    } finally {
      srv.stop(true);
      await setConfig(K.ORG_OVERRIDES, overrides, 'apps-rig');
      await pg`DELETE FROM apps WHERE id = ${b}`;
      await pg`DELETE FROM sandboxes WHERE id = ANY(${vms})`;
      await pg`DELETE FROM templates WHERE id = ${templateId}`;
      await cleanupOrg(pg, stranger);
    }
  });

  dbTest('the token it was let in with stays here, though its owner opened the app to all while it waited', async () => {
    const a = await sleeps({ access_mode: 'token', access_secret: 'hunter2-hunter2' }), srv = await serveAppSockets();
    await silent(); rig.dark.add(other);
    const headers = { authorization: 'Bearer hunter2-hunter2' };
    try {
      const visitors = Promise.all([rig.request(a.slug, '/', { headers }).then((r) => r.status), openAppSocket(srv.port!, a.slug, headers).then((s) => s.echo('hello'))]);
      const { go } = await onItsWay(a.vm), seen = rig.seen.length;
      expect((await rig.call('PATCH', `/${a.id}`, { access_mode: 'public' })).status).toBe(200);
      go();
      expect((await visitors)[0]).toBe(200);
      expect(rig.seen.slice(seen).map((s) => [s.sandboxId, 'authorization' in s.received])).toEqual([[a.vm, false], [a.vm, false]]);
    } finally { srv.stop(true); }
  });

  dbTest('a visitor who leaves gives their place back at once, and the others still get their app', async () => {
    const a = await sleeps(), srv = await serveAppSockets();
    await silent(); rig.dark.add(other);
    try {
      const patient = rig.visit(a.slug), leaving = new AbortController();
      const crowd = Array.from({ length: 255 }, () => rig.request(a.slug, '/', { method: 'POST', body: 'x', signal: leaving.signal }));
      const sockets = Array.from({ length: 3 }, () => new WebSocket(`ws://127.0.0.1:${srv.port}/?slug=${a.slug}`));
      const { go } = await onItsWay(a.vm);
      await rig.until('all to wait', async () => proxyAdmissionStats().active === 256 && proxyWebSocketStats().active === 3);
      expect((await rig.visit(a.slug)).status).toBe(503);
      leaving.abort();
      for (const s of sockets) s.terminate();
      expect((await Promise.all(crowd)).every((r) => r.status === 499)).toBe(true);
      await rig.until('their places', async () => proxyAdmissionStats().active === 1 && proxyWebSocketStats().active === 0, 2_000);
      expect(await (await import('./wakeElsewhere')).wakeElsewhere(a.vm, leaving.signal), 'one who had left before').toBe(false);
      expect(isShunned(a.vm, 8080), 'avoided, as if it could not be woken').toBe(false);
      expect((await vmRow(a.vm)).state).toBe('migrating');
      const late = rig.visit(a.slug), answered = { status: 200, body: `sandbox ${a.vm}` };
      go();
      expect(await Promise.all([patient, late])).toEqual([answered, answered]);
      expect((await told(a.vm, 'sandbox.start')).length).toBe(1);
    } finally { srv.stop(true); }
  });

  dbTest('another control plane is moving it already: who visits meanwhile waits for that', async () => {
    const a = await sleeps();
    await silent();
    await pg`UPDATE sandboxes SET state = 'migrating' WHERE id = ${a.vm}`;
    const visitors = [];
    for (let i = 0; i < 12; i++) {
      if (i === 5) await pg`UPDATE sandboxes SET state = 'running', host_id = ${other} WHERE id = ${a.vm}`;
      visitors.push(rig.visit(a.slug));
      await Bun.sleep(50);
    }
    expect((await Promise.all(visitors)).map((v) => v.status)).toEqual(visitors.map(() => 200));
  });

  dbTest('one of several VMs that cannot be woken: another one is, and answers', async () => {
    const a = await live('x', { sleep_after_minutes: 5 });
    await pg`UPDATE apps SET replicas = 2 WHERE id = ${a.id}`;
    rig.full.add(rig.host); rig.full.delete(other);
    await rig.until('the other host to take VMs alone', async () => (await pg`SELECT 1 FROM hosts WHERE (id = ${other} AND state = 'ready') OR (id = ${rig.host} AND state = 'draining')`).length === 2);
    await monitorPass();
    const vms = await rig.until('two VMs', async () => { const s = await serving(a.id); return s.length === 2 && s; });
    await monitorPass();
    await pg`UPDATE sandboxes SET state = 'stopped', stopped_at = now() - interval '1 hour' WHERE id = ANY(${vms.map((v) => v.vm)})`;
    await silent();
    const well = vms.find((v) => v.host === other)!.vm;
    expect(await Promise.all(Array.from({ length: 8 }, (_, i) => rig.request(a.slug, '/', i % 2 ? {} : { method: 'POST', body: 'x' }).then((r) => r.text())))).toEqual(Array(8).fill(`sandbox ${well}`));
  });
});

describe('nothing is replaced', () => {
  const down = async (release: string) => { const a = await live(release); await open(); await pg`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${a.vm}`; return a; };
  const kept = async (a: { id: string; vm: string }) => {
    for (const s of [0, 10, 20]) await monitorPass(at(s * 1000));
    expect([await releases(a.id), (await vmRow(a.vm)).deleted_at]).toEqual([1, null]);
  };

  dbTest('while its host is silent, but not for long enough to be given up', async () => {
    const a = await live('x');
    await open();
    await rig.loseHost(rig.host, 9 * MIN);
    await verdict(a.vm);
    expect((await vmRow(a.vm)).state).toBe('running');
    await kept(a);
    // Not even of a VM that is down there.
    await pg`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${a.vm}`;
    await kept(a);
  });

  dbTest('on the word of a control plane that has not listened for that long itself', async () => {
    const a = await down('x');
    await rig.loseHost(rig.host, 95 * MIN);
    reconciler.__setListeningSinceForTest(Date.now() - 6 * MIN);
    await kept(a);
    reconciler.__setListeningSinceForTest(Date.now() - 11 * MIN);
    await monitorPass(at(40 * MIN));
    await rig.until('it to serve from the other host', async () => { const s = await serving(a.id); return s.length === 1 && s[0].host === other; });
  });
});

describe('a VM given up, whose host has not said that it deleted it', () => {
  /** An app of two: one serves, the other did not start in time on the other host, which says nothing of its delete. The wait before the next try is over. */
  async function short(extra: Record<string, unknown> = {}): Promise<{ id: string; slug: string; d: string; vm: string; late: string }> {
    const a = await live('x', extra);
    rig.full.add(rig.host); rig.full.delete(other);
    await rig.until('the other host to take VMs alone', async () => (await pg`SELECT 1 FROM hosts WHERE (id = ${other} AND state = 'ready') OR (id = ${rig.host} AND state = 'draining')`).length === 2);
    rig.holdBoots = rig.holdDeletes = true;
    TUNING.bootMaxMs = 300;
    expect((await rig.call('PATCH', `/${a.id}`, { replicas: 2 })).status).toBe(200);
    const late = await rig.until('the second to be given up', async () => (await made(a.d)).find((v) => v.deleted_at)?.id);
    rig.holdBoots = false;
    Object.assign(TUNING, was);
    rig.full.clear();
    await rig.until('both to take VMs', async () => (await pg`SELECT 1 FROM hosts WHERE id = ANY(${[rig.host, other]}) AND state = 'ready'`).length === 2);
    await pg`UPDATE app_vms SET next_restart_at = now() WHERE app_id = ${a.id} AND state = 'starting'`;
    return { ...a, late };
  }
  const made = (d: string) => pg`SELECT s.id, s.deleted_at FROM sandboxes s JOIN app_deployments d ON d.template_id = s.template_id WHERE d.id = ${d}` as Promise<any[]>;
  /** Have it looked at now, and not when it would be next. */
  const again = async (a: { d: string }) => { await (await import('./deploys')).makeDue(a.d); await Bun.sleep(120); };
  /** Many looks, and still no more than `n` VMs were ever made for the release. */
  const still = async (a: { d: string }, n: number) => { for (let i = 0; i < 4; i++) { await monitorPass(); await again(a); } expect(await made(a.d)).toHaveLength(n); };
  const serve = (a: { id: string }, n: number) => rig.until(`${n} VMs to serve`, async () => { const s = await serving(a.id); return s.length === n && s.map((v) => v.vm as string); });
  const since = (vm: string, ago: string) => pg`UPDATE app_vms SET drain_until = now() - ${ago}::interval WHERE sandbox_id = ${vm}`;
  /** As its owner says it: how many VMs it is to have. */
  const scale = async (a: { id: string }, n: number) => { expect((await rig.call('PATCH', `/${a.id}`, { replicas: n })).status).toBe(200); };
  const lose = async (...vms: string[]) => { for (const vm of vms) expect((await rig.sandbox('DELETE', `/${vm}`)).status).toBe(200); await monitorPass(); };
  /** An app with `n` VMs, whose surplus gets the real minute to finish what it has. */
  async function several(n: number): Promise<{ id: string; slug: string; d: string; vm: string; all: string[] }> {
    const a = await live('x');
    await open();
    TUNING.drainMs = MIN;
    await scale(a, n);
    return { ...a, all: await serve(a, n) };
  }

  dbTest('no other is made in its place, until it says so; a delete that failed is no such word, and the other VM serves on', async () => {
    const [{ __setAppsPlatformForTests }, { platform }] = await Promise.all([import('./worker'), import('./platform')]);
    let deletes = 0;
    __setAppsPlatformForTests({ deleteVm: (...args) => { deletes++; return platform.deleteVm(...args); } });
    const a = await short();
    await still(a, 2);
    await pg`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE sandbox_id = ${a.late} AND op = 'sandbox.delete'`;
    await pg`UPDATE sandboxes SET state = 'deleted' WHERE id = ${a.late}`; // as reconciler.ts reconcileDriftedTombstones then does
    await still(a, 2);
    expect((await rig.visit(a.slug)).body).toBe(`sandbox ${a.vm}`);
    // One more is wanted: with the one that may still run that makes three.
    await rig.call('PATCH', `/${a.id}`, { replicas: 3 });
    await serve(a, 2);
    await still(a, 3);
    await pg`UPDATE host_commands SET status = 'done' WHERE sandbox_id = ${a.late} AND op = 'sandbox.delete'`;
    await serve(a, 3);
    expect(await made(a.d)).toHaveLength(4);
    // It was looked at again and again, and deleted once.
    expect(deletes).toBe(1);
  });

  dbTest('or until its host is given up', async () => {
    const a = await short();
    await rig.loseHost(other, 9 * MIN);
    await still(a, 2);
    await rig.loseHost(other);
    expect(await serve(a, 2)).toContain(a.vm);
    expect((await vmRow(a.late)).state).toBe('stopping');
  });

  for (const shared of [false, true]) dbTest(`or for as long as a host that is silent is waited for${shared ? ': from then on both can write to the volume they share' : ''}`, async () => {
    const vol = shared ? await sharedVolume() : null;
    const a = await short(vol ? { volumes: { '/data': { volume: vol } } } : {});
    await since(a.late, '9 minutes 50 seconds');
    await still(a, 2);
    await since(a.late, '10 minutes');
    // A control plane that was away did not hear the host: it gets the whole time again.
    reconciler.__setListeningSinceForTest(Date.now() - 9 * MIN);
    await still(a, 2);
    reconciler.__setListeningSinceForTest(Date.now() - 10 * MIN);
    const now = await serve(a, 2);
    expect((await vmRow(a.late)).state).toBe('stopping');
    if (vol) expect((await pg`SELECT sandbox_id FROM volume_mounts WHERE volume_id = ${vol} AND NOT read_only AND unmounted_at IS NULL`).map((m) => m.sandbox_id).sort()).toEqual([...now, a.late].sort());
    await still(a, 3);
  });

  dbTest('an app that has no other is given one at once: its only one, or one of several', async () => {
    const a = await live('x');
    await open();
    rig.holdDeletes = true;
    await lose(a.vm);
    const [one] = await serve(a, 1);
    expect([one === a.vm, await releases(a.id), (await vmRow(a.vm)).state]).toEqual([false, 2, 'stopping']);
    const d = (await rig.app(a.id)).current_deployment_id, before = (await made(d)).length;
    await rig.call('PATCH', `/${a.id}`, { replicas: 2 });
    await lose(...await serve(a, 2));
    await serve(a, 1);
    await still({ d }, before + 2);
    rig.holdDeletes = false;
    await serve(a, 2);
    expect([await releases(a.id), (await made(d)).length]).toEqual([2, before + 3]);
  });

  dbTest('none serves while another is on its way: one more is made, and no second beside it', async () => {
    const a = await live('x');
    await open();
    rig.holdBoots = rig.holdDeletes = true;
    await scale(a, 2);
    const slow = await rig.until('the second to be on its way', async () => (await made(a.d)).find((v) => v.id !== a.vm)?.id);
    await lose(a.vm);
    const more = await rig.until('one more', async () => (await made(a.d)).find((v) => v.id !== a.vm && v.id !== slow)?.id);
    await still(a, 3);
    // It fails, on a host that says as little: the one on its way is waited for.
    await pg`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${more}`;
    await rig.until('it to be given up', async () => (await vmRow(more)).deleted_at);
    await pg`UPDATE app_vms SET next_restart_at = now() WHERE app_id = ${a.id} AND sandbox_id IS NULL`;
    await still(a, 3);
    rig.holdBoots = false;
    expect(await serve(a, 1)).toEqual([slow]);
    await still(a, 3);
    rig.holdDeletes = false;
    await serve(a, 2);
    expect(await made(a.d)).toHaveLength(4);

    // One that fails its check serves nobody either.
    const b = await short();
    await still(b, 2);
    rig.answers.set('x', { status: 500 });
    await monitorPass(); await again(b);
    await rig.until('one more', async () => (await made(b.d)).length === 3);
  });

  dbTest('it loses every VM it gets: two more than it wants may run, and no more. Then it waits as well, for an answer or for as long as a silent host is waited for', async () => {
    const a = await live('x');
    await open();
    await scale(a, 2);
    const lost = await serve(a, 2);
    rig.holdDeletes = true;
    await lose(...lost);
    /** Not because of the wait before the next try. */
    const waits = async (of: { id: string; d: string }, n: number) => {
      await pg`UPDATE app_vms SET next_restart_at = NULL WHERE app_id = ${of.id} AND sandbox_id IS NULL`;
      await still(of, n);
      expect(await serving(of.id)).toEqual([]);
    };
    const next = async (n: number) => { const [vm] = await serve(a, 1); await still(a, n); lost.push(vm!); await lose(vm!); };
    await next(3);
    await next(4);
    await waits(a, 4);
    await pg`UPDATE host_commands SET status = 'done' WHERE sandbox_id = ${lost[0]!} AND op = 'sandbox.delete'`;
    await next(5);
    await waits(a, 5);
    await since(lost[1]!, '10 minutes');
    await serve(a, 1);
    await still(a, 6);

    // Those that were too many count as well.
    const b = await several(3);
    await scale(b, 1);
    await serve(b, 1);
    for (const vm of b.all) if (vm !== b.vm) await since(vm, '0');
    await lose(b.vm);
    await waits(b, 3);
    rig.holdDeletes = false;
    await serve(b, 1);
  });

  for (const well of [true, false]) dbTest(`one that is too many again by the time it has passed its check ${well ? 'does not serve' : 'serves if the other is not well, and that one goes'}`, async () => {
    const { __setAppsPauseForTests } = await import('./worker');
    const a = await several(2), other = a.all.find((v) => v !== a.vm)!;
    const row = async (vm: string) => (await pg`SELECT state, healthy_since FROM app_vms WHERE sandbox_id = ${vm}`)[0]!;
    await scale(a, 1);
    await serve(a, 1);
    const { healthy_since } = await row(other);
    let checks = 0;
    __setAppsPauseForTests(async (at) => {
      if (at !== 'health:probed' || checks++) return;
      if (!well) await pg`UPDATE app_vms SET unhealthy_since = now() WHERE sandbox_id = ${a.vm}`;
      await scale(a, 1);
    });
    try {
      await scale(a, 2);
      await rig.until('one of the two to go', async () => checks && (await row(well ? other : a.vm)).state === 'draining');
    } finally { __setAppsPauseForTests(null); }
    expect([checks, await serve(a, 1)]).toEqual([1, [well ? a.vm : other]]);
    // When it last began to serve.
    if (well) expect((await row(other)).healthy_since).toEqual(healthy_since);
    await still(a, 2);
  });

  dbTest('one too many counts from the start of its last minute: more are wanted again, and it serves again, however often', async () => {
    const a = await several(2);
    for (let i = 0; i < 3; i++) {
      await scale(a, 1);
      expect(await serve(a, 1)).toEqual([a.vm]);
      await scale(a, 2);
      expect(await serve(a, 2)).toEqual(a.all);
    }
    expect(await pg`SELECT state, drain_until, restarts FROM app_vms WHERE app_id = ${a.id}`).toEqual([1, 2].map(() => ({ state: 'serving', drain_until: null, restarts: 0 })) as any);
    await still(a, 2);
    // Its minute is over by the time more are wanted: its delete may have been sent.
    await scale(a, 1);
    await serve(a, 1);
    await pg`WITH d AS (UPDATE app_vms SET drain_until = now() WHERE app_id = ${a.id} AND state = 'draining') UPDATE apps SET replicas = 2 WHERE id = ${a.id}`;
    await again(a);
    expect((await serve(a, 2))[0]).toBe(a.vm);
    expect(await made(a.d)).toHaveLength(3);
  });

  dbTest('one that fails meanwhile waits for nothing: the one too many takes its place', async () => {
    const a = await several(3);
    rig.holdDeletes = true;
    await scale(a, 2);
    const [well, fails] = await serve(a, 2);
    await lose(fails!);
    expect((await serve(a, 2)).sort()).toEqual(a.all.filter((v) => v !== fails).sort());
    expect(await serving(a.id)).toContainEqual(expect.objectContaining({ vm: well }));
    await still(a, 3);
  });

  dbTest('one that sleeps, or was not well, is not taken back: another is made once it has ended, its minute and all', async () => {
    const a = await several(3), [first, second, third] = a.all;
    rig.holdDeletes = true;
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${second!}`;
    await pg`UPDATE app_vms SET healthy_since = NULL, unhealthy_since = now() WHERE sandbox_id = ${third!}`;
    await scale(a, 1);
    expect(await serve(a, 1)).toEqual([first!]);
    await scale(a, 3);
    await still(a, 3);
    await since(second!, '0'); await since(third!, '0');
    await still(a, 3);
    expect((await Promise.all([second!, third!].map(vmRow))).map((v) => v.state)).toEqual(['stopping', 'stopping']);
    rig.holdDeletes = false;
    await serve(a, 3);
    expect(await made(a.d)).toHaveLength(5);
  });

  dbTest('more and fewer again and again, while no host says anything: no more VMs than it wanted at most, and few rows', async () => {
    const a = await several(3);
    rig.holdDeletes = true;
    let most = 0;
    const rows = async (which = pg``) => (await pg`SELECT 1 FROM app_vms WHERE app_id = ${a.id} ${which}`).length;
    const to = async (n: number) => { await scale(a, n); await rig.until(`${n} places`, async () => await rows(pg`AND state <> 'draining'`) === n); most = Math.max(most, await rows()); };
    for (let i = 0; i < 12; i++) {
      await to(1);
      // Every other time the minute is over, and they are deleted.
      if (i % 2) { await pg`UPDATE app_vms SET drain_until = least(drain_until, now()) WHERE app_id = ${a.id}`; await again(a); }
      await to(3);
    }
    await still(a, 3);
    // Its three, and a place for each of the two that may still run.
    expect(most).toBeLessThanOrEqual(5);
  });

  dbTest('deleted, but no host was told: waited for, as it will be; one that was written off is not', async () => {
    const a = await short();
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${a.late} AND op = 'sandbox.delete'`;
    await still(a, 2);
    await reconciler.reconcileDriftedTombstones();
    expect(await told(a.late, 'sandbox.delete')).toHaveLength(1);
    await still(a, 2);
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${a.late} AND op = 'sandbox.delete'`;
    await serve(a, 2);
  });

  dbTest('it is looked at less and less often, by the health checks too, and nobody is told that the route changed; the time is the database\'s', async () => {
    const [{ makeDue }, { platform }, { onAppRouteChanged }] = await Promise.all([import('./deploys'), import('./platform'), import('../previewRouteCache')]);
    const a = await short();
    TUNING.pollMs = 1500;
    /** One look at it, so long after its delete: when the next one is due, and how many seconds that is from before this one. */
    const look = async (after: string) => {
      await since(a.late, after);
      const [{ now }] = await pg`SELECT now()::text` as any;
      await makeDue(a.d);
      return rig.until('the look to end', async () => (await pg`SELECT run_at AS next, extract(epoch FROM run_at - ${now}::timestamptz)::float8 AS s
        FROM app_deployments WHERE id = ${a.d} AND lease_owner IS NULL AND run_at > now()`)[0] as any);
    };
    // Never as late as two health checks from now: they have one looked at that is due later than that (monitor.ts checkApp).
    for (const [after, from, below] of [['1 second', 1.5, 5], ['40 seconds', 10, 15], ['5 minutes', 15, 20]] as const) {
      const { s } = await look(after);
      expect([after, s >= from, s < below]).toEqual([after, true, true]);
    }
    let changes = 0;
    onAppRouteChanged((app) => { if (app.id === a.id) changes++; });
    try {
      const { next } = await look('5 minutes');
      for (let i = 0; i < 5; i++) await monitorPass();
      expect((await pg`SELECT run_at FROM app_deployments WHERE id = ${a.d}`)[0]!.run_at).toEqual(next);
      expect(changes).toBe(0);
    } finally { onAppRouteChanged(() => {}); }
    const [{ now }] = await pg`SELECT now()` as any;
    setSystemTime(at(60 * MIN));
    try { expect(await platform.endOf(a.late, now)).toEqual({ left: expect.any(Number), holds: true }); } finally { setSystemTime(); }
  });
});

describe('no room on any other host', () => {
  dbTest('an app with one VM waits for it past every try, says so, its owner is told, and it goes on by itself', async () => {
    const { alertsPass } = await import('./alerts');
    const a = await live('x');
    await alertsPass();
    Object.assign(TUNING, { bootMaxMs: 300, roomMs: 150 });
    await rig.loseHost(rig.host);
    await verdict(a.vm);
    let t = 0;
    // Two hours of looks, half a minute apart in the clock of the health checks and the alerts.
    for (; t <= 120 * MIN; t += t < 10 * MIN ? 30_000 : 10 * MIN) { await monitorPass(at(t)); await alertsPass(at(t)); }
    await Bun.sleep(1000);
    await monitorPass(at(t));
    const d = (await pg`SELECT status, error_message, restore_of FROM app_deployments WHERE app_id = ${a.id} AND seq = 2`)[0]!;
    expect([d.status, d.restore_of, await releases(a.id)]).toEqual(['booting', a.d, 2]);
    expect(d.error_message).toMatch(/capacity|room/i);
    expect(await runtime(a.id)).toMatchObject({ health: 'unhealthy', restarts: 1, detail: `the host of its VM is lost; another VM is on its way, and waits: ${d.error_message}` });
    const alert = await pg`SELECT kind, detail, resolved_at FROM app_alert_events WHERE app_id = ${a.id}`;
    expect(alert.map((e) => [e.kind, e.resolved_at])).toEqual([['app_down', null]]);
    expect(alert[0]!.detail).toStartWith('the host of its VM is lost');
    expect((await rig.visit(a.slug)).status).toBe(503);
    Object.assign(TUNING, { bootMaxMs: 10 * MIN });
    rig.holdBoots = true;
    await open();
    await rig.until('its VM to be made', async () => (await pg`SELECT 1 FROM app_deployments WHERE app_id = ${a.id} AND seq = 2 AND error_message IS NULL`).length);
    await monitorPass(at(t));
    expect((await runtime(a.id)).detail).toBe('the host of its VM is lost; another VM is on its way');
    rig.holdBoots = false;
    await rig.until('it to serve from the other host', async () => { const s = await serving(a.id); return s.length === 1 && s[0].host === other; });
    expect(await releases(a.id)).toBe(2);
  });

  for (const what of ['without a volume', 'with one']) dbTest(`one VM of two waits as long, and its place is not given up: ${what}`, async () => {
    const a = await live('x', what === 'with one' ? { volumes: { '/data': { volume: await sharedVolume() } } } : {});
    await pg`UPDATE apps SET replicas = 2 WHERE id = ${a.id}`;
    await monitorPass();
    await rig.until('two VMs', async () => (await serving(a.id)).length === 2);
    const vms = (await serving(a.id)).map((v) => v.vm);
    Object.assign(TUNING, { bootMaxMs: 300, roomMs: 150 });
    // Lost with their host, but for an app with a volume, which stays with it: those were deleted.
    if (what === 'with one') { await noRoom(); await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ANY(${vms})`; }
    else { await rig.loseHost(rig.host); await verdict(...vms); }
    for (let t = 0; t <= 120 * MIN; t += 10 * MIN) { await monitorPass(at(t)); await Bun.sleep(200); }
    const waits = await pg`SELECT restarts, sandbox_id, error FROM app_vms WHERE app_id = ${a.id} AND state = 'starting'`;
    // One that was deleted counts as the one recovery it is.
    const tries = what === 'with one' ? 1 : 0;
    expect(waits.map((v) => [v.restarts, v.sandbox_id])).toEqual([[tries, null], [tries, null]]);
    expect(waits[0]!.error).toMatch(/capacity|room/i);
    await open();
    await rig.until('two on the other host', async () => { const s = await serving(a.id); return s.length === 2 && s.every((v) => v.host === other); });
  });

  dbTest('a wait is one row in the audit log however often it is asked, the next wait another; whoever asks for a sandbox has a row each time', async () => {
    const [{ __setAppsPlatformForTests }, { NotYet, platform }, { flushAudit }, { loopback }, { sandboxesRoute }] = await Promise.all([import('./worker'), import('./platform'), import('../audit'), import('./loopback'), import('../api/sandboxes')]);
    let asked = 0;
    __setAppsPlatformForTests({ createVm: (...args) => { asked++; return platform.createVm(...args).catch((e) => { throw e instanceof NotYet ? new NotYet(e.message, 50) : e; }); } });
    const rows = async () => { await flushAudit(); return [...await pg`SELECT metadata FROM audit_events WHERE org_id = ${rig.org} AND action = 'sandbox.create.no_capacity' AND created_at >= ${from} ORDER BY created_at, id`] as any[]; };
    const waits = async (vm: string, host: string) => {
      await rig.loseHost(host);
      await verdict(vm);
      asked = 0;
      await monitorPass(at(5 * MIN * (await releases(a.id))));
      await rig.until('it to be asked for many times', async () => asked >= 6);
    };
    const a = await live('x'), [{ now: from }] = await pg`SELECT now()` as any;
    // Within the time a VM has to boot, and after it.
    Object.assign(TUNING, { bootMaxMs: 300, roomMs: 50 });
    await waits(a.vm, rig.host);
    expect((await rows()).map((r) => r.metadata.requested.cpu)).toEqual([expect.any(Number)]);
    await open();
    const [there] = await rig.until('it to serve from the other host', async () => { const s = await serving(a.id); return s.length === 1 && s[0].host === other && s; });
    await waits(there.vm, other);
    expect(await rows()).toHaveLength(2);

    const [{ template_id: template }] = await pg`SELECT template_id FROM app_deployments WHERE id = ${a.d}` as any;
    const auth = { orgId: rig.org, role: 'org', apiKeyId: null, userId: undefined, scopes: ['*'] } as any;
    for (const n of [3, 4]) {
      expect((await loopback(sandboxesRoute, auth, 'POST', '/', { body: { template } })).body.code).toBe('capacity');
      expect(await rows()).toHaveLength(n);
    }
  });

  dbTest('a deploy of something else still ends, and says why', async () => {
    const a = await live('x');
    Object.assign(TUNING, { bootMaxMs: 300 });
    rig.full.add(rig.host);
    await rig.until('no host to take VMs', async () => !(await pg`SELECT 1 FROM hosts WHERE id = ANY(${[rig.host, other]}) AND state = 'ready'`).length);
    const d = await rig.ended((await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'y' } } })).body.deployment.id);
    expect([d.status, d.error.code]).toEqual(['failed', 'boot_failed']);
  });

  dbTest('a newer deploy takes the place of the one that waits', async () => {
    const a = await live('x');
    await rig.loseHost(rig.host);
    await verdict(a.vm);
    await monitorPass();
    const waits = await rig.until('it to wait', async () => (await pg`SELECT id FROM app_deployments WHERE app_id = ${a.id} AND seq = 2 AND error_message IS NOT NULL`)[0]);
    const next = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'y' } } })).body.deployment.id;
    expect((await rig.ended(waits.id)).status).toBe('cancelled');
    await open();
    expect((await rig.ended(next)).status).toBe('live');
  });
});

describe('what the platform cannot do now is no failed try of the app\'s', () => {
  const clock = (t: number) => (t < 2 * MIN ? 10_000 : MIN);
  /** Every start and stop the health checks ask for, answered by `say` or, without it, by the platform. */
  async function asks(say?: () => { status: number; body: any } | null): Promise<() => number> {
    const [{ __setMonitorPlatformForTests }, { platform }] = await Promise.all([import('./monitor'), import('./platform')]);
    let n = 0;
    const act = (real: typeof platform.startVm) => async (...args: Parameters<typeof real>) => { n++; const r = say?.(); return r ? { retryAfterS: null, ...r } : real(...args); };
    __setMonitorPlatformForTests({ startVm: act(platform.startVm), stopVm: act(platform.stopVm) });
    return () => n;
  }

  dbTest('no room to start a stopped VM again: asked for once a minute, its owner is told why, and it is up as soon as there is', async () => {
    const [{ alertsPass }, { flushAudit }] = await Promise.all([import('./alerts'), import('../audit')]);
    const a = await live('x'), asked = await asks();
    await alertsPass();
    await flushAudit();
    const [{ now: from }] = await pg`SELECT now()` as any;
    await noRoom();
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a.vm}`;
    let t = 0;
    for (; t < 120 * MIN; t += clock(t)) { await monitorPass(at(t)); await alertsPass(at(t)); }
    const why = 'the VM is stopped, and its start waits: host saturated';
    // At every look, and not only at the one that asked.
    expect(await runtime(a.id)).toMatchObject({ health: 'unhealthy', restarts: 0, detail: expect.stringContaining(why) });
    expect(asked()).toBe(120);
    expect((await pg`SELECT kind, detail, resolved_at FROM app_alert_events WHERE app_id = ${a.id}`).map((e) => [e.kind, e.detail.startsWith(why), e.resolved_at])).toEqual([['app_down', true, null]]);
    await flushAudit();
    expect([...await pg`SELECT action FROM audit_events WHERE org_id = ${rig.org} AND created_at >= ${from}`]).toEqual([]);
    rig.full.delete(rig.host);
    await rig.until('its host to have room', async () => (await pg`SELECT 1 FROM hosts WHERE id = ${rig.host} AND state = 'ready'`).length);
    await monitorPass(at(t));
    expect((await runtime(a.id)).detail).toBe('the VM is stopped');
    await rig.until('the same VM to run', async () => (await vmRow(a.vm)).state === 'running');
    await monitorPass(at(t + 10_000));
    expect(await runtime(a.id)).toMatchObject({ health: 'healthy', detail: null });
    expect(await releases(a.id)).toBe(1);
  });

  dbTest('which refusals are a wait, and which end after five tries: those say why for good', async () => {
    const a = await live('x');
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a.vm}`;
    const answers: [number, Record<string, unknown>, 'waits' | 'ends'][] = [
      [503, { code: 'capacity', retry_after: 5 }, 'waits'], [500, {}, 'waits'], [429, { code: 'rate_limited' }, 'waits'], [409, { code: 'volume_flushing', retry_after: 5 }, 'waits'],
      [402, { code: 'insufficient_credits' }, 'ends'], [429, { code: 'pool_exceeded' }, 'ends'], [403, { code: 'cpu_limit_exceeded' }, 'ends'], [409, { code: 'volume_in_use' }, 'ends'], [400, { code: 'bad_request' }, 'ends'],
    ];
    const got: unknown[] = [];
    for (const [status, body] of answers) {
      await pg`UPDATE app_runtime SET restarts = 0, next_restart_at = NULL, detail = NULL, health = 'healthy' WHERE app_id = ${a.id}`;
      const asked = await asks(() => ({ status, body: { error: 'as it said', ...body } }));
      for (let t = 0; t < 90 * MIN; t += MIN) await monitorPass(at(t));
      const { restarts, detail } = await runtime(a.id);
      got.push([status, body.code ?? null, asked(), restarts, detail]);
    }
    expect(got).toEqual(answers.map(([status, body, is]) => [status, body.code ?? null, ...(is === 'waits' ? [90, 0, 'the VM is stopped, and its start waits: as it said'] : [HEALTH.maxRecoveries, HEALTH.maxRecoveries, 'the VM is stopped, and it could not be started: as it said'])]));
  });

  for (const n of [1, 2]) dbTest(`a sick VM that cannot be restarted now is asked for again, and that it was restarted counts once: ${n} of them`, async () => {
    const a = await live('sick');
    if (n > 1) {
      await pg`UPDATE apps SET replicas = ${n} WHERE id = ${a.id}`;
      await monitorPass();
      await rig.until('all its VMs', async () => (await serving(a.id)).length === n);
      await rig.settled(a.id);
    }
    const vms = (await serving(a.id)).map((v) => v.vm), all = async (state: string) => (await pg`SELECT 1 FROM sandboxes WHERE id = ANY(${vms}) AND state = ${state}`).length === n;
    const rows = async () => (n > 1 ? pg`SELECT restarts, health, detail, restart FROM app_vms WHERE app_id = ${a.id}` : pg`SELECT restarts, health, detail FROM app_runtime WHERE app_id = ${a.id}`).then((r) => r.map((v) => ({ restart: null, ...v })));
    rig.answers.set('sick', { status: 500 });
    let no = true;
    const asked = await asks(() => (no ? { status: 503, body: { error: 'the database is away' } } : null));
    let t = 0;
    for (; t <= 30 * MIN; t += MIN) await monitorPass(at(t));
    expect(asked()).toBe(30 * n);
    expect(await rows()).toEqual(Array(n).fill({ restarts: 0, restart: null, health: 'unhealthy', detail: '/ answered 500, and its restart waits: the database is away' }));
    no = false;
    await monitorPass(at(t));
    await rig.until('it to be down', () => all('stopped'));
    rig.answers.clear();
    await monitorPass(at(t + 10_000));
    await rig.until('it to run', () => all('running'));
    await monitorPass(at(t + 20_000));
    expect(await rows()).toEqual(Array(n).fill({ restarts: 1, restart: null, health: 'healthy', detail: null }));
  });

  dbTest('with a volume and one VM, that is made again once there is room, by the release that began to', async () => {
    const a = await live('x', { volumes: { '/data': { volume: await sharedVolume() } } });
    Object.assign(TUNING, { bootMaxMs: 300, roomMs: 150 });
    await noRoom();
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${a.vm}`;
    for (let t = 0; t <= 120 * MIN; t += 10 * MIN) { await monitorPass(at(t)); await Bun.sleep(100); }
    const d = (await pg`SELECT status, error_message FROM app_deployments WHERE app_id = ${a.id} AND seq = 2`)[0]!;
    expect([d.status, d.error_message, await releases(a.id)]).toEqual(['booting', expect.stringMatching(/capacity|room/i), 2]);
    await open();
    await rig.until('it to serve from the other host', async () => { const s = await serving(a.id); return s.length === 1 && s[0].host === other; });
    expect(await releases(a.id)).toBe(2);
  });

  for (const [what, seen, tries] of [
    ['cannot be asked is replaced, more and more slowly, and never given up on', { kind: 'unreachable', detail: 'the VM\'s host did not answer' }, [1, 2, 3, 4, 4, 4, 4]],
    ['answers badly is replaced five times, and that is the end', { kind: 'answered', status: 500 }, [1, 2, 3, 4, 5]],
  ] as const) dbTest(`a new VM whose app ${what}`, async () => {
    const [{ __setAppsPlatformForTests }, { platform }] = await Promise.all([import('./worker'), import('./platform')]);
    const a = await live('x');
    Object.assign(TUNING, { healthMaxMs: 100 });
    let bad = true;
    __setAppsPlatformForTests({ probe: (vm, o) => (bad && vm !== a.vm ? Promise.resolve(seen) : platform.probe(vm, o)), appLog: async () => '' });
    await pg`UPDATE apps SET replicas = 2 WHERE id = ${a.id}`;
    const row = async () => (await pg`SELECT id, restarts, extract(epoch from next_restart_at - now())::int / 60 AS wait, sandbox_id FROM app_vms WHERE app_id = ${a.id} AND state = 'starting' AND sandbox_id IS NULL`)[0] as any;
    const got: unknown[] = [];
    for (let was = ''; got.length < tries.length;) {
      await monitorPass();
      const r = await rig.until(`try ${got.length + 1} to be over`, async () => { const x = await row(); return x && x.id !== was && x.restarts > 0 && x; });
      got.push([r.restarts, r.wait]); was = r.id;
      if (got.length === tries.length) bad = false;
      await pg`UPDATE app_vms SET next_restart_at = now() WHERE id = ${r.id}`;
    }
    expect(got).toEqual(tries.map((n, i) => [n, Math.min(2 ** (i + 1), 30)]));
    await monitorPass();
    if (tries.length > HEALTH.maxRecoveries) { await rig.until('two VMs', async () => (await serving(a.id)).length === 2); return; }
    await Bun.sleep(500);
    expect([(await row()).restarts, (await serving(a.id)).length]).toEqual([HEALTH.maxRecoveries, 1]);
  });

  dbTest('an app from before is treated as before: up, stopped by its owner, given up on, or between two tries', async () => {
    const [up, off, over, between] = [await live('up'), await live('off'), await live('over'), await live('between')];
    expect((await rig.call('POST', `/${off.id}/stop`)).status).toBe(200);
    await rig.until('it to stop', async () => (await vmRow(off.vm)).state === 'stopped');
    // As they were left when a refusal took a try, and its reason was all that was said.
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ANY(${[over.vm, between.vm]})`;
    const left = (id: string, restarts: number, next: string, detail: string) => pg`UPDATE app_runtime SET health = 'unhealthy', detail = ${detail}, unhealthy_since = now() - interval '1 hour', restarts = ${restarts}, next_restart_at = now() + ${next}::interval WHERE app_id = ${id}`;
    await left(over.id, 5, '-1 minute', 'the VM is stopped');
    await left(between.id, 3, '10 minutes', 'host saturated — cannot start sandbox right now');
    const [{ now: from }] = await pg`SELECT now()` as any;
    const sent = async () => (await pg`SELECT sandbox_id, op FROM host_commands WHERE sandbox_id = ANY(${[up, off, over, between].map((a) => a.vm)}) AND created_at >= ${from}`).map((c) => [c.sandbox_id, c.op]);
    for (const m of [0, 5, 9]) await monitorPass(at(m * MIN));
    expect(await sent()).toEqual([]);
    for (const m of [11, 13]) { await monitorPass(at(m * MIN)); await rig.until('it to run', async () => (await vmRow(between.vm)).state === 'running'); }
    expect(await sent()).toEqual([[between.vm, 'sandbox.start']]);
    const now = await Promise.all([up, off, over, between].map(async (a) => { const r = await runtime(a.id); return [r.health, r.restarts, r.detail]; }));
    expect([now[0], now[2], now[3]]).toEqual([['healthy', 0, null], ['unhealthy', 5, 'the VM is stopped'], ['healthy', 4, null]]);
    expect((await rig.call('GET', `/${off.id}`)).body.state).toBe('stopped');
  });

  dbTest('apps that wait take no turn from one that deploys', async () => {
    const [{ __setAppsPlatformForTests }, { NotYet, platform }] = await Promise.all([import('./worker'), import('./platform')]);
    const waiting: Awaited<ReturnType<typeof live>>[] = [];
    for (let i = 0; i < 2 * TUNING.perProcess; i++) waiting.push(await live(`w${i}`));
    const ids = new Set(waiting.map((a) => a.id));
    let refused = 0;
    __setAppsPlatformForTests({ createVm: async (app, ...rest) => { if (!ids.has(app.id)) return platform.createVm(app, ...rest); refused++; throw new NotYet('no room', 1000); } });
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ANY(${waiting.map((a) => a.vm)})`;
    await monitorPass();
    await rig.until('all of them to wait', async () => refused >= ids.size);
    const from = Date.now(), b = await rig.create('web:1', 'b');
    expect((await rig.ended(b.d)).status).toBe('live');
    console.log(`[measured] a deploy beside ${ids.size} apps that wait, ${TUNING.perProcess} at a time: ${Date.now() - from} ms, ${refused} refusals`);
    expect(Date.now() - from).toBeLessThan(10_000);
  });
});

dbTest('many apps on one lost host: all are back, and no more VMs are asked for at a time than for any deploys', async () => {
  const all: Awaited<ReturnType<typeof live>>[] = [];
  for (let i = 0; i < 12; i++) all.push(await live(`m${i}`));
  const worker = await import('./worker'), { platform } = await import('./platform');
  let now = 0, most = 0, asked = 0;
  worker.__setAppsPlatformForTests({ createVm: async (...args) => { asked++; most = Math.max(most, ++now); try { return await platform.createVm(...args); } finally { now--; } } });
  await open();
  await rig.loseHost(rig.host);
  const from = Date.now();
  await verdict(...all.map((a) => a.vm));
  await Promise.all([monitorPass(), monitorPass()]); // and never two passes at once
  for (const a of all) await rig.until('it to serve from the other host', async () => { const s = await serving(a.id); return s.length === 1 && s[0].host === other; });
  console.log(`[measured] ${all.length} apps back ${((Date.now() - from) / 1000).toFixed(1)} s after the verdict, at most ${most} creates at once`);
  expect([asked, most <= TUNING.perProcess]).toEqual([12, true]);
  for (const a of all) expect(await releases(a.id)).toBe(2);
});

describe('a control plane that dies while it replaces the VM', () => {
  const spawn = (point?: string) => Bun.spawn(['bun', 'src/apps/worker.fixture.ts', ...(point ? [point] : [])], { cwd: `${import.meta.dir}/../..`, env: { ...process.env }, stdout: 'pipe', stderr: 'ignore' });
  for (const point of ['vm:asked', 'boot:created', 'switch:moved']) dbTest(`at ${point}: another goes on, and there is one new VM`, async () => {
    const a = await live('x');
    await open();
    TUNING.perProcess = 0; // this process only looks; the children deploy
    await rig.loseHost(rig.host);
    await verdict(a.vm);
    const first = spawn(point);
    let second: ReturnType<typeof spawn> | undefined;
    try {
      await monitorPass();
      const reader = (first.stdout as ReadableStream<Uint8Array>).getReader();
      for (let out = ''; !out.includes('PAUSED');) { const { done, value } = await reader.read(); if (done) throw new Error(`it ended before it paused: ${out}`); out += new TextDecoder().decode(value); }
      first.kill('SIGKILL');
      await first.exited;
      second = spawn();
      const [now] = await rig.until('it to serve from the other host', async () => { const s = await serving(a.id); return s.length === 1 && s[0].host === other && s; });
      await rig.settled(a.id);
      expect((await rig.vms()).map((v) => v.id)).toEqual([now.vm]);
    } finally { first.kill('SIGKILL'); second?.kill('SIGKILL'); await second?.exited; TUNING.perProcess = 4; }
  });
});
