// The deploy worker: claims one release that is due, does one short step of it,
// and gives it back with the time it is next due.
//
// Built like vol/source/service.ts: Postgres is the queue, a claim is a lease
// (FOR UPDATE SKIP LOCKED), every write is fenced on the claim that makes it,
// and the region leader's loop picks up what a dead control plane held. It
// differs in one way: a build takes minutes and is another machine's work, so a
// claim never waits for one. It looks, writes down what it saw, and yields.
//
// Any step can be interrupted anywhere and run again:
//   - a template and a VM are made under a name the release already has
//     (apps/platform.ts), so a repeat finds the one there is;
//   - a VM's id is written with the VM, and to a release that has ended none is
//     made; a template's is written the moment it exists, even when the release
//     was cancelled meanwhile. So what was made is always found and deleted;
//   - the switch is one statement that can be repeated.
//
// A finished release stays due until what it holds is gone: its VM (a replaced
// one after the drain), its release VM, and, when nothing can roll back to it,
// its template.
//
// The release command runs at most once per release: in a VM of its own, made
// under the release's name, and only after the run is taken
// (Claim.claimReleaseRun). Its VM has ended before the release's own is made.
// It goes on in its VM by itself, and is started there under the release's name: a
// control plane that dies leaves the next one to find that same run and wait for
// it. Only where the VM does not have it, or is gone, the outcome is unknown; the
// release then fails and says so, rather than run it twice. A release that restores an earlier one does not run it at all:
// it is made from what that one was (deploys.ts), which was released already,
// and what is recovered must not wait on it.
//
// A static release makes neither. Its one step unpacks its upload into a site
// (apps/siteUpload.ts), unless the app has one from that upload, and switches.
// It gives the site back as another gives back its template: when no release
// that can still be rolled back to needs it.
import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, isNull, lte, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { appAuthority } from '../appDomain';
import { LOGIN_WANTED, NO_LOGIN_HOST, NO_OWN_STORE_HOST, NO_RAILPACK_HOST, NO_ROOM_HOST } from '../buildRetry';
import { appsEnabled, cfgBool, K } from '../config';
import { db } from '../db/client';
import { GLOBAL_DB_IS_SEPARATE, dbGlobal } from '../db/global';
import { templates } from '../db/schema';
import { ASK } from './askToEnd';
import { recheckDomains } from './domainChecks';
import { AppGone, DRAIN_MS, RestoreRefused, act, WAITS_FOR_VOLUMES, hasVolumes, heldAs, liveRelease, lockApp, onEnqueued, pendingRelease, releaseConfig, releaseDeletedApp, sameBuild, startsEarly } from './deploys';
import { appRouteChanged } from '../previewRouteCache';
import { releaseSecrets } from './env';
import { tellDeployEnded } from './deployWebhooks';
import { LOGIN_COMMAND, LOGIN_HINT } from './imageLogin';
import { healthOf, type Health } from './health';
import { exposedPort, takesPort } from './expose';
import { listensInstead, notListening } from './listening';
import { platformLine, type Why } from './platformLines';
import { HEALTH_LOG_MAX, NOT_SHOWN, appendLog, endedLog, followBuildLog, headBytes, logHas, readLog, releaseLogText, saveAppLog, storable, type Ran, type Tx } from './log';
import { LIMITS, moreTime, releaseCmdMs, startMs } from './limits';
import { NotYet, Refused, VmNotWanted, platform, refusalOf, type Platform, type ReleaseCmdEnd } from './platform';
import { PREVIEWS, dropPullRequests } from './previews';
import { appDeploymentLogs, appDeployments, appVms, apps, isSite } from './schema';
import type { AppSource, DeployErrorCode, DeployStepName, ReleaseConfig } from './schema';
import { vmSize } from './size';
import { spendRefusal } from './spend';
import { ACTIVE, PENDING, endedSteps, passes, refreshAppState, replicasOf, restorable, served, switchApp, withSteps, type AppRow, type DeploymentRow } from './state';
import { backoffMs, HEALTH, HOST_LOST, markLive } from './monitor';
import { NoSiteStorage, removeSite, sweepSites } from './siteStore';
import { ReleaseLost, SiteUploadError, SiteUploadMissing, UnpackTooLong, sweepUploads, unpackSite } from './siteUpload';
import { drain, drainsOf, keptApart, layOut, orphansOf, replaceVm, repoint, rowsOf, setVm, vmsOf, withVms, type VmRow } from './vms';
import { GUEST_AWAIT_CAP, recordGuestCaps } from '../vol/mounts';

export const TUNING = {
  leaseMs: 60_000,
  /** Steps in flight in one process. One that waits for a release command is not counted (Claim.onlyWaits). */
  perProcess: 4,
  /** And of those that unpack or remove a static site, which have slots of their own (`sites`): one an organization. */
  sitesPerProcess: 2,
  /** What a release has to give back waits behind releases that want to go live, but not longer than this. */
  overdueMs: 10 * 60_000,
  pollMs: 1500,
  drainMs: DRAIN_MS,
  /** Webhooks of an ended release that could not be written down are tried again this long after (ended). */
  tellAgainMs: 30_000,
  /** How many more VMs than it wants may run for an app that loses one after the other while no host answers (tend). */
  maxExtra: 2,
  /** The host gives a build 90 minutes of wall time; past this it is not coming back. A preview's has less (previews.ts PREVIEWS). */
  buildMaxMs: 100 * 60_000,
  bootMaxMs: 10 * 60_000,
  /** What an app is down without (waitsForRoom) is asked for again this often after that, for as long as it takes. */
  roomMs: 60_000,
  /** The release command's wall time, after its VM is running, where the release names none (limits.ts). */
  releaseCmdMaxMs: LIMITS.release.usual * 60_000,
  /** After that, for a VM that did not say that it stopped the command. */
  releaseGraceMs: 2 * 60_000,
  /** Its VM is asked to end, and waited for, this long before the release fails rather than boot beside it. */
  releaseVmEndMaxMs: 5 * 60_000,
  /** A first start can run migrations or unpack itself before it serves. Where the release names no time of its own (limits.ts). */
  healthMaxMs: LIMITS.start.usual * 60_000,
  /** What the app listens on is looked at this long after its release went live: a program opens its ports one by one. */
  portsLookMs: 30_000,
  /** And no later than this, as after a restart of ours: by then a closed port says nothing of the release. */
  portsLookMaxMs: 2 * 60_000,
  /** A step that keeps failing on our side is given up after this many tries in a row. */
  maxAttempts: 10,
  /** Releases whose template is kept to roll back to, per app. */
  keepReleases: 10,
  /** Releases whose log is kept, per app. */
  keepLogs: 50,
  /** A row of app_vms no release answers for is left alone this long: whoever ended the release may still see to it. */
  orphanMs: 5 * 60_000,
  /** Releases whose row is kept, per app. Older ones that hold nothing are deleted. */
  keepDeployments: 200,
  /** A release that holds nothing is deleted this long after it was made, however few the app has. */
  maxDeploymentAgeDays: 90,
  /** One that ran is kept this long after it ended: a worker cut off inside a create may still finish it. */
  endedKeepMs: 24 * 3_600_000,
};

/** Test seams: stand in for the platform, and stop at a named point of a step. */
let on: Platform = platform;
let pause: (point: string, d: DeploymentRow) => Promise<void> | void = () => {};
export function __setAppsPlatformForTests(p: Partial<Platform> | null): void { on = p ? { ...platform, ...p } : platform; }
export function __setAppsPauseForTests(f: typeof pause | null): void { pause = f ?? (() => {}); }

/** The release is no longer this claim's: cancelled, or its lease lapsed and another took it. */
class NotOurs extends Error {}

type Patch = Partial<Omit<typeof appDeployments.$inferInsert, 'runAt' | 'leaseExpiresAt'>> & { runAt?: any; leaseExpiresAt?: any };

class Claim {
  /** `at`: the database's time when the row was claimed. A later run_at is someone else's. */
  constructor(readonly token: string, public d: DeploymentRow, public at: string) {}
  /** From here this step only waits, for minutes: its place goes to another deploy. */
  onlyWaits: () => void = () => {};

  /**
   * Write to the release, as it still is ours and still in the status last read,
   * and, when given, only if `still`. With it goes whatever `also` adds (its
   * log): all of it, or nothing. The row is held meanwhile, so what `also` reads
   * is what it adds to. `within` the caller's transaction, when it has one.
   */
  async write(patch: Patch, o: { still?: SQL; also?: (tx: Tx) => Promise<void>; within?: Tx } = {}): Promise<void> {
    const write = async (tx: Tx) => {
      const [row] = await tx.update(appDeployments).set(patch).where(and(
        eq(appDeployments.id, this.d.id), eq(appDeployments.leaseOwner, this.token), eq(appDeployments.status, this.d.status),
        sql`${appDeployments.leaseExpiresAt} > now()`, o.still,
      )).returning();
      if (!row) throw new NotOurs();
      await o.also?.(tx);
      return row;
    };
    this.d = await (o.within ? write(o.within) : db.transaction(write));
  }
  /** Whether the release still is this claim's to work on. */
  async held(): Promise<boolean> {
    const [row] = await db.select({ id: appDeployments.id }).from(appDeployments).where(and(
      eq(appDeployments.id, this.d.id), eq(appDeployments.leaseOwner, this.token), eq(appDeployments.status, this.d.status),
      sql`${appDeployments.leaseExpiresAt} > now()`,
    )).limit(1);
    return !!row;
  }
  /**
   * Write down the template this release made, whatever happened to it meanwhile.
   * A create can finish long after its worker lost the claim, when the release
   * has been cancelled, given back and even deleted. Deleted, it is put back as
   * a cancelled one that is due: what was made is then found and deleted like
   * any other release's, for as many tries as that takes.
   */
  async made(what: { templateId: string }): Promise<void> {
    // Due again, and held again, even if it was already given back as empty.
    const held = {
      ...what, runAt: sql`now()`, templateDeletedAt: null,
    };
    const record = () => db.update(appDeployments).set(held).where(eq(appDeployments.id, this.d.id)).returning({ at: sql<string>`now()::text` });
    const [row] = await record();
    if (!row) {
      // Another worker cut off in the same create may be putting it back too. No
      // conflict target: the row has two unique keys, and either can be the one hit.
      const back = await db.insert(appDeployments).values({
        ...this.d, ...held, status: 'cancelled', steps: endedSteps(this.d.steps, 'skipped'), finishedAt: new Date(),
        leaseOwner: null, leaseExpiresAt: null, attempts: 0,
      }).onConflictDoNothing().returning({ id: appDeployments.id });
      if (!back.length) await record();
      throw new NotOurs();
    }
    this.at = row.at;
    Object.assign(this.d, what);
  }
  /**
   * The release as it is, kept so until `tx` ends. Whatever adds a VM to it,
   * gives one up or deletes one asks this first: a worker can stall past its
   * lease anywhere, and another has ended the release, or its VM serves, since.
   */
  async hold(tx: Tx): Promise<DeploymentRow> {
    const [row] = await tx.select().from(appDeployments).where(heldAs(this.d)).for('update');
    if (!row) throw new NotOurs();
    return row;
  }
  /**
   * The release is still this claim's to run: not cancelled, nor another's by
   * now, nor its app deleted. Reads `apps` and locks nothing of it: in a region
   * it is a copy this database may not write (db/ownership.ts). What a cancel
   * or a delete is ordered against is the release's own row.
   */
  private wantedRow = () => and(
    eq(appDeployments.id, this.d.id), eq(appDeployments.status, 'booting'), eq(appDeployments.leaseOwner, this.token),
    sql`EXISTS (SELECT 1 FROM apps a WHERE a.id = ${appDeployments.appId} AND a.deleted_at IS NULL)`,
  );
  async wanted(): Promise<boolean> {
    return (await db.select({ id: appDeployments.id }).from(appDeployments).where(this.wantedRow()).limit(1)).length > 0;
  }
  /**
   * Take the one run of the release command, in one statement on the release's
   * row. A cancel or a delete writes the same row (deploys.ts cancelDeploy): it
   * is there already, and this takes nothing, or it comes after and says that
   * the command may have run. Nobody takes a run again.
   */
  async claimReleaseRun(): Promise<'taken' | 'taken before' | 'not wanted'> {
    const [row] = await db.update(appDeployments).set({ releaseSentAt: sql`now()`, leaseExpiresAt: later(TUNING.leaseMs) })
      .where(and(this.wantedRow(), isNull(appDeployments.releaseSentAt))).returning();
    if (row) { this.d = row; return 'taken'; }
    return await this.wanted() ? 'taken before' : 'not wanted';
  }
  /** Write down the name the command has in its VM. If that fails, only this process can still tell how it ends. */
  async runsAs(process: string): Promise<void> {
    await insist(() => db.update(appDeployments).set({ releaseProcess: process })
      .where(and(eq(appDeployments.id, this.d.id), eq(appDeployments.leaseOwner, this.token))))
      .catch((e: any) => console.warn(`[apps] release ${this.d.id}: the name of its command was not kept: ${e?.message ?? e}`));
  }
  /**
   * Write how the release command ended and its part of the log, both or
   * neither, and once. Tried again while the database is away: the command does
   * not run a second time to be asked. A release that was cancelled meanwhile
   * stays as it is, and still keeps what the command printed.
   */
  async writeOutcome(patch: Patch, ran: Ran): Promise<void> {
    const log = releaseLogText(ran, releaseSecrets(this.d));
    const row = await insist(() => db.transaction(async (tx) => {
      const [wrote] = await tx.update(appDeployments).set(patch).where(and(
        eq(appDeployments.id, this.d.id), eq(appDeployments.leaseOwner, this.token), eq(appDeployments.status, 'booting'),
        sql`${appDeployments.steps} @> '[{"name": "release", "status": "running"}]'::jsonb`,
      )).returning();
      if (wrote) { await appendLog(tx, this.d.id, log); return wrote; }
      // Cancelled meanwhile, or written by a try whose answer was lost.
      const [now] = await tx.select().from(appDeployments)
        .where(and(eq(appDeployments.id, this.d.id), eq(appDeployments.leaseOwner, this.token))).for('update').limit(1);
      if (now && !await logHas(tx, this.d.id, log)) await appendLog(tx, this.d.id, log);
      return now?.status === (patch.status ?? 'booting') ? now : null;
    }));
    if (!row) throw new NotOurs();
    this.d = row;
  }
  /**
   * Do this only if the release is still this claim's, and hold it as such:
   * until this is done nobody can claim it, end it or give back its VMs, and
   * nothing else is decided about the app. Its lock comes first, as in every
   * action on an app (deploys.ts act).
   */
  async whileOurs<T>(work: (tx: Tx, d: DeploymentRow) => Promise<T>): Promise<T> {
    return db.transaction(async (tx) => {
      await lockApp(tx, this.d.appId);
      return work(tx, await this.hold(tx));
    });
  }
  async renew(): Promise<void> {
    await db.update(appDeployments).set({ leaseExpiresAt: later(TUNING.leaseMs) })
      .where(and(eq(appDeployments.id, this.d.id), eq(appDeployments.leaseOwner, this.token)));
  }
}

