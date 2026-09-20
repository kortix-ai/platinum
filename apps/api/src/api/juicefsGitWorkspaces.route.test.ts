// Route-level negative tests use an empty DB boundary. They exercise the real
// Hono router (not source strings) and prove a caller from another org cannot
// learn whether a workspace/project ID exists while the feature is dark or an
// ownership lookup returns no row. Mutating happy paths require the migrated
// PostgreSQL integration lane and are separately fenced by host contracts.

import { expect, test, mock } from 'bun:test';
import { Hono } from 'hono';

const source = await Bun.file(new URL('./juicefsGitWorkspaces.ts', import.meta.url)).text();

// The replay probe intentionally takes a row lock when it finds a durable
// operation. Model Drizzle's chainable, awaitable query shape so the real
// router test covers that early fail-closed path as well.
let routeSelectRows: unknown[][] = [];
const selectWithRows = (rows: unknown[] = []) => {
  const query: any = {
    from() { return query; }, innerJoin() { return query; }, where() { return query; },
    orderBy() { return query; }, limit() { return query; }, for() { return query; },
    then(resolve: (value: unknown[]) => unknown, reject?: (reason: unknown) => unknown) { return Promise.resolve(rows).then(resolve, reject); },
  };
  return query;
};

mock.module('../db/client', () => ({
  db: {
    // Route reads can be scripted by the test; transaction-local replay probes
    // stay empty so they cannot consume the ownership fixtures.
    select: () => selectWithRows(routeSelectRows.shift() ?? []),
    transaction: async (fn: any) => fn({ select: () => selectWithRows([]) }),
  }, sql: {}, url: '',
}));
mock.module('../audit', () => ({ audit: async () => undefined }));
mock.module('../hostCommandPolicy', () => ({ enqueueHostCommand: async () => 'cmd_test' }));
mock.module('../commandWake', () => ({ wakeHost: () => undefined }));
mock.module('../config', () => ({
  juicefsGitWorkspacesEnabled: () => true,
  juicefsBillingEvidenceEnabled: () => false,
  // Imported at module-load for workspace-create admission; the dark-gate
  // request never invokes it, but its canonical guest-mount validator lives
  // in volumes.ts. Keep every module-level config export that route imports so
  // this remains a real-router test rather than an accidental mock-link test.
  juicefsVolumeLimits: () => ({}),
  juicefsVolumesEnabled: () => false,
  sharedVolumesEnabled: () => false,
  sharedVolumeLimits: () => ({}),
  localVolumesEnabled: () => false,
  // The engine-independent capacity ceiling. juicefsVolumeQuota imports it at
  // module load, so it has to exist here even though this dark-gate request
  // never reaches an admission that consults it.
  effectiveVolumeCapacityLimits: () => ({ defaultGib: 5, maxGib: 5, source: 'default' }),
}));
mock.module('../juicefsHostCapability', () => ({
  readyJuicefsConfigFingerprint: async () => 'a'.repeat(64), hostSupportsJuicefsGit: () => false, juicefsGitHostSqlGate: () => ({}),
  // The rest of the module's surface. A mock that lists only what the route
  // imports directly breaks the moment anything in the import graph reaches
  // for a sibling export, and it breaks at module load with a SyntaxError
  // rather than at an assertion — which reads like the route is gone.
  hostSupportsJuicefs: () => false, hostSupportsJuicefsSnapshots: () => false,
  juicefsHostSqlGate: () => ({}), juicefsRecoveryHostSqlGate: () => ({}), juicefsSnapshotHostSqlGate: () => ({}),
}));
mock.module('../juicefsVolumeOperations', () => ({
  getOrCreateJuicefsOperation: async () => { throw new Error('must not create for an invisible resource'); },
  JuicefsFilesystemRecoveryFenceError: class extends Error {},
  JuicefsOperationIdempotencyError: class extends Error {}, juicefsOperationKey: () => 'idem_test',
}));
// This dark-gate route test is not a second copy of the large volume-route
// integration suite. Link only the canonical mount validator it deliberately
// reuses; the source assertion below proves that it remains the same boundary.
mock.module('./volumes', () => ({ validateGuestMountPath: () => undefined }));
const { juicefsGitWorkspacesRoute } = await import('./juicefsGitWorkspaces');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: 'org_a', userId: 'usr_a', role: 'org', apiKeyId: null }); await next(); });
app.route('/', juicefsGitWorkspacesRoute);

const noBody = (method: string, path: string) => app.request(path, { method, headers: { 'content-type': 'application/json', 'idempotency-key': 'idem_test' }, body: method === 'POST' ? '{}' : undefined });

test('Git workspace routes fail closed and cross-org identifiers are non-enumerable', async () => {
  const cases: Array<[string, string, unknown?]> = [
    ['GET', '/git-projects'],
    ['POST', '/volumes/vol_other/git/workspaces', { project_id: 'project_other', sandbox_id: 'sbx_other' }],
    ['GET', '/git-workspaces/jfgw_other'],
    ['GET', '/git-workspaces/jfgw_other/status'],
    ['GET', '/git-workspaces/jfgw_other/diff'],
    ['GET', '/git-workspaces/jfgw_other/log'],
    ['GET', '/git-workspaces/jfgw_other/branches'],
    ['GET', '/git-workspaces/jfgw_other/checkpoints'],
    ['POST', '/git-workspaces/jfgw_other/checkpoints', {}],
    ['POST', '/git-workspaces/jfgw_other/restore', { checkpoint_id: 'jfgcp_other' }],
    ['DELETE', '/git-workspaces/jfgw_other'],
    ['GET', '/git-projects/project_other/workspaces'],
    ['GET', '/git-projects/project_other/merges'],
    ['POST', '/git-projects/project_other/merge', { source_branch: 'branch_a', target_branch: 'main' }],
  ];
  for (const [method, path, body] of cases) {
    const response = body === undefined ? await noBody(method, path) : await app.request(path, {
      method, headers: { 'content-type': 'application/json', 'idempotency-key': 'idem_test' }, body: JSON.stringify(body),
    });
    expect(response.status, `${method} ${path}`).toBe(404);
  }
});

test('Git workspace create uses the canonical guest mount-path boundary', () => {
  expect(source).toContain("import { validateGuestMountPath } from './volumes'");
  expect(source).toContain('try { validateGuestMountPath(body.mount_path); }');
});

test('foreign and absent sandbox ids both return 404 before a host capability probe', async () => {
  const volume = {
    id: 'vol_owned', orgId: 'org_a', driver: 'juicefs', deletedAt: null,
    storageConfigFingerprint: 'a'.repeat(64),
  };
  // Per request: the first route-level read finds the caller's own volume;
  // the second is the org-scoped sandbox lookup and deliberately finds none.
  // The host lookup would be third, so identical 404 responses prove it was
  // never reached for either a guessed foreign id or an absent id.
  routeSelectRows = [[volume], [], [volume], []];
  for (const sandboxId of ['sbx_foreign', 'sbx_absent']) {
    const response = await app.request('/volumes/vol_owned/git/workspaces', {
      method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'idem_test' },
      body: JSON.stringify({ project_id: 'project_a', sandbox_id: sandboxId }),
    });
    expect(response.status, sandboxId).toBe(404);
    expect((await response.json() as any).error).toBe('sandbox not found');
  }
});
