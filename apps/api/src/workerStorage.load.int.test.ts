import { test } from 'bun:test';
import { dbTest } from './test/integration';

// Keep separate from workerStorage.int.test.ts: that suite deliberately replaces
// the key-status lookup; this contract must use actual bearer and DB revocation.
const endpoint = process.env.PT_INT_S3_ENDPOINT;
if (endpoint) {
  process.env.PT_S3_ENDPOINT = endpoint;
  process.env.PT_S3_BUCKET = process.env.PT_INT_S3_BUCKET ?? 'pt-int';
  process.env.PT_S3_ACCESS_KEY = process.env.PT_INT_S3_ACCESS_KEY ?? '';
  process.env.PT_S3_SECRET_KEY = process.env.PT_INT_S3_SECRET_KEY ?? '';
  process.env.PT_S3_REGION = process.env.PT_INT_S3_REGION ?? 'us-east-1';
  // Delayed fixture loading is intentional: storage modules read PT_S3_* at
  // initialization, after this suite has selected its owned integration S3.
  const { workerStorageLoadContract } = await import('./test/workerStorageLoad');
  dbTest('signed HTTP storage isolates competing exact-byte writes, one CAS winner, expiry, revocation and scoped cleanup', async () => {
    await workerStorageLoadContract();
  }, 100_000);
} else {
  test.skip('SKIP: PT_INT_S3_ENDPOINT not set — signed Worker storage under competing writes', () => {});
}
