import { expect, test } from 'bun:test';
import { githubInstallStateHash, newGithubInstallState } from './githubInstallState';

test('GitHub install state is random, opaque, and stored only as a hash', () => {
  const first = newGithubInstallState();
  const second = newGithubInstallState();
  expect(first).not.toBe(second);
  expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(githubInstallStateHash(first)).toMatch(/^[a-f0-9]{64}$/);
  expect(githubInstallStateHash(first)).not.toContain(first);
});
