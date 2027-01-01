// Throttle for POST /api/auth/send-verification-email.
//
// The endpoint sends mail to an address the caller names and better-auth serves
// it without a session, so the two things this file has to prove are that the
// limit actually bites per-mailbox (not just per-IP, or one attacker bombs one
// inbox from a botnet) and that it cannot touch anything else on the way.
//
// rateCheck's buckets are a module-global Map shared by every test in this
// process, so each case uses its own address / IP and its own explicit `now`.
// That is also why the gate takes `now`: same convention as preAuthGate.

import { test, expect, describe, beforeEach } from 'bun:test';

// The 429's CORS headers can only be exercised with an allowlist configured.
// Setting it before the import is not enough on its own: dashboardOrigins
// memoizes on first USE, and in a shared-process run another suite may have
// already imported AND called into it, freezing an empty list. That is why this
// suite passed alone and failed in the full run. Re-assert per test and clear
// the memo so the value below wins regardless of collection order.
process.env.PT_DASHBOARD_ORIGINS = 'https://platinum.dev';
const { verifyEmailSendGate, verifySendTargetEmail, PER_EMAIL, PER_IP, VERIFY_SEND_PATH, RESET_SEND_PATH, SIGN_IN_PATH, SIGN_UP_PATH, RESET_PATH, CHANGE_PASSWORD_PATH, DELETE_USER_PATH, SOCIAL_SIGN_IN_PATH, ATTEMPT_RATES, MAX_PEEK_BYTES } =
  await import('./verifyEmailGate');
const { __resetDashboardOriginsForTests } = await import('./dashboardOrigins');

// The gate's refusals go through the shedding brake, which holds each one for a
// jittered ~250 ms so a refused caller cannot set its own arrival rate (see
// sheddingBrake.ts). That is a property of the RESPONSE TIMING and it is proven
// in sheddingBrake.lanes.test.ts; here it would only make every case a quarter
// second slower and the multi-refusal cases time out. Turned off for this suite,
// with the kill switch an operator has, so what is asserted below is the
// decision and the envelope.
process.env.PT_SHED_DELAY_MS = '0';

beforeEach(() => {
  process.env.PT_DASHBOARD_ORIGINS = 'https://platinum.dev';
  process.env.PT_SHED_DELAY_MS = '0';
  __resetDashboardOriginsForTests();
});

const T0 = 1_800_000_000_000;

// Distinct IP per case unless a test is specifically about the IP bucket, so
// the per-address assertions are never the per-IP limit in disguise.
function post(email: string | undefined, opts: { ip?: string; path?: string; body?: string; ct?: string | null; origin?: string } = {}) {
  const headers = new Headers();
  if (opts.ct !== null) headers.set('content-type', opts.ct ?? 'application/json');
  headers.set('x-pt-peer-ip', opts.ip ?? `203.0.113.${Math.floor(Math.random() * 250) + 1}`);
  if (opts.origin) headers.set('origin', opts.origin);
  const body = opts.body !== undefined ? opts.body : JSON.stringify({ email, callbackURL: '/dashboard?verified=1' });
  return new Request(`https://api.platinum.dev${opts.path ?? VERIFY_SEND_PATH}`, { method: 'POST', headers, body });
}
const call = (req: Request, now = T0, isPreview = false) =>
  verifyEmailSendGate(req, req.method, new URL(req.url), isPreview, now);

