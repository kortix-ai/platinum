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

/** How many of an org's latest no-proxy creates (this process's) decide its pool's place. */
export const PLACE_WINDOW = 8;
/** The org's latest no-proxy creates' places, newest last (null: the create named none). */
const recent = new Map<string, Array<Place | null>>();

/**
 * The place an org's pool is keyed and filled for, from its latest creates (`w`, newest last) and the one it
 * has now (`current`; undefined: none decided in this process). A place takes the pool when at least 3/4 of
 * them name it: one create does, alone (Kortix's first of the day). It gives the pool back (null) only once 4
 * or more are noted and at most 1/4 name it. Between the two the current one stays, so an org that mixes
 * plain creates and creates naming a place does not retire and refill its pool at every switch.
 */
export function decidePlace(w: ReadonlyArray<Place | null>, current: Place | null | undefined): Place | null | undefined {
  if (!w.length) return current;
  let top: Place | null = null, topN = 0;
  for (const p of w) {
    if (!p) continue;
    const n = w.filter((q) => q && samePlace(q, p)).length;
    if (n > topN) { top = p; topN = n; }
  }
  if (top && topN * 4 >= w.length * 3) return top;
  const curN = current ? w.filter((q) => q && samePlace(q, current)).length : 0;
  if (w.length >= 4 && curN * 4 <= w.length) return null;
  return current;
}

/**
 * A no-proxy create of a pooled org named `place`, or none (null): its pool's place decided again from the
 * org's latest creates (decidePlace) and, when that changed or is due to be refreshed, written for the
 * keeper's keys and fills, off the create's path. Before (#4275) only a place was ever noted, so one create
 * naming a timezone, locale or country keyed the org's no-proxy fills to that place for PLACE_KEEP_MS (a day)
 * and every plain create after it went cold (release gate 1bac6d44d, 2026-12-07: browsers.warm_pool's
 * captcha creates, 0 of about 40 served in 240 s). A null is written only over a place on record: an org
 * whose creates never named one writes nothing.
 */
export function notePlace(orgId: string, place: Place | null): void {
  const w = [...(recent.get(orgId) ?? []), place].slice(-PLACE_WINDOW);
  recent.set(orgId, w);
  const last = noted.get(orgId), now = Date.now();
  const decided = decidePlace(w, last ? last.place : undefined);
  if (decided === undefined) return;
  if (last && samePlace(last.place, decided) && now - last.at < PLACE_NOTE_MS) return;
  const entry = { place: decided, at: now };
  noted.set(orgId, entry);
  if (decided || last?.place) { writePlace(orgId, decided, now); return; }
  // No place, and none this process had: written only if the shared record holds one (another process's), and
  // only if nothing this process decided since has replaced this decision.
  void usualPlace(orgId, now).then((p) => { if (p && noted.get(orgId) === entry) writePlace(orgId, null, now); })
    .catch((e) => console.warn(`[browsers] warm pool: reading ${orgId}'s place: ${(e as Error).message}`));
}

function writePlace(orgId: string, place: Place | null, at: number): void {
  // The newer decision stays: a write carrying an older `at` (another process's, or a read that came back
  // late) leaves the org's entry as it is.
  void db.execute(sql`INSERT INTO region_state (key, value, updated_by) VALUES (${PLACES_KEY}, ${JSON.stringify({ [orgId]: { place, at } })}::jsonb, 'browsers-warm-pool')
    ON CONFLICT (key) DO UPDATE SET value = region_state.value || CASE
      WHEN COALESCE((region_state.value->${orgId}->>'at')::bigint, 0) > ${at}::bigint THEN '{}'::jsonb ELSE EXCLUDED.value END,
      updated_at = now()`)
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
export function __resetPlacesForTests(): void { noted.clear(); recent.clear(); read = null; }
