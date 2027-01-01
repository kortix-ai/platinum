// Runners: the label catalog, linking a runner GitHub App installation to an
// org, the org's repositories, and the org's runner VMs and spawn failures
// (which the controller, runners/controller.ts, writes). api/runners.ts is the
// HTTP shell.
//
// Linking never trusts GitHub's setup redirect. Its `installation_id` is a
// query parameter anyone can type, so an installation is linked only when the
// installer's own GitHub token (from the redirect's OAuth code) lists it, and
// that user administers every repository it grants. The `state` only ties the
// round trip to the org and user that started it, for 30 minutes.

import { createHmac, timingSafeEqual } from 'crypto';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import type { DbTx } from '../db/global';
import { orgSpecLimits } from '../config';
import type { AuthCtx } from '../auth';
import { GitHubError } from '../github/client';
import {
  runnerAbuseFlags, runnerInstallations, runnerJobs, runnerRepos, runnerRuns, runnerSpawnFailures, runnerStickyLeases, runnerVms,
} from './schema';
import { CANONICAL_LABELS, billingNote, catalogEntry, parseLabel } from './labels';
import { quotedPrices } from '../billingFinalize';
import { readyRunnerTemplates } from './image';
import { labelUsage, repoActivity } from './insights';
import { LIVE_STATES, isPendingId } from './vm';
import { renameTestHistory } from './tests/history';
import {
  administeredRepoIds, forgetRunnerToken, getInstallation, installationRepos, PAGE, runnerAppOAuth, runnerAppSlug,
  userCanAccessInstallation, userTokenForCode, type GhInstallation, type GhRepo,
  AppKeyError,
} from './github';

export class RunnerError extends Error {
  /** `extra`: more fields for the error body (a migration refusal's settings_url). */
  constructor(public status: number, public code: string, message: string, public extra?: Record<string, unknown>) { super(message); }
}

export const STATE_TTL_MS = 30 * 60_000;

/** Who may change an org's runner setup: an org owner or admin, or a platform admin. */
export function canManageRunners(auth: AuthCtx): boolean {
  if (auth.role === 'host' || auth.role === 'cache') return false;
  return auth.role === 'admin' || auth.orgRole === 'owner' || auth.orgRole === 'admin';
}

// ── labels ─────────────────────────────────────────────────────────────────

/** Every label with its machine, price and availability, and the org's jobs on it over 7 days. */
export async function labelCatalog(auth: AuthCtx) {
  const limits = orgSpecLimits(auth.orgId);
  const prices = quotedPrices();
  const [ready, used] = await Promise.all([readyRunnerTemplates(), labelUsage(auth.orgId)]);
  return {
    labels: CANONICAL_LABELS.map((name) => {
      const l = parseLabel(name)!, u = used.get(name);
      return { ...catalogEntry(l, limits, prices, ready.has(l.image)), jobs_7d: u?.jobs ?? 0, queue_p50_ms: u?.queueP50Ms ?? null };
    }),
    billing_note: billingNote(prices.storage > 0),
  };
}

// ── runner VMs ─────────────────────────────────────────────────────────────

const RECENT_VMS = 50;
const FAILURE_WINDOW_MS = 24 * 60 * 60_000;
const MAX_FAILURES = 200;
const iso = (d: Date | null) => d?.toISOString() ?? null;

function vmView(v: typeof runnerVms.$inferSelect) {
  return {
    runner_name: v.runnerName, sandbox_id: isPendingId(v.sandboxId) ? null : v.sandboxId, repo: v.repo, label: v.label,
    state: v.state, job_id: v.jobId, reason: v.reason, spawn_why: v.spawnWhy,
    decided_at: iso(v.decidedAt), created_at: v.createdAt.toISOString(), create_requested_at: iso(v.createRequestedAt),
    running_at: iso(v.runningAt), ready_at: iso(v.readyAt), busy_at: iso(v.busyAt), finished_at: iso(v.finishedAt),
    held_at: iso(v.heldAt), hold_until: iso(v.holdUntil),
  };
}

/** The org's live runner VMs, newest first, then the most recent finished ones. */
export async function listVms(auth: AuthCtx) {
  const [live, finished] = await Promise.all([
    db.select().from(runnerVms).where(and(eq(runnerVms.orgId, auth.orgId), inArray(runnerVms.state, LIVE_STATES)))
      .orderBy(desc(runnerVms.createdAt)),
    db.select().from(runnerVms).where(and(eq(runnerVms.orgId, auth.orgId), notInArray(runnerVms.state, LIVE_STATES)))
      .orderBy(desc(runnerVms.createdAt)).limit(RECENT_VMS),
  ]);
  const vms = [...live, ...finished];
  const jobIds = [...new Set(vms.map((v) => v.jobId).filter((id): id is number => id != null))];
  const jobs = jobIds.length === 0 ? [] : await db.select({
    id: runnerJobs.id, workflow: runnerJobs.workflow, name: runnerJobs.name, htmlUrl: runnerJobs.htmlUrl, headBranch: runnerJobs.headBranch,
  }).from(runnerJobs).where(and(eq(runnerJobs.orgId, auth.orgId), inArray(runnerJobs.id, jobIds)));
  const byId = new Map(jobs.map((j) => [j.id, j]));
  return {
    vms: vms.map((v) => {
      const j = v.jobId == null ? undefined : byId.get(v.jobId);
      return { ...vmView(v), job: j ? { workflow: j.workflow, name: j.name, url: j.htmlUrl, branch: j.headBranch } : null };
    }),
  };
}

