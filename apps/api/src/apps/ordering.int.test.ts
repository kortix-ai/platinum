// Every action on an app is decided on the app as it is, one at a time, and all
// or none of it is written; what follows an answer looks again before it acts
// (act and wanted, apps/deploys.ts). Run: bun test src/apps/ordering.int.test.ts
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let TUNING: typeof import('./worker').TUNING;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  ({ TUNING } = await import('./worker'));
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const live = async () => { const a = await rig.create('web:1', 'one'); const d = await rig.ended(a.d); expect(d.status).toBe('live'); await rig.settled(a.id); return { ...a, vm: d.sandbox_id as string }; };
const vmState = async (id: string) => (await pg`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state as string;
const starts = async (vm: string) => (await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${vm} AND op = 'sandbox.start'`).length;
const env = (v: string) => ({ runtime_env: { RELEASE: { value: v } } });
const releases = async (id: string) => (await pg`SELECT 1 FROM app_deployments WHERE app_id = ${id}`).length;
const goneLive = async (r: { body: any }) => { const d = await rig.ended(r.body.deployment.id); expect(d.status).toBe('live'); return d; };
const stopped = (vm: string) => rig.until('the VM to stop', async () => await vmState(vm) === 'stopped');
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id); };
/** While `run` does, no release of any app can be written down. */
async function noReleases<T>(run: () => Promise<T>): Promise<T> {
  await pg.unsafe(`CREATE FUNCTION refuse_release() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
    CREATE TRIGGER refuse_release BEFORE INSERT ON app_deployments FOR EACH ROW EXECUTE FUNCTION refuse_release()`);
  try { return await run(); } finally { await pg.unsafe('DROP TRIGGER refuse_release ON app_deployments; DROP FUNCTION refuse_release()'); }
}

/** The next call of `target[name]` waits before it is made; everything else goes on. */
function hold<T extends object>(target: T, name: keyof T & string, answer?: unknown) {
  const real = (target as any)[name];
  let reached!: () => void, go!: () => void, held = false;
  const there = new Promise<void>((r) => { reached = r; }), wait = new Promise<void>((r) => { go = r; });
  const spy = spyOn(target as any, name).mockImplementation(async (...args: any[]) => {
    if (held) return real.apply(target, args);
    held = true; reached(); await wait;
    return answer ?? real.apply(target, args);
  });
  return { there, go: () => { go(); spy.mockRestore(); } };
}

