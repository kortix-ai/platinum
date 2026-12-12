// Runners: per-repository warm templates (warmConfig.ts has the model). For
// each repository id and image in runners.caches `warm`, the leader keeps,
// per org that runs the repository, a template that is the image's promoted
// template plus the repository's pnpm store, built from the default branch's
// lockfile (or the branch `branches` names), and the Docker images the
// repository lists in WARM_IMAGES_FILE at that branch. The controller boots
// that repository's jobs on it (image.ts warmTemplateFor).
//
// Rows live in runner_images under `warm:<org>:<repository id>:<image>`, so
// building, boot-checking, promoting, failing a stale build and pruning are
// the base images' own code paths (pipeline.ts, store.ts). What differs:
//
//  - when: the template's name is content-addressed (warmName: the base
//    template, the input files' blob shas, the prebake script), so it is
//    checked every CHECK_MS with a few GitHub calls and rebuilt only when the
//    lockfile, the image list (or the base image) changed, at most once per
//    minHours. In between, jobs boot the previous store and images: pnpm
//    fetches whatever it lacks and Docker pulls an image it does not have, so
//    stale is slower, never wrong;
//  - keep: a replaced warm template is deleted after WARM_KEEP_MS, not the
//    base images' weeks; a repository taken off the list has its template
//    retired at once (the controller already stopped using it);
//  - check: the base boot check, plus the store must be there and the images
//    must load, with the job's free space left;
//  - owner: the org's own template, built and checked as the org.

import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { runnerImages, runnerRepos } from '../schema';
import { repoFile } from '../github';
import { recipe, TEMPLATE_NAME_MAX, type RunnerSpec } from './recipe';
import { sha8 } from './options';
import { PINNED, type ToolVersions } from './versions';
import {
  imageRefProblem, npmrcWithoutAuth, parseImagesFile, parseWarmKey, patchFiles, prebakeEnv, safeRepoPath, warmConfig, warmDiskGb,
  warmKey, warmTemplateName, WARM_IMAGES_DIR, WARM_IMAGES_FILE, WARM_IMAGES_LIST, WARM_INPUT_FILES, WARM_STORE_DIR, type WarmConfig,
} from './warmConfig';
import { FAILED_RETRY_MS, interruptStale, prune, SMOKE_VCPU, tmpCheck, tmpMinGb, unbuildable, type ImageBackend } from './pipeline';
import { RUN_JOB, WAIT_WARM_IMAGES } from './recipe';
import * as store from './store';

/** How often each (org, repository, image) is checked for changed inputs. */
export const CHECK_MS = 10 * 60_000;
/** A replaced or failed warm template is deleted after this. */
export const WARM_KEEP_MS = 24 * 3600_000;

/** A listed repository as one org runs it. */
export type WarmRepo = { orgId: string; repoId: number; fullName: string; installationId: number; branch: string | null };

/** What a warm template is built from: GitHub in production, a fake in tests. */
export interface WarmSource {
  /** The enabled runner_repos rows of these repository ids, with their installation. */
  repos(repoIds: number[]): Promise<WarmRepo[]>;
  /** Blob sha and, when asked, contents of a file at the branch; null when absent. */
  file(r: WarmRepo, branch: string, path: string, withContent: boolean): Promise<{ sha: string; content?: string } | null>;
}

/** The real source: runner_repos, and the repository's contents through a read-only token for it alone. */
export function githubSource(): WarmSource {
  return {
    async repos(repoIds) {
      if (!repoIds.length) return [];
      const rows = await db.select({
        orgId: runnerRepos.orgId, repoId: runnerRepos.repoId, fullName: runnerRepos.fullName,
        installationId: runnerRepos.installationId, branch: runnerRepos.defaultBranch,
      }).from(runnerRepos).where(and(inArray(runnerRepos.repoId, repoIds), eq(runnerRepos.enabled, true), isNotNull(runnerRepos.installationId)));
      return rows.map((r) => ({ ...r, repoId: Number(r.repoId), installationId: Number(r.installationId) }));
    },
    file: (r, branch, path, withContent) => repoFile(r.installationId, r.repoId, path, branch, withContent),
  };
}

const IN_DIR = '/opt/ci/warm/in';
const PREBAKE = () => readFileSync(join(import.meta.dir, 'prebake.sh'));

