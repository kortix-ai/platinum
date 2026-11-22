// The pure rules of sticky disks and debug holds: which finished job's copy
// may become a disk's version, last-writer-wins by completion time, and how
// long a failed job's VM is held.

import { expect, test } from 'bun:test';
import { leaseVolumeName, newerThan, refusal } from './sticky';
import { MAX_HOLD_MINUTES, held, holdUntil } from './debugShell';

const job = (o: Partial<Parameters<typeof refusal>[1] & object> = {}) =>
  ({ repo: 'acme/app', conclusion: 'success', completedAt: new Date(0), event: 'push', repoPrivate: true, ...o });

test('only a successful job of the disk\'s own repository that may write the cache is promoted', () => {
  const l = { repo: 'acme/app' };
  expect(refusal(l, job())).toBeNull();
  expect(refusal(l, job({ repo: 'ACME/App' }))).toBeNull();
  expect(refusal(l, null)).toBe('no job ran on the VM');
  expect(refusal(l, job({ conclusion: 'failure' }))).toBe('the job ended failure');
  expect(refusal(l, job({ conclusion: 'cancelled' }))).toBe('the job ended cancelled');
  expect(refusal(l, job({ conclusion: null }))).toBe('the job ended without a conclusion');
  expect(refusal(l, job({ repo: 'acme/other' }))).toBe('the VM ran a job of acme/other, not acme/app');
  // A private repository's pull requests write; a public one's never do.
  expect(refusal(l, job({ event: 'pull_request' }))).toBeNull();
  expect(refusal(l, job({ event: 'pull_request_target', repoPrivate: false }))).toBe('a pull_request_target job of a public repository');
  expect(refusal(l, job({ event: 'push', repoPrivate: false }))).toBeNull();
  expect(refusal(l, job({ event: null, repoPrivate: false }))).toBe('the job\'s event is unknown and the repository is public');
});

test('a copy replaces the version only if its job finished no earlier', () => {
  expect(newerThan(new Date(5), null)).toBe(true);
  expect(newerThan(new Date(5), new Date(5))).toBe(true);
  expect(newerThan(new Date(4), new Date(5))).toBe(false);
  expect(newerThan(null, new Date(5))).toBe(false);
});

test('a lease\'s volume name is a valid volume name, known before the fork exists', () => {
  expect(leaseVolumeName('rsl_01JABCDEFGHJKMNPQRSTVWXYZ0')).toBe('runner-sticky-01jabcdefghjkmnpqrstvwxyz0');
});

test('a failed or timed-out job\'s VM is held for the repository\'s minutes, capped', () => {
  const end = new Date('2026-11-22T10:00:00Z');
  expect(holdUntil({ conclusion: 'failure', completedAt: end }, 15)?.toISOString()).toBe('2026-11-22T10:15:00.000Z');
  expect(holdUntil({ conclusion: 'timed_out', completedAt: end }, 5)?.toISOString()).toBe('2026-11-22T10:05:00.000Z');
  expect(holdUntil({ conclusion: 'failure', completedAt: end }, 600)?.getTime()).toBe(end.getTime() + MAX_HOLD_MINUTES * 60_000);
  expect(holdUntil({ conclusion: 'success', completedAt: end }, 15)).toBeNull();
  expect(holdUntil({ conclusion: 'cancelled', completedAt: end }, 15)).toBeNull();
  expect(holdUntil({ conclusion: 'failure', completedAt: end }, 0)).toBeNull();
  expect(holdUntil({ conclusion: 'failure', completedAt: null }, 15)).toBeNull();
  expect(held({ holdUntil: new Date(end.getTime() + 1) }, end.getTime())).toBe(true);
  expect(held({ holdUntil: end }, end.getTime())).toBe(false);
  expect(held({ holdUntil: null }, end.getTime())).toBe(false);
});
