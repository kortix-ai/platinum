// Pre-assemble hot template rootfs images on every host, so the FIRST sandbox
// to land on a host doesn't pay the assembly cost inside a user's session.
//
// THE MEASUREMENT (prod, 2026-08-05). First create of a template generation on a
// given host: p50 11.03s, p95 13.57s. Every create after it on that host: p50
// 1.57s. The cost is NOT S3 — of the slow materializes fleet-wide, 89% had
// s3_hit=0 bytes_fetched=0, e.g. `local_hit=20480 s3_hit=0 bytes_fetched=0
// elapsed=11.126s`: the chunks were already local and the time went into
// reflink-assembling ~20480 of them into a 20 GiB rootfs.
//
// WHY IT KEEPS HAPPENING: Kortix spawned from 86 distinct template generations
// in 7 days (every ppwarm/patch mints a new one), and the scheduler only prefers
// hosts that already hold the rootfs. A brand-new generation is on ZERO hosts,
// so the first placement is a lottery and whoever wins pays ~11s of a real
// session — which is most of the gap against Daytona's ~6s.
//
// This is the PLAIN chunked rootfs, deliberately not the stateful/snapshot path:
// same assembly sandbox.create already performs, just done before a user needs
// it. Nothing here boots a VM.
//
// Cost control, because "warm everything everywhere" would be a storm:
//   - only templates actually spawned recently (HOT_WINDOW)
//   - only ready, uncordoned, heartbeating hosts
//   - a hard cap of in-flight prewarms per host, so it never queues behind itself
//   - the host runs it under heavyOp, so a booting guest always wins the disk

import { db } from './db/client';
import { prewarmReadDb } from './templatePrewarmReadDb';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { hosts, templates, sandboxes, hostCommands } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { regionScope } from './regionSql';
import { wakeHost } from './commandWake';
import { waitForCommand } from './api/_helpers';
import {
  cpuAllocRatioSql,
  diskOverProvisionGate,
  hostHealthGate,
  incomingRootfsCeiling,
  ramAllocRatioSql,
  recentTemplateMaterialization,
} from './scheduler';
import { residencySql, onResidencyArrival } from './templateResidency';
import { guestKernelMatchSql } from './guestKernel';
import { GENERAL_POOL } from './hostPools';
import { servedHere } from './crossRegionProxy';
import { publicRegionForDatacenter, resolveRegionToDatacenters } from './regions';
import { PT_REGION } from './cpRegion';
import { templatePublishPrewarmScope } from './config';
import { templatePresenceSql } from './hostTemplatePresence';

// A host's template presence where its last presence beat put it (hostTemplatePresence.ts),
// for a host row `h` and for a ready_hosts row `rh` (which carries both columns).
const H_PRESENCE = templatePresenceSql(sql`h.metadata`, sql`h.template_presence`);
const RH_PRESENCE = templatePresenceSql(sql`rh.metadata`, sql`rh.template_presence`);

// A template counts as HOT if something spawned from it recently. Long enough to
// cover a working day's generations, short enough that we don't warm the fleet
// with images nobody will ask for again.
const HOT_WINDOW = '24 hours';

// Per cycle. The reconciler runs continuously, so this is a rate, not a limit:
// small enough that prewarming never looks like a storm, large enough that a
// newly added host fills in minutes.
const MAX_PREWARMS_PER_CYCLE = 3;

// Never let prewarms pile up on one host. Assembly is disk-heavy; two at once on
// the same box is already more than we want competing with real boots.
const MAX_INFLIGHT_PER_HOST = 1;

type Row = {
  host_id: string;
  template_id: string;
  rootfs_path: string;
  manifest_s3_key: string;
  manifest_s3_bucket: string | null;
  total_size_bytes: string | number | null;
  dir: string;
};

type ExactRow = Row & {
  gpu_host: boolean;
  has_rootfs: boolean;
  host_inflight: boolean;
  s3_configured: boolean;
};

/**
 * BACKGROUND PREWARM IS CPU-FIRST. A create that asks for no GPU goes to a host
 * without one whenever one has room (scheduler.ts noGpuRank), so while such a
 * host could boot a template, its rootfs warmed on a GPU host serves no create
 * and only spends the GPU host's disk and I/O. Judged per template, pool and
 * guest kernel: host `rh` qualifies if it has no GPU, or if no host of
 * `hostSet` (hosts taking work, with `pool`, `gpu_total` and `guest_kernel`)
 * without a GPU, in `rh`'s pool, runs the template's kernel. Against every such
 * host, not only the ones with room this pass: a GPU host is never warmed just
 * because the hosts without one already have it. A fleet of GPU hosts only, or a
 * kernel only GPU hosts run, is still warmed.
 */
export function cpuFirstSql(rh: SQL, hostSet: SQL, templateKernel: SQL): SQL {
  return sql`(${rh}.gpu_total = 0 OR NOT EXISTS (
         SELECT 1 FROM ${hostSet} ch
          WHERE ch.gpu_total = 0 AND ch.pool IS NOT DISTINCT FROM ${rh}.pool
            AND ${guestKernelMatchSql(sql`ch.guest_kernel`, templateKernel)}))`;
}

type ActiveMaterializationRow = {
  command_id: string;
  host_id: string;
};

async function retireUndeliverableTemplateMaterializations(
  dbOrTx: typeof db | any,
  templateId: string,
): Promise<void> {
  // sandbox_id is NULL for this optimization, so the generic orphan-command
  // sweep cannot recover a command whose host disappears before polling it.
  // Materialization is host-local and CAS-idempotent. Retiring work on a host
  // that no longer heartbeats lets the same immutable rootfs move elsewhere
  // without risking two writers to one filesystem.
  await dbOrTx.execute(sql`
    UPDATE ${hostCommands} c
       SET status = 'failed',
           finished_at = NOW(),
           error_message = COALESCE(c.error_message || ' ', '')
             || '[reconcile: materialization host unavailable before completion]'
     WHERE c.op = 'template.materialize'
       AND c.payload->>'templateId' = ${templateId}
       AND c.status IN ('pending', 'running', 'in_progress')
       AND NOT EXISTS (
         SELECT 1
           FROM ${hosts} h
          WHERE h.id = c.host_id
            AND h.state NOT IN ('lost', 'gone')
            AND h.last_heartbeat > NOW() - INTERVAL '60 seconds'
       )
  `);
}

