// bun test verify/stealth
// Every parser against saved, redacted page texts (fixtures/, from the first stealth benchmark),
// plus the score math, config selection, the report and the secret scrub.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHECKS, checkVerdict, creepjsFingerprint, parseBotd, parseBrowserscan, parseCfChallenge, parseCreepjs, parseDabi, parseFpdemo,
  parseIphey, parsePixelscan, parseSannysoft, parseTurnstile, score, type Attempt, type Capture,
} from './checks.ts';
import { Api, readKey, scrub } from './api.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { CONFIGS, HEADLINE, cell, configFor, localApi, lostConnection, markdown, selectConfigs, visit, type ConfigResult } from './scorecard.ts';
import type { Driver } from './drivers.ts';

const fx = (name: string): Capture => JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', `${name}.json`), 'utf8'));

describe('sannysoft', () => {
  test('a clean table passes', () => {
    const r = parseSannysoft(fx('sannysoft-pass'));
    expect(r.verdict).toBe('PASS');
    expect(r.signals).toEqual([]);
  });
  test('failed or warn rows fail and are named', () => {
    const r = parseSannysoft(fx('sannysoft-fail'));
    expect(r.verdict).toBe('FAIL');
    expect(r.signals.filter((x) => !x.startsWith('unmasked: ')).length).toBe(4);
    expect(r.signals.join(' ')).toContain('User Agent');
  });
  test('a browser whose stealth layer never applied is flagged unmasked', () => {
    // The fixture is Chromium with no fingerprint: its own HeadlessChrome UA and SwiftShader renderer.
    const r = parseSannysoft(fx('sannysoft-fail'));
    expect(r.signals.slice(0, 2)).toEqual(['unmasked: HeadlessChrome UA', 'unmasked: SwiftShader WebGL renderer']);
    expect(r.metrics?.unmasked).toBe(1);
    expect(parseSannysoft(fx('sannysoft-pass')).metrics?.unmasked).toBe(0);
  });
  test('no table yet is no verdict', () => {
    expect(parseSannysoft({ text: '', extra: [] }).verdict).toBeNull();
  });
});

describe('creepjs', () => {
  // What creepjsFingerprint reads off window.Fingerprint once the page is done: the saved page texts
  // predate it, so the tests hand it in.
  const clean = { lies: 0, extension: null };
  test('0% headless, 0% stealth and no lie pass; like-headless is reported, not gating', () => {
    const r = parseCreepjs({ ...fx('creepjs-pass'), extra: clean });
    expect(r.verdict).toBe('PASS');
    expect(r.metrics).toEqual({ headless: 0, stealth: 0, lies: 0, like_headless: 38 });
    expect(r.signals).toEqual(['like-headless 38%']);
  });
  test('lies and a named extension fail with both percentages at 0 (Dev, 2026-12-04: 204 lies, "puppeteer-extra")', () => {
    // The page prints no lie count any more; it read PASS while CreepJS counted 204.
    const text = '38% like headless: a\n0% headless: b\n0% stealth: c\nResistance0003dc15\nprivacy: unknown\nextension: puppeteer-extra\n621.20ms';
    expect(parseCreepjs({ text, extra: { lies: 204, extension: 'puppeteer-extra' } })).toEqual({
      verdict: 'FAIL', signals: ['like-headless 38%', 'lies 204', 'extension puppeteer-extra'], metrics: { headless: 0, stealth: 0, lies: 204, like_headless: 38 },
    });
    // The extension alone, read off the text where the global names none.
    expect(parseCreepjs({ text, extra: clean }).signals).toEqual(['like-headless 38%', 'extension puppeteer-extra']);
  });
  test('0% and 0% with the lie count not yet set is no verdict; an unknown extension is none', () => {
    expect(parseCreepjs(fx('creepjs-pass')).verdict).toBeNull();
    expect(parseCreepjs({ ...fx('creepjs-pass'), extra: null }).verdict).toBeNull();
    expect(fx('creepjs-pass').text).toContain('extension: unknown');
  });
  test('the check reads window.Fingerprint, in either client\'s world', () => {
    expect(CHECKS.find((c) => c.id === 'creepjs')!.extract).toBe(creepjsFingerprint);
  });
  test('any headless % fails', () => {
    const r = parseCreepjs(fx('creepjs-fail'));
    expect(r.verdict).toBe('FAIL');
    expect(r.metrics?.headless).toBe(67);
    expect(r.signals).toContain('headless 67%');
  });
  test('stealth % alone fails, and lies are counted', () => {
    const r = parseCreepjs({ text: '0% like headless: a\n0% headless: b\n12% stealth: c\nlies (3)' });
    expect(r.verdict).toBe('FAIL');
    expect(r.signals).toEqual(['stealth 12%', 'lies 3']);
  });
  test('a page still computing is no verdict', () => {
    expect(parseCreepjs({ text: 'FP ID: x\nHeadless\nchromium: true' }).verdict).toBeNull();
  });
});

