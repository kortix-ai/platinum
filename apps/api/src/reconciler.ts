// Reconciliation worker — runs in the control plane every 10s.
//
// Reconciles drift between DB state and the world. The model is causal,
// not time-based: sandbox state follows the terminal status of its driving
// host_command. If the host-agent's completion stateUpdate is lost (CP
// restart race, network blip), the next reconcile cycle reads the cmd's
// terminal status and propagates it to the sandbox row.
//
// Concrete checks:
//
//   1) Causal state propagation: if a 'provisioning' sandbox's latest
//      creating cmd is terminal (done/failed/timeout/cancelled) → mark
//      failed-start. If a 'snapshotBuilder' sandbox's latest snapshot
//      cmd is terminal → mark deleted. Either case releases capacity
//      and enqueues a sandbox.delete to reap any stray CH on the host.
//
//   2) Phantom running: state='running' but invm-agent doesn't answer
//      ping on the recorded internal_ip for >2 consecutive probes. Mark
//      failed-start and release capacity.
//
//   3) Host-loss auto-failover: if a host has been state='lost' for
//      >grace-period AND a sandbox on it has backup_s3_key set, schedule
//      onto a fresh host + queue sandbox.restore_from_backup. Else mark
//      failed-start. Heartbeat-period based by definition.
//
//   4) Lifecycle: auto-stop, auto-archive, auto-delete per row's policy.
//
// Each pass is idempotent and logs what it changed.

import { db } from './db/client';
import { sandboxes, hostCommands, volumes, hosts, auditEvents } from './db/schema';
import { sql, eq, and } from 'drizzle-orm';
import { regionScope } from './regionSql';
import { myDatacenters, normalizeToPublicRegion } from './regions';
import { pingInvm, hasInFlightExec, type PingResult } from './invmAgent';
import { BUILDER_ORG_ID, inflightBuilders } from './seedBaker';
import { releaseCapacity } from './scheduler';
import { enqueueHostCommand } from './hostCommandPolicy';
import { cfgBool, cfgNumber, cfgJson, orgLimits, K } from './config';
import { auditRaw } from './audit';

const CYCLE_MS = 10_000;   // 10s cycle. Capacity recompute needs to be fast under churn —
                            // 30s left a 503 window between bursts in the burst-e2e test.
const ORPHAN_CMD_AGE_MS = 10 * 60 * 1000;
const CREATE_OPS_SQL = sql`('sandbox.create','sandbox.restore_clone','sandbox.restore_from_backup','sandbox.fork')`;
const TERMINAL_STATUS_SQL = sql`('done','failed','timeout','cancelled')`;
// 'sandbox.clone' covers /clone and /fork: both insert a NEW sandbox row in
// state='resuming' and enqueue sandbox.clone. Without it here the stuck-transition
// reaper's JOIN found no driving cmd, so a clone/fork whose completion was lost
// stranded in 'resuming' forever and pinned the reserved capacity — the same
// 7-day leak class already fixed for 'starting'. The reaper's new-sandbox logic
// (failed → failed-start + release + delete) is correct for clone/fork.
// 'sandbox.restore' (in-place snapshot restore) IS included, but with revert-to-
// STOPPED semantics, never failed-start+delete: a failed/lost restore left the
// row stuck 'resuming' — invisible to this reaper when restore wasn't a tracked
// op (no driving lifecycle cmd in the JOIN), OR, if an older 'done' lifecycle cmd
// existed, mis-reaped down the guest-dead path to failed-start AND enqueued
// sandbox.delete — destroying intact rootfs+snapshot. The reaper now branches on
// cmd_op: a stuck restore reverts to 'stopped' (disk/snapshot intact, user can
// retry), capacity reconciled from row state by reconcileHostCapacity.
// NOT included: 'migrating' (rare CP-death mid-migration; adding it risks racing
// a live migration).
const LIFECYCLE_OPS_SQL = sql`('sandbox.stop','sandbox.start','sandbox.resume','sandbox.resize_boot','sandbox.clone','sandbox.restore')`;

// Per-sandbox consecutive-failure counter so a single transient ping miss
// doesn't trip a reconcile.
const phantomMisses = new Map<string, number>();
let phantomTickCounter = 0;
// Consecutive cycles in which EVERY pinged candidate on a host returned
// 'guest-dead' — feeds the mass-guest-dead circuit breaker below.
const hostAllDeadStreak = new Map<string, number>();

let started = false;

// Fire-and-forget S3 object delete via Bun's built-in S3 client. Called from
// the 30 d soft-deleted-sandbox purge step to reap orphan archive/backup
// objects whose source sandbox row is about to disappear. If S3 creds aren't
// configured (dev) this is a no-op. Errors are logged, never thrown — the
// reconciler must not crash because S3 had a hiccup; an operator can re-run
// infra/scripts/cleanup-orphan-s3.sh against any objects we miss.
async function reapS3Keys(keys: string[]): Promise<void> {
  const bucket   = process.env.PT_S3_BUCKET;
  const endpoint = process.env.PT_S3_ENDPOINT;
  const access   = process.env.PT_S3_ACCESS_KEY;
  const secret   = process.env.PT_S3_SECRET_KEY;
  if (!bucket || !endpoint || !access || !secret) return;
  // Bun.S3Client is the built-in. Avoids pulling @aws-sdk for a single op.
  const s3 = new (Bun as any).S3Client({
    bucket, endpoint: `https://${endpoint}`,
    region: process.env.PT_S3_REGION ?? 'us-east-1',
    accessKeyId: access, secretAccessKey: secret,
  });
  let ok = 0, fail = 0;
  for (const key of keys) {
    try { await s3.delete(key); ok++; }
    catch (e: any) { fail++; console.warn(`[reconciler] s3-reap ${key}: ${e?.message ?? e}`); }
  }
  if (ok || fail) console.log(`[reconciler] s3-reap: ${ok} ok, ${fail} failed`);
}

export function startReconciler(): void {
  if (started) return;
  started = true;
  console.log('[reconciler] starting (cycle=' + CYCLE_MS + 'ms)');
  (async () => {
    while (true) {
      try { await cycle(); } catch (e: any) { console.warn(`[reconciler] cycle err: ${e.message}`); }
      await Bun.sleep(CYCLE_MS);
    }
  })();
}

