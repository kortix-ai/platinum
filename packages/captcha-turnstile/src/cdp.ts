// The Turnstile solver and CAPTCHA detection on a raw CDP connection: no Playwright, and no script
// run in the page. Every read goes through the DOM and Target domains and every click through
// Input.dispatchMouseEvent, so it works on a connection that refuses Runtime.evaluate, and it never
// asks for cookies or storage. CDP_METHODS lists every method it sends.
//
//   const tab = { send: (m, p, s) => conn.send(m, p, { sessionId: s }), targetId, sessionId };
//   await detectCdp(tab);           // [{ kind: 'turnstile', state: 'unsolved', frame, box, text }]
//   await solveTurnstileCdp(tab);   // { ok, kind, token?, clicks, ms }
//
// `sessionId` is a flat-mode session attached to the tab's page target (Target.attachToTarget with
// flatten: true). Out-of-process frames (a cross-site widget is one under site isolation) get a
// session of their own for the length of one read, and it is detached afterwards.
import type { Point } from './human.ts';
import { CdpInput, type MouseLike, type Pointer } from './input.ts';
import {
  type Box, type DomNode, type SolveOptions, type SolveResult, type TurnstileSurface, type WidgetDom,
  CHALLENGE_MARKUP, CHALLENGE_TITLE, TOKEN_INPUTS, TURNSTILE_FRAME, WIDGET_MARKUP, solveTurnstileOn, widgetFromSnapshot,
} from './core.ts';

/** Sends one CDP command: browser-level without a sessionId, else to that flat-mode session. */
export type CdpSend = (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<any>;

/** One tab: its page target and a flat-mode session attached to it. */
export interface CdpTab { send: CdpSend; targetId: string; sessionId: string }

/** Every CDP method this module sends. A restricted CDP connection must allow these for detect and solve. */
export const CDP_METHODS = [
  'Target.getTargets', 'Target.getTargetInfo', 'Target.attachToTarget', 'Target.detachFromTarget',
  'Page.getFrameTree',
  'DOM.getDocument', 'DOM.querySelector', 'DOM.querySelectorAll', 'DOM.getAttributes', 'DOM.getFrameOwner',
  'DOM.getBoxModel', 'DOM.scrollIntoViewIfNeeded', 'DOM.disable',
  'Input.dispatchMouseEvent',
] as const;

export type ChallengeKind =
  | 'cloudflare_challenge' | 'turnstile' | 'recaptcha_v2' | 'recaptcha_v3' | 'hcaptcha' | 'geetest_v3' | 'geetest_v4';

export interface Challenge {
  kind: ChallengeKind;
  /** solved: the widget shows it passed. unsolved: it waits for a click, a puzzle or a person. unknown: it cannot be read from outside (reCAPTCHA v3 scores invisibly). */
  state: 'unsolved' | 'solved' | 'unknown';
  /** Origin of the frame the challenge lives in (the page's own for the interstitial, reCAPTCHA v3 and GeeTest). */
  frame: string;
  /** Where it is on screen, in viewport CSS px. */
  box?: Box;
  /** The widget's visible text (Turnstile and the interstitial), e.g. "Verify you are human". */
  text?: string;
}

const RECAPTCHA_ANCHOR = /\/recaptcha\/(api2|enterprise)\/anchor/;
const RECAPTCHA_BFRAME = /\/recaptcha\/(api2|enterprise)\/bframe/;
const HCAPTCHA_CHECKBOX = /hcaptcha\.com\/captcha\/v1\/.*frame=checkbox/;
const HCAPTCHA_CHALLENGE = /hcaptcha\.com\/captcha\/v1\/.*frame=challenge/;
const RECAPTCHA_SCRIPTS = 'script[src*="/recaptcha/api.js"], script[src*="/recaptcha/enterprise.js"]';
const RECAPTCHA_V3_RENDER = /render=(?!explicit)[\w-]{20,}/;
const GEETEST_V3 = '.geetest_holder, .geetest_radar_tip, script[src*="static.geetest.com/static/js/fullpage"], script[src*="static.geetest.com/static/js/gt"]';
const GEETEST_V4 = '[class*="geetest_captcha"], .geetest_box, script[src*="gcaptcha4.geetest.com"], script[src*="static.geetest.com/v4/"]';

interface Frame {
  id: string;
  url: string;
  /** An out-of-process frame: its own target, reached through its own session. */
  oopif: boolean;
  parentId?: string;
}

/** A Turnstile widget found over CDP. */
export interface CdpWidget { box: Box; frameId: string; oopif: boolean }

const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };

function boxOf(model: { border: number[]; width: number; height: number }): Box {
  const q = model.border;
  return { x: Math.min(q[0], q[6]), y: Math.min(q[1], q[3]), width: model.width, height: model.height };
}

const visible = (b: Box | undefined): b is Box => !!b && b.width > 20 && b.height > 20;

/** The tab's frames: its own frame tree, plus every out-of-process frame whose parent is one of them. */
async function tabFrames(tab: CdpTab): Promise<{ frames: Frame[]; local: Set<string> }> {
  const { frameTree } = await tab.send('Page.getFrameTree', {}, tab.sessionId);
  const frames: Frame[] = [];
  const local = new Set<string>();
  const visit = (n: any, parentId?: string) => {
    local.add(n.frame.id);
    frames.push({ id: n.frame.id, url: `${n.frame.url}${n.frame.urlFragment ?? ''}`, oopif: false, parentId });
    for (const c of n.childFrames ?? []) visit(c, n.frame.id);
  };
  visit(frameTree);
  const { targetInfos } = await tab.send('Target.getTargets', {});
  const iframes = (targetInfos as Array<{ targetId: string; type: string; url: string; parentFrameId?: string }>).filter((t) => t.type === 'iframe');
  const mine = new Set(local);
  for (let grew = true; grew;) {
    grew = false;
    for (const t of iframes) {
      // parentFrameId is missing before Chromium 120-ish: such a frame is tried, and its box lookup decides
      if (mine.has(t.targetId) || (t.parentFrameId !== undefined && !mine.has(t.parentFrameId))) continue;
      mine.add(t.targetId);
      frames.push({ id: t.targetId, url: t.url, oopif: true, parentId: t.parentFrameId });
      grew = true;
    }
  }
  return { frames, local };
}

/** Runs fn with a session of the out-of-process frame's own, detached afterwards. */
async function withFrameSession<T>(tab: CdpTab, frameId: string, fn: (sessionId: string) => Promise<T>): Promise<T> {
  const { sessionId } = await tab.send('Target.attachToTarget', { targetId: frameId, flatten: true });
  try { return await fn(sessionId); } finally { await tab.send('Target.detachFromTarget', { sessionId }).catch(() => {}); }
}

/** The box of the <iframe> element that holds `frameId`, in the tab's viewport; undefined when it has none. */
async function frameBox(tab: CdpTab, frames: Frame[], local: Set<string>, frameId: string, opts: { scroll?: boolean } = {}, depth = 0): Promise<Box | undefined> {
  if (depth > 3) return undefined;
  const f = frames.find((x) => x.id === frameId);
  const parent = f?.parentId;
  const owner = async (sessionId: string) => {
    const { backendNodeId } = await tab.send('DOM.getFrameOwner', { frameId }, sessionId);
    if (opts.scroll) await tab.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }, sessionId).catch(() => {});
    return boxOf((await tab.send('DOM.getBoxModel', { backendNodeId }, sessionId)).model);
  };
  if (parent === undefined || local.has(parent)) return owner(tab.sessionId).catch(() => undefined);
  // the parent is itself out of process: its own session sees the owner, in the parent's viewport
  const inParent = await withFrameSession(tab, parent, owner).catch(() => undefined);
  const outer = inParent && await frameBox(tab, frames, local, parent, opts, depth + 1);
  return inParent && outer ? { ...inParent, x: outer.x + inParent.x, y: outer.y + inParent.y } : undefined;
}

/** The node id of the first match in the tab's document (0 = none). One DOM.getDocument per call. */
async function query(tab: CdpTab, selector: string, sessionId = tab.sessionId): Promise<number> {
  const { root } = await tab.send('DOM.getDocument', { depth: 0 }, sessionId);
  return (await tab.send('DOM.querySelector', { nodeId: root.nodeId, selector }, sessionId)).nodeId ?? 0;
}

/** Attribute `name` of every match in the tab's document (light DOM, as document.querySelectorAll sees it). */
async function attrsOf(tab: CdpTab, selector: string, name: string, sessionId = tab.sessionId): Promise<string[]> {
  const { root } = await tab.send('DOM.getDocument', { depth: 0 }, sessionId);
  const { nodeIds } = await tab.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector }, sessionId);
  const out: string[] = [];
  for (const nodeId of (nodeIds as number[]) ?? []) {
    const { attributes } = await tab.send('DOM.getAttributes', { nodeId }, sessionId);
    const a = attributes as string[];
    for (let i = 0; i < a.length; i += 2) if (a[i] === name) out.push(a[i + 1]);
  }
  return out;
}

