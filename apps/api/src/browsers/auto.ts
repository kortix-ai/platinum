// Browser mode "auto" (docs/browsers-auto.md): a browser without a saved profile picks its own
// egress, moves when a site blocks it, and goes back when the block is behind it. The caller says
// only `mode: "auto"`; whatever it gives besides (proxy, captcha, headful, fingerprint) is an
// override auto leaves alone. A browser from a saved profile is never auto: a profile keeps the
// egress it was created with for life (its managed country and sticky exit, or direct), because a
// signed-in account that changes address mid-session reads as a stolen session.
//
// Who does what:
//   - the guest's page agent (guest/captcha-agent.cjs) gives each top document a verdict from its
//     HTTP status and the challenge markers in their places (a bot manager's script, iframe or
//     element ids; never free text in the page) and reports a block here;
//   - this module decides the browser's next egress (decideEgress), takes a residential exit the way
//     a managed create does (the exit race, residentialGrants exitRaceCandidates + exitRace.ts
//     raceExits: an exit answering from the browser's country, checked before anything is pushed),
//     applies it as the sandbox's network policy, and answers the agent;
//   - the agent resets Chromium's connections after a whole-browser move (a connection pooled on the
//     old egress never reaches the new one) and loads the page again.
//
// The ladder of one browser (CAPTCHAs are the captcha ladder's, captcha.ts):
//   direct (the datacenter address: no residential bytes, ~2x faster)
//     → a site blocks it: the whole browser moves to a checked residential exit in its country, except
//       the hosts kept direct (DIRECT_PRIORS and the hosts this browser already loaded directly);
//       no exit from the country: it stays direct (fail closed);
//     → a host blocked on the exit EVIDENCE_TO_DIRECT times that never tried direct: that host goes
//       direct, at most MAX_ADDED per browser and MAX_ADDED_PER_SITE per site;
//     → RETURN_AFTER clean loads on the exit of hosts that never needed it: back to direct, so one
//       false block does not bill a whole session at the residential rate.
//   MAX_CHANGES attempts per browser, failed ones included. A browser created with `proxy` never
//   changes egress.
//
// Memory: a host whose block on the datacenter address was cured by the move is remembered for the
// org as needing the exit (browser_site_routes, MEMORY_TTL_DAYS). It is written only after a change
// this browser made (never from a page's say-so alone), and only as "residential": loads of such a
// host never count toward going back to direct.
//
// Billing: nothing new. Residential bytes are metered on the host for connections through the
// exit only (sandbox.residential_proxy). The residential gates (the kill switch, the paid-org rule,
// the credit gate, the deployment's budget) are asked before a move; a refusal skips the rung.

import { z } from 'zod';
import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { sandboxEgressHourly, sandboxes } from '../db/schema';
import { browserAutoEnabled } from '../config';
import { creditGateBlockReason } from '../billingGate';
import { browserResidential, lockSandboxPolicy, normalizeDomain, platformApiHost, storedPolicy, unrestrictedNetworkPolicy, type NetworkPolicy } from '../api/network';
import { pushEffectivePolicy } from '../api/secrets';
import { PolicyApplyBusyError, withExitMoveSlot } from '../policyApplyGate';
import {
  RESIDENTIAL_EXIT_KEY, RESIDENTIAL_PROVIDER_KEY, exitRaceCandidates, residentialBudgetRefusal, residentialProxyEnabled, residentialProxyPaidFor,
} from '../residentialGrants';
import { exitRaceSessionKey, residentialProxyConfigured } from '../residentialProxy';
import { EXIT_RACE_CANDIDATES, raceExits } from './exitRace';
import { browsers, browserSiteRoutes } from './schema';
import { proxyView } from './proxy';

// ── the browser's state ─────────────────────────────────────────────────────

export type AutoEgress = 'direct' | 'residential';
/**
 * browsers.auto. `egress`: now ('fixed': the caller gave `proxy`, which auto never changes).
 * `kept`: hosts the browser keeps on the datacenter address while on the exit by its own evidence
 * (DIRECT_PRIORS, the hosts it loaded directly before the move). `added`: hosts put back on the
 * datacenter address after blocks on the exit. `exit`: hosts blocked on the datacenter address in
 * this browser. `evidence`: blocks seen on the exit per host, before it goes direct. `changes`:
 * egress changes attempted, failed ones included. `clean`: clean loads on the exit since the move.
 */
export type AutoState = {
  egress: AutoEgress | 'fixed';
  country: string;
  kept: string[];
  added: string[];
  exit: string[];
  evidence: Record<string, number>;
  changes: number;
  /** Hosts blocked on the datacenter address again after the browser went back to it: their need
   *  for the exit is confirmed, and their clean loads on the exit no longer count toward a return. */
  confirmed?: string[];
  /** An egress change in flight since then (epoch ms): other reports wait for it to settle. */
  pending?: number;
};

