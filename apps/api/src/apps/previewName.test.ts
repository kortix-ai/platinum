// Run: bun test src/apps/previewName.test.ts
import { expect, test } from 'bun:test';
import { isPreviewSlug, previewSlug } from './previewName';

/** What POST /v1/apps takes for a slug, before the names it keeps free. */
const LABEL = /^(?=.{1,63}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

test('a preview is named after its app and its pull request, the same every time', () => {
  const name = previewSlug({ id: 'app_1', slug: 'shop' }, 12);
  expect(name).toMatch(/^shop-pr-12-[0-9a-f]{8}$/);
  expect(previewSlug({ id: 'app_1', slug: 'shop' }, 12)).toBe(name);
});

test('only the app\'s part is cut to fit, and never to end in a hyphen', () => {
  const long = 'a'.repeat(63);
  for (const pr of [1, 12, 2_147_483_647]) {
    const name = previewSlug({ id: 'app_1', slug: long }, pr);
    expect(name).toHaveLength(63);
    expect(name).toMatch(new RegExp(`^a+-pr-${pr}-[0-9a-f]{8}$`));
    expect(name).toMatch(LABEL);
  }
  // Pull request 12 leaves 48 characters: here the cut falls behind two hyphens.
  const cut = previewSlug({ id: 'app_1', slug: `${'a'.repeat(46)}--${'b'.repeat(15)}` }, 12);
  expect(cut).toMatch(/^a{46}-pr-12-[0-9a-f]{8}$/);
});

test('two apps cut to the same name keep previews of their own, and so do two pull requests', () => {
  const stem = 'a'.repeat(60);
  const names = [previewSlug({ id: 'app_1', slug: `${stem}-x` }, 1), previewSlug({ id: 'app_2', slug: `${stem}-y` }, 1), previewSlug({ id: 'app_1', slug: `${stem}-x` }, 2)];
  expect(new Set(names).size).toBe(3);
});

test('every name a preview can get is one the create route keeps free, and no other is', () => {
  for (const slug of ['a', 'shop', 'x-pr-7', 'a'.repeat(63), `${'a'.repeat(46)}-b`]) {
    for (const pr of [1, 99, 100_000, 2_147_483_647]) expect(isPreviewSlug(previewSlug({ id: 'app_1', slug }, pr))).toBe(true);
  }
  for (const slug of ['shop', 'shop-pr-12', 'pr-12-deadbeef', 'shop-pr-12-deadbee', 'shop-pr-12-deadbeefs', 'shop-pr-0-deadbeef', 'shop-pr-x-deadbeef', 'shop-pr-12-deadbeef-2', 'shop-pr-12-notahexa']) {
    expect([slug, isPreviewSlug(slug)]).toEqual([slug, false]);
  }
});
