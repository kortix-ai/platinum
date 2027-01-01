// ── A CAP ON LONG-HELD GUEST CALLS, PER SANDBOX AND PER ORG ─────────────────
//
// Five calls hold something for far longer than a request:
//
//   proc_wait    GET /:id/processes/:h?wait_ms=N   one outbound fetch, up to ~57 s
//   proc_stream  GET /:id/processes/:h/stream      an SSE poll loop, up to 1,800 s
//   files_watch  GET /:id/files/watch              an SSE poll loop, up to 3,600 s
//   terminal     the /terminal WebSocket           a TLS socket to the host agent
//                                                  and a guest `bash -l`, for as
//                                                  long as the tab stays open
//   exec_stream  POST /:id/exec, streamed          one guest RPC, up to 290 s
//                (an org with long commands on)
//
// The rate buckets (execFlood, sbxFileReadFlood) meter how OFTEN a sandbox asks;
// nothing bounded how MANY of these are open at once. Every guest RPC is a Bun
// fetch, and Bun queues fetches past a process-wide limit
// (BUN_CONFIG_MAX_HTTP_REQUESTS, 256 by default per the Bun fetch docs; this
// repo does not set it) that every tenant shares. A tenant with three running
// boxes and the 100-request exec burst could hold hundreds of 55 s waits, and
// the terminal upgrade is served before app.fetch(), so no Hono limiter saw it.
//
// So each of those calls holds one slot here from admission until it ends, and
// a call over a cap is refused at once with a 429 (never queued: a waiting line
// is state a flood fills). Count-only and in memory, per control-plane process,
// like proxyAdmission.ts: a CP is one Bun thread with its own fetch pool, which
// is exactly the resource being protected.
//
// Defaults: 32 per sandbox (PT_SBX_HOLDS_PER_SANDBOX_MAX), 256 per org
// (PT_SBX_HOLDS_PER_ORG_MAX). 32 is well above every automated client in this
// repo (the SDKs wait in consecutive 55 s slices, one at a time, and hold one
// stream or watch per iterator; the CLI and ptxp `run_long` hold at most ~4;
// the busiest giga check, L7, holds 3 per box; ptxp-link's sockets are preview
// tunnels, which never come here) and well below the fetch pool. The one client
// that can pass it is a person: the web tabs workspace and ptxp web open one
// terminal per tab with no limit, so the 33rd tab on one box is refused (and
// its socket retries every 8 s). 256 per org stops one tenant's boxes,
// together, from owning the whole pool. Knobs are read per call, never cached,
// so an operator can loosen them mid-incident without a restart; a value that
// is not a non-negative integer falls back to the default, and 0 turns that
// cap off.
//
// Admins are exempt and uncounted, as they are from execFlood.
//
// RELEASE is idempotent and runs on every way out: a finally around the wait,
// the SSE body returning or throwing, the client cancelling the SSE body, a
// refused or failed upgrade, and websocket.close. A streamed hold also carries
// a deadline a little past its own max duration, so a release path nobody
// thought of costs a slot for an hour at most instead of until the next deploy;
// such expiries are counted (`expired`) so a missing path shows up on /metrics.

import { brakeShed, spreadRetryAfterSeconds } from './sheddingBrake';

export type SandboxHoldKind = 'proc_wait' | 'proc_stream' | 'files_watch' | 'terminal' | 'exec_stream';
export const SANDBOX_HOLD_KINDS: readonly SandboxHoldKind[] = ['proc_wait', 'proc_stream', 'files_watch', 'terminal', 'exec_stream'];

export const SANDBOX_HOLDS_DEFAULT_PER_SANDBOX = 32;
export const SANDBOX_HOLDS_DEFAULT_PER_ORG = 256;
export const SANDBOX_HOLDS_RETRY_AFTER_S = 1;
/** Slack past a stream's own max duration before its deadline releases the slot. */
export const SANDBOX_HOLD_STREAM_GRACE_MS = 60_000;