describe('per-address bucket', () => {
  test(`trips after ${PER_EMAIL.burst} sends for one email`, async () => {
    const email = 'burst@example.com';
    const ip = '198.51.100.10';
    for (let i = 0; i < PER_EMAIL.burst; i++) {
      expect(await call(post(email, { ip }), T0 + i)).toBeNull();
    }
    const res = await call(post(email, { ip }), T0 + PER_EMAIL.burst);
    expect(res?.status).toBe(429);
  });

  test('a different email is unaffected by the tripped one', async () => {
    const ip = '198.51.100.11';
    for (let i = 0; i <= PER_EMAIL.burst; i++) await call(post('victim@example.com', { ip }), T0 + i);
    // Same IP, fresh mailbox: the address bucket must not be the reason this
    // one is refused. (The IP bucket is looser than the email bucket, so it
    // still has tokens here.)
    expect(await call(post('bystander@example.com', { ip }), T0 + 50)).toBeNull();
  });

  test('one mailbox cannot be bombed from many IPs', async () => {
    // The whole point of keying on the address. Every request below comes from
    // a brand-new IP, which always has a full bucket.
    const email = 'target@example.com';
    for (let i = 0; i < PER_EMAIL.burst; i++) {
      expect(await call(post(email, { ip: `192.0.2.${i + 1}` }), T0 + i)).toBeNull();
    }
    const res = await call(post(email, { ip: '192.0.2.200' }), T0 + PER_EMAIL.burst);
    expect(res?.status).toBe(429);
  });

  test('the address is normalised, so case and padding are not a fresh bucket', async () => {
    const ip = '198.51.100.12';
    for (let i = 0; i < PER_EMAIL.burst; i++) await call(post('Norm@Example.com', { ip }), T0 + i);
    const res = await call(post('  norm@example.COM  ', { ip }), T0 + PER_EMAIL.burst);
    expect(res?.status).toBe(429);
  });

  test('tokens come back as time passes', async () => {
    const email = 'refill@example.com';
    const ip = '198.51.100.13';
    for (let i = 0; i < PER_EMAIL.burst; i++) await call(post(email, { ip }), T0 + i);
    expect((await call(post(email, { ip }), T0 + 1000))?.status).toBe(429);
    // One token per 1/ratePerS seconds. Step past that and the next send goes.
    const refillMs = (1 / PER_EMAIL.ratePerS) * 1000;
    expect(await call(post(email, { ip }), T0 + refillMs + 1000)).toBeNull();
  });
});

describe('per-IP bucket', () => {
  test(`trips after ${PER_IP.burst} sends from one IP across different mailboxes`, async () => {
    const ip = '198.51.100.20';
    for (let i = 0; i < PER_IP.burst; i++) {
      expect(await call(post(`spray${i}@example.com`, { ip }), T0 + i)).toBeNull();
    }
    const res = await call(post('spray-final@example.com', { ip }), T0 + PER_IP.burst);
    expect(res?.status).toBe(429);
  });

  test('a different IP is unaffected', async () => {
    const ip = '198.51.100.21';
    for (let i = 0; i <= PER_IP.burst; i++) await call(post(`s${i}@example.com`, { ip }), T0 + i);
    expect(await call(post('elsewhere@example.com', { ip: '198.51.100.22' }), T0 + 50)).toBeNull();
  });
});

describe('the 429 itself', () => {
  const trip = async (email: string, ip: string) => {
    for (let i = 0; i < PER_EMAIL.burst; i++) await call(post(email, { ip }), T0 + i);
    return (await call(post(email, { ip, origin: 'https://platinum.dev' }), T0 + PER_EMAIL.burst))!;
  };

  test('carries Retry-After, in seconds, at least the refill interval and spread above it', async () => {
    const res = await trip('retry@example.com', '198.51.100.30');
    expect(res.status).toBe(429);
    const ra = Number(res.headers.get('retry-after'));
    expect(Number.isInteger(ra)).toBe(true);
    // An empty per-address bucket is one full refill interval away from a token,
    // and the header is never allowed to promise sooner than that — a caller that
    // honours it exactly and is refused anyway learns to ignore the header.
    const floor = Math.ceil(1 / PER_EMAIL.ratePerS);
    expect(ra, 'never sooner than the bucket will have a token').toBeGreaterThanOrEqual(floor);
    expect(ra, 'and no more than the spread window above it').toBeLessThanOrEqual(floor + 2);
    // …but not the SAME number every time, or every client that honours it comes
    // back in the same millisecond. spreadRetryAfterSeconds adds [0, 2] whole
    // seconds on top of whatever the bucket computed. Sampled rather than
    // asserted on one call, because a single draw may legitimately be the floor.
    const seen = new Set<number>();
    for (let i = 0; i < 30; i++) {
      const r = await trip(`retry${i}@example.com`, `198.51.100.${100 + i}`);
      const v = Number(r.headers.get('retry-after'));
      expect(v).toBeGreaterThanOrEqual(1);
      seen.add(v);
    }
    expect(seen.size, 'a constant Retry-After re-synchronises the refused population').toBeGreaterThan(1);
  });

  test('uses the API error envelope', async () => {
    const res = await trip('envelope@example.com', '198.51.100.31');
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json() as any;
    expect(body.code).toBe('rate_limited');
    expect(typeof body.error).toBe('string');
  });

  test('mirrors dashboard CORS, since it answers ahead of Hono', async () => {
    // Without these the browser reports an opaque network error and the
    // dashboard can never show the 429.
    const res = await trip('cors@example.com', '198.51.100.32');
    expect(res.headers.get('access-control-allow-origin')).toBe('https://platinum.dev');
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('vary')).toBe('Origin');
  });
});

