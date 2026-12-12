// Hyperbrowser ⇄ Platinum mapping: every field the create maps, every one it refuses (by name,
// with why), and the reads. No I/O.

import { describe, expect, test } from 'bun:test';
import { BrowserCompatError } from '../core/errors';
import { BOOK, PROFILE_BOOK } from '../core/mapping';
import type { NativeBrowser } from '../core/types';
import { createBody, envelope, listedStatuses, profileName, profileOf, sessionOf, statusOf } from './map';

const refusal = (input: Record<string, unknown>) => {
  try { createBody(input); return null; } catch (e) { return e as BrowserCompatError; }
};

const browser = (over: Partial<NativeBrowser> = {}): NativeBrowser => ({
  id: 'brw_1', name: null, status: 'running', sandbox_id: 'sbx_1', headful: false, region: 'eu-west', idle_timeout_minutes: 0,
  max_duration_minutes: 30, on_expire: 'delete', expires_at: null, proxy: null,
  metadata: { [BOOK.vendor]: 'hyperbrowser', [BOOK.timeout]: '30' }, last_error: null,
  created_at: '2026-12-04T10:00:00.000Z', updated_at: '2026-12-04T10:30:00.000Z', started_in_ms: 1000, ...over,
});

describe('createBody', () => {
  test('an empty create: a 30-minute session, deleted at its end', () => {
    expect(createBody({})).toEqual({
      body: { idle_timeout_minutes: 0, on_expire: 'delete', max_duration_minutes: 30, metadata: { [BOOK.vendor]: 'hyperbrowser', [BOOK.timeout]: '30' } },
      timeoutMin: 30, liveTtlS: undefined,
    });
  });

  test('every mapped field', () => {
    const k = createBody({
      useProxy: true, proxyCountry: 'GB', operatingSystems: ['macos', 'windows'], device: ['desktop'], platform: ['chrome'], locales: ['en'],
      screen: { width: 1440, height: 900 }, solveCaptchas: true, enableVideoWebRecording: true, timeoutMinutes: 120, region: 'europe-west',
      viewOnlyLiveView: true, liveViewTtlSeconds: 900, profile: { id: 'bpf_1', persistChanges: true }, webBotAuth: true, useStealth: true,
      adblock: false, acceptCookies: false, enableWebglFingerprinting: true, extensionIds: [], urlBlocklist: [],
    });
    expect(k).toEqual({
      body: {
        idle_timeout_minutes: 0, on_expire: 'delete', max_duration_minutes: 120, region: 'eu-west', proxy: { type: 'managed', country: 'GB' },
        fingerprint: { platform: 'mac', locale: 'en' }, viewport: { width: 1440, height: 900 }, solve_captchas: true, record: true,
        web_bot_auth: true, profile_id: 'bpf_1', persist: true,
        metadata: {
          [BOOK.vendor]: 'hyperbrowser', [BOOK.timeout]: '120', [BOOK.profile]: 'bpf_1', [BOOK.interactive]: 'false',
          [BOOK.viewport]: '1440x900', [BOOK.liveTtl]: '900',
        },
      },
      timeoutMin: 120, liveTtlS: 900,
    });
  });

  test('proxies: a server of its own (scheme added when left out), or none without useProxy', () => {
    expect(createBody({ proxyServer: 'proxy.example:8080', proxyServerUsername: 'u', proxyServerPassword: 'p' }).body.proxy)
      .toEqual({ type: 'custom', server: 'http://proxy.example:8080', username: 'u', password: 'p' });
    expect(createBody({ useProxy: false }).body.proxy).toBeUndefined();
    expect(refusal({ proxyCountry: 'US' })!.param).toBe('proxyCountry');
  });

  test('refused by name, with why', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ adblock: true }, 'adblock'], [{ trackers: true }, 'trackers'], [{ annoyances: true }, 'annoyances'], [{ useUltraStealth: true }, 'useUltraStealth'],
      [{ enableWebMcp: true }, 'enableWebMcp'], [{ enableWebRecording: true }, 'enableWebRecording'], [{ enableLogCapture: true }, 'enableLogCapture'],
      [{ acceptCookies: true }, 'acceptCookies'], [{ saveDownloads: true }, 'saveDownloads'], [{ allowInternetAccess: false }, 'allowInternetAccess'],
      [{ allowOut: ['a.com'] }, 'allowOut'], [{ denyOut: ['b.com'] }, 'denyOut'], [{ extensionIds: ['e'] }, 'extensionIds'],
      [{ staticIpId: 'ip' }, 'staticIpId'], [{ urlBlocklist: ['x'] }, 'urlBlocklist'], [{ browserArgs: ['--x'] }, 'browserArgs'],
      [{ imageCaptchaParams: [{ imageSelector: 'a', inputSelector: 'b' }] }, 'imageCaptchaParams'], [{ solverType: 'visual' }, 'solverType'],
      [{ browserMemorySize: 'large' }, 'browserMemorySize'], [{ startFromSnapshot: { snapshotId: 's' } }, 'startFromSnapshot'],
      [{ credentials: ['secret'] }, 'credentials'], [{ useProxy: true, proxyState: 'CA' }, 'proxyState'], [{ useProxy: true, proxyCity: 'la' }, 'proxyCity'],
      [{ useProxy: true, proxyRoutes: [{ match: '*', proxy: 'direct' }] }, 'proxyRoutes'], [{ operatingSystems: ['ios'] }, 'operatingSystems'],
      [{ device: ['mobile'] }, 'device'], [{ platform: ['firefox'] }, 'platform'], [{ webBotAuth: { onlyDomains: ['a.com'] } }, 'webBotAuth.onlyDomains'],
      [{ profile: { id: 'bpf_1', persistNetworkCache: true } }, 'profile.persistNetworkCache'], [{ region: 'asia-south' }, 'region "asia-south"'],
      [{ disablePasswordManager: true }, 'disablePasswordManager'], [{ somethingNew: 1 }, 'somethingNew'],
    ];
    for (const [input, param] of cases) {
      const e = refusal(input);
      expect({ param, code: e?.code, got: e?.param }).toEqual({ param, code: 'unsupported_parameter', got: param });
    }
  });
});

