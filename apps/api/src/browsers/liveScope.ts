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
export const RELAY_ANSWERS = ['Target.setDiscoverTargets', 'Platinum.getLiveInfo', 'Platinum.completeHandoff'];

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
// The mouse's back and forward buttons step through the tab's history (Chromium 1255 navigates on
// their release), into chrome://newtab too: never from a link, whatever it may do with Page.*.
const noHistoryButtons: [string, Check] = ['Input.dispatchMouseEvent', (p) => p.button !== 'back' && p.button !== 'forward'];

export const POLICIES: Record<LiveMode, Policy> = {
  view: { methods: new Set(VIEW_METHODS), checks: checks([]), refused: 'this live link is view only', webTarget: liveTarget },
  control: {
    methods: new Set(CONTROL_METHODS),
    webTarget: liveTarget,
    checks: checks([noScriptReload, noHistoryButtons]),
    refused: 'a control live link sends input and watches, nothing else',
  },
  drive: {
    methods: new Set(DRIVE_METHODS),
    webTarget: driveTarget,
    checks: checks([
      noScriptReload, noHistoryButtons,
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

/**
 * One agent message while a handoff is active: forward it re-serialized, so Chromium reads
 * exactly what was judged, or the CDP error the agent gets instead. A message this gate cannot
 * read as a command is refused, never passed on: Chromium's JSON reader accepts text that
 * JSON.parse refuses (a `\v` escape, a comment, a trailing comma), so "not JSON here" can still
 * be a command there.
 */
export function gateCommand(text: string, gate: Gate): { forward: string } | { reply: string } {
  const held = gate.held ?? `a person has control of this browser (handoff ${gate.id}); retry once it ends`;
  let m: any;
  try { m = JSON.parse(text); } catch { return gateError(0, undefined, -32700, `Message is not valid JSON, and ${held}`); }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return gateError(0, undefined, -32600, `Message must be an object, and ${held}`);
  const id = Number.isSafeInteger(m.id) ? m.id : 0;
  if (typeof m.method !== 'string') return gateError(id, m.sessionId, -32600, `Message must have a string 'method' property, and ${held}`);
  if (handoffRefuses(gate.block, m.method)) return gateError(id, m.sessionId, -32000, `${m.method} is refused: ${held}`);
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
