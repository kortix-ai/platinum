// The browser-compat core: mapping helpers, the native backend's requests, the session lifecycle
// and the vendor app's auth and error handling. No database, no network.

import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { internalAuth } from '../../../internalRequest';
import { FakeBackend } from '../fakeBackend.fixture';
import { BrowserCompatError, NativeFieldUnsupported, unsupported } from './errors';
import {
  BOOK, callerMetadata, customProxy, durationMinutes, flattenStrings, linkTtlSeconds, managedProxy, onlyKnown,
  regionFromNative, regionToNative, viewportField, withBook,
} from './mapping';
import { fromNative, nativeBackend, unrecognizedKeys } from './native';
import { createSession, persistOf, releaseSession, walkList } from './session';
import type { AuthCtx } from './types';
import { BODY_MAX_BYTES, jsonBody, vendorApp, vendorToken, type VendorDeps } from './vendorApp';

const AUTH: AuthCtx = { orgId: 'org_1', apiKeyId: 'key_1', role: 'org', orgRole: 'owner', scopes: ['browsers:write'] };
const msg = (fn: () => unknown) => { try { fn(); return null; } catch (e) { return e as BrowserCompatError; } };

describe('mapping', () => {
  test('durations: seconds and ms round up to whole minutes, within the native range', () => {
    expect(durationMinutes(60, 's', 't')).toBe(1);
    expect(durationMinutes(61, 's', 't')).toBe(2);
    expect(durationMinutes(15_000, 'ms', 't')).toBe(1);
    expect(durationMinutes(300_000, 'ms', 't')).toBe(5);
    expect(durationMinutes(10080 * 60, 's', 't')).toBe(10080);
    expect(msg(() => durationMinutes(10080 * 60 + 1, 's', 'timeout'))!.message).toContain('at most 10080 minutes');
    expect(msg(() => durationMinutes(0, 's', 'timeout'))!.param).toBe('timeout');
    expect(msg(() => durationMinutes('5' as unknown as number, 'ms', 'timeout'))!.status).toBe(400);
  });

  test('regions: mapped, passed through, or refused by name with what is served', () => {
    const t = { 'us-east-1': 'us-east', 'eu-central-1': 'eu-west', 'ap-southeast-1': null };
    expect(regionToNative('us-east-1', t, 'region')).toBe('us-east');
    expect(regionToNative('eu-west', t, 'region')).toBe('eu-west');
    expect(regionToNative(undefined, t, 'region')).toBeUndefined();
    const e = msg(() => regionToNative('ap-southeast-1', t, 'region'))!;
    expect(e.code).toBe('unsupported_parameter');
    expect(e.message).toBe('region "ap-southeast-1" is not supported on Platinum: Platinum has no region there; regions near what this vendor offers: us-east, eu-west');
    expect(regionFromNative('eu-west', t, 'x')).toBe('eu-central-1');
    expect(regionFromNative(null, t, 'fallback')).toBe('fallback');
  });

  test('proxies: managed by country, custom by URL', () => {
    expect(managedProxy(undefined, 'p')).toEqual({ type: 'managed' });
    expect(managedProxy('de', 'p')).toEqual({ type: 'managed', country: 'DE' });
    expect(msg(() => managedProxy('Germany', 'p'))!.message).toContain('ISO 3166-1 alpha-2');
    expect(customProxy('http://h:1', 'p', 'u', 'pw')).toEqual({ type: 'custom', server: 'http://h:1', username: 'u', password: 'pw' });
    expect(msg(() => customProxy('', 'p'))!.status).toBe(400);
  });

  test('metadata: caller keys only; string leaves flattened; the key cap counts the bookkeeping', () => {
    expect(callerMetadata({ a: '1', [BOOK.vendor]: 'steel' })).toEqual({ a: '1' });
    expect(flattenStrings({ run: { id: 'r', n: 3 }, env: 'ci', 'bad key': 'x', empty: '' })).toEqual({ 'run.id': 'r', env: 'ci' });
    const many = Object.fromEntries(Array.from({ length: 49 }, (_, i) => [`k${i}`, 'v']));
    expect(Object.keys(withBook(many, { [BOOK.vendor]: 'x' }, 'metadata')).length).toBe(50);
    expect(msg(() => withBook({ ...many, k49: 'v' }, { [BOOK.vendor]: 'x' }, 'metadata'))!.message).toBe('metadata: at most 49 keys on Platinum');
  });

  test('link lifetimes: as asked, else to the browser\'s end, clamped to 60..86400', () => {
    const now = Date.parse('2026-12-04T10:00:00Z');
    expect(linkTtlSeconds({ expires_at: null }, undefined, now)).toBe(3600);
    expect(linkTtlSeconds({ expires_at: '2026-12-04T10:05:00Z' }, undefined, now)).toBe(300);
    expect(linkTtlSeconds({ expires_at: '2026-12-04T10:00:10Z' }, undefined, now)).toBe(60);
    expect(linkTtlSeconds({ expires_at: null }, 999_999, now)).toBe(86400);
  });

  test('unknown fields are refused by name, never dropped', () => {
    const e = msg(() => onlyKnown({ a: 1, newField: true }, ['a'], 'browserSettings.', 'Browserbase'))!;
    expect(e.message).toBe('browserSettings.newField is not supported on Platinum: it is not part of the Browserbase API that Platinum serves');
    expect(e.param).toBe('browserSettings.newField');
    expect(msg(() => onlyKnown({ a: 1, gone: undefined }, ['a'], '', 'X'))).toBeNull();
  });

  test('viewport: both integers or nothing', () => {
    expect(viewportField({ width: 800, height: 600 }, 'v')).toEqual({ width: 800, height: 600 });
    expect(viewportField({}, 'v')).toBeUndefined();
    expect(msg(() => viewportField({ width: 800 }, 'v'))!.status).toBe(400);
  });
});