describe('reads', () => {
  test('a browser as a Hyperbrowser session: active, closed, error', () => {
    expect([statusOf(browser()), statusOf(browser({ status: 'paused' })), statusOf(browser({ status: 'deleted' })), statusOf(browser({ status: 'failed' }))])
      .toEqual(['active', 'active', 'closed', 'error']);
    const s = sessionOf(browser({ metadata: { [BOOK.vendor]: 'hyperbrowser', [BOOK.interactive]: 'false' } }), 'org_1', { wsEndpoint: 'wss://cdp', liveUrl: 'https://live.example/x' });
    expect(s).toMatchObject({
      id: 'brw_1', teamId: 'org_1', status: 'active', startTime: Date.parse('2026-12-04T10:00:01.000Z'), sessionUrl: 'https://live.example/x',
      wsEndpoint: 'wss://cdp', liveUrl: 'https://live.example/x', liveDomain: 'live.example', token: '', creditsUsed: null,
      launchState: { useStealth: true, useProxy: false, viewOnlyLiveView: true },
    });
    expect('wsEndpoint' in sessionOf(browser(), 'org_1')).toBe(false);
    expect(sessionOf(browser({ status: 'deleted' }), 'org_1')).toMatchObject({ status: 'closed', endTime: Date.parse('2026-12-04T10:30:00.000Z') });
  });

  test('list statuses: closed sessions are not listed', () => {
    expect(listedStatuses(undefined)!.has('failed')).toBe(true);
    expect(listedStatuses('active')!.has('failed')).toBe(false);
    expect(listedStatuses('closed')).toBeNull();
    expect(() => listedStatuses('done')).toThrow('status must be one of');
  });

  test('profiles: the Hyperbrowser name lives in the profile\'s metadata', () => {
    const p = { id: 'bpf_1', name: 'hyperbrowser-profile-x', metadata: { [PROFILE_BOOK.name]: 'Login' }, saved_at: null, created_at: 't0', updated_at: 't1' };
    expect(profileOf(p, 'org_1')).toEqual({ id: 'bpf_1', name: 'Login', teamId: 'org_1', createdAt: 't0', updatedAt: 't1' });
    expect(profileName({ ...p, metadata: {} })).toBe('hyperbrowser-profile-x');
  });

  test('errors: message, the code in Hyperbrowser\'s UPPER_SNAKE, the field, retryable', () => {
    expect(envelope(new BrowserCompatError(400, 'adblock is not supported on Platinum: x', { code: 'unsupported_parameter', param: 'adblock' })))
      .toEqual({ message: 'adblock is not supported on Platinum: x', error: 'Bad Request', code: 'UNSUPPORTED_PARAMETER', param: 'adblock', retryable: false });
    expect(envelope(new BrowserCompatError(503, 'busy', { code: 'busy' })).retryable).toBe(true);
  });
});
