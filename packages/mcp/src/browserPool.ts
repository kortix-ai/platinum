// CDP connections to Platinum browsers, kept open between tool calls.
//
// One entry per (caller, browser). The caller is a hash of the API URL and the
// API key the Platinum client was built with, so two callers never share an
// entry: under `pt mcp start` (stdio) there is one caller per process; under
// the hosted /mcp endpoint, which builds a fresh server for every request,
// entries outlive the request but stay keyed to the key that made them, and a
// request can only reach an entry by presenting the same key again.
//
// A CDP URL is a credential. It lives only in an entry (url) and in the open
// socket; it is never returned to a tool, never put in an error message.
//
// Connecting: a URL handed over by browser_create / browser_resume is tried
// first. Otherwise the pool reads the browser's status, mints a short-lived URL
// (POST /v1/browsers/:id/cdp-url) and connects. Connecting to a paused browser
// wakes it (docs/browsers.md), so a paused browser is driven without an
// explicit resume. A connection is dropped and re-made when its URL expires, so
// a long session re-authorizes with the API every few minutes; a dropped
// socket is re-made on the next call.
//
// Where the socket goes: a CDP URL names the browser's public preview host. A
// pool built with `nearRoute` (the hosted /mcp endpoint, which runs inside the
// control plane that serves those hosts) dials that route first, so the control
// plane does not leave the machine, resolve its own public name and verify its
// own certificate just to reach itself. A refused near route falls back to the
// URL as given.

import { createHash } from 'node:crypto';
import type { Platinum } from '@platinum-dev/sdk';
import { CdpClosedError, CdpConnection } from './cdp.js';

/** Lifetime of the CDP URLs the pool mints, and so of one connection. */
export const CDP_URL_TTL_SECONDS = 600;
/** Opening a socket to a running browser. */
const CONNECT_TIMEOUT_MS = 30_000;
/** Opening a socket that has to wake a paused browser first. */
const WAKE_TIMEOUT_MS = 120_000;
/** A URL closer than this to its expiry is not used for a new connection. */
const URL_MIN_REMAINING_MS = 60_000;

/** A failure the agent can act on, with the next step in the message. Never carries a URL. */
export class BrowserToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserToolError';
  }
}

/** Per-(caller, browser) state. `currentTarget` is the tab the tools act on. */
export interface BrowserLink {
  browserId: string;
  conn: CdpConnection;
  /** Tab (CDP target id) the page tools act on; undefined until one is chosen. */
  currentTarget?: string;
  /** targetId → flat-mode sessionId, valid for `conn` only. */
  sessions: Map<string, string>;
}

interface Entry {
  browserId: string;
  url?: string;
  urlExpiresAt?: number;
  conn?: CdpConnection;
  /** When the current connection must be re-made (its URL's expiry). */
  connExpiresAt?: number;
  connecting?: Promise<CdpConnection>;
  currentTarget?: string;
  sessions: Map<string, string>;
  lastUsed: number;
}

export interface BrowserPoolOpts {
  /** Most entries kept; the least recently used is closed past it. */
  maxEntries?: number;
  /** An open connection unused this long is closed (the tab choice is kept). */
  idleMs?: number;
  /** TTL of minted CDP URLs (60..86400). */
  urlTtlSeconds?: number;
  connectTimeoutMs?: number;
  wakeTimeoutMs?: number;
  /** A nearer way to the socket a CDP URL names (same path and token), tried
   *  before the URL itself; undefined means dial the URL as given. */
  nearRoute?: (cdpUrl: string) => CdpRoute | undefined;
}

/** Where to dial for a CDP URL, and the headers the upgrade carries (Host). */
export interface CdpRoute {
  url: string;
  headers?: Record<string, string>;
}

export class BrowserPool {
  private entries = new Map<string, Entry>();
  private sweeper?: ReturnType<typeof setInterval>;
  private readonly maxEntries: number;
  private readonly idleMs: number;
  readonly urlTtlSeconds: number;
  private readonly connectTimeoutMs: number;
  private readonly wakeTimeoutMs: number;
  private readonly nearRoute?: (cdpUrl: string) => CdpRoute | undefined;

