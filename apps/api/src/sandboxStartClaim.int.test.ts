// Real DB tests of statement order, snapshots, mapping and all-or-nothing claim.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { claimResidentStart } from './sandboxStartClaim';
import { mountPlacementForRows } from './vol/mounts';
import { newMountId, newVolumeId } from './vol/paths';
const pg = intPg();
let org = '', host = '', other = '', tpl = '';
const ids: string[] = [], vols: string[] = [];
const guard = `resident_claim_${process.pid}`;
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg); other = await makeHost(pg); tpl = await makeTemplate(pg);
  await pg`UPDATE hosts SET secret_policy_v = 3, vol_v = 3, vol_config_fingerprint = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', family = 'resident',
    metadata = ${pg.json({ volChunkV: 3, cordoned: true, cpuFeatures: ['avx'], kernelRelease: 'test', templatePresence: 'omit' })}
    WHERE id = ${host}`;
  await pg.unsafe(`CREATE TABLE ${guard} (id text primary key)`);
  await pg.unsafe(`CREATE FUNCTION ${guard}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.state = 'starting' AND EXISTS (SELECT 1 FROM ${guard} WHERE id = NEW.id) THEN
      RAISE EXCEPTION 'resident claim rejected'; END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${guard} BEFORE UPDATE ON sandboxes FOR EACH ROW EXECUTE FUNCTION ${guard}()`);
});
afterAll(async () => {
  if (DB_READY) {
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${guard} ON sandboxes`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${guard}()`);
    await pg.unsafe(`DROP TABLE IF EXISTS ${guard}`);
    for (const id of ids) { await pg`DELETE FROM sandbox_secret_bindings WHERE sandbox_id = ${id}`; await pg`DELETE FROM volume_mounts WHERE sandbox_id = ${id}`; await pg`DELETE FROM sandboxes WHERE id = ${id}`; }
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    for (const v of vols) await pg`DELETE FROM volumes WHERE id = ${v}`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM hosts WHERE id IN (${host}, ${other})`;
    await pg`DELETE FROM org_secrets WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});
async function fixture(state = 'stopped') {
  const id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state }); ids.push(id);
  await pg`UPDATE sandboxes SET env_vars = ${pg.json({ BIG: 'x'.repeat(50000) })}, internal_ip = ${`10.42.28.${ids.length}`},
    started_at = now() - interval '1 day', stopped_at = now(), billable_since = now() - interval '2 hours' WHERE id = ${id}`;
  return id;
}
const claim = (id: string) => sql`WITH prev AS (SELECT billable_since FROM sandboxes WHERE id = ${id})
  UPDATE sandboxes SET state = CASE WHEN state = 'archived' THEN 'unarchiving' ELSE 'starting' END, lifecycle_claimed_at = now()
  WHERE id = ${id} AND deleted_at IS NULL AND (state IN ('stopped', 'archived') OR (state = 'failed-start' AND started_at IS NOT NULL))
  RETURNING id, state, extract(epoch from lifecycle_claimed_at)::text AS claim_token, (SELECT billable_since FROM prev) AS prev_billable_since`;
