import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { settleRequestBucket, type RequestBatch } from './requestMeter';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let org = '';
beforeAll(async () => { if (DB_READY) { pg = intPg(); org = await makeOrg(pg); await makeCreditAccount(pg, org, 1_000_000); } });
afterAll(async () => { if (pg) { await cleanupOrg(pg, org); await pg.end(); } });

async function child(batch: RequestBatch) {
  const meter = new URL('./requestMeter.ts', import.meta.url).href;
  // The settlement ships its outbox rows through the main pool after commit; end it too or the child lingers.
  const client = new URL('./db/client.ts', import.meta.url).href;
  const proc = Bun.spawn([process.execPath, '--eval', `
    const b = JSON.parse(await Bun.stdin.text());
    const m = await import(${JSON.stringify(meter)});
    try { console.log(JSON.stringify({ result: await m.settleRequestBucket(b) })); }
    finally { await m.requestSettlementDb.close(); const c = await import(${JSON.stringify(client)}); await c.sql.end({ timeout: 2 }); }
  `], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env } });
  proc.stdin.write(JSON.stringify(batch)); proc.stdin.end();
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  expect(await proc.exited, err).toBe(0);
  return JSON.parse(out.trim().split('\n').at(-1)!).result as number;
}

dbTest('two independent Bun processes settle the identical receipt concurrently and charge it exactly once', async () => {
  const b: RequestBatch = { id: `req_process_race_${process.pid}_${Date.now()}`, sandbox_id: `sbx_process_race_${process.pid}`,
    org_id: org, user_id: 'user_process_race', ts: new Date().toISOString().slice(0, 13) + ':00:00.000Z',
    from: 0, quantity: 5, unit: 7, rows_enabled: true, accumulators: true, enforced: true };
  const results = await Promise.all([child(b), child(b)]);
  expect(results.sort()).toEqual([0, 5]);
  expect(await settleRequestBucket(b)).toBe(0);
  const [r] = await pg!`SELECT
    (SELECT COALESCE(sum(quantity),0)::bigint FROM billing_events WHERE sandbox_id = ${b.sandbox_id}) AS quantity,
    (SELECT count(*)::int FROM credit_ledger WHERE org_id = ${org} AND metadata->>'sandboxId' = ${b.sandbox_id}) AS ledger,
    (SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}) AS balance,
    (SELECT quantity FROM billing_request_watermarks WHERE id = ${b.id}) AS receipt`;
  expect({ quantity: Number(r.quantity), ledger: Number(r.ledger), balance: Number(r.balance), receipt: Number(r.receipt) })
    .toEqual({ quantity: 5, ledger: 1, balance: 999_965, receipt: 5 });
});
