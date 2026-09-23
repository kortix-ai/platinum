import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createWriteStream, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { basename, join, resolve as resolvePath } from 'node:path';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { defineCommand } from 'citty';
import {
  NotFoundError, PlatinumError, QuotaExceededError, ServiceUnavailableError, ValidationError,
  VOLUME_UPLOAD_PART_BYTES,
  type Platinum, type Volume, type VolumeFileEntry, type VolumeMount, type VolumeSnapshot, type VolumeWaitOptions,
} from '@platinum-dev/sdk';
import { GLOBAL_ARGS, handler, note, resourceIdSegment, sdk, spinner, viaSdk } from '../util';
import { CliError, type Ctx } from '../context';
import { render, paint, type Column } from '../output';
import { ARCHIVE_BATCH_BYTES, batchBySize, buildTar, extractTar, planArchive, type TarEntry } from '../volumeArchive';

function lifecycleHeaders(key?: string): Record<string, string> {
  // One key per command run, minted before any I/O when the caller passes
  // none. The CLI never retries a request, so the key covers exactly one
  // request; lifecycleRequest() prints it if the outcome is unknown so the
  // command can be rerun with --idempotency-key to recover the same operation.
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

/** Initial receipts carry operation_id but are not operation rows. Only use a
 * bare id when the response is visibly operation-shaped, so --wait never turns
 * a resource id into a poll URL. */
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

// ── addressing, errors, waiting ─────────────────────────────────────────────

const VOLUME_REF = /^[A-Za-z0-9._-]{1,128}$/;

/** A volume argument: its id (vol_...) or its name. Checked before it becomes
 * a URL segment, so "." and ".." can never walk the route. */
export function volumeRef(value: unknown): string {
  const ref = String(value ?? '');
  if (!VOLUME_REF.test(ref) || ref === '.' || ref === '..') {
    throw new CliError('volume must be its id (vol_...) or its name (1-64 of A-Z a-z 0-9 . _ -)');
  }
  return ref;
}

/** handler() for commands whose `volume` positional may be a name: the other
 * resource ids keep the usual check, the volume gets volumeRef(). */
function volumeHandler(fn: (ctx: Ctx, args: any) => unknown | Promise<unknown>) {
  return handler(async (ctx, args) => {
    if (args.volume !== undefined) volumeRef(args.volume);
    for (const key of ['sandbox', 'snapshot', 'upload', 'project', 'workspace'] as const) {
      if (args[key] !== undefined) resourceIdSegment(args[key], `${key} id`);
    }
    await fn(ctx, args);
  }, { resourceIds: false });
}

/** The id behind a volume argument, for the routes that take an id only. */
async function volumeIdOf(ctx: Ctx, ref: string): Promise<string> {
  return ref.startsWith('vol_') ? resourceIdSegment(ref, 'volume id') : (await call(() => sdk(ctx).volumes.get(volumeRef(ref)))).id;
}

/**
 * Run one SDK call and turn its failure into one actionable line: a hint keyed
 * by the API's error code where the next step is obvious, the Retry-After on a
 * 503, and the limit on a quota refusal. Everything else prints as every other
 * command's `✗ (status) message [code]`.
 */
async function call<T>(fn: () => Promise<T>, hints: Record<string, string> = {}): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof PlatinumError) {
      const body = e.body as { error?: string } | undefined;
      const message = String(body?.error ?? e.message);
      if (e instanceof ServiceUnavailableError) {
        const permanent = (e.body as { retryable?: boolean } | undefined)?.retryable === false;
        throw new CliError(`(503) ${message}`, permanent ? 'not enabled here; retrying will not help' : e.retryAfterSeconds ? `retry in ${e.retryAfterSeconds}s` : 'retry shortly');
      }
      if (e instanceof QuotaExceededError) {
        const numbers = e.limit !== undefined ? ` (limit ${e.limit}${e.requested !== undefined ? `, requested ${e.requested}` : ''})` : '';
        throw new CliError(`(${e.status}) ${message}${numbers}`, hints.quota_exceeded ?? 'see: pt volume limits');
      }
      const hint = e.code ? hints[e.code] : undefined;
      if (hint) throw new CliError(`(${e.status}) ${message} [${e.code}]`, hint);
      if (e.status === 0 && e instanceof ValidationError) throw new CliError(e.message);
    }
    return viaSdk(() => Promise.reject(e));
  }
}

const waitArgs = {
  wait: { type: 'boolean', default: true, description: 'Return the first answer instead of waiting until it settles' },
  'timeout-ms': { type: 'string', description: 'Wait cap (default 300000)' },
} as const;

function waitOpts(args: Record<string, unknown>): VolumeWaitOptions {
  const raw = args['timeout-ms'];
  const timeoutMs = raw === undefined ? undefined : Number(raw);
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000)) {
    throw new CliError('--timeout-ms must be an integer from 1 through 3600000');
  }
  return { wait: args.wait !== false, timeoutMs };
}

function positiveGiB(raw: unknown, what: string): number {
  const gib = Number(raw);
  if (!Number.isSafeInteger(gib) || gib < 1) throw new CliError(`${what} must be a positive whole number of GiB (2^30 bytes)`);
  return gib;
}

// ── formatting ──────────────────────────────────────────────────────────────

