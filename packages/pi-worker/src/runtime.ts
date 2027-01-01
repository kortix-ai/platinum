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
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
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

/** PI's own tools over every MCP server: list_mcp_resources, list_mcp_resource_templates, read_mcp_resource. */
const MCP_RESOURCE_TOOL = /^(list|read)_mcp_resource/;

/**
 * Whether an MCP tool asks first; undefined for a tool that is not one. PI names
 * them mcp__<server>__<tool>, so a name can fit two servers (`a` and `a__b`):
 * it runs unasked only when every server it could be of allows that. Any other
 * name that starts with mcp may be a gateway to servers not declared here.
 */
export function mcpPolicy(tool: string, servers: AgentConfig['mcp_servers']): PermissionPolicy | undefined {
  if (!tool.startsWith('mcp') && !MCP_RESOURCE_TOOL.test(tool)) return undefined;
  if (!tool.startsWith('mcp__') && !MCP_RESOURCE_TOOL.test(tool)) return 'always_ask';
  const of = tool.startsWith('mcp__') ? servers.filter((s) => tool.startsWith(`mcp__${s.name.replaceAll('-', '_')}__`)) : servers;
  return of.length && of.every((s) => s.permission_policy === 'always_allow') ? 'always_allow' : 'always_ask';
}

/** How long the extensions of a session that ends may take to let go of what they hold. */
const SHUTDOWN_MS = 3000;

export class WorkerRuntime {
  readonly log: EventLog;
  readonly logger: WorkerLog;
  readonly blobs: BlobStore;
  readonly messages = new MessageView();
  /** PI's session. None while one is being opened, and after one could not be. */
  private session: AgentSession | undefined;
  private agent: AgentConfig;
  private inbox: { text: string; images: ImageContent[] }[] = [];
  private running = false;
  private drained: Promise<void> = Promise.resolve();
  private interrupted = false;
  private lastError: string | null = null;
  /** Tool calls waiting on the client, by tool_use_id: a confirmation or a custom tool's result. */
  private readonly confirmations = new Map<string, Waiter>();
  private readonly customResults = new Map<string, Waiter>();
  private customTools = new Map<string, CustomToolConfig>();
  private policies = new Map<string, PermissionPolicy>();
  /** A new PI session being made for a changed configuration (reconfigure); a message waits for it. */
  private loading: Promise<void> | null = null;
  /** A configuration that came in the middle of a run: taken once the run is over. */
  private next: AgentConfig | null = null;
  /** The configuration it was last given (WorkerBoot.rev). */
  private rev: string | undefined;
  /** Why the session's configuration cannot run. Set, no message is taken until one that can comes. */
  private refused: string | null = null;
  /** Interrupts so far: a message that was waiting when one came is not run after it. */
  private interrupts = 0;
  /** Batches being applied, by the client ids in them: the same one sent again waits for its answer. */
  private readonly applying = new Map<string, Promise<SessionEvent[]>>();
  /** User messages by the client's own id: a message sent again is answered, not run again. */
  private readonly byClientId = new Map<string, SessionEvent>();

  constructor(private readonly opts: RuntimeOptions) {
    this.agent = opts.boot.agent;
    this.rev = opts.boot.rev;
    this.log = new EventLog(join(opts.stateDir, 'events.jsonl'));
    this.blobs = new BlobStore(opts.stateDir);
    this.logger = opts.logger ?? new WorkerLog(opts.stateDir, true);
    this.log.subscribe((e) => this.logger.sessionEvent(e));
    for (const e of this.log.list(0, Number.MAX_SAFE_INTEGER)) { this.messages.apply(e); this.remember(e); }
    this.log.subscribe((e) => { if ('seq' in e) this.messages.apply(e); });
    this.setEnv(opts.boot.env ?? {});
  }

  /** The session's own variables, for commands started from now on. */
  setEnv(env: Record<string, string>) { this.opts.computer?.setEnv(env); }

