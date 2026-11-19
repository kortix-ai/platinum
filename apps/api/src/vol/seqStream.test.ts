// The sequencer stream's decisions, pure: a hand-over is checked, ordered and
// deduped; a race is left to the merge; a commit that is a stream row again
// continues its chain; and over random multi-replica histories the sequencer
// serves exactly what the merge (vol/mergeModel.ts) would apply without a
// conflict, every replica ends at the log's replay, and the Go planner is
// held to the same cases (hosts/host-agent/internal/volimg/testdata/
// seqagree.json, checked by seqagree_test.go).
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lastServedAt, sameInline, type PathState } from './driveLog';
import { mergeOne, treeSpec, type Tree } from './mergeModel';
import { parseStreamBatch, planStream, streamEntryOut, streamOpId, type StreamOpIn } from './seqStream';

const ULIDS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let ulidN = 0;
/** A fresh valid ULID-shaped vid, ordered by creation. */
const vid = () => {
  let n = ++ulidN;
  let s = '';
  for (let i = 0; i < 26; i++) { s = ULIDS[n % 32] + s; n = Math.floor(n / 32); }
  return s;
};

const op = (clientSeq: number, o: Record<string, any> & { path: string; op: StreamOpIn['op'] }): Record<string, any> & { clientSeq: number; vid: string; baseVid: string; path: string; op: string } => ({
  clientSeq, baseVid: '', vid: o.op === 'put' || o.op === 'mkdir' ? vid() : '', size: 0,
  ...(o.op === 'put' || o.op === 'mkdir' ? { mode: 0o100644, uid: 0, gid: 0, mtimeNs: '1' } : {}), ...o,
});

describe('a hand-over is checked', () => {
  const ok = { replicaId: 'vnr_A', epoch: 2, boot: 'b1' };
  test('a good one parses, each op keyed by (replica, epoch, boot, clientSeq)', () => {
    const v = vid();
    const r = parseStreamBatch({ ...ok, ops: [
      { clientSeq: 1, path: 'x/a', op: 'put', vid: v, baseVid: '', size: 2, data: Buffer.from('hi').toString('base64'), mode: 0o100644, uid: 1, gid: 1, mtimeNs: '5' },
      { clientSeq: 4, path: 'x/b', op: 'del', baseVid: v },
      { clientSeq: 5, path: 'x/c', op: 'del', baseUnknown: true },
      { clientSeq: 6, path: 'y', op: 'mkdir', vid: vid(), mode: 0o40755 },
    ] });
    if (typeof r === 'string') throw new Error(r);
    expect(r.ops.map((o) => [o.opId, o.op, o.inline ? 'inline' : '-'])).toEqual([
      [streamOpId('vnr_A', 2, 'b1', 1), 'put', 'inline'], [streamOpId('vnr_A', 2, 'b1', 4), 'del', '-'],
      [streamOpId('vnr_A', 2, 'b1', 5), 'del', '-'], [streamOpId('vnr_A', 2, 'b1', 6), 'mkdir', 'inline'],
    ]);
    expect(Buffer.from(r.ops[0].data!).toString()).toBe('hi');
    expect(r.ops[2].baseUnknown).toBe(true);
  });
  test.each([
    ['no replica', { epoch: 1, boot: 'b', ops: [] }],
    ['a zero epoch', { ...ok, epoch: 0, ops: [] }],
    ['a bad boot', { ...ok, boot: 'a/b', ops: [] }],
    ['clientSeq not increasing', { ...ok, ops: [{ clientSeq: 2, path: 'a', op: 'del', baseVid: vid() }, { clientSeq: 2, path: 'b', op: 'del', baseVid: vid() }] }],
    ['an absolute path', { ...ok, ops: [{ clientSeq: 1, path: '/a', op: 'del', baseVid: vid() }] }],
    ['a move', { ...ok, ops: [{ clientSeq: 1, path: 'a', op: 'mv', vid: vid(), srcPath: 'b', srcBaseVid: vid() }] }],
    ['a put without bytes of its size', { ...ok, ops: [{ clientSeq: 1, path: 'a', op: 'put', vid: vid(), size: 3, data: '' }] }],
    ['a put over 64 KiB', { ...ok, ops: [{ clientSeq: 1, path: 'a', op: 'put', vid: vid(), size: 65537, data: '' }] }],
    ['a put whose vid is not a version id', { ...ok, ops: [{ clientSeq: 1, path: 'a', op: 'put', vid: 'v1', size: 0 }] }],
    ['a del that names nothing', { ...ok, ops: [{ clientSeq: 1, path: 'a', op: 'del' }] }],
    ['a base with baseUnknown', { ...ok, ops: [{ clientSeq: 1, path: 'a', op: 'del', baseVid: vid(), baseUnknown: true }] }],
    ['a del with data', { ...ok, ops: [{ clientSeq: 1, path: 'a', op: 'del', baseVid: vid(), data: 'aGk=' }] }],
  ])('refused: %s', (_, body) => {
    expect(typeof parseStreamBatch(body)).toBe('string');
  });
});

