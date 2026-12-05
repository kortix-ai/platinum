// Kernel ⇄ Platinum mapping: every field the create maps, every one it refuses (by name, with
// why), and the reads. No I/O.

import { describe, expect, test } from 'bun:test';
import { BrowserCompatError } from '../core/errors';
import { BOOK, IDLE_BACKSTOP_MIN } from '../core/mapping';
import type { NativeBrowser } from '../core/types';
import { browserOf, createBody, envelope, listedStatuses, profileName } from './map';

const refusal = (input: Record<string, unknown>) => {
  try { createBody(input); return null; } catch (e) { return e as BrowserCompatError; }
};

const browser = (over: Partial<NativeBrowser> = {}): NativeBrowser => ({
  id: 'brw_1', name: null, status: 'running', sandbox_id: 'sbx_1', headful: false, region: 'eu-west', idle_timeout_minutes: 1,
  max_duration_minutes: null, on_expire: null, expires_at: null, proxy: null, metadata: { [BOOK.vendor]: 'kernel', [BOOK.timeout]: '60' },
  last_error: null, created_at: '2026-12-04T10:00:00.000Z', updated_at: '2026-12-04T10:05:00.000Z', started_in_ms: 800, ...over,
});

describe('createBody', () => {
  test('an empty create: Kernel\'s 60 s inactivity timeout ends it after a minute idle; the native pause is only a backstop', () => {
    expect(createBody({})).toEqual({
      body: { idle_timeout_minutes: 1 + IDLE_BACKSTOP_MIN, metadata: { [BOOK.vendor]: 'kernel', [BOOK.timeout]: '60', [BOOK.idleEnd]: '1' } },
      soft: [], profileName: undefined, startUrl: undefined,
      fieldNames: { viewport: 'viewport', record: 'start_replay', solve_captchas: 'stealth', persist: 'profile.save_changes' },
    });
  });

  test('every mapped field', () => {
    const k = createBody({
      name: 'bot-1', headless: false, region: 'us-west', timeout_seconds: 600, viewport: { width: 1280, height: 720 },
      start_replay: true, captcha_solver: { enabled: true }, fingerprint: { os: 'macos' }, location: { locale: 'fr-FR', timezone: 'Europe/Paris' },
      profile: { id: 'bpf_1', save_changes: true }, tags: { team: 'a' }, start_url: 'https://example.com/',
      memory: '2GiB', gpu: false, kiosk_mode: false, platform: { os: 'linux' }, telemetry: { enabled: false }, extensions: [], vaults: [],
    });
    expect(k.body).toEqual({
      idle_timeout_minutes: 10 + IDLE_BACKSTOP_MIN, name: 'bot-1', region: 'us-east', headful: true, viewport: { width: 1280, height: 720 }, record: true,
      fingerprint: { platform: 'mac', locale: 'fr-FR', timezone: 'Europe/Paris' }, solve_captchas: true, proxy: { type: 'managed' },
      profile_id: 'bpf_1', persist: true,
      metadata: { team: 'a', [BOOK.vendor]: 'kernel', [BOOK.timeout]: '600', [BOOK.idleEnd]: '10', [BOOK.profile]: 'bpf_1', [BOOK.viewport]: '1280x720' },
    });
    expect([k.startUrl, k.soft, k.fieldNames.solve_captchas]).toEqual(['https://example.com/', [], 'captcha_solver.enabled']);
  });

  test('stealth: the managed proxy, and CAPTCHA solving where served (soft); proxy mode direct opts out of the proxy', () => {
    const k = createBody({ stealth: true });
    expect([k.body.proxy, k.body.solve_captchas, k.soft, k.body.metadata![BOOK.stealth]]).toEqual([{ type: 'managed' }, true, ['solve_captchas'], 'true']);
    expect(createBody({ stealth: true, proxy: { mode: 'direct' } }).body.proxy).toBeUndefined();
    expect(createBody({ proxy: { mode: 'default' } }).body.proxy).toBeUndefined();
    expect(refusal({ stealth: true, captcha_solver: { enabled: false } })!.param).toBe('stealth');
  });

  test('timeouts: seconds up to whole minutes after which the session ends, within Kernel\'s range', () => {
    const idle = (s: number) => { const b = createBody({ timeout_seconds: s }).body; return [b.metadata![BOOK.idleEnd], b.idle_timeout_minutes]; };
    expect(idle(10)).toEqual(['1', 1 + IDLE_BACKSTOP_MIN]);
    expect(idle(61)).toEqual(['2', 2 + IDLE_BACKSTOP_MIN]);
    expect(idle(259_200)).toEqual(['4320', 4320 + IDLE_BACKSTOP_MIN]);
    expect(refusal({ timeout_seconds: 5 })!.param).toBe('timeout_seconds');
  });

  test('a profile by name is left to the router to resolve; exactly one of id and name', () => {
    expect(createBody({ profile: { name: 'login' } }).profileName).toBe('login');
    expect(refusal({ profile: { id: 'bpf_1', name: 'x' } })!.param).toBe('profile');
    expect(refusal({ profile: {} })!.param).toBe('profile');
  });

  test('refused by name, with why', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ gpu: true }, 'gpu'], [{ kiosk_mode: true }, 'kiosk_mode'], [{ extensions: [{ id: 'e' }] }, 'extensions'],
      [{ chrome_policy: { X: 1 } }, 'chrome_policy'], [{ bandwidth: { download_mbps: 5 } }, 'bandwidth'],
      [{ network: { allowed_hosts: ['a.com'] } }, 'network'], [{ invocation_id: 'i' }, 'invocation_id'],
      [{ standby_idle_timeout_seconds: 30 }, 'standby_idle_timeout_seconds'], [{ vaults: [{ id: 'v' }] }, 'vaults'],
      [{ video_memory: '3GiB' }, 'video_memory'], [{ memory: '1GiB' }, 'memory'], [{ platform: { os: 'macos' } }, 'platform.os'],
      [{ proxy: { id: 'p' } }, 'proxy.id'], [{ proxy_id: 'p' }, 'proxy_id'], [{ telemetry: { enabled: true } }, 'telemetry'],
      [{ viewport: { width: 800, height: 600, refresh_rate: 60 } }, 'viewport.refresh_rate'], [{ persistence: { id: 'x' } }, 'persistence'],
      [{ region: 'ap-southeast' }, 'region "ap-southeast"'], [{ something_new: 1 }, 'something_new'],
    ];
    for (const [input, param] of cases) {
      const e = refusal(input);
      expect({ param, code: e?.code, got: e?.param, status: e?.status }).toEqual({ param, code: 'unsupported_parameter', got: param, status: 400 });
    }
    expect(refusal({ name: 'has space' })!.param).toBe('name');
    expect(refusal({ start_url: 'file:///etc/passwd' })!.param).toBe('start_url');
    expect(refusal({ tags: { 'pt.compat.vendor': 'x' } })!.param).toBe('tags');
  });
});

