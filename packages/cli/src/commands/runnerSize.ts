// `pt runner resources` and `pt runner rightsize`: the CPU and memory jobs used, and the machine they should ask for
// (GET /v1/runners/jobs/:id/resources, /v1/runners/rightsize; the advice is the API's, runners/rightsize.ts).
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
import { paint, render, termSafe, type Column } from '../output';
import { checkRef, jobRef, wholeNumber } from './runnerRef';
import { duration, warn } from './runnerRuns';

const GiB = 1024 ** 3;
const gib = (n: unknown) => (typeof n === 'number' ? `${(n / GiB).toFixed(1)} GiB` : '-');
// The API answers this many jobs at most (runners/rightsize.ts), those that ran last, and does not say when it left some out.
const MAX_GROUPS = 200;
const cpu = (n: unknown) => (typeof n === 'number' ? n.toFixed(1) : '-');
/** What a month would cost more (+) or less (-) at the suggested size. */
const monthly = (n: unknown) => (typeof n === 'number' ? `${n < 0 ? '-' : '+'}$${Math.abs(n).toFixed(2)}` : '-');

export const resources = defineCommand({
  meta: { name: 'resources', description: "Show the CPU and memory a GitHub Actions job used, and whether its machine fits." },
  args: { ...GLOBAL_ARGS, job: { type: 'positional', required: true, description: 'GitHub job id, or a github.com job URL (…/actions/runs/<run>/job/<job>)' } },
  run: handler(async (ctx, args) => {
    const ref = jobRef(args.job, ctx.webUrl);
    const r = await ctx.client.get(`/v1/runners/jobs/${ref.job}/resources`);
    checkRef(ref, r.job);
    if (ctx.output !== 'table') return render(r, ctx.output);
    const { job, vm, points, hint } = r;
    const took = job.started_at && job.completed_at ? duration(Date.parse(job.completed_at) - Date.parse(job.started_at)) : null;
    const disk = Math.max(...points.map((p: any) => p.disk ?? -1));
    render({
      job: [job.workflow, job.name].filter(Boolean).join(' › '), repo: job.repo, label: job.label, result: job.conclusion ?? job.status, duration: took,
      ...(vm && points.length ? {
        'peak cpu': `${cpu(vm.peak_cpu)} of ${vm.guest_vcpu} vCPU`,
        'peak memory': `${gib(vm.peak_mem_bytes)} of ${gib(vm.ram_bytes)}`,
        ...(disk >= 0 ? { 'peak disk': gib(disk) } : {}),
        samples: `${points.length}, one every ${duration(vm.sample_ms)}`,
      } : {}),
      advice: hint.message,
    }, 'table');
    if (!points.length) note(ctx, paint.dim('no samples: the job was too short to be measured, has not started, or ran more than 14 days ago'));
  }),
});

const COLUMNS: Column[] = [
  { key: 'job', get: (r) => [r.workflow, r.name].filter(Boolean).join(' › ') }, { key: 'repo' }, { key: 'label' }, { key: 'runs' },
  { key: 'cpu', header: 'peak cpu', get: (r) => `${cpu(r.peak_cpu)}/${r.hint.guest_vcpu}` },
  { key: 'mem', header: 'peak memory', get: (r) => `${gib(r.peak_mem_bytes)}/${gib(r.hint.ram_bytes)}` },
  { key: 'advice', get: (r) => r.hint.suggest ?? ({ ok: 'fits', unknown: 'too few samples' } as Record<string, string>)[r.hint.kind] ?? r.hint.kind,
    color: (r) => ({ downsize: paint.green, upsize: paint.yellow } as Record<string, (s: string) => string>)[r.hint.kind] },
  { key: 'monthly', header: 'a month', get: (r) => monthly(r.monthly_usd) },
];

export const rightsize = defineCommand({
  meta: { name: 'rightsize', description: 'Compare what each job used with its machine, and suggest a size.' },
  args: { ...GLOBAL_ARGS, days: { type: 'string', description: 'Days of runs to judge, 1 to 14 (default 14)' } },
  run: handler(async (ctx, args) => {
    // The API brings a wrong number into range without a word.
    const days = args.days === undefined ? undefined : wholeNumber('--days', args.days, 1, 14);
    const r = await ctx.client.get('/v1/runners/rightsize', { days });
    if (r.groups.length >= MAX_GROUPS) warn(`the API returns the ${MAX_GROUPS} jobs that ran last: this list may be incomplete, and bigger savings may be missing from it`);
    if (ctx.output !== 'table') return render(r, ctx.output);
    // The largest saving first; what has no price last.
    const groups = [...r.groups].sort((a: any, b: any) => (a.monthly_usd ?? Infinity) - (b.monthly_usd ?? Infinity) || 0);
    render(groups, 'table', COLUMNS);
    if (!groups.length) note(ctx, paint.dim(`no job was measured in the last ${termSafe(r.days)} days`));
  }),
});
