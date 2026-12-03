// ISP mode's leader work (ispPool.ts says what ISP mode is):
//
//   billIspClaims        every claimed hour, charged to the org that held the IP (global leader)
//   releaseIdleIspClaims claims unused for ISP_IDLE_RELEASE_DAYS, and claims whose profile is gone (global leader)
//   releaseDeadBrowserIspClaims  a browser's own claim whose browser here is deleted or failed (region leader)
//   reserveIspIps        limits.org_overrides[orgId].ispReserved, kept on pool rows (global leader)
//   syncIspPool          the pool rows in step with the provider, and the optional top-up (global leader)
//
// The global leader only ever runs in the home region (leader.ts globalLeader), where `db` IS
// the global database. That is what lets billIspClaims move a claim's cursor (global) and write
// its billing_events and settlement outbox rows (the home region's own) in one transaction.

import { ulid } from 'ulid';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal } from './db/global';
import { billingSinks, cfgJson, cfgNumber, configLoaded, K } from './config';
import { shipKeys } from './billingSettlementShip';
import { debitScope, meterPrice, recordCharge } from './meterCharge';
import { captureMessage } from './observability';
import { configuredIspProviders, ispCapability, ispZoneEnvProblem, type IspIp } from './residentialProxy';
import { ispIdleReleaseDays, ispReuseCooldownDays, OWNER_RELEASES, releaseIspClaim, type IspReleaseReason } from './ispPool';

type Exec = { execute: (q: any) => Promise<any> };
const ids = (xs: readonly string[]) => sql`(SELECT jsonb_array_elements_text(${JSON.stringify(xs)}::jsonb))`;
const ISO_HOUR = `'YYYY-MM-DD"T"HH24:MI:SS"Z"'`;

// ── billing ─────────────────────────────────────────────────────────────────

/**
 * Charge every claimed hour not yet charged. An hour counts once the claim holds the IP at any
 * moment in it (claimed 10:20 and released 10:40 is one hour; 10:20 to 12:05 is three), at
 * pricing.isp_ip_month_micros per IP-month: quantity in hours, size class isp_ip_hours, whose
 * divisor is 730 (usageSource.ts). The claim holds the IP whether or not a browser runs, so
 * every hour of the claim is billed. A released claim is charged up to its last hour and then
 * never read again.
 *
 * THE REST. A claim its owner ended (OWNER_RELEASES: the owner's release, the profile or the
 * browser deleted) goes on being charged, hour by hour, while its IP actually rests away from
 * every other org: one completed hour at a time, until the cooldown ends, the hour any later
 * claim of the IP begins, or the IP is retired (no one can take it) or reserved for that org (it
 * rests away from no one). So resting an IP costs what holding it does, and nothing more: the
 * org that takes its IP straight back pays for that new claim's hours only, never twice
 * (claimIspIp starts the new claim's cursor after the hours already charged on the IP), and a
 * create-use-delete loop on one IP pays one charge per hour the IP was held or resting. A
 * release the org did not decide (idle, retired, a browser that failed to start) rests the IP
 * without a charge. A claim given back before any grant has its cursor moved past its last hour
 * by the give-back (ispPool.ts releaseIspClaim) and is never charged.
 *
 * Exactly once: the settlement key is the claim and the hours it covers, billing_events ignores
 * a key it has, and the cursor (billed_through) moves in the same transaction as the charge.
 * With billing.mode disabled the cursor moves and nothing is charged, as egress does: hours
 * held while metering was off are never billed later.
 */
