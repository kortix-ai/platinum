// Integration tests for the promo-code redemption engine, against a REAL
// Postgres. Exercises the whole transactional contract described at the top of
// promotions.ts:
//   1. SELECT the promotion FOR UPDATE  (serializes the cap race)
//   2. validate: enabled, in-window (UTC), count < cap
//   3. INSERT the (promotion, org) redemption  (UNIQUE = one-per-org gate)
//   4. applyCreditAdjustment({ tx })            (the grant, on the same tx)
//   5. increment redemption_count
//
// Every code-side failure — unknown code, disabled, expired, not-yet-started,
// exhausted, repeat-by-the-same-org, soft-deleted org — must surface as the
// SAME PromotionUnavailableError (no enumeration oracle) and must move neither
// the org's balance nor the promotion's redemption_count.
//
// Fixtures are hand-inserted billing_promotions rows (there is no factory for
// this table yet); every promotion/org this file creates is torn down in
// afterAll, in FK order: redemptions -> promotions -> cleanupOrg (which itself
// deletes credit_ledger/credit_accounts/org_tombstones/the org). Nothing here
// reads ambient rows — the dev CP shares this database.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import {
  redeemPromotion,
  listOrgRedemptions,
  PromotionUnavailableError,
} from './promotions';

let pg: ReturnType<typeof postgres> | null = null;
const ORGS: string[] = [];
const PROMO_IDS: string[] = [];

const HOUR = 3_600_000;
let codeSeq = 0;
// Unique per call so repeated runs (and a crashed prior run's leftovers) never
// collide with billing_promotions.code_normalized's UNIQUE constraint. Uses
// only the engine's own charset (A-Z0-9-) even though redeemPromotion does not
// itself enforce it — realistic fixtures, not a requirement of the code path.
const uniqCode = (label: string) =>
  `PROMO-${label}-${process.pid}-${Date.now().toString(36).toUpperCase()}-${codeSeq++}`;

async function org(): Promise<string> {
  const id = await makeOrg(pg!);
  ORGS.push(id);
  return id;
}

async function makePromo(opts: {
  code: string;
  creditMicros?: number;
  maxRedemptions?: number;
  redemptionCount?: number;
  enabled?: boolean;
  disabledAt?: Date | null;
  startsAt?: Date;
  endsAt?: Date;
  name?: string;
}): Promise<string> {
  const id = `promo_test_${ulid()}`;
  PROMO_IDS.push(id);
  await pg!`INSERT INTO billing_promotions
      (id, name, code_normalized, credit_micros, starts_at, ends_at,
       max_redemptions, redemption_count, enabled, disabled_at, created_at, updated_at)
    VALUES (${id}, ${opts.name ?? 'test campaign'}, ${opts.code.toUpperCase()},
            ${opts.creditMicros ?? 5_000_000},
            ${opts.startsAt ?? new Date(Date.now() - HOUR)},
            ${opts.endsAt ?? new Date(Date.now() + HOUR)},
            ${opts.maxRedemptions ?? 10},
            ${opts.redemptionCount ?? 0},
            ${opts.enabled ?? true},
            ${opts.disabledAt ?? null},
            now(), now())`;
  return id;
}

