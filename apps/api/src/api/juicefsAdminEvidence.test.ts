import { expect, test } from 'bun:test';
import { redactedJuicefsEvidence } from './admin';

const adminSource = await Bun.file(new URL('./admin.ts', import.meta.url)).text();
const hostsSource = await Bun.file(new URL('./hosts.ts', import.meta.url)).text();
const reconcilerSource = await Bun.file(new URL('../reconciler.ts', import.meta.url)).text();
const schemaSource = await Bun.file(new URL('../db/schema.ts', import.meta.url)).text();
const migrationSource = await Bun.file(new URL('../../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();

test('exact Development evidence proof exposes only bounded delivery state', () => {
  expect(redactedJuicefsEvidence('volume', 1, 'delivered')).toEqual({
    kind: 'volume', present: true, sample_count: 1, outbox_state: 'delivered', delivered: true,
  });
  expect(redactedJuicefsEvidence('git', 0, null)).toEqual({
    kind: 'git', present: false, sample_count: 0, outbox_state: null, delivered: false,
  });
  // A malformed query result stays unavailable rather than turning an
  // untrusted aggregate into an affirmative fixture proof.
  expect(redactedJuicefsEvidence('volume', 2, 'unknown')).toEqual({
    kind: 'volume', present: false, sample_count: 2, outbox_state: null, delivered: false,
  });
  expect(redactedJuicefsEvidence('git', -1, 'pending')).toEqual({
    kind: 'git', present: false, sample_count: 0, outbox_state: 'pending', delivered: false,
  });
});

test('Admin evidence lookup stays redacted and is isolated from public routes', () => {
  const start = adminSource.indexOf(".get('/juicefs/evidence.json'");
  const end = adminSource.indexOf(".put('/juicefs/flags'", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const endpoint = adminSource.slice(start, end);
  expect(endpoint).toContain('juicefs_usage_evidence_samples');
  expect(endpoint).toContain('juicefs_git_usage_evidence_samples');
  expect(endpoint).toContain('source_operation_id');
  expect(endpoint).toContain('outbox_state');
  expect(endpoint).toContain('redactedJuicefsEvidence');
  expect(endpoint).not.toMatch(/logical_bytes|logical_inodes|declared_quota|metadata_url|s3_|endpoint|bucket|prefix|path/i);
});

test('storage identity is a validated hash-only host/bootstrap audit field', () => {
  expect(migrationSource).toContain('juicefs_storage_identity_hash');
  expect(migrationSource).toContain('storage_identity_hash');
  expect(migrationSource).toContain("'^[0-9a-f]{64}$'");
  expect(migrationSource).not.toMatch(/meta_url|s3_secret|access_key|secret_key/i);
  expect(schemaSource).toContain("juicefsStorageIdentityHash: text('juicefs_storage_identity_hash')");
  expect(schemaSource).toContain("storageIdentityHash: text('storage_identity_hash')");
  expect(hostsSource).toContain('juicefsStorageIdentityHash: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional()');
  expect(reconcilerSource).toContain('storageIdentityHash: r.storageIdentityHash');
  expect(reconcilerSource).toContain('storageIdentityHash, leaseId: null');
  const projection = adminSource.slice(adminSource.indexOf(".get('/juicefs.json'"), adminSource.indexOf(".get('/juicefs/evidence.json'"));
  expect(projection).toContain('juicefs_storage_identity_hash');
  expect(projection).toContain('storage_identity_hash: bootstrap.storageIdentityHash ?? null');
  expect(projection).toContain('const storageIdentityHash = typeof host.juicefs_storage_identity_hash');
  expect(projection).toContain('storage_identity_hash: storageIdentityHash');
  expect(projection).toContain("compatibility = 'storage_mismatched'");
  expect(projection).toContain('!expectedStorageIdentityHash || !storageIdentityHash');
});
