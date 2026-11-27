// The dashboard's password reset, by emailed link. ForgotPassword is cut out of
// app/dashboard/page.tsx (an @ts-nocheck SPA the test cannot import whole) and
// rendered in happy-dom against a stubbed fetch, so what is asserted is what the
// browser sends: the request for a link, and the token + new password the link
// brings back. The API side is proven in apps/api auth.passwordreset.int.test.ts.
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import React, { act, useState } from 'react';
import { Window } from 'happy-dom';
import { Button as UiButton } from '../components/ui/button.tsx';

// react-dom decides at import whether the DOM fires `input` events, so a DOM
// must exist first; imported statically, it never hears the typing.
const boot = new Window();
Object.assign(globalThis, { window: boot, document: boot.document, navigator: boot.navigator });
const { createRoot } = await import('react-dom/client');

const source = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const block = source.slice(source.indexOf("const RESET_RETURN = '/dashboard?reset=1';"), source.indexOf('// ── sidebar ────'));
// The component is plain JS apart from nothing: page.tsx is @ts-nocheck.
const active = [];
afterEach(async () => { for (const c of active.splice(0).reverse()) await c(); });

async function mount(url, reply) {
  const window = new Window({ url });
  const prev = Object.fromEntries(['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const calls = [];
  const fetch = async (path, init) => {
    calls.push({ path, body: JSON.parse(init.body) });
    const { status = 200, json = {} } = reply(path) ?? {};
    return { ok: status < 400, status, json: async () => json };
  };
  const { ForgotPassword } = new Function('h', 'useState', 'UiButton', 'API', 'fetch', 'window',
    block + '; return { ForgotPassword };')(React.createElement, useState, UiButton, '', fetch, window);
  const node = window.document.createElement('div');
  window.document.body.append(node);
  const root = createRoot(node);
  let backs = 0;
  await act(async () => root.render(React.createElement(ForgotPassword, { email: 'jane@example.com', onBack: () => { backs++; } })));
  active.push(async () => { await act(async () => root.unmount()); await window.happyDOM.close(); Object.assign(globalThis, prev); });
  const button = (label) => [...node.querySelectorAll('button')].find(b => b.textContent === label);
  const click = async (label) => act(async () => { button(label).click(); await new Promise(r => setTimeout(r, 0)); });
  const type = async (value) => act(async () => {
    const input = node.querySelector('input');
    // React tracks the value it last rendered; set it through the prototype so
    // the tracker sees a change, then fire what React listens for.
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
    setter.call(input, value);
    input.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  return { text: () => node.textContent, click, type, calls, window, backs: () => backs };
}

test('asking for a link sends the email and where the link should land', async () => {
  const f = await mount('https://platinum.dev/dashboard#login', () => ({ status: 200, json: { status: true } }));
  expect(f.text()).toContain('We send a link to reset your password.');
  await f.click('Send reset link');
  expect(f.calls).toEqual([{ path: '/api/auth/request-password-reset', body: { email: 'jane@example.com', redirectTo: '/dashboard?reset=1' } }]);
  expect(f.text()).toContain('a reset link is on its way');
});

test('the link brings a token: a new password goes with it, and the token leaves the URL', async () => {
  const f = await mount('https://platinum.dev/dashboard?reset=1&token=tok_123', () => ({ status: 200, json: { status: true } }));
  expect(f.text()).toContain('Choose a new password');
  await f.type('new horse battery');
  await f.click('Reset password');
  expect(f.calls).toEqual([{ path: '/api/auth/reset-password', body: { token: 'tok_123', newPassword: 'new horse battery' } }]);
  expect(f.text()).toContain('Password changed');
  expect(f.window.location.search).toBe('');
});

test('an expired or used link says so and offers a new one', async () => {
  const f = await mount('https://platinum.dev/dashboard?reset=1&error=INVALID_TOKEN', () => null);
  expect(f.text()).toContain('expired or was already used');
  expect(f.text()).toContain('Send reset link');
});

test('a token the API refuses falls back to asking for a new link', async () => {
  const f = await mount('https://platinum.dev/dashboard?reset=1&token=tok_old', () => ({ status: 400, json: { code: 'INVALID_TOKEN', message: 'Invalid token' } }));
  await f.type('new horse battery');
  await f.click('Reset password');
  expect(f.text()).toContain('expired or was already used');
  expect(f.text()).toContain('Send reset link');
});

// The reset form is rendered inside Login. Login's own email and password
// fields used to stay on screen above it: two email boxes, one with no button.
// Login now renders the reset screen INSTEAD of the sign-in form, never beside it.
test('the reset screen does not also show the sign-in fields', () => {
  const login = source.slice(source.indexOf('function Login('), source.indexOf('function ForgotPassword('));
  const fork = "mode === 'forgot' ? h(ForgotPassword, { email, onBack: () => setMode('login') }) : h(React.Fragment, null,";
  expect(login).toContain(fork);
  for (const field of ["fld('Email'", "fld('Password'", "h('form', {"]) {
    expect(login.indexOf(field)).toBeGreaterThan(login.indexOf(fork));
  }
});
