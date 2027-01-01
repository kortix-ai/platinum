// Request-local, read-only opening for small native creates.
// Auth calls this only after validating an org API key. This is NOT body or
// template validation: the route keeps all its existing checks and their order.
import { lookupFreshTemplate, lookupTemplate } from './templateLookup';
import { readCreateSecretOpening } from './sandboxCreateSecretOpening';
import type { AuthCtx } from './auth';
import { creditGateBlockReason, type GateBlockReason } from './billingGate';
import { isDefaultTemplateRequest } from './defaultTemplate';
import { scopeAllows } from './scopes';
import { cfgBool, cfgNumber, K, orgVolumesEnabled, volLimits } from './config';
import { rateAllow } from './rateLimit';
import { db } from './db/client';
import { sandboxIdempotencyKeys } from './db/schema';
import { and, eq } from 'drizzle-orm';
import { idemKeyInvalid } from './idempotency';
import { directoryMatters } from './vol/directory';
import { VOLUME_ID_RE } from './vol/paths';
import { parseSandboxVolumes, mountScopeAllowed, isOptionalSpec, resolveMountVolumes, openingVolumeAffinity, type MountSpec, type ResolvedVolumes } from './vol/mounts';

// Narrow extension of the named opening: no aliases/defaults, replay or mount
// prerequisites. Missing is intentional: blank/null/malformed names still take
// the handler's ordinary schema path. This predicate never validates a create.
function unnamedExplicitOpening(raw: any, idemKey: string | null): boolean {
  return raw.name === undefined && !idemKey && typeof raw.template === 'string'
    && raw.template.startsWith('tpl_') && !raw.root_volume
    && !raw.volume_ids?.length
    && (raw.volumes === undefined || (Array.isArray(raw.volumes) ? raw.volumes.length === 0
      : raw.volumes !== null && typeof raw.volumes === 'object' && Object.keys(raw.volumes).length === 0));
}

