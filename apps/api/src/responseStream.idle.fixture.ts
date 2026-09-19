// Run in its own process by responseStream.idle.int.test.ts. A Bun.serve with a
// short idleTimeout streams pull-based bodies to `curl --limit-rate` readers
// (slow but always progressing) and to a raw client that stops reading, with
// and without suspendServerIdleTimeout. Prints one JSON line.
import net from 'node:net';
import { bindServerRequest, releaseOnSettle, suspendServerIdleTimeout } from './responseStream';

const IDLE_S = 4;
const SLOW_BYTES = 2560 * 1024;
const RATE = '80k';
const settled: Record<string, string> = {};

function body(total: number, onSettle: (kind: string) => void): ReadableStream<Uint8Array> {
  let sent = 0;
  const source = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent >= total) { c.close(); return; }
      const n = Math.min(64 * 1024, total - sent);
      c.enqueue(new Uint8Array(n).fill(sent & 0xff));
      sent += n;
    },
  }, { highWaterMark: 0 });
  return releaseOnSettle(source, () => onSettle(sent >= total ? 'all produced' : `cut at ${sent}`));
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: IDLE_S,
  fetch(original, srv) {
    // As server.ts does: the app sees a reconstructed Request, not the original.
    const req = new Request(original, { headers: new Headers(original.headers) });
    bindServerRequest(req, original);
    const url = new URL(req.url);
    const name = url.pathname.slice(1);
    const total = Number(url.searchParams.get('bytes'));
    const exempt = url.searchParams.get('exempt') === '1';
    const restore = exempt ? suspendServerIdleTimeout(srv, req, Number(url.searchParams.get('restore') ?? IDLE_S)) : () => {};
    return new Response(body(total, (kind) => { settled[name] = kind; restore(); }));
  },
});

// After the body settles, what is still buffered (~1 MiB) drains at RATE, so
// the restored timeout there is 30 s, as production restores 255 s.
async function curl(name: string, exempt: boolean) {
  const proc = Bun.spawn(['curl', '-s', '-o', '/dev/null', '--limit-rate', RATE, '-w', '%{size_download}',
    `http://127.0.0.1:${server.port}/${name}?bytes=${SLOW_BYTES}&exempt=${exempt ? 1 : 0}&restore=30`], { stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(proc.stdout).text();
  return { exit: await proc.exited, bytes: Number(out.trim()) };
}

// A client that reads nothing after the request: a small body fits in the
// socket buffers, so the stream settles at once and only the restored idle
// timeout (RESTORE_S) can end the connection.
const RESTORE_S = 16;
async function stalled(name: string) {
  const sock = net.createConnection({ host: '127.0.0.1', port: server.port! });
  sock.on('error', () => {});
  let ended = false;
  sock.on('end', () => { ended = true; });
  sock.on('close', () => { ended = true; });
  sock.write(`GET /${name}?bytes=${64 * 1024}&exempt=1&restore=${RESTORE_S} HTTP/1.1\r\nHost: x\r\n\r\n`);
  sock.pause();
  // Past twice IDLE_S (Bun checks idle sockets on a ~4 s tick), inside RESTORE_S.
  await Bun.sleep(10_000);
  sock.resume();
  await Bun.sleep(300);
  sock.pause();
  const openAt10s = !ended;
  await Bun.sleep((RESTORE_S + 10) * 1000 - 10_300);
  sock.resume();
  await Bun.sleep(300);
  sock.destroy();
  return { openAt10s, endedByDeadline: ended };
}

// A client that stops reading a body far larger than the socket buffers: Bun
// stops pulling, so the body never settles on its own and only the bounded
// timeout the exemption sets can cut it. On its own server so pendingRequests
// counts this request alone. Settle must fire and the request must be released
// within LARGE_BOUND_S plus Bun's idle tick, while the client is still connected.
const LARGE_BOUND_S = 8;
const LARGE_BYTES = 64 * 1024 * 1024;
let largeSettledAt = -1;
let largeStart = 0;
const largeServer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: IDLE_S,
  fetch(original, srv) {
    const req = new Request(original, { headers: new Headers(original.headers) });
    bindServerRequest(req, original);
    const restore = suspendServerIdleTimeout(srv, req, LARGE_BOUND_S);
    return new Response(body(LARGE_BYTES, (kind) => {
      settled.stalledLarge = kind;
      largeSettledAt = (Date.now() - largeStart) / 1000;
      restore();
    }));
  },
});
async function stalledLarge() {
  largeStart = Date.now();
  const sock = net.createConnection({ host: '127.0.0.1', port: largeServer.port! });
  sock.on('error', () => {});
  sock.write(`GET /stalledLarge HTTP/1.1\r\nHost: x\r\n\r\n`);
  sock.pause();
  let pendingAt2s = -1;
  let releasedAt = -1;
  for (let i = 0; i < 20 * 4; i++) {
    await Bun.sleep(250);
    const t = (Date.now() - largeStart) / 1000;
    if (pendingAt2s < 0 && t >= 2) pendingAt2s = largeServer.pendingRequests;
    if (t >= 2 && largeServer.pendingRequests === 0) { releasedAt = t; break; }
  }
  sock.destroy();
  return { pendingAt2s, releasedAt, settledAt: largeSettledAt, bound: LARGE_BOUND_S, heldWhole: settled.stalledLarge === 'all produced' };
}

const [plain, exempt, stall, large] = await Promise.all([curl('plain', false), curl('exempt', true), stalled('stalled'), stalledLarge()]);
console.log(JSON.stringify({ bun: Bun.version, total: SLOW_BYTES, plain, exempt, stall, large, settled }));
server.stop(true);
largeServer.stop(true);
