// The in-process "look again" events behind maybeWait() and waitForCommand().
//
// The contract is the same one commandWake.ts documents: an event never
// carries data, the waiter re-reads the row after it; a missed event costs one
// backstop interval, never a lost completion. So the tests pin (1) an event
// releases a waiter at once, (2) the backstop releases it without one, (3) the
// waiter re-reads instead of trusting the event, and (4) the visible effect:
// waitForCommand issues ONE read when the completion arrives mid-wait, where
// the old loop issued one per tick.

import { test, expect, describe, afterEach, mock } from 'bun:test';
import { Hono } from 'hono';
import { operationMetrics, operationStageSeconds, syncReliabilityMetrics } from './reliabilityMetrics';
import {
  notifySandbox, notifyCommand, waitForSandboxEvent, waitForCommandEvent,
  eventWaiterCount, resetSandboxEventsForTests, COMMAND_BACKSTOP_MS, sandboxNotifiedSince,
  setCrossProcessEventHook, notifyFromPeer, waitForSandboxState, commandNotifiedSince,
} from './sandboxEvents';

afterEach(() => resetSandboxEventsForTests());

describe('the bus', () => {
  test('a notify releases every waiter on that key, at once, and nobody else', async () => {
    const a = waitForSandboxEvent('sbx_1', 5_000);
    const b = waitForSandboxEvent('sbx_1', 5_000);
    const other = waitForSandboxEvent('sbx_2', 200);
    expect(eventWaiterCount()).toBe(3);
    const t0 = Date.now();
    notifySandbox('sbx_1');
    expect(await a).toBe(true);
    expect(await b).toBe(true);
    expect(Date.now() - t0).toBeLessThan(50);
    expect(await other).toBe(false);            // its own backstop, not our event
    expect(eventWaiterCount()).toBe(0);
  });

  test('no event → the backstop releases the waiter with false', async () => {
    const t0 = Date.now();
    expect(await waitForCommandEvent('cmd_1', 60)).toBe(false);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
    expect(eventWaiterCount()).toBe(0);
  });

  test('a notify with nobody waiting is a no-op, and an earlier notify does not satisfy a later wait', async () => {
    notifyCommand('cmd_early');
    expect(await waitForCommandEvent('cmd_early', 30)).toBe(false);
  });

  test('sandbox and command keys are separate namespaces', async () => {
    const p = waitForSandboxEvent('same-id', 100);
    notifyCommand('same-id');
    expect(await p).toBe(false);
  });
});

describe('waitForCommand on the bus', () => {
  // Real waitForCommand, fake handle: counts every select and flips the row to
  // done after `doneAfterMs`. Mirrors what the completion handler does.
  function fakeHandle(row: { status: string }) {
    let selects = 0;
    const handle = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => { selects++; return [{ id: 'cmd_x', ...row }]; } }) }) }),
    } as any;
    return { handle, selects: () => selects };
  }

  test('completion arriving mid-wait: one read before, one after the event — not one per tick', async () => {
    mock.module('./db/client', () => ({ db: {}, sql: {}, url: '' }));
    const { waitForCommand } = await import('./api/_helpers');
    const row = { status: 'in_progress' };
    const { handle, selects } = fakeHandle(row);
    setTimeout(() => { row.status = 'done'; notifyCommand('cmd_x'); }, 120);
    const t0 = Date.now();
    const cmd = await waitForCommand('cmd_x', 5_000, 25, handle);
    const took = Date.now() - t0;
    expect(cmd?.status).toBe('done');
    expect(took).toBeGreaterThanOrEqual(110);
    expect(took).toBeLessThan(120 + 100);     // released by the event, not by the 250 ms backstop
    expect(selects()).toBe(2);                 // the old loop at 25 ms would have done ~5
  });

  test('a completion that hands over its committed row: the waiter returns it, no read after the event', async () => {
    const { waitForCommand } = await import('./api/_helpers');
    const row = { status: 'in_progress' };
    const { handle, selects } = fakeHandle(row);
    setTimeout(() => notifyCommand('cmd_x', { id: 'cmd_x', status: 'done', result: { commitId: 'vc_1' } }), 60);
    const cmd = await waitForCommand('cmd_x', 5_000, 25, handle);
    expect(cmd?.status).toBe('done');
    expect((cmd?.result as any)?.commitId).toBe('vc_1');
    expect(selects()).toBe(1);                 // the read before the wait only
  });

  test('a handed-over row that is not terminal, or not this command, is not taken: the waiter reads', async () => {
    const { waitForCommand } = await import('./api/_helpers');
    const row = { status: 'in_progress' };
    const { handle, selects } = fakeHandle(row);
    setTimeout(() => notifyCommand('cmd_x', { id: 'cmd_x', status: 'pending' }), 40);
    setTimeout(() => { row.status = 'done'; notifyCommand('cmd_x', { id: 'cmd_other', status: 'done' }); }, 100);
    const cmd = await waitForCommand('cmd_x', 5_000, 25, handle);
    expect(cmd?.status).toBe('done');
    expect(cmd?.id).toBe('cmd_x');             // read, not the foreign row
    expect(selects()).toBeGreaterThanOrEqual(2);
  });

  test('no event at all: the backstop still finds the completion', async () => {
    const { waitForCommand } = await import('./api/_helpers');
    const row = { status: 'in_progress' };
    const { handle, selects } = fakeHandle(row);
    setTimeout(() => { row.status = 'failed'; }, 50);   // committed by someone who never notified
    const cmd = await waitForCommand('cmd_x', 5_000, 25, handle);
    expect(cmd?.status).toBe('failed');
    expect(selects()).toBe(2);                 // read, one backstop sleep (250 ms), read
  });

  test('timeout still returns null', async () => {
    const { waitForCommand } = await import('./api/_helpers');
    const { handle, selects } = fakeHandle({ status: 'pending' });
    const t0 = Date.now();
    expect(await waitForCommand('cmd_x', 300, 25, handle)).toBeNull();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290);
    expect(selects()).toBeLessThanOrEqual(Math.ceil(300 / COMMAND_BACKSTOP_MS) + 1);
  });
});

