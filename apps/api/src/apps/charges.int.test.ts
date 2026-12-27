// Which app a charge is for, on the billing feed (include=app) and in the usage per sandbox: over the real
// routes and a real Postgres, for the VMs real deploys make (apps/testRig.ts).
// Run: bun test src/apps/charges.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { Hono } from 'hono';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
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

dbTest('nothing else names an app: another sandbox, one made from an app\'s image, one that only says so, a copy of a VM, another organization\'s, a build', async () => {
  const a = await rig.create('web:1', 'v1');
  expect((await rig.ended(a.d)).status).toBe('live');
  const [{ id: vm, template_id: image }] = await rig.vms();
  const other = await makeTemplate(pg);
  await pg`UPDATE templates SET org_id = ${rig.org} WHERE id = ${other}`;
  const org = await makeOrg(pg);
  try {
    const made = async (orgId: string, templateId: string, metadata: Record<string, string>) => {
      const id = await makeSandbox(pg, { orgId, templateId });
      await pg`UPDATE sandboxes SET metadata = ${pg.json(metadata)} WHERE id = ${id}`;
      return id;
    };
    const mine = [await made(rig.org, other, {}), await made(rig.org, image, {}), await made(rig.org, other, { app_id: a.id }),
      await made(rig.org, image, { app_id: a.id, clonedFrom: vm }), await made(rig.org, image, { app_id: a.id, forkedFrom: vm })];
    const theirs = await made(org, image, { app_id: a.id });
    await charge(rig.org, [vm, ...mine, null]);
    await charge(org, [theirs]);
    expect(await named(rig.org, [vm, ...mine])).toEqual([{ id: a.id, slug: a.slug }, null, null, null, null, null]);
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
