/**
 * Admission for raw guest HTTP transports on this host's edge.
 *
 * A slot is one forwarded request, from before the guest is dialled until its
 * response settles (rawHttpForward.ts: at the headers for a refusal or a
 * bodyless response, otherwise when the body closes, errors or is cancelled).
 * Response bodies are pull-coupled, so a slot costs a bounded amount of memory;
 * this bounds how many exist at once.
 *
 * Count-only and never waiting: over a cap the request gets an immediate 503
 * with retry-after. A queue is state a flood fills.
 *
 * Per sandbox as well as per process. The edge listens on the guest bridge, so
 * a guest can open requests here itself; the per-sandbox cap keeps one sandbox
 * (whoever is driving its traffic) to its own share, and every other sandbox
 * on the host keeps being served.
 *
 * WebSocket upgrades and TCP tunnels take wsProxy.ts, not this path, and are
 * not counted here: a few open terminals must never refuse preview HTTP. They
 * have a pool of their own (acquireEdgeUpgrade, below).
 *
 * Defaults: 1024 per process, 256 per sandbox (PT_EDGE_TRANSPORT_MAX_ACTIVE,
 * PT_EDGE_MAX_ACTIVE_PER_SANDBOX), clamped to [1, 65536] and per-sandbox ≤
 * process. An open SSE stream holds its slot while open; 256 leaves room for
 * a few hundred concurrent viewers of one sandbox.
 */

// Cost of the per-sandbox cap: a slot is held for as long as its response is
// open, and nothing bounds how slowly a client reads. 256 slow readers (e.g.
// `curl --limit-rate 1`) against one preview, or a guest opening requests on
// the bridge with another sandbox's Host, make every other viewer of that
// sandbox 503 until they go away. That is the trade for keeping every OTHER
// sandbox on the host served; watch the refusal log line below, and cap per
// source address in front of the edge if it fires.
import { PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES } from './guestWebSocket';

export const EDGE_TRANSPORT_DEFAULT_MAX_ACTIVE = 1024;
export const EDGE_TRANSPORT_DEFAULT_MAX_PER_SANDBOX = 256;
export const EDGE_TRANSPORT_CEILING = 65_536;
export const EDGE_TRANSPORT_RETRY_AFTER_S = 1;

export type EdgeTransportLimits = { maxActive: number; maxPerSandbox: number };

function parseCap(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Math.floor(Number(raw));
  if (!Number.isSafeInteger(value) || value < 1) return fallback;
  return Math.min(value, EDGE_TRANSPORT_CEILING);
}

/** Resolve the caps from an environment. Pure, so the parsing is testable. */
export function edgeTransportLimitsFromEnv(env: Record<string, string | undefined>): EdgeTransportLimits {
  const maxActive = parseCap(env.PT_EDGE_TRANSPORT_MAX_ACTIVE, EDGE_TRANSPORT_DEFAULT_MAX_ACTIVE);
  const maxPerSandbox = Math.min(maxActive, parseCap(env.PT_EDGE_MAX_ACTIVE_PER_SANDBOX, EDGE_TRANSPORT_DEFAULT_MAX_PER_SANDBOX));
  return { maxActive, maxPerSandbox };
}

export class EdgeTransportExhausted extends Error {
  readonly retryAfterS = EDGE_TRANSPORT_RETRY_AFTER_S;
  constructor(readonly scope: 'process' | 'sandbox') {
    super(scope === 'process' ? 'edge transport at the process cap' : 'edge transport at the per-sandbox cap');
    this.name = 'EdgeTransportExhausted';
  }
}

export type EdgeTransportDiagnostics = {
  active: number;
  sandboxes: number;
  busiestSandbox: number;
  refused: number;
  refusedSandboxCap: number;
  maxActive: number;
  maxPerSandbox: number;
};

export type EdgeTransportAdmission = {
  /** A release function (idempotent), or a thrown EdgeTransportExhausted. Never waits. */
  acquire(sandboxKey: string): () => void;
  diagnostics(): EdgeTransportDiagnostics;
  resetForTests(): void;
};

export type EdgeTransportRefusal = { scope: 'process' | 'sandbox'; diagnostics: EdgeTransportDiagnostics };

/**
 * A refusal reporter that logs at most once per `intervalMs`, with the totals
 * since boot, so a flood is visible in the journal without one line per 503.
 */
export function rateLimitedRefusalLog(
  log: (line: string) => void = console.warn,
  intervalMs = 10_000,
  now: () => number = Date.now,
  what = 'transport',
): (refusal: EdgeTransportRefusal) => void {
  let last = -Infinity;
  let suppressed = 0;
  return ({ scope, diagnostics: d }) => {
    const t = now();
    if (t - last < intervalMs) { suppressed++; return; }
    last = t;
    const also = suppressed ? ` (+${suppressed} since the last line)` : '';
    suppressed = 0;
    log(`[edge] ${what} refused at the ${scope} cap${also}: refused=${d.refused} refused_sandbox_cap=${d.refusedSandboxCap} ` +
      `active=${d.active}/${d.maxActive} busiest_sandbox=${d.busiestSandbox}/${d.maxPerSandbox}`);
  };
}

