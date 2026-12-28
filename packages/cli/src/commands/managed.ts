// `pt managed`: hosted agents (docs/internal/hosted-agents.md). Create an agent,
// connect it to tools, chat with it. BETA, per organization; internal builds only.
import { readFileSync } from 'node:fs';
import { defineCommand } from 'citty';
import {
  PlatinumError, type AgentSession, type AgentSessionCall, type AgentSessionEvent, type HostedAgent, type HostedAgentDefinition,
  type HostedAgentUpdate, type Platinum,
} from '@platinum-dev/sdk';
import { CliError, type Ctx } from '../context';
import { paint, render, termLines, termSafe, type Column } from '../output';
import { ask, confirm, GLOBAL_ARGS, handler, note, sdk, spinner, viaSdk } from '../util';

const agentArg = { agent: { type: 'positional', description: 'Agent name or id (agt_…)', required: true } } as const;
const sessionArg = { session: { type: 'positional', description: 'Session id (ses_…)', required: true } } as const;

/** A command body: its SDK errors print like every other command's, and a switched-off beta says so. */
const managed = (fn: (ctx: Ctx, args: any, pt: Platinum) => Promise<unknown>) => handler((ctx, args) => viaSdk(async () => {
  try { await fn(ctx, args, sdk(ctx)); } catch (e) {
    if (e instanceof PlatinumError && e.status === 404 && /no such route/i.test(e.message)) {
      throw new CliError('managed agents are not on for this organization', 'they are a beta, turned on per organization');
    }
    throw e;
  }
}));

/** An agent by its id, or by its name when only one has it. */
export async function findAgent(pt: Platinum, ref: string): Promise<HostedAgent> {
  if (/^agt_/.test(ref)) return pt.agents.get(ref);
  const hits: HostedAgent[] = [];
  for (let after: string | undefined; ;) {
    const page = await pt.agents.list({ limit: 100, after });
    hits.push(...page.data.filter((a) => a.name === ref));
    if (!page.has_more || !page.data.length) break;
    after = page.data.at(-1)!.id;
  }
  if (hits.length > 1) throw new CliError(`${hits.length} agents are named ${ref}`, `use an id: ${hits.map((a) => a.id).join(', ')}`);
  if (!hits.length) throw new CliError(`no agent named ${ref}`, 'pt managed ls');
  return hits[0]!;
}

/** `anthropic/claude-opus-5-5`: the provider, then the model id, which may hold slashes. */
export function parseModel(raw: string, baseUrl?: string): HostedAgentDefinition['model'] {
  const m = /^([a-z0-9][a-z0-9._-]*)\/(.+)$/.exec(raw);
  if (!m) throw new CliError('--model must be <provider>/<model>', 'for example anthropic/claude-opus-5-5');
  return { provider: m[1]!, id: m[2]!, ...(baseUrl ? { base_url: baseUrl, api: 'openai-completions' as const } : {}) };
}

const create = defineCommand({
  meta: { name: 'create', description: 'Create an agent from flags, or from a JSON file with every field.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', description: 'A name for it', required: true },
    model: { type: 'string', description: '<provider>/<model>, e.g. anthropic/claude-opus-5-5' },
    'base-url': { type: 'string', description: 'An OpenAI-compatible endpoint, for a model of your own' },
    secret: { type: 'string', description: 'The pt secret that holds the model key' },
    system: { type: 'string', description: 'System prompt; @file reads a file' },
    file: { type: 'string', alias: 'f', description: 'agent.json; flags win over it' },
  },
  run: managed(async (ctx, args, pt) => {
    let def: Partial<HostedAgentDefinition> = {};
    if (args.file) {
      try { def = JSON.parse(readFileSync(String(args.file), 'utf8')); }
      catch (e) { throw new CliError(`cannot read ${args.file}: ${(e as Error).message}`); }
    }
    if (args.model) def.model = parseModel(String(args.model), args['base-url'] as string | undefined);
    if (!def.model) throw new CliError('an agent needs a model', '--model anthropic/claude-opus-5-5 --secret <name>');
    if (args.secret) def.model_secret = String(args.secret);
    if (args.system) def.system = String(args.system).startsWith('@') ? readFileSync(String(args.system).slice(1), 'utf8') : String(args.system);
    const a = await pt.agents.create({ ...def, model: def.model, name: String(args.name) });
    if (ctx.output !== 'table') return render(a, ctx.output);
    process.stdout.write(`${a.id}\n`);
    note(ctx, paint.dim(`talk to it: pt managed chat ${a.id}`));
  }),
});

