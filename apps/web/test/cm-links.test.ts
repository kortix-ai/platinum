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

test('the page is noindex, names the offer, self-serve first, reply only as a link', () => {
  assert.match(page, /robots: \{ index: false, follow: false \}/);
  assert.match(page, /This link is unique to your card: we record that it was opened, nothing else\./);
  assert.match(page, /\{link\.offer\}/);
  assert.match(page, /\{link\.headline \?\? link\.offer\}/);                       // the card's own headline
  assert.match(page, /href=\{mailto\}>\s*<b>Email us<\/b>/);                          // email is always a choice
  assert.match(page, /\{booking \? \(\s*<a className="pt-cm-choice" href=\{booking\}>/);  // a call only with a booking link
  assert.match(page, /href=\{`\/dashboard\?ref=cm_\$\{id\}`\}>Or start on your own →</);
  assert.match(client, /track\('qr_scan', \{ id \}\)/);
});

test('nothing opens the mail app on its own: no navigation in the client, mailto only as an href', () => {
  for (const src of [page, client]) {
    assert.doesNotMatch(src, /location\.(href|assign|replace)|window\.open|setTimeout|router\.push/);
  }
  assert.doesNotMatch(client, /mailto/);
  assert.equal(page.match(/mailto/g)?.length, 2, 'cmMailto(link) once, href={mailto} once');
});

test('every offer is one line in the reader\'s voice', () => {
  for (const l of Object.values(CM_LINKS)) {
    assert.ok(l.offer.length > 10 && l.offer.length < 90 && l.offer.endsWith('.'), l.offer);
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
