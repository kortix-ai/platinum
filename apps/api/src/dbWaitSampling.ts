// Process-local, opt-in diagnostics only: no identifiers or statement text.
export const WAIT_INTERVAL_MS = 2000;
export const WAIT_KEEP = 1800;
export const WAIT_BYTES = 4 * 1024 * 1024;
export const WAIT_MAX_WINDOW_MS = 60 * 60 * 1000;

export function waitSamplingExpiryError(value: unknown, now = Date.now()): string | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= now + WAIT_MAX_WINDOW_MS
    ? null : 'must be 0 (off) or an epoch millisecond expiry no more than 60 minutes from now';
}

const POOLS = ['request', 'control', 'status', 'background', 'other'];
const STATES = ['active', 'idle', 'idle in transaction', 'idle in transaction (aborted)', 'disabled', 'hidden', 'other'];
const WAITS = ['none', 'lock', 'lwlock', 'io', 'ipc', 'timeout', 'client', 'activity', 'bufferpin', 'extension', 'other'];
export type WaitSnapshot = {
  groups: Array<{ pool: string; state: string; wait: string; count: number; maxAgeMs: number }>;
  blocked: number; blockers: number; hidden: number;
};
type Sample = WaitSnapshot & { at: number; elapsedMs: number; outcome: 'ok' | 'error' | 'busy' };
const number = (v: number) => Number.isFinite(v) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(v))) : 0;
const fixed = (v: string, values: string[]) => values.includes(v) ? v : 'other';

export function createWaitSampler(opts: { read: () => Promise<WaitSnapshot | undefined>; until: () => number;
  leader: () => boolean; now?: () => number; log?: (line: string) => void }) {
  const now = opts.now ?? Date.now;
  // ponytail: process-local ring; read the leader directly, not a fleet aggregation service.
  const samples: Array<{ value: Sample; bytes: number }> = [];
  let bytes = 0, evicted = 0, skippedBusy = 0, busy = false, stopped = false, lastLog = -Infinity;
  const active = () => !stopped && opts.leader() && opts.until() > now() && !waitSamplingExpiryError(opts.until(), now());
  return {
    async tick() {
      if (!active()) return;
      if (busy) { skippedBusy++; return; }
      busy = true;
      const at = now();
      try {
        let raw: WaitSnapshot | undefined, outcome: Sample['outcome'] = 'ok';
        try { raw = await opts.read(); if (!raw) outcome = 'busy'; }
        catch { outcome = 'error'; } // Never retain driver errors, queries, addresses or credentials.
        if (!active()) return;
        const value: Sample = { at, elapsedMs: number(now() - at), outcome,
          blocked: number(raw?.blocked ?? 0), blockers: number(raw?.blockers ?? 0), hidden: number(raw?.hidden ?? 0),
          groups: (raw?.groups ?? []).slice(0, 400).map(g => ({ pool: fixed(g.pool, POOLS), state: fixed(g.state, STATES),
            wait: fixed(g.wait, WAITS), count: number(g.count), maxAgeMs: number(g.maxAgeMs) })) };
        const size = Buffer.byteLength(JSON.stringify(value));
        samples.push({ value, bytes: size }); bytes += size;
        while (samples.length > WAIT_KEEP || bytes > WAIT_BYTES) { bytes -= samples.shift()!.bytes; evicted++; }
        const waiting = value.blocked > 0 || value.groups.some(g => g.state === 'active' && !['none', 'client', 'activity'].includes(g.wait));
        if (waiting && now() - lastLog >= 30000) {
          lastLog = now(); opts.log?.(`[db.wait] ${JSON.stringify(value)}`);
        }
      } finally { busy = false; }
    },
    stop() { stopped = true; },
    history() { return { scope: 'this_process' as const, intervalMs: WAIT_INTERVAL_MS, maxSamples: WAIT_KEEP,
      maxBytes: WAIT_BYTES, bytes, evicted, skippedBusy, samples: samples.map(s => structuredClone(s.value)) }; },
  };
}
