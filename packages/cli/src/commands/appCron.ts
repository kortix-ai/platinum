// `pt app cron`: the commands an app runs on a schedule, each time in a VM of its own made from the live release. Also
// what `pt app deploy <folder>` does with the [[cron]] entries of its platinum.toml.
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { render, paint, termLines, type Column } from '../output';
import { CliError, type Ctx } from '../context';

type Run = { id: string; status: string; scheduled_at: string; started_at: string | null; finished_at: string | null; exit_code: number | null; error: string | null; release: number | null; times: number; cleaning_up?: boolean; output?: string | null };
type Cron = { id: string; name: string; schedule: string; timezone: string; command: string[]; timeout_s: number; enabled: boolean; next_run_at: string | null; last_run: Run | null };
/** A job as it is asked for; what it leaves out is the API's default, or stays as it is. */
export type CronSpec = { name: string; schedule: string; command: string[]; timezone?: string; timeout_s?: number };

/** Only an address the server does not know is "no such route"; an app or a job that is not there has its own words. */
const orNoCrons = (e: any): never => { throw e?.status === 404 && e.body?.error === 'no such route' ? new CliError('this server has no cron jobs for apps yet', 'update the server') : e; };
const cronsOf = async (ctx: Ctx, app: string): Promise<Cron[]> => (await ctx.client.get(`/v1/apps/${app}/crons`).catch(orNoCrons)).crons;
/** The job by its name or id. */
async function cronOf(ctx: Ctx, app: string, job: string): Promise<{ cron: Cron; path: string }> {
  const all = await cronsOf(ctx, app), cron = all.find((c) => c.name === job) ?? all.find((c) => c.id === job);
  if (!cron) throw new CliError('this app has no such cron job', all.length ? `it has ${all.map((c) => c.name).join(', ')}` : `make one with pt app cron add ${app} NAME --schedule "0 3 * * *" --cmd "..."`);
  return { cron, path: `/v1/apps/${app}/crons/${cron.id}` };
}

const tone = (s: string) => (s === 'succeeded' ? paint.green : ['failed', 'timed_out', 'missed'].includes(s) ? paint.red : s === 'running' ? paint.cyan : s === 'off' ? paint.dim : paint.yellow);
const when = (t: string | null | undefined): string => (t ? `${t.slice(0, 16).replace('T', ' ')} UTC` : '-');
/** A shell line as it was typed; any other command as its words. */
const lineOf = (c: string[]): string => (c.length === 3 && c[0] === 'sh' && c[1] === '-c' ? c[2]! : c.join(' '));
const cut = (s: string): string => { const all = [...s]; return all.length > 40 ? `${all.slice(0, 39).join('')}…` : s; };
const COLS: Column[] = [
  { key: 'name' }, { key: 'schedule' }, { key: 'timezone', header: 'time zone' },
  { key: 'next', get: (c) => (c.enabled ? when(c.next_run_at) : 'off') },
  { key: 'last', get: (c) => c.last_run?.status ?? '-', color: (c) => tone(c.last_run?.status ?? 'off') },
  { key: 'command', get: (c) => cut(lineOf(c.command)) }, { key: 'id' },
];
const took = (r: Run): string => (r.started_at && r.finished_at ? `${Math.max(0, Math.round((Date.parse(r.finished_at) - Date.parse(r.started_at)) / 1000))}s` : '-');
const RUN_COLS: Column[] = [
  { key: 'due', get: (r) => when(r.scheduled_at) }, { key: 'status', color: (r) => tone(r.status) },
  { key: 'took', get: (r) => took(r as Run) }, { key: 'exit', get: (r) => r.exit_code ?? '-' }, { key: 'release', get: (r) => r.release ?? '-' },
  { key: 'why', get: (r) => (r.error ? `${r.error}${r.times > 1 ? ` (${r.times} times)` : ''}` : r.cleaning_up ? 'its VM has not ended yet' : '-') }, { key: 'id' },
];

function say(ctx: Ctx, c: Cron, what: string): void {
  note(ctx, paint.green('✓') + ` ${what} ${c.name}: ${c.enabled ? `next at ${when(c.next_run_at)}` : 'it is off'}`);
  if (c.enabled && !c.next_run_at) note(ctx, paint.yellow('•') + ' the app is stopped, so nothing runs');
}
function answer(ctx: Ctx, c: Cron, what: string): void {
  say(ctx, c, what);
  if (ctx.output !== 'table') render(c, ctx.output);
}

