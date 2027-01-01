// The age ledger: the earliest LastModified dr-sync ever observed for an
// immutable key it has not copied yet.
//
// Why it exists. The age gate defers immutable objects younger than
// --min-age. Age cannot be read from LastModified alone: a dedupe hit
// "refreshes" a chunk with a metadata-replacing self-copy (same bytes and
// ETag, LastModified = now; cas/upload.go, volimg/store.go refresh), and a
// small map segment or index page is simply PUT again on every use. A hot
// object's LastModified is therefore always young, and a gate on the current
// LastModified would defer it forever. The ledger remembers, per deferred
// key, the minimum LastModified seen across runs, so an object is copied once
// it has EXISTED for --min-age, however often it is refreshed.
//
// Format (little endian): "PTDRAGE1", u32 version=1, u32 count, f64
// writtenAtMs, 32-byte scope (sha256 of the source endpoint|bucket and the DR
// region, so a ledger is never applied to another bucket), 26 bytes base run
// id (ASCII, zero padded: the last complete run whose deferrals it holds in
// full), then count x 12-byte records {u32 hashHi, u32 hashLo, u32
// minLmSeconds}, sorted by (hashHi, hashLo), unique.
//
// The hash is the first 64 bits of sha256(key). A collision between two keys
// only makes one of them eligible early, never later.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const MAGIC = 'PTDRAGE1';
const HEADER = 8 + 4 + 4 + 8 + 32 + 26;
const REC = 12;

export function keyHash(key: string): [number, number] {
  const d = createHash('sha256').update(key).digest();
  return [d.readUInt32BE(0), d.readUInt32BE(4)];
}

export function ledgerScope(sourceEndpoint: string, sourceBucket: string, region: string): Buffer {
  return createHash('sha256').update(`${sourceEndpoint.toLowerCase()}|${sourceBucket}|${region}`).digest();
}

/** A sorted, immutable ledger loaded from disk (or empty). */
export class AgeLedger {
  constructor(readonly recs: Uint32Array, readonly baseRunId: string, readonly writtenAtMs: number) {}
  static empty() { return new AgeLedger(new Uint32Array(0), '', 0); }
  get size() { return this.recs.length / 3; }

  /** minLm in ms for key, or undefined. */
  get(key: string): number | undefined {
    const [hi, lo] = keyHash(key);
    return this.getHash(hi, lo);
  }
  getHash(hi: number, lo: number): number | undefined {
    const r = this.recs;
    let a = 0, b = r.length / 3 - 1;
    while (a <= b) {
      const m = (a + b) >>> 1;
      const h = r[m * 3]!, l = r[m * 3 + 1]!;
      if (h === hi && l === lo) return r[m * 3 + 2]! * 1000;
      if (h < hi || (h === hi && l < lo)) a = m + 1; else b = m - 1;
    }
    return undefined;
  }

  serialize(scope: Buffer): Buffer {
    const buf = Buffer.alloc(HEADER + this.recs.length * 4);
    buf.write(MAGIC, 0, 'latin1');
    buf.writeUInt32LE(1, 8);
    buf.writeUInt32LE(this.size, 12);
    buf.writeDoubleLE(this.writtenAtMs, 16);
    scope.copy(buf, 24, 0, 32);
    buf.write(this.baseRunId.padEnd(26, '\0').slice(0, 26), 56, 'latin1');
    for (let i = 0; i < this.recs.length; i++) buf.writeUInt32LE(this.recs[i]!, HEADER + i * 4);
    return buf;
  }

