// The billing controls, driven through the paths an operator actually uses.
//
// Two failures are asserted here, both of which were live and both of which are
// silent by construction — nothing errors, nothing logs, and the only evidence
// is in what the customer is charged.
//
//   1. RESET IS A TRANSITION. setConfig records a resume epoch when
//      metering resumes, so a disabled period is never retro-billed. resetConfig
//      also resumes metering — billing.write_mode reverts to 'events' — and did
//      not re-anchor, so the first cycle after a reset billed up to
//      MAX_SAMPLE_SECS of a period the operator had declared unbillable.
//   2. AN UNREAD CONFIGURATION IS NOT A CONFIGURATION. loadConfig never throws;
//      a first-load failure leaves the cache empty and every read falls back to
//      the SHIPPED default — 'events' for the mode, our own rates for the
//      prices — and a request receipt freezes what it saw for good.
import { expect, beforeAll, afterAll } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { K, setConfig, resetConfig, loadConfig, configLoaded, __setConfigLoadedForTest } from './config';

const pg = intPg(2);
let configSnapshot: any[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config
                             WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_RESUME_AT})`;
});
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_RESUME_AT})`;
    for (const row of configSnapshot) {
      await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
               VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
    }
    await loadConfig();
  }
  await pg.end();
});

/** A live sandbox with a watermark anchored in the past, as a disabled period leaves it. */
async function sandboxAnchoredAt(orgId: string, ageMinutes: number) {
  const template = await makeTemplate(pg);
  const id = await makeSandbox(pg, { orgId, templateId: template }, { state: 'running' });
  await pg`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, storage_billed_through, updated_at)
           VALUES (${id}, now() - (${ageMinutes} || ' minutes')::interval,
                          now() - (${ageMinutes} || ' minutes')::interval, now())
           ON CONFLICT (sandbox_id) DO UPDATE
             SET billed_through = EXCLUDED.billed_through,
                 storage_billed_through = EXCLUDED.storage_billed_through`;
  return { id, template };
}

const anchorAgeSecs = async (id: string) => {
  const [r] = await pg`SELECT EXTRACT(EPOCH FROM (now() - billed_through))::int AS age
                         FROM sandbox_billing_watermark WHERE sandbox_id = ${id}` as any[];
  return Number(r.age);
};

dbTest('reverting the write mode to its default records the same resume epoch as setting it', async () => {
  const orgId = await makeOrg(pg);
  let sbx: { id: string; template: string } | null = null;
  try {
    await makeCreditAccount(pg, orgId, 1_000_000);
    await setConfig(K.BILLING_WRITE_MODE, 'disabled', 'billingControls.int');
    sbx = await sandboxAnchoredAt(orgId, 120);            // two hours of a disabled period
    expect(await anchorAgeSecs(sbx.id)).toBeGreaterThan(7000);

    // The operator reverts the key rather than setting it — the same resumption,
    // through the other door.
    await resetConfig(K.BILLING_WRITE_MODE, 'billingControls.int');

    // The watermark moves lazily on its next winning settlement; its arithmetic
    // base is already at the recorded epoch, so the disabled period is behind us.
    const [epoch] = await pg`SELECT value #>> '{}' AS at FROM app_config WHERE key = ${K.BILLING_RESUME_AT}` as any[];
    expect(Date.now() - new Date(epoch.at).getTime()).toBeLessThan(60_000);
  } finally {
    if (sbx) {
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbx.id}`;
      await pg`DELETE FROM sandboxes WHERE id = ${sbx.id}`;
      await pg`DELETE FROM templates WHERE id = ${sbx.template}`;
    }
    await cleanupOrg(pg, orgId);
    await setConfig(K.BILLING_WRITE_MODE, 'events', 'billingControls.int');
  }
});

dbTest('a reset that does not resume metering leaves anchors alone', async () => {
  const orgId = await makeOrg(pg);
  let sbx: { id: string; template: string } | null = null;
  try {
    await makeCreditAccount(pg, orgId, 1_000_000);
    await setConfig(K.BILLING_WRITE_MODE, 'events', 'billingControls.int');
    sbx = await sandboxAnchoredAt(orgId, 120);
    // Not a resume: the key was already at a metering mode. Re-anchoring here
    // would DISCARD two hours of billable time.
    await resetConfig(K.BILLING_WRITE_MODE, 'billingControls.int');
    expect(await anchorAgeSecs(sbx.id)).toBeGreaterThan(7000);

    // And an unrelated key never touches a watermark.
    await resetConfig(K.TRIAL_CREDIT_USD, 'billingControls.int');
    expect(await anchorAgeSecs(sbx.id)).toBeGreaterThan(7000);
  } finally {
    if (sbx) {
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbx.id}`;
      await pg`DELETE FROM sandboxes WHERE id = ${sbx.id}`;
      await pg`DELETE FROM templates WHERE id = ${sbx.template}`;
    }
    await cleanupOrg(pg, orgId);
  }
});

