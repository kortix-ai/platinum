// THE EDGE'S WEBSOCKET PROXY, as a module. One client socket (from the control
// plane's proxy, or a browser hitting the preview URL) is paired with one
// upstream socket into the guest; frames flow both ways; the upstream dies with
// the client and the client dies with the upstream. Injected so wsProxy.test.ts
// can prove it against a fake upstream — until 2026-09-05 these handlers were
// inline in Bun.serve() and no test touched them.
export type WsProxyData = {
  upstreamUrl: string;
  upstreamHeaders: Record<string, string>;
  upstream?: WebSocket;
  pendingFromClient: Array<string | Uint8Array | ArrayBuffer | Buffer>;
  pendingBytes: number;
  prepared?: PreparedWsProxy;
};

export type ClientSocket = {
  data: WsProxyData;
  send(data: string | Uint8Array | ArrayBuffer): unknown;
  close(code?: number, reason?: string): unknown;
};

function closeUpstream(upstream: WebSocket, code?: number, reason?: string): void {
  // 1005/1006 are report-only codes and Bun throws when asked to send them.
  // Closing without a frame is the only reliable teardown in that case.
  if (code === undefined || code === 1005 || code === 1006) upstream.close();
  else upstream.close(code, reason ?? '');
}

export type PreparedWsProxy = {
  attach(ws: ClientSocket): void;
  close(code?: number, reason?: string): void;
  /** The client leg drained its send buffer (tcpTunnel.ts resumes its guest). */
  drain?(): void;
};

/**
 * Establish the guest leg before the edge sends HTTP 101 to its client.
 * A refused/failed guest handshake is therefore an ordinary edge 502 rather
 * than a misleading successful upgrade followed by 1011. Guest frames that
 * arrive in the tiny open→upgrade window are bounded and flushed on attach.
 */
export function prepareWsProxy(data: WsProxyData, opts: { pendingBufferBytes: number; log?: (line: string) => void }, signal?: AbortSignal): Promise<PreparedWsProxy> {
  const log = opts.log ?? ((l: string) => console.log(l));
  return new Promise((resolve, reject) => {
    let client: ClientSocket | undefined;
    let settled = false;
    let attached = false;
    let terminal: { code: number; reason: string } | undefined;
    let guestBytes = 0;
    const guestPending: Array<string | Uint8Array> = [];
    let upstream: WebSocket;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      try { upstream?.close(); } catch {}
      reject(error);
    };
    const abort = () => fail(new Error('client aborted before WebSocket acceptance'));
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    try { upstream = new WebSocket(data.upstreamUrl, { headers: data.upstreamHeaders } as any); }
    catch (e: any) { fail(new Error(`guest WebSocket constructor failed: ${e?.message ?? e}`)); return; }
    data.upstream = upstream;
    upstream.binaryType = 'arraybuffer';
    upstream.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      resolve({
        attach(ws) {
          client = ws; attached = true; ws.data.upstream = upstream;
          for (const message of guestPending) { try { ws.send(message); } catch {} }
          guestPending.length = 0; guestBytes = 0;
          if (terminal) try { ws.close(terminal.code, terminal.reason); } catch {}
        },
        close(code, reason) { try { closeUpstream(upstream, code, reason); } catch {} },
      });
    });
    upstream.addEventListener('message', (ev: MessageEvent) => {
      const message = typeof ev.data === 'string' ? ev.data : new Uint8Array(ev.data as ArrayBuffer);
      if (messageBytes(message) > WS_GUEST_MAX_MESSAGE_BYTES) {
        log(`[edge-ws] guest message of ${messageBytes(message)} B > ${WS_GUEST_MAX_MESSAGE_BYTES} — closing`);
        try { upstream.close(1009, 'message too big'); } catch {}
        if (client) try { client.close(1009, 'guest message too big'); } catch {}
        return;
      }
      if (attached && client) { try { client.send(message); } catch {} return; }
      const size = typeof message === 'string' ? message.length : message.byteLength;
      if (guestBytes + size > opts.pendingBufferBytes) {
        log('[edge-ws] guest pre-accept buffer cap reached');
        try { upstream.close(1009, 'edge pre-accept buffer overflow'); } catch {}
        return;
      }
      guestPending.push(message); guestBytes += size;
    });
    upstream.addEventListener('close', (ev: CloseEvent) => {
      if (!settled) { fail(new Error(`guest WebSocket closed before acceptance (${ev.code})`)); return; }
      const c = relayedClose(ev.code, ev.reason, 'upstream closed');
      if (client) {
        try { client.close(c.code, c.reason); } catch {}
      } else terminal = c;
    });
    upstream.addEventListener('error', (ev: any) => {
      if (!settled) fail(new Error(`guest WebSocket error: ${ev?.message ?? 'unknown'}`));
      else if (client) try { client.close(1011, 'upstream error'); } catch {}
      else terminal = { code: 1011, reason: 'upstream error' };
    });
  });
}