describe('all of an action, or none', () => {
  for (const then of ['fails', 'goes on'] as const) {
    dbTest(`a create held up before its release, which then ${then}, takes nothing from what was done to the app meanwhile`, async () => {
      const { db } = await import('../db/client');
      const h = hold(db as any, 'transaction');
      const slug = rig.slug();
      const creating = rig.call('POST', '/', { slug, port: 8080, source: { kind: 'image', image: 'web:first' } });
      await h.there;
      // Only where the app's row has to be there before its release can be is there anything to act on.
      const [app] = await pg`SELECT id FROM apps WHERE slug = ${slug}`;
      if (app) await goneLive(await rig.call('POST', `/${app.id}/deploy`, { source: { kind: 'image', image: 'web:second' } }));
      const done = async () => { h.go(); return creating; };
      const r = then === 'fails' ? await noReleases(done) : await done();
      expect(r.status).toBe(then === 'fails' ? 500 : 201);
      const [after] = await pg`SELECT id, current_deployment_id FROM apps WHERE slug = ${slug}`;
      if (then === 'fails') expect(!!after?.current_deployment_id).toBe(!!app);
      else { const d = await goneLive(r); expect([d.source, d.commit]).toEqual([(await rig.app(after!.id)).source, null]); }
      if (after) await remove(after.id);
    });
  }

  dbTest('what is done stays done when the app cannot be refreshed after it', async () => {
    await pg.unsafe(`CREATE FUNCTION refuse_state() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
      CREATE TRIGGER refuse_state BEFORE UPDATE ON apps FOR EACH ROW WHEN (NEW.state IS DISTINCT FROM OLD.state) EXECUTE FUNCTION refuse_state()`);
    let r;
    try { r = await rig.call('POST', '/', { slug: rig.slug(), port: 8080, source: { kind: 'image', image: 'web:1' } }); }
    finally { await pg.unsafe('DROP TRIGGER refuse_state ON apps; DROP FUNCTION refuse_state()'); }
    expect(r.status).toBe(201);
    await rig.until('it to go live', async () => (await rig.app(r.body.id)).current_deployment_id === r.body.deployment.id, 30_000);
    await remove(r.body.id);
  });

  dbTest('an edit whose release cannot be queued is not saved, and does not ship with the next one', async () => {
    const a = await live();
    expect((await noReleases(() => rig.call('PATCH', `/${a.id}`, { port: 9876 }))).status).toBe(500);
    expect((await rig.app(a.id)).port).toBe(8080);
    const next = await goneLive(await rig.call('PATCH', `/${a.id}`, env('two')));
    expect([next.config.port, next.env_snapshot.RELEASE.value]).toEqual([8080, 'two']);
    await remove(a.id);
  });

  dbTest('a create whose release cannot be queued leaves no app, and its slug free', async () => {
    const body = { slug: rig.slug(), port: 8080, source: { kind: 'image', image: 'web:1' } };
    expect((await noReleases(() => rig.call('POST', '/', body))).status).toBe(500);
    expect(await pg`SELECT 1 FROM apps WHERE slug = ${body.slug}`).toHaveLength(0);
    const again = await rig.call('POST', '/', body);
    expect(again.status).toBe(201);
    await rig.ended(again.body.deployment.id);
    await remove(again.body.id);
  });

  dbTest('an edit saved without its release, the two databases having parted, ships when it is asked for again', async () => {
    const a = await live();
    await pg`UPDATE apps SET port = 9090 WHERE id = ${a.id}`;
    expect((await rig.call('PATCH', `/${a.id}`, { name: 'renamed' })).body.redeploy_queued).toBe(false);
    expect((await goneLive(await rig.call('PATCH', `/${a.id}`, { port: 9090 }))).config.port).toBe(9090);
    expect((await rig.call('PATCH', `/${a.id}`, { port: 9090 })).body.redeploy_queued).toBe(false);
    await remove(a.id);
  });
});

