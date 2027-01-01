// Session recordings, the control plane's work on them (recordings.ts serves them): starting the
// recorder in a create, holding it for a pause or a handoff, reading its chunks out of the guest
// into the bucket, settling recordings whose browser stopped under them, and the retention sweep.
// Never imports service.ts (which calls in here); failures are plain Errors for the caller to word.
//
// Reading out (collect): the guest's recorder (guest/recorder.cjs) leaves each recording as a
// directory of numbered, finished MP4 chunks and a meta.json. A collect lists them, and per
// recording, in order: reads the next chunk, seals it under the recording's key (recordingSeal.ts),
// stores it, records it (the row's chunk count moves only from the number it was read at, so two
// collectors never store one chunk twice into the recording), and deletes it from the guest. Once
// the guest says the recording ended and every chunk is out, the directory goes too. Nothing in
// the guest is trusted: files are read as the recorder's user without following a link
// (recordingGuest.ts stageReadCmd); meta.json is parsed and bounded; a chunk is at most
// MAX_CHUNK_BYTES; a recording at most the size and length its browser was created with (and a
// little), ended here when it runs past them; one collect reads at most PASS_MAX_BYTES; an org
// stores at most browsers.recording_max_org_gb; and sizes billed are what was stored, copied to
// the meter's column every BILL_EVERY_MS and when the recording ends.
//
// Who collects: the region leader every COLLECT_MS for each running recorded browser; a pause and
// a delete for their own browser, right before they act, after a hold has made the recorder end
// its recording (finishRecording). One collector per browser at a time: a lease on the browser row.

