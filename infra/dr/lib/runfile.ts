// The restore point (<prefix>/<region>/runs/<UTC ts>.json) and the rule that
// says when a DB dump is backed by DR objects. README.md "Consistency and RPO"
// has the argument; this file is its executable form.
//
//   W  = 48 h, the GC safety window: neither the template CAS sweep
//        (apps/api/src/casGC.ts SAFETY_WINDOW_MS) nor the volume block sweep
//        (hosts/sharedfs/internal/metad/recipes.go: "at least 48 h") moves an
//        object whose LastModified is younger, so every immutable object stays
//        in its live prefix for at least W after its last LastModified.
//   A  = --min-age;  Δ = the interval between run starts;  d = listing time.
//
// With the age ledger an immutable object is copied by the first run that
// starts at least A after the start of the first run that listed it, so an
// object present for A + Δ + d is in DR. If A + Δ + d < W for every run
// around a dump (zeroGap), every object any dump references is captured
// before GC can take it. A dump D is SEALED (immutable-complete) by the first
// run R_k with start(R_k) - A >= start(R_1), where R_1 is the first run that
// started after D finished, and R_1..R_k are all complete with an unbroken
// age-ledger chain.
export const GC_SAFETY_WINDOW_MS = 48 * 3600_000;

type Tally = { keys: number; bytes: number };

export type RunFile = {
  tool: string; version: 1; runId: string; region: string; direction: 'backup' | 'restore';
  status: 'complete' | 'complete-with-failures' | 'partial' | 'aborted' | 'dry-run';
  source: Record<string, unknown> & { bucket: string; prefix: string; root: string };
  target: Record<string, unknown> & { bucket: string; root: string; versioning: string; objectLock: unknown };
  rules: { file: string; sha256: string; effective: unknown[] };
  ageGate: { minAge: string; minAgeMs: number; cutoff: string; ledger: { loadedFrom: string; baseRunIdLoaded: string | null; entriesBefore: number; entriesAfter: number; replaced: boolean } };
  db: null | {
    sidecarKey: string; dumpKey: string; sha256: string; size: number; compression: string;
    snapshotBetween: [string, string]; pgDump: unknown; server: unknown;
    order: 'db-dump-before-sync' | 'db-dump-after-sync-start';
  };
  sync: { startedAt: string; listingFinishedAt: string; finishedAt: string; durationSec: number; partialPrefixes: string[]; shards: number; shardsDone: number };
  counts: { byRule: Record<string, Record<string, Tally>>; byClass: Record<string, Record<string, Tally>> };
  /** immutableSkipped: eligible immutable objects that changed or vanished between listing and copy (not in DR after this run). */
  failures: { count: number; immutableSkipped?: number; samples: string[]; file: string };
  unreproducible: { count: number; samples: string[] };
  warnings: Record<string, { count: number; samples: string[] }>;
  previousRun: { runId: string; startedAt: string; status: string } | null;
  consistency: {
    order: string; minAgeHours: number; intervalHours: number | null; listingHours: number;
    captureLatencyBoundHours: number | null; gcSafetyWindowHours: number; zeroGap: boolean | null; ledgerContinuous: boolean;
  };
  listed: unknown; retries: unknown; errors: string[];
};

export type SealResult = {
  state: 'sealed' | 'sealed-gap-risk' | 'pending' | 'broken' | 'no-dump';
  sealedBy: string | null;
  firstRunAfterDump: string | null;
  reasons: string[];
};

const ms = (iso: string) => Date.parse(iso);

/**
 * Whether the dump bound to `point` is backed by DR objects, given every run
 * file of the region (any order; `point` may be among them).
 */
export function evaluateSeal(point: RunFile, all: RunFile[], W = GC_SAFETY_WINDOW_MS): SealResult {
  if (!point.db) return { state: 'no-dump', sealedBy: null, firstRunAfterDump: null, reasons: ['this run file binds no DB dump'] };
  const dumpStart = ms(point.db.snapshotBetween[0]);
  const dumpEnd = ms(point.db.snapshotBetween[1]);
  const runs = [...new Map([...all, point].map((r) => [r.runId, r])).values()]
    .filter((r) => r.direction === 'backup' && r.status !== 'dry-run' && r.status !== 'partial')
    .sort((x, y) => (x.runId < y.runId ? -1 : x.runId > y.runId ? 1 : 0));
  const reasons: string[] = [];
  const i1 = runs.findIndex((r) => ms(r.sync.startedAt) >= dumpEnd);
  if (i1 < 0) return { state: 'pending', sealedBy: null, firstRunAfterDump: null, reasons: ['no run has started since the dump finished'] };
  const r1 = runs[i1]!;
  const s1 = ms(r1.sync.startedAt);
  let sealedBy: RunFile | null = null;
  for (let k = i1; k < runs.length; k++) {
    const r = runs[k]!;
    if (r.status !== 'complete') {
      return { state: 'broken', sealedBy: null, firstRunAfterDump: r1.runId, reasons: [`run ${r.runId} after the dump is ${r.status}: a key it did not copy may have lost its age record; a later dump is the restore point`] };
    }
    if (k > i1 && !r.consistency.ledgerContinuous) {
      return { state: 'broken', sealedBy: null, firstRunAfterDump: r1.runId, reasons: [`run ${r.runId} did not continue the age ledger of ${runs[k - 1]!.runId}`] };
    }
    if (ms(r.sync.startedAt) - r.ageGate.minAgeMs >= s1) { sealedBy = r; break; }
  }
  if (!sealedBy) {
    const want = new Date(s1 + (runs[i1]!.ageGate.minAgeMs)).toISOString();
    return { state: 'pending', sealedBy: null, firstRunAfterDump: r1.runId, reasons: [`waiting for a complete run starting at or after ${want}`] };
  }
  // Objects the dump references that were already old, or that are taken by
  // GC before the sealing run lists them, are covered only if every run in the
  // window kept the capture latency under the GC window.
  const windowStart = dumpStart - W;
  const sealEnd = ms(sealedBy.sync.startedAt);
  const inWindow = runs.filter((r) => ms(r.sync.startedAt) >= windowStart && ms(r.sync.startedAt) <= sealEnd);
  for (const r of inWindow) {
    if (r.status !== 'complete') reasons.push(`run ${r.runId} in the window is ${r.status}`);
    else if (r.consistency.zeroGap !== true) reasons.push(`run ${r.runId}: capture latency bound ${r.consistency.captureLatencyBoundHours ?? '?'} h is not under the ${r.consistency.gcSafetyWindowHours} h GC window`);
  }
  // An object already older than W at the dump can be taken by GC right after
  // it. It is in DR if a complete run before the dump listed it with a cutoff
  // past its LastModified: start >= dumpStart - W + A, listing done by dumpStart.
  const before = runs.some((r) => r.status === 'complete'
    && ms(r.sync.startedAt) >= dumpStart - W + r.ageGate.minAgeMs
    && ms(r.sync.listingFinishedAt) <= dumpStart);
  if (!before) {
    reasons.push(`no complete run started in [dump - ${W / 3600_000} h + min-age, dump] and finished listing before the dump: an object already old at the dump and taken by GC soon after may never have been copied`);
  }
  return { state: reasons.length ? 'sealed-gap-risk' : 'sealed', sealedBy: sealedBy.runId, firstRunAfterDump: r1.runId, reasons };
}
