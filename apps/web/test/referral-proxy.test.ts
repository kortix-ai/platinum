// The referral link at the edge (proxy.ts + lib/referral.ts): ?r=CODE on any page
// sets the first-party pt_ref cookie (first touch wins) and redirects to the URL
// without it; /r/CODE redirects to /?r=CODE; a malformed code sets nothing; API
// paths and non-GET requests are untouched. Then the capture script that counts
// the landing and keeps the code for the sign-up body, and the dashboard sending it.
// Driven through the real proxy() with a NextRequest. node:test like the other web tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NextRequest, type NextFetchEvent } from 'next/server';
import { proxy } from '../proxy';
import {
  REF_COOKIE_MAX_AGE_S, captureReferralLanding, normalizeRefCode, referralDecision, refCookieDomain, storedRefCode,
} from '../lib/referral';

const here = import.meta.dirname;
const event = { waitUntil() {} } as unknown as NextFetchEvent;
const call = (url: string, init: { cookie?: string; method?: string } = {}) =>
  proxy(new NextRequest(new URL(url), { method: init.method ?? 'GET', headers: init.cookie ? { cookie: init.cookie } : {} }), event);

/** Set-Cookie lines by cookie name. */
function setCookies(r: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of r.headers.getSetCookie()) out[line.split('=')[0]] = line;
  return out;
}