import { randomBytes } from 'node:crypto';
import { ulid } from 'ulid';
import { and, eq, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { browsers, browserRecordings, browserRecordingChunks } from './schema';
import { deletePath, execInvm, listDir, readFileStream, writeFile } from '../invmAgent';
import { cfgNumber, K } from '../config';
import { recordingStore, type RecordingStore } from './recordingStore';
import { newDataKey, openDataKey, recordingAad, sealChunk, sealDataKey, sealedSize } from './recordingSeal';
import {
  CHUNK_RE, GUEST_ID_RE, HANDOFF_HOLD_MARGIN_MS, MAX_CHUNK_BYTES, MIN_CHUNK_BYTES, PLACE_FILES_CMD, PREPARE_DIR_CMD, REC_CONFIG_FILE, REC_DIR, REC_JS,
  REC_JS_FILE, RELEASE_PAUSE_HOLD_CMD, RECORDER_DEFAULTS, STAGE_DIR, chunkFile, guestDir, holdCmd, metaFile, parseMeta, readyCmd,
  recorderConfig, releaseCmd, stageReadCmd,
  type GuestMeta, type HoldReason, type RecorderSettings,
} from './recordingGuest';

type Rec = typeof browserRecordings.$inferSelect;
type BrowserRef = { id: string; orgId: string; sandboxId: string | null };
type Limits = { maxSegmentMs: number; maxSegmentBytes: number };

export { MAX_CHUNK_BYTES };
/** What a guest can make the control plane keep (its root can write any directory the recorder's
 *  would): new recordings per read-out of a browser, recordings a browser ever made, recordings an
 *  org made in the last hour (deleted ones count: deleting never makes room), guest directories
 *  looked at per read-out, and chunks taken per recording and in all per read-out. Past one, the
 *  rest waits in the guest. Mutable for the tests only. */
export const RECORDING_CAPS = { newPerPass: 8, perBrowser: 10_000, orgPerHour: 1000, dirsPerPass: 64, chunksPerRecording: 16, chunksPerPass: 64 };
/** Erased recordings' rows are removed this long after (their billing interval closed at erase). */
export const ERASED_ROW_DAYS = 90;
/** How often the leader reads every running recorded browser's chunks out. */
export const COLLECT_MS = 30_000;
/** What one collect of one browser reads out at most; the rest waits for the next pass. */
export const PASS_MAX_BYTES = 64 * 1024 * 1024;
/** How long past its maximum length a recording still open is let run before it is ended here. */
export const LIMIT_SLACK_MS = 10 * 60_000;
/** stored_bytes is copied to billed_bytes (what the meter's trigger reads) at most this often while
 *  a recording grows, and when it ends: an interval every few minutes, not one per chunk. */
export const BILL_EVERY_MS = 10 * 60_000;
const META_MAX_BYTES = 8192;
/** How long a collect may hold a browser before another may take it (renewed per chunk). */
const LEASE_S = 90;
const DAY_MS = 86_400_000;

export const END_REASONS = ['paused', 'deleted', 'handoff', 'limit', 'error'] as const;
export type EndReason = typeof END_REASONS[number];
/** The guest's reason for an end, as the API says it. A recording the guest stopped under ended
 *  with its browser: a pause (by the API, the idle timeout or the maximum run time). */
export function endReasonOf(guest: string | null): EndReason {
  switch (guest) {
    case 'paused': case 'interrupted': case 'stopped': return 'paused';
    case 'handoff': return 'handoff';
    case 'deleted': return 'deleted';
    case 'limit': return 'limit';
    default: return 'error';
  }
}

export const retentionMs = () => cfgNumber(K.BROWSERS_RECORDING_RETENTION_DAYS) * DAY_MS;

/** The recorder's settings for a browser created now (config, recordingGuest.ts RECORDER_DEFAULTS). */
export function recorderSettings(): RecorderSettings {
  return {
    ...RECORDER_DEFAULTS,
    maxFps: cfgNumber(K.BROWSERS_RECORDING_MAX_FPS),
    maxSegmentMs: cfgNumber(K.BROWSERS_RECORDING_MAX_MINUTES) * 60_000,
    maxSegmentBytes: cfgNumber(K.BROWSERS_RECORDING_MAX_MB) * 1024 * 1024,
  };
}

/** What the control plane holds a browser's recordings to: the limits it was created with (its
 *  recorder has them), else today's. Lowering the config never cuts short a recording already running. */
export const limitsOf = (stored: Limits | null | undefined): Limits => {
  const now = recorderSettings();
  return stored && stored.maxSegmentMs > 0 && stored.maxSegmentBytes > 0 ? stored : { maxSegmentMs: now.maxSegmentMs, maxSegmentBytes: now.maxSegmentBytes };
};
const orgMaxBytes = () => cfgNumber(K.BROWSERS_RECORDING_MAX_ORG_GB) * 1024 ** 3;

const exitOf = (r: { exit_code?: number } | null | undefined) => r?.exit_code ?? 1;

// ── the recorder in the guest ───────────────────────────────────────────────

/** How long a create waits for the recorder to hold its session on Chromium. */
const READY_WAIT_S = 20;

/**
 * A create with record: true, once its guest runs: the recorder's directory, settings and program
 * go in, and the create waits until it records (its session on Chromium is attached). Throws when
 * any step fails: the create fails rather than hand out a browser that does not record.
 */
export async function startRecorder(sandboxId: string, settings: RecorderSettings = recorderSettings(), restricted = false): Promise<void> {
  const prep = await execInvm(sandboxId, PREPARE_DIR_CMD, 20_000);
  if (exitOf(prep) !== 0) throw new Error('the recorder\'s directory could not be made');
  await writeFile(sandboxId, `${REC_CONFIG_FILE}.new`, Buffer.from(recorderConfig(settings, restricted)), 0o644, 15_000);
  await writeFile(sandboxId, `${REC_JS_FILE}.new`, Buffer.from(REC_JS), 0o644, 15_000);
  const placed = await execInvm(sandboxId, PLACE_FILES_CMD, 15_000);
  if (exitOf(placed) !== 0) throw new Error('the recorder could not be put in place');
  const ready = await execInvm(sandboxId, readyCmd(READY_WAIT_S), READY_WAIT_S * 1000 + 5_000);
  if (exitOf(ready) !== 0) throw new Error('the recorder did not start');
}

/**
 * The recorder held: its current recording ends, all of it in chunks, and nothing is recorded
 * until `until` (ms) or a release. Resolves true once the recorder acknowledged, or when it is not
 * running (no recorder file: nothing records); throws when it did not acknowledge in `waitS`.
 */
export async function holdRecorder(sandboxId: string, h: { until: number; reason: HoldReason; nonce: string }, waitS = 10): Promise<boolean> {
  const r = await execInvm(sandboxId, holdCmd(h, waitS), waitS * 1000 + 5_000);
  const code = exitOf(r);
  if (code === 0 || code === 2) return code === 0;
  throw new Error('the recorder did not acknowledge the hold');
}

/** Best effort: the hold removed if it is still `nonce`'s. One left behind runs out by itself. */
export async function releaseRecorder(sandboxId: string, nonce: string): Promise<void> {
  try { await execInvm(sandboxId, releaseCmd(nonce), 10_000); }
  catch (e) { console.warn(`[browsers] recording hold ${nonce} on ${sandboxId}: release failed (${(e as Error).message}); it runs out by itself`); }
}

/** Best effort, after a resume: a pause's hold left in the guest is removed (recordingGuest.ts
 *  RELEASE_PAUSE_HOLD_CMD), so the resumed browser records at once. One left behind runs out. */
export async function releasePauseHold(sandboxId: string): Promise<void> {
  try { await execInvm(sandboxId, RELEASE_PAUSE_HOLD_CMD, 10_000); }
  catch (e) { console.warn(`[browsers] recording on ${sandboxId}: the pause's hold was not released (${(e as Error).message}); it runs out by itself`); }
}

const rowsOf = (r: unknown) => (Array.isArray(r) ? r : ((r as { rows?: unknown[] })?.rows ?? [])) as any[];

/**
 * After a resume: the hold of an active handoff with block "all" written again (live.ts keeps the
 * handoff in region_state, `browser.handoff.<sandbox>`; read here so this module needs neither
 * live.ts nor service.ts), before any pause's hold is lifted. Its file outlives a pause on the
 * disk anyway; this is for a guest that lost it. Throws when it is not acknowledged: the caller then
 * leaves the pause's hold, which runs out by itself.
 */
export async function reassertHandoffHold(sandboxId: string): Promise<boolean> {
  const v = rowsOf(await db.execute(sql`SELECT value FROM region_state WHERE key = ${`browser.handoff.${sandboxId}`}`))[0]?.value;
  if (!v || v.status !== 'active' || v.block !== 'all' || typeof v.id !== 'string') return false;
  const until = Date.parse(v.expires_at) + HANDOFF_HOLD_MARGIN_MS;
  if (!(until > Date.now())) return false;
  if (!await holdRecorder(sandboxId, { until, reason: 'handoff', nonce: v.id })) return false;
  return true;
}

/** A pause's hold lasts this long, so a pause that fails does not stop the recording for good. */
const PAUSE_HOLD_MS = 120_000;

/**
 * Before a pause or a delete stops a recorded browser's guest: the recorder ends its recording,
 * and every chunk of it is read out, within `budgetMs`. Never throws: what does not make it stays
 * in the guest (a pause keeps the disk; the next run reads it out), and the stop goes ahead.
 * Returns the hold's nonce, for a release if the stop then fails.
 */
export async function finishRecording(b: BrowserRef, reason: 'paused' | 'deleted', budgetMs = 20_000): Promise<string | null> {
  if (!b.sandboxId) return null;
  const nonce = `p${ulid()}`;
  const deadline = Date.now() + budgetMs;
  try {
    await holdRecorder(b.sandboxId, { until: Date.now() + PAUSE_HOLD_MS, reason, nonce }, Math.min(10, Math.max(1, Math.floor(budgetMs / 2000))));
    await collect(b, { deadline, waitForLease: true });
  } catch (e) {
    console.warn(`[browsers] recording of ${b.id} before ${reason === 'paused' ? 'a pause' : 'a delete'}: ${(e as Error).message}`);
  }
  return nonce;
}

// ── reading out ─────────────────────────────────────────────────────────────

/** A file of the recorder's, read as its user without following a link or blocking (stageReadCmd)
 *  into a staging file of root's, which is read and removed. Over `max` bytes is refused, and so is
 *  anything but a regular file. Each read gets at most READ_MAX_MS, and never past `deadline`: no
 *  guest holds a read-out longer than that. */
export class OversizedError extends Error {}
export class NotRegularError extends Error {}
export const READ_MAX_MS = 5_000;
async function readGuestFile(sandboxId: string, path: string, max: number, deadline: number): Promise<Uint8Array> {
  const ms = Math.min(READ_MAX_MS, deadline - Date.now());
  if (ms < 1000) throw new Error(`${path}: no time left in this read-out`);
  const stage = `${STAGE_DIR}/${randomBytes(8).toString('hex')}`;
  try {
    const staged = await execInvm(sandboxId, stageReadCmd(path, stage, max, ms / 1000), ms + 1000);
    const code = exitOf(staged);
    if (code === 3) throw new NotRegularError(`${path} is not a regular file`);
    if (code !== 0) throw new Error(`${path} could not be read (${code})`);
    const r = await readFileStream(sandboxId, stage, ms + 1000);
    if (r.size > max) { await r.body.cancel().catch(() => {}); throw new OversizedError(`${path} is over ${max} bytes`); }
    const bytes = new Uint8Array(await new Response(r.body).arrayBuffer());
    if (bytes.length !== r.size) throw new Error(`${path}: read ${bytes.length} of ${r.size} bytes`);
    return bytes;
  } finally {
    await deletePath(sandboxId, stage).catch(() => {});
  }
}

async function lease(browserId: string, wait: boolean, deadline: number): Promise<boolean> {
  for (;;) {
    const got = await db.update(browsers).set({ recordingLeaseUntil: sql`now() + make_interval(secs => ${LEASE_S})` })
      .where(and(eq(browsers.id, browserId), or(isNull(browsers.recordingLeaseUntil), lt(browsers.recordingLeaseUntil, sql`now()`))))
      .returning({ id: browsers.id });
    if (got.length) return true;
    if (!wait || Date.now() > deadline) return false;
    await Bun.sleep(250);
  }
}
const renew = (browserId: string) => db.update(browsers)
  .set({ recordingLeaseUntil: sql`now() + make_interval(secs => ${LEASE_S})` }).where(eq(browsers.id, browserId));
const unlease = (browserId: string) => db.update(browsers).set({ recordingLeaseUntil: null }).where(eq(browsers.id, browserId));

/** The guest's times, kept inside what the browser's own life allows. */
const clampTime = (t: number, notBefore: number) => Math.min(Math.max(t, notBefore), Date.now());

/** Still open past the length its browser was created with, and LIMIT_SLACK_MS more. */
const overdue = (meta: GuestMeta, startedMs: number, limits: Limits) =>
  meta.ended_at === null && startedMs + limits.maxSegmentMs + LIMIT_SLACK_MS < Date.now();

/**
 * Whether chunk `seq` of `size` bytes is one the recorder could have written: 'take' it, 'wait' for
 * the next pass, or 'bad' (the recording ends here, malformed). Under MIN_CHUNK_BYTES only a
 * recording's last chunk is (closed by its end); while it is open, its newest chunk waits, since
 * meta.json is written just after a chunk is renamed and may not say yet that the recording ended.
 */
export function verdict(meta: { chunks: number; ended_at: number | null }, seq: number, size: number): 'take' | 'wait' | 'bad' {
  if (size <= 0 || size > MAX_CHUNK_BYTES) return 'bad';
  if (size >= MIN_CHUNK_BYTES) return 'take';
  if (meta.ended_at !== null) return seq === meta.chunks - 1 ? 'take' : 'bad';
  return seq >= meta.chunks - 1 ? 'wait' : 'bad';
}

/** Recordings that match `where`, deleted ones included: deleting one never makes room. */
async function countRecordings(where: ReturnType<typeof and>): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(browserRecordings).where(where);
  return Number(r?.n ?? 0);
}

