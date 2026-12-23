// The command wakeup bus, in isolation. No database, no server.
//
// This bus exists to delete a busy-poll: host agents ask for work every 25 ms and each
// ask is a WRITE transaction — measured on prod 2026-08-02 as 55.6% of all database
// table-scan load and ~50 of 57 tx/s. Long-polling replaces it, and this is the piece
// that decides when a held-open poll returns.
//
// The contract that matters is NOT "a wakeup always arrives". It is:
//
//     a missed wakeup costs one wait window of latency, never a lost command.
//
// Correctness lives entirely in the claim query and the timeout; the bus is the fast
// path. Every test below is written against that contract, and the failure modes are
// pinned as hard as the happy path — because the failure modes are what actually ship
// (blue-green swaps, dropped clients, SIGTERM mid-wait).

import { test, expect, describe, afterEach } from 'bun:test';
import { wakeHost, waitForWork, waitingHostCount, resetWaiters, drainWaiters, waitsDisabled, setCrossProcessWakeHook, setRemoteWakeHook, armWork, waitingHostIds, clearIdle, IDLE_POLL_GRACE_MS } from './commandWake';

// The module holds process-global state, so a leaked waiter would silently change the
// next test's result. Reset between every case, and assert no leak as we go.
afterEach(() => { resetWaiters(); (globalThis as any).__undrain?.(); });

// drainWaiters() latches. Tests that drain run last in their describe block and restore
// via a fresh module import is not possible in-process, so the latch is exercised once,
// deliberately, at the end of the file.

describe('the fast path', () => {
  test('a wakeup resolves a waiting host', async () => {
    const p = waitForWork('host_A', 5_000);
    wakeHost('host_A');
    expect(await p).toBe(true);
  });

  test('the wakeup is prompt, not merely eventual', async () => {
    // The whole point is that delivery gets FASTER than the 25 ms sleep it replaces.
    const t0 = performance.now();
    const p = waitForWork('host_A', 5_000);
    wakeHost('host_A');
    await p;
    expect(performance.now() - t0).toBeLessThan(25);
  });

  test('every waiter for a host wakes — blue-green briefly has two', async () => {
    const a = waitForWork('host_A', 5_000);
    const b = waitForWork('host_A', 5_000);
    wakeHost('host_A');
    expect(await a).toBe(true);
    expect(await b).toBe(true);
  });

  test('a wakeup for one host does not wake another', async () => {
    const other = waitForWork('host_B', 120);
    const mine = waitForWork('host_A', 5_000);
    wakeHost('host_A');
    expect(await mine).toBe(true);
    expect(await other).toBe(false);   // host_B waited out its own timeout
  });
});

describe('failure modes — these are the ones that ship', () => {
  test('MISSED WAKEUP: the timeout is the backstop, and it returns false', async () => {
    // The real case: the other blue-green colour enqueued the command, so our
    // in-process bus never hears about it. The caller re-runs the claim on false,
    // which is why a missed wakeup costs latency and not a command.
    const t0 = performance.now();
    expect(await waitForWork('host_A', 60)).toBe(false);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(55);
  });

  test('CLIENT DISCONNECT: an aborted request releases its waiter at once', async () => {
    const ac = new AbortController();
    const t0 = performance.now();
    const p = waitForWork('host_A', 10_000, ac.signal);
    ac.abort();
    expect(await p).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50);   // not the 10 s timeout
    expect(waitingHostCount()).toBe(0);
  });

  test('ALREADY-ABORTED signal never registers a waiter', async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await waitForWork('host_A', 10_000, ac.signal)).toBe(false);
    expect(waitingHostCount()).toBe(0);
  });

  test('a wakeup with nobody waiting is a silent no-op', () => {
    // Every enqueue calls this, and most enqueues have no waiter. It must never throw
    // into the caller — the command is already durable and the enqueue must not fail.
    expect(() => wakeHost('host_nobody')).not.toThrow();
    expect(waitingHostCount()).toBe(0);
  });

  test('NO LEAK: the waiter map empties on wake, timeout and abort alike', async () => {
    expect(waitingHostCount()).toBe(0);

    const woken = waitForWork('h1', 5_000);
    expect(waitingHostCount()).toBe(1);
    wakeHost('h1');
    await woken;
    expect(waitingHostCount()).toBe(0);

    await waitForWork('h2', 30);                       // timeout
    expect(waitingHostCount()).toBe(0);

    const ac = new AbortController();
    const aborted = waitForWork('h3', 5_000, ac.signal);
    ac.abort();
    await aborted;
    expect(waitingHostCount()).toBe(0);
  });

  test('a second wakeup after the waiter is gone is harmless', async () => {
    const p = waitForWork('host_A', 5_000);
    wakeHost('host_A');
    await p;
    expect(() => { wakeHost('host_A'); wakeHost('host_A'); }).not.toThrow();
  });

  test('zero timeout resolves false without hanging', async () => {
    expect(await waitForWork('host_A', 0)).toBe(false);
    expect(waitingHostCount()).toBe(0);
  });
});

