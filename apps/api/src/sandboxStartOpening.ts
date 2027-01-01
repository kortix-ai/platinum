// One START opening wave per authenticated request, not a cross-request cache.
// Auth may send these reads beside its org gates only after validating an org key.
// Each answer/error is consumed only at the handler's original row/credit gate.
import { and, eq, getTableColumns, is, sql } from 'drizzle-orm';
import { PgDatabase } from 'drizzle-orm/pg-core';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { startEnvRefMinBytes } from './hostCommandEnv';
import { creditGateBlockReason, type GateBlockReason } from './billingGate';
import { bootImageMountOpening } from './vol/bootImageOpening';
import { resumeViaStartEnabled } from './config';

// Keep large envs out of this read just as the route's original prepared
// START query did: the host can resolve those by reference at delivery.
// A big env used to ride this path twice even though nothing used its bytes:
// on the control plane's DB link, 168 KB took 71–133 ms against 30 ms for 1 KB.
export type HeldStartOpening = { mounts: Array<Record<string, unknown>>; placement: Array<{ id: string; fp: string | null; format: number | null; sfs?: boolean }> };
const { envVars: _env, ...columns } = getTableColumns(sandboxes);
export const START_SANDBOX_COLUMNS = {
  ...columns,
  // Only carry mount identities. Resolve heads/derive images after the route's
  // startability gate, never in authentication. A stopping row is re-read.
  bootImageMounts: bootImageMountOpening(sandboxes.id),
  // Read-only speculation only. Publication locks and compares this complete
  // layout after its durable claim; this opening cannot authorize a boot.
  heldStartOpening: sql<HeldStartOpening>`jsonb_build_object(
    'mounts', (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.created_at, m.mount_path, m.id), '[]'::jsonb)
      FROM volume_mounts m WHERE m.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND m.unmounted_at IS NULL),
    'placement', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', v.id, 'fp', v.storage_config_fingerprint, 'format', v.vol_format,
        'sfs', v.fs_type = 'sharedfs' AND EXISTS (SELECT 1 FROM volume_mounts r WHERE r.volume_id = v.id
          AND r.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND r.unmounted_at IS NULL AND r.required)) ORDER BY v.id), '[]'::jsonb)
      FROM volumes v WHERE v.id IN (SELECT m.volume_id FROM volume_mounts m WHERE m.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND m.unmounted_at IS NULL)))`,
  envVars: sql<Record<string, string> | null>`CASE WHEN pg_column_size(${sandboxes.envVars}) < ${sql.placeholder('envRefMin')} THEN ${sandboxes.envVars} END`.mapWith(sandboxes.envVars),
  envByRef: sql<boolean>`COALESCE(pg_column_size(${sandboxes.envVars}) >= ${sql.placeholder('envRefMin')}, false)`,
};
const prepare = (crossOrg: boolean) => db.select(START_SANDBOX_COLUMNS).from(sandboxes)
  .where(crossOrg ? eq(sandboxes.id, sql.placeholder('id'))
    : and(eq(sandboxes.id, sql.placeholder('id')), eq(sandboxes.orgId, sql.placeholder('orgId'))))
  .limit(1).prepare(crossOrg ? 'sbx_by_id_start_any' : 'sbx_by_id_start_org');
const prepared: Partial<Record<'any' | 'org', ReturnType<typeof prepare>>> = {};
const canPrepare = () => is(db, PgDatabase);
export async function readSandboxStartOpening(orgId: string, id: string, crossOrg = false) {
  const envRefMin = startEnvRefMinBytes();
  if (!canPrepare()) {
    // Unit-test doubles do not implement prepared queries or placeholder binding.
    const [row] = await db.select({ ...columns,
      bootImageMounts: bootImageMountOpening(sandboxes.id),
      heldStartOpening: START_SANDBOX_COLUMNS.heldStartOpening,
      envVars: sql<Record<string, string> | null>`CASE WHEN pg_column_size(${sandboxes.envVars}) < ${envRefMin} THEN ${sandboxes.envVars} END`.mapWith(sandboxes.envVars),
      envByRef: sql<boolean>`COALESCE(pg_column_size(${sandboxes.envVars}) >= ${envRefMin}, false)`,
    }).from(sandboxes).where(crossOrg ? eq(sandboxes.id, id)
      : and(eq(sandboxes.id, id), eq(sandboxes.orgId, orgId))).limit(1);
    return row as typeof row | undefined;
  }
  const q = prepared[crossOrg ? 'any' : 'org'] ??= prepare(crossOrg);
  const [row] = await q.execute({ id, orgId, envRefMin });
  return row as typeof row | undefined;
}
type Answer = Awaited<ReturnType<typeof readSandboxStartOpening>>;
type Result = { ok: true; row: Answer } | { ok: false; error: unknown };
type CreditResult = { ok: true; reason: GateBlockReason | null } | { ok: false; error: unknown };
type Opening = { orgId: string; id: string; asked: number; envRefMin: number; result: Promise<Result>; credit: Promise<CreditResult>; resumeReads?: Promise<unknown> };
export const START_OPENING_REUSE_MS = 250;

