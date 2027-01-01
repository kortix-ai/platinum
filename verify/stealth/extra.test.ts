// bun test verify/stealth
// The camouflage matrix's own checks (extra.ts) against saved, redacted page captures
// (fixtures/extra/, from Dev runs of matrix.ts on 2026-12-05), and the matrix's and the site
// matrix's pure parts: the table, the wave's changed fields, the challenge names.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Capture } from './checks.ts';
import { CHROME_TLS, EXTRA_CHECKS, parseBrotector, parseBrotectorCrash, parseCoherence, parseFpscan, parseRebrowser, parseRecaptcha, parseTls, parseVendor } from './extra.ts';
import { table, waveFields, waveOf, type CellResult } from './matrix.ts';
import { challengeOf, CONFIGS, SITES, type Probe } from './sites.ts';

const fx = (name: string): Capture => JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'extra', `${name}.json`), 'utf8'));

describe('fingerprint-scan.com', () => {
  test('a scored page: the bot score, each category with points', () => {
    const r = parseFpscan(fx('fpscan-fail'));
    expect(r.verdict).toBe('FAIL');
    expect(r.metrics).toEqual({ bot_score: 99, hardware: 36, browser: 21, network: 48 });
    expect(r.signals[0]).toBe('bot score 99/100 (Looks like a bot)');
  });
  test('a page still collecting ("0 signals in 0 categories", bot score 0) is no verdict, not a pass', () => {
    expect(parseFpscan(fx('fpscan-collecting')).verdict).toBeNull();
  });
});

describe('rebrowser', () => {
  test('the client-side detections (sourceUrlLeak) are named but do not fail the browser', () => {
    const r = parseRebrowser(fx('rebrowser-client-only'));
    expect(r.verdict).toBe('PASS');
    expect(r.signals.some((s) => s.startsWith('(client) sourceUrlLeak'))).toBe(true);
  });
  test('a browser-side detection fails it', () => {
    const r = parseRebrowser(fx('rebrowser-fail'));
    expect(r.verdict).toBe('FAIL');
    expect(r.signals.join(' ')).toContain('popupBlocking');
  });
  test('no JSON yet: no verdict', () => {
    expect(parseRebrowser({ text: '', extra: '' }).verdict).toBeNull();
  });
});

describe('brotector, reCAPTCHA v3, vendors', () => {
  test('brotector: an average of 0 and no row passes; the crash mode passes once the table renders', () => {
    expect(parseBrotector(fx('brotector-pass'))).toMatchObject({ verdict: 'PASS', metrics: { average: 0, detections: 0 } });
    expect(parseBrotectorCrash(fx('brotector-pass')).verdict).toBe('PASS');
    expect(parseBrotectorCrash({ text: '' }).verdict).toBeNull();
  });
  test('reCAPTCHA v3: the siteverify score, PASS from 0.7', () => {
    expect(parseRecaptcha(fx('recaptcha-pass'))).toMatchObject({ verdict: 'PASS', metrics: { score: 0.9 } });
    expect(parseRecaptcha({ text: '{"success": true, "score": 0.3}' })).toMatchObject({ verdict: 'FAIL', metrics: { score: 0.3 } });
    expect(parseRecaptcha({ text: 'loading' }).verdict).toBeNull();
  });
  test('a vendor page: the site itself passes; a DataDome frame or a HUMAN press-and-hold fails', () => {
    expect(parseVendor(fx('vendor-pass')).verdict).toBe('PASS');
    expect(parseVendor({ text: 'x'.repeat(500), status: 403, extra: { iframes: ['https://geo.captcha-delivery.com/captcha/?x'], links: 0 } }).signals)
      .toEqual(['DataDome challenge (captcha-delivery frame)', 'HTTP 403']);
    expect(parseVendor({ text: 'Press & Hold to confirm you are a human', extra: { pxCaptcha: true, links: 2 } }).signals[0]).toBe('HUMAN/PerimeterX press-and-hold');
  });
});

describe('TLS and HTTP/2', () => {
  test('Chrome\'s JA4, peetprint, Akamai h2 hash and header order pass; the exit\'s TCP stack is info only', () => {
    const r = parseTls(fx('tls-pass'));
    expect(r.verdict).toBe('PASS');
    expect(r.signals.every((s) => s.startsWith('(info'))).toBe(true);
  });
  test('another JA4 or a platform hint that disagrees with the user agent fails, by name', () => {
    const j = JSON.parse(fx('tls-pass').text);
    j.tls.ja4 = 't13d1516h2_8daaf6152771_02713d6af862';
    const frame = j.http2.sent_frames.find((f: any) => f.frame_type === 'HEADERS');
    frame.headers = frame.headers.map((h: string) => (h.startsWith('sec-ch-ua-platform:') ? 'sec-ch-ua-platform: "Windows"' : h));
    const r = parseTls({ text: JSON.stringify(j) });
    expect(r.verdict).toBe('FAIL');
    expect(r.signals.slice(0, 2)).toEqual([`JA4 t13d1516h2_8daaf6152771_02713d6af862 (Chrome: ${CHROME_TLS.ja4})`, 'sec-ch-ua-platform "Windows" under a Linux user agent']);
  });
});

