// ONE SOURCE OF METERED USAGE, and what happens when a reader is not on it.
//
// usageSource.ts exists because a reader left on raw `billing_events` reports
// zero requests once the raw-row sink is off, and two readers disagreeing about
// one org's spend is worse than either number alone. This file pins that rule in
// two ways: structurally (no module aggregates the table directly) and
// behaviourally (the admin finance panel and the customer endpoints report the
// same money for the same traffic).
import { test, expect, afterAll } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { K, setConfig } from './config';
import { ulid } from 'ulid';

const pg = intPg(2);
afterAll(async () => {
  if (DB_READY) await setConfig(K.BILLING_WRITE_MODE, 'events', 'usageReader.int');
  await pg.end();
});

// ── the structural rule ────────────────────────────────────────────────────
// A grep, deliberately. The failure it catches is a NEW reader written against
// the table, which no behavioural test can anticipate.
test('no module aggregates billing_events directly except the source itself', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = new URL('.', import.meta.url).pathname;
  // Writers, the source fragment, and one attribution lookup that asks "who
  // owned this sandbox" rather than "what did it cost" — a question the union
  // cannot answer any better and which must not follow the sink flag.
  const allowed = new Set([
    'usageSource.ts',        // the three builders themselves
    'orphanBackups.ts',      // "who owned this sandbox", not "what did it cost"
    'test/factories.ts',     // fixture teardown
    // The one reader that MUST see the raw table: reconciliation exists to
    // compare the per-minute rows against the segments that will replace them.
    // Routing it through the seam would make it compare the seam to itself and
    // agree unconditionally -- the check would pass precisely when it matters
    // least, and the cutover gate would be vacuous.
    'billingReconcile.ts',
    // The cutover's readiness gate, for the same reason: it asks whether every
    // metered row has a segment covering it, which is a question about the RAW
    // table and cannot be asked through a seam that already unions the two
    // representations together. Routed through the seam it would compare the
    // seam to itself and pass unconditionally, at exactly the moment that
    // matters most.
    'billingCutover.ts',
    // GET /v1/billing/events lists each charge's own row, not an aggregate.
    // recordCharge writes that row unconditionally (it is the charge's
    // idempotency anchor), so the meter charges it serves never follow the
    // raw-sink flag the seam exists for.
    'billingEvents.ts',
  ]);
  const offenders: string[] = [];
  // Prose must never trip this: "Sourced from billing_events" in a comment is
  // not a reader. Blank comments out while preserving newlines, exactly as
  // db/lint-migrations.ts does for the same reason.
  const stripComments = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, ' '));
  const walk = (dir: string, rel = '') => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const path = rel ? `${rel}/${name}` : name;
      if (statSync(abs).isDirectory()) { if (name !== 'node_modules') walk(abs, path); continue; }
      if (!name.endsWith('.ts') || name.includes('.test.')) continue;
      if (allowed.has(path)) continue;
      const src = stripComments(readFileSync(abs, 'utf8'));
      // The aggregate shape: a FROM against the raw table. `${usagePeriod(...)}`,
      // `${usageWindow(...)}` and `${usageSeries(...)}` are the sanctioned forms
      // and do not match. A drizzle `.insert(billingEvents)` is a WRITE and does
      // not match either — writers stay on the table.
      if (/\bFROM\s+billing_events\b/i.test(src)) offenders.push(path);
    }
  };
  walk(root);
  expect(offenders, 'read metered usage through usageSource.usagePeriod/usageWindow/usageSeries, not the table').toEqual([]);
});

