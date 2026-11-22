// A TEMPLATE THAT LIVES ON ONE HOST IS PLACED ON THAT HOST — OR NOT AT ALL.
//
// #915 made the build-completion route pin a template to its builder when the
// rootfs never reached S3 (host_id set, manifest_s3_key NULL). This is the
// other half of that contract, at the create route against real Postgres: the
// scheduler must honour the pin. Before this file nothing claimed it — the pin
// block in sandboxes.ts (tpl.hostId && !tpl.manifestS3Key → scheduleOnHost)
// was covered by a comment. Two ready hosts with identical room, so the free
// lottery WOULD spread creates across both; a pinned template must never leave
// its host, must still be placed there when that host is above the
// new-placement RAM reserve (scheduleOnHost's raw ceiling, not schedule()'s
// 0.8 line), and must be refused with pinned_host when that host is full even
// though the other host has room. An uploaded template (manifest set, host_id
// cleared at build-complete) is free; one that keeps host_id beside its
// manifest is a deliberate host-local copy and is pinned the same way.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', A = '', B = '', PINNED = '', UPLOADED = '', CHUNKED_PINNED = '';
const RAM_TOTAL = 32768;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_pin', scopes: undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));

const create = (template: string) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template, cpu: 1, ram_mb: 512, disk_gb: 2 }),
});
const hostOf = async (id: string) => (await pg!`SELECT host_id FROM sandboxes WHERE id = ${id}`)[0]?.host_id as string | null;
// Fullness is expressed through ram_total_mb against the LIVE boxes this file
// creates, never by writing the allocation counter: scheduleOnHost now
// recomputes a refused host's counter from its live rows before it gives up
// (sandboxes.pinned-recompute.int.test.ts), so a counter that says "full" with
// no boxes behind it is exactly the leak it repairs — and this test would then
// be asserting the bug it used to simulate.
const setTotal = (host: string, ramMb: number) => pg!`UPDATE hosts SET ram_total_mb = ${ramMb} WHERE id = ${host}`;
const readyHost = async (id: string) => {
  await pg!`UPDATE hosts SET cpu_total = 40, ram_total_mb = ${RAM_TOTAL}, disk_total_gb = 500, ram_allocated_mb = 0, cpu_allocated = 0, disk_allocated_gb = 0,
                             metadata = ${pg!.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
             WHERE id = ${id}`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  A = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  B = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await readyHost(A); await readyHost(B);
  PINNED   = await makeTemplate(pg, { state: 'ready', hostId: A });
  UPLOADED = await makeTemplate(pg, { state: 'ready', hostId: null });
  CHUNKED_PINNED = await makeTemplate(pg, { state: 'ready', hostId: A });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id IN (${PINNED}, ${UPLOADED}, ${CHUNKED_PINNED})`;
  await pg`UPDATE templates SET manifest_s3_key = ${`templates/${UPLOADED}/manifest.json`} WHERE id = ${UPLOADED}`;
  await pg`UPDATE templates SET manifest_s3_key = ${`templates/${CHUNKED_PINNED}/manifest.json`} WHERE id = ${CHUNKED_PINNED}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id IN (${A}, ${B})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id IN (${PINNED}, ${UPLOADED}, ${CHUNKED_PINNED})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id IN (${A}, ${B})`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('six creates from a PINNED template all land on its host while an identical host stands empty beside it', async () => {
  for (let i = 0; i < 6; i++) {
    const res = await create(PINNED);
    expect(res.status, await res.clone().text()).toBe(201);
    const { id } = await res.json() as any;
    expect(await hostOf(id)).toBe(A);
  }
});

dbTest('a PINNED template is still placed on its host above the new-placement RAM reserve — the pin takes the raw ceiling, not the 0.8 line', async () => {
  // Six live 512 MB boxes hold 3072 MB. Shrink A to 3600 MB: 3072 > 0.8 × 3600 = 2880,
  // so schedule() excludes A for NEW placement; 3600 − 3072 = 528 ≥ 512, so the
  // pinned path's raw ceiling still admits one more.
  await setTotal(A, 3600);
  const res = await create(PINNED);
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await hostOf((await res.json() as any).id)).toBe(A);
});

dbTest('an UPLOADED template (manifest set) is free: with A above the reserve (3584 of 3600 MB live) it is placed on the other host', async () => {
  const res = await create(UPLOADED);
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await hostOf((await res.json() as any).id)).toBe(B);
});

dbTest('a PINNED template whose host is FULL is refused with pinned_host, never placed on the host that has room', async () => {
  // Seven live boxes now hold 3584 of A's 3600 MB: 16 MB free, and every one of
  // them is a real row, so the recompute answers 3584 again.
  expect(Number((await pg!`SELECT ram_allocated_mb FROM hosts WHERE id = ${A}`)[0].ram_allocated_mb)).toBe(3584);
  const res = await create(PINNED);
  expect(res.status, await res.clone().text()).toBe(503);
  const body = await res.json() as any;
  expect(body.code).toBe('capacity');
  expect(body.resource).toBe('ram');
  expect(body.error).toBe('no capacity: not enough free memory (RAM) on the host this template is pinned to');
  expect(body.pinned_host).toBe(A);
  const onB = await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG} AND template_id = ${PINNED} AND host_id = ${B}`;
  expect(onB[0].n).toBe(0);
});

dbTest('a CHUNKED template that keeps host_id is pinned too: with its host FULL it is refused with pinned_host, never placed on the host that has room', async () => {
  const res = await create(CHUNKED_PINNED);
  expect(res.status, await res.clone().text()).toBe(503);
  const body = await res.json() as any;
  expect(body.code).toBe('capacity');
  expect(body.pinned_host).toBe(A);
  const onB = await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG} AND template_id = ${CHUNKED_PINNED}`;
  expect(onB[0].n).toBe(0);
});

dbTest('six creates from a CHUNKED template that keeps host_id all land on its host while the other host has room', async () => {
  await setTotal(A, RAM_TOTAL);
  // the boxes above are still 'provisioning' and count against the org's in-flight cap
  await pg!`UPDATE sandboxes SET state = 'running' WHERE org_id = ${ORG}`;
  for (let i = 0; i < 6; i++) {
    const res = await create(CHUNKED_PINNED);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await hostOf((await res.json() as any).id)).toBe(A);
  }
});
