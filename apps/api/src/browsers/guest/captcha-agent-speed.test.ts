// How soon the CAPTCHA agent looks, and how long it waits (guest/captcha-agent.cjs): a CAPTCHA provider's frame that
// commits makes its host document be looked at at once, not at the next scan; reCAPTCHA v2 and Turnstile get no wait
// (a Turnstile widget a click can pass free keeps the click window). And how
// often the control plane asks the solver about a task (browsers/captcha.ts pollDelayMs).
import { describe, expect, test } from 'bun:test';
import { pollDelayMs } from '../captcha';

const { Agent, CAPTCHA_FRAME, DEFAULT_WAIT, WIDGET_CLICK_WAIT_MS, controlPlane } = require('./captcha-agent.cjs');

/** An agent with a page session P (target T1) and an out-of-process frame session F (target T2) it attached through P. */
function agent() {
  const a = new Agent({ url: 'ws://unused', solve: async () => ({}) });
  const calls: [string, number][] = [];
  a.schedule = (sessionId: string, ms: number) => { calls.push([sessionId, ms]); };
  a.targets.set('P', { targetId: 'T1', type: 'page', url: 'https://shop.example/login', parent: null, nav: 0, done: new Set(), timer: 0 });
  a.targets.set('F', { targetId: 'T2', type: 'iframe', url: '', parent: 'P', nav: 0, done: new Set(), timer: 0 });
  return { a, calls };
}
const nav = (sessionId: string, frame: Record<string, unknown>) => ({ method: 'Page.frameNavigated', sessionId, params: { frame } });

describe('a CAPTCHA frame that commits is the signal to look at its host document now', () => {
  test('an out-of-process widget frame: its host page (the session that attached it) is looked at within 50 ms', () => {
    for (const url of ['https://www.google.com/recaptcha/api2/anchor?ar=1&k=6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI&size=normal',
      'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/abc/0x4AAAAAAAAjq6WYeRD/light/fbE/new/normal',
      'https://newassets.hcaptcha.com/captcha/v1/3c6b8c4/static/hcaptcha.html#frame=checkbox']) {
      // With or without a parentId on the frame's own root, as Chromium reports one.
      for (const parentId of [undefined, 'T1']) {
        const { a, calls } = agent();
        a.onEvent(nav('F', { id: 'T2', ...(parentId ? { parentId } : {}), url }));
        expect(calls).toContainEqual(['P', 50]);
      }
    }
  });

  test('an in-process CAPTCHA frame of the page: the page itself is looked at within 50 ms', () => {
    const { a, calls } = agent();
    a.onEvent(nav('P', { id: 'C1', parentId: 'T1', url: 'https://www.recaptcha.net/recaptcha/api2/bframe?k=x' }));
    expect(calls).toEqual([['P', 50]]);
  });

  test('any other frame is no signal; a page\'s own navigation keeps its usual look', () => {
    const { a, calls } = agent();
    a.onEvent(nav('P', { id: 'C2', parentId: 'T1', url: 'https://ads.example/frame.html' }));
    a.onEvent(nav('F', { id: 'T2', parentId: 'T1', url: 'https://example.com/recaptcha/api2/anchor' }));
    expect(calls).toEqual([]);
    a.onEvent(nav('P', { id: 'T1', url: 'https://shop.example/next' }));
    expect(calls).toEqual([['P', 300]]);
  });

  test('the provider frames are told apart by origin, not by path', () => {
    expect(CAPTCHA_FRAME.test('https://www.google.com/recaptcha/enterprise/anchor?k=x')).toBe(true);
    expect(CAPTCHA_FRAME.test('https://hcaptcha.com.evil.test/captcha/')).toBe(false);
    expect(CAPTCHA_FRAME.test('https://evil.test/challenges.cloudflare.com/cdn-cgi/challenge-platform/')).toBe(false);
  });
});

