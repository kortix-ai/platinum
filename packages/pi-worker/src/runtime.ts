// One session on one worker: a stock PI AgentSession whose transcript is PI's
// own JSONL on the state volume, wrapped in the event protocol of protocol.ts.
//
// State on the volume, nothing else:
//   <state>/sessions/*.jsonl   PI's session file (the model's context; resumed on boot)
//   <state>/events.jsonl       the API event log (what clients list and stream)
//   <state>/pi-agent/          PI's agent dir: installed extension packages, auth stub
//
// A worker that boots on another host with the same volume continues the same
// conversation: PI reopens its session file and the event log carries on.

import {
  createAgentSession,
  createMcpExtension,
  DefaultPackageManager,
  DefaultResourceLoader,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type { ImageContent, Model } from '@earendil-works/pi-ai';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Computer } from './computer.ts';
import { EventLog } from './eventlog.ts';
import {
  BUILTIN_TOOLS,
  COMPUTER_TOOLS,
  type AgentConfig,
  type BuiltinToolName,
  type SessionEvent,
  type ContentBlock,
  type ImageBlock,
  type InputBlock,
  type CustomToolConfig,
  type PermissionPolicy,
  type SessionStatus,
  type StopReason,
  type TextBlock,
  type UserEvent,
  type WorkerBoot,
} from './protocol.ts';
import { createTestModel, TEST_PROVIDER } from './testmodel.ts';
import { BlobError, BlobStore, INLINE_TEXT_MAX, TEXT_PREVIEW } from './blobs.ts';
import { WorkerLog } from './log.ts';
import { MessageView } from './messages.ts';
import { computerTools, text, webFetchTool } from './tools.ts';

export interface RuntimeOptions {
  boot: WorkerBoot;
  stateDir: string;
  /** Null when the session has no computer: the computer tools are then left out. */
  computer: Computer | null;
  /** The model credential. Absent on Platinum, where the egress proxy injects it. */
  modelApiKey?: string;
  /** Registers the scripted `platinum-test` provider (testmodel.ts). */
  testModel?: boolean;
  /** The worker's log (log.ts). Default: <stateDir>/logs/worker.log, nothing on stdout. */
  logger?: WorkerLog;
  /** This worker's release (the bundle digest its image carries), recorded so a later boot on another one says so. */
  workerBundle?: string;
  /** Called every HEARTBEAT_MS while a run is in flight, so the platform does not stop a busy worker as idle. */
  heartbeat?: () => Promise<void>;
  heartbeatMs?: number;
}

export const HEARTBEAT_MS = 60_000;

/** What a placeholder key reads as. The egress proxy replaces it with the bound secret. */
const EGRESS_INJECTED_KEY = 'platinum-egress-injected';

type Waiter = { eventId: string; settle: (v: any) => void; early?: unknown };

/**
 * The tool call a client's answer is for. A client may name it by its
 * tool_use_id or by the id of its agent.tool_use / agent.custom_tool_use event,
 * which is what requires_action's event_ids lists.
 */
function waiting(map: Map<string, Waiter>, id: string): string | undefined {
  if (map.has(id)) return id;
  for (const [k, w] of map) if (w.eventId === id) return k;
  return undefined;
}

export class WorkerRuntime {
  readonly log: EventLog;
  readonly logger: WorkerLog;
  readonly blobs: BlobStore;
  readonly messages = new MessageView();
  private session!: AgentSession;
  private readonly agent: AgentConfig;
  private inbox: { text: string; images: ImageContent[] }[] = [];
  private running = false;
  private drained: Promise<void> = Promise.resolve();
  private interrupted = false;
  private lastError: string | null = null;
  /** Tool calls waiting on the client, by tool_use_id: a confirmation or a custom tool's result. */
  private readonly confirmations = new Map<string, Waiter>();
  private readonly customResults = new Map<string, Waiter>();
  private readonly customTools: Map<string, CustomToolConfig>;
  private readonly policies: Map<string, PermissionPolicy>;
  /** User messages by the client's own id: a message sent again is answered, not run again. */
  private readonly byClientId = new Map<string, SessionEvent>();

