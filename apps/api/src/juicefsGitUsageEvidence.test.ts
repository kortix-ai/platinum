import { expect, test } from 'bun:test';

const migration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const gitUsageEvidenceMigration = migration.slice(
  migration.indexOf('CREATE TABLE IF NOT EXISTS "juicefs_git_usage_evidence_samples"'),
  migration.indexOf('-- A checkpoint may temporarily quiesce existing RW guest exports.'),
);
const evidence = await Bun.file(new URL('./juicefsGitUsageEvidence.ts', import.meta.url)).text();
const reconciler = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
const route = await Bun.file(new URL('./api/juicefsGitWorkspaces.ts', import.meta.url)).text();
const policy = await Bun.file(new URL('./hostCommandPolicy.ts', import.meta.url)).text();

test('Git bare-repository usage has an independent tenant-fenced observe-only evidence stream', () => {
  for (const table of ['juicefs_git_usage_evidence_samples', 'juicefs_git_usage_evidence_watermarks', 'juicefs_git_usage_evidence_outbox']) {
    expect(migration).toContain(`"${table}"`);
  }
  expect(migration).toContain('operation_project IS DISTINCT FROM NEW.project_id');
  expect(migration).toContain('juicefs_git_usage_evidence_tenant_fence');
  expect(migration).toContain('cleanup_confirmed_at');
  expect(gitUsageEvidenceMigration).not.toMatch(/unit_price_micros|amount_micros|credit_account|wallet_balance|volume_id/);
  expect(evidence).toContain("'juicefs-git-evidence:' + input.orgId + ':' + input.projectId");
  expect(evidence).toContain("return { kind: 'replayed' }");
  expect(evidence).toContain("return { kind: 'disabled' }");
  expect(evidence).toContain('not volume-owned worktrees');
});

test('project usage is a separately fenced host receipt with bounded background reconciliation', () => {
  expect(route).toContain("'/git-projects/:projectId/usage/reconcile'");
  expect(route).toContain("kind: 'git_project_usage'");
  expect(route).toContain("op: 'volume.juicefs_git_project_usage'");
  expect(route).toContain('usageOperationId');
  expect(route).toContain('project_usage_in_progress');
  expect(route).toContain('export async function reconcileJuicefsGitProjectUsage');
  expect(route).toContain('system-git-usage:');
  expect(route).toContain('juicefsBillingEvidenceEnabled(candidate.orgId)');
  expect(reconciler).toContain("row.kind === 'git_project_usage'");
  expect(reconciler).toContain('recordVerifiedJuicefsGitUsageEvidence(tx');
  expect(reconciler).toContain('reconcileJuicefsGitProjectUsage();');
  expect(reconciler).toContain('reconcileScheduledJuicefsUsage();');
  expect(policy).toContain("'volume.juicefs_git_project_usage':    { visibilityTimeoutS: 120, maxAttempts: 1 }");
  expect(policy).toContain("'volume.juicefs_git_project_usage': 'no-tap'");
});