/** Spawns that produced no runner in the last 24 hours, and labels the org's jobs could not get, newest first. */
export async function listSpawnFailures(auth: AuthCtx) {
  const rows = await db.select().from(runnerSpawnFailures).where(and(
    eq(runnerSpawnFailures.orgId, auth.orgId), gt(runnerSpawnFailures.failedAt, new Date(Date.now() - FAILURE_WINDOW_MS)),
  )).orderBy(desc(runnerSpawnFailures.failedAt)).limit(MAX_FAILURES);
  return {
    failures: rows.map((f) => ({
      id: f.id, failed_at: f.failedAt.toISOString(), repo: f.repo, label: f.label, job_id: f.jobId,
      sandbox_id: f.sandboxId, attempts: f.attempts, reason: f.reason,
    })),
  };
}

// ── install state ──────────────────────────────────────────────────────────

type State = { o: string; u: string; e: number };

// Keyed by the App's OAuth client secret: the flow cannot run without it, and
// rotating it voids every state in flight.
function stateMac(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(`runners-install:${payload}`).digest('base64url');
}

export function signState(orgId: string, userId: string, secret: string, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ o: orgId, u: userId, e: now + STATE_TTL_MS } satisfies State)).toString('base64url');
  return `${payload}.${stateMac(payload, secret)}`;
}

export function verifyState(state: string, secret: string, now = Date.now()): State | null {
  const i = state.lastIndexOf('.');
  if (i <= 0) return null;
  const payload = state.slice(0, i);
  const want = Buffer.from(stateMac(payload, secret)), got = Buffer.from(state.slice(i + 1));
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const s = JSON.parse(Buffer.from(payload, 'base64url').toString()) as State;
    return typeof s.o === 'string' && typeof s.u === 'string' && typeof s.e === 'number' && s.e > now ? s : null;
  } catch { return null; }
}

// ── installations ──────────────────────────────────────────────────────────

const forbidden = () => new RunnerError(403, 'forbidden', 'only an org owner or admin can change runners');

function oauthOrThrow() {
  const oauth = runnerAppOAuth();
  if (!oauth || !runnerAppSlug()) {
    throw new RunnerError(503, 'runners_unconfigured', 'installing the runner GitHub App is not configured on this deployment (runners.github_app_slug, runners.github_app_client_id, runners.github_app_client_secret)');
  }
  return oauth;
}

/** The GitHub install URL, carrying a state bound to this org and user. */
export function startInstall(auth: AuthCtx): { url: string; expires_at: string } {
  if (!canManageRunners(auth)) throw forbidden();
  if (!auth.userId) throw new RunnerError(403, 'forbidden', 'installing the GitHub App needs a signed-in user, not an API key');
  const { clientSecret } = oauthOrThrow();
  const now = Date.now();
  const state = signState(auth.orgId, auth.userId, clientSecret, now);
  return {
    url: `https://github.com/apps/${encodeURIComponent(runnerAppSlug())}/installations/new?state=${encodeURIComponent(state)}`,
    expires_at: new Date(now + STATE_TTL_MS).toISOString(),
  };
}

export type InstallCallback = { installation_id?: number; code?: string; state: string; setup_action?: string };

/** GitHub's setup redirect, relayed by the browser of the user who started the install. */
export async function completeInstall(auth: AuthCtx, cb: InstallCallback) {
  if (!canManageRunners(auth)) throw forbidden();
  const { clientSecret } = oauthOrThrow();
  const s = verifyState(cb.state, clientSecret);
  if (!s || s.u !== auth.userId) {
    throw new RunnerError(400, 'invalid_state', 'this install link expired or was started by someone else: start again from Platinum');
  }
  if (s.o !== auth.orgId) throw new RunnerError(400, 'invalid_state', 'this install was started in another org: switch to it and start again');
  // An org owner on GitHub has to approve the install first; it arrives later.
  if (cb.setup_action === 'request') return { requested: true as const };
  const installationId = cb.installation_id;
  if (!installationId) throw new RunnerError(400, 'bad_request', 'installation_id is required');
  if (!cb.code) {
    throw new RunnerError(400, 'no_authorization_code', 'GitHub did not confirm who installed the App (no authorization code): turn on "Request user authorization (OAuth) during installation" on the runner GitHub App, then install again');
  }

  const [linked] = await db.select().from(runnerInstallations).where(eq(runnerInstallations.installationId, installationId)).limit(1);
  // Linked elsewhere is only said to an installer GitHub vouches for
  // (linkInstallation refuses it), so the answer is no probe of other orgs.
  if (linked?.orgId === auth.orgId) return { linked: true as const, installation_id: installationId, account: linked.accountLogin, repos: await repoCount(auth.orgId, installationId) };

  const code = cb.code;
  const userToken = await userSide('your authorization', () => userTokenForCode(code));
  if (!userToken) throw new RunnerError(403, 'not_verified', 'GitHub refused the authorization code: install again from Platinum');
  const { inst, granted } = await verifyInstaller(userToken, installationId);
  const repos = await linkInstallation(auth, inst, granted);
  return { linked: true as const, installation_id: installationId, account: inst.account.login, repos };
}

const alreadyLinked = (id: number) =>
  new RunnerError(409, 'installation_linked_elsewhere', `installation ${id} is already linked to another Platinum org`);

/** Asked as the App: a GitHub failure here is about the installation, not the user. */
async function appSide<T>(installationId: number, f: () => Promise<T>): Promise<T> {
  try { return await f(); } catch (e) {
    if (e instanceof GitHubError && e.status === 404) throw new RunnerError(404, 'not_found', `GitHub does not know installation ${installationId} for this App`);
    if (e instanceof GitHubError) throw new RunnerError(502, 'github_error', `could not read installation ${installationId} from GitHub: ${e.message}`);
    if (e instanceof AppKeyError) throw new RunnerError(503, 'runners_misconfigured', e.message);
    throw e;
  }
}

