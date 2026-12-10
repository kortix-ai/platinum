// The full-size browser view's logic (BrowserView.tsx), kept free of React and the DOM so it can be
// tested: what the screen shows (phaseOf), who drives (controllerOf), how the live frame fits its box
// on any screen (fitRect, screencastSize), what the address bar shows and opens, which tab is shown
// after a close, the reconnect backoff, and the facts row (uptime, proxy, identity).

import { normalizeAddress } from './live-session';
import { hostOf, isNewTabPage } from './browser-tabs';

// ── what the screen shows ──────────────────────────────────────────────────

/**
 * loading       the browser has not been read yet
 * starting, resuming, pausing, deleting
 *               a transition (the browser's own status, or an action this page started)
 * unresponsive  Chromium is restarting inside a running sandbox (it comes back by itself)
 * paused, failed, gone (deleted, or not found)
 * connecting    running, the live socket is opening or the first frame has not painted
 * live          running, a tab is on screen
 * empty         running and connected, and no page is open
 * lost          running, and the live socket closed: the view reconnects by itself
 */
export type Phase =
  | 'loading' | 'starting' | 'resuming' | 'pausing' | 'deleting' | 'unresponsive'
  | 'paused' | 'failed' | 'gone' | 'connecting' | 'live' | 'empty' | 'lost';

type LiveLike = { state: string };
type BrowserLike = { status?: string } | null | undefined;

/** `pending` is an action this page started and is waiting on ('pausing…', 'resuming…', 'deleting…'). */
export function phaseOf(b: BrowserLike, live: LiveLike, pending?: string | null, gone = false): Phase {
  if (gone) return 'gone';
  if (pending) {
    const p = pending.replace(/…$/, '');
    if (p === 'pausing' || p === 'resuming' || p === 'deleting') return p;
  }
  // Not read yet: the view connects while the browser is read (BrowserView.tsx), and a live link that
  // shows a page is a running browser's.
  if (!b || !b.status) return live.state === 'live' ? 'live' : live.state === 'empty' ? 'empty' : 'loading';
  // A socket that shows the page outranks a read that says the browser is not up yet or did not answer
  // (liveWanted): one slow probe of Chromium in the guest reads `unresponsive` (Dev, 12-05).
  // A status this view does not know is never shown as live.
  if ((b.status === 'unresponsive' || b.status === 'starting' || b.status === 'resuming') && (live.state === 'live' || live.state === 'empty')) return live.state;
  switch (b.status) {
    case 'starting': case 'resuming': case 'pausing': case 'unresponsive': case 'paused': case 'failed':
      return b.status;
    // `deleting`: an instant release, deleted with its sandbox still going: gone, to this view.
    case 'deleted': case 'deleting': return 'gone';
    case 'running':
      if (live.state === 'live') return 'live';
      if (live.state === 'empty') return 'empty';
      if (live.state === 'closed') return 'lost';
      return 'connecting';
    default:
      return 'starting';
  }
}

/**
 * What the live view does with its socket for a browser read with this status (use-live.ts `active`):
 *   true    connect: running
 *   false   close it: Chromium is gone (paused, deleted, failed, stopped) or going (pausing, deleting)
 *   'keep'  neither: not read yet, or any other read (unresponsive, starting, resuming, one this view does not know) opens no
 *           socket and closes none. A read is one look: a single slow probe of Chromium inside the guest reads
 *           `unresponsive`, and that closed a working socket (Dev, 12-05: closed 26.9 s, open again 29.2 s, "+"
 *           disabled between). A socket that does not work closes by itself, and the view reconnects.
 */
export function liveWanted(status: string | null | undefined): boolean | 'keep' {
  // Not read yet: nothing opens. A live link's socket resumes a paused browser (and bills it): the socket
  // waits for a read that says running, while the link itself is minted beside that read (live-prime.ts).
  if (status === 'running') return true;
  if (!status) return 'keep';
  return ['paused', 'pausing', 'deleting', 'deleted', 'failed', 'stopped'].includes(status) ? false : 'keep';
}

/** A read said Chromium did not answer, while the live socket still shows the page: a hint, not a stop. */
export const slowHint = (status: string | null | undefined, liveState: string): string =>
  status === 'unresponsive' && (liveState === 'live' || liveState === 'empty')
    ? 'Chromium was slow to answer a status check; the live view is still connected.' : '';