describe('it cannot touch anything else', () => {
  test('a different path is never gated, even hammered', async () => {
    for (let i = 0; i < PER_IP.burst * 3; i++) {
      const req = post('other@example.com', { ip: '198.51.100.40', path: '/api/auth/get-session' });
      expect(await call(req, T0 + i)).toBeNull();
    }
  });

  test('a path that merely starts with the gated one is not gated', async () => {
    for (let i = 0; i < PER_IP.burst * 2; i++) {
      const req = post('pfx@example.com', { ip: '198.51.100.41', path: `${VERIFY_SEND_PATH}/extra` });
      expect(await call(req, T0 + i)).toBeNull();
    }
  });

  test('a non-POST method on the same path is not gated', async () => {
    for (let i = 0; i < PER_IP.burst * 2; i++) {
      const req = new Request(`https://api.platinum.dev${VERIFY_SEND_PATH}`, {
        method: 'GET', headers: { 'x-pt-peer-ip': '198.51.100.42' },
      });
      expect(await verifyEmailSendGate(req, 'GET', new URL(req.url), false, T0 + i)).toBeNull();
    }
  });

  test('preview-host traffic is carved out: that path belongs to the tenant', async () => {
    for (let i = 0; i < PER_IP.burst * 2; i++) {
      expect(await call(post('tenant@example.com', { ip: '198.51.100.43' }), T0 + i, true)).toBeNull();
    }
  });
});

describe('body handling', () => {
  test('reading the email leaves the body intact for the downstream handler', async () => {
    // The gate peeks at a clone. If it consumed the real body, better-auth
    // would see an empty request and 400 a perfectly good call.
    const req = post('intact@example.com', { ip: '198.51.100.50' });
    await call(req);
    expect(req.bodyUsed).toBe(false);
    expect(await req.json()).toEqual({ email: 'intact@example.com', callbackURL: '/dashboard?verified=1' });
  });

  for (const [label, opts] of [
    ['malformed JSON',      { body: '{not json' }],
    ['empty body',          { body: '' }],
    ['non-JSON content-type', { ct: 'text/plain' }],
    ['no content-type',     { ct: null }],
    ['JSON without an email field', { body: JSON.stringify({ callbackURL: '/x' }) }],
    ['email of the wrong type', { body: JSON.stringify({ email: { a: 1 } }) }],
  ] as const) {
    test(`${label} degrades to IP-only limiting, never a rejection`, async () => {
      const ip = `198.51.100.${60 + label.length % 30}`;
      // No address means no address bucket: the first PER_IP.burst go through
      // on the IP bucket alone, and none of them 400 or throw.
      const req = post(undefined, { ip, ...opts } as any);
      expect(await verifySendTargetEmail(req)).toBeNull();
      expect(await call(req, T0)).toBeNull();
      expect(req.bodyUsed).toBe(false);
    });
  }

  test('an oversize body is refused 413, not waved through on the IP bucket alone', async () => {
    // It used to read as "no address" and skip the per-address bucket: padding
    // a sign-in past the peek cap left only the rotatable IP bucket counting it.
    const req = post(undefined, { ip: '198.51.100.98', body: JSON.stringify({ email: 'x@y.z', pad: 'p'.repeat(MAX_PEEK_BYTES * 2) }), origin: 'https://platinum.dev' });
    expect(await verifySendTargetEmail(req)).toBeNull();
    const res = await call(req, T0);
    expect(res?.status).toBe(413);
    expect(await res!.json()).toEqual({ error: 'request body too large', code: 'payload_too_large', max_bytes: MAX_PEEK_BYTES });
    expect(res!.headers.get('access-control-allow-origin')).toBe('https://platinum.dev');
    expect(req.bodyUsed).toBe(false);
  });

  test('an unparseable body still counts against the IP bucket', async () => {
    const ip = '198.51.100.99';
    for (let i = 0; i < PER_IP.burst; i++) {
      expect(await call(post(undefined, { ip, body: '{not json' }), T0 + i)).toBeNull();
    }
    const res = await call(post(undefined, { ip, body: '{not json' }), T0 + PER_IP.burst);
    expect(res?.status).toBe(429);
  });
});

