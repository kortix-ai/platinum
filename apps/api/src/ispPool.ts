// ISP mode for Platinum Browsers: one static ISP IP per saved profile.
//
// Three network tiers for a browser: `direct` (the host's datacenter address), `isp` (this
// file: a static IP registered to a consumer ISP that stays the same for months), and
// `residential` (the managed proxy: rotating residential exits, sticky at best).
//
// THE POOL. Platinum owns static ISP IPs per country, bought from a provider whose adapter has
// an ISP capability (residentialProxy.ts brightDataIsp). Each is one isp_pool_ips row. The
// leader keeps the rows in step with the provider and may buy more (ispSweep.ts).
//
// THE CLAIM. A browser created with proxy {type: "isp", country} and a profile makes that
// profile claim one free IP of the country (claimIspIp). The claim is one isp_claims row, and
// every later browser from the profile leaves from the same IP; browsers running at once share
// it. A browser without a profile claims an IP for its own life, released when it is deleted.
//
// NEVER TWO ORGS AT ONCE. isp_claims_open_ip_uniq lets an IP have one open claim, whoever
// races: the claim is that index, not a check made before it. A released IP rests for
// ISP_REUSE_COOLDOWN_DAYS (default 14, at least 1: hosts cache a grant for 5 minutes) before
// another org may claim it, so traffic one org sent is not answered to the next; the org that
// held it may claim it again at once.
//
// WHAT KEEPS ONE ORG FROM LOCKING A COUNTRY. A release shuts other orgs out of the IP for the
// cooldown, so a cheap claim-and-release loop could rest a whole country's pool for two weeks
// and, with the top-up on, buy IPs forever. So:
//   - an org holds at most isp.max_claims_per_org_country open claims per country (per-org
//     limits.org_overrides[orgId].ispMaxClaims; a reservation raises it to its count);
//   - a claim given back before it ever carried traffic (a refused create) puts the pool row's
//     released_at and last_org_id back as they were: no cooldown, no charge;
//   - a claim its owner ends goes on being charged, hour by hour, while its IP actually rests
//     away from other orgs, and stops the hour the org takes it back (ispSweep.ts billIspClaims),
//     so resting an IP costs what holding it does, and no hour is charged twice;
//   - an IP resting in its cooldown never makes the top-up buy (ispSweep.ts).
//
// RELEASE. The profile deleted, the owner's DELETE /v1/browsers/profiles/:id/isp-ip, the claim
// unused for ISP_IDLE_RELEASE_DAYS (default 30), the provider no longer listing the IP, or (for
// a browser's own claim) the browser deleted or failed. A browser still running on a released
// claim loses its exit at its next grant, within 5 minutes, and fails closed like any refused
// residential grant: it never falls back to the datacenter address.
//
// TO THE HOST AN ISP IP IS ONE MORE UPSTREAM. The browser's sandbox is made with the
// residential proxy in its policy (the host redirects :80/:443, drops UDP, fails closed) and
// with the claim's id in its reserved metadata (browser_isp_claim, set only by the browsers
// service: sandboxes.ts serviceMetadataOf). residentialGrants.ts hands such a sandbox the URL
// that leaves from the claimed IP (ispGrantUrls) instead of a residential session.
//
// BILLING. Per claimed hour, at pricing.isp_ip_month_micros over 730 hours, and after an owner's
// release per hour the IP rests (ispSweep.ts). The bytes through the IP are egress plus
// pricing.isp_gib_micros per GiB (egressMetering.ts isp_bytes), never the residential charge.
//
// Global tables (db/ownership.ts): every write, and every read a claim or a grant decides on,
// goes through dbGlobal, so a region never decides on a replica that has not caught up.

import { ulid } from 'ulid';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal } from './db/global';
import { isUniqueViolation } from './db/pgErrors';
import { captureMessage } from './observability';
import { cfgJson, cfgNumber, K } from './config';
import { configuredIspProviders, ispProxyUrl } from './residentialProxy';

/** The sandbox metadata key naming the claim a browser's sandbox leaves through. Reserved:
 *  callers cannot set it, a fork or clone does not carry it (sandboxes.ts). */
export const ISP_CLAIM_KEY = 'browser_isp_claim';
export const ISP_CLAIM_ID = /^ispc_[0-9A-HJKMNP-TV-Z]{26}$/;

const COUNTRY = /^[a-z]{2}$/;

