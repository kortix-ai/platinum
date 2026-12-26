// CAPTCHA solving for Platinum Browsers (docs/browsers-captcha.md).
//
// A browser created with `captcha: { solve: "auto" }` runs the CAPTCHA agent in its guest
// (guest/captcha-agent.cjs), which finds CAPTCHAs on every page and climbs a ladder: the
// browser's identity alone, a wait for the widget to pass by itself, then a solve asked of the
// control plane, then (hard challenges again and again on one site) a move of a managed browser
// to another exit in the same country and timezone (moveCaptchaExit). `solve: "manual"` installs
// the same agent idle: each
// POST /v1/browsers/:id/captcha/solve runs one pass over the open pages. The client never has to
// know a CAPTCHA was there.
//
// The solver's key never enters the guest. The agent presents a per-browser token (its sha256 on
// the browser row, the token itself a root-owned 0600 file in the guest, out of the browser
// user's reach) to the guest routes below, and the control plane asks the solver
// (captchaSolver.ts), keeps the caps and bills.
//
// Off by default: an org needs limits.org_overrides[org].captchaSolving = true (and
// flags.captcha_solving_enabled, on by default, is the kill switch).
//
// Billing (BILLING-MODEL §8): one billing event per SUCCESSFUL solve, through recordCharge, the
// path every meter uses: event_type browser.captcha_solve, size_class the CAPTCHA type,
// quantity 1, unit price pricing.captcha_solve_micros[type] × (1 + pricing.captcha_markup_pct/100)
// stamped when the solve was asked. Its key is captcha:<browser_id>:<solve id>, so a replayed
// settle inserts nothing. The solve's row is written 'pending' BEFORE the solver is asked, so a
// solve the solver charged for is found again by the sweep after a crash and billed once; a
// failure or a timeout is free. debitScope decides the debit: an internal org (Kortix) gets the
// event at list price and no debit, as for all of its usage.
//
// Caps, checked before the solver is asked, counting pending and solved solves at their price:
// per browser (its life: captcha.max_solves / max_spend_usd, else the browsers.captcha_max_* defaults)
// and per org (per UTC day: orgCaptchaCaps). A cap reached is an event (browser.captcha_limit_reached)
// and a refusal the agent takes as "leave the page alone".

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { isOrgTombstoned } from '../orgTombstone';
import { getOrgSuspension } from '../orgSuspension';
import { z } from 'zod';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { browsers, browserCaptchaSolves } from './schema';
import {
  billingSinks, browsersEnabled, captchaExitMoveEnabled, captchaHedgeTasks, captchaSolvingEnabled, cfgJson, cfgNumber, configLoaded, K, orgCaptchaCaps,
} from '../config';
import { execInvm, writeFile } from '../invmAgent';
import { publicApiUrl } from '../publicUrl';
import { RECOVER_LADDER, type CaptchaMode, type CaptchaSettings, type ManualSolveBody } from './captchaBody';
import type { PlatformAutoConfig } from './platformAuto';
import {
  CAPTCHA_TYPES, IP_BOUND_TYPES, NEEDS_PROXY, SolverError, createTask, priceKey, solverBalance, solverConfigured, taskResult,
  type CaptchaType, type Challenge, type Solution, type SolverCode,
} from './captchaSolver';
import type { ProxyView, Upstream } from './proxy';
import type { AutoState } from './auto';
import { CAPTCHA_AGENT_FILE, CAPTCHA_AGENT_JS, CAPTCHA_CONFIG, captchaAgentClaimCmd, captchaAgentIdleCmd, captchaAgentInstallCmd, captchaOnceCmd } from './image';

// ── settings ────────────────────────────────────────────────────────────────

export { CaptchaBody, captchaSettingsFrom, ManualSolveBody, type CaptchaMode, type CaptchaRequest, type CaptchaSettings } from './captchaBody';

/** What reads show: the mode and the caps in force for this browser. */
export function captchaView(s: CaptchaSettings | null | undefined) {
  if (!s) return { solve: 'off' as const };
  const lim = browserCaps(s);
  return { solve: s.solve, max_solves: lim.solves, max_spend_usd: lim.spendMicros / 1e6, share_custom_proxy: !!s.share_custom_proxy };
}

const browserCaps = (s: CaptchaSettings) => ({
  solves: Math.min(s.max_solves ?? Infinity, cfgNumber(K.CAPTCHA_MAX_SOLVES_PER_BROWSER)),
  spendMicros: Math.min(s.max_spend_micros ?? Infinity, cfgNumber(K.CAPTCHA_MAX_SPEND_PER_BROWSER)),
});

export class CaptchaError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

/** Refuses a create that asks for solving where it may not have it. */
export function checkCaptchaCreate(orgId: string, s: CaptchaSettings | null, opts: { webBotAuth: boolean }): void {
  if (!s) return;
  if (!captchaSolvingEnabled(orgId)) {
    throw new CaptchaError(403, 'captcha_solving_not_enabled', 'CAPTCHA solving is not enabled for this organization');
  }
  if (!solverConfigured()) throw new CaptchaError(503, 'captcha_solving_unavailable', 'CAPTCHA solving is not set up on this installation');
  // A browser that signs its requests tells every site it is an agent: solving a CAPTCHA the site
  // put there for agents would contradict what it says.
  if (opts.webBotAuth) throw new CaptchaError(400, 'bad_request', 'captcha: not with web_bot_auth, which tells sites the browser is an agent');
}

// ── the per-browser token ───────────────────────────────────────────────────

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
export function mintCaptchaToken(browserId: string): { token: string; hash: string } {
  const token = `ptc_${browserId}_${randomBytes(32).toString('base64url')}`;
  return { token, hash: hashToken(token) };
}
const TOKEN = /^ptc_(brw_[0-9A-HJKMNP-TV-Z]{26})_[A-Za-z0-9_-]{43}$/;

/** The browser a guest token names: CAPTCHA solving (captcha null = off) and/or mode "auto". */
type GuestBrowser = {
  id: string; orgId: string; sandboxId: string | null; captcha: CaptchaSettings | null; auto: AutoState | null; proxy: ProxyView | null;
  proxyEnc: { v: 2; n: string; c: string } | null;
};
/** The browser of the CAPTCHA routes: one created with captcha. */
type TokenBrowser = GuestBrowser & { captcha: CaptchaSettings };
const withCaptcha = (b: GuestBrowser): TokenBrowser | null => (b.captcha ? b as TokenBrowser : null);

