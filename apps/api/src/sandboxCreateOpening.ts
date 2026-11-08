// Request-local, read-only opening for small named native creates.
// Auth calls this only after validating an org API key. This is NOT body or
// template validation: the route keeps all its existing checks and their order.
import { lookupTemplate } from './templateLookup';
import { creditGateBlockReason, type GateBlockReason } from './billingGate';
import { isDefaultTemplateRequest } from './defaultTemplate';
import { scopeAllows } from './scopes';
import { cfgBool, cfgNumber, K } from './config';
import { rateAllow } from './rateLimit';
import { db } from './db/client';
import { sandboxIdempotencyKeys } from './db/schema';
import { and, eq } from 'drizzle-orm';
import { idemKeyInvalid } from './idempotency';

// Advisory only: the handler still locks and rechecks in the spawn transaction.
export async function readCreateReplayOpening(orgId: string, actorKey: string, key: string): Promise<typeof sandboxIdempotencyKeys.$inferSelect | undefined> {
  const [row] = await db.select().from(sandboxIdempotencyKeys).where(and(
    eq(sandboxIdempotencyKeys.orgId, orgId),
    eq(sandboxIdempotencyKeys.actorKey, actorKey),
    eq(sandboxIdempotencyKeys.key, key),
  )).limit(1);
  return row;
}

// Speculation cannot bypass the handler's abuse defence with unbounded SQL.
// This separate conservative read budget never consumes the spawn bucket and
// never refuses a create: a miss simply keeps the original handler path.
function admitOpening(orgId: string): boolean {
  if (!cfgBool(K.SANDBOX_CREATE)) return false;
  return rateAllow(`create-opening-org:${orgId}`, Math.min(1, cfgNumber(K.SPAWN_ORG_RATE_PER_S)), Math.min(2, cfgNumber(K.SPAWN_ORG_BURST)))
    && rateAllow('create-opening-global', 50, 100);
}

export const CREATE_OPENING_REUSE_MS = 250;
export const CREATE_OPENING_BODY_MAX = 32 * 1024;
const BODY_TIMEOUT_MS = 100;
type Answer<T> = { ok: true; value: T } | { ok: false; error: unknown };
function answer<T>(read: () => Promise<T>): Promise<Answer<T>> {
  try { return read().then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error })); }
  catch (error) { return Promise.resolve({ ok: false, error }); }
}
function unwrap<T>(a: Answer<T>): T { if (!a.ok) throw a.error; return a.value; }

// Never .json() an unbounded clone at the auth boundary. Cancel only this tee
// branch; awaiting its cancel would wait for the handler's original branch.
async function smallBody(req: Request): Promise<any | undefined> {
  const reader = req.clone().body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let size = 0, timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('opening body timeout')), BODY_TIMEOUT_MS); });
  try {
    while (true) {
      const r = await Promise.race([reader.read(), timeout]);
      if (r.done) break;
      size += r.value.byteLength;
      if (size > CREATE_OPENING_BODY_MAX) return;
      chunks.push(r.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { return; }
  finally { clearTimeout(timer); void reader.cancel().catch(() => {}); }
}

export function createCreateOpeningStore(
  read = lookupTemplate,
  credit: (orgId: string) => Promise<GateBlockReason | null> = orgId => creditGateBlockReason(orgId),
  now: () => number = () => performance.now(),
  wall: () => number = () => Date.now(),
  admit: (orgId: string) => boolean = admitOpening,
  replay: typeof readCreateReplayOpening = readCreateReplayOpening,
) {
  type Entry = { orgId: string; key: string; asked: number; creditAsked: number;
    actorKey: string | null; idemKey: string | null;
    replay?: Promise<Answer<Awaited<ReturnType<typeof readCreateReplayOpening>>>>;
    template: Promise<Answer<Awaited<ReturnType<typeof lookupTemplate>>>>;
    credit: Promise<Answer<GateBlockReason | null>> };
  const pending = new WeakMap<Request, Promise<Entry | undefined>>();
  function prefetch(req: Request, orgId: string, scopes: string[] = ['*'], apiKeyId?: string): void {
    // A confined sandbox key may create children, not arbitrary named boxes;
    // leave its object-level authorization at the original handler boundary.
    if (!scopeAllows(scopes, 'sandboxes', 'write') || (!scopes.includes('*') && scopes.some(s => s.startsWith('sandbox:')))) return;
    const idemKey = req.headers.get('idempotency-key')?.trim() || null;
    // Auth supplies the validated API-key identity, never a body/header actor.
    // Other credential paths keep their ordinary route lookup.
    if (idemKey && (!apiKeyId || idemKeyInvalid(idemKey))) return;
    if (pending.has(req) || !orgId || req.method !== 'POST' || new URL(req.url).pathname !== '/v1/sandboxes'
      || !/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type') ?? '')) return;
    const length = req.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > CREATE_OPENING_BODY_MAX)) return;
    const start = now();
    pending.set(req, (async () => {
      const raw = await smallBody(req);
      // Avoid alias/default/image rewrites, and limit speculation to the traffic
      // shape this opening serves. The route's schema remains authoritative.
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.name !== 'string' || !raw.name
        || typeof raw.template !== 'string' || !raw.template.trim() || raw.image
        || isDefaultTemplateRequest(raw.template) || now() - start >= CREATE_OPENING_REUSE_MS || !admit(orgId)) return;
      const asked = now(), creditAsked = wall(), key = raw.template;
      const actorKey = idemKey ? apiKeyId! : null;
      return { orgId, key, asked, creditAsked, actorKey, idemKey,
        template: answer(() => read(key, { role: 'org', orgId, apiKeyId: null })),
        credit: answer(() => credit(orgId)),
        replay: idemKey ? answer(() => replay(orgId, actorKey!, idemKey)) : undefined };
    })().catch(() => undefined));
  }
  async function consume(req: Request, orgId: string, raw: { template?: string | null; name?: string | null; image?: unknown }, actorKey?: string) {
    const promise = pending.get(req);
    pending.delete(req);
    const entry = await promise;
    if (!entry || entry.orgId !== orgId || entry.key !== raw.template || !raw.name || raw.image
      || entry.idemKey !== (req.headers.get('idempotency-key')?.trim() || null)
      || (entry.idemKey && entry.actorKey !== actorKey)
      || now() - entry.asked >= CREATE_OPENING_REUSE_MS) return;
    return { key: entry.key, creditAsked: entry.creditAsked,
      replay: entry.replay ? async () => {
        const result = await entry.replay!;
        // A key may have been committed while auth/validation was waiting.
        // Aged misses, hits AND errors all re-read at the original gate.
        if (now() - entry.asked >= CREATE_OPENING_REUSE_MS) return replay(orgId, entry.actorKey!, entry.idemKey!);
        return unwrap(result);
      } : undefined,
      template: async () => {
        const result = await entry.template;
        // A slow reply must not freeze a template result beyond the short
        // opening deadline. Fall back at the route's normal lookup boundary.
        if (now() - entry.asked >= CREATE_OPENING_REUSE_MS) return read(entry.key, { role: 'org', orgId, apiKeyId: null });
        return unwrap(result);
      },
      credit: async () => unwrap(await entry.credit),
    };
  }
  return { prefetch, consume };
}
const opening = createCreateOpeningStore();
export const prefetchSandboxCreateOpening = opening.prefetch;
export const consumeSandboxCreateOpening = opening.consume;
