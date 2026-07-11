// EXPERIMENTAL on-demand app deployment — the blue-green rollout state machine.
//
// An App deploy composes Platinum's already-hardened primitives; it invents no
// new build/boot/expose/proxy mechanism:
//   build template (by source kind) → wait ready → boot a PERSISTENT VM
//   (auto_*=0, envVars=env → /etc/pt-env, expose port public) → wait running +
//   readyCmd HTTP 2xx → FLIP apps.current_* (one UPDATE) → retire the old VM.
// On health failure we leave current_* untouched, mark the new deployment
// failed, and tear down the new VM — the app NEVER goes down.
//
// Reuse: it drives the REAL /v1/templates + /v1/sandboxes handlers in-process
// (Hono loopback, no network, no HTTP loopback over the wire) so the whole
// scheduler/capacity/expose/billing/backup/failover surface is inherited with
// zero duplication and zero modification to those handlers.
//
// ISOLATED: nothing in the core imports this. Deleting the apps/ dir removes it.

import { Hono } from 'hono';
import { ulid } from 'ulid';
import { eq, and, desc, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { apps, appDeployments, gitConnections } from './schema';
import { templates, sandboxes } from '../db/schema';
import { decrypt } from '../secrets';
import { connectionToken } from './github';
import type { AuthCtx } from '../auth';
import type { AppSource, AppEnvValue } from './schema';

// Drive a mounted route in-process AS a given auth principal. Mirrors the
// authMiddleware contract (sets c.get('auth')) without going over the wire.
async function loopback(
  route: Hono<any>, auth: AuthCtx,
  method: string, path: string, body?: unknown,
): Promise<Response> {
  const app = new Hono();
  app.use('*', async (c, next) => { (c as any).set('auth', auth); await next(); });
  app.route('/', route);
  const init: RequestInit = { method };
  if (body !== undefined) { init.headers = { 'content-type': 'application/json' }; init.body = JSON.stringify(body); }
  return Promise.resolve(app.request(path, init));
}

// Decrypt an env snapshot to the plain KEY=VALUE map host-agent writes into
// /etc/pt-env. Secret values are AES-GCM at rest (reuse secrets.ts).
export function decryptEnv(env: Record<string, AppEnvValue> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    out[k] = 'secret' in v ? decrypt(v.secret) : v.value;
  }
  return out;
}

