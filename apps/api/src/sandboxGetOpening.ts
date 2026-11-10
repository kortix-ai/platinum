// GET's lightweight row may travel beside the authenticated org gates, like
// START's opening. This is a single-use answer for one Request, not a row cache:
// scope/routing still decide before the handler can consume it.
import { and, eq, getTableColumns, is, sql } from 'drizzle-orm';
import { PgDatabase } from 'drizzle-orm/pg-core';
import { db } from './db/client';
import { sandboxes } from './db/schema';

const { envVars: _env, ...columns } = getTableColumns(sandboxes);
const prepare = () => db.select(columns).from(sandboxes).where(and(
  eq(sandboxes.id, sql.placeholder('id')), eq(sandboxes.orgId, sql.placeholder('orgId')),
)).limit(1).prepare('sbx_get_opening_org');
let prepared: ReturnType<typeof prepare> | undefined;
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
  const [row] = await (prepared ??= prepare()).execute({ orgId, id });
  return row as typeof row | undefined;
}
type Row = Awaited<ReturnType<typeof readSandboxGetOpening>>;
type Result = { ok: true; row: Row } | { ok: false; error: unknown };
export const GET_OPENING_REUSE_MS = 250;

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
const opening = createGetOpeningStore();
export const prefetchSandboxGetOpening = opening.prefetch;
export const consumeSandboxGetOpening = opening.consume;
