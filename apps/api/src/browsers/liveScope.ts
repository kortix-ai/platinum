// What a live link may send over CDP, and what an agent may send while a person has control.
//
// A live link (browsers/live.ts) is a CDP connection the control plane relays and filters
// (browsers/liveRelay.ts). Its scope is one of two allowlists, built from the restricted
// browser's filter (guest/cdp-filter.cjs): the same parser, the same session rule (a session on
// a page that is not a web page takes no command, judged again when the target moves), the same
// answer for a refused method. Its idea of a web page is its own (liveTarget): a page on any host
// is one, since a full-access browser's agent may be working on an app on localhost or an
// intranet, which the restricted browser's rule (the public web only) would hide from the view.
//
//   view     watch: list and follow the tabs, attach to a page, screencast it, take a still.
//            No Input, no Runtime (but one fixed read, below), no Network, no navigation.
//   control  view plus a person's hands: mouse, keys, text, touch, bring a tab to the front,
//            reload, answer a dialog. Still no Runtime, Network, Storage, DOM or cookie read,
//            so a control link cannot export the browser's session. No history navigation:
//            a full-access browser's first tab starts on chrome://newtab, and a step back
//            (Page.navigateToHistoryEntry, or the mouse's back button) would land a session
//            judged a web page at its attach on that page, which runs with powers no site has.
//   drive    control plus a browser window's own buttons: open a tab, close one, go to an
//            address, step back or forward, stop a load. A destination is judged by name and
//            address as written (the restricted filter's webUrl: the public web, inline data or a
//            blank page; never chrome://, file://, the DevTools port, a loopback or private
//            address), a history step only by an entry this connection was shown by
//            Page.getNavigationHistory, and only page tabs close. That check is by name: a public
//            page that redirects, or a public name that resolves to a loopback address, still
//            takes the tab there. So a drive link watches and acts only in a tab whose URL names a
//            public host (driveTarget): a tab whose URL names a loopback or private host or the
//            DevTools port takes no command, and the relay drops its frames and the answers to its
//            stills, and holds both for a moment after it was last there (liveRelay.ts). This too
//            is by name and best effort: a public name that resolves to a loopback address stays
//            shown and drivable, and it relies on Chromium reporting each move of the tab.
//            Still no Runtime, Network, Storage, DOM or cookie read: it cannot run script in the
//            browser's existing pages, though a data: page it opens runs its own. The dashboard's
//            own viewer holds one, so its tab strip and address bar work while its person holds a
//            handoff (the browser's CDP URL is held then).
//
// The one Runtime call either scope may make is the live view's own probe of a tab's age
// (apps/web live-session.ts): `performance.timeOrigin`, by value, in exactly that form.
//
// While a handoff is active (live.ts), the connections through the browser's CDP URL (the
// agent's) lose what would race the person: with block "input" every Input method, navigation,
// tab moves and dialogs (script still runs); with block "all" everything but what keeps the
// browser responsive, and the releases that keeps carry no overrides. Either way the agent's
// connection stops seeing what the person sends: Network and Fetch events lose bodies, headers
// and cookies (gateEvent). Under block "all" it sees no page content at all: only the events
// that keep its page state whole pass (targets, frames, contexts, lifecycle, and the blanked
// requests a paused one needs), and no screencast frame, console message, binding call,
// exception, log entry, dialog text, DOM or accessibility event. Live links are never gated:
// they are the person's (liveRelay.ts).
//
// Every refusal says why the agent is held (a handoff: its id) and when to retry, in a shape the
// agent's client passes on as it is: the agent's script (Runtime.evaluate, Runtime.callFunctionOn)
// is answered as the script throwing it, since Playwright turns any CDP error there into
// "Execution context was destroyed" (thrownAnswer); under block "input" a refused action carries
// to the lookup a Playwright locator action retries with (GateState); and a context a refused
// Runtime.evaluate named is announced again (RefusedContext), so Playwright does not keep the
// refusal past it.

import type { Socket } from 'node:net';

