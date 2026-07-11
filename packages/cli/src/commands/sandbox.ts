import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, spinner, note } from '../util';
import { render, paint, type Column } from '../output';
import { CliError, type Ctx } from '../context';

const AGE = (iso?: string) => {
  if (!iso) return '-';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
};
const stateColor = (s: string) => s === 'running' ? paint.green(s) : /fail|error/.test(s) ? paint.red(s) : paint.yellow(s);

const COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name || paint.dim('-') },
  { key: 'state', get: (r) => stateColor(String(r.state ?? '-')) },
  { key: 'template', get: (r) => r.templateName || r.template_name || r.template || '-' },
  { key: 'region', get: (r) => r.region || '-' },
  { key: 'age', header: 'age', get: (r) => AGE(r.createdAt || r.created_at) },
];

const TERMINAL_FAIL = new Set(['failed', 'error', 'deleted']);

// Poll a sandbox until it reaches `state` (or a terminal-failure state), or the
// deadline elapses. The killer feature for a sandbox CLI.
async function waitFor(ctx: Ctx, id: string, state: string, timeoutMs: number): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  const sp = spinner(`waiting for ${id} → ${state}`);
  try {
    for (;;) {
      const sb = await ctx.client.get(`/v1/sandboxes/${id}`);
      if (sb.state === state) return sb;
      if (TERMINAL_FAIL.has(sb.state)) throw new CliError(`sandbox ${id} reached "${sb.state}" while waiting for "${state}"`);
      if (Date.now() > deadline) throw new CliError(`timed out waiting for ${id} → ${state} (last: ${sb.state})`, 'raise --timeout, or check `pt sandbox get`');
      sp.update(`waiting for ${id} → ${state}  (now ${sb.state})`);
      await new Promise((r) => setTimeout(r, 1500));
    }
  } finally { sp.stop(); }
}

const list = defineCommand({
  meta: { name: 'list', description: 'List sandboxes.' },
  args: { ...GLOBAL_ARGS, state: { type: 'string', description: 'Filter by state (running, stopped, …)' }, limit: { type: 'string', description: 'Max rows (default 50)' } },
  run: handler(async (ctx, args) => {
    const q: Record<string, unknown> = { paginated: 'true', limit: args.limit || '50' };
    if (args.state) q.state = args.state;
    const r = await ctx.client.get('/v1/sandboxes', q);
    render(r.rows ?? r, ctx.output, COLS);
  }),
});

const get = defineCommand({
  meta: { name: 'get', description: 'Show one sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Sandbox id' } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/sandboxes/${args.id}`), ctx.output)),
});

const create = defineCommand({
  meta: { name: 'create', description: 'Create a sandbox (waits until running unless --no-wait).' },
  args: {
    ...GLOBAL_ARGS,
    template: { type: 'string', alias: 't', description: 'Template name or id (default pt-base)' },
    name: { type: 'string', description: 'Human name' },
    cpu: { type: 'string', description: 'vCPUs' },
    ram: { type: 'string', description: 'RAM in MB' },
    disk: { type: 'string', description: 'Disk in GB' },
    region: { type: 'string', description: 'Region' },
    env: { type: 'string', description: 'Env vars "K=V,K2=V2"' },
    'no-wait': { type: 'boolean', description: 'Return immediately, do not wait for running' },
    timeout: { type: 'string', description: 'Wait timeout seconds (default 120)' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { template: args.template || 'pt-base' };
    if (args.name) body.name = args.name;
    if (args.cpu) body.cpu = Number(args.cpu);
    if (args.ram) body.ram_mb = Number(args.ram);
    if (args.disk) body.disk_gb = Number(args.disk);
    if (args.region || ctx.region) body.region = args.region || ctx.region;
    if (args.env) {
      const env: Record<string, string> = {};
      for (const kv of String(args.env).split(',')) { const i = kv.indexOf('='); if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1); }
      body.envVars = env;
    }
    const sp = spinner('creating sandbox');
    let sb = await ctx.client.post('/v1/sandboxes', body).finally(() => sp.stop());
    if (!args['no-wait'] && sb.state !== 'running') {
      sb = await waitFor(ctx, sb.id, 'running', Number(args.timeout || 120) * 1000);
    }
    note(ctx, paint.green('✓') + ` ${sb.id} ${stateColor(sb.state)}`);
    if (ctx.output === 'table' && ctx.quiet) return void process.stdout.write(sb.id + '\n');
    render(sb, ctx.output);
  }),
});

const exec = defineCommand({
  meta: { name: 'exec', description: 'Run a command inside a sandbox.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true, description: 'Sandbox id' },
    command: { type: 'positional', required: true, description: 'Command to run (quote it)' },
  },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/exec`, { cmd: ['sh', '-c', String(args.command)] });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    process.exit(typeof r.exit_code === 'number' ? r.exit_code : 0);
  }),
});

const waitCmd = defineCommand({
  meta: { name: 'wait', description: 'Block until a sandbox reaches a state.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, state: { type: 'string', description: 'Target state (default running)' }, timeout: { type: 'string', description: 'Seconds (default 120)' } },
  run: handler(async (ctx, args) => {
    const sb = await waitFor(ctx, String(args.id), (args.state as string) || 'running', Number(args.timeout || 120) * 1000);
    note(ctx, paint.green('✓') + ` ${sb.id} is ${sb.state}`);
  }),
});

const expose = defineCommand({
  meta: { name: 'expose', description: 'Expose a port and print its public URL.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, port: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.post(`/v1/sandboxes/${args.id}/expose`, { port: Number(args.port) });
    if (ctx.output !== 'table') return render(r, ctx.output);
    process.stdout.write((r.url || '') + '\n');
  }),
});

function lifecycle(name: string, verb: string) {
  return defineCommand({
    meta: { name, description: `${verb[0].toUpperCase() + verb.slice(1)} a sandbox.` },
    args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
    run: handler(async (ctx, args) => {
      await ctx.client.post(`/v1/sandboxes/${args.id}/${verb}`, {});
      note(ctx, paint.green('✓') + ` ${verb} ${args.id}`);
    }),
  });
}

const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    await ctx.client.del(`/v1/sandboxes/${args.id}`);
    note(ctx, paint.green('✓') + ` deleted ${args.id}`);
  }),
});

export const sandboxCommand = defineCommand({
  meta: { name: 'sandbox', description: 'Create and manage sandboxes.' },
  subCommands: {
    list, ls: list, get, create, exec, wait: waitCmd, expose,
    stop: lifecycle('stop', 'stop'), start: lifecycle('start', 'start'),
    rm, delete: rm,
  },
});