/** The phases in which the page is on screen and can take a person's input. */
export const isInteractive = (p: Phase) => p === 'live';
/** The phases that change by themselves: the browser is read again until they settle. */
export const isTransitional = (p: Phase) => p === 'starting' || p === 'resuming' || p === 'pausing' || p === 'deleting' || p === 'unresponsive';

// ── who drives ─────────────────────────────────────────────────────────────

/**
 * you    this page sends the mouse and keyboard (with a handoff of its own, the agent's input is held)
 * other  someone else holds a handoff: a person on a shared live link
 * agent  nobody is driving here: the agent's CDP connection acts alone
 */
export type Controller = 'you' | 'agent' | 'other';
export type HandoffLike = { id: string; status?: string; expires_at?: string } | null | undefined;

/** An active handoff that has not passed its timeout. */
export function activeHandoff(h: HandoffLike, now = Date.now()): h is { id: string; status?: string; expires_at?: string } {
  if (!h || (h.status && h.status !== 'active')) return false;
  return !h.expires_at || new Date(h.expires_at).getTime() > now;
}

export function controllerOf(o: { interacting: boolean; handoff: HandoffLike; mine: string | null; now?: number }): Controller {
  if (activeHandoff(o.handoff, o.now) && o.handoff.id !== o.mine) return 'other';
  return o.interacting ? 'you' : 'agent';
}

/** Whether `h` is the active handoff this page started (`mine`): only then may it end one. */
export function ownsHandoff(h: HandoffLike, mine: string | null, now = Date.now()): boolean {
  return !!mine && activeHandoff(h, now) && h.id === mine;
}

type Api = {
  post: (path: string, body: object, opts?: object) => Promise<any>;
  get: (path: string, opts?: object) => Promise<any>;
};

/**
 * Ends the handoff this page started, and never another. POST /handoff/complete ends whichever
 * handoff is active, so a page that missed its own handoff's end (a dropped socket) would end the
 * next person's: it names its own (`handoff_id`, apps/api #4005), which the API ends only if it is
 * still the active one. An API without that field refuses it (400): the page reads the browser first
 * and completes only when the active handoff is its own.
 *   ended     it was ours, and it ended
 *   gone      ours had already ended (anyone else's stays)
 *   theirs    the active handoff is someone else's: left alone
 */
export async function endOwnHandoff(api: Api, browserId: string, mine: string, result: 'done' | 'failed' = 'done', now = Date.now): Promise<'ended' | 'gone' | 'theirs'> {
  const path = `/v1/browsers/${browserId}/handoff/complete`;
  try {
    await api.post(path, { result, handoff_id: mine }, { quiet: true });
    return 'ended';
  } catch (e: any) {
    if (e?.status === 409) return 'gone';
    if (e?.status !== 400) throw e;
  }
  const b = await api.get(`/v1/browsers/${browserId}`, { quiet: true });
  if (!ownsHandoff(b?.handoff, mine, now())) return activeHandoff(b?.handoff, now()) ? 'theirs' : 'gone';
  await api.post(path, { result }, { quiet: true });
  return 'ended';
}

/** What handing control back does: the agent's tab (its newest activity, never a tab the person opened)
 *  comes back to the front, so the agent goes on where it was, and the tabs the person opened while in
 *  control are named (they stay open for the agent). `personAtTake`: the person's tabs when control began. */
export function releasePlan(tabs: readonly { id: string; by?: string }[], agent: string | null, personAtTake: readonly string[]): { front: string | null; opened: string[] } {
  const ids = new Set(tabs.map((t) => t.id));
  return {
    front: agent && ids.has(agent) ? agent : null,
    opened: tabs.filter((t) => t.by === 'person' && !personAtTake.includes(t.id)).map((t) => t.id),
  };
}

/** The toast after handing back: "You opened 2 tabs", or null when the person opened none. */
export function openedNote(n: number): { text: string; sub: string } | null {
  if (n <= 0) return null;
  return { text: n === 1 ? 'You opened 1 tab' : `You opened ${n} tabs`, sub: n === 1 ? 'it stays open for the agent' : 'they stay open for the agent' };
}

/** Watching, a press on the live page takes control (#3950); not while someone else holds it. */
export function pressTakes(o: { type: string; controller: Controller; phase: Phase }): boolean {
  return o.type === 'mousePressed' && o.controller === 'agent' && o.phase === 'live';
}

// ── the frame in its box ───────────────────────────────────────────────────

