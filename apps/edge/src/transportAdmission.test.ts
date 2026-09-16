import { afterEach, expect, test } from 'bun:test';
import {
  createEdgeTransportAdmission,
  EdgeTransportExhausted,
  acquireEdgeTransport,
  edgeTransportDiagnostics,
  _resetEdgeTransportForTests,
} from './transportAdmission';
import { runWithTransportFrontOwner } from './transportFrontContext';

afterEach(() => _resetEdgeTransportForTests());

const abortName = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ name: 'AbortError' });

test('rejects over-capacity callers once the bounded wait queue is full', async () => {
  const admission = createEdgeTransportAdmission({ maxActive: 1, maxWaiters: 1, waitMs: 1_000 });
  const release = await admission.acquire();
  const waiting = admission.acquire();
  await expect(admission.acquire()).rejects.toBeInstanceOf(EdgeTransportExhausted);
  expect(admission.diagnostics()).toEqual({ active: 1, waiters: 1, maxActive: 1, maxWaiters: 1 });
  release();
  (await waiting)();
  expect(admission.diagnostics()).toMatchObject({ active: 0, waiters: 0 });
});

test('removes an aborted head waiter and wakes the following waiter when capacity frees', async () => {
  const admission = createEdgeTransportAdmission({ maxActive: 1, maxWaiters: 2, waitMs: 1_000 });
  const releaseFirst = await admission.acquire();
  const abort = new AbortController();
  const cancelled = admission.acquire(abort.signal);
  const follower = admission.acquire();
  abort.abort();
  await abortName(cancelled);
  expect(admission.diagnostics()).toMatchObject({ active: 1, waiters: 1 });
  releaseFirst();
  const releaseFollower = await follower;
  expect(admission.diagnostics()).toMatchObject({ active: 1, waiters: 0 });
  releaseFollower();
  expect(admission.diagnostics()).toMatchObject({ active: 0, waiters: 0 });
});

test('times out a waiter and releases each active slot exactly once', async () => {
  const admission = createEdgeTransportAdmission({ maxActive: 1, maxWaiters: 1, waitMs: 10 });
  const release = await admission.acquire();
  await expect(admission.acquire()).rejects.toBeInstanceOf(EdgeTransportExhausted);
  expect(admission.diagnostics()).toMatchObject({ active: 1, waiters: 0 });
  release();
  release();
  expect(admission.diagnostics()).toMatchObject({ active: 0, waiters: 0 });
});

test('rejects an already-aborted caller without retaining a waiter', async () => {
  const admission = createEdgeTransportAdmission({ maxActive: 1, maxWaiters: 1, waitMs: 1_000 });
  const abort = new AbortController();
  abort.abort();
  await abortName(admission.acquire(abort.signal));
  expect(admission.diagnostics()).toMatchObject({ active: 0, waiters: 0 });
});


test('edge admission holds its real slot until the raw front confirms socket ownership ended', async () => {
  let deferred: (() => void) | undefined;
  const owner = {
    markBodyTransfer: () => true,
    settleBodyTransfer: (release: () => void) => { deferred = release; },
  };
  const release = await runWithTransportFrontOwner(owner, () => acquireEdgeTransport());
  expect(edgeTransportDiagnostics().active).toBe(1);
  release();
  expect(edgeTransportDiagnostics().active).toBe(1);
  deferred?.();
  expect(edgeTransportDiagnostics().active).toBe(0);
});
