// The pure rules of sticky disks and debug holds: which finished job's copy
// may become a disk's version, only a copy of the current version, never one
// that finished before it, and how
// long a failed job's VM is held.

import { expect, test } from 'bun:test';
import { leaseVolumeName, movedOn, newerThan, refusal } from './sticky';
import { MAX_HOLD_MINUTES, held, holdUntil } from './debugShell';

const job = (o: Partial<Parameters<typeof refusal>[1] & object> = {}) =>
  ({ repo: 'acme/app', conclusion: 'success', completedAt: new Date(0), event: 'push', headBranch: 'main', defaultBranch: 'main', ...o });

test('only a successful job of the disk\'s own repository, on its default branch, is promoted', () => {
  const l = { repo: 'acme/app' };
  expect(refusal(l, job())).toBeNull();
  expect(refusal(l, job({ repo: 'ACME/App' }))).toBeNull();
  expect(refusal(l, null)).toBe('no job ran on the VM');
  expect(refusal(l, job({ conclusion: 'failure' }))).toBe('the job ended failure');
  expect(refusal(l, job({ conclusion: 'cancelled' }))).toBe('the job ended cancelled');
  expect(refusal(l, job({ conclusion: null }))).toBe('the job ended without a conclusion');
  expect(refusal(l, job({ repo: 'acme/other' }))).toBe('the VM ran a job of acme/other, not acme/app');
});

test('the disk the default branch builds from is written only by code already on the default branch', () => {
  const l = { repo: 'acme/app' };
  // A push to the default branch, and the other trusted events run on it.
  expect(refusal(l, job())).toBeNull();
  for (const event of ['schedule', 'workflow_dispatch', 'repository_dispatch']) expect(refusal(l, job({ event }))).toBeNull();
  // A push to any other branch: whoever can push a branch would plant what main builds from.
  expect(refusal(l, job({ headBranch: 'feature' }))).toBe('a job on feature, not the default branch main');
  expect(refusal(l, job({ event: 'workflow_dispatch', headBranch: 'feature' }))).toBe('a job on feature, not the default branch main');
  expect(refusal(l, job({ headBranch: null }))).toBe('a job on an unknown branch, not the default branch main');
  // Pull requests, private repository or not, and events handling someone else's content.
  expect(refusal(l, job({ event: 'pull_request' }))).toBe('a job of event pull_request may not write the disk');
  expect(refusal(l, job({ event: 'pull_request_target' }))).toBe('a job of event pull_request_target may not write the disk');
  expect(refusal(l, job({ event: 'issue_comment' }))).toBe('a job of event issue_comment may not write the disk');
  expect(refusal(l, job({ event: 'workflow_run' }))).toBe('a job of event workflow_run may not write the disk');
  expect(refusal(l, job({ event: null }))).toBe('the job\'s event is unknown');
  // The default branch not known: nothing is promoted.
  expect(refusal(l, job({ defaultBranch: null }))).toBe('the repository\'s default branch is not known');
});

test('a copy replaces the version only if its job finished no earlier', () => {
  expect(newerThan(new Date(5), null)).toBe(true);
  expect(newerThan(new Date(5), new Date(5))).toBe(true);
  expect(newerThan(new Date(4), new Date(5))).toBe(false);
  expect(newerThan(null, new Date(5))).toBe(false);
});

test('a copy replaces the version only if it is a copy of that version (compare-and-swap on the generation)', () => {
  expect(movedOn(0, 0)).toBeNull();
  expect(movedOn(4, 4)).toBeNull();
  expect(movedOn(3, 4)).toBe('the disk moved on: this copy is of generation 3, the disk is at 4');
  expect(movedOn(1, 9)).toBe('the disk moved on: this copy is of generation 1, the disk is at 9');
  // Never ahead in practice (a copy is of a version that existed); refused all the same.
  expect(movedOn(5, 4)).toBe('the disk moved on: this copy is of generation 5, the disk is at 4');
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
