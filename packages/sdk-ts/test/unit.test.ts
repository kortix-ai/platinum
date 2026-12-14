// Offline unit tests — every request goes through an injected fetch, so
// `bun test` passes with no control plane, no network, no credentials.
import { describe, test, expect, spyOn } from 'bun:test';
import {
  Platinum, Sandbox, Template, ExecResult,
  PlatinumError, ValidationError, AuthenticationError, ForbiddenError,
  NotFoundError, ConflictError, RateLimitError, ServerError,
  PlatinumTimeoutError, PlatinumConnectionError,
  AtomicReplaceUnsupportedError,
  MAX_EXEC_TIMEOUT_MS, FILE_WRITE_PART_BYTES,
} from '../src/index.js';

type Call = { method: string; url: URL; body?: unknown; headers?: Headers };

/** fetch stub that records calls and answers from a route table. */
function mockFetch(routes: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    const call: Call = { method: init?.method ?? 'GET', url: new URL(String(url)), body: init?.body, headers: new Headers(init?.headers) };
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

test('runCode with a context sends context and reset, and returns results and exception', async () => {
  const { dn, calls } = client(() => json(200, {
    stdout: '', stderr: '', exit_code: 1, lang: 'python', context: 'main', context_started: false,
    results: [{ type: 'text/plain', data: '42' }], exception: { name: 'NameError', value: 'y', traceback: 'tb' },
  }));
  const sbx = new Sandbox(dn, 'sbx_1');
  const r = await sbx.runCode('x + 1', { context: 'main', reset: true });
  expect(JSON.parse(calls[0].body as string)).toEqual({ code: 'x + 1', timeout_ms: 30000, context: 'main', reset: true });
  expect(r.results).toEqual([{ type: 'text/plain', data: '42' }]);
  expect(r.exception?.name).toBe('NameError');
  expect(r.context_started).toBe(false);
  await sbx.runCode('print(1)');
  expect(JSON.parse(calls[1].body as string)).toEqual({ code: 'print(1)', timeout_ms: 30000 });
});

test('createKey, listKeys and revokeKey call the sandbox keys routes', async () => {
  const key = { id: 'key_1', name: 'child', prefix: 'pt_live_ab', scopes: ['sandbox:sbx_1'], sandbox_id: 'sbx_1',
    parent_key_id: 'key_0', created_at: '2026-11-28T00:00:00Z', expires_at: '2026-11-29T00:00:00Z' };
  const { dn, calls } = client((c) =>
    c.method === 'POST' ? json(201, { ...key, token: 'pt_live_ab_cd' })
      : c.method === 'GET' ? json(200, { keys: [key] }) : json(200, { id: 'key_1', revoked: true }));
  const sbx = new Sandbox(dn, 'sbx_1');
  const minted = await sbx.createKey({ name: 'child', expiresAt: new Date('2026-11-29T00:00:00Z') });
  expect(minted.token).toBe('pt_live_ab_cd');
  expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/keys');
  expect(JSON.parse(calls[0].body as string)).toEqual({ name: 'child', expires_at: '2026-11-29T00:00:00.000Z' });
  await sbx.createKey();
  expect(JSON.parse(calls[1].body as string)).toEqual({});
  expect((await sbx.listKeys()).map((k) => k.id)).toEqual(['key_1']);
  expect(await sbx.revokeKey('key_1')).toEqual({ id: 'key_1', revoked: true });
  expect(calls[3].method).toBe('DELETE');
  expect(calls[3].url.pathname).toBe('/v1/sandboxes/sbx_1/keys/key_1');
});

test('setEnv preserves null removals and the server application timing', async () => {
  const receipt = { id: 'sbx_1', env_var_keys: ['KEEP'], applies: 'next_exec', detail: 'new commands see it now' };
  const { dn, calls } = client(() => json(200, receipt));
  expect(await new Sandbox(dn, 'sbx_1').setEnv({ KEEP: 'fixture', REMOVE: null })).toEqual(receipt);
  expect(calls).toHaveLength(1);
  expect(calls[0].method).toBe('PATCH');
  expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/env');
  expect(JSON.parse(calls[0].body as string)).toEqual({ env: { KEEP: 'fixture', REMOVE: null } });
});

test('sandboxes.create never sends the deprecated `type` field', async () => {
  const { dn, calls } = client(() => json(200, { id: 'sbx_1', state: 'provisioning', host_id: 'h', warm: true }));
  const sbx = await dn.sandboxes.create({ template: 't', type: 'ephemeral', auto_stop_minutes: 5 });
  expect(JSON.parse(calls[0].body as string)).toEqual({ template: 't', auto_stop_minutes: 5 });
  expect('warm' in sbx).toBe(false);
});

test('expose({ protocol: "tcp" }) sends the protocol and returns the raw TCP address', async () => {
  const res = { port: 25565, url: 'tcp://25565-x.sbx.platinum.dev:20001', public: true, protocol: 'tcp', host: '25565-x.sbx.platinum.dev', public_port: 20001, sandbox_id: 'sbx_1' };
  const { dn, calls } = client(() => json(200, res));
  const sbx = new Sandbox(dn, 'sbx_1');
  const out = await sbx.expose(25565, { protocol: 'tcp' });
  expect(JSON.parse(calls[0].body as string)).toEqual({ port: 25565, protocol: 'tcp' });
  expect([out.host, out.public_port]).toEqual(['25565-x.sbx.platinum.dev', 20001]);
  expect(sbx.exposedUrl(25565)).toBe('tcp://25565-x.sbx.platinum.dev:20001');
  await sbx.expose(8080);
  expect(JSON.parse(calls[1].body as string)).toEqual({ port: 8080 });
  await sbx.expose(25565, { protocol: 'tcp', proxyProtocol: true });
  expect(JSON.parse(calls[2].body as string)).toEqual({ port: 25565, protocol: 'tcp', proxy_protocol: true });
});

describe('resource ids stay inside one URL segment', () => {
  const invalid = ['.', '..', '../templates/tpl_victim', '%2e%2e', '%252e%252e', 'a/b', 'a\\b', 'a?b', 'a#b', 'a\n', 'a\0'];

  for (const id of invalid) {
    test(`rejects ${JSON.stringify(id)} before fetch`, async () => {
      const { dn, calls } = client(() => json(200, {}));
      await expect(dn.sandboxes.delete(id)).rejects.toMatchObject({
        name: 'ValidationError', code: 'invalid_resource_id', status: 0,
      });
      expect(calls).toHaveLength(0);
    });
  }

  test('covers nested ids while preserving valid routes and low-level request', async () => {
    const { dn, calls } = client(() => json(200, {}));
    await expect(dn.webhooks.retryDelivery('wh_1', '../sandboxes/sbx_victim'))
      .rejects.toMatchObject({ code: 'invalid_resource_id' });
    await expect(dn.secrets.get('..'))
      .rejects.toMatchObject({ code: 'invalid_resource_id' });
    await expect(new Sandbox(dn, 'sbx_1').secrets.detach('..'))
      .rejects.toMatchObject({ code: 'invalid_resource_id' });
    await expect(new Sandbox(dn, 'sbx_1').unexpose('..' as unknown as number))
      .rejects.toMatchObject({ code: 'invalid_port' });
    expect(calls).toHaveLength(0);

    await dn.sandboxes.delete('sbx_valid-1');
    expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_valid-1');

    // The expert escape hatch still accepts a complete caller-owned path.
    await dn.request('GET', '/v1/templates/by-name', undefined, { query: { name: 'x' } });
    expect(calls[1].url.pathname).toBe('/v1/templates/by-name');
  });
});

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
    const prevP = process.env.PLATINUM_API_URL;
    try {
      expect(new Platinum({ token: 't', url: 'http://a//' }).apiUrl).toBe('http://a');
      process.env.PT_API_URL = '';
      delete process.env.PLATINUM_API_URL;
      expect(new Platinum({ token: 't' }).apiUrl).toBe('https://api.platinum.dev');
      process.env.PLATINUM_API_URL = 'http://p/';
      expect(new Platinum({ token: 't' }).apiUrl).toBe('http://p');
    } finally {
      if (prev === undefined) delete process.env.PT_API_URL; else process.env.PT_API_URL = prev;
      if (prevP === undefined) delete process.env.PLATINUM_API_URL; else process.env.PLATINUM_API_URL = prevP;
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
    const m = mockFetch(() => json(429, { error: 'slow', code: 'rate_limited' }, { 'retry-after': '17' }));
    const dn = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: m.fetch, retries: 0 });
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

// A hosted exec is cut by the edge long before the SDK's own ceiling: measured
// against the hosted API, `sleep 30` returned in 30.2s while `sleep 110` died at
// 90.2s with an HTML 504 — no JSON, no `code`. The SDK does NOT refuse an
// over-budget `timeoutMs`: everything up to ~90s works today, and a generous
// deadline on a command that finishes in seconds must keep working. It sends
// what the caller asked for and reports what the API says actually applied.
describe('an over-budget exec deadline is sent, not refused, and the clamp is readable', () => {
  const over = MAX_EXEC_TIMEOUT_MS + 1;

  test('the budget is the edge cut minus dispatch headroom', () => {
    expect(MAX_EXEC_TIMEOUT_MS).toBe(85_000);
    expect(MAX_EXEC_TIMEOUT_MS).toBeLessThan(90_000);   // measured cut
  });

  for (const [name, call] of [
    ['exec',    (sbx: Sandbox) => sbx.exec(['sleep', '110'], { timeoutMs: over })],
    ['sh',      (sbx: Sandbox) => sbx.sh('sleep 110', { timeoutMs: over })],
  ] as const) {
    test(`${name} sends the requested timeout and surfaces the clamp`, async () => {
      const { dn, calls } = client(() => json(200, {
        result: { exit_code: -1, error: 'timeout' },
        timeout_ms: MAX_EXEC_TIMEOUT_MS, timeout_ms_clamped: true,
      }));
      const r = await call(new Sandbox(dn, 'sbx_1'));
      expect(JSON.parse(calls[0]!.body as string).timeout_ms).toBe(over);
      expect(r.timeout_ms).toBe(MAX_EXEC_TIMEOUT_MS);
      expect(r.timeout_ms_clamped).toBe(true);
      // And it is a normal ExecResult, not a thrown ValidationError.
      expect(r.exit_code).toBe(-1);
      expect(r.error).toBe('timeout');
    });
  }

  test('runCode reports the clamp too', async () => {
    const { dn, calls } = client(() => json(200, {
      stdout: '', exit_code: -1, lang: 'python',
      timeout_ms: MAX_EXEC_TIMEOUT_MS, timeout_ms_clamped: true,
    }));
    const r = await new Sandbox(dn, 'sbx_1').runCode('time.sleep(110)', { timeoutMs: 300_000 });
    expect(JSON.parse(calls[0]!.body as string).timeout_ms).toBe(300_000);
    expect(r.timeout_ms).toBe(MAX_EXEC_TIMEOUT_MS);
    expect(r.timeout_ms_clamped).toBe(true);
  });

  test('an in-budget call is unchanged: timeout sent verbatim, no clamp reported', async () => {
    const { dn, calls } = client(() => json(200, { result: { stdout: 'ok', exit_code: 0 } }));
    const r = await new Sandbox(dn, 'sbx_1').exec(['sleep', '60'], { timeoutMs: MAX_EXEC_TIMEOUT_MS });
    expect(r.stdout).toBe('ok');
    expect(JSON.parse(calls[0]!.body as string).timeout_ms).toBe(MAX_EXEC_TIMEOUT_MS);
    expect(r.timeout_ms).toBeUndefined();
    expect(r.timeout_ms_clamped).toBeUndefined();
  });

  test('the default is untouched', async () => {
    const { dn, calls } = client(() => json(200, { result: { exit_code: 0 } }));
    await new Sandbox(dn, 'sbx_1').exec('true');
    expect(JSON.parse(calls[0]!.body as string).timeout_ms).toBe(30_000);
  });
});

