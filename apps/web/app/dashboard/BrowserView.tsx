// @ts-nocheck — the dashboard's untyped React.createElement style (see page.tsx header), like BrowsersTab.tsx.
'use client';

// ── the full-size browser view ──────────────────────────────────────────────
// One browser, at the size of the window: a Chrome-like tab strip and toolbar (back, forward, reload or
// stop, an address bar that opens a URL or searches), the live page scaled to fit and sharp on any
// screen, and the person's hands on it. Opened at /dashboard?browser=<id>#browsers (BrowsersTab.tsx).
//
// Control: watching, a click on the page (or "Take control") takes it. Taking control starts a handoff
// (#3924, POST /handoff, block "input"), so the agent's own CDP connection cannot send input or move the
// page while a person drives; "Release", Esc, or leaving the view completes it. Someone else's active
// handoff (a person on a shared live link) shows as theirs, and taking over asks first. While you drive under
// your own handoff, the browser's window takes the stage's size (browser-view.ts fitAsk, Platinum.fitWindow on
// the drive link; flags.browser_fit_window), so the page is drawn 1:1; Release puts it back (the API's end of the
// handoff). Watching never changes the browser's size.
//
// What the screen shows is browser-view.ts phaseOf; who drives is controllerOf; the frame's size, its
// screencast resolution and the address bar's rules are there too, tested without React.
//
// A headful browser's screen is its display stream instead (screen-view.tsx: noVNC, the whole window at
// the display's pace), once it connects: the screen_url of a view link minted beside the drive link (a
// drive link has none, browser-parts.tsx mintDrive). It carries pixels only: the person's mouse and keys
// go over the drive link's CDP socket (ScreenInput), as the canvas's do, so the drive scope, its key
// filter and a handoff's input hold judge them alike. The CDP socket stops
// screencasting while the stream is shown, and keeps the tabs, the address bar and the activity. A
// browser whose stream does not connect (headless, or started before display streaming) keeps the
// screencast, and so does a tab the live view does not show (its placeholder covers the stage). That is
// best effort, not a boundary: the display shows whatever window is in front, which can change before the
// view hears of it (an agent's switch, a popup, a closed tab); the person is an org member.

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ToneBadge } from '@/components/tone-badge';
import { Button } from '@/components/ui/button';
import {
  Activity, DRIVE_REFUSED, Fav, LiveCanvas, OpenPage, Svg, badgeClass, blankTab, errText, h, label, topToast, useBrowserLive,
} from './browser-parts';
import { isPasteKey, keyParams, mouseParams, wheelParams } from './live-session';
import { ScreenInput, ScreenView } from './screen-view';
import { DISPLAY, showScreen } from './screen';
import { hostOf, isEmptyTab, isNewTabPage, tabName } from './browser-tabs';
import {
  activeHandoff, addressTarget, canQueue, controllerOf, displayUrl, endOwnHandoff, expiryFact, FIT_DEBOUNCE_MS, fitAsk, fitRect, hiddenTab, hiddenText, isSecure, isTransitional, needsRescreen, nextAfterClose, openedNote, releasePlan,
  phaseOf, pressTakes, proxyLine, reconnectDelay, screencastSize, screenNote, slowHint, TAKING_MS, timeLeft, uaSummary, uptime,
  CAPTCHA_AFTER_MOVE_MS, CAPTCHA_CHIP_TEXT, CAPTCHA_PENDING_READ_MS, captchaChip, captchaReadable, newestSolve,
} from './browser-view';
import { fetchCall, primeFromLocation, takePrimed } from './live-prime';

// Opened at its own address (a tab of its own), the view's first reads start as this code loads, before
// the dashboard has rendered anything (live-prime.ts).
if (typeof window !== 'undefined') primeFromLocation(window.location, fetchCall((...a) => window.fetch(...a)));

/** How long Chromium has to answer over the live socket while a read says it does not (BrowserView effect). */
const UNRESPONSIVE_ASK_MS = 4000;
/** How long a person's control lasts before it times out (the handoff's timeout), if never released. */
const HANDOFF_S = 1800;
const PANEL_KEY = 'pt-brw-panel';

const isMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const readPanel = () => {
  try { const v = localStorage.getItem(PANEL_KEY); if (v === '1' || v === '0') return v === '1'; } catch { /* storage off */ }
  return typeof window !== 'undefined' ? window.innerWidth >= 1180 : true;
};
const PHASE_TEXT = {
  loading: 'Loading', starting: 'Starting', resuming: 'Resuming', pausing: 'Pausing', deleting: 'Deleting', unresponsive: 'Restarting',
  paused: 'Paused', failed: 'Failed', gone: 'Deleted', connecting: 'Connecting', live: 'Live', empty: 'No page open', lost: 'Reconnecting',
};

// The display stream's state for one live session (screen.ts). A new URL (a reconnect) starts over.
// Once the stream is live the CDP session stops screencasting; once it has failed the screencast is the view.
function useScreen(live, wanted) {
  const [st, setSt] = useState({ url: null, state: 'off' });
  const state = st.url === live.screenUrl ? st.state : 'off';
  const on = wanted && showScreen(live.screenUrl, state);
  useEffect(() => { live.setScreenShown(on && state === 'live'); }, [on, state]);
  return on ? { url: live.screenUrl, state, onState: (x) => setSt({ url: live.screenUrl, state: x }) } : null;
}

// The display stream over the frame. While the person does not drive, a cover takes the press (noVNC
// keeps every mouse event it sees, even view only) and takes control with it; while they do, ScreenInput
// sends their mouse and keys over the CDP link, mapped onto the page.
function ScreenLayer({ screen, live, drive, clipboardPaste, onPress, onEscape }) {
  const shown = screen.state === 'live';
  const boxRef = useRef(null);
  return h(React.Fragment, null,
    h(ScreenView, { url: screen.url, onState: screen.onState, boxRef,
      // Until it is live the canvas under it takes the clicks (a press there takes control).
      style: { position: 'absolute', inset: 0, opacity: shown ? 1 : 0, pointerEvents: shown ? 'auto' : 'none', background: 'transparent' } }),
    shown && (drive ? h(ScreenInput, { live, boxRef, clipboardPaste, onEscape })
      : h('div', { style: { position: 'absolute', inset: 0 }, onMouseDown: (e) => { if (e.button === 0) onPress(); } })));
}