// Build a template for a source and wait until it's ready. Returns the
// template_id or throws with a readable message. `name` is the per-deploy
// template name (content of the deploy is what the template captures).
async function buildTemplate(
  auth: AuthCtx, name: string, source: AppSource, buildEnv: Record<string, string>, dplId?: string,
): Promise<string> {
  const { templatesRoute } = await import('../api/templates');
  let res: Response;
  if (source.kind === 'image') {
    if (!source.image) throw new Error('app has no deploy source — pass {source} on create or POST /deploy');
    res = await loopback(templatesRoute, auth, 'POST', '/from-image', { name, image: source.image });
  } else if (source.kind === 'source') {
    // Declarative build-args → from-spec-style env steps travel the BUILD
    // channel; the Dockerfile context build itself uses /from-build.
    res = await loopback(templatesRoute, auth, 'POST', '/from-build', {
      name, context_s3_key: source.context_s3_key, dockerfile: source.dockerfile ?? 'Dockerfile',
    });
  } else if (source.kind === 'git') {
    // Clone the repo on a build host → Dockerfile if present, else nixpacks
    // framework auto-detect → build. Same template output as the other kinds.
    // Resolve the clone token (only place it's ever plaintext): an inline
    // encrypted token, or a reusable connection (PAT decrypt / App mint). Passed
    // over the authenticated internal channel to the build host.
    let token = source.token_enc ? decrypt(source.token_enc) : undefined;
    if (!token && source.connection_id) {
      const [conn] = await db.select().from(gitConnections)
        .where(and(eq(gitConnections.id, source.connection_id), eq(gitConnections.orgId, auth.orgId), isNull(gitConnections.deletedAt))).limit(1);
      if (!conn) throw new Error(`git connection ${source.connection_id} not found`);
      token = await connectionToken(conn);
    }
    res = await loopback(templatesRoute, auth, 'POST', '/from-git', {
      name, repo: source.repo, ref: source.ref, subdir: source.subdir, dockerfile: source.dockerfile,
      dockerfile_inline: source.dockerfile_inline, token,
    });
  } else {
    throw new Error(`unsupported source kind: ${(source as any).kind}`);
  }
  const j: any = await res.json().catch(() => ({}));
  if (res.status >= 400) throw new Error(`build failed (${res.status}): ${j?.error ?? 'unknown'}`);
  const tplId = j.id as string;
  if (!tplId) throw new Error('build returned no template id');
  // Link the template to the deployment NOW (before the ready wait) so a FAILED
  // build's logs are viewable via GET /deployments/:d → templates.build_logs
  // (otherwise a build failure leaves templateId null and the log view is empty).
  if (dplId) await db.update(appDeployments).set({ templateId: tplId }).where(eq(appDeployments.id, dplId)).catch(() => {});
  // Poll to ready. A big from-source monorepo build is genuinely long: the
  // podman build (install + framework build) can run 10-15 min, THEN the rootfs
  // materialize + a multi-GB CAS upload (which gates the ready signal) adds
  // several more. suna cold measured ~16 min end-to-end, so a 15-min budget cut
  // it off ~50s before ready. 30 min gives real monorepo builds headroom; a
  // build still stuck past that is genuinely wedged.
  const ok = await waitTemplateReady(tplId, 30 * 60_000);
  if (!ok) {
    // Surface the real reason (clone/nixpacks/podman/rootfs output) in the
    // deployment error — otherwise the user just sees "did not reach ready".
    const [t] = await db.select({ logs: templates.buildLogs }).from(templates).where(eq(templates.id, tplId)).limit(1);
    const tail = String(t?.logs ?? '').replace(/\s+$/, '').slice(-600);
    throw new Error(`build failed${tail ? ' — ' + tail : ' (no build output captured)'}`);
  }
  return tplId;
}

async function waitTemplateReady(tplId: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await db.select({ state: templates.state }).from(templates).where(eq(templates.id, tplId)).limit(1);
    if (!row) return false;
    if (row.state === 'ready') return true;
    if (row.state === 'failed' || row.state === 'deprecated') return false;
    await Bun.sleep(1000);
  }
  return false;
}

