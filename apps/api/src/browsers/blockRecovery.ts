// First-page block recovery (limits.org_overrides[org].browserBlockRecovery, off unless granted).
//
// A managed-proxy browser whose first page a site refuses at the edge used to hand the agent a dead
// page. Measured on Dev, 2026-12-06 (managed US, camouflage, captcha auto; walls.ts): Yelp 0/6 (a
// DataDome 403 on the first request), eBay 0/12 (an Akamai edge 403, "Something went wrong on our
// end"), Reddit 3/6 (the CAPTCHA solved, then the form's post answered 429).
//
// The guest's page agent (guest/captcha-agent.cjs classifyBlock) gives each top document a class from
// its main response (status, server, x-datadome, cf-mitigated, Retry-After) and its DOM (DataDome's
// page parameters and frame), and acts once per site:
//   - the exit itself refused (DataDome t=bv, an Akamai edge 403; DataDome's challenge too, which no
//     solve here can pass on a managed exit): it asks this module for one switch (POST
//     /v1/browser-captcha/recover), drops the old exit's bot-management cookies and loads the page again;
//   - a 429 right after a solve: Retry-After on the same exit, then the page again, once, and no
//     second solve there (the guest alone: nothing is asked here);
//   - Cloudflare's challenge page: the CAPTCHA ladder's, untouched;
//   - Cloudflare's edge refusing the exit outright (only for an org with browserBlockCloudflare): a bare 403 from
//     Cloudflare with no challenge in it (cf-mitigated absent; the page a short line such as "Forbidden", or
//     Cloudflare's own "you have been blocked" page), which no wait, click or solve can pass. Measured on Dev,
//     2026-12-09 (Glassdoor's home, managed US IPRoyal exits, captcha auto with the click, 24 fresh browsers): 18
//     first pages were the challenge (403, cf-mitigated: challenge) and the click passed every one, 2 loaded at once,
//     and 4 were a 9-byte "Forbidden" with no cf-mitigated, from exits that edge refuses (AS22773, answered from IAD),
//     left so for 120 s. It is a switch like the vendors' refusals above, and the page after it may be the challenge:
//     that is not a refusal of the new exit, and the switch's result waits for the challenge's own end.
//
// A switch here is one of two routes:
//   - residential: a new exit in the browser's country with the page's UTC offset (its fingerprint and
//     Chromium keep running as they are) and a new address, raced from the control plane through fresh
//     session keys and checked (CONNECT, TLS, one lookup GET) BEFORE any of the browser's traffic uses
//     it, then written as the sandbox's exit key (residentialGrants.ts RESIDENTIAL_EXIT_KEY, which every
//     grant of the sandbox uses, the exit race's or not) and pushed. Only for the browser's FIRST site
//     (the guest says so: `whole`): a clearance another site gave the old exit is bound to it;
//   - direct: the blocked host alone goes on the datacenter address (the residential bypass), only
//     where the org allows it (browserBlockDirect). The rest of the browser keeps its exit.
// None kept: the browser keeps the exit it had and the page is left as it is.
//
// Memory: the guest reports the page after a switch (POST .../recover/result). Per org and host, the
// route that passed (with the residential exit's session key and provider) or the one that failed is
// kept for ROUTE_TTL_MS (region_state, pruned with the residential session records). The next browser
// of the org that meets the same block takes the remembered route at once: the remembered exit first
// (checked like a raced one), else the other route first after a failure.
//
// Bounds: one switch per site and one 429 wait per site per browser (the guest), and the browser's
// exit moves at most browsers.captcha_max_exit_moves_per_browser (3), counted here in the same counter
// as the CAPTCHA ladder's moves (captcha.ts moveCaptchaExit), a switch tried counting kept or not. A
// race is at most SWITCH_CANDIDATES sessions, each one CONNECT, one TLS handshake and one small GET.
// Billing: nothing new. Residential bytes are metered on the host as ever (a direct host's bytes are
// no longer residential); a solve is billed as ever, and a 429 after one no longer leads to another.
// Never for a browser from a saved profile (its exit is its account's identity), one given saved
// logins, or one in mode "auto" (its own egress ladder, auto.ts): the create does not turn it on.
//
// The exit ladder (limits.org_overrides[org].browserBlockLadder, with browserBlockRecovery; off unless granted).
// Measured on Dev, 2026-12-07 (IPRoyal US exits, same-exit A/B against stock Google Chrome 158 launched plainly in
// the guest): eBay's Akamai edge refused the first request of 10 of 12 fresh exits, stock Chrome's as ours (their
// TLS, HTTP/2 and headers are byte-identical); one switch passes that about one time in six. With the ladder:
//   - the agent may ask for up to RECOVER_LADDER.switches exits for its first site, each after the page was
//     refused again on the one before, and stops once RECOVER_LADDER.budgetMs went to waiting on switches; each
//     ask names its rung (`attempt`) and what is left of that budget (`budget_ms`), and the race of each rung
//     fits in it. A rung's own repeat (the push cut its answer) is still answered with the switch it made;
//   - per org and host (region_state, beside the route memory, keyed by a hash that names neither), the exits
//     that PASSED (session key, provider, address; at most PASSED_KEEP) are raced first, together, for the
//     host's next browsers of the same org within ROUTE_TTL_MS, and the addresses that FAILED (the exit a page
//     was refused on, and each switched-to exit whose page was refused again; at most FAILED_KEEP) are refused
//     at race time for that host for FAILED_TTL_MS. An exit is never remembered across orgs;
//   - a PerimeterX block on the first request (walmart.com answers 307 to /blocked, others 403, with its
//     press-and-hold frame) is a switch too (perimeterx_block), for an org with the ladder.
// Without the grant every answer, record and memory is as it was, byte for byte.
//
// PerimeterX's press-and-hold challenge without the ladder (limits.org_overrides[org].browserBlockPerimeterX, with
// browserBlockRecovery; off unless granted). Measured on Prod us-east, 2026-12-16/17 (the protected-sites bench, managed
// US exits, captcha auto, recovery and browserBlockCloudflare granted, no ladder): the first visit of its PerimeterX site
// failed in 3 of 6 rounds, the challenge left so for 120 s (no wait, click or solve here passes a press-and-hold), each on
// an exit the site refused (two from one /16 of the pool); the second visit, a new browser on another exit, passed in 3-7 s
// 6 of 6. On Dev (the same grants and pool), first visits on exits from that /16 passed 3 of 11 without the grant and 10 of
// 12 with it (each switched once and served in 9.7-12.1 s; 2 were refused again on the new exit). With the grant
// perimeterx_block is one switch, as any refusal of the exit above: the agent knows that page by its markers
// (guest/captcha-agent.cjs blockFacts px and pxConfig), never by the site's name.

