// Every command that brings a sandbox's VM up carries `diskLimits` when, and
// only when, the sandbox's org has its own vmDiskMBps / vmDiskIOPS
// (orgDiskLimits). Every other payload, and every payload of an org without
// the setting, is what it was. Nothing extra is ever read: the org is the
// payload's (create, restore_clone) or rides on the replay row the enqueue
// already reads (s.org_id); an org it cannot name sends no limits and never
// fails the command.
import { test, expect, mock } from 'bun:test';

mock.module('./db/client', () => ({ db: {}, sql: {}, url: '' }));
const { enqueueHostCommand } = await import('./hostCommandPolicy');
const { __setConfigValueForTest } = await import('./config');

// The replay read answers with the sandbox's org; a separate org lookup (the
// review's finding: one more blocking query per boot) throws, as a transient
// database error would.
function fakeTx(orgOf: Record<string, string> = {}) {
  const executed: string[] = [];
  const inserted: any[] = [];
  const tx: any = {
    execute: async (q: any) => {
      const chunks = (q?.queryChunks ?? []) as any[];
      const text = chunks.map((c: any) => (Array.isArray(c?.value) ? c.value.join('') : '')).join(' ');
      const id = chunks.find((c) => typeof c === 'string' && c.startsWith('sbx_')) as string | undefined;
      if (/^\s*SELECT org_id/.test(text)) {
        executed.push('org');
        throw new Error('connection reset');
      }
      executed.push(text.includes('org_id') ? 'replay+org' : 'replay');
      return [{ metadata: {}, secretPolicyV: 0, hasLiveSecrets: false, hasVolMounts: false, orgId: (id && orgOf[id]) || null }];
    },
    insert: () => ({ values: async (v: any) => { inserted.push(v); } }),
  };
  return { tx, executed, inserted };
}

const known = { metadata: {}, hasLiveSecrets: false, hasVolMounts: false, secretPolicyV: 3 };
const cmd = (op: string, sandboxId: string, payload: Record<string, unknown>) =>
  ({ hostId: 'host_a', sandboxId, op, visibilityTimeoutS: 180, payload: { sandboxId, ...payload }, replayKnown: known, ...(op === 'sandbox.delete' ? { destroys: 'user-delete' } : {}) }) as any;

const FAST = { org_fast: { vmDiskMBps: 2000, vmDiskIOPS: 50000 }, org_mbps: { vmDiskMBps: 900 } };

test('create and restore_clone of an org with the setting carry its numbers, with no extra read', async () => {
  __setConfigValueForTest('limits.org_overrides', FAST);
  for (const op of ['sandbox.create', 'sandbox.restore_clone']) {
    const { tx, executed, inserted } = fakeTx();
    await enqueueHostCommand(cmd(op, 'sbx_1', { orgId: 'org_fast', cpu: 2, ramMb: 8192 }), tx);
    expect(inserted[0].payload.diskLimits).toEqual({ mbps: 2000, iops: 50000 });
    expect(executed).toEqual([]);
  }
  const { tx, inserted } = fakeTx();
  await enqueueHostCommand(cmd('sandbox.create', 'sbx_2', { orgId: 'org_mbps' }), tx);
  expect(inserted[0].payload.diskLimits).toEqual({ mbps: 900 });
  __setConfigValueForTest('limits.org_overrides', {});
});

test('an org without the setting: the payload is exactly what it was', async () => {
  const run = async () => {
    const { tx, inserted } = fakeTx();
    await enqueueHostCommand(cmd('sandbox.create', 'sbx_3', { orgId: 'org_plain', cpu: 1 }), tx);
    return inserted[0].payload;
  };
  __setConfigValueForTest('limits.org_overrides', {});
  const before = await run();
  __setConfigValueForTest('limits.org_overrides', FAST);
  const after = await run();
  expect(after).toEqual(before);
  expect('diskLimits' in after).toBe(false);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('start, resume, restore, clone, resize and restore-from-backup take the org from the replay read, with no lookup of their own', async () => {
  __setConfigValueForTest('limits.org_overrides', FAST);
  for (const [i, op] of ['sandbox.start', 'sandbox.resume', 'sandbox.restore', 'sandbox.clone', 'sandbox.resize_boot', 'sandbox.restore_from_backup'].entries()) {
    const id = `sbx_boot_${i}`;
    const { tx, executed, inserted } = fakeTx({ [id]: 'org_fast' });
    const { replayKnown: _hint, ...args } = cmd(op, id, {});
    await enqueueHostCommand(args, tx);
    expect(inserted[0].payload.diskLimits).toEqual({ mbps: 2000, iops: 50000 });
    expect(executed).toEqual(['replay+org']);
  }
  const { tx, executed, inserted } = fakeTx({ sbx_plain_start: 'org_plain' });
  const { replayKnown: _h, ...plain } = cmd('sandbox.start', 'sbx_plain_start', {});
  await enqueueHostCommand(plain, tx);
  expect('diskLimits' in inserted[0].payload).toBe(false);
  expect(executed).toEqual(['replay+org']);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('a hint that names the org carries it; one that does not sends no limits and never fails the start', async () => {
  __setConfigValueForTest('limits.org_overrides', FAST);
  const named = fakeTx();
  await enqueueHostCommand({ ...cmd('sandbox.start', 'sbx_h1', {}), replayKnown: { ...known, orgId: 'org_fast' } }, named.tx);
  expect(named.inserted[0].payload.diskLimits).toEqual({ mbps: 2000, iops: 50000 });
  expect(named.executed).toEqual([]);
  const unnamed = fakeTx({ sbx_h2: 'org_fast' });
  await enqueueHostCommand(cmd('sandbox.start', 'sbx_h2', {}), unnamed.tx);
  expect(unnamed.inserted.length).toBe(1);
  expect('diskLimits' in unnamed.inserted[0].payload).toBe(false);
  expect(unnamed.executed).toEqual([]);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('no other op carries it, and with no org using the setting nothing is read', async () => {
  __setConfigValueForTest('limits.org_overrides', FAST);
  for (const op of ['sandbox.stop', 'sandbox.exec', 'sandbox.snapshot', 'sandbox.archive', 'sandbox.unarchive', 'sandbox.delete', 'sandbox.grow_disk']) {
    const { tx, executed, inserted } = fakeTx({ sbx_x: 'org_fast' });
    await enqueueHostCommand(cmd(op, 'sbx_x', { orgId: 'org_fast' }), tx);
    expect('diskLimits' in inserted[0].payload).toBe(false);
    expect(executed.includes('org')).toBe(false);
  }
  __setConfigValueForTest('limits.org_overrides', { org_other: { inflight: 3 } });
  const { tx, executed, inserted } = fakeTx({ sbx_y: 'org_fast' });
  await enqueueHostCommand(cmd('sandbox.start', 'sbx_y', {}), tx);
  expect(executed.includes('org')).toBe(false);
  expect('diskLimits' in inserted[0].payload).toBe(false);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('a retry that copies an older payload follows the org\'s current setting', async () => {
  __setConfigValueForTest('limits.org_overrides', {});
  const { tx, inserted } = fakeTx();
  await enqueueHostCommand(cmd('sandbox.create', 'sbx_r', { orgId: 'org_fast', diskLimits: { mbps: 2000 } }), tx);
  expect('diskLimits' in inserted[0].payload).toBe(false);
});