/** `aria-checked` of `selector` inside an out-of-process frame: how reCAPTCHA and hCaptcha show a pass. */
async function checkedIn(tab: CdpTab, f: Frame, selector: string): Promise<Challenge['state']> {
  if (!f.oopif) return 'unknown';
  const v = await withFrameSession(tab, f.id, (sid) => attrsOf(tab, selector, 'aria-checked', sid)).catch(() => null);
  return v === null || !v.length ? 'unknown' : v[0] === 'true' ? 'solved' : 'unsolved';
}

/** A body with content: the document that replaced the interstitial has been parsed. */
async function bodyHasContent(tab: CdpTab): Promise<boolean> {
  const { root } = await tab.send('DOM.getDocument', { depth: 2 }, tab.sessionId);
  const html = (root.children as DomNode[] | undefined)?.find((n) => n.nodeName === 'HTML');
  const body = (html?.children as Array<DomNode & { childNodeCount?: number }> | undefined)?.find((n) => n.nodeName === 'BODY');
  return (body?.childNodeCount ?? 0) > 0;
}

async function isChallenge(tab: CdpTab): Promise<{ challenge: boolean; url: string }> {
  const { targetInfo } = await tab.send('Target.getTargetInfo', { targetId: tab.targetId });
  const url = String(targetInfo?.url ?? '');
  if (CHALLENGE_TITLE.test(String(targetInfo?.title ?? ''))) return { challenge: true, url };
  return { challenge: (await query(tab, CHALLENGE_MARKUP).catch(() => 0)) !== 0, url };
}

/** The solver's view of a tab. `scroll`: bring a widget into view before reading its box (solving does; detecting does not). */
export function cdpSurface(tab: CdpTab, opts: { scroll?: boolean } = {}): TurnstileSurface<CdpWidget> {
  return {
    isChallengePage: async () => (await isChallenge(tab)).challenge,
    challengeCleared: async () => !(await isChallenge(tab)).challenge && await bodyHasContent(tab),
    token: async () => (await attrsOf(tab, TOKEN_INPUTS, 'value')).find((v) => !!v),
    widgets: async () => {
      const { frames, local } = await tabFrames(tab);
      const out: CdpWidget[] = [];
      for (const f of frames) {
        if (!TURNSTILE_FRAME.test(f.url) || f.id === tab.targetId) continue;
        const box = await frameBox(tab, frames, local, f.id, opts);
        if (visible(box)) out.push({ box, frameId: f.id, oopif: f.oopif });
      }
      return out;
    },
    readWidget: (w): Promise<WidgetDom> => w.oopif
      ? withFrameSession(tab, w.frameId, (sid) => widgetFromSnapshot((m, p) => tab.send(m, p as Record<string, unknown>, sid), w.box, true))
      : widgetFromSnapshot((m, p) => tab.send(m, p as Record<string, unknown>, tab.sessionId), w.box, false),
    hasWidgetMarkup: async () => (await query(tab, WIDGET_MARKUP)) !== 0,
  };
}

/** The press's pressure: what an X11 mouse button gives Chromium (Chrome for Testing 159); a CDP
 *  press without one reads 0, which no real mouse gives. The release reads 0 either way. */
export const PRESS_FORCE = 0.5;

/** A mouse on the tab's viewport through Input.dispatchMouseEvent, for CdpInput. */
export function cdpMouse(tab: CdpTab): MouseLike {
  const at: Point = { x: 0, y: 0 };
  let pressed = false;
  const send = (type: string, extra: Record<string, unknown>) =>
    tab.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, ...extra }, tab.sessionId).then(() => undefined);
  return {
    // A move with the button down (a slider's drag) keeps the press's pressure, as an X11 mouse reports it.
    move: (x, y) => { at.x = x; at.y = y; return send('mouseMoved', pressed ? { button: 'left', buttons: 1, force: PRESS_FORCE } : { button: 'none', buttons: 0 }); },
    down: async () => { await send('mousePressed', { button: 'left', buttons: 1, clickCount: 1, force: PRESS_FORCE }); pressed = true; },
    up: async () => { await send('mouseReleased', { button: 'left', buttons: 0, clickCount: 1 }); pressed = false; },
  };
}

/** solveTurnstile over raw CDP, clicking with CdpInput unless `pointer` is given. */
export async function solveTurnstileCdp(tab: CdpTab, o: Omit<SolveOptions, 'pointer'> & { pointer?: Pointer } = {}): Promise<SolveResult> {
  try {
    return await solveTurnstileOn(cdpSurface(tab, { scroll: true }), { ...o, pointer: o.pointer ?? new CdpInput({ mouse: cdpMouse(tab) }, { seed: o.seed }) });
  } finally {
    // the DOM reads left the tab's DOM agent tracking nodes: stop its events on this connection
    await tab.send('DOM.disable', {}, tab.sessionId).catch(() => {});
  }
}

