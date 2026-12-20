// EXPERIMENTAL on-demand app deployment API (/v1/apps).
//
// An App = a persistent, edge-exposed VM built from a Docker image (or a build
// context), carrying deployment env, behind a STABLE name-based URL
// (<slug>.apps.<domain>), with blue-green build→boot→health→URL-flip→retire
// rollout. Handlers are THIN: validate → write apps/app_deployments → call the
// rollout state machine, which drives the real /v1/templates + /v1/sandboxes
// handlers in-process. No new build/boot/expose/proxy mechanism.
//
// ISOLATED + FLAG-GATED: mounted behind a gate that 404s when
// flags.apps_enabled is off (server.ts). Each handler re-checks appsEnabled
// (defense-in-depth). Nothing in the core imports this module. Delete the apps/
// dir + api/apps.ts + the wiring lines + the migration + the flag to remove.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { eq, and, desc, sql as sqlExpr } from 'drizzle-orm';
import { db } from '../db/client';
import { createHmac, timingSafeEqual } from 'crypto';
import { apps, appDeployments, gitConnections } from '../apps/schema';
import { sandboxes, templates } from '../db/schema';
import type { AppSource } from '../apps/schema';
import { EnvEditZ, EnvInZ, UnknownEnvKey, editEnv, maskEnv, sealEnv } from '../apps/env';
import { loopback, refusalText } from '../apps/loopback';
import { appsEnabled, orgMaxApps, cfgBool, K } from '../config';
import { encrypt, encryptJson } from '../secrets';
import { patAccount, connectionRepos, githubAppConfigured, githubAppSlug, exchangeOAuthCode, installationAccount, userHasInstallation } from '../apps/github';
import { audit as writeAudit } from '../audit';
import { orgScope } from './_helpers';
import { scopeAllows } from '../scopes';
import { deploy } from '../apps/rollout';
import { creditGateBlockReason } from '../billingGate';
import { isOverLimit } from '../spendLimits';
import { isUserOverLimit } from '../userSpendLimits';
import { authenticateRequest, type AuthCtx } from '../auth';
import { resolveAppsRootSecret } from '../bootSecrets';
import { FOREIGN_CONTEXT_KEY, buildContextKeyField, isForeignBuildContextKey } from '../buildContextKey';
import { imageRefZ } from '../imageRef';
import { floatingImageRefusal } from '../imageTag';

// ── source union. image requires a PINNED ref (no :latest etc.); the template
// build rejects floating tags too, but we surface it as a clean app error. ──
/** Days a deleted app's slug stays with the org that deleted it (see the create route). */
export const SLUG_HOLD_DAYS = 30;
const SourceZ = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('image'), image: imageRefZ }),
  // A key from /v1/templates/from-build/presign, minted for this org (buildContextKey.ts).
  z.object({ kind: z.literal('source'), context_s3_key: buildContextKeyField(), dockerfile: z.string().min(1).max(256).optional() }),
  // git: clone a PUBLIC repo (private auth is a later phase) + build it. subdir
  // scopes a monorepo package; dockerfile forces a path, else auto (Dockerfile
  // if present, otherwise nixpacks framework detection).
  z.object({
    kind: z.literal('git'),
    repo: z.string().min(1).max(512).regex(/^https?:\/\/.+/i, 'repo must be an http(s) git URL'),
    ref: z.string().min(1).max(200).optional(),
    subdir: z.string().max(200).regex(/^[^\0]*$/).optional(),
    dockerfile: z.string().min(1).max(256).optional(),
    // Private-repo access token (write-only). Encrypted at rest immediately;
    // the plaintext never touches the DB or any response.
    token: z.string().min(1).max(512).optional(),
    // OR a reusable git_connections row (PAT / GitHub App) — resolved to a token
    // at build time. Preferred over an inline token.
    connection_id: z.string().min(1).max(64).optional(),
  }),
]);

