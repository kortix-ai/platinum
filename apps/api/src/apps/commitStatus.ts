// What GitHub shows on a commit about the apps deployed from it: one status for each app, `platinum/<slug>`, that says
// how the app's newest release of that commit did.
//
// No deploy waits for it, and nothing about it is stored. Every few seconds the leader of the region reads all releases
// of the last hours and sends what GitHub is not known to show. How long one waited, in which order they were written
// and what an earlier pass missed makes no difference: what is sent is what the releases say now.
//
// Best effort, for STATUS.windowMs after a release was queued. GitHub shows the last status it got, and one that was
// given up on can still arrive after a newer one. So after a request that had no answer GitHub is asked what it shows,
// and a new leader, which cannot know what the one before it sent, asks about all that it finds.
//
// Only a release that has GitHub's own number of its repository can have a status (schema.ts DeployCommit). A rollback
// and a recovery have none: they go back to what has said already how it did. Nor has a preview's: the app and its
// previews can be at one commit, and the status is about the app.
import { sql } from 'drizzle-orm';
import { encodeTime } from 'ulid';
import { cfgBool, K } from '../config';
import { db } from '../db/client';
import { GitHubError } from '../github/client';
import { configuredPublicAppOrigin } from '../publicUrl';
import { GitHubWait, callRepo, githubAppConfigured, mayNot, type AppRepo } from './github';
import { Places } from './places';
import type { DeployErrorCode, DeployStep } from './schema';
import { PENDING, served, type DeploymentStatus } from './state';

/** Its times and limits; tests change them. */
export const STATUS = {
  /** A read of as many releases as it takes at most is some 50 ms of the database's time. */
  everyMs: 10_000,
  /** How long after a release was queued its status is kept right. */
  windowMs: 12 * 3_600_000,
  /** And how long it can say that it is deploying. One that began ends in under 3 hours (worker.ts TUNING), so its end is said in the window too. */
  deployingMs: 9 * 3_600_000,
  /** Releases read at once: the newest. */
  releases: 10_000,
  /** Installations served at once, each with one request at a time and this long after it. */
  installations: 8,
  paceMs: 1_000,
  /** After a request that had no answer: when GitHub is asked what it shows. And how long an installation rests that it refuses. */
  againMs: 60_000,
  /** How often a status that GitHub does not show any more is sent again. */
  corrections: 3,
};

type Says = { state: 'pending' | 'success' | 'failure' | 'error'; text: string };
/** Fixed words, never what a build or an app printed: on a public repository everybody can read them. */
const DEPLOYING: Says = { state: 'pending', text: 'Deploying' };
const DEPLOYED: Says = { state: 'success', text: 'Deployed' };
const REPLACED: Says = { state: 'error', text: 'Replaced by a newer deploy' };
/** 'failure' is about the app, 'error' is not. */
const ENDED: Record<DeployErrorCode, Says> = {
  build_failed: { state: 'failure', text: 'The build failed' },
  release_failed: { state: 'failure', text: 'The release command failed' },
  boot_failed: { state: 'failure', text: 'The app did not start' },
  health_failed: { state: 'failure', text: 'The app did not pass its health check' },
  quota: { state: 'error', text: "The organization's limit is reached" },
  cancelled: { state: 'error', text: 'Cancelled' },
  internal: { state: 'error', text: 'Something went wrong on our side' },
};
const words = (s: Says): string => `${s.state}: ${s.text}`;

type Release = {
  id: string; app_id: string; seq: number; slug: string; status: DeploymentStatus; code: DeployErrorCode | null;
  /** Of one that was superseded, its last: all that state.ts served() reads. */
  steps: DeployStep[];
  /** Queued less than STATUS.deployingMs ago. */
  recent: boolean;
  sha: string; repo: AppRepo;
};

/** The releases of the window that began, where the organization still has a connection to their installation; newest first. */
const releases = async (): Promise<Release[]> => await db.execute(sql`
  SELECT d.id, d.app_id, d.seq, a.slug, d.status, d.error->>'code' AS code,
         CASE d.status WHEN 'superseded' THEN jsonb_path_query_array(d.steps, '$[*] ? (@.name == "switch")') ELSE '[]' END AS steps,
         d.created_at > now() - make_interval(secs => ${STATUS.deployingMs / 1000}) AS recent, d.commit->>'sha' AS sha, d.commit->'repo' AS repo
    FROM app_deployments d JOIN apps a ON a.id = d.app_id
   WHERE d.id >= ${`dpl_${encodeTime(Date.now() - STATUS.windowMs, 10)}`} AND d.started_at IS NOT NULL AND d.restore_of IS NULL AND a.preview_of IS NULL
     AND EXISTS (SELECT 1 FROM git_connections g WHERE g.org_id = d.org_id AND g.kind = 'github_app_installation' AND g.deleted_at IS NULL
       AND to_jsonb(g.installation_id) = d.commit->'repo'->'installationId')
   ORDER BY d.id DESC LIMIT ${STATUS.releases + 1}`) as unknown as Release[];

