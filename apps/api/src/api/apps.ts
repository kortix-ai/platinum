// EXPERIMENTAL on-demand app deployment API (/v1/apps).
//
// An App = a persistent, edge-exposed VM built from a Docker image, a build
// context or a git repository, carrying its environment, behind a STABLE URL
// (<slug>.<apps domain>, appDomain.ts). Handlers are THIN: validate, write the
// app, queue a release. apps/worker.ts builds, boots, checks and switches it;
// apps/monitor.ts keeps the live one up.
//
// ISOLATED + FLAG-GATED: mounted behind a gate that 404s when
// flags.apps_enabled is off (server.ts). Each handler re-checks appsEnabled
// (defense-in-depth).

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { eq, and, asc, desc, isNull, inArray, ne, sql as sqlExpr, TransactionRollbackError } from 'drizzle-orm';
import { db } from '../db/client';
import { GLOBAL_DB_IS_SEPARATE, dbGlobal } from '../db/global';
import { isUniqueViolation } from '../db/pgErrors';
import { createHmac, timingSafeEqual } from 'crypto';
import { MAX_REPLICAS, apps, appCustomDomains, appDeployments, gitConnections, isSite } from '../apps/schema';
import { sandboxes } from '../db/schema';
import type { AppAutoscaleNote, AppSource, DeployCommit } from '../apps/schema';
import { appUrl } from '../appDomain';
import { EnvEditZ, EnvInZ, EnvKeyZ, UnknownEnvKey, editEnv, maskEnv, patchEnv, sameSource, sealEnv, secretsOf, sourceSecrets } from '../apps/env';
import { LoginRefused, keepLogin, loginFields, removeLogin, sealLogin } from '../apps/imageLogin';
import { refusalText } from '../apps/loopback';
import { capUtf8, execArgv } from '../apps/exec';
import { MAX_RPC_REPLY_BYTES } from '../invmAgent';
import {
  AppGone, PreviewRefused, RestoreRefused, SourceMoving, SourceNotLive, act, alreadyShips, appsBehind, cancelDeploy, cancelPending, codeOf, commandMayHaveRun, configOf, createApp, deploymentRef, deploymentView, editedSince, liveRelease, makeDue, mountsOf, envBackTo,
  maskSource, mustNotRestore, newestRelease, pendingIds, pendingRelease, queueEdited, rebuild, releaseConfig, restoreLive, sameAs, shipEdit, startsEarly, uploadGone, waitForEnd, wanted, type Acting,
} from '../apps/deploys';
import { NOT_SHOWN, logPage, logText, readLog, type Tx } from '../apps/log';
import { MAX_CUSTOM_DOMAINS_PER_APP, dnsInstructionsFor, evictDomainRoute, newVerificationToken, normalizeCustomDomain, type DnsVerdict } from '../apps/domains';
import { SERVING, announceSuspended, checkDns, holderOf, isServing, proven, recordCheck, suspended, type DomainRow } from '../apps/domainChecks';
import { LIMITS } from '../apps/limits';
import { redact } from '../apps/redact';
import { GitSourceError, resolveCommit } from '../apps/git';
import { GitHubError } from '../github/client';
import { carryOut, markLive, markRestarting, markUnknown, replace, serving, type Vm } from '../apps/monitor';
import { plainRepoUrl } from '../repoUrl';
import { Refused, platform } from '../apps/platform';
import { PortsZ, portLabel, portUrls, portsIn, portsRefusal } from '../apps/ports';
import { isPreviewSlug } from '../apps/previewName';
import { deletePreview, previewMessage, previewsHere } from '../apps/previews';
import { CannotHavePreviews, PreviewsEditZ, bindingOf, editedPreviews } from '../apps/previewSwitch';
import { APPS_PAGE_MAX, DEPLOYMENTS_PAGE_MAX, appsPage, deploymentsPage, parseCursor } from '../apps/list';
import { ProjectGone, sharedBy } from '../apps/projects';
import { deleteApp } from '../apps/remove';
import { installerRefusal } from '../apps/githubInstaller';
import { tooSmall, vmSize } from '../apps/size';
import { answersRefusal, appTemplates, fillIn, templateView } from '../apps/templates';
import { AppVolumeRefusal, admitAppVolumes, appVolumes, parseAppVolumes, volumeScopeRefusal } from '../apps/volumes';
import { canonicalJson } from '../idempotency';
import { sleepMinutesOf, takeBackVisit } from '../apps/sleep';
import { forget } from '../apps/autoscale';
import { moreVmsRefusal, spendRefusal } from '../apps/spend';
import { WatchPathsZ, skips } from '../apps/watchPaths';
import { PENDING, healthOf, liveVmState, refreshAppState, type AppRow, type AppState, type DeploymentRow, type Health } from '../apps/state';
import { servesApp, servingVms, vmStates, type ServingVm } from '../apps/serving';
import { chooseVm } from '../apps/vmChoice';
import { vmsOf } from '../apps/vms';
import { appsEnabled, orgMaxApps, cfgBool, K } from '../config';
import { APP_ACCESS_CHANGED, APP_ACCESS_MODES, accessRule, fitsHeader, openSecret } from '../apps/access';
import { accessChanged } from '../apps/accessChange';
import { servedHere } from '../crossRegionProxy';
import { suspendServerIdleTimeout } from '../responseStream';
import { encrypt, encryptJson } from '../secrets';
import { patAccount, connectionRepos, githubAppConfigured, githubAppSlug, githubWebhookSecret, gitHubName, repoAccess, type RepoAccess, exchangeOAuthCode, installationAccount, userHasInstallation } from '../apps/github';
import { audit as writeAudit, auditAs } from '../audit';
import { orgScope } from './_helpers';
import { finiteInt } from './queryInt';
import { MAX_EXEC_TIMEOUT_MS } from './sandboxes';
import { isRpcReplyTooLarge } from './guestFileErrors';
import { scopeAllows } from '../scopes';
import { authenticateRequest, type AuthCtx } from '../auth';
import { NOT_HERE, appPreviews, deployPreview } from './appPreviews';
import { hookView, makeHook, removeHook } from './appDeployHook';
import { resolveAppsRootSecret } from '../bootSecrets';
import { FOREIGN_CONTEXT_KEY, buildContextKeyField, isForeignBuildContextKey } from '../buildContextKey';
import { gitTokenField } from '../gitToken';
import { imageRefZ } from '../imageRef';
import { MAX_STATIC_BUNDLE_BYTES, isForeignUpload, uploadKey, uploadKeyField } from '../apps/siteUpload';
import { bucketKey } from '../apps/siteStore';
import { traceRead } from './observe/trace';
import { tracesList } from './observe/traces';
import { clientS3Cfg, presignObjectUrl, s3Cfg } from '../s3';
import { rateCheck } from '../rateLimit';
import { floatingImageRefusal } from '../imageTag';
import { logsSearch } from './observe/logs';
import { logsSummary } from './observe/logSummary';
import { appMetrics } from './observe/metrics';
import { appRequests } from './observe/requests';
import { appTelemetry } from './observe/usage';

// ── source union. image requires a PINNED ref (no :latest etc.); the template
// build rejects floating tags too, but we surface it as a clean app error. ──
/** Days a deleted app's slug stays with the org that deleted it (see the create route). */
export const SLUG_HOLD_DAYS = 30;
const SourceZ = z.discriminatedUnion('kind', [
  // username and token: the login of its registry, when it asks for one (apps/imageLogin.ts). The token is write-only.
  z.object({ kind: z.literal('image'), image: imageRefZ, ...loginFields }),
  // A key from /v1/templates/from-build/presign, minted for this org (buildContextKey.ts).
  z.object({ kind: z.literal('source'), context_s3_key: buildContextKeyField(), dockerfile: z.string().min(1).max(256).optional() }),
  // git: clone a PUBLIC repo (private auth is a later phase) + build it. subdir
  // scopes a monorepo package; dockerfile forces a path, else auto (Dockerfile
  // if present, otherwise Railpack plans the build).
  z.object({
    kind: z.literal('git'),
    repo: z.string().min(1).max(512).regex(/^https?:\/\/.+/i, 'repo must be an http(s) git URL'),
    ref: z.string().min(1).max(200).optional(),
    subdir: z.string().max(200).regex(/^[^\0]*$/).optional(),
    dockerfile: z.string().min(1).max(256).optional(),
    // Private-repo access token (write-only). Encrypted at rest immediately;
    // the plaintext never touches the DB or any response.
    token: gitTokenField().nullish(),
    // OR a reusable git_connections row (PAT / GitHub App) — resolved to a token
    // at build time. Preferred over an inline token.
    connection_id: z.string().min(1).max(64).optional(),
    // Left out of the source without a word, the app would get a VM. Not every control plane builds a site yet.
    static_dir: z.never({ message: 'not available yet; build the folder yourself and deploy it as a static site' }).optional(),
  }),
  // static: files served as they are, no VM. A key from POST /v1/apps/static/presign, for this org.
  z.object({ kind: z.literal('static'), bundle_s3_key: uploadKeyField(), spa: z.boolean().optional() }),
]);

const [ImageZ, ...OtherSourceZ] = SourceZ.options;
/** An edit can also leave the image out, with `token: null`: the login goes, and the app keeps the image it has by then. */
const SourceEditZ = z.discriminatedUnion('kind', [
  ImageZ.partial({ image: true }).refine((s) => s.image !== undefined || s.token === null, { path: ['image'], message: 'Required' }),
  ...OtherSourceZ,
]);

type SourceIn = z.infer<typeof SourceEditZ>;

/**
 * A source as it is stored: its inline token encrypted, never in plaintext. The
 * token is write-only, so a client editing the branch cannot send it back; for
 * the same repository the stored one is kept (`token: null` removes it). For
 * another repository it is dropped: it was given for that one. An image's login is kept the
 * same way, and one that cannot be used is refused.
 */
export function sealSource(input: SourceIn, stored?: AppSource): AppSource {
  if (input.kind === 'image') return input.image === undefined ? removeLogin(stored) : sealLogin({ ...input, image: input.image }, stored);
  if (input.kind !== 'git') return input;
  const { token, ...rest } = input;
  if (token) return { ...rest, token_enc: encrypt(token) };
  const keeps = token === undefined && !rest.connection_id && stored?.kind === 'git' && stored.repo === rest.repo && stored.token_enc;
  return keeps ? { ...rest, token_enc: stored.token_enc } : rest;
}
// Never expose the stored token / raw row shape of a connection.
function maskConnection(c: typeof gitConnections.$inferSelect) {
  return { id: c.id, provider: c.provider, kind: c.kind, name: c.name, account_login: c.accountLogin, installation_id: c.installationId, created_at: c.createdAt };
}

// Signed state binding a GitHub App install to the org AND the Platinum user
// who started it, for CONNECT_STATE_TTL_S. The callback is public, and the
// state used to be orgId + HMAC(orgId): one value per org, forever, naming no
// person. Anyone could fetch their own org's install link and send it to a
// victim; the victim installing the App on their account came back carrying
// the attacker's state, passed the installer check (the code is the victim's),
// and bound the victim's installation — private repos — to the attacker's org.
// The callback now also requires the browser it lands in to be signed in as
// that same user with that org active (checkConnectCaller).
const CONNECT_SECRET = resolveAppsRootSecret();
export const CONNECT_STATE_TTL_S = 15 * 60;
function connectSig(payload: string): string {
  return createHmac('sha256', CONNECT_SECRET).update('gh-connect:v2:' + payload).digest('hex').slice(0, 32);
}
export function signState(orgId: string, userId: string, nowS: number = Math.floor(Date.now() / 1000)): string {
  const payload = `${orgId}.${userId}.${nowS + CONNECT_STATE_TTL_S}`;
  return `v2.${payload}.${connectSig(payload)}`;
}
export function verifyState(state: string, nowS: number = Math.floor(Date.now() / 1000)): { orgId: string; userId: string } | null {
  const parts = state.split('.');
  if (parts.length !== 5 || parts[0] !== 'v2') return null;
  const [, orgId, userId, expRaw, sig] = parts;
  if (!orgId || !userId || !/^\d{1,12}$/.test(expRaw)) return null;
  const want = Buffer.from(connectSig(`${orgId}.${userId}.${expRaw}`)), got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  if (Number(expRaw) < nowS) return null;
  return { orgId, userId };
}
/** Why the browser finishing an install may not bind it to the state's org, or null. */
export function checkConnectCaller(
  st: { orgId: string; userId: string },
  caller: { userId?: string | null; orgId?: string | null } | null,
): string | null {
  if (!caller?.userId) return 'Sign in to Platinum in this browser, then connect GitHub again from the dashboard.';
  if (caller.userId !== st.userId) return 'This GitHub connection was started by a different Platinum user. Connect again from your own dashboard.';
  if (caller.orgId !== st.orgId) return 'Switch back to the organization you started connecting GitHub from, then connect again.';
  return null;
}

// PUBLIC — GitHub redirects here after a user installs the App. Stores an
// installation connection for the org named in the (signed) state. Returns a
// tiny self-closing page (the FE opened this in a popup + polls /connections).
export async function handleGithubCallback(c: any): Promise<Response> {
  if (!cfgBool(K.APPS_ENABLED) || !githubAppConfigured()) return c.text('not found', 404);
  const installationId = Number(c.req.query('installation_id') || 0);
  const st = verifyState(c.req.query('state') || '');
  const setup = c.req.query('setup_action') || '';
  if (setup === 'request') return c.html('<p>Install requested — an org owner must approve it. You can close this window.</p><script>window.close()</script>');
  if (!st || !installationId) return c.html('<p>Invalid or expired install callback. Connect again from Platinum.</p>', 400);
  // The browser GitHub sent back here must be the one that started the
  // connection: signed in (session cookie, a top-level GET) as the state's
  // user, with the state's org active.
  const caller = await authenticateRequest(undefined, undefined, c.req.raw).catch(() => null);
  const refusal = checkConnectCaller(st, caller);
  if (refusal) return c.html(`<p>${refusal}</p>`, 403);
  if (!appsEnabled(st.orgId)) return c.text('not found', 404);
  const orgId = st.orgId;
  // installation_id is a query parameter anyone can type: the signed state only
  // proves WHICH org receives the binding, not that the caller may bind THIS
  // installation. A member of org A could replay A's state with any other
  // account's installation id and list and clone its private repositories. So
  // the OAuth code is required, exchanged for the installer's user token, and
  // the installation must be one that user can access (GET /user/installations).
  // The GitHub App needs "Request user authorization (OAuth) during
  // installation" on for GitHub to send the code.
  const code = c.req.query('code') || '';
  if (!code) return c.html('<p>GitHub did not confirm who installed the app (no authorization code). Ask an admin to enable "Request user authorization during installation" on the GitHub App, then connect again.</p>', 400);
  const userToken = await exchangeOAuthCode(code).catch(() => null);
  if (!userToken || !(await userHasInstallation(userToken, installationId))) {
    return c.html('<p>That GitHub installation is not one your GitHub account can access. Connect again from Platinum.</p>', 403);
  }
  const existing = (ex: Pick<typeof db, 'select'>) => ex.select({ id: gitConnections.id }).from(gitConnections)
    .where(and(eq(gitConnections.orgId, orgId), eq(gitConnections.installationId, installationId), isNull(gitConnections.deletedAt))).limit(1);
  const connected = () => c.html('<p>✓ GitHub connected. You can close this window.</p><script>setTimeout(()=>window.close(),400)</script>');
  // One the org has already stays as it is, whoever finishes the install again.
  if ((await existing(db)).length) return connected();
  const refused = await installerRefusal(userToken, installationId);
  if (refused) return c.html(`<p>${refused}</p>`, 403);
  const acct = await installationAccount(installationId).catch(() => null);
  // One connection per (org, installation): reused if it already exists, also when two windows finish together.
  const id = `gc_${ulid()}`;
  const created = await db.transaction(async (tx) => {
    await tx.execute(sqlExpr`SELECT pg_advisory_xact_lock(hashtext(${`github-connect:${orgId}:${installationId}`}))`);
    if ((await existing(tx)).length) return false;
    await tx.insert(gitConnections).values({
      id, orgId, provider: 'github', kind: 'github_app_installation',
      name: acct?.login ? `${acct.login} · GitHub` : 'GitHub', accountLogin: acct?.login ?? null,
      installationId, tokenEnc: null, createdBy: st.userId,
    });
    return true;
  });
  if (created) {
    await auditAs(caller!, c.req.raw.headers, 'git_connection.create', { resourceType: 'app', resourceId: id, sync: true });
  }
  return connected();
}

