// Daytona-compatible endpoint.
//
// Mounted (flag-gated) at the Daytona SDK's expected paths: control plane under
// `/sandbox`, toolbox under `/toolbox/{id}/...`. A user sets
//   DAYTONA_API_KEY=pt_live_…   DAYTONA_API_URL=https://api.<host>
// and the UNMODIFIED @daytona/sdk / daytona SDK runs against Platinum.
//
// P1: control-plane translation (create/get/list/delete/lifecycle/intervals/
// preview/resize). Toolbox (process/fs/git) lands in P2/P3.

import { Hono } from 'hono';
import { authenticateCompat } from '../core/auth';
import { CompatError } from '../core/sandboxService';
import * as svc from '../core/sandboxService';
import { toDaytonaSandbox, toNeutralCreate, toNetworkPolicy } from './adapters';
import type { AuthCtx } from '../core/types';
import { decodeCursor, encodeCursor, pageSize, paginationFingerprint } from '../core/pagination';
import { volumesEnabled } from '../../config';

type Vars = { auth: AuthCtx };

const RUNNER_DOMAIN = (process.env.PT_SBX_DOMAIN ?? '').toLowerCase().replace(/^\.+|\.+$/g, '');

function daytonaError(status: number, message: string, code: string) {
  return { statusCode: status, message, code };
}
function fail(c: any, e: unknown) {
  if (e instanceof CompatError) return c.json(daytonaError(e.status, e.message, e.code ?? 'error'), e.status as any);
  const msg = e instanceof Error ? e.message : String(e);
  return c.json(daytonaError(500, msg, 'internal'), 500);
}

export const daytonaCompatRoute = new Hono<{ Variables: Vars }>();

// The real SDK resolves an optional separate analytics service through
// GET /config before it decides where getMetrics() should go. Platinum serves
// telemetry on this same compatibility API, so the server-level route uses
// this projection to make the SDK fall back to /sandbox/:id/telemetry/metrics.
export const daytonaConfig = () => ({ analyticsApiUrl: null });

function toolboxBase(c: any): string {
  const u = new URL(c.req.url);
  // This URL is handed to the vendor SDK, which fetches it from OUTSIDE — so it
  // must be the public, client-reachable URL. Behind a TLS-terminating proxy
  // (Cloudflare) the origin receives plain http, so `u.protocol` is `http:` even
  // though the public scheme is https; handing the SDK an http:// toolbox URL
  // makes every process/fs call fail (origin refuses the http origin-pull).
  // Trust x-forwarded-proto for the scheme; the host is already the public host.
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() || u.protocol.replace(/:$/, '');
  const path = c.req.path.startsWith('/api/daytona/') ? '/api/daytona/toolbox' : '/toolbox';
  return `${proto}://${u.host}${path}`;
}

function mapped(c: any, sbx: any) {
  return toDaytonaSandbox(sbx, RUNNER_DOMAIN, toolboxBase(c), c.get('auth').orgId);
}

function listQuery(c: any, name: string): string[] {
  return (c.req.queries(name) ?? []).flatMap((value: string) => value.split(',')).filter(Boolean);
}

