import { createHash } from 'node:crypto';
import { CompatError } from './sandboxService';

export type PageCursor = { offset: number; fingerprint: string };

export function paginationFingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 16);
}

export function encodeCursor(cursor: PageCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, o: cursor.offset, f: cursor.fingerprint })).toString('base64url');
}

export function decodeCursor(raw: string | undefined, fingerprint: string): number {
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (parsed?.v !== 1 || parsed?.f !== fingerprint || !Number.isSafeInteger(parsed?.o) || parsed.o < 0) {
      throw new Error('invalid cursor');
    }
    return parsed.o;
  } catch {
    throw new CompatError(400, 'invalid or stale pagination cursor', 'invalid_cursor');
  }
}

export function pageSize(raw: string | undefined, fallback: number, max = 100): number {
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 1) throw new CompatError(400, 'limit must be a positive integer', 'invalid_limit');
  return Math.min(value, max);
}
