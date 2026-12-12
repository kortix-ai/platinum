// start_url on POST /v1/browsers and the guarded save-profile, against real Postgres.
//
// The sandbox layer is faked at internalRequest and the guest at execInvm, as in
// api/browsers.int.test.ts. Two guest modes:
//   - faked: the in-guest scripts answer what a test sets (always runs with a database);
//   - real: where a Chromium is found (PT_TEST_CHROME, or playwright's in its cache), the
//     in-guest scripts themselves (startUrl.ts START_URL_SCRIPT, profileGuest.ts capture) run
//     here against a local Chromium behind the guest's own CDP proxy (guest/cdp-proxy.cjs), and
//     a local site sets the cookies. Only the two ports in the scripts are changed.
//
// Installs module mocks: run in its own process (scripts/test-files.sh does).

import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { BROWSER_TEMPLATE, CHROMIUM_FLAGS, PROFILE_DIR } from './image';
import { PROFILE_GUEST_SCRIPT } from './profileGuest';
import { START_URL_SCRIPT } from './startUrl';

// Profiles are sealed under secrets.ts's key.
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
const calls: { method: string; path: string; body?: any }[] = [];
let lastSandbox = '';
let templateId = '';

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ method, path, body });
    if (method === 'POST' && path === '/') {
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      lastSandbox = id;
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));

// ── the guest ───────────────────────────────────────────────────────────────

type Exec = { ok: boolean; exit_code: number; stdout: string };
const guestCalls: { op: string; sandboxId: string; argv: string[] }[] = [];
let guestState: unknown = { cookies: [], origins: [] };
let startAnswer = '{"ok":true,"ms":12}';
// Set once the local Chromium is up: the in-guest scripts then run for real against it.
let real: { chromiumPort: number; proxyPort: number; userDataDir: string } | null = null;

async function runLocal(argv: string[], env: Record<string, string> = {}): Promise<Exec> {
  const p = Bun.spawn(argv, { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } });
  const [stdout, exit] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return { ok: true, exit_code: exit, stdout };
}

const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (sandboxId: string, cmd: string[]): Promise<Exec> => {
    if (cmd[0] === 'node' && cmd[2] === START_URL_SCRIPT) {
      guestCalls.push({ op: 'start-url', sandboxId, argv: cmd });
      if (!real) return { ok: true, exit_code: startAnswer.includes('"ok":true') ? 0 : 1, stdout: startAnswer + '\n' };
      const script = START_URL_SCRIPT.replace('ws://127.0.0.1:3000/', `ws://127.0.0.1:${real.proxyPort}/`);
      return runLocal(['node', '-e', script, ...cmd.slice(3)]);
    }
    if (cmd[0] === 'node' && cmd[3] === 'capture') {
      guestCalls.push({ op: 'capture', sandboxId, argv: cmd });
      if (!real) return { ok: true, exit_code: 0, stdout: JSON.stringify({ ok: true, state: guestState }) + '\n' };
      // The profile guest reads its DevTools port from PT_PROFILE_CDP_PORT (default 9222), as in the guest.
      return runLocal(['node', '-e', PROFILE_GUEST_SCRIPT, 'capture', real.userDataDir], { PT_PROFILE_CDP_PORT: String(real.chromiumPort) });
    }
    if (cmd[0] === 'node' && cmd[3] === 'load') {
      guestCalls.push({ op: 'load', sandboxId, argv: cmd });
      return { ok: true, exit_code: 0, stdout: '{"ok":true,"cookies":2,"origins":1}\n' };
    }
    // Everything else is the CDP probe: Chromium answers.
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/145"}\n' };
  },
  writeFile: async (sandboxId: string, path: string) => { guestCalls.push({ op: 'write', sandboxId, argv: [path] }); },
  deletePath: async () => ({ ok: true }),
}));

const { browsersRoute, browsersGate } = await import('../api/browsers');
const { K, loadConfig, setConfig } = await import('../config');

const call = async (orgId: string, method: string, path: string, body?: unknown) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'org' }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  const res = await app.request(path, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() as any };
};