/** The row for a recording the guest names, made the first time it is seen. */
async function rowFor(b: BrowserRef, meta: GuestMeta, store: RecordingStore, browserCreated: number, limits: Limits): Promise<Rec> {
  const [have] = await db.select().from(browserRecordings)
    .where(and(eq(browserRecordings.browserId, b.id), eq(browserRecordings.guestId, meta.id))).limit(1);
  if (have) return have;
  const id = `brec_${ulid()}`;
  const started = new Date(clampTime(meta.started_at, browserCreated - 60_000));
  const key = newDataKey();
  const [made] = await db.insert(browserRecordings).values({
    id, orgId: b.orgId, browserId: b.id, guestId: meta.id, startedAt: started, lastAt: started,
    width: meta.width, height: meta.height, bucket: store.bucket,
    keyEnc: sealDataKey(key, recordingAad(b.orgId, b.id, id)),
    // Until it ends: as long as it may run, and the retention after that.
    expiresAt: new Date(started.getTime() + limits.maxSegmentMs + retentionMs()),
  }).onConflictDoNothing().returning();
  if (made) return made;
  const [won] = await db.select().from(browserRecordings)
    .where(and(eq(browserRecordings.browserId, b.id), eq(browserRecordings.guestId, meta.id))).limit(1);
  if (!won) throw new Error(`recording ${meta.id} of ${b.id} could not be recorded`);
  return won;
}