/** The largest rectangle with the page's aspect ratio inside the box, in whole CSS pixels, centred.
 *  Whole pixels: a fractional size would re-lay out and blur as frames arrive. */
export function fitRect(boxW: number, boxH: number, pageW: number, pageH: number): { width: number; height: number; left: number; top: number } {
  if (!(boxW > 0 && boxH > 0)) return { width: 0, height: 0, left: 0, top: 0 };
  const ar = pageW > 0 && pageH > 0 ? pageW / pageH : 16 / 9;
  let width = boxW, height = boxW / ar;
  if (height > boxH) { height = boxH; width = boxH * ar; }
  width = Math.max(1, Math.floor(width)); height = Math.max(1, Math.floor(height));
  return { width, height, left: Math.floor((boxW - width) / 2), top: Math.floor((boxH - height) / 2) };
}

/** How long the area a person drives in must keep its size before the browser's window is fitted to it:
 *  a drag of the window or the drawer's slide asks once, at its end. */
export const FIT_DEBOUNCE_MS = 150;
/**
 * What a person in control asks the browser's window to be (Platinum.fitWindow, apps/api liveRelay.ts), or
 * null. Only while they drive under a handoff of their own (`driving`), on a link that says fitting is on
 * (`on`: Platinum.getLiveInfo's fit_window, and the page is the screencast, not a headful display stream),
 * with a tab shown and an area of some size: the area in whole CSS pixels, which the relay and the browser
 * clamp. Watching, following the agent and a view-only link never ask: the page is scaled to fit then. A
 * drive link names its handoff (`handoff`); a handoff's own link needs not.
 */
export function fitAsk(o: { on: boolean; driving: boolean; targetId: string | null | undefined; box: { w: number; h: number }; handoff?: string | null }):
  { targetId: string; width: number; height: number; handoff?: string } | null {
  const width = Math.floor(o.box.w), height = Math.floor(o.box.h);
  if (!o.on || !o.driving || !o.targetId || !(width >= 1 && height >= 1)) return null;
  return { targetId: o.targetId, width, height, ...(o.handoff ? { handoff: o.handoff } : {}) };
}

/** Screencast frames as big as the box on this screen (device pixels), capped, so text is sharp on a
 *  high-DPI display without asking for more than is shown. Chromium never sends frames larger than the
 *  page itself, so a small page costs no more. */
export const FRAME_CAP = { w: 2560, h: 1600 };
export function screencastSize(rect: { width: number; height: number }, dpr: number): { maxWidth: number; maxHeight: number } {
  const d = Math.min(Math.max(dpr || 1, 1), 3);
  return {
    maxWidth: Math.min(FRAME_CAP.w, Math.max(320, Math.round(rect.width * d))),
    maxHeight: Math.min(FRAME_CAP.h, Math.max(200, Math.round(rect.height * d))),
  };
}

/** Whether a new frame size is worth restarting the screencast for: a change of more than 15%,
 *  so a window being dragged does not restart it on every pixel. */
export function needsRescreen(prev: { maxWidth: number; maxHeight: number } | null, next: { maxWidth: number; maxHeight: number }): boolean {
  if (!prev) return true;
  const d = (a: number, b: number) => Math.abs(a - b) / Math.max(a, b);
  return d(prev.maxWidth, next.maxWidth) > 0.15 || d(prev.maxHeight, next.maxHeight) > 0.15;
}

// ── the address bar ────────────────────────────────────────────────────────

export const SEARCH_URL = 'https://duckduckgo.com/?q=';

/** What Enter in the address bar opens: a URL as normalizeAddress reads it, else a web search for the
 *  words. Nothing for an empty bar. A scheme the address bar never opens (javascript:, file:, chrome:)
 *  is searched for as text, never opened. */
export function addressTarget(input: string): { url: string; search: boolean } | null {
  const s = (input || '').trim();
  if (!s) return null;
  const url = normalizeAddress(s);
  if (url) return { url, search: false };
  return { url: SEARCH_URL + encodeURIComponent(s), search: true };
}

/** The address bar's text while it is not being edited: the URL without https:// and a bare trailing
 *  slash; a blank tab and the New Tab page show nothing (the placeholder asks where to go). */
