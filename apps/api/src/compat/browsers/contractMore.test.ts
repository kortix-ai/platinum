// Contract test: the OFFICIAL Kernel, Browser Use, Hyperbrowser and Anchor SDKs (@onkernel/sdk,
// browser-use-sdk, @hyperbrowser/sdk, anchorbrowser), changed only in base URL and API key,
// against the compat routers over real HTTP. The browser service is the in-memory fake
// (fakeBackend.fixture.ts), so this proves each vendor's wire contract: every path, header, body
// and answer its SDK reads. Where a Chromium is found (contractEnv.fixture.ts), every fake
// browser's CDP URL is that Chromium's, and Playwright connects through the URL the SDK returned,
// navigates, and carries a cookie into the next session through a profile; without one, those
// steps are skipped and the SDK contract still runs.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import Kernel from '@onkernel/sdk';
import { BrowserUse, BrowserUseError } from 'browser-use-sdk/v4';
import { BrowserUse as BrowserUseV3 } from 'browser-use-sdk/v3';
import { Hyperbrowser, HyperbrowserError } from '@hyperbrowser/sdk';
import { createAnchorbrowserClient, Profiles as AnchorProfiles, Sessions as AnchorSessions, BadRequestError as AnchorBadRequest } from 'anchorbrowser';
import { FakeBackend } from './fakeBackend.fixture';
import { startContractEnv, type ContractEnv } from './contractEnv.fixture';
import { BOOK, IDLE_BACKSTOP_MIN } from './core/mapping';
import type { VendorDeps } from './core/vendorApp';
import { kernelRoutes } from './kernel/router';
import { browserUseRoutes } from './browseruse/router';
import { hyperbrowserRoutes } from './hyperbrowser/router';
import { anchorRoutes } from './anchor/router';
import { idFrom } from './browseruse/map';

// The Kernel SDK warns once under Bun about Playwright, which runs under Node here.
process.env.KERNEL_SUPPRESS_BUN_WARNING = 'true';

const KEY = 'pt_live_contract_key';
const ORG = 'org_contract';

let env: ContractEnv;
let api: ReturnType<typeof Bun.serve>;
let fake: FakeBackend;
let base = '';
const chrome = () => !!env.chrome;

beforeAll(async () => {
  env = await startContractEnv();
  fake = new FakeBackend({ orgId: ORG, cdp: env.cdp || undefined, chromium: !!env.cdp, serves: ['viewport'] });
  const deps: VendorDeps = {
    authenticate: async (_req, token) => (token === KEY ? { orgId: ORG, apiKeyId: 'key_contract', role: 'org', orgRole: 'owner' } : null),
    backend: () => fake,
  };
  const app = new Hono();
  app.route('/compat/kernel', kernelRoutes(deps));
  app.route('/compat/browser-use', browserUseRoutes(deps));
  app.route('/compat/hyperbrowser', hyperbrowserRoutes(deps));
  app.route('/compat/anchor', anchorRoutes(deps));
  api = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });
  base = `http://127.0.0.1:${api.port}`;
}, 60_000);

afterAll(() => {
  api?.stop(true);
  env?.stop();
});

// ── Kernel ───────────────────────────────────────────────────────────────────