async function mount(id: string, path = '/data', format: number | null = 3) {
  const v = newVolumeId(); vols.push(v);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format)
    VALUES (${v}, ${org}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', ${format})`;
  const m = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, state)
    VALUES (${m}, ${v}, ${org}, ${id}, ${host}, ${path}, 1, 'parked')`;
  return m;
}
dbTest('batch returns a mapped authoritative row, exact token, narrow host and no env bytes', async () => {
  const id = await fixture(); const out = await claimResidentStart(id, claim(id));
  expect(out.claimed).toHaveLength(1); expect(out.claimed[0].state).toBe('starting');
  expect(typeof out.claimed[0].claim_token).toBe('string');
  expect(out.facts!.taken.state).toBe('starting'); expect(out.facts!.taken.envVersion).toBeGreaterThan(0);
  expect(out.facts!.taken.createdAt).toBeInstanceOf(Date); expect(out.facts!.taken.lifecycleClaimedAt).toBeInstanceOf(Date);
  expect(out.facts!.taken).not.toHaveProperty('envVars');
  expect(out.facts!.sourceHost).toMatchObject({ id: host, family: 'resident', volV: 3, metadata: { volChunkV: 3, cpuFeatures: ['avx'] } });
  expect(out.facts!.sourceHost!.metadata).not.toHaveProperty('templatePresence');
  expect(out.facts!.rootSandbox).toBe(false); expect(out.facts!.minSecretPolicyV).toBe(0);
  expect(mountPlacementForRows(out.facts!.placementRows)).toEqual({ minVolV: 0, volFingerprint: null });
});
// Format 3 is gone (#3115 removed packed-block volumes), so its row went with it.
for (const [format, expected] of [[null, 0], [1, 0], [2, 1]] as const) dbTest(`placement mapping keeps format ${format} and held root semantics`, async () => {
  const id = await fixture(); await mount(id, '/', format);
  const out = await claimResidentStart(id, claim(id));
  expect(out.facts!.rootSandbox).toBe(true);
  expect(mountPlacementForRows(out.facts!.placementRows)).toEqual({ minVolV: 1, volFingerprint: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', ...(expected ? { minVolChunkV: expected } : {}) });
});
dbTest('failure after a claim write rolls back the claim and its token', async () => {
  const id = await fixture();
  // The claim statement writes a real row before its projection fails.
  const broken = sql`WITH u AS (UPDATE sandboxes SET state = 'starting', lifecycle_claimed_at = now() WHERE id = ${id} RETURNING id)
    SELECT 1 / (length(id) - length(id)) FROM u`;
  await expect(claimResidentStart(id, broken)).rejects.toThrow();
  const [row] = await pg`SELECT state, lifecycle_claimed_at FROM sandboxes WHERE id = ${id}`;
  expect(row!.state).toBe('stopped'); expect(row!.lifecycle_claimed_at).toBeNull();
});
dbTest('failed claim aborts and drains its following read, permitting a clean retry', async () => {
  const id = await fixture(); await pg.unsafe(`INSERT INTO ${guard} VALUES ($1)`, [id]);
  await expect(claimResidentStart(id, claim(id))).rejects.toThrow('resident claim rejected');
  expect((await pg`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state).toBe('stopped');
  await pg.unsafe(`DELETE FROM ${guard} WHERE id = $1`, [id]);
  expect((await claimResidentStart(id, claim(id))).claimed).toHaveLength(1);
});
dbTest('concurrent claims have one winner; losers and missing/deleted rows cannot own a start', async () => {
  const id = await fixture();
  const out = await Promise.all([claimResidentStart(id, claim(id)), claimResidentStart(id, claim(id))]);
  expect(out.filter(r => r.claimed.length)).toHaveLength(1);
  expect((await claimResidentStart('missing', claim('missing'))).claimed).toHaveLength(0);
  const dead = await fixture(); await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${dead}`;
  expect((await claimResidentStart(dead, claim(dead))).claimed).toHaveLength(0);
});
dbTest('blocked claim reads placement/host/env committed while it waited, not the claim snapshot', async () => {
  const id = await fixture(); let pending: ReturnType<typeof claimResidentStart> | undefined;
  await pg.begin(async tx => {
    await tx`SELECT id FROM sandboxes WHERE id = ${id} FOR UPDATE`;
    pending = claimResidentStart(id, claim(id)); pending.catch(() => {});
    // Wait until the claim is blocked on this row lock; no timing-based dispatch claim. The waiter is
    // found by its client, this process's request pool (db/client.ts application_name), not by its
    // statement text: the claim is a pipelined transaction, and twice on 2026-11-09 a match on the
    // UPDATE's text never fired (1.2 s, then the whole 5 s default test timeout, which also left this
    // lock held and hung the cleanup). Up to 15 s, inside a 30 s test timeout, so a miss fails here, the
    // transaction rolls back and the lock goes; it then prints what the pool's backends were doing.
    const app = `platinum-cp-${process.pid}`;
    let blocked = false;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const [r] = await tx`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'
        AND application_name = ${app} AND pid <> pg_backend_pid()) AS blocked`;
      if (r!.blocked) { blocked = true; break; }
      await Bun.sleep(10);
    }
    if (!blocked) {
      const seen = await tx`SELECT pid, state, wait_event_type, wait_event, left(query, 120) AS query
        FROM pg_stat_activity WHERE application_name = ${app} AND pid <> pg_backend_pid()`;
      console.warn(`[blocked-claim] the claim never waited on the row lock; ${app} backends: ${JSON.stringify(seen)}`);
    }
    expect(blocked).toBe(true);
    await mount(id, '/');
    await tx`UPDATE sandboxes SET host_id = ${other}, internal_ip = '10.42.28.222', env_vars = ${tx.json({ NEW: 'committed' })} WHERE id = ${id}`;
  });
  const out = await pending!;
  expect(out.claimed).toHaveLength(1); expect(out.facts!.taken.hostId).toBe(other);
  expect(out.facts!.taken.internalIp).toBe('10.42.28.222'); expect(out.facts!.sourceHost!.id).toBe(other);
  expect(out.facts!.rootSandbox).toBe(true); expect(out.facts!.placementRows).toHaveLength(1);
  expect(out.facts!.taken.envVersion).toBe((await pg`SELECT env_version FROM sandboxes WHERE id = ${id}`)[0]!.env_version);
}, 30_000);
dbTest('archived race is distinguishable; failed-start remains eligible only with started_at', async () => {
  const archived = await fixture('archived'); const a = await claimResidentStart(archived, claim(archived));
  expect(a.claimed[0].state).toBe('unarchiving'); expect(new Date(a.claimed[0].prev_billable_since).getTime()).toBeGreaterThan(0);
  const failed = await fixture('failed-start'); expect((await claimResidentStart(failed, claim(failed))).claimed).toHaveLength(1);
  const cold = await fixture('failed-start'); await pg`UPDATE sandboxes SET started_at = NULL WHERE id = ${cold}`;
  expect((await claimResidentStart(cold, claim(cold))).claimed).toHaveLength(0);
});

dbTest('secret policy reflects live bindings only and neighbour excludes self/deleted rows', async () => {
  const id = await fixture(); const neighbour = await fixture('running');
  const secret = `sec_resident_${process.pid}`;
  await pg`INSERT INTO org_secrets (id, org_id, name) VALUES (${secret}, ${org}, ${secret})`;
  await pg`INSERT INTO sandbox_secret_bindings (id, sandbox_id, org_id, secret_id, env_name, placeholder)
    VALUES (${`sb_${secret}`}, ${id}, ${org}, ${secret}, 'TOKEN', ${`pt_secret_${secret}`})`;
  await pg`UPDATE sandboxes SET internal_ip = (SELECT internal_ip FROM sandboxes WHERE id = ${id}) WHERE id = ${neighbour}`;
  const out = await claimResidentStart(id, claim(id));
  expect(out.facts!.minSecretPolicyV).toBe(2); expect(out.facts!.neighbour).toBe(true);
  await pg`UPDATE sandbox_secret_bindings SET revoked_at = now() WHERE sandbox_id = ${id}`;
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${neighbour}`;
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
  const again = await claimResidentStart(id, claim(id));
  expect(again.facts!.minSecretPolicyV).toBe(0); expect(again.facts!.neighbour).toBe(false);
});