/** Asked about the installer: null when GitHub refuses them, and a failure is never taken for a refusal or an answer. */
async function userSide<T>(what: string, f: () => Promise<T>): Promise<T | null> {
  try { return await f(); } catch (e) {
    if (e instanceof GitHubError && [401, 403, 404].includes(e.status)) return null;
    if (e instanceof GitHubError) throw new RunnerError(502, 'github_error', `could not read ${what} from GitHub: ${e.message}`);
    throw e;
  }
}

/**
 * The installer may claim the installation: their token lists it, and they
 * administer every repository it grants (so a member of a GitHub org cannot
 * claim an install covering repositories they only read).
 */
async function verifyInstaller(userToken: string, installationId: number): Promise<{ inst: GhInstallation; granted: GhRepo[] }> {
  if (!(await userSide('your installations', () => userCanAccessInstallation(userToken, installationId)))) {
    throw new RunnerError(403, 'not_verified', `your GitHub account cannot access installation ${installationId}: install the App yourself, or ask an owner of that GitHub account to`);
  }
  const inst = await appSide(installationId, () => getInstallation(installationId));
  // A suspended installation lists no repositories to check against.
  if (inst.suspended_at) throw new RunnerError(409, 'installation_suspended', `installation ${installationId} is suspended on GitHub: unsuspend it, then link it`);
  const granted = await appSide(installationId, () => installationRepos(installationId));
  if (!granted.length) throw new RunnerError(403, 'not_verified', `installation ${installationId} grants no repositories yet: choose some on GitHub, then link it`);
  const mine = await userSide(`your access to installation ${installationId}`, () => administeredRepoIds(userToken, installationId));
  if (!mine) throw new RunnerError(403, 'not_verified', `your GitHub account cannot list installation ${installationId}'s repositories: an owner of that GitHub account must link it`);
  const others = granted.filter((r) => !mine.has(r.id)).length;
  if (others) {
    throw new RunnerError(403, 'not_verified', `your GitHub account is not an admin of ${others} of the ${granted.length} repositories installation ${installationId} grants: an owner of that GitHub account must link it`);
  }
  return { inst, granted };
}

/**
 * Claim the installation for the caller's org and take in its repositories, both or neither: one linked
 * without them reads as done when the install is tried again. Never moves one another org holds.
 */
async function linkInstallation(auth: AuthCtx, inst: GhInstallation, granted: GhRepo[]): Promise<number> {
  const row = {
    installationId: inst.id, orgId: auth.orgId, accountLogin: inst.account.login, accountId: inst.account.id ?? null,
    accountType: inst.account.type || 'Organization', repositorySelection: inst.repository_selection ?? null,
    linkMethod: 'verified', linkedBy: auth.userId ?? null, linkedAt: new Date(), suspendedAt: null,
  };
  const g: Grant = { installationId: inst.id, accountType: row.accountType, accountId: row.accountId };
  await db.transaction(async (tx) => {
    const won = await tx.insert(runnerInstallations).values(row)
      .onConflictDoUpdate({
        target: runnerInstallations.installationId,
        set: {
          accountLogin: row.accountLogin, accountId: row.accountId, accountType: row.accountType,
          repositorySelection: row.repositorySelection, linkMethod: row.linkMethod, linkedBy: row.linkedBy,
          linkedAt: row.linkedAt, suspendedAt: null,
        },
        // Another org may have linked it since the check in completeInstall.
        setWhere: eq(runnerInstallations.orgId, auth.orgId),
      })
      .returning({ orgId: runnerInstallations.orgId });
    if (!won.length) throw alreadyLinked(inst.id);
    await grantRepos(tx, auth.orgId, g, granted);
    await ungrantRepos(tx, auth.orgId, g.installationId, { except: granted.map((r) => r.full_name) });
  });
  return granted.length;
}

export async function listInstallations(auth: AuthCtx) {
  // Counted in one grouped read of the org's repositories: a correlated
  // subquery in the select list renders the outer columns unqualified, which
  // then bind to the inner table and count every repository there is.
  const [rows, counts] = await Promise.all([
    db.select().from(runnerInstallations).where(eq(runnerInstallations.orgId, auth.orgId)).orderBy(asc(runnerInstallations.installationId)),
    db.select({
      installationId: runnerRepos.installationId,
      repos: sql<number>`count(*)::int`,
      enabled: sql<number>`count(*) FILTER (WHERE ${runnerRepos.enabled})::int`,
    }).from(runnerRepos).where(and(eq(runnerRepos.orgId, auth.orgId), isNotNull(runnerRepos.installationId)))
      .groupBy(runnerRepos.installationId),
  ]);
  const by = new Map(counts.map((c) => [c.installationId, c]));
  return {
    installations: rows.map((i) => ({
      installation_id: i.installationId, account_login: i.accountLogin, account_type: i.accountType,
      repository_selection: i.repositorySelection, link_method: i.linkMethod, linked_at: i.linkedAt.toISOString(),
      suspended_at: i.suspendedAt?.toISOString() ?? null,
      repos: by.get(i.installationId)?.repos ?? 0, enabled_repos: by.get(i.installationId)?.enabled ?? 0,
    })),
  };
}

// ── repositories ───────────────────────────────────────────────────────────

type Grant = { installationId: number; accountType: string; accountId: number | null };
type Ex = typeof db | DbTx;
const CHUNK = 500;

/**
 * A repository is GitHub's repository id; its name is only what its rows
 * carry. Every row of the org whose id GitHub now reports under another name
 * takes that name, with everything that names it (jobs, runs, runner VMs,
 * spawn failures, a suspension's saved list), so a rename keeps the row's
 * switch and history. A row already under the new name belongs to no
 * repository GitHub still calls that (a name names one repository at a
 * time). When it has another repository's id it is parked (parkRepo) with its
 * history, which never merges into the renamed one; without an id it is
 * absorbed, its history merging. Rows go through a placeholder name first so
 * repositories can swap names. History moved takes the repository's id.
 */
