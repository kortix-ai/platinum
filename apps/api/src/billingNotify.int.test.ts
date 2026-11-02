// Balance notifications against the REAL database — the dedup table is the whole
// mechanism, so the policy tests in billingNotify.test.ts are not enough on their
// own: the claim is an atomic conditional upsert, and its behaviour lives in
// Postgres, not in JS.
//
// What's proven here:
//   - a crossing notifies exactly once, and the row records the balance
//   - repeat sweeps at the same balance send NOTHING (no 60s spam)
//   - recovery re-arms (cleared_at) and a SECOND crossing mails again
//   - low → exhausted notifies exhausted without clearing low
//   - an org with NO credit_accounts row is treated as $0 and notified, when an
//     owner has a verified address; a fresh unverified signup is not mailed
//   - an org enforcement isn't live for is never notified AND never claimed
//     (so it still gets its first mail on the day enforcement reaches it)
//   - a throwing delivery hook cannot escape into the billing loop
//
// Enforcement is injected, never flipped in app_config: this suite runs against
// the shared dev database and must not turn real money enforcement on.
//
// Run: `bun test src/billingNotify.int.test.ts`
import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { sweepBalanceNotifications, type BalanceNotification } from './billingNotify';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';        // has a credit_accounts row
let ORG_NOACCT = ''; // deliberately has NO credit_accounts row; its owner is verified
let ORG_UNVERIFIED = ''; // no credit_accounts row and an unverified owner: a fresh email signup
const users: string[] = [];

// Capture deliveries instead of mailing. Awaited by the sweep because the hook is
// supplied (see SweepDeps.notify), so assertions are deterministic.
let sent: BalanceNotification[] = [];
const capture = async (n: BalanceNotification) => { sent.push(n); };
const sweep = (only: string[], enforced = true) =>
  sweepBalanceNotifications({ only, enforcedFor: async () => enforced, notify: capture });

const setBalance = async (orgId: string, usd: number, negativeSince: Date | null = null) => {
  await pg!`INSERT INTO credit_accounts (org_id, balance_micros, negative_since, updated_at)
            VALUES (${orgId}, ${Math.round(usd * 1_000_000)}, ${negativeSince}, now())
            ON CONFLICT (org_id) DO UPDATE SET balance_micros = ${Math.round(usd * 1_000_000)},
                                               negative_since = ${negativeSince}, updated_at = now()`;
};
const notifRows = async (orgId: string) =>
  pg!`SELECT kind, balance_at_notify, cleared_at, notified_at FROM billing_notifications
       WHERE org_id = ${orgId} ORDER BY kind`;
const rowFor = async (orgId: string, kind: string) => {
  const rows = await pg!`SELECT * FROM billing_notifications WHERE org_id = ${orgId} AND kind = ${kind}`;
  return rows[0] ?? null;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  ORG_NOACCT = await makeOrg(pg);
  ORG_UNVERIFIED = await makeOrg(pg);
  const owner = async (org: string, verified: boolean) => {
    const id = `usr_notify_${org}`;
    users.push(id);
    await pg!`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
              VALUES (${id}, 'owner', ${`${id}@notify.test`}, ${verified}, now(), now())`;
    await pg!`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
              VALUES (${`mem_${org}`}, ${org}, ${id}, 'owner', now())`;
  };
  await owner(ORG_NOACCT, true);
  await owner(ORG_UNVERIFIED, false);
});

afterAll(async () => {
  if (!pg) return;
  // Financial tables are NO ACTION on org_id (they ARE the accounting record), so
  // children must go first or the org delete fails — cleanupOrg does it in FK order.
  for (const org of [ORG_NOACCT, ORG_UNVERIFIED]) await pg`DELETE FROM bauth_member WHERE organization_id = ${org}`;
  for (const org of [ORG, ORG_NOACCT, ORG_UNVERIFIED]) await cleanupOrg(pg, org);
  for (const u of users) await pg`DELETE FROM bauth_user WHERE id = ${u}`;
  await pg.end();
});

beforeEach(() => { sent = []; });

dbTest('first crossing below the warn threshold notifies once and records the balance', async () => {
  await pg!`DELETE FROM billing_notifications WHERE org_id = ${ORG}`;
  await setBalance(ORG, 3);                              // $3 < the $5 default warn

  const r1 = await sweep([ORG]);
  expect(r1.disabled).toBe(false);
  expect(r1.candidates).toBe(1);
  expect(r1.notified).toBe(1);
  expect(sent.map((s) => s.kind)).toEqual(['balance_low']);
  expect(sent[0].balanceMicros).toBe(3_000_000);

  const row = await rowFor(ORG, 'balance_low');
  expect(Number(row.balance_at_notify)).toBe(3_000_000);
  expect(row.cleared_at).toBeNull();                     // active == "already told them"
});

