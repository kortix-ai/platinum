import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note, resourceIdSegment } from '../util';
import { CliError } from '../context';
import { render, paint, type Column } from '../output';

type BunStreamingIO = {
  file(path: string): Blob & { exists(): Promise<boolean> };
  write(path: string, data: Response): Promise<number>;
};

function bunStreamingIO(): BunStreamingIO {
  // The distributed CLI runs on Bun. Keeping the lookup dynamic preserves a
  // useful error for an accidentally node-launched source checkout without
  // forcing Bun's ambient types on the Node-compatible TypeScript build.
  const runtime = (globalThis as typeof globalThis & { Bun?: BunStreamingIO }).Bun;
  if (!runtime) throw new Error('pt volume files upload/download requires the Bun CLI runtime');
  return runtime;
}

function lifecycleHeaders(key?: string, required = false): Record<string, string> {
  const value = key?.trim();
  // Mixed volume commands preserve Local/object-FUSE behavior and omit an
  // absent header. Unambiguously Git commands require a caller-retained key;
  // JuiceFS volume endpoints reject a missing key before side effects once
  // they resolve driver=juicefs. Never mint a process-local fallback.
  if (!value) {
    if (required) throw new Error('--idempotency-key is required for this JuiceFS/Git lifecycle mutation; reuse it after a lost response');
    return {};
  }
  if (value.length < 8 || value.length > 255 || !/^[A-Za-z0-9:_.-]+$/.test(value)) {
    throw new Error('--idempotency-key must be 8-255 characters from A-Z a-z 0-9 : _ . -');
  }
  return { 'idempotency-key': value };
}

/** The durable control-plane fence remains active. This is deliberately
 * distinct from a completed failed mutation, so scripts can page an operator
 * instead of retrying with a new idempotency key. */
export class JuicefsManualRecoveryRequiredError extends Error {
  constructor(public readonly operation: unknown) {
    super('JuiceFS operation requires manual recovery; its lifecycle fence remains active');
    this.name = 'JuicefsManualRecoveryRequiredError';
  }
}

export async function waitForVolumeOperation(ctx: any, operationId: string, timeoutMs: number): Promise<unknown> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) {
    throw new Error('--timeout-ms must be an integer from 1 through 3600000');
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const operation = await ctx.client.get(`/v1/volume-operations/${operationId}`, { wait_ms: Math.min(5_000, Math.max(0, remaining)) });
    if (operation?.state === 'uncertain' && operation?.manual_required === true) {
      throw new JuicefsManualRecoveryRequiredError(operation);
    }
    if (['succeeded', 'failed', 'cancelled'].includes(operation?.state)) return operation;
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(Math.max(Number(operation?.poll_after_ms ?? 500), 25), Math.max(25, deadline - Date.now()))));
  }
  throw new Error(`operation ${operationId} did not reach a terminal state within ${timeoutMs}ms`);
}

/** Initial create/checkpoint receipts carry operation_id but are not operation
 * rows. Only use a bare id when the response is visibly operation-shaped, so
 * --wait never turns a legacy Local/object-FUSE resource id into a poll URL. */
export function lifecycleOperationId(result: any): string | undefined {
  if (typeof result?.operation_id === 'string') return result.operation_id;
  if (result?.kind && typeof result?.id === 'string') return result.id;
  if (typeof result?.operation?.operation_id === 'string') return result.operation.operation_id;
  if (result?.operation?.kind && typeof result.operation.id === 'string') return result.operation.id;
  return undefined;
}

export async function renderVolumeLifecycle(ctx: any, result: any, wait: boolean, timeoutMs?: string): Promise<void> {
  const operationId = lifecycleOperationId(result);
  if (wait && operationId) {
    const terminal = await waitForVolumeOperation(ctx, operationId, timeoutMs ? Number(timeoutMs) : 60_000);
    // A restore-fork response has target/source resource ids around its nested
    // operation. Preserve them even after waiting so a caller can use its new
    // volume directly without parsing a prior line of output.
    render(result?.operation ? { ...result, operation: terminal } : terminal, ctx.output);
    return;
  }
  render(result, ctx.output);
}

