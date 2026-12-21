// An app's access gate, over the real /v1/apps routes, proxy and Postgres
// (apps/testRig.ts says what stands in for a host).
// Run: bun test src/apps/access.int.test.ts
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';
import { safeNext, stripAccessCookies } from './access';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 1500, healthMaxMs: 1500, leaseMs: 3000 });
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

/** A live app with this access, and its VM. */
async function liveApp(access: Record<string, unknown>) {
  const a = await rig.create('nginx:1.27', 'one', access);
  const d = await rig.ended(a.d);
  expect(d.status).toBe('live');
  return { ...a, sbx: d.sandbox_id as string };
}
/** A made-up token, built so no scanner mistakes it for a real one. */
const TOKEN = ['made', 'up', 'token'].join('-');
const html = { accept: 'text/html,application/xhtml+xml' };
const form = (fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST', body: new URLSearchParams(fields).toString(),
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
});
/** Visitor requests the edge served to this VM (not the deploy's health checks). */
const visits = (sbx: string) => rig.seen.filter((x) => x.sandboxId === sbx && x.received['user-agent'] !== 'platinum-health-check').length;
const cookiePair = (r: Response) => r.headers.get('set-cookie')!.split(';')[0]!;
async function upgrade(slug: string, headers: Record<string, string>) {
  const { resolveSandboxWebSocketUpgrade } = await import('../sandboxProxy');
  const { appHost } = await import('../appDomain');
  const r = await resolveSandboxWebSocketUpgrade(new Request(`http://${appHost(slug)}/ws`, {
    headers: { host: appHost(slug), upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', ...headers },
  }));
  if (r.kind === 'upgrade') r.data.release?.();
  return r;
}

describe('token access', () => {
  dbTest('only a request carrying the token reaches the app, and the token stops at the proxy', async () => {
    const a = await liveApp({ access_mode: 'token', access_secret: TOKEN });
    for (const headers of [{}, { authorization: 'Bearer wrong-token' }, { 'x-pt-app-token': TOKEN.slice(0, -2) }] as Record<string, string>[]) {
      const r = await rig.request(a.slug, '/', { headers });
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: 'authentication required', code: 'app_unauthorized' });
      expect(r.headers.get('www-authenticate')).toBe('Bearer realm="app"');
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
    expect(visits(a.sbx)).toBe(0);

    const bearer = await rig.request(a.slug, '/', { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(bearer.status).toBe(200);
    expect(rig.seen.at(-1)!.received.authorization).toBeUndefined();
    const header = await rig.request(a.slug, '/', { headers: { 'x-pt-app-token': TOKEN, authorization: 'Basic app-own' } });
    expect(header.status).toBe(200);
    expect(rig.seen.at(-1)!.received['x-pt-app-token']).toBeUndefined();
    // The app's own Authorization is its own: only the gate's token is held back.
    expect(rig.seen.at(-1)!.received.authorization).toBe('Basic app-own');

    // Sent both ways, neither copy is left for the app.
    const both = { 'x-pt-app-token': TOKEN, authorization: `Bearer ${TOKEN}` };
    expect((await rig.request(a.slug, '/', { headers: both })).status).toBe(200);
    expect(rig.seen.at(-1)!.received['x-pt-app-token']).toBeUndefined();
    expect(rig.seen.at(-1)!.received.authorization).toBeUndefined();

    const upstreamOf = async (headers: Record<string, string>) => {
      const r = await upgrade(a.slug, headers);
      return r.kind === 'upgrade' ? r.data.upstreamHeaders : null;
    };
    const wsBoth = await upstreamOf(both);
    expect(wsBoth).not.toBeNull();
    expect(wsBoth!.authorization).toBeUndefined();
    expect(wsBoth!['x-pt-app-token']).toBeUndefined();
    expect((await upstreamOf({ ...both, authorization: 'Basic app-own' }))!.authorization).toBe('Basic app-own');

    expect((await upgrade(a.slug, {})).kind).toBe('response');
    const ws = await upgrade(a.slug, { authorization: `Bearer ${TOKEN}` });
    expect(ws.kind).toBe('upgrade');
    if (ws.kind === 'upgrade') expect(ws.data.upstreamHeaders.authorization).toBeUndefined();
    const wsHeader = await upgrade(a.slug, { 'x-pt-app-token': TOKEN });
    expect(wsHeader.kind).toBe('upgrade');
    if (wsHeader.kind === 'upgrade') expect(wsHeader.data.upstreamHeaders['x-pt-app-token']).toBeUndefined();
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a visitor turned away neither reaches the host nor counts as activity', async () => {
    const a = await liveApp({ access_mode: 'token', access_secret: TOKEN });
    await pg`UPDATE sandboxes SET last_activity_at = '2000-01-01T00:00:00Z' WHERE id = ${a.sbx}`;
    expect((await rig.request(a.slug)).status).toBe(401);
    expect((await upgrade(a.slug, {})).kind).toBe('response');
    await Bun.sleep(300);
    expect(visits(a.sbx)).toBe(0);
    const idle = async () => (await pg`SELECT last_activity_at FROM sandboxes WHERE id = ${a.sbx}`)[0]!.last_activity_at as Date;
    expect((await idle()).toISOString()).toBe('2000-01-01T00:00:00.000Z');
    // The same upgrade with the token does count: the check above could have seen it.
    expect((await upgrade(a.slug, { 'x-pt-app-token': TOKEN })).kind).toBe('upgrade');
    await rig.until('the activity write', async () => (await idle()).getUTCFullYear() > 2000);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });
});

describe('password access', () => {
  dbTest('a browser gets the password page; the right password signs it in for the app only', async () => {
    const a = await liveApp({ access_mode: 'password', access_secret: 'hunter2-hunter2' });

    const page = await rig.request(a.slug, '/dash?tab=1', { headers: html });
    expect(page.status).toBe(401);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.headers.get('content-security-policy')).toContain("form-action 'self'");
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    expect(page.headers.get('cache-control')).toBe('no-store');
    // no-referrer would make a browser post the form with `Origin: null`, which the login refuses.
    expect(page.headers.get('referrer-policy')).toBe('same-origin');
    const body = await page.text();
    expect(body).toContain('action="/__pt_access/login"');
    expect(body).toContain('name="next" value="/dash?tab=1"');
    expect(body).not.toContain('<script');
    // An API client gets JSON, never the page.
    const api = await rig.request(a.slug, '/api');
    expect(api.status).toBe(401);
    expect(await api.json()).toMatchObject({ code: 'app_unauthorized' });

    const wrong = await rig.request(a.slug, '/__pt_access/login', form({ password: 'nope', next: '/dash' }));
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('set-cookie')).toBeNull();
    expect(await wrong.text()).toContain('Wrong password.');

    const ok = await rig.request(a.slug, '/__pt_access/login', form({ password: 'hunter2-hunter2', next: '/dash?tab=1' }));
    expect(ok.status).toBe(303);
    expect(ok.headers.get('location')).toBe('/dash?tab=1');
    const set = ok.headers.get('set-cookie')!;
    expect(set).toStartWith('pt_app_access=v1.');
    expect(set).toContain('HttpOnly');
    expect(set).toContain('SameSite=Lax');
    expect(set).toContain('Max-Age=86400');
    expect(set).not.toContain('Secure');
    expect(visits(a.sbx)).toBe(0);

    const cookie = `theme=dark; ${cookiePair(ok)}; sid="a b"`;
    const inn = await rig.request(a.slug, '/dash', { headers: { cookie } });
    expect(inn.status).toBe(200);
    // The app keeps its own cookies, untouched, and never sees the access cookie.
    expect(rig.seen.at(-1)!.received.cookie).toBe('theme=dark; sid="a b"');
    const ws = await upgrade(a.slug, { cookie });
    expect(ws.kind).toBe('upgrade');
    if (ws.kind === 'upgrade') expect(ws.data.upstreamHeaders.cookie).toBe('theme=dark; sid="a b"');
    expect((await upgrade(a.slug, {})).kind).toBe('response');

    // Another app's cookie is no key to this one.
    const b = await liveApp({ access_mode: 'password', access_secret: 'hunter2-hunter2' });
    expect((await rig.request(b.slug, '/', { headers: { cookie } })).status).toBe(401);

    // A new password ends every session signed in with the old one, at once.
    expect((await rig.call('PATCH', `/${a.id}`, { access_secret: 'correct-horse' })).status).toBe(200);
    expect((await rig.request(a.slug, '/dash', { headers: { cookie } })).status).toBe(401);

    for (const x of [a, b]) { await rig.call('DELETE', `/${x.id}`); await rig.settled(x.id); }
  });

  dbTest('over HTTPS the cookie is __Host- and Secure', async () => {
    const a = await liveApp({ access_mode: 'password', access_secret: 'hunter2-hunter2' });
    const https = { 'x-forwarded-proto': 'https' };
    const ok = await rig.request(a.slug, '/__pt_access/login', form({ password: 'hunter2-hunter2' }, https));
    expect(ok.status).toBe(303);
    const set = ok.headers.get('set-cookie')!;
    expect(set).toStartWith('__Host-pt_app_access=v1.');
    expect(set).toContain('; Secure');
    expect(set).toContain('Path=/');
    expect(set).not.toContain('Domain=');
    expect((await rig.request(a.slug, '/', { headers: { ...https, cookie: cookiePair(ok) } })).status).toBe(200);
    expect(rig.seen.at(-1)!.received.cookie).toBeUndefined();
    // The plain-HTTP name is not accepted over HTTPS.
    const plain = cookiePair(ok).replace('__Host-', '');
    expect((await rig.request(a.slug, '/', { headers: { ...https, cookie: plain } })).status).toBe(401);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('the login goes back only to a path on the app, refuses other sites, and is rate limited', async () => {
    const a = await liveApp({ access_mode: 'password', access_secret: 'hunter2-hunter2' });
    const host = `${a.slug}.apps.sbx.test`;
    for (const next of ['//evil.com', '/\\evil.com', 'https://evil.com', '/\t/evil.com', 'javascript:alert(1)', '/.//evil.com', '/a/..//evil.com']) {
      const r = await rig.request(a.slug, '/__pt_access/login', form({ password: 'hunter2-hunter2', next }));
      expect(r.status).toBe(303);
      expect(r.headers.get('location')).toBe('/');
    }
    const cross = await rig.request(a.slug, '/__pt_access/login', form({ password: 'hunter2-hunter2' }, { origin: 'https://evil.com' }));
    expect(cross.status).toBe(403);
    expect(cross.headers.get('set-cookie')).toBeNull();
    const fetchSite = await rig.request(a.slug, '/__pt_access/login', form({ password: 'hunter2-hunter2' }, { 'sec-fetch-site': 'cross-site' }));
    expect(fetchSite.status).toBe(403);
    // The whole origin: the same host over the other scheme, or on another port, is another origin.
    const https = { 'x-forwarded-proto': 'https' };
    for (const headers of [{ origin: `https://${host}` }, { ...https, origin: `http://${host}` }, { ...https, origin: `https://${host}:8443` }, { origin: 'null' }]) {
      expect((await rig.request(a.slug, '/__pt_access/login', form({ password: 'hunter2-hunter2' }, headers))).status).toBe(403);
    }
    const same = await rig.request(a.slug, '/__pt_access/login', form({ password: 'hunter2-hunter2' }, { ...https, origin: `https://${host}`, 'sec-fetch-site': 'same-origin' }));
    expect(same.status).toBe(303);
    const big = await rig.request(a.slug, '/__pt_access/login', form({ password: 'x'.repeat(9000) }));
    expect(big.status).toBe(413);

    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await rig.request(a.slug, '/__pt_access/login', form({ password: 'nope' }))).status);
    expect(statuses).toContain(429);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });
});