export type CollectResult = { recordings: number; chunks: number; bytes: number; ended: number; skipped?: string };

/**
 * Reads out every finished chunk the browser's guest holds (the header above). `deadline`: stops
 * starting new chunks after it. `waitForLease`: waits for another collector to finish, up to the
 * deadline, instead of skipping.
 */
export async function collect(b: BrowserRef, opts: { deadline?: number; waitForLease?: boolean; maxBytes?: number } = {}): Promise<CollectResult> {
  const out: CollectResult = { recordings: 0, chunks: 0, bytes: 0, ended: 0 };
  const sid = b.sandboxId;
  if (!sid) return { ...out, skipped: 'no sandbox' };
  const store = recordingStore();
  if (!store) return { ...out, skipped: 'no object storage' };
  const deadline = opts.deadline ?? Date.now() + 120_000;
  if (!await lease(b.id, !!opts.waitForLease, deadline)) return { ...out, skipped: 'leased' };
  try {
    const ls = await listDir(sid, REC_DIR);
    if (!ls?.ok) return { ...out, skipped: 'no recordings in the guest' };
    const [brow] = await db.select({ createdAt: browsers.createdAt, limits: browsers.recordingLimits }).from(browsers).where(eq(browsers.id, b.id)).limit(1);
    const browserCreated = brow?.createdAt.getTime() ?? 0;
    const limits = limitsOf(brow?.limits);
    const cap = limits.maxSegmentBytes * 1.1;
    const [org] = await db.select({ stored: sql<string>`coalesce(sum(${browserRecordings.storedBytes}), 0)` }).from(browserRecordings)
      .where(and(eq(browserRecordings.orgId, b.orgId), isNull(browserRecordings.deletedAt)));
    const orgCap = orgMaxBytes();
    let orgStored = Number(org?.stored ?? 0), passBytes = 0;
    const ids = (ls.entries ?? []).filter((e) => e.is_dir && GUEST_ID_RE.test(e.name)).map((e) => e.name).sort().slice(0, RECORDING_CAPS.dirsPerPass);
    let made = 0, passChunks = 0, browserLive: number | null = null, orgLastHour: number | null = null;
    pass: for (const gid of ids) {
      if (Date.now() > deadline) break;
      // No meta.json yet: a directory the recorder is making (it writes one at once); next pass. One
      // that is not a regular file (a FIFO) is not the recorder's: the directory goes.
      const metaBytes = await readGuestFile(sid, metaFile(gid), META_MAX_BYTES, deadline).catch((e) => e as Error);
      if (metaBytes instanceof NotRegularError) { console.warn(`[browsers] recording ${gid} of ${b.id}: ${metaBytes.message}; removed from the guest`); await deletePath(sid, guestDir(gid), true); continue; }
      if (metaBytes instanceof Error) continue;
      const meta = parseMeta(Buffer.from(metaBytes).toString('utf8'), gid);
      // The recorder writes meta.json whole (renamed into place): one that does not read is not its.
      if (!meta) { console.warn(`[browsers] recording ${gid} of ${b.id}: its meta.json does not read; removed from the guest`); await deletePath(sid, guestDir(gid), true); continue; }
      const files = await listDir(sid, guestDir(gid));
      const sizes = new Map<number, number>();
      for (const e of files?.entries ?? []) if (!e.is_dir && CHUNK_RE.test(e.name)) sizes.set(Number(e.name.slice(0, 6)), e.size);
      const [found] = await db.select().from(browserRecordings)
        .where(and(eq(browserRecordings.browserId, b.id), eq(browserRecordings.guestId, meta.id))).limit(1);
      let rec: Rec;
      if (found) rec = found;
      else {
        // A recording is kept from its first chunk (the recorder writes one within CHUNK_MS of its
        // first frame). One that ended with none has nothing to keep; one still without one waits.
        if (meta.chunks === 0 || !sizes.has(0)) {
          if (meta.ended_at !== null) await deletePath(sid, guestDir(gid), true);
          continue;
        }
        const first = verdict(meta, 0, sizes.get(0)!);
        if (first === 'wait') continue;
        if (first === 'bad') { console.warn(`[browsers] recording ${gid} of ${b.id}: its first chunk is ${sizes.get(0)} bytes; removed from the guest`); await deletePath(sid, guestDir(gid), true); continue; }
        if (overdue(meta, clampTime(meta.started_at, browserCreated - 60_000), limits)) {
          console.warn(`[browsers] recording ${gid} of ${b.id}: first seen still open past its ${Math.round(limits.maxSegmentMs / 60_000)} min; removed from the guest`);
          await deletePath(sid, guestDir(gid), true);
          continue;
        }
        // What a guest can make the control plane keep is bounded (RECORDING_CAPS): the rest waits.
        if (made >= RECORDING_CAPS.newPerPass) { out.skipped = 'new recordings per read-out'; continue; }
        browserLive ??= await countRecordings(eq(browserRecordings.browserId, b.id));
        if (browserLive >= RECORDING_CAPS.perBrowser) {
          console.warn(`[browsers] recording read-out of ${b.id}: it made ${browserLive} recordings, its cap; new ones wait in the guest`);
          out.skipped = 'recordings per browser'; break pass;
        }
        orgLastHour ??= await countRecordings(and(eq(browserRecordings.orgId, b.orgId), sql`${browserRecordings.createdAt} > now() - interval '1 hour'`));
        if (orgLastHour >= RECORDING_CAPS.orgPerHour) {
          console.warn(`[browsers] recording read-out of ${b.id}: org ${b.orgId} made ${orgLastHour} recordings in the last hour, its cap; new ones wait in the guest`);
          out.skipped = 'new recordings per org per hour'; break pass;
        }
        rec = await rowFor(b, meta, store, browserCreated, limits);
        made++; browserLive++; orgLastHour++;
      }
      out.recordings++;
      // Deleted (DELETE, or its retention) while part of it was still in the guest: the rest goes too.
      if (rec.deletedAt || !rec.keyEnc) { await deletePath(sid, guestDir(gid), true); continue; }
      // Ended here (past its size or length) while the guest still writes it: the rest is not taken.
      if (rec.endedAt && meta.ended_at === null && (rec.endReason === 'error' || rec.endReason === 'limit')) { await deletePath(sid, guestDir(gid), true); continue; }
      let cut = false;
      const endHere = async (why: string, reason: 'limit' | 'error') => {
        console.warn(`[browsers] recording ${rec.id} of ${b.id}: ${why}; the recording ends here`);
        await db.update(browserRecordings).set({ endedAt: rec.lastAt, endReason: reason, expiresAt: new Date(rec.lastAt.getTime() + retentionMs()), updatedAt: new Date() })
          .where(and(eq(browserRecordings.id, rec.id), isNull(browserRecordings.endedAt)));
        await deletePath(sid, guestDir(gid), true);
        cut = true;
      };
      const aad = recordingAad(rec.orgId, rec.browserId, rec.id);
      const key = openDataKey(rec.keyEnc, aad);
      // Still open well past the length it was created with, whatever its chunks: a recorder that
      // does not end it. Checked before any chunk, so a missing or waiting one cannot keep it open.
      if (overdue(meta, rec.startedAt.getTime(), limits)) {
        await endHere(`still open ${Math.round((Date.now() - rec.startedAt.getTime()) / 60_000)} min after it started, past its ${Math.round(limits.maxSegmentMs / 60_000)} min`, 'limit');
        await billStored(rec.id);
        continue;
      }
      let taken = 0;
      while (sizes.has(rec.chunks) && Date.now() <= deadline) {
        const seq = rec.chunks;
        const size = sizes.get(seq)!;
        if (taken >= RECORDING_CAPS.chunksPerRecording) break;
        if (passChunks >= RECORDING_CAPS.chunksPerPass) break pass;
        const v = verdict(meta, seq, size);
        if (v === 'wait') break;
        if (v === 'bad') { await endHere(`chunk ${seq} is ${size} bytes, under ${MIN_CHUNK_BYTES} and not its last`, 'error'); break; }
        if (size <= 0 || size > MAX_CHUNK_BYTES || rec.bytes + size > cap) { await endHere(`chunk ${seq} is ${size} bytes (recording at ${rec.bytes})`, 'error'); break; }
        if (passBytes >= (opts.maxBytes ?? PASS_MAX_BYTES)) break pass;
        if (orgStored + sealedSize(size) > orgCap) {
          console.warn(`[browsers] recording read-out of ${b.id}: org ${b.orgId} stores ${orgStored} bytes of recordings, at its cap; left in the guest`);
          out.skipped = 'org storage cap';
          break pass;
        }
        let plain: Uint8Array;
        try { plain = await readGuestFile(sid, chunkFile(gid, seq), MAX_CHUNK_BYTES, deadline); }
        catch (e) {
          if (e instanceof OversizedError || e instanceof NotRegularError) { await endHere(`chunk ${seq}: ${(e as Error).message}`, 'error'); break; }
          throw e;
        }
        if (!plain.length || rec.bytes + plain.length > cap) { await endHere(`chunk ${seq} reads ${plain.length} bytes (recording at ${rec.bytes})`, 'error'); break; }
        const read = verdict(meta, seq, plain.length);
        if (read === 'wait') break;
        if (read === 'bad') { await endHere(`chunk ${seq} reads ${plain.length} bytes, under ${MIN_CHUNK_BYTES} and not its last`, 'error'); break; }
        const { sealed, nonce } = sealChunk(key, aad, seq, plain);
        const objectKey = store.keyFor(rec.orgId, rec.browserId, rec.id, seq);
        await store.put(objectKey, sealed);
        const moved = await db.transaction(async (tx) => {
          const [r] = await tx.update(browserRecordings).set({
            chunks: sql`${browserRecordings.chunks} + 1`, bytes: sql`${browserRecordings.bytes} + ${plain.length}`,
            storedBytes: sql`${browserRecordings.storedBytes} + ${sealed.length}`, updatedAt: new Date(),
          }).where(and(eq(browserRecordings.id, rec.id), eq(browserRecordings.chunks, seq), isNull(browserRecordings.deletedAt))).returning();
          if (!r) return null;
          await tx.insert(browserRecordingChunks).values({
            recordingId: rec.id, seq, key: objectKey, offset: rec.bytes, bytes: plain.length, storedBytes: sealed.length, nonce,
          });
          return r;
        });
        if (!moved) {
          // Another collector stored it first, or the recording was deleted meanwhile.
          await store.delete(objectKey).catch(() => {});
          const [fresh] = await db.select().from(browserRecordings).where(eq(browserRecordings.id, rec.id)).limit(1);
          if (!fresh || fresh.deletedAt || fresh.chunks === seq) break;
          rec = fresh;
          continue;
        }
        rec = moved;
        out.chunks++; out.bytes += plain.length;
        passBytes += plain.length; orgStored += sealed.length; passChunks++; taken++;
        await deletePath(sid, chunkFile(gid, seq));
        await renew(b.id);
      }
      // What the guest last wrote is what a reader can play up to, once its chunks are all out.
      if (!cut && rec.chunks >= meta.chunks) {
        const notBefore = rec.startedAt.getTime();
        const lastAt = new Date(clampTime(meta.ended_at ?? meta.at, notBefore));
        const ended = meta.ended_at !== null;
        await db.update(browserRecordings).set({
          lastAt, width: meta.width ?? rec.width, height: meta.height ?? rec.height, updatedAt: new Date(),
          ...(ended ? { endedAt: lastAt, endReason: endReasonOf(meta.end_reason), expiresAt: new Date(lastAt.getTime() + retentionMs()) } : {}),
        }).where(eq(browserRecordings.id, rec.id));
        if (ended) { out.ended++; await billStored(rec.id); await deletePath(sid, guestDir(gid), true); }
      }
      if (cut) await billStored(rec.id);
    }
    return out;
  } finally {
    await unlease(b.id).catch(() => {});
  }
}

