import { test, expect } from 'bun:test';
import { forwardOverTcp } from './sandboxProxy';

test('HTTP journal capture failure returns 503 and closes the upstream, not an unresolved response', async () => {
  const edge = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('guest response') });
  let calls = 0;
  try {
    const response = await forwardOverTcp({ hostname: '127.0.0.1', port: edge.port!,
      reqBytes: new TextEncoder().encode('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'),
      reqBodyBytes: null,
      onServed() { calls++; throw new Error('injected journal write failure'); },
    });
    expect(response.status).toBe(503);
    expect(calls).toBe(1);
    expect(await response.text()).toContain('meter-unavailable');
  } finally { edge.stop(true); }
});
