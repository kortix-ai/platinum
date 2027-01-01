// What becomes of each pull request whose apps have previews: the leader of the home region asks GitHub about it, and
// makes, updates and deletes the previews. previews.ts says what one is, how many there may be, and when one goes, and
// previewComment.ts tells the pull request.
//
// Nothing is remembered here. A message, or a person who has it deployed by hand, has made the pull request's row due, and
// all that is decided is written in it, so another leader goes on where this one stopped. Every few seconds it
//
//   looks at each row that is due, under a lease: asks GitHub, writes down what it says, and for each app deletes the
//     preview that has a reason to go, or stops what builds another commit and puts the new one in line;
//   starts what is in line, who came first first, as far as there is room.
//
// GitHub is asked with nothing held. All the rest is one transaction after another, and each decides anew, on what it has
// locked. So this can end between any two of them, and a message can come there: the row stays due, or is due again.
//
// And once a minute it goes through all the previews there are, for what needs no GitHub: one whose app does not have
// previews any more is deleted, whether GitHub answers or not, with Apps off, and with no GitHub App set up.
import { and, desc, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { ulid } from 'ulid';
import { auditRaw } from '../audit';
import { K, appsEnabled, cfgBool } from '../config';
import { dbGlobal } from '../db/global';
import { isUniqueViolation, pgConstraintName } from '../db/pgErrors';
import { GitHubError } from '../github/client';
import { APP_ACCESS_CHANGED, accessRule } from './access';
import { accessChanged } from './accessChange';
import { AppGone, act, cancelPending, newestRelease, sameAs, type Acting, type Tx } from './deploys';
import { sameSealed } from './env';
import { GitHubWait, callRepo, githubAppConfigured, mayNot } from './github';
import { Places, type Place } from './places';
import { writeComments } from './previewComment';
import {
  addRows, admission, at, claimed, disconnected, dropPreview, erasePreviews, given, heard, noPreview, noRoom, onFor, previewRow, previewsHere, record, rowOf,
  type Claim, type Key, type NoPreview, type NoRoom, type OfApp, type PullRequest,
} from './previews';
import { appDeployments, appPullRequests, apps, gitConnections, type PullRequestApp, type PullRequestFacts } from './schema';
import { spendRefusal } from './spend';
import { PENDING, type AppRow, type DeploymentRow } from './state';

const HOUR = 3_600_000;
/** Its times and limits; tests change them. */
export const PASS = {
  everyMs: 5_000,
  /** Every how many of those it goes through all the previews, and writes the comments that are not right any more. */
  cleanUpEvery: 12, commentEvery: 2,
  /** The most pull requests looked at at once, and when another leader may look at one that this one has left. */
  atOnce: 8, leaseMs: 120_000,
  /** When GitHub is asked again though no message came: while there is a preview, or a commit in line, and else. */
  busyMs: HOUR, idleMs: 24 * HOUR,
  /** And when a message brought nothing new: GitHub can send one before it answers accordingly. */
  againMs: 60_000,
  /** After a look that failed, each time twice as long. */
  retryMs: 30_000, retryMaxMs: HOUR,
};

/** Ends a transaction with nothing done: a message came, or somebody else was faster. */
class Overtaken extends Error { constructor() { super('something changed meanwhile'); } }

const interval = (ms: number): SQL => sql`${`${Math.round(ms)} milliseconds`}::interval`;

// ── what is to be done ──────────────────────────────────────────────────────

/** These can pass while the app has previews, so what is held of the pull request stays so. */
const PASSING: NoPreview[] = ['closed', 'fork', 'other_base'];

/**
 * Whether a pull request's commit is still to be deployed for app `of`, which may have a preview of it. `tried`: the last
 * release of the preview that was made for a commit, whatever became of it. What a person asked for goes before all else.
 */
function toDeploy(of: AppRow, pr: PullRequest, tried: DeploymentRow | null): boolean {
  const its = pr.apps[of.id], { sha } = pr.said!;
  if (its?.asked) return true;
  // One that was there before previews were turned on waits for its next message.
  if (its?.held === sha || !pr.eventAt || pr.eventAt <= new Date(of.previews!.on_since!)) return false;
  if (tried?.commit?.sha !== sha) return true;
  // One in line that was tried already was stopped for another commit, which was taken back since.
  return !!its?.waits && !(['live', ...PENDING] as string[]).includes(tried.status);
}

type Case = {
  of: AppRow | undefined; pr: PullRequest;
  /** The preview that is there, whatever the row names. */
  preview: string | null;
  /** What the row is to say of the app; undefined: nothing. */
  entry: PullRequestApp | undefined;
  /** The commit is to be deployed, and what is under way there is for another one; or the preview is to go. */
  deploy: boolean; stale: boolean; drop: boolean;
};
/**
 * What is to be done for app `ofId` and a pull request, by what is written and nothing else: the one place that says so.
 * All of it is held until the transaction ends. `row` takes the pull request's row, which comes after the app's.
 */
async function judge(tx: Tx, ofId: string, row: () => Promise<PullRequest | undefined>): Promise<Case> {
  const [of] = await tx.select().from(apps).where(eq(apps.id, ofId)).for('share'), pr = await row();
  if (!pr) throw new Overtaken();
  const preview = await previewOf(tx, pr, ofId), here = preview ? { preview } : undefined, its = pr.apps[ofId];
  const newest = preview ? await newestRelease(preview, tx) : null, none = { of, pr, preview, deploy: false, stale: false, drop: false };
  const why = of ? noPreview({ of, pr, disconnected: await disconnected(tx, of), last: newest }) : 'app_deleted';
  if (why) return { ...none, drop: !!preview, entry: here ?? (its?.held && PASSING.includes(why) ? { held: its.held } : undefined) };
  // GitHub has not said a word of it yet.
  if (!pr.said) return { ...none, entry: its || here ? { ...its, preview: preview ?? undefined } : undefined };
  // A recovery of a lost VM is a release too, of the commit that was there.
  const tried = newest?.restoreOf ? await newestRelease(preview!, tx, isNull(appDeployments.restoreOf)) : newest;
  if (!toDeploy(of!, pr, tried)) return { ...none, entry: here ?? (its?.held ? { held: its.held } : undefined) };
  return { ...none, deploy: true, stale: !!tried && (PENDING as string[]).includes(tried.status), entry: { ...here, ...(its?.asked && { asked: true }), waits: its?.waits ?? 'turn' } };
}

/** The preview that app `ofId` has of a pull request now. */
async function previewOf(tx: Pick<Tx, 'select'>, pr: Key, ofId: string): Promise<string | null> {
  const [p] = await tx.select({ id: apps.id }).from(apps)
    .where(and(eq(apps.previewOf, ofId), eq(apps.previewRepository, pr.repositoryId), eq(apps.previewNumber, pr.number), isNull(apps.deletedAt)));
  return p?.id ?? null;
}

/** Have a pull request's row, which `tx` holds, say this of an app and no more. */
async function say(tx: Tx, pr: PullRequest, ofId: string, entry: PullRequestApp | undefined): Promise<void> {
  const { [ofId]: was, ...rest } = pr.apps;
  if (!sameAs(was ?? null, entry ?? null)) await record(tx, pr, { apps: entry ? { ...rest, [ofId]: entry } : rest });
}

// ── a look at one pull request ──────────────────────────────────────────────

/** For this leader alone until the lease is over. */
const lease = () => ({ leaseToken: ulid(), leaseUntil: sql`now() + ${interval(PASS.leaseMs)}` }), free = { leaseToken: null, leaseUntil: null };
const isFree = sql`(lease_until IS NULL OR lease_until < now())`;
const mine = (c: Claim) => and(at(c), eq(appPullRequests.leaseToken, c.token));
/** Take rows that are due. Those with a preview first: it can be to go, and makes room for the rest. */
const take = (n: number): Promise<PullRequest[]> => dbGlobal.update(appPullRequests).set(lease())
  .where(sql`ctid = ANY (ARRAY(SELECT ctid FROM app_pull_requests WHERE next_at <= now() AND ${isFree}
    ORDER BY jsonb_path_exists(apps, '$.*.preview') DESC, next_at LIMIT ${n} FOR UPDATE SKIP LOCKED))`).returning();
const claimOf = (pr: PullRequest): Claim => ({ repositoryId: pr.repositoryId, number: pr.number, orgId: pr.orgId, token: pr.leaseToken!, gen: pr.gen });

/** What GitHub answers of a pull request, or null when it does not say all of it: an answer can break off (github/client.ts). */
function factsOf(p: any, repositoryId: number): PullRequestFacts | null {
  const { state, title, user, head, base } = p ?? {};
  if (!['open', 'closed'].includes(state) || !/^[0-9a-f]{40}$/.test(head?.sha) || !head.ref || !('repo' in head) || !base?.ref || base.repo?.id !== repositoryId || !base.repo.default_branch) return null;
  return {
    open: state === 'open', fork: head.repo?.id !== repositoryId, base: base.ref, default_branch: base.repo.default_branch, branch: head.ref, sha: head.sha,
    // Cut in the middle of a character it could not be stored.
    title: String(title ?? '').slice(0, 200).toWellFormed(), author: user?.login ?? null,
  };
}
async function askGitHub(pr: Pick<PullRequest, 'repositoryId' | 'installationId' | 'number'>): Promise<PullRequestFacts> {
  const { repositoryId, installationId, number } = pr;
  const facts = factsOf(await callRepo({ repositoryId, installationId }, 'pull', `pulls/${number}`), repositoryId);
  if (!facts) throw new GitHubError(502, "GitHub's answer does not say all of it");
  return facts;
}

const deciding = ({ title: _title, author: _author, ...rest }: PullRequestFacts) => rest;
/** Write down what GitHub said. Answers whether it was news. */
const learn = (claim: Claim, said: PullRequestFacts): Promise<boolean> => dbGlobal.transaction(async (tx) => {
  const pr = await claimed(tx, claim);
  if (!pr) throw new Overtaken();
  const news = !pr.said || !sameAs(deciding(pr.said), deciding(said)), now = new Date();
  // What no message told is as new as what one did.
  await record(tx, pr, { said, saidAt: now, ...(news && pr.gen === pr.doneGen ? { eventAt: now } : {}) });
  return news;
});

/** Have app `ofId` follow its pull request, as far as that takes no room. */
async function settle(claim: Claim, ofId: string): Promise<void> {
  const preview = await previewOf(dbGlobal, claim, ofId);
  const follow = async (tx: Tx, x?: Acting): Promise<boolean> => {
    const c = await judge(tx, ofId, () => claimed(tx, claim));
    if (c.preview !== preview) throw new Overtaken();
    // At once, and not when there is room for the new one: it is what takes the room. The save has the worker told.
    if (x && c.stale && await cancelPending(x, c.entry!.asked ? 'it was deployed again by hand' : 'a newer commit was pushed')) await x.save({});
    await say(tx, c.pr, ofId, c.entry);
    return c.drop;
  };
  const drop = !preview ? await dbGlobal.transaction((tx) => follow(tx))
    : await act(preview, (x) => follow(x.tx, x), { preview: true }).catch((e) => { if (e instanceof AppGone) return true; throw e; });
  // Once more after it: one that went for its age can have had a push since, and one that somebody else deleted can still be named.
  if (drop && await dropPreview(preview!, claim)) await settle(claim, ofId);
}

/** One look at a pull request that was taken: ask GitHub, and settle each app it is about. */
async function look(pr: PullRequest): Promise<void> {
  const claim = claimOf(pr);
  let failed: any = null, again = false;
  try {
    const on = await dbGlobal.select().from(apps).where(and(eq(apps.orgId, pr.orgId), onFor(pr)));
    const there = await dbGlobal.select({ of: apps.previewOf }).from(apps)
      .where(and(eq(apps.orgId, pr.orgId), eq(apps.previewRepository, pr.repositoryId), eq(apps.previewNumber, pr.number), isNull(apps.deletedAt)));
    // GitHub is not needed when every app has a reason of its own.
    if (on.some((of) => !noPreview({ of, pr: { ...pr, said: null }, disconnected: false }))) {
      const said = await askGitHub(pr).catch((e) => { failed = e; });
      if (said) again = !await learn(claim, said) && pr.gen !== pr.doneGen;
    }
    // Those that it names come first: one that has no previews any more makes room in the row. One app's trouble is not the others'.
    for (const id of new Set([...Object.keys(pr.apps), ...there.map((p) => p.of!), ...on.map((a) => a.id)])) await settle(claim, id).catch((e) => { failed ??= e; });
  } catch (e) { failed = e; }
  // What the App may not do is up to the owner of the GitHub account, and told once is enough of the rest.
  if (failed && !pr.attempts && !(failed instanceof Overtaken || failed instanceof GitHubWait || mayNot(failed))) {
    console.warn(`[apps] pull request ${pr.number} of repository ${pr.repositoryId}: ${failed.message ?? failed}`);
  }
  const retryMs = failed instanceof GitHubWait ? Math.max(1_000, failed.until - Date.now()) : Math.min(PASS.retryMaxMs, PASS.retryMs * 2 ** Math.min(pr.attempts, 20));
  await giveBack(claim, !!failed, failed ? interval(retryMs) : again ? interval(PASS.againMs)
    : sql`CASE WHEN jsonb_path_exists(apps, '$.* ? (exists (@.preview) || exists (@.waits))') THEN ${interval(PASS.busyMs)} ELSE ${interval(PASS.idleMs)} END`);
}

/** Give a pull request back, with when it is due next. After a message it is due now, and only the lease ends. */
async function giveBack(claim: Claim, failed: boolean, next: SQL): Promise<void> {
  const done = await dbGlobal.update(appPullRequests).set({ ...free, nextAt: sql`now() + ${next}`, ...(failed ? { attempts: sql`${appPullRequests.attempts} + 1` } : { attempts: 0, doneGen: claim.gen }) })
    .where(and(mine(claim), eq(appPullRequests.gen, claim.gen))).returning({ number: appPullRequests.number });
  if (!done.length) await dbGlobal.update(appPullRequests).set(free).where(mine(claim));
}

/**
 * A person asks for the newest commit of a pull request to be deployed for app `of`, whatever became of it: held back,
 * tried already, or never heard of. GitHub is asked here, so that they are told at once what is against it. The rest is
 * the leader's, as after a message, and can have to wait. Answers why not, or null. `rows`: there is no room for its row.
 */
export async function deployByHand(of: AppRow, number: number): Promise<NoPreview | 'not_found' | 'rows' | null> {
  const off = noPreview({ of, disconnected: await disconnected(dbGlobal, of) });
  if (off) return off;
  const k = { ...of.previews!.repo, number, orgId: of.orgId };
  const said = await askGitHub(k).catch((e) => {
    if (!(e instanceof GitHubError)) throw new GitHubError(502, 'GitHub did not answer');
    if (e.status !== 404) throw e;
  });
  if (!said) return 'not_found';
  const why = noPreview({ of, pr: { ...k, said, gone: false, apps: {} }, disconnected: false });
  return why ?? dbGlobal.transaction(async (tx) => {
    const pr = await rowOf(tx, k) ?? (await addRows(tx, k, number, [of.orgId]) ? await rowOf(tx, k) : undefined);
    if (!pr) return 'rows';
    const { held: _, ...its } = pr.apps[of.id] ?? {};
    await tx.update(appPullRequests).set({ ...heard, installationId: k.installationId, gone: false }).where(at(k));
    await record(tx, pr, { said, saidAt: new Date(), apps: { ...pr.apps, [of.id]: { ...its, asked: true, waits: its.waits ?? 'turn' } } });
    return null;
  });
}

// ── what is in line ─────────────────────────────────────────────────────────

/** What one in line can wait for besides room: its turn, the app that it is a preview of, another name, or the organization's money (spend.ts says which code). */
const NAME_TAKEN = 'name_taken', APP_STOPPED = 'app_stopped';
/** There is nothing to deploy any more. */
const OVER = 'over';
/** `by`: who turned previews on, and is asked for the money. */
type InLine = Key & { of: string; preview: string | null; by: string | null };

/** The commits that are to be deployed, who came first first. None of a pull request while a message of it was not looked at: that can be of another commit. */
const inLine = async (): Promise<InLine[]> => (await dbGlobal.execute(sql`
  SELECT p.repository_id, p.number, p.org_id, e.key AS of, e.value->>'preview' AS preview, a.previews->>'on_by' AS by
    FROM app_pull_requests p, jsonb_each(p.apps) e, apps a
   WHERE e.value ? 'waits' AND p.gen = p.done_gen AND a.id = e.key AND a.deleted_at IS NULL AND a.previews->>'on_since' IS NOT NULL
   ORDER BY p.event_at, p.repository_id, p.number, e.key`) as any[])
  .map((r) => ({ repositoryId: Number(r.repository_id), number: r.number, orgId: r.org_id, of: r.of, preview: r.preview, by: r.by }));

const spender = (w: InLine) => `${w.orgId} ${w.by}`;
/** Whom one that waits keeps waiting: nobody behind it that waits for the same is asked about in this round. */
function behind(w: InLine, no: string): string | null {
  switch (no as NoRoom | typeof NAME_TAKEN | typeof APP_STOPPED) {
    case 'app_live': return `new ${w.of}`;
    case 'live': case 'made': return `new ${w.orgId}`;
    case 'all_live': case 'all_made': return 'new';
    // One that is there was counted with the rest already.
    case 'pool': return w.preview ? w.of : `new ${w.of}`;
    case APP_STOPPED: return w.of;
    case 'day_deploys': case 'day_builds': case 'at_work': return w.orgId;
    case 'all_at_work': return 'all';
    case 'old_vm': case NAME_TAKEN: return null;
    default: return spender(w);
  }
}

/** Deploy the commit of one in line. Answers what it waits for; null: it is deployed, or there is nothing to deploy any more. */
async function start(w: InLine, refused: string | null): Promise<string | null> {
  const id = w.preview ?? `app_${ulid()}`;
  const ask = async (tx: Tx) => {
    const c = await judge(tx, w.of, async () => { await admission(tx); return rowOf(tx, w); });
    if (!c.pr.apps[w.of]?.waits || c.pr.gen !== c.pr.doneGen) throw new Overtaken();
    const over = !c.of || !c.deploy || ![w.preview, id].includes(c.preview);
    return { ...c, of: c.of!, no: over ? OVER : c.of!.stoppedAt ? APP_STOPPED : refused ?? await noRoom(tx, c.of!, id) };
  };
  const no = await dbGlobal.transaction(async (tx) => {
    const { pr, entry, no } = await ask(tx);
    if (no) await say(tx, pr, w.of, no === OVER ? entry : { ...entry, waits: no });
    return no;
  });
  if (no) return no === OVER ? null : no;
  /** All of it again, where the release is queued. */
  const go = async (tx: Tx) => { const c = await ask(tx); if (c.no) throw new Overtaken(); return c; };
  try {
    const d = await act(id, async (x) => {
      const { of, pr, entry } = await go(x.tx), { sha, branch, title, author } = pr.said!;
      if (w.preview) await x.save(given(of, pr.number));
      const d = await x.queue({ by: null, trigger: entry!.asked ? 'manual' : 'push', createdBy: x.app.createdBy, commit: { sha, branch, message: title, author, repo: { repositoryId: pr.repositoryId, installationId: pr.installationId } } });
      await say(x.tx, pr, w.of, { preview: id });
      return d;
    }, { preview: true, ...(!w.preview && { make: async (g: Tx) => { const { of, pr } = await go(g); await g.insert(apps).values(previewRow(of, pr, id)); } }) });
    console.log(`[apps] preview ${id} of pull request ${w.number}: ${d.commit!.sha.slice(0, 7)} is queued`);
    if (!w.preview) void auditRaw({ orgId: w.orgId, action: 'app.preview_create', resourceType: 'app', resourceId: id, actorType: 'system', status: 'ok', metadata: { app: w.of, pull_request: w.number } });
    return null;
  } catch (e) {
    if (e instanceof AppGone) throw new Overtaken();
    // An app from before such names were kept free (api/apps.ts).
    if (!isUniqueViolation(e) || !pgConstraintName(e)?.includes('slug')) throw e;
    await dbGlobal.transaction(async (tx) => { const { pr, entry, no } = await ask(tx); if (!no) await say(tx, pr, w.of, { ...entry, waits: NAME_TAKEN }); });
    return NAME_TAKEN;
  }
}

/** Deploy what is in line, as far as there is room. */
async function startInLine(place: Place): Promise<void> {
  const waits = new Set<string>(), spends = new Map<string, Promise<string | null>>();
  for (const w of await inLine()) {
    if (!place.keep()) return;
    const who = spender(w), groups = ['all', w.orgId, w.of, who, ...(w.preview ? [] : ['new', `new ${w.orgId}`, `new ${w.of}`])];
    if (!appsEnabled(w.orgId) || groups.some((g) => waits.has(g))) continue;
    try {
      if (!spends.has(who)) spends.set(who, spendRefusal(w.orgId, w.by).then((r) => r?.body.code ?? null));
      const no = await start(w, await spends.get(who)!), group = no && behind(w, no);
      if (group) waits.add(group);
    } catch (e: any) {
      if (!(e instanceof Overtaken)) console.warn(`[apps] the preview of pull request ${w.number} of repository ${w.repositoryId} was not started: ${e?.message ?? e}`);
    }
  }
}

// ── all the previews there are ──────────────────────────────────────────────

const accessOf = (t: typeof apps) => ({ accessMode: t.accessMode, accessSecretEnc: t.accessSecretEnc });
type Access = Pick<AppRow, 'accessMode' | 'accessSecretEnc'>;
/** By the secret itself: one that was sealed again is the same, and who has the preview open is not cut off for it. */
const sameAccess = (a: Access, b: Access) => a.accessMode === b.accessMode && (a.accessSecretEnc && b.accessSecretEnc ? sameSealed(a.accessSecretEnc, b.accessSecretEnc) : !a.accessSecretEnc === !b.accessSecretEnc);
/** Each with the app it is of, its pull request's row and its newest release, all read at once. */
function allThere() {
  const of = alias(apps, 'of') as unknown as typeof apps;
  const last = dbGlobal.select({ status: appDeployments.status, createdAt: appDeployments.createdAt }).from(appDeployments)
    .where(eq(appDeployments.appId, apps.id)).orderBy(desc(appDeployments.seq)).limit(1).as('last');
  return dbGlobal.select({
    id: apps.id, orgId: apps.orgId, repositoryId: apps.previewRepository, number: apps.previewNumber, access: accessOf(apps), ofAccess: accessOf(of),
    // Without the variables: there can be many, and nothing here asks for one.
    of: { id: of.id, source: of.source, deletedAt: of.deletedAt, previews: sql<OfApp['previews']>`${of.previews} - 'runtime_env' - 'build_env'` },
    pr: appPullRequests, last: { status: last.status, createdAt: last.createdAt }, disconnected: sql<boolean>`${gitConnections.deletedAt} IS NOT NULL`,
  }).from(apps).innerJoin(of, eq(of.id, apps.previewOf)).leftJoinLateral(last, sql`true`)
    .leftJoin(appPullRequests, and(eq(appPullRequests.repositoryId, apps.previewRepository), eq(appPullRequests.number, apps.previewNumber), eq(appPullRequests.orgId, apps.orgId)))
    .leftJoin(gitConnections, sql`${gitConnections.id} = ${of.previews}->>'connection_id'`)
    .where(and(isNotNull(apps.previewOf), isNull(apps.deletedAt)));
}

/** Who may open a preview is who may open its app. The proxy reads that with each request, so it need not wait for a deploy. */
async function openAsItsApp(id: string): Promise<void> {
  const now = await act(id, async (x) => {
    const [of] = await x.tx.select(accessOf(apps)).from(apps).where(eq(apps.id, x.app.previewOf!));
    return x.save(of!);
  }, { preview: true });
  accessChanged(now, APP_ACCESS_CHANGED, accessRule({ mode: now.accessMode, secretEnc: now.accessSecretEnc ?? null }));
}

const sweeps = new Places();
/**
 * Delete the previews that have a reason to go which is written here, and see that the rest are opened by whoever may
 * open their app. It asks neither GitHub nor for room. Of the deleted ones the rows go too, once nothing is left of them.
 */
export async function cleanUp(): Promise<void> {
  const [place] = sweeps.take();
  if (!place) return;
  try {
    for (const { id, pr, of, last, disconnected, access, ofAccess, ...p } of await allThere()) {
      if (!place.keep()) return;
      const k: Key = { repositoryId: p.repositoryId!, number: p.number!, orgId: p.orgId };
      try {
        // What GitHub said is for a look to act on: a message that came since can say otherwise.
        if (pr?.apps[of.id]?.preview === id && !noPreview({ of, pr: { ...pr, said: null }, disconnected, last })) {
          if (!sameAccess(access, ofAccess)) await openAsItsApp(id);
          continue;
        }
        // Only who has taken that row deletes a preview. One whose row is gone gets another, whatever the limits say.
        if (!pr) await dbGlobal.insert(appPullRequests).values({ ...k, installationId: of.previews?.repo.installationId ?? 0, eventAt: sql`now()`, nextAt: sql`now()` }).onConflictDoNothing();
        // One that somebody looks at just now is left for the next time.
        const [taken] = await dbGlobal.update(appPullRequests).set(lease()).where(and(at(k), isFree)).returning();
        if (!taken) continue;
        try { await settle(claimOf(taken), of.id); } finally { await dbGlobal.update(appPullRequests).set(free).where(mine(claimOf(taken))); }
      } catch (e: any) {
        if (!(e instanceof Overtaken || e instanceof AppGone)) console.warn(`[apps] preview ${id} was not looked after: ${e?.message ?? e}`);
      }
    }
    await erasePreviews();
  } finally { place.leave(); }
}

// ── the leader's loop ───────────────────────────────────────────────────────

const looks = new Places(), starts = new Places();
/** Look at what is due, and then start what is in line. One need not wait for the one before it to end: GitHub can keep it waiting. */
export async function pass(): Promise<void> {
  const places = looks.take(PASS.atOnce);
  let rows: PullRequest[] = [];
  try { if (places.length) rows = await take(places.length); } finally { for (const p of places.slice(rows.length)) p.leave(); }
  await Promise.all(rows.map(async (first, i) => {
    const place = places[i]!;
    try { for (let pr: PullRequest | undefined = first; pr && place.keep(); [pr] = await take(1)) await look(pr); } finally { place.leave(); }
  }));
  const [place] = starts.take();
  if (!place) return;
  try { await startInLine(place); } finally { place.leave(); }
}

let started = false;
/** The leader of the home region alone: only there are a preview and its pull request's row in one database (previews.ts). */
export function startPreviews(isLeader: () => boolean): void {
  if (started || !previewsHere()) return;
  started = true;
  const failed = (e: any) => console.warn(`[apps] previews: ${e?.message ?? e}`);
  let n = 0;
  setInterval(() => {
    if (!isLeader()) return;
    const tick = n++;
    if (tick % PASS.cleanUpEvery === 0) void cleanUp().catch(failed);
    if (!cfgBool(K.APPS_ENABLED) || !githubAppConfigured()) return;
    void pass().catch(failed);
    if (tick % PASS.commentEvery === 0) void writeComments().catch(failed);
  }, PASS.everyMs).unref?.();
}