export function BrowserView({ api, ui, id, act, pending, onClose }) {
  const { confirm, toast } = ui;
  const [b, setB] = useState(null);
  const [gone, setGone] = useState(false);
  const [readErr, setReadErr] = useState('');
  const [sbx, setSbx] = useState(null);
  const [tick, setTick] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [panel, setPanelState] = useState(readPanel);
  const [full, setFull] = useState(false);
  const [interact, setInteract] = useState(false);
  const [mine, setMine] = useState(null);           // the handoff this page started
  const [handoff, setHandoff] = useState(null);     // the browser's handoff as last heard
  const [ua, setUa] = useState(null);
  const [notice, setNotice] = useState('');
  const [enteredAt, setEnteredAt] = useState(() => Date.now());
  const [tookAt, setTookAt] = useState(0);          // when this page last took control (its clock)
  const [cap, setCap] = useState(null);             // the newest CAPTCHA solve, and when this page first saw it so
  const [fitOn, setFitOn] = useState(false);        // the link fits the browser's window to a person in control (getLiveInfo fit_window)
  const [clipboardPaste, setClipboardPaste] = useState(false);
  const rootRef = useRef(null);
  const cvRef = useRef(null);
  const stageRef = useRef(null);
  const addrRef = useRef(null);
  const interactRef = useRef(false);
  const mineRef = useRef(null);
  const endedRef = useRef(new Set());              // handoffs this page ended: a read older than the end must not revive them
  const personAtTake = useRef([]);                  // the tabs the person had opened when control began
  const liveRef = useRef(null);
  const heard = (hf) => (hf && endedRef.current.has(hf.id) ? { ...hf, status: 'done' } : hf);
  interactRef.current = interact;
  mineRef.current = mine;
  const metaAsCtrl = isMac();

  const setPanel = (on) => { setPanelState(on); try { localStorage.setItem(PANEL_KEY, on ? '1' : '0'); } catch { /* storage off */ } };

  // ── the browser, read again while it changes (the first read may have started as the page loaded) ──
  useEffect(() => {
    let cancelled = false;
    const read = () => api.get(`/v1/browsers/${id}`, { quiet: true });
    const early = takePrimed(id, 'browser');
    (early ? early.catch(read) : read())
      .then((r) => { if (!cancelled) { setB(r); setReadErr(''); if (r.handoff !== undefined) setHandoff(heard(r.handoff)); } })
      .catch((e) => { if (cancelled) return; if (e?.status === 404) setGone(true); else setReadErr(errText(e)); });
    return () => { cancelled = true; };
  }, [api, id, tick, pending[id]]);

  // Size and start time come from the browser's sandbox (read again after each change of state).
  useEffect(() => {
    if (!b?.sandbox_id) return;
    let cancelled = false;
    api.get(`/v1/sandboxes/${b.sandbox_id}`, { quiet: true }).then((s) => { if (!cancelled) setSbx(s); }).catch(() => {});
    return () => { cancelled = true; };
  }, [api, b?.sandbox_id, b?.status]);

  // Not read yet: no socket (one would resume a paused browser). Its link is minted beside the read (live-prime.ts),
  // so the socket opens the moment the read says running.
  const live = useBrowserLive(api, b || { id, status: 'starting' }, {
    // The socket's own facts: the handoff as the relay knows it, and the agent string a page reads.
    onOpen: (call) => {
      void call('Platinum.getLiveInfo').then((m) => {
        setClipboardPaste(m?.result?.clipboard_paste === true);
        if (m?.result) setFitOn(m.result.fit_window === true);
        if (m?.result && 'handoff' in m.result) setHandoff((cur) => (m.result.handoff ? heard({ ...m.result.handoff, status: 'active' }) : cur?.status === 'active' ? null : cur));
      });
      void call('Browser.getVersion').then((m) => { if (m?.result?.userAgent) setUa(m.result.userAgent); });
    },
    onPlatinum: (method, p) => {
      if (method === 'Platinum.handoffStarted' && p?.id) setHandoff(heard({ ...p, status: 'active' }));
      if (method === 'Platinum.handoffEnded' && p?.id) {
        setHandoff((cur) => (cur && cur.id === p.id ? { ...cur, status: p.status } : cur));
        if (p.id === mineRef.current) {
          mineRef.current = null; setMine(null); interactRef.current = false; setInteract(false);
          if (p.status === 'timeout') setNotice(`Your control timed out after ${HANDOFF_S / 60} minutes. Take it again to keep driving.`);
        }
      }
    },
  }, { screen: true });

  liveRef.current = live;
  const busyAct = pending[id];
  const phase = phaseOf(b, live, busyAct, gone);
  const controller = controllerOf({ interacting: interact, handoff, mine, now });
  const cur = live.tabs.find((t) => t.id === live.watched);
  const blank = b ? blankTab(live, b) : false;
  const canDrive = phase === 'live' || phase === 'empty';
  // "+" and the address bar stay usable through a reconnect: what they ask waits for the session (use-live.ts).
  const canOpen = canQueue(phase);
  // A read said Chromium did not answer while the socket shows the page: said, not acted on.
  const slow = slowHint(b?.status, live.state);
  // The shown tab is somewhere the live view does not show (a private address, the browser's own page):
  // a placeholder says so, instead of a blank or a stale frame.
  const hidden = cur && (phase === 'live' || phase === 'connecting') ? hiddenTab(cur.url, live.mode) : null;
  const notShown = !!hidden;
  // The shown tab is empty (browser-tabs.ts isEmptyTab): an untitled blank page (a new tab, and since #3968 a
  // browser's first page) or Chromium's New Tab page (older browsers' first tab). It is an empty New Tab, live,
  // with the address bar focused. An address typed there goes in that tab; from Chromium's New Tab page, which
  // no live link acts in, it opens in a tab of its own (live-session.ts navigate).
  const ntp = !!cur && phase === 'live' && isEmptyTab(cur);
  // A headful browser's display stream, while there is a page to show.
  const screen = useScreen(live, b?.status === 'running' && !hidden && !ntp && (phase === 'live' || phase === 'connecting'));
  const screenLive = screen?.state === 'live';
  // What the picture needs said: a crashed tab, input that waits or is not taken, a tab in the background.
  // Just after taking control the handoff holds the person's input until every control plane holds the agent's.
  const settlingUntil = interact && tookAt ? tookAt + TAKING_MS : null;
  const inputAt = mine && handoff?.id === mine && handoff.input_at ? Date.parse(handoff.input_at) : null;
  const note = hidden || ntp ? null : screenNote({ phase, screen: live.screen, input: live.input, settlingUntil, inputAt, stillAt: live.stillAt, now });

  // ── the CAPTCHA chip (browser-view.ts captchaChip): the browser's newest solve, from its CAPTCHA report ──
  // Read with the view's own reads of the browser (every 15 s while live), a few times in the 11 s after the
  // tabs move (a page loaded: the agent asks for a solve once its free wait is over), and at the view's 2 s
  // pace only while a solve is pending. A browser created without solving has no report: nothing is read.
  const capOn = captchaReadable(b) && b.status === 'running';
  const readCaptcha = useCallback(() => {
    api.get(`/v1/browsers/${id}/captcha?limit=1`, { quiet: true }).then((r) => {
      const s = newestSolve(r);
      setCap((prev) => (!s ? null : { solve: s, seenAt: prev && prev.solve.id === s.id && prev.solve.status === s.status ? prev.seenAt : Date.now() }));
    }).catch(() => {});
  }, [api, id]);
  useEffect(() => { if (capOn) readCaptcha(); }, [capOn, tick, readCaptcha]);
  const moved = live.trail[0]?.k ?? null;
  useEffect(() => {
    if (!capOn || moved == null) return undefined;
    const ts = CAPTCHA_AFTER_MOVE_MS.map((ms) => setTimeout(readCaptcha, ms));
    return () => { for (const t of ts) clearTimeout(t); };
  }, [capOn, moved, readCaptcha]);
  const capPending = cap?.solve.status === 'pending';
  useEffect(() => {
    if (!capOn || !capPending) return undefined;
    const t = setInterval(readCaptcha, CAPTCHA_PENDING_READ_MS);
    return () => clearInterval(t);
  }, [capOn, capPending, readCaptcha]);
  const chip = capOn && cur && phase === 'live' && !hidden && !ntp
    ? captchaChip(cap?.solve, { now, host: hostOf(cur.url), seenAt: cap?.seenAt ?? 0, driving: controller === 'you' }) : null;

  // In a tab of its own (Open, Launch & open), the tab's title names the browser.
  useEffect(() => {
    const prev = document.title;
    document.title = `${b ? label(b) : id} · Browser`;
    return () => { document.title = prev; };
  }, [b?.name, id]);

  // One clock for every countdown on the page (uptime, handoff, reconnect, a start's elapsed time).
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  useEffect(() => { setEnteredAt(Date.now()); }, [phase]);
  useEffect(() => {
    const ms = isTransitional(phase) || phase === 'loading' ? 2000 : 15000;
    const t = setInterval(() => setTick((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [phase]);

  // ── a read says Chromium did not answer: the socket stays while Chromium answers over it ──
  // Browser.getVersion is answered by Chromium itself (no script); none in UNRESPONSIVE_ASK_MS closes the socket,
  // and the view shows the browser's own state. Asked again on every read while it says so (every 2 s).
  useEffect(() => {
    if (b?.status !== 'unresponsive' || (live.state !== 'live' && live.state !== 'empty')) return undefined;
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; liveRef.current.drop('Chromium does not answer'); } }, UNRESPONSIVE_ASK_MS);
    void liveRef.current.call('Browser.getVersion').then((m) => {
      if (done) return;
      done = true; clearTimeout(t);
      if (!m?.result) liveRef.current.drop('Chromium does not answer');
    });
    return () => { done = true; clearTimeout(t); };
  }, [b, live.state]);

  // ── connection lost: reconnect by itself, 1 s, 2 s, 4 s, 8 s, then every 10 s ──
  const tries = useRef(0);
  const [retryAt, setRetryAt] = useState(0);
  useEffect(() => {
    if (phase !== 'lost') return;
    const d = reconnectDelay(tries.current);
    setRetryAt(Date.now() + d);
    // With the link the last socket opened with, while it has time left (a mint saved; use-live.ts).
    const t = setTimeout(() => { tries.current++; live.reconnect(); }, d);
    return () => clearTimeout(t);
  }, [phase]);
  // The backoff starts over once a connection has held for a while: one that drops as soon as it is up
  // does not reconnect at once every time.
  useEffect(() => {
    if (live.state !== 'live' && live.state !== 'empty') return;
    const t = setTimeout(() => { tries.current = 0; }, 10_000);
    return () => clearTimeout(t);
  }, [live.state]);

  // ── the frame: fitted to the stage, frames as big as it is on this screen ──
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [vp, setVp] = useState({ w: 1280, h: 720 });
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([e]) => setBox({ w: Math.floor(e.contentRect.width), h: Math.floor(e.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // The page's size arrives with its frames (no React render per frame): read twice a second.
  useEffect(() => {
    const t = setInterval(() => {
      const f = live.last.current, v = live.sess.current;
      const w = f && f.width > 1 ? f.width : v.w, hh = f && f.height > 1 ? f.height : v.h;
      setVp((o) => (Math.abs(o.w / o.h - w / hh) > 0.002 ? { w, h: hh } : o));
    }, 500);
    return () => clearInterval(t);
  }, [live.last, live.sess]);
  const rect = screenLive ? fitRect(box.w, box.h, DISPLAY.w, DISPLAY.h) : fitRect(box.w, box.h, vp.w, vp.h);
  // While you drive under your own handoff, the browser's window is the stage's size (the drawer, the window and
  // the tab shown change it): the page is drawn 1:1. A refusal changes nothing: the page stays scaled to fit.
  const fit = fitAsk({ on: fitOn && !screenLive, driving: controller === 'you' && !!mine && handoff?.id === mine, targetId: live.watched, box, handoff: mine });
  const fitKey = fit ? JSON.stringify(fit) : '';
  useEffect(() => {
    if (!fit) return;
    const t = setTimeout(() => { void liveRef.current?.call('Platinum.fitWindow', fit); }, FIT_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [fitKey]);
  const shotRef = useRef(null);
  useEffect(() => {
    if (!rect.width) return;
    const next = screencastSize(rect, typeof window !== 'undefined' ? window.devicePixelRatio : 1);
    if (needsRescreen(shotRef.current, next)) { shotRef.current = next; live.screencast(next); }
  }, [rect.width, rect.height]);

  // ── control ──
  // The live session is read through liveRef (set on every render, as release() reads it): `live`, and what is
  // derived from its tabs, is handed to children, so the React compiler cannot keep a callback that depends on it.
  const take = useCallback(async () => {
    if (controller === 'other' || !canDrive || notShown) return;
    const lv = liveRef.current;
    if (!interactRef.current) {
      // The person drives the tab they see: an agent's popup does not move the view until control returns.
      personAtTake.current = lv.tabs.filter((t) => t.by === 'person').map((t) => t.id);
      lv.setFollow(false);
      setTookAt(Date.now());
    }
    interactRef.current = true; setInteract(true); setNotice('');
    lv.cmd('Page.bringToFront', {});
    // On an empty New Tab there is no page to type into: the address bar takes the keys. (take() acts only while
    // the view can be driven, so this is `ntp`, read at the call.)
    if (isEmptyTab(lv.tabs.find((t) => t.id === lv.watched))) addrRef.current?.focus(); else cvRef.current?.focus({ preventScroll: true });
    if (mineRef.current) return;
    try {
      const r = await api.post(`/v1/browsers/${id}/handoff`, { block: 'input', timeout_seconds: HANDOFF_S, instructions: 'Taken from the dashboard' }, { quiet: true });
      if (!interactRef.current) {   // released while the handoff started
        endedRef.current.add(r.handoff.id);
        endOwnHandoff(api, id, r.handoff.id).catch(() => {});
        return;
      }
      mineRef.current = r.handoff.id; setMine(r.handoff.id); setHandoff({ ...r.handoff, status: 'active' });
    } catch (e) {
      if (e?.status === 409 || e?.body?.code === 'handoff_active') {
        interactRef.current = false; setInteract(false);
        setNotice('Someone else took control first.'); setTick((x) => x + 1);
      } else setNotice(`You are driving, but the agent is not held: ${errText(e)}`);
    }
  }, [api, id, controller, canDrive, notShown]);

  // Handing control back: the agent's tab (its newest activity, never one the person opened) comes back
  // to the front over this page's own link, before the handoff ends, so the agent goes on where it was;
  // the view follows the agent again; the tabs the person opened stay, and a toast says so.
  const release = useCallback(async (handBack = true) => {
    const driving = interactRef.current || !!mineRef.current;
    interactRef.current = false; setInteract(false);
    if (document.activeElement === cvRef.current) cvRef.current?.blur();
    const hid = mineRef.current;
    mineRef.current = null; setMine(null);
    if (driving && handBack) {
      const lv = liveRef.current;
      const plan = releasePlan(lv.tabs, lv.agent, personAtTake.current);
      if (plan.front) await lv.front(plan.front);
      lv.setFollow(true);
      const note = openedNote(plan.opened.length);
      if (note) topToast(note.text, note.sub);
    }
    if (!hid) return;
    endedRef.current.add(hid);
    setHandoff((cur) => (cur && cur.id === hid ? { ...cur, status: 'done' } : cur));
    // Only our own: after a missed "handoff ended", the active one may be the next person's.
    try { await endOwnHandoff(api, id, hid); } catch { /* it times out by itself */ }
  }, [api, id]);
  // Leaving by the header's back button hands control back first.
  const leave = async () => { if (interactRef.current || mineRef.current) await release(); onClose(); };

  const endTheirs = async () => {
    if (!await confirm({
      title: 'End their control?',
      body: 'Someone is driving this browser through a shared live link. Ending their handoff gives control back to the agent, and their link stops working.',
      confirmLabel: 'End it', danger: true,
    })) return;
    const theirs = handoff?.id;
    try {
      // The one this page showed, not whichever is active by the time the click lands.
      const out = theirs ? await endOwnHandoff(api, id, theirs) : 'gone';
      if (theirs) endedRef.current.add(theirs);
      setHandoff(null);
      if (out === 'theirs') setNotice('Another handoff started in the meantime; it was left alone.');
    }
    catch (e) { toast.error(errText(e)); }
    setTick((x) => x + 1);
  };

  // Leaving the view, or the page, gives control back.
  useEffect(() => {
    const onHide = () => {
      if (!mineRef.current) return;
      // Names our handoff: an API without handoff_id refuses it, and the handoff then times out by itself.
      try { navigator.sendBeacon?.(`/v1/browsers/${id}/handoff/complete`, new Blob([JSON.stringify({ result: 'done', handoff_id: mineRef.current })], { type: 'application/json' })); } catch { /* times out */ }
    };
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      if (mineRef.current) endOwnHandoff(api, id, mineRef.current).catch(() => {});
    };
  }, [api, id]);
  // Not live any more (paused, lost, no page): nothing to drive.
  useEffect(() => { if (!canDrive && interactRef.current) void release(false); }, [canDrive]);
  // Chromium draws only its front tab: a switch while driving brings the new tab forward, once it is attached
  // (`switching` ends; before that the command has no page to go to).
  useEffect(() => { if (interact) live.cmd('Page.bringToFront', {}); }, [interact, live.watched, live.switching]);
  // The New Tab, shown: the address bar is focused, as Chrome's is on a new tab.
  useEffect(() => { if (ntp) setTimeout(() => addrRef.current?.focus(), 0); }, [ntp, live.watched]);
  // A notice or a refusal from the browser stays a few seconds.
  useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(''), 8000); return () => clearTimeout(t); }, [notice]);

  // ── input, from the canvas to the remote viewport (live-session.ts) ──
  const you = controller === 'you';
  const moveRef = useRef(null), rafRef = useRef(0);
  const flushMove = () => {
    if (rafRef.current) { cancelAnimationFrame(rafRef.current); rafRef.current = 0; }
    const m = moveRef.current; moveRef.current = null;
    if (m) live.cmd('Input.dispatchMouseEvent', m);
  };
  const mouse = (type) => (e) => {
    const cv = cvRef.current;
    if (!cv) return;
    if (hidden) return;
    // Watching, a press takes control and is then delivered (#3950); take() marks it at once.
    if (pressTakes({ type, controller, phase })) void take();
    if (!interactRef.current) return;
    const params = mouseParams(type, e, cv.getBoundingClientRect(), live.sess.current, { metaAsCtrl });
    if (type === 'mouseMoved') {
      // One move per frame: the newest position wins.
      moveRef.current = params;
      if (!rafRef.current) rafRef.current = requestAnimationFrame(() => { rafRef.current = 0; flushMove(); });
      return;
    }
    flushMove();
    if (type === 'mousePressed') cv.focus({ preventScroll: true });
    live.cmd('Input.dispatchMouseEvent', params);
  };
  const key = (type) => (e) => {
    if (!interactRef.current) return;
    if (e.key === 'Escape' && !e.shiftKey) {
      e.preventDefault(); e.stopPropagation();
      if (type === 'keyDown') void release();
      return;
    }
    // The local clipboard goes in as text (onPaste); the keys would paste the remote one.
    if (isPasteKey(e, { metaAsCtrl })) { e.stopPropagation(); return; }
    const params = keyParams(type, e, { metaAsCtrl, sendEscape: true });   // Shift+Esc: Escape for the page
    if (!params) return;
    e.preventDefault(); e.stopPropagation();   // the page's keys never reach the dashboard's shortcuts
    live.cmd('Input.dispatchKeyEvent', params);
  };
  const paste = (e) => {
    if (!e.isTrusted || !interactRef.current) return;
    const text = e.clipboardData?.getData('text/plain');
    if (text) { e.preventDefault(); live.cmd('Input.insertText', { text }); }
  };
  // Wheel must be non-passive, so the dashboard behind does not scroll.
  useEffect(() => {
    const cv = cvRef.current;
    if (!cv) return;
    const onWheel = (e) => {
      if (!interactRef.current) return;
      e.preventDefault();
      live.cmd('Input.dispatchMouseEvent', wheelParams(e, cv.getBoundingClientRect(), live.sess.current, { metaAsCtrl }));
    };
    cv.addEventListener('wheel', onWheel, { passive: false });
    return () => cv.removeEventListener('wheel', onWheel);
  }, []);

  // ── fullscreen ──
  useEffect(() => {
    const on = () => setFull(document.fullscreenElement === rootRef.current);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);
  const toggleFull = () => {
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else void rootRef.current?.requestFullscreen?.().catch(() => {});
  };

  // ── actions ──
  const copy = async (text, done, sub) => {
    try { await navigator.clipboard.writeText(text); topToast(done, sub); return true; }
    catch { toast.error('The clipboard refused the copy.'); return false; }
  };
  const copyCdp = async () => {
    try {
      const r = await api.post(`/v1/browsers/${id}/cdp-url`, {}, { quiet: true });
      await copy(r.cdp_url, 'CDP URL copied', 'expires in 1 h · it controls the browser');
    } catch (e) { toast.error(errText(e)); }
  };
  const share = async (mode) => {
    try {
      const r = await api.post(`/v1/browsers/${id}/live-url`, { mode, ttl_seconds: 3600 }, { quiet: true });
      await copy(r.url, mode === 'view' ? 'View-only live link copied' : 'Control live link copied', 'expires in 1 h · anyone with it can ' + (mode === 'view' ? 'watch' : 'watch and drive'));
    } catch (e) { toast.error(errText(e)); }
  };
  const shoot = async () => {
    const data = await live.screenshot();
    if (!data) { toast.error('No page to capture.'); return; }
    const a = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    a.href = 'data:image/png;base64,' + data;
    a.download = `${(b ? label(b) : id).replace(/[^\w.-]+/g, '-')}-${stamp}.png`;
    document.body.appendChild(a); a.click(); a.remove();
    topToast('Screenshot saved', a.download);
  };
  const doAct = async (kind) => {
    if (kind !== 'resume') await release(false);
    const ok = await act(b, kind);
    if (ok && kind === 'delete') onClose();
    setTick((x) => x + 1);
  };

  // ── tabs ──
  const newTab = async () => {
    const tid = await live.openTab();
    if (tid) setTimeout(() => { addrRef.current?.focus(); addrRef.current?.select(); }, 0);
  };
  const closeTab = async (tid) => {
    const next = nextAfterClose(live.tabs.map((t) => t.id), tid, live.watched);
    const ok = await live.closeTab(tid);
    if (ok && next && next !== tid) live.show(next);
  };

  if (typeof document === 'undefined') return null;
  const ram = sbx ? (sbx.ramMb ?? sbx.ram_mb) : null;
  const size = sbx?.cpu != null ? `${sbx.cpu} vCPU · ${ram != null ? (ram / 1024).toFixed(ram % 1024 ? 1 : 0) + ' GiB' : ''}` : '';
  const ident = uaSummary(ua);
  const upFrom = b?.status === 'running' ? (sbx?.startedAt || null) : null;

  // Portaled out of the dashboard's .pt-light wrapper: the light theme's per-class rules need it here too.
  const light = document.documentElement.classList.contains('pt-boot-light');
  return createPortal(h('div', { ref: rootRef, className: 'bv' + (panel ? ' with-panel' : '') + (light ? ' pt-light' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': b ? `Browser ${label(b)}` : 'Browser' },
    // ── header: where you are, the facts, the actions ──
    h('header', { className: 'bv-head' },
      h(Button, { variant: 'ghost', size: 'sm', onClick: leave, 'aria-label': 'Back to browsers', title: 'Back to browsers' }, h(Svg, { n: 'back', s: 14 }), h('span', { className: 'bv-wide' }, 'Browsers')),
      h('div', { className: 'bv-title' },
        h('span', { className: 'bv-name brw-trunc', title: b ? label(b) : id }, b ? label(b) : id),
        b && h(ToneBadge, { cls: badgeClass(busyAct ? 'starting' : b.status) }, busyAct ? busyAct.replace('…', '') : b.status)),
      h('div', { className: 'bv-facts' },
        b?.region && h('span', { title: 'Region' }, h(Svg, { n: 'globe', s: 13 }), b.region),
        size && h('span', { title: 'Size' }, h(Svg, { n: 'cpu', s: 13 }), size),
        b && h('span', { title: 'Proxy exit' }, h(Svg, { n: 'link', s: 13 }), proxyLine(b.proxy)),
        upFrom && h('span', { title: 'Running for' }, h(Svg, { n: 'clock', s: 13 }), 'up ' + uptime(upFrom, now))),
      h('div', { className: 'bv-actions' },
        h(ShareMenu, { disabled: !b || b.status === 'failed', onPick: share }),
        h(IconButton, { n: 'copy', label: 'Copy CDP URL (a fresh one)', disabled: !b || b.status === 'failed', onClick: copyCdp }),
        h(IconButton, { n: 'camera', label: 'Download a screenshot', disabled: phase !== 'live', onClick: shoot }),
        b?.status === 'running' && h(IconButton, { n: 'pause', label: 'Pause', disabled: !!busyAct, onClick: () => doAct('pause') }),
        b?.status === 'paused' && h(IconButton, { n: 'play', label: 'Resume', disabled: !!busyAct, onClick: () => doAct('resume') }),
        h(IconButton, { n: 'trash', label: 'Delete', danger: true, disabled: !b || !!busyAct, onClick: () => doAct('delete') }),
        h('span', { className: 'bv-sep', 'aria-hidden': true }),
        h(IconButton, { n: 'panel', label: panel ? 'Hide details and activity' : 'Show details and activity', pressed: panel, onClick: () => setPanel(!panel) }),
        h(IconButton, { n: full ? 'unfull' : 'full', label: full ? 'Exit full screen' : 'Full screen', onClick: toggleFull }))),

    h('div', { className: 'bv-body' },
      h('div', { className: 'bv-main' },
        // ── the browser's own chrome: tabs, then the toolbar ──
        h('div', { className: 'bv-chrome' + (canDrive ? '' : ' off') },
          h(TabStrip, { live, enabled: canDrive, canNew: canOpen, onNew: newTab, onClose: closeTab, isHidden: (t) => !!hiddenTab(t.url, live.mode) }),
          h('div', { className: 'bv-toolbar' },
            h(NavButton, { n: 'back', label: 'Back', disabled: !canDrive || !cur || !live.nav.back, onClick: () => live.history(-1) }),
            h(NavButton, { n: 'fwd', label: 'Forward', disabled: !canDrive || !cur || !live.nav.forward, onClick: () => live.history(1) }),
            live.loading
              ? h(NavButton, { n: 'x', label: 'Stop', disabled: !canDrive, onClick: () => live.stop() })
              : h(NavButton, { n: 'reload', label: 'Reload', disabled: !canDrive || !cur || ntp, onClick: () => live.reload() }),
            h(Omnibox, { live, cur, enabled: canOpen, inputRef: addrRef, onDone: () => { if (interactRef.current) cvRef.current?.focus({ preventScroll: true }); },
              chip, chipTakes: canDrive && phase === 'live' && !hidden && controller !== 'other', onChip: () => { void take(); } }),
            h('button', { type: 'button', className: 'bv-follow' + (live.follow ? ' on' : ''), 'aria-pressed': live.follow, disabled: !canDrive,
              'aria-label': 'Follow agent', title: 'Follow agent: show whichever tab the agent is using', onClick: () => live.setFollow(!live.follow) }, h(Svg, { n: 'follow', s: 18 })),
            h(ControlChip, { controller, enabled: canDrive && phase === 'live' && !hidden, onTake: take, onRelease: () => release(), onEndTheirs: endTheirs })),
          h(InfoBar, { controller, handoff, now, metaAsCtrl, phase, canTake: canDrive && phase === 'live' && !hidden, note: notice || slow || (live.note && canDrive && live.note !== live.navError ? live.note : '') })),

        // ── the page ──
        h('div', { ref: stageRef, className: 'bv-stage' },
          // The page's frame: only while there is a page to show (live, or its last frame while connecting).
          h('div', { className: 'bv-frame' + (you ? ' you' : '') + (phase === 'live' && note?.kind !== 'crashed' ? '' : ' dim')
            + (!hidden && !ntp && (phase === 'live' || ((phase === 'connecting' || phase === 'lost') && live.last.current)) ? '' : ' hidden'),
            style: { width: rect.width, height: rect.height, left: rect.left, top: 0 } },
            h(LiveCanvas, { live, innerRef: cvRef, tabIndex: phase === 'live' ? 0 : -1, className: 'bv-canvas',
              'aria-label': you ? 'The page. You are in control: Esc gives it back.' : 'The page. Click to take control.',
              style: { cursor: you ? 'default' : phase === 'live' && controller === 'agent' ? 'pointer' : 'default', ...(screenLive ? { visibility: 'hidden' } : {}) },
              onPointerDown: (e) => { if (phase === 'live' && e.button === 0) { try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not capturable */ } } },
              onMouseDown: mouse('mousePressed'), onMouseUp: mouse('mouseReleased'), onMouseMove: mouse('mouseMoved'),
              onContextMenu: (e) => { if (interactRef.current) e.preventDefault(); },
              onKeyDown: key('keyDown'), onKeyUp: key('keyUp'), onPaste: paste,
              onBlur: () => { flushMove(); } }),
            screen && h(ScreenLayer, { screen, live, drive: you, clipboardPaste, onPress: () => { if (pressTakes({ type: 'mousePressed', controller, phase })) void take(); }, onEscape: () => { void release(); } }),
            phase === 'live' && controller === 'agent' && !blank && !hidden && h('div', { className: 'bv-takehint' }, h(Svg, { n: 'pointer', s: 13 }), 'Click the page to take control')),
          note && h(ScreenNotice, { note, live, canFront: controller !== 'other' }),
          ntp ? h(NewTabSurface, { key: cur.id, own: isNewTabPage(cur.url), live, enabled: canOpen, onFocus: () => addrRef.current?.focus(),
              onDone: () => { if (interactRef.current) cvRef.current?.focus({ preventScroll: true }); } })
            : hidden ? h(HiddenCard, { hidden, live, onNew: newTab }) : h(StageCard, { phase, b, live, blank, now, enteredAt, retryAt, onResume: () => doAct('resume'), onDelete: () => doAct('delete'), onBack: onClose, onReconnect: () => { tries.current = 0; live.restart(); }, readErr })),

        // ── status bar ──
        h('footer', { className: 'bv-status' },
          h('span', { className: 'bv-dot ' + (note?.kind === 'crashed' || note?.kind === 'stalled' ? 'err' : note?.kind === 'taking' ? 'wait'
            : phase === 'live' || phase === 'empty' ? 'on' : phase === 'failed' || phase === 'gone' ? 'err' : phase === 'paused' ? 'off' : 'wait') }),
          h('span', { className: 'bv-status-phase' }, hidden ? 'Not shown' : note ? note.status : PHASE_TEXT[phase] + (phase === 'lost' && retryAt > now ? ` in ${Math.ceil((retryAt - now) / 1000)} s` : '')),
          cur && canDrive && h('span', { className: 'brw-trunc bv-status-url' }, ntp ? 'New Tab' : cur.url || 'New tab'),
          h('span', { className: 'flex-1' }),
          phase === 'live' && !hidden && !ntp && h('span', { className: 'bv-wide tabular-nums' }, `${live.sess.current.w} × ${live.sess.current.h}`),
          h('span', { className: 'bv-status-hint' },
            hidden ? 'This tab is not shown in the live view' : you ? (metaAsCtrl ? 'You are in control · ⌘ is sent as Ctrl · Esc gives control back · Shift+Esc sends Esc'
              : 'You are in control · Esc gives control back · Shift+Esc sends Esc to the page')
              : controller === 'other' ? 'Someone else is driving' : ntp ? 'New Tab · search or type a URL to open a page'
              : phase === 'live' ? 'Watching · click the page to take control' : ''))),

      // ── details and activity ──
      panel && h('aside', { className: 'bv-panel', 'aria-label': 'Details and activity' },
        h('div', { className: 'bv-panel-head' },
          h('span', null, 'Details'),
          h('button', { type: 'button', className: 'bv-panel-x', 'aria-label': 'Hide details and activity', onClick: () => setPanel(false) }, h(Svg, { n: 'x', s: 13 }))),
        b && h(Facts, { b, sbx, ident, ua, now, upFrom, size }),
        h('div', { className: 'bv-panel-sec' }, 'Connect'),
        h('div', { className: 'bv-connect' },
          h(Button, { variant: 'secondary', size: 'sm', disabled: !b || b.status === 'failed', onClick: copyCdp }, h(Svg, { n: 'copy', s: 13 }), 'Copy CDP URL'),
          h(Button, { variant: 'secondary', size: 'sm', disabled: !b || b.status === 'failed', onClick: () => share('view') }, h(Svg, { n: 'eye', s: 13 }), 'Share view link'),
          h(Button, { variant: 'secondary', size: 'sm', disabled: !b || b.status === 'failed', onClick: () => share('control') }, h(Svg, { n: 'hand', s: 13 }), 'Share control link')),
        h('div', { className: 'bv-panel-sec' }, 'Manage'),
        h('div', { className: 'bv-connect' },
          b?.status === 'running' && h(Button, { variant: 'secondary', size: 'sm', disabled: !!busyAct, onClick: () => doAct('pause') }, h(Svg, { n: 'pause', s: 13 }), 'Pause'),
          b?.status === 'paused' && h(Button, { variant: 'secondary', size: 'sm', disabled: !!busyAct, onClick: () => doAct('resume') }, h(Svg, { n: 'play', s: 13 }), 'Resume'),
          h(Button, { variant: 'secondary', size: 'sm', disabled: phase !== 'live', onClick: shoot }, h(Svg, { n: 'camera', s: 13 }), 'Screenshot'),
          h(Button, { variant: 'danger-outline', size: 'sm', disabled: !b || !!busyAct, onClick: () => doAct('delete') }, h(Svg, { n: 'trash', s: 13 }), 'Delete')),
        h('div', { className: 'bv-panel-sec' }, 'Activity'),
        h('div', { className: 'bv-activity' }, h(Activity, { trail: live.trail, fold: 0 }))))),
  document.body);
}

// ── pieces ─────────────────────────────────────────────────────────────────

function IconButton({ n, label: name, onClick, disabled, danger, pressed }) {
  return h(Button, { variant: danger ? 'danger-ghost' : 'ghost', size: 'sm', icon: true, title: name, 'aria-label': name, disabled, onClick,
    'aria-pressed': pressed === undefined ? undefined : !!pressed, className: pressed ? 'bv-pressed' : undefined }, h(Svg, { n, s: 15 }));
}

function NavButton({ n, label: name, onClick, disabled }) {
  return h('button', { type: 'button', className: 'bv-nav', 'aria-label': name, title: name, disabled, onClick }, h(Svg, { n, s: 15 }));
}

// A live link for someone without an account: view only, or with control.
function ShareMenu({ disabled, onPick }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const away = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc, true);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc, true); };
  }, [open]);
  const pick = (mode) => { setOpen(false); onPick(mode); };
  return h('div', { ref, className: 'bv-menu-wrap' },
    h(IconButton, { n: 'share', label: 'Share a live link', disabled, pressed: open || undefined, onClick: () => setOpen(!open) }),
    open && h('div', { className: 'bv-menu', role: 'menu' },
      h('button', { role: 'menuitem', onClick: () => pick('view') }, h(Svg, { n: 'eye', s: 14 }),
        h('span', null, h('b', null, 'View only'), h('small', null, 'Watches the screen. Sends nothing.'))),
      h('button', { role: 'menuitem', onClick: () => pick('control') }, h(Svg, { n: 'hand', s: 14 }),
        h('span', null, h('b', null, 'Can control'), h('small', null, 'Watches and uses the mouse and keyboard.')))));
}

