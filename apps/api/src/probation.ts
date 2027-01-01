// A host must EARN the right to run customer work. It may not simply declare
// itself ready and be believed.
//
// PROD 2026-08-05, node-2's replacement (.125), during its own installation:
//
//     20:03:09  host_lost           (reboot)
//     20:09:44  host_recovered      (agent's HTTP listener came back)
//     20:09:51  sandbox.create ×3 + warm_pool_fail ×3   ← SEVEN seconds later
//     20:09:58  boot_health_cordon
//     20:10:47  MORE work placed — 49s AFTER the cordon
//
// Two independent defects. First, the lost → ready auto-revert in
// /:id/heartbeat treats one heartbeat as proof of readiness, but a heartbeat
// only proves the agent's listener is up — not that it can reach S3, materialize
// a template, or boot a guest. The CAS on a freshly-installed box is cold and
// the agent was still starting, so every placement died mid-materialize
// ('context canceled'). Second, the cordon that followed did not actually stop
// placement: scheduleOnHost() — the named-host path used by the seed baker,
// admin-pinned creates, and replica placement — never read metadata.cordoned.
// That is fixed at its source in scheduler.ts; this module fixes the first.
//
// The rule here: a host coming back from 'lost' lands CORDONED with
// cordonReason='probation', and the ONLY thing that lifts it is booting a real
// sandbox on that host, through the real customer path, and watching it reach
// 'running'. The auto-uncordon step in reconciler.ts deliberately refuses to
// clear a probation cordon, because it clears on the ABSENCE of failures — and
// a cordoned host is given no work, so absence is guaranteed and proves nothing.
//
// The probe prefers a CHUNKED template (S3 -> CAS -> local rootfs -> boot),
// because the materialize path is what failed on .125. A control plane with no
// S3 configured never has one: every build stays host-pinned ("chunk-upload
// skipped: S3 not configured"). There the probe boots a ready template whose
// rootfs is already ON that host, which is the exact path a customer create on
// that host would take. Only when neither exists does the host stay cordoned,
// and then it says so in metadata.probationBlocked and in a host event instead
// of waiting in silence for an operator to notice.
//
// Verification is a non-blocking state machine, NOT a blocking wait: a cold
// first boot on a new host can take minutes (S3 pull of the whole rootfs), and
// the reconciler cycle must not stall behind it. Each pass evaluates whatever
// is in flight, then starts at most a couple of new probes.

import { db } from './db/client';
import { sandboxes, templates, hosts } from './db/schema';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { scheduleOnHost, releaseCapacity } from './scheduler';
import { enqueueHostCommand } from './hostCommandPolicy';
import { regionScope } from './regionSql';
import { wakeHost } from './commandWake';
import { residencySql } from './templateResidency';
import { guestKernelMatchSql } from './guestKernel';
import { templatePresenceSql } from './hostTemplatePresence';

// Same internal org the seed baker uses, so a probe is excluded from billing,
// from /status' user-facing counts, and from org quota — everything already
// filters on this id.
const PROBATION_ORG_ID = 'org_pool_warm_internal';

// A probe is sized to be the CHEAPEST thing that still proves the real path:
// it must pull the rootfs out of S3/CAS onto local disk and boot a guest.
const PROBE_CPU = 1;
const PROBE_RAM_MB = 1024;
const PROBE_DISK_GB = 5;

// Generous on purpose. A brand-new host has an empty CAS, so the first
// materialize downloads the entire rootfs; on a multi-GB template over a
// saturated NIC that is minutes, not seconds. Being impatient here would fail
// a healthy host and keep it out of the fleet.
const PROBE_TIMEOUT_MS = 8 * 60_000;

// After a failed probe, wait before re-probing. A host that is genuinely broken
// (bad disk, no S3 route) would otherwise burn a boot every cycle forever.
const RETRY_BACKOFF_MS = 10 * 60_000;

// At most this many hosts probed per pass. Probes are real VMs; a fleet-wide
// event (CP restart, network partition recovering) must not stampede.
const MAX_PROBES_PER_PASS = 2;