export async function billIspClaims(opts: { limit?: number } = {}): Promise<{ charged: number; hours: number; failed: number }> {
  const out = { charged: 0, hours: 0, failed: 0 };
  if (!configLoaded()) return out;
  const sinks = billingSinks();
  const limit = Math.max(1, Math.min(10_000, Math.trunc(opts.limit ?? 2000)));
  const end = billEnd();
  // Only claims that can still owe: open, released recently enough to be resting, or with held
  // hours not yet charged. The rest of the history is never read again.
  const due = await dbGlobal.execute(sql`
    SELECT c.id, c.org_id FROM isp_claims c JOIN isp_pool_ips p ON p.id = c.ip_id
     WHERE (c.released_at IS NULL
            OR c.released_at > now() - make_interval(days => ${ispReuseCooldownDays() + 1})
            OR c.billed_through < date_trunc('hour', c.released_at) + interval '1 hour')
       AND c.billed_through < ${end}
     ORDER BY c.billed_through
     LIMIT ${limit}`) as Array<{ id: string; org_id: string }>;
  if (!due.length) return out;
  const enforced = sinks.metering ? await debitScope(due.map((d) => d.org_id), 'isp-billing') : () => false;
  const price = meterPrice(K.ISP_IP_PRICE);
  for (const d of due) {
    try {
      const r = await dbGlobal.transaction(async (tx) => {
        const [c] = await tx.execute(sql`
          SELECT c.id, c.org_id, c.profile_id, c.browser_id, p.ip, p.country,
                 to_char(c.billed_through AT TIME ZONE 'UTC', ${sql.raw(ISO_HOUR)}) AS from_iso,
                 to_char((${end}) AT TIME ZONE 'UTC', ${sql.raw(ISO_HOUR)}) AS to_iso,
                 (EXTRACT(EPOCH FROM (${end}) - c.billed_through) / 3600)::int AS hours
            FROM isp_claims c JOIN isp_pool_ips p ON p.id = c.ip_id
           WHERE c.id = ${d.id}
           FOR UPDATE OF c`) as any[];
        if (!c || !(Number(c.hours) > 0)) return { keys: [] as string[], hours: 0 };
        await tx.execute(sql`UPDATE isp_claims SET billed_through = ${c.to_iso}::timestamptz WHERE id = ${c.id}`);
        if (!sinks.metering) return { keys: [] as string[], hours: 0 };
        const keys = await recordCharge(tx, {
          key: `isp_ip:${c.id}:${c.from_iso}:${c.to_iso}`,
          meter: 'isp_ip', kind: 'isp_ip', eventType: 'browser.isp_ip', sizeClass: 'isp_ip_hours',
          orgId: String(c.org_id), userId: null, sandboxId: null,
          quantity: Number(c.hours), unitPriceMicros: price, ts: new Date(),
          metadata: { ip: c.ip, country: c.country, claim_id: c.id, profile_id: c.profile_id, browser_id: c.browser_id, from: c.from_iso, to: c.to_iso },
        }, { enforced: enforced(String(c.org_id)), accumulators: sinks.accumulators });
        return { keys, hours: Number(c.hours) };
      });
      if (r.keys.length) await shipKeys(r.keys);
      if (r.hours > 0) { out.charged++; out.hours += r.hours; }
    } catch (e) {
      out.failed++;
      console.warn(`[isp-billing] claim ${d.id} failed (retried next pass): ${(e as Error)?.message ?? e}`);
    }
  }
  return out;
}

/** The hour a claim (alias c, its pool row alias p) is charged up to, exclusive: the end of its
 *  last held hour (an open claim: the end of the current hour), and for an owner's release the
 *  rest after it, through the last COMPLETED hour that the IP rests (see billIspClaims). */
function billEnd() {
  const owner = sql.raw(OWNER_RELEASES.map((r) => `'${r}'`).join(','));
  const heldEnd = sql`(date_trunc('hour', c.released_at) + interval '1 hour')`;
  return sql`(CASE
    WHEN c.released_at IS NULL THEN date_trunc('hour', now()) + interval '1 hour'
    WHEN c.release_reason IN (${owner}) AND p.state <> 'retired' AND p.reserved_org_id IS DISTINCT FROM c.org_id
      THEN GREATEST(${heldEnd}, LEAST(
        date_trunc('hour', now()),
        date_trunc('hour', c.released_at + make_interval(days => ${ispReuseCooldownDays()})),
        COALESCE((SELECT date_trunc('hour', min(n.claimed_at)) FROM isp_claims n
                   WHERE n.ip_id = c.ip_id AND n.id <> c.id AND n.claimed_at >= c.released_at
                     -- NULL-safe: an open claim (no reason, no grant yet) holds the IP and stops the rest.
                     AND (n.release_reason IS DISTINCT FROM 'create_refused' OR n.granted_at IS NOT NULL)),
                 'infinity'::timestamptz)))
    ELSE ${heldEnd} END)`;
}