export async function carryRenames(ex: Ex, orgId: string, repos: Pick<GhRepo, 'id' | 'full_name'>[]): Promise<void> {
  const to = new Map<number, string>();
  for (const r of repos) if (typeof r.id === 'number') to.set(r.id, r.full_name);
  if (!to.size) return;
  const rows = await ex.select({ fullName: runnerRepos.fullName, repoId: runnerRepos.repoId, installationId: runnerRepos.installationId })
    .from(runnerRepos).where(and(eq(runnerRepos.orgId, orgId), inArray(runnerRepos.repoId, [...to.keys()]))).for('update');
  const moving: { id: number; from: string; to: string }[] = [];
  const stale: { from: string; to: string; id: number }[] = [];
  for (const [id, name] of to) {
    const mine = rows.filter((r) => r.repoId === id);
    if (!mine.length) continue;
    // The row to keep: one already under the name, else a granted one.
    const keep = mine.find((r) => r.fullName === name) ?? mine.find((r) => r.installationId !== null) ?? mine[0]!;
    if (keep.fullName !== name) moving.push({ id, from: keep.fullName, to: name });
    for (const r of mine) if (r !== keep) stale.push({ from: r.fullName, to: name, id });
  }
  if (!moving.length && !stale.length) return;
  const placeholder = (id: number) => `#${id}`;            // no GitHub name has a '#'
  for (const m of moving) await renameRepoEverywhere(ex, orgId, m.from, placeholder(m.id), { id: m.id });
  for (const s of stale) await absorbRepo(ex, orgId, s.from, s.to, s.id);
  for (const m of moving) {
    if (!await parkIfAnother(ex, orgId, m.to, m.id)) await absorbRepo(ex, orgId, m.to, null);
    await renameRepoEverywhere(ex, orgId, placeholder(m.id), m.to);
  }
}

/**
 * The row at `name` belongs to another repository than `id` (it carries
 * another id): it is parked, so `name` is free for `id`, and nothing of it
 * becomes `id`'s. True when it was.
 */
async function parkIfAnother(ex: Ex, orgId: string, name: string, id: number): Promise<boolean> {
  const [at] = await ex.select({ repoId: runnerRepos.repoId }).from(runnerRepos)
    .where(and(eq(runnerRepos.orgId, orgId), eq(runnerRepos.fullName, name))).limit(1);
  if (!at || at.repoId === null || at.repoId === id) return false;
  await parkRepo(ex, orgId, name, at.repoId, id);
  return true;
}

/** The name a repository's row is parked under when another repository takes its name: no GitHub name has a '~'. */
export const parkedName = (name: string, repoId: number) => `${name}~${repoId}`;

/**
 * Park repository `repoId`'s row at `name`, with its history, as
 * `name~<repoId>`: GitHub now gives `name` to another repository (`keep`,
 * whose own rows under the name stay). The parked row keeps its switch and
 * installation; GitHub's next report of `repoId` under any name renames it
 * there by id (carryRenames).
 */
async function parkRepo(ex: Ex, orgId: string, name: string, repoId: number, keep: number): Promise<void> {
  const to = parkedName(name, repoId);
  const [taken] = await ex.select({ n: runnerRepos.fullName }).from(runnerRepos)
    .where(and(eq(runnerRepos.orgId, orgId), eq(runnerRepos.fullName, to))).limit(1);
  if (taken) await ex.delete(runnerRepos).where(and(eq(runnerRepos.orgId, orgId), eq(runnerRepos.fullName, name)));
  else await ex.update(runnerRepos).set({ fullName: to }).where(and(eq(runnerRepos.orgId, orgId), eq(runnerRepos.fullName, name)));
  await renameHistory(ex, orgId, name, to, { id: repoId, keep });
  console.warn(`[runners] ${orgId}: ${name} is repository ${keep} on GitHub now; repository ${repoId}'s row there is parked as ${to}`);
}

type Move = { id?: number | null; keep?: number };

/** Every row naming repository `from` (and the row itself) now names `to`. */
async function renameRepoEverywhere(ex: Ex, orgId: string, from: string, to: string, m: Move = {}): Promise<void> {
  await ex.update(runnerRepos).set({ fullName: to }).where(and(eq(runnerRepos.orgId, orgId), eq(runnerRepos.fullName, from)));
  await renameHistory(ex, orgId, from, to, m);
}

/**
 * Rows naming `from` now name `to`. `id`: the repository they are, filled in
 * where a row has none. `keep`: rows already recorded for that repository
 * are another repository's and stay.
 */
async function renameHistory(ex: Ex, orgId: string, from: string, to: string, m: Move = {}): Promise<void> {
  const fill = m.id != null ? sql`COALESCE(repo_id, ${m.id})` : sql`repo_id`;
  for (const t of [runnerJobs, runnerRuns, runnerVms, runnerSpawnFailures, runnerStickyLeases, runnerAbuseFlags]) {
    await ex.update(t).set({ repo: to, repoId: fill }).where(and(eq(t.orgId, orgId), eq(t.repo, from),
      m.keep != null ? sql`${t.repoId} IS DISTINCT FROM ${m.keep}` : undefined));
  }
  // A disk is unique by (org, name, key) and by (org, id, key): one that would
  // collide stays where it is (the repository's disk is found by id).
  await ex.execute(sql`
    UPDATE runner_sticky_disks d SET repo = ${to},
      repo_id = CASE WHEN d.repo_id IS NULL AND ${m.id ?? null}::bigint IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM runner_sticky_disks o WHERE o.org_id = d.org_id AND o.repo_id = ${m.id ?? null}::bigint AND o.key = d.key)
        THEN ${m.id ?? null}::bigint ELSE d.repo_id END
    WHERE d.org_id = ${orgId} AND d.repo = ${from}
      ${m.keep != null ? sql`AND d.repo_id IS DISTINCT FROM ${m.keep}` : sql``}
      AND NOT EXISTS (SELECT 1 FROM runner_sticky_disks o WHERE o.org_id = d.org_id AND o.repo = ${to} AND o.key = d.key)`);
  await renameTestHistory(ex, orgId, from, to);
  await ex.update(runnerInstallations)
    .set({ suspendedRepos: sql`array_replace(${runnerInstallations.suspendedRepos}, ${from}, ${to})` })
    .where(and(eq(runnerInstallations.orgId, orgId), sql`${from} = ANY(${runnerInstallations.suspendedRepos})`));
}

