// Browser Use ⇄ Platinum mapping: every field the create maps, every one it refuses (by name, with
// why, as FastAPI's 422), the defaults it keeps, and the reads. No I/O.

import { describe, expect, test } from 'bun:test';
import { BrowserCompatError } from '../core/errors';
import { BOOK, PROFILE_BOOK } from '../core/mapping';
import type { NativeBrowser, NativeProfile } from '../core/types';
import { createBody, envelope, idFrom, metadataTerms, profileFields, profileOf, sessionOf, status, uuidOf, withProfileFields } from './map';

const refusal = (input: Record<string, unknown>) => {
  try { createBody(input); return null; } catch (e) { return e as BrowserCompatError; }
};

const BRW = 'brw_01JF3Q8Z9X4V7K2M5N6P8R0S1T';
const BPF = 'bpf_01JF3Q8Z9X4V7K2M5N6P8R0S1T';
const browser = (over: Partial<NativeBrowser> = {}): NativeBrowser => ({
  id: BRW, name: null, status: 'running', sandbox_id: 'sbx_1', headful: false, region: 'eu-west', idle_timeout_minutes: 0,
  max_duration_minutes: 60, on_expire: 'delete', expires_at: '2026-12-04T11:00:01.000Z', proxy: null,
  metadata: { job: 'x', [BOOK.vendor]: 'browser-use', [BOOK.timeout]: '60' }, last_error: null,
  created_at: '2026-12-04T10:00:00.000Z', updated_at: '2026-12-04T10:30:00.000Z', started_in_ms: 1000, ...over,
});

describe('createBody', () => {
  test('an empty create: Browser Use\'s defaults (60 minutes, the US residential proxy, CAPTCHA solving where served)', () => {
    expect(createBody({})).toEqual({
      body: {
        idle_timeout_minutes: 0, on_expire: 'delete', max_duration_minutes: 60, proxy: { type: 'managed', country: 'US' }, solve_captchas: true,
        metadata: { [BOOK.vendor]: 'browser-use', [BOOK.timeout]: '60' },
      },
      timeoutMin: 60, soft: ['solve_captchas'], defaultProxy: true,
    });
  });

  test('every mapped field', () => {
    const k = createBody({
      profileId: uuidOf(BPF), proxyCountryCode: 'de', metadata: { team: 'a' }, timeout: 15, browserScreenWidth: 1280, browserScreenHeight: 800,
      allowResizing: false, pdfRendererEnabled: true, solveCaptchas: true, enableRecording: true, extensionIds: [], networkPolicyId: null,
    });
    expect(k).toEqual({
      body: {
        idle_timeout_minutes: 0, on_expire: 'delete', max_duration_minutes: 15, proxy: { type: 'managed', country: 'DE' },
        viewport: { width: 1280, height: 800 }, record: true, solve_captchas: true, profile_id: BPF, persist: true,
        metadata: { team: 'a', [BOOK.vendor]: 'browser-use', [BOOK.timeout]: '15', [BOOK.profile]: BPF },
      },
      timeoutMin: 15, soft: [], defaultProxy: false,
    });
  });

  test('proxies: none, a country, or a custom one (which wins); solveCaptchas: false asks for nothing', () => {
    expect(createBody({ proxyCountryCode: null }).body.proxy).toBeUndefined();
    expect(createBody({ customProxy: { host: 'p.example', port: 443, username: 'u', password: 'pw' }, proxyCountryCode: 'fr' }).body.proxy)
      .toEqual({ type: 'custom', server: 'https://p.example:443', username: 'u', password: 'pw' });
    expect(createBody({ customProxy: { host: 'p.example', port: 3128, protocol: 'http', ignoreCertErrors: false } }).body.proxy)
      .toEqual({ type: 'custom', server: 'http://p.example:3128' });
    expect(createBody({ solveCaptchas: false }).body.solve_captchas).toBeUndefined();
  });

  test('refused by name, with why (422 with the field\'s loc)', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ allowResizing: true }, 'allowResizing'], [{ pdfRendererEnabled: false }, 'pdfRendererEnabled'], [{ extensionIds: ['e'] }, 'extensionIds'],
      [{ networkPolicyId: 'np' }, 'networkPolicyId'], [{ customProxy: { host: 'h', port: 1, ignoreCertErrors: true } }, 'customProxy.ignoreCertErrors'],
      [{ customProxy: { host: 'h', port: 1, caBundle: 'pem' } }, 'customProxy.caBundle'], [{ customProxy: { host: 'h', port: 1, caBundleUrl: 'https://x' } }, 'customProxy.caBundleUrl'],
      [{ agentSettings: {} }, 'agentSettings'],
    ];
    for (const [input, param] of cases) {
      const e = refusal(input);
      expect({ param, code: e?.code, got: e?.param, status: e && status(e) }).toEqual({ param, code: 'unsupported_parameter', got: param, status: 422 });
    }
    expect(refusal({ browserScreenWidth: 1280 })!.param).toBe('browserScreenHeight');
    expect(refusal({ timeout: 0 })!.param).toBe('timeout');
    expect(refusal({ metadata: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 'v'])) })!.param).toBe('metadata');
    expect(refusal({ proxyCountryCode: 'usa' })!.param).toBe('proxyCountryCode');
  });
});