/**
 * What a proxy sends the client when its upstream closed with `code`.
 *
 * Not every code a socket can REPORT can be SENT — and, measured 2026-09-05,
 * not every code that can be sent survives a Bun hop:
 *   1005 (no status) / 1006 (abnormal): may not be carried by a frame (RFC
 *        6455 §7.4.1); Bun relays them as a plain 1000 with an empty reason.
 *   1001 (going away): sendable, but a Bun server's close(1001, r) arrives at
 *        the client as 1000 with reason r. celld closes a Durable Object's
 *        sockets with 1001 when the object goes away — measured on dev — so a
 *        guest eviction reached clients as a polite 1000 and nobody reconnected.
 * Relayed as codes that DO survive (wsProxy.test.ts proves each through a real
 * Bun server→client hop): 1006 → 1011, 1005 → 1011, 1001 → 1012 (service
 * restart: the guest is going away, come back), each naming the original.
 */
export function relayedClose(code: number | undefined, reason: string | undefined, fallbackReason: string): { code: number; reason: string } {
  if (code === 1006) return { code: 1011, reason: `upstream connection lost (1006${reason ? ': ' + reason : ''})` };
  if (code === 1005 || !code) return { code: 1011, reason: 'upstream closed without a status (1005)' };
  if (code === 1001) return { code: 1012, reason: `upstream going away (1001${reason ? ': ' + reason : ''})` };
  return { code, reason: reason || fallbackReason };
}

/** Client→guest bytes the edge holds for a guest that is not reading (PT_EDGE_WS_MAX_BUFFERED_BYTES). */
/**
 * The largest single guest→client message the edge relays (PT_EDGE_WS_MAX_MESSAGE_BYTES).
 * Bun's WebSocket client has no message-size limit and Bun.serve's send() queues the
 * first oversized message whole, so one multi-GiB guest message was assembled here and
 * again on the control plane (MemoryMax 7G). The other direction already stops at
 * Bun.serve's 16 MiB maxPayloadLength.
 */
export const WS_GUEST_MAX_MESSAGE_BYTES = Number.parseInt(process.env.PT_EDGE_WS_MAX_MESSAGE_BYTES ?? '') || 16 * 1024 * 1024;
const messageBytes = (m: string | Uint8Array) => typeof m === 'string' ? m.length : m.byteLength;

export const WS_UPSTREAM_MAX_BUFFERED_BYTES = Number.parseInt(process.env.PT_EDGE_WS_MAX_BUFFERED_BYTES ?? '') || 32 * 1024 * 1024;