type Target = { targetId?: string; type?: string; url?: string };
type Sessions = Map<string, Target>;
/** What one connection has seen (cdp-filter.cjs newState). */
export type FilterState = { sessions: Sessions; targets: Map<string, Target>; [k: string]: unknown };
type Check = (p: any, m?: any, st?: FilterState) => boolean;
export type Policy = { methods: Set<string>; checks: Map<string, Check>; refused: string; webTarget?: (t: Target) => boolean };
type Filter = {
  command(text: string, sessions: Sessions, st?: FilterState, policy?: Policy): { forward?: string; reply?: string };
  historyAnswer(text: string, st: FilterState): void;
  webUrl(s: unknown): boolean;
  publicHttp(u: URL): boolean;
  event(text: string, sessions: Sessions, st?: FilterState): string | null;
  newState(sessions?: Sessions): FilterState;
  relay(client: Socket, upstream: Socket, head: Buffer, log?: (...a: unknown[]) => void): void;
  webTarget(t: Target): boolean;
  CHECKS: Map<string, Check>;
  RESTRICTED: Policy;
  DEVTOOLS_PORT: number;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
export const filter = require('./guest/cdp-filter.cjs') as Filter;

export type LiveMode = 'view' | 'control' | 'drive';
export const LIVE_MODES: readonly LiveMode[] = ['view', 'control', 'drive'];

const names = (s: string) => s.trim().split(/\s+/);

/** Exactly the live view's probe: `{ expression: 'performance.timeOrigin', returnByValue: true }`. */
const PROBE = (p: any) => {
  const keys = Object.keys(p).sort();
  return keys.length === 2 && keys[0] === 'expression' && keys[1] === 'returnByValue'
    && p.expression === 'performance.timeOrigin' && p.returnByValue === true;
};

/** What the relay answers a live link itself (liveRelay.ts), never Chromium: target discovery,
 *  which the relay keeps on for the link's whole life, and the page's own Platinum.* calls. Not in
 *  either scope, so no spelling of these reaches Chromium from a link. */
export const RELAY_ANSWERS = ['Target.setDiscoverTargets', 'Platinum.getLiveInfo', 'Platinum.completeHandoff', 'Platinum.fitWindow'];

export const VIEW_METHODS = names(`
  Browser.getVersion
  Target.getTargets Target.getTargetInfo Target.attachToTarget Target.detachFromTarget
  Page.startScreencast Page.stopScreencast Page.screencastFrameAck Page.captureScreenshot Page.getLayoutMetrics
  Runtime.evaluate`);

export const CONTROL_METHODS = [...VIEW_METHODS, ...names(`
  Input.dispatchMouseEvent Input.dispatchKeyEvent Input.insertText Input.imeSetComposition Input.dispatchTouchEvent
  Input.dispatchDragEvent
  Page.bringToFront Page.reload Page.getNavigationHistory Page.handleJavaScriptDialog`)];

/** A target a live link may watch or act in: the browser, or a page, frame or worker on the web,
 *  any host (localhost and private addresses included), blank, inline data, a srcdoc frame, or a
 *  blob of a web page. Not the browser's own pages (chrome://, the new tab page, devtools://),
 *  not file:// pages, and not Chromium's DevTools port on any host. */
const ACTIVE_TYPES = new Set(['browser', 'tab', 'page', 'iframe', 'worker', 'shared_worker', 'service_worker']);
const parseUrl = (s: string) => { try { return new URL(s); } catch { return null; } };
const webPage = (u: URL) => (u.protocol === 'http:' || u.protocol === 'https:')
  && Number(u.port || (u.protocol === 'https:' ? 443 : 80)) !== filter.DEVTOOLS_PORT;
export function liveTarget(t: Target | undefined): boolean {
  if (!t || typeof t.type !== 'string' || !ACTIVE_TYPES.has(t.type)) return false;
  if (t.type === 'browser' || t.url === '') return true;
  if (typeof t.url !== 'string') return false;
  if (/^about:(?:blank|srcdoc)(?:[?#]|$)/i.test(t.url)) return true;
  const u = parseUrl(t.url);
  if (!u) return false;
  if (u.protocol === 'data:') return true;
  if (u.protocol === 'blob:') { const inner = parseUrl(u.pathname); return !!inner && webPage(inner); }
  return webPage(u);
}

// ── a control link's keys ───────────────────────────────────────────────────
// Input.dispatchKeyEvent reaches Chromium's own shortcuts, not only the page: a key the page does
// not take goes on to the browser's accelerators, in a headless Chromium too (Chrome for Testing
// 159: Ctrl+T over CDP opened a tab; the review of #4018 saw Ctrl+= zoom a headful one, and on
// Chromium 131 the virtual keys 235 "New" and 236 "Close" open and close tabs, closing the last
// one quits, and Shift+Escape opens the Task Manager). CDP carries the modifiers on every event,
// so each event is judged by itself, against lists of keys a person types and edits a page with,
// whatever Chromium version maps the rest:
//   no modifier, or Shift   letters, digits, punctuation, Space, Enter, Tab, Escape (not with
//                           Shift), the editing and navigation keys, the numpad, Shift, Ctrl,
//                           CapsLock, NumLock, and the IME's and dead keys;
//   Ctrl                    A C V X Y Z F (select all, copy, paste, cut, redo, undo, find) and
//                           Backspace, Delete, Home, End and the arrows;
//   Ctrl and Shift          Z and V, and those editing keys but Delete ("Clear browsing data");
//   Alt or Meta             nothing.
// PageUp and PageDown with Ctrl switch tabs: refused. A key is judged by every name it carries
// (windowsVirtualKeyCode, nativeVirtualKeyCode, code, key) and refused when any of them is not
// on the list, or is not known.

const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const;
/** A printable character named by `key` (a symbol, an accent, an IME's composition): typed text. */
const CHAR = -2;
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
/** Windows virtual key codes (ui/events/keycodes) a person types with: Backspace, Tab, Clear,
 *  Enter, Shift, Ctrl, CapsLock, Escape, Space, PageUp to Down, Insert, Delete, 0-9, A-Z, the
 *  numpad (96-111), NumLock, the punctuation keys (186-192, 219-223, 226) and the IME's (229). */
const PLAIN_VK = new Set([8, 9, 12, 13, 16, 17, 20, 27, 32, ...range(33, 40), 45, 46, ...range(48, 57), ...range(65, 90),
  ...range(96, 111), 144, ...range(186, 192), ...range(219, 223), 226, 229]);
/** With Ctrl held: A C V X Y Z F, Shift and Ctrl themselves, Backspace (8), End and Home (35, 36),
 *  the arrows (37-40) and Delete (46). */
const CTRL_VK = new Set([65, 67, 86, 88, 89, 90, 70, 16, 17, 8, 35, 36, 37, 38, 39, 40, 46]);
/** With Ctrl and Shift held: Z and V, Shift and Ctrl, and the editing keys but Delete. */
const CTRL_SHIFT_VK = new Set([90, 86, 16, 17, 8, 35, 36, 37, 38, 39, 40]);
const ESCAPE = 27;
const CODE_VK: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, NumpadEnter: 13, ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17, ControlRight: 17,
  CapsLock: 20, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38,
  ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46, NumpadMultiply: 106, NumpadAdd: 107, NumpadComma: 108,
  NumpadSubtract: 109, NumpadDecimal: 110, NumpadDivide: 111, NumLock: 144, Semicolon: 186, Equal: 187, Comma: 188,
  Minus: 189, Period: 190, Slash: 191, Backquote: 192, BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222,
  IntlBackslash: 226, IntlYen: 220, IntlRo: 226,
};
const KEY_VK: Record<string, number> = {
  Backspace: 8, Tab: 9, Clear: 12, Enter: 13, Shift: 16, Control: 17, CapsLock: 20, Escape: 27, ' ': 32, PageUp: 33,
  PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
  NumLock: 144, Process: 229, '=': 187, '+': 187, '-': 189, '_': 189,
};
/** Every key a dispatchKeyEvent names: a virtual key code, CHAR for typed text, -1 for a name this
 *  does not know. */
function namedKeys(p: any): number[] {
  const out: number[] = [];
  for (const v of [p.windowsVirtualKeyCode, p.nativeVirtualKeyCode]) {
    if (v === undefined || v === 0) continue;
    out.push(Number.isSafeInteger(v) && v > 0 && v < 256 ? v : -1);
  }
  const fromName = (n: unknown, table: Record<string, number>, kind: 'code' | 'key') => {
    if (n === undefined || n === '') return;
    if (typeof n !== 'string') { out.push(-1); return; }
    if (kind === 'code') {
      const m = /^Key([A-Z])$/.exec(n) ?? /^Digit([0-9])$/.exec(n) ?? /^Numpad([0-9])$/.exec(n);
      if (m) { out.push(m[1]!.charCodeAt(0) + (n.startsWith('Numpad') ? 48 : 0)); return; }
      out.push(table[n] ?? -1);
      return;
    }
    if (table[n] !== undefined) { out.push(table[n]!); return; }
    // One character: a letter or digit names its key; any other printable one is typed text.
    if ([...n].length === 1) {
      if (/^[a-z]$/i.test(n)) out.push(n.toUpperCase().charCodeAt(0));
      else if (/^[0-9]$/.test(n)) out.push(n.charCodeAt(0));
      else out.push(/^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]$/u.test(n) ? CHAR : -1);
      return;
    }
    // An accent waiting for its letter.
    out.push(n === 'Dead' ? CHAR : -1);
  };
  fromName(p.code, CODE_VK, 'code');
  fromName(p.key, KEY_VK, 'key');
  return out;
}
/** Whether a control link's Input.dispatchKeyEvent may go on (the comment above). */
export function controlKeyAllowed(p: any): boolean {
  const mods = p.modifiers ?? 0;
  if (!Number.isSafeInteger(mods) || mods < 0) return false;
  if (mods & (MOD.alt | MOD.meta)) return false;
  // Editing commands (selectAll, copy) run in the page's editor only; the key is judged below.
  if (p.commands !== undefined && !(Array.isArray(p.commands) && p.commands.every((c: unknown) => typeof c === 'string'))) return false;
  const keys = namedKeys(p);
  if (keys.includes(-1)) return false;
  if (!(mods & MOD.ctrl)) {
    if (mods & MOD.shift && keys.includes(ESCAPE)) return false;
    return keys.every((k) => k === CHAR || PLAIN_VK.has(k));
  }
  // With Ctrl held a key must name itself, by its key and not as typed text.
  if (!keys.length || keys.includes(CHAR)) return false;
  const allowed = mods & MOD.shift ? CTRL_SHIFT_VK : CTRL_VK;
  return keys.every((k) => allowed.has(k));
}
/** Whether a control link's Input.dispatchMouseEvent may go on: no history buttons, and no wheel
 *  with Ctrl held (that zooms the page, which moves devicePixelRatio and is kept per site). */
export function controlMouseAllowed(p: any): boolean {
  if (p.button === 'back' || p.button === 'forward') return false;
  const mods = p.modifiers ?? 0;
  if (!Number.isSafeInteger(mods) || mods < 0) return false;
  return !(p.type === 'mouseWheel' && mods & MOD.ctrl);
}

/** What a drive link adds to control: a browser window's own buttons (see the top of this file). */
export const DRIVE_METHODS = [...CONTROL_METHODS, ...names(`
  Target.createTarget Target.closeTarget Page.navigate Page.navigateToHistoryEntry Page.stopLoading`)];

/** A target a drive link may watch or act in: liveTarget's, but a page served over http(s) only when
 *  its URL names a public host (the restricted filter's publicHttp). A drive link can send a tab
 *  wherever a public page redirects, so a tab on a loopback or private address, or the DevTools port,
 *  is not shown or driven. Judged by the URL as written: a public name that resolves to a loopback
 *  address is shown. */
export function driveTarget(t: Target | undefined): boolean {
  if (!liveTarget(t)) return false;
  if (t!.type === 'browser' || t!.url === '' || /^about:/i.test(t!.url!)) return true;
  const u = parseUrl(t!.url!);
  if (!u) return false;
  if (u.protocol === 'data:') return true;
  if (u.protocol === 'blob:') { const inner = parseUrl(u.pathname); return !!inner && filter.publicHttp(inner); }
  return filter.publicHttp(u);
}

/** Whether a link still shows a session's page: the session's target as attached, where its main
 *  frame is going, and the target as discovery sees it now must all be ones the link's policy
 *  watches (as filter.command judges a session for a command). */
export function sessionShows(policy: Policy, sessions: Sessions, st: FilterState, sessionId: string): boolean {
  const isWeb = policy.webTarget ?? filter.webTarget;
  const t = sessions.get(sessionId) as (Target & { pending?: string }) | undefined;
  if (!t) return false;
  const now = t.targetId !== undefined ? st.targets.get(t.targetId) : undefined;
  if (!isWeb(t) || (now && !isWeb(now))) return false;
  return t.pending === undefined || isWeb({ type: t.type, url: t.pending });
}

/** Target.createTarget on a drive link: a tab on an address, in this browser's own context, shown. */
const CREATE_KEYS = new Set(['url', 'newWindow', 'background']);

const checks = (extra: [string, Check][]) => new Map<string, Check>([
  // Flat sessions only, and drag data without files: the restricted filter's own checks.
  ['Target.attachToTarget', filter.CHECKS.get('Target.attachToTarget')!],
  ['Input.dispatchDragEvent', filter.CHECKS.get('Input.dispatchDragEvent')!],
  ['Runtime.evaluate', PROBE],
  ...extra,
]);

// A reload may carry a script to run in the page: a person's link sends none.
const noScriptReload: [string, Check] = ['Page.reload', (p) => p.scriptToEvaluateOnLoad === undefined];

export const POLICIES: Record<LiveMode, Policy> = {
  view: { methods: new Set(VIEW_METHODS), checks: checks([]), refused: 'this live link is view only', webTarget: liveTarget },
  control: {
    methods: new Set(CONTROL_METHODS),
    webTarget: liveTarget,
    checks: checks([
      noScriptReload,
      // No back or forward button (they step through the tab's history, into chrome://newtab too), and no
      // wheel with Ctrl held, which zooms (controlMouseAllowed).
      ['Input.dispatchMouseEvent', controlMouseAllowed],
      // No browser shortcut: the keys a person edits a page with, nothing else (controlKeyAllowed).
      ['Input.dispatchKeyEvent', controlKeyAllowed],
    ]),
    refused: 'a control live link sends input and watches, nothing else',
  },
  drive: {
    methods: new Set(DRIVE_METHODS),
    webTarget: driveTarget,
    checks: checks([
      noScriptReload,
      // A drive link's tabs and addresses go through the methods below, never through Chromium's
      // own shortcuts: its keys and mouse are a control link's (controlKeyAllowed, controlMouseAllowed).
      ['Input.dispatchMouseEvent', controlMouseAllowed],
      ['Input.dispatchKeyEvent', controlKeyAllowed],
      // Where a page may go: the restricted filter's webUrl (public web, data:, about:blank).
      ['Page.navigate', (p) => filter.webUrl(p.url)],
      // Only url, newWindow and background: no other context, no hidden or begin-frame-controlled tab.
      ['Target.createTarget', (p) => filter.webUrl(p.url) && Object.keys(p).every((k) => CREATE_KEYS.has(k))],
      // A step only to an entry this connection was shown, on a page Page.navigate could go to.
      ['Page.navigateToHistoryEntry', filter.CHECKS.get('Page.navigateToHistoryEntry')!],
      // Only a page tab closes (not the browser, a worker or Chromium's own pages), and only one
      // this connection's discovery has seen.
      ['Target.closeTarget', (p, _m, st) => { const t = st?.targets.get(p.targetId); return !!t && t.type === 'page' && driveTarget(t); }],
    ]),
    refused: 'a drive live link watches, sends input and opens or moves web pages, nothing else',
  },
};

// ── a link limited to origins ───────────────────────────────────────────────
// A control or drive link minted with allowed_origins (liveOrigins.ts) carries its rules in its token.
// Its scope is its mode's, and on top of it, judged here on every command and every target:
//   - Page.navigate and Target.createTarget only to an allowed origin, or a blank page (no data:,
//     which would have no request for the guest to pause); a history step only to an entry, shown
//     to this connection, on an allowed origin; a drop only of allowed URLs; no key with Alt or Meta
//     (the browser's own history shortcuts);
//   - a page tab is shown and driven only while its URL is blank or on an allowed origin, so a tab
//     the agent took elsewhere, or one a page took there with no request the guest could pause (a
//     service worker's answer, the back/forward cache), shows nothing and takes no input.
// The guest enforces the same rules on every top-level navigation in the browser while the link is
// connected, whoever starts it (guest/origin-guard.cjs); the relay lets none of the link's messages
// through until the guest has said so (liveRelay.ts).

// eslint-disable-next-line @typescript-eslint/no-require-imports
const guard = require('./guest/origin-guard.cjs') as {
  parseRules(list: unknown): unknown[] | null;
  opens(rules: unknown[], url: unknown): boolean;
  shows(rules: unknown[], url: unknown): boolean;
};
/** Alt and Meta in CDP's modifier bits. */
const ALT_META = 1 | 4;

/** A drop of URLs (what a drop navigates a tab to) only of allowed ones; anything else the scope's own check decides. */
function dropsAllowed(rules: unknown[], p: any): boolean {
  const items = Array.isArray(p?.data?.items) ? p.data.items : [];
  return items.every((it: any) => !it || typeof it !== 'object' || !/uri-list|x-moz-url/i.test(String(it.mimeType || ''))
    || String(it.data || '').split(/\r?\n/).every((l) => { const x = l.trim(); return !x || x.startsWith('#') || guard.opens(rules, x); }));
}

/**
 * A link's scope: its mode's (POLICIES), or, for a link limited to origins, that scope with the
 * rules above on top. Undefined (the link takes nothing) when its rules do not parse.
 */
export function policyFor(mode: LiveMode, origins?: readonly string[]): Policy | undefined {
  const base = POLICIES[mode];
  if (!base || origins === undefined) return base;
  const rules = guard.parseRules(origins);
  if (!rules) return undefined;
  const checks = new Map(base.checks);
  const also = (method: string, more: Check) => {
    const first = base.checks.get(method);
    checks.set(method, (p, m, st) => (!first || first(p, m, st)) && more(p, m, st));
  };
  also('Page.navigate', (p) => guard.opens(rules, p.url));
  also('Target.createTarget', (p) => guard.opens(rules, p.url));
  also('Page.navigateToHistoryEntry', (p, m, st) => {
    const url = (st?.history as Map<string, Map<unknown, unknown>> | undefined)?.get(typeof m?.sessionId === 'string' ? m.sessionId : '')?.get(p.entryId);
    return typeof url === 'string' && guard.opens(rules, url);
  });
  also('Input.dispatchDragEvent', (p) => dropsAllowed(rules, p));
  also('Input.dispatchKeyEvent', (p) => Number.isSafeInteger(p.modifiers ?? 0) && !((p.modifiers ?? 0) & ALT_META));
  const isWeb = base.webTarget ?? filter.webTarget;
  return {
    methods: base.methods,
    checks,
    webTarget: (t) => isWeb(t) && (t.type !== 'page' || guard.shows(rules, t.url)),
    refused: `${base.refused}; this live link is limited to its allowed origins (${origins.join(', ')})`,
  };
}

// ── handoff: the agent's connections while a person has control ─────────────

export type HandoffBlock = 'input' | 'all';
export const HANDOFF_BLOCKS: readonly HandoffBlock[] = ['input', 'all'];

/** block "input": what acts as the user or moves the page under the person's hands, and the two
 *  ways to send a command this gate would not read: inside a string (sendMessageToTarget, a
 *  non-flat session's channel) or from the page (exposeDevToolsProtocol gives page script one). */
const RACES_THE_PERSON = new Set(names(`
  Page.navigate Page.reload Page.navigateToHistoryEntry Page.stopLoading Page.close Page.bringToFront
  Page.handleJavaScriptDialog Target.createTarget Target.closeTarget Target.activateTarget DOM.setFileInputFiles
  Target.sendMessageToTarget Target.exposeDevToolsProtocol`));
/** block "all": what keeps the browser responsive. A target opened during the handoff waits for
 *  every client that holds it (Runtime.runIfWaitingForDebugger), and an agent that intercepts
 *  requests must keep answering them, or the person's page stops loading. */
const KEEPS_ALIVE = new Set(names(`
  Browser.getVersion Runtime.runIfWaitingForDebugger
  Target.setAutoAttach Target.setDiscoverTargets Target.getTargets Target.getTargetInfo
  Target.attachToTarget Target.attachToBrowserTarget Target.detachFromTarget
  Page.screencastFrameAck Fetch.continueRequest Fetch.continueResponse Fetch.continueWithAuth`));

export function handoffRefuses(block: HandoffBlock, method: string): boolean {
  if (block === 'all') return !KEEPS_ALIVE.has(method);
  return method.startsWith('Input.') || RACES_THE_PERSON.has(method);
}

/** What holds an agent's connection: a handoff, or (`held`, the reason the agent reads) a process
 *  that cannot rule one out (liveRelay.ts fenced). */
export type Gate = { id: string; block: HandoffBlock; held?: string };

/** block "all": a release it lets through releases the request as the browser made it. An
 *  override would let the agent rewrite what the person's page sends or gets (url, method,
 *  headers, body, status) or answer an auth challenge with its own credentials. */
const RELEASE_ONLY: Record<string, (p: any) => object> = {
  'Fetch.continueRequest': (p) => ({ requestId: p.requestId }),
  'Fetch.continueResponse': (p) => ({ requestId: p.requestId }),
  // Default leaves the challenge to the browser (its own prompt, which the person sees, or a cancel).
  'Fetch.continueWithAuth': (p) => ({
    requestId: p.requestId, authChallengeResponse: { response: p.authChallengeResponse?.response === 'CancelAuth' ? 'CancelAuth' : 'Default' },
  }),
};

const gateError = (id: number, sessionId: unknown, code: number, message: string) => ({
  reply: JSON.stringify({ id, error: { code, message }, ...(typeof sessionId === 'string' ? { sessionId } : {}) }),
});

/** Why the agent is held, in every refusal the gate answers. */
export const heldBy = (handoffId: string) => `a person has control of this browser (handoff ${handoffId}); retry once it ends`;

/** The agent's script: Runtime.evaluate and Runtime.callFunctionOn. A refusal of one is answered as
 *  the script throwing it (thrownAnswer), never as a CDP error: Playwright replaces every CDP error
 *  from these two with "Execution context was destroyed, most likely because of a navigation."
 *  (crExecutionContext.ts rewriteError, which passes only script exceptions and a closed session),
 *  and its locator actions retry on that until their timeout. A script exception it reports as it
 *  is, at once. Puppeteer and a plain CDP client read it as a script error with the same text. */
const EVALUATIONS = new Set(['Runtime.evaluate', 'Runtime.callFunctionOn']);

/** An evaluation's answer whose script threw `Error: <message>`, in Chromium's shape: the error
 *  as the result (no object id: nothing in the page backs it) and as exceptionDetails.exception,
 *  the message in exceptionDetails.text too, for a client that reads only that. */
export function thrownAnswer(id: unknown, sessionId: unknown, message: string): string {
  const exception = { type: 'object', subtype: 'error', className: 'Error', description: `Error: ${message}` };
  return JSON.stringify({
    id, result: { result: exception, exceptionDetails: { exceptionId: 1, text: message, lineNumber: 0, columnNumber: 0, exception } },
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
  });
}

/** An answer (parsed) that is an evaluation's: a RemoteObject as its result (Runtime.evaluate,
 *  callFunctionOn, awaitPromise, runScript). */
export const evaluationAnswer = (m: any) => typeof m?.result?.result?.type === 'string';

/** Actions block "input" refuses that Playwright retries, by reading the page again, until its
 *  timeout: a locator's click, fill, press or setInputFiles (frames.ts retryWithProgressAndTimeouts
 *  retries every error but a script exception or a closed session). */
const RETRIED_ACTION = (method: string) => method.startsWith('Input.') || method === 'DOM.setFileInputFiles';

/** block "input": the evaluation a refused action carries to. A Runtime.callFunctionOn that asks
 *  for a handle (no returnByValue) is how a client looks its target up again to retry the action:
 *  each attempt of a Playwright locator action starts with one (frames.ts callOnSelectorHandle).
 *  One that returns a value goes on: a read, or Playwright's cleanup of the failed attempt (the
 *  stop of the hit-target interceptor it set in the page, which must run, or the interceptor
 *  would keep swallowing the person's clicks). */
const RETRY_LOOKUP = (m: any) => m.method === 'Runtime.callFunctionOn' && m.params?.returnByValue !== true;

/** How long a refused action waits for its retry's lookup. Playwright looks the element up again
 *  20 ms after the refusal reaches it (frames.ts retryWithProgressAndBackoff); a lookup later than
 *  this is not that retry, and goes on. */
export const CARRY_MS = 1500;
const CARRIED_MAX = 64;
/** What the relay keeps of the agent's own strings: a session id (Chromium's are 32 characters),
 *  a method name and a unique context id (Chromium's are under 50) no longer than these. A
 *  message with a longer one is still judged and answered, but nothing of it is kept. */
export const SESSION_ID_MAX = 64;
export const METHOD_MAX = 64;
export const UNIQUE_CONTEXT_ID_MAX = 128;

/** What the gate keeps for one agent connection across its messages (liveRelay.ts holds one each). */
export type GateState = {
  /** block "input": the action last refused on each CDP session (RETRIED_ACTION; '' for none),
   *  the handoff that refused it and when. The session's next RETRY_LOOKUP during that handoff,
   *  within CARRY_MS, is answered with the same refusal, thrown, so a Playwright locator action
   *  ends with it instead of retrying until its timeout. A lookup on another session (another
   *  tab) goes on and leaves it be; the session's own lookup later than CARRY_MS, or in another
   *  handoff, goes on and drops it. An action in an out-of-process iframe looks its element up
   *  on the iframe's session, so it is not carried to: Playwright retries it until its timeout,
   *  as without this. */
  refusedAction: Map<string, { gate: string; message: string; at: number }>;
};
export const newGateState = (): GateState => ({ refusedAction: new Map() });
const sessionOf = (m: any) => (typeof m.sessionId === 'string' ? m.sessionId : '');

/** The execution context an evaluation (parsed) names, with its session: a Runtime.evaluate's
 *  contextId or uniqueContextId, a Runtime.callFunctionOn's executionContextId (none when the
 *  session id or unique context id is longer than Chromium's: SESSION_ID_MAX,
 *  UNIQUE_CONTEXT_ID_MAX). Playwright sends a Runtime.evaluate naming one to set a context up
 *  (its utility and injected scripts: ExecutionContext.utilityScript,
 *  FrameExecutionContext.injectedScript), Puppeteer a callFunctionOn (its PuppeteerUtil), and
 *  each keeps the outcome for the context's life: a
 *  refusal kept there would answer every later evaluate, click or fill in that context, after
 *  the handoff too, until the page navigates. The relay announces the context again right after
 *  a refusal, or a withheld answer, of one (liveRelay.ts), so the client starts it afresh. A
 *  callFunctionOn on an object names none: a client keeps no set-up on its outcome. */
export type RefusedContext = { sessionId?: string; contextId?: number; uniqueContextId?: string };
export function namedContext(m: any): RefusedContext | undefined {
  if (typeof m?.sessionId === 'string' && m.sessionId.length > SESSION_ID_MAX) return undefined;
  const p = m?.params && typeof m.params === 'object' && !Array.isArray(m.params) ? m.params : {};
  const named = m?.method === 'Runtime.evaluate'
    ? (Number.isSafeInteger(p.contextId) ? { contextId: p.contextId as number }
      : typeof p.uniqueContextId === 'string' && p.uniqueContextId.length <= UNIQUE_CONTEXT_ID_MAX ? { uniqueContextId: p.uniqueContextId as string } : undefined)
    : m?.method === 'Runtime.callFunctionOn' && p.objectId === undefined && Number.isSafeInteger(p.executionContextId)
      ? { contextId: p.executionContextId as number } : undefined;
  return named && { ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}), ...named };
}