const AGENT_COLS: Column[] = [
  { key: 'id' }, { key: 'name' }, { key: 'version' }, { key: 'model', get: (a) => `${a.model.provider}/${a.model.id}` },
  { key: 'connectors', get: (a) => a.mcp_servers?.map((m: { name: string }) => m.name).join(', ') || '-' },
];
const ls = defineCommand({
  meta: { name: 'ls', description: 'List your agents, newest first.' },
  args: { ...GLOBAL_ARGS },
  run: managed(async (ctx, _args, pt) => render((await pt.agents.list({ limit: 100 })).data, ctx.output, AGENT_COLS)),
});

/** Changes an agent as it was read: someone else's change in between is a conflict, not lost. */
async function change(ctx: Ctx, pt: Platinum, a: HostedAgent, patch: HostedAgentUpdate, said: string) {
  const next = await pt.agents.update(a.id, { ...patch, version: a.version });
  if (ctx.output !== 'table') return render(next, ctx.output);
  note(ctx, `${paint.green('✓')} ${termSafe(said)} ${paint.dim(`(${termSafe(next.name)} v${next.version}; chats take it with their next message)`)}`);
}

const connect = defineCommand({
  meta: { name: 'connect', description: 'Give an agent a connector: a remote MCP server whose tools it may call.' },
  args: {
    ...GLOBAL_ARGS, ...agentArg,
    name: { type: 'positional', description: 'A name for the connector, e.g. linear', required: true },
    url: { type: 'positional', description: 'The MCP server, https://…', required: true },
    secret: { type: 'string', description: 'The pt secret that holds its key. The agent never sees the value' },
    allow: { type: 'boolean', description: 'Let its tools run without asking', default: false },
  },
  run: managed(async (ctx, args, pt) => {
    const a = await findAgent(pt, String(args.agent));
    const server = {
      name: String(args.name), url: String(args.url), ...(args.secret ? { secret: String(args.secret) } : {}),
      ...(args.allow ? { permission_policy: 'always_allow' as const } : {}),
    };
    await change(ctx, pt, a, { mcp_servers: [...(a.mcp_servers ?? []).filter((m) => m.name !== server.name), server] }, `${server.name} connected`);
  }),
});
const disconnect = defineCommand({
  meta: { name: 'disconnect', description: 'Take a connector away from an agent.' },
  args: { ...GLOBAL_ARGS, ...agentArg, name: { type: 'positional', description: 'The connector', required: true } },
  run: managed(async (ctx, args, pt) => {
    const a = await findAgent(pt, String(args.agent));
    const left = (a.mcp_servers ?? []).filter((m) => m.name !== args.name);
    if (left.length === (a.mcp_servers ?? []).length) throw new CliError(`${a.name} has no connector ${args.name}`, 'pt managed ls');
    await change(ctx, pt, a, { mcp_servers: left }, `${args.name} disconnected`);
  }),
});

const short = (v: unknown, max = 160) => { const t = (typeof v === 'string' ? v : JSON.stringify(v)).trim().replace(/\s+/g, ' '); return termSafe(t.length > max ? `${t.slice(0, max)}…` : t); };
const callLine = (c: AgentSessionCall) => `${termSafe(c.name)} ${short(c.input)}`;

