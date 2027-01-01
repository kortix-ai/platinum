// The adversarial review of #4053, one finding per describe: each test fails on 6bf0a8fad.
//   M1 an operator credential acts across every organization → refused on the vendor surface
//   L2 a failed save after a release → final (x-should-retry: false)
//   L3 list walks fan out uncharged → charged per extra page, capped, tighter for multi-region
//   L4 the page list has no size cap → a capped CDP read, one per browser, two per organization
//   L6 a forwarded refusal poisons the field cache → only local refusals, and they expire
//   L8 a retried persistProfile create makes a new profile → found again by the Idempotency-Key
//   ids that are not Platinum's are never forwarded

import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Hono } from 'hono';
import { FakeBackend } from '../fakeBackend.fixture';
import { BrowserCompatError } from './errors';
import { cdpPages, clientFrame } from './cdpPages';
import { profileId, sessionId, BOOK } from './mapping';
import { UNSERVED_TTL_MS, __resetUnservedForTests, boundedPages, nativeBackend } from './native';
import { forwardVendorCreate } from './regionForward';
import { FANOUT_SCAN_MAX, SCAN_MAX, sessionProfile, walkList } from './session';
import type { AuthCtx } from './types';
import { vendorApp, type VendorDeps } from './vendorApp';

const ORG: AuthCtx = { orgId: 'org_1', apiKeyId: 'key_1', role: 'org' };
const spec = { vendor: 'acme', label: 'Acme', tokenHeaders: ['x-acme-key'], envelope: (e: BrowserCompatError) => ({ message: e.message, code: e.code }) };

describe('M1: an operator credential is refused on the vendor surface', () => {
  test('admin → 403 before any backend exists; an organization key passes', async () => {
    let built = 0;
    const make = (auth: AuthCtx) => {
      const deps: VendorDeps = { authenticate: async () => auth, backend: () => { built++; return new FakeBackend(); } };
      const { app, finish } = vendorApp(spec, deps);
      app.post('/v1/sessions/release', (c) => c.json({ released: 'everything' }));
      const root = new Hono();
      root.route('/compat/acme', finish());
      return root;
    };
    const admin = await make({ orgId: 'org_admin', apiKeyId: null, role: 'admin' })
      .request('/compat/acme/v1/sessions/release', { method: 'POST', headers: { 'x-acme-key': 'ADMIN_TOKEN' } });
    expect([admin.status, await admin.json()]).toEqual([403, {
      message: 'this surface takes an organization API key (pt_live_…), not an operator credential', code: 'operator_credential_refused',
    }]);
    expect(built).toBe(0);
    const org = await make(ORG).request('/compat/acme/v1/sessions/release', { method: 'POST', headers: { 'x-acme-key': 'pt_live_x' } });
    expect(org.status).toBe(200);
  });
});

describe('L2: an error after the work was done is final', () => {
  test('x-should-retry: false on a final 502, not on an ordinary one', async () => {
    const { app, finish } = vendorApp(spec, { authenticate: async () => ORG, backend: () => new FakeBackend() });
    app.post('/v1/final', () => { throw new BrowserCompatError(502, 'released, not saved', { code: 'profile_save_failed', final: true }); });
    app.post('/v1/plain', () => { throw new BrowserCompatError(502, 'upstream', { code: 'bad_gateway' }); });
    const root = new Hono();
    root.route('/compat/acme', finish());
    const h = { 'x-acme-key': 'pt_live_x' };
    expect((await root.request('/compat/acme/v1/final', { method: 'POST', headers: h })).headers.get('x-should-retry')).toBe('false');
    expect((await root.request('/compat/acme/v1/plain', { method: 'POST', headers: h })).headers.get('x-should-retry')).toBeNull();
  });
});

describe('L3: list walks are bounded and charged', () => {
  async function many(n: number, opts: { fanout?: boolean } = {}) {
    const fake = new FakeBackend({ fanout: opts.fanout });
    for (let i = 0; i < n; i++) await fake.create({});
    return fake;
  }

  test('every native page past the first is charged; a refused charge stops the walk', async () => {
    const fake = await many(450);
    let charged = 0;
    const r = await walkList(fake, { want: 1000, chargePage: () => { charged++; } });
    expect([r.rows.length, charged, fake.ops().filter((o) => o === 'list').length]).toEqual([450, 2, 3]);
    const stop = await walkList(fake, { want: 1000, chargePage: () => { throw new BrowserCompatError(429, 'over', { code: 'rate_limited' }); } }).catch((e) => e);
    expect(stop.status).toBe(429);
  });

  test(`a walk reads at most ${SCAN_MAX} rows, and ${FANOUT_SCAN_MAX} where the list merges other regions`, async () => {
    const fake = await many(SCAN_MAX + 300);
    const r = await walkList(fake, { want: 5000, scanMax: 99_999 });
    expect([r.rows.length, r.capped, r.more]).toEqual([SCAN_MAX, true, true]);
    const multi = await many(FANOUT_SCAN_MAX + 300, { fanout: true });
    const m = await walkList(multi, { want: 5000 });
    expect([m.rows.length, m.capped]).toEqual([FANOUT_SCAN_MAX, true]);
  });
});

