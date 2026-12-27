// An app whose host is lost: a new VM on another host, by the real verdict
// (reconciler.ts), the real monitor and deploy worker, over a real Postgres
// (apps/testRig.ts). The hosts are stood in for.
// Run: bun test src/apps/lostHost.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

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
  await pg`UPDATE hosts SET vol_v = 9, metadata = metadata || ${pg.json({ sharedfsV: 1 })} WHERE id IN (${rig.host}, ${other})`;
  ({ TUNING } = await import('./worker'));
  was = { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000, bootMaxMs: 10 * 60_000, roomMs: 60_000, perProcess: 4 };
  Object.assign(TUNING, was);
  ({ monitorPass, HEALTH } = await import('./monitor'));
  reconciler = await import('../reconciler');
});
afterEach(async () => {
  rig.answers.clear(); rig.holdBoots = false; rig.full.clear(); rig.dark.clear();
  if (!DB_READY) return;
  Object.assign(TUNING, was);
  reconciler.__setListeningSinceForTest(null);
  (await import('./worker')).__setAppsPlatformForTests(null);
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
    const vol = `vol_${ulid()}`;
    await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, fs_type) VALUES (${vol}, ${rig.org}, 'lost-host', 1, 'available', 'vol', 'vold', 'sharedfs')`;
    const a = await live('x', { volumes: { '/data': { volume: vol } } });
    expect(await pg`SELECT 1 FROM volume_mounts WHERE sandbox_id = ${a.vm} AND volume_id = ${vol}`).toHaveLength(1);
    await open();
    await rig.loseHost(rig.host);
    await verdict(a.vm);
    for (const m of [0, 3, 10, 30]) await monitorPass(at(m * MIN));
    expect([await releases(a.id), (await vmRow(a.vm)).deleted_at, (await rig.vms()).map((v) => v.id)]).toEqual([1, null, [a.vm]]);
    expect(await runtime(a.id)).toMatchObject({ restarts: 4, health: 'unhealthy' });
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
    const gen = `1700000000000-${'a'.repeat(32)}`, key = (n: string) => `snaps/${a.vm}/generations/${gen}/${n}`;
    await pg`UPDATE sandboxes SET state = 'stopped', stopped_at = now() - interval '1 hour', snap_refs_uploaded_at = now(), snap_refs_generation = ${gen}, snap_refs_rootfs_key = ${key('rootfs.json')}, snap_refs_mem_key = ${key('mem.json')},
      snap_refs_sidecar_key = ${key('sidecar.tar')}, snap_refs_descriptor_key = ${key('resume-v2.json')}, snap_refs_bucket = 'b', snap_refs_descriptor_etag = 'e',
      snap_refs_rootfs_size = 1048576, snap_refs_mem_size = 1048576, snap_refs_sidecar_size = 1024 WHERE id = ${a.vm}`;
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
    await open();
    await rig.until('it to serve from the other host', async () => { const s = await serving(a.id); return s.length === 1 && s[0].host === other; });
    expect(await releases(a.id)).toBe(2);
  });

  dbTest('one VM of two waits as long, and its place is not given up', async () => {
    const a = await live('x');
    await pg`UPDATE apps SET replicas = 2 WHERE id = ${a.id}`;
    await monitorPass();
    await rig.until('two VMs', async () => (await serving(a.id)).length === 2);
    const vms = (await serving(a.id)).map((v) => v.vm);
    Object.assign(TUNING, { bootMaxMs: 300, roomMs: 150 });
    await rig.loseHost(rig.host);
    await verdict(...vms);
    for (let t = 0; t <= 120 * MIN; t += 10 * MIN) { await monitorPass(at(t)); await Bun.sleep(200); }
    const waits = await pg`SELECT restarts, sandbox_id, error FROM app_vms WHERE app_id = ${a.id} AND state = 'starting'`;
    expect(waits.map((v) => [v.restarts, v.sandbox_id])).toEqual([[0, null], [0, null]]);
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