// One pass at a time in this process. The pass issues real creates, and a
// second concurrent pass would double-probe the same host.
let passInFlight = false;

type ProbeRow = {
  id: string;
  host_id: string;
  state: string;
  cpu: number;
  ram_mb: number;
  disk_gb: number;
  age_ms: number;
  template_id: string;
  error_message: string | null;
};

// A probe that dies because the TEMPLATE's published objects are gone says
// nothing about the host. PROD 2026-09-22: node-1 came back from 'lost' and
// failed six probes in a row with "cas.materialize manifest read: The specified
// key does not exist." — the smallest ready template's manifest was missing
// from S3, so every probe on every host would have failed the same way and the
// host stayed cordoned for no host-side reason.
const TEMPLATE_FAULT = /manifest read|NoSuchKey|specified key does not exist|no such key/i;

// Templates that produced a TEMPLATE_FAULT, skipped by the selector until the
// entry expires. In-process only: a CP restart re-tries them once, which costs
// one probe, not a false cordon.
const TEMPLATE_SKIP_MS = 6 * 60 * 60_000;
const skippedTemplates = new Map<string, number>();

function activeSkips(now = Date.now()): string[] {
  for (const [id, until] of skippedTemplates) if (until <= now) skippedTemplates.delete(id);
  return [...skippedTemplates.keys()];
}

// Tear a probe down: stop the guest, free the reservation, tombstone the row.
// Best-effort by design — if the delete command never lands, the orphan reaper
// sweeps it. What must NOT leak is the capacity reservation, since a host whose
// allocation never comes back slowly stops accepting work.
async function teardownProbe(p: ProbeRow): Promise<void> {
  try {
    await enqueueHostCommand({
      destroys: 'probation-probe-teardown',
      hostId: p.host_id,
      sandboxId: p.id,
      op: 'sandbox.delete',
      payload: { sandboxId: p.id },
    });
    wakeHost(p.host_id);
  } catch (e: any) {
    console.warn(`[probation] could not enqueue delete for probe ${p.id}: ${e?.message ?? e}`);
  }
  try {
    // DESTROY(probation-probe-teardown): a CP-owned probe VM booted seconds ago
    // to test a cordoned host. Never a customer row, never backed up.
    await db.execute(sql`
      UPDATE ${sandboxes} SET state = 'deleted', deleted_at = now()
       WHERE id = ${p.id} AND deleted_at IS NULL`);
    await releaseCapacity(p.host_id, p.cpu, p.ram_mb, p.disk_gb);
  } catch (e: any) {
    console.warn(`[probation] could not tombstone probe ${p.id}: ${e?.message ?? e}`);
  }
}

// PASS: the host booted a real guest. Lift the cordon and let it take work.
async function passHost(hostId: string, probeId: string, ageMs: number): Promise<void> {
  const cleared = await db.execute(sql`
    UPDATE ${hosts}
       SET metadata = (COALESCE(metadata, '{}'::jsonb)
                       - 'cordoned' - 'cordonReason' - 'cordonedAt' - 'cordonAlertedAt'
                       - 'probationAttemptAt' - 'probationFailures'
                       - 'probationBlocked' - 'probationBlockedAt')
     WHERE id = ${hostId}
       AND COALESCE(metadata->>'cordonReason', '') = 'probation'
    RETURNING id`);
  if (!(cleared as any[]).length) return;   // reason changed under us; leave it alone
  const secs = Math.round(ageMs / 1000);
  const msg = `host verified: booted a real sandbox in ${secs}s → returned to scheduling`;
  console.log(`[probation] VERIFIED host ${hostId} — ${msg} (probe ${probeId})`);
  const { recordHostEvent } = await import('./hostEvents');
  recordHostEvent({
    hostId,
    kind: 'host_verified',
    severity: 'info',
    message: msg,
    context: { probeId, bootSeconds: secs },
  });
}

