// The stored-bytes limits and the bill use one measure, mount commits included.
//
// The bill charges a volume's unique_bytes (what the daily block sweep
// measured) and bills the growth since that sweep back to when its commits
// landed, capped at what those commits uploaded (vol/service.ts recordSweep).
// The limits now count the same thing: unique_bytes plus what the commits
// since the sweep uploaded, plus open reservations, for the volume and for
// every volume of the org. Before this, the org budget counted only the other
// volumes' last measurement, so growth landed since their sweep (a mount's
// commits above all) was invisible to it.
//
// Run:
//   DATABASE_URL=... bun test src/vol/storedBudgetBill.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from '../test/factories';
import { K, cfgJson, loadConfig, setConfig, __resetPolicyForTest } from '../config';

const ACTOR = 'storedBudgetBill.int';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const HOUR = 3_600_000;
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.BILL_VOLUMES, K.VOLUME_PRICE, K.ENFORCE_ORG_ALLOWLIST, K.ORG_OVERRIDES] as const;
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  __resetPolicyForTest();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 1_000_000_000);
  await setConfig(K.BILLING_WRITE_MODE, 'events', ACTOR);
  await setConfig(K.BILL_VOLUMES, true, ACTOR);
  await setConfig(K.VOLUME_PRICE, 1_000_000, ACTOR);
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);
  await setConfig(K.BILLING_ENFORCED, false, ACTOR);
  await loadConfig();
  // A 1 GiB org stored-bytes budget.
  const overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, { ...overrides, [ORG]: { volMaxStoredGiB: 1 } }, ACTOR);
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_billing_events WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_billing_usage WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${ORG}`;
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

async function volume(name: string, measured: number, sweptAgoMs: number): Promise<string> {
  const id = `vol_sb_${RUN}_${name}`.slice(0, 40);
  await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, swept_bytes, swept_at)
            VALUES (${id}, ${ORG}, ${'sb-' + name + '-' + RUN}, 10, 'available', 'vol', 'vold', ${measured}, ${measured},
                    ${new Date(Date.now() - sweptAgoMs).toISOString()}::timestamptz)`;
  return id;
}

/** A commit a sandbox's mount made (kind side, a mount id), uploading `bytes`. */
async function mountCommit(vol: string, bytes: number): Promise<void> {
  const id = `vc_sb_${RUN}_${Math.random().toString(36).slice(2, 8)}`;
  await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, mount_id, image_sha, index_sha, size_bytes, s3_written, stats, created_at)
            VALUES (${id}, ${vol}, ${ORG}, NULL, false, 'side', 'sandbox', ${'vm_sb_' + RUN}, ${'img_' + id}, ${'idx_' + id}, ${bytes}, true,
                    ${pg!.json({ uploadedBytes: bytes })}, now() - interval '30 minutes')`;
}

dbTest('a mount commit counts against the volume and org budgets, and the limit counts what the bill will bill', async () => {
  const { storedBytesEstimate, orgStoredBytes, assertStoredBudget } = await import('./service');
  const a = await volume('a', 300 * MIB, 2 * HOUR);
  const b = await volume('b', 200 * MIB, 2 * HOUR);
  // A sandbox's mount of b commits 400 MiB after b's last sweep.
  await mountCommit(b, 400 * MIB);
  const vb = (await pg!`SELECT * FROM volumes WHERE id = ${b}` as any[])[0];
  const va = (await pg!`SELECT * FROM volumes WHERE id = ${a}` as any[])[0];
  const rec = (v: any) => ({ id: v.id, orgId: v.org_id, name: v.name, sizeGb: v.size_gb, maxBytes: v.max_bytes, uniqueBytes: v.unique_bytes } as any);

  // The volume and the org both count the mount's commit.
  expect(await storedBytesEstimate(rec(vb))).toBe(600 * MIB);
  expect(await orgStoredBytes(ORG)).toBe(900 * MIB);
  // So a 200 MiB write to the OTHER volume passes neither budget check: the
  // org is at 900 MiB of 1 GiB. Before, the org check saw 500 MiB and let it in.
  let refused: any = null;
  try { await assertStoredBudget(rec(va), 200 * MIB); } catch (e) { refused = e; }
  expect(refused?.code ?? refused?.body?.code ?? String(refused?.message)).toMatch(/quota_exceeded/);
  expect(refused.details ?? refused.extra ?? {}).toMatchObject({ limit: 'stored_bytes', scope: 'org' });
  await assertStoredBudget(rec(va), 100 * MIB); // 1000 MiB of 1024: fits

  // The sweep measures the mount's growth (no dedup in this fixture: the rise
  // is what it uploaded). The bill bills exactly the bytes the limit counted.
  const { recordSweep } = await import('./service');
  const sweptAt = new Date();
  await recordSweep([{ id: a, bytes: 300 * MIB }, { id: b, bytes: 600 * MIB }], sweptAt);
  expect(await storedBytesEstimate(rec((await pg!`SELECT * FROM volumes WHERE id = ${b}` as any[])[0]))).toBe(600 * MIB);
  expect(await orgStoredBytes(ORG)).toBe(900 * MIB);
  // The billed bytes: b's open interval plus its catch-up interval for the growth.
  const intervals = await pg!`SELECT resource_id, billable_bytes::bigint AS bytes, ended_at FROM volume_billing_intervals
                               WHERE org_id = ${ORG} AND resource_id = ${b} ORDER BY started_at` as any[];
  const open = intervals.find((i) => i.ended_at === null);
  expect(Number(open.bytes)).toBe(600 * MIB);
  // Closed: the 200 MiB interval that ran until the sweep, and the catch-up
  // that bills the mount's 400 MiB back to when its commit landed.
  expect(intervals.filter((i) => i.ended_at !== null).map((i) => Number(i.bytes)).sort((x, y) => x - y)).toEqual([200 * MIB, 400 * MIB]);
}, 60_000);
