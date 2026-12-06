// A volume's own history retention (volumes.retention, 0241): what the
// retention pass (vol/gc.ts computeRetained, retainVolume) keeps of one
// volume, in place of the default policy (vol/policy.ts historyPolicy).
//
//   null                                         the default: the newest
//                                                RETENTION_COMMITS head commits and every
//                                                commit of the last RETENTION_DAYS days,
//                                                thinned after an hour
//   {"mode":"never_expire"}                      no commit ever expires or is thinned;
//                                                optional max_stored_bytes is the
//                                                volume's own stored-bytes budget
//   {"mode":"window","days":D,"keep_last":K}     the default rule with these numbers
//
// Block volumes only: a shared volume's history is kept by its metadata
// service on the default policy (vol/sharedfsHistory.ts runSharedfsRetention),
// so create and PATCH refuse retention on one (400).
//
// Pure, but for the budget ceiling read from config.

import { cfgNumber, K } from '../config';
import type { VolumeRecord } from './commits';
import { VolConflict } from './commits';
import type { VolHistoryPolicy } from './policy';

export type VolumeRetention = NonNullable<VolumeRecord['retention']>;

/** What computeRetained applies to one volume. `neverExpire` keeps every commit, whatever the numbers. */
export type RetentionOpts = { keepLast: number; days: number; neverExpire?: boolean };

/** A window's bounds: the retired registry rows' (config.ts vol.retention_days, vol.retention_commits). */
export const RETENTION_WINDOW_DAYS = { min: 1, max: 3650 } as const;
export const RETENTION_WINDOW_KEEP_LAST = { min: 1, max: 100_000 } as const;
/** The smallest max_stored_bytes a never_expire volume may name: about 146 versions at 7 MiB each. */
export const NEVER_EXPIRE_MIN_STORED_BYTES = 1024 ** 3;

/**
 * limits.vol_never_expire_stored_bytes, read live: the largest max_stored_bytes
 * a request may name, and a never_expire volume's budget unless its size cap x
 * vol.stored_bytes_factor is larger (vol/limits.ts volumeStoredBudget). A
 * max_stored_bytes stored before the operator lowered it counts only up to the
 * new budget.
 */
export const neverExpireStoredCeiling = (): number => cfgNumber(K.VOL_NEVER_EXPIRE_STORED_BYTES);

const bad = (m: string) => new VolConflict(400, 'bad_request', m);
const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/**
 * `retention` from a request body. undefined: not named. null: the default
 * policy. Anything that is not exactly one of the two shapes, with integers in
 * bounds and no other key, is a 400 that names the rule.
 */
export function parseRetention(v: unknown): VolumeRetention | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const shape = 'retention must be null, {"mode": "never_expire"} (optionally with "max_stored_bytes"), or {"mode": "window", "days": <int>, "keep_last": <int>}';
  if (typeof v !== 'object' || Array.isArray(v)) throw bad(shape);
  const o = v as Record<string, unknown>;
  if (o.mode === 'never_expire') {
    const extra = Object.keys(o).filter((k) => k !== 'mode' && k !== 'max_stored_bytes');
    if (extra.length) throw bad(`${shape}; unknown key ${JSON.stringify(extra[0])}`);
    if (o.max_stored_bytes === undefined || o.max_stored_bytes === null) return { mode: 'never_expire' };
    const ceiling = neverExpireStoredCeiling();
    if (!isInt(o.max_stored_bytes, NEVER_EXPIRE_MIN_STORED_BYTES, ceiling)) {
      throw bad(`retention.max_stored_bytes must be an integer from ${NEVER_EXPIRE_MIN_STORED_BYTES} to ${ceiling} (limits.vol_never_expire_stored_bytes)`);
    }
    return { mode: 'never_expire', max_stored_bytes: o.max_stored_bytes };
  }
  if (o.mode === 'window') {
    const extra = Object.keys(o).filter((k) => k !== 'mode' && k !== 'days' && k !== 'keep_last');
    if (extra.length) throw bad(`${shape}; unknown key ${JSON.stringify(extra[0])}`);
    if (!isInt(o.days, RETENTION_WINDOW_DAYS.min, RETENTION_WINDOW_DAYS.max)) {
      throw bad(`retention.days must be an integer from ${RETENTION_WINDOW_DAYS.min} to ${RETENTION_WINDOW_DAYS.max}`);
    }
    if (!isInt(o.keep_last, RETENTION_WINDOW_KEEP_LAST.min, RETENTION_WINDOW_KEEP_LAST.max)) {
      throw bad(`retention.keep_last must be an integer from ${RETENTION_WINDOW_KEEP_LAST.min} to ${RETENTION_WINDOW_KEEP_LAST.max}`);
    }
    return { mode: 'window', days: o.days, keep_last: o.keep_last };
  }
  throw bad(shape);
}

/** Two settings are the same rule (null and absent are the default). */
export function sameRetention(a: VolumeRetention | null | undefined, b: VolumeRetention | null | undefined): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/**
 * Whether an open by name that names `requested` matches the volume's setting
 * (api/volumes.ts PUT): the same mode, and for a window the same days and
 * keep_last. max_stored_bytes counts only when the open names it, so an
 * operator who raises one volume's budget by PATCH does not break every client
 * that opens it with a fixed {"mode": "never_expire"}.
 */
export function openMatches(requested: VolumeRetention, have: VolumeRetention | null | undefined): boolean {
  const h = canonical(have);
  if (!h || h.mode !== requested.mode) return false;
  if (requested.mode === 'window' && h.mode === 'window') return requested.days === h.days && requested.keep_last === h.keep_last;
  if (requested.mode === 'never_expire' && h.mode === 'never_expire' && requested.max_stored_bytes != null) {
    return Number(requested.max_stored_bytes) === Number(h.max_stored_bytes ?? NaN);
  }
  return true;
}

/** The setting as the API returns it: keys in one order, null for the default. */
export function canonical(r: VolumeRetention | null | undefined): VolumeRetention | null {
  if (!r) return null;
  if (r.mode === 'never_expire') return r.max_stored_bytes != null ? { mode: 'never_expire', max_stored_bytes: Number(r.max_stored_bytes) } : { mode: 'never_expire' };
  return { mode: 'window', days: Number(r.days), keep_last: Number(r.keep_last) };
}

/** What computeRetained applies to a volume with this setting; `h` is the default policy. */
export function retentionOpts(r: VolumeRetention | null | undefined, h: Pick<VolHistoryPolicy, 'retentionCommits' | 'retentionDays'>): RetentionOpts {
  if (r?.mode === 'never_expire') return { keepLast: h.retentionCommits, days: h.retentionDays, neverExpire: true };
  if (r?.mode === 'window') return { keepLast: Number(r.keep_last), days: Number(r.days) };
  return { keepLast: h.retentionCommits, days: h.retentionDays };
}

export const neverExpires = (r: VolumeRetention | null | undefined): boolean => r?.mode === 'never_expire';
