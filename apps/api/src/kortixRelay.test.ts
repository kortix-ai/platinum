import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createKortixRelay, relayConfig, type RelayDependencies, type RelaySnapshot } from './kortixRelay';
import type { AuthCtx } from './auth';

const auth: AuthCtx = { role: 'org', orgId: 'org_a', apiKeyId: 'synthetic' };
const binding = { v: 1 as const, sandbox_id: 'sbx_a', agent_instance_id: 'instance_a', generation: '9007199254740993' };
const config = () => ({ origin: 'https://dev-api.kortix.com', token: 'synthetic', orgs: new Set(['org_a']) });
function fixture(overrides: Partial<RelayDependencies> = {}) {
  let row: RelaySnapshot | null = { id: 'sbx_a', orgId: 'org_a', hostId: 'host_a', state: 'running', deleted: null, lifecycle: '1790000000.123456', runtime: 'microvm' };
  const commands: unknown[] = [];
  const forwards: { url: string; init: RequestInit }[] = [];
  const service = createKortixRelay({
    snapshot: async (id) => row?.id === id ? { ...row } : null,
    readBinding: async (hostId, sandboxId, signal) => { commands.push({ hostId, sandboxId, signal }); return binding; },
    config,
    forward: async (url, init) => { forwards.push({ url, init }); return new Response(new Uint8Array([0, 255, 7]), { status: 418, headers: { 'x-kortix-relay': 'sentinel', 'set-cookie': 'never=forward', 'x-kortix-relay-error': 'opaque' } }); },
    ...overrides,
  });
  const app = new Hono();
  app.get('/v1/sandboxes/:id/kortix-relay/binding', (c) => service.binding(c.req.raw, auth, c.req.param('id')));
  app.post('/v1/sandboxes/:id/kortix-relay/verify', (c) => service.verify(c.req.raw, auth, c.req.param('id')));
  app.post('/internal/hosts/:hostId/kortix-relay/:id/:op', (c) => service.relay(c.req.raw, { ...auth, role: 'host', hostId: 'host_a' }, c.req.param('hostId'), c.req.param('id'), c.req.param('op')));
  const verify = (body: unknown = { v: 1, agent_instance_id: binding.agent_instance_id, generation: binding.generation }) => app.request('/v1/sandboxes/sbx_a/kortix-relay/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const relay = (headers: Record<string, string> = {}, op = 'broker', id = 'sbx_a') => app.request(`/internal/hosts/host_a/kortix-relay/${id}/${op}`, { method: 'POST', headers: { 'X-PT-Relay-Agent': binding.agent_instance_id, 'X-PT-Relay-Generation': binding.generation, ...headers }, body: new Uint8Array([1, 0, 255]) });
  return { app, service, verify, relay, commands, forwards, change: (next: Partial<RelaySnapshot>) => { if (row) row = { ...row, ...next }; } };
}

describe('live read-only binding', () => {
  test('GET returns exact wire tuple; POST verifies without a body; reads only the host binding', async () => {
    const f = fixture();
    const res = await f.app.request('/v1/sandboxes/sbx_a/kortix-relay/binding');
    expect(res.status).toBe(200); expect(await res.json()).toEqual(binding);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const v = await f.verify(); expect(v.status).toBe(200); expect(await v.text()).toBe('');
    expect(f.commands.length).toBe(2); expect(f.forwards).toEqual([]);
  });
  test('strict JSON, decimal string, stale tuple and same host different sandbox fail closed', async () => {
    const f = fixture();
    for (const body of [{ v: 1, agent_instance_id: 'instance_a', generation: 1 }, { v: 1, agent_instance_id: 'instance_a', generation: '01' }, { v: 1, agent_instance_id: 'instance_a', generation: '1', activate: true }, { v: 2, agent_instance_id: 'instance_a', generation: '1' }]) expect((await f.verify(body)).status).toBe(400);
    expect(f.commands).toEqual([]);
    expect((await f.verify({ v: 1, agent_instance_id: 'old', generation: binding.generation })).status).toBe(409);
    expect((await fixture({ readBinding: async () => ({ ...binding, sandbox_id: 'sbx_other' }) }).verify()).status).toBe(503);
  });
  test('owner org is exact, even for an admin; notrunning and unavailable are distinct', async () => {
    const f = fixture(); f.change({ orgId: 'org_b' });
    expect((await f.service.binding(new Request('http://local'), { ...auth, role: 'admin' }, 'sbx_a')).status).toBe(404);
    expect(f.commands).toEqual([]);
    const g = fixture(); g.change({ state: 'stopped' }); expect((await g.verify()).status).toBe(409); expect(g.commands).toEqual([]);
    expect((await fixture({ readBinding: async () => null }).verify()).status).toBe(503);
    expect((await fixture({ config: () => null }).verify()).status).toBe(503);
  });
  test('every placement/lifecycle field is compared after host read, including microseconds', async () => {
    for (const change of [{ orgId: 'org_b' }, { hostId: 'host_b' }, { state: 'stopping' }, { deleted: '1790000000.123456' }, { lifecycle: '1790000000.123457' }]) {
      let f: ReturnType<typeof fixture>;
      f = fixture({ readBinding: async () => { f.change(change); return binding; } });
      expect((await f.verify()).status).toBe(409);
    }
  });
  test('a stalled host read answers within five seconds', async () => {
    const f = fixture({ readBinding: async () => new Promise(() => {}) });
    const start = performance.now(); expect((await f.verify()).status).toBe(503); expect(performance.now() - start).toBeLessThan(5000);
  }, 6000);
});

describe('fixed opaque host relay', () => {
  test('default off; origin must be one exact allowed origin', () => {
    expect(relayConfig({})).toBeNull();
    for (const origin of ['http://api.kortix.com', 'https://api.kortix.com/', 'https://api.kortix.com/x', 'https://user@api.kortix.com', 'https://api.kortix.com?x', 'https://api.kortix.com#x', 'https://api.kortix.com:443', 'https://evil.example']) expect(relayConfig({ PT_KORTIX_RELAY_ORIGIN: origin, PT_KORTIX_RELAY_ORGS: 'org_a', PLATINUM_SECRET_RELAY_TOKEN: 'synthetic' })).toBeNull();
    expect(relayConfig({ PT_KORTIX_RELAY_ORIGIN: 'https://api.kortix.com', PT_KORTIX_RELAY_ORGS: 'org_a,org_ab', PLATINUM_SECRET_RELAY_TOKEN: 'synthetic' })?.orgs.has('org')).toBe(false);
  });
  test('live checks identity; fixed path, stripped headers, sentinel and status preserved', async () => {
    const f = fixture();
    const res = await f.relay({ 'x-kortix-relay': 'opaque', 'x-evil': 'drop', authorization: 'Bearer host-key', 'x-pt-sandbox-id': 'spoof' });
    expect(res.status).toBe(418); expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([0, 255, 7]);
    expect(res.headers.get('x-kortix-relay')).toBe('sentinel'); expect(res.headers.get('set-cookie')).toBeNull();
    const call = f.forwards[0]; expect(call.url).toBe('https://dev-api.kortix.com/v1/internal/provider-relay/platinum/broker');
    expect(call.init.redirect).toBe('manual');
    const headers = new Headers(call.init.headers); expect(headers.get('authorization')).toBe('Bearer synthetic'); expect(headers.get('x-evil')).toBeNull(); expect(headers.get('x-pt-sandbox-id')).toBe('sbx_a'); expect(headers.get('x-pt-relay-version')).toBe('1');
  });
  test('429 broker and streaming responses retain Retry-After without widening other headers', async () => {
    for (const op of ['broker', 'relay']) {
      for (const retryAfter of ['7', 'Wed, 21 Oct 2037 07:28:00 GMT']) {
        const bytes = new Uint8Array([0, 255, 7]);
        const f = fixture({ forward: async (_url, init) => {
          expect([...new Uint8Array(await new Response(init.body).arrayBuffer())]).toEqual([1, 0, 255]);
          return new Response(new ReadableStream<Uint8Array>({ start(c) {
            c.enqueue(bytes.slice(0, 1)); c.enqueue(bytes.slice(1)); c.close();
          } }), { status: 429, headers: {
            'retry-after': retryAfter, 'content-type': 'application/octet-stream',
            'x-kortix-relay-error': 'rate_limited', 'set-cookie': 'never=forward',
            'authorization': 'never-forward', 'x-not-allowed': 'drop',
          } });
        } });
        const response = await f.relay({}, op);
        expect(response.status).toBe(429);
        expect(response.headers.get('retry-after')).toBe(retryAfter);
        expect(response.headers.get('content-type')).toBe('application/octet-stream');
        expect(response.headers.get('x-kortix-relay-error')).toBe('rate_limited');
        for (const key of ['set-cookie', 'authorization', 'x-not-allowed']) expect(response.headers.get(key)).toBeNull();
        expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([...bytes]);
      }
    }
  });
  test('old identity, other sandbox/host, unknown op and query cannot forward', async () => {
    const f = fixture(); expect((await f.relay({ 'X-PT-Relay-Agent': 'old' })).status).toBe(409);
    expect((await f.relay({}, 'broker', 'sbx_other')).status).toBe(404);
    expect((await f.relay({}, 'arbitrary')).status).toBe(400);
    expect((await f.relay({}, 'broker?url=https://evil.example')).status).toBe(400);
    const req = new Request('http://local/internal/hosts/host_b/kortix-relay/sbx_a/broker', { method: 'POST' });
    expect((await f.service.relay(req, { ...auth, role: 'host', hostId: 'host_a' }, 'host_b', 'sbx_a', 'broker')).status).toBe(403);
    expect(f.forwards).toEqual([]);
  });
  test('meta and aggregate header caps are byte caps', async () => {
    const f = fixture(); expect((await f.relay({ 'x-kortix-relay-meta': 'a'.repeat(65537) })).status).toBe(431);
    expect((await f.relay({ 'x-extra': 'a'.repeat(131072) })).status).toBe(431); expect(f.forwards).toEqual([]);
  });
  test('declared body bounds fail before forwarding', async () => {
    const f = fixture(); expect((await f.relay({ 'content-length': String(1024 ** 3 + 1) })).status).toBe(413); expect(f.forwards).toEqual([]);
  });
  test('response cancellation aborts upstream, cancels its reader, and releases relay admission', async () => {
    let signal: AbortSignal | undefined; let cancelled = false;
    const f = fixture({ forward: async (_url, init) => { signal = init.signal ?? undefined; return new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array([7])); }, cancel() { cancelled = true; } })); } });
    const res = await f.relay(); const reader = res.body!.getReader(); await reader.read(); await reader.cancel();
    expect(signal?.aborted).toBe(true); expect(cancelled).toBe(true);
    const next = await f.relay(); await next.body?.cancel();
  });
  test('eight open streams do not consume online verify slots; ninth stream is refused', async () => {
    const f = fixture({ forward: async () => new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array([7])); } })) });
    const open = []; for (let n = 0; n < 8; n++) open.push(await f.relay());
    expect(open.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect((await f.relay()).status).toBe(503); expect((await f.verify()).status).toBe(200);
    await Promise.all(open.map((r) => r.body?.cancel()));
  });
});
