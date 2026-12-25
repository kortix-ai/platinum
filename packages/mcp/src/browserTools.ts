// Browser tools: create a Platinum browser and drive it over CDP, without the
// agent writing CDP or Playwright code.
//
// Lifecycle tools (browser_create/list/get/pause/resume/delete) go through
// @platinum-dev/sdk like every other tool. Page tools (navigate, read, click,
// type, …) speak CDP to the browser over a connection the pool keeps open
// (browserPool.ts). The CDP URL is a full-control credential: no tool returns
// it, and no error message carries it (redact() is the last line of defense).
//
// Groups: read = browser_list/get; manage = browser_create/delete (create
// bills, delete is permanent); exec = everything that drives a page, plus
// pause/resume and browser_captcha_detect; solve = browser_captcha_solve, opt-in
// (solving a CAPTCHA can break a site's terms, and a browser that signs its
// requests with Web Bot Auth never solves one). Driving a page wakes a paused
// browser, so the grant that can wake one can also put it back to sleep. None
// register under --confine-sandbox: a browser is outside the confined sandbox.
//
// Output discipline as elsewhere: page text is paged (offset/limit) and capped
// at MAX_TEXT_BYTES; screenshots are JPEG under a byte cap (one CDP message
// through the preview proxy tops out near 16 MiB, and a model needs far less);
// evaluate results are size-capped inside the page before they cross the wire.
// So are page titles, URLs and element labels (PAGE_TITLE_MAX_CHARS,
// PAGE_URL_MAX_CHARS, ELEMENT_LABEL_MAX_CHARS), and each is cut again before it
// reaches a result (clip), because a page can replace the built-ins those
// scripts call. One value crosses whole: a string that a statement list ends
// in, run in REPL mode (the fallback for a page that refuses eval, or for
// top-level await). CDP hands a primitive over by value and the value cannot
// be wrapped without parsing the code, so it is cut only here.

import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  type Platinum, type Browser, PlatinumError, NotFoundError, ConflictError, PlatinumTimeoutError,
} from '@platinum-dev/sdk';
import { toolErrorMessage } from './errors.js';
import { capBytes, MAX_TEXT_BYTES } from './output.js';
import { CdpClosedError, CdpError, CdpTimeoutError, type CdpConnection, type CdpEvent } from './cdp.js';
import { BrowserPool, BrowserToolError, type BrowserLink } from './browserPool.js';
import { detectCdp, solveTurnstileCdp, type CdpTab, type Challenge } from '@platinum-dev/captcha-turnstile/cdp';

type Permission = 'read' | 'exec' | 'write' | 'manage' | 'solve';

type TextContent = { type: 'text'; text: string };
type ImageContent = { type: 'image'; data: string; mimeType: string };
type ToolResult = {
  content: Array<TextContent | ImageContent>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const text = (t: string): TextContent => ({ type: 'text', text: t });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Decoded JPEG bytes one screenshot may return. */
export const SCREENSHOT_MAX_BYTES = 1_000_000;
/** Tallest full-page capture, in CSS pixels; a longer page is cut there and says so. */
export const FULL_PAGE_MAX_HEIGHT = 8_000;
/** Characters of a JSON-serialised evaluate result returned at most. */
export const EVALUATE_MAX_CHARS = 20_000;
/** Characters of a page title returned at most: Chromium's own tab-title cap
 *  (content::kMaxTitleChars), so every tool reports the same title. */
export const PAGE_TITLE_MAX_CHARS = 4_096;
/** Characters of a page URL returned at most: as long as the longest URL browser_navigate accepts. */
export const PAGE_URL_MAX_CHARS = 8_192;
/** Characters of an element label (tag#id.class) returned at most. */
export const ELEMENT_LABEL_MAX_CHARS = 200;

/** A page-controlled value as a string of at most `max` characters, never cut
 *  inside a surrogate pair; a cut one ends in "…". The page scripts cut one
 *  character past `max`, so a string they cut is marked here. */
function clip(v: unknown, max: number): string {
  const s = typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v);
  if (s.length <= max) return s;
  let end = max - 1;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return `${s.slice(0, end)}…`;
}

export const BROWSERS_OFF =
  'Browsers are not enabled on this Platinum server: every /v1/browsers call answers 404 until the operator '
  + 'turns on flags.browsers_enabled. The browser tools cannot be used here.';

/** Strip anything shaped like a CDP URL or its token from text bound for the model. */
export function redact(s: string): string {
  return s
    .replace(/\bwss?:\/\/[^\s"'<>)]+/gi, '[cdp-url]')
    .replace(/([?&](?:t|token)=)[^&\s"'<>)]+/gi, '$1[redacted]');
}

/** A page script threw, or the page answered something the tool cannot use. */
class PageError extends Error {}

// ── error mapping ───────────────────────────────────────────────────────────

function browserErrorText(e: unknown, browserId?: string): string {
  const b = browserId ? ` ${browserId}` : '';
  if (e instanceof BrowserToolError || e instanceof PageError) return e.message;
  if (e instanceof CdpClosedError) {
    return `${e.message}. The connection to browser${b} dropped; the next call reconnects. `
      + 'If the browser was paused meanwhile, the next call wakes it.';
  }
  if (e instanceof CdpTimeoutError) return `${e.message}. The page or the browser is slow; retry, or raise timeout_ms where the tool has one.`;
  if (e instanceof CdpError) return `The browser rejected the request: ${e.message}`;
  if (e instanceof PlatinumError) {
    if (e instanceof NotFoundError) {
      return browserId
        ? `Browser${b} not found: it was deleted, it belongs to another organization, or browsers are off on this server. `
          + `browser_list shows what exists. ${e.message}`
        : `${BROWSERS_OFF} (${e.message})`;
    }
    if (e instanceof ConflictError && e.code === 'browser_not_running') {
      return `Browser${b} is not running. Call browser_resume (or just drive it: connecting wakes a paused browser). ${e.message}`;
    }
    if (e instanceof ConflictError && e.code === 'browser_not_paused') {
      return `Browser${b} is not paused, so there is nothing to resume. browser_get shows its status. ${e.message}`;
    }
    if (e instanceof ConflictError && e.code === 'in_progress') {
      return `A create with the same idempotency key is still running. Wait a few seconds, then check browser_list. ${e.message}`;
    }
    if (e.code === 'browser_not_ready' || (e.status === 503 && /browser/.test(e.message) && e.code !== 'browser_template_unavailable')) {
      // The client already retried this as long as the server's Retry-After said to.
      return `Browser${b} is not ready to take a connection yet (${e.status}): Chromium is starting or restarting `
        + `(browser_get then reads unresponsive). Wait a few seconds and call again; if it persists, pause and resume it. ${e.message}`;
    }
    if (e.code === 'browser_template_unavailable') {
      return `The browser image is still being built on this server (503). Wait a minute and create again. ${e.message}`;
    }
    if (e.code === 'browser_init_failed') {
      return `Chromium did not become ready, and Platinum cleaned the browser up (500). Create it again; `
        + `if it keeps failing, the browser service is degraded. ${e.message}`;
    }
    if (e instanceof PlatinumTimeoutError) {
      return `${e.message} The operation may still be running server-side: check browser_list before repeating a create.`;
    }
  }
  return toolErrorMessage(e);
}

// ── page plumbing ───────────────────────────────────────────────────────────

interface Page { targetId: string; sessionId: string }

async function session(link: BrowserLink, targetId: string): Promise<string> {
  const known = link.sessions.get(targetId);
  if (known) return known;
  const { sessionId } = await link.conn.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  link.sessions.set(targetId, sessionId);
  await link.conn.send('Page.enable', {}, { sessionId });
  await link.conn.send('Page.setLifecycleEventsEnabled', { enabled: true }, { sessionId }).catch(() => {});
  return sessionId;
}

interface TargetInfo { targetId: string; type: string; url: string; title: string; openerId?: string }

async function pageTargets(link: BrowserLink): Promise<TargetInfo[]> {
  const { targetInfos } = await link.conn.send<{ targetInfos: TargetInfo[] }>('Target.getTargets');
  return targetInfos.filter((t) => t.type === 'page');
}

/**
 * Wait until `targetId` is no longer listed, up to `withinMs`; false if it still is then.
 *
 * Target.closeTarget answers before Chromium has removed the target, so a
 * Target.getTargets right after can still list it. CI 2026-11-20 (tests / mcp on
 * main 00373491a): two tabs closed, each answered `closed`, and the next
 * browser_tab_list saw 3 tabs instead of 1. An agent that closes a tab and lists
 * them must not see it open.
 */
export async function untilTargetGone(
  list: () => Promise<{ targetId: string }[]>,
  targetId: string,
  withinMs = 2_000,
  sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<boolean> {
  const end = Date.now() + withinMs;
  for (;;) {
    if (!(await list()).some((t) => t.targetId === targetId)) return true;
    if (Date.now() >= end) return false;
    await sleep(25);
  }
}

/** The tab the tools act on: the current one, else the first open tab, else a new blank one. */
async function activePage(link: BrowserLink, notes: string[]): Promise<Page> {
  const pages = await pageTargets(link);
  let t = pages.find((p) => p.targetId === link.currentTarget);
  if (!t) {
    if (link.currentTarget) notes.push(`tab ${link.currentTarget} is gone`);
    t = pages[0];
    if (!t) {
      const { targetId } = await link.conn.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
      t = { targetId, type: 'page', url: 'about:blank', title: '' };
      notes.push(`the browser had no open tab; opened ${targetId}`);
    } else if (link.currentTarget || pages.length > 1) {
      notes.push(`acting on tab ${t.targetId}`);
    }
    link.currentTarget = t.targetId;
  }
  return { targetId: t.targetId, sessionId: await session(link, t.targetId) };
}

/** Run an expression in the page and return its JSON value. A throw becomes a PageError. */
async function evalIn<T = any>(conn: CdpConnection, page: Page, expression: string, timeoutMs = 15_000): Promise<T> {
  const r = await conn.send<{ result?: { value?: unknown }; exceptionDetails?: any }>('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  }, { sessionId: page.sessionId, timeoutMs });
  if (r.exceptionDetails) throw new PageError(`The page script threw: ${exceptionText(r.exceptionDetails)}`);
  return r.result?.value as T;
}

function exceptionText(d: any): string {
  const s = String(d?.exception?.description ?? d?.exception?.value ?? d?.text ?? 'unknown error');
  return s.length > 2_000 ? `${s.slice(0, 2_000)}…` : s;
}

/** The tab's URL and title, read from the browser (not the page), so it answers
 *  even while a navigation is pending. An untitled page reports its URL as the
 *  title; that is shown as no title. */
async function where(conn: CdpConnection, page: Page): Promise<{ url: string; title: string }> {
  try {
    const { targetInfo: t } = await conn.send<{ targetInfo: TargetInfo }>('Target.getTargetInfo', { targetId: page.targetId }, { timeoutMs: 5_000 });
    return { url: clip(t.url, PAGE_URL_MAX_CHARS), title: t.title === t.url ? '' : clip(t.title, PAGE_TITLE_MAX_CHARS) };
  } catch (e) {
    if (e instanceof CdpClosedError) throw e;
    return { url: '', title: '' };
  }
}

/** Watch a tab for a navigation the next action starts, and for tabs it opens. */
function watch(conn: CdpConnection, page: Page) {
  const st = { started: false, loaded: false, sameDocument: false, newTabs: [] as string[] };
  const off = conn.on((e: CdpEvent) => {
    if (e.sessionId === page.sessionId) {
      if ((e.method === 'Page.frameStartedLoading' && e.params.frameId === page.targetId)
        || (e.method === 'Page.frameNavigated' && e.params.frame?.id === page.targetId && !e.params.frame?.parentId)) {
        if (!st.started) st.loaded = false;
        st.started = true;
      } else if (e.method === 'Page.navigatedWithinDocument' && e.params.frameId === page.targetId) {
        st.sameDocument = true;
      } else if ((e.method === 'Page.loadEventFired' || (e.method === 'Page.frameStoppedLoading' && e.params.frameId === page.targetId)) && st.started) {
        st.loaded = true;
      }
    } else if (!e.sessionId && e.method === 'Target.targetCreated'
      && e.params.targetInfo?.type === 'page' && e.params.targetInfo.openerId === page.targetId) {
      st.newTabs.push(e.params.targetInfo.targetId);
    }
  });
  return {
    st,
    /** Give the action a moment to start a navigation; if it did, wait for the load (bounded). */
    stop: off,
    async settle(timeoutMs: number): Promise<{ navigated: boolean; loaded: boolean; new_tabs: string[] }> {
      try {
        await sleep(350);
        const deadline = Date.now() + timeoutMs;
        while (st.started && !st.loaded && Date.now() < deadline && !conn.closed) await sleep(100);
        return { navigated: st.started || st.sameDocument, loaded: !st.started || st.loaded, new_tabs: [...st.newTabs] };
      } finally { off(); }
    },
  };
}

type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle';
const LIFECYCLE: Record<WaitUntil, string> = { load: 'load', domcontentloaded: 'DOMContentLoaded', networkidle: 'networkIdle' };

interface NavOutcome {
  url: string; title: string; http_status: number | null; loaded: boolean; error: string | null; elapsed_ms: number;
  /** false: the server had not answered within the timeout, so the tab still shows the previous page. */
  committed: boolean;
}

async function navigate(conn: CdpConnection, page: Page, url: string, waitUntil: WaitUntil, timeoutMs: number): Promise<NavOutcome> {
  const t0 = Date.now();
  const seen = new Set<string>();
  const docs = new Map<string, number>();
  const off = conn.on((e) => {
    if (e.sessionId !== page.sessionId) return;
    if (e.method === 'Page.lifecycleEvent' && e.params.frameId === page.targetId) seen.add(`${e.params.loaderId}:${e.params.name}`);
    else if (e.method === 'Network.responseReceived' && e.params.type === 'Document' && e.params.frameId === page.targetId) {
      docs.set(e.params.loaderId, Number(e.params.response?.status) || 0);
    }
  });
  await conn.send('Network.enable', {}, { sessionId: page.sessionId }).catch(() => {});
  try {
    let r: { loaderId?: string; errorText?: string };
    try {
      r = await conn.send('Page.navigate', { url }, { sessionId: page.sessionId, timeoutMs });
    } catch (e) {
      // No answer from the site within the timeout: report it, do not throw.
      if (!(e instanceof CdpTimeoutError)) throw e;
      const w = await where(conn, page);
      return { ...w, http_status: null, loaded: false, error: null, elapsed_ms: Date.now() - t0, committed: false };
    }
    if (r.errorText) {
      const w = await where(conn, page);
      return { ...w, http_status: null, loaded: false, error: r.errorText, elapsed_ms: Date.now() - t0, committed: false };
    }
    let loaded = !r.loaderId;   // no loaderId: a same-document navigation, already done
    const want = `${r.loaderId}:${LIFECYCLE[waitUntil]}`;
    const deadline = t0 + timeoutMs;
    while (!loaded && Date.now() < deadline) {
      if (seen.has(want)) { loaded = true; break; }
      if (conn.closed) throw new CdpClosedError('CDP connection closed during navigation');
      await sleep(50);
    }
    const w = await where(conn, page);
    return {
      ...w, http_status: r.loaderId ? docs.get(r.loaderId) ?? null : null,
      loaded, error: null, elapsed_ms: Date.now() - t0, committed: true,
    };
  } finally {
    off();
    await conn.send('Network.disable', {}, { sessionId: page.sessionId }).catch(() => {});
  }
}

function navLines(n: NavOutcome, timeoutMs: number, waitUntil: WaitUntil): string[] {
  if (n.error) return [`navigation failed: ${n.error}`, `now at: ${n.url || '(unknown)'}`];
  if (!n.committed) {
    return [`[the site had not answered after ${timeoutMs} ms; the tab still shows the previous page. `
      + 'Retry with a higher timeout_ms, or call browser_wait_for url_contains]', `now at: ${n.url || '(unknown)'}`];
  }
  const lines = [`url: ${n.url}`, `title: ${n.title || '(none)'}`];
  if (n.http_status !== null) lines.push(`http_status: ${n.http_status}`);
  lines.push(n.loaded
    ? `${waitUntil} reached in ${n.elapsed_ms} ms`
    : `[${waitUntil} not reached within ${timeoutMs} ms; the page may still be loading. Read it anyway, or call browser_wait_for]`);
  return lines;
}

// In-page scripts are plain strings (never Function.toString()), so a bundler
// cannot rewrite them into something the page cannot run.

const FIND_SCRIPT = `(sel) => {
  const el = document.querySelector(sel);
  if (!el) return { found: false };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const label = (n) => n ? (n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (typeof n.className === 'string' && n.className.trim() ? '.' + n.className.trim().split(/\\s+/).slice(0, 2).join('.') : '')).slice(0, ${ELEMENT_LABEL_MAX_CHARS + 1}) : null;
  const desc = { tag: label(el), text: String(el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 80) };
  if (r.width === 0 || r.height === 0) return { found: true, visible: false, ...desc };
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const top = document.elementFromPoint(x, y);
  const hit = !!top && (top === el || el.contains(top));
  return { found: true, visible: true, x, y, hit, covered_by: hit ? null : label(top), ...desc };
}`;

async function findElement(conn: CdpConnection, page: Page, selector: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let r: any;
    try {
      r = await evalIn(conn, page, `(${FIND_SCRIPT})(${JSON.stringify(selector)})`);
    } catch (e) {
      if (e instanceof PageError && /SyntaxError|not a valid selector/i.test(e.message)) {
        throw new PageError(`${JSON.stringify(selector)} is not a valid CSS selector.`);
      }
      throw e;
    }
    if (r?.found) return r;
    if (Date.now() >= deadline) {
      throw new PageError(`No element matches ${JSON.stringify(selector)} (waited ${timeoutMs} ms). `
        + 'Check the page with browser_read_page (mode "html" shows the markup), or click by x/y from a screenshot.');
    }
    await sleep(200);
  }
}

async function mouseClick(conn: CdpConnection, page: Page, x: number, y: number, button: string, clickCount: number) {
  const opts = { sessionId: page.sessionId };
  const btn = { left: 1, right: 2, middle: 4 }[button] ?? 1;
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, opts);
  for (let i = 1; i <= clickCount; i++) {
    await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: btn, clickCount: i }, opts);
    await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: i }, opts);
  }
}

