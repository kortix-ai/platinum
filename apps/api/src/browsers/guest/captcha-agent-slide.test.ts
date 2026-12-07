// The slide rung's pure parts (guest/captcha-agent.cjs): which frame it may drag in (DataDome's own host, the one its
// block page names, its CAPTCHA path, https; or the guest's own loopback page), the slider read from a DOM snapshot (a puzzle left alone), the
// drag's path, DataDome's CAPTCHA host read from the block page, and the hour's budget.
import { describe, expect, test } from 'bun:test';

const { slideFrameOf, sliderOf, dragPath, BLOCK_FACTS, Agent, SLIDE_HOUR, SLIDE_SITE_HOUR, DD_FRAME_PATH } = require('./captcha-agent.cjs');

describe('slideFrameOf: only DataDome\'s own CAPTCHA frame, on the host the page\'s dd names', () => {
  const dd = 'geo.captcha-delivery.com', page = 'https://www.example.com/search?q=1';
  test('DataDome\'s CAPTCHA frame on the named host, over https', () => {
    expect(slideFrameOf('https://geo.captcha-delivery.com/captcha/?initialCid=a&cid=b&t=fe&referer=x', dd, page)).toEqual({ t: 'fe' });
    expect(slideFrameOf('https://geo.captcha-delivery.com/captcha?t=bv', dd, page)).toEqual({ t: 'bv' });
    expect(slideFrameOf('https://GEO.captcha-delivery.com/captcha/', dd, page)).toEqual({ t: null });
  });
  test('not the device check (unless asked for by path), not another path, not without a dd host', () => {
    expect(slideFrameOf('https://geo.captcha-delivery.com/interstitial/?t=fe', dd, page)).toBeNull();
    expect(slideFrameOf('https://geo.captcha-delivery.com/interstitial/?t=fe', dd, page, DD_FRAME_PATH)).toEqual({ t: 'fe' });
    expect(slideFrameOf('https://geo.captcha-delivery.com/captcha/extra', dd, page)).toBeNull();
    expect(slideFrameOf('https://geo.captcha-delivery.com/captcha/', null, page)).toBeNull();
    expect(slideFrameOf('not a url', dd, page)).toBeNull();
  });
  test('a host the page names alone is never enough: it must be DataDome\'s own', () => {
    // A page that fakes DataDome's block and names its own frame's host.
    expect(slideFrameOf('https://evil.example/captcha/?t=fe', 'evil.example', page)).toBeNull();
    expect(slideFrameOf('https://geo.captcha-delivery.com.evil.example/captcha/', 'geo.captcha-delivery.com.evil.example', page)).toBeNull();
    expect(slideFrameOf('https://ct.shop.test:8443/captcha/', 'ct.shop.test:8443', page)).toBeNull();
    // DataDome's own host, but not the one the page names.
    expect(slideFrameOf('https://geo.captcha-delivery.com/captcha/', 'other.captcha-delivery.com', page)).toBeNull();
    expect(slideFrameOf('https://other.captcha-delivery.com/captcha/', 'other.captcha-delivery.com', page)).toEqual({ t: null });
  });
  test('https only for DataDome; http only for a loopback frame under a loopback page (the guest\'s own), port included', () => {
    expect(slideFrameOf('http://geo.captcha-delivery.com/captcha/', dd, page)).toBeNull();
    expect(slideFrameOf('http://localhost:18126/captcha/?t=fe', 'localhost:18126', 'http://127.0.0.1:18126/')).toEqual({ t: 'fe' });
    expect(slideFrameOf('http://localhost:18126/captcha/?t=fe', 'localhost:18126', 'http://evil.example/')).toBeNull();
    expect(slideFrameOf('http://localhost:18126/captcha/?t=fe', 'localhost:18126', page)).toBeNull();
    expect(slideFrameOf('http://localhost:18127/captcha/?t=fe', 'localhost:18126', 'http://127.0.0.1:18126/')).toBeNull();
    expect(slideFrameOf('http://10.0.0.5:18126/captcha/', '10.0.0.5:18126', 'http://10.0.0.5:18126/')).toBeNull();
  });
});

