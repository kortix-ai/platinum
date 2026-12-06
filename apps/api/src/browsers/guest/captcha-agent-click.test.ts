// The click rung's pure parts (guest/captcha-agent.cjs): the checkbox read off the frame's DOM snapshot, the
// pointer's start, xdotool's command line, the handoff hold and the hour's budget. The rung itself, in a real
// Chromium: captcha-agent-click.e2e.test.ts.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { Agent, CF_FRAME, CLICK_HOUR, CLICK_SITE_HOUR, checkboxOf, held, offBox, path, startPoint, wmTakesPresses, xdoPath } = require('./captcha-agent.cjs');

const el = (nodeName: string, attrs: string[] = [], kids: any = {}) => ({ nodeName, nodeType: 1, attributes: attrs, backendNodeId: Math.floor(Math.random() * 1e6), ...kids });

describe('the checkbox, from the frame\'s DOM snapshot', () => {
  test('found through shadow roots and frame documents; one hidden by its own or an ancestor\'s style is not', () => {
    const box = el('INPUT', ['type', 'checkbox']);
    const doc = el('#document', [], { children: [el('BODY', [], { children: [el('DIV', [], { shadowRoots: [el('#shadow', [], { children: [el('LABEL', [], { children: [box] })] })] })] })] });
    expect(checkboxOf(doc)).toBe(box);
    const hidden = el('#document', [], { children: [el('DIV', ['style', 'display: none'], { children: [el('INPUT', ['type', 'checkbox'])] })] });
    expect(checkboxOf(hidden)).toBeNull();
    const text = el('#document', [], { children: [el('INPUT', ['type', 'text'])] });
    expect(checkboxOf(text)).toBeNull();
  });

  test('the challenge frame is Cloudflare\'s challenge platform, nothing else', () => {
    expect(CF_FRAME.test('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/f/av0/rch/9zez5/0x4AAAAAAAAjq6WYeRD/light/fbE/new/normal')).toBe(true);
    expect(CF_FRAME.test('https://challenges.cloudflare.com.evil.test/cdn-cgi/challenge-platform/h/g/')).toBe(false);
    expect(CF_FRAME.test('http://challenges.cloudflare.com/cdn-cgi/challenge-platform/')).toBe(false);
  });
});

describe('the display\'s pointer', () => {
  test('starts on the page\'s own document, never on or near the frame, inside the viewport', () => {
    const fb = { x: 512, y: 304, w: 300, h: 65 }, vp = { clientWidth: 1920, clientHeight: 961 };
    for (let i = 0; i < 200; i++) {
      const p = startPoint({ x: 532, y: 336 }, fb, vp);
      expect(offBox(p, fb)).toBeGreaterThanOrEqual(20);
      expect(p.x).toBeGreaterThanOrEqual(5);
      expect(p.x).toBeLessThanOrEqual(1915);
      expect(p.y).toBeGreaterThanOrEqual(5);
      expect(p.y).toBeLessThanOrEqual(956);
    }
    // A frame at the viewport's bottom: the start goes above it.
    const low = { x: 10, y: 900, w: 300, h: 60 };
    for (let i = 0; i < 50; i++) expect(offBox(startPoint({ x: 30, y: 930 }, low, vp), low)).toBeGreaterThanOrEqual(20);
  });

  test('xdotool gets whole-pixel moves with their times, ending on the checkbox', () => {
    const steps = path({ x: 900, y: 600 }, { x: 532, y: 336 }, 24);
    expect(steps.at(-1)).toMatchObject({ x: 532, y: 336 });
    const argv = xdoPath(steps.map((s: any) => ({ ...s, x: s.x + 0.4, y: s.y + 119.6 })));
    expect(argv.length).toBe(steps.length * 5);
    expect(argv.slice(-5, -2)).toEqual(['mousemove', '532', '456']);
    for (let i = 0; i < argv.length; i += 5) {
      expect(argv[i]).toBe('mousemove');
      expect(argv[i + 1]).toMatch(/^\d+$/);
      expect(argv[i + 3]).toBe('sleep');
      expect(argv[i + 4]).toMatch(/^\d+\.\d{3}$/);
    }
  });
});

describe('the window manager and the display\'s presses', () => {
  test('the headful template\'s openbox binds no press over a browser window, so the display\'s pointer can click', () => {
    expect(wmTakesPresses(join(import.meta.dir, 'openbox-rc.xml'))).toBe(false);
  });

  test('a config that binds a press in the Frame or Client context takes the presses (Chromium input then); none, or no config, does not', () => {
    const d = mkdtempSync(join(tmpdir(), 'pt-wm-unit-'));
    const conf = (mouse: string) => { const f = join(d, `${Math.random()}.xml`); writeFileSync(f, `<openbox_config><mouse>${mouse}</mouse><margins><top>32</top></margins></openbox_config>`); return f; };
    const bind = '<mousebind button="Left" action="Press"><action name="Focus"/><action name="Raise"/></mousebind>';
    expect(wmTakesPresses(conf(`<context name="Frame">${bind}</context>`))).toBe(true);
    expect(wmTakesPresses(conf(`<context name="Client">${bind}</context>`))).toBe(true);
    expect(wmTakesPresses(conf(`<context name="Titlebar Close">${bind}</context><context name="Close"><mousebind button="Left" action="Click"><action name="Close"/></mousebind></context>`))).toBe(false);
    expect(wmTakesPresses(join(d, 'none.xml'))).toBe(false);
  });
});

describe('what holds the click', () => {
  test('a handoff\'s hold until its end; none without the file or past its end; a file that names no time holds', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'pt-hold-unit-')), 'captcha-hold');
    const now = Date.now();
    expect(held(now, f)).toBe(false);
    writeFileSync(f, `${now + 5000} hnd_1\n`);
    expect(held(now, f)).toBe(true);
    expect(held(now + 6000, f)).toBe(false);
    writeFileSync(f, 'garbage');
    expect(held(now, f)).toBe(true);
  });

  test('the hour\'s budget: CLICK_HOUR a browser, CLICK_SITE_HOUR a site', () => {
    const a = new Agent({ url: 'ws://unused', solve: async () => ({}) });
    let n = 0;
    while (a.takeClick('example.com')) n++;
    expect(a.takeClick('example.com')).toBeNull();
    expect(n).toBe(CLICK_SITE_HOUR);
    for (let i = 0; n < CLICK_HOUR; i++) { if (a.takeClick(`site${i}.test`)) n++; }
    expect(a.takeClick('other.test')).toBeNull();
    // An hour later the budget is back.
    a.clicks = a.clicks.map((c: any) => ({ ...c, t: c.t - 3_600_001 }));
    expect(a.takeClick('example.com')).toMatchObject({ site: 'example.com' });
  });
});