/** Do this until it works, for about 15 seconds. */
async function insist<T>(work: () => Promise<T>): Promise<T> {
  for (let n = 0; ; n++) {
    try { return await work(); }
    catch (e) { if (n >= 6) throw e; await Bun.sleep(250 * 2 ** n); }
  }
}

const later = (ms: number) => sql`(now() + ${`${Math.round(ms)} milliseconds`}::interval)`;
const since = (d: DeploymentRow, step: DeployStepName): number => {
  const at = d.steps.find((s) => s.name === step)?.started_at;
  return at ? Date.now() - Date.parse(at) : 0;
};

// ── claiming ──────────────────────────────────────────────────────────────

/** Rows `d` with work to do. A queued release has none while another of its app runs. */
const startable = sql`d.run_at IS NOT NULL AND (d.status <> 'queued' OR NOT EXISTS (
  SELECT 1 FROM app_deployments o WHERE o.app_id = d.app_id AND o.status IN ('building', 'booting', 'checking')))`;

/**
 * Unpacking an upload, or removing a site, is up to 10,000 calls to storage.
 * That work has a lane of its own: it holds up no other deploy, and one
 * organization's holds up nobody else's. A deploy that serves a site there is
 * already is not of that kind.
 */
type Lane = 'deploys' | 'sites';
const siteWork = sql`((COALESCE(d.source->>'kind', '') = 'static' AND d.status = 'building' AND d.site_id IS NULL)
  OR ((COALESCE(d.source->>'kind', '') = 'static' OR d.source ? 'static_dir') AND d.status IN ('superseded', 'failed', 'cancelled')))`;
/** Organizations whose site this process is working on. */
const busy = new Set<string>();
/** Test seam: work goes on as another control plane's would, which knows nothing of what this one holds. */
export function __asAnotherProcessForTests(): void { busy.clear(); kickApps(); }
const inLane = (lane: Lane): SQL => (lane === 'deploys' ? sql`${startable} AND NOT ${siteWork}`
  : sql`${startable} AND ${siteWork} ${busy.size ? sql`AND d.org_id NOT IN (${sql.join([...busy].map((o) => sql`${o}`), sql`, `)})` : sql``}`);
/** One claim of site work at a time, so that two never take one organization's. */
let claiming: Promise<unknown> = Promise.resolve();
function claimSite(): Promise<Claim | null> {
  const mine = claiming.then(async () => { const c = await claim('sites'); if (c) busy.add(c.d.orgId); return c; });
  claiming = mine.catch(() => {});
  return mine;
}

/** The release that has been due longest; none while Apps is off (a step already claimed finishes). */
async function claim(lane: Lane): Promise<Claim | null> {
  if (!cfgBool(K.APPS_ENABLED)) return null;
  const token = `${process.pid}-${ulid()}`;
  // The row as this wrote it. Read again after, it could be another worker's by then, and pass for this one's.
  const [row] = await db.update(appDeployments)
    .set({ leaseOwner: token, leaseExpiresAt: later(TUNING.leaseMs), attempts: sql`${appDeployments.attempts} + 1` })
    .where(sql`${appDeployments.id} = (
       SELECT d.id FROM app_deployments d
        WHERE ${inLane(lane)} AND d.run_at <= now() AND (d.lease_expires_at IS NULL OR d.lease_expires_at < now())
        ORDER BY ${lane === 'sites' ? sql`(d.status = 'building' OR d.run_at < ${later(-TUNING.overdueMs)}) DESC,` : sql``} d.run_at LIMIT 1 FOR UPDATE SKIP LOCKED)`)
    .returning({ ...getTableColumns(appDeployments), at: sql<string>`now()::text` });
  if (!row) return null;
  const { at, ...d } = row;
  return new Claim(token, d, at);
}

async function appOf(d: DeploymentRow, ex: Pick<typeof db, 'select'> = dbGlobal): Promise<AppRow | null> {
  const [a] = await ex.select().from(apps).where(eq(apps.id, d.appId)).limit(1);
  return a ?? null;
}

// ── the steps ─────────────────────────────────────────────────────────────

/** What a step asks for next: to run again after this long, or nothing (null). */
type Next = number | null;

async function step(c: Claim): Promise<Next> {
  const app = await appOf(c.d);
  if (!app) return null; // its rows go with it
  const pending = c.d.status === 'queued' || (ACTIVE as string[]).includes(c.d.status);
  if (app.deletedAt && pending) return end(c, 'cancelled', { code: 'cancelled', message: 'the app was deleted' });
  // EXPERIMENTAL Apps needs both switches at each step, including work queued
  // before an org lost its grant. Finish claimed operations; never block cleanup.
  if (pending && !appsEnabled(app.orgId)) {
    if (c.d.releaseSandboxId && await endReleaseCmd(c)) await c.write({ releaseSandboxId: null });
    return 5000;
  }
  switch (c.d.status) {
    case 'queued': return begin(c, app);
    case 'building': return c.d.source.kind === 'static' || c.d.siteId ? unpack(c, app, c.d.source) : build(c, app);
    case 'booting': return bringUpInTurn(c, app);
    case 'checking': return c.d.switchingAt ? switchOver(c, app) : bringUpInTurn(c, app);
    case 'live': return ended(c, app, app.deletedAt ? giveBack : tend);
    default: return ended(c, app, giveBack);
  }
}

/** What is left to do for a release that ended. Its webhooks first, and once more when they could not be written down. */
async function ended(c: Claim, app: AppRow, rest: (c: Claim, app: AppRow) => Promise<Next>): Promise<Next> {
  const told = await tellDeployEnded(c.d, app);
  const next = await rest(c, app);
  return told ? next : Math.min(next ?? TUNING.tellAgainMs, TUNING.tellAgainMs);
}

/** Take the release off the queue, at the first step it needs. */
async function begin(c: Claim, app: AppRow): Promise<Next> {
  const site = isSite(c.d.source);
  const ready = site ? null : await reusableTemplate(c.d, app);
  // Its image went after the restore was queued (deploys.ts mustNotRestore): never built again without its command.
  if (!site && c.d.restoreOf && !c.d.sandboxId && !ready && releaseConfig(c.d, app).release_cmd?.length) {
    return end(c, 'failed', { code: 'release_failed', message: new RestoreRefused().message });
  }
  return db.transaction(async (tx) => {
    await lockApp(tx, app.id);
    const [busy] = await tx.select({ id: appDeployments.id }).from(appDeployments)
      .where(and(eq(appDeployments.appId, app.id), inArray(appDeployments.status, ACTIVE as string[]))).limit(1);
    if (busy) return TUNING.pollMs;
    // One that has ended, whose command may not have: two commands would write the same volumes, or the same database. A
    // release that runs none has nothing to wait for, and a restore is often there to end an outage.
    const runsCmd = !site && c.d.sandboxId === null && afterBuild(c.d, app).release === 'running';
    const [left] = !runsCmd ? [] : await tx.select({ seq: appDeployments.seq, until: sql<string>`to_char(${cmdOverAt()} AT TIME ZONE 'UTC', 'HH24:MI')` }).from(appDeployments)
      .where(and(eq(appDeployments.appId, app.id), isNotNull(appDeployments.releaseSandboxId), sql`${cmdOverAt()} >= now()`, ne(appDeployments.id, c.d.id)))
      .orderBy(desc(appDeployments.releaseSentAt)).limit(1);
    if (left) {
      const why = `the release command of release ${left.seq} can still be running. This one starts when its VM has ended, at ${left.until} UTC at the latest`;
      if (c.d.errorMessage !== why) await tx.update(appDeployments).set({ errorMessage: why }).where(and(eq(appDeployments.id, c.d.id), eq(appDeployments.leaseOwner, c.token), eq(appDeployments.status, 'queued')));
      return TUNING.pollMs;
    }
    if (ready && !c.d.templateId) {
      // An earlier release's, found before the lock: giveTemplateUp may have taken it since. Look again.
      const [there] = await tx.select({ id: appDeployments.id }).from(appDeployments)
        .where(and(eq(appDeployments.appId, app.id), eq(appDeployments.templateId, ready), isNull(appDeployments.templateDeletedAt))).limit(1);
      if (!there) return 0;
    }
    const warm = c.d.sandboxId !== null;
    const status = warm ? 'checking' : ready ? 'booting' : 'building';
    const steps = withSteps(c.d.steps, site ? { build: c.d.siteId ? 'skipped' : 'running', release: 'skipped', boot: 'skipped', health: 'skipped' }
      : warm ? { build: 'skipped', release: 'skipped', boot: 'skipped', health: 'running' }
      : ready ? { build: 'skipped', ...afterBuild(c.d, app) } : { build: 'running' });
    const [row] = await tx.update(appDeployments).set({
      status, steps, startedAt: new Date(), templateId: ready, errorMessage: null,
      // Queued while the build of another found the port.
      ...(takesPort(app) && !c.d.restoreOf ? { config: { ...releaseConfig(c.d, app), port: app.port } } : {}),
    })
      .where(and(eq(appDeployments.id, c.d.id), eq(appDeployments.leaseOwner, c.token), eq(appDeployments.status, 'queued'))).returning();
    if (!row) throw new NotOurs();
    c.d = row;
    return 0;
  });
}

const stepOf = (d: DeploymentRow, name: DeployStepName) => d.steps.find((s) => s.name === name);
/** The release command's step, or the boot's when the release has none to run. */
const afterBuild = (d: DeploymentRow, app: AppRow) =>
  releaseConfig(d, app).release_cmd?.length && !d.restoreOf
    ? { release: 'running' as const } : { release: 'skipped' as const, boot: 'running' as const };

/**
 * The images that this app still has and `d` could run, newest first, each with what it was built from. One row for an
 * image, however many releases share it: one that only changed a variable keeps the image it was given, so there can be
 * thousands of them, while the images are those of the few releases to go back to.
 */