  /**
   * Runs the session on its configuration as it is now: its variables at once,
   * and for a changed agent a new PI session over the same transcript, in this
   * process, so streams and the sandbox stay up. Idle: before this answers. In
   * a run: once it is over. A configuration PI cannot run is refused, and the
   * session takes no message on the old one in its place.
   */
  async reconfigure(boot: WorkerBoot): Promise<'now' | 'when_idle'> {
    this.setEnv(boot.env ?? {});
    this.rev = boot.rev;
    while (this.loading) await this.loading.catch(() => {});
    if (!this.refused && sameAgent(boot.agent, this.agent)) { this.next = null; return 'now'; }
    if (this.running) { this.next = boot.agent; return 'when_idle'; }
    await this.load(boot.agent);
    return 'now';
  }

  /** Whether `rev` names the configuration this runs on (or takes when its run is over). */
  onRev(rev: unknown): boolean { return !!rev && rev === this.rev && !this.refused; }

  /**
   * Opens PI on `agent`, once the session before it is closed: its extensions
   * and MCP connections are gone before their successors start. When that fails
   * no PI session is left, and the next message or configuration tries again.
   */
  private load(agent: AgentConfig): Promise<void> {
    const p = (async () => {
      await this.close();
      this.agent = agent;
      try {
        await this.open();
        this.refused = null;
      } catch (e: any) {
        await this.close();
        this.refused = String(e?.message ?? e);
        this.logger.error('open', e);
        throw new ClientError(this.refused, 'config_refused');
      }
      this.noteBoot();
    })();
    this.loading = p;
    const done = () => { if (this.loading === p) this.loading = null; };
    p.then(done, done);
    return p;
  }

  /** Ends the PI session, telling its extensions first: PI's own dispose does not, and they would keep what they hold. */
  private async close() {
    const old = this.session;
    if (!old) return;
    this.session = undefined;
    try {
      const told = (old as any).extensionRunner?.emit({ type: 'session_shutdown', reason: 'reload' });
      await Promise.race([told, Bun.sleep(SHUTDOWN_MS)]);
    } catch (e) { this.logger.error('session_shutdown', e); }
    try { old.dispose(); } catch { /* it is out of use either way */ }
  }

  private remember(e: SessionEvent) {
    // A fork's own messages start here: an id its source used is free again.
    if (e.type === 'session.forked') this.byClientId.clear();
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
      this.remember(this.log.append({ type: 'session.forked', session_id: sessionId, from: { session_id: fork.session_id, at_seq: this.log.lastSeq } }));
    }