// Encrypt a git source's inline token → token_enc (write-only) before storage,
// so a PRIVATE-repo PAT is never persisted or echoed in plaintext. Idempotent
// for non-git / tokenless sources.
function sealSource(source: AppSource | undefined): AppSource | undefined {
  if (!source || source.kind !== 'git') return source;
  const { token, ...rest } = source as any;
  return token ? { ...rest, token_enc: encrypt(token) } : rest;
}
// Strip the encrypted token from a source before returning it (show has_token).
function maskSource(source: AppSource): any {
  if (source?.kind !== 'git') return source;
  const { token_enc, ...rest } = source as any;
  return { ...rest, has_token: !!token_enc };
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
  const acct = await installationAccount(installationId).catch(() => null);
  // One connection per (org, installation) — reuse if it already exists.
  const [existing] = await db.select().from(gitConnections)
    .where(and(eq(gitConnections.orgId, orgId), eq(gitConnections.installationId, installationId), sqlExpr`${gitConnections.deletedAt} IS NULL`)).limit(1);
  if (!existing) {
    await db.insert(gitConnections).values({
      id: `gc_${ulid()}`, orgId, provider: 'github', kind: 'github_app_installation',
      name: acct?.login ? `${acct.login} · GitHub` : 'GitHub', accountLogin: acct?.login ?? null,
      installationId, tokenEnc: null, createdBy: null,
    });
  }
  return c.html('<p>✓ GitHub connected. You can close this window.</p><script>setTimeout(()=>window.close(),400)</script>');
}

// The template build's own parser and 400 body (imageTag.ts): an untagged
// image is :latest, a registry port is not a tag (`localhost:5000/img` is
// untagged), and a digest pins.
const unpinnedImage = (source: { kind: string; image?: string } | undefined) =>
  source?.kind === 'image' && source.image !== undefined ? floatingImageRefusal(source.image) : null;

function appUrl(slug: string): string {
  const domain = (process.env.PT_SBX_DOMAIN ?? '').toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!domain) return '';
  const publicPort = parseInt(process.env.PT_SBX_PUBLIC_PORT ?? '443');
  // Browsers treat *.localhost as loopback and nothing terminates TLS there.
  const loopback = domain === 'localhost' || domain.endsWith('.localhost');
  const scheme = publicPort === 80 || loopback ? 'http' : 'https';
  const suffix = publicPort === 443 || publicPort === 80 ? '' : `:${publicPort}`;
  return `${scheme}://${slug}.apps.${domain}${suffix}/`;
}

function appView(a: typeof apps.$inferSelect, deployments?: typeof appDeployments.$inferSelect[]) {
  const { runtimeEnv, buildEnv, ...rest } = a;
  return {
    ...rest,
    // Plain values only, as this field always was; build_env says which are secret.
    buildEnv: Object.fromEntries(Object.entries(maskEnv(buildEnv)).flatMap(([k, v]) => v.secret ? [] : [[k, v.value]])),
    build_env: maskEnv(buildEnv),
    source: maskSource(a.source),
    url: appUrl(a.slug),
    runtime_env: maskEnv(runtimeEnv),
    ...(deployments ? {
      deployments: deployments.map((d) => ({ ...d, source: maskSource(d.source), envSnapshot: undefined, env_snapshot: maskEnv(d.envSnapshot) })),
    } : {}),
  };
}

async function audit(auth: AuthCtx, action: string, resourceId: string, c: any) {
  await writeAudit(c, action, { resourceType: 'app', resourceId, sync: true });
}

// ── git push-to-deploy webhook (Vercel/Qovery style) ────────────────────────
// Per-app secret DERIVED (no storage/migration) from a server root secret + the
// app id. The user pastes it into their GitHub repo's webhook; GitHub signs each
// push with it and we verify the HMAC over the raw body. Root: EDGE_HINT_SECRET,
// else ADMIN_TOKEN; never a published literal.
const WEBHOOK_ROOT = resolveAppsRootSecret();
function gitWebhookSecret(appId: string): string {
  return createHmac('sha256', WEBHOOK_ROOT).update('app-git-webhook:' + appId).digest('hex').slice(0, 32);
}
function gitWebhookInfo(a: typeof apps.$inferSelect) {
  if ((a.source as AppSource)?.kind !== 'git') return undefined;
  return { path: `/v1/apps/${a.id}/git-push`, secret: gitWebhookSecret(a.id), content_type: 'application/json', events: ['push'] };
}