  constructor(private readonly opts: RuntimeOptions) {
    this.agent = opts.boot.agent;
    this.log = new EventLog(join(opts.stateDir, 'events.jsonl'));
    this.blobs = new BlobStore(opts.stateDir);
    this.logger = opts.logger ?? new WorkerLog(opts.stateDir, true);
    this.log.subscribe((e) => this.logger.sessionEvent(e));
    for (const e of this.log.list(0, Number.MAX_SAFE_INTEGER)) { this.messages.apply(e); this.remember(e); }
    this.log.subscribe((e) => { if ('seq' in e) this.messages.apply(e); });
    this.customTools = new Map(this.agent.tools.filter((t): t is CustomToolConfig => t.type === 'custom').map((t) => [t.name, t]));
    this.policies = new Map();
    this.setEnv(opts.boot.env ?? {});
  }

  /** The session's own variables, for commands started from now on. */
  setEnv(env: Record<string, string>) { this.opts.computer?.setEnv(env); }

  private remember(e: SessionEvent) {
    if (e.type === 'user.message' && e.client_id) this.byClientId.set(e.client_id, e);
  }

  get status(): SessionStatus {
    if (!this.running) return 'idle';
    return this.confirmations.size + this.customResults.size > 0 ? 'requires_action' : 'running';
  }

  /** Waiting tool calls, as the event ids a client answers. */
  get pendingEventIds(): string[] {
    return [...this.confirmations.values(), ...this.customResults.values()].map((w) => w.eventId);
  }

