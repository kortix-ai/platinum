// flags.template_hot_refine (host-agent template_hot_refine.go): off (0) by default, a whole number of restores up to
// 8, sent on the restore_clone payload as hotRefine only while it is on, so every other restore's payload is as it was.
//
// Run: cd apps/api && bun test src/templateHotRefineFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setConfigValueForTest, configValidationError, K, REGISTRY, templateHotRefinePayload } from './config';

afterEach(() => { __setConfigValueForTest(K.TEMPLATE_HOT_REFINE, undefined); });

test('off by default: no hotRefine on the payload', () => {
  expect(REGISTRY[K.TEMPLATE_HOT_REFINE]?.default).toBe(0);
  expect(templateHotRefinePayload()).toEqual({});
});

test('a number of restores while on, sent as hotRefine', () => {
  __setConfigValueForTest(K.TEMPLATE_HOT_REFINE, 3);
  expect(templateHotRefinePayload()).toEqual({ hotRefine: 3 });
  __setConfigValueForTest(K.TEMPLATE_HOT_REFINE, 0);
  expect(templateHotRefinePayload()).toEqual({});
});

test('the flag takes whole numbers 0..8 only', () => {
  const def = REGISTRY[K.TEMPLATE_HOT_REFINE]!;
  expect(configValidationError(def, 2)).toBeNull();
  expect(configValidationError(def, 9)).not.toBeNull();
  expect(configValidationError(def, 1.5)).not.toBeNull();
  expect(configValidationError(def, -1)).not.toBeNull();
});

test('the restore_clone payload carries it and the host agent reads that field', () => {
  const sbx = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  expect(sbx).toContain('...templateHotRefinePayload(),');
  const agent = readFileSync(join(import.meta.dir, '../../../hosts/host-agent/cmd/host-agent/main.go'), 'utf8');
  expect(agent).toContain('HotRefine int `json:"hotRefine,omitempty"`');
});
