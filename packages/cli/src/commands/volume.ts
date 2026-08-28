import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note } from '../util';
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

// Accept both legacy camelCase rows and the public snake_case projection while
// older control planes roll forward.
const COLS: Column[] = [
  { key: 'id' },
  { key: 'name', get: (r) => r.name || '-' },
  { key: 'type', get: (r) => r.type || 'local' },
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
  meta: { name: 'create', description: 'Create a named Local or Shared Volume.' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'string', description: 'Required for Shared Volumes; Local defaults to a deterministic legacy name' },
    type: { type: 'string', default: 'local', description: 'local or shared' },
    size: { type: 'string', required: true, description: 'Size in GB (1-500)' },
    'mount-path': { type: 'string', description: 'Guest mount path (default /mnt/data)' },
    sandbox: { type: 'string', description: "Pin to this sandbox's host (hot-attaches if it's running)" },
    host: { type: 'string', description: 'Pin to this host id instead' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { type: args.type, size_gb: Number(args.size) };
    if (args.name) body.name = args.name;
    if (args['mount-path']) body.mount_path = args['mount-path'];
    if (args.sandbox) body.sandbox_id = args.sandbox;
    if (args.host) body.host_id = args.host;
    render(await ctx.client.post('/v1/volumes', body), ctx.output);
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
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = { sandbox_id: args.sandbox };
    if (args['mount-path']) body.mount_path = args['mount-path'];
    if (args.subpath) body.subpath = args.subpath;
    if (args.mode) body.mode = args.mode;
    render(await ctx.client.post(`/v1/volumes/${args.id}/attach`, body), ctx.output);
  }),
});
const detach = defineCommand({
  meta: { name: 'detach', description: 'Detach a volume from its sandbox.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, sandbox: { type: 'string', description: 'Required when a Shared Volume has multiple attachments' }, 'mount-path': { type: 'string', description: 'Required with --sandbox for a specific attachment' } },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.sandbox) body.sandbox_id = args.sandbox;
    if (args['mount-path']) body.mount_path = args['mount-path'];
    render(await ctx.client.post(`/v1/volumes/${args.id}/detach`, body), ctx.output);
  }),
});
const rename = defineCommand({
  meta: { name: 'rename', description: 'Rename a volume without moving its data.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, name: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.patch(`/v1/volumes/${args.id}`, { name: args.name }), ctx.output)),
});

const resize = defineCommand({
  meta: { name: 'resize', description: 'Change a Shared Volume size cap without deleting data.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, size: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const size = Number(args.size);
    if (!Number.isSafeInteger(size) || size < 1) throw new Error('size must be a positive integer GiB value');
    render(await ctx.client.post(`/v1/volumes/${args.id}/resize`, { size_gb: size }), ctx.output);
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a volume.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const result = await ctx.client.del(`/v1/volumes/${args.id}`);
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
  meta: { name: 'create', description: 'Create a volume snapshot. Shared writers and Local attachments must be detached.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.post(`/v1/volumes/${args.id}/snapshots`, {}), ctx.output)),
});
const snapshotsRestore = defineCommand({
  meta: { name: 'restore', description: 'Restore an explicit Shared or offline Local Volume snapshot.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, snapshot: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.post(`/v1/volumes/${args.id}/snapshots/${args.snapshot}/restore`, {}), ctx.output)),
});
const snapshotsDelete = defineCommand({
  meta: { name: 'rm', description: 'Delete an explicit volume snapshot (irreversible).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true }, snapshot: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => render(await ctx.client.del(`/v1/volumes/${args.id}/snapshots/${args.snapshot}`), ctx.output)),
});
const snapshots = defineCommand({
  meta: { name: 'snapshots', description: 'Manage explicit volume snapshots.' },
  subCommands: { list: snapshotsList, ls: snapshotsList, create: snapshotsCreate, restore: snapshotsRestore, rm: snapshotsDelete, delete: snapshotsDelete },
});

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

const files = defineCommand({
  meta: { name: 'files', description: 'Manage files in an unmounted Shared Volume.' },
  subCommands: { list: filesList, ls: filesList, stat: filesStat, mkdir: filesMkdir, rm: filesRm, delete: filesRm, copy: filesCopy, move: filesMove, presign: filesPresign, upload: filesUpload, download: filesDownload },
});

export const volumeCommand = defineCommand({
  meta: { name: 'volume', description: 'Manage persistent volumes.' },
  subCommands: { list, ls: list, get, 'get-by-name': getByName, create, rename, resize, attach, detach, attachments, snapshots, files, rm, delete: rm },
});
