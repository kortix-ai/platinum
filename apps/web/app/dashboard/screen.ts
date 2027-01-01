// A headful browser's display stream, as the live view uses it (screen-view.tsx): the pure parts,
// tested in test/screen.test.ts.
//
// A live link of a headful browser opens two sockets with the same token: its CDP link (tabs,
// address bar, the handoff's Platinum.* calls) and its display stream, RFB on SCREEN_PATH, drawn
// by noVNC (public/vendor/novnc-1.6.0). The control plane filters the stream to the link's mode
// (apps/api/src/browsers/rfbScope.ts): a view link's input never reaches the browser, whatever
// this page sends. The page falls back to the CDP screencast whenever the stream cannot be had.

/** The stream's path on the browser's live host (apps/api/src/browsers/image.ts SCREEN_PATH). */
export const SCREEN_PATH = '/.pt/screen';

/** The vendored noVNC's entry, loaded at runtime as a native ES module (no bundler in between). */
export const NOVNC_RFB = '/vendor/novnc-1.6.0/core/rfb.js';

/** What noVNC is told: shared (a viewer never disconnects another), the subprotocol the guest
 *  echoes, quality 6 and compression 2 (measured on Dev: pixel-exact at rest, 31 ms key to
 *  pixel), scaled to fit, never resizing the remote screen (that would move the fingerprint). */
export const RFB_SETTINGS = { shared: true, wsProtocols: ['binary'], qualityLevel: 6, compressionLevel: 2, scaleViewport: true, resizeSession: false } as const;

/** No greeting within this long: the browser has no stream (an older template), fall back. */
export const SCREEN_CONNECT_TIMEOUT_MS = 15_000;

/** The display stream's URL for a live link's CDP URL: the same host and token, SCREEN_PATH.
 *  Null for anything that is not a wss:// (or, in development, ws://) URL. */
export function screenUrlFrom(cdpUrl: string | null | undefined): string | null {
  if (!cdpUrl) return null;
  let u: URL;
  try { u = new URL(cdpUrl); } catch { return null; }
  if (u.protocol !== 'wss:' && u.protocol !== 'ws:') return null;
  u.pathname = SCREEN_PATH;
  u.hash = '';
  return u.toString();
}

export type ScreenState = 'off' | 'connecting' | 'live' | 'failed' | 'closed';
export type ScreenEvent = 'start' | 'connect' | 'disconnect' | 'securityfailure' | 'timeout';

/**
 * The stream's state after one of noVNC's events. A stream that never connected has failed (the
 * view falls back to the screencast for this browser); one that was live and dropped is closed
 * (the view offers to reconnect, as the screencast does).
 */
export function nextScreenState(prev: ScreenState, ev: ScreenEvent): ScreenState {
  switch (ev) {
    case 'start': return 'connecting';
    case 'connect': return prev === 'connecting' ? 'live' : prev;
    case 'securityfailure': case 'timeout': return prev === 'connecting' ? 'failed' : prev;
    case 'disconnect': return prev === 'live' ? 'closed' : prev === 'connecting' ? 'failed' : prev;
  }
}

/** The display's size: the headful browser's screen (apps/api/src/browsers/image.ts HEADFUL_SCREEN). */
export const DISPLAY = { w: 1920, h: 1080 } as const;

type Box = { left: number; top: number; width: number; height: number };

/**
 * Where the page is in the drawn display, and its viewport, for a control link's input. A control
 * link's display stream carries pixels only (apps/api/src/browsers/rfbScope.ts): the person's mouse
 * and keys go over the CDP link, which Chromium delivers to the page and never to its own UI. The
 * window is maximized and the page fills it under the browser's top bars, so the page is the
 * bottom `pageH` display pixels of the drawn display, full width. Null while the page's height is
 * not known or does not fit. `canvas` is the drawn display's box on the screen.
 */
export function pageBox(canvas: Box, pageH: number | null | undefined): { box: Box; viewport: { w: number; h: number } } | null {
  if (!pageH || pageH <= 0 || pageH > DISPLAY.h || canvas.width <= 0 || canvas.height <= 0) return null;
  const top = canvas.top + canvas.height * (DISPLAY.h - pageH) / DISPLAY.h;
  return { box: { left: canvas.left, top, width: canvas.width, height: canvas.height * pageH / DISPLAY.h }, viewport: { w: DISPLAY.w, h: pageH } };
}

/** Whether a point on the screen is on the page (not on the browser's bars above it). */
export const onPage = (p: { clientX: number; clientY: number }, b: Box) =>
  p.clientX >= b.left && p.clientX < b.left + b.width && p.clientY >= b.top && p.clientY < b.top + b.height;

/** The display stream is drawn while it is wanted, there is a URL, and it has not failed. */
export const showScreen = (url: string | null, state: ScreenState) => !!url && state !== 'failed';
