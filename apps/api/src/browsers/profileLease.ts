// One browser per saved profile: a create with `exclusive: true` and a `profile_id` holds the
// profile (browser_profiles.exclusive_browser_id) until that browser is deleted, paused or not.
// While it does, every other create from the profile, exclusive or not, is refused with
// 409 profile_in_use naming the holder, so one account never runs in two browsers at once.
//
// The hold is one conditional UPDATE on the profile's global row, so of two exclusive creates at
// once exactly one wins, in any region. It is released by DELETE /v1/browsers/:id (api/browsers.ts),
// and by a create that failed. A holder this region's rows prove gone (deleted, failed, or a create
// interrupted past STARTING_STALE_MS: an expiry or orphan sweep that deleted it, a control plane
// that died mid-delete) is cleared by the next create from the profile. A holder this region has no
// row for (another region's browser) is never judged: it holds until it is deleted.
//
// This is a separate hold from #3994's persist writer lease (browser_profiles.persist_browser_id),
// with the same refusal code and body, so a client handles both one way.

import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { browserProfiles, browsers } from './schema';
import { BrowserError } from './service';

/** A create this old that never became ready was interrupted (service.ts STARTING_STALE_MS, which
 *  reads such a browser as failed). Kept here, not imported: route tests mock service.ts whole. */
const STARTING_STALE_MS = 5 * 60_000;

export const PROFILE_IN_USE = 'profile_in_use';
const inUse = (holder: string) => new BrowserError(409, PROFILE_IN_USE,
  `browser ${holder} holds this profile (exclusive: true) until it is deleted; delete it, or start from it later`,
  undefined, { browser_id: holder });
const notFound = () => new BrowserError(404, 'not_found', 'browser profile not found');

/** A holder that will never run again: its row here says deleted, failed, or a create long interrupted. */
async function holderGone(holder: string): Promise<boolean> {
  const [b] = await db.select({ deletedAt: browsers.deletedAt, failedAt: browsers.failedAt, readyAt: browsers.readyAt, createdAt: browsers.createdAt })
    .from(browsers).where(eq(browsers.id, holder)).limit(1);
  return !!b && (!!b.deletedAt || !!b.failedAt || (!b.readyAt && Date.now() - b.createdAt.getTime() > STARTING_STALE_MS));
}

const holderOf = async (orgId: string, profileId: string): Promise<{ holder: string | null } | null> => {
  const [r] = await dbGlobal.select({ holder: browserProfiles.exclusiveBrowserId }).from(browserProfiles)
    .where(and(eq(browserProfiles.id, profileId), eq(browserProfiles.orgId, orgId))).limit(1);
  return r ?? null;
};

/** Clear a holder, only while it is still the holder. */
const clear = (profileId: string, holder: string) => dbGlobal.update(browserProfiles).set({ exclusiveBrowserId: null })
  .where(and(eq(browserProfiles.id, profileId), eq(browserProfiles.exclusiveBrowserId, holder)));

/** A create from the profile that does not ask to hold it: refused while a live browser holds it. */
export async function checkNotHeld(orgId: string, profileId: string): Promise<void> {
  const cur = await holderOf(orgId, profileId);
  if (!cur?.holder) return;
  if (!(await holderGone(cur.holder))) throw inUse(cur.holder);
  await clear(profileId, cur.holder);
}

/** Make `browserId` the profile's one browser, or refuse naming the live holder. */
export async function holdExclusive(orgId: string, profileId: string, browserId: string): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const [won] = await dbGlobal.update(browserProfiles).set({ exclusiveBrowserId: browserId })
      .where(and(eq(browserProfiles.id, profileId), eq(browserProfiles.orgId, orgId), isNull(browserProfiles.exclusiveBrowserId)))
      .returning({ id: browserProfiles.id });
    if (won) return;
    const cur = await holderOf(orgId, profileId);
    if (!cur) throw notFound();
    if (cur.holder === browserId) return;
    if (cur.holder && !(await holderGone(cur.holder))) throw inUse(cur.holder);
    if (cur.holder) await clear(profileId, cur.holder);
  }
  throw new BrowserError(409, PROFILE_IN_USE, 'the profile changed hands while this create took it; retry');
}

/** Release whatever profile `browserId` holds (its delete, or its failed create). One indexed write. */
export async function releaseExclusive(orgId: string, browserId: string): Promise<void> {
  await dbGlobal.update(browserProfiles).set({ exclusiveBrowserId: null })
    .where(and(eq(browserProfiles.orgId, orgId), eq(browserProfiles.exclusiveBrowserId, browserId)));
}
