// Cloudflare Turnstile and the Cloudflare managed challenge ("Just a moment..." interstitial).
//
// The widget is a cross-origin iframe from challenges.cloudflare.com inside a closed shadow root, and
// the checkbox is inside another closed shadow root in that iframe. Page scripts cannot reach either.
// We find the iframe through the browser's frame tree (CDP), read the checkbox box through a
// shadow-piercing DOM snapshot of that frame, and click it with a Pointer (OS input preferred).
import type { CDPSession, Frame, Page } from 'playwright-core';
import { aimPoint, rng } from './human.ts';
import type { Pointer } from './input.ts';

export interface Box { x: number; y: number; width: number; height: number }

const TURNSTILE_FRAME = /^https:\/\/challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform\/.*turnstile/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

interface DomNode {
  nodeId: number; backendNodeId: number; nodeType: number; nodeName: string; nodeValue?: string;
  attributes?: string[]; children?: DomNode[]; shadowRoots?: DomNode[]; contentDocument?: DomNode;
}

const SKIP = new Set(['STYLE', 'SCRIPT', 'HEAD', 'TITLE', 'NOSCRIPT', 'TEMPLATE']);
const HIDDEN_STYLE = /display:\s*none|visibility:\s*hidden/;

/** Visits nodes; `hidden` is true under an inline display:none / visibility:hidden (how the widget switches states). */
function walk(n: DomNode, fn: (n: DomNode, hidden: boolean) => void, hidden = false) {
  if (SKIP.has(n.nodeName)) return;
  const h = hidden || HIDDEN_STYLE.test(attr(n, 'style') ?? '');
  fn(n, h);
  for (const c of n.children ?? []) walk(c, fn, h);
  for (const c of n.shadowRoots ?? []) walk(c, fn, h);
  if (n.contentDocument) walk(n.contentDocument, fn, h);
}

const attr = (n: DomNode, k: string) => {
  const a = n.attributes ?? [];
  for (let i = 0; i < a.length; i += 2) if (a[i] === k) return a[i + 1];
  return undefined;
};

/** A CDP session that can see the widget's document: its own (out-of-process iframe) or the page's. */
async function sessionFor(page: Page, frame: Frame): Promise<{ s: CDPSession; own: boolean }> {
  try { return { s: await page.context().newCDPSession(frame), own: true }; }
  catch { return { s: await page.context().newCDPSession(page), own: false }; }
}

export interface WidgetDom {
  /** The checkbox box in page viewport CSS px, when one is rendered. */
  checkbox?: Box;
  /** Visible text of the widget (e.g. "Verify you are human", "Verifying...", "Success!"). */
  text: string;
}

/** Reads the widget's checkbox position and text through a shadow-piercing DOM snapshot. */
export async function readWidget(page: Page, w: Widget): Promise<WidgetDom> {
  const { s, own } = await sessionFor(page, w.frame);
  try {
    const { root } = await s.send('DOM.getDocument', { depth: -1, pierce: true }) as { root: DomNode };
    let scope: DomNode = root;
    if (!own) {
      // same-process iframe: find its document under the page root
      walk(root, (n) => { if (n.nodeName === 'IFRAME' && TURNSTILE_FRAME.test(attr(n, 'src') ?? '') && n.contentDocument) scope = n.contentDocument; });
    }
    let input: DomNode | undefined;
    const text: string[] = [];
    walk(scope, (n, hidden) => {
      if (hidden) return;
      if (n.nodeName === 'INPUT' && attr(n, 'type') === 'checkbox') input = n;
      if (n.nodeType === 3 && n.nodeValue?.trim()) text.push(n.nodeValue.trim());
    });
    let checkbox: Box | undefined;
    if (input) {
      try {
        const { model } = await s.send('DOM.getBoxModel', { backendNodeId: input.backendNodeId }) as { model: { border: number[]; width: number; height: number } };
        const q = model.border;
        const x = Math.min(q[0], q[6]), y = Math.min(q[1], q[3]);
        // an OOPIF session reports in the iframe's own viewport; a page session in the page's
        checkbox = own ? { x: w.box.x + x, y: w.box.y + y, width: model.width, height: model.height }
          : { x, y, width: model.width, height: model.height };
        if (checkbox.width < 4 || checkbox.height < 4) checkbox = undefined;
      } catch { /* not laid out (hidden) */ }
    }
    return { checkbox, text: text.join(' ').replace(/\s+/g, ' ') };
  } finally { await s.detach().catch(() => {}); }
}

/** Where a checkbox sits in a standard 300x65 widget when the DOM cannot be read: 30 px from the left, mid-height. */
export function fallbackCheckbox(w: Widget): Box {
  return { x: w.box.x + 18, y: w.box.y + w.box.height / 2 - 12, width: 24, height: 24 };
}

/** The Turnstile response token(s) on the page: the hidden inputs Turnstile fills on success. */
export async function turnstileToken(page: Page): Promise<string | undefined> {
  for (const f of page.frames()) {
    if (TURNSTILE_FRAME.test(f.url())) continue;
    const v = await f.evaluate(() => {
      for (const el of document.querySelectorAll<HTMLInputElement>('input[name="cf-turnstile-response"], input[name="g-recaptcha-response"][id^="cf-chl-widget"]')) if (el.value) return el.value;
      return '';
    }).catch(() => '');
    if (v) return v;
  }
  return undefined;
}