import { createHash } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { blockRecoveryCloudflareEnabled, blockRecoveryDirectAllowed, blockRecoveryEnabled, blockRecoveryLadderEnabled, blockRecoveryPerimeterXEnabled, cfgNumber, exitHostingFilterEnabled, K } from '../config';
import { browserResidential, normalizeDomain, platformApiHost, storedPolicy, type NetworkPolicy } from '../api/network';
import { EXIT_SESSION_STATE_PREFIX, browserProfileOf, exitRaceCandidates } from '../residentialGrants';
import { exitRaceSessionKey } from '../residentialProxy';
import { exitTargetRefusal, targetOf } from '../residentialTargeting';
import { EXIT_RACE_LOOKUP_TARGET, raceExits, type ExitAnswer, type ExitMiss } from './exitRace';
import { hostKey, residentialAvailable, setBrowserEgress, type CheckedExit } from './auto';
import { hostingReason } from './exitQuality';
import { RECOVER_LADDER, type CaptchaSettings } from './captchaBody';
import type { ProxyView } from './proxy';

// ── what the agent sends ────────────────────────────────────────────────────

/** The classes a switch is asked for (guest/captcha-agent.cjs classifyBlock). */
export const RECOVER_SIGNALS = ['datadome_banned', 'datadome_challenge', 'datadome_interstitial', 'akamai_edge', 'perimeterx_block', 'cloudflare_block'] as const;
/** Classes only an org with the exit ladder switches for (perimeterx_block also with browserBlockPerimeterX, one switch). */
const LADDER_SIGNALS: ReadonlySet<RecoverSignal> = new Set<RecoverSignal>(['perimeterx_block']);
export type RecoverSignal = (typeof RECOVER_SIGNALS)[number];
const httpUrl = z.string().max(4096).refine((u) => /^https?:\/\/[^\s]+$/.test(u), 'url must be an http(s) URL');
/** POST /v1/browser-captcha/recover. `whole`: the blocked page is the browser's first site. */
export const RecoverBody = z.object({
  url: httpUrl,
  signal: z.enum(RECOVER_SIGNALS),
  status: z.number().int().min(0).max(999).optional(),
  whole: z.boolean(),
  // The exit ladder only (browserBlockLadder): which rung for the host this ask is (1 the first), and how much
  // of the ladder's switching budget is left (the rung's race fits in it).
  attempt: z.number().int().min(1).max(10).optional(),
  budget_ms: z.number().int().min(0).max(RECOVER_LADDER.budgetMs).optional(),
});
/** POST /v1/browser-captcha/recover/result: the page after the switch passed (ok) or was blocked again. */
export const RecoverResultBody = z.object({ url: httpUrl, ok: z.boolean() });

// ── the bounds ──────────────────────────────────────────────────────────────

