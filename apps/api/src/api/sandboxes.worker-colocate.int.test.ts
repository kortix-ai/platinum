// A WORKER'S LIVE CELLS SHARE A HOST — OR THE NEXT ONE IS NOT PLACED.
//
// celld sends every Durable Object, KV, D1, queue and workflow call to the node
// that owns it, at its guest address, and peering only opens guest-to-guest
// paths on one host's bridge. A cell placed on a second host is a partition:
// on dev (2026-10-20, verify/workers-parity/fleet.sh) the third cell of a
// Worker landed on another host and failed every KV, D1 and DO check with
// "owner unreachable". Two ready hosts with identical room, so nothing but the
// pin keeps a Worker together; the first cell's host is then pushed above the
// new-placement RAM reserve, so a free placement would go to the other one.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeHostCommand, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { K, setConfig, loadConfig } from '../config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', A = '', B = '', C = '', D = '', TPL = '', FIRST = '', FLEET = '';
let wasEnabled: unknown = false;
const RAM_TOTAL = 32768;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_colocate' }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));

const create = (worker: string) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: 'pt-celld', runtime: 'cell', worker, cpu: 1, ram_mb: 512, disk_gb: 2 }),
});
const hostOf = async (id: string) => (await pg!`SELECT host_id FROM sandboxes WHERE id = ${id}`)[0]?.host_id as string | null;
const readyHost = (id: string) => pg!`UPDATE hosts SET cpu_total = 40, ram_total_mb = ${RAM_TOTAL}, disk_total_gb = 500,
    ram_allocated_mb = 0, cpu_allocated = 0, disk_allocated_gb = 0,
    metadata = ${pg!.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true', runnerKinds: ['microvm', 'isolate'] })}
  WHERE id = ${id}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  A = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  B = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await readyHost(A); await readyHost(B);
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET name = 'pt-celld', org_id = ${ORG}, manifest_s3_key = ${`templates/${TPL}/manifest.json`},
                              rootfs_path = ${'/var/platinum/data/templates/pt-celld-colocate/rootfs.ext4'} WHERE id = ${TPL}`;
  await loadConfig();
  const [row] = await pg`SELECT value FROM app_config WHERE key = ${K.CELL_RUNTIME}`;
  wasEnabled = row?.value ?? false;
  await setConfig(K.CELL_RUNTIME, true, 'sandboxes.worker-colocate.int.test');
});
afterAll(async () => {
  if (!pg) return;
  await setConfig(K.CELL_RUNTIME, wasEnabled, 'sandboxes.worker-colocate.int.test');
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id IN (${A}, ${B}, ${C}, ${D})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id IN (${A}, ${B}, ${C}, ${D})`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('the next cell of a Worker goes to the host its live cells run on, even when a free placement would pick the other', async () => {
  const res = await create('shop');
  expect(res.status, await res.clone().text()).toBe(201);
  FIRST = (await res.json() as any).id;
  FLEET = (await hostOf(FIRST))!;
  // 2 of the fleet host's 3 GB allocated: 0.8 × 3072 − 2048 < 512, so
  // schedule() offers only the other host for new work; the raw ceiling still
  // has room for two more.
  await pg!`UPDATE sandboxes SET ram_mb = 2048 WHERE id = ${FIRST}`;
  await pg!`UPDATE hosts SET ram_total_mb = 3072, ram_allocated_mb = 2048 WHERE id = ${FLEET}`;
  for (let i = 0; i < 2; i++) {
    const next = await create('shop');
    expect(next.status, await next.clone().text()).toBe(201);
    expect(await hostOf((await next.json() as any).id)).toBe(FLEET);
  }
});

dbTest('another Worker is placed freely: it is not pinned to the host of a Worker it never talks to', async () => {
  const res = await create('blog');
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await hostOf((await res.json() as any).id)).not.toBe(FLEET);
});

dbTest('a Worker whose host is full is refused, naming that host — never split onto the host that has room', async () => {
  // 2048 + 2 × 512 of 3072 MB: full, and every MB of it is a live row.
  const res = await create('shop');
  expect(res.status, await res.clone().text()).toBe(503);
  const body = await res.json() as any;
  expect(body.pinned_host).toBe(FLEET);
  expect(body.error).toMatch(/Worker/);
  const elsewhere = await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG} AND worker = 'shop' AND host_id <> ${FLEET}`;
  expect(elsewhere[0].n).toBe(0);
});

dbTest('a Worker with no live cell is placed freely again', async () => {
  // Its cells stopped and their host drained: a pin left on a stopped cell
  // would aim the create at a host that takes nothing.
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE org_id = ${ORG} AND worker = 'shop'`;
  await pg!`UPDATE hosts SET state = 'draining' WHERE id = ${FLEET}`;
  const res = await create('shop');
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await hostOf((await res.json() as any).id)).not.toBe(FLEET);
});

// Every later cell of a Worker joins its first one, so the first one's host is
// the Worker's ceiling. Template locality used to outrank headroom: on dev a
// Worker's first cell landed on a host with 93% of its RAM allocated (the
// pt-celld rootfs was there) while a 250 GB host stood empty, and its second
// cell was refused. A first cell is placed by room, not by template.
dbTest("a Worker's FIRST cell goes where its fleet has room, not to the nearly full host that holds the template", async () => {
  await pg!`UPDATE hosts SET state = 'draining' WHERE id IN (${A}, ${B})`;
  C = await makeHost(pg!, { state: 'ready', region: 'fr-par' });
  D = await makeHost(pg!, { state: 'ready', region: 'fr-par' });
  await readyHost(C); await readyHost(D);
  // Like dev's: nearly full but still eligible — 25.6 of its 26.2 GB
  // allocatable RAM promised, CPU at 80% (under the 85% refuse). The lottery
  // weighs free RAM as a PERCENTAGE, squared, so an idle small host ties an idle
  // big one; this one loses ~10,000:1 once locality no longer outranks it.
  await pg!`UPDATE hosts SET ram_allocated_mb = 25600,
              metadata = metadata || ${pg!.json({ cpu_used_pct: 80, templatePresence: { templates: [{ name: 'pt-celld-colocate', hasRootfs: true }] } })}::jsonb
            WHERE id = ${C}`;
  const res = await create('roomy');
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await hostOf((await res.json() as any).id)).toBe(D);
});

// The scheduler's queue-depth key outranks the RAM lottery: on dev the roomy
// host had the previous run's deletes queued, and a Worker's first cell went to
// the nearly full one with an empty queue — twice. Room for the fleet comes first.
dbTest("a Worker's FIRST cell goes to the roomiest host even while that host has commands queued", async () => {
  for (let i = 0; i < 3; i++) await makeHostCommand(pg!, { hostId: D }, { op: 'sandbox.delete', status: 'pending' });
  const res = await create('roomy-busy');
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await hostOf((await res.json() as any).id)).toBe(D);
});
