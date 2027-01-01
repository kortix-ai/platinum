// A live link limited to origins (POST /v1/browsers/:id/live-url allowed_origins): where the
// person on that link can send the browser's tabs, enforced in the guest, by the CDP proxy
// (cdp-proxy.cjs), while the link is connected.
//
// The control plane opens the link's connection to the proxy with `?pt_origins=<rules>` (the
// edge strips only the preview token, so the query reaches the guest). The proxy then:
//
//   1. Starts the guard before the connection reaches Chromium: one CDP session of its own on
//      the browser target, which pauses every document request in the browser at the request
//      stage (Fetch.enable, resourceType Document) and watches the targets. A browser-level pause
//      sees every tab's requests, a tab Chromium is still creating included: a link click, a
//      form post, a meta refresh, a script's location change, window.open (with or without its
//      opener, target=_blank), and every hop of a server redirect, each as its own paused request.
//   2. Lets each top-level document request go (a page's main frame: its frame id is the page
//      target's id) only if every guarded connection's rules allow its URL. One that is not is
//      failed as aborted, so the tab stays on the page it was on (no error page commits), and each
//      connection that refused it gets `Platinum.navigationBlocked {url, targetId, redirect}`, its
//      URL without query or fragment. A tab its opener made only to go there (it never left
//      about:blank) is closed. Frames inside a page are not judged: a sign-in page embeds other
//      origins (a captcha, an SSO widget), and only the top-level page is where the person is.
//   3. Answers, on the guarded connection itself, a Page.navigate or Target.createTarget whose URL
//      is not allowed (about:blank is) with an error, never sending it on: a data: page, which has
//      no request to pause, cannot be opened through it either.
//   4. Tells the connection, as the first message after the handshake, which rules it enforces
//      (`Platinum.originGuard {origins}`): the control plane lets none of the link's messages
//      through until it reads exactly its own rules there, so a guest whose proxy predates this
//      (it would ignore the query) never carries a limited link.
//   5. Ends with the connection: the pause stops once no guarded connection is left. If the
//      session ends while one is (Chromium restarted), every guarded connection is closed.
//
// The agent is not limited by default: a Page.navigate, Target.createTarget with a URL, history
// step or reload sent through any other connection (the agent's CDP URL, an unlimited link) leaves
// a ticket here for one URL in one tab: a navigate's or a new tab's URL, the tab's own URL for a
// reload, the entry's URL for a history step (read from Chromium, which that step's request waits
// for). A new tab's ticket is for the tab Target.createTarget answers it made; until that answer,
// only for a tab made after the ticket, by no page, with no document yet. A tab's ticket replaces
// the one before it, a history step's is gone once the tab's URL changes, and none outlives
// TICKET_MS. The request that matches it goes, with every hop of its redirects, and its document is
// the one commit there that is the agent's: it is not judged when it commits, and every other
// commit of that tab is. Navigations a page
// starts are judged whoever caused them, the agent's clicks and scripts included, while a limited
// link is connected: Chromium does not say which connection's input or script it was. A connection
// relayed byte for byte (a browser created with console_events, cdp-proxy.cjs part 4) leaves no
// tickets: its navigations are judged too.
//
// A document with no network request of its own (a page restored from the back/forward cache, a
// service worker's answer, a page a speculation rule prefetched or prerendered) cannot be paused:
// it is judged when it commits, from discovery, and a tab it took off the rules is sent back to
// the last URL they allowed there (or closed), and the connection is told. Chromium gives no
// DevTools pause or switch for a speculative load (Chromium 159: no Fetch session, the browser's or
// the page's, sees its request; Page.setPrerenderingAllowed does not stop a cross-site one), so the
// prefetch request itself, without cookies, reaches the other origin as the allowed page's other
// requests do. Meanwhile the control plane shows the person nothing of it and refuses its input: a
// limited link shows and drives only tabs on its allowed origins (liveScope.ts policyFor).
// Subresources (fetch, XHR, images) of an allowed page go where that page sends them: the allowed
// site is trusted to be the site, as frames inside it are. A service worker's own update check is
// the worker's request, not a page, and goes too.
//
// A private context's tabs (the browser's login component's, cdp-filter.cjs header) are left alone:
// their requests go unjudged, they are not watched, sent back or closed, and no connection is told
// of them. For a client they do not exist.
//
// Rules are canonical strings, as the control plane writes them (live.ts originRules):
//   https://www.example.com         that origin only (scheme, host, port)
//   https://*.example.com           example.com and every host under it, same scheme and port