// The template build's own parser and 400 body (imageTag.ts): an untagged
// image is :latest, a registry port is not a tag (`localhost:5000/img` is
// untagged), and a digest pins.
const unpinnedImage = (source: { kind: string; image?: string } | undefined) =>
  source?.kind === 'image' && source.image !== undefined ? floatingImageRefusal(source.image) : null;

/** For an answer that ended these deploys: the release command of one had been sent, so what it changes may have changed. */
const mayHaveRun = async (ids: string[]) => (await commandMayHaveRun(ids) ? { release_cmd_may_have_run: true } : {});

/** Deploys on push: on, and not paused by a rollback. */
const autoDeploys = (a: AppRow) => a.autoDeploy && a.autoDeployHold === null;

function appView(a: AppRow, x: { health?: string; autoscale?: AppAutoscaleNote | null; state?: AppState; deployments?: DeploymentRow[] } = {}) {
  const { runtimeEnv, buildEnv, currentSeq: _seq, autoDeploy: _auto, autoDeployHold, stoppedAt, healthAllowAuth, sleepAfterMinutes, accessMode, accessSecretEnc, releaseCmd, startCmd, healthCmd, alerts: _alerts, projectId, portTaken: _portTaken, startTimeoutMinutes, releaseTimeoutMinutes, watchPaths, skippedPush: _skipped, deployHook,
    previews: _previews, previewOf: _of, previewRepository: _repository, previewNumber: _number, ...rest } = a;
  return {
    ...rest,
    ...(x.state ? { state: x.state } : {}),
    // Plain values only, as this field always was; build_env says which are secret.
    buildEnv: Object.fromEntries(Object.entries(maskEnv(buildEnv)).flatMap(([k, v]) => v.secret ? [] : [[k, v.value]])),
    build_env: maskEnv(buildEnv),
    source: maskSource(a.source),
    // Empty when it has no address.
    url: a.accessMode === 'none' ? '' : appUrl(a.slug),
    project_id: projectId,
    runtime_env: maskEnv(runtimeEnv),
    // What a VM of its next release gets, by the same call: cpu, ramMb and diskGb with the usual size for each that is null.
    // A static site has no VM.
    size: isSite(a.source) ? null : vmSize(configOf(a)),
    health_allow_auth: healthAllowAuth,
    // The secret is write-only: whether one is set, never it or its ciphertext.
    access_mode: accessMode,
    has_access_secret: !!accessSecretEnc,
    volumes: a.volumes ?? {},
    release_cmd: releaseCmd ?? null,
    start_cmd: startCmd ?? null,
    // Asks whether the app is well, in place of its health path. With neither: well while its program runs.
    health_cmd: healthCmd ?? null,
    // Null: the usual time (apps/limits.ts).
    start_timeout_minutes: startTimeoutMinutes,
    release_timeout_minutes: releaseTimeoutMinutes,
    ports: a.ports ?? {},
    // Where it answers on each of them; nowhere without an address.
    port_urls: a.accessMode === 'none' ? {} : portUrls(a),
    auto_deploy: autoDeploys(a),
    // 'rollback': paused by a rollback, until the next manual deploy or turned back on.
    auto_deploy_paused_by: autoDeployHold,
    // What a push has to touch to be deployed; none = every push is.
    watch_paths: watchPaths ?? [],
    // Its address is shown once, when it is made: here only whether there is one.
    deploy_hook: hookView(deployHook),
    stopped_at: stoppedAt,
    // Idle minutes before the VM sleeps until the next request; null = always on.
    sleep_after_minutes: sleepAfterMinutes ?? null,
    // With a range (autoscale: {min, max, cpu}): what the platform last changed `replicas` to and why, and why it adds no VM now.
    autoscale_last: (a.autoscale && x.autoscale?.last) ?? null,
    autoscale_waits: (a.autoscale && !a.stoppedAt && x.autoscale?.waits) || null,
    health: x.health ?? 'unknown',
    ...(x.deployments ? { deployments: x.deployments.map(deploymentView) } : {}),
  };
}

/**
 * The state and health of each app that sleeps when idle, from its VM as it is
 * now: the stored state is the last health pass's, and a VM falls asleep or is
 * woken between two. Of several VMs, all of them. Asleep while it wakes.
 */
async function sleepStates(rows: AppRow[], health: Map<string, Health>): Promise<Map<string, { state: AppState; health: string }>> {
  const may = rows.filter((a) => sleepMinutesOf(a) > 0 && !a.stoppedAt && a.currentSandboxId && a.state !== 'deploying'
    && health.get(a.id)?.health !== 'unhealthy' && !health.get(a.id)?.restarting);
  if (!may.length) return new Map();
  const vms = await vmStates(may);
  const out = new Map<string, { state: AppState; health: string }>();
  for (const a of may) {
    // All its VMs sleep; one that is up, or coming up, is an app that answers.
    const of = vms.get(a.id) ?? [], s = of.length && of.every((v) => v === 'stopped') ? 'stopped' : of.includes('running') ? 'running' : null;
    if (s === 'stopped') out.set(a.id, { state: 'sleeping', health: 'sleeping' });
    else if (s === 'running' && (a.state === 'sleeping' || health.get(a.id)?.health === 'sleeping')) {
      // Just woken: nothing has asked it for its health yet.
      const h = health.get(a.id)?.health ?? 'unknown';
      out.set(a.id, { state: 'running', health: h === 'sleeping' ? 'unknown' : h });
    }
  }
  return out;
}

/** Apps as the API shows them: stored state, health, and whether each sleeps now. */
export async function viewsOf(rows: AppRow[], deployments?: DeploymentRow[]) {
  const health = await healthOf(rows.map((a) => a.id));
  const asleep = await sleepStates(rows, health);
  return rows.map((a) => appView(a, { health: health.get(a.id)?.health, autoscale: health.get(a.id)?.autoscale, ...asleep.get(a.id), ...(deployments ? { deployments } : {}) }));
}

/** The app as it is now, for a mutation's response. */
async function currentView(id: string) {
  const [a] = await dbGlobal.select().from(apps).where(eq(apps.id, id)).limit(1);
  return (await viewsOf([a!]))[0]!;
}

async function audit(auth: AuthCtx, action: string, resourceId: string, c: any, metadata?: Record<string, unknown>) {
  await writeAudit(c, action, { resourceType: 'app', resourceId, metadata, sync: true });
}

// ── git push-to-deploy webhook (Vercel/Qovery style) ────────────────────────
// Per-app secret DERIVED (no storage/migration) from a server root secret + the
// app id. The user pastes it into their GitHub repo's webhook; GitHub signs each
// push with it and we verify the HMAC over the raw body. Root: EDGE_HINT_SECRET,
// else ADMIN_TOKEN; never a published literal.
const WEBHOOK_ROOT = resolveAppsRootSecret();
// A push deploys the app's mounts, so the secret is also bound to them: the
// one shown to a caller allowed to mount them stops working when they change.
// An app with none keeps the secret it always had.
function gitWebhookSecret(a: Pick<AppRow, 'id' | 'volumes'>): string {
  const mounts = a.volumes && Object.keys(a.volumes).length ? `:volumes:${canonicalJson(a.volumes)}` : '';
  return createHmac('sha256', WEBHOOK_ROOT).update('app-git-webhook:' + a.id + mounts).digest('hex').slice(0, 32);
}
function gitWebhookInfo(a: typeof apps.$inferSelect) {
  // No push deploys a preview: the pull request does.
  if (a.previewOf || (a.source as AppSource)?.kind !== 'git') return undefined;
  return { path: `/v1/apps/${a.id}/git-push`, secret: gitWebhookSecret(a), content_type: 'application/json', events: ['push'] };
}

/** The app and the pull request that it is a preview of; undefined for any other app. */
async function previewFor({ previewOf, previewNumber }: AppRow) {
  if (!previewOf) return undefined;
  const [of] = await db.select({ slug: apps.slug }).from(apps).where(eq(apps.id, previewOf)).limit(1);
  return { app_id: previewOf, app_slug: of?.slug ?? null, pull_request: previewNumber };
}

/** What the app's connection allows for its repository; undefined when that is not one on GitHub. */
async function githubAccess({ source, orgId }: AppRow): Promise<RepoAccess | undefined> {
  const repo = source.kind === 'git' ? gitHubName(source.repo) : null;
  if (!repo || source.kind !== 'git') return undefined;
  const [conn] = source.connection_id ? await db.select().from(gitConnections)
    .where(and(eq(gitConnections.id, source.connection_id), eq(gitConnections.orgId, orgId), isNull(gitConnections.deletedAt))).limit(1) : [];
  return repoAccess(conn, repo);
}

// ── bounded read of a push delivery ─────────────────────────────────────────
// The handler used c.req.text(): an unauthenticated body up to Bun's 128 MiB
// request cap, buffered whole before the signature was checked. A flat 1 MiB
// cap (the Stripe webhook's) would refuse real deliveries: a push payload lists
// up to 2048 commits with every added/removed/modified path, and GitHub sends
// up to 25 MB. So the read is streamed: the HMAC covers every byte, at most
// GIT_PUSH_BUFFER_BYTES are kept, and past GIT_PUSH_MAX_BYTES (more than GitHub
// ever sends) it stops with a 413.

/** Most of a delivery the handler keeps in memory (its `ref` is the first key). */
export const GIT_PUSH_BUFFER_BYTES = 1024 * 1024;
/** GitHub caps a webhook delivery at 25 MB; nothing longer is one of its deliveries. */
export const GIT_PUSH_MAX_BYTES = 25 * 1024 * 1024;

export type GitPushRead =
  | { ok: true; hmacHex: string; head: string; complete: boolean }
  | { ok: false; tooLarge: true };

/**
 * HMAC-SHA256 of the whole body under `secret`, plus its first `bufferBytes`
 * as text (`complete` when that is all of it). Refuses past `maxBytes`, by
 * Content-Length before reading or by count while reading.
 */
export async function readGitPushBody(
  req: Request, secret: string,
  limits: { bufferBytes: number; maxBytes: number } = { bufferBytes: GIT_PUSH_BUFFER_BYTES, maxBytes: GIT_PUSH_MAX_BYTES },
): Promise<GitPushRead> {
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > limits.maxBytes) return { ok: false, tooLarge: true };
  const mac = createHmac('sha256', secret);
  const kept: Uint8Array[] = [];
  let keptBytes = 0, total = 0;
  const reader = req.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limits.maxBytes) {
        reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      mac.update(value);
      if (keptBytes < limits.bufferBytes) {
        const take = value.subarray(0, limits.bufferBytes - keptBytes);
        kept.push(take);
        keptBytes += take.byteLength;
      }
    }
  }
  return {
    ok: true,
    hmacHex: mac.digest('hex'),
    head: new TextDecoder().decode(Buffer.concat(kept)),
    complete: total <= limits.bufferBytes,
  };
}

/** The `ref` a GitHub push payload opens with (`{"ref":"refs/heads/…",…`), from its first bytes. */
export function leadingPushRef(head: string): string | null {
  const m = /^\s*\{\s*"ref"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head);
  if (!m) return null;
  try { return JSON.parse(`"${m[1]}"`); } catch { return null; }
}

/**
 * Whether a push deploys the app, and which branch it moved. `tracked` is the
 * app's branch; blank means the repository's default branch, and only that one
 * (it used to mean every branch, so a push to any feature branch, or deleting
 * one, shipped).
 */
export function pushTarget(payload: any, tracked: string | undefined): { branch: string; ignored?: undefined } | { ignored: string; branch?: undefined } {
  const ref = String(payload?.ref ?? '');
  if (!ref.startsWith('refs/heads/')) return { ignored: ref ? `ref ${ref}` : 'no ref' };
  const branch = ref.slice('refs/heads/'.length);
  if (payload.deleted === true || /^0+$/.test(String(payload.after ?? ''))) return { ignored: `branch ${branch} was deleted` };
  const want = tracked || payload.repository?.default_branch;
  if (!want) return { ignored: `branch ${branch} (the delivery does not name the default branch; set the app's branch)` };
  return branch === want ? { branch } : { ignored: `branch ${branch}` };
}

/** The commit a push moved the branch to, when the delivery was short enough to read it. */
function pushCommit(payload: any, branch: string, repo: DeployCommit['repo']): DeployCommit | null {
  const sha = String(payload.after ?? '');
  if (!/^[0-9a-f]{40}$/.test(sha)) return null;
  const head = payload.head_commit;
  return { sha, branch, message: clip(head?.message, 2000), author: clip(head?.author?.username ?? head?.author?.name, 200), repo };
}
const clip = (v: unknown, n: number): string | null => (typeof v === 'string' && v ? v.slice(0, n) : null);

/** GitHub waits 10 s for an answer to a push. The branch has `answerMs` to give its own, and is asked again after `againMs`. */
export const PUSH = { answerMs: 7_000, againMs: 500 };
/**
 * The commit the pushed branch holds. Deliveries come late, out of order, and again when someone redelivers one, so what
 * a push says is never enough to deploy it: the branch decides. When it does not say by `until`, the push is refused,
 * which marks the delivery failed on GitHub, to be sent again. What more there is to know of the commit is not waited for
 * as long. `repo`: the one that was pushed to, when GitHub says so itself.
 */
async function commitOfPush(app: AppRow, payload: any, branch: string, until: number, repo: DeployCommit['repo']): Promise<DeployCommit> {
  const said = pushCommit(payload, branch, repo);
  for (let behind = false; ;) {
    const left = until - Date.now();
    const now = left > 0 ? await Promise.race([resolveCommit(app.orgId, app.source, said, until - 1_000), Bun.sleep(left).then(() => null)]) : null;
    if (!now) {
      throw behind ? new GitSourceError(502, 'push_not_found', `branch ${branch} is still where this push started: nothing was deployed`)
        : new GitSourceError(502, 'git_unreachable', `the repository did not say in time what branch ${branch} holds: nothing was deployed; send the push again`);
    }
    // Where the push started: the git server has yet to catch up with its own webhook, or the branch was put back since.
    behind = now.sha === payload.before && now.sha !== said?.sha;
    if (!behind) return now;
    await Bun.sleep(PUSH.againMs);
  }
}

