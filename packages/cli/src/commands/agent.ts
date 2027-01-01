import { defineCommand } from 'citty';
import type { AgentName, AgentRunEvent } from '@platinum-dev/sdk';
import { CliError } from '../context';
import { paint, render, termLines, type Column } from '../output';
import { GLOBAL_ARGS, handler, note, sdk } from '../util';

const sandboxArg = { sandbox: { type: 'positional', description: 'Sandbox id', required: true } } as const;
const runArgs = { ...sandboxArg, run: { type: 'positional', description: 'Run id (run_…)', required: true } } as const;

const agentsOf = async (ctx: any, id: unknown) => (await sdk(ctx).sandboxes.connect(String(id))).agents;

const oneLine = (s: string, max = 160) => { const t = s.trim().replace(/\s+/g, ' '); return t.length > max ? `${t.slice(0, max)}…` : t; };
/** One event for a terminal; null for one that says nothing new there. */
export function eventLine(e: AgentRunEvent): string | null {
  switch (e.type) {
    case 'message': return e.role === 'user' ? paint.cyan(`> ${e.text}`) : e.thinking ? paint.dim(oneLine(e.text)) : e.text;
    case 'tool_call': return paint.dim(`· ${e.name} ${oneLine(JSON.stringify(e.input))}`);
    case 'tool_result': return e.is_error ? paint.red(`  ${oneLine(e.output)}`) : paint.dim(`  ${oneLine(e.output)}`);
    case 'error': return paint.red(`✗ ${termLines(e.message)}`);
    case 'status': return e.reason === 'model_retry' ? paint.dim(`· retrying the model: ${termLines(e.message ?? '')}`) : e.status === 'running' ? null : paint.dim(`· ${e.status}`);
    default: return null;
  }
}

async function follow(events: AsyncIterable<AgentRunEvent>, json: boolean): Promise<void> {
  let last: AgentRunEvent | undefined;
  for await (const e of events) {
    last = e;
    const line = json ? JSON.stringify(e) : eventLine(e);
    if (line !== null) process.stdout.write(`${line}\n`);
  }
  if (last?.type === 'status' && last.status !== 'completed') process.exitCode = 1;
}

const run = defineCommand({
  meta: { name: 'run', description: 'Run a coding agent on a prompt and follow it. Ctrl-C stops following, not the agent.' },
  args: {
    ...GLOBAL_ARGS, ...sandboxArg,
    prompt: { type: 'positional', description: 'What the agent should do', required: true },
    agent: { type: 'string', description: 'claude-code, codex, opencode or pi (default: the agent profile\'s)' },
    model: { type: 'string', description: 'Model id; provider/model for opencode and pi' },
    cwd: { type: 'string', description: 'Working directory (default: /workspace)' },
    detach: { type: 'boolean', description: 'Print the run id and return', default: false },
  },
  run: handler(async (ctx, args) => {
    const r = await (await agentsOf(ctx, args.sandbox)).start({
      prompt: String(args.prompt), ...(args.agent ? { agent: args.agent as AgentName } : {}),
      ...(args.model ? { model: String(args.model) } : {}), ...(args.cwd ? { cwd: String(args.cwd) } : {}),
    });
    if (args.detach) return void process.stdout.write(`${r.id}\n`);
    note(ctx, paint.dim(`${r.id}  (steer it: pt agent send ${args.sandbox} ${r.id} "…")`));
    await follow(r.events(), ctx.output === 'json');
  }),
});

const COLS: Column[] = [
  { key: 'id' }, { key: 'agent' }, { key: 'status' },
  { key: 'model', get: (r) => r.model ?? paint.dim('-') }, { key: 'created', get: (r) => r.created_at },
];
const ls = defineCommand({
  meta: { name: 'ls', description: 'List a sandbox\'s agent runs, newest first.' },
  args: { ...GLOBAL_ARGS, ...sandboxArg },
  run: handler(async (ctx, args) => render(await (await agentsOf(ctx, args.sandbox)).list(), ctx.output, COLS)),
});
const logs = defineCommand({
  meta: { name: 'logs', description: 'Print a run from its first event and follow it to its end.' },
  args: { ...GLOBAL_ARGS, ...runArgs },
  run: handler(async (ctx, args) => follow((await (await agentsOf(ctx, args.sandbox)).get(String(args.run))).events(), ctx.output === 'json')),
});
const send = defineCommand({
  meta: { name: 'send', description: 'Give a working agent another message.' },
  args: { ...GLOBAL_ARGS, ...runArgs, text: { type: 'positional', description: 'The message', required: true } },
  run: handler(async (ctx, args) => {
    if (!String(args.text).trim()) throw new CliError('the message is empty', 'pt agent send <sandbox> <run> "…"');
    await (await (await agentsOf(ctx, args.sandbox)).get(String(args.run))).send(String(args.text));
    note(ctx, `${paint.green('✓')} sent`);
  }),
});
const cancel = defineCommand({
  meta: { name: 'cancel', description: 'Stop a run and the commands it is running.' },
  args: { ...GLOBAL_ARGS, ...runArgs },
  run: handler(async (ctx, args) => render(await (await (await agentsOf(ctx, args.sandbox)).get(String(args.run))).cancel(), ctx.output)),
});

export const agentCommand = defineCommand({
  meta: { name: 'agent', description: 'EXPERIMENTAL. Run coding agents (Claude Code, Codex, OpenCode, PI) in a sandbox.' },
  subCommands: { run, ls, list: ls, logs, send, cancel },
});
