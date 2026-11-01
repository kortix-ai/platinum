import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import React, { act, useCallback, useEffect, useRef, useState } from 'react';
import { Window } from 'happy-dom';

// react-dom decides at import whether the DOM fires `input` events, and that
// answer holds for every later test file in this bun process. So it loads under
// a DOM, then the globals go back: imported statically, before any DOM, it left
// forgot-password's typing unheard whenever CI ran this file first (web-unit
// red on main, 2026-10-31; test/react-dom-import-order.test.mjs).
const boot = new Window();
const outside = Object.fromEntries(['window', 'document', 'navigator'].map(k => [k, globalThis[k]]));
Object.assign(globalThis, { window: boot, document: boot.document, navigator: boot.navigator });
const { createRoot } = await import('react-dom/client');
Object.assign(globalThis, outside);

const source = readFileSync(new URL('../app/admin/admin-app.tsx', import.meta.url), 'utf8');
const hooks = source.slice(source.indexOf('const useInterval ='), source.indexOf('// ── shared pager'));
const paging = source.slice(source.indexOf('const EMPTY_PAGE ='), source.indexOf('// ── helpers'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const active = [];

function rig(apiJSON) {
  const window = new Window();
  const previous = Object.fromEntries(['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  let hidden = false;
  Object.defineProperty(window.document, 'hidden', { get: () => hidden, configurable: true });
  const { useFetch, usePaginated } = new Function('useCallback', 'useEffect', 'useRef', 'useState', 'apiJSON', 'window', 'document',
    hooks + paging + '; return { useFetch, usePaginated };')(
    useCallback, useEffect, useRef, useState, apiJSON, window, window.document);
  const node = window.document.createElement('div');
  window.document.body.append(node);
  const root = createRoot(node);
  let latest;
  function View({ path = '/items', offset = 0, poll = 0, paginated = false }) {
    latest = paginated ? usePaginated(path, 'session', { limit: 25, offset }, poll) : useFetch(path, 'session', poll);
    return React.createElement('output', null, latest.loading ? 'loading' : JSON.stringify(latest.data));
  }
  const render = async props => act(async () => root.render(React.createElement(View, props)));
  const flush = async ms => act(async () => { await delay(ms); });
  const visibility = async value => act(async () => {
    hidden = value;
    window.document.dispatchEvent(new window.Event('visibilitychange'));
    await delay(1);
  });
  active.push(async () => {
    await act(async () => root.unmount());
    await window.happyDOM.close();
    Object.assign(globalThis, previous);
  });
  return { render, flush, visibility, latest: () => latest, text: () => node.textContent };
}

afterEach(async () => { for (const cleanup of active.splice(0).reverse()) await cleanup(); });

test('a delayed old page cannot replace a newer page, even after refresh or disabling the request', async () => {
  const pending = [];
  const r = rig(path => new Promise(resolve => pending.push({ path, resolve })));
  await r.render({ paginated: true, offset: 0 });
  await r.render({ paginated: true, offset: 25 });
  expect(r.latest().loading).toBe(true);
  expect(r.latest().data.rows).toEqual([]);
  await act(async () => pending[1].resolve({ rows: [{ id: 'page-two' }], total: 26, has_more: false }));
  await act(async () => pending[0].resolve({ rows: [{ id: 'old-page' }], total: 26, has_more: true }));
  expect(r.latest().data.rows[0].id).toBe('page-two');
  expect(pending[1].path).toContain('offset=25');
  await act(async () => { void r.latest().reload(); });
  expect(r.latest().data.rows[0].id).toBe('page-two');
  await r.render({ path: null });
  await act(async () => pending[2].resolve({ rows: [{ id: 'late-refresh' }] }));
  expect(r.latest().data).toBe(null);
  expect(r.latest().loading).toBe(false);
});

test('hidden tabs stop polling and visible tabs refresh without overlapping slow polls', async () => {
  let calls = 0, inflight = 0, maxInflight = 0;
  const r = rig(async () => {
    calls++; inflight++; maxInflight = Math.max(maxInflight, inflight);
    await delay(25); inflight--;
    return { count: calls };
  });
  await r.render({ poll: 10 });
  await r.visibility(true);
  await r.flush(32);
  const before = calls;
  await r.flush(100);
  expect(calls).toBe(before);
  await r.visibility(false);
  expect(calls).toBe(before + 1);
  await r.flush(32);
  await r.flush(90);
  expect(maxInflight).toBe(1);
  await r.render({ path: null, poll: 10 });
  const disabled = calls;
  await r.flush(100);
  expect(calls).toBe(disabled);
});
