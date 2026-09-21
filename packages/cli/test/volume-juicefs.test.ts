import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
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

// End-to-end through the real `pt` entrypoint against a throwaway server, so
// the header assertions cover what actually goes over the wire.
const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RECEIPT = {
  barrier_id: 'vbar_1', volume_id: 'vol_j', generation: 1, state: 'settled', covers: {},
  attachments_at_barrier: [], reason: null, created_at: '2026-09-19T00:00:00.000Z', settled_at: '2026-09-19T00:00:00.000Z',
};

describe('lifecycle idempotency keys over the wire', () => {
  let server: ReturnType<typeof Bun.serve>;
  let apiUrl = '';
  let seen: Array<{ method: string; path: string; key: string | null }> = [];
  let failNextMutation = false;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seen.push({ method: req.method, path: url.pathname, key: req.headers.get('idempotency-key') });
        if (url.pathname === '/v1/volumes/limits') return Response.json({ capacity: { max_gib: 1000 } });
        if (req.method !== 'GET' && failNextMutation) {
          failNextMutation = false;
          return Response.json({ error: 'upstream reset', code: 'unavailable' }, { status: 503 });
        }
        if (url.pathname.endsWith('/barriers')) return Response.json(RECEIPT, { status: 201 });
        return Response.json({ id: 'vol_j', name: 'data', type: 'shared', driver: 'juicefs', state: 'pending', operation_id: 'jop_1' }, { status: 202 });
      },
    });
    apiUrl = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server?.stop(true));
  beforeEach(() => { seen = []; failNextMutation = false; });

  async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
    const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'json' },
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out, err };
  }
  const mutations = () => seen.filter((c) => c.method !== 'GET');

  test('a JuiceFS create without --idempotency-key sends a generated key', async () => {
    const r = await pt(['volume', 'create', '--type', 'shared', '--driver', 'juicefs', '--name', 'data', '--size', '4', '--inode-quota', '1000']);
    expect(r.code).toBe(0);
    expect(mutations()).toHaveLength(1);
    expect(mutations()[0]!.key).toMatch(UUID);
  });

  test('a supplied --idempotency-key is sent verbatim', async () => {
    const r = await pt(['volume', 'delete', 'vol_j', '--idempotency-key', 'order-42:delete']);
    expect(r.code).toBe(0);
    expect(mutations()[0]!.key).toBe('order-42:delete');
  });

  test('a failed mutation prints the generated key so a rerun can recover it', async () => {
    failNextMutation = true;
    const r = await pt(['volume', 'resize', 'vol_j', '8']);
    expect(r.code).not.toBe(0);
    const key = mutations()[0]!.key!;
    expect(key).toMatch(UUID);
    expect(mutations()).toHaveLength(1); // no automatic retry
    expect(r.err).toContain(`--idempotency-key ${key}`);
  });

  test('barrier without --idempotency-key sends a generated key and prints it with the receipt', async () => {
    const r = await pt(['volume', 'sync', 'barrier', 'vol_j']);
    expect(r.code).toBe(0);
    const key = mutations()[0]!.key!;
    expect(key).toMatch(UUID);
    expect(mutations()[0]!.path).toBe('/v1/volumes/vol_j/barriers');
    const printed = JSON.parse(r.out);
    expect(printed.barrier_id).toBe('vbar_1');
    expect(printed.idempotency_key).toBe(key);
  });

  test('barrier with --idempotency-key resends that key', async () => {
    const r = await pt(['volume', 'sync', 'barrier', 'vol_j', '--idempotency-key', 'keep-this-key-01']);
    expect(r.code).toBe(0);
    expect(mutations()[0]!.key).toBe('keep-this-key-01');
    expect(JSON.parse(r.out).idempotency_key).toBe('keep-this-key-01');
  });
});