  constructor(opts: BrowserPoolOpts = {}) {
    this.maxEntries = opts.maxEntries ?? 64;
    this.idleMs = opts.idleMs ?? 10 * 60_000;
    this.urlTtlSeconds = opts.urlTtlSeconds ?? CDP_URL_TTL_SECONDS;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.wakeTimeoutMs = opts.wakeTimeoutMs ?? WAKE_TIMEOUT_MS;
    this.nearRoute = opts.nearRoute;
  }

  /** Keep a URL the API just returned (create/resume) for the next connect. */
  remember(client: Platinum, browserId: string, url: string | undefined, expiresAt: string | undefined): void {
    if (!url) return;
    const e = this.entry(client, browserId);
    e.url = url;
    e.urlExpiresAt = expiresAt ? Date.parse(expiresAt) : Date.now() + 5 * 60_000;
  }

  /** Close and forget everything held for this browser (pause, resume, delete). */
  forget(client: Platinum, browserId: string): void {
    const key = this.key(client, browserId);
    const e = this.entries.get(key);
    if (!e) return;
    e.conn?.close();
    this.entries.delete(key);
  }

  /** An open connection to the browser, made or re-made as needed. `notes`
   *  collects what the agent should know (a reconnect, a wake). */
  async link(client: Platinum, browserId: string, notes: string[]): Promise<BrowserLink> {
    const e = this.entry(client, browserId);
    e.lastUsed = Date.now();
    const live = e.conn && !e.conn.closed && (e.connExpiresAt ?? 0) - Date.now() > 15_000;
    if (!live) {
      const had = !!e.conn;
      const wasDropped = had && e.conn!.closed;
      if (e.conn && !e.conn.closed) e.conn.close();   // expired: re-authorize with a fresh URL
      e.conn = undefined;
      if (!e.connecting) {
        e.connecting = this.open(client, e, notes).finally(() => { e.connecting = undefined; });
      }
      const conn = await e.connecting;
      if (e.conn !== conn) {
        e.conn = conn;
        e.sessions = new Map();
        conn.on((ev) => {
          if (ev.method === 'Target.detachedFromTarget') {
            for (const [t, s] of e.sessions) if (s === ev.params.sessionId) e.sessions.delete(t);
          }
        });
        // Target.targetCreated events tell a click that it opened a tab.
        await conn.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
      }
      if (wasDropped) notes.push('the previous CDP connection had dropped; reconnected');
    }
    const self = this;
    return {
      browserId,
      conn: e.conn!,
      get currentTarget() { return e.currentTarget; },
      set currentTarget(t: string | undefined) { e.currentTarget = t; self.touch(e); },
      sessions: e.sessions,
    };
  }

  /** Number of entries (tests). */
  get size(): number { return this.entries.size; }

