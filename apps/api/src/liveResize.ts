// Live CPU and memory resize of a running sandbox.
//
// /resize could change cpu or ram_mb only on a stopped box, by cold-booting it
// at the new size, so every process and every byte of guest RAM was lost. A
// host can now boot sandboxes with hotplug headroom (host-agent live_resize.go,
// PT_LIVE_RESIZE): spare vCPU slots and a virtio-mem region. Inside that
// headroom it resizes the running VM in place, and the guest keeps running.
//
// The row stays the one truth for billing and for host capacity, as in the
// live disk grow (diskGrow.ts):
//
//   claim   bill the interval so far at the OLD size, reserve only the grow
//           delta on the host, and move the row to the HELD size: per axis the
//           larger of old and new. A shrink holds the old size until it lands.
//           The claim is a conditional UPDATE carrying a token, so two
//           concurrent resizes of one box cannot both proceed.
//   resize  sandbox.resize_live on the host, waited for.
//   settle  move the row from HELD to what actually LANDED (billing the held
//           seconds at the held size first) and give back held − landed.
//           A failure lands the old size. Runs once per token, from whichever
//           side sees the completion first: the waiting /resize, or
//           /commands/complete when the request has already given up.
//
// What the VM cannot do (booted without headroom, beyond its maximum, an old
// guest agent, a host that predates the op) comes back as
// LIVE_RESIZE_UNSUPPORTED, and /resize answers it as it always has: stop the
// sandbox and resize it, which cold-boots it at the new size.

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { dbControl as db } from './db/client';
import { sandboxes, hosts } from './db/schema';
import { reserveCapacity, releaseCapacity } from './scheduler';
import { enqueueHostCommand } from './hostCommandPolicy';
import { finalizeInterval, noteDeferredSettlement } from './billingFinalize';
import { recordHostEvent } from './hostEvents';
import { waitForCommand } from './api/_helpers';

/** host-agent live_resize.go liveResizeUnsupported, byte for byte. */
export const LIVE_RESIZE_UNSUPPORTED = 'resize_live unsupported: ';
/** host-agent live_resize.go liveResizeBusy, byte for byte. */
export const LIVE_RESIZE_BUSY = 'resize_live busy: ';
/** The register-metadata key a host advertises the op with (host-agent main.go). */
export const LIVE_RESIZE_CAP_KEY = 'liveResizeV';
/**
 * How long /resize holds the request open. A grow lands in about a second
 * (measured 1.6-2.7 s end to end on a dev host); a vCPU shrink waits on the
 * guest's ACPI eject and a memory shrink on virtio-mem emptying blocks
 * (about 0.3 s per GiB with init_on_alloc=0 in the guest). A shrink that
 * outlasts this answers 202 `live_resize_pending` and settles from
 * /commands/complete. Well under Caddy's 90 s response_header_timeout.
 */
export const LIVE_RESIZE_WAIT_MS = 40_000;
/**
 * A claim older than this whose command never reported is abandoned. Above
 * the op's visibility timeout (hostCommandPolicy.ts, 300 s), so a slow shrink
 * still settles from /commands/complete before anyone may take the claim.
 */
export const LIVE_RESIZE_STALE_MIN = 6;

export type LiveSbx = {
  id: string; orgId: string; hostId: string;
  cpu: number; ramMb: number; diskGb: number; createdBy: string | null;
};
type Shape = { cpu: number; ramMb: number };

export type LiveResizeOk = {
  ok: true;
  cpu: number; ramMb: number;
  requestedCpu: number; requestedRamMb: number;
  partial: boolean;
  maxCpu?: number; maxRamMb?: number;
  guestCpusOnline?: number; guestMemTotalMb?: number;
  /** A memory shrink stopped here because the guest uses this much (host liveShrinkTarget). */
  inUseMb?: number;
};
export type LiveResizeOutcome =
  | LiveResizeOk
  | { ok: false; code: 'live_resize_unsupported'; reason: string }
  | { ok: false; code: 'capacity' | 'operation_in_progress' | 'live_resize_pending' | 'live_resize_failed'; message: string };

