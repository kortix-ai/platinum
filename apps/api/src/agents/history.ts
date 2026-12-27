// A session's history as the control plane keeps it: the events its worker's
// journal sent (agent_session_events) and the blobs they refer to
// (agent_session_blobs). Every read here is served from the database and
// object storage, never from the sandbox, so listing, paging and rendering a
// conversation never wakes it.
//
// Messages are the same fold the worker makes (packages/pi-worker messages.ts,
// one implementation for both), over the journaled events.

import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { dbGlobal } from '../db/global';
import { MessageView, type Message } from '../../../../packages/pi-worker/src/messages.ts';
import type { SessionEvent } from '../../../../packages/pi-worker/src/protocol.ts';
import { agentBlobKey, agentBlobStore } from './blobStore';
import { agentSessionBlobs, agentSessionEvents, agentSessions } from './schema';

type SessionRow = typeof agentSessions.$inferSelect;

/** Events one journal request may carry. */
export const JOURNAL_MAX_EVENTS = 1000;

/** Blob ids an event refers to, wherever its content sits. */
export function blobRefs(e: any): string[] {
  const out: string[] = [];
  const scan = (content: unknown) => {
    if (!Array.isArray(content)) return;
    for (const c of content) if (c && typeof c === 'object' && typeof (c as any).blob === 'string') out.push((c as any).blob);
  };
  scan(e?.content);
  return out;
}

/**
 * Takes a batch from the worker's journal. Each seq is kept once (a resend is
 * a no-op). Answers how far the copy is complete (every seq up to it held) and
 * which referenced blobs the control plane does not hold yet.
 */
export async function ingestJournal(s: SessionRow, events: SessionEvent[]): Promise<{ acked_seq: number; missing_blobs: string[] }> {
  const valid = events.filter((e) => Number.isInteger(e?.seq) && e.seq > 0 && typeof e.type === 'string');
  if (valid.length) {
    await dbGlobal.insert(agentSessionEvents)
      .values(valid.map((e) => ({ sessionId: s.id, seq: e.seq, type: e.type, event: e as any })))
      .onConflictDoNothing();
  }
  // The copy is complete up to the first gap after what was already acknowledged.
  const [cur] = await dbGlobal.select({ journalSeq: agentSessions.journalSeq }).from(agentSessions).where(eq(agentSessions.id, s.id)).limit(1);
  let acked = cur?.journalSeq ?? 0;
  const after = await dbGlobal.select({ seq: agentSessionEvents.seq }).from(agentSessionEvents)
    .where(and(eq(agentSessionEvents.sessionId, s.id), gt(agentSessionEvents.seq, acked)))
    .orderBy(asc(agentSessionEvents.seq)).limit(JOURNAL_MAX_EVENTS * 4);
  for (const r of after) { if (r.seq !== acked + 1) break; acked = r.seq; }
  await dbGlobal.update(agentSessions).set({ journalSeq: sql`greatest(${agentSessions.journalSeq}, ${acked})` }).where(eq(agentSessions.id, s.id));

  const refs = [...new Set(valid.flatMap((e) => blobRefs(e)))];
  let missing: string[] = [];
  if (refs.length) {
    const held = await dbGlobal.select({ blob: agentSessionBlobs.blob }).from(agentSessionBlobs)
      .where(and(eq(agentSessionBlobs.sessionId, s.id), inArray(agentSessionBlobs.blob, refs)));
    const have = new Set(held.map((h) => h.blob));
    missing = refs.filter((r) => !have.has(r));
  }
  return { acked_seq: acked, missing_blobs: missing };
}

export class BlobMismatch extends Error {}

/** Stores a blob the journal sent, after checking it is what its id says. */
export async function storeJournalBlob(s: SessionRow, blob: string, bytes: Uint8Array, mimeType: string) {
  const hex = createHash('sha256').update(bytes).digest('hex');
  if (blob !== `sha256:${hex}`) throw new BlobMismatch(`the bytes hash to sha256:${hex}, not ${blob}`);
  const key = agentBlobKey(s.orgId, s.id, blob);
  await agentBlobStore().put(key, bytes, mimeType);
  await dbGlobal.insert(agentSessionBlobs).values({ sessionId: s.id, blob, mimeType, size: bytes.byteLength, storageKey: key }).onConflictDoNothing();
}

/** A blob of the session from object storage, or null when the journal has not sent it. */
export async function readBlob(s: SessionRow, blob: string): Promise<{ bytes: Uint8Array; mime_type: string } | null> {
  const [row] = await dbGlobal.select().from(agentSessionBlobs).where(and(eq(agentSessionBlobs.sessionId, s.id), eq(agentSessionBlobs.blob, blob))).limit(1);
  if (!row) return null;
  const bytes = await agentBlobStore().get(row.storageKey);
  return bytes ? { bytes, mime_type: row.mimeType } : null;
}

export interface EventQuery { after?: number; before?: number; limit: number; order: 'asc' | 'desc'; types?: string[] }

