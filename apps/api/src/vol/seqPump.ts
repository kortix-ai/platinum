// The sequencer stream's transport, the control plane's side
// (docs/internal/volume-node-share-plan.md P3; the sequencer is
// vol/seqStream.ts, the host's side hosts/host-agent cmd/host-agent/vol_seq.go).
//
// The region leader runs one pump. For every host with a replica of a
// streaming volume it keeps one long poll open on the host's :18048 channel
// (POST /v1/vol-seq/pull): the host answers the moment a replica has ops,
// the pump sequences them (sequenceStream) and polls again at once, carrying
// what it decided (the acks) so the host drops them. Every served op is then
// pushed (POST /v1/vol-seq/push) to each other streaming replica of the
// volume, which applies it before it answers.
//
// Order. A volume's ops are sequenced one hand-over at a time in this
// process (a per-volume lock around the transaction and the queueing of its
// pushes), and each replica's pushes go out one at a time in that order. A
// push names what the replica's previous push covered (prev); the replica
// skips what it already has, and reads the log for what it never got (a
// push that failed, a pump that started over, two control planes at once).
//
// Nothing here is needed for correctness: a host that is never polled keeps
// its changes for its commit, and a replica that is never pushed gets them
// from the change log and its sync, as in P2. Off the leader, or with the
// flag off for every org, the pump holds no connection at all.

import { eachLimited } from './driveLog';
import { sequenceStream, streamReplicas, type HandTo, type KnownReplica, type SequenceResult, type StreamReplica } from './seqStream';
import { VSOCK_PROXY_PORT_EXPORT, VSOCK_PROXY_TOKEN_EXPORT, vsockProxyTLSOpts } from '../invmAgent';

export type SeqAck = { replicaId: string; epoch: number; boot: string; upTo: number; fenced?: boolean };
export type PullReq = { waitMs: number; acks: SeqAck[]; replicas: Array<{ replicaId: string; volumeId: string; epoch: number }> };
export type PullBatch = { replicaId: string; epoch: number; boot: string; ops: Array<{ clientSeq: number } & Record<string, unknown>> };
export type PullResp = { batches: PullBatch[]; cursors?: Record<string, number> };
export type PushReq = { replicaId: string; epoch: number; prev: number; last: number; entries: unknown[] };
export type PushResp = { cursor: number; applied: number; there: number; kept: number; gap?: boolean; lagMs?: number };

export type Transport = {
  pull(ip: string, body: PullReq, signal: AbortSignal): Promise<PullResp>;
  push(ip: string, body: PushReq): Promise<PushResp>;
};

/** The long poll a host may hold before it answers with nothing. */
export const PULL_WAIT_MS = 20_000;
const PULL_TIMEOUT_MS = PULL_WAIT_MS + 10_000;
const PUSH_TIMEOUT_MS = 15_000;
/** One host's hand-overs sequenced at once, at most: each holds a pool connection. */
export const SEQ_PARALLEL = 4;

