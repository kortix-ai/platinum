// BETA. Hosted agents: you define an agent once, Platinum runs its sessions.
//
//   const agent = await client.agents.create({ name: 'coder', model: { provider: 'anthropic', id: 'claude-opus-5-5' }, model_secret: 'anthropic' });
//   const session = await client.sessions.create({ agent: agent.id });
//   const { text } = await session.run('Create a Bun HTTP server in server.ts', { onText: (t) => process.stdout.write(t) });
//
// A session is a conversation and its files, each on a volume of its own. Its
// sandbox stops when idle and comes back on the next message.

import { PlatinumConnectionError, PlatinumError } from './errors.js';
import type { Platinum } from './index.js';
import { resourceIdSegment } from './resource-id.js';
import { sseFrames } from './sse.js';

export type HostedAgentBuiltinTool = 'bash' | 'read' | 'write' | 'edit' | 'ls' | 'grep' | 'glob' | 'web_fetch';
export type HostedAgentPermission = 'always_allow' | 'always_ask';

export interface HostedAgentModel {
  /** A provider PI knows (`anthropic`, `openai`, `google`, …), or any name with `base_url`. */
  provider: string;
  id: string;
  api?: 'anthropic-messages' | 'openai-completions' | 'openai-responses';
  base_url?: string;
  thinking?: 'off' | 'minimal' | 'low' | 'medium' | 'high';
}

export interface HostedAgentToolset {
  type: 'agent_toolset';
  default_config?: { enabled?: boolean; permission_policy?: HostedAgentPermission };
  configs?: Array<{ name: HostedAgentBuiltinTool; enabled?: boolean; permission_policy?: HostedAgentPermission }>;
}
/** A tool your code runs: give `run()` a function of the same name in `tools`. */
export interface HostedAgentCustomTool {
  type: 'custom';
  name: string;
  description: string;
  /** A JSON Schema with `type: 'object'`. */
  input_schema: Record<string, unknown>;
  permission_policy?: HostedAgentPermission;
}

/** A connector: a remote MCP server the agent may call. */
export interface HostedAgentMcpServer {
  name: string;
  url: string;
  headers?: Record<string, string>;
  /** The organization secret that holds its key. The sandbox never sees its value. */
  secret?: string;
  /** Default `always_ask`: each call waits for an approval. */
  permission_policy?: HostedAgentPermission;
}

export interface HostedAgentDefinition {
  name: string;
  description?: string | null;
  model: HostedAgentModel;
  /** The organization secret that holds the model's key. The sandbox never sees its value. */
  model_secret?: string | null;
  system?: string | null;
  /** Default: every built-in tool. */
  tools?: Array<HostedAgentToolset | HostedAgentCustomTool>;
  mcp_servers?: HostedAgentMcpServer[];
  skills?: Array<{ name: string; description: string; content: string }>;
  /** PI packages, pinned: `npm:<name>@<exact version>` or `git:<repo>@<ref>`. */
  extensions?: string[];
  sandbox?: { image?: string; setup?: string[]; cpu?: number; ram_mb?: number; disk_gb?: number; cwd?: string };
  metadata?: Record<string, string>;
}
/** Left out: kept. Arrays replace in full, `null` clears, `metadata` merges per key. */
export type HostedAgentUpdate = Partial<Omit<HostedAgentDefinition, 'metadata'>> & {
  /** Refuse (409 `version_conflict`) unless the agent is still at this version. */
  version?: number;
  metadata?: Record<string, string | null>;
};
export interface HostedAgent extends HostedAgentDefinition {
  id: string;
  version: number;
  metadata: Record<string, string>;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}
export interface HostedAgentVersion { agent_id: string; version: number; config: HostedAgentDefinition; created_at: string }

/** What one session changes of its agent. `null` goes back to the agent's. */
export interface AgentSessionOverrides {
  /** Variables for the commands the agent runs. Merged per name; never read back. */
  env?: Record<string, string | null>;
  /** Organization secrets bound to this session's sandbox, besides the model's. */
  secrets?: string[];
  model?: HostedAgentModel | null;
  model_secret?: string | null;
  /** Added after the agent's system prompt. */
  instructions?: string | null;
}
export interface AgentSessionMount { volume: string; path: string; read_only?: boolean }
export interface AgentSessionCreateOptions extends AgentSessionOverrides {
  /** An agent id, or one version of it. */
  agent: string | { id: string; version?: number };
  title?: string | null;
  metadata?: Record<string, string>;
  /** Volumes of your organization to share with this session. They outlive it. */
  mounts?: AgentSessionMount[];
  /** `latest`: an idle session moves to its agent's newest version before a message. Default `pinned`. */
  version_policy?: 'pinned' | 'latest';
  /** Sent as soon as the session is up. */
  initial_events?: AgentSessionInput[];
}
export interface AgentSessionUpdate extends AgentSessionOverrides {
  agent?: { version: number | 'latest' };
  version_policy?: 'pinned' | 'latest';
  title?: string | null;
  metadata?: Record<string, string | null>;
}
export interface AgentSessionForkOptions extends AgentSessionOverrides {
  title?: string | null;
  metadata?: Record<string, string | null>;
  initial_events?: AgentSessionInput[];
}