function envInt(key: string, dflt: number, min: number, max: number): number {
  const raw = (process.env[key] ?? '').trim();
  const v = Number(raw);
  return raw !== '' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : dflt;
}
/** ISP_IDLE_RELEASE_DAYS: an open claim no browser used for this long is released. */
export const ispIdleReleaseDays = (): number => envInt('ISP_IDLE_RELEASE_DAYS', 30, 1, 3650);
/** ISP_REUSE_COOLDOWN_DAYS: a released IP rests this long before another org may claim it. */
export const ispReuseCooldownDays = (): number => envInt('ISP_REUSE_COOLDOWN_DAYS', 14, 1, 3650);

/** A refusal the caller answers with its own status and code (browsers/isp.ts maps it). */
export class IspRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfterS?: number) { super(message); }
}

/** One open claim, as the browsers service and the reads use it. */
export interface IspHold {
  claimId: string;
  orgId: string;
  ip: string;
  /** ISO 3166-1 alpha-2, lowercase. */
  country: string;
  provider: string;
  profileId: string | null;
  browserId: string | null;
  claimedAt: Date;
  lastUsedAt: Date;
  /** This call made the claim (rather than finding the profile's). */
  fresh: boolean;
}

export type IspReleaseReason = 'profile_deleted' | 'browser_deleted' | 'browser_failed' | 'owner' | 'idle' | 'retired' | 'create_refused';

/** The releases the org itself decides on: each hour the IP then rests is charged (ispSweep.ts billIspClaims). */
export const OWNER_RELEASES: readonly IspReleaseReason[] = ['owner', 'profile_deleted', 'browser_deleted'];

