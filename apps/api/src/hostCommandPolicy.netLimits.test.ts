// Every command that brings a sandbox's VM up carries `netLimits: {mbps}` when,
// and only when, the sandbox's org has its own vmNetMbps (orgNetMbps), next to
// its diskLimits when it has those too. Every other payload, and every payload
// of an org without the setting, is what it was. Nothing extra is ever read.
import { test, expect, mock } from 'bun:test';

mock.module('./db/client', () => ({ db: {}, sql: {}, url: '' }));
const { enqueueHostCommand } = await import('./hostCommandPolicy');
const { __setConfigValueForTest } = await import('./config');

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

const ORGS = { org_net: { vmNetMbps: 2000 }, org_both: { vmNetMbps: 1000, vmDiskMBps: 2000 }, org_disk: { vmDiskMBps: 900 } };

test('create and restore_clone of an org with vmNetMbps carry it, alone or beside its disk limits, with no extra read', async () => {
  __setConfigValueForTest('limits.org_overrides', ORGS);
  for (const op of ['sandbox.create', 'sandbox.restore_clone']) {
    const { tx, executed, inserted } = fakeTx();
    await enqueueHostCommand(cmd(op, 'sbx_1', { orgId: 'org_net', cpu: 8, ramMb: 16384 }), tx);
    expect(inserted[0].payload.netLimits).toEqual({ mbps: 2000 });
    expect('diskLimits' in inserted[0].payload).toBe(false);
    expect(executed).toEqual([]);
  }
  const both = fakeTx();
  await enqueueHostCommand(cmd('sandbox.create', 'sbx_2', { orgId: 'org_both' }), both.tx);
  expect(both.inserted[0].payload.netLimits).toEqual({ mbps: 1000 });
  expect(both.inserted[0].payload.diskLimits).toEqual({ mbps: 2000 });
  const disk = fakeTx();
  await enqueueHostCommand(cmd('sandbox.create', 'sbx_3', { orgId: 'org_disk' }), disk.tx);
  expect('netLimits' in disk.inserted[0].payload).toBe(false);
  expect(disk.inserted[0].payload.diskLimits).toEqual({ mbps: 900 });
  __setConfigValueForTest('limits.org_overrides', {});
});

test('the boot ops that take the org from the replay read carry it too', async () => {
  __setConfigValueForTest('limits.org_overrides', ORGS);
  for (const [i, op] of ['sandbox.start', 'sandbox.resume', 'sandbox.restore', 'sandbox.clone', 'sandbox.resize_boot', 'sandbox.restore_from_backup'].entries()) {
    const id = `sbx_boot_${i}`;
    const { tx, executed, inserted } = fakeTx({ [id]: 'org_net' });
    const { replayKnown: _hint, ...args } = cmd(op, id, {});
    await enqueueHostCommand(args, tx);
    expect(inserted[0].payload.netLimits).toEqual({ mbps: 2000 });
    expect(executed).toEqual(['replay+org']);
  }
  __setConfigValueForTest('limits.org_overrides', {});
});

test('an org without it, and every other op: the payload carries no netLimits; a retry drops a stale one', async () => {
  __setConfigValueForTest('limits.org_overrides', ORGS);
  const plain = fakeTx();
  await enqueueHostCommand(cmd('sandbox.create', 'sbx_p', { orgId: 'org_plain', cpu: 1 }), plain.tx);
  expect('netLimits' in plain.inserted[0].payload).toBe(false);
  for (const op of ['sandbox.stop', 'sandbox.exec', 'sandbox.snapshot', 'sandbox.archive', 'sandbox.delete']) {
    const { tx, inserted } = fakeTx({ sbx_x: 'org_net' });
    await enqueueHostCommand(cmd(op, 'sbx_x', { orgId: 'org_net' }), tx);
    expect('netLimits' in inserted[0].payload).toBe(false);
  }
  __setConfigValueForTest('limits.org_overrides', {});
  const retry = fakeTx();
  await enqueueHostCommand(cmd('sandbox.create', 'sbx_r', { orgId: 'org_net', netLimits: { mbps: 2000 } }), retry.tx);
  expect('netLimits' in retry.inserted[0].payload).toBe(false);
});
