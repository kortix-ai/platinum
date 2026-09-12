import { expect, test } from 'bun:test';
import { lifecycleOperationId, renderVolumeLifecycle, volumeCommand } from '../src/commands/volume';

function operationCtx(calls: string[]) {
  return {
    output: 'json',
    client: {
      get: async (path: string) => {
        calls.push(path);
        return { id: 'jop_1', operation_id: 'jop_1', kind: 'checkpoint', state: 'succeeded', poll_after_ms: null };
      },
    },
  };
}

test('JuiceFS initial create and checkpoint receipts poll by operation_id, not resource id', async () => {
  const calls: string[] = [];
  const original = process.stdout.write;
  let output = '';
  (process.stdout as any).write = (chunk: unknown) => { output += String(chunk); return true; };
  try {
    await renderVolumeLifecycle(operationCtx(calls), {
      id: 'vol_j', type: 'shared', driver: 'juicefs', state: 'pending', operation_id: 'jop_create',
    }, true, '100');
    await renderVolumeLifecycle(operationCtx(calls), {
      id: 'vsnap_j', volume_id: 'vol_j', driver: 'juicefs', state: 'creating', operation_id: 'jop_checkpoint',
    }, true, '100');
    // A Local resource receipt has no operation id or operation kind, so
    // --wait must not turn vol_local into /v1/volume-operations/vol_local.
    await renderVolumeLifecycle(operationCtx(calls), { id: 'vol_local', type: 'local', state: 'available' }, true, '100');
  } finally {
    (process.stdout as any).write = original;
  }
  expect(calls).toEqual(['/v1/volume-operations/jop_create', '/v1/volume-operations/jop_checkpoint']);
  expect(output).toContain('jop_1');
});

test('restore-fork uses its nested operation and preserves the new target id after --wait', async () => {
  const calls: string[] = [];
  const original = process.stdout.write;
  let output = '';
  (process.stdout as any).write = (chunk: unknown) => { output += String(chunk); return true; };
  try {
    const restore = {
      operation: { id: 'jop_restore', operation_id: 'jop_restore', kind: 'restore', state: 'dispatched' },
      target_volume_id: 'vol_fork', source_volume_id: 'vol_j', snapshot_id: 'vsnap_j',
    };
    expect(lifecycleOperationId(restore)).toBe('jop_restore');
    await renderVolumeLifecycle(operationCtx(calls), restore, true, '100');
  } finally {
    (process.stdout as any).write = original;
  }
  expect(calls).toEqual(['/v1/volume-operations/jop_restore']);
  expect(output).toContain('vol_fork');
});

test('Git project usage reconcile waits on its nested durable operation', async () => {
  const calls: string[] = [];
  const original = process.stdout.write;
  try {
    (process.stdout as any).write = () => true;
    const result = {
      project_id: 'jfgp_1',
      operation: { id: 'jop_git_usage', kind: 'git_project_usage', state: 'dispatched' },
    };
    expect(lifecycleOperationId(result)).toBe('jop_git_usage');
    await renderVolumeLifecycle(operationCtx(calls), result, true, '100');
  } finally {
    (process.stdout as any).write = original;
  }
  expect(calls).toEqual(['/v1/volume-operations/jop_git_usage']);
});

test('volume command exposes the public Git workspace lifecycle without repository internals', () => {
  const command = volumeCommand as any;
  expect(command.subCommands.create.args.driver).toBeDefined();
  expect(command.subCommands.create.args['inode-quota']).toBeDefined();
  expect(command.subCommands.create.args['idempotency-key']).toBeDefined();
  expect(command.subCommands.snapshots.subCommands.restore.args.wait).toBeDefined();
  expect(command.subCommands.snapshots.subCommands.restore.args['timeout-ms']).toBeDefined();
  expect(command.subCommands.checkpoints).toBe(command.subCommands.snapshots);
  expect(command.subCommands.snapshots.subCommands.create.meta.description).toContain('guest fsfreeze and host bind-remount read-only barrier');
  expect(command.subCommands.snapshots.subCommands.create.meta.description).not.toContain('writers detached');
  expect(command.subCommands.git.subCommands.projects.subCommands.list).toBeDefined();
  expect(command.subCommands.git.subCommands.projects.subCommands.merge.args['idempotency-key']).toBeDefined();
  expect(command.subCommands.git.subCommands.projects.subCommands.usage.subCommands.reconcile.args['idempotency-key']).toBeDefined();
  expect(command.subCommands.git.subCommands.projects.subCommands.usage.subCommands.reconcile.args.wait).toBeDefined();
  expect(command.subCommands.git.subCommands.workspaces.subCommands.status).toBeDefined();
  expect(command.subCommands.git.subCommands.workspaces.subCommands.create.args['base-commit']).toBeDefined();
  expect(command.subCommands.git.subCommands.workspaces.subCommands.checkpoint.args.wait).toBeDefined();
  expect(command.subCommands.git.subCommands.workspaces.subCommands.restore.args['timeout-ms']).toBeDefined();
  expect(command.subCommands.git.subCommands.workspaces.subCommands.create.args.remote).toBeUndefined();
  expect(command.subCommands.git.subCommands.workspaces.subCommands.create.args.gitdir).toBeUndefined();
});

test('CLI never mints a process-local lifecycle key before destructive I/O', async () => {
  const source = await Bun.file(new URL('../src/commands/volume.ts', import.meta.url)).text();
  expect(source).not.toContain("from 'node:crypto'");
  expect(source).not.toContain('randomUUID()');
  expect(source).toContain('--idempotency-key is required for this JuiceFS/Git lifecycle mutation');
  expect(source).toContain('--idempotency-key must be 8-255 characters');
  expect(source).toContain("lifecycleHeaders(args['idempotency-key'], true)");
});
