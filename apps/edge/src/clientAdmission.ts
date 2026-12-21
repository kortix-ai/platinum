// THE COUNT-ONLY ADMISSION BOTH PROXY HOPS USE, per sandbox, per client address and in all.
//
// The control plane's preview gateway takes a slot per forwarded response and per preview
// WebSocket (apps/api/src/proxyAdmission.ts, which says why it is count-only and never waits, and
// sets the caps from its environment). The host edge's direct listener (directRouting.ts) holds
// each client address to the same caps with the same counter, since no control plane is in front
// of it. Moved here from proxyAdmission.ts unchanged so the two cannot drift.

const PROXY_ADMISSION_RETRY_AFTER_S = 1;

/** maxPerIp 0: no per-address cap. */
export type ProxyAdmissionLimits = { maxActive: number; maxPerSandbox: number; maxPerIp: number };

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
  /** Slots held for this sandbox now. */
  held(sandboxKey: string): number;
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
    held: (sandboxKey) => perSandbox.get(sandboxKey) ?? 0,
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
