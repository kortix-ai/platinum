// HTTP transport in Node.js (src/transport.ts): one connection pool per
// process whose new connections share one DNS answer per host name, and one
// event-loop turn before each call so a connection an answer just freed serves
// the next call. The unit tests below run anywhere; the last block builds the
// SDK and runs it under Node.js against a local HTTP server, and skips where no
// Node.js >= 22.3 is on PATH.

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Platinum } from '../src/index';
import { __resetHttpTransport, httpTransportFor, isDefaultAgent, LOOKUP_TTL_MS, MAX_LOOKUP_HOSTS, poolLikeGlobal, sharedLookup, type LookupAddress, type ResolveAll, type TransportHost } from '../src/transport';
import { __resetRegionalRoutes } from '../src/regional';

const A4: LookupAddress = { address: '23.227.187.215', family: 4 };
const A6: LookupAddress = { address: '2606:4700::1', family: 6 };

/** A resolver whose lookups stay pending until answered by hand. */
function pendingResolver() {
  const calls: Array<{ host: string; options: Record<string, unknown>; done: (err: any, a?: LookupAddress[]) => void }> = [];
  const resolve: ResolveAll = (host, options, done) => { calls.push({ host, options, done }); };
  return { calls, resolve };
}

const lookupOnce = (lookup: ReturnType<typeof sharedLookup>, host: string, options: unknown) =>
  new Promise<{ err: any; address?: unknown; family?: number }>((res) => {
    lookup(host, options, (err, address, family) => res({ err, address, family }));
  });