/** Fresh sessions one residential switch races, and how many start at once (the rest at the hedge). A
 *  fresh US exit has the page's UTC offset about one time in three (Dev 2026-12-05, 20 exits: 7 Eastern,
 *  6 Central, 1 Mountain, 6 Pacific), so six find one ~90% of the time (Mountain ~27%). */
export const SWITCH_CANDIDATES = 6;
const SWITCH_FIRST_WAVE = 3;
const SWITCH_HEDGE_MS = 1_200;
/** The whole race, at most. The page waits for it. */
export const SWITCH_BUDGET_MS = 5_000;
/** A remembered exit is looked at alone first, for at most this long. */
const REMEMBERED_BUDGET_MS = 2_500;
/** Session keys of switches start here (exitRaceSessionKey's index), past the create race's (0-3) and
 *  any it may grow to: a switch never asks for an exit the browser already had. */
const SWITCH_KEY_BASE = 100;
/** How long the route a host passed (or failed) on is remembered for the org. */
export const ROUTE_TTL_MS = 60 * 60_000;
/** The exit ladder's memory per org and host: the exits that passed (newest first) and the addresses that failed. */
export const PASSED_KEEP = 3;
export const FAILED_KEEP = 24;
/** How long an address a host refused is never handed out for that host again. */
export const FAILED_TTL_MS = 60 * 60_000;
/** A rung's race, at least: under this the ladder's budget is spent and no switch is asked. */
const RUNG_MIN_MS = 1_000;
/** Hosts one browser puts on the datacenter address at most (each costs one of its exit moves too). */
const MAX_DIRECT_HOSTS = 8;

// ── the memory ──────────────────────────────────────────────────────────────

export type Route = 'direct' | 'residential';
export type RouteMemory = { route: Route; key?: string; provider?: string; ok: boolean; until: number };
const ROUTE_PREFIX = `${EXIT_SESSION_STATE_PREFIX}route.`;
const KEY_SHAPE = /^[0-9a-f]{16}$/;

/** The region_state key of one org's host: names neither. Pruned with the exit session records
 *  (residentialGrants.ts pruneResidentialSessions), read only while `until` is ahead. */
export function routeStateKey(orgId: string, host: string): string {
  return ROUTE_PREFIX + createHash('sha256').update(`${orgId}\n${host}`).digest('hex').slice(0, 32);
}

/** A stored memory for this org and host, or null (another's, malformed, expired). Pure. */
export function parseRouteMemory(v: unknown, orgId: string, host: string, now: number): RouteMemory | null {
  const o = (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : v) as Record<string, unknown> | null;
  if (!o || o.orgId !== orgId || o.host !== host) return null;
  if (o.route !== 'direct' && o.route !== 'residential') return null;
  if (typeof o.ok !== 'boolean' || typeof o.until !== 'number' || !(o.until > now)) return null;
  const key = typeof o.key === 'string' && KEY_SHAPE.test(o.key) && typeof o.provider === 'string' && o.provider ? { key: o.key, provider: o.provider } : {};
  return { route: o.route, ok: o.ok, until: o.until, ...key };
}

async function readRoute(orgId: string, host: string, now: number): Promise<RouteMemory | null> {
  const rows = await db.execute(sql`SELECT value FROM region_state WHERE key = ${routeStateKey(orgId, host)}`) as unknown as Array<{ value: unknown }>;
  return parseRouteMemory(rows[0]?.value, orgId, host, now);
}