/** How a release stands, where one that was superseded never served. */
export const standing = (status: DeploymentStatus, code: DeployErrorCode | null): Says =>
  (PENDING as string[]).includes(status) ? DEPLOYING : status === 'live' ? DEPLOYED : status === 'superseded' ? REPLACED
    : status === 'cancelled' ? ENDED.cancelled : ENDED[code ?? 'internal'] ?? ENDED.internal;

/** What a release says on its commit; null: nothing any more. */
function saysOf(d: Release): Says | null {
  if ((PENDING as string[]).includes(d.status) && !d.recent) return null;
  return served(d) ? DEPLOYED : standing(d.status, d.code);
}

/** The release in the dashboard. None where this control plane has not been told its dashboard's address. */
export function linkOf(d: Pick<Release, 'id' | 'app_id'>): string | undefined {
  try { return new URL(`/dashboard#apps/${d.app_id}/deployments/${d.id}`, configuredPublicAppOrigin() || process.env.APP_BASE_URL).href; }
  catch { return undefined; }
}

/** One status on GitHub: an app's, on one commit. */
type Line = {
  context: string;
  /** The release that speaks for the app, and what it says now. */
  by: Release; says: Says | null;
  /** What GitHub shows as far as this process knows: what it was sent last, or was found to show since. Undefined: not known. */
  shows?: string;
  /** When to ask it (Infinity: no need to), and whether to ask once more after that. */
  askAt: number; askTwice: boolean;
  corrections: number;
};
const toDo = (l: Line): boolean => l.says !== null && (l.askAt <= Date.now() || l.shows !== words(l.says));

/** Whether a request that failed may have been carried out all the same: GitHub gave no answer, or one that says nothing. */
const unsure = (e: unknown): boolean => !(e instanceof GitHubError) || e.status >= 500;
/** Whether GitHub will never take it: it does not know the commit, the App was not given the repository, or the commit has 1,000 statuses of this name. */
const never = (e: unknown): boolean => e instanceof GitHubError && (e.status === 404 || e.status === 422) && !mayNot(e);

async function send(l: Line): Promise<void> {
  const { by, context } = l, says = l.says!;
  let done = false;
  try {
    const r = await callRepo(by.repo, 'status', `statuses/${by.sha}`, { method: 'POST', body: { state: says.state, context, description: says.text, target_url: linkOf(by) } });
    done = r?.state === says.state && r?.context === context;
  } catch (e: any) {
    done = never(e);
    if (done) console.warn(`[apps] commit status of ${by.id}: ${e.message}`);
    else if (!unsure(e)) throw e;
  }
  l.shows = words(says);
  // One planned before stays: what it was planned for can still arrive after this.
  if (!done) l.askAt = Date.now() + STATUS.againMs;
}

/** One answer has every status of a commit: it serves all of its lines that are to be asked about. */
async function ask(l: Line, lines: Line[]): Promise<void> {
  const { repo, sha } = l.by, now = Date.now();
  const due = lines.filter((x) => x.askAt <= now && x.by.sha === sha && x.by.repo.repositoryId === repo.repositoryId);
  let shown: any[] | null = null, over = false;
  try {
    const r = await callRepo(repo, 'status', `commits/${sha}/status?per_page=100`);
    if (Array.isArray(r?.statuses)) shown = r.statuses;
  } catch (e) {
    over = never(e);
    if (!over && !unsure(e)) throw e;
  }
  const later = Date.now() + STATUS.againMs;
  for (const x of due) {
    if (!shown) { x.askAt = over ? Infinity : later; continue; }
    const s = shown.find((y) => y?.context === x.context), seen = s ? `${s.state}: ${s.description}` : '';
    const changed = x.shows !== undefined && x.shows !== seen;
    x.shows = seen;
    x.askAt = changed || x.askTwice ? later : Infinity;
    x.askTwice = false;
    if (changed && ++x.corrections > STATUS.corrections) {
      // Another control plane writes it too, or GitHub shortens it.
      console.warn(`[apps] the commit status of ${x.by.id} does not stay as it was sent`);
      if (x.says) x.shows = words(x.says);
      x.askAt = Infinity;
    }
  }
}

