// The pure rules of sticky disks and debug holds: which finished job's copy
// may become a disk's version (one push's last job; never an older push's or an
// older fork), and how long a failed job's VM is held.

import { expect, test } from 'bun:test';
import { leaseVolumeName, newerThan, refusal, replaceRefusal, type Candidate } from './sticky';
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

test('which copy replaces the version: one push\'s last job; never an older push\'s, never an older fork', () => {
  const T = (m: number) => new Date(Date.UTC(2026, 11, 4, 10, m));
  const c = (o: Partial<Candidate>): Candidate => ({ base: 3, finishedAt: T(30), sha: 'b'.repeat(40), runAt: T(10), forkedAt: T(11), ...o });
  const version = c({ base: 3, finishedAt: T(20), sha: 'a'.repeat(40), runAt: T(5) });
  // No version yet: the first that finished after nothing (or after the last commit).
  expect(replaceRefusal(c({}), null, null)).toBeNull();
  expect(replaceRefusal(c({ finishedAt: T(1) }), null, T(2))).toBe('a job that finished later was kept');
  // A later push, forked from the version's own fork or later.
  expect(replaceRefusal(c({}), version, T(20))).toBeNull();
  expect(replaceRefusal(c({ base: 4 }), version, T(20))).toBeNull();
  // ...even when it finished first (an older push that finished later must not undo it).
  expect(replaceRefusal(c({ finishedAt: T(15) }), version, T(20))).toBeNull();
  // An older push: never, however late it finished.
  expect(replaceRefusal(c({ runAt: T(1), finishedAt: T(59) }), version, T(20)))
    .toBe(`the version is of a later run (${'a'.repeat(12)}) than this copy's (${'b'.repeat(12)})`);
  // An older fork (a standby's): never, whatever push its job is of.
  expect(replaceRefusal(c({ base: 2 }), version, T(20)))
    .toBe('the copy is older than the disk\'s version: it was forked from generation 2, the version from 3');
  // The same commit (one push's jobs): the last to finish, whatever version
  // it forked since that commit's first run started.
  expect(replaceRefusal(c({ sha: 'a'.repeat(40), base: 1 }), version, T(20))).toBeNull();
  // ...but not a fork made before then (a VM left idle by an earlier push that
  // ran this push's job): it can be many versions old.
  expect(replaceRefusal(c({ sha: 'a'.repeat(40), base: 1, forkedAt: T(4) }), version, T(20)))
    .toBe('the copy is older than the disk\'s version: it was forked from generation 1 before this commit\'s first run started, the version from 3');
  expect(replaceRefusal(c({ sha: 'a'.repeat(40), base: 1, forkedAt: null }), version, T(20)))
    .toBe('the copy is older than the disk\'s version: it was forked from generation 1 before this commit\'s first run started, the version from 3');
  // A fork that old but of the version's own generation or later is still one of this push's.
  expect(replaceRefusal(c({ sha: 'a'.repeat(40), base: 3, forkedAt: T(4) }), version, T(20))).toBeNull();
  expect(replaceRefusal(c({ sha: 'a'.repeat(40), finishedAt: T(19) }), version, T(20))).toBe('a job of the same commit that finished later was kept');
  // Commit or push not known: the last to finish, from no older a fork.
  expect(replaceRefusal(c({ sha: null }), version, T(20))).toBeNull();
  expect(replaceRefusal(c({ runAt: null, finishedAt: T(19) }), version, T(20))).toBe('a job that finished later was kept');
  expect(replaceRefusal(c({ sha: null, base: 2 }), version, T(20)))
    .toBe('the copy is older than the disk\'s version: it was forked from generation 2, the version from 3');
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