/** One line for what the agent does besides writing; null for what says nothing new. */
export function eventLine(e: AgentSessionEvent): string | null {
  switch (e.type) {
    case 'agent.tool_use': case 'agent.custom_tool_use': return paint.dim(`· ${callLine(e)}`);
    case 'agent.tool_result': {
      const out = e.content.map((b) => (b.type === 'text' ? b.text : '[image]')).join(' ');
      return e.is_error ? paint.red(`  ${short(out)}`) : paint.dim(`  ${short(out)}`);
    }
    case 'session.error': return paint.red(`✗ ${termLines(e.error.message)}`);
    case 'session.updated': return e.agent_version ? paint.dim(`· now on agent version ${e.agent_version.to}`) : null;
    default: return null;
  }
}

/** One message to its end. Ctrl-C stops the agent, not the chat. False: it did not finish the turn. */
async function turn(ctx: Ctx, s: AgentSession, message: string, opts: { yes: boolean; person: boolean; waiting: string }): Promise<boolean> {
  const stop = new AbortController();
  const onSigint = () => stop.abort();
  process.once('SIGINT', onSigint);
  let spin: ReturnType<typeof spinner> | null = process.stderr.isTTY ? spinner(opts.waiting) : null;
  const quiet = () => { spin?.stop(); spin = null; };
  let midLine = false;
  const json = ctx.output === 'json';
  const line = (t: string) => { quiet(); if (midLine) process.stdout.write('\n'); midLine = false; process.stdout.write(`${t}\n`); };
  try {
    const r = await s.run(message, {
      signal: stop.signal,
      onEvent: (e) => {
        if (json) return line(JSON.stringify(e));
        // The whole text, not its deltas: made safe for the terminal as one piece, and there after a reconnect.
        const t = e.type === 'agent.message' ? e.content.map((b) => b.text).join('').split('\n').map((l) => l.split('\t').map(termSafe).join('\t')).join('\n') : eventLine(e);
        if (t) line(t);
      },
      // Nobody here to ask: the run ends waiting, and says for what.
      ...(opts.yes || opts.person ? { approve: async (call: AgentSessionCall) => {
        quiet();
        if (opts.yes) return true;
        // All of it: what is cut off would be allowed unseen.
        try { return await confirm(`${paint.yellow('?')} run ${termSafe(call.name)} ${termSafe(JSON.stringify(call.input))}`); }
        catch { stop.abort(); return new Promise<never>(() => {}); }   // Ctrl-C instead of an answer stops the agent
      } } : {}),
    });
    if (r.pending.length) throw new CliError(`the agent waits for an approval: ${r.pending.map(callLine).join('; ')}`, `answer it in: pt managed chat ${s.id}, or pass --yes`);
    if (r.stop_reason.type === 'interrupted') line(paint.dim('· stopped'));
    return r.stop_reason.type === 'end_turn';
  } catch (e) {
    if (!stop.signal.aborted || e !== stop.signal.reason) throw e;
    line(paint.dim('· stopped'));   // before the session had taken the message
    return false;
  } finally { quiet(); process.removeListener('SIGINT', onSigint); }
}

const chat = defineCommand({
  meta: { name: 'chat', description: 'Talk to an agent, or go on with a session. Ctrl-C stops the agent; an empty line ends the chat.' },
  args: {
    ...GLOBAL_ARGS,
    with: { type: 'positional', description: 'Agent name or id, or a session id (ses_…)', required: true },
    message: { type: 'string', alias: 'm', description: 'Send this one message, print the answer and end' },
    yes: { type: 'boolean', alias: 'y', description: 'Allow every tool call that asks', default: false },
  },
  run: managed(async (ctx, args, pt) => {
    const person = !!process.stdin.isTTY && !ctx.noInput;
    if (args.message === undefined && !person) throw new CliError('nothing to say', 'pt managed chat <agent> -m "…"');
    const ref = String(args.with);
    const old = /^ses_/.test(ref);
    // On the agent's latest version, so a connector added meanwhile is there with the next message.
    const s = old ? await pt.sessions.get(ref) : await pt.sessions.create({ agent: (await findAgent(pt, ref)).id, version_policy: 'latest' });
    note(ctx, paint.dim(`${s.id}  (come back to it: pt managed chat ${s.id})`));
    const opts = { yes: !!args.yes, person, waiting: old ? 'waking' : 'starting (the first session of a new image builds it: minutes)' };
    if (args.message !== undefined) { if (!(await turn(ctx, s, String(args.message), opts))) process.exitCode = 1; return; }
    // Up while the person types.
    if (old) void s.start().catch(() => {});
    for (;;) {
      const text = await ask(paint.cyan('> '));
      if (!text) return;
      await turn(ctx, s, text, opts);
      opts.waiting = 'working';
    }
  }),
});

