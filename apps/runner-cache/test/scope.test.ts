import { describe, expect, test } from 'bun:test';
import { decideWrite, lookupPlan, parseAc, readScopes, writeScope } from '../src/scope.ts';

describe('ac claim', () => {
  test('parses the JSON-string form GitHub uses, in token order', () => {
    const ac = parseAc(JSON.stringify([{ Scope: 'refs/heads/feat', Permission: 3 }, { Scope: 'refs/heads/main', Permission: 1 }]));
    expect(readScopes(ac)).toEqual(['refs/heads/feat', 'refs/heads/main']);
    expect(writeScope(ac)).toBe('refs/heads/feat');
  });
  test('garbage is no scopes at all', () => {
    expect(parseAc('not json')).toEqual([]);
    expect(parseAc({})).toEqual([]);
    expect(parseAc([{ Scope: 5 }, null, 'x'])).toEqual([]);
  });
  test('write-only and read-only bits are honoured', () => {
    const ac = parseAc([{ Scope: 'a', Permission: 2 }, { Scope: 'b', Permission: 1 }]);
    expect(readScopes(ac)).toEqual(['b']);
    expect(writeScope(ac)).toBe('a');
  });
});

describe('lookup order is GitHub\'s', () => {
  test('scope-major: key exact, key prefix, then each restore key exact+prefix; then next scope', () => {
    const plan = lookupPlan(['refs/heads/feat', 'refs/heads/main'], 'k-abc', ['k-', 'x-']);
    expect(plan.map(s => `${s.scope}:${s.key}:${s.mode}`)).toEqual([
      'refs/heads/feat:k-abc:exact', 'refs/heads/feat:k-abc:prefix',
      'refs/heads/feat:k-:exact', 'refs/heads/feat:k-:prefix',
      'refs/heads/feat:x-:exact', 'refs/heads/feat:x-:prefix',
      'refs/heads/main:k-abc:exact', 'refs/heads/main:k-abc:prefix',
      'refs/heads/main:k-:exact', 'refs/heads/main:k-:prefix',
      'refs/heads/main:x-:exact', 'refs/heads/main:x-:prefix',
    ]);
  });
});

describe('write trust gate', () => {
  const pr = parseAc([{ Scope: 'refs/pull/7/merge', Permission: 3 }, { Scope: 'refs/heads/main', Permission: 1 }]);
  const main = parseAc([{ Scope: 'refs/heads/main', Permission: 3 }]);
  test('a PR (even a fork) may write its own PR scope, unenriched', () => {
    expect(decideWrite(pr, { repoId: 1, headRepoId: 2, event: 'pull_request' }, false)).toEqual({ allow: true, scope: 'refs/pull/7/merge', trusted: false });
  });
  test('branch scope needs an enriched binding (fails closed)', () => {
    const d = decideWrite(main, { repoId: 1 }, false);
    expect(d.allow).toBe(false);
    if (!d.allow) { expect(d.pending).toBe(true); expect(d.message.startsWith('cache write denied:')).toBe(true); }
  });
  test('trusted events from the repo itself may write branch scope', () => {
    for (const ev of ['push', 'schedule', 'workflow_dispatch', 'merge_group', 'repository_dispatch', 'release']) {
      expect(decideWrite(main, { repoId: 1, headRepoId: 1, event: ev }, true).allow).toBe(true);
    }
  });
  test('pull_request_target / workflow_run / issue_comment never write shared scopes', () => {
    for (const ev of ['pull_request_target', 'workflow_run', 'issue_comment', 'pull_request', 'something_new']) {
      expect(decideWrite(main, { repoId: 1, headRepoId: 1, event: ev }, true).allow).toBe(false);
    }
  });
  test('a known head repository must be the base repository; an unknown one rests on the event', () => {
    expect(decideWrite(main, { repoId: 1, headRepoId: 2, event: 'push' }, true).allow).toBe(false);
    // Every trusted event runs on the base repository's own refs.
    expect(decideWrite(main, { repoId: 1, headRepoId: null, event: 'push' }, true).allow).toBe(true);
    expect(decideWrite(main, { repoId: 1, headRepoId: null, event: 'pull_request_target' }, true).allow).toBe(false);
  });
  test('no writable scope', () => {
    expect(decideWrite(parseAc([{ Scope: 'refs/heads/main', Permission: 1 }]), { repoId: 1, headRepoId: 1, event: 'push' }, true).allow).toBe(false);
  });
});
