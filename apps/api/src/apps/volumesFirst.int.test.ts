// An app's program starts once its volumes are mounted: what its VM is told, what a deploy says where that does not work
// out, and what becomes of images from before they could wait. The waiting itself is the image's
// (infra/test/pt-app-volumes-first.test.sh, hosts/invm-agent volwait.go).
// Over the real routes and a real Postgres (apps/testRig.ts). Run: bun test src/apps/volumesFirst.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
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
let worker: typeof import('./worker');
/** What the app's VM has in its log. */
let printed = '';

beforeAll(async () => {
  if (DB_READY) await rig.up(); // first: the proxy reads the rig's edge port when it is loaded
  worker = await import('./worker');
  if (!DB_READY) return;
  Object.assign(worker.TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1000, leaseMs: 3000 });
  worker.__setAppsPlatformForTests({ appLog: async () => printed, runReleaseCmd: (id, cmd) => rig.runReleaseCmd(id, cmd) });
  await pg`UPDATE hosts SET vol_v = 9, metadata = metadata || ${pg.json({ sharedfsV: 1 })} WHERE id = ${rig.host}`;
});
const waiting = rig.caps;
afterEach(() => { printed = ''; rig.answers.clear(); rig.builds.clear(); rig.caps = waiting; });
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM volume_mounts WHERE org_id = ${rig.org}`;
    await pg`DELETE FROM volumes WHERE org_id = ${rig.org}`;
    await rig.down();
  }
  await pg.end();
});

async function shared(): Promise<string> {
  const id = `vol_${ulid()}`;
  await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, fs_type) VALUES (${id}, ${rig.org}, ${`shared-${id.slice(-8).toLowerCase()}`}, 1, 'available', 'vol', 'vold', 'sharedfs')`;
  return id;
}
const waitsFor = async (vm: string) => (await pg`SELECT env_vars->>'PT_APP_AFTER' AS v FROM sandboxes WHERE id = ${vm}`)[0]!.v;
const log = async (d: string) => (await pg`SELECT build_log AS log FROM app_deployment_logs WHERE deployment_id = ${d}`)[0]?.log ?? '';
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };
const step = (d: any, name: string) => d.steps.find((s: any) => s.name === name).status;
const live = async (id: string) => rig.release((await rig.app(id)).current_deployment_id);
/** The image of this release as one built before images could wait: its VM said so, or nobody asked. */
const makeOld = (d: any, caps: string[] | null = ['vol1', 'vol1.nodefs']) => pg`UPDATE templates SET guest_caps = ${caps && pg.json(caps)} WHERE id = ${d.template_id}`;
/** What the host was asked to do with this VM. */
const askedOf = async (vm: string) => (await pg`SELECT op FROM host_commands WHERE sandbox_id = ${vm} AND op IN ('sandbox.create', 'sandbox.stop', 'sandbox.start') ORDER BY created_at`).map((c) => c.op.slice('sandbox.'.length)).join(' ');
/** Named by its digest: built again it is the same. A tag can have moved, and is refused (the test with a release command). */
const byDigest = (c: string) => `web@sha256:${c.repeat(64)}`;
const onVolume = async () => ({ volumes: { '/data': { volume: await shared() } } });
const host = async () => (await pg`SELECT state FROM hosts WHERE id = ${rig.host}`)[0]!.state;
/** A build of this image takes until `end`, however slow the machine. `begun`: the host has the one of this release. */
function heldBuild(image: string) {
  const asked = `docker.io/library/${image}`; // what the host is told to build
  rig.builds.set(asked, { ms: Infinity });
  return {
    begun: (d: string) => rig.until('its build', async () => (await rig.release(d)).template_id),
    end: () => { rig.builds.set(asked, { ms: 0 }); },
  };
}

