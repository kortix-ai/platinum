// The guest half of session recording (recordings.ts): where the recorder lives in a browser's
// guest, its settings, and the commands the control plane runs there. Pure: no database, no
// network (the caller execs these).
//
// The recorder (guest/recorder.cjs) is not in the template: a template's entrypoint is capped at
// 16384 characters and holds about 15200. The create writes it into the launch directory
// (image.ts LAUNCH_DIR, root's, on the root disk so a pause keeps it) beside its settings, and the
// supervisor runs it as REC_UID, a user no other process in the guest runs as, while it is there,
// at every start of the guest. It writes its recordings into REC_DIR, which is REC_UID's and 0700:
// neither Chromium's user nor the proxy forwarder's (`nobody`, which holds the upstream proxy's
// credentials) can touch them, and nothing in the recorder holds a credential.
//
// The control plane talks to it through files (guest/recorder.cjs says what each means):
//   CTL_DIR/holds/<nonce>.json  root writes { until, reason, nonce, boot? }, one file per hold, in a
//           directory only root writes: nothing is recorded while any is in force. A pause or a
//           delete about to stop the guest puts one in place (naming this boot), and so does a
//           handoff with block "all" (naming none: it holds across pauses until the handoff ends).
//   REC_DIR/held/<nonce>  the recorder writes it once the recording that hold ended is all in chunks.
//   REC_DIR/.ready        the recorder writes it once it holds its session on Chromium.
// Root never writes into REC_DIR and never reads from it as root: chunks and meta.json are read as
// REC_UID, without following a link or blocking, regular files only (READ_JS), into CTL_DIR/stage,
// which only root writes.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CDP_FILTER_FILE, LAUNCH_DIR } from './image';

export const REC_DIR = '/var/lib/pt-recorder';
export const CTL_DIR = '/var/lib/pt-recorder-ctl';
export const HOLDS_DIR = `${CTL_DIR}/holds`;
export const STAGE_DIR = `${CTL_DIR}/stage`;
/** The recorder's user and group: a number no account in the image has (image.ts RECORDER_LOOP). */
export const REC_UID = 64999;
export const REC_JS_FILE = `${LAUNCH_DIR}/rec.js`;
export const REC_CONFIG_FILE = `${LAUNCH_DIR}/rec.json`;
const HELD_DIR = `${REC_DIR}/held`;
const READY = `${REC_DIR}/.ready`;

/** The recorder as the create writes it (guest/recorder.cjs, unchanged). */
export const REC_JS = readFileSync(join(import.meta.dir, 'guest', 'recorder.cjs'), 'utf8');

/** A recording's directory in REC_DIR: its start (ms) and four characters. */
export const GUEST_ID_RE = /^\d{13}-[0-9a-z]{4}$/;
export const CHUNK_RE = /^\d{6}\.m4s$/;
export const chunkFile = (guestId: string, seq: number) => `${REC_DIR}/${guestId}/${String(seq).padStart(6, '0')}.m4s`;
export const metaFile = (guestId: string) => `${REC_DIR}/${guestId}/meta.json`;
export const guestDir = (guestId: string) => `${REC_DIR}/${guestId}`;

/** What the recorder is told (guest/recorder.cjs DEFAULTS has the rest). */
export type RecorderSettings = {
  maxFps: number; maxWidth: number; maxHeight: number;
  maxSegmentMs: number; maxSegmentBytes: number;
};
export const RECORDER_DEFAULTS: RecorderSettings = {
  maxFps: 5, maxWidth: 1280, maxHeight: 800, maxSegmentMs: 240 * 60_000, maxSegmentBytes: 1024 * 1024 * 1024,
};
/** `restricted`: a browser with cdp_access "restricted" records only what its clients may see. */
export const recorderConfig = (s: RecorderSettings, restricted = false) =>
  JSON.stringify({ dir: REC_DIR, holdsDir: HOLDS_DIR, ...s, ...(restricted ? { restricted: true, filterFile: CDP_FILTER_FILE } : {}) });

