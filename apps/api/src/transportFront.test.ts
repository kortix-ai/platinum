import net from 'node:net';
import { test, expect } from 'bun:test';
import { acquireBodyTransfer, bodyBudgetStats, _resetBodyBudgetForTests } from './bodyBudget';
import { runWithTransportFrontOwner, transportFrontOwner } from './transportFrontContext';
import { startTransportFront } from './transportFront';

const listen = (server: net.Server) => new Promise<number>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
});
const close = (server: net.Server) => new Promise<void>((resolve) => server.close(() => resolve()));

test('front retains a transfer lease through a measured kernel tail', async () => {
  _resetBodyBudgetForTests();
  let queued = 1;
  let capturedOwner: ReturnType<typeof transportFrontOwner>;
  const inner = net.createServer(async (socket) => {
    let head = '';
    socket.on('data', async (chunk) => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.removeAllListeners('data');
      const id = /x-pt-transport-front-id: ([^\r\n]+)/i.exec(head)?.[1] ?? null;
      const owner = transportFrontOwner(id);
      expect(owner).toBeDefined();
      capturedOwner = owner;
      const release = await runWithTransportFrontOwner(owner!, () => acquireBodyTransfer());
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
      release();
    });
  });
  const innerPort = await listen(inner);
  const front = await startTransportFront({ port: 0, innerPort, kernelProbe: () => queued, drainPollMs: 5 });
  try {
    const response = await fetch(`http://127.0.0.1:${front.port}/v1/sandboxes/x/files?path=/a`);
    expect(await response.text()).toBe('ok');
    await Bun.sleep(15);
    expect(bodyBudgetStats().activeTransfers).toBe(1);
    expect(front.diagnostics().transfers).toBe(1);
    queued = 0;
    await Bun.sleep(25);
    expect(bodyBudgetStats().activeTransfers).toBe(0);
    expect(front.diagnostics().transfers).toBe(0);
    let lateReleased = false;
    capturedOwner?.settleBodyTransfer(() => { lateReleased = true; });
    expect(lateReleased).toBe(true);
  } finally {
    await front.close();
    await close(inner);
  }
});

test('front rejects malformed duplicate framing before forwarding bytes', async () => {
  const inner = net.createServer();
  const innerPort = await listen(inner);
  const front = await startTransportFront({ port: 0, innerPort });
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: front.port });
      let body = '';
      socket.on('data', (b) => body += b.toString('latin1'));
      socket.once('error', reject);
      socket.once('close', () => resolve(body));
      socket.write('POST /x HTTP/1.1\r\nHost: test\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n');
    });
    expect(raw.startsWith('HTTP/1.1 400')).toBe(true);
  } finally {
    await front.close();
    await close(inner);
  }
});

test('ordinary responses advertise the single-request connection boundary', async () => {
  const paths: string[] = [];
  const inner = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      paths.push(path);
      return new Response(path === '/missing' ? 'missing' : 'ok', { status: path === '/missing' ? 404 : 200 });
    },
  });
  const front = await startTransportFront({ port: 0, innerPort: inner.port! });
  try {
    for (const [path, status] of [['/missing', 404], ['/valid', 200], ['/again', 200]] as const) {
      const response = await fetch(`http://127.0.0.1:${front.port}${path}`, { method: 'POST' });
      expect(response.status).toBe(status);
      expect(response.headers.get('connection')).toBe('close');
      await response.text();
    }
    expect(paths).toEqual(['/missing', '/valid', '/again']);
  } finally {
    await front.close();
    inner.stop(true);
  }
});

test('a healthy real Bun stream can outlive the transfer idle window', async () => {
  _resetBodyBudgetForTests();
  const inner = Bun.serve({
    port: 0,
    async fetch(req) {
      const owner = transportFrontOwner(req.headers.get('x-pt-transport-front-id'));
      const release = await runWithTransportFrontOwner(owner!, () => acquireBodyTransfer());
      let timer: ReturnType<typeof setInterval> | undefined;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          timer = setInterval(() => {
            controller.enqueue(new TextEncoder().encode(`part-${sent}\n`));
            sent++;
            if (sent === 8) {
              clearInterval(timer);
              controller.close();
              release();
            }
          }, 15);
        },
        cancel() { if (timer) clearInterval(timer); release(); },
      });
      return new Response(body, { headers: { connection: 'close' } });
    },
  });
  const front = await startTransportFront({
    port: 0, innerPort: inner.port!, kernelProbe: () => 0,
    drainPollMs: 5, transferDeadlineMs: 40,
  });
  try {
    const response = await fetch(`http://127.0.0.1:${front.port}/stream`);
    const text = await response.text();
    expect(text).toContain('part-0');
    expect(text).toContain('part-7');
    expect(front.diagnostics().refused).toBe(0);
    for (let i = 0; i < 40 && bodyBudgetStats().activeTransfers !== 0; i++) await Bun.sleep(2);
    expect(bodyBudgetStats().activeTransfers).toBe(0);
  } finally {
    await front.close();
    inner.stop(true);
  }
});