/** Whether GitHub signed the delivery with the secret `hmacHex` was made with. */
function signedAs(c: any, hmacHex: string): boolean {
  const got = Buffer.from(c.req.header('x-hub-signature-256') || ''), want = Buffer.from(`sha256=${hmacHex}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

const gitPushTooLarge = (c: any) =>
  c.json({ error: 'request body too large', code: 'payload_too_large', max_bytes: GIT_PUSH_MAX_BYTES }, 413);

// PUBLIC handler (no auth middleware — registered before it in server.ts).
// GitHub authenticates via the X-Hub-Signature-256 HMAC over the raw body. On a
// push to the app's tracked branch we kick a blue-green redeploy (URL never drops).
export async function handleGitPush(c: any): Promise<Response> {
  if (!cfgBool(K.APPS_ENABLED)) return c.json({ error: 'no such route', code: 'not_found' }, 404);
  const id = c.req.param('id');
  const [app] = noRowId(id) ? [] : await db.select().from(apps).where(and(eq(apps.id, id), sqlExpr`${apps.deletedAt} IS NULL`)).limit(1);
  if (!app || !appsEnabled(app.orgId) || (app.source as AppSource)?.kind !== 'git') return c.json({ error: 'no such app', code: 'not_found' }, 404);
  const read = await readGitPushBody(c.req.raw, gitWebhookSecret(app));
  if (!read.ok) return gitPushTooLarge(c);
  if (!signedAs(c, read.hmacHex)) return c.json({ error: 'bad signature' }, 401);
  const event = c.req.header('x-github-event') || 'push';
  if (event === 'ping') return c.json({ ok: true, pong: true });
  if (event !== 'push') return c.json({ ok: true, ignored: event });
  let payload: any = {};
  if (read.complete) {
    try { payload = JSON.parse(read.head); } catch { /* tolerate */ }
  } else {
    // Signed by GitHub but longer than we keep: its ref is the first key. With
    // no readable ref the branch filter cannot run, so it is refused, never
    // deployed blind.
    const ref = leadingPushRef(read.head);
    if (ref === null) return gitPushTooLarge(c);
    payload = { ref };
  }
  return deployPush(c, app, payload, true);
}

/**
 * Deploy what a verified push delivery moved, if the app follows that branch. `itsMounts`: the signature was over the
 * mounts the app had. `repo`: the one that was pushed to, when GitHub says so itself.
 */
async function deployPush(c: any, app: AppRow, payload: any, itsMounts: boolean, repo?: DeployCommit['repo']): Promise<Response> {
  const push = pushTo(app, payload);
  if (push.ignored) return c.json({ ok: true, ignored: push.ignored });
  const branch = push.branch!;
  // Refused, not queued: GitHub records the delivery as failed and does not retry it, so nothing loops.
  const refused = await spendRefusal(app.orgId, app.createdBy);
  if (refused) {
    console.warn(`[apps] webhook redeploy ${app.id} refused for org ${app.orgId}: ${refused.body.code}`);
    return c.json(refused.body, refused.status);
  }
  const until = Date.now() + PUSH.answerMs;
  return refusals(c, async () => {
    for (;;) {
      const seen = (await newestRelease(app.id, db))?.id;
      const commit = await commitOfPush(app, payload, branch, until, repo);
      // After a rename, another repository can get the name that is in the app's address: then the app is built from that one.
      if (repo && commit.repo && commit.repo.repositoryId !== repo.repositoryId) return c.json({ ok: true, ignored: BUILT_ELSEWHERE });
      const answer = await act(app.id, async (x): Promise<Response | null> => {
        // The commit is of the repository that was pushed to.
        const now = pushTo(x.app, payload, app.source);
        if (now.ignored) return c.json({ ok: true, ignored: now.ignored });
        // Its signature covers the mounts the app had, and no others.
        if (itsMounts && !sameAs(x.app.volumes ?? {}, app.volumes ?? {})) return c.json({ error: "the app's volumes changed, and its webhook secret with them", code: 'volumes_changed' }, 409);
        if (await alreadyShips(x, commit)) return c.json({ ok: true, ignored: `commit ${commit.sha.slice(0, 7)} is deployed already` });
        const last = await newestRelease(app.id, x.tx);
        // Another release was queued since the branch was read, maybe of a newer commit: read it again, out of the lock.
        if (last?.id !== seen) return null;
        const skipped = last && ['live', ...PENDING].includes(last.status) ? skips(x.app, payload, commit, last.commit?.sha) : null;
        if (skipped) {
          await x.save({ skippedPush: skipped });
          return c.json({ ok: true, ignored: `commit ${commit.sha.slice(0, 7)} changes nothing in the paths that this app watches` });
        }
        return c.json({ ok: true, deploying: true, branch, deployment: deploymentRef(await x.queue({ by: null, trigger: 'push', createdBy: null, commit })) });
      });
      if (answer) return answer;
    }
  });
}

/**
 * A delivery's payload. Of one longer than is kept, what comes before its long list: of a push the ref, both ends, the
 * repository, and not its message. (Inside a string the quotes would be escaped, so the first match is the key.)
 */
export function pushPayload(read: { head: string; complete: boolean }, list = '"commits":['): any {
  const cut = read.complete ? -1 : read.head.indexOf(list);
  if (!read.complete && cut < 0) return null;
  try { return JSON.parse(read.complete ? read.head : `${read.head.slice(0, cut).replace(/,\s*$/, '')}}`); } catch { return null; }
}

/**
 * The apps built from this repository through this installation: one in a monorepo has several, and so can other orgs.
 * After a rename GitHub sends the new name, while an app keeps the address with the old one, from which GitHub still
 * leads to the repository. So an app is found by the repository's number too: the last that GitHub gave for that address,
 * looked for in the app's 20 newest releases.
 */
async function appsOfPush(installationId: number, fullName: string, repositoryId: number | undefined): Promise<AppRow[]> {
  const rows = await db.select({ app: apps, number: sqlExpr<string | null>`(
      SELECT d.commit->'repo'->>'repositoryId' FROM (SELECT * FROM app_deployments WHERE app_id = ${apps.id} ORDER BY seq DESC LIMIT 20) d
       WHERE d.source->>'repo' = ${apps.source}->>'repo' AND d.commit->'repo' IS NOT NULL ORDER BY d.seq DESC LIMIT 1)`,
  }).from(apps).innerJoin(gitConnections, and(
    eq(gitConnections.id, sqlExpr`${apps.source}->>'connection_id'`), eq(gitConnections.orgId, apps.orgId),
  )).where(and(isNull(apps.deletedAt), isNull(apps.previewOf), isNull(gitConnections.deletedAt), eq(gitConnections.kind, 'github_app_installation'), eq(gitConnections.installationId, installationId)));
  return rows.filter(({ app: a, number }) => a.source.kind === 'git' && appsEnabled(a.orgId)
    && (gitHubName(a.source.repo) === fullName.toLowerCase() || number === String(repositoryId))).map((r) => r.app);
}

// PUBLIC, like handleGitPush: the GitHub App's own webhook. GitHub sends it the pushes to every repository the App was
// given, so an app connected that way deploys on push with nothing to set up in the repository. Signed with
// github.webhook_secret. An app that no push can be queued for does not keep the others from theirs. It is also told of
// pull requests, and of an installation that is no more (apps/previews.ts).
export async function handleGithubAppWebhook(c: any): Promise<Response> {
  if (!cfgBool(K.APPS_ENABLED)) return c.json({ error: 'no such route', code: 'not_found' }, 404);
  const secret = githubWebhookSecret();
  if (!secret) return c.json({ error: 'set github.webhook_secret to receive the GitHub App\'s pushes', code: 'github_app_unconfigured' }, 503);
  const read = await readGitPushBody(c.req.raw, secret);
  if (!read.ok) return gitPushTooLarge(c);
  if (!signedAs(c, read.hmacHex)) return c.json({ error: 'bad signature', code: 'bad_signature' }, 401);
  const event = c.req.header('x-github-event') || '';
  if (event === 'ping') return c.json({ ok: true, pong: true });
  const saysTooLittle = () => read.complete ? c.json({ error: 'the delivery names no installation or no repository', code: 'bad_request' }, 400) : gitPushTooLarge(c);
  if (event === 'pull_request' || event === 'installation') {
    const payload = pushPayload(read, '"repositories":[');
    return payload ? c.json({ ok: true, ...await previewMessage(event, payload) }) : saysTooLittle();
  }
  if (event !== 'push') return c.json({ ok: true, ignored: event });
  const payload = pushPayload(read);
  const installation = Number(payload?.installation?.id), repo = payload?.repository?.full_name, repositoryId = payload?.repository?.id;
  if (!Number.isSafeInteger(installation) || typeof repo !== 'string') return saysTooLittle();
  const from = Number.isSafeInteger(repositoryId) ? { repositoryId, installationId: installation } : undefined;
  const results = await Promise.all((await appsOfPush(installation, repo, from?.repositoryId)).map(async (app) => {
    try {
      const r = await deployPush(c, app, payload, false, from);
      return { app: app.id, status: r.status, ...await r.json() as object };
    } catch (e: any) {
      console.error(`[apps] push to ${app.id}: ${e?.message ?? e}`);
      return { app: app.id, status: 500, error: 'the push could not be applied: redeliver it' };
    }
  }));
  // Marked failed on GitHub when it was our fault. Sent again, it deploys only the apps that missed it.
  return c.json({ ok: results.every((r) => r.status < 500), apps: results }, results.some((r) => r.status >= 500) ? 500 : 200);
}

const BUILT_ELSEWHERE = 'the app is built from something else now';
/** Whether a push (to the repository of `from`) deploys the app, and which branch it moved. */
function pushTo(app: AppRow, payload: any, from: AppSource = app.source): ReturnType<typeof pushTarget> {
  if (app.source.kind !== 'git' || from.kind !== 'git' || app.source.repo !== from.repo) return { ignored: BUILT_ELSEWHERE };
  if (!autoDeploys(app)) return { ignored: app.autoDeployHold ? 'auto-deploy is paused since a rollback' : 'auto-deploy is off' };
  if (app.stoppedAt) return { ignored: 'the app is stopped' };
  return pushTarget(payload, app.source.ref);
}

// Defense-in-depth gate — even though server.ts 404s the whole namespace when
// the flag is off, re-check per request so a misconfigured mount can't leak.
export function gate(c: any): Response | null {
  const auth = c.get('auth') as AuthCtx;
  if (!appsEnabled(auth.orgId)) return c.json({ error: 'no such route', code: 'not_found' }, 404);
  return null;
}

export async function loadApp(c: any): Promise<{ app: typeof apps.$inferSelect | undefined; auth: AuthCtx; id: string }> {
  const auth = c.get('auth') as AuthCtx;
  const id = c.req.param('id');
  const [app] = noRowId(id) ? [] : await db.select().from(apps).where(and(
    eq(apps.id, id), orgScope(auth, apps), sqlExpr`${apps.deletedAt} IS NULL`,
  )).limit(1);
  return { app, auth, id };
}

/** The database refuses a text with a NUL in it, so no row has such an id. */
export const noRowId = (id: string): boolean => id.includes('\0');

/** The answer to what needs the app's VM, when it has none. */
const noVm = async (app: AppRow) => ({ error: (await liveRelease(app))?.siteId ? 'a static site has no VM: nothing runs in it, and nothing is logged' : 'the app has no live release yet', code: 'not_running' });

/** One word of a command: a NUL cannot be carried in an argv. */
const execWord = (max: number) => z.string().max(max).refine((s) => !s.includes('\0'), 'must not contain NUL');
const ExecBody = z.object({
  cmd: z.array(execWord(4096)).min(1).max(64).refine((a) => a[0] !== '', 'the first word is the program to run; it must not be empty'),
  cwd: execWord(1024).min(1).optional(),
  env: z.record(EnvKeyZ, execWord(8192))
    .refine((o) => Object.keys(o).length <= 64, 'at most 64 env vars').optional(),
  timeout_ms: z.number().int().min(100).max(MAX_EXEC_TIMEOUT_MS).default(30_000),
  // Refused, not passed over: nobody is to think it chose the VM (ASK_THE_VM).
  vm: z.unknown().optional(),
});

/** Scale to zero: idle minutes before the VM sleeps (at most a day); 0 or null = always on. Kept but without effect on a static site, which has no VM, and with access `none`: nobody could wake it. */
const SleepZ = z.number().int().min(0).max(1440).nullable().optional();
const sleepIn = (v: number | null | undefined): number | null => (v ? v : null);

/** Every release keeps its own copy of the app's commands, hence a cap on the whole of each. */
const CMD_MAX_BYTES = 16 * 1024;
const fitsCmd = (cmd: string[]) => Buffer.byteLength(cmd.join('')) <= CMD_MAX_BYTES;
const LONG_CMD = `at most ${CMD_MAX_BYTES} bytes in all; put a longer one in a script in the image`;
/**
 * A command run once per release before it serves, as an argv: no shell unless
 * it names one (["sh", "-c", "npm run migrate"]). NUL cannot be stored in jsonb.
 */
const ReleaseCmdZ = z.array(z.string().min(1).max(4096).regex(/^[^\0]*$/, 'no NUL characters')).min(1).max(64)
  .refine(fitsCmd, LONG_CMD);
/**
 * What starts the app in place of the image's own command, or asks it whether it is well, as an argv: in the image's
 * folder, as its user. The image's /bin/sh starts it and interprets nothing in it (apps/startCmd.ts, releaseCmd.ts); to have it read by a shell, name one. An argument
 * may be empty; the program may not, and one that starts with "-" would be an option to that shell.
 */
const StartCmdZ = z.array(execWord(4096)).min(1).max(64)
  .refine((cmd) => !/^(-|$)/.test(cmd[0] ?? ''), 'the first word is the program to run; it must not be empty or start with "-"')
  .refine(fitsCmd, LONG_CMD);
/** What a deploy takes from the app as it is. Given here it was ignored, and the caller was not told. */
const notOnDeploy = (runs: string) => z.never({ message: `a deploy ${runs}; change that with PATCH /v1/apps/:id` }).optional();

/** The project it is in (apps/projects.ts); null = none. */
const ProjectIdZ = z.string().min(1).max(64).nullable().optional();

/** Whole minutes; null = the usual time (apps/limits.ts). Kept but without effect on a static site: it has no VM. */
const MinutesZ = (max: number) => z.number().int().min(1).max(max).nullable().optional();

/** A static site needs no port; the field keeps a value for the release config. */
const STATIC_PORT = 80;
/** What an app with neither an address nor a port is told as its PORT: one that any user may listen on. Nobody asks it. */
const NO_PORT = 8080;
/** Where an app from a repository answers when its owner gives no port and its Dockerfile exposes none (apps/expose.ts). */
const GIT_PORT = 3000;
/** Upload URLs for static sites, per org: well above any deploy pipeline. */
const STATIC_PRESIGN_PACE = Object.freeze({ ratePerS: 1 / 10, burst: 30 });
const STATIC_PRESIGN_S = 900;
const FOREIGN_UPLOAD = { error: 'static bundle key does not belong to this organization', code: 'bad_request' } as const;
export const UPLOAD_GONE = { error: 'this upload has expired; upload the folder again', code: 'upload_expired' } as const;

/** How many VMs the app runs on, each of its whole size. No part of a release: a change of it deploys nothing. */
const ReplicasZ = z.number().int().min(1).max(MAX_REPLICAS).optional();
/** The range in which the platform moves that number by itself, to keep the CPU under `cpu` percent (apps/autoscale.ts). Null: it does not. */
const AutoscaleZ = z.object({ min: z.number().int().min(1).max(MAX_REPLICAS), max: z.number().int().min(1).max(MAX_REPLICAS), cpu: z.number().int().min(10).max(90).default(70) }).strict()
  .refine((r) => r.min <= r.max, { message: 'min must not be more than max', path: ['min'] }).nullable().optional();
const AUTOSCALE_ON = { error: 'the platform sets the number of VMs of this app; change the range in `autoscale`, or send `autoscale: null` with `replicas` to set it yourself', code: 'autoscale_on' } as const;
type Several = Pick<AppRow, 'replicas' | 'autoscale'>;
/** What an edit makes of the number of VMs and its range, or null: the number was sent, and the range decides. The same number again is no edit. */
function severalEdit(had: Several, edit: Partial<Several>): Several | null {
  const range = edit.autoscale === undefined ? had.autoscale : edit.autoscale, n = edit.replicas ?? had.replicas;
  if (!range) return { replicas: n, autoscale: null };
  return n === had.replicas ? { replicas: Math.min(range.max, Math.max(range.min, n)), autoscale: range } : null;
}

const CreateBody = z.object({
  slug: z.string().min(1).max(63, 'at most 63 characters (it is one DNS label)')
    .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, 'lowercase letters, digits and hyphens, starting and ending with a letter or digit')
    .refine((slug) => !isPreviewSlug(slug), 'a name that ends like -pr-12-1a2b3c4d is kept for the preview of a pull request; pick another')
    // <slug>--<name> is where an app answers on another port than its main one. Apps from before keep such a slug.
    .refine((slug) => !slug.includes('--'), 'no two hyphens in a row: "--" is kept for the other ports of an app'),
  name: z.string().max(128).optional(),
  source: SourceZ.optional(),
  // Required unless the source is static, or a repository: its Dockerfile can say it (apps/expose.ts). Nor does an app
  // need one that has no address and is not asked over HTTP.
  port: z.number().int().min(1).max(65535).optional(),
  // Null and no health_cmd: well while its program runs (apps/health.ts). Left out: '/', or null with neither an address nor a port.
  health_path: z.string().min(1).max(512).nullable().optional(),
  health_allow_auth: z.boolean().optional(),
  release_cmd: ReleaseCmdZ.nullable().optional(),
  start_cmd: StartCmdZ.nullable().optional(),
  ports: PortsZ,
  project_id: ProjectIdZ,
  health_cmd: StartCmdZ.nullable().optional(),
  start_timeout_minutes: MinutesZ(LIMITS.start.max),
  release_timeout_minutes: MinutesZ(LIMITS.release.max),
  autoscale: AutoscaleZ,
  auto_deploy: z.boolean().optional(),
  watch_paths: WatchPathsZ,
  build_env: EnvInZ.optional(),
  runtime_env: EnvInZ.optional(),
  // The least of each is tooSmall's to say (apps/size.ts).
  cpu: z.number().int().max(16).optional(),
  ram_mb: z.number().int().max(32768).optional(),
  disk_gb: z.number().int().max(100).optional(),
  region: z.string().min(1).max(64).optional(),
  sleep_after_minutes: SleepZ,
  replicas: ReplicasZ,
  access_mode: z.enum(APP_ACCESS_MODES).optional(),
  access_secret: z.string().min(8).max(512).nullable().optional(),
  // {"/data": {"volume", "read_only", "subdir"}}: checked by apps/volumes.ts.
  volumes: z.unknown().optional(),
}).superRefine((b, ctx) => {
  if (b.port === undefined && b.source?.kind !== 'static' && b.source?.kind !== 'git') {
    if (b.access_mode !== 'none') ctx.addIssue({ code: 'custom', path: ['port'], message: 'Required' });
    else if (typeof b.health_path === 'string') ctx.addIssue({ code: 'custom', path: ['port'], message: 'Required: health_path is asked on it' });
  }
  if (b.watch_paths?.length && b.source?.kind !== 'git') ctx.addIssue({ code: 'custom', path: ['watch_paths'], message: 'only an app from a git repository is deployed by a push' });
});

/** What a deploy of a template takes. Everything else is the template's, and the app's own to change afterwards. */
const TemplateDeployBody = z.strictObject({
  slug: CreateBody.shape.slug,
  name: CreateBody.shape.name,
  region: CreateBody.shape.region,
  // Its answers to what the template asks for (apps/templates.ts).
  env: z.record(EnvKeyZ, z.string()).default({}),
  access_secret: z.string().min(8).max(512).optional(),
});

const PatchBody = z.object({
  name: z.string().max(128).nullable().optional(),
  source: SourceEditZ.optional(),
  port: z.number().int().min(1).max(65535).optional(),
  runtime_env: EnvEditZ.optional(),
  build_env: EnvEditZ.optional(),
  // replace (the default): a plain variable the edit does not name is removed.
  // merge: only the variables it names change (apps/env.ts patchEnv).
  env_mode: z.enum(['replace', 'merge']).optional(),
  health_path: z.string().min(1).max(512).nullable().optional(),
  health_allow_auth: z.boolean().optional(),
  release_cmd: ReleaseCmdZ.nullable().optional(),
  start_cmd: StartCmdZ.nullable().optional(),
  ports: PortsZ,
  project_id: ProjectIdZ,
  health_cmd: StartCmdZ.nullable().optional(),
  start_timeout_minutes: MinutesZ(LIMITS.start.max),
  release_timeout_minutes: MinutesZ(LIMITS.release.max),
  autoscale: AutoscaleZ,
  auto_deploy: z.boolean().optional(),
  watch_paths: WatchPathsZ,
  cpu: z.number().int().max(16).nullable().optional(),
  ram_mb: z.number().int().max(32768).nullable().optional(),
  disk_gb: z.number().int().max(100).nullable().optional(),
  sleep_after_minutes: SleepZ,
  replicas: ReplicasZ,
  access_mode: z.enum(APP_ACCESS_MODES).optional(),
  access_secret: z.string().min(8).max(512).nullable().optional(),
  // Replaces the app's mounts; {} or null removes them all.
  volumes: z.unknown().optional(),
  // Previews of its pull requests: on or off, and the variables they are given (apps/previewSwitch.ts).
  previews: PreviewsEditZ.optional(),
});

class AppStopped extends Error { constructor(message = 'the app was stopped meanwhile') { super(message); } }
const movedOn = () => new AppStopped('the app was stopped or given a new release meanwhile');
/** A stop that came while the request waited (for a repository, or its own body) is not undone by it. */
function notStoppedSince(asked: AppRow, now: AppRow): void {
  if (now.stoppedAt && now.stoppedAt.getTime() !== asked.stoppedAt?.getTime()) throw new AppStopped();
}

/** Whether an app has this name, or another org deleted one that had it within SLUG_HOLD_DAYS. */
async function slugTaken(slug: string, orgId: string): Promise<boolean> {
  const rows = await db.execute(sqlExpr`
    SELECT 1 FROM apps
     WHERE lower(slug) = lower(${slug}) AND (deleted_at IS NULL OR (org_id <> ${orgId} AND deleted_at > now() - make_interval(days => ${SLUG_HOLD_DAYS})))
     LIMIT 1`) as any[];
  return rows.length > 0;
}
/** An app from before "--" was kept for ports can have the address of one. It keeps it. */
async function portNameTaken(slug: string, ports: Record<string, number> | null | undefined, orgId: string) {
  for (const name of Object.keys(ports ?? {})) {
    if (await slugTaken(portLabel(slug, name), orgId)) return { error: `'${portLabel(slug, name)}' is the name of an app already; give the port another name than '${name}'`, code: 'slug_taken' };
  }
  return null;
}

/** Fields of a PATCH that no release has. */
const NOT_IN_RELEASE = new Set(['name', 'project_id', 'auto_deploy', 'watch_paths', 'env_mode', 'sleep_after_minutes', 'replicas', 'autoscale', 'access_mode', 'access_secret', 'previews',
  // The next release has them, but they are no reason for one.
  'start_timeout_minutes', 'release_timeout_minutes']);

/** Why an access edit cannot be saved. */
class AccessRefused extends Error {
  constructor(readonly code: 'access_secret_required' | 'access_secret_unused' | 'access_secret_invalid' | 'previews_need_address', message: string) { super(message); }
}

type StoredAccess = Pick<AppRow, 'accessMode' | 'accessSecretEnc'>;
const PUBLIC: StoredAccess = { accessMode: 'public', accessSecretEnc: null };
const ruleOf = (a: StoredAccess) => accessRule({ mode: a.accessMode, secretEnc: a.accessSecretEnc ?? null });

/**
 * What an edit makes of the app's access, or null when the rule stays what it
 * was: the same secret sent again would only be sealed anew. `public` and `none`
 * keep no secret. `password` and `token` need one, sent now or already stored; a secret
 * sent without one of them is refused rather than silently dropped.
 */
function accessEdit(stored: StoredAccess, edit: { access_mode?: AppRow['accessMode']; access_secret?: string | null }): StoredAccess | null {
  if (edit.access_mode === undefined && edit.access_secret === undefined) return null;
  const mode = edit.access_mode ?? stored.accessMode;
  let next: StoredAccess = { accessMode: mode, accessSecretEnc: null };
  if (mode === 'public' || mode === 'none') {
    if (typeof edit.access_secret === 'string') throw new AccessRefused('access_secret_unused', "an access secret needs access_mode 'password' or 'token'");
  } else {
    const secret = edit.access_secret === undefined ? openSecret(stored.accessSecretEnc ?? null) : edit.access_secret;
    if (secret === null) throw new AccessRefused('access_secret_required', `access_mode '${mode}' needs an access_secret`);
    if (mode === 'token' && !fitsHeader(secret)) {
      throw new AccessRefused('access_secret_invalid', 'a token is sent in a request header: use printable ASCII, with no space at either end'
        + (edit.access_secret === undefined ? '; the stored password is not that, so send an access_secret' : ''));
    }
    next = { accessMode: mode, accessSecretEnc: edit.access_secret === undefined ? stored.accessSecretEnc : encrypt(secret) };
  }
  return ruleOf(next) === ruleOf(stored) ? null : next;
}

/** The refusal for a source a deploy could never build, or null. */
function sourceRefusal(auth: AuthCtx, source: SourceIn | undefined) {
  const unpinned = unpinnedImage(source);
  if (unpinned) return unpinned;
  if (source?.kind === 'static' && isForeignUpload(auth, source.bundle_s3_key)) return FOREIGN_UPLOAD;
  return source?.kind === 'source' && isForeignBuildContextKey(auth, source.context_s3_key) ? FOREIGN_CONTEXT_KEY : null;
}

/**
 * The refusal for a repository URL with more in it than an address, or null.
 * The URL is in every response, so an access token has fields of its own. On an
 * edit or a deploy it is asked of what the app would have afterwards.
 */
const repoRefusal = (source: SourceIn | AppSource | undefined) =>
  source?.kind !== 'git' || plainRepoUrl(source.repo) === source.repo ? null : {
    error: 'the repository URL must not carry a user, a password, a query or a fragment', code: 'bad_source',
    hint: 'Set source.repo to the plain clone address. Send an access token as source.token, or use source.connection_id. Name a branch with source.ref.',
  };

/**
 * What a handler's work can refuse with, as a response: a source that does not
 * resolve, an app deleted under it, an edit that names a key with no value.
 */
export async function refusals(c: any, work: () => Promise<Response>): Promise<Response> {
  try { return await work(); }
  catch (e) {
    if (e instanceof GitSourceError) return c.json({ error: e.message, code: e.code }, e.status);
    if (e instanceof Refused || e instanceof LoginRefused) return c.json({ error: e.message, code: e instanceof LoginRefused ? e.code : 'bad_source', hint: e.hint }, 400);
    if (e instanceof GitHubError) return c.json({ error: `could not read the repository: ${e.message}`, code: 'git_unreachable' }, 502);
    if (e instanceof AppGone) return c.json({ error: 'app not found' }, 404);
    if (e instanceof ProjectGone) return c.json({ error: e.message, code: 'project_not_found' }, 404);
    if (e instanceof PreviewRefused) return c.json({ error: e.message, code: 'app_is_preview' }, 409);
    if (e instanceof AppStopped) return c.json({ error: e.message, code: 'app_stopped' }, 409);
    if (e instanceof SourceMoving) return c.json({ error: e.message, code: 'source_changed' }, 409);
    if (e instanceof SourceNotLive) return c.json({ error: e.message, code: 'source_not_live' }, 409);
    if (e instanceof RestoreRefused) return c.json({ error: e.message, code: 'restore_refused' }, 409);
    if (e instanceof UnknownEnvKey) return c.json({ error: e.message, code: 'env_key_not_stored', key: e.key }, 400);
    if (e instanceof AccessRefused) return c.json({ error: e.message, code: e.code }, 400);
    if (e instanceof AppVolumeRefusal) return c.json(e.body, e.status);
    if (e instanceof CannotHavePreviews) return c.json({ error: e.message, code: 'previews_unavailable', reason: e.reason, approve_url: e.approveUrl }, 409);
    throw e;
  }
}

/** How often a waited request's idle time is set anew: well within the longest Bun gives one (responseStream.ts). */
export const WAIT_HOLD = { everyMs: 60_000 };
/**
 * ?wait_for_state=live: release `d` once it ended. Nothing is sent until then, and the answer's status says what became
 * of it. This server would cut the silent connection of a request without a body, so its time is set anew while it waits.
 * A proxy in between may still cut it, which is an error to the caller: who cannot have that asks for the release by its id.
 */
async function ended(c: any, d: DeploymentRow): Promise<DeploymentRow> {
  const hold = () => suspendServerIdleTimeout(c.env, c.req.raw);
  hold();
  const again = setInterval(hold, WAIT_HOLD.everyMs);
  try { return await waitForEnd(d, () => c.req.raw.signal.aborted); } finally { clearInterval(again); }
}
/** Answer for a release just queued: at once, or with ?wait_for_state=live once it ended. */
async function queued(c: any, d: DeploymentRow, extra: Record<string, unknown> = {}): Promise<Response> {
  if (c.req.query('wait_for_state') !== 'live') return c.json({ queued: true, ...extra, deployment: deploymentRef(d) }, 202);
  const end = await ended(c, d);
  return c.json({ ...deploymentRef(end), error: end.errorMessage, ...extra, deployment: deploymentRef(end) }, end.status === 'live' ? 200 : 502);
}

/** Make an app and queue its first release, or say why not. The handler audits what was made, then answers with created(). */
async function create(c: any, body: z.infer<typeof CreateBody>): Promise<Response | { id: string; d: DeploymentRow | null }> {
  const auth = c.get('auth') as AuthCtx;
  const bad = sourceRefusal(auth, body.source) ?? repoRefusal(body.source) ?? tooSmall(body);
  if (bad) return c.json(bad, 400);
  const access = accessEdit(PUBLIC, body) ?? PUBLIC;
  // Its template and its VM are made by this control plane, where the app's
  // releases live; another region's would be asked without this caller's credentials.
  if (body.region && !servedHere(body.region)) {
    return c.json({ error: `apps cannot run in region '${body.region}' from here yet; leave region out`, code: 'region_unsupported' }, 400);
  }
  const volumes = await appVolumes(auth, parseAppVolumes(body.volumes));
  const several = severalEdit({ replicas: 1, autoscale: null }, body);
  if (!several) return c.json(AUTOSCALE_ON, 409);
  const no = await moreVmsRefusal(several.replicas - 1, { orgId: auth.orgId, cpu: body.cpu ?? null, ramMb: body.ram_mb ?? null, diskGb: body.disk_gb ?? null });
  if (no) return c.json(no.body, no.status);

  // Per-org live-app quota. A preview is not counted: previews have limits of their own.
  if (auth.role !== 'admin') {
    const [{ count }] = await db.execute(sqlExpr`
      SELECT count(*)::int AS count FROM apps WHERE org_id = ${auth.orgId} AND deleted_at IS NULL AND preview_of IS NULL`) as any[];
    const max = orgMaxApps(auth.orgId);
    if (Number(count) >= max) {
      return c.json({ error: `org app quota reached (${count}/${max}); delete one first`, code: 'org_app_quota_exceeded', quota: max, used: Number(count) }, 429);
    }
  }

  // Slugs are GLOBALLY addressable — the app URL is `<slug>.apps.<domain>`
  // and carries no org — while the unique index behind the 23505 below is
  // per-(org_id, slug). So a duplicate across orgs used to insert cleanly and
  // then contend for one hostname, which the resolver silently awarded to the
  // older org (see lookupAppRoute in sandboxProxy.ts). That let any member of
  // an app-enabled org squat another org's hostname and receive its traffic
  // and cookies. Reject the collision here so no new one can form.
  //
  // Two orgs claiming the same new slug in the same instant both pass this
  // check; apps_live_slug_uniq (migrations/2026-12-21) then fails the second
  // insert, answered with the same 409 below.
  // A slug another org DELETED stays theirs for SLUG_HOLD_DAYS: its
  // <slug>.apps.<domain> sits in their links, OAuth redirect URIs and
  // webhook registrations elsewhere, and a new owner claiming it at once
  // would receive that traffic (review 2026-11-16).
  if (await slugTaken(body.slug, auth.orgId)) {
    return c.json({ error: `slug '${body.slug}' is already in use`, code: 'slug_taken' }, 409);
  }
  // The port it gets where none is said; from a repository its Dockerfile may name another one yet.
  const git = body.source?.kind === 'git', portless = body.port === undefined && body.access_mode === 'none' && body.source?.kind !== 'static';
  const port = body.port ?? (git ? GIT_PORT : portless ? NO_PORT : STATIC_PORT);
  const noPort = portsRefusal({ slug: body.slug, source: body.source ?? { kind: 'image' }, port, ports: portsIn(body.ports) });
  if (noPort) return c.json(noPort, 400);
  const held = await portNameTaken(body.slug, body.ports, auth.orgId);
  if (held) return c.json(held, 409);

  const source = body.source && sealSource(body.source);
  if (await uploadGone(null, source)) return c.json(UPLOAD_GONE, 409);
  const id = `app_${ulid()}`;
  let d: DeploymentRow | null;
  try {
    // With deploy #1 when a source was given. A repository or branch that is
    // not there is the answer to this request, not a release that fails a
    // moment later; refused, there is no app, and its slug is free.
    d = await createApp({
      id, orgId: auth.orgId, slug: body.slug, name: body.name ?? null, projectId: body.project_id ?? null,
      source: source ?? { kind: 'image', image: '' },
      buildEnv: sealEnv(body.build_env),
      runtimeEnv: sealEnv(body.runtime_env),
      port, portTaken: body.port === undefined && git ? GIT_PORT : null, healthPath: body.health_path !== undefined ? body.health_path : portless ? null : '/', healthCmd: body.health_cmd ?? null, healthAllowAuth: body.health_allow_auth ?? false,
      releaseCmd: body.release_cmd ?? null, startCmd: body.start_cmd ?? null, ports: portsIn(body.ports),
      startTimeoutMinutes: body.start_timeout_minutes ?? null, releaseTimeoutMinutes: body.release_timeout_minutes ?? null,
      autoDeploy: body.auto_deploy ?? true, watchPaths: body.watch_paths?.length ? body.watch_paths : null,
      cpu: body.cpu ?? null, ramMb: body.ram_mb ?? null, diskGb: body.disk_gb ?? null,
      region: body.region ?? null, volumes, sleepAfterMinutes: sleepIn(body.sleep_after_minutes), ...several,
      ...access,
      state: 'created', createdBy: auth.userId ?? null,
    }, source ? { by: auth, createdBy: auth.userId ?? null } : null);
  } catch (e) {
    // This org's own index or the global one: the answer does not say which org holds it.
    if (isUniqueViolation(e)) return c.json({ error: `slug '${body.slug}' is already in use`, code: 'slug_taken' }, 409);
    throw e;
  }
  return { id, d };
}

/** Answer for an app just made; `beside` goes into it. ?wait_for_state=live holds the answer until its release ended. */
async function created(c: any, { id, d }: { id: string; d: DeploymentRow | null }, beside: Record<string, unknown> = {}): Promise<Response> {
  if (!d) return c.json({ ...await currentView(id), ...beside }, 201);
  if (c.req.query('wait_for_state') !== 'live') return c.json({ ...await currentView(id), deployment: deploymentRef(d), ...beside }, 201);
  const end = await ended(c, d);
  return c.json({ ...await currentView(id), deployment: { ...deploymentRef(end), error: end.errorMessage }, ...beside }, end.status === 'live' ? 201 : 502);
}

/**
 * The page that is asked for, or the refusal of a cursor that is not ours. Asked for one (`paged`), a list says where the
 * next begins. A client from before asks for none and gets a plain list, the newest.
 */
function pageAsked(c: any, max: number) {
  const limit = c.req.query('limit'), cursor = c.req.query('cursor'), after = cursor ? parseCursor(cursor) : null;
  if (cursor && !after) return c.json({ error: 'cursor: pass next_cursor from an earlier page unchanged', code: 'bad_request' }, 400) as Response;
  return { paged: limit !== undefined || cursor !== undefined, limit: finiteInt(limit, { min: 1, max, fallback: max })!, after };
}

export const appsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .post('/', (c) => refusals(c, async () => {
    const g = gate(c); if (g) return g;
    const made = await create(c, CreateBody.parse(await c.req.json()));
    if (made instanceof Response) return made;
    await audit(c.get('auth'), 'app.create', made.id, c);
    return created(c, made);
  }))

  .get('/', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth'), ask = pageAsked(c, APPS_PAGE_MAX);
    if (ask instanceof Response) return ask;
    const { rows, next } = await appsPage(orgScope(auth, apps), ask.limit, ask.after);
    const views = await viewsOf(rows);
    return c.json(ask.paged ? { apps: views, next_cursor: next } : views);
  })

  // Programs that are ready to run as an app (apps/templates.ts). Static: it outranks '/:id'.
  .get('/templates', (c) => gate(c) ?? c.json({ templates: appTemplates().map(templateView) }))

  // An app from a template: the same create, with what the template says filled in. What the server made up for it is in
  // this answer and in no other.
  .post('/templates/:id/deploy', (c) => refusals(c, async () => {
    const g = gate(c); if (g) return g;
    const t = appTemplates().find((x) => x.id === c.req.param('id'));
    if (!t) return c.json({ error: 'template not found', code: 'template_not_found' }, 404);
    const { env, access_secret, ...own } = TemplateDeployBody.parse(await c.req.json());
    const wrong = answersRefusal(t, env);
    if (wrong) return c.json(wrong, 400);
    const { settings, generated } = fillIn(t, env, appUrl(own.slug).replace(/\/$/, ''), access_secret);
    c.header('cache-control', 'no-store');
    const made = await create(c, CreateBody.parse({ ...settings, ...own, name: own.name ?? t.name }));
    if (made instanceof Response) return made;
    await audit(c.get('auth'), 'app.create', made.id, c);
    return created(c, made, { generated });
  }))

  // An upload URL for a static site's .tar.gz (apps/siteUpload.ts). The key names
  // this org: create, deploy and the worker refuse it from any other. It can be
  // deployed for most of a day, then the upload is deleted. `size_bytes` binds the
  // URL to an upload of that size; without it the store takes any, and one that
  // is too large is only refused when it is unpacked.
  .post('/static/presign', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth');
    if (auth.role !== 'admin') {
      const d = rateCheck(`static-presign:${auth.orgId}`, STATIC_PRESIGN_PACE.ratePerS, STATIC_PRESIGN_PACE.burst);
      if (!d.ok) {
        c.header('retry-after', String(d.retryAfterS));
        return c.json({ error: 'too many uploads requested, try again shortly', code: 'rate_limited' }, 429);
      }
    }
    const { size_bytes: size } = z.object({ size_bytes: z.number().int().min(1).optional() }).parse(await c.req.json().catch(() => ({})) ?? {});
    if (size !== undefined && size > MAX_STATIC_BUNDLE_BYTES) {
      return c.json({ error: `the upload is ${Math.ceil(size / 1024 ** 2)} MiB; the limit is ${MAX_STATIC_BUNDLE_BYTES / 1024 ** 2} MiB`, code: 'upload_too_large', max_bytes: MAX_STATIC_BUNDLE_BYTES }, 413);
    }
    const cfg = s3Cfg();
    if (!cfg) return c.json({ error: 'static sites need object storage (PT_S3_* not configured)', code: 'unavailable' }, 503);
    const key = uploadKey(String(auth.orgId ?? ''));
    const url = await presignObjectUrl(clientS3Cfg(cfg), await bucketKey(cfg, key), { method: 'PUT', expiresIn: STATIC_PRESIGN_S, contentLength: size });
    await writeAudit(c, 'app.upload_presigned', { resourceType: 'app', metadata: { bundle_s3_key: key } });
    return c.json({ key, upload_url: url, expires_in_s: STATIC_PRESIGN_S });
  })

  // ── Git connections (org-level, reusable across apps) ─────────────────────
  // A connection is a stored credential — a PAT, or a GitHub App installation.
  // A git app references one via source.connection_id; the actual clone token is
  // resolved FRESH at build time (PAT decrypt / App installation-token mint).
  // Static '/connections' outranks the '/:id' param route in Hono's router.
  // The newest releases of every app of the org, each with the app it is of. Static, like
  // '/connections': it outranks '/:id'.
  .get('/deployments', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth'), ask = pageAsked(c, DEPLOYMENTS_PAGE_MAX);
    if (ask instanceof Response) return ask;
    const { rows, next } = await deploymentsPage(auth.orgId, ask.limit, ask.after);
    const views = rows.map(({ d, app }) => ({ ...deploymentView(d), app }));
    return c.json(ask.paged ? { deployments: views, next_cursor: next } : views);
  })

  .post('/connections', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth');
    const body = z.object({
      name: z.string().max(128).optional(),
      token: gitTokenField(),                     // PAT (fine-grained github_pat_ or classic ghp_)
    }).parse(await c.req.json());
    let login = '';
    try { login = (await patAccount(body.token)).login; }
    catch (e: any) { return c.json({ error: `token rejected by GitHub: ${String(e?.message ?? e)}`, code: 'bad_token' }, 400); }
    const id = `gc_${ulid()}`;
    await db.insert(gitConnections).values({
      id, orgId: auth.orgId, provider: 'github', kind: 'pat',
      name: body.name || login || null, accountLogin: login || null,
      tokenEnc: encryptJson({ pat: body.token }), createdBy: auth.userId ?? null,
    });
    await audit(auth, 'git_connection.create', id, c);
    const [row] = await db.select().from(gitConnections).where(eq(gitConnections.id, id)).limit(1);
    return c.json(maskConnection(row!), 201);
  })

  .get('/connections', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth');
    const rows = await db.select().from(gitConnections).where(and(orgScope(auth, gitConnections), sqlExpr`${gitConnections.deletedAt} IS NULL`))
      .orderBy(desc(gitConnections.createdAt));
    // github_app tells the FE whether the zero-friction "Connect GitHub" button
    // is available (App registered) + where the install flow starts.
    return c.json({ connections: rows.map(maskConnection), github_app: { configured: githubAppConfigured(), slug: githubAppSlug(), install_path: '/v1/apps/github/install' } });
  })

  .delete('/connections/:cid', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth');
    const cid = c.req.param('cid');
    const [conn] = await db.select().from(gitConnections).where(and(eq(gitConnections.id, cid), orgScope(auth, gitConnections))).limit(1);
    if (!conn) return c.json({ error: 'connection not found' }, 404);
    // DESTROY(git-connection-delete): git_connections, not sandboxes.
    await db.update(gitConnections).set({ deletedAt: new Date() }).where(eq(gitConnections.id, cid));
    await audit(auth, 'git_connection.delete', cid, c);
    return c.json({ id: cid, deleted: true });
  })

  // Repo picker: what this connection can reach, a page at a time. `q` keeps the names that hold it.
  .get('/connections/:cid/repos', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth');
    const cid = c.req.param('cid');
    const [conn] = await db.select().from(gitConnections).where(and(eq(gitConnections.id, cid), orgScope(auth, gitConnections), sqlExpr`${gitConnections.deletedAt} IS NULL`)).limit(1);
    if (!conn) return c.json({ error: 'connection not found' }, 404);
    const ask = z.object({ q: z.string().trim().optional(), cursor: z.coerce.number().int().min(1).max(100_000).optional() }).parse(c.req.query());
    try {
      const { repos, next } = await connectionRepos(conn, ask);
      return c.json({ repos, next_cursor: next && String(next) });
    }
    catch (e: any) { return c.json({ error: `could not list repos: ${String(e?.message ?? e)}`, code: 'github_error' }, 502); }
  })

  // Zero-friction "Connect GitHub": returns the App install URL (opened in a
  // popup by the FE). GitHub redirects back to the public /github/callback,
  // which stores the installation connection for this org.
  .get('/github/install', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth');
    if (!githubAppConfigured()) return c.json({ error: 'GitHub App not configured on this instance', code: 'github_app_unconfigured' }, 400);
    // Only a signed-in person can finish the install (the callback checks the
    // browser's session against this state), so a key with no user cannot start one.
    if (!auth.userId) return c.json({ error: 'connect GitHub from the dashboard, signed in as yourself', code: 'user_required' }, 400);
    const url = `https://github.com/apps/${githubAppSlug()}/installations/new?state=${encodeURIComponent(signState(auth.orgId, auth.userId))}`;
    return c.json({ url });
  })

  .get('/:id', async (c) => {
    const g = gate(c); if (g) return g;
    const { app } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    const deployments = await db.select().from(appDeployments).where(eq(appDeployments.appId, app.id))
      .orderBy(desc(appDeployments.seq)).limit(50);
    // git apps get a push-to-deploy webhook (url path + derived secret) so the
    // dashboard can show "add this to your GitHub repo → auto-deploy on push".
    // The secret signs a redeploy, so a credential that cannot write apps (an
    // apps:read key or OAuth token) gets the path without it. A session (no
    // scopes) and an apps:write key still see it.
    // `via_github_app`: the App is set up to send the pushes. Whether they arrive, GitHub does not say.
    const access = await githubAccess(app), info = gitWebhookInfo(app), hook = info && { ...info, via_github_app: access?.pushes === 'yes' };
    const auth = c.get('auth') as AuthCtx;
    // A push deploys the app's mounts: the secret also needs the scope to mount them.
    const canWrite = (!Array.isArray(auth.scopes) || scopeAllows(auth.scopes, 'apps', 'write')) && !volumeScopeRefusal(auth, app.volumes);
    const [[view], behind] = await Promise.all([viewsOf([app], deployments), sharedBy(dbGlobal, app.projectId).then((shared) => appsBehind([app], shared))]);
    // Of the newest release only: a deploy since then may have brought it.
    const { release, ...skipped } = app.skippedPush ?? {};
    // The VMs that serve it: /v1/apps/:id/vms/<one of these ids>/exec and /logs.
    return c.json({ ...view!, changes_not_deployed: behind.has(app.id), skipped_push: release && deployments[0]?.commit?.sha === release ? skipped : null, vms: await servingVms(app), git_webhook: hook && !canWrite ? { ...hook, secret: null } : hook, github_access: access, preview_of: await previewFor(app) });
  })

  // PATCH: edit the app. Anything a release is made from queues one, which
  // never changes the running release: it keeps serving as it was until then.
  .patch('/:id', (c) => refusals(c, async () => {
    const g = gate(c); if (g) return g;
    const { app: found, auth } = await loadApp(c);
    if (!found) return c.json({ error: 'app not found' }, 404);
    const body = PatchBody.parse(await c.req.json());
    const bad = sourceRefusal(auth, body.source) ?? repoRefusal(body.source) ?? tooSmall(body);
    if (bad) return c.json(bad, 400);
    const held = await portNameTaken(found.slug, body.ports, auth.orgId);
    if (held) return c.json(held, 409);
    const merge = body.env_mode === 'merge';
    const volumes = body.volumes !== undefined ? await appVolumes(auth, parseAppVolumes(body.volumes)) : undefined;
    const size = { ...(body.cpu !== undefined ? { cpu: body.cpu } : {}), ...(body.ram_mb !== undefined ? { ramMb: body.ram_mb } : {}), ...(body.disk_gb !== undefined ? { diskGb: body.disk_gb } : {}) };
    // Previews can be turned off in any region. GitHub is asked before the app is held, and not for one that is a preview itself: act() refuses that.
    if (body.previews && body.previews.enabled !== false && !previewsHere()) return c.json(NOT_HERE, 409);
    const bound = body.previews?.enabled && !found.previewOf ? await bindingOf({ ...found, ...size }, body.source ?? found.source) : undefined;
    // Made to the app as it then is: two people each adding a variable both keep theirs.
    let slept = false, resized: string | null = null, turned: 'on' | 'off' | undefined;
    const done = await act(found.id, async (x) => {
      const { app } = x;
      const source = body.source && sealSource(body.source, app.source);
      const bad = repoRefusal(source ?? app.source);
      if (bad) return c.json(bad, 400);
      if (body.watch_paths?.length && (source ?? app.source).kind !== 'git') return c.json({ error: 'watch_paths: only an app from a git repository is deployed by a push', code: 'bad_request' }, 400);
      const moved = !!source && !sameSource(source, app.source);
      // At most another login for the image it has: no release has that, so it ships nothing, nor what else waits to be.
      const onlyLogin = source?.kind === 'image' && !moved;
      if (moved && await uploadGone(app.id, source, x.tx)) return c.json(UPLOAD_GONE, 409);
      const noPort = body.ports === undefined && body.port === undefined && !source ? null
        : portsRefusal({ slug: app.slug, source: source ?? app.source, port: body.port ?? app.port, ports: body.ports !== undefined ? portsIn(body.ports) : app.ports });
      if (noPort) return c.json(noPort, 400);
      const access = accessEdit(app, body);
      // Only the access was sent, and it is what the app has.
      if (!access && Object.keys(body).every((k) => k === 'access_mode' || k === 'access_secret')) return { d: null, access, kept: false };
      const several = severalEdit(app, body);
      if (!several) return c.json(AUTOSCALE_ON, 409);
      const no = await moreVmsRefusal(several.replicas - app.replicas, { ...app, ...size });
      if (no) return c.json(no.body, no.status);
      // A new source is checked before it is saved, as on create.
      if (moved) { notStoppedSince(found, app); await x.commitOf(source); }
      const previews = body.previews && await editedPreviews(x, source ?? app.source, body.previews, { bound, merge, by: auth.userId ?? null });
      await x.save({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.project_id !== undefined ? { projectId: body.project_id } : {}),
        ...(source ? { source } : {}),
        ...(body.port !== undefined ? { port: body.port, portTaken: null } : {}),
        // What was left out was by the paths it had: the next push is looked at anew.
        ...(body.watch_paths && !sameAs(body.watch_paths, app.watchPaths ?? []) ? { watchPaths: body.watch_paths.length ? body.watch_paths : null, skippedPush: null } : {}),
        ...(body.health_path !== undefined ? { healthPath: body.health_path } : {}),
        ...(body.health_cmd !== undefined ? { healthCmd: body.health_cmd } : {}),
        ...(body.health_allow_auth !== undefined ? { healthAllowAuth: body.health_allow_auth } : {}),
        ...(body.release_cmd !== undefined ? { releaseCmd: body.release_cmd } : {}),
        ...(body.start_cmd !== undefined ? { startCmd: body.start_cmd } : {}),
        ...(body.start_timeout_minutes !== undefined ? { startTimeoutMinutes: body.start_timeout_minutes } : {}),
        ...(body.release_timeout_minutes !== undefined ? { releaseTimeoutMinutes: body.release_timeout_minutes } : {}),
        ...(body.ports !== undefined ? { ports: portsIn(body.ports) } : {}),
        ...size,
        ...(volumes !== undefined ? { volumes } : {}),
        ...(previews !== undefined ? { previews } : {}),
        ...(body.sleep_after_minutes !== undefined ? { sleepAfterMinutes: sleepIn(body.sleep_after_minutes) } : {}),
        ...several,
        ...(body.build_env !== undefined ? { buildEnv: merge ? patchEnv(app.buildEnv, body.build_env) : editEnv(app.buildEnv, body.build_env) } : {}),
        ...(body.runtime_env !== undefined ? { runtimeEnv: merge ? patchEnv(app.runtimeEnv, body.runtime_env) : editEnv(app.runtimeEnv, body.runtime_env) } : {}),
        // Choosing it yourself ends a rollback's pause, either way.
        ...(body.auto_deploy !== undefined ? { autoDeploy: body.auto_deploy, autoDeployHold: null } : moved ? { autoDeployHold: null } : {}),
        ...access,
      });
      // Deploys on push back on: a push mounts the app's volumes.
      const refused = autoDeploys(x.app) && !autoDeploys(app) && volumeScopeRefusal(auth, x.app.volumes);
      if (refused) throw refused;
      if (x.app.accessMode === 'none' && x.app.previews?.on_since) {
        throw new AccessRefused('previews_need_address', 'a preview is there to be looked at, so an app with previews needs an address: turn its previews off, or give it another access_mode');
      }
      if (x.app.replicas !== app.replicas && !x.app.stoppedAt && x.app.currentSandboxId) resized = x.app.currentDeploymentId;
      if (app.autoscale && !x.app.autoscale) await forget(x.tx, app.id);
      const since = x.app.previews?.on_since ?? null;
      if (since !== (app.previews?.on_since ?? null)) turned = since ? 'on' : 'off';
      // The live VM is given the policy after this, in place. Always on from now, it must also be up: no
      // visit will wake it. The owner asked for that, so it is not one of the monitor's recoveries, which run out.
      slept = sleepMinutesOf(app) !== sleepMinutesOf(x.app) && !x.app.stoppedAt && !!x.app.currentSandboxId;
      // Who decides about its VMs is made sure of first: that is where it is written.
      if (slept && sleepMinutesOf(x.app) === 0) { await vmsOf(x.tx, x.app); await markRestarting(x.app.id, x.tx); }
      if (!Object.keys(body).some((k) => !NOT_IN_RELEASE.has(k) && !(k === 'source' && onlyLogin))) return { d: null, access, kept: false };
      const { d, kept } = await shipEdit(x, auth, moved);
      // Not shipped yet, but the next release mounts the app's volumes with this edit in it.
      if (!d) await admitAppVolumes(app.orgId, auth, mountsOf(x.app.source, x.app), x.tx);
      return { d, access, kept };
    });
    if (done instanceof Response) return done;
    const { d, access, kept } = done, beside = kept ? sourceNotLive(found.id) : {};
    // Access is the proxy's, not a release's: it applies from the next request, and
    // to sockets already open. Before anything else that could fail after the commit.
    if (access) accessChanged(found, APP_ACCESS_CHANGED, ruleOf(access));
    await audit(auth, 'app.update', found.id, c, turned && { previews: turned });
    if (slept) { await carryOut(found.id); await refreshAppState(found.id); }
    // The deploy worker adds them, or lets those too many finish what they have.
    if (resized) await makeDue(resized);
    if (!d) return c.json({ ...await currentView(found.id), redeploy_queued: false, ...beside });
    if (c.req.query('wait_for_state') === 'live') {
      const end = await ended(c, d);
      return c.json({ ...await currentView(found.id), redeployed: true, redeploy_queued: true, deployment: { ...deploymentRef(end), error: end.errorMessage }, ...beside });
    }
    return c.json({ ...await currentView(found.id), redeploy_queued: true, deployment: deploymentRef(d), ...beside });
  }))

  .delete('/:id', (c) => refusals(c, async () => {
    const g = gate(c); if (g) return g;
    const { app, auth } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    const pending = await (app.previewOf ? deletePreview(app.id) : deleteApp(app.id));
    await audit(auth, 'app.delete', app.id, c);
    return c.json({ id: app.id, state: 'deleted', ...await mayHaveRun(pending) });
  }))

  // Deploy. Optional {source} replaces the app's. Git: the branch's commit now.
  .post('/:id/deploy', (c) => refusals(c, async () => {
    const g = gate(c); if (g) return g;
    const { app, auth } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    const body = z.object({
      source: SourceZ.optional(), release_cmd: notOnDeploy('runs the release command the app has'), start_cmd: notOnDeploy('starts the app with the command it has'),
      volumes: notOnDeploy('mounts the volumes it has'), ports: notOnDeploy('answers on the ports the app has'), health_cmd: notOnDeploy('asks the app as it is set to'),
      start_timeout_minutes: notOnDeploy('gives the app the time it has to start'), release_timeout_minutes: notOnDeploy('gives the release command the time it has'),
    }).parse(await c.req.json().catch(() => ({})));
    const bad = sourceRefusal(auth, body.source) ?? repoRefusal(body.source);
    if (bad) return c.json(bad, 400);
    const d = await act(app.id, async (x) => {
      notStoppedSince(app, x.app);
      const source = body.source ? sealSource(body.source, x.app.source) : x.app.source;
      const bad = repoRefusal(source);
      if (bad) return c.json(bad, 400);
      if (source.kind === 'image' && !source.image) return null;
      const noPort = portsRefusal({ ...x.app, source });
      if (noPort) return c.json(noPort, 400);
      if (await uploadGone(x.app.id, source, x.tx)) return c.json(UPLOAD_GONE, 409);
      const commit = await x.commitOf(source);
      // Deploying by hand starts a stopped app and ends a rollback's pause.
      await x.save({ source, stoppedAt: null, autoDeployHold: null });
      return x.queue({ by: auth, trigger: 'manual', createdBy: auth.userId ?? null, commit });
    });
    if (d instanceof Response) return d;
    if (!d) return c.json({ error: 'the app has nothing to deploy; set its source first', code: 'no_source' }, 409);
    await audit(auth, 'app.deploy', app.id, c);
    return queued(c, d);
  }))

  // A secret address that deploys the app with one POST: made or replaced, and removed. The address itself is runHook's.
  .post('/:id/deploy-hook', (c) => makeHook(c))
  .delete('/:id/deploy-hook', (c) => removeHook(c))

  .get('/:id/deployments', async (c) => {
    const g = gate(c); if (g) return g;
    const { app } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    const rows = await db.select().from(appDeployments).where(eq(appDeployments.appId, app.id))
      .orderBy(desc(appDeployments.seq)).limit(200);
    return c.json(rows.map(deploymentView));
  })

  .get('/:id/deployments/:d', async (c) => {
    const g = gate(c); if (g) return g;
    const { d } = await loadRelease(c);
    if (!d) return c.json({ error: 'deployment not found' }, 404);
    return c.json({ ...deploymentView(d), build_logs: await buildLogOf(d) });
  })

  // Its previews, the pull requests that wait for one, and what one costs.
  .get('/:id/previews', (c) => appPreviews(c))
  .post('/:id/previews/:number/deploy', (c) => deployPreview(c))

  // A release's log after ?cursor=: the build's output, then the app's own when
  // its health check failed. Poll it with the cursor it returned until `done`.
  .get('/:id/deployments/:d/logs', async (c) => {
    const g = gate(c); if (g) return g;
    const { d } = await loadRelease(c);
    if (!d) return c.json({ error: 'deployment not found' }, 404);
    // `d` was read before the log: a release that was over then has written all of it.
    const page = logPage(await buildLogOf(d), Number(c.req.query('cursor') ?? 0));
    // A cancelled one gets the last of its build's output when that has stopped (worker.ts closeAbandonedBuild).
    // One that had a VM had finished building.
    const closing = d.status === 'cancelled' && !d.sandboxId && !d.vmRetiredAt;
    return c.json({ ...page, done: !closing && !(PENDING as string[]).includes(d.status) });
  })

  // Stop a release that has not begun to switch.
  .post('/:id/deployments/:d/cancel', async (c) => {
    const g = gate(c); if (g) return g;
    const { app, d, auth } = await loadRelease(c);
    if (!app || !d) return c.json({ error: 'deployment not found' }, 404);
    if (!await cancelDeploy(d)) {
      const [now] = await db.select().from(appDeployments).where(eq(appDeployments.id, d.id)).limit(1);
      const switching = now && (PENDING as string[]).includes(now.status);
      return c.json({ error: switching ? 'the deploy is already switching to the new release' : `the deploy is already ${now?.status ?? 'over'}`, code: 'not_cancellable', status: now?.status }, 409);
    }
    await audit(auth, 'app.deploy.cancel', app.id, c);
    return c.json({ deployment: { id: d.id, seq: d.seq, status: 'cancelled' }, ...await mayHaveRun([d.id]) }, 202);
  })

  // Go back to an earlier release: its code, environment and shape become the
  // app's, so the next change builds on it, and pushes wait until the owner
  // deploys by hand or turns auto-deploy back on.
  .post('/:id/rollback', (c) => refusals(c, async () => {
    const g = gate(c); if (g) return g;
    const { app: found, auth } = await loadApp(c);
    if (!found) return c.json({ error: 'app not found' }, 404);
    const body = z.object({ to_release: z.number().int().optional(), to_deployment_id: z.string().optional() }).parse(await c.req.json().catch(() => ({})));
    const back = await act(found.id, async (x) => {
      const { app } = x;
      notStoppedSince(found, app);
      const target = await rollbackTarget(x, body);
      if (!target) return c.json({ error: 'no earlier release to roll back to', code: 'no_rollback_target' }, 409);
      if (target.id === app.currentDeploymentId) return c.json({ error: `release ${target.seq} is the one running`, code: 'already_live' }, 409);
      if (!deploymentView(target).can_rollback) return c.json({ error: `release ${target.seq} cannot be restored: ${target.templateDeletedAt ? (isSite(target.source) ? 'its files are no longer kept' : 'its image is no longer kept') : 'it never went live'}`, code: 'no_rollback_target' }, 409);
      if (await mustNotRestore(target, app, x.tx)) throw new RestoreRefused();
      // What is building now would be replaced the moment it went live.
      const pending = await pendingIds(app.id, x.tx);
      await cancelPending(x, `replaced by a rollback to release ${target.seq}`);
      const cfg = releaseConfig(target, app), env = envBackTo(target, app, x.shared);
      await x.save({
        source: keepLogin(target.source, app.source), ...env.own,
        port: cfg.port, healthPath: cfg.health_path, healthAllowAuth: cfg.health_allow_auth, cpu: cfg.cpu, ramMb: cfg.ram_mb, diskGb: cfg.disk_gb, volumes: cfg.volumes ?? {}, releaseCmd: cfg.release_cmd ?? null, startCmd: cfg.start_cmd ?? null, healthCmd: cfg.health_cmd ?? null, ports: cfg.ports ?? null, startTimeoutMinutes: cfg.start_timeout_minutes ?? null, releaseTimeoutMinutes: cfg.release_timeout_minutes ?? null,
        autoDeployHold: 'rollback', stoppedAt: null,
      });
      return { target, pending, gone: env.gone, d: await x.queue({ by: auth, trigger: 'rollback', createdBy: auth.userId ?? null, commit: target.commit, restore: target, rollbackOf: target.id }) };
    });
    if (back instanceof Response) return back;
    const { target, pending, gone, d } = back;
    await audit(auth, 'app.rollback', found.id, c);
    // Variables this release has from a project that shares them no more: the next one is without them.
    const sent = { ...await mayHaveRun(pending), ...(gone.runtime_env.length || gone.build_env.length ? { no_longer_shared: gone } : {}) };
    return queued(c, d, c.req.query('wait_for_state') === 'live' ? { rolled_back_to: target.seq, ...sent } : { rolling_back_to: target.seq, ...sent });
  }))

  // ── custom domains (apps/domains.ts) ──────────────────────────────────
  .post('/:id/domains', (c) => refusals(c, async () => {
    const g = gate(c); if (g) return g;
    const { app } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    // Not an act() (deploys.ts), which refuses it by itself.
    if (app.previewOf) throw new PreviewRefused();
    if (app.accessMode === 'none') return c.json({ error: "the app has no address: change its access_mode from 'none' first", code: 'app_has_no_address' }, 409);
    const body = await c.req.json().catch(() => null) as { hostname?: unknown } | null;
    const n = normalizeCustomDomain(body?.hostname);
    if (!n.ok) return c.json({ error: n.error, code: 'invalid_hostname' }, 400);
    const hostname = n.hostname;
    // Held by another app: only while that app's DNS still says so. Whoever has
    // the name now may add it, to be given a token to prove it with.
    const holder = await holderOf(hostname, app.id);
    if (holder) {
      const theirs = await checkDns(holder.d, holder.slug);
      await recordCheck(holder.d, theirs);
      if (theirs.ok || theirs.code === 'dns_timeout') return taken(c, hostname, theirs);
    }
    // Under the hostname's lock, so an add and a verify of one name (any app's)
    // take turns; then the app row's, so two adds cannot both pass the cap.
    const out = await dbGlobal.transaction(async (tx) => {
      await tx.execute(lockHostname(hostname));
      const [a] = await tx.select({ id: apps.id }).from(apps).where(and(eq(apps.id, app.id), isNull(apps.deletedAt))).for('update').limit(1);
      if (!a) return { status: 404 as const, body: { error: 'app not found' } };
      const [held] = await tx.select({ id: appCustomDomains.id }).from(appCustomDomains).where(and(
        eq(appCustomDomains.hostname, hostname), inArray(appCustomDomains.status, SERVING), ne(appCustomDomains.appId, app.id),
      )).limit(1);
      if (held && held.id !== holder?.d.id) return { status: 409 as const, body: takenBody(hostname) };
      const [mine] = await tx.select({ id: appCustomDomains.id }).from(appCustomDomains)
        .where(and(eq(appCustomDomains.appId, app.id), eq(appCustomDomains.hostname, hostname))).limit(1);
      if (mine) return { status: 409 as const, body: { error: `${hostname} is already added to this app`, code: 'domain_exists', id: mine.id } };
      const [{ count }] = await tx.select({ count: sqlExpr<number>`count(*)::int` }).from(appCustomDomains).where(eq(appCustomDomains.appId, app.id));
      if (count >= MAX_CUSTOM_DOMAINS_PER_APP) {
        return { status: 429 as const, body: { error: `an app can have at most ${MAX_CUSTOM_DOMAINS_PER_APP} custom domains`, code: 'domain_limit_exceeded', max: MAX_CUSTOM_DOMAINS_PER_APP } };
      }
      const [row] = await tx.insert(appCustomDomains).values({
        id: `dom_${ulid()}`, appId: app.id, orgId: app.orgId, hostname, verificationToken: newVerificationToken(),
      }).returning();
      return { status: 201 as const, row: row! };
    }).catch((e) => {
      if (isUniqueViolation(e)) return { status: 409 as const, body: { error: `${hostname} is already added to this app`, code: 'domain_exists' } };
      throw e;
    });
    if (out.status !== 201) return c.json(out.body, out.status);
    await domainAudit(c, 'app.domain.create', app.id, out.row);
    return c.json(domainView(out.row, app.slug), 201);
  }))

  .get('/:id/domains', async (c) => {
    const g = gate(c); if (g) return g;
    const { app } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    // Where they are written: a region's copy may not have the one just added.
    const rows = await dbGlobal.select().from(appCustomDomains).where(eq(appCustomDomains.appId, app.id))
      .orderBy(asc(appCustomDomains.createdAt), asc(appCustomDomains.id)).limit(MAX_CUSTOM_DOMAINS_PER_APP * 2);
    return c.json(rows.map((d) => domainView(d, app.slug, rows.find((t) => t.id === d.redirectTo)?.hostname)));
  })

  // Always looks at DNS now, whatever the domain's status. Right: it serves, taken
  // over from another app whose own DNS is wrong now. Wrong: a domain that serves
  // keeps serving until it has been wrong for days (apps/domainChecks.ts).
  .post('/:id/domains/:did/verify', async (c) => {
    const g = gate(c); if (g) return g;
    const { app } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    const d = await loadDomain(app, c.req.param('did'));
    if (!d) return c.json({ error: 'domain not found' }, 404);
    // It may have become a name of ours since it was added (a region's API origin is live configuration).
    const n = normalizeCustomDomain(d.hostname);
    if (!n.ok) return c.json({ error: n.error, code: 'invalid_hostname' }, 400);
    const seen = await checkDns(d, app.slug);
    if (isServing(d)) {
      const row = await recordCheck(d, seen);
      if (seen.ok) return c.json(domainView(row, app.slug, await targetOf(row)));
    }
    if (!seen.ok) {
      const again = seen.code === 'dns_timeout';
      if (again) c.header('retry-after', '5');
      const now = await loadDomain(app, d.id) ?? d;
      return c.json({ error: seen.error, code: seen.code, details: seen.details, ...pick(domainView(now, app.slug)) }, again ? 503 : 422);
    }
    const holder = await holderOf(d.hostname, app.id);
    if (holder) {
      const theirs = await checkDns(holder.d, holder.slug);
      if (theirs.ok) await recordCheck(holder.d, theirs);
      if (theirs.ok || theirs.code === 'dns_timeout') return taken(c, d.hostname, theirs);
    }
    const now = new Date();
    const mine = and(eq(appCustomDomains.id, d.id), eq(appCustomDomains.appId, app.id), eq(appCustomDomains.orgId, app.orgId));
    const out = await dbGlobal.transaction(async (tx) => {
      await tx.execute(lockHostname(d.hostname));
      const [lost] = holder ? await tx.update(appCustomDomains).set(suspended(now, 'claimed', `${d.hostname} was proved by another app, and its DNS no longer names this one.`))
        .where(and(eq(appCustomDomains.id, holder.d.id), inArray(appCustomDomains.status, SERVING))).returning() : [];
      const [row] = await tx.update(appCustomDomains).set({ status: 'verified', verifiedAt: now, ...proven(now) })
        .where(and(mine, inArray(appCustomDomains.status, ['pending', 'suspended']))).returning();
      if (!row) {
        // Verified by another request meanwhile (answer as it is), or deleted: then nothing is taken over either.
        if (lost) tx.rollback();
        const [as] = await tx.select().from(appCustomDomains).where(mine).limit(1);
        return as ? { row: as, verified: false, lost } : null;
      }
      // Proven here: claims other apps left pending on the same name are void.
      await tx.delete(appCustomDomains).where(and(
        eq(appCustomDomains.hostname, row.hostname), eq(appCustomDomains.status, 'pending'), ne(appCustomDomains.appId, app.id),
      ));
      return { row, verified: true, lost };
    }).catch((e) => {
      if (isUniqueViolation(e)) return 'taken' as const;
      if (e instanceof TransactionRollbackError) return null;
      throw e;
    });
    if (out === 'taken') return c.json(takenBody(d.hostname), 409);
    if (!out) return c.json({ error: 'domain not found' }, 404);
    if (out.verified) {
      evictDomainRoute(out.row.hostname, app.id);
      if (out.lost) await announceSuspended(out.lost);
      await domainAudit(c, 'app.domain.verify', app.id, out.row);
    }
    return c.json(domainView(out.row, app.slug, await targetOf(out.row)));
  })

  // Where the domain sends its visitors: `redirect_to`, another domain of the app, or null to serve the app itself.
  // Its own address, not a field of the POST: a control plane that knows no redirects refuses it, where it would pass
  // over a field. No route is dropped for it: every control plane reads it again within a second (ROUTE_CACHE_TTL_MS).
  .patch('/:id/domains/:did', async (c) => {
    const g = gate(c); if (g) return g;
    const { app } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    const body = await c.req.json().catch(() => null) as { redirect_to?: unknown } | null;
    const to = body?.redirect_to === null ? null : normalizeCustomDomain(body?.redirect_to);
    if (to && !to.ok) return c.json({ error: `redirect_to: ${to.error}`, code: 'invalid_redirect' }, 400);
    const out = await dbGlobal.transaction(async (tx) => {
      // Two of these cannot each point a domain at the other's, and neither goes away meanwhile.
      await lockDomains(tx, app.id);
      const all = await tx.select().from(appCustomDomains).where(and(eq(appCustomDomains.appId, app.id), eq(appCustomDomains.orgId, app.orgId))).limit(MAX_CUSTOM_DOMAINS_PER_APP * 2);
      const d = all.find((x) => x.id === c.req.param('did'));
      if (!d) return null;
      const t = to && all.find((x) => x.hostname === to.hostname);
      const no = to && redirectRefusal(d, to.hostname, t || undefined, all);
      if (no) return no;
      const [row] = await tx.update(appCustomDomains).set({ redirectTo: t?.id ?? null }).where(eq(appCustomDomains.id, d.id)).returning();
      // Gone since it was read: another app proved its name.
      return row ? { row, to: t?.hostname } : null;
    });
    if (!out) return c.json({ error: 'domain not found' }, 404);
    if ('error' in out) return c.json(out, 409);
    await domainAudit(c, 'app.domain.update', app.id, out.row, { redirect_to: out.to ?? null });
    return c.json(domainView(out.row, app.slug, out.to));
  })

  .delete('/:id/domains/:did', async (c) => {
    const g = gate(c); if (g) return g;
    const { app } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    const row = await dbGlobal.transaction(async (tx) => {
      await lockDomains(tx, app.id);
      return (await tx.delete(appCustomDomains).where(and(
        eq(appCustomDomains.id, c.req.param('did')), eq(appCustomDomains.appId, app.id), eq(appCustomDomains.orgId, app.orgId),
      )).returning())[0];
    });
    if (!row) return c.json({ error: 'domain not found' }, 404);
    evictDomainRoute(row.hostname, app.id);
    await domainAudit(c, 'app.domain.delete', app.id, row);
    return c.json({ id: row.id, deleted: true });
  })

  .post('/:id/stop', (c) => refusals(c, () => stopApp(c)))
  .post('/:id/start', (c) => refusals(c, () => startApp(c)))
  .post('/:id/restart', (c) => refusals(c, () => restartApp(c)))

  .get('/:id/traces', (c) => tracesList(c))
  .get('/:id/traces/:trace', (c) => traceRead(c))

  // CPU, memory and disk of the app's VMs: the samples their hosts already report.
  .get('/:id/metrics', (c) => appMetrics(c))

  // Best-effort log tail from inside the guest: of a healthy VM, or of the one that is named. That is an address of its
  // own, not a parameter: a control plane that knows no `vms` then refuses it, where it would pass over a parameter.
  .get('/:id/logs', (c) => appLogs(c))
  .get('/:id/logs/search', (c) => logsSearch(c))
  .get('/:id/logs/summary', (c) => logsSummary(c))
  .get('/:id/requests', (c) => appRequests(c))
  .get('/:id/telemetry', (c) => appTelemetry(c))
  .get('/:id/vms/:vm/logs', (c) => appLogs(c, c.req.param('vm')))
  // One command in the live VM, answered when it ends. Not retried: the command may have run. The audit row names the
  // app only, never the command or env.
  .post('/:id/exec', (c) => appExec(c))
  .post('/:id/vms/:vm/exec', (c) => appExec(c, c.req.param('vm')));

