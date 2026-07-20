// Offline unit tests — every request goes through an injected fetch, so
// `bun test` passes with no control plane, no network, no credentials.
import { describe, test, expect } from 'bun:test';
import {
  Platinum, Sandbox, Template, ExecResult,
  PlatinumError, ValidationError, AuthenticationError, ForbiddenError,
  NotFoundError, ConflictError, RateLimitError, ServerError,
  PlatinumTimeoutError, PlatinumConnectionError,
} from '../src/index.js';

type Call = { method: string; url: URL; body?: string };

/** fetch stub that records calls and answers from a route table. */
function mockFetch(routes: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    const call: Call = { method: init?.method ?? 'GET', url: new URL(String(url)), body: init?.body };
    calls.push(call);
    return routes(call);
  }) as typeof fetch;
  return { calls, fetch: f };
}

const json = (status: number, body: unknown, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function client(routes: (call: Call) => Response | Promise<Response>) {
  const m = mockFetch(routes);
  return { dn: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: m.fetch }), calls: m.calls };
}

/** A fetch that answers 200 with a body stream that never closes — but errors
 *  the moment its AbortSignal fires, so a consumer's arrayBuffer()/reader.read()
 *  rejects. Reproduces a server that sends headers then stalls the body. */
function stalledFetch(): typeof fetch {
  return ((_url: any, init: any) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const sig: AbortSignal | undefined = init?.signal;
        const onAbort = () => { try { controller.error(new DOMException('aborted', 'AbortError')); } catch { /* already closed */ } };
        if (sig) { if (sig.aborted) onAbort(); else sig.addEventListener('abort', onAbort); }
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  }) as typeof fetch;
}

