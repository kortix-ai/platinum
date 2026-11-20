// SHARED VOLUMES ARE METERED, BILLED AND SIZE-LIMITED AS BLOCK VOLUMES ARE.
//
// vol/sharedfsMeter.ts writes the metadata service's counters into the block
// columns: logical_bytes/file_count (GET /v1/volumes/:v usage), unique_bytes
// (volume_billing_record opens a billing interval at the volume price;
// volume_org_usage counts it against the org's stored-bytes budget). It sets
// each volume's quota from its size and its org's budget room. The block
// sweep never records a shared volume (recordSweep skips them).
//
// Run:
//   DATABASE_URL=... bun test src/vol/sharedfsMeter.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { K, cfgJson, loadConfig, setConfig, __resetPolicyForTest } from '../config';
import { meterSharedfs } from './sharedfsMeter';
import { recordSweep } from './service';

const ACTOR = 'sharedfsMeter.int';
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const RUN = `${process.pid}_${Date.now().toString(36)}`;
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
let saved: Array<{ key: string; value: unknown }> = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  saved = await pg`SELECT key, value FROM app_config WHERE key IN (${K.ORG_OVERRIDES}, ${K.BILL_VOLUMES})` as any;
  __resetPolicyForTest();
  ORG = await makeOrg(pg);
  await loadConfig();
  const overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  // a 1 GiB org stored-bytes budget, and volume billing on
  await setConfig(K.ORG_OVERRIDES, { ...overrides, [ORG]: { volMaxStoredGiB: 1 } }, ACTOR);
  await setConfig(K.BILL_VOLUMES, true, ACTOR);
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN (${K.ORG_OVERRIDES}, ${K.BILL_VOLUMES})`;
  for (const r of saved) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, ${ACTOR})`;
  __resetPolicyForTest();
  await loadConfig();
  await pg.end();
}, 60_000);

async function volume(name: string, fsType: 'sharedfs' | 'block', sizeGb: number): Promise<string> {
  const id = `vol_sm_${RUN}_${name}`.slice(0, 40);
  await pg!`INSERT INTO volumes (id, org_id, name, size_gb, max_bytes, state, type, driver, fs_type)
            VALUES (${id}, ${ORG}, ${'sm-' + name + '-' + RUN}, ${sizeGb}, ${sizeGb * GIB}, 'available', 'vol', 'vold', ${fsType})`;
  return id;
}

dbTest('a shared volume gets its counters, its bill and its quota; the block sweep leaves it alone', async () => {
  const a = await volume('a', 'sharedfs', 100);
  const b = await volume('b', 'sharedfs', 1);
  let asked: Array<{ id: string; max_bytes?: number }> = [];
  const counters: Record<string, { files: number; bytes: number; stored: number; stored_exact: boolean }> = {
    [a]: { files: 12, bytes: 300 * MIB, stored: 120 * MIB, stored_exact: true },
    [b]: { files: 3, bytes: 5 * MIB, stored: 5 * MIB, stored_exact: false },
  };
  const batch = async (items: Array<{ id: string; max_bytes?: number }>) => {
    asked = items.filter((i) => i.id === a || i.id === b);
    const volumes: Record<string, any> = {};
    for (const i of items) if (counters[i.id]) volumes[i.id] = { ...counters[i.id], exists: true };
    return { volumes, errors: {} };
  };
  const r = await meterSharedfs({ batch });
  expect(r.errors).toBe(0);
  const rows = await pg!`SELECT id, logical_bytes, file_count, unique_bytes FROM volumes WHERE id IN (${a}, ${b}) ORDER BY id` as any[];
  const by = Object.fromEntries(rows.map((x) => [x.id, x]));
  expect(Number(by[a].logical_bytes)).toBe(300 * MIB);
  expect(Number(by[a].file_count)).toBe(12);
  expect(Number(by[a].unique_bytes)).toBe(120 * MIB); // stored, deduplicated
  expect(Number(by[b].unique_bytes)).toBe(5 * MIB); // not scanned yet: logical
  // billed at the volume price, as a block volume is
  const iv = await pg!`SELECT resource_id, billable_bytes, resource_kind FROM volume_billing_intervals
                        WHERE org_id = ${ORG} AND ended_at IS NULL ORDER BY resource_id` as any[];
  expect(iv.map((x) => [x.resource_id, Number(x.billable_bytes), x.resource_kind])).toEqual([[a, 120 * MIB, 'volume'], [b, 5 * MIB, 'volume']]);
  // held against the org's budget
  const [u] = await pg!`SELECT unique_bytes FROM volume_org_usage WHERE org_id = ${ORG}` as any[];
  expect(Number(u.unique_bytes)).toBe(125 * MIB);
  // quotas: b's own 1 GiB; a's 100 GiB lowered to the org's 1 GiB room (logical + room)
  const qa = asked.find((x) => x.id === a)!.max_bytes!;
  const qb = asked.find((x) => x.id === b)!.max_bytes!;
  expect(qb).toBe(1 * GIB);
  expect(qa).toBe(0 * MIB + 1 * GIB); // first pass: logical_bytes was 0 and nothing was stored yet
  const r2Asked: number[] = [];
  await meterSharedfs({ batch: async (items) => { for (const i of items) if (i.id === a) r2Asked.push(i.max_bytes!); return batch(items); } });
  expect(r2Asked[0]).toBe(300 * MIB + (1 * GIB - 125 * MIB));
  // the block sweep's bill never moves a shared volume
  await recordSweep([{ id: a, bytes: 0 }], new Date());
  const [after] = await pg!`SELECT unique_bytes FROM volumes WHERE id = ${a}` as any[];
  expect(Number(after.unique_bytes)).toBe(120 * MIB);
});
