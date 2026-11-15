// Baseline semantic contract for any future server-planned terminal settlement.
// This still exercises the CURRENT implementation, not an optimized candidate.
import { beforeAll, afterAll, beforeEach, expect } from 'bun:test';
import { dbTest, intPg, DB_READY, isDisposableTestDatabaseUrl } from './test/integration';
import { url } from './db/client';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { prepareDeleteInterval, usageIdempotencyKey } from './billingFinalize';
import { periodStartMs } from './billingAccumulator';
import { K, loadConfig, BILLING_CONFIG_LOCK } from './config';

let pg: ReturnType<typeof intPg>, org = '', tpl = '';
const ids: string[] = [];
const keys = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.BILL_STORAGE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM];
let saved: any[] = [];
async function configure(key: string, value: any) {
  // Owned disposable fixtures only: deliberately not invoking the operator
  // transition/readiness API when arranging a historical generation snapshot.
  await pg`INSERT INTO app_config(key,value,updated_by) VALUES (${key},${pg.json(value)},'terminal-plan-contract')
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  await loadConfig();
}
beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(url)) throw new Error('terminal contract requires disposable integration DB');
  pg = intPg(4); saved = await pg`SELECT * FROM app_config WHERE key = ANY(${keys})`;
  org = await makeOrg(pg); tpl = await makeTemplate(pg);
});
beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key = ANY(${keys})`;
  for (const [key, value] of [[K.BILLING_WRITE_MODE, 'accumulators'], [K.BILLING_ENFORCED, false],
    [K.BILL_STORAGE, true], [K.COMPACT_READ_FROM, new Date(0).toISOString()]] as const) await configure(key, value);
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key = ANY(${keys})`;
  for (const r of saved) await pg`INSERT INTO app_config(key,value,updated_by,updated_at)
    VALUES (${r.key},${pg.json(r.value)},${r.updated_by},${r.updated_at})`;
  await loadConfig();
  for (const table of ['billing_writer_fence_hits', 'billing_settlement_outbox', 'billing_usage_segments', 'billing_events', 'sandbox_billing_watermark', 'sandboxes']) {
    await pg.unsafe(`DELETE FROM ${table} WHERE ${table === 'sandboxes' ? 'id' : 'sandbox_id'} = ANY($1)`, [ids]);
  }
  await pg`DELETE FROM templates WHERE id=${tpl}`; await cleanupOrg(pg, org); await pg.end();
});
async function seed() {
  const id = await makeSandbox(pg, { orgId: org, templateId: tpl }, { state: 'running' }); ids.push(id);
  const endAt = new Date(), at = new Date(endAt.getTime() - 60_000);
  await pg`UPDATE sandbox_billing_watermark SET billed_through=${at}, storage_billed_through=${at} WHERE sandbox_id=${id}`;
  return { spec: { sandboxId: id, orgId: org, userId: null as string | null, cpu: 1, ramMb: 512, diskGb: 2 },
    endAt, computeUntil: true, terminal: true as const, shipLater: true as const };
}
const alive = [{ ok: 1, billable_since: null, root_volume: false }];
const prices = { cpu: 7, ram: 3, storage: 11, requests: 0 };
async function snapshot(id: string) {
  const wm = await pg`SELECT * FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  const seg = await pg`SELECT * FROM billing_usage_segments WHERE sandbox_id=${id} ORDER BY id`;
  const events = await pg`SELECT * FROM billing_events WHERE sandbox_id=${id} ORDER BY id`;
  const outbox = await pg`SELECT * FROM billing_settlement_outbox WHERE sandbox_id=${id} ORDER BY key`;
  return { wm: [...wm], seg: [...seg], events: [...events], outbox: [...outbox] };
}
async function finish(args: Awaited<ReturnType<typeof seed>>) {
  const prep = prepareDeleteInterval(args.spec.sandboxId, org);
  try { await prep.ready; return await prep.finish(args, alive); }
  finally { await prep.cancel(); }
}