export type WarmRecipeInput = {
  image: string; versions: ToolVersions; stamp?: string; repoId: number; maxGb: number;
  /** The promoted base template's name, which this one must match. */
  baseTemplate: string;
  /** Repository path -> git blob sha at the branch (WARM_INPUT_FILES that exist, patchFiles() and WARM_IMAGES_FILE; pnpm-lock.yaml required). */
  fileShas: Record<string, string>;
  /** Docker images to bake in (parseImagesFile of WARM_IMAGES_FILE, whose sha is in fileShas). */
  images?: string[];
};

/** A value for a shell assignment: bare when it is plain, else single-quoted. */
const shellValue = (v: string) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(v) ? v : `'${v.replaceAll("'", `'\\''`)}'`);

/**
 * The template's name, from the blob shas alone: compared with what is
 * promoted before anything is downloaded, so an unchanged lockfile costs a
 * few API calls and no build.
 */
export function warmName(i: WarmRecipeInput): string {
  if (!i.fileShas['pnpm-lock.yaml']) throw new Error('warm template: no pnpm-lock.yaml');
  const base = recipe(i.image, { versions: i.versions, stamp: i.stamp });
  const shas = Object.entries(i.fileShas).sort(([a], [b]) => a.localeCompare(b));
  const name = warmTemplateName({ repoId: i.repoId, image: i.image, runnerVersion: base.runner, parts: [base.name, i.baseTemplate, shas, sha8(PREBAKE()), i.maxGb] });
  if (name.length > TEMPLATE_NAME_MAX) throw new Error(`template name ${name} is over ${TEMPLATE_NAME_MAX} chars`);
  return name;
}

/**
 * The spec: the base recipe exactly as the promoted template was built (same
 * versions, same stamp), so the build host reuses its cached layers, plus one
 * layer that unpacks the input files and runs prebake.sh as root. `base` is
 * the base recipe's own name; when it differs from baseTemplate (the promoted
 * template was built by other code) the build host has no cached layers for
 * it: a full build, still correct.
 */
export function warmRecipe(i: WarmRecipeInput & { files: Record<string, string> }): { name: string; base: string; spec: RunnerSpec } {
  if (!i.files['pnpm-lock.yaml']) throw new Error('warm template: no pnpm-lock.yaml');
  const r = recipe(i.image, { versions: i.versions, stamp: i.stamp });
  const name = warmName(i);
  const files: Record<string, string> = {};
  for (const [k, v] of Object.entries(i.files)) {
    // Written under the input directory by these names: only clean relative paths.
    if (!safeRepoPath(k)) throw new Error(`warm template: refusing input path ${JSON.stringify(k)}`);
    if (v.includes('\0')) throw new Error(`warm template: ${k} is not a text file`);
    files[k] = k === '.npmrc' ? npmrcWithoutAuth(v) : v;
  }
  // Checked again here: the references reach a shell command line.
  for (const ref of i.images ?? []) {
    const why = imageRefProblem(ref);
    if (why) throw new Error(`warm template: refusing image ${JSON.stringify(ref)}: ${why}`);
  }
  // One tar-free bundle: name\0contents\0 ..., gzipped.
  const bundle = gzipSync(Buffer.from(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}\0${v}\0`).join('')), { level: 9 });
  const env = prebakeEnv({ repoDir: `${IN_DIR}/repo`, storeDir: WARM_STORE_DIR, maxGb: i.maxGb, images: i.images, imagesDir: WARM_IMAGES_DIR });
  const envLine = Object.entries(env).map(([k, v]) => `${k}=${shellValue(v)}`).join(' ');
  const steps: RunnerSpec['steps'] = [
    ...r.spec.steps,
    { op: 'run', cmd: `mkdir -p ${IN_DIR}/repo` },
    { op: 'copy', content_b64: bundle.toString('base64'), dst: `${IN_DIR}/bundle.gz`, mode: '0644' },
    { op: 'copy', content_b64: PREBAKE().toString('base64'), dst: `${IN_DIR}/prebake.sh`, mode: '0755' },
    // Unpack the bundle (python3 is in the image: no tar format to trust), then prebake as root.
    { op: 'run', cmd: [
      `gzip -dc ${IN_DIR}/bundle.gz > ${IN_DIR}/bundle`,
      `python3 -c 'import sys,os; p=open(sys.argv[1],"rb").read().split(b"\\0"); [(os.makedirs(os.path.dirname(os.path.join(sys.argv[2],p[k].decode())),exist_ok=True),open(os.path.join(sys.argv[2],p[k].decode()),"wb").write(p[k+1])) for k in range(0,len(p)-1,2)]' ${IN_DIR}/bundle ${IN_DIR}/repo`,
      `${envLine} ${IN_DIR}/prebake.sh`,
      `rm -rf ${IN_DIR}`,
    ].join(' && ') },
  ];
  // The image's disk plus room for the store and the images (prebake.sh keeps them under MAX_GB).
  return { name, base: r.name, spec: { ...r.spec, name, global: true, steps, size_mb: r.spec.size_mb + i.maxGb * 1024 } };
}