const ASK_THE_VM = { error: 'to choose a VM, ask it: /v1/apps/{id}/vms/{vm}/exec or /v1/apps/{id}/vms/{vm}/logs', code: 'bad_request' };

type Chosen = { app: AppRow; live: DeploymentRow | null; vm: ServingVm; others: number };
/**
 * The VM of an app to use now: the app, its release and what serves are read here, and belong together. A request can
 * have waited since the app was found, for its body, and another release have gone live. The app is read where apps are
 * written: a region's own copy can still name the release before, whose VM is on its way out. A Response = none, and why.
 */
async function vmNow(c: any, appId: string, named?: string): Promise<Chosen | Response> {
  for (let tries = 5; tries; tries--) {
    const [app] = await dbGlobal.select().from(apps).where(and(eq(apps.id, appId), isNull(apps.deletedAt))).limit(1);
    if (!app) return c.json({ error: 'app not found' }, 404);
    // What the owner asked for, not what the VM has got to: a stop is written before its VM is down.
    if (app.stoppedAt) return c.json({ error: 'the app is stopped', code: 'not_running', state: 'stopped' }, 409);
    if (!app.currentSandboxId) return c.json(await noVm(app), 409);
    const live = await liveRelease(app), vms = await servingVms(app), vm = chooseVm(vms, app, named);
    const [now] = await dbGlobal.select({ d: apps.currentDeploymentId }).from(apps).where(eq(apps.id, app.id)).limit(1);
    if (now?.d !== app.currentDeploymentId) continue;
    if (vm) return { app, live, vm, others: vms.length - 1 };
    if (vms.length) return c.json(noSuchVm(vms), 404);
    // The app's row names a release none of whose VMs serves: they are about to, or are being replaced.
    await Bun.sleep(50);
  }
  return c.json({ error: 'which VMs serve the app is changing; try again in a moment', code: 'app_moving' }, 409);
}
/** Its VM is not running: what the app's owner is told. */
const notRunning = (c: any, app: AppRow, state: string | null) => (state === 'stopped' && sleepMinutesOf(app) > 0
  ? c.json({ error: 'the app is sleeping', code: 'not_running', state: 'sleeping' }, 409)
  : c.json({ error: `the app's VM is ${state}`, code: 'not_running', state }, 409));