/**
 * stored_bytes copied to billed_bytes, which the meter's trigger reads (migration 0229): for one
 * recording whenever they differ (`id`, at its end), else for every recording that differs and
 * ended, never billed, or last billed BILL_EVERY_MS ago. A growing recording opens a billing
 * interval every few minutes, not one per chunk.
 */
export async function billStored(id?: string): Promise<number> {
  const r = await db.update(browserRecordings).set({ billedBytes: sql`${browserRecordings.storedBytes}`, billedAt: new Date() })
    .where(and(isNull(browserRecordings.deletedAt), sql`${browserRecordings.billedBytes} <> ${browserRecordings.storedBytes}`,
      id ? eq(browserRecordings.id, id)
        : or(isNotNull(browserRecordings.endedAt), isNull(browserRecordings.billedAt), lt(browserRecordings.billedAt, sql`now() - make_interval(secs => ${BILL_EVERY_MS / 1000})`))))
    .returning({ id: browserRecordings.id });
  return r.length;
}

// ── recordings whose browser stopped under them ─────────────────────────────

/**
 * A recording still open whose browser no longer runs ended with it: at the last byte stored, as
 * `paused`, or `deleted` once the browser is. A paused browser's guest may still hold its last
 * chunk; the next run reads it out and the recording grows by it. One with nothing stored is left
 * for that run, or marked deleted once its browser is. `browserId`: that browser only.
 */
