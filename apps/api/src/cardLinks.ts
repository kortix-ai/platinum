// QR card links: platinum.dev/cm/<id>, the short link a printed card's QR holds.
//
// An admin makes one per card (api/cardLinksAdmin.ts); the web page reads it
// signed out and records each time a person opens it. This module is the pure
// half: the id alphabet, the id generator and the scan record's field rules.
//
// The id alphabet is the one the first 40 printed cards already use
// (apps/web/lib/cm-links.ts CM_ID_RE): 6 characters from a-z and 2-9 without
// l, o, 0 and 1, which are easy to misread. 32 symbols, so one random byte
// masked to 5 bits picks one with no modulo bias: 32^6 ≈ 1.07e9 ids.

export const CARD_LINK_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
export const CARD_LINK_ID_RE = /^[a-km-np-z2-9]{6}$/;

/** Records (opens and choices) kept per card per wall-clock minute; more in that minute are not recorded. */
export const SCANS_PER_MINUTE = 5;
/** The admin view's per-card scan list. */
export const SCAN_LIST_LIMIT = 200;

export function isCardLinkId(id: unknown): id is string {
  return typeof id === 'string' && CARD_LINK_ID_RE.test(id);
}

export function generateCardLinkId(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  let out = '';
  for (const b of random(6)) out += CARD_LINK_ALPHABET[b & 31];
  return out;
}

// What the web page sends (apps/web/lib/cm-scan.ts device()). Anything else is
// recorded as 'unknown device', so the column can never carry a free-form
// string such as a User-Agent.
export const SCAN_DEVICES: ReadonlySet<string> = new Set([
  'iPhone', 'iPad', 'Android phone', 'Android tablet', 'Mac', 'Windows', 'Linux', 'unknown device',
]);

// What a person clicked on the page: book a call, email us, start on their own.
// A record without one is an open of the page.
export const SCAN_CHOICES: ReadonlySet<string> = new Set(['book', 'email', 'self']);
export type ScanAction = 'open' | 'book' | 'email' | 'self';

export type ScanFields = { action: ScanAction; device: string; city: string | null; country: string | null };

/**
 * The scan record's fields, coarse by construction. The device is one of a
 * fixed set; the country is an ISO 3166 alpha-2 code; the city is a short
 * place name that must contain a letter and only letters, digits, spaces and
 * . , ' ’ ( ) -, so an IP address (v4: no letter; v6: a colon) is never stored.
 */
export function scanFields(input: unknown): ScanFields {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const action = (typeof o.choice === 'string' && SCAN_CHOICES.has(o.choice) ? o.choice : 'open') as ScanAction;
  const device = typeof o.device === 'string' && SCAN_DEVICES.has(o.device) ? o.device : 'unknown device';
  const cc = typeof o.country === 'string' ? o.country.trim().toUpperCase() : '';
  const country = /^[A-Z]{2}$/.test(cc) ? cc : null;
  const raw = typeof o.city === 'string' ? o.city.replace(/\s+/g, ' ').trim() : '';
  const city = raw.length > 0 && raw.length <= 80 && /\p{L}/u.test(raw) && /^[\p{L}\p{M}\p{N} .,'’()-]+$/u.test(raw)
    ? raw : null;
  return { action, device, city, country };
}