dbTest('every VM of a release is told the paths of its volumes, whatever the app\'s variables say; one without volumes nothing', async () => {
  const [a, b] = [await shared(), await shared()];
  const app = await rig.create('web:after', 'one', {
    replicas: 2, volumes: { '/data': { volume: a }, '/srv/a:b"c"': { volume: b, read_only: true } },
    runtime_env: { RELEASE: { value: 'one' }, PT_APP_AFTER: { value: '[]' } },
  });
  const one = await rig.ended(app.d);
  expect(one.status).toBe('live');
  const vms = await pg`SELECT sandbox_id FROM app_vms WHERE deployment_id = ${app.d}`;
  expect(await Promise.all(vms.map((v) => waitsFor(v.sandbox_id)))).toEqual(Array(2).fill('["/data","/srv/a:b\\"c\\""]'));

  const plain = await rig.create('web:after-none', 'none');
  expect(await waitsFor((await rig.ended(plain.d)).sandbox_id)).toBeNull();
  await remove(app.id); await remove(plain.id);
});

dbTest('a deploy whose volumes never come fails, and says what the app waits for', async () => {
  rig.answers.set('waits', { down: true });
  printed = '[platinum] The program starts once its volumes are mounted. Not mounted yet: /data.\n';
  const app = await rig.create('web:after-waits', 'waits', { volumes: { '/data': { volume: await shared() } } });
  const d = await rig.ended(app.d);
  expect([d.status, d.error.code, d.error.step]).toEqual(['failed', 'health_failed', 'health']);
  expect(d.error.hint).toStartWith('The program starts once its volumes are mounted. Not mounted yet: /data. ');
  await remove(app.id);
});

dbTest('an edit, a rollback, a restart and a start build an image again that does not wait; one that does is used as it is', async () => {
  const { monitorPass } = await import('./monitor');
  const app = await rig.create(byDigest('a'), 'old', await onVolume());
  const edit = async (path: string) => rig.ended((await rig.call('PATCH', `/${app.id}`, { health_path: path })).body.deployment.id);
  const back = async (to: number) => rig.ended((await rig.call('POST', `/${app.id}/rollback`, { to_release: to })).body.deployment.id);
  const one = await rig.ended(app.d);
  const two = await edit('/two');
  await rig.settled(app.id);
  const three = await back(1);
  expect([two, three].map((d) => [d.status, d.template_id, step(d, 'build')])).toEqual(Array(2).fill(['live', one.template_id, 'skipped']));
  await rig.settled(app.id);

  // Nobody asked a VM of it, which says nothing for it; then one did.
  await makeOld(one, null);
  const four = await edit('/four');
  await rig.settled(app.id);
  expect([four.status, four.trigger, step(four, 'build')]).toEqual(['live', 'env', 'done']);
  await makeOld(one);
  const five = await back(1);
  await rig.settled(app.id);
  expect([five.status, five.source.image, five.restore_of, five.config.health_path, step(five, 'build')]).toEqual(['live', byDigest('a'), one.id, '/', 'done']);
  expect(await log(five.id)).toContain('This release was built again');
  expect(new Set([one, four, five].map((d) => d.template_id)).size).toBe(3);

  // What serves is not stopped before the new one does.
  await makeOld(five);
  const again = await rig.call('POST', `/${app.id}/restart`);
  expect([again.status, again.body.op, again.body.state]).toEqual([202, 'restart', 'deploying']);
  const six = await rig.ended(again.body.deployment.id);
  expect([six.status, six.restore_of, step(six, 'build'), await askedOf(five.sandbox_id)]).toEqual(['live', five.id, 'done', 'create']);
  await rig.settled(app.id);
  // From here a restart is one: the same VM, down and up.
  expect((await rig.call('POST', `/${app.id}/restart`)).body.deployment).toBeUndefined();
  await rig.until('the restart', async () => await askedOf(six.sandbox_id) === 'create stop start');
  expect((await live(app.id)).id).toBe(six.id);

  // Stopped and started: its VM is left down while its replacement is made.
  await makeOld(six);
  await rig.call('POST', `/${app.id}/stop`);
  await rig.until('the stop', async () => (await pg`SELECT state FROM sandboxes WHERE id = ${six.sandbox_id}`)[0]!.state === 'stopped');
  const build = heldBuild(byDigest('a'));
  const start = await rig.call('POST', `/${app.id}/start`);
  expect([start.status, start.body.op, start.body.state]).toEqual([202, 'start', 'deploying']);
  await build.begun(start.body.deployment.id);
  await monitorPass(); await monitorPass();
  expect((await rig.release(start.body.deployment.id)).status).toBe('building');
  build.end();
  expect((await rig.ended(start.body.deployment.id)).status).toBe('live');
  expect(await askedOf(six.sandbox_id)).toBe('create stop start stop');
  await remove(app.id);
});

