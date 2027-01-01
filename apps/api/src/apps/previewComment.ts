// The one comment on a pull request that says how its previews are: for each app the commit, how its deploy did, and
// where to open it. Each organization that has previews of the pull request has one.
//
// As with a commit status (commitStatus.ts) no deploy waits for it, and nothing is queued: every few seconds the leader
// asks the database which comments do not say what is so, and writes those. A hash of what one was made from is kept in
// the pull request's row, so another leader goes on where this one stopped.
//
// Best effort, while that row is there: until a day after the pull request was closed, or its last preview went. A
// comment that somebody deleted is not made again. A second one is possible: when GitHub does not say whether it made
// one, it is looked for before another is made, and can still come after that.
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { appAuthority, appScheme } from '../appDomain';
import { K, cfgString } from '../config';
import { dbGlobal } from '../db/global';
import { GitHubError } from '../github/client';
import { linkOf, standing } from './commitStatus';
import { GitHubWait, callRepo, mayNot, type AppRepo } from './github';
import { PREVIEWS, record, rowOf, type Key, type Waits } from './previews';
import type { DeployErrorCode, PullRequestComment } from './schema';
import { PENDING, type DeploymentStatus } from './state';

/**
 * Its times and limits; tests change them. An installation has one comment written in each round of the leader
 * (previewPass.ts PASS), 360 an hour: GitHub allows 500, and refuses everything else too once they are more.
 */
export const COMMENT = {
  /** How long a comment stays as it is at least. And how long a pull request has waited before that alone is worth one. */
  stayMs: 30_000,
  /** How long GitHub has for one, with the look for it and the wait for its turn (github.ts). Less than `stayMs`: then no other leader writes it meanwhile. */
  sendMs: 20_000,
  /** How far it is looked for: this many hundred comments, the oldest first. */
  pages: 10,
  /** Installations served at once, and how long one rests after a request that failed. */
  atOnce: 10, againMs: 60_000,
  /** How long a round is waited for that asks which are due. The database gives up on a question sooner (db/client.ts), so after this no answer comes any more, or one that is too old. */
  askMs: 60_000,
};

// ── what it says ────────────────────────────────────────────────────────────

/** Fixed words, as those of a commit status: on a public repository everybody can read them. So it is not said which limit it is. */
const TURN = 'Waiting for its turn', FULL = 'Waiting: there are as many previews as there can be', USED = 'Waiting: the limit of preview deploys for 24 hours is reached';
const WAITS: Record<Waits, string> = {
  turn: TURN, old_vm: TURN, at_work: TURN, all_at_work: TURN,
  app_live: FULL, live: FULL, all_live: FULL, made: FULL, all_made: FULL, pool: FULL,
  day_deploys: USED, day_builds: USED,
  name_taken: 'Waiting: another app has its name', app_stopped: 'Waiting: the app is stopped',
};
/** Of the organization's money no more than this. */
const NOT_NOW = 'Waiting: the organization cannot deploy now';
const NONE = 'This pull request has no previews now.', CLOSED = 'This pull request is closed, so it has no previews.';

/** What it says of one app. */
type Line = {
  /** `sha`: the commit that waits, or was deployed last. */
  app: string; sha?: string | null;
  /** What the commit waits for, in words, and when it stops waiting. */
  waits?: string; until?: string | null;
  /** Its preview, if there is one. `live`: the commit that the address serves. */
  preview?: string; slug?: string; live?: string | null; release?: string | null; status?: DeploymentStatus | null; code?: DeployErrorCode | null;
};
const commit = (sha: string): string => `\`${sha.slice(0, 7)}\``;
function lineOf({ app, sha, live, waits, until, preview, slug, release, status, code }: Line): string {
  const says = waits ? `${waits}.${until ? ` After ${until} UTC it needs a new push.` : ''}` : status ? standing(status, code ?? null).text : 'Deleted. It needs a new push to come back.';
  const link = !waits && release ? linkOf({ app_id: preview!, id: release }) : undefined;
  const open = live ? `[Open](${appScheme()}://${appAuthority(slug!)})${live === sha ? '' : ` (${commit(live)})`}` : '';
  return `| ${app} | ${sha ? commit(sha) : ''} | ${link ? `[${says}](${link})` : says} | ${open} |`;
}
/** `null`: the pull request is closed. */
const textOf = (lines: Line[] | null): string => !lines ? CLOSED : !lines.length ? NONE
  : ['| App | Commit | State | Preview |', '| --- | --- | --- | --- |', ...lines.map(lineOf)].join('\n');