/**
 * Added to the boot check of a warm template: the store is there, owned by the
 * runner, and not empty. When images were baked: run-job.sh's own loader
 * (taken from the run-job.sh in the image), then its markers say done,
 * wait-warm-images run as the runner sees that, every baked tag is in the
 * daemon, every archive is gone, and the job still has the free space the
 * base check asked for (the images must fit the disk the warm template adds).
 */
export const WARM_SMOKE = `test -d ${WARM_STORE_DIR} && test "$(stat -c %U ${WARM_STORE_DIR})" = runner
test -n "$(find ${WARM_STORE_DIR} -mindepth 2 -maxdepth 2 -print -quit)"
du -sh ${WARM_STORE_DIR}
if [ -f ${WARM_IMAGES_LIST} ]; then
cat ${WARM_IMAGES_LIST}; du -sh ${WARM_IMAGES_DIR}
f="$(sed -n -e '/^ci_warm_images_mark() {$/,/^}$/p' -e '/^ci_warm_images() {$/,/^}$/p' ${RUN_JOB})"
echo "$f" | grep -q '^ci_warm_images_mark() {' && echo "$f" | grep -q '^ci_warm_images() {' || { echo "smoke: ${RUN_JOB} has no ci_warm_images" >&2; exit 1; }
ROOT= bash -c "$f
ci_warm_images" || { echo "smoke: run-job.sh's image loader failed" >&2; exit 1; }
cat /var/log/ci-warm-images.log
test ! -e /run/ci/warm-images.loading && test -s /run/ci/warm-images.done || { echo "smoke: the load markers are not done" >&2; exit 1; }
sudo -u runner -H ${WAIT_WARM_IMAGES} 5 | grep 'already loaded' || { echo "smoke: wait-warm-images does not see the loads as the runner" >&2; exit 1; }
for ref in $(awk '$1 == "ok" {print $2}' ${WARM_IMAGES_LIST}); do docker image inspect --format "$ref {{.Size}}" "$ref" || { echo "smoke: $ref is not in the daemon after loading" >&2; exit 1; }; done
test -z "$(find ${WARM_IMAGES_DIR} -name '*.tar' -print -quit)" || { echo "smoke: archives left after loading" >&2; exit 1; }
docker system df
${tmpCheck(tmpMinGb(SMOKE_VCPU))}fi
`;

/** The promoted base this image's warm templates are built on: its versions and stamp, so the base layers match. */
async function base(image: string): Promise<{ versions: ToolVersions; stamp?: string; template: string }> {
  const row = await store.promotedRow(image);
  if (row) {
    const { notes: _notes, stamp, ...versions } = row.tools as ToolVersions & { notes?: unknown; stamp?: string };
    return { versions: versions as ToolVersions, stamp: typeof stamp === 'string' ? stamp : undefined, template: row.template };
  }
  return { versions: PINNED, template: recipe(image).name };
}

/**
 * The input files' blob shas at the branch, and their contents when
 * `withContent`: the files pnpm reads, the patches they name, and the image
 * list when the repository has one. Null without a lockfile.
 */