async function writeRoute(orgId: string, host: string, m: RouteMemory): Promise<void> {
  const value = JSON.stringify({ orgId, host, ...m });
  await db.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at)
    VALUES (${routeStateKey(orgId, host)}, ${value}::jsonb, 'browsers-block-recovery', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`);
}

/** The exit ladder's memory for one org and host: exits that passed there (raced first) and addresses it refused. */
export type PassedExit = { key: string; provider: string; ip: string | null; until: number };
export type ExitMemory = { passed: PassedExit[]; failed: Array<{ ip: string; until: number }> };
const EXITS_PREFIX = `${EXIT_SESSION_STATE_PREFIX}hostexits.`;
const IP_SHAPE = /^[0-9a-f:.]{3,45}$/i;

/** Its region_state key: names neither the org nor the host, and differs from the route memory's. */
export function exitsStateKey(orgId: string, host: string): string {
  return EXITS_PREFIX + createHash('sha256').update(`${orgId}\n${host}`).digest('hex').slice(0, 32);
}

/** A stored exit memory for this org and host (another's reads as empty), its expired entries left out. Pure. */
export function parseExitMemory(v: unknown, orgId: string, host: string, now: number): ExitMemory {
  const o = (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : v) as Record<string, unknown> | null;
  const out: ExitMemory = { passed: [], failed: [] };
  if (!o || o.orgId !== orgId || o.host !== host) return out;
  for (const p of Array.isArray(o.passed) ? o.passed : []) {
    const e = p as Record<string, unknown>;
    if (typeof e?.key !== 'string' || !KEY_SHAPE.test(e.key) || typeof e.provider !== 'string' || !e.provider) continue;
    if (typeof e.until !== 'number' || !(e.until > now)) continue;
    out.passed.push({ key: e.key, provider: e.provider, ip: typeof e.ip === 'string' && IP_SHAPE.test(e.ip) ? e.ip : null, until: e.until });
  }
  for (const f of Array.isArray(o.failed) ? o.failed : []) {
    const e = f as Record<string, unknown>;
    if (typeof e?.ip !== 'string' || !IP_SHAPE.test(e.ip) || typeof e.until !== 'number' || !(e.until > now)) continue;
    out.failed.push({ ip: e.ip, until: e.until });
  }
  out.passed = out.passed.slice(0, PASSED_KEEP);
  out.failed = out.failed.slice(0, FAILED_KEEP);
  return out;
}

/** What one switch or its result teaches the memory. */
export type ExitNote = { pass?: { key: string; provider: string; ip: string | null }; fail?: { ip: string; key?: string } };

/**
 * The memory with `note` in it, newest first and bounded. Pure. A pass drops its address from the failed list (the
 * host served it since); a failure drops every passed exit with its address or key (the host refuses it now).
 */
export function mergeExits(m: ExitMemory, note: ExitNote, now: number): ExitMemory {
  let passed = m.passed.filter((p) => p.until > now), failed = m.failed.filter((f) => f.until > now);
  if (note.fail && IP_SHAPE.test(note.fail.ip)) {
    const { ip, key } = note.fail;
    passed = passed.filter((p) => p.ip !== ip && (!key || p.key !== key));
    failed = [{ ip, until: now + FAILED_TTL_MS }, ...failed.filter((f) => f.ip !== ip)];
  }
  if (note.pass && KEY_SHAPE.test(note.pass.key)) {
    const p = note.pass;
    passed = [{ key: p.key, provider: p.provider, ip: p.ip, until: now + ROUTE_TTL_MS }, ...passed.filter((x) => x.key !== p.key && (!p.ip || x.ip !== p.ip))];
    if (p.ip) failed = failed.filter((f) => f.ip !== p.ip);
  }
  return { passed: passed.slice(0, PASSED_KEEP), failed: failed.slice(0, FAILED_KEEP) };
}

async function readExits(orgId: string, host: string, now: number): Promise<ExitMemory> {
  const rows = await db.execute(sql`SELECT value FROM region_state WHERE key = ${exitsStateKey(orgId, host)}`) as unknown as Array<{ value: unknown }>;
  return parseExitMemory(rows[0]?.value, orgId, host, now);
}

/** Reads, merges and writes the org's memory for the host. Two browsers of one org noting at the same moment
 *  may lose one entry (the last write wins): a lost pass is found again, a lost failure is refused again. */
async function noteExits(orgId: string, host: string, note: ExitNote, now: number): Promise<void> {
  const m = mergeExits(await readExits(orgId, host, now), note, now);
  const value = JSON.stringify({ orgId, host, ...m });
  await db.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at)
    VALUES (${exitsStateKey(orgId, host)}, ${value}::jsonb, 'browsers-block-recovery', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`);
}

// ── the decision ────────────────────────────────────────────────────────────

export type RouteChoice =
  | { route: 'direct'; remembered: boolean }
  | { route: 'residential'; remembered: { key: string; provider: string } | null }
  | { route: null; code: 'not_first_site' | 'direct_not_allowed' };

/**
 * The route of one switch. Pure. A route remembered as passing for this host is taken when it may
 * be (direct: the org allows it; residential: the browser's first site). Else Akamai's edge tries
 * direct first (it refuses residential pools near-universally; eBay residential 0/21 on Dev, two
 * providers), DataDome a new residential exit first (it refuses datacenter addresses), and a route
 * remembered as failing goes last.
 */
export function chooseRoute(signal: RecoverSignal, mem: RouteMemory | null, o: { directOk: boolean; whole: boolean }): RouteChoice {
  const can = (r: Route) => (r === 'direct' ? o.directOk : o.whole);
  if (mem?.ok && can(mem.route)) {
    return mem.route === 'direct' ? { route: 'direct', remembered: true }
      : { route: 'residential', remembered: mem.key && mem.provider ? { key: mem.key, provider: mem.provider } : null };
  }
  let order: Route[] = signal === 'akamai_edge' ? ['direct', 'residential'] : ['residential', 'direct'];
  if (mem && !mem.ok) order = [...order.filter((r) => r !== mem.route), mem.route];
  const r = order.find(can);
  if (r === 'direct') return { route: 'direct', remembered: false };
  if (r === 'residential') return { route: 'residential', remembered: null };
  return { route: null, code: o.whole ? 'direct_not_allowed' : 'not_first_site' };
}

