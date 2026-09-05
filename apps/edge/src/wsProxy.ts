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
};

export type ClientSocket = {
  data: WsProxyData;
  send(data: string | Uint8Array | ArrayBuffer): unknown;
  close(code?: number, reason?: string): unknown;
};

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

export function makeWsProxyHandlers(opts: { pendingBufferBytes: number; log?: (line: string) => void }) {
  const log = opts.log ?? ((l: string) => console.log(l));
  return {
    open(ws: ClientSocket) {
      const data = ws.data;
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
        try { u.send(message as any); }
        catch (e: any) { log(`[edge-ws] upstream send err: ${e.message}`); }
        return;
      }
      const size = typeof message === 'string' ? message.length : (message as any).byteLength;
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
    close(ws: ClientSocket, code?: number, reason?: string) {
      // The upstream dies with the client — whether it is open or still
      // connecting. An upstream that outlived its client would be one guest
      // socket per reconnect, and a control-plane swap makes every client
      // reconnect at once.
      const u = ws.data.upstream;
      if (u && u.readyState <= WebSocket.OPEN) {
        try { u.close(code || 1000, reason || 'client closed'); } catch {}
      }
      log(`[edge-ws] close ${code} ${reason}`);
    },
  };
}