export function displayUrl(url: string): string {
  if (!url || url === 'about:blank' || isNewTabPage(url)) return '';
  if (!/^https?:\/\//i.test(url)) return url;
  return url.replace(/^https:\/\//i, '').replace(/^([^/?#]+)\/$/, '$1');
}

/** Whether the shown page is served over TLS (the lock in the address bar). */
export const isSecure = (url: string) => /^https:\/\//i.test(url || '');

// ── tabs ───────────────────────────────────────────────────────────────────

/** The tab to show once `closing` closes: itself if another tab was shown, else the tab to its right,
 *  else to its left (as Chrome does); null when it was the last one. */
export function nextAfterClose(ids: readonly string[], closing: string, watched: string | null): string | null {
  if (watched && watched !== closing && ids.includes(watched)) return watched;
  const i = ids.indexOf(closing);
  if (i < 0) return watched;
  return ids[i + 1] ?? ids[i - 1] ?? null;
}

/** A tab's monogram colour: one of eight hues by its host, so tabs of one site look alike. Favicons
 *  are not fetched: the viewer's own request to a site would show the site who watches the browser. */
export function hueOf(url: string): number {
  const host = /^https?:/i.test(url || '') ? hostOf(url).replace(/^www\./, '') : '';
  if (!host) return -1;
  let h = 0;
  for (let i = 0; i < host.length; i++) h = (h * 31 + host.charCodeAt(i)) >>> 0;
  return (h % 8) * 45;
}

/** Chromium's DevTools port inside a browser (apps/api cdp-filter.cjs DEVTOOLS_PORT). */
export const DEVTOOLS_PORT = 9222;

/** A loopback, private, link-local or shared (CGNAT) address, or a localhost name, as the URL standard
 *  writes a host (so 0x7f000001 is 127.0.0.1). */
export function privateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128);
  }
  if (h.startsWith('[')) {
    const v6 = h.slice(1, -1);
    return v6 === '::1' || v6 === '::' || /^f[cd][0-9a-f]{0,2}:/.test(v6) || /^fe[89ab][0-9a-f]?:/.test(v6) || /^::ffff:(7f|a|c0a8|a9fe)/.test(v6);
  }
  return false;
}

export type Hidden = { kind: 'private' | 'internal' | 'devtools'; where: string } | null;

/**
 * Why the live view shows nothing of a tab, or null when it shows it. No link shows Chromium's own
 * pages (chrome://, an error page, file://) or its DevTools port. The New Tab page is the exception that
 * is not "hidden": the view shows it as an empty New Tab with the address bar ready (BrowserView.tsx). A drive link, the dashboard's, does
 * not show a loopback or private address either: a public page's redirect can take a tab there (apps/api
 * liveScope.ts driveTarget). A view or control link does, so with one of those (an older API) such a tab
 * is shown. `mode` null (not answered yet) is read as the dashboard's drive.
 */
export function hiddenTab(url: string, mode: string | null): Hidden {
  if (!url || /^about:(blank|srcdoc)/i.test(url) || /^data:/i.test(url) || isNewTabPage(url)) return null;
  let u: URL;
  try { u = new URL(url); } catch { return { kind: 'internal', where: url }; }
  if (u.protocol === 'blob:') return null;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { kind: 'internal', where: url.replace(/\/$/, '') };
  if (Number(u.port || (u.protocol === 'https:' ? 443 : 80)) === DEVTOOLS_PORT) return { kind: 'devtools', where: u.host };
  if (mode === 'view' || mode === 'control') return null;
  return privateHost(u.hostname) ? { kind: 'private', where: u.host } : null;
}

/** The placeholder's words for a tab the live view does not show. */
export function hiddenText(h: NonNullable<Hidden>): { title: string; body: string } {
  if (h.kind === 'devtools') return { title: 'Not shown here', body: `This tab is on Chromium's DevTools port (${h.where}). The live view never shows it.` };
  if (h.kind === 'internal') return { title: 'Not shown here', body: `This tab is on one of the browser's own pages (${h.where}). The live view shows only web pages.` };
  return { title: 'Not shown here', body: `This tab is on a private or internal address (${h.where}). The live view shows only public web pages.` };
}

// ── connection ─────────────────────────────────────────────────────────────

/** How long to wait before reconnect attempt `n` (0-based): at once (a drop is most often one socket, a
 *  control plane's deploy say), then 1 s, 2 s, 4 s, 8 s, then every 10 s. */
export function reconnectDelay(n: number): number {
  if (n <= 0) return 0;
  return Math.min(10_000, 1000 * 2 ** Math.min(n - 1, 4));
}

// ── what is wrong with the picture ─────────────────────────────────────────