describe('browserscan', () => {
  test('Normal passes', () => expect(parseBrowserscan(fx('browserscan-pass'))).toEqual({ verdict: 'PASS', signals: [] }));
  test('Robot fails', () => {
    const r = parseBrowserscan(fx('browserscan-fail'));
    expect(r.verdict).toBe('FAIL');
    expect(r.signals[0]).toBe('result=Robot');
  });
  test('a Normal headline with a flagged sub-test still fails', () => {
    expect(parseBrowserscan({ text: 'Test Results:\nNormal\nCDP\nAbnormal' })).toEqual({ verdict: 'FAIL', signals: ['CDP=Abnormal'] });
  });
});

describe('botd', () => {
  test('not a bot passes', () => expect(parseBotd(fx('botd-pass'))).toEqual({ verdict: 'PASS', signals: [] }));
  test('"headless_chrome detected." fails with its botKind and detectors', () => {
    const r = parseBotd(fx('botd-fail'));
    expect(r.verdict).toBe('FAIL');
    expect(r.signals).toEqual(['botKind=headless_chrome', 'detectAppVersion', 'detectUserAgent']);
  });
});

describe('pixelscan', () => {
  test('inconsistent fingerprint fails with the tiles that fired', () => {
    const r = parsePixelscan(fx('pixelscan-fail'));
    expect(r.verdict).toBe('FAIL');
    expect(r.signals).toEqual(['fingerprint inconsistent', 'Timezone spoofed', 'Masking detected']);
  });
  test('consistent and no automation passes; a detected proxy is only a signal', () => {
    const t = fx('pixelscan-fail').text
      .replace('Your Browser Fingerprint is inconsistent', 'Your Browser Fingerprint is consistent')
      .replace('Timezone spoofed', 'Timezone matches').replace('Masking detected', 'No masking detected')
      .replace('No proxy detected', 'Proxy detected');
    expect(parsePixelscan({ text: t })).toEqual({ verdict: 'PASS', signals: ['Proxy detected'] });
  });
  test('automated behavior fails even when consistent', () => {
    expect(parsePixelscan({ text: 'Your Browser Fingerprint is consistent\nAutomated behavior detected' }).verdict).toBe('FAIL');
  });
  test('before the scan finishes there is no verdict', () => expect(parsePixelscan({ text: 'Fingerprint Scan\nRestart' }).verdict).toBeNull());
});

describe('deviceandbrowserinfo', () => {
  test('isBot false passes', () => expect(parseDabi(fx('dabi-pass'))).toEqual({ verdict: 'PASS', signals: [] }));
  test('the client Runtime.enable timing tell fails', () => {
    expect(parseDabi(fx('dabi-fail'))).toEqual({ verdict: 'FAIL', signals: ['hasInconsistentTimingResolution'] });
  });
  test('every true flag is a signal', () => {
    expect(parseDabi(fx('dabi-fail-raw-chromium')).signals).toEqual(['hasBotUserAgent', 'isAutomatedWithCDP', 'isAutomatedWithCDPInWebWorker', 'hasSuspiciousWeakSignals']);
  });
});

