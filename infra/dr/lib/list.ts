// Listing: sharded streaming merge-join of the source bucket and the DR
// target, ported from the s3-migrate differ. Memory is flat: each shard
// streams two ListObjectsV2 cursors with one page of lookahead.
//
// Keys are LOGICAL: the source key as is, the target key with the DR root
// (`<PT_DR_S3_PREFIX>/<region>/`) stripped. Both streams are compared in
// UTF-8 byte order (cmpKey) and each asserts strictly increasing keys inside
// its shard: a provider listing in any other order would turn into mass
// copies, so any violation aborts the WHOLE run.
//
// Shards: delimiter discovery on BOTH sides (children unioned) from the root
// down to maxDepth. A prefix becomes one recursive shard when it has no
// children, more than fanoutMax, or its delimiter listing does not finish in
// discoverPages pages; objects directly under an expanded prefix form a
// "loose" shard (delimited listing). Every key lands in exactly one shard.
// A prefix whose every key is excluded by the rules is never listed.
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { cmpKey, normEtag, withRetry, isReserved, RESERVED_ROOTS, type GuardedS3, type RetryStats } from './creds.ts';
import type { Obj } from './decide.ts';

export type Shard = { prefix: string; kind: 'recursive' | 'loose' };
export type SideCtx = {
  name: 'source' | 'target';
  s3: GuardedS3;
  bucket: string;
  /** Physical prefix of logical key '' on this side ('' for production, the DR root for the DR bucket). */
  root: string;
  /** The DR bucket side: its own db/, runs/, state/ under the root are skipped, not mirrored. */
  isDr: boolean;
  retries: RetryStats;
  limit: () => Promise<void>;
  pages: number;
  keys: number;
  bytes: number;
};

export class AbortRun extends Error {
  noRetry = true;
  constructor(msg: string) { super(msg); this.name = 'AbortRun'; }
}

export type ListOpts = { pageSize: number; maxAttempts: number };

export async function listPage(side: SideCtx, logicalPrefix: string, delimiter: string | undefined, token: string | undefined, o: ListOpts) {
  await side.limit();
  const Prefix = side.root + logicalPrefix;
  const r: any = await withRetry(() => side.s3.send(new ListObjectsV2Command({
    Bucket: side.bucket, Prefix: Prefix || undefined, Delimiter: delimiter, ContinuationToken: token, MaxKeys: o.pageSize,
  })), side.retries, o.maxAttempts);
  side.pages++;
  if (r.IsTruncated && !r.NextContinuationToken) throw new AbortRun(`${side.name}: truncated page without NextContinuationToken under '${Prefix}'`);
  if (r.IsTruncated && r.NextContinuationToken === token) throw new AbortRun(`${side.name}: continuation token did not advance under '${Prefix}'`);
  return r as { Contents?: any[]; CommonPrefixes?: { Prefix?: string }[]; IsTruncated?: boolean; NextContinuationToken?: string };
}

const strip = (side: SideCtx, physical: string) => {
  if (!physical.startsWith(side.root)) throw new AbortRun(`${side.name}: key '${physical}' returned outside root '${side.root}'`);
  return physical.slice(side.root.length);
};

async function pool<T>(items: T[], n: number, f: (t: T) => Promise<void>, stop: () => boolean) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length && !stop()) { const t = items[i++]!; await f(t); }
  }));
}

export type DiscoverOpts = ListOpts & { maxDepth: number; fanoutMax: number; discoverPages: number; concurrency: number; skipPrefix: (p: string) => boolean };

/** Discovers shards under the given logical roots ('' = whole bucket). */
export async function discover(src: SideCtx, tgt: SideCtx, roots: string[], o: DiscoverOpts): Promise<Shard[]> {
  const out: Shard[] = [];
  let abort: Error | null = null;
  const probe = async (side: SideCtx, prefix: string) => {
    const kids: string[] = []; let loose = 0; let token: string | undefined; let pages = 0;
    do {
      const r = await listPage(side, prefix, '/', token, { ...o, pageSize: 1000 });
      for (const p of r.CommonPrefixes ?? []) {
        const k = strip(side, p.Prefix!);
        // The DR root's own files (db/, runs/, state/) are not mirrored keys.
        if (side.isDr && prefix === '' && isReserved(k)) continue;
        if (!side.isDr && prefix === '' && isReserved(k)) {
          throw new AbortRun(`the ${side.name} bucket has a top-level prefix '${k}', a name the DR layout reserves (${RESERVED_ROOTS.join(' ')}); mirroring it would collide with the DR's own files`);
        }
        kids.push(k);
      }
      loose += (r.Contents ?? []).length;
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
      pages++;
    } while (token && pages < o.discoverPages);
    return { kids, loose, truncated: !!token };
  };
  const walk = async (prefix: string, depth: number): Promise<void> => {
    if (abort) return;
    if (o.skipPrefix(prefix)) return;
    if (depth >= o.maxDepth) { out.push({ prefix, kind: 'recursive' }); return; }
    const [s, t] = await Promise.all([probe(src, prefix), probe(tgt, prefix)]);
    const kids = [...new Set([...s.kids, ...t.kids])].sort(cmpKey);
    if (s.truncated || t.truncated || kids.length === 0 || kids.length > o.fanoutMax) {
      out.push({ prefix, kind: 'recursive' }); return;
    }
    if (s.loose + t.loose > 0) out.push({ prefix, kind: 'loose' });
    await pool(kids, o.concurrency, async (k) => {
      try { await walk(k, depth + 1); } catch (e: any) { abort ??= e; }
    }, () => !!abort);
  };
  for (const r of roots) {
    try { await walk(r, r === '' ? 0 : r.split('/').filter(Boolean).length); } catch (e: any) { abort ??= e; }
    if (abort) throw abort;
  }
  if (abort) throw abort;
  out.sort((x, y) => cmpKey(x.prefix, y.prefix) || (x.kind < y.kind ? -1 : 1));
  return out;
}