/** A zone's UTC offset now ("GMT-05:00"), or null for a name Intl does not know. */
export function offsetNow(tz: string | null | undefined, at = new Date()): string | null {
  if (!tz) return null;
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? null; }
  catch { return null; }
}

/**
 * Why an exit a switch looked up is not the browser's (else null). Pure. It must be a new address
 * with the page's UTC offset (the country is the race's own check), inside the browser's targeting.
 */
export function switchRefusal(a: Pick<ExitAnswer, 'ip' | 'timezone' | 'city' | 'region' | 'asn'>, view: Pick<ProxyView, 'exit_ip' | 'timezone'>,
  target: ReturnType<typeof targetOf>, hosting = false): ExitMiss | null {
  if (view.exit_ip && a.ip === view.exit_ip) return { code: 'proxy_exit_outside_target', message: `${a.ip} is the exit the page was refused on` };
  // The exit quality filter (exitQuality.ts): a switch for a refused page never lands on a hosting or proxy network.
  const host = hosting ? hostingReason(a.asn) : null;
  if (host) return { code: 'proxy_exit_outside_target', message: `${a.ip}: ${host}` };
  const want = offsetNow(view.timezone);
  if (want && offsetNow(a.timezone ?? null) !== want) return { code: 'proxy_exit_outside_target', message: `${a.ip} is at ${a.timezone ?? 'an unknown zone'}, not the page's ${want}` };
  return exitTargetRefusal(target, { city: a.city ?? null, region: a.region ?? null, asn: a.asn ?? null });
}

/** The residential policy with `host` added to the hosts that leave from the datacenter address. Pure. */
export function withDirectHost(stored: NetworkPolicy | null, host: string, apiHost: string | null): NetworkPolicy | null {
  if (!stored?.residential) return stored;
  const api = apiHost ? normalizeDomain(apiHost) : null;
  const direct = stored.residential.bypass.filter((h) => h !== api);
  if (direct.includes(host)) return stored;
  return browserResidential(stored, apiHost, [...direct, host].slice(-MAX_DIRECT_HOSTS));
}

// ── the switch ──────────────────────────────────────────────────────────────

/** The browser a guest token names, as far as a switch reads it. */
export type RecoverBrowser = { id: string; orgId: string; sandboxId: string | null; proxy: ProxyView | null; captcha: CaptchaSettings };
type Recovery = { host: string; route: Route; key?: string; provider?: string; n?: number; open?: boolean; ip?: string; d?: boolean };
export type RecoverAnswer =
  | { action: 'reload'; route: Route; exit_ip?: string; remembered: boolean }
  | { action: 'none'; code: string; error: string };

export type RecoverDeps = {
  sandbox: (sandboxId: string) => Promise<{ profile: boolean; policy: NetworkPolicy | null } | null>;
  residentialAvailable: (orgId: string) => Promise<boolean>;
  readRoute: (orgId: string, host: string, now: number) => Promise<RouteMemory | null>;
  writeRoute: (orgId: string, host: string, m: RouteMemory) => Promise<void>;
  /** The exit ladder's memory (browserBlockLadder only). */
  readExits: (orgId: string, host: string, now: number) => Promise<ExitMemory>;
  noteExits: (orgId: string, host: string, note: ExitNote, now: number) => Promise<void>;
  /** One of the browser's exit moves, taken in one statement: its number, or null when they are used up. */
  takeMove: (browserId: string, cap: number) => Promise<number | null>;
  candidates: typeof exitRaceCandidates;
  race: typeof raceExits;
  setEgress: typeof setBrowserEgress;
  /** The recovery the result is for (and, for a new exit, the browser's exit IP), on the browser's row. */
  record: (browserId: string, rec: Recovery | null, exitIp?: string) => Promise<void>;
  emit: (b: RecoverBrowser, payload: Record<string, unknown>) => void;
  now: () => number;
};

