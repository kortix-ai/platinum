// A slow preview forward names the step that took the time. Lane 2026-10-29: one
// preview request stalled 5.2 s and failed a benchmark load while both hosts and
// the control plane were idle; the host edge saw the request only at the end, and
// nothing on the control plane said whether the route lookup or the dial waited.
import { afterAll, expect, test } from 'bun:test';
import { forwardOverTcp, proxySlowLine, PROXY_SLOW_LOG_MS } from './sandboxProxy';

test('the slow line attributes each phase and the total', () => {
  const line = proxySlowLine('sbx_X', '10.0.0.5',
    { start: 1000, route: 1004, denial: 1005, hint: 1006, dial: 1007, connected: 6207, headers: 6230 }, 'status=200');
  expect(line).toBe('[proxy-slow] sbx_X host=10.0.0.5 route=4ms denial=1ms hint=1ms connect=5200ms headers=23ms total=5230ms status=200');
  expect(PROXY_SLOW_LOG_MS).toBe(1000);
});

test('a phase that never ran prints a dash, and headers count from the dial when the connect never completed', () => {
  const line = proxySlowLine('sbx_Y', '10.0.0.6', { start: 0, route: 2000, denial: 2001, hint: 2002, dial: 2003, headers: 2500 }, 'error=refused');
  expect(line).toBe('[proxy-slow] sbx_Y host=10.0.0.6 route=2000ms denial=1ms hint=1ms connect=-ms headers=497ms total=2500ms error=refused');
});

const edge = Bun.listen({
  hostname: '127.0.0.1', port: 0,
  socket: {
    data(s) {
      s.write('HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok');
      s.end();
    },
  },
});
afterAll(() => edge.stop(true));

test('forwardOverTcp stamps the moment its TCP connect to the edge completes', async () => {
  const timing: { connectedAt?: number } = {};
  const before = performance.now();
  const res = await forwardOverTcp({
    hostname: '127.0.0.1', port: edge.port,
    reqBytes: new TextEncoder().encode('GET / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n'),
    reqBodyBytes: null,
    timing,
  });
  expect(res.status).toBe(200);
  expect(await res.text()).toBe('ok');
  expect(timing.connectedAt).toBeGreaterThanOrEqual(before);
  expect(timing.connectedAt!).toBeLessThanOrEqual(performance.now());
});
