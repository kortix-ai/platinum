import net, { type Socket, type Server } from 'node:net';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Transform } from 'node:stream';
import { registerTransportFrontOwner, unregisterTransportFrontOwner } from './transportFrontContext';

const DEFAULT_HEADER_BYTES = 64 * 1024;
const DEFAULT_PENDING = 64;
const DEFAULT_CONNECTIONS = 256;
const DEFAULT_TRANSFERS = 32;
const DEFAULT_TRANSFER_DEADLINE_MS = 120_000;
const DEFAULT_DRAIN_POLL_MS = 50;
const MAX_INITIAL_BODY_BYTES = 8 * 1024 * 1024;

type KernelProbe = (socket: Socket) => number | null;

export type TransportFrontOptions = {
  port: number;
  innerPort: number;
  host?: string;
  maxHeaderBytes?: number;
  maxPending?: number;
  maxConnections?: number;
  maxTransfers?: number;
  transferDeadlineMs?: number;
  drainPollMs?: number;
  kernelProbe?: KernelProbe;
};

export type TransportFrontDiagnostics = {
  connections: number;
  pending: number;
  transfers: number;
  kernelQueuedTransfers: number;
  kernelQueuedBytes: number;
  kernelProbeFailures: number;
  refused: number;
};

export type TransportFront = {
  server: Server;
  port: number;
  stopAccepting(): void;
  destroyAll(): void;
  close(): Promise<void>;
  diagnostics(): TransportFrontDiagnostics;
};

type RequestHead = { method: string; target: string; host: string; upgrade: boolean; noBody: boolean; rebuilt: Buffer };

const portHex = (port: number) => port.toString(16).padStart(4, '0').toUpperCase();

type KernelTuple = { keys: string[] };

const procIPv4 = (ip: string) => ip.split('.').map(Number).reverse().map((part) => part.toString(16).padStart(2, '0')).join('').toUpperCase();
function procIPv6(ip: string): string | null {
  const source = ip.replace(/^\[|\]$/g, '').toLowerCase();
  const v4At = source.lastIndexOf(':');
  const hasV4 = source.includes('.') && v4At >= 0;
  const tail = hasV4 ? source.slice(v4At + 1) : '';
  const v4 = hasV4 && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail) ? tail.split('.').map(Number) : null;
  if (hasV4 && (!v4 || v4.some((part) => part < 0 || part > 255))) return null;
  const prefix = hasV4 ? source.slice(0, v4At) : source;
  const [left, right] = prefix.split('::');
  if (prefix.split('::').length > 2) return null;
  const leftGroups = left ? left.split(':') : [];
  const rightGroups = right ? right.split(':') : [];
  const targetGroups = hasV4 ? 6 : 8;
  if (leftGroups.length + rightGroups.length > targetGroups) return null;
  const groups = [...leftGroups, ...Array(Math.max(0, targetGroups - leftGroups.length - rightGroups.length)).fill('0'), ...rightGroups];
  if (groups.length !== targetGroups || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  const bytes = Buffer.alloc(16);
  groups.forEach((group, index) => bytes.writeUInt16BE(Number.parseInt(group, 16), index * 2));
  if (v4) Buffer.from(v4).copy(bytes, 12);
  const proc = Buffer.alloc(16);
  for (let offset = 0; offset < 16; offset += 4) bytes.subarray(offset, offset + 4).reverse().copy(proc, offset);
  return proc.toString('hex').toUpperCase();
}
function endpointKeys(ip: string | undefined, port: number | undefined): string[] {
  if (!ip || !port) return [];
  const plain = ip.replace(/^::ffff:/i, '');
  const address = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(plain) ? procIPv4(plain) : procIPv6(ip);
  return address ? [`${address}:${portHex(port)}`] : [];
}
function kernelTuple(socket: Socket): KernelTuple {
  const local = endpointKeys(socket.localAddress, socket.localPort);
  const remote = endpointKeys(socket.remoteAddress, socket.remotePort);
  return { keys: local.flatMap((l) => remote.map((r) => `${l}>${r}`)) };
}
function reverseKernelTuple(socket: Socket): KernelTuple {
  const local = endpointKeys(socket.localAddress, socket.localPort);
  const remote = endpointKeys(socket.remoteAddress, socket.remotePort);
  return { keys: remote.flatMap((r) => local.map((l) => `${r}>${l}`)) };
}
function linuxSocketQueues(): Map<string, number> | null {
  if (process.platform !== 'linux') return null;
  const queues = new Map<string, number>();
  try {
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
      const lines = readFileSync(file, 'utf8').trim().split('\n');
      if (!lines.length) return null;
      for (const line of lines.slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 5 || !fields[1] || !fields[2]) return null;
        const tx = Number.parseInt(fields[4].split(':')[0] ?? '', 16);
        if (!Number.isFinite(tx)) return null;
        queues.set(`${fields[1]}>${fields[2]}`, tx);
      }
    }
    return queues;
  } catch {
    return null;
  }
}

