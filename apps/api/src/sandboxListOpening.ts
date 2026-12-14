// Bounded read-only first-page speculation, never an authorization decision.
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { sandboxPage } from './sandboxInventoryPage';
import { scopeAllows } from './scopes';
import { rateAllow } from './rateLimit';

export const LIST_OPENING_REUSE_MS = 250;
function shape(req: Request, orgId: string, scopes: string[]) {
  if (req.method !== 'GET' || !orgId || orgId === 'org_pool_warm_internal'
    || scopes.some(s => s.startsWith('sandbox:')) || !scopeAllows(scopes, 'sandboxes', 'read')) return;
  const u = new URL(req.url);
  if (u.pathname !== '/v1/sandboxes' || u.search.length > 256) return;
  const allowed = new Set(['paginated', 'limit', 'regions']);
  for (const [k] of u.searchParams) if (!allowed.has(k) || u.searchParams.getAll(k).length !== 1) return;
  if (u.searchParams.get('paginated') !== 'true') return;
  if (u.searchParams.has('regions') && u.searchParams.get('regions') !== 'local') return;
  const raw = u.searchParams.get('limit') ?? '50';
  if (!/^[1-9][0-9]{0,2}$/.test(raw) || Number(raw) > 200) return;
  return { limit: Number(raw), key: u.pathname + u.search, scopes: JSON.stringify(scopes) };
}
async function readSandboxListOpening(orgId: string, limit: number): Promise<any[]> {
  // Builder inventory is never eligible, so the route's builder exclusion is
  // implied by org_id here. The same page projection retains timestamp precision.
  // An org's own warm-pool browsers (metadata.pool) stay hidden exactly as the
  // route hides them, in the same literal predicate, so this page and its total
  // agree with every later page and read sandboxes_org_list_visible_idx.
  return await sandboxPage(db, and(eq(sandboxes.orgId, orgId), isNull(sandboxes.deletedAt),
    sql`(metadata->>'pool') IS DISTINCT FROM 'true'`)!, limit, 0, true, true);
}
type Result = { ok: true; rows: any[] } | { ok: false };
export function createListOpeningStore(
  read = readSandboxListOpening,
  now = () => performance.now(),
  admit = (org: string) => rateAllow(`list-opening-org:${org}`, 5, 20) && rateAllow('list-opening-global', 100, 200),
) {
  const pending = new WeakMap<Request, { org: string; key: string; scopes: string; asked: number; result: Promise<Result> }>();
  function prefetch(req: Request, org: string, scopes: string[]) {
    if (pending.has(req)) return;
    const s = shape(req, org, scopes);
    if (!s || !admit(org)) return;
    const asked = now();
    let result: Promise<Result>;
    try { result = read(org, s.limit).then(rows => ({ ok: true as const, rows }), () => ({ ok: false as const })); }
    catch { result = Promise.resolve({ ok: false }); }
    pending.set(req, { org, key: s.key, scopes: s.scopes, asked, result });
  }
  async function consume(req: Request, org: string, scopes: string[]) {
    const e = pending.get(req); pending.delete(req);
    const fresh = () => {
      const s = shape(req, org, scopes);
      return e && s && e.org === org && e.key === s.key && e.scopes === s.scopes && now() - e.asked < LIST_OPENING_REUSE_MS;
    };
    if (!fresh()) return;
    const result = await e!.result;
    // Failed annotation reads are speculative only. The handler retries its
    // existing enriched/plain-page fallback, not an auth failure or hidden list.
    if (!fresh() || !result.ok) return;
    return { rows: result.rows };
  }
  return { prefetch, consume };
}
const store = createListOpeningStore();
export const prefetchSandboxListOpening = store.prefetch;
export const consumeSandboxListOpening = store.consume;
