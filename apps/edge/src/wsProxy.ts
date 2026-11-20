// THE EDGE'S WEBSOCKET PROXY, as a module. One client socket (from the control
// plane's proxy, or a browser hitting the preview URL) is paired with one
// upstream socket into the guest; frames flow both ways; the upstream dies with
// the client and the client dies with the upstream. Injected so wsProxy.test.ts
// can prove it against a fake upstream — until 2026-09-05 these handlers were
// inline in Bun.serve() and no test touched them.
//
// The guest leg is guestWebSocket.ts (a raw socket speaking RFC 6455), not
// Bun's WebSocket client: that client inflated and assembled whatever the guest
// sent before the edge could look at it. guestWebSocket.ts says what it cost.
import { prepareGuestWebSocket, PREVIEW_WS_MAX_MESSAGE_BYTES, type PreparedGuestWebSocket } from './guestWebSocket';
import { edgeWsBudget, type WsBudget } from './wsBudget';

export type WsProxyData = {
  upstreamUrl: string;
  upstreamHeaders: Record<string, string>;
  upstream?: WebSocket;
  pendingFromClient: Array<string | Uint8Array | ArrayBuffer | Buffer>;
  pendingBytes: number;
  prepared?: PreparedWsProxy;
  /** The client closed before its guest leg was ready (the legacy open() path). */
  clientClosed?: { code?: number; reason?: string };
  /** Release this connection's admission slot (server.ts); called once, on close. */
  release?: () => void;
};

export type ClientSocket = {
  data: WsProxyData;
  send(data: string | Uint8Array | ArrayBuffer): unknown;
  close(code?: number, reason?: string): unknown;
  /** Bytes queued for the client (Bun's ServerWebSocket); the relay resumes below PREVIEW_WS_BACKPRESSURE_BYTES. */
  getBufferedAmount?(): number;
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

export type PrepareWsOptions = {
  pendingBufferBytes: number;
  log?: (line: string) => void;
  /** Whose budget the connection's held bytes are charged to (the sandbox short id). */
  sandboxKey?: string;
  budget?: WsBudget;
  connect?: typeof Bun.connect;
};

/**
 * Establish the guest leg before the edge sends HTTP 101 to its client.
 * A refused/failed guest handshake is therefore an ordinary edge 502 rather
 * than a misleading successful upgrade followed by 1011. Guest frames that
 * arrive in the tiny open→upgrade window are bounded and flushed on attach.
 * `protocol` is the subprotocol the guest selected, for the client's 101.
 */
export function prepareWsProxy(data: WsProxyData, opts: PrepareWsOptions, signal?: AbortSignal): Promise<PreparedGuestWebSocket> {
  let target;
  try {
    const u = new URL(data.upstreamUrl);
    target = { hostname: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 80), pathAndQs: (u.pathname || '/') + u.search, headers: data.upstreamHeaders };
  } catch (e: any) {
    return Promise.reject(new Error(`guest WebSocket URL is not valid: ${e?.message ?? e}`));
  }
  return prepareGuestWebSocket(
    target,
    { maxMessageBytes: WS_GUEST_MAX_MESSAGE_BYTES, pendingBufferBytes: opts.pendingBufferBytes },
    {
      log: opts.log,
      sandboxKey: opts.sandboxKey,
      budget: opts.budget ?? edgeWsBudget,
      connect: opts.connect,
      relayClose: (code, reason) => relayedClose(code, reason, 'upstream closed'),
    },
    signal,
  );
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

/**
 * The largest single guest→client message the edge relays (PT_EDGE_WS_MAX_MESSAGE_BYTES).
 * Checked against each frame's header (guestWebSocket.ts); the client→guest
 * direction stops at Bun.serve's maxPayloadLength (PREVIEW_WS_SERVE_LIMITS).
 */
export const WS_GUEST_MAX_MESSAGE_BYTES = Number.parseInt(process.env.PT_EDGE_WS_MAX_MESSAGE_BYTES ?? '') || PREVIEW_WS_MAX_MESSAGE_BYTES;
const messageBytes = (m: string | Uint8Array) => typeof m === 'string' ? m.length : m.byteLength;

/**
 * Client→guest bytes the edge holds for a guest that is not reading
 * (PT_EDGE_WS_MAX_BUFFERED_BYTES). One largest message: checked before each
 * send, so a smaller bound closed a healthy socket whose guest was still
 * reading one large message when the client sent its next.
 */
export const WS_UPSTREAM_MAX_BUFFERED_BYTES = Number.parseInt(process.env.PT_EDGE_WS_MAX_BUFFERED_BYTES ?? '') || PREVIEW_WS_MAX_MESSAGE_BYTES;

export function makeWsProxyHandlers(opts: { pendingBufferBytes: number; log?: (line: string) => void }) {
  const log = opts.log ?? ((l: string) => console.log(l));
  return {
    open(ws: ClientSocket) {
      const data = ws.data;
      if (data.prepared) {
        data.prepared.attach(ws);
        return;
      }
      // Not how server.ts serves (it prepares the guest leg before upgrading):
      // a client already open whose guest leg is dialled now. Frames it sends
      // meanwhile wait in pendingFromClient, capped.
      log(`[edge-ws] open → ${data.upstreamUrl}`);
      prepareWsProxy(data, { pendingBufferBytes: opts.pendingBufferBytes, log }).then((prepared) => {
        if (data.clientClosed) { prepared.close(data.clientClosed.code, data.clientClosed.reason); return; }
        data.prepared = prepared;
        prepared.attach(ws);
        for (const m of data.pendingFromClient) {
          try { data.upstream?.send(m as any); }
          catch (e: any) { log(`[edge-ws] drain err: ${e.message}`); }
        }
        data.pendingFromClient = [];
        data.pendingBytes = 0;
      }, (e: any) => {
        log(`[edge-ws] upstream unavailable: ${e?.message ?? e}`);
        if (!data.clientClosed) try { ws.close(1011, 'upstream unavailable'); } catch {}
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
        ws.data.clientClosed ??= { code: 1009, reason: 'pre-open buffer overflow' };
        try { ws.close(1009, 'pre-open buffer overflow'); } catch {}
        try { u?.close(); } catch {}
        ws.data.pendingFromClient = [];
        ws.data.pendingBytes = 0;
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
      ws.data.clientClosed ??= { code, reason };
      const release = ws.data.release;
      ws.data.release = undefined;
      try { release?.(); } catch {}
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