describe('sharedLookup', () => {
  test('one getaddrinfo for every connection asking while it runs; each gets its own shape', async () => {
    const r = pendingResolver();
    const lookup = sharedLookup(r.resolve);
    const asked = Array.from({ length: 100 }, (_, i) => lookupOnce(lookup, 'us-east.api.platinum.dev', i % 2 ? { all: true } : {}));
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.options).toEqual({ all: true });
    r.calls[0]!.done(null, [A4, A6]);
    const got = await Promise.all(asked);
    expect(got[0]).toEqual({ err: null, address: '23.227.187.215', family: 4 });
    expect(got[1]).toEqual({ err: null, address: [A4, A6], family: undefined });
    expect(got.every((g, i) => g.err === null && (i % 2 ? Array.isArray(g.address) : g.address === A4.address))).toBe(true);
  });

  test('kept for LOOKUP_TTL_MS, then looked up again; answered asynchronously, as dns.lookup is', async () => {
    let t = 1_000;
    const r = pendingResolver();
    const lookup = sharedLookup(r.resolve, () => t);
    const first = lookupOnce(lookup, 'h', {});
    r.calls[0]!.done(null, [A4]);
    await first;
    let sync = true;
    const hit = new Promise((res) => lookup('h', {}, (...a) => res([sync, ...a])));
    sync = false;
    expect(await hit).toEqual([false, null, A4.address, 4]);
    expect(r.calls).toHaveLength(1);
    t += LOOKUP_TTL_MS - 1;
    await lookupOnce(lookup, 'h', {});
    expect(r.calls).toHaveLength(1);
    t += 1;
    const again = lookupOnce(lookup, 'h', {});
    expect(r.calls).toHaveLength(2);
    r.calls[1]!.done(null, [A6]);
    expect(await again).toEqual({ err: null, address: A6.address, family: 6 });
  });

  test('a failed or empty answer reaches every waiter and is not kept', async () => {
    const r = pendingResolver();
    const lookup = sharedLookup(r.resolve);
    const both = [lookupOnce(lookup, 'h', {}), lookupOnce(lookup, 'h', { all: true })];
    r.calls[0]!.done(Object.assign(new Error('getaddrinfo EAI_AGAIN h'), { code: 'EAI_AGAIN' }));
    for (const g of await Promise.all(both)) expect(g.err?.code).toBe('EAI_AGAIN');
    const next = lookupOnce(lookup, 'h', {});
    expect(r.calls).toHaveLength(2);
    r.calls[1]!.done(null, []);
    expect((await next).err?.code).toBe('ENOTFOUND');
    void lookupOnce(lookup, 'h', {});
    expect(r.calls).toHaveLength(3);
  });

  test('a resolver that throws fails the lookup instead of the caller', async () => {
    const lookup = sharedLookup(() => { throw Object.assign(new Error('bad hints'), { code: 'ERR_INVALID_ARG_VALUE' }); });
    expect((await lookupOnce(lookup, 'h', { hints: -1 })).err?.code).toBe('ERR_INVALID_ARG_VALUE');
  });

  test('family, hints and order are part of the key; a number is a family; the callback may come second', async () => {
    const r = pendingResolver();
    const lookup = sharedLookup(r.resolve);
    void lookupOnce(lookup, 'h', { family: 4 });
    void lookupOnce(lookup, 'h', 4);
    void lookupOnce(lookup, 'h', { family: 6 });
    void lookupOnce(lookup, 'h', { family: 4, hints: 1024 });
    void lookupOnce(lookup, 'h', { family: 4, order: 'ipv4first' });
    void new Promise((res) => lookup('h', res as any));
    expect(r.calls.map((c) => c.options)).toEqual([
      { family: 4, all: true }, { family: 6, all: true }, { family: 4, hints: 1024, all: true },
      { family: 4, order: 'ipv4first', all: true }, { all: true },
    ]);
  });

  test('a caller cannot change the kept answer', async () => {
    const r = pendingResolver();
    const lookup = sharedLookup(r.resolve);
    const first = lookupOnce(lookup, 'h', { all: true });
    r.calls[0]!.done(null, [{ ...A4 }]);
    ((await first).address as LookupAddress[])[0]!.address = '10.0.0.1';
    expect((await lookupOnce(lookup, 'h', {})).address).toBe(A4.address);
  });

  test(`at most ${MAX_LOOKUP_HOSTS} host names are kept, oldest dropped first`, async () => {
    const lookup = sharedLookup((host, _o, done) => queueMicrotask(() => done(null, [A4])));
    let resolved = 0;
    const counting = sharedLookup((host, o, done) => { resolved++; queueMicrotask(() => done(null, [A4])); });
    for (let i = 0; i <= MAX_LOOKUP_HOSTS; i++) await lookupOnce(counting, `h${i}`, {});
    expect(resolved).toBe(MAX_LOOKUP_HOSTS + 1);
    await lookupOnce(counting, `h${MAX_LOOKUP_HOSTS}`, {});
    expect(resolved).toBe(MAX_LOOKUP_HOSTS + 1);
    await lookupOnce(counting, 'h0', {});
    expect(resolved).toBe(MAX_LOOKUP_HOSTS + 2);
    void lookup;
  });
});

const kOptions = Symbol('options');
const kFactory = Symbol('factory');
function defaultFactory() { return {}; }
/** The shape of undici's Agent: options and factory under symbols, dispatch on the prototype. */
class Agent {
  [kOptions]: Record<string, unknown>; [kFactory]: unknown; made: Record<string, any>;
  constructor(o: Record<string, any> = {}) {
    this.made = o;
    const { connect, factory = defaultFactory, ...rest } = o;
    this[kFactory] = factory;
    this[kOptions] = { ...rest, connect, tls: undefined, interceptors: undefined };
  }
  dispatch() { return true; }
}
class ProxyAgent extends Agent {}
/** undici 8 hands Node's fetch its own Agent wrapped for the older dispatcher API. */
class Dispatcher1Wrapper { inner: unknown; constructor(d: unknown) { this.inner = d; } dispatch() { return true; } }
const proxies = new WeakSet<object>();
/** What compose() returns: a Proxy of the Agent whose dispatch runs interceptors first. */
const composed = (a: Agent) => { const p = new Proxy(a, { get: (t, k, r) => (k === 'dispatch' ? () => false : Reflect.get(t, k, r)) }); proxies.add(p); return p; };
const isProxy = (v: unknown) => typeof v === 'object' && v !== null && proxies.has(v);

