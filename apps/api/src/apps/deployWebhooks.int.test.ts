// app.deploy_succeeded and app.deploy_failed, from a deploy to the call: the real worker and emitter over a real Postgres.
// Run: bun test src/apps/deployWebhooks.int.test.ts
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout } from 'bun:test';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1'; // read as the emitter is loaded: the receiver is on this machine

setDefaultTimeout(120_000);
const pg = intPg(4);
const rig = new Rig(pg);
let calls: any[] = [];
const receiver = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (r) => { calls.push({ to: new URL(r.url).pathname.slice(1), ...await r.json() as any }); return new Response(null, { status: 204 }); } });
const hook = async (name: string, events: string[], hoursAgo = 0) => {
  const id = `wh_${ulid(Date.now() - hoursAgo * 3_600_000)}`;
  await pg`INSERT INTO webhooks (id, org_id, url, secret, events) VALUES (${id}, ${rig.org}, ${`http://127.0.0.1:${receiver.port}/${name}`}, 's', ${pg.json(events)})`;
  (await import('../webhookEmitter')).invalidateWebhookSubs(rig.org);
  return id;
};
const DEPLOYS = ['app.deploy_succeeded', 'app.deploy_failed'];
/** What came of these releases, as `name event release`. */
const heard = () => calls.map((c) => `${c.to} ${c.event.slice('app.deploy_'.length)} ${c.data.deployment_id}`).sort();
/** Let the worker look at the release again, as it does after a crash. */
const again = async (appId: string, d: string) => {
  await pg`UPDATE app_deployments SET run_at = now() WHERE id = ${d}`;
  (await import('./worker')).kickApps();
  await rig.settled(appId);
};
const drop = (id: string) => rig.call('DELETE', `/${id}`);