async function browserForToken(token: string): Promise<GuestBrowser | null> {
  const m = TOKEN.exec(token);
  if (!m) return null;
  const [row] = await db.select({
    orgId: browsers.orgId, sandboxId: browsers.sandboxId, hash: browsers.captchaTokenHash, captcha: browsers.captcha,
    auto: browsers.auto, proxy: browsers.proxy, proxyEnc: browsers.proxyEnc,
  }).from(browsers).where(and(eq(browsers.id, m[1]), isNull(browsers.deletedAt))).limit(1);
  if (!row?.hash || (!row.captcha && !row.auto)) return null;
  const a = Buffer.from(row.hash, 'hex'), b = Buffer.from(hashToken(token), 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (!browsersEnabled(row.orgId, false)) return null;
  return { id: m[1], orgId: row.orgId, sandboxId: row.sandboxId, captcha: row.captcha ?? null, auto: row.auto ?? null, proxy: row.proxy ?? null, proxyEnc: row.proxyEnc ?? null };
}

// ── what the agent sends ────────────────────────────────────────────────────

const S = (n: number) => z.string().max(n);
export const ChallengeBody = z.object({
  type: z.enum(CAPTCHA_TYPES),
  url: S(4096).refine((u) => /^https?:\/\/[^\s]+$/.test(u), 'url must be an http(s) URL'),
  sitekey: S(200).optional(), invisible: z.boolean().optional(), enterprise: z.boolean().optional(), s: S(4096).optional(),
  action: S(200).optional(), cdata: S(2048).optional(), user_agent: S(1024).optional(),
  aws_key: S(4096).optional(), aws_iv: S(1024).optional(), aws_context: S(16384).optional(), aws_challenge_js: S(2048).optional(),
  version: z.union([z.literal(3), z.literal(4)]).optional(), gt: S(200).optional(), challenge: S(200).optional(), captcha_id: S(200).optional(),
}).superRefine((c, ctx) => {
  const need = (ok: boolean, what: string) => { if (!ok) ctx.addIssue({ code: 'custom', message: `${c.type} needs ${what}` }); };
  if (c.type === 'recaptcha_v2' || c.type === 'recaptcha_v3' || c.type === 'turnstile') need(!!c.sitekey, 'a sitekey');
  if (c.type === 'geetest') need(!!c.captcha_id || (!!c.gt && !!c.challenge), 'captcha_id (v4) or gt and challenge (v3)');
});

const hostOf = (u: string) => { try { return new URL(u).hostname.slice(0, 253); } catch { return null; } };

// ── price ───────────────────────────────────────────────────────────────────

/** What one success costs the org and what the solver charges for it, µ$. Null: not priced, not solved. */
export function captchaPrice(ch: Pick<Challenge, 'type' | 'enterprise'>): { price: number; provider: number } | null {
  let table: Record<string, unknown> = {};
  try { table = cfgJson<Record<string, unknown>>(K.CAPTCHA_PRICES) ?? {}; } catch { /* the default below */ }
  const v = table[priceKey(ch)] ?? table[ch.type];
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  const provider = Math.round(v);
  const markup = Math.max(0, cfgNumber(K.CAPTCHA_MARKUP_PCT) || 0);
  return { provider, price: Math.round(provider * (1 + markup / 100)) };
}

// Loaded on first use: these pull in the billing path and the webhook emitter, which a route test
// that loads the browser service has no reason to stub.
const lazy = {
  secrets: () => import('../secrets'),
  meter: () => import('../meterCharge'),
  ship: () => import('../billingSettlementShip'),
  hooks: () => import('../webhookEmitter'),
  proxy: () => import('./proxy'),
};

// ── the proxy an IP-bound solve goes through ────────────────────────────────

/** A proxy URL for the solver from an upstream (scheme://user:pass@host:port). */
export function upstreamUrl(u: Upstream): string {
  const auth = u.username !== undefined ? `${encodeURIComponent(u.username)}:${encodeURIComponent(u.password ?? '')}@` : '';
  return `${u.scheme === 'socks5' ? 'socks5' : u.scheme}://${auth}${u.host.includes(':') ? `[${u.host}]` : u.host}:${u.port}`;
}

/**
 * The proxy an IP-bound solve goes through, or null. Only a proxy of the customer's own, and only
 * with captcha.share_custom_proxy: its address and login are theirs to give. A managed exit is never
 * given to the solver: its login is Platinum's residential provider account (residentialProxy.ts
 * PROVIDERS: the session and country are only suffixes on the account's own username or
 * password), which would let a third party use that account. A managed browser's IP-bound
 * CAPTCHAs are left to its identity, the wait and the exit rung (AWS WAF is still solved without
 * a proxy; Cloudflare's challenge page needs one: needs_own_exit).
 */
export async function solverExitFor(b: Pick<TokenBrowser, 'id' | 'orgId' | 'proxy' | 'proxyEnc' | 'captcha'>): Promise<string | null> {
  if (b.proxy?.type !== 'custom' || !b.proxyEnc || !b.captcha.share_custom_proxy) return null;
  const { openUpstream } = await lazy.proxy();
  return upstreamUrl(openUpstream(b.proxyEnc, b.orgId, b.id));
}
let exitLookup: (b: TokenBrowser) => Promise<string | null> = solverExitFor;
/** Test-only. */
export function __setExitLookupForTests(f: typeof exitLookup): void { exitLookup = f; }

// ── events ──────────────────────────────────────────────────────────────────

export type CaptchaEvent = 'browser.captcha_detected' | 'browser.captcha_solved' | 'browser.captcha_failed' | 'browser.captcha_limit_reached'
  | 'browser.captcha_exit_moved';
type EventSink = (orgId: string, event: CaptchaEvent, payload: Record<string, unknown>) => void;
const webhook: EventSink = (orgId, event, payload) => {
  lazy.hooks().then((m) => m.fireWebhook(orgId, event, payload)).catch(() => {});
};
let sink: EventSink = webhook;
/** Test-only: where the events go. */
export function __setCaptchaEventSinkForTests(f: EventSink | null): void { sink = f ?? webhook; }
function emit(b: { orgId: string; id: string; sandboxId: string | null }, event: CaptchaEvent, data: Record<string, unknown>): void {
  try { sink(b.orgId, event, { browser_id: b.id, sandbox_id: b.sandboxId, ...data }); } catch { /* never the caller's failure */ }
}

// ── the exit rung ───────────────────────────────────────────────────────────
//
// A site that puts a hard challenge (one no wait passed) in front of a browser again and again,
// or rejects the clearance a solve earned, is rejecting its address: solving more there only
// spends. The agent then asks for another exit, once per site (guest/captcha-agent.cjs). For a
// managed proxy the control plane moves the browser to the next residential session
// (exitSession.ts, as the create's exit check does) and looks at the new exit from the guest:
// it is kept only if it is placed in the country the browser presents, its timezone has the same
// UTC offset as the page's (the fingerprint and Chromium keep running as they are: a zone that
// moved would contradict them), its address is new and Chromium's DNS-over-HTTPS resolvers
// answer through it. Up to EXIT_MOVE_TRIES exits within EXIT_MOVE_DEADLINE_MS; none kept, the
// browser goes back to the exit it had. Custom proxies and browsers without a proxy have no exit
// Platinum can move. Each browser moves at most browsers.captcha_max_exit_moves_per_browser times
// (a move tried counts, kept or not).
//
// OFF by default (browsers.captcha_exit_move, org override captchaExitMove): off, the answer is
// exit_move_off before anything is read, pushed or counted, and the agent gives the advice
// instead (captcha_repeats: start a new browser on another exit). A browser created from a saved
// profile is never moved, on or off (exit_move_profile): its exit is the account's identity.
// Open before anyone turns it on (review of #4056): E1 the tries carry live traffic before their
// country is checked; E2 a browser with an exit-race key (residentialExitKey) keeps its exit
// whatever the session number; E3 a page can trigger it at once from iframes.

/** Exits one move tries for one that keeps the browser's identity. Fresh US exits on Dev
 *  (2026-12-05, 20 creates) fell 7 Eastern, 6 Central, 1 Mountain, 6 Pacific: with six tries a
 *  move finds the page's offset ~87% of the time (Mountain ~27%), with four ~75%. */
const EXIT_MOVE_TRIES = 6;
/** The whole move, at most: each try is a push (~0.2 s) and a look through the exit (1-6 s). */
const EXIT_MOVE_DEADLINE_MS = 35_000;

export type ExitMove =
  | { moved: true; exit_ip: string; tries: number; ms: number }
  | { moved: false; code: 'exit_move_off' | 'exit_move_profile' | 'exit_not_movable' | 'exit_move_limit' | 'no_matching_exit' | 'exit_move_failed'; error: string; tries: number; ms: number };

type ExitLook = { lookup: { ip: string | null; country: string | null; timezone: string | null } | null; doh: boolean };
/** What a move touches outside this file, as functions, so its decisions can be tested alone. */
export type ExitMoveDeps = {
  /** The sandbox's current session number, the country its residential grant asks for, its profile. */
  sandbox: (sandboxId: string) => Promise<{ session: number; country: string | null; profile: { orgId: string; profileId: string } | null } | null>;
  /** Next session (exitSession.ts rotateResidentialSession): its number. */
  rotate: (sandboxId: string) => Promise<number>;
  /** Back to session n (exitSession.ts setResidentialSession). */
  restore: (sandboxId: string, n: number) => Promise<void>;
  /** The exit as the guest sees it now (proxy.ts lookAtRunningExit). */
  look: (sandboxId: string) => Promise<ExitLook>;
};
const exitDeps: ExitMoveDeps = {
  sandbox: async (sandboxId) => {
    const [r] = await db.select({ orgId: sandboxes.orgId, metadata: sandboxes.metadata }).from(sandboxes)
      .where(and(eq(sandboxes.id, sandboxId), isNull(sandboxes.deletedAt))).limit(1);
    if (!r) return null;
    const [{ residentialSessionOf, browserProfileOf }, { storedPolicy }] = await Promise.all([import('../residentialGrants'), import('../api/network')]);
    return { session: residentialSessionOf(r), country: storedPolicy(r)?.residential?.country ?? null, profile: browserProfileOf(r) };
  },
  rotate: async (sid) => (await import('./exitSession')).rotateResidentialSession(sid),
  restore: async (sid, n) => (await import('./exitSession')).setResidentialSession(sid, n),
  look: async (sid) => (await lazy.proxy()).lookAtRunningExit(sid),
};
let moveDeps = exitDeps;
/** Test-only: what a move touches. */
export function __setExitMoveDepsForTests(d: Partial<ExitMoveDeps> | null): void { moveDeps = d ? { ...exitDeps, ...d } : exitDeps; }

/** A zone's UTC offset now ("GMT-05:00"), or null for a name Intl does not know. */
function offsetNow(tz: string | null | undefined, at = new Date()): string | null {
  if (!tz) return null;
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? null; }
  catch { return null; }
}

/** Whether an exit the guest looked at keeps the identity the browser presents (see above). */
export function exitKeepsIdentity(look: ExitLook, view: Pick<ProxyView, 'exit_ip' | 'country' | 'timezone'>): boolean {
  const l = look.lookup;
  if (!look.doh || !l?.ip || !l.country) return false;
  if (view.exit_ip && l.ip === view.exit_ip) return false;
  if (view.country && l.country !== view.country.toUpperCase()) return false;
  if (view.timezone) {
    const want = offsetNow(view.timezone);
    if (!want || offsetNow(l.timezone) !== want) return false;
  }
  return true;
}

const moving = new Set<string>();

