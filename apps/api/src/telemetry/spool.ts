// The disk between this box and the telemetry store. Every batch is a file here before anyone is told it is safe, and
// is deleted once the store has it: a store that is down, a crash and a restart are all the same case.
//
//   <dir>/<lane>/<id>.seg    the head's length and checksum, a JSON head, then the rows as gzipped JSON lines, sent to
//                            the store as they are; the head has their length and checksum
//
// A file appears whole or not at all: written beside its place, synced, renamed, and the directory synced. One that is
// not as it was written is deleted and counted, never sent and never in the way of the others. `id` starts with the time
// in milliseconds, so names sort by age, across restarts too.
import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync } from 'node:fs';
import { open, rename, rm, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { crc32 } from 'node:zlib';
import { LANE, LOW_DISK_LANE, type Lane, MIN_FREE_BYTES, MiB, ORG_SHARE, SPOOL } from './limits';
import type { Kind } from './rows';

/** Why rows were not taken. The caller still has them. `org_full`: their org has its share of the disk, others still fit. */
export type Reason = 'starting' | 'memory' | 'spool_full' | 'org_full' | 'disk' | 'stopping';
export class Refused extends Error {
  constructor(readonly reason: Reason) { super(`telemetry rows refused: ${reason}`); this.name = 'Refused'; }
}
/** Is it over in seconds, so that whoever waits can bring the rows again? A full disk stays full for longer. */
export const passes = (e: unknown): boolean => e instanceof Refused && (e.reason === 'starting' || e.reason === 'stopping' || e.reason === 'memory');

export type Count = { org: string; app: string; rows: number; bytes: number };
export type Head = {
  kind: Kind;
  /** The same for every try, so a store that has it already does not take it again. */
  token: string;
  /** When its first row was handed over, in ms. */
  since: number;
  rows: number;
  counts: Count[];
  /** What callers attached, each to its rows [from, to), and whose call it was. */
  notes: { note: unknown; org: string; from: number; to: number }[];
  /** What the control planes were told of the messages in it. */
  answers: Answer[];
};
/** A message of a control plane, `key` its sender and kind and `n` its number, and how many of its rows were taken. */
export type Answer = { key: string; n: number; taken: number };
type Written = Head & Body;
export type Segment = {
  id: string; lane: Lane; kind: Kind; rows: number;
  /** When it was written, and when its first row was handed over, in ms. */
  at: number; since: number;
  /** The file's size, and where its rows begin. */
  bytes: number; from: number;
  /** Tries the store answered with a refusal of this batch, and whether the next one ends it (process.ts). */
  refused: number; last: boolean;
  /** On its way to the store, or done with and about to be deleted: not the one to make room, and not one to send. */
  sending: boolean;
};

const LANES = Object.keys(SPOOL) as Lane[];
/** What a head may be, for whoever writes one as for whoever reads it. */
export const HEAD_MAX = 8 * MiB;

export type SpoolOptions = {
  dir: string;
  limits?: typeof SPOOL;
  /** Free bytes on the disk. */
  free?: () => Promise<number>;
  /** Whether a segment may be deleted: what only its file says is written down elsewhere too. */
  spare?: (s: Segment) => boolean;
  /** Told of each segment an earlier process left, oldest first, one at a time: all their heads at once may not fit. */
  found?: (s: Segment, head: Head) => void;
  /** A segment made room for a newer one, or is not as it was written; then its head may be unreadable too. */
  dropped: (head: Head | null, lane: Lane, why: 'spool_full' | 'damaged') => void;
};

export class Spool {
  private lanes = new Map<Lane, Segment[]>();
  private bytes = new Map<Lane, number>();
  private orgs = new Map<string, number>();
  lowDisk = false;
  private limits: typeof SPOOL;

  /** Reads what an earlier process left. */
  constructor(private o: SpoolOptions) {
    this.limits = o.limits ?? SPOOL;
    for (const lane of LANES) {
      const dir = join(o.dir, lane);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const segments: Segment[] = [];
      this.lanes.set(lane, segments); this.bytes.set(lane, 0);
      for (const f of readdirSync(dir).sort()) {
        const path = join(dir, f);
        if (!f.endsWith('.seg')) { rmSync(path, { force: true }); continue; }
        let h: { head: Written; from: number } | null = null;
        try { h = readHead<Written>(path); } catch { /* the disk does not give it back */ }
        if (!h || LANE[h.head.kind] !== lane) { rmSync(path, { force: true }); o.dropped(null, lane, 'damaged'); continue; }
        const s = segment(f.slice(0, -4), lane, h.head, h.from);
        this.enter(s, h.head);
        o.found?.(s, h.head);
      }
    }
  }

  private enter(s: Segment, head: Head): void {
    this.lanes.get(s.lane)!.push(s);
    this.bytes.set(s.lane, this.bytes.get(s.lane)! + s.bytes);
    this.share(s, head, 1);
  }

  /** `head` null, because it cannot be read any more: its orgs have less room until the next start, which counts again. */
  private leave(s: Segment, head: Head | null): void {
    const list = this.lanes.get(s.lane)!, i = list.indexOf(s);
    if (i < 0) return;
    list.splice(i, 1);
    this.bytes.set(s.lane, this.bytes.get(s.lane)! - s.bytes);
    if (head) this.share(s, head, -1);
  }

  /** Adds a segment's bytes to its orgs' shares, or takes them off, in a lane where an org has one: what its apps and
   *  notes take in the head, and its part of the packed rows. */
  private share(s: Segment, head: Head, sign: 1 | -1): void {
    if (SPOOL[s.lane].full !== 'refuse') return;
    const all = head.counts.reduce((n, c) => n + c.bytes, 0) || 1, size = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
    const add = (org: string, bytes: number) => {
      const key = `${s.lane}\0${org}`, now = (this.orgs.get(key) ?? 0) + sign * bytes;
      if (now > 0) this.orgs.set(key, now); else this.orgs.delete(key);
    };
    for (const c of head.counts) add(c.org, size(c) + Math.ceil((s.bytes - s.from) * c.bytes / all));
    for (const n of head.notes) add(n.org, size(n));
  }

  /** Oldest first. */
  waiting(lane: Lane): readonly Segment[] { return this.lanes.get(lane)!; }
  used(lane: Lane): { bytes: number; files: number; limit: number } {
    return { bytes: this.bytes.get(lane)!, files: this.lanes.get(lane)!.length, limit: this.limits[lane].bytes };
  }

  /** What a lane may hold when `more` bytes are about to be written to the disk. */
  private async capacity(lane: Lane, more = 0): Promise<number> {
    try { this.lowDisk = await (this.o.free ?? (async () => { const s = await statfs(this.o.dir); return s.bavail * s.bsize; }))() - more < MIN_FREE_BYTES; } catch { this.lowDisk = true; }
    const cap = this.limits[lane].bytes;
    return this.lowDisk ? Math.min(cap, Math.max(LOW_DISK_LANE, this.bytes.get(lane)!)) : cap;
  }

  /** Whether an org has its share of a lane that refuses. Asked again as a batch is written, one after the other, so an
   *  org can be over it by one batch and never by one for each of its calls. */
  orgFull(lane: Lane, org: string): boolean {
    return this.limits[lane].full === 'refuse' && (this.orgs.get(`${lane}\0${org}`) ?? 0) >= this.limits[lane].bytes * ORG_SHARE;
  }

  /** Whether a lane that refuses would take more now. Asked before any work is done for it; add() decides. */
  async full(lane: Lane): Promise<boolean> {
    if (this.limits[lane].full === 'drop_oldest') return false;
    return this.lanes.get(lane)!.length >= this.limits[lane].files || this.bytes.get(lane)! >= await this.capacity(lane);
  }

  /** Resolves once the batch would survive a power cut. Throws, and then nothing of it is kept. One at a time. */
  async add(id: string, h: Head, gz: Uint8Array): Promise<Segment> {
    const lane = LANE[h.kind], limit = this.limits[lane], { head, front } = headed(h, gz), s = segment(id, lane, head, front.length);
    const cap = await this.capacity(lane, s.bytes), list = this.lanes.get(lane)!;
    while (this.bytes.get(lane)! + s.bytes > cap || list.length >= limit.files) {
      const oldest = list.find((x) => !x.sending && (this.o.spare?.(x) ?? true));
      if (limit.full === 'refuse' || !oldest) throw new Refused('spool_full');
      const was = this.head(oldest);
      // Nobody sends it meanwhile.
      oldest.sending = true;
      try { await this.remove(oldest, was); } catch { oldest.sending = false; throw new Refused('disk'); }
      this.o.dropped(was, lane, 'spool_full');
    }
    const path = this.path(s);
    try { await writeWhole(path, [front, gz]); } catch (e: any) {
      await rm(path, { force: true }).catch(() => {});
      console.warn(`[telemetry] a batch could not be written to the spool: ${e?.code ?? e?.name}`);
      throw new Refused('disk');
    }
    this.enter(s, head);
    return s;
  }

  path(s: Segment): string { return join(this.o.dir, s.lane, `${s.id}.seg`); }
  /** null: it is not as it was written. */
  head(s: Segment): Written | null { try { return readHead<Written>(this.path(s))?.head ?? null; } catch { return null; } }
  /** Whether the rows are as they were written. Read a little at a time; an error of the disk is thrown. */
  async whole(s: Segment, head: Written): Promise<boolean> {
    let crc = 0;
    for await (const part of this.body(s).stream()) crc = crc32(part, crc);
    return crc === head.body.crc;
  }
  /** The rows as they go to the store, read from the disk as they are sent. */
  body(s: Segment): Blob { return Bun.file(this.path(s)).slice(s.from, s.bytes); }
  /** Deletes a segment. It is in the count until its file is gone; throws when the disk does not delete it, and can be asked again. */
  async remove(s: Segment, head: Head | null): Promise<void> { await rm(this.path(s), { force: true }); this.leave(s, head); }
}

function segment(id: string, lane: Lane, head: Written, from: number): Segment {
  return { id, lane, kind: head.kind, rows: head.rows, at: Number(id.split('-')[0]), since: head.since, bytes: from + head.body.bytes, from, refused: 0, last: false, sending: false };
}

/** What a file here says of its rows beside its head: their length and checksum, as they are in it. */
export type Body = { body: { bytes: number; crc: number } };
/** The head's length and its checksum. */
const FRONT = 8;
/** `head` as a file that holds `gz` after it begins. */
export function headed<H extends object>(h: H, gz: Uint8Array): { head: H & Body; front: Buffer } {
  const head = { ...h, body: { bytes: gz.length, crc: crc32(gz) } }, text = Buffer.from(JSON.stringify(head)), front = Buffer.alloc(FRONT);
  if (text.length > HEAD_MAX) throw new RangeError(`a head is at most ${HEAD_MAX} bytes`);
  front.writeUInt32LE(text.length, 0); front.writeUInt32LE(crc32(text), 4);
  return { head, front: Buffer.concat([front, text]) };
}
/** The head of a file and where its body begins. null: not such a file, or not as it was written. Throws when the disk does not give it back. */
export function readHead<H extends Body>(path: string): { head: H; from: number } | null {
  const fd = openSync(path, 'r');
  try {
    const front = Buffer.alloc(FRONT);
    if (readSync(fd, front, 0, FRONT, 0) !== FRONT) return null;
    const n = front.readUInt32LE(0);
    if (!n || n > HEAD_MAX) return null;
    const text = Buffer.alloc(n);
    if (readSync(fd, text, 0, n, FRONT) !== n || crc32(text) !== front.readUInt32LE(4)) return null;
    const head = JSON.parse(text.toString()) as H;
    return fstatSync(fd).size === FRONT + n + head.body.bytes ? { head, from: FRONT + n } : null;
  } finally { closeSync(fd); }
}

/** Writes all of `parts`. A write may take less than it is given, and only its answer says so. */
export async function writeAll(f: { write(b: Uint8Array, at: number): Promise<{ bytesWritten: number }> }, parts: readonly Uint8Array[]): Promise<void> {
  for (const p of parts) for (let at = 0; at < p.length;) {
    const { bytesWritten } = await f.write(p, at);
    if (!bytesWritten) throw new Error('the disk took nothing');
    at += bytesWritten;
  }
}

/** Once it resolves the file is there, whole, and survives a power cut. If it throws, what was there before still is, or
 *  the new one is. */
export async function writeWhole(path: string, parts: readonly Uint8Array[]): Promise<void> {
  const tmp = `${path}.tmp`;
  try {
    const f = await open(tmp, 'w', 0o600);
    try { await writeAll(f, parts); await f.sync(); } finally { await f.close(); }
    await rename(tmp, path);
  } catch (e) { await rm(tmp, { force: true }).catch(() => {}); throw e; }
  const d = await open(dirname(path), 'r');
  try { await d.sync(); } finally { await d.close(); }
}
