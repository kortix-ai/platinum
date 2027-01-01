// ── LARGE EXEC REPLIES: HOW MANY STREAM AT ONCE ─────────────────────────────
//
// An org with its own execOutputMaxMiB (config.ts orgExecOutputMaxBytes) may get
// an /exec reply past the 16 MiB every other org is held to, up to 256 MiB.
// Such a reply is never held whole: it is passed through from the host agent to
// the client as it arrives, with backpressure at every hop
// (api/execLargeReply.ts). What one costs this process is its buffers while it
// streams, so the bound is on how many stream at once: EXEC_REPLY_ORG_STREAMS
// for one org (8) and EXEC_REPLY_MAX_STREAMS for this process (24)
// (execReplyLimits.ts).
//
// Nothing is decided before a command runs, and small replies never count: an
// org's 100 parallel `node -v` run whatever its large replies do. A slot is
// taken when a large reply STARTS (its frame's length is in), at once or not at
// all: with none free the reply is refused there and then, its source stopped
// (the host agent and the guest stop sending), and the call answers 500
// exec_output_busy: the command ran, its output was not kept, and sending the
// call again runs it again. Nothing waits, so nothing holds a slot, a host's
// stream or a connection for a reply that has not got one.

import { EXEC_REPLY_MAX_STREAMS, EXEC_REPLY_ORG_STREAMS } from './execReplyLimits';

export { EXEC_REPLY_MAX_STREAMS, EXEC_REPLY_ORG_STREAMS };

/** Whose bound refused a large reply. 'restarting': this control plane's drain is ending its streams. */
export type ExecOutputBusyScope = 'org' | 'control_plane' | 'host' | 'restarting';

/**
 * A large reply refused when it started: no slot for it here, on its host
 * agent, or this control plane is restarting. The command has run; its output
 * was not kept.
 */
export class ExecOutputBusy extends Error {
  readonly code = 'exec_output_busy';
  constructor(
    message: string,
    public readonly scope: ExecOutputBusyScope,
    /** The bound that refused it, when known. */
    public readonly limit: number | null,
  ) {
    super(message);
    this.name = 'ExecOutputBusy';
  }
}

const AGAIN = 'Sending the call again runs the command again.';

/** The refusal for one scope, its words the same wherever it is decided. */
export function execOutputBusy(scope: ExecOutputBusyScope, limit: number | null): ExecOutputBusy {
  const n = limit ?? 'the most';
  const who = scope === 'org' ? `this org already has ${n} large replies`
    : scope === 'control_plane' ? `this control plane already has ${n} large replies`
    : scope === 'host' ? `the sandbox's host already has ${n} large replies`
    : null;
  return new ExecOutputBusy(who
    ? `the command ran, but ${who} (over 16 MiB) in flight; its output was not kept. ${AGAIN}`
    : `the command ran, but this control plane is restarting; its output was not kept. ${AGAIN}`, scope, limit);
}

let active = 0;
const byOrg = new Map<string, number>();
let generation = 0;
const stats = { started: 0, refusedOrg: 0, refusedProcess: 0, peakActive: 0 };

/**
 * A slot for one large reply of `org`, now or never: its release
 * (idempotent), or ExecOutputBusy when the org or this process is at its bound.
 */
export function takeLargeStream(org: string): () => void {
  if ((byOrg.get(org) ?? 0) >= EXEC_REPLY_ORG_STREAMS) {
    stats.refusedOrg++;
    throw execOutputBusy('org', EXEC_REPLY_ORG_STREAMS);
  }
  if (active >= EXEC_REPLY_MAX_STREAMS) {
    stats.refusedProcess++;
    throw execOutputBusy('control_plane', EXEC_REPLY_MAX_STREAMS);
  }
  active++;
  byOrg.set(org, (byOrg.get(org) ?? 0) + 1);
  stats.started++;
  if (active > stats.peakActive) stats.peakActive = active;
  const gen = generation;
  let done = false;
  return () => {
    if (done || gen !== generation) return;
    done = true;
    active--;
    const n = (byOrg.get(org) ?? 1) - 1;
    if (n > 0) byOrg.set(org, n); else byOrg.delete(org);
  };
}

/** For /metrics and tests. */
export function execReplyBudgetStats() {
  return {
    maxStreams: EXEC_REPLY_MAX_STREAMS, orgStreams: EXEC_REPLY_ORG_STREAMS,
    activeStreams: active, orgs: byOrg.size, ...stats, refused: stats.refusedOrg + stats.refusedProcess,
  };
}

/** Streams one org holds (tests). */
export function execReplyOrgStreams(org: string): number { return byOrg.get(org) ?? 0; }

/** Test hook: forget every stream. Releases from before it become no-ops. */
export function __resetExecReplyBudgetForTest(): void {
  generation++;
  active = 0;
  byOrg.clear();
  for (const k of Object.keys(stats) as Array<keyof typeof stats>) stats[k] = 0;
}
