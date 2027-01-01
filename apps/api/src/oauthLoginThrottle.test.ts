// POST /oauth/login hands its form to Better Auth's sign-in IN-PROCESS, so the
// sign-in gate in front of /api/auth/* never saw it: with an anonymously
// registered OAuth client it was an unthrottled password oracle. It now draws
// on the very same per-address and per-IP buckets as /api/auth/sign-in/email.
import { test, expect, describe, beforeEach } from 'bun:test';

process.env.PT_SHED_DELAY_MS = '0';   // the brake's timing is proven in sheddingBrake.lanes.test.ts
const { signInAttemptGate, socialSignInAttemptGate, verifyEmailSendGate, ATTEMPT_RATES, SIGN_IN_PATH, SOCIAL_SIGN_IN_PATH } = await import('./verifyEmailGate');

beforeEach(() => { process.env.PT_SHED_DELAY_MS = '0'; });

const T0 = 1_900_000_000_000;
const peer = (ip: string) => new Headers({ 'x-pt-peer-ip': ip });
const apiSignIn = (email: string, ip: string) => {
  const req = new Request(`https://api.platinum.dev${SIGN_IN_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-pt-peer-ip': ip },
    body: JSON.stringify({ email, password: 'guess' }),
  });
  return verifyEmailSendGate(req, 'POST', new URL(req.url), false, T0);
};

describe('the OAuth login door', () => {
  test('is held per address, like the API sign-in', async () => {
    const addr = 'victim-oauth@example.com';
    for (let i = 0; i < ATTEMPT_RATES.signIn.email.burst; i++) {
      expect(await signInAttemptGate(addr, peer(`203.0.113.${i + 1}`), T0)).toBeNull();
    }
    const retry = await signInAttemptGate(addr, peer('203.0.113.200'), T0);
    expect(retry).toBeGreaterThan(0);
    // refills at the documented rate: one try per 30 s
    expect(await signInAttemptGate(addr, peer('203.0.113.201'), T0 + 31_000)).toBeNull();
  });

  test('shares the address bucket with /api/auth/sign-in/email, so two doors are not two allowances', async () => {
    const addr = 'shared-oauth@example.com';
    const half = Math.floor(ATTEMPT_RATES.signIn.email.burst / 2);
    for (let i = 0; i < half; i++) expect(await apiSignIn(addr, `198.51.100.${i + 1}`)).toBeNull();
    for (let i = half; i < ATTEMPT_RATES.signIn.email.burst; i++) {
      expect(await signInAttemptGate(addr, peer(`198.51.100.${i + 1}`), T0)).toBeNull();
    }
    expect(await signInAttemptGate(addr, peer('198.51.100.250'), T0)).toBeGreaterThan(0);
    expect((await apiSignIn(addr, '198.51.100.251'))?.status).toBe(429);
  });

  test('folds case and spaces into one address', async () => {
    const { burst } = ATTEMPT_RATES.signIn.email;
    for (let i = 0; i < burst; i++) {
      expect(await signInAttemptGate(i % 2 ? ' Folded@Example.com ' : 'folded@example.com', peer(`192.0.2.${i + 1}`), T0)).toBeNull();
    }
    expect(await signInAttemptGate('FOLDED@example.com', peer('192.0.2.240'), T0)).toBeGreaterThan(0);
  });

  test('is held per IP across addresses', async () => {
    const ip = '198.18.0.7';
    for (let i = 0; i < ATTEMPT_RATES.signIn.ip.burst; i++) {
      expect(await signInAttemptGate(`spray${i}@example.com`, peer(ip), T0)).toBeNull();
    }
    expect(await signInAttemptGate('sprayN@example.com', peer(ip), T0)).toBeGreaterThan(0);
  });

  test('an empty address still costs the IP bucket', async () => {
    const ip = '198.18.0.8';
    for (let i = 0; i < ATTEMPT_RATES.signIn.ip.burst; i++) expect(await signInAttemptGate('', peer(ip), T0)).toBeNull();
    expect(await signInAttemptGate('', peer(ip), T0)).toBeGreaterThan(0);
  });
});

test('the handler gates before Better Auth, in the session lane, under the auth body cap', async () => {
  const src = await Bun.file(new URL('./server.ts', import.meta.url)).text();
  const start = src.indexOf("app.post('/oauth/login'");
  expect(start).toBeGreaterThan(0);
  const body = src.slice(start, src.indexOf("app.get('/oauth/consent'", start));
  const gate = body.indexOf('signInAttemptGate(');
  const handler = body.indexOf('betterAuth.handler(');
  expect(gate).toBeGreaterThan(0);
  expect(gate).toBeLessThan(handler);
  expect(body).toContain("withAuthSlot('session', () => betterAuth.handler(");
  const mount = src.indexOf("app.use('/oauth/*', authBodyLimit)");
  expect(mount).toBeGreaterThan(0);
  expect(mount).toBeLessThan(start);
  const consent = src.slice(src.indexOf("app.post('/oauth/consent'"));
  expect(consent.slice(0, 600)).toContain("withAuthSlot('session', () => betterAuth.handler(");
});

describe('the OAuth login screen\'s social door', () => {
  test('is held per IP on the social sign-in bucket, shared with /api/auth/sign-in/social', async () => {
    const ip = '192.0.2.77';
    for (let i = 0; i < ATTEMPT_RATES.signIn.ip.burst; i++) {
      expect(await socialSignInAttemptGate(peer(ip), T0)).toBeNull();
    }
    expect(await socialSignInAttemptGate(peer(ip), T0)).toBeGreaterThan(0);
    // The API path draws on the same bucket.
    const api = new Request(`https://api.platinum.dev${SOCIAL_SIGN_IN_PATH}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-pt-peer-ip': ip }, body: '{"provider":"google"}',
    });
    expect((await verifyEmailSendGate(api, 'POST', new URL(api.url), false, T0))?.status).toBe(429);
  });
});
