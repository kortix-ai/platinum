// The session's event log: one JSON line per event in <state>/events.jsonl.
//
// The file is the record. It lives on the session's state volume beside PI's
// own session JSONL, so a worker that starts on another host reads the same
// history back. Each append is written and fsynced before subscribers hear of
// it, so an event a client saw is an event a restart keeps. On an `fsync`
// volume that fsync is also what makes the write survive the host.

import { closeSync, fsyncSync, openSync, readFileSync, writeSync, existsSync, mkdirSync, truncateSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DeltaEvent, SessionEvent, SessionEventBody } from './protocol.ts';

export type Listener = (event: SessionEvent | DeltaEvent) => void;

export class EventLog {
  private readonly events: SessionEvent[] = [];
  private readonly listeners = new Set<Listener>();
  private fd: number;
  private closed = false;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const text = readFileSync(path, 'utf8');
      // A line cut short by a crash mid-write was never acknowledged. Cut it
      // off, or the next append would be glued onto it.
      const whole = text.lastIndexOf('\n') + 1;
      if (whole < text.length) truncateSync(path, Buffer.byteLength(text.slice(0, whole)));
      for (const line of text.slice(0, whole).split('\n')) {
        if (line.trim()) this.events.push(JSON.parse(line));
      }
    }
    this.fd = openSync(path, 'a');
  }

  get lastSeq(): number {
    return this.events.length ? this.events[this.events.length - 1].seq : 0;
  }

  last(): SessionEvent | undefined {
    return this.events[this.events.length - 1];
  }

  append(body: SessionEventBody): SessionEvent {
    const seq = this.lastSeq + 1;
    const event = { id: eventId(seq), seq, processed_at: new Date().toISOString(), ...body } as SessionEvent;
    // A closed log belongs to a worker that is shutting down: what it would
    // still say is lost, exactly as if the process had died.
    if (this.closed) return event;
    writeSync(this.fd, JSON.stringify(event) + '\n');
    fsyncSync(this.fd);
    this.events.push(event);
    for (const l of this.listeners) l(event);
    return event;
  }

  /** Stream-only output: delivered to live listeners, never written. */
  emitDelta(delta: DeltaEvent): void {
    for (const l of this.listeners) l(delta);
  }

  list(after = 0, limit = 1000): SessionEvent[] {
    // seq is 1-based and dense, so the first event after `after` is at index `after`.
    return this.events.slice(Math.max(0, after), Math.max(0, after) + limit);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.closed = true;
    try { closeSync(this.fd); } catch { /* already closed */ }
  }
}

export function eventId(seq: number): string {
  return `sevt_${String(seq).padStart(10, '0')}`;
}
