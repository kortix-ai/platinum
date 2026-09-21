import { randomUUID } from 'node:crypto';
import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note, resourceIdSegment, sdk, spinner, viaSdk } from '../util';
import { CliError, type Ctx } from '../context';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  BatchUploadError, PlatinumError, MULTIPART_UPLOAD_THRESHOLD, VolumeHandle, normalizeVolumePath,
  type BatchUploadProgress, type MultipartUploadProgress,
} from '@platinum-dev/sdk';
import { render, paint, type Column } from '../output';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { extractTar } from '../volumeArchive';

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

function lifecycleHeaders(key?: string): Record<string, string> {
  // One key per command run, minted before any I/O when the caller passes
  // none. The CLI never retries a request, so the key covers exactly one
  // request; lifecycleRequest() prints it if the outcome is unknown so the
  // command can be rerun with --idempotency-key to recover the same operation.
  // The server ignores the header for Local and object-FUSE volumes.
  const value = key?.trim();
  if (key !== undefined && !value) throw new Error('--idempotency-key must not be empty');
  if (!value) return { 'idempotency-key': randomUUID() };
  if (value.length < 8 || value.length > 255 || !/^[A-Za-z0-9:_.-]+$/.test(value)) {
    throw new Error('--idempotency-key must be 8-255 characters from A-Z a-z 0-9 : _ . -');
  }
  return { 'idempotency-key': value };
}

/** Send one lifecycle mutation. When the key was minted here and the outcome
 * is unknown (network failure or 5xx), print it: rerunning with
 * --idempotency-key <key> recovers the same operation instead of starting a
 * second one. */
async function lifecycleRequest(ctx: any, method: string, path: string, opts: { body?: unknown; idempotencyKey?: string }): Promise<any> {
  return sendLifecycle(ctx, method, path, opts.body, lifecycleHeaders(opts.idempotencyKey), opts.idempotencyKey === undefined);
}

async function sendLifecycle(ctx: any, method: string, path: string, body: unknown, headers: Record<string, string>, minted: boolean): Promise<any> {
  try {
    return await ctx.client.request(method, path, { body, headers });
  } catch (e: any) {
    const status = typeof e?.status === 'number' ? e.status : 0;
    if (minted && (status === 0 || status >= 500)) {
      const key = headers['idempotency-key'];
      note(ctx, `idempotency key: ${key} (rerun with --idempotency-key ${key} to recover this same request)`);
    }
    throw e;
  }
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
  { key: 'kind', get: (r) => r.kind || 'local-legacy' },
  { key: 'type', get: (r) => r.type || 'local' },
  { key: 'driver', get: (r) => r.driver || (r.type === 'shared' ? 'object_fuse' : 'local') },
  { key: 'size_gb', header: 'size(gb)', get: (r) => r.size_gb ?? r.sizeGb ?? '-' },
  { key: 'state', get: (r) => r.state || '-' },
  { key: 'deletion', get: (r) => r.deletion_error ? 'error' : r.deletion_completed_at ? 'complete' : r.deletion_started_at ? 'pending' : '-' },
  { key: 'attachments', get: (r) => r.attachment_count ?? r.attachments?.length ?? (r.attachedTo ?? r.attached_to ? 1 : 0) },
];

/** A volume by name or id: a `vol_…` id is looked up by id (then by name),
 *  anything else by name. */
async function resolveVolume(ctx: Ctx, nameOrId: unknown): Promise<VolumeHandle> {
  const value = String(nameOrId ?? '').trim();
  if (!value) throw new CliError('give a volume name or id');
  return viaSdk(() => VolumeHandle.lookup(sdk(ctx), value));
}

