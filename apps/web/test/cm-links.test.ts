// platinum.dev/cm/<id>: the QR on a mailed card (lib/cm-links.ts, app/cm/[id]).
// A known id opens a drafted email and counts the scan; anything else is the 404.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CM_EMAIL, CM_ID_RE, CM_LINKS, cmBookingUrl, cmLink, cmMailto, ensureAnalyticsQueue } from '../lib/cm-links';

const page = readFileSync(resolve(import.meta.dirname, '../app/cm/[id]/page.tsx'), 'utf8');
const client = readFileSync(resolve(import.meta.dirname, '../app/cm/[id]/cm-client.tsx'), 'utf8');

test('a known id gives its drafted email, subject and body encoded', () => {
  const [id, link] = Object.entries(CM_LINKS)[0];
  const m = cmMailto(cmLink(id)!);
  const u = new URL(m);
  assert.equal(u.protocol, 'mailto:');
  assert.equal(u.pathname, CM_EMAIL);
  assert.equal(u.searchParams.get('subject'), link.subject);
  assert.equal(u.searchParams.get('body'), link.body);
  assert.ok(!m.includes(' '), 'spaces are percent-encoded');
});

test('unknown or malformed ids are not links (the page answers 404)', () => {
  for (const bad of ['zzzzzz', 'ABCDEF', 'abc', 'abcdefg', '../etc', 'o0l1ab', '__proto__', 'constructor']) {
    assert.equal(cmLink(bad), null, bad);
  }
  assert.match(page, /if \(!link\) notFound\(\);/);
});

test('ids are 6 unambiguous characters and unique', () => {
  const ids = Object.keys(CM_LINKS);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) {
    assert.match(id, CM_ID_RE);
    assert.doesNotMatch(id, /[01lo]/);
  }
});

test('no personal data in the map: no email addresses, the subject names the company only', () => {
  for (const l of Object.values(CM_LINKS)) {
    assert.doesNotMatch(JSON.stringify(l), /@/);
    assert.equal(l.subject, `${l.label} × Platinum`);
  }
});

test('the page is noindex, opens on the card\'s headline, offers call or email, the quickstart under them, then the dashboard', () => {
  assert.match(page, /robots: \{ index: false, follow: false \}/);
  assert.match(page, /<a href="\/privacy" className="hit-area-y-3 hit-area-x-2">Privacy<\/a>/);  // owner: a Privacy link, no notice sentence
  assert.match(page, /by <a href="https:\/\/kortix\.com" target="_blank" rel="noopener noreferrer"/);  // "by Kortix" links to kortix.com
  assert.match(page, /\{facts\(link\.offer\)\}/);                                     // the page line, key facts in white
  assert.match(page, /\(link\.headline \?\? link\.offer\)\.split/);                 // the card's own headline, a line per sentence
  assert.match(page, /href=\{mailto\}>\s*<span className="pt-cm-act-t">Email us /);              // email is always a choice
  assert.match(page, /\{booking \? \(\s*<a data-cm-choice="book" className="pt-cm-act primary" href=\{booking\}>/);  // call only with a booking link
  assert.doesNotMatch(page, /LandingAside|RightPane/);                                     // owner: one quiet column, nothing distracting
  assert.match(page, /<InstallCode html=\{codeHtml\} \/>/);                                 // the homepage's own quickstart block
  assert.doesNotMatch(page, /href="#start"/);                                               // owner: no separate button for the quickstart
  assert.match(page, /<p className="pt-label pt-cm-or">Or start on your own<\/p>\s*<div className="pt-frame">/);
  assert.match(page, /href=\{`\/dashboard\?ref=cm_\$\{id\}`\}>Open the dashboard →</);
  assert.match(client, /track\('qr_scan', \{ id \}\)/);
});

test('nothing opens the mail app on its own: no navigation in the client, mailto only as an href', () => {
  for (const src of [page, client]) {
    assert.doesNotMatch(src, /location\.(href|assign|replace)|window\.open|setTimeout|router\.push/);
  }
  assert.doesNotMatch(client, /mailto/);
  assert.equal(page.match(/mailto/g)?.length, 2, 'cmMailto(link) once, href={mailto} once');
});

test('every page line is short and in the reader\'s voice', () => {
  for (const l of Object.values(CM_LINKS)) {
    assert.ok(l.offer.length > 10 && l.offer.length <= 160 && l.offer.endsWith('.'), l.offer);
    assert.doesNotMatch(l.offer, /\bour\b|^Let's/, l.offer);
  }
});

test('the scan event is queued even before <Analytics /> has loaded', () => {
  const w: { va?: (...p: unknown[]) => void; vaq?: unknown[][] } = {};
  ensureAnalyticsQueue(w);
  w.va!('event', { name: 'qr_scan', data: { id: 'gs9yr6' } });
  assert.deepEqual(w.vaq, [['event', { name: 'qr_scan', data: { id: 'gs9yr6' } }]]);
  const mine = () => {};
  const loaded = { va: mine };
  ensureAnalyticsQueue(loaded);
  assert.equal(loaded.va, mine, 'an existing queue is left alone');
  assert.match(client, /ensureAnalyticsQueue\(window[^)]*\);\s*track\('qr_scan'/);
});

test('the booking link is https only, tagged with the card id; unset means email alone', () => {
  assert.equal(cmBookingUrl('gs9yr6', ''), null);
  assert.ok(cmBookingUrl('gs9yr6')!.startsWith('https://cal.com/'), 'the copy.md booking link is the default');
  assert.equal(cmBookingUrl('gs9yr6', 'http://cal.com/x'), null);
  const u = new URL(cmBookingUrl('gs9yr6', 'https://cal.com/platinum/intro?month=12')!);
  assert.equal(u.searchParams.get('utm_content'), 'cm_gs9yr6');
  assert.equal(u.searchParams.get('month'), '12');
});

test('every printed card shows its own headline', () => {
  for (const id of ['gs9yr6', 'j5ydse', 'fkhsx2']) assert.ok(CM_LINKS[id].headline, id);
});

test('bookingUrl tags any entry point; cmBookingUrl is the card case of it', async () => {
  const { bookingUrl } = await import('../lib/cm-links');
  const u = new URL(bookingUrl({ utm_source: 'site', utm_content: 'contact' }, 'https://cal.com/x/intro')!);
  assert.equal(u.origin + u.pathname, 'https://cal.com/x/intro');
  assert.equal(u.searchParams.get('utm_source'), 'site');
  assert.equal(u.searchParams.get('utm_content'), 'contact');
  assert.equal(bookingUrl({ a: 'b' }, 'http://cal.com/x'), null, 'https only');
  assert.equal(bookingUrl({ a: 'b' }, ''), null, 'no booking page: no link');
  assert.equal(cmBookingUrl('abcdef', 'https://cal.com/x'), 'https://cal.com/x?utm_source=card&utm_content=cm_abcdef');
});
