// QR card links (cardLinks.ts, api/cardLinksAdmin.ts): the id alphabet the
// printed cards already use, the scan record's coarse fields, and the routes'
// gates that answer before any database read.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import {
  CARD_LINK_ALPHABET, CARD_LINK_ID_RE, SCAN_DEVICES, generateCardLinkId, isCardLinkId, scanFields,
} from './cardLinks';
import { cardLinksAdminRoute, cardLinksPublicRoute } from './api/cardLinksAdmin';
import { GLOBAL_TABLES, ownerOf } from './db/ownership';

const ROOT = join(import.meta.dir, '..', '..', '..');

test('the alphabet is the printed cards\' one: 32 symbols, a-z and 2-9 without l, o, 0, 1', () => {
  expect(CARD_LINK_ALPHABET.length).toBe(32);
  expect(new Set(CARD_LINK_ALPHABET).size).toBe(32);
  for (const ch of 'lo01') expect(CARD_LINK_ALPHABET).not.toContain(ch);
  for (const ch of CARD_LINK_ALPHABET) expect(/^[a-km-np-z2-9]$/.test(ch)).toBe(true);
  // The web app's CM_ID_RE is the same pattern, and every printed id matches ours.
  const web = readFileSync(join(ROOT, 'apps/web/lib/cm-links.ts'), 'utf8');
  expect(web).toContain(`export const CM_ID_RE = ${CARD_LINK_ID_RE.source.replace(/^/, '/')}/;`);
  const printed = [...web.matchAll(/^\s+"?([a-z0-9]{6})"?: \{ label:/gm)].map((m) => m[1]);
  expect(printed.length).toBeGreaterThanOrEqual(40);   // the 40 cards printed first; each new card batch adds more
  for (const id of printed) expect(isCardLinkId(id)).toBe(true);
});

test('a generated id is 6 alphabet characters and uses every symbol (5 bits per byte, no modulo bias)', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) {
    const id = generateCardLinkId();
    expect(CARD_LINK_ID_RE.test(id)).toBe(true);
    for (const ch of id) seen.add(ch);
  }
  expect(seen.size).toBe(32);
  // Byte b maps to symbol b & 31, so 0..255 hits each symbol exactly 8 times.
  const bytes = Uint8Array.from({ length: 6 }, (_, i) => [0, 31, 32, 255, 200, 7][i]);
  expect(generateCardLinkId(() => bytes)).toBe('a9a9ih');
});

test('ids outside the alphabet are refused, including look-alikes and path tricks', () => {
  for (const bad of ['gs9yr', 'gs9yr6x', 'GS9YR6', 'o0l1ab', '../etc', 'gs9yr ', '', 'constructor', '__proto__']) {
    expect(isCardLinkId(bad)).toBe(false);
  }
  expect(isCardLinkId(null)).toBe(false);
  expect(isCardLinkId('gs9yr6')).toBe(true);
});

