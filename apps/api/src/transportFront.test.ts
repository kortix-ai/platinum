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
      socket.end('POST /x HTTP/1.1\r\nHost: test\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n');
    });
    expect(raw.startsWith('HTTP/1.1 400')).toBe(true);
  } finally {
    await front.close();
    await close(inner);
  }
});

test('a bounded shutdown reset releases an owned transfer tail even after its handler returned', async () => {
  _resetBodyBudgetForTests();
  let queued = 1;
  const inner = net.createServer((socket) => {
    let head = '';
    socket.on('data', async (chunk) => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.removeAllListeners('data');
      const id = /x-pt-transport-front-id: ([^\r\n]+)/i.exec(head)?.[1] ?? null;
      const owner = transportFrontOwner(id);
      const release = await runWithTransportFrontOwner(owner!, () => acquireBodyTransfer());
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
      release();
    });
  });
  const innerPort = await listen(inner);
  const front = await startTransportFront({ port: 0, innerPort, kernelProbe: () => queued, drainPollMs: 5, transferDeadlineMs: 10_000 });
  try {
    expect(await (await fetch(`http://127.0.0.1:${front.port}/v1/sandboxes/x/files?path=/a`)).text()).toBe('ok');
    await Bun.sleep(15);
    expect(bodyBudgetStats().activeTransfers).toBe(1);
    front.destroyAll();
    queued = 0;
    await Bun.sleep(25);
    expect(bodyBudgetStats().activeTransfers).toBe(0);
    expect(front.diagnostics().transfers).toBe(0);
  } finally {
    await front.close();
    await close(inner);
  }
});
