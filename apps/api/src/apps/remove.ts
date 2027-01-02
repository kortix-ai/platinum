// Deleting an app: its row, its custom domains, where its logs are sent, its routes, and what its releases hold.
import { APP_DELETED } from './access';
import { accessChanged } from './accessChange';
import { cancelAppRuns } from './cronJobs';
import { act, pendingIds, releaseDeletedApp, type Acting } from './deploys';
import { evictDomainRoute } from './domains';
import { withoutPassword } from './imageLogin';

/**
 * Delete an app. Returns the releases that were under way, which this ends. Throws AppGone if it is deleted already.
 * A preview is refused without `first`, which is done in the same transaction before anything is written, and can end it
 * by what it throws: previews.ts deletes those.
 */
export async function deleteApp(id: string, first?: (x: Acting) => Promise<void>): Promise<string[]> {
  // DESTROY(app-delete): the apps row; its VMs and templates are deleted by the deploy worker (app-retire-vm).
  // In one with what is under way then: a deploy is there already, and this ends it and says so, or it finds no app.
  // And with its custom domains and its log targets: a soft delete fires no ON DELETE CASCADE, and a hostname left
  // behind would be held by an app that no longer exists, a target would take one of its organization's places.
  const { app, pending, hostnames } = await act(id, async (x) => {
    await first?.(x);
    await x.dropLogTargets();
    await cancelAppRuns(x.tx, id, 'the app was deleted');
    const app = await x.save({ deletedAt: new Date(), source: withoutPassword(x.app.source), state: 'stopped', currentSandboxId: null });
    return { app, hostnames: await x.dropDomains(), pending: await pendingIds(id, x.tx) };
  }, first && { preview: true });
  // The proxy is told once it is committed.
  accessChanged(app, APP_DELETED);
  for (const hostname of hostnames) evictDomainRoute(hostname, id);
  // From here no release can go live: the switch refuses a deleted app. Its
  // releases are cancelled and everything they hold is deleted, retried until
  // it is gone. A control plane that dies between the two statements leaves
  // the rest to the worker's sweep.
  await releaseDeletedApp(id);
  return pending;
}
