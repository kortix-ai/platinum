// The create's wait for Chromium, once the browser's sandbox runs and its proxy and launch settings
// are in (service.ts waitReady). One in-guest probe at a time (image.ts cdpWaitCmd) waits for a CDP
// client to get through the port clients use. When none does, the probe says why, and the wait acts
// on it instead of waiting out CDP_READY_TIMEOUT_MS with no reason given:
//
// - the guest's CDP proxy holds every client while Chromium answers on its own port. This was the
//   bench lane's `browsers.proxy` failure: 11 of 103 custom-proxy creates (2026-11-30..12-04)
//   answered 502 after 94 s, each right after the create's Chromium restart (proxy.ts applyLaunch),
//   while the same check passed in 3.5 s otherwise. One mechanism, in two steps:
//   1. the proxy brings its fingerprint session back by itself (guest/cdp-proxy.cjs): a handshake's
//      lone `error` is tried again at its 50 ms poll, and a try that hangs is dropped after
//      INJECTOR_TRY_MS. A client waits for that, and the wait below never sees `held`;
//   2. a proxy held for CDP_HELD_MS anyway (a guest on a template from before step 1, or a session
//      that did not come back) is restarted once (RESTART_CDP_PROXY_CMD), and the wait goes on.
//      Held again, the create fails at once: CDP_HELD_MS is longer than INJECTOR_TRY_MS, and the
//      held time counts from a client the new proxy took, so the new proxy's own retry was spent;
// - Chromium exits as it starts (CDP_CRASH_EXITS exits with no answer): the create fails at once,
//   with the supervisor's last exit line and Chromium's last line;
// - no Chromium process for CDP_ABSENT_MS, or one that does not answer and is not waiting on I/O
//   for CDP_WEDGED_MS: Chromium is started again once (RESTART_CHROMIUM_CMD: what is left is killed
//   and the supervisor starts the next one), and the wait goes on; the same again, the create fails
//   at once. With no supervisor left to start one, it fails at once;
// - a guest restored from the template's image whose Chromium has not answered for
//   CDP_RESTORED_TIMEOUT_MS: the create fails then (a cold boot keeps the whole deadline);
// - the deadline: the create fails with what the last probe saw.
//
// A guest waiting on its disk is slow, not dead (Dev, 2026-12-05: a restarted Chromium waited
// 10-50 s on it and then answered): the probe stops the held, absent and wedged clocks while it
// does, the restored deadline does not count that time, and the error says how long it waited.

import {
  type CdpWaitCarry, cdpProbeOk, cdpWaitCmd, CDP_ABSENT_MS, CDP_PROBE_EXEC_SLACK_MS, CDP_PROBE_INTERVAL_MS, CDP_PROBE_WAIT_MS, CDP_RESTORED_TIMEOUT_MS,
  CDP_SEEN_MARK, CDP_WAIT_EXIT, CDP_WEDGED_MS, RESTART_CDP_PROXY_CMD, RESTART_CHROMIUM_CMD,
} from './image';

/** One command in the browser's guest, as root (invmAgent execInvm); throws when the exec fails. */
export type GuestExec = (cmd: string[], timeoutMs: number) => Promise<{ exit_code?: number; stdout?: string } | null | undefined>;

/** What a probe that got no client through saw in the guest (image.ts cdpWaitCmd). */
export type CdpSeen = {
  state: 'held' | 'crashing' | 'refused' | 'starting' | 'absent' | 'wedged';
  /** Chromium's own DevTools port answered. */
  own: boolean;
  /** A Chromium browser process runs. */
  chromium: boolean;
  /** "Chromium exited" lines the supervisor logged during the probe, and the last one's exit status. */
  exits: number;
  exit: string;
  /** The last line Chromium itself logged during the probe. */
  said: string;
  restored: boolean;
  restricted: boolean;
  /** The browser's supervisor (image.ts supervisor), which starts each Chromium, runs. */
  supervisor?: boolean;
  /** How long the guest waited on its disk during the probe, and which processes waited. */
  stalledMs?: number;
  waited?: string[];
  /** How far the probe's held, absent and wedged clocks got, and the Chromium process the wedged one
   *  ran for: the next probe goes on from them (image.ts CdpWaitCarry). */
  heldMs?: number;
  absentMs?: number;
  wedgedMs?: number;
  pid?: number;
};

export function parseCdpSeen(stdout: string | undefined): CdpSeen | null {
  const line = (stdout ?? '').split('\n').reverse().find((l) => l.startsWith(CDP_SEEN_MARK));
  if (!line) return null;
  try { const v = JSON.parse(line.slice(CDP_SEEN_MARK.length)); return v && typeof v.state === 'string' ? v : null; }
  catch { return null; }
}

/** Why the wait gave up: the deadline, the restored guest's own deadline, or what it saw again after
 *  acting on it once (or, for a crash loop or a guest with no supervisor, at once). */
export type CdpWaitWhy = 'deadline' | 'restored' | 'held' | 'crashing' | 'absent' | 'wedged';

/** The create's error for what was seen last (null: no probe answered at all). `stalled`: what the
 *  probes saw of the guest waiting on its disk during the whole wait. */
