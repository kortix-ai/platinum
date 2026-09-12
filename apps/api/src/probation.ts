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
// Verification is a non-blocking state machine, NOT a blocking wait: a cold
// first boot on a new host can take minutes (S3 pull of the whole rootfs), and
// the reconciler cycle must not stall behind it. Each pass evaluates whatever
// is in flight, then starts at most a couple of new probes.

import { db } from './db/client';
import { sandboxes, templates, hosts } from './db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { scheduleOnHost, releaseCapacity } from './scheduler';
import { enqueueHostCommand } from './hostCommandPolicy';
import { regionScope } from './regionSql';
import { wakeHost } from './commandWake';

// Same internal org the seed baker uses, so a probe is excluded from billing,
// from /status' user-facing counts, and from org quota — everything already
// filters on this id.
export const PROBATION_ORG_ID = 'org_pool_warm_internal';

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
};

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
                       - 'probationAttemptAt' - 'probationFailures')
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

// Evaluate probes already in flight.
async function evaluateInFlight(): Promise<void> {
  const probes = await db.execute(sql`
    SELECT s.id, s.host_id, s.state, s.cpu, s.ram_mb, s.disk_gb,
           (extract(epoch from now() - s.created_at) * 1000)::bigint AS age_ms
      FROM ${sandboxes} s
     WHERE s.deleted_at IS NULL
       AND COALESCE(s.metadata->>'probationProbe', '') = 'true'`);

  for (const raw of probes as any[]) {
    const p: ProbeRow = {
      id: raw.id, host_id: raw.host_id, state: raw.state,
      cpu: Number(raw.cpu), ram_mb: Number(raw.ram_mb), disk_gb: Number(raw.disk_gb),
      age_ms: Number(raw.age_ms),
    };
    if (p.state === 'running') {
      await passHost(p.host_id, p.id, p.age_ms);
      await teardownProbe(p);
      continue;
    }
    // Terminal failure states from the create path.
    if (p.state === 'failed-start' || p.state === 'failed' || p.state === 'error') {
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

// Start probes on hosts that are cordoned for probation and have none running.
async function startVerifications(): Promise<void> {
  const candidates = await db.execute(sql`
    SELECT h.id
      FROM ${hosts} h
     WHERE h.state = 'ready'
       AND COALESCE(h.metadata->>'cordonReason', '') = 'probation'
       AND extract(epoch from now() - h.last_heartbeat) < 60
       AND ${regionScope(sql`h.region`)}
       -- not already being probed
       AND NOT EXISTS (
         SELECT 1 FROM ${sandboxes} s
          WHERE s.host_id = h.id AND s.deleted_at IS NULL
            AND COALESCE(s.metadata->>'probationProbe', '') = 'true'
       )
       -- and past the backoff since the last attempt
       AND (h.metadata->>'probationAttemptAt' IS NULL
            OR (h.metadata->>'probationAttemptAt')::timestamptz
                 < now() - ${sql.raw(`interval '${Math.round(RETRY_BACKOFF_MS / 1000)} seconds'`)})
     ORDER BY h.last_heartbeat DESC
     LIMIT ${MAX_PROBES_PER_PASS}`);

  if (!(candidates as any[]).length) return;

  // Smallest ready chunked template in the fleet: the cheapest full exercise of
  // S3 → CAS → local rootfs → boot. It must have a manifest, or the host-agent's
  // CAS materializer is bypassed entirely and the probe proves nothing about
  // the subsystem that actually failed.
  const [tpl] = await db.select().from(templates)
    .where(and(eq(templates.state, 'ready'), sql`${templates.manifestS3Key} IS NOT NULL`))
    .orderBy(sql`COALESCE(total_size_bytes, 9223372036854775807) ASC`)
    .limit(1);
  if (!tpl) {
    console.warn('[probation] no chunked ready template available — cannot verify any host');
    return;
  }

  for (const row of candidates as any[]) {
    const hostId = row.id as string;
    // Stamp the attempt FIRST. If anything below throws, the backoff still
    // applies and we cannot hot-loop boots against a broken host.
    await db.execute(sql`
      UPDATE ${hosts}
         SET metadata = COALESCE(metadata, '{}'::jsonb)
                        || jsonb_build_object('probationAttemptAt', now()::text)
       WHERE id = ${hostId}`);

    // allowCordoned: this is the one caller permitted to place on a cordoned
    // host — proving the cordon can be lifted is its entire purpose.
    const placement = await scheduleOnHost(hostId, {
      cpu: PROBE_CPU, ramMb: PROBE_RAM_MB, diskGb: PROBE_DISK_GB, allowCordoned: true,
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
            kernelPath: tpl.kernelPath,
            rootfsPath: tpl.rootfsPath,
            volumes: [],
            envVars: {},
            templateId: tpl.id,
            manifestS3Key: tpl.manifestS3Key ?? undefined,
            totalSizeBytes: tpl.totalSizeBytes ?? undefined,
          },
        }, tx);
      });
      wakeHost(placement.hostId);
      console.log(`[probation] probing host ${hostId} with ${probeId} (template ${tpl.id})`);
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