for (const why of ['cmd', 'tag']) dbTest(`with a release command, or from an image's tag, it is refused instead, and nothing changes: ${why}`, async () => {
  const app = why === 'cmd' ? await rig.createWithCmd('web:after-cmd', why, ['bin/migrate'], await onVolume()) : await rig.create('web:after-cmd', why, await onVolume());
  const one = await rig.ended(app.d);
  const two = await rig.ended(await rig.deploy(app.id, 'web:after-cmd2'));
  await rig.settled(app.id);
  await makeOld(one); await makeOld(two);
  const refused = async (r: Promise<{ status: number; body: any }>) => {
    const { status, body } = await r;
    expect([status, body.code]).toEqual([409, 'restore_refused']);
    expect(body.error).toContain('its image was built before an app could wait for its volumes');
    expect(body.error).toContain('Deploy the app again');
  };
  const was = await rig.app(app.id);
  await refused(rig.call('POST', `/${app.id}/rollback`, { to_release: 1 }));
  await refused(rig.call('POST', `/${app.id}/restart`));
  expect([await rig.app(app.id), await askedOf(two.sandbox_id)]).toEqual([was, 'create']);
  await rig.call('POST', `/${app.id}/stop`);
  const { stopped_at } = await rig.app(app.id);
  await refused(rig.call('POST', `/${app.id}/start`));
  expect(await rig.app(app.id)).toMatchObject({ stopped_at, state: 'stopped', current_deployment_id: two.id });
  // What it says to do starts the app, and runs the command if there is one.
  const next = await rig.ended(await rig.deploy(app.id, 'web:after-cmd2'));
  expect([next.status, step(next, 'build'), step(next, 'release')]).toEqual(['live', 'done', why === 'cmd' ? 'done' : 'skipped']);
  await remove(app.id);
});

dbTest('without room for the VM of an image built again, the deploy ends and says why, and the VM there is goes on', async () => {
  const { monitorPass } = await import('./monitor');
  const was = { bootMaxMs: worker.TUNING.bootMaxMs, roomMs: worker.TUNING.roomMs };
  const app = await rig.create(byDigest('b'), 'full', await onVolume());
  const one = await rig.ended(app.d);
  await rig.settled(app.id);
  await makeOld(one);
  try {
    Object.assign(worker.TUNING, { bootMaxMs: 400, roomMs: 100 });
    for (const op of ['restart', 'start']) {
      if (op === 'start') {
        await rig.call('POST', `/${app.id}/stop`);
        await rig.until('the stop', async () => (await pg`SELECT state FROM sandboxes WHERE id = ${one.sandbox_id}`)[0]!.state === 'stopped');
      }
      const build = heldBuild(byDigest('b'));
      const { body } = await rig.call('POST', `/${app.id}/${op}`);
      // The host has the build before it is full: a build that finds no host is another failure (build_failed).
      await build.begun(body.deployment.id);
      rig.full.add(rig.host);
      await rig.until('a full host', async () => await host() === 'draining');
      build.end();
      const d = await rig.ended(body.deployment.id);
      expect([op, d.status, d.error.code, d.error.step]).toEqual([op, 'failed', 'boot_failed', 'boot']);
      expect(d.error.message).toMatch(/capacity|room/i);
      rig.full.clear();
      await rig.until('room', async () => await host() === 'ready');
    }
    await monitorPass();
    await rig.until('its VM', async () => (await askedOf(one.sandbox_id)).endsWith('stop start'));
    expect((await live(app.id)).id).toBe(one.id);
  } finally { Object.assign(worker.TUNING, was); rig.full.clear(); }
  await remove(app.id);
});