async function activeTemplateMaterialization(
  dbOrTx: typeof db | any,
  templateId: string,
): Promise<ActiveMaterializationRow | null> {
  const rows = await dbOrTx.execute(sql`
    SELECT ${hostCommands.id} AS command_id,
           ${hostCommands.hostId} AS host_id
      FROM ${hostCommands}
     WHERE ${hostCommands.op} = 'template.materialize'
       AND ${hostCommands.payload}->>'templateId' = ${templateId}
       AND ${hostCommands.status} IN ('pending', 'running', 'in_progress')
     ORDER BY ${hostCommands.createdAt} DESC
     LIMIT 1
  `) as ActiveMaterializationRow[];
  return rows[0] ?? null;
}

type TemplateMaterializationTarget = {
  cpu?: number;
  ramMb?: number;
  diskGb?: number;
  datacenters?: string[] | null;
};

type TemplateMaterializationResult = {
  status: 'in_progress' | 'ready' | 'unavailable' | 'failed';
  queued: number;
  hostId?: string;
  commandId?: string;
  error?: string;
};

// Queue one exact, immutable template generation before a user asks to boot it.
// This creates no sandbox and starts no VM. The advisory lock makes repeated or
// concurrent endpoint requests idempotent at the control plane. The host
// operation is itself idempotent when the rootfs already exists.
export async function requestTemplateMaterialization(
  templateId: string,
  target: TemplateMaterializationTarget = {},
  wait: typeof waitForCommand = waitForCommand,
): Promise<TemplateMaterializationResult> {
  let wakeHostId: string | null = null;
  const cpu = Math.max(1, target.cpu ?? 1);
  const ramMb = Math.max(128, target.ramMb ?? 512);
  const diskGb = Math.max(1, target.diskGb ?? 2);
  // Match sandbox placement exactly. The scheduler intentionally charges its
  // conservative fallback because create does not thread the template size.
  // A prewarm target that create later rejects has no latency value.
  const incomingBytes = incomingRootfsCeiling(diskGb);
  const datacenters = target.datacenters?.length ? target.datacenters : null;

  const decision = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`template-materialize:${templateId}`}))`);

    await retireUndeliverableTemplateMaterializations(tx, templateId);

    // Reuse the exact command even if its host became saturated after enqueue.
    // Eligibility applies to a NEW command, not to already-running disk work.
    const active = await activeTemplateMaterialization(tx, templateId);
    if (active) {
      return {
        kind: 'wait',
        hostId: active.host_id,
        commandId: active.command_id,
        queued: 0,
      } as const;
    }

    // The on-demand endpoint targets one immutable template generation. A
    // directory-presence marker is insufficient because multiple generations
    // can share rootfs_path. Only the exact, recent completion marker proves
    // that this generation passed host-side manifest verification.
    const residency = residencySql(sql`t`);
    const rows = await tx.execute(sql`
      WITH ready_hosts AS MATERIALIZED (
        SELECT ${hosts.id} AS id, ${hosts.metadata} AS metadata, ${hosts.guestKernel} AS guest_kernel,
               ${hosts.gpuTotal} AS gpu_total
          FROM ${hosts}
         WHERE ${hosts.state} = 'ready'
           AND (${hosts.cpuTotal} * ${cpuAllocRatioSql(sql`${hosts.pool}`)} - ${hosts.cpuAllocated}) >= ${cpu}
           AND (${hosts.ramTotalMb} * ${ramAllocRatioSql(sql`${hosts.pool}`, sql`${hosts.gpuTotal}`)} - ${hosts.ramAllocatedMb}) >= ${ramMb}
           AND (${hosts.diskTotalGb} - ${hosts.diskAllocatedGb}) >= ${diskGb}
           AND extract(epoch from now() - ${hosts.lastHeartbeat}) < 30
           AND ${hostHealthGate()}
           AND ${diskOverProvisionGate(incomingBytes)}
           -- The general fleet only, like the create this prepares for: a create
           -- that names no pool never lands on a dedicated host (hostPools.ts),
           -- so a rootfs assembled there is disk and I/O spent on a host that
           -- is not this caller's, and "ready" there would be a false answer.
           AND ${hosts.pool} = ${GENERAL_POOL}
           AND ${regionScope(sql`${hosts.region}`)}
           AND ${datacenters
             ? sql`${hosts.region} = ANY(ARRAY[${sql.join(datacenters.map((dc) => sql`${dc}`), sql`, `)}]::text[])`
             : sql`true`}
      ),
      target AS MATERIALIZED (
        SELECT t.id, t.rootfs_path, t.manifest_s3_key,
               ${residency.bucket} AS manifest_s3_bucket,
               t.total_size_bytes, t.guest_kernel,
               (regexp_match(t.rootfs_path, '/templates/([^/]+)/'))[1] AS dir
          FROM ${templates} t
         WHERE t.id = ${templateId}
           AND t.state = 'ready'
           AND t.manifest_s3_key IS NOT NULL
           AND t.rootfs_path IS NOT NULL
           -- Only what a host HERE can read (templateResidency.ts): the create
           -- path refuses non-resident templates, so must the materializer.
           AND ${residency.resident}
           -- Derived templates share their parent's rootfs path. Accept that
           -- path only while a ready canonical row still owns its keep-set dir.
           AND EXISTS (
             SELECT 1 FROM ${templates} keeper
              WHERE keeper.rootfs_path = t.rootfs_path
                AND keeper.state = 'ready'
                AND (regexp_match(keeper.rootfs_path, '/templates/([^/]+)/'))[1]
                    = CASE WHEN keeper.org_id IS NULL THEN keeper.name
                           ELSE lower(keeper.org_id) || '__' || keeper.name END
           )
      )
      SELECT rh.id AS host_id, target.id AS template_id, target.rootfs_path,
             target.manifest_s3_key, target.manifest_s3_bucket,
             target.total_size_bytes, target.dir,
             ${recentTemplateMaterialization(templateId, sql`rh.metadata`)} AS has_rootfs,
             EXISTS (
               SELECT 1 FROM ${hostCommands} c
                WHERE c.host_id = rh.id
                  AND c.op = 'template.materialize'
                  AND c.status IN ('pending', 'running', 'in_progress')
             ) AS host_inflight,
             COALESCE((rh.metadata->>'s3Configured')::boolean, false) AS s3_configured,
             (rh.gpu_total > 0) AS gpu_host
        FROM ready_hosts rh
        CROSS JOIN target
       WHERE target.dir IS NOT NULL
         -- only a host that can boot it: same guest kernel (guestKernel.ts)
         AND ${guestKernelMatchSql(sql`rh.guest_kernel`, sql`target.guest_kernel`)}
         AND NOT EXISTS (
           SELECT 1 FROM ${hostCommands} c
            WHERE c.host_id = rh.id
              AND c.op = 'template.materialize'
              AND c.error_message ILIKE '%unknown op%'
              AND c.created_at > NOW() - INTERVAL '2 hours'
         )
       ORDER BY has_rootfs DESC,
                (SELECT count(*) FROM ${hostCommands} depth
                  WHERE depth.host_id = rh.id
                    AND depth.status IN ('pending', 'in_progress')) ASC
    `) as ExactRow[];

    // The create this prepares asks for no GPU, and it goes to a host without
    // one whenever one has room (scheduler.ts noGpuRank). So while any such host
    // is a candidate, a rootfs on a GPU host is not "ready" for it, and a GPU
    // host is never the one to fill.
    const cpuRows = rows.filter((row) => !row.gpu_host);
    const usable = cpuRows.length ? cpuRows : rows;
    const present = usable.find((row) => row.has_rootfs);
    if (present) {
      return { kind: 'ready', hostId: present.host_id } as const;
    }
    const candidate = usable.find((row) => !row.host_inflight && row.s3_configured);
    if (!candidate) return { kind: 'unavailable' } as const;

    const commandId = await enqueueHostCommand({
      hostId: candidate.host_id,
      sandboxId: null,
      op: 'template.materialize',
      payload: {
        templateId: candidate.template_id,
        manifestS3Key: candidate.manifest_s3_key,
        ...(candidate.manifest_s3_bucket
          ? { manifestS3Bucket: candidate.manifest_s3_bucket }
          : {}),
        rootfsPath: candidate.rootfs_path,
        totalSizeBytes: Number(candidate.total_size_bytes ?? 0) || undefined,
      },
    }, tx);
    wakeHostId = candidate.host_id;
    return {
      kind: 'wait',
      hostId: candidate.host_id,
      commandId,
      queued: 1,
    } as const;
  });

  // Transactional command inserts are invisible until commit. Wake only after
  // db.transaction() returns, or the long poll can consume an empty wakeup.
  if (wakeHostId) wakeHost(wakeHostId);
  if (decision.kind === 'ready') {
    return { status: 'ready', queued: 0, hostId: decision.hostId };
  }
  if (decision.kind === 'unavailable') {
    return { status: 'unavailable', queued: 0 };
  }

  // Only the request that inserted the command waits. Concurrent repeats reuse
  // the row and return 202 immediately instead of multiplying the poll load.
  if (decision.queued === 0) {
    return {
      status: 'in_progress',
      queued: 0,
      hostId: decision.hostId,
      commandId: decision.commandId,
    };
  }

  // Wait outside the advisory-lock transaction. The host performs disk-heavy
  // work, so keeping a database connection pinned here can exhaust the pool.
  const command = await wait(decision.commandId, 15_000, 500);
  if (!command) {
    return {
      status: 'in_progress',
      queued: decision.queued,
      hostId: decision.hostId,
      commandId: decision.commandId,
    };
  }
  if (command.status === 'failed') {
    return {
      status: 'failed',
      queued: decision.queued,
      hostId: decision.hostId,
      commandId: decision.commandId,
      error: command.errorMessage ?? 'template materialization failed',
    };
  }
  return {
    status: 'ready',
    queued: decision.queued,
    hostId: decision.hostId,
    commandId: decision.commandId,
  };
}

// A ready copy of the template in THIS control plane's region, made within
// HOT_WINDOW. Inert where this region names no public region (single region:
// nothing is ever copied, and template_regions stays empty).
function copiedHereRecently(t: SQL): SQL {
  const here = publicRegionForDatacenter(PT_REGION);
  if (!here) return sql`false`;
  return sql`EXISTS (
    SELECT 1 FROM template_regions tr
     WHERE tr.template_id = ${t}.id
       AND tr.region = ${here}
       AND tr.state = 'ready'
       AND tr.updated_at > NOW() - ${sql.raw(`INTERVAL '${HOT_WINDOW}'`)}
  )`;
}

/** Queue the host command; never wait on it from the copy path. */
const NO_WAIT = (async () => null) as typeof waitForCommand;

/**
 * Warm a template on its new region's hosts the moment its regional copy lands.
 *
 * PROD us-east 2026-10-02: Kortix's release gate copies each new default
 * template into the US before rollout, minutes before anyone boots it. But the
 * recurring pass below warms only templates something was already spawned from,
 * so the FIRST US create still paid the host-side assembly, and the warm-up came
 * after it:
 *
 *   21:54:58  POST /v1/sandboxes 201 5039ms
 *   21:55:01  [prewarm] tpl_01M3Z51509… → host host_4G49… — first create there won't pay assembly
 *
 * The same create took ~2–3 s in EU. Queueing the exact materialization when the
 * copy completes moves that cost off the first session.
 *
 * Same request as POST /v1/templates/:id/materialize: the template's own sizes
 * and its target region's datacenters, so every host gate, the shared advisory
 * lock and the one-active-materialization-per-template rule apply unchanged. It
 * never waits for the host. Only the control plane that serves the region can
 * dial its hosts (invmAgent.ts), so elsewhere this does nothing.
 */
export async function prewarmAfterResidency(
  templateId: string,
  region: string,
): Promise<TemplateMaterializationResult | null> {
  if (!servedHere(region)) return null;
  const rows = await db.execute(sql`
    SELECT ${templates.state} AS state,
           ${templates.defaultCpu} AS default_cpu,
           ${templates.defaultRamMb} AS default_ram_mb,
           ${templates.defaultDiskGb} AS default_disk_gb
      FROM ${templates}
     WHERE ${templates.id} = ${templateId}
     LIMIT 1
  `) as Array<{ state: string; default_cpu: number | null; default_ram_mb: number | null; default_disk_gb: number | null }>;
  const tpl = rows[0];
  if (!tpl || tpl.state !== 'ready') return null;
  return requestTemplateMaterialization(templateId, {
    cpu: tpl.default_cpu ?? undefined,
    ramMb: tpl.default_ram_mb ?? undefined,
    diskGb: tpl.default_disk_gb ?? undefined,
    datacenters: resolveRegionToDatacenters(region),
  }, NO_WAIT);
}

// The copy queue lives in templateResidency.ts, which must not import this
// module (it imports residencySql from there). Any process that can prewarm
// loads this module, and so registers.
onResidencyArrival(prewarmAfterResidency);

/**
 * The data disk's used share at or above which the recurring prewarm leaves a host alone. The host's CAS warmer
 * pauses at the same 80% (its disk-pressure pause), and the control plane cordons a host for placement above 90%
 * (reconciler.ts, disk_pressure), lifting it only below 82%.
 *
 * Prod us-east 2026-12-22: this pass assembled one 17-26 GB generation of an org's templates after another onto the
 * 1.7 TB host (1.4 TB of rootfs, 339 template dirs) until the disk crossed 90% at 23:50Z. The host was cordoned, and
 * every create, including the next burst, landed on the region's other host until 190 GB of idle rootfs was evicted
 * by hand. The 72 h idle evictor and the 85% reclaim never touch a live template, so nothing else stops the climb.
 * A host with no disk report is not gated, as the reconciler reads it.
 */
export const PREWARM_DISK_MAX_PCT = 80;

/** True for a host (alias `h`, with its `metadata`) whose data disk is below PREWARM_DISK_MAX_PCT used. */
export const prewarmDiskOkSql = (h: SQL): SQL => sql`COALESCE((1 - (${h}.metadata->'diskUsage'->>'fsAvailBytes')::float8
           / NULLIF((${h}.metadata->'diskUsage'->>'fsTotalBytes')::float8, 0)) * 100, 0) < ${PREWARM_DISK_MAX_PCT}::float8`;

export async function prewarmTemplates(): Promise<void> {
  // The host reports presence as metadata.templatePresence.templates[] with
  // {name, hasRootfs, sizeBytes}, where `name` is the on-disk DIRECTORY
  // (org_x__tpl-name), not the template id — hence the regexp against
  // rootfs_path (/var/platinum/data/templates/<dir>/rootfs.ext4).
  // WHY THIS IS SHAPED AS THREE MATERIALIZED CTEs AND NOT ONE FLAT QUERY.
  //
  // The obvious flat form — a `hot` CTE cross-joined to hosts with a correlated
  // NOT EXISTS over jsonb_array_elements(h.metadata->…) — was 85% of the entire
  // database's runtime. Measured on prod 2026-08-18 with the primary pinned at
  // 97% CPU: 6045 calls/24h, p50 1191 ms.
  //
  // EXPLAIN (ANALYZE) named it exactly:
  //
  //   SubPlan 1
  //     -> Function Scan on jsonb_array_elements e
  //        (actual time=0.800..0.800 rows=0.17 LOOPS=1512)
  //        Rows Removed by Filter: 298
  //        Buffers: shared hit=14112
  //
  // 1512 loops x 0.8 ms = ~1210 ms, 95% of a 1278 ms execution. Postgres inlines
  // a plain CTE, so the presence check ran once per (host x candidate template)
  // pair — 3 x 504 — and EACH run re-detoasted and re-parsed that host's whole
  // `metadata` jsonb (41-52 kB) and walked all ~298 presence entries to find one
  // name. The work is quadratic in (hosts x templates) over a column that only
  // changes once per heartbeat.
  //
  // Nothing about the RESULT needed to be quadratic. Expanding the presence
  // array ONCE PER HOST and anti-joining against that set is the same predicate
  // with the loop count reduced from 1512 to 3.
  //
  //   before  1277.774 ms
  //   after     17.732 ms      (72x, same rows)
  //
  // MATERIALIZED is load-bearing on all three, not decoration: without it the
  // planner re-inlines `presence` into the anti-join and the 1512 loops come
  // straight back. That is the whole bug, so it is pinned by a test.
  //
  // Equivalence was proven on live data before shipping, not asserted: the two
  // presence formulations produce identical (host_id, dir) sets over every
  // template dir on prod — 256 rows each, 0 in either EXCEPT direction — and the
  // full query returns the same rows. The dir/keep-set and unknown-op guards
  // below are unchanged in meaning; only the evaluation order moved.
  const residency = residencySql(sql`t`);
  const missing = (await prewarmReadDb().execute(sql`
    WITH ready_hosts AS MATERIALIZED (
      SELECT h.id, h.metadata, h.template_presence, h.guest_kernel, h.pool, h.gpu_total
        FROM ${hosts} h
       WHERE h.state = 'ready'
         AND COALESCE(h.metadata->>'cordoned', '') <> 'true'
         AND extract(epoch from now() - h.last_heartbeat) < 60
         AND ${prewarmDiskOkSql(sql`h`)}
         AND ${regionScope(sql`h.region`)}
    ),
    -- Expanded ONCE per host. This is the fix: 3 expansions, not 1512.
    presence AS MATERIALIZED (
      SELECT rh.id AS host_id, e.value->>'name' AS dir
        FROM ready_hosts rh
        CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(${RH_PRESENCE}->'templates') = 'array'
                    THEN ${RH_PRESENCE}->'templates'
                    ELSE '[]'::jsonb END) e
       WHERE COALESCE((e.value->>'hasRootfs')::boolean, false)
    ),
    hot AS MATERIALIZED (
      SELECT t.id, t.rootfs_path, t.manifest_s3_key,
             ${residency.bucket} AS manifest_s3_bucket,
             t.total_size_bytes, t.guest_kernel,
             (regexp_match(t.rootfs_path, '/templates/([^/]+)/'))[1] AS dir
        FROM ${templates} t
       WHERE t.state = 'ready'
         AND t.manifest_s3_key IS NOT NULL
         AND t.rootfs_path IS NOT NULL
         -- Only templates a host in THIS region can read. The catalogue is
         -- global; a regional control plane must not warm Frankfurt's images
         -- from a bucket they were never copied to (templateResidency.ts).
         AND ${residency.resident}
         -- and the dir we would CREATE is the same one the reaper agrees to KEEP.
         --
         -- PROD 2026-08-06: this pass fought the host's template reaper ~465 times
         -- per template per host for three hours -- 1078 real materializations of
         -- disk and S3 I/O, competing with customer boots, achieving nothing.
         --
         --   19:36:24  prewarm materialize=5363ms (tpl_01KWH25GMN...)
         --   19:36:39  heartbeat: reaped 1 orphaned template dir(s)
         --
         -- The two disagree on the directory name. We materialize into
         -- templates.rootfs_path; the reaper's keep-set (api/hosts.ts) derives
         -- lower(org_id)||'__'||name. For templates whose org CHANGED after the
         -- build, rootfs_path still carries the OLD org prefix, so every dir we
         -- created was, by the reaper's rule, an orphan. Warming something about
         -- to be deleted is worse than not warming it: the create still pays full
         -- cost AND the fleet burns I/O in a loop. Skipping these leaves the
         -- underlying rootfs_path/org_id inconsistency visible rather than
         -- papered over -- a real data bug worth fixing separately.
         AND (regexp_match(t.rootfs_path, '/templates/([^/]+)/'))[1]
             = CASE WHEN t.org_id IS NULL THEN t.name
                    ELSE lower(t.org_id) || '__' || t.name END
         AND (
           EXISTS (
             SELECT 1 FROM ${sandboxes} s
              WHERE s.template_id = t.id
                AND s.created_at > NOW() - ${sql.raw(`INTERVAL '${HOT_WINDOW}'`)}
           )
           -- or copied INTO this region within the window: a template is copied
           -- here because something is about to boot it here, and the copy is
           -- made before the first sandbox, so it has no spawn to be hot from
           -- yet (prewarmAfterResidency warms the first host; this pass warms
           -- the region's others in turn).
           OR ${copiedHereRecently(sql`t`)}
         )
    )
    SELECT rh.id AS host_id, hot.id AS template_id, hot.rootfs_path,
           hot.manifest_s3_key, hot.manifest_s3_bucket,
           hot.total_size_bytes, hot.dir
      FROM ready_hosts rh
      CROSS JOIN hot
     WHERE hot.dir IS NOT NULL
       -- only onto a host that can boot it: same guest kernel (guestKernel.ts)
       AND ${guestKernelMatchSql(sql`rh.guest_kernel`, sql`hot.guest_kernel`)}
       -- A GPU host is warmed only when no host without one could boot it
       -- (cpuFirstSql): its creates go to hosts without a GPU (scheduler.ts noGpuRank).
       AND ${cpuFirstSql(sql`rh`, sql`ready_hosts`, sql`hot.guest_kernel`)}
       -- A DEDICATED host (hostPools.ts) only warms what its own pool spawns.
       -- "Hot" above is fleet-wide; a sandbox lands in a dedicated pool only
       -- when its create named that pool, so a template spawned only in general
       -- would never boot there. PROD 2026-10-15: in its first hour the new
       -- fast-pool host (granted to one org) assembled more than a dozen other
       -- tenants' rootfs images (kortix-default-*, pry-worker, foundry-vm, ...).
       AND (rh.pool = ${GENERAL_POOL} OR EXISTS (
         SELECT 1 FROM ${sandboxes} ps
          WHERE ps.template_id = hot.id
            AND ps.placed_pool = rh.pool
            AND ps.created_at > NOW() - ${sql.raw(`INTERVAL '${HOT_WINDOW}'`)}
       ))
       -- the host does not already have this rootfs assembled
       AND NOT EXISTS (
         SELECT 1 FROM presence p WHERE p.host_id = rh.id AND p.dir = hot.dir
       )
       -- and we are not already warming it (or anything else) there
       AND NOT EXISTS (
         SELECT 1 FROM ${hostCommands} c
          WHERE c.host_id = rh.id
            AND c.op = 'template.materialize'
            AND c.status IN ('pending', 'running', 'in_progress')
       )
       -- and this host actually UNDERSTANDS the op.
       --
       -- The CP deploys ahead of the hosts by design. A brand-new op breaks that
       -- contract: an un-rolled agent answers "unknown op: template.materialize",
       -- and a pass that re-enqueues every cycle turns one missing feature into a
       -- failure storm. PROD 2026-08-06: ~40 failed commands per 5 minutes,
       -- paging continuously, purely because the CP shipped before the host roll.
       -- So the pass disables itself per host on that exact answer, and re-enables
       -- itself automatically once the host is rolled and stops saying it.
       AND NOT EXISTS (
         SELECT 1 FROM ${hostCommands} c
          WHERE c.host_id = rh.id
            AND c.op = 'template.materialize'
            AND c.error_message ILIKE '%unknown op%'
            AND c.created_at > NOW() - INTERVAL '2 hours'
       )
       -- and warming it has not just failed. A template whose materialize
       -- fails was re-enqueued every pass on every host. PROD 2026-10-14: two
       -- templates referencing a chunk S3 could no longer serve failed 399
       -- times a day, three quarters of all prewarm work. Back off per host
       -- for 30 minutes, and per template once it has failed 3 times in an
       -- hour anywhere: a failure on every host is the data, not the host.
       AND NOT EXISTS (
         SELECT 1 FROM ${hostCommands} c
          WHERE c.host_id = rh.id
            AND c.op = 'template.materialize'
            AND c.status = 'failed'
            AND c.payload->>'templateId' = hot.id
            AND c.created_at > NOW() - INTERVAL '30 minutes'
       )
       AND (SELECT count(*) FROM ${hostCommands} c
             WHERE c.op = 'template.materialize'
               AND c.status = 'failed'
               AND c.payload->>'templateId' = hot.id
               AND c.created_at > NOW() - INTERVAL '1 hour') < 3
     ORDER BY hot.total_size_bytes ASC NULLS LAST
     LIMIT ${MAX_PREWARMS_PER_CYCLE}
  `)) as Row[];

  if (!missing.length) return;

  // One per host per pass, cheapest first — a small template lands sooner and
  // starts paying off while a 20 GiB one is still assembling.
  const perHost = new Map<string, Row>();
  for (const r of missing) {
    if ((perHost.get(r.host_id) ? 1 : 0) >= MAX_INFLIGHT_PER_HOST) continue;
    if (!perHost.has(r.host_id)) perHost.set(r.host_id, r);
  }

  for (const r of perHost.values()) {
    // The selector already guarantees this (`WHERE hot.dir IS NOT NULL`, plus the
    // keep-set equality above), so this is belt-and-braces for a reason worth
    // stating: the ::text cast below makes a NULL dir SAFE rather than loud. A
    // bare parameter would throw 42P18 on it; the cast builds
    // {"name": null, ...}, which jsonb containment happily matches against any
    // presence entry with a null name -- so the template would be skipped
    // forever, silently, with no log line. If either guard upstream is ever
    // relaxed, fail here instead of going quiet.
    if (!r.dir) continue;
    try {
      const commandId = await db.transaction(async (tx) => {
        // Coordinate with the on-demand endpoint. Its initial selector and this
        // recurring scan can observe the same missing rootfs before either one
        // inserts a command. The shared exact-template lock closes that race.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`template-materialize:${r.template_id}`}))`);
        await retireUndeliverableTemplateMaterializations(tx, r.template_id);
        if (await activeTemplateMaterialization(tx, r.template_id)) return null;
        const check = await tx.execute(sql`
          SELECT (
            h.state <> 'ready'
            OR COALESCE(h.metadata->>'cordoned', '') = 'true'
            OR extract(epoch from now() - h.last_heartbeat) >= 60
            OR COALESCE(
              ${H_PRESENCE}->'templates',
              '[]'::jsonb
            ) @> jsonb_build_array(jsonb_build_object(
              -- ::text is REQUIRED on the bound parameter. postgres.js sends a
              -- plain string with NO type OID, and jsonb_build_object is
              -- variadic "any", so Postgres cannot infer a bare $1 and fails the
              -- WHOLE statement with 42P18 "could not determine data type of
              -- parameter $1". The catch at the bottom of this loop turns that
              -- into one warn line, so the pass goes silently inert rather than
              -- loud: prod logged 456/hour for nine days and prewarmed nothing.
              -- Identical trap, identical cast, as hostHealth.ts (PR #473).
              'name', ${r.dir}::text,
              'hasRootfs', true
            ))
            OR ${recentTemplateMaterialization(r.template_id, sql`h.metadata`)}
            OR EXISTS (
              SELECT 1 FROM ${hostCommands} c
               WHERE c.host_id = h.id
                 AND c.op = 'template.materialize'
                 AND c.status IN ('pending', 'running', 'in_progress')
            )
          ) AS skip
          FROM ${hosts} h
          WHERE h.id = ${r.host_id}
        `) as Array<{ skip: boolean }>;
        if (!check.length || check[0].skip) return null;

        return enqueueHostCommand({
          hostId: r.host_id,
          sandboxId: null,
          op: 'template.materialize',
          payload: {
            templateId: r.template_id,
            manifestS3Key: r.manifest_s3_key,
            ...(r.manifest_s3_bucket ? { manifestS3Bucket: r.manifest_s3_bucket } : {}),
            rootfsPath: r.rootfs_path,
            totalSizeBytes: Number(r.total_size_bytes ?? 0) || undefined,
          },
        }, tx);
      });
      if (!commandId) continue;
      wakeHost(r.host_id);
      console.log(`[prewarm] ${r.template_id} → host ${r.host_id} (${r.dir}) — first create there won't pay assembly`);
    } catch (e: any) {
      console.warn(`[prewarm] enqueue failed for ${r.template_id} on ${r.host_id}: ${e?.message ?? e}`);
    }
  }
}