/**
 * One agent message while a handoff is active: forward it re-serialized, so Chromium reads
 * exactly what was judged, or the answer the agent gets instead: a CDP error, or for its script a
 * thrown exception (thrownAnswer), with the execution context a refused Runtime.evaluate named
 * (RefusedContext). A message this gate cannot read as a command is refused, never passed on:
 * Chromium's JSON reader accepts text that JSON.parse refuses (a `\v` escape, a comment, a
 * trailing comma), so "not JSON here" can still be a command there. `st`, the connection's own
 * (liveRelay.ts), carries a refused action to the next handle lookup; without it each message is
 * judged alone.
 */
export function gateCommand(text: string, gate: Gate, st?: GateState): { forward: string } | { reply: string; context?: RefusedContext } {
  const held = gate.held ?? heldBy(gate.id);
  let m: any;
  try { m = JSON.parse(text); } catch { return gateError(0, undefined, -32700, `Message is not valid JSON, and ${held}`); }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return gateError(0, undefined, -32600, `Message must be an object, and ${held}`);
  const id = Number.isSafeInteger(m.id) ? m.id : 0;
  if (typeof m.method !== 'string') return gateError(id, m.sessionId, -32600, `Message must have a string 'method' property, and ${held}`);
  if (handoffRefuses(gate.block, m.method)) {
    const message = `${m.method} is refused: ${held}`;
    if (EVALUATIONS.has(m.method)) {
      const context = namedContext(m);
      return { reply: thrownAnswer(id, m.sessionId, message), ...(context ? { context } : {}) };
    }
    if (st && gate.block === 'input' && RETRIED_ACTION(m.method) && m.method.length <= METHOD_MAX && sessionOf(m).length <= SESSION_ID_MAX) {
      const sid = sessionOf(m);
      st.refusedAction.delete(sid);
      if (st.refusedAction.size >= CARRIED_MAX) st.refusedAction.delete(st.refusedAction.keys().next().value!);
      st.refusedAction.set(sid, { gate: gate.id, message, at: Date.now() });
    }
    return gateError(id, m.sessionId, -32000, message);
  }
  const carried = st && RETRY_LOOKUP(m) ? st.refusedAction.get(sessionOf(m)) : undefined;
  if (carried) {
    st!.refusedAction.delete(sessionOf(m));
    if (carried.gate === gate.id && Date.now() - carried.at <= CARRY_MS) return { reply: thrownAnswer(id, m.sessionId, carried.message) };
  }
  const release = gate.block === 'all' ? RELEASE_ONLY[m.method] : undefined;
  if (release) {
    const p = m.params && typeof m.params === 'object' && !Array.isArray(m.params) ? m.params : {};
    m = { ...m, params: release(p) };
  }
  return { forward: JSON.stringify(m) };
}

