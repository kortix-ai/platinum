import { test, expect, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

test('a done eviction that waited reports its wait; an idle one, a failure or another op reports none', async () => {
  const { templateEvictDeferral } = await import('./buildRetry');
  expect(templateEvictDeferral('template.evict', { evicted: 'org__template', deferredMs: 1834 })).toEqual({ deferredMs: 1834, name: 'org__template' });
  expect(templateEvictDeferral('template.evict', { evicted: 'org__template', deferredMs: 0.4 })).toEqual({ deferredMs: 1, name: 'org__template' });
  expect(templateEvictDeferral('template.evict', { evicted: 'org__template' })).toBeNull();
  expect(templateEvictDeferral('template.evict', { evicted: 'org__template', deferredMs: 0 })).toBeNull();
  expect(templateEvictDeferral('template.evict', { evicted: 'org__template', deferredMs: '900' })).toBeNull();
  expect(templateEvictDeferral('template.evict', null)).toBeNull();
  expect(templateEvictDeferral('template.materialize', { deferredMs: 900 })).toBeNull();
});

test('the completion route records template_evict_deferred for a finalized done eviction, naming its command', () => {
  // The giga check template.delete_during_materialize passes only on this event. Recorded before the
  // duplicate return, a redelivered completion would write it twice; inside the failed branch, never.
  const src = readFileSync(join(import.meta.dir, 'api/hosts.ts'), 'utf8');
  const duplicate = src.indexOf('if (duplicateRace) return');
  const at = src.indexOf("body.status === 'done' ? templateEvictDeferral(origCmd.op, body.result)");
  const failed = src.indexOf("if (origCmd && body.status === 'failed')", duplicate);
  expect(duplicate).toBeGreaterThan(-1);
  expect(at).toBeGreaterThan(duplicate);
  expect(failed).toBeGreaterThan(at);
  const block = src.slice(at, failed);
  expect(block).toContain("kind: 'template_evict_deferred', severity: 'info'");
  expect(block).toContain('commandId: origCmd.id');
  expect(block).toContain('deferredMs: evictDeferral.deferredMs');
});