describe('isDefaultAgent', () => {
  test('an Agent built with no options (Node 22 and Node 24 shapes) is the default', () => {
    expect(isDefaultAgent(new Agent(), isProxy)).toBe(true);
    const node24 = new Agent(); node24[kOptions] = { maxOrigins: Infinity, connect: undefined, tls: undefined };
    expect(isDefaultAgent(node24, isProxy)).toBe(true);
  });
  test('an Agent with options, its own factory, interceptors (compose), a replaced dispatch, a proxy agent, or an unknown shape is the process own choice', () => {
    expect(isDefaultAgent(new Agent({ connect: { ca: 'x' } }), isProxy)).toBe(false);
    const limited = new Agent(); limited[kOptions] = { ...limited[kOptions], maxOrigins: 10 };
    expect(isDefaultAgent(limited, isProxy)).toBe(false);
    expect(isDefaultAgent(new Agent({ factory: function oneConnection() { return {}; } }), isProxy)).toBe(false);
    expect(isDefaultAgent(composed(new Agent()), isProxy)).toBe(false);
    const patched = new Agent(); (patched as any).dispatch = () => true;
    expect(isDefaultAgent(patched, isProxy)).toBe(false);
    const noFactory = new Agent(); delete (noFactory as any)[kFactory];
    expect(isDefaultAgent(noFactory, isProxy)).toBe(false);
    expect(isDefaultAgent(new ProxyAgent(), isProxy)).toBe(false);
    expect(isDefaultAgent({ constructor: Agent }, isProxy)).toBe(false);
    expect(isDefaultAgent(undefined, isProxy)).toBe(false);
    expect(isDefaultAgent(null, isProxy)).toBe(false);
  });
});

function host(over: Partial<TransportHost> = {}): TransportHost {
  const g = new Agent();
  return {
    env: undefined, node: true,
    globalDispatchers: () => [g, undefined],
    dnsLookup: () => (h, o, done) => done(null, [A4]),
    isProxy,
    setImmediate: (fn) => setTimeout(fn, 0),
    ...over,
  };
}

