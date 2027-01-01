// Mounts a piece of the Apps pages in a DOM against an API whose answers the test gives, so that answers can arrive
// late or out of order. Not a test file: apps-pages.test.tsx uses it.
import assert from 'node:assert/strict';
import { act, type ReactNode } from 'react';
import { Window } from 'happy-dom';
import { AppsProvider } from '../app/dashboard/_apps/parts';

// react-dom loads under a DOM, then the globals go back (react-dom-import-order.test.mjs says why).
const g = globalThis as any;
/** What the components' library reads off the global scope, taken from the window. */
const DOM = ['Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'ShadowRoot', 'Event', 'KeyboardEvent', 'MouseEvent', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'];
const NAMES = ['window', 'document', 'navigator', 'IS_REACT_ACT_ENVIRONMENT', 'setTimeout', ...DOM];
const saved = () => Object.fromEntries(NAMES.map((k) => [k, g[k]]));
const boot = new Window() as any, outside = saved();
Object.assign(g, { window: boot, document: boot.document, navigator: boot.navigator });
const { createRoot } = await import('react-dom/client');
Object.assign(g, outside);

/** A request the test answers when it wants to. */
export function held<T = any>() {
  let yes!: (v: T) => void, no!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { yes = a; no = b; });
  return { promise, answer: (v: T) => act(async () => yes(v)), fail: (e: unknown) => act(async () => no(e)) };
}

export type Page = {
  node: any; toasts: string[]; text: () => string;
  /** The waits of 15 s and more it asked for, run by hand; `ms` is how long each was. */
  polls: Array<(() => void) & { ms: number }>;
  button: (label: RegExp) => any; press: (label: RegExp) => Promise<void>;
  /** A field by its aria-label or the label beside it. */
  field: (label: string) => any; type: (label: string, value: string) => Promise<void>;
  /** Shows something else in its place, as the address does. */
  show: (element: ReactNode) => Promise<void>; settle: () => Promise<void>;
};

export async function mount(api: any, element: ReactNode, run: (page: Page) => Promise<void>): Promise<void> {
  const before = saved(), window = new Window({ url: 'https://platinum.dev/dashboard' }) as any, later = g.setTimeout;
  const polls: Page['polls'] = [], toasts: string[] = [];
  Object.assign(g, {
    ...Object.fromEntries(DOM.map((k) => [k, /^[a-z]/.test(k) ? window[k].bind(window) : window[k]])),
    window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true,
    setTimeout: (fn: () => void, ms?: number, ...a: any[]) => (ms && ms >= 15_000 ? polls.push(Object.assign(() => fn(), { ms })) : later(fn, ms, ...a)),
  });
  const node = window.document.createElement('div');
  window.document.body.append(node);
  const root = createRoot(node);
  const ui = { confirm: async (o: any) => { await o.action?.(); return true; }, toast: { success: (m: string) => toasts.push(m), info: (m: string) => toasts.push(m), error: (m: string) => toasts.push(`error: ${m}`) }, fmtDate: String, SearchInput: null };
  const button = (label: RegExp) => {
    const b = [...node.querySelectorAll('button')].find((x: any) => label.test(x.getAttribute('aria-label') || x.textContent));
    assert.ok(b, `no button ${label}`);
    return b as any;
  };
  const field = (label: string) => {
    const by = [...node.querySelectorAll('label')].find((l: any) => l.textContent.startsWith(label))?.getAttribute('for');
    const f = node.querySelector(`:is(input, textarea)[aria-label="${label}"]`) ?? (by && [...node.querySelectorAll('input, textarea')].find((x: any) => x.id === by));
    assert.ok(f, `no field ${label}`);
    return f as any;
  };
  const show = (e: ReactNode) => act(async () => root.render(<AppsProvider value={{ api, ui }}>{e}</AppsProvider>));
  try {
    await show(element);
    await run({
      node, polls, toasts, button, text: () => node.textContent,
      press: async (label) => { const b = button(label); await act(async () => b.click()); },
      field, show, settle: () => act(async () => { await new Promise((r) => later(r, 5)); }),
      type: async (label, value) => {
        const input = field(label);
        await act(async () => {
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
          input.dispatchEvent(new window.Event('input', { bubbles: true }));
        });
      },
    });
  } finally {
    await act(async () => root.unmount());
    Object.assign(g, before);
    await window.happyDOM.close();
  }
}