// Boot a PERSISTENT app VM from a ready template with env + a public port, and
// wait until it's running and health-passing. Returns the sandbox id, or null
// (with the reason logged/returned) so the caller can retire it.
async function bootVm(
  auth: AuthCtx, app: typeof apps.$inferSelect, templateId: string, env: Record<string, string>,
): Promise<{ sbxId: string } | { error: string }> {
  const { sandboxesRoute } = await import('../api/sandboxes');
  const createBody: Record<string, unknown> = {
    template: templateId,
    type: 'persistent',              // never auto-stop
    auto_stop_minutes: 0,
    auto_archive_days: 0,
    auto_delete_days: 0,
    // PORT defaulted to the exposed port so framework apps (Next/Node/etc.) that
    // bind $PORT land where we health-check + proxy. A user-set PORT still wins.
    envVars: { PORT: String(app.port), ...env },   // → /etc/pt-env in the guest
    expose: [{ port: app.port, public: true }],
    skipWarmPool: true,              // an app image isn't a warm-pool template
  };
  if (app.cpu) createBody.cpu = app.cpu;
  if (app.ramMb) createBody.ram_mb = app.ramMb;
  if (app.diskGb) createBody.disk_gb = app.diskGb;
  if (app.region) createBody.region = app.region;
  const res = await loopback(sandboxesRoute, auth, 'POST', '/?wait_for_state=running&wait_timeout_ms=60000', createBody);
  const j: any = await res.json().catch(() => ({}));
  if (res.status >= 400) return { error: `boot failed (${res.status}): ${j?.error ?? 'unknown'}` };
  const sbxId = j.id as string;
  if (!sbxId) return { error: 'boot returned no sandbox id' };
  // Confirm running. The create's own wait is capped at 60s server-side, but a
  // large app rootfs (suna ~11.5 GB) can take ~70s+ just to MATERIALIZE from CAS
  // chunks before the guest is even up (measured materialize=68s → startVM=71s).
  // So keep polling for `running` past that cap; only retire if it's genuinely
  // not up after a generous deadline. Small apps still promote the instant they
  // report running — this only adds patience for big images.
  let state: string | undefined;
  const runDeadline = Date.now() + 240_000;
  while (Date.now() < runDeadline) {
    const [row] = await db.select({ state: sandboxes.state }).from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1);
    state = row?.state;
    if (state === 'running' || state === 'failed' || state === 'error' || state === 'stopped') break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  if (state !== 'running') { await retireVm(auth, sbxId); return { error: `sandbox ${sbxId} not running (state=${state})` }; }
  // Health gate: poll the app's health path through the in-guest exec until 2xx.
  // 120s: heavy first-boot apps (grafana runs DB migrations, gitea generates
  // its config, nextcloud unpacks) need well over a minute to first-serve.
  const healthy = await waitHealthy(sbxId, app.port, app.healthPath, 120_000);
  // Retire the VM we booted but never promoted — else a health-flapping deploy
  // piles up orphan persistent VMs (auto_stop=0, they never self-reap).
  if (!healthy) { await retireVm(auth, sbxId); return { error: `health check ${app.healthPath}:${app.port} never returned 2xx` }; }
  return { sbxId };
}

// Poll the app's health endpoint from INSIDE the guest over exec until it
// returns a 2xx, or the deadline elapses. In-guest avoids depending on the
// proxy route being wired before the flip.
//
// Probe portably: minimal images ship EITHER curl OR wget (alpine httpd,
// busybox → wget only; debian-slim → curl only), and some ship neither. Try
// curl, then wget, then a raw /dev/tcp GET as a last resort — print just the
// numeric HTTP status so the caller's 2xx check is agnostic to which tool ran.
// Before this, waitHealthy hard-coded curl and every wget-only image (e.g.
// httpd:alpine, which serves 200 fine) failed health → the rollout aborted a
// perfectly healthy app.
async function waitHealthy(sbxId: string, port: number, path: string, timeoutMs: number): Promise<boolean> {
  const { execInvm } = await import('../invmAgent');
  const p = path.startsWith('/') ? path : '/' + path;
  const url = `http://127.0.0.1:${port}${p}`;
  const probe =
    // The exec env has only a minimal PATH, so a binary the image installed under
    // /usr/local/bin (node!) isn't found by `command -v`. Prepend the image's own
    // PATH (baked to /etc/pt-image-env by template-from-docker.sh) so curl/wget/
    // node resolve exactly as they do for the app itself.
    `_ip=$(sed -n 's/^PATH=//p' /etc/pt-image-env 2>/dev/null); [ -n "$_ip" ] && export PATH="$_ip:$PATH"; ` +
    `if command -v curl >/dev/null 2>&1; then ` +
    // -L: follow redirects so an app that 302s to /login or /setup still reports
    // the final 2xx (common: grafana, wordpress, nextcloud, gitea).
    `curl -sL --max-redirs 5 -o /dev/null -w '%{http_code}' --max-time 6 ${url} 2>/dev/null; ` +
    `elif command -v wget >/dev/null 2>&1; then ` +
    // busybox wget: -S writes the status line to stderr; grab the code.
    `wget -T 5 -S -q -O /dev/null ${url} 2>&1 | awk '/HTTP\\//{c=$2} END{print c}'; ` +
    `elif command -v node >/dev/null 2>&1; then ` +
    // node images (next/express/etc.) ship no curl/wget but always have node —
    // and dash has no /dev/tcp, so this is the real fallback for them. fetch
    // follows redirects by default → the final 2xx.
    `node -e "fetch('${url}').then(r=>console.log(r.status)).catch(()=>console.log(0))" 2>/dev/null; ` +
    `else ` +
    // last resort: raw HTTP/1.0 GET over bash /dev/tcp, echo the status code.
    `exec 3<>/dev/tcp/127.0.0.1/${port} 2>/dev/null && ` +
    `printf 'GET ${p} HTTP/1.0\\r\\nHost: 127.0.0.1\\r\\n\\r\\n' >&3 && ` +
    `head -1 <&3 | awk '{print $2}'; fi`;
  const cmd = ['sh', '-c', `${probe} 2>/dev/null || true`];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await execInvm(sbxId, cmd, 8000);
      const code = parseInt(String((r as any)?.stdout ?? '').trim());
      // Any 2xx–4xx means an HTTP server is UP and answering — that's what the
      // deploy gate needs. Accept redirects (302 → /login for grafana, gitea)
      // and auth challenges (401/403), which busybox wget won't follow. Only a
      // dead port (no code) or a 5xx keeps us waiting until the app is ready.
      if (code >= 200 && code < 500) return true;
    } catch { /* guest not answering yet */ }
    await Bun.sleep(1500);
  }
  return false;
}

