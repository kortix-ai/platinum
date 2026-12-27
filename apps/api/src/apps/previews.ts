// Previews: an app of its own for each pull request of another app's repository. The app says that it is one
// (apps.preview_of), and app_pull_requests what there is to do for a pull request (schema.ts). Nothing makes one yet:
// here is when one is to go, and how one is deleted.
//
// Who holds more than one of these takes them in this order: the preview's app lock, its row, the row of the app it is
// of, the pull request's row, a release's row, app_vms. Whoever holds the row of an app asks for none of its previews.
import { and, eq } from 'drizzle-orm';
import { auditRaw } from '../audit';
import { isHomeRegion } from '../cpRegion';
import { GLOBAL_DB_IS_SEPARATE } from '../db/global';
import { AppGone, PreviewRefused, newestRelease, type Acting, type Tx } from './deploys';
import { deleteApp } from './remove';
import { appPullRequests, apps, gitConnections } from './schema';
import { PENDING, type AppRow, type DeploymentRow } from './state';

export const PREVIEWS = {
  /** A preview goes when nothing was deployed to it for so long. */
  keepMs: 14 * 24 * 3_600_000,
};

export type PullRequest = typeof appPullRequests.$inferSelect;
type Key = Pick<PullRequest, 'repositoryId' | 'number' | 'orgId'>;
/** Who works on a pull request: the token its row was taken with, and its `gen` then. Whoever takes it next has another token, and each message adds 1 to `gen`. */
export type Claim = Key & { token: string; gen: number };

/**
 * Whether this control plane has previews: that of the home region, on the global database. Only there are a preview,
 * its release and its pull request's row written in one transaction.
 */
export const previewsHere = (): boolean => isHomeRegion() && !GLOBAL_DB_IS_SEPARATE;

export type NoPreview = 'app_deleted' | 'off' | 'moved' | 'disconnected' | 'uninstalled' | 'closed' | 'fork' | 'other_base' | 'idle';
/**
 * Why app `of` is to have no preview of a pull request, by what is written; null: nothing is against one. The one place
 * that says so. What the code host was not heard to say is no reason: no answer is not a pull request that was closed.
 * `disconnected`: the organization removed the connection. `last`: the newest release of the preview, if there is one.
 */
export function noPreview({ of, pr, disconnected, last }: { of: AppRow; pr: PullRequest; disconnected: boolean; last?: Pick<DeploymentRow, 'status' | 'createdAt'> | null }): NoPreview | null {
  const { previews: on, source } = of, { said } = pr;
  if (of.deletedAt) return 'app_deleted';
  if (!on?.on_since) return 'off';
  // It builds from something else than when previews were turned on, or they were turned on again for something else.
  if (source.kind !== 'git' || source.repo !== on.address || source.connection_id !== on.connection_id || pr.repositoryId !== on.repo.repositoryId) return 'moved';
  if (disconnected) return 'disconnected';
  if (pr.gone) return 'uninstalled';
  if (said && !said.open) return 'closed';
  if (said?.fork) return 'fork';
  if (said && said.base !== (source.ref || said.default_branch)) return 'other_base';
  // One that waits for a deploy somebody asked for is not idle.
  if (last && !(PENDING as string[]).includes(last.status) && !pr.apps[of.id]?.asked && last.createdAt.getTime() < Date.now() - PREVIEWS.keepMs) return 'idle';
  return null;
}

const at = (k: Key) => and(eq(appPullRequests.repositoryId, k.repositoryId), eq(appPullRequests.number, k.number), eq(appPullRequests.orgId, k.orgId));
/** A pull request's row, held until the transaction ends. */
const rowOf = async (tx: Tx, k: Key): Promise<PullRequest | undefined> => (await tx.select().from(appPullRequests).where(at(k)).for('update'))[0];

/** The pull request's row names no preview of app `of` any more. With `hold`, its commit is not started again by itself. */
async function forget(tx: Tx, pr: PullRequest, of: string, hold: boolean): Promise<void> {
  const { [of]: _, ...rest } = pr.apps;
  await tx.update(appPullRequests).set({ apps: hold && pr.said ? { ...rest, [of]: { held: pr.said.sha } } : rest }).where(at(pr));
}

/** `first` is done in the delete's own transaction, before anything else is written: what it throws ends the delete. */
function remove(id: string, first: (x: Acting) => Promise<void>): Promise<string[]> {
  if (!previewsHere()) throw new PreviewRefused('this app is a preview of a pull request and runs in another region: delete it through the API of that region');
  return deleteApp(id, first);
}

/** A person deletes a preview: it goes whatever is written of it, and its commit is held, so that nothing brings it back but another commit or a person. */
export const deletePreview = (id: string): Promise<string[]> => remove(id, async ({ app, tx }) => {
  const pr = await rowOf(tx, { repositoryId: app.previewRepository!, number: app.previewNumber!, orgId: app.orgId });
  // A row that names another preview says nothing of this one.
  if (pr && (pr.apps[app.previewOf!]?.preview ?? id) === id) await forget(tx, pr, app.previewOf!, true);
});

/** Ends a delete with nothing done. */
class Stays extends Error {}

/**
 * Delete preview `id` when no person asked for it, for whoever holds `claim`. Asked in the delete's own transaction,
 * before anything is written: is the pull request still theirs to act on, is `id` the preview that its row names, and is
 * there a reason (noPreview). One no, and nothing is done. Answers whether the preview is gone.
 */
export async function dropPreview(id: string, claim: Claim): Promise<boolean> {
  let why = null as NoPreview | null;
  try {
    await remove(id, async (x) => {
      const { of, pr } = await held(x, claim);
      const [connection] = of.previews ? await x.tx.select({ deletedAt: gitConnections.deletedAt }).from(gitConnections).where(eq(gitConnections.id, of.previews.connection_id)) : [];
      why = noPreview({ of, pr, disconnected: !!connection?.deletedAt, last: await newestRelease(id, x.tx) });
      if (!why) throw new Stays('there is no reason any more');
      await forget(x.tx, pr, of.id, why === 'idle');
    });
  } catch (e) {
    if (e instanceof AppGone) return true;
    if (!(e instanceof Stays)) throw e;
    console.warn(`[apps] preview ${id} of pull request ${claim.number} stays: ${e.message}`);
    return false;
  }
  console.log(`[apps] preview ${id} of pull request ${claim.number} is gone: ${why}`);
  void auditRaw({ orgId: claim.orgId, action: 'app.preview_delete', resourceType: 'app', resourceId: id, actorType: 'system', status: 'ok', metadata: { why, pull_request: claim.number } });
  return true;
}

/** The app that preview `app` is of, and its pull request's row, both held: if the claim still counts, and all three belong together. */
async function held({ app, tx }: Acting, claim: Claim): Promise<{ of: AppRow; pr: PullRequest }> {
  if (!app.previewOf) throw new Stays('it is no preview');
  // An edit of that app waits until this is done.
  const [of] = await tx.select().from(apps).where(eq(apps.id, app.previewOf)).for('share'), pr = await rowOf(tx, claim);
  if (pr?.leaseToken !== claim.token || pr.gen !== claim.gen) throw new Stays('the pull request changed, or somebody else works on it');
  const itsOwn = app.orgId === pr.orgId && app.previewRepository === pr.repositoryId && app.previewNumber === pr.number;
  if (!itsOwn || of?.orgId !== app.orgId || pr.apps[of.id]?.preview !== app.id) throw new Stays('the pull request does not name it');
  return { of, pr };
}
