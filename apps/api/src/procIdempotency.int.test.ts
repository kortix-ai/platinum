// sandbox_process_idempotency_keys against real Postgres (procIdempotency.ts):
// one claim per (sandbox, caller, key), the answer recorded once, and a release
// only of a claim that never got one.
import { afterAll, expect } from 'bun:test';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { claimProcKey, recordProcStart, releaseProcKey } from './procIdempotency';

const pg = intPg(1);
const SBX = `sbx_pik_${ulid()}`;
afterAll(async () => {
  if (DB_READY) await pg`DELETE FROM sandbox_process_idempotency_keys WHERE sandbox_id = ${SBX}`;
  await pg.end();
});

dbTest('claim, replay, mismatch, pending and release', async () => {
  expect(await claimProcKey(SBX, 'key_a', 'k-00000001', 'h1')).toEqual({ kind: 'fresh' });
  expect(await claimProcKey(SBX, 'key_a', 'k-00000001', 'h1')).toEqual({ kind: 'pending' });     // no answer yet
  expect(await claimProcKey(SBX, 'key_a', 'k-00000001', 'h2')).toEqual({ kind: 'mismatch' });
  expect(await claimProcKey(SBX, 'key_b', 'k-00000001', 'h2')).toEqual({ kind: 'fresh' });       // another caller's key
  await recordProcStart(SBX, 'key_a', 'k-00000001', { handle: 'p_1', pid: 5, pty: false });
  await releaseProcKey(SBX, 'key_a', 'k-00000001');                                                // answered: kept
  expect(await claimProcKey(SBX, 'key_a', 'k-00000001', 'h1')).toEqual({ kind: 'replay', handle: 'p_1', pid: 5, pty: false });
  await releaseProcKey(SBX, 'key_b', 'k-00000001');                                                // never answered: released
  expect(await claimProcKey(SBX, 'key_b', 'k-00000001', 'h3')).toEqual({ kind: 'fresh' });
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM sandbox_process_idempotency_keys WHERE sandbox_id = ${SBX}`;
  expect(n).toBe(2);
});