/** The exit rung for one browser (see above). Emits browser.captcha_exit_moved, or _limit_reached. */
export async function moveCaptchaExit(b: TokenBrowser, ch: { type: CaptchaType; url: string }): Promise<ExitMove> {
  const t0 = Date.now(), host = hostOf(ch.url);
  let tries = 0;
  const end = (m: ExitMove): ExitMove => {
    emit(b, 'browser.captcha_exit_moved', { type: ch.type, host, ...(m.moved ? { moved: true, exit_ip: m.exit_ip } : { moved: false, code: m.code, error: m.error }), tries: m.tries, ms: m.ms });
    return m;
  };
  const no = (code: Extract<ExitMove, { moved: false }>['code'], error: string): ExitMove => ({ moved: false, code, error, tries, ms: Date.now() - t0 });
  // Off: nothing read, pushed or counted; the agent advises a new browser instead.
  if (!captchaExitMoveEnabled(b.orgId)) return no('exit_move_off', 'automatic exit moves are off: start a new browser on another exit');
  if (b.proxy?.type !== 'managed' || !b.sandboxId) {
    return end(no('exit_not_movable', 'only a browser on a managed proxy has an exit Platinum can move; start a new browser on another exit'));
  }
  if (moving.has(b.id)) return no('exit_move_failed', 'a move of this browser\'s exit is already running');
  moving.add(b.id);
  try {
    const sbx = await moveDeps.sandbox(b.sandboxId);
    if (!sbx) return end(no('exit_move_failed', 'the browser\'s sandbox is gone'));
    // A saved profile's exit is its account's network identity: never moved by a page.
    if (sbx.profile) return no('exit_move_profile', 'a browser from a saved profile keeps its exit: start a new browser to change it');
    // The count, in one statement: two processes cannot both take the last move.
    const cap = cfgNumber(K.CAPTCHA_MAX_EXIT_MOVES_PER_BROWSER);
    const took = await db.execute(sql`
      UPDATE browsers SET captcha = captcha || jsonb_build_object('exit_moves', COALESCE((captcha ->> 'exit_moves')::int, 0) + 1)
       WHERE id = ${b.id} AND captcha IS NOT NULL AND COALESCE((captcha ->> 'exit_moves')::int, 0) < ${cap}::int
      RETURNING id`) as unknown as Array<{ id: string }>;
    if (!took.length) {
      emit(b, 'browser.captcha_limit_reached', { type: ch.type, host, scope: 'browser', limit: 'exit_moves', value: cap });
      return no('exit_move_limit', `this browser's exit moves (${cap}) are used up`);
    }
    const view = b.proxy;
    const deadline = t0 + EXIT_MOVE_DEADLINE_MS;
    let kept: { ip: string } | null = null;
    let moved = false;
    try {
      while (!kept && tries < EXIT_MOVE_TRIES && Date.now() < deadline) {
        tries++;
        await moveDeps.rotate(b.sandboxId);
        moved = true;
        const look = await moveDeps.look(b.sandboxId);
        if (exitKeepsIdentity(look, view)) kept = { ip: look.lookup!.ip! };
      }
    } catch (e) {
      console.warn(`[captcha] exit move of ${b.id} stopped: ${(e as Error).message}`);
    }
    if (!kept) {
      if (moved) {
        try { await moveDeps.restore(b.sandboxId, sbx.session); }
        catch (e) {
          console.error(`[captcha] ALERT ${b.id} could not go back to its exit after a move: ${(e as Error).message}`);
          return end(no('exit_move_failed', 'no other exit kept the browser\'s identity, and the browser could not go back to its own'));
        }
      }
      return end(no('no_matching_exit', `no other exit in ${view.country ?? 'the same country'} with the browser's timezone was found in ${tries} ${tries === 1 ? 'try' : 'tries'}; the browser keeps its exit`));
    }
    await db.execute(sql`UPDATE browsers SET proxy = proxy || jsonb_build_object('exit_ip', ${kept.ip}::text), updated_at = now() WHERE id = ${b.id}`);
    return end({ moved: true, exit_ip: kept.ip, tries, ms: Date.now() - t0 });
  } finally {
    moving.delete(b.id);
  }
}

// ── the solver's health ─────────────────────────────────────────────────────

const health = { lastBalance: null as number | null, checkedAt: 0, lastFailure: null as SolverCode | null, failures: 0, solves: 0 };
/** The CAPTCHA block of /metrics. */
export function captchaMetricsLines(): string[] {
  if (!solverConfigured()) return [];
  const low = health.lastBalance !== null && health.lastBalance < cfgNumber(K.CAPTCHA_LOW_BALANCE_USD) ? 1 : 0;
  return [
    '# HELP platinum_captcha_solver_balance_usd The CAPTCHA solver account balance at the last check (every 10 min); -1 = never read.',
    '# TYPE platinum_captcha_solver_balance_usd gauge',
    `platinum_captcha_solver_balance_usd ${health.lastBalance ?? -1}`,
    '# HELP platinum_captcha_solver_low_balance 1 while the balance is below browsers.captcha_low_balance_usd.',
    '# TYPE platinum_captcha_solver_low_balance gauge',
    `platinum_captcha_solver_low_balance ${low}`,
    '# HELP platinum_captcha_solver_unavailable_total Solves refused because the solver was down or out of balance, since start.',
    '# TYPE platinum_captcha_solver_unavailable_total counter',
    `platinum_captcha_solver_unavailable_total ${health.failures}`,
    '# HELP platinum_captcha_solves_total Solves settled as solved by this process, since start.',
    '# TYPE platinum_captcha_solves_total counter',
    `platinum_captcha_solves_total ${health.solves}`,
  ];
}

/** Reads the balance and alerts below the threshold. Never throws. */
export async function checkSolverBalance(): Promise<number | null> {
  if (!solverConfigured()) return null;
  try {
    const b = await solverBalance();
    health.lastBalance = b; health.checkedAt = Date.now();
    if (b < cfgNumber(K.CAPTCHA_LOW_BALANCE_USD)) console.error(`[captcha] ALERT the solver balance is low: $${b.toFixed(2)} (alert below $${cfgNumber(K.CAPTCHA_LOW_BALANCE_USD)})`);
    return b;
  } catch (e) {
    console.warn(`[captcha] balance check failed: ${e instanceof SolverError ? e.code : 'error'}`);
    return null;
  }
}

function solverDown(code: SolverCode): boolean {
  if (code !== 'solver_unavailable' && code !== 'solver_out_of_balance') return false;
  health.failures++; health.lastFailure = code;
  console.error(`[captcha] ALERT the solver refused a solve: ${code}`);
  return true;
}

// ── a solve ─────────────────────────────────────────────────────────────────

type SolveRow = typeof browserCaptchaSolves.$inferSelect;
const solutionAad = (orgId: string, id: string) => Buffer.from(`browser-captcha:${orgId}:${id}`);

export type SolveOutcome =
  | { id: string; status: 'solved'; type: CaptchaType; solution: Solution; price_usd: number }
  | { id: string; status: 'pending'; type: CaptchaType }
  | { id: string | null; status: 'failed'; type: CaptchaType; code: string; error: string };

/** How long one call holds the agent's request open before it answers `pending`. */
let HOLD_MS = 25_000;
/** Test-only: how long a call holds the agent open. */
export function __setCaptchaHoldForTests(ms: number | null): void { HOLD_MS = ms ?? 25_000; }
/**
 * How far apart two asks about a task start, at least, by the task's age: half a second for its first 10 s (a Turnstile
 * is ready in about 1.5 s), a second until 30 s (most solves end by then), then 3.5 s. The solver answers at most 120
 * asks per task and keeps a result 5 minutes: 20 + 20 + 78 = 118 asks at most. The solver we use holds an ask until the
 * task is ready, up to ~5.5 s (Dev, 2026-12-07: asks answered `ready` 1.1 to 4.4 s after they were sent), so an ask it
 * held that long is followed by the next at once (follow); the cadence matters only for one that answers at once.
 */
export const pollDelayMs = (ageMs: number): number => (ageMs < 10_000 ? 500 : ageMs < 30_000 ? 1000 : 3500);
/** The solver keeps a result for 5 minutes: a pending row older than this has none to fetch. */
const PENDING_MAX_MS = 6 * 60_000;

let sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Test-only. */
export function __setCaptchaSleepForTests(f: ((ms: number) => Promise<void>) | null): void {
  sleep = f ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
}