describe('httpTransportFor', () => {
  test('Node.js with the default dispatcher: a pool of the same class whose connections share lookups', () => {
    const t = httpTransportFor(host());
    expect(t).not.toBeNull();
    expect(t!.dispatcher).toBeInstanceOf(Agent);
    expect(typeof (t!.dispatcher as Agent).made.connect.lookup).toBe('function');
    expect(Object.keys((t!.dispatcher as Agent).made)).toEqual(['connect']);
    expect(Object.keys((t!.dispatcher as Agent).made.connect)).toEqual(['lookup']);
  });
  test('undici 8 loaded: a new wrapper around a new Agent of its class, only when its own Agent is the default', () => {
    const agent = new Agent();
    const t = httpTransportFor(host({ globalDispatchers: () => [new Dispatcher1Wrapper(agent), agent] }));
    expect(t!.dispatcher).toBeInstanceOf(Dispatcher1Wrapper);
    const inner = (t!.dispatcher as Dispatcher1Wrapper).inner as Agent;
    expect(inner).toBeInstanceOf(Agent);
    expect(inner).not.toBe(agent);
    expect(Object.keys(inner.made.connect)).toEqual(['lookup']);
    expect(poolLikeGlobal(new Dispatcher1Wrapper(agent), new Agent({ connect: { ca: 'x' } }), {}, isProxy)).toBeNull();
    const c = composed(new Agent());
    expect(poolLikeGlobal(new Dispatcher1Wrapper(c), c, {}, isProxy)).toBeNull();
    expect(poolLikeGlobal(new Dispatcher1Wrapper(agent), undefined, {}, isProxy)).toBeNull();
    expect(poolLikeGlobal({ dispatch() {} }, agent, {}, isProxy)).toBeNull();
  });
  test('current() is false once either global dispatcher is replaced', () => {
    const agent = new Agent();
    const globals: [unknown, unknown] = [agent, undefined];
    const t = httpTransportFor(host({ globalDispatchers: () => [globals[0], globals[1]] }))!;
    expect(t.current()).toBe(true);
    globals[0] = new ProxyAgent();
    expect(t.current()).toBe(false);
    globals[0] = agent;
    expect(t.current()).toBe(true);
    globals[1] = new Agent();
    expect(t.current()).toBe(false);
  });
  test('turn() waits for setImmediate', async () => {
    const queued: Array<() => void> = [];
    const t = httpTransportFor(host({ setImmediate: (fn) => queued.push(fn) }))!;
    let done = false;
    const p = t.turn().then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    expect(queued).toHaveLength(1);
    queued[0]!();
    await p;
    expect(done).toBe(true);
  });
  test('off: PLATINUM_HTTP_POOL=0, not Node.js, another dispatcher, no dns, no setImmediate, an Agent that throws', () => {
    for (const env of ['0', 'false', 'OFF', ' no ']) expect(httpTransportFor(host({ env }))).toBeNull();
    expect(httpTransportFor(host({ env: '1' }))).not.toBeNull();
    expect(httpTransportFor(host({ node: false }))).toBeNull();
    expect(httpTransportFor(host({ globalDispatchers: () => [new ProxyAgent(), undefined] }))).toBeNull();
    expect(httpTransportFor(host({ globalDispatchers: () => [new Agent({ connect: { rejectUnauthorized: false } }), undefined] }))).toBeNull();
    expect(httpTransportFor(host({ globalDispatchers: () => [undefined, undefined] }))).toBeNull();
    expect(httpTransportFor(host({ globalDispatchers: () => { throw new Error('frozen'); } }))).toBeNull();
    expect(httpTransportFor(host({ dnsLookup: () => undefined }))).toBeNull();
    expect(httpTransportFor(host({ setImmediate: undefined }))).toBeNull();
    expect(httpTransportFor(host({ isProxy: undefined }))).toBeNull();
    class Throws extends Agent { constructor(o?: Record<string, any>) { super(); if (o) throw new Error('no'); } }
    Object.defineProperty(Throws, 'name', { value: 'Agent' });
    expect(httpTransportFor(host({ globalDispatchers: () => [new Throws(), undefined] }))).toBeNull();
  });
  test('Bun (where these tests run) leaves calls to its own fetch', () => {
    __resetHttpTransport();
    expect(new Platinum({ token: 'pt_live_x', apiUrl: 'http://localhost:1' })['_transport']).toBeNull();
  });
});