describe('native backend', () => {
  function capture(answer: (req: Request) => Response) {
    const seen: { req: Request; body: string }[] = [];
    const dispatch = async (req: Request) => { seen.push({ req, body: req.method === 'GET' ? '' : await req.clone().text() }); return answer(req); };
    const from = new Request('http://api.test/compat/x', { headers: { 'user-agent': 'sdk/1', 'x-pt-peer-ip': '203.0.113.9', cookie: 'secret=1' } });
    return { seen, backend: nativeBackend({ auth: AUTH, token: 'pt_live_tok', dispatch, from }) };
  }
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  test('each call is an internal /v1/browsers request carrying the caller\'s identity, key and client', async () => {
    const { seen, backend } = capture(() => json({ id: 'brw_1', cdp_url: 'wss://x' }, 201));
    await backend.create({ max_duration_minutes: 5 }, { idempotencyKey: 'idem-key-123' });
    const { req, body } = seen[0];
    expect(new URL(req.url).pathname).toBe('/v1/browsers');
    expect(req.method).toBe('POST');
    expect(internalAuth(req)).toBe(AUTH);
    expect(req.headers.get('authorization')).toBe('Bearer pt_live_tok');
    expect(req.headers.get('idempotency-key')).toBe('idem-key-123');
    expect(req.headers.get('user-agent')).toBe('sdk/1');
    expect(req.headers.get('x-pt-peer-ip')).toBe('203.0.113.9');
    expect(req.headers.get('cookie')).toBeNull();
    expect(JSON.parse(body)).toEqual({ max_duration_minutes: 5 });
  });

  test('paths: ids encoded, list query with metadata filters, profiles under /profiles', async () => {
    const { seen, backend } = capture(() => json({ rows: [], total: 0, has_more: false, cdp_url: 'x', expires_at: 'y', id: 'bpf_1' }));
    await backend.list({ limit: 10, offset: 20, metadata: { 'run.id': 'r 1' } });
    await backend.get('brw_a/../b');
    await backend.cdpUrl('brw_1', 120);
    await backend.liveUrl('brw_1', 'view', 300);
    await backend.saveProfile('brw_1', 'bpf_1');
    await backend.createProfile({ name: 'n' });
    await backend.deleteProfile('bpf_1');
    const lines = seen.map((s) => `${s.req.method} ${new URL(s.req.url).pathname}${new URL(s.req.url).search} ${s.body}`);
    expect(lines).toEqual([
      'GET /v1/browsers?limit=10&offset=20&metadata%5Brun.id%5D=r+1 ',
      'GET /v1/browsers/brw_a%2F..%2Fb ',
      'POST /v1/browsers/brw_1/cdp-url {"ttl_seconds":120}',
      'POST /v1/browsers/brw_1/live-url {"mode":"view","ttl_seconds":300}',
      'POST /v1/browsers/brw_1/save-profile {"profile_id":"bpf_1"}',
      'POST /v1/browsers/profiles {"name":"n"}',
      'DELETE /v1/browsers/profiles/bpf_1 ',
    ]);
  });

  test('a native refusal keeps its status, code, message and Retry-After', async () => {
    const { backend } = capture(() => json({ error: 'too many browsers', code: 'browser_limit' }, 429, { 'retry-after': '7' }));
    const e = await backend.get('brw_1').catch((x) => x);
    expect(e).toBeInstanceOf(BrowserCompatError);
    expect([e.status, e.code, e.message, e.retryAfterS]).toEqual([429, 'browser_limit', 'too many browsers', 7]);
  });

  test('a create field the native API does not serve yet is reported by name', async () => {
    const { backend } = capture(() => json({ error: 'body: Unrecognized keys: "persist", "viewport"', code: 'bad_request' }, 400));
    const e = await backend.create({ persist: true, viewport: { width: 1, height: 1 } }).catch((x) => x);
    expect(e).toBeInstanceOf(NativeFieldUnsupported);
    expect(e.fields).toEqual(['persist', 'viewport']);
    // Any other unknown key is a plain 400: this layer sent something it should not have.
    const other = capture(() => json({ error: 'body: Unrecognized key: "bogus"', code: 'bad_request' }, 400));
    expect(await other.backend.create({}).catch((x) => x)).toBeInstanceOf(BrowserCompatError);
  });

  test('unrecognizedKeys and fromNative', () => {
    expect(unrecognizedKeys('proxy.country: bad; body: Unrecognized key: "record"')).toEqual(['record']);
    expect(unrecognizedKeys('name: too long')).toEqual([]);
    expect(fromNative(500, 'plain text', null).message).toBe('plain text');
    expect(fromNative(404, { error: 'browser not found', code: 'not_found' }).code).toBe('not_found');
  });
});

