// WHAT THE DIRECT LISTENER HOLDS OPEN, AND WHAT IT OWES ITS CONTROL PLANE (directRouting.ts).
//
// Every direct WebSocket is registered here with the grant it was let in on (sandbox, port,
// token) and a lease. The sync (server.ts, every EDGE_DIRECT_SYNC_MS) sends the CP:
//
//   - every open socket's grant, grouped, which the CP judges again (revoked, rotated,
//     unexposed, the org's grant off, the sandbox moved, a handoff active) and names the ones to
//     close; every socket the report covered and the CP did not close has its lease moved to the
//     report's SEND time + leaseMs;
//   - the requests served directly since the last report, per sandbox (the CP's request meter),
//     and the sandboxes that saw traffic (their idle clock), minus plumbing connections.
//
// A socket whose lease runs out (no report covering it has landed for leaseMs, measured from
// when that report was sent) is closed here: a CP this edge cannot reach is a CP that cannot cut
// a revoked grant, so the grant does not outlive it by more than the lease. A report that fails
// keeps its counts for the next one.
//
// block(): the CP's close (a handoff, directRouting.ts DIRECT_CLOSE_*): every socket of the
// sandbox closes now, and a direct request for it is refused until the block runs out. A socket
// whose upgrade was already under way registers into a block and is closed at once.

export type DirectGrant = { fullId: string; port: number; token: string };
export type DirectSocketData = { direct?: DirectGrant & { leaseUntil: number; plumbing?: boolean } };
export type DirectSocket = { data: DirectSocketData; close(code?: number, reason?: string): unknown };

export type SyncSocketGroup = { sandbox: string; port: number; token: string; count: number };
export type SyncReport = {
  sockets: SyncSocketGroup[];
  served: Record<string, number>;
  active: string[];
};
export type SyncClose = { sandbox: string; port: number; token: string; reason: string };

/** The most socket groups one report carries: more go in further reports of the same round
 *  (takeReports), so no open socket is ever left out of a round and loses its lease. */
export const SYNC_MAX_GROUPS = 2000;
/** The most sandboxes one round meters, and the most requests it meters for one sandbox (the CP's
 *  limit, apps/api/src/directRouting.ts DIRECT_METER_MAX_PER_SYNC): the rest is carried to the next
 *  round, never dropped. */
export const SYNC_MAX_SERVED = 2000;
export const SYNC_MAX_SERVED_PER_SANDBOX = 10_000;

export const DIRECT_CLOSE_CODE = 1008;

const groupKey = (g: { fullId: string; port: number; token: string }) => `${g.fullId}\n${g.port}\n${g.token}`;