function TabStrip({ live, enabled, canNew, onNew, onClose, isHidden }) {
  const list = live.tabs;
  return h('div', { className: 'bv-tabs', role: 'tablist', 'aria-label': 'Tabs' },
    list.map((t) => {
      const on = t.id === live.watched;
      const name = tabName(t);
      const off = isHidden(t);
      return h('div', { key: t.id, role: 'tab', 'aria-selected': on, tabIndex: on ? 0 : -1,
        title: name + (t.url ? '\n' + t.url : '') + (off ? '\nNot shown in the live view' : '')
          + (t.id === live.agent ? '\nThe agent is using this tab' : t.by === 'person' ? '\nYou opened this tab' : ''),
        className: 'bv-tab' + (on ? ' on' : '') + (off ? ' off' : '') + (on && !off && (live.loading || live.switching) ? ' loading' : ''),
        onClick: () => enabled && live.show(t.id),
        onAuxClick: (e) => { if (e.button === 1 && enabled) { e.preventDefault(); onClose(t.id); } },
        onKeyDown: (e) => {
          if (!enabled) return;
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); live.show(t.id); }
          if (e.key === 'Delete') { e.preventDefault(); onClose(t.id); }
          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            const i = list.findIndex((x) => x.id === t.id) + (e.key === 'ArrowRight' ? 1 : -1);
            const to = list[(i + list.length) % list.length];
            const strip = e.currentTarget.parentElement;
            if (to) { live.show(to.id); setTimeout(() => strip?.querySelector('[aria-selected="true"]')?.focus(), 0); }
          }
        } },
        h('span', { className: 'bv-tab-ic' },
          off ? h('span', { className: 'bv-tab-off', 'aria-label': 'not shown' }, h(Svg, { n: 'padlock', s: 12 })) : h(Fav, { url: t.url, tint: true }),
          t.id === live.agent && h('span', { className: 'bv-tab-mark', 'aria-hidden': true })),
        h('span', { className: 'bv-tab-name brw-trunc' }, name, t.id === live.agent && h('span', { className: 'bv-sr' }, ', the agent is using this tab')),
        h('button', { type: 'button', className: 'bv-tab-x', tabIndex: -1, disabled: !enabled, 'aria-label': 'Close ' + name,
          onClick: (e) => { e.stopPropagation(); onClose(t.id); } }, h(Svg, { n: 'x', s: 11 })));
    }),
    h('button', { type: 'button', className: 'bv-newtab', 'aria-label': 'New tab', title: 'New tab', disabled: !canNew, onClick: onNew }, h(Svg, { n: 'plus', s: 14 })));
}

