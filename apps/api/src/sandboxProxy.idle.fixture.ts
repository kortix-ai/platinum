// Isolated, database-free gateway lifecycle proof using actual upstream and client sockets.
import net from 'node:net';
import { forwardOverTcp, sandboxProxyMeteringDiagnostics } from './sandboxProxy';
import { acquireProxyResponse, proxyAdmissionStats } from './proxyAdmission';
import { suspendServerIdleTimeout } from './responseStream';

const MiB = 1024 * 1024;
const SLOW_BYTES = 2 * MiB;
const block = Buffer.alloc(64 * 1024, 7);
const upstreamClosed: Record<string, number> = {};
const startedAt = performance.now();
const events: Array<{ name: string; event: string; at: number; bytes?: number; failed?: boolean }> = [];
const record = (name: string, event: string, detail = {}) => events.push({ name, event, at: Math.round(performance.now() - startedAt), ...detail });
const upstream = net.createServer((socket) => {
  let name = '';
  socket.on('error', () => {});
  socket.on('close', () => { upstreamClosed[name] = (upstreamClosed[name] ?? 0) + 1; record(name, 'upstream-close', { bytes: socket.bytesWritten }); });
  socket.once('data', (request) => {
    name = request.toString('latin1').split(' ')[1].slice(1);
    record(name, 'upstream-request');
    if (name === 'truncated' || name === 'chunked' || name === 'silent') {
      const framing = name === 'chunked' ? 'transfer-encoding: chunked' : 'content-length: 100';
      socket.write(`HTTP/1.1 200 OK\r\n${framing}\r\nx-pt-edge-served: 1\r\n\r\n${name === 'chunked' ? '7\r\npartial\r\n' : 'partial'}`);
      if (name !== 'silent') setTimeout(() => socket.end(), 100);
      return;
    }
    const total = name === 'slow' ? SLOW_BYTES : 256 * MiB;
    socket.write(`HTTP/1.1 200 OK\r\ncontent-length: ${total}\r\nx-pt-edge-served: 1\r\n\r\n`);
    let sent = 0;
    const pump = () => {
      while (sent < total && !socket.destroyed) {
        sent += block.length;
        if (!socket.write(block)) return;
      }
      if (sent === total) { record(name, 'upstream-end', { bytes: sent }); socket.end(); }
    };
    socket.on('drain', pump);
    pump();
  });
});
await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const address = upstream.address();
if (!address || typeof address === 'string') throw new Error('upstream did not bind');
const settled: Record<string, number> = {};
const restored: Record<string, number> = {};
const proxy = Bun.serve({
  hostname: '127.0.0.1', port: 0, idleTimeout: 2,
  fetch(req, server) {
    const name = new URL(req.url).pathname.slice(1);
    const release = acquireProxyResponse(name);
    req.signal.addEventListener('abort', () => record(name, 'downstream-abort'), { once: true });
    return forwardOverTcp({
      hostname: '127.0.0.1', port: address.port,
      reqBytes: new TextEncoder().encode(`GET /${name} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`),
      reqBodyBytes: null, signal: req.signal,
      onTransferSettled() { record(name, 'settled'); settled[name] = (settled[name] ?? 0) + 1; release(); },
      idle: {
        suspend() {
          const restore = suspendServerIdleTimeout(server, req, 30);
          return (failed: boolean) => { record(name, 'restore', { failed }); restored[name] = (restored[name] ?? 0) + 1; restore(failed); };
        },
        upstreamIdleMs: 1_000,
        // At 256 KiB/s, draining even this complete response takes 8 seconds.
        // Bun pulls in socket-sized batches, not at each curl read; a 1-second
        // stall limit therefore rejects this healthy reader before its next pull.
        // Keep failure deadlines short only on the dedicated failure routes.
        clientStallMs: name === 'slow' ? 10_000 : 1_000,
      },
    });
  },
});
const url = (name: string) => `http://127.0.0.1:${proxy.port}/${name}`;
async function waitFor(predicate: () => boolean, ms: number) {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(20);
}
async function broken(name: string) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10_000);
  let rejected = false;
  try { await (await fetch(url(name), { signal: abort.signal })).arrayBuffer(); }
  catch { rejected = !abort.signal.aborted; }
  finally { clearTimeout(timer); }
  return { rejected, settled: settled[name] ?? 0, restored: restored[name] ?? 0 };
}
async function raw(name: string, abort: boolean) {
  const socket = net.createConnection({ host: '127.0.0.1', port: proxy.port! });
  let closed = false;
  let bytes = 0;
  socket.on('error', () => {});
  socket.on('close', () => { closed = true; });
  socket.on('data', (data) => { bytes += data.length; });
  socket.once('data', () => { if (abort) socket.destroy(); else socket.pause(); });
  socket.write(`GET /${name} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
  await Bun.sleep(300);
  const beforeDeadline = { settled: settled[name] ?? 0, bytes };
  await waitFor(() => name in settled, 4_000);
  // Bun checks request idle timeouts on a coarse tick. Resume only after the
  // failed-response timeout has had time to close a write-blocked downstream.
  if (!abort) await Bun.sleep(5_000);
  socket.resume();
  await waitFor(() => closed, 2_000);
  const result = { beforeDeadline, clientClosed: closed, settled: settled[name] ?? 0, restored: restored[name] ?? 0 };
  socket.destroy();
  return result;
}
async function slow() {
  const proc = Bun.spawn(['curl', '--silent', '--show-error', '--output', '/dev/null', '--limit-rate', '256k', '--max-time', '15', '--write-out', '%{size_download}', url('slow')], { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exit, bytes: Number(stdout), stderr, settled: settled.slow ?? 0, restored: restored.slow ?? 0 };
}
try {
  const [truncated, chunked, silent, stalled, aborted, healthy] = await Promise.all([
    broken('truncated'), broken('chunked'), broken('silent'), raw('stalled', false), raw('aborted', true), slow(),
  ]);
  await Bun.sleep(100);
  console.log(JSON.stringify({ bun: Bun.version, truncated, chunked, silent, stalled, aborted, healthy, slowBytes: SLOW_BYTES, upstreamClosed, events, admission: proxyAdmissionStats(), diagnostics: sandboxProxyMeteringDiagnostics() }));
} finally {
  proxy.stop(true);
  upstream.close();
}
process.exit(0);