export interface AgentSessionInfo {
  id: string;
  agent: { id: string; version: number };
  version_policy: 'pinned' | 'latest';
  title: string | null;
  metadata: Record<string, string>;
  /** The sandbox: `provisioning`, `ready`, `stopped`, `failed`, `deleting`. */
  worker_status: string;
  /** The agent: `idle`, `running`, `requires_action`, or the sandbox's status while it cannot answer. */
  status: string;
  pending_event_ids: string[];
  last_event_seq: number;
  error: string | null;
  resources: { sandbox_id: string | null; state_volume_id: string | null; workspace_volume_id: string | null; image_key: string | null };
  mounts: AgentSessionMount[];
  overrides: Omit<AgentSessionOverrides, 'env'>;
  env_names: string[];
  forked_from: { session_id: string; at_seq: number } | null;
  created_at: string;
  updated_at: string;
}

export type AgentSessionContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mime_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' }
  | { type: 'image'; blob: string }
  | { type: 'image'; path: string };
/** What you send. */
export type AgentSessionInput =
  /** `client_id`: the same id again is the same message, never run twice. */
  | { type: 'user.message'; content: AgentSessionContent[]; client_id?: string }
  | { type: 'user.interrupt' }
  | { type: 'user.tool_confirmation'; tool_use_id: string; result: 'allow' | 'deny'; deny_message?: string }
  | { type: 'user.custom_tool_result'; custom_tool_use_id: string; content: AgentSessionContent[]; is_error?: boolean };

export type AgentSessionStopReason =
  | { type: 'end_turn' } | { type: 'interrupted' }
  | { type: 'requires_action'; event_ids: string[] }
  | { type: 'error'; message: string };
/** Recorded content: an image and a long text point at a blob. */
export type AgentSessionBlock =
  | { type: 'text'; text: string; truncated?: boolean; blob?: string; size?: number }
  | { type: 'image'; blob: string; mime_type: string; size: number };
export interface AgentSessionUsage {
  input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number;
}
/** What the session records: `seq` is 1, 2, 3… with no gaps. */
export type AgentSessionEvent = { id: string; seq: number; processed_at: string } & (
  | { type: 'user.message'; content: AgentSessionBlock[]; client_id?: string }
  | { type: 'user.interrupt' }
  | { type: 'user.tool_confirmation'; tool_use_id: string; result: 'allow' | 'deny'; deny_message?: string }
  | { type: 'user.custom_tool_result'; custom_tool_use_id: string; content: AgentSessionBlock[]; is_error: boolean }
  | { type: 'session.status_running' }
  | { type: 'session.status_idle'; stop_reason: AgentSessionStopReason }
  | { type: 'session.status_rescheduled'; reason: string }
  | { type: 'session.updated'; agent_version: { from: number; to: number } | null; worker: { from: string; to: string } | null }
  | { type: 'session.forked'; session_id: string; from: { session_id: string; at_seq: number } }
  | { type: 'session.error'; error: { message: string } }
  | { type: 'agent.message'; content: Array<Extract<AgentSessionBlock, { type: 'text' }>> }
  | { type: 'agent.thinking'; thinking: string }
  | { type: 'agent.tool_use'; tool_use_id: string; name: string; input: any; evaluated_permission: 'allow' | 'ask' }
  | { type: 'agent.tool_result'; tool_use_id: string; name: string; content: AgentSessionBlock[]; is_error: boolean }
  | { type: 'agent.custom_tool_use'; custom_tool_use_id: string; name: string; input: any; evaluated_permission: 'allow' | 'ask' }
  | { type: 'span.model_request_end'; model: string; usage: AgentSessionUsage }
);
/** Text as the model writes it. Streamed only, never recorded: the whole text follows as an event. */
export interface AgentSessionDelta { type: 'agent.message_delta' | 'agent.thinking_delta'; delta: string }