describe('fingerprint.com demo', () => {
  test('Playwright: bad bot, VPN and DevTools fail; the proxy tile is info only', () => {
    const r = parseFpdemo(fx('fpdemo-fail-playwright'));
    expect(r.verdict).toBe('FAIL');
    expect(r.signals).toEqual([
      'Bot: You are a bad bot 🤖 (type: chromium_automation)', 'VPN: You are using a VPN 🌐 (timezone mismatch)', 'Developer Tools: Yes 🔧',
      'bot_type=chromium_automation', 'vpn_methods=timezone_mismatch',
      '(info) Proxy Detection: Your IP is used by a residential proxy from <provider> (confidence: medium, ML score: 0.562)',
    ]);
    expect(r.metrics).toEqual({ suspect_score: 24 });
  });
  test('raw CDP: DevTools is not detected, the bot and VPN tiles still fail', () => {
    const r = parseFpdemo(fx('fpdemo-fail-raw'));
    expect(r.verdict).toBe('FAIL');
    expect(r.signals.some((s) => s.startsWith('Developer Tools'))).toBe(false);
    expect(r.signals[0]).toStartWith('Bot: ');
  });
  test('every gating tile Not detected passes', () => {
    const t = ['Bot', 'VPN', 'Browser Tampering', 'Developer Tools', 'Virtual Machine'].map((k) => `${k}\t\nNot detected`).join('\n\n');
    expect(parseFpdemo({ text: `${t}\n\nProxy Detection\t\nNot detected\n\nSuspect Score\t\n3\n` })).toEqual({ verdict: 'PASS', signals: [], metrics: { suspect_score: 3 } });
  });
  test('a tile that never rendered fails', () => {
    const r = parseFpdemo({ text: 'Bot\t\nNot detected\n' });
    expect(r.verdict).toBe('FAIL');
    expect(r.signals).toContain('VPN: not shown');
  });
});

describe('iphey', () => {
  test('Unreliable fails with the SIGNALS lines and the BOT flags', () => {
    const r = parseIphey(fx('iphey-fail'));
    expect(r.verdict).toBe('FAIL');
    expect(r.signals).toEqual(['Unreliable', 'Detected masked or inconsistent location data (light)', 'Detected an automated browser environment signal (jungle)', 'bot:hasCDP']);
  });
  test('Trustworthy passes', () => expect(parseIphey({ text: 'Your Digital Identity Looks \nTrustworthy\n' })).toEqual({ verdict: 'PASS', signals: [] }));
  test('a test still running is no verdict, not the word "See"', () => {
    expect(parseIphey({ text: 'Your Digital Identity Looks \n\nSee what your browser reveals about you.' }).verdict).toBeNull();
  });
});

describe('Cloudflare', () => {
  test('a Turnstile token passes', () => expect(parseTurnstile(fx('turnstile-ni-pass'))).toEqual({ verdict: 'PASS', signals: [], metrics: { token_len: 752 } }));
  test('an empty token fails', () => expect(parseTurnstile(fx('turnstile-managed-fail')).verdict).toBe('FAIL'));
  test('the challenge page cleared after its own 403 passes', () => {
    const c = fx('cf-challenge-pass-after-403');
    expect(c.status).toBe(403);
    expect(parseCfChallenge(c)).toEqual({ verdict: 'PASS', signals: [] });
  });
  test('stuck on the challenge fails, in English or French', () => {
    expect(parseCfChallenge(fx('cf-challenge-fail')).signals).toEqual(['challenge not cleared (title "Just a moment...")']);
    expect(parseCfChallenge(fx('cf-challenge-fail-fr')).verdict).toBe('FAIL');
  });
  test('Turnstile and the challenge keep polling on FAIL; detectors stop', () => {
    const notFinal = CHECKS.filter((c) => !c.failIsFinal).map((c) => c.id);
    expect(notFinal).toEqual(['cf_turnstile_ni', 'cf_turnstile_managed', 'cf_challenge']);
  });
});

describe('score', () => {
  const a = (verdict: 'PASS' | 'FAIL'): Attempt => ({ verdict, signals: [], ms: 1 });
  test('v1 is 11 checks with unique ids', () => {
    expect(CHECKS.length).toBe(11);
    expect(new Set(CHECKS.map((c) => c.id)).size).toBe(11);
    for (const c of CHECKS) expect(c.minMs).toBeLessThan(c.maxMs);
  });
  test('a check passes when either try passed', () => {
    expect(checkVerdict([a('FAIL'), a('PASS')])).toBe('PASS');
    expect(checkVerdict([a('FAIL'), a('FAIL')])).toBe('FAIL');
  });
  test('passes / checks x 100, rounded', () => {
    const v = (verdict: 'PASS' | 'FAIL', n: number) => Array.from({ length: n }, () => ({ verdict }));
    expect(score([...v('PASS', 6), ...v('FAIL', 5)])).toBe(55);
    expect(score([])).toBe(0);
  });
});

