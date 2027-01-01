// The part of the Turnstile solver that does not depend on how the page is reached: the selectors, the
// widget's DOM snapshot, and the solve loop over a TurnstileSurface. turnstile.ts gives the loop a
// Playwright page; cdp.ts gives it a raw CDP session. Nothing here imports playwright-core.
import { aimPoint, rng } from './human.ts';
import type { Pointer } from './input.ts';

export interface Box { x: number; y: number; width: number; height: number }

export const TURNSTILE_FRAME = /^https:\/\/challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform\/.*turnstile/;
/** Markup only the managed challenge interstitial has. The challenge-platform script on an ordinary page
 *  (bot management's `/scripts/jsd/`) is not one. */
export const CHALLENGE_MARKUP = '#challenge-form, #challenge-stage, script[src*="/cdn-cgi/challenge-platform/"]:not([src*="/scripts/jsd/"])';
/** The interstitial's title, in the languages Cloudflare serves it in most. */
export const CHALLENGE_TITLE = /^(just a moment|un instant|einen moment|attention required)/i;
/** The hidden inputs Turnstile fills with its token on success. */
export const TOKEN_INPUTS = 'input[name="cf-turnstile-response"], input[name="g-recaptcha-response"][id^="cf-chl-widget"]';
/** Turnstile markup on a page whose widget may not have rendered yet. */
export const WIDGET_MARKUP = '.cf-turnstile, [data-sitekey]';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface DomNode {
  nodeId: number; backendNodeId: number; nodeType: number; nodeName: string; nodeValue?: string;
  attributes?: string[]; children?: DomNode[]; shadowRoots?: DomNode[]; contentDocument?: DomNode;
}

const SKIP = new Set(['STYLE', 'SCRIPT', 'HEAD', 'TITLE', 'NOSCRIPT', 'TEMPLATE']);
const HIDDEN_STYLE = /display:\s*none|visibility:\s*hidden/;

/** Visits nodes; `hidden` is true under an inline display:none / visibility:hidden (how the widget switches states). */
export function walk(n: DomNode, fn: (n: DomNode, hidden: boolean) => void, hidden = false) {
  if (SKIP.has(n.nodeName)) return;
  const h = hidden || HIDDEN_STYLE.test(attr(n, 'style') ?? '');
  fn(n, h);
  for (const c of n.children ?? []) walk(c, fn, h);
  for (const c of n.shadowRoots ?? []) walk(c, fn, h);
  if (n.contentDocument) walk(n.contentDocument, fn, h);
}

export const attr = (n: DomNode, k: string) => {
  const a = n.attributes ?? [];
  for (let i = 0; i < a.length; i += 2) if (a[i] === k) return a[i + 1];
  return undefined;
};

export interface WidgetDom {
  /** The checkbox box in page viewport CSS px, when one is rendered. */
  checkbox?: Box;
  /** Visible text of the widget (e.g. "Verify you are human", "Verifying...", "Success!"). */
  text: string;
}

/**
 * The widget's checkbox and visible text from a shadow-piercing DOM snapshot, over any CDP session.
 * `own`: the session is the widget frame's own (out-of-process iframe), whose box model is in the
 * iframe's viewport, so `frameBox` (the iframe's box in the page) is added. Otherwise the session is
 * the page's, and the widget's document is found under the page's root.
 */
export async function widgetFromSnapshot(send: (method: string, params: object) => Promise<unknown>, frameBox: Box, own: boolean): Promise<WidgetDom> {
  const { root } = await send('DOM.getDocument', { depth: -1, pierce: true }) as { root: DomNode };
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
      const { model } = await send('DOM.getBoxModel', { backendNodeId: input.backendNodeId }) as { model: { border: number[]; width: number; height: number } };
      const q = model.border;
      const x = Math.min(q[0], q[6]), y = Math.min(q[1], q[3]);
      // an OOPIF session reports in the iframe's own viewport; a page session in the page's
      checkbox = own ? { x: frameBox.x + x, y: frameBox.y + y, width: model.width, height: model.height }
        : { x, y, width: model.width, height: model.height };
      if (checkbox.width < 4 || checkbox.height < 4) checkbox = undefined;
    } catch { /* not laid out (hidden) */ }
  }
  return { checkbox, text: text.join(' ').replace(/\s+/g, ' ') };
}