const defaultDeps: RecoverDeps = {
  sandbox: async (sandboxId) => {
    const [r] = await db.select({ orgId: sandboxes.orgId, metadata: sandboxes.metadata }).from(sandboxes)
      .where(and(eq(sandboxes.id, sandboxId), isNull(sandboxes.deletedAt))).limit(1);
    if (!r) return null;
    return { profile: !!browserProfileOf(r), policy: storedPolicy(r) };
  },
  residentialAvailable,
  readRoute,
  writeRoute,
  readExits,
  noteExits,
  takeMove: async (browserId, cap) => {
    const rows = await db.execute(sql`
      UPDATE browsers SET captcha = captcha || jsonb_build_object('exit_moves', COALESCE((captcha ->> 'exit_moves')::int, 0) + 1)
       WHERE id = ${browserId} AND captcha IS NOT NULL AND COALESCE((captcha ->> 'exit_moves')::int, 0) < ${cap}::int
      RETURNING (captcha ->> 'exit_moves')::int AS n`) as unknown as Array<{ n: number }>;
    return rows.length ? Number(rows[0]!.n) : null;
  },
  candidates: exitRaceCandidates,
  race: raceExits,
  setEgress: setBrowserEgress,
  record: async (browserId, rec, exitIp) => {
    const patch = JSON.stringify({ recovery: rec });
    if (exitIp) {
      await db.execute(sql`UPDATE browsers SET captcha = captcha || ${patch}::jsonb,
        proxy = proxy || jsonb_build_object('exit_ip', ${exitIp}::text), updated_at = now() WHERE id = ${browserId}`);
    } else {
      await db.execute(sql`UPDATE browsers SET captcha = captcha || ${patch}::jsonb, updated_at = now() WHERE id = ${browserId}`);
    }
  },
  emit: (b, payload) => {
    import('../webhookEmitter').then((m) => m.fireWebhook(b.orgId, 'browser.egress_changed', { browser_id: b.id, sandbox_id: b.sandboxId, ...payload }))
      .catch(() => {});
  },
  now: () => Date.now(),
};
let deps = defaultDeps;
/** Test-only. */
export function __setBlockRecoveryDepsForTests(d: Partial<RecoverDeps> | null): void { deps = d ? { ...defaultDeps, ...d } : defaultDeps; }

const none = (code: string, error: string): RecoverAnswer => ({ action: 'none', code, error });

/**
 * A new residential exit for the browser, checked from the control plane before anything is pushed:
 * the remembered one alone first (when given and still the provider a new session gets), else
 * SWITCH_CANDIDATES fresh sessions raced. Null when none keeps the browser's identity (switchRefusal).
 */
async function newExit(b: RecoverBrowser & { proxy: ProxyView }, policy: NetworkPolicy | null, move: number,
  remembered: { key: string; provider: string } | null,
  ladder: { passed: Array<{ key: string; provider: string }>; failed: ReadonlySet<string>; budgetMs: number } | null = null): Promise<(CheckedExit & { remembered: boolean }) | null> {
  const country = (b.proxy.country ?? policy?.residential?.country ?? '').toLowerCase() || null;
  const target = targetOf({ ...(policy?.residential ?? {}), country });
  const t0 = deps.now();
  const hosting = exitHostingFilterEnabled(b.orgId);
  const opts = {
    target: EXIT_RACE_LOOKUP_TARGET, country, hedgeMs: SWITCH_HEDGE_MS,
    // The ladder's memory: an address this host refused within the hour is never taken for it again; and, with the
    // quality filter on (exitHostingFilterEnabled), an exit from a hosting or proxy network is passed over.
    accept: (a: ExitAnswer) => (ladder?.failed.has(a.ip) ? { code: 'proxy_exit_outside_target' as const, message: `${a.ip} was refused by this host within the hour` } : null)
      ?? switchRefusal(a, b.proxy, target, hosting),
  };
  const won = (o: Awaited<ReturnType<typeof raceExits>>, provider: string, keys: Array<{ key: string }>) =>
    (o.win && !o.win.wrongCountry && o.win.country ? { key: keys[o.win.index]!.key, provider, ip: o.win.ip, country: o.win.country } : null);
  // The remembered exits first (the route memory's, and the ladder's passed ones), raced together, alone.
  const known = [...(remembered ? [remembered] : []), ...(ladder?.passed ?? [])].filter((r, i, a) => a.findIndex((x) => x.key === r.key) === i).slice(0, PASSED_KEEP);
  const total = ladder ? ladder.budgetMs : SWITCH_BUDGET_MS + REMEMBERED_BUDGET_MS;
  if (known.length) {
    const plan = deps.candidates(b.orgId, target, known.map((r) => r.key));
    const same = plan ? known.filter((r) => r.provider === plan.provider) : [];
    if (plan && same.length) {
      const cands = plan.candidates.filter((c) => same.some((r) => r.key === c.key));
      const o = await deps.race(cands, { ...opts, budgetMs: ladder ? Math.min(REMEMBERED_BUDGET_MS, Math.floor(total / 2)) : REMEMBERED_BUDGET_MS, firstWave: cands.length });
      const w = won(o, plan.provider, cands);
      if (w) return { ...w, remembered: true };
      console.log(`[browsers] recover: ${b.id}: no remembered exit is the browser's now [${o.seen.join('; ').slice(0, 200)}]`);
    }
  }
  const left = ladder ? Math.min(SWITCH_BUDGET_MS, total - (deps.now() - t0)) : SWITCH_BUDGET_MS;
  if (left < RUNG_MIN_MS) return null;
  const keys = Array.from({ length: SWITCH_CANDIDATES }, (_, i) => exitRaceSessionKey(b.id, SWITCH_KEY_BASE + move * SWITCH_CANDIDATES + i));
  const plan = deps.candidates(b.orgId, target, keys);
  if (!plan) return null;
  const o = await deps.race(plan.candidates, { ...opts, budgetMs: left, firstWave: SWITCH_FIRST_WAVE });
  const w = won(o, plan.provider, plan.candidates);
  if (!w) console.warn(`[browsers] recover: no exit for ${b.id} kept its identity (${o.tried} tried: ${o.seen.join('; ').slice(0, 300)})`);
  return w ? { ...w, remembered: false } : null;
}