// ── the behavioural rule ───────────────────────────────────────────────────
dbTest('admin revenue and the customer usage endpoint report the same money for the same traffic', async () => {
  const { getOrgUsage } = await import('./billing');
  const orgId = await makeOrg(pg);
  const template = await makeTemplate(pg);
  const sandbox = await makeSandbox(pg, { orgId, templateId: template }, { state: 'running' });
  try {
    await makeCreditAccount(pg, orgId, 1_000_000);
    // One uptime row and one request receipt, the two representations a reader
    // has to combine.
    await pg`INSERT INTO billing_events
      (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
      VALUES (${'bill_' + ulid()}, ${orgId}, ${sandbox}, NULL, 'sandbox.uptime', 'cpu', NULL, 600, 10, now())`;
    await pg`INSERT INTO billing_request_watermarks
      (id, org_id, sandbox_id, user_id, ts, unit_price_micros, rows_enabled, quantity, accumulators_enabled, enforced)
      VALUES (${'req_' + ulid()}, ${orgId}, ${sandbox}, NULL, date_trunc('hour', now()), 7, false, 100, true, false)`;

    const usage = await getOrgUsage(orgId, Date.now() - 3_600_000);
    // 600 cpu-seconds at 10 µ$ + 100 requests at 7 µ$.
    expect(usage.total_micros).toBe(6_700);

    // The same two rows through the admin finance query's own shape.
    const { usageWindow } = await import('./usageSource');
    const { db } = await import('./db/client');
    const { sql } = await import('drizzle-orm');
    const [adm] = (await db.execute(sql`
      SELECT COALESCE(SUM(CASE WHEN size_class='cpu' THEN quantity END),0)::bigint AS cpu_s,
             COALESCE(SUM(CASE WHEN size_class='requests' THEN quantity END),0)::bigint AS requests,
             COALESCE(SUM(CASE WHEN size_class='requests' THEN quantity*unit_price_micros END),0)::bigint AS request_micros
        FROM ${usageWindow(Date.now() - 3_600_000)} usage_events
       WHERE org_id = ${orgId} AND event_type IN ('sandbox.uptime','sandbox.requests')`)) as any[];
    expect(Number(adm.cpu_s)).toBe(600);
    // The number the panel could not see at all before: requests were metered,
    // priced, charged and shown to the customer, and reported here as nothing.
    expect(Number(adm.requests)).toBe(100);
    expect(Number(adm.cpu_s) * 10 + Number(adm.request_micros)).toBe(usage.total_micros);
  } finally {
    await pg`DELETE FROM billing_request_watermarks WHERE org_id = ${orgId}`;
    await pg`DELETE FROM sandboxes WHERE id = ${sandbox}`;
    await pg`DELETE FROM templates WHERE id = ${template}`;
    await cleanupOrg(pg, orgId);
  }
});

// ── the mode that has no reader ────────────────────────────────────────────
dbTest("'accumulators' is refused: it meters and debits into a representation nothing reads", async () => {
  let refused = '';
  try { await setConfig(K.BILLING_WRITE_MODE, 'accumulators', 'usageReader.int'); }
  catch (e: any) { refused = String(e?.message ?? e); }
  expect(refused).toContain('nothing reads the accumulators yet');
  expect(refused).toContain('spend limit');

  // The migration path stays open — 'dual' writes both representations, which is
  // what makes the eventual cutover provable.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'usageReader.int');
  const { billingSinks } = await import('./config');
  expect(billingSinks()).toMatchObject({ mode: 'dual', metering: true, rows: true, accumulators: true });
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'usageReader.int');
});

// The measured consequence, so the refusal above is a documented fact rather
// than an assertion about our own code. Driven through the REAL sampler with the
// row sink off, then read back through the readers a customer and an operator
// actually use.
dbTest('with the row sink off, the meter accrues and every reader reports zero', async () => {
  const { sampleUptime, getOrgUsage, getSandboxUsage } = await import('./billing');
  const orgId = await makeOrg(pg);
  const template = await makeTemplate(pg);
  const sandbox = await makeSandbox(pg, { orgId, templateId: template }, { state: 'running' });
  try {
    await makeCreditAccount(pg, orgId, 1_000_000);
    await pg`UPDATE sandboxes SET cpu = 2, ram_mb = 2048, disk_gb = 10,
                                  created_at = now() - interval '10 minutes',
                                  started_at = now() - interval '10 minutes' WHERE id = ${sandbox}`;
    await pg`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, updated_at)
             VALUES (${sandbox}, now() - interval '5 minutes', now() - interval '5 minutes', now())
             ON CONFLICT (sandbox_id) DO UPDATE SET billed_through = EXCLUDED.billed_through`;

    // The stored value is honoured rather than coerced, so a fleet already on it
    // is not flipped at a config refresh. Write it directly, past the refusal.
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${K.BILLING_WRITE_MODE}, ${pg.json('accumulators' as any)}, 'usageReader.int', now())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    const { loadConfig, billingSinks } = await import('./config');
    await loadConfig();
    expect(billingSinks().mode).toBe('accumulators');

    await sampleUptime();

    const [acc] = await pg`SELECT accrued_micros::bigint AS m FROM billing_usage_period_org WHERE org_id = ${orgId}` as any[];
    expect(Number(acc?.m ?? 0)).toBeGreaterThan(0);          // the meter did its job

    // And nobody can see it.
    expect((await getOrgUsage(orgId, Date.now() - 86_400_000)).total_micros).toBe(0);
    expect((await getSandboxUsage(orgId, sandbox, Date.now() - 86_400_000)).cpu_hours).toBe(0);
  } finally {
    await pg`DELETE FROM app_config WHERE key = ${K.BILLING_WRITE_MODE}`;
    const { loadConfig } = await import('./config');
    await loadConfig();
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${orgId}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandbox}`;
    await pg`DELETE FROM sandboxes WHERE id = ${sandbox}`;
    await pg`DELETE FROM templates WHERE id = ${template}`;
    await cleanupOrg(pg, orgId);
    await setConfig(K.BILLING_WRITE_MODE, 'events', 'usageReader.int');
  }
});