export async function settleOpen(browserId?: string): Promise<number> {
  const rows = await db.select({ rec: browserRecordings, state: sandboxes.state, sbxDeleted: sandboxes.deletedAt, browserDeleted: browsers.deletedAt })
    .from(browserRecordings)
    .innerJoin(browsers, eq(browsers.id, browserRecordings.browserId))
    .leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(isNull(browserRecordings.endedAt), isNull(browserRecordings.deletedAt), browserId ? eq(browserRecordings.browserId, browserId) : undefined))
    .limit(500);
  let n = 0;
  for (const { rec, state, sbxDeleted, browserDeleted } of rows) {
    const gone = !!browserDeleted || !!sbxDeleted || state === 'deleted' || state === null;
    if (!gone && state === 'running') continue;
    const now = new Date();
    if (rec.chunks === 0) {
      if (!gone) continue;
      await db.update(browserRecordings).set({ endedAt: rec.lastAt, endReason: 'deleted', deletedAt: now, keyEnc: null, updatedAt: now })
        .where(and(eq(browserRecordings.id, rec.id), isNull(browserRecordings.endedAt)));
    } else {
      await db.update(browserRecordings).set({
        endedAt: rec.lastAt, endReason: gone ? 'deleted' : 'paused', expiresAt: new Date(rec.lastAt.getTime() + retentionMs()), updatedAt: now,
      }).where(and(eq(browserRecordings.id, rec.id), isNull(browserRecordings.endedAt)));
    }
    n++;
  }
  return n;
}