export function makeDirectSockets(opts: { leaseMs: number; now?: () => number; log?: (l: string) => void }) {
  const now = opts.now ?? (() => Date.now());
  const log = opts.log ?? ((l: string) => console.log(l));
  const bySandbox = new Map<string, Set<DirectSocket>>();
  const blocks = new Map<string, number>();
  let served = new Map<string, number>();
  let active = new Set<string>();

  const sandboxKey = (fullId: string) => fullId.toLowerCase();

  function close(ws: DirectSocket, reason: string, code = DIRECT_CLOSE_CODE): void {
    unregister(ws);
    try { ws.close(code, reason.slice(0, 120)); } catch {}
  }

  function isBlocked(fullId: string): boolean {
    const k = sandboxKey(fullId);
    const until = blocks.get(k);
    if (until === undefined) return false;
    if (until > now()) return true;
    blocks.delete(k);
    return false;
  }

  /** False when the sandbox is blocked: the socket was closed instead. */
  function register(ws: DirectSocket): boolean {
    const d = ws.data.direct;
    if (!d) return true;
    if (isBlocked(d.fullId)) {
      try { ws.close(DIRECT_CLOSE_CODE, 'direct access to this browser is paused: a person took control; use cdp_url'); } catch {}
      return false;
    }
    d.leaseUntil = now() + opts.leaseMs;
    const k = sandboxKey(d.fullId);
    let set = bySandbox.get(k);
    if (!set) bySandbox.set(k, set = new Set());
    set.add(ws);
    return true;
  }

  function unregister(ws: DirectSocket): void {
    const d = ws.data.direct;
    if (!d) return;
    const k = sandboxKey(d.fullId);
    const set = bySandbox.get(k);
    if (!set) return;
    set.delete(ws);
    if (!set.size) bySandbox.delete(k);
  }

  /** The CP's close: every socket of the sandbox now, and new ones refused for `ms`. */
  function block(fullId: string, ms: number): number {
    const k = sandboxKey(fullId);
    blocks.set(k, Math.max(blocks.get(k) ?? 0, now() + ms));
    let n = 0;
    for (const ws of [...(bySandbox.get(k) ?? [])]) {
      close(ws, 'direct access to this browser is paused: a person took control; use cdp_url');
      n++;
    }
    // Bounded: a block is a few seconds of state per handoff.
    if (blocks.size > 10_000) for (const [b, until] of blocks) if (until <= now()) blocks.delete(b);
    return n;
  }

  function noteServed(fullId: string, n = 1): void {
    served.set(fullId, (served.get(fullId) ?? 0) + n);
  }
  function noteActive(fullId: string): void { active.add(fullId); }

  type Taken = { report: SyncReport; sentAt: number; covered: DirectSocket[] };

  /** This round's reports, and what each covers: every open socket's grant, SYNC_MAX_GROUPS to a
   *  report; what was served and the sandboxes active ride on the first. Empty when there is nothing
   *  to say. */
  function takeReports(): Taken[] {
    const groups = new Map<string, { g: SyncSocketGroup; ws: DirectSocket[] }>();
    for (const set of bySandbox.values()) {
      for (const ws of set) {
        const d = ws.data.direct!;
        const k = groupKey(d);
        let e = groups.get(k);
        if (!e) groups.set(k, e = { g: { sandbox: d.fullId, port: d.port, token: d.token, count: 0 }, ws: [] });
        e.g.count++;
        e.ws.push(ws);
        if (!d.plumbing) active.add(d.fullId);
      }
    }
    const s: Record<string, number> = {};
    const kept = new Map<string, number>();
    for (const [id, n] of served) {
      if (Object.keys(s).length >= SYNC_MAX_SERVED) { kept.set(id, n); continue; }
      const now = Math.min(n, SYNC_MAX_SERVED_PER_SANDBOX);
      s[id] = now;
      if (n > now) kept.set(id, n - now);
    }
    served = kept;
    const all = [...active];
    const a = all.slice(0, SYNC_MAX_SERVED);
    active = new Set(all.slice(SYNC_MAX_SERVED));
    const entries = [...groups.values()];
    if (!entries.length && !Object.keys(s).length && !a.length) return [];
    const sentAt = now();
    const out: Taken[] = [];
    for (let i = 0; i === 0 || i < entries.length; i += SYNC_MAX_GROUPS) {
      const page = entries.slice(i, i + SYNC_MAX_GROUPS);
      out.push({
        report: { sockets: page.map((e) => e.g), served: i === 0 ? s : {}, active: i === 0 ? a : [] },
        sentAt, covered: page.flatMap((e) => e.ws),
      });
    }
    return out;
  }
  /** One report (the first of the round): the tests' and single-page callers' view. */
  function takeReport(): Taken | null { return takeReports()[0] ?? null; }

  /** The CP answered: close what it named, extend the rest of what the report covered. */
  function applySync(t: Taken, closes: SyncClose[]): number {
    const doomed = new Map<string, string>();
    for (const c of closes) doomed.set(groupKey({ fullId: c.sandbox, port: c.port, token: c.token }), c.reason);
    let n = 0;
    for (const ws of t.covered) {
      const d = ws.data.direct;
      if (!d) continue;
      const why = doomed.get(groupKey(d));
      if (why !== undefined) {
        close(ws, `direct access ended: ${why}`);
        n++;
        continue;
      }
      d.leaseUntil = Math.max(d.leaseUntil, t.sentAt + opts.leaseMs);
    }
    if (n) log(`[edge-direct] control plane closed ${n} direct socket(s)`);
    return n;
  }

  /** The report did not land: its counts go into the next one. */
  function failSync(t: Taken): void {
    for (const [id, n] of Object.entries(t.report.served)) served.set(id, (served.get(id) ?? 0) + n);
    for (const id of t.report.active) active.add(id);
  }

  /** Close every socket whose lease ran out. */
  function expireLeases(): number {
    const t = now();
    let n = 0;
    for (const set of [...bySandbox.values()]) {
      for (const ws of [...set]) {
        if ((ws.data.direct?.leaseUntil ?? 0) <= t) {
          close(ws, 'direct access lease expired: the control plane has not confirmed this grant; reconnect', 1012);
          n++;
        }
      }
    }
    if (n) log(`[edge-direct] ${n} direct socket(s) closed: lease expired (no confirmed sync for ${opts.leaseMs} ms)`);
    return n;
  }

  const count = (): number => { let n = 0; for (const s of bySandbox.values()) n += s.size; return n; };

  return { register, unregister, block, isBlocked, noteServed, noteActive, takeReport, takeReports, applySync, failSync, expireLeases, count };
}

/** Parse the CP's sync answer; anything malformed closes nothing and extends nothing. */
export function parseSyncResponse(body: unknown): SyncClose[] | null {
  const b = body as { close?: unknown } | null;
  if (!b || !Array.isArray(b.close)) return null;
  const out: SyncClose[] = [];
  for (const c of b.close as any[]) {
    if (typeof c?.sandbox === 'string' && Number.isSafeInteger(c.port) && typeof c.token === 'string') {
      out.push({ sandbox: c.sandbox, port: c.port, token: c.token, reason: typeof c.reason === 'string' ? c.reason.slice(0, 64) : 'revoked' });
    }
  }
  return out;
}