/**
 * Drop the stale row `name`; its history follows to `into` (null: it stays
 * under `name`, for the repository about to take that name). A suspension
 * forgets it, so unsuspending never switches on the repository taking its name.
 */
async function absorbRepo(ex: Ex, orgId: string, name: string, into: string | null, id?: number): Promise<void> {
  const gone = await ex.delete(runnerRepos).where(and(eq(runnerRepos.orgId, orgId), eq(runnerRepos.fullName, name)))
    .returning({ fullName: runnerRepos.fullName });
  if (!gone.length) return;
  await ex.update(runnerInstallations)
    .set({ suspendedRepos: sql`array_remove(${runnerInstallations.suspendedRepos}, ${name})` })
    .where(and(eq(runnerInstallations.orgId, orgId), sql`${name} = ANY(${runnerInstallations.suspendedRepos})`));
  if (into) await renameHistory(ex, orgId, name, into, { id });
}

/**
 * Make the org's repositories for an (unsuspended) installation exactly
 * `granted`. A repository new to the installation starts enabled; one it
 * already served keeps its switch, under whatever name GitHub now gives it
 * (carryRenames). One it no longer
 * grants is disabled and loses the installation, and stays for its history.
 */
async function applyGrant(orgId: string, g: Grant, granted: GhRepo[]): Promise<number> {
  await db.transaction(async (tx) => {
    await grantRepos(tx, orgId, g, granted);
    await ungrantRepos(tx, orgId, g.installationId, { except: granted.map((r) => r.full_name) });
  });
  return granted.length;
}

/** The installation grants these repositories (applyGrant's rule for each); `enabled` is what a new one starts as. */
async function grantRepos(ex: Ex, orgId: string, g: Grant, repos: GhRepo[], enabled = true): Promise<void> {
  await carryRenames(ex, orgId, repos);
  // A row at a granted name that carries another repository's id is that
  // repository's (deleted, or renamed while this side was not told): parked,
  // never overwritten with the new id, so its history, disk and switch stay its own.
  const ids = new Map(repos.filter((r) => typeof r.id === 'number').map((r) => [r.full_name, r.id]));
  for (let i = 0; i < repos.length; i += CHUNK) {
    const names = repos.slice(i, i + CHUNK).map((r) => r.full_name);
    const taken = await ex.select({ fullName: runnerRepos.fullName, repoId: runnerRepos.repoId }).from(runnerRepos)
      .where(and(eq(runnerRepos.orgId, orgId), inArray(runnerRepos.fullName, names), isNotNull(runnerRepos.repoId)));
    for (const t of taken) {
      const id = ids.get(t.fullName);
      if (id !== undefined && t.repoId !== id) await parkRepo(ex, orgId, t.fullName, t.repoId!, id);
    }
  }
  const now = new Date();
  for (let i = 0; i < repos.length; i += CHUNK) {
    await ex.insert(runnerRepos).values(repos.slice(i, i + CHUNK).map((r) => ({
      orgId, fullName: r.full_name, repoId: r.id ?? null, ownerId: r.owner?.id ?? g.accountId,
      ownerType: r.owner?.type || g.accountType, private: r.private ?? true, defaultBranch: r.default_branch ?? null,
      installationId: g.installationId, enabled, addedAt: now,
    }))).onConflictDoUpdate({
      target: [runnerRepos.orgId, runnerRepos.fullName],
      set: {
        enabled: sql`CASE WHEN ${runnerRepos.installationId} IS DISTINCT FROM excluded.installation_id THEN excluded.enabled ELSE ${runnerRepos.enabled} END`,
        installationId: sql`excluded.installation_id`,
        private: sql`excluded.private`,
        ownerType: sql`excluded.owner_type`,
        // A row's id is never replaced by name (parkIfAnother moved any other repository's row away).
        repoId: sql`COALESCE(${runnerRepos.repoId}, excluded.repo_id)`,
        ownerId: sql`COALESCE(excluded.owner_id, ${runnerRepos.ownerId})`,
        defaultBranch: sql`COALESCE(excluded.default_branch, ${runnerRepos.defaultBranch})`,
      },
    });
  }
}

/** The installation no longer grants these (`names`), or all but these (`except`): disabled and unlinked, kept for history. */
async function ungrantRepos(ex: Ex, orgId: string, installationId: number, which: { names: string[] } | { except: string[] }): Promise<number> {
  if ('names' in which && !which.names.length) return 0;
  const rows = await ex.update(runnerRepos).set({ enabled: false, installationId: null }).where(and(
    eq(runnerRepos.orgId, orgId), eq(runnerRepos.installationId, installationId),
    'names' in which ? inArray(runnerRepos.fullName, which.names)
      : which.except.length ? notInArray(runnerRepos.fullName, which.except) : undefined,
  )).returning({ fullName: runnerRepos.fullName });
  return rows.length;
}