describe('platform coherence', () => {
  test('a Linux persona with Linux fonts passes', () => {
    expect(parseCoherence(fx('coherence-linux-pass'))).toMatchObject({ verdict: 'PASS', metrics: { disagreements: 0 } });
  });
  test('a Windows persona on the Linux guest: its missing Windows fonts, the Linux-only ones and the red ActiveText', () => {
    const r = parseCoherence(fx('coherence-windows-fail'));
    expect(r.verdict).toBe('FAIL');
    expect(r.signals.map((s) => s.split(' ').slice(0, 3).join(' '))).toEqual(['Windows fonts 2/14', 'Linux-only fonts under', "CSS ActiveText is"]);
  });
});

describe('the matrix', () => {
  test('a wave changes only the draw\'s fields that differ; phases name waves', () => {
    expect(waveFields({ a: 1, b: { x: 1 }, c: 3 }, { a: 1, b: { x: 2 }, d: 4 })).toEqual(['b', 'c', 'd']);
    expect([waveOf('asbuilt'), waveOf('w3'), waveOf('w4'), waveOf('x')]).toEqual([0, 3, 4, NaN]);
  });
  test('the table: a column per cell and phase, a pass rate for repeated checks, the headline number', () => {
    const at = (verdict: 'PASS' | 'FAIL', metrics?: Record<string, number>) => ({ verdict, signals: [], ms: 1, ...(metrics ? { metrics } : {}) });
    const results: CellResult[] = [{ cell: 'L-HL', phases: [
      { phase: 'asbuilt', checks: [{ id: 'fpscan', label: 'fpscan', attempts: [at('FAIL', { bot_score: 99 })], verdict: 'FAIL' }, { id: 'cf_turnstile_ni', label: 'ni', attempts: [at('PASS'), at('FAIL'), at('PASS')], verdict: 'PASS', samples: { pass: 2, n: 3 } }] },
      { phase: 'w4', checks: [{ id: 'fpscan', label: 'fpscan', attempts: [at('FAIL', { bot_score: 79 })], verdict: 'FAIL' }] },
    ] }];
    const t = table(results, EXTRA_CHECKS.filter((c) => c.id === 'fpscan').concat([{ id: 'cf_turnstile_ni', label: 'ni' } as any]));
    expect(t.split('\n')).toEqual([
      '| check | L-HL asbuilt | L-HL w4 |', '|---|---|---|',
      '| fingerprint-scan.com | FAIL 99 | FAIL 79 |', '| ni | PASS 2/3 | n/a |', '| **passed** | **1/2** | **0/1** |',
    ]);
  });
});

describe('the site matrix', () => {
  const p = (o: Partial<Probe>): Probe => ({ title: '', url: 'https://x.example/', text: '', count: 0, frames: [], ...o });
  test('each vendor\'s challenge or block is named', () => {
    expect(challengeOf(p({ url: 'https://www.google.com/sorry/index?continue=x' }))).toBe('google-sorry');
    expect(challengeOf(p({ title: 'Just a moment...' }))).toBe('cloudflare-challenge');
    expect(challengeOf(p({ frames: ['https://geo.captcha-delivery.com/captcha/?initialCid=x'] }))).toBe('datadome');
    expect(challengeOf(p({ text: 'Prove your humanity' }))).toBe('reddit-recaptcha');
    expect(challengeOf(p({ text: 'Access Denied\nYou don\'t have permission\nReference #18.abc' }))).toBe('akamai-block');
    expect(challengeOf(p({ text: 'Enter the characters you see below' }))).toBe('amazon-captcha');
    expect(challengeOf(p({ text: 'Plain page', count: 4 }))).toBeNull();
  });
  test('twelve site categories; configs are mode x proxy x profile (DE fresh only)', () => {
    expect(SITES.map((s) => s.id)).toEqual(['google', 'amazon', 'reddit', 'nytimes', 'booking', 'usps', 'cf_challenge', 'recaptcha_v2', 'turnstile', 'linkedin_login', 'spa', 'pdf']);
    expect(CONFIGS.map((c) => c.id)).toEqual(['HL-none-fresh', 'HL-none-saved', 'HL-US-fresh', 'HL-US-saved', 'HL-DE-fresh', 'HF-none-fresh', 'HF-none-saved', 'HF-US-fresh', 'HF-US-saved', 'HF-DE-fresh']);
  });
});