describe('reads', () => {
  test('a browser as Browser Use\'s session view, item or detail', () => {
    const urls = { cdpUrl: 'wss://cdp', liveUrl: 'https://live' };
    expect(sessionOf(browser(), urls)).toEqual({
      id: uuidOf(BRW), status: 'active', liveUrl: 'https://live', cdpUrl: 'wss://cdp', timeoutAt: '2026-12-04T11:00:01.000Z',
      startedAt: '2026-12-04T10:00:01.000Z', finishedAt: null, proxyUsedMb: '0.00', proxyCost: '0', browserCost: '0',
      agentSessionId: null, recordingUrl: null, recordingAvailable: false, metadata: { job: 'x' }, extensions: [],
    });
    expect(sessionOf(browser({ status: 'deleted' }), { cdpUrl: null, liveUrl: null }, 'item')).toMatchObject({ status: 'stopped', finishedAt: '2026-12-04T10:30:00.000Z' });
    expect('recordingAvailable' in sessionOf(browser(), urls, 'item')).toBe(false);
  });

  test('ids: a Platinum ULID id as a UUID and back; either form is taken; anything else is a 404', () => {
    const u = uuidOf(BRW);
    expect(u).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect([idFrom('brw', u), idFrom('brw', BRW), idFrom('bpf', uuidOf(BPF))]).toEqual([BRW, BRW, BPF]);
    expect(uuidOf('brw_00000000000000000000000000')).toBe('00000000-0000-0000-0000-000000000000');
    expect(idFrom('brw', '7fffffff-ffff-ffff-ffff-ffffffffffff')).toBe('brw_3ZZZZZZZZZZZZZZZZZZZZZZZZZ');
    for (const bad of ['brw_1', 'not-a-uuid', BPF, '../x']) expect(() => idFrom('brw', bad)).toThrow('not found');
  });

  test('metadata terms: key=value is exact, a bare key is "any value"', () => {
    expect(metadataTerms(['a=1', 'b', 'c=x=y'])).toEqual({ exact: { a: '1', c: 'x=y' }, present: ['b'] });
  });

  test('profiles: the Browser Use name and userId live in the profile\'s metadata', () => {
    const p: NativeProfile = { id: BPF, name: 'browser-use-profile-x', metadata: { [PROFILE_BOOK.name]: 'Shop', [PROFILE_BOOK.userId]: 'u1' }, saved_at: null, created_at: 't0', updated_at: 't1' };
    expect(profileOf(p)).toEqual({ id: uuidOf(BPF), userId: 'u1', name: 'Shop', lastUsedAt: null, createdAt: 't0', updatedAt: 't1', cookieDomains: null });
    expect(profileOf({ ...p, metadata: {} })).toMatchObject({ name: 'browser-use-profile-x', userId: null });
    expect(withProfileFields({ [PROFILE_BOOK.name]: 'a', other: 'x' }, profileFields({ name: null, userId: 'u2' })))
      .toEqual({ other: 'x', [PROFILE_BOOK.userId]: 'u2' });
    expect(() => profileFields({ name: 'n'.repeat(101) })).toThrow('at most 100');
    expect(() => profileFields({ team: 'x' })).toThrow('team is not supported');
  });

  test('errors: FastAPI\'s 422 list naming the field, {detail} otherwise', () => {
    const e = new BrowserCompatError(400, 'allowResizing is not supported on Platinum: x', { code: 'unsupported_parameter', param: 'allowResizing' });
    expect([status(e), envelope(e)]).toEqual([422, { detail: [{ type: 'unsupported_parameter', loc: ['allowResizing'], msg: e.message }], code: 'unsupported_parameter' }]);
    const nf = new BrowserCompatError(404, 'browser not found');
    expect([status(nf), envelope(nf)]).toEqual([404, { detail: 'browser not found', code: 'not_found' }]);
  });
});