dbTest('terminal contract: missing watermark closes at end without invented historical usage', async () => {
  const args = await seed(), id = args.spec.sandboxId;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  const result = await finish(args), after = await snapshot(id);
  expect(result.billed).toBe(false); expect(result.deferred).toBe(false);
  // The missing-row branch uses endAt (ordinary finalization uses tx now()).
  expect(after.wm).toHaveLength(1); expect(after.wm[0].finalized_at).toEqual(args.endAt);
  expect(after.wm[0].billed_through).toEqual(args.endAt);
  expect(after.wm[0].storage_billed_through).toEqual(args.endAt);
  expect(after.seg).toHaveLength(0); expect(after.events).toHaveLength(0); expect(after.outbox).toHaveLength(0);
});
dbTest('terminal contract: finalized watermark leaves every settlement table unchanged', async () => {
  const args = await seed(), id = args.spec.sandboxId;
  await pg`UPDATE sandbox_billing_watermark SET finalized_at=now() WHERE sandbox_id=${id}`;
  const before = await snapshot(id), result = await finish(args);
  expect(result.billed).toBe(false); expect(result.deferred).toBe(false);
  expect(await snapshot(id)).toEqual(before);
});
for (const mode of ['disabled', 'invalid-generation']) dbTest(`terminal contract: locked ${mode} generation cannot settle`, async () => {
  const args = await seed(), id = args.spec.sandboxId;
  await configure(K.BILLING_WRITE_MODE, mode);
  const before = await snapshot(id), result = await finish(args);
  expect(result.billed).toBe(false); expect(result.deferred).toBe(mode !== 'disabled');
  expect(await snapshot(id)).toEqual(before);
});
dbTest('terminal contract: malformed locked resume epoch defers without mutation', async () => {
  const args = await seed(), id = args.spec.sandboxId;
  await configure(K.BILLING_RESUME_AT, 'not-an-epoch');
  const before = await snapshot(id), result = await finish(args);
  expect(result.deferred).toBe(true); expect(await snapshot(id)).toEqual(before);
});
dbTest('terminal contract: generation lock refusal defers and releases checkout', async () => {
  const args = await seed(), id = args.spec.sandboxId, before = await snapshot(id);
  await pg.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${BILLING_CONFIG_LOCK}))`;
    const result = await finish(args);
    expect(result.deferred).toBe(true); expect(result.billed).toBe(false);
  });
  expect(await snapshot(id)).toEqual(before);
  expect((await finish(args)).billed).toBe(true);
});
for (const mode of ['events', 'dual', 'accumulators']) dbTest(`terminal contract: ${mode} writes only its locked sinks`, async () => {
  const args = await seed(), id = args.spec.sandboxId;
  await configure(K.BILLING_WRITE_MODE, mode);
  // events with a compact boundary is deliberately refused by the DB fence.
  // A valid events generation has no compact-read boundary.
  if (mode === 'events') { await pg`DELETE FROM app_config WHERE key=${K.COMPACT_READ_FROM}`; await loadConfig(); }
  const result = await finish(args), after = await snapshot(id);
  expect(result.computeSecs).toBe(60); expect(result.storageSecs).toBe(60); expect(result.billed).toBe(true);
  expect(after.wm[0].finalized_at).not.toBeNull();
  expect(after.events.length).toBe(mode === 'accumulators' ? 0 : 3);
  expect(after.seg.length).toBe(mode === 'events' ? 0 : 2);
  expect(after.outbox.length).toBe(mode === 'events' ? 0 : 1);
  for (const s of after.seg) { expect(s.ended_at).not.toBeNull(); expect(s.close_reason).toBe('delete'); }
  for (const row of after.outbox) { expect(row.target).toBe('org'); expect(Number(row.micros)).toBe(Math.round(result.micros)); }
});

dbTest('terminal contract: events with compact boundary is fenced, not silently settled', async () => {
  const args = await seed(), id = args.spec.sandboxId;
  await configure(K.BILLING_WRITE_MODE, 'events');
  const before = await snapshot(id), result = await finish(args);
  expect(result.billed).toBe(false); expect(await snapshot(id)).toEqual(before);
  const hits = await pg`SELECT sandbox_id FROM billing_writer_fence_hits WHERE sandbox_id=${id}`;
  expect(hits.length).toBeGreaterThan(0);
});

dbTest('terminal contract: blocked owner reads new watermark and boundary after lock release', async () => {
  const args = await seed(), id = args.spec.sandboxId;
  const initialMs = args.endAt.getTime() - 60_000, segmentId = `old_${id}`;
  let prep: ReturnType<typeof prepareDeleteInterval> | undefined;
  try {
    await pg.begin(async tx => {
      const [owner] = await tx`SELECT pg_backend_pid() AS pid`;
      await tx`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id=${id} FOR UPDATE`;
      prep = prepareDeleteInterval(id, org);
      // Observe the actual row-lock wait, not an elapsed-time assumption.
      let blocked = false;
      for (let i = 0; i < 200; i++) {
        const [r] = await pg`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
          WHERE ${owner.pid} = ANY(pg_blocking_pids(pid)) AND wait_event_type='Lock') AS blocked`;
        if (r.blocked) { blocked = true; break; }
        await Bun.sleep(10);
      }
      expect(blocked, 'preparation must reach watermark lock behind this owner').toBe(true);
      // A previous settlement/cutover owns the row through these changes. The
      // queued generation read saw the old boundary, so only the separate read
      // behind FOR UPDATE can see this newly committed boundary.
      await tx`UPDATE sandbox_billing_watermark SET billed_through=${new Date(initialMs + 10_000)},
        storage_billed_through=${new Date(initialMs + 10_000)}, seg_writer_at=clock_timestamp() WHERE sandbox_id=${id}`;
      await tx`UPDATE app_config SET value=${tx.json(new Date(initialMs + 30_000).toISOString())}
        WHERE key=${K.COMPACT_READ_FROM}`;
      // The queued segment read must also observe this predecessor's COMMIT.
      await tx`INSERT INTO billing_usage_segments (id,sandbox_id,org_id,started_at,settled_through,
        period_start,bill_state,cpu,ram_mb,cpu_price_micros,ram_price_micros,segment_version)
        VALUES (${segmentId},${id},${org},${new Date(initialMs)},${new Date(initialMs+10_000)},
          ${new Date(periodStartMs(args.endAt.getTime()))},'compute',1,512,7,3,0)`;
    });
    await prep!.ready;
    const result = await prep!.finish(args, alive), after = await snapshot(id);
    expect(result.computeSecs).toBe(50); expect(result.storageSecs).toBe(50);
    expect(after.seg).toHaveLength(3);
    const previous = after.seg.find(s => s.id === segmentId)!;
    expect(previous.ended_at.getTime()).toBe(initialMs + 10_000);
    expect(previous.close_reason).toBe('delete');
    for (const s of after.seg.filter(s => s.id !== segmentId)) {
      expect(s.started_at.getTime()).toBe(initialMs + 10_000);
      expect(s.close_reason).toBe('cutover');
      expect(s.ended_at).toEqual(args.endAt);
    }
  } finally { await prep?.cancel(); }
}, 15_000);

dbTest('terminal contract: settlement failure rolls back financial writes, not durable deletion', async () => {
  const args = await seed(), id = args.spec.sandboxId, before = await snapshot(id);
  const prep = prepareDeleteInterval(id, org);
  const fn = `terminal_contract_fault_${process.pid}`;
  try {
    await prep.ready;
    // Mirrors the route's durability boundary: settlement cannot undo this
    // separate acknowledged tombstone. No local host command exists (hostless).
    await pg`UPDATE sandboxes SET deleted_at=now(), state='deleted' WHERE id=${id}`;
    await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.sandbox_id='${id}' THEN RAISE EXCEPTION 'terminal outbox fault' USING ERRCODE='22012'; END IF;
      RETURN NEW; END $$`);
    await pg.unsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON billing_settlement_outbox FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    let code = '';
    try { await prep.finish(args, alive); } catch (e: any) { code = e.cause?.code ?? e.code; }
    expect(code).toBe('22012');
    expect(await snapshot(id)).toEqual(before);
    const [sbx] = await pg`SELECT deleted_at, state FROM sandboxes WHERE id=${id}`;
    expect(sbx.deleted_at).not.toBeNull(); expect(sbx.state).toBe('deleted');
  } finally {
    await prep.cancel();
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${fn} ON billing_settlement_outbox`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
  }
  expect((await finish(args)).billed).toBe(true);
});

dbTest('terminal contract: 20 competing owners settle exactly once and all drain', async () => {
  const args = await seed(), id = args.spec.sandboxId;
  // Do not await all .ready before allowing a winner to finish: every later
  // owner waits on the first watermark lock. That test shape would deadlock.
  const results = await Promise.all(Array.from({ length: 20 }, () => finish(args)));
  expect(results.filter(r => r.billed)).toHaveLength(1);
  expect(results.filter(r => r.settlement)).toHaveLength(1);
  const after = await snapshot(id);
  expect(after.outbox).toHaveLength(1); expect(after.seg).toHaveLength(2);
  expect(Number(after.wm[0].life_cpu_secs)).toBe(60);
  expect(Number(after.wm[0].life_ram_gib_secs)).toBe(30);
  expect(Number(after.wm[0].life_storage_gib_secs)).toBe(120);
  await pg.begin(async tx => {
    const row = await tx`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id=${id} FOR UPDATE NOWAIT`;
    expect(row).toHaveLength(1);
  });
}, 15_000);

for (const userId of [null, 'terminal-contract-user']) dbTest(`terminal contract: complete accumulator claim and outbox payload user=${userId}`, async () => {
  const args = { ...await seed(), prices };
  args.spec.userId = userId;
  const id = args.spec.sandboxId;
  const [anchor] = await pg`SELECT billed_through::text AS c, storage_billed_through::text AS s
    FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  // Force a historical end: finalized_at must be settlement-time, not endAt.
  args.endAt = new Date('2026-10-31T23:59:59.123Z');
  const start = new Date(args.endAt.getTime() - 60_000);
  await pg`UPDATE sandbox_billing_watermark SET billed_through=${start}, storage_billed_through=${start},
    open_ver=7, life_cpu_secs=100, life_ram_gib_secs=200, life_storage_gib_secs=300, life_sample_count=4 WHERE sandbox_id=${id}`;
  const [old] = await pg`SELECT billed_through::text AS c, storage_billed_through::text AS s
    FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  expect(old.c).not.toBe(anchor.c);
  const before = Date.now(), result = await finish(args), after = await snapshot(id), wm = after.wm[0];
  // 60 CPU-s *7 +30 GiB-s RAM *3 +120 GiB-s disk *11/3600.
  const micros = 510 + 1320 / 3600, rounded = Math.round(micros);
  expect(result.micros).toBeCloseTo(micros, 7);
  expect(result.idempotencyKey).toBe(usageIdempotencyKey(id, old.c, old.s));
  expect(wm.billed_through).toEqual(args.endAt); expect(wm.storage_billed_through).toEqual(args.endAt);
  expect(wm.finalized_at.getTime()).toBeGreaterThanOrEqual(before);
  expect(wm.finalized_at.getTime()).toBeLessThanOrEqual(Date.now());
  expect(wm.org_id).toBe(org); expect(wm.user_id).toBe(userId); expect(wm.opened_at).not.toBeNull();
  expect(wm.seg_writer_at).not.toBeNull(); expect(Number(wm.open_ver)).toBe(8);
  expect([wm.life_cpu_secs, wm.life_ram_gib_secs, wm.life_storage_gib_secs, wm.life_sample_count].map(Number))
    .toEqual([160, 230, 420, 5]);
  expect(after.seg).toHaveLength(2); expect(after.events).toHaveLength(0);
  const period = new Date(periodStartMs(args.endAt.getTime()));
  for (const s of after.seg) {
    const compute = s.bill_state === 'compute';
    expect({ sandbox: s.sandbox_id, org: s.org_id, user: s.user_id,
      start: s.started_at, end: s.ended_at, settled: s.settled_through, period: s.period_start,
      cpu: s.cpu, ram: s.ram_mb, disk: s.disk_gb,
      cp: s.cpu_price_micros == null ? null : Number(s.cpu_price_micros),
      rp: s.ram_price_micros == null ? null : Number(s.ram_price_micros),
      sp: s.storage_price_micros == null ? null : Number(s.storage_price_micros),
      quantities: [s.cpu_secs, s.ram_gib_secs, s.storage_gib_secs].map(Number),
      secs: Number(s.billed_secs), count: Number(s.settle_count), reason: s.close_reason, version: Number(s.segment_version) })
      .toEqual({ sandbox: id, org, user: userId, start, end: args.endAt, settled: args.endAt, period,
        cpu: compute ? 1 : null, ram: compute ? 512 : null, disk: compute ? null : 2,
        cp: compute ? 7 : null, rp: compute ? 3 : null, sp: compute ? null : 11,
        quantities: compute ? [60,30,0] : [0,0,120], secs: 60, count: 1, reason: 'delete', version: compute ? 16 : 17 });
    // The table stores numeric(38,6), deliberately not IEEE float.
    expect(Number(s.accrued_micros)).toBeCloseTo(compute ? 510 : 1320/3600, 5);
  }
  expect(after.outbox).toHaveLength(userId ? 2 : 1);
  for (const row of after.outbox) {
    expect({ key: row.key, kind: row.kind, target: row.target, org: row.org_id, user: row.user_id,
      sandbox: row.sandbox_id, period: row.period_start, micros: Number(row.micros), settles: Number(row.settles),
      bump: row.bump_debited, metadata: row.metadata, shipped: row.shipped_at, attempts: row.attempts })
      .toEqual({ key: `${result.idempotencyKey}#${row.target}`, kind: 'flush', target: row.target,
        org, user: row.target === 'user' ? userId : null, sandbox: id, period,
        micros: rounded, settles: 1, bump: false, metadata: { sandboxId: id, computeSecs: 60,
          storageSecs: 60, terminal: true, source: 'flush', period: period.toISOString() }, shipped: null, attempts: 0 });
    expect(['org', 'user']).toContain(row.target);
  }
  expect(result.settlement?.keys.slice().sort()).toEqual(after.outbox.map(r => r.key).sort());
});

