// Where a command's time goes between its claim and its host.
//
// Prod 2026-11-08: from picked_at to the host's receipt of the command (its `cmd <id> op=` log line),
// one tenant's starts took ~80 ms on every host, a direct-dial host included, against 11-18 ms for
// every other tenant; reading its env as hashes (#3098) moved creates 53 -> 43 ms and starts not at
// all. The poll path had no timing, so this line says, for every poll that hands out commands, what
// each step of it cost and how big the answer was.

export type PollPhases = { claim: number; archive: number; env: number };

/** `[poll-timing] host=… n=… waited=… claim=… archive=… env=… json=… bytes=… ops=… sbx=…`, ms rounded. */
export function pollTimingLine(hostId: string, rows: any[], p: PollPhases, jsonMs: number, bytes: number, waited: boolean): string {
  const ops = new Map<string, number>();
  for (const r of rows) {
    const op = String(r?.op ?? '?').replace(/^sandbox\./, '');
    ops.set(op, (ops.get(op) ?? 0) + 1);
  }
  const r = (x: number) => Math.round(x);
  return `[poll-timing] host=${hostId} n=${rows.length} waited=${waited ? 1 : 0} claim=${r(p.claim)} archive=${r(p.archive)} ` +
    `env=${r(p.env)} json=${r(jsonMs)} bytes=${bytes} ops=${[...ops].map(([k, v]) => `${k}:${v}`).join(',')} ` +
    `sbx=${rows.map((x) => x?.sandbox_id ?? '-').join(',')}`;
}

// A poll that handed out only background volume work (volume.sync, volume.gateway.merge) and took
// under POLL_QUIET_MS end to end is not printed: prod 2026-11-15, ~1,500 such lines an hour, every one
// fast. A poll with any lifecycle op (create, start, stop, …), or a slow one, still prints: that is
// what the create/start latency work reads.
const BACKGROUND_OPS = new Set(['volume.sync', 'volume.gateway.merge']);
export const POLL_QUIET_MS = 50;

export function pollTimingWorthLogging(rows: any[], p: PollPhases, jsonMs: number): boolean {
  if (rows.some((r) => !BACKGROUND_OPS.has(String(r?.op ?? '?').replace(/^sandbox\./, '')))) return true;
  return p.claim + p.archive + p.env + jsonMs >= POLL_QUIET_MS;
}