let org = '';
beforeAll(async () => {
  if (!DB_READY) return;
  await setConfig(K.BROWSERS_ENABLED, true, 'startUrlGuardedSave.int.test');
  await loadConfig();
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
});
afterAll(async () => {
  for (const p of procs) p.kill(9);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  site?.stop(true);
  if (!DB_READY) return;
  await setConfig(K.BROWSERS_ENABLED, false, 'startUrlGuardedSave.int.test');
  await pg`DELETE FROM browsers WHERE org_id = ${org}`;
  await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

const SIGNED_IN = {
  cookies: [
    { name: 'sid', value: 'secret-session-value', domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    { name: 'pref', value: 'dark', domain: '.example.com', path: '/', expires: 1893456000, httpOnly: false, secure: false, sameSite: 'Strict' },
  ],
  origins: [{ origin: 'https://app.example.com', localStorage: [{ name: 'token', value: 'secret-ls-value' }] }],
};
// Signed out: the site's session cookie is gone, its preference cookie (sent to app. too) stays.
const SIGNED_OUT = { cookies: [SIGNED_IN.cookies[1]], origins: [] };

// ── start_url ───────────────────────────────────────────────────────────────

dbTest('start_url is refused before any sandbox: not http(s), too long, and under restricted CDP anything but the public web', async () => {
  calls.length = 0;
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ start_url: 'ftp://example.com/' }, /http or https/],
    [{ start_url: 'javascript:alert(1)' }, /http or https/],
    [{ start_url: 'file:///etc/passwd' }, /http or https/],
    [{ start_url: 'https://example.com/?' + 'a'.repeat(4096) }, /4096/],
    [{ start_url: 'http://127.0.0.1:8080/', cdp_access: 'restricted' }, /public web/],
    [{ start_url: 'http://10.1.2.3/', cdp_access: 'restricted' }, /public web/],
    [{ start_url: 'http://169.254.169.254/latest/meta-data/', cdp_access: 'restricted' }, /public web/],
    [{ start_url: 'http://localhost/', cdp_access: 'restricted' }, /public web/],
    [{ start_url: 'http://[::1]/', cdp_access: 'restricted' }, /public web/],
    [{ start_url: 'https://example.com:9222/json/version', cdp_access: 'restricted' }, /public web/],
  ];
  for (const [body, msg] of refused) {
    const r = await call(org, 'POST', '/v1/browsers', body);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('bad_request');
    expect(r.body.error).toMatch(msg);
  }
  // Nothing was made for any of them.
  expect(calls).toEqual([]);
});

dbTest('start_url opens in the start tab last, after the profile loads, and the create answers once it committed', async () => {
  guestState = SIGNED_IN;
  const { body: { id: pid } } = await call(org, 'POST', '/v1/browsers/profiles', { name: 'start-url-profile' });
  // A browser to save from, without start_url: it runs no start step.
  guestCalls.length = 0;
  const plain = await call(org, 'POST', '/v1/browsers', { name: 'plain' });
  expect(plain.status).toBe(201);
  expect(guestCalls.filter((g) => g.op === 'start-url')).toEqual([]);
  expect((await call(org, 'POST', `/v1/browsers/${plain.body.id}/save-profile`, { profile_id: pid })).status).toBe(200);

  // Full CDP may open a private address: it is the caller's own browser, as a goto would be.
  guestCalls.length = 0;
  startAnswer = '{"ok":true,"ms":41}';
  const url = 'https://app.example.com/login?next=%2Faccount';
  const b = await call(org, 'POST', '/v1/browsers', { name: 'start', profile_id: pid, start_url: url });
  expect(b.status).toBe(201);
  expect(b.body.status).toBe('running');
  expect(b.body.cdp_url).toBeTruthy();
  expect(guestCalls.map((g) => g.op)).toEqual(['write', 'load', 'start-url']);
  const start = guestCalls[2];
  expect(start.sandboxId).toBe(b.body.sandbox_id);
  // The URL is an argument of its own, never inside a shell string.
  expect(start.argv[3]).toBe(url);

  const priv = await call(org, 'POST', '/v1/browsers', { name: 'private', start_url: 'http://10.1.2.3:8080/' });
  expect(priv.status).toBe(201);
  for (const x of [plain, b, priv]) await call(org, 'DELETE', `/v1/browsers/${x.body.id}`);
  await call(org, 'DELETE', `/v1/browsers/profiles/${pid}`);
}, 30_000);

