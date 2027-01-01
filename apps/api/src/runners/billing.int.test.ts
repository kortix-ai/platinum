// A runner VM is an ordinary sandbox of the org: the uptime sampler bills it
// like any other, the catalog's per-minute price is what that comes to, and
// the Billing page's per-sandbox costs mark it as runner spend.
//
// Every assertion is scoped to fixture ids: a local CP may share this database
// and run its own sampler.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { getOrgUsageBySandbox, sampleUptime } from '../billing';
import { quotedPrices } from '../billingFinalize';
import { __setConfigValueForTest, K } from '../config';
import { catalogEntry, parseLabel } from './labels';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const SBX: string[] = [];
const roomy = { maxCpu: 64, maxRamMb: 262144, maxDiskGb: 1000 };

/** A running sandbox of the label's size, billed through `secsAgo` seconds ago; a runner VM when `runner`. */
async function seed(label: string, secsAgo: number, runner: boolean) {
  const l = parseLabel(label)!;
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL }, { diskGb: l.size.diskGb });
  SBX.push(id);
  await pg!`UPDATE sandboxes SET cpu = ${l.size.vcpu}, ram_mb = ${l.size.ramMb},
                                 started_at = now() - interval '1 hour' WHERE id = ${id}`;
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - (${secsAgo} || ' seconds')::interval,
                   storage_billed_through = now() - (${secsAgo} || ' seconds')::interval
             WHERE sandbox_id = ${id}`;
  if (runner) {
    await pg!`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state)
              VALUES (${id}, ${ORG}, 'acme/app', ${label}, ${'rn-' + id}, 'busy')`;
  }
  return id;
}

/** What the sampler billed the sandbox, and over how many seconds (its cpu quantity over its vCPUs). */
async function billed(id: string, vcpu: number) {
  const [r] = await pg!`SELECT COALESCE(SUM(quantity) FILTER (WHERE size_class = 'cpu'), 0)::float8 AS cpu_secs,
                               COALESCE(SUM(CASE size_class WHEN 'storage' THEN quantity * unit_price_micros / 3600.0
                                                            ELSE quantity * unit_price_micros END), 0)::float8 AS micros
                          FROM billing_events WHERE sandbox_id = ${id} AND event_type = 'sandbox.uptime'`;
  return { secs: Number(r.cpu_secs) / vcpu, micros: Number(r.micros) };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM runner_vms WHERE org_id = ${ORG}`;
  for (const id of SBX) {
    await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM billing_events WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

for (const billStorage of [true, false]) {
  dbTest(`the sampler bills a runner VM of each size exactly the catalog price per minute (disk metered: ${billStorage})`, async () => {
    __setConfigValueForTest(K.BILL_STORAGE, billStorage);
    try {
      const labels = ['platinum-2vcpu-ubuntu-2404', 'platinum-4vcpu-ubuntu-2404', 'platinum-8vcpu-ubuntu-2204',
        'platinum-16vcpu-ubuntu-2404', 'platinum-32vcpu-ubuntu-2404'];
      const ids = [];
      for (const label of labels) ids.push(await seed(label, 600, true));
      await sampleUptime(undefined, { orgId: ORG });
      for (const [i, label] of labels.entries()) {
        const l = parseLabel(label)!;
        const b = await billed(ids[i]!, l.vcpu);
        expect(b.secs).toBeGreaterThanOrEqual(600);
        const perMinuteUsd = b.micros / b.secs * 60 / 1e6;
        const entry = catalogEntry(l, roomy, quotedPrices());
        expect(entry.price_per_minute_usd).toBeCloseTo(perMinuteUsd, 8);
        expect(entry.price_breakdown_per_minute_usd.disk > 0).toBe(billStorage);
      }
    } finally {
      __setConfigValueForTest(K.BILL_STORAGE, undefined);
    }
  });
}

dbTest('per-sandbox costs mark runner VMs and total their spend', async () => {
  const runner = await seed('platinum-2vcpu-ubuntu-2404', 300, true);
  const plain = await seed('platinum-2vcpu-ubuntu-2404', 300, false);
  await sampleUptime(undefined, { orgId: ORG });
  const got = await getOrgUsageBySandbox(ORG, Date.now() - 3600_000);
  const row = (id: string) => got.by_sandbox.find((r: any) => r.sandbox_id === id);
  expect(row(runner).runner).toEqual({ label: 'platinum-2vcpu-ubuntu-2404', repo: 'acme/app' });
  expect(row(plain).runner).toBeNull();
  // Every runner VM of the org in the window: this test's and the previous one's.
  const runnerRows = got.by_sandbox.filter((r: any) => r.runner);
  expect(got.runners.sandboxes).toBe(runnerRows.length);
  expect(got.runners.cost_usd).toBeCloseTo(runnerRows.reduce((a: number, r: any) => a + r.cost_usd, 0), 5);
  // A one-row page still carries the whole runner total.
  const page = await getOrgUsageBySandbox(ORG, Date.now() - 3600_000, 1);
  expect(page.runners).toEqual(got.runners);
});