describe('L4: the page list is read under a byte cap', () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  afterEach(() => { server?.stop(true); server = null; });
  function cdpServer(answer: (ws: any) => void) {
    server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, srv) { return srv.upgrade(req, { data: undefined }) ? undefined : new Response('no', { status: 400 }); },
      websocket: { maxPayloadLength: 64 * 1024 * 1024, message(ws) { answer(ws); } },
    });
    return `ws://127.0.0.1:${server.port}/devtools/browser/x`;
  }
  const targets = (n: number, title = 't') => JSON.stringify({ id: 1, result: { targetInfos: Array.from({ length: n }, (_, i) => ({ targetId: `T${i}`, type: i % 2 ? 'worker' : 'page', url: `https://e.test/${i}`, title })) } });

  test('an ordinary answer: the page targets', async () => {
    const url = cdpServer((ws) => ws.send(targets(4)));
    expect(await cdpPages(url)).toEqual([{ id: 'T0', url: 'https://e.test/0', title: 't' }, { id: 'T2', url: 'https://e.test/2', title: 't' }]);
  });

  test('one frame over the cap is refused on its header', async () => {
    const url = cdpServer((ws) => ws.send(targets(2, 'x'.repeat(3 * 1024 * 1024))));
    const e = await cdpPages(url, { maxBytes: 1024 * 1024 }).catch((x) => x);
    expect(e.message).toBe('the browser\'s pages could not be read: the page list is over 1048576 bytes');
  });

  test('many small messages adding up past the cap are refused too', async () => {
    const url = cdpServer((ws) => { for (let i = 0; i < 300; i++) ws.send(JSON.stringify({ method: 'Target.targetCreated', params: { pad: 'y'.repeat(8000) } })); });
    const e = await cdpPages(url, { maxBytes: 1024 * 1024 }).catch((x) => x);
    expect(e.message).toBe('the browser\'s pages could not be read: the page list is over 1048576 bytes');
  });

  test('a client frame is masked and decodes back', () => {
    const f = clientFrame(Buffer.from('hello'));
    expect([f[0], f[1]]).toEqual([0x81, 0x80 | 5]);
    const mask = f.subarray(2, 6);
    expect(Buffer.from(f.subarray(6).map((b, i) => b ^ mask[i & 3])).toString()).toBe('hello');
  });

  test('one read per browser at a time, at most two per organization', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let reads = 0;
    const read = async () => { reads++; await gate; return [{ id: 'T', url: 'u', title: 't' }]; };
    const a1 = boundedPages('org_p', 'brw_a', read);
    const a2 = boundedPages('org_p', 'brw_a', read);
    const b = boundedPages('org_p', 'brw_b', read);
    const c = await boundedPages('org_p', 'brw_c', read).catch((e) => e);
    expect([reads, c.code]).toEqual([2, 'busy']);
    release();
    expect(await a1).toEqual(await a2);
    await b;
    expect((await boundedPages('org_p', 'brw_c', read)).length).toBe(1);
  });
});

describe('L6: only a refusal this process answered is remembered, and not for long', () => {
  afterEach(() => { __resetUnservedForTests(); setSystemTime(); });
  function backend(answers: Response[]) {
    let calls = 0;
    const dispatch = async () => { calls++; return answers.shift() ?? Response.json({ id: 'brw_x', cdp_url: 'wss://x' }, { status: 201 }); };
    return { b: nativeBackend({ auth: ORG, token: 't', dispatch, from: new Request('http://x/') }), calls: () => calls };
  }
  const refused = (servedBy?: string) => Response.json({ error: 'body: Unrecognized key: "persist"', code: 'bad_request' },
    { status: 400, headers: servedBy ? { 'x-pt-served-by': servedBy } : {} });

  test('a refusal another region answered is not remembered', async () => {
    const { b, calls } = backend([refused('https://us-east.api.example')]);
    expect((await b.create({ persist: true }).catch((e) => e)).name).toBe('NativeFieldUnsupported');
    await b.create({ persist: true });
    expect(calls()).toBe(2);
  });

  test('a local refusal is remembered until it expires', async () => {
    const { b, calls } = backend([refused()]);
    await b.create({ persist: true }).catch(() => {});
    expect((await b.create({ persist: true }).catch((e) => e)).name).toBe('NativeFieldUnsupported');
    expect(calls()).toBe(1);
    setSystemTime(new Date(Date.now() + UNSERVED_TTL_MS + 1000));
    await b.create({ persist: true });
    expect(calls()).toBe(2);
  });
});