// The address bar: the shown tab's URL (without https://) until it is focused; Enter opens what was
// typed (a URL, else a search: browser-view.ts addressTarget) in the shown tab, or a new one when none
// is open; Esc puts the URL back.
function Omnibox({ live, cur, enabled, inputRef, onDone, chip, chipTakes, onChip }) {
  const url = cur?.url || '';
  const [text, setText] = useState('');
  const [editing, setEditing] = useState(false);
  const [focused, setFocused] = useState(false);
  // Focused by a press: its mouseup must not collapse the select-all that focus made.
  const pressed = useRef(false);
  useEffect(() => { if (!editing) setText(focused ? (url === 'about:blank' ? '' : url) : displayUrl(url)); }, [url, editing, focused]);
  const go = async (e) => {
    e.preventDefault();
    const to = addressTarget(text);
    if (!to) return;
    setEditing(false);
    inputRef.current?.blur();
    const ok = await live.navigate(to.url);
    if (ok) onDone?.();
  };
  // A refused address says why, under the bar, for a few seconds or until the next one is typed or opens.
  const [said, setSaid] = useState('');
  useEffect(() => {
    setSaid(live.navError || '');
    if (!live.navError) return undefined;
    const t = setTimeout(() => setSaid(''), 8000);
    return () => clearTimeout(t);
  }, [live.navError]);
  const why = said && !editing ? said : '';
  return h('form', { className: 'bv-omni' + (focused ? ' focus' : '') + (why ? ' refused' : ''), onSubmit: go },
    h('span', { className: 'bv-omni-ic', 'aria-hidden': true },
      h(Svg, { n: cur && isSecure(url) ? 'padlock' : cur && url && url !== 'about:blank' ? 'info' : 'globe', s: 13 })),
    h('input', { ref: inputRef, className: 'bv-omni-input', value: text, disabled: !enabled, spellCheck: false, autoComplete: 'off', autoCapitalize: 'off',
      'aria-label': 'Address and search bar', placeholder: cur ? 'Search or type a URL' : 'Open a page: search or type a URL',
      // The whole URL, selected at once, so what is typed next replaces it (as in Chrome), however fast.
      onFocus: (e) => {
        const full = url === 'about:blank' ? '' : url;
        if (e.target.value !== full) e.target.value = full;
        e.target.select();
        setFocused(true); setText(full);
      },
      onMouseDown: (e) => { pressed.current = document.activeElement !== e.currentTarget; },
      onMouseUp: (e) => { if (pressed.current) { e.preventDefault(); pressed.current = false; } },
      onBlur: () => { setFocused(false); setEditing(false); },
      onChange: (e) => { setEditing(true); setText(e.target.value); },
      onKeyDown: (e) => {
        e.stopPropagation();
        if (e.key === 'Escape') { e.preventDefault(); setEditing(false); setText(url === 'about:blank' ? '' : url); e.currentTarget.blur(); onDone?.(); }
      } }),
    // The CAPTCHA chip, at the bar's right end as Chrome's page chips are; hidden while an address is typed
    // (not merely while the bar has focus: a New Tab focuses it, and a view nobody types in keeps it).
    // Always in the tree, so a screen reader hears it change.
    h('span', { className: 'bv-chips', role: 'status' }, chip && !editing && h(CaptchaChip, { kind: chip, takes: chipTakes, onTake: onChip })),
    why && h('div', { className: 'bv-omni-err', role: 'alert' }, h(Svg, { n: 'warn', s: 13 }), h('span', null, why)));
}