/** A sequencer over one volume's log, in memory: planStream with its log state. */
function sequencer() {
  const existing = new Map<string, number>();
  const paths = new Map<string, PathState>();
  let top = 0;
  return {
    paths,
    get top() { return top; },
    hand(replicaId: string, epoch: number, boot: string, ops: any[]) {
      const b = parseStreamBatch({ replicaId, epoch, boot, ops });
      if (typeof b === 'string') throw new Error(b);
      const r = planStream({ replicaId, ops: b.ops, existing, maxSeq: top, paths });
      top = Math.max(top, ...r.seqs);
      return r;
    },
  };
}

describe('sequencing', () => {
  test('ops get one global order; a resend after a lost answer gets the same seqs and decides nothing', () => {
    const s = sequencer();
    const a = [op(1, { path: 'a', op: 'put' }), op(2, { path: 'b', op: 'put' })];
    const r1 = s.hand('vnr_A', 1, 'x', a);
    expect(r1.acks).toEqual([{ clientSeq: 1, seq: 1, contested: false }, { clientSeq: 2, seq: 2, contested: false }]);
    const b = [op(1, { path: 'c', op: 'put' })];
    expect(s.hand('vnr_B', 1, 'y', b).acks).toEqual([{ clientSeq: 1, seq: 3, contested: false }]);
    // A's answer was lost: it hands the same ops over again, and one more.
    const again = s.hand('vnr_A', 1, 'x', [...a, op(3, { path: 'a', op: 'del', baseVid: a[0].vid })]);
    expect(again.acks.map((x) => x.seq)).toEqual([1, 2, 4]);
    expect(again.rows.map((x) => x.seq)).toEqual([4]);
    expect(s.paths.get('a')!.current).toBe('');
  });

  test('a new host-agent (another boot) under the same epoch is new ops, never mistaken for old ones', () => {
    const s = sequencer();
    s.hand('vnr_A', 1, 'boot1', [op(1, { path: 'a', op: 'put' })]);
    const r = s.hand('vnr_A', 1, 'boot2', [op(1, { path: 'b', op: 'put' })]);
    expect(r.rows.map((x) => [x.seq, x.entry.path])).toEqual([[2, 'b']]);
  });

  test('two replicas racing on one file: the second is contested and never served; it continues once based on the winner', () => {
    const s = sequencer();
    const a = op(1, { path: 'f', op: 'put' });
    const b = op(1, { path: 'f', op: 'put' });
    expect(s.hand('vnr_A', 1, 'x', [a]).acks[0].contested).toBe(false);
    expect(s.hand('vnr_B', 1, 'y', [b]).acks[0].contested).toBe(true);
    expect(s.paths.get('f')!.current).toBe(a.vid);
    // B got A's version and edits it.
    expect(s.hand('vnr_B', 1, 'y', [op(2, { path: 'f', op: 'put', baseVid: a.vid })]).acks[0].contested).toBe(false);
  });

  test('a writer that cannot tell its base is a race wherever another writer was, and free where none was', () => {
    const s = sequencer();
    const a = op(1, { path: 'f', op: 'put' });
    s.hand('vnr_A', 1, 'x', [a]);
    expect(s.hand('vnr_B', 1, 'y', [op(1, { path: 'f', op: 'del', baseUnknown: true })]).acks[0].contested).toBe(true);
    expect(s.hand('vnr_B', 1, 'y', [op(2, { path: 'g', op: 'del', baseUnknown: true })]).acks[0].contested).toBe(false);
    // Its own path: no other writer there.
    expect(s.hand('vnr_A', 1, 'x', [op(2, { path: 'f', op: 'put', baseUnknown: true })]).acks[0].contested).toBe(false);
  });

  test('a commit row that is a stream row again: the chain goes on, and a base of either version is current', () => {
    const s = sequencer();
    const a = op(1, { path: 'f', op: 'put', size: 2, data: Buffer.from('hi').toString('base64') });
    s.hand('vnr_A', 1, 'x', [a]);
    const st = s.paths.get('f')!;
    // A's commit appends the same file under the commit's vid, linked: based
    // on the stream row, naming it (what linkStreamRows does).
    const k = vid();
    st.current = k; st.alias = a.vid;
    // B got the stream row (base a.vid) or, after a sync, the commit's (k):
    // neither is a race.
    expect(s.hand('vnr_B', 1, 'y', [op(1, { path: 'f', op: 'put', baseVid: a.vid })]).acks[0].contested).toBe(false);
    const s2 = sequencer();
    s2.hand('vnr_A', 1, 'x', [a]);
    Object.assign(s2.paths.get('f')!, { current: k, alias: a.vid });
    expect(s2.hand('vnr_B', 1, 'y', [op(1, { path: 'f', op: 'put', baseVid: k })]).acks[0].contested).toBe(false);
    // A third version is still a race.
    expect(s2.hand('vnr_C', 1, 'z', [op(1, { path: 'f', op: 'put', baseVid: vid() })]).acks[0].contested).toBe(true);
  });

  test('the link: same bytes and metadata, the last served row at the path, of the same writer', () => {
    const m = { mode: 1, uid: 2, gid: 3, mtimeNs: '9', holes: false };
    expect(sameInline(m, { ...m, holes: true })).toBe(true);
    expect(sameInline(m, { ...m, mtimeNs: '8' })).toBe(false);
    expect(sameInline(m, null)).toBe(false);
    const row = (seq: number, path: string, extra: Record<string, unknown> = {}) =>
      ({ seq, path, op: 'put', vid: `v${seq}`, srcPath: '', mountId: 'A', commitId: '', streamVid: '', ...extra });
    const last = lastServedAt([row(1, 'f'), row(2, 'g'), row(3, 'h', { op: 'mv', srcPath: 'f' })]);
    expect(last.get('f')!.seq).toBe(3); // moved away since: no stream row is last at f
    expect(last.get('g')!.seq).toBe(2);
  });

  test('a pushed entry has the shape the log serves', () => {
    const o = op(1, { path: 'f', op: 'put', size: 2, data: Buffer.from('hi').toString('base64') });
    const b = parseStreamBatch({ replicaId: 'vnr_A', epoch: 1, boot: 'x', ops: [o] });
    if (typeof b === 'string') throw new Error(b);
    const e = streamEntryOut({ seq: 7, entry: b.ops[0] }, 'vnr_A', 123);
    expect(e).toMatchObject({ seq: 7, path: 'f', op: 'put', vid: o.vid, baseVid: '', size: 2, mountId: 'vnr_A', at: 123, inline: true, data: 'aGk=',
      commit: { commitId: '' } });
  });
});

