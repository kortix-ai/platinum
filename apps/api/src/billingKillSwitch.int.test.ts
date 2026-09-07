// THE KILL SWITCH: stop writing the per-minute rows, change nothing else.
//
// This is the flag that finally stops billing_events growing. The whole safety
// argument is that it removes ONE statement — the evidence INSERT — and leaves
// every mechanism that makes metering correct in place: the 60s tick, the
// watermark compare-and-swap that fences exactly-once, the credit debit, and the
// credit_ledger row.
//
// So the tests assert precisely that: with rows off, no row appears, and the
// watermark, the accumulators, the period totals and the ledger all move exactly
// as they did with rows on.
import { expect, beforeAll, afterAll, afterEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { sampleUptime } from './billing';
import { finalizeInterval } from './billingFinalize';
import { setConfig, resetConfig, loadConfig, K } from './config';
import { periodStartMs } from './billingAccumulator';

let pg: ReturnType<typeof postgres> | null = null;

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterEach(async () => {
  if (!pg) return;
  for (const k of [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED]) {
    await resetConfig(k, 'test').catch(() => {});
  }
});
afterAll(async () => { if (pg) await pg.end(); });

async function dropOrg(orgId: string) {
  const ids = (await pg!`SELECT id FROM sandboxes WHERE org_id = ${orgId}`).map((r: any) => r.id);
  if (ids.length) {
    await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${ids})`;
    await pg!`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  }
  await cleanupOrg(pg!, orgId);
}