/** Journaled events, a page at a time, in seq order. */
export async function readEvents(s: SessionRow, q: EventQuery) {
  const where = [eq(agentSessionEvents.sessionId, s.id)];
  if (q.types?.length) where.push(inArray(agentSessionEvents.type, q.types));
  let rows;
  if (q.order === 'desc') {
    if (q.before) where.push(lt(agentSessionEvents.seq, q.before));
    rows = (await dbGlobal.select({ event: agentSessionEvents.event, seq: agentSessionEvents.seq }).from(agentSessionEvents)
      .where(and(...where)).orderBy(desc(agentSessionEvents.seq)).limit(q.limit + 1)).reverse();
    const more = rows.length > q.limit;
    if (more) rows = rows.slice(1);
    return { data: rows.map((r) => r.event), has_more: more, last_seq: s.journalSeq };
  }
  where.push(gt(agentSessionEvents.seq, q.after ?? 0));
  rows = await dbGlobal.select({ event: agentSessionEvents.event, seq: agentSessionEvents.seq }).from(agentSessionEvents)
    .where(and(...where)).orderBy(asc(agentSessionEvents.seq)).limit(q.limit + 1);
  const more = rows.length > q.limit;
  return { data: rows.slice(0, q.limit).map((r) => r.event), has_more: more, last_seq: s.journalSeq };
}

// The fold over a session's events, kept for the sessions read recently and
// brought forward by the events journaled since.
const views = new Map<string, { view: MessageView; seq: number }>();
const VIEWS_KEEP = 200;

export async function messageView(s: SessionRow): Promise<MessageView> {
  let cached = views.get(s.id);
  if (!cached) {
    cached = { view: new MessageView(), seq: 0 };
    if (views.size >= VIEWS_KEEP) views.delete(views.keys().next().value!);
    views.set(s.id, cached);
  }
  for (;;) {
    const rows = await dbGlobal.select({ event: agentSessionEvents.event, seq: agentSessionEvents.seq }).from(agentSessionEvents)
      .where(and(eq(agentSessionEvents.sessionId, s.id), gt(agentSessionEvents.seq, cached.seq)))
      .orderBy(asc(agentSessionEvents.seq)).limit(5000);
    for (const r of rows) {
      // Only in order: a gap is the journal still catching up, filled on a later read.
      if (r.seq !== cached.seq + 1) return cached.view;
      cached.view.apply(r.event as any);
      cached.seq = r.seq;
    }
    if (rows.length < 5000) return cached.view;
  }
}

export const MESSAGES_PAGE = 40;
export const MESSAGES_PAGE_MAX = 200;
const MESSAGES_PAGE_BYTES = 2 * 1024 * 1024;

/** The session as messages, newest page first: what a chat renders. */
export async function readMessages(s: SessionRow, before: number | undefined, limit: number) {
  const view = await messageView(s);
  const lastEventSeq = views.get(s.id)?.seq ?? 0;
  return { ...view.page(before, limit, MESSAGES_PAGE_BYTES), last_event_seq: lastEventSeq };
}

/** Messages changed after an event seq, for a stream served from the database. */
export async function messagesChangedSince(s: SessionRow, after: number): Promise<Message[]> {
  return (await messageView(s)).changedSince(after).sort((a, b) => a.rev - b.rev);
}

type Tx = Parameters<Parameters<typeof dbGlobal.transaction>[0]>[0];

/**
 * Gives a fork the history of the session it was made from, up to `atSeq`. The
 * blobs' bytes are shared, not copied: the last session that names an object
 * removes it (deleteHistory). The caller holds the source's row, so a delete
 * of the source sees the fork's claim on them.
 */
export async function copyHistory(tx: Tx, from: string, to: string, atSeq: number) {
  await tx.execute(sql`INSERT INTO agent_session_events (session_id, seq, type, event, created_at)
    SELECT ${to}, seq, type, event, created_at FROM agent_session_events WHERE session_id = ${from} AND seq <= ${atSeq}`);
  await tx.execute(sql`INSERT INTO agent_session_blobs (session_id, blob, mime_type, size, storage_key, created_at)
    SELECT ${to}, blob, mime_type, size, storage_key, created_at FROM agent_session_blobs WHERE session_id = ${from}`);
}

/** A deleted session's history: its journaled events, its blobs, and the bytes no fork of it still names. */
export async function deleteHistory(sessionId: string) {
  views.delete(sessionId);
  const blobs = await dbGlobal.select({ key: agentSessionBlobs.storageKey }).from(agentSessionBlobs).where(eq(agentSessionBlobs.sessionId, sessionId));
  await dbGlobal.delete(agentSessionBlobs).where(eq(agentSessionBlobs.sessionId, sessionId));
  for (const b of blobs) {
    const [kept] = await dbGlobal.select({ id: agentSessionBlobs.sessionId }).from(agentSessionBlobs).where(eq(agentSessionBlobs.storageKey, b.key)).limit(1);
    if (!kept) await agentBlobStore().remove(b.key).catch((e) => console.error(`[agents] ${sessionId}: the bytes at ${b.key} are not deleted:`, e?.message ?? e));
  }
  await dbGlobal.delete(agentSessionEvents).where(eq(agentSessionEvents.sessionId, sessionId));
}
