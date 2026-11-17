// A preview client that hangs up without a close status (Playwright's
// browser.close() does) must still close the upstream leg. It did not: the
// status arrives as 1005, Bun refuses to send it, and the swallowed throw left
// the socket into the sandbox open forever.
import { expect, test } from 'bun:test';
import { closeSandboxProxyUpstream } from './sandboxProxy';

test.each([1005, 1006, undefined, 1000, 4001])('client close %p closes the upstream', async (code) => {
  let closed: (v: number) => void;
  const upstreamClosed = new Promise<number>((r) => { closed = r; });
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('no', { status: 400 }); },
    websocket: { message() {}, close(_ws, c) { closed(c); } },
  });
  try {
    const upstream = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    await new Promise((r, j) => { upstream.onopen = r; upstream.onerror = j; });
    closeSandboxProxyUpstream({ data: { upstream, pendingFromClient: [], pendingBytes: 0 } } as any, code as number | undefined, '');
    const got = await Promise.race([upstreamClosed, Bun.sleep(2000).then(() => -1)]);
    expect(got).not.toBe(-1);
  } finally { server.stop(true); }
});
