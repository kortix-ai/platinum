import { test, expect, mock } from 'bun:test';
mock.module('./db/client', () => ({ db: {}, sql: {}, url: '' }));
const { enqueueHostCommand } = await import('./hostCommandPolicy');
const { __setConfigValueForTest, cfgBool, K } = await import('./config');

test('all eviction enqueues carry the default-off flag, overriding copied payloads', async () => {
  expect(cfgBool(K.TEMPLATE_EVICTION_SERIALIZED)).toBe(false);
  try {
    for (const enabled of [false, true, false]) {
      __setConfigValueForTest(K.TEMPLATE_EVICTION_SERIALIZED, enabled);
      for (const name of ['org__template', 'renamed-template']) {
        let inserted: any;
        const tx = { insert: () => ({ values: async (v: any) => { inserted = v; } }), execute: async () => { throw new Error('host-scoped enqueue must not read sandbox'); } };
        await enqueueHostCommand({ hostId: 'host_synthetic', op: 'template.evict', payload: { name, serializeTemplateEviction: !enabled } }, tx);
        expect(inserted.payload).toEqual({ name, serializeTemplateEviction: enabled });
      }
    }
  } finally { __setConfigValueForTest(K.TEMPLATE_EVICTION_SERIALIZED, false); }
});

test('a busy eviction is severity-only deferred, not terminal-benign; real disk errors still page', async () => {
  const { isDeferredDeleteFailure, isBenignCommandFailure } = await import('./buildRetry');
  const busy = 'template.evict deferred: materialize in flight: context deadline exceeded';
  expect(isDeferredDeleteFailure('template.evict', busy)).toBe(true);
  expect(isBenignCommandFailure('template.evict', busy)).toBe(false);
  expect(isDeferredDeleteFailure('template.evict', 'permission denied')).toBe(false);
  expect(isDeferredDeleteFailure('sandbox.exec', busy)).toBe(false);
});