describe('constructor', () => {
  test('PT_TOKEN env fallback + typed missing-token error', () => {
    const prev = process.env.PT_TOKEN;
    try {
      delete process.env.PT_TOKEN;
      let err: unknown;
      try { new Platinum({ apiUrl: 'http://t' }); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(PlatinumError);
      expect((err as PlatinumError).code).toBe('missing_token');
      process.env.PT_TOKEN = 'env-tok';
      expect(new Platinum({ apiUrl: 'http://t' }).token).toBe('env-tok');
    } finally {
      if (prev === undefined) delete process.env.PT_TOKEN; else process.env.PT_TOKEN = prev;
    }
  });

  test('url alias + trailing-slash strip + empty env not treated as a url', () => {
    const prev = process.env.PT_API_URL;
    try {
      expect(new Platinum({ token: 't', url: 'http://a//' }).apiUrl).toBe('http://a');
      process.env.PT_API_URL = '';
      expect(new Platinum({ token: 't' }).apiUrl).toBe('http://127.0.0.1:3000');
    } finally {
      if (prev === undefined) delete process.env.PT_API_URL; else process.env.PT_API_URL = prev;
    }
  });
});

describe('error mapping', () => {
  const table: Array<[number, unknown, unknown]> = [
    [400, { error: 'bad', code: 'bad_request' }, ValidationError],
    [401, { error: 'nope', code: 'unauthorized' }, AuthenticationError],
    [403, { error: 'scope', code: 'scope_forbidden' }, ForbiddenError],
    [404, { error: 'gone', code: 'sandbox_not_found' }, NotFoundError],
    [409, { error: 'busy', code: 'sandbox_not_running' }, ConflictError],
    [429, { error: 'slow', code: 'rate_limited' }, RateLimitError],
    [500, { error: 'boom', code: 'internal' }, ServerError],
  ];
  for (const [status, body, cls] of table) {
    test(`${status} → ${(cls as { name: string }).name}`, async () => {
      const { dn } = client(() => json(status, body));
      let err: unknown;
      try { await dn.sandboxes.get('sbx_x'); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(cls as never);
      expect(err).toBeInstanceOf(PlatinumError);
      expect((err as PlatinumError).code).toBe((body as { code: string }).code);
      // message carries code + human detail — actionable from a bare log line
      expect(String(err)).toContain((body as { code: string }).code);
      expect(String(err)).toContain((body as { error: string }).error);
    });
  }

  test('429 carries retry-after seconds', async () => {
    const { dn } = client(() => json(429, { error: 'slow', code: 'rate_limited' }, { 'retry-after': '17' }));
    let err: unknown;
    try { await dn.me(); } catch (e) { err = e; }
    expect((err as RateLimitError).retryAfterSeconds).toBe(17);
  });

  test('connection failure → PlatinumConnectionError (not a raw TypeError)', async () => {
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch });
    let err: unknown;
    try { await dn.me(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumConnectionError);
  });

  test('client-side timeout → PlatinumTimeoutError', async () => {
    const dn = new Platinum({
      token: 't', apiUrl: 'http://t', timeoutMs: 20,
      fetch: ((url: any, init: any) => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as typeof fetch,
    });
    let err: unknown;
    try { await dn.me(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);
  });
});

describe('cancellation (external AbortSignal)', () => {
  // A fetch that never resolves on its own: it settles ONLY when the signal it
  // was handed aborts (whether that abort came from the SDK's timeout timer or
  // the caller's own signal, unioned via AbortSignal.any). Also handles a
  // signal that was ALREADY aborted before the call — so a pre-aborted signal
  // rejects at once instead of hanging.
  const hangUntilAbort = ((_url: any, init: any) => new Promise((_res, reject) => {
    const fail = () => reject(new DOMException('aborted', 'AbortError'));
    if (init.signal.aborted) return fail();
    init.signal.addEventListener('abort', fail);
  })) as typeof fetch;

  const canceler = (timeoutMs = 60_000) =>
    new Platinum({ token: 't', apiUrl: 'http://t', timeoutMs, fetch: hangUntilAbort });

  test('an external signal aborting mid-flight → PlatinumConnectionError (NOT a timeout)', async () => {
    const ac = new AbortController();
    const dn = canceler();                                  // timer would take 60s — never fires
    const p = dn.request('GET', '/v1/me', undefined, { signal: ac.signal });
    setTimeout(() => ac.abort(), 5);                        // abort while the request is in flight
    let err: unknown;
    try { await p; } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumConnectionError);
    expect(err).toBeInstanceOf(PlatinumError);              // still in the typed family
    expect(err).not.toBeInstanceOf(PlatinumTimeoutError);   // the key distinction
    expect((err as Error).message).toContain('aborted by caller');
  });

  test('a pre-aborted signal rejects immediately with PlatinumConnectionError (no hang)', async () => {
    const ac = new AbortController();
    ac.abort();
    const dn = canceler();
    await expect(dn.request('GET', '/v1/me', undefined, { signal: ac.signal }))
      .rejects.toBeInstanceOf(PlatinumConnectionError);
  });

  test('the timer still wins when the signal never aborts → PlatinumTimeoutError', async () => {
    const ac = new AbortController();                       // handed in but never aborted
    const dn = canceler(15);                                // short timeout → timer fires
    let err: unknown;
    try { await dn.request('GET', '/v1/me', undefined, { signal: ac.signal }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);
    expect(err).not.toBeInstanceOf(PlatinumConnectionError);
  });

  test('no signal → behavior is unchanged (a normal request resolves)', async () => {
    const { dn } = client(() => json(200, { orgId: 'o', role: 'org' }));
    expect((await dn.me()).orgId).toBe('o');
  });

  test('signal threads through sh / runCode / sandboxes.create → each cancels', async () => {
    const dn = canceler();
    const sbx = new Sandbox(dn, 'sbx_1');
    const calls: Array<(s: AbortSignal) => Promise<unknown>> = [
      (s) => sbx.sh('sleep 100', { signal: s }),
      (s) => sbx.runCode('while True: pass', { signal: s }),
      (s) => dn.sandboxes.create({ template: 't' }, { waitForRunning: true, signal: s }),
    ];
    for (const call of calls) {
      const ac = new AbortController();
      const p = call(ac.signal);
      setTimeout(() => ac.abort(), 5);
      await expect(p).rejects.toBeInstanceOf(PlatinumConnectionError);
    }
  });

  test('cancellation is not turned into a retry (fetch is called exactly once)', async () => {
    let hits = 0;
    const ac = new AbortController();
    const dn = new Platinum({
      token: 't', apiUrl: 'http://t', timeoutMs: 60_000,
      fetch: ((_url: any, init: any) => new Promise((_res, reject) => {
        hits++;
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as typeof fetch,
    });
    const p = dn.request('GET', '/v1/me', undefined, { signal: ac.signal });
    setTimeout(() => ac.abort(), 5);
    await expect(p).rejects.toBeInstanceOf(PlatinumConnectionError);
    expect(hits).toBe(1);
  });
});

describe('exec / runCode', () => {
  test('normalizes missing stdout/stderr and exposes check()', async () => {
    const { dn } = client(() => json(200, { result: { ok: true, exit_code: 0 } }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const r = await sbx.exec('true');
    expect(r).toBeInstanceOf(ExecResult);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
    expect(r.check()).toBe(r);
  });

  test('check() throws typed error on non-zero exit', async () => {
    const { dn } = client(() => json(200, { result: { stderr: 'ka-boom', exit_code: 3 } }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const r = await sbx.exec(['false']);
    let err: unknown;
    try { r.check(); } catch (e) { err = e; }
    expect((err as PlatinumError).code).toBe('exec_nonzero_exit');
    expect(String(err)).toContain('ka-boom');
  });

  test('string command passes through unchanged (API wraps in sh -c)', async () => {
    const { dn, calls } = client(() => json(200, { result: { exit_code: 0 } }));
    await new Sandbox(dn, 'sbx_1').exec('echo hi && ls');
    expect(JSON.parse(calls[0].body!).cmd).toBe('echo hi && ls');
  });

  test('runCode omits lang when unset, sends it when set, surfaces duration', async () => {
    const { dn, calls } = client(() => json(200, { stdout: '42', exit_code: 0, duration_ms: 7, lang: 'python' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const r = await sbx.runCode('print(42)');
    expect('lang' in JSON.parse(calls[0].body!)).toBe(false);
    expect(r.duration_ms).toBe(7);
    await sbx.runCode('console.log(1)', { lang: 'node' });
    expect(JSON.parse(calls[1].body!).lang).toBe('node');
  });
});

describe('waits', () => {
  test('waitRunning polls at least once even with timeoutMs <= 0', async () => {
    const { dn } = client(() => json(200, { id: 'sbx_1', state: 'running', name: null, hostId: 'h' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const s = await sbx.waitRunning({ timeoutMs: 0 });
    expect(s.state).toBe('running');
  });

  test('waitState timeout → PlatinumTimeoutError; terminal state → PlatinumError', async () => {
    const { dn } = client(() => json(200, { id: 'sbx_1', state: 'stopping', name: null, hostId: 'h' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    let err: unknown;
    try { await sbx.waitState('stopped', { timeoutMs: 60, intervalMs: 20 }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);

    const failed = client(() => json(200, { id: 'sbx_1', state: 'failed-start', name: null, hostId: 'h' }));
    let err2: unknown;
    try { await new Sandbox(failed.dn, 'sbx_1').waitRunning({ timeoutMs: 100 }); } catch (e) { err2 = e; }
    expect((err2 as PlatinumError).code).toBe('terminal_state');
  });
});

describe('create / list / connect', () => {
  test('waitTimeoutMs alone implies wait_for_state=running', async () => {
    const { dn, calls } = client(() => json(200, { id: 'sbx_1', state: 'running', host_id: 'h' }));
    await dn.sandboxes.create({ template: 't' }, { waitTimeoutMs: 5000 });
    expect(calls[0].url.searchParams.get('wait_for_state')).toBe('running');
    expect(calls[0].url.searchParams.get('wait_timeout_ms')).toBe('5000');
  });

  test('Template instance in spec.image serializes via toImageSpec (no nulls)', async () => {
    const { dn, calls } = client(() => json(200, { id: 'sbx_1', state: 'provisioning', host_id: 'h' }));
    await dn.sandboxes.create({ image: Template.fromAlpineImage('3.20').runCmd('true') });
    const img = JSON.parse(calls[0].body!).image;
    expect(img.base_image).toBe('alpine:3.20');
    expect('entrypoint' in img).toBe(false);
    expect('default_cpu' in img).toBe(false);
  });

  test('connect hydrates name/hostId and 404s on missing sandbox', async () => {
    const { dn } = client((c) => c.url.pathname.endsWith('sbx_ok')
      ? json(200, { id: 'sbx_ok', state: 'running', name: 'web', hostId: 'h9' })
      : json(404, { error: 'gone', code: 'sandbox_not_found' }));
    const sbx = await dn.sandboxes.connect('sbx_ok');
    expect(sbx.name).toBe('web');
    expect(sbx.hostId).toBe('h9');
    expect(dn.sandboxes.connect('sbx_missing')).rejects.toBeInstanceOf(NotFoundError);
  });

  test('iterate walks every page', async () => {
    const pages: Record<string, unknown> = {
      '0': { rows: [{ id: 'a' }, { id: 'b' }], total: 3, has_more: true },
      '2': { rows: [{ id: 'c' }], total: 3, has_more: false },
    };
    const { dn } = client((c) => json(200, pages[c.url.searchParams.get('offset')!]));
    const got: string[] = [];
    for await (const s of dn.sandboxes.iterate({ pageSize: 2 })) got.push(s.id);
    expect(got).toEqual(['a', 'b', 'c']);
  });
});

describe('files / networking params', () => {
  test('files.delete passes recurse only when asked', async () => {
    const { dn, calls } = client(() => json(200, { ok: true }));
    const sbx = new Sandbox(dn, 'sbx_1');
    await sbx.files.delete('/tmp/dir', { recurse: true });
    expect(calls[0].url.searchParams.get('recurse')).toBe('true');
    await sbx.files.delete('/tmp/f');
    expect(calls[1].url.searchParams.has('recurse')).toBe(false);
  });

  test('files.readRange sends offset/limit query + parses X-Total-Bytes and eof header', async () => {
    const { dn, calls } = client(() => new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 206,
      headers: { 'x-total-bytes': '1000', 'x-pt-eof': 'false' },
    }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const r = await sbx.files.readRange('/big.bin', { offset: 512, length: 4 });
    expect(calls[0].url.searchParams.get('path')).toBe('/big.bin');
    expect(calls[0].url.searchParams.get('offset')).toBe('512');
    expect(calls[0].url.searchParams.get('limit')).toBe('4');
    expect(Array.from(r.data)).toEqual([1, 2, 3, 4]);
    expect(r.totalBytes).toBe(1000);
    expect(r.eof).toBe(false);
  });

  test('files.readRange sends offset=0 and derives eof when x-pt-eof header absent', async () => {
    const { dn, calls } = client(() => new Response(new Uint8Array([9, 9]), {
      status: 206,
      headers: { 'x-total-bytes': '2' },
    }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const r = await sbx.files.readRange('/f', { offset: 0, length: 100 });
    expect(calls[0].url.searchParams.get('offset')).toBe('0');   // offset 0 must still be sent
    expect(r.totalBytes).toBe(2);
    expect(r.eof).toBe(true);                                     // 0 + 2 >= 2
  });

  test('files.read (whole file) still sends no offset/limit — ranged path is additive', async () => {
    const { dn, calls } = client(() => new Response(new Uint8Array([7]), { status: 200 }));
    const sbx = new Sandbox(dn, 'sbx_1');
    await sbx.files.read('/x');
    expect(calls[0].url.searchParams.has('offset')).toBe(false);
    expect(calls[0].url.searchParams.has('limit')).toBe(false);
  });

  test('files.exists maps 404 → false and real errors rethrow', async () => {
    const { dn } = client((c) => c.url.searchParams.get('path') === '/there'
      ? json(200, { ok: true, size: 1, mode: 420 })
      : json(404, { error: 'no such file', code: 'not_found' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    expect(await sbx.files.exists('/there')).toBe(true);
    expect(await sbx.files.exists('/nope')).toBe(false);
    const err = client(() => json(500, { error: 'boom', code: 'internal' }));
    expect(new Sandbox(err.dn, 'sbx_1').files.exists('/x')).rejects.toBeInstanceOf(ServerError);
  });

  test('expose sends public/ttl only when set', async () => {
    const { dn, calls } = client(() => json(200, { url: 'u', port: 80, sandbox_id: 'sbx_1', public: true }));
    const sbx = new Sandbox(dn, 'sbx_1');
    await sbx.expose(8080, { public: true, ttlSeconds: 60 });
    expect(JSON.parse(calls[0].body!)).toEqual({ port: 8080, public: true, ttl_seconds: 60 });
    await sbx.expose(8080);
    expect(JSON.parse(calls[1].body!)).toEqual({ port: 8080 });
  });

  test('files.watch parses the SSE stream into typed events', async () => {
    const sse = [
      'event: ready\nid: 1\ndata: ok\n\n',
      'event: change\nid: 2\ndata: {"ts":1,"type":"file","path":"/w/a.txt"}\n\n',
      'event: heartbeat\nid: 3\ndata: ok\n\n',
    ].join('');
    const { dn } = client(() => new Response(new Blob([sse]).stream(), { status: 200 }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const events: string[] = [];
    let changed = '';
    for await (const ev of sbx.files.watch('/w', { maxSeconds: 5 })) {
      events.push(ev.event);
      if (ev.event === 'change') changed = ev.data.path;
    }
    expect(events).toEqual(['ready', 'change', 'heartbeat']);
    expect(changed).toBe('/w/a.txt');
  });
});

describe('Template builder', () => {
  test('toSpec/toImageSpec never emit null/undefined values', () => {
    const t = Template.fromPythonImage('3.12-slim').pipInstall(['fastapi']);
    for (const spec of [t.toSpec({ name: 'x' }), t.toImageSpec()]) {
      for (const [k, v] of Object.entries(spec)) {
        expect(v === null || v === undefined).toBe(false);
      }
    }
    const withEp = Template.fromAlpineImage('3.20').entrypoint('sleep inf');
    expect(withEp.toImageSpec().entrypoint).toBe('sleep inf');
    expect('ready_cmd' in withEp.toImageSpec()).toBe(false);
  });

  test('build() works with a real Platinum instance (routes through request)', async () => {
    const { dn, calls } = client((c) =>
      c.method === 'POST'
        ? json(200, { id: 'tpl_9' })
        : json(200, { id: 'tpl_9', state: 'ready', contentHash: 'abc123' }));
    const r = await Template.fromAlpineImage('3.20').build(dn, { name: 'sdk-unit', wait_ms: 60_000 });
    expect(r.state).toBe('ready');
    // buildLogs/contentHash come straight off the by-id row — no detail re-fetch.
    expect(r.content_hash).toBe('abc123');
    // the POST used the client's apiUrl (the old code fetched 'undefined/…')
    expect(calls[0].url.origin).toBe('http://t');
    // polls the by-id row directly, never the full list
    expect(calls.some((c) => c.method === 'GET' && c.url.pathname === '/v1/templates/tpl_9')).toBe(true);
    expect(calls.some((c) => c.url.pathname === '/v1/templates')).toBe(false);
  });

  test('build() deadline: polls by-id (never the list), throws PlatinumTimeoutError fast', async () => {
    const { dn, calls } = client((c) => c.method === 'POST'
      ? json(200, { id: 'tpl_9' })
      : json(200, { id: 'tpl_9', state: 'building' }));   // perpetually building
    const started = Date.now();
    let err: unknown;
    try { await Template.fromAlpineImage('3.20').build(dn, { name: 'sdk-unit', wait_ms: 250 }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);
    expect(Date.now() - started).toBeLessThan(1500);
    const gets = calls.filter((c) => c.method === 'GET');
    expect(gets.length).toBeGreaterThan(0);
    expect(gets.every((c) => c.url.pathname === '/v1/templates/tpl_9')).toBe(true);
    expect(calls.some((c) => c.url.pathname === '/v1/templates')).toBe(false);
  });
});

describe('signal / timeout ownership (C3)', () => {
  test('files.read: a stalled body times out (own timer spans arrayBuffer())', async () => {
    // Pre-fix this hung forever: request()'s timer was cleared the moment the
    // Response was handed back, before the body was ever read.
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: stalledFetch() });
    const sbx = new Sandbox(dn, 'sbx_1');
    const started = Date.now();
    let err: unknown;
    try { await sbx.files.read('/big', { timeoutMs: 100 }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('files.read: a caller AbortSignal rejects promptly and is NOT a timeout', async () => {
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: stalledFetch() });
    const sbx = new Sandbox(dn, 'sbx_1');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const started = Date.now();
    let err: unknown;
    try { await sbx.files.read('/big', { timeoutMs: 60_000, signal: ac.signal }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumError);              // typed, not a raw AbortError
    expect(err).not.toBeInstanceOf(PlatinumTimeoutError);   // user cancel ≠ timeout
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('files.watch: a stalled stream times out (own timer spans the reader loop)', async () => {
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: stalledFetch() });
    const sbx = new Sandbox(dn, 'sbx_1');
    const started = Date.now();
    let err: unknown;
    try {
      // (maxSeconds + 30) * 1000 → ~100 ms watch deadline for the test.
      const seen: unknown[] = [];
      for await (const ev of sbx.files.watch('/w', { maxSeconds: -29.9 })) seen.push(ev);
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