// placement.prefer_polling_hosts ranks a host with an open poll first. A host whose poll
// just ran out with no work re-polls within tens of ms; in that gap it must still count,
// or a burst placed inside it all goes to the other host (prod 2026-12-23: 71 / 31).
describe('idle between polls (waitingHostIds)', () => {
  test('a poll that timed out with no work keeps its host listed for the grace, then drops it', async () => {
    expect(await armWork('host_A').wait(5)).toBe(false);
    expect(waitingHostCount()).toBe(0);                       // no live waiter
    expect(waitingHostIds()).toEqual(['host_A']);              // but idle, so still a target
    expect(waitingHostIds(Date.now() + IDLE_POLL_GRACE_MS + 1)).toEqual([]);
  });

  test('waitForWork marks a timed-out host idle the same way', async () => {
    expect(await waitForWork('host_B', 5)).toBe(false);
    expect(waitingHostIds()).toEqual(['host_B']);
  });

  test('a woken poll leaves no idle mark: the host has work', async () => {
    expect(await armWork('host_A').wait(5)).toBe(false);       // idle first
    const armed = armWork('host_A');
    const p = armed.wait(5_000);
    wakeHost('host_A');
    expect(await p).toBe(true);
    expect(waitingHostIds()).toEqual([]);
  });

  test('a claim that found work (cancel) clears the mark', async () => {
    expect(await armWork('host_A').wait(5)).toBe(false);
    armWork('host_A').cancel();
    expect(waitingHostIds()).toEqual([]);
  });

  test('the claim after a timed-out wait that hands out work clears it (clearIdle)', async () => {
    expect(await armWork('host_A').wait(5)).toBe(false);
    clearIdle('host_A');
    expect(waitingHostIds()).toEqual([]);
  });

  test('an aborted poll (agent gone) is not idle', async () => {
    const ac = new AbortController();
    const p = armWork('host_A').wait(5_000, ac.signal);
    ac.abort();
    expect(await p).toBe(false);
    const q = waitForWork('host_B', 5_000, ac.signal);
    expect(await q).toBe(false);
    expect(waitingHostIds()).toEqual([]);
  });

  test('a host with a live waiter is listed once, with or without a mark', async () => {
    expect(await armWork('host_A').wait(5)).toBe(false);
    const p = waitForWork('host_A', 5_000);
    expect(waitingHostIds()).toEqual(['host_A']);
    wakeHost('host_A');
    await p;
  });
});

describe('the cross-process hand-off (dbWake.ts)', () => {
  afterEach(() => { setCrossProcessWakeHook(null); setRemoteWakeHook(null); resetWaiters(); });

  test('an enqueue with no poll held here is handed to the other processes, after the cross-region hook', () => {
    const order: string[] = [];
    setRemoteWakeHook((h) => order.push(`region:${h}`));
    setCrossProcessWakeHook((h) => order.push(`process:${h}`));
    wakeHost('host_X');
    expect(order).toEqual(['region:host_X', 'process:host_X']);
  });

  test('an enqueue whose poll is held here wakes it and hands nothing on', async () => {
    const handed: string[] = [];
    setCrossProcessWakeHook((h) => handed.push(h));
    const w = waitForWork('host_Y', 10_000);
    wakeHost('host_Y');
    expect(await w).toBe(true);
    expect(handed).toEqual([]);
  });

  test('a hook that throws never fails the enqueue', () => {
    setCrossProcessWakeHook(() => { throw new Error('boom'); });
    expect(() => wakeHost('host_Z')).not.toThrow();
  });
});

describe('drain — a swap must not sit behind held-open polls', () => {
  test('drainWaiters releases everyone and latches waits off', async () => {
    // Ordered last on purpose: the latch is process-global and one-way, which is correct
    // for a process that is shutting down.
    const a = waitForWork('host_A', 10_000);
    const b = waitForWork('host_B', 10_000);
    expect(waitingHostCount()).toBe(2);

    const t0 = performance.now();
    drainWaiters();

    await a; await b;                                  // released, not left to time out
    expect(performance.now() - t0).toBeLessThan(50);
    expect(waitingHostCount()).toBe(0);
    expect(waitsDisabled()).toBe(true);

    // The route checks waitsDisabled() and answers immediately, so agents fall back to
    // their own interval for the seconds the drain takes.
  });
});
