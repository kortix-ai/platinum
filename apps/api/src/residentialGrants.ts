// Which sandboxes on a host get the residential proxy URL right now
// (POST /internal/hosts/:id/residential-proxy, residentialProxy.ts), from which
// provider, and which orgs may ask for it at all.

import { createHash } from 'node:crypto';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { storedPolicy } from './api/network';
import { creditGateBlockReason } from './billingGate';
import { refuseWhen } from './db/pipeline';
import { cfgBool, cfgJson, K } from './config';
import { residentialHealth } from './residentialHealth';
import { residentialBudget } from './residentialBudget';
import {
  chooseResidentialProvider, configuredResidentialProviders, ResidentialProxyBudgetExhausted, ResidentialProxyUnavailable, ResidentialTargetingUnsupported,
  residentialProviderUrl, residentialProxyConfigured, residentialSessionKey,
  type ResidentialProviderDecision, type ResidentialRefusalCode,
} from './residentialProxy';
import { hasTargeting, providerTargetingProblem, targetedSessionKey, targetOf, type ResidentialTarget } from './residentialTargeting';

/** A grant's targeting: a bare country (the older callers), or the session's whole target. */
const asTarget = (t: string | null | ResidentialTarget): ResidentialTarget => (typeof t === 'object' && t !== null ? t : { country: t });
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * A saved profile's residential session for one target: its key (org, profile, country), re-keyed
 * by the targeting when it has a state, city, ASN or the mobile pool (residentialTargeting.ts
 * targetedSessionKey; unchanged without, so every untargeted profile keeps its exit).
 *
 * MERGE RULE with #4034 (fold D; it keeps one exit record per profile and country,
 * browsers/exitSession.ts profileExitStateKey): that record must be per TARGET too, or a targeted
 * browser rotating its exit moves the profile's untargeted exit, and two cities push each other.
 * Its key becomes EXIT_SESSION_STATE_PREFIX + profileSessionKeyFor({ orgId, profileId }, target),
 * which for a country alone is exactly its EXIT_SESSION_STATE_PREFIX + residentialSessionKey('',
 * { country, profile }) today; and its grant key composes as
 * targetedSessionKey(residentialSessionKey(r.id, { country, profile, session }), target, sha256).
 */
export function profileSessionKeyFor(profile: { orgId: string; profileId: string }, target: ResidentialTarget): string {
  return targetedSessionKey(residentialSessionKey('', { country: target.country, profile }), target, sha256);
}

/** The session key a grant asks its provider with: the session's own (residentialSessionKey),
 *  re-keyed by its targeting when it has a state, city, ASN or the mobile pool
 *  (residentialTargeting.ts targetedSessionKey; unchanged without). A profile's is
 *  profileSessionKeyFor. */
export function grantSessionKey(r: { id: string; orgId: string; metadata: unknown }, target: ResidentialTarget): string {
  // The session's own number rides on the key: a managed browser whose exit is outside what it asked
  // for (its country, ASN, or with strict_target its state or city) is moved to the next exit of the
  // session (browsers/exitSession.ts), and a profile's browsers start on the number its record has.
  return targetedSessionKey(
    residentialSessionKey(r.id, { country: target.country, profile: browserProfileOf(r), session: residentialSessionOf(r) }), target, sha256);
}

/** residential.targeting_enabled: a NEW request may ask for a state, city, ASN or the mobile pool.
 *  Off by default, and until every control-plane node runs a release that builds grants with the
 *  targeting (config.ts says why). One org's limits.org_overrides[orgId].residentialTargeting,
 *  when it is a boolean, decides for that org alone: an operator tries it on a test org (the giga
 *  check does) without turning it on for every org. A lookup error reads as off. */