type Installation = { id: number; busy: boolean; restUntil: number; servedAt: number; why?: string };

/** What one leader knows of GitHub, from when it became the leader. */
export class CommitStatuses {
  private readonly since = Date.now();
  private readonly lines = new Map<string, Line>();
  private readonly installations = new Map<number, Installation>();
  private readonly reads = new Places();
  private tooMany = false;

  /** Read the releases, and for STATUS.everyMs send what GitHub does not show. The next pass need not wait for this one to end. */
  async pass(): Promise<void> {
    const [place] = this.reads.take();
    if (!place) return;
    const until = Date.now() + STATUS.everyMs;
    let work: Map<number, Line[]>;
    try {
      const rows = await releases();
      if (!place.keep()) return;
      work = this.compare(rows);
    } finally { place.leave(); }
    for (const [id, i] of this.installations) if (!i.busy && !work.has(id)) this.installations.delete(id);
    for (const id of work.keys()) if (!this.installations.has(id)) this.installations.set(id, { id, busy: false, restUntil: 0, servedAt: 0 });
    // The one served longest ago first. One whose request still hangs is left out until that has ended.
    const all = [...this.installations.values()], free = STATUS.installations - all.filter((i) => i.busy).length;
    const next = all.filter((i) => !i.busy && i.restUntil <= Date.now()).sort((a, b) => a.servedAt - b.servedAt).slice(0, Math.max(0, free));
    await Promise.all(next.map((i) => this.serve(i, work.get(i.id)!, until)));
  }

  /** What there is to do for each installation, newest first, after what the releases say now. */
  private compare(rows: Release[]): Map<number, Line[]> {
    const tooMany = rows.length > STATUS.releases;
    if (tooMany && !this.tooMany) console.warn(`[apps] over ${STATUS.releases} releases can have a commit status: the oldest are left as they are`);
    this.tooMany = tooMany;
    const by = new Map<string, Release>();
    for (const d of rows.slice(0, STATUS.releases)) {
      const key = `${d.repo.repositoryId} ${d.sha} ${d.slug}`, other = by.get(key);
      // The name of a deleted app can be another's by now: the newer app speaks, and of its releases the last.
      if (!other || d.app_id > other.app_id || (d.app_id === other.app_id && d.seq > other.seq)) by.set(key, d);
    }
    for (const key of this.lines.keys()) if (!by.has(key)) this.lines.delete(key);
    // The leader before this one can have sent anything until now, and that can still arrive.
    const unknown = Date.now() - this.since < STATUS.againMs, work = new Map<number, Line[]>();
    for (const [key, d] of by) {
      let l = this.lines.get(key);
      if (!l) this.lines.set(key, l = { context: `platinum/${d.slug}`, by: d, says: null, askAt: unknown ? 0 : Infinity, askTwice: unknown, corrections: 0 });
      l.by = d;
      l.says = saysOf(d);
      if (!toDo(l)) continue;
      const mine = work.get(d.repo.installationId);
      if (mine) mine.push(l); else work.set(d.repo.installationId, [l]);
    }
    return work;
  }

  private async serve(i: Installation, lines: Line[], until: number): Promise<void> {
    i.busy = true;
    i.servedAt = Date.now();
    try {
      for (let l = lines.find(toDo); l; l = lines.find(toDo)) {
        await (l.askAt <= Date.now() ? ask(l, lines) : send(l));
        if (Date.now() + STATUS.paceMs >= until) break;
        await Bun.sleep(STATUS.paceMs);
      }
    } catch (e: any) {
      i.restUntil = e instanceof GitHubWait ? e.until : Date.now() + STATUS.againMs;
      // What the App may not do is up to the owner of the GitHub account, not to whoever reads this.
      if (e instanceof GitHubWait || mayNot(e) || e?.message === i.why) return;
      i.why = e?.message;
      console.warn(`[apps] commit statuses of installation ${i.id}: ${i.why}`);
    } finally { i.busy = false; }
  }
}

let started = false;
/** Region leader only: one process may write to GitHub (github.ts Pace), and a release and its connection are in one region. */
export function startCommitStatuses(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  let statuses: CommitStatuses | null = null;
  setInterval(() => {
    // What it knew is worth nothing once another can have sent.
    if (!isLeader() || !cfgBool(K.APPS_ENABLED) || !githubAppConfigured()) { statuses = null; return; }
    void (statuses ??= new CommitStatuses()).pass().catch((e) => console.warn(`[apps] commit statuses: ${e?.message ?? e}`));
  }, STATUS.everyMs).unref?.();
}