// The Daytona state vocabulary lives in adapters.ts and is only reachable
// through the Sandbox mapper. Borrowed rather than re-tabulated here: a second
// copy of the mapping drifts the first time a native state is added.
function daytonaStateOf(c: any, nativeState: unknown): string {
  return String(mapped(c, svc.rowToNeutral({ id: '', state: nativeState })).state ?? '');
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ── network policy request hygiene ─────────────────────────────────────────
// `managed`, `applied_at`, `ok` and `warning` are read-back-only projections of
// the native response; none is an accepted input, and `managed` in particular
// describes the domains and transform rules DERIVED from this sandbox's
// org-secret bindings, which the tenant may never author.
const NETWORK_READ_ONLY_KEYS = ['managed', 'applied_at', 'appliedAt', 'ok', 'warning'];
// The policy lists, in both the snake and camel spellings native accepts.
const NETWORK_POLICY_KEYS = ['allow_out', 'allowOut', 'deny_out', 'denyOut', 'rules'];

/**
 * The tenant-owned policy to REPLACE with, given whatever the client POSTed.
 *
 * A body carrying `owned` is an echoed read-back, and `owned` is the half the
 * TENANT authored. The response's TOP level is the policy in force, which also
 * contains the domains and transform rules derived from this sandbox's
 * org-secret bindings — replacing from there would freeze that derived half
 * into the tenant's own policy (it would then outlive the binding), and the
 * placeholder header values it carries are refused on input anyway. So `owned`
 * wins whenever it is present; that is precisely what native emits it for.
 *
 * Non-objects (a bare array, string, number) are forwarded UNCHANGED so native
 * answers its own 400 rather than being coerced into `{}`, which under REPLACE
 * semantics would silently mean "clear every restriction".
 */
function toTenantPolicyBody(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const body = raw as Record<string, unknown>;
  const owned = body.owned;
  const source = owned && typeof owned === 'object' && !Array.isArray(owned)
    ? owned as Record<string, unknown>
    : body;
  const out: Record<string, unknown> = { ...source };
  for (const k of [...NETWORK_READ_ONLY_KEYS, 'owned']) delete out[k];
  if (out.network && typeof out.network === 'object' && !Array.isArray(out.network)) {
    const nested: Record<string, unknown> = { ...(out.network as Record<string, unknown>) };
    for (const k of [...NETWORK_READ_ONLY_KEYS, 'owned']) delete nested[k];
    out.network = nested;
  }
  // Native decides "wrapped vs bare" by looking for `network` or
  // `allow_internet_access`. A body carrying the flag AND top-level
  // allow_out/deny_out/rules — exactly the shape both the read-back and its
  // `owned` block have — reads as wrapped, so the lists are then looked for
  // under `network`, found missing, and replaced with nothing. Re-wrap them
  // explicitly so a read-modify-write round trip replaces what was sent.
  const hasFlag = 'allow_internet_access' in out || 'allowInternetAccess' in out;
  if (hasFlag && !('network' in out) && NETWORK_POLICY_KEYS.some((k) => k in out)) {
    const network: Record<string, unknown> = {};
    for (const k of NETWORK_POLICY_KEYS) if (k in out) { network[k] = out[k]; delete out[k]; }
    out.network = network;
  }
  return out;
}

// ── create-time egress + volume inputs ─────────────────────────────────────
const csvList = (v: unknown): string[] =>
  typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean)
    : Array.isArray(v) ? v.map((s) => String(s).trim()).filter(Boolean)
    : [];

/**
 * networkBlockAll / networkAllowList / domainAllowList → the native egress
 * policy, or null when the caller asked for no restriction.
 *
 * All three are RESTRICTIONS, so any of them means default-deny with only the
 * listed CIDRs and domains allowed out (`allow_out` beats `deny_out` natively,
 * and native routes each entry to the CIDR or the domain list by parsing it).
 * `networkBlockAll` is absolute and drops the allow-lists on the floor rather
 * than quietly widening itself. Erring toward the closed policy is deliberate:
 * the one outcome this must never produce is "asked for locked-down, got open".
 */
function toCreateEgress(body: any): { allow_out: string[] } | null {
  const blockAll = body?.networkBlockAll === true || body?.networkBlockAll === 'true';
  const allowOut = blockAll ? [] : [...csvList(body?.networkAllowList), ...csvList(body?.domainAllowList)];
  if (!blockAll && !allowOut.length) return null;
  return { allow_out: allowOut };
}

