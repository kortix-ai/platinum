// `pt runner runs` and `pt runner logs`: what the organization's GitHub Actions
// jobs on Platinum Runners did (GET /v1/runners/runs, /runs/:id, /jobs/:id/logs).
//
// One run is `runs <run>`, not `run <run>`: `pt runner run` runs a command in a VM.
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { paint, render, termSafe, type Column } from '../output';
import { CliError } from '../context';
import { repeated } from './volume';

/** A GitHub job id from a plain id, a GitHub job URL (…/actions/runs/<run>/job/<job>) or a URL with ?job=<id>. */
export function parseJobRef(arg: string): number | null {
  const s = arg.trim();
  if (/^\d+$/.test(s)) return Number(s);
  const gh = /\/actions\/runs\/\d+\/job\/(\d+)(?:[/?#]|$)/.exec(s);
  if (gh) return Number(gh[1]);
  try {
    const q = new URL(s).searchParams.get('job');
    if (q && /^\d+$/.test(q)) return Number(q);
  } catch { /* not a URL */ }
  return null;
}

/** A GitHub run id from a plain id, or from the URL of a run or of one of its jobs. */
export function parseRunRef(arg: string): number | null {
  const s = arg.trim();
  if (/^\d+$/.test(s)) return Number(s);
  const m = /\/runs\/(\d+)(?:[/?#]|$)/.exec(s);
  return m ? Number(m[1]) : null;
}

/** parseJobRef for a command that needs a job: anything else is refused before a request. */
export function jobIdArg(v: unknown): number {
  const id = parseJobRef(String(v));
  if (id === null || !Number.isSafeInteger(id) || id < 1) {
    throw new CliError(`${termSafe(v)} is not a GitHub job id or job URL (…/actions/runs/<run>/job/<job>)`, '`pt runner runs <run>` lists the jobs of a run');
  }
  return id;
}

/** 850 ms, 42s, 2m12s, 1h05m. */
export function duration(ms: unknown): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '-';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = Math.round(ms / 1000), two = (n: number) => String(n).padStart(2, '0');
  if (s < 60) return `${s}s`;
  return s < 3600 ? `${Math.floor(s / 60)}m${two(s % 60)}s` : `${Math.floor(s / 3600)}h${two(Math.floor((s % 3600) / 60))}m`;
}
export const when = (iso: unknown) => (typeof iso === 'string' ? iso.replace('T', ' ').slice(0, 19) : '-');
const cut = (s: unknown) => (typeof s === 'string' && s.length > 60 ? `${s.slice(0, 59)}…` : s);

// The API's own values (runners/history.ts STATES, RANGES). It ignores one it does not know, so a typo would list everything.
const STATES = ['ok', 'fail', 'cancelled', 'running', 'queued'];
const RANGES = ['1h', '2h', '4h', '12h', '1d', '2d', '7d'];
const FILTERS = ['repo', 'branch', 'workflow', 'label', 'status'] as const;

const stateColor = (r: any) => ({ ok: paint.green, fail: paint.red, running: paint.cyan, queued: paint.yellow } as Record<string, (s: string) => string>)[r.state];
const STATE: Column = { key: 'state', color: stateColor };
const jobName = (r: any) => [r.workflow, r.name].filter(Boolean).join(' › ');
const NOTE: Column = { key: 'note', get: (r) => r.waiting ?? (r.failed_job ? `failed: ${r.failed_job}` : null) };
const CREATED: Column = { key: 'created', header: 'created (utc)', get: (r) => when(r.created_at) };

const RUN_COLUMNS: Column[] = [
  { key: 'run', get: (r) => r.id }, STATE, { key: 'workflow' }, { key: 'repo' }, { key: 'branch' }, { key: 'title', get: (r) => cut(r.title) },
  { key: 'duration', get: (r) => duration(r.duration_ms) }, CREATED, NOTE,
];
const JOB_COLUMNS: Column[] = [
  { key: 'job', get: (r) => r.id }, STATE, { key: 'name', get: jobName }, { key: 'repo' }, { key: 'branch' }, { key: 'label' },
  { key: 'queue', get: (r) => duration(r.queue_ms) }, { key: 'duration', get: (r) => duration(r.duration_ms) }, CREATED, NOTE,
];
/** A run's jobs: the run itself is printed above them. */
const RUN_JOB_COLUMNS: Column[] = [
  { key: 'job', get: (r) => r.id }, STATE, { key: 'name' }, { key: 'machine' },
  { key: 'queue', get: (r) => duration(r.queue_ms) }, { key: 'duration', get: (r) => duration(r.duration_ms) }, NOTE,
];

/** The query of `pt runner runs`. Exported for tests. */
export function runsQuery(args: Record<string, unknown>): Record<string, string> {
  const q: Record<string, string> = {};
  for (const k of FILTERS) {
    if (args[k] === undefined) continue;
    const values = repeated(args[k]).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
    if (!values.length) throw new CliError(`--${k} needs a value`);
    const wrong = k === 'status' && values.find((v) => !STATES.includes(v));
    if (wrong) throw new CliError(`--status ${termSafe(wrong)}: expected ${STATES.join(', ')}`);
    q[k] = values.join(',');
  }
  if (args.range !== undefined) {
    if (!RANGES.includes(String(args.range))) throw new CliError(`--range must be one of ${RANGES.join(', ')}`);
    q.range = String(args.range);
  }
  if (args.limit !== undefined) {
    const n = Number(args.limit);
    if (!Number.isInteger(n) || n < 1 || n > 200) throw new CliError('--limit must be 1 to 200');
    q.limit = String(n);
  }
  if (args.search) q.q = String(args.search);
  if (args.cursor) q.cursor = String(args.cursor);
  if (args.jobs) q.view = 'jobs';
  return q;
}

const EMPTY: Record<string, string> = {
  never: 'no job has run on Platinum Runners in this organization yet',
  filters: 'nothing matches these filters',
  range: 'nothing in this time range; --range 7d looks further back',
};

export const runs = defineCommand({
  meta: { name: 'runs', description: 'List the GitHub Actions runs that used Platinum Runners, or show one run and its jobs.' },
  args: {
    ...GLOBAL_ARGS,
    run: { type: 'positional', required: false, description: 'GitHub run id, or the URL of a run or of one of its jobs. Without it: the list' },
    status: { type: 'string', repeatable: true, description: `${STATES.join(' | ')}. Repeatable` },
    repo: { type: 'string', repeatable: true, description: 'Repository, owner/name. Repeatable' },
    branch: { type: 'string', repeatable: true, description: 'Branch. Repeatable' },
    workflow: { type: 'string', repeatable: true, description: 'Workflow name. Repeatable' },
    label: { type: 'string', repeatable: true, description: 'Runner label, e.g. platinum-4vcpu-ubuntu-2404. Repeatable' },
    search: { type: 'string', description: 'Text in a workflow, job, title, branch, actor or repository; #123 for a pull request; or the start of a commit SHA' },
    range: { type: 'string', description: `How far back: ${RANGES.join(' | ')} (default 1d)` },
    jobs: { type: 'boolean', description: 'List single jobs instead of workflow runs' },
    limit: { type: 'string', description: 'Rows, 1 to 200 (default 50)' },
    cursor: { type: 'string', description: 'The next page, as the last one gave it' },
  },
  run: handler(async (ctx, args) => {
    const query = runsQuery(args);
    if (args.run !== undefined) {
      const id = parseRunRef(String(args.run));
      if (id === null || !Number.isSafeInteger(id) || id < 1) throw new CliError(`${termSafe(args.run)} is not a GitHub run id or run URL (…/actions/runs/<run>)`);
      if (Object.keys(query).length) throw new CliError('the filters are for the list: leave them out with a run id');
      const d = await ctx.client.get(`/v1/runners/runs/${id}`);
      if (ctx.output !== 'table') return render(d, ctx.output);
      const r = d.run;
      const head = [d.repo, `${d.workflow ?? '-'}${r?.run_number ? ` #${r.run_number}` : ''}`, d.branch, String(d.sha ?? '').slice(0, 7), r?.title, r?.actor].filter(Boolean).map(termSafe);
      // The state is one of ours; a run known only by its jobs has none.
      if (r) head.push((stateColor(r) ?? String)(termSafe(r.state)), duration(r.duration_ms));
      process.stdout.write(`${head.join(' · ')}\n${d.html_url ? `${paint.dim(termSafe(d.html_url))}\n` : ''}\n`);
      return render(d.jobs, 'table', RUN_JOB_COLUMNS);
    }
    const r = await ctx.client.get('/v1/runners/runs', query);
    if (ctx.output !== 'table') return render(r, ctx.output);
    render(r.rows, 'table', r.view === 'jobs' ? JOB_COLUMNS : RUN_COLUMNS);
    if (r.empty) note(ctx, paint.dim(EMPTY[r.empty] ?? termSafe(r.empty)));
    if (r.next) note(ctx, paint.dim(`more: the same command with --cursor ${termSafe(r.next)}`));
  }),
});

/** A log line as text: no byte order mark or escape sequence. A job's output is anyone's text, so what is left is
 *  made terminal-safe; a tab stays. */
export function logLine(line: string): string {
  const plain = line.replace(/^\uFEFF/, '').replace(/\r$/, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  return plain.split('\t').map(termSafe).join('\t');
}

export const logs = defineCommand({
  meta: { name: 'logs', description: "Print a finished GitHub Actions job's log." },
  args: {
    ...GLOBAL_ARGS,
    job: { type: 'positional', required: true, description: 'GitHub job id, or a job URL (…/actions/runs/<run>/job/<job>)' },
    grep: { type: 'string', description: 'Only the lines that match this regular expression; exits 1 when none does' },
    'ignore-case': { type: 'boolean', alias: 'i', description: 'With --grep: upper and lower case are the same' },
  },
  run: handler(async (ctx, args) => {
    const id = jobIdArg(args.job);
    let match: RegExp | undefined;
    if (args.grep !== undefined) {
      if (!args.grep) throw new CliError('--grep needs a pattern');
      try { match = new RegExp(String(args.grep), args['ignore-case'] ? 'i' : ''); } catch (e) { throw new CliError(`--grep: ${(e as Error).message}`); }
    }
    const log = await ctx.client.get(`/v1/runners/jobs/${id}/logs`);
    let lines = String(log.text ?? '').split('\n');
    if (lines.at(-1) === '') lines.pop();
    if (match) lines = lines.filter((l) => match.test(logLine(l)));
    if (log.truncated) process.stderr.write(paint.yellow('! ') + `this log is longer than the API returns: only its first ${(log.bytes / 1024 ** 2).toFixed(0)} MiB ${match ? 'were searched' : 'are here'}. All of it: ${termSafe(log.html_url ?? 'on GitHub')}\n`);
    if (match && !lines.length) throw new CliError(`no line of job ${id}'s log matches`);
    if (ctx.output !== 'table') return render(match ? { ...log, text: lines.map((l) => `${l}\n`).join('') } : log, ctx.output);
    if (lines.length) process.stdout.write(lines.map(logLine).join('\n') + '\n');
  }),
});