async function appLogs(c: any, named?: string): Promise<Response> {
  const g = gate(c); if (g) return g;
  if (c.req.query('vm') !== undefined) return c.json(ASK_THE_VM, 400);
  const { app: found } = await loadApp(c);
  if (!found) return c.json({ error: 'app not found' }, 404);
  const at = await vmNow(c, found.id, named);
  if (at instanceof Response) return at;
  const { app, live, vm, others } = at;
  if (vm.state !== 'running') return notRunning(c, app, vm.state);
  const lines = Math.min(Math.max(parseInt(c.req.query('lines') ?? '200') || 200, 1), 2000);
  const { readAppLog, AppLogUnreadable } = await import('../apps/appLog');
  try {
    const { text, truncated } = await readAppLog(vm.id, lines, 15000) ?? { text: '', truncated: false };
    return c.json({ logs: withoutSecrets(text, app, live), truncated, exit_code: 0, vm: vm.id, other_vms: others });
  } catch (e: any) {
    if (e instanceof AppLogUnreadable) return c.json({ error: e.message, code: 'guest_command_failed' }, 502);
    return c.json({ error: 'log fetch failed', code: 'guest_unreachable', detail: String(e?.message ?? e) }, 502);
  }
}

async function appExec(c: any, named?: string): Promise<Response> {
  const g = gate(c); if (g) return g;
  const { app: found, auth } = await loadApp(c);
  if (!found) return c.json({ error: 'app not found' }, 404);
  if (Array.isArray(auth.scopes) && !scopeAllows(auth.scopes, 'apps', 'write')) {
    return c.json({ error: 'insufficient scope', code: 'insufficient_scope', required: 'apps:write' }, 403);
  }
  const body = ExecBody.parse(await c.req.json());
  if (body.vm !== undefined || c.req.query('vm') !== undefined) return c.json(ASK_THE_VM, 400);
  let at: Chosen;
  for (let tries = 5; ; tries--) {
    if (!tries) return c.json({ error: 'the app was given one release after another meanwhile, and nothing was run; try again', code: 'app_moving' }, 409);
    const chosen = await vmNow(c, found.id, named);
    if (chosen instanceof Response) return chosen;
    at = chosen;
    const { app, live, vm } = at;
    // A command reaches the files of what the live release mounts.
    if (Array.isArray(auth.scopes)) {
      if (!live) return c.json({ error: 'the app\'s live release is not known, so neither is what this key may do in its VM', code: 'not_running' }, 409);
      const refused = volumeScopeRefusal(auth, releaseConfig(live, app).volumes);
      if (refused) return c.json(refused.body, refused.status);
    }
    // Its VM is found running, and serving that same release, and its idle time starts again in one write, so it cannot
    // fall asleep before the command starts. While the command runs, execInvm writes it again every 30 s; the shortest
    // sleep is a minute. Where apps are written in another database, that part is asked there, right after.
    const [awake] = await db.update(sandboxes).set({ lastActivityAt: sqlExpr`now()` })
      .where(and(eq(sandboxes.id, vm.id), eq(sandboxes.state, 'running'), isNull(sandboxes.deletedAt),
        GLOBAL_DB_IS_SEPARATE ? undefined : sqlExpr`EXISTS (SELECT 1 FROM ${apps} WHERE ${and(eq(apps.id, app.id), isNull(apps.deletedAt), isNull(apps.stoppedAt), sqlExpr`${apps.currentDeploymentId} IS NOT DISTINCT FROM ${app.currentDeploymentId}`, servesApp(sqlExpr`${vm.id}`))})`)).returning({ id: sandboxes.id });
    if (awake && !GLOBAL_DB_IS_SEPARATE) break;
    if (awake) {
      const still = await vmNow(c, found.id, vm.id);
      if (!(still instanceof Response) && still.app.currentDeploymentId === app.currentDeploymentId) break;
      continue;
    }
    const state = await liveVmState(vm.id);
    if (state !== 'running') return notRunning(c, app, state);
    // It runs, and is this app's no more: look again at what is.
  }
  const { app, vm, others } = at;
  await audit(auth, 'app.exec', app.id, c);
  const { execInvm } = await import('../invmAgent');
  const start = Date.now();
  let r: Awaited<ReturnType<typeof execInvm>>;
  try {
    r = await execInvm(vm.id, execArgv(body.cmd, body.cwd, body.env), body.timeout_ms);
  } catch (e: any) {
    // The command ran and its output is over the reply cap: a typed 413, as sandbox /exec answers.
    if (isRpcReplyTooLarge(e)) return c.json(execOutputTooLarge(e?.maxBytes), 413);
    return c.json({ error: 'exec failed', code: 'guest_unreachable', detail: String(e?.message ?? e) }, 502);
  }
  const out = capUtf8(String(r.stdout ?? '')), err = capUtf8(String(r.stderr ?? ''));
  return c.json({
    exit_code: typeof r.exit_code === 'number' ? r.exit_code : -1,
    stdout: out.text, stderr: err.text,
    duration_ms: Date.now() - start,
    truncated: out.cut || err.cut,
    vm: vm.id, other_vms: others,
    // The guest's own word when the command did not run or did not end: "timeout", or why it could not start.
    ...(r.ok === false ? { timed_out: r.error === 'timeout', error: r.error ?? 'the command failed' } : {}),
  });
}

