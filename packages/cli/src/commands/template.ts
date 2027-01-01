import { defineCommand } from 'citty';
import { GLOBAL_ARGS, handler, note, spinner } from '../util';
import { render, paint, type Column } from '../output';
import { CliError, type Ctx } from '../context';
import { resolveTemplateId } from '../resolve';

const st = (s: string) => s === 'ready' ? paint.green(s) : /fail/.test(s) ? paint.red(s) : paint.yellow(s);
const COLS: Column[] = [
  { key: 'name' },
  { key: 'version', get: (r) => r.version || '-' },
  { key: 'state', get: (r) => st(String(r.state ?? '-')) },
  { key: 'id' },
];

const list = defineCommand({
  meta: { name: 'list', description: 'List templates.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const r = await ctx.client.get('/v1/templates');
    render((Array.isArray(r) ? r : (r?.rows ?? [])).map(publicTemplate), ctx.output, COLS);
  }),
});
/** The user-facing view of a template. The API row also carries build and
 *  storage internals (host paths, host ids, object-store bucket and keys,
 *  content hashes, build recipe and logs); none of that is printed. */
export function publicTemplate(t: any): Record<string, unknown> {
  const pick = (...keys: string[]) => { for (const k of keys) if (t?.[k] !== undefined) return t[k]; return null; };
  return {
    id: pick('id'),
    name: pick('name'),
    version: pick('version'),
    state: pick('state'),
    region: pick('region'),
    image: pick('image'),
    entrypoint: pick('entrypoint'),
    default_cpu: pick('defaultCpu', 'default_cpu'),
    default_ram_mb: pick('defaultRamMb', 'default_ram_mb'),
    default_disk_gb: pick('defaultDiskGb', 'default_disk_gb'),
    size_bytes: pick('totalSizeBytes', 'total_size_bytes'),
    created_at: pick('createdAt', 'created_at'),
  };
}

const LOG_TAIL_LINES = 40;

/** The API's build log, null when there is none (or it is not yours to read). */
function buildLogs(t: any): string | null {
  const logs = String(t?.buildLogs ?? t?.build_logs ?? '').trim();
  return logs || null;
}

function logTail(logs: string): string {
  return logs.split('\n').slice(-LOG_TAIL_LINES).join('\n');
}