describe('configs and report', () => {
  test('a dropped CDP connection is told apart from a detector verdict', () => {
    const a = (error?: string, noVerdict = true): Attempt => ({ verdict: 'FAIL', signals: [], noVerdict, ms: 1, ...(error ? { error } : {}) });
    expect(lostConnection(a('read text: page.evaluate: Target page, context or browser has been closed'))).toBe(true);
    expect(lostConnection(a('could not open: browserContext.newPage: Target page, context or browser has been closed'))).toBe(true);
    expect(lostConnection(a('raw CDP: Target.createTarget timed out'))).toBe(true);
    expect(lostConnection(a(undefined))).toBe(false);
    expect(lostConnection(a('net::ERR_NAME_NOT_RESOLVED'))).toBe(false);
    expect(lostConnection(a('Target closed', false))).toBe(false);
  });
  test('8 configs: client x network x mode; the headline is Playwright + residential + headless', () => {
    expect(CONFIGS.map((c) => c.id).sort()).toEqual([
      'pw-direct-headful', 'pw-direct-headless', 'pw-resi-headful', 'pw-resi-headless',
      'raw-direct-headful', 'raw-direct-headless', 'raw-resi-headful', 'raw-resi-headless',
    ]);
    expect(selectConfigs('headline')).toEqual([{ id: HEADLINE, client: 'playwright', residential: true, headful: false }]);
    expect(() => selectConfigs('pw-nope')).toThrow(/unknown config/);
  });
  test('an existing browser is scored as the config it is (--browser-id)', () => {
    expect(configFor('playwright', { proxy: { type: 'managed', country: 'US' }, headful: false })).toEqual({ id: HEADLINE, client: 'playwright', residential: true, headful: false });
    expect(configFor('raw', { proxy: null, headful: true }).id).toBe('raw-direct-headful');
    expect(configFor('playwright', { proxy: { type: 'custom' }, headful: false }).id).toBe('pw-custom-headless');
  });
  test('a local guest (--cdp) is a config of its own and uses no API: nothing created, listed or deleted', async () => {
    const { api, row } = localApi('ws://127.0.0.1:39300/', true);
    expect(configFor('raw', row, 'windows')).toEqual({ id: 'raw-local-headful-windows', client: 'raw', residential: false, headful: true });
    expect(configFor('playwright', localApi('ws://localhost:3000/', false).row).id).toBe('pw-local-headless');
    expect(await api.existingBrowser(row.id)).toBe(row);
    expect(await api.listTagged({ camo_score_run: 'x' })).toEqual([]);
    expect(await api.deleteBrowser(row.id)).toBe(true);
    await expect(api.createBrowser({}, 'k')).rejects.toThrow(/never created/);
    // A browser's own cdp_url (a credential, on the edge) is not a local guest.
    expect(() => localApi('wss://brw-x.example.dev/cdp?t=1', false)).toThrow(/on this machine/);
  });
  test('the table marks a second-try pass, a config error and the headline score', () => {
    const checks = CHECKS.slice(0, 2);
    const ok: ConfigResult = {
      config: CONFIGS.find((c) => c.id === HEADLINE)!, checks: [
        { id: checks[0].id, label: checks[0].label, attempts: [{ verdict: 'FAIL', signals: ['x'], ms: 1 }, { verdict: 'PASS', signals: [], ms: 1 }], verdict: 'PASS' },
        { id: checks[1].id, label: checks[1].label, attempts: [{ verdict: 'FAIL', signals: [], noVerdict: true, ms: 1 }, { verdict: 'FAIL', signals: [], noVerdict: true, ms: 1 }], verdict: 'FAIL' },
      ], score: 50, passed: 1, pageLoads: 4, ms: 1,
    };
    const bad: ConfigResult = { config: CONFIGS.find((c) => c.id === 'raw-direct-headful')!, error: 'create -> 402 residential_proxy_requires_payment', checks: [], score: null, passed: 0, pageLoads: 0, ms: 1 };
    expect(cell(ok.checks[0])).toBe('PASS (2nd)');
    expect(cell(ok.checks[1])).toBe('FAIL (no verdict)');
    const md = markdown({ runId: 'r', api: 'https://api-dev.platinum.dev', at: 'now', results: [ok, bad], checks, tries: 2 });
    expect(md).toContain('headline 50 / 100 (1/2, pw-resi-headless)');
    expect(md).toContain('| sannysoft | PASS (2nd) | ERR |');
    expect(md).toContain('| **Score** | **50** (1/2) | **n/a** |');
    expect(md).toContain('402 residential_proxy_requires_payment');
  });
  test('the key comes from a file or an env var, never empty; the API must be https', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'camo-')), 'k');
    writeFileSync(f, '  k-file-value\n');
    expect(readKey({ keyFile: f })).toBe('k-file-value');
    process.env.CAMO_TEST_KEY = 'k-env-value';
    expect(readKey({ keyEnv: 'CAMO_TEST_KEY' })).toBe('k-env-value');
    process.env.CAMO_TEST_KEY = ' ';
    expect(() => readKey({ keyEnv: 'CAMO_TEST_KEY' })).toThrow(/empty/);
    expect(() => readKey({})).toThrow(/--key-file/);
    expect(() => new Api('http://api-dev.platinum.dev', 'k')).toThrow(/https/);
    expect(new Api('https://api-dev.platinum.dev/', 'k').base).toBe('https://api-dev.platinum.dev');
  });
  test('a create cut by the edge is retried with the same Idempotency-Key; the API\'s own verdict is not', async () => {
    const real = globalThis.fetch;
    const seen: (string | null)[] = [];
    const answers = [
      new Response(JSON.stringify({ type: 'https://developers.cloudflare.com/x/error-504/', title: 'Error 504: Gateway time-out' }), { status: 504 }),
      new Response(JSON.stringify({ id: 'brw_X', status: 'running' }), { status: 201 }),
      new Response(JSON.stringify({ error: 'exit down', code: 'proxy_exit_unreachable' }), { status: 502 }),
    ];
    globalThis.fetch = (async (_u: any, init: any) => { seen.push(new Headers(init.headers).get('idempotency-key')); return answers.shift()!; }) as any;
    try {
      const api = new Api('https://api-dev.platinum.dev', 'k'); api.retryDelayMs = 1;
      const ok = await api.createBrowser({}, 'idem-1');
      expect([ok.status, ok.body.id, seen]).toEqual([201, 'brw_X', ['idem-1', 'idem-1']]);
      const verdict = await api.createBrowser({}, 'idem-2');
      expect([verdict.status, seen.length]).toEqual([502, 3]);
    } finally { globalThis.fetch = real; }
  });
  test('a cdp_url or proxy credential never survives into a message', () => {
    expect(scrub('connect wss://h.example/cdp?token=abc failed')).toBe('connect <ws-url> failed');
    expect(scrub('proxy http://user:pw@host:1 down')).toBe('proxy http://<cred>@host:1 down');
  });
});