const balance = async (orgId: string): Promise<number> => {
  const r = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${orgId}`;
  return r.length ? Number(r[0].balance_micros) : 0;
};

const redemptionCount = async (promoId: string): Promise<number> => {
  const r = await pg!`SELECT redemption_count FROM billing_promotions WHERE id = ${promoId}`;
  return Number(r[0].redemption_count);
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
});

afterAll(async () => {
  if (!pg) return;
  // Redemptions first: they FK to both promotions and orgs (both NO ACTION —
  // the financial-retention rule), so either parent delete 23503s until these
  // are gone.
  if (PROMO_IDS.length) {
    await pg`DELETE FROM billing_promotion_redemptions WHERE promotion_id = ANY(${PROMO_IDS})`;
    await pg`DELETE FROM billing_promotions WHERE id = ANY(${PROMO_IDS})`;
  }
  // cleanupOrg deletes credit_ledger (incl. the promotion grants, which carry
  // this org_id), credit_accounts, org_tombstones, and finally the org itself.
  for (const id of ORGS) await cleanupOrg(pg, id);
  await pg.end();
});

// ── 1. a valid active redemption ─────────────────────────────────────────────

dbTest('a valid active promo grants exactly credit_micros, one ledger row, one redemption, count -> 1', async () => {
  const orgId = await org();
  const code = uniqCode('VALID');
  const promoId = await makePromo({ code, creditMicros: 7_000_000, maxRedemptions: 5 });

  expect(await balance(orgId)).toBe(0);

  const res = await redeemPromotion({ code, orgId, actorUserId: null });

  expect(res.applied).toBe(true);
  expect(res.creditMicros).toBe(7_000_000);
  expect(res.balanceMicros).toBe(7_000_000);
  expect(await balance(orgId)).toBe(7_000_000);

  const idempotencyKey = `promo:${promoId}:org:${orgId}`;
  const ledgerRows = await pg!`
    SELECT type, cash_delta_cents, amount_micros
      FROM credit_ledger WHERE idempotency_key = ${idempotencyKey}`;
  expect(ledgerRows.length).toBe(1);
  expect(ledgerRows[0].type).toBe('promotion');
  expect(ledgerRows[0].cash_delta_cents).toBeNull();
  expect(Number(ledgerRows[0].amount_micros)).toBe(7_000_000);

  const redemptionRows = await pg!`
    SELECT id, ledger_id FROM billing_promotion_redemptions
     WHERE promotion_id = ${promoId} AND org_id = ${orgId}`;
  expect(redemptionRows.length).toBe(1);
  expect(redemptionRows[0].ledger_id).not.toBeNull();

  expect(await redemptionCount(promoId)).toBe(1);
});

// ── 2. one redemption per org ────────────────────────────────────────────────

dbTest('the same org redeeming again (even lowercased) is rejected, balance and count unchanged', async () => {
  const orgId = await org();
  const code = uniqCode('REPEAT');
  const promoId = await makePromo({ code, creditMicros: 3_000_000, maxRedemptions: 5 });

  await redeemPromotion({ code, orgId, actorUserId: null });
  const afterFirst = await balance(orgId);
  const countAfterFirst = await redemptionCount(promoId);
  expect(afterFirst).toBe(3_000_000);
  expect(countAfterFirst).toBe(1);

  await expect(redeemPromotion({ code: code.toLowerCase(), orgId, actorUserId: null }))
    .rejects.toBeInstanceOf(PromotionUnavailableError);

  expect(await balance(orgId)).toBe(afterFirst);
  expect(await redemptionCount(promoId)).toBe(countAfterFirst);

  // Still exactly one redemption row for this (promotion, org) — no duplicate.
  const rows = await pg!`
    SELECT count(*)::int AS n FROM billing_promotion_redemptions
     WHERE promotion_id = ${promoId} AND org_id = ${orgId}`;
  expect(rows[0].n).toBe(1);
});

// ── 3. every unavailable case is the SAME uniform error ─────────────────────

dbTest('an unknown code is rejected', async () => {
  const orgId = await org();
  await expect(redeemPromotion({ code: uniqCode('UNKNOWN-NEVER-INSERTED'), orgId, actorUserId: null }))
    .rejects.toBeInstanceOf(PromotionUnavailableError);
  expect(await balance(orgId)).toBe(0);
});

dbTest('a disabled promo (enabled=false) is rejected', async () => {
  const orgId = await org();
  const code = uniqCode('DISABLED');
  await makePromo({ code, enabled: false });

  await expect(redeemPromotion({ code, orgId, actorUserId: null }))
    .rejects.toBeInstanceOf(PromotionUnavailableError);
  expect(await balance(orgId)).toBe(0);
});

dbTest('a promo with disabledAt set (even if enabled=true) is rejected', async () => {
  const orgId = await org();
  const code = uniqCode('DISABLEDAT');
  await makePromo({ code, enabled: true, disabledAt: new Date() });

  await expect(redeemPromotion({ code, orgId, actorUserId: null }))
    .rejects.toBeInstanceOf(PromotionUnavailableError);
  expect(await balance(orgId)).toBe(0);
});

dbTest('an expired promo (ends_at in the past) is rejected', async () => {
  const orgId = await org();
  const code = uniqCode('EXPIRED');
  await makePromo({
    code,
    startsAt: new Date(Date.now() - 2 * HOUR),
    endsAt: new Date(Date.now() - HOUR),
  });

  await expect(redeemPromotion({ code, orgId, actorUserId: null }))
    .rejects.toBeInstanceOf(PromotionUnavailableError);
  expect(await balance(orgId)).toBe(0);
});

dbTest('a not-yet-started promo (starts_at in the future) is rejected', async () => {
  const orgId = await org();
  const code = uniqCode('SCHEDULED');
  await makePromo({
    code,
    startsAt: new Date(Date.now() + HOUR),
    endsAt: new Date(Date.now() + 2 * HOUR),
  });

  await expect(redeemPromotion({ code, orgId, actorUserId: null }))
    .rejects.toBeInstanceOf(PromotionUnavailableError);
  expect(await balance(orgId)).toBe(0);
});

dbTest('an exhausted promo (redemption_count == max_redemptions) is rejected', async () => {
  const orgId = await org();
  const code = uniqCode('EXHAUSTED');
  const promoId = await makePromo({ code, maxRedemptions: 3, redemptionCount: 3 });

  await expect(redeemPromotion({ code, orgId, actorUserId: null }))
    .rejects.toBeInstanceOf(PromotionUnavailableError);
  expect(await balance(orgId)).toBe(0);
  expect(await redemptionCount(promoId)).toBe(3);
});

// ── 4. concurrency: the FOR UPDATE cap lock ──────────────────────────────────

dbTest('CONCURRENCY: two different orgs racing for the last slot — exactly one wins', async () => {
  // Run it a few times: a race that only sometimes locks correctly is still a bug.
  for (let attempt = 0; attempt < 5; attempt++) {
    const orgA = await org();
    const orgB = await org();
    const code = uniqCode(`RACE${attempt}`);
    const promoId = await makePromo({ code, creditMicros: 2_000_000, maxRedemptions: 1 });

    // Genuinely fired together via Promise.all — each leg is wrapped so a
    // rejection from one doesn't short-circuit the other's result.
    const [outcomeA, outcomeB] = await Promise.all([
      redeemPromotion({ code, orgId: orgA, actorUserId: null }).then(
        (r) => ({ ok: true as const, r }),
        (e) => ({ ok: false as const, e }),
      ),
      redeemPromotion({ code, orgId: orgB, actorUserId: null }).then(
        (r) => ({ ok: true as const, r }),
        (e) => ({ ok: false as const, e }),
      ),
    ]);

    const winners = [outcomeA, outcomeB].filter((o) => o.ok);
    const losers = [outcomeA, outcomeB].filter((o) => !o.ok);
    expect(winners.length, `attempt ${attempt}: expected exactly one winner`).toBe(1);
    expect(losers.length).toBe(1);
    expect((losers[0] as { ok: false; e: unknown }).e).toBeInstanceOf(PromotionUnavailableError);

    expect(await redemptionCount(promoId), `attempt ${attempt}: count must land at exactly 1`).toBe(1);

    const balA = await balance(orgA);
    const balB = await balance(orgB);
    const moved = [balA, balB].filter((b) => b === 2_000_000);
    const untouched = [balA, balB].filter((b) => b === 0);
    expect(moved.length, `attempt ${attempt}: exactly one org's balance should move`).toBe(1);
    expect(untouched.length).toBe(1);

    // And only ONE redemption row exists for this promo — the loser never
    // wrote one (its INSERT never runs; it fails the status check first).
    const rows = await pg!`
      SELECT count(*)::int AS n FROM billing_promotion_redemptions WHERE promotion_id = ${promoId}`;
    expect(rows[0].n).toBe(1);
  }
});

