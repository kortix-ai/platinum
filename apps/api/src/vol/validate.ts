// Request-value parsing for the Volumes API. Pure: every rule here is a table
// test away. Each parser refuses what it cannot read exactly instead of
// coercing it, because every coercion the API used to make picked the less
// safe reading (a "true" string mounting read-write, "755" read as decimal).

import { COMMIT_ID_RE } from './paths';
import { VolConflict } from './commits';

const bad = (m: string) => new VolConflict(400, 'bad_request', m);

/**
 * A permission mode from a query string: octal, with or without a leading
 * `0` or `0o` (`755`, `0755`, `0o755`), at most 07777. Anything else is a 400:
 * decimal, hex, exponent and non-octal digits were all read as something the
 * caller did not mean.
 */
export function parseModeParam(raw: string | undefined, dflt = 0o644): number {
  if (raw === undefined) return dflt;
  const m = /^(?:0o)?([0-7]{1,5})$/i.exec(raw);
  const n = m ? Number.parseInt(m[1]!, 8) : NaN;
  if (!Number.isInteger(n) || n > 0o7777) throw bad('mode must be an octal permission such as 644, 0644 or 0o644 (at most 07777)');
  return n;
}

/** A permission mode in a JSON body: an integer 0..07777 (0o644 is 420), or an octal string as for the query form. */
export function parseModeValue(v: unknown, what: string): number {
  if (typeof v === 'string') {
    try { return parseModeParam(v); } catch { throw bad(`${what} must be an integer permission (0 to 4095, e.g. 420 for 0644) or an octal string`); }
  }
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 0o7777) {
    throw bad(`${what} must be an integer permission (0 to 4095, e.g. 420 for 0644) or an octal string`);
  }
  return v;
}

/** The latest mtime (unix ms) the host can hold: it keeps nanoseconds in an int64. */
export const MAX_MTIME_MS = 9_223_372_036_853;

/** A modification time in a JSON body: unix milliseconds, an integer 0..MAX_MTIME_MS. */
export function parseMtimeValue(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > MAX_MTIME_MS) {
    throw bad(`${what} must be unix milliseconds, an integer from 0 to ${MAX_MTIME_MS}`);
  }
  return v;
}

/**
 * A boolean field of a JSON body. Absent (or null) is the default; anything
 * but a JSON boolean is a 400. `"true"` used to read as false, which made
 * `read_only: "true"` a read-write mount and `temporary: "true"` a permanent
 * volume.
 */
export function boolField(v: unknown, name: string, dflt = false): boolean {
  if (v === undefined || v === null) return dflt;
  if (typeof v !== 'boolean') throw bad(`${name} must be a boolean (true or false), not ${JSON.stringify(v)}`);
  return v;
}

/** A JSON request body that must be an object (or empty, which reads as {}). */
export async function jsonObjectBody(req: { text(): Promise<string> }, opts: { allowEmpty?: boolean } = {}): Promise<Record<string, any>> {
  const text = await req.text();
  if (!text.trim()) {
    if (opts.allowEmpty !== false) return {};
    throw bad('a JSON object body is required');
  }
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw bad('the request body is not valid JSON'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad('the request body must be a JSON object');
  return v as Record<string, any>;
}

/**
 * A `Range` header the gateway can answer: one `bytes=a-b`, `bytes=a-` or
 * `bytes=-n`. Anything else (another unit, several ranges, garbage, a range
 * whose end precedes its start) is not a range at all: HTTP says to ignore
 * such a header and send the whole body, so it comes back undefined.
 */
export function usableRange(h: string | undefined): string | undefined {
  if (!h) return undefined;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(h);
  if (!m) return undefined;
  const [, a, b] = m;
  if (!a && !b) return undefined;
  if (a && b && BigInt(b) < BigInt(a)) return undefined;
  return `bytes=${a}-${b}`;
}

/**
 * files.list cursors carry the commit the first page was read at, so every
 * later page reads the same commit even when `at` names a moving ref (head, a
 * tag) that moved in between. Format `<commit id>:<gateway cursor>`; a bare
 * gateway cursor (`/path`, from before cursors were pinned) has no pin.
 */
export function pinCursor(commitId: string, gwCursor: string | null | undefined): string | null {
  return gwCursor ? `${commitId}:${gwCursor}` : null;
}

export function unpinCursor(raw: string | undefined): { commitId: string | null; cursor: string | undefined } {
  if (!raw) return { commitId: null, cursor: undefined };
  const i = raw.indexOf(':');
  if (i > 0 && COMMIT_ID_RE.test(raw.slice(0, i))) return { commitId: raw.slice(0, i), cursor: raw.slice(i + 1) };
  if (!raw.startsWith('/')) throw bad('cursor is not one this API returned');
  return { commitId: null, cursor: raw };
}

/**
 * diff cursors carry both commits the first page compared, so later pages
 * compare the same two even when `from`/`to` name moving refs. Format
 * `<from id>..<to id>:<gateway cursor>`.
 */
export function pinDiffCursor(fromId: string, toId: string, gwCursor: string | null | undefined): string | null {
  return gwCursor ? `${fromId}..${toId}:${gwCursor}` : null;
}

export function unpinDiffCursor(raw: string | undefined): { from: string; to: string; cursor: string } | null {
  if (!raw) return null;
  const m = /^([^.:]+)\.\.([^.:]+):(\/.*)$/s.exec(raw);
  if (!m || !COMMIT_ID_RE.test(m[1]!) || !COMMIT_ID_RE.test(m[2]!)) throw bad('cursor is not one this API returned');
  return { from: m[1]!, to: m[2]!, cursor: m[3]! };
}

/** The mkfs directory every volume image carries at its root: kept on the image, never shown or written through the files API. */
export const LOST_FOUND = 'lost+found';

/** Is this normalized (relative) path lost+found or inside it? */
export const isLostFound = (rel: string) => rel === LOST_FOUND || rel.startsWith(`${LOST_FOUND}/`);

/** Refuse a files-API write, move, copy or removal that touches lost+found. */
export function assertNotLostFound(rel: string): void {
  if (isLostFound(rel)) throw new VolConflict(400, 'bad_request', '/lost+found is reserved by the filesystem and cannot be changed through the API', { path: `/${rel}` });
}