describe('what follows an answer looks again before it acts', () => {
  for (const [since, act] of [
    ['stopped', async (id: string) => { expect((await rig.call('POST', `/${id}/stop`)).status).toBe(200); }],
    ['given a new release', async (id: string) => { await goneLive(await rig.call('POST', `/${id}/deploy`)); }],
  ] as const) {
    dbTest(`a restart does not start the VM of an app that was ${since} while it waited`, async () => {
      const { platform } = await import('./platform');
      const a = await live();
      TUNING.drainMs = 20_000; // the old VM is still there to be started
      const real = platform.vmState;
      let reached!: () => void, go!: () => void, held = false;
      const there = new Promise<void>((r) => { reached = r; }), wait = new Promise<void>((r) => { go = r; });
      const spy = spyOn(platform, 'vmState').mockImplementation(async (id: string) => {
        const s = await real(id);
        if (!held && id === a.vm && s.state === 'stopped') { held = true; reached(); await wait; }
        return s;
      });
      try {
        await rig.call('POST', `/${a.id}/restart`);
        await there;
        await act(a.id);
        go();
        await Bun.sleep(700);
        expect([await starts(a.vm), await vmState(a.vm)]).toEqual([0, 'stopped']);
      } finally { go(); spy.mockRestore(); TUNING.drainMs = 0; }
      await pg`UPDATE app_deployments SET run_at = now() WHERE app_id = ${a.id} AND run_at IS NOT NULL`;
      await remove(a.id);
    });
  }

  dbTest('a start, held up, does not start an app stopped since', async () => {
    const { platform } = await import('./platform');
    const a = await live();
    await rig.call('POST', `/${a.id}/stop`);
    await stopped(a.vm);
    const h = hold(platform, 'vmState');
    const starting = rig.call('POST', `/${a.id}/start`);
    await h.there;
    await rig.call('POST', `/${a.id}/stop`);
    h.go();
    const r = await starting;
    expect([r.status, r.body.code]).toEqual([409, 'app_stopped']);
    expect([await starts(a.vm), (await rig.app(a.id)).state]).toEqual([0, 'stopped']);
    await remove(a.id);
  });

  dbTest('a stop, held up, does not take down an app started again since', async () => {
    const { platform } = await import('./platform');
    const a = await live();
    const h = hold(platform, 'neverWakeOnVisit');
    const stopping = rig.call('POST', `/${a.id}/stop`);
    await h.there;
    expect((await rig.call('POST', `/${a.id}/start`)).status).toBe(200);
    h.go();
    expect((await stopping).body.sandbox).toBeNull();
    await Bun.sleep(300);
    expect([await vmState(a.vm), (await rig.app(a.id)).state]).toEqual(['running', 'running']);
    await remove(a.id);
  });

  dbTest('a restart, held up, does not stop a VM that was replaced since', async () => {
    const { platform } = await import('./platform');
    const a = await live();
    TUNING.drainMs = 20_000;
    const h = hold(platform, 'vmState');
    try {
      const restarting = rig.call('POST', `/${a.id}/restart`);
      await h.there;
      const d = await rig.call('POST', `/${a.id}/deploy`);
      await rig.until('the new release', async () => (await rig.app(a.id)).current_deployment_id === d.body.deployment.id);
      h.go();
      const r = await restarting;
      expect([r.status, r.body.code]).toEqual([409, 'app_stopped']);
      expect(await vmState(a.vm)).toBe('running'); // it still serves out its drain
    } finally { h.go(); TUNING.drainMs = 0; }
    await pg`UPDATE app_deployments SET run_at = now() WHERE app_id = ${a.id} AND run_at IS NOT NULL`;
    await remove(a.id);
  });

  dbTest('a deploy at the switch does not go live on an app stopped just before', async () => {
    const { __setAppsPauseForTests } = await import('./worker');
    const a = await live();
    let reached!: () => void, go!: () => void;
    const there = new Promise<void>((r) => { reached = r; }), wait = new Promise<void>((r) => { go = r; });
    __setAppsPauseForTests(async (point) => { if (point === 'switch:begun') { reached(); await wait; } });
    try {
      const d = (await rig.call('PATCH', `/${a.id}`, env('two'))).body.deployment.id;
      await there;
      await rig.call('POST', `/${a.id}/stop`);
      go();
      const end = await rig.ended(d);
      expect([end.status, end.error.message]).toEqual(['cancelled', 'the app was stopped']);
    } finally { go(); __setAppsPauseForTests(null); }
    await rig.settled(a.id);
    expect(await rig.app(a.id)).toMatchObject({ current_deployment_id: a.d, state: 'stopped' });
    // Started, it is the edited app.
    expect((await goneLive(await rig.call('POST', `/${a.id}/start`))).env_snapshot.RELEASE.value).toBe('two');
    await remove(a.id);
  });

  dbTest('a worker that lost its release at the switch does not point the app at it', async () => {
    const { __setAppsPauseForTests, kickApps } = await import('./worker');
    const a = await live();
    let reached!: () => void, go!: () => void, held = false;
    const there = new Promise<void>((r) => { reached = r; }), wait = new Promise<void>((r) => { go = r; });
    // Only the first worker stalls. The one that takes the release from it goes on.
    __setAppsPauseForTests(async (point) => { if (point === 'switch:begun' && !held) { held = true; reached(); await wait; } });
    try {
      const d = (await rig.call('POST', `/${a.id}/deploy`)).body.deployment.id;
      await there;
      const { lease_owner: stalled } = await rig.release(d);
      await rig.call('POST', `/${a.id}/stop`);
      // The stalled worker's timer still renews here: lapse its lease until another has the release.
      await rig.until('another worker to cancel it', async () => {
        await pg`UPDATE app_deployments SET lease_expires_at = now() - interval '1 second' WHERE id = ${d} AND lease_owner = ${stalled}`;
        kickApps();
        return (await rig.release(d)).status === 'cancelled';
      });
      await rig.settled(a.id);
      const lost = await rig.release(d);
      expect((await rig.vms()).map((v) => v.id)).not.toContain(lost.sandbox_id);
      expect((await rig.call('POST', `/${a.id}/start`)).status).toBe(200);
      go();
      await Bun.sleep(1000);
      expect(await rig.app(a.id)).toMatchObject({ current_deployment_id: a.d, current_sandbox_id: a.vm, current_seq: 1 });
      expect((await rig.visit(a.slug)).body).toBe(`sandbox ${a.vm}`);
      expect(await rig.release(d)).toMatchObject({ status: 'cancelled', error: { message: 'the app was stopped' } });
    } finally { go(); __setAppsPauseForTests(null); }
    // The next deploy goes live as ever.
    await goneLive(await rig.call('POST', `/${a.id}/deploy`));
    await remove(a.id);
  });

  dbTest('a worker works on a release as it claimed it, not as another that took it from it left it', async () => {
    const { __setAppsPauseForTests, kickApps } = await import('./worker');
    const a = await live();
    const owners: (string | null)[] = [];
    // The first try is cut off at the switch, so that the release is claimed again there.
    __setAppsPauseForTests(async (point, d) => {
      if (point !== 'switch:begun') return;
      owners.push(d.leaseOwner);
      if (owners.length === 1) throw new Error('cut off');
    });
    try {
      const d = (await rig.call('POST', `/${a.id}/deploy`)).body.deployment.id;
      await rig.until('the first try to be cut off', async () => owners.length === 1);
      // From here every claim of it is overtaken at once: its lease is another worker's by the time it is written.
      await pg.unsafe(`CREATE FUNCTION overtake() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          UPDATE app_deployments SET lease_owner = 'another', lease_expires_at = now() + interval '1 minute' WHERE id = NEW.id; RETURN NULL; END $$;
        CREATE TRIGGER overtake AFTER UPDATE ON app_deployments FOR EACH ROW
          WHEN (NEW.id = '${d}' AND NEW.lease_owner IS NOT NULL AND NEW.lease_owner <> 'another' AND NEW.lease_owner IS DISTINCT FROM OLD.lease_owner) EXECUTE FUNCTION overtake()`);
      try {
        await rig.until('the release to be claimed again', async () => {
          await pg`UPDATE app_deployments SET run_at = now() WHERE id = ${d} AND lease_owner IS NULL`;
          kickApps();
          return owners.length === 2;
        });
      } finally { await pg.unsafe('DROP TRIGGER overtake ON app_deployments; DROP FUNCTION overtake()'); }
      expect(owners[1]).toStartWith(`${process.pid}-`);
      // It knew that the release was no longer its own, and the app is where it was.
      expect(await rig.app(a.id)).toMatchObject({ current_deployment_id: a.d, current_sandbox_id: a.vm });
      expect((await rig.release(d)).lease_owner).toBe('another');
      await pg`UPDATE app_deployments SET lease_owner = NULL, lease_expires_at = NULL, run_at = now() WHERE id = ${d}`;
      kickApps();
      expect((await rig.ended(d)).status).toBe('live');
    } finally { __setAppsPauseForTests(null); }
    await remove(a.id);
  });

  const look = async (id: string) => {
    const [{ db }, { apps }, { eq }] = await Promise.all([import('../db/client'), import('./schema'), import('drizzle-orm')]);
    return (await db.select().from(apps).where(eq(apps.id, id)))[0]!;
  };
  dbTest('a recovery that looked before does not boot the old release over a newer live one', async () => {
    const { checkApp } = await import('./monitor');
    const a = await live();
    const seen = await look(a.id);
    const newer = await goneLive(await rig.call('PATCH', `/${a.id}`, env('two')));
    await rig.settled(a.id); // the old VM is deleted
    await checkApp(seen);
    await rig.settled(a.id);
    expect([(await rig.app(a.id)).current_deployment_id, await releases(a.id)]).toEqual([newer.id, 2]);
    await remove(a.id);
  });
  dbTest('a recovery that looked before does not start an app that was stopped since', async () => {
    const { checkApp } = await import('./monitor');
    const a = await live();
    const seen = await look(a.id);
    await rig.call('POST', `/${a.id}/stop`);
    await stopped(a.vm);
    await checkApp(seen);
    expect([await starts(a.vm), await vmState(a.vm)]).toEqual([0, 'stopped']);
    await remove(a.id);
  });
});

