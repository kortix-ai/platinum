// Platinum Agents (EXPERIMENTAL, flag-gated by flags.agents_enabled).
//
// Three thin tables, and no transcript in any of them. A session's messages,
// events and PI state live on its state VOLUME, written by its worker
// (packages/pi-worker); these rows only say which agent version a session
// runs and which sandbox and volume carry it. The session's sandbox is a
// `sandboxes` row and its state volume a `volumes` row, so billing, backup, host-loss
// failover and audit come with them. No columns are added to core tables.
//
// Removability: drop these tables, delete agents/ + api/agents.ts + the wiring
// lines in server.ts + the flag, and nothing of the feature remains.

import { pgTable, text, integer, jsonb, timestamp, uniqueIndex, index, primaryKey } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization } from '../auth/schema';
import type { AgentDefinition, SessionOverrides } from './config';

/** An agent: a stable id and name. Its configuration is in agent_versions. */
export const agents = pgTable('agents', {
  id: text('id').primaryKey(),                   // agt_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  name: text('name').notNull(),
  description: text('description'),
  metadata: jsonb('metadata').$type<Record<string, string>>().notNull().default({}),
  latestVersion: integer('latest_version').notNull(),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  // Archived: no new session may use it; running sessions continue.
  archivedAt: timestamp('archived_at', { withTimezone: true }),
}, (t) => ({
  orgIdx: index('agents_org_idx').on(t.orgId, t.createdAt),
}));

/** One immutable configuration of an agent. A session pins exactly one. */
export const agentVersions = pgTable('agent_versions', {
  agentId: text('agent_id').notNull().references(() => agents.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  orgId: text('org_id').notNull(),
  config: jsonb('config').$type<AgentDefinition>().notNull(),
  // sha256 of the canonical config: an update that changes nothing makes no version.
  configHash: text('config_hash').notNull(),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.agentId, t.version] }),
}));

/**
 * A session: one conversation, one disposable sandbox (where PI runs and its
 * tools act), and two volumes that are the session: its state (transcript) and
 * its workspace.
 *
 * status is the control plane's view of the worker, not of the conversation:
 * provisioning | ready | stopped | failed | deleted. Whether the agent is
 * running a turn is the worker's to say (GET /v1/sessions/:id reads it live).
 */
export const agentSessions = pgTable('agent_sessions', {
  id: text('id').primaryKey(),                    // ses_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  agentId: text('agent_id').notNull().references(() => agents.id),
  agentVersion: integer('agent_version').notNull(),
  // pinned: the session keeps its version until moved. latest: a message that
  // finds the session idle and its agent on a newer version moves it first.
  versionPolicy: text('version_policy').notNull().default('pinned'),
  title: text('title'),
  metadata: jsonb('metadata').$type<Record<string, string>>().notNull().default({}),
  status: text('status').notNull().default('provisioning'),
  error: text('error'),
  // The session's sandbox is disposable: rebuilt on the same two volumes when
  // it is lost or its image is out of date (image_key, sessionImageKey).
  sandboxId: text('sandbox_id'),
  imageKey: text('image_key'),
  // One wake at a time builds or starts the session's sandbox: the one that
  // takes this lease. Others wait for it and use what it brought up.
  wakeLeaseUntil: timestamp('wake_lease_until', { withTimezone: true }),
  stateVolumeId: text('state_volume_id'),
  workspaceVolumeId: text('workspace_volume_id'),
  // Volumes of the organization the session mounts besides its own, fixed at
  // create. Shared: never deleted with the session.
  // What the control plane did to the session and why, newest last, capped
  // (service.ts note): GET /v1/sessions/:id/logs.
  // The highest event seq the worker's journal has delivered (journal below).
  journalSeq: integer('journal_seq').notNull().default(0),
  lifecycle: jsonb('lifecycle').$type<Record<string, unknown>[]>().notNull().default([]),
  mounts: jsonb('mounts').$type<{ volume: string; path: string; read_only: boolean }[]>().notNull().default([]),
  // What this session changes of its agent (config.ts effectiveConfig), and its
  // own variables: a JSON object, encrypted, since clients put credentials there.
  overrides: jsonb('overrides').$type<SessionOverrides>().notNull().default({}),
  envEnc: jsonb('env_enc').$type<{ n: string; c: string }>(),
  // The session this one is a fork of, and its last event at that moment.
  forkedFrom: jsonb('forked_from').$type<{ session_id: string; at_seq: number }>(),
  // Where the control plane reaches the worker: its private preview URL, and
  // the preview token for it (encrypted). Null until the worker is exposed.
  workerUrl: text('worker_url'),
  workerPreviewTokenEnc: jsonb('worker_preview_token_enc').$type<{ n: string; c: string }>(),
  // The session's worker token. The worker presents it to /agent-worker/v1/*
  // and the control plane presents it to the worker; stored encrypted because
  // the control plane needs the plaintext, and hashed for the lookup.
  workerTokenHash: text('worker_token_hash').notNull(),
  workerTokenEnc: jsonb('worker_token_enc').$type<{ n: string; c: string }>().notNull(),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  orgIdx: index('agent_sessions_org_idx').on(t.orgId, t.createdAt),
  agentIdx: index('agent_sessions_agent_idx').on(t.agentId),
  tokenUniq: uniqueIndex('agent_sessions_worker_token_hash_uniq').on(t.workerTokenHash),
  liveIdx: index('agent_sessions_live_idx').on(t.status).where(sql`${t.deletedAt} is null`),
}));

/**
 * The control plane's copy of each session's event log, sent by its worker
 * (pi-worker journal.ts). The worker's log on the state volume is written
 * first; this copy is what history reads (events, messages) are served from,
 * so they never wake a sandbox. One row per event, taken once per seq.
 */
export const agentSessionEvents = pgTable('agent_session_events', {
  sessionId: text('session_id').notNull().references(() => agentSessions.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  type: text('type').notNull(),
  event: jsonb('event').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.sessionId, t.seq] }),
}));

/**
 * Blobs the session's events refer to, copied out of the state volume by the
 * journal: content-addressed, stored once in object storage (or, without a
 * bucket, a local directory), served without the sandbox.
 */
export const agentSessionBlobs = pgTable('agent_session_blobs', {
  sessionId: text('session_id').notNull().references(() => agentSessions.id, { onDelete: 'cascade' }),
  blob: text('blob').notNull(),                  // sha256:<hex>
  mimeType: text('mime_type').notNull(),
  size: integer('size').notNull(),
  storageKey: text('storage_key').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.sessionId, t.blob] }),
  // A fork names the objects of the session it came from: a delete asks who else does.
  keyIdx: index('agent_session_blobs_key_idx').on(t.storageKey),
}));
