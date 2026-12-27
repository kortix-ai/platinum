// The disk between this box and the telemetry store. Every batch is a file here before anyone is told it is safe, and
// is deleted once the store has it: a store that is down, a crash and a restart are all the same case.
//
//   <dir>/<lane>/<id>.seg    a length, a JSON head, then the rows as gzipped JSON lines, sent to the store as they are
//
// A file appears whole or not at all: written beside its place, synced, renamed, and the directory synced. `id` starts
// with the time in milliseconds, so names sort by age, across restarts too.
import { closeSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync } from 'node:fs';
import { open, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { LANE, LOW_DISK_LANE, type Lane, MIN_FREE_BYTES, MiB, ORG_SHARE, SPOOL } from './limits';
import type { Kind } from './rows';

/** Why rows were not taken. The caller still has them. */
export type Reason = 'starting' | 'memory' | 'spool_full' | 'disk' | 'stopping';
export class Refused extends Error {
  constructor(readonly reason: Reason) { super(`telemetry rows refused: ${reason}`); this.name = 'Refused'; }
}

export type Count = { org: string; app: string; rows: number; bytes: number };
export type Head = {
  kind: Kind;
  /** The same for every try, so a store that has it already does not take it again. */
  token: string;
  /** When its first row was handed over, in ms. */
  since: number;
  rows: number;
  counts: Count[];
  notes: unknown[];
};
export type Segment = {
  id: string; lane: Lane; kind: Kind; rows: number;
  /** When it was written, and when its first row was handed over, in ms. */
  at: number; since: number;
  /** The file's size, and where its rows begin. */
  bytes: number; from: number;
  /** Its bytes by org, in a lane where an org has a share. */
  orgs: Map<string, number>;
  /** Tries the store answered with a refusal of this batch, and whether the next one ends it (process.ts). */
  refused: number; last: boolean;
  /** On its way to the store: not the one to make room. */
  sending: boolean;
};

const LANES = Object.keys(SPOOL) as Lane[];
const HEAD_MAX = 4 * MiB;

export type SpoolOptions = {
  dir: string;
  limits?: typeof SPOOL;
  /** Free bytes on the disk. */
  free?: () => Promise<number>;
  /** A segment made room for a newer one, or could not be read. */
  dropped: (head: Head | null, kind: Kind | null, why: 'spool_full' | 'damaged') => void;
};

export class Spool {
  private lanes = new Map<Lane, Segment[]>();
  private bytes = new Map<Lane, number>();
  private orgs = new Map<string, number>();
  private freeAt = 0;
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
        if (!f.endsWith('.seg')) { rmSync(join(dir, f), { force: true }); continue; }
        const id = f.slice(0, -4), path = join(dir, f);
        const h = readHead(path);
        if (!h || LANE[h.head.kind] !== lane) { rmSync(path, { force: true }); o.dropped(null, h?.head.kind ?? null, 'damaged'); continue; }
        this.enter(segment(id, lane, h.head, statSync(path).size, h.from));
      }
    }
  }

  private enter(s: Segment): void {
    this.lanes.get(s.lane)!.push(s);
    this.bytes.set(s.lane, this.bytes.get(s.lane)! + s.bytes);
    for (const [org, b] of s.orgs) this.orgs.set(`${s.lane}\0${org}`, (this.orgs.get(`${s.lane}\0${org}`) ?? 0) + b);
  }

  private leave(s: Segment): void {
    const list = this.lanes.get(s.lane)!, i = list.indexOf(s);
    if (i < 0) return;
    list.splice(i, 1);
    this.bytes.set(s.lane, this.bytes.get(s.lane)! - s.bytes);
    for (const [org, b] of s.orgs) {
      const left = (this.orgs.get(`${s.lane}\0${org}`) ?? 0) - b;
      if (left > 0) this.orgs.set(`${s.lane}\0${org}`, left); else this.orgs.delete(`${s.lane}\0${org}`);
    }
  }

  /** Oldest first. */
  waiting(lane: Lane): readonly Segment[] { return this.lanes.get(lane)!; }
  used(lane: Lane): { bytes: number; files: number; limit: number } {
    return { bytes: this.bytes.get(lane)!, files: this.lanes.get(lane)!.length, limit: this.limits[lane].bytes };
  }

  private async capacity(lane: Lane): Promise<number> {
    if (Date.now() - this.freeAt > 5_000) {
      this.freeAt = Date.now();
      try { this.lowDisk = await (this.o.free ?? (async () => { const s = await statfs(this.o.dir); return s.bavail * s.bsize; }))() < MIN_FREE_BYTES; } catch { this.lowDisk = true; }
    }
    const cap = this.limits[lane].bytes;
    return this.lowDisk ? Math.min(cap, Math.max(LOW_DISK_LANE, this.bytes.get(lane)!)) : cap;
  }

  /** Whether a lane that refuses would take more of this org now. Asked before any work is done for it. */
  async full(lane: Lane, org: string): Promise<boolean> {
    if (this.limits[lane].full === 'drop_oldest') return false;
    const held = this.bytes.get(lane)!;
    return held >= await this.capacity(lane) || this.lanes.get(lane)!.length >= this.limits[lane].files
      || (this.orgs.get(`${lane}\0${org}`) ?? 0) >= this.limits[lane].bytes * ORG_SHARE;
  }

  /** Resolves once the batch would survive a power cut. Throws Refused, and then nothing of it is kept. */
  async add(id: string, head: Head, gz: Uint8Array): Promise<Segment> {
    const lane = LANE[head.kind], limit = this.limits[lane];
    const text = Buffer.from(JSON.stringify(head));
    const size = Buffer.alloc(4); size.writeUInt32LE(text.length);
    const s = segment(id, lane, head, 4 + text.length + gz.length, 4 + text.length);
    const cap = await this.capacity(lane), list = this.lanes.get(lane)!;
    while (this.bytes.get(lane)! + s.bytes > cap || list.length >= limit.files) {
      const oldest = list.find((x) => !x.sending);
      if (limit.full === 'refuse' || !oldest) throw new Refused('spool_full');
      const h = this.head(oldest);
      await this.remove(oldest);
      this.o.dropped(h, oldest.kind, 'spool_full');
    }
    const path = this.path(s), tmp = `${path}.tmp`;
    try {
      const f = await open(tmp, 'w', 0o600);
      try { await f.writev([size, text, gz]); await f.sync(); } finally { await f.close(); }
      await rename(tmp, path);
      const d = await open(join(this.o.dir, lane), 'r');
      try { await d.sync(); } finally { await d.close(); }
    } catch (e: any) {
      await rm(tmp, { force: true }).catch(() => {}); await rm(path, { force: true }).catch(() => {});
      console.warn(`[telemetry] a batch could not be written to the spool: ${e?.code ?? e?.name}`);
      throw new Refused('disk');
    }
    this.enter(s);
    return s;
  }

  path(s: Segment): string { return join(this.o.dir, s.lane, `${s.id}.seg`); }
  head(s: Segment): Head | null { return readHead(this.path(s))?.head ?? null; }
  /** The rows as they go to the store, read from the disk as they are sent. */
  body(s: Segment): Blob { return Bun.file(this.path(s)).slice(s.from, s.bytes); }
  async remove(s: Segment): Promise<void> { this.leave(s); await rm(this.path(s), { force: true }); }
}

function segment(id: string, lane: Lane, head: Head, bytes: number, from: number): Segment {
  const orgs = new Map<string, number>();
  if (SPOOL[lane].full === 'refuse') {
    const all = head.counts.reduce((n, c) => n + c.bytes, 0) || 1;
    for (const c of head.counts) orgs.set(c.org, (orgs.get(c.org) ?? 0) + Math.ceil(bytes * c.bytes / all));
  }
  return { id, lane, kind: head.kind, rows: head.rows, at: Number(id.split('-')[0]), since: head.since, bytes, from, orgs, refused: 0, last: false, sending: false };
}

function readHead(path: string): { head: Head; from: number } | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const size = Buffer.alloc(4);
    if (readSync(fd, size, 0, 4, 0) !== 4) return null;
    const n = size.readUInt32LE();
    if (!n || n > HEAD_MAX) return null;
    const text = Buffer.alloc(n);
    if (readSync(fd, text, 0, n, 4) !== n) return null;
    const head = JSON.parse(text.toString()) as Head;
    return LANE[head.kind] && Array.isArray(head.counts) && Array.isArray(head.notes) ? { head, from: 4 + n } : null;
  } catch { return null; } finally { if (fd !== null) closeSync(fd); }
}