describe('session lifecycle', () => {
  test('createSession: persist is the native API\'s where it is served', async () => {
    const fake = new FakeBackend({ serves: ['persist'] });
    const p = await fake.createProfile({ name: 'p' });
    const b = await createSession(fake, { profile_id: p.id, persist: true, metadata: {} }, { fieldNames: {} });
    expect(fake.creates[0].persist).toBe(true);
    expect(persistOf(b)).toEqual({ profileId: p.id, by: 'native' });
  });

  test('createSession: falls back to saving at release, after the vendor\'s check', async () => {
    const fake = new FakeBackend();
    const p = await fake.createProfile({ name: 'p' });
    const body = { profile_id: p.id, persist: true, metadata: { [BOOK.profile]: p.id } };
    let checked = 0;
    const b = await createSession(fake, body, { fieldNames: {}, beforeReleasePersist: () => { checked++; } });
    expect(checked).toBe(1);
    expect(fake.creates[0].persist).toBeUndefined();
    expect(persistOf(b)).toEqual({ profileId: p.id, by: 'release' });
    const refused = await createSession(fake, body, { fieldNames: {}, beforeReleasePersist: () => { throw unsupported('x', 'no'); } }).catch((e) => e);
    expect(refused.message).toBe('x is not supported on Platinum: no');
  });

  test('createSession: another unserved field is refused under the vendor\'s name for it', async () => {
    const fake = new FakeBackend();
    const e = await createSession(fake, { viewport: { width: 800, height: 600 } }, { fieldNames: { viewport: 'dimensions' } }).catch((x) => x);
    expect(e.message).toBe('dimensions is not supported on Platinum: this Platinum deployment does not set a browser viewport yet (its window follows the browser fingerprint)');
    expect(e.param).toBe('dimensions');
  });

  test('releaseSession: saves first (release mode), deletes either way, reports a failed save', async () => {
    const fake = new FakeBackend();
    const p = await fake.createProfile({ name: 'p' });
    const b = await createSession(fake, { profile_id: p.id, persist: true, metadata: { [BOOK.profile]: p.id } }, { fieldNames: {} });
    const after = await releaseSession(fake, b.id);
    expect(after.status).toBe('deleted');
    expect(fake.ops().slice(-3)).toEqual(['saveProfile', 'delete', 'get']);
    // Released again: nothing more to do.
    expect((await releaseSession(fake, b.id)).status).toBe('deleted');

    const b2 = await createSession(fake, { profile_id: p.id, persist: true, metadata: { [BOOK.profile]: p.id } }, { fieldNames: {} });
    fake.opts.failSave = new BrowserCompatError(502, 'guest timeout', { code: 'browser_profile_save_failed' });
    const e = await releaseSession(fake, b2.id).catch((x) => x);
    expect([e.status, e.code]).toEqual([502, 'profile_save_failed']);
    expect(e.message).toBe(`the session was released, but its profile ${p.id} was not saved: guest timeout`);
    expect((await fake.get(b2.id)).status).toBe('deleted');
  });

  test('walkList: pages through the native list, keeps what matches, resumes after a cursor', async () => {
    const fake = new FakeBackend();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) { ids.push((await fake.create({ metadata: { i: String(i) } })).id); await Bun.sleep(2); }
    const newestFirst = [...ids].reverse();
    const first = await walkList(fake, { want: 2 });
    expect(first.rows.map((r) => r.id)).toEqual(newestFirst.slice(0, 2));
    expect(first.more).toBe(true);
    const next = await walkList(fake, { want: 2, after: newestFirst[1] });
    expect(next.rows.map((r) => r.id)).toEqual(newestFirst.slice(2, 4));
    const last = await walkList(fake, { want: 5, after: newestFirst[3] });
    expect([last.rows.length, last.more]).toEqual([1, false]);
    expect((await walkList(fake, { want: 5, after: 'brw_gone' })).cursorFound).toBe(false);
    expect((await walkList(fake, { want: 10, keep: (b) => b.metadata.i === '3' })).rows.map((r) => r.id)).toEqual([ids[3]]);
  });
});