// POST /api/auth/request-password-reset has the same shape (no session, mail to
// the address in the body), so it gets the same two buckets, kept apart from
// the verification ones: a reset must not spend a verification send, or the
// reverse.
describe('password reset sends', () => {
  test('the per-address limit bites on the reset path', async () => {
    const addr = 'reset-victim@example.com';
    for (let i = 0; i < PER_EMAIL.burst; i++) {
      expect(await call(post(addr, { path: RESET_SEND_PATH }), T0 + i)).toBeNull();
    }
    const r = await call(post(addr, { path: RESET_SEND_PATH }), T0 + PER_EMAIL.burst);
    expect(r?.status).toBe(429);
    expect(((await r!.json()) as { error: string }).error).toContain('password reset emails');
  });

  test('reset and verification buckets are separate', async () => {
    const addr = 'both-paths@example.com';
    for (let i = 0; i < PER_EMAIL.burst; i++) {
      expect(await call(post(addr, { path: RESET_SEND_PATH }), T0 + i)).toBeNull();
    }
    expect(await call(post(addr), T0 + PER_EMAIL.burst)).toBeNull();
  });

  test('the per-IP limit bites on the reset path', async () => {
    const ip = '198.51.100.77';
    for (let i = 0; i < PER_IP.burst; i++) {
      expect(await call(post(`r${i}@example.com`, { ip, path: RESET_SEND_PATH }), T0 + i)).toBeNull();
    }
    expect((await call(post('rN@example.com', { ip, path: RESET_SEND_PATH }), T0 + PER_IP.burst))?.status).toBe(429);
  });
});

// Sign-in and sign-up spend an argon2id hash each, and a sign-in spends a
// password guess. Nothing else limits them once signups are public.
describe('sign-in and sign-up attempts', () => {
  test('sign-in is held per ADDRESS, the key a guesser cannot rotate', async () => {
    const addr = 'guessed@example.com';
    const { burst } = ATTEMPT_RATES.signIn.email;
    for (let i = 0; i < burst; i++) {
      expect(await call(post(addr, { path: SIGN_IN_PATH }), T0)).toBeNull();   // every try from a fresh IP
    }
    const r = await call(post(addr, { path: SIGN_IN_PATH }), T0);
    expect(r?.status).toBe(429);
    expect(((await r!.json()) as { error: string }).error).toContain('sign-in attempts');
    // and it refills at the documented rate: one try per 30 s
    expect(await call(post(addr, { path: SIGN_IN_PATH }), T0 + 31_000)).toBeNull();
  });

  test('a person mistyping a few times is never refused', async () => {
    for (let i = 0; i < 8; i++) {
      expect(await call(post('typo@example.com', { ip: '198.51.100.90', path: SIGN_IN_PATH }), T0 + i * 1000)).toBeNull();
    }
  });

  test('sign-in from one IP is held too, more loosely (shared offices)', async () => {
    const ip = '198.51.100.91';
    for (let i = 0; i < ATTEMPT_RATES.signIn.ip.burst; i++) {
      expect(await call(post(`office${i}@example.com`, { ip, path: SIGN_IN_PATH }), T0)).toBeNull();
    }
    expect((await call(post('officeN@example.com', { ip, path: SIGN_IN_PATH }), T0))?.status).toBe(429);
  });

  test('sign-up is held per IP', async () => {
    const ip = '198.51.100.92';
    for (let i = 0; i < ATTEMPT_RATES.signUp.ip.burst; i++) {
      expect(await call(post(`new${i}@example.com`, { ip, path: SIGN_UP_PATH }), T0)).toBeNull();
    }
    const r = await call(post('newN@example.com', { ip, path: SIGN_UP_PATH }), T0);
    expect(r?.status).toBe(429);
    expect(((await r!.json()) as { error: string }).error).toContain('sign-up attempts');
  });

  test('spending a reset token is held per IP', async () => {
    const ip = '198.51.100.93';
    const reset = () => post(undefined, { ip, path: RESET_PATH, body: JSON.stringify({ newPassword: 'x'.repeat(12), token: 't' }) });
    for (let i = 0; i < ATTEMPT_RATES.signIn.ip.burst; i++) expect(await call(reset(), T0)).toBeNull();
    const r = await call(reset(), T0);
    expect(r?.status).toBe(429);
    expect(((await r!.json()) as { error: string }).error).toContain('password reset attempts');
  });

  test('a forged X-Forwarded-For does not get a fresh sign-in IP bucket', async () => {
    const real = '198.51.100.94';
    const viaProxy = (i: number) => {
      const req = post(`fwd${i}@example.com`, { path: SIGN_IN_PATH });
      req.headers.set('x-pt-peer-ip', '127.0.0.1');
      req.headers.set('x-forwarded-for', `203.0.113.${i % 250}, ${real}`);
      req.headers.set('x-real-ip', real);
      return req;
    };
    for (let i = 0; i < ATTEMPT_RATES.signIn.ip.burst; i++) expect(await call(viaProxy(i), T0)).toBeNull();
    expect((await call(viaProxy(999), T0))?.status).toBe(429);
  });

  test('the verification bucket is not spent by sign-ins', async () => {
    const addr = 'mixed@example.com';
    for (let i = 0; i < ATTEMPT_RATES.signIn.email.burst; i++) await call(post(addr, { path: SIGN_IN_PATH }), T0);
    expect(await call(post(addr), T0)).toBeNull();
  });
});

