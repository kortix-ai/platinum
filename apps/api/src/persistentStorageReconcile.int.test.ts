import { afterAll, expect } from 'bun:test';
import { dbTest, intPg } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { useCredits } from './credits';
import { reconcileAccruals } from './billingReconcile';

const pg = intPg(2);
afterAll(async () => { await pg.end(); });
const month = () => { const now = new Date(); return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)); };
async function receipt(org: string, amount: number, debited: number, start = month()) {
  const resourceId = 'storage_reconcile_' + crypto.randomUUID();
  await pg`INSERT INTO persistent_storage_usage
    (org_id,resource_id,resource_kind,usage_day,gib_hours,amount_micros,debited_micros,started_at,settled_through)
    VALUES(${org},${resourceId},'local_volume',${start.toISOString().slice(0,10)},1,${amount},${debited},${start},${new Date(+start+3600000)})`;
}
async function debit(org: string, amount: number, storage: boolean, period = month()) {
  await useCredits({ orgId: org, amountMicros: amount, idempotencyKey: crypto.randomUUID(),
    metadata: { period: period.toISOString(), ...(storage ? { meter: 'persistent_storage' } : { source: 'sampler' }) } });
}

dbTest('events-mode compute charges do not contaminate storage reconciliation; dual mode checks both independently', async () => {
  const org = await makeOrg(pg);
  try {
    await makeCreditAccount(pg, org, 10000);
    const before = await reconcileAccruals(db);
    await receipt(org, 1000, 1000);
    await debit(org, 1000, true);
    // Correct events-mode compute: raw usage and debit, no period accumulator.
    await debit(org, 100, false);
    await pg`INSERT INTO billing_events(id,org_id,event_type,size_class,quantity,unit_price_micros,ts)
      VALUES(${crypto.randomUUID()},${org},'sandbox.uptime','cpu',100,1,now())`;
    const events = await reconcileAccruals(db);
    expect(events.findings.filter(f => f.orgId === org)).toEqual([]);
    expect(events.checked).toBe(before.checked + 1);
    // Dual/accumulator compute includes a period row; storage remains separate.
    await pg`INSERT INTO billing_usage_period_org(org_id,period_start,accrued_micros,debited_micros,settle_count)
      VALUES(${org},${month()},100,100,1)`;
    const dual = await reconcileAccruals(db);
    expect(dual.findings.filter(f => f.orgId === org)).toEqual([]);
    expect(dual.checked).toBe(before.checked + 2);
  } finally { await cleanupOrg(pg, org); }
});

dbTest('storage reconciliation detects missing receipts, lost ledger writes and over-debits with no rounding tolerance', async () => {
  const orgs: string[] = [];
  try {
    for (let i=0;i<3;i++) { const org=await makeOrg(pg); orgs.push(org); await makeCreditAccount(pg,org,10000); }
    await debit(orgs[0]!, 50, true); // orphan debit: must not disappear in an inner join
    await receipt(orgs[1]!, 40, 40); // claimed charge without a ledger write
    await receipt(orgs[2]!, 29, 30);
    await debit(orgs[2]!, 30, true);
    const result = await reconcileAccruals(db);
    expect(result.findings.find(f=>f.orgId===orgs[0])).toMatchObject({ meter:'persistent_storage',kind:'ledger_mismatch',debitedMicros:0,ledgerUsageMicros:50 });
    expect(result.findings.find(f=>f.orgId===orgs[1])).toMatchObject({ meter:'persistent_storage',kind:'ledger_mismatch',debitedMicros:40,ledgerUsageMicros:0 });
    expect(result.findings.find(f=>f.orgId===orgs[2])).toMatchObject({ meter:'persistent_storage',kind:'over_debited',accruedMicros:29,debitedMicros:30 });
    const limited = await reconcileAccruals(db,{limit:1});
    expect(limited.findings).toHaveLength(1);
    expect(limited.findingCount).toBeGreaterThanOrEqual(3);
    expect(limited.truncated).toBe(true);
  } finally { for (const org of orgs) await cleanupOrg(pg,org); }
});

dbTest('storage settlement after month rollover matches its usage month and unenforced storage remains valid', async () => {
  const org=await makeOrg(pg);
  try {
    await makeCreditAccount(pg,org,10000);
    const current=month();
    const previous=new Date(Date.UTC(current.getUTCFullYear(),current.getUTCMonth()-1,1));
    await receipt(org,700,700,previous);
    await debit(org,700,true,previous);
    await receipt(org,900,0,current);
    const result=await reconcileAccruals(db);
    expect(result.findings.filter(f=>f.orgId===org)).toEqual([]);
  } finally { await cleanupOrg(pg,org); }
});