    // A configuration that cannot run leaves the worker up, to say why and to
    // take the next one: exiting, it could be reached only by a restart.
    await this.load(this.agent).catch((e) => { this.log.append({ type: 'session.error', error: { message: `the session's configuration cannot run: ${e.message}` } }); });
  }

  /** The last boot's agent version and worker release: a change is part of the session's story. */
  private noteBoot() {
    const bootFile = join(this.opts.stateDir, 'boot.json');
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
  }

  /** PI on this.agent, over the session's transcript. */
  private async open() {
    const { stateDir } = this.opts;
    const agentDir = join(stateDir, 'pi-agent');
    this.customTools = new Map(this.agent.tools.filter((t): t is CustomToolConfig => t.type === 'custom').map((t) => [t.name, t]));
    this.policies = new Map();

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
    rmSync(skillsDir, { recursive: true, force: true }); // only this version's, not one it dropped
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
      const policy = this.policies.get(name) ?? mcpPolicy(name, this.agent.mcp_servers) ?? 'always_allow';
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
    if (e.type === 'agent_start' && this.interrupted) { void this.session?.abort(); return; }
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
  async handle(events: UserEvent[]): Promise<SessionEvent[]> {
    // A batch whose messages all came before is that batch again (its answer
    // was lost): answered with what was recorded, and nothing in it is applied
    // twice, or an interrupt sent with a message would cut that message's run.
    const messages = events.filter((e) => e?.type === 'user.message') as Extract<UserEvent, { type: 'user.message' }>[];
    const ids = messages.map((m) => m.client_id);
    if (ids.length && ids.every((i) => i && (this.byClientId.has(i) || this.applying.has(i)))) {
      for (const i of ids) await this.applying.get(i!);
      return ids.map((i) => this.byClientId.get(i!)!);
    }
    const work = this.apply(events);
    for (const i of ids) if (i) this.applying.set(i, work);
    try { return await work; }
    finally { for (const i of ids) if (i && this.applying.get(i) === work) this.applying.delete(i); }
  }

  private async apply(events: UserEvent[]): Promise<SessionEvent[]> {
    for (const ev of events) this.validate(ev);
    let asked = this.interrupts;
    // Content becomes references before anything is recorded: an image or a
    // long text is a blob, so the log never holds the bytes. A bad reference
    // refuses the whole batch, as a bad event does.
    const content = new Map<UserEvent, ContentBlock[]>();
    for (const ev of events) {
      if (ev.type === 'user.message' || ev.type === 'user.custom_tool_result') content.set(ev, await this.store(ev.content));
    }
    const accepted: SessionEvent[] = [];
    for (const ev of events) {
      switch (ev.type) {
        case 'user.interrupt': {
          accepted.push(this.log.append({ type: 'user.interrupt' }));
          this.interrupts++;
          asked++;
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
            void this.session?.abort().catch((e) => this.logger.error('abort', e));
          }
          break;
        }
        case 'user.message': {
          const recorded = content.get(ev)!;
          // An interrupted run is over before a message after it is applied, so
          // the message starts a new run instead of being swept up by the old one.
          while (this.loading || (this.running && this.interrupted)) await (this.loading?.catch(() => {}) ?? this.drained);
          // Tried again: what stopped it may have been a registry or a network that is back.
          if (this.refused) await this.load(this.agent).catch((e) => { throw new ClientError(`the session's configuration cannot run: ${e.message}`, 'config_refused'); });
          const sent = ev.client_id ? this.byClientId.get(ev.client_id) : undefined;
          if (sent) { accepted.push(sent); break; }
          const event = this.log.append({ type: 'user.message', content: recorded, ...(ev.client_id ? { client_id: ev.client_id } : {}) });
          this.remember(event);
          accepted.push(event);
          if (this.interrupts !== asked) {
            // Interrupted while it waited: it is part of the session, and its turn is over before it began.
            if (!this.running) this.log.append({ type: 'session.status_idle', stop_reason: { type: 'interrupted' } });
            break;
          }
          const msg = this.forModel(recorded);
          if (this.running && this.session?.isStreaming) {
            await this.session.steer(msg.text, msg.images);
            // It is taken up only once the calls that wait are answered: said again,
            // for a client that follows the session from its own message on.
            if (this.status === 'requires_action') this.announceWaiting();
          }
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
      const pi = this.session!; // no run starts without one, and it is not replaced in a run
      const before = pi.messages.length;
      try {
        await pi.prompt(next.text, { images: next.images, expandPromptTemplates: false });
        // Judged on how the run ended, after PI's own retries: an attempt that
        // failed and was retried successfully is not an error.
        const last = pi.messages.slice(before).filter((m: any) => m.role === 'assistant').at(-1) as any;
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
    const next = this.next;
    this.next = null;
    // Taken before idle is announced, so a message sent on it runs on the new configuration.
    if (next) this.load(next).catch((e) => { this.log.append({ type: 'session.error', error: { message: `the session's new configuration cannot run: ${e.message}` } }); });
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
    try { if (this.running) await this.session?.abort(); } catch { /* best effort */ }
    await this.close();
    this.log.close();
  }
}

/** Whether two configurations run the same: the name is only a label. */
function sameAgent(a: AgentConfig, b: AgentConfig): boolean {
  const key = ({ name: _name, ...rest }: AgentConfig) => JSON.stringify(sorted(rest));
  return key(a) === key(b);
}
/** Keys in one order: a stored configuration comes back from the database in its own. */
function sorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sorted);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, x]) => [k, sorted(x)]));
}

export class ClientError extends Error {
  constructor(message: string, readonly code = 'invalid_event') { super(message); }
}

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
