'use client';
// The embeddable live view (page.tsx): the shared live session (app/dashboard/use-live.ts), a
// tab strip, follow-agent, and, on a control link, the person's mouse and keyboard. A view link
// shows "View only" and sends no input; the control plane refuses input on it anyway, so the
// page is never the boundary. On a handoff's own link, the instructions and the Done button.
// A drive link also gets an address bar. A link limited to origins (allowed_origins) names them,
// and a navigation the browser refused (the guest's Platinum.navigationBlocked, or the link's own
// refusal of an address) is said in words; the refusal itself is the guest's and the relay's.
// On a handoff started with mode "drive" (`ownTabs`), the person also opens and closes tabs here, and the address
// bar searches for words as the dashboard's does. Its link's scope already takes each of those commands.
//
// A headful browser (Platinum.getLiveInfo's `screen`) is drawn from its display stream instead
// (app/dashboard/screen-view.tsx), the same link on SCREEN_PATH, once that connects; the CDP socket
// stays for the tabs, the handoff and its Done button. Anything else, or a stream that does not
// connect, is the CDP screencast.
//
// The page is drawn as Chrome draws one under its toolbar (page-fill.ts): as large as the screen allows at the
// page's own aspect, against the toolbar, never cropped, with the area it leaves painted the colour of the page's
// edge beside it. Watching never changes the browser's viewport: the frames are asked at the picture's size. Only a
// handoff's own link, while its person drives, has the browser's window take the screen's size (fitAsk,
// Platinum.fitWindow; flags.browser_fit_window): the page then fills the screen 1:1. The handoff's end puts it back.
//
// The parent window gets `{ type: 'platinum.live', event }` messages: connected, disconnected,
// handoff_ended (with status). They carry no link and no page content.

import { useEffect, useRef, useState } from 'react';
import { Crosshair, Globe, Info, LockSimple, Plus, X } from '@phosphor-icons/react';
import { useLiveView } from '../dashboard/use-live';
import { isPasteKey, keyParams, linkFromFragment, mouseParams, wheelParams } from '../dashboard/live-session';
import { ScreenInput, ScreenView } from '../dashboard/screen-view';
import { screenUrlFrom, showScreen, type ScreenState } from '../dashboard/screen';
import { hostOf, tabName, urlLabel } from '../dashboard/browser-tabs';
import { addressTarget, FIT_DEBOUNCE_MS, fitAsk, isSecure, needsRescreen, nextAfterClose, screencastSize } from '../dashboard/browser-view';
import type { Shot } from '../dashboard/live-session';
import { afterRead, bandsOf, edgeLines, fillStyle, fittedShot, pageRect, sameEdges, type Bands, type Edges } from './page-fill';

/** Hosts a link's socket may be on: NEXT_PUBLIC_LIVE_WS_HOSTS (comma-separated suffixes), else platinum.dev. */
const HOSTS = (process.env.NEXT_PUBLIC_LIVE_WS_HOSTS || 'platinum.dev').split(',').map((s) => s.trim()).filter(Boolean);

type Info = {
  mode: 'view' | 'control' | 'drive'; expires_at: string; own_handoff: boolean; screen?: boolean;
  /** Platinum.fitWindow may be asked on this link (a person in control: the window takes the screen's size). */
  fit_window?: boolean;
  clipboard_paste?: boolean;
  handoff: { id: string; instructions: string | null; expires_at: string } | null;
  /** The link's allowed origins as enforced (https://*.example.com: the site and its subdomains), or null. */
  origin_rules?: string[] | null;
};

/** How often the page's edge colour is read again while the page leaves a band in its screen. */
const EDGE_MS = 500;
/** The longer side of the frame's small copy the edges are read from (page-fill.ts edgeLines). */
const EDGE_POINTS = 128;

/** The colours of the frame's edges a band touches, read from one small copy of the whole frame on a canvas of
 *  its own, drawn without smoothing: the shown canvas is drawn out once per read and never read back itself.
 *  The copy's outer pixels sample a few of the frame's pixels in, clear of a JPEG's ringing at its edge. */