/** The recorder cuts a chunk at 2 MiB (guest/recorder.cjs CHUNK_BYTES) after a whole fragment; one
 *  read out larger than twice that is not its, and is refused. */
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
/** The recorder closes a chunk at CHUNK_MS only once it holds this much (guest/recorder.cjs
 *  MIN_CHUNK_BYTES); only a recording's last chunk, closed by its end, may be smaller. */
export const MIN_CHUNK_BYTES = 16 * 1024;

/** Root, once per create, before the recorder is written: REC_DIR as the recorder's own, CTL_DIR
 *  and its two directories as root's. A path already there that is a link is removed, not followed. */
export const PREPARE_DIR_CMD: string[] = ['sh', '-c',
  `for d in ${REC_DIR} ${CTL_DIR}; do [ -L $d ] && rm -f $d; done;`
  + ` mkdir -p ${REC_DIR} ${HOLDS_DIR} ${STAGE_DIR} && chown -h ${REC_UID}:${REC_UID} ${REC_DIR} && chmod 700 ${REC_DIR}`
  + ` && chown -h root:root ${CTL_DIR} ${HOLDS_DIR} ${STAGE_DIR} && chmod 755 ${CTL_DIR} ${HOLDS_DIR} && chmod 700 ${STAGE_DIR}`];

/** Root: the recorder's two files moved into place from the temporary names the create wrote
 *  (`<file>.new`), the settings first, so the supervisor never starts a recorder without them. */
export const PLACE_FILES_CMD: string[] = ['sh', '-c',
  `chown root:root ${REC_CONFIG_FILE}.new ${REC_JS_FILE}.new && chmod 644 ${REC_CONFIG_FILE}.new ${REC_JS_FILE}.new`
  + ` && mv -f ${REC_CONFIG_FILE}.new ${REC_CONFIG_FILE} && mv -f ${REC_JS_FILE}.new ${REC_JS_FILE}`];

/** Waits (up to `waitS`) for the recorder to hold its session on Chromium; exits 1 if it does not. */
export function readyCmd(waitS: number): string[] {
  const n = Math.max(1, Math.ceil(waitS * 10));
  return ['sh', '-c', `i=0; while [ $i -lt ${n} ]; do [ -f ${READY} ] && exit 0; i=$((i + 1)); sleep 0.1; done; exit 1`];
}

export type HoldReason = 'paused' | 'deleted' | 'handoff';
const NONCE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** How long a handoff's hold outlives the handoff, so a clock a little behind never lifts it early. */
export const HANDOFF_HOLD_MARGIN_MS = 30_000;

/**
 * Root: the hold in place as HOLDS_DIR/<nonce>.json (written whole, then renamed, in a directory
 * only root writes), then a wait (up to `waitS`) for the recorder to acknowledge it, which it does
 * once the recording the hold ended is all in chunks. A pause's or a delete's names this boot, so
 * one left on the disk does not hold the next one; a handoff's names none. Rewriting a nonce's hold
 * replaces only that one. Exits 0 when acknowledged, 2 when the recorder is not installed (nothing
 * records), 1 on a timeout. Every value is passed as an argument, never parsed by the shell.
 */
export function holdCmd(h: { until: number; reason: HoldReason; nonce: string }, waitS: number): string[] {
  if (!NONCE_RE.test(h.nonce)) throw new Error('bad hold nonce');
  const n = Math.max(1, Math.ceil(waitS * 10));
  const boot = h.reason === 'handoff' ? '' : '$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)';
  return ['sh', '-c',
    `[ -f "$1" ] || exit 2; b=${boot}; f="$5/$4.json"; t="$5/.$4.tmp"`
    + ` && printf '{"until":%s,"reason":"%s","nonce":"%s","boot":"%s"}' "$2" "$3" "$4" "$b" >"$t" && mv -f "$t" "$f" || exit 1;`
    + ` i=0; while [ $i -lt ${n} ]; do [ -f "$6/$4" ] && exit 0; i=$((i + 1)); sleep 0.1; done; exit 1`,
    'recording-hold', REC_JS_FILE, String(Math.floor(h.until)), h.reason, h.nonce, HOLDS_DIR, HELD_DIR];
}