  async start(): Promise<void> {
    const { stateDir } = this.opts;
    const agentDir = join(stateDir, 'pi-agent');
    mkdirSync(agentDir, { recursive: true });

    // A run the last worker did not finish: say so before anything else happens.
    const lastStatus = [...this.log.list(0, Number.MAX_SAFE_INTEGER)].reverse().find((e) => e.type.startsWith('session.status_'));
    if (lastStatus && (lastStatus.type === 'session.status_running' ||
        (lastStatus.type === 'session.status_idle' && lastStatus.stop_reason.type === 'requires_action'))) {
      this.log.append({ type: 'session.status_rescheduled', reason: 'the worker restarted during a run' });
      this.log.append({ type: 'session.status_idle', stop_reason: { type: 'interrupted' } });
    }

    // A fork's first boot: its history so far is the other session's.
    const fork = this.opts.boot.forked_from;
    const sessionId = this.opts.boot.session_id;
    if (fork && !this.log.list(0, Number.MAX_SAFE_INTEGER).some((e) => e.type === 'session.forked' && e.session_id === sessionId)) {
      this.log.append({ type: 'session.forked', session_id: sessionId, from: { session_id: fork.session_id, at_seq: this.log.lastSeq } });
    }

    // The last boot's agent version and worker release: a change is part of the session's story.
    const bootFile = join(stateDir, 'boot.json');
    const now = { agent_version: this.agent.version, worker: this.opts.workerBundle ?? null };
    let last: typeof now | null = null;
    try { last = JSON.parse(readFileSync(bootFile, 'utf8')); } catch { /* first boot */ }
    if (last) {
      const agentChanged = last.agent_version !== now.agent_version;
      const workerChanged = !!(last.worker && now.worker && last.worker !== now.worker);
      if (agentChanged || workerChanged) {
        this.log.append({
          type: 'session.updated',
          agent_version: agentChanged ? { from: last.agent_version, to: now.agent_version } : null,
          worker: workerChanged ? { from: last.worker!, to: now.worker! } : null,
        });
      }
    }
    writeFileSync(bootFile, JSON.stringify(now));

    // The workspace is not trusted: PI runs as root, and the agent (or a repo
    // it clones) writes the workspace. A trusted project would load
    // <cwd>/.pi/extensions, .pi/SYSTEM.md and .agents/skills from it, as root.
    // Only what the agent version names is loaded.
    const settingsManager = SettingsManager.inMemory({
      packages: this.agent.extensions,
      retry: { enabled: true, maxRetries: 3 },
    } as any, { projectTrusted: false });
    if (this.agent.extensions.length) {
      // Installs once into the state volume; a later boot finds them there.
      const pm = new DefaultPackageManager({ cwd: this.cwd, agentDir, settingsManager });
      const t0 = Date.now();
      try {
        await pm.resolve(async () => 'install');
        this.logger.write('extensions_installed', { packages: this.agent.extensions, ms: Date.now() - t0 });
      } catch (e) {
        this.logger.error('extensions_install', e, { packages: this.agent.extensions, ms: Date.now() - t0 });
        throw e;
      }
    }

    const skillsDir = join(stateDir, 'skills');
    for (const s of this.agent.skills) {
      mkdirSync(join(skillsDir, s.name), { recursive: true });
      writeFileSync(join(skillsDir, s.name, 'SKILL.md'),
        `---\nname: ${s.name}\ndescription: ${JSON.stringify(s.description)}\n---\n\n${s.content}\n`);
    }

    const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: null, allowModelNetwork: false });
    const { model, register } = await this.resolveModel(modelRuntime);

    const mcp = this.agent.mcp_servers;
    const loader = new DefaultResourceLoader({
      cwd: this.cwd,
      agentDir,
      settingsManager,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
      noSkills: true,
      additionalSkillPaths: this.agent.skills.length ? [skillsDir] : [],
      ...(this.systemPrompt() ? { systemPrompt: this.systemPrompt() } : {}),
      extensionFactories: [
        { name: 'platinum-worker', factory: (pi: ExtensionAPI) => { register?.(pi); this.bindHooks(pi); } },
        ...(mcp.length ? [{
          name: 'mcp',
          factory: createMcpExtension({
            loadConfig: () => ({
              servers: mcp.map((s) => ({ name: s.name, source: 'agent', scope: 'global' as const, config: { type: 'http' as const, url: s.url, headers: s.headers, exposure: 'direct' as const } })),
              errors: [],
            }),
          }),
        }] : []),
      ] as any,
    });
    await loader.reload();

    const { session } = await createAgentSession({
      cwd: this.cwd,
      agentDir,
      modelRuntime,
      model,
      thinkingLevel: this.agent.model.thinking ?? 'off',
      resourceLoader: loader,
      settingsManager,
      sessionManager: SessionManager.continueRecent(this.cwd, join(stateDir, 'sessions')),
      noTools: 'builtin',
      customTools: this.tools(),
    });
    this.session = session;
    await session.bindExtensions({});
    session.subscribe((e: any) => this.onPiEvent(e));
    this.logger.write('booted', {
      session_id: this.opts.boot.session_id, agent_id: this.agent.agent_id, agent_version: this.agent.version,
      worker: this.opts.workerBundle ?? null, model: `${this.agent.model.provider}/${this.agent.model.id}`, cwd: this.cwd,
      mounts: this.opts.boot.mounts ?? [], extensions: this.agent.extensions, tools: [...this.policies.keys()],
      skills: this.agent.skills.map((k) => k.name), mcp_servers: this.agent.mcp_servers.map((m) => m.name),
    });
  }

  /** The agent's system prompt, and where its files are when the session mounted shared folders. */
  private systemPrompt(): string | undefined {
    const mounts = this.opts.boot.mounts ?? [];
    if (!mounts.length) return this.agent.system ?? undefined;
    const lines = mounts.map((m) => `- ${m.path}${m.read_only ? ' (read-only)' : ''}`).join('\n');
    const note = `Your working directory is ${this.cwd}. These shared folders are also mounted:\n${lines}`;
    return this.agent.system ? `${this.agent.system}\n\n${note}` : note;
  }

  /** The session's computer, for the files API. Null in a test without one. */
  get files(): { computer: Computer; cwd: string; mounts: { path: string; read_only: boolean }[] } | null {
    return this.opts.computer ? { computer: this.opts.computer, cwd: this.cwd, mounts: this.opts.boot.mounts ?? [] } : null;
  }

  private get cwd(): string {
    return this.opts.boot.computer?.cwd ?? '/';
  }

  private async resolveModel(runtime: ModelRuntime): Promise<{ model: Model<any>; register?: (pi: ExtensionAPI) => void }> {
    const m = this.agent.model;
    if (m.provider === TEST_PROVIDER) {
      if (!this.opts.testModel) throw new Error(`model provider ${TEST_PROVIDER} is for tests only (PI_WORKER_TEST_MODEL=1)`);
      const faux = createTestModel();
      return { model: faux.getModel(), register: (pi) => pi.registerProvider(faux.provider as any) };
    }
    const key = this.opts.modelApiKey || EGRESS_INJECTED_KEY;
    if (m.base_url) {
      const model = {
        id: m.id, name: m.id, provider: m.provider, api: m.api ?? 'openai-completions', baseUrl: m.base_url,
        reasoning: (m.thinking ?? 'off') !== 'off', input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384,
      } as unknown as Model<any>;
      return {
        model,
        register: (pi) => pi.registerProvider(m.provider, {
          baseUrl: m.base_url!, apiKey: key, api: model.api as any,
          models: [{ type: 'chat', id: m.id, name: m.id, reasoning: (model as any).reasoning, input: ['text', 'image'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384 }],
        } as any),
      };
    }
    const model = runtime.getModel(m.provider, m.id);
    if (!model) throw new Error(`unknown model ${m.provider}/${m.id}: set base_url and api for a model PI does not list`);
    await runtime.setRuntimeApiKey(m.provider, key);
    return { model };
  }

  // ── tools ─────────────────────────────────────────────────────────────

  private enabledBuiltins(): Set<BuiltinToolName> {
    const out = new Set<BuiltinToolName>();
    for (const t of this.agent.tools) {
      if (t.type !== 'agent_toolset') continue;
      const dflt = t.default_config ?? {};
      for (const name of BUILTIN_TOOLS) {
        const c = t.configs?.find((x) => x.name === name);
        if (!(c?.enabled ?? dflt.enabled ?? true)) continue;
        if (COMPUTER_TOOLS.includes(name) && !this.opts.computer) continue;
        out.add(name);
        this.policies.set(name, c?.permission_policy ?? dflt.permission_policy ?? 'always_allow');
      }
    }
    return out;
  }

  private tools(): ToolDefinition<any, any>[] {
    const builtins = this.enabledBuiltins();
    const out: ToolDefinition<any, any>[] = [];
    if (this.opts.computer) out.push(...computerTools(this.opts.computer, this.cwd, builtins));
    if (builtins.has('web_fetch')) out.push(webFetchTool());
    for (const t of this.customTools.values()) {
      this.policies.set(t.name, t.permission_policy ?? 'always_allow');
      out.push(defineTool({
        name: t.name,
        label: t.name,
        description: t.description,
        parameters: t.input_schema as any,
        execute: (toolCallId, _params, signal) => this.awaitCustomResult(toolCallId, signal),
      }));
    }
    return out;
  }

  private awaitCustomResult(toolUseId: string, signal?: AbortSignal) {
    const w = this.customResults.get(toolUseId);
    if (!w) throw new Error('no pending custom tool use');
    return new Promise<ReturnType<typeof text>>((resolve, reject) => {
      const early = w.early;
      w.settle = (r: { content: ContentBlock[]; is_error?: boolean } | Error) => {
        this.customResults.delete(toolUseId);
        this.afterWaitSettled();
        if (r instanceof Error) return reject(r);
        if (r.is_error) return reject(new Error(r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n') || 'the tool failed'));
        resolve({ content: r.content.map((c) => this.toPi(c)), details: undefined } as any);
      };
      signal?.addEventListener('abort', () => w.settle(new Error('interrupted')), { once: true });
      if (early !== undefined) w.settle(early);
    });
  }

  // ── PI hooks and events ───────────────────────────────────────────────

  private bindHooks(pi: ExtensionAPI) {
    pi.on('tool_call', async (e: any, ctx: any) => {
      // A call a tool makes on its own (codemode) is reported by that tool.
      if (e.parentToolCallId) return;
      const name: string = e.toolName;
      const policy = this.policies.get(name) ?? (name.startsWith('mcp') ? 'always_ask' : 'always_allow');
      const permission = policy === 'always_ask' ? 'ask' : 'allow';
      const custom = this.customTools.has(name);
      const event = this.log.append(custom
        ? { type: 'agent.custom_tool_use', custom_tool_use_id: e.toolCallId, name, input: e.input, evaluated_permission: permission }
        : { type: 'agent.tool_use', tool_use_id: e.toolCallId, name, input: e.input, evaluated_permission: permission });
      if (permission === 'ask') {
        const decision = await this.wait(this.confirmations, e.toolCallId, event.id, ctx?.signal);
        if (decision.result !== 'allow') {
          if (custom) this.customResults.delete(e.toolCallId);
          return { block: true, reason: decision.deny_message || 'The user denied this tool call.' };
        }
      }
      // A custom tool waits for its result inside execute(); register now so a
      // result that arrives before execute() starts is not lost.
      if (custom) {
        const w: Waiter = { eventId: event.id, settle: (v) => { w.early = v; } };
        this.customResults.set(e.toolCallId, w);
        this.announceWaiting();
      }
    });
  }

  private wait(map: Map<string, Waiter>, toolUseId: string, eventId: string, signal?: AbortSignal): Promise<any> {
    return new Promise((resolve) => {
      map.set(toolUseId, { eventId, settle: (v) => { map.delete(toolUseId); this.afterWaitSettled(); resolve(v); } });
      signal?.addEventListener('abort', () => map.get(toolUseId)?.settle({ result: 'deny', deny_message: 'interrupted' }), { once: true });
      this.announceWaiting();
    });
  }

  private announceWaiting() {
    this.log.append({ type: 'session.status_idle', stop_reason: { type: 'requires_action', event_ids: this.pendingEventIds } });
  }

  private afterWaitSettled() {
    if (this.running && this.status === 'running') this.log.append({ type: 'session.status_running' });
  }

  private onPiEvent(e: any) {
    // abort() is a no-op before PI starts the run, so an interrupt that landed
    // in that window is applied as the run starts.
    if (e.type === 'agent_start' && this.interrupted) { void this.session.abort(); return; }
    if (e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta') {
      this.log.emitDelta({ type: 'agent.message_delta', delta: e.assistantMessageEvent.delta });
      return;
    }
    if (e.type === 'message_update' && e.assistantMessageEvent?.type === 'thinking_delta') {
      this.log.emitDelta({ type: 'agent.thinking_delta', delta: e.assistantMessageEvent.delta });
      return;
    }
    if (e.type === 'message_end' && e.message?.role === 'assistant') {
      const msg = e.message;
      for (const c of msg.content ?? []) {
        if (c.type === 'thinking' && c.thinking) this.log.append({ type: 'agent.thinking', thinking: c.thinking });
      }
      const texts: TextBlock[] = (msg.content ?? []).filter((c: any) => c.type === 'text' && c.text).map((c: any) => ({ type: 'text', text: c.text }));
      if (texts.length) this.log.append({ type: 'agent.message', content: texts });
      if (msg.usage) {
        this.log.append({
          type: 'span.model_request_end', model: `${msg.provider}/${msg.model}`,
          usage: {
            input_tokens: msg.usage.input ?? 0, output_tokens: msg.usage.output ?? 0,
            cache_read_input_tokens: msg.usage.cacheRead ?? 0, cache_creation_input_tokens: msg.usage.cacheWrite ?? 0,
          },
        });
      }
      return;
    }
    if (e.type === 'tool_execution_end' && !e.parentToolCallId) {
      // A custom tool's result came from the client: it already has it.
      if (this.customTools.has(e.toolName)) return;
      const content = (e.result?.content ?? []).map((c: any) => this.fromPi(c));
      this.log.append({ type: 'agent.tool_result', tool_use_id: e.toolCallId, name: e.toolName, content, is_error: !!e.isError });
    }
  }

  // ── client events ─────────────────────────────────────────────────────

  /** Applies a batch of client events in order. Throws ClientError on a bad one, before applying any. */
  async handle(events: UserEvent[]) {
    for (const ev of events) this.validate(ev);
    // Content becomes references before anything is recorded: an image or a
    // long text is a blob, so the log never holds the bytes. A bad reference
    // refuses the whole batch, as a bad event does.
    const content = new Map<UserEvent, ContentBlock[]>();
    for (const ev of events) {
      if (ev.type === 'user.message' || ev.type === 'user.custom_tool_result') content.set(ev, await this.store(ev.content));
    }
    const accepted = [];
    for (const ev of events) {
      switch (ev.type) {
        case 'user.interrupt': {
          accepted.push(this.log.append({ type: 'user.interrupt' }));
          if (this.running) {
            this.interrupted = true;
            this.inbox = [];
            for (const w of [...this.confirmations.values()]) w.settle({ result: 'deny', deny_message: 'interrupted' });
            for (const w of [...this.customResults.values()]) w.settle(new Error('interrupted'));
            // A custom tool whose execute() had not started yet kept only an early result.
            this.confirmations.clear();
            this.customResults.clear();
            // Answered now, not once the run has wound down: a tool can take a
            // while to die. session.status_idle says when it is over.
            void this.session.abort().catch((e) => this.logger.error('abort', e));
          }
          break;
        }
        case 'user.message': {
          const recorded = content.get(ev)!;
          // An interrupted run is over before a message after it is applied, so
          // the message starts a new run instead of being swept up by the old one.
          while (this.running && this.interrupted) await this.drained;
          const sent = ev.client_id ? this.byClientId.get(ev.client_id) : undefined;
          if (sent) { accepted.push(sent); break; }
          const event = this.log.append({ type: 'user.message', content: recorded, ...(ev.client_id ? { client_id: ev.client_id } : {}) });
          this.remember(event);
          accepted.push(event);
          const msg = this.forModel(recorded);
          if (this.running && this.session.isStreaming) await this.session.steer(msg.text, msg.images);
          else { this.inbox.push(msg); if (!this.running) this.drained = this.drain(); }
          break;
        }
        case 'user.tool_confirmation': {
          const id = waiting(this.confirmations, ev.tool_use_id) ?? ev.tool_use_id;
          accepted.push(this.log.append({ type: 'user.tool_confirmation', tool_use_id: id, result: ev.result, deny_message: ev.deny_message }));
          this.confirmations.get(id)?.settle({ result: ev.result, deny_message: ev.deny_message });
          break;
        }
        case 'user.custom_tool_result': {
          const id = waiting(this.customResults, ev.custom_tool_use_id) ?? ev.custom_tool_use_id;
          const recorded = content.get(ev)!;
          accepted.push(this.log.append({ type: 'user.custom_tool_result', custom_tool_use_id: id, content: recorded, is_error: !!ev.is_error }));
          this.customResults.get(id)?.settle({ content: recorded, is_error: ev.is_error });
          break;
        }
      }
    }
    return accepted;
  }

  private validate(ev: UserEvent) {
    switch (ev?.type) {
      case 'user.message':
        if (!Array.isArray(ev.content) || !ev.content.length) throw new ClientError('user.message needs a non-empty content array');
        return;
      case 'user.interrupt':
        return;
      case 'user.tool_confirmation':
        if (!waiting(this.confirmations, ev.tool_use_id)) throw new ClientError(`no tool call ${ev.tool_use_id} is waiting for a confirmation`, 'not_waiting');
        if (ev.result !== 'allow' && ev.result !== 'deny') throw new ClientError('result must be allow or deny');
        return;
      case 'user.custom_tool_result':
        if (!waiting(this.customResults, ev.custom_tool_use_id)) throw new ClientError(`no custom tool call ${ev.custom_tool_use_id} is waiting for a result`, 'not_waiting');
        if (!Array.isArray(ev.content)) throw new ClientError('content must be an array');
        return;
      default:
        throw new ClientError(`unknown event type ${(ev as any)?.type}`);
    }
  }

  private async drain() {
    this.running = true;
    this.interrupted = false;
    this.lastError = null;
    this.log.append({ type: 'session.status_running' });
    const beat = this.opts.heartbeat ? setInterval(() => { this.opts.heartbeat!().catch(() => {}); }, this.opts.heartbeatMs ?? HEARTBEAT_MS) : null;
    while (this.inbox.length && !this.interrupted) {
      const next = this.inbox.shift()!;
      const before = this.session.messages.length;
      try {
        await this.session.prompt(next.text, { images: next.images, expandPromptTemplates: false });
        // Judged on how the run ended, after PI's own retries: an attempt that
        // failed and was retried successfully is not an error.
        const last = this.session.messages.slice(before).filter((m: any) => m.role === 'assistant').at(-1) as any;
        if (last?.stopReason === 'error') this.lastError = last.errorMessage ?? 'the model request failed';
      } catch (e: any) {
        this.lastError = String(e?.message ?? e);
        this.logger.error('run', e);
      }
      if (this.lastError && !this.interrupted) {
        this.log.append({ type: 'session.error', error: { message: this.lastError } });
        break;
      }
    }
    const reason: StopReason = this.interrupted ? { type: 'interrupted' }
      : this.lastError ? { type: 'error', message: this.lastError } : { type: 'end_turn' };
    if (beat) clearInterval(beat);
    this.running = false;
    this.inbox = [];
    this.log.append({ type: 'session.status_idle', stop_reason: reason });
  }

  // ── content and blobs ─────────────────────────────────────────────────

  /** Client content as it is recorded: images and long texts become blob references. */
  private async store(blocks: InputBlock[]): Promise<ContentBlock[]> {
    const out: ContentBlock[] = [];
    for (const b of blocks) {
      if (b.type === 'text') { out.push(this.offloadText(b.text)); continue; }
      try {
        if ('data' in b) {
          out.push({ type: 'image', ...this.blobs.put(Buffer.from(b.data, 'base64'), b.mime_type) });
        } else if ('blob' in b) {
          const ref = this.blobs.ref(b.blob);
          if (!ref) throw new ClientError(`no blob ${b.blob} in this session; upload it first (POST /blobs)`, 'blob_not_found');
          out.push({ type: 'image', ...ref });
        } else {
          if (!this.opts.computer) throw new ClientError('this session has no files to take an image from');
          const path = posix.resolve(this.cwd, b.path);
          const mime = IMAGE_TYPES[posix.extname(path).toLowerCase()];
          if (!mime) throw new ClientError(`${b.path}: an image is a .png, .jpg, .jpeg, .gif or .webp file`);
          // Read as the agent: a path the agent cannot read is refused here too.
          const bytes = await this.opts.computer.readFile(path).catch((e: any) => { throw new ClientError(`${b.path}: ${e?.code === 'EACCES' ? 'permission denied' : 'no such file'}`, 'file_not_found'); });
          out.push({ type: 'image', ...this.blobs.put(bytes, mime) });
        }
      } catch (e) {
        if (e instanceof BlobError) throw new ClientError(e.message, e.code);
        throw e;
      }
    }
    return out;
  }

  private offloadText(text: string): TextBlock {
    const size = Buffer.byteLength(text);
    if (size <= INLINE_TEXT_MAX) return { type: 'text', text };
    const ref = this.blobs.put(Buffer.from(text), 'text/plain; charset=utf-8');
    return { type: 'text', text: text.slice(0, TEXT_PREVIEW), truncated: true, blob: ref.blob, size };
  }

  /** Recorded content for the model: the bytes are read back from the blobs. */
  private forModel(content: ContentBlock[]): { text: string; images: ImageContent[] } {
    const text = content.filter((c): c is TextBlock => c.type === 'text').map((c) => this.fullText(c)).join('\n');
    const images = content.filter((c): c is ImageBlock => c.type === 'image').flatMap((c) => {
      const got = this.blobs.get(c.blob);
      return got ? [{ type: 'image' as const, data: got.bytes.toString('base64'), mimeType: c.mime_type }] : [];
    });
    return { text, images };
  }

  private fullText(c: TextBlock): string {
    return c.truncated && c.blob ? (this.blobs.get(c.blob)?.bytes.toString('utf8') ?? c.text) : c.text;
  }

  private toPi(c: ContentBlock) {
    if (c.type === 'text') return { type: 'text', text: this.fullText(c) };
    return { type: 'image', data: this.blobs.get(c.blob)?.bytes.toString('base64') ?? '', mimeType: c.mime_type };
  }

  /** A tool's output as it is recorded: an image or a long text becomes a blob reference. */
  private fromPi(c: any): ContentBlock {
    if (c.type === 'image') return { type: 'image', ...this.blobs.put(Buffer.from(String(c.data ?? ''), 'base64'), c.mimeType ?? 'image/png') };
    return this.offloadText(String(c.text ?? ''));
  }

  async dispose() {
    try { if (this.running) await this.session.abort(); } catch { /* best effort */ }
    this.session?.dispose();
    this.log.close();
  }
}

export class ClientError extends Error {
  constructor(message: string, readonly code = 'invalid_event') { super(message); }
}

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