dbTest('facts SELECT failure after a successful UPDATE rolls everything back', async () => {
  const id = await fixture(); const transaction = db.transaction.bind(db);
  // Inject in both connection shapes: the prior autocommit path and this
  // transaction. Otherwise removing the transaction also removes the fault.
  const select = db.select.bind(db);
  const selectSpy = spyOn(db, 'select').mockImplementation(((fields: any) =>
    select({ ...fields, injectedFailure: sql`1 / 0` })) as typeof db.select);
  const spy = spyOn(db, 'transaction').mockImplementation(((run: any, ...rest: any[]) => transaction(async tx => {
    const select = tx.select.bind(tx);
    tx.select = ((fields: any) => select({ ...fields, injectedFailure: sql`1 / 0` })) as typeof tx.select;
    return run(tx);
  }, ...rest)) as typeof db.transaction);
  try { await expect(claimResidentStart(id, claim(id))).rejects.toThrow('division by zero'); }
  finally { spy.mockRestore(); selectSpy.mockRestore(); }
  const [row] = await pg`SELECT state, lifecycle_claimed_at FROM sandboxes WHERE id = ${id}`;
  expect(row!.state).toBe('stopped'); expect(row!.lifecycle_claimed_at).toBeNull();
  expect((await claimResidentStart(id, claim(id))).claimed).toHaveLength(1);
});

dbTest('post-COMMIT tail returns committed pool usage and matching preparation facts', async () => {
  const id = await fixture();
  const out = await claimResidentStart(id, claim(id), true);
  expect(out.claimed).toHaveLength(1); expect(out.ready!.hostId).toBe(host);
  expect(out.ready!.cpu).toBe(out.facts!.taken.cpu);
  expect(out.ready!.envVersion).toBe(out.facts!.taken.envVersion);
  const [usage] = await pg`SELECT coalesce(sum(cpu), 0)::int AS cpu FROM sandboxes
    WHERE org_id = ${org} AND id <> ${id} AND deleted_at IS NULL
      AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')`;
  expect(out.ready!.usedCpu).toBe(usage!.cpu);
});
