// /contact (app/contact): book a 20-min call (the owner's Cal.com page, utm_source=site), email us, or send a note.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const page = readFileSync(resolve(import.meta.dirname, '../app/contact/page.tsx'), 'utf8');
const form = readFileSync(resolve(import.meta.dirname, '../app/contact/contact-form.tsx'), 'utf8');
const css = readFileSync(resolve(import.meta.dirname, '../app/contact/contact.css'), 'utf8');

test('the booking link is built on the server from the shared helper, tagged as the site', () => {
  assert.doesNotMatch(page, /^'use client'/m, 'server component: CM_BOOKING_URL (server env) applies');
  assert.match(page, /bookingUrl\(\{ utm_source: 'site', utm_content: 'contact' \}\)/);
  assert.match(page, /Book a 20-min call/);
});

test('email is always a choice, and is the primary one when no booking page is set', () => {
  assert.match(page, /mailto:\$\{CM_EMAIL\}/);
  assert.match(page, /className=\{booking \? 'pt-cm-act' : 'pt-cm-act primary'\}/);
});

test('the inquiry form still posts to /v1/contact with the same fields', () => {
  assert.match(form, /^'use client'/m);
  assert.match(form, /fetch\('\/v1\/contact'/);
  for (const k of ['name: fullName(', 'company: form.company', 'email: form.email', 'provider: form.provider', 'message: form.message']) {
    assert.ok(form.includes(k), k);
  }
  assert.match(form, /type="email" required/);
});

test('square, on the site tokens (no radius, no hardcoded colours)', () => {
  assert.doesNotMatch(css, /border-radius:\s*[1-9]/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,6}\b/i);
});
