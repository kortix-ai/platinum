// The platform-cookie boundary (C1, 2026-10-22), pinned as a pure function.
//
// Before this, a browser signed in to platinum.dev sent its session to every
// preview it opened (the cookie is Domain=.platinum.dev) and both proxy hops
// forwarded it to the guest verbatim — measured on Dev with a header-echo guest.
// The guest-facing paths that use these (edge HTTP/WS, CP HTTP/WS, guest
// Set-Cookie on both hops) have their own tests; this file pins the rule.
import { describe, expect, test } from 'bun:test';
import { isPlatformCookieName, isPlatformSetCookie, stripPlatformCookies, PLATFORM_COOKIE_PREFIX } from './platformCookies';

// Every name better-auth emits with cookiePrefix 'pt' (apps/api auth/index.ts):
// the cookies the session plugin and the admin/OAuth plugins create, with and
// without the `__Secure-` prefix better-auth adds on an https base URL, plus a
// chunk of the cookie-cache cookie. apps/api/src/auth/cookie-names.test.ts
// asserts the same against the configured better-auth instance itself.
const OURS = [
  'pt.session_token', 'pt.session_data', 'pt.session_data.0', 'pt.session_data.1',
  'pt.account_data', 'pt.dont_remember', 'pt.oauth_state', 'pt.admin_session',
].flatMap((n) => [n, `__Secure-${n}`, `__Host-${n}`]);

describe('which cookies are the platform\'s', () => {
  test('the prefix is the one better-auth is configured with', () => {
    expect(PLATFORM_COOKIE_PREFIX).toBe('pt');
  });

  test('every better-auth cookie name is ours, with or without a browser prefix', () => {
    for (const n of OURS) expect(isPlatformCookieName(n), n).toBe(true);
  });

  test('case and surrounding space do not hide one', () => {
    for (const n of ['__SECURE-pt.session_token', 'PT.SESSION_TOKEN', '  __Secure-pt.session_token ']) {
      expect(isPlatformCookieName(n), n).toBe(true);
    }
  });

  test('a guest app\'s own cookies are not ours, including ones that merely look close', () => {
    for (const n of ['theirs', 'session', 'sid', 'pt', 'pt_preview_8080', 'pt-session', 'ptsession_token',
      'apt.session_token', '__Secure-session', '__Host-csrf', 'next-auth.session-token', 'xpt.x']) {
      expect(isPlatformCookieName(n), n).toBe(false);
    }
  });
});

// The web's referral cookies (apps/web/lib/referral.ts), also Domain=.platinum.dev:
// a preview that sets its own pt_ref is paid the referral of whoever really
// brought the user (apps/api/src/referrals.ts refFromCookieHeader).
const REFERRAL = ['pt_ref', 'pt_ref_hit'].flatMap((n) => [n, `__Secure-${n}`, `__Host-${n}`]);

describe('the referral cookies are the platform\'s too', () => {
  test('pt_ref and pt_ref_hit, with or without a browser prefix, in any case', () => {
    for (const n of [...REFERRAL, 'PT_REF', ' pt_ref_hit ']) expect(isPlatformCookieName(n), n).toBe(true);
  });

  test('only those two names: a guest cookie that merely starts with pt_ stays the guest\'s', () => {
    for (const n of ['pt_refs', 'pt_ref_hits', 'pt_referrer', 'xpt_ref', 'pt_re', 'pt_ref.x', 'pt_preview_8080']) {
      expect(isPlatformCookieName(n), n).toBe(false);
    }
  });

  test('a guest cannot toss a referral cookie onto platinum.dev, by any attribute or spelling', () => {
    expect(isPlatformSetCookie('pt_ref=attacker1; Domain=platinum.dev; Path=/api/auth; Max-Age=7776000')).toBe(true);
    expect(isPlatformSetCookie('pt_ref_hit=attacker1; Domain=.platinum.dev; Path=/')).toBe(true);
    expect(isPlatformSetCookie('=pt_ref=attacker1; Domain=.platinum.dev')).toBe(true);
    for (const n of REFERRAL) expect(isPlatformSetCookie(`${n}=; Max-Age=0; Domain=platinum.dev`), n).toBe(true);
  });

  test('the request a guest receives loses them as well', () => {
    expect(stripPlatformCookies('pt_ref=abcd2345; theirs=1; pt_ref_hit=abcd2345')).toBe('theirs=1');
  });
});

