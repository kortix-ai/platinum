// The place an org's browser creates name without a managed proxy (fingerprint country, locale, timezone),
// for its warm pool (warmPool.ts): its fills draw that place, and its claims match it.
//
// Kortix's session browsers (2026-12-07, us-east) all ask `fingerprint: {country: "US"}` with no proxy.
// A pooled browser was drawn with no place (the timezone of its region's hosts), so such a create was
// never served from the pool: every Kortix create was cold (Platinum create p50 3.5 s). A create of a
// pooled org notes the place it names here (region_state, per region, off the create's path); the keeper
// keys and fills the org's no-proxy buckets with it, so a create naming it claims a browser drawn exactly
// as its own cold create would have been.

import { eq, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { regionState } from '../db/schema';

/** The fingerprint fields that name a place. Country upper-cased; absent fields left out. */
export type Place = { country?: string; locale?: string; timezone?: string };

/** The place a create's fingerprint names, or null when it names none. */
export function placeOf(fp: unknown): Place | null {
  if (!fp || typeof fp !== 'object') return null;
  const f = fp as Record<string, unknown>;
  const out: Place = {};
  if (typeof f.country === 'string' && f.country) out.country = f.country.toUpperCase();
  if (typeof f.locale === 'string' && f.locale) out.locale = f.locale;
  if (typeof f.timezone === 'string' && f.timezone) out.timezone = f.timezone;
  return Object.keys(out).length ? out : null;
}

const samePlace = (a: Place | null | undefined, b: Place | null | undefined) =>
  (a?.country ?? null) === (b?.country ?? null) && (a?.locale ?? null) === (b?.locale ?? null) && (a?.timezone ?? null) === (b?.timezone ?? null);

/** The region_state row: { "<org>": { place, at } }, the last place each pooled org's creates named. */
export const PLACES_KEY = 'browsers.warm_pool.places';
/** A place noted longer ago than this is no org's usual one any more. */
const PLACE_KEEP_MS = 24 * 60 * 60_000;
/** How often one process writes an org's unchanged place again (to keep it fresh), and reads the row. */
const PLACE_NOTE_MS = 60_000, PLACE_READ_MS = 30_000;
const noted = new Map<string, { place: Place | null; at: number }>();
let read: { at: number; value: Promise<Record<string, { place?: Place; at?: number }>> } | null = null;

/**
 * A no-proxy create of a pooled org named `place`, or none (null): noted for its pool's keys and fills, not
 * awaited. The last create wins: a plain create after one that named a place takes the pool back to plain
 * fills. Before, only a place was ever noted, so one create naming a timezone, locale or country keyed the
 * org's no-proxy fills to that place for PLACE_KEEP_MS (a day) and every plain create after it went cold
 * (release gate 1bac6d44d, 2026-12-07: browsers.warm_pool's captcha creates, 0 served in 240 s).
 * A null is written only over a place on record: an org whose creates never named one writes nothing.
 */
export function notePlace(orgId: string, place: Place | null): void {
  const last = noted.get(orgId), now = Date.now();
  if (last && samePlace(last.place, place) && now - last.at < PLACE_NOTE_MS) return;
  noted.set(orgId, { place, at: now });
  if (place || last?.place) { writePlace(orgId, place, now); return; }
  // No place, and none this process noted: written only if the shared record holds one (another process's).
  void usualPlace(orgId, now).then((p) => { if (p) writePlace(orgId, null, now); })
    .catch((e) => console.warn(`[browsers] warm pool: reading ${orgId}'s place: ${(e as Error).message}`));
}

function writePlace(orgId: string, place: Place | null, at: number): void {
  void db.execute(sql`INSERT INTO region_state (key, value, updated_by) VALUES (${PLACES_KEY}, ${JSON.stringify({ [orgId]: { place, at } })}::jsonb, 'browsers-warm-pool')
    ON CONFLICT (key) DO UPDATE SET value = region_state.value || EXCLUDED.value, updated_at = now()`)
    // This process's keeper reads the change at its next key, not after PLACE_READ_MS.
    .then(() => { read = null; })
    .catch((e) => console.warn(`[browsers] warm pool: noting ${orgId}'s place: ${(e as Error).message}`));
}

/** The place the org's creates named last (within PLACE_KEEP_MS), or null. */
export async function usualPlace(orgId: string, now = Date.now()): Promise<Place | null> {
  if (!read || now - read.at > PLACE_READ_MS) {
    const value = db.select({ value: regionState.value }).from(regionState).where(eq(regionState.key, PLACES_KEY)).limit(1)
      .then(([r]) => (r?.value ?? {}) as Record<string, { place?: Place; at?: number }>);
    read = { at: now, value };
    value.catch(() => { if (read?.value === value) read = null; });
  }
  const e = (await read.value)[orgId];
  if (!e?.place || now - Number(e.at) > PLACE_KEEP_MS) return null;
  return placeOf(e.place);
}

/** Tests: forget what was noted and read. */
export function __resetPlacesForTests(): void { noted.clear(); read = null; }