/** The caps, then the pending row, in one transaction under the org's lock. */
async function reserve(b: TokenBrowser, ch: Challenge, mode: CaptchaMode, price: { price: number; provider: number }, viaExit: boolean, tasks = 1):
  Promise<{ id: string } | { scope: 'browser' | 'org'; what: 'solves' | 'spend' | 'attempts'; limit: number }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`browser-captcha:${b.orgId}`}, 0))`);
    const bl = browserCaps(b.captcha);
    const [mine] = await tx.execute(sql`
      SELECT count(*)::int AS n, COALESCE(sum(price_micros), 0)::float8 AS spend FROM browser_captcha_solves
       WHERE browser_id = ${b.id} AND status IN ('pending', 'solved')`) as unknown as Array<{ n: number; spend: number }>;
    if (mine.n + 1 > bl.solves) return { scope: 'browser' as const, what: 'solves' as const, limit: bl.solves };
    // Every solve asked, failed ones too: a page that keeps showing CAPTCHAs the solver cannot
    // solve (free to the org) still cannot drive the solver without end.
    const [tried] = await tx.execute(sql`
      SELECT count(*)::int AS n FROM browser_captcha_solves
       WHERE browser_id = ${b.id} AND status IN ('pending', 'solved', 'failed')`) as unknown as Array<{ n: number }>;
    const attempts = cfgNumber(K.CAPTCHA_MAX_ATTEMPTS_PER_BROWSER);
    if (tried.n + 1 > attempts) return { scope: 'browser' as const, what: 'attempts' as const, limit: attempts };
    if (mine.spend + price.price > bl.spendMicros) return { scope: 'browser' as const, what: 'spend' as const, limit: bl.spendMicros };
    const ol = orgCaptchaCaps(b.orgId);
    const [org] = await tx.execute(sql`
      SELECT count(*)::int AS n, COALESCE(sum(price_micros), 0)::float8 AS spend FROM browser_captcha_solves
       WHERE org_id = ${b.orgId} AND status IN ('pending', 'solved')
         AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`) as unknown as Array<{ n: number; spend: number }>;
    if (org.n + 1 > ol.solvesPerDay) return { scope: 'org' as const, what: 'solves' as const, limit: ol.solvesPerDay };
    if (org.spend + price.price > ol.spendMicrosPerDay) return { scope: 'org' as const, what: 'spend' as const, limit: ol.spendMicrosPerDay };
    const id = `cap_${ulid()}`;
    await tx.insert(browserCaptchaSolves).values({
      id, orgId: b.orgId, browserId: b.id, sandboxId: b.sandboxId, type: ch.type, host: hostOf(ch.url), mode, status: 'pending',
      viaExit, priceMicros: price.price, providerMicros: price.provider * tasks,
    });
    return { id };
  });
}

/** A row as failed (free). Only a pending row moves. */
async function fail(row: { id: string; orgId: string; browserId: string; sandboxId: string | null; type: string; host: string | null }, code: string, error: string): Promise<boolean> {
  const moved = await db.update(browserCaptchaSolves).set({ status: 'failed', errorCode: code, updatedAt: new Date(), settledAt: new Date() })
    .where(and(eq(browserCaptchaSolves.id, row.id), eq(browserCaptchaSolves.status, 'pending'))).returning({ id: browserCaptchaSolves.id });
  if (moved.length) emit({ orgId: row.orgId, id: row.browserId, sandboxId: row.sandboxId }, 'browser.captcha_failed', { solve_id: row.id, type: row.type, host: row.host, code, error });
  return moved.length > 0;
}

/**
 * A pending row as solved, and its charge, in one transaction: the update moves only a pending row,
 * and the billing event's id is the solve's (bill_captcha:<browser>:<solve>), so a second settle of
 * the same solve (two processes, a replay, the sweep after a crash) bills nothing more.
 */
export async function settleSolved(id: string, solution: Solution, now: Date = new Date()): Promise<boolean> {
  const [row] = await db.select().from(browserCaptchaSolves).where(eq(browserCaptchaSolves.id, id)).limit(1);
  if (!row || row.status !== 'pending') return false;
  const sinks = configLoaded() ? billingSinks() : { metering: true, accumulators: false };
  const [{ debitScope, recordCharge }, { shipKeys }, { encryptWithAad }] = await Promise.all([lazy.meter(), lazy.ship(), lazy.secrets()]);
  const enforced = sinks.metering ? await debitScope([row.orgId], 'captcha-billing') : () => false;
  let won = false;
  const keys = await db.transaction(async (tx) => {
    const moved = await tx.update(browserCaptchaSolves).set({
      status: 'solved', solutionEnc: encryptWithAad(JSON.stringify(solution), solutionAad(row.orgId, row.id)),
      latencyMs: now.getTime() - row.createdAt.getTime(), updatedAt: now, settledAt: now,
    }).where(and(eq(browserCaptchaSolves.id, id), eq(browserCaptchaSolves.status, 'pending'))).returning({ id: browserCaptchaSolves.id });
    won = moved.length > 0;
    if (!moved.length || !sinks.metering) return [] as string[];
    return recordCharge(tx, {
      key: `captcha:${row.browserId}:${row.id}`, meter: 'captcha', kind: 'captcha',
      orgId: row.orgId, userId: null, sandboxId: row.sandboxId, eventType: 'browser.captcha_solve', sizeClass: row.type,
      quantity: 1, unitPriceMicros: row.priceMicros, ts: now,
      metadata: { browser_id: row.browserId, solve_id: row.id, type: row.type, host: row.host },
    }, { enforced: enforced(row.orgId), accumulators: sinks.accumulators });
  });
  if (!won) return false;
  if (keys.length) await shipKeys(keys).catch((e) => console.warn(`[captcha] ship ${id} deferred to the shipper: ${(e as Error).message}`));
  health.solves++;
  emit({ orgId: row.orgId, id: row.browserId, sandboxId: row.sandboxId }, 'browser.captcha_solved',
    { solve_id: row.id, type: row.type, host: row.host, mode: row.mode, method: 'solver', price_usd: row.priceMicros / 1e6, via_exit: row.viaExit });
  return true;
}

/**
 * Asks the solver about a row's task until it ends or `untilMs`. Asks are paced from the start of one to the start of
 * the next (pollDelayMs), never from an answer: the solver holds an ask until the task is ready, so a held ask is
 * followed by the next one at once and a ready task is seen the moment it is ready, not up to a delay later. `askNow`:
 * a task just made is asked about at once (that ask too is held until the task is ready); a task an earlier call
 * followed waits a delay first, as before, so the asks stay within the solver's 120 per task.
 */
async function follow(row: SolveRow, untilMs: number, askNow = false): Promise<SolveOutcome> {
  const ids = taskIdsOf(row.taskId);
  if (ids.length > 1) return followHedged(row, ids, untilMs, askNow);
  const type = row.type as CaptchaType;
  const born = new Date(row.createdAt).getTime();
  let next = askNow ? Date.now() : Date.now() + pollDelayMs(Date.now() - born);
  for (let i = 0; Date.now() < untilMs; i++) {
    if (next > Date.now()) await sleep(next - Date.now());
    const sent = Date.now();
    next = sent + pollDelayMs(sent - born);
    let st;
    try { st = await taskResult(type, row.taskId!); }
    catch (e) {
      // The solver did not answer this ask: the next one, or the sweep, asks again.
      if (e instanceof SolverError) continue;
      throw e;
    }
    if (st.status === 'ready') {
      await settleSolved(row.id, st.solution);
      return outcomeOf(row.id);
    }
    if (st.status === 'failed') {
      await fail(row, st.code, st.error);
      return { id: row.id, status: 'failed', type, code: st.code, error: st.error };
    }
  }
  return { id: row.id, status: 'pending', type };
}

/**
 * A hedged solve's row holds the ids of all its tasks, comma-joined (the solver's ids are UUIDs): one id is a solve as
 * before. Whitespace and empty parts are dropped.
 */
export const taskIdsOf = (taskId: string | null | undefined): string[] =>
  (taskId ?? '').split(',').map((t) => t.trim()).filter(Boolean);

/** The first of `ps` to resolve non-null, or null once all resolved null; the first rejection rejects. */
function firstOf<T>(ps: Promise<T | null>[]): Promise<T | null> {
  return new Promise((resolve, reject) => {
    let left = ps.length;
    if (!left) resolve(null);
    for (const p of ps) p.then((v) => { if (v !== null) resolve(v); else if (--left === 0) resolve(null); }, reject);
  });
}

/**
 * follow for a hedged solve (browsers.captcha_hedge): each task is asked about on its own, paced as follow paces one
 * (so each stays within the solver's 120 asks), and the first that is ready is the solve's answer, settled (and billed)
 * once. A task the solver failed drops out; the row fails only when every task failed (with the last one's code).
 * Past `untilMs` with none ready and some still working: pending, as for one task.
 */
async function followHedged(row: SolveRow, ids: string[], untilMs: number, askNow: boolean): Promise<SolveOutcome> {
  const type = row.type as CaptchaType;
  const born = new Date(row.createdAt).getTime();
  let over = false;
  const failures: Array<{ code: SolverCode; error: string }> = [];
  const one = async (taskId: string): Promise<{ solution: Solution } | null> => {
    let next = askNow ? Date.now() : Date.now() + pollDelayMs(Date.now() - born);
    while (!over && Date.now() < untilMs) {
      if (next > Date.now()) await sleep(next - Date.now());
      if (over) return null;
      const sent = Date.now();
      next = sent + pollDelayMs(sent - born);
      let st;
      try { st = await taskResult(type, taskId); }
      catch (e) {
        if (e instanceof SolverError) continue;
        throw e;
      }
      if (st.status === 'ready') return { solution: st.solution };
      if (st.status === 'failed') { failures.push({ code: st.code, error: st.error }); return null; }
    }
    return null;
  };
  let won: { solution: Solution } | null;
  try { won = await firstOf(ids.map(one)); }
  finally { over = true; }
  if (won) {
    await settleSolved(row.id, won.solution);
    return outcomeOf(row.id);
  }
  if (failures.length === ids.length) {
    const last = failures[failures.length - 1];
    await fail(row, last.code, last.error);
    return { id: row.id, status: 'failed', type, code: last.code, error: last.error };
  }
  return { id: row.id, status: 'pending', type };
}

/** A row as the agent reads it. */
async function outcomeOf(id: string): Promise<SolveOutcome> {
  const [r] = await db.select().from(browserCaptchaSolves).where(eq(browserCaptchaSolves.id, id)).limit(1);
  if (!r) return { id, status: 'failed', type: 'turnstile', code: 'not_found', error: 'no such solve' };
  const type = r.type as CaptchaType;
  if (r.status === 'solved') {
    if (!r.solutionEnc) return { id, status: 'failed', type, code: 'solution_expired', error: 'the solution was already taken and has expired' };
    const { decryptWithAad } = await lazy.secrets();
    return { id, status: 'solved', type, solution: JSON.parse(decryptWithAad(r.solutionEnc, solutionAad(r.orgId, r.id))), price_usd: r.priceMicros / 1e6 };
  }
  if (r.status === 'failed') return { id, status: 'failed', type, code: r.errorCode ?? 'solver_failed', error: 'the solve failed' };
  return { id, status: 'pending', type };
}

/**
 * One solve for a browser's agent: refused (free) when the org may not, the type is not priced,
 * an IP-bound type has no exit to go through, or a cap is reached; otherwise asked of the solver
 * and followed for up to HOLD_MS. A pending answer is asked again by id (pollSolve).
 */
export async function askSolve(b: TokenBrowser, ch: Challenge, mode: CaptchaMode): Promise<SolveOutcome> {
  const refuse = (code: string, error: string): SolveOutcome => {
    emit(b, 'browser.captcha_failed', { solve_id: null, type: ch.type, host: hostOf(ch.url), code, error });
    return { id: null, status: 'failed', type: ch.type, code, error };
  };
  if (!captchaSolvingEnabled(b.orgId) || !solverConfigured()) return refuse('solver_unavailable', 'CAPTCHA solving is not enabled for this organization');
  const { isOrgTombstoned } = await import('../orgTombstone');
  if (await isOrgTombstoned(b.orgId)) return refuse('organization_deleted', 'this organization has been deleted');
  const { getOrgSuspension } = await import('../orgSuspension');
  if (await getOrgSuspension(b.orgId)) return refuse('organization_suspended', 'this organization is suspended');
  const price = captchaPrice(ch);
  if (!price) return refuse('captcha_unsupported', `${ch.type} is not solved on this installation`);
  let proxy: string | null = null;
  if (IP_BOUND_TYPES.has(ch.type)) {
    try { proxy = await exitLookup(b); } catch { proxy = null; }
    if (!proxy && NEEDS_PROXY.has(ch.type)) {
      return refuse('needs_own_exit', `${ch.type} is bound to the browser's IP: it is solved only through a proxy of your own with captcha.share_custom_proxy (a managed exit is never given to the solver)`);
    }
  }
  // Hedged (browsers.captcha_hedge, the org's captchaHedge): this many tasks for the one CAPTCHA, the first answer taken.
  const tasks = captchaHedgeTasks(b.orgId, ch.type);
  const r = await reserve(b, ch, mode, price, !!proxy, tasks);
  if (!('id' in r)) {
    const error = `the ${r.scope}'s CAPTCHA ${r.what === 'solves' ? 'solve' : r.what === 'attempts' ? 'attempt' : 'spend'} limit (${r.what === 'spend' ? `$${(r.limit / 1e6).toFixed(4)}` : r.limit}${r.scope === 'org' ? ' per day' : ''}) is reached`;
    emit(b, 'browser.captcha_limit_reached', { type: ch.type, host: hostOf(ch.url), scope: r.scope, limit: r.what, value: r.what === 'spend' ? r.limit / 1e6 : r.limit });
    return { id: null, status: 'failed', type: ch.type, code: 'captcha_limit_reached', error };
  }
  const base = { id: r.id, orgId: b.orgId, browserId: b.id, sandboxId: b.sandboxId, type: ch.type, host: hostOf(ch.url) };
  let task: Awaited<ReturnType<typeof createTask>>;
  let others: Array<Awaited<ReturnType<typeof createTask>>> = [];
  try {
    if (tasks <= 1) task = await createTask(ch, proxy);
    else {
      // Every task asked at once; the solve goes on with those the solver took, and fails only when it took none.
      const made = await Promise.allSettled(Array.from({ length: tasks }, () => createTask(ch, proxy)));
      const took = made.flatMap((m) => (m.status === 'fulfilled' ? [m.value] : []));
      if (!took.length) throw (made[0] as PromiseRejectedResult).reason;
      // A task the solver refused beside one it took still says why (out of balance, rate-limited, key refused).
      for (const m of made) if (m.status === 'rejected') solverDown(m.reason instanceof SolverError ? m.reason.code : 'solver_unavailable');
      [task, ...others] = took;
    }
  }
  catch (e) {
    const code = e instanceof SolverError ? e.code : 'solver_unavailable';
    const error = e instanceof SolverError ? e.message : 'the solver is unavailable';
    solverDown(code);
    await fail(base, code, error);
    return { id: r.id, status: 'failed', type: ch.type, code, error };
  }
  const ids = [task, ...others].map((t) => t.taskId).filter(Boolean);
  // The most the provider can charge: one solve per task it took (reserve wrote it for every task asked).
  const charged = others.length + 1 < tasks ? { providerMicros: price.provider * (others.length + 1) } : {};
  await db.update(browserCaptchaSolves).set({ taskId: ids.join(',') || null, ...charged, updatedAt: new Date() }).where(eq(browserCaptchaSolves.id, r.id));
  const atOnce = [task, ...others].find((t) => t.solution);
  if (atOnce) { await settleSolved(r.id, atOnce.solution!); return outcomeOf(r.id); }
  const [row] = await db.select().from(browserCaptchaSolves).where(eq(browserCaptchaSolves.id, r.id)).limit(1);
  return follow(row, Date.now() + HOLD_MS, true);
}

