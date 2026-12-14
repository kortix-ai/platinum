import { test, expect, mock } from 'bun:test';
mock.module('./db/client', () => ({ db: {}, sql: {}, url: '' }));
const { enqueueHostCommand } = await import('./hostCommandPolicy');
const { __setConfigValueForTest, cfgBool, K } = await import('./config');

test('Git build enqueues take the default-off reason switch, overriding retries; sibling builds do not', async () => {
  expect(cfgBool(K.GIT_CLONE_FAILURE_REASON)).toBe(false);
  try {
    for (const enabled of [false, true, false]) {
      __setConfigValueForTest(K.GIT_CLONE_FAILURE_REASON, enabled);
      for (const op of ['template.build_from_git', 'template.build_from_context', 'template.build_from_image', 'template.build_from_spec']) {
        let inserted: { payload?: unknown } = {};
        const tx = {
          insert: () => ({ values: async (v: { payload?: unknown }) => { inserted = v; } }),
          execute: async () => { throw new Error('host-scoped enqueue must not read sandbox'); },
        };
        const payload = { templateId: 'tpl_synthetic', repo: 'https://example.invalid/repo', gitCloneFailureReason: !enabled };
        await enqueueHostCommand({ hostId: 'host_synthetic', op, payload }, tx);
        expect(inserted.payload).toEqual(op === 'template.build_from_git' ? { ...payload, gitCloneFailureReason: enabled } : payload);
      }
    }
  } finally { __setConfigValueForTest(K.GIT_CLONE_FAILURE_REASON, false); }
});