describe('Platinum with the transport', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; __resetHttpTransport(); __resetRegionalRoutes(); });

  function rig() {
    const order: string[] = [];
    const dispatcher = { pool: true };
    const state = { current: true };
    __resetHttpTransport({ dispatcher, turn: async () => { order.push('turn'); }, current: () => state.current });
    const seen: Array<{ url: string; dispatcher: unknown }> = [];
    globalThis.fetch = (async (url: any, init?: any) => {
      order.push('fetch');
      seen.push({ url: String(url), dispatcher: init?.dispatcher });
      const u = new URL(String(url));
      if (u.pathname === '/v1/sandboxes/sbx_1/exec') return new Response(JSON.stringify({ result: { stdout: 'v22\n', stderr: '', exit_code: 0 } }), { status: 200 });
      return new Response(JSON.stringify({ id: 'sbx_1', state: 'running', region: 'us-east', api_url: 'https://us-east.api.platinum.dev' }), { status: 200 });
    }) as typeof fetch;
    return { order, seen, dispatcher, state };
  }

  test('every call, on the client and on a handle pinned to its region, goes through the pool after one turn', async () => {
    const { order, seen, dispatcher } = rig();
    const c = new Platinum({ token: 'pt_live_x', regionalRouting: false });
    const sbx = await c.sandboxes.connect('sbx_1');
    await sbx.exec('node -v');
    expect(seen.map((s) => s.url)).toEqual(['https://api.platinum.dev/v1/sandboxes/sbx_1', 'https://us-east.api.platinum.dev/v1/sandboxes/sbx_1/exec']);
    expect(seen.every((s) => s.dispatcher === dispatcher)).toBe(true);
    expect(order).toEqual(['turn', 'fetch', 'turn', 'fetch']);
  });

  test('once the process installs another global dispatcher, calls go through it as before', async () => {
    const { order, seen, state } = rig();
    const c = new Platinum({ token: 'pt_live_x', regionalRouting: false });
    await c.request('GET', '/v1/me');
    state.current = false;
    await c.request('GET', '/v1/me');
    expect(seen.map((s) => s.dispatcher === undefined)).toEqual([false, true]);
    expect(order).toEqual(['turn', 'fetch', 'fetch']);
  });

  test('a client given its own fetch keeps it as it was: no dispatcher, no turn', async () => {
    const { order } = rig();
    const own: Array<unknown> = [];
    const c = new Platinum({ token: 'pt_live_x', regionalRouting: false, fetch: (async (_u: any, init?: any) => { own.push(init?.dispatcher); return new Response('{"id":"sbx_1","state":"running"}', { status: 200 }); }) as typeof fetch });
    await c.sandboxes.get('sbx_1');
    expect(own).toEqual([undefined]);
    expect(order).toEqual([]);
  });
});

// Node.js, for real: the SDK built from src, a fresh client, a local HTTP API
// on http://localhost that holds each call 30 ms. 100 concurrent calls, then 4
// back-to-back calls on a second client of another origin.
const node = Bun.which('node');
const nodeOk = (() => {
  if (!node) return false;
  const v = Bun.spawnSync([node, '-p', 'typeof process.getBuiltinModule']).stdout.toString().trim();
  return v === 'function';
})();

