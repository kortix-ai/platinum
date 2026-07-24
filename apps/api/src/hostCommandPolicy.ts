// Per-op tunables for the host_commands queue.
//
// Two knobs per op:
//   visibilityTimeoutS — seconds after picked_at that the reconciler waits
//                        before marking an in_progress command failed (assumes
//                        agent crashed). Interactive ops need short timeouts
//                        so a stuck request fails-loud at 60s, not 30min.
//   maxAttempts        — how many times to re-enqueue on transient failure.
//                        User-semantic ops (exec) stay at 1 (let the caller
//                        retry). Side-effect-free idempotent ops get more.
//
// The DB column defaults (visibility_timeout_s=1800, max_attempts=1) are
// the safe fallback for any op not listed here.
//
// Research: research/postgres/02-job-queues-with-skip-locked.md

export interface OpPolicy {
  visibilityTimeoutS: number;
  maxAttempts: number;
}

const POLICIES: Record<string, OpPolicy> = {
  // ── interactive ops (user is waiting) ───────────────────────────
  'sandbox.exec':                 { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.read':           { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.write':          { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.list':           { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.delete':         { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.mkdir':          { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.run-code':             { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.get':            { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.put':            { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.list':           { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.mkdir':          { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.delete':         { visibilityTimeoutS: 60,  maxAttempts: 1 },

  // ── lifecycle (user is waiting, but slower) ─────────────────────
  // start/stop/pause/resume of an 8 GiB VM all run pauseAndSave or
  // loadAndResume, which clock 30-70 s on prod NVMe (memory snapshot +
  // disk write or restore + guest-ready wait). 60 s was inside that
  // window — the reconciler reaped in-flight commands as "host-agent
  // crash" and the user saw spurious failed/failed-start transitions.
  'sandbox.create':               { visibilityTimeoutS: 180, maxAttempts: 1 },
  'sandbox.restore_clone':        { visibilityTimeoutS: 180, maxAttempts: 1 },
  'sandbox.start':                { visibilityTimeoutS: 180, maxAttempts: 1 },
  'sandbox.stop':                 { visibilityTimeoutS: 120, maxAttempts: 1 },
  'sandbox.pause':                { visibilityTimeoutS: 120, maxAttempts: 1 },
  'sandbox.resume':               { visibilityTimeoutS: 180, maxAttempts: 1 },
  'sandbox.delete':               { visibilityTimeoutS: 120, maxAttempts: 2 }, // delete should keep trying
  'sandbox.fork':                 { visibilityTimeoutS: 180, maxAttempts: 1 },

  // ── volumes (transient virtio-blk races are common) ─────────────
  'volume.create':                { visibilityTimeoutS: 60,  maxAttempts: 3 },
  'volume.attach':                { visibilityTimeoutS: 60,  maxAttempts: 3 },
  'volume.detach':                { visibilityTimeoutS: 60,  maxAttempts: 3 },
  'volume.delete':                { visibilityTimeoutS: 60,  maxAttempts: 2 },

  // ── background / heavy ops (user is NOT waiting) ────────────────
  // Snapshot + restore: typical 8 GiB kortix clocks 30-90 s, but under
  // burst-load with the warm pool refilling a template in parallel we've
  // seen single snapshots stretch to 4m28s and the corresponding restore
  // to 5m09s. The reconciler at 300 s flipped these to "in_progress past
  // visibility_timeout, host-agent crash?" — sandbox got stuck in
  // 'resuming' forever even though the host eventually completed. 900 s
  // covers the worst observed × 1.5.
  'sandbox.snapshot':             { visibilityTimeoutS: 900, maxAttempts: 1 },
  'sandbox.restore':              { visibilityTimeoutS: 900, maxAttempts: 1 },
  'sandbox.snapshot.delete':      { visibilityTimeoutS: 60,  maxAttempts: 2 },
  'sandbox.archive':              { visibilityTimeoutS: 1800, maxAttempts: 3 }, // S3 upload, flaky
  'sandbox.unarchive':            { visibilityTimeoutS: 1800, maxAttempts: 3 },
  'sandbox.backup':               { visibilityTimeoutS: 1800, maxAttempts: 3 },
  'sandbox.restore-from-backup':  { visibilityTimeoutS: 1800, maxAttempts: 1 },
  'sandbox.migrate':              { visibilityTimeoutS: 1800, maxAttempts: 1 },
  'sandbox.expose':               { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.unexpose':             { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.ssh-keys':             { visibilityTimeoutS: 60,  maxAttempts: 2 },

  // ── template builds (user is NOT waiting; the HOST is the authority) ─
  // A build's wall-clock on the host can legitimately run long: heavy apt/pip/
  // npm/chromium steps, a big mkfs.ext4 -d, AND — critically — SIGSTOP pauses
  // while co-resident guests boot (pauseBuildsForBoot, buildio.go), which freeze
  // the build with zero progress. The host self-enforces the real deadline on
  // ACTIVE (unpaused) time (buildActiveCeiling 45 min / buildWallCeiling 90 min)
  // and reports the outcome through /commands/complete, which is what flips the
  // template row ready/failed. So the CP visibility timeout MUST sit ABOVE the
  // host's wall ceiling — otherwise the reconciler's stuck-in_progress reaper
  // (reconciler.ts §3.1) marks the command 'failed' while the build is still
  // legitimately running (paused for boots), the host's later completion is
  // dropped as a duplicate, and the template wedges 'building' forever — exactly
  // the 2026-07-22 incident (host_command 'failed' at ~30 min while the row
  // stayed 'building' 8.5 h). 6000 s = 100 min clears buildWallCeiling (90 min)
  // with headroom.
  //
  // maxAttempts STAYS 1 HERE ON PURPOSE — do NOT raise it to add build retry.
  // This knob is also read by the reconciler's visibility-timeout reaper
  // (reconciler.ts §3.1); a >1 here would let it re-enqueue a build that is merely
  // PAUSED-for-boots and STILL RUNNING on the host → two builds racing the same
  // rootfs write. Build auto-retry IS implemented, but ONLY on an explicit host
  // 'failed' completion (the process has exited → no live writer) and classified
  // transient-vs-terminal — see buildRetry.ts + hosts.ts /commands/complete
  // (2026-07-24 18.9%-build-fail incident). The wedge-reaper (reconciler §3.15) is
  // the final backstop for a build whose completion is lost entirely.
  'template.build_from_image':    { visibilityTimeoutS: 6000, maxAttempts: 1 },
  'template.build_from_spec':     { visibilityTimeoutS: 6000, maxAttempts: 1 },
  'template.build_from_context':  { visibilityTimeoutS: 6000, maxAttempts: 1 },
  'template.build_from_git':      { visibilityTimeoutS: 6000, maxAttempts: 1 },
  'template.patch':               { visibilityTimeoutS: 1800, maxAttempts: 1 },
  // Build cancel: SIGKILL the tracked build pgroup for a templateId. Fast +
  // idempotent (no live pgroup → 0 killed → still success), so a short timeout and
  // a couple of retries — a lost cancel must still reach the host to actually stop
  // the runaway build (the whole point).
  'template.build_cancel':        { visibilityTimeoutS: 60,   maxAttempts: 3 },

  // ── admin storage-purge ─────────────────────────────────────────
  // template.evict is a fast RemoveAll (targeted rootfs dir); retry a couple
  // times since it's idempotent and disk-reclaim is the whole point. cas.gc
  // walks the full cas-chunks store + fetches every live manifest from S3 —
  // multi-minute on a big host; one attempt (the daily sweep is the backstop).
  'template.evict':               { visibilityTimeoutS: 120,  maxAttempts: 2 },
  'cas.gc':                       { visibilityTimeoutS: 1800, maxAttempts: 1 },
};

export function policyFor(op: string): OpPolicy {
  return POLICIES[op] ?? { visibilityTimeoutS: 1800, maxAttempts: 1 };
}

import { ulid } from 'ulid';
import { db } from './db/client';
import { hostCommands } from './db/schema';

// Centralised host_command enqueuer. Use this instead of direct
// db.insert(hostCommands).values({...}) so the per-op visibility/retry
// policy is applied consistently. Accepts an optional `tx` (Drizzle
// transaction) — sites doing transactional spawn (POST /v1/sandboxes)
// pass it so the command lands atomically with the sandbox row.
export interface EnqueueArgs {
  hostId: string;
  sandboxId?: string | null;
  op: string;
  payload: unknown;
  // Override defaults if a caller needs custom policy (e.g. a one-shot
  // admin op that should retry more aggressively). Usually unused.
  visibilityTimeoutS?: number;
  maxAttempts?: number;
}

export async function enqueueHostCommand(args: EnqueueArgs, tx?: any): Promise<string> {
  const id = `cmd_${ulid()}`;
  const policy = policyFor(args.op);
  const dbOrTx = tx ?? db;
  await dbOrTx.insert(hostCommands).values({
    id,
    hostId: args.hostId,
    sandboxId: args.sandboxId ?? null,
    op: args.op,
    payload: args.payload,
    status: 'pending',
    visibilityTimeoutS: args.visibilityTimeoutS ?? policy.visibilityTimeoutS,
    maxAttempts:        args.maxAttempts        ?? policy.maxAttempts,
  });
  return id;
}