/** The agent asks again about a pending solve. */
export async function pollSolve(b: TokenBrowser, id: string): Promise<SolveOutcome | null> {
  const [row] = await db.select().from(browserCaptchaSolves)
    .where(and(eq(browserCaptchaSolves.id, id), eq(browserCaptchaSolves.browserId, b.id))).limit(1);
  if (!row) return null;
  if (row.status !== 'pending' || !row.taskId) return outcomeOf(id);
  return follow(row, Date.now() + HOLD_MS);
}

/** Where a hedged solve's tasks are, for the sweep: ready when one is, failed when every one is (the last code),
 *  processing otherwise; a task the solver did not answer about throws, as one task's ask does (asked again next pass). */
async function hedgedState(type: CaptchaType, ids: string[]): Promise<Awaited<ReturnType<typeof taskResult>>> {
  const sts = await Promise.allSettled(ids.map((id) => taskResult(type, id)));
  const ready = sts.find((x) => x.status === 'fulfilled' && x.value.status === 'ready');
  if (ready) return (ready as PromiseFulfilledResult<Awaited<ReturnType<typeof taskResult>>>).value;
  const unanswered = sts.find((x) => x.status === 'rejected');
  if (unanswered) throw (unanswered as PromiseRejectedResult).reason;
  const failed = sts.filter((x) => x.status === 'fulfilled' && x.value.status === 'failed');
  if (failed.length === ids.length) return (failed[failed.length - 1] as PromiseFulfilledResult<Awaited<ReturnType<typeof taskResult>>>).value;
  return { status: 'processing' };
}

/**
 * Pending solves nobody follows any more (a control plane that stopped mid-solve, an agent that
 * went away): asked of the solver again, settled (and billed once) or failed (free). A row whose
 * task the solver can no longer have is failed; a row that never got its task id, after 2 minutes.
 * Solutions are dropped 10 minutes after they settle. Safe in every process at once: each move
 * is conditional on the row still being pending.
 */
export async function sweepCaptchaSolves(now = Date.now()): Promise<{ settled: number; failed: number }> {
  const out = { settled: 0, failed: 0 };
  const rows = await db.select().from(browserCaptchaSolves)
    .where(and(eq(browserCaptchaSolves.status, 'pending'), sql`${browserCaptchaSolves.updatedAt} < ${new Date(now - 30_000).toISOString()}::timestamptz`))
    .orderBy(browserCaptchaSolves.updatedAt).limit(100);
  for (const row of rows) {
    const age = now - row.createdAt.getTime();
    if (!row.taskId) {
      if (age > 120_000 && await fail(row, 'interrupted', 'the solve was interrupted before the solver took it')) out.failed++;
      continue;
    }
    if (age > PENDING_MAX_MS) { if (await fail(row, 'solver_timeout', 'the solver took too long')) out.failed++; continue; }
    try {
      const ids = taskIdsOf(row.taskId);
      const st = ids.length > 1 ? await hedgedState(row.type as CaptchaType, ids) : await taskResult(row.type as CaptchaType, row.taskId);
      if (st.status === 'ready') { if (await settleSolved(row.id, st.solution)) out.settled++; }
      else if (st.status === 'failed') { if (await fail(row, st.code, st.error)) out.failed++; }
      else await db.update(browserCaptchaSolves).set({ updatedAt: new Date() }).where(and(eq(browserCaptchaSolves.id, row.id), eq(browserCaptchaSolves.status, 'pending')));
    } catch { /* the solver did not answer: the next pass asks again */ }
  }
  await db.execute(sql`UPDATE browser_captcha_solves SET solution_enc = NULL
    WHERE solution_enc IS NOT NULL AND settled_at < ${new Date(now - 10 * 60_000).toISOString()}::timestamptz`);
  return out;
}