export function createEdgeTransportAdmission(
  limits: EdgeTransportLimits,
  onRefused?: (refusal: EdgeTransportRefusal) => void,
): EdgeTransportAdmission {
  const { maxActive, maxPerSandbox } = limits;
  let active = 0;
  let refused = 0;
  let refusedSandboxCap = 0;
  // Only keys holding a slot are present: bounded by `active`.
  const perSandbox = new Map<string, number>();

  const refuse = (scope: 'process' | 'sandbox') => {
    refused++;
    if (scope === 'sandbox') refusedSandboxCap++;
    onRefused?.({ scope, diagnostics: diagnostics() });
    return new EdgeTransportExhausted(scope);
  };
  const diagnostics = (): EdgeTransportDiagnostics => {
    let busiestSandbox = 0;
    for (const n of perSandbox.values()) if (n > busiestSandbox) busiestSandbox = n;
    return { active, sandboxes: perSandbox.size, busiestSandbox, refused, refusedSandboxCap, maxActive, maxPerSandbox };
  };

  const acquire = (sandboxKey: string): (() => void) => {
    const held = perSandbox.get(sandboxKey) ?? 0;
    if (held >= maxPerSandbox) throw refuse('sandbox');
    if (active >= maxActive) throw refuse('process');
    active++;
    perSandbox.set(sandboxKey, held + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active--;
      const left = (perSandbox.get(sandboxKey) ?? 1) - 1;
      if (left <= 0) perSandbox.delete(sandboxKey);
      else perSandbox.set(sandboxKey, left);
    };
  };

  return {
    acquire,
    diagnostics,
    resetForTests: () => { active = 0; refused = 0; refusedSandboxCap = 0; perSandbox.clear(); },
  };
}

// The edge has no metrics endpoint: refusals are counted in diagnostics() and
// logged (rate-limited) to the journal.
const processAdmission = createEdgeTransportAdmission(edgeTransportLimitsFromEnv(process.env), rateLimitedRefusalLog());

export const acquireEdgeTransport = (sandboxKey: string) => processAdmission.acquire(sandboxKey);
export const edgeTransportDiagnostics = processAdmission.diagnostics;
export const _resetEdgeTransportForTests = processAdmission.resetForTests;

// ── WebSocket and TCP-tunnel connections ──────────────────────────────────────
//
// An upgraded connection is a pair of sockets that lives as long as either end
// wants, so until 2026-11-17 one sandbox could hold any number of them: what
// each one may HOLD is budgeted (wsBudget.ts), but every connection still costs
// two file descriptors and its buffers, and nothing bounded how many. Counted
// in a pool of its own, so terminals never refuse preview HTTP and preview HTTP
// never refuses a terminal. Over a cap the upgrade is a 503 with retry-after
// before the guest is dialled.
//
// Bun.serve assembles each client→guest message, up to
// PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES (guestWebSocket.ts), before the relay
// sees it, uncharged to the WebSocket budget, and holds a half-sent one for as
// long as the socket lives. So one sandbox's sockets may make this edge hold at
// most EDGE_UPGRADE_CLIENT_HELD_BUDGET_BYTES that way (cap × message cap ≤
// budget, for any env; asserted at load). 8 GiB: 1024 sockets at 8 MiB, half
// of the 16 GiB a sandbox could make it hold at 16 MiB messages. Not lower
// because TCP tunnels from the control plane's ingress share this pool (up to
// 256 per public port, docs/networking.md), and they never carry a large
// message: the control plane forwards whole frames it assembled itself. Only
// a client that reaches the edge directly can leave one half-sent, and on prod
// the peer gate admits the control planes alone.
//
// Defaults: 16384 per process, 1024 per sandbox (PT_EDGE_WS_MAX_ACTIVE,
// PT_EDGE_WS_MAX_PER_SANDBOX), same clamping as above, and the env may lower
// the per-sandbox cap, not raise it past the budget. 1024 is a thousand
// concurrent viewers of one sandbox's live app on this host.
export const EDGE_UPGRADE_DEFAULT_MAX_ACTIVE = 16_384;
export const EDGE_UPGRADE_DEFAULT_MAX_PER_SANDBOX = 1024;
export const EDGE_UPGRADE_CLIENT_HELD_BUDGET_BYTES = 8 * 1024 * 1024 * 1024;

export function edgeUpgradeLimitsFromEnv(env: Record<string, string | undefined>): EdgeTransportLimits {
  const maxActive = parseCap(env.PT_EDGE_WS_MAX_ACTIVE, EDGE_UPGRADE_DEFAULT_MAX_ACTIVE);
  const withinBudget = Math.floor(EDGE_UPGRADE_CLIENT_HELD_BUDGET_BYTES / PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES);
  const maxPerSandbox = Math.min(maxActive, withinBudget, parseCap(env.PT_EDGE_WS_MAX_PER_SANDBOX, EDGE_UPGRADE_DEFAULT_MAX_PER_SANDBOX));
  return { maxActive, maxPerSandbox };
}

const upgradeLimits = edgeUpgradeLimitsFromEnv(process.env);
if (upgradeLimits.maxPerSandbox * PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES > EDGE_UPGRADE_CLIENT_HELD_BUDGET_BYTES) {
  throw new Error(`edge upgrade cap per sandbox (${upgradeLimits.maxPerSandbox}) × client message cap is outside the ${EDGE_UPGRADE_CLIENT_HELD_BUDGET_BYTES} B budget`);
}
const upgradeAdmission = createEdgeTransportAdmission(
  upgradeLimits,
  rateLimitedRefusalLog(console.warn, 10_000, Date.now, 'WebSocket/TCP upgrade'),
);

/** A release function for one upgraded connection, or a thrown EdgeTransportExhausted. */
export const acquireEdgeUpgrade = (sandboxKey: string) => upgradeAdmission.acquire(sandboxKey);
export const edgeUpgradeDiagnostics = upgradeAdmission.diagnostics;
export const _resetEdgeUpgradeForTests = upgradeAdmission.resetForTests;