// ── Publish prewarm: warm a NEW template on every host before its first wave ──
//
// LANE 2026-10-17 (giga load.cold_template_wave): a fresh from-spec template
// with 2 GB of unique data, 32 creates at once across two hosts. TTFC p50
// 10.4-12.8 s, p99 12.2-15.9 s, against 2.3 s / 3.0 s once warm. Each host
// pulled the template once (dedup held), and every create in the wave waited
// for that one 9-13 s materialize.
//
// The two warmers above both start too late for that. prewarmTemplates() only
// warms a template something has already spawned from, and then one host at a
// time (one active materialization per template). The heartbeat chunk warmer
// (api/hosts.ts "Popularity gate") also waits for a first spawn, and it only
// fetches chunks: the first create on each host still assembles the rootfs.
// So a brand-new template is on its builder host and nowhere else until users
// arrive.
//
// PROD, 7 days to 2026-10-18 (527 new ready chunked templates, ~75 a day, 20
// GiB apparent each): 81 of the 336 that were used saw their first create
// within 10 s of becoming ready, 104 within 60 s. The first create on a
// non-builder host was over 10 s 27 times (5.2%), against 1.8% for every
// later create; within 10 minutes of publish its p90 was 6.6 s against 3.3 s.
//
// This pass queues the same template.materialize the warmers use, on every
// eligible host, as soon as the build completes (api/hosts.ts) and again each
// reconciler cycle for hosts that were busy then. Off unless
// flags.template_publish_prewarm (or the org's templatePublishPrewarm
// override). Bounds, because "every new template on every host" is the storm
// the popularity gate exists to prevent:
//   - templates built in the last PUBLISH_WINDOW only, newest first, whose org
//     spawned from any of its templates in the last PUBLISH_ORG_ACTIVE_WINDOW
//     (a global template counts as used);
//   - ready, healthy, general-pool hosts in this region, with S3, the same
//     guest kernel, room for the template's default shape, and the data disk
//     under PUBLISH_MAX_DISK_PCT (the host's own chunk warmer resumes there);
//   - one template.materialize in flight per host, whatever started it;
//   - PUBLISH_PER_HOST_PER_HOUR publish prewarms per host per hour, and
//     PUBLISH_MAX_INFLIGHT in flight in the region, so an org that publishes
//     fifty templates at once costs each host six fetches an hour, not fifty;
//   - once per (host, template) per window: a host that ran ANY command for the
//     template (its build, a create, an earlier materialize) is skipped, which
//     also keeps the builder's own fresh rootfs untouched;
//   - the template's failure backoff the recurring pass uses (3 failures in an
//     hour anywhere stops it).
// On the host it runs under heavyOpBackground: one background slot, and any
// user create that wants the disk goes first. The I/O class is NOT a bound on
// prod: 4 of 5 EU hosts run the `none` scheduler, which ignores ioprio.
//
// Disk: a prewarm adds only the chunks the host lacks (prod generations share
// most of theirs: 200-700 MB fetched per new Kortix template) plus a reflinked
// rootfs. Nothing is evicted to make room (cas.CacheAdmit refuses writes in the
// reserve). Unused, it ages out like any template: chunks unpinned after
// overcommit.template_hot_hours, the rootfs after the host's
// PT_TEMPLATE_EVICT_AFTER_HOURS idle sweep.

