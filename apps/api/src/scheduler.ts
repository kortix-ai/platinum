// Minimal scheduler: filter by available capacity, pick first host. K-of-N+score added later.
// Reference: BUILD.md §10.1.

import { cpuFeaturesGate, type CpuFeatures } from './cpuFeatures';
import { db } from './db/client';
import { requestScope } from './db/backgroundStatements';
import { inOrder, pipelinedTransaction } from './db/pipeline';
import { fulfilled, KeyedBatcher, logBatchFailure, provenRolledBack, rejected, RESERVE_BATCH_MAX } from './gateBatch';
import { PostgresJsTransaction } from 'drizzle-orm/postgres-js';
import { PgDialect } from 'drizzle-orm/pg-core';
import { hostCapacityGivebacks, hostCommands, hostRecentReservations, hosts, orgSecrets, sandboxes, sandboxSecretBindings, templates } from './db/schema';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { cfgNumber, cfgBool, cfgJson, K, ORG_RAM_OVERCOMMIT_MAX, POOL_CPU_RATIO_MAX, POOL_CPU_RATIO_MIN, POOL_RAM_RATIO_MAX, POOL_RAM_RATIO_MIN } from './config';
import { waitingHostIds } from './commandWake';
import { resolveRegionToDatacenters } from './regions';
import { requiredSecretsWireV } from './orgSecrets/lease';
import { DEFAULT_RUNNER_KINDS, DEFAULT_RUNTIME, runnerKindForRuntime } from './runtimes';
import { isUniqueViolation, pgConstraintName } from './db/pgErrors';
import { gpuTypeGate, type GpuAsk } from './gpuModels';
import { GENERAL_POOL, poolTiers, type PoolFallback } from './hostPools';
import { guestKernelGate } from './guestKernel';
import { templatePresenceSql } from './hostTemplatePresence';

/**
 * A list as ONE text[] parameter. The placement statement used to expand each
 * list (datacenters, excluded, preferred and long-polling hosts) into one
 * parameter per element, so its text changed with every list length: the
 * polling-host list alone changes from second to second (0-7 hosts on prod).
 * Every distinct text is its own prepared statement on each pooled
 * connection, so placement was planned afresh and paid a Parse+Describe round
 * trip far more often than one statement would, and warm-on-open could not
 * keep any one variant warm. With one parameter the text depends only on
 * which filters are present (scheduler.placementText.test).
 */
export const pgTextArray = (xs: readonly string[]): string => `{${xs.map((x) => `"${x.replace(/["\\]/g, '\\$&')}"`).join(',')}}`;
const textArrayParam = (xs: readonly string[]) => sql`${pgTextArray(xs)}::text[]`;

// `pool` is the host pool the placement landed in (src/hostPools.ts). Set by
// schedule(); the named-host paths (scheduleOnHost) leave it out, because they
// do not choose by pool.
type Placement = { hostId: string; vsockCid: number; pool?: string };

// schedule(), scheduleOnHost(), allocVsockCid() accept an optional `tx`
// (a Drizzle transaction object). When passed, all DB work runs inside
// that transaction — used by /v1/sandboxes POST to make placement +
// sandbox INSERT + host_commands INSERT atomic (a crash between scheduler
// success and sandbox INSERT used to leak host capacity until the
// 10s reconciler cycle reclaimed it).
// Type as `any` — Drizzle's PgTransaction generic is verbose and these
// .execute() calls are interface-compatible with `db`.
type DBOrTx = typeof db | any;

/**
 * Minimum host datapath version required to run an existing sandbox.
 *
 * Keep this query next to the scheduler instead of duplicating "does it have a
 * live binding?" checks in every lifecycle path. A sandbox without bindings
 * keeps the legacy placement behaviour; one with any live binding can only be
 * placed on a host that advertises the secrets datapath version it needs.
 */
export async function requiredSecretPolicyVForSandbox(
  sandboxId: string,
  dbOrTx: DBOrTx = db,
): Promise<number> {
  // One row per live binding, with its secret's mode: a placeholder-mode
  // binding needs a host that resolves guest-written placeholders (v3), any
  // other the header-mode floor (v2). A binding whose secret row is gone reads
  // as header mode, which is the lower floor — the lease drops it anyway.
  // Two plain selects, not a join: the no-binding sandbox — almost all of them
  // — still pays exactly the one query it always did.
  const rows: Array<{ secretId: string }> = await dbOrTx.select({ secretId: sandboxSecretBindings.secretId })
    .from(sandboxSecretBindings)
    .where(and(
      eq(sandboxSecretBindings.sandboxId, sandboxId),
      isNull(sandboxSecretBindings.revokedAt),
    ))
    .limit(MAX_BINDINGS_FOR_FLOOR);
  if (rows.length === 0) return 0;
  const modes: Array<{ mode: string | null }> = await dbOrTx.select({ mode: orgSecrets.mode })
    .from(orgSecrets).where(inArray(orgSecrets.id, [...new Set(rows.map((r) => r.secretId))]));
  return requiredSecretsWireV([
    ...rows.map(() => 'header' as const),
    ...modes.filter((m) => m.mode === 'placeholder').map(() => 'placeholder' as const),
  ]);
}

/** A sandbox holds at most 16 bindings (secrets.ts); the bound is defensive. */
const MAX_BINDINGS_FOR_FLOOR = 64;

/**
 * Out-parameter that carries "the inline capacity recompute was WANTED here but
 * could not be run" back to a caller that is inside a transaction.
 *
 * THE DEADLOCK THIS EXISTS TO REMOVE. reconcileHostCapacity runs on the global
 * request pool by design (committed reads — see its call sites). POST
 * /v1/sandboxes calls schedule() from inside a transaction that already holds
 * `pg_advisory_xact_lock(hashtext('sbx-spawn:<org>:<region>'))`, so running it
 * there asked the same pool for a SECOND connection while the first was reserved
 * — the class policyApplyGate.ts documents and gates for the two policy-apply
 * paths, and which the spawn path was open to.
 *
 * It is not a partial failure. Every concurrent same-org spawn contends for one
 * advisory lock, so on a pool of N the steady state is 1 holder + N-1 waiters:
 * the holder needs a connection nobody can release. Measured on PT_DB_POOL_MAX=8:
 * twelve concurrent same-org creates, zero completions in 20 s.
 *
 * So inside a transaction the recompute is DEFERRED rather than performed. The
 * caller runs it after the transaction has ended — advisory lock released,
 * connection returned — and retries once. That keeps the zero-recovery-window
 * property the recompute exists for while making the nested checkout impossible.
 */
export type CapacityReconcileDeferral = { wanted: boolean };

/** A fresh deferral slot for one placement attempt. */
export const newCapacityReconcileDeferral = (): CapacityReconcileDeferral => ({ wanted: false });

// Inline capacity recompute — when the scheduler is about to 503, run this first to
// drop any leaked allocations from the host row, then retry. The reconciler does the
// same job on a 10 s cycle, but we want zero recovery window for user-visible 503s.
//
// Exported so the spawn path can run the DEFERRED recompute itself, after its
// transaction has committed or rolled back. Never call it from inside a
// transaction that holds a request-pool connection — see
// CapacityReconcileDeferral above.
/**
 * How long a placement's reservation counts in the capacity recomputes before its
 * create must have committed its sandbox (or given the reservation back).
 *
 * A placement reserves (adds to *_allocated) before its create commits the
 * sandbox row; with placement.reserve_before_spawn_tx that is a separate, earlier
 * transaction. The recomputes (reconcileHostCapacity on a create that found no
 * room, the reconciler every 10 s) set *_allocated from the live sandboxes, so a
 * recompute in between used to drop every reservation still in flight, and the
 * next creates saw room that was not there. Measured with the real reserveHost on
 * PG16, 100 early-reserve creates into 3 hosts of 25 slots: 100 placed (33-37 a
 * host) once reservations stopped waiting on the hosts row, 3 over on main;
 * scheduler.reserveBeforeTx.int.test.ts: 22 into 8.
 *
 * So every placement reservation also writes a host_recent_reservations row, in
 * the same statement, and a recompute sets each counter to
 *   GREATEST(live, LEAST(counter, live + reserved in the last RESERVATION_GRACE_S))
 * Everything still in flight was reserved within the grace, so it is kept (a
 * committed one is then counted twice, but never past the counter itself); what
 * is above that is a leak, reclaimed at once, as before. With nothing reserved
 * within the grace this is the live sum, exactly today's recompute. 15 s covers a
 * create from reservation to commit (single-digit seconds,
 * spawnInflightGate.ts ADMISSION_TTL_S). Named-host reservations (scheduleOnHost,
 * capacityReservationSQL) write no row, as before this change.
 */
export const RESERVATION_GRACE_S = 15;

const ALLOC_COLUMNS = { cpu_allocated: 'cpu', ram_allocated_mb: 'ram_mb', disk_allocated_gb: 'disk_gb', gpu_allocated: 'gpus' } as const;

/**
 * Whether a host's agent lists at least one device (metadata.gpus, api/hosts.ts): one that does not is from before a
 * start could claim a GPU, and would boot the sandbox without any.
 */
export const LISTS_GPUS_SQL = sql`COALESCE(jsonb_typeof(metadata->'gpus') = 'array' AND metadata->'gpus' <> '[]'::jsonb, false)`;

/**
 * A host's room for `gpus` more, asked only when some are: a host that quarantined a GPU in use has fewer than it
 * has booked, and still takes sandboxes without one.
 */
export const gpuRoom = (gpus: number): SQL => gpus > 0
  ? sql`((gpu_total - gpu_allocated) >= ${gpus} AND ${LISTS_GPUS_SQL})` : sql`TRUE`;

/**
 * A sandbox row's guest RAM, what it holds on its host: its ram_mb, or a burst RAM sandbox's burst_ram_mb above it
 * (limits.org_overrides[org].sandboxBurstRamMb, config.ts sandboxBurstRamMbFor). ram_mb stays what the create asked
 * for and what billing reads; every host allocation and org pool sum counts this. Unqualified columns of
 * `sandboxes`: a query naming the table under an alias writes its own.
 */
export const GUEST_RAM_SQL = sql`GREATEST(ram_mb, COALESCE(burst_ram_mb, 0))`;

/** GUEST_RAM_SQL's value for a row in hand: its ram_mb, or its burst_ram_mb when above it. burstRamMb is required
 *  so a narrowed row read without the column does not compile instead of counting the RAM it asked for. */
export function guestRamMb(row: { ramMb: number; burstRamMb: number | null }): number {
  return Math.max(row.ramMb, row.burstRamMb ?? 0);
}
type AllocColumn = keyof typeof ALLOC_COLUMNS;

/** The recent reservations of host `h`, one column (cpu, ram_mb, disk_gb, gpus): 0 when none. */
function recentReserved(column: AllocColumn): SQL {
  return sql`COALESCE((SELECT sum(r.${sql.raw(ALLOC_COLUMNS[column])}) FROM ${hostRecentReservations} r
                        WHERE r.host_id = h.id AND r.at > now() - make_interval(secs => ${RESERVATION_GRACE_S})), 0)`;
}

/**
 * The recomputed value of one *_allocated column of hosts `h` from its live sum (see RESERVATION_GRACE_S). `given`:
 * the room its delete reports gave back and the statement took from host_capacity_givebacks (givebacksTakenFor), taken
 * off first, as their per-report UPDATEs would have before the recompute (hosts.capacity_giveback_setwise).
 */
export function recomputedAllocation(column: AllocColumn, live: SQL, given: SQL = sql`0`): SQL {
  const current = sql`GREATEST(h.${sql.raw(column)} - ${given}, 0)`;
  return sql`GREATEST(${live}, LEAST(${current}, ${live} + ${recentReserved(column)}))`;
}

/**
 * CTEs `g` and `gs` for a statement that recomputes or folds the counters of the hosts `targets` (a query of host
 * ids): the given-back rows of those hosts, taken (deleted) by this very statement, and their sums per host (gs.host_id,
 * gs.cpu, gs.ram_mb, gs.disk_gb, gs.gpus). Taken in the statement that reads the live sum, with its snapshot: a row is
 * there exactly when its report committed, and its sandbox is then out of the live sum. A row another statement takes
 * at the same time is taken once (the second DELETE skips it).
 */
export function givebacksTakenFor(targets: SQL): SQL {
  return sql`g AS (
      DELETE FROM ${hostCapacityGivebacks} gb WHERE gb.host_id IN (${targets})
      RETURNING gb.host_id, gb.cpu, gb.ram_mb, gb.disk_gb, gb.gpus
    ), gs AS (
      SELECT host_id, SUM(cpu)::int AS cpu, SUM(ram_mb)::int AS ram_mb, SUM(disk_gb)::int AS disk_gb, SUM(gpus)::int AS gpus,
             count(*)::int AS n
        FROM g GROUP BY host_id
    )`;
}

/**
 * The fold of host `hostId`'s given-back rows into its counters (hosts.capacity_giveback_setwise): ONE statement takes
 * them all and takes their sums off the row's *_allocated counters, each never below 0, as the per-report UPDATEs
 * (releaseCapacitySql) would one after another (for room given back, max(max(c - a, 0) - b, 0) = max(c - a - b, 0)).
 * One row lock of the host per fold, however many reports it carries.
 */
export function foldCapacityGivebacksSql(hostId: string): SQL {
  return sql`
    WITH ${givebacksTakenFor(sql`SELECT ${hostId}::text`)}
    UPDATE ${hosts} h
       SET cpu_allocated     = GREATEST(h.cpu_allocated - gs.cpu, 0),
           ram_allocated_mb  = GREATEST(h.ram_allocated_mb - gs.ram_mb, 0),
           disk_allocated_gb = GREATEST(h.disk_allocated_gb - gs.disk_gb, 0),
           gpu_allocated     = GREATEST(h.gpu_allocated - gs.gpus, 0)
      FROM gs
     WHERE h.id = gs.host_id
    RETURNING gs.n
  `;
}

// The hosts with a fold due in this process, each once: in flight (running), or waiting for one of the
// FOLDS_AT_ONCE. The reports that land while a host's fold is in flight are taken by one more fold, queued behind the
// hosts already waiting.
const FOLDS_AT_ONCE = 2;
const folding = new Map<string, { again: boolean; running: boolean }>();
const foldQueue: string[] = [];
let foldsRunning = 0;
/** Counters for /metrics and tests: folds sent, the given-back rows they took, and the folds that failed (their rows
 *  stay for the next fold or recompute). */
export const capacityFoldStats = { folds: 0, rows: 0, failed: 0 };
/** Tests: the hosts with a fold in flight or waiting in this process. */
export const capacityFoldsInFlight = (): number => folding.size;
/** Tests only. hold: no fold is sent, as when the process that committed the reports died before folding them. */
export const capacityFoldTestSeams = { hold: false };

/**
 * Fold host `hostId`'s given-back rows soon (foldCapacityGivebacksSql): at once when no fold of it is due in this
 * process, else once more after the one in flight (behind the hosts waiting), which then takes every row committed
 * meanwhile. A burst of N
 * reports for one host thus costs about two statements on its row instead of N. At most FOLDS_AT_ONCE folds run at once
 * per process, the rest wait in order: each holds a connection while it waits for its host's row. Sent outside any
 * request's scope, on the background lane where the process has one (db/client.ts), so they hold none of the request
 * pool. Never throws; a failed fold leaves its rows for the next fold of the host or the capacity recompute
 * (reconcileHostCapacity, reconciler.ts recomputeRegionHostCapacity), which takes them in the statement that
 * recomputes the counters.
 */
export function scheduleCapacityFold(hostId: string): void {
  if (capacityFoldTestSeams.hold) return;
  const f = folding.get(hostId);
  if (f) { if (f.running) f.again = true; return; }   // one waiting takes every row committed until it runs
  folding.set(hostId, { again: false, running: false });
  foldQueue.push(hostId);
  pumpCapacityFolds();
}

function pumpCapacityFolds(): void {
  while (foldsRunning < FOLDS_AT_ONCE && foldQueue.length) {
    const hostId = foldQueue.shift()!;
    const state = folding.get(hostId)!;
    state.running = true;
    foldsRunning++;
    requestScope.exit(() => void (async () => {
      try {
        capacityFoldStats.folds++;
        const r: any = await db.execute(foldCapacityGivebacksSql(hostId));
        capacityFoldStats.rows += Number((r as any[])?.[0]?.n ?? 0);
      } catch (e: any) {
        capacityFoldStats.failed++;
        console.warn(`[capacity] fold of ${hostId}'s given-back room failed (the next fold or recompute takes it): ${e?.message ?? e}`);
      } finally {
        // Reports landed while it ran: one more fold, at the back of the line, so a host with a steady stream of reports
        // does not keep a slot from the others.
        if (state.again) { state.again = false; state.running = false; foldQueue.push(hostId); }
        else folding.delete(hostId);
        foldsRunning--;
        pumpCapacityFolds();
      }
    })());
  }
}

/** The recent reservations older than the grace: nothing reads them any more. */
export function expiredRecentReservations(): SQL {
  return sql`DELETE FROM ${hostRecentReservations} WHERE at <= now() - make_interval(secs => ${RESERVATION_GRACE_S})`;
}

export async function reconcileHostCapacity(excludeSandboxId: string | null = null): Promise<void> {
  // Exclusion list mirrors reconciler.ts cycle's capacity step + hosts.ts's
  // releaseCapacity trigger states. Stopped/deleted/archived sandboxes do
  // not consume host CPU/RAM/disk — their CH process is gone. Including
  // them here was a bug that made stopped sandboxes ghost-allocate capacity.
  await db.execute(sql`
    WITH live AS (
      SELECT host_id,
             COALESCE(SUM(cpu), 0)::int      AS cpu,
             -- Its guest RAM: a burst RAM sandbox holds more than it asked for (GUEST_RAM_SQL).
             COALESCE(SUM(${GUEST_RAM_SQL}), 0)::int   AS ram_mb,
             -- A running box's scratch disk (scratchDisk.ts) reserves its full
             -- size on its host: a sparse file can fill to it, and a few boxes
             -- filling 400 GB each must not ENOSPC every tenant's data root.
             COALESCE(SUM(disk_gb + COALESCE((SELECT d.size_gb FROM sandbox_scratch_disks d
                                               WHERE d.id = ${sandboxes}.id AND d.state <> 'deleted'), 0)), 0)::int AS disk_gb,
             COALESCE(SUM(gpus), 0)::int     AS gpus
        FROM ${sandboxes}
       WHERE deleted_at IS NULL
         AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
         AND ${excludeSandboxId ? sql`${sandboxes.id} <> ${excludeSandboxId}` : sql`true`}
       GROUP BY host_id
    ), ${givebacksTakenFor(sql`SELECT host_id FROM live`)}
    UPDATE hosts h
       SET cpu_allocated     = ${recomputedAllocation('cpu_allocated', sql`COALESCE(l.cpu, 0)`, sql`COALESCE(gs.cpu, 0)`)},
           ram_allocated_mb  = ${recomputedAllocation('ram_allocated_mb', sql`COALESCE(l.ram_mb, 0)`, sql`COALESCE(gs.ram_mb, 0)`)},
           disk_allocated_gb = ${recomputedAllocation('disk_allocated_gb', sql`COALESCE(l.disk_gb, 0)`, sql`COALESCE(gs.disk_gb, 0)`)},
           gpu_allocated     = ${recomputedAllocation('gpu_allocated', sql`COALESCE(l.gpus, 0)`, sql`COALESCE(gs.gpus, 0)`)}
      FROM live l LEFT JOIN gs ON gs.host_id = l.host_id
     WHERE h.id = l.host_id
  `);
  await db.execute(sql`
    WITH idle AS (
      SELECT h0.id FROM hosts h0
       WHERE NOT EXISTS (
         SELECT 1 FROM ${sandboxes} s
          WHERE s.host_id = h0.id AND s.deleted_at IS NULL
            AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
            AND ${excludeSandboxId ? sql`s.id <> ${excludeSandboxId}` : sql`true`}
       )
         -- A host with given-back rows is taken too, whatever its counters: a row left behind would otherwise be
         -- folded later into counters that have taken new reservations since (givebacksTakenFor).
         AND (h0.cpu_allocated > 0 OR h0.ram_allocated_mb > 0 OR h0.disk_allocated_gb > 0 OR h0.gpu_allocated > 0
              OR EXISTS (SELECT 1 FROM ${hostCapacityGivebacks} gb0 WHERE gb0.host_id = h0.id))
    ), ${givebacksTakenFor(sql`SELECT id FROM idle`)}
    UPDATE hosts h
       SET cpu_allocated     = ${recomputedAllocation('cpu_allocated', sql`0`, sql`COALESCE(gs.cpu, 0)`)},
           ram_allocated_mb  = ${recomputedAllocation('ram_allocated_mb', sql`0`, sql`COALESCE(gs.ram_mb, 0)`)},
           disk_allocated_gb = ${recomputedAllocation('disk_allocated_gb', sql`0`, sql`COALESCE(gs.disk_gb, 0)`)},
           gpu_allocated     = ${recomputedAllocation('gpu_allocated', sql`0`, sql`COALESCE(gs.gpus, 0)`)}
      FROM idle i LEFT JOIN gs ON gs.host_id = i.id
     WHERE h.id = i.id
  `);
}

// Real-CPU saturation guard. `PT_HOST_CPU_REFUSE_PCT` (default 85) refuses
// placement on any host whose host-agent-reported cpu_used_pct exceeds it.
// Without this, the ticket-count check above lets you keep selling vCPU
// even on a host that's already at 95% measured load — the very thing the
// 20× overcommit relies on you NOT doing once you're past the safe zone.
// metadata.cpu_used_pct ships with every 5-s heartbeat (host-agent main.go
// readCPUUsedPct). When the field is absent (older host-agents, stale
// heartbeats), the gate is permissive — fail-open, not closed.
// Runtime-configurable (admin config overcommit.host_cpu_refuse_pct); default
// honors the legacy PT_HOST_CPU_REFUSE_PCT env. Read per-call so a change
// propagates without a redeploy.
export const hostCpuRefusePct = (): number => cfgNumber(K.CPU_REFUSE_PCT);

