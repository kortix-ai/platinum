import { test, expect, mock } from 'bun:test';
mock.module('./db/client', () => ({ db: {}, sql: {}, url: '' }));
const { enqueueHostCommand } = await import('./hostCommandPolicy');
const { __setConfigValueForTest } = await import('./config');

const flag = 'flags.legacy_template_paths';
const legacy = '/var/dnah/data/templates/';
const current = '/var/platinum/data/templates/';

test('boot commands translate persisted template paths only when enabled, without changing custom paths or inputs', async () => {
  try {
    for (const enabled of [false, true, false]) {
      __setConfigValueForTest(flag, enabled);
      for (const op of ['sandbox.create', 'sandbox.restore', 'sandbox.restore_clone', 'sandbox.restore_from_backup', 'sandbox.resize_boot', 'template.materialize']) {
        let inserted: { payload?: unknown } = {};
        const tx = {
          insert: () => ({ values: async (row: { payload?: unknown }) => { inserted = row; } }),
          execute: async () => [],
        };
        const payload = { kernelPath: legacy + '_kernel/vmlinux', rootfsPath: legacy + 'org__base/rootfs.ext4', sandboxId: 'sbx_synthetic' };
        await enqueueHostCommand({ hostId: 'host_synthetic', op, payload, visibilityTimeoutS: 180 }, tx);
        expect(inserted.payload).toEqual(enabled ? {
          ...payload, kernelPath: current + '_kernel/vmlinux', rootfsPath: current + 'org__base/rootfs.ext4',
        } : payload);
        expect(payload.kernelPath).toBe(legacy + '_kernel/vmlinux');
      }
    }
  } finally { __setConfigValueForTest(flag, false); }
});

test('the compatibility mapping preserves boundary values and unrelated fields', async () => {
  __setConfigValueForTest(flag, true);
  try {
    for (const path of [null, 42, '', '/custom/vmlinux', current + '_kernel/vmlinux', '/var/dnah/data/templates-other/rootfs.ext4', legacy + '../secrets', legacy + 'a/../../secrets', legacy + '/rootfs.ext4']) {
      let inserted: { payload?: unknown } = {};
      const tx = { insert: () => ({ values: async (row: { payload?: unknown }) => { inserted = row; } }), execute: async () => [] };
      const payload = { kernelPath: path, rootfsPath: path, other: legacy + 'keep' };
      await enqueueHostCommand({ hostId: 'host_synthetic', op: 'sandbox.create', payload, visibilityTimeoutS: 180 }, tx);
      expect(inserted.payload).toEqual(payload);
    }
  } finally { __setConfigValueForTest(flag, false); }
});


test('restore cold fallback keeps translated paths when promoted to a create retry', async () => {
  const { coldPayloadFromRestore } = await import('./restoreColdFallback');
  __setConfigValueForTest(flag, true);
  try {
    let inserted: { payload?: unknown } = {};
    const tx = { insert: () => ({ values: async (row: { payload?: unknown }) => { inserted = row; } }), execute: async () => [] };
    const coldFallback = { kernelPath: legacy + '_kernel/vmlinux', rootfsPath: legacy + 'base/rootfs.ext4', diskGb: 10 };
    await enqueueHostCommand({ hostId: 'host_synthetic', op: 'sandbox.restore_clone', payload: { sandboxId: 'sbx_synthetic', coldFallback }, visibilityTimeoutS: 180 }, tx);
    expect(coldPayloadFromRestore(inserted.payload)).toEqual({ sandboxId: 'sbx_synthetic', kernelPath: current + '_kernel/vmlinux', rootfsPath: current + 'base/rootfs.ext4', diskGb: 10 });
    expect(coldFallback.kernelPath).toBe(legacy + '_kernel/vmlinux');
  } finally { __setConfigValueForTest(flag, false); }
});
