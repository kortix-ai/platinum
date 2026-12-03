// The page token of GET /v1/browsers: a keyset position, signed.
//
//   c1.<base64url(json {v, t, i, f, e})>.<base64url(HMAC-SHA256(K, "c1." + body))>
//
// t and i are the created_at (ISO, milliseconds) and id of the last row a page returned. The
// next page starts strictly after that row in (created_at DESC, id DESC) order, so a browser
// created while a caller pages lands above the first page and never shifts a later one: no row
// is returned twice and none is skipped, as an offset did while rows were being created.
// f is a hash of the caller's organization and every filter (list.ts filterHash): a token is
// refused under any other filter or organization. e is its expiry in unix seconds.
//
// K comes from PT_BAUTH_SECRET under its own label (sigv4.ts credentialKey, the discipline
// buildContextKey.ts and the worker-storage credentials use). Every control plane holds the
// same secret, so a token minted in one region is read in another: by a fan-out peer asked for
// its share of the same page, or by the next request when anycast lands it elsewhere. Base64
// alone is not opacity (AIP-158): a token whose MAC does not match is refused, never read.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { credentialKey } from '../sigv4';

const PREFIX = 'c1.';
const LABEL = 'platinum/browser-list-cursor/v1';
/** How long a token is honoured: AIP-158's rule of thumb. A keyset position never goes stale. */
export const CURSOR_TTL_S = 3 * 86_400;

/** The row a page ended on. */
export type Position = { t: string; i: string };

const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ID = /^brw_[0-9A-Za-z_]{1,96}$/;

const mac = (body: string) => createHmac('sha256', credentialKey(LABEL)).update(PREFIX + body).digest();

/** A token for the page after `pos`, bound to `hash` (the caller's org and filters). */
export function mintCursor(pos: Position, hash: string, nowMs = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ v: 1, t: pos.t, i: pos.i, f: hash, e: Math.floor(nowMs / 1000) + CURSOR_TTL_S }))
    .toString('base64url');
  return `${PREFIX}${body}.${mac(body).toString('base64url')}`;
}

/** The position a token names, or why it is refused. Every refusal is the caller's 400. */
export function readCursor(raw: string, hash: string, nowMs = Date.now()): { pos: Position } | { error: string } {
  const bad = { error: 'cursor is not one this API issued; start again without it' };
  if (typeof raw !== 'string' || raw.length > 1024 || !raw.startsWith(PREFIX)) return bad;
  const parts = raw.slice(PREFIX.length).split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return bad;
  const [body, sig] = parts;
  const want = mac(body);
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return bad;
  let p: any;
  try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return bad; }
  if (p?.v !== 1 || typeof p.t !== 'string' || !ISO_MS.test(p.t) || typeof p.i !== 'string' || !ID.test(p.i)
      || typeof p.f !== 'string' || !Number.isSafeInteger(p.e)) return bad;
  if (p.f !== hash) return { error: 'cursor was issued for other filters; send the same filters as the page it came from' };
  if (p.e * 1000 < nowMs) return { error: 'cursor has expired; start again without it' };
  return { pos: { t: p.t, i: p.i } };
}
