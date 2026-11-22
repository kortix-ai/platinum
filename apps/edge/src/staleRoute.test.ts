// staleRoute.ts against real guests: the edge's real raw forward
// (rawHttpForward.ts) dialling local TCP servers that never answer, answer
// late, or refuse, with the control plane's answer injected.
//
// Prod 2026-11-16: the first preview request after an `auto_resume: false`
// sandbox stopped hung ~36 s and answered `502 upstream-closed-before-headers`;
// the guest it was dialled to had been frozen by the stop and never answered.
import { test, expect, afterEach } from 'bun:test';
import { forwardViaRawSocketInner } from './rawHttpForward';
import { edgeVerdict } from './verdict';
import { dialUnlessStale, isGuestGoneVerdict, isStale, makeSharedRecheck, RECHECK_COUNT_DEFAULT, RECHECK_FIRST_MS_DEFAULT, type FreshRoute } from './staleRoute';

type R = { state: string; internalIp: string | null; deleted: boolean; autoResume?: boolean };
const IP = '127.0.0.1';
const running: R = { state: 'running', internalIp: IP, deleted: false, autoResume: false };
const stopping: R = { state: 'stopping', internalIp: IP, deleted: false, autoResume: false };

const listeners: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => { for (const l of listeners.splice(0)) l.stop(true); });

/** A guest that accepts and reads the request, then answers after `answerMs` (never, by default). */
function guest(answerMs = Infinity) {
  let requests = 0;
  let closed = 0;
  const l = Bun.listen({ hostname: IP, port: 0, socket: {
    data(s) {
      requests++;
      if (Number.isFinite(answerMs)) setTimeout(() => { try { s.write('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok'); s.end(); } catch {} }, answerMs);
    },
    close() { closed++; },
  } });
  listeners.push(l);
  return { port: l.port, requests: () => requests, closed: () => closed };
}

/** The edge's HTTP forward to `port`, exactly as server.ts dials a guest. */
const forward = (port: number) => (signal: AbortSignal) => forwardViaRawSocketInner({
  method: 'GET', hostname: IP, port, pathAndQs: '/', headers: new Headers({ host: '8080-x.sbx.test' }), body: null, signal,
});

/** A control plane that answers `fresh`, counting and timing the questions. */
function cp(fresh: FreshRoute<R> | (() => FreshRoute<R>)) {
  const at: number[] = [];
  const t0 = performance.now();
  return {
    recheck: async () => { at.push(Math.round(performance.now() - t0)); return typeof fresh === 'function' ? fresh() : fresh; },
    asks: () => at.length,
    at,
  };
}

const until = async (cond: () => boolean, ms = 2_000) => { for (const end = Date.now() + ms; !cond() && Date.now() < end;) await Bun.sleep(10); };

test('THE INCIDENT: a guest that never answers, behind a route the control plane now calls `stopping`, is dropped at the first check, not at the idle timeout', async () => {
  const g = guest();
  const c = cp(stopping);
  const t0 = performance.now();
  const out = await dialUnlessStale({ dial: forward(g.port), dialledIp: IP, recheck: c.recheck, firstMs: 100, guestGone: isGuestGoneVerdict });
  const ms = performance.now() - t0;
  expect(out).toEqual({ kind: 'stale', fresh: stopping });
  expect(ms).toBeGreaterThanOrEqual(95);
  expect(ms).toBeLessThan(600);         // was 36 s on prod
  expect(c.asks()).toBe(1);
  expect(g.requests()).toBe(1);         // the request did reach the guest...
  await until(() => g.closed() === 1);
  expect(g.closed()).toBe(1);           // ...and the edge let go of its socket
});

test('the cause, pinned: the raw forward alone has no deadline, so that guest held it for as long as anyone waited', async () => {
  const g = guest();
  const ctrl = new AbortController();
  const p = forward(g.port)(ctrl.signal);
  const settled = await Promise.race([p.then(() => 'settled'), Bun.sleep(1_000).then(() => 'waiting')]);
  expect(settled).toBe('waiting');
  ctrl.abort();
  expect((await p).status).toBe(499);
});

test('a slow guest of a sandbox that is still running is waited for and served: the check asks, it never refuses', async () => {
  const g = guest(450);
  const c = cp(running);
  const out = await dialUnlessStale({ dial: forward(g.port), dialledIp: IP, recheck: c.recheck, firstMs: 100, guestGone: isGuestGoneVerdict });
  expect(out.kind).toBe('answered');
  if (out.kind !== 'answered') return;
  expect(out.value.status).toBe(200);
  expect(await out.value.text()).toBe('ok');
  expect(c.asks()).toBeGreaterThanOrEqual(1);   // at ~100 and ~300 ms, then the answer at ~450
});

test('running at another address is stale too: the guest dialled is not the sandbox any more', async () => {
  const g = guest();
  const moved: R = { ...running, internalIp: '10.42.9.9' };
  const out = await dialUnlessStale({ dial: forward(g.port), dialledIp: IP, recheck: cp(moved).recheck, firstMs: 50 });
  expect(out).toEqual({ kind: 'stale', fresh: moved });
});

test('no answer from the control plane, or a state the edge does not know, keeps the dial: the client still decides', async () => {
  for (const fresh of [null, { ...running, state: 'snapshotting' }, { ...running, internalIp: null }] as FreshRoute<R>[]) {
    const g = guest();
    const c = cp(fresh);
    const client = new AbortController();
    setTimeout(() => client.abort(), 250);
    const out = await dialUnlessStale({ dial: forward(g.port), dialledIp: IP, recheck: c.recheck, signal: client.signal, firstMs: 50 });
    expect(out.kind).toBe('answered');
    if (out.kind === 'answered') expect(out.value.status).toBe(499);   // the client's abort, as before
    expect(c.asks()).toBeGreaterThanOrEqual(1);
    await until(() => g.closed() === 1);
    expect(g.closed()).toBe(1);
  }
});