describe('vendor app', () => {
  const spec = { vendor: 'acme', label: 'Acme', tokenHeaders: ['x-acme-key'], envelope: (e: BrowserCompatError) => ({ msg: e.message, code: e.code }) };
  function make(over: Partial<VendorDeps> = {}) {
    const fake = new FakeBackend();
    const deps: VendorDeps = {
      authenticate: async (_r, t) => (t === 'pt_live_ok' ? AUTH : null),
      backend: () => fake,
      ...over,
    };
    const { app, finish } = vendorApp(spec, deps);
    app.post('/v1/echo', async (c) => c.json({ body: (await jsonBody(c)) ?? null, org: c.get('backend').orgId }));
    app.get('/v1/boom', () => { throw new Error('kaboom'); });
    const root = new Hono();
    root.route('/compat/acme', finish());
    return root;
  }
  const req = (app: Hono, path: string, init: RequestInit & { key?: string | null } = {}) => {
    const headers = new Headers(init.headers);
    if (init.key !== null) headers.set('x-acme-key', init.key ?? 'pt_live_ok');
    return app.request(path, { ...init, headers });
  };

  test('the vendor header, then Bearer', () => {
    const r = (h: Record<string, string>) => new Request('http://x/', { headers: h });
    expect(vendorToken(r({ 'x-acme-key': ' k1 ' }), ['x-acme-key'])).toBe('k1');
    expect(vendorToken(r({ authorization: 'Bearer k2' }), ['x-acme-key'])).toBe('k2');
    expect(vendorToken(r({ authorization: 'Basic k3' }), ['x-acme-key'])).toBeUndefined();
  });

  test('no key, a wrong key, an auth outage', async () => {
    const app = make();
    const none = await req(app, '/compat/acme/v1/echo', { method: 'POST', key: null });
    expect(none.status).toBe(401);
    expect(((await none.json()) as any).msg).toBe('missing API key: send your Platinum API key (pt_live_…) in the x-acme-key header, as the Acme SDK does');
    expect((await req(app, '/compat/acme/v1/echo', { method: 'POST', key: 'pt_live_bad' })).status).toBe(401);
    const down = make({ authenticate: async () => { throw new Error('db down'); } });
    const r = await req(down, '/compat/acme/v1/echo', { method: 'POST' });
    expect([r.status, r.headers.get('retry-after')]).toEqual([503, '2']);
  });

  test('one write charge per mutating vendor call; a refusal is 429 with Retry-After', async () => {
    const charged: string[] = [];
    const app = make({ chargeWrite: (_a, m) => { charged.push(m); return charged.length > 1 ? 4 : null; } });
    expect((await req(app, '/compat/acme/v1/echo', { method: 'POST', body: '{}' })).status).toBe(200);
    const r = await req(app, '/compat/acme/v1/echo', { method: 'POST', body: '{}' });
    expect([r.status, r.headers.get('retry-after'), ((await r.json()) as any).code]).toEqual([429, '4', 'rate_limited']);
    await req(app, '/compat/acme/v1/nothing-to-charge');
    expect(charged).toEqual(['POST', 'POST']);
  });

  test('bodies: JSON or empty; not JSON is 400; over the cap is 413', async () => {
    const app = make();
    expect(await (await req(app, '/compat/acme/v1/echo', { method: 'POST', body: '{"a":1}' })).json()).toEqual({ body: { a: 1 }, org: 'org_fake' });
    expect(await (await req(app, '/compat/acme/v1/echo', { method: 'POST' })).json()).toEqual({ body: null, org: 'org_fake' });
    expect((await req(app, '/compat/acme/v1/echo', { method: 'POST', body: '{nope' })).status).toBe(400);
    expect((await req(app, '/compat/acme/v1/echo', { method: 'POST', body: 'x'.repeat(BODY_MAX_BYTES + 1) })).status).toBe(413);
  });

  test('a path the vendor serves and this layer does not: 501, final; a crash: 500 without the stack', async () => {
    const app = make();
    const r = await req(app, '/compat/acme/v1/extensions/ext_1');
    expect([r.status, r.headers.get('x-should-retry')]).toEqual([501, 'false']);
    expect(await r.json()).toEqual({ msg: 'GET /v1/extensions/ext_1 is not supported by Platinum\'s Acme compatibility', code: 'not_implemented' });
    const crash = await req(app, '/compat/acme/v1/boom');
    expect(crash.status).toBe(500);
    expect(await crash.json()).toEqual({ msg: 'internal error', code: 'internal_error' });
  });
});