// The reads a resume served by /start's handler judges its box by (api/sandboxes.ts resumeOpeningReads),
// registered by that module, so this one imports none of it. Read-only, and only ever handed to that handler.
let resumeReader: ((orgId: string, id: string) => Promise<unknown>) | null = null;
export function setResumeOpeningReader(fn: ((orgId: string, id: string) => Promise<unknown>) | null): void { resumeReader = fn; }

// A separate store for each request reader; injectable dependencies let tests
// hold a reply through expiry without making production SQL accept test hooks.
export function createStartOpeningStore(
  read: typeof readSandboxStartOpening = readSandboxStartOpening,
  now: () => number = () => performance.now(),
  threshold: () => number = () => startEnvRefMinBytes(),
  credit: (orgId: string) => Promise<GateBlockReason | null> = orgId => creditGateBlockReason(orgId),
  // POST /:id/resume opens the same wave for an org whose resume /start's handler serves (flags.resume_via_start).
  resumes: (orgId: string) => boolean = resumeViaStartEnabled,
  resumeRead: (orgId: string, id: string) => Promise<unknown> | null = (orgId, id) => resumeReader?.(orgId, id) ?? null,
) {
  const pending = new WeakMap<Request, Opening>();
  function prefetch(req: Request, orgId: string): void {
    if (req.method !== 'POST' || !orgId || pending.has(req)) return;
    // Only the exact native route, without decoding arbitrary URL segments. A resume only for an org whose
    // resume /start's handler serves: any other org's /resume handler would never consume it.
    const match = /^\/v1\/sandboxes\/(sbx_[A-Za-z0-9_-]+)\/(start|resume)$/.exec(new URL(req.url).pathname);
    if (!match || (match[2] === 'resume' && !resumes(orgId))) return;
    const id = match[1]!;
    const asked = now(), envRefMin = threshold();
    // A synchronous reader failure is a load failure too, not an auth failure.
    let result: Promise<Result>;
    try { result = read(orgId, id).then<Result, Result>(
      row => ({ ok: true, row }), error => ({ ok: false, error })); }
    catch (error) { result = Promise.resolve({ ok: false, error }); }
    // Complete the opening wave: leaving credit at the handler would keep its
    // independent round trip even when the row was already available.
    let creditResult: Promise<CreditResult>;
    try { creditResult = credit(orgId).then<CreditResult, CreditResult>(
      reason => ({ ok: true, reason }), error => ({ ok: false, error })); }
    catch (error) { creditResult = Promise.resolve({ ok: false, error }); }
    // A resume's own reads leave in the same wave. Their failure is the handler's to see (it reads again).
    let resumeReads: Promise<unknown> | undefined;
    if (match[2] === 'resume') {
      try { resumeReads = resumeRead(orgId, id) ?? undefined; } catch (error) { resumeReads = Promise.reject(error); }
      resumeReads?.catch(() => {});
    }
    pending.set(req, { orgId, id, asked, envRefMin, result, credit: creditResult, resumeReads });
  }
  async function consume(req: Request, orgId: string, id: string): Promise<{ row: Answer; creditAsked: number; credit: () => Promise<GateBlockReason | null>; resumeReads?: Promise<unknown> } | undefined> {
    const entry = pending.get(req);
    pending.delete(req); // even a miss/mismatch must never be used after settlement
    const fresh = () => entry && entry.orgId === orgId && entry.id === id
      && now() - entry.asked < START_OPENING_REUSE_MS
      && entry.envRefMin === threshold();
    if (!fresh()) return;
    const result = await entry!.result;
    if (!fresh()) return;
    if (!result.ok) throw result.error; // load failure, only after auth/routing allowed it
    return { row: result.row, creditAsked: entry!.asked, credit: async () => {
      const answer = await entry!.credit;
      if (!answer.ok) throw answer.error;
      return answer.reason;
    }, ...(entry!.resumeReads ? { resumeReads: entry!.resumeReads } : {}) };
  }
  return { prefetch, consume };
}
const opening = createStartOpeningStore();
export const prefetchSandboxStartOpening = opening.prefetch;
export const consumeSandboxStartOpening = opening.consume;
