// Runners: the runner-image rebuild pipeline. Build a template from the
// recipe with refreshed tool versions, boot a VM from it and run a short job
// (tool versions, a Go, Bun and Docker hello build), record the result, and
// only then promote it: the controller (image.ts) switches to a template only
// once it is promoted. Old templates are kept for rollback and deleted once
// past the keep window and booted by no live sandbox.
//
// Why a region-leader task (maintenance.ts) and not the workflow doing it all:
// the leader already has the database, the in-process template and sandbox
// routes and exactly one instance per region, and a build interrupted by a
// failover is detected (no progress past STALE_MS), marked interrupted (not
// failed, so no backoff) and retried by the next leader. The workflow
// (.github/workflows/runner-images.yml) asks for a rebuild on a schedule for
// Development and, run from the prod ref under the Production environment,
// for production; operators ask from the admin API. A request is built only
// when the recipe's spec changed (a new runner or tool release, or a recipe
// change in the deployed code) or the promoted build is older than
// REFRESH_MS (then with a stamp: a fresh apt layer), unless it is forced.

import { and, count, eq, inArray, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { db } from '../../db/client';
import { sandboxes, templates } from '../../db/schema';
import { getAdminOrgId, type AuthCtx } from '../../auth';
import { internalRequest } from '../../compat/core/dispatch';
import { BUILDABLE, IMAGES, sizeFor, type Vcpu } from '../labels';
import { readyRunnerTemplates, runnerPool, runnerPoolFallback } from '../image';
import { GIT_MIN, IMAGE_JSON, RUN_JOB, WAIT_WARM_IMAGES, recipe, runnerTemplateName, type RunnerSpec } from './recipe';
import { DEFAULT_RUNNER_FLAVOR } from './options';
import { latestVersions, type ToolVersions } from './versions';
import * as store from './store';

/** What the pipeline needs from the outside world: the in-process routes in production, a fake in tests. */
export interface ImageBackend {
  versions(): Promise<{ versions: ToolVersions; notes: string[] }>;
  /** Build `spec` as `orgId`'s template (null: global), or adopt a ready or building one of its name, and wait for it. */
  build(spec: RunnerSpec, orgId: string | null, signal?: AbortSignal): Promise<{ ok: boolean; templateId?: string; logs?: string }>;
  /** Boot `templateId` as `orgId` (null: the operator's org) and run the boot check. `extra`: more checks after the base ones. */
  smoke(templateId: string, image: string, orgId: string | null, o?: { extra?: string; extraDiskGb?: number }): Promise<{ ok: boolean; output: string }>;
  /** Delete the template of this name. Resolves if it is already gone; throws when refused (in use, building). */
  remove(template: string, orgId: string | null): Promise<void>;
  /** How many live sandboxes boot from the template of this name. */
  inUse(template: string, orgId: string | null): Promise<number>;
}

export const SMOKE_OK = 'RUNNER-IMAGE-SMOKE-OK';
/** The vCPU count of the boot-check VM: the smallest runner, so the tightest disk. */
export const SMOKE_VCPU: Vcpu = 2;
/** The boot check's budget, boot excluded: room for DOCKERD_WAIT_S on a cold first boot (the 2404 checks of
 *  2026-12-06/07 ran 140-196 s of script with a 60 s Docker wait). */
export const SMOKE_JOB_MS = 8 * 60_000;
/**
 * How long the boot check waits for dockerd to answer. A job's run-job.sh allows 60 s (ci_dockerd_wait) on a VM
 * restored from a warm template; the check boots the template's first VM, whose disk is still read cold (boots of
 * 29-98 s on Dev), and 60 s failed it about one build in four with no other fault: 2404 on 12-06 and 12-07, 2204
 * on 12-02, while the same templates and the same script pass on a warm boot in 41 s.
 */
export const DOCKERD_WAIT_S = 180;

/**
 * dockerd started as a job's run-job.sh starts it, given `waitS` to answer. One that never does fails the check
 * with what decides the fix: whether it is still starting or exited, and its log's tail.
 */
export const dockerdCheck = (waitS: number) => `if ! docker info >/dev/null 2>&1; then
  (dockerd >/var/log/dockerd.log 2>&1 & echo $! >/var/log/dockerd.smoke.pid)
  for _ in $(seq ${waitS * 2}); do docker info >/dev/null 2>&1 && break; sleep 0.5; done
fi
docker info >/dev/null 2>&1 || { echo "smoke: dockerd did not answer within ${waitS} s ($(kill -0 "$(cat /var/log/dockerd.smoke.pid 2>/dev/null)" 2>/dev/null && echo still starting || echo exited)); its log's tail:" >&2; tail -n 40 /var/log/dockerd.log >&2 || true; exit 1; }
`;
/** How much of each output stream a boot check reads back: more than smokeOutput keeps. */
const SMOKE_TAIL_BYTES = 64 * 1024;

/** Free disk a job starts with (labels.ts freeDiskGb); /tmp must keep 2 GiB under it, and never less than 12. */
export const tmpMinGb = (vcpu: Vcpu) => Math.max(12, Math.min(14 * (vcpu / 2), 150) - 2);

/**
 * /tmp as a job sees it: run-job.sh's own /tmp setup (ci_tmp_on_root, taken
 * from the run-job.sh baked into the image, so the check runs the code jobs
 * run), then /tmp must be on the root filesystem with minGb GiB free. df for
 * /, /tmp and their inodes first, so a failure shows the disks. RUN_JOB_ROOT
 * (empty in a VM) prefixes paths, as in run-job.sh.
 */
export const tmpCheck = (minGb: number) => `R="\${RUN_JOB_ROOT:-}"
f="$(sed -n '/^ci_tmp_on_root() {$/,/^}$/p' "$R${RUN_JOB}")"
test -n "$f" || { echo "smoke: ${RUN_JOB} has no ci_tmp_on_root" >&2; exit 1; }
ROOT="$R"; eval "$f"
ci_tmp_on_root || { echo "smoke: run-job.sh's /tmp setup failed" >&2; exit 1; }
df -h "$R/" "$R/tmp"; df -i "$R/" "$R/tmp"
test "$(stat -c %d "$R/tmp")" = "$(stat -c %d "$R/")" || { echo "smoke: /tmp is not on the root filesystem after run-job.sh's setup" >&2; exit 1; }
tmpfree="$(df -P -B1 "$R/tmp" | awk 'NR==2{print $4}')"
test "$tmpfree" -ge ${minGb * 2 ** 30} || { echo "smoke: $((tmpfree / 1073741824)) GiB free under /tmp, want ${minGb}" >&2; exit 1; }
`;

/** run-job.sh's TCP settings and ci_route_bbr: BBR leaving the VM, cubic on loopback. */
export const routeBbrCheck = `f="$(sed -n -e '/^ci_net_sysctl() {$/,/^}$/p' -e '/^ci_route_bbr() {$/,/^}$/p' "\${RUN_JOB_ROOT:-}${RUN_JOB}")"
echo "$f" | grep -q '^ci_route_bbr() {' || { echo "smoke: ${RUN_JOB} has no ci_route_bbr" >&2; exit 1; }
# run-job.sh is bash ([[ ]], process substitution); the boot check runs under sh.
ROOT="\${RUN_JOB_ROOT:-}" bash -c "$f
ci_net_sysctl && ci_route_bbr" || { echo "smoke: run-job.sh's TCP settings or default-route BBR failed" >&2; exit 1; }
sysctl net.ipv4.tcp_rmem net.ipv4.tcp_wmem net.ipv4.tcp_congestion_control
test "$(sysctl -n net.ipv4.tcp_rmem | awk '{print $3}')" -ge 33554432
test "$(sysctl -n net.ipv4.tcp_wmem | awk '{print $3}')" = 4194304
test "$(sysctl -n net.ipv4.tcp_congestion_control)" = cubic
ip route get 1.1.1.1; ip route get 127.0.0.1
ip route get 1.1.1.1 | grep -q 'congctl bbr' || { echo "smoke: the default route has no congctl bbr" >&2; exit 1; }
! ip route get 127.0.0.1 | grep -q congctl || { echo "smoke: loopback has a congctl" >&2; exit 1; }
`;

/** run-job.sh's SO_RCVBUF for TCP connections with both ends local (loopback-rcvbuf.py). */
export const LOOPBACK_RCVBUF = 262144;

/** run-job.sh's ci_loopback_rcvbuf, then fresh connections checked: loopback capped, external untouched. */
export const loopbackRcvbufCheck = `f="$(sed -n '/^ci_loopback_rcvbuf() {$/,/^}$/p' "\${RUN_JOB_ROOT:-}${RUN_JOB}")"
test -n "$f" || { echo "smoke: ${RUN_JOB} has no ci_loopback_rcvbuf" >&2; exit 1; }
ROOT="\${RUN_JOB_ROOT:-}" bash -c "$f
ci_loopback_rcvbuf" || { echo "smoke: run-job.sh's loopback receive buffer failed" >&2; exit 1; }
python3 "\${RUN_JOB_ROOT:-}/opt/ci/loopback-rcvbuf.py" --check ${LOOPBACK_RCVBUF} || { echo "smoke: loopback connections do not get SO_RCVBUF ${LOOPBACK_RCVBUF}" >&2; exit 1; }
`;

/** git from the git-core PPA (recipe.ts): printed, then GIT_MIN or newer, so an archive git is never promoted. */
export const gitCheck = `git --version; git lfs version
git --version | awk '{ split($3, v, "."); exit !(v[1] > ${GIT_MIN[0]} || (v[1] == ${GIT_MIN[0]} && v[2] >= ${GIT_MIN[1]})) }' || { echo "smoke: $(git --version), want ${GIT_MIN.join('.')} or newer (the git-core PPA)" >&2; exit 1; }
`;

/** The boot check: what any CI job needs from the image, in about a minute. */
export const smokeScript = (arch: 'x64' | 'arm64', minTmpGb = tmpMinGb(SMOKE_VCPU), extra = '') => `set -eu
cat ${IMAGE_JSON}
test "$(uname -m)" = "${arch === 'x64' ? 'x86_64' : 'aarch64'}"
node --version; corepack --version; bun --version; go version; python3 --version; gh --version | head -n 1; docker --version
${gitCheck}test -x /home/runner/actions-runner/run.sh && test -x ${RUN_JOB} && test -x ${WAIT_WARM_IMAGES}
# The entrypoint answers 2 to an empty stdin (no JIT config) without registering anything.
rc=0; ${RUN_JOB} </dev/null >/dev/null 2>&1 || rc=$?; test "$rc" -eq 2 || { echo "smoke: ${RUN_JOB} with no config exited $rc, want 2" >&2; exit 1; }
# /tmp on the root disk with room, before the rest, which then uses this /tmp.
${tmpCheck(minTmpGb)}# The runner's environment (PATH, JAVA_HOME, CARGO_HOME, ...), as a job sees it.
set -a; . /opt/ci/runner-base.env; set +a
pip --version; pipx --version; java -version 2>&1 | head -n 1; mvn --version | head -n 1; cargo --version; rustc --version
ruby --version; gcc --version | head -n 1; clang --version | head -n 1; cmake --version | head -n 1; jq --version; yq --version
aws --version; kubectl version --client | head -n 1; helm version --short; terraform version | head -n 1; shellcheck --version | sed -n 2p
psql --version; mysql --version; sqlite3 --version
test -n "$ImageOS" && test -x "$JAVA_HOME/bin/java"
# TCP buffers and congestion control as on GitHub (recipe.ts TCP_SYSCTL), BBR on the default route only.
${routeBbrCheck}${loopbackRcvbufCheck}# Pre-warmed downloads (recipe.ts): tool cache, Playwright browsers, corepack's
# package managers (offline, so only the cached copy can answer), and the Bun setup-bun finds.
for v in $(jq -r '.toolchain.nodeCache[]' ${IMAGE_JSON}); do test -f /opt/hostedtoolcache/node/$v/${arch}.complete; test "$(/opt/hostedtoolcache/node/$v/${arch}/bin/node --version)" = "v$v"; done
for v in $(jq -r '.toolchain.goCache[]' ${IMAGE_JSON}); do test -f /opt/hostedtoolcache/go/$v/${arch}.complete; /opt/hostedtoolcache/go/$v/${arch}/bin/go version; done
for v in $(jq -r '.toolchain.python[]' ${IMAGE_JSON}); do test -f /opt/hostedtoolcache/Python/$v/${arch}.complete; /opt/hostedtoolcache/Python/$v/${arch}/python --version; done
while read -r p; do test -f "$p/INSTALLATION_COMPLETE"; echo "playwright $p"; done < /opt/ci/playwright-browsers.txt
for pm in $(jq -r '.toolchain.packageManagers[]' ${IMAGE_JSON}); do (cd /tmp && sudo -u runner -H env COREPACK_ENABLE_NETWORK=0 corepack "$pm" --version); done
test "$(sudo -u runner -H /home/runner/.bun/bin/bun --version)" = "$(bun --version)"
${dockerdCheck(DOCKERD_WAIT_S)}docker info --format 'dockerd {{.ServerVersion}}'
docker buildx version; docker compose version
d=$(mktemp -d); cd "$d"
printf 'package main\\nimport "fmt"\\nfunc main() { fmt.Println("hello from go") }\\n' > main.go
GOCACHE="$d/gocache" CGO_ENABLED=0 go build -o hello main.go && ./hello
echo 'console.log("hello from bun")' > h.ts && bun build h.ts --outfile out.js >/dev/null && node out.js
printf 'FROM scratch\\nCOPY hello /hello\\nENTRYPOINT ["/hello"]\\n' > Dockerfile
docker build -q -t runner-image-smoke . >/dev/null && docker run --rm runner-image-smoke
${extra}echo ${SMOKE_OK}
`;

/**
 * What the row keeps of a boot check: the VM, its boot time and exit code,
 * then the tail of stdout and of stderr, each kept on its own so a long
 * stdout cannot push out the error that ended the script.
 */
export function smokeOutput(vm: string, bootMs: number, r: { stdout: string; stderr: string; exit_code: number }): string {
  const head = `vm ${vm} booted in ${bootMs} ms; exit ${r.exit_code}\n`;
  return `${head}${r.stdout.slice(-6000)}${r.stderr ? `\n--- stderr\n${r.stderr.slice(-2000)}` : ''}`;
}

type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;

/**
 * Run the boot check as a managed process, not one exec: an exec is clamped
 * to its HTTP budget whatever timeout is asked for, and a warm template's
 * check that first loads its baked Docker images runs longer. The process is
 * started in one short request and waited on in slices, so the job gets the
 * whole budget. Past it the guest kills the process (and so do we, in case
 * the wait gave up first), and what it printed is still returned.
 */
export async function runSmokeJob(call: Call, sandboxId: string, script: string, budgetMs = SMOKE_JOB_MS): Promise<{ stdout: string; stderr: string; exit_code: number }> {
  const base = `/${sandboxId}/processes`;
  const started = await call('POST', base, { cmd: ['sh', '-c', script], timeout_ms: budgetMs });
  const handle = started.body?.handle;
  if (started.status >= 400 || typeof handle !== 'string') throw new Error(`starting the boot check answered ${started.status}: ${JSON.stringify(started.body).slice(0, 300)}`);
  const p = `${base}/${encodeURIComponent(handle)}`;
  // A little past the guest's own deadline, so its kill lands first.
  const deadline = Date.now() + budgetMs + 15_000;
  let rec: { running?: boolean; exit_code?: number; timed_out?: boolean; stdout_len?: number; stderr_len?: number } | null = null;
  while (Date.now() < deadline) {
    const r = await call('GET', `${p}?wait_ms=${Math.min(50_000, Math.max(1000, deadline - Date.now()))}`).catch(() => null);
    if (r && r.status < 400) {
      rec = r.body;
      if (rec && rec.running === false) break;
    } else {
      await Bun.sleep(1000);
    }
  }
  const finished = rec?.running === false;
  if (!finished || rec?.timed_out) await call('DELETE', p).catch(() => {});
  // The tail of each stream, read until both are drained: the pumps can trail the exit.
  let stdout = '', stderr = '';
  let so = Math.max(0, (rec?.stdout_len ?? 0) - SMOKE_TAIL_BYTES), se = Math.max(0, (rec?.stderr_len ?? 0) - SMOKE_TAIL_BYTES);
  for (let i = 0; i < 50; i++) {
    const l = await call('GET', `${p}/logs?stdout_offset=${so}&stderr_offset=${se}&limit=${SMOKE_TAIL_BYTES}`).catch(() => null);
    if (!l || l.status >= 400) break;
    stdout = (stdout + (l.body.stdout ?? '')).slice(-SMOKE_TAIL_BYTES);
    stderr = (stderr + (l.body.stderr ?? '')).slice(-SMOKE_TAIL_BYTES);
    const moved = l.body.stdout_offset > so || l.body.stderr_offset > se;
    so = l.body.stdout_offset; se = l.body.stderr_offset;
    if (!moved && !l.body.running && l.body.drained !== false) break;
    if (!moved) await Bun.sleep(200);
  }
  if (!finished || rec?.timed_out) {
    stderr += `${stderr ? '\n' : ''}smoke: no exit after ${budgetMs} ms, killed`;
    return { stdout, stderr, exit_code: rec?.exit_code || 124 };
  }
  return { stdout, stderr, exit_code: rec!.exit_code ?? 1 };
}

const orgAuth = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner', scopes: ['*'] } as AuthCtx);

/** The templates route in-process, as `auth` (the browsers service builds its template the same way). */
async function templatesCall(auth: AuthCtx, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const { templatesRoute } = await import('../../api/templates');
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/', templatesRoute);
  const res = await app.request(path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

/** The live (not deleted) template of this name and owner. */
async function templateByName(name: string, orgId: string | null) {
  const [t] = await db.select({ id: templates.id, state: templates.state, buildLogs: templates.buildLogs }).from(templates)
    .where(and(eq(templates.name, name), orgId ? eq(templates.orgId, orgId) : isNull(templates.orgId), inArray(templates.state, ['building', 'ready', 'failed'])))
    .limit(1);
  return t ?? null;
}

/** A build is this long at most (the workflow's own wait was 100 minutes). */
const BUILD_WAIT_MS = 100 * 60_000;

/** The real thing: the recipe built through the templates route, the boot check in a real VM through the sandboxes route. */
export function platinumBackend(): ImageBackend {
  const adminAuth = async (): Promise<AuthCtx> => ({ orgId: await getAdminOrgId(), apiKeyId: null, role: 'admin' } as AuthCtx);
  const authFor = async (orgId: string | null) => (orgId ? orgAuth(orgId) : adminAuth());
  return {
    versions: () => latestVersions(fetch, undefined, DEFAULT_RUNNER_FLAVOR),
    async build(spec, orgId, signal) {
      // The from-spec route does not adopt a live template of the same name, so look first.
      const t = await templateByName(spec.name, orgId);
      let id = t && t.state !== 'failed' ? t.id : null;
      // A failed build of this name holds the name: delete it (that frees it) and build again.
      if (t?.state === 'failed') await templatesCall(await authFor(orgId), 'DELETE', `/${t.id}`).catch(() => {});
      if (!id) {
        const body = orgId ? { ...spec, global: false } : spec;
        const q = await templatesCall(await authFor(orgId), 'POST', '/from-spec', body);
        if (q.status >= 400 || typeof q.body?.id !== 'string') return { ok: false, logs: `from-spec answered ${q.status}: ${JSON.stringify(q.body).slice(0, 400)}` };
        id = q.body.id as string;
      }
      const deadline = Date.now() + BUILD_WAIT_MS;
      for (;;) {
        const [row] = await db.select({ state: templates.state, buildLogs: templates.buildLogs }).from(templates).where(eq(templates.id, id)).limit(1);
        if (row?.state === 'ready') return { ok: true, templateId: id };
        if (!row || row.state === 'failed' || row.state === 'deprecated') {
          return { ok: false, templateId: id, logs: (row?.buildLogs ?? '').slice(-6000) || `template ${id} ${row?.state ?? 'gone'}` };
        }
        // The build runs on a host and goes on; whoever looks next adopts it by name.
        if (signal?.aborted) return { ok: false, templateId: id, logs: 'interrupted: lost leadership during the build' };
        if (Date.now() > deadline) return { ok: false, templateId: id, logs: `still ${row.state} after ${BUILD_WAIT_MS / 60_000} min` };
        await Bun.sleep(15_000);
      }
    },
    async smoke(templateId, image, orgId, o = {}) {
      const owner = orgId ?? await getAdminOrgId();
      // A global image is checked as the operator, whose plan's per-sandbox cap
      // must not refuse the size every runner of that image boots at.
      const auth = orgId ? orgAuth(orgId) : await adminAuth();
      const call: Call = (m, p, b) => internalRequest<any>(auth, m, p, b);
      const size = sizeFor(SMOKE_VCPU);
      const pool = runnerPool(owner);
      const t0 = Date.now();
      const made = await call('POST', '/', {
        template: templateId, cpu: size.vcpu, ram_mb: size.ramMb, disk_gb: size.diskGb + (o.extraDiskGb ?? 0),
        metadata: { runner_image_smoke: image }, auto_stop_minutes: 0, auto_archive_days: 0, ttl_seconds: 3600,
        backup_interval_min: 0, auto_resume: false,
        ...(pool ? { pool, pool_fallback: runnerPoolFallback() } : {}),
      });
      const id = made.body?.id;
      if (made.status >= 400 || typeof id !== 'string') return { ok: false, output: `create answered ${made.status}: ${JSON.stringify(made.body).slice(0, 400)}` };
      try {
        // The first boot of a new template on a host can take minutes.
        const until = Date.now() + 5 * 60_000;
        for (;;) {
          const [s] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
          if (!s || s.deletedAt || s.state === 'deleted' || s.state === 'failed-start') throw new Error(`the VM ${s?.state ?? 'is gone'}`);
          if (s.state === 'running') break;
          if (Date.now() > until) throw new Error(`the VM did not reach running (state ${s.state})`);
          await Bun.sleep(1000);
        }
        const bootMs = Date.now() - t0;
        const arch = IMAGES[image.split(':').pop()!]?.arch ?? 'x64';
        const r = await runSmokeJob(call, id, smokeScript(arch, undefined, o.extra));
        return { ok: r.exit_code === 0 && r.stdout.includes(SMOKE_OK), output: smokeOutput(id, bootMs, r) };
      } catch (e) {
        // Which VM, and how far it got, for whoever reads the failed row.
        throw new Error(`${id} after ${Date.now() - t0} ms: ${String((e as Error)?.message ?? e)}`);
      } finally {
        // DESTROY(runner-image-smoke-vm): the boot check's own VM, started above from the image.
        await call('DELETE', `/${id}`).catch(() => {});
      }
    },
    async remove(template, orgId) {
      const t = await templateByName(template, orgId);
      if (!t) return;
      const r = await templatesCall(await authFor(orgId), 'DELETE', `/${t.id}`);
      if (r.status >= 400 && r.status !== 404) throw new Error(`delete ${template} answered ${r.status}: ${r.body?.code ?? ''} ${r.body?.error ?? ''}`.trim());
    },
    inUse: liveSandboxesOn,
  };
}

/** Live sandboxes booted from the template of this name and owner: a runner VM still on an old template keeps it. */
export async function liveSandboxesOn(template: string, orgId: string | null): Promise<number> {
  const t = await templateByName(template, orgId);
  if (!t) return 0;
  const [r] = await db.select({ n: count() }).from(sandboxes).where(and(eq(sandboxes.templateId, t.id), isNull(sandboxes.deletedAt)));
  return Number(r?.n ?? 0);
}

const DAY = 86_400_000;
/** A build is up to 100 minutes and the boot check up to about 13 (a 5 min boot, then SMOKE_JOB_MS); a row untouched for longer belongs to a leader that is gone. */
export const STALE_MS = 2 * 60 * 60_000 + 30 * 60_000;
/** A failed build is retried after this, not at the next request. An interrupted one does not wait. */
export const FAILED_RETRY_MS = 6 * 3600_000;
/** An unchanged spec is rebuilt with a stamp (a fresh apt layer) once the promoted build is this old. */
export const REFRESH_MS = 7 * DAY;
/** Retired and failed templates are kept this long for rollback, then deleted once no sandbox boots from them. */
export const KEEP_MS = 28 * DAY;

/** The image keys the pipeline builds: the x64 ones (no host builds or runs arm64). */
export { BUILDABLE };

/** Why an image cannot be built here, or null. */
export const unbuildable = (image: string): string | null =>
  !IMAGES[image] ? `unknown image ${image}` : IMAGES[image]!.arch !== 'x64' ? 'no arm64 capacity: no host builds or runs arm64' : null;

const log = (msg: string, f: Record<string, unknown> = {}) => console.log(`[runners] images: ${msg} ${JSON.stringify(f)}`);
const warn = (msg: string, f: Record<string, unknown> = {}) => console.warn(`[runners] images: ${msg} ${JSON.stringify(f)}`);

export type RebuildResult = { image: string; skipped?: string; row?: store.ImageRow };

/**
 * One image, end to end: versions, build, boot check, promote. Every step is
 * recorded on the row; a failure leaves the promoted version untouched. An
 * unchanged spec whose promoted build is younger than REFRESH_MS is not
 * rebuilt unless `force`.
 */
export async function rebuildImage(backend: ImageBackend, image: string, o: { source?: string; force?: boolean; signal?: AbortSignal; now?: () => number } = {}): Promise<RebuildResult> {
  const now = o.now ?? (() => Date.now());
  const why = unbuildable(image);
  if (why) throw new store.ImageError(`${image}: ${why}`);
  const { versions, notes } = await backend.versions();
  const spec = recipe(image, { versions }).name;
  // Nothing promoted yet: always built (a ready template of the pinned name is
  // adopted by name), so what the controller boots has passed a boot check.
  const promoted = await store.promotedRow(image);
  const same = !!promoted && promoted.spec === spec;
  if (same && !o.force && now() - promoted!.createdAt.getTime() < REFRESH_MS) return { image, skipped: 'unchanged' };
  // A stamp only to refresh an unchanged spec: a changed one has a name of its own already.
  const version = await store.nextVersion(image, now());
  const stamp = same ? version : undefined;
  const r = recipe(image, { versions, stamp });
  // The stamp goes with the versions: a warm template is built on exactly this base (warm.ts).
  let row = await store.record({ image, version, template: r.name, status: 'building', source: o.source ?? 'manual', spec, tools: { ...versions, notes, ...(stamp ? { stamp } : {}) } }, now());
  log('build started', { image, version, template: r.name, source: row.source, notes });
  const fail = async (status: 'failed' | 'interrupted', error: string, smoke?: store.Smoke) => {
    row = (await store.update(row.id, { status, error: error.slice(-4000), smoke }, now()))!;
    warn(status === 'interrupted' ? 'build interrupted' : 'build failed', { image, version, template: r.name, error: error.slice(-300) });
    return { image, row };
  };
  let built;
  try { built = await backend.build(r.spec, null, o.signal); } catch (e) { return fail('failed', `build: ${String(e)}`); }
  if (built.templateId) row = (await store.update(row.id, { templateId: built.templateId }, now()))!;
  if (o.signal?.aborted) return fail('interrupted', 'interrupted: lost leadership during the build');
  if (!built.ok || !built.templateId) return fail('failed', `build: ${built.logs ?? 'failed'}`);
  row = (await store.update(row.id, { status: 'testing' }, now()))!;
  const t0 = now();
  let smoke;
  try { smoke = await backend.smoke(built.templateId, image, null); } catch (e) { smoke = { ok: false, output: `smoke: ${String(e)}` }; }
  const result = { ok: smoke.ok, output: smoke.output, ms: now() - t0 };
  if (!smoke.ok) return fail('failed', 'boot check failed', result);
  row = (await store.update(row.id, { smoke: result }, now()))!;
  if (o.signal?.aborted) return fail('interrupted', 'interrupted: lost leadership before promotion', result);
  row = await store.promote(row.id, now());
  log('promoted', { image, version, template: r.name });
  return { image, row };
}

/**
 * Delete what is past the keep window. A template another kept row still
 * names (a rebuild that changed nothing) is only marked; one a live sandbox
 * still boots from (a runner VM started before the switch) is kept for the
 * next pass; the pinned recipe's template (the controller's fallback) is
 * never deleted. `warm`: the warm templates' rows (warm.ts) instead.
 */
export async function prune(backend: ImageBackend, keepMs: number, now = Date.now(), warm = false): Promise<number> {
  const pinned = new Set(BUILDABLE.map(runnerTemplateName));
  let n = 0;
  for (const r of await store.prunable(keepMs, now, warm)) {
    try {
      if (!r.orgId && pinned.has(r.template)) continue;
      if (await store.templateUnused(r.template, r.id)) {
        const live = await backend.inUse(r.template, r.orgId);
        if (live > 0) continue;
        await backend.remove(r.template, r.orgId);
      }
      await store.markDeleted(r.id, now);
      n++;
    } catch (e) {
      // Refused (in use, building): the next pass tries again.
      warn('prune failed', { image: r.image, template: r.template, err: String(e).slice(0, 200) });
    }
  }
  return n;
}

/** The admin view: per image, the pinned recipe's name, what is promoted, what boots now, its recent versions; and pending requests. */
export async function imagesOverview() {
  const ready = await readyRunnerTemplates();
  const images = await Promise.all(BUILDABLE.map(async (image) => {
    const promoted = await store.promotedRow(image);
    return {
      image, pinned: runnerTemplateName(image), promoted: promoted?.template ?? null,
      boots: ready.get(image) ?? null, versions: await store.history(image, 20),
    };
  }));
  return { images, requests: await store.rebuildRequests(), keepDays: KEEP_MS / DAY, refreshDays: REFRESH_MS / DAY };
}

/** Mark builds that stopped moving (base images and warm templates) as interrupted. */
export async function interruptStale(now: number): Promise<number> {
  const rows = await store.interruptStale(STALE_MS, now);
  for (const r of rows) warn('build interrupted', { image: r.image, version: r.version, template: r.template });
  return rows.length;
}

/**
 * One pass of the leader's task: mark stale builds interrupted, prune, then
 * build every image a request names, one at a time. An interrupted build of a
 * requested image is retried; a failed one waits FAILED_RETRY_MS unless forced.
 */
export async function cycle(backend: ImageBackend, signal: AbortSignal, now = () => Date.now()): Promise<{ interrupted: number; pruned: number; results: RebuildResult[] }> {
  const interrupted = await interruptStale(now());
  const pruned = await prune(backend, KEEP_MS, now());
  const results: RebuildResult[] = [];
  const requests = await store.rebuildRequests();
  // A build a restart or a leader change cut short is asked for again (its
  // request was served when it started), forced: it was wanted, and a forced
  // build always ends the image's history on promoted or failed.
  for (const image of BUILDABLE) {
    if (requests.some((r) => r.image === image)) continue;
    const [last] = await store.history(image, 1);
    if (last?.status === 'interrupted') requests.push({ image, requestedAt: last.updatedAt, requestedBy: last.source === 'scheduled' ? 'schedule (retry)' : 'retry', force: true });
  }
  for (const req of requests) {
    if (signal.aborted) break;
    if (!req.image.startsWith('warm:')) {
      const why = unbuildable(req.image);
      if (why) { await store.clearRequest(req.image); results.push({ image: req.image, skipped: why }); continue; }
      const failed = await store.lastFailedAt(req.image);
      if (!req.force && failed !== null && now() - failed < FAILED_RETRY_MS) {
        await store.clearRequest(req.image);
        results.push({ image: req.image, skipped: 'the last build failed; retried later or when forced' });
        continue;
      }
      await store.clearRequest(req.image);
      try {
        results.push(await rebuildImage(backend, req.image, { source: req.requestedBy.startsWith('schedule') ? 'scheduled' : 'manual', force: req.force, signal, now }));
      } catch (e) {
        warn('rebuild failed', { image: req.image, err: String(e).slice(0, 300) });
        results.push({ image: req.image, skipped: `error: ${String((e as Error)?.message ?? e).slice(0, 200)}` });
      }
    }
  }
  return { interrupted, pruned, results };
}
