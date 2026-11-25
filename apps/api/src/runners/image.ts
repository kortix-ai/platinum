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
import { K, cfgString, orgMayUsePool } from '../config';
import { normalizePool } from '../hostPools';
import { RUN_JOB, runnerTemplateName } from './images/recipe';
import { IMAGES, type Label } from './labels';
import { poolDenyCidrs } from './blocklist';

/** The sandbox layer's cap on one deny_out list (api/network.ts MAX_LIST). */
export const DENY_OUT_MAX = 64;

/** The global template each x64 OS image runs from (images/recipe.ts names it; apps/api/scripts/runner-images.ts builds it). An image not here, or not built, cannot run. */
export const RUNNER_TEMPLATES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(IMAGES).filter(([, i]) => i.arch === 'x64').map(([image]) => [image, runnerTemplateName(image)]),
);

/** The script that runs one job: the image recipe puts it there. */
export { RUN_JOB };

/** Where the runner works: the depth GitHub's own runners use, which actions/cache's workspace-relative paths depend on. */
export const WORK_FOLDER = '/home/runner/work';

/** Every runner VM carries this metadata key with its runner's name: how a sandbox is matched to its row. */
export const RUNNER_NAME_KEY = 'runner_name';

/**
 * The sandbox create body for one runner of `label`. The controller owns the
 * lifecycle: no auto-stop or archive, no recovery backups (the VM is thrown
 * away after its job), no wake on a preview request. The one-day delete is a
 * backstop for a controller that is gone for good. `pool` (runnerPool) is
 * asked for first, the general fleet taking the VM when it has no room.
 * `volumes` mounts the VM's sticky disk lease (runners/sticky.ts), optional.
 */
export function sandboxSpec(templateId: string, l: Label, runnerName: string, repo: string, pool: string | null = null,
  volumes: Record<string, { volume: string; required: false }> | null = null) {
  return {
    template: templateId,
    cpu: l.size.vcpu, ram_mb: l.size.ramMb, disk_gb: l.size.diskGb,
    metadata: { [RUNNER_NAME_KEY]: runnerName, runner_repo: repo, runner_label: l.label },
    auto_stop_minutes: 0, auto_archive_days: 0, auto_delete_days: 1,
    backup_interval_min: 0, auto_resume: false,
    ...(pool ? { pool, pool_fallback: 'any' as const } : {}),
    ...(volumes ? { volumes } : {}),
    ...runnerNetwork(),
  };
}

/**
 * The runner VM's egress policy: the mining pools' resolved addresses
 * (blocklist.ts poolDenyCidrs) denied, everything else open, as the sandbox
 * layer's per-sandbox deny_out applies it on the VM's TAP. Nothing resolved
 * yet: no policy. At most DENY_OUT_MAX addresses (the sandbox layer's cap),
 * the same ones every time; the guard still matches any pool address a
 * host's flow sampler reports (egressFlows.ts, abuseResponse.ts onEgressSample).
 */
export function runnerNetwork(): { network?: { deny_out: string[] } } {
  const deny = poolDenyCidrs().sort().slice(0, DENY_OUT_MAX);
  return deny.length ? { network: { deny_out: deny } } : {};
}

/**
 * The dedicated host pool an org's runner VMs ask for: runners.host_pool,
 * when the org is granted it (limits.org_overrides[org].pools). Otherwise
 * null, the general fleet: a create naming a pool the org has no grant for
 * would be refused, and a runner the org could have run on general must not be.
 */
export function runnerPool(orgId: string): string | null {
  const pool = normalizePool(cfgString(K.RUNNERS_HOST_POOL));
  return pool && orgMayUsePool(orgId, pool) ? pool : null;
}

/**
 * The managed process that runs the job, and what its stdin gets: the JIT
 * config, then the VM's agent settings one KEY=VALUE per line (run-job.sh
 * writes PT_TESTS_URL and PT_TESTS_TOKEN to /opt/platinum/agent.env), then
 * EOF. Credentials, so stdin: never argv or the process's env.
 */
export const runJobProcess = { cmd: [RUN_JOB] };
export function jitStdin(encodedJitConfig: string, agentEnv: Record<string, string> | null = null) {
  const lines = Object.entries(agentEnv ?? {}).filter(([k, v]) => /^[A-Z][A-Z0-9_]*$/.test(k) && !/[\r\n]/.test(v)).map(([k, v]) => `${k}=${v}\n`);
  return { data: encodedJitConfig + '\n' + lines.join(''), close: true };
}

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