// FAIL: the probe did not boot. Stay cordoned — this is the whole point.
async function failHost(hostId: string, probeId: string, why: string): Promise<void> {
  const upd = await db.execute(sql`
    UPDATE ${hosts}
       SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
             'probationFailures',
             (COALESCE((metadata->>'probationFailures')::int, 0) + 1)::text)
     WHERE id = ${hostId}
       AND COALESCE(metadata->>'cordonReason', '') = 'probation'
    RETURNING (metadata->>'probationFailures')::int AS n`);
  const n = Number((upd as any[])[0]?.n ?? 1);
  const msg = `host failed verification (attempt ${n}): ${why} — staying cordoned, no workloads placed`;
  console.warn(`[probation] FAILED host ${hostId} — ${msg} (probe ${probeId})`);
  const { recordHostEvent } = await import('./hostEvents');
  // An ACTUAL error: a host in the fleet cannot boot a guest. It is also
  // self-limiting — the probe only re-runs after RETRY_BACKOFF_MS, so this
  // cannot become a per-cycle page. Nothing customer-facing broke, because the
  // cordon held the whole time.
  recordHostEvent({
    hostId,
    kind: 'probation_failed',
    severity: 'error',
    message: msg,
    context: { probeId, attempt: n, reason: why },
  });
}

// The probe template, not the host, is broken: skip that template, take the
// attempt back so the host is re-probed with another template on the next
// pass instead of after RETRY_BACKOFF_MS, and do not count a failure.
async function discardTemplateFault(p: ProbeRow): Promise<void> {
  skippedTemplates.set(p.template_id, Date.now() + TEMPLATE_SKIP_MS);
  console.warn(`[probation] probe ${p.id} on ${p.host_id} failed on template ${p.template_id}, not the host `
    + `(${(p.error_message ?? '').slice(0, 200)}) — skipping that template and re-probing`);
  await teardownProbe(p);
  await db.execute(sql`
    UPDATE ${hosts}
       SET metadata = COALESCE(metadata, '{}'::jsonb) - 'probationAttemptAt'
     WHERE id = ${p.host_id}
       AND COALESCE(metadata->>'cordonReason', '') = 'probation'`);
}

/** The row test "this sandbox is a probation probe". It is the predicate of the
 *  partial index sandboxes_probation_probe_idx
 *  (migrations/2026-10-28-sandboxes-probation-probe-index.sql) and both queries
 *  below state it verbatim: without the index the in-flight scan read every live
 *  sandbox's metadata and did not finish inside prod's 30 s statement_timeout. */
export const PROBATION_PROBE_SQL = `(s.metadata ->> 'probationProbe') = 'true'`;

// Evaluate probes already in flight.
async function evaluateInFlight(): Promise<void> {
  const probes = await db.execute(sql`
    SELECT s.id, s.host_id, s.state, s.cpu, s.ram_mb, s.disk_gb, s.template_id, s.error_message,
           (extract(epoch from now() - s.created_at) * 1000)::bigint AS age_ms
      FROM ${sandboxes} s
     WHERE s.deleted_at IS NULL
       AND (s.metadata ->> 'probationProbe') = 'true'`);

  for (const raw of probes as any[]) {
    const p: ProbeRow = {
      id: raw.id, host_id: raw.host_id, state: raw.state,
      cpu: Number(raw.cpu), ram_mb: Number(raw.ram_mb), disk_gb: Number(raw.disk_gb),
      age_ms: Number(raw.age_ms),
      template_id: raw.template_id, error_message: raw.error_message ?? null,
    };
    if (p.state === 'running') {
      await passHost(p.host_id, p.id, p.age_ms);
      await teardownProbe(p);
      continue;
    }
    // Terminal failure states from the create path.
    if (p.state === 'failed-start' || p.state === 'failed' || p.state === 'error') {
      if (p.error_message && TEMPLATE_FAULT.test(p.error_message)) {
        await discardTemplateFault(p);
        continue;
      }
      await failHost(p.host_id, p.id, `probe sandbox reached state '${p.state}'`);
      await teardownProbe(p);
      continue;
    }
    // Never became anything. A host that cannot finish a boot in 8 minutes is
    // not fit to take a customer's sandbox.
    if (p.age_ms > PROBE_TIMEOUT_MS) {
      await failHost(p.host_id, p.id, `probe stuck in '${p.state}' for ${Math.round(p.age_ms / 60000)}min`);
      await teardownProbe(p);
    }
  }
}

