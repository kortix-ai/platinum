// Session recordings: what a browser created with record: true showed, as video, for later.
//
// What is recorded is what the dashboard's live view shows, the pixels of the tab the agent is on,
// taken by a recorder in the guest on its own CDP session (guest/recorder.cjs): no script in any
// page, nothing a page can detect. The guest encodes H.264 into fragmented MP4; the control plane
// reads the chunks out, seals each under the recording's own key and stores it in this region's
// bucket (recordingCollect.ts, recordingSeal.ts). A recording spans one running period of the
// browser: a pause ends it (the guest stops), and so do a handoff with block "all" (a person types
// what the agent must not see; nothing is recorded until it ends), the recording's maximum length
// or size (the next starts at once), and the browser's delete. Kept browsers.recording_retention_days
// after it ends, then erased; DELETE erases it sooner.
//
// Restricted CDP and sealed profiles record too. A restricted browser records only the tabs its CDP
// clients may see (guest/cdp-filter.cjs webTarget: public http(s), about:blank, data:), never one on
// a private address or one of Chromium's own pages, which its filter refuses them; what it records
// is pixels a restricted client may take itself (the filter keeps Page.captureScreenshot), and no
// cookie, storage or request body. A handoff with block "input" is recorded (the agent sees that
// screen too); one with block "all" is not. Who may read a browser may read its recordings
// (browsers:read); deleting one takes browsers:write.
//
// A recording's URL is revoked only by deleting the recording: until url_expires_at, anyone who
// holds it can play the MP4.
//
// A recording is read through the API, never the bucket: `url` is this API's own address for the
// MP4 with a token that expires (RECORDING_URL_TTL_S), so a <video> element, a download link or
// curl plays it without a credential, and each request opens only the sealed segments it reads.
// Byte ranges are served, so a player seeks without reading the whole file.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { and, asc, desc, eq, gte, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { browsers, browserRecordings, browserRecordingChunks } from './schema';
import { orgScope } from '../api/_helpers';
import { previewTokenSecret } from '../hmac';
import { apiOriginForRegion } from '../regions';
import { PT_REGION } from '../cpRegion';
import type { AuthCtx } from '../auth';
import { BrowserError } from './service';
import { recordingStore } from './recordingStore';
import { openDataKey, openRange, rangeOf, recordingAad } from './recordingSeal';
import { eraseRecording, type EndReason } from './recordingCollect';

type Rec = typeof browserRecordings.$inferSelect;
export const RECORDING_URL_TTL_S = 6 * 3600;
/** The public path of a recording's MP4 (server.ts mounts it before authentication). */
export const RECORDING_FILE_PATH = '/v1/browser-recordings';

const notFound = () => new BrowserError(404, 'not_found', 'recording not found');

// ── the token ───────────────────────────────────────────────────────────────

/** `rc1.<payload>.<signature>`: {r: recording, o: org, g: region, x: expiry (s)}, HMAC under a key
 *  derived from the preview secret for this use only, so it opens nothing else. */
type Claims = { r: string; o: string; g: string; x: number };
const PREFIX = 'rc1';
function key(): Buffer | null {
  const root = previewTokenSecret();
  return root ? createHmac('sha256', root).update('pt-browser-recording/v1').digest() : null;
}
const sign = (k: Buffer, payload: string) => createHmac('sha256', k).update(payload).digest('base64url');

export function mintRecordingToken(c: Claims): string {
  const k = key();
  if (!k) throw new BrowserError(503, 'browser_recording_unavailable', 'recording links are not set up on this installation');
  const payload = Buffer.from(JSON.stringify(c)).toString('base64url');
  return `${PREFIX}.${payload}.${sign(k, payload)}`;
}

export function readRecordingToken(token: string, nowSec = Math.floor(Date.now() / 1000)): Claims | null {
  const k = key();
  const parts = token.split('.');
  if (!k || parts.length !== 3 || parts[0] !== PREFIX) return null;
  const want = Buffer.from(sign(k, parts[1]!)), got = Buffer.from(parts[2]!);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const c = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Claims;
    if (typeof c.r !== 'string' || typeof c.o !== 'string' || typeof c.x !== 'number' || c.x < nowSec) return null;
    return { r: c.r, o: c.o, g: typeof c.g === 'string' ? c.g : '', x: c.x };
  } catch { return null; }
}

