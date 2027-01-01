// `pt runner usage` and `pt runner repos`: the minutes and cost of the GitHub Actions jobs, and the repositories whose
// jobs run here (GET /v1/runners/usage, /v1/runners/repos; POST /repos/sync; PATCH /repos/:owner/:repo).
import { defineCommand } from 'citty';
import { confirm, GLOBAL_ARGS, handler, note } from '../util';
import { paint, render, termSafe, type Column } from '../output';
import { CliError, type Ctx } from '../context';
import { when } from './runnerRuns';

const RANGES = ['1d', '7d', '30d'];
const BY = ['repo', 'label', 'workflow'];
const usd = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`;

export const usage = defineCommand({
  meta: { name: 'usage', description: "Show the finished GitHub Actions jobs' minutes and cost, beside the same minutes on GitHub-hosted runners." },
  args: {
    ...GLOBAL_ARGS,
    range: { type: 'string', description: `${RANGES.join(' | ')}, up to now (default 7d)` },
    period: { type: 'string', description: 'A calendar month (UTC) instead: YYYY-MM' },
    by: { type: 'string', description: `A row for each ${BY.join(' | ')} (default repo)` },
  },
  run: handler(async (ctx, args) => {
    if (args.range !== undefined && args.period !== undefined) throw new CliError('pass --range or --period, not both');
    if (args.range !== undefined && !RANGES.includes(String(args.range))) throw new CliError(`--range must be one of ${RANGES.join(', ')}`);
    if (args.period !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(args.period))) throw new CliError('--period must be a month as YYYY-MM');
    if (args.period !== undefined && String(args.period) > new Date().toISOString().slice(0, 7)) throw new CliError('--period must be this month (UTC) or an earlier one');
    const by = String(args.by ?? 'repo');
    if (!BY.includes(by)) throw new CliError(`--by must be one of ${BY.join(', ')}`);
    const r = await ctx.client.get('/v1/runners/usage', { range: args.range, period: args.period });
    if (ctx.output !== 'table') return render(r, ctx.output);
    render([...r[`by_${by}`], { [by]: 'total', ...r.total }], 'table', [
      { key: by }, { key: 'jobs' }, { key: 'minutes', get: (x) => x.minutes.toFixed(1) }, { key: 'cost', get: (x) => usd(x.cost_usd) },
      { key: 'hosted', header: 'github-hosted', get: (x) => usd(x.hosted_usd) }, { key: 'saved', get: (x) => usd(x.saved_usd) },
    ]);
    note(ctx, paint.dim(`${when(r.start)} to ${when(r.end)} UTC. Job minutes only: a runner is also billed while it boots and waits for its job`));
  }),
});

const REPO_COLUMNS: Column[] = [
  { key: 'repo', get: (r) => r.full_name }, { key: 'enabled', get: (r) => (r.enabled ? 'yes' : 'no'), color: (r) => (r.enabled ? paint.green : paint.dim) },
  { key: 'jobs', header: 'jobs (7d)', get: (r) => r.jobs_7d }, { key: 'last', header: 'last job (utc)', get: (r) => when(r.last_job_at) },
  { key: 'sticky', header: 'sticky disk', get: (r) => (r.sticky_disk ? 'yes' : 'no') },
  { key: 'hold', header: 'keep failed vm', get: (r) => (r.debug_hold_minutes ? `${r.debug_hold_minutes} min` : 'no') },
  // Still listed for its history, but GitHub no longer lets the app see it.
  { key: 'access', get: (r) => (r.installation_id === null ? 'not granted' : 'granted') },
];

const reposLs = defineCommand({
  meta: { name: 'ls', description: 'List the repositories the GitHub app can see, those turned on first.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const r = await ctx.client.get('/v1/runners/repos');
    render(ctx.output === 'table' ? r.repos : r, ctx.output, REPO_COLUMNS);
  }),
});

const reposSync = defineCommand({
  meta: { name: 'sync', description: 'Read the repositories from GitHub again and apply the changes (owner or admin): a newly granted one is turned on, and one no longer granted is turned off.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const r = await ctx.client.post('/v1/runners/repos/sync');
    render(ctx.output === 'table' ? r.repos : r, ctx.output, REPO_COLUMNS);
    // The other installations were read; these were left as they were.
    if (r.errors.length) throw new CliError(r.errors.map((e: any) => `GitHub installation ${e.installation_id} was not read: ${termSafe(e.error)}`).join('\n  '));
  }),
});

/** `owner/name` as the two path segments of the API's route. */
export function repoPath(v: unknown): string {
  const parts = String(v).split('/');
  if (parts.length !== 2 || parts.some((p) => !/^[\w.-]+$/.test(p) || p === '.' || p === '..')) throw new CliError(`${termSafe(v)}: expected a repository as owner/name`);
  return parts.join('/');
}

const REPO = { repo: { type: 'positional', required: true, description: 'Repository, owner/name' } } as const;
async function turn(ctx: Ctx, repo: string, enabled: boolean): Promise<void> {
  const r = await ctx.client.patch(`/v1/runners/repos/${repo}`, { enabled });
  if (ctx.output !== 'table') return render(r, ctx.output);
  note(ctx, `${paint.green('✓')} ${termSafe(r.full_name)} ${r.enabled ? 'enabled' : 'disabled'}`);
}

const reposEnable = defineCommand({
  meta: { name: 'enable', description: "Start runners for a repository's jobs that ask for a Platinum label (owner or admin)." },
  args: { ...GLOBAL_ARGS, ...REPO },
  run: handler((ctx, args) => turn(ctx, repoPath(args.repo), true)),
});

const reposDisable = defineCommand({
  meta: { name: 'disable', description: "Start no new runners for a repository's jobs (owner or admin). Running jobs continue, and the organization's other runners may still take its jobs." },
  args: { ...GLOBAL_ARGS, ...REPO, yes: { type: 'boolean', alias: 'y', description: 'Do not ask first' } },
  run: handler(async (ctx, args) => {
    const repo = repoPath(args.repo);
    if (!args.yes) {
      if (ctx.noInput || !process.stdin.isTTY) throw new CliError('turning a repository off asks first; pass --yes to confirm without a terminal', 'nothing was changed');
      process.stderr.write("No new runners are started for this repository. Running jobs continue, and runners of the organization's other repositories may still take its jobs.\n");
      if (!(await confirm(`Turn ${repo} off?`))) throw new CliError('cancelled; nothing was changed');
    }
    await turn(ctx, repo, false);
  }),
});

export const repos = defineCommand({
  meta: { name: 'repos', description: 'The GitHub repositories whose jobs run on Platinum Runners.' },
  subCommands: { ls: reposLs, list: reposLs, sync: reposSync, enable: reposEnable, disable: reposDisable },
});
