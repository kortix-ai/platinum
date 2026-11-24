// The runner cache: GitHub's actions/cache v2 service (Twirp CacheService plus
// the Azure-blob-shaped upload/download it hands out), with GitHub's scoping,
// immutable keys and first-writer-wins uploads, for the runner VMs on this
// host. Runs next to them and listens on the sandbox bridge.
//
// A runner VM's results URL points here (http://10.42.0.1:7470/). Cache calls
// are served from this host's disk; every other results call (artifacts, step
// summaries) is passed to GitHub's results service unchanged, so the one URL
// serves both.
//
// Every Twirp answer is HTTP 200. Anything that goes wrong (auth, scope,
// capacity, rate, a bug) is `{ok:false}`: a cache miss or a skipped save,
// never a toolkit retry storm and never a failed job.
import type { Server } from 'bun';
import { statfs } from 'node:fs/promises';
import {
  decodeRequest, encodingOf, isMethod, notOk, twirpResponse, TWIRP_PREFIX,
  type CreateReq, type Encoding, type FinalizeReq, type GetReq, type Method, type Res,
} from './twirp.ts';
import { signBlobUrl, verifyBlobSig, type UrlHolder } from './hmac.ts';
import { tokenFrom, type BindingResolver, type Claims, type TokenVerifier, type VmBinding } from './auth.ts';
import { decideWrite, lookupPlan, readScopes, writeScope } from './scope.ts';
import { parseBlockList, Store, StoreError, type StoreOptions, type Tenant } from './store.ts';

export const RESULTS_UPSTREAM = 'https://results-receiver.actions.githubusercontent.com';

export type RunnerCacheConfig = {
  store: Store | StoreOptions;
  /** HMAC key for signed blob URLs. */
  urlKey: string;
  verifier: TokenVerifier;
  bindings: BindingResolver;
  /**
   * The caller's address on the sandbox bridge. Default: the TCP peer. Tests
   * stand several VMs up behind one loopback address with their own.
   */
  clientAddress?: (req: Request, server: Server<unknown>) => string | null;
  /** Deny tokens that carry no repository_id claim (default true). */
  requireRepoClaim?: boolean;
  /** Where non-cache results calls go (default GitHub's results service). Empty: refused. */
  resultsUpstream?: string;
  repoBudgetBytes?: number;   // default 25 GB
  prShare?: number;           // default 0.3
  idleMs?: number;            // default 7 days
  /** Cap on every entry this host holds (global LRU, PR first). */
  maxTotalBytes?: number;
  /** Saves stop while the filesystem under the store has less than this free. Unset: no floor. */
  minFreeBytes?: number;
  createsPerMin?: number;     // default 200 per repository
  getsPerMin?: number;        // default 1500 per repository
  bindingWaitMs?: number;     // default 3 s
  downloadUrlTtlS?: number;   // default 30 min
  /** Request bodies buffered at once, every caller together (default BUFFERED_MAX). */
  bufferedMaxBytes?: number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
};

type Ctx = { claims: Claims; binding: VmBinding; tenant: Tenant; holder: UrlHolder };

const KEY_MAX = 512;
// Results calls are small Twirp JSON; artifact and log bytes go to signed
// storage URLs, never through here.
export const PASSTHROUGH_MAX = 16 * 1024 * 1024;
/** A CacheService request is a key, up to ten restore keys and a version. */
export const TWIRP_MAX = 64 * 1024;
/**
 * Bytes of request bodies held in memory at once, every caller together. The
 * listener takes bodies up to 1 GiB (main.ts, for blob uploads, which stream
 * to disk); the Twirp and results bodies are buffered, so each is capped and
 * all of them together are too: parallel requests from a guest cannot add up
 * to the service's memory limit.
 */
export const BUFFERED_MAX = 256 * 1024 * 1024;

