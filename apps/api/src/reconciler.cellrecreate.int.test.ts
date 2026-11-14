// A CELL RECREATED AFTER HOST LOSS COMES BACK INTO ITS OWN FLEET.
//
// recreateHostManagedReaped re-boots a reaped cell from its template on another
// host. It sent the host the cell's runtime and org but not its WORKER, and
// placed it anywhere:
//
//   - without the worker the host scoped the cell's storage to the org ROOT —
//     outside its fleet, serving no deployment and writing state where no node
//     of its Worker looks. Since the fleet fence (cell_s3_gateway.go
//     cellS3Prefix = orgs/<org>/workers/<worker>/) the host refuses such a cell
//     outright, so the recreate would simply fail;
//   - placed freely, a recreated cell could land on a host where none of its
//     Worker's live cells run — a partition (workerFleetHost.ts): every call to
//     an object owned on the other host fails "owner unreachable".
//
// The fleet host here is pushed above the new-placement RAM reserve, so a free
// placement would pick the other host: only the pin keeps the cell with its
// fleet. A second, lone Worker has no live sibling and is placed freely.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', DEAD = '', FLEET = '', OTHER = '', SIBLING = '', REAPED = '', LONE = '';

const readyHost = (id: string, ramTotal: number, ramAllocated: number) => pg!`
  UPDATE hosts SET cpu_total = 40, ram_total_mb = ${ramTotal}, disk_total_gb = 500,
         ram_allocated_mb = ${ramAllocated}, cpu_allocated = 0, disk_allocated_gb = 0,
         metadata = ${pg!.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true', runnerKinds: ['microvm', 'isolate'] })}
   WHERE id = ${id}`;

const reap = (id: string, worker: string) => pg!`
  UPDATE sandboxes SET runtime = 'cell', worker = ${worker}, state = 'failed-start', host_id = ${DEAD},
         error_message = 'host hardware unreachable (cellrecreate int test)', stopped_at = now()
   WHERE id = ${id}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  DEAD = await makeHost(pg, { state: 'dead', region: 'fr-par' });
  FLEET = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  OTHER = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  // 2 of FLEET's 3 GB allocated: 0.8 × 3072 − 2048 < 512, so schedule() offers
  // only OTHER for new work, while scheduleOnHost's raw ceiling still fits one.
  await readyHost(FLEET, 3072, 2048);
  await readyHost(OTHER, 32768, 0);
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });

  SIBLING = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: FLEET }, { state: 'running', runtime: 'cell' });
  await pg`UPDATE sandboxes SET worker = 'shop', ram_mb = 2048 WHERE id = ${SIBLING}`;
  REAPED = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: DEAD }, { runtime: 'cell' });
  await reap(REAPED, 'shop');
  LONE = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: DEAD }, { runtime: 'cell' });
  await reap(LONE, 'solo');
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (${SIBLING}, ${REAPED}, ${LONE})`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${SIBLING}, ${REAPED}, ${LONE})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id IN (${DEAD}, ${FLEET}, ${OTHER})`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

const createCommand = async (id: string) =>
  (await pg!`SELECT host_id, payload FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.create'
              ORDER BY created_at DESC LIMIT 1`)[0] as { host_id: string; payload: any } | undefined;

dbTest('a recreated cell is sent its Worker and placed where its Worker\'s live cells run', async () => {
  const { recreateHostManagedReaped } = await import('./reconciler');
  await recreateHostManagedReaped();

  const [row] = await pg!`SELECT state, host_id FROM sandboxes WHERE id = ${REAPED}`;
  expect(row.state).toBe('provisioning');
  expect(row.host_id, 'pinned to the fleet host, not the roomier free placement').toBe(FLEET);
  const cmd = await createCommand(REAPED);
  expect(cmd?.host_id).toBe(FLEET);
  // The host scopes storage from these two, and refuses a cell without a worker.
  expect(cmd?.payload?.worker).toBe('shop');
  expect(cmd?.payload?.orgId).toBe(ORG);
  expect(cmd?.payload?.runtime).toBe('cell');
});

dbTest('a recreated cell with no live sibling is placed freely, and still carries its Worker', async () => {
  const [row] = await pg!`SELECT state, host_id FROM sandboxes WHERE id = ${LONE}`;
  expect(row.state).toBe('provisioning');
  expect(row.host_id).toBe(OTHER);
  const cmd = await createCommand(LONE);
  expect(cmd?.payload?.worker).toBe('solo');
  expect(cmd?.payload?.orgId).toBe(ORG);
});