/** A tool call waiting for you: an approval, or a custom tool's result. */
export type AgentSessionCall = Extract<AgentSessionEvent, { type: 'agent.tool_use' | 'agent.custom_tool_use' }>;

export interface AgentSessionRunOptions {
  /** Your custom tools by name. What one returns is the result (not a string: its JSON); what it throws is the tool's error. */
  tools?: Record<string, (input: any, call: AgentSessionCall) => unknown>;
  /** Answers a tool call that asks first. `false`, or a reason, denies it. */
  approve?: (call: AgentSessionCall) => boolean | string | Promise<boolean | string>;
  /** The reply's text, as the model writes it. */
  onText?: (delta: string) => void;
  /** Every event of the run, in order. */
  onEvent?: (event: AgentSessionEvent) => void;
  /** Your id for the message. The same id again joins the run it started and never sends it twice. */
  clientId?: string;
  /** Stops the agent, then ends `run()` with `interrupted`. */
  signal?: AbortSignal;
  /** How long to wait for a session that is still starting. Default 20 minutes: the first session of an image builds it. */
  startTimeoutMs?: number;
}
export interface AgentSessionRunResult {
  /** The agent's last message of the run. */
  text: string;
  stop_reason: AgentSessionStopReason;
  /** The calls nothing here answered, when `stop_reason` is `requires_action`. Answer with `send()`. */
  pending: AgentSessionCall[];
  usage: AgentSessionUsage;
  /** The last event seen: `events({ after })` continues from it. */
  last_event_seq: number;
}

export interface AgentSessionPage<T> { data: T[]; has_more: boolean }
export interface AgentSessionFile { name: string; type: string; size: number; modified_at: string }

const MAX_FAILURES = 5;
const START_TIMEOUT_MS = 20 * 60_000;
/** Longer than the API waits for a session to come up before it answers. */
const SEND_TIMEOUT_MS = 180_000;
/** Waking a stopped session, or restarting one, answers when it is up. */
const LIFECYCLE_TIMEOUT_MS = 180_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const textContent = (m: string | AgentSessionContent[]): AgentSessionContent[] => (typeof m === 'string' ? [{ type: 'text', text: m }] : m);
const callId = (c: AgentSessionCall) => (c.type === 'agent.tool_use' ? c.tool_use_id : c.custom_tool_use_id);
const wasAborted = (s?: AbortSignal) => !!s?.aborted;
/** The answer says nothing about whether it was taken: a lost connection, or a server that failed. */
const unsure = (e: unknown) => e instanceof PlatinumError && (e.status === 0 || e.status >= 500);

/** One session. BETA. */
export class AgentSession {
  constructor(private readonly client: Platinum, readonly id: string, /** As of the last call that answered it. */ public info: AgentSessionInfo) {}

  private get path(): string { return `/v1/sessions/${resourceIdSegment(this.id, 'session id')}`; }
  private async took(p: Promise<AgentSessionInfo>): Promise<AgentSessionInfo> { return (this.info = await p); }

  async refresh(): Promise<AgentSessionInfo> { return this.took(this.client.request('GET', this.path)); }

  /** Change the session. A model, secret, instructions or version change needs it idle (409 `session_busy`). */
  async update(patch: AgentSessionUpdate): Promise<AgentSessionInfo> { return this.took(this.client.request('POST', this.path, patch)); }

  /** Bring a stopped session up now, without cutting a run: call it when someone opens the chat. */
  async start(): Promise<AgentSessionInfo> {
    return this.took(this.client.request('POST', `${this.path}/start`, undefined, { timeoutMs: LIFECYCLE_TIMEOUT_MS }));
  }

  /** Stop the sandbox now. The next message brings it back. */
  async stop(): Promise<AgentSessionInfo> {
    return this.took(this.client.request('POST', `${this.path}/stop`, undefined, { timeoutMs: LIFECYCLE_TIMEOUT_MS }));
  }

  /** A fresh process, now. Cuts a run. */
  async restart(opts: { agent?: { version: number | 'latest' } } = {}): Promise<AgentSessionInfo> {
    return this.took(this.client.requestOnce('POST', `${this.path}/restart`, opts, { timeoutMs: LIFECYCLE_TIMEOUT_MS }));
  }

  /** A new session that starts as a copy of this one: its conversation and its files. This one must be idle. */
  async fork(opts: AgentSessionForkOptions = {}): Promise<AgentSession> {
    const info = await this.client.requestOnce<AgentSessionInfo>('POST', `${this.path}/fork`, opts, { timeoutMs: LIFECYCLE_TIMEOUT_MS });
    return new AgentSession(this.client, info.id, info);
  }

