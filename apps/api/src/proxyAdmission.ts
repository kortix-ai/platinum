// ── ADMISSION FOR PROXIED SANDBOX RESPONSES ─────────────────────────────────
//
// Every preview request the control plane forwards to a host edge holds an
// upstream socket and, once headers arrive, a streamed response body. On Bun
// >= 1.4.2 that body is pull-coupled (sandboxProxy.ts pauses the upstream
// socket when the client stops reading), so a slot costs a bounded amount of
// memory: an idle SSE stream holds almost nothing, a stalled reader holds one
// response high-water mark plus the socket buffers. This module bounds how
// many of those exist at once.
//
// It is deliberately count-only and never waits:
//
//   - Count-only, not bytes: the per-stream bound lives in the stream itself.
//     Proxied traffic never touches the /files transfer pool (bodyBudget.ts);
//     a preview GET must not queue behind a large file download, or the other
//     way round.
//   - No queue: a request over a cap is answered 503 + retry-after at once. A
//     waiting line is state a flood fills, and a preview request that sat in
//     it for seconds is worse than a quick retry.
//   - Per sandbox as well as per process: one sandbox (a busy app, or a tenant
//     opening streams against its own preview) can hold at most its own share,
//     so it cannot take every other sandbox's previews down with it.
//
// What is counted: a request from admission until its response body settles
// (closed, errored or cancelled). A response without a body (HEAD, 204, 304)
// and every refusal release as soon as the headers are known. WebSocket
// upgrades are NOT counted here: they take the srv.upgrade path, never this
// forwarder, and their relays are bounded by their own pending-bytes caps.
// Counting a terminal or a long-lived socket against preview HTTP would let a
// few open terminals refuse every preview.
//
// Defaults: 1024 per process, 256 per sandbox. An open SSE stream holds a slot
// for as long as it is open, so the per-sandbox default leaves room for a few
// hundred concurrent viewers of one app, while a single sandbox still cannot
// hold more than a quarter of the process. Both are env-tunable and clamped.

// Cost of the per-sandbox cap: a slot is held for as long as its response is
// open, and nothing bounds how slowly a client reads. 256 slow readers (e.g.
// `curl --limit-rate 1`) against one public preview make every other viewer of
// that sandbox 503 until they go away; SSE-heavy apps can also reach the
// process cap. That is the trade for keeping every OTHER sandbox served.
// Refusals are exported as platinum_cp_proxy_responses{state="refused"} and
// platinum_cp_proxy_responses_refused_sandbox_cap_total on /metrics: alert on
// their rate.
//
// Per client address (rateIpKey(clientIp)): with only the two caps above, one
// address slow-reading four sandboxes held all 1024 slots and every preview on
// the CP answered 503. OFF until PT_PROXY_MAX_PER_IP is set (256 is the
// suggested value): a backend proxying many sandboxes' streams from one address
// (a customer, or Kortix) could hold more, so read
// platinum_cp_proxy_responses_busiest_client on prod before turning it on (it is
// counted with the cap off too; until 2026-11-17 it was not, and read 0). The
// one reading so far, prod 2026-11-17 16:00Z: 7 active responses in the region,
// busiest sandbox 2. Refusals: platinum_cp_proxy_responses_refused_ip_cap_total.
import { PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES } from '../../edge/src/guestWebSocket';

export const PROXY_ADMISSION_DEFAULT_MAX_ACTIVE = 1024;
export const PROXY_ADMISSION_DEFAULT_MAX_PER_SANDBOX = 256;
export const PROXY_ADMISSION_DEFAULT_MAX_PER_IP = 0;
export const PROXY_ADMISSION_SUGGESTED_MAX_PER_IP = 256;
/** Upper bound on every knob; a typo must not remove the cap. */
export const PROXY_ADMISSION_CEILING = 65_536;
const PROXY_ADMISSION_RETRY_AFTER_S = 1;

/** maxPerIp 0: no per-address cap. */
export type ProxyAdmissionLimits = { maxActive: number; maxPerSandbox: number; maxPerIp: number };

function parseCap(raw: string | undefined, dflt: number): number {
  if (raw === undefined || raw.trim() === '') return dflt;
  const v = Math.floor(Number(raw));
  if (!Number.isSafeInteger(v) || v < 1) return dflt;
  return Math.min(v, PROXY_ADMISSION_CEILING);
}