describe('the access setting', () => {
  dbTest('is write-only, needs a secret to protect, and applies at once without a redeploy', async () => {
    const a = await liveApp({});
    expect((await rig.request(a.slug)).status).toBe(200);
    const viewed = await rig.call('GET', `/${a.id}`);
    expect(viewed.body).toMatchObject({ access_mode: 'public', has_access_secret: false });

    expect(await rig.call('PATCH', `/${a.id}`, { access_mode: 'password' })).toMatchObject({ status: 400, body: { code: 'access_secret_required' } });
    expect(await rig.call('PATCH', `/${a.id}`, { access_secret: 'lonely-secret' })).toMatchObject({ status: 400, body: { code: 'access_secret_unused' } });
    expect((await rig.call('POST', '/', { slug: rig.slug(), port: 80, access_mode: 'token' })).body).toMatchObject({ code: 'access_secret_required' });

    const set = await rig.call('PATCH', `/${a.id}`, { access_mode: 'token', access_secret: TOKEN });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ access_mode: 'token', has_access_secret: true, redeploy_queued: false });
    const text = JSON.stringify((await rig.call('GET', `/${a.id}`)).body);
    expect(text).not.toContain(TOKEN);
    const stored = (await rig.app(a.id)).access_secret_enc;
    expect(text).not.toContain(stored.c);
    expect(text).not.toContain('accessSecretEnc');
    // No wait for the route cache: the edit itself dropped it.
    expect((await rig.request(a.slug)).status).toBe(401);

    // An edit of something else keeps the access as it was.
    expect((await rig.call('PATCH', `/${a.id}`, { name: 'renamed' })).body).toMatchObject({ access_mode: 'token', has_access_secret: true });
    expect((await rig.app(a.id)).access_secret_enc).toEqual(stored);
    // Switching mode keeps the stored secret.
    expect((await rig.call('PATCH', `/${a.id}`, { access_mode: 'password' })).body).toMatchObject({ access_mode: 'password', has_access_secret: true });

    const open = await rig.call('PATCH', `/${a.id}`, { access_mode: 'public' });
    expect(open.body).toMatchObject({ access_mode: 'public', has_access_secret: false });
    expect((await rig.app(a.id)).access_secret_enc).toBeNull();
    expect((await rig.request(a.slug)).status).toBe(200);
    // Its VM's own preview URL is no way around the rule: the VM exposes no port.
    const [vm] = await pg`SELECT exposed_ports, metadata->'exposures' AS exposures FROM sandboxes WHERE id = ${a.sbx}`;
    expect(vm!.exposed_ports ?? []).toEqual([]);
    expect(vm!.exposures ?? {}).toEqual({});
    // None of it was a release.
    expect((await pg`SELECT count(*)::int AS n FROM app_deployments WHERE app_id = ${a.id}`)[0]!.n).toBe(1);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });
});

