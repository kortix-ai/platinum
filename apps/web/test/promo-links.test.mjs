// Printed QR short links (Field Kit 01). The paths are on paper and can never
// change, so these pin: each printed path redirects (temporary, both cases) to
// the dashboard with its promo code, the code is one the API can store, and the
// dashboard carries the code through sign-up / OAuth and redeems it once.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import nextConfig from '../next.config.ts';
import { PRINT_PROMO_LINKS, promoLinkRedirects } from '../lib/promo-links.ts';

const source = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
// apps/api/src/promotions.ts CUSTOM_CODE_RE: what Admin -> Promotions accepts.
const CUSTOM_CODE_RE = /^[A-Z0-9_-]{6,48}$/;
// The exact payloads encoded in the printed QR codes.
const PRINTED = ['HTTPS://PLATINUM.DEV/G4J42', 'HTTPS://PLATINUM.DEV/0X4E'];

describe('printed promo links', () => {
  test('every printed QR path has a link entry', () => {
    const paths = PRINTED.map((u) => new URL(u).pathname.slice(1));
    expect(paths).toEqual(['G4J42', '0X4E']);
    expect(PRINT_PROMO_LINKS.map((l) => l.path)).toEqual(paths);
  });

  test('each code is a valid custom promotion code (6-48, A-Z 0-9 _ -)', () => {
    for (const { code } of PRINT_PROMO_LINKS) expect(CUSTOM_CODE_RE.test(code)).toBe(true);
    expect(new Set(PRINT_PROMO_LINKS.map((l) => l.code)).size).toBe(PRINT_PROMO_LINKS.length);
  });

  test('the printed path and its lowercase form redirect, temporarily, to the dashboard with the code', () => {
    const r = promoLinkRedirects();
    for (const { path, code } of PRINT_PROMO_LINKS) {
      for (const p of [path, path.toLowerCase()]) {
        const hit = r.find((x) => x.source === `/${p}`);
        expect(hit?.destination).toBe(`/dashboard?promo=${code}`);
        expect(hit?.permanent).toBe(false);   // a cached 308 on a phone can never be moved
      }
    }
  });

  test('next.config.ts serves them', async () => {
    const r = await nextConfig.redirects?.();
    expect(r).toEqual(expect.arrayContaining(promoLinkRedirects()));
  });

  test('no printed path shadows a real route', () => {
    const { existsSync } = require('node:fs');
    for (const { path } of PRINT_PROMO_LINKS) {
      for (const p of [path, path.toLowerCase()]) {
        expect(existsSync(new URL(`../app/${p}`, import.meta.url))).toBe(false);
        expect(existsSync(new URL(`../public/${p}`, import.meta.url))).toBe(false);
      }
    }
  });
});

describe('dashboard promo flow', () => {
  test('a promo link opens Sign up and says the code is saved', () => {
    const start = source.indexOf('function Login(');
    const login = source.slice(start, source.indexOf('\nfunction ', start + 1));
    expect(login).toContain("if (promoParam()) return 'signup';");
    expect(login).toContain("promoCode && mode !== 'forgot'");
  });

  test('the OAuth round trip carries the promo with the invite', () => {
    expect(source).toContain('callbackURL: window.location.origin + (safeNext() ?? dashboardReturn(inviteCode, promoCode))');
    const fn = source.slice(source.indexOf('function dashboardReturn('), source.indexOf('function dashboardReturn(') + 400);
    expect(fn).toContain("q.set('invite', inviteCode)");
    expect(fn).toContain("q.set('promo', promoCode)");
  });

  test('once authed, the code is redeemed once (quiet) and the param removed', () => {
    const at = source.indexOf('// Redeem a promo link (`?promo=<code>`');
    expect(at).toBeGreaterThan(0);
    const fx = source.slice(at, at + 2200);
    expect(fx).toContain('if (!sessionAuthed || promoHandled');
    expect(fx).toContain('setPromoHandled(true)');
    expect(fx).toContain("api.post('/v1/billing/promotions/redeem', { code }, { quiet: true })");
    expect(fx).toContain("u.searchParams.delete('promo')");
  });

  test('promoParam normalises like the API and refuses junk', () => {
    const start = source.indexOf('function promoParam()');
    const fn = source.slice(start, source.indexOf('\n}\n', start) + 3);
    // eslint-disable-next-line no-new-func
    const promoParam = new Function('window', fn + '\nreturn promoParam();');
    const at = (search) => promoParam({ location: { search } });
    expect(at('?promo=pt-g4j42')).toBe('PT-G4J42');
    expect(at('?promo=%20PT-0X4E%20')).toBe('PT-0X4E');
    expect(at('?promo=<script>')).toBe(null);
    expect(at('?promo=')).toBe(null);
    expect(at('')).toBe(null);
  });
});
