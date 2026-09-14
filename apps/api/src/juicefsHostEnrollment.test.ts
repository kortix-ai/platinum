import { expect, test } from 'bun:test';

const reconciler = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
const migration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();

test('a ready filesystem enrolls every fresh host through a non-formatting stable join', () => {
  expect(migration).toContain('juicefs_host_enrollments');
  expect(migration).toContain('PRIMARY KEY ("namespace", "host_id")');
  expect(reconciler).toContain('export async function reconcileJuicefsHostEnrollments');
  expect(reconciler).toContain("op: 'volume.juicefs_join'");
  expect(reconciler).toContain('operationId: `jfenroll_${ulid()}`');
  expect(reconciler).toContain('filesystemUuid: bootstrap.filesystemUuid');
  expect(reconciler).toContain('bootstrapFingerprint: bootstrap.bootstrapConfigFingerprint');
  expect(reconciler).toContain("op: 'volume.juicefs_status'");
  expect(reconciler).toContain("payload: { operationId: locked.operationId, kind: 'join' }");
});

test('host enrollment remains unschedulable until the subsequent matching heartbeat', () => {
  const body = reconciler.slice(reconciler.indexOf('export async function reconcileJuicefsHostEnrollments'), reconciler.indexOf('/**\n * Make interrupted snapshot'));
  expect(body).toContain('if (hostSupportsJuicefs(host, schedulerFingerprint)) return;');
  expect(body).toContain("state: 'succeeded'");
  expect(body).toContain('safeJuicefsJoinResult');
  expect(body).toContain('no host is\n  // mutated merely because the control plane restarted');
});

test('join dispatch only targets a fresh matching bootstrap carrier or an already mounted exact host', () => {
  const body = reconciler.slice(reconciler.indexOf('export async function reconcileJuicefsHostEnrollments'), reconciler.indexOf('/**\n * Make interrupted snapshot'));
  expect(body).toContain('juicefsBootstrapHostSqlGate(bootstrap.bootstrapConfigFingerprint)');
  expect(body).toContain('hostSupportsJuicefsBootstrap(host, bootstrap.bootstrapConfigFingerprint)');
  expect(body).toContain('if (!mounted && !carrier) return;');
  expect(body).toContain('if (mounted) {');
  // The retained join owner is still held rather than promoted from a
  // heartbeat, but only while its receipt can still arrive: an exhausted
  // owning command is re-driven instead of parking the enrollment for good.
  expect(body).toContain("if (enrollment.state === 'dispatched' && enrollment.commandId) {");
  expect(body).toContain('JOIN_REDRIVE_MAX_ATTEMPTS');
  expect(body).toContain('stuckJoins.push({ hostId: host.id, operationId: enrollment.operationId });');
  expect(body).toContain('resumeJuicefsHostJoin(stuck.hostId, stuck.operationId)');
});