/** Whether a host's agent implements sandbox.resize_live (its register metadata). */
export function hostSupportsLiveResize(hostMetadata: unknown): boolean {
  return Number((hostMetadata as any)?.[LIVE_RESIZE_CAP_KEY] ?? 0) >= 1;
}

/** The register-metadata key with the host's PT_LIVE_RESIZE mode (host-agent main.go). */
export const LIVE_RESIZE_BOOT_KEY = 'liveResizeBoot';

/**
 * Whether live resize is switched on for a box on this host: the agent
 * implements the op AND its PT_LIVE_RESIZE gives boots headroom ('all', or
 * 'root' for a root-volume box). An agent that merely implements the op, with
 * the flag at its default 'off', has no VM that could take a live resize, and
 * /resize must answer a running box exactly as it did before the feature:
 * no billing split, no capacity held, no host command.
 */
export function hostLiveResizeEnabled(hostMetadata: unknown, rootVol: boolean): boolean {
  if (!hostSupportsLiveResize(hostMetadata)) return false;
  const mode = String((hostMetadata as any)?.[LIVE_RESIZE_BOOT_KEY] ?? 'off');
  return mode === 'all' || (mode === 'root' && rootVol);
}

/** A host's register metadata, or null. */
export async function hostMetadataOf(hostId: string): Promise<unknown> {
  return liveResizeDbDeps.hostMetadata(hostId);
}

/** What a resize reserves up front: the grow, per axis. A shrink reserves nothing. */
export function liveResizeDelta(from: Shape, to: Shape): Shape {
  return { cpu: Math.max(0, to.cpu - from.cpu), ramMb: Math.max(0, to.ramMb - from.ramMb) };
}

/** The size the row holds while the resize runs: per axis the larger of the two. */
export function heldShape(from: Shape, to: Shape): Shape {
  return { cpu: Math.max(from.cpu, to.cpu), ramMb: Math.max(from.ramMb, to.ramMb) };
}

export type ResizeLivePayload = {
  sandboxId: string; cpu: number; ramMb: number;
  fromCpu: number; fromRamMb: number;
  heldCpu: number; heldRamMb: number;
  token: string;
};

/**
 * What a finished resize leaves the row at. What landed (the guest's online
 * vCPUs, the memory it has plugged) is clamped between the old and the
 * requested size, so a confused report can neither bill past the request nor
 * below where the box started. A failure lands the old size.
 */
export function landedShape(p: ResizeLivePayload, status: string, result: any): Shape & { partial: boolean } {
  if (status !== 'done') return { cpu: p.fromCpu, ramMb: p.fromRamMb, partial: true };
  const clamp = (v: unknown, a: number, b: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(Math.max(a, b), Math.max(Math.min(a, b), Math.round(n))) : b;
  };
  const cpu = clamp(result?.cpu, p.fromCpu, p.cpu);
  const ramMb = clamp(result?.ramMb, p.fromRamMb, p.ramMb);
  return { cpu, ramMb, partial: cpu !== p.cpu || ramMb !== p.ramMb };
}

/** Everything outside this module the resize touches. Tests replace it. */
export type LiveResizeDeps = {
  hostMetadata(hostId: string): Promise<unknown>;
  reserve(hostId: string, cpu: number, ramMb: number): Promise<boolean>;
  release(hostId: string, cpu: number, ramMb: number): Promise<void>;
  /** Bill the open interval at `spec`, up to now. Never throws. */
  finalize(spec: { sandboxId: string; orgId: string; userId: string | null; cpu: number; ramMb: number; diskGb: number }): Promise<void>;
  /** running at `from` on `hostId`, no live claim → row at `held`, claimed by the token. */
  claimRow(sandboxId: string, hostId: string, from: Shape, held: Shape, claim: Record<string, unknown>): Promise<boolean>;
  /** The token's claim, if it is still open. */
  openClaim(sandboxId: string, token: string): Promise<{ orgId: string; createdBy: string | null; diskGb: number } | null>;
  /** Close the token's claim with the row at `to`; null when someone else closed it. */
  settleRow(sandboxId: string, token: string, to: Shape, outcome: Record<string, unknown>): Promise<{ state: string; hostId: string | null } | null>;
  enqueue(hostId: string, payload: ResizeLivePayload): Promise<string>;
  wait(cmdId: string, timeoutMs: number): Promise<{ id: string; status: string; result: unknown; errorMessage: string | null } | null>;
  event(e: Parameters<typeof recordHostEvent>[0]): void;
  token(): string;
};