/** Vendor volume attachments → the native `volume_ids` list. */
// A volume mount carries three fields and only the id survives the mapping, so
// the other two have to be checked rather than dropped.
//
// `subpath` is the isolation boundary: it says "mount ONLY this subtree". There
// is no native equivalent — a volume is a whole sparse file, attached whole — so
// honoring the id alone mounts everything the volume holds. On a volume shared
// between tenants that is a data exposure, delivered as a 200.
//
// `mountPath` is where the guest expects to find it. Natively that is a property
// of the VOLUME (volumes.mount_path, fixed when the volume is created), not of
// this attachment, so a per-sandbox value can only be honored when it happens to
// agree. When it disagrees the sandbox boots with the volume somewhere else and
// the caller's writes land on ephemeral overlay that vanishes on stop.
//
// Both are refused rather than ignored. The client's VolumeMount type requires
// mountPath, so the agreeing case has to keep working — hence the lookup instead
// of a blanket rejection.
async function assertVolumeMountsHonorable(auth: AuthCtx, volumes: unknown): Promise<void> {
  if (!Array.isArray(volumes)) return;
  for (const v of volumes) {
    if (!v || typeof v !== 'object') continue;
    const e = v as Record<string, unknown>;
    const id = (e.volumeId ?? e.volume_id ?? e.id) as string | undefined;

    // Three spellings: the TS client sends `subpath`, the generated Python DTO
    // snake-cases it, and hand-written bodies use camelCase. Missing one would
    // silently reopen the hole this check exists to close.
    const subpath = (e.subpath ?? e.sub_path ?? e.subPath) as string | undefined;
    if (typeof subpath === 'string' && subpath.length > 0) {
      throw new CompatError(
        501,
        `volume ${id ?? '?'}: subpath mounts are not supported — a volume is attached whole, so ` +
        `mounting only "${subpath}" cannot be enforced. Use a separate volume for the isolated data.`,
        'not_implemented',
      );
    }

    const mountPath = (e.mountPath ?? e.mount_path) as string | undefined;
    if (typeof mountPath !== 'string' || !mountPath.length || !id) continue;
    // Queried against the volumes table, org-scoped. NOT through
    // internalRequest: that dispatcher mounts only sandboxesRoute, so a
    // `/v1/volumes/...` path never matches, always 404s, and a guard written on
    // top of it passes every mismatch it was built to catch.
    const actual = await svc.volumeMountPath(auth, id);
    // Invisible volume (wrong org, deleted, nonexistent) — the create fails the
    // attach with its own error, which is the better place to report it.
    if (actual == null) continue;
    if (actual !== mountPath) {
      throw new CompatError(
        501,
        `volume ${id}: mountPath "${mountPath}" cannot be honored — this volume is mounted at ` +
        `"${actual}", fixed when it was created. Create the volume with the mount path you need.`,
        'not_implemented',
      );
    }
  }
}

function toCreateVolumeIds(volumes: unknown): string[] {
  if (!Array.isArray(volumes)) return [];
  return volumes
    .map((v: any) => (typeof v === 'string' ? v : v?.volumeId ?? v?.volume_id ?? v?.id))
    .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
}

daytonaCompatRoute.use('*', async (c, next) => {
  const auth = await authenticateCompat(c.req.raw, 'daytona');
  if (!auth) return c.json(daytonaError(401, 'Invalid or missing API key', 'unauthorized'), 401);
  c.set('auth', auth);
  await next();
});

// ── control plane (mounted at /sandbox) ────────────────────────────────────
// The route is mounted at BOTH /sandbox and /toolbox; Daytona's control paths
// are `/sandbox`, `/sandbox/:id`, and toolbox paths are `/toolbox/:id/...`.
// Because Hono strips the mount prefix, handlers below see the tail path.

// create
daytonaCompatRoute.post('/', async (c) => {
  try {
    const auth = c.get('auth');
    const body = await c.req.json().catch(() => ({}));
    // Inline image builds are the one create input with no native equivalent:
    // there is no path here that turns a Dockerfile in the request into a
    // template. Volumes and egress policy DO have one and are forwarded.
    if (body.buildInfo) {
      throw new CompatError(501, 'inline image builds (buildInfo) are not supported by this compatibility endpoint', 'not_implemented');
    }
    // Volumes are supported, but the namespace is feature-gated: with the flag
    // off /v1/volumes 404s, so the ids in this body cannot have been minted and
    // the attach would fail on a dangling reference. Say why, up front.
    if (body.volumes?.length && !volumesEnabled(auth.orgId, auth.role === 'admin')) {
      throw new CompatError(501, 'persistent volumes are not enabled for this organization', 'not_implemented');
    }
    await assertVolumeMountsHonorable(auth, body.volumes);
    const spec = toNeutralCreate(body);
    // The egress and volume inputs stopped being rejected above, so they must
    // actually REACH the create — accepting "block all network" and then
    // booting an unrestricted VM is strictly worse than the 501 was. Folded in
    // only when the mapper has not already carried them, so this turns into a
    // no-op the moment toNeutralCreate grows the fields.
    if (spec.network === undefined && spec.allowInternetAccess === undefined) {
      const egress = toCreateEgress(body);
      if (egress) { spec.allowInternetAccess = false; spec.network = egress; }
    }
    if (!spec.volumeIds?.length) {
      const volumeIds = toCreateVolumeIds(body.volumes);
      if (volumeIds.length) spec.volumeIds = volumeIds;
    }
    const sbx = await svc.createSandbox(auth, spec);
    return c.json(mapped(c, sbx), 200);
  } catch (e) { return fail(c, e); }
});

