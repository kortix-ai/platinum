// The way of a trace batch from the control plane, which took it from an app's VM, to the store. This file is both ends
// of the call between them:
//
//   api/otlp.ts  →  sendTraces()  ~ client.ts handOver ~>  takeTraces(), in the telemetry process
//                                                          →  its turn  →  unpack  →  read  →  thin out  →  mask  →  accept()
//
// The control plane checks who sends and how much; what is in a batch is read here and only here, as the thread over
// there serves every visitor. A batch costs what its sender likes to make it cost, within the limits of apps/otlp.ts. So
// batches are read one after the other, an org at a time, and no faster than RATE.
import { MAX_SENT, Unreadable, readTraces, unpack } from '../apps/otlp';
import { handOver } from './client';
import { pace } from './pace';
import type { Telemetry } from './process';
import { sampledOut } from './sampling';
import { type Sender, spanRows } from './spans';
import { Refused, passes } from './spool';

const ROUTE = 'traces';
export type From = Sender & { format: 'protobuf' | 'json'; gzip: boolean };
/** What became of a batch. `refused` is the HTTP status to give: 429 and 503 can be sent again as they are, 400 and 413 cannot. `soon`: in a few seconds. */
export type Outcome = { kept: number; rejected: number; why: string } | { refused: 400 | 413 | 429 | 503; why: string; soon?: true };

/** Who sent it goes in front of the batch, as JSON. Secrets are looked for in every text of it, so there is an end to them. */
export const MAX_SECRETS = 500, MAX_FROM = 512 * 1024;
/** One box reads this much a second, unpacked, and rests at least as long as it worked. */
const RATE = 2 * 1024 * 1024;
/** The least a batch counts as: an empty one costs something too. */
const LEAST = 8 * 1024;
const WAITING = 64, WAITING_ORG = 8;
/** Whoever waited this long is told to come back, before the control plane gives up on it. */
const PATIENCE_MS = 8_000;

const BUSY: Outcome = { refused: 429, why: 'too many traces are being read at the moment' };
const AWAY: Outcome = { refused: 503, why: 'traces cannot be taken at the moment' };
const FULL: Outcome = { refused: 503, why: 'there is no memory for more traces at the moment', soon: true };

// ── the control plane's end ────────────────────────────────────────────────────────────────────────────────────────

/** Can what this sender's spans say be shown to nobody else? Not with more secrets than can be looked for. */
export const maskable = (secrets: string[]): boolean => secrets.length <= MAX_SECRETS && JSON.stringify(secrets).length <= MAX_FROM / 2;

/** Hands a batch over as it was sent. Never throws. */
export async function sendTraces(from: From, batch: Uint8Array): Promise<Outcome> {
  const head = Buffer.from(JSON.stringify(from)), size = Buffer.alloc(4);
  size.writeUInt32BE(head.length);
  const res = await handOver(ROUTE, Buffer.concat([size, head, batch]));
  if (!res?.ok) return (await res?.json().catch(() => null) as { error?: string } | null)?.error === 'memory' ? FULL : AWAY;
  return await res.json().catch(() => AWAY) as Outcome;
}

// ── the telemetry process's end ────────────────────────────────────────────────────────────────────────────────────

/** `run` for one at a time: the orgs that wait take turns. Says BUSY to who comes when too many wait, or waited too long. */
export function turns(o: { rate?: number; patienceMs?: number } = {}) {
  type Job = { run: () => Promise<{ outcome: Outcome; size: number }>; done: (r: Outcome | Promise<Outcome>) => void; at: number };
  const waiting = new Map<string, Job[]>();
  let all = 0, going = false;
  async function go(): Promise<void> {
    going = true;
    for (let next = waiting.entries().next(); !next.done; next = waiting.entries().next()) {
      const [org, jobs] = next.value, job = jobs.shift()!;
      // To the back, behind every other org.
      waiting.delete(org); all--;
      if (jobs.length) waiting.set(org, jobs);
      const t = performance.now();
      if (t - job.at > (o.patienceMs ?? PATIENCE_MS)) { job.done(BUSY); continue; }
      let size = LEAST;
      try { const r = await job.run(); size = Math.max(size, r.size); job.done(r.outcome); } catch (e) { job.done(Promise.reject(e)); }
      const worked = performance.now() - t;
      await Bun.sleep(Math.max(worked, 1000 * size / (o.rate ?? RATE) - worked));
    }
    going = false;
  }
  return (org: string, run: Job['run']): Promise<Outcome> => {
    const jobs = waiting.get(org) ?? [];
    if (all >= WAITING || jobs.length >= WAITING_ORG) return Promise.resolve(BUSY);
    return new Promise((done) => {
      jobs.push({ run, done, at: performance.now() }); waiting.set(org, jobs); all++;
      if (!going) void go();
    });
  };
}

/** Reads the batches the control planes of this box hand over. Register before listen(). */
export function takeTraces(t: Pick<Telemetry, 'route' | 'accept' | 'dayLeft' | 'leftOut'>): void {
  const turn = turns(), thin = pace((org, app) => t.dayLeft('spans', org, app));
  t.route(ROUTE, 4 + MAX_FROM + MAX_SENT, ({ bytes }) => {
    const at = 4 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
    const from = JSON.parse(new TextDecoder().decode(bytes.subarray(4, at))) as From, sent = bytes.subarray(at);
    return turn(from.orgId, () => take(t, thin, from, sent));
  });
}

async function take(t: Pick<Telemetry, 'accept' | 'leftOut'>, thin: ReturnType<typeof pace>, from: From, sent: Uint8Array): Promise<{ outcome: Outcome; size: number }> {
  let size = sent.length;
  try {
    const batch = from.gzip ? await unpack(sent) : sent;
    size = batch.length;
    const read = await readTraces(batch, from.format), { rejected, why } = read;
    // Before they are masked, which is what costs most.
    const { spans, oneOf } = thin(from.orgId, from.appId, read.spans), sampled = read.spans.length - spans.length;
    // On purpose, so the sender is not told of them: it would send them again, or say that something is wrong. Whoever
    // looks at the traces is. Only once it is settled what becomes of the others: a batch that comes again comes whole.
    const tellSampled = () => { if (sampled) t.leftOut('spans', from.orgId, from.appId, sampledOut(oneOf), sampled, 0); };
    if (!spans.length) { tellSampled(); return { outcome: { kept: 0, rejected, why }, size }; }
    const rows = (await spanRows(from, spans)).map((r) => ({ ...r, one_of: oneOf }));
    try {
      const kept = await t.accept('spans', rows), over = rows.length - kept;
      tellSampled();
      return { outcome: { kept, rejected: rejected + over, why: over ? 'the app, or its organization, has sent all the traces that are kept of one day' : why }, size };
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      if (passes(e)) return { outcome: e.reason === 'memory' ? FULL : AWAY, size };
      tellSampled();
      // A disk stays full for longer than a sender should try again.
      return { outcome: { kept: 0, rejected: rejected + rows.length, why: 'there is no room for more traces at the moment' }, size };
    }
  } catch (e) {
    if (e instanceof Unreadable) return { outcome: { refused: e.status, why: e.message }, size };
    throw e;
  }
}
