// Host-event recorder. Single-call API for every CP-side failure surface:
// fire-and-forget, never blocks the hot path, deduped logging on insert
// failure so a Postgres outage can't take down the very call that's
// reporting an outage.
//
// What goes in: operator-actionable events tied to a host (and optionally
// to a sandbox).  What doesn't: line-by-line logs, debug traces, normal
// state transitions.  If you wouldn't include it in an incident-report
// timeline, it doesn't belong here.
//
// Storage: a single `host_events` Postgres table with three indexes (host,
// sandbox, kind), retained for PT_HOST_EVENTS_RETENTION_DAYS (default 7).
// At 10k events/day × 200 bytes × 7 days = ~14 MB total.  The reconciler
// (in reconciler.ts) purges old rows each cycle.

import { ulid } from 'ulid';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { hostEvents } from './db/schema';
import { captureException } from './observability';

type HostEventKind =
  | 'cmd_failed'              // host_command status=failed → captures op + error
  | 'cmd_failed_benign'       // a failed command that is an expected race, not an incident:
                              // a scheduled backup whose sandbox stopped/was deleted between
                              // queueing and execution. Recorded at 'warn' so the timeline
                              // keeps it but it never pages (25 of 26 in 7 days were this).
  | 'failed_start'            // sandbox.create/restore_clone → failed-start
  | 'start_replace_needed' // a resume was refused because its guest address is taken on that host — NOT a defect: the box is left 'stopped' so the next start re-places it, with its memory image, on a host where the address is free
  | 'resume_returned_to_origin' // a memory resume re-placed onto another host failed there; the box went back, stopped and with its memory image, to the host it came from, which had kept its copy (relocationOrigin.ts). warn: retryable, nothing lost
  | 'ch_died'                 // CH process exited unexpectedly
  | 'state_update_refused'    // a completion's sandbox state named another sandbox than its command, or 'deleted' from an op that does not delete; dropped
  | 'ch_stuck_exit'           // a killed CH has not exited after 60 s (a task in uninterruptible I/O holds it); its box starts elsewhere, and vold's orphan reaper fails the stuck I/O (heartbeat chStuckExits)
  | 'self_test_fail'          // host-agent's 11-check self-test refused state=ready
  | 'phantom_reaped'          // heartbeat ownedSandboxes diff → sandbox marked failed-start
  | 'disk_pressure_archive'   // reconciler force-archived a sandbox under fs pressure
  | 'invm_unreachable'        // reconciler can't ping invm-agent on a running sandbox
  | 'mass_guest_dead'         // every pinged sandbox on a host returned guest-dead in one cycle → reaps suppressed
  | 'warm_pool_fail'          // warm-pool builder didn't reach 'running' before deadline
  | 'host_lost'               // host's last_heartbeat aged past the threshold
  | 'host_recovered'          // host came back after host_lost
  | 'host_verified'          // probation lifted: the host booted a real sandbox
  | 'edge_unreachable'       // host edge proxy (:80) not answering — previews/exposed ports on it are dead
  | 'edge_reachable'         // host edge proxy (:80) answering again
  | 'edge_hints_refused'     // the host edge refused this CP's signed route hint and looked the route up in its own database: every preview on the host now waits on that database (kortix-ai/platinum#3249)
  | 'edge_hints_accepted'    // the host edge accepts this CP's route hints again
  | 'edge_preview_failing'   // real preview requests through this CP failed at the host edge across several sandboxes in one minute: no response head, or 503 route-lookup-unavailable (sandboxProxy.ts edgeFailureWatch, kortix-ai/platinum#3249)
  | 'dev_decayed'            // host /dev lost most of its device nodes — builds stall, cgroup isolation drops
  | 'host_region_mismatch'   // host reports a different region than the CP has stored; stored wins, family pinned to it
  | 'probation_failed'       // a host in the fleet cannot boot a guest
  | 'probation_blocked'      // a probation-cordoned host has no template it could boot (no chunked template, none resident on it) → stays cordoned until a template exists there or an operator uncordons
  | 'stop_without_snapshot' // the stop force-tore the VM down with NO snapshot: the sandbox is stopped but CANNOT resume, and recovery is restoreLostStopSnap() from a fresh backup
  | 'prefault_ram_discarded' // a stop degraded to disk-only because the UFFD prefault was unconfirmed: the sandbox RESUMES fine (disk intact) but its process state is gone — NOT stop_without_snapshot, which is the unresumable case
  | 'gpu_org_limit'          // a recovery that ended because the org is at its GPU limit (maxTotalGpus)
  | 'restore_retry'           // sandbox.restore_from_backup failed → retrying on a different host
  | 'restore_failed_terminal' // exhausted PT_RESTORE_MAX_ATTEMPTS retries → failed-start
  | 'restore_stale_backup'    // refused failover restore because backup is too stale
  | 'vm_disk_pressure'        // in-VM rootfs %used crossed the warning threshold (default 85)
  | 'vm_disk_freed'           // self-heal RPC ran inside the guest and freed N bytes
  | 'vm_disk_grown'           // a running sandbox's disk grew live (diskGrow.ts), or could not
  | 'vm_resized_live'         // a running sandbox's cpu/ram changed in place (liveResize.ts), or a live resize failed
  | 'proxy_unreachable'       // CP cannot reach host's vsock-rpc proxy (:18048) → host excluded from scheduling
  | 'proxy_reachable'         // CP->host:18048 reachable again → host returns to scheduling
  | 'boot_retry'              // cold-boot failed-start (in-VM agent never came up) → retrying on a different host
  | 'boot_failed_terminal'    // exhausted PT_BOOT_MAX_ATTEMPTS cold-boot retries → terminal failed-start
  | 'boot_health_drain'       // (legacy) host auto-drained on cold-boot failures — replaced by boot_health_cordon (drain cold-migrates → SSH wedge)
  | 'boot_health_cordon'      // host auto-CORDONED: cold-boot failures spanned N distinct templates (reversible, self-heals, no migration)
  | 'slow_boot_cordon'        // host auto-cordoned: ≥2 sandboxes stuck starting/provisioning (no internal_ip) past the deadline AND no boot completed there in 10 min. A SYMPTOM — work is not finishing on that host. NOT "can't boot guests": on 2026-08-13 ams-1 carried this while booting a test guest in 897 ms; its disk was saturated by reflink clones. The kind name is kept for the operator's saved queries/alert history.
  | 'host_reset_cordon'       // host auto-cordoned: hard-reset detected (phantom_reaped burst ≥4 VMs in one minute) → hardware fault suspected, STICKY until an operator clears it
  | 'host_reset_drain'        // host auto-draining: ≥2 hard-resets in 30d with a healthy same-family peer → stopped sandboxes evacuate to other machines
  | 'rebalance_migrate'       // fleet rebalance moved stopped sandboxes down the disk gradient (fullest → emptiest). Info-level: routine optimisation, never an incident. Doubles as the pass's own cooldown marker.
  | 'drain_archive_unmovable' // drain archived a sandbox that has no cross-host snapshot (warm-fork/disk-only). Archive is the only evacuation path for that class; without it the box is stranded on a condemned host until its retention window expires.
  | 'duplicate_guest_ip'      // two live VMs on one host hold the same 10.42.x.y. They ARP-fight: DNS resolves (short UDP to the gateway) but TCP dies, so each reads as "no internet"/hung with nothing marked failed. Caused by the host-agent's in-memory IP allocator losing reservations across a restart.
  | 'disk_pressure_cordon'    // host auto-cordoned: disk usedPct crossed the hard-floor (default 90%) → refuse new placement
  | 'host_uncordoned'         // cordoned host recovered (no stuck boots + disk back under the low-water mark) → returns to scheduling
  | 'template_build_wedged'   // reconciler terminalized a template stuck in state='building' whose build cmd is no longer live → state='failed'
  | 'build_retry'             // template.build_* reported a TRANSIENT failure (see buildRetry.ts) → re-enqueued on the same host, template stays 'building'
  | 'cmd_retry'               // any NON-build command was re-enqueued under a fresh id after a 'failed' completion with retry budget left. warn, never pages. Exists because a retry that later succeeds leaves no queryable trace otherwise: the command row is rewritten in place, so the failing attempt's error_message is gone and the terminal row reads 'done'. On 2026-08-29 a fleet-wide search for a backup failure signature that had demonstrably happened returned 0 rows.
  | 'restore_cold_fallback'   // a stateful-template restore (sandbox.restore_clone) failed after launch (guest unreachable / net reconfigure) and the same command row was re-enqueued as ONE cold sandbox.create for the same sandbox on the same host (restoreColdFallback.ts). warn: the sandbox still comes up, without the warm memory
  | 'snapshot_state_quarantined' // the host moved a jail's rootfs.ext4 + stop-snap/ (or an orphan restore candidate holding an old-* backup) into .stop-snap-broken-<ns>/ after a restore transaction could not be trusted or rolled back. The next start fetches the published generation; the directory stays until the sandbox is deleted or an operator salvages it, and it is not in disk accounting or eviction
  | 'start_ram_not_restored'  // a start answered running after cold-booting the kept disk (restore=disk_only): files intact, processes and memory from before the stop gone. warn: by design, but the tenant notices (startRestore.ts)
  | 'stop_meta_recovered'     // a start found a kept rootfs but no stop-meta (a wedged-VMM stop from an agent before the disk-only fix) and cold-booted the disk instead of failing. warn: the sandbox is running, only pre-stop process state is lost
  | 'wedged_stop_memory_image_discarded' // a stop's hypervisor stopped answering mid-snapshot and was force-torn down; the host kept the disk as a disk-only stop, so the next start cold-boots it and only process state is lost
  | 'stop_two_trip_unapplied' // error: a two-trip stop completion (hosts.complete_pipelined_stop, api/hosts.ts completeStopInTwoTrips) committed its billing settlement and capacity release without its stopped row. Unreachable while its refusal stands; failed closed (not completed again), so the row needs an operator
  | 'snapshot_epoch_mismatch' // a sandbox.start that owns the lifecycle reported resuming a stop capture other than the row's current one. The start is still recorded (the VM is running and must stay visible); the event is the evidence that the resumed bytes may be older than the latest stop
  | 'template_evict_deferred' // info: a template.evict waited for a CAS materialization that was writing the template's directory, then removed it (flags.template_eviction_serialized, KRTX-4556). The fence working, never an incident; context.deferredMs is the wait. Without the flag the host unlinked the directory under the writer and the materialization failed `rename ... no such file or directory`
  | 'build_failed_terminal'   // template.build_* failed terminally (deterministic) or exhausted BUILD_MAX_ATTEMPTS → template marked 'failed'
  | 'template_build_host_lost_retry' // reconciler: build's target host went 'lost' before claiming the command → re-enqueued on a fresh host
  | 'template_build_host_lost'       // reconciler: build's target host went 'lost' and no retry was possible/left → template terminalized to failed
  | 'template_build_waiting_for_replacement' // reconciler: build host lost + retry budget left but NO healthy replacement host free this cycle → left pending (retry consumed only once a replacement is actually enqueued), within the capacity-wait deadline
  | 'template_build_stalled'  // reconciler terminalized a template stuck in state='building' on a LIVE host whose build_last_output_at went stale past PT_BUILD_STALL_TIMEOUT_MS → state='failed'
  | 'template_ratify_refused'  // a host completed a command naming a template OTHER than the one the command was issued for. The write is refused. Benign causes exist (a stale agent echoing a previous build's id), but the same shape is how one compromised host would repoint another org's template at a manifest of its choosing, so it is recorded at error and carries both ids.
  | 'template_build_rebalanced'      // info: a pending build waiting on a host with no free build slot moved to a host with one (buildScheduler.ts). Never delivered, so never running twice
  | 'template_build_lineage_failing' // warn: an org's build lineage (name minus content hash) failed on this host and succeeded on another in the last 6 h; new builds of it are placed elsewhere. Points at a host defect the build itself does not have
  | 'template_build_never_started'   // reconciler terminalized a build that was delivered but sent no heartbeat for PT_BUILD_START_GRACE_MS → state='failed'
  | 'template_build_stall_detected'  // OBSERVE-ONLY: stall-detector matched a build but enforcement is disabled (rollout gate) — logged, NOT terminalized
  | 'build_output_rejected_obsolete' // /build-logs POST rejected (409): the requesting host has no LIVE producing command for this template — a superseded/historical attempt tried to update current progress/logs
  | 'cgroup_isolation_degraded' // host reports per-VM cgroup isolation unavailable (pt-vms.slice/systemd-run missing) → cordoned by /heartbeat. Deliberately NOT self_test_fail: that kind is in the reconciler's auto-DRAIN allow-list and draining cold-migrates live VMs.
  | 'idle_hard_cap_stop'      // historical: emitted by the removed 7-day override; retained so stored events remain representable
  | 'vol_mount_fenced'        // a volume mount generation another one took over reported what it dropped: the bytes and 1 MiB blocks its unsaved epochs held and the commit they were unsaved since (vol/fencedDrops.ts). Its volume's health names it for the event's retention
  | 'sealing_key_rotated';    // host advertised a DIFFERENT org-secret sealing pubkey than the one on file. Error severity on purpose: it is either a deliberate rotation someone must be able to point at, or the first symptom of a stolen vsock TLS key. Credentials are quarantined (lease → 423) for the trust soak, which is the window this alert has to be read in.

