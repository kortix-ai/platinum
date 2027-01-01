// Publishes infra/templates/cuda-pytorch as the global GPU template of a
// deployment (src/gpuTemplate.ts), or as one of your own organization.
//
//   PT_API_URL=https://... PT_ADMIN_TOKEN=... bun scripts/gpu-template.ts [--region eu-west] [--production]
//   PT_API_URL=https://... PT_ADMIN_TOKEN=<an API key> bun scripts/gpu-template.ts --own   in the key's organization, to try a change
//   bun scripts/gpu-template.ts --name                                                     print the version's name, build nothing
//
// Idempotent: the name holds a hash of the files and the size, so a version that
// is ready or building is waited for, not built again. A failed one is built
// again. Nothing is deleted: a template made from an old version goes with it
// (DELETE /v1/templates/:id), so that is for an operator to decide.
//
// A shell may hold the address and token of production without anybody meaning it
// now, so anything but this machine, Development and Staging needs --production.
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

const NOT_PRODUCTION = new Set(['localhost', '127.0.0.1', '[::1]', 'api-dev.platinum.dev', 'api-staging.platinum.dev']);
/** Whether `api` may be production: every address that is not known to be another deployment. */
export const maybeProduction = (api: string) => !NOT_PRODUCTION.has(new URL(api).hostname);

type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
export interface Publish {
  call: Call;
  /** PUT the files as a .tar.gz to a presigned URL. */
  upload: (url: string) => Promise<void>;
  sleep: (ms: number) => Promise<unknown>;
  log: (line: string) => void;
}

/** Why the template that answers for `name` is not the one asked for, or null. */
function mismatch(t: any, name: string, o: { own: boolean; region?: string }): string | null {
  if (t.name !== name || !!t.global === o.own) return `${t.id} is ${t.global ? 'the global' : "an organization's own"} ${t.name}, not ${o.own ? 'your own' : 'the global'} ${name}`;
  if (o.region && t.region !== o.region) {
    return `${name} (${t.id}, ${t.state}) is in ${t.region ?? 'no region'}, not ${o.region}. One version lives in one region: run with --region ${t.region}, `
      + `or delete it first (DELETE /v1/templates/${t.id}; sandboxes and templates made from it depend on it)`;
  }
  return null;
}

/** Whether version `name` is ready in the end: found, or built. `region`: the public name (eu-west), as templates are listed with. */
export async function publish(p: Publish, name: string, o: { own: boolean; region?: string; waitMs: number }): Promise<boolean> {
  // Every org's rows for the admin token (org_id=*): the admin's own org may have no GPU access, and is not shown a global GPU template then.
  const listed = await p.call('GET', `/v1/templates?name=${name}${o.own ? '' : '&org_id=*&limit=200'}`);
  if (listed.status !== 200 || !Array.isArray(listed.body)) throw new Error(`GET /v1/templates answered ${listed.status}: ${JSON.stringify(listed.body).slice(0, 300)}`);
  const live = listed.body.find((t: any) => t.name === name && !!t.global === !o.own && (t.state === 'ready' || t.state === 'building'));
  let id: string = live?.id;
  if (live) {
    const wrong = mismatch(live, name, o);
    if (wrong) throw new Error(wrong);
    p.log(`${name}: ${id} already ${live.state}, in ${live.region ?? 'no region'}`);
    if (live.state === 'ready') return true;
  } else {
    const region = o.region ? { region: o.region } : {};
    const up = await p.call('POST', '/v1/templates/from-build/presign', region);
    if (up.status !== 200) throw new Error(`presign answered ${up.status}: ${JSON.stringify(up.body).slice(0, 300)}`);
    await p.upload(up.body.upload_url);
    const q = await p.call('POST', '/v1/templates/from-build', {
      name, context_s3_key: up.body.context_s3_key, ...SPEC, ...region, ...(o.own ? {} : { global: true }),
    });
    if (q.status >= 400 || typeof q.body?.id !== 'string') throw new Error(`from-build answered ${q.status}: ${JSON.stringify(q.body).slice(0, 300)}`);
    id = q.body.id;
    p.log(`${name}: ${id} ${q.body.existing ? `already ${q.body.state}` : 'queued'}`);
  }
  // Read the row itself before saying it is ready: from-build may answer with one that was there already.
  for (let waited = 0; ; waited += 15_000) {
    // A control plane restart while the host builds is a missed poll, not a failed build.
    const g = await p.call('GET', `/v1/templates/${id}`).catch((e) => ({ status: 0, body: String(e) }));
    if (g.status >= 400 && g.status < 500 && g.status !== 404) throw new Error(`GET /v1/templates/${id} answered ${g.status}`);
    if (g.status === 200) {
      const wrong = mismatch(g.body, name, o);
      if (wrong) throw new Error(wrong);
      if (g.body.state === 'failed') p.log(String(g.body.buildLogs ?? g.body.build_logs ?? '(no build logs)').slice(-6000));
      if (g.body.state === 'failed' || g.body.state === 'ready') {
        p.log(`${name}: ${id} ${g.body.state}`);
        return g.body.state === 'ready';
      }
    }
    if (waited >= o.waitMs) {
      p.log(`${name}: not ready after ${o.waitMs / 60_000} min; the build goes on (GET /v1/templates/${id})`);
      return false;
    }
    await p.sleep(15_000);
  }
}

/** The command line; the exit code. */
export async function main(argv: string[], env: Record<string, string | undefined>, http: typeof fetch = fetch): Promise<number> {
  const { values } = parseArgs({ args: argv, options: {
    name: { type: 'boolean' }, own: { type: 'boolean', default: false }, production: { type: 'boolean', default: false },
    region: { type: 'string' }, 'wait-min': { type: 'string', default: '90' },
  } });
  const version = versionName();
  if (values.name) { console.log(version); return 0; }
  if (!values.own && version !== GPU_TEMPLATE_VERSION) {
    console.error(`the files make ${version}, src/gpuTemplate.ts says ${GPU_TEMPLATE_VERSION}: no control plane would prefer it`);
    return 2;
  }
  const api = (env.PT_API_URL ?? '').replace(/\/+$/, '');
  const token = env.PT_ADMIN_TOKEN ?? '';
  if (!api || !token) { console.error('PT_API_URL and PT_ADMIN_TOKEN are required'); return 2; }
  if (maybeProduction(api) && !values.production) {
    console.error(`${new URL(api).host} may be a production deployment: nothing was sent. Pass --production if you mean it`);
    return 2;
  }
  const call: Call = async (method, path, body) => {
    const r = await http(`${api}${path}`, {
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
    const r = await http(url, { method: 'PUT', body, signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw new Error(`the upload answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
  };
  // One's own has a name of its own: the API answers a name that a global template has with that template.
  const ok = await publish({ call, upload, sleep: Bun.sleep, log: console.error }, values.own ? `own-${version}` : version,
    { own: values.own, region: values.region || undefined, waitMs: Number(values['wait-min']) * 60_000 });
  return ok ? 0 : 1;
}

if (import.meta.main) {
  main(process.argv.slice(2), process.env).then((code) => process.exit(code), (e) => { console.error((e as Error).message); process.exit(1); });
}