describe('reads', () => {
  test('a browser as Kernel\'s session', () => {
    const out = browserOf(browser({ name: 'bot', headful: true, metadata: { team: 'a', [BOOK.vendor]: 'kernel', [BOOK.timeout]: '600', [BOOK.stealth]: 'true' } }), { cdp: 'wss://cdp', live: 'https://live' });
    expect(out).toMatchObject({
      session_id: 'brw_1', cdp_ws_url: 'wss://cdp', webdriver_ws_url: '', headless: false, memory: '2GiB', region: 'eu-west', stealth: true,
      timeout_seconds: 600, captcha_solver: { enabled: false }, browser_live_view_url: 'https://live', name: 'bot', tags: { team: 'a' },
      proxy: { mode: 'direct' },
    });
    expect(out.deleted_at).toBeUndefined();
    expect(browserOf(browser({ status: 'deleted' }), { cdp: '' })).toMatchObject({ deleted_at: '2026-12-04T10:05:00.000Z', cdp_ws_url: '' });
    expect(browserOf(browser({ region: 'us-east', proxy: { type: 'managed', server: null, authenticated: false, exit_ip: null, country: null, timezone: null, locale: null } }), { cdp: '' }))
      .toMatchObject({ region: 'us-east', proxy: { mode: 'default' } });
  });

  test('a profile the browser loads, and whether it saves back', () => {
    const b = browser({ metadata: { [BOOK.vendor]: 'kernel', [BOOK.profile]: 'bpf_9', [BOOK.persist]: 'release' } });
    expect(browserOf(b, { cdp: '' })).toMatchObject({ profile: { id: 'bpf_9' }, profile_save_changes: true });
  });

  test('list statuses: active lists; deleted and all are refused upstream', () => {
    expect(listedStatuses(undefined)!.has('paused')).toBe(true);
    expect(listedStatuses('deleted')).toBeNull();
    expect(() => listedStatuses('nope')).toThrow('status must be one of active, deleted, all');
  });

  test('profile names as Kernel takes them', () => {
    expect(profileName('a.b_c-1')).toBe('a.b_c-1');
    expect(() => profileName('x'.repeat(65))).toThrow('1-64');
  });

  test('errors: Kernel\'s ErrorModel, naming an unsupported field in unsupported_fields', () => {
    expect(envelope(new BrowserCompatError(400, 'gpu is not supported on Platinum: x', { code: 'unsupported_parameter', param: 'gpu' })))
      .toEqual({ code: 'unsupported_parameter', message: 'gpu is not supported on Platinum: x', unsupported_fields: ['gpu'] });
    expect(envelope(new BrowserCompatError(404, 'browser not found'))).toEqual({ code: 'not_found', message: 'browser not found' });
  });
});
