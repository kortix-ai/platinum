// Internal host-agent endpoints.
// The host agent uses these to register, heartbeat, and poll/complete commands.

import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { hosts, hosts as hostsTable, hostCommands, sandboxes, auditEvents, apiKeys } from '../db/schema';
import { eq, and, sql, ne, inArray } from 'drizzle-orm';
import { ulid } from 'ulid';
import { releaseCapacity } from '../scheduler';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { BUILD_MAX_ATTEMPTS, isBuildOp, isTerminalBuildFailure, buildLogsForCompletion, isBenignCommandFailure } from '../buildRetry';
import { BUILD_PRODUCING_OPS_SQL } from '../buildOps';
import { desiredSnapshotNames } from '../seedBaker';
import { sha256Hex, b32 } from '../crypto';
import type { AuthCtx } from '../auth';
import { cgroupIsolationCordon } from './cgroupIsolation';
import { getAdminOrgId } from '../auth';

const RegisterBody = z.object({
  id: z.string().optional(),
  region: z.string(),
  zone: z.string(),
  publicIp: z.string(),
  internalIp: z.string().optional(),
  cpuTotal: z.number().int(),
  ramTotalMb: z.number().int(),
  diskTotalGb: z.number().int(),
  agentVersion: z.string(),
  metadata: z.record(z.unknown()).default({}),
  gpuTotal: z.number().int().default(0),
  // Snapshot-compatibility family — host-agent-computed string that
  // hashes (cpu_vendor, microarch, region) into a stable group. See
  // hosts/host-agent/internal/family/. CP refuses cross-family
  // migrations up front so we never start a fetch_snap to a target
  // whose CPUID can't satisfy CH's bitwise-subset check. Empty for
  // host-agents older than this column — those keep no-cross-host-
  // migration legacy behaviour.
  family: z.string().max(64).optional(),
  // Provider provenance — host-agent sets these from its env when booted
  // via the unified host-install.sh. Empty for manually-deployed hosts.
  provider:           z.string().optional(),
  providerInstanceId: z.string().optional(),
  providerRegion:     z.string().optional(),
  providerId:         z.string().optional(),
  // Lifecycle phase. install.sh fires `installing` BEFORE running the
  // bootstrap stages — the host appears in the dashboard immediately
  // so the operator can see "yes, my command is being executed". Doesn't
  // consume the bootstrap token or mint a host api key (those happen
  // when host-agent later POSTs without `phase` after reboot). install.sh
  // can post `installing` repeatedly with the same token to update
  // metadata.installStage as it progresses through stages 1..10.
  // Omit for the normal host-agent register (back-compat, default flow).
  phase: z.enum(['installing']).optional(),
  // Free-form progress hint when phase='installing' — install.sh posts
  // "1/10 apt", "4/10 grub", etc. Surfaced in the dashboard so operators
  // see what step the install is on rather than just "installing for 4 min".
  installStage: z.string().max(120).optional(),
  // Reflink/CoW support probe + auto-rootfs-sizing capability — report-only,
  // TRI-STATE (absent = UNKNOWN, never coerced to false). A host-agent that
  // already knows its answer at boot (before its first heartbeat) can report
  // it here; see HeartbeatBody below for the full rationale and the
  // dedicated hosts columns these land in (schema.ts, never metadata).
  reflinkSupported:   z.boolean().optional(),
  reflinkProbeError:  z.string().max(500).optional(),
  autoRootfsSizing:   z.boolean().optional(),
});

const HeartbeatBody = z.object({
  cpuAllocated: z.number().int().optional(),
  ramAllocatedMb: z.number().int().optional(),
  diskAllocatedGb: z.number().int().optional(),
  // Host-agent reports the sandbox IDs it currently has CH processes for.
  // The control plane replies with the subset that should be killed off
  // (DB says the row is deleted or moved to another host). Belt-and-braces
  // for the orphan-CH leak that drives the host OOM cycle when a sandbox
  // delete races a host-agent restart.
  ownedSandboxes: z.array(z.string()).optional(),
  // Host-agent enumerates jaildirs on disk that are NOT in its in-memory
  // vms[] map (i.e. nothing is using them right now). The CP replies with
  // the subset that's safe to hard-delete: any sandbox whose DB row is gone
  // OR is state=deleted/failed-start older than 30 min. Without this, stale
  // jaildirs accumulated forever (3915 dirs / ~500 GiB on h2 at writing).
  diskJailDirs: z.array(z.string()).optional(),
  // Actual host CPU% over the last heartbeat interval (host-agent reads
  // /proc/stat deltas). This is the only signal that distinguishes "sold
  // a lot of tickets" (cpu_allocated) from "passengers actually flying".
  // The scheduler uses it to refuse new placements when the host is
  // genuinely saturated, regardless of overcommit math.
  cpuUsedPct: z.number().min(0).max(100).optional(),
  // Steal slice of cpu_used_pct, reported separately so the dashboard can
  // show "99% on this host, BUT 93 of those points are hypervisor steal
  // (noisy neighbour)" rather than letting an operator misread it as
  // "our processes are saturating the box". Scheduler still uses
  // cpuUsedPct (which includes steal) for its refuse-gate — when steal
  // is high our processes are stuck waiting anyway.
  cpuStealPct: z.number().min(0).max(100).optional(),
  loadAvg1:   z.number().min(0).optional(),
  // Per-host template materialization snapshot. Sent every ~30s alongside
  // diskJailDirs (same cadence — both are bounded-cost dir walks). Stashed
  // into hosts.metadata so the admin dashboard's topology view can render
  // "which hosts have which templates' rootfs files locally" without us
  // having to add a new table. Schema:
  //   { templates: [{name, hasRootfs, sizeBytes}],
  //     casChunksCount, casChunksBytes, kernelPresent }
  templatePresence: z.object({
    templates: z.array(z.object({
      name: z.string(),
      hasRootfs: z.boolean(),
      sizeBytes: z.number().int().nonnegative(),
    })),
    casChunksCount: z.number().int().nonnegative(),
    casChunksBytes: z.number().int().nonnegative(),
    kernelPresent:  z.boolean(),
  }).optional(),
  // Set of template_ids the host-agent's chunk-warmer has finished
  // pre-fetching since its last process start. The CP uses this to know
  // which chunked templates DON'T need to appear in the response's
  // `warm` list — closes the loop. After a host-agent restart this set
  // resets to empty and the warmer re-verifies (no S3 fetches, just
  // os.Stat per chunk), so the CP will briefly re-send a warm list it
  // doesn't need to. Safe + self-clearing.
  warmedTemplates: z.array(z.string()).optional(),
  // Snapshot-template inventory: which warm-pool snapshots this host has
  // built locally (meta.json present in /var/platinum/data/snapshot-templates/
  // <name>/). The CP's warmPool.provisionPoolVM uses this to avoid
  // enqueueing restore_clone on a host that doesn't have the snapshot yet,
  // which used to surface as "snapshot-template warm-base-256 missing meta"
  // failed-starts. Cheap (stat + readdir), sent every 30 s.
  snapshotTemplates: z.array(z.object({
    name: z.string(),
  })).optional(),
  // Per-host storage breakdown for the dashboard's macOS-style storage
  // panel. Categories list is fixed by the host-agent (templates /
  // cas-chunks / vms / snapshots / volumes / builds / logs) so colour
  // assignment on the UI side is stable.
  diskUsage: z.object({
    dataRoot:      z.string(),
    fsTotalBytes:  z.number().int().nonnegative(),
    fsAvailBytes:  z.number().int().nonnegative(),
    categories:    z.array(z.object({
      name:  z.string(),
      bytes: z.number().int().nonnegative(),
      count: z.number().int().nonnegative(),
    })),
  }).optional(),
  // Source version the host was installed with (e.g. "git:abc123def456"
  // or "v0.2.0"). install.sh writes this to /etc/platinum/install-version
  // from the VERSION file shipped inside install/source.tar.gz. host-agent
  // reads it on first heartbeat. Surfaced in the topology view so we can
  // see fleet-wide drift.
  installedVersion: z.string().max(128).optional(),
  // Per-sandbox in-VM rootfs % from the guest's statfs("/"). Polled by
  // host-agent over vsock every ~30 s (PT_VM_DISK_TICKS). Without this the
  // CP is blind to "guest disk full" — every in-VM service (opencode SQLite,
  // kortix-master, log writers) starts ENOSPC-failing but the sandbox row
  // still shows state='running' green. The reconciler emits vm_disk_pressure
  // when usedPct crosses configurable thresholds, and (at critical) fires
  // the in-VM free_temp_space self-heal RPC.
  sandboxDiskStats: z.array(z.object({
    sandboxId:  z.string(),
    totalBytes: z.number().int().nonnegative(),
    availBytes: z.number().int().nonnegative(),
    usedPct:    z.number().int().min(0).max(100),
  })).optional(),
  // Per-sandbox host-side resource usage from the VM's cgroup (cgroup v2).
  // cpuUsageUsec is the cumulative CPU-µs the VM burned on the host; the CP
  // turns it into a live cpu% by delta vs the previously-stored sample.
  // memCurrentBytes is the VM's resident memory. Cheap local file reads on
  // the host — no guest RPC. Same 30s cadence as sandboxDiskStats.
  sandboxResStats: z.array(z.object({
    sandboxId:       z.string(),
    cpuUsageUsec:    z.number().int().nonnegative(),
    memCurrentBytes: z.number().int().nonnegative(),
  })).optional(),
  // Per-sandbox in-VM agent liveness, derived from the same 30s vsock disk RPC
  // (success == agent answered). Persisted to metadata.agent.{ready,at} so the
  // API can expose agent_ready and a guest with a wedged/dead agent stops
  // showing as a plain green 'running'. Advisory only — fail-open, never flips
  // state (the reconciler still owns the sustained-dead → failed-start call).
  //
  // ready (agent liveness) is DISTINCT from runtimeReady (the in-VM runtime's
  // own readiness). The agent's HTTP surface can stay up and answer probes while
  // the Kortix opencode runtime inside the VM has failed to initialize and can
  // never become ready — the exact blind spot that let a dead runtime masquerade
  // as agent_ready:true (Kortix incident: /kortix/health answered
  // {"reason":"initial_opencode_session_failed"} while the CP showed a healthy
  // running box). The in-VM agent now attaches the runtime's true readiness to
  // its ping reply; the host forwards it here so the CP can surface "running but
  // runtime NOT ready" WITH the reason. Tri-state on runtimeReady: absent =
  // UNKNOWN (no runtime health endpoint on this image — a plain non-Kortix
  // template; do NOT treat as not-ready), true/false = the runtime's verdict.
  // runtimeReason (e.g. "initial_opencode_session_failed") is only meaningful
  // when runtimeReady === false. All advisory — never flips state.
  sandboxAgentReady: z.array(z.object({
    sandboxId:     z.string(),
    ready:         z.boolean(),
    runtimeReady:  z.boolean().optional(),
    runtimeReason: z.string().max(200).optional(),
  })).optional(),
  // True when the host-agent has BOTH s3Client and casMat initialized
  // (PT_S3_* env vars populated at startup). Stamped into hosts.metadata
  // so the migration path can decide whether to enqueue sandbox.fetch_snap
  // (S3 CAS pull on target) vs. fall back to sandbox.transfer (rsync from
  // source). False = legacy host or S3 unconfigured → rsync only.
  s3Configured: z.boolean().optional(),
  // Per-VM cgroup isolation state, reported by the host-agent on the 30s
  // branch of its heartbeat. TRI-STATE, same discipline as runtimeReady
  // above: ABSENT = UNKNOWN (an older agent that predates this field), NOT
  // degraded. Anything that renders falsy-as-degraded would light the whole
  // fleet red during a roll.
  //   vmSlice=false  → CH runs with no MemoryMax/CPUQuota and inherits
  //                    system.slice/platinum-host-agent.service.
  //   everDegraded / uncappedVMs are sticky: scopes are assigned at spawn and
  //   never re-parented, so VMs launched in a degraded window stay uncapped.
  cgroupIsolation: z.object({
    vmSlice:      z.boolean(),
    buildSlice:   z.boolean(),
    reason:       z.string().max(200),
    everDegraded: z.boolean().optional(),
    uncappedVMs:  z.number().int().nonnegative().optional(),
  }).optional(),
  // In-place upgrade path for `family` — host-agent stamps every
  // heartbeat so a host that registered before the column existed
  // populates hosts.family on its next tick without operator action.
  // The /register write is authoritative on bootstrap; heartbeat
  // only writes when the column is currently empty so an operator
  // override (manual UPDATE for testing) isn't clobbered.
  family: z.string().max(64).optional(),
  // Raw CPU model string ("…E5-2620 v3 @ 2.40GHz"). Stamped into
  // hosts.metadata.cpuModel and used by the migration gate as the
  // compatibility key — it pins vendor + microarch + TSC clock, all of which
  // CH's --restore requires to match (family/microarch alone is too coarse:
  // same-microarch SKUs with different clocks die at resume on SetTscKhz).
  cpuModel: z.string().max(128).optional(),
  // Reflink/CoW support probe (advisory, report-only). TRI-STATE: absent =
  // UNKNOWN (older host-agent, or hasn't probed this boot) — NEVER coerced
  // to false. true/false is the host-agent's verdict for whether its
  // data-root filesystem supports fast copy-on-write reflinks
  // (cp --reflink=auto is a real fast path, not a silent full copy).
  // reflinkProbeError carries the probe's failure detail when known. This is
  // a PLAIN z.object — unknown keys are silently stripped by zod, so these
  // fields MUST be declared here explicitly or the host-agent's values never
  // arrive at all. Written to dedicated columns (hosts.reflink_supported /
  // .reflink_probe_error), NEVER metadata — see schema.ts's proxyReachable
  // precedent: this heartbeat handler REPLACES metadata wholesale every
  // ~5s and would clobber a capability flag stored there. Report-only:
  // nothing schedules on these yet (a CP-side transition alert fires on a
  // true->false edge — see the heartbeat handler below).
  reflinkSupported:  z.boolean().optional(),
  reflinkProbeError: z.string().max(500).optional(),
  // Auto-rootfs-sizing capability, same tri-state discipline. See
  // api/templates.ts pickHealthyBuildHost's PT_ROUTE_AUTOSIZE-gated
  // predicate (defaulted off) for the (currently inert) consumer.
  autoRootfsSizing:  z.boolean().optional(),
});