/** Resolve the caps from an environment. Pure, so the parsing is testable. */
export function proxyAdmissionLimitsFromEnv(env: Record<string, string | undefined>): ProxyAdmissionLimits {
  const maxActive = parseCap(env.PT_PROXY_MAX_ACTIVE_RESPONSES, PROXY_ADMISSION_DEFAULT_MAX_ACTIVE);
  // A per-sandbox cap above the process cap is meaningless; clamp it.
  const maxPerSandbox = Math.min(maxActive, parseCap(env.PT_PROXY_MAX_ACTIVE_PER_SANDBOX, PROXY_ADMISSION_DEFAULT_MAX_PER_SANDBOX));
  // Off (0) unless set; a set value that does not parse gets the suggested cap.
  const rawIp = env.PT_PROXY_MAX_PER_IP?.trim() ?? '';
  const maxPerIp = rawIp === '' || rawIp === '0'
    ? PROXY_ADMISSION_DEFAULT_MAX_PER_IP
    : Math.min(maxActive, parseCap(rawIp, PROXY_ADMISSION_SUGGESTED_MAX_PER_IP));
  return { maxActive, maxPerSandbox, maxPerIp };
}

export class ProxyAdmissionRefused extends Error {
  readonly retryAfterS = PROXY_ADMISSION_RETRY_AFTER_S;
  constructor(readonly scope: 'process' | 'sandbox' | 'ip') {
    super(scope === 'process' ? 'proxy responses at the process cap'
      : scope === 'sandbox' ? 'proxy responses at the per-sandbox cap' : 'proxy responses at the per-address cap');
    this.name = 'ProxyAdmissionRefused';
  }
}

type ProxyAdmissionStats = {
  active: number;
  sandboxes: number;
  busiestSandbox: number;
  refused: number;
  refusedSandboxCap: number;
  /** Client addresses holding at least one slot, and the most any one holds. */
  clients: number;
  busiestClient: number;
  refusedIpCap: number;
  maxActive: number;
  maxPerSandbox: number;
  maxPerIp: number;
};

export type ProxyAdmission = {
  /**
   * A release function (idempotent), or a thrown ProxyAdmissionRefused. Never
   * waits. `clientKey` (rateIpKey(clientIp)) is counted against maxPerIp.
   */
  acquire(sandboxKey: string, clientKey?: string): () => void;
  stats(): ProxyAdmissionStats;
  resetForTests(): void;
};

export function createProxyAdmission(limits: ProxyAdmissionLimits): ProxyAdmission {
  const { maxActive, maxPerSandbox, maxPerIp } = limits;
  let active = 0;
  let refused = 0;
  let refusedSandboxCap = 0;
  let refusedIpCap = 0;
  // Only keys with at least one live slot are present, so the maps are bounded
  // by `active`, never by how many sandboxes or addresses were ever seen.
  const perSandbox = new Map<string, number>();
  const perClient = new Map<string, number>();
  const take = (m: Map<string, number>, key: string) => m.set(key, (m.get(key) ?? 0) + 1);
  const give = (m: Map<string, number>, key: string) => {
    const left = (m.get(key) ?? 1) - 1;
    if (left <= 0) m.delete(key); else m.set(key, left);
  };

  const acquire = (sandboxKey: string, clientKey?: string): (() => void) => {
    if ((perSandbox.get(sandboxKey) ?? 0) >= maxPerSandbox) {
      refused++;
      refusedSandboxCap++;
      throw new ProxyAdmissionRefused('sandbox');
    }
    // Counted whether or not a cap is set: busiest_client is the number a cap
    // is chosen from, and until 2026-11-17 it read 0 for as long as the cap was
    // off (prod 11-17: 7 active responses, busiest_client 0, unreadable).
    const client = clientKey;
    if (maxPerIp > 0 && client !== undefined && (perClient.get(client) ?? 0) >= maxPerIp) {
      refused++;
      refusedIpCap++;
      throw new ProxyAdmissionRefused('ip');
    }
    if (active >= maxActive) {
      refused++;
      throw new ProxyAdmissionRefused('process');
    }
    active++;
    take(perSandbox, sandboxKey);
    if (client !== undefined) take(perClient, client);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active--;
      give(perSandbox, sandboxKey);
      if (client !== undefined) give(perClient, client);
    };
  };

  return {
    acquire,
    stats: () => {
      let busiestSandbox = 0;
      for (const n of perSandbox.values()) if (n > busiestSandbox) busiestSandbox = n;
      let busiestClient = 0;
      for (const n of perClient.values()) if (n > busiestClient) busiestClient = n;
      return {
        active, sandboxes: perSandbox.size, busiestSandbox, refused, refusedSandboxCap,
        clients: perClient.size, busiestClient, refusedIpCap, maxActive, maxPerSandbox, maxPerIp,
      };
    },
    resetForTests: () => { active = 0; refused = 0; refusedSandboxCap = 0; refusedIpCap = 0; perSandbox.clear(); perClient.clear(); },
  };
}

const processAdmission = createProxyAdmission(proxyAdmissionLimitsFromEnv(process.env));

export const acquireProxyResponse = (sandboxKey: string, clientKey?: string) => processAdmission.acquire(sandboxKey, clientKey);
export const proxyAdmissionStats = () => processAdmission.stats();
export const _resetProxyAdmissionForTests = () => processAdmission.resetForTests();

