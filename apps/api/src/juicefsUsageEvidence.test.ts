import { expect, test } from 'bun:test';
import { juicefsEvidenceObservationIsNewer } from './juicefsUsageEvidence';

const migration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const evidence = await Bun.file(new URL('./juicefsUsageEvidence.ts', import.meta.url)).text();
const reconciler = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
const admin = await Bun.file(new URL('./api/admin.ts', import.meta.url)).text();
const server = await Bun.file(new URL('./server.ts', import.meta.url)).text();

test('JuiceFS evidence rejects stale observations while permitting monotonic receipt times', () => {
  const first = new Date('2026-08-28T00:00:00.000Z');
  expect(juicefsEvidenceObservationIsNewer(null, first)).toBe(true);
  expect(juicefsEvidenceObservationIsNewer(first, first)).toBe(false);
  expect(juicefsEvidenceObservationIsNewer(first, new Date('2026-08-27T23:59:59.999Z'))).toBe(false);
  expect(juicefsEvidenceObservationIsNewer(first, new Date('2026-08-28T00:00:00.001Z'))).toBe(true);
});

test('evidence migration has tenant/source/reconciliation fences and no financial fields', () => {
  expect(migration).toContain('"juicefs_usage_evidence_samples"');
  expect(migration).toContain('"source_operation_id" text NOT NULL UNIQUE');
  expect(migration).toContain('UNIQUE ("volume_id", "org_id", "reconciliation_generation", "observed_at")');
  expect(migration).toContain('"juicefs_usage_evidence_outbox"');
  expect(migration).toContain('"cleanup_confirmed_at"');
  expect(migration).toContain('"git_logical_bytes" bigint');
  expect(migration).toContain('CREATE TRIGGER "juicefs_usage_evidence_samples_tenant_fence"');
  expect(migration).toContain("RAISE EXCEPTION 'JuiceFS evidence sample tenant/source fence mismatch'");
  expect(migration).not.toContain('unit_price_micros');
  expect(migration).not.toContain('amount_micros');
  expect(migration).not.toContain('credit_account');
  expect(migration).not.toContain('wallet_balance');
});

test('verified status facts are the only evidence source and replay cannot duplicate a sample', () => {
  expect(evidence).toContain('juicefsBillingEvidenceEnabled(input.orgId)');
  expect(evidence).toContain('sourceOperationId: input.sourceOperationId');
  expect(evidence).toContain("return { kind: 'replayed' }");
  expect(evidence).toContain("return { kind: 'stale' }");
  expect(evidence).toContain("return { kind: 'disabled' }");
  expect(evidence).toContain("return { ...next, skipped: true }");
  expect(evidence).toContain('pg_advisory_xact_lock');
  expect(evidence).toContain("volumeSnapshots.state} = 'ready'");
  expect(evidence).toContain('gitLogicalBytes: null');
  expect(reconciler).toContain('recordVerifiedJuicefsUsageEvidence(tx');
  expect(reconciler).toContain('markJuicefsEvidenceCleanupConfirmed(tx');
  expect(reconciler).toContain('reconcileJuicefsUsageEvidenceOutbox()');
});

test('admin and metrics expose only aggregate observe-mode health', () => {
  expect(admin).toContain('juicefsBillingEvidenceEnabled');
  expect(admin).toContain('billing_evidence_outbox_pending');
  expect(server).toContain('platinum_juicefs_billing_evidence_samples');
  expect(server).toContain('platinum_juicefs_billing_evidence_outbox_pending');
  expect(server).not.toContain('platinum_juicefs_billing_evidence_samples{org');
});
