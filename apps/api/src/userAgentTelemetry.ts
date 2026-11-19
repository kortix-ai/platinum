import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { dbGlobal } from './db/global';
import { userAgents } from './db/schema';
import { createUserAgentCollector, type UserAgentObservation } from './userAgents';

/** One atomic batch upsert; the request path never calls this writer. */
export async function writeUserAgentObservations(rows: UserAgentObservation[]): Promise<void> {
  await dbGlobal.insert(userAgents).values(rows.map((row) => ({
    fingerprint: createHash('sha256').update(row.rawUserAgent).digest('hex'),
    rawUserAgent: row.rawUserAgent,
    firstSeen: new Date(row.firstSeen),
    lastSeen: new Date(row.lastSeen),
    observationCount: BigInt(row.observationCount),
  }))).onConflictDoUpdate({
    target: userAgents.fingerprint,
    set: {
      firstSeen: sql`least(${userAgents.firstSeen}, excluded.first_seen)`,
      lastSeen: sql`greatest(${userAgents.lastSeen}, excluded.last_seen)`,
      observationCount: sql`${userAgents.observationCount} + excluded.observation_count`,
    },
  });
}

export const userAgentCollector = createUserAgentCollector({ write: writeUserAgentObservations });

/** Counts only, behind the server's existing admin-only /metrics gate. */
export function userAgentMetricsLines(): string[] {
  const s = userAgentCollector.stats();
  return [
    '# HELP platinum_user_agent_observations_total Incoming requests with a User-Agent header.',
    '# TYPE platinum_user_agent_observations_total counter',
    `platinum_user_agent_observations_total ${s.observed}`,
    '# HELP platinum_user_agent_dropped_total Observations rejected by memory bounds or shutdown.',
    '# TYPE platinum_user_agent_dropped_total counter',
    `platinum_user_agent_dropped_total ${s.dropped}`,
    '# HELP platinum_user_agent_flush_errors_total Failed batched writes, retained for later retry.',
    '# TYPE platinum_user_agent_flush_errors_total counter',
    `platinum_user_agent_flush_errors_total ${s.errors}`,
    '# HELP platinum_user_agent_written_total Observations in acknowledged database writes.',
    '# TYPE platinum_user_agent_written_total counter',
    `platinum_user_agent_written_total ${s.written}`,
    '# HELP platinum_user_agent_retained_entries Pending plus in-flight aggregation entries.',
    '# TYPE platinum_user_agent_retained_entries gauge',
    `platinum_user_agent_retained_entries ${s.retainedEntries}`,
    '# HELP platinum_user_agent_retained_bytes Retained UTF-16 header and fingerprint payload bytes, excluding row overhead.',
    '# TYPE platinum_user_agent_retained_bytes gauge',
    `platinum_user_agent_retained_bytes ${s.retainedBytes}`,
  ];
}