// ── deletion ────────────────────────────────────────────────────────────────

/** Erases a recording: its key first (the video is unreadable from then on, wherever a copy is),
 *  then its chunks' objects, each chunk's row going only once its object has. The row stays,
 *  deleted, with nothing to open; what could not be deleted is retried by the sweep. */
export async function eraseRecording(id: string): Promise<boolean> {
  const now = new Date();
  const [r] = await db.update(browserRecordings).set({ deletedAt: now, keyEnc: null, updatedAt: now, endedAt: sql`coalesce(${browserRecordings.endedAt}, ${browserRecordings.lastAt})` })
    .where(and(eq(browserRecordings.id, id), isNull(browserRecordings.deletedAt))).returning({ id: browserRecordings.id, bucket: browserRecordings.bucket });
  if (!r) return false;
  await purgeChunks(id, r.bucket);
  return true;
}

/** A deleted recording's objects deleted, and the row of each that went. Returns how many are left. */
export async function purgeChunks(id: string, bucket: string): Promise<number> {
  const chunks = await db.select({ seq: browserRecordingChunks.seq, key: browserRecordingChunks.key }).from(browserRecordingChunks)
    .where(eq(browserRecordingChunks.recordingId, id));
  const store = recordingStore(bucket);
  if (!store) {
    if (chunks.length) console.warn(`[browsers] recording ${id}: no credentials for bucket ${bucket} here; its key is erased, its ${chunks.length} objects wait`);
    return chunks.length;
  }
  let left = 0;
  for (const c of chunks) {
    try {
      await store.delete(c.key);
      await db.delete(browserRecordingChunks).where(and(eq(browserRecordingChunks.recordingId, id), eq(browserRecordingChunks.seq, c.seq)));
    } catch (e) {
      left++;
      console.warn(`[browsers] recording ${id}: delete of ${c.key} failed (${(e as Error).message}); its key is erased, the sweep tries again`);
    }
  }
  return left;
}

