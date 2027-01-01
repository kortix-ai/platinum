// Contract test: the OFFICIAL Browserbase and Steel SDKs (@browserbasehq/sdk, steel-sdk), changed
// only in baseURL and API key, against the compat routers over real HTTP. The browser service is
// the in-memory fake (fakeBackend.fixture.ts), so this proves the vendor wire contract: every path,
// header, body and answer each SDK reads. Where a Chromium is found (PT_TEST_CHROME, Playwright's
// cache, or a system Chrome), every fake browser's CDP URL is that Chromium's, and Playwright
// (playwright-core, run under Node) connects through the URL the SDK returned, navigates, and
// carries cookies across sessions through a context/profile; without one, those steps are
// skipped and the SDK contract still runs.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import Browserbase from '@browserbasehq/sdk';
import Steel from 'steel-sdk';
import type { SessionCreateParams as BBCreate } from '@browserbasehq/sdk/resources/sessions/sessions';
import type { SessionCreateParams as SteelCreate } from 'steel-sdk/resources/sessions/sessions';
import { FakeBackend } from './fakeBackend.fixture';
import { BrowserCompatError } from './core/errors';
import { BOOK } from './core/mapping';
import type { VendorDeps } from './core/vendorApp';
import { browserbaseRoutes } from './browserbase/router';
import { steelRoutes } from './steel/router';

const KEY = 'pt_live_contract_key';
const OPERATOR = 'operator-token-contract';
const ORG = 'org_contract';