describe('managed Turnstile: one click, then a token', () => {
  const managed = CHECKS.find((c) => c.id === 'cf_turnstile_managed')!;
  // A fake page: the token appears only after a click on the widget (what every browser sees).
  const fake = (widget: boolean, autoToken = false) => {
    let clicks = 0;
    const d: Driver = {
      notes: [],
      async open() {
        return {
          nav: { status: 200 },
          async capture() { return { text: 'Managed challenge', extra: [clicks || autoToken ? 512 : 0] }; },
          async clickTurnstile() { if (widget) clicks++; return widget; },
          async screenshot() {},
          async close() {},
        };
      },
      async disconnect() {},
    };
    return { d, clicks: () => clicks };
  };
  const quick = { ...managed, minMs: 5, clickAfterMs: 20, maxMs: 2_500 };
  const base = join(mkdtempSync(join(tmpdir(), 'camo-v-')), 'v');
  test('the v1 check clicks after 8 s and is the only one that clicks', () => {
    expect(CHECKS.filter((c) => c.clickAfterMs !== undefined).map((c) => [c.id, c.clickAfterMs])).toEqual([['cf_turnstile_managed', 8_000]]);
  });
  test('no token until the click, a token after it: PASS, clicked once', async () => {
    const f = fake(true);
    const a = await visit(f.d, quick, base);
    expect(a.verdict).toBe('PASS');
    expect(a.clicked).toBe(true);
    expect(f.clicks()).toBe(1);
  });
  test('a token before the click passes without clicking', async () => {
    const f = fake(true, true);
    const a = await visit(f.d, quick, base);
    expect(a.verdict).toBe('PASS');
    expect(f.clicks()).toBe(0);
    expect(a.signals).toEqual(['passed before the click']);
  });
  test('no widget to click: FAIL, said so', async () => {
    const a = await visit(fake(false).d, quick, base);
    expect(a.verdict).toBe('FAIL');
    expect(a.signals).toContain('no widget to click');
  });
});