  /** Delete the session, its conversation and its files. Volumes it mounted stay. */
  async delete(): Promise<void> { await this.client.request('DELETE', this.path, undefined, { timeoutMs: LIFECYCLE_TIMEOUT_MS }); }

  /**
   * Send events and answer as soon as they are recorded. Waits for a session
   * that is still starting. Safe to lose the answer of: a message is sent again
   * under the same `client_id`, so it runs once.
   */
  async send(input: string | AgentSessionInput | AgentSessionInput[], opts: { startTimeoutMs?: number; signal?: AbortSignal } = {}): Promise<AgentSessionEvent[]> {
    const list = typeof input === 'string' ? [{ type: 'user.message' as const, content: textContent(input) }] : Array.isArray(input) ? input : [input];
    const events = list.map((e) => (e.type === 'user.message' && !e.client_id ? { ...e, client_id: crypto.randomUUID() } : e));
    // Only a message has an id to send it again under.
    const repeatable = events.every((e) => e.type === 'user.message');
    const deadline = Date.now() + (opts.startTimeoutMs ?? START_TIMEOUT_MS);
    for (let failures = 0; ;) {
      try {
        const r = await this.client.requestOnce<{ data: AgentSessionEvent[] }>('POST', `${this.path}/events`, { events }, { timeoutMs: SEND_TIMEOUT_MS, signal: opts.signal });
        return r.data;
      } catch (e) {
        if (wasAborted(opts.signal)) throw e;
        const starting = e instanceof PlatinumError && e.code === 'session_provisioning' && Date.now() < deadline;
        if (!starting && !(repeatable && unsure(e) && ++failures <= MAX_FAILURES)) throw e;
        await sleep(starting ? 1_000 : Math.min(250 * 2 ** failures, 5_000));
      }
    }
  }

  /** Stop what the agent is doing. The session stays. */
  async interrupt(): Promise<void> { await this.send({ type: 'user.interrupt' }); }

  /** Answer a call that asks first. */
  async confirm(call: AgentSessionCall, allow: boolean, denyMessage?: string): Promise<void> {
    await this.send({ type: 'user.tool_confirmation', tool_use_id: callId(call), result: allow ? 'allow' : 'deny', ...(denyMessage ? { deny_message: denyMessage } : {}) });
  }