// ── release ─────────────────────────────────────────────────────────────────

async function releaseAll(rows: Array<{ id: string }>, reason: IspReleaseReason): Promise<number> {
  let n = 0;
  for (const r of rows) if (await releaseIspClaim(String(r.id), reason).catch(() => null)) n++;
  return n;
}

/** Claims no browser used for ISP_IDLE_RELEASE_DAYS, and profile claims whose profile is gone
 *  (its delete releases it; this catches a release that failed after the delete). */
export async function releaseIdleIspClaims(): Promise<{ idle: number; orphaned: number }> {
  const idle = await dbGlobal.execute(sql`
    SELECT id FROM isp_claims
     WHERE released_at IS NULL AND last_used_at < now() - make_interval(days => ${ispIdleReleaseDays()})
     ORDER BY last_used_at LIMIT 500`) as Array<{ id: string }>;
  const orphaned = await dbGlobal.execute(sql`
    SELECT c.id FROM isp_claims c
     WHERE c.released_at IS NULL AND c.profile_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM browser_profiles p WHERE p.id = c.profile_id AND p.org_id = c.org_id)
     LIMIT 500`) as Array<{ id: string }>;
  return { idle: await releaseAll(idle, 'idle'), orphaned: await releaseAll(orphaned, 'profile_deleted') };
}

/**
 * A browser's own claim (no profile) whose browser is in THIS region's browsers table and is
 * deleted, failed, or was left starting by a crashed create. Its delete releases it; this
 * catches a release that failed. A claim whose browser this region has never seen is another
 * region's to judge. Claims younger than 15 minutes are left alone: their create may still run.
 * A deleted browser's claim is released as browser_deleted (the owner's decision: its rest is
 * charged); a failed or never-started one as browser_failed (only its held hours are charged).
 */
export async function releaseDeadBrowserIspClaims(): Promise<number> {
  const open = await dbGlobal.execute(sql`
    SELECT id, org_id, browser_id FROM isp_claims
     WHERE released_at IS NULL AND browser_id IS NOT NULL AND claimed_at < now() - interval '15 minutes'
     LIMIT 1000`) as Array<{ id: string; org_id: string; browser_id: string }>;
  if (!open.length) return 0;
  const dead = new Map((await db.execute(sql`
    SELECT id, org_id, deleted_at IS NOT NULL AS deleted FROM browsers
     WHERE id IN ${ids(open.map((c) => c.browser_id))}
       AND (deleted_at IS NOT NULL OR failed_at IS NOT NULL
            OR (ready_at IS NULL AND created_at < now() - interval '15 minutes'))`) as any[])
    .map((b) => [`${b.id}\u0000${b.org_id}`, b.deleted === true] as const));
  const gone = open.filter((c) => dead.has(`${c.browser_id}\u0000${c.org_id}`));
  const deleted = gone.filter((c) => dead.get(`${c.browser_id}\u0000${c.org_id}`));
  const failed = gone.filter((c) => !dead.get(`${c.browser_id}\u0000${c.org_id}`));
  return (await releaseAll(deleted, 'browser_deleted')) + (await releaseAll(failed, 'browser_failed'));
}

// ── reservations ────────────────────────────────────────────────────────────

/** limits.org_overrides[orgId].ispReserved as (org, country, count) triples. */
export function ispReservations(): Array<{ orgId: string; country: string; count: number }> {
  let map: Record<string, { ispReserved?: unknown }> = {};
  try { map = cfgJson<Record<string, { ispReserved?: unknown }>>(K.ORG_OVERRIDES) || {}; } catch { return []; }
  const out: Array<{ orgId: string; country: string; count: number }> = [];
  for (const [orgId, o] of Object.entries(map)) {
    const r = o?.ispReserved;
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    for (const [country, n] of Object.entries(r as Record<string, unknown>)) {
      if (/^[a-z]{2}$/.test(country) && Number.isSafeInteger(n) && (n as number) > 0) out.push({ orgId, country, count: n as number });
    }
  }
  return out;
}