const SESSION_COLS: Column[] = [
  { key: 'id' }, { key: 'agent', get: (s) => `${s.agent.id} v${s.agent.version}` }, { key: 'sandbox', get: (s) => s.worker_status },
  { key: 'title', get: (s) => s.title ?? '-' }, { key: 'created', get: (s) => s.created_at },
];
const sessions = defineCommand({
  meta: { name: 'sessions', description: 'List sessions, newest first.' },
  args: { ...GLOBAL_ARGS, agent: { type: 'positional', description: 'Only this agent\'s', required: false } },
  run: managed(async (ctx, args, pt) =>
    render((await pt.sessions.list({ limit: 100, agent: args.agent ? (await findAgent(pt, String(args.agent))).id : undefined })).data, ctx.output, SESSION_COLS)),
});
const fork = defineCommand({
  meta: { name: 'fork', description: 'Copy a session, its conversation and its files, into a new one.' },
  args: { ...GLOBAL_ARGS, ...sessionArg },
  run: managed(async (ctx, args, pt) => {
    const s = await (await pt.sessions.get(String(args.session))).fork();
    if (ctx.output !== 'table') return render(s.info, ctx.output);
    process.stdout.write(`${s.id}\n`);
  }),
});
const stop = defineCommand({
  meta: { name: 'stop', description: 'Stop a session\'s sandbox now. The next message brings it back.' },
  args: { ...GLOBAL_ARGS, ...sessionArg },
  run: managed(async (ctx, args, pt) => { await (await pt.sessions.get(String(args.session))).stop(); note(ctx, `${paint.green('✓')} stopped`); }),
});
const logs = defineCommand({
  meta: { name: 'logs', description: 'What happened to a session: its lifecycle and its worker\'s log.' },
  args: { ...GLOBAL_ARGS, ...sessionArg },
  run: managed(async (ctx, args, pt) => {
    const l = await (await pt.sessions.get(String(args.session))).logs();
    if (ctx.output !== 'table') return render(l, ctx.output);
    for (const { at, ...rest } of [...l.lifecycle, ...l.worker.lines].sort((a, b) => String(a.at).localeCompare(String(b.at)))) process.stdout.write(`${paint.dim(termSafe(at))} ${short(rest, 400)}\n`);
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a session with its conversation and files, or archive an agent.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', description: 'ses_… or agt_…', required: true }, yes: { type: 'boolean', alias: 'y', description: 'Do not ask', default: false } },
  run: managed(async (ctx, args, pt) => {
    const id = String(args.id);
    const isAgent = /^agt_/.test(id);
    if (!isAgent && !/^ses_/.test(id)) throw new CliError('rm takes an id: ses_… or agt_…', 'pt managed ls, pt managed sessions');
    if (!args.yes) {
      if (ctx.noInput || !process.stdin.isTTY) throw new CliError(`${id} was not removed: nothing confirmed it`, 'pass --yes');
      if (!(await confirm(isAgent ? `Archive ${id}? No new sessions; those it has go on.` : `Delete ${id}, its conversation and its files?`))) return note(ctx, 'kept');
    }
    if (isAgent) await pt.agents.archive(id); else await (await pt.sessions.get(id)).delete();
    note(ctx, `${paint.green('✓')} ${isAgent ? 'archived' : 'deleted'}`);
  }),
});

export const managedCommand = defineCommand({
  meta: { name: 'managed', description: 'BETA. Agents Platinum runs for you: create one, connect it to tools, chat with it.' },
  subCommands: { create, ls, connect, disconnect, chat, sessions, fork, stop, logs, rm },
});