/** Every CAPTCHA the tab shows, with its state, frame and box. Read-only: nothing is clicked or scrolled. */
export async function detectCdp(tab: CdpTab): Promise<Challenge[]> {
  try {
    return await detectOn(tab);
  } finally {
    await tab.send('DOM.disable', {}, tab.sessionId).catch(() => {});
  }
}

async function detectOn(tab: CdpTab): Promise<Challenge[]> {
  const out: Challenge[] = [];
  const s = cdpSurface(tab);
  const { challenge, url } = await isChallenge(tab);
  const { frames, local } = await tabFrames(tab);
  const box = (f: Frame) => frameBox(tab, frames, local, f.id).catch(() => undefined);

  // Turnstile, and the interstitial (which shows a Turnstile widget of its own)
  const widgets = await s.widgets().catch(() => [] as CdpWidget[]);
  const token = challenge ? undefined : await s.token().catch(() => undefined);
  const read = async (w: CdpWidget) => (await s.readWidget(w).catch(() => ({ text: '' }))).text;
  if (challenge) {
    const w = widgets[0];
    out.push({ kind: 'cloudflare_challenge', state: 'unsolved', frame: originOf(url), ...(w ? { box: w.box, text: await read(w) } : {}) });
  } else {
    for (const w of widgets) {
      const text = await read(w);
      const solved = /\bsuccess!?/i.test(text) || (!!token && widgets.length === 1);
      out.push({ kind: 'turnstile', state: solved ? 'solved' : 'unsolved', frame: originOf(frames.find((f) => f.id === w.frameId)?.url ?? ''), box: w.box, text });
    }
  }

  // reCAPTCHA v2: the checkbox frame, or the image challenge open with no visible checkbox (invisible v2)
  let rcAnchor = false;
  for (const f of frames) {
    if (!RECAPTCHA_ANCHOR.test(f.url) || /size=invisible/.test(f.url)) continue;
    const b = await box(f);
    if (!visible(b)) continue;
    rcAnchor = true;
    out.push({ kind: 'recaptcha_v2', state: await checkedIn(tab, f, '#recaptcha-anchor'), frame: originOf(f.url), box: b });
  }
  if (!rcAnchor) {
    for (const f of frames) {
      if (!RECAPTCHA_BFRAME.test(f.url)) continue;
      const b = await box(f);
      if (visible(b)) { out.push({ kind: 'recaptcha_v2', state: 'unsolved', frame: originOf(f.url), box: b }); rcAnchor = true; break; }
    }
  }
  // reCAPTCHA v3: loaded with render=<sitekey> and no checkbox: an invisible score, nothing to click
  if (!rcAnchor && !frames.some((f) => RECAPTCHA_ANCHOR.test(f.url) && !/size=invisible/.test(f.url))) {
    const srcs = await attrsOf(tab, RECAPTCHA_SCRIPTS, 'src').catch(() => [] as string[]);
    if (srcs.some((src) => RECAPTCHA_V3_RENDER.test(src))) out.push({ kind: 'recaptcha_v3', state: 'unknown', frame: originOf(url) });
  }

  // hCaptcha: the checkbox frame; or, for invisible hCaptcha, the challenge frame on screen
  let hc = false;
  for (const f of frames) {
    if (!HCAPTCHA_CHECKBOX.test(f.url)) continue;
    const b = await box(f);
    if (!visible(b)) continue;
    hc = true;
    out.push({ kind: 'hcaptcha', state: await checkedIn(tab, f, '#checkbox'), frame: originOf(f.url), box: b });
  }
  if (!hc) {
    for (const f of frames) {
      if (!HCAPTCHA_CHALLENGE.test(f.url)) continue;
      const b = await box(f);
      if (visible(b)) { out.push({ kind: 'hcaptcha', state: 'unsolved', frame: originOf(f.url), box: b }); break; }
    }
  }

  // GeeTest: widget markup or its loader in the page
  if (await query(tab, GEETEST_V4).catch(() => 0)) out.push({ kind: 'geetest_v4', state: 'unknown', frame: originOf(url) });
  else if (await query(tab, GEETEST_V3).catch(() => 0)) {
    const passed = (await query(tab, '.geetest_radar_success').catch(() => 0)) !== 0;
    out.push({ kind: 'geetest_v3', state: passed ? 'solved' : 'unsolved', frame: originOf(url) });
  }
  return out;
}