/** The agent's report of a page whose site refused the browser's exit (see the file's top). */
export async function recoverFromBlock(b: RecoverBrowser, body: z.infer<typeof RecoverBody>): Promise<RecoverAnswer> {
  const host = hostKey(body.url);
  if (!host) return none('bad_request', 'url names no host');
  if (!blockRecoveryEnabled(b.orgId)) return none('recovery_off', 'first-page block recovery is not enabled for this organization');
  if (b.proxy?.type !== 'managed' || !b.sandboxId) return none('exit_not_movable', 'only a browser on a managed proxy has an exit Platinum can switch');
  const sbx = await deps.sandbox(b.sandboxId);
  if (!sbx) return none('browser_not_ready', 'the browser\'s sandbox is gone');
  if (sbx.profile) return none('exit_move_profile', 'a browser from a saved profile keeps its exit');
  const ladder = blockRecoveryLadderEnabled(b.orgId);
  const pxAlone = body.signal === 'perimeterx_block' && blockRecoveryPerimeterXEnabled(b.orgId);
  if (!ladder && LADDER_SIGNALS.has(body.signal) && !pxAlone) {
    return none('ladder_off', `${body.signal} is switched for only with the exit ladder (browserBlockLadder)`);
  }
  if (body.signal === 'cloudflare_block' && !blockRecoveryCloudflareEnabled(b.orgId)) {
    return none('cloudflare_block_off', 'cloudflare_block is switched for only with browserBlockCloudflare');
  }
  // Asked again for a host this browser already switched for (the switch's push ended the connection the
  // first answer was on: the agent asks once more): the switch that was made, and no other. With the ladder,
  // only for the same rung while its result is still open; a later rung is a switch of its own.
  const made = b.captcha.recovery;
  const attempt = body.attempt ?? 1;
  const mine = !!made && made.host === host;
  const repeat = () => ({ action: 'reload' as const, route: made!.route, ...(made!.route === 'residential' && b.proxy!.exit_ip ? { exit_ip: b.proxy!.exit_ip } : {}), remembered: false });
  if (mine && (!ladder || (made!.open !== false && attempt <= (made!.n ?? 1)))) return repeat();
  const now = deps.now();
  // The ladder's bounds and memory: switches made for this host, the exit the page was just refused on.
  let exits: ExitMemory | null = null;
  if (ladder) {
    const n = mine ? made!.n ?? 1 : 0;
    if (n >= RECOVER_LADDER.switches) return none('switch_limit', `this browser took ${n} exits for ${host} (at most ${RECOVER_LADDER.switches})`);
    if (body.budget_ms !== undefined && body.budget_ms < RUNG_MIN_MS) return none('switch_budget', `the ladder's switching time for ${host} is spent`);
    // Refused on the residential exit (not on the datacenter address a direct switch put the host on): that
    // address is never this host's again within the hour. A rung whose result never came is a refusal too.
    const refusedIp = mine && made!.route === 'direct' ? null : b.proxy.exit_ip;
    if (refusedIp) await deps.noteExits(b.orgId, host, { fail: { ip: refusedIp, ...(mine && made!.key ? { key: made!.key } : {}) } }, now).catch(() => {});
    exits = await deps.readExits(b.orgId, host, now).catch(() => ({ passed: [], failed: [] }));
  }
  const mem = await deps.readRoute(b.orgId, host, now).catch(() => null);
  // A ladder never puts a host back on the datacenter address one of its rungs was already refused on there.
  const triedDirect = ladder && mine && (made!.route === 'direct' || made!.d === true);
  const choice = chooseRoute(body.signal, mem, { directOk: blockRecoveryDirectAllowed(b.orgId) && !triedDirect, whole: body.whole });
  if (choice.route === null) {
    return none(choice.code, choice.code === 'not_first_site'
      ? 'only the browser\'s first site may switch its whole exit (another site\'s clearances are bound to it)'
      : 'this organization does not let a blocked host leave from the datacenter address');
  }
  if (choice.route === 'residential' && !(await deps.residentialAvailable(b.orgId).catch(() => false))) {
    return none('residential_unavailable', 'no new residential exit may be taken for this organization now');
  }
  const cap = cfgNumber(K.CAPTCHA_MAX_EXIT_MOVES_PER_BROWSER);
  const move = await deps.takeMove(b.id, cap);
  if (move === null) return none('exit_move_limit', `this browser's exit moves (${cap}) are used up`);
  const t0 = deps.now();
  const view = b.proxy;
  // With the ladder the record keeps the host's count of switches and stays after the result (`open` false).
  const rung = (r: Recovery): Recovery => (ladder ? { ...r, n: (mine ? made!.n ?? 1 : 0) + 1, open: true, ...(triedDirect || r.route === 'direct' ? { d: true } : {}) } : r);
  if (choice.route === 'direct') {
    const applied = await deps.setEgress(b.sandboxId, (stored) => withDirectHost(stored, host, platformApiHost()), null).catch(() => false);
    if (!applied) return none('egress_apply_failed', 'the browser\'s network could not be changed; it keeps its exit');
    await deps.record(b.id, rung({ host, route: 'direct' })).catch(() => {});
    deps.emit(b, { host, signal: body.signal, from: 'residential', to: 'direct', scope: 'host', trigger: 'block_recovery', remembered: choice.remembered, ms: deps.now() - t0 });
    return { action: 'reload', route: 'direct', remembered: choice.remembered };
  }
  const ladderOpts = exits ? {
    passed: exits.passed.filter((p) => !p.ip || !exits!.failed.some((f) => f.ip === p.ip)),
    failed: new Set(exits.failed.map((f) => f.ip)),
    budgetMs: Math.min(SWITCH_BUDGET_MS + REMEMBERED_BUDGET_MS, body.budget_ms ?? RECOVER_LADDER.budgetMs),
  } : null;
  const exit = await newExit({ ...b, proxy: view }, sbx.policy, move, choice.remembered, ladderOpts).catch((e) => {
    console.warn(`[browsers] recover: ${b.id}: ${(e as Error).message}`);
    return null;
  });
  if (!exit) return none('no_matching_exit', `no other exit in ${view.country ?? 'the browser\'s country'} with the page's timezone answered; the browser keeps its exit`);
  // The policy as it is, with the checked exit's key: every grant of the sandbox from now on is for it.
  const applied = await deps.setEgress(b.sandboxId, (stored) => stored, { key: exit.key, provider: exit.provider, ip: exit.ip, country: exit.country })
    .catch(() => false);
  if (!applied) return none('egress_apply_failed', 'the browser\'s network could not be changed; it keeps its exit');
  await deps.record(b.id, rung({ host, route: 'residential', key: exit.key, provider: exit.provider, ...(ladder ? { ip: exit.ip } : {}) }), exit.ip).catch(() => {});
  deps.emit(b, { host, signal: body.signal, from: 'residential', to: 'residential', scope: 'browser', trigger: 'block_recovery', exit_ip: exit.ip, remembered: exit.remembered, ms: deps.now() - t0 });
  return { action: 'reload', route: 'residential', exit_ip: exit.ip, remembered: exit.remembered };
}

