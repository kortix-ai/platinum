// WHICH BOOT THIS CONTROL PLANE SENT, FOR WHICH ORG.
//
// A host's completion names a command and a sandbox, never an org, and the org is
// what decides whether that completion may commit in one round trip (per-org
// hosts.complete_pipelined, api/hosts.ts completeRunningInOneTrip). Reading the
// sandbox first to learn it would be the round trip the path exists to save, and
// trying the path for a completion it cannot take costs one (the batch rolls back
// and the ordinary path runs, behind a row lock the ordinary path's duplicate
// answer never takes). So a boot an org with the setting sends is noted here:
//
//   - the create, start, clone and from-snapshot routes note the sandbox's org
//     (noteBoot), only for an org with the setting, before or as they send the boot;
//   - the command the boot sends notes its id on that entry (noteBootCommand,
//     hostCommandPolicy.ts), only for sandbox.create, restore_clone, start and
//     clone (a clone or create from a disk snapshot: a cold boot of its disk);
//   - the completion of THAT command takes the entry (takeBoot): only it may try
//     the one-trip path, and only once. A duplicate or late completion, another
//     op's report, a boot this control plane did not send: no entry, not tried.
//
// A hint, never an authority: the completion's statement checks the command, the
// sandbox and the org itself. A miss only means the ordinary path. Entries live
// BOOT_ORG_TTL_MS (a boot completes within its command's visibility timeout,
// minutes); past BOOT_ORG_MAX the oldest go first.

export const BOOT_ORG_TTL_MS = 30 * 60_000;
export const BOOT_ORG_MAX = 100_000;
export const BOOT_HINT_OPS = new Set(['sandbox.create', 'sandbox.restore_clone', 'sandbox.start', 'sandbox.clone']);

// op: the noted command's op, once its command is known (a clone's report is also gated on the clone setting).
// hot: the boot is a hot-paused box's fast resume (flags.hot_resume_fast): its report carries result.hotPause,
// which the one-trip path takes only for a boot noted as one.
type Hint = { orgId: string; commandId: string | null; at: number; op?: string; hot?: true; peer?: true };
const hints = new Map<string, Hint>();
/** The peers' entries by their command (forgetPeerBootHintByCommand): command id -> sandbox id. */
const peerByCommand = new Map<string, string>();

function drop(sandboxId: string): void {
  const h = hints.get(sandboxId);
  if (h?.peer && h.commandId) peerByCommand.delete(h.commandId);
  hints.delete(sandboxId);
}

function put(sandboxId: string, h: Hint): void {
  drop(sandboxId); // re-inserted last: the Map's order is the age order
  hints.set(sandboxId, h);
  if (h.peer && h.commandId) peerByCommand.set(h.commandId, sandboxId);
  while (hints.size > BOOT_ORG_MAX) {
    const oldest = hints.keys().next().value;
    if (oldest === undefined) break;
    drop(oldest);
  }
}

/** A boot of `sandboxId` for `orgId` (an org with the setting) is being sent; its command, when known. */
export function noteBoot(sandboxId: string | null | undefined, orgId: string | null | undefined, commandId: string | null = null, now = Date.now(), hot = false): void {
  if (!sandboxId || !orgId) return;
  put(sandboxId, { orgId, commandId, at: now, ...(hot ? { hot: true as const } : {}) });
}

/** A noted boot that will not be sent after all (a hot resume handed to /resume's own handler): its entry goes,
 *  so the command another handler sends instead is not taken for it. */
export function forgetBoot(sandboxId: string | null | undefined): void {
  if (sandboxId) drop(sandboxId);
}

/** Whether `commandId` is the command of a boot noted as a hot resume (noteBoot hot). The entry is left. */
export function bootHintIsHot(sandboxId: string, commandId: string, now = Date.now()): boolean {
  const h = hints.get(sandboxId);
  return !!h && h.hot === true && h.commandId === commandId && now - h.at <= BOOT_ORG_TTL_MS;
}

/** The command a noted boot sends (hostCommandPolicy.ts mints it): only onto an entry a route made. */
export function noteBootCommand(sandboxId: string | null | undefined, op: string, commandId: string, now = Date.now()): void {
  if (!sandboxId || !BOOT_HINT_OPS.has(op)) return;
  const h = hints.get(sandboxId);
  if (!h || now - h.at > BOOT_ORG_TTL_MS || h.peer) return;
  put(sandboxId, { orgId: h.orgId, commandId, at: now, op, ...(h.hot ? { hot: true as const } : {}) });
  // Not a hot resume's: its report is taken here only for a boot this process noted as one (bootHintIsHot).
  if (peerHook && !h.hot) {
    try { peerHook({ sandboxId, orgId: h.orgId, commandId, op }); } catch { /* a hand-off must never fail the enqueue */ }
  }
}