// Retire a VM (delete the sandbox). Best-effort — a leaked VM is auto-reaped by
// the reconciler; we never fail a rollout on retirement.
async function retireVm(auth: AuthCtx, sbxId: string | null | undefined): Promise<void> {
  if (!sbxId) return;
  try {
    const { sandboxesRoute } = await import('../api/sandboxes');
    await loopback(sandboxesRoute, auth, 'DELETE', `/${sbxId}`);
  } catch (e: any) {
    console.warn(`[apps] retireVm ${sbxId} failed: ${e?.message ?? e}`);
  }
}

// Best-effort delete of a template we built THIS deploy attempt but never
// promoted (boot/health failed). Without it every failed deploy leaks a
// multi-GB rootfs. Only ever called with a freshly-built id (never a reused
// rollback template, which stays a valid rollback target). The template has no
// running VM on a failed boot, so DELETE won't 409 on in-use.
async function retireTemplate(auth: AuthCtx, tplId: string | null | undefined): Promise<void> {
  if (!tplId) return;
  try {
    const { templatesRoute } = await import('../api/templates');
    await loopback(templatesRoute, auth, 'DELETE', `/${tplId}`);
  } catch (e: any) {
    console.warn(`[apps] retireTemplate ${tplId} failed: ${e?.message ?? e}`);
  }
}