export async function builtImages(d: DeploymentRow, app: AppRow) {
  const size = vmSize(d.config ?? {});
  const newest = db.selectDistinctOn([appDeployments.templateId], { id: appDeployments.id }).from(appDeployments).innerJoin(templates, eq(templates.id, appDeployments.templateId)).where(and(
    eq(appDeployments.appId, d.appId), isNotNull(appDeployments.buildKey), ne(appDeployments.id, d.id), isNull(appDeployments.templateDeletedAt),
    lte(templates.defaultCpu, size.cpu), lte(templates.defaultRamMb, size.ram_mb), lte(templates.defaultDiskGb, size.disk_gb),
    hasVolumes(d, app) ? WAITS_FOR_VOLUMES : undefined,
  )).orderBy(appDeployments.templateId, desc(appDeployments.seq));
  return db.select({ templateId: appDeployments.templateId, source: appDeployments.source, commit: appDeployments.commit, buildEnv: appDeployments.buildEnv })
    .from(appDeployments).where(inArray(appDeployments.id, newest)).orderBy(desc(appDeployments.seq));
}

/**
 * A template this release can run without building: the one it restores, or,
 * when only the environment changed, the one an earlier release built from the
 * same things, unless its template takes only bigger VMs than this release's, or
 * would start the app before the volumes this one mounts. A manual deploy always
 * builds: a pinned tag or a base image can have moved.
 */
async function reusableTemplate(d: DeploymentRow, app: AppRow): Promise<string | null> {
  const usable = async (id: string | null) => (id && (await on.buildState(id)).state === 'ready' ? id : null);
  if (d.templateId) return usable(d.templateId);
  if (d.trigger !== 'env' || !d.buildKey) return null;
  for (const r of await builtImages(d, app)) { const id = sameBuild(r, d) ? await usable(r.templateId) : null; if (id) return id; }
  return null;
}

async function build(c: Claim, app: AppRow): Promise<Next> {
  if (!c.d.templateId) {
    let templateId: string;
    try { templateId = await on.startBuild(app, c.d, releaseConfig(c.d, app)); }
    catch (e) {
      if (e instanceof NotYet && since(c.d, 'build') > TUNING.bootMaxMs) return end(c, 'failed', { code: 'build_failed', message: e.message, hint: 'Nothing is wrong with the app. Deploy again in a few minutes.' });
      throw e;
    }
    await pause('build:started', c.d);
    await c.made({ templateId });
    await pause('build:saved', c.d);
    return TUNING.pollMs;
  }
  const templateId = c.d.templateId, maxMs = app.previewOf ? PREVIEWS.buildMaxMs : TUNING.buildMaxMs;
  let b = await on.buildState(templateId);
  const late = b.state === 'building' && since(c.d, 'build') >= maxMs;
  if (b.state === 'building' && !late) {
    // Most looks see nothing new, and those end here.
    if (lastLook.get(c.d.id) !== b.logs) {
      const secrets = await buildSecrets(c.d, templateId);
      await c.write({ leaseExpiresAt: later(TUNING.leaseMs) }, { also: (tx) => followBuildLog(tx, c.d.id, b.logs, false, secrets) });
      if (lastLook.size >= 100) lastLook.clear();
      lastLook.set(c.d.id, b.logs);
    }
    return TUNING.pollMs;
  }
  lastLook.delete(c.d.id);
  await on.stopBuild(c.d, templateId); // also one that failed while a retry of it was being queued
  if (late) b = await on.buildState(templateId);
  const secrets = await buildSecrets(c.d, templateId);
  const close = closeBuild(c.d, templateId, b.logs, secrets);
  if (b.state === 'ready') {
    const found = c.d.restoreOf ? null : await portFound(c.d, app, b.logs);
    await c.write({
      status: 'booting', steps: withSteps(c.d.steps, { build: 'done', ...afterBuild(c.d, app) }),
      ...(found ? { config: { ...releaseConfig(c.d, app), port: found.port } } : {}),
    }, { also: async (tx) => {
      await close(tx);
      if (c.d.restoreOf) await appendLog(tx, c.d.id, BUILT_AGAIN);
      if (found) await appendLog(tx, c.d.id, found.said);
    } });
    return 0;
  }
  if (late) return end(c, 'failed', { code: 'build_failed', message: `the build did not finish in ${Math.round(maxMs / 60_000)} minutes` }, close);
  const why = secrets && b.state !== 'gone' ? buildFailure(endedLog(b.logs, secrets)) : null;
  if (why?.startsWith(NO_RAILPACK_HOST)) {
    return end(c, 'failed', { code: 'build_failed', message: 'the app has no Dockerfile, and no host can build without one yet', hint: 'Add a Dockerfile to deploy now, or deploy again later.' }, close);
  }
  const noHost = why?.startsWith(NO_ROOM_HOST) ? 'has room for' : why?.startsWith(NO_OWN_STORE_HOST) || why?.startsWith(NO_LOGIN_HOST) ? 'can take' : null;
  if (noHost) {
    return end(c, 'failed', { code: 'build_failed', message: `no host ${noHost} this build right now`, hint: 'Nothing is wrong with the app. Deploy again in a few minutes.' }, close);
  }
  const src = c.d.source;
  if (why && src.kind === 'image' && !src.username && LOGIN_WANTED.test(b.logs)) {
    return end(c, 'failed', {
      code: 'build_failed', message: `the registry asks for a login for ${src.image}`,
      hint: `Save one in the app's settings, or ${LOGIN_COMMAND}. If the image is public, check its name.`,
    }, close);
  }
  return end(c, 'failed', {
    code: 'build_failed',
    message: b.state === 'gone' ? 'the build was deleted before it finished' : why ?? `the build failed ${NOT_SHOWN.trim()}`,
    hint: /^the (registry refused the )?login for /.test(why ?? '') ? LOGIN_HINT
      : why?.startsWith('the registry has no image ') ? 'Check the repository, the tag or digest, and that there is an image for linux/amd64.'
      : why?.startsWith('the registry is at a private address, ') ? 'Use a registry that can be reached from the internet.'
        // The host's own words for any other pull with a login (host-agent registry_login.go): it passes nothing else on.
        : /^the (image could not be pulled|registry [a-z ,]+): /.test(why ?? '') ? 'Check the image and its login, and that its registry can be reached from the internet. The build log says no more than this message.'
          : 'The build log shows the command that failed.',
  }, close);
}

/**
 * The port the Dockerfile of this build exposes, given to the app, when its owner set none. Under the app's lock: one
 * set while this built stays, and is the next release's.
 */
async function portFound(d: DeploymentRow, app: AppRow, logs: string): Promise<ReturnType<typeof exposedPort>> {
  if (!takesPort(app)) return null;
  // The stream is a window: an EXPOSE before a long step has left it, and is in what was kept.
  const log = `${(await readLog(d.id)).build}\n${logs}`;
  if (!exposedPort(log)) return null;
  try {
    return await act(app.id, async (x) => {
      const found = takesPort(x.app) ? exposedPort(log, Object.values(x.app.ports ?? {})) : null;
      if (!found) return null;
      if (x.app.port !== found.port) await x.save({ port: found.port, portTaken: found.port });
      return found;
    }, { preview: true });
  } catch (e) { if (e instanceof AppGone) return null; throw e; }
}

/** Why going back to a release took a build, as its log has it (deploys.ts queue). */
const BUILT_AGAIN = '\n[platinum] This release was built again: the image it had is gone, or is from before an app could wait for its volumes.\n';
/** What a running build's output was when this process last looked. In memory only: it is not redacted. */
const lastLook = new Map<string, string>();

/** Every secret a release's build was given, or null when one cannot be told. A saved connection's token is only known from the build itself. */
async function buildSecrets(d: DeploymentRow, templateId: string): Promise<string[] | null> {
  const own = releaseSecrets(d);
  if (!own || d.source.kind !== 'git') return own;
  const tokens = await on.buildTokens(templateId);
  return tokens ? [...own, ...tokens] : d.source.connection_id && !d.source.token_enc ? null : own;
}
/** The last of an ended build's output, and the secrets out of all else that is kept of it: they are what it is redacted by. */
const closeBuild = (d: DeploymentRow, templateId: string, logs: string, secrets: string[] | null) => async (tx: Tx) => {
  await followBuildLog(tx, d.id, logs, true, secrets);
  await on.forgetBuildSecrets(templateId, secrets, tx);
};

/** A static release's one step: a site from its upload, unless it was queued with one, then the switch. */
async function unpack(c: Claim, app: AppRow, src: AppSource): Promise<Next> {
  let made: string | null = null;
  if (!c.d.siteId && src.kind === 'static') {
    try { made = await unpackSite({ orgId: c.d.orgId, appId: app.id, key: src.bundle_s3_key }, () => c.held()); }
    catch (e) {
      if (e instanceof ReleaseLost) throw new NotOurs();
      if (e instanceof SiteUploadError) throw new Refused('build_failed', e.message, 'Fix the folder and deploy it again.');
      if (e instanceof SiteUploadMissing) throw new Refused('build_failed', e.message);
      if (e instanceof UnpackTooLong) throw new Refused('build_failed', e.message, 'Nothing is wrong with the app. Deploy again in a few minutes.');
      throw e;
    }
    await pause('site:unpacked', c.d);
  }
  try {
    // From here a cancel is refused: the URL is about to move. There is no VM to retire.
    await c.write({
      status: 'checking', switchingAt: new Date(), vmRetiredAt: new Date(), siteId: made ?? c.d.siteId,
      steps: withSteps(c.d.steps, { ...(made ? { build: 'done' } : {}), switch: 'running' }),
    });
  } catch (e) {
    // Not ours any more, so the site is no release's. What fails here is swept.
    if (made && e instanceof NotOurs) await removeSite({ id: made, orgId: c.d.orgId }).catch(() => {});
    throw e;
  }
  return switchOver(c, app);
}

/** The line of a failed build's output that says why. */
export function buildFailure(logs: string): string {
  const at = logs.lastIndexOf('[build failed]');
  const why = (at >= 0 ? logs.slice(at + '[build failed]'.length) : logs.trimEnd().split('\n').at(-1) ?? '').trim();
  return why ? why.slice(0, 500) : 'the build failed without any output';
}

/**
 * What comes before the first of a release's VMs, once a release however many it
 * has: its command, and the end of the VM that ran it. Null = that is over.
 */
async function releaseFirst(c: Claim, app: AppRow): Promise<{ next: Next } | null> {
  if (stepOf(c.d, 'release')?.status === 'running') return { next: await release(c, app) };
  if (!c.d.releaseSandboxId) return null;
  let ended = false, why = 'its host has not said that it ended';
  try { ended = await endReleaseVm(c); }
  catch (e: any) { why = e?.message ?? String(e); }
  if (!ended && since(c.d, 'boot') <= TUNING.releaseVmEndMaxMs) return { next: TUNING.pollMs };
  if (!ended) {
    return { next: await end(c, 'failed', {
      code: 'boot_failed', message: `the release command finished, but its VM could not be ended: ${why}`,
      hint: 'The app is not started beside it. Deploy again in a few minutes; that runs the command again.',
    }) };
  }
  await c.write({ releaseSandboxId: null });
  return null;
}

/**
 * The release command, before the release's own VM is made: boot a VM of its
 * own and run the command there once. A command that fails ends the release;
 * what is live keeps serving, untouched.
 */
async function release(c: Claim, app: AppRow): Promise<Next> {
  const cfg = releaseConfig(c.d, app);
  const cmd = cfg.release_cmd!;
  // Before anything is said of its VM: the command was sent. Whoever sent it is gone; it may still run.
  if (c.d.releaseSentAt) return c.d.releaseSandboxId ? outcome(c, cfg, true) : concluded(c, cfg, LOST);
  const late = since(c.d, 'release') > TUNING.bootMaxMs;
  const notStarted = 'Nothing is wrong with the app. Deploy again in a few minutes.';
  if (!c.d.releaseSandboxId) {
    const refused = (why: string) => end(c, 'failed', { code: 'release_failed', message: `the release command's VM could not start: ${why}`, hint: notStarted });
    if (late && c.d.errorMessage) return refused(c.d.errorMessage);
    // Checked when the deploy was asked for, which can be much earlier. So for its VMs (advance).
    const stops = await spendRefusal(c.d.orgId, c.d.createdBy);
    if (stops) throw refusalOf({ ...stops, retryAfterS: null }, 'release_failed');
    let id: string;
    try { id = await on.createReleaseVm(app, c.d, cfg); }
    catch (e) {
      if (e instanceof VmNotWanted) throw new NotOurs();
      if (e instanceof NotYet && late) return refused(e.message);
      throw within(e, TUNING.bootMaxMs - since(c.d, 'release'));
    }
    await pause('release:created', c.d);
    c.d.releaseSandboxId = id; // written with the VM (platform.ts makeVm)
  }
  const id = c.d.releaseSandboxId!;
  const vm = await on.vmState(id);
  if (vm.state !== 'running') {
    if (!late && ['provisioning', 'starting'].includes(vm.state)) return TUNING.pollMs / 2;
    return end(c, 'failed', { code: 'release_failed', message: `the release command's VM ${vm.error || (late ? 'did not start in time' : `ended as ${vm.state}`)}`, hint: notStarted });
  }
  await pause('release:ready', c.d);
  const run = await c.claimReleaseRun();
  if (run === 'not wanted') return notWanted(c);
  if (run === 'taken before') return concluded(c, cfg, LOST);
  await pause('release:taken', c.d);
  // The last look before it is sent: a cancel since then has said the command may have run, but it need not.
  if (!await insist(() => c.wanted())) return notWanted(c);
  return outcome(c, cfg);
}