// ── Preview WebSockets ────────────────────────────────────────────────────────
//
// An open preview WebSocket holds an edge connection for as long as either end
// wants, and until 2026-11-17 nothing bounded how many one sandbox (or one
// address) could open. They get a pool of their own, never shared with HTTP: a
// few open terminals must not refuse preview HTTP, nor HTTP a terminal. What
// the relay HOLDS is budgeted in sandboxProxy.ts (cpWsBudget).
//
// What Bun holds is not: Bun.serve assembles each client→guest message, up to
// PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES (guestWebSocket.ts), before the relay
// sees any of it, and holds one whose last bytes never come for as long as the
// socket lives. So the count is the bound: one client address may make this
// process hold at most
// PROXY_WS_CLIENT_HELD_BUDGET_BYTES that way (cap × message cap ≤ budget, for
// any env; asserted below at load). 2 GiB: from the ~1 GB steady state it stays
// under the 3.5 GB handover line (0.5 × MemoryMax=7G,
// infra/systemd/platinum-control-plane@.service), beside the 1 GiB relay
// budget and the file body budget. Before: 16 MiB messages, 1024 sockets a
// sandbox and no per-address cap, so ~450 half-sent messages from one address
// filled the 7G and took down every tenant's API and previews in the region.
//
// Defaults: 16384 per process, 1024 per sandbox, 256 per
// client address (PT_PROXY_WS_MAX_ACTIVE, PT_PROXY_WS_MAX_PER_SANDBOX,
// PT_PROXY_WS_MAX_PER_IP). The env may lower the per-address cap, never raise
// it past the budget; 0 or garbage is the default, never "off". 256 per address is a
// NAT'd office with a few hundred preview tabs open; a backend that relays more
// previews than that from one address is refused 503 + retry-after past it
// (platinum_cp_proxy_websockets_refused_ip_cap_total).
export const PROXY_WS_DEFAULT_MAX_ACTIVE = 16_384;
export const PROXY_WS_DEFAULT_MAX_PER_SANDBOX = 1024;
export const PROXY_WS_DEFAULT_MAX_PER_IP = 256;
export const PROXY_WS_CLIENT_HELD_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;
/** The most sockets whose unfinished client messages fit the budget: 256 at 8 MiB. */
export const PROXY_WS_MAX_WITHIN_BUDGET = Math.floor(PROXY_WS_CLIENT_HELD_BUDGET_BYTES / PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES);

export function proxyWebSocketLimitsFromEnv(env: Record<string, string | undefined>): ProxyAdmissionLimits {
  const maxActive = parseCap(env.PT_PROXY_WS_MAX_ACTIVE, PROXY_WS_DEFAULT_MAX_ACTIVE);
  const ceiling = Math.min(maxActive, PROXY_WS_MAX_WITHIN_BUDGET);
  // Per sandbox stays 1024 (a public preview may serve a thousand live viewers
  // of one app): the per-address cap is what bounds a cheap attacker, and one
  // with many addresses could spread over many sandboxes anyway, so cutting
  // this would only refuse real apps.
  const maxPerSandbox = Math.min(maxActive, parseCap(env.PT_PROXY_WS_MAX_PER_SANDBOX, PROXY_WS_DEFAULT_MAX_PER_SANDBOX));
  const maxPerIp = Math.min(ceiling, parseCap(env.PT_PROXY_WS_MAX_PER_IP, PROXY_WS_DEFAULT_MAX_PER_IP));
  return { maxActive, maxPerSandbox, maxPerIp };
}

/** Throws when a cap could let Bun hold more than the budget in unfinished client messages. */
export function assertProxyWebSocketBudget(l: ProxyAdmissionLimits, maxPayload = PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES): void {
  for (const [name, n] of [['per address', l.maxPerIp]] as const) {
    if (!(n > 0) || n * maxPayload > PROXY_WS_CLIENT_HELD_BUDGET_BYTES) {
      throw new Error(`preview WebSocket cap ${name} (${n}) × client message cap (${maxPayload} B) is outside the ${PROXY_WS_CLIENT_HELD_BUDGET_BYTES} B budget`);
    }
  }
}

const webSocketLimits = proxyWebSocketLimitsFromEnv(process.env);
assertProxyWebSocketBudget(webSocketLimits);
const webSocketAdmission = createProxyAdmission(webSocketLimits);

/** A release function for one preview WebSocket, or a thrown ProxyAdmissionRefused. */
export const acquireProxyWebSocket = (sandboxKey: string, clientKey?: string) => webSocketAdmission.acquire(sandboxKey, clientKey);
export const proxyWebSocketStats = () => webSocketAdmission.stats();
export const _resetProxyWebSocketsForTests = () => webSocketAdmission.resetForTests();