function readEdges(cv: HTMLCanvasElement, bands: Bands, probe: HTMLCanvasElement): Edges {
  const W = cv.width, H = cv.height;
  if (W < 4 || H < 4) return {};
  const w = W >= H ? EDGE_POINTS : Math.max(8, Math.round((EDGE_POINTS * W) / H));
  const h = W >= H ? Math.max(8, Math.round((EDGE_POINTS * H) / W)) : EDGE_POINTS;
  if (probe.width !== w || probe.height !== h) { probe.width = w; probe.height = h; }
  const ctx = probe.getContext('2d', { willReadFrequently: true });
  if (!ctx) return {};
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(cv, 0, 0, W, H, 0, 0, w, h);
  return edgeLines(ctx.getImageData(0, 0, w, h).data, w, h, bands);
}

/** How long a refused navigation's message stays up. */
const BLOCKED_MS = 8000;
/** A refused navigation, for the person: where it was going and why it stayed. */
const blockedText = (url: string, rules: readonly string[] | null | undefined) =>
  `${url || 'That page'} was blocked: this link opens only ${rules?.length ? rules.join(', ') : 'its allowed sites'}.`;

const tell = (event: string, extra: object = {}) => {
  if (typeof window === 'undefined' || window.parent === window) return;
  try { window.parent.postMessage({ type: 'platinum.live', event, ...extra }, '*'); } catch { /* no parent */ }
};

function Fav({ url }: { url: string }) {
  const host = /^https?:/i.test(url || '') ? hostOf(url) : '';
  return <span className="lv-fav" aria-hidden>{(host.replace(/^www\./, '')[0] || '•').toUpperCase()}</span>;
}

