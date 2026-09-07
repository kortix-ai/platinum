import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { readMigrationFiles } from 'drizzle-orm/migrator';

const folder = new URL('../../drizzle/migrations/', import.meta.url).pathname;
const journal = JSON.parse(readFileSync(`${folder}meta/_journal.json`, 'utf8'));
const migrations = readMigrationFiles({ migrationsFolder: folder });

test('request migrations follow main without reserving slots for unmerged branches', () => {
  expect(journal.entries[69].tag).toBe('0069_sandbox_worker');
  expect(journal.entries[70]).toMatchObject({ idx: 70, tag: '0070_request_watermarks', when: 1788735610822 });
  expect(journal.entries[71]).toMatchObject({ idx: 71, tag: '0071_request_policy_identity', when: 1788814428259 });
  for (let i = 1; i < journal.entries.length; i++) {
    expect(journal.entries[i].when).toBeGreaterThan(journal.entries[i - 1].when);
  }
  // Do not make already-applied drafts execute again by changing SQL or time.
  expect(migrations[70].hash).toBe('4974eed9edf2db5f642b76b8d81f04af944a15533e12988ecc8410a23a676172');
  expect(migrations[71].hash).toBe('0b93a6b3f1be054743e5050a5c03aaa3e9b63086ceeb923a8a0a80e7662cb640');
  const receipt = JSON.parse(readFileSync(`${folder}meta/0070_snapshot.json`, 'utf8'));
  const policy = JSON.parse(readFileSync(`${folder}meta/0071_snapshot.json`, 'utf8'));
  expect(policy.prevId).toBe(receipt.id);
  expect(policy.tables['public.billing_request_watermarks'].columns.accumulators_enabled.type).toBe('boolean');
  expect(policy.tables['public.billing_request_watermarks'].columns.enforced.type).toBe('boolean');
});
