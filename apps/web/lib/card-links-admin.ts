// The admin panel's card links (app/admin/admin-card-links.tsx): pure helpers for
// the card's public URL, its QR code, and the one-time import of the printed cards.
//
// The QR matches the printed cards: error correction M, a 30-character
// https://platinum.dev/cm/<id> is a version-3 code (29 modules a side).

import { encode } from 'uqr';
import { CM_LINKS } from './cm-links';

export type CardLinkRow = {
  id: string;
  label: string;
  offer: string;
  subject: string;
  body: string;
  notes: string | null;
  enabled: boolean;
  created_by: string | null;
  created_at: string;
  disabled_at: string | null;
  scan_count: number;
  last_scan_at: string | null;
};

export type CardScanRow = {
  id: string;
  scanned_at: string;
  action: 'open' | 'book' | 'email' | 'self';
  device: string;
  city: string | null;
  country: string | null;
};

export const SCAN_ACTION_LABEL: Record<CardScanRow['action'], string> = {
  open: 'opened',
  book: 'chose Book a call',
  email: 'chose Email us',
  self: 'chose Start on your own',
};

/** The URL a card's QR holds. Production prints the apex (platinum.dev), never www. */
export function cardLinkUrl(id: string, origin: string): string {
  let o = origin.replace(/\/+$/, '');
  if (o === 'https://www.platinum.dev') o = 'https://platinum.dev';
  return `${o}/cm/${id}`;
}

export function isPrinted(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(CM_LINKS, id);
}

/** The printed cards with their exact text, for POST /internal/admin/card-links/import. */
export function printedImport(): { links: { id: string; label: string; offer: string; subject: string; body: string }[] } {
  return { links: Object.entries(CM_LINKS).map(([id, l]) => ({ id, label: l.label, offer: l.offer, subject: l.subject, body: l.body })) };
}

/** Printed ids the API has no row for yet. */
export function missingPrinted(rows: readonly { id: string }[]): string[] {
  const have = new Set(rows.map((r) => r.id));
  return Object.keys(CM_LINKS).filter((id) => !have.has(id));
}

export type Qr = { size: number; version: number; path: string };

/** The QR as one SVG path of unit squares, with a 4-module quiet zone. */
export function qrCode(text: string): Qr {
  const q = encode(text, { ecc: 'M', border: 4 });
  let path = '';
  q.data.forEach((row, y) => row.forEach((on, x) => { if (on) path += `M${x} ${y}h1v1h-1z`; }));
  return { size: q.size, version: q.version, path };
}

/** A standalone SVG file of the QR, for print. */
export function qrSvgFile(text: string, px = 512): string {
  const { size, path } = qrCode(text);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${px}" height="${px}" shape-rendering="crispEdges">`
    + `<rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