export type ScreenNote = { kind: 'crashed' | 'taking' | 'stalled' | 'background'; title: string; sub: string; status: string } | null;

/** How long after a person takes control their waiting input reads as the handoff opening it, not as a page that
 *  does not respond: the handoff holds it until every control plane holds the agent (apps/api live.ts
 *  HANDOFF_SETTLE_MS, 8.5 s at most from the write, plus a process's own 5 s of slack). Dev, 12-05: 5.0 s. */
export const TAKING_MS = 15_000;

/**
 * What the live page's picture needs said, or null when it is simply the page (live-session.ts Screen and
 * InputState). Only while live: every other phase has its own card.
 *   crashed     the tab's page crashed (or draws nothing): reload it
 *   taking      the person's input waits for their handoff to open it: until `settlingUntil` (this page's clock,
 *               TAKING_MS from taking control), the agent's connections are held first, on every control plane.
 *               `inputAt` (the handoff's input_at, the API's clock) gives the time left when it is ahead
 *   stalled     the page has not taken input for live-session.ts STALL_MS: a script that does not end
 *   background  the tab is behind another in Chromium's window, which draws only its front tab: the
 *               picture is a still from `stillAt`, taken again when the tab moves
 */
export function screenNote(o: { phase: Phase; screen: string; input: string; settlingUntil: number | null; inputAt?: number | null; stillAt: number | null; now: number }): ScreenNote {
  if (o.phase !== 'live') return null;
  if (o.screen === 'crashed') return { kind: 'crashed', title: 'This tab crashed', sub: 'Its page stopped and draws nothing. Reload it to start it again.', status: 'Crashed' };
  if (o.input !== 'ok' && o.settlingUntil !== null && o.now < o.settlingUntil) {
    const left = o.inputAt ? Math.ceil((o.inputAt - o.now) / 1000) : 0;
    const when = left > 0 ? `within ${left} s` : 'in a moment';
    return { kind: 'taking', title: 'Taking control…', sub: `The agent's input is held first, so you never act at once. Yours goes through ${when}.`, status: 'Taking control' };
  }
  if (o.input === 'stalled') return { kind: 'stalled', title: 'The page is not responding', sub: 'It has not taken your input for a few seconds: a script on it may be busy.', status: 'Not responding' };
  if (o.screen === 'background') {
    const age = o.stillAt === null ? '' : o.now - o.stillAt < 5000 ? ' taken just now' : ` taken ${uptime(o.stillAt, o.now)} ago`;
    return { kind: 'background', title: 'Background tab', sub: `Chromium draws only the front tab of its window: this picture is a still${age}, and a new one is taken when the tab moves.`, status: 'Live · background tab' };
  }
  return null;
}

/** Whether "+" and the address bar take a press: while the page is up, and while the view (re)connects to a
 *  running browser (the action waits for the session: use-live.ts, live-session.ts actionQueue). */
export const canQueue = (p: Phase) => p === 'live' || p === 'empty' || p === 'connecting' || p === 'lost';

// ── facts ──────────────────────────────────────────────────────────────────

/**
 * The run limit's row (max_duration_minutes): `expires_at` is when a running browser is paused (or deleted, with
 * on_expire "delete"), whatever it is doing; a paused browser has none (docs/browsers-manage.md). Ahead, it is
 * said as what comes: "Pauses at 01:07" / "Deletes at 01:07", never "Paused at" (12-05: a running browser read
 * "Paused at 01:07 AM"). Past it and still running, the pause is under way (it comes within a minute); the past
 * tense only once it happened (the read says paused or deleted). The day is named when it is not today.
 */
export function expiryFact(b: { expires_at?: string | null; on_expire?: string | null; status?: string | null }, now = Date.now(),
  time: (d: Date) => string = (d) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  day: (d: Date) => string = (d) => d.toLocaleDateString([], { month: 'short', day: 'numeric' })): { label: string; value: string; title: string } | null {
  if (!b.expires_at) return null;
  const at = new Date(b.expires_at);
  if (!Number.isFinite(at.getTime())) return null;
  const del = b.on_expire === 'delete';
  const when = (at.toDateString() === new Date(now).toDateString() ? '' : day(at) + ', ') + time(at);
  const title = `Its run limit (max_duration_minutes): it is ${del ? 'deleted' : 'paused'} at ${when}, whatever it is doing. Resuming starts the clock again.`;
  if (at.getTime() > now) return { label: del ? 'Deletes at' : 'Pauses at', value: when, title };
  if (b.status === (del ? 'deleted' : 'paused')) return { label: del ? 'Deleted at' : 'Paused at', value: when, title };
  return { label: del ? 'Deleting' : 'Pausing', value: `now (its limit was ${when})`, title };
}