dbTest('repeat sweeps while still low send NOTHING (this is the anti-spam guarantee)', async () => {
  for (const bal of [3, 2.5, 0.01]) {
    sent = [];
    await setBalance(ORG, bal);
    const r = await sweep([ORG]);
    expect(r.candidates).toBe(1);       // still examined every cycle...
    expect(r.notified).toBe(0);         // ...but never re-notified
    expect(sent).toEqual([]);
  }
  expect((await notifRows(ORG)).length).toBe(1);
});

dbTest('recovery re-arms the row, and a SECOND crossing mails again', async () => {
  await setBalance(ORG, 30);
  const rec = await sweep([ORG]);
  expect(rec.cleared).toBe(1);
  expect(rec.notified).toBe(0);
  expect(sent).toEqual([]);
  const cleared = await rowFor(ORG, 'balance_low');
  expect(cleared.cleared_at).not.toBeNull();

  // Recovery is idempotent — a second healthy sweep clears nothing further.
  sent = [];
  expect((await sweep([ORG])).cleared).toBe(0);

  // Second crossing.
  sent = [];
  await setBalance(ORG, 2);
  const again = await sweep([ORG]);
  expect(again.notified).toBe(1);
  expect(sent.map((s) => s.kind)).toEqual(['balance_low']);
  const rearmed = await rowFor(ORG, 'balance_low');
  expect(rearmed.cleared_at).toBeNull();                  // active again
  expect(Number(rearmed.balance_at_notify)).toBe(2_000_000);
  // Still exactly one row per (org, kind) — the PK, not an append log.
  expect((await notifRows(ORG)).length).toBe(1);
});

dbTest('low → exhausted notifies exhausted and does NOT clear the low row', async () => {
  const negSince = new Date(Date.now() - 30 * 60_000);   // negative for 30 min
  await setBalance(ORG, -1.5, negSince);
  const r = await sweep([ORG]);
  expect(r.notified).toBe(1);
  expect(r.cleared).toBe(0);                             // getting worse is not a recovery
  expect(sent.map((s) => s.kind)).toEqual(['credits_exhausted']);
  // negative_since travels with the notification so the mail can print the
  // grace deadline instead of a vague "soon".
  expect(sent[0].negativeSince?.getTime()).toBe(negSince.getTime());

  const rows = await notifRows(ORG);
  expect(rows.map((r: any) => r.kind)).toEqual(['balance_low', 'credits_exhausted']);
  const lowRow = rows.find((r: any) => r.kind === 'balance_low');
  expect(lowRow).toBeTruthy();
  expect(lowRow!.cleared_at).toBeNull();      // still ACTIVE: this was not a recovery

  // Sitting exhausted sends nothing further.
  sent = [];
  expect((await sweep([ORG])).notified).toBe(0);
});

dbTest('a partial top-up back into the low band clears exhausted but does not re-mail low', async () => {
  await setBalance(ORG, 3, null);
  const r = await sweep([ORG]);
  expect(r.cleared).toBe(1);                             // credits_exhausted re-armed
  expect(r.notified).toBe(0);                            // low row is still active
  expect(sent).toEqual([]);
  expect((await rowFor(ORG, 'credits_exhausted')).cleared_at).not.toBeNull();
  expect((await rowFor(ORG, 'balance_low')).cleared_at).toBeNull();
});

dbTest('an org with NO credit_accounts row reads as $0 and is notified as exhausted', async () => {
  const rows = await pg!`SELECT 1 FROM credit_accounts WHERE org_id = ${ORG_NOACCT}`;
  expect(rows.length).toBe(0);                           // precondition: truly no row

  const r = await sweep([ORG_NOACCT]);
  expect(r.candidates).toBe(1);
  expect(r.notified).toBe(1);
  expect(sent.map((s) => s.kind)).toEqual(['credits_exhausted']);
  expect(sent[0].balanceMicros).toBe(0);
  expect(sent[0].negativeSince).toBeNull();              // no clock: nothing ever debited
});