  /**
   * Send a message and follow the agent until it is done. Custom tools and
   * approvals are answered by your functions; a call nothing here answers ends
   * the run with `requires_action`. A message sent while the agent works steers
   * the run it is in.
   */
  async run(message: string | AgentSessionContent[], opts: AgentSessionRunOptions = {}): Promise<AgentSessionRunResult> {
    const { signal } = opts;
    signal?.throwIfAborted();
    const [sent] = await this.send(
      { type: 'user.message', content: textContent(message), client_id: opts.clientId ?? crypto.randomUUID() },
      { startTimeoutMs: opts.startTimeoutMs, signal },
    );
    const out: AgentSessionRunResult = {
      text: '', stop_reason: { type: 'end_turn' }, pending: [],
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, last_event_seq: sent!.seq,
    };
    const calls = new Map<string, AgentSessionCall>();
    const answered = new Set<string>();
    // The first failure to answer a call ends the run: the agent would wait for it forever.
    const following = new AbortController();
    let broke: { error: unknown } | null = null;
    const answer = (key: string, work: () => Promise<unknown>) => {
      answered.add(key);
      void work().catch((e) => {
        // Not waiting any more: interrupted, or answered by someone else.
        if (e instanceof PlatinumError && e.code === 'not_waiting') return;
        broke ??= { error: e };
        following.abort();
      });
    };
    const onAbort = () => { void this.interrupt().catch((e) => { broke ??= { error: e }; following.abort(); }); };
    if (wasAborted(signal)) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for await (const e of this.events({ after: sent!.seq - 1, deltas: !!opts.onText, signal: following.signal })) {
        if (!('seq' in e)) { if (e.type === 'agent.message_delta') opts.onText?.(e.delta); continue; }
        out.last_event_seq = e.seq;
        opts.onEvent?.(e);
        if (e.type === 'agent.message') out.text = e.content.map((b) => b.text).join('');
        else if (e.type === 'agent.tool_use' || e.type === 'agent.custom_tool_use') calls.set(e.id, e);
        else if (e.type === 'user.tool_confirmation') answered.add(`ask:${e.tool_use_id}`);
        else if (e.type === 'user.custom_tool_result') answered.add(`run:${e.custom_tool_use_id}`);
        else if (e.type === 'span.model_request_end') for (const k of Object.keys(out.usage) as Array<keyof AgentSessionUsage>) out.usage[k] += e.usage[k] ?? 0;
        if (e.type !== 'session.status_idle') continue;
        out.stop_reason = e.stop_reason;
        if (e.stop_reason.type !== 'requires_action') return out;
        // The message joined a run that had asked already: its calls came before it.
        if (e.stop_reason.event_ids.some((id) => !calls.has(id))) await this.recall(e.stop_reason.event_ids, e.seq, calls);
        const waiting = e.stop_reason.event_ids.map((id) => calls.get(id)).filter((c) => !!c);
        for (const call of waiting) {
          const id = callId(call);
          // One call can wait twice: for the approval, then for the custom tool's result.
          if (call.evaluated_permission === 'ask' && !answered.has(`ask:${id}`)) {
            if (!opts.approve) { out.pending.push(call); continue; }
            answer(`ask:${id}`, async () => {
              const verdict = await opts.approve!(call);
              await this.confirm(call, verdict === true, typeof verdict === 'string' ? verdict : undefined);
            });
          } else if (call.type === 'agent.custom_tool_use' && !answered.has(`run:${id}`)) {
            const tool = opts.tools && Object.hasOwn(opts.tools, call.name) ? opts.tools[call.name]! : null;
            if (!tool) { out.pending.push(call); continue; }
            answer(`run:${id}`, async () => {
              let result: { text: string; failed: boolean };
              try {
                const v = await tool(call.input, call);
                result = { text: typeof v === 'string' ? v : JSON.stringify(v) ?? 'done', failed: false };
              } catch (err) { result = { text: err instanceof Error ? err.message : String(err), failed: true }; }
              await this.send({ type: 'user.custom_tool_result', custom_tool_use_id: id, content: textContent(result.text || '(empty)'), ...(result.failed ? { is_error: true } : {}) });
            });
          }
        }
        if (out.pending.length) return out;
      }
      if (broke) throw (broke as { error: unknown }).error;
      throw new PlatinumConnectionError(undefined, `session ${this.id}: the event stream ended before the run did`);
    } finally { signal?.removeEventListener('abort', onAbort); }
  }

  /** The calls of these event ids, read back from the log. */
  private async recall(ids: string[], before: number, calls: Map<string, AgentSessionCall>): Promise<void> {
    const page = await this.listEvents({ order: 'desc', before, limit: 200, types: ['agent.tool_use', 'agent.custom_tool_use'] });
    for (const e of page.data) if (ids.includes(e.id)) calls.set(e.id, e as AgentSessionCall);
  }

  /** Follow the session: every recorded event after `after`, then each new one. Reconnects by itself, with none lost or repeated. */
  events(opts: { after?: number; deltas?: false; signal?: AbortSignal }): AsyncGenerator<AgentSessionEvent, void, unknown>;
  events(opts?: { after?: number; deltas?: boolean; signal?: AbortSignal }): AsyncGenerator<AgentSessionEvent | AgentSessionDelta, void, unknown>;
  async *events(opts: { after?: number; deltas?: boolean; signal?: AbortSignal } = {}): AsyncGenerator<AgentSessionEvent | AgentSessionDelta, void, unknown> {
    let after = opts.after ?? 0;
    for (let failures = 0; !wasAborted(opts.signal);) {
      let why = '';
      try {
        for await (const e of sseFrames(this.client, `${this.path}/events/stream`, { after, deltas: opts.deltas ? 'true' : undefined }, opts.signal)) {
          failures = 0;
          if (e.seq) after = e.seq;
          yield e;
        }
        // A quiet session's stream is ended by the server now and then: that is no failure.
      } catch (e) {
        if (wasAborted(opts.signal)) return;
        if (e instanceof PlatinumError && e.status >= 400 && e.status < 500) throw e;
        why = e instanceof Error ? e.message : String(e);
        if (++failures > MAX_FAILURES) throw new PlatinumConnectionError(undefined, `GET ${this.path}/events/stream kept dropping after event ${after}: ${why}`);
      }
      if (!wasAborted(opts.signal)) await sleep(Math.min(250 * 2 ** failures, 5_000));
    }
  }

  /** One page of recorded events. Never wakes a stopped session. */
  async listEvents(opts: { after?: number; before?: number; limit?: number; order?: 'asc' | 'desc'; types?: Array<AgentSessionEvent['type']> } = {}): Promise<AgentSessionPage<AgentSessionEvent> & { last_seq: number }> {
    const { types, ...query } = opts;
    return this.client.request('GET', `${this.path}/events`, undefined, { query: { ...query, types: types?.join(',') } });
  }

  /** What explains the session: what the platform did, and the worker's own log. */
  async logs(opts: { tail?: number } = {}): Promise<{ worker_status: string; error: string | null; lifecycle: Array<{ at: string; op: string; [k: string]: unknown }>; worker: { source: string; lines: any[] } }> {
    return this.client.request('GET', `${this.path}/logs`, undefined, { query: { tail: opts.tail } });
  }

  /** The session's files: its working directory and its mounts. A path is relative to the working directory, or absolute. */
  readonly files = {
    list: async (path = '.'): Promise<AgentSessionFile[]> => {
      const r = await this.client.request<{ type?: string; entries?: AgentSessionFile[] }>('GET', `${this.path}/files`, undefined, { query: { path } });
      if (r?.type !== 'directory' || !r.entries) throw new PlatinumError(0, undefined, `${path} is a file, not a directory`, 'not_a_directory');
      return r.entries;
    },
    read: async (path: string): Promise<Uint8Array> =>
      new Uint8Array(await (await this.client.request<Response>('GET', `${this.path}/files`, undefined, { query: { path }, rawResponse: true })).arrayBuffer()),
    write: async (path: string, data: string | Uint8Array): Promise<void> => {
      await this.client.request('PUT', `${this.path}/files`, undefined, {
        query: { path }, rawBody: typeof data === 'string' ? new TextEncoder().encode(data) : data,
      });
    },
    delete: async (path: string): Promise<void> => { await this.client.request('DELETE', `${this.path}/files`, undefined, { query: { path } }); },
  };
}

