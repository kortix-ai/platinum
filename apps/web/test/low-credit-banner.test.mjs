// The banner above every tab: out of credits, low credits, and a new org's first
// step. LowCreditBanner and the verify helpers it uses are cut out of
// app/dashboard/page.tsx (an @ts-nocheck SPA the test cannot import whole) and
// rendered in happy-dom against a stubbed api.
//
// It polls /v1/billing/account every 60 s. A promo redeemed in Billing used to
// leave "New sandboxes are blocked" on screen over the new credit until the
// next poll; redeemPromo now fires BALANCE_CHANGED and the banner reloads.
//
// A new org at $0 whose owner has not verified, while verifying still grants
// credit, used to read "Add credits to start." on every tab: the free credit was
// promised only on Billing, and prod sign-ups left at $0 (2026-11-08).
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import React, { act, useEffect, useState } from 'react';
import { Window } from 'happy-dom';

const boot = new Window();
Object.assign(globalThis, { window: boot, document: boot.document, navigator: boot.navigator });
const { createRoot } = await import('react-dom/client');
// The banner draws the shared Alert and Button (components/ui); hand the real ones to the cut-out code.
const { Alert: UiAlert } = await import('../components/ui/feedback.tsx');
const { Button: UiButton } = await import('../components/ui/button.tsx');

const source = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const event = /const BALANCE_CHANGED = '([^']+)';/.exec(source)?.[1];
const cut = (name) => {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found in page.tsx`);
  return source.slice(start, source.indexOf('\nfunction ', start + 1));
};
const block = ['verifyPitchUsd', 'useVerificationMail', 'verifyMailButton', 'LowCreditBanner'].map(cut).join('\n');
const active = [];
afterEach(async () => { for (const c of active.splice(0).reverse()) await c(); });

const unverified = { user: { email: 'ada@example.com', emailVerified: false } };
const verified = { user: { email: 'ada@example.com', emailVerified: true } };
const settle = () => new Promise(r => setTimeout(r, 0));

async function mount(replies, { me, onBilling = false, emailEnabled = true } = {}) {
  const window = new Window({ url: 'https://platinum.dev/dashboard#sandboxes' });
  const prev = Object.fromEntries(['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  let calls = 0;
  let configReads = 0;
  const posts = [];
  const api = {
    get: async (path) => {
      if (path === '/v1/auth/config') { configReads++; return { emailEnabled }; }
      return replies[Math.min(calls++, replies.length - 1)];
    },
  };
  const fetchStub = async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({}) }; };
  const toast = { success: () => {}, error: () => {} };
  const { LowCreditBanner } = new Function('h', 'useState', 'useEffect', 'window', 'BALANCE_CHANGED', 'fmtUsd', 'parseTsMs', 'fmtMinutes',
    'toast', 'API', 'verifyReturnUrl', 'VERIFY_COOLDOWN_MS', 'fetch', 'UiAlert', 'UiButton',
    block + '; return { LowCreditBanner };')(
    React.createElement, useState, useEffect, window, event,
    (n) => Number(n).toFixed(2), (v) => (v ? Date.parse(v) : NaN), (m) => `${m} minutes`,
    toast, '', (tab = 'billing') => `https://platinum.dev/dashboard?verified=1&tab=${tab}`, 30_000, fetchStub, UiAlert, UiButton);
  const node = window.document.createElement('div');
  window.document.body.append(node);
  const root = createRoot(node);
  await act(async () => {
    root.render(React.createElement(LowCreditBanner, { api, authedAt: 1, onGoBilling: () => {}, canManage: true, me, onBilling }));
    await settle();
  });
  active.push(async () => { await act(async () => root.unmount()); await window.happyDOM.close(); Object.assign(globalThis, prev); });
  return { node, text: () => node.textContent, calls: () => calls, configReads: () => configReads, posts, window };
}

const freshOwed = { enforced: true, balance_usd: 0, trial_on_verify_usd: 5 };

test('the event name is declared once and fired by the promo redeem', () => {
  expect(event).toBeTruthy();
  const redeem = source.slice(source.indexOf('const redeemPromo = async'), source.indexOf('const redeemPromo = async') + 1200);
  expect(redeem).toContain('window.dispatchEvent(new Event(BALANCE_CHANGED))');
});

test('a redeemed promo clears the banner without waiting for the poll', async () => {
  const b = await mount([{ enforced: true, balance_usd: 0 }, { enforced: true, balance_usd: 2 }]);
  expect(b.text()).toContain('Add credits to start.');
  await act(async () => { b.window.dispatchEvent(new b.window.Event(event)); await settle(); });
  expect(b.calls()).toBe(2);
  expect(b.text()).toBe('');
});

test('an unverified new user is offered the credit for verifying, not a purchase', async () => {
  const b = await mount([freshOwed], { me: unverified });
  expect(b.text()).toContain('Verify your email to get $5 of free credit.');
  expect(b.text()).toContain('ada@example.com');
  expect(b.text()).toContain('Send verification email');
  expect(b.text()).not.toContain('Add credits');
});

test('the button mails a link that lands back on Sandboxes, then cools down', async () => {
  const b = await mount([freshOwed], { me: unverified });
  const button = [...b.node.querySelectorAll('button')].find(x => x.textContent === 'Send verification email');
  await act(async () => { button.click(); await settle(); });
  expect(b.posts).toEqual([{ url: '/api/auth/send-verification-email',
    body: { email: 'ada@example.com', callbackURL: 'https://platinum.dev/dashboard?verified=1&tab=sandboxes' } }]);
  expect(b.text()).toContain('Sent, resend in 30s');
});

test('on the Billing tabs the banner steps aside for the strip there', async () => {
  const b = await mount([freshOwed], { me: unverified, onBilling: true });
  expect(b.text()).toBe('');
});

test('a verified owner whose org predates the trial is not promised it', async () => {
  const b = await mount([freshOwed], { me: verified });
  expect(b.text()).toContain('Add credits to start.');
  expect(b.text()).not.toContain('free credit');
  expect(b.configReads()).toBe(0);
});

test('no trial configured: the first step stays "Add credits to start."', async () => {
  const b = await mount([{ enforced: true, balance_usd: 0, trial_on_verify_usd: 0 }], { me: unverified });
  expect(b.text()).toContain('Add credits to start.');
});

test('a deployment that cannot send mail never offers the button', async () => {
  const b = await mount([freshOwed], { me: unverified, emailEnabled: false });
  expect(b.text()).toContain('Add credits to start.');
  expect(b.text()).not.toContain('Send verification email');
});

test('one send-verification flow: Billing and the banner share it', () => {
  expect(source.split("'/api/auth/send-verification-email'").length - 1).toBe(1);
  expect(cut('BillingBanners')).toContain('useVerificationMail({ api, me })');
});