dbTest('a start_url the start tab cannot commit fails the create with 422 start_url_failed and cleans the browser up', async () => {
  startAnswer = '{"ok":false,"error":"net::ERR_NAME_NOT_RESOLVED"}';
  calls.length = 0;
  try {
    const r = await call(org, 'POST', '/v1/browsers', { name: 'no-such-host', start_url: 'https://no-such-host.invalid/' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('start_url_failed');
    expect(r.body.error).toContain('net::ERR_NAME_NOT_RESOLVED');
    const sid = lastSandbox;
    expect(calls.some((c) => c.method === 'DELETE' && c.path === `/${sid}`)).toBe(true);
    const [row] = await pg`SELECT failed_at, last_error FROM browsers WHERE sandbox_id = ${sid}`;
    expect(row.failed_at).not.toBeNull();
    expect(row.last_error).toContain('net::ERR_NAME_NOT_RESOLVED');
  } finally { startAnswer = '{"ok":true,"ms":12}'; }
});

// ── guarded save ────────────────────────────────────────────────────────────

const stateOf = async (pid: string) => (await call(org, 'GET', `/v1/browsers/profiles/${pid}/state`)).body;
const savedAt = async (pid: string) => (await call(org, 'GET', `/v1/browsers/profiles/${pid}`)).body.saved_at;

dbTest('a guarded save keeps a signed-in profile: a jar short of the guard is refused 409 and the profile is left as it was', async () => {
  const { body: { id: pid } } = await call(org, 'POST', '/v1/browsers/profiles', { name: 'guarded' });
  const b = await call(org, 'POST', '/v1/browsers', { name: 'guarded-src' });
  expect(b.status).toBe(201);
  const save = (guard: Record<string, unknown>) => call(org, 'POST', `/v1/browsers/${b.body.id}/save-profile`, { profile_id: pid, ...guard });

  guestState = SIGNED_IN;
  const ok = await save({ require_origins: ['https://app.example.com'], min_cookies: 2 });
  expect(ok.status).toBe(200);
  expect(ok.body.cookie_count).toBe(2);
  const before = await stateOf(pid);
  const at = await savedAt(pid);
  expect(before).toEqual(SIGNED_IN);

  // The jar was cleared: nothing for the origin.
  guestState = { cookies: [], origins: [] };
  guestCalls.length = 0;
  const empty = await save({ require_origins: ['https://app.example.com'] });
  expect(empty.status).toBe(409);
  expect(empty.body.code).toBe('profile_save_refused');
  expect(empty.body.missing_origins).toEqual(['https://app.example.com']);
  expect(empty.body.cookie_count).toBe(0);
  expect(empty.body.error).toContain('left as it was');
  // It did capture: the guard judged the browser's real jar.
  expect(guestCalls.map((g) => g.op)).toEqual(['capture']);

  // Signed out, its preference cookie left: one cookie for the origin, fewer than min_cookies 2.
  guestState = SIGNED_OUT;
  const out = await save({ require_origins: ['https://app.example.com'], min_cookies: 2 });
  expect(out.status).toBe(409);
  expect(out.body.missing_origins).toEqual(['https://app.example.com']);
  expect(out.body.cookie_count).toBe(1);
  // min_cookies alone counts the whole jar.
  const few = await save({ min_cookies: 2 });
  expect(few.status).toBe(409);
  expect(few.body.missing_origins).toEqual([]);
  // The secure session cookie is never sent to the http origin: it does not count there.
  guestState = SIGNED_IN;
  const http = await save({ require_origins: ['http://app.example.com'], min_cookies: 2 });
  expect(http.status).toBe(409);

  // Every refusal left the profile exactly as the good save wrote it.
  expect(await stateOf(pid)).toEqual(before);
  expect(await savedAt(pid)).toBe(at);
  // No refusal carried a cookie's value.
  for (const r of [empty, out, few, http]) expect(JSON.stringify(r.body)).not.toContain('secret-');

  // Without a guard a save is what it always was: the signed-out jar replaces the profile.
  guestState = SIGNED_OUT;
  const unguarded = await save({});
  expect(unguarded.status).toBe(200);
  expect(unguarded.body.cookie_count).toBe(1);
  await call(org, 'DELETE', `/v1/browsers/${b.body.id}`);
  await call(org, 'DELETE', `/v1/browsers/profiles/${pid}`);
}, 30_000);

dbTest('a malformed guard is a 400 before any capture', async () => {
  const { body: { id: pid } } = await call(org, 'POST', '/v1/browsers/profiles', { name: 'guard-400' });
  const b = await call(org, 'POST', '/v1/browsers', { name: 'guard-400-src' });
  guestCalls.length = 0;
  for (const guard of [
    { require_origins: [] }, { require_origins: ['https://example.com/path'] }, { require_origins: ['ftp://example.com'] },
    { require_origins: ['example.com'] }, { require_origins: Array.from({ length: 21 }, (_, i) => `https://h${i}.example.com`) },
    { min_cookies: 0 }, { min_cookies: 1.5 }, { require_origin: ['https://example.com'] },
  ]) {
    const r = await call(org, 'POST', `/v1/browsers/${b.body.id}/save-profile`, { profile_id: pid, ...guard });
    expect(r.status).toBe(400);
  }
  expect(guestCalls).toEqual([]);
  await call(org, 'DELETE', `/v1/browsers/${b.body.id}`);
  await call(org, 'DELETE', `/v1/browsers/profiles/${pid}`);
});

// ── a real Chromium ─────────────────────────────────────────────────────────

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [join(homedir(), '.cache/ms-playwright'), '/opt/pt/ms-playwright']) {
    if (!existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const chrome = findChrome();
const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
let site: ReturnType<typeof Bun.serve> | null = null;
// What the local site saw: each path when its response started, and whether a slow page's body ended.
const served: string[] = [];
let slowBodyEnded = false;
const realTest = (name: string, fn: () => Promise<void>, ms: number) => test.skipIf(!DB_READY || !chrome)(name, fn, ms);

async function startReal() {
  if (real) return real;
  site = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      served.push(path);
      if (path === '/login') {
        // Signs in: an httpOnly session cookie and a preference cookie. Its body ends 2 s after its
        // headers, so a create that waited for the page's load would answer after that.
        const body = new ReadableStream({ async start(c) {
          c.enqueue(new TextEncoder().encode('<html><body>Signed in as demo@example.test'));
          await Bun.sleep(2000); slowBodyEnded = true;
          c.enqueue(new TextEncoder().encode('</body></html>')); c.close();
        } });
        const h = new Headers({ 'content-type': 'text/html' });
        h.append('set-cookie', 'sid=s-e2e-session; Path=/; HttpOnly; SameSite=Lax');
        h.append('set-cookie', 'pref=dark; Path=/; Max-Age=86400; SameSite=Lax');
        return new Response(body, { headers: h });
      }
      if (path === '/logout') {
        return new Response('<p>Signed out</p>', { headers: { 'content-type': 'text/html', 'set-cookie': 'sid=; Path=/; Max-Age=0' } });
      }
      return new Response('<p>home</p>', { headers: { 'content-type': 'text/html' } });
    },
  });
  // Below Linux's ephemeral range, like the guest e2e tests.
  const proxyPort = 26000 + Math.floor(Math.random() * 2000);
  const chromiumPort = proxyPort + 1;
  const userDataDir = mkdtempSync(join(tmpdir(), 'pt-start-url-'));
  dirs.push(userDataDir);
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${chromiumPort}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${userDataDir}` : f);
  procs.push(Bun.spawn([chrome!, ...flags, 'about:blank'], { stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'guest', 'cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(proxyPort), PT_CHROMIUM_PORT: String(chromiumPort), PT_PROXY_HOST: '127.0.0.1' },
    stdout: 'ignore', stderr: 'ignore',
  }));
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${chromiumPort}/json/version`).then((r) => r.ok, () => false)) break;
    await Bun.sleep(100);
  }
  real = { chromiumPort, proxyPort, userDataDir };
  return real;
}

