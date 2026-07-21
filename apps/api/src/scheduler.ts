// Minimal scheduler: filter by available capacity, pick first host. K-of-N+score added later.
// Reference: BUILD.md §10.1.

import { db } from './db/client';
import { hosts, sandboxes } from './db/schema';
import { sql } from 'drizzle-orm';
import { cfgNumber, K } from './config';
import { resolveRegionToDatacenters } from './regions';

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

// Inline capacity recompute — when the scheduler is about to 503, run this first to
// drop any leaked allocations from the host row, then retry. The reconciler does the
// same job on a 10 s cycle, but we want zero recovery window for user-visible 503s.
async function reconcileHostCapacity(): Promise<void> {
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
//   - load saturation: loadAvg1 > 1.5 × cpu_total  (catches I/O-starved hosts
//     whose cpu% reads low while the run-queue is deep)
//   - cordoned: the reconciler set metadata.cordoned='true' (slow-boot / disk).
// Thresholds are hardcoded on purpose (not operator knobs). Callers embed this
// after their capacity/region/family predicates.
export const hostHealthGate = () => sql`
        COALESCE((metadata->>'cpu_used_pct')::float, 100) < ${hostCpuRefusePct()}
    AND COALESCE(proxy_reachable, true)
    AND COALESCE((1 - (metadata->'diskUsage'->>'fsAvailBytes')::float
                    / NULLIF((metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) <= 90
    AND COALESCE((metadata->>'loadAvg1')::float, 0) <= cpu_total * 1.5
    AND COALESCE(metadata->>'cordoned', '') <> 'true'`;
// CPU allocation overcommit ratio — a host's allocatable vCPUs = cpu_total × this.
export const cpuAllocRatio = (): number => cfgNumber(K.CPU_ALLOC_RATIO);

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
): Promise<{ id: string } | undefined> {
  const exclude = excludeHostIds && excludeHostIds.length ? excludeHostIds : null;
  const result = await dbOrTx.execute(sql`
    WITH cand AS (
      SELECT id FROM ${hosts}
      WHERE state = 'ready'
        AND (cpu_total * ${cpuAllocRatio()} - cpu_allocated) >= ${req.cpu}
        AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
        AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
        AND (gpu_total - gpu_allocated) >= ${gpus}
        AND ${datacenters ? sql`region = ANY(ARRAY[${sql.join(datacenters.map((d) => sql`${d}`), sql`, `)}]::text[])` : sql`true`}
        AND ${exclude ? sql`id <> ALL(ARRAY[${sql.join(exclude.map((e) => sql`${e}`), sql`, `)}]::text[])` : sql`true`}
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
        (
            power(GREATEST(100.0 - COALESCE((metadata->>'cpu_used_pct')::float, 100), 1)::float, 2)
          * ((GREATEST(ram_total_mb - ram_allocated_mb, 1)::float * 100.0) / GREATEST(ram_total_mb, 1)::float)
          * random()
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
       AND (ram_total_mb - ram_allocated_mb)   >= ${req.ramMb}
       AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
       AND (gpu_total - gpu_allocated)         >= ${gpus}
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

  let row = await tryAllocateOnAnyHost(dbOrTx, req, gpus, datacenters, preferTpl, exclude, family, preferSnap);
  if (!row) {
    // Catch the burst case where capacity was just released but
    // cpu_allocated hadn't been zeroed yet — reconcile, then retry the SAME
    // query (previously the retry used a deterministic ORDER BY that
    // re-introduced the very burst-skew problem the primary path fixed).
    // reconcileHostCapacity uses the global db (committed reads); running
    // it inside a tx would just lock the hosts table for ourselves.
    await reconcileHostCapacity().catch(() => {});
    row = await tryAllocateOnAnyHost(dbOrTx, req, gpus, datacenters, preferTpl, exclude, family, preferSnap);
    if (!row) return null;
  }
  const vsockCid = await allocVsockCid(row.id, tx);
  return { hostId: row.id, vsockCid };
}

// Place a sandbox on a SPECIFIC host (capacity-checked) — used by the warm
// pool to build its snapshot template on every ready host, not just whichever
// the scheduler happened to pick. Returns null if the host can't fit the
// request (caller will fall back / skip).
export async function scheduleOnHost(hostId: string, req: { cpu: number; ramMb: number; diskGb: number; gpus?: number }, tx?: DBOrTx): Promise<Placement | null> {
  const dbOrTx = tx ?? db;
  const gpus = req.gpus ?? 0;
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
       AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
       AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
       AND (gpu_total - gpu_allocated) >= ${gpus}
       AND COALESCE((metadata->>'cpu_used_pct')::float, 100) < ${hostCpuRefusePct()}
       AND COALESCE(proxy_reachable, true)
     RETURNING id
  `);
  if (!(upd as any[])[0]) return null;
  const vsockCid = await allocVsockCid(hostId, tx);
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
export async function reserveCapacity(hostId: string, req: { cpu: number; ramMb: number; diskGb: number; gpus?: number }, tx?: DBOrTx): Promise<boolean> {
  const dbOrTx = tx ?? db;
  const gpus = req.gpus ?? 0;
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
       AND (ram_total_mb - ram_allocated_mb) >= ${req.ramMb}
       AND (disk_total_gb - disk_allocated_gb) >= ${req.diskGb}
       AND (gpu_total - gpu_allocated) >= ${gpus}
       AND COALESCE((metadata->>'cpu_used_pct')::float, 100) < ${hostCpuRefusePct()}
       AND COALESCE(proxy_reachable, true)
     RETURNING id
  `);
  return !!(upd as any[])[0];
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
