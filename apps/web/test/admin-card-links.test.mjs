// The admin panel's card links (app/admin/admin-card-links.tsx), mounted in a DOM with a
// fake API: the table, the one-time import of the printed cards, the create form with
// its URL and QR, the per-card scans, and disable behind a confirm.
import { afterEach, expect, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';

// react-dom loads under a DOM, then the globals go back (spawn-sandbox-modal-runtime.test.mjs says why).
const boot = new Window();
const outside = Object.fromEntries(['window', 'document', 'navigator'].map(k => [k, globalThis[k]]));
Object.assign(globalThis, { window: boot, document: boot.document, navigator: boot.navigator });
const { createRoot } = await import('react-dom/client');
Object.assign(globalThis, outside);

const { default: CardLinksView } = await import('../app/admin/admin-card-links.tsx');
const { CM_LINKS } = await import('../lib/cm-links.ts');

const PRINTED_IDS = Object.keys(CM_LINKS);
const row = (id, over = {}) => ({
  id, label: CM_LINKS[id]?.label ?? 'Acme', offer: CM_LINKS[id]?.offer ?? 'Try it.', subject: 'S', body: 'B',
  notes: null, enabled: true, created_by: 'usr_1', created_at: '2026-11-12T10:00:00Z', disabled_at: null,
  scan_count: 0, last_scan_at: null, ...over,
});

const cleanups = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function mount({ rows, confirm = true }) {
  const window = new Window({ url: 'https://platinum.dev/_admin' });
  const prev = Object.fromEntries(['window', 'document', 'navigator', 'IS_REACT_ACT_ENVIRONMENT'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true });
  const calls = [];
  const confirms = [];
  let list = rows;
  const apiFetch = async (path, _token, opts = {}) => {
    calls.push({ path, method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    if (path === '/internal/admin/card-links' && !opts.method) return Response.json({ card_links: list });
    if (path === '/internal/admin/card-links' && opts.method === 'POST') {
      const b = JSON.parse(opts.body);
      const made = row('k7m2qx', { label: b.label, offer: b.offer });
      list = [made, ...list];
      return Response.json({ card_link: made }, { status: 201 });
    }
    if (path === '/internal/admin/card-links/import') {
      const b = JSON.parse(opts.body);
      list = [...list, ...b.links.filter(l => !list.some(r => r.id === l.id)).map(l => row(l.id))];
      return Response.json({ imported: b.links.map(l => l.id), existing: 0 });
    }
    if (path.endsWith('/scans')) {
      return Response.json({ card_link: list[0], scans: [
        { id: 's2', scanned_at: '2026-11-12T14:05:00Z', action: 'book', device: 'iPhone', city: 'Berlin', country: 'DE' },
        { id: 's1', scanned_at: '2026-11-12T14:02:00Z', action: 'open', device: 'iPhone', city: 'Berlin', country: 'DE' },
      ] });
    }
    if (path.endsWith('/disable')) {
      const id = path.split('/')[4];
      list = list.map(r => r.id === id ? { ...r, enabled: false, disabled_at: '2026-11-12T15:00:00Z' } : r);
      return Response.json({ card_link: list.find(r => r.id === id) });
    }
    return new Response('{}', { status: 404 });
  };
  const uiConfirm = async (p) => { confirms.push(p); return confirm; };
  const node = window.document.createElement('div');
  window.document.body.append(node);
  const root = createRoot(node);
  await act(async () => root.render(React.createElement(CardLinksView, { token: 'cookie', apiFetch, uiConfirm })));
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  cleanups.push(async () => {
    await act(async () => root.unmount());
    await window.happyDOM.close();
    Object.assign(globalThis, prev);
  });
  const doc = window.document;
  const button = (label) => [...doc.querySelectorAll('button')].find(b => b.textContent.trim() === label || b.getAttribute('aria-label') === label);
  const click = async (el) => act(async () => { el.click(); await new Promise(r => setTimeout(r, 0)); });
  const type = async (el, value) => act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  return { doc, node, calls, confirms, button, click, type, text: () => node.textContent ?? '' };
}

test('the table shows id, label, URL, scans, last scan and enabled for every card', async () => {
  const f = await mount({ rows: [row('gs9yr6', { scan_count: 3, last_scan_at: '2026-11-12T14:02:00Z' }), row('k7m2qx', { label: 'Jane at Acme', enabled: false })] });
  const heads = [...f.doc.querySelectorAll('thead th')].map(th => th.textContent);
  expect(heads).toEqual(['', 'id', 'label', 'url', 'scans', 'last scan', 'enabled', 'actions']);
  const first = [...f.doc.querySelectorAll('tbody tr')[0].querySelectorAll('td')].map(td => td.textContent);
  expect(first[1]).toBe('gs9yr6printed');
  expect(first[2]).toBe('n8n');
  expect(first[3]).toBe('platinum.dev/cm/gs9yr6');
  expect(first[4]).toBe('3');
  expect(first[5]).not.toBe('—');
  expect(first[6]).toBe('enabled');
  expect(f.text()).toContain('Jane at Acme');
  expect(f.text()).toContain('disabled');
});

test('printed cards missing from the API are imported in one click, with their exact text', async () => {
  const f = await mount({ rows: [row('gs9yr6')] });
  const b = f.button(`import ${PRINTED_IDS.length - 1} printed card(s)`);
  expect(b).toBeTruthy();
  await f.click(b);
  const post = f.calls.find(c => c.path === '/internal/admin/card-links/import');
  expect(post.body.links.length).toBe(PRINTED_IDS.length);
  const { headline: _front, ...printed } = CM_LINKS.tu432t;   // the headline stays on the printed side (lib/cm-api.ts)
  expect(post.body.links.find(l => l.id === 'tu432t')).toEqual({ id: 'tu432t', ...printed });
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  expect([...f.doc.querySelectorAll('button')].some(b => b.textContent.includes('printed card(s)'))).toBe(false);
  expect(f.text()).toContain('imported');
});

test('create sends the card and shows its URL and a QR code', async () => {
  const f = await mount({ rows: [] });
  await f.click(f.button('new card link'));
  const form = f.doc.querySelector('form[aria-label="new card link"]');
  const inputs = [...form.querySelectorAll('input')];
  await f.type(inputs[0], 'Jane at Acme');
  await f.type(inputs[2], 'Run your agent evals on Platinum this week.');
  await act(async () => { form.dispatchEvent(new f.doc.defaultView.Event('submit', { bubbles: true, cancelable: true })); await new Promise(r => setTimeout(r, 0)); });
  const post = f.calls.find(c => c.path === '/internal/admin/card-links' && c.method === 'POST');
  expect(post.body).toEqual({ label: 'Jane at Acme', offer: 'Run your agent evals on Platinum this week.', subject: 'Jane at Acme × Platinum', body: '' });
  expect(f.text()).toContain('https://platinum.dev/cm/k7m2qx');
  const qr = f.doc.querySelector('svg[aria-label="QR code for https://platinum.dev/cm/k7m2qx"]');
  expect(qr).toBeTruthy();
  expect(qr.getAttribute('viewBox')).toBe('0 0 37 37');
});

test('a bad custom id is refused before any request', async () => {
  const f = await mount({ rows: [] });
  await f.click(f.button('new card link'));
  const form = f.doc.querySelector('form[aria-label="new card link"]');
  const inputs = [...form.querySelectorAll('input')];
  await f.type(inputs[0], 'Acme');
  await f.type(inputs[1], 'o0l1ab');
  await f.type(inputs[2], 'Try it.');
  await act(async () => { form.dispatchEvent(new f.doc.defaultView.Event('submit', { bubbles: true, cancelable: true })); });
  expect(f.text()).toContain('a custom id is 6 characters');
  expect(f.calls.some(c => c.method === 'POST')).toBe(false);
});

test('a card\'s scans list time, what happened, device and city', async () => {
  const f = await mount({ rows: [row('k7m2qx', { label: 'Jane at Acme', scan_count: 1 })] });
  await f.click(f.button('scans for k7m2qx'));
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  const scanHeads = [...f.doc.querySelectorAll('tbody table thead th')].map(th => th.textContent);
  expect(scanHeads).toEqual(['time', 'what', 'device', 'city']);
  expect(f.text()).toContain('chose Book a call');
  expect(f.text()).toContain('opened');
  expect(f.text()).toContain('Berlin, DE');
});

test('disable asks first: refused changes nothing, confirmed disables', async () => {
  const no = await mount({ rows: [row('k7m2qx', { label: 'Jane at Acme' })], confirm: false });
  await no.click(no.button('disable'));
  expect(no.confirms.length).toBe(1);
  expect(no.confirms[0].body).toContain('Its page answers 404');
  expect(no.calls.some(c => c.path.endsWith('/disable'))).toBe(false);

  const yes = await mount({ rows: [row('gs9yr6')], confirm: true });
  await yes.click(yes.button('disable'));
  expect(yes.confirms[0].body).toContain('This card is printed, so its page stays up');
  expect(yes.calls.filter(c => c.path === '/internal/admin/card-links/gs9yr6/disable').length).toBe(1);
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  expect(yes.text()).toContain('disabled');
});
