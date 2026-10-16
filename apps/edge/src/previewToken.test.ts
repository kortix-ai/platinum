// Proves the edge accepts platinum's preview header (`x-pt-preview-token`) plus
// `x-pt-token` and `?t=`, that each carries a token which passes the real HMAC
// verify, and that the Daytona SDKs' `x-daytona-preview-token` authenticates
// too (the Daytona-compat API hands out these tokens; giga
// compat.daytona_preview_token), at the lowest precedence.
//
// The token extraction under test is the real production one
// (extractPreviewToken from ./previewToken, imported by src/server.ts). Mint +
// verify mirror apps/api/src/hmac.ts (CP mint) and src/server.ts verifyHmac
// (edge verify) byte-for-byte, sharing one secret, so this exercises the full
// mint→carry→verify path without booting Bun.serve or a DB.
import { test, expect } from 'bun:test';
import { extractPreviewToken } from './previewToken';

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

// ── verify (mirrors src/server.ts verifyHmac) ──
async function verify(token: string, sandboxId: string, port: number, expectGeneration = 0): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const fromB64u = (s: string) => {
    s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
    const raw = atob(s); const u = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i); return u;
  };
  try {
    const payloadBytes = fromB64u(parts[0]);
    const sigBytes = fromB64u(parts[1]);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('HMAC', key, sigBytes, payloadBytes))) return false;
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (payload.s !== sandboxId) return false;
    if (payload.p !== port) return false;
    if ((payload.g ?? 0) !== expectGeneration) return false;
    if (payload.x < Math.floor(Date.now() / 1000)) return false;
    return true;
  } catch { return false; }
}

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