/** One CDP call on the local Chromium's browser endpoint. */
async function browserCdp(method: string, params: object = {}): Promise<any> {
  const v = await (await fetch(`http://127.0.0.1:${real!.chromiumPort}/json/version`)).json() as { webSocketDebuggerUrl: string };
  const w = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  try {
    return await new Promise((r) => { w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id === 1) r(x.result); }; w.send(JSON.stringify({ id: 1, method, params })); });
  } finally { w.close(); }
}
const pageUrls = async () => ((await browserCdp('Target.getTargets')).targetInfos as { type: string; url: string }[])
  .filter((t) => t.type === 'page').map((t) => t.url);

realTest('real Chromium: start_url commits a local page in the start tab before the create answers, ahead of its load', async () => {
  const { userDataDir } = await startReal();
  expect(userDataDir).toBeTruthy();
  const origin = `http://127.0.0.1:${site!.port}`;
  served.length = 0;
  slowBodyEnded = false;
  const t0 = performance.now();
  const b = await call(org, 'POST', '/v1/browsers', { name: 'real-start', start_url: `${origin}/login` });
  const ms = performance.now() - t0;
  expect(b.status).toBe(201);
  // The page committed (its headers were served) and the create answered before its body ended.
  expect(served[0]).toBe('/login');
  expect(served.filter((p) => p === '/login')).toHaveLength(1);
  expect(slowBodyEnded).toBe(false);
  expect(ms).toBeLessThan(2000);
  expect(await pageUrls()).toEqual([`${origin}/login`]);
  await Bun.sleep(2200);

  // A host that does not resolve: the create fails with Chromium's own reason.
  const bad = await call(org, 'POST', '/v1/browsers', { name: 'real-bad', start_url: 'http://no-such-host.invalid/' });
  expect(bad.status).toBe(422);
  expect(bad.body.error).toContain('net::ERR_NAME_NOT_RESOLVED');
  await call(org, 'DELETE', `/v1/browsers/${b.body.id}`);
}, 60_000);

