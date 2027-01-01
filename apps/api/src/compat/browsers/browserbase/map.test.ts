// Browserbase ⇄ Platinum mapping: every field the create maps, every one it refuses (by name,
// with why), and every read. No I/O.

import { describe, expect, test } from 'bun:test';
import { BrowserCompatError } from '../core/errors';
import { BOOK } from '../core/mapping';
import type { NativeBrowser } from '../core/types';
import { contextCreatedOf, contextName, contextOf, createBody, envelope, nativeStatusesFor, parseQuery, sessionOf, statusOf } from './map';

const refusal = (input: Record<string, unknown>) => {
  try { createBody(input); return null; } catch (e) { return e as BrowserCompatError; }
};

describe('createBody', () => {
  test('an empty create: Browserbase\'s defaults as a native create', () => {
    expect(createBody({})).toEqual({
      body: {
        idle_timeout_minutes: 0, on_expire: 'delete', max_duration_minutes: 5,
        metadata: { [BOOK.vendor]: 'browserbase', [BOOK.timeout]: '300' },
      },
      timeoutS: 300,
    });
  });

  test('every mapped field', () => {
    const { body, timeoutS } = createBody({
      projectId: 'proj_ignored', keepAlive: true, timeout: 7200, region: 'us-west-2',
      proxies: [{ type: 'external', server: 'http://p.example:3128', username: 'u', password: 'pw' }],
      userMetadata: { team: 'growth' },
      browserSettings: {
        context: { id: 'bpf_1', persist: true }, viewport: { width: 1366, height: 768 }, os: 'mac',
        solveCaptchas: true, recordSession: true, verified: true, advancedStealth: true,
        blockAds: false, logSession: false, ignoreCertificateErrors: false, size: 'regular', allowedDomains: [],
      },
      labels: [], proxySettings: { caCertificates: [] },
    });
    expect(timeoutS).toBe(7200);
    expect(body).toEqual({
      idle_timeout_minutes: 0, on_expire: 'delete', max_duration_minutes: 120, region: 'us-east',
      proxy: { type: 'custom', server: 'http://p.example:3128', username: 'u', password: 'pw' },
      web_bot_auth: true, solve_captchas: true, record: true, viewport: { width: 1366, height: 768 },
      fingerprint: { platform: 'mac' }, profile_id: 'bpf_1', persist: true,
      metadata: {
        team: 'growth', [BOOK.vendor]: 'browserbase', [BOOK.timeout]: '7200', [BOOK.keepAlive]: 'true',
        [BOOK.profile]: 'bpf_1', [BOOK.viewport]: '1366x768',
      },
    });
  });

  test('proxies: true, the managed network by country, none, or off', () => {
    expect(createBody({ proxies: true }).body.proxy).toEqual({ type: 'managed' });
    expect(createBody({ proxies: [{ type: 'browserbase' }] }).body.proxy).toEqual({ type: 'managed' });
    expect(createBody({ proxies: [{ type: 'browserbase', geolocation: { country: 'fr' } }] }).body.proxy).toEqual({ type: 'managed', country: 'FR' });
    expect(createBody({ proxies: [{ type: 'none' }] }).body.proxy).toBeUndefined();
    expect(createBody({ proxies: false }).body.proxy).toBeUndefined();
    expect(createBody({ proxies: [] }).body.proxy).toBeUndefined();
  });

  test('the legacy fingerprint object', () => {
    expect(createBody({ browserSettings: { fingerprint: { browsers: ['chrome'], devices: ['desktop'], operatingSystems: ['windows', 'linux'], locales: ['de-DE'] } } }).body.fingerprint)
      .toEqual({ platform: 'windows', locale: 'de-DE' });
    // os wins over the fingerprint's operating systems.
    expect(createBody({ browserSettings: { os: 'linux', fingerprint: { operatingSystems: ['macos'] } } }).body.fingerprint).toEqual({ platform: 'linux' });
  });

  test('userMetadata: flat strings are metadata; anything else is kept whole and its string leaves filterable', () => {
    expect(createBody({ userMetadata: { a: 'x', b: 'y' } }).body.metadata).toMatchObject({ a: 'x', b: 'y' });
    const nested = { run: { id: 'r-1', n: 2 }, ok: true, env: 'ci' };
    const m = createBody({ userMetadata: nested }).body.metadata!;
    expect(m).toMatchObject({ 'run.id': 'r-1', env: 'ci', [BOOK.userMetadata]: JSON.stringify(nested) });
    expect(m.ok).toBeUndefined();
    expect(refusal({ userMetadata: { big: 'x'.repeat(600) } })!.message).toBe('userMetadata must be at most 512 characters of JSON');
    expect(refusal({ userMetadata: { 'pt.compat.vendor': 'steel' } })!.message).toContain('reserved');
    expect(refusal({ userMetadata: { 'has space': 'v' } })!.message).toContain('is not allowed');
  });

  const refused: [string, Record<string, unknown>, string][] = [
    ['extensionId', { extensionId: 'e' }, 'extensionId is not supported on Platinum: browser extensions are not served'],
    ['labels', { labels: ['a'] }, 'labels is not supported on Platinum: session labels are not served; tag sessions with userMetadata, which GET /v1/sessions?q= filters on'],
    ['proxySettings.caCertificates', { proxySettings: { caCertificates: ['c'] } }, 'proxySettings.caCertificates is not supported on Platinum: custom CA certificates are not served'],
    ['proxies (2)', { proxies: [{ type: 'none' }, { type: 'browserbase' }] }, 'proxies is not supported on Platinum: one proxy per session: routing different domains through different proxies is not served'],
    ['proxies[0].domainPattern', { proxies: [{ type: 'browserbase', domainPattern: '.*' }] }, 'proxies[0].domainPattern is not supported on Platinum: a proxy applies to every request of the session'],
    ['proxies[0].proxyId', { proxies: [{ type: 'browserbase', proxyId: 'p' }] }, 'proxies[0].proxyId is not supported on Platinum: static proxies are not served; give geolocation.country'],
    ['geolocation.city', { proxies: [{ type: 'browserbase', geolocation: { country: 'US', city: 'Austin' } }] }, 'proxies[0].geolocation.city is not supported on Platinum: the managed proxy targets a country, not a city'],
    ['geolocation.state', { proxies: [{ type: 'browserbase', geolocation: { country: 'US', state: 'TX' } }] }, 'proxies[0].geolocation.state is not supported on Platinum: the managed proxy targets a country, not a state'],
    ['region', { region: 'ap-southeast-1' }, 'region "ap-southeast-1" is not supported on Platinum: Platinum has no region there; regions near what this vendor offers: us-east, eu-west'],
    ['browserSettings.extensionId', { browserSettings: { extensionId: 'e' } }, 'browserSettings.extensionId is not supported on Platinum: browser extensions are not served'],
    ['allowedDomains', { browserSettings: { allowedDomains: ['a.com'] } }, 'browserSettings.allowedDomains is not supported on Platinum: a navigation allowlist is not served'],
    ['captchaImageSelector', { browserSettings: { captchaImageSelector: '#i' } }, 'browserSettings.captchaImageSelector is not supported on Platinum: custom CAPTCHA solving is not served'],
    ['captchaInputSelector', { browserSettings: { captchaInputSelector: '#i' } }, 'browserSettings.captchaInputSelector is not supported on Platinum: custom CAPTCHA solving is not served'],
    ['ignoreCertificateErrors', { browserSettings: { ignoreCertificateErrors: true } }, 'browserSettings.ignoreCertificateErrors is not supported on Platinum: certificate errors are never ignored'],
    ['riskPolicyId', { browserSettings: { riskPolicyId: 'r' } }, 'browserSettings.riskPolicyId is not supported on Platinum: navigation policies are not served'],
    ['size', { browserSettings: { size: 'xlarge' } }, 'browserSettings.size is not supported on Platinum: one browser size is served ("regular")'],
    ['blockAds', { browserSettings: { blockAds: true } }, 'browserSettings.blockAds is not supported on Platinum: ad blocking is not served'],
    ['logSession', { browserSettings: { logSession: true } }, 'browserSettings.logSession is not supported on Platinum: session logs are not kept; the audit log records each session\'s lifecycle'],
    ['os mobile', { browserSettings: { os: 'mobile' } }, 'browserSettings.os is not supported on Platinum: "mobile" is not served; one of windows, mac, linux'],
    ['fingerprint.browsers', { browserSettings: { fingerprint: { browsers: ['firefox'] } } }, 'browserSettings.fingerprint.browsers is not supported on Platinum: every Platinum browser is Chromium; only "chrome" is served'],
    ['fingerprint.devices', { browserSettings: { fingerprint: { devices: ['mobile'] } } }, 'browserSettings.fingerprint.devices is not supported on Platinum: only desktop fingerprints are served'],
    ['fingerprint.operatingSystems', { browserSettings: { fingerprint: { operatingSystems: ['ios'] } } }, 'browserSettings.fingerprint.operatingSystems is not supported on Platinum: "ios" is not served; one of windows, macos, linux'],
    ['fingerprint.screen', { browserSettings: { fingerprint: { screen: { maxWidth: 1 } } } }, 'browserSettings.fingerprint.screen is not supported on Platinum: the screen is drawn with the fingerprint; set browserSettings.viewport for the page size'],
    ['fingerprint.httpVersion', { browserSettings: { fingerprint: { httpVersion: 2 } } }, 'browserSettings.fingerprint.httpVersion is not supported on Platinum: the HTTP version is Chromium\'s own'],
    ['an unknown top-level field', { futureField: 1 }, 'futureField is not supported on Platinum: it is not part of the Browserbase API that Platinum serves'],
    ['an unknown setting', { browserSettings: { futureSetting: 1 } }, 'browserSettings.futureSetting is not supported on Platinum: it is not part of the Browserbase API that Platinum serves'],
  ];
  for (const [what, input, message] of refused) {
    test(`refused: ${what}`, () => {
      const e = refusal(input)!;
      expect(e).toBeInstanceOf(BrowserCompatError);
      expect([e.status, e.code, e.message]).toEqual([400, 'unsupported_parameter', message]);
    });
  }

  test('malformed values are 400 bad_request', () => {
    for (const input of [
      { timeout: 'long' }, { keepAlive: 'yes' }, { proxies: 'all' }, { proxies: [{ type: 'other' }] },
      { browserSettings: { context: {} } }, { browserSettings: { viewport: { width: 'w' } } }, { labels: 'a' },
      { browserSettings: { os: 'beos' } }, { userMetadata: [] },
    ]) {
      const e = refusal(input)!;
      expect({ input, status: e?.status, code: e?.code }).toEqual({ input, status: 400, code: 'bad_request' });
    }
  });
});