// ── random histories against the merge model ─────────────────────────────
//
// Three replicas edit a small tree (two files at the top, a folder with two
// files) through their own views. A change is made locally at once, handed
// to the sequencer later (in the replica's order), and every served entry is
// pushed to the other replicas, which apply it only over exactly the version
// it was based on (the receiver's guard), in seq order, late or twice.

type View = Map<string, { type: 'file' | 'dir'; vid: string }>;
const FILES = ['a', 'b', 'd/x', 'd/y'];
const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 0x1_0000_0000; };
}

type Pushed = { seq: number; writer: string; op: string; path: string; vid: string; baseVid: string };

/** Apply one served entry to a view, under the receiver's guard. */
function receive(view: View, e: Pushed): 'applied' | 'there' | 'kept' {
  const cur = view.get(e.path);
  const curVid = cur?.vid ?? '';
  const parentOk = !parentOf(e.path) || view.get(parentOf(e.path))?.type === 'dir';
  switch (e.op) {
    case 'put':
      if (cur?.type === 'file' && curVid === e.vid) return 'there';
      if (cur?.type === 'dir' || curVid !== e.baseVid || !parentOk) return 'kept';
      view.set(e.path, { type: 'file', vid: e.vid });
      return 'applied';
    case 'mkdir':
      if (cur?.type === 'dir') return 'there';
      if (cur || !parentOk) return 'kept';
      view.set(e.path, { type: 'dir', vid: e.vid });
      return 'applied';
    case 'del':
      if (!cur) return 'there';
      if (cur.type !== 'file' || curVid !== e.baseVid) return 'kept';
      view.delete(e.path);
      return 'applied';
    case 'rmdir': {
      if (!cur) return 'there';
      const kids = [...view.keys()].some((k) => k.startsWith(`${e.path}/`));
      if (cur.type !== 'dir' || curVid !== e.baseVid || kids) return 'kept';
      view.delete(e.path);
      return 'applied';
    }
  }
  return 'kept';
}

