// inlineCreateMayRestore (inlineRestore.ts): a create with env or secrets from an inline-image template cold-boots.
import { describe, expect, test } from 'bun:test';
import { inlineCreateMayRestore } from './inlineRestore';

describe('inlineCreateMayRestore', () => {
  test('an inline-image template restores only for a create with no env and no secrets', () => {
    expect(inlineCreateMayRestore('inline-c550191dcd2ea343-g6', 0, 0)).toBe(true);
    expect(inlineCreateMayRestore('inline-c550191dcd2ea343-g6', 1, 0)).toBe(false);
    expect(inlineCreateMayRestore('inline-c550191dcd2ea343-g6', 0, 2)).toBe(false);
  });
  test('every other template is unchanged, env or not', () => {
    expect(inlineCreateMayRestore('pt-base', 3, 1)).toBe(true);
    expect(inlineCreateMayRestore('node22-bench-8c16g', 0, 0)).toBe(true);
  });
});
