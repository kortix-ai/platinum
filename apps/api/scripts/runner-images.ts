// Builds the runner images (src/runners/images/recipe.ts) as global templates
// on a deployment: the templates src/runners/image.ts looks up by name.
//
//   PT_API_URL=https://... PT_ADMIN_TOKEN=... bun scripts/runner-images.ts [image ...]
//   bun scripts/runner-images.ts --dry-run 2404     print the spec, build nothing
//   bun scripts/runner-images.ts --names            print each image's template name
//   bun scripts/runner-images.ts --stamp 2026.11.23 2404   a rebuild stamp (a fresh apt layer)
//
// PT_RUNNER_FLAVOR=upstream|falcondev and PT_RUNNER_VERSION / _URL / _SHA256
// (images/options.ts) override the runner; the control plane looks templates
// up without them, so an override builds a template only its printed name finds.
//
// With no image, every x64 image (the ones image.ts RUNNER_TEMPLATES runs). Idempotent:
// a template already ready (or building) under the recipe's name is adopted,
// not rebuilt (found by name first), so this is safe to run on every deploy. A global template needs
// the platform admin token. arm64 images are refused: no host builds them.
//
// The rebuild pipeline (src/runners/images/pipeline.ts) instead, as the
// runner-images workflow runs it: the control plane's region leader builds
// with refreshed tool versions, boot-checks and only then promotes, and the
// controller switches to a template only once it is promoted.
//
//   bun scripts/runner-images.ts --names --latest   each image's name with today's latest versions (and what was looked up)
//   PT_API_URL=... PT_ADMIN_TOKEN=... bun scripts/runner-images.ts --request [--force] [--by schedule] [image ...]
//       ask for a rebuild (built only when the spec changed or the promoted build
//       is a week old, unless --force), then wait for each image's outcome
import { parseArgs } from 'node:util';
import { recipe } from '../src/runners/images/recipe';
import { latestVersions, type ToolVersions } from '../src/runners/images/versions';
import { DEFAULT_RUNNER_FLAVOR } from '../src/runners/images/options';
import { IMAGES } from '../src/runners/labels';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2), allowPositionals: true,
  options: {
    'dry-run': { type: 'boolean' }, names: { type: 'boolean' }, latest: { type: 'boolean' }, stamp: { type: 'string' }, 'wait-min': { type: 'string', default: '60' },
    request: { type: 'boolean' }, force: { type: 'boolean' }, by: { type: 'string', default: 'workflow' },
  },
});
let versions: ToolVersions | undefined;
if (values.latest) {
  const l = await latestVersions(fetch, undefined, process.env.PT_RUNNER_FLAVOR || DEFAULT_RUNNER_FLAVOR);
  versions = l.versions;
  console.error(`latest: ${JSON.stringify(l.versions)}`);
  for (const n of l.notes) console.error(`note: ${n}`);
}
const recipeOf = (image: string) => recipe(image, { env: process.env, stamp: values.stamp, versions });
const images = positionals.length ? positionals : Object.keys(IMAGES).filter((i) => IMAGES[i]!.arch === 'x64');

if (values.names) {
  for (const i of images) console.log(`${i}\t${recipeOf(i).name}`);
  process.exit(0);
}
if (values['dry-run']) {
  for (const i of images) console.log(JSON.stringify(recipeOf(i).spec, null, 2));
  process.exit(0);
}