// The same idea for MEMORY, which until now had no measured guard at all — only
// the accounting reserve (ramAllocRatio below). See the clause in
// hostHealthGate() for the fail-open rationale and config.ts for the 90 default.
// Read per-call, so an operator can retune it without a redeploy.
export const hostRamRefusePct = (): number => cfgNumber(K.RAM_REFUSE_PCT);
// The VM slice's line (config.ts overcommit.vm_slice_refuse_pct): refuse NEW placement before
// pt-vms.slice reaches MemoryHigh, where every tenant on the host stalls. Per-call, like the others.
const vmSliceRefusePct = (): number => cfgNumber(K.VM_SLICE_REFUSE_PCT);

// Placement HEALTH gate — a host must pass ALL of these to receive new work.
// Extends the cpu_used_pct refuse with the disk / load / cordon signals added
// after the 2026-07-21 archive-storm, where cpu% alone (66.8%) let the scheduler
// keep placing on a host that was disk-saturated (92%) + load-30 and could no
// longer boot guests. Each new signal FAILS OPEN (missing metric ⇒ 0 ⇒ passes)
// so a metadata gap can never refuse the whole fleet — only a CONFIRMED
// over-threshold value refuses:
//   - disk hard-floor: used% > 90, computed (1 - fsAvail/fsTotal)×100 — the host
//     ships diskUsage.{fsTotalBytes,fsAvailBytes} (NOT a usedPct field; that's
//     vmDisk, the guest disk). Matches the disk-pressure archive's own formula.
//   - load saturation: load1 > 1.5 × cpu_total  (catches I/O-starved hosts
//     whose cpu% reads low while the run-queue is deep). The metadata key is
//     `load1` — api/hosts.ts writes `md.load1` from the heartbeat's loadAvg1
//     field, and /metrics + the admin panel both read `load1`. This predicate
//     read `loadAvg1`, which NOTHING writes, so COALESCE(NULL, 0) made it
//     unconditionally true: the gate added after the archive storm had never
//     once refused a placement. Verified on prod 2026-08-03 — load1 populated
//     on all three hosts, loadAvg1 NULL on all three.
//   - cordoned: the reconciler set metadata.cordoned='true' (slow-boot / disk).
//   - memory saturation: the MEASURED twin of ramAllocRatio. The ratio bounds
//     PROMISES (ram_allocated_mb, declared guest RAM); this bounds what the host
//     is really using — mem_used_pct = (1 - MemAvailable/MemTotal) × 100, page
//     cache excluded. Before this, RAM was the only resource with an accounting
//     ceiling and no measured backstop, which is why the ratio could not be
//     raised: past it, nothing was watching. Threshold is the one operator knob
//     here (overcommit.host_ram_refuse_pct, default 90) exactly as cpu% is.
//     FAIL-OPEN at 0, deliberately NOT fail-closed at 100 like cpu_used_pct: the
//     CP ships before the host-agents roll, so EVERY host omits mem_used_pct on
//     day one. Fail-closed would empty the fleet the moment this deploys.
// Thresholds are hardcoded on purpose (not operator knobs) except the two refuse
// percentages. Callers embed this after their capacity/region/family predicates.
export const hostHealthGate = (md: SQL = sql`metadata`) => sql`
        COALESCE((${md}->>'cpu_used_pct')::float, 100) < ${hostCpuRefusePct()}
    AND COALESCE((${md}->>'mem_used_pct')::float, 0) < ${hostRamRefusePct()}
    AND COALESCE((${md}->>'vm_slice_mem_pct')::float, 0) < ${vmSliceRefusePct()}
    AND COALESCE(proxy_reachable, true)
    AND COALESCE((1 - (${md}->'diskUsage'->>'fsAvailBytes')::float
                    / NULLIF((${md}->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) <= 90
    AND COALESCE((${md}->>'load1')::float, 0) <= cpu_total * 1.5
    AND COALESCE(${md}->>'cordoned', '') <> 'true'`;

/**
 * WHY the fleet had nothing to offer.
 *
 * `{"error":"no capacity"}` is the only thing a caller ever sees when every
 * host is excluded, and it is actively misleading for the exclusions that are
 * not about capacity at all. A host cordoned `edge_down` — or one this control
 * plane cannot reach on :18048 — is healthy, idle, and invisible: the create
 * reads as a resource shortage and an operator goes looking for a bigger
 * machine. Measured on the two-host rig, where one fully healthy host was
 * unschedulable for a whole campaign and the refusal never once said so.
 *
 * Report a current health exclusion first, then the request's allocation
 * limits. This is a best-effort snapshot AFTER refusal, not the scheduler's
 * transaction snapshot: capacity may already have recovered. Pinned placement
 * uses scheduleOnHost's raw RAM ceiling and narrower health gates.
 * This diagnostic must never turn a 503 into a 500.
 */
type PlacementExclusion = {
  host_id: string; reason: string;
  ram_allocated_mb: number; ram_limit_mb: number;
  // Present only for a host in a DEDICATED pool, so the general-fleet answer
  // keeps its historical shape.
  pool?: string;
};
export type PlacementExclusionRequest = GpuAsk & {
  cpu: number; ramMb: number; diskGb: number;
  pinnedHostId?: string | null;
  // The request's pool (src/hostPools.ts). A host outside the pools this
  // request may use is reported as `pool_dedicated:<pool>` (an unpooled create
  // meeting a reserved host) or `pool_not_requested:general` (a strict pooled
  // create meeting the general fleet), ahead of every other reason: no amount
  // of free capacity there would have placed it.
  pool?: string | null;
  poolFallback?: PoolFallback | string | null;
  // The request's volume mounts (vol/mounts.ts mountPlacement). A host that
  // cannot mount them is reported as `volume_host_unsupported`, ahead of its
  // health and allocation, so every other reason is about a host that COULD
  // have taken the mounts: that is what lets the refusal say "RAM" when the
  // volume-capable hosts are merely full.
  vol?: { minVolV?: number; volFingerprint?: string | null; minVolChunkV?: number; minSharedfsV?: number };
  // The create's per-org RAM overcommit factor (ScheduleRequest.ramOvercommit):
  // a free-choice refusal reports the RAM line that create was judged against.
  ramOvercommit?: number | null;
};

export async function placementExclusions(
  region?: string | null, dbOrTx: DBOrTx = db,
  req?: PlacementExclusionRequest,
): Promise<PlacementExclusion[]> {
  const dcs = region ? resolveRegionToDatacenters(region) : null;
  const pinned = Boolean(req?.pinnedHostId);
  // A pinned create is fenced by pool too (scheduleOnHost `pools`), so a
  // pinned refusal reports the fence the same way a free-choice one does.
  const tiers = poolTiers({ pool: req?.pool, poolFallback: req?.poolFallback });
  const tierArr = sql`ARRAY[${sql.join(tiers.map((t) => sql`${t}`), sql`, `)}]::text[]`;
  const ramLine = pinned ? sql`1::float8` : sql`${ramAllocRatioSql()}${ramOvercommitSql(ramOvercommitOf(req?.ramOvercommit))}`;
  const rows = await dbOrTx.execute(sql`
    SELECT id AS host_id, ram_allocated_mb, pool,
           ram_total_mb * ${ramLine} AS ram_limit_mb,
           CASE
             WHEN NOT (pool = ANY(${tierArr}))
               THEN CASE WHEN pool = ${GENERAL_POOL} THEN 'pool_not_requested:' || pool
                         ELSE 'pool_dedicated:' || pool END
             ${req?.vol && volAsks(volRequirement(req.vol)) ? sql`WHEN NOT COALESCE(${volGate(volRequirement(req.vol))}, false) THEN 'volume_host_unsupported'` : sql``}
             ${req?.gpus && req.gpuType ? sql`WHEN NOT (true${gpuTypeGate(req.gpus, req.gpuType, sql`metadata`)}) THEN 'gpu_type_unsupported'` : sql``}
             WHEN COALESCE(metadata->>'cordoned', '') = 'true'
               THEN 'cordoned:' || COALESCE(NULLIF(metadata->>'cordonReason', ''), 'unspecified')
             WHEN NOT COALESCE(proxy_reachable, true) THEN 'control_plane_cannot_reach_host_rpc'
             WHEN extract(epoch FROM now() - last_heartbeat) >= ${pinned ? 60 : 30} THEN 'heartbeat_stale'
             WHEN COALESCE((metadata->>'cpu_used_pct')::float, 100) >= ${hostCpuRefusePct()} THEN 'cpu_saturated'
             WHEN ${!pinned} AND COALESCE((metadata->>'mem_used_pct')::float, 0) >= ${hostRamRefusePct()} THEN 'memory_saturated'
             WHEN ${!pinned} AND COALESCE((metadata->>'vm_slice_mem_pct')::float, 0) >= ${vmSliceRefusePct()} THEN 'vm_slice_memory_high'
             WHEN ${!pinned} AND COALESCE((1 - (metadata->'diskUsage'->>'fsAvailBytes')::float
                              / NULLIF((metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) > 90
               THEN 'disk_saturated'
             WHEN ${!pinned} AND COALESCE((metadata->>'load1')::float, 0) > cpu_total * 1.5 THEN 'load_saturated'
             ${req ? sql`
             WHEN cpu_total * ${cpuAllocRatioSql()} - cpu_allocated < ${req.cpu} THEN 'cpu_allocation_limit'
             WHEN ram_total_mb * ${ramLine} - ram_allocated_mb < ${req.ramMb} THEN 'ram_allocation_limit'
             WHEN disk_total_gb - disk_allocated_gb < ${req.diskGb} THEN 'disk_allocation_limit'
             WHEN NOT ${gpuRoom(req.gpus ?? 0)} THEN 'gpu_allocation_limit'
             WHEN ${!pinned} AND NOT (${diskOverProvisionGate(incomingRootfsCeiling(req.diskGb))}) THEN 'disk_commitment_limit'
             ` : sql``}
             ELSE NULL
           END AS reason
      FROM ${hosts}
     WHERE state = 'ready'
       AND ${req?.pinnedHostId ? sql`id = ${req.pinnedHostId}` : sql`TRUE`}
       -- Interpolating a JS array straight into ANY() does not bind: drizzle
       -- renders it as a row constructor and Postgres answers
       -- "malformed array literal". The throw
       -- was swallowed by the .catch(() => []) below, so a REGION-SCOPED refusal
       -- lost every exclusion reason and the operator saw a bare "no capacity"
       -- with nothing to act on — while the unscoped path, which never built
       -- this predicate, looked fine. Same ARRAY[...]::text[] form the placement
       -- query itself uses; it is the only site in this file that differed.
       AND ${dcs && dcs.length
         ? sql`region = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])`
         : sql`TRUE`}
     ORDER BY id
     LIMIT 64
  `).catch(() => []);
  return ((rows ?? []) as Array<Omit<PlacementExclusion, 'reason'> & { reason: string | null; pool?: string | null }>)
    .filter((r) => Boolean(r.reason))
    .map((r) => ({ host_id: r.host_id, reason: r.reason as string,
      ram_allocated_mb: Number(r.ram_allocated_mb), ram_limit_mb: Number(r.ram_limit_mb),
      ...(r.pool && r.pool !== GENERAL_POOL ? { pool: r.pool } : {}) }));
}

/**
 * Which resource a create's `no capacity` 503 ran out of, from the
 * placementExclusions of that refusal. A bare "no capacity on a host that can
 * mount these volumes" was sent whenever the request had mounts, so a region
 * whose volume-capable hosts were all full on RAM read as a missing volume
 * host and sent the caller after the wrong problem for hours. The answer is
 * the reason most of the hosts that could have taken the request share; hosts
 * outside the request's pools never could, so they do not count. null when
 * the diagnosis has nothing to go on (it is best-effort and post-refusal).
 */
type CapacityShortfall = 'ram' | 'cpu' | 'disk' | 'gpu' | 'volume_hosts' | 'hosts_unavailable';
const SHORTFALL_RANK: CapacityShortfall[] = ['ram', 'cpu', 'disk', 'gpu', 'hosts_unavailable'];

function shortfallOf(reason: string): CapacityShortfall | null {
  if (reason.startsWith('pool_')) return null;
  if (reason === 'volume_host_unsupported') return 'volume_hosts';
  // Another model of GPU, or none: it could never have taken the request.
  if (reason === 'gpu_type_unsupported') return null;
  if (reason === 'ram_allocation_limit' || reason === 'memory_saturated' || reason === 'vm_slice_memory_high') return 'ram';
  if (reason === 'cpu_allocation_limit' || reason === 'cpu_saturated' || reason === 'load_saturated') return 'cpu';
  if (reason.startsWith('disk_')) return 'disk';
  if (reason === 'gpu_allocation_limit') return 'gpu';
  // cordoned, unreachable, stale heartbeat: healthy capacity that is not on offer.
  return 'hosts_unavailable';
}

