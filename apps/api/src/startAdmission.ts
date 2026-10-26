// Resident-start admission: a bounded, per-org-fair queue for /start of a box that
// already lives on a host.
//
// Why. reserveCapacity() refused such a start the instant the host's MEASURED CPU
// (metadata.cpu_used_pct, the last 5 s heartbeat sample) crossed
// overcommit.host_cpu_refuse_pct. In a resume storm every restore spikes host CPU
// for a second or two, so the first ~20 starts of a wave pushed the sample over the
// line and every later one answered 503 "host saturated" — and kept answering it
// through the client's retries because the storm kept the sample high. Load lane
// 2026-10-17: 36 stopped boxes started within 5 s on 2 hosts → 22 started, 14
// refused 503 after ~22 s of retries, host CPU peak 98%. The box's RAM was never
// the problem: /stop released it and the start re-takes it.
//
// What. With placement.start_admission_queue on, a resident start waits for one of
// a bounded number of per-host START SLOTS (concurrent resident starts in flight):
//   - start_admission_slots while the host's measured CPU is under the refuse line,
//   - start_admission_slots_saturated (fewer, never zero) at or over it,
// so a saturated host keeps making progress instead of refusing. The wait is
// bounded (start_admission_wait_ms, capped by the call's wait_timeout_ms) and so is
// the queue (start_admission_max_queue); past either the caller relocates when the
// box is eligible (startCapacityRelocation.ts) or answers 503 + Retry-After. Slots
// are handed out fairly across orgs: the waiter whose org has the fewest starts in
// flight on that host goes first, then arrival order. Allocation limits
// (cpu_alloc_ratio, RAM, disk) still apply in reserveCapacity — only the measured
// CPU clause is replaced by the slot bound for an admitted start. Creates keep
// their gate.
//
// In flight = sandboxes on the host in 'starting' with a start claim younger than
// 120 s, minus the queue's own waiters (they hold their 'starting' claim while
// waiting). The count is read from the DB so a start that is already running on the
// host (claimed by another request, in any CP process) counts.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { cfgBool, cfgNumber, K } from './config';
import { reserveCapacity } from './scheduler';

export const startAdmissionEnabled = (): boolean => cfgBool(K.START_ADMISSION_QUEUE);

export type HostStartLoad = {
  /** Resident starts in flight on the host, excluding the queue's own waiters. */
  inFlight: number;
  /** The same, per org. */
  inFlightByOrg: Map<string, number>;
  /** The host's measured CPU (heartbeat), null when not reported. */
  cpuUsedPct: number | null;
  /** When this load was read (deps.now() clock). Admissions this process made since then
   *  are added on top: a shared, briefly cached read must not let a burst over-admit. */
  at?: number;
};

export type AdmissionDeps = {
  load(hostId: string, excludeSandboxIds: string[]): Promise<HostStartLoad>;
  now(): number;
  sleep(ms: number): Promise<void>;
  slots(): number;
  slotsSaturated(): number;
  cpuRefusePct(): number;
  maxQueue(): number;
};

export type AdmissionResult =
  | { admitted: true; waitedMs: number; queuedBehind: number }
  | { admitted: false; reason: 'start_queue_full' | 'start_queue_timeout'; waitedMs: number; retryAfterS: number };

type Waiter = { sandboxId: string; orgId: string; seq: number; enqueuedAt: number };

// Per CP process. Prod runs one CP process at a time (blue/green swaps it); the
// in-flight count comes from the DB, so a second process only weakens fairness,
// never the slot bound by more than one admission per poll.
const queues = new Map<string, Waiter[]>();
// Admissions this process made, per host, newest last: counted on top of a load read
// that predates them (the read is cached for LOAD_TTL_MS and shared by every waiter).
const admits = new Map<string, { orgId: string; at: number }[]>();
let seqNo = 0;
const POLL_MS = 250;
const LOAD_TTL_MS = 200;
// Queue budgets, cache age and admission overlays share one monotonic clock.
const monotonicNow = () => Math.floor(performance.now());
const loadCache = new Map<string, { at: number; exclude: string[]; p: Promise<HostStartLoad> }>();