type HostEventSeverity = 'info' | 'warn' | 'error';

interface HostEventInput {
  hostId:     string;
  sandboxId?: string | null;
  kind:       HostEventKind;
  severity:   HostEventSeverity;
  message:    string;
  context?:   Record<string, unknown>;
  // When set, the insert is a no-op if another event with the same
  // (hostId, kind, sandboxId) already landed within this window. Use for
  // transitions that may emit from multiple paths (e.g. /heartbeat +
  // reconciler safety net for host_recovered) — keeps the timeline clean even
  // if both fire. Window in minutes; null/undefined = always insert (default).
  // sandboxId is part of the key so a PER-SANDBOX event stays per-sandbox: see
  // the note on the insert below for what host-only scoping used to hide.
  dedupeWithinMinutes?: number;
}

// The actual insert. Catches everything so a DB hiccup doesn't bubble into the
// calling request path. Returns the row id on success, undefined on failure
// (caller cares about insertion exactly never).
//
// Exported for tests ONLY: the public entry point is recordHostEvent, which is
// deliberately fire-and-forget, so a test that awaits it observes nothing. The
// dedupe window is SQL, and SQL is only provable against a real Postgres —
// hostEvents.dedupe.int.test.ts awaits this directly.
export async function insertEvent(e: HostEventInput): Promise<string | undefined> {
  const id = `evt_${ulid()}`;
  try {
    if (e.dedupeWithinMinutes && e.dedupeWithinMinutes > 0) {
      // INSERT ... WHERE NOT EXISTS. Same-(host, kind, sandbox) within the
      // window suppresses the duplicate; the row is committed atomically with
      // the existence check so two concurrent callers can't both win.
      //
      // sandbox_id IS PART OF THE KEY. It used to suppress on (host, kind)
      // alone, which silently swallowed per-sandbox events: reconciler.ts emits
      // vm_disk_pressure per sandbox with dedupeWithinMinutes=60 and a comment
      // saying "once per hour PER SANDBOX" — but on a host running 29 boxes,
      // the first sandbox over the threshold muted every other one for an hour.
      // Found 2026-07-31 while checking whether a single 100%-full sandbox was
      // really the only one; the events said yes, and only the underlying
      // metadata could confirm it. Alerts you can't trust to be complete are
      // worse than no alerts. Host-scoped kinds pass sandboxId=null and are
      // unaffected — IS NOT DISTINCT FROM makes null match null.
      const mins = Math.floor(e.dedupeWithinMinutes);
      // BUG FIX (found while hard-testing the I2 stall-detector, 2026-07-23):
      // drizzle's raw `sql` template has no column-type awareness, so binding a
      // plain JS object straight to a `::jsonb` cast throws inside the pg driver
      // ('The "string" argument must be of type string ... Received an instance
      // of Object') — silently swallowed by this function's catch-all, so EVERY
      // dedupe'd host_event with a context object (template_build_wedged and
      // every other dedupeWithinMinutes call site in reconciler.ts) was silently
      // failing to insert. The non-dedupe branch below is unaffected — it goes
      // through drizzle's schema-aware `.insert().values()`, which knows the
      // column is jsonb and encodes the object correctly. Pre-stringifying here
      // makes the raw-SQL path do the same thing explicitly.
      const contextJson = e.context ? JSON.stringify(e.context) : null;
      await db.execute(sql`
        INSERT INTO host_events (id, host_id, sandbox_id, kind, severity, message, context, ts)
        SELECT ${id}, ${e.hostId}, ${e.sandboxId ?? null}, ${e.kind}, ${e.severity},
               ${e.message.slice(0, 1024)}, ${contextJson}::jsonb, NOW()
         WHERE NOT EXISTS (
           SELECT 1 FROM host_events
            WHERE host_id = ${e.hostId} AND kind = ${e.kind}
              AND sandbox_id IS NOT DISTINCT FROM ${e.sandboxId ?? null}
              AND ts > NOW() - (${mins} || ' minutes')::interval
         )
      `);
      return id;
    }
    await db.insert(hostEvents).values({
      id,
      hostId:    e.hostId,
      sandboxId: e.sandboxId ?? null,
      kind:      e.kind,
      severity:  e.severity,
      message:   e.message.slice(0, 1024),       // cap so a stack trace can't bloat
      context:   e.context ?? null,
    });
    return id;
  } catch (err) {
    // Throwing here would propagate into whatever called us — usually a
    // /commands/complete handler or a heartbeat. We can't afford to fail
    // those just because the events table is having a moment. Log the
    // miss + carry on; operator can still see the upstream symptoms.
    console.warn('[host-events] insert failed:', (err as any)?.message ?? err);
    return undefined;
  }
}