export function capacityShortfall(excluded: Array<{ reason: string }>): CapacityShortfall | null {
  const counts = new Map<CapacityShortfall, number>();
  let volumeHosts = 0;
  for (const e of excluded) {
    const s = shortfallOf(e.reason);
    if (s === 'volume_hosts') volumeHosts++;
    else if (s) counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  // Volumes are the answer only when no host that can mount them was in play.
  if (!counts.size) return volumeHosts ? 'volume_hosts' : null;
  let best: CapacityShortfall | null = null;
  for (const s of SHORTFALL_RANK) if ((counts.get(s) ?? 0) > (best ? counts.get(best)! : 0)) best = s;
  return best;
}

/**
 * The human text of a create's capacity 503; every one still starts "no capacity".
 * A pinned create (a template that lives on one host) is judged on that host
 * alone, so "no host has" would overstate it: it names the pinned host instead.
 */
export function noCapacityMessage(shortfall: CapacityShortfall | null, pinned = false): string {
  const pin = 'on the host this template is pinned to';
  if (pinned) switch (shortfall) {
    case 'ram': return `no capacity: not enough free memory (RAM) ${pin}`;
    case 'cpu': return `no capacity: not enough free vCPU ${pin}`;
    case 'disk': return `no capacity: not enough free disk ${pin}`;
    case 'gpu': return `no capacity: no free GPU ${pin}`;
    case 'volume_hosts': return 'no capacity: the host this template is pinned to cannot mount these volumes';
    case 'hosts_unavailable': return 'no capacity: the host this template is pinned to is not accepting new sandboxes right now';
    default: return 'no capacity';
  }
  switch (shortfall) {
    case 'ram': return 'no capacity: no host has enough free memory (RAM) for this sandbox';
    case 'cpu': return 'no capacity: no host has enough free vCPU for this sandbox';
    case 'disk': return 'no capacity: no host has enough free disk for this sandbox';
    case 'gpu': return 'no capacity: no host has a free GPU for this sandbox';
    case 'volume_hosts': return 'no capacity on a host that can mount these volumes';
    case 'hosts_unavailable': return 'no capacity: no host is accepting new sandboxes right now';
    default: return 'no capacity';
  }
}

// Can this host EXECUTE this runtime? The SQL twin of hostSupportsRuntime() in
// runtimes.ts — both answer the same question, so the default lives in exactly
// one place (DEFAULT_RUNNER_KINDS) and this reads it rather than restating it.
//
// NO LONGER INERT. This said "no host writes metadata.runnerKinds, so every row
// takes the ELSE branch"; the host-agent now sends the field on every heartbeat,
// unconditionally (host-agent/cmd/host-agent/main.go, advertisedRunnerKinds).
// So the WHEN branch is the live one, and this gate really does filter: a host
// advertises "isolate" only when it has PT_S3_* credentials, and one without
// them stops attracting cells here rather than failing the spawn later.
//
// microvm is seeded into that array structurally and only ever appended to, so
// the change cannot cost a host its microVM work. Absent, non-array and empty
// still mean microVM — an old agent that sends nothing keeps its placements,
// exactly as hostRunnerKinds() decides it.
//
// jsonb_exists() rather than the `?` operator: `?` is a placeholder character
// in several drivers, and this fragment travels through drizzle's parameter
// binder. The function form has no such ambiguity.
export const hostRunnerKindGate = (runtimeKey: string, metadata = sql`${hosts.metadata}`) => {
  const kind = runnerKindForRuntime(runtimeKey);
  // An unregistered runtime has no runner and belongs on no host. The create
  // path already 400s it; this keeps the two answers identical rather than
  // letting an unknown string fall through to "anywhere".
  if (!kind) return sql`false`;
  const defaultAllows = DEFAULT_RUNNER_KINDS.includes(kind);
  return sql`(
    CASE
      WHEN jsonb_typeof(${metadata}->'runnerKinds') = 'array'
       AND jsonb_array_length(${metadata}->'runnerKinds') > 0
      THEN jsonb_exists(${metadata}->'runnerKinds', ${kind})
      ELSE ${defaultAllows ? sql`true` : sql`false`}
    END
  )`;
};

// A successful exact materialization is visible before the next heartbeat
// publishes templatePresence. Keep this bridge on the host row so the create
// hot path reads one already-loaded JSON value instead of scanning the command
// ledger for every candidate host.
export const recentTemplateMaterialization = (
  templateId: string,
  metadata = sql`${hosts.metadata}`,
) => sql`(
  CASE
    WHEN jsonb_typeof(${metadata}->'recentMaterializations'->${templateId}) = 'number'
    THEN (${metadata}->'recentMaterializations'->>${templateId})::bigint
    ELSE 0
  END > (extract(epoch from NOW()) * 1000 - 60000)::bigint
)`;

// Per-sandbox WORST-CASE rootfs footprint, in bytes. A sandbox's rootfs.ext4 is
// thin-provisioned: the sandboxes.disk_gb the caller requests (Zod max 100, but
// in practice ~2) is NOT the ext4 ceiling — the image is built to grow-to-fit up
// to the TEMPLATE's ext4 size, and the workload can sparsely fill it to that cap.
// Observed on prod host .121 (2026-07-21): 35 boxes each able to reach ~42.9 GB,
// summing far past what disk_allocated_gb (which sums the tiny requested disk_gb)
// ever reflected — pure thin-provision overcommit that walked the host to ENOSPC.
// 40 GiB is the deliberately-pessimistic worst case (a hair over the 42.9 GB
// observed at 10^9 vs 2^30 conversion) — a sandbox's rootfs CANNOT grow past its
// built ext4 size, so this is a real ceiling, not a guess.
const WORST_CASE_ROOTFS_BYTES = 40 * 1024 * 1024 * 1024;
// Safe fraction of a host's REAL disk we let committed rootfs claim. 15% headroom
// covers the non-per-sandbox consumers on the same filesystem (CAS chunks,
// warm/stop snapshots, template rootfs, build scratch, logs, virtiofs shares).
// Deliberately below the live-disk 90% refuse in hostHealthGate: this guard is
// PREDICTIVE (stop committing future fill), the live gate is REACTIVE (stop
// placing once already full). Both must pass.
const DISK_OVERCOMMIT_SAFE_FRAC = 0.85;

// Placement OVER-PROVISION guard — refuses NEW placement on a host whose
// PROJECTED committed rootfs footprint would exceed a safe fraction of its REAL
// disk. This is the missing piece the live-disk gate (hostHealthGate) can't
// cover: hostHealthGate refuses on disk ALREADY used > 90%, but a host at 20%
// used can still be catastrophically OVER-COMMITTED — 35 sparse 40-GiB rootfs on
// a 6.8 TB disk is only ~20% used TODAY yet 1.4 TB of unwritten commitment that
// walks straight to ENOSPC as the boxes fill. disk_allocated_gb can't catch this
// because it sums the tiny REQUESTED disk_gb, not the ext4 grow-to-fit ceiling.
//
// Formula — per-sandbox ceilings SUMMED, not a flat count × worst case:
//   SUM(per_sandbox_ceiling) + WORST_CASE_ROOTFS_BYTES
//        ≤ DISK_OVERCOMMIT_SAFE_FRAC × fsTotalBytes
// where per_sandbox_ceiling = GREATEST(template.total_size_bytes, disk_gb × 1 GiB).
//
// Why the change (2026-08-02): the old form charged EVERY sandbox the pessimistic
// 40 GiB whatever it actually was. Measured on prod: all 337 ready templates carry
// total_size_bytes, averaging 19.4 GiB — so the flat constant over-reserved by ~2×
// and refused placement on hosts with real headroom. A sandbox's rootfs.ext4 cannot
// grow past its template's built size (it is truncate+resize2fs'd to disk_gb, and
// the grow is skipped when disk_gb <= template size), so GREATEST of the two is a
// true ceiling, not an estimate.
//
// STILL FAIL-SAFE in both directions that matter:
//   - template.total_size_bytes NULL (legacy row, no manifest) → COALESCE falls back
//     to the 40 GiB worst case for that sandbox, never to 0.
//   - the sandbox we're about to place is charged the full WORST_CASE, because its
//     template size isn't threaded into this predicate — one pessimistic term out of
//     N is a rounding error and keeps the guard conservative at the boundary.
// `live` mirrors reconcileHostCapacity's disk-occupying set (excludes
// stopped/archived/failed — their rootfs.ext4 is gone/offloaded and reclaims disk).
// Cost: one correlated SUM + PK join per candidate host, vs the previous COUNT.
//
// FAIL-OPEN on a missing metric, exactly like hostHealthGate: if the host hasn't
// shipped diskUsage.fsTotalBytes yet (older agent / stale heartbeat), NULLIF→NULL
// makes the RHS NULL and `count*bytes <= NULL` is NULL → the AND treats it as not
// TRUE, which would REFUSE — so we COALESCE the whole comparison to TRUE. A
// metadata gap thus never refuses the whole fleet; only a host that ships a real
// fsTotalBytes AND is genuinely over-committed is excluded.
// incomingRootfsCeiling: the largest the sandbox we are about to place can grow
// its rootfs.ext4 to. Same rule as the summed rows — GREATEST(template built
// size, requested disk_gb) — because that is what the ext4 grow-to-fit produces.
//
// A flat WORST_CASE_ROOTFS_BYTES here is NOT conservative: create/resize accepts
// disk_gb up to 100 (api/sandboxes.ts) and this codebase now allows per-tier
// template caps well above 40 GiB, so charging 40 GiB lets a host with 50 GiB of
// safe headroom admit a box whose real ceiling is 100 GiB. The row is measured
// correctly on the NEXT placement, but the over-commitment has already happened.
// Falls back to the worst case when the caller can't supply a size.
export function incomingRootfsCeiling(diskGb: number, templateSizeBytes?: number | null): number {
  const requested = Math.max(0, Math.floor(diskGb || 0)) * 1073741824;
  const tpl = Number.isFinite(templateSizeBytes as number) && (templateSizeBytes as number) > 0
    ? (templateSizeBytes as number)
    : WORST_CASE_ROOTFS_BYTES;
  return Math.max(requested, tpl);
}

// The volume daemon's share of the disk counts as committed too: the L1
// block cache may grow to its limit (vol_l1_max_bytes) at any time, and the
// overlays of read/write mounts (vol_overlay_bytes) grow for as long as S3 is
// unreachable. Both are NULL on a host without volumes, and count as 0.
// The guard's two sides: the rootfs a host has committed, and the most it may commit. One
// definition for the gate and for diskOverProvisionRoomBytes below, so the room a count reads is
// the room the gate decides on.
const committedRootfsBytes = () => sql`
        COALESCE(vol_l1_max_bytes, 0) + COALESCE(vol_overlay_bytes, 0) +
        (SELECT COALESCE(SUM(GREATEST(
                  COALESCE(t.total_size_bytes, ${WORST_CASE_ROOTFS_BYTES}),
                  s.disk_gb::bigint * 1073741824
                )), 0)
           FROM ${sandboxes} s
           LEFT JOIN ${templates} t ON t.id = s.template_id
          WHERE s.host_id = ${hosts}.id
            AND s.deleted_at IS NULL
            AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
        )`;
const safeRootfsBytes = (md: SQL = sql`metadata`) => sql`${DISK_OVERCOMMIT_SAFE_FRAC} * NULLIF((${md}->'diskUsage'->>'fsTotalBytes')::float, 0)`;

export const diskOverProvisionGate = (incomingBytes: number = WORST_CASE_ROOTFS_BYTES, md: SQL = sql`metadata`) => sql`
    COALESCE(
      (${committedRootfsBytes()} + ${incomingBytes}
      )::float
        <= ${safeRootfsBytes(md)},
      true)`;

/**
 * The rootfs bytes diskOverProvisionGate still lets a host commit (negative once past its line),
 * per host row. NULL for a host that ships no fsTotalBytes, where the gate fails open. The k-th
 * placement of a sandbox charged `incoming` that commits `c` once placed passes while
 * room - (k - 1) × c >= incoming (browsers/capacity.ts counts browsers this way).
 */
export const diskOverProvisionRoomBytes = () => sql`(${safeRootfsBytes()} - (${committedRootfsBytes()})::float)`;

// How deep the disk-work queue is on a candidate host RIGHT NOW: every command
// the CP has handed it that has not terminalized. This is the queue the clone we
// are about to schedule will join.
//
// WHY THIS AND NOT A REFLINK-CHILDREN COUNT (prod, measured 2026-08-14 from
// host_commands). A create's own work is cheap and identical on every host.
// Queue-free (same-host create depth ≤ 2, 72 h) p50 was 3.28 / 3.86 / 3.43 s on
// ams-1/2/3; for the ONE template that dominated the 08-13 burst it was
// 3.22 / 3.33 / 3.35 s — on hosts holding 40 / 94 / 318 on-disk reflink children
// OF THAT TEMPLATE. An 8× spread in extent-tree children buys a 4% spread in
// clone cost, so a children term would be a number with no measurement under it.
// It would also never drain, and a placement term that only grows can only ever
// end in starvation. What costs is the QUEUE. Same 72 h, by same-host in-flight
// create depth at pick time:
//     depth 0-1  n=466  p50   3.34 s
//     depth 2-3  n= 53  p50  19.28 s
//     depth 4-7  n= 49  p50 104.02 s
//     depth 8-15 n= 55  p50 253.56 s
//     depth 16+  n= 28  p50 490.46 s
// Dividing the two closed buckets past the knee by their midpoints gives 18.9
// and 22.0 s per unit of depth (104.02/5.5, 253.56/11.5) — the wait a create
// inherits is roughly LINEAR in the depth it lands on. Nothing else in the row
// moves like that; every other stage of a create was flat under the burst.
//
// COUNTS EVERY OP, not just clones. Holding same-host create depth ≤ 1 and
// varying the depth of everything ELSE, create p50 went 3.21 s (0 others) → 4.76
// (1-2) → 64.74 (3-5). The ops overlapping slow (>60 s) creates were
// sandbox.backup 990, warm_chunks 180, stop 137, archive 54, materialize 44 —
// five different gates (cloneGate, backupPauseGate, archiveGate, heavyOpsGate,
// buildGate), one XFS, nothing bounding the total. An op-filtered count would
// also lose its grip silently every time an op is added; sandbox.egress_policy
// is the only op here that misses the disk and it ran 64 times in a week.
//
// A row is only visible to other transactions once the create tx COMMITS
// (schedule() and enqueueHostCommand run in the same tx — api/sandboxes.ts), so
// creates whose transactions genuinely overlap can still pick the same host.
// The exposure is one tx duration against the arrival rate: the busiest 30 s
// bucket of the whole 08-13 burst held 20 creates fleet-wide, 0.67/s. And it
// self-corrects — the host they double-booked is the deeper one on the very
// next placement.
const hostInFlightDepth = () => sql`(
        SELECT count(*) FROM ${hostCommands} c
         WHERE c.host_id = ${hosts}.id
           AND c.status IN ('pending', 'in_progress'))`;

// How many DISTINCT hosts this sandbox has been (re)started on in the recent
// window — the bounce signal. A stopped box refused for a stale guest-IP
// reservation is re-placed onto another host on each retry (api/sandboxes.ts);
// when the reservation is leaked (no live neighbour holds the IP) the box walks
// the fleet, 30+ hops, killing its process each time (prod 2026-10-13, ~1,003
// boxes). Past resume_flap_host_cap distinct hosts in this window, the resume
// path holds it on its source instead of hopping again.
const RESUME_FLAP_WINDOW_S = 600;
export async function resumeHostHops(dbOrTx: DBOrTx, sandboxId: string): Promise<number> {
  const rows = await dbOrTx.execute(sql`
    SELECT count(DISTINCT host_id)::int AS n FROM ${hostCommands}
     WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.start'
       AND created_at > now() - make_interval(secs => ${RESUME_FLAP_WINDOW_S})
  `) as any[];
  return Number(rows?.[0]?.n ?? 0);
}
// Distinct hosts a resume may re-place a box across (for a stale-IP conflict)
// before the flap guard holds it on its source. Read per-call, live-tunable.
export const resumeFlapHostCap = (): number => cfgNumber(K.RESUME_FLAP_HOST_CAP);

// In-flight (pending + in_progress) sandbox.unarchive commands a host holds right
// now. The /start restore path (api/sandboxes.ts) re-homes an archived box to its
// ORIGINAL host — right for a single restore (local snap, CPU family) but a burst
// archived off one host all re-homes to it and serializes behind that host's
// 2-wide heavyOpsGate. This is the signal /start uses to spill the overflow to
// the scheduler. Mirrors the archive_held count in hostCommandClaim.ts.
export async function hostInflightUnarchiveCount(dbOrTx: DBOrTx, hostId: string): Promise<number> {
  const rows = await dbOrTx.execute(sql`
    SELECT count(*)::int AS n FROM ${hostCommands}
     WHERE host_id = ${hostId} AND op = 'sandbox.unarchive'
       AND status IN ('pending', 'in_progress') AND finished_at IS NULL
  `) as any[];
  return Number(rows?.[0]?.n ?? 0);
}

// Most in-flight unarchives a restore lets pile on the box's original host before
// spilling to the scheduler to spread across same-family hosts. Read per-call so
// it retunes live like ram_alloc_ratio.
export const unarchiveHomeSpillMax = (): number => cfgNumber(K.UNARCHIVE_HOME_SPILL_MAX);

// CPU allocation overcommit ratio — a host's allocatable vCPUs = cpu_total × this.
// Every SQL use multiplies an INTEGER column (cpu_total) by this value, so Postgres
// infers the bind parameter as integer unless it is cast: a fractional ratio
// (1.5 — a value the registry accepts) made every create, placement explain,
// prewarm and /v1/regions query fail with `invalid input syntax for type
// integer: "1.5"`. In SQL a ceiling goes through cpuAllocRatioSql() (per pool,
// below), which binds every ratio as ::float8 itself, like the RAM twin
// (cpuAllocRatio.float8.test.ts enforces it).
export const cpuAllocRatio = (): number => cfgNumber(K.CPU_ALLOC_RATIO);

// PER-POOL CPU ratio (overcommit.cpu_alloc_ratio_by_pool), the CPU twin of the
// per-pool RAM ratio below. A dedicated pool may carry its own ratio; every
// other host — the general fleet always — uses the global cpuAllocRatio()
// above. EVERY place that computes a host's CPU allocation ceiling
// (cpu_total × ratio) must go through cpuAllocRatioSql() in SQL or
// cpuAllocRatioFor() in TS: placement, its atomic re-check, scheduleOnHost,
// reserveCapacity, residentStartFits, the exclusion report and the capacity
// views all have to agree, or a host is offered work its own admission check
// then refuses. poolCpuRatio.test.ts fences the source;
// scheduler.poolCpuRatio.int.test.ts holds the paths to it against Postgres.
//
// Unlike the global (min 1), a pool entry may be BELOW 1 (min 0.1): cpu_total is
// online cores × PT_CPU_OVERCOMMIT (default 5, host-agent hostVCPUTotal), so on
// a default host 0.2 = one guest vCPU per physical core, 0.4 = two.
//
// Re-read and re-checked per call (live-tunable), and an entry outside the
// registry bounds, non-numeric or naming 'general' is ignored rather than
// trusted, exactly like poolRamRatios().
export function poolCpuRatios(): Record<string, number> {
  const raw = cfgJson<Record<string, unknown>>(K.CPU_ALLOC_RATIO_BY_POOL);
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [pool, v] of Object.entries(raw)) {
    if (pool === GENERAL_POOL) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (v < POOL_CPU_RATIO_MIN || v > POOL_CPU_RATIO_MAX) continue;
    out[pool] = v;
  }
  return out;
}

/** The CPU allocation ratio for a host in `pool` (TS twin of cpuAllocRatioSql). */
export function cpuAllocRatioFor(pool: string | null | undefined): number {
  const r = pool ? poolCpuRatios()[pool] : undefined;
  return r ?? cpuAllocRatio();
}

/**
 * SQL fragment: the effective CPU allocation ratio of the host row in scope, as
 * float8 (cpu_total is an INTEGER column; see the cast note above). `pool` is
 * that row's pool column (default: unqualified `pool`). With no per-pool entries
 * it renders exactly `<global>::float8`, so an empty map is today's SQL.
 */
export function cpuAllocRatioSql(pool: SQL = sql`pool`): SQL {
  const global = cpuAllocRatio();
  const entries = Object.entries(poolCpuRatios());
  if (!entries.length) return sql`${global}::float8`;
  const whens = entries.map(([p, r]) => sql`WHEN ${p} THEN ${r}::float8`);
  return sql`(CASE ${pool} ${sql.join(whens, sql` `)} ELSE ${global}::float8 END)`;
}

// RAM RESERVE ratio: a host's allocatable RAM for NEW placement is
// ram_total_mb × this. Hosts advertise raw /proc/meminfo MemTotal
// (hosts/host-agent/cmd/host-agent/main.go hostCapacity), which discounts
// nothing, so without this the scheduler could commit 100% of physical RAM.
// NEW placement only, see the RAM predicate in tryAllocateOnAnyHost.
// The default 0.8 is sized to pt-vms.slice's own MemoryHigh=80%; it is a
// defensible round number, NOT an arithmetic identity. The slice also carries
// CH RSS (~30-50 MiB/VM), guest page tables, virtiofsd and its virtio-fs page
// cache (launchVirtiofsd puts virtiofsd in the same slice), none of which
// ram_allocated_mb counts, so real slice usage at full accounted packing sits
// above 80%. It is strictly better than 1.0; tighten it from measurement, not
// from arithmetic. Note initLaunchMode() (cgroup.go) disables per-VM cgroup
// isolation entirely when systemd-run is missing or pt-vms.slice is not loaded,
// so on such hosts this reserve is the only memory defence and stands alone.
export const ramAllocRatio = (): number => cfgNumber(K.RAM_ALLOC_RATIO);

// PER-POOL RAM ratio (overcommit.ram_alloc_ratio_by_pool). A dedicated pool may
// carry its own ratio; every other host — the general fleet always — uses the
// global ramAllocRatio() above. EVERY place that computes a host's RAM
// allocation ceiling (ram_total_mb × ratio) must go through ramAllocRatioSql()
// in SQL or ramAllocRatioFor() in TS: placement, the atomic re-check,
// reserveCapacity, residentStartFits, the exclusion report and the capacity
// views all have to agree, or a host is offered work its own admission check
// then refuses. scheduler.poolRamRatio.int.test.ts holds them to it.
//
// The map is re-read and re-checked per call (live-tunable like the global), and
// an entry that is not a finite number in the registry bounds, or that names
// 'general', is ignored rather than trusted: config validation refuses such a
// write, this only keeps a hand-edited row from leaking into SQL.
export function poolRamRatios(): Record<string, number> {
  const raw = cfgJson<Record<string, unknown>>(K.RAM_ALLOC_RATIO_BY_POOL);
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [pool, v] of Object.entries(raw)) {
    if (pool === GENERAL_POOL) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (v < POOL_RAM_RATIO_MIN || v > POOL_RAM_RATIO_MAX) continue;
    out[pool] = v;
  }
  return out;
}

// NO RAM OVERCOMMIT ON A GPU HOST (hosts.gpu_total > 0). A GPU guest is booted
// with its device passed through (VFIO), and passthrough pins ALL of the guest's
// RAM at boot: it cannot be swapped, reclaimed or ballooned. So a GPU host's
// RAM is spent the moment a GPU guest starts, not as its guests touch it, and a
// ratio above 1 there books RAM that does not exist: the host or the VMM is
// OOM-killed instead of the scheduler saying no. Its ratio is held at 1 at most
// (a ratio BELOW 1 is a reserve, and stays), and so is every create it takes,
// GPU or CPU, since all of them share the same physical RAM. Both twins below
// apply it, so every place that reads the ceiling agrees as before.

/** The RAM allocation ratio for a host in `pool` (TS twin of ramAllocRatioSql); at most 1 on a GPU host. */
export function ramAllocRatioFor(pool: string | null | undefined, gpuTotal?: number | null): number {
  const r = (pool ? poolRamRatios()[pool] : undefined) ?? ramAllocRatio();
  return gpuTotal != null && gpuTotal > 0 ? Math.min(r, 1) : r;
}

/**
 * SQL fragment: the effective RAM allocation ratio of the host row in scope, as
 * float8. `pool` and `gpuTotal` are that row's columns (default: unqualified, for
 * queries reading hosts unaliased). With no per-pool entries it renders exactly
 * `<global>::float8`, so an empty map is today's SQL. The GPU clamp renders only
 * while some ratio is above 1: at or below 1 it changes nothing, and the SQL
 * stays today's byte for byte.
 */
export function ramAllocRatioSql(pool: SQL = sql`pool`, gpuTotal: SQL = sql`gpu_total`): SQL {
  const global = ramAllocRatio();
  const entries = Object.entries(poolRamRatios());
  const ratio = entries.length
    ? sql`(CASE ${pool} ${sql.join(entries.map(([p, r]) => sql`WHEN ${p} THEN ${r}::float8`), sql` `)} ELSE ${global}::float8 END)`
    : sql`${global}::float8`;
  if (Math.max(global, ...entries.map(([, r]) => r)) <= 1) return ratio;
  return sql`(CASE WHEN ${gpuTotal} > 0 THEN LEAST(${ratio}, 1::float8) ELSE ${ratio} END)`;
}

// PER-ORG RAM OVERCOMMIT (limits.org_overrides[org].ramOvercommit, config.ts
// orgRamOvercommit; unset for every org by default). A create of an org with a
// factor F has room on a host while
//     ram_allocated_mb + ram_mb <= ram_total_mb x ramAllocRatioSql() x F.
// Only that ROOM CHECK changes, in the three places a create judges it, which
// must agree or a reservation re-check refuses the host its own candidate read
// offered: candidateHostsWhere (the placement's and the burst-spread read's
// WHERE) and allocationStatement's atomic re-check. The booking is the sandbox's
// full ram_mb as before (hosts.ram_allocated_mb, the capacity recompute, billing),
// so every other org simply sees less room on a host such an org filled past its
// line. hostHealthGate's MEASURED memory refuse still applies to every create.
// The lottery still weighs free RAM against the unscaled ceiling: F decides
// eligibility, never the ranking. A GPU host never takes F (NO RAM OVERCOMMIT ON
// A GPU HOST above): the factor is 1 there, whoever asks.

/** A placement request's RAM overcommit factor: a finite number in (1, ORG_RAM_OVERCOMMIT_MAX], else 1. */
export function ramOvercommitOf(f: unknown): number {
  return typeof f === 'number' && Number.isFinite(f) && f > 1 && f <= ORG_RAM_OVERCOMMIT_MAX ? f : 1;
}

/**
 * The factor's SQL, appended to `ram_total_mb * ${ramAllocRatioSql()}`. Empty
 * at 1, so a request without the factor renders today's statement byte for byte
 * (scheduler.orgRamOvercommit.test.ts holds it). 1 on a GPU host.
 */
function ramOvercommitSql(f: number): SQL {
  // Both branches typed float8 inside the CASE: Postgres types a CASE from its
  // first branch, so a bare `THEN 1` made the factor's parameter an integer and
  // any fractional F failed with 22P02 before the statement ran.
  return f === 1 ? sql`` : sql` * (CASE WHEN gpu_total > 0 THEN 1::float8 ELSE ${f}::float8 END)`;
}

// One atomic "find a host with room, allocate on it" attempt. Picks via a
// weighted-random lottery on absolute free RAM — a 100 GB-free host is ~10×
// more likely to win than a 10 GB-free host, but both get traffic. A pure
// "highest free-%" ORDER BY was deterministic and channelled every burst into
// the same biggest host until it caught up, defeating the spread.
// (No backticks in this template literal — they close the JS string early
// and Bun reports 'free_ram_mb is not defined'.)
// Volumes v1 placement gate, the same shape as minSecretPolicyV: a sandbox with
// at least one mount passes minVolV 1 and the volumes' object-store
// fingerprint. Inert (TRUE) for every sandbox without mounts.
// A format 2 volume (vol/chunks.ts) also needs a host that reads chunked
// blocks: heartbeat volChunkV, kept in hosts.metadata like volPrewarmV.
// A required shared-volume mount needs a host that runs the shared-volume
// client: heartbeat sharedfsV (vol/sharedfs.ts sharedfsServed reads it alike).
type VolRequirement = { minVolV: number; fingerprint: string | null; minChunkV: number; minSharedfsV: number };
const NO_VOL: VolRequirement = { minVolV: 0, fingerprint: null, minChunkV: 0, minSharedfsV: 0 };
function volRequirement(req: { minVolV?: number; volFingerprint?: string | null; minVolChunkV?: number; minSharedfsV?: number }): VolRequirement {
  return { minVolV: Math.max(0, req.minVolV ?? 0), fingerprint: req.volFingerprint ?? null, minChunkV: Math.max(0, req.minVolChunkV ?? 0), minSharedfsV: Math.max(0, req.minSharedfsV ?? 0) };
}
const volAsks = (v: VolRequirement) => v.minVolV > 0 || v.minSharedfsV > 0;
function volGate(v: VolRequirement, md: SQL = sql`${hosts.metadata}`) {
  if (!volAsks(v)) return sql`TRUE`;
  const sfs = v.minSharedfsV > 0
    ? sql` AND (CASE WHEN (${md}->>'sharedfsV') ~ '^[0-9]{1,9}$' THEN (${md}->>'sharedfsV')::int ELSE 0 END) >= ${v.minSharedfsV}`
    : sql``;
  if (v.minVolV <= 0) return sql`(TRUE${sfs})`;
  const chunk = v.minChunkV > 0 ? sql` AND COALESCE((${md}->>'volChunkV')::int, 0) >= ${v.minChunkV}` : sql``;
  return v.fingerprint
    ? sql`(${hosts.volV} >= ${v.minVolV} AND ${hosts.volConfigFingerprint} = ${v.fingerprint}${chunk}${sfs})`
    : sql`(${hosts.volV} >= ${v.minVolV}${chunk}${sfs})`;
}

/**
 * Each candidate host's metadata, unpacked ONCE per host for a placement read: a `CROSS JOIN
 * LATERAL ... u` whose `u.md` is the metadata without templatePresence, and `u.tpl_local` whether
 * the host holds `preferTemplateDir`'s rootfs (false when no template's locality ranks).
 *
 * WHY. hosts.metadata is ~150 KB raw on a general host, 146 KB of it templatePresence
 * (prod 2026-12-09), stored compressed out of line. Postgres unpacks a column value
 * again for every expression that reads it, and the candidate WHERE plus the ranking
 * read it ~25 times per host (health, disk, CPU features, runner kinds, S3, snapshot and
 * template locality, the lottery). Prod, 30 such reads at once over the EU general
 * hosts: p50 158 ms, max 189 ms; unpacked once per host: p50 25 ms, max 35 ms (no
 * metadata at all: 17 ms). A burst of creates paid that on every reservation.
 *
 * Two unpacks per host: `md`, and the template presence for `tpl_local`. Only a boolean
 * of the presence leaves the subquery: a locking read keeps a copy of every row of `u`
 * (for its re-check after a lock wait), and the presence itself would carry ~146 KB a
 * host through the sort. OFFSET 0 keeps the planner from folding the subquery into the
 * scan, which would put every read back on the stored value. Every key a gate or the
 * ranking reads is in `md`: `-` removes only the top-level templatePresence. The
 * presence is read where the last presence beat put it (hostTemplatePresence.ts): with
 * flags.host_template_presence_column that is hosts.template_presence, and `md` is
 * small.
 *
 * A ROW UPDATED SINCE THE SNAPSHOT (allocationStatement's FOR NO KEY UPDATE OF hosts, whether
 * it waited for the lock or not): its re-check reads the row's new columns but this
 * copy of `u`, so the metadata gates (cordon, health, CPU features, runner kinds, S3)
 * are as of the statement's snapshot. A placement can therefore land up to one
 * statement's duration (tens of ms) after a cordon commits. Nothing relies on a cordon
 * being absolute from its commit: a cordon's drain moves `state`, which is re-checked
 * on the new row, and a sandbox reserved just before a cordon already arrives ~231 ms
 * after it (reservation to spawn transaction). Re-checking the metadata in the UPDATE
 * instead would turn "the next host" into "no host". The capacity columns, the pool and
 * the counters are re-checked on the new row as before.
 */