const APP = { id: { type: 'positional', required: true, description: 'App id' } } as const;
const JOB = { job: { type: 'positional', required: true, description: 'Its name or id, from `pt app cron ls`' } } as const;
const SET_ARGS = {
  schedule: { type: 'string', description: 'When, as five cron fields in quotes: "30 3 * * *" is 03:30 every day. Or @hourly, @daily, @weekly, @monthly, @yearly' },
  cmd: { type: 'string', description: 'What to run, with sh -c, e.g. "node clean.js"' },
  timezone: { type: 'string', description: 'The time zone of the schedule, e.g. Europe/Paris (default UTC)' },
  timeout: { type: 'string', description: 'Stop it after this many seconds, 10 to 3600 (default 300)' },
} as const;
function fieldsOf(args: Record<string, any>): Partial<CronSpec> {
  const s = args.timeout === undefined ? undefined : Number(args.timeout);
  if (s !== undefined && !(Number.isInteger(s) && s >= 10 && s <= 3600)) throw new CliError('--timeout is a whole number of seconds from 10 to 3600');
  return Object.fromEntries(Object.entries({
    schedule: args.schedule, timezone: args.timezone, timeout_s: s, command: args.cmd === undefined ? undefined : ['sh', '-c', args.cmd],
  }).filter(([, v]) => v !== undefined));
}