// list
daytonaCompatRoute.get('/', async (c) => {
  try {
    const filters = {
      id: c.req.query('id') ?? '', name: c.req.query('name') ?? '', labels: c.req.query('labels') ?? '',
      states: listQuery(c, 'states'), snapshots: listQuery(c, 'snapshots'), targets: listQuery(c, 'regionIds'),
      minCpu: c.req.query('minCpu') ?? '', maxCpu: c.req.query('maxCpu') ?? '',
      minMemory: c.req.query('minMemoryGiB') ?? '', maxMemory: c.req.query('maxMemoryGiB') ?? '',
      minDisk: c.req.query('minDiskGiB') ?? '', maxDisk: c.req.query('maxDiskGiB') ?? '',
      createdAfter: c.req.query('createdAtAfter') ?? '', createdBefore: c.req.query('createdAtBefore') ?? '',
      sort: c.req.query('sort') ?? 'createdAt', order: c.req.query('order') ?? 'desc',
    };
    const fingerprint = paginationFingerprint(filters);
    const offset = decodeCursor(c.req.query('cursor'), fingerprint);
    const limit = pageSize(c.req.query('limit'), 20, 100);

    // Daytona state vocabulary → native. `started` is Daytona's word for a
    // running box; everything else forwards verbatim. Dedupe so a client asking
    // for both `started` and `running` collapses to one native state.
    const nativeStates = [...new Set(filters.states.map((s) => (s === 'started' ? 'running' : s)))];
    // Forward a single native state to the DB so it narrows before we adapt. When
    // ≥2 distinct native states are requested we cannot express that as one
    // `?state=` filter, so we fetch-all and filter in memory.
    const forwardState = nativeStates.length === 1 ? nativeStates[0] : undefined;

    // FAST PATH: no Daytona-only filter, the default createdAt-desc order, and at
    // most one native state → a single paginated DB page (offset/limit/state all
    // pushed down). No fetch-all, no in-memory sort/slice.
    const daytonaOnlyFilter = !!(
      filters.id || filters.name || filters.labels ||
      filters.snapshots.length || filters.targets.length ||
      filters.minCpu || filters.maxCpu || filters.minMemory || filters.maxMemory ||
      filters.minDisk || filters.maxDisk || filters.createdAfter || filters.createdBefore
    );
    if (!daytonaOnlyFilter && filters.sort === 'createdAt' && filters.order === 'desc' && nativeStates.length <= 1) {
      const page = await svc.listSandboxesPage(c.get('auth'), { state: forwardState, limit, offset });
      const items = page.rows.map((s) => mapped(c, s));
      const nextCursor = page.hasMore ? encodeCursor({ offset: offset + items.length, fingerprint }) : null;
      return c.json({ items, nextCursor, total: page.total });
    }

    // SLOW PATH: fetch-all-then-filter, but narrow at the DB when a single native
    // state is resolvable so the in-memory pass starts from a smaller set.
    let rows = await svc.listSandboxes(c.get('auth'), forwardState ? { state: forwardState } : undefined);
    let labels: Record<string, string> = {};
    if (filters.labels) try { labels = JSON.parse(filters.labels); } catch { throw new CompatError(400, 'labels must be valid JSON', 'invalid_request'); }
    const n = (v: string) => v === '' ? undefined : Number(v);
    rows = rows.filter((s) =>
      (!filters.id || s.id === filters.id || s.fullId === filters.id) &&
      (!filters.name || s.name === filters.name) &&
      Object.entries(labels).every(([k, v]) => s.metadata[k] === v) &&
      (!filters.states.length || filters.states.includes(s.state) || (s.state === 'running' && filters.states.includes('started'))) &&
      (!filters.snapshots.length || (!!s.template && filters.snapshots.includes(s.template))) &&
      (!filters.targets.length || (!!s.region && filters.targets.includes(s.region))) &&
      (n(filters.minCpu) == null || (s.cpu ?? 0) >= n(filters.minCpu)!) &&
      (n(filters.maxCpu) == null || (s.cpu ?? 0) <= n(filters.maxCpu)!) &&
      (n(filters.minMemory) == null || (s.ramMb ?? 0) / 1024 >= n(filters.minMemory)!) &&
      (n(filters.maxMemory) == null || (s.ramMb ?? 0) / 1024 <= n(filters.maxMemory)!) &&
      (n(filters.minDisk) == null || (s.diskGb ?? 0) >= n(filters.minDisk)!) &&
      (n(filters.maxDisk) == null || (s.diskGb ?? 0) <= n(filters.maxDisk)!) &&
      (!filters.createdAfter || Date.parse(s.createdAt ?? '') > Date.parse(filters.createdAfter)) &&
      (!filters.createdBefore || Date.parse(s.createdAt ?? '') < Date.parse(filters.createdBefore))
    );
    const dir = filters.order === 'asc' ? 1 : -1;
    const sortable = (s: typeof rows[number]): string | number | null => {
      switch (filters.sort) {
        case 'name': return s.name;
        case 'cpu': return s.cpu;
        case 'memory': return s.ramMb;
        case 'disk': return s.diskGb;
        case 'updatedAt': return s.updatedAt;
        default: return s.createdAt;
      }
    };
    rows.sort((a, b) => {
      const av = sortable(a), bv = sortable(b);
      const compared = typeof av === 'number' && typeof bv === 'number'
        ? av - bv
        : String(av ?? '').localeCompare(String(bv ?? ''));
      return dir * compared || a.id.localeCompare(b.id);
    });
    const items = rows.slice(offset, offset + limit);
    const nextCursor = offset + items.length < rows.length ? encodeCursor({ offset: offset + items.length, fingerprint }) : null;
    return c.json({ items: items.map((s) => mapped(c, s)), nextCursor, total: rows.length });
  } catch (e) { return fail(c, e); }
});

