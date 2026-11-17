// Card links (admin-made QR cards): the API read with its printed fallback, the scan
// record the page sends, the booking link, and the admin panel's URL, QR and import.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CM_LINKS, cmBookingUrl } from '../lib/cm-links';
import { fetchCardLink, resolveCmLink } from '../lib/cm-api';
import { recordScan, scanRecord } from '../lib/cm-scan';
import { cardLinkUrl, isPrinted, missingPrinted, printedImport, qrCode, qrSvgFile } from '../lib/card-links-admin';

const here = import.meta.dirname;
const admin = readFileSync(resolve(here, '../app/admin/admin-app.tsx'), 'utf8');
const panel = readFileSync(resolve(here, '../app/admin/admin-card-links.tsx'), 'utf8');
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const stub = (r: () => Response) => (async () => r()) as unknown as typeof fetch;

test('the booking link is https only, from config, and carries the card id', () => {
  assert.equal(cmBookingUrl('gs9yr6', ''), null);
  assert.equal(cmBookingUrl('gs9yr6', 'http://calendly.com/x'), null);
  assert.equal(cmBookingUrl('gs9yr6', 'javascript:alert(1)'), null);
  assert.equal(cmBookingUrl('gs9yr6', 'not a url'), null);
  assert.equal(cmBookingUrl('gs9yr6', 'https://calendly.com/pt/intro'), 'https://calendly.com/pt/intro?utm_source=card&utm_content=cm_gs9yr6');
  assert.equal(cmBookingUrl('gs9yr6', 'https://calendly.com/pt/intro?month=2026-12'), 'https://calendly.com/pt/intro?month=2026-12&utm_source=card&utm_content=cm_gs9yr6');
  assert.equal(cmBookingUrl('gs9yr6', 'https://calendly.com/pt/intro?utm_content=x'), 'https://calendly.com/pt/intro?utm_content=x&utm_source=card');
});

test('the API read: a card, none (404), or no answer (anything else)', async () => {
  const card = { label: 'Acme', offer: 'Try it.', subject: 'Acme × Platinum', body: '' };
  assert.deepEqual(await fetchCardLink('k7m2qx', { fetch: stub(() => Response.json({ ...card, extra: 1 })) }), card);
  assert.equal(await fetchCardLink('k7m2qx', { fetch: stub(() => new Response('', { status: 404 })) }), null);
  assert.equal(await fetchCardLink('k7m2qx', { fetch: stub(() => new Response('', { status: 500 })) }), undefined);
  assert.equal(await fetchCardLink('k7m2qx', { fetch: stub(() => Response.json({ label: '' })) }), undefined);
  assert.equal(await fetchCardLink('k7m2qx', { fetch: stub(() => { throw new Error('down'); }) }), undefined);
  // A slow API gives up and the printed card answers.
  const slow = (async (_u: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  })) as unknown as typeof fetch;
  const t0 = Date.now();
  assert.deepEqual(await resolveCmLink('gs9yr6', { fetch: slow, timeoutMs: 50 }), { link: CM_LINKS.gs9yr6, source: 'printed' });
  assert.ok(Date.now() - t0 < 1000);
  // A malformed id never reaches the network.
  let called = 0;
  assert.equal(await resolveCmLink('../x', { fetch: (async () => { called++; return new Response(); }) as unknown as typeof fetch }), null);
  assert.equal(called, 0);
});

test('the scan record is coarse and never throws', async () => {
  assert.deepEqual(scanRecord(IPHONE, 'S%C3%A3o%20Paulo', 'BR'), { device: 'iPhone', city: 'São Paulo', country: 'BR' });
  assert.deepEqual(scanRecord(IPHONE, null, null, 'book'), { device: 'iPhone', city: null, country: null, choice: 'book' });
  const sent: { url: string; body: string }[] = [];
  const ok = (async (url: string, init: RequestInit) => { sent.push({ url, body: String(init.body) }); return new Response('{"recorded":true}', { status: 202 }); }) as unknown as typeof fetch;
  assert.equal(await recordScan('k7m2qx', scanRecord(IPHONE, 'Berlin', 'DE'), 'https://api-dev.platinum.dev', ok), true);
  assert.equal(sent[0].url, 'https://api-dev.platinum.dev/v1/public/card-links/k7m2qx/scan');
  assert.deepEqual(JSON.parse(sent[0].body), { device: 'iPhone', city: 'Berlin', country: 'DE' });
  assert.equal(await recordScan('k7m2qx', scanRecord(IPHONE), 'https://x', stub(() => { throw new Error('down'); })), false);
});

test('the card URL prints the apex on production and the lane origin elsewhere', () => {
  assert.equal(cardLinkUrl('gs9yr6', 'https://platinum.dev'), 'https://platinum.dev/cm/gs9yr6');
  assert.equal(cardLinkUrl('gs9yr6', 'https://www.platinum.dev'), 'https://platinum.dev/cm/gs9yr6');
  assert.equal(cardLinkUrl('gs9yr6', 'https://dev.platinum.dev/'), 'https://dev.platinum.dev/cm/gs9yr6');
});

test('the QR matches the printed cards: error correction M, version 3, 29 modules a side', () => {
  const q = qrCode('https://platinum.dev/cm/gs9yr6');
  assert.equal(q.version, 3);
  assert.equal(q.size, 29 + 2 * 4);
  assert.match(q.path, /^(M\d+ \d+h1v1h-1z)+$/);
  const svg = qrSvgFile('https://platinum.dev/cm/gs9yr6');
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 37 37"/);
  assert.ok(svg.includes(q.path));
});

test('the import carries every printed card with its exact text', () => {
  const { links } = printedImport();
  assert.equal(links.length, Object.keys(CM_LINKS).length);
  for (const l of links) {
    const p = CM_LINKS[l.id];
    assert.deepEqual({ label: l.label, offer: l.offer, subject: l.subject, body: l.body },
      { label: p.label, offer: p.offer, subject: p.subject, body: p.body });   // the headline stays on the printed side
  }
  assert.ok(isPrinted('gs9yr6'));
  assert.ok(!isPrinted('k7m2qx'));
  assert.deepEqual(missingPrinted(links), []);
  assert.equal(missingPrinted([{ id: 'gs9yr6' }]).length, links.length - 1);
});

test('the admin panel is wired under orgs → card links, with the API routes it needs', () => {
  assert.match(admin, /\{ id: 'card-links',\s+label: 'card links' \}/);
  assert.match(admin, /activeSub === 'card-links'.*<\$\{CardLinksView\} token=\$\{token\} apiFetch=\$\{apiFetch\} uiConfirm=\$\{uiConfirm\} \/>/);
  for (const route of ["'/internal/admin/card-links'", "'/internal/admin/card-links/import'", '/disable`', '/scans`']) {
    assert.ok(panel.includes(route), route);
  }
  // Disabling asks first.
  assert.match(panel, /await uiConfirm\(\{[\s\S]*?title: 'Disable this card link\?'/);
});