// Key definitions for Input.dispatchKeyEvent. Printable single characters are
// built on the fly; everything else must be listed here.
const NAMED_KEYS: Record<string, { code: string; keyCode: number; text?: string; key?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Space: { code: 'Space', keyCode: 32, text: ' ', key: ' ' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
};
const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Shift: 8 };
export const KEY_NAMES = Object.keys(NAMED_KEYS);

function keyDef(name: string): { key: string; code: string; keyCode: number; text?: string } | null {
  const named = Object.keys(NAMED_KEYS).find((k) => k.toLowerCase() === name.toLowerCase());
  if (named) {
    const d = NAMED_KEYS[named];
    return { key: d.key ?? named, code: d.code, keyCode: d.keyCode, text: d.text };
  }
  if ([...name].length !== 1) return null;
  const up = name.toUpperCase();
  const code = /[a-z]/i.test(name) ? `Key${up}` : /[0-9]/.test(name) ? `Digit${name}` : '';
  return { key: name, code, keyCode: /[a-z0-9]/i.test(name) ? up.charCodeAt(0) : 0, text: name };
}

/** Press a key, optionally with modifiers: "Enter", "a", "Shift+Tab", "Control+a". */
async function pressKey(conn: CdpConnection, page: Page, combo: string) {
  const parts = combo === '+' ? ['+'] : combo.split('+').map((p) => p.trim()).filter(Boolean);
  const keyName = parts.pop() ?? '';
  let modifiers = 0;
  for (const m of parts) {
    const bit = MODIFIERS[m.charAt(0).toUpperCase() + m.slice(1).toLowerCase()];
    if (!bit) throw new PageError(`Unknown modifier ${JSON.stringify(m)}: use Alt, Control, Meta or Shift.`);
    modifiers |= bit;
  }
  const def = keyDef(keyName);
  if (!def) throw new PageError(`Unknown key ${JSON.stringify(keyName)}: use a single character or one of ${KEY_NAMES.join(', ')}.`);
  // With Control/Alt/Meta held the key is a shortcut, not text.
  const textOut = modifiers & 7 ? undefined : (modifiers & 8 && def.text && def.text.length === 1 ? def.text.toUpperCase() : def.text);
  const base = { modifiers, key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode };
  const opts = { sessionId: page.sessionId };
  await conn.send('Input.dispatchKeyEvent', { type: textOut ? 'keyDown' : 'rawKeyDown', ...base, ...(textOut ? { text: textOut, unmodifiedText: textOut } : {}) }, opts);
  await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, opts);
}

const READ_SCRIPT = `(mode, sel, off, lim) => {
  const root = sel ? document.querySelector(sel) : (document.body || document.documentElement);
  if (!root) return { missing: true };
  let s;
  if (mode === 'html') s = sel ? root.outerHTML : document.documentElement.outerHTML;
  else if (mode === 'links') {
    const out = []; let i = 0;
    for (const a of root.querySelectorAll('a[href]')) {
      const r = a.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const t = String(a.innerText || a.getAttribute('aria-label') || a.title || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
      out.push('[' + (++i) + '] ' + (t || '(no text)') + ' -> ' + a.href);
    }
    s = out.join('\\n');
  } else {
    s = String(root.innerText || '').replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  }
  let end = Math.min(s.length, off + lim);
  if (end < s.length && end > off) { const c = s.charCodeAt(end - 1); if (c >= 0xd800 && c <= 0xdbff) end--; }
  return { url: String(location.href).slice(0, ${PAGE_URL_MAX_CHARS + 1}), title: String(document.title).slice(0, ${PAGE_TITLE_MAX_CHARS + 1}),
    total: s.length, slice: off < s.length ? s.slice(off, end) : '' };
}`;

/** In the page: a value as { type, total, json (cut at `cap`), note }, DOM nodes shown as <tag>. */
const SERIALIZE = (cap: number) => `(v) => {
  const type = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
  let s, note = null;
  try {
    s = JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString()
      : (typeof Node !== 'undefined' && x instanceof Node) ? '<' + (x.nodeName || 'node').toLowerCase() + '>' : x);
  } catch (e) { note = 'not JSON-serialisable (' + String(e && e.message).slice(0, 500) + '); shown with String()'; }
  if (s === undefined) s = String(v);
  return { type, total: s.length, json: s.slice(0, ${cap}), note };
}`;

const EVAL_WRAPPER = (src: string, cap: number) => `(async () => {
  let v = (0, eval)(${JSON.stringify(src)});
  if (v && typeof v.then === 'function') v = await v;
  return (${SERIALIZE(cap)})(v);
})()`;

/** `src` run as one expression, without eval (the debugger compiles it, so a
 *  page's CSP does not apply) and with await allowed; its value serialised in the page. */
const EXPRESSION_WRAPPER = (src: string, cap: number) => `(async () => {
  const v = await (async () => (
${src}
))();
  return (${SERIALIZE(cap)})(v);
})()`;
/** Compiles exactly when EXPRESSION_WRAPPER(src) does, and runs nothing. */
const EXPRESSION_PROBE = (src: string) => `void (async () => (
${src}
))`;

// ── registration ────────────────────────────────────────────────────────────