/** Send the command, or wait for the one that was sent `before`, and go on from how it ended. */
async function outcome(c: Claim, cfg: ReleaseConfig, before = false): Promise<Next> {
  const cmd = cfg.release_cmd!;
  c.onlyWaits();
  const answer = await runWhileWanted(c, on.runReleaseCmd(c.d.releaseSandboxId!, cmd, releaseCmdMs(cfg, TUNING.releaseCmdMaxMs), {
    name: `pt-release-${c.d.id}`, before, sentAt: c.d.releaseSentAt!, process: c.d.releaseProcess, started: (process) => c.runsAs(process),
  }));
  if (!answer) return notWanted(c);
  // Cancelled while it ran, and it did answer: that is kept in the log, and changes nothing else.
  if (!await c.wanted().catch(() => true)) return notWanted(c, ranOf(cmd, answer));
  return concluded(c, cfg, answer);
}

type Answer = ReleaseCmdEnd;
const LOST: Answer = { exitCode: null, stdout: '', stderr: '', error: 'the deploy stopped while it ran' };
const howOf = (a: Answer): string =>
  a.exitCode === null ? `outcome unknown: ${a.error}` : a.error ? `could not be started: ${a.error}` : `exited ${a.exitCode}`;
const ranOf = (cmd: string[], a: Answer): Ran => ({ cmd, stdout: a.stdout, stderr: a.stderr, how: howOf(a) });

/** The one run is over: go on to boot the release, or end it. */
async function concluded(c: Claim, cfg: ReleaseConfig, a: Answer): Promise<Next> {
  const cmd = cfg.release_cmd!;
  if (a.exitCode === 0) {
    await c.writeOutcome({ steps: withSteps(c.d.steps, { release: 'done', boot: 'running' }) }, ranOf(cmd, a));
    return 0;
  }
  return end(c, 'failed', a.exitCode === null ? {
    code: 'release_failed', message: `whether the release command finished is not known: ${a.error}`,
    hint: `It may have run. Look at what it changes, such as your database, before you deploy again: that runs it again.${a.tooLong ? moreTime('release', cfg) : ''}`,
  } : {
    code: 'release_failed', message: `the release command ${howOf(a)}`,
    hint: 'Its output is at the end of the log. The live release was not touched.',
  }, undefined, ranOf(cmd, a));
}

/** Cancelled, or another's by now: end() finds it is not ours. Else its app was deleted. Either way its VM goes next. */
const notWanted = (c: Claim, ran?: Ran): Promise<Next> => end(c, 'cancelled', { code: 'cancelled', message: 'the app was deleted' }, undefined, ran);

/** How the command ended, or null as soon as nobody wants it any more: deleting its VM is what stops it. */
async function runWhileWanted(c: Claim, running: Promise<Answer>): Promise<Answer | null> {
  let over = false;
  const ran = running.catch((e: any): Answer => ({ exitCode: null, stdout: '', stderr: '', error: e?.message ?? String(e) })).finally(() => { over = true; });
  // A look that fails says nothing about the release: keep waiting.
  const wanted = () => c.wanted().catch(() => true);
  const dropped = (async () => {
    while (!over) {
      await Bun.sleep(TUNING.pollMs);
      if (!over && !await wanted()) return null;
    }
    return ran;
  })();
  return Promise.race([ran, dropped]);
}

/** Delete the release VM. False until its host says it ended: until then it can still run, and write to its volumes. */
async function endReleaseVm(c: Claim): Promise<boolean> {
  const id = c.d.releaseSandboxId!;
  if ((await on.vmState(id)).state !== 'gone') await on.deleteVm(c.d, id);
  return on.vmEnded(id);
}

/**
 * A sent command can still write until this: past its limit (limits.ts) the VM has stopped it by itself.
 * Compared in the database only: its clock wrote release_sent_at, and a worker's can be ahead. Null: never sent.
 */
const cmdOverAt = () => sql`(${appDeployments.releaseSentAt} + coalesce((${appDeployments.config}->>'release_timeout_minutes')::int * interval '1 minute', ${`${TUNING.releaseCmdMaxMs} milliseconds`}::interval) + ${`${TUNING.releaseGraceMs} milliseconds`}::interval)`;
/**
 * Delete the VM of a release that ended with its command under way. False while the command can still write: it was
 * sent, its time is not over, and the host has not said that the VM is gone. Until then the row keeps the VM's id, which
 * is what the next release waits for (begin). A host whose agent has just started again can say so some seconds early.
 *
 * Past that time a delete that is refused holds up nothing more either: the VM has a lifetime (releaseVmTtlS), and
 * the sweep of those (sandboxTtl.ts) goes on asking.
 */
async function endReleaseCmd(c: Claim): Promise<boolean> {
  const id = c.d.releaseSandboxId!;
  const [past] = await db.select({ id: appDeployments.id }).from(appDeployments).where(and(eq(appDeployments.id, c.d.id), sql`${cmdOverAt()} < now()`)).limit(1);
  try { if ((await on.vmState(id)).state !== 'gone') await on.deleteVm(c.d, id); }
  catch (e: any) {
    if (!past) throw e;
    console.warn(`[apps] release ${c.d.id}: its command's VM is left to its lifetime: ${e?.message ?? e}`);
  }
  return !!past || !c.d.releaseSentAt || await on.hostEndedVm(id);
}

/** What to do about a health check that does not pass, from what it last saw. */
export function healthHint(seen: { kind: string; status?: number }, cfg: ReleaseConfig): string {
  if (seen.kind === 'unreachable') return 'Platinum could not complete the health check. Deploy again in a few minutes.';
  if (seen.kind === 'no_answer') return `Nothing answered on port ${cfg.port}. The app must listen on 0.0.0.0:${cfg.port} (PORT is set to it), not only on 127.0.0.1.${moreTime('start', cfg)}`;
  if (seen.status === 401 || seen.status === 403) return 'The health path asks for a login. Point it at a path that does not, or turn on "allow 401 and 403" if every path does.';
  if (seen.status === 400) return 'The app refused the request. If it only accepts known host names, allow the name in X-Forwarded-Host, or turn its host check off.';
  if (seen.status === 404) return `The app is up but has nothing at ${cfg.health_path}. Set the health path to one it serves.`;
  return `The app is up but answers with an error. Its own log is below the build log.${moreTime('start', cfg)}`;
}

/** The platform's last word in the app's own log, when it is why the app does not run (hosts/invm-agent volwait.go). */
export function platformSaid(printed: string): string | null {
  const last = printed.match(/^\[platinum\] .*$/gm)?.at(-1)?.slice('[platinum] '.length) ?? '';
  return /^The (program|image) /.test(last) ? last.slice(0, 500) : null;
}

/** `printed`: what the app itself said, for the release's log. `why`: what the app's own log says, if that is more than the code. */
/** `printed`: by the app. `asked`: the health command that failed it, with what that printed. */
type Failure = { code: DeployErrorCode; message: string; hint?: string | null; printed?: string; asked?: Ran; why?: Why; listensOn?: number };
/** One VM after a look at it: what it came to, with the time it has `left` to pass its health check, or why it will not serve. */
type Look = { v: VmRow; left?: number } | { v: VmRow; failed: Failure };
/**
 * How long until these VMs are asked again: not past the end of their time. What was asked by then is waited for, and a
 * good answer counts; nothing is asked after it, but once where no control plane was there to ask at the end.
 */
const nextLook = (looks: Look[]): number => Math.min(TUNING.pollMs, ...looks.map((l) => ('left' in l && l.left !== undefined ? l.left : TUNING.pollMs)));

/**
 * Whether this release is what the app runs, or that again in the place of a VM it lost: until its VM is made, the app is
 * down, or has fewer than it should. So it waits for room, or for a volume that is still closing, as long as it takes.
 * A deploy of anything else ends, and says why, while what was there serves.
 */
const waitsForRoom = (d: DeploymentRow, app: AppRow): boolean =>
  d.status === 'live' || (!!d.restoreOf && !d.rollbackOf && d.restoreOf === app.currentDeploymentId);
/**
 * Whether this is the live release built again because its image starts the app too early (deploys.ts startsEarly), while
 * the VM it has is still there. That one serves, or is started once this has ended (monitor.ts startLive).
 */
async function besideItsVm(d: DeploymentRow, app: AppRow): Promise<boolean> {
  const live = await liveRelease(app);
  return !!live && live.id !== d.id && live.templateId !== d.templateId && await startsEarly(live, app)
    && !!app.currentSandboxId && (await on.vmState(app.currentSandboxId)).state !== 'gone';
}

/** Of a release whose VMs were to run on different hosts, one of which did not start its VM. The next has no such wish (vms.ts keptApart). */
const NOT_APART = 'The VMs of this release were to run on different hosts, and one of them did not start there. Deploy again: the next release starts its VMs on the host that has its image, where that has room.';

/**
 * One step of one VM: make it, see that it runs, ask it for its health path. `of`: how many VMs its release has.
 * `back`: the app has no VM that works (noneWorks), and this one brings it back: it is made whatever may be spent. Only
 * one is at a time; the app's others wait for as long as nothing more may be spent, and a deploy of anything else ends.
 * Throws what makes it impossible now (NotYet), or for good (Refused).
 */
async function advance(c: Claim, app: AppRow, cfg: ReleaseConfig, v: VmRow, of: number, back: boolean): Promise<Look> {
  // Since this began: for a try that had to wait for its turn, since that came.
  const spent = () => Date.now() - Math.max(v.stateAt.getTime(), v.nextRestartAt?.getTime() ?? 0);
  const to = async (patch: Parameters<typeof setVm>[1]) => { const n = await setVm(v, patch); if (!n) throw new VmNotWanted(); return n; };
  if (v.state === 'starting') {
    const late = () => spent() > TUNING.bootMaxMs;
    if (!v.sandboxId) {
      // No capacity for this long, or a volume that never closed: say so, rather than wait without end.
      const refused = (why: string): Look => ({ v, failed: { code: 'boot_failed', message: why, hint: 'Nothing is wrong with the app. Deploy again in a few minutes.' } });
      const waits = waitsForRoom(c.d, app) && !await besideItsVm(c.d, app);
      if (!waits && late() && c.d.errorMessage) return refused(c.d.errorMessage);
      let sandboxId: string;
      await pause('vm:asked', c.d);
      const stops = back ? null : await spendRefusal(c.d.orgId, c.d.createdBy);
      if (stops && !waitsForRoom(c.d, app)) throw refusalOf({ ...stops, retryAfterS: null }, 'boot_failed');
      if (stops) {
        // Its time to start begins when it may.
        await to({ stateAt: sql`now()` });
        const note = `\n[platinum] Another VM of this app waits: ${stops.body.error}.\n`;
        if (v.error !== stops.body.error) await c.whileOurs(async (tx) => { if (!await logHas(tx, c.d.id, note)) await appendLog(tx, c.d.id, note); });
        throw new NotYet(stops.body.error, c.d.status === 'live' ? TUNING.roomMs : TUNING.pollMs);
      }
      try { sandboxId = await on.createVm(app, c.d, cfg, v, await keptApart(app, c.d, v, of, HEALTH.maxRecoveries)); }
      catch (e) {
        if (e instanceof NotYet && waits) throw late() ? new NotYet(e.message, Math.max(e.retryMs, TUNING.roomMs)) : e;
        if (e instanceof NotYet && late()) return refused(e.message);
        throw within(e, TUNING.bootMaxMs - spent());
      }
      await pause('boot:created', c.d);
      // Written with the VM, but for one a control plane from before app_vms made.
      v = await to({ sandboxId, stateAt: sql`now()` });
      await pause('boot:saved', c.d);
    }
    const vm = await on.vmState(v.sandboxId!);
    if (vm.state === 'running') return { v: await to({ state: 'checking' }) };
    if (late() || !['provisioning', 'starting'].includes(vm.state)) {
      return { v, failed: { code: 'boot_failed', message: vm.error || (late() ? 'the VM did not start in time' : `the VM ended as ${vm.state}`),
        ...(c.d.status !== 'live' && await keptApart(app, c.d, v, of, HEALTH.maxRecoveries) ? { hint: NOT_APART } : {}) } };
    }
    return { v };
  }
  if (v.state !== 'checking') {
    // It passed, and waits for the release's others: only one that is still up will do.
    const vm = v.state === 'ready' ? await on.vmState(v.sandboxId!) : null;
    return vm && vm.state !== 'running' ? { v, failed: { code: 'boot_failed', message: vm.error || `the VM stopped before the release was switched to (${vm.state})` } } : { v };
  }
  const health = healthOf(cfg);
  if (health.by !== 'http') return checkInside(c, v, health, cfg, () => startMs(cfg, TUNING.healthMaxMs) - spent(), () => to({ state: 'ready' }));
  const seen = await on.probe(v.sandboxId!, { port: cfg.port, path: health.path, host: appAuthority(app.slug) });
  await pause('health:probed', c.d);
  if (seen.kind === 'answered' && passes(seen.status, cfg.health_allow_auth)) return { v: await to({ state: 'ready' }) };
  const vm = await on.vmState(v.sandboxId!);
  if (vm.state !== 'running') return { v, failed: { code: 'boot_failed', message: vm.error || `the VM stopped while the app was starting (${vm.state})` } };
  const left = startMs(cfg, TUNING.healthMaxMs) - spent();
  if (left > 0) return { v, left };
  // At once: a VM that does not answer costs either of them seconds.
  const [printed, listening] = await Promise.all([on.appLog(v.sandboxId!), seen.kind === 'no_answer' ? on.listening(v.sandboxId!) : null]);
  const elsewhere = listensInstead(listening, cfg);
  if (elsewhere) {
    return { v, failed: { code: 'health_failed', message: `the app listens on port ${elsewhere}, but it is set to ${cfg.port}`,
      hint: `Set the app's port to ${elsewhere}, or have the app listen on the port that PORT names.`, printed, listensOn: elsewhere } };
  }
  const what = seen.kind === 'answered' ? `answered ${seen.status}` : seen.kind === 'no_answer' ? `did not answer (${seen.detail})` : `could not be checked (${seen.detail})`;
  return { v, failed: { code: 'health_failed', message: `the app's ${health.path} on port ${cfg.port} ${what}`, hint: [platformSaid(printed), healthHint(seen, { ...cfg, health_path: health.path })].filter(Boolean).join(' '), printed, ...(seen.kind === 'unreachable' ? { why: 'unreachable' } : {}) } };
}

