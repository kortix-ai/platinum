// Anchor ⇄ Platinum mapping: every field the create maps, every one it refuses (by name, with
// why), the defaults it keeps, and the reads. No I/O.

import { describe, expect, test } from 'bun:test';
import { BrowserCompatError } from '../core/errors';
import { BOOK, IDLE_BACKSTOP_MIN, PROFILE_BOOK } from '../core/mapping';
import type { NativeBrowser } from '../core/types';
import { createBody, envelope, listRowOf, profileOf, sessionOf, statusOf, tagsOfBrowser } from './map';

const refusal = (input: Record<string, unknown>) => {
  try { createBody(input); return null; } catch (e) { return e as BrowserCompatError; }
};

const browser = (over: Partial<NativeBrowser> = {}): NativeBrowser => ({
  id: 'brw_1', name: null, status: 'running', sandbox_id: 'sbx_1', headful: false, region: 'eu-west', idle_timeout_minutes: 5,
  max_duration_minutes: 20, on_expire: 'delete', expires_at: null, proxy: null,
  metadata: { [BOOK.vendor]: 'anchor', [BOOK.timeout]: '20', [BOOK.idleEnd]: '5', [BOOK.tags]: '["a","b"]' }, last_error: null,
  created_at: '2026-12-04T10:00:00.000Z', updated_at: '2026-12-04T10:30:00.000Z', started_in_ms: 1000, ...over,
});

describe('createBody', () => {
  test('an empty create: Anchor\'s 20-minute limit and 5 idle minutes that end it (the native pause a backstop), recording where served', () => {
    expect(createBody({})).toEqual({
      body: {
        idle_timeout_minutes: 5 + IDLE_BACKSTOP_MIN, max_duration_minutes: 20, on_expire: 'delete', record: true,
        metadata: { [BOOK.vendor]: 'anchor', [BOOK.timeout]: '20', [BOOK.idleEnd]: '5' },
      },
      maxDurationS: 1200, soft: ['record'], profile: undefined, initialUrl: undefined,
    });
  });

  test('every mapped field', () => {
    const k = createBody({
      session: {
        initial_url: 'https://example.com/', tags: ['x', 'y'], recording: { active: false }, timeout: { max_duration: 60, idle_timeout: -1 },
        proxy: { active: true, type: 'anchor_proxy', country_code: 'de' }, live_view: { read_only: true, one_time_url: false },
        scoped_access: { active: false }, x402: false, domain_allowlist: [],
      },
      browser: {
        profile: { name: 'login', persist: true }, headless: { active: false }, viewport: { width: 1280, height: 720 },
        captcha_solver: { active: true }, web_bot_auth: { active: true }, extra_stealth: { active: true }, adblock: { active: false },
        popup_blocker: { active: false }, pdf_viewer: { active: true }, keep_http_cache: { active: true }, tracing: { active: false, sources: true },
        extensions: [], fullscreen: { active: false },
      },
      integrations: [], identities: [], identity_skip_validation: true,
    });
    expect(k).toEqual({
      body: {
        idle_timeout_minutes: 0, max_duration_minutes: 60, on_expire: 'delete', proxy: { type: 'managed', country: 'DE' }, headful: true,
        viewport: { width: 1280, height: 720 }, solve_captchas: true, web_bot_auth: true,
        metadata: { [BOOK.vendor]: 'anchor', [BOOK.timeout]: '60', [BOOK.tags]: '["x","y"]', [BOOK.interactive]: 'false', [BOOK.viewport]: '1280x720' },
      },
      maxDurationS: 3600, soft: [], profile: { name: 'login', persist: true }, initialUrl: 'https://example.com/',
    });
  });

  test('timeouts: -1 is no limit; proxies: custom, inactive, or Anchor\'s us default', () => {
    const none = createBody({ session: { timeout: { max_duration: -1 } } });
    expect([none.body.max_duration_minutes, none.body.on_expire, none.maxDurationS]).toEqual([undefined, undefined, null]);
    expect(createBody({ session: { proxy: { type: 'custom', server: 'http://p:1', username: 'u', password: 'p', active: true } } }).body.proxy)
      .toEqual({ type: 'custom', server: 'http://p:1', username: 'u', password: 'p' });
    expect(createBody({ session: { proxy: { active: false, type: 'anchor_proxy' } } }).body.proxy).toBeUndefined();
    expect(createBody({ session: { proxy: { active: true } } }).body.proxy).toEqual({ type: 'managed', country: 'US' });
    expect(refusal({ session: { timeout: { idle_timeout: 0 } } })!.param).toBe('session.timeout.idle_timeout');
  });

  test('refused by name, with why', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ browser: { adblock: { active: true } } }, 'browser.adblock.active'], [{ browser: { popup_blocker: { active: true } } }, 'browser.popup_blocker.active'],
      [{ browser: { fullscreen: { active: true } } }, 'browser.fullscreen.active'], [{ browser: { p2p_download: { active: true } } }, 'browser.p2p_download.active'],
      [{ browser: { disable_web_security: { active: true } } }, 'browser.disable_web_security.active'],
      [{ browser: { force_popups_as_tabs: { active: true } } }, 'browser.force_popups_as_tabs.active'],
      [{ browser: { disable_dialogs: { active: true } } }, 'browser.disable_dialogs.active'],
      [{ browser: { sensitive_data_mask: { active: true, custom_selectors: ['.x'] } } }, 'browser.sensitive_data_mask.active'],
      [{ browser: { drop_unrestorable_crypto_keys: { active: true } } }, 'browser.drop_unrestorable_crypto_keys.active'],
      [{ browser: { pdf_viewer: { active: false } } }, 'browser.pdf_viewer.active'], [{ browser: { keep_http_cache: { active: false } } }, 'browser.keep_http_cache.active'],
      [{ browser: { tracing: { active: true } } }, 'browser.tracing.active'], [{ browser: { tracing: { snapshots: true } } }, 'browser.tracing.snapshots'],
      [{ browser: { extensions: ['e'] } }, 'browser.extensions'], [{ browser: { volume: { id: 'v' } } }, 'browser.volume'],
      [{ session: { scoped_access: { active: true } } }, 'session.scoped_access'], [{ session: { x402: true } }, 'session.x402'],
      [{ session: { domain_allowlist: ['a.com'] } }, 'session.domain_allowlist'], [{ session: { live_view: { one_time_url: true } } }, 'session.live_view.one_time_url'],
      [{ session: { proxy: { active: true, region: 'ca' } } }, 'session.proxy.region'], [{ session: { proxy: { active: true, city: 'la' } } }, 'session.proxy.city'],
      [{ integrations: [{ id: 'i' }] }, 'integrations'], [{ identities: [{ id: 'i' }] }, 'identities'],
      [{ session: { newThing: 1 } }, 'session.newThing'], [{ browser: { newThing: 1 } }, 'browser.newThing'], [{ newThing: 1 }, 'newThing'],
    ];
    for (const [input, param] of cases) {
      const e = refusal(input);
      expect({ param, code: e?.code, got: e?.param }).toEqual({ param, code: 'unsupported_parameter', got: param });
    }
    expect(refusal({ session: { tags: ['t'.repeat(600)] } })!.param).toBe('session.tags');
    expect(refusal({ session: { initial_url: 'javascript:alert(1)' } })!.param).toBe('session.initial_url');
  });
});