'use strict';

/** At most this many rules on one link. */
const MAX_RULES = 20;
/** How long a ticket waits for the request it lets go. */
const TICKET_MS = 10000;
/** At most this many tickets and exempt request ids are kept (oldest go first). */
const KEEP = 256;
/** How long the guard session may take to start before a guarded connection is refused. */
const START_MS = 5000;
/** A tab opened by a page this recently, still blank, whose first navigation is refused, is closed. */
const NEW_TAB_MS = 5000;
/** The query parameter the control plane sends the rules in (liveRelay.ts liveUpgrade). */
const PARAM = 'pt_origins';

/** One rule (canonical, as above), parsed; null when it is not one. */
function parseRule(s) {
  if (typeof s !== 'string' || s.length > 300) return null;
  const m = /^(https?):\/\/(\*\.)?([^/?#@\\\s*]+)$/.exec(s);
  if (!m) return null;
  let u;
  try { u = new URL(`${m[1]}://${m[3]}`); } catch { return null; }
  if (u.username || u.password || u.pathname !== '/' || u.search || u.hash || !u.hostname || u.hostname.endsWith('.')) return null;
  // Canonical only: what the URL standard writes back, so both sides compare the same strings.
  if (`${u.protocol}//${m[2] || ''}${u.host}` !== s) return null;
  const ip = u.hostname.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname);
  if (m[2] && ip) return null;
  return { scheme: u.protocol, host: u.hostname, port: u.port, sub: !!m[2], text: s };
}

/** A list of rules, parsed: null when it is empty, too long, or any one is not a rule. */
function parseRules(list) {
  if (!Array.isArray(list) || !list.length || list.length > MAX_RULES) return null;
  const out = [];
  for (const s of list) { const r = parseRule(s); if (!r) return null; out.push(r); }
  return out;
}

/** Whether a URL is on an origin the rules allow: http(s) only, by scheme, host and port. */
function allows(rules, url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const h = u.hostname;
  return rules.some((r) => r.scheme === u.protocol && r.port === u.port && (h === r.host || (r.sub && h.endsWith(`.${r.host}`))));
}

/** Where a limited link's tab may be shown: blank, or on an allowed origin (a blob by its origin). */
function shows(rules, url) {
  if (url === '' || url === undefined || /^about:blank(?:[?#]|$)/i.test(url)) return true;
  if (typeof url !== 'string') return false;
  if (/^blob:/i.test(url)) return allows(rules, url.slice(5));
  return allows(rules, url);
}

/** Where a limited link may send a tab itself: blank, or an allowed origin. */
const opens = (rules, url) => url === undefined || url === '' || /^about:blank$/i.test(url) || allows(rules, url);

/** The rules a guarded connection asked for, from its upgrade request's path: undefined when it
 *  asks for none, null when what it sent is not a list of rules. */
function rulesOf(path) {
  let q;
  try { q = new URL(path, 'http://guest').searchParams; } catch { return null; }
  if (!q.has(PARAM)) return undefined;
  const all = q.getAll(PARAM);
  return all.length === 1 ? parseRules(all[0].split(',')) : null;
}

/** A tab still on its first, empty document: blank, with no title (a page that wrote into it has one). */
const untouched = (pg) => (!pg.url || pg.url === 'about:blank') && (!pg.title || pg.title === 'about:blank');
const bare = (url) => { try { const u = new URL(url); u.search = ''; u.hash = ''; return u.toString(); } catch { return ''; } };
const norm = (url) => { try { const u = new URL(url); u.hash = ''; return u.toString(); } catch { return null; } };
/** The commands that navigate, read from every connection the proxy relays (command): the proxy hands the
 *  guard only these from a connection it does not limit, when it has read the command's method. */
const NAV_METHODS = new Set(['Page.navigate', 'Page.navigateToHistoryEntry', 'Page.reload', 'Target.createTarget']);
const NAV = new RegExp(`"(?:${[...NAV_METHODS].map((x) => x.replace('.', '\\.')).join('|')})"`);

/**
 * The guard (the top of this file). `browserPath()` names Chromium's browser target, `port` is its
 * DevTools port, `privateContext(id)` says whether a browser context is private (the restricted
 * filter's). `open(rules, {emit, kill})` starts a guarded connection: a handle once the pause is
 * on ({close, attach}), or null when it could not be. `command(...)` reads each client message of
 * every connection the proxy relays (hide), before it goes on.
 */
function createGuard({ browserPath, port, log = () => {}, privateContext = () => false }) {
  const links = new Set();
  /** The session: its socket, a call, and whether the pause is on (`ready`, a promise). */
  let sess = null;
  /** Page targets, as discovery reports them: url, title, opener, when first seen, the last URL every
   *  rule allowed (`last`) and the times it was sent back (`reverts`). */
  const pages = new Map();
  let tickets = [];
  const exempt = new Set();
  /** Per tab, the URL a ticket's request loaded (its last redirect hop): the agent's navigation there,
   *  whose document is not judged when it commits. Its first commit there ends it, as does any other
   *  document taking the tab to another origin, or a request of the tab's that no ticket let go. */
  const agentTo = new Map();
  /** A ticket: the tab's (`target`) next request for `url` goes. A new tab's has no tab until
   *  Target.createTarget answers (`target` null, `at` when it was asked). A history step's learns its
   *  URL from Chromium (`ready`) and is gone when the tab's URL changes (`step`). */
  const add = (t) => {
    tickets = tickets.filter((k) => t.target === null || k.target !== t.target).concat(t);
    if (tickets.length > KEEP) tickets = tickets.slice(-KEEP);
  };
  const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
  const remember = (set, v) => { if (set.size >= KEEP) set.delete(set.values().next().value); set.add(v); };

  function start() {
    const s = { ws: null, pending: new Map(), next: 0, over: false };
    s.call = (method, params, sessionId) => new Promise((resolve) => {
      if (!s.ws || s.ws.readyState !== 1) return resolve(null);
      const id = ++s.next;
      s.pending.set(id, resolve);
      s.ws.send(JSON.stringify({ id, method, params: params || {}, ...(sessionId ? { sessionId } : {}) }));
    });
    const end = (why) => {
      if (s.over) return;
      s.over = true;
      for (const r of s.pending.values()) r(null);
      s.pending.clear();
      try { s.ws && s.ws.close(); } catch { /* closing */ }
      if (sess !== s) return;
      sess = null;
      pages.clear();
      // Fail closed: a guarded connection never outlives its pause.
      if (links.size) log(`origin guard: the session ended (${why}); closing ${links.size} limited connection(s)`);
      for (const l of [...links]) { links.delete(l); try { l.kill(); } catch { /* gone */ } }
    };
    s.end = end;
    s.ready = (async () => {
      const path = await browserPath();
      if (!path || s.over) return false;
      const ws = s.ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      const opened = new Promise((r) => { ws.onopen = () => r(true); ws.onerror = () => { r(false); end('error'); }; });
      ws.onclose = () => end('closed');
      ws.onmessage = (m) => {
        let msg;
        try { msg = JSON.parse(m.data); } catch { return; }
        if (msg.id) { const r = s.pending.get(msg.id); if (r) { s.pending.delete(msg.id); r(msg.error ? null : (msg.result || {})); } return; }
        const p = msg.params || {};
        if (msg.method === 'Fetch.requestPaused') paused(s, p);
        else if ((msg.method === 'Target.targetCreated' || msg.method === 'Target.targetInfoChanged') && p.targetInfo && p.targetInfo.type === 'page'
          && !privateContext(p.targetInfo.browserContextId)) {
          const t = p.targetInfo, was = pages.get(t.targetId);
          const pg = { ...(was || { at: Date.now(), reverts: [] }), url: t.url, title: t.title, opener: t.openerId };
          if (links.size && [...links].every((l) => shows(l.rules, t.url))) pg.last = t.url;
          pages.set(t.targetId, pg);
          if (was && msg.method === 'Target.targetInfoChanged') {
            committed(s, t.targetId, was.url, pg);
            if (t.url !== was.url) tickets = tickets.filter((k) => k.target !== t.targetId || !k.step);
          }
        } else if (msg.method === 'Target.targetDestroyed') { pages.delete(p.targetId); agentTo.delete(p.targetId); }
      };
      if (!(await opened)) return false;
      const ok = await s.call('Target.setDiscoverTargets', { discover: true })
        && await s.call('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] });
      if (!ok) { end('the pause did not start'); return false; }
      return !s.over;
    })().catch((e) => { end(e.message); return false; });
    return s;
  }

  /** A page's main frame: its frame id is the page target's (a frame inside a page is not a page).
   *  Not a private context's page: those are never judged (the top). */
  async function top(s, frameId) {
    if (typeof frameId !== 'string') return false;
    if (pages.has(frameId)) return true;
    const r = await s.call('Target.getTargetInfo', { targetId: frameId });
    return !!(r && r.targetInfo && r.targetInfo.type === 'page' && !privateContext(r.targetInfo.browserContextId));
  }

  /** Whether a tab may be the one a new tab's ticket asked for, before Target.createTarget has said
   *  which: made after the ticket, by no page (no opener), and with no document yet (no title). */
  function unborn(t, id) {
    const pg = pages.get(id);
    return !!pg && pg.at >= t.at && !pg.opener && !pg.title && (!pg.url || pg.url === 'about:blank' || norm(pg.url) === t.url);
  }

  /** A request a ticket lets go, or a hop of a redirect from one. */
  function ticketed(requestId, from, frameId, url) {
    if (exempt.has(requestId) || (from && exempt.has(from))) { remember(exempt, requestId); return true; }
    const now = Date.now(), want = norm(url);
    tickets = tickets.filter((t) => t.until > now);
    const i = want ? tickets.findIndex((t) => t.url === want && (t.target === frameId || (t.target === null && unborn(t, frameId)))) : -1;
    if (i < 0) return false;
    tickets.splice(i, 1);
    remember(exempt, requestId);
    return true;
  }

  async function paused(s, p) {
    const { requestId, frameId, resourceType, redirectedRequestId } = p;
    const url = String((p.request && p.request.url) || '');
    let verdict = 'go';
    try {
      if (links.size && resourceType === 'Document' && await top(s, frameId)) {
        // A history step's ticket is still reading its entry's URL: its request waits for it.
        const reading = tickets.filter((t) => t.ready && t.target === frameId).map((t) => t.ready);
        if (reading.length) await within(Promise.all(reading), START_MS);
        if (ticketed(requestId, redirectedRequestId, frameId, url)) { if (norm(url)) agentTo.set(frameId, norm(url)); }
        else {
          const refusing = [...links].filter((l) => !allows(l.rules, url));
          if (refusing.length) {
            verdict = 'refused';
            const ev = { method: 'Platinum.navigationBlocked', params: { url: bare(url), targetId: frameId, redirect: !!redirectedRequestId } };
            for (const l of refusing) l.emit(ev);
          } else agentTo.delete(frameId);
        }
      }
    } catch (e) {
      // Judged nothing: a document request that could not be judged does not go.
      log(`origin guard: ${e.message}`);
      verdict = links.size ? 'refused' : 'go';
    }
    if (verdict === 'go') return s.call('Fetch.continueRequest', { requestId });
    s.call('Fetch.failRequest', { requestId, errorReason: 'Aborted' });
    const pg = pages.get(frameId);
    if (pg && pg.opener && untouched(pg) && Date.now() - pg.at < NEW_TAB_MS) s.call('Target.closeTarget', { targetId: frameId });
  }

  /**
   * A tab's document moved to another origin. It is judged here, after the fact, unless it is the
   * agent's: the document its ticketed request loaded (agentTo), or one with no request a ticket of
   * this tab names (the agent's step to a cached page, a service worker's answer to its navigation).
   * This is the only check of a document that needed no request (a page restored from the
   * back/forward cache, a service worker's answer, a prefetched or prerendered page); one whose
   * request was refused never commits. Off the rules, it is sent back to the last URL the rules
   * allowed there, and the connections it was refused for are told. A tab with no such URL, or sent
   * back three times in TICKET_MS, is closed. The control plane showed it nothing meanwhile (liveScope.ts).
   */
  function committed(s, id, was, pg) {
    const origin = (u) => { try { return new URL(u).origin; } catch { return u; } };
    const moved = origin(pg.url) !== origin(was), mine = agentTo.has(id) && agentTo.get(id) === norm(pg.url);
    if (mine || (moved && agentTo.has(id))) agentTo.delete(id);
    if (!links.size || pg.url === was || !moved || mine) return;
    const refusing = [...links].filter((l) => !shows(l.rules, pg.url));
    if (!refusing.length) return;
    const now = Date.now();
    tickets = tickets.filter((t) => t.until > now);
    const i = tickets.findIndex((t) => t.target === id && t.url !== null && t.url === norm(pg.url));
    if (i >= 0) { tickets.splice(i, 1); return; }
    const ev = { method: 'Platinum.navigationBlocked', params: { url: bare(pg.url), targetId: id, redirect: false, committed: true } };
    for (const l of refusing) l.emit(ev);
    pg.reverts = pg.reverts.filter((t) => t > now - TICKET_MS).concat(now);
    log(`origin guard: tab ${id} reached another origin with no request; sending it back`);
    void (async () => {
      const a = pg.last && pg.reverts.length <= 3 ? await s.call('Target.attachToTarget', { targetId: id, flatten: true }) : null;
      if (!a || !a.sessionId) return s.call('Target.closeTarget', { targetId: id });
      const r = await s.call('Page.navigate', { url: pg.last }, a.sessionId);
      s.call('Target.detachFromTarget', { sessionId: a.sessionId });
      if (!r || r.errorText) s.call('Target.closeTarget', { targetId: id });
    })();
  }

  /** The pause ends with the last guarded connection. */
  function release(link) {
    if (!links.delete(link) || links.size || !sess) return;
    const s = sess;
    sess = null;
    pages.clear();
    agentTo.clear();
    s.call('Fetch.disable').then(() => s.end('no limited connection left'));
  }

  async function open(rules, { emit, kill }) {
    if (!sess) sess = start();
    const s = sess;
    const ok = await Promise.race([s.ready, new Promise((r) => setTimeout(() => r(false), START_MS))]);
    if (!ok || s.over || sess !== s) {
      if (sess === s && !links.size) { sess = null; s.end('it did not start'); }
      return null;
    }
    let out = [], send = null;
    const link = { rules, emit: (ev) => (send ? send(ev) : out.push(ev)), kill };
    links.add(link);
    // Where each tab may be sent back to, under every connection's rules, this one's too.
    for (const pg of pages.values()) {
      const ok = (u) => u !== undefined && [...links].every((l) => shows(l.rules, u));
      if (ok(pg.url)) pg.last = pg.url; else if (!ok(pg.last)) delete pg.last;
    }
    return {
      /** The connection's handshake is done: it is told its rules first, then what waited. */
      attach(write) {
        write({ method: 'Platinum.originGuard', params: { origins: rules.map((r) => r.text) } });
        send = write;
        for (const ev of out) write(ev);
        out = [];
      },
      close: () => release(link),
    };
  }

  /** The URL of a tab's history entry, read on the guard's own session: where a history step goes. */
  async function entryUrl(s, targetId, entryId) {
    const a = await s.call('Target.attachToTarget', { targetId, flatten: true });
    if (!a || !a.sessionId) return null;
    const h = await s.call('Page.getNavigationHistory', {}, a.sessionId);
    s.call('Target.detachFromTarget', { sessionId: a.sessionId });
    const e = h && Array.isArray(h.entries) ? h.entries.find((x) => x.id === entryId) : null;
    return e ? norm(e.url) : null;
  }

  /**
   * One client message on any connection the proxy relays, before it goes on. A guarded one's
   * Page.navigate or Target.createTarget to a URL its rules do not allow is answered here (reply)
   * and never sent: true. Any other connection's navigation leaves a ticket (above): false. `answer(id,
   * sessionId, f)` has the proxy call f with Chromium's result for that command.
   */
  function command(text, guarded, sessions, reply, answer) {
    if (!guarded && !NAV.test(text)) return false;
    let m;
    try { m = JSON.parse(text); } catch { return false; }
    if (!m || typeof m !== 'object' || typeof m.method !== 'string') return false;
    const p = m.params && typeof m.params === 'object' ? m.params : {};
    if (guarded) {
      if ((m.method === 'Page.navigate' || m.method === 'Target.createTarget') && !opens(guarded.rules, p.url)) {
        reply({ id: m.id, error: { code: -32602, message: `${m.method} is refused: ${bare(String(p.url)) || 'that address'} is outside this live link's allowed origins (${guarded.rules.map((r) => r.text).join(', ')})` },
          ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}) });
        return true;
      }
      return false;
    }
    const s = typeof m.sessionId === 'string' && sessions ? sessions.get(m.sessionId) : undefined;
    const target = s && typeof s.target === 'string' ? s.target : null;
    const until = Date.now() + TICKET_MS;
    if (m.method === 'Target.createTarget') {
      if (typeof p.url === 'string' && norm(p.url)) {
        // The new tab's ticket is that tab's once the command answers which it is; gone if it made none.
        const t = { target: null, url: norm(p.url), until, at: Date.now() };
        add(t);
        if (answer && m.id !== undefined) {
          answer(m.id, m.sessionId, (r) => { if (r && typeof r.targetId === 'string') t.target = r.targetId; else tickets = tickets.filter((k) => k !== t); });
        }
      }
    }
    else if (p.frameId !== undefined && p.frameId !== target) return false;
    else if (m.method === 'Page.navigate') { if (target && norm(p.url)) add({ target, url: norm(p.url), until }); }
    // A reload asks again for the page the tab is on: its ticket is for that URL only.
    else if (m.method === 'Page.reload') { const at = target && pages.get(target); if (at && norm(at.url)) add({ target, url: norm(at.url), until }); }
    // A history step: its ticket is for its entry's URL, which Chromium is asked for. A step within one
    // document makes no request; its ticket is gone with the tab's next URL change.
    else if (target) {
      const t = { target, url: null, until, step: true };
      if (sess && links.size) t.ready = entryUrl(sess, target, p.entryId).then((u) => { t.url = u; t.ready = null; });
      add(t);
    }
    return false;
  }

  return { open, command, active: () => links.size > 0 };
}

module.exports = { parseRule, parseRules, allows, shows, opens, rulesOf, createGuard, MAX_RULES, PARAM, TICKET_MS, NAV_METHODS };