async function repoCount(orgId: string, installationId: number): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(runnerRepos)
    .where(and(eq(runnerRepos.orgId, orgId), eq(runnerRepos.installationId, installationId)));
  return r?.n ?? 0;
}

function repoView(r: typeof runnerRepos.$inferSelect) {
  return {
    full_name: r.fullName, repo_id: r.repoId, private: r.private, default_branch: r.defaultBranch,
    installation_id: r.installationId, enabled: r.enabled, added_at: r.addedAt.toISOString(),
    sticky_disk: r.stickyDisk, debug_hold_minutes: r.debugHoldMinutes,
  };
}

/** The org's repositories, enabled first, each with its jobs over 7 days. */
export async function listRepos(auth: AuthCtx) {
  const [rows, activity] = await Promise.all([
    db.select().from(runnerRepos).where(eq(runnerRepos.orgId, auth.orgId)).orderBy(desc(runnerRepos.enabled), asc(runnerRepos.fullName)),
    repoActivity(auth.orgId),
  ]);
  return {
    repos: rows.map((r) => {
      const a = activity.get(r.fullName);
      return { ...repoView(r), jobs_7d: a?.jobs ?? 0, last_job_at: a?.lastJobAt ?? null };
    }),
  };
}

/**
 * Re-read one installation's repositories from GitHub and apply them. Returns
 * why it was left as it was, or null: whatever fails here is this
 * installation's alone, and the caller goes on to the next. A list of several
 * pages that would take a grant away is read a second time (applyRereads);
 * without that second read nothing changes.
 */
async function refreshInstallation(i: LinkedInstallation): Promise<string | null> {
  const read = async () => {
    try { return await installationRepos(i.installationId); }
    catch (e) { return e instanceof GitHubError || e instanceof AppKeyError ? e.message : `GitHub could not be reached (${(e as Error)?.name ?? 'error'})`; }
  };
  const granted = await read();
  if (typeof granted === 'string') return granted;
  try {
    const served = granted.length > PAGE ? await reposServed(i) : [];
    if (!served.some(notIn(granted))) { await applyGrant(i.orgId, grantOf(i), granted); return null; }
    const again = await read();
    if (typeof again === 'string') return again;
    await applyRereads(i, served, granted, again);
    return null;
  } catch (e: any) {
    // A database error's message holds the statement and its values: only its code is told.
    return `its repositories could not be saved (${e?.cause?.code ?? e?.code ?? e?.name ?? 'error'})`;
  }
}

type Served = Pick<typeof runnerRepos.$inferSelect, 'repoId' | 'fullName'>;
const reposServed = (i: LinkedInstallation, ex: Ex = db) =>
  ex.select({ repoId: runnerRepos.repoId, fullName: runnerRepos.fullName }).from(runnerRepos)
    .where(and(eq(runnerRepos.orgId, i.orgId), eq(runnerRepos.installationId, i.installationId)));

const notIn = (list: GhRepo[]) => {
  const ids = new Set(list.map((r) => r.id)), names = new Set(list.map((r) => r.full_name));
  return (r: Served) => r.repoId === null ? !names.has(r.fullName) : !ids.has(r.repoId);
};

/**
 * Apply a list read twice. When one repository leaves and another arrives
 * between two pages the count stays the same, and one that moved across the
 * pages is in neither: so only what both reads lack loses its grant. What is
 * granted, and under which name, is the second read's alone. A repository a
 * webhook unlinked, moved or renamed since `served` was read stays as the
 * webhook left it, and one it added is not taken away.
 */
async function applyRereads(i: LinkedInstallation, served: Served[], first: GhRepo[], second: GhRepo[]): Promise<void> {
  await db.transaction(async (tx) => {
    const now = new Set((await reposServed(i, tx).for('update')).map((r) => `${r.repoId} ${r.fullName}`));
    const changed = served.filter((r) => !now.has(`${r.repoId} ${r.fullName}`));
    const ids = new Set(changed.map((r) => r.repoId)), names = new Set(changed.filter((r) => r.repoId === null).map((r) => r.fullName));
    // Before the grants, while each row still has the name it was served under.
    const gone = served.filter((r) => !changed.includes(r)).filter(notIn(first)).filter(notIn(second));
    await ungrantRepos(tx, i.orgId, i.installationId, { names: gone.map((r) => r.fullName) });
    await grantRepos(tx, i.orgId, grantOf(i), second.filter((r) => !ids.has(r.id) && !names.has(r.full_name)));
  });
}

/**
 * Every linked, unsuspended installation of the org re-read and applied. One
 * that could not be is reported and left as it was; the others still sync.
 */
export async function syncRepos(auth: AuthCtx) {
  if (!canManageRunners(auth)) throw forbidden();
  const insts = await db.select().from(runnerInstallations).where(eq(runnerInstallations.orgId, auth.orgId));
  const errors: { installation_id: number; error: string }[] = [];
  for (const i of insts) {
    if (i.suspendedAt) continue;
    const error = await refreshInstallation(i);
    if (error) errors.push({ installation_id: i.installationId, error });
  }
  return { ...(await listRepos(auth)), errors };
}

/** Why each installation failed the last reconcile pass: the same reason is logged once. */
const failing = new Map<number, string>();

/**
 * Every org's linked, unsuspended installations re-read from GitHub and
 * applied, as syncRepos does for one org: the backstop for deliveries that
 * never came (a repository granted, removed or renamed while the webhook was
 * down). One installation that could not be is reported, logged when its
 * reason is new, and left as it was. Region leader, every 15 minutes
 * (maintenance.ts).
 */