/** `client.agents`. BETA: the routes answer 404 for an organization without it. */
export class HostedAgents {
  constructor(private readonly client: Platinum) {}
  private path(id: string): string { return `/v1/agents/${resourceIdSegment(id, 'agent id')}`; }

  async create(def: HostedAgentDefinition): Promise<HostedAgent> { return this.client.requestOnce('POST', '/v1/agents', def); }
  async get(id: string, opts: { version?: number } = {}): Promise<HostedAgent> { return this.client.request('GET', this.path(id), undefined, { query: { version: opts.version } }); }
  /** Newest first. `after`: the last id of the page before. */
  async list(opts: { limit?: number; after?: string; includeArchived?: boolean } = {}): Promise<AgentSessionPage<HostedAgent>> {
    return this.client.request('GET', '/v1/agents', undefined, { query: { limit: opts.limit, after: opts.after, include_archived: opts.includeArchived ? 'true' : undefined } });
  }
  /** Makes a new version only when the configuration changed. Sessions keep theirs until moved. */
  async update(id: string, patch: HostedAgentUpdate): Promise<HostedAgent> { return this.client.request('POST', this.path(id), patch); }
  async versions(id: string): Promise<HostedAgentVersion[]> { return (await this.client.request<{ data: HostedAgentVersion[] }>('GET', `${this.path(id)}/versions`)).data; }
  /** No new sessions. Those it has go on. */
  async archive(id: string): Promise<HostedAgent> { return this.client.request('POST', `${this.path(id)}/archive`); }
}

/** `client.sessions`. BETA: the routes answer 404 for an organization without it. */
export class AgentSessions {
  constructor(private readonly client: Platinum) {}

  /** Start a session. Answers at once: `run()` and `send()` wait until it is up. */
  async create(opts: AgentSessionCreateOptions): Promise<AgentSession> {
    const info = await this.client.requestOnce<AgentSessionInfo>('POST', '/v1/sessions', opts);
    return new AgentSession(this.client, info.id, info);
  }
  async get(id: string): Promise<AgentSession> {
    const info = await this.client.request<AgentSessionInfo>('GET', `/v1/sessions/${resourceIdSegment(id, 'session id')}`);
    return new AgentSession(this.client, info.id, info);
  }
  /** Newest first. `after`: the last id of the page before. */
  async list(opts: { agent?: string; limit?: number; after?: string } = {}): Promise<AgentSessionPage<AgentSessionInfo>> {
    return this.client.request('GET', '/v1/sessions', undefined, { query: { agent_id: opts.agent, limit: opts.limit, after: opts.after } });
  }
}
