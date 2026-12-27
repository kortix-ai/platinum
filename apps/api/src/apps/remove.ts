// Deleting an app: its row, its custom domains, its routes, and what its releases hold.
import { APP_DELETED } from './access';
import { accessChanged } from './accessChange';
import { act, pendingIds, releaseDeletedApp } from './deploys';
import { evictDomainRoute } from './domains';
import type { AppRow } from './state';

/** Delete an app, or a preview. Returns the releases that were under way, which this ends. Throws AppGone if it is deleted already. */
export async function deleteApp(app: Pick<AppRow, 'id' | 'slug'>): Promise<string[]> {
  // DESTROY(app-delete): the apps row; its VMs and templates are deleted by the deploy worker (app-retire-vm).
  // In one with what is under way then: a deploy is there already, and this ends it and says so, or it finds no app.
  // And with its custom domains: a soft delete fires no ON DELETE CASCADE, and a hostname left behind would be held
  // by an app that no longer exists.
  const { pending, hostnames } = await act(app.id, async (x) => {
    await x.save({ deletedAt: new Date(), state: 'stopped', currentSandboxId: null });
    return { hostnames: await x.dropDomains(), pending: await pendingIds(app.id, x.tx) };
  }, { preview: true });
  // The proxy is told once it is committed.
  accessChanged(app, APP_DELETED);
  for (const hostname of hostnames) evictDomainRoute(hostname, app.id);
  // From here no release can go live: the switch refuses a deleted app. Its
  // releases are cancelled and everything they hold is deleted, retried until
  // it is gone. A control plane that dies between the two statements leaves
  // the rest to the worker's sweep.
  await releaseDeletedApp(app.id);
  return pending;
}