/** Egress changes one browser attempts at most: moves, hosts put back direct, returns. */
export const MAX_CHANGES = 6;
/** Changes a page's blocks on the exit can never use (hosts put back direct): kept for the moves and
 *  the return, so pages blocked on the exit cannot spend the browser's whole budget of changes. */
export const RESERVED_CHANGES = 2;
/** Residential bytes one auto browser may use (host-metered, sandbox_egress_hourly): past them it goes
 *  back to the datacenter address and moves no more. A page that only claims to be blocked then costs
 *  at most this. */
export const RESIDENTIAL_BUDGET_BYTES = 200 * 1024 * 1024;
/** Blocks of one host seen on the exit, on separate page loads, before it goes direct. */
export const EVIDENCE_TO_DIRECT = 2;
/** Hosts a browser puts back on the datacenter address at most, and per site (last two labels). */
export const MAX_ADDED = 8;
export const MAX_ADDED_PER_SITE = 2;
/** Clean loads on the exit of hosts that never needed it before the browser goes back to direct. */
export const RETURN_AFTER = 5;
/** How long a learned route is used. */
export const MEMORY_TTL_DAYS = 7;
/** How long a change in flight holds other reports (the race's 4 s + the push's 3 s, with room). A
 *  change older than this was lost (a control plane that stopped mid-change) and no longer holds. */
const PENDING_MAX_MS = 12_000;
/** How long a change waits for one of its org's exit-move slots (policyApplyGate.ts) before it fails:
 *  a fleet blocked by one site at once is pushed one browser after another, not shed. */
const SLOT_WAIT_MS = 8_000;
/** Hosts one browser keeps off the exit at most (the host's bypass list holds 64, the API host one). */
const MAX_DIRECT = 40;
const DEFAULT_COUNTRY = 'US';

/**
 * Hosts measured to load from the datacenter address and not from residential exits: Google search
 * answered its "unusual traffic" page through the US residential exit 12 of 12 times and loaded
 * 11 of 11 times from the datacenter (USAGE-GUIDE 2026-12-05). Kept off the exit from the first move.
 */
export const DIRECT_PRIORS: readonly string[] = ['google.com', '*.google.com'];

/** What the agent's verdict can say of a top document (guest/captcha-agent.cjs VERDICT). */
export const BLOCK_SIGNALS = [
  'aws_waf_challenge', 'akamai', 'perimeterx', 'datadome', 'imperva', 'cloudflare_block', 'google_sorry', 'amazon_captcha', 'geo_wall', 'empty',
] as const;
export type BlockSignal = (typeof BLOCK_SIGNALS)[number];

const httpUrl = z.string().max(4096).refine((u) => /^https?:\/\/[^\s]+$/.test(u), 'url must be an http(s) URL');
/** POST /v1/browser-captcha/egress (captcha.ts): the blocked page, what the verdict saw, the egress it
 *  was loaded on, and the hosts the agent saw load on the datacenter address in this browser. */
export const EgressBody = z.object({
  url: httpUrl,
  signal: z.enum(BLOCK_SIGNALS),
  egress: z.enum(['direct', 'residential']),
  status: z.number().int().min(0).max(999).optional(),
  direct_ok: z.array(z.string().max(253)).max(100).optional(),
});
/** POST /v1/browser-captcha/egress/clean: clean loads on the exit, newest last, for the way back. */
export const CleanBody = z.object({ hosts: z.array(z.string().max(253)).min(1).max(50) });
/** POST /v1/browser-captcha/egress/worked: the page after a move passed the verdict. */
export const WorkedBody = z.object({ url: httpUrl, signal: z.enum(BLOCK_SIGNALS).optional() });

/** One pattern (exact host, or `*.domain` for anything under it) against one host. */
export function matchHost(pattern: string, host: string): boolean {
  return pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1 : host === pattern;
}
const matchesAny = (patterns: readonly string[], host: string) => patterns.some((p) => matchHost(p, host));
/** The site a host belongs to for the per-site cap: its last two labels (stricter than a public-suffix
 *  list for co.uk-style names, which only makes the cap tighter). */
const siteOf = (host: string) => host.split('.').slice(-2).join('.');

