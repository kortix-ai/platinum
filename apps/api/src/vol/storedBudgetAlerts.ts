// The mail an org gets at 70% and 90% of its stored-bytes budget, ahead of the
// refusals at 100% (service.ts assertStoredBudget). One mail per level: the
// level last mailed is kept in region_state, and it comes back down only once
// usage is RESET_GAP_PCT under it, so usage hovering on a line mails once.

import { sql } from 'drizzle-orm';
import { billingContactEmails, manageUrl } from '../billingNotify';
import { volLimits } from '../config';
import { db } from '../db/client';
import { regionState } from '../db/schema';
import { sendEmail } from '../email/client';
import { renderUsageEmail } from '../email/templates/usageLimit';
import { retentionDb } from '../retentionDb';
import { orgStoredBytes, orgStoredUpperBound } from './service';

const GIB = 1024 ** 3;
const LEVELS = [70, 90];
const RESET_GAP_PCT = 5;
/** An org under this share of its budget, with no level on record, costs no exact read. */
const WATCH_FROM = 0.5;

export type StoredAlert = { orgId: string; pct: number; usedGiB: number; limitGiB: number };

/**
 * How a pass reads an org's stored bytes. `exact` sums every counted volume's uploads since its sweep: for an
 * org with many volumes that is tens of seconds of disk reads (prod 2026-12-07, 29 s each, on the request
 * pool). So it runs on the background client, never the request pool, and only when `bound` cannot settle the
 * org: the growth snapshot's number is never below the exact one, so a bound under the first level proves the
 * exact number is under it too.
 */
export type StoredReads = { bound: (orgId: string) => Promise<number | null>; exact: (orgId: string) => Promise<number> };
export const STORED_READS: StoredReads = {
  bound: (orgId) => orgStoredUpperBound(orgId),
  exact: (orgId) => orgStoredBytes(orgId, retentionDb()),
};

const pctOf = (bytes: number, limitGiB: number) => Math.floor((bytes / (limitGiB * GIB)) * 100);

/** The level to record at `pct`, and whether reaching it is a mail. */
export function nextStoredLevel(prev: number, pct: number): { level: number; mail: boolean } {
  const reached = LEVELS.filter((l) => pct >= l).at(-1) ?? 0;
  if (reached > prev) return { level: reached, mail: true };
  return { level: prev > 0 && pct < prev - RESET_GAP_PCT ? reached : prev, mail: false };
}

/**
 * What a pass would decide for this org if nothing had been mailed yet, against
 * its budget or `budgetGiB`. Sends nothing and records nothing. null when the
 * org has no budget.
 */
export async function previewStoredAlert(orgId: string, budgetGiB?: number) {
  const limitGiB = budgetGiB ?? volLimits(orgId).volMaxStoredGiB;
  if (limitGiB === null) return null;
  const used = await orgStoredBytes(orgId);
  const pct = Math.floor((used / (limitGiB * GIB)) * 100);
  return { used_bytes: used, budget_gib: limitGiB, pct, ...nextStoredLevel(0, pct), recipients: (await billingContactEmails(orgId)).length };
}

/** Mail the org's owners and admins. True when at least one address took it. */
async function mailOwners(a: StoredAlert): Promise<boolean> {
  const to = await billingContactEmails(a.orgId);
  const sent = await Promise.all(to.map(async (recipientEmail) => {
    const m = renderUsageEmail({ kind: 'stored', pct: a.pct, usedGiB: a.usedGiB, limitGiB: a.limitGiB, manageUrl: manageUrl(), recipientEmail });
    return (await sendEmail({ to: recipientEmail, subject: m.subject, html: m.html, text: m.text, category: 'volume_storage' })).sent;
  }));
  return sent.includes(true);
}

/** One pass over the region's orgs. A mail not sent records nothing, so the next pass tries again. */
export async function runStoredBudgetAlerts(
  mail: (a: StoredAlert) => Promise<boolean> = mailOwners, reads: StoredReads = STORED_READS,
): Promise<{ mailed: number }> {
  const rows = await db.execute(sql`
    SELECT u.org_id, u.unique_bytes, s.value->>'level' AS level
      FROM volume_org_usage u LEFT JOIN region_state s ON s.key = 'vol.stored_alert.' || u.org_id`) as any[];
  let mailed = 0;
  for (const r of rows) {
    const limitGiB = volLimits(r.org_id).volMaxStoredGiB;
    const prev = Number(r.level ?? 0);
    if (limitGiB === null || (!prev && Number(r.unique_bytes) < limitGiB * GIB * WATCH_FROM)) continue;
    try {
      // Nothing on record, so no level to come back down from: the only change a pass can make is a mail at the
      // first level, and a bound under it rules that out without the exact read.
      if (!prev) {
        const bound = await reads.bound(r.org_id);
        if (bound !== null && !nextStoredLevel(0, pctOf(bound, limitGiB)).mail) continue;
      }
      const used = await reads.exact(r.org_id);
      const pct = pctOf(used, limitGiB);
      const next = nextStoredLevel(prev, pct);
      if (next.level === prev) continue;
      if (next.mail && !(await mail({ orgId: r.org_id, pct, usedGiB: used / GIB, limitGiB }))) continue;
      if (next.mail) mailed++;
      const row = { key: `vol.stored_alert.${r.org_id}`, value: { level: next.level }, updatedBy: 'stored-budget-alerts', updatedAt: new Date() };
      await db.insert(regionState).values(row).onConflictDoUpdate({ target: regionState.key, set: { value: row.value, updatedAt: row.updatedAt } });
    } catch (e: any) {
      console.warn(`[vol] stored budget alert ${r.org_id}: ${e?.message ?? e}`);
    }
  }
  return { mailed };
}