dbTest('nothing is captured against a configuration that has never loaded', async () => {
  const { reserveRequest, pendingRequests } = await import('./requestMeter');
  const orgId = await makeOrg(pg);
  const template = await makeTemplate(pg);
  const sandbox = await makeSandbox(pg, { orgId, templateId: template }, { state: 'running' });
  try {
    await makeCreditAccount(pg, orgId, 1_000_000);
    await setConfig(K.BILLING_WRITE_MODE, 'events', 'billingControls.int');
    await setConfig(K.REQUESTS_PRICE, 17, 'billingControls.int');
    expect(configLoaded()).toBe(true);

    // Loaded: the request is captured at the operator's price.
    reserveRequest(sandbox, orgId).served();
    expect(pendingRequests().get(sandbox)).toBe(1);

    // Now the state a first-load failure leaves behind. The cache would read
    // 'events' and price 0 — our defaults, not theirs — and freeze them into the
    // receipt. Admit nothing instead.
    __setConfigLoadedForTest(false);
    try {
      reserveRequest(sandbox, orgId).served();
      reserveRequest(sandbox, orgId).served();
      expect(pendingRequests().get(sandbox)).toBe(1);       // unchanged
    } finally {
      __setConfigLoadedForTest(true);
    }

    // And it resumes the moment the config is readable again.
    reserveRequest(sandbox, orgId).served();
    expect(pendingRequests().get(sandbox)).toBe(2);
  } finally {
    const { flushRequestUsage } = await import('./requestMeter');
    await flushRequestUsage().catch(() => {});
    await setConfig(K.REQUESTS_PRICE, 0, 'billingControls.int');
    await pg`DELETE FROM billing_request_watermarks WHERE org_id = ${orgId}`;
    await pg`DELETE FROM sandboxes WHERE id = ${sandbox}`;
    await pg`DELETE FROM templates WHERE id = ${template}`;
    await cleanupOrg(pg, orgId);
  }
});

dbTest('the sampler idles rather than metering on an unread configuration', async () => {
  // Asserted on the loop's source: startBillingSampler is a while(true) with a
  // 60s sleep, so driving it in a test would either take a minute or need the
  // clock injected into a function that deliberately has no seams. What matters
  // is that the guard is FIRST — before sampleUptime, before the request flush,
  // and before the top-up sweep that charges real cards against limits read from
  // the same unloaded cache.
  const src = await Bun.file(new URL('./billing.ts', import.meta.url)).text();
  const loop = src.slice(src.indexOf('export function startBillingSampler'));
  const body = loop.slice(0, loop.indexOf('\n// Per-cycle host spend roll-up'));
  const guard = body.indexOf('if (!configLoaded())');
  expect(guard, 'the sampler must check configLoaded()').toBeGreaterThan(-1);
  for (const later of ['await sampleUptime()', 'await flushRequestUsage()', 'await sweepAutoTopups()',
                       'await sweepBalanceNotifications()', 'await sampleHostSpend()']) {
    expect(body.indexOf(later), `${later} must run after the config guard`).toBeGreaterThan(guard);
  }
});
