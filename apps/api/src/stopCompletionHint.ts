// WHICH STOP THIS CONTROL PLANE SENT, FOR WHICH ORG (hosts.complete_pipelined_stop).
//
// A host's completion names a command and a sandbox, never an org, and the org decides
// whether that stop's report may commit in two round trips (api/hosts.ts
// completeStopInTwoTrips). Reading the sandbox first to learn it is one of the round trips
// the path exists to save, and trying the path for a report it cannot take costs one (the
// batch rolls back and the ordinary completion runs). So /stop and /pause note the stop
// command they enqueued, only for an org with the setting, and only the completion of THAT
// command takes the note, once. Any other report (a stop the reconciler, the auto-stop or a
// delete sent, a stop another control plane sent, a duplicate) finds no note and is not
// tried.
//
// A hint, never an authority: the completion's statements check the command, its op, host
// and sandbox, and the sandbox row itself. A miss only means the ordinary path. A stop can
// wait on its host behind an earlier stop's upload for minutes (host-agent pause.go), so
// notes live STOP_HINT_TTL_MS; past STOP_HINT_MAX the oldest go first.

export const STOP_HINT_TTL_MS = 30 * 60_000;
export const STOP_HINT_MAX = 100_000;

type Hint = { sandboxId: string; orgId: string; at: number };
const hints = new Map<string, Hint>();

/** /stop or /pause enqueued `commandId` (sandbox.stop) for `sandboxId` of `orgId`, an org with the setting. */
export function noteStopCommand(commandId: string | null | undefined, sandboxId: string, orgId: string | null | undefined, now = Date.now()): void {
  if (!commandId || !sandboxId || !orgId) return;
  hints.delete(commandId); // re-inserted last: the Map's order is the age order
  hints.set(commandId, { sandboxId, orgId, at: now });
  // Expired notes go from the head, oldest first: a note whose stop never reported (its host died, its report
  // landed on another control plane) does not wait for the cap to leave.
  for (const [id, h] of hints) {
    if (now - h.at <= STOP_HINT_TTL_MS) break;
    hints.delete(id);
  }
  while (hints.size > STOP_HINT_MAX) {
    const oldest = hints.keys().next().value;
    if (oldest === undefined) break;
    hints.delete(oldest);
  }
}

/** The completion of `commandId` for `sandboxId`: the org a route noted, and the note is removed (tried once).
 *  Undefined for a command no route noted, an expired note, or one for another sandbox (left in place). */
export function takeStopCommand(commandId: string, sandboxId: string, now = Date.now()): string | undefined {
  const h = hints.get(commandId);
  if (!h) return undefined;
  if (now - h.at > STOP_HINT_TTL_MS) { hints.delete(commandId); return undefined; }
  if (h.sandboxId !== sandboxId) return undefined;
  hints.delete(commandId);
  return h.orgId;
}

/** Test seams. */
export function __stopHintCount(): number { return hints.size; }
export function __resetStopHints(): void { hints.clear(); }