export function residentialTargetingEnabled(orgId?: string | null): boolean {
  if (orgId) {
    try {
      const v = (cfgJson<Record<string, { residentialTargeting?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.residentialTargeting;
      if (typeof v === 'boolean') return v;
    } catch { /* the deployment's flag decides */ }
  }
  try { return cfgBool(K.RESIDENTIAL_TARGETING_ENABLED); } catch { return false; }
}

/** The refusal (400 residential_targeting_unsupported) for a policy whose residential proxy asks
 *  for targeting (a state, city, ASN or network "mobile") while targeting is off for the org;
 *  null otherwise. */
export function residentialTargetingOff(res: unknown, orgId: string | null): ResidentialTargetingUnsupported | null {
  if (!res || typeof res !== 'object' || !hasTargeting(targetOf(res as Record<string, unknown>)) || residentialTargetingEnabled(orgId)) return null;
  return new ResidentialTargetingUnsupported('residential_proxy: targeting beyond the country (state, city, asn, network "mobile") is switched off on this deployment (residential.targeting_enabled)');
}

/** A credential is configured AND flags.residential_proxy_enabled is on. */
export function residentialProxyEnabled(): boolean {
  if (!residentialProxyConfigured()) return false;
  try { return cfgBool(K.RESIDENTIAL_PROXY); } catch { return true; }
}

// WHY A POSITIVE BALANCE IS NOT ENOUGH. Every signup gets a trial credit, and
// the proxy egresses through Platinum's own residential provider account. With
// the balance as the only test, a stranger could sign up and spend the trial on
// credential stuffing or scraping from residential IPs that are billed to, and
// reported against, that account. So the proxy asks for money the org has
// actually paid: credit_ledger.cash_delta_cents, which only Stripe purchases
// and auto top-ups set (credits.ts CASH_LEDGER_TYPES), and which refunds and
// lost chargebacks subtract. Trial, milestone, promotion and admin grants leave
// it NULL, so none of them count. An org whose payments were all refunded is
// back to zero and loses the proxy again.
//
// Internal and postpaid orgs pass without a payment: both are operator-set
// (billingGate.ts) and both already answer for what they spend. An operator can
// also decide per org with limits.org_overrides[orgId].residentialProxy: true
// lets an org in before it has paid (an enterprise trial), false refuses one
// that would otherwise pass (the per-org abuse switch). Neither beats
// flags.residential_proxy_enabled, and none of this replaces the credit gate:
// a paid org at $0 is still refused by creditGateBlockReason.
export interface ResidentialPaySignals {
  /** limits.org_overrides[orgId].residentialProxy, when it is a boolean. */
  override: boolean | undefined;
  internal: boolean;
  postpaid: boolean;
  /** Net real cash paid, USD cents: SUM(credit_ledger.cash_delta_cents). */
  cashPaidCents: number;
}

export function residentialPayAllows(s: ResidentialPaySignals): boolean {
  if (s.override !== undefined) return s.override;
  return s.internal || s.postpaid || s.cashPaidCents > 0;
}

/** The org's residentialProxy override; anything but a boolean reads as absent. */
function residentialProxyOverride(orgId: string): boolean | undefined {
  try {
    const v = (cfgJson<Record<string, { residentialProxy?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.residentialProxy;
    return typeof v === 'boolean' ? v : undefined;
  } catch { return undefined; }
}

type Executor = { execute: (q: any) => Promise<any> };

/** The row residentialPayAllows judges when no override decides: the org's internal and postpaid
 *  marks and the cash it has paid (residentialProxyPaidFor, residentialPaidRefusal). */
const paySignalsRow = (orgId: string): SQL => sql`
    SELECT
      COALESCE((SELECT metadata->>'internal' FROM bauth_organization WHERE id = ${orgId} LIMIT 1), '') AS internal,
      COALESCE((SELECT metadata->>'postpaid' FROM bauth_organization WHERE id = ${orgId} LIMIT 1), '') AS postpaid,
      COALESCE((SELECT SUM(cash_delta_cents) FROM credit_ledger
                 WHERE org_id = ${orgId} AND cash_delta_cents IS NOT NULL), 0)::bigint AS cash
  `;

/**
 * residentialProxyPaidFor as a statement that FAILS when it would answer false (db/pipeline.ts
 * refuseWhen), for a transaction that sends its writes and COMMIT behind it in one round trip
 * (warmPool.ts claimPooled with a fast claim): the same row (paySignalsRow), the same rule
 * (residentialPayAllows). Null when the org's override decides: true needs no statement; false
 * must be refused before (residentialOverride says it). A lookup that fails fails the statement,
 * as residentialProxyPaidFor throws.
 */
export function residentialPaidRefusal(orgId: string): SQL | null {
  if (residentialProxyOverride(orgId) !== undefined) return null;
  return sql`SELECT ${refuseWhen(sql`NOT (r.internal = 'true' OR r.postpaid = 'true' OR r.cash > 0)`, sql`'residential_unpaid ' || r.cash::text`)} AS refused FROM (${paySignalsRow(orgId)}) r`;
}

/** The org's residentialProxy override (true, false), or undefined when the rule decides (residentialPayAllows). */
export const residentialOverride = (orgId: string): boolean | undefined => residentialProxyOverride(orgId);

/**
 * May this org use the residential proxy (see above)? One round trip, skipped
 * when an override decides.
 *
 * THROWS on a lookup error, unlike creditGateBlockReason, which fails open.
 * Failing open would hand a residential IP to an org that never paid; failing
 * closed would make residentialGrants leave the sandbox out, which the host
 * reads as a refusal and drops a paying customer's grant over a DB blip. An
 * error is neither: the request 500s, a create or /network can be retried, and
 * the host keeps its cached grant until upstreamCredStale (upstream.go).
 */
export async function residentialProxyPaidFor(orgId: string, ex: Executor = db): Promise<boolean> {
  const override = residentialProxyOverride(orgId);
  if (override !== undefined) return override;
  const rows = await ex.execute(paySignalsRow(orgId)) as any[];
  return residentialPayAllows({
    override,
    internal: rows[0]?.internal === 'true',
    postpaid: rows[0]?.postpaid === 'true',
    cashPaidCents: Number(rows[0]?.cash ?? 0),
  });
}

/**
 * The saved browser profile a browser's sandbox was started from, or null.
 * Read from the reserved metadata the browsers service puts on the create
 * (browsers/service.ts initialize), beside browser_id. Callers cannot set
 * either: the create strips both from caller metadata and adds back only the
 * in-process service's (sandboxes.ts stripReservedMetadata, serviceMetadataOf),
 * and a fork or clone does not carry them (carriedMetadata).
 */
export function browserProfileOf(r: { orgId: string; metadata: unknown }): { orgId: string; profileId: string } | null {
  const m = r.metadata as { browser_id?: unknown; browser_profile_id?: unknown } | null | undefined;
  if (!m || typeof m !== 'object' || typeof m.browser_id !== 'string') return null;
  const profileId = m.browser_profile_id;
  return typeof profileId === 'string' && profileId ? { orgId: r.orgId, profileId } : null;
}

// WHICH PROVIDER. A deployment can list several (RESIDENTIAL_PROXY_PROVIDERS,
// residentialProxy.ts); chooseResidentialProvider picks one per SESSION from
// the provider the session already has, the operator's per-org choice (first
// grant only), and this node's health view (residentialHealth.ts).
//
// ONE RECORD PER SESSION, because one session is one exit IP. A browser started
// from a saved profile shares the profile's session (residentialSessionKey):
// recording the provider per sandbox let two browsers of one profile sit on two
// providers, so two IPs, for as long as both ran, and sent the profile's next
// browser to whichever provider was first that minute rather than to where the
// profile was. So:
//   - a profile's session (org, profile, country, and its state, city, ASN or
//     mobile pool when it has any: grantSessionKey) is recorded in region_state
//     under residential.session.<key>, written with a compare-and-set so two
//     nodes granting two of its browsers at once agree on one provider;
//   - a session of its own (any other sandbox) is recorded on the sandbox row,
//     sandboxes.metadata.residentialProvider (+ residentialProviderMovedAt);
//   - every sandbox row also carries residentialProvider for attribution.
// The sandbox keys are platform keys: callers cannot set them, a fork or clone
// does not carry them, vendor APIs do not echo them. Every record is written
// only when it changes (and a profile's at most daily otherwise, so the prune
// below keeps it), so a grant refresh costs no write. No migration.
//
// region_state is the region's database, so a profile used in two regions has a
// record in each. Each region decides from the same order and override, so they
// differ only after one region failed over on its own (OPS.md 6c).
//
// A SANDBOX THAT PREDATES THIS has no record and was on IPRoyal, the only
// provider there was. Choosing for it afresh would move it (a new IP) whenever
// the order puts another provider first. So a session with no record whose
// sandbox has already sent residential traffic (sandbox_egress_cursor) is
// recorded on IPRoyal, while IPRoyal is configured. A sandbox that never sent a
// byte has no IP to keep and is placed normally.
export const RESIDENTIAL_PROVIDER_KEY = 'residentialProvider';
export const RESIDENTIAL_PROVIDER_MOVED_KEY = 'residentialProviderMovedAt';
const SESSION_STATE_PREFIX = 'residential.session.';
/** A profile's exit session in one country (browsers/exitSession.ts), pruned with the session records. */
export const EXIT_SESSION_STATE_PREFIX = 'residential.exit.';
/** The provider every sandbox that predates the provider list was on. */
const LEGACY_PROVIDER = 'iproyal';
/** A profile session's record is touched this often while in use, and pruned after RECORD_TTL_DAYS idle. */
const RECORD_TOUCH_MS = 24 * 3_600_000;
export const RECORD_TTL_DAYS = 30;

/** Where a session's grants come from, and when it last moved. */
export interface ResidentialSessionRecord {
  provider: string;
  /** Epoch ms of the session's last move from one provider to another; null = never moved. */
  movedAt: number | null;
}

// WHICH EXIT OF THE SESSION. A managed browser checks that its exit is in the
// country it asked for, and asks for another exit when it is not
// (browsers/exitSession.ts). The provider keeps one exit per session key, so
// another exit is another key: sandboxes.metadata.residentialSession is the
// session's number (residentialProxy.ts residentialSessionKey), absent or 0 for
// the first. A platform key like residentialProvider: callers cannot set it, a
// fork or clone does not carry it. A browser started from a profile is created
// with the number the profile's last accepted exit had, so it keeps that exit.
export const RESIDENTIAL_SESSION_KEY = 'residentialSession';
/** The highest session number a row is read with; anything else reads as 0. */
export const MAX_RESIDENTIAL_SESSION = 1_000_000;

/** A sandbox row's session number (0: the session's first exit). */
export function residentialSessionOf(r: { metadata: unknown }): number {
  const v = (r.metadata as Record<string, unknown> | null | undefined)?.[RESIDENTIAL_SESSION_KEY];
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= MAX_RESIDENTIAL_SESSION ? v : 0;
}

/** The provider recorded on a sandbox row, or null. */
export function residentialProviderOf(r: { metadata: unknown }): string | null {
  const v = (r.metadata as Record<string, unknown> | null | undefined)?.[RESIDENTIAL_PROVIDER_KEY];
  return typeof v === 'string' && v ? v : null;
}

/** A sandbox's own session record (its metadata), or null. */
export function sandboxSessionRecord(r: { metadata: unknown }): ResidentialSessionRecord | null {
  const provider = residentialProviderOf(r);
  if (!provider) return null;
  const m = (r.metadata as Record<string, unknown>)[RESIDENTIAL_PROVIDER_MOVED_KEY];
  const movedAt = typeof m === 'number' ? m : typeof m === 'string' ? Date.parse(m) : NaN;
  return { provider, movedAt: Number.isFinite(movedAt) ? movedAt : null };
}

/** limits.org_overrides[orgId].residentialProvider: the provider an operator puts
 *  this org's NEW sessions on. A name that is not configured here is ignored (the
 *  normal order applies); anything but a string reads as absent. */
export function residentialProviderOverride(orgId: string): string | null {
  try {
    const v = (cfgJson<Record<string, { residentialProvider?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.residentialProvider;
    return typeof v === 'string' && v ? v.toLowerCase() : null;
  } catch { return null; }
}

/** residential.failover_past_cap: an exhausted provider is failed over like a down one. */
export function residentialFailoverPastCap(): boolean {
  try { return cfgBool(K.RESIDENTIAL_FAILOVER_PAST_CAP); } catch { return false; }
}

/** What a grant reads of a node's health (residentialHealth.ts ResidentialHealth).
 *  A bare function is `healthy`, with down = not healthy and nothing exhausted. */
export interface ResidentialHealthView {
  healthy: (name: string) => boolean;
  down?: (name: string) => boolean;
  exhausted?: (name: string) => boolean;
}
type HealthArg = ResidentialHealthView | ((name: string) => boolean);
const viewOf = (h: HealthArg): ResidentialHealthView => (typeof h === 'function' ? { healthy: h } : h);

// THE EXIT RACE (browsers/exitRace.ts, flags.browser_exit_race). A managed-proxy
// browser with no profile may be given the fastest of a few sessions instead of
// its sandbox's own: the browsers service races them at the start of the create
// and the sandbox records the winner, sandboxes.metadata.residentialExitKey, which
// every grant of the sandbox then uses (residentialGrantKey). While the race runs
// the sandbox carries residentialExitRaceUntil (epoch ms, set by the create on the
// service channel), and a grant of it waits for the winner until then, at most
// EXIT_RACE_GRANT_WAIT_MS, so the host never caches the sandbox's own session
// first and moves its exit later. A grant that stops waiting closes the race
// (closeExitRaces): a winner that comes after it is refused (recordExitRace), so
// the exit a sandbox got is the one it keeps. Both are platform keys: callers
// cannot set them, a fork or clone does not carry them (sandboxes.ts).
export const RESIDENTIAL_EXIT_KEY = 'residentialExitKey';
export const RESIDENTIAL_EXIT_RACE_KEY = 'residentialExitRaceUntil';
const EXIT_KEY_SHAPE = /^[0-9a-f]{16}$/;
/** The longest a grant waits for a race, whatever the race's own deadline says. */
export const EXIT_RACE_GRANT_WAIT_MS = 4_500;
const EXIT_RACE_POLL_MS = 40;

/** The race winner recorded on a sandbox row, or null. Never for a browser from a saved
 *  profile: the profile's session is its exit (residentialSessionKey). */
export function residentialExitKeyOf(r: { orgId: string; metadata: unknown }): string | null {
  const m = r.metadata as Record<string, unknown> | null | undefined;
  const v = m?.[RESIDENTIAL_EXIT_KEY];
  if (typeof v !== 'string' || !EXIT_KEY_SHAPE.test(v) || typeof m?.browser_id !== 'string') return null;
  return browserProfileOf(r) ? null : v;
}

/** A race still open on the row: its deadline (epoch ms), or 0. */
export function exitRaceOpenUntil(r: { orgId: string; metadata: unknown }): number {
  const v = (r.metadata as Record<string, unknown> | null | undefined)?.[RESIDENTIAL_EXIT_RACE_KEY];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) return 0;
  return residentialExitKeyOf(r) || browserProfileOf(r) ? 0 : v;
}

/** The session key every grant of this sandbox uses: the race winner, else its own (grantSessionKey:
 *  re-keyed by its targeting when it has any). A winner was raced with the same targeting
 *  (exitRaceCandidates), so the grant's URL, built with the target, asks for the very session the
 *  race measured. */
export function residentialGrantKey(r: { id: string; orgId: string; metadata: unknown }, target: string | null | ResidentialTarget): string {
  return residentialExitKeyOf(r) ?? grantSessionKey(r, asTarget(target));
}

/** The provider and proxy URLs a race asks through: the provider a NEW session of this org
 *  gets now (as its first grant would choose it), one URL per candidate key, each with the
 *  session's targeting (a state, city, ASN or the mobile pool), as its grant will carry it. Only a
 *  provider that serves that targeting is a candidate, as for a grant. null when no provider would
 *  grant one. */
export function exitRaceCandidates(
  orgId: string, country: string | null | ResidentialTarget, keys: string[], health: HealthArg = residentialHealth,
): { provider: string; candidates: Array<{ key: string; url: string }> } | null {
  if (!residentialProxyEnabled() || !keys.length) return null;
  const view = viewOf(health);
  const target = asTarget(country);
  const order = configuredResidentialProviders().filter((n) => !providerTargetingProblem(n, target));
  if (!order.length) return null;
  const d = chooseResidentialProvider({
    order, current: null, movedAt: null,
    preferred: residentialProviderOverride(orgId),
    healthy: view.healthy, down: view.down, exhausted: view.exhausted,
    failoverPastCap: residentialFailoverPastCap(),
  });
  if (!d || 'refused' in d) return null;
  return { provider: d.provider, candidates: keys.map((key) => ({ key, url: residentialProviderUrl(d.provider, { key, country: target.country, target }) })) };
}

/**
 * Records a race's outcome on its sandbox: the winner's key and provider (the provider every
 * candidate was asked through, so the first grant keeps it), or with no winner only the race's
 * end. Written only while the race is open and nothing has been recorded: a grant that stopped
 * waiting closed it, and the sandbox keeps the session it was granted. True when written.
 */
export async function recordExitRace(sandboxId: string, won: { key: string; provider: string } | null): Promise<boolean> {
  if (won && !EXIT_KEY_SHAPE.test(won.key)) return false;
  const patch: Record<string, unknown> = won
    ? { [RESIDENTIAL_EXIT_KEY]: won.key, [RESIDENTIAL_PROVIDER_KEY]: won.provider, [RESIDENTIAL_EXIT_RACE_KEY]: 0 }
    : { [RESIDENTIAL_EXIT_RACE_KEY]: 0 };
  try {
    const rows = await db.execute(sql`
      UPDATE sandboxes SET metadata = metadata || ${JSON.stringify(patch)}::jsonb
       WHERE id = ${sandboxId}
         AND jsonb_typeof(metadata->${RESIDENTIAL_EXIT_RACE_KEY}::text) = 'number'
         AND (metadata->>${RESIDENTIAL_EXIT_RACE_KEY}::text)::numeric > 0
         AND NOT (metadata ? ${RESIDENTIAL_EXIT_KEY}::text)
      RETURNING id`);
    return (rows as unknown as unknown[]).length > 0;
  } catch (e) {
    console.warn(`[exit-race] could not record the race of ${sandboxId}: ${(e as Error)?.message ?? e}`);
    return false;
  }
}

/** Closes the races still open on these sandboxes: no winner can be recorded after this. */
async function closeExitRaces(ids: string[]): Promise<void> {
  if (!ids.length) return;
  await db.execute(sql`
    UPDATE sandboxes SET metadata = metadata || ${JSON.stringify({ [RESIDENTIAL_EXIT_RACE_KEY]: 0 })}::jsonb
     WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
       AND jsonb_typeof(metadata->${RESIDENTIAL_EXIT_RACE_KEY}::text) = 'number'
       AND NOT (metadata ? ${RESIDENTIAL_EXIT_KEY}::text)`);
}

/**
 * Waits for the races open on `rows` (exitRaceOpenUntil) to record a winner, until the latest
 * deadline among them but at most EXIT_RACE_GRANT_WAIT_MS, then closes the ones still open.
 * `reread` reads the given rows' current metadata. True when anything was open, so the caller
 * reads its rows again. The seams are for tests.
 */
export async function settleExitRaces(
  rows: Array<{ id: string; orgId: string; metadata: unknown }>,
  reread: (ids: string[]) => Promise<Array<{ id: string; orgId: string; metadata: unknown }>>,
  close: (ids: string[]) => Promise<void> = closeExitRaces,
  now: () => number = Date.now,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<boolean> {
  let open = rows.filter((r) => exitRaceOpenUntil(r) > 0);
  if (!open.length) return false;
  const until = Math.min(Math.max(...open.map(exitRaceOpenUntil)), now() + EXIT_RACE_GRANT_WAIT_MS);
  while (open.length && now() < until) {
    await sleep(EXIT_RACE_POLL_MS);
    open = (await reread(open.map((r) => r.id))).filter((r) => exitRaceOpenUntil(r) > 0);
  }
  if (open.length) await close(open.map((r) => r.id));
  return true;
}

export type ResidentialGrant =
  | { provider: string; url: string; moved: boolean }
  | { refused: ResidentialRefusalCode; provider: string };

/**
 * The provider and proxy URL one granted sandbox gets, given its session's record
 * (`session`; absent: the sandbox's own, from its metadata). A browser started
 * from a saved profile shares that profile's session (residentialProxy.ts
 * residentialSessionKey), anything else has its own.
 */
export function residentialGrantFor(
  r: { id: string; orgId: string; metadata: unknown },
  country: string | null | ResidentialTarget,
  health: HealthArg = residentialHealth,
  session?: ResidentialSessionRecord | null,
  opts: { failoverPastCap?: boolean; now?: number } = {},
): ResidentialGrant {
  const view = viewOf(health);
  const rec = session === undefined ? sandboxSessionRecord(r) : session;
  const target = asTarget(country);
  // Only a provider that can serve the session's targeting is a candidate, for a first grant
  // and for a move alike: a session never fails over to a provider that would drop a filter.
  const configured = configuredResidentialProviders();
  const order = configured.filter((n) => !providerTargetingProblem(n, target));
  if (configured.length && !order.length) return { refused: 'residential_targeting_unsupported', provider: configured[0]! };
  const d: ResidentialProviderDecision | null = chooseResidentialProvider({
    order,
    current: rec?.provider ?? null,
    movedAt: rec?.movedAt ?? null,
    preferred: residentialProviderOverride(r.orgId),
    healthy: view.healthy,
    down: view.down,
    exhausted: view.exhausted,
    failoverPastCap: opts.failoverPastCap ?? residentialFailoverPastCap(),
    now: opts.now,
  });
  if (!d) throw new ResidentialProxyUnavailable();
  if ('refused' in d) return d;
  const key = residentialGrantKey(r, target);
  return { provider: d.provider, moved: d.moved, url: residentialProviderUrl(d.provider, { key, country: target.country, target }) };
}

/** The proxy URL one granted sandbox's first grant gets, every provider healthy. */
export function residentialGrantUrl(r: { id: string; orgId: string; metadata: unknown }, country: string | null | ResidentialTarget): string {
  const g = residentialGrantFor(r, country, () => true, null);
  if ('refused' in g) throw new ResidentialProxyUnavailable();
  return g.url;
}

/** A new residential request while this deployment is at its spend ceiling
 *  (residentialBudget.ts): the error to answer (503), or null. */
export async function residentialBudgetRefusal(): Promise<ResidentialProxyBudgetExhausted | null> {
  return (await residentialBudget.state()).exhausted ? new ResidentialProxyBudgetExhausted() : null;
}

type StoredRecord = ResidentialSessionRecord & { touchedAt: number };

const recordValue = (rec: ResidentialSessionRecord, orgId: string) =>
  JSON.stringify({ provider: rec.provider, movedAt: rec.movedAt == null ? null : new Date(rec.movedAt).toISOString(), orgId });

function parseStored(value: unknown, updatedAt: unknown): StoredRecord | null {
  const v = (typeof value === 'string' ? JSON.parse(value) : value) as { provider?: unknown; movedAt?: unknown } | null;
  if (!v || typeof v.provider !== 'string' || !v.provider) return null;
  const moved = typeof v.movedAt === 'string' ? Date.parse(v.movedAt) : NaN;
  return { provider: v.provider, movedAt: Number.isFinite(moved) ? moved : null, touchedAt: new Date(String(updatedAt)).getTime() || 0 };
}

/** The recorded profile sessions among `keys`, by state key. */
async function readSessionRecords(keys: string[]): Promise<Map<string, StoredRecord>> {
  const out = new Map<string, StoredRecord>();
  if (!keys.length) return out;
  const rows = await db.execute(sql`
    SELECT key, value, updated_at FROM region_state
     WHERE key IN (SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb))`) as unknown as Array<{ key: string; value: unknown; updated_at: unknown }>;
  for (const r of rows) {
    const rec = parseStored(r.value, r.updated_at);
    if (rec) out.set(r.key, rec);
  }
  return out;
}

/**
 * Writes a profile session's record if it is still what this node read
 * (`expected`: the provider read, null when there was no row). Returns the
 * record that holds afterwards: this one, or the one another node wrote first.
 * A failed write is logged and this node's decision stands for this grant.
 */
async function writeSessionRecord(key: string, expected: string | null, rec: ResidentialSessionRecord, orgId: string): Promise<ResidentialSessionRecord> {
  try {
    const won = expected === null
      ? await db.execute(sql`
          INSERT INTO region_state (key, value, updated_by, updated_at)
          VALUES (${key}, ${recordValue(rec, orgId)}::jsonb, 'residential-grants', now())
          ON CONFLICT (key) DO NOTHING RETURNING key`)
      : await db.execute(sql`
          UPDATE region_state SET value = ${recordValue(rec, orgId)}::jsonb, updated_by = 'residential-grants', updated_at = now()
           WHERE key = ${key} AND value->>'provider' = ${expected} RETURNING key`);
    if ((won as unknown as unknown[]).length) return rec;
    return (await readSessionRecords([key])).get(key) ?? rec;
  } catch (e) {
    console.warn(`[residential] could not record provider ${rec.provider} for a profile session: ${(e as Error)?.message ?? e}`);
    return rec;
  }
}

async function touchSessionRecord(key: string): Promise<void> {
  try {
    await db.execute(sql`UPDATE region_state SET updated_at = now() WHERE key = ${key}`);
  } catch { /* the next grant touches it again */ }
}

/** Drops profile-session records no grant has touched for RECORD_TTL_DAYS, and profiles' exit
 *  sessions no browser has used for as long (region leader, billing.ts). */
export async function pruneResidentialSessions(): Promise<void> {
  await db.execute(sql`
    DELETE FROM region_state
     WHERE (key LIKE ${SESSION_STATE_PREFIX + '%'} OR key LIKE ${EXIT_SESSION_STATE_PREFIX + '%'})
       AND updated_at < now() - make_interval(days => ${RECORD_TTL_DAYS})`);
}

/** Records the provider a sandbox's grant now comes from on its row; `movedAt`
 *  when its own session moved. A failed write is logged, not thrown: the grant
 *  is still right, and the next refresh retries. */
async function recordSandboxProvider(sandboxId: string, provider: string, movedAt?: number): Promise<void> {
  const patch: Record<string, unknown> = { [RESIDENTIAL_PROVIDER_KEY]: provider };
  if (movedAt !== undefined) patch[RESIDENTIAL_PROVIDER_MOVED_KEY] = new Date(movedAt).toISOString();
  try {
    await db.execute(sql`
      UPDATE sandboxes SET metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb
       WHERE id = ${sandboxId}`);
  } catch (e) {
    console.warn(`[residential] could not record provider ${provider} on ${sandboxId}: ${(e as Error)?.message ?? e}`);
  }
}

/** Which of `ids` already sent residential traffic: the sandboxes that predate the provider list. */
async function sentResidentialTraffic(ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await db.execute(sql`
    SELECT DISTINCT sandbox_id FROM sandbox_egress_cursor
     WHERE sandbox_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
       AND residential_last_bytes > 0`) as unknown as Array<{ sandbox_id: string }>;
  return new Set(rows.map((r) => r.sandbox_id));
}

/**
 * The proxy URL for each of `sandboxIds` that is placed on `hostId`, has the
 * residential proxy in its policy, and belongs to an org the credit gate lets
 * spend and that has paid (residentialProxyPaidFor). Every other id is left
 * out, which the host reads as a refusal. This is what withdraws a grant made
 * before either answer changed, within the host's re-check interval.
 *
 * Also left out, with the refusal code logged:
 *   - every sandbox, while this deployment is at residential.monthly_cap_gb
 *     (residential_proxy_budget_exhausted, residentialBudget.ts);
 *   - a sandbox whose session's provider is exhausted, unless
 *     residential.failover_past_cap (residential_provider_exhausted).
 * A session whose provider changed (its first grant, or a move) has it recorded.
 */
export async function residentialGrants(
  hostId: string,
  sandboxIds: string[],
  health: HealthArg = residentialHealth,
): Promise<Array<{ sandboxId: string; url: string }>> {
  if (!residentialProxyEnabled() || sandboxIds.length === 0) return [];
  if ((await residentialBudget.state()).exhausted) {
    console.warn(`[residential] host ${hostId}: ${sandboxIds.length} grant(s) refused: residential_proxy_budget_exhausted`);
    return [];
  }
  const read = (ids: string[]) => db.select({ id: sandboxes.id, orgId: sandboxes.orgId, metadata: sandboxes.metadata })
    .from(sandboxes)
    .where(and(inArray(sandboxes.id, ids), eq(sandboxes.hostId, hostId)));
  let rows = await read(sandboxIds);
  // A browser whose exit race is still running gets the winner, never its own session first.
  if (await settleExitRaces(rows, read)) rows = await read(sandboxIds);
  const items: Array<{ r: typeof rows[number]; target: ResidentialTarget; key: string; stateKey: string | null }> = [];
  for (const r of rows) {
    const res = storedPolicy(r)?.residential;
    if (!res || await creditGateBlockReason(r.orgId)) continue;
    if (!await residentialProxyPaidFor(r.orgId)) continue;
    const profile = browserProfileOf(r);
    const target = targetOf(res);
    const key = residentialGrantKey(r, target);
    items.push({ r, target, key, stateKey: profile ? SESSION_STATE_PREFIX + key : null });
  }
  if (!items.length) return [];

  const stored = await readSessionRecords([...new Set(items.map((i) => i.stateKey).filter((k): k is string => !!k))]);
  const recordOf = (i: typeof items[number]): ResidentialSessionRecord | null =>
    (i.stateKey ? stored.get(i.stateKey) : null) ?? sandboxSessionRecord(i.r);
  const legacy = configuredResidentialProviders().includes(LEGACY_PROVIDER)
    ? await sentResidentialTraffic(items.filter((i) => !recordOf(i)).map((i) => i.r.id))
    : new Set<string>();

  const view = viewOf(health);
  const failoverPastCap = residentialFailoverPastCap();
  const now = Date.now();
  const settled = new Map<string, ResidentialSessionRecord>();
  const refused: string[] = [];
  const out: Array<{ sandboxId: string; url: string }> = [];
  for (const i of items) {
    let rec = (i.stateKey ? settled.get(i.stateKey) : undefined) ?? recordOf(i)
      ?? (legacy.has(i.r.id) ? { provider: LEGACY_PROVIDER, movedAt: null } : null);
    let g = residentialGrantFor(i.r, i.target, view, rec, { failoverPastCap, now });
    if (i.stateKey && !settled.has(i.stateKey)) {
      const persisted = stored.get(i.stateKey) ?? null;
      const want: ResidentialSessionRecord = 'refused' in g ? rec! : { provider: g.provider, movedAt: g.moved ? now : rec?.movedAt ?? null };
      if (want && (!persisted || persisted.provider !== want.provider)) {
        const holds = await writeSessionRecord(i.stateKey, persisted?.provider ?? null, want, i.r.orgId);
        if (holds.provider !== want.provider) {
          // Another node recorded this session first: follow it.
          rec = holds;
          g = residentialGrantFor(i.r, i.target, view, holds, { failoverPastCap, now });
        }
      } else if (persisted && now - persisted.touchedAt > RECORD_TOUCH_MS) {
        await touchSessionRecord(i.stateKey);
      }
      if (!('refused' in g)) settled.set(i.stateKey, { provider: g.provider, movedAt: g.moved ? now : rec?.movedAt ?? null });
    }
    if ('refused' in g) { refused.push(`${i.r.id} (${g.provider}: ${g.refused})`); continue; }
    // The row: its attribution, and for a session of its own the session's record too.
    if (g.provider !== residentialProviderOf(i.r)) {
      await recordSandboxProvider(i.r.id, g.provider, !i.stateKey && g.moved ? now : undefined);
    }
    out.push({ sandboxId: i.r.id, url: g.url });
  }
  if (refused.length) console.warn(`[residential] host ${hostId}: grant refused for ${refused.join(', ')}`);
  return out;
}