// The spend gates a push must pass, because nothing else on its path asks them
// (security review M5). This route sits before the /v1 middleware, so the
// tombstone / suspension / hard-limit / per-user-cap checks in server.ts never
// run; deploy() then drives the template and sandbox routes through an
// in-process loopback that skips every middleware as well, and the create
// handler's credit gate only fires after the template build has already run.
// Same verdicts and codes as server.ts and the sandbox create handler. The
// per-user cap is the app creator's: a push is that member's standing "deploy
// on push" instruction, and the one they could no longer issue through POST
// /v1/apps/:id/deploy once capped. Fail-open like every one of these gates.
// Refused, not queued: GitHub records the delivery as failed and does not
// retry it, so nothing loops.
async function gitPushSpendRefusal(app: typeof apps.$inferSelect): Promise<{ status: 402 | 403 | 410; body: { error: string; code: string } } | null> {
  // tombstone, suspension and the prepaid-credit check in one round trip
  // (allowlist scoping and the internal-org exemption live inside it).
  const reason = await creditGateBlockReason(app.orgId);
  if (reason === 'org_deleted') return { status: 410, body: { error: 'this organization has been deleted', code: 'organization_deleted' } };
  if (reason === 'org_suspended') return { status: 403, body: { error: 'this organization is suspended', code: 'organization_suspended' } };
  if (isOverLimit(app.orgId)) {
    return { status: 402, body: { error: 'usage limit reached — raise it under Billing → Limits or wait for the period to reset', code: 'usage_limit_exceeded' } };
  }
  if (app.createdBy && isUserOverLimit(app.orgId, app.createdBy)) {
    return { status: 402, body: { error: "the app creator's personal spend cap for this period is reached", code: 'user_usage_limit_exceeded' } };
  }
  if (reason === 'insufficient_credits') {
    return { status: 402, body: { error: 'insufficient credits — add credits to deploy', code: 'insufficient_credits' } };
  }
  return null;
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

const gitPushTooLarge = (c: any) =>
  c.json({ error: 'request body too large', code: 'payload_too_large', max_bytes: GIT_PUSH_MAX_BYTES }, 413);

// PUBLIC handler (no auth middleware — registered before it in server.ts).
// GitHub authenticates via the X-Hub-Signature-256 HMAC over the raw body. On a
// push to the app's tracked branch we kick a blue-green redeploy (URL never drops).
export async function handleGitPush(c: any): Promise<Response> {
  if (!cfgBool(K.APPS_ENABLED)) return c.json({ error: 'no such route', code: 'not_found' }, 404);
  const id = c.req.param('id');
  const [app] = await db.select().from(apps).where(and(eq(apps.id, id), sqlExpr`${apps.deletedAt} IS NULL`)).limit(1);
  if (!app || !appsEnabled(app.orgId) || (app.source as AppSource)?.kind !== 'git') return c.json({ error: 'no such app', code: 'not_found' }, 404);
  const read = await readGitPushBody(c.req.raw, gitWebhookSecret(app.id));
  if (!read.ok) return gitPushTooLarge(c);
  const sig = c.req.header('x-hub-signature-256') || '';
  const expected = 'sha256=' + read.hmacHex;
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return c.json({ error: 'bad signature' }, 401);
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
  const push = pushTarget(payload, (app.source as { ref?: string }).ref);
  if (push.ignored) return c.json({ ok: true, ignored: push.ignored });
  const branch = push.branch;
  const refused = await gitPushSpendRefusal(app);
  if (refused) {
    console.warn(`[apps] webhook redeploy ${app.id} refused for org ${app.orgId}: ${refused.body.code}`);
    return c.json(refused.body, refused.status);
  }
  // Deploy as the app owner (org-scoped, same as a normal redeploy).
  const auth = { orgId: app.orgId, role: 'org', userId: null, apiKeyId: 'git-webhook' } as unknown as AuthCtx;
  void deploy(auth, app.id).catch((e) => console.warn(`[apps] webhook redeploy ${app.id} failed: ${e?.message ?? e}`));
  return c.json({ ok: true, deploying: true, branch: branch || null });
}

// Defense-in-depth gate — even though server.ts 404s the whole namespace when
// the flag is off, re-check per request so a misconfigured mount can't leak.
function gate(c: any): Response | null {
  const auth = c.get('auth') as AuthCtx;
  if (!appsEnabled(auth.orgId)) return c.json({ error: 'no such route', code: 'not_found' }, 404);
  return null;
}

async function loadApp(c: any): Promise<{ app: typeof apps.$inferSelect | undefined; auth: AuthCtx; id: string }> {
  const auth = c.get('auth') as AuthCtx;
  const id = c.req.param('id');
  const [app] = await db.select().from(apps).where(and(
    eq(apps.id, id), orgScope(auth, apps), sqlExpr`${apps.deletedAt} IS NULL`,
  )).limit(1);
  return { app, auth, id };
}

const CreateBody = z.object({
  slug: z.string().min(1).max(63, 'at most 63 characters (it is one DNS label)')
    .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, 'lowercase letters, digits and hyphens, starting and ending with a letter or digit'),
  name: z.string().max(128).optional(),
  source: SourceZ.optional(),
  port: z.number().int().min(1).max(65535),
  health_path: z.string().min(1).max(512).default('/'),
  build_env: EnvInZ.optional(),
  runtime_env: EnvInZ.optional(),
  cpu: z.number().int().min(1).max(16).optional(),
  ram_mb: z.number().int().min(128).max(32768).optional(),
  disk_gb: z.number().int().min(1).max(100).optional(),
  region: z.string().min(1).max(64).optional(),
});