test('?r=CODE sets pt_ref (90 days, .platinum.dev, Secure, HttpOnly, Lax) and 307s to the same page without it', async () => {
  const r = await call('https://www.platinum.dev/?r=ABCD2345');
  assert.equal(r.status, 307);
  assert.equal(r.headers.get('location'), 'https://www.platinum.dev/');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const c = setCookies(r);
  assert.ok(c.pt_ref, 'pt_ref is set');
  assert.match(c.pt_ref, /^pt_ref=abcd2345;/);
  assert.match(c.pt_ref, /Domain=\.platinum\.dev/i);
  assert.match(c.pt_ref, /Path=\//);
  assert.match(c.pt_ref, new RegExp(`Max-Age=${REF_COOKIE_MAX_AGE_S}`));
  assert.equal(REF_COOKIE_MAX_AGE_S, 7_776_000);
  assert.match(c.pt_ref, /Secure/);
  assert.match(c.pt_ref, /HttpOnly/);
  assert.match(c.pt_ref, /SameSite=lax/i);
  // the readable ten-minute marker the capture script consumes
  assert.match(c.pt_ref_hit, /^pt_ref_hit=abcd2345;/);
  assert.match(c.pt_ref_hit, /Max-Age=600/);
  assert.doesNotMatch(c.pt_ref_hit, /HttpOnly/);
});

test('on ANY page, other query parameters stay and only r goes', async () => {
  const r = await call('https://platinum.dev/docs/quickstart?utm_source=x&r=abcd2345&tab=py');
  assert.equal(r.status, 307);
  assert.equal(r.headers.get('location'), 'https://platinum.dev/docs/quickstart?utm_source=x&tab=py');
  assert.ok(setCookies(r).pt_ref);
  const d = await call('https://platinum.dev/dashboard?r=abcd2345');
  assert.equal(d.headers.get('location'), 'https://platinum.dev/dashboard');
});

test('a path starting with // or /\\ redirects on the same origin, never to another host', async () => {
  for (const u of ['https://platinum.dev//evil.example/?r=abcd2345', 'https://platinum.dev/%2F%2Fevil.example/?r=abcd2345']) {
    const r = await call(u);
    assert.equal(r.status, 307, u);
    assert.equal(new URL(r.headers.get('location')!).origin, 'https://platinum.dev', u);
  }
  // Pure: the decision's Location is a single-slash path whatever the request path.
  for (const p of ['//evil.example/', '/\\evil.example/', '///evil.example/x']) {
    const d = referralDecision(new URL(`https://platinum.dev${p}?r=abcd2345`), null);
    assert.equal(d.kind, 'redirect');
    assert.match((d as { location: string }).location, /^\/(?![\/\\])/, p);
  }
});

test('first touch wins: an existing pt_ref is not overwritten, but the landing still counts', async () => {
  const r = await call('https://platinum.dev/?r=newcode22', { cookie: 'theme=dark; pt_ref=firstone2' });
  assert.equal(r.status, 307);
  const c = setCookies(r);
  assert.equal(c.pt_ref, undefined, 'pt_ref left alone');
  assert.match(c.pt_ref_hit, /^pt_ref_hit=newcode22;/);
  // a malformed existing cookie does not block a real code
  const fix = setCookies(await call('https://platinum.dev/?r=newcode22', { cookie: 'pt_ref=<bad>' }));
  assert.match(fix.pt_ref, /^pt_ref=newcode22;/);
});

test('a malformed code is stripped and sets nothing', async () => {
  for (const bad of ['ab', 'abc-def!', 'a'.repeat(17), '', '%3Cscript%3E', 'abcd%20234']) {
    const r = await call(`https://platinum.dev/pricing?r=${bad}`);
    assert.equal(r.status, 307, bad);
    assert.equal(r.headers.get('location'), 'https://platinum.dev/pricing', bad);
    assert.deepEqual(r.headers.getSetCookie(), [], bad);
  }
});

test('/r/CODE redirects to /?r=CODE (lowercased); a bad short code goes home', async () => {
  const r = await call('https://platinum.dev/r/AbCd2345');
  assert.equal(r.status, 307);
  assert.equal(r.headers.get('location'), 'https://platinum.dev/?r=abcd2345');
  assert.deepEqual(r.headers.getSetCookie(), []);
  assert.equal((await call('https://platinum.dev/r/abcd2345/')).headers.get('location'), 'https://platinum.dev/?r=abcd2345');
  assert.equal((await call('https://platinum.dev/r/!!')).headers.get('location'), 'https://platinum.dev/');
  // /r/<code>/<more> is not a short link
  assert.equal((await call('https://platinum.dev/r/abcd2345/x')).headers.get('location'), null);
});

test('API paths and non-GET requests are never redirected', async () => {
  for (const p of ['/v1/referrals?r=abcd2345', '/api/auth/sign-up/email?r=abcd2345', '/internal/admin?r=abcd2345']) {
    const r = await call(`https://platinum.dev${p}`);
    assert.equal(r.headers.get('location'), null, p);
    assert.deepEqual(r.headers.getSetCookie(), [], p);
  }
  const post = await call('https://platinum.dev/?r=abcd2345', { method: 'POST' });
  assert.equal(post.headers.get('location'), null);
  assert.equal(referralDecision(new URL('https://platinum.dev/?r=abcd2345'), null, 'PUT').kind, 'none');
});

test('off the platinum.dev fleet (localhost, previews) the cookie is host-only, and Secure only on https', async () => {
  const c = setCookies(await call('http://localhost:3000/?r=abcd2345'));
  assert.doesNotMatch(c.pt_ref, /Domain=/i);
  assert.doesNotMatch(c.pt_ref, /Secure/);
  assert.equal(refCookieDomain('platinum.dev'), '.platinum.dev');
  assert.equal(refCookieDomain('staging.platinum.dev'), '.platinum.dev');
  assert.equal(refCookieDomain('evilplatinum.dev'), undefined);
  assert.equal(refCookieDomain('web-x.vercel.app'), undefined);
});

test('code shape: 6-16 of [a-z0-9], case-insensitive, the same rule as the API', () => {
  assert.equal(normalizeRefCode(' AbCd2345 '), 'abcd2345');
  for (const bad of ['abc23', 'x'.repeat(17), 'ab_cd234', null, 7]) assert.equal(normalizeRefCode(bad), null);
  const api = readFileSync(resolve(here, '../../api/src/referrals.ts'), 'utf8');
  assert.match(api, /export const CODE_RE = \/\^\[a-z0-9\]\{6,16\}\$\//);
  assert.match(api, /export const REF_COOKIE = 'pt_ref'/);
});

// ── the landing capture ─────────────────────────────────────────────────

function runCapture(env: { cookie: string; stored?: string | null; host?: string; now?: number; storageThrows?: boolean }) {
  const writes: string[] = [];
  const posts: any[] = [];
  const store = new Map<string, string>(env.stored ? [['pt_ref', env.stored]] : []);
  const document = {
    get cookie() { return env.cookie; },
    set cookie(v: string) { writes.push(v); },
  };
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { if (env.storageThrows) throw new Error('blocked'); store.set(k, v); },
  };
  const fetch = (url: string, init: any) => { posts.push({ url, init }); return Promise.resolve(new Response(null, { status: 202 })); };
  const code = captureReferralLanding({ document, localStorage, fetch, location: { hostname: env.host ?? 'www.platinum.dev' }, now: env.now ? () => env.now! : undefined });
  return { code, writes, posts, stored: store.get('pt_ref') ?? null };
}

test('capture: counts the landing, keeps the first code in localStorage, clears pt_ref_hit', () => {
  const r = runCapture({ cookie: 'a=1; pt_ref_hit=abcd2345; b=2' });
  assert.equal(r.code, 'abcd2345');
  assert.equal(r.posts.length, 1);
  assert.equal(r.posts[0].url, '/v1/referrals/hit');
  assert.equal(JSON.parse(r.posts[0].init.body).code, 'abcd2345');
  assert.equal(r.posts[0].init.credentials, 'omit');
  assert.equal(JSON.parse(r.stored!).code, 'abcd2345');
  assert.deepEqual(r.writes, ['pt_ref_hit=; Max-Age=0; Path=/; Domain=.platinum.dev']);
  // first touch in storage too: a later landing does not replace a live code
  const second = runCapture({ cookie: 'pt_ref_hit=other222', stored: r.stored });
  assert.equal(JSON.parse(second.stored!).code, 'abcd2345');
  assert.equal(second.posts.length, 1, 'the second landing is still counted');
  // an expired stored code is replaced
  const old = JSON.stringify({ code: 'oldcode22', at: Date.now() - (REF_COOKIE_MAX_AGE_S + 60) * 1000 });
  assert.equal(JSON.parse(runCapture({ cookie: 'pt_ref_hit=fresh222', stored: old }).stored!).code, 'fresh222');
  // blocked storage still counts the landing
  assert.equal(runCapture({ cookie: 'pt_ref_hit=abcd2345', storageThrows: true }).posts.length, 1);
});

test('capture: does nothing without the marker, or with a malformed one; host-only delete off the fleet', () => {
  for (const cookie of ['', 'pt_ref=abcd2345', 'pt_ref_hit=<x>', 'xpt_ref_hit=abcd2345']) {
    const r = runCapture({ cookie });
    assert.equal(r.code, null, cookie);
    assert.equal(r.posts.length, 0, cookie);
    assert.equal(r.stored, null, cookie);
  }
  assert.deepEqual(runCapture({ cookie: 'pt_ref_hit=abcd2345', host: 'localhost' }).writes, ['pt_ref_hit=; Max-Age=0; Path=/']);
});

test('capture: two pt_ref_hit values that disagree are nobody\'s landing (a preview tossed one in with a narrower Path)', () => {
  // pt_ref_hit is Domain=.platinum.dev, so a *.sbx.platinum.dev preview can add
  // its own beside ours; the first in document.cookie used to be kept as the
  // first touch and sent as the sign-up's `ref`.
  for (const cookie of ['pt_ref_hit=attacker1; pt_ref_hit=abcd2345', 'pt_ref_hit=abcd2345; a=1; pt_ref_hit=<x>']) {
    const r = runCapture({ cookie });
    assert.equal(r.code, null, cookie);
    assert.equal(r.posts.length, 0, cookie);
    assert.equal(r.stored, null, cookie);
  }
  // Copies that agree are that code.
  const same = runCapture({ cookie: 'pt_ref_hit=abcd2345; pt_ref_hit=abcd2345' });
  assert.equal(same.code, 'abcd2345');
  assert.equal(JSON.parse(same.stored!).code, 'abcd2345');
});

test('storedRefCode: the stored code while it is inside 90 days, else nothing', () => {
  const now = 1_800_000_000_000;
  const s = (v: unknown) => ({ getItem: () => (v === null ? null : JSON.stringify(v)) });
  assert.equal(storedRefCode(s({ code: 'abcd2345', at: now - 1000 }), now), 'abcd2345');
  assert.equal(storedRefCode(s({ code: 'abcd2345', at: now - REF_COOKIE_MAX_AGE_S * 1000 - 1 }), now), null);
  assert.equal(storedRefCode(s({ code: 'bad!', at: now }), now), null);
  assert.equal(storedRefCode(s(null), now), null);
  assert.equal(storedRefCode({ getItem: () => '{not json' }, now), null);
  assert.equal(storedRefCode(null, now), null);
});

test('the layout runs the capture on every page (a client effect, so client-rendered pages count too), and the dashboard sends the stored code as `ref` with sign-up only', () => {
  const layout = readFileSync(resolve(here, '../app/layout.tsx'), 'utf8');
  assert.match(layout, /<ReferralCapture \/>/);
  const comp = readFileSync(resolve(here, '../components/referral-capture.tsx'), 'utf8');
  assert.match(comp, /^'use client';/);
  assert.match(comp, /useEffect\(\(\) => \{[\s\S]*captureReferralLanding\(/);
  const page = readFileSync(resolve(here, '../app/dashboard/page.tsx'), 'utf8');
  assert.match(page, /ref = storedRefCode\(window\.localStorage\)/);
  const body = page.slice(page.indexOf("const body = mode === 'signup'"), page.indexOf(': { email, password };') + 25);
  assert.match(body, /callbackURL: verifyReturnUrl\(\), \.\.\.\(ref \? \{ ref \} : \{\}\) \}/);
  assert.match(body, /: \{ email, password \};/);
});
