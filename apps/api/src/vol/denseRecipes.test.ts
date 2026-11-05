// Dense recipes are written only while every host that can mount volumes reads them.
import { afterEach, describe, expect, test } from 'bun:test';
import { allHostsReadDenseRecipes, hostRecipeSpansV, setDenseRecipesAllowed } from './denseRecipes';
import { mountPolicy } from './mounts';

const h = (volRecipeSpansV?: number, extra: Record<string, unknown> = {}) => ({ state: 'ready', volV: 15, metadata: volRecipeSpansV === undefined ? {} : { volRecipeSpansV }, ...extra });

afterEach(() => setDenseRecipesAllowed(false));

describe('dense recipe gate', () => {
  test('hostRecipeSpansV reads the heartbeat value, 0 when absent or malformed', () => {
    expect(hostRecipeSpansV(h(1))).toBe(1);
    expect(hostRecipeSpansV(h())).toBe(0);
    expect(hostRecipeSpansV({ metadata: { volRecipeSpansV: 'x' } })).toBe(0);
    expect(hostRecipeSpansV(null)).toBe(0);
  });

  test('open only when every volume host advertises the reader', () => {
    expect(allHostsReadDenseRecipes([h(1), h(1)])).toBe(true);
    expect(allHostsReadDenseRecipes([h(1), h()])).toBe(false);
    expect(allHostsReadDenseRecipes([h(0), h(1)])).toBe(false);
  });

  test('no hosts is no evidence; removed, disabled and non-volume hosts are not counted', () => {
    expect(allHostsReadDenseRecipes([])).toBe(false);
    expect(allHostsReadDenseRecipes([h(1), h(undefined, { state: 'removed' }), h(undefined, { state: 'disabled' }), h(undefined, { volV: 0 })])).toBe(true);
    expect(allHostsReadDenseRecipes([h(undefined, { volV: 0 })])).toBe(false);
  });

  test('an offline or draining host still counts: it may return on its old build', () => {
    expect(allHostsReadDenseRecipes([h(1), h(undefined, { state: 'offline' })])).toBe(false);
    expect(allHostsReadDenseRecipes([h(1), h(undefined, { state: 'draining' })])).toBe(false);
  });
});

describe('mountPolicy denseRecipes', () => {
  test('closed by default: a format 2 mount is told nothing', () => {
    expect(mountPolicy('org_x', 15, false, 2).denseRecipes).toBeUndefined();
  });

  test('open: only a format 2 mount that is not a root disk gets it', () => {
    setDenseRecipesAllowed(true);
    expect(mountPolicy('org_x', 15, false, 2).denseRecipes).toBe(true);
    expect(mountPolicy('org_x', 15, false, 1).denseRecipes).toBeUndefined();
    expect(mountPolicy('org_x', 15, true, 2).denseRecipes).toBeUndefined();
    expect(mountPolicy('org_x', 15, false, 3).denseRecipes).toBeUndefined();
  });
});