/** Why a body was not read whole: over its own cap, or over what all buffered bodies may hold. */
type Unread = 'too_large' | 'busy';
class BodyBudget {
  held = 0;
  constructor(private max: number) {}
  /**
   * The body, read only up to `cap`: refused by its Content-Length before a
   * byte is read, and a body without one (chunked) is cut off at the cap.
   * `release` gives its bytes back to the budget.
   */
  async read(req: Request, cap: number): Promise<{ body: Uint8Array; release: () => void } | Unread> {
    const declared = req.headers.get('content-length');
    if (declared !== null && Number(declared) > cap) { await cancel(req); return 'too_large'; }
    const parts: Uint8Array[] = [];
    let n = 0;
    const release = () => { this.held -= n; n = 0; };
    const reader = req.body?.getReader();
    try {
      for (;;) {
        if (!reader) break;
        const { done, value } = await reader.read();
        if (done) break;
        if (n + value.byteLength > cap || this.held + value.byteLength > this.max) {
          const why: Unread = n + value.byteLength > cap ? 'too_large' : 'busy';
          release();
          await reader.cancel().catch(() => {});
          return why;
        }
        n += value.byteLength;
        this.held += value.byteLength;
        parts.push(value);
      }
    } catch (e) { release(); throw e; }
    const body = new Uint8Array(n);
    let at = 0;
    for (const p of parts) { body.set(p, at); at += p.byteLength; }
    return { body, release };
  }
}

async function cancel(req: Request) { try { await req.body?.cancel(); } catch { /* gone */ } }
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'host', 'content-length']);

class RateLimiter {
  private w = new Map<string, { start: number; n: number }>();
  hit(k: string, limit: number, now = Date.now()): boolean {
    const cur = this.w.get(k);
    if (!cur || now - cur.start >= 60_000) {
      this.w.set(k, { start: now, n: 1 });
      if (this.w.size > 50_000) this.w.delete(this.w.keys().next().value!);
      return true;
    }
    cur.n++;
    return cur.n <= limit;
  }
}

export class Metrics {
  c = new Map<string, number>();
  inc(name: string, by = 1) { this.c.set(name, (this.c.get(name) ?? 0) + by); }
  get(name: string) { return this.c.get(name) ?? 0; }
  text() {
    return [...this.c].sort().map(([k, v]) => `runner_cache_${k} ${v}`).join('\n') + '\n';
  }
}

/** `::ffff:10.42.0.7` → `10.42.0.7`. */
export const normalizeIp = (ip: string) => ip.replace(/^::ffff:/i, '');