async function inputs(src: WarmSource, r: WarmRepo, branch: string, withContent: boolean) {
  const files: Record<string, { sha: string; content?: string }> = {};
  for (const p of WARM_INPUT_FILES) {
    // package.json and pnpm-workspace.yaml are read for their patch lists anyway.
    const f = await src.file(r, branch, p, withContent || p === 'package.json' || p === 'pnpm-workspace.yaml');
    if (f) files[p] = f;
  }
  if (!files['pnpm-lock.yaml']) return null;
  for (const p of patchFiles(files['package.json']?.content, files['pnpm-workspace.yaml']?.content)) {
    const f = await src.file(r, branch, p, withContent);
    if (f) files[p] = f;
  }
  const list = await src.file(r, branch, WARM_IMAGES_FILE, withContent);
  if (list) files[WARM_IMAGES_FILE] = list;
  return files;
}

const checked = new Map<string, number>();
const skipped = new Map<string, string>();
export const resetWarm = () => { checked.clear(); skipped.clear(); };

function skip(key: string, why: string) {
  if (skipped.get(key) !== why) console.log(`[runners] warm template ${key} skipped: ${why}`);
  skipped.set(key, why);
}

/**
 * One (org, repository, image): build, boot-check and promote its warm
 * template when the inputs changed and the interval allows. Returns the row
 * it built, or null.
 */
export async function refreshOne(backend: ImageBackend, src: WarmSource, cfg: WarmConfig, r: WarmRepo, image: string, now = () => Date.now()): Promise<store.ImageRow | null> {
  const key = warmKey(r.orgId, r.repoId, image);
  const why = unbuildable(image);
  if (why) { skip(key, why); return null; }
  const branch = cfg.branches.get(r.repoId) ?? r.branch;
  if (!branch) { skip(key, 'the default branch is not known yet'); return null; }
  const b = await base(image);
  const shasOnly = await inputs(src, r, branch, false);
  if (!shasOnly) { skip(key, `no pnpm-lock.yaml on ${branch}`); return null; }
  const input: WarmRecipeInput = {
    image, versions: b.versions, stamp: b.stamp, repoId: r.repoId, baseTemplate: b.template, maxGb: cfg.maxGb,
    fileShas: Object.fromEntries(Object.entries(shasOnly).map(([p, f]) => [p, f.sha])),
  };
  const name = warmName(input);
  const promoted = await store.promotedRow(key);
  if (promoted?.template === name) { skipped.delete(key); return null; }
  const [last, failed] = await Promise.all([store.lastCompletedAt(key), store.lastFailedAt(key)]);
  if (last !== null && now() - last < cfg.minIntervalMs) { skip(key, 'changed; waiting for minHours since the last build'); return null; }
  if (failed !== null && now() - failed < FAILED_RETRY_MS) { skip(key, 'last build failed; retried later'); return null; }
  skipped.delete(key);

  const full = await inputs(src, r, branch, true);
  if (!full) return null;
  // The image list goes to prebake.sh as references, not into the bundle; its sha stays in the name.
  const { [WARM_IMAGES_FILE]: list, ...pnpmFiles } = full;
  const files = Object.fromEntries(Object.entries(pnpmFiles).map(([p, f]) => [p, f.content ?? '']));
  const fileShas = Object.fromEntries(Object.entries(full).map(([p, f]) => [p, f.sha]));
  const { images, skipped: badLines } = parseImagesFile(list?.content);
  if (badLines.length) console.warn(`[runners] warm template ${key}: ${badLines.length} line(s) of ${WARM_IMAGES_FILE} skipped ${JSON.stringify(badLines.slice(0, 10))}`);
  // Built from what was downloaded: a push between the two reads only means the next check builds again.
  let w: ReturnType<typeof warmRecipe>;
  try { w = warmRecipe({ ...input, fileShas, files, images }); } catch (e) {
    console.warn(`[runners] warm template ${key}: recipe failed: ${String(e).slice(0, 300)}`);
    return null;
  }
  const version = await store.nextVersion(key, now());
  let row = await store.record({
    image: key, version, template: w.name, status: 'building', source: 'warm', orgId: r.orgId, spec: w.name,
    tools: { base: b.template, repo: r.fullName, branch, files: fileShas, ...(images.length ? { images } : {}) },
  }, now());
  console.log(`[runners] warm template ${key} build started: ${w.name} on ${b.template}${w.base === b.template ? '' : ' (no cached base layers)'}`);
  const fail = async (error: string, smoke?: store.Smoke) => {
    row = (await store.update(row.id, { status: 'failed', error: error.slice(-4000), smoke }, now()))!;
    console.warn(`[runners] warm template ${key} build failed: ${error.slice(-300)}`);
    return row;
  };
  let built;
  try { built = await backend.build(w.spec, r.orgId); } catch (e) { return fail(`build: ${String(e)}`); }
  if (built.templateId) row = (await store.update(row.id, { templateId: built.templateId }, now()))!;
  if (!built.ok || !built.templateId) return fail(`build: ${built.logs ?? 'failed'}`);
  row = (await store.update(row.id, { status: 'testing' }, now()))!;
  const t0 = now();
  let smoke;
  try { smoke = await backend.smoke(built.templateId, image, r.orgId, { extra: WARM_SMOKE, extraDiskGb: warmDiskGb(cfg) }); } catch (e) { smoke = { ok: false, output: `smoke: ${String(e)}` }; }
  const result = { ok: smoke.ok, output: smoke.output, ms: now() - t0 };
  if (!smoke.ok) return fail('boot check failed', result);
  await store.update(row.id, { smoke: result }, now());
  row = await store.promote(row.id, now());
  console.log(`[runners] warm template ${key} promoted: ${w.name}`);
  return row;
}

