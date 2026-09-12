import { expect, test } from 'bun:test';

const route = await Bun.file(new URL('./juicefsGitWorkspaces.ts', import.meta.url)).text();
const migration = await Bun.file(new URL('../../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const volumes = await Bun.file(new URL('./volumes.ts', import.meta.url)).text();
const reconciler = await Bun.file(new URL('../reconciler.ts', import.meta.url)).text();
const config = await Bun.file(new URL('../config.ts', import.meta.url)).text();
const publicKeyMigration = await Bun.file(new URL('../../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const tenantFenceMigration = await Bun.file(new URL('../../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const gitBackfillMigration = await Bun.file(new URL('../../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const projectDeleteMigration = await Bun.file(new URL('../../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const { juicefsGitInternalProjectId, publicJuicefsGitOperation, juicefsGitWorkspaceDeletePhase } = await import('./juicefsGitWorkspaces');

test('Git workspace route is org-scoped, feature/capability-gated, and has the complete lifecycle surface', () => {
  for (const path of [
    "'/git-projects'",
    "'/volumes/:id/git/workspaces'", "'/git-workspaces/:id'", "'/git-workspaces/:id/:mode{status|diff|log|branches}'",
    "'/git-workspaces/:id/checkpoints'", "'/git-workspaces/:id/restore'", "'/git-projects/:projectId/merge'",
    "'/git-projects/:projectId/workspaces'", "'/git-projects/:projectId/merges'", "'/git-projects/:projectId'",
  ]) expect(route).toContain(path);
  expect(route).toContain('juicefsGitWorkspacesEnabled');
  expect(route).toContain('readyJuicefsConfigFingerprint');
  expect(route).toContain('hostSupportsJuicefsGit');
  expect(route).toContain('orgScope(auth, juicefsGitWorkspaces)');
  expect(route).toContain('orgScope(auth, juicefsGitProjects)');
  expect(route).toContain("return c.json({ error: 'Git workspace not found' }, 404)");
  expect(route).toContain("subpath: `workspaces/${workspaceId}`");
  expect(route).toContain("driver: 'juicefs'");
  expect(route).toContain("mode: 'rw'");
  expect(route).toContain("attachment.state !== 'attached'");
  expect(route).toContain('dispatchPendingJuicefsGitWorkspaceCreates');
  expect(route).toContain('dispatchPendingJuicefsGitWorkspaceDeletes');
  expect(route).toContain('reconcileJuicefsGitWorkspaceRetention');
  expect(route).toContain('workspaceForLiveWorktree');
  expect(route).toContain('workspaceForBareOperation');
  expect(route).toContain('stableGitId');
  expect(route).toContain('gitReplayOperation');
  expect(route).toContain('publicProject');
  expect(route).toContain('logical_bytes: project.logicalBytes ?? null');
  expect(route).not.toMatch(/bare_path|remote_url|meta_url|s3_secret|access_key/i);
});

test('Git checkpoint, restore, and delete resolve the same caller key before mutable workspace guards', () => {
  expect(route).toContain('async function replayGitWorkspaceRoute');
  for (const [start, end] of [
    [".post('/git-workspaces/:id/checkpoints'", ".post('/git-workspaces/:id/restore'"],
    [".post('/git-workspaces/:id/restore'", ".delete('/git-workspaces/:id'"],
    [".delete('/git-workspaces/:id'", ".post('/git-projects/:projectId/merge'"],
  ]) {
    const slice = route.slice(route.indexOf(start), route.indexOf(end, route.indexOf(start)));
    expect(slice.indexOf('replayGitWorkspaceRoute')).toBeLessThan(slice.indexOf('workspaceFor'));
    expect(slice).toContain('if (existing) return c.json');
  }
  // The transaction repeats the probe after it locks the workspace, closing
  // the race between an early replay probe and a state-changing receipt.
  expect(route).toContain("const priorOperation = await gitReplayOperation(tx, workspace.orgId, 'git_checkpoint', key, clientRequest);");
  expect(route).toContain("const priorOperation = await gitReplayOperation(tx, workspace.orgId, 'git_restore', key, clientRequest);");
  expect(route).toContain("const priorOperation = await gitReplayOperation(tx, workspace.orgId, 'git_workspace_delete', key, clientRequest);");
});

test('Git workspace create and merge replay before feature, host, and mutable resource guards', () => {
  const create = route.slice(route.indexOf(".post('/volumes/:id/git/workspaces'"), route.indexOf(".get('/git-workspaces/:id'"));
  const merge = route.slice(route.indexOf(".post('/git-projects/:projectId/merge'"), route.indexOf('// Git workspace creation has'));
  expect(create.indexOf('replayGitOrgRoute')).toBeLessThan(create.indexOf('const [volume]'));
  expect(create).toContain('volumeId: c.req.param(\'id\')');
  expect(create.indexOf("gitReplayOperation(tx, volume.orgId, 'git_workspace_create'")).toBeLessThan(create.indexOf('const [lockedVolume]'));
  expect(create).toContain('workspace_id: earlyReplay.gitWorkspaceId');
  expect(merge.indexOf('replayGitOrgRoute')).toBeLessThan(merge.indexOf('const [project]'));
  expect(merge).toContain('projectKey: publicProjectKey');
  expect(merge.indexOf("gitReplayOperation(tx, auth.orgId, 'git_merge'")).toBeLessThan(merge.indexOf('const [locked]'));
  expect(merge).toContain('merge_id: typeof expected.mergeId === \'string\' ? expected.mergeId : null');
});

test('Git workspace creation proves sandbox ownership before exposing host capability', () => {
  const create = route.slice(route.indexOf(".post('/volumes/:id/git/workspaces'"), route.indexOf(".get('/git-workspaces/:id'"));
  expect(create).toContain('const [sandbox] = await db.select({ id: sandboxes.id })');
  expect(create).toContain('orgScope(auth, sandboxes)');
  expect(create).toContain("return c.json({ error: 'sandbox not found' }, 404)");
  expect(create.indexOf('const [sandbox]')).toBeLessThan(create.indexOf('gitHostForSandbox(auth.orgId, sandbox.id, gate.fingerprint)'));
  expect(route).toContain('async function gitHostForSandbox(orgId: string, sandboxId: string, fingerprint: string)');
  expect(route).toContain('eq(sandboxes.orgId, orgId)');
});

test('Git project usage replays its public project key before project, gate, and host lookup', () => {
  const usage = route.slice(route.indexOf(".post('/git-projects/:projectId/usage/reconcile'"), route.indexOf('async function workspaceForLiveWorktree'));
  expect(usage).toContain('const clientRequest = { projectKey: publicProjectKey }');
  expect(usage.indexOf('gitReplayOperation(tx, auth.orgId, \'git_project_usage\'')).toBeLessThan(usage.indexOf('const [project]'));
  expect(usage.indexOf('const [project]')).toBeLessThan(usage.indexOf('readyJuicefsConfigFingerprint'));
  expect(usage).toContain('request: clientRequest');
  // Fresh and replayed admissions cannot differ based on a mutable project
  // projection. The operation is the durable result; clients fetch the
  // project after it settles.
  expect(usage).toContain('return c.json({ project_id: publicProjectKey, operation: publicOperation(operation) }');
  expect(usage).toContain('return c.json({ project_id: publicProjectKey, operation: publicOperation(earlyReplay) }');
});

test('Git merge and project-usage admission lock their organization before replay and project resources', () => {
  const explicitUsage = route.slice(route.indexOf(".post('/git-projects/:projectId/usage/reconcile'"), route.indexOf('async function workspaceForLiveWorktree'));
  const merge = route.slice(route.indexOf(".post('/git-projects/:projectId/merge'"), route.indexOf('// Git workspace creation has'));
  const backgroundUsage = route.slice(route.indexOf('export async function reconcileJuicefsGitProjectUsage'));

  // The early read-only replay remains deliberately outside fresh admission;
  // once an admission transaction starts, its org fence precedes every
  // operation/project/host lock so it cannot cycle with root-loss recovery's
  // epoch -> org -> resource order.
  expect(merge.indexOf('const earlyReplay = await replayGitOrgRoute')).toBeLessThan(merge.indexOf('const [project]'));
  expect(merge.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId)')).toBeLessThan(merge.indexOf('const priorOperation = await gitReplayOperation'));
  expect(merge.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId)')).toBeLessThan(merge.indexOf('const [locked]'));
  expect(merge.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId)')).toBeLessThan(merge.indexOf('getOrCreateJuicefsOperation'));

  expect(explicitUsage.indexOf('const earlyReplay = await db.transaction')).toBeLessThan(explicitUsage.indexOf('const [project]'));
  expect(explicitUsage.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId)')).toBeLessThan(explicitUsage.indexOf('pg_advisory_xact_lock'));
  expect(explicitUsage.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId)')).toBeLessThan(explicitUsage.indexOf('const [locked]'));
  expect(explicitUsage.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId)')).toBeLessThan(explicitUsage.indexOf('const replay = await gitReplayOperation'));
  expect(explicitUsage.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, auth.orgId)')).toBeLessThan(explicitUsage.indexOf('getOrCreateJuicefsOperation'));

  expect(backgroundUsage.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, candidate.orgId)')).toBeLessThan(backgroundUsage.indexOf("'juicefs-git-project-usage:' + candidate.id"));
  expect(backgroundUsage.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, candidate.orgId)')).toBeLessThan(backgroundUsage.indexOf('const [project]'));
  expect(backgroundUsage.indexOf('await lockJuicefsVolumeOrgInTransaction(tx, candidate.orgId)')).toBeLessThan(backgroundUsage.indexOf('getOrCreateJuicefsOperation'));
});

test('Git mutation is fenced against volume clone/delete and retains exact attachment ownership', () => {
  expect(route).toContain('lockedVolume.writeLocked || lockedVolume.snapshottingAt');
  expect(volumes).toContain('juicefs_checkpoint_git_mutation_active');
  expect(volumes).toContain('juicefsGitWorkspaces');
  expect(volumes).toContain('gitWorkspaces.length');
  expect(reconciler).toContain("row.kind === 'git_workspace_create'");
  expect(reconciler).toContain("row.kind === 'git_checkpoint'");
  expect(reconciler).toContain("row.kind === 'git_restore'");
  expect(reconciler).toContain("row.kind === 'git_workspace_delete'");
  expect(reconciler).toContain("row.kind === 'git_project_delete'");
  expect(reconciler).toContain("row.kind === 'git_merge'");
  expect(reconciler).toContain('defaultCommit: (safeResult!.headCommit as string | null) ?? null');
  expect(route).toContain("op: 'volume.juicefs_detach'");
  expect(route).toContain('juicefsGitWorkspaceDeletePhase(attachment)');
  expect(route).toContain("if (phase !== 'cleanup') return null;");
  expect(route).toContain('purge: true');
  expect(reconciler).toContain("state: 'deleted'");
});

test('Git schema persists project/workspace/checkpoint/merge attribution and does not persist a host path', () => {
  for (const table of ['juicefs_git_projects', 'juicefs_git_workspaces', 'juicefs_git_checkpoints', 'juicefs_git_merges']) expect(migration).toContain(table);
  expect(migration).toContain('attachment_id');
  expect(migration).toContain('actor_user_id');
  expect(migration).toContain('expected_target_commit');
  expect(migration).toContain("DEFAULT 'main'");
  expect(migration).toContain("SELECT \"project_id\", min(\"org_id\"), 'main', 1073741824, 100000, 'ready'");
  expect(migration).not.toContain('min("branch")');
  expect(migration).not.toMatch(/meta_url|s3_secret|access_key|mount_root|remote_url|bare_path/i);
});

test('canonical Git repositories have an explicit, transactional hard-quota admission boundary', () => {
  for (const field of ['juicefsGitProjectMaxCount', 'juicefsGitProjectMaxSizeGiB', 'juicefsGitProjectMaxTotalGiB', 'juicefsGitProjectMaxInodes']) {
    expect(config).toContain(field);
  }
  expect(config).toContain("allowGitWorkspaces: !emergencyWriteLock");
  expect(route).toContain('pg_advisory_xact_lock');
  expect(route).toContain('project_quota_exhausted');
  expect(route).toContain('project_initializing');
  expect(route).toContain('juicefs-git-project:${volume.orgId}:${body.project_id}');
  expect(route).toContain('projectQuotaBytes');
  expect(route).toContain('projectInodeQuota');
  expect(migration).toContain('"quota_bytes" bigint NOT NULL');
  expect(migration).toContain('"inode_quota" bigint NOT NULL');
  expect(migration).toContain('juicefs_git_projects_quota_ck');
});

test('two organizations can use the same public project key without sharing a hidden repository identity', () => {
  const publicKey = 'project_common';
  const orgA = juicefsGitInternalProjectId('org_a', publicKey);
  const orgB = juicefsGitInternalProjectId('org_b', publicKey);
  expect(orgA).toMatch(/^jfgp_[0-9a-f]{40}$/);
  expect(orgB).toMatch(/^jfgp_[0-9a-f]{40}$/);
  expect(orgA).not.toBe(orgB);
  expect(route).toContain('const internalProjectId = juicefsGitInternalProjectId(volume.orgId, body.project_id)');
  expect(route).toContain('projectKey: body.project_id');
  expect(route).toContain('function projectPublicScope');
  expect(route).toContain('id: project.projectKey, project_key: project.projectKey');
  expect(publicKeyMigration).toContain('"project_key"');
  expect(publicKeyMigration).toContain('"org_id", "project_key"');
  expect(gitBackfillMigration).toContain('chr(31)');
  expect(gitBackfillMigration).not.toContain('chr(0)');
  expect(gitBackfillMigration).toContain("p.state IN ('creating', 'ready', 'conflicted', 'failed')");
  expect(gitBackfillMigration).not.toMatch(/^BEGIN;$/m);
  expect(gitBackfillMigration).not.toMatch(/^COMMIT;$/m);
  expect(publicKeyMigration).not.toMatch(/remote_url|bare_path|meta_url|s3_secret|access_key/i);
});

test('database tenant fences reject mismatched project, workspace, volume, sandbox, checkpoint, merge, and operation graphs', () => {
  for (const trigger of [
    'juicefs_git_workspace_tenant_fence', 'juicefs_git_checkpoint_tenant_fence',
    'juicefs_git_merge_tenant_fence', 'juicefs_git_operation_tenant_fence',
  ]) expect(tenantFenceMigration).toContain(trigger);
  expect(tenantFenceMigration).toContain("attachment_driver IS DISTINCT FROM 'juicefs'");
  expect(tenantFenceMigration).toContain("RAISE EXCEPTION 'juicefs Git workspace tenant identity mismatch' USING ERRCODE = '23514'");
  expect(tenantFenceMigration).toContain("RAISE EXCEPTION 'juicefs Git checkpoint tenant identity mismatch' USING ERRCODE = '23514'");
  expect(tenantFenceMigration).toContain("RAISE EXCEPTION 'juicefs Git merge tenant identity mismatch' USING ERRCODE = '23514'");
  expect(tenantFenceMigration).toContain("RAISE EXCEPTION 'juicefs Git operation workspace tenant mismatch' USING ERRCODE = '23514'");
  expect(tenantFenceMigration).toContain('existing JuiceFS Git tenant graph is inconsistent; migration refused');
  expect(tenantFenceMigration).toContain('LEFT JOIN volumes v ON v.id = w.volume_id');
  expect(tenantFenceMigration).toContain('LEFT JOIN sandboxes s ON s.id = w.sandbox_id');
  expect(tenantFenceMigration).toContain('a.driver IS DISTINCT FROM \'juicefs\'');
  expect(tenantFenceMigration).toContain('juicefs_git_project_org_immutable');
  expect(tenantFenceMigration).toContain("RAISE EXCEPTION 'juicefs Git project organization is immutable' USING ERRCODE = '23514'");
});

test('public Git operations drop internal project namespace IDs and host implementation fields', () => {
  const internalProjectId = juicefsGitInternalProjectId('org_a', 'project_common');
  const publicOperation = publicJuicefsGitOperation({
    id: 'jfop_test', state: 'succeeded', kind: 'git_merge', error: null,
    createdAt: new Date(0), updatedAt: new Date(0),
    result: {
      projectId: internalProjectId, mergeId: 'jfgm_1', sourceBranch: 'feature', targetBranch: 'main',
      commit: 'a'.repeat(40), tree: 'b'.repeat(40), merged: true,
      path: '/var/lib/platinum/juicefs/dev/system/git/hidden.git', commandId: 'cmd_hidden',
      metadataUrl: 'postgres://hidden', s3Endpoint: 'https://hidden',
    },
  } as any);
  const encoded = JSON.stringify(publicOperation);
  expect(encoded).not.toContain(internalProjectId);
  expect(encoded).not.toMatch(/var\/lib|cmd_hidden|postgres:|s3Endpoint|metadataUrl/);
  expect(publicOperation).toMatchObject({
    id: 'jfop_test', result: { merge_id: 'jfgm_1', source_branch: 'feature', target_branch: 'main', merged: true },
  });
});

test('Git workspace creation reuses the JuiceFS RW attachment admission fence', () => {
  // A Git workspace is a regular per-sandbox JuiceFS export. It must take the
  // same org advisory lock and exact attachment limit/collision checks before
  // it creates the attachment/workspace rows, so two concurrent Git creates
  // cannot bypass a zero limit or a mounted-volume ceiling.
  const create = route.slice(route.indexOf(".post('/volumes/:id/git/workspaces'"), route.indexOf(".get('/git-workspaces/:id'"));
  expect(create).toContain('await lockJuicefsVolumeOrgInTransaction(tx, volume.orgId)');
  expect(create).toContain('await assertJuicefsAttachLimitsInTransaction(tx, {');
  expect(create).toContain("mode: 'rw'");
  expect(create).toContain('sandboxVolumeMountPathCollision(tx, ownedSandbox.id, body.mount_path)');
  expect(create.indexOf('assertJuicefsAttachLimitsInTransaction')).toBeLessThan(create.indexOf('tx.insert(volumeAttachments)'));
  expect(create.indexOf('sandboxVolumeMountPathCollision')).toBeLessThan(create.indexOf('tx.insert(volumeAttachments)'));
  expect(create).toContain("new JuicefsVolumeLimitError('juicefs_mount_path_collision'");
});

test('Git uniqueness and retention cleanup have stable lifecycle outcomes', () => {
  expect(route).toContain('function gitConflictResponse');
  expect(route).toContain("case 'juicefs_git_workspaces_project_branch_live_uq'");
  expect(route).toContain("code: 'juicefs_git_branch_in_use'");
  expect(route).toContain("case 'juicefs_git_workspaces_sandbox_live_uq'");
  expect(route).toContain("code: 'juicefs_git_workspace_sandbox_in_use'");
  expect(route).toContain('export async function reconcileJuicefsGitWorkspaceRetention');
  expect(route).toContain('retentionExpiry: true');
  expect(route).toContain("purge: true");
  expect(route).toContain("state: 'deleting'");
  expect(route).toContain(".delete('/git-projects/:projectId'");
  expect(route).toContain("op: 'volume.juicefs_git_project_delete'");
  expect(projectDeleteMigration).toContain("'git_project_delete'");
  expect(projectDeleteMigration).toContain("'deleting'");
  expect(reconciler).toContain('markJuicefsGitEvidenceCleanupConfirmed');
});

test('Git workspace deletion advances from attached through a proven detach into cleanup', () => {
  expect(juicefsGitWorkspaceDeletePhase({ state: 'attached', detachedAt: null } as any)).toBe('detach');
  expect(juicefsGitWorkspaceDeletePhase({ state: 'detaching', detachedAt: null } as any)).toBeNull();
  expect(juicefsGitWorkspaceDeletePhase({ state: 'detached', detachedAt: new Date() } as any)).toBe('cleanup');
  expect(juicefsGitWorkspaceDeletePhase({ state: 'failed', detachedAt: new Date() } as any)).toBe('cleanup');
  // A stale timestamp with a nonterminal attachment cannot skip the exact
  // host detach receipt boundary.
  expect(juicefsGitWorkspaceDeletePhase({ state: 'attached', detachedAt: new Date() } as any)).toBeNull();
  const deletes = route.slice(route.indexOf('export async function dispatchPendingJuicefsGitWorkspaceDeletes'), route.indexOf('/** Turn elapsed retained workspaces'));
  expect(deletes).toContain('const phase = juicefsGitWorkspaceDeletePhase(attachment);');
  expect(deletes).toContain("if (phase === 'detach')");
  expect(deletes).toContain("if (phase !== 'cleanup') return null;");
  expect(deletes).toContain('existingDetach?.state === \'uncertain\' && existingDetach.manualRequiredAt');
});

test('workspace dependency failures/manual recovery converge to the public parent without releasing its fence', () => {
  const creates = route.slice(route.indexOf('export async function dispatchPendingJuicefsGitWorkspaceCreates'), route.indexOf('/** The delete parent'));
  expect(creates).toContain("attachment.state === 'failed'");
  expect(creates).toContain("state: 'failed', lastOperationId: op.id, lastError: 'workspace_attachment_failed'");
  expect(creates).toContain('manualAttach?.manualRequiredAt');
  expect(creates).toContain("state: 'uncertain', error: 'workspace attachment requires manual recovery'");
  expect(route).toContain("['ready', 'conflicted', 'retained', 'failed'].includes(workspace.state)");
  expect(reconciler).toContain("state: 'failed', updatedAt: new Date()");
  expect(reconciler).toContain("eq(juicefsGitProjects.state, 'creating')");
});

test('merge uses a target-ref lease rather than applying default branch state to every branch', () => {
  const merge = route.slice(route.indexOf(".post('/git-projects/:projectId/merge'"), route.indexOf('// Git workspace creation has'));
  expect(merge).toContain('body.target_branch === locked.defaultBranch ? locked.defaultCommit : null');
  expect(merge).toContain("throw new Error('expected_target_required')");
  expect(merge).toContain("code: 'git_expected_target_required'");
  expect(reconciler).toContain('eq(juicefsGitProjects.defaultBranch, targetBranch)');
});

test('Git merge serializes each project target ref with a durable active-operation lease', () => {
  const merge = route.slice(route.indexOf(".post('/git-projects/:projectId/merge'"), route.indexOf('// Git workspace creation has'));
  expect(merge).toContain('activeTargetMerge');
  expect(merge).toContain("eq(juicefsGitMerges.targetBranch, body.target_branch)");
  expect(merge).toContain("eq(juicefsGitMerges.state, 'creating')");
  expect(merge).toContain("throw new Error('git_merge_target_busy')");
  expect(merge).toContain("code: 'juicefs_git_merge_target_busy'");
  expect(gitBackfillMigration).toContain('juicefs_git_merges_active_target_uq');
  expect(gitBackfillMigration).toContain("WHERE \"state\" = 'creating'");
  // A positive host receipt with conflicted=true is a durable Git outcome,
  // not an ambiguous command failure, and releases the target lease.
  expect(reconciler).toContain("const conflicted = done && safeResult!.conflicted === true");
  expect(reconciler).toContain("state: 'conflicted'");
});

test('Git host commands are explicitly no-TAP so the fresh-TAP guard remains exhaustive', async () => {
  const policy = await Bun.file(new URL('../hostCommandPolicy.ts', import.meta.url)).text();
  for (const op of [
    'volume.juicefs_git_workspace_create', 'volume.juicefs_git_checkpoint',
    'volume.juicefs_git_restore', 'volume.juicefs_git_workspace_delete',
    'volume.juicefs_git_merge', 'volume.juicefs_git_project_usage',
    'volume.juicefs_git_status', 'volume.juicefs_git_diff',
    'volume.juicefs_git_log', 'volume.juicefs_git_branches',
  ]) expect(policy).toContain(`'${op}':`);
});

test('every Git read mode binds the host command to the workspace organization', () => {
  const reads = route.slice(route.indexOf(".get('/git-workspaces/:id/:mode"), route.indexOf('/** Reconcile the hidden'));
  expect(reads).toContain('organizationId: workspace.workspace.orgId');
  expect(reads).toContain('op: `volume.juicefs_git_${mode}`');
  expect(reads).toContain(':mode{status|diff|log|branches}');
});