/** The same of an app that is not asked over HTTP. A program that ended does not come back by itself, so nothing is waited for. */
async function checkInside(c: Claim, v: VmRow, health: Exclude<Health, { by: 'http' }>, cfg: ReleaseConfig, leftMs: () => number, passed: () => Promise<VmRow>): Promise<Look> {
  const seen = await on.inside(v.sandboxId!, health);
  await pause('health:probed', c.d);
  if (seen.is === 'well') return { v: await passed() };
  const vm = await on.vmState(v.sandboxId!);
  if (vm.state !== 'running') return { v, failed: { code: 'boot_failed', message: vm.error || `the VM stopped while the app was starting (${vm.state})` } };
  const left = leftMs();
  if (seen.is !== 'ended' && left > 0) return { v, left };
  const printed = await on.appLog(v.sandboxId!);
  const asked = health.by === 'cmd' && seen.is === 'cmd_failed' ? { asked: { cmd: health.cmd, stdout: '', stderr: '', ...seen.printed, how: seen.detail } } : {};
  const hint = seen.is === 'ended' ? 'It has to keep running, in the foreground: a program that puts itself in the background counts as ended. What it printed is below the build log.'
    : seen.is === 'unreachable' ? 'Deploy again in a few minutes.' : seen.is === 'cmd_failed' ? `How the health command went is at the end of the build log, and the app's own log below it.${moreTime('start', cfg)}` : `The app's own log is below the build log.${moreTime('start', cfg)}`;
  return { v, failed: { code: 'health_failed', message: seen.is === 'unreachable' ? `the app could not be checked (${seen.detail})` : seen.detail,
    hint: [platformSaid(printed), hint].filter(Boolean).join(' '), printed, ...asked, ...(seen.is === 'unreachable' || seen.is === 'ended' ? { why: seen.is } : {}) } };
}

const NOT_WAITING: Failure = {
  code: 'boot_failed', message: 'this image would start the app before its volumes are mounted: the host that built it has not been updated yet',
  hint: 'Nothing is wrong with the app. Deploy again later.',
};
/**
 * Whether the image this release built may run the app: with volumes, only if it waits for them. Its first VM is asked,
 * and what it says is kept for every later start of the image (deploys.ts startsEarly). An app without volumes is asked
 * too, whatever comes of it: a volume added later then needs no new image.
 */
async function mayRun(c: Claim, app: AppRow, vm: string): Promise<boolean> {
  const volumes = hasVolumes(c.d, app);
  let caps: string[];
  try { caps = await on.guestCaps(vm); }
  catch (e) { if (volumes) throw e; return true; }
  await recordGuestCaps(c.d.templateId!, caps);
  return !volumes || caps.includes(GUEST_AWAIT_CAP);
}

/** Refused for now: asked again when it said, but not later than the time to start is over. That ends the release. */
const within = (e: unknown, leftMs: number) => (e instanceof NotYet ? new NotYet(e.message, Math.max(0, Math.min(e.retryMs, leftMs))) : e);

/**
 * bringUp, for a release that may be waiting: one of its VMs was refused for now, and `error_message` says why until
 * that one is made. It gives way to a newer release, which has to wait for it and may not need what it waits for.
 */
async function bringUpInTurn(c: Claim, app: AppRow): Promise<Next> {
  // With its release VM there it waits for nothing, and its command may have been sent.
  const newest = c.d.errorMessage && !c.d.releaseSandboxId ? await pendingRelease(app.id, db) : null;
  if (newest && newest.seq > c.d.seq) return end(c, 'cancelled', { code: 'cancelled', message: `a newer deploy took its place while it waited: ${c.d.errorMessage}` });
  try {
    const next = await bringUp(c, app);
    if (c.d.errorMessage && (ACTIVE as string[]).includes(c.d.status)) await c.write({ errorMessage: null });
    return next;
  } catch (e) {
    if (e instanceof NotYet) await c.write({ errorMessage: storable(e.message, c.d) });
    throw e;
  }
}

/** Bring up every VM of a release on its way, beside those that serve. It switches once all of them passed; one that cannot ends it. */
async function bringUp(c: Claim, app: AppRow): Promise<Next> {
  if (c.d.status === 'booting') { const first = await releaseFirst(c, app); if (first) return first.next; }
  const cfg = releaseConfig(c.d, app);
  await pause('boot:begun', c.d);
  // What the app runs comes back with one VM while no more may be spent: the others are for once it is live (tend).
  const comesBack = waitsForRoom(c.d, app), one = comesBack && replicasOf(app, c.d) > 1 && !!await spendRefusal(c.d.orgId, c.d.createdBy);
  const rows = await withVms(app.id, async (tx, a) => layOut(tx, a, await c.hold(tx), TUNING.drainMs, one ? 1 : undefined));
  if (!rows) throw new NotOurs();
  const none = comesBack && !rows.some((v) => v.sandboxId);
  const looks = await Promise.allSettled(rows.map((v, i) => advance(c, app, cfg, v, rows.length, none && i === 0)));
  const thrown = looks.flatMap((l) => (l.status === 'rejected' ? [l.reason] : []));
  const done = looks.flatMap((l) => (l.status === 'fulfilled' ? [l.value] : []));
  if (thrown.some((e) => e instanceof VmNotWanted)) throw new NotOurs();
  const failed = done.find((l) => 'failed' in l);
  if (failed && 'failed' in failed) {
    const { printed, asked, ...why } = failed.failed;
    return end(c, 'failed', why, async (tx) => {
      if (asked) await appendLog(tx, c.d.id, releaseLogText(asked, releaseSecrets(c.d), 'health', HEALTH_LOG_MAX));
      if (printed !== undefined) await saveAppLog(tx, c.d.id, printed, releaseSecrets(c.d));
    });
  }
  if (thrown.length) throw thrown.find((e) => e instanceof Refused) ?? thrown.find((e) => !(e instanceof NotYet)) ?? thrown[0];
  if (c.d.status === 'booting') {
    if (done.some((l) => l.v.state === 'starting')) return TUNING.pollMs / 2;
    if (stepOf(c.d, 'build')?.status === 'done' && !await mayRun(c, app, done[0]!.v.sandboxId!)) return end(c, 'failed', NOT_WAITING);
    await c.write({ status: 'checking', steps: withSteps(c.d.steps, { boot: 'done', health: 'running' }) });
    return 0;
  }
  if (done.some((l) => l.v.state !== 'ready')) return nextLook(done);
  // From here a cancel is refused: the URL is about to move.
  await c.write({ switchingAt: new Date(), steps: withSteps(c.d.steps, { health: 'done', switch: 'running' }) });
  return switchOver(c, app);
}

/**
 * The switch. What serves is app_vms: the new release's VMs do and the others
 * drain, in one statement with everything that says so. The app's row moves
 * with them, first, because it is where a deleted or stopped app and a newer
 * release refuse it. Where that row is in another database it is committed
 * just before the rest: until the rest is, what served still does, and the next
 * try finishes it.
 */
async function switchOver(c: Claim, app: AppRow): Promise<Next> {
  await pause('switch:begun', c.d);
  let vms = 0;
  // Without an address there are no requests to finish, and two of a queue's consumers can do the same work twice.
  const drainMs = app.accessMode === 'none' ? 0 : TUNING.drainMs;
  const r = await c.whileOurs(async (tx) => {
    // Another control plane may have booted its VM, or checked it, and known nothing of the row.
    const now = await appOf(c.d, GLOBAL_DB_IS_SEPARATE ? dbGlobal : tx);
    if (now && !now.deletedAt) await vmsOf(tx, now, TUNING.drainMs);
    const mine = await tx.select().from(appVms).where(and(eq(appVms.deploymentId, c.d.id), inArray(appVms.state, ['ready', 'serving']))).orderBy(asc(appVms.createdAt), asc(appVms.id));
    const [first] = mine;
    if (!first && !isSite(c.d.source)) return { ok: false as const, reason: 'gone' as const };
    const r = await switchApp(app.id, { id: c.d.id, seq: c.d.seq, sandboxId: first?.sandboxId ?? null, config: c.d.config }, GLOBAL_DB_IS_SEPARATE ? dbGlobal : tx);
    if (!r.ok) return r;
    await pause('switch:moved', c.d);
    // Whatever else was live was replaced by this, however many switches ago.
    await tx.update(appDeployments).set({ status: 'superseded', runAt: later(drainMs), attempts: 0 })
      .where(and(eq(appDeployments.appId, app.id), eq(appDeployments.status, 'live'), ne(appDeployments.id, c.d.id)));
    const [row] = await tx.update(appDeployments).set({ status: 'live', steps: withSteps(c.d.steps, { switch: 'done' }), finishedAt: new Date(), errorMessage: null })
      .where(and(eq(appDeployments.id, c.d.id), eq(appDeployments.leaseOwner, c.token), eq(appDeployments.status, 'checking'))).returning();
    if (!row) throw new NotOurs();
    // Their VMs keep serving the requests they have until the drain ends. One that a release still waiting has taken
    // over, to go back to what the app ran before, was not replaced by this: it is that one's to switch to.
    await drain(tx, sql`${appVms.appId} = ${app.id} AND ${appVms.deploymentId} <> ${c.d.id}
      AND NOT EXISTS (SELECT 1 FROM app_deployments o WHERE o.id = ${appVms.deploymentId} AND o.status IN ('queued', 'building', 'booting', 'checking'))`, drainMs);
    await markLive(tx, c.d, vms = mine.length);
    c.d = row;
    return r;
  });
  if (r.ok) platformLine(app, c.d.id, { what: 'release_live', vms }, { release: c.d.seq });
  if (!r.ok) {
    return r.reason === 'newer_live' ? end(c, 'superseded', null)
      : end(c, 'cancelled', { code: 'cancelled', message: r.reason === 'gone' ? 'its VMs were deleted' : `the app was ${r.reason}` });
  }
  appRouteChanged(r.app);
  await pause('switch:done', c.d);
  await expireOldReleases(app.id);
  await refreshAppState(app.id);
  // The count may have changed while it was on its way.
  return ended(c, app, tend);
}

/**
 * Whether the live release has no VM that works or can still come back: one was given up on, or its host is lost. Not once
 * a VM that was tried after another was given up has failed as well: then the app itself does, and a next one would too.
 */
function noneWorks(own: VmRow[]): boolean {
  const spent = (v: VmRow) => v.restarts >= HEALTH.maxRecoveries, made = own.filter((v) => v.sandboxId);
  const out = made.filter((v) => v.state === 'serving' && v.health === 'unhealthy' && (spent(v) || v.detail === HOST_LOST));
  return out.length === made.length && !own.some((v) => spent(v) && out.some((o) => !!o.unhealthySince && o.unhealthySince < v.stateAt));
}