/** What tells it from another organization's, which the same App writes. Nobody sees it on GitHub. */
const markOf = (k: Key): string => `<!-- platinum-previews ${createHash('sha256').update(`${k.orgId} ${k.repositoryId} ${k.number}`).digest('hex').slice(0, 32)} -->`;

// ── which are not right ─────────────────────────────────────────────────────

type Due = Key & AppRepo & { comment: PullRequestComment | null; lines: Line[] | null; hash: string };

/**
 * For each installation but `not` the comment that is to be written next, if there is one: of the pull requests with a
 * preview first, and of those the one that was written longest ago. One that has none yet gets it for a preview or a
 * commit that waits. Of a closed one nothing is said until its previews are gone. An organization that removed its
 * connection to the installation has nothing more to say there.
 */
const due = (not: number[], most: number): Promise<Due[]> => dbGlobal.transaction(async (tx) => {
  // Postgres expects a hundred apps in each row. For so many it would compile the query each time, which takes longer than
  // all the rest, and without the LIMIT it would read all the apps for each row, and not find one by its id.
  await tx.execute(sql`SET LOCAL jit = off`);
  // `until`: a row that names no preview goes then (previews.ts dropPullRequests), and only a message or a person makes another.
  return (await tx.execute(sql`
    SELECT * FROM (
      SELECT DISTINCT ON (p.installation_id) p.repository_id, p.number, p.org_id, p.installation_id, p.comment, t.lines, md5(t.lines::text) AS hash, h.preview
        FROM app_pull_requests p
        CROSS JOIN LATERAL (SELECT (p.said->>'open')::boolean AS open, jsonb_path_exists(p.apps, '$.*.preview') AS preview, jsonb_path_exists(p.apps, '$.*.waits') AS waits) h
        CROSS JOIN LATERAL (
          SELECT CASE WHEN h.open THEN COALESCE(jsonb_agg(jsonb_build_object('app', a.slug)
                   || CASE WHEN e.value ? 'preview' THEN COALESCE((
                     SELECT jsonb_build_object('preview', v.id, 'slug', v.slug, 'live', l.commit->>'sha', 'sha', d.commit->>'sha', 'release', d.id, 'code', d.error->>'code',
                              'status', CASE WHEN d.status IN (${sql.join(PENDING.map((s) => sql`${s}`), sql`, `)}) THEN 'queued' ELSE d.status END)
                       FROM apps v LEFT JOIN app_deployments l ON l.id = v.current_deployment_id
                       LEFT JOIN LATERAL (SELECT id, status, error, commit FROM app_deployments WHERE app_id = v.id ORDER BY seq DESC LIMIT 1) d ON true
                      WHERE v.id = e.value->>'preview' AND v.deleted_at IS NULL), '{}') ELSE '{}' END
                   || CASE WHEN e.value ? 'waits' THEN jsonb_build_object('sha', p.said->>'sha', 'waits', COALESCE(${JSON.stringify(WAITS)}::jsonb->>(e.value->>'waits'), ${NOT_NOW}),
                     'until', CASE WHEN NOT e.value ? 'preview' THEN to_char((p.event_at + ${`${PREVIEWS.rowKeepMs} milliseconds`}::interval) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') END) ELSE '{}' END
                 ORDER BY a.slug), '[]') ELSE 'null' END AS lines
            FROM jsonb_each(p.apps) e CROSS JOIN LATERAL (SELECT slug FROM apps WHERE id = e.key LIMIT 1) a) t
       WHERE NOT p.gone AND (h.open OR NOT h.preview) AND p.installation_id <> ALL (${`{${not.join(',')}}`}::bigint[])
         AND CASE WHEN p.comment IS NULL THEN h.open AND (h.preview OR h.waits) ELSE p.comment->'gone' IS NULL END
         AND COALESCE((p.comment->>'at')::timestamptz, CASE WHEN NOT h.preview THEN p.event_at END, '-infinity') < now() - ${`${COMMENT.stayMs} milliseconds`}::interval
         AND EXISTS (SELECT 1 FROM git_connections g WHERE g.org_id = p.org_id AND g.kind = 'github_app_installation' AND g.installation_id = p.installation_id AND g.deleted_at IS NULL)
         AND md5(t.lines::text) IS DISTINCT FROM p.comment->>'hash'
       ORDER BY p.installation_id, h.preview DESC, p.comment->>'at' NULLS FIRST, p.event_at) x
     ORDER BY preview DESC, comment->>'at' NULLS FIRST LIMIT ${most}`) as any[])
    .map((r) => ({ repositoryId: Number(r.repository_id), number: r.number, orgId: r.org_id, installationId: Number(r.installation_id), comment: r.comment, lines: r.lines, hash: r.hash }));
});