// ── handoff: what the agent's connection sees ───────────────────────────────

/** Events that carry what the person sends or receives: requests and responses (Network, Fetch),
 *  their issues (Audits), and site storage writes (DOMStorage: a login's token). */
const PRIVATE_EVENTS = /^(?:Network|Fetch|Audits|DOMStorage)\./;
/** What those events lose, at any depth: bodies, cookies, raw header lines, frame and stream
 *  payloads, storage values. Each keeps its type (an empty object, list or string), so a client
 *  that reads the field finds it empty rather than missing. */
const PRIVATE_KEYS = new Set(['postdata', 'postdataentries', 'cookies', 'associatedcookies', 'blockedcookies',
  'exemptedcookies', 'rawcookieline', 'cookieline', 'headerstext', 'requestheaderstext', 'payloaddata', 'data',
  'newvalue', 'oldvalue']);
const HEADER_KEYS = new Set(['headers', 'requestheaders', 'responseheaders', 'binaryresponseheaders']);
/** The headers a Fetch event keeps none of. Its other headers stay: the agent must still answer a
 *  paused request, and a route that continues it with the headers it read must not strip the
 *  person's request. A Network event only reports, so it loses every header. */
const CREDENTIAL_HEADERS = new Set(['cookie', 'set-cookie', 'set-cookie2', 'authorization', 'proxy-authorization']);
/** block "all": the only events an agent's connection still gets, besides the blanked Network,
 *  Fetch and Audits ones. They carry targets, frames, execution contexts and load state, which
 *  Playwright and Puppeteer need to find the page as it is when the handoff ends. Under "all"
 *  their URLs lose query and fragment and titles are blanked (stripPage), so none carries what
 *  the page shows or what the person types. */