/** A non-negative integer from the environment, else the default. 0 is a value (cap off). */
function capFromEnv(name: string, dflt: number): number {
  const raw = process.env[name];
  if (raw === undefined) return dflt;
  const s = raw.trim();
  if (!/^\d+$/.test(s)) return dflt;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : dflt;
}

export const sandboxHoldsPerSandboxMax = () => capFromEnv('PT_SBX_HOLDS_PER_SANDBOX_MAX', SANDBOX_HOLDS_DEFAULT_PER_SANDBOX);
export const sandboxHoldsPerOrgMax = () => capFromEnv('PT_SBX_HOLDS_PER_ORG_MAX', SANDBOX_HOLDS_DEFAULT_PER_ORG);

export type SandboxHoldGrant = { ok: true; release: () => void };
export type SandboxHoldRefusal = { ok: false; scope: 'sandbox' | 'org'; limit: number };
export type SandboxHoldOwner = { role?: string | null; orgId?: string | null };

// Only keys with a live slot are present, so both maps are bounded by the
// number of open holds, never by how many sandboxes or orgs were ever seen.
const perSandbox = new Map<string, number>();
const perOrg = new Map<string, number>();
const active: Record<SandboxHoldKind, number> = { proc_wait: 0, proc_stream: 0, files_watch: 0, terminal: 0, exec_stream: 0 };
const refused = { sandbox: 0, org: 0 };
let expired = 0;

const NOOP = () => {};

function decrement(map: Map<string, number>, key: string) {
  const left = (map.get(key) ?? 1) - 1;
  if (left <= 0) map.delete(key);
  else map.set(key, left);
}

/**
 * Take one slot for `kind` on `sandboxId`, charged to `owner.orgId` too.
 * Never waits. On a grant the caller MUST arrange for `release` on every exit;
 * it is idempotent, so calling it from several paths is the intended use.
 * `deadlineMs`, when given, releases the slot by itself after that long.
 */
export function acquireSandboxHold(
  sandboxId: string,
  kind: SandboxHoldKind,
  owner: SandboxHoldOwner,
  deadlineMs?: number,
): SandboxHoldGrant | SandboxHoldRefusal {
  if (owner.role === 'admin') return { ok: true, release: NOOP };
  const sbxMax = sandboxHoldsPerSandboxMax();
  const sbxHeld = perSandbox.get(sandboxId) ?? 0;
  if (sbxMax > 0 && sbxHeld >= sbxMax) {
    refused.sandbox++;
    return { ok: false, scope: 'sandbox', limit: sbxMax };
  }
  const orgKey = owner.orgId || null;
  const orgHeld = orgKey ? perOrg.get(orgKey) ?? 0 : 0;
  const orgMax = sandboxHoldsPerOrgMax();
  if (orgKey && orgMax > 0 && orgHeld >= orgMax) {
    refused.org++;
    return { ok: false, scope: 'org', limit: orgMax };
  }
  perSandbox.set(sandboxId, sbxHeld + 1);
  if (orgKey) perOrg.set(orgKey, orgHeld + 1);
  active[kind]++;

  let released = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const release = () => {
    if (released) return;
    released = true;
    if (timer) { clearTimeout(timer); timer = null; }
    decrement(perSandbox, sandboxId);
    if (orgKey) decrement(perOrg, orgKey);
    active[kind]--;
  };
  if (deadlineMs !== undefined && Number.isFinite(deadlineMs) && deadlineMs > 0) {
    timer = setTimeout(() => {
      if (released) return;
      expired++;
      console.warn(`[sandbox-holds] ${kind} hold on ${sandboxId} outlived its ${Math.ceil(deadlineMs / 1000)}s deadline; released`);
      release();
    }, deadlineMs);
    (timer as { unref?: () => void }).unref?.();
  }
  return { ok: true, release };
}

