// Proves the edge accepts platinum's preview header (`x-pt-preview-token`) plus
// `x-pt-token` and `?t=`, that each carries a token which passes the real HMAC
// verify, and that the Daytona SDKs' `x-daytona-preview-token` authenticates
// too (the Daytona-compat API hands out these tokens; giga
// compat.daytona_preview_token), at the lowest precedence.
//
// The token extraction under test is the real production one
// (extractPreviewToken from ./previewToken, imported by src/server.ts). Mint
// mirrors apps/api/src/hmac.ts (CP mint) byte-for-byte; verify is the real shared
// verifyPreviewToken, with one secret, so this exercises the full
// mint→carry→verify path without booting Bun.serve or a DB.
import { test, expect } from 'bun:test';
import { extractPreviewToken, verifyPreviewToken, PUBLISHED_DEV_PREVIEW_SECRET, resolveEdgePreviewSecret } from './previewToken';

const SECRET = 'test-secret-preview-token';

// ── mint (mirrors apps/api/src/hmac.ts) ──
function b64url(bytes: Uint8Array): string {
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function mint(sandboxId: string, port: number, ttl = 3600, generation = 0): Promise<string> {
  const payload = { s: sandboxId, p: port, g: generation, x: Math.floor(Date.now() / 1000) + ttl };
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, payloadBytes));
  return `${b64url(payloadBytes)}.${b64url(sig)}`;
}

// ── verify: the real shared verifier (server.ts and the CP both call it) ──
const verify = (token: string, sandboxId: string, port: number, expectGeneration = 0) =>
  verifyPreviewToken(token, SECRET, sandboxId, port, expectGeneration);

const SBX = 'sbx_abc123';
const PORT = 8080;
const url = () => new URL(`https://${PORT}-abc123.sbx.example.com/`);

// Each accepted carrier must yield a token that authenticates end-to-end.
test('x-pt-preview-token (platinum-branded, new) authenticates', async () => {
  const token = await mint(SBX, PORT);
  const extracted = extractPreviewToken(new Headers({ 'x-pt-preview-token': token }), url());
  expect(extracted).toBe(token);
  expect(await verify(extracted!, SBX, PORT)).toBe(true);
});

test('x-daytona-preview-token (what the Daytona SDKs send) authenticates', async () => {
  const token = await mint(SBX, PORT);
  const extracted = extractPreviewToken(new Headers({ 'x-daytona-preview-token': token }), url());
  expect(extracted).toBe(token);
  expect(await verify(extracted!, SBX, PORT)).toBe(true);
});

test('x-daytona-preview-token is read last: every Platinum carrier wins over it', async () => {
  const day = await mint(SBX, PORT), ptp = await mint(SBX, PORT);
  expect(extractPreviewToken(new Headers({ 'x-daytona-preview-token': day, 'x-pt-preview-token': ptp }), url())).toBe(ptp);
  expect(extractPreviewToken(new Headers({ 'x-daytona-preview-token': day, 'x-pt-token': ptp }), url())).toBe(ptp);
  const u = url(); u.searchParams.set('t', ptp);
  expect(extractPreviewToken(new Headers({ 'x-daytona-preview-token': day }), u)).toBe(ptp);
});

test('x-pt-token header authenticates', async () => {
  const token = await mint(SBX, PORT);
  const extracted = extractPreviewToken(new Headers({ 'x-pt-token': token }), url());
  expect(extracted).toBe(token);
  expect(await verify(extracted!, SBX, PORT)).toBe(true);
});

test('?t= query authenticates', async () => {
  const token = await mint(SBX, PORT);
  const u = url(); u.searchParams.set('t', token);
  const extracted = extractPreviewToken(new Headers(), u);
  expect(extracted).toBe(token);
  expect(await verify(extracted!, SBX, PORT)).toBe(true);
});

// Precedence: `?t=` wins over headers; among headers x-pt-token > x-pt-preview-token.
// All are the SAME secret in practice, so precedence only matters when a caller
// sends more than one — assert it deterministically.
test('query beats headers; x-pt-token beats x-pt-preview-token', async () => {
  const q = await mint(SBX, PORT), pt = await mint(SBX, PORT), ptp = await mint(SBX, PORT);
  const u = url(); u.searchParams.set('t', q);
  expect(extractPreviewToken(new Headers({ 'x-pt-token': pt, 'x-pt-preview-token': ptp }), u)).toBe(q);
  expect(extractPreviewToken(new Headers({ 'x-pt-token': pt, 'x-pt-preview-token': ptp }), url())).toBe(pt);
  expect(extractPreviewToken(new Headers({ 'x-pt-preview-token': ptp }), url())).toBe(ptp);
});

test('no token → null (edge returns token-required)', () => {
  expect(extractPreviewToken(new Headers(), url())).toBeNull();
});

test('bad/garbage token in the new platinum header fails verify (no auth bypass)', async () => {
  const extracted = extractPreviewToken(new Headers({ 'x-pt-preview-token': 'not-a-real.token' }), url());
  expect(extracted).toBe('not-a-real.token');
  expect(await verify(extracted!, SBX, PORT)).toBe(false);
});

test('wrong-sandbox token fails verify regardless of carrier header', async () => {
  const token = await mint('sbx_other', PORT);
  for (const h of ['x-pt-preview-token', 'x-pt-token']) {
    const extracted = extractPreviewToken(new Headers({ [h]: token }), url());
    expect(await verify(extracted!, SBX, PORT)).toBe(false);
  }
});

// ── H5: the edge never verifies with a key anyone can compute ────────────────
// Every edge env writer left PT_PRODUCTION out, so the old `PT_PRODUCTION &&
// default → throw` guard never fired and an edge without EDGE_HMAC_SECRET
// verified with the published default: a forged token for any (sandbox, port)
// passed. Read-only on 2026-10-22, 0 of 9 Dev/Prod/US edges had PT_PRODUCTION.

