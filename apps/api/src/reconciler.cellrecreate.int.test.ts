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
//
// And only an org with the cell runtime gets its cells back (2026-11-18 review):
// every other path that boots a cell asks cellRuntimeEnabled, this one did not,
// so a host loss booted the cells of an org whose Workers had been turned off.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { patchOrgOverride } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', DEAD = '', FLEET = '', OTHER = '', SIBLING = '', REAPED = '', LONE = '';
let RETIRED_TPL = '', RUNNER = '', ON_RETIRED = '';
let OFF_ORG = '', OFF_CELL = '';
const REAPED_ENV = { SHOP_API_URL: 'https://shop.example/api', SHOP_MODE: 'live' };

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
  OFF_ORG = await makeOrg(pg);
  await patchOrgOverride(ORG, { set: { cell: true } }, 'reconciler.cellrecreate.int');
  await patchOrgOverride(OFF_ORG, { set: { cell: false } }, 'reconciler.cellrecreate.int');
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
  await pg`UPDATE sandboxes SET env_vars = ${pg.json(REAPED_ENV)} WHERE id = ${REAPED}`;
  LONE = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: DEAD }, { runtime: 'cell' });
  await reap(LONE, 'solo');

  // A cell whose runner was retired (DELETE ignores cells): its rootfs is gone
  // from the hosts, so it must boot the runner a new cell would get.
  RETIRED_TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET state = 'deprecated', name = ${`pt-celld__deleted_${RETIRED_TPL.slice(4, 12)}`},
           rootfs_path = '/var/platinum/data/templates/pt-celld-old/rootfs.ext4' WHERE id = ${RETIRED_TPL}`;
  RUNNER = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET name = 'pt-celld', org_id = NULL,
           rootfs_path = '/var/platinum/data/templates/pt-celld/rootfs.ext4',
           manifest_s3_key = 'templates/pt-celld/manifest.json', manifest_s3_bucket = 'pt-int-templates',
           total_size_bytes = 2147483648 WHERE id = ${RUNNER}`;
  ON_RETIRED = await makeSandbox(pg, { orgId: ORG, templateId: RETIRED_TPL, hostId: DEAD }, { runtime: 'cell' });
  await reap(ON_RETIRED, 'retired');

  // A reaped cell of an org whose Workers are off: it must stay down.
  OFF_CELL = await makeSandbox(pg, { orgId: OFF_ORG, templateId: TPL, hostId: DEAD }, { runtime: 'cell' });
  await reap(OFF_CELL, 'revoked');
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (${SIBLING}, ${REAPED}, ${LONE}, ${ON_RETIRED}, ${OFF_CELL})`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${SIBLING}, ${REAPED}, ${LONE}, ${ON_RETIRED}, ${OFF_CELL})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id IN (${ORG}, ${OFF_ORG})`.catch(() => {});
  await patchOrgOverride(ORG, { unset: ['cell'] }, 'reconciler.cellrecreate.int').catch(() => {});
  await patchOrgOverride(OFF_ORG, { unset: ['cell'] }, 'reconciler.cellrecreate.int').catch(() => {});
  await pg`DELETE FROM templates WHERE id IN (${TPL}, ${RETIRED_TPL}, ${RUNNER})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id IN (${DEAD}, ${FLEET}, ${OTHER})`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await cleanupOrg(pg, OFF_ORG).catch(() => {});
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

dbTest('a cell on a retired runner is recreated from the current one, and its row says so', async () => {
  const [row] = await pg!`SELECT state, template_id FROM sandboxes WHERE id = ${ON_RETIRED}`;
  expect(row.state).toBe('provisioning');
  expect(row.template_id, 'moved onto the runner a new cell would get').toBe(RUNNER);
  const cmd = await createCommand(ON_RETIRED);
  expect(cmd?.payload?.templateId).toBe(RUNNER);
  expect(cmd?.payload?.rootfsPath).toBe('/var/platinum/data/templates/pt-celld/rootfs.ext4');
  // The new host rarely has the runner (the one that did just died): it fetches
  // it from these, or fails "template rootfs ... missing on this host".
  expect(cmd?.payload?.manifestS3Key).toBe('templates/pt-celld/manifest.json');
  expect(cmd?.payload?.manifestS3Bucket).toBe('pt-int-templates');
  expect(cmd?.payload?.totalSizeBytes).toBe(2147483648);
  expect(cmd?.payload?.worker).toBe('retired');
});

// The recreate used to send `envVars: {}`: the cell came back after host loss
// with none of the env its owner set. It now sends a reference, and the poll
// fills it from the row at delivery — checked here the way the host receives it.
dbTest('a recreated cell boots with its own env, delivered from its row', async () => {
  const cmd = await createCommand(REAPED);
  const { ENV_BY_REF_KEY, attachEnvByRef } = await import('./hostCommandEnv');
  expect(cmd?.payload?.[ENV_BY_REF_KEY], 'the env travels by reference').toBe(1);
  const [delivered] = await attachEnvByRef([{ sandbox_id: REAPED, payload: cmd!.payload }]);
  expect(delivered.payload.envVars).toEqual(REAPED_ENV);
  expect(delivered.payload[ENV_BY_REF_KEY]).toBeUndefined();
});

dbTest('a reaped cell of an org without the cell runtime stays down: no boot, no host command', async () => {
  // The first test ran the pass. Run it again: a second pass must not change that either.
  const { recreateHostManagedReaped } = await import('./reconciler');
  await recreateHostManagedReaped();
  const [row] = await pg!`SELECT state, host_id, metadata->>'autoRestoredAt' AS restored FROM sandboxes WHERE id = ${OFF_CELL}`;
  expect(row.state).toBe('failed-start');
  expect(row.host_id).toBe(DEAD);
  expect(row.restored, 'not fenced as restored: turned back on, the next pass recreates it').toBeNull();
  expect(await createCommand(OFF_CELL)).toBeUndefined();
});

dbTest('turned back on within the reap window, the next pass recreates it', async () => {
  await patchOrgOverride(OFF_ORG, { set: { cell: true } }, 'reconciler.cellrecreate.int');
  const { recreateHostManagedReaped } = await import('./reconciler');
  await recreateHostManagedReaped();
  const [row] = await pg!`SELECT state FROM sandboxes WHERE id = ${OFF_CELL}`;
  expect(row.state).toBe('provisioning');
  expect((await createCommand(OFF_CELL))?.payload?.orgId).toBe(OFF_ORG);
});