/** A host as the policy names it, or null when it is not one (an address, a bad name). */
export function hostKey(urlOrHost: string): string | null {
  let h = urlOrHost;
  try { if (/^[a-z][a-z0-9+.-]*:\/\//i.test(urlOrHost)) h = new URL(urlOrHost).hostname; } catch { return null; }
  try { return normalizeDomain(h); } catch { return null; }
}

/** The hosts a browser on the exit reaches directly: its own first, then the added ones, MAX_DIRECT in all. */
export function directOf(s: Pick<AutoState, 'kept' | 'added'>): string[] {
  return [...s.kept.slice(0, Math.max(0, MAX_DIRECT - s.added.length)), ...s.added];
}

export function autoStart(country: string, fixed: boolean): AutoState {
  return { egress: fixed ? 'fixed' : 'direct', country, kept: [], added: [], exit: [], evidence: {}, changes: 0 };
}

// ── the decision ────────────────────────────────────────────────────────────

export type EgressDecision =
  | { action: 'residential' }
  | { action: 'direct'; host: string }
  | { action: 'count'; host: string }
  | { action: 'none'; code: 'egress_fixed' | 'egress_limit' | 'tried_both' | 'residential_unavailable' | 'direct_cap' | 'byte_budget' };

/** The next step for a browser whose page on `host` was blocked. Pure. */
export function decideEgress(s: AutoState, host: string, opts: { residentialOk: boolean; overBudget?: boolean }): EgressDecision {
  if (s.egress === 'fixed') return { action: 'none', code: 'egress_fixed' };
  if (s.changes >= MAX_CHANGES) return { action: 'none', code: 'egress_limit' };
  if (s.egress === 'direct') {
    if (opts.overBudget) return { action: 'none', code: 'byte_budget' };
    return opts.residentialOk ? { action: 'residential' } : { action: 'none', code: 'residential_unavailable' };
  }
  // On the exit. A host already direct, or one blocked on the datacenter address in this browser, has
  // been blocked on both.
  if (matchesAny(directOf(s), host) || s.exit.includes(host)) return { action: 'none', code: 'tried_both' };
  // One block on the exit is a page's word: a host goes direct only on repeated evidence, and within caps.
  if ((s.evidence[host] ?? 0) + 1 < EVIDENCE_TO_DIRECT) return { action: 'count', host };
  if (s.changes >= MAX_CHANGES - RESERVED_CHANGES || s.added.length >= MAX_ADDED
    || s.added.filter((h) => siteOf(h) === siteOf(host)).length >= MAX_ADDED_PER_SITE) {
    return { action: 'none', code: 'direct_cap' };
  }
  return { action: 'direct', host };
}

/** The state after a decision. `keep`: hosts this browser loaded directly, kept off the exit on a move. */
export function nextState(s: AutoState, d: EgressDecision, host: string, keep: readonly string[]): AutoState {
  if (d.action === 'residential') {
    const kept = [...new Set([...DIRECT_PRIORS, ...keep].filter((h) => h !== host && !matchHost(h, host)))].slice(0, MAX_DIRECT);
    // Blocked on the datacenter address again after a return: its need for the exit is confirmed.
    const confirmed = s.exit.includes(host) ? [...new Set([...(s.confirmed ?? []), host])].slice(-MAX_DIRECT) : s.confirmed;
    return { ...s, egress: 'residential', kept, added: [], evidence: {}, exit: [...new Set([...s.exit, host])].slice(-MAX_DIRECT), changes: s.changes + 1,
      ...(confirmed ? { confirmed } : {}) };
  }
  if (d.action === 'direct') {
    const { [d.host]: _gone, ...evidence } = s.evidence;
    return { ...s, added: [...s.added, d.host], evidence, changes: s.changes + 1 };
  }
  if (d.action === 'count') return { ...s, evidence: { ...s.evidence, [d.host]: (s.evidence[d.host] ?? 0) + 1 } };
  return s;
}

/**
 * Whether `hosts` (clean loads on the exit, newest last) take the browser back to direct: RETURN_AFTER
 * of them on hosts not shown to need the exit. A host this browser moved for counts until it is blocked
 * on the datacenter address again (`confirmed`): one page's word, a planted marker, does not keep the
 * browser on the exit. A host the org remembers from other moves does not count. Pure.
 */
export function cleanLoadsToReturn(s: AutoState, hosts: readonly string[], remembered: ReadonlySet<string>): boolean {
  if (s.egress !== 'residential' || s.changes >= MAX_CHANGES) return false;
  const confirmed = s.confirmed ?? [];
  const eligible = hosts.filter((h) => !confirmed.includes(h) && !(remembered.has(h) && !s.exit.includes(h)) && !matchesAny(directOf(s), h));
  return eligible.length >= RETURN_AFTER;
}

// ── create ──────────────────────────────────────────────────────────────────

export class AutoError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

type AutoCreateInput = {
  proxy?: unknown;
  fingerprint?: false | { country?: string } & Record<string, unknown>;
  profileId?: string;
  credentialIds?: readonly string[];
};

/**
 * The create fields mode "auto" fills in, only where the caller left them out: the egress state
 * (direct, or `fixed` when the caller gave `proxy`); the fingerprint's country (the page's timezone
 * and languages then already say where an exit would be); CAPTCHA solving "auto" when the org may
 * solve (`captchaAllowed`) and nothing given rules it out (captcha given, even "off"; web_bot_auth;
 * fingerprint false). Headless stays the create's own default. Refuses an org without the grant,
 * a browser from a saved profile (a profile's egress is its own for life), and one given logins.
 */
export async function autoCreateFields(orgId: string, input: AutoCreateInput & { captcha?: unknown; web_bot_auth?: boolean }, captchaAllowed: boolean): Promise<{
  auto: AutoState; fingerprint?: { country: string } & Record<string, unknown>; captcha?: { solve: 'auto' };
}> {
  if (!browserAutoEnabled(orgId)) throw new AutoError(403, 'auto_mode_not_enabled', 'mode "auto" is not enabled for this organization');
  if (input.profileId) {
    throw new AutoError(400, 'auto_mode_profile', 'mode "auto" is for browsers without a saved profile: a profile keeps the egress it was created with '
      + '(give proxy: {type: "managed", country} for its residential exit, or nothing for the datacenter address)');
  }
  // A browser given logins signs in, and a signed-in session that changes address reads as stolen.
  if (input.credentialIds?.length) {
    throw new AutoError(400, 'auto_mode_credentials', 'mode "auto" is for browsers without saved logins: a browser that signs in keeps the egress it was '
      + 'created with (give proxy: {type: "managed", country} for its residential exit, or nothing for the datacenter address)');
  }
  const fp = input.fingerprint;
  const country = (fp && typeof fp.country === 'string' && fp.country ? fp.country : DEFAULT_COUNTRY).toUpperCase();
  const out: Awaited<ReturnType<typeof autoCreateFields>> = { auto: autoStart(country, !!input.proxy) };
  if (fp !== false && !fp?.country) out.fingerprint = { ...(fp || {}), country };
  if (input.captcha === undefined && !input.web_bot_auth && fp !== false && captchaAllowed) out.captcha = { solve: 'auto' };
  return out;
}

// ── taking an exit ──────────────────────────────────────────────────────────

/** The residential exit may be used by this org now: the kill switch, a provider, payment, credit, budget. */
export async function residentialAvailable(orgId: string): Promise<boolean> {
  if (!residentialProxyEnabled() || !residentialProxyConfigured()) return false;
  if (!(await residentialProxyPaidFor(orgId))) return false;
  if (await creditGateBlockReason(orgId)) return false;
  return !(await residentialBudgetRefusal());
}

/** An exit checked from the control plane before any of the browser's traffic uses it. */
export type CheckedExit = { key: string; provider: string; ip: string; country: string };

/**
 * A residential exit for `browserId` answering from `country`, the way a managed create takes one
 * (exitRace.ts): fresh sessions raced from the control plane, each through a real CONNECT + TLS + GET
 * that names its IP and country; the first from the country wins. Null when none answered from it
 * (an exit from elsewhere is never taken: fail closed). The keys are the browser's own race keys, so
 * a browser that comes back to the exit later gets the same exit again.
 */
export async function checkExit(orgId: string, browserId: string, country: string, race: typeof raceExits = raceExits): Promise<CheckedExit | null> {
  const keys = Array.from({ length: EXIT_RACE_CANDIDATES }, (_, i) => exitRaceSessionKey(browserId, i));
  const plan = exitRaceCandidates(orgId, country.toLowerCase(), keys);
  if (!plan) return null;
  const o = await race(plan.candidates, { country });
  if (!o.win || o.win.wrongCountry || !o.win.country) {
    console.warn(`[browsers] auto: no exit in ${country} for ${browserId} (${o.tried} tried: ${o.seen.join('; ').slice(0, 300)})`);
    return null;
  }
  return { key: o.win.key, provider: plan.provider, ip: o.win.ip, country: o.win.country };
}

/** The policy of a browser's sandbox on the exit: its stored one (or the open one), the residential
 *  proxy in `country` with a managed browser's shape, and `direct` beside the API host in bypass. Pure. */
export function egressPolicy(stored: NetworkPolicy | null, country: string, direct: readonly string[], apiHost: string | null): NetworkPolicy {
  const base = stored ?? unrestrictedNetworkPolicy();
  return browserResidential({ ...base, proxy: true, residential: { country: country.toLowerCase(), bypass: [] } }, apiHost, direct);
}
/** The policy of a browser's sandbox back on the datacenter address: its stored one without the
 *  residential proxy (null when nothing else was ever set). Pure. */
export function directPolicy(stored: NetworkPolicy | null): NetworkPolicy | null {
  if (!stored?.residential) return stored;
  const { residential: _r, ...rest } = stored;
  const proxy = rest.domains.length > 0 || rest.rules.length > 0;
  return { ...rest, proxy, allowDns: rest.domains.length > 0 ? rest.allowDns : [] };
}

/**
 * One of the org's exit-move slots for a change, waited for (SLOT_WAIT_MS) rather than shed at once: one
 * org's browsers blocked by the same site together are changed one after another. Past the wait it
 * throws PolicyApplyBusyError, which pushEffectivePolicy reads as not pushed.
 */
async function queuedMoveSlot<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  const until = Date.now() + SLOT_WAIT_MS;
  for (;;) {
    try { return await withExitMoveSlot(orgId, fn); } catch (e) {
      if (!(e instanceof PolicyApplyBusyError) || Date.now() >= until) throw e;
      await sleep(50 + Math.floor(Math.random() * 100));
    }
  }
}

/** How long a change waits for the host to take the policy (an apply is sub-100 ms; Dev 0.13-0.16 s end to end). */
const PUSH_WAIT_MS = 3_000;
type Stored = { network: unknown; exitKey: unknown; provider: unknown };

/**
 * Writes the sandbox's stored policy (and, for a move to the exit, the checked exit every grant of the
 * sandbox then uses: residentialGrants.ts residentialGrantKey) under its policy lock, then pushes it
 * the way an exit move is pushed (its own slots, policyApplyGate.ts withExitMoveSlot). A push the host
 * does not confirm is undone: the previous stored policy goes back and is pushed in turn, so the row,
 * the stored policy and the host agree on the egress that was in force. True when the host applied it.
 * Also first-page block recovery's (blockRecovery.ts): a new exit key with the policy as it is, or one
 * host added to the residential bypass.
 */
export async function setBrowserEgress(sandboxId: string, next: (stored: NetworkPolicy | null) => NetworkPolicy | null, exit: CheckedExit | null): Promise<boolean> {
  const before = await db.transaction(async (tx) => {
    await lockSandboxPolicy(tx, sandboxId);
    const [row] = await tx.select({ metadata: sandboxes.metadata, state: sandboxes.state, deletedAt: sandboxes.deletedAt })
      .from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
    if (!row || row.deletedAt || row.state !== 'running') return null;
    const m = (row.metadata ?? {}) as Record<string, unknown>;
    const prev: Stored = { network: m.network ?? null, exitKey: m[RESIDENTIAL_EXIT_KEY] ?? null, provider: m[RESIDENTIAL_PROVIDER_KEY] ?? null };
    const policy = next(storedPolicy(row));
    const patch = {
      network: policy ? { ...policy, applied_at: null } : null,
      ...(exit ? { [RESIDENTIAL_EXIT_KEY]: exit.key, [RESIDENTIAL_PROVIDER_KEY]: exit.provider } : {}),
    };
    await tx.execute(sql`UPDATE ${sandboxes} SET metadata = ((coalesce(${sandboxes.metadata}, '{}'::jsonb) - 'egress') || ${JSON.stringify(patch)}::jsonb)
      WHERE ${sandboxes.id} = ${sandboxId}`);
    return prev;
  });
  if (!before) return false;
  const push = () => pushEffectivePolicy(sandboxId, PUSH_WAIT_MS, undefined, { slot: queuedMoveSlot, stampPending: true });
  if (await push().catch(() => false)) return true;
  // Not confirmed: the previous policy goes back on the row and to the host (A queued command the
  // host takes late is followed by this one, so the host ends on the previous policy either way.)
  // Under the policy lock, like every write of the stored policy.
  await db.transaction(async (tx) => {
    await lockSandboxPolicy(tx, sandboxId);
    await tx.execute(sql`UPDATE ${sandboxes} SET metadata = (coalesce(${sandboxes.metadata}, '{}'::jsonb)
        || ${JSON.stringify({ network: before.network, [RESIDENTIAL_EXIT_KEY]: before.exitKey, [RESIDENTIAL_PROVIDER_KEY]: before.provider })}::jsonb)
      WHERE ${sandboxes.id} = ${sandboxId}`);
  }).catch((e) => console.error(`[browsers] ALERT auto: restoring ${sandboxId}'s policy: ${(e as Error).message}`));
  if (!(await push().catch(() => false))) console.warn(`[browsers] auto: ${sandboxId}'s previous policy is stored and goes to the host at its next push`);
  return false;
}

// ── the agent's reports ─────────────────────────────────────────────────────

export type AutoBrowser = { id: string; orgId: string; sandboxId: string | null; auto: AutoState };
/** `changed` false: nothing changed for this report (the page was loaded on an egress the browser has
 *  since left, or the block was counted). `reset`: a whole-browser move, after which the agent ends
 *  Chromium's connections (a policy change on the exit ends the proxied ones on the host by itself). */
export type EgressAnswer =
  | { action: 'reload'; egress: AutoEgress; direct: string[]; changed: boolean; reset: boolean }
  | { action: 'none'; code: string; egress?: AutoEgress; error?: string };

type Deps = {
  residentialAvailable: (orgId: string) => Promise<boolean>;
  checkExit: (orgId: string, browserId: string, country: string) => Promise<CheckedExit | null>;
  setEgress: typeof setBrowserEgress;
  remembered: (orgId: string, hosts: string[]) => Promise<Set<string>>;
  residentialBytes: (sandboxId: string) => Promise<number>;
  emit: (b: AutoBrowser, payload: Record<string, unknown>) => void;
};
const defaultDeps: Deps = {
  residentialAvailable, checkExit: (orgId, browserId, country) => checkExit(orgId, browserId, country), setEgress: setBrowserEgress,
  remembered: (orgId, hosts) => rememberedResidential(orgId, hosts),
  residentialBytes,
  emit: (b, payload) => {
    import('../webhookEmitter').then((m) => m.fireWebhook(b.orgId, 'browser.egress_changed', { browser_id: b.id, sandbox_id: b.sandboxId, ...payload }))
      .catch(() => {});
  },
};
let deps = defaultDeps;
/** Test-only. */
export function __setAutoDepsForTests(d: Partial<Deps> | null): void { deps = d ? { ...defaultDeps, ...d } : defaultDeps; }

const readState = async (id: string): Promise<AutoState | null> =>
  ((await db.select({ auto: browsers.auto }).from(browsers).where(eq(browsers.id, id)).limit(1))[0]?.auto ?? null) as AutoState | null;
/** Takes the browser from `prev` to `next` (compare-and-set): false when another change came first. */
const take = async (id: string, prev: AutoState, next: AutoState) => (await db.update(browsers).set({ auto: next, updatedAt: new Date() })
  .where(and(eq(browsers.id, id), sql`${browsers.auto} = ${JSON.stringify(prev)}::jsonb`)).returning({ id: browsers.id })).length > 0;
/** Whether the sandbox's stored policy has the residential proxy: what its host runs (every push,
 *  and every undo, sends the stored policy, written under the policy lock). */
async function onExitNow(sandboxId: string): Promise<boolean> {
  const [r] = await db.select({ metadata: sandboxes.metadata }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  return !!(r?.metadata as { network?: { residential?: unknown } } | null)?.network?.residential;
}
const exitView = (country: string) => proxyView({ type: 'managed', country });

/**
 * Ends a change in flight (`tried`) on `state`, with the browser's proxy view when given. The row's
 * egress is the sandbox's: a change whose fence ran out while another report's change was applied
 * (a slow race, a wait for the policy lock or the host) never leaves the row saying direct while the
 * host is on the exit, or the reverse. When another report took the row meanwhile, the row it left
 * is brought to the sandbox's egress too. Answers the egress the row now says.
 */
async function settle(b: AutoBrowser, tried: AutoState, state: AutoState, proxy?: Record<string, unknown> | null): Promise<AutoEgress> {
  const said: AutoEgress = state.egress === 'residential' ? 'residential' : 'direct';
  const egress: AutoEgress = b.sandboxId ? (await onExitNow(b.sandboxId).catch(() => said === 'residential')) ? 'residential' : 'direct' : said;
  const truth = (s: AutoState): AutoState => (s.egress === 'fixed' || s.egress === egress ? s : { ...s, egress });
  const view = egress === said ? proxy : egress === 'residential' ? exitView(state.country) : null;
  const won = await db.update(browsers).set({ auto: truth(state), ...(view !== undefined ? { proxy: view as never } : {}), updatedAt: new Date() })
    .where(and(eq(browsers.id, b.id), sql`${browsers.auto} = ${JSON.stringify(tried)}::jsonb`)).returning({ id: browsers.id });
  for (let i = 0; !won.length && i < 3; i++) {
    const cur = await readState(b.id);
    // A change in flight settles the same way itself.
    if (!cur || cur.egress === 'fixed' || inFlight(cur) || cur.egress === egress) break;
    if (await take(b.id, cur, { ...truth(settled(cur)), changes: Math.max(cur.changes, state.changes) })) {
      await db.update(browsers).set({ proxy: (egress === 'residential' ? exitView(cur.country) : null) as never }).where(eq(browsers.id, b.id));
      console.warn(`[browsers] auto: ${b.id}'s row brought to its sandbox's egress (${egress}) after a change outlived its fence`);
      break;
    }
  }
  return egress;
}
const inFlight = (s: AutoState) => !!s.pending && Date.now() - s.pending < PENDING_MAX_MS;
const settled = ({ pending: _p, ...s }: AutoState): AutoState => s;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The browser's state once no change is in flight (or null after PENDING_MAX_MS of waiting). */
async function readSettled(id: string): Promise<AutoState | null | 'busy'> {
  const until = Date.now() + PENDING_MAX_MS;
  for (;;) {
    const s = await readState(id);
    if (!s || !inFlight(s)) return s && settled(s);
    if (Date.now() > until) return 'busy';
    await sleep(150);
  }
}

/**
 * The agent's report of a page blocked on `observed`. The state is read fresh and taken with a
 * compare-and-set, so reports at once make one change each in turn; one from an egress the browser
 * has since left is answered "reload" with that egress and no change. Every attempt counts toward
 * MAX_CHANGES (taken before it is applied), so a host that never confirms cannot drive pushes without
 * end; an attempt that fails leaves the egress as it was.
 */
export async function egressForBlock(b: AutoBrowser, url: string, signal: BlockSignal, directOk: readonly string[], observed: AutoEgress): Promise<EgressAnswer> {
  const host = hostKey(url);
  if (!host) return { action: 'none', code: 'bad_request', error: 'url names no host' };
  if (!browserAutoEnabled(b.orgId)) return { action: 'none', code: 'auto_mode_not_enabled' };
  if (!b.sandboxId) return { action: 'none', code: 'browser_not_ready' };
  for (let attempt = 0; attempt < 3; attempt++) {
    // The state with no change in flight, and the row as it is for the compare-and-set.
    const prev = await readSettled(b.id);
    if (prev === 'busy') break;
    const raw = await readState(b.id);
    if (!prev || !raw) return { action: 'none', code: 'auto_off' };
    if (prev.egress !== 'fixed' && prev.egress !== observed) {
      return { action: 'reload', egress: prev.egress, direct: directOf(prev), changed: false, reset: false };
    }
    const d = decideEgress(prev, host, {
      residentialOk: prev.egress !== 'direct' || await deps.residentialAvailable(b.orgId),
      overBudget: prev.egress === 'direct' && await overBudget(b.sandboxId),
    });
    if (d.action === 'none') return { action: 'none', code: d.code, egress: prev.egress === 'fixed' ? undefined : prev.egress };
    const keep = d.action === 'residential' ? directOk.map((h) => hostKey(h)).filter((h): h is string => !!h) : [];
    const next = nextState(prev, d, host, keep);
    if (d.action === 'count') {
      if (!(await take(b.id, raw, next))) continue;
      return { action: 'none', code: 'counted', egress: 'residential' };
    }
    // The attempt is counted before it is tried, whatever comes of it, and holds other reports while in flight.
    const failed = { ...prev, changes: prev.changes + 1 };
    const tried = { ...failed, pending: Date.now() };
    if (!(await take(b.id, raw, tried))) continue;
    const exit = d.action === 'residential' ? await deps.checkExit(b.orgId, b.id, prev.country).catch(() => null) : null;
    if (d.action === 'residential' && !exit) {
      const now = await settle(b, tried, failed);
      return { action: 'none', code: 'no_exit_in_country', egress: now, error: `no residential exit answered from ${prev.country}` };
    }
    const direct = directOf(next);
    const applied = await deps.setEgress(b.sandboxId, (stored) => egressPolicy(directPolicy(stored), prev.country, direct, platformApiHost()), exit)
      .catch((e) => { console.warn(`[browsers] auto: egress change of ${b.id}: ${(e as Error).message}`); return false; });
    if (!applied) {
      const now = await settle(b, tried, failed);
      return { action: 'none', code: 'egress_apply_failed', egress: now, error: 'the browser\'s network could not be changed; it keeps the egress it had' };
    }
    const now = await settle(b, tried, next, d.action === 'residential' && exit
      ? { ...exitView(prev.country), exit_ip: exit.ip, country: exit.country } : undefined);
    deps.emit(b, { host, signal, from: prev.egress, to: d.action === 'residential' ? 'residential' : 'direct', ...(d.action === 'direct' ? { scope: 'host' } : {}), changes: next.changes });
    return { action: 'reload', egress: now, direct, changed: true, reset: d.action === 'residential' };
  }
  return { action: 'none', code: 'egress_busy', error: 'this browser\'s egress kept changing under the report' };
}

/**
 * The agent's clean loads on the exit: RETURN_AFTER of them on hosts that never needed it take the
 * browser back to the datacenter address (one false block, or a site left behind, does not keep
 * billing the session at the residential rate). Counted toward MAX_CHANGES like any change.
 */
export async function egressForClean(b: AutoBrowser, hostsIn: readonly string[]): Promise<EgressAnswer> {
  if (!browserAutoEnabled(b.orgId)) return { action: 'none', code: 'auto_mode_not_enabled' };
  if (!b.sandboxId) return { action: 'none', code: 'browser_not_ready' };
  const hosts = hostsIn.map((h) => hostKey(h)).filter((h): h is string => !!h);
  const prev = await readState(b.id);
  if (!prev || inFlight(prev)) return { action: 'none', code: 'egress_busy' };
  if (prev.egress !== 'residential') return { action: 'none', code: 'not_on_exit', egress: prev.egress === 'direct' ? 'direct' : undefined };
  const mine = { ...b, sandboxId: b.sandboxId };
  if (await overBudget(b.sandboxId)) return backToDirect(mine, prev, 'byte_budget');
  const remembered = await deps.remembered(b.orgId, [...new Set(hosts)]).catch(() => new Set<string>(hosts));
  if (!cleanLoadsToReturn(prev, hosts, remembered)) return { action: 'none', code: 'stays_on_exit', egress: 'residential' };
  return backToDirect(mine, prev, 'clean');
}

/**
 * The browser back on the datacenter address from the exit: after clean loads (counted toward
 * MAX_CHANGES), or past RESIDENTIAL_BUDGET_BYTES (even past MAX_CHANGES: the budget is what bounds
 * the cost of a move, and the browser then moves no more).
 */
async function backToDirect(b: AutoBrowser & { sandboxId: string }, prev: AutoState, why: 'clean' | 'byte_budget'): Promise<EgressAnswer> {
  const failed = { ...settled(prev), changes: prev.changes + 1 };
  const tried = { ...failed, pending: Date.now() };
  if (!(await take(b.id, prev, tried))) return { action: 'none', code: 'egress_busy' };
  const applied = await deps.setEgress(b.sandboxId, (stored) => directPolicy(stored), null).catch(() => false);
  if (!applied) return { action: 'none', code: 'egress_apply_failed', egress: await settle(b, tried, failed) };
  const next: AutoState = { ...failed, egress: 'direct', kept: [], added: [], evidence: {} };
  const now = await settle(b, tried, next, null);
  if (why === 'byte_budget') console.warn(`[browsers] auto: ${b.id} used its residential budget (${RESIDENTIAL_BUDGET_BYTES} bytes): back on the datacenter address`);
  deps.emit(b, { host: null, signal: why, from: 'residential', to: 'direct', changes: next.changes });
  return { action: 'reload', egress: now, direct: [], changed: true, reset: true };
}

/** Residential bytes the browser's sandbox has used (host-metered, sandbox_egress_hourly). */
export async function residentialBytes(sandboxId: string): Promise<number> {
  const [r] = await db.select({ n: sql<string>`coalesce(sum(${sandboxEgressHourly.residentialBytes}), 0)` })
    .from(sandboxEgressHourly).where(eq(sandboxEgressHourly.sandboxId, sandboxId));
  return Number(r?.n ?? 0);
}
const overBudget = async (sandboxId: string) => (await deps.residentialBytes(sandboxId).catch(() => 0)) >= RESIDENTIAL_BUDGET_BYTES;

/**
 * The browser's egress as it is now, for the agent (GET /egress: at its start, and every
 * STATE_EVERY_MS on the exit). A browser on the exit past its residential budget is first taken
 * back to the datacenter address, so a page that spends bytes without reporting anything is bounded.
 */
export async function egressNow(b: AutoBrowser): Promise<ReturnType<typeof autoView>> {
  const s = await readState(b.id);
  if (s && b.sandboxId && s.egress === 'residential' && !inFlight(s) && browserAutoEnabled(b.orgId) && await overBudget(b.sandboxId)) {
    await backToDirect({ ...b, sandboxId: b.sandboxId }, s, 'byte_budget');
    return autoView(await readState(b.id));
  }
  return autoView(s ? settled(s) : b.auto);
}

// ── memory ──────────────────────────────────────────────────────────────────

/**
 * The agent's report that the page after a move passed: the host is remembered for the org as needing
 * the exit. Only for a host this browser was moved for (it is in `exit`, the browser is on the exit),
 * only while the org has auto: never on a page's say-so alone, and never as "direct". An upsert, so the
 * count grows while the route keeps working. True when written.
 */
export async function rememberRoute(b: AutoBrowser, url: string, signal: string | null): Promise<boolean> {
  const host = hostKey(url);
  if (!host || !browserAutoEnabled(b.orgId) || b.auto.egress !== 'residential' || !b.auto.exit.includes(host)) return false;
  const expires = new Date(Date.now() + MEMORY_TTL_DAYS * 86_400_000);
  try {
    await dbGlobal.insert(browserSiteRoutes).values({
      orgId: b.orgId, host, egress: 'residential', country: b.auto.country, signal, okCount: 1, expiresAt: expires,
    }).onConflictDoUpdate({
      target: [browserSiteRoutes.orgId, browserSiteRoutes.host],
      set: {
        egress: 'residential', country: b.auto.country, signal,
        okCount: sql`CASE WHEN ${browserSiteRoutes.egress} = 'residential' THEN ${browserSiteRoutes.okCount} + 1 ELSE 1 END`,
        updatedAt: new Date(), expiresAt: expires,
      },
    });
    return true;
  } catch (e) {
    console.warn(`[browsers] auto: remembering ${host}: ${(e as Error).message}`);
    return false;
  }
}

/** Which of `hosts` the org remembers as needing the exit (unexpired). */
export async function rememberedResidential(orgId: string, hosts: string[]): Promise<Set<string>> {
  if (!hosts.length) return new Set();
  const rows = await db.select({ host: browserSiteRoutes.host }).from(browserSiteRoutes)
    .where(and(eq(browserSiteRoutes.orgId, orgId), inArray(browserSiteRoutes.host, hosts.slice(0, 50)),
      eq(browserSiteRoutes.egress, 'residential'), gt(browserSiteRoutes.expiresAt, new Date())));
  return new Set(rows.map((r) => r.host));
}

/** The hosts an auto browser on the exit keeps on the datacenter address ([] for any other browser):
 *  what a client's own network update of its sandbox keeps in the bypass (api/sandboxes.ts). */
export async function autoDirectFor(browserId: string): Promise<string[]> {
  const s = await readState(browserId).catch(() => null);
  return s?.egress === 'residential' ? directOf(s) : [];
}

/** What reads show of an auto browser. */
export function autoView(s: AutoState | null | undefined) {
  if (!s) return null;
  return { egress: s.egress, country: s.country, direct: s.egress === 'residential' ? directOf(s) : [], changes: s.changes };
}
