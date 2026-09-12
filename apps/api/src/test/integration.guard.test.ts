// THE GUARD IN FRONT OF A DESTRUCTIVE TEST WRITE.
//
// Three integration suites (reconciler.backup-first, reconciler.backupwedge,
// reconciler.backup-failure-backoff) have to park EVERY sandbox's
// backup_interval_min at 0 before they can prove "only my fixture was claimed".
// Against CI that is free — the api-int job's postgres:16 service is a tmpfs
// container thrown away with the job. Against a developer's DATABASE_URL it
// silently opts every pre-existing sandbox out of continuous backup, and it has
// already happened here: 456 sandboxes left at backup_interval_min = 0 on this
// repo's local dev Postgres, i.e. a whole local fleet quietly removed from the
// durability mechanism those very suites exist to protect.
//
// So the sweep now runs only against a database that is OBVIOUSLY disposable.
// This file exists because a guard is worth exactly what its predicate is worth,
// and this one has no other coverage — an over-permissive answer here has no
// symptom at all until someone's data is gone.
//
// Pure-function assertions only: no DB is needed to decide whether a URL is safe.

import { test, expect, describe } from 'bun:test';
import { isDisposableTestDatabaseUrl } from './integration';

describe('a disposable database is recognised', () => {
  test('CI: the api-int service container (loopback AND a *_test name)', () => {
    // tests.yml, api-int job.
    expect(isDisposableTestDatabaseUrl('postgres://platinum:platinum@localhost:5432/platinum_test')).toBe(true);
  });

  test('a local dev Postgres on either loopback spelling', () => {
    expect(isDisposableTestDatabaseUrl('postgres://u:p@127.0.0.1:5432/platinum')).toBe(true);
    expect(isDisposableTestDatabaseUrl('postgres://u:p@localhost:5432/platinum')).toBe(true);
    expect(isDisposableTestDatabaseUrl('postgres://u:p@[::1]:5432/platinum')).toBe(true);
  });

  test('a remote host is allowed ONLY when the database name says test', () => {
    expect(isDisposableTestDatabaseUrl('postgres://u:p@db.example.com:5432/platinum_test')).toBe(true);
    expect(isDisposableTestDatabaseUrl('postgres://u:p@db.example.com:5432/test')).toBe(true);
    expect(isDisposableTestDatabaseUrl('postgres://u:p@db.example.com:5432/test_platinum')).toBe(true);
  });
});

describe('anything not proven disposable is refused', () => {
  test('a managed remote database is refused', () => {
    // The shape that matters. Nothing about this URL is unusual, which is the
    // point: the guard must refuse by default, not recognise danger.
    expect(isDisposableTestDatabaseUrl('postgres://u:p@aws.connect.psdb.cloud:5432/platinum')).toBe(false);
    expect(isDisposableTestDatabaseUrl('postgresql://u:p@10.0.0.4:5432/platinum')).toBe(false);
  });

  test('a hostname that merely CONTAINS a safe word is not a safe host', () => {
    // "localhost" as a substring, and a database whose name only embeds "test"
    // inside a longer word, are both how a fail-closed check turns fail-open.
    expect(isDisposableTestDatabaseUrl('postgres://u:p@notlocalhost.example.com:5432/platinum')).toBe(false);
    expect(isDisposableTestDatabaseUrl('postgres://u:p@db.example.com:5432/latest')).toBe(false);
    expect(isDisposableTestDatabaseUrl('postgres://u:p@db.example.com:5432/contested')).toBe(false);
  });

  test('an unparsable or empty URL is refused, never assumed safe', () => {
    expect(isDisposableTestDatabaseUrl('')).toBe(false);
    expect(isDisposableTestDatabaseUrl('not a url')).toBe(false);
  });
});
