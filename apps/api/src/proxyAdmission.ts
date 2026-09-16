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
// their rate, and cap per client address in front of the CP if they climb.
export const PROXY_ADMISSION_DEFAULT_MAX_ACTIVE = 1024;
export const PROXY_ADMISSION_DEFAULT_MAX_PER_SANDBOX = 256;
/** Upper bound on either knob; a typo must not remove the cap. */
export const PROXY_ADMISSION_CEILING = 65_536;
export const PROXY_ADMISSION_RETRY_AFTER_S = 1;

export type ProxyAdmissionLimits = { maxActive: number; maxPerSandbox: number };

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
  return { maxActive, maxPerSandbox };
}

export class ProxyAdmissionRefused extends Error {
  readonly retryAfterS = PROXY_ADMISSION_RETRY_AFTER_S;
  constructor(readonly scope: 'process' | 'sandbox') {
    super(scope === 'process' ? 'proxy responses at the process cap' : 'proxy responses at the per-sandbox cap');
    this.name = 'ProxyAdmissionRefused';
  }
}

export type ProxyAdmissionStats = {
  active: number;
  sandboxes: number;
  busiestSandbox: number;
  refused: number;
  refusedSandboxCap: number;
  maxActive: number;
  maxPerSandbox: number;
};

export type ProxyAdmission = {
  /** A release function (idempotent), or a thrown ProxyAdmissionRefused. Never waits. */
  acquire(sandboxKey: string): () => void;
  stats(): ProxyAdmissionStats;
  resetForTests(): void;
};

export function createProxyAdmission(limits: ProxyAdmissionLimits): ProxyAdmission {
  const { maxActive, maxPerSandbox } = limits;
  let active = 0;
  let refused = 0;
  let refusedSandboxCap = 0;
  // Only keys with at least one live slot are present, so the map is bounded
  // by `active`, never by how many sandboxes were ever seen.
  const perSandbox = new Map<string, number>();

  const acquire = (sandboxKey: string): (() => void) => {
    const held = perSandbox.get(sandboxKey) ?? 0;
    if (held >= maxPerSandbox) {
      refused++;
      refusedSandboxCap++;
      throw new ProxyAdmissionRefused('sandbox');
    }
    if (active >= maxActive) {
      refused++;
      throw new ProxyAdmissionRefused('process');
    }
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
    stats: () => {
      let busiestSandbox = 0;
      for (const n of perSandbox.values()) if (n > busiestSandbox) busiestSandbox = n;
      return { active, sandboxes: perSandbox.size, busiestSandbox, refused, refusedSandboxCap, maxActive, maxPerSandbox };
    },
    resetForTests: () => { active = 0; refused = 0; refusedSandboxCap = 0; perSandbox.clear(); },
  };
}

const processAdmission = createProxyAdmission(proxyAdmissionLimitsFromEnv(process.env));

export const acquireProxyResponse = (sandboxKey: string) => processAdmission.acquire(sandboxKey);
export const proxyAdmissionStats = () => processAdmission.stats();
export const _resetProxyAdmissionForTests = () => processAdmission.resetForTests();