/** isp.max_claims_per_org_country, or the org's ispMaxClaims; never below what an operator reserved for it. */
export function ispMaxClaims(orgId: string, country: string): number {
  let n = 10;
  try { n = cfgNumber(K.ISP_MAX_CLAIMS); } catch { /* the default */ }
  try {
    const o = (cfgJson<Record<string, { ispMaxClaims?: unknown; ispReserved?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId];
    if (Number.isSafeInteger(o?.ispMaxClaims)) n = o!.ispMaxClaims as number;
    const reserved = (o?.ispReserved as Record<string, unknown> | undefined)?.[country];
    if (Number.isSafeInteger(reserved)) n = Math.max(n, reserved as number);
  } catch { /* no overrides */ }
  return Math.max(0, n);
}

type Exec = { execute: (q: any) => Promise<any> };
type Tx = Exec & { transaction: <T>(fn: (tx: Exec) => Promise<T>) => Promise<T> };

const ids = (xs: readonly string[]) => sql`(SELECT jsonb_array_elements_text(${JSON.stringify(xs)}::jsonb))`;

function holdOf(r: any, fresh: boolean): IspHold {
  return {
    claimId: String(r.id), orgId: String(r.org_id), ip: String(r.ip), country: String(r.country), provider: String(r.provider),
    profileId: r.profile_id ?? null, browserId: r.browser_id ?? null,
    claimedAt: new Date(r.claimed_at), lastUsedAt: new Date(r.last_used_at), fresh,
  };
}

const HOLD_COLS = sql`c.id, c.org_id, c.profile_id, c.browser_id, c.claimed_at, c.last_used_at, p.ip, p.country, p.provider`;

/** The open claim of one profile (or of one browser without a profile), or null. */
export async function openIspClaim(orgId: string, holder: { profileId: string } | { browserId: string }, ex: Exec = dbGlobal): Promise<IspHold | null> {
  const by = 'profileId' in holder ? sql`c.profile_id = ${holder.profileId}` : sql`c.browser_id = ${holder.browserId}`;
  const rows = await ex.execute(sql`
    SELECT ${HOLD_COLS} FROM isp_claims c JOIN isp_pool_ips p ON p.id = c.ip_id
     WHERE c.released_at IS NULL AND c.org_id = ${orgId} AND ${by}
     LIMIT 1`) as any[];
  return rows[0] ? holdOf(rows[0], false) : null;
}

// One page per country and hour on each node: an empty pool that stays empty for a day pages
// 24 times, not once per create.
const pagedAt = new Map<string, number>();
function pageExhausted(country: string, orgId: string): void {
  const now = Date.now();
  console.warn(`[isp] no ISP IP free in ${country} for org ${orgId}: pool exhausted`);
  if (now - (pagedAt.get(country) ?? 0) < 3600_000) return;
  pagedAt.set(country, now);
  captureMessage(`isp: the ${country.toUpperCase()} ISP IP pool is exhausted; a browser create was refused with isp_pool_exhausted. `
    + 'Buy IPs in the provider zone (or set ISP_AUTO_TOPUP=1), then POST /internal/admin/isp/sync.', 'error', { alertKey: `isp.pool_exhausted.${country}` });
}

/**
 * Claim one free IP of `country` for a profile, or for one browser when there is no profile.
 * A profile that already holds an IP of that country gets it back (its last use stamped); one
 * that holds an IP of another country is refused (409 isp_country_mismatch): a profile is one
 * machine in one place. No free IP: 503 isp_pool_exhausted, and the operator is paged.
 *
 * A new claim is refused past the org's open claims in the country (ispMaxClaims): 409
 * isp_claim_limit. The count and the claim run under one transaction-scoped advisory lock per
 * org and country, so creates at once cannot all pass it.
 *
 * A profile's existing claim is NOT stamped as used here: a create that is refused afterwards
 * (an org at $0) must not postpone the idle release. Only a grant stamps it (ispGrantUrls).
 * picked_at marks the pick-up, which is what a racing create's give-back reads.
 *
 * Which IP: one reserved for this org first, then one this org held last (it may come back at
 * once, and the profile may get its old address back), then the IP that has rested longest.
 * Another org's IP is free only once it is released and ISP_REUSE_COOLDOWN_DAYS have passed.
 * Two claims racing for one IP, or one profile claiming twice at once: the open-claim unique
 * indexes take one and refuse the other, which looks again.
 */
export async function claimIspIp(
  input: { orgId: string; country: string; profileId?: string | null; browserId: string },
  ex: Tx = dbGlobal as unknown as Tx,
): Promise<IspHold> {
  const country = input.country.trim().toLowerCase();
  if (!COUNTRY.test(country)) throw new IspRefusal(400, 'bad_request', 'proxy.country: an ISO 3166-1 alpha-2 country code, e.g. US');
  const providers = configuredIspProviders();
  if (!providers.length) throw new IspRefusal(400, 'isp_unavailable', 'ISP IPs are not available on this deployment');
  const profileId = input.profileId ?? null;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (profileId) {
      // The profile's IP, marked picked up in the same statement that proves it is still held:
      // a release between the read and the mark makes this look again instead of handing out
      // a released IP. last_used_at is left alone (see above).
      const rows = await ex.execute(sql`
        UPDATE isp_claims c SET picked_at = now()
          FROM isp_pool_ips p
         WHERE p.id = c.ip_id AND c.released_at IS NULL AND c.org_id = ${input.orgId} AND c.profile_id = ${profileId}
        RETURNING ${HOLD_COLS}`) as any[];
      if (rows[0]) {
        const held = holdOf(rows[0], false);
        if (held.country !== country) {
          throw new IspRefusal(409, 'isp_country_mismatch',
            `this profile holds a ${held.country.toUpperCase()} ISP IP (${held.ip}); create with country ${held.country.toUpperCase()}, `
            + 'or release it first with DELETE /v1/browsers/profiles/{id}/isp-ip');
        }
        return held;
      }
    }
    try {
      const made = await ex.transaction(async (tx) => {
        // One org and country at a time: the open-claim count below and the claim are one step.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`isp-claim:${input.orgId}:${country}`}, 0))`);
        const [{ open }] = await tx.execute(sql`
          SELECT count(*)::int AS open FROM isp_claims c JOIN isp_pool_ips p ON p.id = c.ip_id
           WHERE c.released_at IS NULL AND c.org_id = ${input.orgId} AND p.country = ${country}`) as any[];
        const max = ispMaxClaims(input.orgId, country);
        if (Number(open) >= max) {
          throw new IspRefusal(409, 'isp_claim_limit',
            `this organization holds ${open} static ISP IPs in ${country.toUpperCase()}, its limit; release one `
            + '(DELETE /v1/browsers/profiles/{id}/isp-ip, or delete a browser that holds its own), or ask support to raise it');
        }
        const [ip] = await tx.execute(sql`
          SELECT id, ip, provider, country, released_at, last_org_id FROM isp_pool_ips
           WHERE country = ${country} AND state = 'available' AND provider IN ${ids(providers)}
             AND (reserved_org_id IS NULL OR reserved_org_id = ${input.orgId})
             AND (last_org_id = ${input.orgId} OR released_at IS NULL
                  OR released_at <= now() - make_interval(days => ${ispReuseCooldownDays()}))
           ORDER BY (reserved_org_id IS NOT DISTINCT FROM ${input.orgId}) DESC,
                    (last_org_id IS NOT DISTINCT FROM ${input.orgId}) DESC,
                    released_at ASC NULLS FIRST, id
           LIMIT 1
           FOR UPDATE SKIP LOCKED`) as any[];
        if (!ip) return null;
        // The first hour this claim is charged for. An IP this org released, taken back, already
        // had its release hour charged on the claim that ended (and its rest stops where this claim
        // begins, ispSweep.ts billIspClaims): start after it, so no hour is charged twice.
        const firstHour = ip.last_org_id === input.orgId && ip.released_at
          ? sql`GREATEST(date_trunc('hour', now()), date_trunc('hour', ${ip.released_at}::timestamptz) + interval '1 hour')`
          : sql`date_trunc('hour', now())`;
        const [c] = await tx.execute(sql`
          INSERT INTO isp_claims (id, ip_id, org_id, profile_id, browser_id, claimed_at, last_used_at, billed_through,
                                  prev_released_at, prev_last_org_id)
          VALUES (${`ispc_${ulid()}`}, ${ip.id}, ${input.orgId}, ${profileId}, ${profileId ? null : input.browserId},
                  now(), now(), ${firstHour}, ${ip.released_at ?? null}::timestamptz, ${ip.last_org_id ?? null})
          RETURNING id, org_id, profile_id, browser_id, claimed_at, last_used_at`) as any[];
        await tx.execute(sql`
          UPDATE isp_pool_ips SET state = 'claimed', last_org_id = ${input.orgId}, updated_at = now() WHERE id = ${ip.id}`);
        return holdOf({ ...c, ip: ip.ip, country: ip.country, provider: ip.provider }, true);
      });
      if (made) return made;
      pageExhausted(country, input.orgId);
      throw new IspRefusal(503, 'isp_pool_exhausted',
        `no static ISP IP is free in ${country.toUpperCase()} right now; try again later, or use another country or the managed proxy`, 600);
    } catch (e) {
      // Lost a race on one of the open-claim indexes: look again (the profile's claim, or another IP).
      if (isUniqueViolation(e)) continue;
      throw e;
    }
  }
  throw new IspRefusal(503, 'isp_claim_conflict', 'the ISP IP claim kept racing another one; try again', 1);
}