function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '-';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return i === 0 ? `${v} B` : `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}

const STATUS_PAINT: Record<string, (s: string) => string> = {
  ready: paint.green, attached: paint.green, creating: paint.yellow, attaching: paint.yellow,
  deleting: paint.yellow, detaching: paint.yellow, failed: paint.red,
};
const status = (s: string) => (STATUS_PAINT[s] ?? ((x: string) => x))(s);

const VOLUME_COLS: Column[] = [
  { key: 'id' },
  { key: 'name' },
  { key: 'status', get: (r) => status(r.status) },
  { key: 'size', get: (r) => `${r.size_gib} GiB` },
  { key: 'used', get: (r) => bytes(r.used_bytes) },
  { key: 'created', get: (r) => r.created_at ?? '-' },
];
const MOUNT_COLS: Column[] = [
  { key: 'sandbox_id', header: 'sandbox' },
  { key: 'mount_path', header: 'mount path' },
  { key: 'access', get: (r) => (r.read_only ? 'ro' : 'rw') },
  { key: 'sub_path', header: 'sub path', get: (r) => r.sub_path || '/' },
  { key: 'status', get: (r) => status(r.status) },
];
const SNAPSHOT_COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name ?? '-' },
  { key: 'status', get: (r) => status(r.status) },
  { key: 'created', get: (r) => r.created_at ?? '-' },
];
const FILE_COLS: Column[] = [
  { key: 'path' },
  { key: 'type' },
  { key: 'size', get: (r) => (r.type === 'file' ? bytes(r.size) : '-') },
  { key: 'modified', get: (r) => r.mtime ?? '-' },
];

/** One volume, as the table user reads it or as the raw object. */
function renderVolume(ctx: Ctx, volume: Volume): void {
  render(ctx.output === 'table' ? [volume] : volume, ctx.output, VOLUME_COLS);
}

// ── volumes ─────────────────────────────────────────────────────────────────

const volumeArg = { type: 'positional', required: true, description: 'Volume id (vol_...) or name' } as const;

const list = defineCommand({
  meta: { name: 'list', description: 'List volumes.' },
  args: { ...GLOBAL_ARGS, name: { type: 'string', description: 'Only the volume with this exact (case-insensitive) name' } },
  run: volumeHandler(async (ctx, args) => {
    render(await call(() => sdk(ctx).volumes.list(args.name ? { name: String(args.name) } : undefined)), ctx.output, VOLUME_COLS);
  }),
});
const get = defineCommand({
  meta: { name: 'get', description: 'Show one volume, by id or by name.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg },
  run: volumeHandler(async (ctx, args) => renderVolume(ctx, await call(() => sdk(ctx).volumes.get(args.volume)))),
});
const getByName = defineCommand({
  meta: { name: 'get-by-name', description: 'Show a volume by exact case-insensitive name.' },
  args: { ...GLOBAL_ARGS, name: { type: 'positional', required: true } },
  run: volumeHandler(async (ctx, args) => renderVolume(ctx, await call(() => sdk(ctx).volumes.getByName(String(args.name))))),
});
/**
 * The effective, organization-scoped capacity policy.
 *
 * Printed by `pt volume limits`, and read by `pt volume create` before it
 * sends anything so an oversized `--size` fails immediately with the real
 * number instead of after a round trip. The SERVER still enforces it: this is
 * a courtesy, never the gate, and it is deliberately best-effort.
 */
const limits = defineCommand({
  meta: { name: 'limits', description: 'Show the capacity policy this organization may create within.' },
  args: { ...GLOBAL_ARGS },
  run: volumeHandler(async (ctx) => render(await call(() => sdk(ctx).volumes.limits()), ctx.output)),
});

async function serverCapacityMaxGib(client: Platinum): Promise<number | undefined> {
  try {
    const maximum = (await client.volumes.limits())?.capacity?.max_gib;
    return Number.isSafeInteger(maximum) && maximum > 0 ? maximum : undefined;
  } catch {
    // A network blip or a permission the token lacks is no reason to refuse
    // locally: the server decides.
    return undefined;
  }
}

const DEFAULT_MOUNT_PATH = '/mnt/data';

const create = defineCommand({
  meta: { name: 'create', description: 'Create a volume (empty, or a copy of a snapshot), optionally mounting it into a running sandbox.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Organization-unique name: 1-64 of A-Z a-z 0-9 . _ - (not starting with vol_)' },
    size: { type: 'string', description: 'Capacity in GiB (2^30 bytes); the organization default when omitted' },
    'from-snapshot': { type: 'string', description: 'Create as a copy of this snapshot (vsnap_...)' },
    'if-exists': { type: 'string', default: 'error', description: 'error, or return: answer with the existing volume of this name' },
    sandbox: { type: 'string', description: 'Then mount it into this running sandbox' },
    'mount-path': { type: 'string', description: `Guest mount path with --sandbox (default ${DEFAULT_MOUNT_PATH})` },
    'read-only': { type: 'boolean', description: 'Mount read-only (with --sandbox)' },
    ...waitArgs,
  },
  run: volumeHandler(async (ctx, args) => {
    const client = sdk(ctx);
    const ifExists = String(args['if-exists']);
    if (ifExists !== 'error' && ifExists !== 'return') throw new CliError('--if-exists must be error or return');
    const sizeGib = args.size === undefined ? undefined : positiveGiB(args.size, '--size');
    if (sizeGib !== undefined) {
      // Fail fast with the real ceiling; the server enforces it regardless.
      const maxGib = await serverCapacityMaxGib(client);
      if (maxGib !== undefined && sizeGib > maxGib) {
        throw new CliError(`--size ${sizeGib} GiB exceeds the ${maxGib} GiB maximum for this organization`, 'see: pt volume limits');
      }
    }
    const wait = waitOpts(args);
    const volume = await call(() => client.volumes.create({
      name: String(args.name),
      ...(sizeGib !== undefined ? { size_gib: sizeGib } : {}),
      ...(args['from-snapshot'] ? { from_snapshot: String(args['from-snapshot']) } : {}),
      if_exists: ifExists,
    }, wait), { already_exists: `use it as is: pt volume get ${args.name}, or pass --if-exists return` });
    if (!args.sandbox) {
      note(ctx, paint.green('✓') + ` ${volume.name} (${volume.id}) ${status(volume.status)}`);
      return renderVolume(ctx, volume);
    }
    const mountPath = String(args['mount-path'] ?? DEFAULT_MOUNT_PATH);
    const mount = await call(() => client.volumes.mount(volume.id, String(args.sandbox), mountPath, { ...wait, readOnly: args['read-only'] === true }));
    note(ctx, paint.green('✓') + ` ${volume.name} (${volume.id}) mounted in ${mount.sandbox_id} at ${mount.mount_path}`);
    render(ctx.output === 'table' ? [volume] : { ...volume, mount }, ctx.output, VOLUME_COLS);
  }),
});

const rename = defineCommand({
  meta: { name: 'rename', description: 'Rename a volume without moving its data.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, name: { type: 'positional', required: true, description: 'The new name' } },
  run: volumeHandler(async (ctx, args) => {
    const volume = await call(() => sdk(ctx).volumes.rename(args.volume, String(args.name)), {
      already_exists: 'another volume already has that name',
    });
    note(ctx, paint.green('✓') + ` renamed to ${volume.name}`);
    renderVolume(ctx, volume);
  }),
});

const resize = defineCommand({
  meta: { name: 'resize', description: 'Change a volume\'s capacity. Shrinking below current usage blocks further growth without deleting anything.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, size: { type: 'positional', required: true, description: 'New capacity in GiB' }, ...waitArgs },
  run: volumeHandler(async (ctx, args) => {
    const client = sdk(ctx);
    const size = positiveGiB(args.size, 'size');
    // Only a GROWTH can exceed the maximum. Shrinking an already-larger volume
    // stays legal, so the local check never stands in the way of one.
    const current = await call(() => client.volumes.get(args.volume));
    if (size > current.size_gib) {
      const maxGib = await serverCapacityMaxGib(client);
      if (maxGib !== undefined && size > maxGib) {
        throw new CliError(`size ${size} GiB exceeds the ${maxGib} GiB maximum for this organization`, 'see: pt volume limits');
      }
    }
    const volume = await call(() => client.volumes.resize(current.id, size, waitOpts(args)));
    note(ctx, paint.green('✓') + ` ${volume.name} is ${volume.size_gib} GiB`);
    renderVolume(ctx, volume);
  }),
});

function mountsHint(volume: string, mounts: VolumeMount[]): string {
  if (!mounts.length) return `unmount it first: pt volume unmount ${volume} --sandbox <id>`;
  const lines = mounts.map((m) => `pt volume unmount ${volume} --sandbox ${m.sandbox_id} --mount-path ${m.mount_path}`);
  return `mounted ${mounts.length === 1 ? 'once' : `${mounts.length} times`}; unmount first (or pass --force):\n    ${lines.join('\n    ')}`;
}

const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a volume and its snapshots (irreversible). A mounted volume is refused unless --force.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, force: { type: 'boolean', description: 'Unmount it from every sandbox first' }, ...waitArgs },
  run: volumeHandler(async (ctx, args) => {
    const client = sdk(ctx);
    const wait = waitOpts(args);
    const volume = await call(() => client.volumes.get(args.volume));
    if (args.force === true) {
      for (const m of await call(() => client.volumes.mounts(volume.id))) {
        await call(() => client.volumes.unmount(volume.id, m.sandbox_id, { mountPath: m.mount_path }));
        note(ctx, paint.dim(`  unmounted from ${m.sandbox_id} at ${m.mount_path}`));
      }
    }
    try {
      await client.volumes.delete(volume.id, wait);
    } catch (e) {
      if (e instanceof PlatinumError && e.code === 'in_use') {
        const live = await client.volumes.mounts(volume.id).catch(() => [] as VolumeMount[]);
        throw new CliError(`${volume.name} is mounted and cannot be deleted`, mountsHint(args.volume, live));
      }
      await call(() => Promise.reject(e));
    }
    note(ctx, paint.green('✓') + (wait.wait === false ? ` deletion of ${volume.name} started` : ` deleted ${volume.name} (${volume.id})`));
  }),
});

// ── mounts ──────────────────────────────────────────────────────────────────

const mounts = defineCommand({
  meta: { name: 'mounts', description: 'List the sandboxes a volume is mounted in.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg },
  run: volumeHandler(async (ctx, args) => render(await call(() => sdk(ctx).volumes.mounts(args.volume)), ctx.output, MOUNT_COLS)),
});

const mount = defineCommand({
  meta: { name: 'mount', description: 'Mount a volume into a running sandbox. Repeating an identical mount returns it.' },
  args: {
    ...GLOBAL_ARGS,
    volume: volumeArg,
    sandbox: { type: 'string', required: true, description: 'Sandbox id' },
    'mount-path': { type: 'string', description: `Absolute guest path (default ${DEFAULT_MOUNT_PATH})` },
    'read-only': { type: 'boolean', description: 'Mount read-only' },
    'sub-path': { type: 'string', description: 'Mount only this directory of the volume' },
    ...waitArgs,
  },
  run: volumeHandler(async (ctx, args) => {
    const m = await call(() => sdk(ctx).volumes.mount(args.volume, String(args.sandbox), String(args['mount-path'] ?? DEFAULT_MOUNT_PATH), {
      ...waitOpts(args),
      ...(args['read-only'] === true ? { readOnly: true } : {}),
      ...(args['sub-path'] ? { subPath: String(args['sub-path']) } : {}),
    }), { quota_exceeded: 'a volume has a writer limit: mount it with --read-only, or unmount a writer' });
    note(ctx, paint.green('✓') + ` mounted in ${m.sandbox_id} at ${m.mount_path} (${m.read_only ? 'ro' : 'rw'}) ${status(m.status)}`);
    render(ctx.output === 'table' ? [m] : m, ctx.output, MOUNT_COLS);
  }),
});

const unmount = defineCommand({
  meta: { name: 'unmount', description: 'Unmount a volume from a sandbox. With one mount, --sandbox may be left out.' },
  args: {
    ...GLOBAL_ARGS,
    volume: volumeArg,
    sandbox: { type: 'string', description: 'Sandbox id (required when the volume has several mounts)' },
    'mount-path': { type: 'string', description: 'Required when it is mounted at several paths in that sandbox' },
    ...waitArgs,
  },
  run: volumeHandler(async (ctx, args) => {
    const client = sdk(ctx);
    let sandbox = args.sandbox as string | undefined;
    let mountPath = args['mount-path'] as string | undefined;
    if (!sandbox) {
      const live = await call(() => client.volumes.mounts(args.volume));
      if (live.length !== 1) {
        throw new CliError(live.length ? `${args.volume} has ${live.length} mounts; pass --sandbox` : `${args.volume} is not mounted`,
          live.length ? live.map((m) => `--sandbox ${m.sandbox_id} --mount-path ${m.mount_path}`).join('\n    ') : undefined);
      }
      sandbox = live[0]!.sandbox_id;
      mountPath ??= live[0]!.mount_path;
    }
    await call(() => client.volumes.unmount(args.volume, sandbox!, { ...waitOpts(args), ...(mountPath ? { mountPath } : {}) }));
    note(ctx, paint.green('✓') + ` unmounted from ${sandbox}${mountPath ? ` at ${mountPath}` : ''}`);
  }),
});

// ── snapshots ───────────────────────────────────────────────────────────────

const snapshotsList = defineCommand({
  meta: { name: 'list', description: 'List a volume\'s snapshots.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg },
  run: volumeHandler(async (ctx, args) => render(await call(() => sdk(ctx).volumes.snapshots.list(args.volume)), ctx.output, SNAPSHOT_COLS)),
});
const snapshotsCreate = defineCommand({
  meta: { name: 'create', description: 'Take a point-in-time snapshot. A new volume is made from one with: pt volume create <name> --from-snapshot <id>.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, name: { type: 'string', description: 'Optional snapshot name' }, ...waitArgs },
  run: volumeHandler(async (ctx, args) => {
    const snap: VolumeSnapshot = await call(() => sdk(ctx).volumes.snapshots.create(args.volume, { ...waitOpts(args), ...(args.name ? { name: String(args.name) } : {}) }));
    note(ctx, paint.green('✓') + ` snapshot ${snap.id} ${status(snap.status)}`);
    render(ctx.output === 'table' ? [snap] : snap, ctx.output, SNAPSHOT_COLS);
  }),
});
const snapshotsRestore = defineCommand({
  meta: { name: 'restore', description: 'Restore a snapshot as a new volume; the source is never overwritten. Same as: pt volume create <name> --from-snapshot <id>.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, snapshot: { type: 'positional', required: true }, name: { type: 'string', description: 'Name for the new volume' }, 'idempotency-key': { type: 'string', description: 'Optional (one is generated per run). Pass the same key again to recover this same restore request' }, wait: { type: 'boolean', description: 'Wait for the restore operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: volumeHandler(async (ctx, args) => {
    const id = await volumeIdOf(ctx, args.volume);
    const result = await lifecycleRequest(ctx, 'POST', `/v1/volumes/${id}/snapshots/${args.snapshot}/restore`, { body: args.name ? { name: args.name } : {}, idempotencyKey: args['idempotency-key'] });
    await renderVolumeLifecycle(ctx, result, args.wait === true, args['timeout-ms']);
  }),
});
const snapshotsDelete = defineCommand({
  meta: { name: 'rm', description: 'Delete a snapshot (irreversible).' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, snapshot: { type: 'positional', required: true }, ...waitArgs },
  run: volumeHandler(async (ctx, args) => {
    await call(() => sdk(ctx).volumes.snapshots.delete(args.volume, String(args.snapshot), waitOpts(args)));
    note(ctx, paint.green('✓') + ` deleted snapshot ${args.snapshot}`);
  }),
});
const snapshots = defineCommand({
  meta: { name: 'snapshots', description: 'Take, list, restore and delete volume snapshots.' },
  subCommands: { list: snapshotsList, ls: snapshotsList, create: snapshotsCreate, restore: snapshotsRestore, rm: snapshotsDelete, delete: snapshotsDelete },
});

const usageReconcile = defineCommand({
  meta: { name: 'reconcile', description: 'Queue read-only JuiceFS logical-byte and inode reconciliation.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, 'idempotency-key': { type: 'string', description: 'Optional (one is generated per run). Pass the same key again to recover this same reconciliation request' }, wait: { type: 'boolean', description: 'Wait for the returned operation to finish' }, 'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' } },
  run: volumeHandler(async (ctx, args) => {
    const result = await lifecycleRequest(ctx, 'POST', `/v1/volumes/${await volumeIdOf(ctx, args.volume)}/usage/reconcile`, { body: {}, idempotencyKey: args['idempotency-key'] });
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
  args: { ...GLOBAL_ARGS, volume: volumeArg },
  run: volumeHandler(async (ctx, args) => render(await ctx.client.get(`/v1/volumes/${await volumeIdOf(ctx, args.volume)}/sync`), ctx.output)),
});
const syncBarrier = defineCommand({
  meta: { name: 'barrier', description: 'Take a durability barrier and print its receipt with the idempotency_key it used; rerun with --idempotency-key <that key> to recover the same receipt.' },
  args: {
    ...GLOBAL_ARGS,
    volume: volumeArg,
    'idempotency-key': { type: 'string', description: 'Optional (one is generated per run and printed). Resend it to recover THIS receipt instead of taking a second one' },
    wait: { type: 'boolean', description: 'Poll until the receipt settles or the local timeout elapses' },
    'timeout-ms': { type: 'string', description: 'Local wait cap (default 60000; max 3600000)' },
  },
  run: volumeHandler(async (ctx, args) => {
    // The key is part of the receipt's identity: print it with the receipt so
    // a rerun with --idempotency-key recovers this same receipt.
    const headers = lifecycleHeaders(args['idempotency-key']);
    const idempotency_key = headers['idempotency-key'];
    const volumeId = await volumeIdOf(ctx, args.volume);
    const receipt = await sendLifecycle(ctx, 'POST', `/v1/volumes/${volumeId}/barriers`, {}, headers, args['idempotency-key'] === undefined) as Record<string, unknown>;
    if (args.wait !== true || receipt.state !== 'pending') return render({ ...receipt, idempotency_key }, ctx.output);
    render({ ...(await waitForVolumeBarrier(ctx, volumeId, String(receipt.barrier_id), args['timeout-ms'] ? Number(args['timeout-ms']) : 60_000) as Record<string, unknown>), idempotency_key }, ctx.output);
  }),
});
const syncReceipt = defineCommand({
  meta: { name: 'receipt', description: 'Read one barrier receipt; --wait-ms blocks server-side for at most 5000 ms.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, barrier: { type: 'positional', required: true }, 'wait-ms': { type: 'string', description: '0 through 5000' } },
  run: volumeHandler(async (ctx, args) => {
    const waitMs = args['wait-ms'] === undefined ? 0 : Number(args['wait-ms']);
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 5_000) throw new Error('--wait-ms must be an integer from 0 through 5000');
    render(await ctx.client.get(`/v1/volumes/${await volumeIdOf(ctx, args.volume)}/barriers/${resourceIdSegment(args.barrier, 'barrier id')}`, { wait_ms: waitMs }), ctx.output);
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
  args: { ...GLOBAL_ARGS, volume: volumeArg, project: { type: 'string', required: true }, sandbox: { type: 'string', required: true }, branch: { type: 'string' }, 'base-commit': { type: 'string' }, 'mount-path': { type: 'string' }, 'idempotency-key': { type: 'string' }, wait: { type: 'boolean' }, 'timeout-ms': { type: 'string' } },
  run: volumeHandler(async (ctx, args) => {
    const result = await lifecycleRequest(ctx, 'POST', `/v1/volumes/${await volumeIdOf(ctx, args.volume)}/git/workspaces`, { body: { project_id: args.project, sandbox_id: args.sandbox, ...(args.branch ? { branch: args.branch } : {}), ...(args['base-commit'] ? { base_commit: args['base-commit'] } : {}), ...(args['mount-path'] ? { mount_path: args['mount-path'] } : {}) }, idempotencyKey: args['idempotency-key'] });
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

// ── files ───────────────────────────────────────────────────────────────────

/** A volume path argument; "", "." and "/" name the volume root (""). */
function volumePath(path: unknown): string {
  const trimmed = String(path ?? '').replace(/^\/+|\/+$/g, '');
  return trimmed === '.' ? '' : trimmed;
}
const joinVolumePath = (dir: string, rel: string) => (dir ? `${dir}/${rel}` : rel);

const filesList = defineCommand({
  meta: { name: 'list', description: 'List a directory of a volume (the root by default). A file path answers as itself.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, path: { type: 'positional', required: false, description: 'Directory or file (default: the root)' }, recursive: { type: 'boolean', alias: 'r', description: 'Walk the whole tree below it' } },
  run: volumeHandler(async (ctx, args) => {
    const entries = await call(() => sdk(ctx).volumes.files.list(args.volume, { path: volumePath(args.path), recursive: args.recursive === true }));
    render(entries, ctx.output, FILE_COLS);
  }),
});
const filesStat = defineCommand({
  meta: { name: 'stat', description: 'Show a file or directory of a volume.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, path: { type: 'positional', required: true } },
  run: volumeHandler(async (ctx, args) => render(await call(() => sdk(ctx).volumes.files.stat(args.volume, String(args.path))), ctx.output)),
});
const filesMkdir = defineCommand({
  meta: { name: 'mkdir', description: 'Create a directory in a volume.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, path: { type: 'positional', required: true } },
  run: volumeHandler(async (ctx, args) => render(await call(() => sdk(ctx).volumes.files.mkdir(args.volume, String(args.path))), ctx.output)),
});
const filesRm = defineCommand({
  meta: { name: 'rm', description: 'Delete a file, or a directory with --recursive (irreversible).' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, path: { type: 'positional', required: true }, recursive: { type: 'boolean', alias: 'r', description: 'Delete a non-empty directory and everything below it' } },
  run: volumeHandler(async (ctx, args) => {
    const path = volumePath(args.path);
    if (!path) throw new CliError('refusing to delete the volume root', `delete the volume instead: pt volume rm ${args.volume}`);
    await call(() => sdk(ctx).volumes.files.remove(args.volume, path, { recursive: args.recursive === true }), {
      in_use: 'the directory is not empty: pass --recursive to delete it and everything below it',
    });
    note(ctx, paint.green('✓') + ` deleted ${path}`);
  }),
});
const filesCopy = defineCommand({
  meta: { name: 'copy', description: 'Copy within a volume, on the host: one source to <destination>, several into the directory <destination>.' },
  args: {
    ...GLOBAL_ARGS,
    volume: volumeArg,
    source: { type: 'positional', required: true, description: 'Source path (several may be given)' },
    destination: { type: 'positional', required: true, description: 'Destination path (a directory when copying several)' },
    recursive: { type: 'boolean', alias: 'r', description: 'Copy directories' },
  },
  run: volumeHandler(async (ctx, args) => {
    // citty binds the first positionals by name; `_` holds all of them, so
    // `cp vol a b c dir` copies a, b and c into dir.
    const positionals = (args._ as string[] | undefined)?.map(String) ?? [args.volume, args.source, args.destination];
    const sources = positionals.slice(1, -1).map(volumePath);
    const rawDestination = String(positionals[positionals.length - 1] ?? '');
    const destination = volumePath(rawDestination);
    if (!sources.length || sources.some((s) => !s)) throw new CliError('copy needs at least one source path (not the root) and a destination');
    // A trailing slash names a directory to copy into; keep it for the server.
    const target = destination && rawDestination.endsWith('/') ? `${destination}/` : destination;
    await call(() => sdk(ctx).volumes.files.copy(args.volume, sources, target, { recursive: args.recursive === true }), {
      already_exists: 'the destination exists; delete it first',
    });
    note(ctx, paint.green('✓') + ` copied ${sources.join(', ')} → ${destination || '/'}`);
  }),
});
const filesMove = defineCommand({
  meta: { name: 'move', description: 'Move or rename a path within a volume.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, source: { type: 'positional', required: true }, destination: { type: 'positional', required: true } },
  run: volumeHandler(async (ctx, args) => render(await call(() => sdk(ctx).volumes.files.move(args.volume, String(args.source), String(args.destination))), ctx.output)),
});

// ── upload: one batch session for a file or a whole tree ────────────────────

type UploadFile = { source: string; path: string; size: number };

function transient(e: unknown): boolean {
  if (!(e instanceof PlatinumError)) return false;
  if (e.status === 0) return !(e instanceof ValidationError);
  return e.status === 429 || e.status >= 500;
}

async function retrying<T>(fn: () => Promise<T>, when: (e: unknown) => boolean, attempts = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= attempts || !when(e)) throw e;
      const after = (e as { retryAfterSeconds?: number }).retryAfterSeconds;
      await new Promise((r) => setTimeout(r, after ? after * 1000 : Math.min(1000 * 2 ** (attempt - 1), 15_000)));
    }
  }
}

function readRange(path: string, start: number, length: number): Uint8Array {
  const out = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    let got = 0;
    while (got < length) {
      const n = readSync(fd, out, got, length - got, start + got);
      if (n <= 0) throw new CliError(`${path} changed size while it was uploaded`);
      got += n;
    }
  } finally { closeSync(fd); }
  return out;
}

/**
 * Send `files` (and the directories `dirs`) through one batch upload session.
 * Small files travel as tar entries, larger ones as 32 MiB parts with a
 * SHA-256 the host verifies. With `resume`, an open session continues: parts
 * it already holds and small files already in place are not sent again.
 */
async function uploadBatch(ctx: Ctx, volume: Volume, dirs: string[], files: UploadFile[], opts: { force: boolean; concurrency: number; resume?: string }) {
  const up = sdk(ctx).volumes.uploads;
  const id = volume.id;
  const small = files.filter((f) => f.size <= ARCHIVE_BATCH_BYTES);
  const large = files.filter((f) => f.size > ARCHIVE_BATCH_BYTES);
  const received = new Map<string, Set<number>>();
  const done = new Set<string>();
  let sessionId: string;
  if (opts.resume) {
    const s = await call(() => up.status(id, opts.resume!));
    if (s.state !== 'open') throw new CliError(`upload ${s.id} is ${s.state} and cannot be resumed`, 'start a new upload without --resume');
    sessionId = s.id;
    for (const f of s.files) {
      if (f.completed) done.add(f.path);
      received.set(f.path, new Set(f.received_parts));
    }
    // A small file lands atomically, so one already there at its size is the
    // one an earlier attempt sent.
    const here = new Map<string, number>();
    const roots = [...new Set(small.map((f) => f.path.split('/').slice(0, -1).join('/')))];
    for (const root of roots) {
      const listed: VolumeFileEntry[] = await call(() => sdk(ctx).volumes.files.list(id, { path: root })
        .catch((e) => { if (e instanceof NotFoundError) return []; throw e; }));
      for (const e of listed) if (e.type === 'file') here.set(e.path, e.size);
    }
    for (const f of small) if (here.get(f.path) === f.size) done.add(f.path);
  } else {
    sessionId = (await call(() => up.open(id, { force: opts.force }))).id;
  }

  const totalBytes = files.reduce((a, f) => a + f.size, 0);
  let sentBytes = 0;
  let skippedBytes = 0;
  const started = Date.now();
  const bar = ctx.quiet ? { update(_s: string) {}, stop(_f?: string) {} } : spinner(`uploading to ${volume.name}`);
  const progress = () => {
    const secs = Math.max((Date.now() - started) / 1000, 0.001);
    bar.update(`${volume.name}: ${bytes(sentBytes + skippedBytes)} / ${bytes(totalBytes)}, ${bytes(Math.round(sentBytes / secs))}/s`);
  };

  // Every unit is one request. Directories ride in the first entries batch.
  const units: Array<() => Promise<void>> = [];
  const pending = small.filter((f) => !done.has(f.path));
  for (const f of small) if (done.has(f.path)) skippedBytes += f.size;
  const batches = batchBySize(pending);
  if (!batches.length && dirs.length) batches.push([]);
  batches.forEach((batch, index) => units.push(async () => {
    const entries: TarEntry[] = [...(index === 0 ? dirs.map((name) => ({ name })) : []), ...batch.map((f) => ({ name: f.path, source: f.source }))];
    // An entries batch can fail after some of its files landed, so only a
    // refusal that did nothing (503) is retried here; --resume covers the rest.
    await retrying(() => up.putEntries(id, sessionId, buildTar(entries)), (e) => e instanceof ServiceUnavailableError);
    sentBytes += batch.reduce((a, f) => a + f.size, 0);
    progress();
  }));
  for (const f of large) {
    if (done.has(f.path)) { skippedBytes += f.size; continue; }
    const have = received.get(f.path) ?? new Set<number>();
    const count = Math.ceil(f.size / VOLUME_UPLOAD_PART_BYTES);
    for (let n = 0; n < count; n++) {
      const start = n * VOLUME_UPLOAD_PART_BYTES;
      const length = Math.min(VOLUME_UPLOAD_PART_BYTES, f.size - start);
      if (have.has(n)) { skippedBytes += length; continue; }
      units.push(async () => {
        const part = readRange(f.source, start, length);
        const sha256 = createHash('sha256').update(part).digest('hex');
        // A part is idempotent: a repeat is answered from the record.
        await retrying(() => up.putPart(id, sessionId, { path: f.path, n, size: f.size, bytes: part, sha256 }), transient);
        sentBytes += length;
        progress();
      });
    }
  }

  const sendsParts = large.length > 0;
  try {
    progress();
    let next = 0;
    let failed: unknown;
    const worker = async () => {
      while (failed === undefined && next < units.length) {
        const unit = units[next++]!;
        try { await unit(); } catch (e) { failed ??= e; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(opts.concurrency, Math.max(units.length, 1)) }, worker));
    if (failed !== undefined) throw failed;
    const closed = await retrying(() => up.close(id, sessionId), transient);
    const secs = (Date.now() - started) / 1000;
    bar.stop(paint.green('✓') + ` uploaded ${files.length - done.size} file(s), ${bytes(sentBytes)} in ${secs.toFixed(1)} s`
      + (done.size ? paint.dim(` (${done.size} already there)`) : ''));
    return { upload_id: sessionId, completed: closed.completed };
  } catch (e) {
    bar.stop();
    if (sendsParts) {
      // Parts received so far stay with the session: a rerun sends only the rest.
      note(ctx, paint.yellow(`upload ${sessionId} is still open; rerun with --resume ${sessionId} to send only what is missing`
        + ` (or abandon it: pt volume files uploads abort ${volume.name} ${sessionId})`));
    } else {
      await up.abort(id, sessionId).catch(() => undefined);
    }
    return call(() => Promise.reject(e), { already_exists: 'nothing is replaced by default: pass --force to overwrite existing paths' });
  }
}

const filesUpload = defineCommand({
  meta: { name: 'upload', description: 'Upload a local file or a whole directory. One batch session: small files go as tar entries, large ones as verified 32 MiB parts in parallel.' },
  args: {
    ...GLOBAL_ARGS,
    volume: volumeArg,
    source: { type: 'positional', required: true, description: 'Local file or directory' },
    path: { type: 'string', description: 'Destination in the volume: for a file, its path (a trailing / puts it inside that directory; default: its name at the root); for a directory, where its contents go (default: the root)' },
    force: { type: 'boolean', description: 'Overwrite paths that already exist (by default nothing is replaced)' },
    concurrency: { type: 'string', description: 'Requests in flight at once (default 4, max 32)' },
    resume: { type: 'string', description: 'Continue an open upload session (vbu_...) left by a failed run' },
  },
  run: volumeHandler(async (ctx, args) => {
    const source = String(args.source);
    const info = (() => { try { return statSync(source); } catch { return null; } })();
    if (!info) throw new CliError(`source does not exist: ${source}`);
    const concurrency = args.concurrency === undefined ? 4 : Number(args.concurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) throw new CliError('--concurrency must be an integer from 1 to 32');
    if (args.resume !== undefined) resourceIdSegment(args.resume, 'upload id');
    const volume = await call(() => sdk(ctx).volumes.get(args.volume));
    const opts = { force: args.force === true, concurrency, resume: args.resume as string | undefined };
    const rawPath = args.path === undefined ? undefined : String(args.path);
    if (!info.isDirectory()) {
      if (!info.isFile()) throw new CliError(`${source} is not a regular file or directory`);
      const into = rawPath === undefined || rawPath.endsWith('/') || volumePath(rawPath) === '';
      const dest = into ? joinVolumePath(volumePath(rawPath), basename(source)) : volumePath(rawPath);
      const result = await uploadBatch(ctx, volume, [], [{ source, path: dest, size: info.size }], opts);
      return render({ ...result, volume: volume.name, path: dest, files: 1, bytes: info.size }, ctx.output);
    }
    const dest = volumePath(rawPath);
    const plan = planArchive(source);
    const files = [...plan.files, ...plan.large].map((f) => ({ source: join(source, f.rel), path: joinVolumePath(dest, f.rel), size: f.size }));
    // The destination's own parents are created by the host as entries land;
    // naming them keeps an empty tree's directories too.
    const prefix = dest ? dest.split('/').map((_, i, all) => all.slice(0, i + 1).join('/')) : [];
    const dirs = [...prefix, ...plan.dirs.map((d) => joinVolumePath(dest, d))];
    if (!files.length && !dirs.length) throw new CliError(`${source} is empty`);
    const result = await uploadBatch(ctx, volume, dirs, files, opts);
    if (plan.skipped.length) note(ctx, paint.yellow(`skipped ${plan.skipped.length} symlink/special entries`));
    render({
      ...result, volume: volume.name, path: dest || '/', files: files.length, directories: plan.dirs.length,
      bytes: files.reduce((a, f) => a + f.size, 0), skipped: plan.skipped.length,
    }, ctx.output);
  }),
});

// ── download ────────────────────────────────────────────────────────────────

async function writeBody(body: ReadableStream<Uint8Array> | null, destination: string | null): Promise<void> {
  const source = body ? Readable.fromWeb(body as NodeReadableStream<Uint8Array>) : Readable.from([]);
  if (destination !== null) return pipeline(source, createWriteStream(destination));
  for await (const chunk of source) if (!process.stdout.write(chunk)) await once(process.stdout, 'drain');
}

const filesDownload = defineCommand({
  meta: { name: 'download', description: 'Download a file, or a whole directory, from a volume.' },
  args: {
    ...GLOBAL_ARGS,
    volume: volumeArg,
    path: { type: 'positional', required: true, description: 'File or directory in the volume ("/" for all of it)' },
    destination: { type: 'positional', required: false, description: 'Local path (default: its name in the current directory; an existing directory receives it)' },
    stdout: { type: 'boolean', description: 'Write the file to stdout instead' },
  },
  run: volumeHandler(async (ctx, args) => {
    const client = sdk(ctx);
    const remote = volumePath(args.path);
    const volume = await call(() => client.volumes.get(args.volume));
    // Listing a file answers with the file itself: the listing doubles as stat.
    const listed = remote ? await call(() => client.volumes.files.list(volume.id, { path: remote })) : [];
    const isFile = listed.length === 1 && listed[0]!.path === remote && listed[0]!.type !== 'directory';
    const name = remote ? basename(remote) : volume.name;
    const toStdout = args.stdout === true;
    let destination = args.destination === undefined ? name : String(args.destination);
    if (isFile) {
      if (!toStdout) {
        try { if (statSync(destination).isDirectory()) destination = join(destination, name); } catch { /* a new file */ }
      }
      const response = await call(() => client.volumes.files.read(volume.id, remote));
      await writeBody(response.body, toStdout ? null : destination);
      if (!toStdout) note(ctx, paint.green('✓') + ` downloaded ${remote} → ${destination} (${bytes(Number(response.headers.get('content-length') ?? listed[0]!.size))})`);
      return;
    }
    if (toStdout) throw new CliError(`${remote || '/'} is a directory; give a local directory to extract it into`);
    const response = await call(() => client.volumes.files.downloadArchive(volume.id, remote));
    mkdirSync(destination, { recursive: true });
    await extractTar(response.body, destination);
    const skipped = Number(response.headers.get('x-pt-skipped-entries') ?? 0);
    note(ctx, paint.green('✓') + ` downloaded ${remote || '/'} → ${resolvePath(destination)}${skipped ? ` (${skipped} symlink/special entries skipped)` : ''}`);
  }),
});

// ── upload sessions ─────────────────────────────────────────────────────────

const uploadsList = defineCommand({
  meta: { name: 'list', description: 'List resumable single-file multipart uploads (open ones by default).' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, path: { type: 'string' }, state: { type: 'string', description: 'active (default), completed, aborted, expired, failed, or all' } },
  run: volumeHandler(async (ctx, args) => {
    const out = await call(() => sdk(ctx).volumes.files.uploads.list(args.volume, { path: args.path, state: args.state as any }));
    render(out.uploads, ctx.output, [
      { key: 'upload_id', header: 'UPLOAD' }, { key: 'path', header: 'PATH' }, { key: 'state', header: 'STATE' },
      { key: 'size_bytes', header: 'SIZE' }, { key: 'received_part_count', header: 'PARTS' }, { key: 'part_count', header: 'OF' },
      { key: 'expires_at', header: 'EXPIRES' },
    ]);
  }),
});
const uploadsStatus = defineCommand({
  meta: { name: 'status', description: 'Show a batch upload session (vbu_...): its state and which parts of each large file arrived.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, upload: { type: 'positional', required: true } },
  run: volumeHandler(async (ctx, args) => {
    const s = await call(() => sdk(ctx).volumes.uploads.status(args.volume, String(args.upload)));
    if (ctx.output !== 'table') return render(s, ctx.output);
    render([s], ctx.output, [{ key: 'id' }, { key: 'state' }, { key: 'force' }, { key: 'expires_at', header: 'expires' }]);
    if (s.files.length) {
      render(s.files, ctx.output, [
        { key: 'path' }, { key: 'size', get: (r) => bytes(r.size) },
        { key: 'parts', get: (r) => `${r.received_parts.length}/${r.part_count}` }, { key: 'completed' },
      ]);
    }
  }),
});
const uploadsAbort = defineCommand({
  meta: { name: 'abort', description: 'Abort an open upload (batch vbu_... or multipart) and remove what it staged.' },
  args: { ...GLOBAL_ARGS, volume: volumeArg, upload: { type: 'positional', required: true } },
  run: volumeHandler(async (ctx, args) => {
    const upload = String(args.upload);
    if (upload.startsWith('vbu_')) await call(() => sdk(ctx).volumes.uploads.abort(args.volume, upload));
    else await call(() => sdk(ctx).volumes.files.uploads.abort(args.volume, upload));
    note(ctx, paint.green('✓') + ` aborted ${upload}`);
  }),
});
const filesUploads = defineCommand({
  meta: { name: 'uploads', description: 'Inspect and abort upload sessions.' },
  subCommands: { list: uploadsList, ls: uploadsList, status: uploadsStatus, abort: uploadsAbort },
});

const files = defineCommand({
  meta: { name: 'files', description: 'Manage the files in a volume without mounting it.' },
  subCommands: {
    list: filesList, ls: filesList, stat: filesStat, mkdir: filesMkdir, rm: filesRm, delete: filesRm,
    copy: filesCopy, cp: filesCopy, move: filesMove, mv: filesMove,
    upload: filesUpload, put: filesUpload, download: filesDownload, get: filesDownload, uploads: filesUploads,
  },
});

export const volumeCommand = defineCommand({
  meta: { name: 'volume', description: 'Manage persistent volumes: create them, mount them into sandboxes, and move files in and out.' },
  subCommands: {
    list, ls: list, get, 'get-by-name': getByName, limits, create, rename, resize, rm, delete: rm,
    mounts, attachments: mounts, mount, attach: mount, unmount, detach: unmount,
    snapshots, checkpoints: snapshots, files, sync, usage, operations, git,
  },
});
