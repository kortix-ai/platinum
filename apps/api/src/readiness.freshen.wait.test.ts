// A READ OF A YOUNG SANDBOX DOES NOT WAIT ON A GUEST THAT IS SLOW TO SAY "READY".
//
// GET /v1/sandboxes/:id asks the guest whether its runtime is ready while the
// row's verdict is pending (freshenReadinessIfPending). Right after a resume,
// Kortix's daemon accepts /kortix/health and answers nothing until the in-VM
// agent's 1.2 s client gives up, so every such GET took 1.22 s (prod
// 2026-11-10: 286 of 25,486 Kortix GETs in 3 h, on 24 of 352 starts). The read
// now waits READINESS_READ_WAIT_MS at most; the probe finishes on its own and
// writes its verdict once, for the next read. A guest that answers in time is
// used inline, exactly as before.
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';

type Verdict = { alive: boolean; runtimeReady: boolean | null; runtimeReason: string | null } | null;
let probeDelayMs = 0;
let probeVerdict: Verdict = null;
let probeCalls = 0;
const real = await import('./invmAgent');
mock.module('./invmAgent', () => ({
  ...real,
  probeReadinessInvm: async () => {
    probeCalls++;
    await new Promise((r) => setTimeout(r, probeDelayMs));
    return probeVerdict;
  },
}));
const sbxMod = await import('./api/sandboxes');
const { freshenReadinessIfPending, READINESS_READ_WAIT_MS } = sbxMod;
const writes: Array<{ id: string; agent: Record<string, any> }> = [];
const writerBefore = sbxMod.writeReadinessAgent;
sbxMod.setReadinessAgentWriter(async (id, agent) => { writes.push({ id, agent }); });
afterAll(() => sbxMod.setReadinessAgentWriter(writerBefore));

let n = 0;
const pending = () => ({ id: `sbx_wait_${++n}`, state: 'running', startedAt: new Date(Date.now() - 5_000).toISOString(), metadata: {} });
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => { probeCalls = 0; writes.length = 0; });

describe('a read of a pending box', () => {
  test('does not wait for a guest that takes 1.2 s; the verdict is written for the next read', async () => {
    probeDelayMs = 1200;
    probeVerdict = { alive: true, runtimeReady: true, runtimeReason: null };
    const row = pending();
    const t0 = performance.now();
    const got = await freshenReadinessIfPending(row);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(READINESS_READ_WAIT_MS + 150);
    expect(got).toBe(row);                    // answered from the row as it was
    expect(writes).toHaveLength(0);
    await settle(1300);
    expect(writes).toHaveLength(1);           // the late verdict still lands
    expect(writes[0].id).toBe(row.id);
    expect(writes[0].agent).toMatchObject({ ready: true, runtimeReady: true });
  });

  test('uses a guest that answers in time inline, as before', async () => {
    probeDelayMs = 20;
    probeVerdict = { alive: true, runtimeReady: true, runtimeReason: null };
    const got: any = await freshenReadinessIfPending(pending());
    expect(got.metadata.agent).toMatchObject({ ready: true, runtimeReady: true });
    await settle(10);
    expect(writes).toHaveLength(1);
  });

  test('polls of one box share one guest probe and write its verdict once', async () => {
    probeDelayMs = 1200;
    probeVerdict = { alive: true, runtimeReady: false, runtimeReason: 'starting' };
    const row = pending();
    const t0 = performance.now();
    await Promise.all([freshenReadinessIfPending(row), freshenReadinessIfPending(row), freshenReadinessIfPending(row)]);
    expect(performance.now() - t0).toBeLessThan(READINESS_READ_WAIT_MS + 150);
    expect(probeCalls).toBe(1);
    await settle(1300);
    expect(writes).toHaveLength(1);
    expect(writes[0].agent).toMatchObject({ runtimeReady: false, runtimeReason: 'starting' });
  });

  test('an unreachable guest leaves the row as it is', async () => {
    probeDelayMs = 10;
    probeVerdict = null;
    const row = pending();
    expect(await freshenReadinessIfPending(row)).toBe(row);
    await settle(20);
    expect(writes).toHaveLength(0);
  });

  test('a box that does not need asking is never probed', async () => {
    probeDelayMs = 0;
    await freshenReadinessIfPending({ ...pending(), state: 'stopped' });
    expect(probeCalls).toBe(0);
  });
});