export function createRunnerCache(cfg: RunnerCacheConfig) {
  const log = cfg.log ?? (() => {});
  const store = cfg.store instanceof Store ? cfg.store : new Store({ log, ...cfg.store });
  const metrics = new Metrics();
  const rate = new RateLimiter();
  const buffered = new BodyBudget(cfg.bufferedMaxBytes ?? BUFFERED_MAX);
  const o = {
    repoBudgetBytes: cfg.repoBudgetBytes ?? 25e9,
    prShare: cfg.prShare ?? 0.3,
    idleMs: cfg.idleMs ?? 7 * 24 * 3600_000,
    maxTotalBytes: cfg.maxTotalBytes,
    createsPerMin: cfg.createsPerMin ?? 200,
    getsPerMin: cfg.getsPerMin ?? 1500,
    bindingWaitMs: cfg.bindingWaitMs ?? 3000,
    downloadUrlTtlS: cfg.downloadUrlTtlS ?? 1800,
    requireRepoClaim: cfg.requireRepoClaim ?? true,
    upstream: (cfg.resultsUpstream ?? RESULTS_UPSTREAM).replace(/\/+$/, ''),
  };
  const addressOf = cfg.clientAddress ?? ((req: Request, server: Server<unknown>) => server.requestIP(req)?.address ?? null);
  const tenantKey = (t: Tenant) => `${t.orgId}:${t.repoId}`;

  // Free space under the store, read at most once a second.
  let disk = { at: 0, low: false };
  async function diskLow(): Promise<boolean> {
    if (!cfg.minFreeBytes) return false;
    const now = Date.now();
    if (now - disk.at >= 1000) {
      try {
        const f = await statfs(store.dir);
        disk = { at: now, low: f.bavail * f.bsize < cfg.minFreeBytes };
      } catch (e) {
        log('statfs failed', { err: String(e) });
        disk = { at: now, low: true };   // unknown: stop writing rather than fill the host
      }
      if (disk.low) metrics.inc('disk_low_total');
    }
    return disk.low;
  }

  /** The VM at the caller's address, or why there is none. */
  async function vmOf(req: Request, server: Server<unknown>): Promise<VmBinding | string> {
    const ip = addressOf(req, server);
    if (!ip) return 'no client address';
    const b = await cfg.bindings.resolve(normalizeIp(ip));
    return b ?? 'not a runner vm';
  }

  async function authenticate(req: Request, server: Server<unknown>): Promise<Ctx | string> {
    const jwt = tokenFrom(req);
    if (!jwt) return 'no runtime token';
    const claims = await cfg.verifier.verify(jwt);
    if (!claims) return 'runtime token rejected';
    const binding = await vmOf(req, server);
    if (typeof binding === 'string') return binding;
    if (claims.repositoryId === null ? o.requireRepoClaim : claims.repositoryId !== binding.repoId) return 'token repository does not match the vm';
    if (claims.ownerId !== null && claims.ownerId !== binding.ownerId) return 'token owner does not match the vm';
    const tenant = { orgId: binding.orgId, repoId: binding.repoId };
    return { claims, binding, tenant, holder: { ...tenant, sandboxId: binding.sandboxId } };
  }

  const validKey = (k: string) => k.length > 0 && k.length <= KEY_MAX && !k.includes(',');

  function baseUrl(req: Request): string {
    // The address the VM dialled: blob URLs go back to the same listener.
    return new URL(req.url).origin;
  }

  async function create(req: Request, server: Server<unknown>, ctx: Ctx, r: CreateReq): Promise<Res['CreateCacheEntry']> {
    if (!validKey(r.key) || !r.version || r.version.length > KEY_MAX) return notOk('CreateCacheEntry', 'invalid key or version');
    if (!rate.hit(`c:${tenantKey(ctx.tenant)}`, o.createsPerMin)) { metrics.inc('rate_limited_total'); return notOk('CreateCacheEntry', 'cache rate limit reached; skipping save'); }
    if (await diskLow()) return notOk('CreateCacheEntry', 'cache disk low; skipping save');
    let binding = ctx.binding;
    const decide = (b: VmBinding) => decideWrite(ctx.claims.ac, { event: b.event, headRepoId: b.headRepoId, repoId: ctx.tenant.repoId }, b.enriched);
    let d = decide(binding);
    // Fail closed, but give the webhook a moment to land.
    const deadline = Date.now() + o.bindingWaitMs;
    while (!d.allow && d.pending && Date.now() < deadline) {
      await Bun.sleep(Math.min(250, Math.max(0, deadline - Date.now())));
      const ip = addressOf(req, server);
      const fresh = ip ? await cfg.bindings.resolve(normalizeIp(ip), { fresh: true }) : null;
      // Only the same VM, job and tenant: an answer about anything else is not this caller's.
      if (fresh && fresh.sandboxId === binding.sandboxId && fresh.orgId === binding.orgId && fresh.repoId === binding.repoId) binding = fresh;
      d = decide(binding);
    }
    if (!d.allow) {
      metrics.inc('write_denied_total');
      await store.count(ctx.tenant, 'write_denied', 1);
      log('write denied', { org: ctx.tenant.orgId, repo: ctx.tenant.repoId, key: r.key, why: d.message });
      return notOk('CreateCacheEntry', d.message);
    }
    const e = await store.create({
      ...ctx.tenant, ownerId: binding.ownerId, scope: d.scope, key: r.key, version: r.version, leaseOwner: binding.sandboxId,
      trusted: d.trusted,
      prov: { runId: binding.runId == null ? null : String(binding.runId), jobId: binding.jobId == null ? null : String(binding.jobId), event: binding.event, sha: binding.sha, headRepoId: binding.headRepoId },
    });
    if (!e) { metrics.inc('create_conflict_total'); return notOk('CreateCacheEntry', 'another job may be creating this cache'); }
    metrics.inc('create_total');
    const url = signBlobUrl(cfg.urlKey, baseUrl(req), 'u', e.upload_id!, ctx.holder, Math.floor(e.lease_exp! / 1000));
    return { ok: true, signedUploadUrl: url, message: '' };
  }

  async function finalize(ctx: Ctx, r: FinalizeReq): Promise<Res['FinalizeCacheEntryUpload']> {
    const scope = writeScope(ctx.claims.ac);
    if (!scope) return notOk('FinalizeCacheEntryUpload', 'cache write denied: token has no writable scope');
    const out = await store.finalize({ ...ctx.tenant, scope, key: r.key, version: r.version, leaseOwner: ctx.binding.sandboxId, sizeBytes: r.sizeBytes });
    if (!out.ok) { metrics.inc('finalize_failed_total'); log('finalize failed', { org: ctx.tenant.orgId, repo: ctx.tenant.repoId, key: r.key, why: out.message }); return notOk('FinalizeCacheEntryUpload', out.message); }
    metrics.inc('finalize_total');
    metrics.inc('bytes_saved_total', out.entry.size ?? 0);
    await store.count(ctx.tenant, 'saves', 1);
    await store.count(ctx.tenant, 'bytes_saved', out.entry.size ?? 0);
    // Never the entry just saved; the default branch's newest entries stay too.
    const def = ctx.binding.defaultBranch;
    await store.evict({ repoBudgetBytes: o.repoBudgetBytes, prShare: o.prShare, idleMs: o.idleMs, tenant: ctx.tenant,
      keep: out.entry.id, defaultScope: def ? (def.startsWith('refs/') ? def : `refs/heads/${def}`) : null });
    return { ok: true, entryId: String(out.entry.id), message: '' };
  }

  async function get(req: Request, ctx: Ctx, r: GetReq): Promise<Res['GetCacheEntryDownloadURL']> {
    const keys = [r.key, ...r.restoreKeys];
    if (keys.length > 10 || !keys.every(validKey) || !r.version) return notOk('GetCacheEntryDownloadURL');
    if (!rate.hit(`g:${tenantKey(ctx.tenant)}`, o.getsPerMin)) { metrics.inc('rate_limited_total'); return notOk('GetCacheEntryDownloadURL'); }
    const plan = lookupPlan(readScopes(ctx.claims.ac), r.key, r.restoreKeys);
    const e = await store.lookup(ctx.tenant, r.version, plan);
    if (!e) { metrics.inc('miss_total'); await store.count(ctx.tenant, 'misses', 1); return notOk('GetCacheEntryDownloadURL'); }
    metrics.inc('hit_total');
    await store.count(ctx.tenant, 'hits', 1);
    const exp = Math.floor(Date.now() / 1000) + o.downloadUrlTtlS;
    return { ok: true, signedDownloadUrl: signBlobUrl(cfg.urlKey, baseUrl(req), 'd', e.blob_id, ctx.holder, exp), matchedKey: e.key };
  }

  async function twirp(req: Request, server: Server<unknown>, method: Method): Promise<Response> {
    const enc: Encoding = encodingOf(req.headers.get('content-type'));
    let release = () => {};
    try {
      if (Number(req.headers.get('content-length')) > TWIRP_MAX) {
        await drain(req);
        metrics.inc('body_refused_total');
        return twirpResponse(method, notOk(method, 'request too large'), enc);
      }
      // Who is calling, from the headers and the address alone: only a runner VM with a live token has its body read.
      const ctx = await authenticate(req, server);
      if (typeof ctx === 'string') {
        await drain(req);
        metrics.inc('auth_denied_total');
        log('auth denied', { method, why: ctx });
        return twirpResponse(method, notOk(method, `cache unavailable: ${ctx}`), enc);
      }
      const read = await buffered.read(req, TWIRP_MAX);
      if (typeof read === 'string') {
        metrics.inc('body_refused_total');
        return twirpResponse(method, notOk(method, read === 'busy' ? 'cache busy' : 'request too large'), enc);
      }
      release = read.release;
      let parsed;
      try { parsed = decodeRequest(method, read.body, enc); } catch { return twirpResponse(method, notOk(method, 'malformed request'), enc); }
      release();
      let res: Res[Method];
      if (method === 'CreateCacheEntry') res = await create(req, server, ctx, parsed as CreateReq);
      else if (method === 'FinalizeCacheEntryUpload') res = await finalize(ctx, parsed as FinalizeReq);
      else res = await get(req, ctx, parsed as GetReq);
      return twirpResponse(method, res, enc);
    } catch (e) {
      metrics.inc('internal_error_total');
      log('twirp error', { method, err: String(e) });
      return twirpResponse(method, notOk(method, 'cache unavailable'), enc);
    } finally {
      release();
    }
  }

  // ─── blobs (Azure Blob REST shape, as the toolkit's SDK speaks it) ───────

  const azureHeaders = () => ({
    'x-ms-request-id': crypto.randomUUID(), 'x-ms-version': '2024-11-04', date: new Date().toUTCString(),
  });
  const azureError = (status: number, code: string, msg: string) => new Response(
    `<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${msg.replace(/[<&>]/g, '')}</Message></Error>`,
    { status, headers: { 'content-type': 'application/xml', 'x-ms-error-code': code, ...azureHeaders() } },
  );

  const drain = cancel;

  async function upload(req: Request, server: Server<unknown>, uploadId: string, url: URL): Promise<Response> {
    const vm = await vmOf(req, server);
    const e = await store.liveUpload(uploadId);
    const exp = Number(url.searchParams.get('exp')), sig = url.searchParams.get('sig') ?? '';
    // The URL is good only for the sandbox it was issued to, while that
    // sandbox holds the lease, within the entry's own tenant.
    if (typeof vm === 'string' || !e || e.lease_owner !== vm.sandboxId || e.org_id !== vm.orgId || e.repo_id !== vm.repoId
      || !verifyBlobSig(cfg.urlKey, 'u', uploadId, { orgId: vm.orgId, repoId: vm.repoId, sandboxId: vm.sandboxId }, exp, sig)) {
      await drain(req);
      return azureError(403, 'AuthenticationFailed', 'upload url invalid or lease expired');
    }
    if (await diskLow()) { await drain(req); return azureError(503, 'ServerBusy', 'cache disk low'); }
    const len = req.headers.get('content-length');
    const cl = len === null ? null : Number(len);
    try {
      const comp = url.searchParams.get('comp');
      if (comp === 'block') {
        const n = await store.putBlock(uploadId, url.searchParams.get('blockid') ?? '', req.body, cl);
        metrics.inc('blob_bytes_in_total', n);
        metrics.inc('blocks_staged_total');
      } else if (comp === 'blocklist') {
        await store.commitBlocks(uploadId, parseBlockList(await req.text()));
        metrics.inc('blocklists_total');
      } else if ((req.headers.get('x-ms-blob-type') ?? '').toLowerCase() === 'blockblob' || comp === null) {
        const n = await store.putWhole(uploadId, req.body, cl);
        metrics.inc('blob_bytes_in_total', n);
        metrics.inc('single_shot_total');
      } else {
        return azureError(400, 'InvalidQueryParameterValue', `unsupported comp=${comp}`);
      }
    } catch (err) {
      if (err instanceof StoreError) return azureError(err.status, err.status === 413 ? 'RequestBodyTooLarge' : 'InvalidInput', err.message);
      // The client went away mid-body or the disk failed: the block is not staged.
      log('upload error', { uploadId, err: String(err) });
      return azureError(400, 'InvalidInput', 'upload interrupted');
    }
    return new Response(null, { status: 201, headers: { etag: `"${uploadId}"`, 'last-modified': new Date().toUTCString(), 'x-ms-request-server-encrypted': 'false', ...azureHeaders() } });
  }

  async function download(req: Request, server: Server<unknown>, blobId: string, url: URL): Promise<Response> {
    const vm = await vmOf(req, server);
    if (typeof vm === 'string') return azureError(404, 'BlobNotFound', 'not found');
    const holder = { orgId: vm.orgId, repoId: vm.repoId, sandboxId: vm.sandboxId };
    const exp = Number(url.searchParams.get('exp')), sig = url.searchParams.get('sig') ?? '';
    if (!verifyBlobSig(cfg.urlKey, 'd', blobId, holder, exp, sig)) return azureError(404, 'BlobNotFound', 'not found');
    const e = await store.byBlobId(holder, blobId);
    if (!e || !store.hasLocal(e)) return azureError(404, 'BlobNotFound', 'not found');
    const file = Bun.file(store.blobPath(e));
    const size = e.size ?? file.size;
    const base = { 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream', etag: `"${blobId}"`, 'x-ms-blob-type': 'BlockBlob', ...azureHeaders() };
    const range = parseRange(req.headers.get('range'), size);
    if (range === 'invalid') return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}`, ...base } });
    if (req.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': String(size), ...base } });
    const { start, end } = range ?? { start: 0, end: size - 1 };
    const n = end - start + 1;
    metrics.inc('blob_bytes_out_total', n);
    await store.count(holder, 'bytes_restored', n);
    const headers: Record<string, string> = { 'content-length': String(n), ...base };
    if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`;
    return new Response(range ? file.slice(start, end + 1) : file, { status: range ? 206 : 200, headers });
  }

  // ─── everything else the results URL serves: GitHub's own service ─────────

  async function passthrough(req: Request, url: URL): Promise<Response> {
    if (!o.upstream) return new Response('not found\n', { status: 404 });
    metrics.inc('passthrough_total');
    const headers = new Headers();
    req.headers.forEach((v, k) => { if (!HOP.has(k)) headers.append(k, v); });
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    let release = () => {};
    try {
      let body: Uint8Array | undefined;
      if (hasBody) {
        const read = await buffered.read(req, PASSTHROUGH_MAX);
        if (read === 'too_large') { metrics.inc('body_refused_total'); return new Response('request too large\n', { status: 413 }); }
        if (read === 'busy') { metrics.inc('body_refused_total'); return new Response('busy\n', { status: 503, headers: { 'retry-after': '1' } }); }
        ({ body, release } = read);
      }
      const up = await fetch(`${o.upstream}${url.pathname}${url.search}`, {
        method: req.method, headers, body, redirect: 'manual', decompress: false, signal: AbortSignal.timeout(60_000),
      } as RequestInit);
      // Buffered: a streamed answer whose source breaks would reach the client
      // as a clean, short body. These answers are small.
      const answer = req.method === 'HEAD' ? null : await up.arrayBuffer();
      const out = new Headers();
      up.headers.forEach((v, k) => { if (!HOP.has(k)) out.append(k, v); });
      return new Response(answer, { status: up.status, statusText: up.statusText, headers: out });
    } catch (e) {
      metrics.inc('passthrough_failed_total');
      log('passthrough failed', { path: url.pathname, err: String(e).slice(0, 200) });
      return new Response('upstream unreachable\n', { status: 502 });
    } finally {
      release();
    }
  }

  async function fetchHandler(req: Request, server: Server<unknown>): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p.startsWith(TWIRP_PREFIX) && req.method === 'POST') {
      const m = p.slice(TWIRP_PREFIX.length);
      if (isMethod(m)) return twirp(req, server, m);
      return Response.json({ code: 'bad_route', msg: `no handler for ${m}` }, { status: 404 });
    }
    const u = /^\/blob\/u\/([0-9a-f]{32})$/.exec(p);
    if (u && req.method === 'PUT') return upload(req, server, u[1]!, url);
    const d = /^\/blob\/d\/([0-9a-f]{32})$/.exec(p);
    if (d && (req.method === 'GET' || req.method === 'HEAD')) return download(req, server, d[1]!, url);
    if (p === '/healthz') return new Response('ok\n');
    if (p === '/metrics') {
      // Operators only: the listener is on the bridge, and a guest has no use for it.
      const ip = addressOf(req, server);
      if (!ip || !/^(127\.|::1$)/.test(normalizeIp(ip))) return new Response('not found\n', { status: 404 });
      const st = Object.entries(store.stats).map(([k, v]) => `runner_cache_store_${k.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)} ${v}`).join('\n');
      return new Response(`${metrics.text()}${st}\n`, { headers: { 'content-type': 'text/plain; version=0.0.4' } });
    }
    return passthrough(req, url);
  }

  async function housekeeping(now = Date.now()) {
    const reaped = await store.reapLeases(now);
    const staged = await store.gcStaging(now);
    const evicted = await store.evict({ repoBudgetBytes: o.repoBudgetBytes, prShare: o.prShare, idleMs: o.idleMs, maxTotalBytes: o.maxTotalBytes, now });
    metrics.inc('leases_reaped_total', reaped);
    metrics.inc('evicted_total', evicted);
    return { reaped, staged, evicted };
  }

  return { fetch: fetchHandler, housekeeping, store, metrics, close: () => store.close() };
}

export type RunnerCache = ReturnType<typeof createRunnerCache>;

function parseRange(h: string | null, size: number): { start: number; end: number } | null | 'invalid' {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid';
  let start: number, end: number;
  if (m[1] === '') { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}