const PUBLISH_WINDOW = '2 hours';
const PUBLISH_ORG_ACTIVE_WINDOW = '24 hours';
export const PUBLISH_PER_HOST_PER_HOUR = 6;
export const PUBLISH_MAX_INFLIGHT = 8;
export const PUBLISH_MAX_DISK_PCT = 75;
const PUBLISH_CANDIDATE_TEMPLATES = 16;
/** payload.reason on a publish prewarm; the per-host rate counts it. */
export const PUBLISH_REASON = 'publish';

export type PublishCandidate = Row & { created_at: string | Date };

/**
 * Which candidates to queue now: one per host (a host runs one materialize at a
 * time), the newest template first (it is the one a wave is about to hit), and
 * at most `budget` in all. Pure, so the bounds are unit-tested.
 */
export function pickPublishPrewarms(rows: PublishCandidate[], budget: number): PublishCandidate[] {
  if (budget <= 0) return [];
  const sorted = [...rows].sort((a, b) =>
    new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    || a.host_id.localeCompare(b.host_id));
  const taken = new Set<string>();
  const out: PublishCandidate[] = [];
  for (const r of sorted) {
    if (out.length >= budget) break;
    if (!r.dir || taken.has(r.host_id)) continue;
    taken.add(r.host_id);
    out.push(r);
  }
  return out;
}

