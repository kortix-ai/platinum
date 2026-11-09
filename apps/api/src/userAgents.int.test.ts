import { afterAll, expect } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { dbTest, DB_READY, isDisposableTestDatabaseUrl } from './test/integration';
import { url } from './db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE } from './db/global';
import { userAgents } from './db/schema';
import { createUserAgentCollector } from './userAgents';
import { writeUserAgentObservations } from './userAgentTelemetry';

// These are owned synthetic fixtures only; never inspect existing observations.
const fixture = `AuthorizedSyntheticBot-${randomUUID()}`;
const long = `${fixture}/1.0 (${'opaque '.repeat(10_000)}contact: operator@example.com)`;
const differentCase = long.toLowerCase();
const fingerprints = [long, differentCase].map((raw) => createHash('sha256').update(raw).digest('hex'));
const disposable = isDisposableTestDatabaseUrl(url) && !GLOBAL_DB_IS_SEPARATE;

afterAll(async () => {
  if (DB_READY && disposable) await dbGlobal.delete(userAgents).where(inArray(userAgents.fingerprint, fingerprints));
});

dbTest('real global upsert preserves complete long values and merges counts/timestamps across independent collectors', async () => {
  expect(disposable).toBe(true);
  let firstNow = Date.parse('2026-11-01T12:00:00.000Z');
  let secondNow = Date.parse('2026-10-31T12:00:00.000Z');
  const first = createUserAgentCollector({ intervalMs: 0, now: () => firstNow, write: writeUserAgentObservations });
  const second = createUserAgentCollector({ intervalMs: 0, now: () => secondNow, write: writeUserAgentObservations });
  first.observe(long);
  firstNow = Date.parse('2026-11-03T12:00:00.000Z');
  first.observe(long);
  await first.flush();
  expect(first.stats().errors).toBe(0);
  second.observe(long); // Older arrival from an independent process.
  second.observe(differentCase);
  await second.flush();
  expect(second.stats().errors).toBe(0);
  secondNow = Date.parse('2026-11-05T12:00:00.000Z');
  second.observe(long);
  first.observe(long);
  await Promise.all([first.flush(), second.flush()]);
  expect(first.stats().retainedEntries).toBe(0);
  expect(second.stats().retainedEntries).toBe(0);
  const rows = await dbGlobal.select().from(userAgents).where(inArray(userAgents.fingerprint, fingerprints));
  expect(rows).toHaveLength(2);
  const exact = rows.find((row) => row.fingerprint === fingerprints[0]);
  expect(exact?.rawUserAgent).toBe(long);
  expect(exact?.observationCount).toBe(5n);
  expect(exact?.firstSeen.toISOString()).toBe('2026-10-31T12:00:00.000Z');
  expect(exact?.lastSeen.toISOString()).toBe('2026-11-05T12:00:00.000Z');
  const lower = rows.find((row) => row.fingerprint === fingerprints[1]);
  expect(lower?.rawUserAgent).toBe(differentCase);
  expect(lower?.observationCount).toBe(1n);
});
