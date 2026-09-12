import { test, expect } from 'bun:test';
import { forwardWithWakeRetry } from './wakeRetry';
import { edgeVerdict } from './verdict';

// A guest that refuses the first N connects, then answers.
function guest(refusals: number, verdict = 'upstream-unreachable') {
  let calls = 0;
  return {
    calls: () => calls,
    forward: async () => { calls++; return calls <= refusals ? edgeVerdict('boot', 502, verdict) : new Response('ok', { status: 200 }); },
  };
}
function clock() { let t = 0; return { now: () => t, sleep: async (ms: number) => { t += ms; }, time: () => t }; }

test('the request that woke the sandbox rides out a booting guest: refused twice, answered on the third try', async () => {
  const g = guest(2); const c = clock(); const logs: string[] = [];
  const r = await forwardWithWakeRetry(g.forward, { justWoke: true, method: 'GET', untilMs: 5000, stepMs: 250, ...c, log: (l) => logs.push(l) });
  expect(r.status).toBe(200);
  expect(g.calls()).toBe(3);
  expect(c.time()).toBe(500);
  expect(logs.filter((l) => l.includes('not listening yet')).length).toBe(1);   // said once, not per attempt
});

test('a request to an already-running sandbox keeps the single forward — a refused connect is its answer', async () => {
  const g = guest(1); const c = clock();
  const r = await forwardWithWakeRetry(g.forward, { justWoke: false, method: 'GET', untilMs: 5000, stepMs: 250, ...c });
  expect(r.status).toBe(502);
  expect(g.calls()).toBe(1);
});

test('only GET and HEAD are retried — a POST has a body the edge cannot replay', async () => {
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const g = guest(1); const c = clock();
    const r = await forwardWithWakeRetry(g.forward, { justWoke: true, method, untilMs: 5000, stepMs: 250, ...c });
    expect({ method, status: r.status, calls: g.calls() }).toEqual({ method, status: 502, calls: 1 });
  }
  const g = guest(1); const c = clock();
  expect((await forwardWithWakeRetry(g.forward, { justWoke: true, method: 'HEAD', untilMs: 5000, stepMs: 250, ...c })).status).toBe(200);
});

test('only connect-level verdicts are retried — an upstream that answered badly is not asked again', async () => {
  const g = guest(5, 'upstream-error'); const c = clock();
  const r = await forwardWithWakeRetry(g.forward, { justWoke: true, method: 'GET', untilMs: 5000, stepMs: 250, ...c });
  expect(r.status).toBe(502);
  expect(g.calls()).toBe(1);
});

test('a guest that never listens gets its 502 at the deadline, not forever: 5 s / 250 ms → 20 attempts, and the give-up is logged', async () => {
  const g = guest(1000); const c = clock(); const logs: string[] = [];
  const r = await forwardWithWakeRetry(g.forward, { justWoke: true, method: 'GET', untilMs: 5000, stepMs: 250, ...c, log: (l) => logs.push(l) });
  expect(r.status).toBe(502);
  expect(g.calls()).toBe(20);
  expect(c.time()).toBe(4750);
  expect(logs.some((l) => l.includes('gave up after 20 attempt'))).toBe(true);
});