const ALL_KEEPS = new Set(names(`
  Target.attachedToTarget Target.detachedFromTarget Target.targetCreated Target.targetInfoChanged Target.targetDestroyed
  Target.targetCrashed Inspector.detached Inspector.targetCrashed Inspector.targetReloadedAfterCrash
  Runtime.executionContextCreated Runtime.executionContextDestroyed Runtime.executionContextsCleared
  Page.frameAttached Page.frameDetached Page.frameNavigated Page.documentOpened Page.frameStartedLoading Page.frameStoppedLoading
  Page.frameStartedNavigating Page.frameRequestedNavigation Page.frameScheduledNavigation Page.frameClearedScheduledNavigation
  Page.navigatedWithinDocument Page.lifecycleEvent Page.loadEventFired Page.domContentEventFired Page.frameResized
  Page.frameSubtreeWillBeDetached Page.screencastVisibilityChanged`));
const BLANKED = /^(?:Network|Fetch|Audits)\./;

/** A message as JSON.parse reads it, or undefined. Every decision below is made on this object,
 *  never on the text: a JSON escape (\u0073 for s) cannot change what is decided. */
export function parseMessage(text: string): any {
  try { const m = JSON.parse(text); return m && typeof m === 'object' && !Array.isArray(m) ? m : undefined; } catch { return undefined; }
}

