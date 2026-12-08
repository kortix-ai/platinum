// What both sides of direct routing must agree on (directRouting.ts), and the admission cache
// (directAdmission.ts) that keeps a page load from becoming a control-plane flood.
import { test, expect } from 'bun:test';
import {
  directHostLabel, directHostname, directWildcard, isLiveTokenShape, parseDirectHost, screenPathLike,
  signDirectClose, verifyDirectClose, DIRECT_CLOSE_BLOCK_MS_MAX,
} from './directRouting';
import { makeDirectAdmission, parseAdmitResponse, type DirectAdmitAnswer } from './directAdmission';
import { previewTokenClaims } from './previewToken';

const S = '01m7gfk207dx70gfbjf7ffkv9z';

test('a host\'s label is its id without host_, one lower-case DNS label, or nothing', () => {
  expect(directHostLabel('host_PCEXPTXW50F9BEYY71K2GRKZ62')).toBe('pcexptxw50f9beyy71k2grkz62');
  expect(directHostLabel('h1')).toBe('h1');
  for (const bad of ['', null, undefined, 'host_', 'a.b', 'a_b', '-x', 'x-', 'x'.repeat(64)]) expect(directHostLabel(bad as any)).toBeNull();
  expect(directWildcard('h1', 'h.sbx.example')).toBe('*.h1.h.sbx.example');
  expect(directHostname(9222, `sbx_${S.toUpperCase()}`, 'h1', 'h.sbx.example')).toBe(`9222-${S}.h1.h.sbx.example`);
});

test('only `<port>-<ulid>.<this label>.<suffix>`: nothing between, nothing else, any case, a :port ignored', () => {
  const ok = parseDirectHost(`8080-${S}.h1.h.sbx.example`, 'h1', 'h.sbx.example');
  expect(ok).toEqual({ port: 8080, shortId: S });
  expect(parseDirectHost(`8080-${S.toUpperCase()}.H1.H.SBX.EXAMPLE:443`, 'h1', 'h.sbx.example')).toEqual({ port: 8080, shortId: S });
  for (const bad of [
    `8080-${S}.h2.h.sbx.example`,          // another host
    `8080-${S}.x.h1.h.sbx.example`,        // a label between
    `8080-${S}.sbx.example`,               // the region's preview domain
    `8080-${S}.h1.h.sbx.example.evil.com`, // a suffix after
    `0-${S}.h1.h.sbx.example`, `65536-${S}.h1.h.sbx.example`,
    `8080-${S}u.h1.h.sbx.example`, `8080-${S.slice(1)}.h1.h.sbx.example`, `8080-${S.slice(0, 25)}i.h1.h.sbx.example`,
    `h1.h.sbx.example`, '', '127.0.0.1',
  ]) expect({ bad, got: parseDirectHost(bad, 'h1', 'h.sbx.example') }).toEqual({ bad, got: null });
  expect(parseDirectHost(`8080-${S}.h1.h.sbx.example`, '', 'h.sbx.example')).toBeNull();
});

test('a live link and the display stream are never direct', () => {
  expect(isLiveTokenShape('lv1.abc.def')).toBe(true);
  expect(isLiveTokenShape('eyJ.sig')).toBe(false);
  for (const p of ['/.pt/screen', '/.PT/screen', '/%2ept/screen', '/%252ept/screen', '/a/.pt', '\\.pt\\x']) expect({ p, v: screenPathLike(p) }).toEqual({ p, v: true });
  for (const p of ['/.ptx/screen', '/apt/screen', '/devtools/browser/x', '/']) expect({ p, v: screenPathLike(p) }).toEqual({ p, v: false });
});

test('the close claim: this installation\'s, recent, for a sandbox id, its hold clamped', async () => {
  const secret = 'close-claim-secret-' + 'k'.repeat(40);
  const now = Math.floor(Date.now() / 1000);
  const sbx = `sbx_${S.toUpperCase()}`;
  const good = await signDirectClose(secret, { s: sbx, b: 5000, iat: now });
  expect(await verifyDirectClose(secret, good, now)).toEqual({ s: sbx, b: 5000, iat: now });
  expect(await verifyDirectClose('other-' + 'k'.repeat(40), good, now)).toBeNull();
  expect(await verifyDirectClose(null, good, now)).toBeNull();
  expect(await verifyDirectClose(secret, good, now + 31)).toBeNull();
  expect(await verifyDirectClose(secret, good, now - 31)).toBeNull();
  // A payload swapped under the same signature.
  const [, sig] = good.split('.');
  const other = Buffer.from(JSON.stringify({ s: `sbx_${'Z'.repeat(26)}`, b: 5000, iat: now })).toString('base64url');
  expect(await verifyDirectClose(secret, `${other}.${sig}`, now)).toBeNull();
  // Not a sandbox id; a hold past the cap is clamped.
  expect(await verifyDirectClose(secret, await signDirectClose(secret, { s: 'sbx_x', b: 1, iat: now }), now)).toBeNull();
  expect((await verifyDirectClose(secret, await signDirectClose(secret, { s: sbx, b: 10 ** 9, iat: now }), now))!.b).toBe(DIRECT_CLOSE_BLOCK_MS_MAX);
});