/** Root: that one hold removed; every other stays. */
export function releaseCmd(nonce: string): string[] {
  if (!NONCE_RE.test(nonce)) throw new Error('bad hold nonce');
  return ['sh', '-c', 'rm -f "$2/$1.json"; exit 0', 'recording-release', nonce, HOLDS_DIR];
}

/** Root, after a resume: the pauses' and deletes' holds removed; a handoff's stays. A pause that kept
 *  the guest's memory resumes the recorder with its hold still on the disk under the same boot, and
 *  it would record nothing until the hold ran out (the recorder stops honouring it itself when it
 *  sees the clock stepped; a pause too short to see is this one's). */
export const RELEASE_PAUSE_HOLD_CMD: string[] = ['sh', '-c',
  'for f in "$1"/*.json; do [ -f "$f" ] && grep -q -E \'"reason":"(paused|deleted)"\' "$f" && rm -f "$f"; done; exit 0', 'recording-resume', HOLDS_DIR];

/** The read itself, by node (the image's): the file opened without following a link and without
 *  blocking (a FIFO opens at once), anything but a regular file refused by fstat on that very
 *  descriptor (exit 3; a failed open exits 2), and at most `max` bytes and one more written out. */
export const READ_JS = "const fs=require('fs'),C=fs.constants,[f,m]=process.argv.slice(1);let fd;"
  + "try{fd=fs.openSync(f,C.O_RDONLY|C.O_NOFOLLOW|C.O_NONBLOCK)}catch{process.exit(2)}"
  + "if(!fs.fstatSync(fd).isFile())process.exit(3);const b=Buffer.alloc(Number(m)+1);let n=0,r=1;"
  + "while(n<b.length&&r>0){r=fs.readSync(fd,b,n,b.length-n,null);n+=r}let o=0;while(o<n)o+=fs.writeSync(1,b,o,n-o)";

/**
 * Root: a file of the recorder's read as REC_UID (READ_JS) into `stage` in STAGE_DIR (root's), killed
 * after `timeoutS`. `stage` is then read and removed by the caller. Exits 0, 2 (no such file, or a
 * link), 3 (not a regular file: a FIFO, a device), or 137 (killed).
 */
export function stageReadCmd(file: string, stage: string, maxBytes: number, timeoutS = 5): string[] {
  if (!file.startsWith(`${REC_DIR}/`) || file.includes('/../') || !stage.startsWith(`${STAGE_DIR}/`) || stage.includes('/../')) throw new Error('bad path');
  return ['sh', '-c',
    `umask 077; timeout -s KILL ${Math.max(1, Math.floor(timeoutS))} setpriv --reuid=${REC_UID} --regid=${REC_UID} --clear-groups -- node -e "$4" "$1" "$3" >"$2"`,
    'recording-read', file, stage, String(Math.floor(maxBytes)), READ_JS];
}

/** The meta.json the recorder keeps per recording, as far as the control plane reads it. Every
 *  value is the guest's, so each is checked and bounded before it is used. */
export type GuestMeta = {
  id: string; at: number; started_at: number; ended_at: number | null; end_reason: string | null;
  width: number | null; height: number | null; chunks: number; bytes: number;
};
const ms = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 1.5e12 && v < 4e12 ? Math.floor(v) : null);
const count = (v: unknown, max: number) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null);

export function parseMeta(text: string, guestId: string): GuestMeta | null {
  let m: any;
  try { m = JSON.parse(text); } catch { return null; }
  if (!m || typeof m !== 'object' || m.id !== guestId) return null;
  const started = ms(m.started_at), chunks = count(m.chunks, 1_000_000), bytes = count(m.bytes, 2 ** 52);
  if (started === null || chunks === null || bytes === null) return null;
  const ended = m.ended_at === null || m.ended_at === undefined ? null : ms(m.ended_at);
  if (m.ended_at != null && ended === null) return null;
  return {
    id: guestId, at: ms(m.at) ?? started, started_at: started, ended_at: ended,
    end_reason: typeof m.end_reason === 'string' ? m.end_reason.slice(0, 32) : null,
    width: count(m.width, 8192), height: count(m.height, 8192), chunks, bytes,
  };
}