/**
 * Release one open claim: the IP becomes available, resting from now (released_at), and its
 * last org is recorded so that org may claim it again at once. `onlyIfUnused`: release only a
 * claim no other create picked up and no host was granted (picked_at and granted_at null),
 * which is how a create refused before its sandbox existed gives back a claim it made without
 * taking one another create of the same profile has started using meanwhile.
 *
 * A GIVE-BACK ('create_refused') of a claim that never got a grant leaves no trace on the pool:
 * the row's released_at and last_org_id go back to what they were before the claim, so no
 * cooldown starts and the org is not recorded as its last holder, and its hours are marked
 * charged without a charge. Otherwise any refused create would rest an IP for two weeks.
 */
export async function releaseIspClaim(
  claimId: string, reason: IspReleaseReason, opts: { onlyIfUnused?: boolean } = {}, ex: Tx = dbGlobal as unknown as Tx,
): Promise<{ ip: string; country: string } | null> {
  return ex.transaction(async (tx) => {
    const [c] = await tx.execute(sql`
      UPDATE isp_claims SET released_at = now(), release_reason = ${reason}
       WHERE id = ${claimId} AND released_at IS NULL
             ${opts.onlyIfUnused ? sql`AND picked_at IS NULL AND granted_at IS NULL` : sql``}
      RETURNING ip_id, org_id, granted_at, prev_released_at, prev_last_org_id, billed_through`) as any[];
    if (!c) return null;
    const untouched = reason === 'create_refused' && c.granted_at == null;
    if (untouched) {
      await tx.execute(sql`
        UPDATE isp_claims SET billed_through = GREATEST(billed_through, date_trunc('hour', now()) + interval '1 hour')
         WHERE id = ${claimId}`);
      // This claim stopped the rest of the org's claim that ended before it (ispSweep.ts billEnd);
      // given back, it no longer does, and that rest resumes. Hours this claim was already charged
      // for are not charged again there.
      if (c.prev_released_at && c.prev_last_org_id === c.org_id) {
        await tx.execute(sql`
          UPDATE isp_claims SET billed_through = GREATEST(billed_through, ${c.billed_through}::timestamptz)
           WHERE ip_id = ${c.ip_id} AND org_id = ${c.org_id} AND id <> ${claimId}
             AND released_at = ${c.prev_released_at}::timestamptz`);
      }
    }
    const [p] = await tx.execute(untouched
      ? sql`
      UPDATE isp_pool_ips
         SET state = CASE WHEN state = 'retired' THEN 'retired' ELSE 'available' END,
             released_at = ${c.prev_released_at ?? null}::timestamptz, last_org_id = ${c.prev_last_org_id ?? null}, updated_at = now()
       WHERE id = ${c.ip_id}
      RETURNING ip, country`
      : sql`
      UPDATE isp_pool_ips
         SET state = CASE WHEN state = 'retired' THEN 'retired' ELSE 'available' END,
             released_at = now(), last_org_id = ${c.org_id}, updated_at = now()
       WHERE id = ${c.ip_id}
      RETURNING ip, country`) as any[];
    return p ? { ip: String(p.ip), country: String(p.country) } : null;
  });
}