/** The log's replay: every served entry in seq order, unguarded. */
function replay(entries: Pushed[]): View {
  const v: View = new Map();
  for (const e of [...entries].sort((x, y) => x.seq - y.seq)) {
    if (e.op === 'put') v.set(e.path, { type: 'file', vid: e.vid });
    else if (e.op === 'mkdir') v.set(e.path, { type: 'dir', vid: e.vid });
    else v.delete(e.path);
  }
  return v;
}

const toTree = (v: View, only?: Set<string>): Tree => {
  const t: Tree = new Map();
  for (const [p, e] of v) if (!only || only.has(p)) t.set(p, { type: e.type, vid: e.vid });
  return t;
};

/** One merge case the Go planner is held to (seqagree_test.go). */
type AgreeCase = { H: Record<string, string>; B: Record<string, string>; M: Record<string, string>;
  want: Record<string, string>; overwrote: string[]; skipped: string[] };

const shortVid = new Map<string, string>();
const sv = (v: string) => { if (!shortVid.has(v)) shortVid.set(v, `v${shortVid.size + 1}`); return shortVid.get(v)!; };
const specOf = (t: Tree) => Object.fromEntries(Object.entries(treeSpec(t)).map(([p, s]) => {
  const [ty, v] = s.split(':');
  return [p, `${ty === 'file' ? 'f' : 'd'}:${sv(v)}`];
}));

/**
 * A contested op the merge would apply without a conflict: allowed only where
 * the sequencer is deliberately the stricter one, and the outcome is the
 * same. A folder's own version (the merge ignores it), and a removal of a
 * file another writer already removed.
 */
function looser(o: { op: string; path: string }, H: Tree): boolean {
  if (o.op === 'rmdir' || o.op === 'mkdir') return true;
  return o.op === 'del' && !H.has(o.path);
}