// ── writing one ─────────────────────────────────────────────────────────────

/** Have the pull request's row say this of its comment too, unless that was written since `at`. Answers whether it does. */
const note = (d: Due, at: string | undefined, now: Partial<PullRequestComment>): Promise<boolean> => dbGlobal.transaction(async (tx) => {
  const pr = await rowOf(tx, d);
  if (!pr || pr.comment?.at !== at) return false;
  await record(tx, pr, { comment: { ...pr.comment, ...now } as PullRequestComment });
  return true;
});

/** The number of our comment where the row does not know it: the answer to its making was lost, or the row is newer than it. */
async function find(d: Due, mark: string, signal: AbortSignal): Promise<number | undefined> {
  const us = cfgString(K.GITHUB_APP_ID);
  for (let page = 1; page <= COMMENT.pages; page++) {
    const there = await callRepo(d, 'comment', `issues/${d.number}/comments?per_page=100&page=${page}`, { signal });
    if (!Array.isArray(there)) throw new GitHubError(502, "GitHub's answer has no list of comments");
    // Anybody can write one with our mark in it.
    const ours = there.find((c) => c?.body?.includes(mark) && [String(c.performed_via_github_app?.id), c.performed_via_github_app?.client_id].includes(us));
    if (ours || there.length < 100) return ours?.id;
  }
}

/** Whether GitHub will not have it, however often it is asked: the conversation is locked, or the repository archived or out of reach. */
const refused = (e: unknown): e is GitHubError => e instanceof GitHubError && !(e instanceof GitHubWait) && e.status < 500 && e.status !== 401 && !mayNot(e);

async function write(d: Due): Promise<void> {
  const mark = markOf(d), at = new Date().toISOString(), signal = AbortSignal.timeout(COMMENT.sendMs);
  // First: whoever goes on after this knows that it can have been sent, and if this fails the others come before it. Without a hash it is due again.
  if (!await note(d, d.comment?.at, { hash: '', at })) return;
  let id = d.comment?.id, now: Partial<PullRequestComment> = { hash: d.hash };
  try {
    id ??= await find(d, mark, signal);
    const c = await callRepo(d, 'comment', id ? `issues/comments/${id}` : `issues/${d.number}/comments`, { method: id ? 'PATCH' : 'POST', body: { body: `${textOf(d.lines)}\n\n${mark}` }, signal });
    // An answer can break off (github/client.ts). Then nobody knows its number, and it is looked for the next time.
    now.id = id ?? c.id;
  } catch (e) {
    if (!refused(e)) throw e;
    if (id && e.status === 404) now = { gone: true };
    // As if it had been taken: what changes next is tried again.
    else console.warn(`[apps] pull request ${d.number} of repository ${d.repositoryId} takes no comment: ${e.message}`);
  }
  await note(d, at, now);
}

/** Until when an installation is left alone: for good while a comment of it is written, and for a while after that failed. */
const rests = new Map<number, number>();
/** Those that failed the last time, which is told once. */
const failing = new Set<number>();
/** The last round that asked which are due, and until when it is waited for: another would be told the same ones, and give their places back before they are written. */
let asked = 0, askedUntil = 0;

/** Write the comments that do not say what is so, one for each installation. The next round need not wait for this one to end. */
export async function writeComments(): Promise<void> {
  if (Date.now() < askedUntil) return;
  for (const [id, until] of rests) if (until <= Date.now()) rests.delete(id);
  const room = COMMENT.atOnce - [...rests.values()].filter((until) => until === Infinity).length;
  if (room <= 0) return;
  const round = ++asked;
  askedUntil = Date.now() + COMMENT.askMs;
  let next: Due[];
  try { next = await due([...rests.keys()], room); } finally { if (round === asked) askedUntil = 0; }
  // It took too long, and another has asked since: what this one was told is no longer so.
  if (round !== asked) return;
  await Promise.all(next.map(async (d) => {
    const { installationId: id } = d;
    rests.set(id, Infinity);
    let until = 0;
    try {
      await write(d);
      failing.delete(id);
    } catch (e: any) {
      until = e instanceof GitHubWait ? e.until : Date.now() + COMMENT.againMs;
      // What the App may not do is up to the owner of the GitHub account.
      if (!failing.has(id) && !(e instanceof GitHubWait || mayNot(e))) console.warn(`[apps] the comment on pull request ${d.number} of repository ${d.repositoryId}: ${e?.message ?? e}`);
      failing.add(id);
    }
    rests.set(id, until);
  }));
}
