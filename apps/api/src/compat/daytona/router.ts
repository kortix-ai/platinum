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
import { toDaytonaSandbox, toNeutralCreate } from './adapters';
import type { AuthCtx } from '../core/types';
import { decodeCursor, encodeCursor, pageSize, paginationFingerprint } from '../core/pagination';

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
    const body = await c.req.json().catch(() => ({}));
    if (body.buildInfo || body.volumes?.length || body.networkBlockAll || body.networkAllowList || body.domainAllowList) {
      throw new CompatError(501, 'image builds, volumes, and custom network policy are not supported by this compatibility endpoint', 'not_implemented');
    }
    const sbx = await svc.createSandbox(c.get('auth'), toNeutralCreate(body));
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

// Toolbox (process/fs/git) + anything else — implemented in later phases.
daytonaCompatRoute.all('*', (c) =>
  c.json(daytonaError(501, `Daytona-compat: ${c.req.method} ${c.req.path} not implemented yet`, 'not_implemented'), 501),
);