export async function reconcileInstallations(): Promise<{ installations: number; errors: { installation_id: number; error: string }[] }> {
  const insts = await db.select().from(runnerInstallations).where(isNull(runnerInstallations.suspendedAt));
  const errors: { installation_id: number; error: string }[] = [];
  let n = 0;
  for (const i of insts) {
    const error = await refreshInstallation(i);
    if (!error) { n++; failing.delete(i.installationId); continue; }
    errors.push({ installation_id: i.installationId, error });
    if (failing.get(i.installationId) !== error) console.warn(`[runners] installation ${i.installationId} was not re-read from GitHub, its repositories stay as they were: ${error}`);
    failing.set(i.installationId, error);
  }
  for (const id of failing.keys()) if (!insts.some((i) => i.installationId === id)) failing.delete(id);
  return { installations: n, errors };
}

/** A repository's runner settings; any left out stay as they are. */
export type RepoSettings = { enabled?: boolean; stickyDisk?: boolean; debugHoldMinutes?: number };

/**
 * The name may differ from the stored one in case. Two rows can differ only
 * in case (a repository deleted on GitHub, then made again as another), so
 * the exact name wins, and with no exact name nothing is changed.
 */
export async function updateRepo(auth: AuthCtx, fullName: string, set: RepoSettings) {
  if (!canManageRunners(auth)) throw forbidden();
  const enabled = set.enabled === true;
  const named = await db.select({ repo: runnerRepos, suspendedAt: runnerInstallations.suspendedAt }).from(runnerRepos)
    .leftJoin(runnerInstallations, eq(runnerInstallations.installationId, runnerRepos.installationId))
    .where(and(eq(runnerRepos.orgId, auth.orgId), sql`lower(${runnerRepos.fullName}) = lower(${fullName})`));
  const r = named.length > 1 ? named.find((n) => n.repo.fullName === fullName) : named[0];
  if (!r && named.length) {
    throw new RunnerError(409, 'repo_ambiguous', `more than one repository has this name in another case: use the exact name, one of ${named.map((n) => n.repo.fullName).sort().join(', ')}`);
  }
  if (!r) throw new RunnerError(404, 'not_found', 'repository not found');
  if (enabled && r.repo.installationId === null) {
    throw new RunnerError(409, 'repo_not_granted', `${r.repo.fullName} is not in a linked installation of the runner GitHub App: grant it on GitHub, then sync`);
  }
  if (enabled && r.suspendedAt) throw new RunnerError(409, 'installation_suspended', 'the installation granting this repository is suspended on GitHub');
  const [row] = await db.update(runnerRepos).set({
    ...(set.enabled !== undefined ? { enabled: set.enabled } : {}),
    ...(set.stickyDisk !== undefined ? { stickyDisk: set.stickyDisk } : {}),
    ...(set.debugHoldMinutes !== undefined ? { debugHoldMinutes: set.debugHoldMinutes } : {}),
  })
    .where(and(eq(runnerRepos.orgId, auth.orgId), eq(runnerRepos.fullName, r.repo.fullName))).returning();
  return repoView(row!);
}


// ── what GitHub reports ────────────────────────────────────────────────────
//
// The webhook's half of the installation lifecycle (runners/webhooks.ts),
// for installations already linked; GitHub's news of one no org linked
// changes nothing. Each runs inside the delivery's transaction.
//
//   suspended  suspended_at set, its enabled repositories switched off and
//              remembered in suspended_repos, so unsuspending restores those
//              (by name: carryRenames rewrites the list with every rename)
//   deleted    the row is gone; its repositories stay for their history,
//              disabled and without an installation
//
// A repository GitHub stops granting (removed, or deleted on GitHub) is that
// last rule for the one repository, as in applyGrant.

export type LinkedInstallation = typeof runnerInstallations.$inferSelect;

const grantOf = (i: LinkedInstallation): Grant => ({ installationId: i.installationId, accountType: i.accountType, accountId: i.accountId });

/** The installation's row when an org has linked it, else null. */
export async function linkedInstallation(installationId: number, ex: Ex = db): Promise<LinkedInstallation | null> {
  const [i] = await ex.select().from(runnerInstallations).where(eq(runnerInstallations.installationId, installationId)).limit(1);
  return i ?? null;
}

/** GitHub now grants these repositories too (and may report a new repository selection). */
export async function reposGranted(tx: DbTx, i: LinkedInstallation, repos: GhRepo[], selection?: string | null): Promise<number> {
  if (selection && selection !== i.repositorySelection) {
    await tx.update(runnerInstallations).set({ repositorySelection: selection }).where(eq(runnerInstallations.installationId, i.installationId));
  }
  // Nothing switches on while the installation is suspended.
  await grantRepos(tx, i.orgId, grantOf(i), repos, !i.suspendedAt);
  return repos.length;
}

/** GitHub no longer grants these repositories: found by id, so one renamed since it was last heard of is still found. */
export async function reposUngranted(tx: DbTx, i: LinkedInstallation, repos: GhRepo[]): Promise<number> {
  if (!repos.length) return 0;
  const rows = await tx.select({ fullName: runnerRepos.fullName }).from(runnerRepos).where(and(
    eq(runnerRepos.orgId, i.orgId), eq(runnerRepos.installationId, i.installationId),
    or(inArray(runnerRepos.repoId, repos.map((r) => r.id)),
      and(isNull(runnerRepos.repoId), inArray(runnerRepos.fullName, repos.map((r) => r.full_name)))),
  ));
  return ungrantRepos(tx, i.orgId, i.installationId, { names: rows.map((r) => r.fullName) });
}