describe('the request Cookie header a guest receives', () => {
  test('THE REPORTED CASE: the session goes, the app\'s cookie stays', () => {
    expect(stripPlatformCookies('__Secure-pt.session_token=X; theirs=1')).toBe('theirs=1');
  });

  test('the full set a signed-in browser sends is reduced to the app\'s own', () => {
    expect(stripPlatformCookies(
      '__Secure-pt.session_token=FAKE-VICTIM-TOKEN.sig; __Secure-pt.session_data=FAKE; theirs=1',
    )).toBe('theirs=1');
    expect(stripPlatformCookies(
      'a=1; __Secure-pt.session_token=t; b=2; __Secure-pt.session_data.0=x; __Secure-pt.dont_remember=y; c=3',
    )).toBe('a=1; b=2; c=3');
  });

  test('only platform cookies → the header is dropped, not sent empty', () => {
    expect(stripPlatformCookies('__Secure-pt.session_token=X')).toBeNull();
    expect(stripPlatformCookies('pt.session_token=X; pt.session_data=Y')).toBeNull();
  });

  test('no platform cookie → the header is returned exactly as received', () => {
    // Guest apps depend on their cookies arriving byte-for-byte, odd spacing,
    // quoting and '=' inside values included.
    for (const h of ['a=1; b=2', 'a=1;b=2', 'sid="quoted value"', 'jwt=eyJ.a=b.c==; x=', 'nameless']) {
      expect(stripPlatformCookies(h), h).toBe(h);
    }
  });

  test('values of kept cookies are untouched when ours are removed', () => {
    expect(stripPlatformCookies('jwt=eyJ.a=b.c==; pt.session_token=s; sid="q v"')).toBe('jwt=eyJ.a=b.c==; sid="q v"');
  });

  test('a cookie whose VALUE mentions our name is not removed', () => {
    expect(stripPlatformCookies('note=pt.session_token; theirs=1')).toBe('note=pt.session_token; theirs=1');
  });

  test('a nameless cookie that reads as ours is removed', () => {
    // A browser sends a nameless cookie as its bare value (RFC 6265bis).
    expect(stripPlatformCookies('pt.session_token; theirs=1')).toBe('theirs=1');
  });

  test('absent or empty header → nothing to forward', () => {
    expect(stripPlatformCookies(null)).toBeNull();
    expect(stripPlatformCookies(undefined)).toBeNull();
    expect(stripPlatformCookies('')).toBeNull();
  });
});

describe('the Set-Cookie a guest may send back', () => {
  test('THE REPORTED CASE: a guest cannot toss the dashboard session onto platinum.dev', () => {
    expect(isPlatformSetCookie('__Secure-pt.session_token=tossed; Domain=.platinum.dev; Path=/; Secure; HttpOnly')).toBe(true);
  });

  test('every platform name is refused, whatever the attributes', () => {
    for (const n of OURS) {
      expect(isPlatformSetCookie(`${n}=v`), n).toBe(true);
      expect(isPlatformSetCookie(`${n}=; Max-Age=0; Domain=platinum.dev`), `${n} (expiry)`).toBe(true);
    }
  });

  test('a nameless Set-Cookie that a browser would send back as our cookie is refused', () => {
    // `=pt.session_token=x` has an empty name and comes back as `pt.session_token=x`.
    expect(isPlatformSetCookie('=pt.session_token=x; Domain=.platinum.dev')).toBe(true);
    expect(isPlatformSetCookie(' = __Secure-pt.session_data=x')).toBe(true);
    expect(isPlatformSetCookie('pt.session_token')).toBe(true);
  });

  test('the app\'s own Set-Cookie passes', () => {
    for (const v of ['app=1', 'app=1; Path=/; HttpOnly', 'sid=abc; Domain=.platinum.dev', 'note=pt.session_token',
      '__Host-csrf=1; Path=/; Secure', 'pt_preview_8080=t']) {
      expect(isPlatformSetCookie(v), v).toBe(false);
    }
  });
});