/**
 * The live release's VMs, brought to what the app wants: missing ones are made
 * and checked, those too many or replaced are deleted once they have drained.
 * A VM that cannot be made is tried again as often as a recovery is
 * (apps/monitor.ts) and no more; the others serve on. While another release is
 * on its way nothing is added: that one brings its own.
 *
 * One that is given up, or one too many, holds its place from then until it has
 * ended, for as long as that is waited for (platform.ts endOf): no more of them
 * run than the app wants. Only while none serves is one more let on its way, and
 * that too waits once there may be TUNING.maxExtra more than it wants.
 */
async function tend(c: Claim, app: AppRow): Promise<Next> {
  const cfg = releaseConfig(c.d, app);
  let told: string | null = null;
  const rows = await withVms(app.id, async (tx, a) => {
    const d = await c.hold(tx);
    // First what serves, as the app's row has it: nothing below may take the VM the URL points at for one still on its way.
    await vmsOf(tx, a, TUNING.drainMs);
    const live = a.currentDeploymentId === d.id;
    if (live) await drain(tx, sql`${appVms.appId} = ${a.id} AND ${orphansOf(d.id)}`, 0);
    // Stopped while it was given more: what does not serve yet is made again by the next start. So for one whose
    // organization may not use Apps any more: what serves is left, and it gets no more until it may again.
    const grows = !a.stoppedAt && appsEnabled(a.orgId);
    if (live && !grows) await drain(tx, sql`${appVms.deploymentId} = ${d.id} AND ${appVms.state} <> 'serving'`, 0);
    if (live && grows && !await pendingRelease(a.id, tx)) {
      try { await layOut(tx, a, d, TUNING.drainMs); } catch (e) { if (!(e instanceof Refused)) throw e; told = e.message; }
      await repoint(tx, a);
      return rowsOf(tx, a.id, sql`(${appVms.state} <> 'draining' OR (${drainsOf(c.d.id)}))`);
    }
    return rowsOf(tx, a.id, drainsOf(c.d.id));
  });
  if (!rows) return 0; // deleted meanwhile
  if (told) console.warn(`[apps] ${app.id}: ${told}`);
  const now = Date.now();
  const wait: number[] = told ? [5 * 60_000] : [];
  const going = rows.filter((v) => v.state === 'draining');
  let held = 0, idle = 0;
  await Promise.all(going.map(async (v) => {
    // One left of another release holds none: a deploy brings its VMs beside those that serve.
    const { left, holds } = v.sandboxId && v.drainUntil && v.deploymentId === c.d.id ? await on.endOf(v.sandboxId, v.drainUntil) : { left: (v.drainUntil?.getTime() ?? 0) - now, holds: false };
    if (holds) held++;
    if (left > 0) return void wait.push(left);
    const gone = await discard(c, v, holds);
    if (gone === 'asked') wait.push(ASK.againMs);
    else if (!gone) wait.push(backoffMs(v.deleteFailures) / 4);
    // Its host answers at once, or not for long: looked at less and less often.
    else if (holds) { idle++; wait.push(Math.min(Math.max(TUNING.pollMs, -left / 4), 10 * TUNING.pollMs)); }
    // It may have been the last the rows had to decide about (vms.ts layOut).
    else if (v.perVm) wait.push(0);
  }));
  let came = false;
  const own = rows.filter((v) => v.deploymentId === c.d.id && v.state !== 'draining'), none = !own.some((v) => v.state === 'serving' && !v.unhealthySince);
  // How many can be made now: one for each free place. While none serves, one more than that is let on its way.
  let free = Math.min(Math.max(0, own.length - held) + (none ? 1 : 0), own.length + TUNING.maxExtra - held) - own.filter((v) => v.sandboxId).length;
  let back = noneWorks(own);
  const looks = await Promise.allSettled(own.filter((v) => v.state !== 'serving').map(async (v) => {
    if (v.restarts >= HEALTH.maxRecoveries && !v.sandboxId) return; // given up on until its owner acts
    if (v.nextRestartAt && !v.sandboxId && v.nextRestartAt.getTime() > now) return void wait.push(v.nextRestartAt.getTime() - now);
    if (!v.sandboxId && free-- < 1) return; // the ones that hold a place are looked at again
    const first = back;
    back = false; // before anything is waited for: the others are looked at side by side with it
    let look: Look;
    try { look = await advance(c, app, cfg, v, own.length, first); }
    catch (e) {
      if (e instanceof VmNotWanted) return void wait.push(TUNING.pollMs);
      if (e instanceof NotYet) { await setVm(v, { error: storable(e.message, c.d) }); return void wait.push(e.retryMs); }
      if (!(e instanceof Refused)) throw e;
      look = { v, failed: { code: e.code, message: e.message } };
    }
    if ('failed' in look) { wait.push(await again(c, look.v, look.failed)); return; }
    if (look.v.state === 'ready') came = await serve(c, look.v) || came;
    wait.push(look.v.state === 'ready' ? 0 : nextLook([look]));
  }));
  const broke = looks.find((l) => l.status === 'rejected');
  if (broke) throw broke.reason;
  if (came || going.length > idle) await refreshAppState(app.id);
  const look = await lookAtPorts(c, cfg, rows);
  if (look !== null) wait.push(look);
  return wait.length ? Math.max(0, Math.min(...wait)) : null;
}

/**
 * The health check asks the main port alone. Of the others the release's log says, once, that nothing listens there: it is
 * a note, and the release stays live. Returns how long until it is time to look; null when there is nothing to look at.
 */
async function lookAtPorts(c: Claim, cfg: ReleaseConfig, rows: VmRow[]): Promise<number | null> {
  const vm = rows.find((v) => v.deploymentId === c.d.id && v.state === 'serving')?.sandboxId;
  if (!vm || !c.d.finishedAt || !Object.keys(cfg.ports ?? {}).length) return null;
  const since = Date.now() - c.d.finishedAt.getTime();
  if (since < TUNING.portsLookMs) return TUNING.portsLookMs - since;
  if (since > TUNING.portsLookMaxMs) return null;
  const note = notListening(await on.listening(vm), cfg);
  if (note) await c.whileOurs(async (tx) => { if (!await logHas(tx, c.d.id, note)) await appendLog(tx, c.d.id, note); });
  return null;
}

/** A VM of the live release passed its check: it serves, if it is still wanted. */
async function serve(c: Claim, v: VmRow): Promise<boolean> {
  const serves = !!await withVms(v.appId, async (tx, a) => {
    await c.hold(tx);
    if (a.currentDeploymentId !== v.deploymentId || a.stoppedAt) return false;
    // Fewer may be wanted than when its check began. Then as many serve without it, and it is one too many for the next look.
    const wanted = sql`(SELECT count(*) FROM app_vms o WHERE o.deployment_id = ${v.deploymentId} AND o.state = 'serving' AND o.unhealthy_since IS NULL) < ${replicasOf(a, c.d)}`;
    if (!await setVm(v, { state: 'serving', health: 'healthy', healthySince: new Date(), checkedAt: new Date(), unhealthySince: null, detail: null, error: null }, tx, wanted)) return false;
    await repoint(tx, a);
    return true;
  });
  if (serves) await pause('vm:serves', c.d);
  // In place of one that was lost, or did not come up.
  if (serves && v.restarts > 0) platformLine({ orgId: c.d.orgId, id: v.appId }, v.id, { what: 'recovered' }, { vm: v.sandboxId, release: c.d.seq });
  return serves;
}

/**
 * A VM of the live release did not come up: another is tried in its place, after a wait that grows. How long that is.
 * One whose app we could not ask is no word against the app: another may be on a host we reach, but that never takes
 * the last try.
 */
async function again(c: Claim, v: VmRow, failed: Failure): Promise<number> {
  const why = storable(failed.message, c.d), ms = backoffMs(v.restarts);
  // `unhealthy`: it goes where any sandbox would (vms.ts keptApart).
  const next = { restarts: Math.min(v.restarts + 1, HEALTH.maxRecoveries - (failed.why === 'unreachable' ? 1 : 0)), nextRestartAt: new Date(Date.now() + ms), error: why, health: 'unhealthy' as const, detail: why, unhealthySince: v.unhealthySince ?? new Date() };
  const done = await withVms(v.appId, async (tx) => {
    await c.hold(tx);
    return v.sandboxId ? replaceVm(tx, v, next) : !!await setVm(v, next, tx);
  });
  if (!done) return TUNING.pollMs;
  console.warn(`[apps] ${v.appId}: a VM did not come up (${next.restarts}/${HEALTH.maxRecoveries}): ${why}`);
  platformLine({ orgId: c.d.orgId, id: v.appId }, `${v.id}:${next.nextRestartAt.getTime()}`, { what: 'vm_failed', why: failed.why ?? failed.code, try: { n: next.restarts, of: HEALTH.maxRecoveries } }, { vm: v.sandboxId, release: c.d.seq });
  return v.sandboxId ? 0 : ms; // the VM given up is there to be deleted
}

/**
 * Delete a draining row's VM, then the row, unless that is to `stay`. False = not yet: the row stays, and says why and
 * how often. 'asked' = its program is still ending. That of a release that never served is not asked: it did not start,
 * or nobody has used it.
 */
async function discard(c: Claim, v: VmRow, stay = false): Promise<boolean | 'asked'> {
  await db.transaction((tx) => c.hold(tx));
  if (v.sandboxId && served(c.d)) {
    if (!await on.askToEnd(v.sandboxId)) return 'asked';
    await db.transaction((tx) => c.hold(tx));
  }
  // What a failed release printed last says why it failed: worth a wait, once.
  try { if (v.sandboxId && (await on.vmState(v.sandboxId)).state !== 'gone') await on.deleteVm(c.d, v.sandboxId, c.d.status === 'failed' && !v.deleteFailures); }
  catch (e: any) {
    await setVm(v, { deleteFailures: v.deleteFailures + 1, error: storable(String(e?.message ?? e).slice(0, 500), c.d) });
    console.warn(`[apps] ${v.appId}: ${e?.message ?? e}`);
    return false;
  }
  if (!stay) await db.delete(appVms).where(and(eq(appVms.id, v.id), eq(appVms.state, 'draining')));
  return true;
}

/**
 * Rows whose release gave its VM back, or is gone, with nobody left to look at them: a control plane from before app_vms
 * ended a release this one had booted, or deleted an app. Their VMs are deleted, if they are still there, and the rows
 * then. A live app's own worker does this for what drains there (tend). One that cannot be deleted now is as if it were
 * new, and comes after all the others: it never keeps them waiting. Nor does one whose program does not end: those are
 * asked side by side, and each has its ten seconds and no more (platform.ts askToEnd). Returns the rows deleted.
 */
export async function sweepVms(limit = 50): Promise<number> {
  const left = await db.select({ v: appVms, d: appDeployments, orgId: apps.orgId }).from(appVms).innerJoin(apps, eq(apps.id, appVms.appId)).leftJoin(appDeployments, eq(appDeployments.id, appVms.deploymentId))
    .where(and(or(isNull(appDeployments.id), isNotNull(appDeployments.vmRetiredAt)), sql`${appVms.stateAt} < ${later(-TUNING.orphanMs)}`)).orderBy(asc(appVms.stateAt)).limit(limit);
  let gone = 0;
  const putOff = (v: VmRow['id'], error?: string) => db.update(appVms)
    .set({ stateAt: sql`now()`, ...(error === undefined ? {} : { deleteFailures: sql`${appVms.deleteFailures} + 1`, error }) }).where(eq(appVms.id, v));
  const failed = async ({ v, d }: (typeof left)[number], e: any) => {
    const why = String(e?.message ?? e).slice(0, 500);
    console.warn(`[apps] ${v.appId}: a VM no release has could not be deleted: ${why}`);
    await putOff(v.id, d ? storable(why, d) : why).catch(() => {});
  };
  let going: typeof left = [];
  for (const o of left) {
    const { v } = o;
    try {
      const go = await db.transaction(async (tx) => {
        await lockApp(tx, v.appId);
        const [app] = await (GLOBAL_DB_IS_SEPARATE ? dbGlobal : tx).select().from(apps).where(eq(apps.id, v.appId)).limit(1);
        // First whoever took its VM over since: that is a release of its own (vms.ts).
        if (app && !app.deletedAt) await vmsOf(tx, app, TUNING.drainMs);
        const [still] = await tx.select({ retired: sql<boolean>`${appDeployments.id} IS NULL OR ${appDeployments.vmRetiredAt} IS NOT NULL`, vm: appVms.sandboxId, state: appVms.state }).from(appVms)
          .leftJoin(appDeployments, eq(appDeployments.id, appVms.deploymentId)).where(eq(appVms.id, v.id)).limit(1);
        // Never the VM the URL points at, whatever its row says.
        if (!still?.retired) return null;
        if (app && !app.deletedAt && still.vm && still.vm === app.currentSandboxId) return false;
        if (still.state !== 'draining') await drain(tx, sql`${appVms.id} = ${v.id}`, 0);
        return true;
      });
      if (go === false) await putOff(v.id);
      if (go) going.push(o);
    } catch (e) { await failed(o, e); }
  }
  while (going.length) {
    const next = going.values(), ending: typeof left = [];
    await Promise.all(Array.from({ length: 10 }, async () => {
      for (const o of next) {
        const { v, d, orgId } = o;
        try {
          if (v.sandboxId && !await on.askToEnd(v.sandboxId)) { ending.push(o); continue; }
          if (v.sandboxId) await on.deleteVm(d ?? { orgId, createdBy: null, config: null }, v.sandboxId);
          const [row] = await db.delete(appVms).where(and(eq(appVms.id, v.id), eq(appVms.state, 'draining'))).returning({ id: appVms.id });
          if (row) gone++;
        } catch (e) { await failed(o, e); }
      }
    }));
    going = ending;
    if (going.length) await Bun.sleep(ASK.againMs);
  }
  return gone;
}

