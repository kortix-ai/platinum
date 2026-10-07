// Volumes in the bill, against real rows: a root volume's disk is billed once
// (by the volume meter), volume spend counts wherever spend is read, and the
// reconciler accounts for volume debits on their own.
//
// Run:
//   DATABASE_URL=... bun test src/volumeBilling.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';

const ACTOR = 'volumeBilling.int';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const SBX: string[] = [];
const VOLS: string[] = [];
const RUN = `${process.pid}_${Date.now().toString(36)}`;
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM, K.STORAGE_PRICE,
                  K.BILL_STORAGE, K.BILLING_ENFORCED, 'billing.max_arrears_secs'] as const;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  __resetPolicyForTest();
  await setConfig(K.BILLING_WRITE_MODE, 'events', ACTOR);
  await setConfig(K.BILLING_ENFORCED, false, ACTOR);
  await setConfig(K.BILL_STORAGE, true, ACTOR);
  __setPolicyForTest(K.STORAGE_PRICE, 72);
  __setPolicyForTest(K.MAX_ARREARS_SECS, 86_400);
  await loadConfig();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_mounts WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_billing_usage WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  for (const id of SBX) {
    await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  __resetPolicyForTest();
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

/** A stopped sandbox with a 10 GiB disk whose storage watermark is `behindSecs` old. */
async function stoppedSandbox(behindSecs: number): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { state: 'stopped', diskGb: 10 });
  SBX.push(id);
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${behindSecs} || ' seconds')::interval,
                   storage_billed_through = now() - (${behindSecs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  return id;
}

/** A v1 volume mounted at / by `sandboxId`: the sandbox boots from it. */
async function rootMount(sandboxId: string, opts: { ended?: boolean } = {}): Promise<string> {
  const vol = `vol_vb_${RUN}_${VOLS.length}`;
  VOLS.push(vol);
  await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, mount_path, attached_to)
            VALUES (${vol}, ${ORG}, ${'root-' + vol.slice(-12)}, 10, 'available', 'vol', 'vold', '/', ${sandboxId})`;
  await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, state, unmounted_at)
            VALUES (${'vm_' + vol}, ${vol}, ${ORG}, ${sandboxId}, '/', ${opts.ended ? 'unmounted' : 'parked'},
                    ${opts.ended ? new Date().toISOString() : null}::timestamptz)`;
  return vol;
}

const storageRows = async (id: string) => Number((await pg!`
  SELECT count(*)::int AS n FROM billing_events
   WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime' AND size_class = 'storage'` as any[])[0].n);

dbTest('a root-volume sandbox is not billed for disk_gb: the volume meter owns its bytes', async () => {
  const { sampleUptime } = await import('./billing');
  const { finalizeInterval } = await import('./billingFinalize');
  const plain = await stoppedSandbox(600);
  const root = await stoppedSandbox(600);
  await rootMount(root);
  await sampleUptime(undefined, { orgId: ORG });
  expect(await storageRows(plain)).toBeGreaterThan(0);
  expect(await storageRows(root)).toBe(0);

  // The delete flush, after the delete already ended the mount: still the
  // volume's disk, so still not billed here.
  const gone = await stoppedSandbox(600);
  await rootMount(gone, { ended: true });
  const res = await finalizeInterval({
    spec: { sandboxId: gone, orgId: ORG, userId: null, cpu: 1, ramMb: 512, diskGb: 10 },
    endAt: new Date(), computeUntil: false, terminal: true,
  });
  expect(res.storageSecs).toBeGreaterThan(0);
  expect(await storageRows(gone)).toBe(0);
}, 60_000);