export function cdpWaitFailure(seen: CdpSeen | null, why: CdpWaitWhy, waitedS: number, stalled?: { ms: number; waited: string[] }): string {
  const exits = seen?.exits ? `; Chromium exited ${seen.exits} time${seen.exits === 1 ? '' : 's'}, the last with status ${seen.exit || 'unknown'}` : '';
  const said = seen?.said ? `; Chromium's last line: ${seen.said}` : '';
  const stall = stalled && stalled.ms >= 1000
    ? `; the guest waited on its disk for ${Math.round(stalled.ms / 1000)} s${stalled.waited.length ? ` (${stalled.waited.join(', ')})` : ''}`
    : '';
  if (why === 'held') {
    return 'Chromium answers on its own port, but the browser\'s CDP proxy let no client through to it, even after the proxy was restarted';
  }
  if (why === 'crashing') return `Chromium exits as it starts${exits}${said}`;
  if (why === 'absent') {
    return seen?.supervisor === false
      ? `no Chromium process runs, and the browser's supervisor, which starts it, is not running${exits}`
      : `no Chromium process ran for ${CDP_ABSENT_MS / 1000} s, even after Chromium was started again (the browser's supervisor did not start one)${exits}`;
  }
  if (why === 'wedged') return `Chromium runs but its DevTools port did not answer for ${CDP_WEDGED_MS / 1000} s, even after Chromium was started again${said}`;
  const state = !seen ? 'the guest did not answer the probe'
    : seen.own ? 'Chromium answers on its own port, but the CDP proxy refused every client'
    : seen.chromium ? 'its process runs, but its DevTools port does not answer'
    : 'no Chromium process runs';
  if (why === 'restored') return `Chromium did not answer on its CDP endpoint within ${waitedS} s of its start (${state}${exits}${said}${stall})`;
  return `Chromium did not answer on its CDP endpoint in time (${state}${exits}${said}${stall})`;
}

export type CdpWaitOpts = {
  /** Where the wait says what it did (a restarted proxy). */
  log?: (msg: string) => void;
  /** CDP_RESTORED_TIMEOUT_MS and CDP_PROBE_WAIT_MS, shorter in tests. */
  restoredTimeoutMs?: number;
  probeWaitMs?: number;
};

/**
 * Wait until a CDP client gets through the guest's BROWSER_PORT, until `deadline` (epoch ms) at the
 * latest. Resolves once one does; throws an Error whose message says what the guest showed. Each
 * probe waits inside the guest and never past the deadline, so readiness is seen within one in-guest
 * poll and the request stays inside its budget. An exec that failed outright (the guest agent not
 * answering yet) is tried again after a pause.
 */
export async function waitForCdp(exec: GuestExec, deadline: number, opts: CdpWaitOpts = {}): Promise<void> {
  const t0 = Date.now();
  const restoredMs = opts.restoredTimeoutMs ?? CDP_RESTORED_TIMEOUT_MS;
  let last: CdpSeen | null = null;
  const stalled = { ms: 0, waited: [] as string[] };
  const did = { proxy: false, chromium: false };
  // The last probe's clocks, which the next one goes on from; none after the wait acted.
  let carry: CdpWaitCarry = {};
  const fail = (seen: CdpSeen | null, why: CdpWaitWhy, waitedS = 0) => new Error(cdpWaitFailure(seen, why, waitedS, stalled));
  // The time the wait has run, less what the guest spent waiting on its disk.
  const active = () => Date.now() - t0 - stalled.ms;
  for (;;) {
    // A restored guest has its own, shorter deadline once a probe has said it is one.
    const until = last?.restored ? Math.min(deadline, Date.now() + restoredMs - active()) : deadline;
    const waitMs = Math.min(opts.probeWaitMs ?? CDP_PROBE_WAIT_MS, Math.max(1000, until - Date.now()));
    let r: Awaited<ReturnType<GuestExec>> = null;
    try { r = await exec(cdpWaitCmd(waitMs / 1000, carry), waitMs + CDP_PROBE_EXEC_SLACK_MS); } catch { /* guest not answering yet */ }
    if (cdpProbeOk(r)) return;
    const seen = parseCdpSeen(r?.stdout);
    carry = {};
    if (seen) {
      last = seen;
      carry = { heldMs: seen.heldMs, absentMs: seen.absentMs, wedgedMs: seen.wedgedMs, pid: seen.pid };
      stalled.ms += seen.stalledMs || 0;
      stalled.waited = [...new Set([...stalled.waited, ...(seen.waited ?? [])])].slice(0, 8);
    }
    const s = Math.round((Date.now() - t0) / 1000);
    // What the probe acted on is its exit; a probe that ran out (1) says what it saw last, never more.
    const code = seen ? r?.exit_code : undefined;
    if (code === CDP_WAIT_EXIT.held) {
      if (did.proxy) throw fail(seen, 'held');
      opts.log?.(`Chromium answers on its own port but its CDP proxy has let no client through for ${s} s; restarting the proxy`);
      try { await exec(RESTART_CDP_PROXY_CMD, 10_000); } catch { /* the next probe says what it left */ }
      did.proxy = true;
      carry = {};
      continue;
    }
    if (code === CDP_WAIT_EXIT.crashing) throw fail(seen, 'crashing');
    if (code === CDP_WAIT_EXIT.absent || code === CDP_WAIT_EXIT.wedged) {
      const why = code === CDP_WAIT_EXIT.absent ? 'absent' : 'wedged';
      // Nothing would start the next one.
      if (did.chromium || (why === 'absent' && seen?.supervisor === false)) throw fail(seen, why);
      opts.log?.(`${why === 'absent' ? 'no Chromium process runs' : 'Chromium runs but does not answer'} (${s} s into the wait); starting Chromium again`);
      try { await exec(RESTART_CHROMIUM_CMD, 10_000); } catch { /* the next probe says what it left */ }
      did.chromium = true;
      carry = {};
      continue;
    }
    if (last?.restored && !last.own && active() >= restoredMs) throw fail(last, 'restored', Math.round(restoredMs / 1000));
    if (Date.now() >= deadline) throw fail(last, 'deadline');
    await Bun.sleep(CDP_PROBE_INTERVAL_MS);
  }
}