const api = (process.env.PT_API_URL ?? '').replace(/\/+$/, '');
const token = process.env.PT_ADMIN_TOKEN ?? '';
if (!api || !token) {
  console.error('PT_API_URL and PT_ADMIN_TOKEN (the deployment\'s platform admin token) are required');
  process.exit(2);
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await fetch(`${api}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await r.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* text */ }
  return { status: r.status, body: parsed };
}

async function build(image: string): Promise<boolean> {
  const r = recipeOf(image);
  if (r.arch !== 'x64') {
    console.error(`${image}: arm64, and no Platinum host builds or runs arm64; skipped`);
    return false;
  }
  // The admin path of from-spec does not adopt a live template of the same
  // name (it answers 500 on the unique index), so look first.
  const l = await call('GET', `/v1/templates?name=${encodeURIComponent(r.name)}`);
  const rows: any[] = Array.isArray(l.body) ? l.body : (l.body?.templates ?? l.body?.data ?? []);
  const live = rows.find((t) => t?.name === r.name && (t.state === 'ready' || t.state === 'building'));
  const q = live ? { status: 200, body: { id: live.id, state: live.state, existing: true } }
    : await call('POST', '/v1/templates/from-spec', r.spec);
  if (q.status >= 400 || typeof q.body?.id !== 'string') {
    console.error(`${image}: from-spec answered ${q.status}: ${JSON.stringify(q.body).slice(0, 400)}`);
    return false;
  }
  const id: string = q.body.id;
  console.error(`${image}: ${r.name} ${id} ${q.body.existing ? `already ${q.body.state}` : 'queued'}`);
  const deadline = Date.now() + Number(values['wait-min']) * 60_000;
  let state = q.body.state as string;
  while (state !== 'ready' && state !== 'failed') {
    if (Date.now() > deadline) {
      console.error(`${image}: still ${state} after ${values['wait-min']} min; the build goes on (GET /v1/templates/${id})`);
      return false;
    }
    await Bun.sleep(15_000);
    // The build runs on a host: a control plane restart or a blip while it
    // does is a missed poll, not a failed build.
    const g = await call('GET', `/v1/templates/${id}`).catch((e) => ({ status: 0, body: String(e) }));
    if (g.status === 0 || g.status === 404 || g.status >= 500) continue;
    if (g.status >= 400) throw new Error(`GET /v1/templates/${id} answered ${g.status}`);
    state = g.body.state;
    if (state === 'failed') console.error(String(g.body.buildLogs ?? g.body.build_logs ?? '(no build logs)').slice(-6000));
  }
  console.log(JSON.stringify({ image, id, name: r.name, state }));
  return state === 'ready';
}

/**
 * Ask the control plane's leader to rebuild, then wait for each image: its
 * request served and either a version made since that is promoted (ok),
 * failed or interrupted (not ok), or none made (the spec is unchanged: ok).
 */
async function request(): Promise<boolean> {
  const asked = Date.now() - 60_000; // the server's clock may run behind ours
  const q = await call('POST', '/internal/admin/runners/images/rebuild', { images, force: !!values.force, by: values.by });
  if (q.status !== 202) {
    console.error(`rebuild request answered ${q.status}: ${JSON.stringify(q.body).slice(0, 400)}`);
    return false;
  }
  console.error(`asked to rebuild ${images.join(', ')}${values.force ? ' (forced)' : ''}`);
  const deadline = Date.now() + Number(values['wait-min']) * 60_000;
  const left = new Set(images);
  let ok = true;
  while (left.size) {
    if (Date.now() > deadline) {
      console.error(`still waiting for ${[...left].join(', ')} after ${values['wait-min']} min; the build goes on (GET /internal/admin/runners/images.json)`);
      return false;
    }
    await Bun.sleep(30_000);
    const g = await call('GET', '/internal/admin/runners/images.json').catch((e) => ({ status: 0, body: String(e) }));
    if (g.status === 0 || g.status >= 500) continue;
    if (g.status >= 400) throw new Error(`GET /internal/admin/runners/images.json answered ${g.status}`);
    const pending = new Set<string>((g.body.requests ?? []).map((r: any) => r.image));
    for (const image of [...left]) {
      if (pending.has(image)) continue;
      const img = (g.body.images ?? []).find((x: any) => x.image === image);
      const mine = (img?.versions ?? []).filter((v: any) => new Date(v.createdAt).getTime() >= asked);
      const newest = mine[0];
      if (newest && (newest.status === 'building' || newest.status === 'testing')) continue;
      left.delete(image);
      if (!newest) { console.log(JSON.stringify({ image, outcome: 'unchanged', boots: img?.promoted ?? img?.pinned })); continue; }
      console.log(JSON.stringify({ image, outcome: newest.status, version: newest.version, template: newest.template, error: newest.error ?? undefined }));
      if (newest.status !== 'promoted' && newest.status !== 'retired') {
        ok = false;
        if (newest.smoke?.output) console.error(String(newest.smoke.output).slice(-4000));
      }
    }
  }
  return ok;
}

if (values.request) process.exit((await request()) ? 0 : 1);

let ok = true;
// One at a time: each build holds a build slot on a host for a long while.
for (const i of images) ok = (await build(i)) && ok;
process.exit(ok ? 0 : 1);