/** One writer at a time on a hostname's rows, across apps, orgs and control planes. */
const lockHostname = (hostname: string) => sqlExpr`SELECT pg_advisory_xact_lock(hashtext(${`app-domain:${hostname}`}))`;
function domainView(d: DomainRow, slug: string, redirectTo?: string) {
  return {
    id: d.id, app_id: d.appId, hostname: d.hostname, status: d.status, verified_at: d.verifiedAt, created_at: d.createdAt,
    // The app's domain its visitors are sent to, while that one serves; null: it serves the app itself.
    redirect_to: redirectTo ?? null,
    // Its DNS as last answered: failing since when and why, for a domain that still serves or was suspended.
    checked_at: d.checkedAt, failing_since: d.failingSince,
    reason: d.checkCode ? { code: d.checkCode, message: d.checkError } : null,
    dns_instructions: dnsInstructionsFor(d.hostname, d.verificationToken, slug),
  };
}
/** What a failed verify says about the domain besides the DNS answer. */
const pick = (v: ReturnType<typeof domainView>) => ({ status: v.status, failing_since: v.failing_since, dns_instructions: v.dns_instructions });
const takenBody = (hostname: string) => ({ error: `${hostname} is already verified for another app`, code: 'domain_taken' });
/** Refused for the app that holds the hostname: its DNS is right, or did not answer (nothing was decided). */
function taken(c: any, hostname: string, holder: DnsVerdict): Response {
  if (holder.ok) return c.json(takenBody(hostname), 409);
  c.header('retry-after', '5');
  return c.json({ error: `${hostname} is verified for another app, and DNS did not answer whether it still is. Try again in a moment.`, code: 'dns_timeout' }, 503);
}
async function loadDomain(app: AppRow, did: string): Promise<DomainRow | undefined> {
  const [d] = await dbGlobal.select().from(appCustomDomains).where(and(
    eq(appCustomDomains.id, did), eq(appCustomDomains.appId, app.id), eq(appCustomDomains.orgId, app.orgId),
  )).limit(1);
  return d;
}
/** Holds the app's row, for whoever sets a redirect between its domains or removes one. */
const lockDomains = (tx: Tx, appId: string) => tx.select({ id: apps.id }).from(apps).where(eq(apps.id, appId)).for('update').limit(1);
/** The hostname a domain sends its visitors to. */
const targetOf = async (d: DomainRow): Promise<string | undefined> => d.redirectTo
  ? (await dbGlobal.select({ hostname: appCustomDomains.hostname }).from(appCustomDomains).where(eq(appCustomDomains.id, d.redirectTo)).limit(1))[0]?.hostname : undefined;