/**
 * The agent's report of the page after a switch: the route is remembered for the org and host, as
 * passing or failing, for ROUTE_TTL_MS. Only for the host this browser switched for (the row's own
 * record, never a page's say-so), once. True when written.
 */
export async function recoveryResult(b: RecoverBrowser, url: string, ok: boolean): Promise<boolean> {
  const host = hostKey(url);
  const rec = b.captcha.recovery;
  if (!host || !rec || rec.host !== host || !blockRecoveryEnabled(b.orgId)) return false;
  const ladder = blockRecoveryLadderEnabled(b.orgId);
  // With the ladder the record stays, closed: a second result for the same switch is not one.
  if (ladder && rec.open === false) return false;
  const now = deps.now();
  const m: RouteMemory = { route: rec.route, ok, until: now + ROUTE_TTL_MS, ...(rec.key && rec.provider ? { key: rec.key, provider: rec.provider } : {}) };
  try {
    await deps.writeRoute(b.orgId, host, m);
    // The ladder's memory: a residential exit that passed is raced first for the host's next browsers of the org;
    // one refused again is never handed out for the host within the hour.
    if (ladder && rec.route === 'residential' && rec.key && rec.provider) {
      const ip = rec.ip ?? null;
      await deps.noteExits(b.orgId, host, ok ? { pass: { key: rec.key, provider: rec.provider, ip } } : ip ? { fail: { ip, key: rec.key } } : {}, now).catch(() => {});
    }
    await deps.record(b.id, ladder ? { ...rec, open: false } : null);
    return true;
  } catch (e) {
    console.warn(`[browsers] recover: remembering ${host}: ${(e as Error).message}`);
    return false;
  }
}
