// EXPERIMENTAL. Agent runs: a coding agent working in a sandbox.
//
//   const run = await sbx.agents.start({ agent: 'claude-code', prompt: 'Fix the failing test' });
//   for await (const ev of run.events()) {
//     if (ev.type === 'message' && ev.role === 'assistant') console.log(ev.text);
//     if (ev.type === 'tool_call') await run.send('Also update the changelog');
//   }
//
// The event log is kept in the sandbox, so a stream resumes exactly where it
// stopped and one opened late still starts at the first event.

import { PlatinumConnectionError, PlatinumError, errorFromResponse } from './errors.js';
import type { Platinum } from './index.js';
import { resourceIdSegment } from './resource-id.js';

export type AgentName = 'claude-code' | 'codex' | 'opencode' | 'pi';
export type AgentRunStatus = 'running' | 'idle' | 'completed' | 'failed' | 'cancelled';

export interface AgentRunUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  /** As the agent reports it. null for an agent that reports none. */
  cost_usd: number | null;
}

export interface AgentRunInfo {
  id: string;
  sandbox_id: string;
  agent: AgentName;
  model: string | null;
  cwd: string;
  status: AgentRunStatus;
  /** The agent's own session id, to resume it by hand with its CLI. */
  session_id: string | null;
  usage: AgentRunUsage | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

interface AgentRunEventBase {
  seq: number;
  at: string;
  /** Pass it as `after` to continue behind this event. */
  cursor: number;
  /** The agent's own event this one was made from. */
  raw?: unknown;
  /** A text in this event was over 64 Ki characters and was cut. */
  truncated?: boolean;
  raw_truncated?: boolean;
}
export type AgentRunEvent = AgentRunEventBase & (
  | { type: 'status'; status: AgentRunStatus; reason?: string; message?: string }
  | { type: 'message'; role: 'user' | 'assistant'; text: string; thinking?: boolean; id?: string }
  | { type: 'tool_call'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; id: string; output: string; is_error: boolean }
  | ({ type: 'usage' } & AgentRunUsage)
  | { type: 'error'; message: string }
);

export interface AgentRunStartOptions {
  /** Default: the default agent of the sandbox's agent profile. */
  agent?: AgentName;
  prompt: string;
  /** Default: the profile's model, else the agent's own. OpenCode and PI take `provider/model`. */
  model?: string;
  /** An absolute path that exists. Default `/workspace`. */
  cwd?: string;
  /** Keep the run open this long after the agent finishes, for another `send()`. Default 0: the run ends with the work. */
  idleTimeoutS?: number;
}
export interface AgentRunEventsOptions {
  /** Start behind this cursor. Default: the first event. */
  after?: number;
  signal?: AbortSignal;
}

const ENDED: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled']);
/** The server ends a connection after 30 minutes; this only catches one that stalled. */
const CONNECTION_MS = 31 * 60_000;
const MAX_FAILURES = 5;

export class AgentRun {
  constructor(private readonly client: Platinum, private readonly sandboxId: string, readonly id: string) {}

  private get path(): string {
    return `/v1/sandboxes/${resourceIdSegment(this.sandboxId, 'sandbox id')}/agent-runs/${resourceIdSegment(this.id, 'agent run id')}`;
  }

  async info(): Promise<AgentRunInfo> { return this.client.request<AgentRunInfo>('GET', this.path); }

  /** Give the working agent another message. It takes it up between two steps, without stopping. */
  async send(text: string): Promise<{ id: string }> {
    return this.client.request<{ id: string }>('POST', `${this.path}/messages`, { text });
  }

  /** Stop the agent and the commands it is running. */
  async cancel(): Promise<AgentRunInfo> { return this.client.request<AgentRunInfo>('POST', `${this.path}/cancel`, {}); }

  /** Follow the run to its end. With `idleTimeoutS`, an `idle` run is one waiting for you: `send()` or `break`. */
  async *events(opts: AgentRunEventsOptions = {}): AsyncGenerator<AgentRunEvent, void, unknown> {
    let after = opts.after ?? 0;
    for (let failures = 0; ;) {
      let why = 'the stream closed';
      try {
        for await (const e of this.connect(after, opts.signal)) {
          failures = 0;
          after = e.cursor;
          yield e;
          if (e.type === 'status' && ENDED.has(e.status)) return;
        }
      } catch (e) {
        if (opts.signal?.aborted) return;
        if (e instanceof PlatinumError && e.status >= 400 && e.status < 500) throw e;
        why = e instanceof Error ? e.message : String(e);
      }
      if (opts.signal?.aborted) return;
      if (++failures > MAX_FAILURES) throw new PlatinumConnectionError(undefined, `GET ${this.path}/events kept dropping at cursor ${after}: ${why}`);
      await new Promise((r) => setTimeout(r, Math.min(250 * 2 ** (failures - 1), 5_000)));
    }
  }

  /** Wait for the run to end. */
  async wait(opts?: { signal?: AbortSignal }): Promise<AgentRunInfo> {
    for await (const _ of this.events(opts)) { /* to the end */ }
    return this.info();
  }

  private async *connect(after: number, signal?: AbortSignal): AsyncGenerator<AgentRunEvent, void, unknown> {
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    const timer = setTimeout(abort, CONNECTION_MS);
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const path = `${this.path}/events`;
      const res = await this.client.requestOnce<Response>('GET', path, undefined, { query: { after }, rawResponse: true, signal: ctl.signal });
      if (!res.ok) throw errorFromResponse('GET', path, res.status, await res.json().catch(() => null));
      reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += decoder.decode(value, { stream: true });
        const frames = buf.split('\n\n');
        buf = frames.pop()!;
        for (const frame of frames) {
          const data = frame.split('\n').find((l) => l.startsWith('data:'));
          if (!data) continue;   // a keepalive
          const e = JSON.parse(data.slice(5));
          if (e.type === 'stream_error') throw new Error(e.error);
          yield e as AgentRunEvent;
        }
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      ctl.abort();
      reader?.cancel().catch(() => {});
    }
  }
}

/** `sandbox.agents`. EXPERIMENTAL: the routes answer 404 for an organization without it. */
export class SandboxAgents {
  constructor(private readonly client: Platinum, private readonly sandboxId: string) {}

  private get path(): string { return `/v1/sandboxes/${resourceIdSegment(this.sandboxId, 'sandbox id')}/agent-runs`; }

  /** Start an agent on a prompt. The sandbox must be running and hold the agent and a key for it. */
  async start(opts: AgentRunStartOptions): Promise<AgentRun> {
    const { idleTimeoutS, ...rest } = opts;
    const r = await this.client.request<AgentRunInfo>('POST', this.path, { ...rest, ...(idleTimeoutS !== undefined ? { idle_timeout_s: idleTimeoutS } : {}) });
    return new AgentRun(this.client, this.sandboxId, r.id);
  }

  /** The newest 50 runs, newest first. */
  async list(): Promise<AgentRunInfo[]> { return (await this.client.request<{ data: AgentRunInfo[] }>('GET', this.path)).data; }

  /** A run by its id. Throws NotFoundError when this sandbox has no such run. */
  async get(id: string): Promise<AgentRun> {
    const run = new AgentRun(this.client, this.sandboxId, id);
    await run.info();
    return run;
  }
}