/** Why `d` cannot send its visitors to `hostname`: only to a domain of the same app that serves, and in one step. */
function redirectRefusal(d: DomainRow, hostname: string, t: DomainRow | undefined, all: DomainRow[]): { error: string; code: string } | null {
  if (hostname === d.hostname) return { error: `${hostname} cannot redirect to itself`, code: 'redirect_loop' };
  if (!t || !isServing(t)) return { error: t ? `${hostname} is ${t.status}: verify it first` : `${hostname} is not a domain of this app: add and verify it first`, code: 'redirect_not_serving' };
  const on = all.find((x) => x.id === t.redirectTo), from = all.find((x) => x.redirectTo === d.id);
  if (on) return { error: `${hostname} redirects to ${on.hostname} itself: redirect to ${on.hostname === d.hostname ? 'a domain that does not' : on.hostname}`, code: 'redirect_chain' };
  return from ? { error: `${from.hostname} redirects to ${d.hostname}: change that one first`, code: 'redirect_chain' } : null;
}
const domainAudit = (c: any, action: string, appId: string, d: DomainRow, more = {}) =>
  writeAudit(c, action, { resourceType: 'app', resourceId: appId, sync: true, metadata: { domain_id: d.id, hostname: d.hostname, ...more } });

function execOutputTooLarge(maxBytes: number = MAX_RPC_REPLY_BYTES) {
  return {
    error: `the command ran, but its output (stdout and stderr together) is larger than the ${maxBytes / (1024 * 1024)} MiB one call can carry, `
      + 'so it was not returned. Sending the call again runs the command again. Redirect the output to a file '
      + '(`cmd > /tmp/out.log 2>&1`) and read it in parts.',
    code: 'output_too_large',
    max_bytes: maxBytes,
  };
}

