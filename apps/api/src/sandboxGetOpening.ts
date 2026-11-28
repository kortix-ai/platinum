// GET's lightweight row may travel beside the authenticated org gates, like
// START's opening. This is a single-use answer for one Request, not a row cache:
// scope/routing still decide before the handler can consume it.
import { and, eq, getTableColumns, is, sql } from 'drizzle-orm';
import { PgDatabase } from 'drizzle-orm/pg-core';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { pageAnnotations } from './sandboxInventoryPage';
import { orgVolumesEnabled } from './config';
import { sandboxMounts } from './vol/mounts';
import type { ReadinessProxyRow } from './invmAgent';

const { envVars: _env, ...columns } = getTableColumns(sandboxes);
const prepare = () => db.select(columns).from(sandboxes).where(and(
  eq(sandboxes.id, sql.placeholder('id')), eq(sandboxes.orgId, sql.placeholder('orgId')),
)).limit(1).prepare('sbx_get_opening_org');
const prepareAnnotated = () => db.select({ ...columns, ...pageAnnotations(),
  __readinessProxy: sql<ReadinessProxyRow | null>`(SELECT json_build_object('public_ip', h.public_ip,
    'internal_ip', h.internal_ip, 'region', h.region, 'proxy_via', h.proxy_via,
    'host_alive', h.last_heartbeat > now() - interval '60 seconds') FROM hosts h WHERE h.id = ${sandboxes.hostId})`,
}).from(sandboxes).where(and(
  eq(sandboxes.id, sql.placeholder('id')), eq(sandboxes.orgId, sql.placeholder('orgId')),
)).limit(1).prepare('sbx_get_opening_annotations_org');
let prepared: ReturnType<typeof prepare> | undefined;
let annotated: ReturnType<typeof prepareAnnotated> | undefined;
// Weakly associate inputs with the exact source object: never expose projection
// keys through serializers, and never turn them into a cross-request cache.
type OpeningAnnotations = Omit<Awaited<ReturnType<ReturnType<typeof prepareAnnotated>['execute']>>[number], keyof typeof columns>;
type MountAnswer = { ok: true; mounts: Awaited<ReturnType<typeof sandboxMounts>> } | { ok: false; error: unknown };
const mountInputs = new WeakMap<object, Promise<MountAnswer>>();
export const sandboxGetMounts = (row: object) => mountInputs.get(row);
const inputs = new WeakMap<object, OpeningAnnotations>();
export const sandboxGetAnnotations = (row: object) => inputs.get(row);
// Runtime test doubles need the unprepared path. Keep the runtime guard in a
// predicate so db's PgDatabase declaration does not narrow to never below.
const canPrepare = () => is(db, PgDatabase);
export async function readSandboxGetOpening(orgId: string, id: string) {
  if (!canPrepare()) {
    const [row] = await db.select(columns).from(sandboxes).where(and(
      eq(sandboxes.id, id), eq(sandboxes.orgId, orgId),
    )).limit(1);
    return row as typeof row | undefined;
  }
  try {
    const [answer] = await (annotated ??= prepareAnnotated()).execute({ orgId, id });
    if (!answer) return undefined;
    const { __rootInputs, __workInputs, __homeInputs, __scratchInputs, __templateInput, __readinessProxy, ...row } = answer;
    inputs.set(row, { __rootInputs, __workInputs, __homeInputs, __scratchInputs, __templateInput, __readinessProxy });
    return row;
  } catch (e) {
    // A projection failure must not hide the sandbox. The handler's existing
    // safe, independent lookups still isolate each annotation failure.
    console.warn('[sandbox_get] annotation opening failed; retrying plain row', (e as Error)?.message);
    const [row] = await (prepared ??= prepare()).execute({ orgId, id });
    return row as typeof row | undefined;
  }
}
type Row = Awaited<ReturnType<typeof readSandboxGetOpening>>;
type Result = { ok: true; row: Row } | { ok: false; error: unknown };
export const GET_OPENING_REUSE_MS = 250;

// Read-only mount projection leaves beside the source row, never after it.
// Keep both failures and values request-local; a failed speculative query has
// the same independently fail-open response as safeSandboxMounts.
async function readGetWithMounts(orgId: string, id: string) {
  const mounts: Promise<MountAnswer> | undefined = orgVolumesEnabled(orgId)
    ? sandboxMounts(id, orgId).then(mounts => ({ ok: true as const, mounts }), error => ({ ok: false as const, error }))
    : undefined;
  const row = await readSandboxGetOpening(orgId, id);
  if (row && mounts) mountInputs.set(row, mounts);
  return row;
}

export function createGetOpeningStore(
  read = readSandboxGetOpening,
  now: () => number = () => performance.now(),
) {
  const pending = new WeakMap<Request, { orgId: string; id: string; asked: number; result: Promise<Result> }>();
  function prefetch(req: Request, orgId: string): void {
    if (req.method !== 'GET' || !orgId || pending.has(req)) return;
    const match = /^\/v1\/sandboxes\/(sbx_[A-Za-z0-9_-]+)$/.exec(new URL(req.url).pathname);
    if (!match) return;
    const id = match[1]!, asked = now();
    let result: Promise<Result>;
    try {
      result = read(orgId, id).then<Result, Result>(
        row => ({ ok: true, row }), error => ({ ok: false, error }));
    } catch (error) { result = Promise.resolve({ ok: false, error }); }
    pending.set(req, { orgId, id, asked, result });
  }
  async function consume(req: Request, orgId: string, id: string): Promise<{ row: Row } | undefined> {
    const entry = pending.get(req);
    pending.delete(req);
    const fresh = () => entry && entry.orgId === orgId && entry.id === id
      && now() - entry.asked < GET_OPENING_REUSE_MS;
    if (!fresh()) return;
    const answer = await entry!.result;
    if (!fresh()) return;
    if (!answer.ok) throw answer.error;
    return { row: answer.row };
  }
  return { prefetch, consume };
}
const opening = createGetOpeningStore(readGetWithMounts);
export const prefetchSandboxGetOpening = opening.prefetch;
export const consumeSandboxGetOpening = opening.consume;
