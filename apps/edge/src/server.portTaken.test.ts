// Another program has the edge's main port when it starts (server.ts listenOnMainPort). The edge says so once, stays,
// and serves as soon as the port is free. It does not exit: systemd would stop it for good after a few quick starts.
import { test, expect, afterAll } from 'bun:test';
import { EDGE_BOOT_LIMIT_MS, freePort, startEdge, stopEdges } from './edgeProcess.fixture';

afterAll(stopEdges);

test('its port is taken: the edge waits for it, and serves as soon as it is free', async () => {
  const port = freePort();
  const other = Bun.listen({ hostname: '0.0.0.0', port, socket: { data() {} } });
  const { proc, logs } = await startEdge('edge', {
    EDGE_PORT: String(port), DATABASE_URL: 'postgres://edge:edge@127.0.0.1:9/none', EDGE_HMAC_SECRET: 'porttaken-test-edge-hmac-key-0123456789abcdef',
  }, `:${port} is taken by another program`);
  await Bun.sleep(1_500);   // a second try, and the port is still taken
  expect(proc.exitCode).toBeNull();
  expect(logs()).not.toContain('[edge-proxy] listening on');

  other.stop(true);
  const deadline = performance.now() + 10_000;
  while (!logs().includes(`[edge-proxy] listening on :${port}`) && performance.now() < deadline) await Bun.sleep(20);
  const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { host: 'not-a-sandbox.example.com' } });
  expect(res.headers.get('x-pt-edge-verdict')).toBe('host-format');
  // One line when the wait began and one when it ended, not one a try.
  expect(logs().match(/is taken by another program|got :\d+ after waiting \d+ s/g)).toEqual(['is taken by another program', expect.stringMatching(/^got :/)]);
}, EDGE_BOOT_LIMIT_MS);