describe('Kernel SDK (@onkernel/sdk 0.159.0)', () => {
  const kernel = () => new Kernel({ apiKey: KEY, baseURL: `${base}/compat/kernel`, maxRetries: 0 });

  test('browsers: create → connect Playwright via cdp_ws_url → navigate → live view → delete', async () => {
    const k = kernel();
    const b = await k.browsers.create({ tags: { team: 'growth' }, timeout_seconds: 300 });
    expect(b.session_id).toStartWith('brw_');
    expect(b.cdp_ws_url).toBe(fake.opts.cdp ?? 'ws://127.0.0.1:9/devtools/browser/fake');
    expect(b.browser_live_view_url).toContain('mode=control');
    expect(b.headless).toBe(true);
    expect(b.timeout_seconds).toBe(300);
    expect(b.tags).toEqual({ team: 'growth' });
    // Kernel's inactivity timeout ENDS the session (the compat idle sweep, in whole minutes); the
    // native idle pause comes later, only as a backstop.
    expect(fake.creates.at(-1)).toMatchObject({ idle_timeout_minutes: 5 + IDLE_BACKSTOP_MIN, metadata: { team: 'growth', [BOOK.vendor]: 'kernel', [BOOK.idleEnd]: '5' } });
    expect(fake.creates.at(-1)!.max_duration_minutes).toBeUndefined();

    if (chrome()) expect((await env.browse(b.cdp_ws_url, '/kernel')).title).toBe('compat /kernel');

    const got = await k.browsers.retrieve(b.session_id);
    expect(got.cdp_ws_url).toBeTruthy();
    expect(got.browser_live_view_url).toContain('mode=control');
    const view = await k.browsers.liveView.create(b.session_id, { scope: 'read' });
    expect([view.scope, view.url.includes('mode=view')]).toEqual(['read', true]);
    expect((await k.browsers.liveView.create(b.session_id, { scope: 'control', ttl_seconds: 600 })).url).toContain('mode=control');

    const listed: string[] = [];
    for await (const x of k.browsers.list({ tags: { team: 'growth' } })) listed.push(x.session_id);
    expect(listed).toEqual([b.session_id]);

    await k.browsers.deleteByID(b.session_id);
    expect(await k.browsers.retrieve(b.session_id).catch((e) => e)).toBeInstanceOf(Kernel.NotFoundError);
    const deleted = await k.browsers.retrieve(b.session_id, { include_deleted: true });
    expect(deleted.deleted_at).toBeTruthy();
  }, 60_000);

  test('create options map to the native create; a name finds the browser', async () => {
    const k = kernel();
    const b = await k.browsers.create({
      name: 'checkout-bot', headless: false, region: 'eu-west', viewport: { width: 1280, height: 720 },
      location: { timezone: 'Europe/Berlin', locale: 'de-DE' }, fingerprint: { os: 'macos' }, stealth: true,
      memory: '2GiB', kiosk_mode: false, gpu: false, platform: { os: 'linux' }, proxy: { mode: 'default' },
    });
    expect(fake.creates.at(-1)).toMatchObject({
      name: 'checkout-bot', headful: true, region: 'eu-west', viewport: { width: 1280, height: 720 },
      fingerprint: { platform: 'mac', timezone: 'Europe/Berlin', locale: 'de-DE' }, proxy: { type: 'managed' },
    });
    // stealth asks for CAPTCHA solving where it is served; this deployment does not serve it.
    expect(fake.creates.at(-1)!.solve_captchas).toBeUndefined();
    expect([b.stealth, b.captcha_solver.enabled, b.headless, b.region, b.name]).toEqual([true, false, false, 'eu-west', 'checkout-bot']);
    expect((await k.browsers.retrieve('checkout-bot')).session_id).toBe(b.session_id);
    const dup = await k.browsers.create({ name: 'checkout-bot' }).catch((e) => e);
    expect(dup).toBeInstanceOf(Kernel.ConflictError);
    await k.browsers.deleteByID('checkout-bot');
  });

  test('start_url opens in the first page', async () => {
    if (!chrome()) return;
    const k = kernel();
    const b = await k.browsers.create({ start_url: env.siteUrl('/start') });
    expect(await env.firstPageUrl(b.cdp_ws_url)).toBe(env.siteUrl('/start'));
    await k.browsers.deleteByID(b.session_id);
  });

  test('profiles: create → load with save_changes → delete saves it → the next browser starts signed in', async () => {
    const k = kernel();
    const p = await k.profiles.create({ name: 'kernel-login' });
    expect(p.id).toStartWith('bpf_');
    expect((await k.profiles.retrieve('kernel-login')).id).toBe(p.id);
    const first = await k.browsers.create({ profile: { name: 'kernel-login', save_changes: true } });
    expect(first.profile?.id).toBe(p.id);
    expect(first.profile_save_changes).toBe(true);
    expect(fake.creates.at(-1)!.metadata![BOOK.persist]).toBe('release');
    if (chrome()) await env.browse(first.cdp_ws_url, '/login');
    await k.browsers.deleteByID(first.session_id);
    expect(fake.profiles.get(p.id)!.saved_at).toBeTruthy();
    const next = await k.browsers.create({ profile: { id: p.id } });
    if (chrome()) expect((await env.browse(next.cdp_ws_url, '/me')).text).toBe('session=signed-in-42');
    // A running browser saved into a profile by name, made when missing.
    const saved = await k.browsers.saveProfile(next.session_id, { name: 'kernel-snapshot' });
    expect(saved.name).toBe('kernel-snapshot');
    await k.browsers.deleteByID(next.session_id);
    const names: string[] = [];
    for await (const x of k.profiles.list({ query: 'kernel-' })) names.push(x.name!);
    expect(names.sort()).toEqual(['kernel-login', 'kernel-snapshot']);
    await k.profiles.delete('kernel-login');
    await k.profiles.delete(saved.id);
    expect(await k.profiles.retrieve('kernel-login').catch((e) => e)).toBeInstanceOf(Kernel.NotFoundError);
  }, 60_000);

  test('what Platinum cannot do is Kernel\'s 400 naming the field', async () => {
    const k = kernel();
    const cases: [Record<string, unknown>, string][] = [
      [{ gpu: true }, 'gpu'],
      [{ kiosk_mode: true }, 'kiosk_mode'],
      [{ extensions: [{ name: 'x' }] }, 'extensions'],
      [{ proxy: { name: 'my-proxy' } }, 'proxy.name'],
      [{ memory: '8GiB' }, 'memory'],
      [{ captcha_solver: { enabled: true } }, 'captcha_solver.enabled'],
      [{ start_replay: true }, 'start_replay'],
      [{ region: 'ap-southeast' }, 'region "ap-southeast"'],
      [{ platform: { os: 'macos' } }, 'platform.os'],
      [{ bogus_field: 1 }, 'bogus_field'],
    ];
    for (const [params, field] of cases) {
      const err = await k.browsers.create(params as never).then(() => null, (e) => e);
      expect({ field, cls: err?.constructor?.name }).toEqual({ field, cls: 'BadRequestError' });
      expect({ field, body: err.error }).toEqual({ field, body: expect.objectContaining({ code: 'unsupported_parameter', unsupported_fields: [field] }) });
    }
    const deletedList = await k.browsers.list({ status: 'deleted' }).catch((e) => e);
    expect(deletedList).toBeInstanceOf(Kernel.BadRequestError);
    const notServed = await k.browsers.curl('brw_01NOPE0000000000000000000', { url: 'https://example.com' }).catch((e) => e);
    expect([notServed.status, notServed.error?.code]).toEqual([501, 'not_implemented']);
    const wrongKey = await new Kernel({ apiKey: 'pt_live_wrong', baseURL: `${base}/compat/kernel`, maxRetries: 0 }).browsers.list().catch((e) => e);
    expect(wrongKey).toBeInstanceOf(Kernel.AuthenticationError);
  });
});

