'use client';
// A headful browser's display, drawn by noVNC (screen.ts): the live view of the dashboard
// (BrowserView.tsx) and of the embeddable page (app/live) for a headful browser. It shows the
// whole window Chromium draws, at the display's own pace (31 ms key to pixel and about 32 frames a
// second on Dev, against the screencast's 110 ms and 13). It is view only: every stream carries
// pixels only (the control plane drops a viewer's keys and pointer, and the display takes none),
// and ScreenInput below sends the person's mouse and keys over the CDP link instead, where the
// link's scope applies and Chromium delivers them to the page.
//
// The URL carries a live link's token: it lives in this component's props and noVNC's socket,
// never in the DOM, storage or a log. `onState` reports the stream's state (screen.ts
// nextScreenState); on `failed` the caller falls back to the CDP screencast.

import { useEffect, useRef } from 'react';
import { NOVNC_RFB, RFB_SETTINGS, SCREEN_CONNECT_TIMEOUT_MS, nextScreenState, onPage, pageBox, type ScreenEvent, type ScreenState } from './screen';
import { isPasteKey, keyParams, mouseParams, wheelParams } from './live-session';

type Rfb = EventTarget & {
  viewOnly: boolean; scaleViewport: boolean; resizeSession: boolean; qualityLevel: number; compressionLevel: number;
  focusOnClick: boolean; showDotCursor: boolean; background: string;
  disconnect(): void; focus(): void;
};
type RfbClass = new (target: HTMLElement, url: string, options: object) => Rfb;

let loading: Promise<RfbClass> | null = null;
/** noVNC's RFB, loaded once, as the native ES module it ships as (public/vendor/novnc-1.6.0). */
function loadRfb(): Promise<RfbClass> {
  loading ??= import(/* webpackIgnore: true */ /* turbopackIgnore: true */ NOVNC_RFB as string)
    .then((m: { default: RfbClass }) => m.default)
    .catch((e) => { loading = null; throw e; });
  return loading;
}

export function ScreenView({ url, onState, className, style, boxRef }: {
  url: string;
  onState?: (state: ScreenState, why?: string) => void;
  className?: string;
  style?: React.CSSProperties;
  /** Gets the box noVNC draws in (ScreenInput finds the drawn display in it). */
  boxRef?: React.MutableRefObject<HTMLDivElement | null>;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const onStateRef = useRef(onState);
  onStateRef.current = onState;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let state: ScreenState = 'off', gone = false, rfb: Rfb | null = null;
    const step = (ev: ScreenEvent, why?: string) => {
      const next = nextScreenState(state, ev);
      if (next === state) return;
      state = next;
      if (!gone) onStateRef.current?.(state, why);
    };
    step('start');
    const timer = setTimeout(() => { if (state === 'connecting') { step('timeout', 'the display did not answer'); rfb?.disconnect(); } }, SCREEN_CONNECT_TIMEOUT_MS);
    loadRfb().then((RFB) => {
      if (gone) return;
      rfb = new RFB(el, url, { shared: RFB_SETTINGS.shared, wsProtocols: [...RFB_SETTINGS.wsProtocols] });
      rfb.viewOnly = true;
      rfb.scaleViewport = RFB_SETTINGS.scaleViewport;
      rfb.resizeSession = RFB_SETTINGS.resizeSession;
      rfb.qualityLevel = RFB_SETTINGS.qualityLevel;
      rfb.compressionLevel = RFB_SETTINGS.compressionLevel;
      rfb.focusOnClick = true;
      rfb.background = 'transparent';
      rfb.addEventListener('connect', () => { clearTimeout(timer); step('connect'); });
      rfb.addEventListener('disconnect', (e) => step('disconnect', (e as CustomEvent).detail?.clean ? 'disconnected' : 'the stream dropped'));
      rfb.addEventListener('securityfailure', (e) => step('securityfailure', String((e as CustomEvent).detail?.reason ?? 'refused')));
    }, () => step('securityfailure', 'the display client did not load'));
    return () => {
      gone = true;
      clearTimeout(timer);
      try { rfb?.disconnect(); } catch { /* already gone */ }
      // noVNC leaves its canvas behind on disconnect.
      el.replaceChildren();
    };
  }, [url]);

  return <div ref={(el) => { box.current = el; if (boxRef) boxRef.current = el; }} className={className} style={style} aria-label="the browser's screen" />;
}

/** What ScreenInput needs of a live view (use-live.ts). */
type LiveInput = {
  cmd: (method: string, params?: object) => void;
  metrics: () => Promise<{ w: number; h: number } | null>;
  watched: string | null;
};

/**
 * A control link's hands on a headful browser's display: a layer over the drawn display that takes
 * the person's mouse, wheel and keys and sends them over the CDP link (Input.dispatch*), mapped onto
 * the page (screen.ts pageBox). A press on the browser's bars above the page goes nowhere; a right
 * click is not sent (Chromium's own menu would open over the page, out of a CDP client's reach).
 * The page's height is read again when driving starts, when the shown tab changes, and every 2 s.
 */
export function ScreenInput({ live, boxRef, clipboardPaste, onEscape }: {
  live: LiveInput;
  boxRef: React.MutableRefObject<HTMLDivElement | null>;
  clipboardPaste?: boolean;
  onEscape?: () => void;
}) {
  const layer = useRef<HTMLDivElement | null>(null);
  const pageH = useRef<number | null>(null);
  const liveRef = useRef(live);
  liveRef.current = live;

  useEffect(() => {
    let gone = false;
    const read = () => { void liveRef.current.metrics().then((m) => { if (!gone) pageH.current = m?.h ?? null; }); };
    read();
    const t = setInterval(read, 2000);
    layer.current?.focus();
    return () => { gone = true; clearInterval(t); };
  }, [live.watched]);

  const target = () => {
    const cv = boxRef.current?.querySelector('canvas');
    return cv ? pageBox(cv.getBoundingClientRect(), pageH.current) : null;
  };
  const mouse = (type: 'mousePressed' | 'mouseReleased' | 'mouseMoved') => (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (type !== 'mouseMoved') layer.current?.focus();
    if (e.button === 2 && type !== 'mouseMoved') return;
    const t = target();
    if (!t || (type === 'mousePressed' && !onPage(e, t.box))) return;
    liveRef.current.cmd('Input.dispatchMouseEvent', mouseParams(type, e, t.box, t.viewport));
  };
  const key = (type: 'keyDown' | 'keyUp') => (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') { if (type === 'keyDown') onEscape?.(); return; }
    if (clipboardPaste && isPasteKey(e, { metaAsCtrl: true })) return;
    const p = keyParams(type, e);
    if (!p) return;
    e.preventDefault();
    liveRef.current.cmd('Input.dispatchKeyEvent', p);
  };
  useEffect(() => {
    const el = layer.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const t = target();
      if (t && onPage(e, t.box)) liveRef.current.cmd('Input.dispatchMouseEvent', wheelParams(e, t.box, t.viewport));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div ref={layer} tabIndex={0} aria-label="drive the page" style={{ position: 'absolute', inset: 0, outline: 'none', cursor: 'crosshair' }}
      onMouseDown={mouse('mousePressed')} onMouseUp={mouse('mouseReleased')} onMouseMove={mouse('mouseMoved')}
      onContextMenu={(e) => e.preventDefault()} onKeyDown={key('keyDown')} onKeyUp={key('keyUp')}
      onPaste={(e) => {
        if (!e.isTrusted) return;
        const text = e.clipboardData.getData('text/plain');
        if (text) { e.preventDefault(); liveRef.current.cmd('Input.insertText', { text }); }
      }} />
  );
}