/**
 * Keep each operator reservation on the pool: `count` IPs of `country` that only `orgId` may
 * claim, held or not. A shortfall takes the org's own claimed IPs first, then available IPs
 * this org may claim now (its own, never-held, or rested past the cooldown); an IP another org
 * holds is never reserved away from it. A surplus, or a reservation the operator removed, is
 * given back, unheld IPs first. The reservation itself is not billed: only claimed hours are.
 */
export async function reserveIspIps(wanted = ispReservations()): Promise<{ reserved: number; unreserved: number }> {
  const out = { reserved: 0, unreserved: 0 };
  const want = new Map(wanted.map((w) => [`${w.orgId}\u0000${w.country}`, w]));
  await dbGlobal.transaction(async (tx) => {
    const rows = await tx.execute(sql`
      SELECT p.id, p.reserved_org_id, p.country, (c.org_id IS NOT NULL) AS held
        FROM isp_pool_ips p LEFT JOIN isp_claims c ON c.ip_id = p.id AND c.released_at IS NULL
       WHERE p.reserved_org_id IS NOT NULL
       ORDER BY held, p.id
       FOR UPDATE OF p`) as Array<{ id: string; reserved_org_id: string; country: string; held: boolean }>;
    const have = new Map<string, string[]>();
    for (const r of rows) {
      const k = `${r.reserved_org_id}\u0000${r.country}`;
      have.set(k, [...(have.get(k) ?? []), r.id]);
    }
    const giveBack: string[] = [];
    const kept = new Map<string, number>();
    for (const [k, list] of have) {
      // `list` is unheld first, so a surplus gives back unheld IPs before held ones.
      const surplus = Math.max(0, list.length - (want.get(k)?.count ?? 0));
      giveBack.push(...list.slice(0, surplus));
      kept.set(k, list.length - surplus);
    }
    if (giveBack.length) {
      await tx.execute(sql`UPDATE isp_pool_ips SET reserved_org_id = NULL, updated_at = now() WHERE id IN ${ids(giveBack)}`);
      out.unreserved += giveBack.length;
    }
    for (const [k, w] of want) {
      const short = w.count - (kept.get(k) ?? 0);
      if (short <= 0) continue;
      const picked = await tx.execute(sql`
        SELECT p.id FROM isp_pool_ips p LEFT JOIN isp_claims c ON c.ip_id = p.id AND c.released_at IS NULL
         WHERE p.country = ${w.country} AND p.reserved_org_id IS NULL AND p.state <> 'retired'
           AND (c.org_id = ${w.orgId}
                OR (c.org_id IS NULL AND (p.last_org_id = ${w.orgId} OR p.released_at IS NULL
                    OR p.released_at <= now() - make_interval(days => ${ispReuseCooldownDays()}))))
         ORDER BY (c.org_id IS NOT NULL) DESC, (p.last_org_id IS NOT DISTINCT FROM ${w.orgId}) DESC, p.released_at ASC NULLS FIRST, p.id
         LIMIT ${short}
         FOR UPDATE OF p SKIP LOCKED`) as Array<{ id: string }>;
      if (!picked.length) continue;
      await tx.execute(sql`UPDATE isp_pool_ips SET reserved_org_id = ${w.orgId}, updated_at = now() WHERE id IN ${ids(picked.map((p) => p.id))}`);
      out.reserved += picked.length;
    }
  });
  return out;
}

// ── the pool against the provider ───────────────────────────────────────────

/** ISP_AUTO_TOPUP=1 lets the leader buy IPs; off by default, because it spends money. */
export const ispAutoTopUp = (): boolean => /^(1|true|on|yes)$/i.test((process.env.ISP_AUTO_TOPUP ?? '').trim());
/** ISP_POOL_MAX_PER_COUNTRY: the top-up never grows one country's pool past this. */
export const ispPoolMaxPerCountry = (): number => {
  const v = Number((process.env.ISP_POOL_MAX_PER_COUNTRY ?? '').trim());
  return Number.isSafeInteger(v) && v >= 0 ? v : 50;
};
/** ISP_TOPUP_BATCH: IPs one top-up buys (Bright Data sells no single-IP order). */
export const ispTopUpBatch = (): number => {
  const v = Number((process.env.ISP_TOPUP_BATCH ?? '').trim());
  return Number.isSafeInteger(v) && v > 0 ? v : 5;
};

