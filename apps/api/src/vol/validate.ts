// Request-value parsing for the Volumes API. Pure: every rule here is a table
// test away. Each parser refuses what it cannot read exactly instead of
// coercing it, because every coercion the API used to make picked the less
// safe reading (a "true" string mounting read-write, "755" read as decimal).

import { COMMIT_ID_RE } from './paths';
import { VolConflict } from './commits';
import { readTextCapped } from '../jsonBodyCap';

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
const MAX_MTIME_MS = 9_223_372_036_853;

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
 * Largest body a route whose JSON holds only short fields reads (restore, an
 * upload's commit, copy, move, a new folder): on_behalf_of and message fit
 * many times over (2,000 + 360 code points, at most 4 UTF-8 bytes each). Read
 * through readTextCapped, so a larger body is a 413 before it is buffered.
 */
export const SMALL_JSON_BODY_MAX_BYTES = 64 * 1024;

/** A request whose body is read through readTextCapped(SMALL_JSON_BODY_MAX_BYTES). */
export const cappedText = (raw: Request) => ({ text: () => readTextCapped(raw, SMALL_JSON_BODY_MAX_BYTES) });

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

// ── who a commit was written for, and why ────────────────────────────────

/**
 * The party a caller wrote a commit for, in the caller's own vocabulary
 * (Kortix sends kinds such as user, agent and system, an opaque id and a
 * display label). Stored and returned as given, never interpreted. It is
 * added to the commit's author, never in place of it: `author` stays the
 * authenticated caller (the API key or user).
 */
export type OnBehalfOf = { kind: string; id: string; label: string };
/** What a write may say about itself. Both null when the caller said nothing. */
export type Attribution = { onBehalfOf: OnBehalfOf | null; message: string | null };

/** Unicode code points each field may hold. */
export const ATTRIBUTION_LIMITS = { kind: 32, id: 128, label: 200, message: 2000 } as const;

// Every control character (C0 with \r, DEL, C1). A message may span lines:
// \n and \t stay allowed there, nowhere else. A lone surrogate is not text
// Postgres can store.
const CONTROL = /\p{Cc}/u;
const MESSAGE_CONTROL = /[^\P{Cc}\n\t]/u;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
// kind, id and label are one line a UI shows as a name: no bidi embedding,
// override or isolate (U+202A-U+202E, U+2066-U+2069), which can make one
// name read as another, and no line or paragraph separator (U+2028, U+2029).
const NAME_FORMAT = /[\u202A-\u202E\u2066-\u2069\u2028\u2029]/;
// A value is not blank: at least one code point is left after taking out
// every control (Cc), format (Cf), surrogate (Cs) and private-use (Co) code
// point, every separator (Z), and five that are a letter or a symbol by
// category and blank by design: the Hangul fillers U+115F, U+1160, U+3164
// and U+FFA0 and the blank braille pattern U+2800. A zero-width space, a
// word joiner or a soft hyphen alone is blank, as spaces alone are. Beside
// another code point they stay allowed: names and emoji use the direction
// marks (U+200E, U+200F, U+061C) and the joiners (U+200C, U+200D). The
// categories named are stable across Unicode versions, so the rule does not
// change with the runtime's Unicode tables; any other code point counts,
// including a mark that shows nothing alone (U+FE0F, U+034F).
const VISIBLE = /[^\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Z}\u115F\u1160\u3164\uFFA0\u2800]/u;

type FieldRule = { control: RegExp; name: boolean };
const NAME: FieldRule = { control: CONTROL, name: true };
const MESSAGE: FieldRule = { control: MESSAGE_CONTROL, name: false };

function textField(v: unknown, field: string, max: number, rule: FieldRule): string {
  if (typeof v !== 'string') throw bad(`${field} must be a string`);
  // UTF-16 units first: a code point is 1 or 2 of them, so a string over
  // 2 * max units is over max code points, refused before it is spread.
  if (v.length > 2 * max) throw bad(`${field} must be 1 to ${max} characters`);
  const n = [...v].length;
  if (n < 1 || n > max) throw bad(`${field} must be 1 to ${max} characters`);
  if (rule.control.test(v)) throw bad(`${field} must not contain control characters`);
  if (LONE_SURROGATE.test(v)) throw bad(`${field} must be valid Unicode text`);
  if (!VISIBLE.test(v)) throw bad(`${field} must not be blank`);
  if (rule.name && NAME_FORMAT.test(v)) throw bad(`${field} must not contain bidirectional controls or line separators`);
  return v;
}