// get
daytonaCompatRoute.get('/:id', async (c) => {
  try {
    const sbx = await svc.getSandbox(c.get('auth'), c.req.param('id'));
    return c.json(mapped(c, sbx));
  } catch (e) { return fail(c, e); }
});

// delete — the SDK deserializes the 200 body as a Sandbox, so return the
// (now-destroyed) sandbox rather than an empty body.
daytonaCompatRoute.delete('/:id', async (c) => {
  try {
    const sbx = await svc.getSandbox(c.get('auth'), c.req.param('id'));
    await svc.deleteSandbox(c.get('auth'), c.req.param('id'));
    return c.json(mapped(c, { ...sbx, state: 'deleted' }));
  } catch (e) { return fail(c, e); }
});

// lifecycle: start / stop
daytonaCompatRoute.post('/:id/start', async (c) => {
  try { return c.json(mapped(c, await svc.startSandbox(c.get('auth'), c.req.param('id')))); }
  catch (e) { return fail(c, e); }
});
daytonaCompatRoute.post('/:id/stop', async (c) => {
  try { return c.json(mapped(c, await svc.stopSandbox(c.get('auth'), c.req.param('id')))); }
  catch (e) { return fail(c, e); }
});
daytonaCompatRoute.post('/:id/pause', async (c) => {
  try { return c.json(mapped(c, await svc.pauseSandbox(c.get('auth'), c.req.param('id')))); }
  catch (e) { return fail(c, e); }
});

// resize
daytonaCompatRoute.post('/:id/resize', async (c) => {
  try {
    const b = await c.req.json().catch(() => ({}));
    const sbx = await svc.resizeSandbox(c.get('auth'), c.req.param('id'), { cpu: b?.cpu, ramMb: typeof b?.memory === 'number' ? b.memory * 1024 : undefined, diskGb: b?.disk });
    return c.json(mapped(c, sbx));
  } catch (e) { return fail(c, e); }
});

daytonaCompatRoute.get('/:id/toolbox-proxy-url', async (c) => {
  try {
    await svc.getSandbox(c.get('auth'), c.req.param('id'));
    return c.json({ url: toolboxBase(c) });
  } catch (e) { return fail(c, e); }
});