/** Insert the IPs the pool does not have yet. An IP it has keeps its country: the country it was
 *  bought for, or the one first listed for it. A provider re-geolocating an IP (Bright Data's
 *  `maxmind`) never moves it between countries, which would move a claim's country under a
 *  profile and change the count the top-up reads. An IP with no country yet is not inserted
 *  (it is still listed, so nothing retires it). A retired IP listed again is available again. */
async function upsertIps(ex: Exec, provider: string, zone: string, ips: IspIp[]): Promise<number> {
  const rows = ips.filter((i) => i.country).map((i) => ({ id: `isp_${ulid()}`, provider, ip: i.ip, country: i.country, zone }));
  if (!rows.length) return 0;
  const ins = await ex.execute(sql`
    INSERT INTO isp_pool_ips (id, provider, ip, country, zone, state)
    SELECT id, provider, ip, country, zone, 'available'
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(id text, provider text, ip text, country text, zone text)
    ON CONFLICT (provider, ip) DO UPDATE
      SET zone = EXCLUDED.zone,
          state = CASE WHEN isp_pool_ips.state = 'retired' THEN 'available' ELSE isp_pool_ips.state END,
          updated_at = now()
    RETURNING (xmax = 0) AS inserted`) as Array<{ inserted: boolean }>;
  return ins.filter((r) => r.inserted).length;
}

/** An IP younger than this is never retired for being missing from the zone's list: a fresh
 *  purchase can take a while to list (and to get a geolocation). */
const RETIRE_MIN_AGE_HOURS = 24;

/**
 * One provider's zone against its pool rows: new IPs are added available, IPs the zone no
 * longer lists are retired and any claim on them released (the next create of that profile
 * claims another). A provider that lists no IPs at all while rows exist retires nothing: an
 * empty answer is likelier a fault than a zone emptied. An IP pooled less than
 * RETIRE_MIN_AGE_HOURS ago is never retired.
 * With ISP_AUTO_TOPUP=1, a country with no IP available at all (resting IPs count as available:
 * they come back without a purchase) may buy (topUp).
 */
export async function syncIspPool(f: typeof fetch = fetch): Promise<{ provider: string; listed: number; added: number; retired: number; bought: number }[]> {
  const out: { provider: string; listed: number; added: number; retired: number; bought: number }[] = [];
  for (const provider of configuredIspProviders()) {
    const cap = ispCapability(provider)!;
    if (!cap.apiConfigured()) continue;
    const zone = cap.zone();
    const listed = await cap.listIps(f);
    const r = { provider, listed: listed.length, added: 0, retired: 0, bought: 0 };
    r.added = await upsertIps(dbGlobal, provider, zone, listed);
    const known = await dbGlobal.execute(sql`
      SELECT id, ip, created_at < now() - make_interval(hours => ${RETIRE_MIN_AGE_HOURS}) AS old
        FROM isp_pool_ips WHERE provider = ${provider} AND zone = ${zone} AND state <> 'retired'`) as Array<{ id: string; ip: string; old: boolean }>;
    const keep = new Set(listed.map((i) => i.ip));
    const gone = known.filter((k) => !keep.has(k.ip) && k.old === true);
    if (gone.length && listed.length === 0) {
      console.warn(`[isp-sync] ${provider} zone ${zone} listed no IPs while ${known.length} are pooled; retiring nothing`);
    } else if (gone.length) {
      await dbGlobal.execute(sql`UPDATE isp_pool_ips SET state = 'retired', updated_at = now() WHERE id IN ${ids(gone.map((g) => g.id))}`);
      const held = await dbGlobal.execute(sql`
        SELECT id FROM isp_claims WHERE released_at IS NULL AND ip_id IN ${ids(gone.map((g) => g.id))}`) as Array<{ id: string }>;
      await releaseAll(held, 'retired');
      r.retired = gone.length;
    }
    if (ispAutoTopUp()) r.bought = await topUp(provider, zone, f);
    out.push(r);
  }
  return out;
}