function history(seed: number, steps: number, cases: AgreeCase[], disjoint = false) {
  const rand = rng(seed);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
  const names = ['vnr_A', 'vnr_B', 'vnr_C'];
  const views = new Map<string, View>(names.map((n) => [n, new Map()]));
  const outbox = new Map<string, any[]>(names.map((n) => [n, []]));
  // What each change was made against: the writer's view at that moment.
  const madeOn = new Map<string, View>();
  const clientSeq = new Map<string, number>(names.map((n) => [n, 0]));
  const s = sequencer();
  const served: Pushed[] = [];
  const inbox = new Map<string, Pushed[]>(names.map((n) => [n, []]));
  const cursor = new Map<string, number>(names.map((n) => [n, 0]));
  let contested = 0;

  const change = (r: string) => {
    const v = views.get(r)!;
    const choices: any[] = [];
    // Disjoint: each replica keeps to files of its own (no race is possible).
    const files = disjoint ? [`${r}-1`, `${r}-2`] : FILES;
    for (const p of files) {
      const cur = v.get(p);
      const parentOk = !parentOf(p) || v.get(parentOf(p))?.type === 'dir';
      if (parentOk && cur?.type !== 'dir') choices.push({ path: p, op: 'put', baseVid: cur?.vid ?? '' });
      if (cur?.type === 'file') choices.push({ path: p, op: 'del', baseVid: cur.vid });
    }
    const d = v.get('d');
    if (disjoint) { /* no folder ops */ } else if (!d) choices.push({ path: 'd', op: 'mkdir', baseVid: '' });
    else if (d.type === 'dir' && ![...v.keys()].some((k) => k.startsWith('d/'))) choices.push({ path: 'd', op: 'rmdir', baseVid: d.vid });
    const c = pick(choices);
    const n = clientSeq.get(r)! + 1;
    clientSeq.set(r, n);
    const o = op(n, c);
    madeOn.set(`${r}:${n}`, new Map(v));
    if (c.op === 'put') v.set(c.path, { type: 'file', vid: o.vid });
    else if (c.op === 'mkdir') v.set(c.path, { type: 'dir', vid: o.vid });
    else v.delete(c.path);
    outbox.get(r)!.push(o);
  };

  const hand = (r: string) => {
    const ops = outbox.get(r)!.splice(0, 1 + Math.floor(rand() * 3));
    if (!ops.length) return;
    for (const o of ops) {
      const H = toTree(replay(served));
      const B0 = madeOn.get(`${r}:${o.clientSeq}`)!;
      // B: the writer's view of the op's path and its folders; M: B changed.
      const keep = new Set([o.path, ...(parentOf(o.path) ? [parentOf(o.path)] : [])]);
      const B = toTree(B0, keep);
      const M = toTree(B0, keep);
      if (o.op === 'put') M.set(o.path, { type: 'file', vid: o.vid });
      else if (o.op === 'mkdir') M.set(o.path, { type: 'dir', vid: o.vid });
      else M.delete(o.path);
      const merged = mergeOne(B, M, H);
      const r1 = s.hand(r, 1, 'boot', [o]);
      const ack = r1.acks[0];
      const conflict = merged.overwritten.length + merged.skipped.length > 0;
      if (!ack.contested) {
        // Served: the merge applies it to the log's head without a conflict,
        // and to the same effect.
        // Served: the merge applies it to the log's head to the same effect,
        // and decides nothing: the only report it may make is R1's (a write
        // over a version a removal took, which the write wins either way).
        const decided = [...merged.overwritten.filter((x) => x.reason !== 'resurrected'), ...merged.skipped];
        expect({ seed, decided }).toEqual({ seed, decided: [] });
        const after = replay([...served, { seq: ack.seq, writer: r, op: o.op, path: o.path, vid: o.vid, baseVid: o.baseVid }]);
        expect(treeSpec(merged.head)).toEqual(treeSpec(toTree(after)));
        const e: Pushed = { seq: ack.seq, writer: r, op: o.op, path: o.path, vid: o.vid, baseVid: o.baseVid };
        served.push(e);
        for (const n of names) if (n !== r) inbox.get(n)!.push(e);
      } else {
        contested++;
        // Contested: the merge would have had a conflict to decide (the
        // sequencer is never looser than the merge; it may be stricter
        // only for a folder's own version, which the merge ignores).
        if (!conflict && !looser(o, H)) { console.log(JSON.stringify({ seed, o: { path: o.path, op: o.op, base: o.baseVid }, B: treeSpec(B), H: treeSpec(H) })); expect('looser').toBe('never'); }
      }
      if (cases.length < 400 && (cases.length % 3 === 0 || ack.contested)) {
        cases.push({ H: specOf(H), B: specOf(B), M: specOf(M), want: specOf(merged.head),
          overwrote: merged.overwritten.map((x) => `/${x.path} ${x.reason}`).sort(),
          skipped: merged.skipped.map((x) => `/${x.path} ${x.reason}`).sort() });
      }
    }
  };

  const deliver = (r: string) => {
    const q = inbox.get(r)!;
    if (!q.length) return;
    // A push may arrive twice (a retry after a lost answer).
    const batch = q.splice(0, 1 + Math.floor(rand() * 3));
    if (rand() < 0.2) q.unshift(...batch.slice(0, 1));
    for (const e of batch) {
      if (e.seq <= cursor.get(r)!) continue; // idempotence: the cursor
      receive(views.get(r)!, e);
      cursor.set(r, e.seq);
    }
  };

  for (let i = 0; i < steps; i++) {
    const r = pick(names);
    const x = rand();
    if (x < 0.4) change(r);
    else if (x < 0.7) hand(r);
    else deliver(r);
  }
  for (const r of names) while (outbox.get(r)!.length) hand(r);
  for (const r of names) while (inbox.get(r)!.length) deliver(r);
  return { views, served, contested };
}