/** Where a checkbox sits in a standard 300x65 widget when the DOM cannot be read: 30 px from the left, mid-height. */
export function fallbackCheckbox(w: { box: Box }): Box {
  return { x: w.box.x + 18, y: w.box.y + w.box.height / 2 - 12, width: 24, height: 24 };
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
  /** Stop early (the caller went away); the result reads as a timeout. */
  signal?: AbortSignal;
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

/**
 * What the solver reads from a page. solveTurnstile builds one from a Playwright page; cdp.ts builds
 * one from a raw CDP session that runs no script in the page.
 */
export interface TurnstileSurface<W extends { box: Box } = { box: Box }> {
  isChallengePage(): Promise<boolean>;
  /** The interstitial is gone and the page that replaced it is loaded. */
  challengeCleared(): Promise<boolean>;
  /** The Turnstile token on the page, when the widget has produced one. */
  token(): Promise<string | undefined>;
  /** Visible Turnstile widgets. */
  widgets(): Promise<W[]>;
  readWidget(w: W): Promise<WidgetDom>;
  /** Turnstile markup is on the page, so a widget may still render. */
  hasWidgetMarkup(): Promise<boolean>;
}

async function clickWidget<W extends { box: Box }>(s: TurnstileSurface<W>, w: W, o: SolveOptions, r: () => number): Promise<{ clicked: boolean; text: string }> {
  let dom: WidgetDom = { text: '' };
  try { dom = await s.readWidget(w); } catch (e) { o.log?.(`dom read failed: ${(e as Error).message}`); }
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

/** solveTurnstile on any surface (see TurnstileSurface). */
export async function solveTurnstileOn<W extends { box: Box }>(s: TurnstileSurface<W>, o: SolveOptions): Promise<SolveResult> {
  const t0 = Date.now();
  const timeout = o.timeoutMs ?? 45_000, autoWait = o.autoWaitMs ?? 3_000, perClick = o.perClickMs ?? 8_000;
  const r = rng(o.seed);
  // A read that throws (the document was replaced between two CDP calls, as a challenge's own reload
  // does) counts as "not yet", and the next pass reads again.
  const safe = <T>(p: Promise<T>, d: T) => p.catch(() => d);
  // The interstitial is looked for on every pass until it is seen: a solve sent just after a navigation
  // starts on the page before it (about:blank, or a document still loading), and the page the
  // interstitial is then replaced by has no token, so a kind fixed at the start reported a pass as
  // { ok: false, kind: 'none' }, or gave up on a challenge still verifying.
  let challenge = false;
  const kind = () => (challenge ? 'challenge' : 'turnstile');
  let clicks = 0, lastClick = 0, lastText = '';
  const done = async (): Promise<SolveResult | undefined> => {
    if (!challenge) challenge = await safe(s.isChallengePage(), false);
    if (challenge) {
      // cleared = the site's own page is loaded twice in a row (a navigation in flight reads as "not a challenge")
      if (await safe(s.challengeCleared(), false) && (await sleep(700), await safe(s.challengeCleared(), false))) {
        return { ok: true, kind: 'challenge', clicks, ms: Date.now() - t0, lastText };
      }
    } else {
      const token = await safe(s.token(), undefined);
      if (token) return { ok: true, kind: 'turnstile', token, clicks, ms: Date.now() - t0, lastText };
    }
    return undefined;
  };
  while (Date.now() - t0 < timeout && !o.signal?.aborted) {
    const res = await done();
    if (res) return res;
    const widgets = await s.widgets().catch(() => [] as W[]);
    if (!challenge && widgets.length === 0 && Date.now() - t0 > 10_000 && !(await s.hasWidgetMarkup().catch(() => false))) {
      return { ok: false, kind: 'none', clicks, ms: Date.now() - t0 };
    }
    const now = Date.now();
    if (widgets.length && now - t0 >= autoWait && now - lastClick >= perClick && clicks < (o.maxClicks ?? 3)) {
      const c = await clickWidget(s, widgets[0], o, r).catch((e) => { o.log?.(`click failed: ${(e as Error).message}`); return { clicked: false, text: '' }; });
      lastText = c.text || lastText;
      if (c.clicked) { clicks++; lastClick = Date.now(); }
    }
    await sleep(500);
  }
  const ws = await s.widgets().catch(() => [] as W[]);
  if (ws.length) lastText = (await s.readWidget(ws[0]).catch(() => ({ text: lastText }))).text;
  return { ok: false, kind: kind(), clicks, ms: Date.now() - t0, lastText };
}
