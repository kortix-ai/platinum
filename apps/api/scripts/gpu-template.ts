// Publishes infra/templates/cuda-pytorch as the global GPU template of a
// deployment (src/gpuTemplate.ts), or as one of your own organization.
//
//   PT_API_URL=https://... PT_ADMIN_TOKEN=... bun scripts/gpu-template.ts [--region eu-west]
//   PT_API_URL=https://... PT_ADMIN_TOKEN=<an API key> bun scripts/gpu-template.ts --own   in the key's organization, to try a change
//   bun scripts/gpu-template.ts --name                                                     print the version's name, build nothing
//
// Idempotent: the name holds a hash of the files and the size, so a version that
// is ready or building is waited for, not built again. A failed one is built
// again. Nothing is deleted: a template made from an old version goes with it
// (DELETE /v1/templates/:id), so that is for an operator to decide.
//
// The files themselves are uploaded, not a branch name: what is built is what was hashed.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { GPU_TEMPLATE, GPU_TEMPLATE_VERSION } from '../src/gpuTemplate';

const DIR = join(import.meta.dir, '../../../infra/templates/cuda-pytorch');
/** The template's size, and so the least a sandbox from it may have. The image takes 6.8 GB of size_mb. */
export const SPEC = { size_mb: 20480, default_cpu: 4, default_ram_mb: 16384, default_disk_gb: 40 } as const;

/** `cuda-pytorch-<PyTorch version>-<hash of every file and SPEC>`. */
export function versionName(dir = DIR): string {
  const h = createHash('sha256').update(JSON.stringify(SPEC));
  for (const f of readdirSync(dir).sort()) {
    const body = readFileSync(join(dir, f));
    h.update(`\0${f}\0${body.length}\0`).update(body);
  }
  const torch = /^torch==([0-9.]+)/m.exec(readFileSync(join(dir, 'requirements.in'), 'utf8'))?.[1];
  if (!torch) throw new Error('requirements.in pins no torch version');
  return `${GPU_TEMPLATE}-${torch}-${h.digest('hex').slice(0, 8)}`;
}

type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
export interface Publish {
  call: Call;
  /** PUT the files as a .tar.gz to a presigned URL. */
  upload: (url: string) => Promise<void>;
  sleep: (ms: number) => Promise<unknown>;
  log: (line: string) => void;
}

/** Whether version `name` is ready in the end: found, or built. */
export async function publish(p: Publish, name: string, o: { own: boolean; region?: string; waitMs: number }): Promise<boolean> {
  // Every org's rows for the admin token (org_id=*): the admin's own org may have no GPU access, and is not shown a global GPU template then.
  const listed = await p.call('GET', `/v1/templates?name=${name}${o.own ? '' : '&org_id=*&limit=200'}`);
  if (listed.status !== 200 || !Array.isArray(listed.body)) throw new Error(`GET /v1/templates answered ${listed.status}: ${JSON.stringify(listed.body).slice(0, 300)}`);
  const live = listed.body.find((t: any) => t.name === name && !!t.global === !o.own && (t.state === 'ready' || t.state === 'building'));
  let id: string = live?.id;
  let state: string = live?.state;
  if (live) p.log(`${name}: ${id} already ${state}`);
  else {
    const region = o.region ? { region: o.region } : {};
    const up = await p.call('POST', '/v1/templates/from-build/presign', region);
    if (up.status !== 200) throw new Error(`presign answered ${up.status}: ${JSON.stringify(up.body).slice(0, 300)}`);
    await p.upload(up.body.upload_url);
    const q = await p.call('POST', '/v1/templates/from-build', {
      name, context_s3_key: up.body.context_s3_key, ...SPEC, ...region, ...(o.own ? {} : { global: true }),
    });
    if (q.status >= 400 || typeof q.body?.id !== 'string') throw new Error(`from-build answered ${q.status}: ${JSON.stringify(q.body).slice(0, 300)}`);
    ({ id, state } = q.body);
    p.log(`${name}: ${id} ${q.body.existing ? `already ${state}` : 'queued'}`);
  }
  for (let waited = 0; state !== 'ready' && state !== 'failed'; waited += 15_000) {
    if (waited >= o.waitMs) {
      p.log(`${name}: still ${state} after ${o.waitMs / 60_000} min; the build goes on (GET /v1/templates/${id})`);
      return false;
    }
    await p.sleep(15_000);
    // A control plane restart while the host builds is a missed poll, not a failed build.
    const g = await p.call('GET', `/v1/templates/${id}`).catch((e) => ({ status: 0, body: String(e) }));
    if (g.status === 0 || g.status === 404 || g.status >= 500) continue;
    if (g.status >= 400) throw new Error(`GET /v1/templates/${id} answered ${g.status}`);
    state = g.body.state;
    if (state === 'failed') p.log(String(g.body.buildLogs ?? g.body.build_logs ?? '(no build logs)').slice(-6000));
  }
  p.log(`${name}: ${id} ${state}`);
  return state === 'ready';
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    name: { type: 'boolean' }, own: { type: 'boolean', default: false }, region: { type: 'string' }, 'wait-min': { type: 'string', default: '90' },
  } });
  const name = versionName();
  if (values.name) { console.log(name); process.exit(0); }
  if (!values.own && name !== GPU_TEMPLATE_VERSION) {
    console.error(`the files make ${name}, src/gpuTemplate.ts says ${GPU_TEMPLATE_VERSION}: no control plane would prefer it`);
    process.exit(2);
  }
  const api = (process.env.PT_API_URL ?? '').replace(/\/+$/, '');
  const token = process.env.PT_ADMIN_TOKEN ?? '';
  if (!api || !token) { console.error('PT_API_URL and PT_ADMIN_TOKEN are required'); process.exit(2); }
  const call: Call = async (method, path, body) => {
    const r = await fetch(`${api}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000),
    });
    const text = await r.text();
    try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
  };
  const upload = async (url: string) => {
    const tar = Bun.spawn(['tar', '-czf', '-', '-C', DIR, '.'], { stdout: 'pipe', stderr: 'inherit' });
    const body = await new Response(tar.stdout).arrayBuffer();
    if (await tar.exited !== 0) throw new Error('tar failed');
    const r = await fetch(url, { method: 'PUT', body, signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw new Error(`the upload answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
  };
  const ok = await publish({ call, upload, sleep: Bun.sleep, log: console.error }, name,
    { own: values.own, region: values.region || undefined, waitMs: Number(values['wait-min']) * 60_000 });
  process.exit(ok ? 0 : 1);
}