let loops: ReturnType<typeof setInterval>[] = [];
/** The sweep every 30 s and the balance check every 10 min, in each control-plane process. */
export function startCaptchaLoops(): void {
  if (loops.length || !solverConfigured()) return;
  loops = [
    setInterval(() => { sweepCaptchaSolves().catch((e) => console.warn(`[captcha] sweep: ${(e as Error).message}`)); }, 30_000),
    setInterval(() => { void checkSolverBalance(); }, 10 * 60_000),
  ];
  for (const t of loops) (t as { unref?: () => void }).unref?.();
  void checkSolverBalance();
}

// ── the agent's own reports ─────────────────────────────────────────────────

/** What the agent passes in the browser itself and never asks the solver for: DataDome's "slide right"
 *  CAPTCHA (the slide rung). Reported and kept as free rows, never a solver type (ChallengeBody). */
export const AGENT_ONLY_TYPES = ['datadome'] as const;

export const AgentEventBody = z.object({
  event: z.enum(['captcha.detected', 'captcha.solved', 'captcha.failed']),
  type: z.enum([...CAPTCHA_TYPES, ...AGENT_ONLY_TYPES]),
  url: S(4096),
  method: z.enum(['waited']).optional(),
  ms: z.number().int().min(0).max(3_600_000).optional(),
  // A free pass the click rung earned: how many clicks on the challenge page's checkbox it took.
  clicks: z.number().int().min(0).max(10).optional(),
  // The rung that earned a free pass (the agent's ladder): the slide's (DataDome's slider, dragged in the
  // browser) is said in the webhook; the wait's and the click's are as before (`clicks` says the click's).
  rung: z.enum(['wait', 'click', 'slide']).optional(),
  // passed_meanwhile: a solve carried to a widget that passed by itself meanwhile (guest/captcha-agent.cjs land): not used.
  code: z.enum(['captcha_repeats', 'clearance_rejected', 'page_navigated', 'passed_meanwhile', 'slide_rejected']).optional(),
  solve_id: S(64).optional(),
  reason: S(300).optional(),
});

const reportWindows = new Map<string, { start: number; n: number }>();
const REPORTS_PER_MINUTE = 120;
function allowReport(id: string, now = Date.now()): boolean {
  const w = reportWindows.get(id);
  if (!w || now - w.start >= 60_000) {
    if (reportWindows.size > 10_000) for (const [k, v] of reportWindows) if (now - v.start >= 60_000) reportWindows.delete(k);
    reportWindows.set(id, { start: now, n: 1 });
    return true;
  }
  return ++w.n <= REPORTS_PER_MINUTE;
}

/** A free pass (the wait rung, the click rung: `clicks`, or the slide rung: `rung`) is kept as a row of its own, for the encounter counts;
 *  it is never billed. The rest are events only. */
async function agentReport(b: TokenBrowser, ev: z.infer<typeof AgentEventBody>): Promise<void> {
  const host = hostOf(ev.url);
  if (ev.event === 'captcha.detected') { emit(b, 'browser.captcha_detected', { type: ev.type, host, mode: b.captcha.solve }); return; }
  if (ev.event === 'captcha.solved' && ev.method === 'waited') {
    const id = `cap_${ulid()}`;
    await db.insert(browserCaptchaSolves).values({ id, orgId: b.orgId, browserId: b.id, sandboxId: b.sandboxId, type: ev.type, host,
      mode: b.captcha.solve, status: 'passed', latencyMs: ev.ms ?? null, settledAt: new Date() });
    emit(b, 'browser.captcha_solved', { solve_id: id, type: ev.type, host, mode: b.captcha.solve, method: 'waited', price_usd: 0, ...(ev.clicks ? { clicks: ev.clicks } : {}),
      ...(ev.rung === 'slide' ? { rung: 'slide' } : {}) });
    return;
  }
  if (ev.event === 'captcha.failed' && ev.code) {
    // A solve the agent dropped because its page went away (page_navigated), or carried to a widget that had passed by
    // itself meanwhile (passed_meanwhile): its row says so. It stays solved and billed (the solver charged for it); the
    // code is what tells a paid solve that was used from one that was not.
    if ((ev.code === 'page_navigated' || ev.code === 'passed_meanwhile') && ev.solve_id) {
      await db.update(browserCaptchaSolves).set({ errorCode: ev.code, updatedAt: new Date() })
        .where(and(eq(browserCaptchaSolves.id, ev.solve_id), eq(browserCaptchaSolves.browserId, b.id), eq(browserCaptchaSolves.status, 'solved')));
    }
    // The widget did pass (free, browser.captcha_solved): no captcha_failed for it, only the solve's row says it was unused.
    if (ev.code !== 'passed_meanwhile') {
      emit(b, 'browser.captcha_failed', { solve_id: ev.solve_id ?? null, type: ev.type, host, code: ev.code, error: ev.reason ?? ev.code });
    }
  }
}

// ── routes ──────────────────────────────────────────────────────────────────

export const GUEST_PREFIX = '/v1/browser-captcha';

const solveOut = (o: SolveOutcome) => o.status === 'solved'
  ? { id: o.id, status: o.status, type: o.type, solution: o.solution, price_usd: o.price_usd }
  : o.status === 'pending' ? { id: o.id, status: o.status, type: o.type }
  : { id: o.id, status: o.status, type: o.type, code: o.code, error: o.error };