function findChrome(): string | null {
  // PT_TEST_CHROME=none runs the SDK contract alone, as on a machine with no Chromium.
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME === 'none' ? null : process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache/ms-playwright'), '/opt/pt/ms-playwright']) {
    if (!cache || !existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  for (const p of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) if (existsSync(p)) return p;
  return null;
}

const chrome = findChrome();
let chromeProc: ReturnType<typeof Bun.spawn> | null = null;
let chromeDir = '';
let cdp = '';
let site: ReturnType<typeof Bun.serve>;
let api: ReturnType<typeof Bun.serve>;
let fake: FakeBackend;
let bb: Browserbase;
let steel: Steel;

async function startChrome(path: string): Promise<string> {
  chromeDir = mkdtempSync(join(tmpdir(), 'pt-compat-chrome-'));
  chromeProc = Bun.spawn([path, '--headless=new', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${chromeDir}`,
    '--no-first-run', '--no-default-browser-check', 'about:blank'], { stderr: 'pipe', stdout: 'ignore' });
  const reader = (chromeProc.stderr as ReadableStream<Uint8Array>).getReader();
  let buf = '';
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value);
    const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
    if (m) { reader.releaseLock(); return m[1]; }
  }
  throw new Error(`Chromium did not print its DevTools endpoint: ${buf.slice(-500)}`);
}

beforeAll(async () => {
  if (chrome) cdp = await startChrome(chrome);
  // A site to browse: a page that names itself in its title and sets a cookie when asked.
  site = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(req) {
      const u = new URL(req.url);
      const headers: Record<string, string> = { 'content-type': 'text/html' };
      if (u.pathname === '/login') headers['set-cookie'] = 'session=signed-in-42; Path=/; Max-Age=3600';
      return new Response(`<title>compat ${u.pathname}</title><p>${req.headers.get('cookie') ?? 'no cookie'}</p>`, { headers });
    },
  });
  fake = new FakeBackend({ orgId: ORG, cdp: cdp || undefined, chromium: !!cdp, serves: ['viewport'] });
  const deps: VendorDeps = {
    authenticate: async (_req, token) => (token === KEY ? { orgId: ORG, apiKeyId: 'key_contract', role: 'org', orgRole: 'owner' }
      : token === OPERATOR ? { orgId: 'org_operator', apiKeyId: null, role: 'admin' } : null),
    backend: () => fake,
  };
  const app = new Hono();
  app.route('/compat/browserbase', browserbaseRoutes(deps));
  app.route('/compat/steel', steelRoutes(deps));
  api = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });
  const base = `http://127.0.0.1:${api.port}`;
  bb = new Browserbase({ apiKey: KEY, baseURL: `${base}/compat/browserbase`, maxRetries: 0 });
  steel = new Steel({ steelAPIKey: KEY, baseURL: `${base}/compat/steel`, maxRetries: 0 });
}, 60_000);

afterAll(() => {
  api?.stop(true);
  site?.stop(true);
  if (chromeProc) chromeProc.kill(9);
  if (chromeDir) rmSync(chromeDir, { recursive: true, force: true });
});

const siteUrl = (p: string) => `http://127.0.0.1:${site.port}${p}`;

/** Connects Playwright to a URL an SDK handed out, browses, and returns what the page saw. Under
 *  Node (pwBrowse.fixture.mjs): Playwright's CDP client never finishes its connect under Bun. */
async function browse(cdpUrl: string, path: string): Promise<{ title: string; text: string; cookies: string[] }> {
  const p = Bun.spawn(['node', join(import.meta.dir, 'pwBrowse.fixture.mjs'), cdpUrl, siteUrl(path)], { stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`playwright (node) exited ${code}: ${err.slice(-800)}`);
  return JSON.parse(out.trim().split('\n').pop()!);
}

describe('Browserbase SDK (@browserbasehq/sdk 2.30.0)', () => {
  test('sessions: create → connect Playwright via connectUrl → navigate → debug URLs → release', async () => {
    const s = await bb.sessions.create({ projectId: 'any-project', keepAlive: true, userMetadata: { run: { id: 'r-1' }, env: 'ci' } });
    expect(s.id).toStartWith('brw_');
    expect(s.status).toBe('RUNNING');
    expect(s.projectId).toBe(ORG);
    expect(s.keepAlive).toBe(true);
    expect(s.connectUrl).toBe(fake.opts.cdp ?? 'ws://127.0.0.1:9/devtools/browser/fake');
    expect(s.seleniumRemoteUrl).toBe('');
    // The native create it made: Browserbase's 5-minute default timeout, deleted at the end.
    expect(fake.creates.at(-1)).toMatchObject({ max_duration_minutes: 5, on_expire: 'delete', idle_timeout_minutes: 0 });
    expect(fake.creates.at(-1)!.metadata).toMatchObject({ 'run.id': 'r-1', env: 'ci', [BOOK.vendor]: 'browserbase', [BOOK.keepAlive]: 'true' });

    if (chrome) {
      const seen = await browse(s.connectUrl, '/hello');
      expect(seen.title).toBe('compat /hello');
    }

    const got = await bb.sessions.retrieve(s.id);
    expect(got.status).toBe('RUNNING');
    expect(got.userMetadata).toEqual({ run: { id: 'r-1' }, env: 'ci' });
    expect(got.connectUrl).toBeTruthy();

    const live = await bb.sessions.debug(s.id);
    expect(live.debuggerFullscreenUrl).toStartWith('https://app.example.test/live#');
    expect(live.debuggerFullscreenUrl).toContain('mode=control');
    expect(live.wsUrl).toBeTruthy();
    expect(Array.isArray(live.pages)).toBe(true);
    if (chrome) expect(live.pages.some((p) => p.url === siteUrl('/hello') && p.title === 'compat /hello')).toBe(true);

    const listed = await bb.sessions.list({ q: "user_metadata['run']['id']:'r-1'" });
    expect(listed.map((x) => x.id)).toEqual([s.id]);
    expect(await bb.sessions.list({ q: "user_metadata['run']['id']:'nope'" })).toEqual([]);
    expect((await bb.sessions.list({ status: 'RUNNING' })).some((x) => x.id === s.id)).toBe(true);

    const released = await bb.sessions.update(s.id, { status: 'REQUEST_RELEASE' });
    expect(released.status).toBe('COMPLETED');
    expect(released.endedAt).toBeTruthy();
    expect((await bb.sessions.retrieve(s.id)).status).toBe('COMPLETED');
  }, 60_000);

  test('create options map to the native create', async () => {
    const s = await bb.sessions.create({
      region: 'eu-central-1', api_timeout: 3600, proxies: [{ type: 'browserbase', geolocation: { country: 'de' } }],
      browserSettings: { os: 'windows', viewport: { width: 1280, height: 720 }, verified: true, solveCaptchas: false, blockAds: false },
    });
    expect(fake.creates.at(-1)).toMatchObject({
      region: 'eu-west', max_duration_minutes: 60, proxy: { type: 'managed', country: 'DE' },
      fingerprint: { platform: 'windows' }, viewport: { width: 1280, height: 720 }, web_bot_auth: true,
    });
    expect(s.region).toBe('eu-central-1');
    await bb.sessions.update(s.id, { status: 'REQUEST_RELEASE' });
  });

  test('what Platinum cannot do is the SDK\'s typed error with a clear message, never a silent no-op', async () => {
    const cases: [BBCreate, RegExp][] = [
      [{ browserSettings: { blockAds: true } }, /browserSettings\.blockAds is not supported on Platinum: ad blocking/],
      [{ browserSettings: { recordSession: true } }, /browserSettings\.recordSession is not supported on Platinum: this Platinum deployment does not record/],
      [{ browserSettings: { os: 'mobile' } }, /browserSettings\.os is not supported/],
      [{ proxies: [{ type: 'browserbase', geolocation: { country: 'US', city: 'New York' } }] }, /city is not supported/],
      [{ region: 'ap-southeast-1' }, /region "ap-southeast-1" is not supported on Platinum: Platinum has no region there/],
      [{ extensionId: 'ext_1' }, /extensionId is not supported/],
      [{ browserSettings: { context: { id: 'bpf_missing' } } }, /browser profile not found/],
    ];
    for (const [params, msg] of cases) {
      const err = await bb.sessions.create(params).then(() => null, (e) => e);
      expect({ params, ok: err instanceof Browserbase.APIError }).toEqual({ params, ok: true });
      expect({ params, message: String(err.message) }).toEqual({ params, message: expect.stringMatching(msg) });
    }
    const bad = await bb.sessions.create({ browserSettings: { blockAds: true } }).catch((e) => e);
    expect(bad).toBeInstanceOf(Browserbase.BadRequestError);
    expect(bad.status).toBe(400);
    expect(bad.error).toMatchObject({ statusCode: 400, error: 'Bad Request', code: 'unsupported_parameter' });
    const listEnded = await bb.sessions.list({ status: 'COMPLETED' }).catch((e) => e);
    expect(listEnded).toBeInstanceOf(Browserbase.BadRequestError);
    const notServed = await bb.extensions.retrieve('ext_1').catch((e) => e);
    expect(notServed.status).toBe(501);
    expect(String(notServed.message)).toContain('GET /v1/extensions/ext_1 is not supported by Platinum\'s Browserbase compatibility');
    const missing = await bb.sessions.retrieve('brw_01NOPE0000000000000000000').catch((e) => e);
    expect(missing).toBeInstanceOf(Browserbase.NotFoundError);
    const wrongKey = await new Browserbase({ apiKey: 'pt_live_wrong', baseURL: bb.baseURL, maxRetries: 0 }).sessions.list().catch((e) => e);
    expect(wrongKey).toBeInstanceOf(Browserbase.AuthenticationError);
  });

  test('contexts: create → use with persist → release saves it → the next session starts signed in', async () => {
    const ctx = await bb.contexts.create({ projectId: 'any-project' });
    expect(ctx.id).toStartWith('bpf_');
    expect(ctx.cipherAlgorithm).toBe('AES-256-CBC');
    expect((await bb.contexts.retrieve(ctx.id)).projectId).toBe(ORG);

    // This deployment's native API saves no profile at every stop (fake serves no `persist`), so a
    // context is saved at REQUEST_RELEASE, which needs a keepAlive session; without it, a 400 says so.
    const noKeep = await bb.sessions.create({ browserSettings: { context: { id: ctx.id, persist: true } } }).catch((e) => e);
    expect(noKeep).toBeInstanceOf(Browserbase.BadRequestError);
    expect(String(noKeep.message)).toContain('create the session with keepAlive: true and release it with REQUEST_RELEASE');

    const first = await bb.sessions.create({ keepAlive: true, browserSettings: { context: { id: ctx.id, persist: true } } });
    expect(first.contextId).toBe(ctx.id);
    expect(fake.creates.at(-1)).toMatchObject({ profile_id: ctx.id });
    expect(fake.creates.at(-1)!.persist).toBeUndefined();
    expect(fake.creates.at(-1)!.metadata![BOOK.persist]).toBe('release');
    if (chrome) expect((await browse(first.connectUrl, '/login')).cookies).toContain('session=signed-in-42');
    await bb.sessions.update(first.id, { status: 'REQUEST_RELEASE' });
    expect(fake.ops()).toContain('saveProfile');

    const second = await bb.sessions.create({ browserSettings: { context: { id: ctx.id, persist: false } } });
    if (chrome) {
      const seen = await browse(second.connectUrl, '/account');
      expect(seen.text).toBe('session=signed-in-42');
    } else {
      expect(fake.profiles.get(ctx.id)!.cookies.length).toBeGreaterThan(0);
    }
    await bb.sessions.update(second.id, { status: 'REQUEST_RELEASE' });

    await bb.contexts.delete(ctx.id);
    expect(await bb.contexts.retrieve(ctx.id).catch((e) => e)).toBeInstanceOf(Browserbase.NotFoundError);
  }, 60_000);

  test('contexts on a deployment that saves at every stop: persist is the native API\'s', async () => {
    const was = fake.opts.serves;
    fake.opts.serves = ['viewport', 'persist'];
    try {
      const ctx = await bb.contexts.create({ name: 'native-persist' });
      const s = await bb.sessions.create({ browserSettings: { context: { id: ctx.id, persist: true } } });
      expect(fake.creates.at(-1)).toMatchObject({ profile_id: ctx.id, persist: true });
      expect(fake.creates.at(-1)!.metadata![BOOK.persist]).toBe('native');
      const saves = fake.ops().filter((o) => o === 'saveProfile').length;
      await bb.sessions.update(s.id, { status: 'REQUEST_RELEASE' });
      // The native delete saved it; this layer did not save it a second time.
      expect(fake.ops().filter((o) => o === 'saveProfile').length).toBe(saves);
      expect(fake.profiles.get(ctx.id)!.saved_at).toBeTruthy();
    } finally { fake.opts.serves = was; }
  });

  test('a failed save at release still releases, and says the context was not saved', async () => {
    const ctx = await bb.contexts.create({ name: 'save-fails' });
    const s = await bb.sessions.create({ keepAlive: true, browserSettings: { context: { id: ctx.id, persist: true } } });
    fake.opts.failSave = new BrowserCompatError(502, 'the browser\'s state could not be read: guest timeout', { code: 'browser_profile_save_failed' });
    const err = await bb.sessions.update(s.id, { status: 'REQUEST_RELEASE' }).catch((e) => e);
    expect(err.status).toBe(502);
    expect(String(err.message)).toContain(`the session was released, but its profile ${ctx.id} was not saved`);
    expect((await bb.sessions.retrieve(s.id)).status).toBe('COMPLETED');
  });
});

describe('Steel SDK (steel-sdk 0.24.0)', () => {
  test('sessions: create → connect Playwright via websocketUrl → navigate → live URLs → release', async () => {
    const s = await steel.sessions.create({ metadata: { job: 'crawl', attempt: 3 } });
    expect(s.id).toStartWith('brw_');
    expect(s.status).toBe('live');
    expect(s.timeout).toBe(300_000);
    expect(s.headless).toBe(true);
    expect(s.websocketUrl).toBeTruthy();
    expect(s.debugUrl).toContain('mode=control');
    expect(s.sessionViewerUrl).toContain('mode=view');
    expect(s.metadata).toEqual({ job: 'crawl', attempt: '3' });
    expect(fake.creates.at(-1)).toMatchObject({ max_duration_minutes: 5, on_expire: 'delete', idle_timeout_minutes: 0 });

    if (chrome) expect((await browse(s.websocketUrl, '/steel')).title).toBe('compat /steel');

    const got = await steel.sessions.retrieve(s.id);
    expect(got.status).toBe('live');
    expect(got.websocketUrl).toBeTruthy();

    const r = await steel.sessions.release(s.id);
    expect(r.success).toBe(true);
    const after = await steel.sessions.retrieve(s.id);
    expect(after.status).toBe('released');
    expect(after.releaseReason).toBe('user_requested');
    expect(after.websocketUrl).toBe('');
  }, 60_000);

  test('list pages with Steel\'s cursor, and the SDK\'s auto-pagination walks every page', async () => {
    const made = [];
    for (let i = 0; i < 3; i++) made.push((await steel.sessions.create({ metadata: { batch: 'paging' } })).id);
    const first = await steel.sessions.list({ limit: 2, metadata: { batch: 'paging' } });
    expect(first.sessions.length).toBe(2);
    const all: string[] = [];
    for await (const s of steel.sessions.list({ limit: 2, metadata: { batch: 'paging' } })) all.push(s.id);
    expect(all.sort()).toEqual([...made].sort());
    for (const id of made) await steel.sessions.release(id);
  });

  test('create options map to the native create', async () => {
    const s = await steel.sessions.create({
      region: 'eu-central', timeout: 90_000, useProxy: { geolocation: { country: 'GB' } }, headless: false,
      dimensions: { width: 1280, height: 720 }, stealthConfig: { skipFingerprintInjection: true }, blockAds: false,
      debugConfig: { interactive: false },
    });
    expect(fake.creates.at(-1)).toMatchObject({
      region: 'eu-west', max_duration_minutes: 2, proxy: { type: 'managed', country: 'GB' }, headful: true,
      viewport: { width: 1280, height: 720 }, fingerprint: false,
    });
    expect(s.debugUrl).toContain('mode=view');
    expect(s.proxySource).toBe('steel');
    expect(s.browserMode).toBe('standard');
    expect(s.dimensions).toEqual({ width: 1280, height: 720 });
    await steel.sessions.release(s.id);
    const custom = await steel.sessions.create({ proxyUrl: 'http://user:pw@proxy.example:8080' });
    expect(fake.creates.at(-1)!.proxy).toEqual({ type: 'custom', server: 'http://user:pw@proxy.example:8080' });
    expect(custom.proxySource).toBe('external');
    await steel.sessions.release(custom.id);
  });

  test('profiles: persistProfile saves at release, profileId starts the next session from it', async () => {
    const s = await steel.sessions.create({ persistProfile: true });
    expect(s.profileId).toStartWith('bpf_');
    expect(s.persistProfile).toBe(true);
    if (chrome) await browse(s.websocketUrl, '/login');
    await steel.sessions.release(s.id);
    expect(fake.profiles.get(s.profileId!)!.saved_at).toBeTruthy();
    const next = await steel.sessions.create({ profileId: s.profileId });
    if (chrome) expect((await browse(next.websocketUrl, '/me')).text).toBe('session=signed-in-42');
    await steel.sessions.release(next.id);
  }, 60_000);

  test('what Platinum cannot do is the SDK\'s typed error naming the field', async () => {
    const cases: [SteelCreate, string][] = [
      [{ userAgent: 'Mozilla/5.0 custom' }, 'userAgent'],
      [{ blockAds: true }, 'blockAds'],
      [{ sessionContext: { cookies: [] } }, 'sessionContext'],
      [{ solveCaptcha: true }, 'solveCaptcha'],
      [{ inactivityTimeout: 60_000 }, 'inactivityTimeout'],
      [{ useProxy: { type: 'fixed' } }, 'useProxy.type'],
      [{ region: 'ap-northeast' }, 'region "ap-northeast"'],
    ];
    for (const [params, param] of cases) {
      const err = await steel.sessions.create(params).then(() => null, (e) => e);
      expect({ param, cls: err?.constructor?.name }).toEqual({ param, cls: 'BadRequestError' });
      expect({ param, body: err.error }).toEqual({ param, body: expect.objectContaining({ code: 'unsupported_parameter', param, retryable: false }) });
    }
    const released = await steel.sessions.list({ status: 'released' }).catch((e) => e);
    expect(released.status).toBe(400);
    const missing = await steel.sessions.retrieve('brw_01NOPE0000000000000000000').catch((e) => e);
    expect(missing.status).toBe(404);
    expect(missing.error).toMatchObject({ code: 'not_found', message: 'browser not found' });
    const wrongKey = await new Steel({ steelAPIKey: 'pt_live_wrong', baseURL: steel.baseURL, maxRetries: 0 }).sessions.list().catch((e) => e);
    expect(wrongKey.status).toBe(401);
  });

  test('releaseAll releases the Steel sessions and leaves every other browser alone', async () => {
    const other = await bb.sessions.create({});
    const a = await steel.sessions.create({});
    const b = await steel.sessions.create({});
    const r = await steel.sessions.releaseAll();
    expect(r.success).toBe(true);
    expect((await steel.sessions.retrieve(a.id)).status).toBe('released');
    expect((await steel.sessions.retrieve(b.id)).status).toBe('released');
    expect((await bb.sessions.retrieve(other.id)).status).toBe('RUNNING');
    await bb.sessions.update(other.id, { status: 'REQUEST_RELEASE' });
  });
});

test('Chromium for the Playwright steps', () => {
  // Visible in the run: whether the Playwright half ran here.
  console.log(chrome ? `contract: Playwright steps ran against ${chrome}` : 'contract: no Chromium found, Playwright steps skipped');
  expect(true).toBe(true);
});

describe('review fixes, through the real SDKs', () => {
  test('M1: an operator credential is refused, typed as the SDK types a 403', async () => {
    const opBB = await new Browserbase({ apiKey: OPERATOR, baseURL: bb.baseURL, maxRetries: 0 }).sessions.list().catch((e) => e);
    expect(opBB).toBeInstanceOf(Browserbase.PermissionDeniedError);
    const opSteel = await new Steel({ steelAPIKey: OPERATOR, baseURL: steel.baseURL, maxRetries: 0 }).sessions.releaseAll().catch((e) => e);
    expect([opSteel.status, opSteel.error?.code]).toEqual([403, 'operator_credential_refused']);
  });

  test('L2: a release whose save failed stays failed through the SDKs\' own retries', async () => {
    // Default retries (2): without x-should-retry: false the retry finds the browser gone and succeeds.
    const bbRetry = new Browserbase({ apiKey: KEY, baseURL: bb.baseURL });
    const ctx = await bb.contexts.create({ name: 'retry-save' });
    const s = await bb.sessions.create({ keepAlive: true, browserSettings: { context: { id: ctx.id, persist: true } } });
    fake.opts.failSave = new BrowserCompatError(502, 'guest timeout', { code: 'browser_profile_save_failed' });
    const before = fake.ops().filter((o) => o === 'delete').length;
    const err = await bbRetry.sessions.update(s.id, { status: 'REQUEST_RELEASE' }).catch((e) => e);
    expect([err.status, err.error?.code]).toEqual([502, 'profile_save_failed']);
    expect(fake.ops().filter((o) => o === 'delete').length - before).toBe(1);

    const steelRetry = new Steel({ steelAPIKey: KEY, baseURL: steel.baseURL });
    const p = await steel.sessions.create({ persistProfile: true });
    fake.opts.failSave = new BrowserCompatError(502, 'guest timeout', { code: 'browser_profile_save_failed' });
    const sErr = await steelRetry.sessions.release(p.id).catch((e) => e);
    expect([sErr.status, sErr.error?.code]).toEqual([502, 'profile_save_failed']);
  }, 30_000);

  test('L8: a persistProfile create retried with its Idempotency-Key makes one profile and one session', async () => {
    const profilesBefore = fake.profiles.size;
    const opts = { idempotencyKey: `steel-retry-${Date.now()}` };
    const a = await steel.sessions.create({ persistProfile: true }, opts);
    const b = await steel.sessions.create({ persistProfile: true }, opts);
    expect([b.id, b.profileId]).toEqual([a.id, a.profileId]);
    expect(fake.profiles.size - profilesBefore).toBe(1);
    await steel.sessions.release(a.id);
  });
});