/** A one-off diagnostic helper; production ownership polling is batched below. */
export function linuxSocketSendQueue(socket: Socket): number | null {
  const queues = linuxSocketQueues();
  const tuple = kernelTuple(socket);
  if (!queues || !tuple.keys.length) return null;
  for (const key of tuple.keys) if (queues.has(key)) return queues.get(key)!;
  return 0;
}

function response(socket: Socket, status: number, text: string): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${status === 503 ? 'Service Unavailable' : 'Bad Request'}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(text)}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}`);
}
function waitForWritable(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { socket.off('drain', onDrain); socket.off('close', onClose); socket.off('error', onError); };
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(new Error('inner socket closed before drain')); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    socket.once('drain', onDrain); socket.once('close', onClose); socket.once('error', onError);
  });
}

function closeAfterFirstResponse(allowUpgrade: boolean, maxHeaderBytes: number): Transform {
  let buffered = Buffer.alloc(0);
  let passthrough = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        if (passthrough) { callback(null, chunk); return; }
        buffered = buffered.byteLength ? Buffer.concat([buffered, chunk]) : Buffer.from(chunk);
        while (!passthrough) {
          const end = buffered.indexOf('\r\n\r\n');
          if (end < 0) {
            if (buffered.byteLength > maxHeaderBytes) throw new Error('backend response headers too large');
            callback();
            return;
          }
          if (end + 4 > maxHeaderBytes) throw new Error('backend response headers too large');
          const rawHead = buffered.subarray(0, end + 4);
          const rest = buffered.subarray(end + 4);
          const lines = rawHead.toString('latin1').slice(0, -4).split('\r\n');
          const statusLine = lines.shift() ?? '';
          const match = /^HTTP\/1\.[01] (\d{3})\b/.exec(statusLine);
          if (!match) throw new Error('malformed backend response headers');
          const status = Number.parseInt(match[1]!, 10);
          if (status >= 100 && status < 200 && status !== 101) {
            this.push(rawHead);
            buffered = Buffer.from(rest);
            continue;
          }
          if (status === 101) {
            if (!allowUpgrade) throw new Error('unexpected backend protocol upgrade');
            this.push(buffered);
          } else {
            const headers = lines.filter((line) => !/^connection\s*:/i.test(line));
            this.push(Buffer.from(`${statusLine}\r\n${headers.join('\r\n')}\r\nConnection: close\r\n\r\n`, 'latin1'));
            this.push(rest);
          }
          buffered = Buffer.alloc(0);
          passthrough = true;
        }
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
    flush(callback) {
      callback(buffered.byteLength ? new Error('backend closed before response headers completed') : undefined);
    },
  });
}

function parseHead(header: Buffer, peerIP: string, ownerId: string): RequestHead | null {
  const text = header.toString('latin1');
  const lines = text.slice(0, -4).split('\r\n');
  const first = /^([A-Z]+) ([^\s]+) HTTP\/1\.[01]$/.exec(lines.shift() ?? '');
  if (!first) return null;
  let host = '';
  let upgrade = false;
  let contentLength: string | null = null;
  let transferEncoding = false;
  const forwarded: string[] = [];
  for (const line of lines) {
    const separator = line.indexOf(':');
    if (separator <= 0) return null;
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1).trim();
    const lower = key.toLowerCase();
    if (lower === 'host') host = value;
    if (lower === 'upgrade' && value.toLowerCase() === 'websocket') upgrade = true;
    if (lower === 'content-length') {
      if (!/^\d+$/.test(value) || (contentLength !== null && contentLength !== value)) return null;
      contentLength = value;
    }
    if (lower === 'transfer-encoding') {
      if (value.toLowerCase() !== 'chunked') return null;
      transferEncoding = true;
    }
    if (lower === 'x-pt-peer-ip' || lower === 'x-pt-transport-front' || lower === 'x-pt-transport-front-id' || lower === 'connection') continue;
    forwarded.push(`${key}: ${value}`);
  }
  if (!host || (contentLength !== null && transferEncoding)) return null;
  const noBody = !upgrade && (first[1] === 'GET' || first[1] === 'HEAD');
  // GET/HEAD bodies have no supported API contract. Rejecting them makes an
  // immediately pipelined second request unambiguous before any bytes reach
  // the backend; all upload routes retain their raw streaming body path.
  if (noBody && (transferEncoding || (contentLength !== null && contentLength !== '0'))) return null;
  // One parsed request per non-WebSocket socket. This prevents a later
  // unclassified request from bypassing transfer admission.
  forwarded.push(`x-pt-peer-ip: ${peerIP}`);
  forwarded.push('x-pt-transport-front: 1');
  forwarded.push(`x-pt-transport-front-id: ${ownerId}`);
  forwarded.push(upgrade ? 'Connection: Upgrade' : 'Connection: close');
  return { method: first[1]!, target: first[2]!, host, upgrade, noBody, rebuilt: Buffer.from(`${first[0]}\r\n${forwarded.join('\r\n')}\r\n\r\n`, 'latin1') };
}

export async function startTransportFront(options: TransportFrontOptions): Promise<TransportFront> {
  const maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_HEADER_BYTES;
  const maxPending = options.maxPending ?? DEFAULT_PENDING;
  const maxConnections = options.maxConnections ?? DEFAULT_CONNECTIONS;
  const maxTransfers = options.maxTransfers ?? DEFAULT_TRANSFERS;
  const transferDeadlineMs = options.transferDeadlineMs ?? DEFAULT_TRANSFER_DEADLINE_MS;
  const drainPollMs = options.drainPollMs ?? DEFAULT_DRAIN_POLL_MS;
  let connections = 0;
  let pending = 0;
  let transfers = 0;
  let kernelQueuedTransfers = 0;
  let kernelQueuedBytes = 0;
  let kernelProbeFailures = 0;
  let refused = 0;
  const kernelWaiters = new Map<symbol, { tuples: KernelTuple[]; release: () => void; setQueued: (bytes: number) => void }>();
  const progressWatchers = new Map<symbol, { tuples: () => KernelTuple[]; observe: (bytes: number | null) => void }>();
  let monitorTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleKernelMonitor = () => {
    if (monitorTimer || (!kernelWaiters.size && !progressWatchers.size)) return;
    monitorTimer = setTimeout(() => {
      monitorTimer = undefined;
      const queues = linuxSocketQueues();
      if (!queues) {
        kernelProbeFailures++;
        for (const watcher of progressWatchers.values()) watcher.observe(null);
      } else {
        for (const [key, waiter] of [...kernelWaiters]) {
          const values = waiter.tuples.flatMap((tuple) => tuple.keys.map((tupleKey) => queues.get(tupleKey)).filter((value): value is number => value !== undefined));
          if (!values.length || values.every((value) => value === 0)) {
            kernelWaiters.delete(key);
            waiter.release();
          } else waiter.setQueued(values.reduce((total, value) => total + value, 0));
        }
        for (const watcher of progressWatchers.values()) {
          const values = watcher.tuples().flatMap((tuple) => tuple.keys.map((tupleKey) => queues.get(tupleKey)).filter((value): value is number => value !== undefined));
          watcher.observe(values.reduce((total, value) => total + value, 0));
        }
      }
      scheduleKernelMonitor();
    }, drainPollMs);
    monitorTimer.unref();
  };
  const sockets = new Set<Socket>();
  const server = net.createServer({ pauseOnConnect: true }, (outer) => {
    sockets.add(outer);
    connections++;
    const ownerId = randomBytes(24).toString('base64url');
    // Capture endpoint identity while Node still owns the wrappers. After close
    // it may erase addresses even though Linux retains the TCP send tail.
    const outerTuple = kernelTuple(outer);
    let innerTuple: KernelTuple | undefined;
    let innerResponseTuple: KernelTuple | undefined;
    let inner: Socket | null = null;
    let header = Buffer.alloc(0);
    let parsed = false;
    let leaseGranted = false;
    const appReleases: Array<() => void> = [];
    let outerClosed = false;
    let innerClosed = false;
    let released = false;
    let pendingCounted = false;
    let kernelQueued = false;
    let queuedBytes = 0;
    let waiterKey: symbol | null = null;
    let headerTimer: ReturnType<typeof setTimeout> | undefined;
    let progressTimer: ReturnType<typeof setTimeout> | undefined;
    let progressKey: symbol | null = null;
    let lastProgressAt = Date.now();
    let lastQueuedBytes: number | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;

    const releaseTransfer = () => {
      if (released) return;
      released = true;
      if (leaseGranted) {
        transfers--;
        if (kernelQueued) { kernelQueuedTransfers--; kernelQueuedBytes -= queuedBytes; }
      }
      if (waiterKey) kernelWaiters.delete(waiterKey);
      if (progressTimer) clearTimeout(progressTimer);
      if (progressKey) progressWatchers.delete(progressKey);
      if (drainTimer) clearTimeout(drainTimer);
      unregisterTransportFrontOwner(ownerId);
      for (const release of appReleases.splice(0)) release();
    };
    const waitForKernelDrain = () => {
      if (!leaseGranted || released || !appReleases.length) return;
      if (options.kernelProbe) {
        const queued = options.kernelProbe(outer);
        if (queued === null) { kernelProbeFailures++; return; }
        if (queued <= 0) { releaseTransfer(); return; }
        if (!kernelQueued) { kernelQueued = true; kernelQueuedTransfers++; }
        kernelQueuedBytes += queued - queuedBytes;
        queuedBytes = queued;
        drainTimer = setTimeout(waitForKernelDrain, drainPollMs);
        drainTimer.unref();
        return;
      }
      if (process.platform !== 'linux') { releaseTransfer(); return; }
      const tuples = [outerTuple, ...(innerTuple ? [innerTuple] : []), ...(innerResponseTuple ? [innerResponseTuple] : [])];
      if (tuples.some((tuple) => !tuple.keys.length)) { kernelProbeFailures++; return; }
      if (waiterKey) return;
      waiterKey = Symbol('kernel-transfer');
      kernelWaiters.set(waiterKey, {
        tuples,
        release: releaseTransfer,
        setQueued: (bytes) => {
          if (!kernelQueued) { kernelQueued = true; kernelQueuedTransfers++; }
          kernelQueuedBytes += bytes - queuedBytes;
          queuedBytes = bytes;
        },
      });
      scheduleKernelMonitor();
    };
    const expireStalledTransfer = () => {
      // resetAndDestroy is the Linux-proven ownership cut: FIN/close can leave
      // a kernel send tail after Node marks the wrapper destroyed.
      try { if (!outer.destroyed) outer.resetAndDestroy(); } catch {}
      try { if (inner && !inner.destroyed) inner.resetAndDestroy(); } catch {}
      // Close handlers establish both application legs before ownership
      // polling can release; a reset call itself is not that boundary.
      maybeRelease();
    };
    const observeTransferProgress = (queued: number | null) => {
      if (released) return;
      const now = Date.now();
      // Only bytes proven to have left an owned kernel send queue renew the
      // idle window. Enqueueing more bytes can only hold or grow this value.
      if (queued !== null) {
        if (queued === 0 || (lastQueuedBytes !== null && queued < lastQueuedBytes)) lastProgressAt = now;
        lastQueuedBytes = queued;
      }
      if (now - lastProgressAt >= transferDeadlineMs) expireStalledTransfer();
    };
    const watchTransferProgress = () => {
      lastProgressAt = Date.now();
      if (options.kernelProbe) {
        const poll = () => {
          if (released || (outerClosed && innerClosed)) return;
          const queued = options.kernelProbe!(outer);
          if (queued === null) kernelProbeFailures++;
          observeTransferProgress(queued);
          if (!released && !(outerClosed && innerClosed)) {
            progressTimer = setTimeout(poll, drainPollMs);
            progressTimer.unref();
          }
        };
        progressTimer = setTimeout(poll, drainPollMs);
        progressTimer.unref();
        return;
      }
      progressKey = Symbol('kernel-progress');
      progressWatchers.set(progressKey, {
        tuples: () => [outerTuple, ...(innerTuple ? [innerTuple] : []), ...(innerResponseTuple ? [innerResponseTuple] : [])],
        observe: observeTransferProgress,
      });
      scheduleKernelMonitor();
    };
    const maybeRelease = () => {
      // The direct bridge calls settle only after application/native source
      // completion. Linux then owns any remaining tail, tracked for both the
      // public socket and the loopback Bun socket before the shared lease drops.
      if (!leaseGranted) {
        if (outerClosed && (innerClosed || !inner)) { unregisterTransportFrontOwner(ownerId); }
        return;
      }
      // A momentary empty send queue is not completion: Bun/Node may produce
      // later bytes. Only begin final kernel ownership polling after the direct
      // stream settled and both socket wrappers closed their application legs.
      if (!appReleases.length || !outerClosed || !innerClosed) return;
      if (progressTimer) { clearTimeout(progressTimer); progressTimer = undefined; }
      if (progressKey) { progressWatchers.delete(progressKey); progressKey = null; }
      waitForKernelDrain();
    };
    const close = () => {
      if (headerTimer) clearTimeout(headerTimer);
      if (pendingCounted) { pending--; pendingCounted = false; }
      sockets.delete(outer);
      connections--;
      outerClosed = true;
      inner?.destroy();
      maybeRelease();
    };
    const owner = {
      markBodyTransfer: () => {
        if (leaseGranted) return true;
        if (transfers >= maxTransfers) { refused++; return false; }
        leaseGranted = true;
        transfers++;
        watchTransferProgress();
        return true;
      },
      settleBodyTransfer: (release: () => void) => {
        // A producer's cancellation cleanup can run after another response
        // branch already released this owner. Do not strand that later budget
        // callback merely because the kernel-drain boundary has passed.
        if (released) { release(); return; }
        appReleases.push(release);
        maybeRelease();
      },
    };
    registerTransportFrontOwner(ownerId, owner);
    outer.once('close', close);
    outer.on('error', () => undefined);

    if (connections > maxConnections || pending >= maxPending) {
      refused++;
      response(outer, 503, 'transport overloaded');
      outer.resume();
      return;
    }
    pending++;
    pendingCounted = true;
    headerTimer = setTimeout(() => {
      parsed = true;
      if (pendingCounted) { pending--; pendingCounted = false; }
      refused++;
      response(outer, 400, 'request headers timed out');
    }, 10_000);
    headerTimer.unref();

    outer.on('data', (chunk: Buffer) => {
      if (parsed) return;
      const candidate = header.byteLength + chunk.byteLength;
      const delimiterAt = chunk.indexOf('\r\n\r\n');
      if (candidate > maxHeaderBytes && delimiterAt < 0) {
        parsed = true;
        if (pendingCounted) { pending--; pendingCounted = false; }
        refused++;
        response(outer, 400, 'request headers too large');
        return;
      }
      const combined = header.byteLength ? Buffer.concat([header, chunk]) : chunk;
      const end = combined.indexOf('\r\n\r\n');
      if (end < 0) {
        if (combined.byteLength > maxHeaderBytes) {
          parsed = true;
          if (pendingCounted) { pending--; pendingCounted = false; }
          refused++;
          response(outer, 400, 'request headers too large');
          return;
        }
        header = Buffer.from(combined);
        return;
      }
      if (end + 4 > maxHeaderBytes) {
        parsed = true;
        if (pendingCounted) { pending--; pendingCounted = false; }
        refused++;
        response(outer, 400, 'request headers too large');
        return;
      }
      const head = parseHead(combined.subarray(0, end + 4), outer.remoteAddress ?? '', ownerId);
      const rest = combined.subarray(end + 4);
      if (!head || rest.byteLength > MAX_INITIAL_BODY_BYTES || (head.noBody && rest.byteLength)) {
        parsed = true;
        if (pendingCounted) { pending--; pendingCounted = false; }
        refused++;
        response(outer, 400, 'malformed request headers');
        return;
      }
      parsed = true;
      outer.pause();
      if (pendingCounted) { pending--; pendingCounted = false; }
      if (headerTimer) clearTimeout(headerTimer);
      inner = net.connect({ host: '127.0.0.1', port: options.innerPort });
      inner.once('close', () => { innerClosed = true; maybeRelease(); });
      inner.on('error', () => {
        if (!outer.destroyed) response(outer, 502, 'control plane backend unavailable');
      });
      inner.once('connect', () => {
        innerTuple = kernelTuple(inner!);
        // The socket we own is front -> Bun. Bun's response queue is the
        // reverse entry in /proc/net/tcp and must be included before release.
        innerResponseTuple = reverseKernelTuple(inner!);
        void (async () => {
          let initialHead: Uint8Array | undefined = head.rebuilt;
          let initialRest: Uint8Array | undefined = rest;
          try {
            // The parser may have coalesced the first body bytes with headers.
            // Do not synchronously copy that tail into a second unbounded Node
            // write queue before resuming the client socket.
            for (const bytes of [initialHead, initialRest]) {
              if (!bytes) continue;
              for (let offset = 0; offset < bytes.byteLength;) {
                const endAt = Math.min(bytes.byteLength, offset + 64 * 1024);
                if (!inner!.write(bytes.subarray(offset, endAt))) await waitForWritable(inner!);
                offset = endAt;
              }
            }
            initialHead = undefined; initialRest = undefined;
            let responseToOuter: Transform | null = null;
            if (head.upgrade) {
              // A rejected WebSocket upgrade is an ordinary HTTP response. The
              // client may otherwise reuse this raw-tunnel socket and send a
              // second request without a newly injected owner id. Preserve a
              // real 101 tunnel, but close after the first non-101 response.
              let responseHead = Buffer.alloc(0);
              let remaining: number | null = null;
              let chunked = false;
              let closeDelimited = false;
              let chunkBuffer = Buffer.alloc(0);
              let chunkRemaining: number | null = null;
              let chunkNeedsCrlf = false;
              let readingTrailers = false;
              let closing = false;
              const finishRejectedUpgrade = () => {
                if (closing) return;
                closing = true;
                inner!.off('data', closeRejectedUpgrade);
                // This listener runs before pipe()'s listener. Defer the close
                // so the final body bytes from this same data event are first
                // forwarded to the client.
                setImmediate(() => {
                  if (responseToOuter) {
                    try { inner?.unpipe(responseToOuter); } catch {}
                    try { responseToOuter.end(); } catch {}
                  }
                  try { inner?.destroy(); } catch {}
                });
              };
              const scanChunked = (bytes: Buffer) => {
                chunkBuffer = chunkBuffer.byteLength ? Buffer.concat([chunkBuffer, bytes]) : Buffer.from(bytes);
                while (chunkBuffer.byteLength) {
                  if (readingTrailers) {
                    if (chunkBuffer.subarray(0, 2).equals(Buffer.from('\r\n'))) return finishRejectedUpgrade();
                    const trailerEnd = chunkBuffer.indexOf('\r\n\r\n');
                    if (trailerEnd >= 0) return finishRejectedUpgrade();
                    if (chunkBuffer.byteLength > maxHeaderBytes) return finishRejectedUpgrade();
                    return;
                  }
                  if (chunkNeedsCrlf) {
                    if (chunkBuffer.byteLength < 2) return;
                    if (!chunkBuffer.subarray(0, 2).equals(Buffer.from('\r\n'))) return finishRejectedUpgrade();
                    chunkBuffer = chunkBuffer.subarray(2);
                    chunkNeedsCrlf = false;
                    chunkRemaining = null;
                    continue;
                  }
                  if (chunkRemaining === null) {
                    const lineEnd = chunkBuffer.indexOf('\r\n');
                    if (lineEnd < 0) { if (chunkBuffer.byteLength > 128) finishRejectedUpgrade(); return; }
                    const size = Number.parseInt(chunkBuffer.subarray(0, lineEnd).toString('latin1').split(';', 1)[0]!, 16);
                    if (!Number.isFinite(size) || size < 0) return finishRejectedUpgrade();
                    chunkBuffer = chunkBuffer.subarray(lineEnd + 2);
                    if (size === 0) { readingTrailers = true; continue; }
                    chunkRemaining = size;
                  }
                  const consumed = Math.min(chunkRemaining, chunkBuffer.byteLength);
                  chunkBuffer = chunkBuffer.subarray(consumed);
                  chunkRemaining -= consumed;
                  if (chunkRemaining > 0) return;
                  chunkNeedsCrlf = true;
                }
              };
              const closeRejectedUpgrade = (chunk: Buffer) => {
                if (remaining !== null) {
                  remaining -= chunk.byteLength;
                  if (remaining <= 0) finishRejectedUpgrade();
                  return;
                }
                if (chunked) { scanChunked(chunk); return; }
                if (closeDelimited) return;
                if (responseHead.byteLength > maxHeaderBytes) return finishRejectedUpgrade();
                responseHead = Buffer.concat([responseHead, chunk]);
                const end = responseHead.indexOf('\r\n\r\n');
                if (end < 0) return;
                const responseHeaders = responseHead.subarray(0, end).toString('latin1');
                if (/^HTTP\/1\.[01] 101\b/.test(responseHeaders)) { inner!.off('data', closeRejectedUpgrade); return; }
                // Stop accepting a second request immediately. The response
                // leg remains open until its complete framed body arrives.
                outer.unpipe(inner!);
                outer.pause();
                const body = responseHead.subarray(end + 4);
                responseHead = Buffer.alloc(0);
                const length = /\r\ncontent-length:\s*(\d+)\s*(?:\r\n|$)/i.exec(`\r\n${responseHeaders}`)?.[1];
                if (length !== undefined) {
                  remaining = Number.parseInt(length, 10) - body.byteLength;
                  if (remaining <= 0) finishRejectedUpgrade();
                  return;
                }
                chunked = /\r\ntransfer-encoding:\s*chunked\s*(?:\r\n|$)/i.test(`\r\n${responseHeaders}`);
                if (chunked) scanChunked(body);
                else if (/^HTTP\/1\.[01] (?:1\d\d|204|304)\b/.test(responseHeaders)) finishRejectedUpgrade();
                else {
                  closeDelimited = true;
                  inner!.off('data', closeRejectedUpgrade);
                }
              };
              inner!.on('data', closeRejectedUpgrade);
            }
            responseToOuter = closeAfterFirstResponse(head.upgrade, maxHeaderBytes);
            responseToOuter.on('error', () => {
              try { inner?.resetAndDestroy(); } catch {}
              try { outer.resetAndDestroy(); } catch {}
            });
            outer.once('close', () => responseToOuter?.destroy());
            outer.pipe(inner!);
            inner!.pipe(responseToOuter).pipe(outer);
            outer.resume();
          } catch {
            initialHead = undefined; initialRest = undefined;
            try { inner?.destroy(); } catch {}
            try { outer.resetAndDestroy(); } catch {}
          }
        })();
      });
    });
    outer.resume();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port: options.port, host: options.host ?? '0.0.0.0', reusePort: true }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('transport front did not bind a TCP port');
  return {
    server,
    port: address.port,
    stopAccepting: () => { server.close(); },
    destroyAll: () => { for (const socket of sockets) { try { socket.resetAndDestroy(); } catch { try { socket.destroy(); } catch {} } } },
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
    diagnostics: () => ({ connections, pending, transfers, kernelQueuedTransfers, kernelQueuedBytes, kernelProbeFailures, refused }),
  };
}
