// Restricted CDP's record of each browser (browsers.restricted_cdp_version: the filter generation its
// guest was last proven to run), read wherever a browser's CDP port could be reached: a CDP URL or
// live link minted (service.ts keepRestrictedCurrent), a live link's own guest URL (liveRelay.ts),
// the host edge's wake-on-connect (api/sandboxes.ts POST /:id/resume as a host), and the
// operator's revoke after a deploy (service.ts revokeStaleRestricted).

import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { browsers } from './schema';
import { CDP_ACCESS_ENV, RESTRICTED_GENERATION } from './image';

/** The sandbox's env names restricted CDP (the create sets it; image.ts CDP_ACCESS_ENV). */
export const RESTRICTED_ENV_SQL = sql<boolean>`coalesce(${sandboxes.envVarKeys} @> array[${CDP_ACCESS_ENV}]::text[], (${sandboxes.envVars} ->> ${CDP_ACCESS_ENV}) = 'restricted', false)`;

export type RestrictedRecord = { restricted: boolean; browserId: string | null; version: number | null; failures: number; failedAt: Date | null };

/** A sandbox's restricted CDP record: whether it is a restricted browser's, and that browser's
 *  recorded generation, failed upgrades in a row, and when the last one failed. */
export async function restrictedRecord(sandboxId: string): Promise<RestrictedRecord> {
  const [r] = await db.select({
    restricted: RESTRICTED_ENV_SQL, browserId: browsers.id, version: browsers.restrictedCdpVersion, failures: browsers.restrictedUpgradeFailures,
    failedAt: browsers.restrictedUpgradeFailedAt,
  }).from(sandboxes).leftJoin(browsers, and(eq(browsers.sandboxId, sandboxes.id), isNull(browsers.deletedAt)))
    .where(eq(sandboxes.id, sandboxId)).limit(1);
  return { restricted: !!r?.restricted, browserId: r?.browserId ?? null, version: r?.version ?? null, failures: r?.failures ?? 0, failedAt: r?.failedAt ?? null };
}

/** Recorded at this control plane's generation or a higher one (a newer control plane's). None
 *  recorded: set up before generations were, so older than any. */
export const isCurrent = (version: number | null) => (version ?? 0) >= RESTRICTED_GENERATION;

/**
 * A start of a stopped sandbox that is not the browser's own resume: the host edge's wake-on-connect,
 * the sandbox API's /start and /resume, a call's ?resume=true (api/sandboxes.ts). Refused for a
 * restricted browser not recorded current: its guest still holds an older filter and policy, and
 * every URL minted for it would reach them as soon as it runs. Only the browser's own resume
 * (POST /v1/browsers/:id/resume) wakes it, which revokes its URLs first and brings it up to date
 * before minting one: `ownResumeOf` is the browser whose own resume this is. Any other sandbox
 * costs no query.
 */
export async function wakeRefused(sbx: { id: string; envVarKeys?: string[] | null; envVars?: Record<string, string> | null }, ownResumeOf?: string): Promise<boolean> {
  // Known from the row the caller holds; a row without either (keys not backfilled) asks the database.
  const named = sbx.envVarKeys ? sbx.envVarKeys.includes(CDP_ACCESS_ENV) : sbx.envVars ? sbx.envVars[CDP_ACCESS_ENV] === 'restricted' : null;
  if (named === false) return false;
  const rec = await restrictedRecord(sbx.id);
  return rec.restricted && rec.browserId !== null && rec.browserId !== ownResumeOf && !isCurrent(rec.version);
}