describe('an open WebSocket', () => {
  dbTest('is closed when the access it was let in under changes, and by nothing else', async () => {
    const { resolveSandboxWebSocketUpgrade, prepareSandboxProxyUpstream, openSandboxProxyUpstream, forwardSandboxProxyMessage, closeSandboxProxyUpstream, drainSandboxProxy } = await import('../sandboxProxy');
    const { appHost } = await import('../appDomain');
    // server.ts's upgrade. The client cannot set Host, so the app's rides in the query.
    const cp = Bun.serve<import('../sandboxProxy').SandboxProxyWSData>({
      port: 0, hostname: '127.0.0.1',
      async fetch(req, srv) {
        const slug = new URL(req.url).searchParams.get('slug');
        if (!slug) return new Response('not a test socket', { status: 400 });
        const headers = new Headers(req.headers);
        headers.set('host', appHost(slug));
        const r = await resolveSandboxWebSocketUpgrade(new Request(`http://${appHost(slug)}/ws`, { headers }));
        if (r.kind === 'response') return r.response;
        const up = await prepareSandboxProxyUpstream(r.data);
        if (!up.ok) { r.data.release?.(); return up.response; }
        return srv.upgrade(req, { data: r.data }) ? undefined : new Response('upgrade failed', { status: 500 });
      },
      websocket: {
        open(ws) { openSandboxProxyUpstream(ws); }, message(ws, m) { forwardSandboxProxyMessage(ws, m); },
        drain(ws) { drainSandboxProxy(ws); }, close(ws, code, reason) { closeSandboxProxyUpstream(ws, code, reason); },
      },
    });
    const connect = async (slug: string, headers: Record<string, string> = {}) => {
      const ws = new WebSocket(`ws://127.0.0.1:${cp.port}/?slug=${slug}`, { headers } as any);
      const s = { closed: null as null | { code: number; reason: string }, last: '', echo: async (m: string) => { ws.send(m); await rig.until(`the echo of ${m}`, async () => s.last === m); } };
      ws.onmessage = (e) => { s.last = String(e.data); };
      ws.onclose = (e) => { s.closed = { code: e.code, reason: e.reason }; };
      await rig.until('the socket to open', async () => ws.readyState === WebSocket.OPEN);
      return s;
    };
    const a = await liveApp({});
    const other = await liveApp({});
    try {
      const bystander = await connect(other.slug);
      const shut = async (s: Awaited<ReturnType<typeof connect>>, why = "the app's access changed") => {
        await rig.until('the socket to be closed', async () => s.closed, 3000);
        expect(s.closed).toEqual({ code: 1008, reason: why });
      };
      const open = await connect(a.slug);
      await open.echo('one');
      await rig.call('PATCH', `/${a.id}`, { name: 'renamed' });
      await open.echo('two');

      await rig.call('PATCH', `/${a.id}`, { access_mode: 'token', access_secret: TOKEN });
      await shut(open);
      const byToken = await connect(a.slug, { 'x-pt-app-token': TOKEN });
      await byToken.echo('three');
      const next = [...TOKEN].reverse().join('');
      await rig.call('PATCH', `/${a.id}`, { access_secret: next });
      await shut(byToken);
      const byNext = await connect(a.slug, { 'x-pt-app-token': next });
      await rig.call('DELETE', `/${a.id}`);
      await shut(byNext, 'the app was deleted');

      await bystander.echo('still here');
      expect(bystander.closed).toBeNull();
    } finally { await cp.stop(true); }
    await rig.call('DELETE', `/${other.id}`);
    for (const x of [a, other]) await rig.settled(x.id);
  });
});

test('a return path is a path on this host, or /', () => {
  for (const ok of ['/', '/a/b?c=1#d', '/%2F%2Fx', '/a?u=//b']) expect(safeNext(ok)).toBe(ok);
  expect(safeNext('/a/../b')).toBe('/b');
  for (const bad of ['//evil.com', '/\\evil.com', '/\t/evil.com', '/\n/evil.com', '/.//evil.com', '/..//evil.com', '/a/..//evil.com', '/.\\/evil.com', '/%2e//evil.com', 'https://evil.com', 'evil', '', null, '/' + 'a'.repeat(3000)]) {
    expect(safeNext(bad as any)).toBe('/');
  }
});

test('only the access cookie is taken out of a Cookie header', () => {
  expect(stripAccessCookies('a=1; pt_app_access=x; b=2')).toBe('a=1; b=2');
  expect(stripAccessCookies('__Host-pt_app_access=x')).toBeNull();
  expect(stripAccessCookies('a=1;b="c; d"')).toBe('a=1;b="c; d"');
  expect(stripAccessCookies('pt_app_access_other=1')).toBe('pt_app_access_other=1');
});
