// The worker's contract: the agent configuration it boots from and the events
// it takes and emits. The control plane validates the configuration (zod, in
// apps/api/src/agents/config.ts); the worker trusts what it is handed and only
// reads it. Keep the two in step: a field added here is a field the control
// plane must accept and store.

export type PermissionPolicy = 'always_allow' | 'always_ask';

/** The built-in tools, named as the model sees them. */
export const BUILTIN_TOOLS = ['bash', 'read', 'write', 'edit', 'ls', 'grep', 'glob', 'web_fetch'] as const;
export type BuiltinToolName = (typeof BUILTIN_TOOLS)[number];
/** The built-ins that act on the session's computer. */
export const COMPUTER_TOOLS: readonly BuiltinToolName[] = ['bash', 'read', 'write', 'edit', 'ls', 'grep', 'glob'];

export interface ToolsetConfig {
  type: 'agent_toolset';
  default_config?: { enabled?: boolean; permission_policy?: PermissionPolicy };
  configs?: { name: BuiltinToolName; enabled?: boolean; permission_policy?: PermissionPolicy }[];
}

/** A tool the client runs: the agent emits agent.custom_tool_use and waits for user.custom_tool_result. */
export interface CustomToolConfig {
  type: 'custom';
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  permission_policy?: PermissionPolicy;
}

export type ToolConfig = ToolsetConfig | CustomToolConfig;

export interface ModelConfig {
  /** A PI provider id (`anthropic`, `openai`, ...) or a name for `base_url`. */
  provider: string;
  id: string;
  /** Set with base_url for an endpoint PI does not know: `anthropic-messages`, `openai-completions`, `openai-responses`. */
  api?: string;
  base_url?: string;
  thinking?: 'off' | 'minimal' | 'low' | 'medium' | 'high';
}

export interface McpServerConfig {
  name: string;
  url: string;
  headers?: Record<string, string>;
  /** Its tools ask first unless this is always_allow. */
  permission_policy?: PermissionPolicy;
}

export interface SkillConfig {
  name: string;
  description: string;
  content: string;
}

/** One immutable agent version, as the worker receives it. */
export interface AgentConfig {
  agent_id: string;
  version: number;
  name: string;
  model: ModelConfig;
  system?: string | null;
  tools: ToolConfig[];
  mcp_servers: McpServerConfig[];
  skills: SkillConfig[];
  /** PI package sources, loaded like `pi install` would: `npm:name@1.2.3`, `git:...`. */
  extensions: string[];
}

/** What the worker boots with, from the control plane (or a file, locally). */
export interface WorkerBoot {
  session_id: string;
  /** Names this configuration (agent and env): a worker asked to sync on the one it has does nothing. */
  rev?: string;
  agent: AgentConfig;
  /** The working directory of the agent's tools, in the session's sandbox. Null only in a test without a computer. */
  computer: { cwd: string } | null;
  /** Volumes the session mounted besides its own, shared with whoever else mounts them. */
  mounts?: { path: string; read_only: boolean }[];
  /** The session's own variables, for the commands the agent runs. Never recorded or logged. */
  env?: Record<string, string>;
  /** Set on a session forked from another: its volumes start as copies of that session's. */
  forked_from?: { session_id: string } | null;
}

// ── events ──────────────────────────────────────────────────────────────

/** Text. A long one is recorded as a preview (`truncated`) with the whole text in `blob`. */
export type TextBlock = { type: 'text'; text: string; truncated?: boolean; blob?: string; size?: number };
/** An image as it is recorded: a reference to a blob (GET /v1/blobs/:id). */
export type ImageBlock = { type: 'image'; blob: string; mime_type: string; size: number };
/** Recorded content: never inline bytes. */
export type ContentBlock = TextBlock | ImageBlock;
/** An image as a client may send it: inline base64, a blob it uploaded, or a file in the session. */
export type ImageInput =
  | { type: 'image'; data: string; mime_type: string }
  | { type: 'image'; blob: string }
  | { type: 'image'; path: string };
/** Content as a client sends it. */
export type InputBlock = { type: 'text'; text: string } | ImageInput;

/** What a client sends: POST /v1/events {"events": [...]}. */
export type UserEvent =
  /** client_id: the client's own id for the message. The same id again is the same message: answered as it was recorded, never run twice. */
  | { type: 'user.message'; content: InputBlock[]; client_id?: string }
  | { type: 'user.interrupt' }
  | { type: 'user.tool_confirmation'; tool_use_id: string; result: 'allow' | 'deny'; deny_message?: string }
  | { type: 'user.custom_tool_result'; custom_tool_use_id: string; content: InputBlock[]; is_error?: boolean };

export type StopReason =
  | { type: 'end_turn' }
  | { type: 'requires_action'; event_ids: string[] }
  | { type: 'interrupted' }
  | { type: 'error'; message: string };

/** Every persisted event carries these. `seq` is the cursor for `after=`. */
export interface EventMeta {
  id: string;
  seq: number;
  processed_at: string;
}

export type SessionEventBody =
  | { type: 'user.message'; content: ContentBlock[]; client_id?: string }
  | { type: 'user.interrupt' }
  | { type: 'user.tool_confirmation'; tool_use_id: string; result: 'allow' | 'deny'; deny_message?: string }
  | { type: 'user.custom_tool_result'; custom_tool_use_id: string; content: ContentBlock[]; is_error: boolean }
  | { type: 'session.status_running' }
  | { type: 'session.status_idle'; stop_reason: StopReason }
  | { type: 'session.status_rescheduled'; reason: string }
  /** The session came back on another agent version or worker release (an update, a restart, a rebuilt sandbox). */
  | { type: 'session.updated'; agent_version: { from: number; to: number } | null; worker: { from: string; to: string } | null }
  /** The first event of a fork: every event before it is the history it was forked with. */
  | { type: 'session.forked'; session_id: string; from: { session_id: string; at_seq: number } }
  | { type: 'session.error'; error: { message: string } }
  | { type: 'agent.message'; content: TextBlock[] }
  | { type: 'agent.thinking'; thinking: string }
  | { type: 'agent.tool_use'; tool_use_id: string; name: string; input: unknown; evaluated_permission: 'allow' | 'ask' }
  | { type: 'agent.tool_result'; tool_use_id: string; name: string; content: ContentBlock[]; is_error: boolean }
  | { type: 'agent.custom_tool_use'; custom_tool_use_id: string; name: string; input: unknown; evaluated_permission: 'allow' | 'ask' }
  | { type: 'span.model_request_end'; model: string; usage: Usage };

export type SessionEvent = EventMeta & SessionEventBody;

/** Stream-only: never persisted, never listed, sent only to a stream that asked with deltas=true. */
export type DeltaEvent = { type: 'agent.message_delta' | 'agent.thinking_delta'; delta: string };

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export type SessionStatus = 'idle' | 'running' | 'requires_action';