type ProbeTemplate = {
  id: string; kernel_path: string; rootfs_path: string; manifest_s3_key: string | null;
  total_size_bytes: number | string | null; manifest_s3_bucket: string | null;
};

// A ready template whose rootfs is already on THIS host: pinned to it by its
// build (templates.host_id), or listed with hasRootfs in the host's own
// templatePresence (pre-baked templates with no pin). Booting one still drives
// the real create path end to end (placement, tap, cloud-hypervisor, in-VM
// agent reaching 'running'); it only skips the S3 fetch, which on a control
// plane with no chunked template no customer create would perform either.
// Presence-confirmed first: a host_id pin can outlive an evicted rootfs.
async function hostLocalTemplate(hostId: string, skip: string[]): Promise<ProbeTemplate | undefined> {
  const dir = sql`split_part(split_part(t.rootfs_path, '/templates/', 2), '/', 1)`;
  const presence = templatePresenceSql(sql`h.metadata`, sql`h.template_presence`);
  const present = sql`EXISTS (
    SELECT 1 FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(${presence}->'templates') = 'array'
                  THEN ${presence}->'templates' ELSE '[]'::jsonb END) p
     WHERE p->>'name' = ${dir} AND COALESCE((p->>'hasRootfs')::boolean, false))`;
  const [tpl] = await db.execute(sql`
    SELECT t.id, t.kernel_path, t.rootfs_path, NULL::text AS manifest_s3_key, t.total_size_bytes,
           NULL::text AS manifest_s3_bucket
      FROM ${templates} t, ${hosts} h
     WHERE h.id = ${hostId}
       AND t.state = 'ready'
       AND t.manifest_s3_key IS NULL
       AND (t.host_id = h.id OR ${present})
       AND ${guestKernelMatchSql(sql`h.guest_kernel`, sql`t.guest_kernel`)}
       ${skip.length ? sql`AND t.id NOT IN (${sql.join(skip.map((id) => sql`${id}`), sql`, `)})` : sql``}
     ORDER BY ${present} DESC,
              EXISTS (SELECT 1 FROM ${sandboxes} s
                       WHERE s.template_id = t.id
                         AND s.state = 'running' AND s.deleted_at IS NULL
                         AND s.org_id <> ${PROBATION_ORG_ID}
                         AND s.created_at > now() - interval '7 days') DESC,
              COALESCE(t.total_size_bytes, 9223372036854775807) ASC
     LIMIT 1`) as ProbeTemplate[];
  return tpl;
}

// Nothing can be booted on this host, so nothing can verify it. It stays
// cordoned: lifting on a heartbeat window or the agent's start-up self-test
// would be the absence-of-failure proof this module exists to refuse (a host
// lost to a network blip never re-runs its self-test). What it must not be is
// silent. The reason goes on the host row, where the dashboard and an operator
// reading metadata see it, and into one host event per episode.
async function blockHost(hostId: string, s3Off: boolean): Promise<void> {
  const why = (s3Off ? 'S3 is not configured on this host, so no template is chunked, ' : 'no chunked ready template is readable in this region ')
    + 'and no ready template is resident on this host — no probe can boot here. Build a template on this host '
    + '(or configure PT_S3_*), or lift it with POST /v1/admin/hosts/:id/uncordon';
  console.warn(`[probation] cannot verify host ${hostId}: ${why}`);
  const first = await db.execute(sql`
    UPDATE ${hosts}
       SET metadata = COALESCE(metadata, '{}'::jsonb)
                      || jsonb_build_object('probationBlocked', ${why}::text, 'probationBlockedAt', now()::text)
     WHERE id = ${hostId}
       AND COALESCE(metadata->>'cordonReason', '') = 'probation'
       AND (metadata->>'probationBlocked') IS DISTINCT FROM ${why}::text
    RETURNING id`);
  if (!(first as any[]).length) return;   // already announced for this episode
  const { recordHostEvent } = await import('./hostEvents');
  // error, like probation_failed: a host is out of the fleet and will stay out
  // until a person acts. Emitted once per episode, so it cannot page per cycle.
  recordHostEvent({
    hostId,
    kind: 'probation_blocked',
    severity: 'error',
    message: `host cannot be verified: ${why}`,
    context: { s3Configured: !s3Off },
  });
}