describe('L8: the profile a persistProfile create makes is found again by its Idempotency-Key', () => {
  test('same caller and key: one profile; another key or caller: another', async () => {
    const fake = new FakeBackend();
    const first = await sessionProfile(fake, ORG, 'steel-node-retry-1');
    const again = await sessionProfile(fake, ORG, 'steel-node-retry-1');
    expect([first.made, again.made, again.id]).toEqual([true, false, first.id]);
    expect(fake.profiles.get(first.id)!.metadata[BOOK.idempotency]).toMatch(/^[0-9a-f]{32}$/);
    expect((await sessionProfile(fake, ORG, 'steel-node-retry-2')).id).not.toBe(first.id);
    expect((await sessionProfile(fake, { ...ORG, apiKeyId: 'key_2' }, 'steel-node-retry-1')).id).not.toBe(first.id);
    expect(fake.profiles.size).toBe(3);
  });

  test('a racing twin that lost the name takes the winner\'s profile', async () => {
    const fake = new FakeBackend();
    const won = await sessionProfile(fake, ORG, 'race-key-1');
    // The twin did not see it at its lookup (it raced), so it tries the same name and is refused.
    const listProfiles = fake.listProfiles.bind(fake);
    let first = true;
    fake.listProfiles = async (q) => { if (first) { first = false; return []; } return listProfiles(q); };
    expect(await sessionProfile(fake, ORG, 'race-key-1')).toEqual({ id: won.id, made: false });
  });
});

describe('a vendor create naming another region goes there whole', () => {
  const req = () => new Request('https://api.example/compat/steel/v1/sessions?x=1', {
    method: 'POST', headers: { 'steel-api-key': 'pt_live_k', 'idempotency-key': 'k-12345678', 'content-type': 'application/json', connection: 'keep-alive' },
  });
  test('served here: not forwarded', async () => {
    expect(await forwardVendorCreate(req(), 'eu-west', '{}', { served: () => true, origin: () => 'x', fetch: async () => { throw new Error('no'); } })).toBeNull();
  });
  test('elsewhere: the same path, body and credential, marked proxied', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const res = await forwardVendorCreate(req(), 'us-east', '{"region":"us-east"}', {
      served: () => false, origin: () => 'https://us-east.api.example',
      fetch: async (url, init) => { seen = { url, init }; return Response.json({ id: 'brw_there' }, { status: 201, headers: { connection: 'close' } }); },
    });
    expect(seen!.url).toBe('https://us-east.api.example/compat/steel/v1/sessions?x=1');
    const h = new Headers(seen!.init.headers);
    expect([h.get('steel-api-key'), h.get('idempotency-key'), h.get('x-pt-proxied'), h.get('connection'), seen!.init.body])
      .toEqual(['pt_live_k', 'k-12345678', '1', null, '{"region":"us-east"}']);
    expect([res!.status, await res!.json(), res!.headers.get('x-pt-served-by')]).toEqual([201, { id: 'brw_there' }, 'https://us-east.api.example']);
  });
  test('a create that already hopped once is a loop, not a second hop', async () => {
    const r = req();
    r.headers.set('x-pt-proxied', '1');
    const e = await forwardVendorCreate(r, 'us-east', '{}', { served: () => false, origin: () => 'x', fetch: async () => { throw new Error('no'); } }).catch((x) => x);
    expect([e.status, e.code]).toEqual([502, 'region_loop']);
  });
});

describe('ids that are not Platinum\'s are never forwarded', () => {
  test('brw_ and bpf_ ULIDs only', () => {
    expect(sessionId('brw_01M914X4TJMAVKE0YRJGQXQFEM')).toBe('brw_01M914X4TJMAVKE0YRJGQXQFEM');
    expect(profileId('bpf_01M914X4YQM3N2FZHBWRXN9PC8')).toBe('bpf_01M914X4YQM3N2FZHBWRXN9PC8');
    for (const bad of ['', 'brw_x', '../profiles', 'brw_01M914X4TJMAVKE0YRJGQXQFEM/../x', 'bpf_01M914X4YQM3N2FZHBWRXN9PC8', 'profiles']) {
      expect(() => sessionId(bad)).toThrow('browser not found');
    }
    expect(() => profileId('brw_01M914X4TJMAVKE0YRJGQXQFEM')).toThrow('browser profile not found');
  });
});