// interval setters: /:id/autostop/:interval, /:id/autoarchive/:interval, /:id/autodelete/:interval
// The SDK deserializes each interval-setter's 200 body as a Sandbox, so return
// the updated sandbox rather than an empty body.
daytonaCompatRoute.post('/:id/autostop/:interval', async (c) => {
  try {
    const sbx = await svc.setLifecycleTimers(c.get('auth'), c.req.param('id'), { autoStopMinutes: parseInt(c.req.param('interval')) || 0 });
    return c.json(mapped(c, sbx));
  } catch (e) { return fail(c, e); }
});
daytonaCompatRoute.post('/:id/autoarchive/:interval', async (c) => {
  try {
    const min = parseInt(c.req.param('interval')) || 0;
    const sbx = await svc.setLifecycleTimers(c.get('auth'), c.req.param('id'), { autoArchiveDays: min <= 0 ? 0 : Math.max(1, Math.ceil(min / 1440)) });
    return c.json(mapped(c, sbx));
  } catch (e) { return fail(c, e); }
});
daytonaCompatRoute.post('/:id/autodelete/:interval', async (c) => {
  try {
    const min = parseInt(c.req.param('interval'));
    const sbx = await svc.setLifecycleTimers(c.get('auth'), c.req.param('id'), { autoDeleteDays: min < 0 ? 0 : Math.max(1, Math.ceil(min / 1440)) });
    return c.json(mapped(c, sbx));
  } catch (e) { return fail(c, e); }
});

// preview link: GET /:id/ports/:port/preview-url → { url, token, legacyProxyUrl }
daytonaCompatRoute.get('/:id/ports/:port/preview-url', async (c) => {
  try {
    const port = parseInt(c.req.param('port'));
    const ex = await svc.exposePort(c.get('auth'), c.req.param('id'), port, { public: false });
    return c.json({ sandboxId: c.req.param('id'), url: ex.url, token: ex.token ?? '', legacyProxyUrl: ex.url });
  } catch (e) { return fail(c, e); }
});

// fork — snapshot the running sandbox, boot a clone from that snapshot.
// The SDK deserializes the body as a Sandbox, so answer with the NEW sandbox
// rather than native's `{id, forked_from, snapshot_id, …}` receipt (whose keys
// miss every field the Sandbox model requires). 200 rather than native's 201,
// matching every other Sandbox-returning route on this surface.
daytonaCompatRoute.post('/:id/fork', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const auth = c.get('auth');
    const sandbox = await svc.forkSandbox(auth, c.req.param('id'));
    let out = sandbox;
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (name) {
      // The fork already exists by now, so a rejected NAME must not fail the
      // call: that would strand a running, billed sandbox whose id the caller
      // never learns. Narrowed to the two answers native gives for a bad name
      // (400 invalid_name, 409 name_taken) — a 402/403/410 is about the caller,
      // not the name, and has to propagate rather than be reported as success.
      try { out = await svc.renameSandbox(auth, sandbox.id, name); }
      catch (e) {
        if (!(e instanceof CompatError) || (e.status !== 400 && e.status !== 409)) throw e;
      }
    }
    return c.json(mapped(c, out));
  } catch (e) { return fail(c, e); }
});

// archive — freeze a STOPPED sandbox to cold storage. Native's 409 ("sandbox
// must be stopped to archive") is surfaced as-is, NOT masked by an implicit
// stop: archiving a live workload out from under the caller is not a fixup.
// Distinct from POST /:id/autoarchive/:interval above, which only sets a timer.
daytonaCompatRoute.post('/:id/archive', async (c) => {
  try { return c.json(mapped(c, await svc.archiveSandbox(c.get('auth'), c.req.param('id')))); }
  catch (e) { return fail(c, e); }
});

// network policy — reflected exactly as native reports it, including the
// `managed` block of transform rules derived from this sandbox's org-secret
// bindings. Those are genuinely in force on the datapath, so a read that hid
// them would describe a policy the sandbox is not running.
daytonaCompatRoute.get('/:id/network-settings', async (c) => {
  try { return c.json(await svc.getNetwork(c.get('auth'), c.req.param('id')) as any); }
  catch (e) { return fail(c, e); }
});

