// The solve loop (solveTurnstileOn) on a fake surface: what it reports while the page under it changes.
import { expect, test } from 'bun:test';
import { solveTurnstileOn, type Box, type TurnstileSurface } from '../src/core.ts';
import type { Pointer } from '../src/input.ts';

const pointer = (): Pointer & { clicks: number } => ({
  kind: 'cdp', position: { x: 0, y: 0 }, clicks: 0,
  async moveTo() {}, async drag() {},
  async click() { this.clicks++; },
});
const widget = { box: { x: 40, y: 250, width: 300, height: 65 } as Box };
const checkbox = { checkbox: { x: 56, y: 270, width: 24, height: 24 }, text: 'Verify you are human' };

// A solve sent right after a navigation: the tab is still on the page before (about:blank), then the
// Cloudflare interstitial loads with its widget, a click passes it, and the site's page replaces it.
// Before, the kind was read once at the start ("not a challenge"), so the site's page, which has no
// token and no widget, read as nothing to solve: { ok: false, kind: 'none' } after a pass.
test('an interstitial that loads after the solve starts is solved as a challenge', async () => {
  let polls = 0, passed = false;
  const p = pointer();
  const phase = () => (passed ? 'site' : polls < 3 ? 'blank' : 'interstitial');
  const s: TurnstileSurface = {
    isChallengePage: async () => { polls++; return phase() === 'interstitial'; },
    challengeCleared: async () => phase() === 'site',
    token: async () => undefined,
    widgets: async () => (phase() === 'interstitial' ? [widget] : []),
    readWidget: async () => checkbox,
    hasWidgetMarkup: async () => false,
  };
  const origClick = p.click.bind(p);
  p.click = async () => { await origClick(); passed = true; };
  const res = await solveTurnstileOn(s, { pointer: p, autoWaitMs: 0, timeoutMs: 12_000, perClickMs: 3_000 });
  expect(res).toMatchObject({ ok: true, kind: 'challenge', clicks: 1 });
}, 20_000);

// A challenge still verifying (no widget on screen yet, no Turnstile markup in the page) when the solve
// starts on the page before it: it is waited for, not given up on at 10 s as "nothing to solve".
test('a challenge that verifies on its own after 10 s is waited for', async () => {
  const t0 = Date.now();
  const site = () => Date.now() - t0 > 11_500;
  const s: TurnstileSurface = {
    isChallengePage: async () => Date.now() - t0 > 1_000 && !site(),
    challengeCleared: async () => site(),
    token: async () => undefined,
    widgets: async () => [],
    readWidget: async () => ({ text: '' }),
    hasWidgetMarkup: async () => false,
  };
  const res = await solveTurnstileOn(s, { pointer: pointer(), autoWaitMs: 0, timeoutMs: 16_000 });
  expect(res).toMatchObject({ ok: true, kind: 'challenge', clicks: 0 });
}, 20_000);

// A read that fails because the document was replaced mid-read (CDP "Could not find node with given id")
// is read again, not thrown out of the solve.
test('a read that fails while the document is replaced is retried', async () => {
  let reads = 0;
  const s: TurnstileSurface = {
    isChallengePage: async () => false,
    challengeCleared: async () => false,
    token: async () => { if (++reads === 1) throw new Error('DOM.querySelectorAll: Could not find node with given id'); return 'tok'; },
    widgets: async () => [widget],
    readWidget: async () => checkbox,
    hasWidgetMarkup: async () => true,
  };
  const res = await solveTurnstileOn(s, { pointer: pointer(), timeoutMs: 5_000 });
  expect(res).toMatchObject({ ok: true, kind: 'turnstile', token: 'tok', clicks: 0 });
});

test('a widget that never passes: three clicks, then a timeout that names its last text', async () => {
  const p = pointer();
  const s: TurnstileSurface = {
    isChallengePage: async () => false,
    challengeCleared: async () => false,
    token: async () => undefined,
    widgets: async () => [widget],
    readWidget: async () => checkbox,
    hasWidgetMarkup: async () => true,
  };
  const res = await solveTurnstileOn(s, { pointer: p, autoWaitMs: 0, perClickMs: 500, timeoutMs: 4_000 });
  expect(res).toMatchObject({ ok: false, kind: 'turnstile', clicks: 3, lastText: 'Verify you are human' });
  expect(p.clicks).toBe(3);
});
