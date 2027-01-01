// HTTP transport in Node.js: one connection pool per process whose new
// connections share one DNS answer per host name, and a call made right after
// another call's answer goes out on the connection that answer freed.
//
// WHY
// Node's fetch (undici) holds one HTTP/1.1 connection per call in flight, and
// each new connection resolves the host name with getaddrinfo on libuv's
// thread pool, 4 threads unless UV_THREADPOOL_SIZE says otherwise. A fresh
// process creating 100 sandboxes at once opened 100 connections and made 100
// lookups of the same name, 4 at a time. On Prod from a US-East client whose
// resolver has no local cache (2026-12-15), the lookups ended 45 to 274 ms
// after the creates were released, so the creates reached the API spread over
// ~230 ms instead of together; TCP then took 0.8 ms and TLS (resumed) 1.4 ms
// at p50.
// A call made right after another call's answer also opened a new connection:
// undici gives a connection back to its pool one event-loop turn after an
// answer ends, and a call dispatched before that turn finds none free. A
// sandbox's first exec, sent as its create returns, paid a new DNS lookup, TCP
// and TLS. Through https://api.platinum.dev (a CDN in front of the API) a new
// connection is also cold behind the CDN about half the time: GET /v1/me took
// 390-455 ms to its first byte on 4 of 8 new connections and 99-127 ms on a
// kept one (US-East, 2026-12-15).
//
// WHAT
// - Every call of every client in the process goes through one dispatcher (an
//   instance of the global dispatcher's own class, so the HTTP stack is the
//   one Node's fetch already uses) whose connections look a host name up
//   through sharedLookup(): one getaddrinfo for all the connections opened
//   while it runs, its answer kept LOOKUP_TTL_MS (not the record's own TTL:
//   getaddrinfo does not say it; with several addresses, new connections in
//   that time take the first one, as kept connections already stick to one).
// - Before each call the client waits one event-loop turn (node:timers
//   setImmediate, which fake timers in tests do not replace), so a connection
//   an answer has just freed is back in the pool and serves it.
//
// SAFETY
// - Node.js 20.16+ / 22.3+ only (process.getBuiltinModule; not Bun or Deno,
//   whose fetch has its own pool), and only when the client was given no
//   `fetch` option.
// - Only when the dispatcher Node's fetch uses (the global one) is undici's
//   default: an `Agent` built with no options, as Node's fetch makes for
//   itself and an `undici` import up to 7.x makes when it is loaded first; or,
//   once undici 8 is loaded, the `Dispatcher1Wrapper` it hands Node's fetch
//   around its own default `Agent` (kept at 'undici.globalDispatcher.2'). The
//   pool is the same: a new instance of the same class (in the wrapper's case
//   a new wrapper around a new Agent), with only `connect.lookup` given. A
//   proxy agent, an Agent with options (TLS, connect, interceptors) or its own
//   `factory`, one composed with interceptors (`compose()`, a Proxy), one whose
//   `dispatch` is replaced, or any other dispatcher means the process chose its
//   transport: calls go through it as before.
// - Only while the global dispatcher stays the one the pool was copied from:
//   a process that installs its own later (setGlobalDispatcher: a proxy, a
//   MockAgent in tests) gets every call after that through it, as before.
// - Keep-alive is undici's default: an idle connection is kept 4 s, or as long
//   as the answer's Keep-Alive hint says.
// - A lookup that fails is not kept, and every address it returned is handed
//   out in the resolver's order, so a connection tries them as it would.
// - PLATINUM_HTTP_POOL=0 (or false/off/no) turns all of this off.

/** How long a host name's addresses serve new connections before they are looked up again. */
export const LOOKUP_TTL_MS = 30_000;
/** Host names whose addresses are kept, oldest dropped first. */
export const MAX_LOOKUP_HOSTS = 256;

/** Where Node's fetch finds its dispatcher (undici's v1 dispatcher API)... */
const GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');
/** ...and where undici 8 keeps its own when it wraps it for Node's fetch. */
const GLOBAL_DISPATCHER_V2 = Symbol.for('undici.globalDispatcher.2');

export interface LookupAddress { address: string; family: number }
type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void;
/** dns.lookup with `{ all: true }`: every address of `hostname`. */
export type ResolveAll = (hostname: string, options: Record<string, unknown>, done: (err: NodeJS.ErrnoException | null, addresses?: LookupAddress[]) => void) => void;

/**
 * A `lookup` for net/tls connections (dns.lookup's signature) that resolves a
 * host name once for every connection asking while the lookup runs, and keeps
 * its addresses `ttl` ms for the connections after them. A failed or empty
 * answer is not kept. The callback is always called asynchronously, as
 * dns.lookup's is.
 */
