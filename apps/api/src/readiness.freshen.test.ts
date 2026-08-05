// "Is it ready?" must be ANSWERED, not read from a 30-second-old cache.
//
// PROD 2026-08-05, measured on a real cold-boot Kortix sandbox:
//
//     +2.8s   Platinum reports state=running
//     +3.5s   guest :8000 accepts TCP, {"status":"starting","runtimeReady":false}
//     +6.0s   guest is TRULY ready: {"status":"ok","runtimeReady":true}
//    +30.4s   the Platinum API finally reports agent_ready / runtime_ready true
//
// 24 seconds of pure reporting lag. Nothing was slow — the host samples
// per-sandbox readiness inside its heartbeat, on a 30s cadence ("no guest RPC,
// so we do it inline on the same 30s cadence"), so the CP cannot learn the guest
// flipped until the next tick. Kortix polls that field before handing the
// session to the user, so a sandbox usable at 6s made the user wait 30 — against
// ~6s on Daytona. The user reported exactly that: "i waited for like 30s".
//
// The fix asks the guest directly, but ONLY when it is warranted. This pins the
// policy, because the risk of an on-demand probe is doing it on every read of
// every sandbox.

import { describe, test, expect } from 'bun:test';
import { shouldProbeReadiness } from './api/sandboxes';

// Anchored to the REAL clock on purpose: deriveAgentReady/deriveRuntimeReadiness
// age their samples against Date.now(), so a fixed past timestamp would make
// every "fresh" sample read as stale and quietly invert these assertions.
const NOW = Date.now();
const agoMs = (ms: number) => new Date(NOW - ms).toISOString();

// A running sandbox whose readiness is still pending: the heartbeat sample says
// not-ready (or is absent), which is exactly the boot-window state.
const pending = (over: Record<string, unknown> = {}) => ({
  id: 'sbx_test',
  state: 'running',
  startedAt: agoMs(5_000),
  metadata: {},
  ...over,
});

// A fresh heartbeat sample that already says ready — nothing to ask about.
const readySample = (at: string) => ({
  agent: { ready: true, at, runtimeReady: true, runtimeReadyAt: at, misses: 0 },
});

describe('when we ask the guest', () => {
  test('THE CASE: running, readiness pending, just started → ask', () => {
    expect(shouldProbeReadiness(pending(), NOW)).toBe(true);
  });

  test('the 6s-ready / 30s-reported window is covered', () => {
    // Every point in the gap the incident exposed must trigger a probe.
    for (const age of [1_000, 3_000, 6_000, 15_000, 29_000, 30_000]) {
      expect(shouldProbeReadiness(pending({ startedAt: agoMs(age) }), NOW)).toBe(true);
    }
  });

  test('a sandbox already reported ready is NOT probed', () => {
    // The whole point is to close a lag, not to add an RPC to healthy reads.
    const sbx = pending({ metadata: readySample(agoMs(2_000)) });
    expect(shouldProbeReadiness(sbx, NOW)).toBe(false);
  });

  test('agent up but runtime NOT ready still gets asked', () => {
    // This is the Kortix shape: the agent answers while opencode is still
    // starting. It is precisely the transition we want to catch early.
    const at = agoMs(2_000);
    const sbx = pending({ metadata: { agent: { ready: true, at, runtimeReady: false, runtimeReadyAt: at, misses: 0 } } });
    expect(shouldProbeReadiness(sbx, NOW)).toBe(true);
  });

  test('a sandbox that is not running is never probed', () => {
    for (const state of ['stopped', 'provisioning', 'starting', 'archived', 'failed-start', 'deleted']) {
      expect(shouldProbeReadiness(pending({ state }), NOW)).toBe(false);
    }
  });

  test('an OLD sandbox is not probed — that is a real fault, not a reporting lag', () => {
    // Past the window, "not ready" means something is actually wrong. Probing
    // forever would add a guest RPC to every read of every long-lived box.
    expect(shouldProbeReadiness(pending({ startedAt: agoMs(11 * 60_000) }), NOW)).toBe(false);
    expect(shouldProbeReadiness(pending({ startedAt: agoMs(24 * 60 * 60_000) }), NOW)).toBe(false);
  });

  test('the boundary is inclusive at 10 minutes and excludes just past it', () => {
    expect(shouldProbeReadiness(pending({ startedAt: agoMs(10 * 60_000) }), NOW)).toBe(true);
    expect(shouldProbeReadiness(pending({ startedAt: agoMs(10 * 60_000 + 1) }), NOW)).toBe(false);
  });

  test('a missing or unusable startedAt never probes', () => {
    // No clock to reason with → do nothing, rather than probe every read.
    expect(shouldProbeReadiness(pending({ startedAt: null }), NOW)).toBe(false);
    expect(shouldProbeReadiness(pending({ startedAt: 'not-a-date' }), NOW)).toBe(false);
  });

  test('a startedAt in the future does not probe', () => {
    // Clock skew between CP and host must not open an unbounded probe window.
    expect(shouldProbeReadiness(pending({ startedAt: new Date(NOW + 60_000).toISOString() }), NOW)).toBe(false);
  });

  test('snake_case started_at is honoured too', () => {
    // Rows reach this helper from both Drizzle (camel) and raw SQL (snake).
    const sbx: any = { id: 'sbx_test', state: 'running', metadata: {}, started_at: agoMs(4_000) };
    expect(shouldProbeReadiness(sbx, NOW)).toBe(true);
  });

  test('null/undefined input is safe', () => {
    expect(shouldProbeReadiness(null as any, NOW)).toBe(false);
    expect(shouldProbeReadiness(undefined as any, NOW)).toBe(false);
  });

  test('a STALE ready sample is treated as pending and re-asked', () => {
    // deriveAgentReady() ages a sample out to null (UNKNOWN). Unknown during the
    // boot window is exactly when asking is cheapest and most valuable.
    const sbx = pending({ metadata: readySample(agoMs(10 * 60_000)) });
    expect(shouldProbeReadiness(sbx, NOW)).toBe(true);
  });
});
