// Run in its own process by rawHttpForward.idle.test.ts. forwardViaRawSocket
// behind a Bun.serve with a short idleTimeout, wired as server.ts wires it:
// `curl --limit-rate` readers with and without the idle control, and a raw
// client that stops reading. Prints one JSON line.
import net from 'node:net';
import { forwardViaRawSocket, suspendServerIdleTimeout, type EdgeIdleControl } from './rawHttpForward';
import { acquireEdgeTransport, edgeTransportDiagnostics } from './transportAdmission';

const MiB = 1024 * 1024;
const IDLE_S = 4;
const SLOW_BYTES = 4 * MiB;
const STALL_BYTES = 64 * MiB;
const RATE = '120k';
const CLIENT_STALL_MS = 8_000;
// This download needs ~34.2 s at RATE. Bun may not pull again until buffered
// bytes drain, so only the deliberately stalled route gets the accelerated
// 8 s deadline; the healthy reader's bound must cover its entire download.
const HEALTHY_CLIENT_STALL_MS = 40_000;
// Re-armed once a body settles. The upstream finishes long before a rate-limited
// reader has drained what is buffered (several MiB on macOS loopback), so this
// must cover that drain, as production's 255 s does.
const DRAIN_S = 120;
const enc = (s: string) => new TextEncoder().encode(s);

const guestClosed: Record<string, number> = {};
type Up = { total: number; sent: number; name: string };
const pump = (s: any) => {
  const st = s.data as Up;
  while (st.sent < st.total) {
    const n = Math.min(MiB, st.total - st.sent);
    const wrote = s.write(new Uint8Array(n).fill(st.sent & 0xff));
    if (!(wrote > 0)) return;
    st.sent += wrote;
    if (wrote < n) return;
  }
  s.end();
};
const upstream = Bun.listen<Up>({
  hostname: '127.0.0.1', port: 0,
  socket: {
    data(s, chunk) {
      if (s.data) return;
      const total = Number(/bytes=(\d+)/.exec(Buffer.from(chunk).toString('latin1'))![1]);
      const name = /^GET \/([^? ]+)/.exec(Buffer.from(chunk).toString('latin1'))![1];
      s.data = { total, sent: 0, name };
      // bytes=0: a response that starts and then goes silent.
      if (total === 0) { s.write(enc('HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\npartial')); return; }
      s.write(enc(`HTTP/1.1 200 OK\r\ncontent-length: ${total}\r\n\r\n`));
      pump(s);
    },
    drain(s) { if (s.data) pump(s); },
    close(s) { if (s.data) guestClosed[s.data.name] = (guestClosed[s.data.name] ?? 0) + 1; },
    error() {},
  },
});

const settled: Record<string, number> = {};
const restored: Record<string, number> = {};
const failedRestore: Record<string, boolean> = {};
const releases: Record<string, number> = {};
const aborted: Record<string, number> = {};
const downloadMs: Record<string, number> = {};
const t0 = Date.now();
const proxy = Bun.serve({
  hostname: '127.0.0.1', port: 0, idleTimeout: IDLE_S,
  fetch(req, srv) {
    const url = new URL(req.url);
    const name = url.pathname.slice(1);
    req.signal.addEventListener('abort', () => { aborted[name] = Date.now() - t0; }, { once: true });
    const idle: EdgeIdleControl | undefined = url.searchParams.get('idle') === '1' ? {
      suspend: () => {
        const restore = suspendServerIdleTimeout(srv, req, DRAIN_S);
        return (failed) => { restored[name] = (restored[name] ?? 0) + 1; failedRestore[name] = failed; restore(failed); };
      },
      upstreamIdleMs: IDLE_S * 1000,
      clientStallMs: name === 'exempt' ? HEALTHY_CLIENT_STALL_MS : CLIENT_STALL_MS,
    } : undefined;
    // The process-wide admission, recording when each slot is released.
    const admission = { acquire: (key: string) => { const release = acquireEdgeTransport(key); return () => { settled[key] ??= Date.now() - t0; releases[key] = (releases[key] ?? 0) + 1; release(); }; } };
    return forwardViaRawSocket({
      method: 'GET', hostname: '127.0.0.1', port: upstream.port, pathAndQs: `/${name}?bytes=${url.searchParams.get('bytes')}`,
      headers: new Headers({ host: 'guest' }), body: null, signal: req.signal, sandboxKey: name,
      idle, admission,
    });
  },
});

async function curl(name: string, idle: boolean) {
  const start = Date.now();
  const proc = Bun.spawn(['curl', '-s', '-o', '/dev/null', '--limit-rate', RATE, '-w', '%{size_download}',
    `http://127.0.0.1:${proxy.port}/${name}?bytes=${SLOW_BYTES}&idle=${idle ? 1 : 0}`], { stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(proc.stdout).text();
  const exit = await proc.exited;
  downloadMs[name] = Date.now() - start;
  return { exit, bytes: Number(out.trim()) };
}

async function stalled() {
  const sock = net.createConnection({ host: '127.0.0.1', port: proxy.port! });
  sock.on('error', () => {});
  let closed = false;
  sock.on('close', () => { closed = true; });
  sock.once('data', () => sock.pause());
  sock.write(`GET /stalled?bytes=${STALL_BYTES}&idle=1 HTTP/1.1\r\nHost: x\r\n\r\n`);
  // Past the server idleTimeout (Bun checks on a ~4 s tick), inside the stall limit.
  await Bun.sleep(6_000);
  const at6s = { settled: 'stalled' in settled, activeAdmissions: edgeTransportDiagnostics().active };
  await Bun.sleep(CLIENT_STALL_MS + 8_000);
  const abortedBeforeResume = 'stalled' in aborted;
  sock.resume();
  const resumedAt = Date.now();
  const deadline = resumedAt + 10_000;
  while (!closed && Date.now() < deadline) await Bun.sleep(50);
  sock.destroy();
  return {
    at6s, settledAtMs: settled.stalled ?? null, restored: restored.stalled ?? 0,
    failedRestore: failedRestore.stalled, guestClosed: guestClosed.stalled ?? 0,
    abortedBeforeResume, abortedAtMs: aborted.stalled ?? null,
    clientClosed: closed, closedAfterResumeMs: Date.now() - resumedAt,
  };
}

async function silent() {
  const proc = Bun.spawn(['curl', '-s', '-o', '/dev/null', '-w', '%{size_download}', `http://127.0.0.1:${proxy.port}/silent?bytes=0&idle=1`], { stdout: 'pipe', stderr: 'pipe' });
  const start = Date.now() - t0;
  await new Response(proc.stdout).text();
  return {
    exit: await proc.exited, settledAfterMs: settled.silent != null ? settled.silent - start : null,
    restored: restored.silent ?? 0, failedRestore: failedRestore.silent,
  };
}

const [plain, exempt, stall, quiet] = await Promise.all([curl('plain', false), curl('exempt', true), stalled(), silent()]);
await Bun.sleep(200);
console.log(JSON.stringify({
  bun: Bun.version, total: SLOW_BYTES, plain, exempt, stall, quiet,
  exemptSettled: 'exempt' in settled, exemptRestored: restored.exempt ?? 0,
  exemptFailedRestore: failedRestore.exempt, exemptDownloadMs: downloadMs.exempt,
  releases, guestClosed, admissions: edgeTransportDiagnostics().active,
}));
proxy.stop(true);
upstream.stop(true);
process.exit(0);