const same = (a: Shape, b: Shape) => a.cpu === b.cpu && a.ramMb === b.ramMb;

/**
 * Resize a RUNNING sandbox's cpu/ram in place. The caller has validated the
 * new size against the org's caps, the template minimums and the credit gate.
 */
export async function resizeRunningCompute(
  sbx: LiveSbx, newCpu: number, newRamMb: number, deps: LiveResizeDeps = liveResizeDbDeps,
): Promise<LiveResizeOutcome> {
  if (!hostSupportsLiveResize(await deps.hostMetadata(sbx.hostId))) {
    return { ok: false, code: 'live_resize_unsupported', reason: "the sandbox's host does not support live resize yet" };
  }
  const from = { cpu: sbx.cpu, ramMb: sbx.ramMb };
  const to = { cpu: newCpu, ramMb: newRamMb };
  const delta = liveResizeDelta(from, to);
  const held = heldShape(from, to);
  if ((delta.cpu || delta.ramMb) && !await deps.reserve(sbx.hostId, delta.cpu, delta.ramMb)) {
    return { ok: false, code: 'capacity', message: `the sandbox's host has no room for ${delta.cpu} more vCPU and ${delta.ramMb} MB more RAM` };
  }
  const token = deps.token();
  // Settle at the old size BEFORE the row says the held one: the meter prices
  // an interval from the row as it reads it.
  if (!same(held, from)) {
    await deps.finalize({ sandboxId: sbx.id, orgId: sbx.orgId, userId: sbx.createdBy, ...from, diskGb: sbx.diskGb });
  }
  const claimed = await deps.claimRow(sbx.id, sbx.hostId, from, held, {
    token, from, requested: to, held, inFlight: true,
  });
  if (!claimed) {
    if (delta.cpu || delta.ramMb) await deps.release(sbx.hostId, delta.cpu, delta.ramMb).catch(() => {});
    return { ok: false, code: 'operation_in_progress', message: 'the sandbox changed size or state, or another live resize of it is running' };
  }
  const payload: ResizeLivePayload = {
    sandboxId: sbx.id, cpu: newCpu, ramMb: newRamMb,
    fromCpu: from.cpu, fromRamMb: from.ramMb, heldCpu: held.cpu, heldRamMb: held.ramMb, token,
  };
  let cmdId: string;
  try {
    cmdId = await deps.enqueue(sbx.hostId, payload);
  } catch (e: any) {
    const msg = `could not enqueue the resize: ${String(e?.message ?? e).slice(0, 200)}`;
    await settleLiveResize({ hostId: sbx.hostId, sandboxId: sbx.id, payload }, 'failed', msg, null, deps);
    return { ok: false, code: 'live_resize_failed', message: msg };
  }
  const cmd = await deps.wait(cmdId, LIVE_RESIZE_WAIT_MS);
  if (!cmd) {
    // Still running on the host. /commands/complete settles it whenever it ends.
    return { ok: false, code: 'live_resize_pending', message: 'the resize was sent and has not finished yet; GET the sandbox for its size' };
  }
  await settleLiveResize({ hostId: sbx.hostId, sandboxId: sbx.id, payload }, cmd.status, cmd.errorMessage ?? undefined, cmd.result, deps);
  if (cmd.status !== 'done') return failureOutcome(cmd.errorMessage ?? '');
  const landed = landedShape(payload, 'done', cmd.result);
  const r = (cmd.result ?? {}) as any;
  const num = (v: unknown) => (v != null && Number.isFinite(Number(v)) ? Number(v) : undefined);
  return {
    ok: true, cpu: landed.cpu, ramMb: landed.ramMb,
    requestedCpu: newCpu, requestedRamMb: newRamMb, partial: landed.partial,
    maxCpu: num(r.maxCpu), maxRamMb: num(r.maxRamMb),
    guestCpusOnline: num(r.guestCpusOnline), guestMemTotalMb: num(r.guestMemTotalMb),
    inUseMb: num(r.inUseMb),
  };
}

