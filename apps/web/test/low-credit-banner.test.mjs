// The out-of-credits banner re-reads the balance when a promo is redeemed.
// LowCreditBanner is cut out of app/dashboard/page.tsx (an @ts-nocheck SPA the
// test cannot import whole) and rendered in happy-dom against a stubbed api.
//
// It polls /v1/billing/account every 60 s. A promo redeemed in Billing used to
// leave "New sandboxes are blocked" on screen over the new credit until the
// next poll; redeemPromo now fires BALANCE_CHANGED and the banner reloads.
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import React, { act, useEffect, useState } from 'react';
import { Window } from 'happy-dom';

const boot = new Window();
Object.assign(globalThis, { window: boot, document: boot.document, navigator: boot.navigator });
const { createRoot } = await import('react-dom/client');

const source = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const event = /const BALANCE_CHANGED = '([^']+)';/.exec(source)?.[1];
const start = source.indexOf('function LowCreditBanner(');
const block = source.slice(start, source.indexOf('\nfunction ', start + 1));
const active = [];
afterEach(async () => { for (const c of active.splice(0).reverse()) await c(); });

async function mount(replies) {
  const window = new Window({ url: 'https://platinum.dev/dashboard#sandboxes' });
  const prev = Object.fromEntries(['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  let calls = 0;
  const api = { get: async () => replies[Math.min(calls++, replies.length - 1)] };
  const { LowCreditBanner } = new Function('h', 'useState', 'useEffect', 'window', 'BALANCE_CHANGED', 'fmtUsd', 'parseTsMs', 'fmtMinutes',
    block + '; return { LowCreditBanner };')(
    React.createElement, useState, useEffect, window, event,
    (n) => Number(n).toFixed(2), (v) => (v ? Date.parse(v) : NaN), (m) => `${m} minutes`);
  const node = window.document.createElement('div');
  window.document.body.append(node);
  const root = createRoot(node);
  await act(async () => {
    root.render(React.createElement(LowCreditBanner, { api, authedAt: 1, onGoBilling: () => {}, canManage: true }));
    await new Promise(r => setTimeout(r, 0));
  });
  active.push(async () => { await act(async () => root.unmount()); await window.happyDOM.close(); Object.assign(globalThis, prev); });
  return { text: () => node.textContent, calls: () => calls, window };
}

test('the event name is declared once and fired by the promo redeem', () => {
  expect(event).toBeTruthy();
  const redeem = source.slice(source.indexOf('const redeemPromo = async'), source.indexOf('const redeemPromo = async') + 1200);
  expect(redeem).toContain('window.dispatchEvent(new Event(BALANCE_CHANGED))');
});

test('a redeemed promo clears the banner without waiting for the poll', async () => {
  const b = await mount([{ enforced: true, balance_usd: 0 }, { enforced: true, balance_usd: 2 }]);
  expect(b.text()).toContain('Add credits to start.');
  await act(async () => { b.window.dispatchEvent(new b.window.Event(event)); await new Promise(r => setTimeout(r, 0)); });
  expect(b.calls()).toBe(2);
  expect(b.text()).toBe('');
});