  /** Close every connection (process shutdown, tests). */
  closeAll(): void {
    for (const e of this.entries.values()) e.conn?.close();
    this.entries.clear();
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private key(client: Platinum, browserId: string): string {
    const caller = createHash('sha256').update(`${client.apiUrl}\n${client.token}`).digest('hex').slice(0, 32);
    return `${caller}:${browserId}`;
  }

  private entry(client: Platinum, browserId: string): Entry {
    const key = this.key(client, browserId);
    let e = this.entries.get(key);
    if (e) {
      this.entries.delete(key);       // re-insert: Map order is the LRU order
      this.entries.set(key, e);
      return e;
    }
    e = { browserId, sessions: new Map(), lastUsed: Date.now() };
    this.entries.set(key, e);
    while (this.entries.size > this.maxEntries) {
      const [oldKey, old] = this.entries.entries().next().value as [string, Entry];
      old.conn?.close();
      this.entries.delete(oldKey);
    }
    this.startSweeper();
    return e;
  }

  private touch(e: Entry) { e.lastUsed = Date.now(); }

  /** The near route when there is one, else (or when it refuses) the URL itself.
   *  A near route that times out is not retried the far way: both reach the
   *  same browser, so the far way would only wait as long again. */
  private async dial(url: string, timeoutMs: number): Promise<CdpConnection> {
    let near: CdpRoute | undefined;
    try { near = this.nearRoute?.(url); } catch { near = undefined; }
    if (near) {
      try {
        return await CdpConnection.connect(near.url, timeoutMs, near.headers);
      } catch (err) {
        if (!(err instanceof CdpClosedError)) throw err;
      }
    }
    return CdpConnection.connect(url, timeoutMs);
  }

  private startSweeper() {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      const now = Date.now();
      for (const e of this.entries.values()) {
        if (e.conn && now - e.lastUsed > this.idleMs) { e.conn.close(); e.conn = undefined; }
      }
    }, Math.min(60_000, Math.max(1_000, this.idleMs / 2)));
    // Never keep the process alive for this.
    (this.sweeper as { unref?: () => void }).unref?.();
  }

  private async open(client: Platinum, e: Entry, notes: string[]): Promise<CdpConnection> {
    const id = e.browserId;
    // 1. A URL from create/resume, if it has life left. A refusal falls through to minting.
    if (e.url && (e.urlExpiresAt ?? 0) - Date.now() > URL_MIN_REMAINING_MS) {
      const url = e.url;
      try {
        const conn = await this.dial(url, this.connectTimeoutMs);
        e.connExpiresAt = e.urlExpiresAt;
        return conn;
      } catch {
        e.url = undefined;
      }
    }
    e.url = undefined;
    // 2. Read the status: a browser that cannot be driven gets a clear answer
    //    instead of a socket that never opens.
    const b = await client.browsers.get(id);
    const status = String(b.status);
    if (status === 'failed') {
      throw new BrowserToolError(`Browser ${id} has failed${b.last_error ? ` (${b.last_error})` : ''}. `
        + 'It cannot be driven: delete it with browser_delete and create a new one.');
    }
    if (status === 'deleted') throw new BrowserToolError(`Browser ${id} is deleted. Create a new one with browser_create.`);
    if (status === 'pausing') {
      throw new BrowserToolError(`Browser ${id} is pausing right now. Wait a few seconds and call again `
        + '(connecting wakes a paused browser), or call browser_resume.');
    }
    const waking = status === 'paused' || status === 'resuming' || status === 'starting';
    // 3. Mint a short-lived URL and connect. 4xx/5xx from the mint propagate (the
    //    tool error mapper explains browser_not_ready, browser_not_running, 404).
    //    An unresponsive browser (Chromium not answering; its server restarts by
    //    itself) is minted for anyway: the mint answers 503 browser_not_ready with
    //    Retry-After until it answers, and the client's own retries honour that,
    //    so a quick restart is waited out and a long one ends in that 503.
    const minted = await client.browsers.cdpUrl(id, { ttlSeconds: this.urlTtlSeconds });
    try {
      const conn = await this.dial(minted.cdp_url, waking ? this.wakeTimeoutMs : this.connectTimeoutMs);
      e.connExpiresAt = Date.parse(minted.expires_at) || Date.now() + this.urlTtlSeconds * 1000;
      if (status === 'paused') notes.push(`browser ${id} was paused; connecting woke it (it bills again while running)`);
      else if (status === 'unresponsive') notes.push(`browser ${id} was unresponsive and its browser server restarted; tabs open before are gone`);
      else if (status !== 'running') notes.push(`browser ${id} was ${status}; connected`);
      return conn;
    } catch (err) {
      let now = status;
      try { now = String((await client.browsers.get(id)).status); } catch { /* keep the first reading */ }
      const why = err instanceof Error ? err.message : 'connection failed';
      const next = now === 'paused' || now === 'pausing'
        ? 'Call browser_resume, then retry.'
        : now === 'running' || now === 'unresponsive'
          ? 'Retry in a few seconds; if it keeps failing, pause and resume the browser.'
          : `Check it with browser_get; if it stays ${now}, pause and resume it or delete it.`;
      throw new BrowserToolError(`Could not open a CDP connection to browser ${id} (status ${now}): ${why}. ${next}`);
    }
  }
}

/** The pool every server shares unless BuildServerOpts.browserPool names another.
 *  Entries are keyed by caller, so sharing it across servers shares nothing between callers. */
export const defaultBrowserPool = new BrowserPool();