  static parse(buf: Buffer, scope: Buffer): AgeLedger {
    if (buf.length < HEADER || buf.toString('latin1', 0, 8) !== MAGIC) throw new Error('age ledger: bad magic');
    if (buf.readUInt32LE(8) !== 1) throw new Error('age ledger: unsupported version');
    const n = buf.readUInt32LE(12);
    if (buf.length !== HEADER + n * REC) throw new Error(`age ledger: size ${buf.length} does not hold ${n} records`);
    if (!buf.subarray(24, 56).equals(scope)) throw new Error('age ledger: written for another source bucket or region');
    const recs = new Uint32Array(n * 3);
    for (let i = 0; i < n * 3; i++) recs[i] = buf.readUInt32LE(HEADER + i * 4);
    for (let i = 1; i < n; i++) {
      const ph = recs[(i - 1) * 3]!, pl = recs[(i - 1) * 3 + 1]!, h = recs[i * 3]!, l = recs[i * 3 + 1]!;
      if (ph > h || (ph === h && pl >= l)) throw new Error('age ledger: records not sorted/unique');
    }
    return new AgeLedger(recs, buf.toString('latin1', 56, 82).replace(/\0+$/, ''), buf.readDoubleLE(16));
  }

  static load(path: string, scope: Buffer): AgeLedger | null {
    if (!existsSync(path)) return null;
    return AgeLedger.parse(readFileSync(path), scope);
  }

  save(path: string, scope: Buffer) {
    writeFileSync(`${path}.tmp`, this.serialize(scope), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
}

/** Collects deferrals during a run (unsorted), then builds a ledger. */
export class LedgerBuilder {
  private chunks: Uint32Array[] = [];
  private cur = new Uint32Array(3 * 65536);
  private n = 0;
  add(key: string, minLmMs: number) {
    const [hi, lo] = keyHash(key);
    this.addHash(hi, lo, Math.max(0, Math.floor(minLmMs / 1000)));
  }
  addHash(hi: number, lo: number, sec: number) {
    if (this.n * 3 >= this.cur.length) { this.chunks.push(this.cur); this.cur = new Uint32Array(3 * 65536); this.n = 0; }
    this.cur[this.n * 3] = hi; this.cur[this.n * 3 + 1] = lo; this.cur[this.n * 3 + 2] = sec;
    this.n++;
  }
  /** Raw unsorted records, for a per-shard part file. */
  raw(): Uint32Array {
    const total = this.chunks.length * 65536 + this.n;
    const out = new Uint32Array(total * 3);
    let at = 0;
    for (const c of this.chunks) { out.set(c, at); at += c.length; }
    out.set(this.cur.subarray(0, this.n * 3), at);
    return out;
  }
  get count() { return this.chunks.length * 65536 + this.n; }
}

/** Sorts records by hash and keeps the minimum time per hash. */
export function buildSorted(parts: Uint32Array[]): Uint32Array {
  let total = 0;
  for (const p of parts) total += p.length / 3;
  const all = new Uint32Array(total * 3);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  const idx = new Uint32Array(total);
  for (let i = 0; i < total; i++) idx[i] = i;
  const sorted = Array.from(idx).sort((x, y) => {
    const hx = all[x * 3]!, hy = all[y * 3]!;
    if (hx !== hy) return hx < hy ? -1 : 1;
    const lx = all[x * 3 + 1]!, ly = all[y * 3 + 1]!;
    return lx === ly ? 0 : lx < ly ? -1 : 1;
  });
  const out = new Uint32Array(total * 3);
  let n = 0;
  for (const i of sorted) {
    const h = all[i * 3]!, l = all[i * 3 + 1]!, t = all[i * 3 + 2]!;
    if (n > 0 && out[(n - 1) * 3] === h && out[(n - 1) * 3 + 1] === l) {
      if (t < out[(n - 1) * 3 + 2]!) out[(n - 1) * 3 + 2] = t;
      continue;
    }
    out[n * 3] = h; out[n * 3 + 1] = l; out[n * 3 + 2] = t;
    n++;
  }
  return out.slice(0, n * 3);
}

/**
 * The ledger after a run.
 *   complete run: exactly this run's deferrals (keys gone or copied drop out);
 *   partial or aborted run: the old ledger merged with what this run saw, so
 *   no key loses its earliest observation because a run stopped early.
 */
export function nextLedger(old: AgeLedger, parts: Uint32Array[], opts: { complete: boolean; runId: string; nowMs: number }): AgeLedger {
  const recs = buildSorted(opts.complete ? parts : [old.recs, ...parts]);
  return new AgeLedger(recs, opts.complete ? opts.runId : old.baseRunId, opts.nowMs);
}