const browser = (over: Partial<NativeBrowser> = {}): NativeBrowser => ({
  id: 'brw_1', name: null, status: 'running', sandbox_id: 'sbx_1', headful: false, region: 'eu-west',
  idle_timeout_minutes: 0, max_duration_minutes: 5, on_expire: 'delete', expires_at: '2026-12-04T10:05:01.000Z', proxy: null,
  metadata: { [BOOK.vendor]: 'browserbase', [BOOK.timeout]: '300', env: 'ci' }, last_error: null,
  created_at: '2026-12-04T10:00:00.000Z', updated_at: '2026-12-04T10:00:01.000Z', started_in_ms: 1000, ...over,
});

describe('reads', () => {
  test('a running browser as a Session', () => {
    expect(sessionOf(browser(), 'org_1')).toEqual({
      id: 'brw_1', createdAt: '2026-12-04T10:00:00.000Z', updatedAt: '2026-12-04T10:00:01.000Z', projectId: 'org_1',
      startedAt: '2026-12-04T10:00:01.000Z', expiresAt: '2026-12-04T10:05:01.000Z', status: 'RUNNING', proxyBytes: 0,
      keepAlive: false, region: 'eu-central-1', userMetadata: { env: 'ci' }, size: 'regular',
    });
  });

  test('ended, timed out, failed, starting; proxy bytes; context; the kept userMetadata', () => {
    const done = sessionOf(browser({ status: 'deleted', expires_at: null, updated_at: '2026-12-04T10:03:00.000Z' }), 'o');
    expect([done.status, done.endedAt, done.expiresAt]).toEqual(['COMPLETED', '2026-12-04T10:03:00.000Z', '2026-12-04T10:05:01.000Z']);
    expect(statusOf({ status: 'deleted', last_error: 'deleted at its max_duration_minutes (on_expire "delete")' })).toBe('TIMED_OUT');
    expect(statusOf({ status: 'failed', last_error: 'x' })).toBe('ERROR');
    expect(statusOf({ status: 'starting', last_error: null })).toBe('PENDING');
    expect(statusOf({ status: 'paused', last_error: null })).toBe('RUNNING');
    const managed = sessionOf(browser({ proxy: { type: 'managed', server: null, authenticated: false, exit_ip: null, country: 'US', timezone: null, locale: null }, usage: { residential_bytes: 1234, egress_bytes: 99 } }), 'o');
    expect(managed.proxyBytes).toBe(1234);
    const kept = sessionOf(browser({ metadata: { [BOOK.userMetadata]: '{"run":{"id":"r"}}', 'run.id': 'r', [BOOK.profile]: 'bpf_9', [BOOK.keepAlive]: 'true' } }), 'o');
    expect([kept.userMetadata, kept.contextId, kept.keepAlive]).toEqual([{ run: { id: 'r' } }, 'bpf_9', true]);
    expect(sessionOf(browser({ region: 'us-east' }), 'o').region).toBe('us-east-1');
  });

  test('list filters: which native statuses, and which cannot be listed', () => {
    expect([...nativeStatusesFor('PENDING')!]).toEqual(['starting']);
    expect(nativeStatusesFor('RUNNING')!.has('paused')).toBe(true);
    expect(nativeStatusesFor('COMPLETED')).toBeNull();
    expect(nativeStatusesFor('TIMED_OUT')).toBeNull();
    expect(() => nativeStatusesFor('DONE')).toThrow('status must be one of');
  });

  test('q: Browserbase\'s user_metadata query as a metadata filter', () => {
    expect(parseQuery("user_metadata['env']:'staging'")).toEqual({ env: 'staging' });
    expect(parseQuery("user_metadata['run']['id']:'run-abc-123'")).toEqual({ 'run.id': 'run-abc-123' });
    expect(parseQuery("  user_metadata[ 'a' ] : 'it\\'s'  ")).toEqual({ a: "it's" });
    for (const q of ["env:'x'", "user_metadata['a']:x", "user_metadata['a']:'x' AND user_metadata['b']:'y'"]) {
      expect(() => parseQuery(q)).toThrow("only user_metadata['field']:'value' queries are served");
    }
  });

  test('contexts', () => {
    const p = { id: 'bpf_1', name: 'ctx', metadata: {}, saved_at: null, created_at: 'c', updated_at: 'u' };
    expect(contextCreatedOf(p)).toEqual({ id: 'bpf_1', cipherAlgorithm: 'AES-256-CBC', initializationVectorSize: 16, publicKey: '', uploadUrl: '' });
    expect(contextOf(p, 'org_1')).toEqual({ id: 'bpf_1', createdAt: 'c', updatedAt: 'u', projectId: 'org_1', name: 'ctx' });
    expect(contextName('  spaced  ', () => 'gen')).toBe('spaced');
    expect(contextName(undefined, () => 'gen')).toBe('gen');
    expect(contextName('   ', () => 'gen')).toBe('gen');
    expect(() => contextName('x'.repeat(65), () => 'g')).toThrow('at most 64 characters');
  });

  test('the error envelope', () => {
    expect(envelope(new BrowserCompatError(404, 'browser not found', { code: 'not_found' })))
      .toEqual({ statusCode: 404, error: 'Not Found', message: 'browser not found', code: 'not_found' });
  });
});