const textArray = (xs: string[]): SQL =>
  xs.length ? sql`ARRAY[${sql.join(xs.map((x) => sql`${x}`), sql`, `)}]::text[]` : sql`'{}'::text[]`;

/**
 * Queue template.materialize for new templates on the hosts that lack them.
 * `templateId` narrows the pass to one template (the build-completion
 * trigger). Returns how many commands it queued. Never throws for a single
 * host: one failed enqueue is a warn line, the rest still go.
 */
export async function prewarmFreshTemplates(opts: { templateId?: string } = {}): Promise<number> {
  const scope = templatePublishPrewarmScope();
  if (!scope.all && scope.on.length === 0) return 0;

  // Every host_commands read below is either a live-status lookup by host
  // (cmd_host_status_idx) or a scan of the last PUBLISH_WINDOW by created_at
  // (host_cmd_created_idx), so the pass stays cheap at a 10 s cadence. The
  // recurring pass's flat form once took 85% of the database (see above).
  const [inflight] = await db.execute(sql`
    SELECT count(*)::int AS n
      FROM ${hostCommands} c
     WHERE c.created_at > NOW() - ${sql.raw(`INTERVAL '${PUBLISH_WINDOW}'`)}
       AND c.op = 'template.materialize'
       AND c.status IN ('pending', 'running', 'in_progress')
       AND c.payload->>'reason' = ${PUBLISH_REASON}
       AND c.host_id IN (SELECT h.id FROM ${hosts} h WHERE ${regionScope(sql`h.region`)})
  `) as Array<{ n: number }>;
  const budget = PUBLISH_MAX_INFLIGHT - Number(inflight?.n ?? 0);
  if (budget <= 0) return 0;

  const orgGate = sql`(
    ${scope.all ? sql`(t.org_id IS NULL OR NOT (t.org_id = ANY(${textArray(scope.off)})))` : sql`false`}
    OR t.org_id = ANY(${textArray(scope.on)})
  )`;
  const residency = residencySql(sql`t`);
  const rows = (await db.execute(sql`
    -- Only the ops whose payload names a template: the template.* family and
    -- the gateway's mkrootfs. Reading payload->>'templateId' detoasts the
    -- whole payload, and the window holds every command: PROD 2026-11-03 a
    -- sandbox.start payload averaged 103 KB and a create's 16 KB, so this CTE
    -- read 3,832 commands, 12,450 buffers, 4.1 s on every 10 s pass (read-only
    -- EXPLAIN ANALYZE; pg_stat_activity caught it 2.8-6.2 s, back to back,
    -- on the request pool). Filtered by op, 41 rows and 3.9 ms. A create's
    -- template and host come from sandboxes instead (see touched).
    WITH recent_cmds AS MATERIALIZED (
      SELECT c.host_id, c.op, c.status, c.created_at,
             c.payload->>'templateId' AS template_id,
             c.payload->>'reason' AS reason,
             (c.status = 'failed' AND c.error_message ILIKE '%unknown op%') AS unknown_op
        FROM ${hostCommands} c
       WHERE c.created_at > NOW() - ${sql.raw(`INTERVAL '${PUBLISH_WINDOW}'`)}
         AND (c.op LIKE 'template.%' OR c.op = 'volume.gateway.mkrootfs')
    ),
    -- Every general host of the region without a GPU that takes work, whatever
    -- its room now: whether one could boot a fresh template (cpuFirstSql).
    cpu_hosts AS MATERIALIZED (
      SELECT ${hosts.guestKernel} AS guest_kernel, ${GENERAL_POOL}::text AS pool, 0 AS gpu_total
        FROM ${hosts}
       WHERE ${hosts.state} = 'ready'
         AND ${hosts.gpuTotal} = 0
         AND ${hosts.pool} = ${GENERAL_POOL}
         AND COALESCE(${hosts.metadata}->>'cordoned', '') <> 'true'
         AND extract(epoch from now() - ${hosts.lastHeartbeat}) < 60
         AND ${regionScope(sql`${hosts.region}`)}
    ),
    ready_hosts AS MATERIALIZED (
      SELECT ${hosts.id} AS id, ${hosts.metadata} AS metadata, ${hosts.templatePresence} AS template_presence,
             ${hosts.guestKernel} AS guest_kernel, ${hosts.pool} AS pool, ${hosts.gpuTotal} AS gpu_total,
             (${hosts.cpuTotal} * ${cpuAllocRatioSql(sql`${hosts.pool}`)} - ${hosts.cpuAllocated}) AS cpu_free,
             (${hosts.ramTotalMb} * ${ramAllocRatioSql(sql`${hosts.pool}`, sql`${hosts.gpuTotal}`)} - ${hosts.ramAllocatedMb}) AS ram_free,
             (${hosts.diskTotalGb} - ${hosts.diskAllocatedGb}) AS disk_free
        FROM ${hosts}
       WHERE ${hosts.state} = 'ready'
         AND extract(epoch from now() - ${hosts.lastHeartbeat}) < 30
         AND ${hostHealthGate()}
         AND ${diskOverProvisionGate()}
         AND ${hosts.pool} = ${GENERAL_POOL}
         AND ${regionScope(sql`${hosts.region}`)}
         AND COALESCE((${hosts.metadata}->>'s3Configured')::boolean, false)
         -- Optional bytes wait for an authoritative disk reading, and stop
         -- below the 85% reclaim valve (the host warmer resumes at 75%).
         AND COALESCE((1 - (${hosts.metadata}->'diskUsage'->>'fsAvailBytes')::float
                         / NULLIF((${hosts.metadata}->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 100)
             < ${PUBLISH_MAX_DISK_PCT}
         -- one materialize in flight per host, whoever queued it
         AND NOT EXISTS (
           SELECT 1 FROM ${hostCommands} c
            WHERE c.host_id = ${hosts.id}
              AND c.status IN ('pending', 'running', 'in_progress')
              AND c.op = 'template.materialize')
         -- an un-rolled agent answers "unknown op" (see prewarmTemplates)
         AND NOT EXISTS (
           SELECT 1 FROM recent_cmds r
            WHERE r.host_id = ${hosts.id} AND r.op = 'template.materialize' AND r.unknown_op)
         AND (SELECT count(*) FROM recent_cmds r
               WHERE r.host_id = ${hosts.id}
                 AND r.op = 'template.materialize'
                 AND r.reason = ${PUBLISH_REASON}
                 AND r.created_at > NOW() - INTERVAL '1 hour') < ${PUBLISH_PER_HOST_PER_HOUR}
    ),
    presence AS MATERIALIZED (
      SELECT rh.id AS host_id, e.value->>'name' AS dir
        FROM ready_hosts rh
        CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(${RH_PRESENCE}->'templates') = 'array'
                    THEN ${RH_PRESENCE}->'templates'
                    ELSE '[]'::jsonb END) e
       WHERE COALESCE((e.value->>'hasRootfs')::boolean, false)
    ),
    fresh AS MATERIALIZED (
      SELECT t.id, t.rootfs_path, t.manifest_s3_key,
             ${residency.bucket} AS manifest_s3_bucket,
             t.total_size_bytes, t.guest_kernel, t.created_at,
             t.default_cpu, t.default_ram_mb, t.default_disk_gb,
             (regexp_match(t.rootfs_path, '/templates/([^/]+)/'))[1] AS dir
        FROM ${templates} t
       WHERE t.state = 'ready'
         AND t.manifest_s3_key IS NOT NULL
         AND t.rootfs_path IS NOT NULL
         AND t.created_at > NOW() - ${sql.raw(`INTERVAL '${PUBLISH_WINDOW}'`)}
         ${opts.templateId ? sql`AND t.id = ${opts.templateId}` : sql``}
         AND ${residency.resident}
         -- the dir we create is the one the reaper keeps (see prewarmTemplates)
         AND (regexp_match(t.rootfs_path, '/templates/([^/]+)/'))[1]
             = CASE WHEN t.org_id IS NULL THEN t.name
                    ELSE lower(t.org_id) || '__' || t.name END
         AND ${orgGate}
         -- popularity: the org spawns. templates.last_used_at is bumped on
         -- every create, so this is one probe of a small table per template.
         AND (t.org_id IS NULL OR EXISTS (
               SELECT 1 FROM ${templates} used
                WHERE used.org_id = t.org_id
                  AND used.last_used_at > NOW() - ${sql.raw(`INTERVAL '${PUBLISH_ORG_ACTIVE_WINDOW}'`)}))
         -- a failure on three hosts in an hour is the template, not the hosts
         AND (SELECT count(*) FROM recent_cmds r
               WHERE r.op = 'template.materialize'
                 AND r.status = 'failed'
                 AND r.template_id = t.id
                 AND r.created_at > NOW() - INTERVAL '1 hour') < 3
       ORDER BY t.created_at DESC
       LIMIT ${PUBLISH_CANDIDATE_TEMPLATES}
    ),
    -- Every host that already ran a command for a fresh template: its build,
    -- a create, an earlier materialize. Once per (host, template) per window,
    -- and the builder's own new rootfs is never touched.
    touched AS MATERIALIZED (
      SELECT r.host_id, r.template_id
        FROM recent_cmds r
       WHERE r.template_id IN (SELECT id FROM fresh)
      UNION
      -- A create: the sandbox row carries its template and host, found per
      -- fresh template through sandboxes_template_created_idx.
      SELECT s.host_id, s.template_id
        FROM ${sandboxes} s
       WHERE s.template_id IN (SELECT id FROM fresh)
         AND s.created_at > NOW() - ${sql.raw(`INTERVAL '${PUBLISH_WINDOW}'`)}
         AND s.host_id IS NOT NULL
    )
    SELECT rh.id AS host_id, f.id AS template_id, f.rootfs_path,
           f.manifest_s3_key, f.manifest_s3_bucket, f.total_size_bytes, f.dir, f.created_at
      FROM ready_hosts rh
      CROSS JOIN fresh f
     WHERE f.dir IS NOT NULL
       AND rh.cpu_free >= f.default_cpu
       AND rh.ram_free >= f.default_ram_mb
       AND rh.disk_free >= f.default_disk_gb
       AND ${guestKernelMatchSql(sql`rh.guest_kernel`, sql`f.guest_kernel`)}
       -- not a GPU host while one without a GPU could boot it (cpuFirstSql)
       AND ${cpuFirstSql(sql`rh`, sql`cpu_hosts`, sql`f.guest_kernel`)}
       AND NOT EXISTS (SELECT 1 FROM presence p WHERE p.host_id = rh.id AND p.dir = f.dir)
       AND NOT EXISTS (SELECT 1 FROM touched x WHERE x.host_id = rh.id AND x.template_id = f.id)
     ORDER BY f.created_at DESC, rh.id
  `)) as PublishCandidate[];

  let queued = 0;
  for (const r of pickPublishPrewarms(rows, budget)) {
    try {
      const commandId = await db.transaction(async (tx) => {
        // The build-completion trigger and the leader's cycle can pick the
        // same (host, template); the shared per-template lock serializes them
        // and the re-check below sees the winner's command.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`template-materialize:${r.template_id}`}))`);
        await retireUndeliverableTemplateMaterializations(tx, r.template_id);
        const check = await tx.execute(sql`
          SELECT (
            h.state <> 'ready'
            OR COALESCE(h.metadata->>'cordoned', '') = 'true'
            OR extract(epoch from now() - h.last_heartbeat) >= 30
            OR COALESCE(${H_PRESENCE}->'templates', '[]'::jsonb)
                 @> jsonb_build_array(jsonb_build_object('name', ${r.dir}::text, 'hasRootfs', true))
            OR ${recentTemplateMaterialization(r.template_id, sql`h.metadata`)}
            OR EXISTS (
              SELECT 1 FROM ${hostCommands} c
               WHERE c.host_id = h.id
                 AND c.status IN ('pending', 'running', 'in_progress')
                 AND c.op = 'template.materialize')
            OR EXISTS (
              SELECT 1 FROM ${hostCommands} c
               WHERE c.created_at > NOW() - ${sql.raw(`INTERVAL '${PUBLISH_WINDOW}'`)}
                 AND c.host_id = h.id
                 AND c.payload->>'templateId' = ${r.template_id})
          ) AS skip
            FROM ${hosts} h
           WHERE h.id = ${r.host_id}
        `) as Array<{ skip: boolean }>;
        if (!check.length || check[0].skip) return null;
        return enqueueHostCommand({
          hostId: r.host_id,
          sandboxId: null,
          op: 'template.materialize',
          payload: {
            templateId: r.template_id,
            manifestS3Key: r.manifest_s3_key,
            ...(r.manifest_s3_bucket ? { manifestS3Bucket: r.manifest_s3_bucket } : {}),
            rootfsPath: r.rootfs_path,
            totalSizeBytes: Number(r.total_size_bytes ?? 0) || undefined,
            reason: PUBLISH_REASON,
          },
        }, tx);
      });
      if (!commandId) continue;
      wakeHost(r.host_id);
      queued++;
      console.log(`[prewarm] publish ${r.template_id} → host ${r.host_id} (${r.dir}) — new template, warmed before its first create`);
    } catch (e: any) {
      console.warn(`[prewarm] publish enqueue failed for ${r.template_id} on ${r.host_id}: ${e?.message ?? e}`);
    }
  }
  return queued;
}