test('a refused connect asks at once, without waiting for the first check', async () => {
  const closedPort = guest().port;
  listeners.splice(0).forEach((l) => l.stop(true));   // nothing listens there now
  const c = cp(stopping);
  const t0 = performance.now();
  const out = await dialUnlessStale({ dial: forward(closedPort), dialledIp: IP, recheck: c.recheck, firstMs: 5_000, guestGone: isGuestGoneVerdict });
  expect(out).toEqual({ kind: 'stale', fresh: stopping });
  expect(performance.now() - t0).toBeLessThan(1_000);
  expect(c.asks()).toBe(1);
  // A running sandbox whose app refuses: the same 502 as before the check existed.
  const c2 = cp(running);
  const out2 = await dialUnlessStale({ dial: forward(closedPort), dialledIp: IP, recheck: c2.recheck, firstMs: 5_000, guestGone: isGuestGoneVerdict });
  expect(out2.kind).toBe('answered');
  if (out2.kind === 'answered') expect(out2.value.headers.get('x-pt-edge-verdict')).toBe('upstream-unreachable');
});

test('it asks at doubling intervals, a bounded number of times, then leaves the guest to the idle timeout', async () => {
  expect([RECHECK_FIRST_MS_DEFAULT, RECHECK_COUNT_DEFAULT]).toEqual([1_000, 4]);   // 1, 3, 7, 15 s
  const g = guest();
  const c = cp(running);
  const client = new AbortController();
  setTimeout(() => client.abort(), 1_000);
  await dialUnlessStale({ dial: forward(g.port), dialledIp: IP, recheck: c.recheck, signal: client.signal, firstMs: 40, checks: 4 });
  expect(c.asks()).toBe(4);
  // ~40, 120, 280, 600 ms
  const [a, b, d, e] = c.at;
  expect(a).toBeGreaterThanOrEqual(35); expect(a).toBeLessThan(110);
  expect(b - a).toBeGreaterThanOrEqual(75); expect(d - b).toBeGreaterThanOrEqual(155); expect(e - d).toBeGreaterThanOrEqual(315);
});

test('a dial that rejects (the WebSocket handshake) rethrows unless its route is stale', async () => {
  const fail = () => Promise.reject(new Error('guest WebSocket closed before acceptance'));
  expect(await dialUnlessStale({ dial: fail, dialledIp: IP, recheck: cp(stopping).recheck })).toEqual({ kind: 'stale', fresh: stopping });
  await expect(dialUnlessStale({ dial: fail, dialledIp: IP, recheck: cp(running).recheck })).rejects.toThrow('closed before acceptance');
});

test('a guest answer that arrives while the control plane is asked stands, even if the answer would have said stale', async () => {
  const g = guest(120);
  const slowCp = async () => { await Bun.sleep(400); return stopping; };
  const t0 = performance.now();
  const out = await dialUnlessStale({ dial: forward(g.port), dialledIp: IP, recheck: slowCp, firstMs: 50 });
  expect(out.kind).toBe('answered');
  expect(performance.now() - t0).toBeLessThan(350);   // not held for the slow control plane
});

test('only connect-level verdicts count as the guest being gone', () => {
  for (const v of ['upstream-unreachable', 'upstream-closed-before-headers', 'upstream-error']) expect(isGuestGoneVerdict(edgeVerdict('x', 502, v))).toBe(true);
  for (const v of ['upstream-headers-too-large', 'client-aborted']) expect(isGuestGoneVerdict(edgeVerdict('x', 502, v))).toBe(false);
  expect(isGuestGoneVerdict(new Response('guest 502', { status: 502 }))).toBe(false);   // the guest's own 502
});

test('isStale: only a clear answer that the guest is not this sandbox any more', () => {
  expect(isStale(IP, null)).toBe(false);
  expect(isStale(IP, 'gone')).toBe(true);
  expect(isStale(IP, running)).toBe(false);
  expect(isStale(IP, { ...running, deleted: true })).toBe(true);
  expect(isStale(IP, { ...running, internalIp: '10.42.1.2' })).toBe(true);
  expect(isStale(IP, { ...running, internalIp: null })).toBe(false);
  for (const state of ['stopping', 'stopped', 'archiving', 'archived', 'starting', 'resuming', 'migrating', 'failed-start', 'lost']) {
    expect(isStale(IP, { ...running, state })).toBe(true);
  }
  expect(isStale(IP, { ...running, state: 'some-future-state' })).toBe(false);
});

test('makeSharedRecheck: concurrent questions about one sandbox are one read, its answer reused briefly, then asked again', async () => {
  let reads = 0;
  let t = 0;
  const shared = makeSharedRecheck<R>(async () => { reads++; await Bun.sleep(20); return running; }, { shareMs: 1_000, now: () => t });
  const answers = await Promise.all(Array.from({ length: 50 }, () => shared('sbx_A')));
  expect(answers.every((a) => a === running)).toBe(true);
  expect(reads).toBe(1);
  t = 500; await shared('sbx_A'); expect(reads).toBe(1);
  await shared('sbx_B'); expect(reads).toBe(2);               // per sandbox
  t = 1_001; await shared('sbx_A'); expect(reads).toBe(3);
  const failing = makeSharedRecheck<R>(async () => { throw new Error('cp down'); });
  expect(await failing('sbx_A')).toBeNull();                 // a failed read is "no answer"
});