// change-password and delete-user verify the current password behind a session:
// each try is an argon2 verify and a guess for whoever holds a stolen session or
// bearer. Neither body names an address, so like reset-password they are held
// per IP at the sign-in IP rate, which no person changing a password or closing
// an account ever reaches.
describe('password-checking session routes', () => {
  const cases = [
    [CHANGE_PASSWORD_PATH, { currentPassword: 'old-password-1', newPassword: 'new-password-1', revokeOtherSessions: true }, 'password change attempts'],
    [DELETE_USER_PATH, { password: 'old-password-1' }, 'account deletion attempts'],
  ] as const;
  for (const [path, body, what] of cases) {
    test(`${path} is held per IP at the sign-in IP rate`, async () => {
      const ip = path === CHANGE_PASSWORD_PATH ? '198.51.100.120' : '198.51.100.121';
      const req = () => post(undefined, { ip, path, body: JSON.stringify(body) });
      for (let i = 0; i < ATTEMPT_RATES.signIn.ip.burst; i++) expect(await call(req(), T0)).toBeNull();
      const r = await call(req(), T0);
      expect(r?.status).toBe(429);
      const j = (await r!.json()) as { error: string; code: string };
      expect(j.code).toBe('rate_limited');
      expect(j.error).toContain(what);
      // Another IP, and the same IP once a token has refilled, go through.
      expect(await call(post(undefined, { ip: '198.51.100.122', path, body: JSON.stringify(body) }), T0)).toBeNull();
      expect(await call(req(), T0 + 11_000)).toBeNull();
    });

    test(`${path}: a person's handful of tries never trips it`, async () => {
      const ip = path === CHANGE_PASSWORD_PATH ? '198.51.100.123' : '198.51.100.124';
      for (let i = 0; i < 5; i++) {
        expect(await call(post(undefined, { ip, path, body: JSON.stringify(body) }), T0 + i * 2000)).toBeNull();
      }
    });
  }

  test('they do not share a bucket with sign-in or with each other', async () => {
    const ip = '198.51.100.125';
    for (let i = 0; i <= ATTEMPT_RATES.signIn.ip.burst; i++) {
      await call(post(undefined, { ip, path: CHANGE_PASSWORD_PATH, body: '{}' }), T0);
    }
    expect(await call(post(undefined, { ip, path: DELETE_USER_PATH, body: '{}' }), T0)).toBeNull();
    expect(await call(post('someone@example.com', { ip, path: SIGN_IN_PATH }), T0)).toBeNull();
  });
});

describe('social sign-in', () => {
  test('POST /api/auth/sign-in/social is held per IP: 60, then 429; another IP is not', async () => {
    // Before: no limit, and every call stores a 10-minute OAuth state row in the global verification table.
    const body = JSON.stringify({ provider: 'google', callbackURL: '/dashboard' });
    for (let i = 0; i < 60; i++) {
      expect(await call(post(undefined, { ip: '198.51.100.40', path: SOCIAL_SIGN_IN_PATH, body }), T0)).toBeNull();
    }
    const r = await call(post(undefined, { ip: '198.51.100.40', path: SOCIAL_SIGN_IN_PATH, body }), T0);
    expect(r?.status).toBe(429);
    expect(await call(post(undefined, { ip: '198.51.100.41', path: SOCIAL_SIGN_IN_PATH, body }), T0)).toBeNull();
  });
});
