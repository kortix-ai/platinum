// Last-resort memory-admission valve — the mitigation that pairs with the
// excursion DETECTOR in memoryWatch.ts. "Detection is not mitigation": the
// 1 s loop SEES a 1.3 GB/s climb but the blue-green handover takes ~2 min to
// complete, and on 2026-09-18 the cgroup went 0.23 → 5.45 GB in four seconds
// and was OOM-killed before the swap it had already armed could finish. The
// heap snapshot at that spike named the retained bytes precisely: Uint8Array
// held by Socket._readableState — INCOMING REQUEST BODIES buffered by Bun with
// no server-side backpressure, driven by one org's high-concurrency /files +
// exec burst (~72% of CP traffic at the time).
//
// The existing MAX_INFLIGHT=1000 gate bounds the COUNT of in-flight requests,
// each ~0.7 MB of parsed body. It did not stop this shape and never could: the
// growth here is driven by allocation CHURN, not by a working set. Measured on
// the same box, shedding FAST made it worse — 10,331 rps of shed 503s took the
// cgroup 0.23 → 5.45 GB in four seconds, while a total wedge at concurrency 48
// (nothing churning) did not OOM at all. So the missing dimension is MEMORY,
// not count: when the cgroup itself is climbing past the point the handover can
// still win the race, stop admitting the writes that feed the climb, with a
// BRAKED refusal (sheddingBrake.ts — the same "do not answer at wire speed"
// discipline) and Connection: close so the flood's keep-alive sockets are torn
// down and their buffered bodies freed, instead of reused for the next write.
//
// This is deliberately the LAST line, above the handover, not a replacement for
// it. The handover (self-heal, arms at HANDOVER_FRACTION = 0.50) is the primary
// mitigation and handles every excursion that recovers on its own — those stay
// warnings, not errors, and this valve never fires on them. This valve only
// engages once memory has climbed PAST the engage fraction DESPITE the handover
// having armed, i.e. exactly when the swap is losing the race. Then it sheds
// customer writes for the seconds it takes the swap to land — strictly better
// than the cgroup killer taking the whole process with every in-flight request
// dropped and the leader lease left to expire.
//
// Tenant-neutral by construction: it keys on nothing but method, path prefix
// and the process's own cgroup pressure. Fleet control (/internal/*) and the
// LB's liveness probe (/health) are never shed — starving host heartbeats would
// turn a memory blip into fleet-wide `no capacity`, the 2026-07-27 failure by
// another road. Reads (GET/HEAD) are never shed here either: the body-buffer
// flood is INCOMING bodies, and GET /files reads are already bounded by the
// org-fairness transfer budget (bodyBudget.ts).

// Per-call env reads, never cached at module load — the same rule sheddingBrake
// and rateLimit state, for the same reason: these are knobs an operator reaches
// for DURING a flood, and a module-load cache would make them require a deploy.
function envFloat(name: string, dflt: number, lo: number, hi: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= lo && n <= hi ? n : dflt;
}
function envEnabled(name: string): boolean {
  // Default ON. Only an explicit 0/false/off/no disables it — the valve is a
  // safety device, so a typo'd value must fail SAFE (armed), not open.
  const raw = (process.env[name] ?? '').trim().toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no');
}

/** Master switch. `PT_MEM_SHED_ENABLED=0` disarms the valve entirely. */
export const memShedEnabled = (): boolean => envEnabled('PT_MEM_SHED_ENABLED');

/**
 * Fraction of the cgroup limit at which the valve ENGAGES.
 *
 * 0.72 → 5.04 GiB on the 7 GiB MemoryMax. Chosen against the fleet's own
 * numbers: above the 0.50 handover line and above the ~3.9 GiB healthy peak (so
 * it is silent on every excursion the handover already handles), and below the
 * 0.80 OOM-imminent line and the 7 GiB kill — 1.96 GiB of headroom is ~1.5 s at
 * the 1.3 GB/s worst climb ever measured, longer than the ≤1 s sampling lag, so
 * the sample that crosses the line is seen before the kill.
 */
export const engageFraction = (): number => envFloat('PT_MEM_SHED_ENGAGE_FRACTION', 0.72, 0.5, 0.95);
/**
 * Fraction at which it RELEASES. Below the engage fraction by a wide margin so
 * the latch cannot flap around one threshold on the sawtooth: 0.57 → 3.99 GiB,
 * a ~1 GiB hysteresis band.
 */