/** Recordings ended longer ago than their retention, erased; deleted ones whose objects are not all
 *  gone, tried again. At most `limit` of each per pass. */
export async function sweepExpired(now = new Date(), limit = 200): Promise<number> {
  const due = await db.select({ id: browserRecordings.id }).from(browserRecordings)
    .where(and(isNull(browserRecordings.deletedAt), isNotNull(browserRecordings.endedAt), lt(browserRecordings.expiresAt, now)))
    .limit(limit);
  let n = 0;
  for (const { id } of due) if (await eraseRecording(id).catch((e) => { console.warn(`[browsers] recording ${id}: retention erase failed: ${(e as Error).message}`); return false; })) n++;
  if (n) console.log(`[browsers] erased ${n} recording(s) past their retention`);
  const leftover = await db.select({ id: browserRecordings.id, bucket: browserRecordings.bucket }).from(browserRecordings)
    .where(and(isNotNull(browserRecordings.deletedAt),
      sql`exists (select 1 from ${browserRecordingChunks} c where c.recording_id = ${browserRecordings.id})`))
    .limit(limit);
  for (const r of leftover) await purgeChunks(r.id, r.bucket).catch((e) => console.warn(`[browsers] recording ${r.id}: purge failed: ${(e as Error).message}`));
  // Erased long ago, nothing left: the row goes (its billing interval closed when it was erased).
  await db.execute(sql`DELETE FROM browser_recordings WHERE id IN (
    SELECT r.id FROM browser_recordings r WHERE r.deleted_at < ${new Date(now.getTime() - ERASED_ROW_DAYS * DAY_MS).toISOString()}::timestamptz
      AND NOT EXISTS (SELECT 1 FROM browser_recording_chunks c WHERE c.recording_id = r.id) LIMIT ${limit})`);
  return n;
}

// ── the leader's keeper ─────────────────────────────────────────────────────

/** Browsers read out at once per pass. */
const COLLECT_CONCURRENCY = 4;
const SWEEP_EVERY_MS = 10 * 60_000;

/** One pass: every running recorded browser of this region read out, open recordings of stopped
 *  browsers settled. */
export async function collectPass(): Promise<{ browsers: number; chunks: number; settled: number }> {
  const rows = await db.select({ id: browsers.id, orgId: browsers.orgId, sandboxId: browsers.sandboxId }).from(browsers)
    .innerJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId))
    .where(and(eq(browsers.record, true), isNull(browsers.deletedAt), isNotNull(browsers.readyAt), eq(sandboxes.state, 'running'), isNull(sandboxes.deletedAt)));
  // A pool of COLLECT_CONCURRENCY workers, each taking the next browser when it is done: a browser
  // that is slow to read (each read is capped, readGuestFile) holds one worker, not a whole batch.
  let chunks = 0, next = 0;
  const worker = async () => {
    while (next < rows.length) {
      const b = rows[next++]!;
      const r = await collect(b, { deadline: Date.now() + COLLECT_MS })
        .catch((e) => { console.warn(`[browsers] recording read-out of ${b.id} failed: ${(e as Error).message}`); return null; });
      chunks += r?.chunks ?? 0;
    }
  };
  await Promise.all(Array.from({ length: Math.min(COLLECT_CONCURRENCY, rows.length) }, worker));
  const settled = await settleOpen();
  await billStored();
  return { browsers: rows.length, chunks, settled };
}

let keeperStarted = false;
/** Region leader only: recordings are regional, like their browsers. */
export function startRecordingKeeper(isLeader: () => boolean): void {
  if (keeperStarted) return;
  keeperStarted = true;
  let busy = false, lastSweep = 0;
  setInterval(() => {
    if (busy || !isLeader()) return;
    busy = true;
    (async () => {
      await collectPass();
      if (Date.now() - lastSweep >= SWEEP_EVERY_MS) { lastSweep = Date.now(); await sweepExpired(); }
    })().catch((e) => console.warn(`[browsers] recording keeper failed: ${(e as Error).message}`)).finally(() => { busy = false; });
  }, COLLECT_MS).unref?.();
}
