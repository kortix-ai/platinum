// A custom domain's proof does not last for ever. DNS showed once that an org
// controls a hostname; a name that expires and is bought by someone else, or is
// simply pointed away, must not stay with the org that proved it first.
//
// So each verified domain's DNS is looked up again every RECHECK.everyMs, by the
// region leader (apps/worker.ts), a bounded batch at a time. Only an answer that
// is wrong or missing counts against it; DNS that does not answer never does.
// Failing for RECHECK.graceMs, over at least RECHECK.minFailures checks, a
// domain is suspended: no route and no certificate (both read verified and
// active rows only), and its hostname is free for whoever proves it. Its owner
// sees why, and verifies again to have it back.
//
// Nobody has to wait for that: a hostname whose holder's DNS is wrong right now
// can be added and proved by another org at once (holderOf, api/apps.ts).
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { appHost } from '../appDomain';
import { auditRaw } from '../audit';
import { dbGlobal } from '../db/global';
import { evictDomainRoute, verifyDomainDns, type DnsVerdict } from './domains';
import { appCustomDomains, apps } from './schema';

export const RECHECK = {
  everyMs: 6 * 3600_000,
  /** After a wrong answer, or none. */
  againMs: 3600_000,
  /** How long, and over how many checks, DNS stays wrong before the domain is suspended. */
  graceMs: 72 * 3600_000,
  minFailures: 6,
  /** Domains per pass (once a minute), and looked up at once. */
  batch: 50,
  width: 10,
};

export type DomainRow = typeof appCustomDomains.$inferSelect;
/** The statuses that route, earn certificates and hold the hostname (app_custom_domains_verified_hostname_uniq). */
export const SERVING: DomainRow['status'][] = ['verified', 'active'];
export const isServing = (d: DomainRow): boolean => SERVING.includes(d.status);

export const checkDns = (d: DomainRow, appSlug: string): Promise<DnsVerdict> => verifyDomainDns(d.hostname, d.verificationToken, appHost(appSlug));

/** A domain whose DNS was just found right. */
export const proven = (now: Date) => ({
  checkedAt: now, nextCheckAt: new Date(now.getTime() + RECHECK.everyMs), failingSince: null, failures: 0, checkCode: null, checkError: null,
});
/** A domain that stops serving now, and why. */
export const suspended = (now: Date, code: string, error: string) => ({
  status: 'suspended' as const, checkedAt: now, nextCheckAt: null, checkCode: code, checkError: error.slice(0, 1000),
});

/** The row as it was read: another check that finished meanwhile is newer, and stands. */
const unchanged = (d: DomainRow) => and(
  eq(appCustomDomains.id, d.id), eq(appCustomDomains.status, d.status), eq(appCustomDomains.failures, d.failures),
  sql`${appCustomDomains.checkedAt} IS NOT DISTINCT FROM ${d.checkedAt?.toISOString() ?? null}::timestamptz`,
);

/** What a look at a serving domain's DNS means for it. The row as it is after. */
export async function recordCheck(d: DomainRow, v: DnsVerdict, now = new Date()): Promise<DomainRow> {
  if (!isServing(d)) return d;
  const again = new Date(now.getTime() + RECHECK.againMs);
  // Right is right, whoever asked and whatever else was going on: it always ends the streak.
  const stillServing = and(eq(appCustomDomains.id, d.id), inArray(appCustomDomains.status, SERVING));
  const write = async (set: Partial<typeof appCustomDomains.$inferInsert>, where = unchanged(d)) =>
    (await dbGlobal.update(appCustomDomains).set(set).where(where).returning())[0];
  if (v.ok) return await write(proven(now), stillServing) ?? asItIs(d);
  if (v.code === 'dns_timeout') return await write({ nextCheckAt: again }) ?? asItIs(d);

  const since = d.failingSince ?? now, failures = d.failures + 1;
  const over = failures >= RECHECK.minFailures && now.getTime() - since.getTime() >= RECHECK.graceMs;
  const row = await write({ checkedAt: now, nextCheckAt: again, failingSince: since, failures, checkCode: v.code, checkError: v.error.slice(0, 1000),
    ...(over ? suspended(now, v.code, v.error) : {}) });
  if (row && over) await announceSuspended(row);
  return row ?? asItIs(d);
}
/** Somebody else's write came first: what it left. */
const asItIs = async (d: DomainRow): Promise<DomainRow> =>
  (await dbGlobal.select().from(appCustomDomains).where(eq(appCustomDomains.id, d.id)).limit(1))[0] ?? d;

/** Tell the proxy, then the owner's audit log. */
export async function announceSuspended(d: DomainRow): Promise<void> {
  evictDomainRoute(d.hostname, d.appId);
  await auditRaw({
    orgId: d.orgId, action: 'app.domain.suspend', resourceType: 'app', resourceId: d.appId, actorType: 'system',
    metadata: { domain_id: d.id, hostname: d.hostname, code: d.checkCode },
  }, { sync: true });
}

/** The other app's domain that holds this hostname now, with that app's slug. */
export async function holderOf(hostname: string, exceptAppId: string): Promise<{ d: DomainRow; slug: string } | null> {
  const [r] = await dbGlobal.select({ d: appCustomDomains, slug: apps.slug }).from(appCustomDomains).innerJoin(apps, eq(apps.id, appCustomDomains.appId))
    .where(and(eq(appCustomDomains.hostname, hostname), inArray(appCustomDomains.status, SERVING), ne(appCustomDomains.appId, exceptAppId))).limit(1);
  return r ?? null;
}

/** Look again at the domains that are due. Any number of control planes may run it: each takes its own. */
export async function recheckDomains(now = new Date()): Promise<number> {
  const at = now.toISOString();
  // Taken by moving their next check on, so one that takes this process down with it is only looked at later.
  const taken = await dbGlobal.update(appCustomDomains).set({ nextCheckAt: new Date(now.getTime() + RECHECK.againMs) }).where(sql`${appCustomDomains.id} = ANY(ARRAY(
    SELECT id FROM app_custom_domains WHERE next_check_at <= ${at}::timestamptz AND status IN ('verified', 'active')
     ORDER BY next_check_at LIMIT ${RECHECK.batch} FOR UPDATE SKIP LOCKED))`).returning();
  if (!taken.length) return 0;
  const slugs = new Map((await dbGlobal.select({ id: apps.id, slug: apps.slug }).from(apps).where(inArray(apps.id, taken.map((d) => d.appId))).limit(taken.length)).map((a) => [a.id, a.slug]));
  const left = [...taken];
  await Promise.all(Array.from({ length: Math.min(RECHECK.width, left.length) }, async () => {
    for (let d = left.shift(); d; d = left.shift()) {
      try {
        const slug = slugs.get(d.appId);
        if (slug) await recordCheck(d, await checkDns(d, slug), now);
      } catch (e: any) { console.warn(`[apps] DNS check of ${d.hostname}: ${e?.message ?? e}`); }
    }
  }));
  return taken.length;
}