// Start probes on hosts that are cordoned for probation and have none running.
async function startVerifications(): Promise<void> {
  const candidates = await db.execute(sql`
    SELECT h.id, h.guest_kernel, h.metadata->>'s3Configured' AS s3_configured
      FROM ${hosts} h
     WHERE h.state = 'ready'
       AND COALESCE(h.metadata->>'cordonReason', '') = 'probation'
       AND extract(epoch from now() - h.last_heartbeat) < 60
       AND ${regionScope(sql`h.region`)}
       -- not already being probed
       AND NOT EXISTS (
         SELECT 1 FROM ${sandboxes} s
          WHERE s.host_id = h.id AND s.deleted_at IS NULL
            AND (s.metadata ->> 'probationProbe') = 'true'
       )
       -- and past the backoff since the last attempt
       AND (h.metadata->>'probationAttemptAt' IS NULL
            OR (h.metadata->>'probationAttemptAt')::timestamptz
                 < now() - ${sql.raw(`interval '${Math.round(RETRY_BACKOFF_MS / 1000)} seconds'`)})
     -- No LIMIT: the cap is on probes STARTED, below. A host with nothing it
     -- can boot is blocked without spending an attempt, so it is never backed
     -- off and would come first again every pass; capping candidates here let
     -- two such hosts starve a bootable one forever.
     ORDER BY h.last_heartbeat DESC`);

  if (!(candidates as any[]).length) return;

  // Smallest ready chunked template in the fleet: the cheapest full exercise of
  // S3 → CAS → local rootfs → boot. It must have a manifest, or the host-agent's
  // CAS materializer is bypassed entirely and the probe proves nothing about
  // the subsystem that actually failed.
  //
  // It must also be readable HERE. The catalogue is global, and a host
  // materializes from its own region's bucket unless the payload names another.
  // PROD 2026-09-22: the eu-west CP picked a 512 MB us-east template (manifest
  // in platinum-prod-us, no eu-west copy) and sent no bucket, so node-1 looked
  // for it in platinum-production and every probe died on "manifest read: The
  // specified key does not exist". Same rule, and the same helper, as the
  // prewarm pass and the create path.
  //
  // Among resident templates, one another host created a running sandbox from
  // in the last week ranks first; size breaks ties.
  //
  // And it must boot on THIS host's guest kernel (guestKernel.ts), so it is
  // picked per host: a template built for another kernel never reaches
  // vsock-ready, and the probe would fail a healthy host.
  //
  // With none (no S3 on this control plane, or every chunked template skipped,
  // foreign or for another kernel), each host falls back to a template
  // resident on it.
  const skip = activeSkips();
  const residency = residencySql(sql`t`);
  const pickTemplate = async (hostKernel: string | null) => ((await db.execute(sql`
    SELECT t.id, t.kernel_path, t.rootfs_path, t.manifest_s3_key, t.total_size_bytes,
           ${residency.bucket} AS manifest_s3_bucket
      FROM ${templates} t
     WHERE t.state = 'ready'
       AND t.manifest_s3_key IS NOT NULL
       AND ${residency.resident}
       AND ${guestKernelMatchSql(sql`${hostKernel}::text`, sql`t.guest_kernel`)}
       ${skip.length ? sql`AND t.id NOT IN (${sql.join(skip.map((id) => sql`${id}`), sql`, `)})` : sql``}
     ORDER BY EXISTS (SELECT 1 FROM ${sandboxes} s
                       WHERE s.template_id = t.id
                         AND s.state = 'running' AND s.deleted_at IS NULL
                         AND s.org_id <> ${PROBATION_ORG_ID}
                         AND s.created_at > now() - interval '7 days') DESC,
              COALESCE(t.total_size_bytes, 9223372036854775807) ASC
     LIMIT 1`)) as ProbeTemplate[])[0];

  let attempted = 0;
  for (const row of candidates as any[]) {
    if (attempted >= MAX_PROBES_PER_PASS) break;
    const hostId = row.id as string;
    const tpl = (await pickTemplate(row.guest_kernel ?? null)) ?? await hostLocalTemplate(hostId, skip);
    if (!tpl) {
      await blockHost(hostId, row.s3_configured === 'false');
      continue;
    }
    // Stamp the attempt FIRST. If anything below throws, the backoff still
    // applies and we cannot hot-loop boots against a broken host.
    await db.execute(sql`
      UPDATE ${hosts}
         SET metadata = (COALESCE(metadata, '{}'::jsonb) - 'probationBlocked' - 'probationBlockedAt')
                        || jsonb_build_object('probationAttemptAt', now()::text)
       WHERE id = ${hostId}`);
    attempted++;

    // allowCordoned: this is the one caller permitted to place on a cordoned
    // host — proving the cordon can be lifted is its entire purpose.
    // The host's own kernel: pickTemplate chose a template for it. Without it,
    // placement.unreported_guest_kernel would read the probe as a legacy-kernel
    // boot and refuse every host that stages another kernel.
    const placement = await scheduleOnHost(hostId, {
      cpu: PROBE_CPU, ramMb: PROBE_RAM_MB, diskGb: PROBE_DISK_GB, allowCordoned: true,
      guestKernel: row.guest_kernel ?? null,
    });
    if (!placement) {
      console.warn(`[probation] host ${hostId} has no capacity for a probe; will retry after backoff`);
      continue;
    }

    const probeId = `sbx_${ulid()}`;
    try {
      await db.transaction(async (tx) => {
        await tx.insert(sandboxes).values({
          id: probeId,
          orgId: PROBATION_ORG_ID,
          templateId: tpl.id,
          hostId: placement.hostId,
          state: 'provisioning',
          cpu: PROBE_CPU, ramMb: PROBE_RAM_MB, diskGb: PROBE_DISK_GB,
          vsockCid: placement.vsockCid,
          metadata: { pool: true, probationProbe: true },
        });
        await enqueueHostCommand({
          hostId: placement.hostId,
          sandboxId: probeId,
          op: 'sandbox.create',
          payload: {
            sandboxId: probeId,
            cpu: PROBE_CPU, ramMb: PROBE_RAM_MB, diskGb: PROBE_DISK_GB,
            vsockCid: placement.vsockCid,
            kernelPath: tpl.kernel_path,
            rootfsPath: tpl.rootfs_path,
            envVars: {},
            templateId: tpl.id,
            // Absent for a host-local template, exactly as the create path
            // sends it: the agent boots the rootfs already on its disk.
            manifestS3Key: tpl.manifest_s3_key ?? undefined,
            ...(tpl.manifest_s3_bucket ? { manifestS3Bucket: tpl.manifest_s3_bucket } : {}),
            totalSizeBytes: tpl.total_size_bytes == null ? undefined : Number(tpl.total_size_bytes),
          },
        }, tx);
      });
      wakeHost(placement.hostId);
      console.log(`[probation] probing host ${hostId} with ${probeId} (template ${tpl.id}`
        + `${tpl.manifest_s3_key ? '' : ', host-local'})`);
    } catch (e: any) {
      console.warn(`[probation] could not start probe on ${hostId}: ${e?.message ?? e}`);
      await releaseCapacity(hostId, PROBE_CPU, PROBE_RAM_MB, PROBE_DISK_GB);
    }
  }
}

export async function verifyProbationHosts(): Promise<void> {
  if (passInFlight) return;
  passInFlight = true;
  try {
    await evaluateInFlight();
    await startVerifications();
  } catch (e: any) {
    // Never let a verification problem break the reconciler cycle that calls us.
    console.warn(`[probation] pass failed: ${e?.message ?? e}`);
  } finally {
    passInFlight = false;
  }
}