test('an idle transfer deadline resets stalled sockets and releases the lease', async () => {
  _resetBodyBudgetForTests();
  const inner = net.createServer((socket) => {
    let head = '';
    socket.on('data', async (chunk) => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.removeAllListeners('data');
      const id = /x-pt-transport-front-id: ([^\r\n]+)/i.exec(head)?.[1] ?? null;
      const owner = transportFrontOwner(id);
      const release = await runWithTransportFrontOwner(owner!, () => acquireBodyTransfer());
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 1048576\r\nConnection: close\r\n\r\n');
      socket.write(Buffer.alloc(1024 * 1024));
      release();
    });
  });
  const innerPort = await listen(inner);
  const front = await startTransportFront({
    port: 0, innerPort,
    kernelProbe: (socket) => socket.destroyed ? 0 : 1024,
    drainPollMs: 5, transferDeadlineMs: 40,
  });
  try {
    const client = net.connect({ host: '127.0.0.1', port: front.port });
    const clientClosed = new Promise<void>((resolve) => client.once('close', () => resolve()));
    client.on('error', () => {});
    client.pause();
    client.write('GET /v1/sandboxes/x/files?path=/a HTTP/1.1\r\nHost: test\r\n\r\n');
    for (let i = 0; i < 40 && bodyBudgetStats().activeTransfers !== 1; i++) await Bun.sleep(2);
    expect(bodyBudgetStats().activeTransfers).toBe(1);
    for (let i = 0; i < 200 && front.diagnostics().transfers !== 0; i++) await Bun.sleep(5);
    expect(bodyBudgetStats().activeTransfers).toBe(0);
    expect(front.diagnostics().transfers).toBe(0);
    client.resume();
    await Promise.race([
      clientClosed,
      Bun.sleep(500).then(() => { throw new Error('client did not observe the stalled transfer reset'); }),
    ]);
    expect(client.destroyed).toBe(true);
  } finally {
    await front.close();
    await close(inner);
  }
});

test('a rejected upgrade preserves its multi-chunk body and closes after one request', async () => {
  const inner = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 12\r\n\r\nfirst-');
      setTimeout(() => socket.write('second'), 15);
    });
  });
  const innerPort = await listen(inner);
  const front = await startTransportFront({ port: 0, innerPort });
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: front.port });
      let received = '';
      socket.on('data', (chunk) => received += chunk.toString('latin1'));
      socket.once('error', reject);
      socket.once('close', () => resolve(received));
      socket.write('GET /terminal HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    });
    expect(raw).toContain('\r\n\r\nfirst-second');
  } finally {
    await front.close();
    await close(inner);
  }
});

test('a backpressured rejected upgrade drains its full body before closing', async () => {
  const body = Buffer.alloc(4 * 1024 * 1024, 0x61);
  const inner = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write(`HTTP/1.1 403 Forbidden\r\nContent-Length: ${body.byteLength}\r\n\r\n`);
      socket.end(body);
    });
  });
  const innerPort = await listen(inner);
  const front = await startTransportFront({ port: 0, innerPort });
  try {
    const raw = await new Promise<Buffer>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: front.port });
      const chunks: Buffer[] = [];
      socket.pause();
      socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      socket.once('error', reject);
      socket.once('close', () => resolve(Buffer.concat(chunks)));
      socket.write('GET /terminal HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
      setTimeout(() => socket.resume(), 75);
    });
    const end = raw.indexOf('\r\n\r\n');
    expect(end).toBeGreaterThan(0);
    expect(raw.subarray(0, end).toString('latin1')).toContain('Connection: close');
    expect(raw.byteLength - end - 4).toBe(body.byteLength);
  } finally {
    await front.close();
    await close(inner);
  }
});

test('a close-delimited rejected upgrade streams until backend EOF', async () => {
  const inner = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nfirst-');
      setTimeout(() => socket.end('second'), 15);
    });
  });
  const innerPort = await listen(inner);
  const front = await startTransportFront({ port: 0, innerPort });
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: front.port });
      let received = '';
      socket.on('data', (chunk) => received += chunk.toString('latin1'));
      socket.once('error', reject);
      socket.once('close', () => resolve(received));
      socket.write('GET /terminal HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    });
    expect(raw).toContain('\r\n\r\nfirst-second');
  } finally {
    await front.close();
    await close(inner);
  }
});

test('a 101 upgrade remains a bidirectional tunnel', async () => {
  const inner = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
      socket.on('data', (chunk) => socket.write(chunk));
    });
  });
  const innerPort = await listen(inner);
  const front = await startTransportFront({ port: 0, innerPort });
  try {
    const echoed = await new Promise<string>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: front.port });
      let received = '';
      socket.on('data', (chunk) => {
        received += chunk.toString('latin1');
        if (received.includes('\r\n\r\n') && !received.endsWith('ping')) socket.write('ping');
        if (received.endsWith('ping')) { socket.destroy(); resolve(received); }
      });
      socket.once('error', reject);
      socket.write('GET /terminal HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    });
    expect(echoed).toContain('101 Switching Protocols');
    expect(echoed.endsWith('ping')).toBe(true);
  } finally {
    await front.close();
    await close(inner);
  }
});