export const appsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .post('/', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth');
    const body = CreateBody.parse(await c.req.json());
    const unpinned = unpinnedImage(body.source);
    if (unpinned) return c.json(unpinned, 400);
    if (body.source?.kind === 'source' && isForeignBuildContextKey(auth, body.source.context_s3_key)) return c.json(FOREIGN_CONTEXT_KEY, 400);

    // Per-org live-app quota.
    if (auth.role !== 'admin') {
      const [{ count }] = await db.execute(sqlExpr`
        SELECT count(*)::int AS count FROM apps WHERE org_id = ${auth.orgId} AND deleted_at IS NULL`) as any[];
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
    // Racy by construction (two orgs claiming the same new slug in the same
    // instant both pass this check), but lookupAppRoute fails closed on an
    // ambiguous slug, so the race degrades to "neither routes" rather than
    // "the wrong one routes". A global unique index is the durable fix and
    // wants its own expand-only migration.
    // A slug another org DELETED stays theirs for SLUG_HOLD_DAYS: its
    // <slug>.apps.<domain> sits in their links, OAuth redirect URIs and
    // webhook registrations elsewhere, and a new owner claiming it at once
    // would receive that traffic (review 2026-11-16).
    const [taken] = await db.execute(sqlExpr`
      SELECT org_id FROM apps
       WHERE slug = lower(${body.slug}) AND org_id <> ${auth.orgId}
         AND (deleted_at IS NULL OR deleted_at > now() - make_interval(days => ${SLUG_HOLD_DAYS}))
       LIMIT 1`) as any[];
    if (taken) {
      return c.json({ error: `slug '${body.slug}' is already in use`, code: 'slug_taken' }, 409);
    }

    const id = `app_${ulid()}`;
    try {
      await db.insert(apps).values({
        id, orgId: auth.orgId, slug: body.slug, name: body.name ?? null,
        source: (sealSource(body.source) ?? { kind: 'image', image: '' }) as AppSource,
        buildEnv: sealEnv(body.build_env),
        runtimeEnv: sealEnv(body.runtime_env),
        port: body.port, healthPath: body.health_path,
        cpu: body.cpu ?? null, ramMb: body.ram_mb ?? null, diskGb: body.disk_gb ?? null,
        region: body.region ?? null,
        state: 'created', createdBy: auth.userId ?? null,
      });
    } catch (e: any) {
      if (e?.code === '23505') return c.json({ error: `slug '${body.slug}' already in use in this org`, code: 'slug_taken' }, 409);
      throw e;
    }
    await audit(auth, 'app.create', id, c);

    // Deploy #1 when a source was given. ?wait_for_state=live blocks until the
    // rollout finishes; otherwise it runs in the background.
    if (body.source) {
      const wait = c.req.query('wait_for_state') === 'live';
      if (wait) {
        const dpl = await deploy(auth, id);
        const [app] = await db.select().from(apps).where(eq(apps.id, id)).limit(1);
        return c.json({ ...appView(app!), deployment: { id: dpl.id, seq: dpl.seq, status: dpl.status, error: dpl.errorMessage } }, dpl.status === 'live' ? 201 : 502);
      }
      void deploy(auth, id).catch((e) => console.warn(`[apps] deploy#1 ${id} failed: ${e?.message ?? e}`));
    }
    const [app] = await db.select().from(apps).where(eq(apps.id, id)).limit(1);
    return c.json(appView(app!), 201);
  })

  .get('/', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth');
    const rows = await db.select().from(apps).where(and(orgScope(auth, apps), sqlExpr`${apps.deletedAt} IS NULL`))
      .orderBy(desc(apps.createdAt)).limit(200);
    return c.json(rows.map((a) => appView(a)));
  })

  // ── Git connections (org-level, reusable across apps) ─────────────────────
  // A connection is a stored credential — a PAT, or a GitHub App installation.
  // A git app references one via source.connection_id; the actual clone token is
  // resolved FRESH at build time (PAT decrypt / App installation-token mint).
  // Static '/connections' outranks the '/:id' param route in Hono's router.
  .post('/connections', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth');
    const body = z.object({
      name: z.string().max(128).optional(),
      token: z.string().min(1).max(512),          // PAT (fine-grained github_pat_ or classic ghp_)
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
      .orderBy(desc(gitConnections.createdAt)).limit(100);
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
    // DESTROY(app-delete): git_connections, not sandboxes.
    await db.update(gitConnections).set({ deletedAt: new Date() }).where(eq(gitConnections.id, cid));
    await audit(auth, 'git_connection.delete', cid, c);
    return c.json({ id: cid, deleted: true });
  })

  // Repo picker: list what this connection can reach.
  .get('/connections/:cid/repos', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth');
    const cid = c.req.param('cid');
    const [conn] = await db.select().from(gitConnections).where(and(eq(gitConnections.id, cid), orgScope(auth, gitConnections), sqlExpr`${gitConnections.deletedAt} IS NULL`)).limit(1);
    if (!conn) return c.json({ error: 'connection not found' }, 404);
    try { return c.json({ repos: await connectionRepos(conn) }); }
    catch (e: any) { return c.json({ error: `could not list repos: ${String(e?.message ?? e)}`, code: 'github_error' }, 502); }
  })

  // Zero-friction "Connect GitHub": returns the App install URL (opened in a
  // popup by the FE). GitHub redirects back to the public /github/callback,
  // which stores the installation connection for this org.
  .get('/github/install', async (c) => {
    const g = gate(c); if (g) return g;
    const auth = c.get('auth');
    if (!githubAppConfigured() || !githubAppSlug()) return c.json({ error: 'GitHub App not configured on this instance', code: 'github_app_unconfigured' }, 400);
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
    const hook = gitWebhookInfo(app);
    const auth = c.get('auth') as AuthCtx;
    const canWrite = !Array.isArray(auth.scopes) || scopeAllows(auth.scopes, 'apps', 'write');
    return c.json({ ...appView(app, deployments), git_webhook: hook && !canWrite ? { ...hook, secret: null } : hook });
  })

  // PATCH — edit name/env/shape. An env change triggers a redeploy (v1: always
  // correct; a running VM's boot-time env is immutable).
  .patch('/:id', async (c) => {
    const g = gate(c); if (g) return g;
    const { app, auth } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    const body = z.object({
      name: z.string().max(128).nullable().optional(),
      runtime_env: EnvEditZ.optional(),
      build_env: EnvEditZ.optional(),
      health_path: z.string().min(1).max(512).optional(),
      cpu: z.number().int().min(1).max(16).nullable().optional(),
      ram_mb: z.number().int().min(128).max(32768).nullable().optional(),
      disk_gb: z.number().int().min(1).max(100).nullable().optional(),
    }).parse(await c.req.json());
    const set: Record<string, unknown> = { updatedAt: new Date() };
    let needsRedeploy = false;
    if (body.name !== undefined) set.name = body.name;
    if (body.health_path !== undefined) { set.healthPath = body.health_path; needsRedeploy = true; }
    if (body.cpu !== undefined) { set.cpu = body.cpu; needsRedeploy = true; }
    if (body.ram_mb !== undefined) { set.ramMb = body.ram_mb; needsRedeploy = true; }
    if (body.disk_gb !== undefined) { set.diskGb = body.disk_gb; needsRedeploy = true; }
    try {
      if (body.build_env !== undefined) { set.buildEnv = editEnv(app.buildEnv, body.build_env); needsRedeploy = true; }
      if (body.runtime_env !== undefined) { set.runtimeEnv = editEnv(app.runtimeEnv, body.runtime_env); needsRedeploy = true; }
    } catch (e) {
      if (e instanceof UnknownEnvKey) return c.json({ error: e.message, code: 'env_key_not_stored', key: e.key }, 400);
      throw e;
    }
    await db.update(apps).set(set).where(eq(apps.id, app.id));
    await audit(auth, 'app.update', app.id, c);
    if (needsRedeploy && app.currentSandboxId) {
      const wait = c.req.query('wait_for_state') === 'live';
      if (wait) { const dpl = await deploy(auth, app.id); return c.json({ redeployed: true, deployment: { id: dpl.id, seq: dpl.seq, status: dpl.status, error: dpl.errorMessage } }); }
      void deploy(auth, app.id).catch((e) => console.warn(`[apps] redeploy ${app.id} failed: ${e?.message ?? e}`));
    }
    const [updated] = await db.select().from(apps).where(eq(apps.id, app.id)).limit(1);
    return c.json({ ...appView(updated!), redeploy_queued: needsRedeploy && !!app.currentSandboxId });
  })

  .delete('/:id', async (c) => {
    const g = gate(c); if (g) return g;
    const { app, auth } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    // DESTROY(app-delete): the apps row; the backing sandbox is detached, not tombstoned, here.
    await db.update(apps).set({ deletedAt: new Date(), state: 'stopped', currentSandboxId: null, updatedAt: new Date() }).where(eq(apps.id, app.id));
    // Tear down the live VM (best-effort — reconciler reaps a leak).
    if (app.currentSandboxId) {
      const { sandboxesRoute } = await import('./sandboxes');
      // DESTROY(app-delete-vm): the owner deleted the app; its live VM goes with it.
      await loopback(sandboxesRoute, auth, 'DELETE', `/${app.currentSandboxId}`).catch(() => {});
    }
    // Reap the app's per-deployment templates (each a multi-GB rootfs kept as a
    // rollback target). With the app gone there's nothing to roll back to, so
    // leaving them would leak storage. Best-effort; DELETE deprecates + GCs CAS.
    const tpls = await db.selectDistinct({ templateId: appDeployments.templateId }).from(appDeployments)
      .where(eq(appDeployments.appId, app.id));
    const { templatesRoute } = await import('./templates');
    for (const { templateId } of tpls) {
      if (templateId) await loopback(templatesRoute, auth, 'DELETE', `/${templateId}`).catch(() => {});
    }
    await audit(auth, 'app.delete', app.id, c);
    return c.json({ id: app.id, state: 'deleted' });
  })

  // Trigger a new release (blue-green). Optional {source} overrides the app's.
  .post('/:id/deploy', async (c) => {
    const g = gate(c); if (g) return g;
    const { app, auth } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    const body = z.object({ source: SourceZ.optional() }).parse(await c.req.json().catch(() => ({})));
    const unpinned = unpinnedImage(body.source);
    if (unpinned) return c.json(unpinned, 400);
    if (body.source?.kind === 'source' && isForeignBuildContextKey(auth, body.source.context_s3_key)) return c.json(FOREIGN_CONTEXT_KEY, 400);
    const sealed = sealSource(body.source);
    if (sealed) await db.update(apps).set({ source: sealed as AppSource, updatedAt: new Date() }).where(eq(apps.id, app.id));
    await audit(auth, 'app.deploy', app.id, c);
    const wait = c.req.query('wait_for_state') === 'live';
    if (wait) { const dpl = await deploy(auth, app.id, { source: sealed }); return c.json({ id: dpl.id, seq: dpl.seq, status: dpl.status, error: dpl.errorMessage }, dpl.status === 'live' ? 200 : 502); }
    void deploy(auth, app.id, { source: sealed }).catch((e) => console.warn(`[apps] deploy ${app.id} failed: ${e?.message ?? e}`));
    return c.json({ queued: true }, 202);
  })

  .get('/:id/deployments', async (c) => {
    const g = gate(c); if (g) return g;
    const { app } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    const rows = await db.select().from(appDeployments).where(eq(appDeployments.appId, app.id))
      .orderBy(desc(appDeployments.seq)).limit(200);
    return c.json(rows.map((d) => ({ ...d, source: maskSource(d.source), envSnapshot: undefined, env_snapshot: maskEnv(d.envSnapshot) })));
  })

  .get('/:id/deployments/:d', async (c) => {
    const g = gate(c); if (g) return g;
    const { app } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    const [d] = await db.select().from(appDeployments).where(and(
      eq(appDeployments.id, c.req.param('d')), eq(appDeployments.appId, app.id))).limit(1);
    if (!d) return c.json({ error: 'deployment not found' }, 404);
    // Surface the BUILD logs (clone/nixpacks/podman/rootfs output) for this
    // release — Vercel-style build output. Stored on the deployment's template.
    let build_logs = '';
    if (d.templateId) {
      const [t] = await db.select({ logs: templates.buildLogs }).from(templates).where(eq(templates.id, d.templateId)).limit(1);
      build_logs = t?.logs ?? '';
    }
    return c.json({ ...d, source: maskSource(d.source), envSnapshot: undefined, env_snapshot: maskEnv(d.envSnapshot), build_logs });
  })

  // Roll back to a prior deployment's retained template + env (skips build).
  .post('/:id/rollback', async (c) => {
    const g = gate(c); if (g) return g;
    const { app, auth } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    const body = z.object({ to_release: z.number().int().optional(), to_deployment_id: z.string().optional() }).parse(await c.req.json().catch(() => ({})));
    // Resolve target: explicit id, else by seq, else the newest superseded one.
    let target = body.to_deployment_id
      ? (await db.select().from(appDeployments).where(and(eq(appDeployments.id, body.to_deployment_id), eq(appDeployments.appId, app.id))).limit(1))[0]
      : body.to_release != null
        ? (await db.select().from(appDeployments).where(and(eq(appDeployments.appId, app.id), eq(appDeployments.seq, body.to_release))).limit(1))[0]
        : (await db.select().from(appDeployments).where(and(eq(appDeployments.appId, app.id), eq(appDeployments.status, 'superseded'))).orderBy(desc(appDeployments.seq)).limit(1))[0];
    if (!target || !target.templateId) return c.json({ error: 'no rollback target with a built template', code: 'no_rollback_target' }, 409);
    await audit(auth, 'app.rollback', app.id, c);
    const wait = c.req.query('wait_for_state') === 'live';
    if (wait) { const dpl = await deploy(auth, app.id, { reuseDeploymentId: target.id }); return c.json({ id: dpl.id, seq: dpl.seq, status: dpl.status, rolled_back_to: target.seq, error: dpl.errorMessage }, dpl.status === 'live' ? 200 : 502); }
    void deploy(auth, app.id, { reuseDeploymentId: target.id }).catch((e) => console.warn(`[apps] rollback ${app.id} failed: ${e?.message ?? e}`));
    return c.json({ queued: true, rolling_back_to: target.seq }, 202);
  })

  .post('/:id/stop', (c) => appSbxOp(c, 'stop'))
  .post('/:id/start', (c) => appSbxOp(c, 'start'))
  .post('/:id/restart', (c) => appSbxOp(c, 'restart'))

  // Best-effort log tail from inside the guest.
  .get('/:id/logs', async (c) => {
    const g = gate(c); if (g) return g;
    const { app } = await loadApp(c);
    if (!app) return c.json({ error: 'app not found' }, 404);
    if (!app.currentSandboxId) return c.json({ error: 'app has no live VM' }, 409);
    const [sbx] = await db.select({ state: sandboxes.state }).from(sandboxes).where(eq(sandboxes.id, app.currentSandboxId)).limit(1);
    if (sbx?.state !== 'running') return c.json({ error: 'app VM not running', state: sbx?.state }, 409);
    const lines = Math.min(Math.max(parseInt(c.req.query('lines') ?? '200'), 1), 2000);
    const { execInvm } = await import('../invmAgent');
    try {
      const r = await execInvm(app.currentSandboxId, ['sh', '-c', `(cat /var/log/pt-app.log 2>/dev/null; dmesg 2>/dev/null) | tail -n ${lines}`], 15000);
      return c.json({ logs: String((r as any)?.stdout ?? ''), exit_code: (r as any)?.exit_code });
    } catch (e: any) {
      return c.json({ error: 'log fetch failed', detail: String(e?.message ?? e) }, 502);
    }
  });