async function loadRelease(c: any): Promise<{ app?: AppRow; d?: DeploymentRow; auth: AuthCtx }> {
  const { app, auth } = await loadApp(c);
  if (!app) return { auth };
  const [d] = await db.select().from(appDeployments).where(and(eq(appDeployments.id, c.req.param('d')), eq(appDeployments.appId, app.id))).limit(1);
  return { app, d, auth };
}

/** A release's whole log, as the worker kept it. */
const buildLogOf = async (d: DeploymentRow): Promise<string> => logText(await readLog(d.id));

/** The caller named a VM that is not one of those that serve the app now. */
const noSuchVm = (vms: ServingVm[]) => ({ error: 'no VM of this app that serves it now has this id', code: 'vm_not_found', vms: vms.map((v) => v.id) });

/** The app's secrets, its live release's and its own as they are now, or null when one cannot be read. */
export function appSecrets(app: AppRow, live: DeploymentRow | null): string[] | null {
  try { return [...secretsOf(live?.envSnapshot, live?.buildEnv, app.runtimeEnv, app.buildEnv), ...sourceSecrets(live?.source), ...sourceSecrets(app.source)]; }
  catch { return null; }
}
/** What the live VM printed. Nothing keeps that, so its secrets are taken out here. */
function withoutSecrets(text: string, app: AppRow, live: DeploymentRow | null): string {
  const secrets = appSecrets(app, live);
  return secrets ? redact(text, secrets) : NOT_SHOWN;
}

/**
 * The release a rollback goes to: the one named, else the one that served
 * before the code now live. A rollback counts as the release it restored, so
 * rolling back twice goes back two releases (it used to return to the bad one).
 */
async function rollbackTarget({ app, tx }: Acting, want: { to_release?: number; to_deployment_id?: string }): Promise<DeploymentRow | undefined> {
  const ofApp = eq(appDeployments.appId, app.id);
  if (want.to_deployment_id) return (await tx.select().from(appDeployments).where(and(ofApp, eq(appDeployments.id, want.to_deployment_id))).limit(1))[0];
  if (want.to_release !== undefined) return (await tx.select().from(appDeployments).where(and(ofApp, eq(appDeployments.seq, want.to_release))).limit(1))[0];
  let at = await liveRelease(app, tx);
  for (let i = 0; at?.rollbackOf && i < 50; i++) {
    const [of] = await tx.select().from(appDeployments).where(and(ofApp, eq(appDeployments.id, at.rollbackOf))).limit(1);
    // Too old to be kept, so whatever served before it is gone too. Going to a newer one would be a guess.
    if (!of) return undefined;
    at = of;
  }
  const rows = await tx.select().from(appDeployments).where(and(ofApp, eq(appDeployments.status, 'superseded'), isNull(appDeployments.rollbackOf),
    ...(at ? [sqlExpr`${appDeployments.seq} < ${at.seq}`] : []))).orderBy(desc(appDeployments.seq)).limit(50);
  return rows.find((d) => deploymentView(d).can_rollback);
}

// ── stop, start, restart ──────────────────────────────────────────────────
// Each writes what the owner wants first, then acts on it. apps/monitor.ts
// carries on from what is written, so a control plane that dies in between
// leaves the app where its owner asked for it.

/** Decide `op` on the app and its live release as they are, and write it; the VM is asked after that. */
async function appOp<T>(c: any, op: string, decide: (x: Acting, d: DeploymentRow, auth: AuthCtx) => Promise<T>): Promise<{ app: AppRow; d: DeploymentRow; vms: Vm[]; auth: AuthCtx; out: T } | Response> {
  const g = gate(c); if (g) return g;
  const { app: found, auth } = await loadApp(c);
  if (!found) return c.json({ error: 'app not found' }, 404);
  const t = await act(found.id, async (x) => {
    const d = await liveRelease(x.app, x.tx);
    if (!d) return null;
    const vms = serving(await vmsOf(x.tx, x.app));
    return { vms, out: await decide(x, d, auth), app: x.app, d, auth };
  });
  if (!t) return c.json({ error: 'the app has no live release yet; deploy it first', code: 'no_release' }, 409);
  await audit(auth, `app.${op}`, found.id, c);
  return t;
}

async function stopApp(c: any): Promise<Response> {
  const t = await appOp(c, 'stop', async (x) => {
    await x.save({ stoppedAt: new Date() });
    const pending = await pendingIds(x.app.id, x.tx);
    await cancelPending(x, 'the app was stopped');
    await markUnknown(x.app.id, x.tx);
    return pending;
  });
  if (t instanceof Response) return t;
  const { app, d, out } = t;
  // A static site has none: its URL answers 503 app-stopped from now on.
  const stops = await Promise.all(t.vms.map(async ({ sandboxId: vm }) => {
    await platform.neverWakeOnVisit(d, vm);
    // From here a visit that was waking it cannot: its claim is taken back, or finds the app stopped.
    const down = await wanted(app.id, d) === 'down';
    if (down) await takeBackVisit(vm);
    if (!down) return null;
    return await platform.askToEnd(vm) ? platform.stopVm(d, vm) : 'asked' as const;
  }));
  const state = await refreshAppState(app.id);
  // Already down; or on its way up, woken just before: stopped as soon as it is. Or its program is still ending.
  if (stops.some((r) => r === 'asked' || (r && r.status >= 400))) await carryOut(app.id);
  // One it was being given beside those is deleted.
  await makeDue(d.id);
  return c.json({ id: app.id, op: 'stop', state, sandbox: stops.flatMap((r) => (r && r !== 'asked' && r.status < 400 ? [r.body] : []))[0] ?? null, ...await mayHaveRun(out) });
}

/** What the monitor is told of an app its owner wants up. A static site is up already: there is no VM to wait for. */
const comingUp = ({ app, tx }: Acting, cold = false) => (app.currentSandboxId ? markRestarting(app.id, tx, cold) : markLive(tx, { id: app.currentDeploymentId!, appId: app.id }, 0));

/** Beside an answer: what was asked for is done, with the code that is live. */
const sourceNotLive = (id: string) => ({ source_not_live: true, hint: `The app keeps the code it runs: its saved source is not live, and was not deployed with this. To deploy it: POST /v1/apps/${id}/deploy` });

async function startApp(c: any): Promise<Response> {
  const t = await appOp(c, 'start', async (x, d, auth) => {
    const { stoppedAt } = x.app;
    // Edited while it was stopped: what starts is the app as it is now.
    const code = await codeOf(x), kept = !!code?.kept;
    const edited = editedSince(d, kept ? { ...x.app, source: d.source } : x.app, x.shared);
    if (!edited) await admitAppVolumes(x.app.orgId, auth, mountsOf(d.source, releaseConfig(d, x.app)), x.tx); // a new release is asked as it is queued
    await x.save({ stoppedAt: null });
    await comingUp(x);
    return { stoppedAt, kept, next: edited ? await queueEdited(x, auth, d.createdBy, code) : stoppedAt && await startsEarly(d, x.app, x.tx) ? await restoreLive(x, d, auth) : null };
  });
  if (t instanceof Response) return t;
  const { app, d, vms, auth, out: { stoppedAt, next, kept } } = t, beside = kept ? sourceNotLive(app.id) : {};
  const deploying = (n: DeploymentRow) => c.json({ id: app.id, op: 'start', state: 'deploying', deployment: deploymentRef(n), ...beside }, 202);
  if (next) return deploying(next);
  // A static site has no VM to start: it serves from here on.
  if (d.siteId) return c.json({ id: app.id, op: 'start', state: await refreshAppState(app.id), sandbox: null, ...beside });
  /** Not started after all: stopped as it was, unless anything else was done to the app since this start. */
  const undo = () => act(app.id, async (x) => {
    if (x.app.updatedAt.getTime() !== app.updatedAt.getTime() || await pendingRelease(app.id, x.tx)) return;
    await x.save({ stoppedAt });
    await markUnknown(app.id, x.tx);
  });
  const starts = await Promise.all(vms.map(async (v) => {
    const vm = await platform.vmState(v.sandboxId);
    if (await wanted(app.id, d) !== 'up') throw movedOn();
    const r = vm.state === 'running' ? null : await platform.startVm(d, v.sandboxId);
    const gone = vm.state === 'gone' || r?.body?.code === 'sandbox_not_found' || r?.body?.code === 'sandbox_not_startable';
    return { v, r, gone, failed: !gone && !!r && r.status >= 400 && r.body?.code !== 'in_progress' };
  }));
  // Its VM is gone: boot the same release again from its template.
  if (!vms[0]?.perVm && (!vms.length || starts[0]!.gone)) {
    const again = await rebuild(app.id, d, auth).catch(async (e) => { await undo(); throw e; });
    if (again) return deploying(again);
  } else {
    for (const { v, gone } of starts) if (gone) await replace(app, d, v);
    await makeDue(d.id);
  }
  const failed = starts.find((s) => s.failed);
  if (failed && starts.every((s) => s.failed)) {
    const r = failed.r!;
    await undo();
    return c.json({ ...r.body, error: `the app could not be started: ${refusalText(r)}` }, r.status);
  }
  return c.json({ id: app.id, op: 'start', state: await refreshAppState(app.id), sandbox: starts.find((s) => s.r && !s.failed)?.r!.body ?? { id: app.currentSandboxId, state: 'running' }, ...beside });
}

/**
 * A cold restart: the VM is stopped without its memory and booted from its
 * disk. A start from the memory a stop keeps brings a crashed or wedged process
 * back exactly as it was. It runs the live release again, not edits saved since.
 * Of several VMs, one goes down at a time (apps/monitor.ts step).
 * An image from before an app could wait for its volumes is not booted again: the release is built again, beside what serves.
 */
async function restartApp(c: any): Promise<Response> {
  const t = await appOp(c, 'restart', async (x, d, auth) => {
    if (x.app.stoppedAt) return null;
    if (await startsEarly(d, x.app, x.tx)) return restoreLive(x, d, auth);
    await admitAppVolumes(x.app.orgId, auth, mountsOf(d.source, releaseConfig(d, x.app)), x.tx);
    await comingUp(x, true);
    return null;
  });
  if (t instanceof Response) return t;
  const { app, d } = t;
  const deploying = (n: DeploymentRow) => c.json({ id: app.id, op: 'restart', state: 'deploying', deployment: deploymentRef(n) }, 202);
  if (t.out) return deploying(t.out);
  if (app.stoppedAt) return c.json({ error: 'the app is stopped; start it', code: 'app_stopped' }, 409);
  // A static site has no process: it is serving, which is what a restart is asked for.
  if (d.siteId) return c.json({ id: app.id, op: 'restart', state: await refreshAppState(app.id), sandbox: null });
  if (!t.vms[0]?.perVm && (!t.vms.length || (await platform.vmState(t.vms[0]!.sandboxId)).state === 'gone')) {
    const next = await rebuild(app.id, d, t.auth);
    if (!next) throw movedOn();
    return deploying(next);
  }
  if (await wanted(app.id, d) !== 'up') throw movedOn();
  const r = await carryOut(app.id);
  if (r) {
    await markUnknown(app.id);
    return c.json({ ...r.body, error: `the app could not be restarted: ${refusalText(r)}` }, r.status);
  }
  return c.json({ id: app.id, op: 'restart', state: await refreshAppState(app.id) }, 202);
}