/** The agent's routes: public, mounted before the /v1/* API-key middleware; the per-browser token is the auth. */
export const captchaGuestRoute = new Hono()
  .use(`${GUEST_PREFIX}/*`, async (c, next) => {
    const auth = c.req.header('authorization') ?? '';
    const b = auth.startsWith('Bearer ') ? await browserForToken(auth.slice(7).trim()) : null;
    if (!b) return c.json({ error: 'invalid token', code: 'unauthorized' }, 401);
    if (await isOrgTombstoned(b.orgId)) return c.json({ error: 'organization has been deleted', code: 'organization_deleted' }, 401);
    if (await getOrgSuspension(b.orgId)) return c.json({ error: 'this organization is suspended', code: 'organization_suspended' }, 403);
    c.set('captchaBrowser' as never, b as never);
    await next();
  })
  .post(`${GUEST_PREFIX}/solves`, async (c) => {
    const b = withCaptcha(c.get('captchaBrowser' as never) as GuestBrowser);
    if (!b) return c.json({ error: 'this browser was created without captcha', code: 'captcha_off' }, 409);
    const body = await c.req.json().catch(() => null) as { challenge?: unknown; manual?: unknown } | null;
    const p = ChallengeBody.safeParse(body?.challenge);
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? 'bad challenge', code: 'bad_request' }, 400);
    const manual = body?.manual === true;
    // auto solves only for an auto browser; a manual pass only while its POST .../captcha/solve runs.
    if (manual ? !((b.captcha.manual_until ?? 0) > Date.now()) : b.captcha.solve !== 'auto') {
      return c.json({ error: 'this browser solves CAPTCHAs only when asked', code: 'captcha_not_requested' }, 409);
    }
    return c.json(solveOut(await askSolve(b, p.data as Challenge, manual ? 'manual' : 'auto')));
  })
  .get(`${GUEST_PREFIX}/solves/:id`, async (c) => {
    const b = withCaptcha(c.get('captchaBrowser' as never) as GuestBrowser);
    if (!b) return c.json({ error: 'this browser was created without captcha', code: 'captcha_off' }, 409);
    const o = await pollSolve(b, c.req.param('id'));
    return o ? c.json(solveOut(o)) : c.json({ error: 'no such solve', code: 'not_found' }, 404);
  })
  .post(`${GUEST_PREFIX}/exit`, async (c) => {
    const b = withCaptcha(c.get('captchaBrowser' as never) as GuestBrowser);
    if (!b) return c.json({ error: 'this browser was created without captcha', code: 'captcha_off' }, 409);
    const p = z.object({ type: z.enum(CAPTCHA_TYPES), url: S(4096) }).safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? 'bad request', code: 'bad_request' }, 400);
    // Only the auto ladder moves an exit: a manual browser's client decides for itself.
    if (b.captcha.solve !== 'auto' || !captchaSolvingEnabled(b.orgId)) {
      return c.json({ error: 'this browser solves CAPTCHAs only when asked', code: 'captcha_not_requested' }, 409);
    }
    return c.json(await moveCaptchaExit(b, p.data));
  })
  .post(`${GUEST_PREFIX}/events`, async (c) => {
    const g = c.get('captchaBrowser' as never) as GuestBrowser;
    const p = AgentEventBody.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? 'bad event', code: 'bad_request' }, 400);
    if (!allowReport(g.id)) { c.header('Retry-After', '60'); return c.json({ error: 'too many events for this browser', code: 'rate_limited' }, 429); }
    const b = withCaptcha(g);
    if (b) await agentReport(b, p.data);
    return c.json({ ok: true });
  })
  // First-page block recovery (blockRecovery.ts): the site refused the browser's exit; the answer comes
  // once one switch was made (a new checked exit, or the host direct where the org allows it), or why not.
  .post(`${GUEST_PREFIX}/recover`, async (c) => {
    const b = withCaptcha(c.get('captchaBrowser' as never) as GuestBrowser);
    if (!b) return c.json({ error: 'this browser was created without captcha', code: 'captcha_off' }, 409);
    const { RecoverBody, recoverFromBlock } = await import('./blockRecovery');
    const p = RecoverBody.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? 'bad request', code: 'bad_request' }, 400);
    if (!allowReport(b.id)) { c.header('Retry-After', '60'); return c.json({ error: 'too many reports for this browser', code: 'rate_limited' }, 429); }
    return c.json(await recoverFromBlock(b, p.data));
  })
  // The page after a switch: passed or blocked again. The route is remembered for the org and host,
  // only for the host this browser switched for (blockRecovery.ts recoveryResult).
  .post(`${GUEST_PREFIX}/recover/result`, async (c) => {
    const b = withCaptcha(c.get('captchaBrowser' as never) as GuestBrowser);
    if (!b) return c.json({ error: 'this browser was created without captcha', code: 'captcha_off' }, 409);
    const { RecoverResultBody, recoveryResult } = await import('./blockRecovery');
    const p = RecoverResultBody.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? 'bad request', code: 'bad_request' }, 400);
    if (!allowReport(b.id)) { c.header('Retry-After', '60'); return c.json({ error: 'too many reports for this browser', code: 'rate_limited' }, 429); }
    const kept = await recoveryResult(b, p.data.url, p.data.ok);
    return kept ? c.json({ ok: true }) : c.json({ error: 'no switch of this browser was made for that host', code: 'no_change' }, 409);
  })
  // The platform rung (platformAuto.ts): the page after a switch passed or was refused again; a pass is remembered for
  // the org and host, a refusal of the remembered platform forgets it. Only for a browser created with the rung.
  .post(`${GUEST_PREFIX}/platform`, async (c) => {
    const b = withCaptcha(c.get('captchaBrowser' as never) as GuestBrowser);
    if (!b) return c.json({ error: 'this browser was created without captcha', code: 'captcha_off' }, 409);
    if (!b.captcha.platform_auto) return c.json({ error: 'this browser was created without the platform rung', code: 'platform_auto_off' }, 409);
    const { PlatformResultBody, rememberPlatform } = await import('./platformAuto');
    const p = PlatformResultBody.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? 'bad request', code: 'bad_request' }, 400);
    if (!allowReport(b.id)) { c.header('Retry-After', '60'); return c.json({ error: 'too many reports for this browser', code: 'rate_limited' }, 429); }
    const host = hostOf(p.data.url);
    if (!host) return c.json({ error: 'url has no host', code: 'bad_request' }, 400);
    await rememberPlatform(b.orgId, host, p.data.platform, p.data.ok);
    return c.json({ ok: true });
  })
  // mode "auto" (auto.ts): the agent's verdict blocked a page; the answer is the browser's next
  // egress, applied before it answers ("reload"), or why there is none.
  .post(`${GUEST_PREFIX}/egress`, async (c) => {
    const b = c.get('captchaBrowser' as never) as GuestBrowser;
    if (!b.auto) return c.json({ error: 'this browser is not in mode "auto"', code: 'auto_off' }, 409);
    const { EgressBody, egressForBlock } = await import('./auto');
    const p = EgressBody.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? 'bad request', code: 'bad_request' }, 400);
    if (!allowReport(b.id)) { c.header('Retry-After', '60'); return c.json({ error: 'too many reports for this browser', code: 'rate_limited' }, 429); }
    return c.json(await egressForBlock({ id: b.id, orgId: b.orgId, sandboxId: b.sandboxId, auto: b.auto }, p.data.url, p.data.signal, p.data.direct_ok ?? [], p.data.egress));
  })
  // The page after a move passed the verdict: the host is remembered for the org, only for a host
  // this browser was moved for and while the org has auto (auto.ts rememberRoute).
  .post(`${GUEST_PREFIX}/egress/worked`, async (c) => {
    const b = c.get('captchaBrowser' as never) as GuestBrowser;
    if (!b.auto) return c.json({ error: 'this browser is not in mode "auto"', code: 'auto_off' }, 409);
    const { WorkedBody, rememberRoute } = await import('./auto');
    const p = WorkedBody.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? 'bad request', code: 'bad_request' }, 400);
    if (!allowReport(b.id)) { c.header('Retry-After', '60'); return c.json({ error: 'too many reports for this browser', code: 'rate_limited' }, 429); }
    const kept = await rememberRoute({ id: b.id, orgId: b.orgId, sandboxId: b.sandboxId, auto: b.auto }, p.data.url, p.data.signal ?? null);
    return kept ? c.json({ ok: true }) : c.json({ error: 'no move of this browser was made for that host', code: 'no_change' }, 409);
  })
  // Clean loads on the exit: enough of them take the browser back to the datacenter address (auto.ts egressForClean).
  .post(`${GUEST_PREFIX}/egress/clean`, async (c) => {
    const b = c.get('captchaBrowser' as never) as GuestBrowser;
    if (!b.auto) return c.json({ error: 'this browser is not in mode "auto"', code: 'auto_off' }, 409);
    const { CleanBody, egressForClean } = await import('./auto');
    const p = CleanBody.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: p.error.issues[0]?.message ?? 'bad request', code: 'bad_request' }, 400);
    if (!allowReport(b.id)) { c.header('Retry-After', '60'); return c.json({ error: 'too many reports for this browser', code: 'rate_limited' }, 429); }
    return c.json(await egressForClean({ id: b.id, orgId: b.orgId, sandboxId: b.sandboxId, auto: b.auto }, p.data.hosts));
  })
  // The browser's egress as it is now: what an agent (re)started in the guest works from, never the
  // egress its config was written with at create, and what it asks on the exit to learn of a return
  // past the residential budget (auto.ts egressNow).
  .get(`${GUEST_PREFIX}/egress`, async (c) => {
    const b = c.get('captchaBrowser' as never) as GuestBrowser;
    if (!b.auto) return c.json({ error: 'this browser is not in mode "auto"', code: 'auto_off' }, 409);
    const { egressNow } = await import('./auto');
    return c.json(await egressNow({ id: b.id, orgId: b.orgId, sandboxId: b.sandboxId, auto: b.auto }));
  });

// ── the guest side of a create, and a manual pass ───────────────────────────

/** How long the create waits for the agent to say it runs. */
const AGENT_READY_WAIT_S = 20;

/** The agent's config (guest/captcha-agent.cjs): where it asks, its token, how it solves; `nonce`, a
 *  warm-pool claim's, which the agent names in its start line (startPreinstalledCaptchaAgent). */
function agentConfig(token: string, s: CaptchaSettings | null, auto: AutoState | null, opts: { recover?: boolean; ladder?: boolean; cf?: boolean; px?: boolean; nonce?: string; platformAuto?: PlatformAutoConfig | null } = {}): string {
  let wait: Record<string, unknown> = {};
  try { wait = cfgJson<Record<string, unknown>>(K.CAPTCHA_WAIT_MS) ?? {}; } catch { /* the agent's own */ }
  // A clicking browser's Turnstile wait is its click window (guest/captcha-agent.cjs waitFor), written out whole: an agent
  // from before turnstile_click (a warm pool's, placed before a deploy and only handed this config at its claim) reads
  // only `turnstile`, and would otherwise lose the free click.
  if (s?.click && s.solve === 'auto' && typeof wait.turnstile_click === 'number') {
    wait = { ...wait, turnstile: Math.max(Number(wait.turnstile) || 0, wait.turnstile_click) };
  }
  // `egress`: an auto browser's egress at start; the agent then watches every page for blocks
  // (auto.ts) and resets Chromium's connections after a change. Absent for a fixed egress.
  const egress = auto && auto.egress !== 'fixed' ? auto.egress : undefined;
  // `recover`: first-page block recovery (blockRecovery.ts), never beside auto's own egress ladder.
  // `click`: the auto ladder's click rung on a Cloudflare challenge page (captchaClickEnabled at create).
  // `slide`: the auto ladder's slide rung on DataDome's "slide right" CAPTCHA (captchaSlideEnabled at create).
  // `carry`: the agent's carry of a solve whose page went away (captchaCarryEnabled at create).
  const recover = !!opts.recover && !!s && !egress;
  // `recover_switches`, `recover_budget_ms`: recovery's exit ladder (browserBlockLadder, blockRecovery.ts); absent,
  // the agent takes one exit per site, as before.
  const ladder = recover && !!opts.ladder;
  // `recover_cf`: recovery also switches the exit of a page Cloudflare's edge refused outright (browserBlockCloudflare,
  // classifyBlock cloudflare_block); absent, such a page is left as it is, as before.
  const cf = recover && !!opts.cf;
  // `recover_px`: recovery also switches the exit once for a page PerimeterX answered with its press-and-hold challenge
  // (browserBlockPerimeterX, classifyBlock perimeterx_block), without the ladder; absent, only the ladder does, as before.
  const px = recover && !!opts.px;
  return JSON.stringify({ endpoint: publicApiUrl().replace(/\/+$/, ''), token, mode: s?.solve ?? 'off', wait,
    ...(s?.click && s.solve === 'auto' ? { click: true } : {}), ...(s?.slide && s.solve === 'auto' ? { slide: true } : {}),
    ...(s?.carry && s.solve === 'auto' ? { carry: true } : {}),
    ...(egress ? { egress, reset_sockets: true } : {}),
    ...(recover ? { recover: true } : {}), ...(ladder ? { recover_switches: RECOVER_LADDER.switches, recover_budget_ms: RECOVER_LADDER.budgetMs } : {}),
    ...(cf ? { recover_cf: true } : {}), ...(px ? { recover_px: true } : {}),
    ...(opts.nonce ? { nonce: opts.nonce } : {}),
    // `platform_auto`: the platform rung (browsers/platformAuto.ts), for a browser created with it.
    ...(s?.platform_auto && opts.platformAuto ? { platform_auto: opts.platformAuto } : {}) });
}

