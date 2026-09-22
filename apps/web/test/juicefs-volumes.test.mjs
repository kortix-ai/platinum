import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const admin = readFileSync(new URL('../app/admin/admin-app.tsx', import.meta.url), 'utf8');

test('dashboard uses durable JuiceFS operations and never offers direct object actions', () => {
  assert.match(dashboard, new RegExp('/v1/volume-operations/'));
  assert.match(dashboard, new RegExp("'idempotency-key': durable.key"));
  assert.match(dashboard, new RegExp('/v1/volumes/availability'));
  assert.match(dashboard, new RegExp('/snapshots/'));
  assert.match(dashboard, /operation\?\.state !== 'succeeded'/, 'attach must wait for the durable create operation');
  assert.match(dashboard, new RegExp('Direct object/file actions are intentionally unavailable'));
  assert.doesNotMatch(dashboard, /juicefs_checkpoint_rw_detach_required/, 'checkpoint must quiesce and restore live writers through its durable barrier');
});

test('dashboard persists an exact pre-I/O JuiceFS request and resumes it after a lost response/reload', () => {
  assert.match(dashboard, /const JfsIntentPrefix/);
  assert.match(dashboard, /const JfsRequestPrefix/);
  assert.match(dashboard, /sessionStorage\.getItem\(storageKey\)/);
  assert.match(dashboard, /sessionStorage\.setItem\(storageKey, key\)/);
  assert.match(dashboard, /function persistJuicefsRequest\(scope, intent, request\)/);
  assert.match(dashboard, /const record = \{ version: 2, scope: \{ userId: scope\.userId, organizationId: scope\.organizationId \}, intent, key, method, path, body:/);
  assert.match(dashboard, /sessionStorage\.setItem\(storageKey, encoded\)/);
  assert.match(dashboard, /function restorePendingJuicefsRequests\(scope\)/);
  assert.match(dashboard, /async function replayJuicefsRequest\(api, scope, record\)/);
  assert.match(dashboard, /resumedJuicefsRequests\.current/);
  assert.match(dashboard, /function replayPendingJuicefsRequests\(api, scope, records\)/);
  assert.match(dashboard, /Promise\.allSettled\(records\.slice\(0, 24\)\.map/);
  assert.match(dashboard, /sessionStorage\.removeItem\(juicefsRequestStorageKey\(scope, tracked\.intent\)\)/);
  assert.match(dashboard, /trackJuicefsIntent\(scope, record\.intent, result\)/);
  assert.match(dashboard, /function restoreTrackedJuicefsOperations\(scope\)/);
  assert.match(dashboard, /restoreTrackedJuicefsOperations\(juicefsScope\)/);
  assert.match(dashboard, /operationIds\.slice\(0, 24\)/);
  assert.match(dashboard, /settleJuicefsIntent\(juicefsScope, operationId, state, manualRequired\)/);
  assert.match(dashboard, /manual_required === true/);
  assert.match(dashboard, /cannot durably save its caller idempotency key/);
  assert.match(dashboard, /juicefsIdentityScope\(me\)/);
  assert.match(dashboard, /isReplayableJuicefsRequest\(scope, record\)/);
  assert.match(dashboard, /isDurableJuicefsMutationRoute\(method, path\)/);
  assert.doesNotMatch(dashboard, /catch \{ return juicefsIdempotencyKey\(\); \}/, 'storage failure must fail closed before a destructive/create request');
  assert.doesNotMatch(dashboard, /juicefsRequestOpts\(\)/, 'every mutation must name its resource/body intent');
  // Different target IDs form different storage keys, while a reload in the
  // same tab reads the same key for a lost-response retry.
  assert.match(dashboard, /volume-attach:\$\{volume\.id\}:\$\{target\}:\$\{mount\}/);
  assert.match(dashboard, /volume-snapshot-delete:\$\{volume\.id\}:\$\{snapshot\.id\}/);
});

test('Git workspaces stay capability-gated and surface only safe project/workspace actions', () => {
  assert.match(dashboard, /availability\?\.juicefs\?\.git_available === true/);
  assert.ok(dashboard.includes("api.get('/v1/git-projects'"));
  for (const action of ['status', 'diff', 'log', 'branches', 'checkpoint', 'restore', 'queue merge', 'purge project']) {
    assert.match(dashboard, new RegExp(action));
  }
  assert.match(dashboard, /Independent sandbox clones/);
  assert.match(dashboard, /safeGitWorkspaceText/);
  assert.match(dashboard, /did not complete within the bounded host wait/);
  assert.doesNotMatch(dashboard, /bare_path|remote_url|PT_JUICEFS_S3_SECRET_KEY/);
});

test('Admin JuiceFS panel owns independent gates, explicit grants and health-unavailable messaging', () => {
  for (const field of [
    'juicefsVolumeMaxCount', 'juicefsVolumeMaxInodes', 'juicefsSnapshotMaxTotalGiB',
    'juicefsSnapshotRetentionDays', 'juicefsVolumeMaxRwAttachments',
    'juicefsVolumeSnapshotPerTenMinutes', 'juicefsVolumeSnapshotPerDay',
    'juicefsGitProjectMaxCount', 'juicefsGitProjectMaxTotalGiB', 'juicefsGitProjectMaxInodes',
  ]) assert.match(admin, new RegExp(field));
  for (const endpoint of [
    '/internal/admin/juicefs.json', '/internal/admin/juicefs/flags',
    '/internal/admin/juicefs/emergency-write-lock', '/internal/admin/juicefs/tiers/',
    '/internal/admin/juicefs/orgs/',
  ]) assert.match(admin, new RegExp(endpoint.replaceAll('/', '\\/').replaceAll('.', '\\.')));
  assert.match(admin, new RegExp('Missing/stale telemetry is unavailable and refused'));
  assert.match(admin, /Git project state/);
  assert.match(admin, /billing evidence/);
  assert.match(admin, /v1 free-space only/);
});