// Accept both legacy camelCase rows and the public snake_case projection while
// older control planes roll forward.
const COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name || '-' },
  { key: 'type', get: (r) => r.type || 'local' },
  { key: 'driver', get: (r) => r.driver || (r.type === 'shared' ? 'object_fuse' : 'local') },
  { key: 'size_gb', header: 'size(gb)', get: (r) => r.size_gb ?? r.sizeGb ?? '-' },
  { key: 'state', get: (r) => r.state || '-' },
  { key: 'deletion', get: (r) => r.deletion_error ? 'error' : r.deletion_completed_at ? 'complete' : r.deletion_started_at ? 'pending' : '-' },
  { key: 'attachments', get: (r) => r.attachment_count ?? r.attachments?.length ?? (r.attachedTo ?? r.attached_to ? 1 : 0) },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List volumes.' },
  args: { ...GLOBAL_ARGS, 'include-deleted': { type: 'boolean', description: 'Include tombstones and asynchronous Shared Volume deletion progress' } },
  run: handler(async (ctx, args) => render(await ctx.client.get('/v1/volumes', { ...(args['include-deleted'] ? { include_deleted: 'true' } : {}) }), ctx.output, COLS)),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one volume.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/volumes/${args.id}`), ctx.output)),
});
const getByName = defineCommand({
  meta: { name: 'get-by-name', description: 'Show a volume by exact case-insensitive name.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get('/v1/volumes/by-name', { name: args.name }), ctx.output)),
});
const create = defineCommand({
  meta: { name: 'create', description: 'Create a Local, object-FUSE Shared, or separately-gated JuiceFS Shared Volume.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'string', description: 'Required for Shared Volumes; Local defaults to a deterministic legacy name' },
    type: { type: 'string', default: 'local', description: 'local or shared' },
    driver: { type: 'string', description: 'local, object_fuse, or juicefs (never inferred from shared)' },
    size: { type: 'string', required: true, description: 'Size in GB' },
    'inode-quota': { type: 'string', description: 'Required logical inode hard quota for --driver juicefs' },
    'idempotency-key': { type: 'string', description: 'Reuse only to recover this same create request' },
    wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' },
    'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' },
    'mount-path': { type: 'string', description: 'Guest mount path (default /mnt/data)' },
    sandbox: { type: 'string', description: "Pin to this sandbox's host (hot-attaches if it's running)" },
    host: { type: 'string', description: 'Pin to this host id instead' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { type: args.type, size_gb: Number(args.size) };
    if (args.name) body.name = args.name;
    if (args.driver) body.driver = args.driver;
    if (args['inode-quota']) body.inode_quota = Number(args['inode-quota']);
    if (args['mount-path']) body.mount_path = args['mount-path'];
    if (args.sandbox) body.sandbox_id = args.sandbox;
    if (args.host) body.host_id = args.host;
    await renderVolumeLifecycle(ctx, await ctx.client.request('POST', '/v1/volumes', { body, headers: lifecycleHeaders(args['idempotency-key'], args.driver === 'juicefs') }), args.wait === true, args['timeout-ms']);
  }),
});
const attach = defineCommand({
  meta: { name: 'attach', description: 'Attach a volume to a running sandbox.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    sandbox: { type: 'string', required: true, description: 'Sandbox id to attach to' },
    'mount-path': { type: 'string', description: 'Guest mount path (default /mnt/data)' },
    subpath: { type: 'string', description: 'Relative subdirectory (Shared Volume only)' },
    mode: { type: 'string', default: 'rw', description: 'rw or ro (Shared Volume only)' },
    'idempotency-key': { type: 'string', description: 'Reuse only to recover this same attach request' },
    wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' },
    'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { sandbox_id: args.sandbox };
    if (args['mount-path']) body.mount_path = args['mount-path'];
    if (args.subpath) body.subpath = args.subpath;
    if (args.mode) body.mode = args.mode;
    await renderVolumeLifecycle(ctx, await ctx.client.request('POST', `/v1/volumes/${args.id}/attach`, { body, headers: lifecycleHeaders(args['idempotency-key']) }), args.wait === true, args['timeout-ms']);
  }),
});
const detach = defineCommand({
  meta: { name: 'detach', description: 'Detach a volume from its sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, sandbox: { type: 'string', description: 'Required when a Shared Volume has multiple attachments' }, 'mount-path': { type: 'string', description: 'Required with --sandbox for a specific attachment' }, 'idempotency-key': { type: 'string', description: 'Reuse only to recover this same detach request' }, wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.sandbox) body.sandbox_id = args.sandbox;
    if (args['mount-path']) body.mount_path = args['mount-path'];
    await renderVolumeLifecycle(ctx, await ctx.client.request('POST', `/v1/volumes/${args.id}/detach`, { body, headers: lifecycleHeaders(args['idempotency-key']) }), args.wait === true, args['timeout-ms']);
  }),
});
const rename = defineCommand({
  meta: { name: 'rename', description: 'Rename a volume without moving its data.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, name: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.patch(`/v1/volumes/${args.id}`, { name: args.name }), ctx.output)),
});

const resize = defineCommand({
  meta: { name: 'resize', description: 'Change a Shared Volume size cap; JuiceFS returns a durable operation.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, size: { type: 'positional', required: true }, 'idempotency-key': { type: 'string', description: 'Reuse only to recover this same resize request' }, wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const size = Number(args.size);
    if (!Number.isSafeInteger(size) || size < 1) throw new Error('size must be a positive integer GiB value');
    await renderVolumeLifecycle(ctx, await ctx.client.request('POST', `/v1/volumes/${args.id}/resize`, { body: { size_gb: size }, headers: lifecycleHeaders(args['idempotency-key']) }), args.wait === true, args['timeout-ms']);
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a volume.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, 'idempotency-key': { type: 'string', description: 'Reuse only to recover this same delete request' }, wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const result = await ctx.client.request('DELETE', `/v1/volumes/${args.id}`, { headers: lifecycleHeaders(args['idempotency-key']) });
    if (result?.kind) return renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
    note(ctx, paint.green('✓') + (result?.state === 'deleting'
      ? ` deletion requested for ${args.id}; object reaping is in progress`
      : ` deleted ${args.id}`));
  }),
});

const attachments = defineCommand({
  meta: { name: 'attachments', description: 'List active and historical attachments for a volume.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/volumes/${args.id}/attachments`), ctx.output)),
});