// ── Better Stack visibility for HANDLED failures ───────────────────────────
// Before this, the CP reported exactly FIVE things to Better Stack: unhandled
// 500s, unhandledRejection, uncaughtException and two cordon cases. Every
// failure the code HANDLES — a failed host command, a failed start, a build
// failure, an archive that couldn't upload, a transfer that couldn't connect —
// went into host_events and nowhere else. That is why 1686 failures over 14
// days (684 transfer, 813 archive-S3, 189 disk-full) were only ever found by
// someone running a SQL query by hand. Every severity='error' event now also
// raises in Better Stack.
//
// Rate-limited PER KIND, because the failure mode this exists to catch is a
// STORM: 250 archive failures an hour would burn the quota and bury the signal
// under its own noise. One event per kind per window, carrying how many were
// suppressed since the last one — so the alert says "this is happening 250x/h",
// which is the number that actually matters.
const CAPTURE_WINDOW_MS = Math.max(0, Number(process.env.PT_EVENT_CAPTURE_WINDOW_MS ?? 5 * 60_000));
const lastCapture = new Map<string, { at: number; suppressed: number }>();

// ── The one kind whose page is keyed PER SANDBOX, on a long window ─────────
//
// A per-KIND window is right for a storm and wrong for a SIEGE.
//
// vm_disk_pressure reports a guest that has filled its own rootfs. It is a real
// signal and it stays an error — 100% used is a sandbox about to fail at
// everything it does, and the operator should hear it. But it is a HELD
// condition, not an event: the guest stays full until someone inside it deletes
// something, and the CP's only lever (freeTempSpaceInvm, reconciler §disk) is a
// /tmp sweep that cannot reclaim the tenant's own data.
//
// MEASURED, prod, the 7 days to 2026-09-02 — and the first cut of this comment
// got the number wrong, so here it is split the way severity actually splits it:
//
//   69 events  86-94%  severity warn   → never paged (shouldCapture drops warn)
//    1 event   95%     severity error  → paged, 2026-08-29
//    1 event   100%    severity error  → paged, 2026-09-02
//
// All 71 are the same sandbox, sbx_01M12R2XWZ…, and in that window the in-guest
// self-heal ran five times and freed 140 KB in total, twice freeing nothing —
// the disk is full of the tenant's own data and freeTempSpaceInvm only sweeps
// /tmp. So the box really is stuck, but "71 pages" was wrong: only the ≥95%
// band pages at all, and it did so twice here.
//
// THE FIX IS STILL RIGHT, FOR THE CASE THIS WINDOW HAPPENED NOT TO CONTAIN. The
// reconciler emits per sandbox once an hour (dedupeWithinMinutes = 60) and the
// 5-minute per-kind capture window never binds at that cadence — so a box that
// SITS at 96% pages every hour for as long as it sits there, ~168 times a week,
// each page carrying the sentence before it. This box spent most of the window
// at 91%, in the warn band, which is why the count is 2 rather than 168. Better
// Stack's "10th occurrence of Error" rollup is from the issue's whole lifetime,
// which is longer than the 7-day host_events retention this was measured over.
//
// Worth stating plainly because it bounds the benefit: against the 7 days above
// this change suppresses NOTHING — 95% and 100% are different bands and both
// still page. It earns its place on the sustained-critical case, not on this one.
//
// So the ROW keeps its hourly cadence — the timeline must stay complete, which
// is the whole lesson of the sandbox_id dedupe fix above — and only the PAGE is
// narrowed. Same trade the host-agent makes for the frozen-capture refusal
// (capture_page_dedupe.go): keep the record, narrow the page, and key it so
// that a DIFFERENT box going critical still pages immediately rather than
// hiding inside the first box's open window.
//
// A new band on the same box also pages: 86% and 99% are different facts, and
// the second is the one that says this is not stabilising.
const PER_SANDBOX_PAGE_WINDOW_MS: Record<string, number> = {
  vm_disk_pressure: Math.max(0, Number(process.env.PT_VM_DISK_PAGE_WINDOW_MS ?? 24 * 3_600_000)),
};