export function registerBrowserTools(
  server: McpServer,
  client: Platinum,
  opts: { can: (p: Permission) => boolean; pool: BrowserPool },
): void {
  const { can, pool } = opts;
  const browserId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, 'invalid browser id')
    .describe('Browser id (brw_…), from browser_create or browser_list.');
  const profileId = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, 'invalid profile id');
  const tabId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, 'invalid tab id')
    .describe('Tab id, from browser_tab_list or browser_tab_new.');
  const timeoutMs = (def: number, max = 120_000) => z.number().int().min(100).max(max).default(def);

  const rowShape = {
    id: z.string(), name: z.string().nullable(), status: z.string(), region: z.string().nullable(), headful: z.boolean(),
    idle_timeout_minutes: z.number().int().nullable(), last_error: z.string().nullable(),
    created_at: z.string().nullable(),
    // The saved profile it started from, and whether it saves back into it at every stop.
    profile_id: z.string().nullable(), persist: z.boolean(),
    // The proxy as the API reads it back: never its username or password.
    proxy: z.object({
      type: z.string(), server: z.string().nullable(), authenticated: z.boolean(), exit_ip: z.string().nullable(),
      country: z.string().nullable(), timezone: z.string().nullable(), locale: z.string().nullable(),
      // A managed proxy with targeting only: what was asked, and where the exit lookup placed it.
      state: z.string().nullable().optional(), city: z.string().nullable().optional(), asn: z.number().int().nullable().optional(),
      network: z.string().optional(), strict_target: z.boolean().optional(), exit_city: z.string().nullable().optional(),
      exit_region: z.string().nullable().optional(), exit_asn: z.number().int().nullable().optional(),
      exit_in_target: z.boolean().nullable().optional(),
    }).nullable().optional(),
  };
  const row = (b: Browser) => ({
    id: b.id, name: b.name ?? null, status: String(b.status), region: b.region ?? null, headful: b.headful === true,
    idle_timeout_minutes: typeof b.idle_timeout_minutes === 'number' ? b.idle_timeout_minutes : null,
    last_error: b.last_error ?? null, created_at: b.created_at ?? null,
    profile_id: b.profile_id ?? null, persist: b.persist === true,
    proxy: b.proxy ?? null,
  });
  const rowLine = (r: ReturnType<typeof row>) =>
    `${r.id}  ${r.status.padEnd(9)} ${(r.name ?? '-').padEnd(20)} ${r.region ?? ''}`
    + `${r.headful ? '  headful' : ''}`
    + `${r.idle_timeout_minutes ? `  pauses after ${r.idle_timeout_minutes}m idle` : '  never auto-pauses'}`
    + `${r.persist ? `  saves into ${r.profile_id} at every stop` : ''}`
    + `${r.last_error ? `  error: ${r.last_error}` : ''}`;

  // browser_get's cost guardrails: the API's usage estimate and the maximum run time, as it reads them.
  const usageShape = {
    expires_at: z.string().nullable().optional(),
    max_duration_minutes: z.number().int().nullable().optional(),
    on_expire: z.string().nullable().optional(),
    usage: z.object({
      running_seconds: z.number(), egress_bytes: z.number(), residential_bytes: z.number(), estimated_cost_usd: z.number(),
      // With the org's browserAccounts grant: true once a deleted browser's usage no longer changes.
      final: z.boolean().optional(),
    }).nullable().optional(),
  };
  const usageOf = (b: Browser) => {
    const u = (b as { usage?: Record<string, unknown> }).usage;
    const num = (v: unknown) => (typeof v === 'number' ? v : 0);
    return {
      expires_at: b.expires_at ?? null,
      max_duration_minutes: typeof b.max_duration_minutes === 'number' ? b.max_duration_minutes : null,
      on_expire: b.on_expire ?? null,
      usage: u ? { running_seconds: num(u.running_seconds), egress_bytes: num(u.egress_bytes), residential_bytes: num(u.residential_bytes),
        estimated_cost_usd: num(u.estimated_cost_usd), ...(typeof u.final === 'boolean' ? { final: u.final } : {}) } : null,
    };
  };
  const usageLine = (r: ReturnType<typeof usageOf>) => [
    ...(r.usage ? [`ran ${Math.round(r.usage.running_seconds / 60)} min, sent ${(r.usage.egress_bytes / 2 ** 20).toFixed(1)} MiB `
      + `(${(r.usage.residential_bytes / 2 ** 20).toFixed(1)} MiB residential), about $${r.usage.estimated_cost_usd.toFixed(4)}`
      + `${r.usage.final ? ' in all (final: it no longer changes)' : ' so far (an estimate)'}`] : []),
    ...(r.expires_at ? [`${r.on_expire === 'delete' ? 'deleted' : 'paused'} at ${r.expires_at}: it runs at most ${r.max_duration_minutes} min in one go`] : []),
  ];

  const fail = (e: unknown, id?: string): ToolResult => ({
    content: [text(`Error: ${redact(browserErrorText(e, id))}`)], isError: true,
  });

  /** A per-id 404 is ambiguous; one list call says whether browsers are off. */
  async function failWithOffCheck(e: unknown, id?: string): Promise<ToolResult> {
    if (e instanceof NotFoundError && id) {
      try { await client.browsers.list({ limit: 1 }); } catch (le) {
        if (le instanceof NotFoundError) return fail(new BrowserToolError(BROWSERS_OFF));
      }
    }
    return fail(e, id);
  }

  const out = (notes: string[], lines: string[], structured: Record<string, unknown>, extra: ImageContent[] = []): ToolResult => ({
    content: [...extra, text([...notes.map((n) => `[${n}]`), ...lines].join('\n'))],
    structuredContent: structured,
  });

  /** Run fn against the browser's current tab. retry: re-run once on a dropped
   *  connection (only for calls that are safe to repeat). */
  async function drive<T>(id: string, notes: string[], retry: boolean,
    fn: (link: BrowserLink, page: Page) => Promise<T>): Promise<T> {
    const once = async () => {
      const link = await pool.link(client, id, notes);
      const page = await activePage(link, notes);
      return fn(link, page);
    };
    try {
      return await once();
    } catch (e) {
      if (!(e instanceof CdpClosedError)) throw e;
      if (!retry) {
        throw new BrowserToolError(`The CDP connection to browser ${id} dropped during the action, so it may or may not `
          + 'have taken effect. Check with browser_read_page or browser_screenshot before repeating it; the next call reconnects.');
      }
      notes.push('the CDP connection dropped mid-call; reconnected and retried once');
      return once();
    }
  }

  // ═══ Lifecycle ═══════════════════════════════════════════════════════════

  if (can('manage')) server.registerTool('browser_create', {
    title: 'Create browser',
    description:
      'Create a Platinum browser: a headless Chromium (or headful, with headful: true) with its own persistent profile, in its own sandbox. '
      + 'It BILLS like a running sandbox (2 vCPU, 2 GB) from now until it is paused or deleted: pause it '
      + '(browser_pause) when you stop using it and delete it (browser_delete) when the task is done. '
      + 'Returns the browser id; drive it with browser_navigate, browser_read_page, browser_click and the other '
      + 'browser_* tools, which connect for you (no CDP URL is ever shown). Takes up to a minute or two. '
      + 'NEVER call this twice for one intended browser: if the result is unclear, check browser_list.',
    inputSchema: {
      name: z.string().min(1).max(64).optional().describe('Display label.'),
      idle_timeout_minutes: z.number().int().min(0).max(43_200).default(15)
        .describe('Pause by itself after this many idle minutes (default 15 here; 0 = never, so it bills until you pause or delete it). '
          + 'Driving it again wakes it.'),
      region: z.string().min(1).max(64).optional().describe("Region, e.g. 'fr-par'. Omit for the default."),
      country: z.string().length(2).optional()
        .describe("ISO country code (e.g. 'DE') the browser's languages and timezone match. Omit for the proxy's country, else the exit's (with the exit's timezone); with no proxy, US English in the timezone of the browser's region."),
      proxy: z.union([
        z.object({
          type: z.literal('managed'),
          country: z.string().regex(/^[A-Za-z]{2}$/).optional().describe("Exit country, ISO 3166-1 alpha-2, e.g. 'US'."),
          state: z.string().max(16).optional().describe("Exit state or region, ISO 3166-2, e.g. 'US-CA'. Sets the timezone where it names one."),
          city: z.string().max(200).optional().describe("Exit city as commonly spelled in English, e.g. 'New York'. Needs a country or a state."),
          asn: z.union([z.number().int().min(1), z.string().max(16)]).optional().describe("Exit network's autonomous system number, e.g. 7922 or 'AS7922'."),
          network: z.enum(['residential', 'mobile']).optional().describe("Exit pool: 'residential' (default) or 'mobile' (mobile carriers)."),
          strict_target: z.boolean().optional().describe('true: fail the create when the exit lookup places the exit outside the state or city, '
            + 'instead of reporting it. Only when the user asks for it; needs a state or a city.'),
        }).strict(),
        z.object({
          type: z.literal('custom').optional(),
          server: z.string().min(1).max(1024).describe("The user's own proxy: 'http://host:port', 'https://host:port' or 'socks5://host:port'."),
          username: z.string().max(255).optional(),
          password: z.string().max(255).optional(),
          country: z.string().regex(/^[A-Za-z]{2}$/).optional().describe("Country the browser presents as (timezone and languages), e.g. 'DE'. It routes nothing: the exit is wherever this proxy goes. Omitted, it is looked up through the proxy."),
        }).strict(),
      ]).optional().describe(
        "Route the browser through a proxy. {type:'managed', country:'US'} is Platinum's residential proxy (billed per GiB, "
        + "needs an org that has bought credits), targeted further with state, city, asn or network:'mobile' only when the user asks "
        + "(a combination the deployment's providers do not serve is refused, saying which); {server, username, password} is the user's own. Only pass credentials the "
        + 'user gave you for this. The timezone and languages follow the proxy country, else the exit country; WebRTC cannot leak around it. '
        + 'Reads never show the credentials.'),
      headful: z.boolean().optional()
        .describe('Run a real Chromium window on a virtual 1920x1080 display instead of headless Chromium: a page sees a '
          + 'desktop browser (screen size, fonts, WebGL). Same size and billing. Omit for headless.'),
      web_bot_auth: z.boolean().optional().describe('Sign every request the browser sends (Web Bot Auth), so sites that '
        + 'verify signed agents recognise it as an automated agent. It says the browser is automated: leave it off unless the user asks.'),
      cdp_access: z.enum(['full', 'restricted']).optional().describe('restricted: every CDP client of the browser, these tools '
        + 'included, can drive its pages but cannot read its cookies, request bodies or files. Fixed at create; default full.'),
      console_events: z.boolean().optional().describe('true: CDP clients get the page\'s console calls and uncaught errors, and pages can '
        + 'tell a client is attached (sites flag "developer tools open"). Off by default, so sites cannot tell. Fixed at create.'),
      profile_id: profileId.optional().describe('A saved profile (bpf_…) to start from, signed in: its cookies and localStorage, or its whole profile directory. '
        + 'Sealed profiles are refused here: these tools read cookies over CDP.'),
      persist: z.boolean().optional().describe('With profile_id: every pause, delete, idle pause and maximum-run-time stop saves the browser into '
        + 'the profile first, so the next browser from it starts where this one left off. The browser holds the profile until it is deleted '
        + '(any other browser from it gets profile_in_use naming this one); omit it to only read the profile.'),
      // Offered only with the opt-in solve group, as browser_captcha_solve is.
      ...(can('solve') ? {
        solve_captchas: z.boolean().optional().describe('The browser clicks Cloudflare Turnstile and challenge checkboxes itself while '
          + 'you work. Use it only when the user asked you to get past CAPTCHAs: sites\' terms may forbid automated solving. '
          + 'Not with web_bot_auth. Fixed at create; default off.'),
        captcha: z.object({
          solve: z.enum(['auto', 'manual', 'off']).describe('auto (recommended): the browser solves the CAPTCHAs it meets by itself, billed per success, and you make no CAPTCHA call. manual: only browser_captcha_solve_billed asks.'),
          max_solves: z.number().int().min(1).max(100000).optional().describe('At most this many solves in the browser\'s life.'),
          max_spend_usd: z.number().min(0.001).max(10000).optional().describe('At most this much spent on solves in the browser\'s life.'),
        }).optional().describe('Solve CAPTCHAs with a paid solver (each success is billed; failures are free). Granted per organization. '
          + 'Use it only when the user asked you to get past CAPTCHAs: sites\' terms may forbid automated solving. Fixed at create.'),
      } : {}),
      credentials: z.array(z.string().min(1).max(128)).min(1).max(20).optional().describe('Names of the org\'s saved logins '
        + '(browser_credential_list) this browser may sign in with through browser_login. The browser is then created with restricted CDP.'),
      start_url: z.string().min(1).max(4096).regex(/^https?:\/\//i, 'an http or https URL').optional()
        .describe('An http(s) URL the browser opens before it is returned, so no browser_navigate is needed first. The create returns '
          + 'once the page committed (its response arrived); it may still be loading. A page that fails to open fails the create (start_url_failed).'),
    },
    outputSchema: { ...rowShape },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async ({ name, idle_timeout_minutes, region, country, proxy, headful, web_bot_auth, cdp_access, console_events, solve_captchas, captcha, credentials, start_url, profile_id, persist }, extra) => {
    try {
      // A sealed profile's state never reaches a client that reads cookies over CDP, as these tools do.
      if (profile_id && (await client.browsers.profiles.get(profile_id)).exportable === false) {
        return fail(new BrowserToolError(`Profile ${profile_id} is sealed (exportable: false): these browser tools read cookies over CDP, `
          + 'so they do not start or load sealed profiles. Start the browser through the API or SDK, ideally with cdp_access "restricted".'));
      }
      // One idempotency key per call: the SDK's own retries of this POST cannot
      // make a second browser.
      const b = await client.browsers.create({
        name, idle_timeout_minutes, region, proxy, headful, web_bot_auth, cdp_access, console_events, profile_id, persist, credentials, ...(country ? { fingerprint: { country } } : {}),
        ...(can('solve') && solve_captchas !== undefined ? { solve_captchas } : {}),
        ...(start_url ? { start_url } : {}),
        ...(can('solve') && captcha !== undefined ? { captcha } : {}),
        idempotencyKey: `mcp-${randomUUID()}`, signal: extra.signal,
      });
      pool.remember(client, b.id, b.cdp_url, b.cdp_url_expires_at);
      const r = row(b);
      const idle = r.idle_timeout_minutes ? `pauses itself after ${r.idle_timeout_minutes}m idle` : 'never pauses by itself';
      const hint = r.status === 'unresponsive' ? ['Chromium is not answering yet; it restarts by itself and page tools wait for it'] : [];
      const via = r.proxy ? `, via ${r.proxy.type === 'managed' ? 'the residential proxy' : r.proxy.server}`
        + `${r.proxy.exit_ip ? ` (exit ${r.proxy.exit_ip}${r.proxy.exit_city ? `, ${r.proxy.exit_city}` : ''}${r.proxy.country ? `, ${r.proxy.country}` : ''})` : ''}`
        + `${r.proxy.exit_in_target === false ? ' [the exit lookup places it outside the state, city or ASN asked for]' : ''}` : '';
      return out(hint, [`created ${r.headful ? 'headful ' : ''}browser ${r.id} (${r.status})${r.region ? ` in ${r.region}` : ''}${via}`
        + (start_url ? `, on ${start_url}` : ''),
        `[bills while running; ${idle}. browser_pause to stop billing, browser_delete when done]`], r);
    } catch (e) {
      return fail(e);
    }
  });

  if (can('read')) server.registerTool('browser_list', {
    title: 'List browsers',
    description:
      "List your org's browsers (id, name, status). Use it to recover a browser id and to find browsers left "
      + 'running: a running browser bills until it is paused or deleted. Says so plainly when browsers are off on this server.',
    inputSchema: {
      limit: z.number().int().min(1).max(200).default(25),
      offset: z.number().int().min(0).max(1_000_000).default(0),
    },
    outputSchema: {
      browsers: z.array(z.object(rowShape)), shown: z.number().int(), total: z.number().int(),
      has_more: z.boolean(), next_offset: z.number().int().nullable(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ limit, offset }) => {
    try {
      const page = await client.browsers.list({ limit, offset });
      const rows = page.rows.map(row);
      const next = page.has_more ? offset + rows.length : null;
      const head = next !== null ? [`[showing ${rows.length} of ${page.total}; re-call with offset=${next} for more]`] : [];
      return out(head, rows.length ? rows.map(rowLine) : ['(no browsers)'],
        { browsers: rows, shown: rows.length, total: page.total, has_more: page.has_more, next_offset: next });
    } catch (e) {
      return fail(e);
    }
  });

  if (can('read')) server.registerTool('browser_get', {
    title: 'Get browser',
    description: 'Show one browser: status (starting, running, unresponsive, pausing, paused, resuming, failed, deleting, deleted, or a newer one), '
      + 'idle timeout, and the last error of a failed or unresponsive browser. Unresponsive: the sandbox runs but Chromium '
      + 'is not answering; its server restarts by itself within seconds (open tabs are lost), and page tools wait for it. '
      + 'Also what it has used and about what it has cost so far, and when its maximum run time pauses it.',
    inputSchema: { browser_id: browserId },
    outputSchema: { ...rowShape, ...usageShape },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ browser_id }) => {
    try {
      const b = await client.browsers.get(browser_id);
      const r = row(b);
      const u = usageOf(b);
      return out([], [rowLine(r), ...usageLine(u)], { ...r, ...u });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  if (can('exec')) server.registerTool('browser_pause', {
    title: 'Pause browser',
    description:
      'Pause a browser: it stops billing for compute and keeps its profile on disk. Closes every CDP connection. '
      + 'Open tabs, unsaved session cookies and logins that depend on them may NOT survive a pause. '
      + 'Driving it again (any page tool) or browser_resume wakes it.',
    inputSchema: { browser_id: browserId },
    outputSchema: { ...rowShape },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ browser_id }) => {
    try {
      pool.forget(client, browser_id);
      const r = row(await client.browsers.pause(browser_id));
      return out([], [`paused browser ${r.id} (${r.status})`], r);
    } catch (e) {
      if (e instanceof ConflictError && e.code === 'browser_not_running') {
        try {
          const r = row(await client.browsers.get(browser_id));
          if (r.status === 'paused' || r.status === 'pausing') return out(['already paused'], [rowLine(r)], r);
        } catch { /* fall through to the conflict */ }
      }
      return failWithOffCheck(e, browser_id);
    }
  });

  if (can('exec')) server.registerTool('browser_resume', {
    title: 'Resume browser',
    description:
      'Resume a paused browser and wait until Chromium answers (it bills again from now). Optional: every page '
      + 'tool wakes a paused browser by itself; call this to wake it ahead of time.',
    inputSchema: { browser_id: browserId },
    outputSchema: { ...rowShape },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ browser_id }) => {
    try {
      pool.forget(client, browser_id);
      const b = await client.browsers.resume(browser_id);
      pool.remember(client, browser_id, b.cdp_url, b.cdp_url_expires_at);
      const r = row(b);
      return out([], [`resumed browser ${r.id} (${r.status}); it bills while running`], r);
    } catch (e) {
      if (e instanceof ConflictError && e.code === 'browser_not_paused') {
        try {
          const r = row(await client.browsers.get(browser_id));
          if (r.status === 'running') return out(['already running'], [rowLine(r)], r);
        } catch { /* fall through */ }
      }
      return failWithOffCheck(e, browser_id);
    }
  });

  // ═══ Logins (saved credentials, typed by the browser itself) ═════════════

  if (can('read')) server.registerTool('browser_credential_list', {
    title: 'List saved logins',
    description: "List the org's saved logins for browsers: each one's name, the exact https sites it signs in to, and whether it "
      + 'answers a TOTP code step by itself. The username, password and TOTP secret are never shown, to you or anyone: '
      + 'browser_login has the browser type them. Needs a key with secrets:read; a browsers-only key gets a 403.',
    inputSchema: {
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).max(1_000_000).default(0),
    },
    outputSchema: {
      credentials: z.array(z.object({ id: z.string(), name: z.string(), origins: z.array(z.string()), login_url: z.string().nullable(), has_totp: z.boolean() })),
      total: z.number().int(), has_more: z.boolean(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ limit, offset }) => {
    try {
      const page = await client.browsers.credentials.list({ limit, offset });
      const rows = page.rows.map((c) => ({ id: c.id, name: c.name, origins: c.origins, login_url: c.login_url, has_totp: c.has_totp }));
      return out(page.has_more ? [`showing ${rows.length} of ${page.total}; re-call with offset=${offset + rows.length} for more`] : [],
        rows.length ? rows.map((c) => `${c.name}  ${c.origins.join(' ')}${c.has_totp ? '  (TOTP)' : ''}`) : ['(no saved logins)'],
        { credentials: rows, total: page.total, has_more: page.has_more });
    } catch (e) {
      return fail(e);
    }
  });

  if (can('exec')) server.registerTool('browser_login', {
    title: 'Sign in with a saved login',
    description: 'Sign the browser in to a site with one of its saved logins (browser_create credentials, or attached later). '
      + 'The browser itself opens the login page in a tab no CDP client can see, types the username, the password and a TOTP '
      + 'code where asked, only on the login\'s exact https origins, and its cookies become the browser\'s: every tab is signed in. '
      + 'You never see or type the password. status: logged_in; no_login_form (already signed in, or the page needs a click to show '
      + 'its form); login_failed (the site refused it; do NOT retry: after 3 refusals in a row the login stops until a person updates '
      + 'it); needs_code (a code the login cannot answer: hand off to the user); other_origin (the page went to a site the login does not name); '
      + 'insecure, unexpected_form or cross_origin_form (the login stopped for safety: tell the user).',
    inputSchema: {
      browser_id: browserId,
      credential: z.string().min(1).max(128).describe('The saved login\'s name (browser_credential_list).'),
    },
    outputSchema: {
      status: z.string(), credential: z.string(), origin: z.string().nullable(),
      typed: z.object({ username: z.boolean(), password: z.boolean(), totp: z.boolean() }), steps: z.number().int(), duration_ms: z.number().int(),
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ browser_id, credential }) => {
    try {
      const r = await client.browsers.login(browser_id, { credential });
      const typed = Object.entries(r.typed).filter(([, v]) => v).map(([k]) => k);
      const next = r.status === 'logged_in' ? ['[the browser is signed in: browser_navigate to the site]']
        : r.status === 'login_failed' ? ['[the site refused the login; do not retry it, tell the user]']
          : r.status === 'needs_code' ? ['[the site asks for a code this login cannot answer: hand off to the user]'] : [];
      return out([], [`${r.status} with ${r.credential}${r.origin ? ` on ${r.origin}` : ''}; typed ${typed.length ? typed.join(', ') : 'nothing'} in ${r.duration_ms} ms`, ...next],
        { status: r.status, credential: r.credential, origin: r.origin, typed: r.typed, steps: r.steps, duration_ms: r.duration_ms });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  if (can('manage')) server.registerTool('browser_delete', {
    title: 'Delete browser',
    description: 'Delete a browser with its sandbox and its profile, permanently (no export). It stops billing. '
      + 'Safe to repeat: a browser that is already gone counts as deleted.',
    inputSchema: { browser_id: browserId },
    outputSchema: { browser_id: z.string(), deleted: z.boolean() },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ browser_id }) => {
    pool.forget(client, browser_id);
    try {
      await client.browsers.delete(browser_id);
      return out([], [`deleted browser ${browser_id}`], { browser_id, deleted: true });
    } catch (e) {
      if (e instanceof NotFoundError) {
        try { await client.browsers.list({ limit: 1 }); } catch (le) {
          if (le instanceof NotFoundError) return fail(new BrowserToolError(BROWSERS_OFF));
        }
        return out(['not found: already deleted'], [`deleted browser ${browser_id}`], { browser_id, deleted: true });
      }
      return fail(e, browser_id);
    }
  });

  if (can('manage')) server.registerTool('browser_load_profile', {
    title: 'Load profile into browser',
    description: 'Load a saved profile into a running browser, replacing everything it stores: Chromium restarts on the profile '
      + '(open tabs close, page tools reconnect). The browser keeps its fingerprint and proxy exit. A browser created with persist '
      + 'loads only its own profile. Sealed profiles are refused here: these tools read cookies over CDP.',
    inputSchema: { browser_id: browserId, profile_id: profileId.describe('The saved profile (bpf_…) to load.') },
    outputSchema: {
      browser_id: z.string(), profile_id: z.string(), format: z.string(), chromium_restarted: z.boolean(),
      cookie_count: z.number().int(), origins: z.array(z.string()), archive_version: z.number().int().nullable(),
    },
    annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ browser_id, profile_id }) => {
    try {
      // A sealed profile's state never reaches a client that reads cookies over CDP, as these tools do.
      if ((await client.browsers.profiles.get(profile_id)).exportable === false) {
        return fail(new BrowserToolError(`Profile ${profile_id} is sealed (exportable: false): these browser tools read cookies over CDP, `
          + 'so they do not start or load sealed profiles. Load it through the API or SDK instead.'));
      }
      const p = await client.browsers.loadProfile(browser_id, profile_id);
      // Chromium restarted: the pooled CDP link is dead; the next page tool reconnects.
      if (p.chromium_restarted) pool.forget(client, browser_id);
      const r = {
        browser_id, profile_id: p.id, format: p.format, chromium_restarted: p.chromium_restarted === true,
        cookie_count: p.cookie_count, origins: p.origins ?? [], archive_version: p.archive?.version ?? null,
      };
      const what = r.format === 'full' ? `full profile version ${r.archive_version}` : `${r.cookie_count} cookies, ${r.origins.length} origins`;
      return out(r.chromium_restarted ? ['Chromium restarted on the loaded profile: open tabs closed'] : [],
        [`loaded profile ${r.profile_id} into browser ${browser_id}: ${what}`], r);
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  // ═══ Files ═══════════════════════════════════════════════════════════════
  // What the browser's pages downloaded (exec, like every tool that shows page content: a site picks
  // the names and the bytes), and files put in for a page to upload (write; onto a file input, which
  // drives the page, exec as well).
  // The browser keeps every download by itself; these read the API (browsers/files.ts), and only
  // browser_upload's selector touches the page (DOM.setFileInputFiles over the pool's connection).

  const fileName = z.string().min(1).max(255).regex(/^[^/.\x00-\x1f\x7f][^/\x00-\x1f\x7f]*$/, 'one file name: no slash, no leading dot');
  const fileShape = { name: z.string(), size: z.number().int(), mime: z.string(), created_at: z.string(), sha256: z.string() };
  /** Largest download browser_download_read fetches; a bigger one is for the SDK. */
  const DOWNLOAD_READ_MAX = 8 * 1024 * 1024;
  /** Largest file browser_upload takes from a tool call. */
  const UPLOAD_MAX = 8 * 1024 * 1024;

  if (can('exec')) server.registerTool('browser_downloads', {
    title: 'List downloads',
    description: 'List the files the browser\'s pages downloaded (name, size, type, time, sha256), newest first. The browser keeps every '
      + 'download by itself, whatever drives it, through pause and resume, until deleted. Read one with browser_download_read. Needs a running browser.',
    inputSchema: { browser_id: browserId },
    outputSchema: {
      browser_id: z.string(), downloads: z.array(z.object(fileShape)), total_bytes: z.number().int(),
      running: z.array(z.object({ name: z.string(), received_bytes: z.number().int(), total_bytes: z.number().int() })),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ browser_id }) => {
    try {
      const l = await client.browsers.downloads.list(browser_id);
      const rows = l.downloads.slice(0, 200);
      const running = (l.running ?? []).slice(0, 50).map((r) => ({ name: r.name, received_bytes: r.received_bytes, total_bytes: r.total_bytes }));
      const notes = l.downloads.length > rows.length || l.truncated ? [`showing the newest ${rows.length} of ${l.downloads.length}${l.truncated ? '+' : ''}`] : [];
      return out(notes, [
        ...(rows.length ? rows.map((f) => `${f.name}  ${f.size} bytes  ${f.mime}  ${f.created_at}`) : ['(no downloads)']),
        ...running.map((r) => `(still downloading) ${r.name}  ${r.received_bytes}${r.total_bytes ? ` of ${r.total_bytes}` : ''} bytes`),
      ], { browser_id, downloads: rows, total_bytes: l.total_bytes, running });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  if (can('exec')) server.registerTool('browser_download_read', {
    title: 'Read download',
    description: 'Read a file the browser downloaded (browser_downloads lists them): as text when it is UTF-8, else base64. '
      + `Paged: at most limit bytes (default and max ${MAX_TEXT_BYTES}) from offset. Files over ${DOWNLOAD_READ_MAX} bytes are for the SDK `
      + '(browsers.downloads.read). Needs a running browser.',
    inputSchema: {
      browser_id: browserId, name: fileName,
      offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(MAX_TEXT_BYTES).default(MAX_TEXT_BYTES),
    },
    outputSchema: {
      browser_id: z.string(), name: z.string(), size: z.number().int(), mime: z.string(), encoding: z.enum(['utf8', 'base64']),
      offset: z.number().int(), returned: z.number().int(), next_offset: z.number().int().nullable(), content: z.string(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ browser_id, name, offset, limit }) => {
    try {
      const f = (await client.browsers.downloads.list(browser_id)).downloads.find((d) => d.name === name);
      if (!f) return fail(new PageError(`No download named ${JSON.stringify(name)} in browser ${browser_id}. browser_downloads lists them.`));
      if (f.size > DOWNLOAD_READ_MAX) {
        return fail(new PageError(`${name} is ${f.size} bytes, over the ${DOWNLOAD_READ_MAX} this tool reads; fetch it with the SDK (browsers.downloads.read).`));
      }
      const bytes = (await client.browsers.downloads.read(browser_id, name)).subarray(offset, offset + limit);
      let text: string | null = null;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* binary */ }
      const next = offset + bytes.length < f.size ? offset + bytes.length : null;
      const content = text ?? Buffer.from(bytes).toString('base64');
      const notes = [`${name}: ${f.size} bytes, ${f.mime}; bytes ${offset}-${offset + bytes.length}${next !== null ? `, more from offset=${next}` : ''}${text === null ? '; base64' : ''}`];
      return out(notes, [content], {
        browser_id, name, size: f.size, mime: f.mime, encoding: text === null ? 'base64' : 'utf8', offset, returned: bytes.length, next_offset: next, content,
      });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  if (can('write')) server.registerTool('browser_upload', {
    title: 'Upload file to browser',
    description: 'Put a file into the browser for a page to upload, from text (content) or base64 (content_base64), at most '
      + `${UPLOAD_MAX} bytes; a file of the same name is replaced. With selector, also put it on that file input in the current tab, `
      + 'as if a person had chosen it (then submit the form with browser_click). Returns its path in the browser. Needs a running browser.',
    inputSchema: {
      browser_id: browserId, name: fileName,
      content: z.string().max(UPLOAD_MAX).optional().describe('The file as text (UTF-8).'),
      content_base64: z.string().max(Math.ceil(UPLOAD_MAX / 3) * 4).optional().describe('The file as base64, for binary files.'),
      selector: z.string().min(1).max(1_024).optional().describe('A file input, e.g. "input[type=file]" or "#resume". Needs the exec group.'),
    },
    outputSchema: { browser_id: z.string(), ...fileShape, path: z.string(), set_on: z.string().nullable() },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async ({ browser_id, name, content, content_base64, selector }) => {
    if ((content === undefined) === (content_base64 === undefined)) return fail(new PageError('Pass content or content_base64, one of them.'));
    if (selector && !can('exec')) {
      return fail(new PageError('selector drives the page, which needs the exec group, not granted on this server: upload without selector, '
        + 'and set the returned path on the input with a page tool another grant allows.'));
    }
    const bytes = content !== undefined ? new TextEncoder().encode(content) : new Uint8Array(Buffer.from(content_base64!, 'base64'));
    if (bytes.length > UPLOAD_MAX) return fail(new PageError(`The file is ${bytes.length} bytes, over the ${UPLOAD_MAX} this tool takes; upload it with the SDK (browsers.uploads.create).`));
    const notes: string[] = [];
    try {
      const u = await client.browsers.uploads.create(browser_id, name, bytes);
      if (selector) {
        await drive(browser_id, notes, true, async (link, page) => {
          const at = { sessionId: page.sessionId };
          const { root } = await link.conn.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 }, at);
          const { nodeId } = await link.conn.send<{ nodeId: number }>('DOM.querySelector', { nodeId: root.nodeId, selector }, at);
          if (!nodeId) throw new PageError(`No element matches ${JSON.stringify(selector)} in the current tab; the file is uploaded (${u.path}), set it with another selector.`);
          await link.conn.send('DOM.setFileInputFiles', { nodeId, files: [u.path] }, at);
        });
      }
      return out(notes, [`uploaded ${u.name} (${u.size} bytes) to ${u.path}`, ...(selector ? [`set on ${selector} in the current tab`] : [])],
        { browser_id, name: u.name, size: u.size, mime: u.mime, created_at: u.created_at, sha256: u.sha256, path: u.path, set_on: selector ?? null });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  // A live link: a person watches or uses the browser without its CDP URL. In manage: the link is a
  // credential that hands a person the browser's screen (and, in control or drive, its mouse and keys).
  if (can('manage')) server.registerTool('browser_live_url', {
    title: 'Live link for a person',
    description:
      'Make a link a person opens to watch (mode view) or use (control, drive) this browser, without its CDP URL. '
      + 'Give `url` to that person only: anyone holding it has that access until expires_at. '
      + 'allowed_origins (control or drive): while the link is connected, every top-level page in the browser stays on these '
      + 'http(s) origins, e.g. ["https://www.linkedin.com"] for a sign-in; clicks, redirects, form posts, scripts, new tabs and the '
      + 'link\'s own address bar that would leave them are stopped in the browser. Your own browser tools are not limited. '
      + 'allow_subdomains: each origin\'s site and every host under it (sign-ins that hop between hosts of one site).',
    inputSchema: {
      browser_id: browserId,
      mode: z.enum(['view', 'control', 'drive']).optional().describe('view (default): watch. control: also mouse, keys and text. drive: also tabs and an address bar.'),
      ttl_seconds: z.number().int().min(60).max(86400).optional().describe('How long the link opens new connections (default 3600).'),
      allowed_origins: z.array(z.string().max(300)).min(1).max(20).optional().describe('control or drive only: the origins the browser\'s pages may be on while the link is connected.'),
      allow_subdomains: z.boolean().optional().describe('With allowed_origins: allow each origin\'s site and its subdomains.'),
    },
    outputSchema: {
      browser_id: z.string(), link_id: z.string(), mode: z.string(), url: z.string(), expires_at: z.string(),
      origin_rules: z.array(z.string()).nullable(),
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ browser_id, mode, ttl_seconds, allowed_origins, allow_subdomains }) => {
    try {
      const l = await client.browsers.liveUrl(browser_id, {
        ...(mode !== undefined ? { mode } : {}), ...(ttl_seconds !== undefined ? { ttlSeconds: ttl_seconds } : {}),
        ...(allowed_origins !== undefined ? { allowedOrigins: allowed_origins } : {}),
        ...(allow_subdomains !== undefined ? { allowSubdomains: allow_subdomains } : {}),
      });
      const rules = l.origin_rules ?? null;
      return out(
        ['the url is a credential for that person: share it with them only', ...(rules ? [`limited to ${rules.join(', ')}`] : [])],
        [`${l.mode} link ${l.id} for browser ${browser_id}, until ${l.expires_at}:`, l.url],
        { browser_id, link_id: l.id, mode: l.mode, url: l.url, expires_at: l.expires_at, origin_rules: rules },
      );
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  // ═══ CAPTCHAs ═════════════════════════════════════════════════════════════
  // Detect is read-only and in exec. Solve is its own opt-in group: it clicks a
  // challenge on the user's behalf. Both read the page through the DOM and Target
  // domains only (no script runs in the page), with the methods listed in
  // @platinum-dev/captcha-turnstile/cdp CDP_METHODS. Neither returns a token.

  // pageShape and wakeNote are declared with the page tools below; these tools register first (solve without exec).
  const capShape = { browser_id: z.string(), tab_id: z.string(), url: z.string(), title: z.string() };
  const capWake = 'Acts on the current tab unless tab_id names another. Connects for you, and wakes a paused browser.';
  const boxShape = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });
  const challengeShape = z.object({
    kind: z.string(), state: z.string(), frame: z.string(), box: boxShape.nullable(), text: z.string().nullable(), solvable: z.boolean(),
  });
  const SOLVABLE = new Set(['turnstile', 'cloudflare_challenge']);
  const LIVE_VIEW = 'ask a person to solve it in the live view (Platinum dashboard, Browsers, this browser), then call browser_captcha_detect again';
  const WBA_REFUSAL = (id: string) => `Browser ${id} signs its requests with Web Bot Auth: it tells sites it is an automated agent, `
    + 'so it never solves a CAPTCHA (that would evade the site\'s choice to challenge agents). Hand the challenge to a person in the live view, '
    + 'or use a browser created without web_bot_auth where the site allows it.';

  /** The tab a CAPTCHA tool acts on: tab_id when given (the current tab is left as it is), else the current tab. */
  async function captchaPage(link: BrowserLink, tab: string | undefined, notes: string[]): Promise<Page> {
    if (!tab) return activePage(link, notes);
    if (!(await pageTargets(link)).some((t) => t.targetId === tab)) {
      throw new PageError(`No open tab ${tab} in browser ${link.browserId}. browser_tab_list shows the open tabs.`);
    }
    return { targetId: tab, sessionId: await session(link, tab) };
  }

  /** drive() on captchaPage's tab. */
  async function driveTab<T>(id: string, tab: string | undefined, notes: string[], retry: boolean,
    fn: (link: BrowserLink, page: Page) => Promise<T>): Promise<T> {
    const once = async () => {
      const link = await pool.link(client, id, notes);
      return fn(link, await captchaPage(link, tab, notes));
    };
    try {
      return await once();
    } catch (e) {
      if (!(e instanceof CdpClosedError)) throw e;
      if (!retry) {
        throw new BrowserToolError(`The CDP connection to browser ${id} dropped during the solve, so it may have clicked. `
          + 'Check with browser_captcha_detect before repeating it; the next call reconnects.');
      }
      notes.push('the CDP connection dropped mid-call; reconnected and retried once');
      return once();
    }
  }

  const cdpTab = (link: BrowserLink, page: Page): CdpTab => ({
    send: (method, params, sessionId) => link.conn.send(method, params ?? {}, { sessionId }),
    targetId: page.targetId, sessionId: page.sessionId,
  });

  const challengeRow = (c: Challenge) => ({
    kind: c.kind, state: c.state, frame: clip(c.frame, PAGE_URL_MAX_CHARS),
    box: c.box ? { x: Math.round(c.box.x), y: Math.round(c.box.y), width: Math.round(c.box.width), height: Math.round(c.box.height) } : null,
    text: c.text ? clip(c.text, 300) : null, solvable: SOLVABLE.has(c.kind),
  });

  if (can('exec')) server.registerTool('browser_captcha_detect', {
    title: 'Detect CAPTCHA',
    description: 'Check the current tab (or tab_id) for a CAPTCHA: Cloudflare Turnstile, the Cloudflare challenge page ("Just a moment..."), '
      + 'reCAPTCHA v2/v3, hCaptcha or GeeTest. Returns each one\'s kind, state (unsolved, solved, unknown), frame origin and box. '
      + 'Read-only: it clicks nothing and runs no script in the page. While one is unsolved, stop clicking and typing on the page. '
      + 'Then hand it to a person through the live view, or, where the user allows it, call browser_captcha_solve. ' + capWake,
    inputSchema: { browser_id: browserId, tab_id: tabId.optional() },
    outputSchema: {
      ...capShape, found: z.boolean(), challenges: z.array(challengeShape), web_bot_auth: z.boolean(), solve_enabled: z.boolean(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ browser_id, tab_id }) => {
    const notes: string[] = [];
    try {
      const b = await client.browsers.get(browser_id);
      const wba = b.web_bot_auth === true;
      const r = await driveTab(browser_id, tab_id, notes, true, async (link, page) => {
        const found = await detectCdp(cdpTab(link, page));
        return { page, found, w: await where(link.conn, page) };
      });
      const rows = r.found.map(challengeRow);
      const lines = [`url: ${r.w.url}`, `title: ${r.w.title || '(none)'}`];
      if (!rows.length) lines.push('no CAPTCHA on this tab');
      for (const c of rows) {
        lines.push(`${c.kind}: ${c.state}, frame ${c.frame || '(page)'}`
          + `${c.box ? ` at (${c.box.x}, ${c.box.y}) ${c.box.width}x${c.box.height}` : ''}${c.text ? `: ${JSON.stringify(clip(c.text, 120))}` : ''}`);
      }
      const open = rows.filter((c) => c.state !== 'solved' && c.kind !== 'recaptcha_v3');
      if (open.length) {
        lines.push('[a challenge is waiting: do not click or type on the page until it is gone]');
        if (wba) lines.push(`[this browser signs its requests as an automated agent (web_bot_auth), so it does not solve CAPTCHAs: ${LIVE_VIEW}]`);
        else if (open.some((c) => c.solvable) && can('solve')) lines.push(`[next: browser_captcha_solve can try ${open.filter((c) => c.solvable).map((c) => c.kind).join(', ')} if the user allows automated solving on this site; otherwise ${LIVE_VIEW}]`);
        else lines.push(`[next: ${LIVE_VIEW}${open.some((c) => c.solvable) ? '. browser_captcha_solve is not enabled on this server (the operator grants the solve group)' : ''}]`);
      }
      if (rows.some((c) => c.kind === 'recaptcha_v3')) lines.push('[reCAPTCHA v3 scores the visit invisibly: there is nothing to click or hand off]');
      return out(notes, lines, {
        browser_id, tab_id: r.page.targetId, url: r.w.url, title: r.w.title, found: rows.length > 0, challenges: rows,
        web_bot_auth: wba, solve_enabled: can('solve') && !wba,
      });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  if (can('solve')) server.registerTool('browser_captcha_solve', {
    title: 'Solve CAPTCHA',
    description: 'Try to pass a Cloudflare Turnstile widget or the Cloudflare challenge page on the current tab (or tab_id): it waits for a pass '
      + 'without a click, then clicks the checkbox with human-like mouse movement, up to 3 times. Use it only when the user asked you to get '
      + 'past CAPTCHAs on this site: sites\' terms may forbid automated solving (Amazon\'s do), and the user is responsible for using it where allowed. '
      + 'Refused on a browser created with web_bot_auth. reCAPTCHA, hCaptcha and GeeTest are not solved: hand them to a person in the live view. '
      + 'Headless and headful browsers both pass; from a datacenter IP the widget and the challenge page usually need the click. Returns ok, kind, ms and clicks; never the token. ' + capWake,
    inputSchema: {
      browser_id: browserId, tab_id: tabId.optional(),
      // At most 55 s: the hosted /mcp endpoint answers when the call ends, and its server closes a
      // connection that sends nothing for 60 s (SERVER_IDLE_TIMEOUT_S in apps/api/src/limits.ts).
      timeout_s: z.number().int().min(5).max(55).default(45).describe('Give up after this many seconds (5 to 55, default 45).'),
    },
    outputSchema: {
      ...capShape, ok: z.boolean(), kind: z.string(), ms: z.number().int(), clicks: z.number().int(), widget_text: z.string().nullable(),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  }, async ({ browser_id, tab_id, timeout_s }, extra) => {
    const notes: string[] = [];
    try {
      const b = await client.browsers.get(browser_id);
      if (b.web_bot_auth === true) return fail(new BrowserToolError(WBA_REFUSAL(browser_id)), browser_id);
      const r = await driveTab(browser_id, tab_id, notes, false, async (link, page) => {
        const tab = cdpTab(link, page);
        const seen = await detectCdp(tab);
        const other = seen.filter((c) => !SOLVABLE.has(c.kind) && c.state === 'unsolved');
        if (other.length && !seen.some((c) => SOLVABLE.has(c.kind) && c.state !== 'solved')) {
          throw new PageError(`This tab shows ${other.map((c) => c.kind).join(', ')}, which browser_captcha_solve does not solve `
            + `(it passes Cloudflare Turnstile and the Cloudflare challenge page). Next: ${LIVE_VIEW}.`);
        }
        // Stop the solve loop as soon as the caller goes away or the connection drops.
        const stop = new AbortController();
        const offAbort = () => stop.abort();
        extra.signal?.addEventListener('abort', offAbort, { once: true });
        const offClose = link.conn.onClose(offAbort);
        try {
          const res = await solveTurnstileCdp(tab, { timeoutMs: timeout_s * 1000, signal: stop.signal });
          if (link.conn.closed) throw new CdpClosedError('CDP connection closed during the solve');
          return { page, res, w: await where(link.conn, page) };
        } finally {
          offClose();
          extra.signal?.removeEventListener('abort', offAbort);
        }
      });
      const { res } = r;
      const kind = res.kind === 'challenge' ? 'cloudflare_challenge' : res.kind;
      const widgetText = res.lastText ? clip(res.lastText, 300) : null;
      const lines = [
        res.ok ? `passed ${kind} in ${res.ms} ms with ${res.clicks} click(s)`
          : kind === 'none' ? `no Turnstile widget or Cloudflare challenge appeared on the tab (waited ${res.ms} ms)`
            : `did not pass ${kind} within ${timeout_s} s (${res.clicks} click(s))`,
        `url: ${r.w.url}`, `title: ${r.w.title || '(none)'}`,
      ];
      if (!res.ok && widgetText) lines.push(`widget says: ${JSON.stringify(clip(widgetText, 160))}`);
      if (!res.ok && kind !== 'none') lines.push(`[next: ${LIVE_VIEW}]`);
      return out(notes, lines, {
        browser_id, tab_id: r.page.targetId, url: r.w.url, title: r.w.title,
        ok: res.ok, kind, ms: res.ms, clicks: res.clicks, widget_text: widgetText,
      });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  // The paid solver (docs/browsers-captcha.md): the control plane solves, the page gets the token.
  if (can('solve')) server.registerTool('browser_captcha_solve_billed', {
    title: 'Solve CAPTCHAs with the paid solver',
    description: 'For a browser created with captcha {solve: "manual"} (or "auto", where it is rarely needed): solve the CAPTCHAs open in its pages now '
      + '(reCAPTCHA v2/v3, Turnstile, Cloudflare challenge, AWS WAF, GeeTest) and put the token in the page. Each success is billed; a failure is free. '
      + 'Use it only when the user asked you to get past CAPTCHAs on this site. reCAPTCHA v3 needs the site\'s action name. ' + capWake,
    inputSchema: {
      browser_id: browserId,
      type: z.enum(['recaptcha_v2', 'recaptcha_v3', 'turnstile', 'cloudflare_challenge', 'aws_waf', 'geetest']).optional().describe('Only this kind.'),
      action: z.string().min(1).max(200).optional().describe('reCAPTCHA v3: the action the site asks its token for.'),
    },
    outputSchema: { browser_id: z.string(), captchas: z.array(z.object({ type: z.string(), outcome: z.string(), code: z.string().optional(), ms: z.number().optional() }).passthrough()) },
    annotations: { destructiveHint: true, openWorldHint: true },
  }, async ({ browser_id, type, action }) => {
    try {
      const r = await client.browsers.captcha.solve(browser_id, { type, action });
      const lines = r.captchas.length
        ? r.captchas.map((c) => `${c.type}: ${c.outcome}${c.code ? ` (${c.code})` : ''}`)
        : ['no CAPTCHA was open on the browser\'s pages'];
      return out([], lines, { browser_id, captchas: r.captchas });
    } catch (e) {
      return fail(e, browser_id);
    }
  });

  if (!can('exec')) return;

  // ═══ Page tools ══════════════════════════════════════════════════════════

  const pageShape = { browser_id: z.string(), tab_id: z.string(), url: z.string(), title: z.string() };
  const wakeNote = 'Acts on the current tab (browser_tab_switch changes it). Connects for you, and wakes a paused browser.';

  server.registerTool('browser_navigate', {
    title: 'Navigate browser',
    description: 'Open a URL in the current tab and wait for it to load (bounded by timeout_ms). Returns the final URL '
      + '(after redirects), the title and the HTTP status. A slow page is reported as not loaded, not as an error. ' + wakeNote,
    inputSchema: {
      browser_id: browserId,
      url: z.string().min(1).max(8_192).regex(/^(https?:\/\/|about:blank$)/i, 'an http(s) URL or about:blank').describe('Absolute URL, e.g. https://example.com.'),
      wait_until: z.enum(['load', 'domcontentloaded', 'networkidle']).default('load'),
      timeout_ms: timeoutMs(30_000),
    },
    outputSchema: { ...pageShape, http_status: z.number().int().nullable(), loaded: z.boolean(), error: z.string().nullable() },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async ({ browser_id, url, wait_until, timeout_ms }) => {
    const notes: string[] = [];
    try {
      const { page, n } = await drive(browser_id, notes, true, async (link, page) =>
        ({ page, n: await navigate(link.conn, page, url, wait_until, timeout_ms) }));
      const r = out(notes, navLines(n, timeout_ms, wait_until),
        { browser_id, tab_id: page.targetId, url: n.url, title: n.title, http_status: n.http_status, loaded: n.loaded, error: n.error });
      return n.error ? { ...r, isError: true } : r;
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  server.registerTool('browser_read_page', {
    title: 'Read page',
    description: 'Read the current tab. mode "text" (default): the visible text, as a reader sees it; "links": every visible '
      + 'link as [n] text -> url; "html": the markup. Optional selector reads one element. Paged: at most limit characters '
      + `(and ~${Math.round(MAX_TEXT_BYTES / 1000)} KB) per call; a cut result says which offset to pass next. ` + wakeNote,
    inputSchema: {
      browser_id: browserId,
      mode: z.enum(['text', 'links', 'html']).default('text'),
      selector: z.string().min(1).max(1_024).optional().describe('CSS selector of the element to read; omit for the whole page.'),
      offset: z.number().int().min(0).max(100_000_000).default(0).describe('Character offset to start from (for paging).'),
      limit: z.number().int().min(100).max(MAX_TEXT_BYTES).default(MAX_TEXT_BYTES).describe('Max characters to return.'),
    },
    outputSchema: {
      ...pageShape, mode: z.string(), content: z.string(), offset: z.number().int(),
      total_chars: z.number().int(), truncated: z.boolean(), next_offset: z.number().int().nullable(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ browser_id, mode, selector, offset, limit }) => {
    const notes: string[] = [];
    try {
      const { page, r } = await drive(browser_id, notes, true, async (link, page) => ({
        page,
        r: await evalIn<any>(link.conn, page,
          `(${READ_SCRIPT})(${JSON.stringify(mode)}, ${JSON.stringify(selector ?? null)}, ${offset}, ${limit})`, 30_000),
      }));
      if (r?.missing) return fail(new PageError(`No element matches ${JSON.stringify(selector)}.`), browser_id);
      const url = clip(r.url, PAGE_URL_MAX_CHARS), title = clip(r.title, PAGE_TITLE_MAX_CHARS);
      const capped = capBytes(String(r.slice ?? ''), MAX_TEXT_BYTES);
      const end = offset + capped.text.length;
      const more = end < r.total;
      const next = more ? end : null;
      const head = [...notes.map((n) => `[${n}]`), `url: ${url}`, `title: ${title || '(none)'}`];
      if (offset > r.total) head.push(`[offset ${offset} is past the end (${r.total} characters)]`);
      else if (offset > 0 || more) head.push(`[characters ${offset}–${end} of ${r.total}${more ? `; re-call with offset=${next} for more` : ''}]`);
      if (!r.total) head.push(mode === 'links' ? '[no visible links]' : '[the page has no visible text]');
      return {
        content: [text([...head, '', capped.text].join('\n'))],
        structuredContent: {
          browser_id, tab_id: page.targetId, url, title, mode, content: capped.text, offset,
          total_chars: r.total, truncated: more, next_offset: next,
        },
      };
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  server.registerTool('browser_screenshot', {
    title: 'Screenshot',
    description: 'Screenshot the current tab as a JPEG image. Default: the viewport. full_page captures the whole page, '
      + `cut at ${FULL_PAGE_MAX_HEIGHT} px tall. The image is kept under ${Math.round(SCREENSHOT_MAX_BYTES / 1000)} KB `
      + '(quality, then scale, is lowered to fit). Click at a point you see with browser_click x/y (CSS pixels of the viewport; '
      + 'divide by the reported scale). ' + wakeNote,
    inputSchema: {
      browser_id: browserId,
      full_page: z.boolean().default(false),
      quality: z.number().int().min(10).max(95).default(70).describe('JPEG quality.'),
    },
    outputSchema: {
      ...pageShape, width: z.number().int(), height: z.number().int(), scale: z.number(), bytes: z.number().int(),
      quality: z.number().int(), full_page: z.boolean(), cut_at_height: z.number().int().nullable(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ browser_id, full_page, quality }) => {
    const notes: string[] = [];
    try {
      const shot = await drive(browser_id, notes, true, async (link, page) => {
        const conn = link.conn;
        const sid = { sessionId: page.sessionId, timeoutMs: 30_000 };
        await conn.send('Page.bringToFront', {}, { sessionId: page.sessionId }).catch(() => {});
        const m = await conn.send<any>('Page.getLayoutMetrics', {}, { sessionId: page.sessionId });
        const vw = Math.max(1, Math.round(m.cssLayoutViewport?.clientWidth ?? m.layoutViewport?.clientWidth ?? 800));
        const vh = Math.max(1, Math.round(m.cssLayoutViewport?.clientHeight ?? m.layoutViewport?.clientHeight ?? 600));
        const ch = Math.max(1, Math.round(m.cssContentSize?.height ?? m.contentSize?.height ?? vh));
        const height = full_page ? Math.min(ch, FULL_PAGE_MAX_HEIGHT) : vh;
        const cut = full_page && ch > FULL_PAGE_MAX_HEIGHT ? FULL_PAGE_MAX_HEIGHT : null;
        // Try the asked quality at full scale, then lower quality, then smaller scales.
        const tries: Array<[number, number]> = [[quality, 1], [Math.min(quality, 50), 1], [Math.min(quality, 50), 0.75],
          [40, 0.5], [35, 0.35], [30, 0.25]];
        for (const [q, scale] of tries) {
          const params: Record<string, unknown> = { format: 'jpeg', quality: q };
          if (full_page || scale !== 1) {
            params.clip = { x: 0, y: 0, width: vw, height, scale };
            params.captureBeyondViewport = full_page;
          }
          const { data } = await conn.send<{ data: string }>('Page.captureScreenshot', params, sid);
          const bytes = Math.floor(data.length * 3 / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
          if (bytes <= SCREENSHOT_MAX_BYTES) {
            const w = await where(conn, page);
            return { page, w, data, bytes, q, scale, width: Math.round(vw * scale), height: Math.round(height * scale), cut };
          }
        }
        throw new PageError(`The screenshot stays over ${SCREENSHOT_MAX_BYTES} bytes even at 25% scale. `
          + 'Take the viewport (full_page false) or read the page as text.');
      });
      const w = shot.w;
      const lines = [`url: ${w.url}`, `title: ${w.title || '(none)'}`,
        `jpeg ${shot.width}x${shot.height}, ${shot.bytes} bytes, quality ${shot.q}${shot.scale !== 1 ? `, scale ${shot.scale}` : ''}`];
      if (shot.cut) lines.push(`[full page cut at ${shot.cut} px tall; scroll (browser_evaluate "scrollTo(0, ${shot.cut})") and take the viewport for the rest]`);
      if (shot.scale !== 1 || shot.q !== quality) lines.push(`[lowered to fit under ${SCREENSHOT_MAX_BYTES} bytes]`);
      return out(notes, lines, {
        browser_id, tab_id: shot.page.targetId, url: w.url, title: w.title, width: shot.width, height: shot.height,
        scale: shot.scale, bytes: shot.bytes, quality: shot.q, full_page, cut_at_height: shot.cut,
      }, [{ type: 'image', data: shot.data, mimeType: 'image/jpeg' }]);
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  const actionShape = {
    ...pageShape, navigated: z.boolean(), loaded: z.boolean(), new_tabs: z.array(z.string()),
  };
  const actionLines = (a: { navigated: boolean; loaded: boolean; new_tabs: string[] }, w: { url: string; title: string }, timeout: number) => {
    const lines = [`url: ${w.url}`, `title: ${w.title || '(none)'}`];
    if (a.navigated) lines.push(a.loaded ? '[the page navigated and loaded]' : `[the page started navigating and had not loaded after ${timeout} ms]`);
    if (a.new_tabs.length) lines.push(`[opened new tab(s) ${a.new_tabs.join(', ')}; switch with browser_tab_switch]`);
    return lines;
  };

  server.registerTool('browser_click', {
    title: 'Click',
    description: 'Click an element by CSS selector, or a point by x/y (CSS pixels in the viewport). A selector is waited for '
      + '(up to timeout_ms), scrolled into view and clicked at its center with real mouse events; an element with no box '
      + 'is clicked with element.click(). If the click starts a navigation, it waits for the load (bounded). ' + wakeNote,
    inputSchema: {
      browser_id: browserId,
      selector: z.string().min(1).max(1_024).optional().describe('CSS selector, e.g. "button[type=submit]" or "#login".'),
      x: z.number().min(0).max(100_000).optional(),
      y: z.number().min(0).max(100_000).optional(),
      button: z.enum(['left', 'right', 'middle']).default('left'),
      click_count: z.number().int().min(1).max(3).default(1).describe('2 for a double click.'),
      timeout_ms: timeoutMs(10_000),
    },
    outputSchema: { ...actionShape, x: z.number().nullable(), y: z.number().nullable(), element: z.string().nullable() },
    annotations: { destructiveHint: true, openWorldHint: true },
  }, async ({ browser_id, selector, x, y, button, click_count, timeout_ms }) => {
    const notes: string[] = [];
    if (!selector && (x === undefined || y === undefined)) return fail(new PageError('Pass a selector, or both x and y.'));
    if (selector && (x !== undefined || y !== undefined)) return fail(new PageError('Pass a selector or x/y, not both.'));
    try {
      const r = await drive(browser_id, notes, false, async (link, page) => {
        const conn = link.conn;
        let px = x ?? null, py = y ?? null, element: string | null = null;
        const w8 = watch(conn, page);
        try {
          if (selector) {
            const el = await findElement(conn, page, selector, timeout_ms);
            element = `${clip(el.tag, ELEMENT_LABEL_MAX_CHARS)}${el.text ? ` "${clip(el.text, 80)}"` : ''}`;
            if (!el.visible) {
              await evalIn(conn, page, `document.querySelector(${JSON.stringify(selector)}).click()`);
              notes.push('the element has no box on screen; clicked it with element.click()');
              px = py = null;
            } else {
              if (!el.hit && el.covered_by) notes.push(`${clip(el.covered_by, ELEMENT_LABEL_MAX_CHARS)} covers the element's center; the click landed on it`);
              px = el.x; py = el.y;
              await mouseClick(conn, page, el.x, el.y, button, click_count);
            }
          } else {
            await mouseClick(conn, page, x!, y!, button, click_count);
          }
        } catch (e) { w8.stop(); throw e; }
        const a = await w8.settle(timeout_ms);
        return { page, px, py, element, a, w: await where(conn, page) };
      });
      return out(notes, [`clicked ${r.element ?? `(${r.px}, ${r.py})`}`, ...actionLines(r.a, r.w, timeout_ms)], {
        browser_id, tab_id: r.page.targetId, url: r.w.url, title: r.w.title, ...r.a, x: r.px, y: r.py, element: r.element,
      });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  server.registerTool('browser_type', {
    title: 'Type text',
    description: 'Type text into the element matching selector (focused first, scrolled into view), or into whatever has focus '
      + 'when selector is omitted. clear replaces the field\'s current value. press_enter presses Enter afterwards '
      + '(submits most forms; waits for a resulting navigation). ' + wakeNote,
    inputSchema: {
      browser_id: browserId,
      text: z.string().max(100_000),
      selector: z.string().min(1).max(1_024).optional().describe('CSS selector of the input, textarea or editable element.'),
      clear: z.boolean().default(false).describe('Replace the current value instead of appending.'),
      press_enter: z.boolean().default(false),
      timeout_ms: timeoutMs(10_000),
    },
    outputSchema: { ...actionShape, focused: z.string().nullable(), value: z.string().nullable() },
    annotations: { destructiveHint: true, openWorldHint: true },
  }, async ({ browser_id, text: input, selector, clear, press_enter, timeout_ms }) => {
    const notes: string[] = [];
    try {
      const r = await drive(browser_id, notes, false, async (link, page) => {
        const conn = link.conn;
        if (selector) {
          await findElement(conn, page, selector, timeout_ms);
          const ok = await evalIn<boolean>(conn, page, `((sel, clear) => {
            const el = document.querySelector(sel); if (!el) return false;
            el.scrollIntoView({ block: 'center', behavior: 'instant' }); el.focus();
            if (clear) {
              if (typeof el.select === 'function') el.select();
              else if (el.isContentEditable) { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
            } else if (typeof el.setSelectionRange === 'function' && typeof el.value === 'string') {
              try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) {}
            }
            return document.activeElement === el || el.contains(document.activeElement);
          })(${JSON.stringify(selector)}, ${clear})`);
          if (!ok) notes.push('the element did not take focus; the text went to whatever has focus');
        } else if (clear) {
          await evalIn(conn, page, `(() => { const el = document.activeElement; if (el && typeof el.select === 'function') el.select(); })()`);
        }
        if (input.length) await conn.send('Input.insertText', { text: input }, { sessionId: page.sessionId, timeoutMs: 30_000 });
        else if (clear) await pressKey(conn, page, 'Backspace');
        const state = await evalIn<{ focused: string | null; value: string | null }>(conn, page, `(() => {
          const el = document.activeElement;
          if (!el || el === document.body) return { focused: null, value: null };
          const v = typeof el.value === 'string' ? el.value : el.isContentEditable ? el.innerText : null;
          return { focused: (el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.name ? '[name=' + el.name + ']' : '')).slice(0, ${ELEMENT_LABEL_MAX_CHARS + 1}),
            value: v === null ? null : String(v).slice(0, 500) };
        })()`).then((st) => ({
          focused: st.focused === null ? null : clip(st.focused, ELEMENT_LABEL_MAX_CHARS),
          value: st.value === null ? null : clip(st.value, 500),
        }));
        if (!state.focused && input.length) notes.push('nothing editable has focus, so the text went nowhere; pass a selector');
        let a = { navigated: false, loaded: true, new_tabs: [] as string[] };
        if (press_enter) {
          const w8 = watch(conn, page);
          try { await pressKey(conn, page, 'Enter'); } catch (e) { w8.stop(); throw e; }
          a = await w8.settle(timeout_ms);
        }
        return { page, state, a, w: await where(conn, page) };
      });
      const lines = [`typed ${input.length} characters${r.state.focused ? ` into ${r.state.focused}` : ''}${press_enter ? ', then pressed Enter' : ''}`];
      if (r.state.value !== null) lines.push(`field value now: ${JSON.stringify(r.state.value)}`);
      return out(notes, [...lines, ...actionLines(r.a, r.w, timeout_ms)], {
        browser_id, tab_id: r.page.targetId, url: r.w.url, title: r.w.title, ...r.a, focused: r.state.focused, value: r.state.value,
      });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  server.registerTool('browser_press_key', {
    title: 'Press key',
    description: `Press a key in the current tab, sent to whatever has focus: a single character or one of ${KEY_NAMES.join(', ')}; `
      + 'with modifiers as "Shift+Tab" or "Control+a" (Alt, Control, Meta, Shift). Waits for a navigation it starts. ' + wakeNote,
    inputSchema: {
      browser_id: browserId,
      key: z.string().min(1).max(64),
      timeout_ms: timeoutMs(10_000),
    },
    outputSchema: { ...actionShape },
    annotations: { destructiveHint: true, openWorldHint: true },
  }, async ({ browser_id, key, timeout_ms }) => {
    const notes: string[] = [];
    try {
      const r = await drive(browser_id, notes, false, async (link, page) => {
        const w8 = watch(link.conn, page);
        try { await pressKey(link.conn, page, key); } catch (e) { w8.stop(); throw e; }
        const a = await w8.settle(timeout_ms);
        return { page, a, w: await where(link.conn, page) };
      });
      return out(notes, [`pressed ${key}`, ...actionLines(r.a, r.w, timeout_ms)],
        { browser_id, tab_id: r.page.targetId, url: r.w.url, title: r.w.title, ...r.a });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  server.registerTool('browser_evaluate', {
    title: 'Evaluate JavaScript',
    description: 'Run JavaScript in the current tab and return its value, JSON-serialised (DOM nodes shown as <tag>) and cut at '
      + `${EVALUATE_MAX_CHARS} characters. The code is evaluated like a console line: an expression, or statements whose last `
      + 'value is returned; a promise is awaited. It runs with the page\'s full authority (cookies, logged-in session). ' + wakeNote,
    inputSchema: {
      browser_id: browserId,
      expression: z.string().min(1).max(100_000).describe('e.g. "document.title" or "[...document.querySelectorAll(\'h2\')].map(h => h.innerText)".'),
      timeout_ms: timeoutMs(15_000),
    },
    outputSchema: {
      browser_id: z.string(), tab_id: z.string(), type: z.string(), result: z.string(),
      total_chars: z.number().int(), truncated: z.boolean(),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  }, async ({ browser_id, expression, timeout_ms }) => {
    const notes: string[] = [];
    try {
      const r = await drive(browser_id, notes, false, async (link, page) => {
        const conn = link.conn;
        const first = await conn.send<{ result?: { value?: any }; exceptionDetails?: any }>('Runtime.evaluate', {
          expression: EVAL_WRAPPER(expression, EVALUATE_MAX_CHARS), returnByValue: true, awaitPromise: true, userGesture: true,
        }, { sessionId: page.sessionId, timeoutMs: timeout_ms });
        if (!first.exceptionDetails) return { page, v: first.result?.value };
        const why = exceptionText(first.exceptionDetails);
        // eval refused (a page CSP without 'unsafe-eval') or code eval cannot
        // parse (top-level await): run it without eval instead, and still cut
        // its value in the page.
        if (!/EvalError|unsafe-eval|await is only valid|SyntaxError/i.test(why)) {
          throw new PageError(`The expression threw: ${why}`);
        }
        type Evaluated = { result?: { value?: any; type?: string; description?: string; objectId?: string }; exceptionDetails?: any };
        const sid = { sessionId: page.sessionId, timeoutMs: timeout_ms };
        // One expression: wrapped like the first try, minus eval. The probe
        // only compiles it, so code that is not an expression never runs twice.
        const src = expression.replace(/[\s;]+$/, '');
        const probe = await conn.send<Evaluated>('Runtime.evaluate', { expression: EXPRESSION_PROBE(src), returnByValue: true }, sid);
        if (!probe.exceptionDetails) {
          const one = await conn.send<Evaluated>('Runtime.evaluate', {
            expression: EXPRESSION_WRAPPER(src, EVALUATE_MAX_CHARS), returnByValue: true, awaitPromise: true, userGesture: true,
          }, sid);
          if (one.exceptionDetails) throw new PageError(`The expression threw: ${exceptionText(one.exceptionDetails)}`);
          return { page, v: one.result?.value };
        }
        // Statements: as a console line (REPL mode). An object result stays in
        // the page (returnByValue false) and is serialised and cut there; a
        // primitive comes back by value and is cut here.
        const objectGroup = 'pt-mcp-evaluate';
        try {
          const second = await conn.send<Evaluated>('Runtime.evaluate', {
            expression, returnByValue: false, awaitPromise: true, userGesture: true, replMode: true, objectGroup,
          }, sid);
          if (second.exceptionDetails) throw new PageError(`The expression threw: ${exceptionText(second.exceptionDetails)}`);
          const res = second.result;
          if (res?.objectId) {
            const cut = await conn.send<Evaluated>('Runtime.callFunctionOn', {
              functionDeclaration: `function () { 'use strict'; return (${SERIALIZE(EVALUATE_MAX_CHARS)})(this); }`,
              objectId: res.objectId, returnByValue: true,
            }, sid);
            if (cut.exceptionDetails) throw new PageError(`The expression's value could not be read: ${exceptionText(cut.exceptionDetails)}`);
            return { page, v: cut.result?.value };
          }
          const val = res?.value;
          let s: string;
          try { s = val === undefined ? (res?.description ?? 'undefined') : JSON.stringify(val); } catch { s = String(val); }
          const type = val === null ? 'null' : res?.type ?? typeof val;
          return { page, v: { type, total: s.length, json: s.slice(0, EVALUATE_MAX_CHARS), note: null } };
        } finally {
          await conn.send('Runtime.releaseObjectGroup', { objectGroup }, { sessionId: page.sessionId }).catch(() => {});
        }
      });
      const v = r.v ?? { type: 'undefined', total: 9, json: 'undefined', note: null };
      const shown = capBytes(String(v.json), MAX_TEXT_BYTES).text;
      const truncated = v.total > shown.length;
      if (v.note) notes.push(clip(v.note, 600));
      if (truncated) notes.push(`result cut at ${shown.length} of ${v.total} characters; return a smaller slice of it`);
      return out(notes, [`(${v.type}) ${shown}`],
        { browser_id, tab_id: r.page.targetId, type: v.type, result: shown, total_chars: v.total, truncated });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  server.registerTool('browser_wait_for', {
    title: 'Wait for',
    description: 'Wait, up to timeout_ms, for one condition in the current tab: selector (state visible, attached or hidden), '
      + 'text appearing in the visible text, url_contains (the URL contains a string: the reliable way to wait for a navigation), '
      + 'or navigation:true (the next page load). Returns whether it happened; a timeout is a normal result, not an error. ' + wakeNote,
    inputSchema: {
      browser_id: browserId,
      selector: z.string().min(1).max(1_024).optional(),
      state: z.enum(['visible', 'attached', 'hidden']).default('visible').describe('For selector.'),
      text: z.string().min(1).max(1_000).optional(),
      url_contains: z.string().min(1).max(2_048).optional(),
      navigation: z.boolean().optional(),
      timeout_ms: timeoutMs(10_000),
    },
    outputSchema: { ...pageShape, met: z.boolean(), waited_ms: z.number().int() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ browser_id, selector, state, text: wantText, url_contains, navigation, timeout_ms }) => {
    const notes: string[] = [];
    const picked = [selector, wantText, url_contains, navigation ? true : undefined].filter((v) => v !== undefined);
    if (picked.length !== 1) return fail(new PageError('Pass exactly one of selector, text, url_contains or navigation:true.'));
    try {
      const r = await drive(browser_id, notes, true, async (link, page) => {
        const conn = link.conn;
        const t0 = Date.now();
        let met = false;
        if (navigation) {
          const w8 = watch(conn, page);
          try {
            while (Date.now() - t0 < timeout_ms && !conn.closed) {
              if ((w8.st.started && w8.st.loaded) || w8.st.sameDocument) { met = true; break; }
              await sleep(100);
            }
          } finally { w8.stop(); }
        } else {
          const probe = selector
            ? `((sel, st) => { let el; try { el = document.querySelector(sel); } catch (e) { return 'bad'; }
                const vis = !!el && (() => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; })();
                return st === 'attached' ? !!el : st === 'hidden' ? !vis : vis; })(${JSON.stringify(selector)}, ${JSON.stringify(state)})`
            : wantText
              ? `String((document.body || document.documentElement).innerText || '').includes(${JSON.stringify(wantText)})`
              : `location.href.includes(${JSON.stringify(url_contains)})`;
          while (!conn.closed) {
            const v = await evalIn(conn, page, probe, 5_000).catch((e) => {
              // A navigation tears the old document down under the probe: try again.
              if (e instanceof PageError || e instanceof CdpError) return false;
              throw e;
            });
            if (v === 'bad') throw new PageError(`${JSON.stringify(selector)} is not a valid CSS selector.`);
            if (v === true) { met = true; break; }
            if (Date.now() - t0 >= timeout_ms) break;
            await sleep(200);
          }
        }
        if (!met && conn.closed) throw new CdpClosedError('CDP connection closed while waiting');
        return { page, met, waited: Date.now() - t0, w: await where(conn, page) };
      });
      const what = selector ? `${selector} ${state}` : wantText ? `text ${JSON.stringify(wantText)}` : url_contains ? `url contains ${JSON.stringify(url_contains)}` : 'navigation';
      return out(notes, [`${r.met ? 'met' : 'NOT met'}: ${what} (after ${r.waited} ms)`, `url: ${r.w.url}`, `title: ${r.w.title || '(none)'}`],
        { browser_id, tab_id: r.page.targetId, url: r.w.url, title: r.w.title, met: r.met, waited_ms: r.waited });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  // ═══ Tabs ════════════════════════════════════════════════════════════════

  const tabShape = z.object({ tab_id: z.string(), url: z.string(), title: z.string(), current: z.boolean() });

  server.registerTool('browser_tab_list', {
    title: 'List tabs',
    description: 'List the open tabs of a browser (tab id, URL, title) and which one the page tools act on. ' + 'Connects for you, and wakes a paused browser.',
    inputSchema: { browser_id: browserId },
    outputSchema: { browser_id: z.string(), tabs: z.array(tabShape), current_tab: z.string().nullable() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ browser_id }) => {
    const notes: string[] = [];
    try {
      const r = await drive(browser_id, notes, true, async (link, page) => {
        const tabs = (await pageTargets(link)).slice(0, 100).map((t) => ({
          tab_id: t.targetId, url: clip(t.url, PAGE_URL_MAX_CHARS), title: clip(t.title, PAGE_TITLE_MAX_CHARS), current: t.targetId === page.targetId,
        }));
        return { tabs, current: page.targetId };
      });
      return out(notes, r.tabs.map((t) => `${t.current ? '*' : ' '} ${t.tab_id}  ${t.title || '(no title)'}  ${t.url}`),
        { browser_id, tabs: r.tabs, current_tab: r.current });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  server.registerTool('browser_tab_new', {
    title: 'New tab',
    description: 'Open a new tab, optionally at a URL (waits for the load like browser_navigate), and make it the current tab.',
    inputSchema: {
      browser_id: browserId,
      url: z.string().min(1).max(8_192).regex(/^(https?:\/\/|about:blank$)/i, 'an http(s) URL or about:blank').optional(),
      timeout_ms: timeoutMs(30_000),
    },
    outputSchema: { ...pageShape, http_status: z.number().int().nullable(), loaded: z.boolean(), error: z.string().nullable() },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async ({ browser_id, url, timeout_ms }) => {
    const notes: string[] = [];
    try {
      const link = await pool.link(client, browser_id, notes);
      const conn = link.conn;
      const { targetId } = await conn.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
      link.currentTarget = targetId;
      const page = { targetId, sessionId: await session(link, targetId) };
      await conn.send('Page.bringToFront', {}, { sessionId: page.sessionId }).catch(() => {});
      const n: NavOutcome = url
        ? await navigate(conn, page, url, 'load', timeout_ms)
        : { url: 'about:blank', title: '', http_status: null, loaded: true, error: null, elapsed_ms: 0, committed: true };
      const r = out(notes, [`opened tab ${targetId} (now current)`, ...(url ? navLines(n, timeout_ms, 'load') : [])],
        { browser_id, tab_id: targetId, url: n.url, title: n.title, http_status: n.http_status, loaded: n.loaded, error: n.error });
      return n.error ? { ...r, isError: true } : r;
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  server.registerTool('browser_tab_switch', {
    title: 'Switch tab',
    description: 'Make another open tab the current one (the tab the page tools act on) and bring it to the front.',
    inputSchema: { browser_id: browserId, tab_id: tabId },
    outputSchema: { ...pageShape },
    annotations: { destructiveHint: false, idempotentHint: true },
  }, async ({ browser_id, tab_id }) => {
    const notes: string[] = [];
    try {
      const link = await pool.link(client, browser_id, notes);
      const t = (await pageTargets(link)).find((p) => p.targetId === tab_id);
      if (!t) return fail(new PageError(`No open tab ${tab_id} in browser ${browser_id}. browser_tab_list shows the open tabs.`));
      link.currentTarget = tab_id;
      const page = { targetId: tab_id, sessionId: await session(link, tab_id) };
      await link.conn.send('Target.activateTarget', { targetId: tab_id }).catch(() => {});
      await link.conn.send('Page.bringToFront', {}, { sessionId: page.sessionId }).catch(() => {});
      const w = await where(link.conn, page);
      return out(notes, [`switched to tab ${tab_id}`, `url: ${w.url}`, `title: ${w.title || '(none)'}`],
        { browser_id, tab_id, url: w.url, title: w.title });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });

  server.registerTool('browser_tab_close', {
    title: 'Close tab',
    description: 'Close a tab (default: the current one). If it was current, another open tab becomes current.',
    inputSchema: { browser_id: browserId, tab_id: tabId.optional() },
    outputSchema: { browser_id: z.string(), closed: z.string(), current_tab: z.string().nullable() },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ browser_id, tab_id }) => {
    const notes: string[] = [];
    try {
      const link = await pool.link(client, browser_id, notes);
      const pages = await pageTargets(link);
      const target = tab_id ?? (pages.find((p) => p.targetId === link.currentTarget) ?? pages[0])?.targetId;
      if (!target || !pages.some((p) => p.targetId === target)) {
        return fail(new PageError(`No open tab ${tab_id ?? ''} in browser ${browser_id}. browser_tab_list shows the open tabs.`));
      }
      await link.conn.send('Target.closeTarget', { targetId: target });
      link.sessions.delete(target);
      if (!(await untilTargetGone(() => pageTargets(link), target))) notes.push(`tab ${target} was still listed 2 s after closing it`);
      const rest = pages.filter((p) => p.targetId !== target);
      if (link.currentTarget === target || !link.currentTarget) link.currentTarget = rest[0]?.targetId;
      if (!rest.length) notes.push('that was the last tab; the next page tool opens a blank one');
      return out(notes, [`closed tab ${target}`, `current tab: ${link.currentTarget ?? '(none)'}`],
        { browser_id, closed: target, current_tab: link.currentTarget ?? null });
    } catch (e) {
      return failWithOffCheck(e, browser_id);
    }
  });
}
