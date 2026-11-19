// Retry helper for Postgres serialization & deadlock errors.
//
// Postgres can raise:
//   40001  serialization_failure  — only at SERIALIZABLE; another tx wrote
//                                    a row we'd read. App must retry the
//                                    whole tx.
//   40P01  deadlock_detected      — at any isolation level; two txs took
//                                    locks in opposing order; one was killed.
//                                    App must retry the whole tx.
//
// Both are transient — the operation is logically correct, the conflict
// is temporal. We retry with exponential backoff + jitter.
//
// postgres-js exposes the SQLSTATE on errors as `err.code`. Drizzle
// passes through unchanged.
//
// Usage:
//   await withRetry(() => db.transaction(async (tx) => { ... }));

import { connectionAgeFields, isTransientDbConnectionError } from '../dbErrors';

const RETRYABLE = new Set(['40001', '40P01']);
const DEFAULT_MAX = 3;

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { max?: number; baseDelayMs?: number; alsoRetry?: (e: any) => boolean } = {},
): Promise<T> {
  const max = opts.max ?? DEFAULT_MAX;
  const base = opts.baseDelayMs ?? 25;
  let lastErr: any;
  for (let i = 0; i < max; i++) {
    try {
      return await fn();
    } catch (e: any) {
      lastErr = e;
      // RETRYABLE covers the always-transient SQLSTATEs; `alsoRetry` lets a
      // caller opt a specific tx into retrying its own transient conflicts
      // (e.g. a vsock-cid 23505, where re-running the tx draws a fresh cid).
      const retryable = RETRYABLE.has(e?.code) || (opts.alsoRetry?.(e) ?? false);
      if (!retryable || i === max - 1) throw e;
      // exponential backoff with jitter: 25-50, 50-100, 100-200…
      const delay = base * Math.pow(2, i) * (1 + Math.random());
      console.warn(`[db.retry] ${e.code} on attempt ${i + 1}/${max} — backing off ${delay.toFixed(0)}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

const IDEMPOTENT_BACKOFF_MS = [50, 200];

/**
 * Run a write that is safe to repeat, again if the connection dropped under it.
 *
 * A dropped connection under a sent statement may have committed it, which is
 * why the client re-runs only pure reads. A write with a fixed id inserted
 * `ON CONFLICT (id) DO NOTHING` (or an UPDATE that sets the same value
 * whenever it runs) is not hurt by that: the repeat either lands the row or
 * finds it there. The caller owns that guarantee; never wrap a write that is
 * not idempotent.
 *
 * Prod, 2026-11: the proxy ends ~150 connections an hour, and fire-and-forget
 * writes (sync audit rows, the sandbox.create billing event, activity bumps)
 * that caught one were logged and lost.
 */
export async function retryIdempotentWrite<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; backoffMs?: number[] } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const backoff = opts.backoffMs ?? IDEMPOTENT_BACKOFF_MS;
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i + 1 >= attempts || !isTransientDbConnectionError(e)) throw e;
      console.warn(`[db.write-retry] attempt ${i + 1}/${attempts} lost to a dropped connection${connectionAgeFields(e)}: ${(e as Error)?.message}`);
      await new Promise((r) => setTimeout(r, backoff[Math.min(i, backoff.length - 1)] ?? 0));
    }
  }
}
