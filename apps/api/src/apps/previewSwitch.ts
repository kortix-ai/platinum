// Previews of an app turned on and off, and the variables they are given: the `previews` of PATCH /v1/apps/:id. What is
// chosen is only written down here. The leader goes by it (previewPass.ts): from then on it makes a preview for each pull
// request it hears of, and once they are turned off its next clean-up, one each minute, deletes those there are.
import { and, count, eq, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client';
import { GitHubError } from '../github/client';
import { SourceMoving, sameAs, type Acting } from './deploys';
import { EnvEditZ, editEnv, patchEnv } from './env';
import { gitHubName, githubAppConfigured, repoAccess, repositoryNumber } from './github';
import { PREVIEWS, admission, mostAtOnce, onFor, previewsHere } from './previews';
import { apps, gitConnections, type AppPreviews, type AppSource } from './schema';
import type { AppRow } from './state';

/** Whether anybody can turn them on. Not yet; tests can. */
export const SWITCH = { open: false };
/** Whether an app can have previews here at all: the dashboard shows them only then (api/auth.ts). */
export const previewsOffered = (): boolean => SWITCH.open && previewsHere() && githubAppConfigured();

type EnvEdit = z.infer<typeof EnvEditZ>;
export const PreviewsEditZ = z.object({ enabled: z.boolean().optional(), runtime_env: EnvEditZ.optional(), build_env: EnvEditZ.optional() }).strict();

/** Why previews cannot be turned on for an app. The members of its organization read this. */
export class CannotHavePreviews extends Error {
  constructor(readonly reason: 'not_yet' | 'no_repository' | 'no_connection' | 'disconnected' | 'too_large' | 'no_access' | 'permission' | 'too_many_apps', message: string, readonly approveUrl?: string) { super(message); }
}

/** What previews are for while they are on. Once the app is built from anything else they go (previews.ts noPreview). */
type Bound = Pick<AppPreviews, 'repo' | 'address' | 'connection_id'>;
/** Of an app that never had any on: there is nothing they are for. */
const NEVER: AppPreviews = { on_since: null, on_by: null, repo: { repositoryId: 0, installationId: 0 }, address: '', connection_id: '', runtime_env: {}, build_env: {} };

/**
 * What the previews of an app are for if they are turned on now, or throws why it cannot have any. `app` is as large as it
 * is to be, and `source` what it is to be built from. GitHub is asked, so nothing may be held meanwhile (deploys.ts act).
 */
export async function bindingOf(app: AppRow, source: { kind: 'git'; repo: string; connection_id?: string } | { kind: Exclude<AppSource['kind'], 'git'> }): Promise<Bound> {
  if (!SWITCH.open) throw new CannotHavePreviews('not_yet', 'previews cannot be turned on yet');
  const name = source.kind === 'git' ? gitHubName(source.repo) : null;
  if (source.kind !== 'git' || !name) throw new CannotHavePreviews('no_repository', 'only an app that is built from a repository on GitHub can have previews');
  const [conn] = !source.connection_id ? [] : await db.select().from(gitConnections).where(and(eq(gitConnections.id, source.connection_id), eq(gitConnections.orgId, app.orgId)));
  if (conn?.deletedAt) throw new CannotHavePreviews('disconnected', 'the GitHub connection that the app is built through was removed: choose another one');
  if (conn?.kind !== 'github_app_installation') throw new CannotHavePreviews('no_connection', 'previews need the GitHub App: connect GitHub, and choose that connection for the app');
  if (!await mostAtOnce(app)) throw new CannotHavePreviews('too_large', "the app is too large for previews: they can take half of the organization's pool, each with room for two VMs");

  const { pull_requests: can, approve_url: approve } = await repoAccess(conn, name);
  const noAccess = () => new CannotHavePreviews('no_access', `the GitHub App has no access to the pull requests of ${name}`);
  if (can === 'unknown') throw new GitHubError(502, 'GitHub did not say what the GitHub App may do there; try again in a minute');
  if (can === 'no') throw approve ? new CannotHavePreviews('permission', `the GitHub App waits for a permission on ${name}: an owner of the GitHub account has to approve it`, approve) : noAccess();
  const repositoryId = await repositoryNumber(conn, name).catch((e) => {
    if (e instanceof GitHubError && e.status === 404) throw noAccess();
    throw e instanceof GitHubError ? e : new GitHubError(502, 'GitHub did not answer');
  });
  // The App was asked about the repository for this very installation.
  return { repo: { repositoryId, installationId: conn.installationId! }, address: source.repo, connection_id: conn.id };
}

/**
 * The previews of an app as `edit` makes them, to be saved in the same action; `source` is what it is built from then.
 * `bound`: they are turned on, for that, and stay as they are if they are on for it already. Off, everything else is kept.
 */
export async function editedPreviews({ app, tx }: Acting, source: AppSource, edit: z.infer<typeof PreviewsEditZ>, { bound, merge, by }: { bound?: Bound; merge: boolean; by: string | null }): Promise<AppPreviews | null> {
  if (!app.previews && !bound && !edit.runtime_env && !edit.build_env) return null;
  const was = app.previews ?? NEVER, env = (stored: AppPreviews['runtime_env'], to?: EnvEdit) => (!to ? stored : merge ? patchEnv(stored, to) : editEnv(stored, to));
  const next = { ...was, runtime_env: env(was.runtime_env, edit.runtime_env), build_env: env(was.build_env, edit.build_env) };
  if (!bound) return edit.enabled === false ? { ...next, on_since: null } : next;

  if (source.kind !== 'git' || source.repo !== bound.address || source.connection_id !== bound.connection_id) throw new SourceMoving();
  // Of two at once, the second counts the first.
  await admission(tx);
  const [{ others, now }] = await tx.select({ others: count(), now: sql<Date>`now()`.mapWith(apps.createdAt) }).from(apps)
    .where(and(eq(apps.orgId, app.orgId), ne(apps.id, app.id), onFor(bound.repo))) as [{ others: number; now: Date }];
  if (others >= PREVIEWS.rowApps) throw new CannotHavePreviews('too_many_apps', `${PREVIEWS.rowApps} apps have previews on for this repository, which is the most there can be`);
  const { on_since, repo, address, connection_id } = was;
  // By the clock that a pull request's messages are stamped with: one that came before this waits for its next.
  return { ...next, ...bound, ...(on_since && sameAs({ repo, address, connection_id }, bound) ? {} : { on_since: now.toISOString(), on_by: by }) };
}
