// Steel ⇄ Platinum mapping: every field the create maps, every one it refuses (by name, with
// why), and every read. No I/O.

import { describe, expect, test } from 'bun:test';
import { BrowserCompatError } from '../core/errors';
import { BOOK } from '../core/mapping';
import type { NativeBrowser } from '../core/types';
import { NO_URLS, createBody, envelope, metadataFilter, nativeStatusesFor, releaseReasonOf, sessionOf, statusOf } from './map';

const refusal = (input: Record<string, unknown>) => {
  try { createBody(input); return null; } catch (e) { return e as BrowserCompatError; }
};

describe('createBody', () => {
  test('an empty create: Steel\'s defaults as a native create', () => {
    expect(createBody({})).toEqual({
      body: { idle_timeout_minutes: 0, on_expire: 'delete', max_duration_minutes: 5, metadata: { [BOOK.vendor]: 'steel', [BOOK.timeout]: '300000' } },
      timeoutMs: 300_000,
    });
  });

  test('every mapped field', () => {
    const { body, timeoutMs } = createBody({
      projectId: 'p', namespace: 'default', timeout: 3_600_000, region: 'iad', useProxy: true, headless: false,
      dimensions: { width: 1280, height: 800 }, recording: true, solveCaptcha: true, profileId: 'bpf_1', persistProfile: true,
      metadata: { job: 'x', n: 3, ok: true }, debugConfig: { interactive: false, systemCursor: false },
      stealthConfig: { skipFingerprintInjection: true, autoCaptchaSolving: true, humanizeInteractions: false },
      blockAds: false, concurrency: 1, deviceConfig: { device: 'desktop' }, fullscreen: false, isSelenium: false,
      optimizeBandwidth: { blockImages: false, blockHosts: [] }, extensionIds: [], experimentalFeatures: [], caCertificates: [],
      credentials: { enabled: false },
    });
    expect(timeoutMs).toBe(3_600_000);
    expect(body).toEqual({
      idle_timeout_minutes: 0, on_expire: 'delete', max_duration_minutes: 60, region: 'us-east', proxy: { type: 'managed' },
      headful: true, viewport: { width: 1280, height: 800 }, record: true, fingerprint: false, solve_captchas: true,
      profile_id: 'bpf_1', persist: true,
      metadata: {
        job: 'x', n: '3', ok: 'true', [BOOK.vendor]: 'steel', [BOOK.timeout]: '3600000', [BOOK.profile]: 'bpf_1',
        [BOOK.interactive]: 'false', [BOOK.fingerprint]: 'off', [BOOK.viewport]: '1280x800',
      },
    });
  });

  test('proxies: proxyUrl wins; useProxy true, by country, by server, or off', () => {
    expect(createBody({ proxyUrl: 'socks5://u:p@h:1080', useProxy: true }).body.proxy).toEqual({ type: 'custom', server: 'socks5://u:p@h:1080' });
    expect(createBody({ useProxy: { geolocation: { country: 'jp' } } }).body.proxy).toEqual({ type: 'managed', country: 'JP' });
    expect(createBody({ useProxy: { server: 'http://h:8080' } }).body.proxy).toEqual({ type: 'custom', server: 'http://h:8080' });
    expect(createBody({ useProxy: false }).body.proxy).toBeUndefined();
  });

  test('timeouts: ms rounded up to minutes; the earlier sessionTimeout name too', () => {
    expect(createBody({ timeout: 15_000 }).body.max_duration_minutes).toBe(1);
    expect(createBody({ timeout: 61_000 }).body.max_duration_minutes).toBe(2);
    expect(createBody({ sessionTimeout: 120_000 }).body.max_duration_minutes).toBe(2);
    expect(refusal({ timeout: 8 * 24 * 3600_000 })!.message).toContain('at most 10080 minutes');
  });

  test('headless: omitted and true are a headless browser', () => {
    expect(createBody({}).body.headful).toBeUndefined();
    expect(createBody({ headless: true }).body.headful).toBeUndefined();
  });

  const refused: [string, Record<string, unknown>, string][] = [
    ['blockAds', { blockAds: true }, 'blockAds is not supported on Platinum: ad blocking is not served (send blockAds: false, or leave it out)'],
    ['caCertificates', { caCertificates: ['pem'] }, 'caCertificates is not supported on Platinum: custom CA certificates are not served'],
    ['concurrency', { concurrency: 3 }, 'concurrency is not supported on Platinum: one session per create'],
    ['credentials', { credentials: {} }, 'credentials is not supported on Platinum: stored credentials are not served'],
    ['deviceConfig.device', { deviceConfig: { device: 'mobile' } }, 'deviceConfig.device is not supported on Platinum: only desktop browsers are served'],
    ['experimentalFeatures', { experimentalFeatures: ['x'] }, 'experimentalFeatures is not supported on Platinum: no experimental features are served'],
    ['extensionIds', { extensionIds: ['all_ext'] }, 'extensionIds is not supported on Platinum: browser extensions are not served'],
    ['fullscreen', { fullscreen: true }, 'fullscreen is not supported on Platinum: a fullscreen window is not served'],
    ['inactivityTimeout', { inactivityTimeout: 60_000 }, 'inactivityTimeout is not supported on Platinum: a session is released by its timeout or by release, not after inactivity'],
    ['isSelenium', { isSelenium: true }, 'isSelenium is not supported on Platinum: Selenium is not served; connect over CDP'],
    ['optimizeBandwidth', { optimizeBandwidth: true }, 'optimizeBandwidth is not supported on Platinum: blocking images, media and stylesheets is not served'],
    ['optimizeBandwidth.blockImages', { optimizeBandwidth: { blockImages: true } }, 'optimizeBandwidth.blockImages is not supported on Platinum: blocking requests is not served'],
    ['optimizeBandwidth.blockHosts', { optimizeBandwidth: { blockHosts: ['ads.example'] } }, 'optimizeBandwidth.blockHosts is not supported on Platinum: blocking requests is not served'],
    ['sessionContext', { sessionContext: { cookies: [] } }, 'sessionContext is not supported on Platinum: start from a saved profile instead (profileId; persistProfile saves one)'],
    ['sessionId', { sessionId: 'mine' }, 'sessionId is not supported on Platinum: session ids are Platinum\'s own; put your id in metadata'],
    ['userAgent', { userAgent: 'UA' }, 'userAgent is not supported on Platinum: the user agent follows the browser\'s fingerprint, which matches every other signal the browser gives'],
    ['useProxy fixed', { useProxy: { type: 'fixed', id: 'ip_1' } }, 'useProxy.type is not supported on Platinum: fixed-IP proxies are not served; use geolocation, or proxyUrl for your own'],
    ['useProxy city', { useProxy: { geolocation: { country: 'US', city: 'NEW_YORK' } } }, 'useProxy.geolocation.city is not supported on Platinum: the managed proxy targets a country, not a city'],
    ['humanizeInteractions', { stealthConfig: { humanizeInteractions: true } }, 'stealthConfig.humanizeInteractions is not supported on Platinum: input is sent as the client sends it'],
    ['region', { region: 'sa-east' }, 'region "sa-east" is not supported on Platinum: Platinum has no region there; regions near what this vendor offers: us-east, eu-west'],
    ['an unknown field', { brandNew: true }, 'brandNew is not supported on Platinum: it is not part of the Steel API that Platinum serves'],
    ['an unknown debugConfig field', { debugConfig: { newKnob: 1 } }, 'debugConfig.newKnob is not supported on Platinum: it is not part of the Steel API that Platinum serves'],
  ];
  for (const [what, input, message] of refused) {
    test(`refused: ${what}`, () => {
      const e = refusal(input)!;
      expect(e).toBeInstanceOf(BrowserCompatError);
      expect([e.status, e.code, e.message]).toEqual([400, 'unsupported_parameter', message]);
      expect(e.param).toBeTruthy();
    });
  }

  test('metadata: Steel\'s values as strings; Platinum\'s key and value rules', () => {
    expect(createBody({ metadata: { a: 1.5, b: false } }).body.metadata).toMatchObject({ a: '1.5', b: 'false' });
    expect(refusal({ metadata: { a: { nested: 1 } } })!.message).toContain('must be a string, a finite number or a boolean');
    expect(refusal({ metadata: { a: 'x'.repeat(513) } })!.message).toContain('must be 1-512 characters on Platinum');
    expect(refusal({ metadata: { 'pt.compat.persist': 'x' } })!.message).toContain('reserved');
  });
});

