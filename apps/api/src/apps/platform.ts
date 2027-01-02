// What a deploy asks of the rest of Platinum, and nothing else does: build a
// template, run a VM, reach the app in it. Each call drives the same
// /v1/templates and /v1/sandboxes handlers a user calls (apps/loopback.ts), so
// scheduling, quota, billing, backup and audit are theirs.
//
// Every call is safe to repeat. A control plane can die between making a thing
// and writing down its id, so each is made under a name the release already has
// (the template's name, the create's Idempotency-Key) and found again by it.
import { createHmac } from 'node:crypto';
import { and, desc, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { namedImage } from '../imageRef';
import { tokenOf } from '../buildToken';
import { BUILD_GATED_OPS_LITERAL_SQL, BUILD_SECRET_PAYLOAD_FIELDS } from '../buildOps';
import { buildLogsForCompletion } from '../buildRetry';
import { wakeHost } from '../commandWake';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { canonicalJson } from '../idempotency';
import { resolveAppsRootSecret } from '../bootSecrets';
import type { RecordOwner } from '../api/sandboxes';
import type { AppBuild } from '../api/templates';
import { db } from '../db/client';
import { inGlobalHalf } from '../db/global';
import { appCronRuns, appDeployments, appVms, gitConnections, isSite } from './schema';
import { hostCommands, sandboxIdempotencyKeys, sandboxes, templates } from '../db/schema';
import type { AuthCtx } from '../auth';
import { agentInfo, isUnknownOpError, pingInvm, procList, procLogs, procStart } from '../invmAgent';
import { AppLogUnreadable, readAppLog } from './appLog';
import { LAST_START_KEY } from '../startRestore';
import { ASK, programEnded } from './askToEnd';
import { readListening } from './listening';
import { probeAppVm, type AppProbe } from '../sandboxProxy';
import type { KeepApart } from '../scheduler';
import { GitHubError } from '../github/client';
import { decrypt } from '../secrets';
import { APP_CRON_KEY, chargedTo } from './charges';
import { heldAs } from './deploys';
import { decryptEnv, secretNames } from './env';
import { GitHubWait, connectionToken, repoToken, type AppRepo } from './github';
import { LOGIN_HINT, loginGone, loginOf } from './imageLogin';
import { askInside, type Health, type Inside } from './health';
import { releaseCmdMs } from './limits';
import { loopback, refusalText, type LoopbackResult } from './loopback';
import { NOT_SHOWN, maskedLog, type Tx } from './log';
import { lastLines } from './logFeed';
import { procEnd } from './procEnd';
import { redactError } from './redact';
import { releaseArgv } from './releaseCmd';
import { sizeHint, smallest, tooSmall, vmSize } from './size';
import { ptAppCmd } from './startCmd';
import type { AppRow, CronRunRow, DeploymentRow } from './state';
import { portVars } from './ports';
import { traceVars } from './traceVars';
import { firstVmId, type VmRow } from './vms';
import type { DeployErrorCode, ReleaseConfig } from './schema';
import { sandboxVolumes, volumeScopeNeeded } from './volumes';

/**
 * The principal a release acts as: its org, never an operator, whoever queued
 * it. It holds only what the routes below are graded on: templates:write and
 * sandboxes:write, and the volumes scope its own mounts need (the caller who
 * queued it was asked for that one, apps/volumes.ts).
 */
export const releaseAuth = (d: Pick<DeploymentRow, 'orgId' | 'createdBy' | 'config'>, cfg: Pick<ReleaseConfig, 'volumes'> | null = d.config): AuthCtx => {
  const vol = volumeScopeNeeded(cfg?.volumes);
  return { orgId: d.orgId, role: 'org', apiKeyId: null, userId: d.createdBy ?? undefined, orgRole: 'owner', scopes: ['templates:write', 'sandboxes:write', ...(vol ? [vol] : [])] };
};

/** Refused for good: the deploy fails with this. */
export class Refused extends Error {
  constructor(public code: DeployErrorCode, message: string, public hint: string | null = null) { super(message); }
}
/** The VM was given up while it was being made, or another worker made it: this one made none. */
export class VmNotWanted extends Error { constructor() { super('the VM is not wanted any more'); } }
/** Not now: ask again after this long. */
export class NotYet extends Error {
  constructor(message: string, public retryMs: number) { super(message); }
}

/**
 * The name of a release's template: at most 64 characters whatever the slug
 * (the templates API's cap). The slug is there to be read; the app id's random
 * tail and the release number make it unique. The whole slug used to be in it,
 * so a slug of 48 or more characters was accepted and then could never deploy.
 */
export function releaseTemplateName(app: { id: string; slug: string }, seq: number): string {
  return `app-${app.slug.slice(0, 32)}-${app.id.slice(-10)}-${seq}`.toLowerCase();
}
/**
 * Changes whenever a build variable does, and tells nothing about it: it ends up
 * in the image's history, where a plain hash of a short secret could be guessed.
 */
export const buildEnvKey = (env: Record<string, string>): string =>
  createHmac('sha256', resolveAppsRootSecret()).update('app-build-env:' + canonicalJson(env)).digest('hex').slice(0, 32);

const createKey = (d: Pick<DeploymentRow, 'id'>) => `app-release-${d.id}`;
/** A release's first VM is made under the name a control plane from before app_vms gives it, so the two make one. */
const vmKey = (d: Pick<DeploymentRow, 'id'>, v: Pick<VmRow, 'id'>) => (v.id === firstVmId(d) ? createKey(d) : `app-vm-${v.id}`);
const releaseVmKey = (d: Pick<DeploymentRow, 'id'>) => `app-release-cmd-${d.id}`;
/**
 * The release VM's hard lifetime: past a boot (TUNING.bootMaxMs, 10 minutes)
 * and the command, with some to spare, so it never cuts either short.
 * The worker deletes the VM itself; this only bounds one a bug left behind.
 */
export const releaseVmTtlS = (cfg: ReleaseConfig): number => 15 * 60 + releaseCmdMs(cfg) / 1000;

/**
 * What a volume is refused with while it is not free yet, each only when it says when to ask again (retry_after):
 * its last holder was deleted and is still closing or saving it, a merge is landing, its image was just replaced.
 * The same code without one is for good: volume_in_use by a sandbox that lives.
 */
const VOLUME_NOT_YET = new Set(['volume_in_use', 'volume_flushing', 'volume_busy', 'base_changed']);

/** What a refused call means: wait and repeat (NotYet), or it is refused for good, and a deploy fails as `code`. */
export function refusalOf(r: LoopbackResult, code: 'build_failed' | 'release_failed' | 'boot_failed'): NotYet | Refused {
  const why = refusalText(r);
  const body = r.body?.code as string | undefined;
  if (body === 'insufficient_credits') return new Refused('quota', why, 'Add credits under Billing, then deploy again.');
  if (body?.includes('quota') || body?.includes('limit_exceeded') || body === 'pool_exceeded') return new Refused('quota', why, 'Free some of the organization\'s quota or raise its limit, then deploy again.');
  // Paced, no capacity right now, the database or a host away, a volume on its way out: nothing is wrong with the app.
  const volumeFreeInS = r.status === 409 && VOLUME_NOT_YET.has(body ?? '') && r.body.retry_after > 0 ? Number(r.body.retry_after) : null;
  if (r.status === 429 || r.status >= 500 || volumeFreeInS) return new NotYet(why, Math.min((r.retryAfterS ?? volumeFreeInS ?? 5) * 1000, 60_000));
  return new Refused(code, why, sizeHint(r.body));
}

const onGitHub = (repo: string): boolean => { try { return new URL(repo).origin === 'https://github.com'; } catch { return false; } };

/** What a repository is read with: the token of a private one, and the installation that gave it, when the GitHub App did. */
export type SourceAccess = { token?: string; installationId?: number };
/** `only`: of all that the connection was given, this one repository, to be read. */
export async function sourceAccess(orgId: string, source: AppRow['source'], only?: AppRepo): Promise<SourceAccess> {
  if (source.kind !== 'git') return {};
  if (source.token_enc) return { token: decrypt(source.token_enc) };
  if (!source.connection_id) return {};
  // The address is whatever a member types; the token opens every repository the connection was given.
  if (!onGitHub(source.repo)) throw new Refused('build_failed', 'a GitHub connection only reads repositories at https://github.com', 'For another git host, send an access token as source.token.');
  const [conn] = await db.select().from(gitConnections)
    .where(and(eq(gitConnections.id, source.connection_id), eq(gitConnections.orgId, orgId), isNull(gitConnections.deletedAt))).limit(1);
  if (!conn) throw new Refused('build_failed', 'the GitHub connection this app uses was removed', 'Choose a connection under Settings, then deploy again.');
  try { return { token: only ? await repoToken(only, 'clone') : await connectionToken(conn), installationId: conn.installationId ?? undefined }; }
  catch (e) {
    if (e instanceof GitHubWait) throw new NotYet(e.message, Math.min(Math.max(1_000, e.until - Date.now()), 60_000));
    // Its installation ended on GitHub's side: asking again does not bring it back.
    if (e instanceof GitHubError && (e.status === 404 || (e.status === 403 && /suspended/i.test(e.message)))) {
      throw new Refused('build_failed', 'GitHub no longer accepts this connection: the app was uninstalled or suspended there', 'Connect GitHub again, choose the new connection under Settings, then deploy again.');
    }
    throw e;
  }
}

/** What a release's VM is created with: the POST /v1/sandboxes body. */
export function vmCreateBody(app: Pick<AppRow, 'id' | 'slug'>, d: Pick<DeploymentRow, 'templateId' | 'envSnapshot'>, cfg: ReleaseConfig): Record<string, unknown> {
  const mounts = Object.keys(cfg.volumes ?? {});
  return {
    template: d.templateId,
    // Born always on, whatever the app's sleep policy: its health check is
    // not activity, and a VM that slept before passing it would fail the
    // deploy. apps/monitor.ts gives the live VM its policy (syncSleepPolicy).
    type: 'persistent', auto_stop_minutes: 0, auto_archive_days: 0, auto_delete_days: 0, auto_resume: false,
    metadata: { persistent: true, app_id: app.id },
    // A framework that binds $PORT listens where it is checked and served. The user's own PORT wins, and PT_APP_URL.
    // The port is not exposed: the app's route names it (sandboxProxy.ts appRouteOf),
    // and an exposed one would open the VM's preview URL past the app's access rule.
    // Last, so that no variable of the app's replaces them: its start command, and what its image waits for before
    // it starts the app (hosts/invm-agent volwait.go). The host mounts them just as the image starts.
    envVars: {
      PORT: String(cfg.port),
      // Where it answers, and its other port with it: an app without an address has neither. The user's own win.
      ...(cfg.app_url ? { PT_APP_URL: cfg.app_url, ...portVars({ slug: app.slug, ports: cfg.ports ?? null }) } : {}),
      ...decryptEnv(d.envSnapshot),
      ...(cfg.start_cmd?.length ? { PT_APP_CMD: ptAppCmd(cfg.start_cmd) } : {}),
      ...(mounts.length ? { PT_APP_AFTER: JSON.stringify(mounts) } : {}),
    },
    skipWarmPool: true,
    ...vmSize(cfg),
    ...(cfg.region ? { region: cfg.region } : {}),
    ...(cfg.volumes && mounts.length ? { volumes: sandboxVolumes(cfg.volumes) } : {}),
  };
}
/**
 * The VM a release's command runs in: the release's own, mounts and all, or the
 * command would find an empty folder where the app has its files, and could
 * succeed on it. Except that it does not start the app, and does not last.
 */
export function releaseVmCreateBody(...[app, d, cfg]: Parameters<typeof vmCreateBody>): Record<string, unknown> {
  const own = vmCreateBody(app, d, cfg);
  return {
    ...own,
    ttl_seconds: releaseVmTtlS(cfg),
    metadata: { app_id: app.id, app_release_cmd: true },
    // PT_APP_CMD is what /sbin/pt-app starts in place of the image's own command: the app
    // must not run beside its migration. Last, so the app's environment cannot set it.
    envVars: { ...own.envVars as Record<string, string>, PT_APP_CMD: 'true' },
  };
}

/**
 * The VM of a cron job's run: as a release command's, of the live release. It lives past a boot
 * (apps/cron.ts CRON.bootMaxMs, 10 minutes) and the job's own time limit; the runner deletes it itself.
 */
export function cronVmCreateBody(app: Pick<AppRow, 'id' | 'slug'>, d: DeploymentRow, cfg: ReleaseConfig, run: Pick<CronRunRow, 'cronId' | 'timeoutS'>): Record<string, unknown> {
  return { ...releaseVmCreateBody(app, d, cfg), ttl_seconds: run.timeoutS + 15 * 60, metadata: { app_id: app.id, app_cron: run.cronId } };
}

/** The body of a VM that serves, told where its traces go. A release command's VM is not: it has no row, so no key. */
const withTraceVars = (body: Record<string, unknown>, cfg: ReleaseConfig, vmId: string): Record<string, unknown> =>
  (cfg.traces_to ? { ...body, envVars: { ...traceVars(cfg.traces_to, vmId), ...body.envVars as Record<string, string> } } : body);

/** The release this VM is of: its command's or its first, which it names itself, or any that a row of app_vms or a cron job's run gives it. */
const vmOfRelease = (sandboxId: string): SQL =>
  sql`(${appDeployments.sandboxId} = ${sandboxId} OR ${appDeployments.releaseSandboxId} = ${sandboxId} OR ${appDeployments.id} = (SELECT v.deployment_id FROM app_vms v WHERE v.sandbox_id = ${sandboxId})
    OR ${appDeployments.id} = (SELECT r.deployment_id FROM app_cron_runs r WHERE r.sandbox_id = ${sandboxId} LIMIT 1))`;

/**
 * The app whose release made this sandbox, or null. Asked of its deployments
 * and their rows in app_vms, which only a deploy writes, and which name a VM, a
 * release command's too, from the moment it exists (makeVm). A sandbox of no app's template costs the one lookup.
 */
export async function appOfVm(s: { id: string; orgId: string; templateId: string | null }): Promise<string | null> {
  if (!s.templateId) return null;
  const [d] = await db.select({ appId: appDeployments.appId }).from(templates)
    .innerJoin(appDeployments, and(eq(appDeployments.appId, templates.appId), eq(appDeployments.orgId, s.orgId)))
    .where(and(eq(templates.id, s.templateId), vmOfRelease(s.id))).limit(1);
  return d?.appId ?? null;
}

/**
 * Make a VM of this release, or find the one made under `key`. Returns its sandbox.
 * `record` writes down whose it is as the VM is made, under the release's row
 * lock: a control plane that dies right after leaves nothing only it knew of,
 * and one that comes late makes nothing: to a release it no longer holds, or
 * that has ended or been given back, or where `record` says the VM is not wanted.
 */
const makeVm = (app: AppRow, d: DeploymentRow, cfg: ReleaseConfig, vm: NewVm): Promise<string> =>
  bootVm(app, releaseAuth(d, cfg), { ...vm, record: async (tx, sandboxId) => {
    const [held] = await tx.select({ id: appDeployments.id }).from(appDeployments).where(heldAs(d)).for('update');
    return !!held && vm.record(tx, sandboxId);
  } });

/**
 * `cron`: it is for a run of this job. The run's row refuses a second one by itself (`record`) and is its history: so no row
 * is kept for the key, which nothing deletes for a day, and none is written to the audit log (charges.ts unaudited).
 */
type NewVm = { key: string; cron?: string; body: Record<string, unknown>; refusedAs: 'boot_failed' | 'release_failed'; keepApart?: KeepApart; record: RecordOwner };
/** Make a VM of the app, or find the one made under `key`. Nothing is made where `record`, in the transaction that makes it, says no. */
async function bootVm(app: AppRow, auth: AuthCtx, vm: NewVm): Promise<string> {
  const { sandboxesRoute } = await import('../api/sandboxes');
  const r = await loopback(sandboxesRoute, auth, 'POST', '/', {
    auditedBySender: !!vm.cron,
    headers: vm.cron ? {} : { 'idempotency-key': vm.key },
    body: vm.body,
    vars: {
      // Its writable mounts are only of shared volumes, for as long as the VM exists:
      // the app's other VMs, and the live release's, can hold them too.
      sharedWrites: true,
      // Whose VM it is, for its charges. Not in the body: there it would be one caller's word.
      appMarks: { ...chargedTo(app), ...(vm.cron ? { [APP_CRON_KEY]: vm.cron } : {}) },
      // It is asked for until there is room: one row for the whole wait, or they push the organization's own out of its audit log.
      noRoomAuditId: `aud_${vm.key}`,
      keepApart: vm.keepApart,
      recordOwner: vm.record,
    },
  });
  if (r.body?.code === 'owner_gone') throw new VmNotWanted();
  if (r.status >= 400) throw refusalOf(r, vm.refusedAs);
  return r.body.id as string;
}

export type BuildState = { state: 'building' | 'ready' | 'failed' | 'gone'; logs: string };
/** autoStopMinutes and autoResume: as they are set on the VM now. `hostLost`: the platform has given its host up (reconciler.ts). */
/** `started`: when it last started, in ms; `upS`: seconds since. `askedMs`: how long ago its program was asked to end (askToEnd); since then what runs there is no longer the app. */
export type VmState = { state: string; error: string | null; autoStopMinutes?: number | null; autoResume?: boolean; hostLost?: boolean; started?: number | null; upS?: number; askedMs?: number };

/** On the row of an app's VM, in its metadata: when its program was asked to end, in ms. */
export const ASKED_KEY = 'app_asked';
const nowMs = sql<string>`floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint`;

/** An app's VM falls asleep after `minutes` idle (0 = never). Who wakes it is the app's to say, never auto_resume (apps/sleep.ts). */
export const sleepPolicy = (minutes: number) => ({ auto_stop_minutes: minutes, auto_resume: false });

/** The one run of a release command: since when, and its name in the VM once it has one, which `started` is told of. */
export type ReleaseRun = {
  /** What it is started under, so that it can be found in its VM by who has no `process`. */
  name: string;
  sentAt: Date;
  /** Its name in the VM, once that is written down. */
  process: string | null;
  /** Sent before, by a process that is gone: it is never sent again, only looked for. */
  before: boolean;
  started(process: string): Promise<void>;
};
export type ReleaseCmdEnd = { exitCode: number | null; stdout: string; stderr: string; error: string | null };
/** How often a command is asked for once it has run for some seconds, and how long after its time a VM may take to say that it stopped it. */
export const CMD = { everyMs: 1_000, graceMs: 60_000, /** A command that was sent can still be on its way to its VM for this long (invmAgent.ts PROC_RPC_TIMEOUT_MS, and a little more). */ arrivesMs: 20_000 };

export const platform = {
  /** Start this release's build, or find the one already started. Returns its template. */
  async startBuild(app: AppRow, d: DeploymentRow, cfg: ReleaseConfig): Promise<string> {
    // Built without its folder's name it would come back as an image, and the app get a VM.
    if (d.source.kind === 'git' && isSite(d.source)) throw new Refused('build_failed', 'a static site cannot be built from a repository here yet', 'Deploy again later.');
    // Said before the build, not after it: the VM would be refused.
    const small = tooSmall(vmSize(cfg));
    if (small) throw new Refused('build_failed', small.error, sizeHint(small));
    const { templatesRoute } = await import('../api/templates');
    const name = releaseTemplateName(app, d.seq);
    const region = cfg.region ?? undefined;
    const src = d.source;
    const env = decryptEnv(d.buildEnv);
    const appBuild: AppBuild = { appId: app.id, commit: d.commit?.sha ?? null, env, envKey: buildEnvKey(env), secrets: secretNames(d.buildEnv),
      railpack: (src.kind === 'git' || src.kind === 'source') && !src.dockerfile,
      ...(src.kind === 'image' && src.username !== undefined ? { ownStore: true, login: true } : {}) };
    // A template's default size is also the least a VM of it may have. Its own is 512 MB, which
    // a smaller app was refused for; the app's size is the VM's to say (vmCreateBody).
    const min = smallest();
    const size = { default_cpu: min.cpu, default_ram_mb: min.ram_mb, default_disk_gb: min.disk_gb };
    const send = (path: string, body: Record<string, unknown>) =>
      loopback(templatesRoute, releaseAuth(d), 'POST', path, { body: { name, region, ...size, ...body }, vars: { appBuild } });
    let r: LoopbackResult;
    if (src.kind === 'image') {
      if (!src.image) throw new Refused('build_failed', 'the app has nothing to deploy', 'Choose an image or a repository under Settings.');
      // With a login the one name the host compares it by. Told now when there is none: the host would only ask in vain.
      const named = appBuild.login ? namedImage(src.image) : null;
      if (appBuild.login && !named) throw new Refused('build_failed', `${src.image} does not say for certain which repository it is in, so no login is sent for it`, 'Write the image out as registry/name:tag.');
      if (named && !loginOf(app.source, named.image)) throw new Refused('build_failed', loginGone(named.repository), LOGIN_HINT);
      r = await send('/from-image', { image: named?.image ?? src.image });
    } else if (src.kind === 'source') {
      r = await send('/from-build', { context_s3_key: src.context_s3_key, dockerfile: src.dockerfile ?? 'Dockerfile' });
    } else if (src.kind === 'static') {
      throw new Refused('internal', 'a static release has no build'); // apps/worker.ts unpacks it
    } else {
      // A preview builds what anybody who can push a branch wrote: its token opens the repository of that branch, no other.
      const only = app.previewOf ? d.commit?.repo : undefined;
      if (app.previewOf && !only) throw new Refused('internal', "a preview's release has to say which repository it is of");
      const { token } = await sourceAccess(d.orgId, src, only);
      // The branch is for a host agent that does not read `commit` yet. A commit named
      // as the ref is not one: such a host would look for a branch of that name.
      const ref = d.commit && src.ref === d.commit.sha ? undefined : src.ref;
      // Named even when the app names none: a host without Railpack then builds the one that is
      // there or refuses (NO_DOCKERFILE in worker.ts), and never plans the build with nixpacks.
      r = await send('/from-git', { repo: src.repo, ref, subdir: src.subdir, dockerfile: src.dockerfile ?? 'Dockerfile', token });
    }
    if (r.status >= 400) throw refusalOf(r, 'build_failed');
    return r.body.id as string;
  },

  /**
   * The repository tokens a build was given, from the command that carries them
   * to its host: a connection's may have changed since. null when one no longer
   * says (forgetBuildSecrets, or the reconciler for a host that was lost), also
   * if no host seems to have taken it: a requeue clears that.
   */
  async buildTokens(templateId: string): Promise<string[] | null> {
    const rows = await db.execute(sql`
      SELECT jsonb_build_object('token', payload->'token', 'tokenSealed', payload->'tokenSealed', 'tokenGiven', payload->'tokenGiven') AS given, payload ? 'token' AS known FROM host_commands
       WHERE op IN ${BUILD_GATED_OPS_LITERAL_SQL} AND payload->>'templateId' = ${templateId}`) as any[];
    const tokens = rows.map((r) => (r.known ? tokenOf(r.given) : null));
    return tokens.length && !tokens.includes(null) ? tokens.filter((t): t is string => !!t) : null;
  },

  /** Stop a build that still runs. After this its output no longer grows. */
  async stopBuild(d: DeploymentRow, templateId: string): Promise<void> {
    const { templatesRoute, endBuildCommands } = await import('../api/templates');
    if ((await platform.buildState(templateId)).state === 'building') {
      const r = await loopback(templatesRoute, releaseAuth(d), 'POST', `/${templateId}/cancel`);
      if (r.status >= 400 && r.status !== 404) throw new Error(`template ${templateId}: ${refusalText(r)}`);
    }
    // One that was queued on another host just as the template was failed: no
    // cancel reaches it any more. Ended here, whether or not a host ever answers.
    const [t] = await db.select({ id: templates.id, hostId: templates.hostId, orgId: templates.orgId, createdBy: templates.createdBy })
      .from(templates).where(eq(templates.id, templateId)).limit(1);
    if (t) await endBuildCommands(t);
  },

  /**
   * An ended build's command keeps what it was sent, and it and the template
   * what the build said; the secrets go from all of it (`secrets` as in
   * followBuildLog: null leaves a line that says nothing is shown). The template
   * can be in another database, where it is masked first and for itself: if the
   * rest is then not written, the release is closed again, which changes nothing
   * in what is masked. NotYet while a command is not ended: it would say more.
   */
  async forgetBuildSecrets(templateId: string, secrets: string[] | null, tx: Tx): Promise<void> {
    const shown = (said: string | null, mask = redactError) => said && (secrets ? mask(said, secrets) : NOT_SHOWN.trim());
    // Waits for one that is being ended right now.
    const said = await tx.execute(sql`
      SELECT id, finished_at IS NOT NULL AS ended, error_message AS why, result->>'buildLogs' AS logs, payload#>>'{retryMovedFrom,err}' AS moved FROM host_commands
       WHERE op IN ${BUILD_GATED_OPS_LITERAL_SQL} AND payload->>'templateId' = ${templateId} FOR UPDATE`) as any[];
    if (said.some((c) => !c.ended)) throw new NotYet(`template ${templateId}: its build is still being stopped`, 1000);
    await inGlobalHalf(tx, async (g) => {
      const [t] = await g.select({ logs: templates.buildLogs }).from(templates).where(eq(templates.id, templateId)).for('update');
      if (t?.logs) await g.update(templates).set({ buildLogs: shown(t.logs, maskedLog) }).where(eq(templates.id, templateId));
    });
    const gone = sql.join(BUILD_SECRET_PAYLOAD_FIELDS.map((f) => sql` - ${f}::text`), sql``);
    for (const c of said) {
      // Marked as cut first, where it was: a host does not always say so.
      const logs = shown(buildLogsForCompletion(true, c.logs), maskedLog);
      // jsonb_set leaves a row without the field as it is; its value cannot be null, which would empty the column.
      await tx.execute(sql`
        UPDATE host_commands SET error_message = ${shown(c.why)},
               result = jsonb_set(result, '{buildLogs}', to_jsonb(${logs ?? ''}::text), false),
               payload = jsonb_set(payload${gone}, '{retryMovedFrom,err}', to_jsonb(${shown(c.moved) ?? ''}::text), false) || '{"secretsForgotten": true}'
         WHERE id = ${c.id}`);
    }
  },

  /** Whether forgetBuildSecrets has been through this build. The reconciler takes the token of a lost host's command, and that alone. */
  async secretsForgotten(templateId: string): Promise<boolean> {
    const rows = await db.execute(sql`
      SELECT payload ? 'secretsForgotten' AS done FROM host_commands
       WHERE op IN ${BUILD_GATED_OPS_LITERAL_SQL} AND payload->>'templateId' = ${templateId}`) as any[];
    return rows.length > 0 && rows.every((r) => r.done);
  },

  async buildState(templateId: string): Promise<BuildState> {
    const [t] = await db.select({ state: templates.state, logs: templates.buildLogs }).from(templates).where(eq(templates.id, templateId)).limit(1);
    if (!t || t.state === 'deprecated') return { state: 'gone', logs: t?.logs ?? '' };
    return { state: t.state as 'building' | 'ready' | 'failed', logs: t.logs ?? '' };
  },

  /** The template a release made, when its id was never written down. */
  async findBuild(app: Pick<AppRow, 'id' | 'slug'>, d: DeploymentRow): Promise<string | null> {
    const [t] = await db.select({ id: templates.id }).from(templates)
      .where(and(eq(templates.name, releaseTemplateName(app, d.seq)), eq(templates.orgId, d.orgId), eq(templates.appId, app.id))).orderBy(desc(templates.createdAt)).limit(1);
    return t?.id ?? null;
  },

  /** Delete a release's template, stopping its build first. Throws until it is gone. */
  async deleteTemplate(d: DeploymentRow, templateId: string): Promise<void> {
    const { templatesRoute } = await import('../api/templates');
    const auth = releaseAuth(d);
    if ((await platform.buildState(templateId)).state === 'gone') return;
    await platform.stopBuild(d, templateId);
    const r = await loopback(templatesRoute, auth, 'DELETE', `/${templateId}`);
    // Another release of the app still runs on it, and is being retired too.
    if (r.body?.code === 'template_in_use') throw new NotYet(refusalText(r), 3000);
    if (r.status >= 400 && r.status !== 404) throw new Error(`template ${templateId}: ${refusalText(r)}`);
  },

  /**
   * Boot the VM of row `v` for its release, or find the one already booted.
   * Returns its sandbox. The row names its VM from the moment the VM exists.
   */
  createVm(app: AppRow, d: DeploymentRow, cfg: ReleaseConfig, v: VmRow, keepApart?: KeepApart): Promise<string> {
    return makeVm(app, d, cfg, { key: vmKey(d, v), body: withTraceVars(vmCreateBody(app, d, cfg), cfg, v.id), refusedAs: 'boot_failed', keepApart, record: async (tx, sandboxId) => {
      const [mine] = await tx.update(appVms).set({ sandboxId, stateAt: sql`now()`, error: null })
        .where(and(eq(appVms.id, v.id), eq(appVms.state, 'starting'), isNull(appVms.sandboxId))).returning({ id: appVms.id });
      if (!mine) return false;
      // What the release shows, and what a control plane from before app_vms goes by.
      await tx.update(appDeployments).set({ sandboxId }).where(and(eq(appDeployments.id, d.id), isNull(appDeployments.sandboxId)));
      return true;
    } });
  },

  /**
   * Boot the VM this release's command runs in, or find the one already booted.
   * One a release, however many VMs the app has, and no row of app_vms: it never
   * serves, and no URL leads to it. Once the command was sent it is never made
   * again: its id is cleared when it is deleted.
   */
  createReleaseVm(app: AppRow, d: DeploymentRow, cfg: ReleaseConfig): Promise<string> {
    return makeVm(app, d, cfg, { key: releaseVmKey(d), body: releaseVmCreateBody(app, d, cfg), refusedAs: 'release_failed', record: async (tx, sandboxId) =>
      (await tx.update(appDeployments).set({ releaseSandboxId: sandboxId })
        .where(and(eq(appDeployments.id, d.id), isNull(appDeployments.releaseSandboxId), isNull(appDeployments.releaseSentAt))).returning({ id: appDeployments.id })).length > 0,
    });
  },

  /** Boot the VM of a cron job's run. The run names it from the moment it exists, and none is made for one that has its VM, that is over, or that another has taken. */
  createCronVm(app: AppRow, d: DeploymentRow, cfg: ReleaseConfig, run: CronRunRow): Promise<string> {
    return bootVm(app, releaseAuth({ ...d, createdBy: run.createdBy }, cfg), { key: `app-cron-${run.id}`, cron: run.cronId, body: cronVmCreateBody(app, d, cfg, run), refusedAs: 'boot_failed', record: async (tx, sandboxId) =>
      (await tx.update(appCronRuns).set({ sandboxId })
        .where(and(eq(appCronRuns.id, run.id), eq(appCronRuns.claim, run.claim), eq(appCronRuns.status, 'running'), isNull(appCronRuns.sandboxId))).returning({ id: appCronRuns.id })).length > 0,
    });
  },

  /**
   * Start a command as the app would be run, and do not wait for it: the VM goes on with it whatever becomes of this
   * process, and stops it after `timeoutMs`. Returns its name there. What it prints and its errors are one stream, in
   * order. It is given nothing to read: one that asks a question fails, as it always did, and does not wait for an answer.
   */
  async startCmd(sandboxId: string, cmd: string[], timeoutMs: number, name = 'pt-cmd'): Promise<string> {
    const r = await procStart(sandboxId, { cmd: ['/bin/sh', '-c', 'exec "$@" 2>&1 < /dev/null', name, ...releaseArgv(cmd)], timeoutMs });
    if (r.ok && r.handle) return r.handle;
    if (isUnknownOpError(r)) throw new Refused('boot_failed', "the app's image is from before it could run a command in the background: deploy the app again");
    throw new Refused('boot_failed', r.error ?? 'the VM did not say why');
  },
  /** The command that was started under `name`, by whoever sent it: running, or over for less than ten minutes. Null: none has come by `until`. */
  async findCmd(sandboxId: string, name: string, until: number): Promise<string | null> {
    for (;;) {
      const all = await procList(sandboxId).catch(() => null);
      const found = all?.procs?.find((p) => p.cmd?.[3] === name);
      if (found || Date.now() >= until) return found?.handle ?? null;
      await Bun.sleep(CMD.everyMs);
    }
  },
  /** How a command started so is doing: null while it runs. `lost`: the VM knows nothing of it. */
  async cmdEnd(sandboxId: string, process: string): Promise<null | { lost: string } | { exitCode: number; timedOut: boolean; output: string }> {
    return procEnd((limit) => procLogs(sandboxId, process, { limit }));
  },

  /**
   * Run the release command as the app would be run, or go on waiting for one
   * that was `started` before; what it printed and how it ended. exitCode null:
   * nobody can say, for the reason in `error`, and it may have run. With both,
   * it could not be started.
   *
   * It is asked for again and again rather than waited for in one call: the host
   * ends a call after five minutes (vsockrpc.go execVsockDeadline), and with it
   * the only word of how the command went.
   */
  async runReleaseCmd(sandboxId: string, cmd: string[], timeoutMs: number, run: ReleaseRun): Promise<ReleaseCmdEnd> {
    const unknown = (error: string, stdout = ''): ReleaseCmdEnd => ({ exitCode: null, stdout, stderr: '', error });
    let process = run.process;
    if (!process) {
      // Whether it came, when nobody said so, only its VM can tell: under its name it is there, or it is not known.
      let why = 'the deploy stopped as it was sent, and its VM does not say that it has it';
      if (!run.before) {
        try { process = await this.startCmd(sandboxId, cmd, timeoutMs, run.name); }
        catch (e: any) { if (e instanceof Refused) return { exitCode: 127, stdout: '', stderr: '', error: e.message }; why = e?.message ?? String(e); }
      }
      process ??= await this.findCmd(sandboxId, run.name, run.sentAt.getTime() + CMD.arrivesMs);
      if (!process) return unknown(why);
      await run.started(process);
    }
    for (let waitMs = 100; ; waitMs = Math.min(waitMs * 1.5, CMD.everyMs)) {
      const late = Date.now() > run.sentAt.getTime() + timeoutMs + CMD.graceMs;
      let end: Awaited<ReturnType<typeof procEnd>> = null;
      try { end = await this.cmdEnd(sandboxId, process); }
      catch (e: any) {
        // Its host's agent can be away for a moment: the command goes on meanwhile.
        const vm = await this.vmState(sandboxId).catch(() => null);
        if (vm && (vm.state !== 'running' || vm.hostLost)) return unknown('its VM was lost while it ran');
        if (late) return unknown(`its VM stopped answering: ${e?.message ?? e}`);
      }
      const tooLong = `it was still running after ${Math.round(timeoutMs / 1000)} s`;
      if (end && 'lost' in end) return unknown(`its VM started again while it ran: ${end.lost}`);
      if (end?.timedOut) return unknown(tooLong, end.output);
      if (end) return { exitCode: end.exitCode, stdout: end.output, stderr: '', error: null };
      if (late) return unknown(tooLong);
      await Bun.sleep(waitMs);
    }
  },

  async vmState(sandboxId: string): Promise<VmState> {
    const { onLostHostSql } = await import('../reconciler');
    const [s] = await db.select({
      state: sandboxes.state, deletedAt: sandboxes.deletedAt, error: sandboxes.errorMessage,
      autoStopMinutes: sandboxes.autoStopMinutes, autoResume: sandboxes.autoResume,
      hostLost: onLostHostSql(sql`${sandboxId}`), startedAt: sandboxes.startedAt, last: sql<{ ram_restored?: boolean; at?: string } | null>`${sandboxes.metadata}->${LAST_START_KEY}`, asked: sql<string | null>`${sandboxes.metadata}->>${ASKED_KEY}`, now: nowMs,
    }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
    if (!s || s.deletedAt) return { state: 'gone', error: s?.error ?? null };
    const now = Number(s.now), started = s.startedAt?.getTime() ?? now;
    let askedMs = s.asked === null ? undefined : now - Number(s.asked);
    // Booted since: it runs the app again. Resumed with its memory it does not. Its host says which, in the write that
    // makes it running (api/hosts.ts): a VM stopped with its memory can come up without. If none was written with this
    // start, by how it was stopped. Settled once: the mark goes.
    const said = s.last && Math.abs(Date.parse(s.last.at ?? '') - started) < 5_000 ? s.last.ram_restored : undefined;
    if (s.asked !== null && started > Number(s.asked) && (said === undefined ? await platform.stoppedCold(sandboxId) : !said)) {
      await db.update(sandboxes).set({ metadata: sql`${sandboxes.metadata} - ${ASKED_KEY}::text` }).where(and(eq(sandboxes.id, sandboxId), sql`${sandboxes.metadata}->>${ASKED_KEY} = ${s.asked}`));
      askedMs = undefined;
    }
    return { state: s.state, error: s.error, autoStopMinutes: s.autoStopMinutes, autoResume: s.autoResume, hostLost: s.hostLost, started: s.startedAt?.getTime() ?? null, upS: Math.max(0, Math.floor((now - started) / 1000)), askedMs };
  },
  /** Whether a VM that sleeps can wake on another host than its own, from the copy of it that was stored (api/sandboxes.ts /start). */
  async wakesElsewhere(sandboxId: string): Promise<boolean> {
    const { hasCompleteImmutableResumeRefs, snapRefsFreshForCurrentStop } = await import('../migration');
    const [s] = await db.select({
      stoppedAt: sandboxes.stoppedAt, snapCaptureToken: sandboxes.snapCaptureToken, snapRefsCaptureToken: sandboxes.snapRefsCaptureToken, snapRefsUploadedAt: sandboxes.snapRefsUploadedAt,
      snapRefsGeneration: sandboxes.snapRefsGeneration, snapRefsRootfsKey: sandboxes.snapRefsRootfsKey, snapRefsMemKey: sandboxes.snapRefsMemKey, snapRefsSidecarKey: sandboxes.snapRefsSidecarKey,
      snapRefsDescriptorKey: sandboxes.snapRefsDescriptorKey, snapRefsBucket: sandboxes.snapRefsBucket, snapRefsDescriptorEtag: sandboxes.snapRefsDescriptorEtag, snapRefsRootfsSize: sandboxes.snapRefsRootfsSize,
      snapRefsMemSize: sandboxes.snapRefsMemSize, snapRefsSidecarSize: sandboxes.snapRefsSidecarSize,
    }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
    return !!s && snapRefsFreshForCurrentStop(s) && hasCompleteImmutableResumeRefs(s);
  },
  /**
   * A VM that is deleted from `at` on, given up or one too many: the ms `left` until then, by the database's clock, and
   * whether it still `holds` a place among the app's, so that no other is made in it. It does until its host has said
   * that it deleted it (a delete that failed is no such word), or is given up, or has had as long as a silent host has
   * before it is given up. As for the host, that time starts again if nobody was there to hear it (reconciler.ts
   * heardSilenceFor). After it, or on a host given up, the VM may still run beside the other.
   */
  async endOf(sandboxId: string, at: Date): Promise<{ left: number; holds: boolean }> {
    const { HOST_LOST_GRACE_MS, heardSilenceFor, onLostHostSql } = await import('../reconciler');
    const [s] = await db.select({
      left: sql<number>`extract(epoch FROM ${at.toISOString()}::timestamptz - now()) * 1000`.mapWith(Number),
      hostLost: onLostHostSql(sql`${sandboxId}`), state: sandboxes.state,
      told: sql<string | null>`(SELECT hc.status FROM ${hostCommands} hc WHERE hc.sandbox_id = ${sandboxId} AND hc.op = 'sandbox.delete' ORDER BY hc.created_at DESC, hc.id DESC LIMIT 1)`,
    }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
    if (!s) return { left: 0, holds: false };
    const over = s.left <= -HOST_LOST_GRACE_MS && heardSilenceFor(HOST_LOST_GRACE_MS);
    // Its host is told as it is deleted. One written off without that, as an admin's sweep does, has no answer to come.
    return { left: s.left, holds: !over && !s.hostLost && (s.told ? s.told !== 'done' : s.state !== 'deleted') };
  },

  /** Whether a deleted VM has ended: its host said so, or it has none (reconciler.ts reconcileDriftedTombstones settles a lost answer). */
  async vmEnded(sandboxId: string): Promise<boolean> {
    const [s] = await db.select({ state: sandboxes.state }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
    return !s || s.state === 'deleted';
  },

  /** Whether a deleted VM's host said that it deleted it, or it is on none. A delete that failed is no word of its host. */
  async hostEndedVm(sandboxId: string): Promise<boolean> {
    const [s] = await db.select({
      host: sandboxes.hostId,
      last: sql<string | null>`(SELECT hc.status FROM ${hostCommands} hc WHERE hc.sandbox_id = ${sandboxId} AND hc.op = 'sandbox.delete' ORDER BY hc.created_at DESC, hc.id DESC LIMIT 1)`,
    }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
    return !s?.host || s.last === 'done';
  },

  /**
   * What is known of the end of a deleted VM: its host said that it ended; that it could not delete it; or nothing yet
   * (`asked`). `no word`: none is to come, as its host has been given up, or was never told, as by an admin's sweep.
   */
  async endOfDeleted(sandboxId: string): Promise<'ended' | 'failed' | 'asked' | 'no word'> {
    const { onLostHostSql } = await import('../reconciler');
    const [s] = await db.select({
      host: sandboxes.hostId, state: sandboxes.state, hostLost: onLostHostSql(sql`${sandboxId}`),
      told: sql<string | null>`(SELECT hc.status FROM ${hostCommands} hc WHERE hc.sandbox_id = ${sandboxId} AND hc.op = 'sandbox.delete' ORDER BY hc.created_at DESC, hc.id DESC LIMIT 1)`,
    }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
    if (s?.told === 'done') return 'ended';
    if (!s?.host || s.hostLost || (!s.told && s.state === 'deleted')) return 'no word';
    return s.told === 'failed' ? 'failed' : 'asked';
  },
  /** Ask the host again to delete a VM that is deleted here and that it could not. The reconciler asks a second time (reconcileDriftedTombstones), and nobody after it. */
  async deleteAgain(sandboxId: string): Promise<void> {
    const host = await db.transaction(async (tx) => {
      const [s] = await tx.select({ host: sandboxes.hostId, open: sql<boolean>`EXISTS (SELECT 1 FROM ${hostCommands} hc WHERE hc.sandbox_id = ${sandboxId} AND hc.finished_at IS NULL)` })
        .from(sandboxes).where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.state, 'deleted'), isNotNull(sandboxes.deletedAt))).for('update');
      if (!s?.host || s.open) return null;
      // DESTROY(app-cron-vm-again): a cron run's VM whose delete went through here and failed on its host.
      await enqueueHostCommand({ destroys: 'app-cron-vm-again', hostId: s.host, sandboxId, op: 'sandbox.delete', payload: { sandboxId } }, tx);
      return s.host;
    });
    if (host) wakeHost(host);
  },

  /** The VM a release made, when its id was never written down. */
  async findVm(d: DeploymentRow): Promise<string | null> {
    const [k] = await db.select({ id: sandboxIdempotencyKeys.sandboxId }).from(sandboxIdempotencyKeys)
      .where(and(eq(sandboxIdempotencyKeys.orgId, d.orgId), eq(sandboxIdempotencyKeys.key, createKey(d)))).limit(1);
    return k?.id ?? null;
  },

  /**
   * Before a VM that served is deleted, or stopped without its memory: ask its program to end (askToEnd.ts). True: the
   * VM can go now, also one that does not run. False: call again in `againMs`. Never false for longer than `maxMs`
   * after it was first asked, by whichever control plane. That is written before the signal is sent, so whoever dies
   * in between, or is late, leaves no VM behind that runs without its program and does not say so.
   */
  async askToEnd(sandboxId: string): Promise<boolean> {
    const vm = await platform.vmState(sandboxId);
    if (vm.state !== 'running' || vm.hostLost) return true;
    if (vm.askedMs === undefined) {
      // The older word stands, if another control plane asked just now. Only for the start that was read: one that was
      // stopped and booted since runs a new program, and is looked at again.
      const [marked] = await db.update(sandboxes).set({ metadata: sql`jsonb_build_object(${ASKED_KEY}::text, ${nowMs}::bigint) || COALESCE(${sandboxes.metadata}, '{}'::jsonb)` })
        .where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.state, 'running'), isNull(sandboxes.deletedAt),
          vm.started ? sql`date_trunc('milliseconds', ${sandboxes.startedAt}) = ${new Date(vm.started).toISOString()}::timestamptz` : isNull(sandboxes.startedAt))).returning({ id: sandboxes.id });
      if (!marked) return false;
    } else if (!(vm.askedMs >= 0 && vm.askedMs < ASK.maxMs)) return true;
    return platform.programEnded(sandboxId, vm.upS ?? 0);
  },
  programEnded: (sandboxId: string, upS: number): Promise<boolean> => programEnded(sandboxId, upS),

  /** Delete a release's VM. Throws until it is gone, so the caller tries again. `wait`: up to 3 s, until its last lines are read. */
  async deleteVm(d: Pick<DeploymentRow, 'orgId' | 'createdBy' | 'config'>, sandboxId: string, wait = false, auditedBySender = false): Promise<void> {
    const last = lastLines(sandboxId);
    if (wait) await last;
    const { sandboxesRoute } = await import('../api/sandboxes');
    // DESTROY(app-retire-vm): a release that was replaced, failed, cancelled, or whose app the owner deleted.
    const r = await loopback(sandboxesRoute, releaseAuth(d), 'DELETE', `/${sandboxId}`, { auditedBySender });
    if (r.status >= 400 && r.status !== 404) throw new Error(`VM ${sandboxId}: ${refusalText(r)}`);
  },

  /** Stop without the memory image, so the next start is a fresh boot of the app. */
  async stopVm(d: DeploymentRow, sandboxId: string): Promise<LoopbackResult> {
    // Its log goes with the next boot. Nobody waits.
    void lastLines(sandboxId);
    const { sandboxesRoute } = await import('../api/sandboxes');
    return loopback(sandboxesRoute, releaseAuth(d), 'POST', `/${sandboxId}/stop?memory=discard`);
  },
  /** Whether a VM that is down was last stopped without its memory, so its next start boots it fresh. */
  async stoppedCold(sandboxId: string): Promise<boolean> {
    const [stop] = await db.select({ discard: sql<boolean>`COALESCE((${hostCommands.payload}->>'discardMemory')::boolean, false)` }).from(hostCommands)
      .where(and(eq(hostCommands.sandboxId, sandboxId), eq(hostCommands.op, 'sandbox.stop'))).orderBy(desc(hostCommands.createdAt)).limit(1);
    return stop?.discard === true;
  },
  async startVm(d: DeploymentRow, sandboxId: string): Promise<LoopbackResult> {
    const { sandboxesRoute } = await import('../api/sandboxes');
    return loopback(sandboxesRoute, releaseAuth(d), 'POST', `/${sandboxId}/start`);
  },
  /**
   * Fall asleep after `minutes` idle, or (0) stay on. Idle, the reconciler stops
   * the VM with its memory, so the request that wakes it resumes the app as it
   * was rather than booting it.
   */
  async syncSleepPolicy(d: DeploymentRow, sandboxId: string, minutes: number): Promise<LoopbackResult> {
    const { sandboxesRoute } = await import('../api/sandboxes');
    return loopback(sandboxesRoute, releaseAuth(d), 'PATCH', `/${sandboxId}`, { body: sleepPolicy(minutes) });
  },
  /** A VM from before apps turned it off could be woken by a visitor. */
  async neverWakeOnVisit(d: DeploymentRow, sandboxId: string): Promise<void> {
    await db.update(sandboxes).set({ autoResume: false }).where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.orgId, d.orgId)));
  },

  /** What the agent in this VM says it and its image can do (invm-agent guestCaps); [] = one too old to say. */
  async guestCaps(sandboxId: string): Promise<string[]> {
    const said = await agentInfo(sandboxId);
    if (!said.ok && !isUnknownOpError(said)) throw new Error(`VM ${sandboxId} did not say what it can do: ${said.error}`);
    return said.caps ?? [];
  },

  /** One request to the app, the way a visitor's arrives. */
  probe(sandboxId: string, o: { port: number; path: string; host: string }): Promise<AppProbe> {
    return probeAppVm(sandboxId, o);
  },

  /** Whether the app in a VM is well, where nothing asks it over HTTP. */
  inside: (sandboxId: string, health: Exclude<Health, { by: 'http' }>): Promise<Inside> => askInside(sandboxId, health),

  /** Whether the VM itself says something, by a way that is not the app's: its agent, through the host's own agent. */
  vmAnswers: async (sandboxId: string): Promise<boolean> => await pingInvm(sandboxId, 3000) === 'alive',

  /** The end of what the app itself printed, or why its VM could not read it; '' when the VM does not answer. */
  async appLog(sandboxId: string, lines = 200): Promise<string> {
    try {
      return (await readAppLog(sandboxId, lines, 8000))?.text ?? '';
    } catch (e) { return e instanceof AppLogUnreadable ? `${e.message}\n` : ''; }
  },

  /** The ports the programs in this VM listen on; null when it does not say. */
  listening: readListening,
};
export type Platform = typeof platform;