async function cycle(): Promise<void> {
  // 0) Mark hosts as 'lost' when no heartbeat for >5 min. Lets the admin panel
  // hide them and the scheduler skip them. We capture the transition as a
  // host_event so the operator can see "host went down at 14:32" in the
  // timeline — without this, host-loss is invisible until the failover step
  // (1.5) actually moves a sandbox 10 minutes later.
  const justLost = await db.execute(sql`
    UPDATE hosts SET state = 'lost'
     WHERE state != 'lost'
       AND (last_heartbeat IS NULL OR last_heartbeat < NOW() - INTERVAL '5 minutes')
       AND ${regionScope(sql`region`)}
     RETURNING id, last_heartbeat
  `);
  if ((justLost as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    for (const h of (justLost as any[])) {
      recordHostEvent({
        hostId: h.id,
        kind: 'host_lost',
        severity: 'error',
        message: `host went silent — no heartbeat for >5 min`,
        context: { lastHeartbeat: h.last_heartbeat },
      });
    }
  }

  // 0.5) Safety-net for host_recovered. /heartbeat is supposed to emit the
  // recovered edge directly, but recordHostEvent is fire-and-forget — a
  // transient DB hiccup at insert time silently drops the row and the
  // operator sees a host_lost with no matching host_recovered. This step
  // re-emits when state='ready' has a recent host_lost with no recovery
  // following it. recordHostEvent's dedupeWithinMinutes makes the call a
  // no-op when /heartbeat already wrote one, so this only fires when the
  // primary path actually dropped its insert.
  const stranded = await db.execute(sql`
    SELECT h.id AS id, last_lost.ts AS lost_ts
      FROM hosts h
      JOIN LATERAL (
        SELECT ts FROM host_events
         WHERE host_id = h.id AND kind = 'host_lost'
           AND ts > NOW() - INTERVAL '1 hour'
         ORDER BY ts DESC LIMIT 1
      ) AS last_lost ON TRUE
     WHERE h.state = 'ready'
       AND ${regionScope(sql`h.region`)}
       AND NOT EXISTS (
         SELECT 1 FROM host_events r
          WHERE r.host_id = h.id AND r.kind = 'host_recovered'
            AND r.ts > last_lost.ts
       )
     LIMIT 50
  `);
  if ((stranded as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    for (const row of (stranded as any[])) {
      recordHostEvent({
        hostId: row.id,
        kind: 'host_recovered',
        severity: 'info',
        message: `host heartbeat resumed (reconciler safety-net)`,
        context: { reEmittedFromReconciler: true, lostAt: row.lost_ts },
        dedupeWithinMinutes: 60,
      });
    }
  }

  // 1) Causal state propagation: if a sandbox's driving cmd reached a
  // terminal status but the host-agent's completion stateUpdate never
  // landed (CP killed mid-POST, network blip, etc.), the row state is
  // out of sync with reality. Drive the row from the cmd. No time-based
  // grace — cmd visibility_timeout (per-op, hostCommandPolicy.ts) bounds
  // how long it takes for an in_progress cmd to reach 'failed'; this
  // sweep then propagates the terminal status within the next cycle.
  //
  // (a) Provisioning rows whose latest creating cmd is terminal → failed.
  await reconcileProvisioningRows();
  // (b) Pool snapshot-builder rows whose latest template.snapshot cmd is
  // terminal → deleted. (They stop being useful once the snapshot is
  // taken — host-agent kills the CH locally, this just brings the DB
  // row + capacity in line.)
  await reconcileSnapshotBuilderRows();
  // (c) Restoring rows whose restore_from_backup failed. Retry on a
  // different host up to PT_RESTORE_MAX_ATTEMPTS (default 3); after that,
  // mark terminal failed-start. Otherwise the sandbox would sit at
  // 'restoring' forever after one host-side failure (e.g. kernel missing).
  await reconcileRestoringFailures();
  // (c.2) NEVER-502 GUARD: cold-boot sandboxes that failed-start because the
  // in-VM agent never came up (vsock never bound / guest boot flaked) get
  // RE-DRIVEN onto a DIFFERENT host up to PT_BOOT_MAX_ATTEMPTS. So an
  // intermittent boot failure (or a whole bad host) is masked by a retry that
  // succeeds elsewhere; only after exhausting hosts does the row go terminal —
  // never an infinite 'provisioning'/502. Cause-independent: it doesn't matter
  // WHY the boot flaked, the session recovers or fails fast + clearly.
  await reconcileFailedColdBoots();
  // (d) Sandboxes stranded in a transitional state (stopping/starting/
  // resuming) because a lifecycle command was lost — host-agent crash/restart
  // or a duplicate unit stealing it from the queue. The command reconciler
  // marks the COMMAND terminal but nothing transitions the row, so it sits
  // there forever (a sandbox was found stuck 'stopping' for a day). Converge
  // it against the guest's actual liveness.
  await reconcileStuckTransitions();
  // (e) archive/unarchive aren't ping-based (no running guest) so they're not
  // covered by (d). A lost stateUpdate, or a CP death mid-/start (unarchive cmd
  // done but 'starting' never set), or /start's 60s wait elapsing while a big
  // S3 unarchive finished later, strands the row in 'unarchiving'/'archiving'
  // forever. Drive from the terminal cmd. Verified case: kortix-class archive
  // pull > 60s → /start returns 500, row stuck 'unarchiving'.
  await reconcileStuckArchive();
  // (f) Drifted-tombstone / archive-state guard. Converges two drift classes that
  // a lost/raced host completion can mint (both observed on prod), so a drifted
  // row can never be picked up by auto-stop / edge auto-resume with wrong bytes:
  //   - deleted_at set + a live state  → 'deleted' (+ re-enqueue delete to purge
  //     host disk). A stop completion that raced a DELETE wrote 'stopped' onto the
  //     tombstone (now guarded at the write in hosts.ts too; this heals the backlog).
  //   - archive_s3_key set + 'failed-start' → 'archived'. A prior unarchive→start
  //     that failed leaves the box's only good copy in S3; 'archived' is what it
  //     functionally is, and a later /start re-unarchives from S3 (see sandboxes.ts).
  await reconcileDriftedTombstones();

  // 1.6) Seamless host drain. Cold-migrate STOPPED sandboxes off draining hosts
  // (no connected user → invisible; auto-resumes on the new host on next access).
  await reconcileDrainingHosts();

  // 1.7) Stuck-'migrating' reaper (FMEA G4): a CP death mid-migrate (or a host
  // lost while migrating) strands a row in 'migrating' forever — no other pass
  // covers it (the stuck-transition sweep deliberately excludes 'migrating').
  // After a deadline far longer than any real migration (240s refs-poll + 600s
  // fetch + starts ≈ 15 min ceiling), converge to 'stopped' — recoverable via
  // /start; the source bytes are intact (migrate Step 5 cleanup is success-only).
  // Keyed on migratingSince (stamped by the migrate atomic claim).
  const stuckMig = await db.execute(sql`
    UPDATE ${sandboxes} SET state = 'stopped'
     WHERE state = 'migrating' AND deleted_at IS NULL
       AND (metadata#>>'{migratingSince}') ~ '^[0-9]+$'
       AND (metadata#>>'{migratingSince}')::bigint < ${Math.floor(Date.now() / 1000) - 900}
    RETURNING id`);
  if ((stuckMig as any[]).length) console.warn(`[reconciler] swept ${(stuckMig as any[]).length} stuck 'migrating' row(s) → stopped (orphaned mid-migrate)`);

  // 1.5) Host-loss auto-failover. When a host has been state='lost' (i.e.
  // 5 min no heartbeat) for > HOST_LOST_GRACE_MS, the sandboxes on it can't
  // be recovered locally. Two paths:
  //   (a) backup_s3_key NOT NULL → schedule onto a fresh host, queue
  //       sandbox.restore_from_backup, flip state='restoring'. The user
  //       sees a brief blip but their data survives (up to the last
  //       sandbox.backup which is up to backup_interval_min stale).
  //   (b) no backup → flip to failed-start with a clear error message so
  //       the user/SDK can react. Release capacity. Detach volumes (the
  //       volume-stranded sweep further down handles the volume side).
  // Pool VMs are skipped — losing a warm-pool VM is fine, the pool refills.
  // The HOST_LOST_GRACE_MS bound (10 min) is intentionally longer than
  // the 5 min "mark host lost" threshold so a brief network blip doesn't
  // trigger a destructive failover.
  const HOST_LOST_GRACE_MS = 10 * 60 * 1000;
  // Refuse to restore from a backup older than this multiplier × the
  // sandbox's configured backup_interval_min. A stale backup means the
  // user's last N minutes of state are lost, AND the restore quietly
  // succeeds — that's silent data corruption. Default 1.5 = restore is
  // OK up to half-an-interval past schedule (covers normal queue latency
  // and one missed cycle); past that we flip to failed-start with a clear
  // message so the user/SDK can react.
  const BACKUP_STALE_MULTIPLIER = parseFloat(process.env.PT_BACKUP_STALE_MULTIPLIER ?? '1.5');
  const lostSbx = await db.execute(sql`
    SELECT s.id, s.host_id, s.template_id, s.cpu, s.ram_mb, s.disk_gb,
           s.gpus, s.region, s.org_id, s.backup_s3_key, s.vsock_cid,
           s.last_backup_at, s.backup_interval_min
      FROM ${sandboxes} s
      JOIN hosts h ON h.id = s.host_id
     WHERE s.state IN ('running', 'starting', 'resuming')
       AND s.deleted_at IS NULL
       AND s.org_id <> ${BUILDER_ORG_ID}
       AND h.state = 'lost'
       AND ${regionScope(sql`h.region`)}
       AND h.last_heartbeat < NOW() - (${HOST_LOST_GRACE_MS / 1000} || ' seconds')::INTERVAL
     LIMIT 50
  `);
  for (const row of (lostSbx as any[])) {
    const sbxId = row.id as string;
    const hasBackup = !!row.backup_s3_key;
    // Staleness gate: only fires when the sandbox is configured for periodic
    // backups (backup_interval_min > 0). One-shot backups (interval = 0, set
    // explicitly by the user) don't have a "staleness" concept — they were
    // taken once on purpose. last_backup_at is only written when the host-
    // agent reports the backup completed (hosts.ts:767), so it's a true
    // "last-good" timestamp rather than "last attempted".
    if (hasBackup && row.backup_interval_min && row.backup_interval_min > 0) {
      const intervalMs = (row.backup_interval_min as number) * 60_000;
      const lastBackup = row.last_backup_at ? new Date(row.last_backup_at as any).getTime() : 0;
      const ageMs = Date.now() - lastBackup;
      if (lastBackup === 0 || ageMs > intervalMs * BACKUP_STALE_MULTIPLIER) {
        // Re-check last_backup_at INSIDE the UPDATE so a concurrent
        // sandbox.backup completion (which writes last_backup_at = NOW())
        // can't be clobbered by this stale read. If a backup landed between
        // our SELECT and this UPDATE, the AND last_backup_at filter fails
        // and the row is left alone — the next cycle will see fresh data
        // and take the regular failover path.
        const upd = await db.execute(sql`
          UPDATE ${sandboxes}
             SET state = 'failed-start',
                 error_message = ${`backup too stale to restore (last completed ${lastBackup ? Math.floor(ageMs / 60_000) + ' min ago' : 'never'}, interval=${row.backup_interval_min} min)`},
                 deleted_at = NOW(),
                 stopped_at = NOW()
           WHERE id = ${sbxId}
             AND state IN ('running', 'starting', 'resuming')
             AND deleted_at IS NULL
             AND (
               last_backup_at IS NULL
               OR last_backup_at < NOW() - (${(intervalMs * BACKUP_STALE_MULTIPLIER) / 1000} || ' seconds')::INTERVAL
             )
           RETURNING id
        `);
        if (!(upd as any[]).length) continue; // concurrent backup landed; let next cycle decide
        await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
        const { recordHostEvent } = await import('./hostEvents');
        recordHostEvent({
          hostId: row.host_id,
          sandboxId: sbxId,
          kind: 'restore_stale_backup',
          severity: 'error',
          message: `refused failover: backup ${lastBackup ? Math.floor(ageMs / 60_000) + ' min stale' : 'never completed'}`,
          context: { ageMs, intervalMin: row.backup_interval_min, lastBackupAt: row.last_backup_at },
        });
        console.log(`[reconciler] auto-failover ${sbxId}: backup too stale (${Math.floor(ageMs / 60_000)} min, interval ${row.backup_interval_min} min) — flipped to failed-start`);
        continue;
      }
    }
    if (hasBackup) {
      // Try to schedule onto a fresh host (NOT the lost one). Skip if no
      // capacity — we'll try again next cycle.
      const { schedule } = await import('./scheduler');
      const sched = await schedule({
        cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
        // Keep the box IN its region — failover never crosses regions (S3 CAS +
        // host-local volumes are region-local, so a cross-region restore 404s).
        region: normalizeToPublicRegion(row.region) ?? undefined,
      });
      if (!sched) {
        console.warn(`[reconciler] auto-failover ${sbxId}: no capacity for restore_from_backup — will retry`);
        continue;
      }
      const { templates: tpl } = await import('./db/schema');
      const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
      if (!tplRow) {
        console.warn(`[reconciler] auto-failover ${sbxId}: template ${row.template_id} missing — skipping`);
        continue;
      }
      // Release the old host's capacity FIRST (it's never coming back).
      await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      await db.update(sandboxes).set({
        prevHostId: row.host_id,
        hostId: sched.hostId,
        vsockCid: sched.vsockCid,
        internalIp: null,
        state: 'restoring',
        errorMessage: null,
      }).where(eq(sandboxes.id, sbxId));
      await enqueueHostCommand({
        hostId: sched.hostId, sandboxId: sbxId, op: 'sandbox.restore_from_backup',
        payload: {
          sandboxId: sbxId, s3Key: row.backup_s3_key, vsockCid: sched.vsockCid,
          cpu: row.cpu, ramMb: row.ram_mb, gpus: row.gpus ?? 0,
          kernelPath: (tplRow as any).kernelPath,
        },
      });
      console.log(`[reconciler] auto-failover ${sbxId}: ${row.host_id} → ${sched.hostId} via S3 backup`);
    } else {
      await db.update(sandboxes).set({
        state: 'failed-start',
        errorMessage: 'host hardware unreachable > 10 min; no backup configured to restore',
        deletedAt: new Date(),
      }).where(eq(sandboxes.id, sbxId));
      await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      console.log(`[reconciler] auto-failover ${sbxId}: NO BACKUP — flipped to failed-start`);
    }
  }

  // 2) Phantom running — POOL VMs ONLY. We don't phantom-check user sandboxes here
  // because (a) the warmPool ping was producing false negatives under burst load
  // (TCP transient fail even against alive VMs), and (b) for user sandboxes the
  // truth-source is the host-agent's CH-process liveness, which propagates as a
  // 'failed-start' state via the command queue. User-visible reachability is
  // pinged at a slower cadence (every ~5th tick = ~50s) so the dashboard's
  // green badge isn't a lie when a guest kernel-panics or invm-agent dies —
  // users were getting "running" + 502 on every exec until manual delete.
  // Pool VMs are pinged every tick so warm-pool refills churn-free.
  const userPingTick = (phantomTickCounter++) % 5 === 0;
  // Skip sandboxes with an in-flight snapshot/backup/pause command — the
  // host pauses the guest VCPU for the duration (8 GiB kortix dumps clock
  // ~80 s), so invm-agent pings are GUARANTEED to fail in that window.
  // Without this exclusion the phantom counter ratchets to 3 mid-snapshot,
  // we deleted_at-flip the row, and the host-agent's next heartbeat reaps
  // CH with SIGKILL — surfacing as `snapshot: signal: killed`. Observed
  // in e2e flow 34 against the kortix fixture.
  const candidates = await db.execute(sql`
    SELECT s.id, s.internal_ip, s.host_id, s.cpu, s.ram_mb, s.disk_gb, s.gpus, s.org_id
      FROM ${sandboxes} s
     WHERE s.state = 'running'
       AND s.internal_ip IS NOT NULL
       AND s.deleted_at IS NULL
       -- Region scope: only ping guests on THIS CP's hosts. invm-agent dials the
       -- guest via the host's region-local proxy; a foreign-region CP can't reach
       -- it → false phantom-reap. Single-region → regionScope=true (no-op).
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND ( s.org_id = ${BUILDER_ORG_ID}
             ${userPingTick ? sql`OR s.started_at < NOW() - INTERVAL '60 seconds'` : sql`AND false`} )
       AND s.started_at IS NOT NULL
       AND s.started_at < NOW() - INTERVAL '30 seconds'
       -- Recent successful exec / file-op proves the guest is alive even when
       -- invm-agent is briefly unresponsive to a fresh ping (heavy CUDA init,
       -- multi-GB pip install, long-running ML inference). Without this the
       -- phantom counter ratchets to 3 while torch.cuda is busy loading
       -- cuBLAS/cuDNN, and we reap a perfectly healthy GPU sandbox.
       AND ( s.last_activity_at IS NULL
             OR s.last_activity_at < NOW() - INTERVAL '90 seconds' )
       AND NOT EXISTS (
         SELECT 1 FROM ${hostCommands} hc
          WHERE hc.sandbox_id = s.id
            AND hc.status IN ('pending','in_progress')
            AND hc.op IN ('sandbox.snapshot','sandbox.backup','sandbox.pause','template.snapshot')
       )
     ORDER BY s.started_at ASC NULLS FIRST
     LIMIT 400
  `);
  const rows = candidates as any[];
  const CONCURRENCY = 32;
  const results: PingResult[] = new Array(rows.length);
  for (let i = 0; i < rows.length; i += CONCURRENCY) {
    const batch = rows.slice(i, i + CONCURRENCY);
    // 5 s ping window — generous enough that heavy GPU init (CUDA context
    // creation, cudnn cache warmup), large dlopens, fsync-heavy installs,
    // or in-VM short stalls don't trip a phantom miss. The 3-miss threshold
    // below + 50 s userPingTick cadence still gives a hung-guest a ceiling
    // of ~2.5–3 min before reaping, which is the right SLA.
    // In-flight exec means user is actively driving the guest right now —
    // even if ping times out (CUDA loading cuBLAS, ML inference, big pip
    // install holding vsock), the sandbox is provably alive. Short-circuit
    // those without spending a vsock round-trip.
    const r = await Promise.all(batch.map(row =>
      hasInFlightExec(row.id)
        ? Promise.resolve<PingResult>('alive')
        : pingInvm(row.id, 5000).catch(() => 'host-unreachable' as PingResult)
    ));
    for (let j = 0; j < r.length; j++) results[i + j] = r[j];
  }
  // Per-host tally: if a host's pings are ALL coming back as host-unreachable,
  // that's a CP→host connectivity problem (firewall, TLS rotation, mTLS cert
  // gap, network blip) — not a guest-side failure. We log it loudly so ops
  // sees it, but we do NOT reap any sandbox on that host.
  const hostStats = new Map<string, { unreach: number; dead: number; total: number }>();
  for (let i = 0; i < rows.length; i++) {
    const h = rows[i].host_id as string | null;
    if (!h) continue;
    const s = hostStats.get(h) ?? { unreach: 0, dead: 0, total: 0 };
    s.total++;
    if (results[i] === 'host-unreachable') s.unreach++;
    if (results[i] === 'guest-dead') s.dead++;
    hostStats.set(h, s);
  }
  // Mass-guest-dead circuit breaker. When EVERY pinged candidate on a host
  // (≥3 of them) comes back 'guest-dead' in the same cycle, the far more
  // likely explanation is a broken CP→guest path (proxy misroute, vsock-proxy
  // cert/auth gap, host-side jail relocation) than 3+ guests dying in the
  // same 10 s window — verified incident 2026-06-11: a misrouted ping path
  // returned ENOENT/'guest-dead' for every sandbox and the reaper destroyed
  // 12 healthy VMs. Suppress reaping for that host and emit a host_event so
  // ops sees it. Escape hatch: if the all-dead condition PERSISTS ~5 min
  // (30 cycles) the verdict is almost certainly real (host up, host-agent
  // answering, guests consistently gone) — resume reaping so genuinely dead
  // fleets still converge. Counter resets the moment any guest answers.
  const suppressDead = new Set<string>();
  for (const [hostId, s] of hostStats) {
    if (s.total >= 3 && s.unreach === s.total) {
      console.log(`[reconciler] host ${hostId}: ${s.unreach}/${s.total} pings host-unreachable — CP→host comms broken, suppressing reaps on this host`);
    }
    if (s.total >= 3 && s.dead === s.total) {
      const streak = (hostAllDeadStreak.get(hostId) ?? 0) + 1;
      hostAllDeadStreak.set(hostId, streak);
      if (streak <= 30) {
        suppressDead.add(hostId);
        console.warn(`[reconciler] host ${hostId}: ${s.dead}/${s.total} pings guest-dead in one cycle — likely CP→guest path failure, suppressing reaps (streak ${streak}/30)`);
        const { recordHostEvent } = await import('./hostEvents');
        recordHostEvent({
          hostId,
          kind: 'mass_guest_dead',
          severity: 'error',
          message: `all ${s.dead} pinged sandboxes returned guest-dead in one cycle — reaps suppressed; check CP→guest vsock path`,
          context: { dead: s.dead, total: s.total, streak },
          dedupeWithinMinutes: 60,
        });
      } else {
        console.warn(`[reconciler] host ${hostId}: all-guest-dead persisted ${streak} cycles — treating as real, reaping resumes`);
      }
    } else {
      hostAllDeadStreak.delete(hostId);
    }
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const id: string = row.id;
    const r = results[i];
    if (r === 'alive') { phantomMisses.delete(id); continue; }
    // 'host-unreachable': CP can't talk to the host-agent. No truth-source about
    // the guest — must not reap. Leave the miss counter as-is so a transient
    // blip doesn't reset progress against a genuinely hung guest.
    if (r === 'host-unreachable') continue;
    // Circuit breaker tripped for this host — don't even count the miss;
    // a path-level failure says nothing about the individual guest.
    if (row.host_id && suppressDead.has(row.host_id)) continue;
    // 'guest-dead': host-agent reached, vsock socket missing or guest didn't
    // reply. This IS a guest-side failure; count toward reaping.
    const misses = (phantomMisses.get(id) ?? 0) + 1;
    phantomMisses.set(id, misses);
    if (misses >= 3) {
      // NO deleted_at here — same rule the heartbeat phantom reaper
      // (hosts.ts) already follows: leave a VISIBLE failed-start tombstone.
      // GET /v1/sandboxes and the dashboard filter deleted_at IS NULL, so
      // stamping deleted_at made wrongly-reaped sandboxes vanish without a
      // trace (verified incident 2026-06-11, 12 healthy VMs). The
      // failed-start TTL purge below ages tombstones out via
      // COALESCE(deleted_at, stopped_at). state='running' guard: a
      // concurrent /stop may have transitioned the row between the ping
      // and this write — don't clobber it back to failed-start.
      await db.execute(sql`
        UPDATE ${sandboxes}
           SET state = 'failed-start',
               error_message = 'reconcile: invm-agent unreachable',
               stopped_at = NOW()
         WHERE id = ${id} AND deleted_at IS NULL AND state = 'running'
      `);
      if (row.host_id) {
        await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
        const { recordHostEvent } = await import('./hostEvents');
        recordHostEvent({
          hostId: row.host_id,
          sandboxId: id,
          kind: 'invm_unreachable',
          severity: 'error',
          message: `invm-agent didn't respond after 3 consecutive pings — sandbox marked failed-start`,
          context: { internalIp: row.internal_ip, misses },
        });
      }
      phantomMisses.delete(id);
      console.log(`[reconciler] phantom running → failed-start: ${id} (${row.internal_ip})`);
    }
  }

  // 3) Orphan host_commands: pending >10min and sandbox already deleted.
  const orphans = await db.execute(sql`
    UPDATE ${hostCommands} hc
       SET status = 'failed',
           error_message = 'reconcile: orphan (target sandbox deleted)',
           finished_at = NOW()
      FROM ${sandboxes} s
     WHERE hc.sandbox_id = s.id
       AND hc.status = 'pending'
       AND hc.created_at < NOW() - (${ORPHAN_CMD_AGE_MS / 1000} || ' seconds')::INTERVAL
       AND s.deleted_at IS NOT NULL
     RETURNING hc.id
  `);
  for (const row of (orphans as any[])) {
    console.log(`[reconciler] orphan cmd → failed: ${row.id}`);
  }

  // 3.1) Stuck `in_progress` host_commands. The host-agent picks a command,
  // sets status='in_progress' + picked_at, then crashes / restarts before
  // posting completion. Without a reaper these stay non-terminal forever.
  // Per-cmd visibility timeout (apps/api/src/hostCommandPolicy.ts) lets
  // interactive ops (sandbox.exec → 60s) fail-loud at minute 1 instead of
  // waiting the global 30-min default. Re-enqueue if attempts < max_attempts
  // (transient agent-crash retries); else mark failed.
  const stuckRetry = await db.execute(sql`
    UPDATE ${hostCommands}
       SET status     = 'pending',
           picked_at  = NULL,
           attempts   = attempts + 1
     WHERE status = 'in_progress'
       AND COALESCE(picked_at, created_at) < NOW() - (visibility_timeout_s || ' seconds')::INTERVAL
       AND attempts + 1 < max_attempts
     RETURNING id
  `);
  if ((stuckRetry as any[]).length) {
    console.log(`[reconciler] re-enqueued ${(stuckRetry as any[]).length} stuck in_progress commands for retry`);
  }
  const stuckCmds = await db.execute(sql`
    UPDATE ${hostCommands}
       SET status        = 'failed',
           error_message = COALESCE(error_message, '') || ' [reconcile: in_progress past visibility_timeout, host-agent crash?]',
           finished_at   = NOW(),
           attempts      = attempts + 1
     WHERE status = 'in_progress'
       AND COALESCE(picked_at, created_at) < NOW() - (visibility_timeout_s || ' seconds')::INTERVAL
     RETURNING id, op, sandbox_id
  `);
  if ((stuckCmds as any[]).length) {
    console.log(`[reconciler] reaped ${(stuckCmds as any[]).length} stuck in_progress commands (max_attempts exhausted)`);
  }

  // (sandbox-state ⇆ cmd-status reconciliation lives in cycle's §1 — see
  // reconcileProvisioningRows / reconcileSnapshotBuilderRows below.)

  // 3.15) WEDGE GUARD: terminalize templates stuck in state='building' whose
  // build is no longer live. The template-state transition (building → ready/
  // failed) lives ONLY in the /commands/complete handler (hosts.ts). When a
  // template.build_* command goes terminal WITHOUT that handler running — the
  // stuck-in_progress reaper above (3.1) marks the host_command 'failed' on
  // visibility-timeout, or a duplicate/late completion is dropped as a no-op —
  // NOTHING flips the templates row. It polls 'building' forever: verified live
  // 2026-07-22, host_commands 'failed' at 04:42 while templates.state stayed
  // 'building' 8.5 h later, so Kortix polled a ppwarm build that would never
  // resolve and the session never got a sandbox.
  //
  // Fire causally, not purely on time: a template is wedged iff it has been
  // building past a grace floor AND has NO live (pending/in_progress) build
  // command referencing it. The grace (45 min) sits above the build op's
  // visibility_timeout (1800s = 30 min default, hostCommandPolicy.ts) so the
  // command has always had its chance to go terminal + the 3.1 reaper to fire
  // first — this is the BACKSTOP, the primary path is the host reporting the
  // failure through /commands/complete. created_at is the build-start clock:
  // the row is inserted state='building' at enqueue and leaves 'building' the
  // instant it reaches ready/failed, so a stale created_at can never re-fire.
  // Scoped UPDATE + host_event mirrors the other reaper steps; ne(deprecated)
  // guards a mid-build DELETE. build_logs preserves any partial logs.
  const wedgedTpls = await db.execute(sql`
    UPDATE templates t
       SET state = 'failed',
           build_logs = COALESCE(NULLIF(t.build_logs, ''), '')
             || E'\n[reconcile] build wedged in state=building > 45 min with no live build command — terminalized to failed so callers stop polling forever (see host_commands for the underlying failure).'
     WHERE t.state = 'building'
       AND t.created_at < NOW() - INTERVAL '45 minutes'
       -- Region scope: only reap templates whose build host is on THIS CP's
       -- hosts (or that were already un-pinned). A foreign-region CP must not
       -- terminalize another region's in-flight build. Single-region → no-op.
       AND (t.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = t.host_id AND ${regionScope(sql`rh.region`)}))
       -- No live build command => the build is provably not running anymore.
       AND NOT EXISTS (
         SELECT 1 FROM ${hostCommands} hc
          WHERE hc.op LIKE 'template.build_%'
            AND hc.payload->>'templateId' = t.id
            AND hc.status IN ('pending', 'in_progress')
       )
    RETURNING t.id, t.host_id, t.org_id, t.name
  `);
  if ((wedgedTpls as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    for (const r of (wedgedTpls as any[])) {
      console.warn(`[reconciler] template ${r.id} (${r.name}) wedged in 'building' > 45 min with no live build cmd → failed`);
      if (r.host_id) {
        recordHostEvent({
          hostId: r.host_id,
          kind: 'template_build_wedged',
          severity: 'error',
          message: `template ${r.name} stuck 'building' > 45 min with no live build command — terminalized to failed`,
          context: { templateId: r.id, orgId: r.org_id, name: r.name },
          dedupeWithinMinutes: 60,
        });
      }
      // Notify the owning org (parity with the /commands/complete build result)
      // so an SDK subscribed to template lifecycle sees the failure and retries/
      // falls back instead of polling a build that will never resolve.
      try {
        const { fireWebhook } = await import('./webhookEmitter');
        if (r.org_id) fireWebhook(r.org_id, 'template.state_updated', {
          template_id: r.id, state: 'failed', reason: 'build_wedged',
        });
      } catch {}
    }
  }

  // 3.2) Reap orphan host_commands: sandbox row got hard-deleted (legacy
  // data path). The DB integrity migration scrubbed existing ones; this
  // catches future drift so the count stays at 0 instead of growing.
  // pg_stat_statements showed this query as the #1 by total exec time
  // (56 ms × every 10 s cycle = 5 % of one core burned). Two fixes:
  //   (a) Only check commands created in the last 7 days (older ones
  //       were validated by a prior sweep and host_commands TTL purges
  //       finalised ones at >7 d anyway).
  //   (b) Only run every 30th cycle (~5 min). Ghost commands are a
  //       legacy-drift safety net, not a hot path.
  if ((phantomTickCounter % 30) === 0) {
    const ghosts = await db.execute(sql`
      DELETE FROM ${hostCommands} c
       WHERE c.sandbox_id IS NOT NULL
         AND c.created_at > NOW() - INTERVAL '7 days'
         AND NOT EXISTS (SELECT 1 FROM ${sandboxes} s WHERE s.id = c.sandbox_id)
       RETURNING c.id
    `);
    if ((ghosts as any[]).length) {
      console.log(`[reconciler] deleted ${(ghosts as any[]).length} ghost host_commands`);
    }
  }

  // 3.3) Sweep orphan pending volumes — a POST /v1/volumes that crashed
  // mid-create (CP killed, network drop) leaves a row in state='pending'
  // with no path forward. The HTTP handler's defensive HARD-DELETE catches
  // the common cases; this is the safety net for the rest. 5 min grace
  // gives in-flight creates plenty of room (timeout is 30s).
  const orphanVols = await db.execute(sql`
    DELETE FROM ${volumes}
     WHERE state = 'pending'
       AND created_at < NOW() - INTERVAL '5 minutes'
     RETURNING id
  `);
  if ((orphanVols as any[]).length) {
    console.log(`[reconciler] swept ${(orphanVols as any[]).length} orphan pending volumes`);
  }

  // 3.4) Detach volumes whose attached-to sandbox is dead (deleted /
  // failed-start). hosts.ts's complete handler should do this on the
  // state transition, but if a CH-died sandbox skipped that path (e.g. the
  // synthetic-death notification raced or got dropped) the volume gets
  // stranded in state=attached, attachedTo=<dead sbx> — un-deletable,
  // un-re-attachable. Reconcile every cycle so it self-heals within 10s.
  const strandedVols = await db.execute(sql`
    UPDATE ${volumes} v
       SET attached_to = NULL,
           state = 'available',
           attached_device_path = NULL,
           attached_at = NULL
      FROM ${sandboxes} s
     WHERE v.attached_to = s.id
       AND v.state = 'attached'
       AND (s.deleted_at IS NOT NULL OR s.state IN ('deleted', 'failed-start'))
     RETURNING v.id
  `);
  if ((strandedVols as any[]).length) {
    console.log(`[reconciler] freed ${(strandedVols as any[]).length} stranded volumes`);
  }

  // 3.4b) Detach volumes whose attached sandbox MOVED to a different host. v1
  // volumes are host-local and don't follow a sandbox across hosts (no
  // volume.transfer in the host-agent). The /migrate + cross-host /resume paths
  // now refuse up front (migration.ts), but the S3-reconstitution paths —
  // archived unarchive on a new host, /restore-from-backup, host-loss
  // auto-failover, restore-retry — re-place the sandbox on a fresh host and
  // leave the volume row state='attached' pointing at a sandbox that's no
  // longer co-located: falsely "in use", un-reattachable, and its data sitting
  // on the old host_id (gone, if that host was lost). This single sweep catches
  // every such path: detach it (data stays on its host_id where reachable) and
  // surface a volume_stranded event so the user knows the sandbox lost its
  // volume. Fires within 10s of any cross-host re-placement.
  const movedVols = await db.execute(sql`
    UPDATE ${volumes} v
       SET attached_to = NULL, state = 'available',
           attached_device_path = NULL, attached_at = NULL
      FROM ${sandboxes} s
     WHERE v.attached_to = s.id
       AND v.state = 'attached'
       AND v.deleted_at IS NULL
       AND s.deleted_at IS NULL
       AND s.host_id IS NOT NULL
       AND s.host_id IS DISTINCT FROM v.host_id
     RETURNING v.id, v.host_id AS vol_host, s.id AS sandbox_id, s.host_id AS sbx_host
  `);
  if ((movedVols as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    for (const r of (movedVols as any[])) {
      recordHostEvent({
        hostId: (r.vol_host ?? r.sbx_host) as string,
        sandboxId: r.sandbox_id as string,
        kind: 'volume_stranded',
        severity: 'error',
        message: `volume ${r.id} detached: sandbox moved to host ${r.sbx_host} but v1 volumes are host-local — data remains on ${r.vol_host}`,
        context: { volumeId: r.id, volumeHost: r.vol_host, sandboxHost: r.sbx_host },
        dedupeWithinMinutes: 60,
      });
    }
    console.log(`[reconciler] detached ${(movedVols as any[]).length} cross-host-stranded volume(s)`);
  }

  // 3.45 + 3.46) TTL sweeps — gated to every 30th cycle (~5 min).
  // The retention windows are 7 days / 30 days, so a 5-min lag is
  // irrelevant. Before the gate, each TTL DELETE was running every
  // 10s and burning ~45 ms on a 67k-row scan even when 0 rows were
  // eligible (pg_stat_statements showed it as a top-3 hot query).
  // Pairs with the same pattern already used for the ghost-cmd sweep.
  if ((phantomTickCounter % 30) === 0) {
    // host_commands: drop done/failed > 7 days. audit_events keeps the
    // longer log (org rows: per-org caps below; platform rows: indefinitely);
    // this table is just the queue.
    const reapedCmds = await db.execute(sql`
      DELETE FROM ${hostCommands}
       WHERE status IN ('done', 'failed')
         AND COALESCE(finished_at, created_at) < NOW() - INTERVAL '7 days'
       RETURNING id
    `);
    if ((reapedCmds as any[]).length > 100) {
      console.log(`[reconciler] purged ${(reapedCmds as any[]).length} old host_commands (>7d)`);
    }

    // audit_events retention — PER-ORG caps. Trim each org to its most-recent
    // auditMaxRows AND drop rows older than auditMaxAgeDays, both resolved via
    // orgLimits() (default → tier → org override); admin-editable, no deploy.
    // ORG-SCOPED rows only (org_id NOT NULL): platform forensics — admin.access.*,
    // config.*, admin.impersonation_*, admin.user_*, org-less rows — stay exempt
    // (SECURITY.md leans on them). auth.admin_token_used carries the admin org id
    // so exclude it by action too. Candidate orgs = those over the SMALLEST cap
    // anywhere (default or any override) so a lowered per-org cap is never missed;
    // each is then trimmed to its exact resolved limits. Per-org DELETE is batched
    // (LIMIT) so a big backlog drains over subsequent ~5-min ticks without blowing
    // the 30s statement_timeout. Rides audit_org_time_idx.
    try {
      const ov = cfgJson<Record<string, any>>(K.ORG_OVERRIDES) || {};
      const ovNums = (k: string) => Object.values(ov).map((e: any) => Number(e?.[k])).filter((n) => Number.isFinite(n) && n > 0);
      const minRows = Math.max(1, Math.min(cfgNumber(K.AUDIT_MAX_ROWS), ...ovNums('auditMaxRows')));
      const minAge  = Math.max(1, Math.min(cfgNumber(K.AUDIT_MAX_AGE_DAYS), ...ovNums('auditMaxAgeDays')));
      const heavy = await db.execute(sql`
        SELECT org_id FROM ${auditEvents}
         WHERE org_id IS NOT NULL AND action <> 'auth.admin_token_used'
         GROUP BY org_id
        HAVING count(*) > ${minRows}
            OR min(created_at) < NOW() - make_interval(days => ${minAge})
      `);
      let auditReaped = 0;
      for (const row of heavy as any[]) {
        const lim = orgLimits(row.org_id);
        const reaped = await db.execute(sql`
          DELETE FROM ${auditEvents}
           WHERE id IN (
             SELECT id FROM (
               SELECT id, created_at,
                      row_number() OVER (ORDER BY created_at DESC) AS rn
                 FROM ${auditEvents}
                WHERE org_id = ${row.org_id} AND action <> 'auth.admin_token_used'
             ) t
             WHERE t.rn > ${lim.auditMaxRows}
                OR t.created_at < NOW() - make_interval(days => ${lim.auditMaxAgeDays})
             LIMIT 20000
           )
           RETURNING id
        `);
        auditReaped += (reaped as any[]).length;
      }
      if (auditReaped > 100) {
        console.log(`[reconciler] purged ${auditReaped} audit_events across ${(heavy as any[]).length} org(s) (per-org rows/age caps)`);
      }
    } catch (e: any) {
      console.warn(`[reconciler] audit retention err: ${e?.message ?? e}`);
    }

    // sandboxes: hard-delete rows soft-deleted > 30 days. billing_events
    // keeps the per-sandbox usage row independently. Capture S3 keys before
    // DELETE so we can reap the corresponding archive/backup objects — once
    // the row is gone we have no way to find them, and S3 doesn't reap
    // anything on its own.
    const reapedSbxs = await db.execute(sql`
      DELETE FROM ${sandboxes}
       WHERE deleted_at IS NOT NULL
         AND deleted_at < NOW() - INTERVAL '30 days'
       RETURNING id,
                 archive_s3_key, backup_s3_key,
                 snap_refs_rootfs_key, snap_refs_mem_key, snap_refs_sidecar_key
    `);
    if ((reapedSbxs as any[]).length > 100) {
      console.log(`[reconciler] purged ${(reapedSbxs as any[]).length} soft-deleted sandboxes (>30d)`);
    }
    const s3Keys: string[] = [];
    for (const r of (reapedSbxs as any[])) {
      if (r.archive_s3_key) s3Keys.push(r.archive_s3_key as string);
      if (r.backup_s3_key)  s3Keys.push(r.backup_s3_key as string);
      // Cross-host fast-resume snap pointers. The MANIFESTS are
      // per-sandbox and orphan immediately when the sandbox row is
      // hard-deleted. The CHUNKS they reference are shared across
      // sandboxes (CAS keyed by content hash), so deleting them here
      // would silently break other sandboxes' snap restores — that's
      // why we only reap the manifests + sidecar. Chunk-level GC is
      // a separate sweeper (refcount walk) — out of scope for the
      // per-sandbox reaper below.
      if (r.snap_refs_rootfs_key)  s3Keys.push(r.snap_refs_rootfs_key  as string);
      if (r.snap_refs_mem_key)     s3Keys.push(r.snap_refs_mem_key     as string);
      if (r.snap_refs_sidecar_key) s3Keys.push(r.snap_refs_sidecar_key as string);
    }
    if (s3Keys.length) void reapS3Keys(s3Keys);

    // failed-start: a tighter TTL on terminal-failure rows. The general 30 d
    // sweep above still applies, but failed-start rows have no UX value past
    // a day (the user's SDK has reacted long before), and at scale they
    // accumulate in admin views + GET /v1/sandboxes responses. Tunable via
    // PT_FAILED_START_TTL_HOURS (default 24).
    const failedStartTTL = Math.max(1, parseInt(process.env.PT_FAILED_START_TTL_HOURS ?? '24'));
    // COALESCE(deleted_at, stopped_at): reaper-minted tombstones (ping +
    // heartbeat phantom reapers) deliberately leave deleted_at NULL so the
    // row stays visible — they age out here via the stopped_at the reap
    // stamped. created_at backstop for legacy rows with neither.
    const reapedFailedStart = await db.execute(sql`
      DELETE FROM ${sandboxes}
       WHERE state = 'failed-start'
         AND COALESCE(deleted_at, stopped_at, created_at) < NOW() - (${failedStartTTL} || ' hours')::INTERVAL
       RETURNING id
    `);
    if ((reapedFailedStart as any[]).length > 0) {
      console.log(`[reconciler] purged ${(reapedFailedStart as any[]).length} failed-start rows (>${failedStartTTL}h)`);
    }

    // templates: hard-delete rows in state='deprecated' once zero sandboxes
    // (live OR soft-deleted) reference them. By the time the sandbox purge
    // above has drained, mock/inline/old-version templates have no FK refs
    // left and can be dropped — keeping them around is just admin-view
    // clutter and confusing for operators picking a template. On-disk
    // rootfs.ext4 files stay until an operator runs the cleanup script;
    // we don't auto-rm them from a reconciler because the wrong delete is
    // unrecoverable.
    const reapedTpls = await db.execute(sql`
      DELETE FROM templates t
       WHERE t.state = 'deprecated'
         AND NOT EXISTS (SELECT 1 FROM ${sandboxes} s WHERE s.template_id = t.id)
       RETURNING id
    `);
    if ((reapedTpls as any[]).length > 0) {
      console.log(`[reconciler] purged ${(reapedTpls as any[]).length} deprecated templates (0 sandbox refs)`);
    }
  }

  // 3.5) Auto-lifecycle enforcement.
  //   auto_stop_minutes:   running, no activity for N min  →  queue sandbox.stop
  //   idle hard cap (7d):  running, no activity for 7 days →  queue sandbox.stop
  //   auto_archive_days:   stopped for N days              →  queue sandbox.archive
  //   auto_delete_days:    archived for N days             →  set deleted_at
  // 0 disables a given step. Auto-stop + hard-cap live in enforceIdleStop()
  // (extracted so the exact idle-clock predicates are fence-testable — this is
  // where a subtle started_at/last_activity_at COALESCE nuance let idle boxes
  // run for weeks; see the function).
  await enforceIdleStop();

  const archRows = await db.execute(sql`
    UPDATE ${sandboxes}
       SET state = 'archiving'
     WHERE state = 'stopped'
       AND deleted_at IS NULL
       AND auto_archive_days > 0
       AND COALESCE(stopped_at, created_at) < NOW() - (auto_archive_days || ' days')::INTERVAL
     RETURNING id, host_id
  `);
  for (const row of (archRows as any[])) {
    if (!row.host_id) continue;
    await enqueueHostCommand({
      hostId: row.host_id, sandboxId: row.id, op: 'sandbox.archive',
      payload: { sandboxId: row.id },
    });
    console.log(`[reconciler] auto-archive: ${row.id}`);
  }

  const delRows = await db.execute(sql`
    UPDATE ${sandboxes}
       SET deleted_at = NOW(), state = 'deleted'
     WHERE state = 'archived'
       AND deleted_at IS NULL
       AND auto_delete_days > 0
       AND COALESCE(stopped_at, created_at) < NOW() - (auto_delete_days || ' days')::INTERVAL
     RETURNING id, host_id
  `);
  for (const row of (delRows as any[])) {
    // Always tell the host to purge this sandbox's on-disk homes (vms/<id> +
    // snapshots/<id>). Before this, auto-delete only stamped the DB row — the
    // host never got a sandbox.delete, so a large stateful stop-snap or any
    // explicit snapshot blob leaked on host disk forever (root cause of the
    // ~226 GB orphan-snapshot pileup on prod .121). Idempotent + host-side
    // RemoveAll is ID-scoped, so re-enqueue on a redelivered cycle is safe.
    if (row.host_id) {
      await enqueueHostCommand({
        hostId: row.host_id, sandboxId: row.id, op: 'sandbox.delete',
        payload: { sandboxId: row.id },
      }).catch(() => {});
    }
    console.log(`[reconciler] auto-delete: ${row.id}`);
  }

  // 3.52) Negative-balance reaper (billing enforcement). Orgs whose prepaid
  // balance has been below zero longer than the grace window get their running
  // sandboxes STOPPED — never deleted: disk is kept, and /start works again
  // the moment the balance recovers (the spend gate 402s until then). Grace
  // exists because debits land on the 60s sampler cadence — a box legitimately
  // runs a little past $0 before its debit posts. Internal orgs, pool VMs, and
  // the builder org are exempt; the allowlist scopes pilot rollouts. Same
  // stop mechanics as auto-stop above (UPDATE → 'stopping' + sandbox.stop).
  // try/catch so a reaper failure (bad allowlist value, missing column on a
  // drifted env) can never starve the later cycle steps — 3.55 disk-pressure
  // and step 4 capacity self-heal run every cycle no matter what.
  try { await reapNegativeBalances(); }
  catch (e: any) { console.warn(`[reconciler] negative-balance reap err: ${e.message}`); }

  // 3.55) In-VM disk pressure. host-agent polls each running sandbox's
  // statfs("/") every ~30 s and ships it in heartbeat as sandboxDiskStats[].
  // We persist that onto sandboxes.metadata.vmDisk (see hosts.ts heartbeat
  // handler). Here we read it back and emit graduated events.
  //
  // This closes the gap that wedged the kortix-computer Suna flow today:
  // /tmp leaked bun-PTY .so files to 100% rootfs → opencode SQLite hit
  // ENOSPC → 500 on every endpoint → kortix-master proxy stuck "starting"
  // → admin saw a green "running" badge for hours. With this step the
  // operator sees vm_disk_pressure in the events tab before the cascade.
  const vmWarnPct = parseInt(process.env.PT_VM_DISK_WARN_PCT ?? '85');
  const vmCritPct = parseInt(process.env.PT_VM_DISK_CRIT_PCT ?? '95');
  const vmPressureRows = await db.execute(sql`
    SELECT id, host_id,
           (metadata->'vmDisk'->>'usedPct')::int    AS used_pct,
           (metadata->'vmDisk'->>'availBytes')::bigint AS avail_bytes
      FROM ${sandboxes}
     WHERE state = 'running'
       AND deleted_at IS NULL
       AND (metadata->'vmDisk'->>'usedPct')::int >= ${vmWarnPct}
       -- Region scope: the critical-band self-heal dials freeTempSpaceInvm on the
       -- guest (region-local); a foreign CP can't reach it. Single-region → no-op.
       AND (host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = host_id AND ${regionScope(sql`rh.region`)}))
     LIMIT 100
  `);
  if ((vmPressureRows as any[]).length) {
    const { recordHostEvent } = await import('./hostEvents');
    const { freeTempSpaceInvm } = await import('./invmAgent');
    for (const r of (vmPressureRows as any[])) {
      const used = r.used_pct as number;
      const critical = used >= vmCritPct;
      // dedupeWithinMinutes=60: each band only emits once per hour per
      // sandbox so a long-stuck guest doesn't bury the events feed.
      recordHostEvent({
        hostId: r.host_id,
        sandboxId: r.id,
        kind: 'vm_disk_pressure',
        severity: critical ? 'error' : 'warn',
        message: `in-VM rootfs ${used}% used${critical ? ' (critical)' : ''}`,
        context: { usedPct: used, availBytes: r.avail_bytes, threshold: critical ? vmCritPct : vmWarnPct },
        dedupeWithinMinutes: 60,
      });
      // Self-heal at critical only. Rate-limited by the same dedup logic
      // on vm_disk_freed: we don't fire free_temp_space more than once per
      // hour per sandbox, so a permanently-leaking service doesn't get
      // its /tmp wiped every 10 s.
      if (critical) {
        const recent = await db.execute(sql`
          SELECT 1 FROM host_events
           WHERE sandbox_id = ${r.id} AND kind = 'vm_disk_freed'
             AND ts > NOW() - INTERVAL '1 hour' LIMIT 1
        `);
        if (!(recent as any[]).length) {
          try {
            const res = await freeTempSpaceInvm(r.id);
            const freed = res?.freed_bytes ?? 0;
            recordHostEvent({
              hostId: r.host_id,
              sandboxId: r.id,
              kind: 'vm_disk_freed',
              severity: 'info',
              message: `self-heal freed ${(freed / (1024 * 1024)).toFixed(1)} MiB`,
              context: { freedBytes: freed, usedPctBefore: used },
            });
          } catch (e: any) {
            console.warn(`[reconciler] free_temp_space failed for ${r.id}: ${e?.message ?? e}`);
          }
        }
      }
    }
  }

  // 3.6) Disk-pressure emergency archive. When a host's filesystem fills
  // past PT_HOST_DISK_PRESSURE_PCT (default 85), force-archive its oldest
  // stopped sandbox to free local jail-dir bytes. Rate-limited to one per
  // reconciler cycle per host so we don't tar-storm IO. Acts as a safety
  // net for ops that don't set auto_archive_days; the primary lifecycle
  // path stays time-based.
  const pressureThreshold = parseFloat(process.env.PT_HOST_DISK_PRESSURE_PCT ?? '85') / 100;
  const pressureRows = await db.execute(sql`
    WITH stressed AS (
      SELECT id,
             (metadata->'diskUsage'->>'fsTotalBytes')::bigint AS total,
             (metadata->'diskUsage'->>'fsAvailBytes')::bigint AS avail
        FROM ${hosts}
       WHERE state = 'ready'
         AND extract(epoch from now() - last_heartbeat) < 60
         AND (metadata->'diskUsage'->>'fsTotalBytes') IS NOT NULL
         AND ${regionScope(sql`region`)}
    )
    SELECT id FROM stressed
     WHERE total > 0
       AND (total::float - avail::float) / total::float >= ${pressureThreshold}
  `);
  for (const h of (pressureRows as any[])) {
    // Backpressure (2026-07-21 archive-storm): don't queue another archive on a
    // host that already has some in flight. Without this, a slow/failing S3
    // upload lets the 10s cadence stack dozens of concurrent archives → NIC
    // saturation → every upload deadlines → disk never frees → more archives.
    // The host-agent now caps archive CONCURRENCY too; this caps what we QUEUE.
    const inflight = (await db.execute(sql`
      SELECT count(*)::int AS n FROM ${sandboxes}
       WHERE host_id = ${h.id} AND state = 'archiving' AND deleted_at IS NULL
    `) as any[])[0].n as number;
    if (inflight >= 2) continue;
    // One oldest stopped sandbox per pressured host per cycle. Skips pool
    // sandboxes (they're managed by the warm-pool maintenance loop).
    const victim = await db.execute(sql`
      UPDATE ${sandboxes}
         SET state = 'archiving'
       WHERE id = (
         SELECT id FROM ${sandboxes}
          WHERE host_id = ${h.id}
            AND deleted_at IS NULL
            AND state = 'stopped'
            AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
          ORDER BY stopped_at NULLS FIRST, created_at
          LIMIT 1
       )
       RETURNING id, host_id
    `);
    const victRow = (victim as any[])[0];
    if (victRow) {
      await enqueueHostCommand({
        hostId: victRow.host_id, sandboxId: victRow.id, op: 'sandbox.archive',
        payload: { sandboxId: victRow.id },
      });
      console.warn(`[reconciler] disk-pressure: archived ${victRow.id} on host ${h.id} (>=${pressureThreshold * 100}% full)`);
      const { recordHostEvent } = await import('./hostEvents');
      recordHostEvent({
        hostId: h.id,
        sandboxId: victRow.id,
        kind: 'disk_pressure_archive',
        severity: 'warn',
        message: `host fs ≥ ${pressureThreshold * 100}% full — force-archived oldest stopped sandbox`,
        context: { threshold: pressureThreshold },
      });
    }
  }

  // 3.7) host_events retention purge. Bounded — at 10k events/day × 7 days
  // we're talking ~70k rows / 14 MB max, but a long-running deploy with
  // chatty hosts could push higher. Keep the table from growing unbounded.
  const retentionDays = parseInt(process.env.PT_HOST_EVENTS_RETENTION_DAYS ?? '7');
  if (retentionDays > 0) {
    await db.execute(sql`
      DELETE FROM host_events WHERE ts < NOW() - (${retentionDays} || ' days')::interval
    `);
  }

  // 3.8) Health-based auto-drain. When a host has had more than
  // PT_HOST_HEALTH_AUTO_DRAIN_ERRORS error-severity events in the last
  // 5 min, flip it to 'draining' so the scheduler stops placing new work.
  // Sticky: requires operator un-drain (intentional — repeated errors mean
  // something needs investigation, not just "wait it out"). Default 10
  // errors / 5 min; disable by setting to 0.
  //
  // CRITICAL: only count HOST-HEALTH errors, never WORKLOAD failures. A bad
  // template, a broken warm-pool refill, or a failing image must NOT drain the
  // whole host for every tenant — that turns a pool/software bug into a
  // cluster-wide scheduling outage. This is a POSITIVE allow-list of genuine
  // host-health kinds, NOT a deny-list: a deny-list silently re-introduces the
  // outage every time a new per-sandbox error kind is added (ch_died and
  // invm_unreachable — both error-severity, both per-sandbox, neither deduped —
  // slipped past the old `NOT IN (failed_start, cmd_failed)` filter and could
  // drain a whole host when one bad image panicked ~10 guests). Per-sandbox
  // workload outcomes (failed_start, cmd_failed, ch_died, invm_unreachable,
  // warm_pool_fail, restore_*, vm_disk_*, volume_stranded, …) never count;
  // genuine host death still surfaces via heartbeat loss, self-test failures,
  // and the CP→host reachability gate, all of which ARE in the allow-list.
  const autoDrainThr = parseInt(process.env.PT_HOST_HEALTH_AUTO_DRAIN_ERRORS ?? '10');
  if (autoDrainThr > 0) {
    const drained = await db.execute(sql`
      WITH bad AS (
        SELECT host_id, count(*) AS n
          FROM host_events
         WHERE severity = 'error'
           AND kind IN ('self_test_fail', 'host_lost', 'proxy_unreachable')
           AND ts > NOW() - INTERVAL '5 minutes'
         GROUP BY host_id
        HAVING count(*) >= ${autoDrainThr}
      )
      UPDATE hosts h SET state = 'draining'
        FROM bad
       WHERE h.id = bad.host_id
         AND h.state = 'ready'
         AND ${regionScope(sql`h.region`)}
      RETURNING h.id, bad.n
    `);
    if ((drained as any[]).length) {
      const { recordHostEvent } = await import('./hostEvents');
      for (const r of (drained as any[])) {
        recordHostEvent({
          hostId: r.id,
          kind: 'host_lost',  // closest matching kind for "auto-drain due to errors"
          severity: 'error',
          message: `auto-drained: ${r.n} error events in last 5 min (threshold=${autoDrainThr})`,
          context: { autoDrain: true, errorCount: r.n, threshold: autoDrainThr },
        });
      }
    }
  }

  // 3.8b) BOOT-HEALTH auto-cordon (host-defect detector). The allow-list above
  // deliberately ignores failed_start because ONE bad image/template must not
  // cordon a whole host. But a HOST defect — a bad host kernel, a vsock/KVM
  // regression, dead virtiofsd — makes cold-boots fail across EVERY template.
  // The tell-apart signal is DIVERSITY: count failed_start events whose
  // context.templateId is DISTINCT. When cold-boots fail across
  // >= PT_HOST_BOOT_DRAIN_TEMPLATES (default 3) different templates in 10 min,
  // that's the host, not a workload — CORDON it (reversible metadata flag, NOT
  // state='draining', which cold-migrates over host→host SSH and wedges the host
  // forever when that SSH is broken) so the never-502 retry re-homes sessions
  // onto a healthy host while this one is excluded and self-heals.
  // This is exactly the node-2/6.8.0-134 kernel-drift class: 45 failed_start
  // across many kortix-default/ppwarm gens while node-1 was healthy.
  const bootDrainTpls = parseInt(process.env.PT_HOST_BOOT_DRAIN_TEMPLATES ?? '3');
  if (bootDrainTpls > 0) {
    // CORDON (reversible metadata flag), NOT state='draining'. Draining triggers
    // cold-migration (rsync-over-SSH host→host); when that SSH is broken it wedges
    // the host in 'draining' FOREVER (2026-07-22: a transient boot burst drained a
    // healthy .119 whose migration to .121 failed on publickey, so it could never
    // recover — fleet dropped to one host). Cordon only stops NEW placement and
    // self-heals via the uncordon step below once boots are healthy again — no
    // migration, no SSH, no wedge. Same containment as the disk/slow-boot cordon.
    const bootCordoned = await db.execute(sql`
      WITH bad AS (
        SELECT host_id,
               count(DISTINCT (context->>'templateId')) AS tpls,
               count(*) AS n
          FROM host_events
         WHERE kind = 'failed_start'
           AND severity = 'error'
           AND context->>'templateId' IS NOT NULL
           AND ts > NOW() - INTERVAL '10 minutes'
         GROUP BY host_id
        HAVING count(DISTINCT (context->>'templateId')) >= ${bootDrainTpls}
      )
      UPDATE hosts h
         SET metadata = COALESCE(h.metadata, '{}'::jsonb) || jsonb_build_object(
               'cordoned', 'true', 'cordonReason', 'boot_health', 'cordonedAt', now()::text)
        FROM bad
       WHERE h.id = bad.host_id
         AND h.state = 'ready'
         AND (h.metadata->>'cordoned') IS DISTINCT FROM 'true'
         AND ${regionScope(sql`h.region`)}
      RETURNING h.id, bad.tpls, bad.n
    `);
    if ((bootCordoned as any[]).length) {
      const { recordHostEvent } = await import('./hostEvents');
      const { captureException } = await import('./observability');
      for (const r of (bootCordoned as any[])) {
        const msg = `host cordoned: ${r.n} cold-boot failures across ${r.tpls} distinct templates in 10 min (host defect, not one bad image; threshold=${bootDrainTpls})`;
        console.warn(`[reconciler] BOOT-HEALTH cordon: host ${r.id} — ${msg} → excluded from new placement (self-heals)`);
        recordHostEvent({
          hostId: r.id,
          kind: 'boot_health_cordon',
          severity: 'error',
          message: msg,
          context: { autoCordon: true, distinctTemplates: Number(r.tpls), failedStarts: Number(r.n), threshold: bootDrainTpls },
        });
        captureException(new Error(msg), { hostId: r.id, kind: 'boot_health_cordon' } as any);
      }
    }
  }

  // 3.9) Host CORDON — the universal, symptom-based containment added after the
  // 2026-07-21 archive storm. Every prior guardrail keyed on FAILURE events, but
  // that host's boots were SLOW not FAILED (0 failed_start) and the cpu-refuse
  // read 66.8% while it was disk-saturated (92%) + load-30 and could no longer
  // boot guests — so nothing stopped new sessions landing on it. Cordon is a
  // metadata flag the scheduler excludes (hostHealthGate), NOT state='draining'
  // (which triggers cold-migration → MORE S3/NIC load mid-storm). It just stops
  // NEW placement and self-heals.
  //   CORDON:   a ready host with ≥2 sandboxes stuck starting/provisioning (no
  //             internal_ip) past 90s → can't boot guests; OR disk usedPct > 90.
  //   UNCORDON: a cordoned host that recovered — no stuck boots AND disk < 82
  //             (hysteresis so it can't flap around the threshold).
  {
    const stuckBootsExpr = sql`(SELECT count(*) FROM ${sandboxes} s
             WHERE s.host_id = h.id AND s.deleted_at IS NULL
               AND s.state IN ('starting','provisioning')
               AND s.internal_ip IS NULL
               AND s.created_at < NOW() - INTERVAL '90 seconds')::int`;
    const cordoned = await db.execute(sql`
      WITH health AS (
        SELECT h.id, ${stuckBootsExpr} AS stuck_boots,
               COALESCE((1 - (h.metadata->'diskUsage'->>'fsAvailBytes')::float
                            / NULLIF((h.metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) AS disk_pct
          FROM hosts h
         WHERE h.state = 'ready'
           AND (h.metadata->>'cordoned') IS DISTINCT FROM 'true'
           AND ${regionScope(sql`h.region`)}
      )
      UPDATE hosts h
         SET metadata = COALESCE(h.metadata, '{}'::jsonb) || jsonb_build_object(
               'cordoned', 'true',
               'cordonReason', CASE WHEN health.stuck_boots >= 2 THEN 'slow_boot' ELSE 'disk_pressure' END,
               'cordonedAt', now()::text)
        FROM health
       WHERE h.id = health.id
         AND (health.stuck_boots >= 2 OR health.disk_pct > 90)
      RETURNING h.id, health.stuck_boots, health.disk_pct
    `);
    if ((cordoned as any[]).length) {
      const { recordHostEvent } = await import('./hostEvents');
      const { captureException } = await import('./observability');
      for (const r of (cordoned as any[])) {
        const slow = Number(r.stuck_boots) >= 2;
        const msg = slow
          ? `host cordoned: ${r.stuck_boots} sandboxes stuck starting/provisioning >90s — can't boot guests`
          : `host cordoned: disk ${Math.round(Number(r.disk_pct))}% ≥ 90% hard-floor`;
        console.warn(`[reconciler] CORDON host ${r.id} — ${msg} → excluded from new placement (self-heals)`);
        recordHostEvent({
          hostId: r.id,
          kind: slow ? 'slow_boot_cordon' : 'disk_pressure_cordon',
          severity: 'error',
          message: msg,
          context: { stuckBoots: Number(r.stuck_boots), diskPct: Number(r.disk_pct) },
        });
        captureException(new Error(msg), { hostId: r.id, kind: slow ? 'slow_boot_cordon' : 'disk_pressure_cordon' } as any);
      }
    }
    const uncordoned = await db.execute(sql`
      WITH health AS (
        SELECT h.id, ${stuckBootsExpr} AS stuck_boots,
               COALESCE((1 - (h.metadata->'diskUsage'->>'fsAvailBytes')::float
                            / NULLIF((h.metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) AS disk_pct,
               (SELECT count(*) FROM host_events e
                 WHERE e.host_id = h.id AND e.kind = 'failed_start' AND e.severity = 'error'
                   AND e.ts > NOW() - INTERVAL '10 minutes')::int AS recent_fails
          FROM hosts h
         WHERE h.state = 'ready'
           AND (h.metadata->>'cordoned') = 'true'
           AND ${regionScope(sql`h.region`)}
      )
      UPDATE hosts h
         SET metadata = (COALESCE(h.metadata, '{}'::jsonb) - 'cordoned' - 'cordonReason' - 'cordonedAt')
        FROM health
       WHERE h.id = health.id
         AND health.stuck_boots = 0
         AND health.disk_pct < 82
         AND health.recent_fails = 0
      RETURNING h.id
    `);
    if ((uncordoned as any[]).length) {
      const { recordHostEvent } = await import('./hostEvents');
      for (const r of (uncordoned as any[])) {
        console.log(`[reconciler] UNCORDON host ${r.id} — recovered (no stuck boots, disk < 82%) → back in scheduling`);
        recordHostEvent({ hostId: r.id, kind: 'host_uncordoned', severity: 'info', message: 'cordoned host recovered → returned to scheduling' });
      }
    }
  }

  // 3.6) Continuous backup of running sandboxes.
  //
  // Scan running sandboxes whose backup_interval_min > 0 and whose
  // last_backup_at is older than the interval. Mark backup_state=pending
  // and queue sandbox.backup. The orthogonal backup_state column means
  // we don't disturb the lifecycle (sandbox stays 'running'); the cron
  // doesn't pick the same row twice while a backup is in flight.
  //
  // Per-host cap: at most ONE backup in flight per host per cycle —
  // backups are heavy (tar+S3 upload) and starting 25 of them at once
  // would saturate the NIC. distinctOn(host_id) handles this.
  const backupRows = await db.execute(sql`
    WITH due AS (
      SELECT DISTINCT ON (host_id) id, host_id
        FROM ${sandboxes}
       WHERE state = 'running'
         AND backup_interval_min > 0
         AND COALESCE(backup_state, 'none') NOT IN ('pending','in_progress')
         AND host_id IS NOT NULL
         AND deleted_at IS NULL
         AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
         AND EXISTS (SELECT 1 FROM ${hosts} rh WHERE rh.id = host_id AND ${regionScope(sql`rh.region`)})
         AND COALESCE(last_backup_at, created_at) < NOW() - (backup_interval_min || ' minutes')::INTERVAL
       ORDER BY host_id, COALESCE(last_backup_at, created_at) ASC
    )
    UPDATE ${sandboxes} SET backup_state = 'pending'
     WHERE id IN (SELECT id FROM due)
    RETURNING id, host_id
  `);
  for (const row of (backupRows as any[])) {
    await enqueueHostCommand({
      hostId: row.host_id, sandboxId: row.id, op: 'sandbox.backup',
      payload: { sandboxId: row.id },
    });
    console.log(`[reconciler] backup queued: ${row.id} on ${row.host_id}`);
  }

  // 4) Capacity reconciliation — recompute hosts.cpu_allocated/ram_allocated/disk_allocated
  // from the truth (sum of LIVE sandboxes whose CH process is consuming
  // host resources) every cycle. Any drift from leaked allocations gets
  // healed here, so a buggy code path can't poison the host's
  // free-capacity calculation for more than 30 s.
  //
  // Exclusion list mirrors hosts.ts:206-213 (where releaseCapacity fires):
  // any state we release capacity FOR on transition must NOT be summed
  // here, otherwise the reconciler undoes the release on its next tick
  // (verified bug: cap=21 → /stop releases → cap=17 → reconciler tick →
  // cap=21 again. Stopped sandboxes became permanent capacity ghosts.)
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
       SET cpu_allocated      = COALESCE(l.cpu, 0),
           ram_allocated_mb   = COALESCE(l.ram_mb, 0),
           disk_allocated_gb  = COALESCE(l.disk_gb, 0),
           gpu_allocated      = COALESCE(l.gpus, 0)
      FROM live l
     WHERE h.id = l.host_id
       AND ${regionScope(sql`h.region`)}
  `);
  // Hosts with zero live sandboxes need to be zeroed too.
  await db.execute(sql`
    UPDATE hosts h
       SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0
     WHERE NOT EXISTS (
       SELECT 1 FROM ${sandboxes} s
        WHERE s.host_id = h.id
          AND s.deleted_at IS NULL
          AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
     )
       AND (h.cpu_allocated > 0 OR h.ram_allocated_mb > 0 OR h.disk_allocated_gb > 0 OR h.gpu_allocated > 0)
       AND ${regionScope(sql`h.region`)}
  `);
}

// How many stopped sandboxes to evacuate per draining host per cycle. Rate-
// limited so a drain doesn't stampede one target with concurrent cold migrations
// (each is an S3 CAS transfer). The host empties over a few cycles.
const DRAIN_MIGRATIONS_PER_CYCLE = 3;

// Negative-balance reaper — see the call site in cycle() step 3.52. Split out
// so a throw here can't skip the rest of the cycle (callers still get the
// try/catch around cycle(), but this also keeps the SQL testable).
// Flags are DI-able for tests (same seam as billingGate). enfSince anchors the
// grace clock — see below.
export type ReapFlags = { enforced: boolean; allowlist: string[] | null; graceMin: number; enfSince?: Date };
function liveReapFlags(): ReapFlags {
  const allow = cfgJson<string[]>(K.ENFORCE_ORG_ALLOWLIST);
  return {
    enforced: cfgBool(K.BILLING_ENFORCED),
    allowlist: Array.isArray(allow) ? allow : null,
    graceMin: Math.max(0, cfgNumber(K.NEGATIVE_GRACE_MINUTES)),
  };
}

export async function reapNegativeBalances(flags: ReapFlags = liveReapFlags()): Promise<void> {
  if (!flags.enforced) return;
  const graceMin = flags.graceMin;
  // Allowlist entries are org ids from admin config — sanitize to the id
  // charset before building the array literal (a malformed entry must degrade
  // to "matches nothing", never to SQL the whole reaper chokes on every 10s).
  const allow = (flags.allowlist ?? []).filter((x) => typeof x === 'string' && /^[A-Za-z0-9_-]+$/.test(x));
  const scoped = (flags.allowlist ?? []).length > 0;

  // Grace anchor: negative_since alone is NOT enough. The stamp survives
  // enforcement being off (flag off / org out of scope → no debits, balance
  // frozen negative, clock retained), so on re-entry into scope a weeks-old
  // stamp would collapse the grace to zero and mass-stop within one 10s cycle.
  // Anchor on GREATEST(negative_since, <last scope change>): app_config rows
  // for the flag + allowlist carry updated_at, so any scope transition restarts
  // the grace window for already-negative orgs. Conservative (a scope edit
  // gives every negative org a fresh grace) and cheap (one indexed read).
  let enfSince = flags.enfSince;
  if (!enfSince) {
    const [cfgTs] = await db.execute(sql`
      SELECT COALESCE(MAX(updated_at), 'epoch'::timestamptz) AS ts
        FROM app_config
       WHERE key IN (${K.BILLING_ENFORCED}, ${K.ENFORCE_ORG_ALLOWLIST})
    `) as any[];
    enfSince = cfgTs?.ts ?? new Date(0);
  }
  // Bind as ISO text — a raw Date through db.execute's param path throws
  // ERR_INVALID_ARG_TYPE in the driver's prepared-statement encoder.
  const enfSinceIso = (enfSince instanceof Date ? enfSince : new Date(enfSince as any)).toISOString();

  // One statement: find running boxes of enforced orgs negative past grace,
  // atomically claim them → 'stopping' (same claim the /stop route uses, so a
  // concurrent user /stop or auto-stop loses cleanly), then enqueue the stop.
  // ANY() takes an explicit text[] literal — binding a bare JS array throws
  // with this driver (same idiom as hosts.ts / scheduler.ts).
  const rows = await db.execute(sql`
    UPDATE ${sandboxes} SET state = 'stopping'
     WHERE state = 'running'
       AND deleted_at IS NULL
       AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
       AND org_id <> ${BUILDER_ORG_ID}
       AND org_id IN (
         SELECT ca.org_id
           FROM credit_accounts ca
           JOIN bauth_organization o ON o.id = ca.org_id
          WHERE ca.balance_micros < 0
            AND ca.negative_since IS NOT NULL
            AND GREATEST(ca.negative_since, ${enfSinceIso}::timestamptz) < NOW() - (${graceMin} || ' minutes')::INTERVAL
            AND COALESCE(o.metadata->>'internal', '') <> 'true'
            ${scoped ? sql`AND ca.org_id = ANY(${'{' + allow.join(',') + '}'}::text[])` : sql``}
       )
     RETURNING id, host_id, org_id
  `);
  for (const row of (rows as any[])) {
    // Per-row isolation: one dead/foreign host row must not abort the
    // remaining stops (the state is already claimed either way; the host-agent
    // reconciles a stopping row with no live command on its next sweep).
    try {
      if (row.host_id) {
        await enqueueHostCommand({
          hostId: row.host_id, sandboxId: row.id, op: 'sandbox.stop',
          payload: { sandboxId: row.id },
        });
      }
    } catch (e: any) {
      console.warn(`[reconciler] credits-exhausted stop enqueue failed for ${row.id}: ${e.message}`);
    }
    console.log(`[reconciler] credits-exhausted stop: ${row.id} org=${row.org_id}`);
    // Fire-and-forget audit — the org's trail should show WHY the box stopped.
    void auditRaw({
      orgId: row.org_id, action: 'billing.credits_exhausted_stop',
      resourceType: 'sandbox', resourceId: row.id,
      actorType: 'system', status: 'ok',
      metadata: { grace_minutes: graceMin },
    });
  }
}

// Hard cap for the idle safety net. A *running* box that has gone this long with
// zero user activity is stopped REGARDLESS of auto_stop_minutes — the never-
// pile-up backstop for auto_stop=0/NULL boxes. 7 days: the same horizon as the
// default auto_archive (a *stopped* box archives after 7d), and a running box
// costs strictly more (live RAM + a host slot), so a full idle week is already
// generous — no legitimate interactive workload goes 7 days with no traffic at
// all. Exported so a test can pin it; NOT an env knob (no operator asked to tune
// it, and a too-low value would stop live work).
export const IDLE_HARD_CAP_DAYS = 7;

// Auto-stop + hard-idle cap. Extracted from cycle() so the exact idle-clock
// predicates are directly fence-testable — this pair is where a subtle
// started_at / last_activity_at interaction (see below) let idle boxes run for
// weeks. Both steps enqueue sandbox.stop on the owning host.
export async function enforceIdleStop(): Promise<void> {
  // ── Auto-stop: running, no user activity for auto_stop_minutes → stop. ──
  //
  // Idle clock, TWO independent conditions (BOTH must hold):
  //
  //   1. GENUINELY IDLE: GREATEST(last_activity_at, created_at) is older than
  //      the window. This is *user* idleness only — deliberately NOT started_at.
  //      Putting started_at inside the GREATEST (the old code did) was the
  //      run-forever BUG: started_at is bumped on EVERY transition to 'running',
  //      including a NON-user resume — an auto-resume-on-preview probe, a live-
  //      migration, a CP-restart re-start. A box idle for days that got migrated
  //      or probed had its started_at reset to ~now, GREATEST then picked
  //      started_at, and the box looked "active" → auto-stop never fired even
  //      with auto_stop_minutes set. Prod proof: sbx_01KXH8R0 ran for days at
  //      auto_stop=60 with last_activity_at 93h ago while started_at was 1h ago
  //      (a migration bumped it). So started_at is dropped from the idle measure.
  //
  //   2. PAST THE FRESH-RESUME GRACE: started_at is ALSO older than one window.
  //      This is the death-on-resume protection that condition (1) used to
  //      (wrongly) fold into GREATEST: a box a user just started after it was
  //      stopped for days has a stale last_activity_at, so condition (1) is true
  //      the instant it reaches 'running' — without a grace it would re-stop
  //      immediately (~10s death-on-resume). The grace gives every fresh start a
  //      full auto_stop_minutes window to pick up traffic (which bumps
  //      last_activity_at) first. Crucially it is BOUNDED by started_at, so a
  //      repeatedly-resumed-but-idle box stops one window after its LAST resume
  //      instead of running forever. COALESCE(started_at, created_at) covers
  //      legacy rows that never recorded a started_at.
  const stopRows = await db.execute(sql`
    UPDATE ${sandboxes}
       SET state = 'stopping'
     WHERE state = 'running'
       AND deleted_at IS NULL
       AND auto_stop_minutes > 0
       AND GREATEST(last_activity_at, created_at) < NOW() - (auto_stop_minutes || ' minutes')::INTERVAL
       AND COALESCE(started_at, created_at) < NOW() - (auto_stop_minutes || ' minutes')::INTERVAL
       AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
       AND ${regionScope(sql`region`)}
     RETURNING id, host_id
  `);
  for (const row of (stopRows as any[])) {
    if (!row.host_id) continue;
    await enqueueHostCommand({
      hostId: row.host_id, sandboxId: row.id, op: 'sandbox.stop',
      payload: { sandboxId: row.id },
    });
    console.log(`[reconciler] auto-stop: ${row.id}`);
  }

  // ── Hard-idle safety cap — the never-pile-up backstop. ──
  //
  // Auto-stop above only fires when auto_stop_minutes > 0. A box with
  // auto_stop_minutes = 0 / NULL (auto-stop disabled) would otherwise run idle
  // FOREVER, holding RAM + host disk and never offloading. Prod found boxes idle
  // 40h–217h that never stopped for exactly this reason. This step force-stops
  // ANY running box idle past IDLE_HARD_CAP_DAYS REGARDLESS of auto_stop_minutes,
  // so an idle-disabled box can never silently run for weeks again. A stopped box
  // then follows the normal archive → delete lifecycle.
  //
  // Idle clock here KEEPS started_at in the GREATEST (unlike auto-stop). At a
  // 7-day horizon a fresh resume is a non-issue — a box that resumed within the
  // last week is not remotely a weeks-idle pileup — and keeping started_at makes
  // the cap conservative: it never stops a box that ran *at all* in the last 7
  // days, only genuinely abandoned ones.
  //
  // Exclusions (must NEVER be force-stopped):
  //   • metadata.persistent = 'true' — the documented opt-out escape hatch. A
  //     long-lived box (an app VM, the 24/7 self-verifying canary pair, a user's
  //     intentionally-pinned box) sets this and is exempt forever. There is no
  //     separate "persistent" column (migration 0019 removed the type shorthand)
  //     — auto_stop_minutes=0 alone can't tell an intentionally-persistent box
  //     from a user who just forgot a timeout, so this flag is the explicit,
  //     intended signal. App rollout stamps it automatically.
  //   • metadata.pool = 'true' — warm-pool seeds (excluded everywhere else).
  const hardCapRows = await db.execute(sql`
    UPDATE ${sandboxes}
       SET state = 'stopping'
     WHERE state = 'running'
       AND deleted_at IS NULL
       AND GREATEST(last_activity_at, started_at, created_at) < NOW() - (${IDLE_HARD_CAP_DAYS} || ' days')::INTERVAL
       AND (metadata->>'persistent')::text IS DISTINCT FROM 'true'
       AND (metadata->>'pool')::text IS DISTINCT FROM 'true'
       AND ${regionScope(sql`region`)}
     RETURNING id, host_id, auto_stop_minutes
  `);
  if ((hardCapRows as any[]).length > 0) {
    const { recordHostEvent } = await import('./hostEvents');
    for (const row of (hardCapRows as any[])) {
      if (!row.host_id) continue;
      await enqueueHostCommand({
        hostId: row.host_id, sandboxId: row.id, op: 'sandbox.stop',
        payload: { sandboxId: row.id },
      });
      recordHostEvent({
        hostId: row.host_id,
        sandboxId: row.id,
        kind: 'idle_hard_cap_stop',
        severity: 'warn',
        message: `force-stopped: idle > ${IDLE_HARD_CAP_DAYS}d hard cap (auto_stop_minutes=${row.auto_stop_minutes})`,
        context: { idleHardCapDays: IDLE_HARD_CAP_DAYS, autoStopMinutes: row.auto_stop_minutes },
      });
      console.log(`[reconciler] idle-hard-cap stop (>${IDLE_HARD_CAP_DAYS}d): ${row.id}`);
    }
  }
}

// Seamless host drain — the whole "update/reboot a host with no user-visible
// downtime" mechanism. A STOPPED sandbox has NO connected user, so cold-
// migrating it off a draining host is invisible: its bytes move via S3 CAS and
// it auto-resumes on the new host the next time it's accessed (the same cold
// start users already experience for an ephemeral sandbox). Sandboxes auto-stop
// on inactivity, so a draining host empties NATURALLY — this pass just shuttles
// each stopped sandbox off as it appears. RUNNING sandboxes are deliberately
// left untouched (live-migrating them WOULD be user-visible); they drain when
// they next idle/auto-stop. Operator flow: flip a host to 'draining' (admin
// panel) → it empties as work cycles → reboot/update when empty. No live
// migration, no shared storage — reuses cold-migrate + auto-stop + auto-resume.
async function reconcileDrainingHosts(): Promise<void> {
  const draining = await db.execute(sql`SELECT id FROM hosts WHERE state = 'draining' AND ${regionScope(sql`region`)}`);
  if (!(draining as any[]).length) return;
  const { migrateSandbox, migrationCompatReason } = await import('./migration');
  const allHosts = await db.select().from(hosts);
  const cpu = (h: any) => Number((h.metadata as any)?.cpu_used_pct ?? 0);
  // Region scope on the target set too: a cold-migrate ships an S3 CAS snapshot
  // that lives in the source region's bucket — a cross-region target could never
  // fetch it. Single-region CP (dcs=null) keeps every ready host as a candidate.
  const dcs = myDatacenters();
  const ready = allHosts
    .filter((h) => h.state === 'ready' && Date.now() - new Date(h.lastHeartbeat as any).getTime() < 30_000)
    .filter((h) => !dcs || (h.region != null && dcs.includes(h.region)))
    .sort((a, b) => cpu(a) - cpu(b));
  const nowSec = Math.floor(Date.now() / 1000);
  for (const dh of (draining as any[])) {
    const src = allHosts.find((h) => h.id === dh.id);
    if (!src) continue;
    // Gate the WHOLE host on having a compatible target FIRST (FMEA G7b): with
    // no place to evacuate to, we must NOT force-stop anything — that would
    // disrupt without evacuating. A drain with no target just waits.
    const targets = ready.filter((h) => migrationCompatReason(src, h) === null);
    if (!targets.length) continue;

    // Deadline enforcement: a scheduled (postpone-with-notice) drain stamped
    // running sandboxes with metadata.maintenance.restartAfter. Once that's
    // passed, the user was warned — force-stop them so they evacuate (→ stopped
    // → cold-migrated below). Excludes pool/builder VMs. The restartAfter regex
    // guard (FMEA G7a) prevents one malformed maintenance row's ::bigint cast
    // from throwing the WHOLE reconcile cycle.
    const due = await db.execute(sql`
      SELECT id FROM ${sandboxes}
       WHERE host_id = ${dh.id} AND state = 'running' AND deleted_at IS NULL
         AND (metadata->>'pool') IS NULL AND org_id <> ${BUILDER_ORG_ID}
         AND metadata#>>'{maintenance,restartAfter}' ~ '^[0-9]+$'
         AND (metadata#>>'{maintenance,restartAfter}')::bigint <= ${nowSec}
       LIMIT ${DRAIN_MIGRATIONS_PER_CYCLE}
    `);
    for (const s of (due as any[])) {
      try {
        await db.update(sandboxes).set({ state: 'stopping' }).where(eq(sandboxes.id, s.id as string));
        await enqueueHostCommand({ hostId: dh.id, sandboxId: s.id as string, op: 'sandbox.stop', payload: { sandboxId: s.id } });
        console.log(`[reconciler] drain ${dh.id}: maintenance deadline reached for ${s.id} — stopping to evacuate`);
      } catch (e: any) {
        console.warn(`[reconciler] drain ${dh.id}: ${s.id} deadline-stop failed: ${e.message}`);
      }
    }

    // Only evacuate stopped sandboxes that ACTUALLY have a cross-host snapshot in
    // S3 (rootfs + mem refs). Warm-fork / disk-only VMs (e.g. kortix-computer)
    // keep their rootfs local with no S3 snap → a cross-DC migrate can only
    // rsync, which has no host↔host transport here, so it fails EVERY cycle
    // forever on real prod VMs (FMEA G7c). Skip them — they ride out a reboot on
    // local disk. (Their rootfs survives; they resume same-host after.)
    const stopped = await db.execute(sql`
      SELECT id FROM ${sandboxes}
       WHERE host_id = ${dh.id} AND state = 'stopped' AND deleted_at IS NULL
         AND (metadata->>'pool') IS NULL AND org_id <> ${BUILDER_ORG_ID}
         AND snap_refs_rootfs_key IS NOT NULL AND snap_refs_mem_key IS NOT NULL
       LIMIT ${DRAIN_MIGRATIONS_PER_CYCLE}
    `);
    for (const s of (stopped as any[])) {
      try {
        await migrateSandbox(s.id as string, { targetHostId: targets[0].id, keepStopped: true });
        // moved off the draining host → the maintenance notice is fulfilled.
        await db.update(sandboxes).set({ metadata: sql`${sandboxes.metadata} - 'maintenance'` })
          .where(eq(sandboxes.id, s.id as string)).catch(() => {});
        console.log(`[reconciler] drain ${dh.id}: cold-migrated stopped ${s.id} → ${targets[0].id}`);
      } catch (e: any) {
        console.warn(`[reconciler] drain ${dh.id}: ${s.id} cold-migrate failed (will retry): ${e.message}`);
      }
    }
  }
}

// Drive 'provisioning' rows from their driving cmd. If the latest creating
// cmd (sandbox.create / restore_clone / restore_from_backup / fork) reached
// a terminal status but the row never transitioned, the stateUpdate POST
// from the host-agent was lost (or the cmd genuinely failed). Either way
// mark failed-start, release capacity, and enqueue a sandbox.delete so any
// stray CH process on the host gets reaped.
async function reconcileProvisioningRows(): Promise<void> {
  const flipped = await db.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, status
        FROM ${hostCommands}
       WHERE sandbox_id IS NOT NULL
         AND op IN ${CREATE_OPS_SQL}
       ORDER BY sandbox_id, created_at DESC
    )
    UPDATE ${sandboxes} s
       SET state = 'failed-start',
           error_message = COALESCE(error_message, 'reconcile: creating cmd terminal, state never transitioned'),
           deleted_at = NOW(), stopped_at = NOW()
      FROM latest l
     WHERE s.id = l.sandbox_id
       AND s.state = 'provisioning'
       AND s.deleted_at IS NULL
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.status IN ${TERMINAL_STATUS_SQL}
    RETURNING s.id, s.host_id, s.cpu, s.ram_mb, s.disk_gb, s.gpus
  `);
  for (const row of (flipped as any[])) {
    if (row.host_id) {
      await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      await enqueueHostCommand({
        hostId: row.host_id, sandboxId: row.id,
        op: 'sandbox.delete', payload: { sandboxId: row.id },
      }).catch(() => {});
    }
  }
  if ((flipped as any[]).length) {
    console.log(`[reconciler] propagated cmd-terminal → failed-start for ${(flipped as any[]).length} sandbox(es)`);
  }
}

// Self-heal sandboxes stranded in a transitional state. When a sandbox sits in
// stopping/starting/resuming while its latest lifecycle command has already
// reached a terminal status, the command completed/failed but the row never
// followed (lost stateUpdate, host-agent crash mid-command, or a duplicate
// unit grabbing the command then dying). Nothing else repairs these, so they
// strand indefinitely. Truth-source the guest via pingInvm and converge:
//   stopping  + guest alive → re-drive the stop (it never took effect)
//   stopping  + guest dead  → stopped
//   starting/resuming + alive → running
//   starting/resuming + dead  → failed-start (release capacity, reap CH)
// host-unreachable → fail-closed (don't guess) UNLESS the host's heartbeat is
//   fresh: then the host is provably up and only the GUEST is unreachable
//   (wedged/gone), so converge instead of stranding (see the ping handling).
// `host_fresh` (host heartbeat < 90s) + `cmd_settled` (driving cmd terminal
//   for > 3 min) gate that backstop so we never race an in-flight stateUpdate
//   or a transient CP↔host blip.
// Exported for the live restore-reaper repro harness (verify/restore-reaper-repro.ts).
export async function reconcileStuckTransitions(): Promise<void> {
  const rows = await db.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, op, status, finished_at
        FROM ${hostCommands}
       WHERE sandbox_id IS NOT NULL AND op IN ${LIFECYCLE_OPS_SQL}
       ORDER BY sandbox_id, created_at DESC
    )
    SELECT s.id, s.host_id, s.state, s.cpu, s.ram_mb, s.disk_gb, s.gpus, l.status AS cmd_status, l.op AS cmd_op,
           (h.last_heartbeat IS NOT NULL AND h.last_heartbeat > NOW() - INTERVAL '90 seconds') AS host_fresh,
           (l.finished_at IS NOT NULL AND l.finished_at < NOW() - INTERVAL '3 minutes')        AS cmd_settled
      FROM ${sandboxes} s
      JOIN latest l ON l.sandbox_id = s.id
      LEFT JOIN ${hosts} h ON h.id = s.host_id
     WHERE s.state IN ('stopping','starting','resuming')
       AND s.deleted_at IS NULL
       AND s.org_id <> ${BUILDER_ORG_ID}
       -- Region scope: this pass pingInvm-dials the guest to truth-source it; a
       -- foreign-region CP can't reach it and would false-converge. Single-region
       -- → regionScope=true (no-op). rh: h is the LEFT JOIN used for host_fresh.
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.status IN ${TERMINAL_STATUS_SQL}
  `) as any[];
  for (const row of rows) {
    const id: string = row.id;
    // A FAILED start/resume command is AUTHORITATIVE: the boot didn't succeed, so
    // there's no guest to ping. The ping-truth-source path below would get
    // 'host-unreachable' (no VM exists) and `continue` — stranding the row in
    // 'starting' forever (observed in prod: a 7-day, 1c/768m capacity leak from a
    // start that failed on day 0). So when the driving cmd is terminal-but-not-
    // 'done', reap straight to failed-start. Restricted to starting/resuming — a
    // failed STOP can leave the guest alive, so stopping still truth-sources via
    // ping. (Same authoritative model as reconcileProvisioningRows.)
    if ((row.state === 'starting' || row.state === 'resuming') && row.cmd_status !== 'done') {
      const msg = `reconcile: ${row.state} but driving cmd ${row.cmd_status}`;
      // In-place restore is non-destructive on failure: the rootfs + snapshot are
      // intact, so revert to 'stopped' (user can retry /start or /restore) — NEVER
      // failed-start+delete, which would enqueue sandbox.delete and destroy data.
      // No releaseCapacity: /restore never incrementally reserved, and stopped
      // rows are dropped from host allocation by reconcileHostCapacity within 10s.
      if (row.cmd_op === 'sandbox.restore') {
        await db.execute(sql`UPDATE ${sandboxes} SET state='stopped', error_message=COALESCE(error_message, ${msg}), stopped_at=NOW() WHERE id=${id} AND state='resuming'`);
        console.log(`[reconciler] resuming w/ failed restore cmd (${row.cmd_status}) → stopped (data intact, no delete): ${id}`);
        continue;
      }
      await db.execute(sql`UPDATE ${sandboxes} SET state='failed-start', error_message=COALESCE(error_message, ${msg}), stopped_at=NOW() WHERE id=${id} AND state IN ('starting','resuming')`);
      if (row.host_id) {
        await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
        await enqueueHostCommand({ hostId: row.host_id, sandboxId: id, op: 'sandbox.delete', payload: { sandboxId: id } }).catch(() => {});
      }
      console.log(`[reconciler] ${row.state} w/ failed cmd (${row.cmd_status}) → failed-start (release capacity): ${id}`);
      continue;
    }
    let ping: PingResult = await pingInvm(id, 5000).catch(() => 'host-unreachable' as PingResult);
    if (ping === 'host-unreachable') {
      // Fail-closed when the HOST itself is unreachable (stale heartbeat): no
      // truth-source, don't guess. But when the host's heartbeat is FRESH the
      // host is provably up — we just can't reach the GUEST (wedged or gone,
      // e.g. the resume-freeze: CH alive but vsock dead, where pingInvm's 5s
      // timeout is shorter than the wedged-vsock dial → 'host-unreachable').
      // Stranding it leaks capacity forever (observed: rows stuck 'stopping'
      // ~11h). Once the driving cmd has been terminal a while (cmd_settled — so
      // we aren't racing an in-flight stateUpdate or a transient CP↔host blip),
      // converge: re-drive a 'stopping' (the host-agent force-kills a wedged
      // guest now — see pauseAndSave's bounded ch-remote), and fail a
      // start/resume that never produced a reachable guest.
      if (row.host_fresh !== true || row.cmd_settled !== true) continue;
      if (row.state === 'stopping') {
        if (row.host_id) await enqueueHostCommand({
          hostId: row.host_id, sandboxId: id, op: 'sandbox.stop', payload: { sandboxId: id },
        }).catch(() => {});
        console.log(`[reconciler] stuck stopping (host fresh, guest unreachable) → re-enqueued stop: ${id}`);
        continue;
      }
      ping = 'guest-dead'; // starting/resuming: boot never reached the guest → fail it below
    }
    if (row.state === 'stopping') {
      if (ping === 'alive') {
        // The stop never took effect; re-drive it. The fresh (pending) cmd
        // means we won't re-match next cycle until it too goes terminal.
        if (row.host_id) await enqueueHostCommand({
          hostId: row.host_id, sandboxId: id, op: 'sandbox.stop', payload: { sandboxId: id },
        }).catch(() => {});
        console.log(`[reconciler] stuck stopping (guest alive) → re-enqueued stop: ${id}`);
      } else {
        await db.execute(sql`UPDATE ${sandboxes} SET state='stopped', stopped_at=NOW() WHERE id=${id} AND state='stopping'`);
        if (row.host_id) await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
        console.log(`[reconciler] stuck stopping (guest dead) → stopped: ${id}`);
      }
    } else { // starting | resuming
      if (ping === 'alive') {
        await db.execute(sql`UPDATE ${sandboxes} SET state='running' WHERE id=${id} AND state IN ('starting','resuming')`);
        console.log(`[reconciler] stuck ${row.state} (guest alive) → running: ${id}`);
      } else if (row.cmd_op === 'sandbox.restore') {
        // A stuck in-place restore whose guest never came up reverts to 'stopped'
        // (rootfs + snapshot intact), NOT failed-start+delete — same non-destructive
        // rule as the failed-cmd branch above. Capacity self-heals via row state.
        const msg = `reconcile: stuck restore, guest dead`;
        await db.execute(sql`UPDATE ${sandboxes} SET state='stopped', error_message=COALESCE(error_message, ${msg}), stopped_at=NOW() WHERE id=${id} AND state='resuming'`);
        console.log(`[reconciler] stuck restore (guest dead) → stopped (data intact, no delete): ${id}`);
      } else {
        const msg = `reconcile: stuck ${row.state}, guest dead`;
        await db.execute(sql`UPDATE ${sandboxes} SET state='failed-start', error_message=COALESCE(error_message, ${msg}), stopped_at=NOW() WHERE id=${id} AND state IN ('starting','resuming')`);
        if (row.host_id) {
          await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
          await enqueueHostCommand({ hostId: row.host_id, sandboxId: id, op: 'sandbox.delete', payload: { sandboxId: id } }).catch(() => {});
        }
        console.log(`[reconciler] stuck ${row.state} (guest dead) → failed-start: ${id}`);
      }
    }
  }
}

// Converge sandboxes stranded in 'unarchiving'/'archiving' whose driving cmd is
// already terminal. Matching on cmd-terminal is itself the guard — during a
// healthy /start the unarchive cmd is still pending/in_progress until the same
// request flips the row to 'starting', so this only catches the stranded case.
//   unarchiving + done   → stopped  (files unpacked; a /start will boot it)
//   unarchiving + failed → archived (still in S3; retryable)
//   archiving   + done   → archived (only once archive_s3_key landed, else the
//                          row would be an unusable archive; leave for ops)
//   archiving   + failed → stopped  (revert; data intact under host_id)
async function reconcileStuckArchive(): Promise<void> {
  const un = await db.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, status FROM ${hostCommands}
       WHERE sandbox_id IS NOT NULL AND op = 'sandbox.unarchive'
       ORDER BY sandbox_id, created_at DESC
    )
    UPDATE ${sandboxes} s
       SET state = CASE WHEN l.status = 'done' THEN 'stopped' ELSE 'archived' END
      FROM latest l
     WHERE s.id = l.sandbox_id AND s.state = 'unarchiving' AND s.deleted_at IS NULL
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.status IN ${TERMINAL_STATUS_SQL}
    RETURNING s.id, s.state
  `) as any[];
  const ar = await db.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, status FROM ${hostCommands}
       WHERE sandbox_id IS NOT NULL AND op = 'sandbox.archive'
       ORDER BY sandbox_id, created_at DESC
    )
    UPDATE ${sandboxes} s
       SET state = CASE WHEN l.status = 'done' THEN 'archived' ELSE 'stopped' END
      FROM latest l
     WHERE s.id = l.sandbox_id AND s.state = 'archiving' AND s.deleted_at IS NULL
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.status IN ${TERMINAL_STATUS_SQL}
       -- don't mint an unusable archived row: only converge to 'archived' when
       -- the S3 key actually landed (lost stateUpdate may have dropped it).
       AND (l.status <> 'done' OR s.archive_s3_key IS NOT NULL)
    RETURNING s.id, s.state
  `) as any[];
  if (un.length || ar.length) {
    console.log(`[reconciler] reconciled stuck transitions: ${un.length} unarchiving, ${ar.length} archiving`);
  }
}

// Converge drifted rows whose DB state contradicts a terminal marker. These are
// minted by a lost or out-of-order host completion (a stop that raced a delete;
// an unarchive→start that failed leaving the S3 key set). Without this, such a
// row can be re-picked by auto-stop (a deleted box gets a spurious sandbox.stop →
// 'no api.sock'/'not running' cmd_failed) or booted with the wrong local bytes
// (an archived-only box does a plain start → 'read stop-meta: no such file').
// Idempotent, cheap, and narrowly scoped to the two proven drift signatures.
async function reconcileDriftedTombstones(): Promise<void> {
  // deleted_at set but state is still a live/transitional one → finalize to
  // 'deleted' and re-enqueue the host delete so on-disk homes are purged. A
  // deleted tombstone should NEVER sit in any non-'deleted' state, so we sweep
  // EVERY such state (live 'running'/'stopped'/'archived' AND stranded
  // transitional 'stopping'/'starting'/'archiving'/'unarchiving' — the last is
  // the class reconcileStuckArchive can't fix because it guards deleted_at IS
  // NULL, e.g. a deleted box whose disk-pressure archive failed 'Cannot stat: no
  // such file' and stuck it in 'archiving' forever). The only guard we need is to
  // not race a legitimate in-flight DELETE (which stamps deleted_at + 'stopping'
  // and enqueues sandbox.delete): skip rows that still have a PENDING/IN_PROGRESS
  // host command, so the host's own completion gets first crack; we only converge
  // once the in-flight DELETE has gone terminal. We key ONLY on a pending/
  // in_progress sandbox.delete (the op a real DELETE enqueues); any OTHER
  // in-flight op on a deleted row is moot (the box is gone) and must not block
  // convergence — a stuck 'archiving' whose archive cmd never finalized would
  // otherwise strand the tombstone forever.
  const del = await db.execute(sql`
    UPDATE ${sandboxes} s
       SET state = 'deleted', stopped_at = COALESCE(s.stopped_at, NOW())
     WHERE s.deleted_at IS NOT NULL
       AND s.state <> 'deleted'
       AND NOT EXISTS (
             SELECT 1 FROM ${hostCommands} hc
              WHERE hc.sandbox_id = s.id AND hc.op = 'sandbox.delete'
                AND hc.status IN ('pending', 'in_progress'))
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
    RETURNING s.id, s.host_id
  `) as any[];
  for (const row of del) {
    if (row.host_id) {
      await enqueueHostCommand({
        hostId: row.host_id, sandboxId: row.id, op: 'sandbox.delete',
        payload: { sandboxId: row.id },
      }).catch(() => {});
    }
    console.log(`[reconciler] drift: deleted_at set + live state → deleted (purge enqueued): ${row.id}`);
  }
  // archive_s3_key set + failed-start → 'archived'. The box's only recoverable
  // copy is in S3 (the local unarchive→start failed with no usable stop-snap), so
  // 'archived' is the truthful state; a later /start re-unarchives from S3. Never
  // touch a row already deleted (handled above) — hence deleted_at IS NULL.
  const arch = await db.execute(sql`
    UPDATE ${sandboxes} s
       SET state = 'archived'
     WHERE s.archive_s3_key IS NOT NULL
       AND s.state = 'failed-start'
       AND s.deleted_at IS NULL
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
    RETURNING s.id
  `) as any[];
  if (arch.length) {
    console.log(`[reconciler] drift: archive_s3_key + failed-start → archived (${arch.length} row(s))`);
  }
}

// Retry-or-terminate handler for sandboxes stuck in state='restoring' after
// the host-side sandbox.restore_from_backup failed. Each failed host is
// appended to metadata.restoreFailedHosts; while that list is shorter than
// PT_RESTORE_MAX_ATTEMPTS (default 3), pick a different host and re-enqueue;
// once exhausted, flip to terminal failed-start so the row stops occupying
// scheduler capacity and surfaces clearly to the user.
async function reconcileRestoringFailures(): Promise<void> {
  const maxAttempts = parseInt(process.env.PT_RESTORE_MAX_ATTEMPTS ?? '3');
  const rows = await db.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, status, error_message
        FROM ${hostCommands}
       WHERE sandbox_id IS NOT NULL
         AND op = 'sandbox.restore_from_backup'
       ORDER BY sandbox_id, created_at DESC
    )
    SELECT s.id, s.host_id, s.cpu, s.ram_mb, s.disk_gb, s.gpus, s.region,
           s.template_id, s.backup_s3_key, s.metadata, l.error_message
      FROM ${sandboxes} s
      JOIN latest l ON l.sandbox_id = s.id
     WHERE s.state = 'restoring'
       AND s.deleted_at IS NULL
       -- Region scope: the retarget UPDATE below is NOT state-guarded, so two
       -- regional reconcilers would both reschedule the same row onto two hosts
       -- (double restore). Scoping to the target host's region partitions it —
       -- the failover placed it in-region. Single-region → regionScope=true.
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.status IN ${TERMINAL_STATUS_SQL}
     LIMIT 50
  `);
  if (!(rows as any[]).length) return;

  const { recordHostEvent } = await import('./hostEvents');
  const { schedule } = await import('./scheduler');
  const { templates: tpl } = await import('./db/schema');

  for (const row of (rows as any[])) {
    const md = (row.metadata ?? {}) as any;
    const failedHosts: string[] = Array.isArray(md.restoreFailedHosts) ? md.restoreFailedHosts : [];
    if (row.host_id && !failedHosts.includes(row.host_id)) failedHosts.push(row.host_id);
    const lastError = row.error_message ?? '(no error_message)';
    // `metadata || $jsonb` merges atomically in Postgres — preserves any
    // other fields a concurrent writer set on this row (tags, last_activity,
    // pool flags, etc.) while we overwrite only restoreFailedHosts. Read-
    // mutate-write would clobber those concurrent writes silently.
    const mdPatch = JSON.stringify({ restoreFailedHosts: failedHosts });

    if (failedHosts.length >= maxAttempts) {
      try {
        await db.transaction(async (tx) => {
          await tx.update(sandboxes).set({
            state: 'failed-start',
            errorMessage: `restore_from_backup exhausted ${failedHosts.length} hosts; last error: ${lastError}`,
            deletedAt: new Date(),
            stoppedAt: new Date(),
            metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb`,
          }).where(eq(sandboxes.id, row.id));
          if (row.host_id) {
            await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0, tx);
          }
        });
      } catch (e: any) {
        console.warn(`[reconciler] restore-terminal for ${row.id} failed: ${e?.message ?? e}`);
        continue;
      }
      recordHostEvent({
        hostId: row.host_id ?? 'unknown',
        sandboxId: row.id,
        kind: 'restore_failed_terminal',
        severity: 'error',
        message: `restore exhausted ${failedHosts.length} hosts`,
        context: { failedHosts, lastError },
      });
      continue;
    }

    // Pick a fresh host. Skip if none available; we'll try next cycle.
    const sched = await schedule({
      cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
      excludeHostIds: failedHosts,
      region: normalizeToPublicRegion(row.region) ?? undefined,   // stay in-region (region-local S3/volumes)
    });
    if (!sched) continue;
    const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
    if (!tplRow) continue;
    const prevHostId = row.host_id;
    // Atomic: release old capacity, retarget the row, enqueue the new cmd.
    // If anything throws, the tx rolls back so we don't end up with split
    // bookkeeping (old host's capacity released but row still pointing at
    // it; or a pending cmd on a host the row no longer references).
    try {
      await db.transaction(async (tx) => {
        if (prevHostId) {
          await releaseCapacity(prevHostId, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0, tx);
        }
        await tx.update(sandboxes).set({
          hostId: sched.hostId,
          vsockCid: sched.vsockCid,
          internalIp: null,
          errorMessage: null,
          metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb`,
        }).where(eq(sandboxes.id, row.id));
        await enqueueHostCommand({
          hostId: sched.hostId,
          sandboxId: row.id,
          op: 'sandbox.restore_from_backup',
          payload: {
            sandboxId: row.id, s3Key: row.backup_s3_key, vsockCid: sched.vsockCid,
            cpu: row.cpu, ramMb: row.ram_mb, gpus: row.gpus ?? 0,
            kernelPath: (tplRow as any).kernelPath,
          },
        }, tx);
      });
    } catch (e: any) {
      console.warn(`[reconciler] restore-retry for ${row.id} failed: ${e?.message ?? e}`);
      continue;
    }
    recordHostEvent({
      hostId: sched.hostId,
      sandboxId: row.id,
      kind: 'restore_retry',
      severity: 'warn',
      message: `restore failed on ${prevHostId} (attempt ${failedHosts.length}/${maxAttempts}); retrying on ${sched.hostId}`,
      context: { prevHostId, failedHosts, attempt: failedHosts.length, maxAttempts, lastError },
    });
  }
}

// NEVER-502 GUARD — auto-retry cold-boot create failures on a DIFFERENT host.
//
// A sandbox goes failed-start when the in-VM agent never answers over vsock
// within the boot timeout ("in-VM agent didn't respond within 30s"). That
// failure is almost always the HOST (a bad kernel, a vsock/KVM regression, a
// transient boot race) — NOT the sandbox: the identical template cold-boots
// fine on a healthy host. Left alone the row sits terminal-failed and comp
// polls it forever / the proxy 502s. This pass re-drives such a row onto a
// host that hasn't already failed it, up to PT_BOOT_MAX_ATTEMPTS (default 3).
// Each failed host is recorded in metadata.bootFailedHosts and excluded from
// the reschedule. After the budget is spent the row is left terminal (deleted_at
// set) with a clear error — fail-FAST, never an infinite provisioning.
//
// SAFETY — only retries genuine boot-liveness failures, never workload/data
// failures:
//   • ONLY cold-boot (op = sandbox.create). Restore/clone/fork have their own
//     failover; resize/start revert to 'stopped' with intact disk.
//   • ONLY when the error is the in-VM-agent boot timeout — a "template
//     materialize failed" / "rootfs missing" / "vsock CID in use" error is not
//     host-transient and retrying elsewhere just wastes a boot, so it stays
//     terminal.
//   • Never touches user-initiated deletes (deleted_at already set → excluded).
// Idempotent: re-drives to 'provisioning' + enqueues one fresh create per cycle;
// the per-sandbox latest-cmd JOIN means an in-flight retry is not re-picked.
const BOOT_RETRYABLE_RE = /in-VM agent didn'?t respond|vsock.*(unreachable|no such file)|ch api\.sock never/i;
async function reconcileFailedColdBoots(): Promise<void> {
  const maxAttempts = parseInt(process.env.PT_BOOT_MAX_ATTEMPTS ?? '3');
  if (maxAttempts <= 0) return;
  // Only rows whose LATEST creating cmd was a plain cold-boot create (not
  // restore/clone/fork) and is terminal, that are still failed-start and NOT
  // yet user-deleted-for-good (we set deleted_at ourselves only on exhaustion,
  // and we scan a bounded recent window so we never resurrect an old row).
  const rows = await db.execute(sql`
    WITH latest AS (
      SELECT DISTINCT ON (sandbox_id) sandbox_id, op, status, error_message
        FROM ${hostCommands}
       WHERE sandbox_id IS NOT NULL
         AND op IN ('sandbox.create','sandbox.restore_clone')
       ORDER BY sandbox_id, created_at DESC
    )
    SELECT s.id, s.host_id, s.cpu, s.ram_mb, s.disk_gb, s.gpus, s.region, s.vsock_cid,
           s.template_id, s.env_vars, s.metadata, s.error_message,
           l.op AS cmd_op, l.error_message AS cmd_error
      FROM ${sandboxes} s
      JOIN latest l ON l.sandbox_id = s.id
     WHERE s.state = 'failed-start'
       AND s.deleted_at IS NULL
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND l.op = 'sandbox.create'
       AND l.status IN ${TERMINAL_STATUS_SQL}
       AND s.stopped_at > NOW() - INTERVAL '10 minutes'
     LIMIT 50
  `);
  if (!(rows as any[]).length) return;

  const { recordHostEvent } = await import('./hostEvents');
  const { schedule } = await import('./scheduler');
  const { templates: tpl } = await import('./db/schema');

  for (const row of (rows as any[])) {
    const lastError = row.error_message ?? row.cmd_error ?? '';
    // Gate: only host-transient boot-liveness failures are retried elsewhere.
    if (!BOOT_RETRYABLE_RE.test(String(lastError))) continue;

    const md = (row.metadata ?? {}) as any;
    const failedHosts: string[] = Array.isArray(md.bootFailedHosts) ? md.bootFailedHosts : [];
    if (row.host_id && !failedHosts.includes(row.host_id)) failedHosts.push(row.host_id);
    const mdPatch = JSON.stringify({ bootFailedHosts: failedHosts });

    if (failedHosts.length >= maxAttempts) {
      // Budget spent — leave terminal, but stamp deleted_at so it stops being
      // rescanned and surfaces as a clean terminal failure (capacity was
      // already released when the host set failed-start; releasing again is a
      // no-op guarded by the row already being terminal).
      await db.update(sandboxes).set({
        errorMessage: `cold-boot exhausted ${failedHosts.length} host(s); last error: ${String(lastError).slice(0, 300)}`,
        deletedAt: new Date(),
        metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb`,
      }).where(and(eq(sandboxes.id, row.id), eq(sandboxes.state, 'failed-start'))).catch(() => {});
      recordHostEvent({
        hostId: row.host_id ?? 'unknown', sandboxId: row.id,
        kind: 'boot_failed_terminal', severity: 'error',
        message: `cold-boot exhausted ${failedHosts.length} host(s)`,
        context: { failedHosts, lastError: String(lastError).slice(0, 300) },
      });
      continue;
    }

    // Pick a host that hasn't already failed this boot.
    const sched = await schedule({
      cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
      excludeHostIds: failedHosts,
      region: normalizeToPublicRegion(row.region) ?? undefined,   // stay in-region (region-local S3/volumes)
    });
    if (!sched) continue; // no other host free this cycle — try again next cycle
    const [tplRow] = await db.select().from(tpl).where(eq(tpl.id, row.template_id)).limit(1);
    if (!tplRow) continue;
    const prevHostId = row.host_id;
    try {
      await db.transaction(async (tx) => {
        // Flip state so a stale duplicate completion from the OLD host can't
        // win against the retry (the state WHERE guards the update).
        const moved = await tx.update(sandboxes).set({
          state: 'provisioning',
          hostId: sched.hostId,
          vsockCid: sched.vsockCid,
          internalIp: null,
          errorMessage: null,
          stoppedAt: null,
          metadata: sql`COALESCE(metadata, '{}'::jsonb) || ${mdPatch}::jsonb`,
        }).where(and(eq(sandboxes.id, row.id), eq(sandboxes.state, 'failed-start'))).returning({ id: sandboxes.id });
        if (!moved.length) return; // someone else moved it — skip enqueue
        await enqueueHostCommand({
          hostId: sched.hostId,
          sandboxId: row.id,
          op: 'sandbox.create',
          payload: {
            sandboxId: row.id, cpu: row.cpu, ramMb: row.ram_mb, diskGb: row.disk_gb, gpus: row.gpus ?? 0,
            vsockCid: sched.vsockCid,
            kernelPath: (tplRow as any).kernelPath, rootfsPath: (tplRow as any).rootfsPath,
            envVars: row.env_vars ?? {},
            templateId: (tplRow as any).id,
            manifestS3Key: (tplRow as any).manifestS3Key ?? undefined,
            totalSizeBytes: (tplRow as any).totalSizeBytes ?? undefined,
          },
        }, tx);
      });
    } catch (e: any) {
      console.warn(`[reconciler] boot-retry for ${row.id} failed: ${e?.message ?? e}`);
      continue;
    }
    recordHostEvent({
      hostId: sched.hostId, sandboxId: row.id,
      kind: 'boot_retry', severity: 'warn',
      message: `cold-boot failed on ${prevHostId} (attempt ${failedHosts.length}/${maxAttempts}); retrying on ${sched.hostId}`,
      context: { prevHostId, failedHosts, attempt: failedHosts.length, maxAttempts, lastError: String(lastError).slice(0, 200) },
    });
  }
}

// Pool snapshot-builder rows where no host_command is still in flight AND
// this CP isn't actively building them. Two failure modes are caught:
//   (a) template.snapshot completed but the deleted-state stateUpdate was
//       lost — row sits at 'running' forever.
//   (b) Previous CP died mid-build (between sandbox.create completion and
//       template.snapshot enqueue) — no snapshot cmd ever exists; the
//       inflightBuilders set from the dead process is gone too, so the
//       new CP's reconciler safely sweeps.
// Active builds in *this* process are excluded via inflightBuilders so we
// don't race a healthy build during the microsecond gap between its two
// cmd enqueues.
async function reconcileSnapshotBuilderRows(): Promise<void> {
  const active = [...inflightBuilders];
  const activeArr = active.length ? `{${active.join(',')}}` : '{}';
  const flipped = await db.execute(sql`
    UPDATE ${sandboxes} s
       SET state = 'deleted', deleted_at = NOW(), stopped_at = NOW()
     WHERE s.metadata->>'snapshotBuilder' = 'true'
       AND s.state IN ('running', 'provisioning')
       AND s.deleted_at IS NULL
       AND (s.host_id IS NULL OR EXISTS (
             SELECT 1 FROM ${hosts} rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       AND s.id <> ALL(${activeArr}::text[])
       AND NOT EXISTS (
         SELECT 1 FROM ${hostCommands} hc
          WHERE hc.sandbox_id = s.id
            AND hc.status IN ('pending', 'in_progress')
       )
    RETURNING s.id, s.host_id, s.cpu, s.ram_mb, s.disk_gb, s.gpus
  `);
  for (const row of (flipped as any[])) {
    if (row.host_id) {
      await releaseCapacity(row.host_id, row.cpu, row.ram_mb, row.disk_gb, row.gpus ?? 0).catch(() => {});
      await enqueueHostCommand({
        hostId: row.host_id, sandboxId: row.id,
        op: 'sandbox.delete', payload: { sandboxId: row.id },
      }).catch(() => {});
    }
  }
  if ((flipped as any[]).length) {
    console.log(`[reconciler] reaped ${(flipped as any[]).length} orphan snapshot-builder row(s)`);
  }
}
