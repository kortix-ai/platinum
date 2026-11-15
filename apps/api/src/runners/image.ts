// Runners: every fact about the runner image a VM boots, in one place: the
// global template each OS image runs from, how the sandbox is made, and how
// the runner's just-in-time config reaches it. A rig finding that changes any
// of these is a change to this file only.
//
// The image carries /opt/ci/run-job.sh: started as a managed process, it reads
// the JIT config on its stdin (never argv or env: the config is a credential),
// registers the runner, takes exactly one job and exits.

import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { templates } from '../db/schema';
import type { Label } from './labels';

/** The global template each x64 OS image runs from (runner 2.337.0, Node 22.23.3). An image not here, or not built, cannot run. */
export const RUNNER_TEMPLATES: Readonly<Record<string, string>> = {
  '2404': 'platinum-runner-2404-2.337.0-22.23.3',
  '2204': 'platinum-runner-2204-2.337.0-22.23.3',
};

/** The script that runs one job. */
export const RUN_JOB = '/opt/ci/run-job.sh';

/** Where the runner works: the depth GitHub's own runners use, which actions/cache's workspace-relative paths depend on. */
export const WORK_FOLDER = '/home/runner/work';

/** Every runner VM carries this metadata key with its runner's name: how a sandbox is matched to its row. */
export const RUNNER_NAME_KEY = 'runner_name';

/**
 * The sandbox create body for one runner of `label`. The controller owns the
 * lifecycle: no auto-stop or archive, no recovery backups (the VM is thrown
 * away after its job), no wake on a preview request. The one-day delete is a
 * backstop for a controller that is gone for good.
 */
export function sandboxSpec(templateId: string, l: Label, runnerName: string, repo: string) {
  return {
    template: templateId,
    cpu: l.size.vcpu, ram_mb: l.size.ramMb, disk_gb: l.size.diskGb,
    metadata: { [RUNNER_NAME_KEY]: runnerName, runner_repo: repo, runner_label: l.label },
    auto_stop_minutes: 0, auto_archive_days: 0, auto_delete_days: 1,
    backup_interval_min: 0, auto_resume: false,
  };
}

/** The managed process that runs the job, and what its stdin gets: the JIT config, then EOF. */
export const runJobProcess = { cmd: [RUN_JOB] };
export const jitStdin = (encodedJitConfig: string) => ({ data: encodedJitConfig + '\n', close: true });

/** The ready global template id per image key. */
export async function readyRunnerTemplates(): Promise<Map<string, string>> {
  const names = Object.values(RUNNER_TEMPLATES);
  const rows = await db.select({ id: templates.id, name: templates.name }).from(templates)
    .where(and(isNull(templates.orgId), inArray(templates.name, names), eq(templates.state, 'ready')));
  const byName = new Map(rows.map((r) => [r.name, r.id]));
  const out = new Map<string, string>();
  for (const [image, name] of Object.entries(RUNNER_TEMPLATES)) {
    const id = byName.get(name);
    if (id) out.set(image, id);
  }
  return out;
}