/** "45 s", "12 m", "3 h 5 m", "2 d 4 h" since `from`. */
export function uptime(from: string | number | null | undefined, now = Date.now()): string {
  if (from == null) return '';
  const t = typeof from === 'number' ? from : new Date(from).getTime();
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} m`;
  const hrs = Math.floor(m / 60);
  if (hrs < 24) return m % 60 ? `${hrs} h ${m % 60} m` : `${hrs} h`;
  const d = Math.floor(hrs / 24);
  return hrs % 24 ? `${d} d ${hrs % 24} h` : `${d} d`;
}

type Proxy = { type?: string; country?: string | null; exit_ip?: string | null; server?: string | null } | null | undefined;

/** The proxy as one line: "Direct", "Residential · US · 88.216.249.133", "Own proxy · DE". */
export function proxyLine(p: Proxy): string {
  if (!p || !p.type || p.type === 'none') return 'Direct';
  const kind = p.type === 'managed' ? 'Residential' : 'Own proxy';
  return [kind, p.country || null, p.exit_ip || null].filter(Boolean).join(' · ');
}

/** The identity a page reads, from the browser's user agent (Browser.getVersion): its OS and Chrome
 *  version, or null when the agent string says neither. */
export function uaSummary(ua: string | null | undefined): { os: string; chrome: string | null; headless: boolean } | null {
  if (!ua) return null;
  const os = /Windows NT/.test(ua) ? 'Windows' : /Macintosh|Mac OS X/.test(ua) ? 'macOS' : /Android/.test(ua) ? 'Android'
    : /iPhone|iPad/.test(ua) ? 'iOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux|X11/.test(ua) ? 'Linux' : '';
  const v = /(?:Headless)?Chrome\/(\d+)/.exec(ua);
  if (!os && !v) return null;
  return { os: os || 'unknown OS', chrome: v ? v[1] : null, headless: /HeadlessChrome/.test(ua) };
}

/** The handoff's time left as "9:41", or "" once past. */
export function timeLeft(until: string | null | undefined, now = Date.now()): string {
  if (!until) return '';
  const s = Math.floor((new Date(until).getTime() - now) / 1000);
  if (!(s > 0)) return '';
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// ── the view's address in the dashboard ────────────────────────────────────

const VIEW_PARAM = 'browser';
export const BROWSER_ID = /^brw_[0-9A-Za-z]{10,40}$/;

/** `/dashboard?browser=<id>#browsers` opens the full-size view of that browser: a link to it can be
 *  bookmarked or shared within the org, and Back closes it. Anything that is not a browser id is no view. */
export function viewIdFromSearch(search: string): string | null {
  const id = new URLSearchParams(search || '').get(VIEW_PARAM);
  return id && BROWSER_ID.test(id) ? id : null;
}

/** The full-size view's own address: what "Open" and "Launch & open" open, in a browser tab of its own. */
export const viewHref = (id: string): string => `/dashboard${searchWithView('', id)}#browsers`;

/** Opens `href` in a new browser tab, cut off from this page (no window.opener), and returns it; null when
 *  the browser blocked it (the caller then opens the view in place). `open` is window.open. */
export function openViewTab(open: (url: string, target: string) => any, href: string): any {
  const w = open(href, '_blank');
  if (!w) return null;
  try { w.opener = null; } catch { /* cross-origin: nothing to cut */ }
  return w;
}

/** The location's search with the view's browser set (or removed, for null), other params kept. */
export function searchWithView(search: string, id: string | null): string {
  const q = new URLSearchParams(search || '');
  if (id) q.set(VIEW_PARAM, id); else q.delete(VIEW_PARAM);
  const out = q.toString();
  return out ? `?${out}` : '';
}

// ── the CAPTCHA chip in the address bar (BrowserView.tsx Omnibox) ─────────────
// What the browser's newest CAPTCHA solve says (GET /v1/browsers/:id/captcha?limit=1, the report the API keeps
// for a browser created with `captcha`, apps/api browsers/captcha.ts captchaReport): a solve under way is
// "Solving CAPTCHA…", one that worked "CAPTCHA solved" for a moment, one that failed "CAPTCHA needs you" (a
// press takes control). Shown for the tab the solve was on (its host), as Chrome shows a chip for the page.
// A browser without solving has no agent watching its pages and no report: no chip. The words never name
// a CAPTCHA vendor or the solver.

