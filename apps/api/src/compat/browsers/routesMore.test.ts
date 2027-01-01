// Router behaviour of the Kernel, Browser Use, Hyperbrowser and Anchor layers that the SDK
// contract test does not reach: the rules every vendor surface keeps (core/vendorApp.ts) —
// operator credentials refused, a read-only key mints nothing and spends nothing, list walks
// charged and capped, ids that are not Platinum's never forwarded, a release whose save failed is
// final, a create in another region handed over whole, and a retried POST makes nothing twice.

import { afterEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { FakeBackend } from './fakeBackend.fixture';
import { BrowserCompatError } from './core/errors';
import { BOOK, PROFILE_BOOK } from './core/mapping';
import { cdpOpen } from './core/cdpPages';
import { SCAN_MAX, createSession } from './core/session';
import type { AuthCtx } from './core/types';
import type { VendorDeps } from './core/vendorApp';
import { kernelRoutes } from './kernel/router';
import { browserUseRoutes } from './browseruse/router';
import { hyperbrowserRoutes } from './hyperbrowser/router';
import { SAVE_FROM_MAX, anchorRoutes } from './anchor/router';
import { idFrom, uuidOf as idUuid } from './browseruse/map';

const HEADERS = {
  authorization: 'Bearer pt_live_x', 'x-browser-use-api-key': 'pt_live_x', 'x-api-key': 'pt_live_x', 'anchor-api-key': 'pt_live_x',
  'content-type': 'application/json',
};

function setup(over: { budget?: number; scopes?: string[]; role?: AuthCtx['role']; regionForward?: VendorDeps['regionForward']; fake?: FakeBackend } = {}) {
  const fake = over.fake ?? new FakeBackend({ orgId: 'org_r' });
  let left = over.budget ?? Infinity;
  const charged: string[] = [];
  const deps: VendorDeps = {
    authenticate: async () => ({ orgId: 'org_r', apiKeyId: 'k', role: over.role ?? 'org', ...(over.scopes ? { scopes: over.scopes } : {}) }),
    backend: () => fake,
    chargeWrite: (_a, m) => { charged.push(m); return left-- > 0 ? null : 3; },
    regionForward: over.regionForward,
  };
  const app = new Hono();
  app.route('/compat/kernel', kernelRoutes(deps));
  app.route('/compat/browser-use', browserUseRoutes(deps));
  app.route('/compat/hyperbrowser', hyperbrowserRoutes(deps));
  app.route('/compat/anchor', anchorRoutes(deps));
  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const r = await app.request(path, { method, headers: { ...HEADERS, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await r.text();
    return { status: r.status, headers: r.headers, body: text ? JSON.parse(text) as any : null };
  };
  return { fake, call, charged, setBudget: (n: number) => { left = n; } };
}

/** One session per vendor, made by an owner key; their ids, and the fake holding them. */
async function sessions() {
  const owner = setup();
  const kernel = (await owner.call('POST', '/compat/kernel/browsers', {})).body.session_id;
  const bu = (await owner.call('POST', '/compat/browser-use/api/v4/browsers', { proxyCountryCode: null })).body.id;
  const hb = (await owner.call('POST', '/compat/hyperbrowser/api/session', {})).body.id;
  const anchor = (await owner.call('POST', '/compat/anchor/v1/sessions', {})).body.data.id;
  return { owner, ids: { kernel, bu, hb, anchor } };
}

describe('an operator credential is refused on every new vendor surface', () => {
  test('403 operator_credential_refused, nothing made', async () => {
    const { fake, call } = setup({ role: 'admin' });
    for (const [m, p] of [['POST', '/compat/kernel/browsers'], ['POST', '/compat/browser-use/api/v4/browsers'],
      ['POST', '/compat/hyperbrowser/api/session'], ['DELETE', '/compat/anchor/v1/sessions/all']] as const) {
      const r = await call(m, p, m === 'POST' ? {} : undefined);
      expect({ p, status: r.status, text: JSON.stringify(r.body).toLowerCase() }).toEqual({ p, status: 403, text: expect.stringContaining('operator_credential_refused') });
    }
    expect(fake.calls).toEqual([]);
  });
});

describe('a key that may not mint (browsers:read) reads without URLs and spends nothing', () => {
  test('retrieve on each vendor: no CDP URL, no live link, no charge; a live-link call is 403', async () => {
    const { owner, ids } = await sessions();
    const ro = setup({ scopes: ['browsers:read'], fake: owner.fake });
    const before = owner.fake.ops().filter((o) => o === 'cdpUrl' || o === 'liveUrl').length;
    const k = await ro.call('GET', `/compat/kernel/browsers/${ids.kernel}`);
    expect([k.status, k.body.cdp_ws_url, k.body.browser_live_view_url]).toEqual([200, '', undefined]);
    const bu = await ro.call('GET', `/compat/browser-use/api/v4/browsers/${ids.bu}`);
    expect([bu.status, bu.body.cdpUrl, bu.body.liveUrl]).toEqual([200, null, null]);
    const hb = await ro.call('GET', `/compat/hyperbrowser/api/session/${ids.hb}`);
    expect([hb.status, hb.body.wsEndpoint, hb.body.liveUrl]).toEqual([200, '', '']);
    const an = await ro.call('GET', `/compat/anchor/v1/sessions/${ids.anchor}`);
    expect([an.status, an.body.data.cdp_url, an.body.data.status]).toEqual([200, undefined, 'running']);
    const pages = await ro.call('GET', `/compat/anchor/v1/sessions/${ids.anchor}/pages`);
    expect([pages.status, pages.body.error.type]).toEqual([403, 'insufficient_scope']);
    const live = await ro.call('POST', `/compat/kernel/browsers/${ids.kernel}/live_view`, { scope: 'read' });
    expect([live.status, live.body.code]).toEqual([403, 'insufficient_scope']);
    expect(owner.fake.ops().filter((o) => o === 'cdpUrl' || o === 'liveUrl').length).toBe(before);
    // Nothing was charged: no read minted, and the POST was refused before its charge.
    expect(ro.charged).toEqual([]);
  });

  test('an owner key\'s retrieve mints and is charged once; over budget it answers without URLs', async () => {
    const { owner, ids } = await sessions();
    owner.charged.length = 0;
    const k = await owner.call('GET', `/compat/kernel/browsers/${ids.kernel}`);
    expect([!!k.body.cdp_ws_url, owner.charged]).toEqual([true, ['POST']]);
    owner.setBudget(0);
    const over = await owner.call('GET', `/compat/browser-use/api/v4/browsers/${ids.bu}`);
    expect([over.status, over.body.cdpUrl]).toEqual([200, null]);
  });
});

describe('a key without browsers:write cannot run a mutating call on any new vendor', () => {
  test('403 in each vendor\'s shape before any charge, list or native call', async () => {
    const { fake, call, charged } = setup({ scopes: ['browsers:read'] });
    for (let i = 0; i < 3; i++) await fake.create({ metadata: { [BOOK.vendor]: 'anchor' } });
    fake.calls.length = 0;
    const id = [...fake.browsers.keys()][0];
    for (const [m, p] of [
      ['POST', '/compat/kernel/browsers'], ['DELETE', `/compat/kernel/browsers/${id}`], ['POST', '/compat/kernel/profiles'],
      ['POST', '/compat/browser-use/api/v4/browsers'], ['PATCH', `/compat/browser-use/api/v4/browsers/${idUuid(id)}`],
      ['POST', '/compat/hyperbrowser/api/session'], ['PUT', `/compat/hyperbrowser/api/session/${id}/stop`],
      ['POST', '/compat/anchor/v1/sessions'], ['DELETE', '/compat/anchor/v1/sessions/all'], ['POST', '/compat/anchor/v1/profiles'],
    ] as const) {
      const r = await call(m, p, m === 'POST' || m === 'PATCH' ? {} : undefined);
      expect({ p, status: r.status, scope: JSON.stringify(r.body).toLowerCase().includes('insufficient_scope') }).toEqual({ p, status: 403, scope: true });
    }
    expect(charged).toEqual([]);
    expect(fake.calls).toEqual([]);
    expect((await call('GET', '/compat/anchor/v1/sessions')).status).toBe(200);
  });
});

describe('Anchor ending every session is charged per native page and per session', () => {
  test('over 250 Anchor sessions: the call, its second native page, and every session past the first', async () => {
    const { fake, call, charged } = setup();
    for (let i = 0; i < 250; i++) await fake.create({ metadata: { [BOOK.vendor]: 'anchor' } });
    const r = await call('DELETE', '/compat/anchor/v1/sessions/all');
    expect([r.status, r.body.data.status]).toEqual([200, 'success']);
    expect(charged.length).toBe(1 + 1 + 249);
  });

  test('the budget running out stops it with a 429 naming how many ended', async () => {
    const { fake, call, setBudget } = setup();
    for (let i = 0; i < 4; i++) await fake.create({ metadata: { [BOOK.vendor]: 'anchor' } });
    setBudget(3);   // the call itself, then two more sessions
    const r = await call('DELETE', '/compat/anchor/v1/sessions/all');
    expect([r.status, r.headers.get('retry-after'), r.body.error.message]).toEqual([429, '3',
      '3 of 4 sessions ended before the organization\'s write budget ran out; call it again to end the rest']);
  });
});

describe('list walks are charged per native page and capped', () => {
  test(`each page past the first is one charge; a page past the ${SCAN_MAX} rows read is refused`, async () => {
    const { fake, call, charged } = setup();
    for (let i = 0; i < SCAN_MAX + 50; i++) await fake.create({});
    const hb = await call('GET', '/compat/hyperbrowser/api/sessions?limit=100&page=3');
    expect([hb.status, hb.body.sessions.length, hb.body.totalCount, hb.headers.get('x-pt-list-capped')]).toEqual([200, 100, SCAN_MAX, String(SCAN_MAX)]);
    expect(charged.length).toBe(SCAN_MAX / 200 - 1);
    const past = await call('GET', '/compat/hyperbrowser/api/sessions?limit=100&page=21');
    expect([past.status, past.body.code]).toEqual([400, 'BAD_REQUEST']);
    const bu = await call('GET', '/compat/browser-use/api/v4/browsers?pageSize=100&pageNumber=21');
    expect([bu.status, bu.body.detail[0].loc]).toEqual([422, ['pageNumber']]);
    const k = await call('GET', `/compat/kernel/browsers?limit=10&offset=${SCAN_MAX}`);
    expect([k.status, k.body.unsupported_fields]).toEqual([400, undefined]);
  });

  test('a walk stops with a 429 when the budget runs out', async () => {
    const { fake, call, setBudget } = setup();
    for (let i = 0; i < 450; i++) await fake.create({});
    setBudget(0);
    const r = await call('GET', '/compat/anchor/v1/sessions');
    expect([r.status, r.headers.get('retry-after'), r.body.error.type]).toEqual([429, '3', 'rate_limited']);
  });
});

describe('an id that is not Platinum\'s is a 404 that reaches no backend', () => {
  test('sessions and profiles on every vendor', async () => {
    const { fake, call } = setup();
    for (const [m, p] of [
      ['GET', '/compat/kernel/browsers/brw_bad'], ['DELETE', '/compat/kernel/profiles/bpf_..%2F'], ['GET', '/compat/kernel/browsers/has%20space'],
      ['GET', '/compat/browser-use/api/v4/browsers/not-an-id'], ['DELETE', '/compat/browser-use/api/v4/profiles/brw_01M914X4TJMAVKE0YRJGQXQFEM'],
      ['GET', '/compat/hyperbrowser/api/session/..%2Fprofiles'], ['GET', '/compat/hyperbrowser/api/profile/x'],
      ['GET', '/compat/anchor/v1/sessions/nope'], ['DELETE', '/compat/anchor/v1/sessions/bpf_01M914X4YQM3N2FZHBWRXN9PC8'],
    ] as const) {
      const r = await call(m, p);
      expect({ p, status: r.status }).toEqual({ p, status: 404 });
    }
    expect(fake.calls).toEqual([]);
  });
});

describe('a release whose profile save failed is final', () => {
  test('Kernel delete, Browser Use stop, Hyperbrowser stop, Anchor end: 502 with x-should-retry: false, the browser gone', async () => {
    const { fake, call } = setup();
    const make = async (path: string, body: unknown) => (await call('POST', path, body)).body;
    const p = (await call('POST', '/compat/kernel/profiles', { name: 'save-me' })).body.id;
    const k = (await make('/compat/kernel/browsers', { profile: { id: p, save_changes: true } })).session_id;
    const bu = (await make('/compat/browser-use/api/v4/browsers', { profileId: p, proxyCountryCode: null })).id;
    const hb = (await make('/compat/hyperbrowser/api/session', { profile: { id: p, persistChanges: true } })).id;
    const an = (await make('/compat/anchor/v1/sessions', { browser: { profile: { name: 'save-me', persist: true } } })).data.id;
    for (const [m, path, id] of [['DELETE', `/compat/kernel/browsers/${k}`, k], ['PATCH', `/compat/browser-use/api/v4/browsers/${bu}`, bu],
      ['PUT', `/compat/hyperbrowser/api/session/${hb}/stop`, hb], ['DELETE', `/compat/anchor/v1/sessions/${an}`, an]] as const) {
      fake.opts.failSave = new BrowserCompatError(502, 'guest timeout', { code: 'browser_profile_save_failed' });
      const r = await call(m, path, m === 'PATCH' ? { action: 'stop' } : undefined);
      expect({ path, status: r.status, retry: r.headers.get('x-should-retry'), gone: fake.browsers.get(id.startsWith('brw_') ? id : idFrom('brw', id))!.status })
        .toEqual({ path, status: 502, retry: 'false', gone: 'deleted' });
    }
  });

  test('Anchor: a profile made from the session is saved again when it ends; a failed save still ends it', async () => {
    const { fake, call } = setup();
    const s = (await call('POST', '/compat/anchor/v1/sessions', {})).body.data.id;
    expect((await call('POST', '/compat/anchor/v1/profiles', { name: 'snap', source: 'session', session_id: s })).status).toBe(200);
    const saves = () => fake.ops().filter((o) => o === 'saveProfile').length;
    expect(saves()).toBe(1);
    fake.opts.failSave = new BrowserCompatError(502, 'guest timeout', { code: 'browser_profile_save_failed' });
    const r = await call('DELETE', `/compat/anchor/v1/sessions/${s}`);
    expect([r.status, r.headers.get('x-should-retry'), r.body.error.message, fake.browsers.get(s)!.status])
      .toEqual([502, 'false', 'the session ended, but 1 profile(s) made from it were not saved: snap: guest timeout', 'deleted']);
  });
});

describe('Anchor profiles made from one session are capped where its end saves them', () => {
  test(`one past ${SAVE_FROM_MAX} from one session is refused; each of the ${SAVE_FROM_MAX} is saved when the session ends`, async () => {
    const { fake, call } = setup();
    const s = (await call('POST', '/compat/anchor/v1/sessions', {})).body.data.id;
    for (let i = 0; i < SAVE_FROM_MAX; i++) {
      expect((await call('POST', '/compat/anchor/v1/profiles', { name: `snap-${i}`, source: 'session', session_id: s })).status).toBe(200);
    }
    const over = await call('POST', '/compat/anchor/v1/profiles', { name: 'snap-over', source: 'session', session_id: s });
    expect([over.status, over.body.error.param, over.body.error.message]).toEqual([400, 'session_id',
      `at most ${SAVE_FROM_MAX} profiles are made from one session on Platinum; this session already has ${SAVE_FROM_MAX}`]);
    // Another session has its own allowance.
    const t = (await call('POST', '/compat/anchor/v1/sessions', {})).body.data.id;
    expect((await call('POST', '/compat/anchor/v1/profiles', { name: 'snap-t', source: 'session', session_id: t })).status).toBe(200);
    const saves = fake.ops().filter((o) => o === 'saveProfile').length;
    expect((await call('DELETE', `/compat/anchor/v1/sessions/${s}`)).status).toBe(200);
    expect(fake.ops().filter((o) => o === 'saveProfile').length - saves).toBe(SAVE_FROM_MAX);
  });
});

describe('a create naming another region is handed to that region\'s compat layer', () => {
  test('Kernel and Hyperbrowser: nothing is made here; the vendor request goes as sent', async () => {
    const seen: string[] = [];
    const { fake, call } = setup({
      regionForward: async (req, region, body) => {
        seen.push(`${region} ${new URL(req.url).pathname} ${body}`);
        return region === 'us-east' ? Response.json({ session_id: 'brw_there' }) : null;
      },
    });
    const k = await call('POST', '/compat/kernel/browsers', { region: 'us-west', profile: { name: 'not-looked-up-here' } });
    expect([k.status, k.body.session_id]).toEqual([200, 'brw_there']);
    const hb = await call('POST', '/compat/hyperbrowser/api/session', { region: 'us' });
    expect(hb.body.session_id).toBe('brw_there');
    expect(seen).toEqual([
      'us-east /compat/kernel/browsers {"region":"us-west","profile":{"name":"not-looked-up-here"}}',
      'us-east /compat/hyperbrowser/api/session {"region":"us"}',
    ]);
    expect(fake.calls).toEqual([]);
  });
});

describe('a retried POST makes nothing twice', () => {
  test('a profile create with the same Idempotency-Key answers the first one\'s profile, per vendor', async () => {
    const { fake, call } = setup();
    const key = { 'idempotency-key': 'stainless-node-retry-0f2c' };
    const k1 = await call('POST', '/compat/kernel/profiles', {}, key);
    const k2 = await call('POST', '/compat/kernel/profiles', {}, key);
    expect(k2.body.id).toBe(k1.body.id);
    const loginRetry = { 'idempotency-key': 'retry-of-the-login-create' };
    const named1 = await call('POST', '/compat/kernel/profiles', { name: 'login' }, loginRetry);
    const named2 = await call('POST', '/compat/kernel/profiles', { name: 'login' }, loginRetry);
    expect([named2.status, named2.body.id]).toEqual([200, named1.body.id]);
    // The same name without the key is another create: Kernel's conflict.
    expect((await call('POST', '/compat/kernel/profiles', { name: 'login' })).status).toBe(409);
    const b1 = await call('POST', '/compat/browser-use/api/v4/profiles', { name: 'x' }, key);
    const b2 = await call('POST', '/compat/browser-use/api/v4/profiles', { name: 'x' }, key);
    expect(b2.body.id).toBe(b1.body.id);
    const h1 = await call('POST', '/compat/hyperbrowser/api/profile', {}, key);
    const h2 = await call('POST', '/compat/hyperbrowser/api/profile', {}, key);
    expect(h2.body.id).toBe(h1.body.id);
    const a1 = await call('POST', '/compat/anchor/v1/profiles', { name: 'anchored' }, key);
    const a2 = await call('POST', '/compat/anchor/v1/profiles', { name: 'anchored' }, key);
    expect([a1.status, a2.status]).toEqual([200, 200]);
    expect((await call('POST', '/compat/anchor/v1/profiles', { name: 'anchored' })).status).toBe(409);
    // One profile per distinct create: kernel unnamed, kernel "login", Browser Use, Hyperbrowser, Anchor.
    expect(fake.profiles.size).toBe(5);
  });

  test('a retried named Kernel create meets its first attempt, not a name conflict', async () => {
    const { fake, call } = setup();
    const key = { 'idempotency-key': 'stainless-node-retry-9a1b' };
    const first = await call('POST', '/compat/kernel/browsers', { name: 'worker-1' }, key);
    const retry = await call('POST', '/compat/kernel/browsers', { name: 'worker-1' }, key);
    expect([retry.status, retry.body.session_id]).toEqual([200, first.body.session_id]);
    expect(fake.browsers.size).toBe(1);
    const other = await call('POST', '/compat/kernel/browsers', { name: 'worker-1' }, { 'idempotency-key': 'a-different-create' });
    expect([other.status, other.body.code]).toEqual([409, 'conflict']);
  });

  test('an Anchor create that made its persist profile and then failed deletes it again', async () => {
    const fake = new FakeBackend({ orgId: 'org_r', regions: ['eu-west'] });
    const { call } = setup({ fake });
    const orig = fake.create.bind(fake);
    fake.create = async () => { throw new BrowserCompatError(503, 'no capacity', { code: 'no_capacity' }); };
    const r = await call('POST', '/compat/anchor/v1/sessions', { browser: { profile: { name: 'fresh', persist: true } } });
    expect([r.status, fake.profiles.size]).toEqual([503, 0]);
    fake.create = orig;
  });
});

describe('core additions', () => {
  test('soft fields: a vendor default the deployment does not serve is dropped; the same field asked for is refused by name', async () => {
    const fake = new FakeBackend({ serves: [] });
    const b = await createSession(fake, { solve_captchas: true, record: true, metadata: {} }, { fieldNames: { record: 'enableRecording' }, soft: ['solve_captchas', 'record'] });
    expect(fake.creates.at(-1)).toEqual({ metadata: {} });
    expect(b.id).toStartWith('brw_');
    const e = await createSession(fake, { solve_captchas: true, record: true }, { fieldNames: { record: 'enableRecording' }, soft: ['solve_captchas'] }).catch((x) => x);
    expect([e.status, e.param, e.message]).toEqual([400, 'enableRecording', 'enableRecording is not supported on Platinum: this Platinum deployment does not record sessions yet']);
    // Served: kept.
    const served = new FakeBackend({ serves: ['solve_captchas'] });
    await createSession(served, { solve_captchas: true }, { fieldNames: {}, soft: ['solve_captchas'] });
    expect(served.creates.at(-1)).toEqual({ solve_captchas: true });
  });

  test('profile metadata a vendor keeps (names, labels) lives under pt.compat. on the profile', async () => {
    const { fake, call } = setup();
    const p = (await call('POST', '/compat/browser-use/api/v4/profiles', { name: 'Shop A', userId: 'u-1' })).body;
    expect(fake.profiles.get(idFrom('bpf', p.id))!.metadata).toEqual({ [PROFILE_BOOK.name]: 'Shop A', [PROFILE_BOOK.userId]: 'u-1' });
    const upd = (await call('PATCH', `/compat/browser-use/api/v4/profiles/${p.id}`, { userId: null })).body;
    expect([upd.name, upd.userId]).toEqual(['Shop A', null]);
    expect(fake.profiles.get(idFrom('bpf', p.id))!.metadata).toEqual({ [PROFILE_BOOK.name]: 'Shop A' });
    expect(BOOK.vendor).toBe('pt.compat.vendor');
  });
});

describe('cdpOpen is bounded as the page read is', () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  afterEach(() => { server?.stop(true); server = null; });
  function cdpServer(answer: (ws: any, msg: any) => void) {
    server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, srv) { return srv.upgrade(req, { data: undefined }) ? undefined : new Response('no', { status: 400 }); },
      websocket: { maxPayloadLength: 64 * 1024 * 1024, message(ws, m) { answer(ws, JSON.parse(String(m))); } },
    });
    return `ws://127.0.0.1:${server.port}/devtools/browser/x`;
  }

  test('getTargets → attach → navigate: true once the navigation is taken', async () => {
    const seen: string[] = [];
    const url = cdpServer((ws, m) => {
      seen.push(`${m.method}${m.sessionId ? `@${m.sessionId}` : ''}`);
      if (m.method === 'Target.getTargets') ws.send(JSON.stringify({ id: m.id, result: { targetInfos: [{ targetId: 'T1', type: 'page', url: 'about:blank', title: '' }] } }));
      if (m.method === 'Target.attachToTarget') ws.send(JSON.stringify({ id: m.id, result: { sessionId: 'S1' } }));
      if (m.method === 'Page.navigate') ws.send(JSON.stringify({ id: m.id, result: { frameId: 'F', loaderId: 'L' } }));
    });
    expect(await cdpOpen(url, 'https://example.com/')).toBe(true);
    expect(seen).toEqual(['Target.getTargets', 'Target.attachToTarget', 'Page.navigate@S1']);
  });

  test('a target list over the byte cap ends it (false), as does a browser that does not answer', async () => {
    const big = cdpServer((ws, m) => ws.send(JSON.stringify({ id: m.id, result: { targetInfos: [{ targetId: 'T', type: 'page', url: 'x', title: 'y'.repeat(3 * 1024 * 1024) }] } })));
    expect(await cdpOpen(big, 'https://example.com/', { maxBytes: 1024 * 1024 })).toBe(false);
    server?.stop(true);
    const silent = cdpServer(() => {});
    expect(await cdpOpen(silent, 'https://example.com/', { timeoutMs: 200 })).toBe(false);
  });
});

