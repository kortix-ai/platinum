// THE PREVIEW PATH WATCHES EACH HOST EDGE (kortix-ai/platinum#3249).
//
// On 2026-11-11 two host edges hung every preview for 17 min. Every one of
// those requests passed through this control plane and ended as
// `502 upstream-closed-before-headers` after 32 s, and nothing counted them: a
// user report found the outage. The CP's edge probe (hostHealth.ts) now walks
// the route path, but a probe only finds the failures it was written for. This
// counts what users actually get, per host edge, so a host whose edge fails
// real previews for any reason raises one error event within a minute.
//
// A request counts against its host edge when the edge did not answer it:
//   - the CP got no response head from the edge (502 with neither edge marker:
//     connection refused or reset, closed before headers, invalid head);
//   - the edge answered 503 `route-lookup-unavailable` (its database is gone);
//   - the client gave up after SLOW_MS or more with no response head yet.
// Everything else the edge answered counts as served, a guest's own 5xx and the
// edge's 404 verdicts included: the edge did its job.
//
// It speaks when, inside one window, a host edge failed at least MIN_FAILURES
// requests, for at least MIN_SANDBOXES distinct sandboxes, and at least
// MIN_RATE of that edge's requests. One slow or broken app cannot reach that;
// a dead edge reaches it in seconds. Then at most once per COOLDOWN_MS.

export const EDGE_FAILURE_WINDOW_MS = 60_000;
export const EDGE_FAILURE_MIN = 10;
export const EDGE_FAILURE_MIN_SANDBOXES = 3;
export const EDGE_FAILURE_MIN_RATE = 0.5;
export const EDGE_FAILURE_SLOW_MS = 20_000;
export const EDGE_FAILURE_COOLDOWN_MS = 5 * 60_000;
const MAX_TRACKED_SANDBOXES = 64;

export type EdgeOutcome = 'served' | 'failed';

/**
 * Did the host edge answer this request? `status` and `headers` are the
 * Response the CP's forward produced; `elapsedMs` is dial to response head.
 */
export function classifyEdgeResponse(status: number, headers: Headers, elapsedMs: number): EdgeOutcome {
  const verdict = headers.get('x-pt-edge-verdict');
  const fromEdge = verdict !== null || headers.get('x-pt-edge-served') === '1';
  if (verdict === 'route-lookup-unavailable') return 'failed';
  if (fromEdge) return 'served';
  if (status === 502) return 'failed';                                   // CP-generated: no head from the edge
  if (status === 499 && elapsedMs >= EDGE_FAILURE_SLOW_MS) return 'failed'; // the client outwaited a silent edge
  return 'served';
}

export interface EdgeFailureReport { edge: string; failed: number; served: number; sandboxes: number; windowMs: number }

type Window = { start: number; served: number; failed: number; sandboxes: Set<string> };

export function makeEdgeFailureWatch(opts: {
  report: (r: EdgeFailureReport) => void;
  now?: () => number;
  windowMs?: number; minFailures?: number; minSandboxes?: number; minRate?: number; cooldownMs?: number;
}) {
  const now = opts.now ?? Date.now;
  const windowMs = opts.windowMs ?? EDGE_FAILURE_WINDOW_MS;
  const minFailures = opts.minFailures ?? EDGE_FAILURE_MIN;
  const minSandboxes = opts.minSandboxes ?? EDGE_FAILURE_MIN_SANDBOXES;
  const minRate = opts.minRate ?? EDGE_FAILURE_MIN_RATE;
  const cooldownMs = opts.cooldownMs ?? EDGE_FAILURE_COOLDOWN_MS;
  const windows = new Map<string, Window>();
  const lastReport = new Map<string, number>();

  function note(edge: string, sbxId: string, outcome: EdgeOutcome): void {
    if (!edge) return;
    const t = now();
    let w = windows.get(edge);
    if (!w || t - w.start >= windowMs) { w = { start: t, served: 0, failed: 0, sandboxes: new Set() }; windows.set(edge, w); }
    if (outcome === 'served') { w.served++; return; }
    w.failed++;
    if (w.sandboxes.size < MAX_TRACKED_SANDBOXES) w.sandboxes.add(sbxId);
    if (w.failed < minFailures || w.sandboxes.size < minSandboxes) return;
    if (w.failed / (w.failed + w.served) < minRate) return;
    const last = lastReport.get(edge);
    if (last !== undefined && t - last < cooldownMs) return;
    lastReport.set(edge, t);
    opts.report({ edge, failed: w.failed, served: w.served, sandboxes: w.sandboxes.size, windowMs: t - w.start });
  }

  return { note, edges: () => windows.size };
}