export function sharedLookup(resolve: ResolveAll, now: () => number = Date.now, ttl = LOOKUP_TTL_MS) {
  interface Entry { until: number; addresses?: LookupAddress[]; waiting?: Array<(err: NodeJS.ErrnoException | null, a?: LookupAddress[]) => void> }
  const kept = new Map<string, Entry>();
  return function lookup(hostname: string, options: unknown, callback?: LookupCallback): void {
    let opts: Record<string, unknown>;
    if (typeof options === 'function') { callback = options as LookupCallback; opts = {}; }
    else if (typeof options === 'number') opts = { family: options };
    else opts = (options && typeof options === 'object' ? options : {}) as Record<string, unknown>;
    const cb = callback!;
    const { all, ...rest } = opts;
    const answer = (err: NodeJS.ErrnoException | null, addresses?: LookupAddress[]) => {
      if (err) return cb(err);
      if (all) return cb(null, addresses!.map((a) => ({ ...a })));
      const first = addresses![0]!;
      cb(null, first.address, first.family);
    };
    const key = `${hostname}\u0000${JSON.stringify(rest, Object.keys(rest).sort())}`;
    const hit = kept.get(key);
    if (hit?.addresses && hit.until > now()) {
      const addresses = hit.addresses;
      queueMicrotask(() => answer(null, addresses));
      return;
    }
    if (hit?.waiting) { hit.waiting.push(answer); return; }
    const entry: Entry = { until: 0, waiting: [answer] };
    kept.delete(key);
    kept.set(key, entry);
    for (const oldest of kept.keys()) {
      if (kept.size <= MAX_LOOKUP_HOSTS) break;
      if (oldest !== key) kept.delete(oldest);
    }
    const settle = (err: NodeJS.ErrnoException | null, addresses?: LookupAddress[]) => {
      const waiting = entry.waiting ?? [];
      entry.waiting = undefined;
      if (!err && (!Array.isArray(addresses) || addresses.length === 0)) {
        err = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname }) as NodeJS.ErrnoException;
      }
      if (err) { if (kept.get(key) === entry) kept.delete(key); }
      else { entry.addresses = addresses; entry.until = now() + ttl; }
      for (const w of waiting) w(err, addresses);
    };
    try {
      resolve(hostname, { ...rest, all: true }, settle);
    } catch (e) {
      queueMicrotask(() => settle(e as NodeJS.ErrnoException));
    }
  };
}

/** A dispatcher used as it was built: not a Proxy (what `compose()` returns),
 *  and its `dispatch` the one its class defines. */
function plain(d: object, isProxy: (v: unknown) => boolean): boolean {
  if (isProxy(d)) return false;
  const proto = Object.getPrototypeOf(d) as { dispatch?: unknown } | null;
  const own = (d as { dispatch?: unknown }).dispatch;
  return typeof own === 'function' && own === proto?.dispatch;
}

const symbolValue = (d: object, description: string): unknown => {
  const sym = Object.getOwnPropertySymbols(d).find((s) => s.description === description);
  return sym === undefined ? undefined : (d as Record<symbol, unknown>)[sym];
};

/** True for the dispatcher Node's fetch makes for itself: an undici `Agent`
 *  built with no options, used as built (plain()). Its options live under a
 *  symbol described 'options', every value unset (Node 24 adds
 *  `maxOrigins: Infinity`, its default); its factory, under 'factory', is
 *  undici's `defaultFactory`. Anything else, or a shape this does not know, is
 *  false. */
export function isDefaultAgent(d: unknown, isProxy: (v: unknown) => boolean): boolean {
  if (!d || typeof d !== 'object') return false;
  const ctor = (d as { constructor?: unknown }).constructor;
  if (typeof ctor !== 'function' || ctor.name !== 'Agent') return false;
  if (!plain(d, isProxy)) return false;
  const factory = symbolValue(d, 'factory');
  if (typeof factory !== 'function' || factory.name !== 'defaultFactory') return false;
  const o = symbolValue(d, 'options');
  if (!o || typeof o !== 'object') return false;
  return Object.entries(o).every(([k, v]) => v === undefined || (k === 'maxOrigins' && v === Infinity));
}

type Ctor = new (arg: object) => object;
const ctorOf = (d: unknown): Ctor | undefined => {
  const c = d && typeof d === 'object' ? (d as { constructor?: unknown }).constructor : undefined;
  return typeof c === 'function' ? c as Ctor : undefined;
};

/** A dispatcher like the global one (`g1`, Node's fetch's; `g2`, undici 8's
 *  own) whose connections are made with `connect`, or null when the global
 *  one is not undici's default (isDefaultAgent). */