/** Page-buffered, order-checked stream of one side of one shard. */
export class Cursor {
  private buf: Obj[] = [];
  private i = 0;
  private started = false;
  private ahead: Promise<{ objs: Obj[]; more: boolean; token?: string }> | null = null;
  private last: string | null = null;
  constructor(private side: SideCtx, private shard: Shard, private o: ListOpts, private testDisorder = false) {}

  private async load(token: string | undefined) {
    const { side, shard } = this;
    const r = await listPage(side, shard.prefix, shard.kind === 'loose' ? '/' : undefined, token, this.o);
    const contents = r.Contents ?? [];
    if (this.testDisorder && contents.length >= 2) { [contents[0], contents[1]] = [contents[1], contents[0]]; this.testDisorder = false; }
    const objs: Obj[] = [];
    for (const o of contents) {
      const key = strip(side, o.Key!);
      if (!key.startsWith(shard.prefix)) throw new AbortRun(`${side.name}: key '${key}' returned outside shard '${shard.prefix}'`);
      if (shard.kind === 'loose' && key.indexOf('/', shard.prefix.length) >= 0) throw new AbortRun(`${side.name}: delimited LIST under '${shard.prefix}' returned nested key '${key}'`);
      if (this.last !== null && cmpKey(this.last, key) >= 0) {
        throw new AbortRun(`${side.name}: LIST out of UTF-8 binary order under '${shard.prefix}': '${this.last}' then '${key}'. ` +
          'A provider sorting differently would turn into mass copies, so the run stops.');
      }
      this.last = key;
      if (isReserved(key)) {
        if (!side.isDr) throw new AbortRun(`${side.name} key '${key}' is under a name the DR layout reserves (${RESERVED_ROOTS.join(' ')})`);
        continue; // the DR's own db/, runs/, state/ files
      }
      const size = Number(o.Size ?? 0);
      side.keys++; side.bytes += size;
      objs.push({ key, size, etag: normEtag(o.ETag), lm: o.LastModified ? new Date(o.LastModified).getTime() : 0 });
    }
    return { objs, more: !!r.IsTruncated, token: r.NextContinuationToken };
  }

  async peek(): Promise<Obj | null> {
    while (this.i >= this.buf.length) {
      if (!this.started) { this.started = true; this.ahead = this.prefetch(undefined); }
      if (!this.ahead) return null;
      const pg = await this.ahead;
      this.buf = pg.objs; this.i = 0;
      this.ahead = pg.more ? this.prefetch(pg.token) : null;
    }
    return this.buf[this.i]!;
  }
  advance() { this.i++; }
  private prefetch(token: string | undefined) {
    const p = this.load(token); p.catch(() => {}); return p;
  }
}

/** Streams the merge-join of one shard: f(source, target) per logical key, in order. */
export async function joinShard(src: SideCtx, tgt: SideCtx, sh: Shard, o: ListOpts, f: (s: Obj | null, t: Obj | null) => Promise<void> | void, stop: () => boolean, disorder?: 'source' | 'target') {
  const S = new Cursor(src, sh, o, disorder === 'source'), T = new Cursor(tgt, sh, o, disorder === 'target');
  let a = await S.peek(), b = await T.peek();
  while (a || b) {
    if (stop()) return;
    const c = !a ? 1 : !b ? -1 : cmpKey(a.key, b.key);
    if (c < 0) { await f(a, null); S.advance(); a = await S.peek(); }
    else if (c > 0) { await f(null, b); T.advance(); b = await T.peek(); }
    else { await f(a, b); S.advance(); T.advance(); [a, b] = await Promise.all([S.peek(), T.peek()]); }
  }
}
