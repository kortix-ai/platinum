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
type Hint = { orgId: string; commandId: string | null; at: number; op?: string; hot?: true };
const hints = new Map<string, Hint>();

function put(sandboxId: string, h: Hint): void {
  hints.delete(sandboxId); // re-inserted last: the Map's order is the age order
  hints.set(sandboxId, h);
  while (hints.size > BOOT_ORG_MAX) {
    const oldest = hints.keys().next().value;
    if (oldest === undefined) break;
    hints.delete(oldest);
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
  if (sandboxId) hints.delete(sandboxId);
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
  if (!h || now - h.at > BOOT_ORG_TTL_MS) return;
  put(sandboxId, { orgId: h.orgId, commandId, at: now, op, ...(h.hot ? { hot: true as const } : {}) });
}

/** The completion of `commandId`: the boot's org and its command's op when this is the noted boot's command,
 *  and the entry is removed (it is tried once). Undefined, and the entry left, for any other command. */
export function takeBootHint(sandboxId: string, commandId: string, now = Date.now()): { orgId: string; op?: string } | undefined {
  const h = hints.get(sandboxId);
  if (!h) return undefined;
  if (now - h.at > BOOT_ORG_TTL_MS) { hints.delete(sandboxId); return undefined; }
  if (h.commandId !== commandId) return undefined;
  hints.delete(sandboxId);
  return { orgId: h.orgId, op: h.op };
}

/** takeBootHint's org alone. */
export function takeBoot(sandboxId: string, commandId: string, now = Date.now()): string | undefined {
  return takeBootHint(sandboxId, commandId, now)?.orgId;
}

/** Test seams. */
export function __peekBoot(sandboxId: string): Hint | undefined { return hints.get(sandboxId); }
export function __bootHintCount(): number { return hints.size; }
export function __resetBootOrgHints(): void { hints.clear(); }