// stop/start/restart the app's live VM by driving the sandbox route in-process.
async function appSbxOp(c: any, op: 'stop' | 'start' | 'restart'): Promise<Response> {
  const g = gate(c); if (g) return g;
  const { app, auth } = await loadApp(c);
  if (!app) return c.json({ error: 'app not found' }, 404);
  if (!app.currentSandboxId) return c.json({ error: 'app has no live VM' }, 409);
  const { sandboxesRoute } = await import('./sandboxes');
  const call = (path: string) => loopback(sandboxesRoute, auth, 'POST', `/${app.currentSandboxId}${path}`);
  await audit(auth, `app.${op}`, app.id, c);
  if (op === 'restart') {
    // Without its memory: a stop keeps it by default, and a start from that
    // image brought a crashed or wedged process back exactly as it was.
    const stopped = await call('/stop?memory=discard&wait_for_state=stopped');
    if (stopped.status >= 400 && stopped.body?.code !== 'sandbox_not_running') {
      return c.json({ error: `the app could not be stopped: ${refusalText(stopped)}`, code: stopped.body?.code ?? 'restart_failed' }, stopped.status);
    }
  }
  const r = await call(op === 'stop' ? '/stop' : '/start?wait_for_state=running');
  if (r.status >= 400) return c.json({ ...r.body, error: refusalText(r) }, r.status);
  return c.json({ id: app.id, op, sandbox: r.body }, r.status as any);
}