describe('notify clock: sandboxNotifiedSince', () => {
  afterEach(() => resetSandboxEventsForTests());

  test('a sandbox nobody notified has not been notified since any instant', () => {
    expect(sandboxNotifiedSince('sbx_never', 0)).toBe(false);
  });

  test('a notify after `since` is visible; one before it is not', async () => {
    const before = Date.now();
    await Bun.sleep(2);
    notifySandbox('sbx_a');
    expect(sandboxNotifiedSince('sbx_a', before)).toBe(true);
    await Bun.sleep(2);
    const after = Date.now();
    expect(sandboxNotifiedSince('sbx_a', after)).toBe(false);
  });

  test('command notifications do not move the sandbox clock', () => {
    const t = Date.now();
    notifyCommand('cmd_z');
    expect(sandboxNotifiedSince('cmd_z', t)).toBe(false);
  });

  test('reset clears the clock', () => {
    notifySandbox('sbx_r');
    resetSandboxEventsForTests();
    expect(sandboxNotifiedSince('sbx_r', 0)).toBe(false);
  });
});

describe('the event carries the committed state', () => {
  afterEach(() => resetSandboxEventsForTests());

  test('a waiter receives the state the writer committed', async () => {
    const { waitForSandboxState } = await import('./sandboxEvents');
    const p = waitForSandboxState('sbx_p', 5_000);
    notifySandbox('sbx_p', { state: 'running' });
    expect(await p).toEqual({ woken: true, payload: { state: 'running' } });
  });

  test('a notify without a payload still wakes, with no state (the waiter re-reads)', async () => {
    const { waitForSandboxState } = await import('./sandboxEvents');
    const p = waitForSandboxState('sbx_q', 5_000);
    notifySandbox('sbx_q');
    expect(await p).toEqual({ woken: true, payload: undefined });
  });

  test('the timeout carries no state', async () => {
    const { waitForSandboxState } = await import('./sandboxEvents');
    expect(await waitForSandboxState('sbx_r', 30)).toEqual({ woken: false, payload: undefined });
  });

  test('the boolean API is unchanged', async () => {
    const p = waitForSandboxEvent('sbx_s', 5_000);
    notifySandbox('sbx_s', { state: 'stopped' });
    expect(await p).toBe(true);
  });
});

describe('other processes (flags.sandbox_events_db_wake)', () => {
  test('each committed sandbox or command event is handed to the hook, by key', () => {
    const handed: string[] = [];
    setCrossProcessEventHook((k) => handed.push(k));
    notifySandbox('sbx_a', { state: 'running' });
    notifyCommand('cmd_b');
    expect(handed).toEqual(['sbx:sbx_a', 'cmd:cmd_b']);
  });

  test("another process's event wakes this process's waiter at once, stamps it, and is not handed on", async () => {
    const handed: string[] = [];
    setCrossProcessEventHook((k) => handed.push(k));
    const since = Date.now();
    const sbx = waitForSandboxState('sbx_peer', 5_000);
    const cmd = waitForCommandEvent('cmd_peer', 5_000);
    const t0 = Date.now();
    notifyFromPeer('sbx:sbx_peer');
    notifyFromPeer('cmd:cmd_peer');
    const got = await sbx;
    expect(got.woken).toBe(true);
    expect(got.payload).toBeUndefined(); // nothing crosses: the waiter re-reads its row
    expect(await cmd).toBe(true);
    expect(Date.now() - t0).toBeLessThan(100);
    expect(sandboxNotifiedSince('sbx_peer', since)).toBe(true);
    expect(commandNotifiedSince('cmd_peer', since)).toBe(true);
    expect(handed).toEqual([]);
  });

  test('a key of another kind, or an empty id, wakes nobody', async () => {
    const w = waitForSandboxEvent('sbx_x', 150);
    notifyFromPeer('host:sbx_x');
    notifyFromPeer('sbx:');
    notifyFromPeer('sbx_x');
    expect(await w).toBe(false);
  });

  test('a hook that throws does not fail the write that notified', () => {
    setCrossProcessEventHook(() => { throw new Error('down'); });
    expect(() => notifySandbox('sbx_t', { state: 'running' })).not.toThrow();
  });
});


test('scoped host-command wait records completion/failure/deadline without command identities', async () => {
  const { waitForCommand } = await import('./api/_helpers');
  syncReliabilityMetrics(true); operationStageSeconds.reset();
  let status = 'done';
  const app = new Hono(); app.use('*', operationMetrics);
  app.post('/v1/sandboxes/:id/volumes/:mount', async (c) => {
    const handle = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: 'private-command', status }] }) }) }) } as any;
    return c.json({ terminal: !!await waitForCommand('private-command', 20, 10, handle) });
  });
  try {
    for (status of ['done', 'failed', 'pending']) expect((await app.request('/v1/sandboxes/private-box/volumes/%2Fprivate-data', { method: 'POST' })).status).toBe(200);
    for (const outcome of ['ok', 'error', 'deadline']) expect(operationStageSeconds.count({ operation: 'volume_attach', stage: 'host_command_wait', outcome })).toBe(1);
    expect(operationStageSeconds.render().join('\n')).not.toMatch(/private-command|private-box|private-data/);
  } finally { syncReliabilityMetrics(false); operationStageSeconds.reset(); }
});