async function post<T>(ip: string, path: string, body: unknown, signal: AbortSignal): Promise<T> {
  const r = await fetch(`https://${ip}:${VSOCK_PROXY_PORT_EXPORT}/v1/vol-seq/${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${VSOCK_PROXY_TOKEN_EXPORT}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
    // @ts-ignore Bun-specific TLS options, same as every vsock-proxy dial
    tls: await vsockProxyTLSOpts(),
  } as any);
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`vol-seq ${path} ${r.status}: ${text.slice(0, 200)}`), { status: r.status });
  return JSON.parse(text) as T;
}

/** The :18048 channel, as every control plane dial of a host. */
export const httpTransport: Transport = {
  pull: (ip, body, signal) => post<PullResp>(ip, 'pull', body, AbortSignal.any([signal, AbortSignal.timeout(PULL_TIMEOUT_MS)])),
  push: (ip, body) => post<PushResp>(ip, 'push', body, AbortSignal.timeout(PUSH_TIMEOUT_MS)),
};

export type PumpStats = {
  hosts: number; replicas: number; pulls: number; pullErrors: number; batches: number; ops: number;
  pushes: number; pushErrors: number; gaps: number; fenced: number; refused: number; lastPushMs: number;
  /** Hand-overs sequenced in one round trip (seqStream.ts sequenceFresh). */
  oneTrip: number;
};

/** Where a hand-over's time went, from the poll that brought it to the push that delivered it. */
export type HandOverTiming = { at: string; replicaId: string; to: string; lockMs: number; seqMs: number; queueMs: number; pushMs: number; totalMs: number };
export type PumpTimings = {
  seqMs: Pct; pushMs: Pct; totalMs: Pct;
  /** The latest hand-overs that took SLOW_MS or more end to end. */
  slow: HandOverTiming[];
};
type Pct = { n: number; p50: number | null; p99: number | null; max: number | null };

const SLOW_MS = 100;
const WINDOW = 1024;

function window() {
  const xs: number[] = [];
  return {
    add(x: number) { xs.push(x); if (xs.length > WINDOW) xs.shift(); },
    pct(): Pct {
      if (!xs.length) return { n: 0, p50: null, p99: null, max: null };
      const s = [...xs].sort((a, b) => a - b);
      return { n: s.length, p50: s[Math.floor(s.length / 2)], p99: s[Math.min(s.length - 1, Math.floor(s.length * 0.99))], max: s[s.length - 1] };
    },
  };
}

export type PumpOpts = {
  isLeader: () => boolean;
  transport?: Transport;
  list?: () => Promise<StreamReplica[]>;
  /**
   * Sequence one hand-over. `handTo` is who its rows will be pushed to: the
   * sequencer records each one's hand-over mark (driveLog.ts
   * recordLogHanded) in the same transaction, so the mark is down before
   * any push goes out and costs no round trip of its own. `known` is the
   * replica's volume and org as the replica list has them: with it a
   * hand-over whose plan is known up front takes one round trip.
   */
  sequence?: (hostId: string, body: unknown, handTo: HandTo[], known?: KnownReplica) => Promise<SequenceResult>;
  refreshMs?: number;
  waitMs?: number;
  log?: (msg: string) => void;
};

export function createSeqPump(opts: PumpOpts) {
  const transport = opts.transport ?? httpTransport;
  const list = opts.list ?? (() => streamReplicas());
  const sequence = opts.sequence ?? sequenceStream;
  const waitMs = opts.waitMs ?? PULL_WAIT_MS;
  const log = opts.log ?? ((m: string) => console.log(m));
  const stats: PumpStats = { hosts: 0, replicas: 0, pulls: 0, pullErrors: 0, batches: 0, ops: 0, pushes: 0, pushErrors: 0, gaps: 0, fenced: 0, refused: 0, lastPushMs: 0, oneTrip: 0 };
  const seqW = window(), pushW = window(), totalW = window();
  const slow: HandOverTiming[] = [];
  const now = () => performance.now();

  let replicas: StreamReplica[] = [];
  const byId = new Map<string, StreamReplica>();
  const loops = new Map<string, { ctl: AbortController; sig: string; done: Promise<void> }>();
  /** Per replica epoch (id:epoch): the seq its last successful push covered. */
  const pushed = new Map<string, number>();
  /** Per replica: its pushes, one after another. */
  const chains = new Map<string, Promise<void>>();
  /** Per volume: hand-overs sequenced one at a time, pushes queued in seq order. */
  const volLocks = new Map<string, Promise<unknown>>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const onHost = (hostId: string) => replicas.filter((r) => r.hostId === hostId);
  const sigOf = (rs: StreamReplica[]) => rs.map((r) => `${r.id}:${r.epoch}`).sort().join(',');

  async function withVolume<T>(volumeId: string, fn: () => Promise<T>): Promise<T> {
    const before = volLocks.get(volumeId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    const chained = before.then(() => mine);
    volLocks.set(volumeId, chained);
    await before.catch(() => {});
    try { return await fn(); } finally {
      release();
      if (volLocks.get(volumeId) === chained) volLocks.delete(volumeId);
    }
  }

  type Clock = { replicaId: string; polled: number; lockMs: number; seqMs: number; queued: number };
  function timed(c: Clock, to: string, started: number) {
    const done = now();
    const t: HandOverTiming = {
      at: new Date().toISOString(), replicaId: c.replicaId, to,
      lockMs: +c.lockMs.toFixed(1), seqMs: +c.seqMs.toFixed(1), queueMs: +(started - c.queued).toFixed(1),
      pushMs: +(done - started).toFixed(1), totalMs: +(done - c.polled).toFixed(1),
    };
    pushW.add(t.pushMs); totalW.add(t.totalMs);
    if (t.totalMs >= SLOW_MS) { slow.push(t); if (slow.length > 32) slow.shift(); }
  }

  /**
   * Per replica epoch: what waits for its push in flight, in seq order. The
   * next push carries all of it at once: a receiver that is slow to apply
   * gets one push for what piled up behind it, not one per hand-over. Keyed
   * by the epoch the rows were handed to (their mark is that epoch's), so a
   * reopened replica's rows never ride the old epoch's push.
   */
  const waiting = new Map<string, Array<{ r: Extract<SequenceResult, { kind: 'ok' }>; clock: Clock }>>();
  const keyOf = (t: { id: string; epoch: number }) => `${t.id}:${t.epoch}`;

  async function pushOnce(t: StreamReplica, items: Array<{ r: Extract<SequenceResult, { kind: 'ok' }>; clock: Clock }>) {
    const key = keyOf(t);
    // The replica as the pump knows it now: its address may have changed;
    // at another epoch (or gone) it is not pushed rows handed to this one,
    // it reads them from the log.
    const cur = byId.get(t.id);
    if (!cur || cur.epoch !== t.epoch) { pushed.delete(key); return; }
    const first = items[0].r;
    const prev = pushed.get(key) ?? first.fresh[0].seq - 1;
    const last = Math.max(...items.map((i) => i.r.last));
    const entries = items.flatMap((i) => i.r.fresh);
    const t0 = Date.now();
    const started = now();
    try {
      const resp = await transport.push(cur.ip, { replicaId: t.id, epoch: t.epoch, prev, last, entries });
      stats.pushes++;
      stats.lastPushMs = Date.now() - t0;
      for (const i of items) timed(i.clock, t.id, started);
      if (resp.gap) stats.gaps++;
      pushed.set(key, resp.cursor);
    } catch (e: any) {
      stats.pushErrors++;
      // Its chain is not known any more: the next push starts at its
      // first entry, and the replica reads the log for what lies between.
      pushed.delete(key);
      if (stats.pushErrors % 50 === 1) log(`[vol-seq] push to ${t.id} on ${t.hostId}: ${e?.message ?? e}`);
    }
  }

  function queuePush(t: StreamReplica, r: Extract<SequenceResult, { kind: 'ok' }>, clock: Clock) {
    const key = keyOf(t);
    const w = waiting.get(key);
    if (w) { w.push({ r, clock }); return; }
    waiting.set(key, [{ r, clock }]);
    const run = async () => {
      for (;;) {
        const items = waiting.get(key);
        if (!items?.length) { waiting.delete(key); return; }
        waiting.set(key, []);
        await pushOnce(t, items);
      }
    };
    const next = (chains.get(key) ?? Promise.resolve()).then(run, run);
    chains.set(key, next);
    void next.finally(() => { if (chains.get(key) === next) chains.delete(key); });
  }

  async function handle(hostId: string, b: PullBatch, polled: number): Promise<SeqAck> {
    const upTo = Math.max(0, ...b.ops.map((o) => Number(o.clientSeq) || 0));
    const ack: SeqAck = { replicaId: b.replicaId, epoch: b.epoch, boot: b.boot, upTo };
    const rep = byId.get(b.replicaId);
    const volumeId = rep?.volumeId ?? b.replicaId;
    const known = rep && rep.hostId === hostId ? { volumeId: rep.volumeId, orgId: rep.orgId } : undefined;
    stats.batches++;
    stats.ops += b.ops.length;
    const res = await withVolume(volumeId, async () => {
      const locked = now();
      // Pushed to exactly the replicas whose marks the transaction records.
      const targets = replicas.filter((t) => t.volumeId === volumeId && t.id !== b.replicaId);
      const handTo = targets.map((t) => ({ id: t.id, volumeId: t.volumeId, epoch: t.epoch }));
      const r = await sequence(hostId, b, handTo, known);
      const sequenced = now();
      seqW.add(sequenced - locked);
      if (r.kind === 'ok' && r.oneTrip) stats.oneTrip++;
      if (r.kind === 'ok' && r.fresh.length) {
        const clock: Clock = { replicaId: b.replicaId, polled, lockMs: locked - polled, seqMs: sequenced - locked, queued: sequenced };
        if (r.volumeId === volumeId) for (const t of targets) queuePush(t, r, clock);
      }
      return r;
    });
    if (res.kind === 'fenced') { stats.fenced++; return { ...ack, fenced: true }; }
    if (res.kind === 'refused') {
      // Taken off the host's queue all the same: a refused hand-over is
      // refused again, and the commit carries its changes.
      stats.refused++;
      log(`[vol-seq] ${b.replicaId} on ${hostId}: refused ${res.reply.status} ${JSON.stringify(res.reply.body).slice(0, 200)}`);
    }
    return ack;
  }

  async function hostLoop(hostId: string, ctl: AbortController) {
    let acks: SeqAck[] = [];
    let backoff = 250;
    while (!stopped && !ctl.signal.aborted) {
      const rs = onHost(hostId);
      if (!rs.length) return;
      let resp: PullResp;
      try {
        resp = await transport.pull(rs[0].ip, { waitMs, acks, replicas: rs.map((r) => ({ replicaId: r.id, volumeId: r.volumeId, epoch: r.epoch })) }, ctl.signal);
        acks = [];
        backoff = 250;
        stats.pulls++;
      } catch (e: any) {
        if (ctl.signal.aborted) return;
        stats.pullErrors++;
        if (stats.pullErrors % 20 === 1) log(`[vol-seq] pull from ${hostId}: ${e?.message ?? e}`);
        await Bun.sleep(backoff);
        backoff = Math.min(backoff * 2, 10_000);
        continue;
      }
      const polled = now();
      // Each replica's hand-over at once: a volume's are still sequenced in
      // order (withVolume queues them as they are started, in this order),
      // and one volume's transaction no longer waits for another's.
      // A few at a time (the pool has few connections), started in order.
      let failed = false;
      await eachLimited((resp.batches ?? []).filter((b) => b && Array.isArray(b.ops) && b.ops.length), SEQ_PARALLEL, async (b) => {
        try { acks.push(await handle(hostId, b, polled)); } catch (e: any) {
          // The database went away mid-hand-over: not acknowledged, so the
          // host sends it again (the log dedupes what was written).
          log(`[vol-seq] sequence ${b.replicaId}: ${e?.message ?? e}`);
          failed = true;
        }
      });
      if (failed) await Bun.sleep(500);
    }
  }

  function startLoop(hostId: string, sig: string) {
    const ctl = new AbortController();
    const entry = { ctl, sig, done: Promise.resolve() };
    loops.set(hostId, entry);
    entry.done = hostLoop(hostId, ctl).catch((e) => log(`[vol-seq] loop ${hostId}: ${e?.message ?? e}`)).finally(() => {
      if (loops.get(hostId) === entry) loops.delete(hostId);
    });
  }

  async function tick() {
    if (stopped) return;
    if (!opts.isLeader()) {
      for (const [, l] of loops) l.ctl.abort();
      replicas = [];
      byId.clear();
      return;
    }
    let next: StreamReplica[];
    try { next = await list(); } catch (e: any) { log(`[vol-seq] list: ${e?.message ?? e}`); return; }
    replicas = next.filter((r) => r.ip);
    byId.clear();
    for (const r of replicas) byId.set(r.id, r);
    for (const k of [...pushed.keys()]) {
      const [id, epoch] = k.split(':');
      if (byId.get(id)?.epoch !== Number(epoch)) pushed.delete(k);
    }
    const hosts = new Set(replicas.map((r) => r.hostId));
    for (const [h, l] of loops) {
      // Gone, or its set changed: the poll in flight carries the old set, so
      // it is cut short and the next one carries the new.
      if (!hosts.has(h) || l.sig !== sigOf(onHost(h))) l.ctl.abort();
    }
    for (const h of hosts) {
      const l = loops.get(h);
      if (!l || l.ctl.signal.aborted) {
        if (l) await l.done;
        if (!stopped && opts.isLeader()) startLoop(h, sigOf(onHost(h)));
      }
    }
    stats.hosts = hosts.size;
    stats.replicas = replicas.length;
  }

  return {
    stats: () => ({ ...stats }),
    timings: (): PumpTimings => ({ seqMs: seqW.pct(), pushMs: pushW.pct(), totalMs: totalW.pct(), slow: [...slow] }),
    tick,
    start() {
      if (timer) return;
      stopped = false;
      void tick();
      timer = setInterval(() => { void tick(); }, opts.refreshMs ?? 2000);
      (timer as any).unref?.();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      for (const [, l] of loops) l.ctl.abort();
      await Promise.all([...loops.values()].map((l) => l.done));
      await Promise.all([...chains.values()]);
    },
    /** Tests: wait for every queued push. */
    async drain() {
      for (;;) {
        const c = [...chains.values()];
        if (!c.length) return;
        await Promise.all(c);
      }
    },
  };
}

let pump: ReturnType<typeof createSeqPump> | null = null;

/** Starts the region's pump (it idles off the leader). */
export function startSeqPump(isLeader: () => boolean): void {
  if (pump) return;
  pump = createSeqPump({ isLeader });
  pump.start();
}

export function seqPumpStats(): PumpStats | null {
  return pump?.stats() ?? null;
}

export function seqPumpTimings(): PumpTimings | null {
  return pump?.timings() ?? null;
}