export const releaseFraction = (): number => envFloat('PT_MEM_SHED_RELEASE_FRACTION', 0.57, 0.3, 0.9);

export interface MemSample { usedBytes: number; limitBytes: number; excursion?: boolean }

/**
 * Pure hysteresis decision — exported so the engage/release arithmetic is
 * asserted directly, not inferred from the loop that drives it.
 *
 * An unbounded cgroup (limit 0 / Infinity) yields false: there is no fraction
 * to measure and the missing MemoryMax is reported on its own (cp.memory
 * .unbounded). Shedding customer writes on a number we cannot compute would be
 * guessing — the same guard memoryExcursionSeverity() makes.
 */
export function decideMemoryShed(a: MemSample & { engaged: boolean }): boolean {
  const { usedBytes, limitBytes, engaged } = a;
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) return false;
  if (!Number.isFinite(usedBytes) || usedBytes < 0) return false;
  const frac = usedBytes / limitBytes;
  const release = releaseFraction();
  const engage = Math.max(engageFraction(), release); // never invert if misconfigured
  if (frac < release) return false;             // recovered — disengage
  if (frac >= engage) return true;              // over the line — engage
  // In the hysteresis band: an EXCURSION here (a ≥256 MB/s one-sample climb that
  // is already this high) is the fast-climb signal — trip a sample early rather
  // than wait for it to cross `engage` on the next tick. Otherwise hold.
  if (a.excursion) return true;
  return engaged;
}

// ── Latch state. Single-writer: only the memoryWatch fast loop calls
// updateMemoryShedLatch(); the request path only READS `engaged`. ───────────
let engaged = false;
let engagements = 0;      // transitions false→true (whole episodes, not requests)
let lastEngagedAt = 0;
let lastReleasedAt = 0;
let shedCount = 0;        // requests actually refused by the valve

/**
 * Fold one memory sample into the latch. Returns a transition marker so the
 * caller can emit exactly one journal line per engage / release rather than one
 * per sample. Never throws.
 */
export function updateMemoryShedLatch(s: MemSample, nowMs = Date.now()): 'engaged' | 'released' | null {
  if (!memShedEnabled()) {
    if (engaged) { engaged = false; lastReleasedAt = nowMs; return 'released'; }
    return null;
  }
  const next = decideMemoryShed({ ...s, engaged });
  if (next === engaged) return null;
  engaged = next;
  if (next) { engagements++; lastEngagedAt = nowMs; return 'engaged'; }
  lastReleasedAt = nowMs; return 'released';
}

/** Cheap boolean the admission middleware reads per request. */
export function memoryShedEngaged(): boolean { return engaged && memShedEnabled(); }

// Paths the valve MUST NOT shed even at the cliff. /health is the LB's liveness
// probe; /internal/* is all host-agent and inter-CP fleet control (heartbeats,
// command polls) — refusing those makes the fleet read as dead. /metrics is the
// scraper. Everything else under /v1 (the customer API) is eligible.
function pathExempt(path: string): boolean {
  return path === '/health' || path === '/metrics' || path.startsWith('/internal/');
}

/**
 * Is this the shape of request the valve sheds? Only body-bearing MUTATIONS —
 * the incoming-body flood is POST/PUT/PATCH. GET/HEAD/DELETE/OPTIONS carry no
 * request body worth buffering and are left to flow so the CP stays readable
 * and controllable while it sheds writes.
 */
export function isShedableWrite(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m !== 'POST' && m !== 'PUT' && m !== 'PATCH') return false;
  return !pathExempt(path);
}

/** Call when the valve actually refuses a request, for the metric + counters. */
export function countMemoryShed(): void { shedCount++; }

export function memoryAdmissionCounters(): {
  engaged: boolean; engagements: number; sheds: number;
  lastEngagedAt: number; lastReleasedAt: number;
} {
  return { engaged, engagements, sheds: shedCount, lastEngagedAt, lastReleasedAt };
}

export function __resetMemoryAdmissionForTest(): void {
  engaged = false; engagements = 0; shedCount = 0; lastEngagedAt = 0; lastReleasedAt = 0;
}
