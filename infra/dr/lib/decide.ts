// The per-key decision of dr-sync: given the source object, the DR target
// object (same logical key) and the rule class, what to do. Pure, so the rule
// table is unit-tested exactly.
//
//   class      source only                 both, same     both, different            target only
//   exclude    excluded                    excluded       excluded                   excluded
//   immutable  copy if old enough,         same           immutable-differs          gone-from-source
//              else defer (age gate)                      (never overwritten)        (never deleted)
//   mutable    copy                        same           copy (overwrite; the DR    gone-from-source
//                                                         bucket keeps versions)     (never deleted)
//
// "same" = equal size and ETag, or a pair recorded as an unreproducible copy
// of that exact source version (same-unreproducible). Nothing here ever
// deletes or overwrites an immutable copy.
import type { RuleClass } from './rules.ts';

export type Obj = { key: string; size: number; etag: string; lm: number };
export type Unrepro = { srcEtag: string; srcSize: number; dstEtag: string };

export type Decision =
  | { act: 'excluded' }
  | { act: 'same' }
  | { act: 'same-unreproducible' }
  | { act: 'copy'; reason: 'missing' | 'changed'; minLm?: number }
  | { act: 'defer'; minLm: number }
  | { act: 'immutable-differs' }
  | { act: 'gone-from-source' };

export type DecideCtx = {
  /** runStart - minAge: an immutable object whose earliest observed LastModified is <= cutoff is old enough. */
  cutoffMs: number;
  /** The run's start: the observation time used when a listing carries no LastModified. */
  runStartMs: number;
  /** The earliest LastModified an earlier run recorded for this key (age ledger), if any. */
  ledgerMinLm?: number;
  unrepro?: Unrepro;
};

export function sameObject(s: Obj, t: Obj, u?: Unrepro): 'same' | 'same-unreproducible' | null {
  if (s.size === t.size && s.etag === t.etag) return 'same';
  if (u && u.srcEtag === s.etag && u.srcSize === s.size && u.dstEtag === t.etag && t.size === s.size) return 'same-unreproducible';
  return null;
}

/** min(observed LastModified, ledger), the object's earliest known existence. */
export function minObservedLm(s: Obj, ctx: Pick<DecideCtx, 'runStartMs' | 'ledgerMinLm'>): number {
  const seen = s.lm > 0 ? Math.min(s.lm, ctx.runStartMs) : ctx.runStartMs;
  return ctx.ledgerMinLm !== undefined ? Math.min(seen, ctx.ledgerMinLm) : seen;
}

export function decide(s: Obj | null, t: Obj | null, cls: RuleClass, ctx: DecideCtx): Decision {
  if (cls === 'exclude') return { act: 'excluded' };
  if (!s && !t) throw new Error('decide: neither side');
  if (!s) return { act: 'gone-from-source' };
  if (t) {
    const same = sameObject(s, t, ctx.unrepro);
    if (same) return { act: same };
    return cls === 'immutable' ? { act: 'immutable-differs' } : { act: 'copy', reason: 'changed' };
  }
  if (cls === 'mutable') return { act: 'copy', reason: 'missing' };
  const minLm = minObservedLm(s, ctx);
  return minLm <= ctx.cutoffMs ? { act: 'copy', reason: 'missing', minLm } : { act: 'defer', minLm };
}
