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
import { meterSharedfs, resetMeterRoomsForTests, ROOM_REUSE_MS } from './sharedfsMeter';
import { orgStoredBytes, orgStoredExactMarked, orgStoredFromMark, recordSweep, resetOrgGrowthForTests, settleOrgGrowthForTests } from './service';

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

// Prod 2026-12-10: the room's exact read took 14-26 s for an org of ~31k volumes, every pass, with no
// snapshot to stand in (its read timed out, and these bills retire one anyway). An org far from its budget
// keeps the room an earlier pass read; what this meter bills comes off it, so the room it keeps is what is left.
dbTest('without a bound, the room is read exactly once per ROOM_REUSE_MS, and the meter\'s own bills count against it', async () => {
  resetMeterRoomsForTests();
  await pg!`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  await pg!`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg!`DELETE FROM volume_org_usage WHERE org_id = ${ORG}`;
  const c = await volume('c', 'sharedfs', 100);
  let exact = 0;
  const reads = { bound: async () => null, exact: async (orgId: string) => { exact++; return orgStoredExactMarked(orgId); }, fromMark: orgStoredFromMark };
  let stored = 100 * MIB;
  const asked: number[] = [];
  const batch = async (items: Array<{ id: string; max_bytes?: number }>) => {
    for (const i of items) if (i.id === c) asked.push(i.max_bytes!);
    return { volumes: { [c]: { files: 1, bytes: stored, stored, stored_exact: true, exists: true } }, errors: {} } as any;
  };
  const t0 = Date.now();
  await meterSharedfs({ batch, reads, now: t0 });
  expect(exact).toBe(1);
  expect(asked.at(-1)).toBe(1 * GIB); // nothing stored yet: logical 0 + the whole 1 GiB
  // the pass billed c's 100 MiB: the kept room is 1 GiB less that, read exactly or not
  stored = 300 * MIB;
  await meterSharedfs({ batch, reads, now: t0 + 60_000 });
  expect(exact).toBe(1);
  expect(asked.at(-1)).toBe(100 * MIB + (1 * GIB - 100 * MIB));
  expect(await orgStoredBytes(ORG)).toBe(300 * MIB); // and that pass billed 200 MiB more
  await meterSharedfs({ batch, reads, now: t0 + 120_000 });
  expect(exact).toBe(1);
  expect(asked.at(-1)).toBe(300 * MIB + (1 * GIB - 300 * MIB));
  // ROOM_REUSE_MS after the exact read: read exactly again, and it agrees
  await meterSharedfs({ batch, reads, now: t0 + ROOM_REUSE_MS });
  expect(exact).toBe(2);
  expect(asked.at(-1)).toBe(300 * MIB + (1 * GIB - 300 * MIB));
});

dbTest('an org under a tenth of its budget left is read exactly on every pass', async () => {
  resetMeterRoomsForTests();
  await pg!`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  await pg!`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg!`DELETE FROM volume_org_usage WHERE org_id = ${ORG}`;
  const d = await volume('d', 'sharedfs', 100);
  let exact = 0;
  const reads = { bound: async () => null, exact: async (orgId: string) => { exact++; return orgStoredExactMarked(orgId); }, fromMark: orgStoredFromMark };
  const stored = 950 * MIB;
  const batch = async () => ({ volumes: { [d]: { files: 1, bytes: stored, stored, stored_exact: true, exists: true } }, errors: {} }) as any;
  const t0 = Date.now();
  await meterSharedfs({ batch, reads, now: t0 });
  await meterSharedfs({ batch, reads, now: t0 + 60_000 });
  await meterSharedfs({ batch, reads, now: t0 + 120_000 });
  expect(exact).toBe(3);
});

// THE KEPT READ IS THE USED BYTES, BROUGHT UP TO DATE, NOT A ROOM. These run the meter's own reads (no stand-ins), with
// no growth snapshot to answer first (cleared before each pass), as the org of ~31k volumes had none.
async function setBudget(gib: number): Promise<void> {
  const overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, { ...overrides, [ORG]: { volMaxStoredGiB: gib } }, ACTOR);
  await loadConfig();
}
async function passWithoutBound(batch: (items: any[]) => Promise<any>, now: number): Promise<void> {
  await settleOrgGrowthForTests();
  resetOrgGrowthForTests();
  await meterSharedfs({ batch, now });
}
async function freshOrg(): Promise<void> {
  resetMeterRoomsForTests();
  await pg!`DELETE FROM volume_commit_intents WHERE org_id = ${ORG}`;
  await pg!`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  await pg!`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg!`DELETE FROM volume_org_usage WHERE org_id = ${ORG}`;
}

