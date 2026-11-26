// A repository's history resolves to its current name and GitHub id
// (runners/repoNames.ts): the pure resolution, with and without retired names.
import { describe, expect, test } from 'bun:test';
import { buildRepoNames, relinkRepo } from './repoNames';

const OLD = 'acme/old-name', NEW = 'acme/new-name', ID = 4242;

describe('resolution', () => {
  const rows = [
    { full_name: OLD, repo_id: ID, enabled: false, added_at: 1 },
    { full_name: NEW, repo_id: ID, enabled: true, added_at: 2 },
    { full_name: 'acme/other', repo_id: 7, enabled: true, added_at: 1 },
  ];

  test('a renamed repository: both names, with or without an id, are its current one', () => {
    const rn = buildRepoNames(rows);
    expect(rn.of(OLD)).toEqual({ repo: NEW, repoId: ID });
    expect(rn.of(OLD, ID)).toEqual({ repo: NEW, repoId: ID });
    expect(rn.of(NEW)).toEqual({ repo: NEW, repoId: ID });
    expect(rn.of('acme/unknown')).toEqual({ repo: 'acme/unknown', repoId: null });
    expect(rn.namesOf(NEW)).toEqual({ names: [OLD, NEW], ids: [ID] });
    expect(rn.nameOf(ID)).toBe(NEW);
  });

  test('without an enabled row the newest is current', () => {
    const rn = buildRepoNames(rows.map(r => ({ ...r, enabled: false })));
    expect(rn.of(OLD).repo).toBe(NEW);
  });

  test('a retired name still resolves; a name another repository took since is told apart by time', () => {
    const aliases = [{ full_name: OLD, repo_id: ID, retired_at: 100 }];
    // The old row is gone (merged); a new repository (id 9) took the old name at t=200.
    const now = [{ full_name: NEW, repo_id: ID, enabled: true, added_at: 2 }, { full_name: OLD, repo_id: 9, enabled: true, added_at: 200 }];
    const rn = buildRepoNames(now, aliases);
    expect(rn.of(OLD, null, 50)).toEqual({ repo: NEW, repoId: ID });
    expect(rn.of(OLD, null, 300)).toEqual({ repo: OLD, repoId: 9 });
    expect(rn.of(OLD, 9)).toEqual({ repo: OLD, repoId: 9 });
    // The filter for the renamed repository leaves the reused name to its new owner.
    expect(rn.namesOf(NEW)).toEqual({ names: [NEW], ids: [ID] });
    expect(rn.namesOf(OLD)).toEqual({ names: [OLD], ids: [9] });
    // Only retired: the alias.
    expect(buildRepoNames([now[0]!], aliases).of(OLD)).toEqual({ repo: NEW, repoId: ID });
  });

  test('links follow the current name', () => {
    expect(relinkRepo(`https://github.com/${OLD}/actions/runs/1/job/2`, OLD, NEW)).toBe(`https://github.com/${NEW}/actions/runs/1/job/2`);
    expect(relinkRepo('https://example.com/x', OLD, NEW)).toBe('https://example.com/x');
    expect(relinkRepo(null, OLD, NEW)).toBeNull();
  });
});
