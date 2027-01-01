// C1 at the host edge, over a real socket: what a guest RECEIVES and what it can
// SEND BACK, through the same two calls server.ts makes for every preview
// request (buildForwardHeaders → forwardViaRawSocket).
//
// Measured on Dev 2026-10-22 before the fix, through Caddy → CP → edge → a
// header-echo guest: the browser's `__Secure-pt.session_token` arrived at the
// guest verbatim, and the guest's
// `Set-Cookie: __Secure-pt.session_token=tossed; Domain=.platinum.dev` reached
// the browser unchanged. Everything else the app sends must still pass: the
// edge talks raw HTTP precisely so 1500+ Set-Cookie responses survive.
import { afterAll, expect, test } from 'bun:test';
import { buildForwardHeaders } from './forwardHeaders';
import { forwardViaRawSocket } from './rawHttpForward';

const enc = (s: string) => new TextEncoder().encode(s);
const APP_COOKIES = 1500;
let lastHead = '';
const guest = Bun.listen({
  hostname: '127.0.0.1', port: 0,
  socket: {
    data(socket, data) {
      lastHead = new TextDecoder().decode(data).split('\r\n\r\n')[0] ?? '';
      const lines = [
        'HTTP/1.1 200 OK',
        'Set-Cookie: __Secure-pt.session_token=tossed; Domain=.platinum.dev; Path=/; Secure; HttpOnly',
        'Set-Cookie: __Secure-pt.session_data=forged; Domain=.platinum.dev; Path=/; Secure',
        'set-cookie: =pt.session_token=nameless; Domain=.platinum.dev',
        // The referral cookies: a narrower Path is sent first (apps/api referrals.ts).
        'Set-Cookie: pt_ref=attacker1; Domain=platinum.dev; Path=/api/auth; Max-Age=7776000',
        'Set-Cookie: pt_ref_hit=attacker1; Domain=.platinum.dev; Path=/',
        'Set-Cookie: app=1',
        ...Array.from({ length: APP_COOKIES }, (_, i) => `Set-Cookie: c${i}=v${i}; Path=/`),
        'Content-Length: 2',
        'Connection: close',
      ];
      socket.write(enc(lines.join('\r\n') + '\r\n\r\nok'));
      socket.end();
    },
    open() {}, close() {}, error() {},
  },
});
afterAll(() => guest.stop(true));

const HOST = '8080-01m5jmk94grqppdyjtvs7r78b2.eu-west.sbx-dev.platinum.dev';

async function forward(cookie: string) {
  const headers = buildForwardHeaders(
    new Headers({ host: HOST, cookie, 'x-forwarded-proto': 'https' }), HOST,
    { port: 8080, shortId: '01m5jmk94grqppdyjtvs7r78b2' }, '203.0.113.9',
  );
  return forwardViaRawSocket({
    method: 'GET', hostname: '127.0.0.1', port: guest.port, pathAndQs: '/', headers, body: null,
    signal: AbortSignal.timeout(10_000),
  });
}

test('the guest receives the app\'s cookie and never the platform session', async () => {
  const res = await forward('__Secure-pt.session_token=FAKE-VICTIM-TOKEN.sig; __Secure-pt.session_data=FAKE; theirs=1');
  await res.text();
  const cookieLines = lastHead.split('\r\n').filter((l) => /^cookie:/i.test(l));
  expect(cookieLines).toEqual(['cookie: theirs=1']);
  expect(lastHead).not.toContain('pt.session');
});

test('a request with only platform cookies reaches the guest with no Cookie header at all', async () => {
  const res = await forward('__Secure-pt.session_token=X');
  await res.text();
  expect(lastHead.split('\r\n').some((l) => /^cookie:/i.test(l))).toBe(false);
});

test('a guest cannot set a platform cookie; every one of its own Set-Cookie still arrives', async () => {
  const res = await forward('theirs=1');
  expect(res.status).toBe(200);
  expect(await res.text()).toBe('ok');
  const set = res.headers.getSetCookie();
  expect(set.some((c) => /pt\.session/i.test(c))).toBe(false);
  expect(set.some((c) => /^pt_ref/i.test(c))).toBe(false);
  expect(set).toContain('app=1');
  expect(set.length).toBe(1 + APP_COOKIES);
  expect(set[APP_COOKIES]).toBe(`c${APP_COOKIES - 1}=v${APP_COOKIES - 1}; Path=/`);
  // Still the guest's answer, as far as the CP's meter is concerned.
  expect(res.headers.get('x-pt-edge-served')).toBe('1');
});