function placementMetadata(preferTemplateDir: string | null): SQL {
  return sql`CROSS JOIN LATERAL (SELECT ${hosts.metadata} - 'templatePresence' AS md, ${preferTemplateDir
    ? sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements(
                 COALESCE(${templatePresenceSql(sql`${hosts.metadata}`, sql`${hosts.templatePresence}`)}->'templates', '[]'::jsonb)
               ) p
         WHERE p->>'name' = ${preferTemplateDir}
           AND COALESCE((p->>'hasRootfs')::boolean, false)
      )`
    : sql`false`} AS tpl_local OFFSET 0) u`;
}

/**
 * THE RESERVATION SENT WITHOUT ITS COMMENTS (placement.compact_reservation_sql, off by default).
 *
 * The pick statement below was 18-19 KB of text, 13 KB of it `--` comments. The
 * driver (patches/postgres) keeps two things only for a statement of at most
 * 16,384 characters: the parameter types this process has described, which let a
 * connection that has not prepared the statement send Parse, Bind and Execute in
 * one write, and the warm-on-open list a new connection prepares before its first
 * query. Above it, the pick is cold on every connection that has not run it yet,
 * and request connections live 42-70 s (db/poolSize.ts REQUEST_LIFETIME_TOP_S).
 * A cold pick goes out alone (Parse + Describe), waits a round trip, executes
 * and takes the host row lock, and `apply` and COMMIT follow only once its
 * reply is back: the lock spans a round trip that a warm reservation does not
 * have. In a burst every reservation queued on that host row waits it out.
 * Measured with the real reserveHost through a 15 ms round trip (EU CP to its
 * database): one reservation on a connection that had not run it took 91 ms
 * (6 round trips) against ~17 ms warm; a c100 burst's server-side time from
 * BEGIN to apply was p90 128-155 ms on cold connections against 5-6 ms warm.
 * Prod 2026-12-11 14:49Z c100 (bench-lab): the first creates, with no queue
 * ahead of them, spent 139-159 ms in the reservation and 24-33 ms in the
 * admission statement beside it.
 *
 * Sent without its comments the pick is 2.8-3.9 KB, so the driver keeps its types:
 * the reservation is BEGIN through COMMIT in one round trip on every connection, as
 * on a warm one (scheduler.compactSql.int.test.ts: 1 round trip against 3 on a new
 * connection). Only comments, trailing blanks and blank lines are left out; the
 * statements, their parameters and their locks are unchanged
 * (scheduler.compactSql.test.ts renders every variant both ways).
 *
 * Under the limit the pick also joins warm-on-open's list, as the create's other
 * statements already are (db/warmOnOpen.ts: run inside a transaction, pinned by a
 * create): a new request connection prepares it before its first query instead of on
 * its first reservation. That is server memory for each connection's life (a few
 * hundred KB for a prepared pick, which a connection that reserves holds anyway) and
 * a few ms more of warm-up per new connection; the round trip saved comes from the
 * remembered types alone. Watch [db.warm] when turning the flag on.
 */
const compactTemplates = new WeakMap<TemplateStringsArray, readonly string[]>();

/**
 * A template's static parts without their `--` line comments, the blanks those
 * leave at line ends and the lines they leave blank; or null when that is not
 * certain to be the same SQL. It refuses anything it does not read: a block
 * comment, a backslash, an E'' string, a `$` (static SQL here has no dollar
 * quotes; parameters are not in the static parts), a carriage return, quoted text
 * that holds a line break, is left open or has an interpolation inside, and a
 * comment with an interpolation inside. So every blank it removes is outside
 * quoted text, and quoted strings ('..' and "..") are copied as they are. The last
 * line, which may run into the next interpolation, keeps its trailing blanks.
 */
export function stripSqlLineComments(parts: readonly string[]): string[] | null {
  const SEP = '\u0000';
  const s = parts.join(SEP);
  if (!s.includes('--')) return [...parts];
  if (/\/\*|\\|\$|\r|(^|[^A-Za-z0-9_])[Ee]'/.test(s)) return null;
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === '-' && s[i + 1] === '-') {
      const nl = s.indexOf('\n', i);
      const end = nl < 0 ? s.length : nl;
      if (s.slice(i, end).includes(SEP)) return null;
      i = end;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      for (;;) {
        if (j >= s.length || s[j] === SEP || s[j] === '\n') return null;
        if (s[j] === c) { if (s[j + 1] === c) { j += 2; continue; } break; }
        j++;
      }
      out += s.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  const lines = out.split('\n');
  const last = lines.length - 1;
  const kept = lines
    .map((l, k) => (k < last ? l.replace(/[ \t]+$/, '') : l))
    .filter((l, k) => l.trim() !== '' || k === 0 || k === last)
    .join('\n');
  const back = kept.split(SEP);
  return back.length === parts.length ? back : null;
}

/**
 * sql`` for the reservation's statements: their comments left out of the text sent
 * when placement.compact_reservation_sql is on (see above). Each template is
 * stripped once, on its first use.
 */
function reservationSql(strings: TemplateStringsArray, ...values: any[]): SQL {
  let on = false;
  try { on = cfgBool(K.COMPACT_RESERVATION_SQL); } catch { on = false; }
  if (!on) return sql(strings, ...values);
  let parts = compactTemplates.get(strings);
  if (parts === undefined) {
    parts = stripSqlLineComments(strings) ?? strings;
    compactTemplates.set(strings, parts);
  }
  return sql(parts as unknown as TemplateStringsArray, ...values);
}

/**
 * Warm-snapshot locality's rank of host `u` (allocationStatement's ORDER BY, spreadRankStatement's k_snapshot, the
 * same text): with one name, 1 for a host whose heartbeat lists that capture, else 0. With several, in order of
 * preference, the first name a host lists ranks it highest: n for the first, down to 1 for the last, 0 for none.
 */
function snapshotRank(names: readonly string[]): SQL {
  const has = (name: string) => sql`EXISTS (
                SELECT 1 FROM jsonb_array_elements(
                         COALESCE(u.md->'snapshotTemplates', '[]'::jsonb)
                       ) s
                 WHERE s->>'name' = ${name}
              )`;
  if (names.length === 1) return sql`(
              CASE WHEN ${has(names[0]!)} THEN 1 ELSE 0 END
            )`;
  return sql`(
              CASE ${sql.join(names.map((n, i) => sql`WHEN ${has(n)} THEN ${sql.raw(String(names.length - i))}`), sql` `)} ELSE 0 END
            )`;
}

/**
 * Template locality's rank of host `u` (allocationStatement's ORDER BY, spreadRankStatement's k_template, one text
 * for both): 1 for a host whose heartbeat lists the template's rootfs dir (u.tpl_local), or that materialized the
 * template recently, or that holds the create's warm snapshot; else 0.
 *
 * The snapshot term. A create that restores a stateful capture reads the capture's own rootfs, never the
 * template's, so a host's [template-evict] removes the template rootfs as untouched for 72 h while the capture it
 * restores from stays. Without the term, among hosts that all hold the capture, the ones that still had the unused
 * file took every create: prod us-east, 2026-12-21 13:56Z on, node22-us placed 491 to 3 for four hours, a burst of
 * 100 all on the slower host. The snapshot key above still ranks capture holders first; this one only stops a
 * missing rootfs from splitting them.
 */
function templateLocalityRank(dir: boolean, tplId: string | null | undefined, snap: readonly string[] | null | undefined): SQL {
  return sql`(
              CASE WHEN
                ${dir ? sql`u.tpl_local` : sql`false`}
                OR ${tplId
                  ? recentTemplateMaterialization(tplId, sql`u.md`)
                  : sql`false`}
                OR ${snap && snap.length ? sql`${snapshotRank(snap)} > 0` : sql`false`}
              THEN 1 ELSE 0 END
            )`;
}

/**
 * A GPU HOST TAKES A CPU SANDBOX LAST (allocationStatement's first ORDER BY key,
 * spreadRankStatement's k_no_gpu, the same text). A GPU host costs many times a
 * CPU host, and every CPU sandbox on it is RAM and vCPUs a GPU create can then
 * not have. So a create that asks for no GPU ranks every host without one above
 * every host with one, ABOVE warm-snapshot, rootfs and volume locality: a cold
 * boot on a CPU host is cheaper than a warm fork that squats on a GPU box. A
 * REORDER, never a filter: a fleet of GPU hosts only (one GPU box run on its
 * own) still places CPU sandboxes, on them. null for a GPU create: every
 * candidate has a free GPU (candidateHostsWhere), so the key would not order
 * anything, and its statement stays today's.
 */
function noGpuRank(gpus: number): SQL | null {
  return gpus > 0 ? null : sql`(gpu_total = 0)`;
}

function allocationStatement(
  req: { cpu: number; ramMb: number; diskGb: number; gpuType?: string | null; runtime?: string | null; returnHostFacts?: boolean; excludeGpuHosts?: boolean; preferSnapshotRestores?: boolean },
  gpus: number,
  datacenters: string[] | null,   // resolved DC codes to place on (region → DCs); null = anywhere
  preferTemplateDir: string | null,
  preferTemplateId: string | null,
  excludeHostIds: string[] | null = null,
  family: string | null = null,
  preferSnapshotName: readonly string[] | null = null,
  requireS3Configured = false,
  requiredVsockCid: number | null = null,
  minSecretPolicyV = 0,
  vol: VolRequirement = NO_VOL,
  preferHostIds: string[] | null = null,
  pollingHostIds: string[] | null = null,
  // ONE host pool per attempt (src/hostPools.ts). schedule() walks the
  // request's tiers — the named pool, then general when its fallback allows —
  // so a dedicated host is only ever a candidate for a request that named it.
  pool: string = GENERAL_POOL,
  guestKernel: string | null = null,
  // The preferred hosts rank first only while their allocated RAM after this
  // placement stays at or under this fraction of their raw RAM. null = always.
  preferRamLine: number | null = null,
  // A memory resume: the CPU features of the host its snapshot was taken on.
  memoryImageCpuFeatures: CpuFeatures | null = null,
  admitted: SQL = sql`TRUE`,
  rememberHost = false,
  // The burst-spread pick's reservation (reserveSpread): only this host, the one
  // its pick chose. null = any candidate, as always.
  onlyHostId: string | null = null,
  // The per-org RAM overcommit factor (ramOvercommitOf): the cand WHERE and the
  // atomic re-check below both scale the RAM line by it, the same value, so the
  // two never disagree. 1 = today's statement, byte for byte.
  ramOvercommit = 1,
  // The reservation is its own transaction (reserveHost without a caller's tx):
  // its COMMIT need not wait for the WAL flush and replica (synchronous_commit
  // off for it alone). Nothing is lost that is not recomputed: a reservation that
  // dies with the server leaves *_allocated low until reconcileHostCapacity
  // recomputes every host's allocation from its live sandboxes, and a later
  // durable commit (the create's own) flushes the WAL up to and past it anyway.
  // Never inside a caller's transaction: its COMMIT is the create's.
  asyncCommit = false,
  // flags.create_reserve_setwise (reservationSetwise): this reservation may apply set-wise in a batch of its host.
  // Only a reservation that asks no GPU and remembers no host for a caller's transaction; the statements are unchanged.
  setwise = false,
): Reservation {
  const exclude = excludeHostIds && excludeHostIds.length ? excludeHostIds : null;
  const polling = pollingHostIds && pollingHostIds.length ? pollingHostIds : null;
  const prefer = preferHostIds && preferHostIds.length ? preferHostIds : null;
  const pick = reservationSql`
    WITH cand AS (
      SELECT id FROM ${hosts} ${placementMetadata(preferTemplateDir)}
      WHERE ${candidateHostsWhere(req, gpus, datacenters, exclude, family, requireS3Configured, requiredVsockCid, minSecretPolicyV, vol, pool, guestKernel, memoryImageCpuFeatures, admitted, ramOvercommit, sql`u.md`)}${onlyHostId ? sql` AND id = ${onlyHostId}` : sql``}
      -- Template-locality ORDER BY (primary), then weighted-random lottery
      -- (secondary). When preferTemplateDir is set, every host whose
      -- heartbeat'd templatePresence includes that dir with hasRootfs=true
      -- gets a +1 boost, so the scheduler ALWAYS picks an already-local host
      -- before materializing on a fresh one. Saves a) the ~1-3 s S3 fetch
      -- and b) the storage cost of replicating popular templates onto every
      -- host. Falls through to the random lottery when no host has the
      -- template OR every local host is saturated.
      --
      -- The weighted-random part: weight = (100 - cpu_used_pct)² × free-RAM%.
      -- Was (100-cpu) × ABSOLUTE free-RAM, which let the biggest host win on
      -- raw GB even while busier — e.g. a 188 GB host at 26% CPU out-weighed an
      -- IDLE 62 GB host, so every spawn bin-packed onto one box until its
      -- concurrent UFFD restores starved inbound RX (504s). Two fixes:
      --   • free-RAM PERCENTAGE (size-neutral) — a big host no longer wins just
      --     for being big; placement follows relative headroom.
      --   • SQUARED cpu term — a loaded host's weight drops sharply, so the
      --     idle host strongly wins, while random() still prevents herd-on-one
      --     within a sub-heartbeat burst.
      -- GREATEST(..., 1) prevents underflow to 0.
      ORDER BY
        ${noGpuRank(gpus) ? sql`${noGpuRank(gpus)} DESC,` : sql``}
        -- Warm-snapshot locality: a stateful template's
        -- sub-second fork only happens on a host that carries its warm
        -- snapshot — anywhere else degrades to a multi-second cold boot. As
        -- snapshots propagate host-by-host after a (re)bake, this turns the
        -- propagation window from a cold-boot lottery into warm-whenever-
        -- possible. Outranks rootfs locality. A host with the snapshot need not
        -- hold the template rootfs (evicted as untouched: restores read the
        -- capture's own), so the rootfs key counts the snapshot as local too.
        ${preferSnapshotName
          ? sql`${snapshotRank(preferSnapshotName)} DESC,`
          : sql``}
        ${preferTemplateDir || preferTemplateId
          ? sql`${templateLocalityRank(!!preferTemplateDir, preferTemplateId, req.preferSnapshotRestores ? preferSnapshotName : null)} DESC,`
          : sql``}
        -- Volume locality: the hosts holding a live node replica of the
        -- sandbox's volumes (below its per-host cap), else the host that last
        -- mounted them, still hold their blocks in their local cache;
        -- anywhere else the first reads fetch them lazily (up to 7-9 s for a
        -- build-heavy session). Every preferred host ranks the same, so the
        -- keys below spread a fan-out across them. Below template locality,
        -- whose miss can cost a full materialize, and above queue depth and
        -- the lottery, which would otherwise scatter a volume's sessions
        -- across the fleet. A soft key like the others: the WHERE above
        -- already decided eligibility.
        --
        -- Locality YIELDS at the host's raw RAM (preferRamLine). Every create
        -- of an org whose sandboxes share one drive volume prefers the same
        -- host, and this key outranks the free-RAM lottery, so it used to pack
        -- that host up to the overcommit ratio. A stopped box there with a
        -- private mount can restart only on that host, and its start then failed
        -- at the ceiling. Prod 2026-10-31: one org packed .122 to 473 of 490 GiB
        -- allocatable while peers sat at 30-57%, and its restarts answered 118
        -- 503s in two minutes. Past the line the lottery places the create, and
        -- the band up to the ratio stays with the host's own residents.
        ${prefer ? sql`(id = ANY(${textArrayParam(prefer)})${preferRamLine == null ? sql`` : sql` AND ram_allocated_mb + ${req.ramMb} <= ram_total_mb * ${preferRamLine}::float8`}) DESC,` : sql``}
        -- Placement lottery, weighted by the resource that actually RUNS OUT.
        --
        -- This used to square the CPU-idle term and multiply it by free-RAM%:
        --     power(100 - cpu_used_pct, 2) * free_ram_pct * random()
        -- CPU-idle² spans 1…10,000 while free-RAM% spans 0…100, so CPU outweighed
        -- RAM by two orders of magnitude — and CPU is not what saturates. Measured
        -- on prod 2026-07-28: .119 held 48 GiB LESS free RAM than .121 yet won ~64%
        -- of the lottery (weight 575,320 vs 414,096) purely for reading 2.7%
        -- cpu_used_pct against 24.8%. Big shapes concentrated there (6c/12288m:
        -- 86 → .119 vs 45 → .121), its RAM ratcheted up in 12 GB steps while its CPU
        -- stayed idle, it crossed the 0.8 reserve, fell out of candidacy entirely,
        -- and every create funnelled onto .121 until that hit the line too — 71
        -- no_capacity events over 4 hours, a 39% refusal rate, with 107-118 GB of
        -- physical RAM free fleet-wide the entire time. Nothing was full; the
        -- lottery just packed the wrong host.
        --
        -- So: free RAM (against the ALLOCATABLE ceiling, the line placement is
        -- actually judged against) is the primary term, squared to dominate the way
        -- CPU used to. CPU-idle stays as a linear tie-breaker so a host that is
        -- thrashing still loses to an equally-RAM-free peer. random() keeps bursts
        -- from herding onto one host while cpu_used_pct is stale (5 s heartbeat lag).
        --
        -- SHALLOWEST DISK QUEUE FIRST, ranked above the resource lottery below
        -- and below the two locality keys above.
        --
        -- Every term in that lottery is released the moment a sandbox STOPS:
        -- reconcileHostCapacity excludes 'stopped' from cpu/ram_allocated, and
        -- correctly so — the CH process is gone. A stopped sandbox's rootfs.ext4
        -- is NOT gone. It stays on the XFS as a reflink child, and clones landing
        -- on that host still queue behind the same disk. So a host accumulating
        -- stopped boxes got monotonically MORE attractive here while getting no
        -- cheaper to clone onto. Prod 2026-08-14: ams-3 holds 507 on-disk rootfs
        -- (502 stopped, 5 running) against ams-2's 187 and ams-1's 97, and it is
        -- the FREEST host in the lottery — free-RAM% 86.7 vs 56.3 and 63.6.
        -- Today's live numbers through the weight below: ams-1 63.6²×95.8 =
        -- 387,507, ams-2 56.3²×95.9 = 303,974, ams-3 86.7²×93.5 = 702,830.
        -- In the 03:00-03:10 burst of 2026-08-13 ams-3 took 38 of the 89 creates
        -- host_commands recorded and its mean create ran 188.1 s against
        -- 94.7 / 116.4 s. The funnel TIGHTENED as it went: from 03:02:00 on it
        -- took 23 of the last 27 while its in-flight create depth peaked at 21
        -- against 16 and 17. The RAM feedback loop worked exactly as designed and
        -- aimed every remaining create at the host that could not absorb them.
        --
        -- A KEY, NOT A MULTIPLIER, and that is the whole difference. As a divisor
        -- (weight ÷ (1+depth)) the steady state is depth ∝ weight — it lowers the
        -- variance of the split and leaves its MEAN alone. Simulated against real
        -- Postgres, 8 × 101-create bursts on this exact fleet, worst host's share:
        -- 47.1 today, 43.6 as a divisor, 34.0 as a key (n/3 = 33.7, i.e. optimal).
        -- Depth is what the customer waits on, so equalising it is the objective,
        -- not weighting by it.
        --
        -- Comparing raw depths across unequal hosts is sound because the queue's
        -- service rate is a per-host CONSTANT: cloneGate is newHeavyGate(4, 3),
        -- hardcoded (host-agent buildio.go), not sized from the host's CPU, RAM or
        -- disk. A bigger host drains clones no faster.
        --
        -- DEPRIORITISES, NEVER STARVES. It reorders candidates; it removes none.
        -- A host is passed over only while it is strictly the deepest, wins
        -- outright the moment the fleet is level (freest RAM still decides ties),
        -- and needs nothing but its own queue draining to recover — which happens
        -- by itself as commands terminalize, bounded by the reconciler's
        -- visibility-timeout reaper: zero non-terminal rows older than 30 min
        -- exist anywhere in the week host_commands retains.
        --
        -- Deliberately BELOW the two locality keys. On 08-13 all three hosts held
        -- the burst's template (40 / 94 / 318 children each), so locality never
        -- discriminated and this key is what would have split the burst. Trading
        -- warm-snapshot or rootfs locality against queue depth is a different
        -- change with a different measurement behind it — template.materialize
        -- runs p50 0.1 s but p99 1489 s — and is not made here.
        --
        -- CURRENTLY-POLLING FIRST (placement.prefer_polling_hosts, default off).
        -- A create's post-commit wakeHost() (api/sandboxes.ts) only lands if its
        -- chosen host is RIGHT NOW holding an open /commands/poll — otherwise the
        -- wake is lost and the create waits a whole poll window (≤8 s), or many
        -- windows when the host is mid-execution of heavy byte-movers (backup:
        -- 85-295 s, 2+ concurrent). Prod 2026-10-14: create pickup p50 0.7 s but
        -- p90 10.6 s / max 74 s, and the tail is creates whose host was NOT
        -- polling — verified NOT advisory-lock serialization (dev burst measures
        -- that at ~10 ms/tx; the worst-tail creates had no concurrent same-org
        -- create; pg_stat_activity shows zero Lock waits during spawns). The
        -- commandWake waiter registry is the CP's ground truth for "this host
        -- will claim the create immediately", and the claim already hands boots
        -- out before backups, so a backup-busy-but-still-polling host is a GOOD
        -- target. Ranked below the locality keys (a sub-second warm fork still
        -- outweighs a poll-window wait, and a cold host that must materialize a
        -- 20 GB template from S3 is far worse than 8 s) and above queue depth (a
        -- polling host with shallow-but-nonzero depth beats an idle host that is
        -- between polls). A REORDER, never a filter — no host is excluded, so it
        -- can never empty the fleet; a no-op when all or none are polling, and
        -- self-correcting because a host that falls behind stops completing polls
        -- and drops out of the set on its own.
        ${polling
          ? sql`(id = ANY(${textArrayParam(polling)})) DESC,`
          : sql``}
        ${hostInFlightDepth()} ASC,
        (
            power(GREATEST(
              (ram_total_mb * ${ramAllocRatioSql()} - ram_allocated_mb) * 100.0
                / GREATEST(ram_total_mb * ${ramAllocRatioSql()}, 1),
              1)::float, 2)
          * GREATEST(100.0 - COALESCE((u.md->>'cpu_used_pct')::float, 100), 1)::float
          -- I/O-idle de-rating. A host stalled on disk I/O (high PSI io_pressure_pct —
          -- archive/backup/restore byte-movement) reads a LOW cpu_used_pct, so the
          -- cpu-idle term above over-favours exactly the hosts that are byte-moving and
          -- are NOT sitting in a long-poll. The sandbox.create enqueue wakes its assigned
          -- host post-commit (api/sandboxes.ts), but the wake only lands if that host is
          -- in waitForWork(); a busy byte-mover is mid-execution, so the wake misses and
          -- the create waits a whole poll window. Prod 2026-10-14: create pickup p50 9 s /
          -- p90 22 s while idle peers sat at io_pressure 0 and the I/O-stalled .126
          -- (cpu 5 %, io_pressure 67) kept winning the lottery. Multiply the weight by a
          -- ≤1 penalty (100 - io_pressure_pct)/100: io 0 ⇒ ×1.0 (unchanged), io 67 ⇒ ×0.33,
          -- io 100 ⇒ ×0.01. COALESCE 0 = FAIL-OPEN — an agent that omits the field keeps
          -- full weight, so a metadata gap can never empty the fleet, mirroring
          -- hostHealthGate's io philosophy. A DE-RATING, never a filter: every eligible
          -- host still wins outright once the fleet's I/O is level, and random() still
          -- breaks ties within a sub-heartbeat burst.
          * (GREATEST(100.0 - COALESCE((u.md->>'io_pressure_pct')::float, 0), 1)::float / 100.0)
          * random()
        ) DESC
      LIMIT 1
      -- NO KEY UPDATE, in a statement of its own (see Reservation): every other
      -- reservation of this host still waits for this one, but a create's open
      -- transaction that has inserted a row referencing the host (sandboxes.host_id,
      -- host_commands.host_id: FOR KEY SHARE until it commits) no longer holds it up,
      -- and that create's INSERT no longer waits for this reservation.
      FOR NO KEY UPDATE OF ${hosts}
    )
    SELECT set_config('pt.reserve_pick', COALESCE((SELECT id FROM cand), ''), true) AS pick${asyncCommit ? sql`,
           set_config('synchronous_commit', 'off', true) AS async_commit` : sql``}
  `;
  const apply = reservationSql`
    WITH upd AS (
    UPDATE ${hosts}
       SET cpu_allocated     = cpu_allocated     + ${req.cpu},
           ram_allocated_mb  = ram_allocated_mb  + ${req.ramMb},
           disk_allocated_gb = disk_allocated_gb + ${req.diskGb},
           gpu_allocated     = gpu_allocated     + ${gpus}
     WHERE id = NULLIF(current_setting('pt.reserve_pick', true), '')
       AND (cpu_total * ${cpuAllocRatioSql()} - cpu_allocated)         >= ${req.cpu}
       -- Atomic re-check; must mirror the cand WHERE reserve exactly, otherwise
       -- two concurrent allocations could both slip past the ratio ceiling.
       AND (ram_total_mb * ${ramAllocRatioSql()}${ramOvercommitSql(ramOvercommit)} - ram_allocated_mb) >= ${req.ramMb}
       AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
       AND ${gpuRoom(gpus)}${gpuTypeGate(gpus, req.gpuType, sql`${hosts.metadata}`)}
       AND ${hosts.secretPolicyV} >= ${minSecretPolicyV}
       AND ${volGate(vol)}
       AND ${guestKernelGate(guestKernel)}
       -- Mirrors the cand WHERE exactly, same rule as every other predicate here.
       AND ${hostRunnerKindGate(req.runtime || DEFAULT_RUNTIME)}
       -- An operator moving the host between pools mid-placement loses the race
       -- here rather than landing an unpooled box on a just-dedicated host.
       AND ${hosts.pool} = ${pool}
     RETURNING id${rememberHost ? sql`, set_config('pt.spawn_host', id, true)` : sql``}${req.returnHostFacts ? HOST_FACTS_RETURNING : sql``}
    ), rec AS (
      -- What the capacity recomputes add to the live sum for RESERVATION_GRACE_S.
      INSERT INTO ${hostRecentReservations} (host_id, cpu, ram_mb, disk_gb, gpus)
      SELECT id, ${req.cpu}, ${req.ramMb}, ${req.diskGb}, ${gpus} FROM upd
    )
    SELECT * FROM upd
  `;
  // The set-wise statement carries the counters as int[] and the factor as float8[]: anything else applies alone.
  const plain = [req.cpu, req.ramMb, req.diskGb].every((x) => Number.isInteger(x) && x >= 0 && x <= 2_147_483_647) && Number.isFinite(ramOvercommit);
  if (!setwise || gpus > 0 || rememberHost || !plain) return { pick, apply, statements: [pick, apply] };
  // What a set-wise apply needs to judge this reservation as `apply` would (reservationSetwiseStatement): its three
  // counters, its RAM factor, and the rest of apply's WHERE, which reads nothing an earlier apply of the batch changes.
  const cpuRatio = cpuAllocRatioSql();
  const ramRatio = ramAllocRatioSql();
  const gate = sql`${hosts.secretPolicyV} >= ${minSecretPolicyV}
       AND ${volGate(vol)}
       AND ${guestKernelGate(guestKernel)}
       AND ${hostRunnerKindGate(req.runtime || DEFAULT_RUNTIME)}
       AND ${hosts.pool} = ${pool}`;
  const facts = req.returnHostFacts === true;
  return {
    pick, apply, statements: [pick, apply],
    setwise: {
      cpu: req.cpu, ramMb: req.ramMb, diskGb: req.diskGb, factor: ramOvercommit, cpuRatio, ramRatio, gate, facts,
      key: `${statementKey(cpuRatio)}\u0000${statementKey(ramRatio)}\u0000${statementKey(gate)}\u0000${facts}`,
    },
  };
}

/**
 * A host reservation: two statements, sent together in one transaction (one round
 * trip, inOrder / pipelinedTransaction) and never one without the other.
 *
 *  - `pick` ranks the candidates and locks the chosen host's row FOR NO KEY UPDATE,
 *    and leaves its id in the transaction-local setting pt.reserve_pick ('' = none);
 *  - `apply` adds the request to that row's *_allocated counters with every
 *    capacity re-check, and RETURNs it (no row = no room: nothing was reserved).
 *
 * WHY TWO, NOT ONE. It used to be one statement, WITH cand AS (SELECT .. FOR UPDATE)
 * UPDATE .. WHERE id = (SELECT id FROM cand). FOR UPDATE also conflicts with the FOR
 * KEY SHARE lock every row referencing the host holds on it until its transaction
 * commits, and a create's spawn transaction inserts two (its sandbox and its host
 * command), so in a burst each reservation waited for every open create on its host
 * and each create's INSERT waited for the reservation ahead of it. Prod c100,
 * 2026-12-10 ([create-timing], 100 creates on 3 hosts): the reservation settled at
 * p50 215 / p95 693 ms, the spawn INSERT waited p50 44 / p95 511 ms.
 * The same single statement with FOR NO KEY UPDATE deadlocks (40P01): its UPDATE
 * scans the row version its statement snapshot sees, which, once another
 * reservation has updated the row, is an older version whose lock word still names
 * the open KEY SHARE holder, so it takes the tuple lock in the opposite order to a
 * third reservation following the update chain (3 reservations and one open create
 * are enough; scheduler.reserveBeforeTx.int.test.ts reproduces it). `apply` is its
 * own statement with its own snapshot, so it updates the version `pick` locked, and
 * never waits for anything: nobody else can update that row while it is locked.
 */
export type Reservation = { pick: SQL; apply: SQL; statements: [SQL, SQL]; setwise?: SetwiseReservation };

/**
 * A reservation as a set-wise apply judges it (flags.create_reserve_setwise): the counters `apply` adds and the
 * terms of its WHERE. `key` is everything but the counters and the RAM factor; reservations apply set-wise together
 * only when their keys are equal.
 */
export type SetwiseReservation = {
  cpu: number; ramMb: number; diskGb: number; factor: number;
  cpuRatio: SQL; ramRatio: SQL; gate: SQL; facts: boolean; key: string;
};

/**
 * The placed host's facts a create reads in its spawn transaction (api/sandboxes.ts
 * placedReads), returned by the reservation itself when a create asks for them
 * (ScheduleRequest.returnHostFacts): the same columns and the same metadata subset,
 * from the row the reservation just locked and updated. RETURNING sees the row as
 * the UPDATE left it, and the UPDATE changes only the *_allocated counters.
 */
const HOST_FACTS_RETURNING = sql`, region AS facts_region,
       jsonb_build_object('netPolicyV', metadata->'netPolicyV', 'snapshotTemplates', metadata->'snapshotTemplates',
                          'cpuBurstV', metadata->'cpuBurstV') AS facts_metadata,
       secret_policy_v AS facts_secret_policy_v, pool AS facts_pool`;

/** HOST_FACTS_RETURNING for an UPDATE with a FROM (reservationSetwiseStatement): the same columns, qualified. */
const HOST_FACTS_RETURNING_QUALIFIED = sql`, ${hosts}.region AS facts_region,
       jsonb_build_object('netPolicyV', ${hosts}.metadata->'netPolicyV', 'snapshotTemplates', ${hosts}.metadata->'snapshotTemplates',
                          'cpuBurstV', ${hosts}.metadata->'cpuBurstV') AS facts_metadata,
       ${hosts}.secret_policy_v AS facts_secret_policy_v, ${hosts}.pool AS facts_pool`;

/** A placed host's facts, in placedReads' shape (api/sandboxes.ts). */
export type ReservedHostFacts = { region: string | null; metadata: any; secretPolicyV: number | null; pool: string | null };
const reservedFacts = (r: any): ReservedHostFacts => ({
  region: r.facts_region ?? null, metadata: r.facts_metadata ?? null,
  secretPolicyV: r.facts_secret_policy_v == null ? null : Number(r.facts_secret_policy_v), pool: r.facts_pool ?? null,
});

/**
 * allocationStatement's candidate WHERE: every host that may take this placement.
 * Its text is unchanged, only moved here so the burst-spread ranking
 * (spreadRankStatement) reads exactly the same candidates; the two can never
 * disagree on eligibility.
 */
function candidateHostsWhere(
  req: { cpu: number; ramMb: number; diskGb: number; gpuType?: string | null; runtime?: string | null; excludeGpuHosts?: boolean },
  gpus: number,
  datacenters: string[] | null,
  exclude: string[] | null,
  family: string | null,
  requireS3Configured: boolean,
  requiredVsockCid: number | null,
  minSecretPolicyV: number,
  vol: VolRequirement,
  pool: string,
  guestKernel: string | null,
  memoryImageCpuFeatures: CpuFeatures | null,
  admitted: SQL,
  // The request's per-org RAM overcommit factor (ramOvercommitOf): it scales the
  // RAM line below (ramOvercommitSql, nothing at 1); hostHealthGate's measured
  // memory refuse applies whatever it is. No SQL comment says so: at factor 1 the
  // statement text must stay today's, byte for byte.
  ramOvercommit: number,
  // Each host's metadata, unpacked (placementMetadata): every read below goes to this value.
  md: SQL = sql`metadata`,
): SQL {
  return reservationSql`state = 'ready' AND ${admitted}
        -- Host pool fence. Exact match, no default-to-anywhere: an unpooled
        -- request passes 'general' and so never sees a dedicated host.
        AND ${hosts.pool} = ${pool}
        AND (cpu_total * ${cpuAllocRatioSql()} - cpu_allocated) >= ${req.cpu}
        -- RAM reserve (NEW placement only. scheduleOnHost / reserveCapacity are
        -- pinned to an existing host and MUST NOT be blocked here, or /start and
        -- /resume of an already-stopped box would fail on a host packed above the
        -- reserve line). ram_allocated_mb counts DECLARED guest RAM only; the slice
        -- also carries CH RSS (~30-50 MiB/VM), page tables (~0.2%), virtiofsd and
        -- its virtio-fs page cache, so the real slice footprint runs above the
        -- accounted number. This keeps a margin under pt-vms.slice's MemoryHigh/Max.
        AND (ram_total_mb * ${ramAllocRatioSql()}${ramOvercommitSql(ramOvercommit)} - ram_allocated_mb) >= ${req.ramMb}
        AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
        AND ${gpuRoom(gpus)}${gpuTypeGate(gpus, req.gpuType, md)}${req.excludeGpuHosts ? sql` AND gpu_total = 0` : sql``}
        AND ${hosts.secretPolicyV} >= ${minSecretPolicyV}
        AND ${volGate(vol, md)}
        -- Guest-kernel gate: a template boots only on a host whose guest kernel
        -- is the one it was built with (its rootfs carries only that kernel's
        -- vsock/virtiofs modules). Inert for a template with no recorded kernel;
        -- a host that reports none stays eligible. See guestKernel.ts.
        AND ${guestKernelGate(guestKernel)}
        -- Runner-kind gate: a host may only be offered work it can execute.
        -- Inert while every host runs microVMs (see hostRunnerKindGate).
        AND ${hostRunnerKindGate(req.runtime || DEFAULT_RUNTIME, md)}
        AND ${datacenters ? sql`region = ANY(${textArrayParam(datacenters)})` : sql`true`}
        AND ${exclude ? sql`id <> ALL(${textArrayParam(exclude)})` : sql`true`}
        -- Some placements have no source-host fallback: a stopped sandbox on a
        -- dead/conflicting host can only restore its memory image by pulling CAS
        -- refs from S3. Filter that capability BEFORE the atomic allocation so a
        -- non-S3 host is never booked and then abandoned by the caller.
        AND ${requireS3Configured ? sql`COALESCE(${md}->>'s3Configured', 'false') = 'true'` : sql`true`}
        -- A memory snapshot resumes with its original vsock CID. Unlike a cold
        -- create, relocation cannot silently pick a new one without rewriting
        -- the snapshot/stop-meta and breaking CP↔guest routing. Refuse targets
        -- where that per-host CID is already occupied.
        AND ${requiredVsockCid != null ? sql`NOT EXISTS (
          SELECT 1 FROM ${sandboxes} cid_owner
           WHERE cid_owner.host_id = ${hosts}.id
             AND cid_owner.vsock_cid = ${requiredVsockCid}
             AND cid_owner.deleted_at IS NULL
        )` : sql`true`}
        -- Snapshot-compatibility gate. When the caller pins a family
        -- (auto-migrate from a stopped sandbox), refuse hosts in any
        -- other family — CH /restore would fail at VCPU init. An empty
        -- family means "I haven't been classified" → exclude rather
        -- than match every empty-family host, because a misclassified
        -- target is the worst outcome here (we'd ship 8 GiB of bytes
        -- for nothing). The auto-migrate caller in /resume passes
        -- src.family ?? null; legacy sandboxes whose source host has
        -- empty family pass null and skip this clause entirely.
        AND ${family ? sql`family = ${family}` : sql`true`}
        -- ...and family is not enough: the same CPU under a different kernel
        -- can offer a different CPUID, and CH refuses a restore that needs a
        -- feature the host lacks (cpuFeatures.ts, rig 2026-11-02: RDSEED).
        AND ${cpuFeaturesGate(memoryImageCpuFeatures, md)}
        AND extract(epoch from now() - last_heartbeat) < 30
        -- Fail-CLOSED on missing/stale metadata: a host that didn't ship
        -- cpu_used_pct in its last heartbeat is treated as saturated.
        -- Old/broken agents stop winning bids until they're upgraded — the
        -- 30 s heartbeat-age check above already requires a fresh heartbeat,
        -- so this only excludes hosts whose agent literally omits the field.
        AND ${hostHealthGate(md)}
        -- Over-provision guard (NEW placement only — resume/scheduleOnHost/
        -- reserveCapacity are pinned to an existing host and MUST NOT be
        -- blocked here). Refuses committing another thin-provisioned rootfs
        -- onto a host whose projected worst-case footprint would exceed a safe
        -- fraction of its REAL disk — the ENOSPC-from-overcommit fix.
        AND ${diskOverProvisionGate(incomingRootfsCeiling(req.diskGb), md)}`;
}

/**
 * THE BURST-SPREAD PICK, PHASE 1 (reserveSpread). Every host allocationStatement
 * could place this request on, each with the keys allocationStatement's ORDER BY
 * ranks it by, in the same order: no GPU (noGpuRank), warm-snapshot locality, rootfs locality, volume
 * affinity, currently polling, committed in-flight depth, and the weighted
 * lottery draw. A read: nothing is locked or reserved. Each key is the ORDER BY's
 * own text (scheduler.burstSpread.test.ts renders both and holds them equal), so
 * with no uncommitted placement of this process anywhere the pick is the one
 * allocationStatement would make. Only a create kept apart from others (KeepApart)
 * reads one more: k_apart, how many of them each host has.
 */
function spreadRankStatement(req: { cpu: number; ramMb: number; diskGb: number; gpuType?: string | null; runtime?: string | null; excludeGpuHosts?: boolean; preferSnapshotRestores?: boolean }, a: PlacementArgs, pool: string, apart: KeepApart | null): SQL {
  const prefer = a.preferHosts.length ? a.preferHosts : null;
  const polling = a.pollingHostIds && a.pollingHostIds.length ? a.pollingHostIds : null;
  return sql`
    SELECT id,
      ${noGpuRank(a.gpus) ? sql`${noGpuRank(a.gpus)}::int` : sql`0`} AS k_no_gpu,
      ${apart ? sql`cardinality(array_positions(ARRAY(${apart.hosts}), ${hosts.id})) AS k_apart,
      ` : sql``}${a.preferSnap
        ? snapshotRank(a.preferSnap)
        : sql`0`} AS k_snapshot,
      ${a.preferTpl || a.preferTplId
        ? templateLocalityRank(!!a.preferTpl, a.preferTplId, req.preferSnapshotRestores ? a.preferSnap : null)
        : sql`0`} AS k_template,
      ${prefer ? sql`(id = ANY(${textArrayParam(prefer)})${a.preferRamLine == null ? sql`` : sql` AND ram_allocated_mb + ${req.ramMb} <= ram_total_mb * ${a.preferRamLine}::float8`})::int` : sql`0`} AS k_prefer,
      ${polling ? sql`(id = ANY(${textArrayParam(polling)}))::int` : sql`0`} AS k_polling,
      ${hostInFlightDepth()}::int AS depth,
      (
            power(GREATEST(
              (ram_total_mb * ${ramAllocRatioSql()} - ram_allocated_mb) * 100.0
                / GREATEST(ram_total_mb * ${ramAllocRatioSql()}, 1),
              1)::float, 2)
          * GREATEST(100.0 - COALESCE((u.md->>'cpu_used_pct')::float, 100), 1)::float
          * (GREATEST(100.0 - COALESCE((u.md->>'io_pressure_pct')::float, 0), 1)::float / 100.0)
          * random()
      )::float8 AS score
      FROM ${hosts} ${placementMetadata(a.preferTpl)}
     WHERE ${candidateHostsWhere(req, a.gpus, a.datacenters, a.exclude, a.family, a.requireS3Configured, a.requiredVsockCid, a.minSecretPolicyV, a.vol, pool, a.guestKernel, a.memoryImageCpuFeatures, sql`TRUE`, a.ramOvercommit, sql`u.md`)}
  `;
}

/** The on-disk template dir from a template's rootfsPath (".../templates/<dir>/rootfs.ext4"). */
export function templateDirFromRootfsPath(rootfsPath: string | null | undefined): string | null {
  const m = (rootfsPath || '').match(/\/templates\/([^/]+)\/rootfs\.ext4$/);
  return m ? m[1] : null;
}

/**
 * Template-locality hints for re-placing an existing sandbox. A stop
 * snapshot's rootfs is mostly its template's chunks, so a host that already
 * holds the template serves most of the fetch from its own cache.
 */
export async function templateLocalityFor(templateId: string | null | undefined): Promise<{
  preferTemplateDir: string | null; preferTemplateId: string | null; guestKernel: string | null;
}> {
  if (!templateId) return { preferTemplateDir: null, preferTemplateId: null, guestKernel: null };
  const [t] = await db.select({ rootfsPath: templates.rootfsPath, guestKernel: templates.guestKernel })
    .from(templates).where(eq(templates.id, templateId)).limit(1);
  // The sandbox's rootfs came from this template, so it carries the same single
  // guest kernel's modules: re-placing it is held to the same kernel.
  return {
    preferTemplateDir: templateDirFromRootfsPath(t?.rootfsPath), preferTemplateId: templateId,
    guestKernel: t?.guestKernel ?? null,
  };
}

type ScheduleRequest = GpuAsk & {
    cpu: number; ramMb: number; diskGb: number;
    region?: string | null;
    // THE BURST-SPREAD PICK (reserveSpread): a customer create of an org with
    // schedBurstSpread on, or one kept apart from others (KeepApart), passes its
    // BurstSpread here, and is placed by the two-phase pick that counts this
    // process's uncommitted placements in each host's depth. Absent or null =
    // allocationStatement's pick, unchanged.
    burstSpread?: BurstSpread | null;
    // flags.create_gate_batch (gateBatch.ts): the burst-spread pick's reservation,
    // outside a transaction, that queues behind two of its host's in flight goes
    // out with the others queued meanwhile as one transaction (reservationBatcher).
    // Which host is picked, the reservation's statements and its answer are unchanged.
    gateBatch?: boolean;
    // flags.create_reserve_setwise (createReserveSetwiseEnabled): in such a batch this reservation may apply
    // set-wise with the others of its host (reservationSetwise). Which host is picked and what each reservation
    // is answered are unchanged.
    reserveSetwise?: boolean;
    // reserveHost also returns the reserved host's facts (ReservedHostFacts), so a
    // create need not read the row again in its transaction. Only reserveHost's
    // answer changes; which host is picked and what is reserved do not.
    returnHostFacts?: boolean;
    // PER-ORG RAM OVERCOMMIT: a customer create passes its org's factor
    // (config.ts orgRamOvercommit), decided once per create. A host has room
    // while ram_allocated_mb + ramMb <= ram_total_mb x its ratio x this; the
    // booking is still the full ramMb. Absent, 1 or out of range = today's check.
    ramOvercommit?: number | null;
    // A WARM-POOL FILL NEVER TAKES A GPU HOST (excludeGpuHosts): a speculative
    // create (a pooled browser or a pooled sandbox, made before anyone asked for
    // it) is a filter, not a ranking. noGpuRank only puts GPU hosts last, so a
    // fill that found every CPU host full would park idle inventory on a GPU
    // host, and a GPU create would then find its RAM and vCPUs gone. A real
    // create keeps the fallback (a fleet of GPU hosts only still places it); a
    // fill there simply does not happen. Absent or false: today's statement.
    excludeGpuHosts?: boolean;
    // Template's on-disk dir name (e.g. "kortix-computer" or "org_XYZ__inline-abc").
    // When set, scheduler prefers hosts that already have this rootfs
    // materialized — see tryAllocateOnAnyHost. Omit for non-template
    // placements (warm-pool snapshot builders, manual scheduleOnHost).
    preferTemplateDir?: string | null;
    // Exact immutable template id. A successful materialize command grants
    // locality for 60 seconds while host heartbeat presence catches up.
    preferTemplateId?: string | null;
    // Skip these hosts entirely. Used by the auto-failover retry loop so a
    // restore_from_backup that already failed on host A doesn't land on
    // host A again on the next attempt. Empty/omitted = no exclusion.
    excludeHostIds?: string[] | null;
    // Snapshot-compatibility constraint. When set, the scheduler refuses
    // to place onto hosts whose family doesn't match — the auto-migrate
    // path in /resume passes the source host's family so a stopped
    // sandbox doesn't get re-homed onto a CPU that can't restore its
    // snapshot. Empty/omitted = no family pin (legacy hosts, cold-boot
    // placements where there's no snapshot to preserve).
    family?: string | null;
    // A memory resume: the CPU features of the host its snapshot was taken on
    // (cpuFeatures.ts). Only hosts that offer all of them are eligible; hosts
    // that report none are not judged. Null/omitted = no constraint.
    memoryImageCpuFeatures?: CpuFeatures | null;
    // Warm-snapshot locality (stateful templates): prefer hosts whose
    // heartbeat'd snapshotTemplates already include this snapshot, so the
    // spawn forks warm instead of cold-booting. Outranks preferTemplateDir.
    // Several names rank in order (snapshotRank): a burst RAM create's capture
    // at its RAM first, then the plain capture its create restores when it
    // lands where the burst capture is not (api/sandboxes.ts BURST RAM).
    preferSnapshotName?: string | readonly string[] | null;
    // The create boots from that snapshot where a host holds it (api/sandboxes.ts preferSnapshotRestores): only
    // then does a host holding it count as template-local (templateLocalityRank). Absent = false, the rootfs alone.
    preferSnapshotRestores?: boolean;
    // Require a host whose latest heartbeat says it can resolve S3 CAS refs.
    // Used by relocation paths that cannot fall back to source-host rsync.
    requireS3Configured?: boolean;
    // A lifecycle route may temporarily claim a stopped row as `starting`
    // before looking for an alternate host. Exclude that row from the inline
    // capacity recompute or a no-target result would ghost-book it back onto
    // its source host just before the route rolls the claim back to stopped.
    capacityReconcileExcludeSandboxId?: string | null;
    // Stateful relocation must preserve the CID baked into stop-meta.
    requiredVsockCid?: number | null;
    // A sandbox carrying bound org secrets must only land on a host whose
    // heartbeat advertises an enforced, live secrets datapath.
    minSecretPolicyV?: number;
    // A sandbox with volume mounts needs a vold-capable host (hosts.vol_v) on
    // the volumes' object store (hosts.vol_config_fingerprint).
    minVolV?: number;
    volFingerprint?: string | null;
    // A format 2 volume among them: hosts whose heartbeat volChunkV is at least this.
    minVolChunkV?: number;
    // A required shared-volume mount among them: hosts whose heartbeat
    // sharedfsV is at least this (vol/mounts.ts mountPlacement).
    minSharedfsV?: number;
    // The host that last mounted those volumes, or the sandbox's own host on
    // a start: preferred among the eligible hosts, never required.
    preferHostId?: string | null;
    // Hosts preferred equally (mounts.ts volumeAffinityHosts: every live
    // replica host of the volumes below its cap). Merged with preferHostId.
    preferHostIds?: string[] | null;
    // The preference above is VOLUME LOCALITY (a cache warmth bonus), so it
    // yields once the preferred host would pass placement.volume_affinity_ram_line_pct
    // of its raw RAM. Unset for a preference that is the box's own home.
    preferYieldsAtRamLine?: boolean;
    // The guest kernel the template was built with (templates.guest_kernel).
    // Only hosts reporting the same guest kernel — or none — are eligible. See
    // guestKernel.ts. Omitted/null = no constraint.
    guestKernel?: string | null;
    // Execution backend to place for (src/runtimes.ts). Omitted = 'microvm',
    // which is every sandbox today and every host's only runner, so the gate
    // this feeds is inert until a second backend lands.
    //
    // NOT YET PASSED BY THE RELOCATION CALLERS — the failover, phantom-restore
    // and auto-migrate paths in reconciler.ts / api/sandboxes.ts still default.
    // That is unreachable while `cell` is 'planned' (create 501s, so no non-
    // microvm row can exist), and it is fenced: runtimes.test.ts fails the
    // moment a second runtime is flipped to 'available' with those call sites
    // still defaulting, so the omission cannot outlive the thing that makes it
    // wrong.
    runtime?: string | null;
    // Set by a caller that passes `tx`: the inline capacity recompute is
    // deferred into this slot instead of being run on the request pool from
    // inside the transaction. See CapacityReconcileDeferral.
    deferCapacityReconcile?: CapacityReconcileDeferral;
    // Host pool (src/hostPools.ts). Omitted/null/'general' = the general fleet
    // ONLY — dedicated pools are never offered to a request that did not name
    // them. A named pool is tried first; poolFallback 'any' (the default) then
    // retries on general, 'none' returns null (the caller's no-capacity path).
    // Relocation callers pass the sandbox's stored request (poolPlacementOf).
    pool?: string | null;
    poolFallback?: PoolFallback | null;
};

/**
 * Choose a host and reserve the request's capacity on it (the hosts row's
 * *_allocated counters); no vsock cid. schedule() is this plus the cid.
 *
 * The reservation is one transaction -- SELECT .. FOR NO KEY UPDATE, then UPDATE hosts (Reservation) --
 * so its row lock lasts as long as the transaction it runs in. Without `tx` it
 * is its own autocommit statement and the lock is released the moment it
 * returns; inside a transaction it is held until COMMIT, and every other create
 * placed on the same host waits for it. See the create path's
 * placement.reserve_before_spawn_tx for why that difference matters.
 */
/** A placement request, normalized once: what allocationStatement and spreadRankStatement are built from. */
type PlacementArgs = ReturnType<typeof placementArgs>;
function placementArgs(req: ScheduleRequest) {
  const gpus = req.gpus ?? 0;
  // Resolve the requested region (public region like 'eu-west', or a legacy raw
  // DC code) to the set of datacenters to place on. Public region → all its DCs
  // (capacity fallback across them); empty/unknown → null = anywhere.
  const datacenters = resolveRegionToDatacenters(req.region && req.region.length ? req.region : null);
  const preferTpl = req.preferTemplateDir && req.preferTemplateDir.length ? req.preferTemplateDir : null;
  const preferTplId = req.preferTemplateId && req.preferTemplateId.length ? req.preferTemplateId : null;
  const exclude = req.excludeHostIds && req.excludeHostIds.length ? req.excludeHostIds : null;
  const family = req.family && req.family.length ? req.family : null;
  const preferSnapNames = (typeof req.preferSnapshotName === 'string' ? [req.preferSnapshotName] : req.preferSnapshotName ?? [])
    .filter((n) => n && n.length);
  const preferSnap = preferSnapNames.length ? [...new Set(preferSnapNames)] : null;
  const requireS3Configured = req.requireS3Configured === true;
  const requiredVsockCid = req.requiredVsockCid ?? null;
  const minSecretPolicyV = Math.max(0, req.minSecretPolicyV ?? 0);
  const vol = volRequirement(req);
  const preferHosts = [...new Set([...(req.preferHostIds ?? []), ...(req.preferHostId ? [req.preferHostId] : [])].filter((h) => h && h.length))];
  const guestKernel = req.guestKernel && req.guestKernel.length ? req.guestKernel : null;
  // Prefer a host currently holding an open command long-poll, so the create's
  // post-commit wakeHost() lands and it is claimed with no poll-window wait.
  // Snapshot once per placement (read before the query; a stale ms is harmless —
  // placement only reorders on it). Flag default off → null → inert. See the
  // ORDER BY key and placement.prefer_polling_hosts in config.ts.
  const pollingHostIds = cfgBool(K.PREFER_POLLING_HOSTS) ? waitingHostIds(cfgNumber(K.REPOLL_GRACE_MS)) : null;
  const preferRamLine = req.preferYieldsAtRamLine ? cfgNumber(K.VOLUME_AFFINITY_RAM_LINE_PCT) / 100 : null;
  return {
    gpus, datacenters, preferTpl, preferTplId, exclude, family, preferSnap, requireS3Configured,
    requiredVsockCid, minSecretPolicyV, vol, preferHosts, guestKernel, pollingHostIds, preferRamLine,
    memoryImageCpuFeatures: req.memoryImageCpuFeatures ?? null,
    ramOvercommit: ramOvercommitOf(req.ramOvercommit),
  };
}

/** allocationStatement for one pool tier of a normalized request. */
function allocationFor(req: ScheduleRequest, a: PlacementArgs, pool: string, admitted?: SQL, rememberHost = false, onlyHostId: string | null = null, asyncCommit = false): Reservation {
  return allocationStatement(
    req, a.gpus, a.datacenters, a.preferTpl, a.preferTplId, a.exclude, a.family, a.preferSnap,
    a.requireS3Configured, a.requiredVsockCid, a.minSecretPolicyV, a.vol, a.preferHosts,
    a.pollingHostIds, pool, a.guestKernel, a.preferRamLine, a.memoryImageCpuFeatures, admitted, rememberHost, onlyHostId,
    a.ramOvercommit, asyncCommit, req.reserveSetwise === true,
  );
}

/**
 * Run one reservation and answer the reserved host's row, or undefined when the
 * host had no room. Inside the caller's transaction both statements go out
 * pipelined on it (its COMMIT ends the lock); otherwise they are their own
 * transaction, BEGIN through COMMIT in one round trip.
 */
async function runReservation(r: Reservation, tx?: DBOrTx): Promise<any | undefined> {
  if (tx === undefined || tx === db) {
    const [, rows] = await pipelinedTransaction(db, (t) => t.send(r.statements, { commit: true })) as [unknown, any[]];
    return rows[0];
  }
  // Another database (a pool, not a transaction): the two statements must still
  // share one transaction, or `apply` would never see `pick`'s choice.
  if (!(tx instanceof PostgresJsTransaction) && typeof (tx as any).transaction === 'function') {
    const [, rows] = await pipelinedTransaction(tx, (t) => t.send(r.statements, { commit: true })) as [unknown, any[]];
    return rows[0];
  }
  if (typeof (tx as any).session?.client?.unsafe === 'function' && (tx as any).dialect) {
    const [, rows] = await Promise.all(inOrder(tx, r.statements)) as [unknown, any[]];
    return rows[0];
  }
  // A caller's executor that is not a postgres-js transaction (test doubles that
  // answer execute()): the two statements one after the other, on it.
  await (tx as any).execute(r.pick);
  const [row] = await (tx as any).execute(r.apply) as any[];
  return row;
}

/**
 * The burst-spread pick's reservations outside a transaction (ScheduleRequest.gateBatch,
 * flags.create_gate_batch, gateBatch.ts). One that queues behind two of its host's in
 * flight goes out with the others queued meanwhile as ONE transaction: each reservation's two statements in
 * turn (its pick sets pt.reserve_pick, its own apply reads it; with
 * placement.reserve_pick_once a pick that repeats the one before it is left out,
 * reservationBatchStatements), one COMMIT, one round
 * trip, instead of a transaction and a pooled connection each. A pick sees the
 * allocations applied ahead of it in the batch (the transaction's own writes), so every
 * capacity re-check is the one a reservation run after them would make, and a host row
 * locked by an earlier reservation of the batch is re-entered, not waited on.
 *
 * ONE HOST PER BATCH: reservations batch by the host their pick names, so a batch takes
 * exactly the one row lock a lone reservation of that host takes, and nothing that
 * locks several host rows (another batch, the reconciler's capacity recompute) can wait
 * on it in a cycle. Two hosts' batches go out side by side, as two reservations did.
 * A host that fills up refuses the reservations of the batch past its room: as for any
 * reservation, each answers no row and its create moves on to its next candidate.
 *
 * A lone reservation is runReservation's, unchanged. A batch that failed is run again
 * reservation by reservation only when its rollback is proven (gateBatch.ts
 * provenRolledBack). Otherwise its COMMIT may have run: running them again would reserve
 * twice, so each reservation rejects with the error, as a lone one whose answer was lost
 * does (what the batch may have kept is reclaimed by the reconciler's per-cycle
 * recompute, as that lone reservation's is).
 */
const reservationBatcher = new KeyedBatcher<Reservation, any | undefined>(async (_host, items) => {
  if (items.length === 1) return Promise.allSettled([runReservation(items[0]!)]);
  const pickOnce = cfgBool(K.RESERVE_PICK_ONCE);
  const setwise = reservationSetwise(items, pickOnce);
  const { statements, applyAt } = setwise ?? reservationBatchStatements(items, pickOnce);
  let rows: any[][];
  try {
    rows = await pipelinedTransaction(db, (t) => t.send(statements, { commit: true })) as any[][];
  } catch (e) {
    reservationBatcher.noteFailure();
    const rerun = provenRolledBack(e);
    logBatchFailure('reservation', items.length, e, rerun);
    return rerun ? Promise.allSettled(items.map((r) => runReservation(r))) : rejected(items.length, e);
  }
  // Each reservation answers its apply; set-wise, the row of its place in the batch.
  if (setwise) {
    setwiseCounts.batches += 1;
    setwiseCounts.items += items.length;
    return fulfilled(setwise.answers(rows[1] ?? []));
  }
  return fulfilled(applyAt.map((at) => rows[at]?.[0]));
}, RESERVE_BATCH_MAX);

const pickDialect = new PgDialect();
const statementKey = (s: SQL): string => {
  const q = pickDialect.sqlToQuery(s);
  return `${q.sql}\u0000${JSON.stringify(q.params)}`;
};

/**
 * ONE PICK FOR A RUN OF THE SAME PICK (placement.reserve_pick_once, off by default).
 *
 * WHY. A batch is up to 16 reservations of one host, and its transaction holds that host's
 * row from its first pick to its COMMIT, so a host's batches run one after another on the
 * database. Each pick of a batch names the same host (pinned: allocationStatement's
 * onlyHostId), and each one is parsed, planned and run again: local PG16, host metadata
 * shaped as prod's (1,300 template entries, 111 KB), one 16-reservation batch took 22-25 ms
 * of server time with its statements prepared and 59-63 ms on a connection that had not
 * prepared them, against 1.5 ms for a lone reservation; per pick 0.7 ms prepared, 2.4 ms
 * not. Prod us-east 2026-12-22, 100 creates at once on 2 hosts: the reservation (resv~)
 * p50 220-288 ms.
 *
 * WHAT. Each reservation's apply goes out behind its pick, as before, unless that pick is
 * the same statement, text and parameters, as the pick sent last in the batch: then the
 * apply goes out alone. A burst's picks of one host are that statement whenever their
 * requests ask for the same shape and gates: with the flag the pinned pick carries nothing
 * that only ranks (pinnedPickArgs).
 *
 * WHY THE APPLY ALONE ANSWERS WHAT THE PICK AND APPLY WOULD.
 *  - Between that pick and this apply only applies of this batch ran. They change the
 *    host row's *_allocated counters (and add host_recent_reservations rows, which no
 *    pick reads); and no other transaction can change the row while the first pick holds
 *    it FOR NO KEY UPDATE.
 *  - The pick's capacity terms read those counters, and the apply re-checks every one of
 *    them on the row as the applies ahead of it left it (its WHERE mirrors the pick's).
 *    When the room ran out ahead of it, the apply matches no row and reserves nothing,
 *    as it would after a pick that named no host.
 *  - A pick that named no host locked nothing, and pt.reserve_pick stays '', so every
 *    apply behind it reserves nothing: as if the batch had run before any commit (a
 *    release, a heartbeat) that would have let a repeated pick name the host. Each of
 *    those creates moves on as after any refused reservation.
 *  - The pick's other terms (the disk-overcommit sum and the CID owner read sandboxes)
 *    are read at the first pick's snapshot instead of one taken milliseconds later: as if
 *    the reservations had run back to back with no commit in between.
 * LOCKS. When the first pick named the host, a left-out pick would only have re-entered
 * the row lock this transaction holds; when it named none, it would have tried to take
 * one. The applies update the newest version of the row, as they did; nothing new is
 * locked or waited on, so the deadlock analysis of Reservation is unchanged.
 */
export function reservationBatchStatements(items: readonly Reservation[], pickOnce: boolean): { statements: SQL[]; applyAt: number[] } {
  const statements: SQL[] = [];
  const applyAt: number[] = [];
  let last: string | null = null;
  for (const r of items) {
    const key = pickOnce ? statementKey(r.pick) : null;
    if (key === null || key !== last) statements.push(r.pick);
    last = key;
    applyAt.push(statements.length);
    statements.push(r.apply);
  }
  return { statements, applyAt };
}

/**
 * ONE APPLY FOR A BATCH OF ONE HOST (flags.create_reserve_setwise, off by default).
 *
 * WHY. A host's batch is its one pick and then one UPDATE of the host row per reservation, each with every capacity
 * re-check, each a new version of a row a burst's batches all wait on (they run one after another on its lock): prod
 * us-east 2026-12-28, 100 creates at once on 2 hosts, with the admissions set-wise: the reservation leg (resv~) p50
 * 170-220 ms against admit~ 83-90.
 *
 * WHAT. When every reservation of a batch opted in (ScheduleRequest.reserveSetwise: its org has createGateBatch and
 * this), asks no GPU, and the batch is one pick (placement.reserve_pick_once) and one set of host gates (equal
 * SetwiseReservation.key), the applies go out as ONE statement (reservationSetwiseStatement). Any other batch is
 * reservationBatchStatements', unchanged.
 *
 * WHY IT ANSWERS WHAT THE APPLIES WOULD. Each apply re-checks three counters (cpu, RAM, disk) against the row as the
 * applies ahead of it left it, and terms that read nothing an apply changes (the host gates in `key`, the same for every
 * reservation of the batch). The statement reads the row the pick locked once, walks the reservations in batch order
 * with the room left by the ones admitted ahead of each, by the same expressions (cpu_total x ratio - allocated,
 * ram_total_mb x RAM ratio x the reservation's own factor, 1 on a GPU host, - allocated, disk_total_gb - allocated),
 * so a reservation that does not fit adds nothing and a later smaller one may still fit, exactly as a refused apply
 * matches no row and changes nothing. It then updates the row once by the admitted sums, inserts one
 * host_recent_reservations row per admitted reservation, and answers each admitted one the row the UPDATE returned (its
 * id and, when asked, the host facts, which read no counter). A pick that named no host, or a row whose gates fail,
 * admits none, as every apply would match no row.
 */
export function reservationSetwise(items: readonly Reservation[], pickOnce: boolean): { statements: SQL[]; applyAt: number[]; answers: (rows: any[]) => Array<any | undefined> } | null {
  if (!pickOnce || items.length < 2) return null;
  const first = items[0]!.setwise;
  if (!first) return null;
  const pickKey = statementKey(items[0]!.pick);
  for (const r of items) {
    if (!r.setwise || r.setwise.key !== first.key || statementKey(r.pick) !== pickKey) return null;
  }
  return {
    statements: [items[0]!.pick, reservationSetwiseStatement(items.map((r) => r.setwise!))],
    applyAt: [],
    answers: (rows) => {
      const byOrd = new Map<number, any>();
      for (const row of rows) {
        const { ord, ...rest } = row as Record<string, unknown>;
        byOrd.set(Number(ord), rest);
      }
      return items.map((_, i) => byOrd.get(i + 1));
    },
  };
}

/** The one statement of a set-wise batch (reservationSetwise), behind its pick. Exported for its tests. */
export function reservationSetwiseStatement(items: readonly SetwiseReservation[]): SQL {
  const s0 = items[0]!;
  const ints = (xs: number[]) => `{${xs.map((x) => Math.trunc(x)).join(',')}}`;
  const floats = (xs: number[]) => `{${xs.map((x) => String(x)).join(',')}}`;
  // Whether reservation i fits the room the ones admitted ahead of it left: apply's three re-checks, the same
  // expressions (a recursive reference may not sit in a subquery, so it is spelled where it is used).
  const fits = sql`((h.cpu_cap - w.ca) >= i.cpu
                    AND (h.ram_cap * (CASE WHEN h.gpu_host THEN 1::float8 ELSE i.f END) - w.ra) >= i.ram
                    AND (h.disk_cap - w.da) >= i.disk)`;
  return reservationSql`
    WITH RECURSIVE h AS MATERIALIZED (
      SELECT id,
             cpu_total * ${s0.cpuRatio} AS cpu_cap,
             ram_total_mb * ${s0.ramRatio} AS ram_cap,
             (gpu_total > 0) AS gpu_host,
             disk_total_gb::float8 AS disk_cap,
             cpu_allocated::float8 AS ca0, ram_allocated_mb::float8 AS ra0, disk_allocated_gb::float8 AS da0
        FROM ${hosts}
       WHERE id = NULLIF(current_setting('pt.reserve_pick', true), '')
         AND ${s0.gate}
    ), i AS (
      SELECT * FROM unnest(${ints(items.map((r) => r.cpu))}::int[], ${ints(items.map((r) => r.ramMb))}::int[],
                           ${ints(items.map((r) => r.diskGb))}::int[], ${floats(items.map((r) => r.factor))}::float8[])
               WITH ORDINALITY AS t(cpu, ram, disk, f, ord)
    ), w AS (
      SELECT 0::bigint AS ord, h.ca0 AS ca, h.ra0 AS ra, h.da0 AS da, false AS ok FROM h
      UNION ALL
      SELECT i.ord,
             w.ca + CASE WHEN ${fits} THEN i.cpu ELSE 0 END,
             w.ra + CASE WHEN ${fits} THEN i.ram ELSE 0 END,
             w.da + CASE WHEN ${fits} THEN i.disk ELSE 0 END,
             ${fits}
        FROM w JOIN i ON i.ord = w.ord + 1 CROSS JOIN h
    ), tot AS (
      SELECT sum(i.cpu) AS cpu, sum(i.ram) AS ram, sum(i.disk) AS disk FROM w JOIN i ON i.ord = w.ord WHERE w.ok
    ), upd AS (
      UPDATE ${hosts}
         SET cpu_allocated     = cpu_allocated     + tot.cpu,
             ram_allocated_mb  = ram_allocated_mb  + tot.ram,
             disk_allocated_gb = disk_allocated_gb + tot.disk
        FROM tot
       WHERE ${hosts.id} = (SELECT id FROM h) AND tot.cpu IS NOT NULL
      RETURNING ${hosts.id} AS id${s0.facts ? HOST_FACTS_RETURNING_QUALIFIED : sql``}
    ), rec AS (
      INSERT INTO ${hostRecentReservations} (host_id, cpu, ram_mb, disk_gb, gpus)
      SELECT h.id, i.cpu, i.ram, i.disk, 0 FROM w JOIN i ON i.ord = w.ord CROSS JOIN h
       WHERE w.ok AND EXISTS (SELECT 1 FROM upd) ORDER BY i.ord
    )
    SELECT w.ord, upd.* FROM w CROSS JOIN upd WHERE w.ok ORDER BY w.ord
  `;
}

/**
 * A pick pinned to one host (onlyHostId: id = that host, the primary key) has one
 * candidate at most, so its ORDER BY compares nothing: built for it, a request's inputs
 * that only rank (template, snapshot and volume locality, the polling hosts, the
 * locality RAM line) are left out. Its WHERE, its lock and its apply are the same. Two
 * creates' picks of one host are then one statement whatever their template or the
 * polling hosts when each was built (reservationBatchStatements), and the pick no longer
 * unpacks the host's template presence for a rank nothing is compared by.
 */
const pinnedPickArgs = (a: PlacementArgs): PlacementArgs => ({
  ...a, preferTpl: null, preferTplId: null, preferSnap: null, preferHosts: [], pollingHostIds: null, preferRamLine: null,
});

/** For /metrics and tests: the reservation batches sent so far. */
export const reservationBatchCounters = () => reservationBatcher.counters();

/** Reservation batches that went set-wise (flags.create_reserve_setwise) and the reservations they carried. */
const setwiseCounts = { batches: 0, items: 0 };
/** For /metrics and tests: the set-wise reservation batches answered so far. */
export const reservationSetwiseCounters = () => ({ ...setwiseCounts });

/** Shared placement normalization and SQL, including every ranking and recheck. */
export function reserveHostStatements(req: ScheduleRequest, admitted?: SQL, rememberHost = false, asyncCommit = false): Array<{ pool: string; reservation: Reservation }> {
  const a = placementArgs(req);

  // The pools to try, in order. Each tier is a full placement attempt with
  // every other gate unchanged; the first tier with room wins. Locality and the
  // lottery rank WITHIN a tier, never across: a template-local general host
  // must not out-rank an empty fast host for a request that asked for fast.
  return poolTiers(req).map(pool => ({ pool, reservation: allocationFor(req, a, pool, admitted, rememberHost, null, asyncCommit) }));
}

// ── THE BURST-SPREAD PICK (org setting schedBurstSpread; off by default) ──────
//
// WHY. With placement.reserve_before_spawn_tx (on in prod) a create reserves its
// host by an autocommitted UPDATE before its spawn transaction, and the
// host_commands row the depth key counts appears only when that transaction
// commits (~231 ms on prod, create-timing total, 6 h, n=3,487). A burst that
// arrives inside that window reads depth 0 on every host, and the lottery's
// weights (heartbeat RAM and CPU) do not move within a second. Dev 2026-12-04:
// 20 creates at once of one stateful template on three hosts, 19 landed on the
// 251 GB host, and their restores contended (create p50 1,187 ms against 468 ms
// alone).
//
// WHY TWO PHASES. Handing the statement this process's own uncommitted
// placements is not enough: every create of a burst builds its statement before
// any of them has an answer, so they all carry the same (empty) list, and a burst
// that really is simultaneous still lands on the lottery. So the choice moves into
// this process:
//   1. one read returns every candidate with allocationStatement's ranking keys
//      (spreadRankStatement);
//   2. once it answers, the pick adds this process's uncommitted placements to
//      each candidate's depth, chooses, and notes its choice, with no await in
//      between: the next create's pick, whenever its own read answers, counts it;
//   3. allocationStatement pinned to that host reserves it, with every gate and
//      the atomic capacity re-check. A host that filled up since the read is
//      skipped for the next best candidate.
// The depth key still ranks below the locality keys and above the lottery, as in
// allocationStatement; only what it counts grows.
//
// A note lives until its create settles (settleBurstSpread): dropped when nothing
// was committed; when the spawn transaction committed, kept only for a read sent
// before that commit (which cannot see the host command yet). SPAWN_NOTE_MAX_MS
// bounds a note no request settles. A read's send time is taken before it waits
// for a connection, so a commit in that wait is counted twice for it, never
// missed. Only the pick's own placements are noted: one made by another path
// (scheduleOnHost, an org without the setting) or by another control-plane
// process counts once its host command commits. A burst split over several
// processes spreads within each of them.

/**
 * KEPT APART: sandboxes that serve as one, the VMs of an app's release (apps/vms.ts keptApart), and are to run on
 * different hosts, so that a host that dies takes as few of them as can be. `group` names them in this process, and
 * `hosts` selects the host of each one there is.
 *
 * Nothing else would: a new release's image is on the host that built it and on no other, template locality sends
 * every VM there, and a deploy asks for all of them at the same moment. So such a create takes the pick above, which
 * then puts the host with the fewest of its group first. Those there are it reads with the ranking; those this process
 * is placing right now are in its notes, so creates of one moment see each other.
 *
 * A REORDER, never a filter: the candidates are the same, and what the pick does not place is placed as any other
 * create is (reserveSpread). The key is below noGpuRank, as a GPU host stays the last resort, and above the locality
 * keys, which bring the group together: a host without the image fetches it, so the VM there boots later. Within a pool
 * tier, as every key. A create that is in no group reads none of this, and its statements stay as they are.
 */
export type KeepApart = { group: string; hosts: SQL };

/** One placement made by the burst-spread pick whose host command is not committed yet. */
export type SpawnNote = { hostId: string; at: number; committedAt: number | null; group?: string };
/** One create's placements under the burst-spread pick (ScheduleRequest.burstSpread), settled when it ends. */
export type BurstSpread = { notes: SpawnNote[]; apart: KeepApart | null };
export const newBurstSpread = (apart: KeepApart | null = null): BurstSpread => ({ notes: [], apart });

// WHICH CREATES ARE A BURST (flags.sched_burst_spread_adaptive). A create is in a
// burst when another create of the same org is IN FLIGHT in this process: it
// arrived and its spawn transaction has not ended (the create's finally calls
// end()). How fast creates arrive does not decide it: a loop that creates one
// sandbox, waits for it, then creates the next is never a burst, however short
// each create, because each one's placement is committed before the next
// arrives and nothing piles up. The first create of a burst, and every create of
// an org that creates one at a time, keeps the one-statement pick and the
// collapsed spawn transaction, so the adaptive setting costs it nothing. Per
// process, like the spread's notes: a burst split over several control-plane
// processes is detected in each of them.
//
// A create that never calls end() (a throw between the decision and the try
// whose finally ends it) stops counting after BURST_INFLIGHT_MAX_MS, on its own:
// it can make later creates of its org spread for that long, never longer.
//
// Why: a burst of 100 creates in one spawn transaction's time places on the
// lottery alone. Prod EU 2026-12-12 03:05Z, 93 creates from one org: 41 and 35 on
// two hosts, 11 and 6 on two others. A reflink clone of a fragmented template
// rootfs queues per host, so clone p50 was 1.8-2.5 s on the two loaded hosts and
// 0.2-0.3 s on the light ones.
export const BURST_INFLIGHT_MAX_MS = 30_000;
const ARRIVAL_ORGS_MAX = 10_000;
/** org -> (arrival token -> when it arrived); an org with nothing in flight has no entry. */
const createsInFlight = new Map<string, Map<number, number>>();
let arrivalSeq = 0;
const liveTokens = (m: Map<number, number>, now: number) => { for (const [t, at] of m) if (now - at >= BURST_INFLIGHT_MAX_MS) m.delete(t); return m.size; };
export type CreateArrival = { inBurst: boolean; end: () => void };
const NO_ARRIVAL: CreateArrival = { inBurst: false, end: () => {} };

/** Notes a create of `orgId` arriving now. inBurst: another create of the org is in flight in this process. Call end() once its spawn transaction is over (idempotent). */
export function noteCreateArrival(orgId: string | null | undefined, now = performance.now()): CreateArrival {
  if (!orgId) return NO_ARRIVAL;
  let mine = createsInFlight.get(orgId);
  if (!mine && createsInFlight.size >= ARRIVAL_ORGS_MAX) {
    for (const [org, m] of createsInFlight) if (!liveTokens(m, now)) createsInFlight.delete(org);
    if (createsInFlight.size >= ARRIVAL_ORGS_MAX) createsInFlight.clear();
  }
  if (!mine) { mine = new Map(); createsInFlight.set(orgId, mine); }
  const inBurst = liveTokens(mine, now) > 0;
  const token = ++arrivalSeq;
  mine.set(token, now);
  let ended = false;
  return {
    inBurst,
    end: () => {
      if (ended) return;
      ended = true;
      const m = createsInFlight.get(orgId);
      if (!m) return;
      m.delete(token);
      if (!m.size) createsInFlight.delete(orgId);
    },
  };
}

export function __resetCreateArrivalsForTest(): void { createsInFlight.clear(); }
export function __createArrivalsSizeForTest(): number { return createsInFlight.size; }

/** A note no create settled (a request that died) stops counting after this. */
export const SPAWN_NOTE_MAX_MS = 30_000;
/** A committed note counts for reads sent before its commit; none of those is still waiting after this. */
const COMMITTED_NOTE_GRACE_MS = 5_000;
const spawnNotes = new Set<SpawnNote>();

function noteSpawn(spread: BurstSpread, hostId: string, now = performance.now()): SpawnNote {
  const n: SpawnNote = { hostId, at: now, committedAt: null, group: spread.apart?.group };
  spawnNotes.add(n);
  spread.notes.push(n);
  return n;
}

function forgetSpawn(spread: BurstSpread, n: SpawnNote): void {
  spawnNotes.delete(n);
  const i = spread.notes.indexOf(n);
  if (i >= 0) spread.notes.splice(i, 1);
}

/** Per host, this process's placements that a read sent at `sentAt` cannot see as committed host commands. `group`: only those of it. */
export function uncommittedSpawns(sentAt: number, now = performance.now(), group?: string): Map<string, number> {
  const by = new Map<string, number>();
  for (const n of spawnNotes) {
    if (now - n.at >= SPAWN_NOTE_MAX_MS || (n.committedAt !== null && now - n.committedAt >= COMMITTED_NOTE_GRACE_MS)) {
      spawnNotes.delete(n);
      continue;
    }
    // Committed before the read was sent: the read counts its host command itself.
    if (n.committedAt !== null && n.committedAt <= sentAt) continue;
    if (group !== undefined && n.group !== group) continue;
    by.set(n.hostId, (by.get(n.hostId) ?? 0) + 1);
  }
  return by;
}

/**
 * The create these placements were for has ended. `committedHostId` is the host
 * its spawn transaction committed a sandbox (and so a host command) to: that
 * note keeps counting only for reads sent before now. Every other note is
 * dropped, since nothing was committed for it. A caller that cannot tell whether
 * its transaction committed passes its last placement's host
 * (lastSpreadHost): a read sent from now on sees that host command if, and only
 * if, it was committed.
 */
export function settleBurstSpread(spread: BurstSpread | null | undefined, committedHostId: string | null, now = performance.now()): void {
  if (!spread) return;
  let kept = false;
  for (const n of spread.notes) {
    if (!kept && committedHostId !== null && n.hostId === committedHostId) { n.committedAt = now; kept = true; }
    else spawnNotes.delete(n);
  }
  spread.notes.length = 0;
}

/** The host of this create's latest burst-spread placement, if any. */
export const lastSpreadHost = (spread: BurstSpread | null | undefined): string | null =>
  spread?.notes.length ? spread.notes[spread.notes.length - 1]!.hostId : null;

/** A candidate of spreadRankStatement: allocationStatement's keys, as numbers. */
export type SpreadCandidate = {
  id: string; kNoGpu: number; kApart: number; kSnapshot: number; kTemplate: number; kPrefer: number; kPolling: number; depth: number; score: number;
};
const spreadCandidate = (r: any): SpreadCandidate => ({
  id: String(r.id), kNoGpu: Number(r.k_no_gpu), kApart: Number(r.k_apart ?? 0), kSnapshot: Number(r.k_snapshot), kTemplate: Number(r.k_template), kPrefer: Number(r.k_prefer),
  kPolling: Number(r.k_polling), depth: Number(r.depth), score: Number(r.score),
});

/**
 * allocationStatement's ORDER BY, key for key, with each candidate's depth
 * raised by this process's uncommitted placements on it. For a create kept apart
 * from others (KeepApart) the fewest of them come first: kApart, raised by those
 * of its group (`uncommittedApart`). Synchronous on purpose.
 */
export function pickSpread(cands: readonly SpreadCandidate[], uncommitted: ReadonlyMap<string, number>, uncommittedApart?: ReadonlyMap<string, number>): SpreadCandidate | null {
  let best: SpreadCandidate | null = null;
  let bestDepth = 0;
  let bestApart = 0;
  for (const c of cands) {
    const d = c.depth + (uncommitted.get(c.id) ?? 0);
    const apart = c.kApart + (uncommittedApart?.get(c.id) ?? 0);
    const above = best === null ? true
      : c.kNoGpu !== best.kNoGpu ? c.kNoGpu > best.kNoGpu
      : apart !== bestApart ? apart < bestApart
      : c.kSnapshot !== best.kSnapshot ? c.kSnapshot > best.kSnapshot
      : c.kTemplate !== best.kTemplate ? c.kTemplate > best.kTemplate
      : c.kPrefer !== best.kPrefer ? c.kPrefer > best.kPrefer
      : c.kPolling !== best.kPolling ? c.kPolling > best.kPolling
      : d !== bestDepth ? d < bestDepth
      : c.score > best.score;
    if (above) { best = c; bestDepth = d; bestApart = apart; }
  }
  return best;
}

/**
 * reserveHost's tiers under the burst-spread pick: rank, pick and note, reserve
 * the pick. Outside a transaction a pick that lost its race moves on to the next
 * best candidate. Inside one it moves on to the next pool tier: Postgres keeps
 * the row lock of a host whose re-check failed, so walking on would hold two
 * hosts' locks to COMMIT.
 *
 * A create kept apart from others (KeepApart) is refused, and leaves a pool, only
 * where any other create is: what the pick did not place in a tier,
 * allocationStatement places there, before the next tier. In a transaction that can
 * lock a second host. It is what that statement does by itself when it waits for its
 * first choice and loses it: it locks the next best, and keeps both.
 */
/** The reservation a batched burst create sends for `hostId` (reserveSpread's, outside a transaction). For tests. */
export function burstReservationFor(req: ScheduleRequest, hostId: string, pool: string): Reservation {
  const a = placementArgs(req);
  return allocationFor(req, cfgBool(K.RESERVE_PICK_ONCE) ? pinnedPickArgs(a) : a, pool, undefined, false, hostId, true);
}

async function reserveSpread(req: ScheduleRequest, spread: BurstSpread, dbOrTx: DBOrTx, inTx: boolean): Promise<{ id: string; pool: string; facts?: ReservedHostFacts } | undefined> {
  const a = placementArgs(req);
  // The reservation of the chosen host ranks nothing (pinnedPickArgs): with
  // placement.reserve_pick_once a batch of that host's reservations picks once.
  const pinned = cfgBool(K.RESERVE_PICK_ONCE) ? pinnedPickArgs(a) : a;
  const placed = (r: any, pool: string) => ({ id: r.id, pool, ...(req.returnHostFacts ? { facts: reservedFacts(r) } : {}) });
  for (const pool of poolTiers(req)) {
    const sentAt = performance.now();
    const left = (await dbOrTx.execute(spreadRankStatement(req, a, pool, spread.apart)) as any[]).map(spreadCandidate);
    // No host of this tier can take it, so the ordinary statement has none to place it on either.
    if (!left.length) continue;
    while (left.length) {
      // From the pick to its note nothing awaits, so no other pick of this process runs in between.
      const pick = pickSpread(left, uncommittedSpawns(sentAt), spread.apart ? uncommittedSpawns(sentAt, undefined, spread.apart.group) : undefined)!;
      const note = noteSpawn(spread, pick.id);
      let r: any;
      try {
        const reservation = allocationFor(req, pinned, pool, undefined, false, pick.id, !inTx);
        r = req.gateBatch && !inTx && dbOrTx === db
          ? await reservationBatcher.submit(pick.id, reservation)
          : await runReservation(reservation, inTx ? dbOrTx : undefined);
      }
      catch (e) { forgetSpawn(spread, note); throw e; }
      if (r) return placed(r, pool);
      // It filled up, or stopped being a candidate, since the read: nothing was placed there.
      forgetSpawn(spread, note);
      if (inTx) break;
      left.splice(left.indexOf(pick), 1);
    }
    if (!spread.apart) continue;
    const r = await runReservation(allocationFor(req, a, pool, undefined, false, null, !inTx), inTx ? dbOrTx : undefined);
    if (!r) continue;
    // Noted as a pick is: the next one of this moment is to stay clear of it.
    noteSpawn(spread, r.id);
    return placed(r, pool);
  }
  return undefined;
}

export async function reserveHost(req: ScheduleRequest, tx?: DBOrTx): Promise<{ id: string; pool: string; facts?: ReservedHostFacts } | null> {
  const dbOrTx = tx ?? db;
  const tryTiers = async (): Promise<{ id: string; pool: string; facts?: ReservedHostFacts } | undefined> => {
    if (req.burstSpread) return reserveSpread(req, req.burstSpread, dbOrTx, tx !== undefined);
    for (const { pool, reservation } of reserveHostStatements(req, undefined, false, tx === undefined)) {
      const r = await runReservation(reservation, tx);
      if (r) return { id: r.id, pool, ...(req.returnHostFacts ? { facts: reservedFacts(r) } : {}) };
    }
    return undefined;
  };
  let row = await tryTiers();
  if (!row) {
    // Catch the burst case where capacity was just released but
    // cpu_allocated hadn't been zeroed yet — reconcile, then retry the SAME
    // query (previously the retry used a deterministic ORDER BY that
    // re-introduced the very burst-skew problem the primary path fixed).
    // reconcileHostCapacity uses the global db (committed reads); running
    // it inside a tx would just lock the hosts table for ourselves — and,
    // worse, would ask the request pool for a second connection while this
    // transaction already reserves one. Inside a transaction it is DEFERRED to
    // the caller, who runs it after commit and retries. See
    // CapacityReconcileDeferral for the measured deadlock this removes.
    if (tx) {
      if (req.deferCapacityReconcile) req.deferCapacityReconcile.wanted = true;
      else console.warn(
        '[scheduler] no capacity inside a transaction and no deferral slot was passed — ' +
        'skipping the inline recompute (the 10 s reconciler still reclaims leaked allocations). ' +
        'Pass req.deferCapacityReconcile to keep the zero-recovery-window retry.',
      );
      return null;
    }
    await reconcileHostCapacity(req.capacityReconcileExcludeSandboxId ?? null).catch(() => {});
    row = await tryTiers();
    if (!row) return null;
  }
  return row;
}

export async function schedule(req: ScheduleRequest, tx?: DBOrTx): Promise<Placement | null> {
  const row = await reserveHost(req, tx);
  if (!row) return null;
  if (req.requiredVsockCid != null) return { hostId: row.id, vsockCid: req.requiredVsockCid, pool: row.pool };
  return placeReserved(row, tx);
}

/** The placement for a host reserveHost() already reserved: draws its vsock cid
 *  in `tx` -- the create transaction, whose withRetry(isVsockCidCollision)
 *  re-draws it on a collision, exactly as for schedule(). */
export async function placeReserved(row: { id: string; pool: string }, tx?: DBOrTx): Promise<Placement> {
  return { hostId: row.id, vsockCid: await allocVsockCid(row.id, tx), pool: row.pool };
}

// Place a sandbox on a SPECIFIC host (capacity-checked) — used by the warm
// pool to build its snapshot template on every ready host, not just whichever
// the scheduler happened to pick. Returns null if the host can't fit the
// request (caller will fall back / skip).
export async function scheduleOnHost(
  hostId: string,
  req: GpuAsk & {
    cpu: number; ramMb: number; diskGb: number;
    minSecretPolicyV?: number;
    // See schedule(): volume mounts need vol_v and the volumes' object store.
    minVolV?: number;
    volFingerprint?: string | null;
    // A format 2 volume among them: hosts whose heartbeat volChunkV is at least this.
    minVolChunkV?: number;
    // See schedule(): a required shared-volume mount needs sharedfsV.
    minSharedfsV?: number;
    // Place onto a CORDONED host anyway. Exactly one caller may set this: the
    // probation verifier, whose whole job is to prove a cordoned host can boot.
    // Everything else is new work and must respect the cordon.
    allowCordoned?: boolean;
    // Stateful moves keep the CID stored in stop-meta. Reject this named host
    // when another live row already owns it.
    requiredVsockCid?: number | null;
    // See schedule().runtime. Omitted = 'microvm'.
    runtime?: string | null;
    // See schedule().guestKernel: a NAMED host is still refused when its guest
    // kernel cannot boot the template.
    guestKernel?: string | null;
    // See schedule(): the row being (re)placed is excluded from the inline
    // capacity recompute so its own stale allocation cannot be counted twice.
    capacityReconcileExcludeSandboxId?: string | null;
    // See schedule().deferCapacityReconcile — same rule, same reason: a
    // transaction on the request pool must never ask that pool for a second
    // connection.
    deferCapacityReconcile?: CapacityReconcileDeferral;
    // Host pools (src/hostPools.ts) this NEW placement may land in — pass
    // poolTiers(request). A create from a host-pinned template, or a ?host=
    // start, is new work on a host the caller did not pick by pool, so it must
    // not reach a dedicated host it was not granted, nor leave a strict pool.
    // Omitted = no pool fence, for a path that keeps a box on its own host.
    pools?: string[] | null;
    // See schedule(): a warm-pool fill of a host-pinned template is refused on a GPU host too.
    excludeGpuHosts?: boolean;
  },
  tx?: DBOrTx,
): Promise<Placement | null> {
  const dbOrTx = tx ?? db;
  const gpus = req.gpus ?? 0;
  const minSecretPolicyV = Math.max(0, req.minSecretPolicyV ?? 0);
  const attempt = () => dbOrTx.execute(sql`
    UPDATE ${hosts}
       SET cpu_allocated      = cpu_allocated + ${req.cpu},
           ram_allocated_mb   = ram_allocated_mb + ${req.ramMb},
           disk_allocated_gb  = disk_allocated_gb + ${req.diskGb},
           gpu_allocated      = gpu_allocated + ${gpus}
     WHERE id = ${hostId}
       AND state = 'ready'
       AND extract(epoch from now() - last_heartbeat) < 60
       AND (cpu_total * ${cpuAllocRatioSql()} - cpu_allocated) >= ${req.cpu}
       -- Raw ceiling on purpose: NO ram_alloc_ratio reserve here. This places
       -- onto a NAMED host the caller already chose (warm pool, migrate target),
       -- not a free choice among hosts, so the new-placement reserve must not
       -- block it. The reserve bounds where NEW work is offered, not this path.
       -- hostHealthGate's MEASURED RAM refuse is absent here for the same
       -- reason, and only that reason — it is an omission by decision, fenced
       -- by a source guard in hostHealthGate.test.ts.
       AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
       AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
       AND ${gpuRoom(gpus)}${gpuTypeGate(gpus, req.gpuType, sql`${hosts.metadata}`)}
       AND ${hosts.secretPolicyV} >= ${minSecretPolicyV}
       AND ${volGate(volRequirement(req))}
       AND ${guestKernelGate(req.guestKernel ?? null)}
       -- Same runner-kind gate as schedule(). A NAMED host is still a host that
       -- has to be able to run the thing, and every caller here is NEW work
       -- (seed baker, admin-pinned create, replica placement) with a fallback —
       -- unlike reserveCapacity below, which backs /start and /resize of a box
       -- already pinned here and has none.
       AND ${hostRunnerKindGate(req.runtime || DEFAULT_RUNTIME)}
       AND COALESCE((metadata->>'cpu_used_pct')::float, 100) < ${hostCpuRefusePct()}
       AND COALESCE(proxy_reachable, true)
       -- A cordon must stop ALL new placement, not only free-choice scheduling.
       -- PROD 2026-08-05: boot-health cordoned a host at 20:09:58 and the seed
       -- baker still placed on it at 20:10:47 — 49s later — because this
       -- named-host path never read the flag; only schedule()'s hostHealthGate()
       -- did. Every caller of this function (seed baker, admin-pinned create,
       -- replica placement) is NEW work, so the cordon applies to all of them.
       AND ${req.allowCordoned ? sql`TRUE` : sql`COALESCE(metadata->>'cordoned', '') <> 'true'`}
       AND ${req.pools?.length
         ? sql`${hosts.pool} = ANY(ARRAY[${sql.join(req.pools.map((p) => sql`${p}`), sql`, `)}]::text[])`
         : sql`TRUE`}
       AND ${req.excludeGpuHosts ? sql`gpu_total = 0` : sql`TRUE`}
       AND ${req.requiredVsockCid != null ? sql`NOT EXISTS (
         SELECT 1 FROM ${sandboxes} cid_owner
          WHERE cid_owner.host_id = ${hostId}
            AND cid_owner.vsock_cid = ${req.requiredVsockCid}
            AND cid_owner.deleted_at IS NULL
       )` : sql`true`}
     RETURNING id
  `);
  let upd = await attempt();
  if (!(upd as any[])[0]) {
    // The same zero-recovery-window rule schedule() applies: a refusal may be a
    // LEAKED allocation (a delete whose completion never arrived, a burst whose
    // release had not landed), not a full host. Recompute the counters from the
    // live rows, then run the SAME attempt once more. Measured 2026-09-05 in
    // sandboxes.delete-releases-capacity.int.test.ts: with the release disabled
    // a FREE template's next create fit (schedule() recomputes) while a PINNED
    // template's stayed 503 until the 10 s reconciler — two recovery windows
    // for one leak. A live box's allocation is not touched by the recompute, so
    // a genuinely full host is still refused (claimed in
    // sandboxes.pinned-recompute.int.test.ts).
    //
    // Inside a transaction the recompute is DEFERRED, exactly as in schedule():
    // this function is called with `tx` from the pinned-host spawn path, which
    // holds the per-org advisory lock, and a second checkout from the request
    // pool there is the measured whole-pool deadlock.
    if (tx) {
      if (req.deferCapacityReconcile) req.deferCapacityReconcile.wanted = true;
      else console.warn(
        `[scheduler] host ${hostId} refused inside a transaction and no deferral slot was passed — ` +
        'skipping the inline recompute (the 10 s reconciler still reclaims leaked allocations).',
      );
      return null;
    }
    await reconcileHostCapacity(req.capacityReconcileExcludeSandboxId ?? null).catch(() => {});
    upd = await attempt();
  }
  if (!(upd as any[])[0]) return null;
  const vsockCid = req.requiredVsockCid ?? await allocVsockCid(hostId, tx);
  return { hostId, vsockCid };
}

// Atomic capacity reserve on a host the sandbox is ALREADY pinned to — for the
// lifecycle paths (start / clone / fork) that re-run a VM on its existing host
// and so must NOT allocate a fresh vsock cid (scheduleOnHost would). Same
// fail-closed gate as scheduleOnHost: capacity headroom + recent heartbeat +
// the cpu_used_pct refuse threshold, all checked inside the single UPDATE so
// two concurrent callers can't both slip past a host that only fits one.
// Returns true if the reservation was taken, false if the host can't fit it
// (caller should 503 rather than overcommit). gpus defaults to 0.
export type CapacityReservation = GpuAsk & {
    cpu: number; ramMb: number; diskGb: number;
    minSecretPolicyV?: number;
    // See schedule(): volume mounts need vol_v and the volumes' object store.
    minVolV?: number;
    volFingerprint?: string | null;
    // A format 2 volume among them: hosts whose heartbeat volChunkV is at least this.
    minVolChunkV?: number;
    // See schedule(): a required shared-volume mount needs sharedfsV.
    minSharedfsV?: number;
    // Set when this reservation puts a sandbox on the host that is NOT there
    // yet: /clone and /fork mint a brand-new billed VM pinned to the parent's
    // host. That is new work, and a cordon means exactly "this host must
    // receive no new work" — the same rule schedule() (via hostHealthGate) and
    // scheduleOnHost already enforce, so a cordoned host was still taking
    // clones and forks through this one path.
    //
    // Left unset the reservation is treated as an operation on a sandbox
    // ALREADY resident here (/start and /resize of a stopped box re-take the
    // capacity /stop released), and the cordon deliberately does NOT apply:
    // /start has no migrate fallback, so gating it would turn a reversible
    // "stop sending work here" flag into "every stopped sandbox on this host
    // is unstartable until an operator uncordons it". Disk-pressure and
    // probation cordons come and go on their own; they must never strand the
    // boxes already on the host.
    newPlacement?: boolean;
    // A resident start (newPlacement unset) that startAdmission.ts admitted into one
    // of the host's bounded start slots. The slot bound replaces the measured-CPU
    // clause for it: that sample is transient in a resume storm (every restore
    // spikes it) and refusing on it turned a storm into a wave of 503s. Allocation
    // limits below still apply. Ignored for new placement.
    residentAdmitted?: boolean;
  };

/** The exact resident/new-placement gate, shared with atomic START handoff. */
export function capacityReservationSQL(hostId: string, req: CapacityReservation, guard: SQL = sql`TRUE`): SQL {
  const gpus = req.gpus ?? 0;
  const minSecretPolicyV = Math.max(0, req.minSecretPolicyV ?? 0);
  return sql`
    UPDATE ${hosts}
       SET cpu_allocated      = cpu_allocated + ${req.cpu},
           ram_allocated_mb   = ram_allocated_mb + ${req.ramMb},
           disk_allocated_gb  = disk_allocated_gb + ${req.diskGb},
           gpu_allocated      = gpu_allocated + ${gpus}
     WHERE id = ${hostId}
       AND state = 'ready'
       AND extract(epoch from now() - last_heartbeat) < 60
       AND (cpu_total * ${cpuAllocRatioSql()} - cpu_allocated) >= ${req.cpu}
       -- Raw ceiling on purpose: NO ram_alloc_ratio reserve here. reserveCapacity
       -- backs /start, /resize, /clone and /fork of a sandbox already pinned to
       -- this host; applying the reserve would 503 "host saturated" on existing
       -- customer boxes the moment a host crossed the reserve line, and /start
       -- has no migrate fallback. The reserve bounds GROWTH (new placement), not
       -- peak; pt-vms.slice MemoryMax stays the backstop for this path.
       -- hostHealthGate's MEASURED RAM refuse is out for the same reason: a host
       -- at 91% memory must not turn /start of an already-stopped customer box
       -- into a 503 with no fallback. It bounds GROWTH, not restarts.
       --
       -- But the raw ceiling must never be STRICTER than what new placement is
       -- offered. With ram_alloc_ratio above 1 (prod 2026-10-15: 1.3), creates
       -- fill a host past its raw RAM and every /start of a box already living
       -- there then fails this line: prod, 30 h, 12,109 /start 503s (28.6%), 19 of
       -- 22 sampled live with the host's raw free RAM under the box (1.3-4.9 GB
       -- free on .121/.124/.126 at ~45% MEASURED memory use), 4,156 retry storms
       -- the client gave up on. So a resident start may also use the overcommit
       -- headroom new placement gets, under the same measured guard that makes
       -- that headroom safe for creates (host_ram_refuse_pct). Below the raw
       -- line nothing changes; a missing mem_used_pct reads as full, so the
       -- extension fails closed.
       --
       -- New placement through here (clone/fork) gets that headroom too. It used
       -- to keep the raw line, which made a fork STRICTER than a create on the
       -- same host: a create of the same shape was admitted up to the ratio while
       -- the fork, which can only land on its parent's host, was shed. Load lane
       -- 2026-10-17, 36 forks of a 1c/2 GB parent at once: 6 shed 503 "host
       -- saturated" at 63.5 of 63.6 GB raw, on a host a create would have filled
       -- to 82.7 GB (ram_alloc_ratio 1.3); measured memory peaked at 61%.
       AND ((ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
            OR ((ram_total_mb * ${ramAllocRatioSql()} - ram_allocated_mb) >= ${req.ramMb}
                AND COALESCE((metadata->>'mem_used_pct')::float, 100) < ${hostRamRefusePct()}))
       AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
       AND ${gpuRoom(gpus)}${gpuTypeGate(gpus, req.gpuType, sql`${hosts.metadata}`)}
       AND ${hosts.secretPolicyV} >= ${minSecretPolicyV}
       AND ${volGate(volRequirement(req))}
       -- Explicit recovery maintenance is a stronger, durable host-wide
       -- containment boundary than a normal cordon.  It applies to existing
       -- residents too: a stopped sandbox must not restart on a selected host
       -- while the owned absence/recovery protocol is unresolved.
       AND ${req.residentAdmitted && !req.newPlacement ? sql`TRUE` : sql`COALESCE((metadata->>'cpu_used_pct')::float, 100) < ${hostCpuRefusePct()}`}
       AND COALESCE(proxy_reachable, true)
       -- Cordon gate, NEW placement only (see req.newPlacement above). Reads the
       -- same metadata flag the reconciler's disk-pressure / slow-boot cordon,
       -- the hardware-reset containment and host probation all write, so a
       -- clone or fork can no longer land on a host every other producer of
       -- work has already been told to leave alone.
       AND ${req.newPlacement ? sql`COALESCE(metadata->>'cordoned', '') <> 'true'` : sql`TRUE`}
       AND ${guard}
     RETURNING id
  `;
}

export async function reserveCapacity(
  hostId: string,
  req: CapacityReservation,
  tx?: DBOrTx,
): Promise<boolean> {
  const dbOrTx = tx ?? db;
  const upd = await dbOrTx.execute(capacityReservationSQL(hostId, req));
  const reserved = !!(upd as any[])[0];
  // A refusal here surfaces to the user as "host saturated", which is a lie
  // when the host was simply cordoned — and the cordon is a decision the
  // reconciler (or an operator) made that somebody has to be able to see when
  // every clone on a box starts 503ing. One extra read, refusal path only.
  if (!reserved && req.newPlacement) {
    const why = await dbOrTx.execute(sql`
      SELECT COALESCE(metadata->>'cordonReason', 'unspecified') AS reason
        FROM ${hosts}
       WHERE id = ${hostId} AND COALESCE(metadata->>'cordoned', '') = 'true'
    `).catch(() => []);
    const row = (why as any[])[0];
    if (row) console.warn(`[scheduler] refused new placement on ${hostId}: host is cordoned (${row.reason})`);
  }
  return reserved;
}

// Allocate a vsockCid that's free on the chosen host. Random pick + collision
// re-roll. Birthday math: with a 1 M-wide pool ([100, 1000100)), the 50%
// collision point is ~1180 active sandboxes / host — well above any realistic
// per-host density. The previous 100 K window collided at ~370, which under
// burst (100+ spawns/s onto a single hot host) was hitting the retry ceiling
// and 503-ing on a host that still had capacity. Bounded to 50 tries — past
// that the host is hopelessly saturated and the create call should 503 anyway.
async function allocVsockCid(hostId: string, tx?: DBOrTx): Promise<number> {
  const dbOrTx = tx ?? db;
  for (let i = 0; i < 50; i++) {
    const cid = 100 + Math.floor(Math.random() * 1000000);
    const r = await dbOrTx.execute(sql`
      SELECT 1 FROM ${sandboxes}
       WHERE host_id = ${hostId} AND vsock_cid = ${cid} AND deleted_at IS NULL
       LIMIT 1
    `);
    if (((r as any[]).length ?? (r as any).rows?.length ?? 0) === 0) return cid;
  }
  throw new Error(`exhausted vsock cid pool on host ${hostId}`);
}

/**
 * Give back `ramMb` of host `hostId`'s RAM booking, never below what its live sandboxes hold (their guest RAM,
 * GUEST_RAM_SQL, as reconcileHostCapacity sums it). For a give-back that runs after its sandbox committed: a capacity
 * recompute in between may already have set the counter to the live sum (a reservation that wrote no
 * host_recent_reservations row, scheduleOnHost's), and taking the RAM off again would book the host below what it runs.
 */
export async function releaseRamAboveLive(hostId: string, ramMb: number): Promise<void> {
  await db.execute(sql`
    UPDATE ${hosts} h
       SET ram_allocated_mb = GREATEST(h.ram_allocated_mb - ${ramMb}, (
             SELECT COALESCE(SUM(${GUEST_RAM_SQL}), 0)::int FROM ${sandboxes}
              WHERE host_id = h.id AND deleted_at IS NULL
                AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')), 0)
     WHERE h.id = ${hostId}
  `);
}

export async function releaseCapacity(hostId: string, cpu: number, ramMb: number, diskGb: number, gpus = 0, tx?: DBOrTx) {
  await (tx ?? db).execute(releaseCapacitySql(hostId, cpu, ramMb, diskGb, gpus));
}

/** releaseCapacity's statement, for a caller that sends it in a batch of its own (api/hosts.ts completeStopInTwoTrips). */
export function releaseCapacitySql(hostId: string, cpu: number, ramMb: number, diskGb: number, gpus = 0) {
  return sql`
    UPDATE ${hosts}
       SET cpu_allocated = GREATEST(cpu_allocated - ${cpu}, 0),
           ram_allocated_mb = GREATEST(ram_allocated_mb - ${ramMb}, 0),
           disk_allocated_gb = GREATEST(disk_allocated_gb - ${diskGb}, 0),
           gpu_allocated = GREATEST(gpu_allocated - ${gpus}, 0)
     WHERE id = ${hostId}
  `;
}

// True when `e` is a unique-violation on the per-host vsock-cid index
// (sandboxes_host_vsock_cid_uniq). allocVsockCid probes for a free cid, but the
// probe and the row write are not atomic: two placements onto the SAME host can
// draw the same random cid in that gap. The per-org spawn advisory lock
// serializes same-org spawns, so a collision only escapes cross-org (or via the
// admin path, which skips that lock). The partial unique index is the arbiter;
// the loser raises 23505 and must re-roll its cid rather than 500.
/**
 * Would reserveCapacity() admit a RESIDENT start (newPlacement unset) of `box` on
 * this host row? The same cpu / ram / disk clauses, as a pure function, for a
 * caller that has to decide BEFORE reserving.
 *
 * /resume needs exactly this. It used to compare against the RAW totals
 * (cpu_total - cpu_allocated, ram_total_mb - ram_allocated_mb), so a host the
 * scheduler had legitimately filled past its raw line under cpu_alloc_ratio or
 * ram_alloc_ratio > 1 read as "cannot take this box back", and every resume of a
 * box living there was pushed into a cross-host relocation: an S3 fetch instead
 * of a local restore when it worked, a 503 or a doomed move when it did not.
 * Health (heartbeat, cpu_used_pct, proxy reach) is not in here: the caller has
 * its own, deliberately fail-OPEN, version of those.
 */
export function residentStartFits(
  h: { cpuTotal: number; cpuAllocated: number; ramTotalMb: number; ramAllocatedMb: number;
       diskTotalGb: number; diskAllocatedGb: number; metadata?: unknown; pool?: string | null; gpuTotal?: number | null },
  box: { cpu: number; ramMb: number; diskGb: number },
): boolean {
  const memUsed = (h.metadata as any)?.mem_used_pct;
  const memUsedPct = memUsed == null ? 100 : Number(memUsed);   // missing reads as full, like the SQL
  const cpuOk = h.cpuTotal * cpuAllocRatioFor(h.pool) - h.cpuAllocated >= box.cpu;
  const ramOk = h.ramTotalMb - h.ramAllocatedMb >= box.ramMb
    || (h.ramTotalMb * ramAllocRatioFor(h.pool, h.gpuTotal) - h.ramAllocatedMb >= box.ramMb && memUsedPct < hostRamRefusePct());
  const diskOk = h.diskTotalGb - h.diskAllocatedGb >= box.diskGb;
  return cpuOk && ramOk && diskOk;
}

export function isVsockCidCollision(e: any): boolean {
  return isUniqueViolation(e) && !!pgConstraintName(e)?.includes('host_vsock_cid');
}

// Allocate a vsock cid, run `write(cid)` to stamp it onto a row, and re-roll +
// retry if the write loses the cid race above. `write` MUST be a single
// standalone statement (not nested inside an open transaction): a 23505 inside
// a tx aborts the whole tx, so the in-transaction create path retries at the tx
// level instead (withRetry + isVsockCidCollision). Returns the cid written.
export async function writeWithVsockCid(
  hostId: string,
  write: (cid: number) => Promise<unknown>,
  // The first attempt draws its cid without the probe's round trip (org setting
  // spawnFewerRoundTrips): sandboxes_host_vsock_cid_uniq arbitrates, as it does
  // for the race the probe cannot close, and a collision re-rolls with the probe.
  opts: { firstUnprobed?: boolean } = {},
): Promise<number> {
  let lastErr: any;
  for (let i = 0; i < 5; i++) {
    const cid = i === 0 && opts.firstUnprobed ? 100 + Math.floor(Math.random() * 1000000) : await allocVsockCid(hostId);
    try {
      await write(cid);
      return cid;
    } catch (e) {
      lastErr = e;
      if (!isVsockCidCollision(e)) throw e;
      // lost the cid race with a concurrent same-host placement — re-roll
    }
  }
  throw lastErr;
}
