// The full-size view's first two reads, started as the page arrives, not after the dashboard's code has
// loaded, the session probe, the first render and the view's own mount: the browser (GET /v1/browsers/:id)
// and its drive live link (POST /v1/browsers/:id/live-url) go out together, at once, when the page's
// address is the view's (?browser=<id>#browsers, browser-view.ts viewHref). On Dev, 12-05, the view
// asked for the link ~580 ms into the page: ~290 ms of the page's code loading, the session probe, the
// first render, and ~200 ms of GET before it.
//
// Two starts: PRIME_SCRIPT, inline in the dashboard's HTML (app/dashboard/layout.tsx), runs while the
// page's code is still loading and leaves its two reads on window[PRIME_GLOBAL]; as the code loads
// (BrowserView.tsx), primeFromLocation moves them here and off the window, or starts them itself when the
// script did not run (a page the dashboard reached without loading it).
//
// The view takes each once (takePrimed). A read that failed is made again the usual way by the caller:
// before a sign-in, say, both answer 401. The link is a credential: it is held only in memory (on the
// window for the moment the page's code loads, then here) until the view takes it, dropped after
// PRIME_TTL_MS, never rendered, stored or logged.

import { BROWSER_ID, viewIdFromSearch } from './browser-view';

/** The dashboard's own viewer's live link: a drive link (apps/api liveScope.ts), 15 minutes. */
export const DRIVE_LINK = { mode: 'drive', ttl_seconds: 900 } as const;
/** A primed read not taken by then is dropped: the link has most of its time left, but nobody asked. */
export const PRIME_TTL_MS = 60_000;

/** A same-origin JSON call with the session's cookie: resolves with the body, rejects on any refusal. */
export type Call = (path: string, init?: { method?: 'GET' | 'POST'; body?: unknown }) => Promise<any>;
export type PrimedRead = 'browser' | 'link';

type Primed = { id: string; at: number; browser: Promise<any> | null; link: Promise<any> | null };
let primed: Primed | null = null;

// A primed read nobody takes must not surface as an unhandled rejection; the caller still sees it fail.
const kept = <T>(p: Promise<T>): Promise<T> => { p.catch(() => {}); return p; };

/** Starts both reads for browser `id`, replacing any earlier ones. */
export function primeView(id: string, call: Call, now = Date.now()): void {
  primed = {
    id, at: now,
    browser: kept(call(`/v1/browsers/${id}`)),
    link: kept(call(`/v1/browsers/${id}/live-url`, { method: 'POST', body: DRIVE_LINK })),
  };
}

/** The primed read of browser `id`, once; null when none was started for it, it was taken, or it is older
 *  than PRIME_TTL_MS. */
export function takePrimed(id: string, what: PrimedRead, now = Date.now()): Promise<any> | null {
  if (!primed) return null;
  if (now - primed.at > PRIME_TTL_MS) { primed = null; return null; }
  if (primed.id !== id) return null;
  const p = primed[what];
  primed[what] = null;
  if (!primed.browser && !primed.link) primed = null;
  return p;
}

/** Where PRIME_SCRIPT leaves its reads for primeFromLocation. */
export const PRIME_GLOBAL = '__ptViewPrime';

/** The inline script (app/dashboard/layout.tsx): primeView's two reads, in plain ES5 that runs while the
 *  page's code loads, for the view's address only (the same id rule and hash as viewIdFromSearch). */
export const PRIME_SCRIPT = '(function(){try{'
  + "var q=new URLSearchParams(location.search).get('browser');"
  + `if(!q||!${BROWSER_ID.toString()}.test(q)||location.hash!=='#browsers')return;`
  + "var j=function(p,i){return fetch(p,Object.assign({credentials:'include'},i||{})).then(function(r){if(!r.ok)throw Object.assign(new Error('HTTP '+r.status),{status:r.status});return r.json()})};"
  + 'var k=function(x){x.catch(function(){});return x};'
  + `window.${PRIME_GLOBAL}={id:q,at:Date.now(),browser:k(j('/v1/browsers/'+q)),`
  + `link:k(j('/v1/browsers/'+q+'/live-url',{method:'POST',headers:{'content-type':'application/json'},body:${JSON.stringify(JSON.stringify(DRIVE_LINK))}}))}`
  + '}catch(e){}})();';

/** As the dashboard's code loads: an address that opens the full-size view (?browser=<id>#browsers) has its
 *  reads primed, the inline script's when it started them for this browser (taken off the window), else
 *  started now. Returns the browser id primed, or null. */
export function primeFromLocation(loc: { search: string; hash: string }, call: Call, now = Date.now(), g: any = globalThis): string | null {
  const early = g?.[PRIME_GLOBAL];
  if (early !== undefined) { try { delete g[PRIME_GLOBAL]; } catch { g[PRIME_GLOBAL] = undefined; } }
  const id = viewIdFromSearch(loc.search);
  if (!id || loc.hash !== '#browsers') return null;
  if (early && early.id === id && typeof early.at === 'number' && now - early.at <= PRIME_TTL_MS && early.browser && early.link) {
    primed = { id, at: early.at, browser: kept(early.browser), link: kept(early.link) };
    return id;
  }
  primeView(id, call, now);
  return id;
}

/** `Call` over fetch, as the dashboard's own client sends it (same origin, the session's cookie). A refusal
 *  rejects with its status, like that client's errors. */
export const fetchCall = (f: typeof fetch): Call => async (path, init = {}) => {
  const r = await f(path, {
    method: init.method ?? 'GET', credentials: 'include',
    ...(init.body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) } : {}),
  });
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
  return r.json();
};

/** Tests: start clean. */
export const _resetPrimed = () => { primed = null; };
