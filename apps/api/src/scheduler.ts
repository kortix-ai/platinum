// Minimal scheduler: filter by available capacity, pick first host. K-of-N+score added later.
// Reference: BUILD.md §10.1.

import { db } from './db/client';
import { hostCommands, hosts, sandboxes, sandboxSecretBindings, templates } from './db/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { cfgNumber, K } from './config';
import { resolveRegionToDatacenters } from './regions';
import { SECRETS_WIRE_VERSION } from './orgSecrets/lease';

export type Placement = { hostId: string; vsockCid: number };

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
  const [binding] = await dbOrTx.select({ id: sandboxSecretBindings.id })
    .from(sandboxSecretBindings)
    .where(and(
      eq(sandboxSecretBindings.sandboxId, sandboxId),
      isNull(sandboxSecretBindings.revokedAt),
    ))
    .limit(1);
  return binding ? SECRETS_WIRE_VERSION : 0;
}

// Inline capacity recompute — when the scheduler is about to 503, run this first to
// drop any leaked allocations from the host row, then retry. The reconciler does the
// same job on a 10 s cycle, but we want zero recovery window for user-visible 503s.
async function reconcileHostCapacity(excludeSandboxId: string | null = null): Promise<void> {
  // Exclusion list mirrors reconciler.ts cycle's capacity step + hosts.ts's
  // releaseCapacity trigger states. Stopped/deleted/archived sandboxes do
  // not consume host CPU/RAM/disk — their CH process is gone. Including
  // them here was a bug that made stopped sandboxes ghost-allocate capacity.
  await db.execute(sql`
    WITH live AS (
      SELECT host_id,
             COALESCE(SUM(cpu), 0)::int      AS cpu,
             COALESCE(SUM(ram_mb), 0)::int   AS ram_mb,
             COALESCE(SUM(disk_gb), 0)::int  AS disk_gb,
             COALESCE(SUM(gpus), 0)::int     AS gpus
        FROM ${sandboxes}
       WHERE deleted_at IS NULL
         AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
         AND ${excludeSandboxId ? sql`${sandboxes.id} <> ${excludeSandboxId}` : sql`true`}
       GROUP BY host_id
    )
    UPDATE hosts h
       SET cpu_allocated     = COALESCE(l.cpu, 0),
           ram_allocated_mb  = COALESCE(l.ram_mb, 0),
           disk_allocated_gb = COALESCE(l.disk_gb, 0),
           gpu_allocated     = COALESCE(l.gpus, 0)
      FROM live l
     WHERE h.id = l.host_id
  `);
  await db.execute(sql`
    UPDATE hosts h
       SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0
     WHERE NOT EXISTS (
       SELECT 1 FROM ${sandboxes} s
        WHERE s.host_id = h.id AND s.deleted_at IS NULL
          AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
          AND ${excludeSandboxId ? sql`s.id <> ${excludeSandboxId}` : sql`true`}
     )
       AND (h.cpu_allocated > 0 OR h.ram_allocated_mb > 0 OR h.disk_allocated_gb > 0 OR h.gpu_allocated > 0)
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
export const hostHealthGate = () => sql`
        COALESCE((metadata->>'cpu_used_pct')::float, 100) < ${hostCpuRefusePct()}
    AND COALESCE((metadata->>'mem_used_pct')::float, 0) < ${hostRamRefusePct()}
    AND COALESCE(proxy_reachable, true)
    AND COALESCE((1 - (metadata->'diskUsage'->>'fsAvailBytes')::float
                    / NULLIF((metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) <= 90
    AND COALESCE((metadata->>'load1')::float, 0) <= cpu_total * 1.5
    AND COALESCE(metadata->>'cordoned', '') <> 'true'`;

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

export const diskOverProvisionGate = (incomingBytes: number = WORST_CASE_ROOTFS_BYTES) => sql`
    COALESCE(
      (
        (SELECT COALESCE(SUM(GREATEST(
                  COALESCE(t.total_size_bytes, ${WORST_CASE_ROOTFS_BYTES}),
                  s.disk_gb::bigint * 1073741824
                )), 0)
           FROM ${sandboxes} s
           LEFT JOIN ${templates} t ON t.id = s.template_id
          WHERE s.host_id = ${hosts}.id
            AND s.deleted_at IS NULL
            AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
        ) + ${incomingBytes}
      )::float
        <= ${DISK_OVERCOMMIT_SAFE_FRAC} * NULLIF((metadata->'diskUsage'->>'fsTotalBytes')::float, 0),
      true)`;

// ── PER-HOST CLONE BACKLOG (burst admission) ─────────────────────────────────
//
// The ops whose host-side work is a rootfs reflink taken as FOREGROUND on the
// host's cloneGate (main.go cloneRootfs, snapshot.go restoreClone). This is the
// class a customer sits in front of, and the class that collapses under
// concurrency — measured on prod 2026-08-14, host-side create work bucketed by
// concurrent in-flight creates ON ONE HOST over the preceding 7 days:
//
//   concurrency  1 → p50   3.3 s   18.2 creates/min/host
//                4 → p50  13.3 s   18.0
//                5 → p50  19.4 s   15.5   ← still the flat region
//                6 → p50  37.5 s    9.6   ← knee: throughput HALVES
//               10 → p50 225.1 s    2.7
//               18 → p50 531.5 s    2.0
//
// That is congestion collapse, not saturation: past the knee more concurrency
// does LESS work. Nothing bounded it. The per-org in-flight cap
// (api/sandboxes.ts, enterprise = 50) is a tenancy limit, not a resource one,
// and the host-agent spawns one unbounded goroutine per command (main.go:1942),
// so on 2026-08-14 03:00 a 101-create burst put 38 concurrent creates on one
// host: p50 135 s, max 1,274.6 s (21 minutes), 0 failures. Every one of them
// eventually succeeded, silently and far too late.
const CLONE_BACKLOG_OPS = ['sandbox.create', 'sandbox.restore_clone'];

// Largest backlog a host may hold. 5 is the highest measured concurrency still
// in the flat region above; 6 halves throughput. It is a bound on the QUEUE, and
// the queue is what makes the wait predictable: 5 ÷ 15.5 per min ≈ 19 s of wait
// before a create's own ~3.3 s of work, against the 1,274.6 s that was measured
// with no bound at all. When every host is at the ceiling the create is REFUSED
// (503 + Retry-After, api/sandboxes.ts) rather than parked — a fast honest
// failure the client retries beats a 21-minute open socket.
export const CLONE_BACKLOG_CEILING = 5;

// Backlog of foreground clone work already promised to a host.
//
// AGE-BOUNDED, and that is load-bearing rather than tidy. A command that wedges
// stays pending/in_progress until its visibility timeout, and sandbox.create's
// is 2400 s (hostCommandPolicy.ts) — so without a window, 5 wedged creates per
// host would make the whole fleet permanently unplaceable and turn a stuck-
// command incident into a total create outage. At the measured 15.5-18.2
// creates/min/host, a command older than 2 minutes is not queue any more, it is
// a stuck command, which is the reconciler's job and not the scheduler's. The
// window also caps how long a refusal can last, whatever else is broken.
export const cloneBacklog = () => sql`(
      SELECT count(*) FROM ${hostCommands} q
       WHERE q.host_id = ${hosts}.id
         AND q.op IN (${sql.join(CLONE_BACKLOG_OPS.map((o) => sql`${o}`), sql`, `)})
         AND q.finished_at IS NULL
         AND q.status IN ('pending', 'in_progress')
         AND q.created_at > now() - interval '2 minutes')`;

/**
 * True when at least one live host in `region` is currently refusing new
 * placement ONLY because its clone backlog is at the ceiling.
 *
 * Called on the refusal path alone, so the caller can say "the fleet is draining
 * a burst, retry in a moment" instead of "no capacity" — which would send an
 * operator hunting for a resource problem that does not exist. Measured
 * 2026-08-14: 238 GB sold against 905 GB allocatable and 74 of 240 vCPU
 * allocated while creates took 21 minutes. Capacity was never the constraint.
 */
export async function cloneBacklogSaturated(region: string | null | undefined): Promise<boolean> {
  const dcs = resolveRegionToDatacenters(region && region.length ? region : null);
  try {
    const rows = await db.execute(sql`
      SELECT 1 FROM ${hosts}
       WHERE state = 'ready'
         AND extract(epoch from now() - last_heartbeat) < 30
         AND ${dcs ? sql`region = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])` : sql`true`}
         AND ${cloneBacklog()} >= ${CLONE_BACKLOG_CEILING}
       LIMIT 1`);
    return (rows as any[]).length > 0;
  } catch {
    // Diagnostic only — never turn a refusal into a 500.
    return false;
  }
}

// CPU allocation overcommit ratio — a host's allocatable vCPUs = cpu_total × this.
export const cpuAllocRatio = (): number => cfgNumber(K.CPU_ALLOC_RATIO);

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

// One atomic "find a host with room, allocate on it" attempt. Picks via a
// weighted-random lottery on absolute free RAM — a 100 GB-free host is ~10×
// more likely to win than a 10 GB-free host, but both get traffic. A pure
// "highest free-%" ORDER BY was deterministic and channelled every burst into
// the same biggest host until it caught up, defeating the spread.
// (No backticks in this template literal — they close the JS string early
// and Bun reports 'free_ram_mb is not defined'.)
async function tryAllocateOnAnyHost(
  dbOrTx: DBOrTx,
  req: { cpu: number; ramMb: number; diskGb: number },
  gpus: number,
  datacenters: string[] | null,   // resolved DC codes to place on (region → DCs); null = anywhere
  preferTemplateDir: string | null,
  excludeHostIds: string[] | null = null,
  family: string | null = null,
  preferSnapshotName: string | null = null,
  requireS3Configured = false,
  requiredVsockCid: number | null = null,
  minSecretPolicyV = 0,
): Promise<{ id: string } | undefined> {
  const exclude = excludeHostIds && excludeHostIds.length ? excludeHostIds : null;
  const result = await dbOrTx.execute(sql`
    WITH cand AS (
      SELECT id FROM ${hosts}
      WHERE state = 'ready'
        AND (cpu_total * ${cpuAllocRatio()} - cpu_allocated) >= ${req.cpu}
        -- RAM reserve (NEW placement only. scheduleOnHost / reserveCapacity are
        -- pinned to an existing host and MUST NOT be blocked here, or /start and
        -- /resume of an already-stopped box would fail on a host packed above the
        -- reserve line). ram_allocated_mb counts DECLARED guest RAM only; the slice
        -- also carries CH RSS (~30-50 MiB/VM), page tables (~0.2%), virtiofsd and
        -- its virtio-fs page cache, so the real slice footprint runs above the
        -- accounted number. This keeps a margin under pt-vms.slice's MemoryHigh/Max.
        AND (ram_total_mb * ${ramAllocRatio()}::float8 - ram_allocated_mb) >= ${req.ramMb}
        AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
        AND (gpu_total - gpu_allocated) >= ${gpus}
        AND ${hosts.secretPolicyV} >= ${minSecretPolicyV}
        AND ${datacenters ? sql`region = ANY(ARRAY[${sql.join(datacenters.map((d) => sql`${d}`), sql`, `)}]::text[])` : sql`true`}
        AND ${exclude ? sql`id <> ALL(ARRAY[${sql.join(exclude.map((e) => sql`${e}`), sql`, `)}]::text[])` : sql`true`}
        -- Some placements have no source-host fallback: a stopped sandbox on a
        -- dead/conflicting host can only restore its memory image by pulling CAS
        -- refs from S3. Filter that capability BEFORE the atomic allocation so a
        -- non-S3 host is never booked and then abandoned by the caller.
        AND ${requireS3Configured ? sql`COALESCE(metadata->>'s3Configured', 'false') = 'true'` : sql`true`}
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
        AND extract(epoch from now() - last_heartbeat) < 30
        -- Fail-CLOSED on missing/stale metadata: a host that didn't ship
        -- cpu_used_pct in its last heartbeat is treated as saturated.
        -- Old/broken agents stop winning bids until they're upgraded — the
        -- 30 s heartbeat-age check above already requires a fresh heartbeat,
        -- so this only excludes hosts whose agent literally omits the field.
        AND ${hostHealthGate()}
        -- Over-provision guard (NEW placement only — resume/scheduleOnHost/
        -- reserveCapacity are pinned to an existing host and MUST NOT be
        -- blocked here). Refuses committing another thin-provisioned rootfs
        -- onto a host whose projected worst-case footprint would exceed a safe
        -- fraction of its REAL disk — the ENOSPC-from-overcommit fix.
        AND ${diskOverProvisionGate(incomingRootfsCeiling(req.diskGb))}
        -- BURST ADMISSION (NEW placement only, same reason as the two guards
        -- above: /start and /resume are pinned to a host and must never be
        -- refused here). A host already holding CLONE_BACKLOG_CEILING promised
        -- clones is not a candidate, so the per-host queue is bounded by
        -- construction and the fleet-wide one by hosts × ceiling. When no host
        -- qualifies the caller 503s instead of parking the create for minutes.
        AND ${cloneBacklog()} < ${CLONE_BACKLOG_CEILING}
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
        -- Warm-snapshot locality (highest priority): a stateful template's
        -- sub-second fork only happens on a host that carries its warm
        -- snapshot — anywhere else degrades to a multi-second cold boot. As
        -- snapshots propagate host-by-host after a (re)bake, this turns the
        -- propagation window from a cold-boot lottery into warm-whenever-
        -- possible. Outranks rootfs locality: a host with the snapshot
        -- necessarily has the rootfs, but not vice versa.
        ${preferSnapshotName
          ? sql`(
              CASE WHEN EXISTS (
                SELECT 1 FROM jsonb_array_elements(
                         COALESCE(metadata->'snapshotTemplates', '[]'::jsonb)
                       ) s
                 WHERE s->>'name' = ${preferSnapshotName}
              ) THEN 1 ELSE 0 END
            ) DESC,`
          : sql``}
        ${preferTemplateDir
          ? sql`(
              CASE WHEN EXISTS (
                SELECT 1 FROM jsonb_array_elements(
                         COALESCE(metadata->'templatePresence'->'templates', '[]'::jsonb)
                       ) p
                 WHERE p->>'name' = ${preferTemplateDir}
                   AND (p->>'hasRootfs')::boolean = true
              ) THEN 1 ELSE 0 END
            ) DESC,`
          : sql``}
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
        -- DIVIDED BY THE CLONE BACKLOG, because free RAM does not price a create.
        -- A create is an I/O op; what it waits on is the host's clone queue.
        -- 2026-08-14 03:00, the burst as placed: ams-3 took 50 of 101 creates and
        -- ams-2 took 19, purely because ams-3 was the emptiest by RAM — and 2.4×
        -- the creates bought 6.3× the per-create clone cost (403,740 ms avg vs
        -- 63,702 ms), because the curve above is collapsing rather than linear.
        -- Skew is therefore worse than proportionally bad, and the counters were
        -- never lagging: reserveCapacity is atomic with the candidate SELECT.
        --
        -- (1 + backlog) is exactly 1 when nothing is queued, so at the fleet's
        -- baseline of 1-2 creates per 10 minutes this term does not exist. It only
        -- speaks during a burst, which is the only time it has anything to say.
        (
          (
              power(GREATEST(
                (ram_total_mb * ${ramAllocRatio()}::float8 - ram_allocated_mb) * 100.0
                  / GREATEST(ram_total_mb * ${ramAllocRatio()}::float8, 1),
                1)::float, 2)
            * GREATEST(100.0 - COALESCE((metadata->>'cpu_used_pct')::float, 100), 1)::float
            * random()
          ) / (1 + ${cloneBacklog()})::float
        ) DESC
      LIMIT 1
      FOR UPDATE
    )
    UPDATE ${hosts}
       SET cpu_allocated     = cpu_allocated     + ${req.cpu},
           ram_allocated_mb  = ram_allocated_mb  + ${req.ramMb},
           disk_allocated_gb = disk_allocated_gb + ${req.diskGb},
           gpu_allocated     = gpu_allocated     + ${gpus}
     WHERE id IN (SELECT id FROM cand)
       AND (cpu_total * ${cpuAllocRatio()} - cpu_allocated)         >= ${req.cpu}
       -- Atomic re-check; must mirror the cand WHERE reserve exactly, otherwise
       -- two concurrent allocations could both slip past the ratio ceiling.
       AND (ram_total_mb * ${ramAllocRatio()}::float8 - ram_allocated_mb) >= ${req.ramMb}
       AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
       AND (gpu_total - gpu_allocated)         >= ${gpus}
       AND ${hosts.secretPolicyV} >= ${minSecretPolicyV}
     RETURNING id
  `);
  return (result as any[])[0];
}

export async function schedule(
  req: {
    cpu: number; ramMb: number; diskGb: number;
    gpus?: number; region?: string | null;
    // Template's on-disk dir name (e.g. "kortix-computer" or "org_XYZ__inline-abc").
    // When set, scheduler prefers hosts that already have this rootfs
    // materialized — see tryAllocateOnAnyHost. Omit for non-template
    // placements (warm-pool snapshot builders, manual scheduleOnHost).
    preferTemplateDir?: string | null;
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
    // Warm-snapshot locality (stateful templates): prefer hosts whose
    // heartbeat'd snapshotTemplates already include this snapshot, so the
    // spawn forks warm instead of cold-booting. Outranks preferTemplateDir.
    preferSnapshotName?: string | null;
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
  },
  tx?: DBOrTx,
): Promise<Placement | null> {
  const dbOrTx = tx ?? db;
  const gpus = req.gpus ?? 0;
  // Resolve the requested region (public region like 'eu-west', or a legacy raw
  // DC code) to the set of datacenters to place on. Public region → all its DCs
  // (capacity fallback across them); empty/unknown → null = anywhere.
  const datacenters = resolveRegionToDatacenters(req.region && req.region.length ? req.region : null);
  const preferTpl = req.preferTemplateDir && req.preferTemplateDir.length ? req.preferTemplateDir : null;
  const exclude = req.excludeHostIds && req.excludeHostIds.length ? req.excludeHostIds : null;
  const family = req.family && req.family.length ? req.family : null;
  const preferSnap = req.preferSnapshotName && req.preferSnapshotName.length ? req.preferSnapshotName : null;
  const requireS3Configured = req.requireS3Configured === true;
  const requiredVsockCid = req.requiredVsockCid ?? null;
  const minSecretPolicyV = Math.max(0, req.minSecretPolicyV ?? 0);

  let row = await tryAllocateOnAnyHost(
    dbOrTx, req, gpus, datacenters, preferTpl, exclude, family, preferSnap, requireS3Configured, requiredVsockCid, minSecretPolicyV,
  );
  if (!row) {
    // Catch the burst case where capacity was just released but
    // cpu_allocated hadn't been zeroed yet — reconcile, then retry the SAME
    // query (previously the retry used a deterministic ORDER BY that
    // re-introduced the very burst-skew problem the primary path fixed).
    // reconcileHostCapacity uses the global db (committed reads); running
    // it inside a tx would just lock the hosts table for ourselves.
    await reconcileHostCapacity(req.capacityReconcileExcludeSandboxId ?? null).catch(() => {});
    row = await tryAllocateOnAnyHost(
      dbOrTx, req, gpus, datacenters, preferTpl, exclude, family, preferSnap, requireS3Configured, requiredVsockCid, minSecretPolicyV,
    );
    if (!row) return null;
  }
  const vsockCid = requiredVsockCid ?? await allocVsockCid(row.id, tx);
  return { hostId: row.id, vsockCid };
}

// Place a sandbox on a SPECIFIC host (capacity-checked) — used by the warm
// pool to build its snapshot template on every ready host, not just whichever
// the scheduler happened to pick. Returns null if the host can't fit the
// request (caller will fall back / skip).
export async function scheduleOnHost(
  hostId: string,
  req: {
    cpu: number; ramMb: number; diskGb: number; gpus?: number;
    minSecretPolicyV?: number;
    // Place onto a CORDONED host anyway. Exactly one caller may set this: the
    // probation verifier, whose whole job is to prove a cordoned host can boot.
    // Everything else is new work and must respect the cordon.
    allowCordoned?: boolean;
    // Stateful moves keep the CID stored in stop-meta. Reject this named host
    // when another live row already owns it.
    requiredVsockCid?: number | null;
  },
  tx?: DBOrTx,
): Promise<Placement | null> {
  const dbOrTx = tx ?? db;
  const gpus = req.gpus ?? 0;
  const minSecretPolicyV = Math.max(0, req.minSecretPolicyV ?? 0);
  const upd = await dbOrTx.execute(sql`
    UPDATE ${hosts}
       SET cpu_allocated      = cpu_allocated + ${req.cpu},
           ram_allocated_mb   = ram_allocated_mb + ${req.ramMb},
           disk_allocated_gb  = disk_allocated_gb + ${req.diskGb},
           gpu_allocated      = gpu_allocated + ${gpus}
     WHERE id = ${hostId}
       AND state = 'ready'
       AND extract(epoch from now() - last_heartbeat) < 60
       AND (cpu_total * ${cpuAllocRatio()} - cpu_allocated) >= ${req.cpu}
       -- Raw ceiling on purpose: NO ram_alloc_ratio reserve here. This places
       -- onto a NAMED host the caller already chose (warm pool, migrate target),
       -- not a free choice among hosts, so the new-placement reserve must not
       -- block it. The reserve bounds where NEW work is offered, not this path.
       -- hostHealthGate's MEASURED RAM refuse is absent here for the same
       -- reason, and only that reason — it is an omission by decision, fenced
       -- by a source guard in hostHealthGate.test.ts.
       AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
       AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
       AND (gpu_total - gpu_allocated) >= ${gpus}
       AND ${hosts.secretPolicyV} >= ${minSecretPolicyV}
       AND COALESCE((metadata->>'cpu_used_pct')::float, 100) < ${hostCpuRefusePct()}
       AND COALESCE(proxy_reachable, true)
       -- A cordon must stop ALL new placement, not only free-choice scheduling.
       -- PROD 2026-08-05: boot-health cordoned a host at 20:09:58 and the seed
       -- baker still placed on it at 20:10:47 — 49s later — because this
       -- named-host path never read the flag; only schedule()'s hostHealthGate()
       -- did. Every caller of this function (seed baker, admin-pinned create,
       -- replica placement) is NEW work, so the cordon applies to all of them.
       AND ${req.allowCordoned ? sql`TRUE` : sql`COALESCE(metadata->>'cordoned', '') <> 'true'`}
       AND ${req.requiredVsockCid != null ? sql`NOT EXISTS (
         SELECT 1 FROM ${sandboxes} cid_owner
          WHERE cid_owner.host_id = ${hostId}
            AND cid_owner.vsock_cid = ${req.requiredVsockCid}
            AND cid_owner.deleted_at IS NULL
       )` : sql`true`}
     RETURNING id
  `);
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
export async function reserveCapacity(
  hostId: string,
  req: {
    cpu: number; ramMb: number; diskGb: number; gpus?: number;
    minSecretPolicyV?: number;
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
  },
  tx?: DBOrTx,
): Promise<boolean> {
  const dbOrTx = tx ?? db;
  const gpus = req.gpus ?? 0;
  const minSecretPolicyV = Math.max(0, req.minSecretPolicyV ?? 0);
  const upd = await dbOrTx.execute(sql`
    UPDATE ${hosts}
       SET cpu_allocated      = cpu_allocated + ${req.cpu},
           ram_allocated_mb   = ram_allocated_mb + ${req.ramMb},
           disk_allocated_gb  = disk_allocated_gb + ${req.diskGb},
           gpu_allocated      = gpu_allocated + ${gpus}
     WHERE id = ${hostId}
       AND state = 'ready'
       AND extract(epoch from now() - last_heartbeat) < 60
       AND (cpu_total * ${cpuAllocRatio()} - cpu_allocated) >= ${req.cpu}
       -- Raw ceiling on purpose: NO ram_alloc_ratio reserve here. reserveCapacity
       -- backs /start, /resize, /clone and /fork of a sandbox already pinned to
       -- this host; applying the reserve would 503 "host saturated" on existing
       -- customer boxes the moment a host crossed the reserve line, and /start
       -- has no migrate fallback. The reserve bounds GROWTH (new placement), not
       -- peak; pt-vms.slice MemoryMax stays the backstop for this path.
       -- hostHealthGate's MEASURED RAM refuse is out for the same reason: a host
       -- at 91% memory must not turn /start of an already-stopped customer box
       -- into a 503 with no fallback. It bounds GROWTH, not restarts.
       AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
       AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
       AND (gpu_total - gpu_allocated) >= ${gpus}
       AND ${hosts.secretPolicyV} >= ${minSecretPolicyV}
       AND COALESCE((metadata->>'cpu_used_pct')::float, 100) < ${hostCpuRefusePct()}
       AND COALESCE(proxy_reachable, true)
       -- Cordon gate, NEW placement only (see req.newPlacement above). Reads the
       -- same metadata flag the reconciler's disk-pressure / slow-boot cordon,
       -- the hardware-reset containment and host probation all write, so a
       -- clone or fork can no longer land on a host every other producer of
       -- work has already been told to leave alone.
       AND ${req.newPlacement ? sql`COALESCE(metadata->>'cordoned', '') <> 'true'` : sql`TRUE`}
     RETURNING id
  `);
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
export async function allocVsockCid(hostId: string, tx?: DBOrTx): Promise<number> {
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

export async function releaseCapacity(hostId: string, cpu: number, ramMb: number, diskGb: number, gpus = 0, tx?: DBOrTx) {
  await (tx ?? db).execute(sql`
    UPDATE ${hosts}
       SET cpu_allocated = GREATEST(cpu_allocated - ${cpu}, 0),
           ram_allocated_mb = GREATEST(ram_allocated_mb - ${ramMb}, 0),
           disk_allocated_gb = GREATEST(disk_allocated_gb - ${diskGb}, 0),
           gpu_allocated = GREATEST(gpu_allocated - ${gpus}, 0)
     WHERE id = ${hostId}
  `);
}

// True when `e` is a unique-violation on the per-host vsock-cid index
// (sandboxes_host_vsock_cid_uniq). allocVsockCid probes for a free cid, but the
// probe and the row write are not atomic: two placements onto the SAME host can
// draw the same random cid in that gap. The per-org spawn advisory lock
// serializes same-org spawns, so a collision only escapes cross-org (or via the
// admin path, which skips that lock). The partial unique index is the arbiter;
// the loser raises 23505 and must re-roll its cid rather than 500.
export function isVsockCidCollision(e: any): boolean {
  return e?.code === '23505'
    && String(e?.constraint_name ?? e?.constraint ?? '').includes('host_vsock_cid');
}

// Allocate a vsock cid, run `write(cid)` to stamp it onto a row, and re-roll +
// retry if the write loses the cid race above. `write` MUST be a single
// standalone statement (not nested inside an open transaction): a 23505 inside
// a tx aborts the whole tx, so the in-transaction create path retries at the tx
// level instead (withRetry + isVsockCidCollision). Returns the cid written.
export async function writeWithVsockCid(
  hostId: string,
  write: (cid: number) => Promise<unknown>,
): Promise<number> {
  let lastErr: any;
  for (let i = 0; i < 5; i++) {
    const cid = await allocVsockCid(hostId);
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