/** A funded org with one billable sandbox whose anchor is `secs` in the past. */
async function rig(secs = 200, opts: { funded?: boolean } = {}) {
  const org = await makeOrg(pg!);
  const tpl = await makeTemplate(pg!);
  if (opts.funded) await makeCreditAccount(pg!, org, 100_000_000);
  const id = await makeSandbox(pg!, { orgId: org, templateId: tpl }, { state: 'running', createdBy: 'usr_ks' });
  await pg!`UPDATE sandboxes SET started_at = now() - (${secs + 100} || ' seconds')::interval WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark SET billed_through = now() - (${secs} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  return { org, id };
}

const rowsFor = async (id: string) => Number((await pg!`
  SELECT count(*) AS n FROM billing_events WHERE sandbox_id = ${id} AND event_type='sandbox.uptime'`)[0].n);
// `accumulators` is REPRESENTABLE but not SELECTABLE: setConfig refuses it
// because nothing reads the accumulators back yet (usageReaderConsistency.int
// measures what goes dark). The kill switch itself is unchanged and still has to
// be proven, so these tests write the row and reload the cache — the same state
// a fleet already on that mode is in — instead of going through the admin path.
async function forceMode(mode: string) {
  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.BILLING_WRITE_MODE}, ${pg!.json(mode as any)}, 'test', now())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await loadConfig();
}

const wmFor = async (id: string) => (await pg!`
  SELECT billed_through, life_cpu_secs, life_ram_gib_secs, life_sample_count
    FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`)[0] as any;

// ── the interlock ──────────────────────────────────────────────────────────
// The one combination that destroys the record as it goes: rows off AND
// accumulators off means the tick advances the watermark past seconds that were
// written nowhere. Every other misconfiguration here is a flag flip away from
// recovery; this one is not, so it is refused rather than documented.

dbTest('the bad state is unrepresentable, not merely refused', async () => {
  // The first version of this used two independent booleans and validated the
  // pair in setConfig. That was bypassable: resetConfig deletes an override and
  // falls back to the default, so accumulators-on + events-off + reset could
  // reach both-off without setConfig ever seeing it. Two control planes with
  // stale caches could get there too, each validating against a stale view.
  //
  // One enum removes the state rather than guarding it. There is no value here
  // that records usage nowhere, so there is nothing left to bypass.
  for (const mode of ['events', 'dual']) {
    await setConfig(K.BILLING_WRITE_MODE, mode, 'test');
    const [row] = await pg!`SELECT value FROM app_config WHERE key = ${K.BILLING_WRITE_MODE}` as any[];
    expect(row.value).toBe(mode);
  }
  // 'accumulators' is a legal value of the enum and is still honoured when
  // stored — coercing it at load would flip a live fleet's mode mid-refresh with
  // every watermark unmoved. It is refused at the SELECTION point instead,
  // because nothing reads the accumulators back yet.
  let refused = '';
  try { await setConfig(K.BILLING_WRITE_MODE, 'accumulators', 'test'); }
  catch (e: any) { refused = String(e?.message ?? e); }
  expect(refused).toContain('nothing reads the accumulators yet');
  await forceMode('accumulators');
  const { billingSinks } = await import('./config');
  expect(billingSinks()).toMatchObject({ mode: 'accumulators', metering: true, rows: false, accumulators: true });
});

dbTest('an unrecognised mode is refused rather than coerced', async () => {
  for (const bad of ['off', 'none', '', 'DUAL', true, 0]) {
    let msg = '';
    try { await setConfig(K.BILLING_WRITE_MODE, bad as any, 'test'); }
    catch (e: any) { msg = String(e?.message ?? e); }
    expect(msg, `mode ${JSON.stringify(bad)} must be refused`).toBeTruthy();
  }
});

dbTest('resetting the mode lands on the safe default, not on a dead state', async () => {
  // The bypass that mattered: reset used to be able to produce both-off. Now the
  // only thing reset can produce is 'events' — today's behaviour.
  await forceMode('accumulators');
  await resetConfig(K.BILLING_WRITE_MODE, 'test');
  const { org, id } = await rig(200);
  try {
    await sampleUptime();
    expect(await rowsFor(id), 'reset must fall back to writing rows').toBeGreaterThan(0);
  } finally { await dropOrg(org); }
});

// ── the switch itself ──────────────────────────────────────────────────────

dbTest('rows OFF: no billing_events row, but the watermark still advances', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  await forceMode('accumulators');
  const { org, id } = await rig();
  try {
    const before = await wmFor(id);
    await sampleUptime();
    const after = await wmFor(id);
    expect(await rowsFor(id), 'no evidence row may be written').toBe(0);
    expect(new Date(after.billed_through).getTime(),
      'the watermark MUST still advance, or the seconds are billed twice next cycle')
      .toBeGreaterThan(new Date(before.billed_through).getTime());
  } finally { await dropOrg(org); }
});

dbTest('rows OFF: the accumulators record exactly what the rows would have', async () => {
  // The SAME sandbox, the SAME interval length, metered twice — once with rows
  // on and once with them off. The accumulator delta must be identical. Using
  // one sandbox matters: the flag is global, so two sandboxes sampled in one
  // cycle both see the same setting and prove nothing.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const { org, id } = await rig(120);
  try {
    const start = await wmFor(id);
    await sampleUptime();
    const withRows = await wmFor(id);
    const deltaOn = Number(withRows.life_cpu_secs) - Number(start.life_cpu_secs);
    expect(deltaOn, 'the rows-on pass must have metered something').toBeGreaterThan(0);
    expect(await rowsFor(id), 'and written evidence').toBeGreaterThan(0);

    // Re-arm the identical interval, then flip the switch.
    await pg!`UPDATE sandbox_billing_watermark
                 SET billed_through = now() - interval '120 seconds' WHERE sandbox_id = ${id}`;
    const rowsBefore = await rowsFor(id);
    await forceMode('accumulators');
    const mid = await wmFor(id);
    await sampleUptime();
    const withoutRows = await wmFor(id);
    const deltaOff = Number(withoutRows.life_cpu_secs) - Number(mid.life_cpu_secs);

    expect(deltaOff, 'the same interval must meter identically with rows off').toBe(deltaOn);
    expect(await rowsFor(id), 'and must add no new evidence row').toBe(rowsBefore);
  } finally { await dropOrg(org); }
});

dbTest('rows OFF: the credit debit and the ledger row still happen', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  await forceMode('accumulators');
  const { org, id } = await rig(200, { funded: true });
  try {
    // Enforcement is INJECTED and scoped to this org. Setting the global flag
    // and calling sampleUptime() would debit every funded org in the database —
    // this suite runs against a shared development rig.
    await sampleUptime({ enforced: true, allowlist: [org] });
    expect(await rowsFor(id)).toBe(0);
    const led = Number((await pg!`SELECT COALESCE(-SUM(amount_micros),0)::bigint AS m FROM credit_ledger
                                   WHERE org_id = ${org} AND type='usage'`)[0].m);
    expect(led, 'money must still move with the rows off').toBeGreaterThan(0);
    const period = new Date(periodStartMs(Date.now())).toISOString();
    const [pr] = await pg!`SELECT debited_micros FROM billing_usage_period_org
                            WHERE org_id = ${org} AND period_start = ${period}::timestamptz` as any[];
    expect(Number(pr.debited_micros), 'and the cash column must still agree with the ledger').toBe(led);
  } finally { await dropOrg(org); }
});

dbTest('rows OFF: the stop flush also writes no row but still settles', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  await forceMode('accumulators');
  const { org, id } = await rig(200);
  try {
    const before = await wmFor(id);
    await finalizeInterval({
      spec: { sandboxId: id, orgId: org, userId: 'usr_ks', cpu: 1, ramMb: 512, diskGb: 2 },
      endAt: new Date(), computeUntil: true, terminal: false,
    });
    const after = await wmFor(id);
    expect(await rowsFor(id)).toBe(0);
    expect(Number(after.life_cpu_secs)).toBeGreaterThan(Number(before.life_cpu_secs));
  } finally { await dropOrg(org); }
});

dbTest('the default is ON, so merging this changes nothing', async () => {
  const { org, id } = await rig(200);
  try {
    await sampleUptime();
    expect(await rowsFor(id), 'with no flag set, rows are written exactly as today').toBeGreaterThan(0);
  } finally { await dropOrg(org); }
});

// ── disabled: no metering at all ───────────────────────────────────────────
//
// The endpoint, not a migration step. `accumulators` still runs a per-minute
// accounting loop; `disabled` runs nothing. While billing is not live that loop
// is pure cost — every cycle it advances watermarks, debits nothing, and scans a
// gigabyte table for limits nobody has set.

dbTest('disabled: no rows, no watermark movement, no accumulators', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'disabled', 'test');
  const { org, id } = await rig(300);
  try {
    const before = await wmFor(id);
    await sampleUptime();
    const after = await wmFor(id);
    expect(await rowsFor(id), 'no evidence row').toBe(0);
    expect(new Date(after.billed_through).getTime(),
      'the watermark must NOT move — nothing was metered')
      .toBe(new Date(before.billed_through).getTime());
    expect(Number(after.life_cpu_secs), 'no accumulator movement').toBe(0);
  } finally { await dropOrg(org); }
});

dbTest('disabled: a stop/delete flush settles nothing and leaves the anchor alone', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'disabled', 'test');
  const { org, id } = await rig(300);
  try {
    const before = await wmFor(id);
    const res = await finalizeInterval({
      spec: { sandboxId: id, orgId: org, userId: 'usr_ks', cpu: 1, ramMb: 512, diskGb: 2 },
      endAt: new Date(), computeUntil: true, terminal: true,
    });
    const after = await wmFor(id);
    expect(res.billed).toBe(false);
    expect(await rowsFor(id)).toBe(0);
    expect(new Date(after.billed_through).getTime())
      .toBe(new Date(before.billed_through).getTime());
  } finally { await dropOrg(org); }
});

dbTest('disabled: credits are never debited, even for a funded enforced org', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'disabled', 'test');
  const { org, id } = await rig(300, { funded: true });
  try {
    await sampleUptime({ enforced: true, allowlist: [org] });
    const led = Number((await pg!`SELECT COALESCE(-SUM(amount_micros),0)::bigint AS m FROM credit_ledger
                                   WHERE org_id = ${org} AND type='usage'`)[0].m);
    expect(led, 'no money may move while metering is off').toBe(0);
  } finally { await dropOrg(org); }
});

// THE RE-ENABLE PROPERTY. Turning billing back on after a quiet period must not
// bill that period. Without re-anchoring, MAX_SAMPLE_SECS bounds it to 15
// minutes per sandbox — bounded, still wrong, and completely silent.
dbTest('re-enabling re-anchors live sandboxes and never retro-bills', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'disabled', 'test');
  const { org, id } = await rig(3600);          // anchor an hour in the past
  try {
    const before = await wmFor(id);
    expect(Date.now() - new Date(before.billed_through).getTime()).toBeGreaterThan(3_000_000);

    await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');   // ← re-enable

    const reanchored = await wmFor(id);
    expect(Date.now() - new Date(reanchored.billed_through).getTime(),
      'the watermark must be stamped to enablement time, not left an hour stale')
      .toBeLessThan(60_000);

    // and the first cycle after re-enabling bills only the seconds since then
    await sampleUptime();
    const w = await wmFor(id);
    expect(Number(w.life_cpu_secs), 'the disabled hour must not be billed').toBeLessThan(120);
  } finally { await dropOrg(org); }
});

dbTest('a finalized sandbox is not re-anchored on re-enable', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'disabled', 'test');
  const { org, id } = await rig(3600);
  try {
    await pg!`UPDATE sandbox_billing_watermark SET finalized_at = now() WHERE sandbox_id = ${id}`;
    const before = await wmFor(id);
    await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
    const after = await wmFor(id);
    expect(new Date(after.billed_through).getTime(),
      'a closed-out sandbox must be left exactly as it was')
      .toBe(new Date(before.billed_through).getTime());
  } finally { await dropOrg(org); }
});