// Since 2026-12-05 the API answers an exec whose timeout_ms is over
// MAX_EXEC_TIMEOUT_MS as a stream: 200 at once, a space every 15 s while the
// command runs, then the JSON body (header x-pt-exec-streamed: 1). JSON allows
// leading whitespace, so the SDK reads it like any other answer — pinned here
// so a stricter parser cannot creep in.
describe('a streamed exec answer (keepalive whitespace, then JSON)', () => {
  const streamed = (...chunks: string[]) => new Response(new ReadableStream<Uint8Array>({
    async start(c) {
      for (const chunk of chunks) { c.enqueue(new TextEncoder().encode(chunk)); await new Promise((r) => setTimeout(r, 5)); }
      c.close();
    },
  }), { status: 200, headers: { 'content-type': 'application/json', 'x-pt-exec-streamed': '1' } });

  test('parses as the result', async () => {
    const { dn, calls } = client(() => streamed(' ', ' ', ' ', JSON.stringify({ result: { ok: true, stdout: 'done\n', exit_code: 0 } })));
    const r = await new Sandbox(dn, 'sbx_1').sh('sleep 100; echo done', { timeoutMs: 150_000 });
    expect(JSON.parse(calls[0]!.body as string).timeout_ms).toBe(150_000);
    expect(r.stdout).toBe('done\n');
    expect(r.exit_code).toBe(0);
    expect(r.timeout_ms_clamped).toBeUndefined();
  });

  test('an error in the body is thrown with the body attached', async () => {
    const { dn } = client(() => streamed(' ', JSON.stringify({ error: 'the command ran, but its output … is larger', code: 'output_too_large', max_bytes: 16777216 })));
    let err: unknown;
    try { await new Sandbox(dn, 'sbx_1').exec(['sh', '-c', 'yes'], { timeoutMs: 150_000 }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumError);
    expect((err as PlatinumError).code).toBe('exec_failed');
    expect(((err as PlatinumError).body as any).code).toBe('output_too_large');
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

// The API caps a `?wait_for_state=` hold at 60 s and then answers with
// whatever state the row is in. Found on a rig (2026-10-14): a first boot of an
// S3-chunked template took longer than that, so
// `create(spec, { waitForRunning: true, waitTimeoutMs: 180_000 })` resolved with
// a `provisioning` sandbox and the next files.write got 409 sandbox_not_running.
// Each mocked response advances a fake clock by the time that call would have
// taken on the wire, so these cover minutes of simulated time.
describe('waited lifecycle calls outlive the server 60 s hold', () => {
  function rig(script: Array<{ state: string; ms: number; errorMessage?: string }>) {
    let now = 1_000_000;
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    let i = 0;
    const { dn, calls } = client((c) => {
      const step = script[Math.min(i++, script.length - 1)];
      now += step.ms;
      const row = { id: 'sbx_1', state: step.state, name: null, hostId: 'h', host_id: 'h', errorMessage: step.errorMessage ?? null };
      return json(c.method === 'POST' ? 201 : 200, row);
    });
    return { dn, calls, restore: () => clock.mockRestore() };
  }
  const opts = { waitForRunning: true, waitTimeoutMs: 180_000 };

  test('running within the first hold → one request', async () => {
    const r = rig([{ state: 'running', ms: 5_000 }]);
    try {
      const sbx = await r.dn.sandboxes.create({ template: 't' }, opts);
      expect(sbx.id).toBe('sbx_1');
      expect(r.calls).toHaveLength(1);
      expect(r.calls[0].url.searchParams.get('wait_timeout_ms')).toBe('180000');
    } finally { r.restore(); }
  });

  test('still provisioning after the 60 s hold → keeps waiting until running', async () => {
    const r = rig([{ state: 'provisioning', ms: 60_000 }, { state: 'provisioning', ms: 50_000 }, { state: 'running', ms: 10_000 }]);
    try {
      await r.dn.sandboxes.create({ template: 't' }, opts);
      expect(r.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
        'POST /v1/sandboxes', 'GET /v1/sandboxes/sbx_1', 'GET /v1/sandboxes/sbx_1',
      ]);
    } finally { r.restore(); }
  });

  test('never running → PlatinumTimeoutError naming the sandbox and last state', async () => {
    const r = rig([{ state: 'provisioning', ms: 60_000 }, { state: 'provisioning', ms: 60_000 }, { state: 'provisioning', ms: 60_000 }]);
    try {
      const err = await r.dn.sandboxes.create({ template: 't' }, opts).catch((e) => e);
      expect(err).toBeInstanceOf(PlatinumTimeoutError);
      expect(err.message).toContain('sbx_1');
      expect(err.message).toContain('provisioning');
    } finally { r.restore(); }
  });

  test('terminal state → throws at once with the server error message', async () => {
    const r = rig([{ state: 'provisioning', ms: 60_000 }, { state: 'failed-provision', ms: 100, errorMessage: 'image pull failed' }]);
    try {
      const err = await r.dn.sandboxes.create({ template: 't' }, opts).catch((e) => e);
      expect(err).toBeInstanceOf(PlatinumError);
      expect(err).not.toBeInstanceOf(PlatinumTimeoutError);
      expect(err.code).toBe('terminal_state');
      expect(err.message).toContain('failed-provision: image pull failed');
      expect(r.calls).toHaveLength(2);
    } finally { r.restore(); }
  });

  // Real time, no fake clock: these assert that the wait stops promptly.
  test('signal aborted after the POST → rejects at once, never polls into a running sandbox', async () => {
    const ac = new AbortController();
    const { dn, calls } = client((c) => {
      if (c.method === 'POST') { ac.abort(); return json(201, { id: 'sbx_1', state: 'provisioning', host_id: 'h' }); }
      return json(200, { id: 'sbx_1', state: 'running', name: null, hostId: 'h' });
    });
    const err = await dn.sandboxes.create({ template: 't' }, { waitForRunning: true, waitTimeoutMs: 10_000, signal: ac.signal })
      .catch((e) => e);
    expect(err).toBeInstanceOf(PlatinumConnectionError);
    expect(err.message).toContain('aborted');
    expect(calls.map((c) => c.method)).toEqual(['POST']);
  });

  test('signal aborted mid-poll → rejects promptly even if the transport ignores the abort', async () => {
    const ac = new AbortController();
    let gets = 0;
    const { dn } = client(async (c) => {
      if (c.method === 'POST') return json(201, { id: 'sbx_1', state: 'provisioning', host_id: 'h' });
      gets++;
      if (gets === 1) setTimeout(() => ac.abort(), 10);
      await new Promise((r) => setTimeout(r, 500));          // never looks at its signal
      return json(200, { id: 'sbx_1', state: 'running', name: null, hostId: 'h' });
    });
    const t0 = Date.now();
    const err = await dn.sandboxes.create({ template: 't' }, { waitForRunning: true, waitTimeoutMs: 10_000, signal: ac.signal })
      .catch((e) => e);
    expect(err).toBeInstanceOf(PlatinumConnectionError);
    expect(Date.now() - t0).toBeLessThan(300);
    expect(gets).toBe(1);
  });

  test('a slow poll cannot overrun waitTimeoutMs → PlatinumTimeoutError near the deadline', async () => {
    const { dn, calls } = client(async (c) => {
      if (c.method === 'POST') return json(201, { id: 'sbx_1', state: 'provisioning', host_id: 'h' });
      await new Promise((r) => setTimeout(r, 300));          // answers `running`, but too late
      return json(200, { id: 'sbx_1', state: 'running', name: null, hostId: 'h' });
    });
    const t0 = Date.now();
    const err = await dn.sandboxes.create({ template: 't' }, { waitForRunning: true, waitTimeoutMs: 40 }).catch((e) => e);
    const elapsed = Date.now() - t0;
    expect(err).toBeInstanceOf(PlatinumTimeoutError);
    expect(err.message).toContain('provisioning');
    expect(elapsed).toBeLessThan(200);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
  });

  test('POST already used the whole budget → times out without another poll', async () => {
    const r = rig([{ state: 'starting', ms: 30_000 }]);
    try {
      const err = await new Sandbox(r.dn, 'sbx_1').start({ waitForRunning: true, waitTimeoutMs: 30_000 }).catch((e) => e);
      expect(err).toBeInstanceOf(PlatinumTimeoutError);
      expect(err.message).toContain('starting');
      expect(r.calls.map((c) => c.method)).toEqual(['POST']);
    } finally { r.restore(); }
  });

  test('start({ waitForRunning }) has the same continuation', async () => {
    const r = rig([{ state: 'starting', ms: 60_000 }, { state: 'running', ms: 10_000 }]);
    try {
      const out = await new Sandbox(r.dn, 'sbx_1').start({ waitForRunning: true, waitTimeoutMs: 120_000 });
      expect(out.state).toBe('running');
      expect(r.calls.map((c) => c.method)).toEqual(['POST', 'GET']);
    } finally { r.restore(); }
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

  test('an atomic write goes to its own route, and replaceFile is that write', async () => {
    const { dn, calls } = client(() => json(200, { ok: true, size: 1, mode: '644' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    await sbx.files.write('/x', 'hi');
    await sbx.files.write('/x', 'hi', { atomic: false });
    await sbx.files.write('/x', 'hi', { atomic: true });
    await sbx.files.replaceFile('/x', 'hi');
    // A DIFFERENT path, not a query flag: an old control plane would ignore the
    // flag and answer a plain in-place write with 200.
    expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/files');
    expect(calls[1].url.pathname).toBe('/v1/sandboxes/sbx_1/files');
    expect(calls[2].url.pathname).toBe('/v1/sandboxes/sbx_1/files/atomic');
    // And the old path never grows a new query key.
    expect(calls[0].url.searchParams.has('atomic')).toBe(false);
    expect(calls[2].url.searchParams.has('atomic')).toBe(false);
    // replaceFile IS write(atomic:true) — same method, same URL, same body.
    expect(calls[3].url.toString()).toBe(calls[2].url.toString());
    expect(calls[3].method).toBe(calls[2].method);
    expect(calls[3].body).toBe(calls[2].body);
  });

  test('an older control plane without the atomic route raises instead of succeeding', async () => {
    // Exactly what a CP that predates atomic replace does: the /files route is
    // there and answers 200, the /files/atomic route does not exist at all.
    const { dn, calls } = client((c) => c.url.pathname.endsWith('/files/atomic')
      ? json(404, { error: 'no such route', code: 'not_found' })
      : json(200, { ok: true, size: 2, mode: '644' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    await expect(sbx.files.replaceFile('/x', 'hi')).rejects.toMatchObject({
      name: 'AtomicReplaceUnsupportedError', status: 404, code: 'atomic_replace_unsupported',
    });
    await expect(sbx.files.write('/x', 'hi', { atomic: true })).rejects.toBeInstanceOf(AtomicReplaceUnsupportedError);
    // The point of the whole design: nothing was written in place behind the
    // caller's back, because the request could not be mistaken for a plain one.
    expect(calls.every((c) => c.url.pathname.endsWith('/files/atomic'))).toBe(true);
    // The plain write still works against that same old control plane.
    await sbx.files.write('/x', 'hi');
    expect(calls[2].url.pathname).toBe('/v1/sandboxes/sbx_1/files');
  });

  test('a missing sandbox stays a NotFoundError on the atomic route', async () => {
    const { dn } = client(() => json(404, { error: 'sandbox not found', code: 'sandbox_not_found' }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const e = await sbx.files.replaceFile('/x', 'hi').catch((x) => x);
    expect(e).toBeInstanceOf(NotFoundError);
    expect(e).not.toBeInstanceOf(AtomicReplaceUnsupportedError);
  });

  test('a sandbox whose agent predates atomic replace surfaces the 409 code', async () => {
    const { dn } = client(() => json(409, {
      error: "this sandbox's in-VM agent predates atomic replace, so atomic=true is not available on it",
      code: 'atomic_write_unsupported',
      agent_error: 'unknown op: replace_file',
    }));
    const sbx = new Sandbox(dn, 'sbx_1');
    await expect(sbx.files.replaceFile('/x', 'hi')).rejects.toMatchObject({
      name: 'ConflictError', status: 409, code: 'atomic_write_unsupported',
    });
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

  test('stateful() sends capture, capture_condition and capture_env to from-spec', async () => {
    const plain = Template.fromAlpineImage('3.20').toSpec({ name: 'plain' });
    expect('capture' in plain).toBe(false);
    expect('capture_condition' in plain).toBe(false);
    const spec = Template.fromAlpineImage('3.20')
      .entrypoint('sh /app/serve.sh')
      .stateful({ cmd: 'test -f /tmp/ready', timeoutSec: 300 }, { PROJECT: 'p1' })
      .toSpec({ name: 'warm' });
    expect(spec.capture).toBe('stateful');
    expect(spec.capture_condition).toEqual({ cmd: 'test -f /tmp/ready', timeoutSec: 300 });
    expect(spec.capture_env).toEqual({ PROJECT: 'p1' });
    const bare = Template.fromAlpineImage('3.20').stateful().toSpec({ name: 'warm-now' });
    expect(bare.capture).toBe('stateful');
    expect('capture_condition' in bare).toBe(false);

    const { dn, calls } = client((c) =>
      c.method === 'POST' ? json(202, { id: 'tpl_w' }) : json(200, { id: 'tpl_w', state: 'ready' }));
    await Template.fromAlpineImage('3.20').stateful({ http: { port: 8000, path: '/health' } })
      .build(dn, { name: 'warm-http', wait_ms: 60_000 });
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url.pathname).toBe('/v1/templates/from-spec');
    expect(JSON.parse(post.body as string).capture_condition).toEqual({ http: { port: 8000, path: '/health' } });
  });

  test('stateful() refuses an inline image instead of dropping the capture', () => {
    expect(() => Template.fromAlpineImage('3.20').stateful().toImageSpec()).toThrow(/inline image cannot be captured/);
  });

  test('containerRuntime emits the explicit guest kernel module capability', () => {
    const spec = Template.fromNodeImage('22-bookworm')
      .containerRuntime()
      .toSpec({ name: 'ci-worker' });
    expect(spec.steps).toContainEqual({ op: 'kernel_modules', profile: 'container' });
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

describe('secrets', () => {
  const SECRET = {
    id: 'sec_01J', name: 'stripe', description: 'live key', current_gen: 3,
    allow: ['api.stripe.com'], headers: ['authorization'], on_echo: 'block',
    created_at: '2026-07-29T00:00:00.000Z', created_by: 'usr_1', last_used_at: null,
  };
  const BINDING = {
    id: 'sb_01J', sandbox_id: 'sbx_1', secret_id: 'sec_01J', env_name: 'STRIPE',
    created_at: '2026-07-29T00:00:00.000Z', revoked_at: null,
  };

  test('create posts name/value/allow/headers and returns metadata', async () => {
    const { dn, calls } = client(() => json(201, SECRET));
    const s = await dn.secrets.create({
      name: 'stripe', value: 'sk_live_x', allow: ['api.stripe.com'], headers: ['authorization'],
    });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url.pathname).toBe('/v1/secrets');
    expect(JSON.parse(calls[0].body!)).toEqual({
      name: 'stripe', value: 'sk_live_x', allow: ['api.stripe.com'], headers: ['authorization'],
    });
    expect(s.name).toBe('stripe');
    expect(s.current_gen).toBe(3);
  });

  test('optional create fields are omitted when unset', async () => {
    const { dn, calls } = client(() => json(201, SECRET));
    await dn.secrets.create({ name: 'a', value: 'v', allow: ['h.example.com'], headers: ['x-key'] });
    const body = JSON.parse(calls[0].body!);
    expect('description' in body).toBe(false);
    expect('on_echo' in body).toBe(false);
  });

  test('a wildcard allow entry is refused before the request goes out', async () => {
    const { dn, calls } = client(() => json(201, SECRET));
    for (const bad of ['*.s3.amazonaws.com', '*', 'api.*.com']) {
      let err: unknown;
      try { await dn.secrets.create({ name: 'a', value: 'v', allow: [bad], headers: ['x'] }); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(PlatinumError);
      expect((err as PlatinumError).code).toBe('wildcard_allow_forbidden');
    }
    // update() guards the same field for the same reason
    let err: unknown;
    try { await dn.secrets.update('sec_01J', { allow: ['*.r2.dev'] }); } catch (e) { err = e; }
    expect((err as PlatinumError).code).toBe('wildcard_allow_forbidden');
    expect(calls.length).toBe(0);                       // nothing ever hit the wire
  });

  test('an empty allow list is refused (a secret with no destination is unspendable)', async () => {
    const { dn, calls } = client(() => json(201, SECRET));
    let err: unknown;
    try { await dn.secrets.create({ name: 'a', value: 'v', allow: [], headers: ['x'] }); } catch (e) { err = e; }
    expect((err as PlatinumError).code).toBe('invalid_allow');
    expect(calls.length).toBe(0);
  });

  test('list normalizes both page shapes to { items, total, cursor }', async () => {
    const wire = client(() => json(200, { rows: [SECRET], next_cursor: 'sec_01H', limit: 50 }));
    const a = await wire.dn.secrets.list({ limit: 2, cursor: 'sec_01K' });
    expect(wire.calls[0].url.searchParams.get('limit')).toBe('2');
    expect(wire.calls[0].url.searchParams.get('cursor')).toBe('sec_01K');
    expect(a.items.map((s) => s.id)).toEqual(['sec_01J']);
    expect(a.cursor).toBe('sec_01H');

    const contract = client(() => json(200, { items: [SECRET], total: 1, cursor: null }));
    const b = await contract.dn.secrets.list();
    expect(b.items.length).toBe(1);
    expect(b.total).toBe(1);
    expect(b.cursor).toBeNull();
  });

  test('get returns metadata plus bindings; rotate/update/delete/bind/unbind hit the right routes', async () => {
    const { dn, calls } = client((c) => {
      if (c.url.pathname === '/v1/secrets/sec_01J' && c.method === 'GET') return json(200, { ...SECRET, bindings: [BINDING] });
      if (c.url.pathname === '/v1/secrets/sec_01J' && c.method === 'DELETE') return json(200, { id: 'sec_01J', name: 'stripe', deleted: true, value_erased: true });
      if (c.url.pathname === '/v1/secrets/bindings') return json(201, BINDING);
      if (c.url.pathname === '/v1/secrets/bindings/sb_01J') return json(200, { ...BINDING, revoked_at: '2026-07-29T01:00:00.000Z' });
      return json(200, SECRET);
    });

    const detail = await dn.secrets.get('sec_01J');
    expect(detail.bindings.map((b) => b.env_name)).toEqual(['STRIPE']);

    await dn.secrets.rotate('sec_01J', 'sk_live_new');
    expect(calls[1].method).toBe('POST');
    expect(calls[1].url.pathname).toBe('/v1/secrets/sec_01J/versions');
    expect(JSON.parse(calls[1].body!)).toEqual({ value: 'sk_live_new' });

    await dn.secrets.update('sec_01J', { description: 'd', headers: ['x-api-key'] });
    expect(calls[2].method).toBe('PATCH');
    expect(JSON.parse(calls[2].body!)).toEqual({ description: 'd', headers: ['x-api-key'] });

    const del = await dn.secrets.delete('sec_01J');
    expect(del.value_erased).toBe(true);

    // The pre-`alias` spelling still works, and both go on the wire, equal.
    const b = await dn.secrets.bind({ sandbox_id: 'sbx_1', secret: 'stripe', env_name: 'STRIPE' });
    expect(JSON.parse(calls[4].body!)).toEqual({ sandbox_id: 'sbx_1', secret: 'stripe', alias: 'STRIPE', env_name: 'STRIPE' });
    expect(b.id).toBe('sb_01J');
    expect(b.alias).toBe('STRIPE');

    const u = await dn.secrets.unbind('sb_01J');
    expect(calls[5].method).toBe('DELETE');
    expect(u.revoked_at).toBe('2026-07-29T01:00:00.000Z');
  });

  test('update sends name — a rename is reachable through the SDK', async () => {
    const { dn, calls } = client(() => json(200, { ...SECRET, name: 'stripe-live' }));
    const s = await dn.secrets.update('sec_01J', { name: 'stripe-live', description: 'd' });
    expect(calls[0].method).toBe('PATCH');
    expect(JSON.parse(calls[0].body!)).toEqual({ name: 'stripe-live', description: 'd' });
    expect(s.name).toBe('stripe-live');
  });

  // The unbind `warning` is the ONLY signal that the revoke left the sandbox's
  // datapath failing closed. A projection that drops it turns a broken egress
  // policy into a silent success.
  test('unbind carries `warning` through, and omits the key when there is none', async () => {
    const WARNING = 'the credential is revoked, but the host did not accept the updated egress policy — '
      + 'requests from this sandbox to that hostname will fail closed until the policy is re-applied';
    const warned = client(() => json(200, { ...BINDING, revoked_at: '2026-07-29T01:00:00.000Z', warning: WARNING }));
    const u = await warned.dn.secrets.unbind('sb_01J');
    expect(u.warning).toBe(WARNING);

    const clean = client(() => json(200, { ...BINDING, revoked_at: '2026-07-29T01:00:00.000Z' }));
    const c = await clean.dn.secrets.unbind('sb_01J');
    expect(c.warning).toBeUndefined();
    expect('warning' in c).toBe(false);

    // An empty string is not a warning — it must not read as truthy-adjacent.
    const blank = client(() => json(200, { ...BINDING, warning: '' }));
    expect('warning' in (await blank.dn.secrets.unbind('sb_01J'))).toBe(false);

    // bind() shares the projection and simply never sees the field.
    const bound = client(() => json(201, BINDING));
    expect('warning' in (await bound.dn.secrets.bind({ sandbox_id: 'sbx_1', secret: 'a', env_name: 'A' }))).toBe(false);
  });

  // ── attach at create, and the per-sandbox set ───────────────────────────

  test('create serializes `secrets` entry by entry — a stray key never rides along', async () => {
    const { dn, calls } = client(() => json(201, { id: 'sbx_1', state: 'provisioning', host_id: 'h1' }));
    await dn.sandboxes.create({
      template: 'pt-base',
      secrets: ['stripe-live', { secret: 'openai', alias: 'oa', header: 'authorization' },
        { secret: 'anthropic', extra: 'ignored' } as never],
    });
    expect(JSON.parse(calls[0].body!).secrets).toEqual([
      'stripe-live',
      { secret: 'openai', alias: 'oa', header: 'authorization' },
      { secret: 'anthropic' },
    ]);
  });

  test('create omits `secrets` entirely when none are asked for', async () => {
    const { dn, calls } = client(() => json(201, { id: 'sbx_1', state: 'provisioning', host_id: 'h1' }));
    await dn.sandboxes.create({ template: 'pt-base' });
    expect('secrets' in JSON.parse(calls[0].body!)).toBe(false);
  });

  test('sbx.secrets list/set/detach hit the three routes and project the read model', async () => {
    const STATE = {
      sandbox_id: 'sbx_1', epoch: 4, leased_epoch: 3, state: 'arming',
      implied_egress: { domains: ['api.stripe.com'], rules: { 'api.stripe.com': ['authorization'] }, proxy: true },
      secrets: [{
        binding_id: 'sb_01J', secret_id: 'sec_01J', secret_name: 'stripe', alias: 'stripe',
        env_name: 'stripe', hosts: ['api.stripe.com'], header: 'authorization',
        on_echo: 'block', gen: 3, state: 'arming',
      }],
    };
    const { dn, calls } = client(() => json(200, STATE));
    const sbx = new Sandbox(dn, 'sbx_1');

    const got = await sbx.secrets.list();
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/secrets');
    expect(got.state).toBe('arming');
    expect(got.epoch).toBe(4);
    expect(got.leased_epoch).toBe(3);
    expect(got.implied_egress.domains).toEqual(['api.stripe.com']);
    expect(got.secrets[0].alias).toBe('stripe');
    expect(got.secrets[0].env_name).toBe('stripe');      // one field, both spellings
    expect(got.secrets[0].header).toBe('authorization');

    await sbx.secrets.set(['stripe-live', { secret: 'openai', header: 'authorization' }]);
    expect(calls[1].method).toBe('PUT');
    expect(calls[1].url.pathname).toBe('/v1/sandboxes/sbx_1/secrets');
    expect(JSON.parse(calls[1].body!)).toEqual({
      secrets: ['stripe-live', { secret: 'openai', header: 'authorization' }],
    });

    // The empty set is a real instruction (detach everything), not a no-op that
    // gets dropped for being falsy.
    await sbx.secrets.set([]);
    expect(JSON.parse(calls[2].body!)).toEqual({ secrets: [] });

    await sbx.secrets.detach('stripe');
    expect(calls[3].method).toBe('DELETE');
    expect(calls[3].url.pathname).toBe('/v1/sandboxes/sbx_1/secrets/stripe');
  });

  test('detach encodes the alias into ONE path segment, and carries `warning`', async () => {
    const WARNING = 'the credential is revoked, but the host did not accept the updated egress policy';
    const { dn, calls } = client(() => json(200, {
      sandbox_id: 'sbx_1', epoch: 5, leased_epoch: 4, state: 'armed',
      implied_egress: { domains: [], rules: {}, proxy: false }, secrets: [], warning: WARNING,
    }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const r = await sbx.secrets.detach('a/../../secrets');
    expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/secrets/a%2F..%2F..%2Fsecrets');
    expect(r.warning).toBe(WARNING);

    const clean = client(() => json(200, {
      sandbox_id: 'sbx_1', epoch: 5, leased_epoch: 5, state: 'armed',
      implied_egress: { domains: [], rules: {}, proxy: false }, secrets: [],
    }));
    expect('warning' in (await new Sandbox(clean.dn, 'sbx_1').secrets.detach('a'))).toBe(false);
  });

  test('an unknown `state` degrades to unavailable, never to armed', async () => {
    // Fail closed on a value this client does not understand: reading a
    // future/garbled state as "spend it" is the one wrong direction.
    const { dn } = client(() => json(200, {
      sandbox_id: 'sbx_1', epoch: 1, leased_epoch: 1, state: 'who-knows',
      implied_egress: {}, secrets: [{ binding_id: 'b', secret_id: 's', alias: 'a', state: 'nonsense' }],
    }));
    const r = await new Sandbox(dn, 'sbx_1').secrets.list();
    expect(r.state).toBe('unavailable');
    expect(r.secrets[0].state).toBe('unavailable');
    expect(r.implied_egress.proxy).toBe(false);
  });

  test('bind takes `alias`, still takes `env_name`, and refuses a disagreement or neither', async () => {
    const { dn, calls } = client(() => json(201, { ...BINDING, alias: 'stripe', env_name: 'stripe', header: 'authorization' }));
    const b = await dn.secrets.bind({ sandbox_id: 'sbx_1', secret: 'stripe', alias: 'stripe' });
    expect(JSON.parse(calls[0].body!)).toEqual({ sandbox_id: 'sbx_1', secret: 'stripe', alias: 'stripe', env_name: 'stripe' });
    expect(b.alias).toBe('stripe');
    expect(b.header).toBe('authorization');

    let clash: unknown;
    try { await dn.secrets.bind({ sandbox_id: 'sbx_1', secret: 'stripe', alias: 'a', env_name: 'b' }); } catch (e) { clash = e; }
    expect((clash as PlatinumError).code).toBe('alias_conflict');

    let missing: unknown;
    try { await dn.secrets.bind({ sandbox_id: 'sbx_1', secret: 'stripe' }); } catch (e) { missing = e; }
    expect((missing as PlatinumError).code).toBe('alias_required');
    expect(calls.length).toBe(1);        // neither refusal reached the wire
  });

  test('ids are encoded into ONE path segment', async () => {
    const { dn, calls } = client(() => json(200, SECRET));
    await dn.secrets.get('sec_x/../sandboxes');
    expect(calls[0].url.pathname).toBe('/v1/secrets/sec_x%2F..%2Fsandboxes');
  });

  // The product guarantee, pinned at the client boundary: no method on this
  // SDK can hand a caller a secret value, even when the response body carries
  // one. Any new secrets method must appear here.
  test('NO method returns a value, a placeholder, or a ciphertext — even if the API sends one', async () => {
    const POISON = {
      value: 'sk_live_LEAKED', secret_value: 'sk_live_LEAKED', plaintext: 'sk_live_LEAKED',
      placeholder: 'pt_secret_0123456789ABCDEFGHJKMNPQRS', value_enc: { v: 2, c: 'sk_live_LEAKED' },
    };
    const { dn } = client((c) => {
      if (c.url.pathname === '/v1/secrets' && c.method === 'GET') return json(200, { rows: [{ ...SECRET, ...POISON }], next_cursor: null });
      if (c.url.pathname.startsWith('/v1/secrets/bindings')) return json(200, { ...BINDING, ...POISON });
      if (c.method === 'GET') return json(200, { ...SECRET, ...POISON, bindings: [{ ...BINDING, ...POISON }] });
      return json(200, { ...SECRET, ...POISON });
    });

    const results: unknown[] = [
      await dn.secrets.create({ name: 'a', value: 'sk_live_LEAKED', allow: ['h.example.com'], headers: ['x'] }),
      await dn.secrets.list(),
      await dn.secrets.get('sec_01J'),
      await dn.secrets.update('sec_01J', { description: 'd' }),
      await dn.secrets.rotate('sec_01J', 'sk_live_LEAKED'),
      await dn.secrets.delete('sec_01J'),
      await dn.secrets.bind({ sandbox_id: 'sbx_1', secret: 'stripe', env_name: 'STRIPE' }),
      await dn.secrets.unbind('sb_01J'),
    ];
    // The per-sandbox surface answers with its own shape, from its own routes —
    // it inherits nothing from the projections above, so it is poisoned
    // separately rather than assumed clean.
    const sbxPoison = client((c) => {
      if (c.url.pathname === '/v1/sandboxes/sbx_1/secrets' || c.url.pathname.startsWith('/v1/sandboxes/sbx_1/secrets/')) {
        return json(200, {
          sandbox_id: 'sbx_1', epoch: 2, leased_epoch: 2, state: 'armed', ...POISON,
          implied_egress: { domains: ['api.stripe.com'], rules: { 'api.stripe.com': ['authorization'] }, proxy: true },
          secrets: [{ binding_id: 'sb_01J', secret_id: 'sec_01J', secret_name: 'stripe', alias: 'stripe',
            env_name: 'stripe', hosts: ['api.stripe.com'], header: 'authorization', on_echo: 'block',
            gen: 3, state: 'armed', ...POISON }],
        });
      }
      return json(200, {});
    });
    const sbxHandle = new Sandbox(sbxPoison.dn, 'sbx_1');
    for (const r of [await sbxHandle.secrets.list(), await sbxHandle.secrets.set(['stripe']), await sbxHandle.secrets.detach('stripe')]) {
      const dump = JSON.stringify(r);
      expect(dump).not.toContain('sk_live_LEAKED');
      expect(dump).not.toContain('pt_secret_');
      expect(Object.keys(r)).not.toContain('value');
      expect(Object.keys(r.secrets[0])).not.toContain('value');
      expect(Object.keys(r.secrets[0])).not.toContain('placeholder');
    }
    for (const r of results) {
      const dump = JSON.stringify(r);
      expect(dump).not.toContain('sk_live_LEAKED');
      expect(dump).not.toContain('pt_secret_');
      for (const k of ['value', 'secret_value', 'plaintext', 'placeholder', 'value_enc']) {
        expect(Object.keys(r as object)).not.toContain(k);
      }
    }
  });
});


// list({ runtime }) reaches the wire as ?runtime=, next to state. The dashboard
// filter and this option are the only callers, so if the query key drifts the
// server silently returns every runtime and nothing notices.
test('sandboxes.list({ runtime }) sends ?runtime= and omits it when unset', async () => {
  const { dn, calls } = client(() => json(200, { rows: [], total: 0, has_more: false }));
  await dn.sandboxes.list({ runtime: 'cell' });
  expect(calls[0].url.searchParams.get('runtime')).toBe('cell');
  await dn.sandboxes.list({ state: 'running' });
  expect(calls[1].url.searchParams.has('runtime')).toBe(false);
});

test('sandboxes.create({ runtime }) sends runtime in the body, and omits it when unset', async () => {
  const { dn, calls } = client(() => json(201, { id: 'sbx_1', state: 'provisioning' }));
  await dn.sandboxes.create({ template: 'pt-base', runtime: 'cell' });
  expect(JSON.parse(String(calls[0].body)).runtime).toBe('cell');
  await dn.sandboxes.create({ template: 'pt-base' });
  expect('runtime' in JSON.parse(String(calls[1].body))).toBe(false);
});

describe('residential proxy', () => {
  test('serializeNetwork sends residential_proxy as given and leaves it out when unset', async () => {
    const { serializeNetwork } = await import('../src/index.js');
    expect(serializeNetwork({ residentialProxy: true })).toEqual({ residential_proxy: true });
    expect(serializeNetwork({ residentialProxy: { country: 'us', bypass: ['api.example.com'] } }))
      .toEqual({ residential_proxy: { country: 'us', bypass: ['api.example.com'] } });
    expect(serializeNetwork({ residentialProxy: false })).toEqual({ residential_proxy: false });
    expect(serializeNetwork({ allowOut: ['1.1.1.1'] })).toEqual({ allow_out: ['1.1.1.1'] });
  });
});

test('events sends limit and before as query params and omits them when unset', async () => {
  const page = { events: [{ id: 'evt_1', time: '2026-01-01T00:00:00.000Z', type: 'start_failed', severity: 'error', message: 'm', detail: {} }], next_cursor: 'evt_1' };
  const { dn, calls } = client(() => json(200, page));
  const sbx = new Sandbox(dn, 'sbx_1');
  expect(await sbx.events({ limit: 2, before: 'evt_9' })).toEqual(page);
  expect(calls[0].method).toBe('GET');
  expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/events');
  expect(calls[0].url.searchParams.get('limit')).toBe('2');
  expect(calls[0].url.searchParams.get('before')).toBe('evt_9');
  await sbx.events();
  expect(calls[1].url.search).toBe('');
});

test('browser create, pause and resume wait out the server, or longer when the client allows it', async () => {
  // The server may take ~120 s for the sandbox plus ~90 s for CDP, inside its
  // 255 s request cap; a client deadline under that turns a slow success into an error.
  for (const [clientMs, want] of [[60_000, 260_000], [600_000, 600_000]] as const) {
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', timeoutMs: clientMs });
    const seen: (number | undefined)[] = [];
    (dn as any).request = async (_m: string, _p: string, _b: unknown, o?: { timeoutMs?: number }) => { seen.push(o?.timeoutMs); return {}; };
    await dn.browsers.create();
    await dn.browsers.pause('brw_1');
    await dn.browsers.resume('brw_1');
    expect(seen).toEqual([want, want, want]);
  }
});

test('browsers namespace sends method, path, body and the idempotency header', async () => {
  const b = { id: 'brw_1', name: 'x', status: 'running', cdp_url: 'wss://u/?t=k', cdp_url_expires_at: 'z' };
  const { dn, calls } = client(() => json(200, b));
  await dn.browsers.create({ name: 'x', idle_timeout_minutes: 5, idempotencyKey: 'key-12345' });
  await dn.browsers.create();
  await dn.browsers.list({ limit: 2, offset: 4 });
  await dn.browsers.get('brw_1');
  await dn.browsers.pause('brw_1');
  await dn.browsers.resume('brw_1');
  await dn.browsers.cdpUrl('brw_1', { ttlSeconds: 120, rotate: true });
  await dn.browsers.delete('brw_1');
  expect(calls.map(c => `${c.method} ${c.url.pathname}`)).toEqual([
    'POST /v1/browsers', 'POST /v1/browsers', 'GET /v1/browsers', 'GET /v1/browsers/brw_1',
    'POST /v1/browsers/brw_1/pause', 'POST /v1/browsers/brw_1/resume',
    'POST /v1/browsers/brw_1/cdp-url', 'DELETE /v1/browsers/brw_1',
  ]);
  expect(JSON.parse(calls[0].body as string)).toEqual({ name: 'x', idle_timeout_minutes: 5 });
  expect(calls[0].headers!.get('idempotency-key')).toBe('key-12345');
  expect(calls[1].headers!.get('idempotency-key')).toBeNull();
  expect(calls[2].url.search).toBe('?limit=2&offset=4');
  expect(JSON.parse(calls[6].body as string)).toEqual({ ttl_seconds: 120, rotate: true });
  await expect(dn.browsers.get('../x')).rejects.toMatchObject({ code: 'invalid_resource_id' });
});

test('browser recordings: record and viewport on create only when given; list, get and delete on their paths', async () => {
  const { dn, calls } = client(() => json(200, { id: 'brw_1', rows: [], has_more: false }));
  await dn.browsers.create({ record: true, viewport: { width: 1280, height: 720 } });
  await dn.browsers.create();
  await dn.browsers.recordings.list('brw_1', { limit: 5, before: '2026-12-04T00:00:00Z' });
  await dn.browsers.recordings.get('brw_1', 'brec_1');
  await dn.browsers.recordings.delete('brw_1', 'brec_1');
  expect(calls.map(c => `${c.method} ${c.url.pathname}`)).toEqual([
    'POST /v1/browsers', 'POST /v1/browsers', 'GET /v1/browsers/brw_1/recordings',
    'GET /v1/browsers/brw_1/recordings/brec_1', 'DELETE /v1/browsers/brw_1/recordings/brec_1',
  ]);
  expect(JSON.parse(calls[0].body as string)).toEqual({ record: true, viewport: { width: 1280, height: 720 } });
  expect(JSON.parse(calls[1].body as string)).toEqual({});
  expect(calls[2].url.searchParams.get('limit')).toBe('5');
  expect(calls[2].url.searchParams.get('before')).toBe('2026-12-04T00:00:00Z');
  await expect(dn.browsers.recordings.get('brw_1', '../x')).rejects.toMatchObject({ code: 'invalid_resource_id' });
});

test('browser profiles: create, list, get, upload, download, delete, save and create from one', async () => {
  const { dn, calls } = client(() => json(200, { id: 'bpf_1' }));
  const state = { cookies: [{ name: 'a', value: 'b', domain: 'x.test' }], origins: [] };
  await dn.browsers.profiles.create('work');
  await dn.browsers.profiles.list({ limit: 3 });
  await dn.browsers.profiles.get('bpf_1');
  await dn.browsers.profiles.upload('bpf_1', state);
  await dn.browsers.profiles.download('bpf_1');
  await dn.browsers.saveProfile('brw_1', 'bpf_1');
  await dn.browsers.create({ profile_id: 'bpf_1', headful: true });
  await dn.browsers.profiles.delete('bpf_1');
  expect(calls.map(c => `${c.method} ${c.url.pathname}`)).toEqual([
    'POST /v1/browsers/profiles', 'GET /v1/browsers/profiles', 'GET /v1/browsers/profiles/bpf_1',
    'PUT /v1/browsers/profiles/bpf_1/state', 'GET /v1/browsers/profiles/bpf_1/state',
    'POST /v1/browsers/brw_1/save-profile', 'POST /v1/browsers', 'DELETE /v1/browsers/profiles/bpf_1',
  ]);
  expect(JSON.parse(calls[0].body as string)).toEqual({ name: 'work' });
  expect(calls[1].url.search).toBe('?limit=3');
  expect(JSON.parse(calls[3].body as string)).toEqual(state);
  expect(JSON.parse(calls[5].body as string)).toEqual({ profile_id: 'bpf_1' });
  expect(JSON.parse(calls[6].body as string)).toEqual({ profile_id: 'bpf_1', headful: true });
  await expect(dn.browsers.profiles.get('../x')).rejects.toMatchObject({ code: 'invalid_resource_id' });
});

test('start_url rides on create, and a guarded save sends its guard; a refused one is a ConflictError with its origins', async () => {
  let refuse = false;
  const { dn, calls } = client(() => refuse
    ? json(409, { code: 'profile_save_refused', error: 'save refused', missing_origins: ['https://app.example.com'], cookie_count: 0 })
    : json(200, { id: 'bpf_1' }));
  await dn.browsers.create({ profile_id: 'bpf_1', start_url: 'https://app.example.com/login' });
  await dn.browsers.saveProfile('brw_1', 'bpf_1', { requireOrigins: ['https://app.example.com'], minCookies: 2 });
  await dn.browsers.saveProfile('brw_1', 'bpf_1', {});
  expect(JSON.parse(calls[0].body as string)).toEqual({ profile_id: 'bpf_1', start_url: 'https://app.example.com/login' });
  expect(JSON.parse(calls[1].body as string)).toEqual({ profile_id: 'bpf_1', require_origins: ['https://app.example.com'], min_cookies: 2 });
  expect(JSON.parse(calls[2].body as string)).toEqual({ profile_id: 'bpf_1' });
  refuse = true;
  const err = await dn.browsers.saveProfile('brw_1', 'bpf_1', { requireOrigins: ['https://app.example.com'] }).catch((e) => e);
  expect(err).toBeInstanceOf(ConflictError);
  expect(err.code).toBe('profile_save_refused');
  expect(err.body).toMatchObject({ missing_origins: ['https://app.example.com'], cookie_count: 0 });
});

test('full browser profiles: create full, save full, upload and download the archive raw, versions, rollback', async () => {
  const archive = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3]);
  const { dn, calls } = client((c) => c.method === 'GET' && c.url.pathname.endsWith('/archive')
    ? new Response(archive, { status: 200, headers: { 'content-type': 'application/zstd' } })
    : json(200, { id: 'bpf_1', format: 'full', versions: [], current: null }));
  await dn.browsers.profiles.create('work', { format: 'full' });
  await dn.browsers.saveProfile('brw_1', 'bpf_1', { format: 'full', serviceWorkerCache: true });
  const up = archive.slice();
  await dn.browsers.profiles.uploadArchive('bpf_1', up);
  const down = await dn.browsers.profiles.downloadArchive('bpf_1');
  await dn.browsers.profiles.versions('bpf_1');
  await dn.browsers.profiles.rollback('bpf_1', 2);
  expect(calls.map(c => `${c.method} ${c.url.pathname}`)).toEqual([
    'POST /v1/browsers/profiles', 'POST /v1/browsers/brw_1/save-profile', 'PUT /v1/browsers/profiles/bpf_1/archive',
    'GET /v1/browsers/profiles/bpf_1/archive', 'GET /v1/browsers/profiles/bpf_1/versions', 'POST /v1/browsers/profiles/bpf_1/rollback',
  ]);
  expect(JSON.parse(calls[0].body as string)).toEqual({ name: 'work', format: 'full' });
  expect(JSON.parse(calls[1].body as string)).toEqual({ profile_id: 'bpf_1', format: 'full', service_worker_cache: true });
  expect(calls[2].body).toBe(up);
  expect(calls[2].headers!.get('content-type')).toBe('application/zstd');
  expect(Array.from(down)).toEqual(Array.from(archive));
  expect(JSON.parse(calls[5].body as string)).toEqual({ version: 2 });
  await expect(dn.browsers.profiles.downloadArchive('../x')).rejects.toMatchObject({ code: 'invalid_resource_id' });
});

test('persist and load-profile: create with persist sends it beside profile_id; loadProfile posts the profile id; both wait like a create', async () => {
  const { dn, calls } = client(() => json(200, { id: 'brw_1', status: 'running', cdp_url: 'wss://x', chromium_restarted: false }));
  await dn.browsers.create({ profile_id: 'bpf_1', persist: true });
  const loaded = await dn.browsers.loadProfile('brw_1', 'bpf_2');
  await dn.browsers.delete('brw_1');
  await dn.browsers.profiles.releaseLease('bpf_1');
  expect(calls.map(c => `${c.method} ${c.url.pathname}`)).toEqual([
    'POST /v1/browsers', 'POST /v1/browsers/brw_1/load-profile', 'DELETE /v1/browsers/brw_1', 'DELETE /v1/browsers/profiles/bpf_1/lease',
  ]);
  expect(JSON.parse(calls[0].body as string)).toEqual({ profile_id: 'bpf_1', persist: true });
  expect(JSON.parse(calls[1].body as string)).toEqual({ profile_id: 'bpf_2' });
  expect(loaded.chromium_restarted).toBe(false);
  await expect(dn.browsers.loadProfile('../x', 'bpf_1')).rejects.toMatchObject({ code: 'invalid_resource_id' });
});

test('browser files: downloads listed, read as bytes and deleted; uploads put in raw, listed and deleted; names checked first', async () => {
  const pdf = new Uint8Array([37, 80, 68, 70, 0, 255]);
  const { dn, calls } = client((req) => (req.method === 'GET' && /\/downloads\/[^/]+$/.test(new URL(req.url).pathname)
    ? new Response(pdf, { status: 200, headers: { 'content-type': 'application/pdf' } })
    : json(200, { name: 'x', deleted: true, downloads: [], uploads: [], path: '/var/lib/pt-browser-files/uploads/cv.pdf' })));
  await dn.browsers.downloads.list('brw_1');
  expect(await dn.browsers.downloads.read('brw_1', 'Q3 report (1).pdf')).toEqual(pdf);
  await dn.browsers.downloads.delete('brw_1', 'résumé.pdf');
  const up = await dn.browsers.uploads.create('brw_1', 'cv 2026.pdf', pdf);
  expect(up.path).toBe('/var/lib/pt-browser-files/uploads/cv.pdf');
  await dn.browsers.uploads.list('brw_1');
  await dn.browsers.uploads.delete('brw_1', 'cv 2026.pdf');
  expect(calls.map((c) => `${c.method} ${c.url.pathname}${c.url.search}`)).toEqual([
    'GET /v1/browsers/brw_1/downloads', 'GET /v1/browsers/brw_1/downloads/Q3%20report%20(1).pdf',
    'DELETE /v1/browsers/brw_1/downloads/r%C3%A9sum%C3%A9.pdf', 'POST /v1/browsers/brw_1/uploads?name=cv%202026.pdf',
    'GET /v1/browsers/brw_1/uploads', 'DELETE /v1/browsers/brw_1/uploads/cv%202026.pdf',
  ]);
  expect(new Uint8Array(await new Response(calls[3].body as any).arrayBuffer())).toEqual(pdf);
  expect(calls[3].headers!.get('content-type')).toBe('application/octet-stream');
  // A name that would leave the directory never reaches the server.
  const n = calls.length;
  for (const bad of ['../x', '.bashrc', 'a/b', '', 'a\nb', 'a'.repeat(256)]) {
    await expect(dn.browsers.downloads.read('brw_1', bad)).rejects.toMatchObject({ code: 'invalid_file_name' });
    await expect(dn.browsers.downloads.delete('brw_1', bad)).rejects.toMatchObject({ code: 'invalid_file_name' });
    await expect(dn.browsers.uploads.create('brw_1', bad, 'x')).rejects.toMatchObject({ code: 'invalid_file_name' });
  }
  expect(calls.length).toBe(n);
});

test('browsers.setFileInput puts uploaded paths on the input the selector matches, over the caller\'s CDP session', async () => {
  const { dn } = client(() => json(200, {}));
  const sent: [string, any][] = [];
  const cdp = { send: async (method: string, params?: any) => {
    sent.push([method, params]);
    return method === 'DOM.getDocument' ? { root: { nodeId: 1 } } : method === 'DOM.querySelector' ? { nodeId: params.selector === '#cv' ? 7 : 0 } : {};
  } };
  await dn.browsers.setFileInput(cdp, '#cv', '/var/lib/pt-browser-files/uploads/cv.pdf');
  expect(sent).toEqual([
    ['DOM.getDocument', { depth: 0 }], ['DOM.querySelector', { nodeId: 1, selector: '#cv' }],
    ['DOM.setFileInputFiles', { nodeId: 7, files: ['/var/lib/pt-browser-files/uploads/cv.pdf'] }],
  ]);
  await expect(dn.browsers.setFileInput(cdp, '#nope', ['/x'])).rejects.toMatchObject({ code: 'no_such_element' });
  expect(sent.filter(([m]) => m === 'DOM.setFileInputFiles').length).toBe(1);
});

test('browser metadata and sealed profiles: tags on create, metadata[k]=v filters on list, seal by update', async () => {
  const { dn, calls } = client(() => json(200, { id: 'bpf_1', rows: [], total: 0, has_more: false }));
  await dn.browsers.create({ name: 'x', metadata: { owner: 'u1' } });
  await dn.browsers.list({ limit: 5, metadata: { owner: 'u 1&x', team: 't' } });
  await dn.browsers.profiles.create('work', { exportable: false, metadata: { owner: 'u1' } });
  await dn.browsers.profiles.list({ metadata: { owner: 'u1' } });
  await dn.browsers.profiles.update('bpf_1', { exportable: false });
  await dn.browsers.profiles.update('bpf_1', { metadata: { owner: 'u2' } });
  expect(calls.map(c => `${c.method} ${c.url.pathname}`)).toEqual([
    'POST /v1/browsers', 'GET /v1/browsers', 'POST /v1/browsers/profiles', 'GET /v1/browsers/profiles',
    'PATCH /v1/browsers/profiles/bpf_1', 'PATCH /v1/browsers/profiles/bpf_1',
  ]);
  expect(JSON.parse(calls[0].body as string)).toEqual({ name: 'x', metadata: { owner: 'u1' } });
  expect(calls[1].url.searchParams.get('limit')).toBe('5');
  expect(calls[1].url.searchParams.get('metadata[owner]')).toBe('u 1&x');
  expect(calls[1].url.searchParams.get('metadata[team]')).toBe('t');
  expect(JSON.parse(calls[2].body as string)).toEqual({ name: 'work', exportable: false, metadata: { owner: 'u1' } });
  expect(calls[3].url.search).toBe('?metadata%5Bowner%5D=u1');
  expect(JSON.parse(calls[4].body as string)).toEqual({ exportable: false });
  expect(JSON.parse(calls[5].body as string)).toEqual({ metadata: { owner: 'u2' } });
  // An empty value would be dropped from the query and the list would answer with every row.
  await expect(dn.browsers.list({ metadata: { owner: '' } })).rejects.toThrow('non-empty');
  expect(calls).toHaveLength(6);
});

test('browsers.create sends a custom or managed proxy as given', async () => {
  const { dn, calls } = client(() => json(201, { id: 'brw_1', cdp_url: 'wss://x', cdp_url_expires_at: 'z' }));
  await dn.browsers.create({ proxy: { server: 'socks5://p.example:1080', username: 'u', password: 'pw', country: 'DE' } });
  await dn.browsers.create({ proxy: { type: 'managed', country: 'US' } });
  await dn.browsers.create({ name: 'n' });
  expect(JSON.parse(calls[0].body as string)).toEqual({ proxy: { server: 'socks5://p.example:1080', username: 'u', password: 'pw', country: 'DE' } });
  expect(JSON.parse(calls[1].body as string)).toEqual({ proxy: { type: 'managed', country: 'US' } });
  expect(JSON.parse(calls[2].body as string)).toEqual({ name: 'n' });
});

test('browser signing keys: create, upload, list, get, rotate, delete, and a browser signing with one', async () => {
  const kid = 'poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U';
  const { dn, calls } = client(() => json(200, { id: kid }));
  await dn.browsers.signingKeys.create();
  await dn.browsers.signingKeys.create({ name: 'agent', signature_agent: 'https://bots.example', private_key: 'pkcs8 pem text' });
  await dn.browsers.signingKeys.list({ limit: 5 });
  await dn.browsers.signingKeys.get(kid);
  await dn.browsers.signingKeys.rotate(kid, { overlap_seconds: 3600 });
  await dn.browsers.create({ web_bot_auth: { key_id: kid } });
  await dn.browsers.signingKeys.delete(kid);
  expect(calls.map(c => `${c.method} ${c.url.pathname}`)).toEqual([
    'POST /v1/browsers/signing-keys', 'POST /v1/browsers/signing-keys', 'GET /v1/browsers/signing-keys',
    `GET /v1/browsers/signing-keys/${kid}`, `POST /v1/browsers/signing-keys/${kid}/rotate`, 'POST /v1/browsers',
    `DELETE /v1/browsers/signing-keys/${kid}`,
  ]);
  expect(JSON.parse(calls[0].body as string)).toEqual({});
  expect(JSON.parse(calls[1].body as string)).toEqual({ name: 'agent', signature_agent: 'https://bots.example', private_key: 'pkcs8 pem text' });
  expect(calls[2].url.search).toBe('?limit=5');
  expect(JSON.parse(calls[4].body as string)).toEqual({ overlap_seconds: 3600 });
  expect(JSON.parse(calls[5].body as string)).toEqual({ web_bot_auth: { key_id: kid } });
  await expect(dn.browsers.signingKeys.get('../x')).rejects.toMatchObject({ code: 'invalid_resource_id' });
});

test('exec, sh and runCode send ?resume=true only when asked, and allow the start time', async () => {
  const { dn, calls } = client(() => json(200, { result: { stdout: 'ok\n', exit_code: 0 }, stdout: 'ok\n', exit_code: 0 }));
  const sbx = new Sandbox(dn, 'sbx_1');
  await sbx.exec('echo ok');
  await sbx.exec(['echo', 'ok'], { resume: true });
  await sbx.sh('echo ok', { resume: true });
  await sbx.runCode('print(1)', { resume: true });
  expect(calls.map((c) => c.url.pathname + c.url.search)).toEqual([
    '/v1/sandboxes/sbx_1/exec',
    '/v1/sandboxes/sbx_1/exec?resume=true',
    '/v1/sandboxes/sbx_1/exec?resume=true',
    '/v1/sandboxes/sbx_1/run-code?resume=true',
  ]);
  expect(JSON.parse(calls[1].body as string)).toEqual({ cmd: ['echo', 'ok'], timeout_ms: 30_000 });
});

test('browsers: create sends max_duration_minutes and on_expire, and limits() reads the running count', async () => {
  const { dn, calls } = client((c) => c.url.pathname === '/v1/browsers/limits'
    ? json(200, { running: 2, max_running: 4, available: 2, prices: { residential_gib_usd: 8, egress_gib_usd: 0.04 } })
    : json(201, { id: 'brw_1', status: 'running', expires_at: '2026-12-03T12:00:00Z', cdp_url: 'wss://u/?t=k', cdp_url_expires_at: 'z' }));
  const b = await dn.browsers.create({ max_duration_minutes: 60, on_expire: 'delete' });
  expect(b.expires_at).toBe('2026-12-03T12:00:00Z');
  expect(JSON.parse(calls[0].body as string)).toEqual({ max_duration_minutes: 60, on_expire: 'delete' });
  const l = await dn.browsers.limits();
  expect(`${calls[1].method} ${calls[1].url.pathname}`).toBe('GET /v1/browsers/limits');
  expect(l).toMatchObject({ running: 2, max_running: 4, available: 2 });
  expect(l.prices).toEqual({ residential_gib_usd: 8, egress_gib_usd: 0.04 });
});

// Durable snapshots: a new sandbox from a snapshot id, and snapshots by id alone.
test('sandboxes.fromSnapshot posts the snapshot id, asks the server to wait, and polls until running', async () => {
  let gets = 0;
  const { dn, calls } = client((call) => {
    if (call.method === 'POST') return json(201, { id: 'sbx_new', snapshot_id: 'snap_1', snapshot_of: 'sbx_gone', state: 'resuming' });
    gets++;
    return json(200, { id: 'sbx_new', state: gets < 2 ? 'resuming' : 'running' });
  });
  const sbx = await dn.sandboxes.fromSnapshot('snap_1', { waitForRunning: true, waitTimeoutMs: 5_000 });
  expect(sbx.id).toBe('sbx_new');
  expect(calls[0].method).toBe('POST');
  expect(calls[0].url.pathname).toBe('/v1/sandboxes/from-snapshot');
  expect(JSON.parse(calls[0].body as string)).toEqual({ snapshot_id: 'snap_1' });
  expect(calls[0].url.searchParams.get('wait_for_state')).toBe('running');
  expect(gets).toBe(2);
});

test('sandboxes.fromSnapshot without waiting makes one request', async () => {
  const { dn, calls } = client(() => json(201, { id: 'sbx_new', state: 'resuming' }));
  await dn.sandboxes.fromSnapshot('snap_1');
  expect(calls.length).toBe(1);
  expect(calls[0].url.searchParams.get('wait_for_state')).toBeNull();
});

test('snapshots.get and snapshots.delete address a snapshot by its id alone, and refuse a path in it', async () => {
  const { dn, calls } = client((call) => json(200, call.method === 'GET'
    ? { id: 'snap_1', sandboxId: 'sbx_gone', durable: true, sandbox_deleted: true }
    : { id: 'snap_1', deleted: true }));
  expect((await dn.snapshots.get('snap_1')).durable).toBe(true);
  expect((await dn.snapshots.delete('snap_1')).deleted).toBe(true);
  expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
    'GET /v1/sandboxes/snapshots/snap_1', 'DELETE /v1/sandboxes/snapshots/snap_1',
  ]);
  await expect(dn.snapshots.delete('../sbx_x')).rejects.toThrow();
  expect(calls.length).toBe(2);
});

// resume() used to return as soon as POST /resume was accepted (state
// `starting`), so a command sent right after it got 409 sandbox_not_running.
// It now waits for `running`, the way pause() waits for `stopped`.
test('resume() asks the server to wait for running and returns only once running', async () => {
  let gets = 0;
  const { dn, calls } = client((call) => {
    if (call.method === 'POST') return json(202, { id: 'sbx_1', state: 'starting' });
    gets++;
    return json(200, { id: 'sbx_1', state: gets < 2 ? 'starting' : 'running' });
  });
  await new Sandbox(dn, 'sbx_1').resume({ waitTimeoutMs: 5_000 });
  expect(calls[0].method).toBe('POST');
  expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/resume');
  expect(calls[0].url.searchParams.get('wait_for_state')).toBe('running');
  expect(calls[0].url.searchParams.get('wait_timeout_ms')).toBe('5000');
  expect(gets).toBe(2);
});

test('resume() makes one request when the server already answers running', async () => {
  const { dn, calls } = client(() => json(200, { id: 'sbx_1', state: 'running' }));
  await new Sandbox(dn, 'sbx_1').resume();
  expect(calls.length).toBe(1);
  expect(calls[0].url.searchParams.get('wait_timeout_ms')).toBe('30000');
});

test('resume() spends one budget across the server hold and its polls, and a failed resume throws', async () => {
  const stuck = client((call) => json(call.method === 'POST' ? 202 : 200, { id: 'sbx_1', state: 'starting' }));
  const t0 = Date.now();
  await expect(new Sandbox(stuck.dn, 'sbx_1').resume({ waitTimeoutMs: 200 })).rejects.toBeInstanceOf(PlatinumTimeoutError);
  expect(Date.now() - t0).toBeLessThan(1_500);
  const failed = client((call) => json(call.method === 'POST' ? 202 : 200, { id: 'sbx_1', state: call.method === 'POST' ? 'starting' : 'failed-start' }));
  await expect(new Sandbox(failed.dn, 'sbx_1').resume({ waitTimeoutMs: 5_000 })).rejects.toThrow();
});

// files.write of any size: the edge refuses a request body over 100 MB before it
// reaches the API, and a control plane may state a lower per-write limit.
describe('files.write in parts', () => {
  const bodyText = async (b: unknown) => new TextDecoder().decode(b instanceof Blob ? new Uint8Array(await b.arrayBuffer()) : b as Uint8Array);
  const filesFake = (opts: { put?: (call: Call) => Response | undefined; exitCode?: number } = {}) => client((call) => {
    if (call.method === 'PUT') return opts.put?.(call) ?? json(200, { ok: true });
    return json(200, { result: { stdout: '', stderr: opts.exitCode ? 'cat: write error' : '', exit_code: opts.exitCode ?? 0 } });
  });
  const putPaths = (calls: Call[]) => calls.filter((c) => c.method === 'PUT').map((c) => c.url.searchParams.get('path')!).sort();
  const execArgv = (calls: Call[]) => calls.filter((c) => c.method === 'POST').map((c) => JSON.parse(c.body as string).cmd as string[]);

  test('a 413 that states max_bytes resends the body in parts of that size, joined in place by one exec', async () => {
    const { dn, calls } = filesFake({
      put: (c) => c.url.searchParams.get('path') === '/w/out.txt'
        ? json(413, { error: 'file too large for a single write through the host proxy', code: 'payload_too_large', max_bytes: 4 })
        : undefined,
    });
    await new Sandbox(dn, 'sbx_1').files.write('/w/out.txt', 'abcdefghij');
    const parts = putPaths(calls).filter((p) => p !== '/w/out.txt');
    expect(parts.length).toBe(3);
    for (const [i, p] of parts.entries()) expect(p).toMatch(new RegExp(`^/w/\\.pt-part-[0-9a-f]{12}-${i}$`));
    const bodies = await Promise.all(calls.filter((c) => parts.includes(c.url.searchParams.get('path')!))
      .sort((a, b) => a.url.searchParams.get('path')!.localeCompare(b.url.searchParams.get('path')!)).map((c) => bodyText(c.body)));
    expect(bodies).toEqual(['abcd', 'efgh', 'ij']);
    const [join] = execArgv(calls);
    expect(join.slice(0, 2)).toEqual(['sh', '-c']);
    expect(join[2]).toContain('cat -- "$@" > "$d"');
    expect(join.slice(3)).toEqual(['sh', '/w/out.txt', ...parts]);
  });

  test('a body over one part never tries a single request; an atomic write joins into a temp file and renames it', async () => {
    const { dn, calls } = filesFake();
    await new Sandbox(dn, 'sbx_1').files.write('/big.bin', new Uint8Array(FILE_WRITE_PART_BYTES + 5), { atomic: true });
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts.every((c) => c.url.pathname === '/v1/sandboxes/sbx_1/files')).toBe(true);
    expect(putPaths(calls).some((p) => p === '/big.bin')).toBe(false);
    const sizes = puts.map((c) => (c.body as Uint8Array).byteLength).sort((a, b) => a - b);
    expect(sizes).toEqual([5, FILE_WRITE_PART_BYTES]);
    const [join] = execArgv(calls);
    expect(join[2]).toContain('mv -f -- "$t" "$d"');
    expect(join[4]).toBe('/big.bin');
    expect(join[5]).toMatch(/^\/\.pt-part-[0-9a-f]{12}-all$/);
    expect(join.slice(6)).toEqual(putPaths(calls));
  });

  test('each part asks the API to write it into the sandbox while it uploads (stream=true); a single write does not', async () => {
    const { dn, calls } = filesFake();
    const sbx = new Sandbox(dn, 'sbx_1');
    await sbx.files.write('/big.bin', new Uint8Array(FILE_WRITE_PART_BYTES + 5), { atomic: true });
    const parts = calls.filter((c) => c.method === 'PUT');
    expect(parts.length).toBe(2);
    expect(parts.every((c) => c.url.pathname === '/v1/sandboxes/sbx_1/files' && c.url.searchParams.get('stream') === 'true')).toBe(true);
    calls.length = 0;
    await sbx.files.write('/small.txt', 'hi');
    const single = calls.filter((c) => c.method === 'PUT');
    expect(single.length).toBe(1);
    expect(single[0].url.searchParams.has('stream')).toBe(false);
  });

  test('a failed part removes the parts and throws; nothing is joined', async () => {
    const { dn, calls } = filesFake({ put: (c) => c.url.searchParams.get('path')!.endsWith('-1') ? json(500, { error: 'boom' }) : undefined });
    await expect(new Sandbox(dn, 'sbx_1').files.write('rel.bin', new Uint8Array(FILE_WRITE_PART_BYTES * 2 + 1))).rejects.toBeInstanceOf(PlatinumError);
    const argv = execArgv(calls);
    expect(argv.length).toBe(1);
    expect(argv[0].slice(0, 3)).toEqual(['rm', '-f', '--']);
    expect(argv[0].slice(3).filter((p) => !p.endsWith('-all')).sort()).toEqual(putPaths(calls));
    expect(argv[0].slice(3).every((p) => /^\.pt-part-[0-9a-f]{12}-([0-2]|all)$/.test(p))).toBe(true);
  });

  test('a join that exits non-zero throws file_write_join_failed and removes the parts', async () => {
    const { dn, calls } = filesFake({ exitCode: 1 });
    const err = await new Sandbox(dn, 'sbx_1').files.write('/x', new Uint8Array(FILE_WRITE_PART_BYTES + 1)).catch((e) => e);
    expect(err).toBeInstanceOf(PlatinumError);
    expect(err.code).toBe('file_write_join_failed');
    const [join, rm] = execArgv(calls);
    expect(join[0]).toBe('sh');
    expect(rm.slice(0, 3)).toEqual(['rm', '-f', '--']);
    expect(rm.slice(3, 5).sort()).toEqual(putPaths(calls));
  });

  test('the first failed part stops the rest, and the parts are removed only once nothing is uploading', async () => {
    let inFlight = 0;
    let inFlightAtRemove = -1;
    const { dn, calls } = client(async (call) => {
      if (call.method === 'PUT') {
        const i = Number(call.url.searchParams.get('path')!.split('-').pop());
        if (i === 0) return json(500, { error: 'boom' });
        inFlight++;
        await new Promise((r) => setTimeout(r, 30));
        inFlight--;
        return json(200, { ok: true });
      }
      inFlightAtRemove = inFlight;
      return json(200, { result: { stdout: '', stderr: '', exit_code: 0 } });
    });
    // 4 MiB parts (a 413 states the limit) of a 40 MiB body: 10 parts, 4 in flight.
    let first = true;
    const sbx = new Sandbox(dn, 'sbx_1');
    const body = new Uint8Array(40 * 1024 * 1024);
    const orig = dn.request.bind(dn);
    (dn as any).request = async (...a: any[]) => {
      if (first && a[0] === 'PUT') { first = false; throw new PlatinumError(413, { code: 'payload_too_large', max_bytes: 4 * 1024 * 1024 }, 'too large', 'payload_too_large'); }
      return orig(...a);
    };
    await expect(sbx.files.write('/x', body)).rejects.toBeInstanceOf(PlatinumError);
    const puts = calls.filter((c) => c.method === 'PUT').length;
    expect(puts).toBeLessThanOrEqual(4);
    expect(inFlightAtRemove).toBe(0);
    const [rm] = execArgv(calls);
    expect(rm.slice(0, 3)).toEqual(['rm', '-f', '--']);
  });

  test('a body that would take more than 256 parts is refused before any request', async () => {
    const { dn, calls } = filesFake({
      put: () => json(413, { code: 'payload_too_large', max_bytes: 1024 }),
    });
    const err = await new Sandbox(dn, 'sbx_1').files.write('/x', new Uint8Array(1024 * 257)).catch((e) => e);
    expect(err).toBeInstanceOf(PlatinumError);
    expect(err.status).toBe(413);
    expect(calls.length).toBe(1);
  });

  test('the edge\'s HTML 413 (no max_bytes) on a small write is thrown as it was', async () => {
    const { dn, calls } = filesFake({ put: () => new Response('<html>413 Payload Too Large</html>', { status: 413 }) });
    const err = await new Sandbox(dn, 'sbx_1').files.write('/x', 'hi').catch((e) => e);
    expect(err).toBeInstanceOf(PlatinumError);
    expect(err.status).toBe(413);
    expect(calls.length).toBe(1);
  });
});

// The API answers 500 exec_reply_cut when the command ran and its reply was cut
// on the way back (sandboxes.ts isExecReplyCut). Sending the call again runs
// the command again, so the SDK never does: `command_ran: true` wins over any
// other retry signal (retry.ts shouldRetry).
describe('exec_reply_cut: the command ran, so it is never sent again', () => {
  const cut = {
    error: 'the command ran in the sandbox, but its reply was cut off on the way back',
    code: 'exec_reply_cut', retryable: false, command_ran: true,
  };

  test('POST /exec 500 exec_reply_cut: one request, thrown with code and command_ran', async () => {
    const { dn, calls } = client(() => json(500, cut));
    let err: unknown;
    try { await new Sandbox(dn, 'sbx_1').sh('echo run >> /tmp/runs'); } catch (e) { err = e; }
    expect(calls.length).toBe(1);
    expect(err).toBeInstanceOf(ServerError);
    expect((err as PlatinumError).code).toBe('exec_reply_cut');
    expect(((err as PlatinumError).body as any).command_ran).toBe(true);
  });

  test('command_ran: true is not retried even where the status or a header alone would be', async () => {
    for (const [label, res] of [
      ['503 without retryable', () => json(503, { code: 'exec_reply_cut', command_ran: true })],
      ['Should-Retry: true', () => json(500, cut, { 'should-retry': 'true' })],
      ['retryable: true', () => json(500, { ...cut, retryable: true })],
      ['GET (idempotent) 502', () => json(502, cut)],
    ] as Array<[string, () => Response]>) {
      const { dn, calls } = client(res);
      await expect(new Sandbox(dn, 'sbx_1').exec(['sh', '-c', 'echo run >> /tmp/runs'])).rejects.toBeInstanceOf(PlatinumError);
      expect([label, calls.length]).toEqual([label, 1]);
    }
  });

  test('exec_transport (command_ran: null, may have run) is sent once, even where the status or a header alone would retry', async () => {
    const lost = { error: 'exec lost its connection to the sandbox after the command was sent', code: 'exec_transport', retryable: false, command_ran: null };
    for (const [label, res] of [
      ['500 as the API sends it', () => json(500, lost)],
      ['503 without retryable', () => json(503, { code: 'exec_transport', command_ran: null })],
      ['Should-Retry: true', () => json(500, lost, { 'should-retry': 'true' })],
    ] as Array<[string, () => Response]>) {
      const { dn, calls } = client(res);
      let err: unknown;
      try { await new Sandbox(dn, 'sbx_1').exec(['sh', '-c', 'echo run >> /tmp/runs']); } catch (e) { err = e; }
      expect([label, calls.length]).toEqual([label, 1]);
      expect([label, (err as PlatinumError).code]).toEqual([label, 'exec_transport']);
    }
  });

  test('a 500 on POST /exec is never retried, with or without command_ran', async () => {
    const { dn, calls } = client(() => json(500, { error: 'internal error', code: 'internal' }));
    await expect(new Sandbox(dn, 'sbx_1').exec('true')).rejects.toBeInstanceOf(ServerError);
    expect(calls.length).toBe(1);
  });

  test('command_ran: false (refused before running) keeps the retry it had', async () => {
    let n = 0;
    const { dn, calls } = client(() => (++n === 1
      ? json(503, { code: 'exec_output_budget_exhausted', retryable: true, command_ran: false }, { 'retry-after': '0' })
      : json(200, { result: { ok: true, stdout: 'once\n', exit_code: 0 } })));
    expect((await new Sandbox(dn, 'sbx_1').exec('true')).stdout).toBe('once\n');
    expect(calls.length).toBe(2);
  });

  test('a streamed exec_reply_cut (body under the 200) is thrown with its body, one request', async () => {
    const { dn, calls } = client(() => json(200, cut, { 'x-pt-exec-streamed': '1' }));
    let err: unknown;
    try { await new Sandbox(dn, 'sbx_1').exec(['sh', '-c', 'sleep 100'], { timeoutMs: 150_000 }); } catch (e) { err = e; }
    expect(calls.length).toBe(1);
    expect(((err as PlatinumError).body as any).code).toBe('exec_reply_cut');
  });
});