/** The 429 body. `code`/`bucket`/`scope` are what an SDK switches on. */
export function sandboxHoldRefusalBody(r: SandboxHoldRefusal) {
  return {
    error: r.scope === 'sandbox'
      ? 'too many long-running calls open on this sandbox'
      : 'too many long-running calls open across this organization',
    code: 'rate_limited',
    bucket: 'sandbox_holds',
    scope: r.scope,
    limit: r.limit,
    retry_after: SANDBOX_HOLDS_RETRY_AFTER_S,
  };
}

/**
 * The same refusal as a plain Response, for the terminal upgrade, which is
 * served before app.fetch() and has no Hono context. `retryAfterS` is the
 * header value; callers spread it (sheddingBrake.spreadRetryAfterSeconds).
 */
export function sandboxHoldRefusalResponse(r: SandboxHoldRefusal, retryAfterS: number = SANDBOX_HOLDS_RETRY_AFTER_S): Response {
  return new Response(JSON.stringify(sandboxHoldRefusalBody(r)), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': String(retryAfterS) },
  });
}

/**
 * A WebSocket upgrade under a hold, decided BEFORE the 101.
 *
 * `upgrade` performs the real srv.upgrade and must put `releaseHold` on the
 * socket's data, so websocket.close can hand it back (releaseSocketHold).
 *
 *   Response  a cap refused: an HTTP 429 with a body (braked, Retry-After
 *             spread), so the client sees a status instead of a socket that
 *             opens and dies; `upgrade` was never called
 *   true      upgraded: the socket owns the slot until websocket.close
 *   false     Bun refused the handshake (or `upgrade` threw): no socket, so the
 *             slot is already back
 *
 * Call it only after ownership and state are proven (terminalPreflight), so a
 * caller can neither spend nor probe another org's slots.
 */
export async function upgradeUnderHold(
  sandboxId: string,
  kind: SandboxHoldKind,
  owner: SandboxHoldOwner,
  upgrade: (releaseHold: () => void) => boolean,
): Promise<Response | boolean> {
  const hold = acquireSandboxHold(sandboxId, kind, owner);
  if (!hold.ok) {
    await brakeShed('ratelimit');
    return sandboxHoldRefusalResponse(hold, spreadRetryAfterSeconds(SANDBOX_HOLDS_RETRY_AFTER_S));
  }
  let ok = false;
  try { ok = upgrade(hold.release); }
  finally { if (!ok) hold.release(); }
  return ok;
}

/** websocket.close's half of upgradeUnderHold. Idempotent; a no-op for a socket without a hold. */
export function releaseSocketHold(data: unknown): void {
  const release = (data as { releaseHold?: unknown } | null | undefined)?.releaseHold;
  if (typeof release === 'function') release();
}

/** Process-wide gauges for /metrics. No sandbox or org label, by design. */
export function sandboxHoldStats() {
  let busiestSandbox = 0;
  for (const n of perSandbox.values()) if (n > busiestSandbox) busiestSandbox = n;
  let busiestOrg = 0;
  for (const n of perOrg.values()) if (n > busiestOrg) busiestOrg = n;
  return {
    active: { ...active },
    total: SANDBOX_HOLD_KINDS.reduce((s, k) => s + active[k], 0),
    busiestSandbox,
    busiestOrg,
    refusedSandboxCap: refused.sandbox,
    refusedOrgCap: refused.org,
    expired,
  };
}

/** Holds open on one sandbox right now (tests and diagnostics). */
export const sandboxHoldsOpen = (sandboxId: string) => perSandbox.get(sandboxId) ?? 0;
/** Holds open for one org right now (tests and diagnostics). */
export const orgHoldsOpen = (orgId: string) => perOrg.get(orgId) ?? 0;

/** Test hook. Only safe with no hold in flight. */
export function _resetSandboxHoldsForTests() {
  perSandbox.clear();
  perOrg.clear();
  for (const k of SANDBOX_HOLD_KINDS) active[k] = 0;
  refused.sandbox = 0;
  refused.org = 0;
  expired = 0;
}