describe('sliderOf: the handle and target in a DOM snapshot, a puzzle left alone', () => {
  const el = (nodeName: string, cls: string | null, backendNodeId: number, children: unknown[] = [], extra: string[] = []) =>
    ({ nodeType: 1, nodeName, backendNodeId, attributes: [...(cls === null ? [] : ['class', cls]), ...extra], children });
  const doc = (canvasH: string | null) => ({ nodeType: 9, children: [el('HTML', null, 1, [el('BODY', null, 2, [
    el('DIV', 'captcha__puzzle', 3, [el('CANVAS', null, 4, [], ['width', '280', ...(canvasH === null ? [] : ['height', canvasH])]), el('CANVAS', 'block', 5, [], ['width', '280', ...(canvasH === null ? [] : ['height', canvasH])])]),
    el('DIV', 'sliderContainer', 6, [el('DIV', 'sliderbg', 7), el('DIV', 'sliderTarget', 8), el('DIV', 'slider', 9, [el('SPAN', 'sliderIcon', 10)]), el('DIV', 'sliderText', 11)]),
  ])])] });
  test('the "slide right" kind: handle and target, no picture', () => {
    expect(sliderOf(doc('0'))).toEqual({ handle: 9, target: 8, puzzle: false });
    expect(sliderOf(doc(null))).toEqual({ handle: 9, target: 8, puzzle: false });
  });
  test('a picture puzzle: a canvas with a height', () => {
    expect(sliderOf(doc('155'))).toEqual({ handle: 9, target: 8, puzzle: true });
  });
  test('no slider: null (a banned visitor\'s page, the device check)', () => {
    expect(sliderOf({ nodeType: 9, children: [el('BODY', null, 1, [el('H1', null, 2)])] })).toBeNull();
    expect(sliderOf({ nodeType: 9, children: [el('DIV', 'slider', 1)] })).toBeNull();
  });
});

describe('dragPath: a person\'s drag onto the target', () => {
  const rnd = (() => { let x = 7; return () => { x = (x * 16807) % 2147483647; return x / 2147483647; }; })();
  test('ends exactly on the target, in whole pixels, over 0.65 to 1.4 s, with many moves', () => {
    for (let i = 0; i < 20; i++) {
      const a = { x: 31, y: 20 }, b = { x: 253, y: 21 };
      const p: { x: number; y: number; dt: number }[] = dragPath(a, b, rnd);
      expect(p.at(-1)).toMatchObject({ x: 253, y: 21 });
      expect(p.length).toBeGreaterThanOrEqual(20);
      for (const s of p) { expect(Number.isInteger(s.x) && Number.isInteger(s.y)).toBe(true); expect(s.dt).toBeGreaterThan(0); }
      const ms = p.reduce((t, s) => t + s.dt, 0);
      expect(ms).toBeGreaterThanOrEqual(600);
      expect(ms).toBeLessThanOrEqual(1400);
      // Mostly forward: it never goes back past where it started, and stays near the track's height.
      expect(Math.min(...p.map((s) => s.x))).toBeGreaterThanOrEqual(a.x - 2);
      expect(Math.max(...p.map((s) => Math.abs(s.y - a.y)))).toBeLessThanOrEqual(4);
    }
  });
});

describe('the block page\'s facts carry DataDome\'s CAPTCHA host', () => {
  test('blockFacts reads dd.host beside rt and t', () => {
    const html = `<!doctype html><title>x</title><body><script>var dd={'rt':'c','cid':'AHrl','hsh':'3BD2','t':'fe','s':46977,'e':'e1','host':'geo.captcha-delivery.com','cookie':'k'}</script></body>`;
    // BLOCK_FACTS is an expression for a page's isolated world; run it on a parsed document's scripts.
    const doc = { scripts: [{ src: '', textContent: /<script>([^<]*)<\/script>/.exec(html)![1] }], body: { innerText: '' } };
    const out = new Function('performance', 'location', 'document', `return ${BLOCK_FACTS};`)(
      { getEntriesByType: () => [{ responseStatus: 403 }] }, { href: 'https://www.example.com/', protocol: 'https:' }, { ...doc, readyState: 'complete', title: 'x' });
    expect(out.status).toBe(403);
    expect(out.dd).toEqual({ rt: 'c', t: 'fe', host: 'geo.captcha-delivery.com' });
  });
  test('a site\'s own CAPTCHA host with a port, lower-cased; none when absent', () => {
    const run = (dd: string) => new Function('performance', 'location', 'document', `return ${BLOCK_FACTS};`)(
      { getEntriesByType: () => [{ responseStatus: 403 }] }, { href: 'https://shop.test/', protocol: 'https:' },
      { scripts: [{ src: '', textContent: `var dd=${dd}` }], body: { innerText: '' }, readyState: 'complete', title: '' }).dd;
    expect(run(`{'rt':'c','t':'fe','host':'CT.Shop.Test:8443'}`)).toEqual({ rt: 'c', t: 'fe', host: 'ct.shop.test:8443' });
    expect(run(`{'rt':'c','t':'fe'}`)).toEqual({ rt: 'c', t: 'fe', host: null });
  });
});

describe('the slide budget: per browser and per site, an hour', () => {
  test('SLIDE_HOUR a browser, SLIDE_SITE_HOUR a site', () => {
    const a = new Agent({ url: 'ws://unused', slide: true });
    let n = 0;
    while (a.takeSlide('a.test')) n++;
    expect(n).toBe(SLIDE_SITE_HOUR);
    for (const s of ['b.test', 'c.test']) while (a.takeSlide(s)) n++;
    expect(n).toBe(SLIDE_HOUR);
    expect(a.takeSlide('d.test')).toBeNull();
  });
  test('off by default', () => {
    expect(new Agent({ url: 'ws://unused' }).slide).toBe(false);
  });
});