/**
 * Retire the warm templates of (org, repository, image)s no longer listed
 * (or whose repository the org no longer runs), then delete warm templates
 * past WARM_KEEP_MS that no live sandbox boots from. Returns how many went.
 */
export async function pruneWarm(backend: ImageBackend, cfg: WarmConfig, src: WarmSource, now = Date.now()): Promise<number> {
  const live = await db.select().from(runnerImages).where(and(eq(runnerImages.status, 'promoted'), sql`${runnerImages.image} LIKE 'warm:%'`)) as store.ImageRow[];
  const running = new Set((await src.repos([...cfg.repos.keys()])).map((r) => `${r.orgId}:${r.repoId}`));
  for (const r of live) {
    const k = parseWarmKey(r.image);
    const listed = !!k && !!cfg.repos.get(k.repoId)?.has(k.image) && running.has(`${k.orgId}:${k.repoId}`);
    if (listed) continue;
    await db.update(runnerImages).set({ status: 'retired', retiredAt: new Date(now), updatedAt: new Date(now) })
      .where(and(eq(runnerImages.id, r.id), eq(runnerImages.status, 'promoted')));
    console.log(`[runners] warm template ${r.image} retired: no longer in runners.caches warm`);
  }
  return prune(backend, WARM_KEEP_MS, now, true);
}

/**
 * One pass of the leader's task: mark stale builds interrupted, prune, then
 * check each listed (org, repository, image) that is due, the one whose last
 * completed build is oldest (or that has none) first, one build at a time.
 * Off (`on` false): nothing is built and nothing new boots warm, but what is
 * kept is still pruned.
 */
export async function warmCycle(backend: ImageBackend, src: WarmSource, signal: AbortSignal, cfg = warmConfig(), now = () => Date.now()): Promise<string[]> {
  const hasRows = (await db.select({ id: runnerImages.id }).from(runnerImages).where(sql`${runnerImages.image} LIKE 'warm:%' AND ${runnerImages.deletedAt} IS NULL`).limit(1)).length > 0;
  if (!cfg.repos.size && !hasRows) return [];
  await interruptStale(now());
  await pruneWarm(backend, cfg, src, now());
  if (!cfg.on) return [];
  const repos = await src.repos([...cfg.repos.keys()]);
  const pairs = repos.flatMap((r) => [...(cfg.repos.get(r.repoId) ?? [])].map((image) => ({ r, image, key: warmKey(r.orgId, r.repoId, image) })));
  const last = await Promise.all(pairs.map((p) => store.lastCompletedAt(p.key)));
  const order = pairs.map((p, i) => ({ ...p, last: last[i] ?? -Infinity })).sort((a, b) => a.last - b.last);
  const built: string[] = [];
  for (const { r, image, key } of order) {
    if (signal.aborted) return built;
    if (now() - (checked.get(key) ?? -Infinity) < CHECK_MS) continue;
    checked.set(key, now());
    try {
      const row = await refreshOne(backend, src, cfg, r, image, now);
      if (row) built.push(row.image);
    } catch (e) {
      console.warn(`[runners] warm template ${key} check failed: ${String(e).slice(0, 300)}`);
    }
  }
  return built;
}