/** The newest solve, as the report lists it (`solves[0]`). */
export type CaptchaSolve = {
  id: string; status: string; host?: string | null; code?: string | null;
  created_at?: string | null; settled_at?: string | null;
};
export type CaptchaChipKind = 'solving' | 'solved' | 'needs';
/** The words of each state; `needs` is also the button's name. */
export const CAPTCHA_CHIP_TEXT: Record<CaptchaChipKind, string> = {
  solving: 'Solving CAPTCHA…', solved: 'CAPTCHA solved', needs: 'CAPTCHA needs you',
};
/** "CAPTCHA solved" shows this long after the view first saw it. */
export const CAPTCHA_SOLVED_MS = 3000;
/** A solve settled longer ago than this is not news when the view first reads it (it opened later). */
export const CAPTCHA_FRESH_MS = 30_000;
/** A failed solve asks for the person this long (the CAPTCHA stays on its page until someone solves it). */
export const CAPTCHA_NEEDS_MS = 120_000;
/** A solve pending longer than the API keeps one (captcha.ts PENDING_MAX_MS) is not under way any more. */
export const CAPTCHA_PENDING_MAX_MS = 6 * 60_000;
/** While a solve is pending its report is read again this often: the view's own pace while a browser changes
 *  state (BrowserView reads the browser every 2 s then), never faster. */
export const CAPTCHA_PENDING_READ_MS = 2000;
/** After the browser's tabs move (a page loads, a title changes), reads this long after: the agent waits up to
 *  10 s for a free pass before it asks for a solve (none for reCAPTCHA v2, none for Turnstile unless the click is on, docs/browsers-captcha.md),
 *  so a solve it asked for is listed by one of them. Never closer than the view's 2 s pace; a new move starts over. */
export const CAPTCHA_AFTER_MOVE_MS = [2500, 5000, 8000, 11_000] as const;

/** Whether a browser has a CAPTCHA report to read: one created with solving, auto or manual. */
export const captchaReadable = (b: { captcha?: { solve?: string } | null } | null | undefined) =>
  !!b && (b.captcha?.solve === 'auto' || b.captcha?.solve === 'manual');

/** A host as a person reads it: lowercase, no port, no `www.`. */
const siteOf = (h: string | null | undefined) => String(h || '').toLowerCase().replace(/:\d+$/, '').replace(/^www\./, '');

/**
 * The chip for the shown tab, or none. `host` is the shown tab's (browser-tabs.ts hostOf), `seenAt` when this
 * view first saw the solve in its current status (its own clock: a solve's "solved" moment is the view's, so a
 * clock that differs from the API's does not cut it short), `driving` whether the person is in control.
 */
export function captchaChip(last: CaptchaSolve | null | undefined, o: { now: number; host: string; seenAt: number; driving: boolean }): CaptchaChipKind | null {
  if (!last) return null;
  // On another site than the shown tab: that tab's chip, not this one's.
  if (last.host && o.host && siteOf(last.host) !== siteOf(o.host)) return null;
  const created = Date.parse(last.created_at || '');
  if (last.status === 'pending') return Number.isNaN(created) || o.now - created < CAPTCHA_PENDING_MAX_MS ? 'solving' : null;
  const settled = Date.parse(last.settled_at || last.created_at || '');
  const age = Number.isNaN(settled) ? Infinity : o.now - settled;
  if (last.status === 'solved' || last.status === 'passed') {
    return age < CAPTCHA_FRESH_MS && o.now - o.seenAt < CAPTCHA_SOLVED_MS ? 'solved' : null;
  }
  // Failed: the person is asked, unless they are already driving.
  if (last.status === 'failed') return !o.driving && age < CAPTCHA_NEEDS_MS ? 'needs' : null;
  return null;
}

/** The newest solve of a report (GET /v1/browsers/:id/captcha), or null for a report without one. */
export function newestSolve(report: unknown): CaptchaSolve | null {
  const s = (report as { solves?: unknown } | null)?.solves;
  const first = Array.isArray(s) ? s[0] : null;
  return first && typeof first.id === 'string' && typeof first.status === 'string' ? first as CaptchaSolve : null;
}