beforeAll(async () => { if (DB_READY) await rig.up(); Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 200, tellAgainMs: 300, healthMaxMs: 1500, leaseMs: 3000 }); });
beforeEach(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM webhooks WHERE org_id = ${rig.org}`;
  (await import('../webhookEmitter')).invalidateWebhookSubs(rig.org);
  calls = [];
});
afterAll(async () => { await receiver.stop(true); if (DB_READY) { await pg`DELETE FROM webhooks WHERE org_id = ${rig.org}`; await rig.down(); } await pg.end(); });

dbTest('a deploy that went live and one that failed are each told once, to who asked for it', async () => {
  await hook('deploys', DEPLOYS); await hook('all', ['*']); await hook('failed', ['app.deploy_failed']); await hook('other', ['template.state_updated']);
  const a = await rig.create('web:1', 'one');
  await rig.ended(a.d); await rig.settled(a.id);
  rig.builds.set('docker.io/library/web:broken', { fail: 'the image has no such tag' });
  const bad = await rig.deploy(a.id, 'web:broken');
  expect((await rig.ended(bad)).status).toBe('failed'); await rig.settled(a.id);
  await again(a.id, a.d); await again(a.id, bad);

  const app = () => calls.filter((c) => c.event.startsWith('app.'));
  await rig.until('the calls', async () => app().length >= 5);
  await Bun.sleep(300);
  calls = app();
  expect(heard()).toEqual([`all failed ${bad}`, `all succeeded ${a.d}`, `deploys failed ${bad}`, `deploys succeeded ${a.d}`, `failed failed ${bad}`]);

  const of = (d: string) => calls.find((c) => c.to === 'deploys' && c.data.deployment_id === d);
  const shown = (await rig.call('GET', `/${a.id}`)).body;
  expect(of(a.d)).toMatchObject({ org_id: rig.org, data: {
    app_id: a.id, app_name: a.slug, preview_of: null, url: shown.url, seq: 1, trigger: 'create', commit: null,
    finished_at: (await rig.release(a.d)).finished_at.toISOString(), error: null } });
  expect(shown.url).toContain(a.slug);
  const { error } = (await rig.call('GET', `/${a.id}/deployments/${bad}`)).body;
  expect(of(bad).data).toMatchObject({ seq: 2, trigger: 'manual', error });
  expect(error).toMatchObject({ code: 'build_failed', step: 'build' });
  await drop(a.id);
});

dbTest('a rollback is a deploy; a cancel, a recovery and a deploy that waited in vain are none', async () => {
  const a = await rig.create('web:1', 'one');
  await rig.ended(a.d);
  const two = await rig.deploy(a.id, 'web:2');
  await rig.ended(two); await rig.settled(a.id);
  await hook('deploys', DEPLOYS);

  const back = (await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id;
  expect((await rig.ended(back)).status).toBe('live'); await rig.settled(a.id);
  // The live release once more, as when its VM was lost.
  const { rebuild } = await import('./deploys'), { db } = await import('../db/client'), { appDeployments } = await import('./schema');
  const [live] = await db.select().from(appDeployments).where(eq(appDeployments.id, back));
  const started = (await rebuild(a.id, live!, null))!.id;
  expect((await rig.ended(started)).status).toBe('live'); await rig.settled(a.id);

  rig.builds.set('docker.io/library/web:slow', { ms: 3_600_000 });
  const slow = await rig.deploy(a.id, 'web:slow'), waits = await rig.deploy(a.id, 'web:3'), newer = await rig.deploy(a.id, 'web:4');
  expect((await rig.ended(waits)).status).toBe('superseded');
  await rig.call('POST', `/${a.id}/deployments/${slow}/cancel`);
  expect((await rig.ended(slow)).status).toBe('cancelled');
  expect((await rig.ended(newer)).status).toBe('live'); await rig.settled(a.id);
  await rig.until('the calls', async () => calls.length >= 2);
  await Bun.sleep(300);
  expect(heard()).toEqual([`deploys succeeded ${back}`, `deploys succeeded ${newer}`].sort());
  expect(calls.find((c) => c.data.deployment_id === back).data.trigger).toBe('rollback');
  await drop(a.id);
});

dbTest('an app without an address has none in the call either, and a deploy that its deploy hook started says so', async () => {
  await hook('deploys', DEPLOYS);
  const a = await rig.create('web:1', 'one', { access_mode: 'none' });
  await rig.ended(a.d); await rig.settled(a.id);
  const { runHook } = await import('../api/appDeployHook');
  const { path } = (await rig.call('POST', `/${a.id}/deploy-hook`)).body;
  const ran = await new Hono().post('/v1/apps/:id/deploy-hook/run', runHook).request(path, { method: 'POST' });
  expect(ran.status).toBe(202);
  const second = (await ran.json() as any).deployment.id;
  expect((await rig.ended(second)).status).toBe('live'); await rig.settled(a.id);
  await rig.until('the calls', async () => calls.length >= 2);
  expect(calls.map((c) => [c.data.deployment_id, c.data.trigger, c.data.url]).sort()).toEqual([[a.d, 'create', null], [second, 'hook', null]].sort());
  await drop(a.id);
});

dbTest('one that could not be written down is told later, and holds nobody up; a webhook made since hears nothing', async () => {
  // It is old enough to hear of the apps of the tests before, too.
  const mine = () => calls.filter((c) => c.data.app_id === a.id);
  const w = await hook('early', DEPLOYS, 2);
  await pg`ALTER TABLE webhook_deliveries ADD CONSTRAINT dw_refuses CHECK (webhook_id <> ${pg.unsafe(`'${w}'`)}) NOT VALID`;
  let a!: Awaited<ReturnType<typeof rig.create>>;
  try {
    a = await rig.create('web:1', 'one');
    expect((await rig.ended(a.d)).status).toBe('live');
    // The release asks again by itself, as often as it takes.
    const due = new Set<number>();
    await rig.until('it to be due again, three times', async () => { const { run_at } = await rig.release(a.d); return run_at && due.add(run_at.getTime()).size >= 3; });
    expect((await rig.visit(a.slug)).status).toBe(200);
    expect(mine()).toEqual([]);
  } finally { await pg`ALTER TABLE webhook_deliveries DROP CONSTRAINT dw_refuses`; }
  await hook('late', DEPLOYS);
  await rig.until('the call', async () => mine().length > 0);
  await rig.settled(a.id);
  expect(mine().map((c) => `${c.to} ${c.event}`)).toEqual(['early app.deploy_succeeded']);

  // Long after, and with its delivery deleted as old ones are.
  await pg`DELETE FROM webhook_deliveries WHERE webhook_id = ${w}`;
  await pg`UPDATE app_deployments SET finished_at = now() - interval '61 minutes' WHERE id = ${a.d}`;
  await again(a.id, a.d);
  await Bun.sleep(300);
  expect(mine().length).toBe(1);
  await drop(a.id);
});
