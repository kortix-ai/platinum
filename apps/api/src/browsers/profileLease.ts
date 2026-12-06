// One browser per saved profile. browser_profiles.exclusive_browser_id names the profile's one
// holder, however it was taken:
//   - a create with `persist: true` always takes it: the browser writes the profile back at every
//     stop (persist.ts), so it must be the only one running from it;
//   - a create with `exclusive: true` takes it, under the org's browserAccounts grant.
// While a live browser holds it, every other create from the profile is refused with 409
// profile_in_use naming the holder, and only the holder saves into it (profiles.ts store, ingest,
// persistSave). A browser without either takes nothing, and costs nothing here unless its profile
// is held: the create reads the holder in the same read that loads the profile.
//
// TAKE: one conditional UPDATE on the profile's global row, so of two creates at once exactly one
// wins, in any region. service.ts takes it once the browser's row exists and before the profile is
// read, so a create starts from whatever its previous holder saved before letting go.
// RELEASE: the holder's delete (service.ts deleteBrowser, after its last save), a create that failed,
// the orphan sweep, or the owner (DELETE /v1/browsers/profiles/:id/lease).
// RECOVERY: a holder this region's rows prove gone (deleted, failed, or a create interrupted past
// STARTING_STALE_MS: a release that never ran) is cleared by the next create from the profile. A
// holder this region has no row for (another region's browser) is never judged: it holds until it
// is deleted, or the owner takes the profile back.

import { and, eq, isNull, or } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { browserProfiles, browsers } from './schema';
// STARTING_STALE_MS: a create this old that never became ready was interrupted (service.ts reads
// such a browser as failed), the same age the stale-start sweep uses.
import { BrowserError, STARTING_STALE_MS } from './service';

export const PROFILE_IN_USE = 'profile_in_use';
export const profileInUse = (holder: string) => new BrowserError(409, PROFILE_IN_USE,
  `browser ${holder} holds this profile (persist: true or exclusive: true) until it is deleted; delete it, or start from it later`,
  undefined, { browser_id: holder });
const notFound = () => new BrowserError(404, 'not_found', 'browser profile not found');

/** SQL: browser `writer` may write the profile: no browser holds it, or this one does. */
export const mayWrite = (writer: string) =>
  or(isNull(browserProfiles.exclusiveBrowserId), eq(browserProfiles.exclusiveBrowserId, writer));

/** A holder that will never run again: its row here says deleted, failed, or a create long interrupted. */
async function holderGone(holder: string): Promise<boolean> {
  const [b] = await db.select({ deletedAt: browsers.deletedAt, failedAt: browsers.failedAt, readyAt: browsers.readyAt, createdAt: browsers.createdAt })
    .from(browsers).where(eq(browsers.id, holder)).limit(1);
  return !!b && (!!b.deletedAt || !!b.failedAt || (!b.readyAt && Date.now() - b.createdAt.getTime() > STARTING_STALE_MS));
}

/** Clear a holder, only while it is still the holder. */
const clear = (profileId: string, holder: string) => dbGlobal.update(browserProfiles).set({ exclusiveBrowserId: null })
  .where(and(eq(browserProfiles.id, profileId), eq(browserProfiles.exclusiveBrowserId, holder)));

/** A create from the profile that does not take it: refused while a live browser holds it. `holder`
 *  is the one the create's own read of the profile saw (profiles.ts profileLoader): none, no statement. */
export async function checkNotHeld(profileId: string, holder: string | null): Promise<void> {
  if (!holder) return;
  if (!(await holderGone(holder))) throw profileInUse(holder);
  await clear(profileId, holder);
}

/** Make `browserId` the profile's one holder, or refuse naming the live holder. */
export async function takeLease(orgId: string, profileId: string, browserId: string): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const [won] = await dbGlobal.update(browserProfiles).set({ exclusiveBrowserId: browserId })
      .where(and(eq(browserProfiles.id, profileId), eq(browserProfiles.orgId, orgId), isNull(browserProfiles.exclusiveBrowserId)))
      .returning({ id: browserProfiles.id });
    if (won) return;
    const [cur] = await dbGlobal.select({ holder: browserProfiles.exclusiveBrowserId }).from(browserProfiles)
      .where(and(eq(browserProfiles.id, profileId), eq(browserProfiles.orgId, orgId))).limit(1);
    if (!cur) throw notFound();
    if (cur.holder === browserId) return;
    if (cur.holder && !(await holderGone(cur.holder))) throw profileInUse(cur.holder);
    if (cur.holder) await clear(profileId, cur.holder);
  }
  throw new BrowserError(409, PROFILE_IN_USE, 'the profile changed hands while this create took it; retry');
}

/** Release whatever profile `browserId` holds (its delete, or its failed create). One indexed write;
 *  a repeat finds nothing. */
export async function releaseLease(orgId: string, browserId: string): Promise<void> {
  await dbGlobal.update(browserProfiles).set({ exclusiveBrowserId: null })
    .where(and(eq(browserProfiles.orgId, orgId), eq(browserProfiles.exclusiveBrowserId, browserId)));
}

/** The owner takes the profile back, whoever holds it: the way out of a holder that will never
 *  release it (a browser lost with its region). That browser keeps running and saves nothing more
 *  into the profile (persistSave checks the holder). */
export async function releaseByOwner(profileId: string) {
  const [r] = await dbGlobal.update(browserProfiles).set({ exclusiveBrowserId: null, updatedAt: new Date() })
    .where(eq(browserProfiles.id, profileId)).returning();
  return r ?? null;
}
