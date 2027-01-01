// @platinum-dev/captcha-turnstile: pass Cloudflare Turnstile and the managed challenge, and solve
// slider and text puzzles, on a page driven over CDP (playwright-core).
//
//   const pointer = await pointerFor(page, ':99');        // OS input on that X display; omit for CDP input
//   const res = await solveTurnstile(page, { pointer });  // { ok, kind, token?, clicks, ms }
//
// On a raw CDP connection (no Playwright, no script in the page), use cdp.ts:
//
//   await detectCdp(tab);                                 // [{ kind, state, frame, box, text }]
//   await solveTurnstileCdp(tab, { timeoutMs: 45_000 });  // CDP input
//
// The measured result that shapes this API: the Cloudflare challenge is passed or failed by the browser
// (headful vs headless), not by the click. A headful Chromium passes with one click; a headless one
// fails however it clicks. OS input is still the default when a display exists: it is the input a
// person produces, and it needs nothing from CDP inside the widget's frame.
import type { Page } from 'playwright-core';
import { findTurnstile, isChallengePage } from './turnstile.ts';

export * from './turnstile.ts';
export * from './input.ts';
export * from './human.ts';
export * from './slider.ts';
export * from './image.ts';
export * from './capture.ts';
export { TextOcr, type OcrOptions } from './text.ts';
export * from './geetest.ts';
export * from './cdp.ts';

export interface Detected {
  /** The page is the Cloudflare managed challenge interstitial. */
  challenge: boolean;
  /** A Turnstile widget is rendered on the page. */
  turnstile: boolean;
  /** reCAPTCHA on the page: v3 (score, invisible) when loaded with render=<sitekey>, else v2. */
  recaptcha?: 'v2' | 'v3';
  /** A GeeTest widget (v3 or v4). */
  geetest?: 'v3' | 'v4';
  /** An hCaptcha frame (checkbox or challenge) or its loader on the page. */
  hcaptcha?: boolean;
}

/** What CAPTCHA, if any, the page shows. Cheap: frame URLs plus one evaluate. */
export async function detect(page: Page): Promise<Detected> {
  const [challenge, widgets] = await Promise.all([isChallengePage(page), findTurnstile(page).catch(() => [])]);
  const frames = page.frames().map((f) => f.url());
  const marks = await page.evaluate(() => {
    const srcs = [...document.scripts].map((s) => s.src);
    return {
      rcRender: srcs.some((s) => /\/recaptcha\/(api|enterprise)\.js\?.*render=(?!explicit)[\w-]{20,}/.test(s)),
      rcAny: srcs.some((s) => /\/recaptcha\/(api|enterprise)\.js/.test(s)),
      hc: srcs.some((s) => /hcaptcha\.com\/1\/api\.js/.test(s)),
      gt3: !!document.querySelector('.geetest_holder, .geetest_radar_tip') || srcs.some((s) => /static\.geetest\.com\/static\/js\/(fullpage|gt)/.test(s)),
      gt4: !!document.querySelector('[class*="geetest_captcha"], .geetest_box') || srcs.some((s) => /gcaptcha4\.geetest\.com|static\.geetest\.com\/v4\//.test(s)),
    };
  }).catch(() => ({ rcRender: false, rcAny: false, hc: false, gt3: false, gt4: false }));
  const rcFrame = frames.some((u) => /google\.com\/recaptcha\/(api2|enterprise)\/anchor/.test(u) && !/size=invisible/.test(u));
  return {
    challenge,
    turnstile: widgets.length > 0,
    recaptcha: marks.rcRender && !rcFrame ? 'v3' : rcFrame || marks.rcAny ? 'v2' : undefined,
    geetest: marks.gt4 ? 'v4' : marks.gt3 ? 'v3' : undefined,
    hcaptcha: marks.hc || frames.some((u) => /hcaptcha\.com\/captcha\/v1\//.test(u)) || undefined,
  };
}