/** Most of an error's message kept, in bytes. */
const ERROR_MAX = 500;
/**
 * End the release without it going live, and add the last of its log (`also`, or
 * `ran`: how its release command ended). It stays due until it holds nothing.
 */
async function end(c: Claim, status: 'failed' | 'cancelled' | 'superseded', e: Omit<Failure, 'printed' | 'asked'> | null, also?: (tx: Tx) => Promise<void>, ran?: Ran): Promise<Next> {
  const running = c.d.steps.find((s) => s.status === 'running')?.name ?? null;
  // Whatever said it: a build, a VM, a refusal, or the app's own health path in it.
  const said = e && { message: headBytes(storable(e.message, c.d), ERROR_MAX), hint: e.hint ? storable(e.hint, c.d) : null };
  const patch: Patch = {
    status, steps: endedSteps(c.d.steps, status === 'failed' ? 'failed' : 'skipped'), finishedAt: new Date(),
    error: e && { code: e.code, step: running, ...said!, ...(e.listensOn ? { listens_on: e.listensOn } : {}) }, errorMessage: said?.message ?? null,
  };
  await (ran ? c.writeOutcome(patch, ran) : c.write(patch, { also }));
  const { orgId, appId: id, seq: release } = c.d;
  if (status === 'failed') console.warn(`[apps] ${id}: release ${release} failed (${e?.code}): ${said?.message}`);
  platformLine({ orgId, id }, c.d.id, status === 'failed' ? { what: 'release_failed', why: e?.why ?? e?.code ?? 'internal' } : { what: `release_${status}` }, { release });
  await refreshAppState(id);
  return 0;
}

// ── giving back what a finished release holds ─────────────────────────────

async function giveBack(c: Claim, app: AppRow): Promise<Next> {
  if (c.d.releaseSandboxId) {
    if (!await endReleaseCmd(c)) return TUNING.pollMs;
    await c.write({ releaseSandboxId: null });
  }
  const d = c.d;
  if (d.status === 'live' && !app.deletedAt) return null;
  if (isSite(d.source)) return giveBackSite(c, app);
  if (!d.templateDeletedAt) await closeAbandonedBuild(c, app);
  // A create that was cut off can finish while this looks (Claim.made). What it
  // wrote is then not what was looked at: nothing is written off, the release is
  // still due, and the next try reads it again.
  if (!d.vmRetiredAt) {
    // From here none of its VMs can still be made: a create writes to a row that is starting.
    await db.transaction(async (tx) => { await c.hold(tx); await drain(tx, sql`${appVms.deploymentId} = ${d.id}`, 0); });
    const mine = await rowsOf(db, app.id, eq(appVms.deploymentId, d.id));
    const gone = await Promise.all(mine.map(async (v) => {
      // Never the VM the URL points at, whatever its row says.
      if (v.sandboxId && v.sandboxId === app.currentSandboxId && !app.deletedAt) return (await db.delete(appVms).where(eq(appVms.id, v.id))) && true;
      return discard(c, v);
    }));
    if (gone.includes(false)) throw new Error('a VM could not be deleted');
    if (gone.includes('asked')) return ASK.againMs;
    // One from before app_vms.
    const id = d.sandboxId && mine.some((v) => v.sandboxId === d.sandboxId) ? null : d.sandboxId ?? await on.findVm(d);
    // Never the VM the URL points at, whatever this row says.
    if (id && (id !== app.currentSandboxId || app.deletedAt)) await on.deleteVm(d, id);
    await c.write({ vmRetiredAt: new Date(), ...(id && !d.sandboxId ? { sandboxId: id } : {}) },
      { still: sql`${appDeployments.sandboxId} IS NOT DISTINCT FROM ${d.sandboxId} AND ${appDeployments.vmRetiredAt} IS NULL` });
  }
  await pause('release:vm-gone', d);
  if (!c.d.templateDeletedAt) await giveTemplateUp(c, d.templateId ?? await on.findBuild(app, d));
  // Also what a worker that died in the delete left: the release is due until this has worked.
  if (c.d.templateDeletedAt && c.d.templateId) await on.deleteTemplate(c.d, c.d.templateId);
  await pruneLogs(app.id);
  return null;
}

/**
 * A release that ended while its build ran, by a cancel or by giving up: stop
 * that, then keep the last of its output as any build's. Goes by the build that
 * is there under the release's own name, not by what the release says it was
 * doing. It comes before vm_retired_at is written, which the log's readers wait
 * for (api/apps.ts).
 */
async function closeAbandonedBuild(c: Claim, app: AppRow): Promise<void> {
  const d = c.d;
  if (d.error?.code === 'build_failed' || d.steps.find((s) => s.name === 'build')?.status === 'done') return; // closed with the build
  const id = await on.findBuild(app, d);
  if (!id) return;
  await on.stopBuild(d, id);
  // Done before, and what comes after it is tried again: the secrets go last, once the output is kept.
  if (await on.secretsForgotten(id)) return;
  const secrets = await buildSecrets(d, id);
  await c.write({ leaseExpiresAt: later(TUNING.leaseMs) }, { also: closeBuild(d, id, (await on.buildState(id)).logs, secrets) });
}

/**
 * Write that the release's template (`id`; null = it has none) is gone, before
 * it is deleted, unless the app still needs it. Under the app's lock, as a
 * rollback is: one that came first has queued a release that keeps it, one that
 * comes after finds it gone.
 */
async function giveTemplateUp(c: Claim, id: string | null): Promise<void> {
  c.d = await c.whileOurs(async (tx) => {
    if (id && (await keptReleases(c.d, tx)).some((r) => r.templateId === id)) return c.d;
    const gone = { templateDeletedAt: new Date() };
    // Every release that ran on it loses it, not only this one.
    if (id) {
      await tx.update(appDeployments).set(gone).where(and(
        eq(appDeployments.appId, c.d.appId), eq(appDeployments.templateId, id), isNull(appDeployments.templateDeletedAt),
        ne(appDeployments.id, c.d.id), inArray(appDeployments.status, ['superseded', 'failed', 'cancelled'])));
    }
    const [row] = await tx.update(appDeployments).set({ ...gone, templateId: id }).where(and(
      eq(appDeployments.id, c.d.id), sql`${appDeployments.templateId} IS NOT DISTINCT FROM ${c.d.templateId}`)).returning();
    if (!row) throw new NotOurs(); // made just now (Claim.made): it is due again
    return row;
  });
}

/**
 * Give back a static release's site once nothing can roll back to it, and remove the site when that was the last
 * release that needed it. The release says it needs it no more under the app's lock, where a new one would take it
 * up (deploys.ts siteOf), and stays due until the site is gone: with no storage to delete from, that is later.
 */
async function giveBackSite(c: Claim, app: AppRow): Promise<Next> {
  await pause('site:giving-back', c.d);
  const unneeded = await db.transaction(async (tx) => {
    await lockApp(tx, app.id);
    if (!c.d.templateDeletedAt) {
      const kept = (await keptReleases(c.d, tx)).some((r) => r.id === c.d.id);
      await c.write({ vmRetiredAt: c.d.vmRetiredAt ?? new Date(), ...(kept ? {} : { templateDeletedAt: new Date() }) }, { within: tx });
      if (kept) return null;
    }
    const { siteId } = c.d;
    if (!siteId) return null;
    const [other] = await tx.select({ id: appDeployments.id }).from(appDeployments)
      .where(and(eq(appDeployments.appId, app.id), eq(appDeployments.siteId, siteId), isNull(appDeployments.templateDeletedAt))).limit(1);
    await pause('site:decided', c.d);
    return other ? null : siteId;
  });
  await pause('site:given-back', c.d);
  if (unneeded) await removeSite({ id: unneeded, orgId: c.d.orgId });
  return null;
}

/**
 * The releases an app keeps the image of to go back to: the last keepReleases
 * that can be (state.ts restorable). Which old images are kept is said here and
 * nowhere else. An older one can be gone back to until its image goes, and a
 * rollback that comes first keeps it. Nobody goes back to a preview's: it keeps
 * the last, which is the one it runs.
 */
async function rollbackTargets(appId: string, on: Pick<Tx, 'select'> = db): Promise<string[]> {
  const rows = await on.select({ id: appDeployments.id, status: appDeployments.status, steps: appDeployments.steps, templateId: appDeployments.templateId, siteId: appDeployments.siteId, templateDeletedAt: appDeployments.templateDeletedAt, previewOf: apps.previewOf })
    .from(appDeployments).leftJoin(apps, eq(apps.id, appId)).where(and(eq(appDeployments.appId, appId), inArray(appDeployments.status, ['live', 'superseded']), isNull(appDeployments.templateDeletedAt)))
    .orderBy(desc(appDeployments.seq));
  return rows.filter(restorable).slice(0, rows[0]?.previewOf ? 1 : TUNING.keepReleases).map((r) => r.id);
}

/**
 * Releases whose template or static site the app still needs: the live one,
 * those kept to go back to, and any that is queued or running. None once the
 * app is deleted.
 */
async function keptReleases(d: DeploymentRow, tx: Tx): Promise<{ id: string; templateId: string | null }[]> {
  const app = await appOf(d, GLOBAL_DB_IS_SEPARATE ? dbGlobal : tx);
  if (!app || app.deletedAt) return [];
  return tx.select({ id: appDeployments.id, templateId: appDeployments.templateId })
    .from(appDeployments).where(and(eq(appDeployments.appId, app.id), isNull(appDeployments.templateDeletedAt),
      or(isNotNull(appDeployments.templateId), isNotNull(appDeployments.siteId)),
      or(eq(appDeployments.id, app.currentDeploymentId ?? ''), inArray(appDeployments.status, PENDING as string[]),
        inArray(appDeployments.id, await rollbackTargets(app.id, tx)))));
}

/** Keep the logs of the app's newest releases. Whatever way a release ends, it comes by here. */
async function pruneLogs(appId: string): Promise<void> {
  await db.delete(appDeploymentLogs).where(sql`${appDeploymentLogs.deploymentId} IN (
    SELECT id FROM app_deployments WHERE app_id = ${appId} ORDER BY seq DESC OFFSET ${TUNING.keepLogs})`);
}

/**
 * Whether another release answers for d's template. Releases share one when
 * only the environment changed. The newest that went live (or was to) answers
 * for it: it falls due when it leaves the kept range, and its give back is
 * every release's. The others can go before the template does.
 */
const sharesTemplate = sql`EXISTS (
  SELECT 1 FROM app_deployments o
   WHERE o.app_id = d.app_id AND o.template_id = d.template_id AND o.template_deleted_at IS NULL
     AND o.status IN ('live', 'superseded') AND (o.seq > d.seq OR d.status IN ('failed', 'cancelled')))`;

/** Make releases that are not `kept` (rollbackTargets) due, so their templates and static sites go. */
async function giveBackOldReleases(appId: string, kept: string[], only = sql``): Promise<void> {
  await db.execute(sql`
    UPDATE app_deployments d SET run_at = now(), attempts = 0
     WHERE d.app_id = ${appId} AND d.status = 'superseded' AND d.run_at IS NULL
       AND COALESCE(d.template_id, d.site_id) IS NOT NULL AND d.template_deleted_at IS NULL
       AND ${notInArray(sql`d.id`, kept)} AND NOT ${sharesTemplate} ${only}`);
}
/** What a switch does for the releases before it. A process that dies between the two leaves it to pruneOldDeployments. */
async function expireOldReleases(appId: string): Promise<void> {
  const kept = await rollbackTargets(appId);
  await giveBackOldReleases(appId, kept);
  await pruneLogs(appId);
  await pruneDeployments(appId, kept);
}

