// Cloudflare Turnstile and the Cloudflare managed challenge ("Just a moment..." interstitial).
//
// The widget is a cross-origin iframe from challenges.cloudflare.com inside a closed shadow root, and
// the checkbox is inside another closed shadow root in that iframe. Page scripts cannot reach either.
// We find the iframe through the browser's frame tree (CDP), read the checkbox box through a
// shadow-piercing DOM snapshot of that frame, and click it with a Pointer (OS input preferred).
// This file reaches the page through Playwright; core.ts holds the rest, and cdp.ts the same on raw CDP.
import type { CDPSession, Frame, Page } from 'playwright-core';
import {
  type Box, type SolveOptions, type SolveResult, type TurnstileSurface, type WidgetDom,
  CHALLENGE_MARKUP, CHALLENGE_TITLE, TOKEN_INPUTS, TURNSTILE_FRAME, WIDGET_MARKUP, solveTurnstileOn, widgetFromSnapshot,
} from './core.ts';

export * from './core.ts';

export interface Widget {
  frame: Frame;
  /** The iframe's box in page viewport CSS px. */
  box: Box;
}

/** Visible Turnstile widgets on the page (any frame depth). */
export async function findTurnstile(page: Page): Promise<Widget[]> {
  const out: Widget[] = [];
  for (const frame of page.frames()) {
    if (!TURNSTILE_FRAME.test(frame.url())) continue;
    const el = await frame.frameElement().catch(() => null);
    const box = el ? await el.boundingBox().catch(() => null) : null;
    if (box && box.width > 20 && box.height > 20) out.push({ frame, box });
  }
  return out;
}

/** A CDP session that can see the widget's document: its own (out-of-process iframe) or the page's. */
async function sessionFor(page: Page, frame: Frame): Promise<{ s: CDPSession; own: boolean }> {
  try { return { s: await page.context().newCDPSession(frame), own: true }; }
  catch { return { s: await page.context().newCDPSession(page), own: false }; }
}

/** Reads the widget's checkbox position and text through a shadow-piercing DOM snapshot. */
export async function readWidget(page: Page, w: Widget): Promise<WidgetDom> {
  const { s, own } = await sessionFor(page, w.frame);
  try {
    return await widgetFromSnapshot((method, params) => s.send(method as 'DOM.getDocument', params as never), w.box, own);
  } finally { await s.detach().catch(() => {}); }
}

/** The Turnstile response token(s) on the page: the hidden inputs Turnstile fills on success. */
export async function turnstileToken(page: Page): Promise<string | undefined> {
  for (const f of page.frames()) {
    if (TURNSTILE_FRAME.test(f.url())) continue;
    const v = await f.evaluate((sel) => {
      for (const el of document.querySelectorAll<HTMLInputElement>(sel)) if (el.value) return el.value;
      return '';
    }, TOKEN_INPUTS).catch(() => '');
    if (v) return v;
  }
  return undefined;
}

/** True while the page is the Cloudflare managed challenge interstitial. */
export async function isChallengePage(page: Page): Promise<boolean> {
  return page.evaluate(([title, markup]) =>
    !!(window as unknown as { _cf_chl_opt?: unknown })._cf_chl_opt
    || new RegExp(title, 'i').test(document.title)
    || !!document.querySelector(markup),
  [CHALLENGE_TITLE.source, CHALLENGE_MARKUP] as const).catch(() => false);
}

/** The interstitial is gone and the page that replaced it has finished loading. */
async function challengeCleared(page: Page): Promise<boolean> {
  const ready = await page.evaluate(() => document.readyState === 'complete').catch(() => false);
  return ready && !(await isChallengePage(page));
}

/** Whether the browser holds a cf_clearance cookie for the page's site (what passing the challenge grants). */
export async function hasClearance(page: Page): Promise<boolean> {
  const cookies = await page.context().cookies(page.url()).catch(() => []);
  return cookies.some((c) => c.name === 'cf_clearance');
}

/** The surface of a Playwright page. */
export function playwrightSurface(page: Page): TurnstileSurface<Widget> {
  return {
    isChallengePage: () => isChallengePage(page),
    challengeCleared: () => challengeCleared(page),
    token: () => turnstileToken(page),
    widgets: () => findTurnstile(page),
    readWidget: (w) => readWidget(page, w),
    hasWidgetMarkup: async () => !!(await page.$(WIDGET_MARKUP).catch(() => null)),
  };
}

/**
 * Passes a Turnstile widget, or the managed challenge interstitial, on `page`.
 * Waits for a non-interactive pass first; then clicks the checkbox when one is shown, up to maxClicks.
 */
export async function solveTurnstile(page: Page, o: SolveOptions): Promise<SolveResult> {
  return solveTurnstileOn(playwrightSurface(page), o);
}