dbTest('a restart whose VM is lost runs the live release again, not an edit saved since', async () => {
  const a = await live();
  await pg`UPDATE apps SET port = 9090 WHERE id = ${a.id}`;
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${a.vm}`;
  const r = await rig.call('POST', `/${a.id}/restart`);
  expect([r.status, r.body.op]).toEqual([202, 'restart']);
  expect((await goneLive(r)).config.port).toBe(8080);
  await remove(a.id);
});

dbTest('a start that is refused leaves the app stopped as it was', async () => {
  const { platform } = await import('./platform');
  const a = await live();
  await rig.call('POST', `/${a.id}/stop`);
  await stopped(a.vm);
  const before = await rig.app(a.id);
  const spy = spyOn(platform, 'startVm').mockResolvedValue({ status: 402, body: { error: 'no credits', code: 'insufficient_credits' }, retryAfterS: null });
  const r = await rig.call('POST', `/${a.id}/start`);
  spy.mockRestore();
  expect([r.status, r.body.code]).toEqual([402, 'insufficient_credits']);
  expect(await rig.app(a.id)).toMatchObject({ state: 'stopped', stopped_at: before.stopped_at });
  expect((await pg`SELECT detail FROM app_runtime WHERE app_id = ${a.id}`)[0]!.detail).toBeNull();
  await remove(a.id);
});

for (const since of ['started again', 'deployed'] as const) {
  dbTest(`a start refused late does not stop an app that was ${since} since`, async () => {
    const { platform } = await import('./platform');
    const a = await live();
    await rig.call('POST', `/${a.id}/stop`);
    await stopped(a.vm);
    const h = hold(platform, 'startVm', { status: 402, body: { error: 'no credits', code: 'insufficient_credits' }, retryAfterS: null });
    const refused = rig.call('POST', `/${a.id}/start`);
    await h.there;
    const next = await rig.call('POST', `/${a.id}/${since === 'deployed' ? 'deploy' : 'start'}`);
    h.go();
    expect((await refused).status).toBe(402);
    expect((await rig.app(a.id)).stopped_at).toBeNull();
    if (since === 'deployed') await goneLive(next);
    else await rig.until('its VM to run', async () => await vmState(a.vm) === 'running');
    await remove(a.id);
  });
}

dbTest('a cancel says how far the release was by then', async () => {
  const { cancelDeploy } = await import('./deploys');
  const a = await live();
  rig.holdBoots = true;
  try {
    rig.builds.set('docker.io/library/web:cancel', { ms: 400 });
    const id = (await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:cancel' } })).body.deployment.id;
    await rig.until('it to build', async () => (await rig.release(id)).status === 'building');
    const [{ db }, { appDeployments }, { eq }] = await Promise.all([import('../db/client'), import('./schema'), import('drizzle-orm')]);
    const [seen] = await db.select().from(appDeployments).where(eq(appDeployments.id, id));
    await rig.until('it to boot', async () => (await rig.release(id)).status === 'booting');
    expect(await cancelDeploy(seen!)).toBe(true);
    const d = await rig.release(id);
    expect([d.status, d.error.step, d.steps.map((x: any) => x.status)]).toEqual(['cancelled', 'boot', ['done', 'skipped', 'skipped', 'skipped', 'skipped']]);
  } finally { rig.holdBoots = false; }
  await rig.settled(a.id);
  await remove(a.id);
});

dbTest('more releases queued at once than the pool has connections: all are, each with its number, and others still get one', async () => {
  const { act } = await import('./deploys');
  const { db } = await import('../db/client');
  const { sql } = await import('drizzle-orm');
  const a = await live();
  let over = false, answered = 0;
  const all = Promise.all(Array.from({ length: 40 }, () => act(a.id, (x) => x.queue({ by: null, trigger: 'manual', createdBy: null })))).finally(() => { over = true; });
  while (!over) { await db.execute(sql`SELECT 1`); answered++; await Bun.sleep(5); }
  const seqs = (await all).map((d) => d.seq).sort((x, y) => x - y);
  expect(seqs).toEqual(Array.from({ length: 40 }, (_, i) => i + 2));
  expect(answered).toBeGreaterThan(0); // it waits its turn for a connection; it used to get none, nor did they
  const last = await rig.until('the last to be live', async () => { const x = await rig.app(a.id); return x.current_seq === 41 && x; });
  expect(last.current_seq).toBe(41);
  await remove(a.id);
});