// "Solving CAPTCHA…" with a spinner, "CAPTCHA solved", or "CAPTCHA needs you": a button that takes control.
function CaptchaChip({ kind, takes, onTake }) {
  const text = CAPTCHA_CHIP_TEXT[kind];
  if (kind === 'needs') {
    return h('button', { type: 'button', className: 'bv-chip needs', disabled: !takes, onClick: onTake,
      title: 'Take control to solve it', 'aria-label': text + ': take control to solve it' },
      h(Svg, { n: 'hand', s: 14 }), h('span', { className: 'bv-chip-t' }, text));
  }
  return h('span', { className: 'bv-chip ' + kind, title: text },
    kind === 'solving' ? h('span', { className: 'bv-chip-spin', 'aria-hidden': true }) : h(Svg, { n: 'check', s: 14 }),
    h('span', { className: 'bv-chip-t' }, text));
}

// The toolbar's one text button (owner, 12-07: Chrome's icon buttons and at most one chip), its three labels in one grid
// cell (globals.css .bv-take) so it is as wide in every state: the address bar never moves when control changes hands.
// Its name is the visible label only (the others are hidden), so "Take control", "Release" and "End it" stay findable.
const CHIP = { agent: 'Take control', you: 'Release', other: 'End it' };
const CHIP_TITLE = {
  agent: 'Use the mouse and keyboard here; the agent’s input is held until you release',
  you: 'Give control back to the agent (Esc)',
  other: 'End the other person’s control',
};
function ControlChip({ controller, enabled, onTake, onRelease, onEndTheirs }) {
  const k = controller === 'you' || controller === 'other' ? controller : 'agent';
  return h('button', { type: 'button', className: 'bv-take ' + k, disabled: k === 'agent' && !enabled, title: CHIP_TITLE[k],
    onClick: k === 'you' ? onRelease : k === 'other' ? onEndTheirs : onTake },
    ...Object.entries(CHIP).map(([key, text]) => h('span', { key, 'aria-hidden': key === k ? undefined : true }, text)));
}