// The rollout. Creates a new deployment row, builds (unless reusing a prior
// template_id for rollback), boots + health-gates, flips, retires the old VM.
// Returns the final deployment row. NEVER touches current_* on failure.
export async function deploy(
  auth: AuthCtx, appId: string,
  opts: { source?: AppSource; reuseDeploymentId?: string } = {},
): Promise<typeof appDeployments.$inferSelect> {
  const [app] = await db.select().from(apps).where(eq(apps.id, appId)).limit(1);
  if (!app) throw new Error('app not found');

  // Rollback path: reuse a prior healthy deployment's retained template + env.
  let reuseTpl: string | undefined;
  let source: AppSource = opts.source ?? app.source;
  let envSnapshot: Record<string, AppEnvValue> = app.runtimeEnv;
  if (opts.reuseDeploymentId) {
    const [prior] = await db.select().from(appDeployments)
      .where(and(eq(appDeployments.id, opts.reuseDeploymentId), eq(appDeployments.appId, appId))).limit(1);
    if (!prior || !prior.templateId) throw new Error('cannot roll back to a deployment with no built template');
    reuseTpl = prior.templateId;
    source = prior.source;
    envSnapshot = (prior.envSnapshot ?? app.runtimeEnv) as Record<string, AppEnvValue>;
  }

  // Next seq = max+1.
  const [last] = await db.select({ seq: appDeployments.seq }).from(appDeployments)
    .where(eq(appDeployments.appId, appId)).orderBy(desc(appDeployments.seq)).limit(1);
  const seq = (last?.seq ?? 0) + 1;
  const dplId = `dpl_${ulid()}`;
  await db.insert(appDeployments).values({
    id: dplId, appId, orgId: app.orgId, seq, source,
    templateId: reuseTpl ?? null, sandboxId: null, envSnapshot,
    status: 'building', createdBy: auth.userId ?? null,
  });
  await db.update(apps).set({ state: 'deploying', updatedAt: new Date() }).where(eq(apps.id, appId));

  const finish = async (patch: Partial<typeof appDeployments.$inferInsert>) => {
    await db.update(appDeployments).set(patch as any).where(eq(appDeployments.id, dplId));
    const [row] = await db.select().from(appDeployments).where(eq(appDeployments.id, dplId)).limit(1);
    return row!;
  };

  let builtTpl: string | undefined;   // template built THIS attempt — retire it if we fail before promoting
  try {
    // 1) Build (or reuse for rollback). The name embeds the app's globally-unique
    //    id (not just its slug) + seq, so a delete+recreate of the same slug —
    //    or two apps sharing a slug — never collide on the global template-name
    //    unique index. seq distinguishes redeploys within one app.
    const tplId = reuseTpl ?? (builtTpl = await buildTemplate(
      auth, `app-${app.slug}-${app.id.slice(-10)}-${seq}`.toLowerCase(), source, app.buildEnv, dplId));
    await db.update(appDeployments).set({ templateId: tplId, status: 'booting' }).where(eq(appDeployments.id, dplId));

    // 2) Boot the new (blue) VM + health-gate it. Old VM still serves.
    const env = decryptEnv(envSnapshot);
    const boot = await bootVm(auth, app, tplId, env);
    if ('error' in boot) {
      // App never went down — leave current_* untouched, mark this failed.
      await retireTemplate(auth, builtTpl);   // don't leak the rootfs we just built
      await db.update(apps).set({ state: app.currentSandboxId ? 'running' : 'failed', updatedAt: new Date() }).where(eq(apps.id, appId));
      return finish({ status: 'failed', errorMessage: boot.error });
    }

    // 3) FLIP — one UPDATE repoints the stable URL to the new VM.
    const oldSandboxId = app.currentSandboxId;
    const oldDeploymentId = app.currentDeploymentId;
    await db.update(apps).set({
      currentDeploymentId: dplId, currentSandboxId: boot.sbxId,
      state: 'running', updatedAt: new Date(),
    }).where(eq(apps.id, appId));
    await db.update(appDeployments).set({ sandboxId: boot.sbxId, status: 'live' }).where(eq(appDeployments.id, dplId));

    // 4) Retire the old VM + mark its deployment superseded (best-effort).
    if (oldDeploymentId) await db.update(appDeployments).set({ status: 'superseded' }).where(eq(appDeployments.id, oldDeploymentId));
    await retireVm(auth, oldSandboxId);

    const [row] = await db.select().from(appDeployments).where(eq(appDeployments.id, dplId)).limit(1);
    return row!;
  } catch (e: any) {
    await retireTemplate(auth, builtTpl);   // don't leak the rootfs we just built
    await db.update(apps).set({ state: app.currentSandboxId ? 'running' : 'failed', updatedAt: new Date() }).where(eq(apps.id, appId));
    return finish({ status: 'failed', errorMessage: String(e?.message ?? e).slice(0, 500) });
  }
}