test('previewTokenClaims: the claims of a token this key signed and that has not expired, else null', async () => {
  const secret = 'claims-secret-' + 'c'.repeat(40);
  const mint = async (p: object, k = secret) => {
    const payload = new TextEncoder().encode(JSON.stringify(p));
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(k), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return `${Buffer.from(payload).toString('base64url')}.${Buffer.from(await crypto.subtle.sign('HMAC', key, payload)).toString('base64url')}`;
  };
  const x = Math.floor(Date.now() / 1000) + 60;
  expect(await previewTokenClaims(await mint({ s: 'sbx_A', p: 8080, g: 2, x }), secret)).toEqual({ s: 'sbx_A', p: 8080, g: 2, x });
  expect(await previewTokenClaims(await mint({ s: 'sbx_A', p: 8080, x }), secret)).toEqual({ s: 'sbx_A', p: 8080, g: 0, x });
  expect(await previewTokenClaims(await mint({ s: 'sbx_A', p: 8080, x }, 'other-' + 'c'.repeat(40)), secret)).toBeNull();
  expect(await previewTokenClaims(await mint({ s: 'sbx_A', p: 8080, x: 1 }), secret)).toBeNull();
  expect(await previewTokenClaims(await mint({ s: 'sbx_A', p: '8080', x }), secret)).toBeNull();
  expect(await previewTokenClaims(await mint({ p: 8080, x }), secret)).toBeNull();
  expect(await previewTokenClaims('lv1.a.b', secret)).toBeNull();
});

test('admission: one round trip per key while it is fresh, shared by concurrent asks; refusals kept briefly; a busy or silent CP is never an admission', async () => {
  let t = 0;
  let asks = 0;
  let answer: DirectAdmitAnswer = { ok: true, browser: false, cacheMs: 1000, route: { fullId: 'sbx_A', internalIp: '10.42.1.2', ports: [1], orgId: 'o', state: 'running', deleted: false, exposures: {} } };
  let gate: Promise<void> | null = null;
  const adm = makeDirectAdmission({ now: () => t, maxInFlight: 2, ask: async () => { asks++; if (gate) await gate; return answer; } });
  const a = { shortId: 'x', port: 1, token: 'tok', upgrade: false };
  const [r1, r2] = await Promise.all([adm.admit(a), adm.admit(a)]);
  expect(asks).toBe(1);
  expect(r1).toBe(r2);
  t += 999; await adm.admit(a); expect(asks).toBe(1);
  t += 2; await adm.admit(a); expect(asks).toBe(2);
  // An upgrade is its own key.
  await adm.admit({ ...a, upgrade: true }); expect(asks).toBe(3);
  // A refusal is kept for at most 1 s, whatever the CP says.
  answer = { ok: false, status: 409, reason: 'handoff-active', cacheMs: 60_000 };
  await adm.admit({ ...a, token: 'r' }); t += 1001; await adm.admit({ ...a, token: 'r' }); expect(asks).toBe(5);
  // More different keys in flight than allowed: refused at once, never queued.
  let open!: () => void; gate = new Promise((r) => { open = r; });
  const p1 = adm.admit({ ...a, token: 'k1' }), p2 = adm.admit({ ...a, token: 'k2' });
  expect(await adm.admit({ ...a, token: 'k3' })).toMatchObject({ ok: false, status: 503, reason: 'direct-admission-busy' });
  open(); await Promise.all([p1, p2]); gate = null;
  // Forgetting a sandbox drops its answers.
  answer = { ok: true, browser: false, cacheMs: 1000, route: (r1 as any).route };
  await adm.admit({ ...a, token: 'f' }); const before = asks; adm.forgetSandbox('x'); await adm.admit({ ...a, token: 'f' }); expect(asks).toBe(before + 1);
  // A CP that throws.
  const dead = makeDirectAdmission({ ask: async () => { throw new Error('down'); } });
  expect(await dead.admit(a)).toMatchObject({ ok: false, status: 503, reason: 'direct-admission-unavailable' });
});

test('a CP answer that is not well formed is a refusal, never a route', () => {
  expect(parseAdmitResponse(200, { ok: true })).toMatchObject({ ok: false, status: 502 });
  expect(parseAdmitResponse(200, { ok: true, route: { id: 1 } })).toMatchObject({ ok: false });
  expect(parseAdmitResponse(200, null)).toMatchObject({ ok: false });
  expect(parseAdmitResponse(404, { reason: 'bad token<script>' })).toMatchObject({ ok: false, status: 404, reason: 'direct-admission-404' });
  expect(parseAdmitResponse(500, { reason: 'x' })).toMatchObject({ ok: false, status: 502 });
  expect(parseAdmitResponse(200, { ok: true, cache_ms: 5, route: { id: 'sbx_A', state: 'running', ports: [1, 'x'], internal_ip: '10.42.1.2' } }))
    .toMatchObject({ ok: true, route: { fullId: 'sbx_A', ports: [1], internalIp: '10.42.1.2' } });
});

test('admission: one sandbox cannot take every slot: at most 8 of its asks in flight', async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  const adm = makeDirectAdmission({ ask: async () => { await gate; return { ok: false, status: 404, reason: 'x', cacheMs: 0 }; } });
  const mine = Array.from({ length: 8 }, (_, i) => adm.admit({ shortId: 'a', port: 1, token: `t${i}`, upgrade: false }));
  expect(await adm.admit({ shortId: 'a', port: 1, token: 't9', upgrade: false })).toMatchObject({ ok: false, status: 503, reason: 'direct-admission-busy' });
  // Another sandbox still gets its ask.
  const other = adm.admit({ shortId: 'b', port: 1, token: 'u', upgrade: false });
  expect(adm.inFlight()).toBe(9);
  open();
  await Promise.all([...mine, other]);
  expect(adm.inFlight()).toBe(0);
});
