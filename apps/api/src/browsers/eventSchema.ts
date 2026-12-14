// Browser lifecycle events (browsers/events.ts): one row per state change the browsers service
// decides. Reads show the last 7 days (GET /v1/browsers/:id/events, GET /v1/browsers/events);
// the same object goes to the org's webhooks as a browser.* event.
//
// Regional, beside the browsers rows it numbers (db/ownership.ts). Re-exported from db/schema.ts
// so drizzle-kit and the migrator see it.

import { pgTable, text, integer, timestamp, uniqueIndex, index } from 'drizzle-orm/pg-core';
import { browsers } from './schema';

export const browserEvents = pgTable('browser_events', {
  id: text('id').primaryKey(),                                   // bev_<ulid>
  // No FK to the org: rows of a deleted org age out with the retention.
  orgId: text('org_id').notNull(),
  // A browser row that is removed takes its events with it.
  browserId: text('browser_id').notNull().references(() => browsers.id, { onDelete: 'cascade' }),
  // 1, 2, 3… per browser, in the order its events were recorded (browsers/events.ts).
  seq: integer('seq').notNull(),
  type: text('type').notNull(),
  // The browser's status when the event was recorded.
  status: text('status').notNull(),
  sandboxId: text('sandbox_id'),
  // The sandbox's datacenter, else the region the create asked for; reads show its public region.
  region: text('region'),
  // Why it failed (browser.failed only).
  reason: text('reason'),
  // Set by the insert, to the millisecond, so a cursor built from a JS Date names it exactly.
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
}, (t) => ({
  browserSeq: uniqueIndex('browser_events_browser_seq_uniq').on(t.browserId, t.seq),
  // Both lists page by (occurred_at, seq, id) (browsers/events.ts): the org's, and one browser's.
  orgTime: index('browser_events_org_time_idx').on(t.orgId, t.occurredAt, t.seq, t.id),
  browserTime: index('browser_events_browser_time_idx').on(t.browserId, t.occurredAt, t.seq, t.id),
  occurred: index('browser_events_occurred_idx').on(t.occurredAt),
}));