describe.skipIf(!nodeOk)('under Node.js (local HTTP API)', () => {
  let dir = '';
  /** Runs the built SDK in a fresh Node.js process: `scenario` is the script's body (it may set up the process before
   *  the first client), with `c(url)` making a client, `port`, `lookups`, `conns` and `S1` (the global dispatcher's
   *  symbol) in scope. Returns the JSON the body logs last. */
  function run(scenario: string, env: Record<string, string> = {}) {
    if (!dir) {
      dir = mkdtempSync(join(tmpdir(), 'pt-transport-'));
      const built = Bun.spawnSync([process.execPath, 'build', join(import.meta.dir, '../src/index.ts'), '--target', 'node', '--format', 'esm', '--outdir', dir]);
      expect(built.exitCode).toBe(0);
    }
    const file = join(dir, `run-${Math.random().toString(36).slice(2)}.mjs`);
    writeFileSync(file, `
import http from 'node:http';
import dns from 'node:dns';
let lookups = 0;
const orig = dns.lookup;
dns.lookup = function (...a) { lookups++; return orig.apply(this, a); };
let conns = 0;
const srv = http.createServer((req, res) => { setTimeout(() => { res.setHeader('keep-alive', 'timeout=120'); res.end('{"ok":true}'); }, 30); });
srv.keepAliveTimeout = 120000;
srv.on('connection', () => { conns++; });
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;
const S1 = Symbol.for('undici.globalDispatcher.1');
const { Platinum } = await import('./index.js');
const c = (url) => new Platinum({ apiUrl: url, token: 'pt_live_test', retries: 0 });
const guard = setTimeout(() => { console.log(JSON.stringify({ hung: true })); process.exit(3); }, 15000);
${scenario}
clearTimeout(guard); srv.close(); process.exit(0);
`);
    const p = Bun.spawnSync([node!, file], { env: { ...process.env, PLATINUM_HTTP_POOL: '', ...env } });
    expect(p.stderr.toString()).not.toContain('Error');
    return JSON.parse(p.stdout.toString().trim().split('\n').pop()!);
  }
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  const burstThenBackToBack = `
const a = c('http://localhost:' + port);
await Promise.all(Array.from({ length: 100 }, () => a.request('GET', '/v1/ping')));
const burst = { lookups, conns };
const b = c('http://127.0.0.1:' + port);
const before = conns;
for (let i = 0; i < 4; i++) await b.request(i % 2 ? 'GET' : 'POST', '/v1/ping', i % 2 ? undefined : {});
console.log(JSON.stringify({ lookups: burst.lookups, conns: burst.conns, backToBack: conns - before }));`;

  test('100 concurrent calls look localhost up once; a call made as the last answer arrives reuses its connection', () => {
    const out = run(burstThenBackToBack);
    expect(out.conns).toBe(100);
    expect(out.lookups).toBeLessThanOrEqual(2);
    expect(out.backToBack).toBe(1);
    // Off (as before this change): one lookup per connection and a second connection for back-to-back calls.
    const was = run(burstThenBackToBack, { PLATINUM_HTTP_POOL: '0' });
    expect(was.lookups).toBeGreaterThanOrEqual(100);
    expect(was.backToBack).toBe(2);
  }, 60_000);

  // A process that chose its own dispatcher keeps every SDK call on it: one composed with an interceptor, an Agent
  // with its own factory, and one installed after the first client.
  const counting = `
void globalThis.Response;
const base = globalThis[S1];
let seen = 0;
const counted = base.compose((dispatch) => (opts, handler) => { seen++; return dispatch(opts, handler); });`;
  test('an interceptor composed onto the global dispatcher sees every call', () => {
    const out = run(`${counting}
globalThis[S1] = counted;
const a = c('http://localhost:' + port);
for (let i = 0; i < 3; i++) await a.request('GET', '/v1/ping');
await Promise.all(Array.from({ length: 10 }, () => a.request('GET', '/v1/ping')));
console.log(JSON.stringify({ seen, lookups }));`);
    expect(out.seen).toBe(13);
    expect(out.lookups).toBeGreaterThanOrEqual(10);
  }, 30_000);
  test('an Agent with its own factory makes every connection', () => {
    const out = run(`
void globalThis.Response;
const base = globalThis[S1];
const fsym = Object.getOwnPropertySymbols(base).find((s) => s.description === 'factory');
let made = 0;
globalThis[S1] = new base.constructor({ factory: function own(origin, opts) { made++; return base[fsym](origin, opts); } });
const a = c('http://localhost:' + port);
await Promise.all(Array.from({ length: 5 }, () => a.request('GET', '/v1/ping')));
console.log(JSON.stringify({ made }));`);
    expect(out.made).toBe(1);
  }, 30_000);
  test('a dispatcher installed after the first client takes every call after it', () => {
    const out = run(`${counting}
const a = c('http://localhost:' + port);
await a.request('GET', '/v1/ping');
globalThis[S1] = counted;
for (let i = 0; i < 3; i++) await a.request('GET', '/v1/ping');
console.log(JSON.stringify({ seen }));`);
    expect(out.seen).toBe(3);
  }, 30_000);
  test('fake timers (a global setImmediate that never fires) do not hold calls', () => {
    const out = run(`
globalThis.setImmediate = () => 0;
const a = c('http://localhost:' + port);
await a.request('GET', '/v1/ping');
await a.request('GET', '/v1/ping');
console.log(JSON.stringify({ ok: true, conns }));`);
    // (undici's own connection reuse waits on the global setImmediate, so a second connection is fine here.)
    expect(out.ok).toBe(true);
  }, 30_000);
});