// ── reads ───────────────────────────────────────────────────────────────────

type BrowserState = { deleted: boolean; running: boolean };

/** What a read shows. Open = recording while its browser runs; otherwise it is ready to play. */
export function recordingView(r: Rec, b: BrowserState) {
  const open = !r.endedAt;
  const recording = open && b.running && !b.deleted;
  const endedAt = r.endedAt ?? (recording ? null : r.lastAt);
  const endReason: EndReason | null = recording ? null
    : (r.endReason as EndReason | null) ?? (b.deleted ? 'deleted' : 'paused');
  return {
    id: r.id, browser_id: r.browserId, status: recording ? 'recording' as const : 'ready' as const,
    started_at: r.startedAt.toISOString(), ended_at: endedAt?.toISOString() ?? null, end_reason: endReason,
    duration_ms: Math.max(0, (endedAt ?? r.lastAt).getTime() - r.startedAt.getTime()),
    size_bytes: r.bytes, width: r.width, height: r.height, content_type: 'video/mp4' as const,
    expires_at: (r.endedAt ? r.expiresAt : null)?.toISOString() ?? null,
  };
}
export type RecordingView = ReturnType<typeof recordingView>;

async function browserOf(auth: AuthCtx, browserId: string): Promise<{ id: string; orgId: string; state: BrowserState }> {
  const [r] = await db.select({ id: browsers.id, orgId: browsers.orgId, deletedAt: browsers.deletedAt, state: sandboxes.state, sbxDeleted: sandboxes.deletedAt })
    .from(browsers).leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    // A pooled browser (warmPool.ts) is no caller's until a create claims it.
    .where(and(eq(browsers.id, browserId), orgScope(auth, browsers), isNull(browsers.poolKey))).limit(1);
  if (!r) throw new BrowserError(404, 'not_found', 'browser not found');
  return { id: r.id, orgId: r.orgId, state: { deleted: !!r.deletedAt || !!r.sbxDeleted || r.state === 'deleted', running: r.state === 'running' } };
}

/** A browser's recordings, newest first. One whose first chunk is not stored yet is listed only
 *  while it records. */
export async function listRecordings(auth: AuthCtx, browserId: string, limit = 50, before?: string) {
  const b = await browserOf(auth, browserId);
  const rows = await db.select().from(browserRecordings)
    .where(and(eq(browserRecordings.browserId, b.id), isNull(browserRecordings.deletedAt),
      before ? lt(browserRecordings.startedAt, new Date(before)) : undefined))
    .orderBy(desc(browserRecordings.startedAt), desc(browserRecordings.id)).limit(limit + 1);
  const views = rows.slice(0, limit).map((r) => recordingView(r, b.state)).filter((v) => v.size_bytes > 0 || v.status === 'recording');
  return { rows: views, has_more: rows.length > limit };
}

/** This region's public API origin: where a recording's URL must land, since the row is here. */
const regionOrigin = () => apiOriginForRegion(PT_REGION || null).replace(/\/+$/, '');

export function recordingUrl(r: { id: string; orgId: string }, ttlS = RECORDING_URL_TTL_S): { url: string; url_expires_at: string } {
  const x = Math.floor(Date.now() / 1000) + ttlS;
  const t = mintRecordingToken({ r: r.id, o: r.orgId, g: PT_REGION, x });
  return { url: `${regionOrigin()}${RECORDING_FILE_PATH}/${r.id}.mp4?t=${encodeURIComponent(t)}`, url_expires_at: new Date(x * 1000).toISOString() };
}

/** One recording, with a URL to its MP4 once anything of it is stored. */
export async function getRecording(auth: AuthCtx, browserId: string, recordingId: string) {
  const b = await browserOf(auth, browserId);
  const [r] = await db.select().from(browserRecordings)
    .where(and(eq(browserRecordings.id, recordingId), eq(browserRecordings.browserId, b.id), isNull(browserRecordings.deletedAt))).limit(1);
  if (!r) throw notFound();
  const v = recordingView(r, b.state);
  return { ...v, ...(r.bytes > 0 ? recordingUrl(r) : { url: null, url_expires_at: null }) };
}