/** Map a failed resize_live onto what /resize answers. */
export function failureOutcome(msg: string): LiveResizeOutcome {
  if (msg.startsWith(LIVE_RESIZE_UNSUPPORTED)) {
    return { ok: false, code: 'live_resize_unsupported', reason: msg.slice(LIVE_RESIZE_UNSUPPORTED.length) };
  }
  // An agent that predates the op answers it with exactly this.
  if (msg.startsWith('unknown op')) {
    return { ok: false, code: 'live_resize_unsupported', reason: "the sandbox's host does not support live resize yet" };
  }
  if (msg.startsWith(LIVE_RESIZE_BUSY)) {
    return { ok: false, code: 'operation_in_progress', message: msg.slice(LIVE_RESIZE_BUSY.length) };
  }
  if (/not running on this host/.test(msg)) {
    return { ok: false, code: 'operation_in_progress', message: 'the sandbox stopped or moved while it was being resized' };
  }
  return { ok: false, code: 'live_resize_failed', message: msg.slice(0, 300) || 'the host could not resize the sandbox' };
}

/**
 * Close one live resize's claim: the row goes from HELD to what landed, and
 * the host gets back held − landed. Idempotent on the payload's token.
 */
export async function settleLiveResize(
  cmd: { hostId: string; sandboxId: string | null; payload: unknown },
  status: string, errorMessage: string | undefined, result: unknown,
  deps: LiveResizeDeps = liveResizeDbDeps,
): Promise<void> {
  const p = cmd.payload as ResizeLivePayload;
  if (!cmd.sandboxId || !p?.token || !Number.isFinite(Number(p.heldCpu))) return;
  if (status !== 'done' && status !== 'failed') return;
  const open = await deps.openClaim(cmd.sandboxId, p.token);
  if (!open) return; // settled already
  const held = { cpu: p.heldCpu, ramMb: p.heldRamMb };
  const landed = landedShape(p, status, result);
  const to = { cpu: landed.cpu, ramMb: landed.ramMb };
  if (!same(to, held)) {
    await deps.finalize({ sandboxId: cmd.sandboxId, orgId: open.orgId, userId: open.createdBy, ...held, diskGb: open.diskGb });
  }
  const row = await deps.settleRow(cmd.sandboxId, p.token, to, {
    inFlight: false, landed: to, partial: landed.partial, status,
    ...(status === 'failed' ? { error: (errorMessage ?? '').slice(0, 300) } : {}),
  });
  if (!row) return; // the other settler won the race
  // Give back what is held and not used — only while the box still holds its
  // reservation on that host. A stop that has finished released it at the
  // held size; one still 'stopping' releases the row's size when it finishes,
  // which is the landed size now (the row lock orders the two), so the rest is
  // given back here.
  const back = { cpu: Math.max(0, held.cpu - to.cpu), ramMb: Math.max(0, held.ramMb - to.ramMb) };
  if ((back.cpu || back.ramMb) && (row.state === 'running' || row.state === 'stopping') && row.hostId === cmd.hostId) {
    await deps.release(cmd.hostId, back.cpu, back.ramMb);
  }
  const quiet = status === 'failed' && (errorMessage?.startsWith(LIVE_RESIZE_UNSUPPORTED) || errorMessage?.startsWith('unknown op'));
  if (!quiet) {
    deps.event({
      hostId: cmd.hostId, sandboxId: cmd.sandboxId, kind: 'vm_resized_live',
      severity: status === 'done' ? 'info' : 'warn',
      message: status === 'done'
        ? `resized live ${p.fromCpu}c/${p.fromRamMb}m -> ${to.cpu}c/${to.ramMb}m` + (landed.partial ? ` (asked ${p.cpu}c/${p.ramMb}m)` : '')
        : `live resize to ${p.cpu}c/${p.ramMb}m failed; back at ${to.cpu}c/${to.ramMb}m`,
      context: { ...((result ?? {}) as object), ...(errorMessage ? { error: errorMessage.slice(0, 300) } : {}) },
    });
  }
}