// Who is in control, as Chrome says its own automation ("Chrome is being controlled by automated test software"): a bar
// under the toolbar, one line, the same height in every state, so neither the address bar nor the page moves when
// control changes hands. A note (a notice, a slow read, the socket's note) takes the line while it lasts.
function InfoBar({ controller, handoff, now, note, metaAsCtrl, phase, canTake }) {
  const left = activeHandoff(handoff, now) ? timeLeft(handoff.expires_at, now) : '';
  // One status element whatever it says, so a screen reader hears each change; the countdown sits outside it.
  let cls = controller, icon = null, text, time = '', how = '';
  if (note) { cls = 'bv-note'; icon = h(Svg, { n: 'info', s: 15 }); text = note; }
  // Nobody controls a browser that is not up or not reached yet: its state, on the same line.
  else if (controller === 'agent' && phase !== 'live' && phase !== 'empty') { cls = 'idle'; text = PHASE_TEXT[phase] || ''; }
  else {
    text = controller === 'you' ? 'You’re controlling this browser' : controller === 'other' ? 'Someone else is controlling this browser'
      : 'An agent is controlling this browser';
    time = left ? ' · ' + left + ' left' : '';
    how = controller === 'you' ? (metaAsCtrl ? ' · Esc gives it back · ⌘ is sent as Ctrl' : ' · Esc gives it back')
      : controller === 'agent' && canTake ? ' · Take control to use the mouse and keyboard' : '';
  }
  return h('div', { className: 'bv-info ' + cls },
    icon,
    h('span', { className: 'bv-info-t' }, h('span', { className: 'bv-info-who', role: 'status' }, text),
      time && h('span', { className: 'bv-info-time' }, time), how));
}