/**
 * Ended, given back, nothing due, and no worker cut off inside a create that may
 * still finish it. vm_retired_at is written after its log is closed (giveBack),
 * so a release is never deleted with a log that is still to get its end.
 */
const settled = () => sql`
  d.status IN ('superseded', 'failed', 'cancelled') AND d.run_at IS NULL AND d.lease_owner IS NULL AND d.vm_retired_at IS NOT NULL
  AND d.release_sandbox_id IS NULL
  AND (d.started_at IS NULL OR COALESCE(d.finished_at, d.created_at) < ${later(-TUNING.endedKeepMs)})`;

/**
 * Delete the rows of an app's releases that can never matter again: settled,
 * past keepDeployments or maxDeploymentAgeDays, the VM gone, the template or
 * static site given back or answered for by another. Kept whatever their age:
 *   - the newest, whose number the next one is counted from;
 *   - the one the URL points at, and those `kept` to go back to (rollbackTargets).
 * A log goes with its release (ON DELETE CASCADE).
 */
async function pruneDeployments(appId: string, kept: string[]): Promise<number> {
  // Settled is asked again of the row itself: one claimed or made due since it
  // was ranked is checked as it is now, and kept.
  const rows = await db.execute(sql`
    DELETE FROM app_deployments d WHERE ${settled()} AND d.id IN (
      SELECT d.id FROM (
        SELECT id, app_id, seq, status, created_at, template_id, site_id, template_deleted_at, row_number() OVER (ORDER BY seq DESC) AS n
          FROM app_deployments WHERE app_id = ${appId}) d
        JOIN apps a ON a.id = d.app_id AND a.deleted_at IS NULL
       WHERE d.n > 1 AND d.id IS DISTINCT FROM a.current_deployment_id
         AND (d.n > ${TUNING.keepDeployments} OR d.created_at < now() - make_interval(days => ${TUNING.maxDeploymentAgeDays}))
         AND ${notInArray(sql`d.id`, kept)}
         AND (d.template_deleted_at IS NOT NULL OR (d.site_id IS NULL AND (d.template_id IS NULL OR ${sharesTemplate}))))
    RETURNING d.id`) as any[];
  return rows.length;
}

/**
 * A deleted app keeps no release once all that one held is gone. Under the
 * app's lock: a deploy that found the app just before it was deleted counts its
 * number from the last release, so it goes first and this looks after it.
 */
async function pruneDeletedApp(appId: string): Promise<number> {
  return db.transaction(async (tx) => {
    await lockApp(tx, appId);
    const rows = await tx.execute(sql`
      DELETE FROM app_deployments d USING apps a
       WHERE d.app_id = ${appId} AND a.id = d.app_id AND a.deleted_at IS NOT NULL
         AND ${settled()} AND d.template_deleted_at IS NOT NULL
      RETURNING d.id`) as any[];
    return rows.length;
  });
}

/** The app the last pass of the sweep below ended at; null until this process has made one. */
let pruneAfter: string | null = null;
/**
 * The same for apps that stopped going live, or were deleted: no switch does it
 * for them. The next `limitApps` apps that have releases, in turn, so a pass
 * costs the same however many there are. The first starts anywhere, so that
 * processes that live shorter than a whole round still reach every app.
 * Returns the releases deleted. It also finds what a switch did not come to: its
 * process died after the app had moved and before the releases that fell out of
 * the kept range were made due. Of static releases only: without that their
 * sites, up to 10,000 rows each, would stay for good.
 */
export async function pruneOldDeployments(limitApps = 50): Promise<number> {
  if (pruneAfter === null) {
    const [at] = await db.execute(sql`SELECT id FROM apps ORDER BY id OFFSET floor(random() * (SELECT count(*) FROM apps))::bigint LIMIT 1`) as any[];
    pruneAfter = at?.id ?? '';
  }
  const next = await db.execute(sql`
    SELECT n.app_id, a.deleted_at IS NOT NULL AS deleted
      FROM (SELECT DISTINCT app_id FROM app_deployments WHERE app_id > ${pruneAfter} ORDER BY app_id LIMIT ${limitApps}) n
      JOIN apps a ON a.id = n.app_id ORDER BY n.app_id`) as any[];
  pruneAfter = next.length < limitApps ? '' : next.at(-1)!.app_id as string;
  let deleted = 0;
  for (const a of next) {
    try {
      if (a.deleted) { deleted += await pruneDeletedApp(a.app_id); continue; }
      const kept = await rollbackTargets(a.app_id);
      await giveBackOldReleases(a.app_id, kept, sql`AND d.site_id IS NOT NULL`);
      deleted += await pruneDeployments(a.app_id, kept);
    } catch (e: any) { console.warn(`[apps] prune ${a.app_id}: ${e?.message ?? e}`); }
  }
  return deleted;
}

// ── driving ───────────────────────────────────────────────────────────────

async function drive(c: Claim): Promise<void> {
  const renew = setInterval(() => { void c.renew().catch(() => {}); }, TUNING.leaseMs / 3);
  let next: Next;
  let attempts: number | undefined = 0;
  try {
    next = await step(c);
  } catch (e: any) {
    if (e instanceof NotOurs) {
      // Cancelled under us: its row says what is left to do. Only let go of it.
      await db.update(appDeployments).set({ leaseOwner: null, leaseExpiresAt: null })
        .where(and(eq(appDeployments.id, c.d.id), eq(appDeployments.leaseOwner, c.token)));
      return;
    }
    const pending = (ACTIVE as string[]).includes(c.d.status) || c.d.status === 'queued';
    const moved = c.d.switchingAt !== null;
    // Only how its command ended is left to write: release() does, and what is said here would hide that it was sent.
    const sent = c.d.releaseSentAt !== null && stepOf(c.d, 'release')?.status === 'running';
    if (e instanceof Refused && pending && !moved) {
      next = await end(c, 'failed', { code: e.code, message: e.message, hint: e.hint }).catch(() => TUNING.pollMs);
    } else if (e instanceof NotYet) {
      next = e.retryMs;
    } else if (pending && !moved && !sent && c.d.attempts >= TUNING.maxAttempts) {
      console.warn(`[apps] release ${c.d.id}: giving up in ${c.d.status} after ${c.d.attempts} tries: ${e?.message ?? e}`);
      next = await end(c, 'failed', { code: 'internal', message: 'the deploy hit an error on our side and could not continue', hint: 'Deploy again. If it keeps happening, contact support with this deploy\'s id.' }).catch(() => TUNING.pollMs);
    } else {
      // Something on our side: again, slower each time. What a finished release
      // holds is retried for as long as it takes; leaving it would bill on.
      attempts = undefined;
      next = Math.min(5 * 60_000, 2000 * 2 ** Math.min(c.d.attempts, 8));
      console.warn(`[apps] release ${c.d.id} (${c.d.status}): ${e?.message ?? e}; again in ${Math.round(next / 1000)} s`);
    }
  } finally {
    clearInterval(renew);
  }
  // A cancel or a delete that landed during the step made the row due now. A cancel also changed its status; a
  // delete of the app leaves a finished release's as it was, so the time tells. Keep their run_at.
  const runAt = next === null ? null : later(next);
  await db.update(appDeployments).set({
    leaseOwner: null, leaseExpiresAt: null, ...(attempts === undefined ? {} : { attempts }),
    runAt: sql`CASE WHEN ${appDeployments.status} = ${c.d.status} AND (${appDeployments.runAt} IS NULL OR ${appDeployments.runAt} <= ${c.at}::timestamptz) THEN ${runAt}::timestamptz ELSE ${appDeployments.runAt} END`,
  }).where(and(eq(appDeployments.id, c.d.id), eq(appDeployments.leaseOwner, c.token)));
}

const running: Record<Lane, number> = { deploys: 0, sites: 0 };
let timer: ReturnType<typeof setTimeout> | null = null;
let timerAt = Infinity;

/** Work on what is due, then sleep until the next thing this process knows of. */
export function kickApps(): void {
  // Each takes everything due in turn, so a kick adds one or two, not all.
  while (running.deploys < TUNING.perProcess) { run('deploys'); if (running.deploys >= 2) break; }
  while (running.sites < TUNING.sitesPerProcess) run('sites');
}

function run(lane: Lane): void {
  running[lane]++;
  let counted = true;
  const leave = () => { if (counted) { counted = false; running[lane]--; } };
  void (async () => {
    try {
      while (counted) {
        const c = await (lane === 'sites' ? claimSite() : claim('deploys'));
        if (!c) break;
        c.onlyWaits = () => { leave(); kickApps(); };
        try { await drive(c); } finally { if (lane === 'sites') busy.delete(c.d.orgId); }
        // Its next step may be the other lane's, which could be asleep.
        if (isSite(c.d.source)) setTimeout(kickApps, 0);
      }
      // Another has its place: what comes next is for whoever is free.
      if (!counted) kickApps();
      await sleepUntilDue(lane);
    } catch (e: any) {
      console.warn(`[apps] deploy worker: ${e?.message ?? e}`);
      wakeIn(5000);
    } finally {
      leave();
    }
  })();
}

function wakeIn(ms: number): void {
  const at = Date.now() + ms;
  if (timer && at >= timerAt) return;
  if (timer) clearTimeout(timer);
  timerAt = at;
  timer = setTimeout(() => { timer = null; timerAt = Infinity; kickApps(); }, ms);
  timer.unref?.();
}

async function sleepUntilDue(lane: Lane): Promise<void> {
  if (!cfgBool(K.APPS_ENABLED)) return; // turned on again, the leader's loop starts it
  const [r] = await db.execute(sql`
    SELECT extract(epoch FROM min(GREATEST(run_at, COALESCE(lease_expires_at, run_at))) - now()) * 1000 AS ms
      FROM app_deployments d WHERE ${inLane(lane)}`) as any[];
  if (r?.ms !== null && r?.ms !== undefined) wakeIn(Math.max(250, Math.min(Number(r.ms), 60_000)));
}

/**
 * Deletes that died between the app and its releases: the app is gone, and a
 * release of it still holds a VM or a template with nothing due.
 */
export async function sweepDeletedApps(): Promise<number> {
  const rows = await db.execute(sql`
    SELECT DISTINCT d.app_id FROM app_deployments d JOIN apps a ON a.id = d.app_id
     WHERE a.deleted_at IS NOT NULL AND d.run_at IS NULL AND d.lease_owner IS NULL
       AND (d.vm_retired_at IS NULL OR d.template_deleted_at IS NULL)
     LIMIT 50`) as any[];
  for (const r of rows) await releaseDeletedApp(r.app_id);
  return rows.length;
}

/**
 * Deploys a control plane from before the queue was running when it went away.
 * They ran inside it, so nothing else moves them, and one blocks its app.
 */
export async function closeAbandonedDeploys(olderThanS = 45 * 60): Promise<number> {
  const rows = await db.execute(sql`
    UPDATE app_deployments SET status = 'failed', finished_at = now(), run_at = now(),
           error_message = 'deploy abandoned: the control plane running it stopped before it finished'
     WHERE status IN ('building', 'booting') AND run_at IS NULL AND lease_owner IS NULL
       AND created_at < now() - ${`${olderThanS} seconds`}::interval
    RETURNING app_id`) as any[];
  for (const r of rows) await refreshAppState(r.app_id);
  return rows.length;
}

let started = false;
/** The region leader's backstop: whatever a dead control plane left due. */
export function startAppsWorker(isLeader: () => boolean, everyMs = 5000): void {
  if (started) return;
  started = true;
  let n = 0;
  setInterval(() => {
    if (!isLeader()) return;
    const minute = n % 12 === 0, hour = n++ % 720 === 0;
    // With Apps off too: a domain proved before must not come back proved when Apps does, if its DNS moved on meanwhile.
    if (minute) void recheckDomains().catch((e) => console.warn(`[apps] domain checks: ${e?.message ?? e}`));
    if (minute) void dropPullRequests().catch((e) => console.warn(`[apps] pull requests: ${e?.message ?? e}`));
    if (!cfgBool(K.APPS_ENABLED)) return;
    kickApps();
    if (minute) {
      void sweepDeletedApps().then(() => closeAbandonedDeploys()).then(() => sweepVms()).then(() => pruneOldDeployments()).catch((e) => console.warn(`[apps] sweep: ${e?.message ?? e}`));
    }
    if (hour) {
      const failed = (what: string) => (e: any) => { if (!(e instanceof NoSiteStorage)) console.warn(`[apps] sweep of static ${what}: ${e?.message ?? e}`); };
      void sweepSites().catch(failed('sites'));
      void sweepUploads().catch(failed('uploads'));
    }
  }, everyMs).unref?.();
}
onEnqueued(kickApps);
