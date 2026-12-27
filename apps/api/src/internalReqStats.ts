// Successful, fast calls between the control plane and its own machinery (host
// agents, cache nodes) are summed per route and printed once a minute, instead
// of one access-log line each.
//
// 2026-11-15, one hour of the prod CP journal: 71,634 lines, 90% of them
// `[req] … 200`, and half of those internal plumbing that went fine
// (tcp-bindings 5,039, vol/chunks/claim 4,789, chunks/stored 4,616,
// vol/commits 4,358, blocks/flushed 4,357, meta-flushed 2,421, …). Every
// internal call that FAILS (status >= 400) or is SLOW (>= QUIET_SLOW_MS) still
// gets its own line, and every customer /v1 call does too: those are what an
// incident needs, and tick-scan reads them. A quiet call cannot be forged by a
// stranger, because "quiet" needs a success and the routes need host auth. The
// batches of traces that apps send (api/otlp.ts) are summed too: their VMs send
// them all day long, and each needs the key of one.

export const QUIET_INTERNAL = /^\/internal\/(hosts|cache-nodes)\/|^\/v1\/otlp\/v1\/traces$/;
export const QUIET_SLOW_MS = 1000;
const MAX_SAMPLES = 4096; // per route per window: enough for a p99, bounded memory

/** True when this request's line folds into the per-minute summary. */
export function quietInternalRequest(path: string, status: number, ms: number): boolean {
  return QUIET_INTERNAL.test(path) && status >= 200 && status < 400 && ms < QUIET_SLOW_MS;
}

/** The route a path belongs to: every id segment becomes :id. */
export function internalRoute(path: string): string {
  return path
    .split('/')
    .map((s) => (/^[a-z]+_[0-9A-Za-z]{6,}$/.test(s) || /^[0-9a-f-]{16,}$/i.test(s) ? ':id' : s))
    .join('/')
    .replace(/[\u0000-\u001f\u007f]/g, '�')
    .slice(0, 120);
}

type Route = { n: number; samples: number[]; max: number };

export class InternalReqStats {
  private routes = new Map<string, Route>();

  note(method: string, path: string, ms: number): void {
    const key = `${method.slice(0, 12)} ${internalRoute(path)}`;
    let r = this.routes.get(key);
    if (!r) { r = { n: 0, samples: [], max: 0 }; this.routes.set(key, r); }
    r.n++;
    if (r.samples.length < MAX_SAMPLES) r.samples.push(ms);
    if (ms > r.max) r.max = ms;
  }

  /** One line per route seen since the last flush, busiest first; then empty. */
  flush(windowS: number): string[] {
    const out: string[] = [];
    const rows = [...this.routes.entries()].sort((a, b) => b[1].n - a[1].n);
    for (const [key, r] of rows) {
      const s = r.samples.slice().sort((a, b) => a - b);
      const pct = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
      out.push(`[req-internal] ${windowS}s ${key} n=${r.n} p50=${pct(0.5)}ms p99=${pct(0.99)}ms max=${r.max}ms`);
    }
    this.routes.clear();
    return out;
  }
}