export function poolLikeGlobal(g1: unknown, g2: unknown, connect: object, isProxy: (v: unknown) => boolean): object | null {
  if (isDefaultAgent(g1, isProxy)) return new (ctorOf(g1)!)({ connect });
  const Wrapper = ctorOf(g1);
  if (Wrapper?.name === 'Dispatcher1Wrapper' && plain(g1 as object, isProxy) && isDefaultAgent(g2, isProxy)) {
    return new Wrapper(new (ctorOf(g2)!)({ connect }));
  }
  return null;
}

export interface HttpTransport {
  /** Passed to fetch as `dispatcher` (undici's own extension of RequestInit). */
  readonly dispatcher: object;
  /** Waits one event-loop turn: a connection an answer just freed is back in the pool after it. */
  turn(): Promise<void>;
  /** False once the process installed another global dispatcher than the one the pool was copied from. */
  current(): boolean;
}

/** What httpTransportFor() reads from the process; tests pass their own. */
export interface TransportHost {
  env: string | undefined;
  /** Node.js, and neither Bun nor Deno. */
  node: boolean;
  /** The global dispatchers ('undici.globalDispatcher.1' and '.2'), after Node's fetch is loaded. */
  globalDispatchers(): [unknown, unknown];
  /** dns.lookup, or undefined where the runtime offers none. */
  dnsLookup(): ResolveAll | undefined;
  /** util.types.isProxy. */
  isProxy?: (v: unknown) => boolean;
  /** node:timers setImmediate. */
  setImmediate?: (fn: () => void) => unknown;
}

/** The transport for a process like `host`, or null to leave calls to fetch's own. */
export function httpTransportFor(host: TransportHost): HttpTransport | null {
  if (/^(0|false|off|no)$/i.test((host.env ?? '').trim())) return null;
  if (!host.node || typeof host.setImmediate !== 'function' || typeof host.isProxy !== 'function') return null;
  const isProxy = host.isProxy;
  const resolve = host.dnsLookup();
  if (!resolve) return null;
  let dispatcher: object | null;
  let g1: unknown, g2: unknown;
  try {
    [g1, g2] = host.globalDispatchers();
    dispatcher = poolLikeGlobal(g1, g2, { lookup: sharedLookup(resolve) }, isProxy);
  } catch {
    return null;
  }
  if (!dispatcher) return null;
  const later = host.setImmediate;
  return {
    dispatcher,
    turn: () => new Promise<void>((res) => { later(res); }),
    current: () => {
      try {
        const [a, b] = host.globalDispatchers();
        return a === g1 && b === g2;
      } catch {
        return false;
      }
    },
  };
}

function processHost(): TransportHost {
  const p = typeof process !== 'undefined' ? process : undefined;
  const get = (p as { getBuiltinModule?: (id: string) => unknown } | undefined)?.getBuiltinModule;
  const builtin = (id: string): unknown => (typeof get === 'function' ? get(id) : undefined);
  const versions = (p?.versions ?? {}) as Record<string, string | undefined>;
  return {
    env: p?.env?.PLATINUM_HTTP_POOL,
    node: typeof versions.node === 'string' && versions.bun === undefined && typeof (globalThis as { Deno?: unknown }).Deno === 'undefined',
    globalDispatchers: () => {
      const slot = globalThis as unknown as Record<symbol, unknown>;
      // Node loads its fetch (and makes the global dispatcher) on first use of
      // fetch, Request, Response or Headers: the load the first call would do.
      if (slot[GLOBAL_DISPATCHER] === undefined) void globalThis.Response;
      return [slot[GLOBAL_DISPATCHER], slot[GLOBAL_DISPATCHER_V2]];
    },
    dnsLookup: () => {
      const dns = builtin('node:dns') as { lookup?: unknown } | undefined;
      if (!dns || typeof dns.lookup !== 'function') return undefined;
      // Read dns.lookup at each call, as net does.
      return (hostname, options, done) => (dns.lookup as (h: string, o: object, cb: unknown) => void)(hostname, options, done);
    },
    // The module's own functions: fake timers (Jest, Vitest, Sinon) replace the
    // globals, and a turn that waits on a faked setImmediate never ends.
    isProxy: (builtin('node:util') as { types?: { isProxy?: (v: unknown) => boolean } } | undefined)?.types?.isProxy,
    setImmediate: (builtin('node:timers') as { setImmediate?: (fn: () => void) => unknown } | undefined)?.setImmediate,
  };
}

let shared: { transport: HttpTransport | null } | undefined;

/** The process's transport (made once, on the first client that uses fetch's default). */
export function httpTransport(): HttpTransport | null {
  if (!shared) shared = { transport: httpTransportFor(processHost()) };
  return shared.transport;
}

/** @internal Tests: forget the process's transport, or set the one clients made after this get. */
export function __resetHttpTransport(transport?: HttpTransport | null): void {
  shared = transport === undefined ? undefined : { transport };
}