/** `on_behalf_of` as a JSON body sends it: exactly {kind, id, label}, or absent/null. */
export function parseOnBehalfOf(v: unknown, name = 'on_behalf_of'): OnBehalfOf | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) throw bad(`${name} must be an object {kind, id, label}`);
  const o = v as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => k !== 'kind' && k !== 'id' && k !== 'label');
  if (extra.length) throw bad(`${name} takes only kind, id and label, not ${extra.map((k) => JSON.stringify(k)).join(', ')}`);
  return {
    kind: textField(o.kind, `${name}.kind`, ATTRIBUTION_LIMITS.kind, NAME),
    id: textField(o.id, `${name}.id`, ATTRIBUTION_LIMITS.id, NAME),
    label: textField(o.label, `${name}.label`, ATTRIBUTION_LIMITS.label, NAME),
  };
}

/** `message` in a JSON body or a query: absent/null, or 1 to 2,000 characters, not blank (lines and tabs allowed). */
export function parseMessage(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  return textField(v, 'message', ATTRIBUTION_LIMITS.message, MESSAGE);
}

/**
 * base_id in an upload plan or commit body: the commit the upload must land
 * on. Absent (or null) is no check. Any other value than a non-empty string
 * is a 400; a string that names no commit of the volume is answered where it
 * is checked (404 commit_not_found).
 */
export function baseIdField(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !v) throw bad('base_id must be a commit id');
  return v;
}

/** `on_behalf_of` and `message` from a JSON request body. */
export function attributionFromBody(body: Record<string, unknown>): Attribution {
  return { onBehalfOf: parseOnBehalfOf(body.on_behalf_of), message: parseMessage(body.message) };
}

/**
 * The same two from a query string (PUT files/content, whose body is the
 * file): on_behalf_of_kind, on_behalf_of_id and on_behalf_of_label, all three
 * or none, and message.
 */
export function attributionFromQuery(query: (name: string) => string | undefined): Attribution {
  const parts = { kind: query('on_behalf_of_kind'), id: query('on_behalf_of_id'), label: query('on_behalf_of_label') };
  const given = Object.values(parts).filter((p) => p !== undefined).length;
  if (given !== 0 && given !== 3) throw bad('on_behalf_of_kind, on_behalf_of_id and on_behalf_of_label go together: send all three or none');
  return {
    onBehalfOf: given ? {
      kind: textField(parts.kind, 'on_behalf_of_kind', ATTRIBUTION_LIMITS.kind, NAME),
      id: textField(parts.id, 'on_behalf_of_id', ATTRIBUTION_LIMITS.id, NAME),
      label: textField(parts.label, 'on_behalf_of_label', ATTRIBUTION_LIMITS.label, NAME),
    } : null,
    message: parseMessage(query('message')),
  };
}

export const hasAttribution = (a: Attribution) => a.onBehalfOf !== null || a.message !== null;

/** A shared volume keeps no commit record to put them on: refused, never dropped. */
export function assertNoSharedAttribution(a: Attribution): void {
  if (hasAttribution(a)) {
    throw new VolConflict(422, 'sharedfs_unsupported', 'a shared volume does not record on_behalf_of or message: leave them out, or write to a block volume');
  }
}

/** The mkfs directory every volume image carries at its root: kept on the image, never shown or written through the files API. */
const LOST_FOUND = 'lost+found';

/** Is this normalized (relative) path lost+found or inside it? */
export const isLostFound = (rel: string) => rel === LOST_FOUND || rel.startsWith(`${LOST_FOUND}/`);

/** Refuse a files-API write, move, copy or removal that touches lost+found. */
export function assertNotLostFound(rel: string): void {
  if (isLostFound(rel)) throw new VolConflict(400, 'bad_request', '/lost+found is reserved by the filesystem and cannot be changed through the API', { path: `/${rel}` });
}