async function mintWith(secret: string, payload: Record<string, unknown>): Promise<string> {
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `${b64url(payloadBytes)}.${b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, payloadBytes)))}`;
}
const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;

test('an edge env with no secret (no PT_PRODUCTION, as every host had) refuses a token forged with the published default', async () => {
  const forged = await mintWith(PUBLISHED_DEV_PREVIEW_SECRET, { s: SBX, p: PORT, g: 0, x: inAnHour() });
  const { secret, warning } = resolveEdgePreviewSecret({});
  expect(secret).toBeNull();
  expect(warning).toContain('REFUSED');
  // What server.ts's verifyHmac does with a null key: no verify at all.
  expect(secret ? await verifyPreviewToken(forged, secret, SBX, PORT) : false).toBe(false);
});

test('the published default, or an empty value, counts as no secret', () => {
  for (const EDGE_HMAC_SECRET of [PUBLISHED_DEV_PREVIEW_SECRET, '']) {
    expect(resolveEdgePreviewSecret({ EDGE_HMAC_SECRET }).secret).toBeNull();
  }
});

test('under PT_PRODUCTION=1 an edge without a real secret refuses to start', () => {
  for (const EDGE_HMAC_SECRET of [undefined, '', PUBLISHED_DEV_PREVIEW_SECRET]) {
    expect(() => resolveEdgePreviewSecret({ PT_PRODUCTION: '1', EDGE_HMAC_SECRET })).toThrow(/refusing to start/);
  }
});

test('a real secret is used as is, with or without PT_PRODUCTION', () => {
  expect(resolveEdgePreviewSecret({ EDGE_HMAC_SECRET: SECRET })).toEqual({ secret: SECRET });
  expect(resolveEdgePreviewSecret({ EDGE_HMAC_SECRET: SECRET, PT_PRODUCTION: '1' })).toEqual({ secret: SECRET });
});

test('local dev keeps working, but only when it says so explicitly (`bun run dev` does)', async () => {
  const r = resolveEdgePreviewSecret({ PT_EDGE_ALLOW_DEV_SECRET: '1' });
  expect(r.secret).toBe(PUBLISHED_DEV_PREVIEW_SECRET);
  expect(r.warning).toContain('PUBLISHED');
  const devToken = await mintWith(PUBLISHED_DEV_PREVIEW_SECRET, { s: SBX, p: PORT, g: 0, x: inAnHour() });
  expect(await verifyPreviewToken(devToken, r.secret!, SBX, PORT)).toBe(true);
  // ...and the opt-in never beats PT_PRODUCTION.
  expect(() => resolveEdgePreviewSecret({ PT_EDGE_ALLOW_DEV_SECRET: '1', PT_PRODUCTION: '1' })).toThrow(/refusing to start/);
  const pkg = await Bun.file(new URL('../package.json', import.meta.url)).json();
  expect(pkg.scripts.dev).toContain('PT_EDGE_ALLOW_DEV_SECRET=1');
  expect(pkg.scripts.start).not.toContain('PT_EDGE_ALLOW_DEV_SECRET');
});

// Already true before this change (WebCrypto refuses a zero-length HMAC key and
// the verifier's catch turns that into false); pinned because
// resolveEdgePreviewSecret's handling of '' leans on it.
test('an empty key verifies nothing', async () => {
  expect(await verifyPreviewToken(await mint(SBX, PORT), '', SBX, PORT)).toBe(false);
});

// ── DiD: expiry is required ──────────────────────────────────────────────────
// `payload.x < now` is false for undefined/NaN/strings, so a signed payload with
// no usable expiry verified forever. The CP always mints a numeric x.
test('a validly signed token with no usable expiry is refused, not eternal', async () => {
  for (const x of [undefined, null, 'never', '9999999999', Number.MAX_VALUE * 2 /* Infinity → null in JSON */]) {
    const t = await mintWith(SECRET, x === undefined ? { s: SBX, p: PORT, g: 0 } : { s: SBX, p: PORT, g: 0, x });
    expect(await verify(t, SBX, PORT)).toBe(false);
  }
  expect(await verify(await mintWith(SECRET, { s: SBX, p: PORT, g: 0, x: inAnHour() }), SBX, PORT)).toBe(true);
  expect(await verify(await mintWith(SECRET, { s: SBX, p: PORT, g: 0, x: Math.floor(Date.now() / 1000) - 1 }), SBX, PORT)).toBe(false);
});

// Revocation is an exact-string match, so one token must have exactly one
// spelling: atob() alone accepted padding, whitespace, `+`/`/` and non-zero
// spare bits, and a revoked token came back re-spelled.
test('a re-spelled token is refused: one token, one spelling', async () => {
  const tok = await mint(SBX, PORT);
  expect(await verify(tok, SBX, PORT)).toBe(true);
  const [p, s] = tok.split('.') as [string, string];
  const flipLowBit = (v: string) => {
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const i = A.indexOf(v[v.length - 1]!);
    return v.slice(0, -1) + A[i ^ 1];
  };
  const variants = [
    `${p}.${s} `, `${p}.${s}=`, `${p}=.${s}`, `${p}.${s.slice(0, 4)} ${s.slice(4)}`,
    `${p}.${s.replace(/-/g, '+').replace(/_/g, '/')}`,
  ];
  // The 32-byte HMAC is 43 chars: its last one has 2 spare bits.
  if (s.length % 4 !== 0) variants.push(`${p}.${flipLowBit(s)}`);
  for (const v of variants) {
    if (v === tok) continue;
    expect(await verify(v, SBX, PORT)).toBe(false);
  }
});