/** isp.monthly_purchase_max_ips. */
export const ispMonthlyPurchaseMax = (): number => {
  try { return Math.max(0, Math.trunc(cfgNumber(K.ISP_MONTHLY_PURCHASE_MAX))); } catch { return 10; }
};

/** IPs asked of any provider this UTC month (isp_purchases), whatever they answered. */
async function askedThisMonth(): Promise<number> {
  const [r] = await dbGlobal.execute(sql`
    SELECT COALESCE(SUM(requested), 0)::int AS n FROM isp_purchases
     WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`) as Array<{ n: number }>;
  return Number(r?.n ?? 0);
}

/**
 * Buy IPs for the countries of this zone that have none available, under four limits:
 *   - ONE AT A TIME. A transaction-scoped advisory lock (held across the provider call) makes
 *     the leader's sync and an admin's POST /internal/admin/isp/sync, or two nodes, take turns;
 *     each reads the pool after the other's purchase landed, so they buy once, not twice.
 *     POST /zone/ips has no idempotency key, so nothing else would stop a double purchase.
 *   - A COUNTRY WITH ANY IP AVAILABLE BUYS NOTHING. Available counts IPs resting in their
 *     cooldown: one org claiming and releasing in a loop must not drive purchases.
 *   - ISP_POOL_MAX_PER_COUNTRY against the PROVIDER's count (countIps), when it gives one, not
 *     only the pool rows: rows can be missing, or sit under another country.
 *   - isp.monthly_purchase_max_ips over every purchase this month (isp_purchases). Each purchase
 *     is recorded before the provider is called and counts as asked even if no answer comes
 *     back, so a lost answer cannot hide a purchase from the budget. At the budget it pages.
 * Bought IPs are pooled under the country asked for.
 */
