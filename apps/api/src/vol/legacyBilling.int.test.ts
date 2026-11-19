// Moving a legacy volume's data into a v1 volume moves its bill at ONE
// instant: the legacy row's interval ends exactly where the new volume's
// starts, so the ledger has neither a gap nor an overlap between them. Checked
// on the settled receipts (volume_billing_usage), with the clock pinned
// through the hand-off's clock hook.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';

process.env.PT_S3_BUCKET ??= 'legacy-billing-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const pg = intPg();
const GIB = 1073741824;
const HOUR = 3_600_000;
const RATE = 1000; // µ$ per GiB-hour
let orgId = '';
let hostId = '';
let epochId = '';
let T0 = 0;
const emptyKeys: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(async () => {});
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  const { volStorageFingerprint, volS3 } = await import('./s3');
  // A new volume is format 2: its gateway must read chunked blocks.
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${volStorageFingerprint(volS3()!.cfg)},
             metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 2}'::jsonb WHERE id = ${hostId}`;
  // Every gateway candidate's object store has the empty image a create copies.
  const { volLimits } = await import('../config');
  const size = volLimits(orgId).volNewGiB;
  for (const h of await pg`SELECT DISTINCT vol_config_fingerprint AS fp FROM hosts WHERE vol_v >= 1 AND vol_config_fingerprint IS NOT NULL`) {
    const key = `vol.empty.${h.fp}.${size}`;
    const [have] = await pg`SELECT 1 FROM region_state WHERE key = ${key}`;
    if (have) continue;
    emptyKeys.push(key);
    await pg`INSERT INTO region_state (key, value, updated_by) VALUES (${key}, ${pg.json({ imageSha: 'c'.repeat(64), indexSha: 'd'.repeat(64) })}, 'test')`;
  }
  // Billing on after every existing epoch; keep this hand-off fixture within
  // one UTC usage day. Daily receipts independently floor fractional micros,
  // so anchoring at wall-clock now made an exactly-one-hour assertion change
  // by one micro when CI happened to straddle midnight (e.g. 22:03 UTC + 2h).
  // Day-boundary splitting is covered by volumeMetering.test.ts.
  const [last] = await pg`SELECT COALESCE(max(effective_at), now()) AS at FROM volume_billing_config_epochs`;
  const day = 24 * HOUR;
  T0 = (Math.floor(new Date(last!.at).getTime() / day) + 1) * day;
  const [e] = await pg`INSERT INTO volume_billing_config_epochs (effective_at, settings)
    VALUES (${new Date(T0 - 1000)}, ${pg.json({ 'flags.bill_volumes': true, 'billing.volume_gib_hour_micros': RATE })}) RETURNING id::text`;
  epochId = e!.id;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(null);
  const vols = await pg`SELECT id FROM volumes WHERE org_id = ${orgId}`;
  for (const { id } of vols) {
    await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${id}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${id}`;
  }
  await pg`DELETE FROM volume_billing_usage WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  if (epochId) await pg`DELETE FROM volume_billing_config_epochs WHERE id = ${epochId}::bigint`;
  for (const k of emptyKeys) await pg`DELETE FROM region_state WHERE key = ${k}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A live legacy JuiceFS row billing 10 GiB since T0 (an interval opened before billing stopped for legacy rows). */
async function legacyVolume(name: string): Promise<string> {
  const id = `vol_legacy_${Math.random().toString(36).slice(2, 10)}`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, state, size_gb)
           VALUES (${id}, ${orgId}, ${name}, 'shared', 'juicefs', 'available', 10)`;
  await pg`INSERT INTO volume_billing_intervals (org_id, resource_id, resource_kind, source_kind, billable_bytes, started_at, settled_through, last_attempt_at)
           VALUES (${orgId}, ${id}, 'volume', 'volumes', ${10 * GIB}, ${new Date(T0)}, ${new Date(T0)}, ${new Date(T0)})`;
  return id;
}

const usage = async (resourceId: string) => {
  const rows = await pg`SELECT min(started_at) AS from, max(settled_through) AS to, sum(gib_hours)::float AS gh, sum(amount_micros)::int AS micros
                        FROM volume_billing_usage WHERE org_id = ${orgId} AND resource_id = ${resourceId}`;
  const r = rows[0]!;
  return { from: r.from ? new Date(r.from).getTime() : null, to: r.to ? new Date(r.to).getTime() : null, gibHours: r.gh, micros: r.micros };
};

dbTest('an import ends the legacy bill at the instant the v1 volume starts, and the ledger shows no gap or overlap', async () => {
  const { importLegacyVolume, pinBillingInstant } = await import('./service');
  const { sampleVolumeBilling } = await import('../volumeMetering');
  const { db } = await import('../db/client');
  const { volumes } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  const legacy = await legacyVolume('old-data');
  const T1 = T0 + HOUR;
  const T2 = T1 + HOUR;

  const r = await importLegacyVolume(legacy, 'imported-data', { at: new Date(T1), author: { kind: 'system', id: null } });
  expect(r.created).toBe(true);
  expect(r.at.getTime()).toBe(T1);
  const [li] = await pg`SELECT ended_at FROM volume_billing_intervals WHERE resource_id = ${legacy}`;
  const [vi] = await pg`SELECT started_at FROM volume_billing_intervals WHERE resource_id = ${r.volume.id} AND ended_at IS NULL`;
  expect(new Date(li!.ended_at).getTime()).toBe(T1);
  expect(new Date(vi!.started_at).getTime()).toBe(T1);

  // The sweep measures the imported data at that same instant (5 GiB stored).
  await db.transaction(async (tx: any) => {
    await pinBillingInstant(tx, new Date(T1));
    await tx.update(volumes).set({ uniqueBytes: 5 * GIB }).where(eq(volumes.id, r.volume.id));
  });

  for (let i = 0; i < 4; i++) await sampleVolumeBilling({ now: new Date(T2) });
  const old = await usage(legacy);
  const next = await usage(r.volume.id);
  expect(old).toMatchObject({ from: T0, to: T1, gibHours: 10, micros: 10 * RATE });
  expect(next).toMatchObject({ from: T1, to: T2, gibHours: 5, micros: 5 * RATE });
  // Settled and closed: nothing of the legacy row is left to bill.
  expect((await pg`SELECT count(*)::int AS n FROM volume_billing_intervals WHERE resource_id = ${legacy}`)[0]!.n).toBe(0);
});

dbTest('retiring a legacy volume ends its bill at the retire instant', async () => {
  const { retireLegacyVolume } = await import('./service');
  const legacy = await legacyVolume('given-up');
  const T1 = T0 + 30 * 60_000;
  const r = await retireLegacyVolume(legacy, { at: new Date(T1) });
  expect(r!.row.state).toBe('retired');
  expect(r!.at.getTime()).toBe(T1);
  const [li] = await pg`SELECT ended_at FROM volume_billing_intervals WHERE resource_id = ${legacy}`;
  expect(new Date(li!.ended_at).getTime()).toBe(T1);
  // Idempotent: a second retire opens nothing and moves nothing.
  expect((await retireLegacyVolume(legacy))!.row.state).toBe('retired');
  const all = await pg`SELECT ended_at FROM volume_billing_intervals WHERE resource_id = ${legacy}`;
  expect(all.map((x: any) => new Date(x.ended_at).getTime())).toEqual([T1]);
});
