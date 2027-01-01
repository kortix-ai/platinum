// Runners operations (runners/ops): incidents about the Runners service,
// opened and updated by an operator and read by every org
// (GET /v1/runners/status). Not a tenant's data, so no org_id. Status and
// impact use the status-page vocabulary; times are epoch milliseconds.
//
// Re-exported from db/schema.ts so drizzle-kit and the migrator see it.

import { pgTable, text, bigint, bigserial, jsonb, index, check } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

const ms = (name: string) => bigint(name, { mode: 'number' });

export const runnerIncidents = pgTable('runner_incidents', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  title: text('title').notNull(),
  status: text('status').notNull(),
  impact: text('impact').notNull(),
  // Component keys (status.ts COMPONENTS) it affects.
  components: jsonb('components').notNull().default(sql`'[]'::jsonb`),
  // The operator's user id, or 'admin_token'.
  createdBy: text('created_by'),
  startedAt: ms('started_at').notNull(),
  resolvedAt: ms('resolved_at'),
  updatedAt: ms('updated_at').notNull(),
}, (t) => ({
  status: check('runner_incidents_status_check', sql`${t.status} IN ('investigating', 'identified', 'monitoring', 'resolved')`),
  impact: check('runner_incidents_impact_check', sql`${t.impact} IN ('none', 'minor', 'major', 'critical')`),
  started: index('runner_incidents_started_idx').on(t.startedAt.desc()),
  open: index('runner_incidents_open_idx').on(t.resolvedAt).where(sql`resolved_at IS NULL`),
}));

/** The timeline under an incident: every status change or note, in order. */
export const runnerIncidentUpdates = pgTable('runner_incident_updates', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  incidentId: bigint('incident_id', { mode: 'number' }).notNull().references(() => runnerIncidents.id, { onDelete: 'cascade' }),
  t: ms('t').notNull(),
  status: text('status').notNull(),
  body: text('body').notNull(),
  author: text('author'),
}, (t) => ({
  incident: index('runner_incident_updates_incident_idx').on(t.incidentId, t.t),
}));