describe('random histories', () => {
  test('served entries are what the merge applies cleanly; with no race every replica ends at the log replay', () => {
    const cases: AgreeCase[] = [];
    let raced = 0;
    let clean = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const { views, served, contested } = history(seed, 60, cases, seed % 4 === 0);
      const head = replay(served);
      if (seed % 4 === 0) expect(contested).toBe(0);
      if (contested === 0) {
        clean++;
        for (const v of views.values()) expect(treeSpec(toTree(v))).toEqual(treeSpec(toTree(head)));
      } else {
        raced++;
        // A replica holds the log's version of every path no race touched.
        // (The others are the merge's: its next sync brings head's.)
      }
    }
    expect(clean).toBeGreaterThan(20);
    expect(raced).toBeGreaterThan(20);

    // The Go planner is checked on the same cases: the committed fixture
    // must be what the model says now.
    const fixture = join(import.meta.dir, '../../../../hosts/host-agent/internal/volimg/testdata/seqagree.json');
    const want = `[\n${cases.map((c) => JSON.stringify(c)).join(',\n')}\n]\n`;
    if (process.env.UPDATE_FIXTURES === '1' || !existsSync(fixture)) writeFileSync(fixture, want);
    expect(readFileSync(fixture, 'utf8')).toBe(want);
  });

  test('a single writer streaming alone: every replica equals the log replay, applied once each', () => {
    const s = sequencer();
    const views = [new Map(), new Map()] as View[];
    const w: View = new Map();
    const served: Pushed[] = [];
    let n = 0;
    for (let i = 0; i < 200; i++) {
      const p = FILES[i % 2];
      const cur = w.get(p);
      const o = cur && i % 5 === 0 ? op(++n, { path: p, op: 'del', baseVid: cur.vid }) : op(++n, { path: p, op: 'put', baseVid: cur?.vid ?? '' });
      if (o.op === 'put') w.set(p, { type: 'file', vid: o.vid }); else w.delete(p);
      const ack = s.hand('vnr_A', 1, 'x', [o]).acks[0];
      expect(ack.contested).toBe(false);
      served.push({ seq: ack.seq, writer: 'vnr_A', op: o.op, path: o.path, vid: o.vid, baseVid: o.baseVid });
    }
    for (const v of views) {
      let applied = 0;
      for (const e of served) if (receive(v, e) === 'applied') applied++;
      // Delivered again: nothing applies twice.
      for (const e of served) expect(receive(v, e)).not.toBe('applied');
      expect(applied).toBe(200);
      expect(treeSpec(toTree(v))).toEqual(treeSpec(toTree(w)));
    }
  });
});