describe('reads', () => {
  test('statuses in Anchor\'s words', () => {
    expect(['running', 'paused', 'deleted', 'failed', 'starting'].map((s) => statusOf({ status: s as NativeBrowser['status'] })))
      .toEqual(['running', 'idle', 'completed', 'failed', 'running']);
  });

  test('a session, its list row and its tags', () => {
    const b = browser();
    expect(tagsOfBrowser(b)).toEqual(['a', 'b']);
    expect(sessionOf(b, 'org_1', { cdp_url: 'wss://cdp', live_view_url: 'https://live' })).toMatchObject({
      session_id: 'brw_1', team_id: 'org_1', status: 'running', tags: ['a', 'b'], cdp_url: 'wss://cdp', live_view_url: 'https://live',
      configuration: { session: { timeout: { max_duration: 20, idle_timeout: 5 }, live_view: { read_only: false } }, browser: { headless: { active: true } } },
    });
    expect(listRowOf(b)).toMatchObject({ id: 'brw_1', status: 'running', tags: ['a', 'b'], headless: true, used_credits: 'N/A', proxy_type: null });
  });

  test('profiles by name, with Anchor\'s description and the session it is saved from', () => {
    const p = { id: 'bpf_1', name: 'login', metadata: { [PROFILE_BOOK.description]: 'd', [PROFILE_BOOK.saveFrom]: 'brw_1' }, saved_at: 't2', created_at: 't0', updated_at: 't1' };
    expect(profileOf(p)).toEqual({ name: 'login', description: 'd', source: 'session', session_id: 'brw_1', status: 'ready', created_at: 't0' });
    expect(profileOf({ ...p, metadata: {}, saved_at: null })).toEqual({ name: 'login', description: '', source: 'session', status: 'pending', created_at: 't0' });
  });

  test('errors: Anchor\'s {error: {code, message}}, the field and reason beside them', () => {
    expect(envelope(new BrowserCompatError(400, 'm', { code: 'unsupported_parameter', param: 'browser.adblock.active' })))
      .toEqual({ error: { code: 400, message: 'm', type: 'unsupported_parameter', param: 'browser.adblock.active' } });
  });
});