export default function LivePage() {
  const [link, setLink] = useState<string | null | undefined>(undefined);   // undefined: not read yet
  useEffect(() => {
    const read = () => setLink(linkFromFragment(window.location.hash, HOSTS));
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);
  if (link === undefined) return <main className="lv-root" />;
  if (!link) {
    return (
      <main className="lv-root lv-center">
        <p className="lv-msg">This live link is not valid. Ask for a new one.</p>
      </main>
    );
  }
  return <Viewer url={link} />;
}

function Viewer({ url }: { url: string }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [ended, setEnded] = useState<string | null>(null);   // the handoff's end, as the page saw it
  const [interact, setInteract] = useState(false);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [address, setAddress] = useState('');
  const rulesRef = useRef<string[] | null>(null);
  const interactRef = useRef(false);
  interactRef.current = interact;
  const cvRef = useRef<HTMLCanvasElement | null>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const addressRef = useRef<HTMLInputElement | null>(null);

  const live = useLiveView({
    key: url,
    active: true,
    mint: async () => ({ url }),
    // What this link is, and the handoff if any, asked once the socket opens.
    onOpen: (call) => { void call('Platinum.getLiveInfo').then((m: any) => { if (m?.result) setInfo(m.result); }); },
    onPlatinum: (method, p) => {
      if (method === 'Platinum.handoffEnded') {
        setEnded(p?.status ?? 'done');
        setInteract(false);
        tell('handoff_ended', { status: p?.status ?? 'done' });
        setInfo((i) => (i ? { ...i, handoff: null } : i));
      }
      if (method === 'Platinum.handoffStarted') setInfo((i) => (i ? { ...i, handoff: p } : i));
      if (method === 'Platinum.navigationBlocked') setBlocked(blockedText(String(p?.url ?? ''), rulesRef.current));
    },
  });
  rulesRef.current = info?.origin_rules ?? null;
  const drive = info?.mode === 'drive';
  const control = info?.mode === 'control' || drive;

  // An address the link refused (live-session.ts says why), as the same message.
  useEffect(() => { if (live.navError) setBlocked(live.navError); }, [live.navError]);
  useEffect(() => {
    if (!blocked) return;
    const t = setTimeout(() => setBlocked(null), BLOCKED_MS);
    return () => clearTimeout(t);
  }, [blocked]);
  const isLive = live.state === 'live';
  // The display stream, for a headful browser: shown once live; the screencast until then, and for good once it fails.
  const screenUrl = info?.screen ? screenUrlFrom(url) : null;
  const [screenState, setScreenState] = useState<ScreenState>('off');
  const screenBox = useRef<HTMLDivElement | null>(null);
  const screenOn = showScreen(screenUrl, screenState) && !ended;
  const screenLive = screenOn && screenState === 'live';
  useEffect(() => { live.setScreenShown(screenLive); }, [screenLive]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (info?.clipboard_paste && control && interact && !screenLive) cvRef.current?.focus({ preventScroll: true });
  }, [info?.clipboard_paste, control, interact, screenLive]);

  useEffect(() => {
    if (live.state === 'live') tell('connected');
    if (live.state === 'closed') { tell('disconnected'); setInteract(false); }
  }, [live.state]);   // eslint-disable-line react-hooks/exhaustive-deps

  // A handoff's own link (own_handoff): the person was handed the browser to act in it, so their mouse and keys
  // go to the page at once, without a second "Take control" inside the frame (Kortix's take-over on Dev, 12-07:
  // two presses before the first key reached the page). Once per handoff: Esc or Take control turns it off and
  // it stays off. A drive or control link without a handoff of its own still starts watching.
  const tookFor = useRef<string | null>(null);
  const handedId = control && info?.own_handoff && !ended ? info.handoff?.id ?? null : null;
  useEffect(() => {
    if (!handedId || tookFor.current === handedId) return;
    tookFor.current = handedId;
    setInteract(true);
    cvRef.current?.focus({ preventScroll: true });
  }, [handedId]);

  // Chromium draws only its front tab: taking control brings the watched tab forward, and so does a switch while
  // driving, once the new tab is attached (`switching` ends; before that the command has no page to go to).
  useEffect(() => { if (interact) live.cmd('Page.bringToFront', {}); }, [interact, live.watched, live.switching]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Every frame goes to this canvas; a newly mounted one starts on the newest frame.
  useEffect(() => {
    const el = cvRef.current, src = live.last.current;
    if (!el) return;
    if (src && src.width > 1) { el.width = src.width; el.height = src.height; el.getContext('2d')?.drawImage(src, 0, 0); }
    live.canvases.current.add(el);
    return () => { live.canvases.current.delete(el); };
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  // The screen's box, and the shown frame's size: use-live.ts sets the canvas's width and height (reflected
  // attributes) whenever a frame of another size comes.
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [page, setPage] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = screenRef.current, cv = cvRef.current;
    if (!el || !cv || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([e]) => setBox((o) => {
      const w = Math.floor(e.contentRect.width), h = Math.floor(e.contentRect.height);
      return o.w === w && o.h === h ? o : { w, h };
    }));
    ro.observe(el);
    const read = () => setPage((o) => (o.w === cv.width && o.h === cv.height ? o : { w: cv.width, h: cv.height }));
    read();
    const mo = new MutationObserver(read);
    mo.observe(cv, { attributes: true, attributeFilter: ['width', 'height'] });
    return () => { ro.disconnect(); mo.disconnect(); };
  }, []);
  const rect = pageRect(box.w, box.h, page.w, page.h);
  const bands = bandsOf(box.w, box.h, rect);

  // The handoff's own person, driving: the browser's window takes the screen's size (the frame resized, the tab
  // shown), so the page fills it 1:1. A refusal changes nothing: the page stays scaled to fit.
  const fit = fitAsk({ on: !!info?.fit_window && !screenLive && !ended, driving: interact && control && !!info?.own_handoff, targetId: live.watched, box });
  const fitKey = fit ? JSON.stringify(fit) : '';
  useEffect(() => {
    if (!fit) return;
    const t = setTimeout(() => { void live.call('Platinum.fitWindow', fit); }, FIT_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [fitKey]);

  // Frames as big as the screen is on this display (browser-view.ts screencastSize): Chromium fits the page inside,
  // so a frame is the picture's own size. A new ask restarts the screencast only when the frame it gives differs
  // (fittedShot), so a band that grows or shrinks restarts nothing. Small frames in a narrow panel; on a high-DPI
  // screen, sharp up to the page's own size (Chromium never sends a frame larger than the page, so a smaller page
  // is scaled up to fill). Not while the display stream is shown: the screencast is off then.
  const shotRef = useRef<Shot | null>(null);
  useEffect(() => {
    if (!box.w || !box.h || screenLive) return;
    const next = screencastSize({ width: box.w, height: box.h }, window.devicePixelRatio || 1);
    const was = shotRef.current;
    if (!was || needsRescreen(fittedShot(was, page.w, page.h), fittedShot(next, page.w, page.h))) { shotRef.current = next; live.screencast(next); }
  }, [box.w, box.h, page.w, page.h, screenLive]);

  // The band's paint: the page's edge colour, read again every EDGE_MS while one shows (the page scrolls and
  // moves), only on a live picture of the screencast (a dimmed or absent one keeps the stylesheet's). Between
  // two tabs the canvas is cleared: one read of nothing keeps the last colour, a second drops it (afterRead).
  const switchingRef = useRef(false);
  switchingRef.current = live.switching;
  const [edges, setEdges] = useState<Edges>({});
  useEffect(() => {
    if (!isLive || screenLive || bands === 'none') { setEdges((o) => (sameEdges(o, {}) ? o : {})); return; }
    const probe = document.createElement('canvas');
    let empties = 0;
    const tick = () => {
      const cv = cvRef.current;
      if (!cv || document.hidden || switchingRef.current) return;
      let read: Edges;
      try { read = readEdges(cv, bands, probe); } catch { return; /* a canvas that cannot be read keeps what it has */ }
      setEdges((o) => { const r = afterRead(o, read, empties); empties = r.empties; return sameEdges(o, r.edges) ? o : r.edges; });
    };
    tick();
    const t = setInterval(tick, EDGE_MS);
    return () => clearInterval(t);
  }, [isLive, screenLive, bands]);

  // Wheel must be non-passive so the embedding page does not scroll. It is the screen's, not only the canvas's:
  // the band under the page is painted as the page, so a wheel there scrolls the page too (at its nearest edge,
  // toPage) and never the embedding page. The display stream's own input layer takes it while that is shown.
  const screenLiveRef = useRef(false);
  screenLiveRef.current = screenLive;
  useEffect(() => {
    const el = screenRef.current, cv = cvRef.current;
    if (!el || !cv) return;
    const onWheel = (e: WheelEvent) => {
      if (!interactRef.current || screenLiveRef.current) return;
      e.preventDefault();
      live.cmd('Input.dispatchMouseEvent', wheelParams(e, cv.getBoundingClientRect(), live.sess.current));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const mouse = (type: 'mousePressed' | 'mouseReleased' | 'mouseMoved') => (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!interactRef.current) return;
    if (type !== 'mouseMoved') e.currentTarget.focus();
    live.cmd('Input.dispatchMouseEvent', mouseParams(type, e, e.currentTarget.getBoundingClientRect(), live.sess.current));
  };
  const key = (type: 'keyDown' | 'keyUp') => (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (e.key === 'Escape' && interactRef.current) { setInteract(false); return; }
    // A canceled shortcut never produces Chromium's trusted paste event.
    if (interactRef.current && info?.clipboard_paste && isPasteKey(e, { metaAsCtrl: true })) return;
    const params = interactRef.current && keyParams(type, e);
    if (!params) return;
    e.preventDefault();
    live.cmd('Input.dispatchKeyEvent', params);
  };
  const paste = (e: React.ClipboardEvent<HTMLCanvasElement>) => {
    if (!e.isTrusted || !control || !isLive || ended || !interactRef.current) return;
    const text = e.clipboardData.getData('text/plain');
    if (text) { e.preventDefault(); live.cmd('Input.insertText', { text }); }
  };
  const complete = async (result: 'done' | 'failed') => {
    setBusy(true);
    const m: any = await live.call('Platinum.completeHandoff', { result });
    setBusy(false);
    if (m?.result) setEnded(m.result.status);
  };

  // While driving, a press on a tab or an address opened gives the keys back to the page, as a browser's own window does.
  const toPage = () => { if (interactRef.current) cvRef.current?.focus({ preventScroll: true }); };
  // The person's own tabs: only on a handoff that asked for a drive link (POST …/handoff {mode: "drive"}).
  const ownTabs = drive && !!info?.own_handoff && !ended;
  // The last tab may have closed itself: a new one, or an address, starts over.
  const canOpen = isLive || (ownTabs && live.state === 'empty');
  const newTab = async () => { if (await live.openTab()) addressRef.current?.focus(); };
  const closeTab = async (id: string) => {
    // The tab beside it is shown first: an answer that comes late never moves a person who went elsewhere meanwhile.
    const next = nextAfterClose(live.tabs.map((t) => t.id), id, live.watched);
    if (next && next !== live.watched) live.show(next);
    toPage();
    if (!await live.closeTab(id)) setBlocked('This tab could not be closed.');
  };
  const go = async (e: React.FormEvent) => {
    e.preventDefault();
    const to = ownTabs ? addressTarget(address)?.url : address.trim();
    if (!to || !await live.navigate(to)) return;
    setAddress('');
    toPage();
  };

  const cur = live.tabs.find((t) => t.id === live.watched);
  const handoff = info?.handoff;
  const foot = interact ? 'You are driving. Press Esc to stop.' : control ? 'Press Take control to use your mouse and keyboard.' : '';
  const msg = live.state === 'closed' ? (ended ? 'The handoff has ended. Control went back to the agent.' : live.note || 'disconnected')
    : isLive ? (live.switching ? 'loading tab…' : '') : live.state === 'empty' ? 'No page is open in this browser.' : live.note || 'connecting…';

  return (
    <main className="lv-root">
      {handoff && info?.own_handoff && !ended && (
        <section className="lv-handoff" aria-live="polite">
          <div className="lv-handoff-text">
            <strong>You have control of this browser.</strong>
            {handoff.instructions && <span>{handoff.instructions}</span>}
          </div>
          <div className="lv-handoff-act">
            <button className="lv-btn lv-btn-quiet" disabled={busy} onClick={() => void complete('failed')}>Can&apos;t do it</button>
            <button className="lv-btn lv-btn-accent" disabled={busy} onClick={() => void complete('done')}>Done</button>
          </div>
        </section>
      )}
      {handoff && !info?.own_handoff && !ended && (
        <section className="lv-handoff lv-handoff-quiet" aria-live="polite">A person has control of this browser right now.</section>
      )}
      {ended && <section className="lv-handoff lv-handoff-quiet" aria-live="polite">Handoff {ended}. Control went back to the agent.</section>}
      {blocked && <section className="lv-handoff lv-blocked" role="status">{blocked}</section>}

      <nav className="lv-tabs" aria-label="Tabs">
        {live.tabs.map((t) => (
          <div key={t.id} className={'lv-tab' + (t.id === live.watched ? ' on' : '')}>
            <button className="lv-tab-show" title={tabName(t) + '\n' + t.url + (t.id === live.agent ? '\nThe agent is using this tab' : '')}
              aria-current={t.id === live.watched ? 'true' : undefined} onClick={() => { live.show(t.id); toPage(); }}>
              <span className="lv-tab-ic"><Fav url={t.url} />{t.id === live.agent && <span className="lv-tab-mark" aria-hidden />}</span>
              <span className="lv-trunc">{tabName(t)}{t.id === live.agent && <span className="lv-sr">, the agent is using this tab</span>}</span>
            </button>
            {/* Not on the last tab: closing it ends a headful Chromium, and the person's control with it. */}
            {ownTabs && live.tabs.length > 1 && (
              <button className="lv-tab-btn" aria-label={'Close ' + tabName(t)} title="Close tab" onClick={() => void closeTab(t.id)}><X size={12} aria-hidden /></button>
            )}
          </div>
        ))}
        {ownTabs && <button className="lv-tab-btn lv-tab-new" aria-label="New tab" title="New tab" disabled={!canOpen} onClick={() => void newTab()}><Plus size={16} aria-hidden /></button>}
      </nav>
      <div className="lv-bar">
        <span className={'lv-dot ' + (isLive ? 'on' : live.state === 'closed' ? 'off' : 'wait')} aria-hidden />
        {/* The address bar, as Chrome's: a lock for https, the shown tab's address (typed into on a drive link). */}
        <div className="lv-omni">
          <span className="lv-omni-ic" aria-hidden>
            {cur && isSecure(cur.url) ? <LockSimple size={15} /> : cur?.url && cur.url !== 'about:blank' ? <Info size={15} /> : <Globe size={15} />}
          </span>
          {drive ? (
            <form className="lv-go" onSubmit={(e) => void go(e)}>
              <input className="lv-address" ref={addressRef} value={address} onChange={(e) => setAddress(e.target.value)} disabled={!canOpen}
                placeholder={cur ? (urlLabel(cur.url) || tabName(cur)) : 'Type an address'} aria-label="Address" spellCheck={false} autoComplete="off" />
            </form>
          ) : <span className="lv-trunc lv-url">{cur ? (urlLabel(cur.url) || tabName(cur)) : ''}</span>}
        </div>
        <button className={'lv-btn lv-seg lv-icon-btn' + (live.follow ? ' on' : '')} aria-pressed={live.follow} aria-label="Follow agent"
          title="Follow agent: show whichever tab the agent is using" onClick={() => live.setFollow(!live.follow)}><Crosshair size={18} aria-hidden /></button>
        {info && !control && <span className="lv-badge" title="This link can watch but not act">View only</span>}
        {control && (
          <button className={'lv-btn lv-seg lv-take' + (interact ? ' on' : '')} aria-pressed={interact} disabled={!isLive}
            title={interact ? 'Stop sending your mouse and keyboard (Esc)' : 'Send your mouse and keyboard to the page'} onClick={() => setInteract(!interact)}>
            {/* Both labels in one cell (live.css .lv-take), only the current one shown and named: the button never changes width. */}
            <span aria-hidden={interact || undefined}>Take control</span><span aria-hidden={!interact || undefined}>Release</span>
          </button>
        )}
      </div>
      <div ref={screenRef} className={'lv-screen' + (interact ? ' driving' : '') + (screenLive ? ' lv-display' : '')} style={fillStyle(bands, edges)}>
        {screenOn && screenUrl && (
          <ScreenView url={screenUrl} onState={setScreenState} boxRef={screenBox}
            style={{ position: 'absolute', inset: 0, opacity: screenLive ? 1 : 0 }} />
        )}
        {screenLive && control && interact && <ScreenInput live={live} boxRef={screenBox} clipboardPaste={info?.clipboard_paste} onEscape={() => setInteract(false)} />}
        <canvas ref={cvRef} className="lv-canvas" tabIndex={control ? 0 : -1} aria-label="the browser's screen"
          style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height,
            cursor: interact ? 'crosshair' : 'default', opacity: isLive ? 1 : 0.4, ...(screenLive ? { display: 'none' } : {}) }}
          onMouseDown={mouse('mousePressed')} onMouseUp={mouse('mouseReleased')} onMouseMove={mouse('mouseMoved')}
          onContextMenu={(e) => { if (interactRef.current) e.preventDefault(); }}
          onKeyDown={key('keyDown')} onKeyUp={key('keyUp')} onPaste={paste} />
        {/* The message is centred on the picture (the screen, before it has one), in whole pixels: no transform. */}
        {msg && (
          <div className="lv-msg-at" style={rect.width > 0 && !screenLive
            ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height, right: 'auto', bottom: 'auto' } : undefined}>
            <div className="lv-msg-over">
              <span>{msg}</span>
              {live.state === 'closed' && !ended && <button className="lv-btn" onClick={() => live.restart()}>Reconnect</button>}
            </div>
          </div>
        )}
      </div>
      {/* Only with something to say: an empty bar under the page is not Chrome's. */}
      {(foot || info?.origin_rules?.length) ? (
        <footer className="lv-foot">
          {foot}
          {info?.origin_rules?.length ? <span className="lv-sites"> This link opens only {info.origin_rules.join(', ')}.</span> : null}
        </footer>
      ) : null}
    </main>
  );
}
