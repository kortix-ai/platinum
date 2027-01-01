// Which pushes are left out (watchPaths.ts). Over the routes, with the release a push does or does not make:
// watchPaths.int.test.ts. Run: bun test src/apps/watchPaths.test.ts
import { expect, test } from 'bun:test';
import { WatchPathsZ, pushedFiles, skips } from './watchPaths';

const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(40)) as [string, string, string, string];
const commit = (id: string, over: object = {}) => ({ id, added: [], removed: [], modified: [], ...over });
const push = (before: string, after: string, commits: object[], over: object = {}) => ({ before, after, forced: false, commits, ...over });

test('a path is a folder or a file from the top of the repository, however it is written', () => {
  expect(WatchPathsZ.parse(['apps/web', '/packages/ui/', './go.mod', 'apps/web/**', 'app/[id]'])).toEqual(['apps/web', 'packages/ui', 'go.mod', 'app/[id]']);
  expect([WatchPathsZ.parse([]), WatchPathsZ.parse(undefined)]).toEqual([[], undefined]);
  for (const bad of ['', '/', '.', './', '**', '*.ts', '!docs', 'apps/*/src', '../web', 'apps/../web', 'a//b', 'x'.repeat(201)]) expect([bad, WatchPathsZ.safeParse([bad]).success]).toEqual([bad, false]);
  expect(WatchPathsZ.safeParse(Array.from({ length: 21 }, (_, i) => `p${i}`)).success).toBe(false);
});

test('the files of a push are those of all its commits, and not known unless the delivery says every one', () => {
  expect(pushedFiles(push(A, C, [commit(B, { added: ['x'], removed: ['y'] }), commit(C, { modified: ['x', 'z'] })]))).toEqual(['x', 'y', 'z']);
  const many = Array.from({ length: 300 }, (_, i) => `f${i}`);
  for (const [why, p] of Object.entries({
    'forced': push(A, B, [commit(B)], { forced: true }), 'not said whether forced': push(A, B, [commit(B)], { forced: undefined }),
    'a long delivery, cut before its commits': { before: A, after: B, forced: false }, 'none named': push(A, B, []), 'its last commit is not named': push(A, C, [commit(B)]),
    'more commits than are named': push(A, B, [commit(B), ...Array.from({ length: 2047 }, () => commit(C))]),
    'a commit with too many files': push(A, B, [commit(B, { modified: many })]), 'a commit with no list': push(A, B, [{ id: B }]), 'nothing': undefined,
  })) expect([why, pushedFiles(p)]).toEqual([why, null]);
});

test('a push is left out when it follows what the app runs and touches none of its paths', () => {
  const app = (skippedPush: any = null, watchPaths: string[] | null = ['apps/web', 'go.mod']) => ({ watchPaths, skippedPush });
  const at = (sha: string) => ({ sha, branch: 'main', message: 'one\n\ntwo', author: 'ada' });
  const says = (a: ReturnType<typeof app>, p: any, release: string | undefined, sha = p.after) => skips(a, p, at(sha), release);
  const docs = (id: string) => commit(id, { modified: ['docs/a.md', 'apps/website/x', 'sub/go.mod'] });
  const first = says(app(), push(A, B, [docs(B)]), A);
  expect(first).toEqual({ sha: B, message: 'one', author: 'ada', files: 3, at: expect.any(String), release: A });
  // The next one, and the same one told twice.
  expect(says(app(first), push(B, C, [docs(C)]), A)?.sha).toBe(C);
  expect(says(app(first), push(A, B, [docs(B)]), A)).toEqual(first);
  for (const [why, got] of Object.entries({
    'no paths': says(app(null, null), push(A, B, [docs(B)]), A), 'a file in a folder': says(app(), push(A, B, [commit(B, { added: ['apps/web/a/b.ts'] })]), A),
    'the file itself': says(app(), push(A, B, [commit(B, { removed: ['go.mod'] })]), A), 'one commit of two': says(app(), push(A, C, [commit(B, { modified: ['go.mod'] }), docs(C)]), A),
    'no file at all': says(app(), push(A, B, [commit(B)]), A), 'begins after a push that nobody looked at': says(app(), push(B, C, [docs(C)]), A),
    'left out after another release': says(app(first), push(B, C, [docs(C)]), D), 'the app runs no release': says(app(), push(A, B, [docs(B)]), undefined),
    'the branch is further already': says(app(), push(A, B, [docs(B)]), A, C), 'forced': says(app(), push(A, B, [docs(B)], { forced: true }), A),
  })) expect([why, got]).toEqual([why, null]);
});