const list = defineCommand({
  meta: { name: 'ls', description: 'List the app\'s cron jobs: when each is next due, and how its last run ended.' },
  args: { ...GLOBAL_ARGS, ...APP },
  run: handler(async (ctx, args) => {
    const all = await cronsOf(ctx, args.id);
    if (ctx.output === 'table' && !all.length) return note(ctx, 'this app has no cron jobs');
    render(all, ctx.output, COLS);
  }),
});
const add = defineCommand({
  meta: { name: 'add', description: 'Run a command on a schedule, each time in a VM of its own made from the live release, also while the app sleeps. One run at a time.' },
  args: { ...GLOBAL_ARGS, ...APP, name: { type: 'positional', required: true, description: 'A name for it, e.g. nightly' }, ...SET_ARGS, off: { type: 'boolean', description: 'Make it turned off' } },
  run: handler(async (ctx, args) => {
    if (args.schedule === undefined || args.cmd === undefined) throw new CliError('--schedule and --cmd are needed', `e.g. pt app cron add ${args.id} ${args.name} --schedule "30 3 * * *" --cmd "node clean.js"`);
    answer(ctx, await ctx.client.post(`/v1/apps/${args.id}/crons`, { name: args.name, ...fieldsOf(args), ...(args.off ? { enabled: false } : {}) }).catch(orNoCrons), 'added');
  }),
});
const set = defineCommand({
  meta: { name: 'set', description: 'Change a cron job, or turn it on or off.' },
  args: { ...GLOBAL_ARGS, ...APP, ...JOB, ...SET_ARGS, name: { type: 'string', description: 'Another name for it' }, on: { type: 'boolean', description: 'Turn it on' }, off: { type: 'boolean', description: 'Turn it off' } },
  run: handler(async (ctx, args) => {
    if (args.on && args.off) throw new CliError('--on and --off: give one');
    const edit = { ...(args.name === undefined ? {} : { name: args.name }), ...fieldsOf(args), ...(args.on || args.off ? { enabled: !!args.on } : {}) };
    if (!Object.keys(edit).length) throw new CliError('nothing to change', 'give --schedule, --cmd, --timezone, --timeout, --name, --on or --off');
    const { path } = await cronOf(ctx, args.id, args.job);
    answer(ctx, await ctx.client.patch(path, edit), 'changed');
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a cron job and its runs. One that is under way is ended.' },
  args: { ...GLOBAL_ARGS, ...APP, ...JOB },
  run: handler(async (ctx, args) => {
    const { cron, path } = await cronOf(ctx, args.id, args.job);
    await ctx.client.del(path);
    note(ctx, paint.green('✓') + ` deleted ${cron.name}`);
  }),
});

/** What a run printed, and how it ended when that was not well. */
function sayRun(ctx: Ctx, r: Run): void {
  if (ctx.output !== 'table') render(r, ctx.output);
  else if (r.output) process.stdout.write(r.output);
  if (r.status !== 'succeeded' && r.status !== 'running') process.stderr.write(`${paint.red('✗')} ${r.status.replace('_', ' ')}${r.exit_code ? `, exit code ${r.exit_code}` : ''}${r.error ? `: ${termLines(r.error)}` : ''}\n`);
}
const run = defineCommand({
  meta: { name: 'run', description: 'Run a cron job now, whatever its schedule says.' },
  args: { ...GLOBAL_ARGS, ...APP, ...JOB, wait: { type: 'boolean', description: 'Wait for it to end and print what it printed; fail if it did' } },
  run: handler(async (ctx, args) => {
    const { cron, path } = await cronOf(ctx, args.id, args.job);
    let r: Run = await ctx.client.post(`${path}/run`, {});
    note(ctx, paint.green('✓') + ` ${cron.name} is running (${r.id})`);
    if (!args.wait) {
      note(ctx, paint.dim(`  how it goes: pt app cron logs ${args.id} ${cron.name}`));
      if (ctx.output !== 'table') render(r, ctx.output);
      return;
    }
    while (r.status === 'running') {
      await new Promise((ok) => setTimeout(ok, 1000));
      r = await ctx.client.get(`${path}/runs/${r.id}`);
    }
    sayRun(ctx, r);
    if (r.status !== 'succeeded') process.exitCode = r.status === 'timed_out' ? 124 : r.exit_code || 1;
  }),
});
const runs = defineCommand({
  meta: { name: 'runs', description: 'List the last runs of a cron job: 50 at most, for 30 days.' },
  args: { ...GLOBAL_ARGS, ...APP, ...JOB },
  run: handler(async (ctx, args) => {
    const { cron, path } = await cronOf(ctx, args.id, args.job), all: Run[] = (await ctx.client.get(`${path}/runs`)).runs;
    if (ctx.output === 'table' && !all.length) return note(ctx, `${cron.name} has not run yet`);
    render(all, ctx.output, RUN_COLS);
  }),
});
const logs = defineCommand({
  meta: { name: 'logs', description: 'Show the end of what a run printed (16 KiB at most): the last one, or --run.' },
  args: { ...GLOBAL_ARGS, ...APP, ...JOB, run: { type: 'string', description: 'A run, from `pt app cron runs`' } },
  run: handler(async (ctx, args) => {
    const { cron, path } = await cronOf(ctx, args.id, args.job), all: Run[] = (await ctx.client.get(`${path}/runs`)).runs;
    // One that was skipped or missed never ran, so it has nothing to show unless it is asked for.
    const one = args.run === undefined ? all.find((r) => r.status !== 'skipped' && r.status !== 'missed') : all.find((r) => r.id === args.run);
    if (!one) throw new CliError(args.run === undefined ? `${cron.name} has not run yet` : 'this cron job has no such run', `see pt app cron runs ${args.id} ${cron.name}`);
    const r: Run = await ctx.client.get(`${path}/runs/${one.id}`);
    if (r.status === 'running') note(ctx, 'it is still running; what it prints is here once it ends');
    sayRun(ctx, r);
  }),
});

export const cron = defineCommand({
  meta: { name: 'cron', description: 'Run commands of the app on a schedule.' },
  subCommands: { ls: list, list, add, set, run, runs, logs, rm, delete: rm },
});

// ── platinum.toml ─────────────────────────────────────────────────────────

/** Refuses a server that has no cron jobs, before anything is deployed to it. */
export async function mustHaveCrons(ctx: Ctx, app: string | undefined): Promise<void> {
  // One that is not there is answered as such by a server that has them.
  await cronsOf(ctx, app ?? 'app_none').catch((e) => { if (app || e instanceof CliError) throw e; });
}

/** Make the jobs that the file has and the app has not, and change those that differ. One that only the app has stays: it can have been made by hand. */
export async function setCrons(ctx: Ctx, app: string, specs: CronSpec[]): Promise<void> {
  const there = await cronsOf(ctx, app);
  for (const spec of specs) {
    const now = there.find((c) => c.name === spec.name);
    const edit = now && Object.fromEntries(Object.entries(spec).filter(([k, v]) => JSON.stringify(now[k as keyof Cron]) !== JSON.stringify(v)));
    if (edit && !Object.keys(edit).length) continue;
    try { say(ctx, now ? await ctx.client.patch(`/v1/apps/${app}/crons/${now.id}`, edit) : await ctx.client.post(`/v1/apps/${app}/crons`, spec), `cron job ${now ? 'changed' : 'added'}:`); }
    catch (e: any) { throw new CliError(`the deploy is under way, but the cron job ${spec.name} was not set: ${e?.message ?? e}`, 'correct it in platinum.toml and deploy again, or use pt app cron'); }
  }
  const others = there.filter((c) => !specs.some((s) => s.name === c.name)).map((c) => c.name);
  if (others.length) note(ctx, paint.yellow('•') + ` not in platinum.toml, and left as ${others.length > 1 ? 'they are' : 'it is'}: ${others.join(', ')} (pt app cron rm ${app} NAME)`);
}