const get = defineCommand({
  meta: { name: 'get', description: 'Show one template (by id or name), with its build logs.' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Template id or name' } },
  run: handler(async (ctx, args) => {
    const id = await resolveTemplateId(ctx, args.id);
    const t = await ctx.client.get(`/v1/templates/${id}`);
    const logs = buildLogs(t);
    if (ctx.output === 'json' || ctx.output === 'yaml') return render({ ...publicTemplate(t), build_logs: logs }, ctx.output);
    render(publicTemplate(t), ctx.output);
    if (logs) process.stdout.write(`\nbuild logs (last ${LOG_TAIL_LINES} lines):\n${logTail(logs)}\n`);
  }, { resourceIds: false }),
});

async function waitReady(ctx: Ctx, id: string, timeoutMs: number): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  const sp = spinner(`building ${id}`);
  try {
    for (;;) {
      const t = await ctx.client.get(`/v1/templates/${id}`);
      if (t.state === 'ready') return t;
      if (/fail|error/.test(String(t.state))) {
        const logs = buildLogs(t);
        throw new CliError(`template ${id} build ${t.state}${logs ? `:\n${logTail(logs)}` : ''}`, `pt template get ${id}`);
      }
      if (Date.now() > deadline) throw new CliError(`timed out waiting for ${id} to build (last: ${t.state})`, 'raise --timeout');
      sp.update(`building ${id}  (${t.state})`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  } finally { sp.stop(); }
}

const build = defineCommand({
  meta: { name: 'build', description: 'Build a template from a container image (--image) or a git repo (--repo).' },
  args: {
    ...GLOBAL_ARGS,
    name: { type: 'positional', required: true, description: 'Template name (lowercase, . _ -)' },
    image: { type: 'string', description: 'Container image (from-image build)' },
    repo: { type: 'string', description: 'http(s) git URL (from-git build)' },
    ref: { type: 'string', description: 'git ref (branch/tag/sha)' },
    subdir: { type: 'string', description: 'Build context subdir in the repo' },
    dockerfile: { type: 'string', description: 'Dockerfile path (relative to context)' },
    token: { type: 'string', description: 'Access token for a private repo' },
    entrypoint: { type: 'string', description: 'Override entrypoint (from-image)' },
    cpu: { type: 'string', description: 'default vCPUs' },
    ram: { type: 'string', description: 'default RAM in MB' },
    disk: { type: 'string', description: 'default disk in GB' },
    'size-mb': { type: 'string', description: 'Max rootfs size in MB' },
    region: { type: 'string', description: 'Pin the build + template to a region' },
    global: { type: 'boolean', description: 'Create a platform-global template (admin only)' },
    wait: { type: 'boolean', description: 'Wait until the template is ready' },
    timeout: { type: 'string', description: 'Wait timeout seconds (default 1800)' },
  },
  run: handler(async (ctx, args) => {
    if (!args.image && !args.repo) throw new CliError('nothing to build from', 'pass --image <ref> or --repo <url>');
    if (args.image && args.repo) throw new CliError('choose one source', 'either --image or --repo, not both');
    const body: Record<string, unknown> = { name: args.name };
    if (args.cpu) body.default_cpu = Number(args.cpu);
    if (args.ram) body.default_ram_mb = Number(args.ram);
    if (args.disk) body.default_disk_gb = Number(args.disk);
    if (args['size-mb']) body.size_mb = Number(args['size-mb']);
    if (args.region) body.region = args.region;
    if (args.global) body.global = true;

    let path: string;
    if (args.image) {
      path = '/v1/templates/from-image';
      body.image = args.image;
      if (args.entrypoint) body.entrypoint = args.entrypoint;
    } else {
      path = '/v1/templates/from-git';
      body.repo = args.repo;
      if (args.ref) body.ref = args.ref;
      if (args.subdir) body.subdir = args.subdir;
      if (args.dockerfile) body.dockerfile = args.dockerfile;
      if (args.token) body.token = args.token;
    }
    const sp = spinner('submitting build');
    const r = await ctx.client.post(path, body).finally(() => sp.stop());
    note(ctx, paint.green('✓') + ` build submitted → ${r.id || r.name || args.name} ${r.state ? st(r.state) : ''}`);
    if (args.wait && r.id && r.state !== 'ready') {
      const ready = await waitReady(ctx, r.id, Number(args.timeout || 1800) * 1000);
      note(ctx, paint.green('✓') + ` ${ready.name} is ${st('ready')}`);
      return render(publicTemplate(ready), ctx.output);
    }
    render({ ...publicTemplate(r), ...(r?.existing ? { existing: true } : {}) }, ctx.output);
  }),
});

// PATCH metadata only — the image + rootfs are baked in (rebuild to change them).
const update = defineCommand({
  meta: { name: 'update', description: "Update a template's version or sandbox defaults (rebuild to change the image)." },
  args: {
    ...GLOBAL_ARGS,
    id: { type: 'positional', required: true },
    version: { type: 'string', description: 'New version string' },
    cpu: { type: 'string', description: 'Default vCPUs' },
    ram: { type: 'string', description: 'Default RAM in MB' },
    disk: { type: 'string', description: 'Default disk in GB' },
    entrypoint: { type: 'string', description: 'Override entrypoint' },
  },
  run: handler(async (ctx, args) => {
    const body: Record<string, unknown> = {};
    if (args.version) body.version = args.version;
    if (args.cpu) body.default_cpu = Number(args.cpu);
    if (args.ram) body.default_ram_mb = Number(args.ram);
    if (args.disk) body.default_disk_gb = Number(args.disk);
    if (args.entrypoint) body.entrypoint = args.entrypoint;
    if (!Object.keys(body).length) throw new CliError('nothing to update', 'pass --version, --cpu, --ram, --disk, or --entrypoint');
    render(publicTemplate(await ctx.client.patch(`/v1/templates/${args.id}`, body)), ctx.output);
  }),
});

const rm = defineCommand({
  meta: { name: 'rm', description: 'Delete a template (by id or name).' },
  args: { ...GLOBAL_ARGS, id: { type: 'positional', required: true, description: 'Template id or name' } },
  run: handler(async (ctx, args) => {
    const id = await resolveTemplateId(ctx, args.id);
    await ctx.client.del(`/v1/templates/${id}`);
    note(ctx, paint.green('✓') + ` deleted ${args.id}${id !== args.id ? ` (${id})` : ''}`);
  }, { resourceIds: false }),
});

export const templateCommand = defineCommand({
  meta: { name: 'template', description: 'Build and manage VM templates.' },
  subCommands: { list, ls: list, get, build, update, rm, delete: rm },
});