// FOR THE OTHER PROCESSES OF THE REGION (flags.complete_cross_process, per org; dbWake.ts installBootHintDbWake).
// A host reports a command's completion to the control-plane process it long-polls, which is not always the one
// that served the request: a second node, the other blue-green colour. That process has no entry for the boot, so
// its completion takes the ordinary path, five round trips instead of one (scripts/cp-roundtrips.ts, start:
// start_complete_db_rt 1 vs 5 with the report sent to a process without the hint), each on its request pool. Prod
// us-east 2026-12-28, 100 creates at once served by the Ashburn node and reported to NYC: the report's commit and its
// event reached Ashburn 57-78 ms after NYC began the report even with no queue, p50 74, p95 159 ms
// (runs/w1.listen.txt). So a boot noted here for an org with the setting is handed to the other processes too, and
// the one that hears it notes it as its own: the completion of that command, wherever it lands, may take the one-trip
// path. Still a hint and never an authority: the completion's statement checks the command, the sandbox and the org.
export type PeerBootHint = { sandboxId: string; orgId: string; commandId: string; op: string };
let peerHook: ((h: PeerBootHint) => void) | null = null;
/** Install (or with null remove) the hand-off of this process's boot hints to the others. */
export function setBootHintPeerHook(fn: ((h: PeerBootHint) => void) | null): void { peerHook = fn; }

const ID = /^[a-z]+_[0-9A-Za-z_-]{6,120}$/;
/**
 * A boot another process of the region noted (setBootHintPeerHook): noted here as that command's entry, unless this
 * process has an entry for the sandbox already (its own, or a newer peer's for another command: the newest wins as
 * put does). False when it is not one (malformed, an op with no hint) or was not noted.
 */
export function notePeerBootHint(h: unknown, now = Date.now()): boolean {
  const x = h as Partial<PeerBootHint> | null;
  if (!x || typeof x !== 'object') return false;
  if (typeof x.sandboxId !== 'string' || !ID.test(x.sandboxId) || typeof x.orgId !== 'string' || !ID.test(x.orgId)
    || typeof x.commandId !== 'string' || !ID.test(x.commandId) || typeof x.op !== 'string' || !BOOT_HINT_OPS.has(x.op)) return false;
  const mine = hints.get(x.sandboxId);
  if (mine && !mine.peer && now - mine.at <= BOOT_ORG_TTL_MS) return false;
  put(x.sandboxId, { orgId: x.orgId, commandId: x.commandId, at: now, op: x.op, peer: true });
  return true;
}

/**
 * A command another process finalized (its `cmd:<id>` event, dbWake.ts): a peer's entry for it goes, so a late or
 * duplicate report of that command reaching this process is never tried here (as with no entry). True when one went.
 */
export function forgetPeerBootHintByCommand(commandId: string): boolean {
  const sandboxId = peerByCommand.get(commandId);
  if (sandboxId === undefined) return false;
  const h = hints.get(sandboxId);
  if (!h?.peer || h.commandId !== commandId) { peerByCommand.delete(commandId); return false; }
  drop(sandboxId);
  return true;
}

/** The completion of `commandId`: the boot's org and its command's op when this is the noted boot's command,
 *  and the entry is removed (it is tried once). Undefined, and the entry left, for any other command. */
export function takeBootHint(sandboxId: string, commandId: string, now = Date.now()): { orgId: string; op?: string; peer?: true } | undefined {
  const h = hints.get(sandboxId);
  if (!h) return undefined;
  if (now - h.at > BOOT_ORG_TTL_MS) { drop(sandboxId); return undefined; }
  if (h.commandId !== commandId) return undefined;
  drop(sandboxId);
  return { orgId: h.orgId, op: h.op, ...(h.peer ? { peer: true as const } : {}) };
}

/** takeBootHint's org alone. */
export function takeBoot(sandboxId: string, commandId: string, now = Date.now()): string | undefined {
  return takeBootHint(sandboxId, commandId, now)?.orgId;
}

/** Test seams. */
export function __peekBoot(sandboxId: string): Hint | undefined { return hints.get(sandboxId); }
export function __bootHintCount(): number { return hints.size; }
export function __resetBootOrgHints(): void { hints.clear(); peerByCommand.clear(); }
export function __peerByCommandCount(): number { return peerByCommand.size; }