// An empty tab (browser-tabs.ts isEmptyTab), as Chrome's new tab is before you type: an untitled blank page,
// or Chromium's New Tab page (never shown: a live link takes no command on Chromium's own pages). The address
// bar is focused. What is typed there goes in the tab; from Chromium's New Tab page (`own`), it opens in a tab
// of its own, and the New Tab stays for whoever opened it.
function NewTabSurface({ own, live, enabled, onFocus, onDone }) {
  // Chrome's New Tab, neutral (owner, 12-07): the window's colour and one search box, no logo, tiles or colour of ours.
  // Enter opens what is typed as the address bar does (browser-view.ts addressTarget: a URL, else a web search), in
  // this tab, or from Chromium's own New Tab page (`own`) in a tab of its own (live-session.ts navigate). A press
  // anywhere in the box puts the caret in it; a press beside it, in the address bar (as Chrome's New Tab does).
  const [text, setText] = useState('');
  const busy = useRef(false);
  const input = useRef(null);
  const go = async (e) => {
    e.preventDefault();
    const to = addressTarget(text);
    if (!to || busy.current) return;
    busy.current = true;
    try { if (await live.navigate(to.url)) { setText(''); onDone?.(); } } finally { busy.current = false; }
  };
  return h('div', { className: 'bv-overlay bv-ntp', onMouseDown: (e) => { if (e.target === e.currentTarget) { e.preventDefault(); onFocus(); } } },
    h('form', { className: 'bv-ntp-box', role: 'search', onSubmit: go,
      onMouseDown: (e) => { if (e.target !== input.current) { e.preventDefault(); input.current?.focus(); } } },
      h(Svg, { n: 'search', s: 20 }),
      h('input', { ref: input, className: 'bv-ntp-input', value: text, onChange: (e) => setText(e.target.value), disabled: !enabled, spellCheck: false, autoComplete: 'off',
        autoCapitalize: 'off', 'aria-label': own ? 'Search or type a URL (opens in a new tab)' : 'Search or type a URL', placeholder: 'Search or type a URL',
        onKeyDown: (e) => e.stopPropagation() })));
}

// What the live picture needs said (browser-view.ts screenNote): a crashed tab is a card with Reload over its
// dimmed last frame; the rest are a banner over the page, which stays usable.
function ScreenNotice({ note, live, canFront }) {
  if (note.kind === 'crashed') {
    return h('div', { className: 'bv-overlay' }, h('div', { className: 'bv-card err', role: 'alert' },
      h('div', { className: 'bv-card-icon err' }, h(Svg, { n: 'warn', s: 18 })),
      h('div', { className: 'bv-card-title' }, note.title),
      h('div', { className: 'bv-card-sub' }, note.sub),
      h('div', { className: 'bv-card-actions' }, h(Button, { variant: 'accent', size: 'sm', onClick: () => live.reload() }, h(Svg, { n: 'reload', s: 13 }), 'Reload'))));
  }
  // Only the title is a live region: the rest ticks ("taken 12 s ago", a countdown) and must not be read every second.
  return h('div', { className: 'bv-banner' },
    h('span', { className: 'bv-dot ' + (note.kind === 'stalled' ? 'err' : 'wait') }),
    h('span', null, h('span', { role: 'status' }, note.title + '. '), h('span', { className: 'bv-banner-why' }, note.sub)),
    note.kind === 'stalled' && h(Button, { variant: 'secondary', size: 'sm', onClick: () => live.reload() }, 'Reload'),
    // Bringing the tab to the front changes the browser's own window (the agent's front tab too): only on a press.
    note.kind === 'background' && canFront && live.watched && h(Button, { variant: 'secondary', size: 'sm', onClick: () => void live.front(live.watched) }, 'Bring to front'));
}

