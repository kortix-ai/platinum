// A small Chrome DevTools Protocol client over one WebSocket.
//
// Just enough CDP for the browser tools: request/response with a per-call
// timeout, flat-mode sessions (Target.attachToTarget {flatten: true} puts every
// page's traffic on the one browser-level socket, tagged with a sessionId), and
// an event stream. It uses the runtime's built-in WebSocket (Bun, Node 22+), so
// the MCP package gains no dependency.
//
// The URL it connects to is a credential (it carries the access token). It is
// held only by the caller; nothing in here puts it into an error message.

export class CdpError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
    this.name = 'CdpError';
  }
}

/** The socket closed (or never opened). Every call still waiting is rejected with this. */
export class CdpClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CdpClosedError';
  }
}

export class CdpTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CdpTimeoutError';
  }
}

export interface CdpEvent {
  method: string;
  params: any;
  sessionId?: string;
}

interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type WsLike = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
};

/** Default per-call timeout. Tools pass their own for slow calls. */
export const CDP_CALL_TIMEOUT_MS = 15_000;

export class CdpConnection {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Set<(e: CdpEvent) => void>();
  private closeListeners = new Set<() => void>();
  private _closed = false;

  private constructor(private ws: WsLike) {
    ws.onmessage = (ev) => this.onMessage(ev.data);
    ws.onclose = (ev) => this.markClosed(`CDP connection closed${ev?.code ? ` (code ${ev.code})` : ''}`);
    ws.onerror = () => this.markClosed('CDP connection failed');
  }

  get closed(): boolean { return this._closed; }

  /** Open the socket. Rejects with CdpClosedError if the upgrade is refused or
   *  the socket drops before opening, CdpTimeoutError after timeoutMs.
   *  `headers` go on the upgrade request (Bun's WebSocket honours them, Host included). */
  static connect(url: string, timeoutMs: number, headers?: Record<string, string>): Promise<CdpConnection> {
    const WS = (globalThis as { WebSocket?: new (url: string, opts?: { headers: Record<string, string> }) => WsLike }).WebSocket;
    if (!WS) {
      return Promise.reject(new CdpClosedError(
        'this runtime has no built-in WebSocket; the browser tools need Node.js 22 or later (or Bun)'));
    }
    return new Promise((resolve, reject) => {
      let ws: WsLike;
      try {
        ws = headers ? new WS(url, { headers }) : new WS(url);
      } catch {
        // Never echo the constructor's message: it can quote the URL.
        reject(new CdpClosedError('the CDP URL was rejected by the WebSocket client'));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* already closing */ }
        reject(new CdpTimeoutError(`the CDP connection did not open within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new CdpConnection(ws));
      };
      const fail = (ev: { code?: number } | unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const code = (ev as { code?: number })?.code;
        reject(new CdpClosedError(`the CDP connection was refused or dropped while opening${code ? ` (code ${code})` : ''}`));
      };
      ws.onerror = fail;
      ws.onclose = fail;
    });
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, opts: { sessionId?: string; timeoutMs?: number } = {}): Promise<T> {
    if (this._closed) return Promise.reject(new CdpClosedError(`CDP connection is closed (${method} not sent)`));
    const id = this.nextId++;
    const timeoutMs = opts.timeoutMs ?? CDP_CALL_TIMEOUT_MS;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpTimeoutError(`${method} got no answer within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(opts.sessionId ? { sessionId: opts.sessionId } : {}) }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new CdpClosedError(`CDP connection is closed (${method} not sent)`));
      }
    });
  }

  /** Subscribe to every event; returns the unsubscribe. */
  on(fn: (e: CdpEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onClose(fn: () => void): () => void {
    if (this._closed) { fn(); return () => {}; }
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  /** The first event matching pred within timeoutMs, or null on timeout. Rejects if the socket closes. */
  waitFor(pred: (e: CdpEvent) => boolean, timeoutMs: number): Promise<CdpEvent | null> {
    return new Promise((resolve, reject) => {
      const done = (fn: () => void) => { clearTimeout(timer); off(); offClose(); fn(); };
      const off = this.on((e) => { if (pred(e)) done(() => resolve(e)); });
      const offClose = this.onClose(() => done(() => reject(new CdpClosedError('CDP connection closed while waiting'))));
      const timer = setTimeout(() => done(() => resolve(null)), timeoutMs);
    });
  }

  close(): void {
    this.markClosed('CDP connection closed by the MCP server');
    try { this.ws.close(); } catch { /* already closed */ }
  }

  private onMessage(data: unknown) {
    let msg: any;
    try { msg = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data as ArrayBuffer)); } catch { return; }
    if (typeof msg?.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new CdpError(String(msg.error.message ?? 'CDP error'), msg.error.code));
      else p.resolve(msg.result ?? {});
      return;
    }
    if (typeof msg?.method === 'string') {
      const ev: CdpEvent = { method: msg.method, params: msg.params ?? {}, sessionId: msg.sessionId };
      for (const fn of [...this.listeners]) {
        try { fn(ev); } catch { /* a listener's bug must not stop the stream */ }
      }
    }
  }

  private markClosed(reason: string) {
    if (this._closed) return;
    this._closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new CdpClosedError(reason));
    }
    this.pending.clear();
    for (const fn of [...this.closeListeners]) {
      try { fn(); } catch { /* ignore */ }
    }
    this.closeListeners.clear();
  }
}