/** True while the page is the Cloudflare managed challenge interstitial. */
export async function isChallengePage(page: Page): Promise<boolean> {
  return page.evaluate(() =>
    !!(window as unknown as { _cf_chl_opt?: unknown })._cf_chl_opt
    || /^(just a moment|un instant|einen moment|attention required)/i.test(document.title)
    || !!document.querySelector('#challenge-form, #challenge-stage, script[src*="/cdn-cgi/challenge-platform/"]'),
  ).catch(() => false);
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

export interface SolveOptions {
  /** The pointer to click with. OsInput for real input; CdpInput when there is no display. */
  pointer: Pointer;
  /** Give up after this long (ms). Default 45 s. */
  timeoutMs?: number;
  /** Wait this long for a non-interactive pass before clicking (ms). Default 3 s. */
  autoWaitMs?: number;
  /** Most clicks to try. Default 3. */
  maxClicks?: number;
  /** How long after a click to wait for the result before trying again (ms). Default 8 s. */
  perClickMs?: number;
  seed?: number;
  log?: (msg: string) => void;
}

export interface SolveResult {
  ok: boolean;
  /** turnstile: the widget produced a token. challenge: the interstitial was replaced by the site. */
  kind: 'turnstile' | 'challenge' | 'none';
  token?: string;
  clicks: number;
  ms: number;
  /** The widget's last visible text: why it failed, when it did. */
  lastText?: string;
}

async function clickWidget(page: Page, w: Widget, o: SolveOptions, r: () => number): Promise<{ clicked: boolean; text: string }> {
  let dom: WidgetDom = { text: '' };
  try { dom = await readWidget(page, w); } catch (e) { o.log?.(`dom read failed: ${(e as Error).message}`); }
  if (/\bsuccess!?/i.test(dom.text) && !dom.checkbox) return { clicked: false, text: dom.text };
  const target = dom.checkbox ?? (dom.text ? undefined : fallbackCheckbox(w));
  if (!target) return { clicked: false, text: dom.text };
  const at = aimPoint(target, r);
  o.log?.(`click ${o.pointer.kind} at ${at.x.toFixed(1)},${at.y.toFixed(1)} (checkbox ${dom.checkbox ? 'from dom' : 'fallback'}; text "${dom.text}")`);
  await o.pointer.moveTo(at, { targetWidth: target.width });
  await sleep(80 + r() * 220); // settle before pressing, as a hand does
  await o.pointer.click();
  return { clicked: true, text: dom.text };
}

/**
 * Passes a Turnstile widget, or the managed challenge interstitial, on `page`.
 * Waits for a non-interactive pass first; then clicks the checkbox when one is shown, up to maxClicks.
 */
export async function solveTurnstile(page: Page, o: SolveOptions): Promise<SolveResult> {
  const t0 = Date.now();
  const timeout = o.timeoutMs ?? 45_000, autoWait = o.autoWaitMs ?? 3_000, perClick = o.perClickMs ?? 8_000;
  const r = rng(o.seed);
  const challenge = await isChallengePage(page);
  const kind = challenge ? 'challenge' : 'turnstile';
  let clicks = 0, lastClick = 0, lastText = '';
  const done = async (): Promise<SolveResult | undefined> => {
    if (challenge) {
      // cleared = the site's own page is loaded twice in a row (a navigation in flight reads as "not a challenge")
      if (await challengeCleared(page) && (await sleep(700), await challengeCleared(page))) {
        return { ok: true, kind, clicks, ms: Date.now() - t0, lastText };
      }
    } else {
      const token = await turnstileToken(page);
      if (token) return { ok: true, kind, token, clicks, ms: Date.now() - t0, lastText };
    }
    return undefined;
  };
  while (Date.now() - t0 < timeout) {
    const res = await done();
    if (res) return res;
    const widgets = await findTurnstile(page).catch(() => []);
    if (!challenge && widgets.length === 0 && Date.now() - t0 > 10_000 && !(await page.$('.cf-turnstile, [data-sitekey]').catch(() => null))) {
      return { ok: false, kind: 'none', clicks, ms: Date.now() - t0 };
    }
    const now = Date.now();
    if (widgets.length && now - t0 >= autoWait && now - lastClick >= perClick && clicks < (o.maxClicks ?? 3)) {
      const c = await clickWidget(page, widgets[0], o, r).catch((e) => { o.log?.(`click failed: ${(e as Error).message}`); return { clicked: false, text: '' }; });
      lastText = c.text || lastText;
      if (c.clicked) { clicks++; lastClick = Date.now(); }
    }
    await sleep(500);
  }
  const ws = await findTurnstile(page).catch(() => []);
  if (ws.length) lastText = (await readWidget(page, ws[0]).catch(() => ({ text: lastText }))).text;
  return { ok: false, kind, clicks, ms: Date.now() - t0, lastText };
}