dbTest('an app that went down by itself is brought back from the image it has', async () => {
  const { monitorPass } = await import('./monitor');
  const app = await rig.create('web:after-down', 'down', await onVolume());
  const one = await rig.ended(app.d);
  await rig.settled(app.id);
  await makeOld(one);
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${one.sandbox_id}`;
  await monitorPass();
  await rig.until('its VM', async () => await askedOf(one.sandbox_id) === 'create start');
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${one.sandbox_id}`;
  await pg`UPDATE app_runtime SET next_restart_at = NULL WHERE app_id = ${app.id}`;
  await monitorPass();
  await rig.until('another', async () => (await rig.app(app.id)).current_seq === 2);
  const two = await live(app.id);
  expect([two.template_id, step(two, 'build')]).toEqual([one.template_id, 'skipped']);
  await remove(app.id);
});

dbTest('a deploy that built an image which does not wait fails, and says why; an app without volumes runs on it', async () => {
  rig.caps = ['vol1', 'vol1.nodefs'];
  const app = await rig.create('web:after-host', 'host');
  const one = await rig.ended(app.d);
  const add = async (volumes: unknown) => rig.ended((await rig.call('PATCH', `/${app.id}`, { volumes })).body.deployment.id);
  const { volumes } = await onVolume();
  const two = await add(volumes);
  expect([one.status, step(two, 'build'), two.status, two.error]).toEqual(['live', 'done', 'failed', {
    code: 'boot_failed', step: 'boot', hint: 'Nothing is wrong with the app. Deploy again later.',
    message: 'this image would start the app before its volumes are mounted: the host that built it has not been updated yet',
  }]);
  expect(await rig.visit(app.slug)).toEqual({ status: 200, body: `sandbox ${one.sandbox_id}` });

  // A VM that gives no answer is asked again; one of an app without volumes is not waited for.
  rig.caps = new Error('no answer');
  await add(null);
  const three = await rig.ended(await rig.deploy(app.id, 'web:after-host'));
  expect(three.status).toBe('live');
  const id = (await rig.call('PATCH', `/${app.id}`, { volumes })).body.deployment.id;
  await rig.until('its VM', async () => (await rig.release(id)).attempts > 0 && (await rig.release(id)).status === 'booting');
  rig.caps = waiting;
  const four = await rig.ended(id);
  expect([four.status, step(four, 'build')]).toEqual(['live', 'done']);
  await remove(app.id);
});

test('the platform\'s last word in an app\'s log is the reason, unless the app has started since', () => {
  const said = (...lines: string[]) => worker.platformSaid(`${lines.join('\n')}\n`);
  const waits = '[platinum] The program starts once its volumes are mounted. Not mounted yet: /data.';
  expect(said('listening on 8080')).toBeNull();
  expect(said(waits)).toBe('The program starts once its volumes are mounted. Not mounted yet: /data.');
  expect(said(waits, '[platinum] The volumes were mounted after 6 s. The program starts now.', 'Error: no such table')).toBeNull();
  expect(said('[platinum] The image has files of its own in /app. The volume mounted there hides them.', "node: cannot find module '/app/server.js'")).toBe('The image has files of its own in /app. The volume mounted there hides them.');
  expect(said('[platinum] The program was not started: this VM cannot wait for its volumes, ["/data"].')).toBe('The program was not started: this VM cannot wait for its volumes, ["/data"].');
});