function sameExclusions(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** A Postgres text[] literal as ONE bound parameter (billingArchive.ts does the same). */
const pgTextArray = (xs: string[]): string =>
  '{' + xs.map((x) => '"' + x.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"').join(',') + '}';

async function dbLoad(hostId: string, exclude: string[]): Promise<HostStartLoad> {
  const at = monotonicNow(); // BEFORE the read: an admission racing it is counted twice (safe), never zero times
  const rows = await db.execute(sql`
    SELECT s.org_id AS org, count(*)::int AS n
      FROM sandboxes s
     WHERE s.host_id = ${hostId}
       AND s.state = 'starting'
       AND s.deleted_at IS NULL
       AND s.lifecycle_claimed_at > now() - interval '120 seconds'
       AND NOT (s.id = ANY(${pgTextArray(exclude)}::text[]))
     GROUP BY s.org_id
  `) as unknown as { org: string; n: number }[];
  const [h] = await db.execute(sql`
    SELECT (metadata->>'cpu_used_pct')::float AS cpu FROM hosts WHERE id = ${hostId}
  `) as unknown as { cpu: number | null }[];
  const byOrg = new Map<string, number>();
  let total = 0;
  for (const r of rows) { byOrg.set(r.org, Number(r.n)); total += Number(r.n); }
  return { inFlight: total, inFlightByOrg: byOrg, cpuUsedPct: h?.cpu ?? null, at };
}

export const defaultAdmissionDeps: AdmissionDeps = {
  load(hostId, exclude) {
    // Share a read only while its waiter exclusions still match. A new waiter
    // must not be counted as an active start by an earlier snapshot.
    const hit = loadCache.get(hostId);
    const t = monotonicNow();
    if (hit && t - hit.at < LOAD_TTL_MS && sameExclusions(hit.exclude, exclude)) return hit.p;
    const excluded = exclude.slice();
    const p = dbLoad(hostId, excluded);
    loadCache.set(hostId, { at: t, exclude: excluded, p });
    p.catch(() => loadCache.delete(hostId));
    return p;
  },
  now: monotonicNow,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  slots: () => cfgNumber(K.START_ADMISSION_SLOTS),
  slotsSaturated: () => cfgNumber(K.START_ADMISSION_SLOTS_SATURATED),
  cpuRefusePct: () => cfgNumber(K.CPU_REFUSE_PCT),
  maxQueue: () => cfgNumber(K.START_ADMISSION_MAX_QUEUE),
};

export const startAdmissionWaitMs = (callerTimeoutMs?: number | null): number => {
  const cfg = cfgNumber(K.START_ADMISSION_WAIT_MS);
  return callerTimeoutMs && callerTimeoutMs > 0 ? Math.min(cfg, callerTimeoutMs) : cfg;
};

/**
 * Wait for a start slot on `hostId`. Admitted: the caller reserves capacity with
 * residentAdmitted (the measured-CPU clause is replaced by the slot bound).
 * Not admitted: the caller relocates if eligible, else answers 503 + Retry-After.
 */
export async function admitResidentStart(
  o: { hostId: string; orgId: string; sandboxId: string; waitMs: number },
  deps: AdmissionDeps = defaultAdmissionDeps,
): Promise<AdmissionResult> {
  const q = queues.get(o.hostId) ?? [];
  if (q.length >= deps.maxQueue()) {
    return { admitted: false, reason: 'start_queue_full', waitedMs: 0, retryAfterS: 5 };
  }
  const me: Waiter = { sandboxId: o.sandboxId, orgId: o.orgId, seq: ++seqNo, enqueuedAt: deps.now() };
  q.push(me);
  queues.set(o.hostId, q);
  try {
    for (;;) {
      const waiting = queues.get(o.hostId) ?? [];
      const load = await deps.load(o.hostId, waiting.map((w) => w.sandboxId));
      const readAt = load.at ?? deps.now();
      const mine = (admits.get(o.hostId) ?? []).filter((x) => x.at >= readAt);
      const byOrg = new Map(load.inFlightByOrg);
      for (const x of mine) byOrg.set(x.orgId, (byOrg.get(x.orgId) ?? 0) + 1);
      const saturated = load.cpuUsedPct != null && load.cpuUsedPct >= deps.cpuRefusePct();
      const cap = Math.max(1, saturated ? deps.slotsSaturated() : deps.slots());
      const free = cap - load.inFlight - mine.length;
      if (free > 0) {
        const order = [...waiting].sort((a, b) =>
          (byOrg.get(a.orgId) ?? 0) - (byOrg.get(b.orgId) ?? 0) || a.seq - b.seq);
        const rank = order.indexOf(me);
        if (rank >= 0 && rank < free) {
          const t = deps.now();
          const list = (admits.get(o.hostId) ?? []).filter((x) => t - x.at < 10_000);
          list.push({ orgId: o.orgId, at: t });
          admits.set(o.hostId, list);
          return { admitted: true, waitedMs: t - me.enqueuedAt, queuedBehind: rank };
        }
      }
      const waited = deps.now() - me.enqueuedAt;
      if (waited >= o.waitMs) {
        return { admitted: false, reason: 'start_queue_timeout', waitedMs: waited, retryAfterS: 5 };
      }
      await deps.sleep(Math.min(POLL_MS, Math.max(1, o.waitMs - waited)));
    }
  } finally {
    const cur = queues.get(o.hostId) ?? [];
    const rest = cur.filter((w) => w !== me);
    if (rest.length) queues.set(o.hostId, rest); else queues.delete(o.hostId);
  }
}

/** Test seam: forget every queue (unit tests run many hosts through one process). */
export function _resetStartAdmissionForTests(): void {
  queues.clear();
  admits.clear();
  loadCache.clear();
  seqNo = 0;
}

/** For /v1/admin observability: waiters per host right now. */
export function startAdmissionQueues(): Record<string, number> {
  return Object.fromEntries([...queues].map(([h, w]) => [h, w.length]));
}

/**
 * The /start reservation for a box already on `hostId`. Flag off: exactly
 * reserveCapacity(). Flag on: wait for a start slot first, then reserve with the
 * measured-CPU clause replaced by the slot bound. `admission` says why a refusal
 * happened when the queue refused (null when the flag is off or it admitted).
 */
export async function reserveResidentStart(
  hostId: string,
  req: Parameters<typeof reserveCapacity>[1],
  ctx: { orgId: string; sandboxId: string; waitMs: number },
): Promise<{ ok: boolean; refusal: Extract<AdmissionResult, { admitted: false }> | null; waitedMs: number }> {
  if (!startAdmissionEnabled()) return { ok: await reserveCapacity(hostId, req), refusal: null, waitedMs: 0 };
  const a = await admitResidentStart({ hostId, orgId: ctx.orgId, sandboxId: ctx.sandboxId, waitMs: ctx.waitMs });
  if (!a.admitted) return { ok: false, refusal: a, waitedMs: a.waitedMs };
  return { ok: await reserveCapacity(hostId, { ...req, residentAdmitted: true }), refusal: null, waitedMs: a.waitedMs };
}