realTest('real Chromium: a guarded save of a signed-in local site succeeds; with the cookies cleared it is refused and the profile is unchanged', async () => {
  await startReal();
  const origin = `http://127.0.0.1:${site!.port}`;
  const { body: { id: pid } } = await call(org, 'POST', '/v1/browsers/profiles', { name: 'real-guarded' });
  // The site's sign-in page sets its cookies in the browser's start tab.
  const b = await call(org, 'POST', '/v1/browsers', { name: 'real-guarded', start_url: `${origin}/login` });
  expect(b.status).toBe(201);
  const save = (guard: Record<string, unknown>) => call(org, 'POST', `/v1/browsers/${b.body.id}/save-profile`, { profile_id: pid, ...guard });

  const ok = await save({ require_origins: [origin] });
  expect(ok.status).toBe(200);
  expect(ok.body.cookie_count).toBe(2);
  const good = await stateOf(pid);
  expect(good.cookies.map((c: any) => c.name).sort()).toEqual(['pref', 'sid']);
  const at = await savedAt(pid);

  // Signed out by the site: its session cookie expired, its preference cookie kept. One cookie for
  // the origin passes require_origins alone; min_cookies 2 refuses it.
  await browserCdp('Target.createTarget', { url: `${origin}/logout` });
  for (let i = 0; i < 50 && !served.includes('/logout'); i++) await Bun.sleep(100);
  await Bun.sleep(300);
  const out = await save({ require_origins: [origin], min_cookies: 2 });
  expect(out.status).toBe(409);
  expect(out.body).toMatchObject({ code: 'profile_save_refused', missing_origins: [origin], cookie_count: 1 });

  // Every cookie cleared.
  await browserCdp('Storage.clearCookies');
  const cleared = await save({ require_origins: [origin] });
  expect(cleared.status).toBe(409);
  expect(cleared.body).toMatchObject({ code: 'profile_save_refused', missing_origins: [origin], cookie_count: 0 });

  // The profile still holds the signed-in jar, saved when it was.
  expect(await stateOf(pid)).toEqual(good);
  expect(await savedAt(pid)).toBe(at);
  await call(org, 'DELETE', `/v1/browsers/${b.body.id}`);
  await call(org, 'DELETE', `/v1/browsers/profiles/${pid}`);
}, 60_000);