const CompleteBody = z.object({
  commandId: z.string(),
  status: z.enum(['done', 'failed']),
  result: z.any().optional(),
  errorMessage: z.string().optional(),
  // Optional state changes the host agent reports back about a sandbox
  sandboxStateUpdate: z.object({
    sandboxId: z.string(),
    state: z.string(),
    internalIp: z.string().optional(),
    errorMessage: z.string().optional(),
  }).optional(),
});

// Heartbeat template-warm candidates, cached per region for 60s. This query
// (two correlated subqueries over sandboxes per ready template) was 52% of all
// DB time because it ran on EVERY 5s heartbeat per host — yet it only depends
// on region and the set barely changes. Cache it; the cheap per-host filter
// (alreadyMaterialized/warmed) still runs every beat on the cached rows.
const warmCandCache = new Map<string, { at: number; rows: any[] }>();
async function warmCandidates(region: string | null): Promise<any[]> {
  const key = region ?? '__global__';
  const c = warmCandCache.get(key);
  if (c && Date.now() - c.at < 60_000) return c.rows;
  const rows = (await db.execute(sql`
    SELECT t.id, t.name, t.rootfs_path, t.manifest_s3_key, t.total_size_bytes,
           (SELECT count(*)::int FROM sandboxes s
              WHERE s.template_id = t.id AND s.deleted_at IS NULL
                AND s.state IN ('running','provisioning','stopped','paused')) AS live_sbx,
           (SELECT max(s.created_at) FROM sandboxes s WHERE s.template_id = t.id) AS last_used
      FROM templates t
     WHERE t.state = 'ready' AND t.manifest_s3_key IS NOT NULL
       AND (t.region IS NULL OR t.region = ${region})
     ORDER BY t.created_at DESC LIMIT 64
  `)) as any[];
  warmCandCache.set(key, { at: Date.now(), rows });
  return rows;
}

// Pin a host-bound credential to the host id in the URL. A key minted for host
// A (name `host:A`) must not be able to drive /internal/hosts/B/* — otherwise a
// single compromised/leaked host key can poll another host's command queue,
// forge its sandbox state transitions, or poison its heartbeat (fleet-wide
// blast radius). Returns a 403 Response to short-circuit, or null to proceed.
//
// Fail-CLOSED: a host-self route requires the caller's OWN per-host key (minted
// name `host:<id>` → auth.hostId). A key bound to another host, the shared
// ADMIN_TOKEN (auth.hostId null), or any non-host key is rejected. This is what
// makes the host-id binding fully load-bearing now that every host authenticates
// with its own PT_HOST_KEY instead of the shared ADMIN_TOKEN — a compromised
// host can no longer forge another host's state/heartbeat/command queue, and a
// leaked ADMIN_TOKEN can't drive host-self routes at all.
//
// Safe because these routes (state/heartbeat/commands.poll/commands.complete/
// snap-refs/replica-arrived) are ONLY ever called by the host-agent itself;
// no operator or CP-internal flow hits them. The bootstrap /register route is
// NOT guarded (a fresh host has no key yet), so first-registration still works.
function hostSelfGuard(c: any, id: string): Response | null {
  const auth = c.get('auth') as AuthCtx;
  if (auth?.hostId !== id) {
    console.warn(`[host-auth] ${auth?.hostId ?? auth?.apiKeyId ?? 'unattributed'} tried to act as host ${id} (${c.req.path}) — 403`);
    return c.json({ error: 'host credential not authorized for this host id' }, 403);
  }
  return null;
}

