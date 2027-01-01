// The session as messages: a view over the event log, kept up to date as
// events are appended. The event log stays the one record; this is how a chat
// reads it.
//
// A message is either something the user said (role "user"), or one model
// response (role "assistant"): its reasoning, its text and the tool calls it
// made, each tool call carrying what became of it (permission, result, error).
// Statuses: "streaming" while the response or its tools are in flight,
// "complete", "error", "interrupted".
//
// Messages are numbered 1, 2, 3… (`seq`). `rev` is the seq of the last event
// that changed the message: a client keeps the highest rev it has seen. Every
// message also names the event range it was built from.

import type { ContentBlock, SessionEvent, Usage } from './protocol.ts';

export type MessageBlock =
  | ContentBlock
  | { type: 'reasoning'; text: string }
  | {
      type: 'tool_call';
      id: string;
      name: string;
      input: unknown;
      custom: boolean;
      permission: 'allow' | 'ask';
      /** pending: waiting for a decision or (custom) for the client's result. */
      status: 'pending' | 'running' | 'completed' | 'error' | 'denied';
      result?: ContentBlock[];
      deny_message?: string;
    }
  | { type: 'error'; text: string };

export interface Message {
  id: string;
  seq: number;
  role: 'user' | 'assistant';
  status: 'streaming' | 'complete' | 'error' | 'interrupted';
  blocks: MessageBlock[];
  usage?: Usage;
  model?: string;
  /** The client's own id for a user message, when it gave one. */
  client_id?: string;
  created_at: string;
  updated_at: string;
  rev: number;
  first_event_seq: number;
  last_event_seq: number;
}

type ToolCall = Extract<MessageBlock, { type: 'tool_call' }>;

export class MessageView {
  readonly messages: Message[] = [];
  private current: Message | null = null;
  /** The response's usage arrived: its next reasoning or text starts a new message. */
  private responded = false;
  private readonly calls = new Map<string, { msg: Message; block: ToolCall }>();
  private readonly listeners = new Set<(m: Message) => void>();

  apply(e: SessionEvent) {
    const touched = new Set<Message>();
    const touch = (m: Message) => { m.updated_at = e.processed_at; m.rev = e.seq; m.last_event_seq = e.seq; touched.add(m); };
    const assistant = (fresh: boolean): Message => {
      if (!this.current || this.current.role !== 'assistant' || (fresh && this.responded)) {
        this.close();
        this.current = this.open('assistant', e);
        this.responded = false;
      }
      return this.current;
    };

    switch (e.type) {
      case 'user.message': {
        this.close();
        const m = this.open('user', e);
        m.blocks.push(...(e.content ?? []));
        if (e.client_id) m.client_id = e.client_id;
        m.status = 'complete';
        touch(m);
        this.current = null;
        break;
      }
      case 'agent.thinking': {
        const m = assistant(true);
        m.blocks.push({ type: 'reasoning', text: e.thinking });
        touch(m);
        break;
      }
      case 'agent.message': {
        const m = assistant(true);
        m.blocks.push(...(e.content ?? []));
        touch(m);
        break;
      }
      case 'span.model_request_end': {
        const m = assistant(false);
        m.usage = e.usage;
        m.model = e.model;
        this.responded = true;
        touch(m);
        break;
      }
      case 'agent.tool_use':
      case 'agent.custom_tool_use': {
        const m = assistant(false);
        const custom = e.type === 'agent.custom_tool_use';
        const id = custom ? e.custom_tool_use_id : e.tool_use_id;
        const block: ToolCall = {
          type: 'tool_call', id, name: e.name, input: e.input, custom, permission: e.evaluated_permission,
          status: e.evaluated_permission === 'ask' || custom ? 'pending' : 'running',
        };
        m.blocks.push(block);
        this.calls.set(id, { msg: m, block });
        touch(m);
        break;
      }
      case 'user.tool_confirmation': {
        const c = this.calls.get(e.tool_use_id);
        if (!c) break;
        if (e.result === 'allow') c.block.status = c.block.custom ? 'pending' : 'running';
        else { c.block.status = 'denied'; if (e.deny_message) c.block.deny_message = e.deny_message; }
        touch(c.msg);
        break;
      }
      case 'agent.tool_result':
      case 'user.custom_tool_result': {
        const id = e.type === 'agent.tool_result' ? e.tool_use_id : e.custom_tool_use_id;
        const c = this.calls.get(id);
        if (!c) break;
        // A denied call's result is the denial PI reports: keep "denied".
        if (c.block.status !== 'denied') c.block.status = e.is_error ? 'error' : 'completed';
        c.block.result = (e as any).content ?? [];
        touch(c.msg);
        break;
      }
      case 'session.error': {
        const m = assistant(false);
        m.blocks.push({ type: 'error', text: e.error.message });
        touch(m);
        break;
      }
      case 'session.status_idle': {
        if (e.stop_reason.type === 'requires_action') break;
        const m = this.current;
        if (m && m.role === 'assistant') {
          m.status = e.stop_reason.type === 'error' ? 'error' : e.stop_reason.type === 'interrupted' ? 'interrupted' : 'complete';
          // Anything still in flight did not finish.
          for (const b of m.blocks) if (b.type === 'tool_call' && (b.status === 'running' || b.status === 'pending')) b.status = 'error';
          touch(m);
        }
        this.close();
        break;
      }
      default:
        break;
    }
    for (const m of touched) for (const l of this.listeners) l(m);
  }

  private open(role: Message['role'], e: SessionEvent): Message {
    const m: Message = {
      id: `msg_${String(e.seq).padStart(10, '0')}`, seq: this.messages.length + 1, role, status: 'streaming', blocks: [],
      created_at: e.processed_at, updated_at: e.processed_at, rev: e.seq, first_event_seq: e.seq, last_event_seq: e.seq,
    };
    this.messages.push(m);
    return m;
  }

  /** An assistant message is done once a new message starts: earlier responses of a run are complete. */
  private close() {
    if (this.current?.role === 'assistant' && this.current.status === 'streaming') {
      const pendingTool = this.current.blocks.some((b) => b.type === 'tool_call' && (b.status === 'pending' || b.status === 'running'));
      if (!pendingTool) this.current.status = 'complete';
    }
    this.current = null;
    this.responded = false;
  }

  subscribe(l: (m: Message) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /**
   * The newest messages before `before` (a message seq; default: after the
   * last), oldest first, at most `limit` of them and about `maxBytes` of JSON
   * (the newest is always included whole).
   */
  page(before: number | undefined, limit: number, maxBytes: number): { data: Message[]; has_more: boolean } {
    const end = Math.min(before ? before - 1 : this.messages.length, this.messages.length);
    const out: Message[] = [];
    let bytes = 0;
    for (let i = end - 1; i >= 0 && out.length < limit; i--) {
      const size = JSON.stringify(this.messages[i]).length;
      if (out.length > 0 && bytes + size > maxBytes) break;
      bytes += size;
      out.push(this.messages[i]);
    }
    out.reverse();
    return { data: out, has_more: out.length > 0 ? out[0].seq > 1 : end > 0 };
  }

  /** Messages changed by events after `afterEventSeq`, in message order. */
  changedSince(afterEventSeq: number): Message[] {
    return this.messages.filter((m) => m.last_event_seq > afterEventSeq);
  }
}