async function topUp(provider: string, zone: string, f: typeof fetch): Promise<number> {
  return dbGlobal.transaction(async (lock) => {
    await lock.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('isp-topup', 0))`);
    const cap = ispCapability(provider)!;
    const max = ispPoolMaxPerCountry();
    const per = await dbGlobal.execute(sql`
      SELECT country, count(*)::int AS total,
             count(*) FILTER (WHERE state = 'available' AND reserved_org_id IS NULL)::int AS available
        FROM isp_pool_ips WHERE provider = ${provider} AND zone = ${zone} AND state <> 'retired'
       GROUP BY country`) as Array<{ country: string; total: number; available: number }>;
    const short = per.filter((c) => c.available === 0);
    if (!short.length) return 0;
    let counted: Record<string, number> | null = null;
    try { counted = await cap.countIps(f); } catch (e) {
      console.warn(`[isp-sync] ${provider} per-country count failed, using the pool rows: ${(e as Error)?.message ?? e}`);
    }
    let bought = 0;
    for (const c of short) {
      const total = Math.max(c.total, counted?.[c.country] ?? 0);
      const want = Math.min(ispTopUpBatch(), max - total);
      if (want <= 0) {
        captureMessage(`isp: the ${c.country.toUpperCase()} ISP pool is full (${total} of ISP_POOL_MAX_PER_COUNTRY=${max}) and has no IP available; raise the cap or buy by hand`,
          'error', { alertKey: `isp.pool_capped.${c.country}` });
        continue;
      }
      const budget = ispMonthlyPurchaseMax();
      const asked = await askedThisMonth();
      const n = Math.min(want, budget - asked);
      if (n <= 0) {
        captureMessage(`isp: ${asked} ISP IPs were bought this month, at isp.monthly_purchase_max_ips (${budget}); ${c.country.toUpperCase()} has none available and nothing more is bought`,
          'error', { alertKey: 'isp.purchase_budget_reached' });
        break;
      }
      const id = `ispbuy_${ulid()}`;
      await dbGlobal.execute(sql`
        INSERT INTO isp_purchases (id, provider, zone, country, requested) VALUES (${id}, ${provider}, ${zone}, ${c.country}, ${n})`);
      try {
        const fresh = await cap.addIps(c.country, n, f);
        await dbGlobal.execute(sql`
          UPDATE isp_purchases SET status = 'bought', bought = ${fresh.length}, ips = ${JSON.stringify(fresh)}::jsonb, answered_at = now()
           WHERE id = ${id}`);
        bought += await upsertIps(dbGlobal, provider, zone, fresh.map((ip) => ({ ip, country: c.country })));
        console.log(`[isp-sync] bought ${fresh.length} ${c.country} ISP IPs from ${provider} (purchase ${id})`);
      } catch (e) {
        const why = (e as Error)?.message ?? String(e);
        await dbGlobal.execute(sql`UPDATE isp_purchases SET status = 'failed', error = ${why.slice(0, 500)}, answered_at = now() WHERE id = ${id}`)
          .catch(() => {});
        captureMessage(`isp: buying ${n} ${c.country.toUpperCase()} ISP IPs from ${provider} failed: ${why}`,
          'error', { alertKey: `isp.topup_failed.${c.country}` });
      }
    }
    return bought;
  });
}

/** Page once per process when BRIGHTDATA_ISP_ZONE is set but refused for this environment
 *  (residentialProxy.ts ispZoneEnvProblem): ISP mode is then off here. */
let zoneChecked = false;
export function checkIspZoneEnv(page: (msg: string) => void = (m) => captureMessage(m, 'error', { alertKey: 'isp.zone_env_mismatch' })): string | null {
  const zone = (process.env.BRIGHTDATA_ISP_ZONE ?? '').trim();
  if (!zone) return null;
  const problem = ispZoneEnvProblem(zone);
  if (problem && !zoneChecked) {
    zoneChecked = true;
    const msg = `isp: BRIGHTDATA_ISP_ZONE=${zone} is refused here: ${problem}. One ISP zone per environment (OPS.md 6c); ISP mode is off until it is fixed`;
    console.error(`[isp] ${msg}`);
    page(msg);
  }
  return problem;
}

// ── the loops ───────────────────────────────────────────────────────────────

const BILL_EVERY_MS = 5 * 60_000;
const SYNC_EVERY_MS = 15 * 60_000;
let started = false;

/**
 * Start ISP mode's leader work. Billing, idle release and reservations run on the global leader
 * every 5 minutes; the pool sync every 15. The dead-browser release runs on each region's
 * leader, since browsers are regional. Each pass checks its leadership when it fires. Nothing
 * here queries anything while the pool is empty and no provider is configured, beyond one
 * cheap read of the claims table.
 */
export function startIspSweeps(isGlobalLeader: () => boolean, isRegionLeader: () => boolean): void {
  if (started) return;
  started = true;
  checkIspZoneEnv();
  const pass = async () => {
    if (isGlobalLeader()) {
      await billIspClaims().catch((e) => console.warn(`[isp-billing] pass failed: ${(e as Error)?.message ?? e}`));
      await releaseIdleIspClaims().catch((e) => console.warn(`[isp] idle release failed: ${(e as Error)?.message ?? e}`));
      await reserveIspIps().catch((e) => console.warn(`[isp] reservations failed: ${(e as Error)?.message ?? e}`));
    }
    if (isRegionLeader()) {
      await releaseDeadBrowserIspClaims().catch((e) => console.warn(`[isp] dead-browser release failed: ${(e as Error)?.message ?? e}`));
    }
  };
  const sync = async () => {
    if (!isGlobalLeader() || !configuredIspProviders().length) return;
    await syncIspPool().catch((e) => {
      console.warn(`[isp-sync] failed: ${(e as Error)?.message ?? e}`);
      captureMessage(`isp: the ISP pool sync failed: ${(e as Error)?.message ?? e}`, 'warning', { alertKey: 'isp.sync_failed' });
    });
  };
  for (const [fn, ms] of [[pass, BILL_EVERY_MS], [sync, SYNC_EVERY_MS]] as const) {
    const t = setInterval(() => { void fn(); }, ms);
    if (typeof t === 'object' && t !== null && 'unref' in t) (t as any).unref();
  }
}