// The band a %-used lands in, so a box crossing from 'critical' into 'full'
// re-pages. Bucketed rather than exact: a guest that oscillates 97/98/99 is one
// fact, and keying on the raw integer would page three times for it.
function pressureBand(context: Record<string, unknown> | undefined): string {
  const pct = Number((context as any)?.usedPct);
  if (!Number.isFinite(pct)) return 'unknown';
  return pct >= 99 ? 'full' : pct >= 95 ? 'critical' : 'high';
}

// Exported for tests: the decision is pure, the transport is not.
//
// `sandboxId` and `band` are optional and ignored for every kind that is not in
// PER_SANDBOX_PAGE_WINDOW_MS, so the storm-collapse behaviour every other kind
// depends on is unchanged — including its "suppressed since last" count, which
// is the number that says how often a storm is really happening.
export function shouldCapture(
  kind: string,
  severity: string,
  now: number,
  sandboxId?: string | null,
  band?: string,
): { send: boolean; suppressed: number } {
  if (severity !== 'error') return { send: false, suppressed: 0 };
  const perSandboxWindow = PER_SANDBOX_PAGE_WINDOW_MS[kind];
  const key = perSandboxWindow === undefined
    ? kind
    : `${kind} ${sandboxId ?? ''} ${band ?? ''}`;
  const window = perSandboxWindow ?? CAPTURE_WINDOW_MS;
  const seen = lastCapture.get(key);
  if (seen && now - seen.at < window) {
    seen.suppressed++;
    return { send: false, suppressed: seen.suppressed };
  }
  const suppressed = seen?.suppressed ?? 0;
  lastCapture.set(key, { at: now, suppressed: 0 });
  return { send: true, suppressed };
}

export function _resetCaptureWindows(): void { lastCapture.clear(); }

function captureHostEvent(e: HostEventInput, eventId: string | undefined): void {
  try {
    const { send, suppressed } = shouldCapture(
      e.kind, e.severity, Date.now(), e.sandboxId, pressureBand(e.context),
    );
    if (!send) return;
    // The message is the fingerprint: Better Stack groups by it, so leading
    // with the kind keeps ONE issue per failure class, not one per sandbox.
    captureException(new Error(`[${e.kind}] ${e.message.slice(0, 300)}`), {
      kind: e.kind,
      hostId: e.hostId,
      sandboxId: e.sandboxId ?? null,
      hostEventId: eventId ?? null,
      suppressedSinceLast: suppressed,
      ...(e.context ?? {}),
    });
  } catch {
    // Reporting must never break the thing it is reporting on.
  }
}

/**
 * Record an event, non-blocking.  The promise is detached on purpose —
 * the caller MUST NOT await it.  Use this from any failure-handling
 * branch where you want a permanent audit trail.
 */
export function recordHostEvent(e: HostEventInput): void {
  // fire-and-forget; insertEvent already swallows its own errors
  insertEvent(e).then((id) => captureHostEvent(e, id)).catch(() => {});
}