dbTest('a budget lowered while a read is kept applies at once: the quota is the new budget\'s room', async () => {
  await freshOrg();
  try {
    await setBudget(10_000);
    const big = await volume('big', 'sharedfs', 2_000);
    const stored = 40 * GIB;
    const asked: number[] = [];
    const batch = async (items: Array<{ id: string; max_bytes?: number }>) => {
      for (const i of items) if (i.id === big) asked.push(i.max_bytes!);
      return { volumes: { [big]: { files: 1, bytes: stored, stored, stored_exact: true, exists: true } }, errors: {} } as any;
    };
    const t0 = Date.now();
    await passWithoutBound(batch, t0);
    expect(asked.at(-1)).toBe(2_000 * GIB); // its size: the 10,000 GiB budget is far
    await setBudget(100);
    await passWithoutBound(batch, t0 + 60_000);
    // 40 GiB stored of 100: 60 GiB of room, so the volume holds its 40 and 60 more. Not the old budget's 9,960.
    expect(asked.at(-1)).toBe(40 * GIB + 60 * GIB);
  } finally {
    await setBudget(1);
  }
});

/** An org with a 100 GiB budget, a shared volume storing 1 GiB and a block volume; one pass made (an exact read kept). */
async function keptWithBlockVolume(): Promise<{ b: string; asked: number[]; batch: (items: any[]) => Promise<any>; t0: number }> {
  await freshOrg();
  await setBudget(100);
  const s = await volume('s', 'sharedfs', 100);
  const b = await volume('b', 'block', 100);
  const asked: number[] = [];
  const stored = 1 * GIB;
  const batch = async (items: Array<{ id: string; max_bytes?: number }>) => {
    for (const i of items) if (i.id === s) asked.push(i.max_bytes!);
    return { volumes: { [s]: { files: 1, bytes: stored, stored, stored_exact: true, exists: true } }, errors: {} } as any;
  };
  const t0 = Date.now();
  await passWithoutBound(batch, t0);
  expect(asked.at(-1)).toBe(100 * GIB);
  return { b, asked, batch, t0 };
}

dbTest('uploads made while a read is kept take the room they use', async () => {
  try {
    const { b, asked, batch, t0 } = await keptWithBlockVolume();
    // a block volume's commit uploads 20 GiB after the kept read
    const c = `vc_sm_${RUN}_up`;
    await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, mount_id, image_sha, index_sha, size_bytes, s3_written, stats, created_at)
              VALUES (${c}, ${b}, ${ORG}, NULL, false, 'side', 'sandbox', ${'vm_sm_' + RUN}, ${'img_' + c}, ${'idx_' + c}, ${20 * GIB}, true,
                      ${pg!.json({ uploadedBytes: 20 * GIB })}, now())`;
    await passWithoutBound(batch, t0 + 60_000);
    expect(asked.at(-1)).toBe(1 * GIB + (100 - 1 - 20) * GIB);
    expect(await orgStoredBytes(ORG)).toBe(21 * GIB); // the exact read agrees: 1 GiB billed, 20 uploaded
  } finally {
    await setBudget(1);
  }
});

dbTest('reservations made while a read is kept take the room they hold', async () => {
  try {
    const { b, asked, batch, t0 } = await keptWithBlockVolume();
    // a write on the block volume reserves 10 GiB after the kept read
    await pg!`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, state, lease_expires_at, pending_bytes)
              VALUES (${`vci_sm_${RUN}`}, ${b}, ${ORG}, 'host_sm', ${`vc_sm_${RUN}_next`}, 'active', now() + interval '1 hour', ${10 * GIB})`;
    await passWithoutBound(batch, t0 + 60_000);
    expect(asked.at(-1)).toBe(1 * GIB + (100 - 1 - 10) * GIB);
    expect(await orgStoredBytes(ORG)).toBe(11 * GIB); // the exact read agrees: 1 GiB billed, 10 reserved
  } finally {
    await pg!`DELETE FROM volume_commit_intents WHERE org_id = ${ORG}`;
    await setBudget(1);
  }
});