/** Release a profile's IP, if it holds one. */
export async function releaseProfileIsp(orgId: string, profileId: string, reason: IspReleaseReason): Promise<{ ip: string; country: string } | null> {
  const held = await openIspClaim(orgId, { profileId });
  return held ? releaseIspClaim(held.claimId, reason) : null;
}

/** Release the IP a browser without a profile holds, if any. A profile's claim is never touched here. */
export async function releaseBrowserIsp(orgId: string, browserId: string, reason: IspReleaseReason): Promise<{ ip: string; country: string } | null> {
  const held = await openIspClaim(orgId, { browserId });
  return held ? releaseIspClaim(held.claimId, reason) : null;
}

/** What GET /v1/browsers/profiles/:id shows of the profile's IP. Not a secret: the IP is the address sites see. */
export async function profileIspView(orgId: string, profileId: string): Promise<{ ip: string; country: string; claimed_at: string; last_used_at: string } | null> {
  const held = await openIspClaim(orgId, { profileId });
  return held ? {
    ip: held.ip, country: held.country.toUpperCase(),
    claimed_at: held.claimedAt.toISOString(), last_used_at: held.lastUsedAt.toISOString(),
  } : null;
}

/** The claim a sandbox's grant leaves through: its reserved browser_isp_claim, on a browser's sandbox only. */
export function ispClaimOf(r: { metadata: unknown }): string | null {
  const m = r.metadata as Record<string, unknown> | null | undefined;
  if (!m || typeof m !== 'object' || typeof m.browser_id !== 'string') return null;
  const id = m[ISP_CLAIM_KEY];
  return typeof id === 'string' && ISP_CLAIM_ID.test(id) ? id : null;
}

/**
 * The proxy URL for each of these sandboxes' ISP claims, keyed by sandbox id. A sandbox is
 * left out (which the host reads as a refusal, so its connections fail closed) when its claim
 * is released, held by another org than the sandbox's, on a retired IP, or from a provider this
 * deployment no longer configures. Read through dbGlobal, so a release is seen at once; if the
 * home database cannot be reached, the local copy answers, which can only be behind by
 * replication lag, far inside the reuse cooldown.
 * Each claim granted is stamped as used, at most once an hour, and its first grant is recorded
 * (granted_at): a claim that has carried traffic is never given back without a cooldown.
 */
export async function ispGrantUrls(rows: ReadonlyArray<{ id: string; orgId: string; claimId: string }>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!rows.length) return out;
  const want = [...new Set(rows.map((r) => r.claimId))];
  const q = sql`
    SELECT c.id, c.org_id, p.provider, p.ip, p.state FROM isp_claims c JOIN isp_pool_ips p ON p.id = c.ip_id
     WHERE c.released_at IS NULL AND c.id IN ${ids(want)}`;
  let claims: any[];
  try { claims = await dbGlobal.execute(q) as any[]; }
  catch (e) {
    console.warn(`[isp] grant read from the global database failed, reading the local copy: ${(e as Error)?.message ?? e}`);
    claims = await db.execute(q) as any[];
  }
  const byId = new Map(claims.map((c) => [String(c.id), c]));
  const used: string[] = [];
  for (const r of rows) {
    const c = byId.get(r.claimId);
    if (!c || String(c.org_id) !== r.orgId || c.state === 'retired') continue;
    try { out.set(r.id, ispProxyUrl(String(c.provider), String(c.ip))); used.push(r.claimId); }
    catch { /* the provider is not configured here any more: refused, like a released claim */ }
  }
  if (used.length) {
    await dbGlobal.execute(sql`
      UPDATE isp_claims
         SET granted_at = COALESCE(granted_at, now()),
             last_used_at = CASE WHEN last_used_at < now() - interval '1 hour' THEN now() ELSE last_used_at END
       WHERE id IN ${ids([...new Set(used)])} AND released_at IS NULL
         AND (granted_at IS NULL OR last_used_at < now() - interval '1 hour')`)
      .catch((e: unknown) => console.warn(`[isp] could not stamp claims as used: ${(e as Error)?.message ?? e}`));
  }
  return out;
}
