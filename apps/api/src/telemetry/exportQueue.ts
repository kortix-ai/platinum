// Log lines on their way to a place of the owner's: gathered in memory for a second, then on this box's disk until that
// place has them or they are too many or too old.
//
//   <dir>/<target>/<id>.seg    a head and gzipped lines, as in the spool (spool.ts headed). `id` starts with the time in
//                              milliseconds, so names sort by age, across restarts too
//
// Each target has its own room, and nobody waits here: push() returns at once. Every line that was pushed is taken by
// next(), or waits, or is told to `dropped` with the reason. It holds lines and never where they go.
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { crc32, gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import type { Chunk } from './exportFormats';
import { EXPORT_BODY, EXPORT_BOX, EXPORT_JOIN_MS, EXPORT_MEMORY, EXPORT_TARGET, LOW_DISK_LANE, MIN_FREE_BYTES } from './limits';
import { type Body, headed, readHead, writeWhole } from './spool';

const gzip = promisify(gzipCb), gunzip = promisify(gunzipCb);

/** Why lines are gone: no memory, no room, a day old, a disk that does not write, a file that is not as it was written. */
export type Gone = 'memory' | 'full' | 'old' | 'disk' | 'damaged';
/** `at`: when its first line came, in ms. `bytes` before gzip. `sizes`: of each chunk, so that a body can be split without reading it. */
type Head = { at: number; lines: number; bytes: number; sizes: [bytes: number, lines: number][] };
export type Waiting = Omit<Head, 'sizes'> & {
  id: string; target: string;
  /** On the disk. */
  size: number;
  /** Being sent, or added to. */
  busy: boolean;
};
type Target = { files: Waiting[]; size: number; made: boolean };
type Pending = { chunks: Chunk[]; bytes: number; lines: number; at: number };

const ID = /^[\w-]{1,64}$/;
/** Targets written at once. */
const WRITERS = 8;
const LIMITS = { target: EXPORT_TARGET, box: EXPORT_BOX, memory: EXPORT_MEMORY, body: EXPORT_BODY, lowDisk: LOW_DISK_LANE };
const sum = (chunks: readonly Chunk[], of: 'bytes' | 'lines') => chunks.reduce((n, c) => n + (of === 'lines' ? c.lines : c.bytes.length), 0);

export type ExportQueueOptions = {
  dir: string;
  /** `lines` 0: nobody knows how many. */
  dropped: (target: string, lines: number, why: Gone) => void;
  /** There is something for this target now. */
  ready?: (target: string) => void;
  limits?: Partial<typeof LIMITS>;
  /** Free bytes on the disk. */
  free?: () => Promise<number>;
  now?: () => number;
};

export class ExportQueue {
  private targets = new Map<string, Target>();
  private pending = new Map<string, Pending>();
  /** On the disk, and in memory. */
  private size = 0;
  private memory = 0;
  private lowDisk = false;
  private lastId = 0;
  private writing: Promise<void> | null = null;
  private limits: typeof LIMITS;
  private now: () => number;

  /** Reads what an earlier process left. Not for two processes at once: whoever makes it has the directory (process.ts lock). */
  constructor(private o: ExportQueueOptions) {
    this.limits = { ...LIMITS, ...o.limits };
    this.now = o.now ?? Date.now;
    mkdirSync(o.dir, { recursive: true, mode: 0o700 });
    for (const target of readdirSync(o.dir)) {
      const dir = join(o.dir, target);
      if (!ID.test(target) || !statSync(dir).isDirectory()) { rmSync(dir, { recursive: true, force: true }); continue; }
      const t = this.of(target);
      t.made = true;
      for (const f of readdirSync(dir).sort()) {
        const id = f.slice(0, -4), path = join(dir, f);
        // One that was being written as the process ended: what it was to replace is still there.
        if (!f.endsWith('.seg')) { rmSync(path, { recursive: true, force: true }); continue; }
        const w: Waiting = { id, target, at: 0, lines: 0, bytes: 0, size: 0, busy: false };
        this.lastId = Math.max(this.lastId, Number(id) || 0);
        if (this.look(w)) { t.files.push(w); t.size += w.size; this.size += w.size; } else { rmSync(path, { force: true }); o.dropped(target, 0, 'damaged'); }
      }
    }
  }

  private of(target: string): Target {
    let t = this.targets.get(target);
    if (!t) this.targets.set(target, t = { files: [], size: 0, made: false });
    return t;
  }
  private path(w: Waiting): string { return join(this.o.dir, w.target, `${w.id}.seg`); }
  /** What its file says. False: it is not as it was written. */
  private look(w: Waiting): boolean {
    try {
      const h = readHead<Head & Body>(this.path(w));
      if (h) Object.assign(w, { at: h.head.at, lines: h.head.lines, bytes: h.head.bytes, size: h.from + h.head.body.bytes });
      return !!h;
    } catch { return false; }
  }

  // ── in ───────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Takes lines for a target, or drops them. They are on the disk after the next flush(). */
  push(target: string, chunks: readonly Chunk[]): void {
    if (!ID.test(target)) throw new TypeError(`not a target: ${target}`);
    for (const c of chunks) {
      if (this.memory + c.bytes.length > this.limits.memory) { this.o.dropped(target, c.lines, 'memory'); continue; }
      let p = this.pending.get(target);
      if (!p) this.pending.set(target, p = { chunks: [], bytes: 0, lines: 0, at: this.now() });
      p.chunks.push(c); p.bytes += c.bytes.length; p.lines += c.lines;
      this.memory += c.bytes.length;
      if (p.bytes >= this.limits.body) void this.flush();
    }
  }

  /** Writes what was pushed, but for what comes while it writes, and lets go of what is too old. Call it every EXPORT_LINGER_MS, and twice at the end. */
  flush(): Promise<void> { return this.writing ??= this.write().finally(() => { this.writing = null; }); }
  private async write(): Promise<void> {
    const old = this.now() - this.limits.target.ms;
    for (const t of this.targets.values()) for (const w of t.files.filter((x) => x.at < old && !x.busy)) this.drop(w, 'old');
    if (!this.pending.size) return;
    try { this.lowDisk = await (this.o.free ?? (async () => { const s = await statfs(this.o.dir); return s.bavail * s.bsize; }))() < MIN_FREE_BYTES; } catch { this.lowDisk = true; }
    const work = [...this.pending.keys()];
    await Promise.all(Array.from({ length: Math.min(WRITERS, work.length) }, async () => { for (let t = work.shift(); t; t = work.shift()) await this.writeOut(t); }));
  }

  /** What is pending for one target, as bodies. The first goes into the target's last file if that has room and nobody has it. */
  private async writeOut(target: string): Promise<void> {
    const p = this.pending.get(target);
    if (!p) return;
    this.pending.delete(target);
    const last = this.of(target).files.at(-1);
    let into = last && !last.busy && this.now() - last.at < EXPORT_JOIN_MS ? last : null, body: Chunk[] = [], room = this.limits.body - (into?.bytes ?? 0);
    const end = async () => {
      if (body.length) await this.save(target, into, p.at, body);
      into = null; body = []; room = this.limits.body;
    };
    // Nobody takes it while the lines for it are gathered.
    if (into) into.busy = true;
    try {
      for (const c of p.chunks) {
        if (c.bytes.length > room && (body.length || into)) { if (!body.length) into!.busy = false; await end(); }
        body.push(c); room -= c.bytes.length;
      }
      await end();
    } finally { this.memory -= p.bytes; }
  }

  /** Writes them, or counts them as lost. Whatever fails, the file is free again and the sizes are right. */
  private async save(target: string, into: Waiting | null, at: number, chunks: Chunk[]): Promise<void> {
    const t = this.of(target), lines = sum(chunks, 'lines');
    /** The file they go to, once it has its place, and what they add to the sizes. */
    let w = into, more = 0;
    try {
      const before = into && await this.read(into);
      if (!before) w = into = null;
      const raw = Buffer.concat([...before ? [await gunzip(before.gz)] : [], ...chunks.map((c) => c.bytes)]);
      const h: Head = { at: into?.at ?? at, lines: (into?.lines ?? 0) + lines, bytes: raw.length, sizes: [...before?.sizes ?? [], ...chunks.map((c): [number, number] => [c.bytes.length, c.lines])] };
      const gz = await gzip(raw, { level: 3 }), { front } = headed(h, gz), size = front.length + gz.length, adds = size - (into?.size ?? 0);
      if (!this.makeRoom(t, adds, into ? 0 : 1)) { if (into) into.busy = false; this.o.dropped(target, lines, 'full'); return; }
      // It has its place, and counts, before it is there: others are written meanwhile.
      if (!w) {
        this.lastId = Math.max(this.lastId + 1, Date.now());
        t.files.push(w = { id: String(this.lastId).padStart(14, '0'), target, at, lines: 0, bytes: 0, size: 0, busy: true });
      }
      more = adds; t.size += more; this.size += more;
      if (!t.made) { mkdirSync(join(this.o.dir, target), { recursive: true, mode: 0o700 }); t.made = true; }
      await writeWhole(this.path(w), [front, gz]);
      Object.assign(w, { at: h.at, lines: h.lines, bytes: h.bytes, size });
      w.busy = false;
    } catch (e: any) {
      t.size -= more; this.size -= more;
      console.warn(`[telemetry] lines for a target could not be written to the disk: ${e?.code ?? e?.name}`);
      t.made = false;
      if (w) w.busy = false;
      // Of a file that was added to there is what was there before, or all of it.
      if (w && !into) this.forget(w); else if (w) { const was = w.size; if (this.look(w)) { t.size += w.size - was; this.size += w.size - was; } }
      this.o.dropped(target, lines, 'disk');
    }
    this.o.ready?.(target);
  }

  /** Whether there is room for so much more of a target, once the oldest of its own, and then of whoever has the most, made way. */
  private makeRoom(t: Target, more: number, files: number): boolean {
    const { target, box, lowDisk } = this.limits, most = this.lowDisk ? Math.min(box, Math.max(lowDisk, this.size)) : box;
    const giveWay = (from: Target | undefined): boolean => { const w = from?.files.find((x) => !x.busy); if (w) this.drop(w, 'full'); return !!w; };
    while (t.size + more > target.bytes || t.files.length + files > target.files) if (!giveWay(t)) return false;
    while (this.size + more > most) if (!giveWay([...this.targets.values()].filter((x) => x.files.some((w) => !w.busy)).sort((a, b) => b.size - a.size)[0])) return false;
    return true;
  }

  // ── out ──────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** The oldest lines of a target, for one sender at a time. They stay until done(), or back(). */
  next(target: string): Waiting | null {
    const w = this.targets.get(target)?.files[0];
    if (!w || w.busy) return null;
    w.busy = true;
    return w;
  }
  /** Its lines gzipped, and the sizes of its chunks. null: it is not as it was written, and gone. */
  async read(w: Waiting): Promise<{ gz: Uint8Array<ArrayBuffer>; sizes: Head['sizes'] } | null> {
    try {
      const h = readHead<Head & Body>(this.path(w));
      if (h) {
        const gz = await Bun.file(this.path(w)).slice(h.from).bytes();
        if (crc32(gz) === h.head.body.crc) return { gz, sizes: h.head.sizes };
      }
    } catch { /* the disk does not give it back */ }
    this.drop(w, 'damaged');
    return null;
  }
  /** They are where they were to go, or are not to go there. */
  done(w: Waiting): void { this.forget(w); this.unlink(w); }
  /** They are not, and wait on. */
  back(w: Waiting): void { w.busy = false; }

  private drop(w: Waiting, why: Gone): void { this.done(w); this.o.dropped(w.target, w.lines, why); }
  private forget(w: Waiting): void {
    const t = this.targets.get(w.target), i = t?.files.indexOf(w) ?? -1;
    if (i < 0) return;
    t!.files.splice(i, 1); t!.size -= w.size; this.size -= w.size;
  }
  private unlink(w: Waiting): void {
    try { rmSync(this.path(w), { force: true }); } catch (e: any) { console.warn(`[telemetry] sent lines cannot be deleted from the disk (${e?.code}), and go again after a restart`); }
  }

  /** Only these targets are left. What waits for any other is deleted, and nobody is told. */
  async keep(targets: ReadonlySet<string>): Promise<void> {
    const gone = [...new Set([...this.targets.keys(), ...this.pending.keys()])].filter((t) => !targets.has(t));
    if (!gone.length) return;
    for (const t of gone) { this.memory -= this.pending.get(t)?.bytes ?? 0; this.pending.delete(t); }
    // One of them may be on its way to the disk.
    await this.writing;
    for (const target of gone) {
      const t = this.targets.get(target);
      if (t) { this.size -= t.size; this.targets.delete(target); }
      rmSync(join(this.o.dir, target), { recursive: true, force: true });
    }
  }

  /** What waits for a target. `at`: since when, in ms. */
  used(target: string): { lines: number; size: number; files: number; at: number | null } {
    const t = this.targets.get(target), p = this.pending.get(target);
    return { lines: (t?.files.reduce((n, w) => n + w.lines, 0) ?? 0) + (p?.lines ?? 0), size: t?.size ?? 0, files: t?.files.length ?? 0, at: t?.files[0]?.at ?? p?.at ?? null };
  }
}