// ── Browser Use ──────────────────────────────────────────────────────────────

describe('Browser Use SDK (browser-use-sdk 3.12.1: v4 and v3)', () => {
  const bu = (v: 'v3' | 'v4' = 'v4') => new BrowserUse({ apiKey: KEY, baseUrl: `${base}/compat/browser-use/api/${v}`, maxRetries: 0 });

  test('browsers: create → connect Playwright via cdpUrl → navigate → live URL → stop', async () => {
    const c = bu();
    const s = await c.browsers.create({ metadata: { job: 'crawl' }, proxyCountryCode: null, timeout: 15 });
    // Browser Use ids are UUIDs (its Python SDK validates them): the browser's ULID written as one.
    expect(s.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(fake.browsers.has(idFrom('brw', s.id))).toBe(true);
    expect(s.status).toBe('active');
    expect(s.cdpUrl).toBe(fake.opts.cdp ?? 'ws://127.0.0.1:9/devtools/browser/fake');
    expect(s.liveUrl).toContain('mode=control');
    expect(s.metadata).toEqual({ job: 'crawl' });
    expect(fake.creates.at(-1)).toMatchObject({ max_duration_minutes: 15, on_expire: 'delete', metadata: { job: 'crawl', [BOOK.vendor]: 'browser-use' } });
    expect(fake.creates.at(-1)!.proxy).toBeUndefined();

    if (chrome()) expect((await env.browse(s.cdpUrl!, '/bu')).title).toBe('compat /bu');

    const got = await c.browsers.get(s.id);
    expect([got.status, !!got.cdpUrl, !!got.liveUrl]).toEqual(['active', true, true]);
    const page = await c.browsers.list({ metadata: ['job=crawl'] });
    expect([page.items.map((x) => x.id), page.totalItems]).toEqual([[s.id], 1]);
    expect((await c.browsers.list({ metadata: ['job'] })).items.map((x) => x.id)).toEqual([s.id]);

    const stopped = await c.browsers.stop(s.id);
    expect([stopped.status, !!stopped.finishedAt]).toEqual(['stopped', true]);
    expect((await c.browsers.get(s.id)).status).toBe('stopped');
  }, 60_000);

  test('Browser Use\'s defaults: the US residential proxy, and CAPTCHA solving where it is served', async () => {
    const c = bu();
    const plain = await c.browsers.create({});
    expect(fake.creates.at(-1)).toMatchObject({ proxy: { type: 'managed', country: 'US' }, max_duration_minutes: 60 });
    expect(fake.creates.at(-1)!.solve_captchas).toBeUndefined();
    await c.browsers.stop(plain.id);
    const was = fake.opts.serves;
    fake.opts.serves = ['viewport', 'solve_captchas'];
    try {
      const s = await c.browsers.create({ proxyCountryCode: 'de', browserScreenWidth: 1280, browserScreenHeight: 800 });
      expect(fake.creates.at(-1)).toMatchObject({ proxy: { type: 'managed', country: 'DE' }, solve_captchas: true, viewport: { width: 1280, height: 800 } });
      await c.browsers.stop(s.id);
      const off = await c.browsers.create({ solveCaptchas: false, customProxy: { host: 'proxy.example', port: 8080, username: 'u', password: 'p', ignoreCertErrors: false } });
      expect(fake.creates.at(-1)!.solve_captchas).toBeUndefined();
      expect(fake.creates.at(-1)!.proxy).toEqual({ type: 'custom', server: 'http://proxy.example:8080', username: 'u', password: 'p' });
      await c.browsers.stop(off.id);
    } finally { fake.opts.serves = was; }
  });

  test('profiles: create → session with profileId → stop saves it → the next session starts signed in', async () => {
    const c = bu();
    const p = await c.profiles.create({ name: 'Support login', userId: 'user-7' });
    const pid = idFrom('bpf', p.id);
    expect([pid.startsWith('bpf_'), p.name, p.userId]).toEqual([true, 'Support login', 'user-7']);
    const first = await c.browsers.create({ profileId: p.id, proxyCountryCode: null });
    expect(fake.creates.at(-1)).toMatchObject({ profile_id: pid });
    if (chrome()) await env.browse(first.cdpUrl!, '/login');
    await c.browsers.stop(first.id);
    expect(fake.profiles.get(pid)!.saved_at).toBeTruthy();
    const next = await c.browsers.create({ profileId: p.id, proxyCountryCode: null });
    if (chrome()) expect((await env.browse(next.cdpUrl!, '/me')).text).toBe('session=signed-in-42');
    await c.browsers.stop(next.id);

    const renamed = await c.profiles.update(p.id, { name: 'Support (EU)' });
    expect([renamed.name, renamed.userId]).toEqual(['Support (EU)', 'user-7']);
    const found = await c.profiles.list({ query: 'user-7' });
    expect([found.items.map((x) => x.id), found.totalItems]).toEqual([[p.id], 1]);
    await c.profiles.delete(p.id);
    expect((await c.profiles.get(p.id).catch((e) => e)).statusCode).toBe(404);
  }, 60_000);

  test('the v3 entry point reaches the same browsers', async () => {
    const v3 = new BrowserUseV3({ apiKey: KEY, baseUrl: `${base}/compat/browser-use/api/v3`, maxRetries: 0 });
    const s = await v3.browsers.create({ proxyCountryCode: null });
    expect((await bu().browsers.get(s.id)).status).toBe('active');
    expect((await v3.browsers.stop(s.id)).status).toBe('stopped');
  });

  test('what Platinum cannot do is Browser Use\'s 422 naming the field', async () => {
    const c = bu();
    const cases: [Record<string, unknown>, string][] = [
      [{ allowResizing: true }, 'allowResizing'],
      [{ pdfRendererEnabled: false }, 'pdfRendererEnabled'],
      [{ extensionIds: ['ext'] }, 'extensionIds'],
      [{ networkPolicyId: '00000000-0000-0000-0000-000000000000' }, 'networkPolicyId'],
      [{ customProxy: { host: 'h', port: 1, caBundle: 'pem' } }, 'customProxy.caBundle'],
      [{ enableRecording: true }, 'enableRecording'],
      [{ solveCaptchas: true }, 'solveCaptchas'],
      [{ bogusField: 1 }, 'bogusField'],
    ];
    for (const [params, field] of cases) {
      const err = await c.browsers.create({ proxyCountryCode: null, ...params } as never).then(() => null, (e) => e);
      expect({ field, ok: err instanceof BrowserUseError, status: err?.statusCode }).toEqual({ field, ok: true, status: 422 });
      expect({ field, loc: err.detail.detail[0].loc.join('.') }).toEqual({ field, loc: field });
      expect(err.message).toContain(`${field} is not supported on Platinum`);
    }
    const stoppedList = await c.browsers.list({ filterBy: 'stopped' }).catch((e) => e);
    expect(stoppedList.statusCode).toBe(422);
    const missing = await c.browsers.get('brw_01NOPE0000000000000000000').catch((e) => e);
    expect([missing.statusCode, missing.message]).toEqual([404, 'browser not found']);
    const notServed = await c.runs.list().catch((e) => e);
    expect(notServed.statusCode).toBe(501);
    const wrongKey = await new BrowserUse({ apiKey: 'pt_live_wrong', baseUrl: `${base}/compat/browser-use/api/v4`, maxRetries: 0 }).browsers.list().catch((e) => e);
    expect(wrongKey.statusCode).toBe(401);
  });
});

// ── Hyperbrowser ─────────────────────────────────────────────────────────────

describe('Hyperbrowser SDK (@hyperbrowser/sdk 1.6.0)', () => {
  const hb = () => new Hyperbrowser({ apiKey: KEY, baseUrl: `${base}/compat/hyperbrowser` });

  test('sessions: create → connect Playwright via wsEndpoint → navigate → live URL → stop', async () => {
    const h = hb();
    const s = await h.sessions.create({
      useProxy: true, proxyCountry: 'DE', screen: { width: 1280, height: 720 }, viewOnlyLiveView: true, timeoutMinutes: 10,
      operatingSystems: ['windows'], locales: ['de'], useStealth: true, region: 'europe-west',
    });
    expect(s.id).toStartWith('brw_');
    expect([s.status, s.teamId]).toEqual(['active', ORG]);
    expect(s.wsEndpoint).toBe(fake.opts.cdp ?? 'ws://127.0.0.1:9/devtools/browser/fake');
    expect(s.liveUrl).toContain('mode=view');
    expect(s.launchState).toMatchObject({ useProxy: true, viewOnlyLiveView: true, screen: { width: 1280, height: 720 } });
    expect(fake.creates.at(-1)).toMatchObject({
      max_duration_minutes: 10, on_expire: 'delete', region: 'eu-west', proxy: { type: 'managed', country: 'DE' },
      viewport: { width: 1280, height: 720 }, fingerprint: { platform: 'windows', locale: 'de' },
    });

    if (chrome()) expect((await env.browse(s.wsEndpoint, '/hb')).title).toBe('compat /hb');

    const got = await h.sessions.get(s.id, { liveViewTtlSeconds: 600 });
    expect([got.status, !!got.wsEndpoint, got.liveUrl?.includes('mode=view')]).toEqual(['active', true, true]);
    const listed = await h.sessions.list({ status: 'active' });
    expect(listed.sessions.some((x) => x.id === s.id)).toBe(true);
    expect(listed.totalCount).toBeGreaterThanOrEqual(1);

    expect(await h.sessions.stop(s.id)).toEqual({ success: true });
    const after = await h.sessions.get(s.id);
    expect([after.status, after.wsEndpoint, !!after.endTime]).toEqual(['closed', '', true]);
  }, 60_000);

  test('profiles: create → persistChanges saves it at stop → the next session starts signed in', async () => {
    const h = hb();
    const p = await h.profiles.create({ name: 'hb login' });
    expect([p.id.startsWith('bpf_'), p.name]).toEqual([true, 'hb login']);
    const first = await h.sessions.create({ profile: { id: p.id, persistChanges: true } });
    expect(first.launchState?.profile).toEqual({ id: p.id, persistChanges: true });
    if (chrome()) await env.browse(first.wsEndpoint, '/login');
    await h.sessions.stop(first.id);
    expect(fake.profiles.get(p.id)!.saved_at).toBeTruthy();
    const next = await h.sessions.create({ profile: { id: p.id } });
    if (chrome()) expect((await env.browse(next.wsEndpoint, '/me')).text).toBe('session=signed-in-42');
    await h.sessions.stop(next.id);
    expect((await h.profiles.get(p.id)).teamId).toBe(ORG);
    expect((await h.profiles.list({ name: 'hb log' })).profiles.map((x) => x.id)).toEqual([p.id]);
    expect(await h.profiles.delete(p.id)).toEqual({ success: true });
  }, 60_000);

  test('what Platinum cannot do is Hyperbrowser\'s 400 naming the field', async () => {
    const h = hb();
    const cases: [Record<string, unknown>, string][] = [
      [{ adblock: true }, 'adblock'],
      [{ useUltraStealth: true }, 'useUltraStealth'],
      [{ useProxy: true, proxyCity: 'berlin' }, 'proxyCity'],
      [{ enableWebRecording: true }, 'enableWebRecording'],
      [{ solveCaptchas: true }, 'solveCaptchas'],
      [{ extensionIds: ['e'] }, 'extensionIds'],
      [{ operatingSystems: ['android'] }, 'operatingSystems'],
      [{ region: 'asia-south' }, 'region "asia-south"'],
      [{ bogusField: true }, 'bogusField'],
    ];
    for (const [params, field] of cases) {
      const err = await h.sessions.create(params as never).then(() => null, (e) => e);
      expect({ field, ok: err instanceof HyperbrowserError, status: err?.statusCode, code: err?.code }).toEqual({ field, ok: true, status: 400, code: 'UNSUPPORTED_PARAMETER' });
      expect({ field, param: err.details?.param }).toEqual({ field, param: field });
    }
    const closed = await h.sessions.list({ status: 'closed' }).catch((e) => e);
    expect(closed.statusCode).toBe(400);
    const missing = await h.sessions.get('brw_01NOPE0000000000000000000').catch((e) => e);
    expect([missing.statusCode, missing.code]).toEqual([404, 'NOT_FOUND']);
    const notServed = await h.scrape.start({ url: 'https://example.com' }).catch((e) => e);
    expect([notServed.statusCode, notServed.code]).toEqual([501, 'NOT_IMPLEMENTED']);
    const wrongKey = await new Hyperbrowser({ apiKey: 'pt_live_wrong', baseUrl: `${base}/compat/hyperbrowser` }).sessions.list().catch((e) => e);
    expect(wrongKey.statusCode).toBe(401);
  });
});

// ── Anchor ───────────────────────────────────────────────────────────────────

describe('Anchor SDK (anchorbrowser 1.0.0)', () => {
  const anchor = (key = KEY) => createAnchorbrowserClient({ baseUrl: `${base}/compat/anchor`, auth: () => key });

  test('sessions: create → connect Playwright via cdp_url → navigate → pages and live view → end', async () => {
    const client = anchor();
    const created: any = await AnchorSessions.createSession({
      client,
      body: {
        session: { tags: ['scrape', 'eu'], timeout: { max_duration: 30, idle_timeout: 10 }, proxy: { active: true, type: 'anchor_proxy', country_code: 'de' } },
        browser: { headless: { active: true }, viewport: { width: 1280, height: 720 }, extra_stealth: { active: true } },
      },
    });
    const s = created.data;
    expect(s.id).toStartWith('brw_');
    expect(s.cdp_url).toBe(fake.opts.cdp ?? 'ws://127.0.0.1:9/devtools/browser/fake');
    expect(s.live_view_url).toContain('mode=control');
    expect(fake.creates.at(-1)).toMatchObject({
      max_duration_minutes: 30, on_expire: 'delete', idle_timeout_minutes: 10 + IDLE_BACKSTOP_MIN, proxy: { type: 'managed', country: 'DE' },
      viewport: { width: 1280, height: 720 },
    });
    // Anchor records unless told not to: asked where it is served; this deployment does not serve it.
    expect(fake.creates.at(-1)!.record).toBeUndefined();

    if (chrome()) expect((await env.browse(s.cdp_url, '/anchor')).title).toBe('compat /anchor');

    const got: any = await AnchorSessions.getSession({ client, path: { session_id: s.id } });
    expect([got.data.status, got.data.tags, got.data.team_id, !!got.data.cdp_url]).toEqual(['running', ['scrape', 'eu'], ORG, true]);
    const pages: any = await AnchorSessions.getSessionPages({ client, path: { session_id: s.id } });
    expect(pages.data.items.length).toBeGreaterThanOrEqual(1);
    expect(pages.data.items[0].frontend_url).toContain('mode=control');
    const listed: any = await AnchorSessions.listSessions({ client, query: { tags: 'scrape', sort_order: 'desc' } });
    expect([listed.data.sessions.map((x: any) => x.id), listed.data.total]).toEqual([[s.id], 1]);

    expect(await AnchorSessions.deleteSession({ client, path: { session_id: s.id } })).toEqual({ data: { status: 'success' } });
    expect(((await AnchorSessions.getSession({ client, path: { session_id: s.id } })) as any).data.status).toBe('completed');
  }, 60_000);

  test('session.initial_url opens in the first page; live_view.read_only is a view-only link', async () => {
    const client = anchor();
    const s: any = (await AnchorSessions.createSession({
      client, body: { session: { initial_url: env.siteUrl('/first'), live_view: { read_only: true }, recording: { active: false } } },
    })).data;
    expect(s.live_view_url).toContain('mode=view');
    if (chrome()) expect(await env.firstPageUrl(s.cdp_url)).toBe(env.siteUrl('/first'));
    await AnchorSessions.deleteSession({ client, path: { session_id: s.id } });
  });

  test('profiles: browser.profile with persist saves at the end → the next session starts signed in', async () => {
    const client = anchor();
    const first: any = (await AnchorSessions.createSession({ client, body: { browser: { profile: { name: 'anchor-login', persist: true } } } })).data;
    if (chrome()) await env.browse(first.cdp_url, '/login');
    await AnchorSessions.deleteSession({ client, path: { session_id: first.id } });
    const prof: any = await AnchorProfiles.getProfile({ client, path: { name: 'anchor-login' } });
    expect([prof.data.name, prof.data.status]).toEqual(['anchor-login', 'ready']);
    const next: any = (await AnchorSessions.createSession({ client, body: { browser: { profile: { name: 'anchor-login' } } } })).data;
    if (chrome()) expect((await env.browse(next.cdp_url, '/me')).text).toBe('session=signed-in-42');

    // A profile made from a running session: saved now, and again when the session ends.
    expect(await AnchorProfiles.createProfile({ client, body: { name: 'from-session', source: 'session', session_id: next.id, description: 'copy' } }))
      .toEqual({ data: { status: 'success' } });
    const saves = fake.ops().filter((o) => o === 'saveProfile').length;
    await AnchorSessions.deleteSession({ client, path: { session_id: next.id } });
    expect(fake.ops().filter((o) => o === 'saveProfile').length).toBe(saves + 1);
    const all: any = await AnchorProfiles.listProfiles({ client });
    expect(all.data.items.map((p: any) => p.name).sort()).toEqual(['anchor-login', 'from-session']);
    expect(all.data.items.find((p: any) => p.name === 'from-session')).toMatchObject({ description: 'copy', session_id: next.id });
    for (const name of ['anchor-login', 'from-session']) await AnchorProfiles.deleteProfile({ client, path: { name } });
    expect((await AnchorProfiles.getProfile({ client, path: { name: 'anchor-login' } }).catch((e) => e)).status).toBe(404);
  }, 60_000);

  test('what Platinum cannot do is Anchor\'s 400 naming the field', async () => {
    const client = anchor();
    const cases: [Record<string, unknown>, string][] = [
      [{ browser: { adblock: { active: true } } }, 'browser.adblock.active'],
      [{ browser: { captcha_solver: { active: true } } }, 'browser.captcha_solver.active'],
      [{ session: { recording: { active: true } } }, 'session.recording.active'],
      [{ session: { proxy: { active: true, type: 'anchor_proxy', region: 'ca', city: 'la' } } }, 'session.proxy.region'],
      [{ session: { live_view: { one_time_url: true } } }, 'session.live_view.one_time_url'],
      [{ browser: { extensions: ['ext'] } }, 'browser.extensions'],
      [{ integrations: [{ id: 'i', type: '1PASSWORD' }] }, 'integrations'],
      [{ bogus: 1 }, 'bogus'],
    ];
    for (const [body, field] of cases) {
      const err = await AnchorSessions.createSession({ client, body: body as never }).then(() => null, (e) => e);
      expect({ field, ok: err instanceof AnchorBadRequest, status: err?.status }).toEqual({ field, ok: true, status: 400 });
      expect({ field, param: err.error?.error?.param, code: err.error?.error?.code }).toEqual({ field, param: field, code: 400 });
      expect(err.message).toContain(`${field} is not supported on Platinum`);
    }
    const missing = await AnchorSessions.getSession({ client, path: { session_id: 'brw_01NOPE0000000000000000000' } }).catch((e) => e);
    expect([missing.status, missing.error?.error?.message]).toEqual([404, 'browser not found']);
    const wrongKey = await AnchorSessions.listSessions({ client: anchor('pt_live_wrong') }).catch((e) => e);
    expect(wrongKey.status).toBe(401);
  });

  test('ending every session ends the Anchor ones and leaves every other browser alone', async () => {
    const client = anchor();
    const kernel = new Kernel({ apiKey: KEY, baseURL: `${base}/compat/kernel`, maxRetries: 0 });
    const other = await kernel.browsers.create({});
    const a: any = (await AnchorSessions.createSession({ client, body: {} })).data;
    expect(await AnchorSessions.deleteAllSessions({ client })).toEqual({ data: { status: 'success' } });
    expect(((await AnchorSessions.getSession({ client, path: { session_id: a.id } })) as any).data.status).toBe('completed');
    expect((await kernel.browsers.retrieve(other.session_id)).session_id).toBe(other.session_id);
    await kernel.browsers.deleteByID(other.session_id);
  });
});

test('Chromium for the Playwright steps', () => {
  // Visible in the run: whether the Playwright half ran here.
  console.log(env.chrome ? `contractMore: Playwright steps ran against ${env.chrome}` : 'contractMore: no Chromium found, Playwright steps skipped');
  expect(true).toBe(true);
});