dbTest('a fresh signup with no credit and an unverified owner is not mailed', async () => {
  // Its trial waits for verification, so "credits exhausted" minutes after
  // signing up would go to an address nobody has shown is theirs.
  const r = await sweep([ORG_UNVERIFIED]);
  expect(r.candidates).toBe(0);
  expect(sent).toEqual([]);
  expect((await notifRows(ORG_UNVERIFIED)).length).toBe(0);
});

dbTest('an org enforcement is not live for is never notified AND never claimed', async () => {
  await pg!`DELETE FROM billing_notifications WHERE org_id = ${ORG}`;
  await setBalance(ORG, 1);

  const r = await sweep([ORG], /* enforced */ false);
  expect(r.candidates).toBe(1);
  expect(r.notified).toBe(0);
  expect(r.skippedNotEnforced).toBe(1);
  expect(sent).toEqual([]);
  // Crucially NO row: a claim here would burn the org's one notification while
  // it was still exempt, and it would then stay silent on the day enforcement
  // actually reached it.
  expect((await notifRows(ORG)).length).toBe(0);

  // Enforcement arrives → the mail goes out.
  const r2 = await sweep([ORG], true);
  expect(r2.notified).toBe(1);
});

dbTest('a throwing delivery hook is contained: counted, logged, never propagated', async () => {
  await pg!`DELETE FROM billing_notifications WHERE org_id = ${ORG}`;
  await setBalance(ORG, 1);
  const r = await sweepBalanceNotifications({
    only: [ORG],
    enforcedFor: async () => true,
    notify: async () => { throw new Error('mail provider exploded'); },
  });
  expect(r.errors).toBe(1);
  // The claim stands (no second claim, no duplicate webhook), but the notice is
  // recorded as NOT delivered.
  const row = await rowFor(ORG, 'balance_low');
  expect(row.cleared_at).toBeNull();
  expect(row.delivered_at).toBeNull();
});

// A failed send used to be the only attempt: the claim committed first, so the
// next healthy sweep saw an active row and sent nothing, ever.
dbTest('a failed send is retried by a later sweep, once, and never after it is delivered', async () => {
  await pg!`DELETE FROM billing_notifications WHERE org_id = ${ORG}`;
  await setBalance(ORG, 1);
  let attempts = 0;
  const failing = await sweepBalanceNotifications({
    only: [ORG], enforcedFor: async () => true,
    notify: async () => { attempts++; throw new Error('mail provider unavailable'); },
  });
  expect(failing.notified).toBe(1);
  expect(attempts).toBe(1);

  // Inside the backoff: nothing yet.
  expect((await sweep([ORG])).retried).toBe(0);
  expect(sent).toEqual([]);

  // Past it: the healthy sweep delivers the notice it owes, and records it.
  await pg!`UPDATE billing_notifications
               SET notified_at = notified_at - interval '6 minutes',
                   delivery_attempted_at = delivery_attempted_at - interval '6 minutes'
             WHERE org_id = ${ORG}`;
  const healthy = await sweep([ORG]);
  expect(healthy.retried).toBe(1);
  expect(healthy.notified).toBe(0);
  expect(sent.map((s) => s.kind)).toEqual(['balance_low']);
  expect((await rowFor(ORG, 'balance_low')).delivered_at).not.toBeNull();

  // Delivered is final, however long ago it was.
  sent = [];
  await pg!`UPDATE billing_notifications SET delivery_attempted_at = now() - interval '2 hours' WHERE org_id = ${ORG}`;
  expect((await sweep([ORG])).retried).toBe(0);
  expect(sent).toEqual([]);
});

dbTest('the global flag gates the sweep when no enforcement predicate is injected', async () => {
  // flags.billing_enforced defaults to false and this suite never writes it, so a
  // production-shaped call must do nothing at all.
  const r = await sweepBalanceNotifications({ only: [ORG] });
  expect(r.disabled).toBe(true);
  expect(r.candidates).toBe(0);
  expect(r.notified).toBe(0);
});

dbTest('an explicit-but-empty scope matches nothing (never the whole fleet)', async () => {
  const r = await sweepBalanceNotifications({ only: [], enforcedFor: async () => true, notify: capture });
  expect(r.candidates).toBe(0);
  expect(sent).toEqual([]);
});

dbTest('a scoped sweep leaves other orgs untouched', async () => {
  await pg!`DELETE FROM billing_notifications WHERE org_id = ${ORG_NOACCT}`;
  await setBalance(ORG, 1);
  const r = await sweep([ORG]);
  expect(r.candidates).toBe(1);
  expect((await notifRows(ORG_NOACCT)).length).toBe(0);
});
