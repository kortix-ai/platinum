import { and, desc, sql } from 'drizzle-orm';
import { db } from './db/client';
import { userAgents } from './db/schema';

export type AdminUserAgentRow = {
  fingerprint: string;
  rawUserAgent: string;
  firstSeen: string;
  lastSeen: string;
  observationCount: string;
};

export type AdminUserAgentsPage = {
  rows: AdminUserAgentRow[];
  offset: number;
  limit: number;
  has_more: boolean;
  total: number;
  total_exact: false;
};

export type AdminUserAgentsParams = {
  limit: number;
  offset: number;
  q: string;
  emailOnly: boolean;
};

// A fixed, deliberately email-like read filter, not identity discovery,
// extraction, or verification. Never run this on the observation/write path.
const EMAIL_LIKE = '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+([.][A-Za-z0-9-]+)+';

export async function listAdminUserAgents(params: AdminUserAgentsParams): Promise<AdminUserAgentsPage> {
  // Global tables are read through this region's db (the replicated copy),
  // not dbGlobal, which owns global writes. No count or background refresh.
  const found = await db.select({
    fingerprint: userAgents.fingerprint,
    rawUserAgent: userAgents.rawUserAgent,
    firstSeen: userAgents.firstSeen,
    lastSeen: userAgents.lastSeen,
    // Convert in Postgres: neither the driver nor JSON may round a bigint.
    observationCount: sql<string>`${userAgents.observationCount}::text`,
  }).from(userAgents).where(and(
    // POSITION gives literal substring semantics even for %, _, \\ and regex
    // metacharacters. Fold both operands in the database's same collation.
    params.q ? sql`position(lower(${params.q}) in lower(${userAgents.rawUserAgent})) > 0` : undefined,
    params.emailOnly ? sql`${userAgents.rawUserAgent} ~ ${EMAIL_LIKE}` : undefined,
  )).orderBy(desc(userAgents.lastSeen), desc(userAgents.fingerprint))
    .limit(params.limit + 1).offset(params.offset);
  const hasMore = found.length > params.limit;
  const rows = (hasMore ? found.slice(0, params.limit) : found).map((row) => ({
    ...row,
    firstSeen: row.firstSeen.toISOString(),
    lastSeen: row.lastSeen.toISOString(),
  }));
  return {
    rows,
    offset: params.offset,
    limit: params.limit,
    has_more: hasMore,
    total: params.offset + rows.length + (hasMore ? 1 : 0),
    total_exact: false,
  };
}
