// `pt runner ssh <job>`: a shell in the micro-VM running (or held after) a
// GitHub Actions job on Platinum Runners.
//
// A runner VM is an ordinary sandbox of the org, so this is `pt sandbox ssh`
// with one lookup in front: the job id (or GitHub job URL) becomes the VM's
// sandbox through the org's runner VMs (GET /v1/runners/vms), then the API
// decides whether a shell may open (GET /v1/runners/vms/:sandboxId/shell,
// runners/debugShell.ts: org owner or admin, sandboxes:write, VM running) and
// says which region's API serves its terminal. The attach is the sandbox
// terminal itself.
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler } from '../util';
import { paint, termSafe } from '../output';
import { CliError, type Ctx } from '../context';
import { openTerminal } from './sandbox';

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

export type RunnerVm = { sandbox_id: string | null; job_id: number | string | null; state: string; repo: string; label: string };

/** The VM that took job `jobId`: the API lists live VMs first, newest first, so the first match is the one to use. */
export function vmForJob(vms: RunnerVm[], jobId: number): RunnerVm | null {
  return vms.find((v) => v.sandbox_id && v.job_id !== null && Number(v.job_id) === jobId) ?? null;
}

type ShellTarget = {
  sandbox_id: string; api_url: string; repo: string; label: string; job_id: number | null;
  state: string; hold_until: string | null;
};

async function runnerSsh(ctx: Ctx, ref: string) {
  const jobId = parseJobRef(ref);
  if (jobId === null) throw new CliError(`not a job id or job URL: ${termSafe(ref)}`, 'pass the number after /job/ in the GitHub job URL, or the whole URL');

  const { vms } = await ctx.client.get('/v1/runners/vms') as { vms: RunnerVm[] };
  const vm = vmForJob(vms ?? [], jobId);
  if (!vm) {
    throw new CliError(
      `no runner VM has taken job ${jobId} in this org`,
      'a queued job has no VM yet; a finished job\'s VM is reaped at once unless the repository sets debug_hold_minutes and the job failed',
    );
  }
  const t = await ctx.client.get(`/v1/runners/vms/${encodeURIComponent(vm.sandbox_id!)}/shell`) as ShellTarget;
  const hold = t.hold_until ? `, held until ${new Date(t.hold_until).toLocaleTimeString()}` : '';
  process.stderr.write(paint.dim(`${termSafe(t.repo)} · ${termSafe(t.label)} · job ${jobId}${hold} · sandbox ${t.sandbox_id} · exit or Ctrl-D to leave`) + '\n');
  await openTerminal(ctx, t.sandbox_id, { api_url: t.api_url });
}

const ssh = defineCommand({
  meta: { name: 'ssh', description: 'Open a shell in the VM running a GitHub Actions job (job id or job URL).' },
  args: { ...GLOBAL_ARGS, job: { type: 'positional', required: true, description: 'GitHub job id, or a job URL (…/actions/runs/<run>/job/<job>)' } },
  run: handler(async (ctx, args) => runnerSsh(ctx, String(args.job))),
});

export const runnerCommand = defineCommand({
  meta: { name: 'runner', description: 'Platinum Runners: GitHub Actions jobs on Platinum micro-VMs.' },
  subCommands: { ssh },
});
