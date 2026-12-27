// How the control plane hands telemetry over: offer() and nothing else.
import type { Kind, RowOf } from './rows';

/**
 * Hands rows over to be stored. Returns at once and never throws or waits: the number of rows accepted, the first
 * ones of `rows`. The rest were refused and counted, because no store is configured or too much is waiting.
 * Accepted means waiting here, not stored.
 *
 * Rows of `requests` and `usage` are added up when they are read, so each is stamped here with an identity that every
 * retry keeps: a row stored twice counts once.
 */
export function offer<K extends Kind>(_kind: K, _rows: readonly RowOf[K][]): number {
  return 0; // the process that ships them comes next in this chain
}

/**
 * Says that rows of a kind are missing since that minute, and that nobody can say whose: the region's `lost_at` of the
 * kind then tells readers not to take a low count for a quiet app. true = taken; until then the caller keeps it and
 * says it again. Like offer() it returns at once and never throws.
 */
export function markLost(_kind: Kind, _since: string): boolean {
  return false; // the process that keeps it comes next in this chain
}