// ── a warm pool's browser: the agent ahead of its config ────────────────────

/** How long a fill waits for the agent it put in place to say it idles (the supervisor's loop looks each second). */
const AGENT_IDLE_WAIT_S = 8;
/** How long a claim waits for the idle agent to start on its config: it reads it at once (a few ms). */
const AGENT_CLAIM_WAIT_MS = 5_000;

/**
 * A warm-pool fill of an org that may ask for CAPTCHA solving (browsers/service.ts fillPoolBrowser): the
 * agent goes in before the browser has an owner, with no config and no token (image.ts
 * captchaAgentIdleCmd), and the supervisor runs it idle: it waits for a config and touches nothing of
 * the browser meanwhile. A claim with CAPTCHA solving then only writes the config
 * (startPreinstalledCaptchaAgent), instead of the agent, its config, the supervisor's next look and a
 * node start. True when the agent idles; false leaves the browser as any other (a claim installs the
 * agent the regular way).
 */
export async function preinstallCaptchaAgent(sandboxId: string): Promise<boolean> {
  try {
    await writeFile(sandboxId, `${CAPTCHA_AGENT_FILE}.new`, Buffer.from(CAPTCHA_AGENT_JS), 0o644, 30_000);
    const r = await execInvm(sandboxId, captchaAgentIdleCmd(AGENT_IDLE_WAIT_S), AGENT_IDLE_WAIT_S * 1000 + 15_000);
    return (r?.exit_code ?? 1) === 0;
  } catch { return false; }
}

/**
 * A warm-pool claim's CAPTCHA solving on a browser whose agent idles (preinstallCaptchaAgent): writes the
 * config, the token in it, beside its place (root's, 0600), then puts it in place and waits for the
 * agent's start line naming this claim's nonce (image.ts captchaAgentClaimCmd). 'absent': no idle agent
 * there (nothing written stays), and the caller installs it the regular way (installCaptchaAgent). An
 * agent that does not start is the regular install's failure: browser_captcha_failed.
 */
export async function startPreinstalledCaptchaAgent(sandboxId: string, browserId: string, token: string, s: CaptchaSettings,
  opts: { recover?: boolean; ladder?: boolean; cf?: boolean; px?: boolean; platformAuto?: PlatformAutoConfig | null } = {}): Promise<'started' | 'absent'> {
  const nonce = browserId.slice(-12) + Date.now().toString(36);
  let code = -1;
  try {
    await writeFile(sandboxId, `${CAPTCHA_CONFIG}.new`, Buffer.from(agentConfig(token, s, null, { recover: opts.recover, ladder: opts.ladder, cf: opts.cf, px: opts.px, nonce, platformAuto: opts.platformAuto })), 0o600, 30_000);
    const r = await execInvm(sandboxId, captchaAgentClaimCmd(nonce, AGENT_CLAIM_WAIT_MS), AGENT_CLAIM_WAIT_MS + 15_000);
    code = r?.exit_code ?? -1;
  } catch { /* reported below */ }
  if (code === 0) return 'started';
  if (code === 5) return 'absent';
  throw new CaptchaError(500, 'browser_captcha_failed', 'CAPTCHA solving could not be started in the browser');
}

/**
 * Puts the agent and its config into the guest, root's (the config 0600: the token stays out of
 * the browser user's reach), and proves the supervisor runs it (image.ts captchaAgentInstallCmd).
 * The agent goes first, so the supervisor's loop never starts the config without it.
 */
export async function installCaptchaAgent(sandboxId: string, token: string, s: CaptchaSettings | null, auto: AutoState | null = null,
  opts: { recover?: boolean; ladder?: boolean; cf?: boolean; px?: boolean; platformAuto?: PlatformAutoConfig | null } = {}): Promise<void> {
  const config = agentConfig(token, s, auto, { recover: opts.recover, ladder: opts.ladder, cf: opts.cf, px: opts.px, platformAuto: opts.platformAuto });
  let ok = false;
  try {
    await writeFile(sandboxId, `${CAPTCHA_AGENT_FILE}.new`, Buffer.from(CAPTCHA_AGENT_JS), 0o644, 30_000);
    // Beside its place, moved in by the command (never half-written where an agent already running reads it).
    await writeFile(sandboxId, `${CAPTCHA_CONFIG}.new`, Buffer.from(config), 0o600, 30_000);
    const r = await execInvm(sandboxId, captchaAgentInstallCmd(AGENT_READY_WAIT_S), AGENT_READY_WAIT_S * 1000 + 15_000);
    ok = (r?.exit_code ?? 1) === 0;
  } catch { /* reported below */ }
  // 500, never 502: the edge swaps a 502's body for its own page (browsers/service.ts initFailed).
  if (!ok) throw new CaptchaError(500, 'browser_captcha_failed', 'CAPTCHA solving could not be started in the browser');
}

/** POST /v1/browsers/:id/captcha/solve body. */
/** How long one manual pass may take (a slow solve is ~60 s). */
const MANUAL_PASS_MS = 120_000;

/** One pass of the browser's agent over its open pages, now: each open CAPTCHA solved. */
export async function manualSolve(row: { id: string; orgId: string; sandboxId: string | null; captcha: CaptchaSettings | null },
  body: z.infer<typeof ManualSolveBody>): Promise<{ captchas: unknown[] }> {
  if (!row.captcha) throw new CaptchaError(409, 'captcha_off', 'this browser was created without captcha; create it with captcha: {solve: "manual"} or "auto"');
  if (!captchaSolvingEnabled(row.orgId)) throw new CaptchaError(403, 'captcha_solving_not_enabled', 'CAPTCHA solving is not enabled for this organization');
  if (!row.sandboxId) throw new CaptchaError(409, 'browser_not_ready', 'the browser is not running');
  const until = Date.now() + MANUAL_PASS_MS;
  await db.update(browsers).set({ captcha: sql`${browsers.captcha} || ${JSON.stringify({ manual_until: until })}::jsonb` })
    .where(eq(browsers.id, row.id));
  try {
    const r = await execInvm(row.sandboxId, captchaOnceCmd(JSON.stringify(body)), MANUAL_PASS_MS + 10_000);
    const line = String(r?.stdout ?? '').trim().split('\n').pop() ?? '';
    let parsed: { captchas?: unknown[] } | null = null;
    try { parsed = JSON.parse(line); } catch { parsed = null; }
    if (!parsed || !Array.isArray(parsed.captchas)) throw new CaptchaError(500, 'browser_captcha_failed', 'the browser\'s CAPTCHA agent did not answer');
    return { captchas: parsed.captchas };
  } finally {
    await db.update(browsers).set({ captcha: sql`${browsers.captcha} - 'manual_until'` }).where(eq(browsers.id, row.id)).catch(() => {});
  }
}

/** GET /v1/browsers/:id/captcha: the settings, the totals and the latest solves. */
export async function captchaReport(row: { id: string; captcha: CaptchaSettings | null }, limit = 50) {
  const totals = await db.execute(sql`
    SELECT status, count(*)::int AS n, COALESCE(sum(price_micros) FILTER (WHERE status = 'solved'), 0)::float8 AS spend
      FROM browser_captcha_solves WHERE browser_id = ${row.id} GROUP BY status`) as unknown as Array<{ status: string; n: number; spend: number }>;
  const by = Object.fromEntries(Array.from(totals).map((t) => [t.status, t]));
  const solves = await db.select().from(browserCaptchaSolves).where(eq(browserCaptchaSolves.browserId, row.id))
    .orderBy(desc(browserCaptchaSolves.createdAt)).limit(Math.max(1, Math.min(200, limit)));
  return {
    settings: captchaView(row.captcha),
    totals: {
      solved: by.solved?.n ?? 0, passed: by.passed?.n ?? 0, failed: by.failed?.n ?? 0, pending: by.pending?.n ?? 0,
      spend_usd: (by.solved?.spend ?? 0) / 1e6, exit_moves: row.captcha?.exit_moves ?? 0,
    },
    solves: solves.map((s) => ({
      id: s.id, type: s.type, host: s.host, mode: s.mode, status: s.status, method: s.status === 'passed' ? 'waited' : 'solver',
      code: s.errorCode, via_exit: s.viaExit,
      charge_id: s.status === 'solved' ? `bill_captcha:${s.browserId}:${s.id}` : null, price_usd: s.status === 'solved' ? s.priceMicros / 1e6 : 0,
      latency_ms: s.latencyMs, created_at: s.createdAt.toISOString(), settled_at: s.settledAt?.toISOString() ?? null,
    })),
  };
}
