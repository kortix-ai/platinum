// The worker's copy of its log to the control plane. The event log on the
// state volume is what the worker writes first (fsynced); this sends every
// event after it to the control plane, which keeps them in its database and
// serves the session's history (events, messages, blobs) from there, without
// waking the sandbox. Blobs an event refers to go up once each.
//
//   POST /agent-worker/v1/journal          {"events": [...]} → {"acked_seq", "missing_blobs"}
//   PUT  /agent-worker/v1/blobs/<blob>     the bytes, with their media type
//
// Sent shortly after each append (batched), at boot (what the last sandbox did
// not get to send), and on shutdown. The control plane takes a seq once: a
// resend is harmless. How far it acknowledged is kept in <state>/journal.json.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BlobStore } from './blobs.ts';
import type { EventLog } from './eventlog.ts';
import type { WorkerLog } from './log.ts';
import type { SessionEvent } from './protocol.ts';

/** How long after an append the batch goes: one request per burst of events. */
export const JOURNAL_DELAY_MS = 150;
const BATCH_EVENTS = 500;
const BATCH_BYTES = 2 * 1024 * 1024;
const RETRY_MAX_MS = 30_000;

/**
 * How the worker names itself to the control plane. Not by `authorization`
 * alone: a session whose model or connector is on the control plane's own host
 * (Platinum's inference gateway) has a secret bound there, and the egress proxy
 * writes that over `authorization` on every request to the host.
 */
export const tokenHeaders = (token: string) => ({ 'x-agent-token': token, authorization: `Bearer ${token}` });

export class Journal {
  private acked: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private failures = 0;
  private stopped = false;
  private readonly stateFile: string;

  constructor(
    private readonly opts: { apiUrl: string; token: string; stateDir: string; log: EventLog; blobs: BlobStore; logger: WorkerLog; delayMs?: number },
  ) {
    this.stateFile = join(opts.stateDir, 'journal.json');
    let acked = 0;
    try { acked = Number(JSON.parse(readFileSync(this.stateFile, 'utf8')).acked_seq) || 0; } catch { /* first boot */ }
    this.acked = acked;
    opts.log.subscribe((e) => { if ('seq' in e) this.schedule(); });
  }

  get ackedSeq() { return this.acked; }

  /** Sends whatever the control plane does not have yet (a boot, and what a past sandbox left). */
  start() { this.schedule(0); }

  private schedule(delay = this.opts.delayMs ?? JOURNAL_DELAY_MS) {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, delay);
  }

  /** Sends until the control plane has every event, one flush at a time. */
  flush(): Promise<void> {
    if (this.running) return this.running.then(() => (this.acked < this.opts.log.lastSeq ? this.flush() : undefined));
    // Cleared by the run itself, once it is stored: a run with nothing to send
    // finishes before the assignment below, and a `finally` inside it would
    // clear `running` too early and leave a settled promise in its place.
    const run = this.drain();
    this.running = run;
    void run.then(() => { if (this.running === run) this.running = null; });
    return run;
  }

  private async drain(): Promise<void> {
    try {
      while (this.acked < this.opts.log.lastSeq) await this.sendBatch();
      this.failures = 0;
    } catch (e) {
      this.failures++;
      this.opts.logger.error('journal', e, { acked_seq: this.acked, last_seq: this.opts.log.lastSeq, failures: this.failures });
      const delay = Math.min(500 * 2 ** this.failures, RETRY_MAX_MS);
      if (!this.stopped) setTimeout(() => this.schedule(0), delay);
    }
  }

  private async sendBatch() {
    const batch: SessionEvent[] = [];
    let bytes = 0;
    for (const e of this.opts.log.list(this.acked, BATCH_EVENTS)) {
      const size = JSON.stringify(e).length;
      if (batch.length && bytes + size > BATCH_BYTES) break;
      batch.push(e);
      bytes += size;
    }
    const t0 = Date.now();
    const r = await this.call('POST', '/journal', JSON.stringify({ events: batch }), 'application/json');
    const body: any = await r.json();
    for (const blob of body.missing_blobs ?? []) {
      const got = this.opts.blobs.get(blob);
      if (!got) { this.opts.logger.write('error', { where: 'journal_blob', blob, message: 'the control plane asked for a blob this session does not hold' }); continue; }
      await this.call('PUT', `/blobs/${encodeURIComponent(blob)}`, got.bytes, got.mime_type);
    }
    const acked = Number(body.acked_seq);
    if (!Number.isFinite(acked) || acked < batch[0].seq - 1) throw new Error(`the control plane acknowledged ${body.acked_seq} for events ${batch[0].seq}..${batch.at(-1)!.seq}`);
    this.acked = Math.max(this.acked, acked);
    writeFileSync(this.stateFile, JSON.stringify({ acked_seq: this.acked }));
    this.opts.logger.write('journal', { from: batch[0].seq, to: batch.at(-1)!.seq, acked_seq: this.acked, blobs: (body.missing_blobs ?? []).length, ms: Date.now() - t0 });
    // Nothing moved: the control plane is missing something earlier. Stop and retry later rather than spin.
    if (acked < batch.at(-1)!.seq) throw new Error(`the control plane is at ${acked}, short of ${batch.at(-1)!.seq}`);
  }

  private async call(method: string, path: string, body: string | Uint8Array, type: string): Promise<Response> {
    const res = await fetch(`${this.opts.apiUrl}/agent-worker/v1${path}`, {
      method,
      headers: { ...tokenHeaders(this.opts.token), 'content-type': type },
      body: body as any,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    return res;
  }

  /** On shutdown: one last send, bounded. */
  async close(timeoutMs = 5000) {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await Promise.race([this.flush(), Bun.sleep(timeoutMs)]);
    this.stopped = true;
  }
}
