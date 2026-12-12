// The WebSocket upgrade that woke a sandbox is retried while the guest is not listening yet,
// and only then: a guest that answered, a client that left, or a running sandbox gets one dial.
import { expect, test } from 'bun:test';
import { dialWithWakeRetry, isWsConnectFailure } from './wakeRetry';
import { prepareWsProxy } from './wsProxy';

const refused = () => new Error('guest WebSocket connect to 10.42.0.9:3000 failed: Connection refused');

test('only a failure before the guest answered counts as not listening yet', () => {
  expect(isWsConnectFailure(refused())).toBe(true);
  expect(isWsConnectFailure(new Error('guest WebSocket closed before acceptance'))).toBe(true);
  expect(isWsConnectFailure(new Error('guest WebSocket error: ECONNRESET'))).toBe(true);
  expect(isWsConnectFailure(Object.assign(new Error('guest WebSocket handshake refused: 503'), { status: 503 }))).toBe(false);
  expect(isWsConnectFailure(new Error('client aborted before WebSocket acceptance'))).toBe(false);
  expect(isWsConnectFailure(new Error('guest WebSocket handshake response too large'))).toBe(false);
  expect(isWsConnectFailure('nope')).toBe(false);
});

test('a running sandbox is dialled once', async () => {
  let n = 0;
  await expect(dialWithWakeRetry(async () => { n++; throw refused(); }, { justWoke: false })).rejects.toThrow(/refused/);
  expect(n).toBe(1);
});

test('the upgrade that woke it is retried until the guest listens', async () => {
  let n = 0;
  const got = await dialWithWakeRetry(async () => { if (++n < 4) throw refused(); return 'socket'; }, { justWoke: true, stepMs: 1, sleep: async () => {} });
  expect([got, n]).toEqual(['socket', 4]);
});

test('a guest that answered, a client that left, and the budget each end it', async () => {
  let n = 0;
  const answered = Object.assign(new Error('guest WebSocket handshake refused: 401'), { status: 401 });
  await expect(dialWithWakeRetry(async () => { n++; throw answered; }, { justWoke: true, sleep: async () => {} })).rejects.toBe(answered);
  expect(n).toBe(1);

  const ac = new AbortController(); ac.abort(); n = 0;
  await expect(dialWithWakeRetry(async () => { n++; throw refused(); }, { justWoke: true, signal: ac.signal, sleep: async () => {} })).rejects.toThrow(/refused/);
  expect(n).toBe(1);

  let t = 0; n = 0;
  await expect(dialWithWakeRetry(async () => { n++; throw refused(); }, {
    justWoke: true, untilMs: 1000, stepMs: 250, now: () => t, sleep: async (ms) => { t += ms; },
  })).rejects.toThrow(/refused/);
  expect(n).toBe(4); // at 0, 250, 500, 750 ms; the next step would pass the budget
});

test('a real guest that starts listening 700 ms after the wake gets the upgrade', async () => {
  const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const port = probe.port; probe.stop(true);
  let guest: ReturnType<typeof Bun.serve> | undefined;
  const late = setTimeout(() => {
    guest = Bun.serve({ port, hostname: '127.0.0.1', fetch: (req, srv) => (srv.upgrade(req, { data: undefined }) ? undefined : new Response('no', { status: 400 })), websocket: { message() {} } });
  }, 700);
  try {
    const dial = () => prepareWsProxy({ upstreamUrl: `ws://127.0.0.1:${port}/devtools/browser/x`, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 }, { pendingBufferBytes: 1 << 20 });
    let first: unknown;
    try { (await dial()).close(); } catch (e) { first = e; }
    expect(isWsConnectFailure(first)).toBe(true); // what the edge did before: one dial, refused
    const t0 = performance.now();
    const prepared = await dialWithWakeRetry(dial, { justWoke: true, stepMs: 100 });
    expect(performance.now() - t0).toBeLessThan(5000);
    prepared.close();
  } finally { clearTimeout(late); guest?.stop(true); }
}, 15000);