export async function deleteRecording(auth: AuthCtx, browserId: string, recordingId: string): Promise<{ id: string; deleted: true }> {
  const b = await browserOf(auth, browserId);
  const [r] = await db.select({ id: browserRecordings.id }).from(browserRecordings)
    .where(and(eq(browserRecordings.id, recordingId), eq(browserRecordings.browserId, b.id), isNull(browserRecordings.deletedAt))).limit(1);
  if (!r) throw notFound();
  await eraseRecording(r.id);
  return { id: r.id, deleted: true };
}

// ── the MP4 ─────────────────────────────────────────────────────────────────

/** `bytes=a-b`, `bytes=a-` or `bytes=-n` against `size`: [from, to), or null for none, or 'bad'. */
export function parseRange(header: string | null | undefined, size: number): { from: number; to: number } | null | 'bad' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return 'bad';
  let from: number, to: number;
  if (!m[1]) { const n = Number(m[2]); if (n === 0) return 'bad'; from = Math.max(0, size - n); to = size; }
  else { from = Number(m[1]); to = m[2] ? Math.min(size, Number(m[2]) + 1) : size; }
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= size || from >= to) return 'bad';
  return { from, to };
}

/** At most this much of the MP4 per response without a Range: a whole download streams anyway. */
const READ_AHEAD_SEGMENTS = 16;

/**
 * GET /v1/browser-recordings/<id>.mp4?t=<token>: the MP4, whole (streamed) or a byte range. The
 * token names the recording, its org and its region; another region's request is answered by
 * that region (the caller forwards it, server.ts). 404 for anything that does not open.
 */
export async function recordingResponse(recordingId: string, token: string | null | undefined, range: string | null | undefined, download: boolean): Promise<Response> {
  const gone = () => new Response(JSON.stringify({ error: 'recording not found, or its link expired', code: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
  const c = token ? readRecordingToken(token) : null;
  if (!c || c.r !== recordingId) return gone();
  const [r] = await db.select().from(browserRecordings)
    .where(and(eq(browserRecordings.id, recordingId), eq(browserRecordings.orgId, c.o), isNull(browserRecordings.deletedAt))).limit(1);
  if (!r || !r.keyEnc || r.bytes <= 0) return gone();
  const store = recordingStore(r.bucket);
  if (!store) return new Response(JSON.stringify({ error: 'this recording\'s storage cannot be reached from here', code: 'browser_recording_unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } });
  const size = r.bytes;
  const want = parseRange(range, size);
  const headers: Record<string, string> = {
    'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=300',
    'content-disposition': `${download ? 'attachment' : 'inline'}; filename="${r.id}.mp4"`,
    'x-content-type-options': 'nosniff',
  };
  if (want === 'bad') return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } });
  const { from, to } = want ?? { from: 0, to: size };
  const aad = recordingAad(r.orgId, r.browserId, r.id);
  const key = openDataKey(r.keyEnc, aad);
  // The chunks the range touches, in order.
  const chunks = await db.select().from(browserRecordingChunks)
    .where(and(eq(browserRecordingChunks.recordingId, r.id), lt(browserRecordingChunks.offset, to),
      gte(sql`${browserRecordingChunks.offset} + ${browserRecordingChunks.bytes}`, from + 1)))
    .orderBy(asc(browserRecordingChunks.seq));
  let pos = from;
  let ci = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      try {
        if (pos >= to) { ctl.close(); return; }
        const ch = chunks[ci];
        if (!ch || ch.offset > pos) throw new Error(`recording ${r.id}: no stored chunk at byte ${pos}`);
        const a = pos - ch.offset;
        const b = Math.min(ch.bytes, to - ch.offset, a + READ_AHEAD_SEGMENTS * 64 * 1024);
        const span = rangeOf(ch.bytes, a, b);
        const sealed = await store.getRange(ch.key, span.start, span.end);
        ctl.enqueue(new Uint8Array(openRange(key, aad, ch.seq, ch.nonce, ch.bytes, sealed, a, b)));
        pos = ch.offset + b;
        if (b >= ch.bytes) ci++;
      } catch (e) {
        console.warn(`[browsers] recording ${r.id}: read failed: ${(e as Error).message}`);
        ctl.error(e);
      }
    },
  });
  headers['content-length'] = String(to - from);
  if (want) headers['content-range'] = `bytes ${from}-${to - 1}/${size}`;
  return new Response(body, { status: want ? 206 : 200, headers });
}
