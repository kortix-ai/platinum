import { afterEach, expect, test } from 'bun:test';
import { K, __setConfigValueForTest } from '../config';
import { BROWSER_KINDS } from './image';
import { __setCurrentBrowserTemplatesForTest, currentBrowserTemplates, warmBrowserTemplates } from './currentTemplates';

const real = Object.values(BROWSER_KINDS).map((k) => k.template).sort();
afterEach(() => { __setConfigValueForTest(K.BROWSERS_ENABLED, undefined); __setCurrentBrowserTemplatesForTest(null); });

test('with Browsers on, the current template of every kind is kept warm and never reaped', async () => {
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  expect((await warmBrowserTemplates()).sort()).toEqual(real);
  expect((await currentBrowserTemplates()).sort()).toEqual(real);
});

test('with Browsers off their warm images age out, but they are still never reaped as unused', async () => {
  __setConfigValueForTest(K.BROWSERS_ENABLED, false);
  expect(await warmBrowserTemplates()).toEqual([]);
  expect((await currentBrowserTemplates()).sort()).toEqual(real);
});

test('a test override wins, whatever the flag', async () => {
  __setConfigValueForTest(K.BROWSERS_ENABLED, false);
  __setCurrentBrowserTemplatesForTest(['zz-fixture']);
  expect(await warmBrowserTemplates()).toEqual(['zz-fixture']);
  expect(await currentBrowserTemplates()).toEqual(['zz-fixture']);
});
