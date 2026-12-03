import { afterEach, expect, test } from 'bun:test';
import { K, __setConfigValueForTest } from '../config';
import { BROWSER_KINDS } from './image';
import { __setCurrentBrowserTemplatesForTest, currentBrowserTemplates } from './currentTemplates';

afterEach(() => { __setConfigValueForTest(K.BROWSERS_ENABLED, undefined); __setCurrentBrowserTemplatesForTest(null); });

test('with Browsers on, the current template of every kind is pinned', async () => {
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  expect((await currentBrowserTemplates()).sort()).toEqual(Object.values(BROWSER_KINDS).map((k) => k.template).sort());
});

test('with Browsers off nothing is pinned: no browser can start from them', async () => {
  __setConfigValueForTest(K.BROWSERS_ENABLED, false);
  expect(await currentBrowserTemplates()).toEqual([]);
});

test('a test override wins, whatever the flag', async () => {
  __setConfigValueForTest(K.BROWSERS_ENABLED, false);
  __setCurrentBrowserTemplatesForTest(['zz-fixture']);
  expect(await currentBrowserTemplates()).toEqual(['zz-fixture']);
});