export async function suspendInstallation(tx: DbTx, i: LinkedInstallation, at: Date): Promise<boolean> {
  const [won] = await tx.update(runnerInstallations).set({ suspendedAt: at })
    .where(and(eq(runnerInstallations.installationId, i.installationId), isNull(runnerInstallations.suspendedAt)))
    .returning({ id: runnerInstallations.installationId });
  if (!won) return false;
  const off = await tx.update(runnerRepos).set({ enabled: false })
    .where(and(eq(runnerRepos.orgId, i.orgId), eq(runnerRepos.installationId, i.installationId), eq(runnerRepos.enabled, true)))
    .returning({ fullName: runnerRepos.fullName });
  await tx.update(runnerInstallations).set({ suspendedRepos: off.map((r) => r.fullName) })
    .where(eq(runnerInstallations.installationId, i.installationId));
  forgetRunnerToken(i.installationId);
  return true;
}

export async function unsuspendInstallation(tx: DbTx, i: LinkedInstallation): Promise<boolean> {
  const [cur] = await tx.select({ suspendedAt: runnerInstallations.suspendedAt, names: runnerInstallations.suspendedRepos })
    .from(runnerInstallations).where(eq(runnerInstallations.installationId, i.installationId)).for('update');
  if (!cur?.suspendedAt) return false;
  if (cur.names.length) {
    // Only those it still grants: one removed while suspended stays off.
    await tx.update(runnerRepos).set({ enabled: true }).where(and(
      eq(runnerRepos.orgId, i.orgId), eq(runnerRepos.installationId, i.installationId), inArray(runnerRepos.fullName, cur.names),
    ));
  }
  await tx.update(runnerInstallations).set({ suspendedAt: null, suspendedRepos: [] })
    .where(eq(runnerInstallations.installationId, i.installationId));
  return true;
}

/** Uninstalled on GitHub: forget the installation, keep its repositories' history. */
export async function unlinkInstallation(tx: DbTx, i: LinkedInstallation): Promise<number> {
  const off = await ungrantRepos(tx, i.orgId, i.installationId, { except: [] });
  await tx.delete(runnerInstallations).where(eq(runnerInstallations.installationId, i.installationId));
  forgetRunnerToken(i.installationId);
  return off;
}

/** The org's row for a GitHub repository: by its id, else (a row from before ids were known) by name. */
async function repoRow(tx: DbTx, orgId: string, repoId: number, name: string | null) {
  const [byId] = await tx.select().from(runnerRepos)
    .where(and(eq(runnerRepos.orgId, orgId), eq(runnerRepos.repoId, repoId)))
    // The granted row first, should a stale one share the id.
    .orderBy(sql`${runnerRepos.installationId} IS NULL`).limit(1).for('update');
  if (byId || !name) return byId ?? null;
  const [byName] = await tx.select().from(runnerRepos)
    .where(and(eq(runnerRepos.orgId, orgId), eq(runnerRepos.fullName, name), isNull(runnerRepos.repoId))).limit(1).for('update');
  return byName ?? null;
}

/**
 * Renamed or transferred on GitHub: the org's row, and everything that names
 * the repository, take the new name (carryRenames, through grantRepos). The
 * installation that reported it is the one that grants it now (GitHub only
 * tells installations that can see the repository), by applyGrant's rule.
 * `from` is the old name GitHub reports, for a row with no repository id
 * yet. Returns the old name, or null when the org has no such repository.
 */
export async function repoRenamed(tx: DbTx, i: LinkedInstallation, repo: GhRepo, from: string | null): Promise<string | null> {
  const row = await repoRow(tx, i.orgId, repo.id, from);
  if (!row) return null;
  if (row.repoId === null) {
    await tx.update(runnerRepos).set({ repoId: repo.id })
      .where(and(eq(runnerRepos.orgId, i.orgId), eq(runnerRepos.fullName, row.fullName)));
  }
  await grantRepos(tx, i.orgId, grantOf(i), [repo], !i.suspendedAt);
  return row.fullName;
}

/**
 * The installation's account renamed on GitHub (installation_target.renamed):
 * the installation takes the new login, and the repositories it grants under
 * the old owner take the new one, with everything that names them
 * (carryRenames). The controller registers an organization's runners under
 * the login, so it follows at once. Returns the repositories renamed.
 */
export async function accountRenamed(tx: DbTx, i: LinkedInstallation, login: string, from: string | null): Promise<number> {
  const old = (from || i.accountLogin).toLowerCase();
  await tx.update(runnerInstallations).set({ accountLogin: login }).where(eq(runnerInstallations.installationId, i.installationId));
  if (old === login.toLowerCase()) return 0;
  const rows = await tx.select({ fullName: runnerRepos.fullName, repoId: runnerRepos.repoId }).from(runnerRepos)
    .where(and(eq(runnerRepos.orgId, i.orgId), eq(runnerRepos.installationId, i.installationId),
      sql`lower(split_part(${runnerRepos.fullName}, '/', 1)) = ${old}`)).for('update');
  const renamed = (name: string) => `${login}/${name.slice(name.indexOf('/') + 1)}`;
  await carryRenames(tx, i.orgId, rows.filter((r) => r.repoId !== null).map((r) => ({ id: r.repoId!, full_name: renamed(r.fullName) })));
  for (const r of rows.filter((x) => x.repoId === null)) {
    const [taken] = await tx.select({ n: runnerRepos.fullName }).from(runnerRepos)
      .where(and(eq(runnerRepos.orgId, i.orgId), eq(runnerRepos.fullName, renamed(r.fullName)))).limit(1);
    if (!taken) await renameRepoEverywhere(tx, i.orgId, r.fullName, renamed(r.fullName));
  }
  return rows.length;
}

/** Deleted on GitHub: the installation no longer grants it. */
export async function repoDeleted(tx: DbTx, i: LinkedInstallation, repo: GhRepo): Promise<boolean> {
  const row = await repoRow(tx, i.orgId, repo.id, repo.full_name);
  return !!row && (await ungrantRepos(tx, i.orgId, i.installationId, { names: [row.fullName] })) > 0;
}