dbTest('terminal contract: absent post-delete sandbox facts refuse all financial writes', async () => {
  const args = await seed(), before = await snapshot(args.spec.sandboxId);
  const prep = prepareDeleteInterval(args.spec.sandboxId, org);
  try {
    await prep.ready;
    const result = await prep.finish(args, []);
    expect(result.billed).toBe(false); expect(await snapshot(args.spec.sandboxId)).toEqual(before);
  } finally { await prep.cancel(); }
});

for (const fault of ['claim', 'plan', 'sql'] as const) dbTest(`terminal contract: ${fault} refusal aborts complete prepared settlement`, async () => {
  const args = await seed(), id = args.spec.sandboxId, before = await snapshot(id);
  const table = fault === 'plan' ? 'billing_usage_segments' : 'sandbox_billing_watermark';
  const fn = `terminal_contract_${fault}_${process.pid}`;
  await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.sandbox_id='${id}' THEN ${fault === 'sql' ? "RAISE EXCEPTION 'terminal claim fault' USING ERRCODE='22012';" : 'RETURN NULL;'} END IF;
    RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${fn} BEFORE ${fault === 'plan' ? 'INSERT' : 'UPDATE'} ON ${table}
    FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  try {
    let code = '';
    try { await finish(args); } catch (e: any) { code = e.cause?.code ?? e.code; }
    // Server guards turn a suppressed claim or plan INSERT into rollback,
    // never "committed watermark but no usage". A SQL fault drains too.
    expect(code).toBe('22012'); expect(await snapshot(id)).toEqual(before);
  } finally {
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${fn} ON ${table}`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
  }
  expect((await finish(args)).billed).toBe(true);
});