const browser = (over: Partial<NativeBrowser> = {}): NativeBrowser => ({
  id: 'brw_1', name: null, status: 'running', sandbox_id: 'sbx_1', headful: false, region: 'eu-west',
  idle_timeout_minutes: 0, max_duration_minutes: 5, on_expire: 'delete', expires_at: null, proxy: null,
  metadata: { [BOOK.vendor]: 'steel', [BOOK.timeout]: '300000', job: 'x' }, last_error: null,
  created_at: '2026-12-04T10:00:00.000Z', updated_at: '2026-12-04T10:00:01.000Z', started_in_ms: 1000, ...over,
});

describe('reads', () => {
  test('a running browser as a Steel Session', () => {
    const urls = { websocketUrl: 'wss://cdp', debugUrl: 'https://live/c', sessionViewerUrl: 'https://live/v' };
    expect(sessionOf(browser(), urls, Date.parse('2026-12-04T10:00:30.000Z'))).toEqual({
      id: 'brw_1', browserMode: 'stealth', createdAt: '2026-12-04T10:00:00.000Z', creditsUsed: 0, debugUrl: 'https://live/c',
      dimensions: { width: 0, height: 0 }, duration: 30_000, eventCount: 0, optimizeBandwidth: {}, proxyBytesUsed: 0,
      proxySource: null, sessionViewerUrl: 'https://live/v', signals: [], status: 'live', timeout: 300_000, websocketUrl: 'wss://cdp',
      debugConfig: { interactive: true }, deviceConfig: { device: 'desktop' }, fullscreen: false, headless: true, isSelenium: false,
      metadata: { job: 'x' }, persistProfile: false, projectId: null, region: 'eu-west', releaseReason: null, solveCaptcha: false,
    });
  });

  test('released, timed out, failed; dimensions; proxy source; profile', () => {
    const done = sessionOf(browser({ status: 'deleted', updated_at: '2026-12-04T10:02:00.000Z' }), NO_URLS);
    expect([done.status, done.releaseReason, done.duration, done.websocketUrl]).toEqual(['released', 'user_requested', 120_000, '']);
    expect(releaseReasonOf({ status: 'deleted', last_error: 'deleted at its max_duration_minutes (on_expire "delete")' })).toBe('timeout');
    expect(releaseReasonOf({ status: 'failed', last_error: 'boom' })).toBe('startup_failed');
    expect(statusOf({ status: 'paused' })).toBe('live');
    expect(sessionOf(browser({ headful: true }), NO_URLS).dimensions).toEqual({ width: 1920, height: 1080 });
    expect(sessionOf(browser({ viewport: { width: 800, height: 600 } }), NO_URLS).dimensions).toEqual({ width: 800, height: 600 });
    expect(sessionOf(browser({ metadata: { [BOOK.viewport]: '1024x768' } }), NO_URLS).dimensions).toEqual({ width: 1024, height: 768 });
    const custom = sessionOf(browser({ proxy: { type: 'custom', server: 'http://h:1', authenticated: true, exit_ip: null, country: null, timezone: null, locale: null }, usage: { egress_bytes: 42 } }), NO_URLS);
    expect([custom.proxySource, custom.proxyBytesUsed]).toEqual(['external', 42]);
    const prof = sessionOf(browser({ metadata: { [BOOK.profile]: 'bpf_2', [BOOK.persist]: 'release', [BOOK.fingerprint]: 'off' } }), NO_URLS);
    expect([prof.profileId, prof.persistProfile, prof.browserMode]).toEqual(['bpf_2', true, 'standard']);
    expect(sessionOf(browser({ region: 'us-east' }), NO_URLS).region).toBe('us-east');
  });

  test('list filters', () => {
    expect(nativeStatusesFor('live')!.has('starting')).toBe(true);
    expect([...nativeStatusesFor('failed')!]).toEqual(['failed']);
    expect(nativeStatusesFor('released')).toBeNull();
    expect(() => nativeStatusesFor('gone')).toThrow('status must be one of live, released, failed');
    expect(metadataFilter({ 'metadata[env]': ['prod'], limit: ['5'] })).toEqual({ env: 'prod' });
    expect(metadataFilter({ limit: ['5'] })).toBeUndefined();
    expect(() => metadataFilter({ 'metadata[a]': ['1', '2'] })).toThrow('may be given once');
  });

  test('the error envelope (Steel ErrorResponse)', () => {
    expect(envelope(new BrowserCompatError(400, 'userAgent is not supported', { code: 'unsupported_parameter', param: 'userAgent' })))
      .toEqual({ message: 'userAgent is not supported', code: 'unsupported_parameter', error: 'Bad Request', param: 'userAgent', retryable: false });
    expect(envelope(new BrowserCompatError(429, 'slow down', { code: 'rate_limited', retryAfterS: 2.5 })))
      .toEqual({ message: 'slow down', code: 'rate_limited', error: 'Too Many Requests', retryable: true, retryAfterSeconds: 3 });
  });
});
