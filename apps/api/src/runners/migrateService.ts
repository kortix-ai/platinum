// POST /v1/runners/migrate/plan and /migrate/pr: the org's repository, as
// the installation that grants it (migrateRepo.ts does the GitHub side).
// The dry run is any member's; the pull request an owner's or admin's.

import { and, eq, sql } from 'drizzle-orm';
import type { AuthCtx } from '../auth';
import { db } from '../db/client';
import { GitHubError } from '../github/client';
import { installationGh, type GhFn } from './github';
import type { Vcpu } from './labels';
import { installationSettingsUrl, MigrateError, openMigrationPr, planRepo, type MigrateRepo } from './migrateRepo';
import { runnerRepos } from './schema';
import { RunnerError, canManageRunners } from './service';

let ghFor: (installationId: number) => GhFn = installationGh;
/** Tests: GitHub as a fake (null restores the installation's). */
export const setMigrateGitHub = (fn: ((installationId: number) => GhFn) | null) => { ghFor = fn ?? installationGh; };

export async function migrate(auth: AuthCtx, name: string, vcpu: Vcpu, step: 'plan' | 'pr') {
  if (step === 'pr' && !canManageRunners(auth)) throw new RunnerError(403, 'forbidden', 'only an org owner or admin can open the migration pull request');
  const [r] = await db.select({ fullName: runnerRepos.fullName, installationId: runnerRepos.installationId, ownerType: runnerRepos.ownerType })
    .from(runnerRepos).where(and(eq(runnerRepos.orgId, auth.orgId), sql`lower(${runnerRepos.fullName}) = lower(${name})`)).limit(1);
  if (!r) throw new RunnerError(404, 'not_found', 'repository not found');
  const repo: MigrateRepo = { full_name: r.fullName, installation_id: r.installationId, owner_type: r.ownerType };
  if (!repo.installation_id) {
    throw new RunnerError(409, 'repo_not_granted', `${repo.full_name} is not in a linked installation of the runner GitHub App: grant it on GitHub, then sync`);
  }
  const gh = ghFor(repo.installation_id);
  try {
    return step === 'plan' ? await planRepo(gh, repo, vcpu) : await openMigrationPr(gh, repo, vcpu);
  } catch (e) {
    if (e instanceof MigrateError) throw new RunnerError(409, e.code, e.message, { settings_url: installationSettingsUrl(repo) });
    if (e instanceof GitHubError) throw new RunnerError(502, 'github_error', e.message);
    throw e;
  }
}