/** A screencast frame (Page.screencastFrame), parsed: its frame number and CDP session, for the
 *  ack the relay sends in the agent's place under block "all". Null for any other message. */
export function screencastFrame(m: any): { frame: number; sessionId?: string } | null {
  if (m?.method !== 'Page.screencastFrame' || !Number.isSafeInteger(m.params?.sessionId)) return null;
  return { frame: m.params.sessionId, ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}) };
}

/** A URL without its query and fragment (a code or token often rides there). */
function bareUrl(u: string): string {
  if (!/[?#]/.test(u)) return u;
  try { const x = new URL(u); x.search = ''; x.hash = ''; return x.toString(); } catch { return u.replace(/[?#][\s\S]*$/, ''); }
}
/** Headers whose value is a URL (a Referer from /login?otp=…, a redirect's Location ?code=…). */
const URL_HEADERS = new Set(['referer', 'location', 'origin', 'content-location']);
/** A header's value without the queries and fragments of the URLs in it: the whole value for a
 *  URL header (relative ones too), and every absolute URL inside any other (Link, Refresh). */
function cutHeader(name: string, value: string): string {
  if (URL_HEADERS.has(name.toLowerCase())) return bareUrl(value.trim());
  return value.replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#"'<>,;]*)[?#][^\s"'<>,;]*/gi, '$1');
}
function cutHeaders(h: unknown): unknown {
  if (Array.isArray(h)) {
    return h.map((e) => (e && typeof e === 'object' && typeof e.name === 'string' && typeof e.value === 'string' ? { ...e, value: cutHeader(e.name, e.value) } : e));
  }
  if (h && typeof h === 'object') {
    return Object.fromEntries(Object.entries(h).map(([k, x]) => [k, typeof x === 'string' ? cutHeader(k, x) : x]));
  }
  return h;
}
/** block "all": every URL loses query and fragment, in URL fields and in the headers that carry
 *  URLs, and every title is blanked, at any depth. */
function stripPage(v: unknown): void {
  if (Array.isArray(v)) { for (const e of v) stripPage(e); return; }
  if (!v || typeof v !== 'object') return;
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    const x = o[k];
    if (typeof x === 'string' && /url$/i.test(k)) o[k] = bareUrl(x);
    else if (typeof x === 'string' && (k === 'title' || k === 'urlFragment')) o[k] = '';
    else if (HEADER_KEYS.has(k.toLowerCase())) o[k] = cutHeaders(x);
    else stripPage(x);
  }
}
/** block "all": an answer to a command the agent sent during the handoff (one KEEPS_ALIVE let
 *  through), stripped as events are: Target.getTargets names every tab's URL and title. */
export function stripAnswer(m: any): string {
  stripPage(m.result);
  return JSON.stringify(m);
}

const emptied = (x: unknown) => (Array.isArray(x) ? [] : x && typeof x === 'object' ? {} : typeof x === 'string' ? '' : undefined);

function withoutCredentials(h: unknown): unknown {
  if (Array.isArray(h)) return h.filter((e) => !(e && typeof e === 'object' && typeof e.name === 'string' && CREDENTIAL_HEADERS.has(e.name.toLowerCase())));
  if (h && typeof h === 'object') return Object.fromEntries(Object.entries(h).filter(([k]) => !CREDENTIAL_HEADERS.has(k.toLowerCase())));
  return emptied(h);
}

function blank(v: unknown, keepHeaders: boolean): void {
  if (Array.isArray(v)) { for (const e of v) blank(e, keepHeaders); return; }
  if (!v || typeof v !== 'object') return;
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    const lk = k.toLowerCase();
    const x = PRIVATE_KEYS.has(lk) ? emptied(o[k])
      : HEADER_KEYS.has(lk) ? (keepHeaders ? withoutCredentials(o[k]) : emptied(o[k]))
      : (blank(o[k], keepHeaders), o[k]);
    if (x === undefined) delete o[k]; else o[k] = x;
  }
}

/**
 * One Chromium message on its way to an agent's connection while a handoff is active, parsed
 * (parseMessage; undefined when it is not a JSON object): the same text, a changed one, or null
 * to drop it. An agent with Network or Fetch on would otherwise read what the person types into a
 * form as it is posted (a password, a one-time code), and the cookies the site sets. A tunnelled
 * message (a non-flat session's) is dropped: it could carry any of those. Under block "input"
 * every other message passes as Chromium sent it. Under block "all" only ALL_KEEPS and the
 * blanked Network, Fetch and Audits events pass, their URLs without query or fragment and their
 * titles blank: no screencast frame, console message, binding call, exception, log entry or
 * dialog text, and nothing Chromium sent that does not parse. Answers are the relay's to judge
 * (it knows which commands were sent during the handoff): they pass here.
 */
export function judgeEvent(m: any, text: string, block: HandoffBlock = 'input'): string | null {
  if (m === undefined) return block === 'all' ? null : text;
  if (typeof m.method !== 'string') return text;
  if (m.method === 'Target.receivedMessageFromTarget') return null;
  if (block === 'all' && !ALL_KEEPS.has(m.method) && !BLANKED.test(m.method)) return null;
  const private_ = PRIVATE_EVENTS.test(m.method);
  if (!private_ && block !== 'all') return text;
  if (private_) blank(m.params, m.method.startsWith('Fetch.'));
  if (block === 'all') stripPage(m.params);
  return JSON.stringify(m);
}

/** judgeEvent on a message's text. */
export function gateEvent(text: string, block: HandoffBlock = 'input'): string | null {
  return judgeEvent(parseMessage(text), text, block);
}