/** How old a host's report of a VM's range may be and still be shown (heartbeat: 30 s). */
export const LIVE_RANGE_FRESH_MS = 10 * 60_000;

export type LiveResizeView = {
  /** Live, without a restart: vCPUs min_cpu..max_cpu, RAM min_ram_mb..max_ram_mb. */
  min_cpu: number; max_cpu: number; min_ram_mb: number; max_ram_mb: number;
  /** The VM booted with room to change (false: any change of cpu/ram restarts it). */
  supported: boolean;
  /** A live resize of this box is running now, to this size. */
  in_flight: { cpu: number; ram_mb: number } | null;
  as_of: string;
};

/** What /resize accepts for a sandbox: template minimums, schema and org caps. */
export type ResizeLimits = { minCpu?: number; minRamMb?: number; maxCpu?: number; maxRamMb?: number };

/**
 * What a running box can be resized to live, from its host's report
 * (heartbeat sandboxResStats.liveResize → metadata.liveResizeRange), held to
 * what /resize accepts for it (`limits`). Null when not running, never
 * reported, reported before this boot started, or stale. The /resize itself
 * stays the authority: it re-reads the VM.
 */
export function liveResizeView(row: { state?: string; cpu?: number; ramMb?: number; hostId?: string | null; billableSince?: Date | string | null; metadata?: unknown }, now = Date.now(), limits: ResizeLimits = {}): LiveResizeView | null {
  if (row?.state !== 'running') return null;
  const m = (row.metadata ?? {}) as any;
  const r = m.liveResizeRange;
  if (!r || typeof r !== 'object') return null;
  const at = Date.parse(String(r.at ?? ''));
  if (!Number.isFinite(at) || now - at > LIVE_RANGE_FRESH_MS) return null;
  // A report from an earlier boot is not this one's: another host, or older
  // than this boot's start (a root-volume box's start writes no last_start;
  // billable_since is stamped on every transition to running). Seen on prod:
  // right after a box moved hosts, the old host's range showed for up to 30 s.
  if (r.hostId && row.hostId && r.hostId !== row.hostId) return null;
  for (const t of [m?.last_start?.at, row.billableSince]) {
    const started = t ? Date.parse(String(t instanceof Date ? t.toISOString() : t)) : NaN;
    if (Number.isFinite(started) && at < started) return null;
  }
  const maxCpu = Number(r.maxCpu), minRam = Number(r.minRamMb), maxRam = Number(r.maxRamMb);
  if (![maxCpu, minRam, maxRam].every((n) => Number.isFinite(n) && n > 0)) return null;
  const cpu = Number(row.cpu ?? 0), ram = Number(row.ramMb ?? 0);
  const lr = m.liveResize;
  const inFlight = lr?.inFlight === true && lr?.requested
    ? { cpu: Number(lr.requested.cpu), ram_mb: Number(lr.requested.ramMb) } : null;
  const fin = (v: number | undefined, d: number) => (v != null && Number.isFinite(v) && v > 0 ? v : d);
  // Never narrower than where the box is now (an admin may have sized it past its caps).
  const minCpu = Math.min(cpu || 1, fin(limits.minCpu, 1));
  const maxCpuV = Math.max(cpu, Math.min(maxCpu, fin(limits.maxCpu, maxCpu)));
  const minRamV = Math.min(ram || minRam, Math.max(minRam, fin(limits.minRamMb, minRam)));
  const maxRamV = Math.max(ram, Math.min(maxRam, fin(limits.maxRamMb, maxRam)));
  return {
    min_cpu: minCpu, max_cpu: maxCpuV, min_ram_mb: minRamV, max_ram_mb: maxRamV,
    supported: maxCpu > cpu || maxRam > minRam,
    in_flight: inFlight,
    as_of: new Date(at).toISOString(),
  };
}