describe('how long the agent waits, and how often the solver is asked', () => {
  test('reCAPTCHA v2 and Turnstile get no wait (no pass comes before a solve answers); the others keep theirs', () => {
    expect(DEFAULT_WAIT).toMatchObject({ recaptcha_v2: 0, recaptcha_v3: 0, turnstile: 0, turnstile_click: 6000, cloudflare_challenge: 10000 });
  });

  test('a Turnstile widget is solved from its detection, unless a click can pass it free: then the click window first', () => {
    const plain = new Agent({ url: 'ws://unused', solve: async () => ({}) });
    expect(plain.waitFor('turnstile')).toBe(0);
    expect(plain.waitFor('recaptcha_v2')).toBe(0);
    expect(plain.waitFor('cloudflare_challenge')).toBe(10000);
    const clicking = new Agent({ url: 'ws://unused', solve: async () => ({}), click: true });
    expect(WIDGET_CLICK_WAIT_MS).toBe(6000);
    expect(clicking.waitFor('turnstile')).toBe(6000);
    expect(clicking.waitFor('recaptcha_v2')).toBe(0);
    // The control plane's config sets both: the wait (any browser) and the click window (a clicking one), the longer holding.
    expect(new Agent({ url: 'ws://unused', solve: async () => ({}), click: true, wait: { turnstile: 9000 } }).waitFor('turnstile')).toBe(9000);
    expect(new Agent({ url: 'ws://unused', solve: async () => ({}), click: true, wait: { turnstile_click: 1000 } }).waitFor('turnstile')).toBe(1000);
    expect(new Agent({ url: 'ws://unused', solve: async () => ({}), wait: { turnstile: 6000 } }).waitFor('turnstile')).toBe(6000);
    expect(new Agent({ url: 'ws://unused', solve: async () => ({}), wait: { turnstile_click: 9000 } }).waitFor('turnstile')).toBe(0);
  });

  test('asks start every 0.5 s for a task\'s first 10 s, every second to 30 s, then every 3.5 s: at most 120 over the 5 minutes a result is kept', () => {
    expect(pollDelayMs(0)).toBe(500);
    expect(pollDelayMs(9_999)).toBe(500);
    expect(pollDelayMs(10_000)).toBe(1000);
    expect(pollDelayMs(29_999)).toBe(1000);
    expect(pollDelayMs(30_000)).toBe(3500);
    let asks = 0;
    for (let t = 0; t < 300_000; t += pollDelayMs(t)) asks++;
    expect(asks).toBeLessThanOrEqual(120);
  });
});

describe('the agent does not give up on a solve the control plane still follows', () => {
  test('each ask about a solve waits longer than the control plane can take to answer it: createTask 15 s + its hold 25 s + one ask 15 s', async () => {
    // The answer a give-up loses is paid for anyway: the control plane (or its sweep) settles the solve when the solver has it.
    const waits: number[] = [];
    const realFetch = globalThis.fetch, realSetTimeout = globalThis.setTimeout;
    let asks = 0;
    globalThis.fetch = (async () => {
      asks++;
      return new Response(JSON.stringify(asks === 1 ? { id: 'cap_1', status: 'pending', type: 'recaptcha_v2' }
        : { id: 'cap_1', status: 'solved', type: 'recaptcha_v2', solution: { token: 'T' } }), { status: 200 });
    }) as unknown as typeof fetch;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => { waits.push(ms ?? 0); return realSetTimeout(fn, ms); }) as unknown as typeof setTimeout;
    try {
      const r = await controlPlane({ endpoint: 'http://cp.invalid', token: 'ptc_test' }, () => {}).solve({ type: 'recaptcha_v2', url: 'https://shop.example/', sitekey: 'k' });
      expect(r).toMatchObject({ id: 'cap_1', solution: { token: 'T' } });
    } finally {
      globalThis.fetch = realFetch;
      globalThis.setTimeout = realSetTimeout;
    }
    // The POST and the GET that followed it.
    expect(waits).toHaveLength(2);
    for (const ms of waits) expect(ms).toBeGreaterThan(15_000 + 25_000 + 15_000);
  });
});
