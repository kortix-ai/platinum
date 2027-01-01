// The whole dashboard page in happy-dom against a stubbed API, so a test reads what a signed-in person sees. page.tsx
// is one module (an @ts-nocheck SPA): a view inside it cannot be mounted alone.
import React, { act } from 'react';
import { Window } from 'happy-dom';

const GLOBALS = ['window', 'document', 'navigator', 'location', 'localStorage', 'sessionStorage', 'history', 'fetch', 'HTMLElement',
  'Element', 'Node', 'Event', 'CustomEvent', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'getComputedStyle', 'requestAnimationFrame',
  'cancelAnimationFrame', 'matchMedia', 'SVGElement', 'DOMRect', 'IS_REACT_ACT_ENVIRONMENT'];

/** GET /v1/auth/me for an owner of one org. */
export const meOf = (features = {}) => ({
  user: { id: 'u_1', email: 'ada@example.com', name: 'Ada' }, activeOrgId: 'org_1', orgRole: 'owner',
  orgs: [{ id: 'org_1', name: 'Acme', role: 'owner' }], features,
});

/** `routes`: path (no query) -> JSON, or a function of the URL. Anything else answers 404. `load`: another page to mount. */
export async function mountDashboard(hash, routes, load = () => import('../app/dashboard/page.tsx')) {
  const window = new Window({ url: `https://platinum.dev/dashboard#${hash}`, width: 1440, height: 900 });
  const had = new Map(GLOBALS.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const set = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  for (const k of GLOBALS) if (k in window) set(k, typeof window[k] === 'function' && /^[a-z]/.test(k) ? window[k].bind(window) : window[k]);
  set('window', window); set('IS_REACT_ACT_ENVIRONMENT', true);
  const calls = [];
  const fetch = async (input) => {
    const url = new URL(String(input?.url ?? input), 'https://platinum.dev');
    calls.push(url.pathname + url.search);
    const r = routes[url.pathname];
    const body = typeof r === 'function' ? r(url) : r;
    return new Response(JSON.stringify(body ?? { error: 'not stubbed' }), { status: body === undefined ? 404 : 200, headers: { 'content-type': 'application/json' } });
  };
  set('fetch', fetch); window.fetch = fetch;
  const { createRoot } = await import('react-dom/client');
  const { default: Page } = await load();
  const node = window.document.createElement('div');
  window.document.body.append(node);
  const root = createRoot(node);
  const settle = (ms = 60) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
  await act(async () => root.render(React.createElement(Page)));
  await settle();
  return {
    window, node, calls, settle, text: () => node.textContent ?? '',
    close: async () => {
      await act(async () => root.unmount());
      await window.happyDOM.close();
      for (const [k, d] of had) if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k];
    },
  };
}