// REPLACE semantics, not merge: the body is the complete new policy and an
// empty body clears every rule — the same contract as the native surface,
// because "lock this down" must not depend on what was there before. Scoped to
// the tenant-owned fields; see toTenantPolicyBody for the `managed` half.
// The client sends the vendor's three flat egress fields, NOT a native policy
// object, and reads a full Sandbox off the response (processSandboxDto). Both
// halves matter: the native normalizer recognises none of those keys, so
// forwarding them verbatim yielded "nothing to apply" and the native handler's
// `?? policyFromLegacy('allow', [])` fallback then replaced the policy with an
// unrestricted one — a lockdown request opened the box and answered 200.
const VENDOR_NETWORK_KEYS = ['networkBlockAll', 'networkAllowList', 'domainAllowList'];

daytonaCompatRoute.post('/:id/network-settings', async (c) => {
  try {
    const raw = await c.req.json().catch(() => ({}));
    const isVendorShape = raw && typeof raw === 'object' && !Array.isArray(raw)
      && VENDOR_NETWORK_KEYS.some((k) => k in (raw as Record<string, unknown>));
    // A native-shaped body still round-trips through toTenantPolicyBody so a
    // read-modify-write of GET /network-settings keeps working.
    const body = isVendorShape ? { network: toNetworkPolicy(raw) ?? {} } : toTenantPolicyBody(raw);
    await svc.updateNetwork(c.get('auth'), c.req.param('id'), body);
    return c.json(mapped(c, await svc.getSandbox(c.get('auth'), c.req.param('id'))));
  } catch (e) { return fail(c, e); }
});

// telemetry — MetricsResponse { series: [{ metricName, dataPoints }] }. The
// client pivots this by metric NAME (SANDBOX_METRIC_FIELD_BY_NAME) and any other
// shape pivots to nothing: `(series ?? []).flatMap(...)` on a flat object yields
// [], so getMetrics() answered with an empty array and no error. These seven
// names are the only ones it recognises; anything else is dropped silently.
const METRIC_CPU_PCT = 'daytona.sandbox.cpu.utilization';
const METRIC_CPU_LIMIT = 'daytona.sandbox.cpu.limit';
const METRIC_MEM_USED = 'daytona.sandbox.memory.usage';
const METRIC_MEM_LIMIT = 'daytona.sandbox.memory.limit';
const METRIC_DISK_USED = 'daytona.sandbox.filesystem.usage';
const METRIC_DISK_TOTAL = 'daytona.sandbox.filesystem.total';

// One sample, not a range. Native metrics are point-in-time (the passive
// heartbeat), so a start/end window cannot be honoured — the series carries the
// single current reading rather than interpolating a history that was never
// recorded. A metric whose value is not yet known is OMITTED, not zero-filled:
// the client's `?? 0` would otherwise render an idle-looking box during the
// ~30 s before the first heartbeat.
daytonaCompatRoute.get('/:id/telemetry/metrics', async (c) => {
  try {
    const m: any = await svc.getMetrics(c.get('auth'), c.req.param('id'));
    const bytes = (mb: number | null) => (mb == null ? null : Math.round(mb * 1024 * 1024));
    const memTotalMb = num(m?.mem_total_mb), memUsedMb = num(m?.mem_used_mb);
    const diskUsedMb = num(m?.disk_used_mb), diskTotalGb = num(m?.disk_total_gb);
    const timestamp = typeof m?.ts === 'string' ? m.ts : new Date().toISOString();

    const readings: Array<[string, number | null]> = [
      [METRIC_CPU_LIMIT, num(m?.cpu_count)],
      [METRIC_CPU_PCT, num(m?.cpu_pct)],
      [METRIC_MEM_LIMIT, bytes(memTotalMb)],
      [METRIC_MEM_USED, bytes(memUsedMb)],
      [METRIC_DISK_TOTAL, bytes(diskTotalGb == null ? null : diskTotalGb * 1024)],
      [METRIC_DISK_USED, bytes(diskUsedMb)],
      // No memory.cache series: nothing in this stack reports a guest page-cache
      // figure, and a fabricated one would read as a real measurement.
    ];
    return c.json({
      series: readings
        .filter(([, v]) => v != null)
        .map(([metricName, value]) => ({ metricName, dataPoints: [{ timestamp, value }] })),
    });
  } catch (e) { return fail(c, e); }
});

// Toolbox (process/fs/git) + anything else — implemented in later phases.
daytonaCompatRoute.all('*', (c) =>
  c.json(daytonaError(501, `Daytona-compat: ${c.req.method} ${c.req.path} not implemented yet`, 'not_implemented'), 501),
);