const mountIdentity = (specs: MountSpec[]) => JSON.stringify(specs);
export async function readCreateMountOpening(orgId: string, specs: MountSpec[]) {
  const required = specs.filter(s => !isOptionalSpec(s));
  const routing = required.length ? required : specs;
  const ids = [...new Set(routing.map(s => s.volume))];
  const resolved: ResolvedVolumes = new Map();
  const reads = resolveMountVolumes(orgId, routing, resolved, ids);
  const read = openingVolumeAffinity(orgId, routing, resolved)!;
  // Even a replay/refusal that never consumes this opening leaves no live
  // siblings or unhandled errors. The original prepare/routing gates judge.
  await Promise.allSettled([...reads, read]);
  return { ids, resolved, read };
}
function mountedSpecs(raw: any, orgId: string, scopes: string[]): MountSpec[] | undefined {
  if (raw.root_volume || raw.volume_ids?.length || !orgVolumesEnabled(orgId) || !directoryMatters()) return;
  try {
    const specs = parseSandboxVolumes(raw.volumes);
    if (!specs.length || specs.length > 8 || !mountScopeAllowed({ role: 'org', scopes }, specs)
      || specs.some(s => !VOLUME_ID_RE.test(s.volume) || s.ref || s.exclusive)
      || specs.filter(s => s.share !== 'node').length > volLimits(orgId).volMaxMountsPerSandbox) return;
    return specs;
  } catch { return; } // Schema/refusal priority stays in the route.
}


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
  fresh: typeof lookupFreshTemplate = lookupFreshTemplate,
  mounts: typeof readCreateMountOpening = readCreateMountOpening,
  secrets: typeof readCreateSecretOpening = readCreateSecretOpening,
) {
  type Entry = { orgId: string; key: string; asked: number; creditAsked: number; unnamed: boolean;
    actorKey: string | null; idemKey: string | null;
    mountKey?: string; mounts?: Promise<Answer<Awaited<ReturnType<typeof readCreateMountOpening>>>>;
    replay?: Promise<Answer<Awaited<ReturnType<typeof readCreateReplayOpening>>>>;
    secretKey?: string; secrets?: Promise<Answer<Awaited<ReturnType<typeof readCreateSecretOpening>>>>;
    template: Promise<Answer<Awaited<ReturnType<typeof lookupTemplate>>>>;
    credit: Promise<Answer<GateBlockReason | null>> };
  const pending = new WeakMap<Request, Promise<Entry | undefined>>();
  function prefetch(req: Request, orgId: string, scopes: string[] = ['*'], apiKeyId?: string, principal?: AuthCtx): void {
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
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)
        || (!(typeof raw.name === 'string' && raw.name) && !unnamedExplicitOpening(raw, idemKey))
        || typeof raw.template !== 'string' || !raw.template.trim() || raw.image
        || isDefaultTemplateRequest(raw.template) || now() - start >= CREATE_OPENING_REUSE_MS || !admit(orgId)) return;
      const asked = now(), creditAsked = wall(), key = raw.template;
      const actorKey = idemKey ? apiKeyId! : null;
      const specs = idemKey && !key.startsWith('tpl_') ? mountedSpecs(raw, orgId, scopes) : undefined;
      return { orgId, key, asked, creditAsked, unnamed: raw.name === undefined, actorKey, idemKey,
        secretKey: principal?.orgId === orgId ? JSON.stringify(raw.secrets) : undefined,
        secrets: principal?.orgId === orgId ? answer(() => secrets(raw, principal)) : undefined,
        mountKey: specs ? mountIdentity(specs) : undefined,
        mounts: specs ? answer(() => mounts(orgId, specs)) : undefined,
        template: answer(() => (specs ? fresh : read)(key, { role: 'org', orgId, apiKeyId: null })),
        credit: answer(() => credit(orgId)),
        replay: idemKey ? answer(() => replay(orgId, actorKey!, idemKey)) : undefined };
    })().catch(() => undefined));
  }
  async function consume(req: Request, orgId: string, raw: { template?: string | null; name?: string | null; image?: unknown }, actorKey?: string) {
    const promise = pending.get(req);
    pending.delete(req);
    const entry = await promise;
    if (!entry || entry.orgId !== orgId || entry.key !== raw.template
      || (entry.unnamed ? raw.name !== undefined : !raw.name) || raw.image
      || entry.idemKey !== (req.headers.get('idempotency-key')?.trim() || null)
      || (entry.idemKey && entry.actorKey !== actorKey)
      || now() - entry.asked >= CREATE_OPENING_REUSE_MS) return;
    return { key: entry.key, creditAsked: entry.creditAsked,
      secrets: entry.secrets ? async (rawSecrets: unknown) => {
        if (entry.secretKey !== JSON.stringify(rawSecrets) || now() - entry.asked >= CREATE_OPENING_REUSE_MS) return;
        const result = await entry.secrets!;
        // An aged precheck is not reused across waits/builds. The binding
        // transaction always keeps its fresh locked resolution regardless.
        if (now() - entry.asked >= CREATE_OPENING_REUSE_MS) return;
        return unwrap(result);
      } : undefined,
      drainSecrets: () => entry.secrets?.then(() => undefined),
      mounts: entry.mounts ? async (specs: MountSpec[]) => {
        if (entry.mountKey !== mountIdentity(specs) || now() - entry.asked >= CREATE_OPENING_REUSE_MS) return;
        const result = await entry.mounts!;
        // Expired/failed speculation is not authoritative. Retry all original
        // reads together, never mix an aged routing snapshot with fresh caps.
        if (!result.ok || now() - entry.asked >= CREATE_OPENING_REUSE_MS) return;
        return result.value;
      } : undefined,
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
        if (now() - entry.asked >= CREATE_OPENING_REUSE_MS) return (entry.mounts ? fresh : read)(entry.key, { role: 'org', orgId, apiKeyId: null });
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