// ── 5. a soft-deleted org cannot redeem ──────────────────────────────────────

dbTest('a soft-deleted org (has an org_tombstones row) redeeming a valid code is rejected', async () => {
  const orgId = await org();
  const code = uniqCode('TOMBSTONE');
  const promoId = await makePromo({ code, maxRedemptions: 5 });
  await pg!`INSERT INTO org_tombstones (org_id, name, deleted_at, reason)
            VALUES (${orgId}, 'test tombstone', now(), 'promo-test soft-delete')`;

  await expect(redeemPromotion({ code, orgId, actorUserId: null }))
    .rejects.toBeInstanceOf(PromotionUnavailableError);
  expect(await balance(orgId)).toBe(0);
  expect(await redemptionCount(promoId)).toBe(0);
});

// ── 6. listOrgRedemptions ────────────────────────────────────────────────────

dbTest('listOrgRedemptions returns the redemption with its code and campaign name', async () => {
  const orgId = await org();
  const code = uniqCode('LIST');
  await makePromo({ code, creditMicros: 4_000_000, maxRedemptions: 5, name: 'Test Campaign Alpha' });

  await redeemPromotion({ code, orgId, actorUserId: null });
  const rows = await listOrgRedemptions(orgId);

  expect(rows.length).toBe(1);
  expect(rows[0].code).toBe(code.toUpperCase());
  expect(rows[0].campaign_name).toBe('Test Campaign Alpha');
  expect(rows[0].amount_usd).toBe(4);
});

// ── 7. admin edits racing a redemption ───────────────────────────────────────

dbTest('a cap edit that read the campaign before a redemption committed cannot drop the cap below it', async () => {
  const { Hono } = await import('hono');
  const { promotionsAdminRoute } = await import('./api/promotionsAdmin');
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'admin', userId: null }); await next(); });
  app.route('/', promotionsAdminRoute);
  const promoId = await makePromo({ code: uniqCode('CAPRACE'), maxRedemptions: 10 });

  // Five redemptions are mid-commit (row locked, count not yet visible) when the
  // admin lowers the cap to 2, which looks legal against the count it can see.
  let patch!: Promise<Response>;
  await pg!.begin(async (tx) => {
    await tx`SELECT 1 FROM billing_promotions WHERE id = ${promoId} FOR UPDATE`;
    await tx`UPDATE billing_promotions SET redemption_count = 5 WHERE id = ${promoId}`;
    patch = Promise.resolve(app.request(`/${promoId}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ max_redemptions: 2 }),
    }));
    await Bun.sleep(150);
  });
  const res = await patch;

  expect(res.status).toBe(400);
  const [row] = await pg!`SELECT max_redemptions, redemption_count FROM billing_promotions WHERE id = ${promoId}`;
  expect(Number(row.max_redemptions)).toBe(10);
  expect(Number(row.redemption_count)).toBe(5);
});
