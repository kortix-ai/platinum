// The residential bytes saver (proxy.ts SAVER_SWITCHES, config.ts browserProxySaver): which
// switches a managed-proxy browser starts with, that they keep the template's own Chromium
// switches in force, and that none of them is one a page can read.
import { afterEach, describe, expect, test } from 'bun:test';
import { CHROMIUM_FLAGS, CHROMIUM_START_URL, HEADFUL_FLAGS } from './image';
import { PLAIN_FLAG, SAVER_SWITCHES, launchFlags, saverFlags } from './proxy';
import { __setConfigValueForTest, browserProxySaver, browserProxySaverAds, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';

const MANAGED = ['--webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic'];
/** What the supervisor runs (image.ts supervisor): the template's flags, the start page, the
 *  fingerprint's, then the launch flags ($x), split on whitespace. Chromium keeps the LAST value
 *  of a switch it sees twice. */
const commandLine = (template: readonly string[], launch: string[]) => [...template, CHROMIUM_START_URL, ...launch];
const lastValue = (argv: string[], name: string) => argv.filter((a) => a.startsWith(`${name}=`)).pop()?.slice(name.length + 1);

describe('launch flags', () => {
  test('a managed proxy with the saver starts with its switches; without it, the same as before', () => {
    expect(launchFlags(null, 'managed')).toEqual(MANAGED);
    expect(launchFlags(null, 'managed', false)).toEqual(MANAGED);
    expect(launchFlags(null, 'managed', true)).toEqual([...MANAGED, ...SAVER_SWITCHES]);
    expect(saverFlags()).toEqual([...SAVER_SWITCHES]);
  });

  test('a custom proxy or no proxy never gets the saver: only the residential exit is billed by the byte', () => {
    expect(launchFlags(null, 'custom', true)).toEqual(launchFlags(null, 'custom'));
    expect(launchFlags(null, null, true)).toEqual([]);
  });

  // Chromium keeps only the last --disable-features. A saver list there replaced the template's
  // whole list (Dev, 2026-12-05: IsolateSandboxedIframes came back), and the template's list is not
  // one list: camouflage wave 3 (#4091) drops ThirdPartyStoragePartitioning from its own. So the
  // saver adds none, and every template keeps exactly its own.
  const CAMO3_LIKE = (flags: readonly string[]) => flags.map((f) => f.startsWith('--disable-features=')
    ? `--disable-features=${f.slice(19).split(',').filter((x) => x !== 'ThirdPartyStoragePartitioning').join(',')}` : f);
  test("the saver adds no --disable-features: every template's own list is the one Chromium keeps, headless and headful", () => {
    expect(saverFlags().some((f) => f.startsWith('--disable-features') || f.startsWith('--enable-features'))).toBe(false);
    for (const flags of [CHROMIUM_FLAGS, HEADFUL_FLAGS, CAMO3_LIKE(CHROMIUM_FLAGS), CAMO3_LIKE(HEADFUL_FLAGS)]) {
      const argv = commandLine(flags, launchFlags(null, 'managed', true));
      expect(lastValue(argv, '--disable-features')).toBe(lastValue([...flags], '--disable-features'));
      expect(lastValue(argv, '--disable-features')).toContain('IsolateSandboxedIframes');
    }
    expect(lastValue(commandLine(CAMO3_LIKE(CHROMIUM_FLAGS), launchFlags(null, 'managed', true)), '--disable-features')).not.toContain('ThirdPartyStoragePartitioning');
  });

  test('every saver flag is one plain shell word the supervisor can split and the launch file accepts', () => {
    // applyLaunch's own check, and no glob character: the supervisor expands $x unquoted.
    for (const f of saverFlags()) {
      expect(f).toMatch(PLAIN_FLAG);
      expect(f).not.toMatch(/[*?[\]]/);
    }
  });
});

describe('what a page can see', () => {
  // The camouflage report (reports/Browser camouflage on Dev 2026-12-04.md, N2/N3 and its
  // follow-up audit) and #4091: switches a page can read. The saver adds none of them.
  const PAGE_VISIBLE = [
    '--disable-popup-blocking', '--disable-ipc-flooding-protection', '--autoplay-policy', '--hide-scrollbars',
    '--disable-back-forward-cache', '--enable-features', '--blink-settings', '--disable-blink-features',
    '--enable-blink-features', '--user-agent', '--lang', '--accept-lang', '--window-size', '--screen-info',
    '--force-device-scale-factor', '--disable-notifications', '--disable-software-rasterizer', '--js-flags',
  ];
  const PAGE_VISIBLE_FEATURES = [
    'ThirdPartyStoragePartitioning', 'LazyFrameLoading', 'PaintHolding', 'HttpsUpgrades', 'AutoExpandDetailsElement',
    'AcceptCHFrame', 'WebMCPTesting',
    // Measured on Dev 2026-12-05: each turns LanguageDetector.availability() from "downloadable" to
    // "unavailable", a value a page reads.
    'OptimizationHints', 'OptimizationGuideOnDeviceModel', 'OptimizationGuideModelDownloading',
  ];

  test('no saver switch is a page-visible switch', () => {
    for (const f of SAVER_SWITCHES) {
      const name = f.split('=')[0]!;
      expect(PAGE_VISIBLE).not.toContain(name);
    }
    // And no feature switch at all (the test above), so none of these can be named.
    for (const f of saverFlags()) for (const v of PAGE_VISIBLE_FEATURES) expect(f).not.toContain(v);
  });

  test('every endpoint the saver names is a closed port on the guest itself: nothing is sent around the exit', () => {
    const urls = SAVER_SWITCHES.flatMap((f) => [...f.matchAll(/https?:\/\/([^/:]+)(?::(\d+))?/g)]);
    expect(urls.length).toBe(SAVER_SWITCHES.length);
    for (const [, host, port] of urls) {
      expect(host).toBe('127.0.0.1');
      expect(port).toBe('9');
    }
  });
});

describe('the flag', () => {
  afterEach(() => {
    __setConfigValueForTest(K.BROWSER_PROXY_SAVER, undefined); __setConfigValueForTest(K.BROWSER_PROXY_SAVER_ADS, undefined);
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  });

  test('off by default; the org override turns it on or off for one org, whatever the flag says', () => {
    expect(browserProxySaver('org_a')).toBe(false);
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { proxySaver: true }, org_b: { proxySaver: false }, org_c: { tier: 'pro' } });
    expect(browserProxySaver('org_a')).toBe(true);
    expect(browserProxySaver('org_b')).toBe(false);
    expect(browserProxySaver('org_c')).toBe(false);
    expect(browserProxySaver('org_d')).toBe(false);
    __setConfigValueForTest(K.BROWSER_PROXY_SAVER, true);
    expect(browserProxySaver('org_a')).toBe(true);
    expect(browserProxySaver('org_b')).toBe(false);
    expect(browserProxySaver('org_d')).toBe(true);
    expect(browserProxySaver(null)).toBe(false);
  });

  test('the override is a boolean and nothing else, and an operator can patch it', () => {
    for (const f of ['proxySaver', 'proxySaverAds']) {
      for (const v of [true, false]) expect(configValidationError(REGISTRY[K.ORG_OVERRIDES]!, { org_a: { [f]: v } })).toBeNull();
      for (const v of [1, 'true', null, {}]) expect(configValidationError(REGISTRY[K.ORG_OVERRIDES]!, { org_a: { [f]: v } })).toContain(`${f} must be a boolean`);
      expect(ORG_OVERRIDE_PATCH_FIELDS.has(f)).toBe(true);
    }
  });

  test('the ad and tracker sub-flag: off by default, and never without the saver', () => {
    expect(REGISTRY[K.BROWSER_PROXY_SAVER_ADS]!.default).toBe(false);
    expect(browserProxySaverAds('org_a')).toBe(false);
    // The sub-flag alone does nothing: the org has no saver.
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { proxySaverAds: true }, org_b: { proxySaver: true }, org_c: { proxySaver: true, proxySaverAds: true }, org_d: { proxySaver: true, proxySaverAds: false } });
    expect(browserProxySaverAds('org_a')).toBe(false);
    expect(browserProxySaverAds('org_b')).toBe(false);
    expect(browserProxySaverAds('org_c')).toBe(true);
    __setConfigValueForTest(K.BROWSER_PROXY_SAVER_ADS, true);
    expect(browserProxySaverAds('org_a')).toBe(false);
    expect(browserProxySaverAds('org_b')).toBe(true);
    expect(browserProxySaverAds('org_d')).toBe(false);
    expect(browserProxySaverAds('org_e')).toBe(false);
    __setConfigValueForTest(K.BROWSER_PROXY_SAVER, true);
    expect(browserProxySaverAds('org_e')).toBe(true);
    expect(browserProxySaverAds(null)).toBe(false);
  });
});