export function makeWsProxyHandlers(opts: { pendingBufferBytes: number; log?: (line: string) => void }) {
  const log = opts.log ?? ((l: string) => console.log(l));
  return {
    open(ws: ClientSocket) {
      const data = ws.data;
      if (data.prepared) {
        data.prepared.attach(ws);
        return;
      }
      log(`[edge-ws] open → ${data.upstreamUrl}`);
      let upstream: WebSocket;
      try {
        upstream = new WebSocket(data.upstreamUrl, { headers: data.upstreamHeaders } as any);
      } catch (e: any) {
        log(`[edge-ws] upstream ctor failed: ${e?.message ?? e}`);
        try { ws.close(1011, 'upstream unavailable'); } catch {}
        return;
      }
      data.upstream = upstream;
      upstream.binaryType = 'arraybuffer';
      upstream.addEventListener('open', () => {
        // Frames the client sent before the upstream was ready, in order.
        for (const m of data.pendingFromClient) {
          try { upstream.send(m as any); }
          catch (e: any) { log(`[edge-ws] drain err: ${e.message}`); }
        }
        data.pendingFromClient = [];
        data.pendingBytes = 0;
      });
      upstream.addEventListener('message', (ev: MessageEvent) => {
        const size = typeof ev.data === 'string' ? ev.data.length : (ev.data as ArrayBuffer).byteLength;
        if (size > WS_GUEST_MAX_MESSAGE_BYTES) {
          log(`[edge-ws] guest message of ${size} B > ${WS_GUEST_MAX_MESSAGE_BYTES} — closing`);
          try { ws.close(1009, 'guest message too big'); } catch {}
          try { upstream.close(1009, 'message too big'); } catch {}
          return;
        }
        try {
          if (typeof ev.data === 'string') ws.send(ev.data);
          else ws.send(new Uint8Array(ev.data as ArrayBuffer));
        } catch (e: any) { log(`[edge-ws] client send err: ${e.message}`); }
      });
      upstream.addEventListener('close', (ev: CloseEvent) => {
        // The guest's close reaches the client with ITS code, so a client can
        // tell a normal close from a restart from a policy close — except the
        // codes no frame may carry, which relayedClose() makes explicit.
        const c = relayedClose(ev.code, ev.reason, 'upstream closed');
        log(`[edge-ws] upstream closed ${ev.code} ${ev.reason} → client ${c.code}`);
        try { ws.close(c.code, c.reason); } catch {}
      });
      upstream.addEventListener('error', (ev: any) => {
        log(`[edge-ws] upstream err: ${ev?.message ?? 'unknown'}`);
        try { ws.close(1011, 'upstream error'); } catch {}
      });
    },
    message(ws: ClientSocket, message: string | Buffer | Uint8Array | ArrayBuffer) {
      const u = ws.data.upstream;
      if (u && u.readyState === WebSocket.OPEN) {
        // The guest leg buffers whatever the guest has not read yet, without
        // limit: a client streaming frames at a guest that reads slowly (or not
        // at all) grew the edge by the client's send rate until the edge was
        // OOM-killed with every preview on the host. Past the cap both legs
        // close, as the TCP tunnel's MAX_QUEUED does.
        if (u.bufferedAmount > WS_UPSTREAM_MAX_BUFFERED_BYTES) {
          log(`[edge-ws] guest is ${u.bufferedAmount} B behind (> ${WS_UPSTREAM_MAX_BUFFERED_BYTES}) — closing`);
          try { ws.close(1009, 'guest not reading'); } catch {}
          try { u.close(1001, 'client backlog'); } catch {}
          return;
        }
        try { u.send(message as any); }
        catch (e: any) { log(`[edge-ws] upstream send err: ${e.message}`); }
        return;
      }
      const size = typeof message === 'string' ? new TextEncoder().encode(message).byteLength : (message as any).byteLength;
      if (ws.data.pendingBytes + size > opts.pendingBufferBytes) {
        // A client that floods before the upstream exists is closed, not buffered
        // without bound — and its half-made upstream goes with it.
        log(`[edge-ws] pre-open buffer cap reached (${ws.data.pendingBytes} + ${size} > ${opts.pendingBufferBytes}) — closing`);
        try { ws.close(1009, 'pre-open buffer overflow'); } catch {}
        try { u?.close(); } catch {}
        return;
      }
      ws.data.pendingFromClient.push(message);
      ws.data.pendingBytes += size;
    },
    drain(ws: ClientSocket) { ws.data.prepared?.drain?.(); },
    close(ws: ClientSocket, code?: number, reason?: string) {
      // The upstream dies with the client — whether it is open or still
      // connecting. An upstream that outlived its client would be one guest
      // socket per reconnect, and a control-plane swap makes every client
      // reconnect at once.
      if (ws.data.prepared) {
        ws.data.prepared.close(code, reason);
        return;
      }
      const u = ws.data.upstream;
      if (u && u.readyState <= WebSocket.OPEN) {
        try { closeUpstream(u, code, reason || 'client closed'); } catch {}
      }
      log(`[edge-ws] close ${code} ${reason}`);
    },
  };
}