const FILE_COLS: Column[] = [
  { key: 'type', get: (r) => r.type === 'directory' ? 'dir' : 'file' },
  { key: 'size_bytes', header: 'size', get: (r) => r.type === 'directory' ? '-' : r.size_bytes },
  { key: 'last_modified', header: 'modified' },
  { key: 'path' },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List volumes, or with a volume, the files in one of its directories: ls [volume] [path].' },
  args: {
    ...GLOBAL_ARGS,
    volume: { type: 'positional', required: false, description: 'Volume name or id (omit to list volumes)' },
    path: { type: 'positional', required: false, description: 'Directory inside the volume (default: the root)' },
    'include-deleted': { type: 'boolean', description: 'Include tombstones and asynchronous Shared Volume deletion progress' },
  },
  run: handler(async (ctx, args) => {
    if (args.volume === undefined) {
      return render(await ctx.client.get('/v1/volumes', { ...(args['include-deleted'] ? { include_deleted: 'true' } : {}) }), ctx.output, COLS);
    }
    const vol = await resolveVolume(ctx, args.volume);
    render(await viaSdk(() => vol.listdir(args.path ?? '/')), ctx.output, FILE_COLS);
  }),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show a volume, or download a file or directory from it: get <volume> [remote] [local].' },
  args: {
    ...GLOBAL_ARGS,
    volume: { type: 'positional', required: true, description: 'Volume name or id' },
    remote: { type: 'positional', required: false, description: 'File or directory inside the volume to download' },
    local: { type: 'positional', required: false, description: 'Local destination (default: its base name here)' },
  },
  run: handler(async (ctx, args) => {
    const vol = await resolveVolume(ctx, args.volume);
    if (args.remote === undefined) return render(vol.volume, ctx.output);
    await downloadPath(ctx, vol, args.remote, args.local);
  }),
});
const getByName = defineCommand({
  meta: { name: 'get-by-name', description: 'Show a volume by exact case-insensitive name.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get('/v1/volumes/by-name', { name: args.name }), ctx.output)),
});
/**
 * The effective, organization-scoped capacity policy.
 *
 * Printed by `pt volume limits`, and read by `pt volume create` before it
 * sends anything so an oversized `--size` fails immediately with the real
 * number instead of after a round trip. The SERVER still enforces it — this is
 * a courtesy, never the gate, and it is deliberately best-effort: an older
 * control plane that does not serve the endpoint must not stop a create that
 * would have succeeded.
 */
const limits = defineCommand({
  meta: { name: 'limits', description: 'Show the capacity policy this organization may create within.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await ctx.client.get('/v1/volumes/limits'), ctx.output)),
});

async function serverCapacityMaxGib(ctx: any): Promise<number | undefined> {
  try {
    const policy = await ctx.client.get('/v1/volumes/limits');
    const maximum = policy?.capacity?.max_gib;
    return Number.isSafeInteger(maximum) && maximum > 0 ? maximum as number : undefined;
  } catch {
    // An older control plane, a network blip, or a permission the token lacks.
    // None of those are a reason to refuse locally: the server decides.
    return undefined;
  }
}

const create = defineCommand({
  meta: { name: 'create', description: 'Create a Local, object-FUSE Shared, or separately-gated JuiceFS Shared Volume.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'string', description: 'Required for Shared Volumes; Local defaults to a deterministic legacy name' },
    type: { type: 'string', default: 'local', description: 'local or shared' },
    driver: { type: 'string', description: 'local, object_fuse, or juicefs (never inferred from shared)' },
    size: { type: 'string', required: true, description: 'Capacity in GiB (2^30 bytes); the wire field keeps its legacy size_gb name' },
    'inode-quota': { type: 'string', description: 'Required logical inode hard quota for --driver juicefs' },
    'idempotency-key': { type: 'string', description: 'Optional (one is generated per run). Pass the same key again to recover this same create request' },
    wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' },
    'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' },
    'mount-path': { type: 'string', description: 'Guest mount path (default /mnt/data)' },
    sandbox: { type: 'string', description: "Pin to this sandbox's host (hot-attaches if it's running)" },
    host: { type: 'string', description: 'Pin to this host id instead' },
  },
  run: handler(async (ctx, args) => {
    const sizeGib = Number(args.size);
    if (!Number.isSafeInteger(sizeGib) || sizeGib < 1) {
      throw new Error('--size must be a positive whole number of GiB (2^30 bytes)');
    }
    // Fail fast with the real ceiling. The server enforces it regardless; this
    // only turns a 413 into a message the caller can act on before sending.
    const maxGib = await serverCapacityMaxGib(ctx);
    if (maxGib !== undefined && sizeGib > maxGib) {
      throw new Error(`--size ${sizeGib} GiB exceeds the ${maxGib} GiB maximum for this organization (see: pt volume limits)`);
    }
    const body: Record<string, unknown> = { type: args.type, size_gb: sizeGib };
    if (args.name) body.name = args.name;
    if (args.driver) body.driver = args.driver;
    if (args['inode-quota']) body.inode_quota = Number(args['inode-quota']);
    if (args['mount-path']) body.mount_path = args['mount-path'];
    if (args.sandbox) body.sandbox_id = args.sandbox;
    if (args.host) body.host_id = args.host;
    await renderVolumeLifecycle(ctx, await lifecycleRequest(ctx, 'POST', '/v1/volumes', { body, idempotencyKey: args['idempotency-key'] }), args.wait === true, args['timeout-ms']);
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
    'idempotency-key': { type: 'string', description: 'Optional (one is generated per run). Pass the same key again to recover this same attach request' },
    wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' },
    'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { sandbox_id: args.sandbox };
    if (args['mount-path']) body.mount_path = args['mount-path'];
    if (args.subpath) body.subpath = args.subpath;
    if (args.mode) body.mode = args.mode;
    await renderVolumeLifecycle(ctx, await lifecycleRequest(ctx, 'POST', `/v1/volumes/${args.id}/attach`, { body, idempotencyKey: args['idempotency-key'] }), args.wait === true, args['timeout-ms']);
  }),
});
const detach = defineCommand({
  meta: { name: 'detach', description: 'Detach a volume from its sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, sandbox: { type: 'string', description: 'Required when a Shared Volume has multiple attachments' }, 'mount-path': { type: 'string', description: 'Required with --sandbox for a specific attachment' }, 'idempotency-key': { type: 'string', description: 'Optional (one is generated per run). Pass the same key again to recover this same detach request' }, wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.sandbox) body.sandbox_id = args.sandbox;
    if (args['mount-path']) body.mount_path = args['mount-path'];
    await renderVolumeLifecycle(ctx, await lifecycleRequest(ctx, 'POST', `/v1/volumes/${args.id}/detach`, { body, idempotencyKey: args['idempotency-key'] }), args.wait === true, args['timeout-ms']);
  }),
});
const rename = defineCommand({
  meta: { name: 'rename', description: 'Rename a volume without moving its data.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, name: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.patch(`/v1/volumes/${args.id}`, { name: args.name }), ctx.output)),
});

const resize = defineCommand({
  meta: { name: 'resize', description: 'Change a Shared Volume size cap; JuiceFS returns a durable operation.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, size: { type: 'positional', required: true }, 'idempotency-key': { type: 'string', description: 'Optional (one is generated per run). Pass the same key again to recover this same resize request' }, wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const size = Number(args.size);
    if (!Number.isSafeInteger(size) || size < 1) throw new Error('size must be a positive integer GiB value');
    // Only a GROWTH can exceed the maximum. Shrinking an already-larger volume
    // stays legal, so the local check never stands in the way of one.
    const current = Number((await ctx.client.get(`/v1/volumes/${resourceIdSegment(args.id, 'volume id')}`).catch(() => null))?.size_gb);
    if (!(Number.isSafeInteger(current) && size <= current)) {
      const maxGib = await serverCapacityMaxGib(ctx);
      if (maxGib !== undefined && size > maxGib) {
        throw new Error(`size ${size} GiB exceeds the ${maxGib} GiB maximum for this organization (see: pt volume limits)`);
      }
    }
    await renderVolumeLifecycle(ctx, await lifecycleRequest(ctx, 'POST', `/v1/volumes/${args.id}/resize`, { body: { size_gb: size }, idempotencyKey: args['idempotency-key'] }), args.wait === true, args['timeout-ms']);
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a volume.' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true, description: 'Volume name or id' }, 'idempotency-key': { type: 'string', description: 'Optional (one is generated per run). Pass the same key again to recover this same delete request' }, wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const vol = await resolveVolume(ctx, args.volume);
    const result = await lifecycleRequest(ctx, 'DELETE', `/v1/volumes/${resourceIdSegment(vol.id, 'volume id')}`, { idempotencyKey: args['idempotency-key'] });
    if (result?.kind) return renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
    note(ctx, paint.green('✓') + (result?.state === 'deleting'
      ? ` deletion requested for ${args.volume}; object reaping is in progress`
      : ` deleted ${args.volume}`));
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
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, 'idempotency-key': { type: 'string', description: 'Optional (one is generated per run). Pass the same key again to recover this same checkpoint request' }, wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const result = await lifecycleRequest(ctx, 'POST', `/v1/volumes/${args.id}/snapshots`, { body: {}, idempotencyKey: args['idempotency-key'] });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const snapshotsRestore = defineCommand({
  meta: { name: 'restore', description: 'Restore a checkpoint. JuiceFS restore always forks a new volume; it never overwrites the source.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, snapshot: { type: 'positional', required: true }, name: { type: 'string', description: 'Optional name for the new JuiceFS fork volume' }, 'idempotency-key': { type: 'string', description: 'Optional (one is generated per run). Pass the same key again to recover this same restore request' }, wait: { type: 'boolean', description: 'Wait for the returned JuiceFS restore-fork operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const result = await lifecycleRequest(ctx, 'POST', `/v1/volumes/${args.id}/snapshots/${args.snapshot}/restore`, { body: args.name ? { name: args.name } : {}, idempotencyKey: args['idempotency-key'] });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const snapshotsDelete = defineCommand({
  meta: { name: 'rm', description: 'Delete an explicit volume snapshot (irreversible).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, snapshot: { type: 'positional', required: true }, 'idempotency-key': { type: 'string', description: 'Optional (one is generated per run). Pass the same key again to recover this same checkpoint delete request' }, wait: { type: 'boolean', description: 'Wait for a returned JuiceFS operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const result = await lifecycleRequest(ctx, 'DELETE', `/v1/volumes/${args.id}/snapshots/${args.snapshot}`, { idempotencyKey: args['idempotency-key'] });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const snapshots = defineCommand({
  meta: { name: 'snapshots', description: 'Manage explicit volume snapshots and JuiceFS checkpoints.' },
  subCommands: { list: snapshotsList, ls: snapshotsList, create: snapshotsCreate, restore: snapshotsRestore, rm: snapshotsDelete, delete: snapshotsDelete },
});

const usageReconcile = defineCommand({
  meta: { name: 'reconcile', description: 'Queue read-only JuiceFS logical-byte and inode reconciliation.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, 'idempotency-key': { type: 'string', description: 'Optional (one is generated per run). Pass the same key again to recover this same reconciliation request' }, wait: { type: 'boolean', description: 'Wait for the returned operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: handler(async (ctx, args) => {
    const result = await lifecycleRequest(ctx, 'POST', `/v1/volumes/${args.id}/usage/reconcile`, { body: {}, idempotencyKey: args['idempotency-key'] });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const usage = defineCommand({ meta: { name: 'usage', description: 'Inspect or reconcile JuiceFS logical usage.' }, subCommands: { reconcile: usageReconcile } });

// Durability. A barrier VERIFIES, it does not flush: an acknowledged
// close()/fsync() is already accepted by the durable store, so the receipt
// names exactly what it covers and says whether that coverage could be
// confirmed. It blocks no writer.
const syncStatus = defineCommand({
  meta: { name: 'status', description: 'Durability class, per-attachment write state, and the last receipt that proved anything.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/volumes/${resourceIdSegment(args.id, 'volume id')}/sync`), ctx.output)),
});
const syncBarrier = defineCommand({
  meta: { name: 'barrier', description: 'Take a durability barrier and print its receipt with the idempotency_key it used; rerun with --idempotency-key <that key> to recover the same receipt.' },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    'idempotency-key': { type: 'string', description: 'Optional (one is generated per run and printed). Resend it to recover THIS receipt instead of taking a second one' },
    wait: { type: 'boolean', description: 'Poll until the receipt settles or the local timeout elapses' },
    'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' },
  },
  run: handler(async (ctx, args) => {
    // The key is part of the receipt's identity: print it with the receipt so
    // a rerun with --idempotency-key recovers this same receipt.
    const headers = lifecycleHeaders(args['idempotency-key']);
    const idempotency_key = headers['idempotency-key'];
    const receipt = await sendLifecycle(ctx, 'POST', `/v1/volumes/${resourceIdSegment(args.id, 'volume id')}/barriers`, {}, headers, args['idempotency-key'] === undefined) as Record<string, unknown>;
    if (args.wait !== true || receipt.state !== 'pending') return render({ ...receipt, idempotency_key }, ctx.output);
    render({ ...(await waitForVolumeBarrier(ctx, args.id, String(receipt.barrier_id), args['timeout-ms'] ? Number(args['timeout-ms']) : 60_000) as Record<string, unknown>), idempotency_key }, ctx.output);
  }),
});
const syncReceipt = defineCommand({
  meta: { name: 'receipt', description: 'Read one barrier receipt; --wait-ms blocks server-side for at most 5000 ms.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, barrier: { type: 'positional', required: true }, 'wait-ms': { type: 'string', description: '0 through 5000' } },
  run: handler(async (ctx, args) => {
    const waitMs = args['wait-ms'] === undefined ? 0 : Number(args['wait-ms']);
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 5_000) throw new Error('--wait-ms must be an integer from 0 through 5000');
    render(await ctx.client.get(`/v1/volumes/${resourceIdSegment(args.id, 'volume id')}/barriers/${resourceIdSegment(args.barrier, 'barrier id')}`, { wait_ms: waitMs }), ctx.output);
  }),
});
const sync = defineCommand({
  meta: { name: 'sync', description: 'Read durability status and take verifiable barriers.' },
  subCommands: { status: syncStatus, barrier: syncBarrier, receipt: syncReceipt },
});

/** Poll one receipt until it settles. A `pending` receipt is not a failure and
 *  an `uncertain` one is not a retry signal: both are returned as they are,
 *  because taking a second barrier answers a different question. */
async function waitForVolumeBarrier(ctx: any, volumeId: string, barrierId: string, timeoutMs: number): Promise<Record<string, unknown>> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) {
    throw new Error('--timeout-ms must be an integer from 1 through 3600000');
  }
  const deadline = Date.now() + timeoutMs;
  let receipt: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    receipt = await ctx.client.get(`/v1/volumes/${resourceIdSegment(volumeId, 'volume id')}/barriers/${resourceIdSegment(barrierId, 'barrier id')}`,
      { wait_ms: Math.min(5_000, Math.max(0, remaining)) }) as Record<string, unknown>;
    if (receipt.state !== 'pending') return receipt;
  }
  // The local wait ran out. Say so, and hand back the receipt as it stands —
  // never a state it has not reached.
  throw new Error(`barrier ${barrierId} was still pending after ${timeoutMs}ms; poll it with \`pt volume sync receipt ${volumeId} ${barrierId}\``);
}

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
  run: handler(async (ctx, args) => { const result = await lifecycleRequest(ctx, 'POST', `/v1/git-projects/${args.project}/usage/reconcile`, { body: {}, idempotencyKey: args['idempotency-key'] }); await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']); }),
});
const gitProjectDelete = defineCommand({
  meta: { name: 'delete', description: 'Purge a canonical Git project after all workspaces are deleted; host receipt proves quota release.' },
  args: { ...GLOBAL_ARGS, project: { type: 'positional', required: true }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: handler(async (ctx, args) => {
    const result = await lifecycleRequest(ctx, 'DELETE', `/v1/git-projects/${args.project}`, { body: {}, idempotencyKey: args['idempotency-key'] });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const gitProjectMerge = defineCommand({
  meta: { name: 'merge', description: 'Request a durable host-side project merge.' },
  args: { ...GLOBAL_ARGS, project: { type: 'positional', required: true }, source: { type: 'string', required: true }, target: { type: 'string', required: true }, 'expected-target': { type: 'string' }, message: { type: 'string' }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: handler(async (ctx, args) => {
    const result = await lifecycleRequest(ctx, 'POST', `/v1/git-projects/${args.project}/merge`, { body: { source_branch: args.source, target_branch: args.target, ...(args['expected-target'] ? { expected_target: args['expected-target'] } : {}), ...(args.message ? { message: args.message } : {}) }, idempotencyKey: args['idempotency-key'] });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const gitProjects = defineCommand({ meta: { name: 'projects', description: 'Inspect, reconcile, merge, or receipt-proven-purge canonical Git projects.' }, subCommands: { list: gitProjectsList, ls: gitProjectsList, workspaces: gitProjectWorkspaces, merges: gitProjectMerges, usage: defineCommand({ meta: { name: 'usage', description: 'Observe canonical Git project hard-quota usage.' }, subCommands: { reconcile: gitProjectUsageReconcile } }), merge: gitProjectMerge, delete: gitProjectDelete } });
const gitWorkspaceCreate = defineCommand({
  meta: { name: 'create', description: 'Create a Git workspace export. Guests receive project files, not .git or a remote.' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true }, project: { type: 'string', required: true }, sandbox: { type: 'string', required: true }, branch: { type: 'string' }, 'base-commit': { type: 'string' }, 'mount-path': { type: 'string' }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: handler(async (ctx, args) => {
    const result = await lifecycleRequest(ctx, 'POST', `/v1/volumes/${resourceIdSegment(args.volume, 'volume id')}/git/workspaces`, { body: { project_id: args.project, sandbox_id: args.sandbox, ...(args.branch ? { branch: args.branch } : {}), ...(args['base-commit'] ? { base_commit: args['base-commit'] } : {}), ...(args['mount-path'] ? { mount_path: args['mount-path'] } : {}) }, idempotencyKey: args['idempotency-key'] });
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
  run: handler(async (ctx, args) => { const result = await lifecycleRequest(ctx, 'POST', `/v1/git-workspaces/${args.id}/checkpoints`, { body: { ...(args['expected-head'] ? { expected_head: args['expected-head'] } : {}), ...(args.message ? { message: args.message } : {}) }, idempotencyKey: args['idempotency-key'] }); await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']); }),
});
const gitWorkspaceRestore = defineCommand({
  meta: { name: 'restore', description: 'Restore a Git workspace to an immutable checkpoint.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, checkpoint: { type: 'positional', required: true }, 'expected-head': { type: 'string' }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: handler(async (ctx, args) => { const result = await lifecycleRequest(ctx, 'POST', `/v1/git-workspaces/${args.id}/restore`, { body: { checkpoint_id: args.checkpoint, ...(args['expected-head'] ? { expected_head: args['expected-head'] } : {}) }, idempotencyKey: args['idempotency-key'] }); await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']); }),
});
const gitWorkspaceDelete = defineCommand({
  meta: { name: 'rm', description: 'Delete or retain a Git workspace after the attachment fence detaches it.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, 'retention-days': { type: 'string' }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: handler(async (ctx, args) => { const retention = args['retention-days'] === undefined ? undefined : Number(args['retention-days']); if (retention !== undefined && (!Number.isSafeInteger(retention) || retention < 0 || retention > 365)) throw new Error('--retention-days must be an integer from 0 through 365'); const result = await lifecycleRequest(ctx, 'DELETE', `/v1/git-workspaces/${args.id}`, { body: retention === undefined ? {} : { retention_days: retention }, idempotencyKey: args['idempotency-key'] }); await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']); }),
});
const gitWorkspaces = defineCommand({ meta: { name: 'workspaces', description: 'Create, inspect, checkpoint, restore, and delete Git workspace exports.' }, subCommands: { create: gitWorkspaceCreate, get: gitWorkspaceGet, status: gitWorkspaceRead('status'), diff: gitWorkspaceRead('diff'), log: gitWorkspaceRead('log'), branches: gitWorkspaceRead('branches'), checkpoints: defineCommand({ meta: { name: 'checkpoints', description: 'List Git checkpoints.' }, subCommands: { list: gitWorkspaceCheckpointsList, ls: gitWorkspaceCheckpointsList } }), checkpoint: gitWorkspaceCheckpoint, restore: gitWorkspaceRestore, rm: gitWorkspaceDelete, delete: gitWorkspaceDelete } });
const git = defineCommand({ meta: { name: 'git', description: 'Development-gated Git workspaces over JuiceFS; repository internals stay hidden.' }, subCommands: { projects: gitProjects, workspaces: gitWorkspaces } });

const filesList = defineCommand({
  meta: { name: 'list', description: 'List a Shared Volume directory.' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true, description: 'Volume name or id' }, path: { type: 'string' }, cursor: { type: 'string' }, limit: { type: 'string' } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/volumes/${await volumeId(ctx, args)}/files`, {
    path: args.path, cursor: args.cursor, limit: args.limit ? Number(args.limit) : undefined,
  }), ctx.output)),
});
const filesStat = defineCommand({
  meta: { name: 'stat', description: 'Show a Shared Volume file or directory marker.' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true, description: 'Volume name or id' }, path: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.get(`/v1/volumes/${await volumeId(ctx, args)}/files/stat`, { path: args.path }), ctx.output)),
});
const filesMkdir = defineCommand({
  meta: { name: 'mkdir', description: 'Create a Shared Volume directory marker.' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true, description: 'Volume name or id' }, path: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.post(`/v1/volumes/${await volumeId(ctx, args)}/files/mkdir`, { path: args.path }), ctx.output)),
});
const filesRm = defineCommand({
  meta: { name: 'rm', description: 'Delete a Shared Volume file, or a directory with -r (irreversible).' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true, description: 'Volume name or id' }, path: { type: 'positional', required: true }, recursive: { type: 'boolean', alias: 'r', description: 'Delete a directory and everything in it' } },
  run: handler(async (ctx, args) => render(await ctx.client.request('DELETE', `/v1/volumes/${await volumeId(ctx, args)}/files`, { body: { path: args.path, recursive: args.recursive === true } }), ctx.output)),
});
const filesCopy = defineCommand({
  meta: { name: 'copy', description: 'Copy a Shared Volume file. Destination creation is atomic; source is not locked.' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true, description: 'Volume name or id' }, source: { type: 'positional', required: true }, destination: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.post(`/v1/volumes/${await volumeId(ctx, args)}/files/copy`, { source_path: args.source, destination_path: args.destination }), ctx.output)),
});
const filesMove = defineCommand({
  meta: { name: 'move', description: 'Move a Shared Volume file (copy + delete; non-atomic).' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true, description: 'Volume name or id' }, source: { type: 'positional', required: true }, destination: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.post(`/v1/volumes/${await volumeId(ctx, args)}/files/move`, { source_path: args.source, destination_path: args.destination }), ctx.output)),
});
const filesPresign = defineCommand({
  meta: { name: 'presign', description: 'Create a short-lived, path-bound download URL.' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true, description: 'Volume name or id' }, path: { type: 'positional', required: true }, 'expires-in': { type: 'string' }, 'content-type': { type: 'string' } },
  run: handler(async (ctx, args) => render(await ctx.client.post(`/v1/volumes/${await volumeId(ctx, args)}/files/presign`, {
    path: args.path, operation: 'download',
    ...(args['expires-in'] ? { expires_in: Number(args['expires-in']) } : {}),
    ...(args['content-type'] ? { content_type: args['content-type'] } : {}),
  }), ctx.output)),
});

/** A volume path argument; "." or "/" names the volume root. */
function volumeDirPath(path: string): string {
  const trimmed = path.replace(/^\/+|\/+$/g, '');
  return trimmed === '.' ? '' : trimmed;
}
const MIB = 1024 * 1024;

function parseSize(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const m = /^(\d+)\s*([kmg]i?b?|b)?$/i.exec(raw.trim());
  if (!m) throw new Error(`${flag}: expected a size like 64M or 67108864`);
  const unit = (m[2] ?? 'b').toLowerCase()[0];
  return Number(m[1]) * (unit === 'k' ? 1024 : unit === 'm' ? MIB : unit === 'g' ? 1024 * MIB : 1);
}

async function fileSha256(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * MIB })) h.update(chunk as Buffer);
  return h.digest('hex');
}

type MultipartFlags = { partSize?: number; concurrency?: number; resume: boolean; sha256: boolean };

/**
 * One large file as a resumable multipart upload with progress. Falls back to
 * a single PUT where multipart is unavailable (object-storage volumes). On
 * failure the session stays open: re-running the same command resumes it.
 */
async function uploadLargeFile(ctx: Ctx, volumeId: string, source: string, dest: string, size: number, flags: MultipartFlags): Promise<Record<string, unknown>> {
  const sha256 = flags.sha256 ? await fileSha256(source) : undefined;
  const started = Date.now();
  const bar = ctx.quiet ? { update(_s: string) {}, stop(_f?: string) {} } : spinner(`uploading ${source}`);
  let firstSent = -1;
  const onProgress = (p: MultipartUploadProgress) => {
    if (firstSent < 0) firstSent = p.uploadedBytes;
    const sent = p.uploadedBytes - firstSent;
    const secs = Math.max((Date.now() - started) / 1000, 0.001);
    bar.update(`${source}: ${(p.uploadedBytes / MIB).toFixed(0)}/${(p.totalBytes / MIB).toFixed(0)} MiB, part ${p.partsDone}/${p.partCount}`
      + `, ${(sent / MIB / secs).toFixed(1)} MiB/s${p.resumedBytes ? ` (resumed ${(p.resumedBytes / MIB).toFixed(0)} MiB)` : ''}`);
  };
  try {
    const out = await sdk(ctx).volumes.files.uploadMultipart(volumeId, dest, bunStreamingIO().file(source), {
      partSize: flags.partSize, concurrency: flags.concurrency, resume: flags.resume ? 'auto' : 'never', sha256, onProgress,
    });
    bar.stop(paint.green('✓') + ` uploaded ${source} → ${dest} in ${((Date.now() - started) / 1000).toFixed(1)} s`
      + (out.resumed ? ` (resumed upload, ${out.skipped_parts} part(s) already there)` : ''));
    return out as unknown as Record<string, unknown>;
  } catch (e) {
    bar.stop();
    if (e instanceof PlatinumError && e.code === 'multipart_upload_unavailable') {
      return await ctx.client.put(`/v1/volumes/${resourceIdSegment(volumeId, 'volume id')}/files`, bunStreamingIO().file(source), { path: dest }) as Record<string, unknown>;
    }
    if (e instanceof PlatinumError && e.uploadId) {
      note(ctx, paint.yellow(`upload ${e.uploadId} is still open; re-run the same command to send only the missing parts`
        + ` (or: pt volume files uploads abort ${volumeId} ${e.uploadId})`));
    }
    return viaSdk(() => Promise.reject(e));
  }
}

const multipartArgs = {
  'part-size': { type: 'string', description: 'Multipart part size for large files, e.g. 64M (1 MiB multiple, at least 5M)' },
  concurrency: { type: 'string', description: 'Parts uploaded in parallel (default 4)' },
  resume: { type: 'boolean', default: true, description: 'Continue an open upload of the same file (--no-resume starts over)' },
  sha256: { type: 'boolean', description: 'Hash the file locally and have the host verify the assembled file' },
} as const;

function multipartFlags(args: Record<string, unknown>): MultipartFlags {
  const concurrency = args.concurrency === undefined ? undefined : Number(args.concurrency);
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64)) throw new Error('--concurrency: expected an integer from 1 to 64');
  return { partSize: parseSize(args['part-size'] as string | undefined, '--part-size'), concurrency, resume: args.resume !== false, sha256: args.sha256 === true };
}

/** The id of the volume named (or identified) by `args.volume`. */
async function volumeId(ctx: Ctx, args: { volume?: unknown }): Promise<string> {
  return resourceIdSegment((await resolveVolume(ctx, args.volume)).id, 'volume id');
}

/**
 * A local directory as a batch upload: small files in tar archives, large
 * ones as resumable multipart uploads, one request at a time. A failure
 * part-way prints what did and did not arrive; nothing is rolled back.
 */
async function uploadDirectory(ctx: Ctx, vol: VolumeHandle, source: string, dest: string, flags: MultipartFlags): Promise<Record<string, unknown>> {
  const started = Date.now();
  const bar = ctx.quiet ? { update(_s: string) {}, stop(_f?: string) {} } : spinner(`uploading ${source}`);
  const onProgress = (p: BatchUploadProgress) => {
    const where = p.phase === 'archive' ? `batch ${p.batch}/${p.batches}` : p.path ?? '';
    bar.update(`${source}: ${p.files}/${p.totalFiles} files, ${(p.bytes / MIB).toFixed(0)}/${(p.totalBytes / MIB).toFixed(0)} MiB (${where})`);
  };
  try {
    const result = await vol.batchUpload((b) => { b.putDirectory(source, dest); }, {
      onProgress,
      multipart: {
        ...(flags.partSize !== undefined ? { partSize: flags.partSize } : {}),
        ...(flags.concurrency !== undefined ? { concurrency: flags.concurrency } : {}),
        resume: flags.resume ? 'auto' : 'never',
      },
    });
    bar.stop(paint.green('✓') + ` uploaded ${source} → /${dest} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    if (result.skipped) note(ctx, paint.yellow(`skipped ${result.skipped} symlink/special entries`));
    return { path: dest, ...result };
  } catch (e) {
    bar.stop();
    if (e instanceof BatchUploadError) {
      note(ctx, paint.yellow(`${e.uploaded.length} file(s) uploaded, ${e.failed.length} failed or uncertain, ${e.remaining.length} not sent`));
      for (const f of e.failed.slice(0, 10)) note(ctx, paint.dim(`  ${f.uncertain ? 'uncertain' : 'failed'}: ${f.path}`));
    }
    return viaSdk(() => Promise.reject(e));
  }
}

/** Download a file (streamed) or a directory (as a tar, extracted) to `local`. */
async function downloadPath(ctx: Ctx, vol: VolumeHandle, remotePath: string, local?: string): Promise<void> {
  const remote = normalizeVolumePath(remotePath, { allowRoot: true });
  const stat = remote ? await viaSdk(() => vol.stat(remote)) : { type: 'directory' };
  if (stat.type === 'directory') {
    const dest = local ?? (remote ? basename(remote) : undefined);
    if (!dest) throw new CliError('give a local directory to download the volume root into');
    const response = await viaSdk(() => sdk(ctx).volumes.files.downloadArchive(vol.id, remote));
    mkdirSync(dest, { recursive: true });
    await extractTar(response.body, dest);
    const skipped = Number(response.headers.get('x-pt-skipped-entries') ?? 0);
    note(ctx, paint.green('✓') + ` downloaded /${remote} → ${dest}${skipped ? ` (${skipped} symlink/special entries skipped)` : ''}`);
    return;
  }
  let dest = local ?? basename(remote);
  if (existsSync(dest) && statSync(dest).isDirectory()) dest = join(dest, basename(remote));
  const response = await viaSdk(() => sdk(ctx).volumes.files.download(vol.id, remote));
  // Bun consumes the Response body directly into the destination file; this
  // stays bounded even for multi-gigabyte files.
  await bunStreamingIO().write(dest, response);
  note(ctx, paint.green('✓') + ` downloaded /${remote} → ${dest}`);
}

const filesUpload = defineCommand({
  meta: { name: 'upload', description: 'Upload a local file, or a whole directory, to a Shared Volume. A directory is sent as tar batches (JuiceFS volumes); files over 64 MiB go as resumable multipart uploads.' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true, description: 'Volume name or id' }, source: { type: 'positional', required: true }, path: { type: 'string', required: true, description: 'Destination path inside the volume ("." for the root when uploading a directory)' }, ...multipartArgs },
  run: handler(async (ctx, args) => {
    const info = (() => { try { return statSync(args.source); } catch { return null; } })();
    if (!info) throw new Error(`source does not exist: ${args.source}`);
    const flags = multipartFlags(args as Record<string, unknown>);
    const vol = await resolveVolume(ctx, args.volume);
    if (!info.isDirectory()) {
      if (info.size > MULTIPART_UPLOAD_THRESHOLD || flags.partSize !== undefined) {
        render(await uploadLargeFile(ctx, vol.id, args.source, args.path, info.size, flags), ctx.output);
        return;
      }
      // BunFile is a Blob: fetch streams it and derives Content-Length without
      // materializing the whole file in the CLI process.
      render(await ctx.client.put(`/v1/volumes/${resourceIdSegment(vol.id, 'volume id')}/files`, bunStreamingIO().file(args.source), { path: args.path }), ctx.output);
      return;
    }
    render(await uploadDirectory(ctx, vol, args.source, volumeDirPath(args.path), flags), ctx.output);
  }),
});
const filesDownload = defineCommand({
  meta: { name: 'download', description: 'Download a Shared Volume file, or a whole directory (JuiceFS volumes), to a local path.' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true, description: 'Volume name or id' }, path: { type: 'positional', required: true }, destination: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => downloadPath(ctx, await resolveVolume(ctx, args.volume), args.path, args.destination)),
});

const uploadsList = defineCommand({
  meta: { name: 'list', description: 'List multipart uploads of a JuiceFS volume (open ones by default).' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true, description: 'Volume name or id' }, path: { type: 'string' }, state: { type: 'string', description: 'active (default), completed, aborted, expired, failed, or all' } },
  run: handler(async (ctx, args) => {
    const id = await volumeId(ctx, args);
    const out = await viaSdk(() => sdk(ctx).volumes.files.uploads.list(id, { path: args.path, state: args.state as any }));
    render(out.uploads, ctx.output, [
      { key: 'upload_id', header: 'UPLOAD' }, { key: 'path', header: 'PATH' }, { key: 'state', header: 'STATE' },
      { key: 'size_bytes', header: 'SIZE' }, { key: 'received_part_count', header: 'PARTS' }, { key: 'part_count', header: 'OF' },
      { key: 'expires_at', header: 'EXPIRES' },
    ]);
  }),
});
const uploadsAbort = defineCommand({
  meta: { name: 'abort', description: 'Abort an open multipart upload and remove what it staged.' },
  args: { ...GLOBAL_ARGS, volume: { type: 'positional', required: true, description: 'Volume name or id' }, upload: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const id = await volumeId(ctx, args);
    render(await viaSdk(() => sdk(ctx).volumes.files.uploads.abort(id, args.upload)), ctx.output);
  }),
});
const filesUploads = defineCommand({
  meta: { name: 'uploads', description: 'Inspect and abort resumable multipart uploads (JuiceFS volumes).' },
  subCommands: { list: uploadsList, ls: uploadsList, abort: uploadsAbort },
});

const files = defineCommand({
  meta: { name: 'files', description: 'Manage files in a Shared Volume without attaching it to a sandbox.' },
  subCommands: { list: filesList, ls: filesList, stat: filesStat, mkdir: filesMkdir, rm: filesRm, delete: filesRm, copy: filesCopy, move: filesMove, presign: filesPresign, upload: filesUpload, uploads: filesUploads, download: filesDownload },
});

const put = defineCommand({
  meta: { name: 'put', description: 'Upload a local file or directory to a volume: put <volume> <local> [remote]. Directories go as tar batches; files over 64 MiB as resumable multipart uploads. An existing file is replaced.' },
  args: {
    ...GLOBAL_ARGS,
    volume: { type: 'positional', required: true, description: 'Volume name or id' },
    local: { type: 'positional', required: true, description: 'Local file or directory' },
    remote: { type: 'positional', required: false, description: 'Destination inside the volume (default: /<base name>)' },
    ...multipartArgs,
  },
  run: handler(async (ctx, args) => {
    const info = (() => { try { return statSync(args.local); } catch { return null; } })();
    if (!info) throw new CliError(`local path does not exist: ${args.local}`);
    const flags = multipartFlags(args as Record<string, unknown>);
    const remote = normalizeVolumePath(args.remote ?? basename(resolve(args.local)), { allowRoot: info.isDirectory() });
    const vol = await resolveVolume(ctx, args.volume);
    if (info.isDirectory()) return render(await uploadDirectory(ctx, vol, args.local, remote, flags), ctx.output);
    if (info.size > MULTIPART_UPLOAD_THRESHOLD || flags.partSize !== undefined) {
      return render(await uploadLargeFile(ctx, vol.id, args.local, remote, info.size, flags), ctx.output);
    }
    render(await viaSdk(() => vol.putFile(args.local, remote)), ctx.output);
  }),
});

const cp = defineCommand({
  meta: { name: 'cp', description: 'Copy files inside a volume into a directory: cp <volume> <src...> <dst-dir>. Files only; each keeps its base name.' },
  args: {
    ...GLOBAL_ARGS,
    volume: { type: 'positional', required: true, description: 'Volume name or id' },
    src: { type: 'positional', required: true, description: 'File(s) to copy' },
    dst: { type: 'positional', required: true, description: 'Destination directory' },
  },
  run: handler(async (ctx, args) => {
    const positionals = (args._ as unknown[]).map(String);
    if (positionals.length < 3) throw new CliError('usage: pt volume cp <volume> <src...> <dst-dir>');
    const vol = await resolveVolume(ctx, positionals[0]);
    render(await viaSdk(() => vol.copyFiles(positionals.slice(1, -1), positionals[positionals.length - 1]!)), ctx.output);
  }),
});

export const volumeCommand = defineCommand({
  meta: { name: 'volume', description: 'Manage persistent volumes and their files.' },
  subCommands: { list, ls: list, get, 'get-by-name': getByName, limits, create, rename, resize, attach, detach, attachments, snapshots, checkpoints: snapshots, sync, usage, operations, git, files, put, cp, rm, delete: rm },
});
