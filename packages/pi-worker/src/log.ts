// The worker's log: one JSON object per line, to stdout (the sandbox's own log)
// and to <state>/logs/worker.log on the state volume, so it outlives the
// sandbox and the next one appends to it. The file is capped: past
// LOG_MAX_BYTES it becomes worker.log.1 (one previous file is kept).
// GET /v1/logs serves its tail; the control plane serves that as
// /v1/sessions/:id/logs.
//
// Lines carry what explains a session: what booted (agent version, worker
// release), extension installs, every recorded event (with tool durations),
// every request to the worker but /health, and every error. Never message
// text, tool input or output, or credentials: those are in the event log, or
// nowhere.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DeltaEvent, SessionEvent } from './protocol.ts';

export const LOG_MAX_BYTES = 5 * 1024 * 1024;

export class WorkerLog {
  private readonly file: string | null;
  private readonly toolStarted = new Map<string, number>();

  constructor(stateDir: string | null, private readonly quiet = false) {
    this.file = stateDir ? join(stateDir, 'logs', 'worker.log') : null;
    if (this.file) mkdirSync(join(stateDir!, 'logs'), { recursive: true });
  }

  write(event: string, fields: Record<string, unknown> = {}) {
    const line = JSON.stringify({ at: new Date().toISOString(), event, ...fields });
    if (!this.quiet) console.log(line);
    if (!this.file) return;
    try {
      if (existsSync(this.file) && statSync(this.file).size > LOG_MAX_BYTES) renameSync(this.file, `${this.file}.1`);
      appendFileSync(this.file, `${line}\n`);
    } catch (e: any) {
      if (!this.quiet) console.error(`[pi-worker] log write failed: ${e?.message ?? e}`);
    }
  }

  error(where: string, e: unknown, fields: Record<string, unknown> = {}) {
    const err = e as any;
    this.write('error', { where, message: String(err?.message ?? err).slice(0, 2000), ...(err?.code ? { code: err.code } : {}), stack: String(err?.stack ?? '').split('\n').slice(1, 6).join('\n'), ...fields });
  }

  /** A recorded event, without its content: what happened, in order. */
  sessionEvent(e: SessionEvent | DeltaEvent) {
    if (!('seq' in e)) return;
    const base = { seq: e.seq, type: e.type };
    switch (e.type) {
      case 'agent.tool_use':
        this.toolStarted.set(e.tool_use_id, Date.now());
        return this.write('session_event', { ...base, tool: e.name, tool_use_id: e.tool_use_id, permission: e.evaluated_permission });
      case 'agent.custom_tool_use':
        return this.write('session_event', { ...base, tool: e.name, tool_use_id: e.custom_tool_use_id, permission: e.evaluated_permission });
      case 'agent.tool_result': {
        const started = this.toolStarted.get(e.tool_use_id);
        this.toolStarted.delete(e.tool_use_id);
        return this.write('session_event', { ...base, tool: e.name, tool_use_id: e.tool_use_id, is_error: e.is_error, ...(started ? { ms: Date.now() - started } : {}) });
      }
      case 'session.status_idle':
        return this.write('session_event', { ...base, stop_reason: e.stop_reason.type, ...(e.stop_reason.type === 'error' ? { message: e.stop_reason.message } : {}) });
      case 'session.error':
        return this.write('session_event', { ...base, message: e.error.message });
      case 'span.model_request_end':
        return this.write('session_event', { ...base, model: e.model, usage: e.usage });
      case 'session.updated':
        return this.write('session_event', { ...base, agent_version: e.agent_version, worker: e.worker });
      case 'session.status_rescheduled':
        return this.write('session_event', { ...base, reason: e.reason });
      default:
        return this.write('session_event', base);
    }
  }

  /** The last `n` lines, oldest first, from the current file and the one before it. */
  tail(n: number): string[] {
    if (!this.file) return [];
    const read = (f: string) => { try { return readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
    const cur = read(this.file);
    const lines = cur.length >= n ? cur : [...read(`${this.file}.1`), ...cur];
    return lines.slice(-n);
  }
}