test('the scan record is coarse: a known device, an ISO country, a place name, never an IP or a User-Agent', () => {
  expect(scanFields({ device: 'iPhone', city: 'Berlin', country: 'de' })).toEqual({ action: 'open', device: 'iPhone', city: 'Berlin', country: 'DE' });
  expect(scanFields({ device: 'iPhone', choice: 'book' }).action).toBe('book');
  expect(scanFields({ choice: 'email' }).action).toBe('email');
  expect(scanFields({ choice: 'self' }).action).toBe('self');
  expect(scanFields({ choice: 'open' }).action).toBe('open');
  expect(scanFields({ choice: "book'); DROP TABLE card_links; --" }).action).toBe('open');
  expect(scanFields({ device: 'Android phone', city: 'Paris 10e', country: 'FR' }).city).toBe('Paris 10e');
  expect(scanFields({ device: 'Mac', city: 'São Paulo', country: 'BR' }).city).toBe('São Paulo');
  // A User-Agent string is not a device.
  expect(scanFields({ device: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)' }).device).toBe('unknown device');
  // An address in any field is dropped.
  for (const ip of ['203.0.113.7', '2001:db8::1', '::ffff:203.0.113.7', '10.0.0.1, 10.0.0.2']) {
    expect(scanFields({ device: 'iPhone', city: ip, country: ip })).toEqual({ action: 'open', device: 'iPhone', city: null, country: null });
  }
  expect(scanFields({ city: 'x'.repeat(81) }).city).toBe(null);
  expect(scanFields({ city: '<script>' }).city).toBe(null);
  expect(scanFields(null)).toEqual({ action: 'open', device: 'unknown device', city: null, country: null });
  expect(scanFields('iPhone')).toEqual({ action: 'open', device: 'unknown device', city: null, country: null });
  // The web page's device() names, all accepted.
  const web = readFileSync(join(ROOT, 'apps/web/lib/cm-scan.ts'), 'utf8');
  const names = [...web.matchAll(/return '([^']+)'|\? '([^']+)' : '([^']+)'/g)].flatMap((m) => m.slice(1).filter(Boolean));
  expect(names.length).toBeGreaterThanOrEqual(8);
  for (const n of names) expect(SCAN_DEVICES.has(n)).toBe(true);
});

test('both tables are global and the scan table has no IP, User-Agent or cookie column', () => {
  expect(ownerOf('card_links')).toBe('global');
  expect(ownerOf('card_link_scans')).toBe('global');
  expect(GLOBAL_TABLES.has('billing_promotions')).toBe(true);
  const migration = readFileSync(join(import.meta.dir, '..', 'drizzle/migrations/0187_card_links.sql'), 'utf8');
  const scans = migration.slice(migration.indexOf('CREATE TABLE "card_link_scans"'), migration.indexOf(');'));
  expect(scans).toContain('"device" text NOT NULL');
  expect(scans).not.toMatch(/"ip|addr|user_agent|ua"|cookie|session|org_id|user_id/i);
  // No rows are written by the migration: on a regional database these tables are replicated copies.
  expect(migration).not.toMatch(/INSERT INTO/i);
});

test('only an admin reaches the admin routes; every one answers 403 before any read', async () => {
  for (const role of [undefined, 'member', 'owner', 'host', 'cache']) {
    const app = new Hono<{ Variables: { auth: any } }>();
    app.use('*', async (c, next) => { c.set('auth', role ? { role, userId: 'usr_x', orgId: 'org_x' } : undefined); await next(); });
    app.route('/internal/admin/card-links', cardLinksAdminRoute);
    const calls: [string, string][] = [
      ['GET', '/internal/admin/card-links'],
      ['POST', '/internal/admin/card-links'],
      ['POST', '/internal/admin/card-links/import'],
      ['POST', '/internal/admin/card-links/gs9yr6/disable'],
      ['GET', '/internal/admin/card-links/gs9yr6/scans'],
    ];
    for (const [method, path] of calls) {
      const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
      expect(`${role} ${method} ${path} ${res.status}`).toBe(`${role} ${method} ${path} 403`);
    }
  }
});

test('the public routes 404 a malformed id without a database read', async () => {
  const app = new Hono();
  app.route('/v1/public/card-links', cardLinksPublicRoute);
  for (const id of ['GS9YR6', 'o0l1ab', 'abc', 'abcdefg']) {
    expect((await app.request(`/v1/public/card-links/${id}`)).status).toBe(404);
    expect((await app.request(`/v1/public/card-links/${id}/scan`, { method: 'POST', body: '{}' })).status).toBe(404);
  }
  const big = await app.request('/v1/public/card-links/gs9yr6/scan', {
    method: 'POST', headers: { 'content-length': '5000' }, body: 'x'.repeat(5000),
  });
  expect(big.status).toBe(413);
});

test('server.ts mounts the public routes before the /v1 auth middleware and the admin ones under /internal/admin', () => {
  const server = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
  const pub = server.indexOf("app.route('/v1/public/card-links', cardLinksPublicRoute);");
  const auth = server.indexOf("app.use('/v1/*', authMiddleware);");
  expect(pub).toBeGreaterThan(0);
  expect(auth).toBeGreaterThan(0);
  expect(pub).toBeLessThan(auth);
  const admin = server.indexOf("app.route('/internal/admin/card-links', cardLinksAdminRoute);");
  expect(admin).toBeGreaterThan(server.indexOf("app.use('/internal/admin/*', makeAdminGate"));
});