export const hostsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .post('/register', async (c) => {
    const body = RegisterBody.parse(await c.req.json());
    const id = body.id ?? `host_${ulid()}`;
    const auth = c.get('auth');
    const bs = auth?.apiKeyId?.startsWith('bootstrap:') ? auth.apiKeyId.slice('bootstrap:'.length) : null;

    // /register was the one host route with no self-guard: it upserts a row
    // keyed by a CLIENT-SUPPLIED id, so an already-registered host could
    // re-register a DIFFERENT host's id and repoint its public_ip — moving
    // that host's preview/app traffic to an attacker-controlled address, or
    // poisoning its capacity. A bootstrap token is still allowed to name a
    // fresh id (that is what it is for) and so is a real operator; a host key
    // may only ever (re-)register itself.
    if (!bs && auth?.role === 'host' && auth.hostId !== id) {
      console.warn(`[host-auth] ${auth.hostId ?? 'unbound'} tried to register host id ${id} — 403`);
      return c.json({ error: 'host credential not authorized for this host id' }, 403);
    }

    // ── Early-install ping ──────────────────────────────────────────────
    // install.sh fires phase='installing' BEFORE doing the heavy bootstrap
    // work, so the operator sees the host appear in the dashboard the
    // moment they paste the curl|bash command — not 5-8 minutes later
    // after the post-reboot host-agent finally registers.
    //
    // This branch does NOT consume the bootstrap token and does NOT mint
    // an api key; it just lands the row with state='installing'. The real
    // register (no `phase`) fires after reboot, transitions installing →
    // verifying, consumes the token, mints the host api key (existing
    // logic below). Re-posting `installing` updates installStage so the
    // dashboard shows "4/10 grub" etc.
    if (body.phase === 'installing') {
      if (!bs) return c.json({ error: 'phase=installing requires bootstrap token' }, 403);
      const md = {
        ...(body.metadata as any ?? {}),
        installStage: body.installStage ?? '',
        installStageAt: new Date().toISOString(),
      };
      await db.insert(hosts).values({
        id,
        region: body.region, zone: body.zone,
        publicIp: body.publicIp, internalIp: body.internalIp,
        state: 'installing',
        cpuTotal: body.cpuTotal, ramTotalMb: body.ramTotalMb, diskTotalGb: body.diskTotalGb,
        gpuTotal: body.gpuTotal,
        lastHeartbeat: new Date(),
        agentVersion: body.agentVersion,
        metadata: md as any,
        provider:           body.provider           ?? '',
        providerInstanceId: body.providerInstanceId ?? '',
        providerRegion:     body.providerRegion     ?? '',
        providerId:         body.providerId         ?? null,
      }).onConflictDoUpdate({
        target: hosts.id,
        // Re-ping during the same install: refresh heartbeat + stage hint,
        // keep specs current (a disk grow during install would be picked up).
        set: {
          publicIp:        body.publicIp,
          internalIp:      body.internalIp,
          cpuTotal:        body.cpuTotal,
          ramTotalMb:      body.ramTotalMb,
          diskTotalGb:     body.diskTotalGb,
          lastHeartbeat:   new Date(),
          metadata:        md as any,
        },
      });
      return c.json({ id });
    }

    // ── Normal register (post-reboot, host-agent boot) ───────────────────
    // Bootstrap-token-authed registers are FIRST-TIME inserts from a brand-
    // new host. We park them at state='verifying' so the scheduler doesn't
    // hand them sandboxes before the host-agent finishes self-test + flips
    // itself to 'ready' via /state. ADMIN_TOKEN registers (CP-local
    // host-agent, manual provisioning) land 'ready' as before.
    const initialState = bs ? 'verifying' : 'ready';
    await db.insert(hosts).values({
      id,
      region: body.region, zone: body.zone,
      publicIp: body.publicIp, internalIp: body.internalIp,
      state: initialState,
      cpuTotal: body.cpuTotal, ramTotalMb: body.ramTotalMb, diskTotalGb: body.diskTotalGb,
      gpuTotal: body.gpuTotal,
      lastHeartbeat: new Date(),
      agentVersion: body.agentVersion,
      metadata: body.metadata as any,
      provider:           body.provider           ?? '',
      providerInstanceId: body.providerInstanceId ?? '',
      providerRegion:     body.providerRegion     ?? '',
      providerId:         body.providerId         ?? null,
      family:             body.family             ?? '',
      reflinkSupported:   body.reflinkSupported   ?? null,
      reflinkProbeError:  body.reflinkProbeError  ?? null,
      autoRootfsSizing:   body.autoRootfsSizing   ?? null,
    }).onConflictDoUpdate({
      target: hosts.id,
      set: {
        publicIp: body.publicIp, internalIp: body.internalIp,
        cpuTotal: body.cpuTotal, ramTotalMb: body.ramTotalMb, diskTotalGb: body.diskTotalGb,
        gpuTotal: body.gpuTotal,
        // Transition installing → verifying when host-agent finally
        // registers post-reboot. Other states (ready/draining/quarantined)
        // are preserved — don't bounce a busy host back to verifying just
        // because the host-agent restarted.
        state: sql`CASE WHEN ${hosts.state} = 'installing' THEN ${initialState}::text ELSE ${hosts.state} END`,
        agentVersion: body.agentVersion,
        lastHeartbeat: new Date(),
        // MERGE metadata instead of replacing it. Heartbeats write live
        // stats (cpu_used_pct, s3Configured, …) into this JSON; a re-
        // register (every host-agent restart, i.e. every fleet deploy)
        // used to REPLACE the blob with the register payload, which has
        // no cpu_used_pct — and reserveCapacity treats a missing
        // cpu_used_pct as 100% busy (fail-closed COALESCE). Net effect:
        // a ~5 s window after every agent restart where EVERY /start and
        // create on the host 503'd "saturated" (caught live 2026-06-13 by
        // the stop/start gate's restart-survival test). jsonb || keeps
        // body keys authoritative while preserving heartbeat-owned keys.
        metadata: sql`COALESCE(${hosts.metadata}, '{}'::jsonb) || ${JSON.stringify(body.metadata ?? {})}::jsonb`,
        // Family only overwrites on register when the new value is
        // non-empty. A host-agent that fails to classify its CPU sends
        // '' — we don't want that to wipe a previously-stored family
        // out of the row. Empty → keep what we have.
        ...(body.family ? { family: body.family } : {}),
        ...(body.provider           ? { provider:           body.provider }           : {}),
        ...(body.providerInstanceId ? { providerInstanceId: body.providerInstanceId } : {}),
        ...(body.providerRegion     ? { providerRegion:     body.providerRegion }     : {}),
        ...(body.providerId         ? { providerId:         body.providerId }         : {}),
        // Tri-state capability flags: write ONLY when the re-register
        // actually carries a value (!== undefined, not truthy — false is a
        // real, meaningful probe result and must land, not be dropped like
        // the empty-string family/provider fields above). Absent leaves the
        // column at whatever it already holds, preserving UNKNOWN or a
        // previously-learned value across a bare restart.
        ...(body.reflinkSupported  !== undefined ? { reflinkSupported:  body.reflinkSupported }  : {}),
        ...(body.reflinkProbeError !== undefined ? { reflinkProbeError: body.reflinkProbeError } : {}),
        ...(body.autoRootfsSizing  !== undefined ? { autoRootfsSizing:  body.autoRootfsSizing }  : {}),
      },
    });
    if (bs) {
      // Consume the bootstrap token ATOMICALLY — claim it only if still unused.
      // authenticate() checks used_at, but that read is separated from this
      // write, so N concurrent registers with the same valid htok_ could all
      // pass the check and each mint a host key (one leaked bootstrap token →
      // unbounded admin keys). The conditional UPDATE...WHERE used_at IS NULL
      // RETURNING lets exactly one register win; the losers skip minting.
      const claim = await db.execute(sql`
        UPDATE host_bootstrap_tokens SET used_at = NOW(), used_by_host_id = ${id}
         WHERE id = ${bs} AND used_at IS NULL RETURNING id`);
      if (!(claim as any[]).length) {
        // Token already consumed by a concurrent register — host is upserted,
        // but we do NOT mint a second key. The winner's response carried it.
        return c.json({ id });
      }
      // Mint a pt_live_… key scoped to this host. Same token shape the rest
      // of the CP issues, so authenticate() recognises it without any new
      // code path. Returned exactly once in the response — host-agent must
      // persist it to /var/lib/platinum/host-api-key.
      const keyId = `key_${ulid()}`;
      const pub = b32(8).toLowerCase();
      const sec = b32(32).toLowerCase();
      const token = `pt_live_${pub}_${sec}`;
      const prefix = `pt_live_${pub}`;
      const hash = await sha256Hex(token);
      await db.insert(apiKeys).values({
        id: keyId,
        orgId: await getAdminOrgId(),
        userId: null,
        prefix, hash,
        scopes: ['host:*'],
        name: `host:${id}`,
      });
      return c.json({ id, api_key: token });
    }
    return c.json({ id });
  })

  // Auto-trust a host's self-signed vsock-rpc cert (CA:TRUE) so the CP can
  // TLS-dial its :18048 RPC endpoint. The one-command installer POSTs the cert
  // it just generated, authed with the single-use bootstrap token (the host has
  // no per-host key yet — that's minted at /register post-reboot). Appending to
  // the CA bundle + reloadVsockProxyTLS() makes the RUNNING CP trust the host
  // LIVE: the next 30s reachability probe flips it schedulable with NO CP
  // restart. Replaces the manual "cat >> vsock-ca.pem" + restart hand-off the
  // old host-install.sh required (and the served installer skipped, leaving
  // one-command hosts registered-but-unschedulable).
  .post('/:id/vsock-cert', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const isBootstrap = auth?.apiKeyId?.startsWith('bootstrap:');
    if (!isBootstrap) { const g = hostSelfGuard(c, id); if (g) return g; } // bootstrap OR the host's own key
    const caPath = process.env.PT_VSOCK_PROXY_CA;
    if (!caPath) return c.json({ error: 'CP has no PT_VSOCK_PROXY_CA configured' }, 503);
    const pem = (await c.req.text()).trim();
    // Exactly one cert per request — a multi-cert payload would smuggle extra
    // (unvalidated) trust anchors past the single CA:TRUE check below.
    if ((pem.match(/-----BEGIN CERTIFICATE-----/g) || []).length !== 1) {
      return c.json({ error: 'exactly one PEM certificate per request' }, 400);
    }
    const { X509Certificate } = await import('node:crypto');
    let x509: InstanceType<typeof X509Certificate>;
    try { x509 = new X509Certificate(pem); }
    catch { return c.json({ error: 'invalid PEM certificate' }, 400); }
    // Must be a self-signed CA:TRUE cert — a CA:FALSE cert is silently rejected by
    // Bun's TLS client ("self-signed certificate"), the ~3-week waw-3 footgun.
    if (!x509.ca) return c.json({ error: 'cert must be basicConstraints critical,CA:TRUE — the CP pins each host cert as its own trust anchor' }, 400);
    // Bind the trust anchor to the host id: its SAN IPs must all be IPs this host is
    // actually registered on. Without this, any bootstrap-token holder could plant a
    // trust anchor for an arbitrary IP.
    const [hostRow] = await db.select({ publicIp: hosts.publicIp, internalIp: hosts.internalIp })
      .from(hosts).where(eq(hosts.id, id)).limit(1);
    if (!hostRow) return c.json({ error: 'unknown host id' }, 404);
    const allowedIps = new Set([hostRow.publicIp, hostRow.internalIp, '127.0.0.1'].filter(Boolean));
    const sanIps = (x509.subjectAltName ?? '').split(',').map((s) => s.trim())
      .filter((s) => s.startsWith('IP Address:')).map((s) => s.slice('IP Address:'.length).trim());
    if (sanIps.length === 0 || !sanIps.every((ip) => allowedIps.has(ip))) {
      return c.json({ error: `cert SAN IPs ${JSON.stringify(sanIps)} are not all within this host's registered IPs` }, 400);
    }
    const fs = await import('node:fs/promises');
    // Append EXACTLY the validated cert (re-serialized) — never raw request bytes, so
    // nothing outside the CA:TRUE + SAN-checked cert can reach the trust bundle.
    const block = x509.toString().trim();
    const existing = await fs.readFile(caPath, 'utf8').catch(() => '');
    if (!existing.includes(block)) {
      await fs.appendFile(caPath, (existing && !existing.endsWith('\n') ? '\n' : '') + block + '\n');
    }
    const { reloadVsockProxyTLS } = await import('../invmAgent');
    reloadVsockProxyTLS(); // running CP re-reads the CA on next dial → host trusted live
    return c.json({ id, trusted: true });
  })

  // Set host state (drain, quarantine, ready). Scheduler skips non-ready hosts.
  .post('/:id/state', async (c) => {
    const auth = c.get('auth');
    // 'host' too: this is a host-agent call (self-test -> ready, capability
    // probe -> quarantined). hostSelfGuard below pins it to its own id.
    if (auth.role !== 'admin' && auth.role !== 'host') return c.json({ error: 'admin only' }, 403);
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const body = (await c.req.json()) as { state: string };
    if (!['ready', 'draining', 'quarantined', 'gone'].includes(body.state)) {
      return c.json({ error: 'invalid state' }, 400);
    }
    // Conditional-transition guard, HOST-INITIATED calls only. The host-agent
    // hits this to self-report ready (self-test passed) or quarantined
    // (capability probe failed) — but it has zero visibility into
    // operator/reconciler-owned states: draining (operator is evacuating
    // it), lost (reconciler: heartbeat aged out), gone (operator removed
    // it). A bare unconditional UPDATE let a host-agent's stale/slow
    // self-test result land AFTER an operator started draining it and
    // silently un-drain it mid-evacuation — a live operator-drain-clobber
    // bug. The CASE is evaluated server-side in the SAME statement as the
    // write (no read-then-write race window), mirroring /register's
    // installing-guard CASE above. Admin/operator calls (including
    // api/cluster.ts's own dedicated unconditional endpoint) are the
    // deliberate override and bypass this guard entirely.
    const stateValue = auth.role === 'host'
      ? sql`CASE WHEN ${hosts.state} IN ('draining', 'lost', 'gone') THEN ${hosts.state} ELSE ${body.state}::text END`
      : sql`${body.state}::text`;
    // Return the ACTUAL resulting state (not just the requested one) so a
    // host-agent whose self-report was refused by the guard can reconcile
    // its own view instead of assuming its request always won.
    const [row] = await db.update(hosts).set({ state: stateValue })
      .where(eq(hosts.id, id))
      .returning({ state: hosts.state });
    if (!row) return c.json({ error: 'host not found' }, 404);
    return c.json({ id, state: row.state });
  })

  .post('/:id/heartbeat', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const body = HeartbeatBody.parse(await c.req.json());
    // Detect the lost → ready transition BEFORE the UPDATE so we can record
    // a host_recovered event with the precise duration we were down. Read
    // before mutate; the timestamp comparison is on the freshly-updated row.
    const [prevStateRow] = await db.select({ state: hosts.state, lastHeartbeat: hosts.lastHeartbeat, reflinkSupported: hosts.reflinkSupported })
      .from(hosts).where(eq(hosts.id, id)).limit(1);
    // Auto-revert from 'lost' on a fresh heartbeat. Reconciler step 0 flips
    // hosts.state → 'lost' after 5 min of silence; without this the operator
    // has to manually un-lost the host once it comes back. 'draining' and
    // 'quarantined' are operator-set states and stay sticky — only 'lost'
    // is automatic-and-thus-auto-revertable.
    const upd: any = {
      lastHeartbeat: new Date(),
      state: sql`CASE WHEN state = 'lost' THEN 'ready' ELSE state END`,
    };
    // host_recovered event on the lost → ready transition. Fired AFTER the
    // UPDATE lands (deferred to bottom of handler) so the row is committed
    // before we log. Capturing the previous row state here so we know to
    // emit one even if the bottom of the handler is interrupted.
    const wasLost = prevStateRow?.state === 'lost';
    // CP-side reflink-support transition alert (replaces agent-side dedup —
    // no in-memory state, purely a DB-vs-incoming diff, so it survives agent
    // restarts). Computed here, BEFORE the write, from the row read above;
    // emitted after the UPDATE commits (mirrors host_recovered below).
    // true -> false is page-worthy (a host that could reflink-CoW just lost
    // that fast path — forks/clones fall back to real full copies, turning
    // an instant operation slow and disk-hungry). false -> true is a quiet
    // recovery note. Any other edge (including UNKNOWN -> known, the common
    // first-probe case) is NOT a transition — it's simply learning the
    // capability for the first time, not losing or regaining it — so it
    // does not fire. Report-only: this NEVER touches hosts.state.
    const reflinkEdge: 'lost' | 'recovered' | null =
      prevStateRow?.reflinkSupported === true && body.reflinkSupported === false ? 'lost'
      : prevStateRow?.reflinkSupported === false && body.reflinkSupported === true ? 'recovered'
      : null;
    // Report-only capability columns — written ONLY when present in the
    // body (never metadata; see HeartbeatBody's comment). Absent leaves the
    // column (and the UNKNOWN tri-state) untouched. These can NEVER
    // influence hosts.state — this heartbeat handler owns capacity/liveness
    // fields only; scheduling exclusion (if any, later) reads the dedicated
    // columns directly, never state.
    if (body.reflinkSupported !== undefined) upd.reflinkSupported = body.reflinkSupported;
    if (body.reflinkProbeError !== undefined) upd.reflinkProbeError = body.reflinkProbeError;
    if (body.autoRootfsSizing !== undefined) upd.autoRootfsSizing = body.autoRootfsSizing;
    if (body.cpuAllocated !== undefined) upd.cpuAllocated = body.cpuAllocated;
    if (body.ramAllocatedMb !== undefined) upd.ramAllocatedMb = body.ramAllocatedMb;
    if (body.diskAllocatedGb !== undefined) upd.diskAllocatedGb = body.diskAllocatedGb;
    // Snapshot-compatibility family — heartbeat path is the in-place
    // upgrade route for hosts that registered before this column
    // existed. Only writes when the current value is empty so the
    // /register write stays authoritative on bootstrap AND an
    // operator override (manual UPDATE for testing a new taxonomy)
    // doesn't get silently overwritten by the next tick.
    if (body.family && body.family !== '') {
      upd.family = sql`CASE WHEN family = '' THEN ${body.family}::text ELSE family END`;
    }
    // Live host-CPU%/load (one float each) — stashed in metadata to avoid a
    // schema migration while we shake the numbers out in prod. Move to
    // first-class columns once we wire alerting / scheduler-refusal on them.
    if (body.cpuUsedPct !== undefined || body.loadAvg1 !== undefined || body.templatePresence !== undefined || body.warmedTemplates !== undefined || body.diskUsage !== undefined || body.cpuStealPct !== undefined || body.snapshotTemplates !== undefined || body.s3Configured !== undefined || body.cpuModel !== undefined || body.cgroupIsolation !== undefined) {
      const [cur] = await db.select({ md: hosts.metadata }).from(hosts).where(eq(hosts.id, id)).limit(1);
      const md: any = { ...(cur?.md ?? {}) };
      if (body.s3Configured !== undefined) md.s3Configured = body.s3Configured;
      if (body.cpuModel     !== undefined) md.cpuModel     = body.cpuModel;
      // Per-VM cgroup isolation. Recorded always; enforced only when
      // PT_REQUIRE_CGROUP_ISOLATION=1 (default off: report first, flip the CP
      // env var after a day of fleet data — flipping back needs no host touch).
      if (body.cgroupIsolation !== undefined) {
        md.cgroupIsolation   = body.cgroupIsolation;
        md.cgroupIsolationAt = new Date().toISOString();
      }
      const cgDecision = cgroupIsolationCordon(
        md, body.cgroupIsolation, process.env.PT_REQUIRE_CGROUP_ISOLATION === '1',
      );
      for (const [k, v] of Object.entries(cgDecision.patch)) md[k] = v;
      for (const k of cgDecision.strip) delete md[k];
      if (cgDecision.event) {
        const iso = body.cgroupIsolation!;
        const { recordHostEvent } = await import('../hostEvents');
        recordHostEvent(cgDecision.event === 'cordon'
          ? {
              hostId: id,
              kind: 'cgroup_isolation_degraded',
              severity: 'error',
              message: `per-VM cgroup isolation unavailable (${iso.reason}): cordoned, no new placement`,
              context: { reason: iso.reason, uncappedVMs: iso.uncappedVMs ?? null },
              dedupeWithinMinutes: 60,
            }
          : {
              hostId: id,
              kind: 'host_uncordoned',
              severity: 'info',
              message: 'per-VM cgroup isolation restored: cordon cleared',
              context: { reason: 'cgroup_isolation' },
              dedupeWithinMinutes: 60,
            });
      }
      if (body.cpuUsedPct  !== undefined) md.cpu_used_pct  = Math.round(body.cpuUsedPct  * 10) / 10;
      if (body.cpuStealPct !== undefined) md.cpu_steal_pct = Math.round(body.cpuStealPct * 10) / 10;
      if (body.loadAvg1    !== undefined) md.load1         = Math.round(body.loadAvg1    * 100) / 100;
      // Template-presence snapshot. Stamped with its own timestamp so the
      // dashboard can dim stale entries (e.g. if host stopped reporting).
      if (body.templatePresence !== undefined) {
        md.templatePresence    = body.templatePresence;
        md.templatePresenceAt  = new Date().toISOString();
      }
      // Snapshot-template inventory (warm-pool readiness). Drives
      // provisionPoolVM's per-host eligibility check.
      if (body.snapshotTemplates !== undefined) {
        md.snapshotTemplates = body.snapshotTemplates;
      }
      // Set of templates whose chunks the host has pre-warmed since its
      // process start. Drives the cyan ◐ glyph in the topology view AND
      // is read below to decide what to put in the `warm` response field.
      if (body.warmedTemplates !== undefined) {
        md.warmedTemplates = body.warmedTemplates;
      }
      // Per-host storage breakdown for the dashboard's storage panel.
      // Same cadence as templatePresence (~30 s) so a single round-trip
      // refreshes both.
      if (body.diskUsage !== undefined) {
        md.diskUsage   = body.diskUsage;
        md.diskUsageAt = new Date().toISOString();
      }
      // Source version stamp written by install.sh. Immutable per install
      // so we only record it once (the first time it shows up); subsequent
      // heartbeats with the same value are no-ops.
      if (body.installedVersion !== undefined && body.installedVersion !== md.installedVersion) {
        md.installedVersion = body.installedVersion;
      }
      md.cpu_used_at = new Date().toISOString();
      upd.metadata = md;
    }
    await db.update(hosts).set(upd).where(eq(hosts.id, id));

    if (reflinkEdge) {
      const { recordHostEvent } = await import('../hostEvents');
      recordHostEvent({
        hostId: id,
        kind: reflinkEdge === 'lost' ? 'reflink_unsupported' : 'reflink_supported_recovered',
        severity: reflinkEdge === 'lost' ? 'error' : 'info',
        message: reflinkEdge === 'lost'
          ? `host lost reflink/CoW support${body.reflinkProbeError ? ` — ${body.reflinkProbeError}` : ''} (falls back to full-copy paths)`
          : 'host regained reflink/CoW support',
        context: { reflinkProbeError: body.reflinkProbeError ?? null },
      });
    }

    // Per-sandbox heartbeat stats → metadata, ONE write per sandbox per
    // heartbeat (disk + cgroup res merged, so we don't rewrite the row twice).
    // metadata || $jsonb is concurrency-safe vs other per-row writers. cpuPct
    // is derived inline by delta vs the stored sample; the `>= prev` guard
    // nulls it on a counter reset (VM restart → new scope → usage_usec drops).
    const statsAt = new Date().toISOString();
    const merged = new Map<string, { disk?: any; cpu?: number; mem?: number; agent?: boolean; runtimeReady?: boolean | null; runtimeReason?: string | null }>();
    for (const s of body.sandboxDiskStats ?? [])
      merged.set(s.sandboxId, { ...merged.get(s.sandboxId), disk: { totalBytes: s.totalBytes, availBytes: s.availBytes, usedPct: s.usedPct, at: statsAt } });
    for (const s of body.sandboxResStats ?? [])
      merged.set(s.sandboxId, { ...merged.get(s.sandboxId), cpu: s.cpuUsageUsec, mem: s.memCurrentBytes });
    for (const s of body.sandboxAgentReady ?? [])
      merged.set(s.sandboxId, {
        ...merged.get(s.sandboxId),
        agent: s.ready,
        // UNKNOWN (host/agent didn't report it) → null so the SQL below leaves
        // the prior runtimeReady value untouched rather than overwriting a real
        // verdict with a guess. false carries the reason; true clears it.
        runtimeReady:  s.runtimeReady === undefined ? null : s.runtimeReady,
        runtimeReason: s.runtimeReady === false ? (s.runtimeReason ?? null) : null,
      });
    if (merged.size) {
      const valuesSql = [...merged].map(([sid, st]) =>
        sql`(${sid}, ${st.disk ? JSON.stringify(st.disk) : null}::jsonb, ${st.cpu ?? null}::bigint, ${st.mem ?? null}::bigint, ${st.agent ?? null}::boolean, ${st.runtimeReady ?? null}::boolean, ${st.runtimeReason ?? null}::text)`);
      await db.execute(sql`
        UPDATE ${sandboxes} s
           SET metadata = COALESCE(s.metadata, '{}'::jsonb)
             || (CASE WHEN v.disk IS NOT NULL THEN jsonb_build_object('vmDisk', v.disk) ELSE '{}'::jsonb END)
             || (CASE WHEN v.agent IS NOT NULL THEN jsonb_build_object('agent', jsonb_build_object(
                   'ready', v.agent, 'at', ${statsAt}::text,
                   -- consecutive-miss counter: reset to 0 on a successful ping,
                   -- +1 on a miss. deriveAgentReady() only surfaces agent_ready
                   -- =false after >=2 misses (~60s) so one transient vsock miss
                   -- on an otherwise-healthy guest can't raise a false alarm.
                   'misses', CASE WHEN v.agent THEN 0 ELSE COALESCE((s.metadata->'agent'->>'misses')::int, 0) + 1 END,
                   -- runtimeReady is the in-VM runtime's OWN readiness, distinct
                   -- from agent liveness above. NULL from the host = UNKNOWN this
                   -- beat → carry the prior verdict forward (COALESCE) rather than
                   -- clobber a real true/false with a guess. On a real verdict we
                   -- also stamp runtimeReadyAt so a stale runtime state can be
                   -- aged out downstream. runtimeReason is kept only while
                   -- runtimeReady is false; a true/absent verdict drops it.
                   'runtimeReady', COALESCE(v.runtime_ready, (s.metadata->'agent'->>'runtimeReady')::boolean),
                   'runtimeReadyAt', CASE WHEN v.runtime_ready IS NOT NULL THEN ${statsAt}::text ELSE s.metadata->'agent'->>'runtimeReadyAt' END,
                   'runtimeReason', CASE
                     WHEN v.runtime_ready = false THEN v.runtime_reason
                     WHEN v.runtime_ready IS NULL THEN CASE WHEN COALESCE((s.metadata->'agent'->>'runtimeReady')::boolean, true) = false THEN s.metadata->'agent'->>'runtimeReason' ELSE NULL END
                     ELSE NULL END
                 )) ELSE '{}'::jsonb END)
             || (CASE WHEN v.cpu_usage IS NOT NULL THEN jsonb_build_object('res', jsonb_build_object(
                   'cpuUsageUsec', v.cpu_usage, 'memCurrentBytes', v.mem, 'at', ${statsAt}::text,
                   'cpuPct', CASE
                     WHEN (s.metadata->'res'->>'cpuUsageUsec') IS NOT NULL AND (s.metadata->'res'->>'at') IS NOT NULL
                      AND s.cpu > 0 AND v.cpu_usage >= (s.metadata->'res'->>'cpuUsageUsec')::bigint
                      AND EXTRACT(EPOCH FROM (${statsAt}::timestamptz - (s.metadata->'res'->>'at')::timestamptz)) > 0
                     THEN LEAST(100, GREATEST(0, round(
                       (v.cpu_usage - (s.metadata->'res'->>'cpuUsageUsec')::bigint)::numeric
                       / (EXTRACT(EPOCH FROM (${statsAt}::timestamptz - (s.metadata->'res'->>'at')::timestamptz)) * s.cpu * 1000000) * 100, 1)))
                     ELSE NULL END
                 )) ELSE '{}'::jsonb END)
          FROM (VALUES ${sql.join(valuesSql, sql`, `)}) AS v(id, disk, cpu_usage, mem, agent, runtime_ready, runtime_reason)
         WHERE s.id = v.id AND s.host_id = ${id} AND s.deleted_at IS NULL
      `).catch((e: any) => console.warn(`[heartbeat] sandbox-stats write failed: ${e?.message ?? e}`));
    }

    // host_recovered: emitted on the lost → ready edge so the operator gets
    // a paired event in the timeline (host_lost @T0 / host_recovered @T1).
    // Down-duration sits in context so dashboards can sum outage minutes.
    if (wasLost) {
      const downMs = prevStateRow?.lastHeartbeat
        ? Date.now() - new Date(prevStateRow.lastHeartbeat as any).getTime()
        : null;
      const { recordHostEvent } = await import('../hostEvents');
      recordHostEvent({
        hostId: id,
        kind: 'host_recovered',
        severity: 'info',
        message: `host heartbeat resumed after being lost`,
        context: { downMs },
        // Dedupe within 60 min so duplicate heartbeats around the lost→ready
        // edge can't double-stamp the timeline. Also makes a reconciler-side
        // safety net (below) idempotent — if /heartbeat's fire-and-forget
        // insert silently dropped, the next reconciler cycle re-emits and
        // this NOT-EXISTS check makes the duplicate a no-op when it didn't.
        dedupeWithinMinutes: 60,
      });
    }

    // Reconcile reported CHs against the DB. Any sandbox the host says it owns
    // but the DB no longer has (or has reassigned) is "stale" — host-agent
    // should kill its CH and prune the in-memory map. Build the array as a
    // Postgres literal in-band so drizzle's sql template doesn't try to bind
    // it as a record (which fails with "cannot cast type record to text[]").
    let stale: string[] = [];
    if (body.ownedSandboxes && body.ownedSandboxes.length) {
      // Sanity-bound the input so a misbehaving agent can't pin the DB.
      // Case-INSENSITIVE id chars: manual/test VMs use lowercase suffixes
      // (sbx_a4fork) and used to be dropped by this filter — never entering
      // the stale set, so their CH processes survived on the host forever.
      const owned = body.ownedSandboxes.slice(0, 2000)
        .filter(s => /^sbx_[A-Za-z0-9_-]+$/.test(s));
      if (owned.length) {
        const arrLit = `{${owned.join(',')}}`;
        // failed-start is NOT live: the host already gave up on that VM (or
        // the phantom reaper marked it). Treating it as live kept a kernel-
        // panicked guest's CH+virtiofsd running for hours on a prod host.
        // The row stays for audit; only the VM gets reaped.
        const rows = await db.execute(sql`
          SELECT id FROM ${sandboxes}
           WHERE id = ANY(${arrLit}::text[])
             AND host_id = ${id}
             AND deleted_at IS NULL
             AND state NOT IN ('deleted', 'failed-start')
        `);
        const live = new Set((rows as any[]).map(r => r.id));
        stale = owned.filter(sid => !live.has(sid));
      }
    }
    // Inverse direction: reap PHANTOMS — sandboxes the DB thinks are running
    // on THIS host but the host's owned set doesn't include. That row is a
    // ghost from a dead CH process (h1 restart with no recovery, OOM-kill,
    // orphan-sweep race, etc.) and Kortix would otherwise keep talking to a
    // listener that doesn't exist (it just hit this — 25 rows from yesterday
    // were still 'running' even though the VMs were long gone). Event-driven:
    // the heartbeat IS the signal. 60 s grace window so fresh starts (which
    // get the 'running' state set BEFORE the host's next heartbeat ticks)
    // don't get false-positive reaped. Only fires when ownedSandboxes is
    // present in the payload — old host-agents that don't send it stay
    // unaffected so a partial roll-out can't reap everything.
    let phantoms: string[] = [];
    if (body.ownedSandboxes !== undefined) {
      const owned = (body.ownedSandboxes || []).slice(0, 2000)
        .filter(s => /^sbx_[A-Z0-9]+$/.test(s));
      const ownedLit = owned.length ? `{${owned.join(',')}}` : '{}';
      const rows = await db.execute(sql`
        SELECT id FROM ${sandboxes}
         WHERE host_id = ${id}
           AND deleted_at IS NULL
           AND state = 'running'
           AND started_at < NOW() - INTERVAL '60 seconds'
           AND NOT (id = ANY(${ownedLit}::text[]))
      `);
      phantoms = (rows as any[]).map(r => r.id);
      if (phantoms.length) {
        const phLit = `{${phantoms.join(',')}}`;
        // Mark failed-start so capacity releases via the same path normal
        // failures take. Don't delete — preserves audit/billing trail and
        // lets the operator inspect via the dashboard.
        await db.execute(sql`
          UPDATE ${sandboxes}
             SET state='failed-start',
                 stopped_at=NOW(),
                 error_message='reaped: VM not in host ownedSandboxes for >60s (host=' || ${id} || ')'
           WHERE id = ANY(${phLit}::text[])
        `);
        // Release the capacity each phantom was holding.
        const sumRow = (await db.execute(sql`
          SELECT
            COALESCE(SUM(cpu), 0)::int     AS cpu,
            COALESCE(SUM(ram_mb), 0)::int  AS ram,
            COALESCE(SUM(disk_gb), 0)::int AS disk,
            COALESCE(SUM(gpus), 0)::int    AS gpus
            FROM ${sandboxes} WHERE id = ANY(${phLit}::text[])
        `) as any[])[0];
        if (sumRow && (sumRow.cpu || sumRow.ram || sumRow.disk || sumRow.gpus)) {
          await releaseCapacity(id, Number(sumRow.cpu), Number(sumRow.ram), Number(sumRow.disk), Number(sumRow.gpus));
        }
        console.warn(`[reaper] host=${id} reaped ${phantoms.length} phantom(s): ${phantoms.slice(0, 5).join(',')}${phantoms.length > 5 ? '…' : ''}`);
        const { recordHostEvent } = await import('../hostEvents');
        for (const sbxId of phantoms) {
          recordHostEvent({
            hostId: id,
            sandboxId: sbxId,
            kind: 'phantom_reaped',
            severity: 'warn',
            message: `sandbox row was 'running' but host did not report ownership for >60s — marked failed-start`,
            context: { ownedCount: owned.length },
          });
        }
      }
    }
    // Reapable disk dirs — any jaildir on disk that's not in vms[] AND not in
    // any "we still need this" DB state. Safe-to-reap = sandbox row absent OR
    // (state in deleted/failed-start AND deleted_at > 30 min ago). Stopped/
    // archived sandboxes are LEFT (the host needs the jaildir to resume).
    let reapDisk: string[] = [];
    if (body.diskJailDirs && body.diskJailDirs.length) {
      const dirs = body.diskJailDirs.slice(0, 5000)
        .filter(s => /^sbx_[A-Z0-9]+$/.test(s));
      if (dirs.length) {
        const arrLit = `{${dirs.join(',')}}`;
        const keepRows = await db.execute(sql`
          SELECT id FROM ${sandboxes}
           WHERE id = ANY(${arrLit}::text[])
             AND deleted_at IS NULL
             AND (
               -- normal case: dir belongs to a sandbox assigned to this host
               (host_id = ${id} AND state NOT IN ('deleted')
                -- ...EXCEPT an 'archived' row whose master copy is in S3. Its
                -- jaildir is supposed to be gone (sandbox.archive removes it
                -- after a successful upload), so one that still exists is a
                -- leak: a restore extracted the ~40 GB dir, the boot failed,
                -- the row fell back to 'archived', and nothing ever cleaned
                -- up (3 such dirs on prod .121, 2026-07-25). Reaping is safe
                -- and self-healing — a later /start re-fetches from S3, which
                -- is exactly what an archived box does anyway. Gated on the
                -- key actually existing, so a local-only archive is untouched.
                AND NOT (state = 'archived' AND archive_s3_key IS NOT NULL))
               -- migration in flight: keep the partial transfer alive on the
               -- receiving host. host_id flips to target only AFTER step 3 of
               -- migrateSandbox; without this clause the target's heartbeat
               -- reaps the half-rsynced jaildir mid-transfer.
               OR state = 'migrating'
             )
           UNION
          SELECT id FROM ${sandboxes}
           WHERE id = ANY(${arrLit}::text[])
             AND host_id = ${id}
             AND state IN ('deleted', 'failed-start')
             AND deleted_at > NOW() - INTERVAL '30 minutes'
           UNION
          -- Phase 2 warm replica: protect the jail dir of any sandbox this
          -- host has registered as a replica for. Without this clause the
          -- reaper deletes the warm-cache rootfs + memory files on the next
          -- heartbeat after warm_chunks lands and the cross-host migrate
          -- fast path silently regresses to a cold S3 fetch on every resume.
          SELECT sandbox_id AS id FROM sandbox_replicas
           WHERE sandbox_id = ANY(${arrLit}::text[])
             AND host_id    = ${id}
           UNION
          -- Phase 2 warm in flight: warm_chunks creates the jail dir BEFORE
          -- the replica row exists (the row only lands after a successful
          -- materialize). The 165 s disk write straddles a heartbeat tick;
          -- without this clause the reaper deletes the half-materialized
          -- rootfs.ext4.tmp mid-write — observed 2026-05-28, surfaces as
          -- "cas.materialize rename: ... no such file or directory" and a
          -- failed sandbox.warm_chunks row.
          SELECT sandbox_id AS id FROM ${hostCommands}
           WHERE sandbox_id = ANY(${arrLit}::text[])
             AND host_id    = ${id}
             AND op         = 'sandbox.warm_chunks'
             AND status     IN ('pending', 'in_progress')
           UNION
          -- Unarchive in flight: tar is writing vms/<id>/ RIGHT NOW (p50 111 s,
          -- max 1985 s on prod — several heartbeats wide). The archived-row
          -- clause above would otherwise reap a half-extracted rootfs mid-write,
          -- turning a slow restore into a corrupt one. Belt-and-braces: /start
          -- flips the row to 'unarchiving' first, so this only matters if that
          -- update is lost or rolled back.
          SELECT sandbox_id AS id FROM ${hostCommands}
           WHERE sandbox_id = ANY(${arrLit}::text[])
             AND host_id    = ${id}
             AND op         = 'sandbox.unarchive'
             AND status     IN ('pending', 'in_progress')
        `);
        const keep = new Set((keepRows as any[]).map(r => r.id));
        reapDisk = dirs.filter(d => !keep.has(d));
      }
    }
    // Chunk-warmer feed: which chunked templates should this host pre-fetch?
    //
    // Popularity filter: only pre-warm templates that are demonstrably USED.
    // A template counts as popular if any of:
    //   (a) at least one sandbox is currently active on it
    //       (running|provisioning|stopped|paused)
    //   (b) at least one sandbox was created from it in the last 7 days
    //       (including soft-deleted ones — recent activity counts)
    //
    // Cold/unused chunked templates are left alone — the spawn path can
    // still materialize them on demand if anyone actually tries to use
    // them. Without this filter the warmer would proactively cache every
    // template's chunks on every host, which scales poorly past ~50
    // templates per region (we'd thrash local disk caching things nobody
    // uses). With it, hot templates remain warm-everywhere; long-tail
    // templates stay on their builder host until demand spreads.
    //
    // Further filters:
    //   - state=ready and manifest_s3_key NOT NULL (chunked)
    //   - region matches host's region OR is global (null region)
    //   - host doesn't already have the rootfs materialized locally
    //   - host hasn't reported the template as warmed in metadata
    //
    // Capped at 8 entries per heartbeat to bound the response size.
    // Skipped entirely when PT_S3_* isn't configured (nothing to warm).
    let warm: Array<{ templateId: string; manifestS3Key: string; totalSizeBytes: number }> = [];
    if (process.env.PT_S3_BUCKET) {
      const [hostRow] = await db.select({ region: hosts.region, metadata: hosts.metadata })
        .from(hosts).where(eq(hosts.id, id)).limit(1);
      if (hostRow) {
        const md: any = hostRow.metadata ?? {};
        const presence = md?.templatePresence?.templates ?? [];
        const alreadyMaterialized = new Set<string>(
          (presence as any[]).filter(p => p.hasRootfs).map(p => p.name),
        );
        const alreadyWarmed = new Set<string>((md?.warmedTemplates as string[]) ?? []);
        const cand = await warmCandidates(hostRow.region);  // region-cached 60s (see below)
        for (const t of cand) {
          if (alreadyWarmed.has(t.id)) continue;
          // Popularity gate: skip unused templates.
          const liveSbx = Number(t.live_sbx ?? 0);
          const lastUsedMs = t.last_used ? new Date(t.last_used as any).getTime() : 0;
          const recent = lastUsedMs > Date.now() - 7 * 24 * 3600 * 1000;
          if (liveSbx === 0 && !recent) continue;
          // Pull the on-disk dir name out of rootfs_path so we can match
          // against the host's templatePresence heartbeat.
          const m = String(t.rootfs_path || '').match(/\/templates\/([^/]+)\/rootfs\.ext4$/);
          const dirName = m ? m[1] : null;
          if (dirName && alreadyMaterialized.has(dirName)) continue;
          warm.push({
            templateId:    t.id,
            manifestS3Key: t.manifest_s3_key,
            totalSizeBytes: Number(t.total_size_bytes ?? 0),
          });
          if (warm.length >= 8) break;
        }

        // Cross-host fast-resume pre-warming. For each stopped sandbox
        // in this host's region whose snap was uploaded to S3 within
        // the last 24 h, queue its rootfs + memory chunk manifests so
        // the existing casWarm goroutine pulls the chunks into this
        // host's /var/platinum/data/cas-chunks cache in the background.
        //
        // When a future cross-host /resume schedules this sandbox to
        // land here, the migration path's sandbox.fetch_snap command
        // hits the local chunk cache instead of S3 — drops kortix-class
        // 8 GiB resume from ~60 s cold to ~3-5 s warm. No host-agent
        // change needed: the warmer is namespace-agnostic; it warms
        // whatever manifest S3 key the CP hands it. Template chunks
        // and sandbox snap chunks share the global chunks/<sha>/
        // keyspace so dedup is automatic.
        //
        // Cost guardrails:
        //   - Skip the source host (it already has the chunks locally).
        //   - 24 h age cap — long-stopped sandboxes are probably
        //     abandoned; not worth the bandwidth.
        //   - Reuses the per-host 8-entry warm cap so this can't drown
        //     out the template warm path during a fresh-template burst.
        //   - Dedup via the existing warmedTemplates set: we tag each
        //     entry "snap:<sbx>:rootfs" / "snap:<sbx>:memory" so the
        //     warmer marks them done after one successful chunk-pull
        //     pass and we stop re-feeding them.
        if (warm.length < 8) {
          const alreadyWarmedAny = alreadyWarmed; // reuse local from template block
          const snapCands = await db.execute(sql`
            SELECT id,
                   snap_refs_rootfs_key, snap_refs_rootfs_size,
                   snap_refs_mem_key,    snap_refs_mem_size,
                   snap_refs_uploaded_at
              FROM ${sandboxes}
             WHERE state = 'stopped'
               AND deleted_at IS NULL
               AND host_id <> ${id}
               AND region = ${hostRow.region}
               AND snap_refs_rootfs_key IS NOT NULL
               AND snap_refs_mem_key    IS NOT NULL
               AND snap_refs_uploaded_at > NOW() - INTERVAL '24 hours'
             ORDER BY snap_refs_uploaded_at DESC
             LIMIT 16
          `) as any[];
          for (const s of snapCands) {
            // Two manifests per sandbox (rootfs + memory). Push them as
            // separate warm entries so a partial failure only blocks one.
            const rootTag = `snap:${s.id}:rootfs`;
            const memTag  = `snap:${s.id}:memory`;
            if (!alreadyWarmedAny.has(rootTag)) {
              warm.push({
                templateId:    rootTag,
                manifestS3Key: String(s.snap_refs_rootfs_key),
                totalSizeBytes: Number(s.snap_refs_rootfs_size ?? 0),
              });
              if (warm.length >= 8) break;
            }
            if (!alreadyWarmedAny.has(memTag)) {
              warm.push({
                templateId:    memTag,
                manifestS3Key: String(s.snap_refs_mem_key),
                totalSizeBytes: Number(s.snap_refs_mem_size ?? 0),
              });
              if (warm.length >= 8) break;
            }
          }
        }
      }
    }

    // Orphaned-template reaping (mirrors reapDisk for jaildirs). A template
    // dir the host holds that has NO DB row at all is unschedulable dead weight
    // — test mock-*, a renamed-away base, a purged inline build. The host's 72h
    // rootfs evictor only touches S3-backed templates, so these pin forever.
    // A live template ALWAYS has a DB row (inserted at build, before any host
    // materializes it), so "present on host but absent from DB" is a safe
    // orphan signal. Fail-closed: only reap when the keep-set is non-empty, so
    // a failed/empty query can never instruct a host to wipe live templates.
    let reapTemplates: string[] = [];
    try {
      const present = (body.templatePresence?.templates ?? [])
        .map(t => t.name)
        .filter(n => n && n !== '_kernel' && n !== '..' && /^[a-zA-Z0-9._-]+$/.test(n));
      if (present.length) {
        const known = await db.execute(sql`
          SELECT DISTINCT CASE WHEN org_id IS NULL THEN name
                               ELSE lower(org_id) || '__' || name END AS dir
            FROM templates`);
        const keep = new Set((known as any[]).map((r: any) => r.dir));
        if (keep.size > 0) reapTemplates = present.filter(n => !keep.has(n));
      }
    } catch { reapTemplates = []; }

    // Snapshot-template keep-list. The host holds warm CH-snapshot dirs under
    // snapshot-templates/<name> (24-26 GB each: rootfs-template.ext4 +
    // memory-ranges). Only the ones the seed-baker actively wants alive
    // (static/dynamic pools + every stateful-<id> for a ready capture=stateful
    // template) are live; the rest are orphaned leftovers (retired warm pool,
    // deprecated stateful captures) that pin ~25 GB apiece forever — the
    // host's rootfs evictor never touched snapshot-templates/. We ship the
    // AUTHORITATIVE keep-set and the host reaps anything NOT in it that's also
    // atime-stale (>PT_TEMPLATE_EVICT_AFTER_HOURS). Fail-closed on the host:
    // an empty/absent list evicts nothing, so a query hiccup can never wipe a
    // live stateful snapshot (cold-boot from S3 is always the fallback anyway).
    let keepSnapshots: string[] = [];
    try { keepSnapshots = await desiredSnapshotNames(); } catch { keepSnapshots = []; }

    // Manifest keys for the template rootfs dirs this host holds that are
    // S3-backed + ready. Lets the host's sweepUnusedTemplateRootfs evict a
    // stale rootfs.ext4 even when its local .manifest-etag sidecar is missing
    // (older/legacy-materialized templates never wrote one, so they pinned
    // forever) — the host HEADs this key to confirm S3-backing before deleting.
    let templateManifests: Array<{ name: string; manifestS3Key: string }> = [];
    try {
      const present = (body.templatePresence?.templates ?? [])
        .filter(t => t.hasRootfs)
        .map(t => t.name)
        .filter(n => n && n !== '_kernel' && /^[a-zA-Z0-9._-]+$/.test(n));
      if (present.length) {
        const rows = await db.execute(sql`
          SELECT manifest_s3_key AS key,
                 CASE WHEN org_id IS NULL THEN name
                      ELSE lower(org_id) || '__' || name END AS dir
            FROM templates
           WHERE state = 'ready' AND manifest_s3_key IS NOT NULL`);
        const byDir = new Map<string, string>();
        for (const r of rows as any[]) if (r.dir && r.key) byDir.set(r.dir, r.key);
        for (const n of present) {
          const k = byDir.get(n);
          if (k) templateManifests.push({ name: n, manifestS3Key: k });
        }
      }
    } catch { templateManifests = []; }

    return c.json({ ok: true, stale, reapDisk, reapTemplates, warm, keepSnapshots, templateManifests });
  })

  // Long-poll-style: returns up to N pending commands for this host. Marks them in_progress.
  //
  // At-least-once delivery: marking in_progress at SEND time means a lost
  // response (TCP reset, edge blip, CP swap) strands the command — the host
  // never saw it, but the CP thinks it's executing, and the spawn hangs until
  // the visibility timeout kills it (hit live 2026-06-09). So the host ACKs
  // receipt (POST /commands/ack below), and this query RE-DELIVERS anything
  // picked >3s ago that was never acked. The host-agent dedupes by command id,
  // so a redelivery whose original DID arrive (ack lost instead) is a no-op.
  .post('/:id/commands/poll', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const max = parseInt(c.req.query('max') ?? '8');
    const rows = await db.execute(sql`
      WITH picked AS (
        SELECT id FROM ${hostCommands}
         WHERE host_id = ${id} AND finished_at IS NULL AND (
           status = 'pending'
           OR (status = 'in_progress' AND acked_at IS NULL
               AND picked_at < now() - interval '3 seconds')
         )
         ORDER BY created_at ASC
         LIMIT ${max}
         FOR UPDATE SKIP LOCKED
      )
      UPDATE ${hostCommands}
         SET status = 'in_progress', picked_at = now()
       WHERE id IN (SELECT id FROM picked)
       RETURNING *
    `);
    return c.json(rows);
  })

  // Delivery receipt: the host-agent confirms it RECEIVED these commands.
  // Unacked commands get redelivered by the poll query above.
  .post('/:id/commands/ack', async (c) => {
    const id = c.req.param('id');
    const guard = hostSelfGuard(c, id); if (guard) return guard;
    const body = z.object({ ids: z.array(z.string()).max(64) }).parse(await c.req.json());
    if (body.ids.length) {
      await db.update(hostCommands).set({ ackedAt: new Date() }).where(and(
        inArray(hostCommands.id, body.ids),
        eq(hostCommands.hostId, id),
      ));
    }
    return c.json({ ok: true });
  })

  .post('/:id/commands/complete', async (c) => {
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const body = CompleteBody.parse(await c.req.json());
    // Capture the original command so the audit row knows what op finished
    // and which sandbox it was for. Without this we'd lose the lineage once
    // the row is mutated below.
    const [origCmd] = await db.select().from(hostCommands).where(eq(hostCommands.id, body.commandId)).limit(1);

    // Idempotency: the host-agent retries lost completion posts, so a
    // duplicate can arrive after the command was already finalized. Applying
    // it twice would double-release capacity (releaseCapacity below) and
    // re-fire webhooks. First write wins; duplicates are acknowledged as-is.
    if (origCmd?.finishedAt) {
      return c.json({ ok: true, duplicate: true });
    }

    // Synthetic completions. watchCHExit (host-agent) posts commandId
    // 'synthetic-death-<sbx>' when a CH process dies UNEXPECTEDLY — there is
    // no host_commands row to finalize, so the generic transaction below hits
    // its 0-rows-finalized guard and SILENTLY DROPPED the stateUpdate: the
    // dead VM's row stayed 'running' until a reaper guessed (and the ping
    // reaper's guess used to soft-delete it — the sandbox just vanished).
    // Apply the transition directly, idempotently: only a live-state row on
    // THIS host flips, so a late/duplicate notification can't clobber a row
    // that already converged (e.g. the user /stop'd in the meantime).
    if (!origCmd && body.commandId.startsWith('synthetic-death-') && body.sandboxStateUpdate?.state === 'failed-start') {
      const u = body.sandboxStateUpdate;
      const flipped = await db.execute(sql`
        UPDATE ${sandboxes}
           SET state = 'failed-start',
               stopped_at = NOW(),
               error_message = ${u.errorMessage ?? 'host-agent: CH process exited'}
         WHERE id = ${u.sandboxId} AND host_id = ${hostId} AND deleted_at IS NULL
           AND state IN ('running', 'starting', 'resuming')
        RETURNING id, cpu, ram_mb, disk_gb, gpus
      `);
      const dead = (flipped as any[])[0];
      if (dead) {
        await releaseCapacity(hostId, dead.cpu, dead.ram_mb, dead.disk_gb, dead.gpus ?? 0).catch(() => {});
        const { volumes } = await import('../db/schema');
        await db.update(volumes).set({ attachedTo: null, state: 'available' })
          .where(eq(volumes.attachedTo, u.sandboxId)).catch(() => {});
        const { recordHostEvent } = await import('../hostEvents');
        recordHostEvent({
          hostId,
          sandboxId: u.sandboxId,
          kind: 'ch_died',
          severity: 'error',
          message: u.errorMessage ?? 'CH process exited unexpectedly',
          context: { synthetic: true },
        });
        console.warn(`[hosts] synthetic CH-death applied: ${u.sandboxId} → failed-start (host=${hostId})`);
      }
      return c.json({ ok: true, synthetic: true, applied: !!dead });
    }

    // Auto-retry on transient failures: if the agent reported 'failed' AND
    // the command has retry budget left, re-enqueue (status=pending,
    // picked_at=null, attempts+1) instead of finalizing. The host-agent's
    // poll picks it up next tick. NO state propagation in the retry path —
    // the sandbox/volume/template stays in its provisioning state until either
    // a retry succeeds or attempts is exhausted.
    //
    // Template builds get their OWN classified budget (buildRetry.ts) — the
    // 2026-07-24 incident: an 18.9% build-fail rate that was ~90% TRANSIENT
    // (registry/apt/uv/git-bake blips), permanently failing templates because every
    // build op is maxAttempts=1. We retry them HERE, on the explicit host 'failed'
    // completion (the build process has already exited → a rerun can't race a live
    // rootfs writer), UNLESS the failure is deterministic (isTerminalBuildFailure:
    // bad image ref / boot-test fail / EPERM / ENOSPC). This is DELIBERATELY decoupled
    // from hostCommandPolicy.maxAttempts (kept at 1) so the reconciler's
    // visibility-timeout reaper can't re-enqueue a build that's merely PAUSED-for-boots
    // and STILL RUNNING → two builds racing one rootfs write.
    const isBuild = isBuildOp(origCmd?.op);
    const buildTerminal = isBuild && body.status === 'failed'
      && isTerminalBuildFailure(body.errorMessage, (body.result as any)?.buildLogs);
    const effMaxAttempts = isBuild ? BUILD_MAX_ATTEMPTS : (origCmd?.maxAttempts ?? 1);
    const attemptsAfter = (origCmd?.attempts ?? 0) + 1;
    const willRetry = body.status === 'failed' && !!origCmd
      && attemptsAfter < effMaxAttempts && !buildTerminal;
    if (willRetry) {
      await db.update(hostCommands).set({
        status: 'pending',
        pickedAt: null,
        ackedAt: null,   // fresh delivery cycle — the retry must be re-acked
        attempts: attemptsAfter,
        errorMessage: body.errorMessage,
      }).where(and(eq(hostCommands.id, body.commandId), eq(hostCommands.hostId, hostId)));
      console.log(`[hosts] auto-retry cmd ${body.commandId} op=${origCmd!.op} attempt=${attemptsAfter}/${effMaxAttempts} reason=${body.errorMessage}`);
      if (isBuild) {
        const { recordHostEvent } = await import('../hostEvents');
        recordHostEvent({
          hostId, sandboxId: origCmd!.sandboxId, kind: 'build_retry', severity: 'warn',
          message: `${origCmd!.op}: transient build failure — retry ${attemptsAfter}/${effMaxAttempts}`,
          context: { commandId: origCmd!.id, op: origCmd!.op, attempt: attemptsAfter, reason: (body.errorMessage ?? '').slice(0, 300) },
        });
      }
      return c.json({ ok: true, retry: true, attempts: attemptsAfter });
    }

    // Single tx: cmd finalize + sandbox state update. Without this, the
    // reconciler can observe a window where the cmd is 'done' but the
    // sandbox row hasn't transitioned yet, which trips the causal
    // reconcileProvisioningRows / reconcileSnapshotBuilderRows sweeps as
    // a false-positive orphan.
    let webhookSbxRow: { orgId: string } | undefined;
    let duplicateRace = false;
    await db.transaction(async (tx) => {
      // Conditional finalize: WHERE finished_at IS NULL closes the race two
      // concurrent duplicate completes could win past the early check above —
      // only the first finalizes; the loser sees 0 rows and skips all side
      // effects (capacity release, volume detach, webhooks).
      const finalized = await tx.update(hostCommands).set({
        status: body.status,
        result: body.result,
        errorMessage: body.errorMessage,
        finishedAt: new Date(),
        attempts: attemptsAfter,
      }).where(and(
        eq(hostCommands.id, body.commandId),
        eq(hostCommands.hostId, hostId),
        sql`${hostCommands.finishedAt} IS NULL`,
      )).returning({ id: hostCommands.id });
      if (!finalized.length) { duplicateRace = true; return; }

      if (body.sandboxStateUpdate) {
        const u = body.sandboxStateUpdate;
        const upd: any = { state: u.state };
        if (u.internalIp) upd.internalIp = u.internalIp;
        if (u.errorMessage) upd.errorMessage = u.errorMessage;
        // Recoverable resize failure. A failed sandbox.resize_boot would otherwise
        // strand the sandbox in failed-start (un-startable) even though its disk +
        // stop-snap are intact on the host. Revert to the pre-resize size (stashed
        // by /resize in metadata.resize_prev) and 'stopped' so /start resumes the
        // intact snap at the old size, or the user can retry. Rewriting u.state to
        // 'stopped' here lets the existing logic below release the (new) capacity
        // and skip the volume-detach. Gated on the resize_boot op → zero effect on
        // create/start/stop/delete/archive failures.
        if (u.state === 'failed-start' && origCmd?.op === 'sandbox.resize_boot') {
          const [pre] = await tx.select().from(sandboxes).where(eq(sandboxes.id, u.sandboxId)).limit(1);
          const prev = (pre?.metadata as any)?.resize_prev;
          if (prev && typeof prev.cpu === 'number') {
            u.state = 'stopped';
            upd.state = 'stopped';
            upd.cpu = prev.cpu; upd.ramMb = prev.ramMb; upd.diskGb = prev.diskGb;
            upd.errorMessage = `resize failed; reverted to ${prev.cpu}c/${prev.ramMb}m: ${(u.errorMessage ?? '').slice(0, 300)}`;
            upd.metadata = sql`COALESCE(${sandboxes.metadata}, '{}'::jsonb) - 'resize_prev'`;
          }
        }
        // Clear the resize marker on a successful resize boot too (housekeeping).
        if (u.state === 'running' && origCmd?.op === 'sandbox.resize_boot') {
          upd.metadata = sql`COALESCE(${sandboxes.metadata}, '{}'::jsonb) - 'resize_prev'`;
        }
        if (u.state === 'running' && !upd.startedAt) upd.startedAt = new Date();
        // Any terminal state must release capacity. Missing 'failed-start' here was the
        // root cause of the 503 "no capacity" errors under burst load — failed creates
        // kept their cpu/ram allocation forever.
        if (u.state === 'stopped' || u.state === 'deleted' || u.state === 'failed-start') {
          const stoppedAt = new Date();
          upd.stoppedAt = stoppedAt;
          const [sbx] = await tx.select().from(sandboxes).where(eq(sandboxes.id, u.sandboxId)).limit(1);
          // RESIDUAL FLUSH. This is the single place every stop funnels through
          // (user /stop, /pause, auto-stop, the negative-balance reaper, drain), so
          // the interval is closed out here rather than at six separate claim sites.
          //
          // Without it, everything since the last 60s sample was simply lost: the
          // compute base is floored at started_at, which is re-stamped on the next
          // transition to running, so the pre-stop remainder could never be billed.
          // That also made a stop/start loop timed just under the tick approach a
          // $0 compute bill, and the tick phase is discoverable through
          // GET /v1/sandboxes/:id/usage.
          //
          // Compute only for a real running -> stopped transition. 'deleted' was
          // already closed out by the delete handler (the watermark's finalized_at
          // makes this a no-op), and a 'failed-start' box is not terminal — it can
          // still be resized or restarted.
          if (u.state === 'stopped' && sbx) {
            const { finalizeInterval, isComputeState } = await import('../billingFinalize');
            // AWAITED, and settled inside THIS transaction. Fire-and-forget was a
            // straight revenue hole: the residual was metered by a promise nobody
            // waited on, whose result nobody read, and which charged nothing at
            // all. The debit now commits with the state transition, under a
            // SAVEPOINT so a billing failure rolls back only the billing — a stop
            // that cannot be charged must still complete, or the box wedges in
            // 'stopping' and accrues compute forever.
            try {
              const flush = await finalizeInterval({
                spec: { sandboxId: sbx.id, orgId: sbx.orgId, userId: sbx.createdBy ?? null,
                        cpu: sbx.cpu, ramMb: sbx.ramMb, diskGb: sbx.diskGb },
                endAt: stoppedAt,
                // Pre-transition state, read BEFORE the UPDATE. A failed
                // sandbox.resize_boot is rewritten from 'failed-start' to 'stopped'
                // upstream, and /resize only accepts an already-stopped box, so an
                // unconditional true billed phantom cpu+ram for a box never running.
                computeUntil: isComputeState(sbx.state),
                terminal: false,
                tx,
              });
              if (flush.billed) {
                console.log(`[billing] stop flush ${sbx.id} compute=${flush.computeSecs}s storage=${flush.storageSecs}s ` +
                            `micros=${Math.round(flush.micros)} debited=${flush.debitedMicros}`);
              }
            } catch (e: any) {
              // Visible and actionable: the interval was NOT claimed (the
              // savepoint rolled the watermark back with it), so this is money
              // owed that no later cycle will pick up on its own.
              console.error(`[billing] stop flush FAILED for ${sbx.id} — residual unbilled: ${e?.message ?? e}`);
            }
          }
          if (sbx?.hostId) await releaseCapacity(sbx.hostId, sbx.cpu, sbx.ramMb, sbx.diskGb, sbx.gpus ?? 0, tx);
          // On delete OR failed-start: detach any attached volumes.
          if (u.state === 'deleted' || u.state === 'failed-start') {
            const { volumes } = await import('../db/schema');
            await tx.update(volumes).set({ attachedTo: null, state: 'available' })
              .where(eq(volumes.attachedTo, u.sandboxId));
          }
        }
        if (u.state === 'deleted') upd.deletedAt = new Date();
        if (u.state === 'archived' && origCmd?.op === 'sandbox.archive') {
          const r = (body.result ?? {}) as any;
          if (r.s3Bucket) upd.archiveS3Bucket = r.s3Bucket;
          if (r.s3Key)    upd.archiveS3Key    = r.s3Key;
          if (r.s3ETag)   upd.archiveS3Etag   = r.s3ETag;
          if (typeof r.sizeBytes === 'number') upd.archivedSizeBytes = r.sizeBytes;
        }
        // FMEA G2/C5 split-brain guard: a late start/resume completion must not
        // write 'running' (+ this host's IP) onto a row that has since moved to
        // another host. Scenario: a migrate whose target-start exceeded the 30s
        // waitState rolled back to the source (host_id → source), but the target
        // CH later finishes booting and posts 'running' here → two live CH for
        // one row. Guard run-transitions on the row STILL being on the reporting
        // host; if it moved, the stale completion is dropped (0 rows updated).
        const runGuarded = u.state === 'running' &&
          (origCmd?.op === 'sandbox.start' || origCmd?.op === 'sandbox.resume');
        // Deleted-clobber guard: once deleted_at is stamped the row is a tombstone
        // (DELETE sets deleted_at NOW, before the host's async completions land).
        // A late NON-'deleted' completion — e.g. a 'stopped' from a stop cmd that
        // raced the delete, or a straggling 'running' — must NOT resurrect it to a
        // live, billable, startable state. This was a prod drift source: DELETE on a
        // running box enqueued stop+delete; the stop completion arrived AFTER the
        // delete and wrote state='stopped' onto the deleted_at-set row → a
        // 'stopped'+deleted zombie that the auto-stop/reconciler then targeted.
        // 'deleted' itself is always allowed (it's the terminal the tombstone wants).
        const deletedClobberGuard = u.state !== 'deleted';
        const conds = [eq(sandboxes.id, u.sandboxId)];
        if (runGuarded) conds.push(eq(sandboxes.hostId, hostId));
        if (deletedClobberGuard) conds.push(sql`${sandboxes.deletedAt} IS NULL`);
        const updWhere = conds.length === 1 ? conds[0] : and(...conds);
        await tx.update(sandboxes).set(upd).where(updWhere);
        const [sbxRow] = await tx.select({ orgId: sandboxes.orgId }).from(sandboxes).where(eq(sandboxes.id, u.sandboxId)).limit(1);
        webhookSbxRow = sbxRow as any;
      }
    });
    if (duplicateRace) return c.json({ ok: true, duplicate: true });

    // host_events: record failed commands + sandbox failures to the
    // unified host-event timeline so operators can see "what happened
    // on host X over the last hour" in one place, tied to a sandbox
    // when applicable. Non-blocking — never delays the response.
    if (origCmd && body.status === 'failed') {
      const { recordHostEvent } = await import('../hostEvents');
      // A backup that found its sandbox already stopped/deleted is a benign race,
      // not an incident — it is still RECORDED on the timeline, just at 'warn' so
      // it never pages. Only 'error' reaches Better Stack (hostEvents.shouldCapture).
      // 25 of 26 such failures in 7 days were this race; alerting on healthy
      // behaviour is how a channel gets ignored. See isBenignCommandFailure.
      const benign = isBenignCommandFailure(origCmd.op, body.errorMessage);
      recordHostEvent({
        hostId,
        sandboxId: origCmd.sandboxId,
        kind: benign ? 'cmd_failed_benign' : 'cmd_failed',
        severity: benign ? 'warn' : 'error',
        message: `${origCmd.op}: ${body.errorMessage ?? 'no error message'}`,
        context: { commandId: origCmd.id, op: origCmd.op, attempts: attemptsAfter, errorMessage: body.errorMessage, benign },
      });
    }
    if (body.sandboxStateUpdate?.state === 'failed-start') {
      const { recordHostEvent } = await import('../hostEvents');
      // Stash the template id so the health-drain can tell a HOST defect
      // (cold-boots failing across MANY distinct templates → drain) from a
      // single bad image (failures all on one template → don't drain).
      const [fs] = origCmd?.sandboxId
        ? await db.select({ templateId: sandboxes.templateId }).from(sandboxes).where(eq(sandboxes.id, origCmd.sandboxId)).limit(1)
        : [undefined as any];
      recordHostEvent({
        hostId,
        sandboxId: body.sandboxStateUpdate.sandboxId,
        kind: 'failed_start',
        severity: 'error',
        message: body.sandboxStateUpdate.errorMessage ?? 'sandbox failed to start (no detail)',
        context: { op: origCmd?.op, commandId: origCmd?.id, templateId: fs?.templateId ?? null, errorMessage: body.sandboxStateUpdate.errorMessage },
      });
    }

    // Audit + webhook fire AFTER tx commits — they're best-effort side
    // effects that must not roll the state change back.
    if (origCmd && origCmd.op?.startsWith('sandbox.')) {
      const [sbx] = origCmd.sandboxId
        ? await db.select().from(sandboxes).where(eq(sandboxes.id, origCmd.sandboxId)).limit(1)
        : [null as any];
      db.insert(auditEvents).values({
        id: `aud_${ulid()}`,
        orgId: sbx?.orgId ?? null,
        apiKeyId: null,
        action: `host.${origCmd.op}.${body.status}`,
        resourceType: 'sandbox',
        resourceId: origCmd.sandboxId ?? null,
        metadata: { hostId, commandId: origCmd.id, op: origCmd.op, errorMessage: body.errorMessage ?? null },
        ip: null,
        actorType: 'system',
        status: body.status === 'failed' ? 'error' : 'ok',
      }).catch(() => {});
    }

    if (body.sandboxStateUpdate && webhookSbxRow && webhookSbxRow.orgId !== 'org_pool_warm_internal') {
      try {
        const { fireWebhook } = await import('../webhookEmitter');
        fireWebhook(webhookSbxRow.orgId, 'sandbox.state_updated', {
          sandbox_id: body.sandboxStateUpdate.sandboxId,
          state: body.sandboxStateUpdate.state,
          internal_ip: body.sandboxStateUpdate.internalIp,
        });
      } catch {}
    }

    // sandbox.backup completes WITHOUT a sandboxStateUpdate (the sandbox is
    // still running) — its result lives on a separate orthogonal column set
    // (backupState / lastBackupAt / backupS3*) so the lifecycle isn't
    // disturbed. Reconciler / cron uses backupState to decide what to do
    // next.
    // sandbox.snapshot completion: INSERT the snapshots row here, in the
    // complete handler, so the API timeout path can't lose the result.
    // The /snapshot POST handler waits up to 60-180 s for done, but kortix
    // 8 GiB snapshots can take 80-90 s. Old bug: API timed out → returned
    // 504 → never INSERTed the snapshots row → on-disk snapshot existed
    // but couldn't be restored (DB had no manifest entry). Now the row
    // appears as soon as the host-agent reports success, regardless of
    // whether the original HTTP request is still waiting.
    if (origCmd?.op === 'sandbox.snapshot' && origCmd.sandboxId && body.status === 'done') {
      const r = (body.result ?? {}) as any;
      const payload = (origCmd.payload ?? {}) as any;
      const snapId = payload.snapshotId as string | undefined;
      if (snapId) {
        const { snapshots } = await import('../db/schema');
        const { sign: sigSign } = await import('../snapshotSig');
        const manifestHash = String(r.manifestHash ?? '');
        const sizeBytes = r.sizeBytes ?? 0;
        const envelope = manifestHash
          ? sigSign({
              v: 1, sandbox_id: origCmd.sandboxId, snapshot_id: snapId,
              manifest_hash: manifestHash, size_bytes: sizeBytes,
              ts: Math.floor(Date.now() / 1000),
            })
          : null;
        // ON CONFLICT DO NOTHING: the /snapshot handler may have INSERTed
        // already if it managed to complete before timeout.
        await db.insert(snapshots).values({
          id: snapId,
          sandboxId: origCmd.sandboxId,
          manifestKey: r.path ?? `local://${origCmd.sandboxId}/${snapId}`,
          manifestSignature: envelope ? JSON.stringify(envelope) : 'unsigned-v1',
          sizeBytes,
          uniqueBytes: r.sizeBytes ?? 0,
        }).onConflictDoNothing();
      }
    }

    if (origCmd?.op === 'sandbox.backup' && origCmd.sandboxId) {
      const upd: any = {};
      if (body.status === 'done') {
        const r = (body.result ?? {}) as any;
        upd.backupState = 'completed';
        upd.lastBackupAt = new Date();
        if (r.s3Bucket) upd.backupS3Bucket = r.s3Bucket;
        if (r.s3Key)    upd.backupS3Key    = r.s3Key;
        if (r.s3ETag)   upd.backupS3Etag   = r.s3ETag;
        if (typeof r.sizeBytes === 'number') upd.backupSizeBytes = r.sizeBytes;
      } else {
        upd.backupState = 'error';
      }
      await db.update(sandboxes).set(upd).where(eq(sandboxes.id, origCmd.sandboxId));
    }

    // Template build completion: ratify state + persist buildLogs + content_hash.
    // We don't bother with a sandboxStateUpdate-equivalent here — the cmd row's
    // status already reflects success/failure, and we look up the template via the
    // result payload's templateId.
    //
    // OP-SCOPED (2026-07-22): ratify ONLY for ops that actually produce/mutate a
    // template rootfs — build_from_*, patch, chunkify, boot_test. Several OTHER
    // template ops echo result.templateId without producing a rootfs; the worst is
    // template.build_cancel (the kill op), whose own 'done' completion would
    // otherwise fall into this block and flip the just-cancelled 'failed' row back
    // to 'ready' (isDone=true; the ne('deprecated') guard doesn't catch 'failed') —
    // wiping the cancel note + content hash, firing a spurious ready webhook, and
    // advertising a rootfs that was SIGKILLed mid-build. Gate on the source op so a
    // non-producing op can never ratify. (The killed build's OWN completion is
    // already neutralized separately: /cancel terminalizes that command, so it hits
    // the finishedAt duplicate short-circuit above before reaching here.)
    const r = (body.result ?? {}) as any;
    const ratifiesTemplate = !!origCmd && /^template\.(build_from_|patch$|chunkify$|boot_test$)/.test(origCmd.op);
    if (r.templateId && ratifiesTemplate) {
      const { templates } = await import('../db/schema');
      const isDone = body.status === 'done';
      // Best-effort SHA-256 of the produced rootfs so the template's content_hash
      // field is populated even when the build came in via the host-agent path.
      let contentHash: string | undefined;
      if (isDone && r.rootfsPath) {
        // The rootfs file is created by the template-from-docker.sh script running
        // as root, so the control-plane user usually can't open() it directly.
        // Shell out to `sha256sum` via sudo (passwordless in our deploy) — that
        // works regardless of file ownership.
        try {
          const out = Bun.spawnSync(['sudo', '-n', 'sha256sum', r.rootfsPath]).stdout.toString();
          const m = out.match(/^([0-9a-f]{64})/);
          if (m) contentHash = m[1];
        } catch {}
      }
      // Chunked-CAS manifest fields: host-agent uploads the rootfs to S3
      // as content-addressed 1 MiB chunks after a successful build, then
      // hands back the manifest key + size metadata here. We persist them
      // so any future spawn on a host that doesn't yet hold the rootfs
      // file can materialize it from S3. Legacy host-pinned templates
      // (where host-agent had no S3 configured) leave these undefined and
      // keep working via the hostId pin.
      // A FAILED template must always carry a reason — see
      // buildLogsForCompletion for why `?? body.errorMessage` was not enough.
      const updateSet: Record<string, unknown> = {
        state: isDone ? 'ready' : 'failed',
        buildLogs: buildLogsForCompletion(isDone, r.buildLogs, body.errorMessage),
        contentHash: contentHash ?? null,
      };
      // P8 size recording (2026-07-25, inert): dedicated column for the
      // measured on-disk rootfs size, reported directly by the build (a
      // stat() right after creating the file) regardless of whether it also
      // went through CAS chunking below. GUARD: only ever WRITE the key when
      // THIS completion carries a concrete number — deliberately NOT
      // `r.rootfsSizeBytes ?? null`. Unlike contentHash above (which
      // intentionally clears on a failed completion — a failed build's
      // rootfs isn't valid), a size must never be null-overwritten by a
      // LATER failed re-ratify of the SAME template (e.g. template.chunkify
      // completing with its own CAS upload failed): omitting the key
      // entirely when absent leaves the column at whatever a prior
      // successful build already recorded. Nothing reads this for
      // scheduling/capacity yet — pure reporting.
      if (typeof r.rootfsSizeBytes === 'number' && Number.isFinite(r.rootfsSizeBytes) && r.rootfsSizeBytes >= 0) {
        updateSet.rootfsSizeBytes = r.rootfsSizeBytes;
      }
      if (isDone && typeof r.manifestS3Key === 'string' && r.manifestS3Key.length > 0) {
        updateSet.manifestS3Key  = r.manifestS3Key;
        updateSet.manifestSha256 = r.manifestSha256 ?? null;
        updateSet.chunkSize      = r.chunkSize     ?? null;
        updateSet.totalSizeBytes = r.totalSizeBytes ?? null;
        updateSet.chunkCount     = r.chunkCount    ?? null;
        // The host pin is no longer needed: the template is reachable
        // from S3, so any host in the same region (or any host at all
        // for global S3) can spawn it. Clearing hostId is what flips the
        // scheduler from "must place on builder host" to "place anywhere".
        updateSet.hostId         = null;
      }
      // 'deprecated' is terminal — never ratify over it. DELETE /v1/templates/:id
      // soft-deletes a still-building row (no sandboxes reference it, so the
      // in-use check passes); an unconditional write here then RESURRECTED it:
      // state flipped back to 'ready' under the mangled __deleted_ name, the
      // org quota silently re-consumed, a template.state_updated(ready) webhook
      // fired for a template the user deleted, and (capture='stateful') the
      // warm-snapshot machinery started re-capturing for it. The guard must be
      // state<>'deprecated' rather than state='building': template.chunkify
      // completes against a 'ready' row and relies on this same write to
      // persist its manifest fields.
      const ratified = await db.update(templates).set(updateSet)
        .where(and(eq(templates.id, r.templateId), ne(templates.state, 'deprecated')))
        .returning({ id: templates.id });
      // A build that reaches 'failed' here has already exhausted its transient-retry
      // budget OR was classified terminal (buildRetry.ts) — record it distinctly from
      // a first-blip cmd_failed so the timeline shows "we actually gave up", with the
      // attempt count. Mirrors boot_failed_terminal / restore_failed_terminal.
      if (!isDone && ratified.length && isBuildOp(origCmd?.op)) {
        const { recordHostEvent } = await import('../hostEvents');
        recordHostEvent({
          hostId, sandboxId: origCmd?.sandboxId ?? null, kind: 'build_failed_terminal', severity: 'error',
          message: `${origCmd?.op}: build failed after ${attemptsAfter} attempt(s)` +
            (buildTerminal ? ' (terminal — not retried)' : ' (retries exhausted)'),
          context: { commandId: origCmd?.id, op: origCmd?.op, attempts: attemptsAfter, terminal: buildTerminal, templateId: r.templateId },
        });
      }
      if (!ratified.length) {
        // Deleted mid-build (or already hard-purged by the reconciler's
        // deprecated-row sweep). The build's on-disk/S3 artifacts are orphaned
        // here — cleanup is the disk reaper / cleanup-orphans script's job.
        console.warn(`[hosts] template ${r.templateId} build completed but the row is deprecated or purged (deleted mid-build) — not ratifying`);
      } else {
        try {
          const { fireWebhook } = await import('../webhookEmitter');
          const [t] = await db.select().from(templates).where(eq(templates.id, r.templateId)).limit(1);
          if (t?.orgId) fireWebhook(t.orgId, 'template.state_updated', {
            template_id: r.templateId, state: isDone ? 'ready' : 'failed', image: t.image,
          });
          // Stateful lifecycle: a REBUILD of a capture='stateful' template makes
          // its existing warm snapshot stale — forks would keep serving the OLD
          // rootfs (caught live 2026-06-10: a fixed template's forks still ran
          // the broken build). Drop the snapshot on every host and re-capture.
          if (isDone && t?.capture === 'stateful') {
            const { invalidateStatefulSnapshot } = await import('../seedBaker');
            void invalidateStatefulSnapshot(t.id).catch((e: any) =>
              console.warn(`[stateful] snapshot invalidation for ${t.id}: ${e?.message ?? e}`));
          }
        } catch {}
      }
    }

    return c.json({ ok: true });
  })

  // Incremental BUILD-LOG STREAM (2026-07-22). The host-agent POSTs build output
  // in ~1.5s chunks WHILE a template is building, instead of only shipping the
  // full log at /commands/complete. This is what makes the panel show live apt/pip
  // lines within seconds of a build starting, and — via build_last_output_at — lets
  // the UI tell a slow-but-alive build ("last output 3s ago") from a wedged one
  // ("no output for 4m"). Best-effort + idempotent-ish: we APPEND the chunk to
  // build_logs (tail-capped to 32 KiB so a runaway can't bloat the row), bump
  // build_last_output_at=now(), and set a coarse build_phase the host derived. We
  // only write to a row that is STILL building — a late chunk arriving after the
  // build completed (ready/failed) or was deleted must never clobber the final
  // state or resurrect a deprecated row. Host-bound bearer, same as complete.
  .post('/:id/build-logs', async (c) => {
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const body = z.object({
      templateId: z.string().min(1),
      chunk:      z.string().default(''),   // newly-produced tail of build output
      phase:      z.string().max(48).optional(),
      // PROGRESS vs LIVENESS (provider-migration hardening, Phase 5). The host
      // sets progress=true when this POST reflects DEFENSIBLE work — real output,
      // measured cpu/io movement of the build process tree, or a legitimate
      // paused-for-boot freeze. A bare "still alive, nothing happening" heartbeat
      // sets progress=false. We NEVER equate a false-progress heartbeat with
      // progress: it advances only build_last_heartbeat_at (liveness), so a
      // chatty log goroutine can't keep build_last_output_at fresh over a wedged
      // child. Defaults false so an older agent that omits the field only ever
      // bumps liveness — but such agents don't send heartbeats at all, and a real
      // output chunk still counts as progress via the `|| chunk<>''` below.
      progress:   z.boolean().optional(),
    }).parse(await c.req.json());
    const { templates } = await import('../db/schema');
    // A real (non-empty) output chunk is ALWAYS progress, regardless of the flag
    // (covers agents that ship output without setting progress). An empty chunk
    // is progress only if the host explicitly said so (paused / cpu-io movement).
    const isProgress = (body.progress ?? false) || body.chunk.length > 0;

    // AUTHZ / OBSOLETE-ATTEMPT FENCE (Phase 5 LOG/HOST AUTHZ, 2026-07-23).
    // hostSelfGuard proves the :id path == caller; this proves the caller is the
    // template's CURRENT builder. Require a LIVE (pending/in_progress) PRODUCING
    // host_command on THIS host for THIS template. That single term replaces the
    // old two-armed check and closes a real hole: after a host-loss failover
    // re-enqueues the build on host B (and terminalizes host A's command), the
    // OLD host A could still POST here — the previous EXISTS arm matched ANY of
    // A's commands for the template regardless of status, so a superseded /
    // partitioned predecessor could keep stamping build_last_output_at + build_
    // phase, clobbering B's progress and resetting the stall clock. Gating on a
    // LIVE PRODUCING command means a terminalized (obsolete) attempt matches
    // nothing → 0 rows updated → 409, and it never touches current timestamps.
    // Op allow-list excludes template.build_cancel (not a producing op).
    // TIMESTAMP COUPLING INVARIANT (load-bearing for the stall reaper). Every
    // accepted POST stamps build_last_heartbeat_at = NOW() UNCONDITIONALLY, while
    // build_last_output_at is stamped to NOW() only when isProgress — so
    // output_at ≤ heartbeat_at always holds, and output_at is NEVER advanced
    // independently of heartbeat_at. reconcileStalledTemplateBuilds relies on this:
    // it fires only on (heartbeat FRESH + output STALE), which an OLD agent (never
    // posts progress=false → isProgress always true → output_at tracks heartbeat_at
    // in lockstep) can never produce. Do NOT stamp output_at without also stamping
    // heartbeat_at, or you break the old-agent false-kill protection.
    const updated = await db.execute(sql`
      UPDATE ${templates}
         SET build_logs = RIGHT(COALESCE(build_logs, '') || ${body.chunk}, 32768),
             build_last_heartbeat_at = NOW(),
             build_last_output_at = ${isProgress ? sql`NOW()` : sql`build_last_output_at`},
             build_phase = COALESCE(${body.phase ?? null}, build_phase)
       WHERE id = ${body.templateId} AND state = 'building'
         AND EXISTS (
           SELECT 1 FROM host_commands hc
            WHERE hc.host_id = ${hostId}
              AND hc.payload->>'templateId' = ${body.templateId}
              AND hc.status IN ('pending', 'in_progress')
              AND hc.op IN ${BUILD_PRODUCING_OPS_SQL}
         )
      RETURNING id
    `);
    if (!(updated as any[]).length) {
      // Nothing matched: this host has no live producing command for this
      // template — an obsolete/superseded attempt, a finished build, or a not-
      // 'building' row. Refuse (409) and record it so a clobbering predecessor
      // is visible in the incident timeline. Deduped so a stuck old host that
      // keeps retrying can't flood the events table.
      const { recordHostEvent } = await import('../hostEvents');
      recordHostEvent({
        hostId,
        kind: 'build_output_rejected_obsolete',
        severity: 'warn',
        message: `rejected /build-logs from ${hostId} for template ${body.templateId}: no live producing command on this host (superseded/finished attempt)`,
        context: { templateId: body.templateId, isProgress },
        dedupeWithinMinutes: 30,
      });
      return c.json({ error: 'no live build command for this template on this host', code: 'obsolete_build_attempt' }, 409);
    }
    return c.json({ ok: true });
  })

  // Cross-host fast-resume — host-agent reports S3 refs for a paused
  // sandbox's rootfs + memory dump after async upload completes. The
  // migration path reads these to skip rsync and pull the snap chunked
  // from S3 instead. Strictly best-effort on the host side: a missing
  // POST here means the sandbox's snap stays local-only and cross-host
  // /resume falls back to the existing rsync transfer (no regression).
  //
  // Auth: same internal-host bearer the heartbeat + commands/complete
  // routes use (host-bound api key with scopes ['host:*'], promoted to
  // admin role by auth.ts:138). The :id in the path is the HOST id; we
  // verify the sandbox actually belongs to that host before writing —
  // otherwise a compromised host could overwrite snap pointers for
  // sandboxes hosted elsewhere.
  .post('/:id/sandboxes/:sbxId/snap-refs', async (c) => {
    const auth = c.get('auth');
    // 'host' too — this is a host-agent call; hostSelfGuard pins it to its own id.
    if (auth?.role !== 'admin' && auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const sbxId = c.req.param('sbxId');
    const body = (await c.req.json().catch(() => null)) as null | {
      rootfsManifestKey?: string;
      rootfsSizeBytes?: number;
      memManifestKey?: string;
      memSizeBytes?: number;
      sidecarS3Key?: string;
      sidecarSizeBytes?: number;
      s3Bucket?: string;
      // cleared: the host took a DISK-ONLY stop (no memory image), so any
      // pointers from a prior full stop now reference STALE RAM. Null the
      // pointer columns so migration's S3 fast path can't restore pre-stop
      // memory. This clears DB columns ONLY — the S3 objects (manifests,
      // CAS chunks) are never deleted; chunks are content-addressed and
      // shared across sandboxes/templates/orgs.
      cleared?: boolean;
    };
    if (!body) return c.json({ error: 'invalid json' }, 400);
    // Verify host ownership. Cross-host write would corrupt the pointer:
    // imagine host-A's bad heartbeat sneaking a snap-ref claim onto a
    // sandbox that's actively running on host-B. The sandbox's hostId
    // is authoritative for *where the sandbox is right now*; we accept
    // the write only if the reporting host matches.
    const [sbx] = await db.select({ hostId: sandboxes.hostId, state: sandboxes.state })
      .from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1);
    if (!sbx) return c.json({ error: 'sandbox not found' }, 404);
    if (sbx.hostId !== hostId) {
      return c.json({ error: 'sandbox not on this host', hostId: sbx.hostId, state: sbx.state }, 409);
    }
    // Manifest-ownership gate (CATASTROPHIC if missing — FMEA G1, 2026-06-14).
    // A host key is trusted to report ITS sandboxes, but a compromised/buggy
    // host could point sandbox A's snap-refs at sandbox B's manifest → A's next
    // cross-host restore would fetch B's RAM+rootfs from S3 (cross-tenant
    // disclosure; SHA-verify can't catch it — the SHAs come from the supplied
    // manifest). The host-agent always writes a sandbox's manifests under its
    // OWN key path (…/vms/<sbxId>/{rootfs,memory}.manifest), so require every
    // supplied key to contain this sandbox's id.
    if (!body.cleared) {
      const owns = (k?: string) => !k || k.includes(`/${sbxId}/`);
      if (!owns(body.rootfsManifestKey) || !owns(body.memManifestKey) || !owns(body.sidecarS3Key)) {
        console.warn(`[snap-refs] REJECT cross-sandbox manifest: host ${hostId} sbx ${sbxId} rootfs=${body.rootfsManifestKey} mem=${body.memManifestKey}`);
        return c.json({ error: 'snap-ref manifest key does not belong to this sandbox' }, 403);
      }
    }
    if (body.cleared) {
      // Pointer invalidation, not an upload: bump snap_version so any
      // sandbox_replicas rows registered against the stale version fall
      // out of the /resume scheduler's join, skip the H2H warm dispatch
      // (there is nothing to warm), and leave snap_refs_uploaded_at NULL
      // so the migration freshness guard also rejects the refs.
      await db.execute(sql`
        UPDATE ${sandboxes}
           SET snap_refs_bucket      = NULL,
               snap_refs_rootfs_key  = NULL,
               snap_refs_rootfs_size = NULL,
               snap_refs_mem_key     = NULL,
               snap_refs_mem_size    = NULL,
               snap_refs_sidecar_key = NULL,
               snap_refs_uploaded_at = NULL,
               snap_version          = snap_version + 1
         WHERE id = ${sbxId}
      `);
      return c.json({ ok: true, cleared: true });
    }
    // Snap upload completed → bump snap_version atomically. Any prior
    // sandbox_replicas rows for THIS sandbox at the prior snap_version
    // remain (we don't delete them — they represent disk state that's
    // still useful for de-duped chunks against future versions) but
    // are filtered out by the /resume scheduler's `WHERE snap_version =
    // sandboxes.snap_version` join, so they don't get picked as
    // fast-resume targets. New replicas get registered against the
    // newly-bumped version by the warm_chunks dispatch below.
    const [updated] = await db.execute(sql`
      UPDATE ${sandboxes}
         SET snap_refs_bucket       = ${body.s3Bucket ?? null},
             snap_refs_rootfs_key   = ${body.rootfsManifestKey ?? null},
             snap_refs_rootfs_size  = ${body.rootfsSizeBytes ?? null},
             snap_refs_mem_key      = ${body.memManifestKey ?? null},
             snap_refs_mem_size     = ${body.memSizeBytes ?? null},
             snap_refs_sidecar_key  = ${body.sidecarS3Key ?? null},
             snap_refs_uploaded_at  = NOW(),
             snap_version           = snap_version + 1
       WHERE id = ${sbxId}
       RETURNING snap_version, host_id, snap_refs_bucket, snap_refs_rootfs_key, snap_refs_mem_key
    `) as any[];
    if (!updated) return c.json({ ok: true });
    const snapVersion = Number(updated.snap_version);

    // Phase 2 H2H dispatch: warm chunks on family peers. After the
    // source host finishes its S3 upload, family peers download the
    // chunks into their local CAS cache so a future /resume that
    // re-homes the sandbox onto a peer hits warm disk instead of
    // pulling 1+ GB through S3. Best-effort: a failed enqueue here
    // doesn't fail the snap-refs write — the source-host /resume path
    // still works regardless of replicas. Fire-and-forget on the
    // request thread to keep the host-agent's post snappy.
    (async () => {
      try {
        // Source host family — peers in the same family are the ones
        // whose CPUID can satisfy CH /restore on this snap. Anything
        // else is wasted bytes.
        const [src] = await db.select({ family: hostsTable.family })
          .from(hostsTable).where(eq(hostsTable.id, hostId)).limit(1);
        if (!src || !src.family) return;
        const peers = await db.select({ id: hostsTable.id })
          .from(hostsTable)
          .where(and(
            eq(hostsTable.family, src.family),
            ne(hostsTable.id, hostId),
            eq(hostsTable.state, 'ready'),
          ));
        if (peers.length === 0) return; // single-host family; nothing to warm
        // Cap fanout. N=2 is the sweet spot for a 3-5 box family: enough
        // redundancy that one peer can serve fast-resume even if another
        // is busy or rebooting, without amplifying S3 GET cost by the
        // whole-family-count. Bigger fleets can lift this later — keep
        // the default low so a 50-host family doesn't accidentally
        // 50x the egress on every /stop.
        const FAN = 2;
        const targets = peers.slice(0, FAN);
        for (const peer of targets) {
          await enqueueHostCommand({
            hostId: peer.id, sandboxId: sbxId, op: 'sandbox.warm_chunks',
            payload: {
              sandboxId:   sbxId,
              snapVersion,
              // Full SnapRefs payload so the peer can call downloadVMDirFromS3
              // and end up with rootfs.ext4 + memory-ranges + sidecar on disk
              // ready for an instant /resume. Sending only chunk manifests
              // gives us a warm CAS cache but leaves the disk-write tail on
              // /resume's critical path (165 s for kortix-8 GB).
              refs: {
                rootfsManifestKey: body.rootfsManifestKey ?? '',
                rootfsSizeBytes:   body.rootfsSizeBytes   ?? 0,
                memManifestKey:    body.memManifestKey    ?? '',
                memSizeBytes:      body.memSizeBytes      ?? 0,
                sidecarS3Key:      body.sidecarS3Key      ?? '',
                s3Bucket:          body.s3Bucket          ?? '',
              },
            },
          });
        }
        console.log(`[snap-refs] ${sbxId} v${snapVersion}: enqueued warm_chunks to ${targets.length} peer(s) in family=${src.family}`);
      } catch (e: any) {
        console.warn(`[snap-refs] ${sbxId}: warm dispatch failed (best-effort): ${e?.message ?? e}`);
      }
    })();

    return c.json({ ok: true, snapVersion });
  })

  // Host-agent reports it has warmed a sandbox's chunks into local
  // cache. UPSERT into sandbox_replicas keyed by (sandboxId, hostId).
  // Idempotent: repeated arrivals just bump warmed_at; an older
  // snap_version arrival is ignored (peer finished warming v3 after
  // the sandbox already moved to v4 — that peer is no longer a
  // fast-resume candidate). The /resume scheduler reads this table
  // with `WHERE snap_version = sandboxes.snap_version` so the version
  // check is enforced at read time too — defence in depth.
  .post('/:id/sandboxes/:sbxId/replica-arrived', async (c) => {
    const auth = c.get('auth');
    // 'host' too — this is a host-agent call; hostSelfGuard pins it to its own id.
    if (auth?.role !== 'admin' && auth?.role !== 'host') return c.json({ error: 'forbidden' }, 403);
    const hostId = c.req.param('id');
    const guard = hostSelfGuard(c, hostId); if (guard) return guard;
    const sbxId = c.req.param('sbxId');
    const body = (await c.req.json().catch(() => null)) as null | { snapVersion?: number };
    if (!body || typeof body.snapVersion !== 'number') {
      return c.json({ error: 'snapVersion required' }, 400);
    }
    // Don't accept arrivals for versions older than the current sandbox
    // version — that peer warmed a stale snap (sandbox /stopped again
    // before the warm finished) and isn't a fast-resume candidate.
    const [sbx] = await db.select({ snapVersion: sandboxes.snapVersion })
      .from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1);
    if (!sbx) return c.json({ error: 'sandbox not found' }, 404);
    if (body.snapVersion < Number(sbx.snapVersion)) {
      return c.json({ ok: true, ignored: 'stale snap_version', current: sbx.snapVersion, arrived: body.snapVersion });
    }
    await db.execute(sql`
      INSERT INTO sandbox_replicas (sandbox_id, host_id, snap_version, warmed_at)
      VALUES (${sbxId}, ${hostId}, ${body.snapVersion}, NOW())
      ON CONFLICT (sandbox_id, host_id)
        DO UPDATE SET snap_version = EXCLUDED.snap_version,
                      warmed_at    = NOW()
    `);
    return c.json({ ok: true });
  });
