// The pump against a stand-in for the hosts and the sequencer: a long poll
// per host, its acks on the next poll, every served op pushed to every other
// replica of the volume in seq order with a push chain (prev) a replica can
// check, a failed push restarting the chain, a fenced epoch acknowledged as
// such, and nothing held off the leader.
import { describe, expect, test } from 'bun:test';
import { createSeqPump, type PullReq, type PullResp, type PushReq, type PushResp, type Transport } from './seqPump';
import type { SequenceResult, StreamReplica } from './seqStream';

const rep = (id: string, hostId: string, volumeId = 'vol_V'): StreamReplica => ({ id, volumeId, orgId: 'org', hostId, epoch: 1, ip: `ip-${hostId}` });

/** Hosts that answer a poll with what a test queued, else after a while with nothing. */
function fakeHosts() {
  const queued = new Map<string, PullResp['batches']>();
  const waiting = new Map<string, () => void>();
  const pulls: Array<{ ip: string; body: PullReq }> = [];
  const pushes: Array<{ ip: string; body: PushReq }> = [];
  let failPushTo = '';
  const cursors = new Map<string, number>();
  const transport: Transport = {
    async pull(ip, body, signal) {
      pulls.push({ ip, body });
      for (;;) {
        const q = queued.get(ip);
        if (q?.length) { queued.delete(ip); return { batches: q }; }
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 30);
          waiting.set(ip, () => { clearTimeout(t); resolve(); });
          signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
        });
        if (signal.aborted) throw new Error('aborted');
      }
    },
    async push(ip, body): Promise<PushResp> {
      pushes.push({ ip, body });
      if (failPushTo === body.replicaId) { failPushTo = ''; throw new Error('host away'); }
      // A replica as the applier is: it takes what is past its cursor.
      const cur = cursors.get(body.replicaId) ?? body.prev;
      const gap = body.prev > cur;
      const next = Math.max(cur, body.last);
      cursors.set(body.replicaId, next);
      return { cursor: next, applied: body.entries.length, there: 0, kept: 0, gap };
    },
  };
  return {
    transport, pulls, pushes, cursors,
    hand(ip: string, batch: PullResp['batches'][number]) {
      queued.set(ip, [...(queued.get(ip) ?? []), batch]);
      waiting.get(ip)?.();
    },
    failNextPushTo(id: string) { failPushTo = id; },
  };
}

/** A sequencer: one order, every op served unless the test says otherwise. */
function fakeSequencer(opts: { fenced?: Set<string>; delayMs?: (replicaId: string) => number } = {}) {
  let seq = 0;
  const calls: string[] = [];
  const sequence = async (hostId: string, body: any): Promise<SequenceResult> => {
    calls.push(`${hostId}:${body.replicaId}`);
    if (opts.fenced?.has(body.replicaId)) return { kind: 'fenced', why: 'epoch' };
    const d = opts.delayMs?.(body.replicaId) ?? 0;
    const prev = seq;
    const fresh = body.ops.map((o: any) => ({ seq: ++seq, path: o.path, op: 'put', mountId: body.replicaId }));
    if (d) await Bun.sleep(d);
    return { kind: 'ok', volumeId: 'vol_V', orgId: 'org', acks: [], last: seq, prev, fresh };
  };
  return { sequence, calls };
}

async function until(fn: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(5);
  }
}

