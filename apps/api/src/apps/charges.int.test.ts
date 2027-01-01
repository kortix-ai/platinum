// Which app a charge is for, on the billing feed (include=app) and in the usage per sandbox: over the real
// routes and a real Postgres, for the VMs real deploys make (apps/testRig.ts).
// Run: bun test src/apps/charges.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { Hono } from 'hono';
import { cleanupOrg, makeOrg, makeSandbox } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let billingRoute: typeof import('../api/billing').billingRoute;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 200, healthMaxMs: 1500, leaseMs: 3000 });
  ({ billingRoute } = await import('../api/billing'));
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

async function read(path: string, orgId = rig.org): Promise<{ status: number; body: any }> {
  const api = new Hono<{ Variables: { auth: any } }>();
  api.use('*', async (c, next) => { c.set('auth', { orgId, role: 'org', apiKeyId: null, userId: undefined }); await next(); });
  const r = await api.route('/', billingRoute).request(path);
  return { status: r.status, body: await r.json() };
}
/** One charge of each of these sandboxes, settled long enough ago to be on the feed. */
async function charge(orgId: string, sandboxIds: (string | null)[]): Promise<void> {
  for (const id of sandboxIds) {
    await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
             VALUES (${`bill_charges_${orgId}_${id}`}, ${orgId}, ${id}, ${id ? 'sandbox.uptime' : 'template.build'}, ${id ? 'cpu' : 'build_seconds'}, 60, 14, now() - interval '10 minutes')`;
  }
}
/** The app each of these sandboxes' charges names, on the feed and in the usage per sandbox: the same one. */
async function named(orgId: string, sandboxIds: string[]): Promise<any[]> {
  const feed = (await read('/events?include=app&limit=500', orgId)).body.events as any[];
  const usage = (await read('/usage?group=sandbox&limit=1000', orgId)).body.by_sandbox as any[];
  return sandboxIds.map((id) => {
    const [event, row] = [feed.find((e) => e.sandbox_id === id), usage.find((r) => r.sandbox_id === id)];
    expect(event.app).toEqual(row.app);
    return event.app;
  });
}

dbTest('every VM of an app, its release command\'s too, names it: while it runs, once a deploy replaced it, and after the app is deleted', async () => {
  const a = await rig.create('web:1', 'v1', { replicas: 2, release_cmd: ['npm', 'run', 'migrate'] });
  expect((await rig.ended(a.d)).status).toBe('live');
  const serving = await rig.until('both VMs', async () => { const v = await rig.vms(); return v.length === 2 && v.map((x) => x.id as string); });
  const vms = [...serving, rig.ran[0]!.sandboxId];
  expect(new Set(vms).size).toBe(3);
  await charge(rig.org, vms);
  const app = { id: a.id, slug: a.slug };
  expect(await named(rig.org, vms)).toEqual([app, app, app]);

  // The next release takes over, on VMs of its own; those that served are deleted, and app_vms forgets them.
  expect((await rig.ended(await rig.deploy(a.id, 'web:2'))).status).toBe('live');
  await rig.settled(a.id);
  expect((await pg`SELECT id FROM sandboxes WHERE id IN ${pg(vms)} AND deleted_at IS NULL`).length).toBe(0);
  expect((await pg`SELECT id FROM app_vms WHERE sandbox_id IN ${pg(vms)}`).length).toBe(0);
  expect(await named(rig.org, vms)).toEqual([app, app, app]);

  await rig.call('DELETE', `/${a.id}`);
  await rig.settled(a.id);
  expect(await named(rig.org, vms)).toEqual([app, app, app]);
});

dbTest("a preview's VMs name the app it is of and the pull request, also once nothing is left of the preview", async () => {
  const { act } = await import('./deploys'), { deletePreview } = await import('./previews');
  const web = await rig.create('web:1', 'v1'), id = (await rig.call('POST', '/', { slug: rig.slug(), port: 8080 })).body.id as string;
  await pg`UPDATE apps SET preview_of = ${web.id}, preview_repository = 700, preview_number = 12 WHERE id = ${id}`;
  // With a release command, which has a VM of its own. No preview has one, but whose that VM is does not go by it.
  const d = await act(id, async (x) => { await x.save({ source: { kind: 'image', image: 'web:2' }, releaseCmd: ['npm', 'run', 'migrate'] }); return x.queue({ by: null, trigger: 'push', createdBy: null }); }, { preview: true });
  const live = await rig.ended(d.id), own = (await rig.ended(web.d)).sandbox_id, vms = [live.sandbox_id, rig.ran.at(-1)!.sandboxId];
  expect([live.status, new Set([own, ...vms]).size]).toEqual(['live', 3]);
  await charge(rig.org, [own, ...vms]);
  const app = { id: web.id, slug: web.slug }, preview = { ...app, pull_request: 12 };
  expect(await named(rig.org, [own, ...vms])).toEqual([app, preview, preview]);
  await deletePreview(id);
  await rig.settled(id);
  await pg`DELETE FROM apps WHERE id = ${id}`;
  await rig.call('DELETE', `/${web.id}`);
  await rig.settled(web.id);
  expect(await named(rig.org, [own, ...vms])).toEqual([app, preview, preview]);
});

dbTest('nothing else names an app, whatever its caller says of it: a sandbox made from the app\'s own image with all that an app\'s VM has in its metadata, another organization\'s, a VM from before the mark, a build', async () => {
  const a = await rig.create('web:1', 'v1');
  expect((await rig.ended(a.d)).status).toBe('live');
  const [{ id: vm, template_id: image }] = await rig.vms();
  const metadataOf = async (id: string) => (await pg`SELECT metadata FROM sandboxes WHERE id = ${id}`)[0]!.metadata;
  const forged = await rig.sandbox('POST', '/', { template: image, metadata: { ...await metadataOf(vm), platinum_app_id: a.id, platinum_app_pull_request: 12 } });
  expect([forged.status, await metadataOf(forged.body.id)]).toEqual([201, { persistent: true, app_id: a.id }]);
  const org = await makeOrg(pg);
  try {
    const made = async (orgId: string, metadata: Record<string, unknown>) => {
      const id = await makeSandbox(pg, { orgId, templateId: image });
      await pg`UPDATE sandboxes SET metadata = ${pg.json(metadata as any)} WHERE id = ${id}`;
      return id;
    };
    const before = await made(rig.org, { persistent: true, app_id: a.id }), theirs = await made(org, await metadataOf(vm));
    await charge(rig.org, [vm, forged.body.id, before, null]);
    await charge(org, [theirs]);
    expect(await named(rig.org, [vm, forged.body.id, before])).toEqual([{ id: a.id, slug: a.slug }, null, null]);
    expect(await named(org, [theirs])).toEqual([null]);
    const { events } = (await read('/events?include=app&event_type=template.build')).body;
    expect(events.map((e: any) => e.app)).toEqual([null]);
  } finally {
    await pg`DELETE FROM billing_events WHERE org_id IN (${org}, ${rig.org})`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
});

dbTest('only when asked for; beside another include; an unknown one is refused', async () => {
  await charge(rig.org, [null]);
  const extra = async (query: string) => (await read(`/events?event_type=template.build${query}`)).body.events.map((e: any) => Object.keys(e).filter((k) => k === 'app' || k === 'browser'));
  expect(await extra('')).toEqual([[]]);
  expect(await extra('&include=app')).toEqual([['app']]);
  // Browser profile accounts are a grant of their own, which this organization has not got.
  for (const include of ['browser', 'app,browser']) {
    const r = await read(`/events?include=${include}`);
    expect([r.status, r.body.code]).toEqual([403, 'browser_accounts_not_enabled']);
  }
  for (const include of ['', 'volume', 'app,volume']) {
    const r = await read(`/events?include=${include}`);
    expect([r.status, r.body.error]).toEqual([400, 'include takes app, browser']);
  }
});