export const liveResizeDbDeps: LiveResizeDeps = {
  async hostMetadata(hostId) {
    const [h] = await db.select({ metadata: hosts.metadata }).from(hosts).where(eq(hosts.id, hostId)).limit(1);
    return h?.metadata ?? null;
  },
  reserve: (hostId, cpu, ramMb) => reserveCapacity(hostId, { cpu, ramMb, diskGb: 0 }),
  release: (hostId, cpu, ramMb) => releaseCapacity(hostId, cpu, ramMb, 0),
  async finalize(spec) {
    try {
      const flush = await finalizeInterval({ spec, endAt: new Date(), computeUntil: true, terminal: false });
      if (flush.deferred) noteDeferredSettlement(spec.sandboxId, 'live resize');
    } catch (e: any) {
      // Non-fatal, as for /resize and the disk grow: the interval stays open and
      // is priced at the next size, an error bounded by one sample window.
      console.error(`[billing] live resize flush FAILED for ${spec.sandboxId} — those seconds re-price: ${e?.message ?? e}`);
    }
  },
  async claimRow(sandboxId, hostId, from, held, claim) {
    const rows = await db.execute(sql`
      UPDATE ${sandboxes}
         SET cpu = ${held.cpu}, ram_mb = ${held.ramMb},
             metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('liveResize',
               ${JSON.stringify(claim)}::jsonb || jsonb_build_object('at', now()))
       WHERE id = ${sandboxId} AND state = 'running' AND deleted_at IS NULL
         AND host_id = ${hostId} AND cpu = ${from.cpu} AND ram_mb = ${from.ramMb}
         AND (COALESCE((metadata->'liveResize'->>'inFlight')::boolean, false) = false
              OR (metadata->'liveResize'->>'at')::timestamptz < now() - make_interval(mins => ${LIVE_RESIZE_STALE_MIN}))
       RETURNING id`) as any[];
    return rows.length > 0;
  },
  async openClaim(sandboxId, token) {
    const rows = await db.execute(sql`
      SELECT org_id, created_by, disk_gb FROM ${sandboxes}
       WHERE id = ${sandboxId} AND metadata->'liveResize'->>'token' = ${token}
         AND COALESCE((metadata->'liveResize'->>'inFlight')::boolean, false)`) as any[];
    const r = rows[0];
    return r ? { orgId: r.org_id, createdBy: r.created_by ?? null, diskGb: r.disk_gb } : null;
  },
  async settleRow(sandboxId, token, to, outcome) {
    // Any state: a box that stopped mid-resize keeps the size its VM really had.
    const rows = await db.execute(sql`
      UPDATE ${sandboxes}
         SET cpu = ${to.cpu}, ram_mb = ${to.ramMb},
             metadata = metadata || jsonb_build_object('liveResize',
               (metadata->'liveResize') || ${JSON.stringify(outcome)}::jsonb || jsonb_build_object('settledAt', now()))
       WHERE id = ${sandboxId} AND metadata->'liveResize'->>'token' = ${token}
         AND COALESCE((metadata->'liveResize'->>'inFlight')::boolean, false)
       RETURNING state, host_id`) as any[];
    const r = rows[0];
    return r ? { state: r.state, hostId: r.host_id ?? null } : null;
  },
  enqueue: (hostId, payload) => enqueueHostCommand({ hostId, sandboxId: payload.sandboxId, op: 'sandbox.resize_live', payload }),
  wait: (cmdId, timeoutMs) => waitForCommand(cmdId, timeoutMs) as any,
  event: (e) => recordHostEvent(e),
  token: () => randomUUID(),
};