describe('the pump', () => {
  test('a hand-over is sequenced, acknowledged on the next poll, and pushed to every other replica with its chain', async () => {
    const hosts = fakeHosts();
    const sq = fakeSequencer();
    const reps = [rep('vnr_A', 'h1'), rep('vnr_B', 'h2'), rep('vnr_C', 'h3')];
    const pump = createSeqPump({ isLeader: () => true, transport: hosts.transport, list: async () => reps, sequence: sq.sequence, waitMs: 50, log: () => {} });
    await pump.tick();
    await until(() => hosts.pulls.filter((p) => p.ip === 'ip-h1').length > 0);
    // Each poll names the host's streaming replicas.
    expect(hosts.pulls.find((p) => p.ip === 'ip-h2')!.body.replicas).toEqual([{ replicaId: 'vnr_B', volumeId: 'vol_V', epoch: 1 }]);
    hosts.hand('ip-h1', { replicaId: 'vnr_A', epoch: 1, boot: 'b', ops: [{ clientSeq: 1, path: 'x' }, { clientSeq: 2, path: 'y' }] });
    await until(() => hosts.pushes.length >= 2);
    await pump.drain();
    const toB = hosts.pushes.filter((p) => p.body.replicaId === 'vnr_B');
    expect(toB.map((p) => [p.body.prev, p.body.last, p.body.entries.length])).toEqual([[0, 2, 2]]);
    expect(hosts.pushes.some((p) => p.body.replicaId === 'vnr_A')).toBe(false); // never to the writer
    // The next poll of h1 carries the ack.
    await until(() => hosts.pulls.some((p) => p.ip === 'ip-h1' && p.body.acks.length > 0));
    expect(hosts.pulls.find((p) => p.ip === 'ip-h1' && p.body.acks.length > 0)!.body.acks).toEqual([{ replicaId: 'vnr_A', epoch: 1, boot: 'b', upTo: 2 }]);
    // A second hand-over: B's push names what its first covered.
    hosts.hand('ip-h2', { replicaId: 'vnr_B', epoch: 1, boot: 'b', ops: [{ clientSeq: 1, path: 'z' }] });
    hosts.hand('ip-h1', { replicaId: 'vnr_A', epoch: 1, boot: 'b', ops: [{ clientSeq: 3, path: 'w' }] });
    await until(() => hosts.pushes.filter((p) => p.body.replicaId === 'vnr_B').length >= 2);
    await pump.drain();
    const toB2 = hosts.pushes.filter((p) => p.body.replicaId === 'vnr_B');
    expect(toB2[1].body.prev).toBe(toB2[0].body.last);
    await pump.stop();
  });

  test('a slow hand-over is reported with where its time went', async () => {
    const hosts = fakeHosts();
    const sq = fakeSequencer({ delayMs: () => 120 });
    const reps = [rep('vnr_A', 'h1'), rep('vnr_B', 'h2')];
    const pump = createSeqPump({ isLeader: () => true, transport: hosts.transport, list: async () => reps, sequence: sq.sequence, waitMs: 50, log: () => {} });
    await pump.tick();
    await until(() => hosts.pulls.some((p) => p.ip === 'ip-h1'));
    hosts.hand('ip-h1', { replicaId: 'vnr_A', epoch: 1, boot: 'b', ops: [{ clientSeq: 1, path: 'x' }] });
    await until(() => hosts.pushes.length >= 1);
    await pump.drain();
    const t = pump.timings();
    expect(t.totalMs.n).toBe(1);
    expect(t.slow).toHaveLength(1);
    expect(t.slow[0]).toMatchObject({ replicaId: 'vnr_A', to: 'vnr_B' });
    expect(t.slow[0].seqMs).toBeGreaterThanOrEqual(100);
    await pump.stop();
  });

  test('two writers at once: each replica is pushed in seq order, and a failed push restarts its chain', async () => {
    const hosts = fakeHosts();
    // A's hand-over is slower to sequence than B's: its seqs are still lower.
    const sq = fakeSequencer({ delayMs: (r) => (r === 'vnr_A' ? 40 : 0) });
    const reps = [rep('vnr_A', 'h1'), rep('vnr_B', 'h2'), rep('vnr_C', 'h3')];
    const pump = createSeqPump({ isLeader: () => true, transport: hosts.transport, list: async () => reps, sequence: sq.sequence, waitMs: 50, log: () => {} });
    await pump.tick();
    await until(() => hosts.pulls.length >= 3);
    for (let i = 0; i < 5; i++) {
      hosts.hand('ip-h1', { replicaId: 'vnr_A', epoch: 1, boot: 'b', ops: [{ clientSeq: i + 1, path: `a${i}` }] });
      hosts.hand('ip-h2', { replicaId: 'vnr_B', epoch: 1, boot: 'b', ops: [{ clientSeq: i + 1, path: `b${i}` }] });
      await Bun.sleep(10);
    }
    await until(() => hosts.pushes.filter((p) => p.body.replicaId === 'vnr_C').length >= 10, 5000);
    await pump.drain();
    const seqs = hosts.pushes.filter((p) => p.body.replicaId === 'vnr_C').flatMap((p) => (p.body.entries as any[]).map((e) => e.seq));
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(10);
    // C is away for one push: the next starts over at its first entry.
    hosts.failNextPushTo('vnr_C');
    hosts.hand('ip-h1', { replicaId: 'vnr_A', epoch: 1, boot: 'b', ops: [{ clientSeq: 6, path: 'a6' }] });
    await until(() => hosts.pushes.filter((p) => p.body.replicaId === 'vnr_C').length >= 11);
    await pump.drain();
    hosts.hand('ip-h1', { replicaId: 'vnr_A', epoch: 1, boot: 'b', ops: [{ clientSeq: 7, path: 'a7' }] });
    await until(() => hosts.pushes.filter((p) => p.body.replicaId === 'vnr_C').length >= 12);
    await pump.drain();
    const last = hosts.pushes.filter((p) => p.body.replicaId === 'vnr_C').at(-1)!.body;
    expect(last.prev).toBe((last.entries[0] as any).seq - 1);
    await pump.stop();
  });

  test('a fenced epoch is acknowledged as fenced; off the leader nothing is polled', async () => {
    const hosts = fakeHosts();
    const sq = fakeSequencer({ fenced: new Set(['vnr_A']) });
    let leader = true;
    const reps = [rep('vnr_A', 'h1'), rep('vnr_B', 'h2')];
    const pump = createSeqPump({ isLeader: () => leader, transport: hosts.transport, list: async () => reps, sequence: sq.sequence, waitMs: 50, log: () => {} });
    await pump.tick();
    await until(() => hosts.pulls.length >= 2);
    hosts.hand('ip-h1', { replicaId: 'vnr_A', epoch: 1, boot: 'b', ops: [{ clientSeq: 4, path: 'x' }] });
    await until(() => hosts.pulls.some((p) => p.body.acks.some((a) => a.fenced)));
    expect(hosts.pulls.find((p) => p.body.acks.length)!.body.acks).toEqual([{ replicaId: 'vnr_A', epoch: 1, boot: 'b', upTo: 4, fenced: true }]);
    expect(hosts.pushes).toEqual([]);
    leader = false;
    await pump.tick();
    await Bun.sleep(100);
    const n = hosts.pulls.length;
    await Bun.sleep(150);
    expect(hosts.pulls.length).toBe(n);
    await pump.stop();
  });

  test('a host whose replica set changes is polled again at once with the new set', async () => {
    const hosts = fakeHosts();
    const sq = fakeSequencer();
    let reps = [rep('vnr_A', 'h1')];
    const pump = createSeqPump({ isLeader: () => true, transport: hosts.transport, list: async () => reps, sequence: sq.sequence, waitMs: 10_000, log: () => {} });
    await pump.tick();
    await until(() => hosts.pulls.length === 1);
    reps = [rep('vnr_A', 'h1'), rep('vnr_X', 'h1', 'vol_W')];
    await pump.tick();
    await until(() => hosts.pulls.length === 2, 2000);
    expect(hosts.pulls[1].body.replicas.map((r) => r.replicaId).sort()).toEqual(['vnr_A', 'vnr_X']);
    await pump.stop();
  });

  test('one volume\'s slow hand-over does not hold up another volume\'s from the same poll; each knows who it is handed to', async () => {
    const hosts = fakeHosts();
    const seqs = new Map<string, number>();
    const done: string[] = [];
    const handTo = new Map<string, string[]>();
    const vol = (id: string) => (id === 'vnr_A' ? 'vol_V' : 'vol_W');
    const sequence = async (_h: string, body: any, to: Array<{ id: string }>): Promise<SequenceResult> => {
      handTo.set(body.replicaId, to.map((t) => t.id));
      if (body.replicaId === 'vnr_A') await Bun.sleep(300);
      const v = vol(body.replicaId);
      const prev = seqs.get(v) ?? 0;
      const fresh = body.ops.map((o: any, i: number) => ({ seq: prev + i + 1, path: o.path, op: 'put', mountId: body.replicaId }));
      seqs.set(v, prev + fresh.length);
      done.push(body.replicaId);
      return { kind: 'ok', volumeId: v, orgId: 'org', acks: [], last: prev + fresh.length, prev, fresh };
    };
    const reps = [rep('vnr_A', 'h1'), rep('vnr_B', 'h2'), rep('vnr_X', 'h1', 'vol_W'), rep('vnr_Y', 'h2', 'vol_W')];
    const pump = createSeqPump({ isLeader: () => true, transport: hosts.transport, list: async () => reps, sequence, waitMs: 50, log: () => {} });
    await pump.tick();
    hosts.hand('ip-h1', { replicaId: 'vnr_A', epoch: 1, boot: 'b', ops: [{ clientSeq: 1, path: 'slow' }] });
    hosts.hand('ip-h1', { replicaId: 'vnr_X', epoch: 1, boot: 'b', ops: [{ clientSeq: 1, path: 'quick' }] });
    await until(() => hosts.pushes.some((p) => p.body.replicaId === 'vnr_Y'), 250);
    expect(done).toEqual(['vnr_X']);
    expect(handTo.get('vnr_X')).toEqual(['vnr_Y']);
    await until(() => hosts.pushes.some((p) => p.body.replicaId === 'vnr_B'));
    expect(handTo.get('vnr_A')).toEqual(['vnr_B']);
    await pump.stop();
  });

  test('what piles up behind a slow push goes in the next one, in seq order, on one chain', async () => {
    const sq = fakeSequencer();
    const hosts = fakeHosts();
    let slow = true;
    const pushes: PushReq[] = [];
    const transport: Transport = {
      pull: hosts.transport.pull,
      async push(ip, body) {
        pushes.push(body);
        if (slow) { slow = false; await Bun.sleep(200); }
        return hosts.transport.push(ip, body);
      },
    };
    const reps = [rep('vnr_A', 'h1'), rep('vnr_B', 'h2')];
    const pump = createSeqPump({ isLeader: () => true, transport, list: async () => reps, sequence: sq.sequence, waitMs: 50, log: () => {} });
    await pump.tick();
    hosts.hand('ip-h1', { replicaId: 'vnr_A', epoch: 1, boot: 'b', ops: [{ clientSeq: 1, path: 'p1' }] });
    await until(() => pushes.length === 1);
    for (let i = 2; i <= 4; i++) {
      hosts.hand('ip-h1', { replicaId: 'vnr_A', epoch: 1, boot: 'b', ops: [{ clientSeq: i, path: `p${i}` }] });
      await until(() => sq.calls.length === i);
    }
    await pump.drain();
    expect(pushes.map((p) => [p.prev, p.last, (p.entries as any[]).map((e) => e.seq)])).toEqual([[0, 1, [1]], [1, 4, [2, 3, 4]]]);
    await pump.stop();
  });

  test('a replica reopened at another epoch gets its rows on its own chain, at its new address; nothing for the old epoch rides it', async () => {
    const sq = fakeSequencer();
    const hosts = fakeHosts();
    let slow = true;
    const pushes: Array<{ ip: string; body: PushReq }> = [];
    const transport: Transport = {
      pull: hosts.transport.pull,
      async push(ip, body) {
        pushes.push({ ip, body });
        if (slow) { slow = false; await Bun.sleep(150); }
        return hosts.transport.push(ip, body);
      },
    };
    let reps = [rep('vnr_A', 'h1'), rep('vnr_B', 'h2')];
    const pump = createSeqPump({ isLeader: () => true, transport, list: async () => reps, sequence: sq.sequence, waitMs: 50, log: () => {} });
    await pump.tick();
    hosts.hand('ip-h1', { replicaId: 'vnr_A', epoch: 1, boot: 'b', ops: [{ clientSeq: 1, path: 'p1' }] });
    await until(() => pushes.length === 1);
    // B reopens at epoch 2 on a new address while its epoch-1 push is slow.
    reps = [rep('vnr_A', 'h1'), { ...rep('vnr_B', 'h2'), epoch: 2, ip: 'ip-h2b' }];
    await pump.tick();
    hosts.hand('ip-h1', { replicaId: 'vnr_A', epoch: 1, boot: 'b', ops: [{ clientSeq: 2, path: 'p2' }] });
    await until(() => sq.calls.length === 2);
    await pump.drain();
    expect(pushes.map((p) => [p.ip, p.body.epoch, (p.body.entries as any[]).map((e) => e.seq)])).toEqual([['ip-h2', 1, [1]], ['ip-h2b', 2, [2]]]);
    await pump.stop();
  });

  test('at most SEQ_PARALLEL of one poll\'s hand-overs are sequenced at once, and every one is acknowledged', async () => {
    const { SEQ_PARALLEL } = await import('./seqPump');
    const hosts = fakeHosts();
    let live = 0, peak = 0, seq = 0;
    const sequence = async (_h: string, body: any): Promise<SequenceResult> => {
      live++; peak = Math.max(peak, live);
      await Bun.sleep(20);
      live--;
      const s0 = ++seq;
      return { kind: 'ok', volumeId: `vol_${body.replicaId}`, orgId: 'org', acks: [], last: s0, prev: s0 - 1, fresh: [{ seq: s0, path: 'x', op: 'put', mountId: body.replicaId }] };
    };
    const reps = Array.from({ length: 10 }, (_, i) => rep(`vnr_${i}`, 'h1', `vol_vnr_${i}`));
    const pump = createSeqPump({ isLeader: () => true, transport: hosts.transport, list: async () => reps, sequence, waitMs: 50, log: () => {} });
    await pump.tick();
    for (const r of reps) hosts.hand('ip-h1', { replicaId: r.id, epoch: 1, boot: 'b', ops: [{ clientSeq: 1, path: 'x' }] });
    await until(() => hosts.pulls.some((p) => p.body.acks.length === 10));
    expect(peak).toBe(SEQ_PARALLEL);
    await pump.stop();
  });
});