// The shown tab is where the live view does not show (browser-view.ts hiddenTab): say where, and why.
function HiddenCard({ hidden, live, onNew }) {
  const { title, body } = hiddenText(hidden);
  const others = live.tabs.filter((t) => t.id !== live.watched && !hiddenTab(t.url, live.mode));
  return h('div', { className: 'bv-overlay' }, h('div', { className: 'bv-card', role: 'status' },
    h('div', { className: 'bv-card-icon' }, h(Svg, { n: 'padlock', s: 18 })),
    h('div', { className: 'bv-card-title' }, title),
    h('div', { className: 'bv-card-sub' }, body),
    h('div', { className: 'bv-card-actions' },
      others[0] && h(Button, { variant: 'secondary', size: 'sm', onClick: () => live.show(others[0].id) }, 'Show ' + tabName(others[0])),
      h(Button, { variant: 'ghost', size: 'sm', onClick: onNew }, h(Svg, { n: 'plus', s: 13 }), 'Open a new tab'))));
}

// Over the stage when the page is not on it: what is happening, and what to do.
function StageCard({ phase, b, live, blank, now, enteredAt, retryAt, onResume, onDelete, onBack, onReconnect, readErr }) {
  const secs = Math.max(0, Math.round((now - enteredAt) / 1000));
  const card = (cls, ...kids) => h('div', { className: 'bv-overlay' }, h('div', { className: 'bv-card ' + cls }, ...kids));
  const progress = (title, sub) => card('', h('div', { className: 'bv-card-title' }, title), sub && h('div', { className: 'bv-card-sub' }, sub), h('div', { className: 'bv-progress', role: 'progressbar', 'aria-label': title }));
  switch (phase) {
    case 'loading': return readErr ? card('err', h('div', { className: 'bv-card-title' }, 'Could not read this browser'), h('div', { className: 'bv-card-sub' }, readErr)) : progress('Loading…');
    case 'starting': return progress(`Starting the browser… ${secs} s`, 'A warm start takes about a second; a cold one up to half a minute.');
    case 'resuming': return progress(`Resuming… ${secs} s`, 'Its tabs, cookies and storage come back as they were.');
    case 'pausing': return progress('Pausing…', 'The browser keeps its tabs, cookies and storage.');
    case 'deleting': return progress('Deleting…');
    case 'unresponsive': return progress('Chromium is restarting…', 'It comes back by itself within seconds.');
    case 'connecting': return live.last.current ? null : progress('Connecting to the live view…');
    case 'paused':
      return card('', h('div', { className: 'bv-card-icon' }, h(Svg, { n: 'pause', s: 18 })),
        h('div', { className: 'bv-card-title' }, 'Paused'),
        h('div', { className: 'bv-card-sub' }, 'It keeps its tabs, cookies and storage, and bills only its disk while paused.'),
        h('div', { className: 'bv-card-actions' }, h(Button, { variant: 'accent', size: 'sm', onClick: onResume }, h(Svg, { n: 'play', s: 13 }), 'Resume')));
    case 'failed':
      return card('err', h('div', { className: 'bv-card-icon err' }, h(Svg, { n: 'warn', s: 18 })),
        h('div', { className: 'bv-card-title' }, 'This browser failed'),
        h('div', { className: 'bv-card-sub bv-card-why' }, b?.last_error || 'It did not start, and gave no reason.'),
        h('div', { className: 'bv-card-actions' },
          h(Button, { variant: 'secondary', size: 'sm', onClick: onBack }, 'Back to browsers'),
          h(Button, { variant: 'danger', size: 'sm', onClick: onDelete }, h(Svg, { n: 'trash', s: 13 }), 'Delete')));
    case 'gone':
      return card('', h('div', { className: 'bv-card-title' }, 'This browser is gone'), h('div', { className: 'bv-card-sub' }, 'It was deleted, or it is not in this organization.'),
        h('div', { className: 'bv-card-actions' }, h(Button, { variant: 'secondary', size: 'sm', onClick: onBack }, 'Back to browsers')));
    case 'lost':
      // The API refused the view's drive link: no reconnect fixes that, so it is said as what it is.
      if (String(live.note || '').startsWith(DRIVE_REFUSED)) {
        return card('err', h('div', { className: 'bv-card-icon err' }, h(Svg, { n: 'warn', s: 18 })),
          h('div', { className: 'bv-card-title' }, 'The live view cannot connect'),
          h('div', { className: 'bv-card-sub bv-card-why' }, live.note),
          h('div', { className: 'bv-card-actions' }, h(Button, { variant: 'secondary', size: 'sm', onClick: onReconnect }, 'Try again')));
      }
      return h('div', { className: 'bv-banner' },
        h('span', { className: 'bv-dot wait' }),
        h('span', null, h('span', { role: 'status' }, 'Connection lost. '), retryAt > now ? `Reconnecting in ${Math.ceil((retryAt - now) / 1000)} s…` : 'Reconnecting…',
          live.note && live.note !== 'disconnected' ? h('span', { className: 'bv-banner-why' }, ' ' + live.note) : null),
        h(Button, { variant: 'secondary', size: 'sm', onClick: onReconnect }, 'Reconnect now'));
    case 'empty':
      return h('div', { className: 'bv-overlay' }, h(OpenPage, { live, autoFocus: true, search: true }));
    case 'live':
      return blank ? h('div', { className: 'bv-overlay' }, h(OpenPage, { live, blank: true, search: true })) : null;
    default: return null;
  }
}

function Facts({ b, sbx, ident, ua, now, upFrom, size }) {
  const row = (k, v, title) => v ? h('div', { className: 'bv-fact', title }, h('span', { className: 'bv-fact-k' }, k), h('span', { className: 'bv-fact-v' }, v)) : null;
  const copyBtn = (what, v) => h('button', { type: 'button', className: 'bv-id', title: 'Copy ' + what,
    onClick: async () => { try { await navigator.clipboard.writeText(v); topToast(what + ' copied'); } catch { /* refused */ } } }, h('span', { className: 'brw-trunc' }, v), h(Svg, { n: 'copy', s: 12 }));
  const p = b.proxy;
  const expiry = expiryFact(b, now);   // b carries its status: the past tense only once it paused
  return h('div', { className: 'bv-facts-list' },
    row('Status', h(ToneBadge, { cls: badgeClass(b.status) }, b.status)),
    row('Region', b.region),
    row('Size', size),
    row('Display', b.headful ? 'Headful (a real window, 1920 × 1080 display)' : 'Headless'),
    row('Proxy', proxyLine(p)),
    p && (p.timezone || p.locale) && row('Locale', [p.locale, p.timezone].filter(Boolean).join(' · ')),
    row('Identity', ident ? `${ident.os}${ident.chrome ? ' · Chrome ' + ident.chrome : ''}` : ua === null ? '' : 'unknown', ua || undefined),
    row('Up', upFrom ? uptime(upFrom, now) : ''),
    row('Idle pause', b.idle_timeout_minutes ? `after ${b.idle_timeout_minutes} min idle` : 'never'),
    expiry && row(expiry.label, expiry.value, expiry.title),
    row('Browser', copyBtn('Browser id', b.id)),
    b.sandbox_id && row('Sandbox', copyBtn('Sandbox id', b.sandbox_id)));
}