const snapshotsList = defineCommand({
  meta: { name: 'list', description: 'List explicit volume snapshots.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/volumes/${args.id}/snapshots`), ctx.output)),
});
const snapshotsCreate = defineCommand({
  meta: { name: 'create', description: 'Create a checkpoint. JuiceFS returns a durable operation after an exact guest fsfreeze and host bind-remount read-only barrier.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, 'idempotency-key': { type: 'string', description: 'Reuse only to recover this same checkpoint request' }, wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const result = await ctx.client.request('POST', `/v1/volumes/${args.id}/snapshots`, { body: {}, headers: lifecycleHeaders(args['idempotency-key']) });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const snapshotsRestore = defineCommand({
  meta: { name: 'restore', description: 'Restore a checkpoint. JuiceFS restore always forks a new volume; it never overwrites the source.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, snapshot: { type: 'positional', required: true }, name: { type: 'string', description: 'Optional name for the new JuiceFS fork volume' }, 'idempotency-key': { type: 'string', description: 'Reuse only to recover this same restore request' }, wait: { type: 'boolean', description: 'Wait for the returned JuiceFS restore-fork operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const result = await ctx.client.request('POST', `/v1/volumes/${args.id}/snapshots/${args.snapshot}/restore`, { body: args.name ? { name: args.name } : {}, headers: lifecycleHeaders(args['idempotency-key']) });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const snapshotsDelete = defineCommand({
  meta: { name: 'rm', description: 'Delete an explicit volume snapshot (irreversible).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, snapshot: { type: 'positional', required: true }, 'idempotency-key': { type: 'string', description: 'Reuse only to recover this same checkpoint delete request' }, wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const result = await ctx.client.request('DELETE', `/v1/volumes/${args.id}/snapshots/${args.snapshot}`, { headers: lifecycleHeaders(args['idempotency-key']) });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const snapshots = defineCommand({
  meta: { name: 'snapshots', description: 'Manage explicit volume snapshots and JuiceFS checkpoints.' },
  subCommands: { list: snapshotsList, ls: snapshotsList, create: snapshotsCreate, restore: snapshotsRestore, rm: snapshotsDelete, delete: snapshotsDelete },
});

const usageReconcile = defineCommand({
  meta: { name: 'reconcile', description: 'Queue read-only JuiceFS logical-byte and inode reconciliation.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, 'idempotency-key': { type: 'string', description: 'Reuse only to recover this same reconciliation request' }, wait: { type: 'boolean', description: 'Wait for the returned operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const result = await ctx.client.request('POST', `/v1/volumes/${args.id}/usage/reconcile`, { body: {}, headers: lifecycleHeaders(args['idempotency-key']) });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const usage = defineCommand({ meta: { name: 'usage', description: 'Inspect or reconcile JuiceFS logical usage.' }, subCommands: { reconcile: usageReconcile } });

const operationsGet = defineCommand({
  meta: { name: 'get', description: 'Get one durable JuiceFS operation; --wait-ms blocks server-side for at most 5000 ms.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, 'wait-ms': { type: 'string', description: '0 through 5000' } },
  run: handler(async (ctx, args) => {
    const waitMs = args['wait-ms'] === undefined ? 0 : Number(args['wait-ms']);
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 5_000) throw new Error('--wait-ms must be an integer from 0 through 5000');
    render(await ctx.client.get(`/v1/volume-operations/${args.id}`, { wait_ms: waitMs }), ctx.output);
  }),
});
const operationsWait = defineCommand({
  meta: { name: 'wait', description: 'Poll a JuiceFS operation until terminal state, with a bounded local timeout.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, 'timeout-ms': { type: 'string', description: 'Default 60000; max 3600000' } },
  run: handler(async (ctx, args) => render(await waitForVolumeOperation(ctx, args.id, args['timeout-ms'] ? Number(args['timeout-ms']) : 60_000), ctx.output)),
});
const operations = defineCommand({ meta: { name: 'operations', description: 'Read and wait for durable JuiceFS lifecycle operations.' }, subCommands: { get: operationsGet, wait: operationsWait } });

// Git workspace commands contain no host path, remote, credential, or gitdir:
// callers receive only the public lifecycle contract and guest project files.
const gitProjectsList = defineCommand({ meta: { name: 'list', description: 'List Git projects and their reconciled logical usage.' }, args: { ...GLOBAL_ARGS }, run: handler(async (ctx) => render(await ctx.client.get('/v1/git-projects'), ctx.output)) });
const gitProjectWorkspaces = defineCommand({ meta: { name: 'workspaces', description: 'List Git workspaces in a project.' }, args: { ...GLOBAL_ARGS, project: { type: 'positional', required: true } }, run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/git-projects/${args.project}/workspaces`), ctx.output)) });
const gitProjectMerges = defineCommand({ meta: { name: 'merges', description: 'List durable project merge outcomes, including conflicts.' }, args: { ...GLOBAL_ARGS, project: { type: 'positional', required: true } }, run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/git-projects/${args.project}/merges`), ctx.output)) });
const gitProjectUsageReconcile = defineCommand({
  meta: { name: 'reconcile', description: 'Queue observe-only canonical Git project hard-quota usage reconciliation.' },
  args: { ...GLOBAL_ARGS, project: { type: 'positional', required: true }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: handler(async (ctx, args) => { const result = await ctx.client.request('POST', `/v1/git-projects/${args.project}/usage/reconcile`, { body: {}, headers: lifecycleHeaders(args['idempotency-key'], true) }); await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']); }),
});
const gitProjectDelete = defineCommand({
  meta: { name: 'delete', description: 'Purge a canonical Git project after all workspaces are deleted; host receipt proves quota release.' },
  args: { ...GLOBAL_ARGS, project: { type: 'positional', required: true }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: handler(async (ctx, args) => {
    const result = await ctx.client.request('DELETE', `/v1/git-projects/${args.project}`, { body: {}, headers: lifecycleHeaders(args['idempotency-key'], true) });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const gitProjectMerge = defineCommand({
  meta: { name: 'merge', description: 'Request a durable host-side project merge.' },
  args: { ...GLOBAL_ARGS, project: { type: 'positional', required: true }, source: { type: 'string', required: true }, target: { type: 'string', required: true }, 'expected-target': { type: 'string' }, message: { type: 'string' }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: handler(async (ctx, args) => {
    const result = await ctx.client.request('POST', `/v1/git-projects/${args.project}/merge`, { body: { source_branch: args.source, target_branch: args.target, ...(args['expected-target'] ? { expected_target: args['expected-target'] } : {}), ...(args.message ? { message: args.message } : {}) }, headers: lifecycleHeaders(args['idempotency-key'], true) });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const gitProjects = defineCommand({ meta: { name: 'projects', description: 'Inspect, reconcile, merge, or receipt-proven-purge canonical Git projects.' }, subCommands: { list: gitProjectsList, ls: gitProjectsList, workspaces: gitProjectWorkspaces, merges: gitProjectMerges, usage: defineCommand({ meta: { name: 'usage', description: 'Observe canonical Git project hard-quota usage.' }, subCommands: { reconcile: gitProjectUsageReconcile } }), merge: gitProjectMerge, delete: gitProjectDelete } });
const gitWorkspaceCreate = defineCommand({
  meta: { name: 'create', description: 'Create a Git workspace export. Guests receive project files, not .git or a remote.' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true }, project: { type: 'string', required: true }, sandbox: { type: 'string', required: true }, branch: { type: 'string' }, 'base-commit': { type: 'string' }, 'mount-path': { type: 'string' }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: handler(async (ctx, args) => {
    const result = await ctx.client.request('POST', `/v1/volumes/${resourceIdSegment(args.volume, 'volume id')}/git/workspaces`, { body: { project_id: args.project, sandbox_id: args.sandbox, ...(args.branch ? { branch: args.branch } : {}), ...(args['base-commit'] ? { base_commit: args['base-commit'] } : {}), ...(args['mount-path'] ? { mount_path: args['mount-path'] } : {}) }, headers: lifecycleHeaders(args['idempotency-key'], true) });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const gitWorkspaceGet = defineCommand({ meta: { name: 'get', description: 'Get one Git workspace lifecycle projection.' }, args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } }, run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/git-workspaces/${args.id}`), ctx.output)) });
const gitWorkspaceRead = (mode: 'status' | 'diff' | 'log' | 'branches') => defineCommand({
  meta: { name: mode, description: `Read host-sanitized Git workspace ${mode}; retryable 503 means the bounded host read did not finish.` },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/git-workspaces/${args.id}/${mode}`), ctx.output)),
});
const gitWorkspaceCheckpointsList = defineCommand({ meta: { name: 'list', description: 'List immutable Git workspace checkpoints.' }, args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } }, run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/git-workspaces/${args.id}/checkpoints`), ctx.output)) });
const gitWorkspaceCheckpoint = defineCommand({
  meta: { name: 'checkpoint', description: 'Stage and checkpoint guest file changes through a durable host operation.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, 'expected-head': { type: 'string' }, message: { type: 'string' }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: handler(async (ctx, args) => { const result = await ctx.client.request('POST', `/v1/git-workspaces/${args.id}/checkpoints`, { body: { ...(args['expected-head'] ? { expected_head: args['expected-head'] } : {}), ...(args.message ? { message: args.message } : {}) }, headers: lifecycleHeaders(args['idempotency-key'], true) }); await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']); }),
});
const gitWorkspaceRestore = defineCommand({
  meta: { name: 'restore', description: 'Restore a Git workspace to an immutable checkpoint.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, checkpoint: { type: 'positional', required: true }, 'expected-head': { type: 'string' }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: handler(async (ctx, args) => { const result = await ctx.client.request('POST', `/v1/git-workspaces/${args.id}/restore`, { body: { checkpoint_id: args.checkpoint, ...(args['expected-head'] ? { expected_head: args['expected-head'] } : {}) }, headers: lifecycleHeaders(args['idempotency-key'], true) }); await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']); }),
});
const gitWorkspaceDelete = defineCommand({
  meta: { name: 'rm', description: 'Delete or retain a Git workspace after the attachment fence detaches it.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, 'retention-days': { type: 'string' }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: handler(async (ctx, args) => { const retention = args['retention-days'] === undefined ? undefined : Number(args['retention-days']); if (retention !== undefined && (!Number.isSafeInteger(retention) || retention < 0 || retention > 365)) throw new Error('--retention-days must be an integer from 0 through 365'); const result = await ctx.client.request('DELETE', `/v1/git-workspaces/${args.id}`, { body: retention === undefined ? {} : { retention_days: retention }, headers: lifecycleHeaders(args['idempotency-key'], true) }); await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']); }),
});
const gitWorkspaces = defineCommand({ meta: { name: 'workspaces', description: 'Create, inspect, checkpoint, restore, and delete Git workspace exports.' }, subCommands: { create: gitWorkspaceCreate, get: gitWorkspaceGet, status: gitWorkspaceRead('status'), diff: gitWorkspaceRead('diff'), log: gitWorkspaceRead('log'), branches: gitWorkspaceRead('branches'), checkpoints: defineCommand({ meta: { name: 'checkpoints', description: 'List Git checkpoints.' }, subCommands: { list: gitWorkspaceCheckpointsList, ls: gitWorkspaceCheckpointsList } }), checkpoint: gitWorkspaceCheckpoint, restore: gitWorkspaceRestore, rm: gitWorkspaceDelete, delete: gitWorkspaceDelete } });
const git = defineCommand({ meta: { name: 'git', description: 'Development-gated Git workspaces over JuiceFS; repository internals stay hidden.' }, subCommands: { projects: gitProjects, workspaces: gitWorkspaces } });

const filesList = defineCommand({
  meta: { name: 'list', description: 'List a Shared Volume directory.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'string' }, cursor: { type: 'string' }, limit: { type: 'string' } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/volumes/${args.id}/files`, {
    path: args.path, cursor: args.cursor, limit: args.limit ? Number(args.limit) : undefined,
  }), ctx.output)),
});
const filesStat = defineCommand({
  meta: { name: 'stat', description: 'Show a Shared Volume file or directory marker.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/volumes/${args.id}/files/stat`, { path: args.path }), ctx.output)),
});
const filesMkdir = defineCommand({
  meta: { name: 'mkdir', description: 'Create a Shared Volume directory marker.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.post(`/v1/volumes/${args.id}/files/mkdir`, { path: args.path }), ctx.output)),
});
const filesRm = defineCommand({
  meta: { name: 'rm', description: 'Delete a Shared Volume file or directory (irreversible).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true }, recursive: { type: 'boolean' } },
  run: handler(async (ctx, args) => render(await ctx.client.request('DELETE', `/v1/volumes/${args.id}/files`, { body: { path: args.path, recursive: args.recursive === true } }), ctx.output)),
});
const filesCopy = defineCommand({
  meta: { name: 'copy', description: 'Copy a Shared Volume file. Destination creation is atomic; source is not locked.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, source: { type: 'positional', required: true }, destination: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.post(`/v1/volumes/${args.id}/files/copy`, { source_path: args.source, destination_path: args.destination }), ctx.output)),
});
const filesMove = defineCommand({
  meta: { name: 'move', description: 'Move a Shared Volume file (copy + delete; non-atomic).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, source: { type: 'positional', required: true }, destination: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.post(`/v1/volumes/${args.id}/files/move`, { source_path: args.source, destination_path: args.destination }), ctx.output)),
});
const filesPresign = defineCommand({
  meta: { name: 'presign', description: 'Create a short-lived, path-bound download URL.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true }, 'expires-in': { type: 'string' }, 'content-type': { type: 'string' } },
  run: handler(async (ctx, args) => render(await ctx.client.post(`/v1/volumes/${args.id}/files/presign`, {
    path: args.path, operation: 'download',
    ...(args['expires-in'] ? { expires_in: Number(args['expires-in']) } : {}),
    ...(args['content-type'] ? { content_type: args['content-type'] } : {}),
  }), ctx.output)),
});
const filesUpload = defineCommand({
  meta: { name: 'upload', description: 'Upload a local file to a Shared Volume. Direct uploads are size-admitted by the current rollout policy.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, source: { type: 'positional', required: true }, path: { type: 'string', required: true, description: 'Destination path inside the volume' } },
  run: handler(async (ctx, args) => {
    const source = bunStreamingIO().file(args.source);
    if (!await source.exists()) throw new Error(`source file does not exist: ${args.source}`);
    // BunFile is a Blob: fetch streams it and derives Content-Length without
    // materializing the whole file in the CLI process.
    render(await ctx.client.put(`/v1/volumes/${args.id}/files`, source, { path: args.path }), ctx.output);
  }),
});
const filesDownload = defineCommand({
  meta: { name: 'download', description: 'Download a Shared Volume file to a local path.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, path: { type: 'positional', required: true }, destination: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const response = await ctx.client.getResponse(`/v1/volumes/${args.id}/files/download`, { path: args.path });
    // Bun consumes the Response body directly into the destination file; this
    // stays bounded even for multi-gigabyte Shared Volume objects.
    await bunStreamingIO().write(args.destination, response);
    note(ctx, paint.green('✓') + ` downloaded ${args.path} → ${args.destination}`);
  }),
});

// ── EXPERIMENTAL: Lix volume backend ────────────────────────────────────────
// These routes exist only on a control plane with the Lix backend enabled, and
// only for a volume whose driver is `lix`. Every other `pt volume` command is
// unchanged, and nothing below runs unless the user types it.

const LIX_SYNC_COLS: Column[] = [
  { key: 'mode' },
  { key: 'state' },
  { key: 'local_head_commit_id', header: 'head' },
  { key: 'last_proven_remote_commit_id', header: 'proven' },
  { key: 'unproven_commits', header: 'unproven' },
  { key: 'applied_cursor', header: 'applied(in)' },
  { key: 'observed_cursor', header: 'observed(in)' },
];
const LIX_HISTORY_COLS: Column[] = [
  { key: 'commit_id', header: 'commit', get: (r) => r.commit_id ?? '-' },
  { key: 'change_type', header: 'change', get: (r) => r.change_type ?? '-' },
  // `path` is null on a removal and the name that went away is in
  // `previous_path`, so the column shows the backend's `affected_path` —
  // "which file is this row about" — rather than a dash for every delete.
  { key: 'affected_path', header: 'path', get: (r) => r.affected_path ?? r.path ?? r.previous_path ?? '-' },
  { key: 'size_bytes', header: 'bytes', get: (r) => r.size_bytes ?? '-' },
  { key: 'is_checkpoint', header: 'checkpoint', get: (r) => (r.is_checkpoint === true ? 'yes' : '-') },
  { key: 'created_at', header: 'created', get: (r) => r.created_at ?? '-' },
];
const LIX_BRANCH_COLS: Column[] = [
  { key: 'branch_id', header: 'id', get: (r) => r.branch_id ?? '-' },
  { key: 'name', get: (r) => r.name ?? '-' },
  { key: 'commit_id', header: 'head', get: (r) => r.commit_id ?? '-' },
  { key: 'active', get: (r) => (r.active === true ? 'yes' : '-') },
  { key: 'hidden', get: (r) => (r.hidden === true ? 'yes' : '-') },
];

/** An unproven barrier is reported as a failure and nothing else. It is not a
 * lost write — the commit may still land — but it is not durability either,
 * and this command never exits 0 on one. */
function unprovenBarrierError(volumeId: string, detail: { reason?: unknown; commit_id?: unknown; elapsed_ms?: unknown }): CliError {
  const commit = typeof detail.commit_id === 'string' ? detail.commit_id : 'unknown commit';
  const elapsed = typeof detail.elapsed_ms === 'number' ? `${detail.elapsed_ms}ms` : 'an unreported time';
  const reason = typeof detail.reason === 'string' && detail.reason
    ? detail.reason
    : 'the control plane did not prove the commit on the remote';
  return new CliError(
    `durability UNPROVEN for ${volumeId}: ${reason} (commit ${commit}, after ${elapsed})`,
    'the commit may still reach the remote later — re-run the barrier to find out; until it returns proven, do not treat these bytes as durable',
  );
}

const syncStatus = defineCommand({
  meta: { name: 'status', description: 'EXPERIMENTAL (lix driver): show replication state. The cursors are INBOUND and do not acknowledge your writes.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/volumes/${args.id}/sync`), ctx.output, LIX_SYNC_COLS)),
});
const syncBarrier = defineCommand({
  meta: { name: 'barrier', description: 'EXPERIMENTAL (lix driver): prove a commit reached the remote by reading it back. Exits non-zero when it cannot be proven.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    'commit-id': { type: 'string', description: 'Prove this commit instead of the current local head' },
    'timeout-ms': { type: 'string', description: 'Server-side proof deadline (1 through 600000)' },
  },
  run: handler(async (ctx, args) => {
    const timeoutMs = args['timeout-ms'] === undefined ? undefined : Number(args['timeout-ms']);
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000)) {
      throw new CliError('--timeout-ms must be an integer from 1 through 600000');
    }
    let result: any;
    try {
      result = await ctx.client.request('POST', `/v1/volumes/${args.id}/sync/barrier`, {
        body: {
          ...(args['commit-id'] ? { commit_id: args['commit-id'] } : {}),
          ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
        },
      });
    } catch (e: any) {
      // The documented unproven answer is HTTP 504 lix_durability_unproven.
      if (e?.code === 'lix_durability_unproven') throw unprovenBarrierError(String(args.id), (e.body ?? {}) as any);
      throw e;
    }
    // A 200 that does not say proven:true about a named commit is still
    // unproven. Never print a success line for it.
    if (result?.proven !== true || typeof result?.commit_id !== 'string') throw unprovenBarrierError(String(args.id), result ?? {});
    render(result, ctx.output);
    note(ctx, paint.green('✓') + ` proven on the remote: commit ${result.commit_id}`
      + (typeof result.verified_files === 'number' ? ` · ${result.verified_files} file(s) verified` : ''));
  }),
});
const sync = defineCommand({
  meta: { name: 'sync', description: 'EXPERIMENTAL (lix driver): replication status and the durability barrier.' },
  subCommands: { status: syncStatus, barrier: syncBarrier },
});

const history = defineCommand({
  meta: { name: 'history', description: 'EXPERIMENTAL (lix driver): commit history, newest first.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, limit: { type: 'string' }, path: { type: 'string' } },
  run: handler(async (ctx, args) => {
    const limit = args.limit === undefined ? undefined : Number(args.limit);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)) {
      throw new CliError('--limit must be an integer from 1 through 1000');
    }
    const result = await ctx.client.get(`/v1/volumes/${args.id}/history`, { limit, path: args.path });
    render(Array.isArray(result?.entries) ? result.entries : result, ctx.output, LIX_HISTORY_COLS);
  }),
});

const branchesList = defineCommand({
  meta: { name: 'list', description: 'EXPERIMENTAL (lix driver): list branches.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const result = await ctx.client.get(`/v1/volumes/${args.id}/branches`);
    render(Array.isArray(result?.branches) ? result.branches : result, ctx.output, LIX_BRANCH_COLS);
  }),
});
const branchesCreate = defineCommand({
  meta: { name: 'create', description: 'EXPERIMENTAL (lix driver): create a branch, optionally from a commit.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, name: { type: 'positional', required: true }, from: { type: 'string', description: 'Commit id to branch from' } },
  run: handler(async (ctx, args) => render(await ctx.client.post(`/v1/volumes/${args.id}/branches`, {
    name: args.name, ...(args.from ? { from: args.from } : {}),
  }), ctx.output)),
});
const branchesMerge = defineCommand({
  meta: { name: 'merge', description: 'EXPERIMENTAL (lix driver): merge a source branch into a target branch. --preview writes nothing.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    branch: { type: 'positional', required: true, description: 'Target branch id' },
    source: { type: 'string', required: true, description: 'Source branch id' },
    preview: { type: 'boolean', description: 'Ask what the merge would do without writing' },
  },
  run: handler(async (ctx, args) => render(await ctx.client.post(
    `/v1/volumes/${args.id}/branches/${resourceIdSegment(args.branch, 'branch id')}/merge`,
    { source_branch_id: resourceIdSegment(args.source, 'source branch id'), ...(args.preview === true ? { preview: true } : {}) },
  ), ctx.output)),
});
const branches = defineCommand({
  meta: { name: 'branches', description: 'EXPERIMENTAL (lix driver): branches over one volume.' },
  subCommands: { list: branchesList, ls: branchesList, create: branchesCreate, merge: branchesMerge },
});

const lixRestore = defineCommand({
  meta: { name: 'restore', description: 'EXPERIMENTAL (lix driver): write the volume back to a commit IN PLACE (nothing is forked).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, commit: { type: 'positional', required: true, description: 'Commit id to restore' } },
  run: handler(async (ctx, args) => render(await ctx.client.post(`/v1/volumes/${args.id}/restore`, {
    commit_id: resourceIdSegment(args.commit, 'commit id'),
  }), ctx.output)),
});

const files = defineCommand({
  meta: { name: 'files', description: 'Manage files in an unmounted Shared Volume.' },
  subCommands: { list: filesList, ls: filesList, stat: filesStat, mkdir: filesMkdir, rm: filesRm, delete: filesRm, copy: filesCopy, move: filesMove, presign: filesPresign, upload: filesUpload, download: filesDownload },
});

export const volumeCommand = defineCommand({
  meta: { name: 'volume', description: 'Manage persistent volumes.' },
  subCommands: { list, ls: list, get, 'get-by-name': getByName, create, rename, resize, attach, detach, attachments, snapshots, checkpoints: snapshots, usage, operations, git, files, sync, history, branches, restore: lixRestore, rm, delete: rm },
});
