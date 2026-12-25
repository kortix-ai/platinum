// The runner cache: GitHub's actions/cache v2 service (Twirp CacheService plus
// the Azure-blob-shaped upload/download it hands out), with GitHub's scoping,
// immutable keys and first-writer-wins uploads, for the runner VMs on this
// host. Runs next to them and listens on the sandbox bridge.
//
// A runner VM's results URL points here (http://10.42.0.1:7470/). Cache calls
// are served from this host's disk (and, with an S3 tier, from S3 on a local
// miss: replicate.ts); every other results call (artifacts, step
// summaries) is passed to GitHub's results service unchanged, so the one URL
// serves both.
//
// Every Twirp answer is HTTP 200. Anything that goes wrong (auth, scope,
// capacity, rate, a bug) is `{ok:false}`: a cache miss or a skipped save,
// never a toolkit retry storm and never a failed job.
//
// Beside it, the caches the runner image's scripts use (run-job.git.sh,
// run-job.actions.sh, run-job.eslint.sh), each a plain HTTP API under its own
// prefix and each answered only to a runner VM, known by its bridge address
// the same way: /git/v1 (the repository's mirror), /actions/v1 (action
// archives), /releases/v1 (public release downloads) and /eslint/v1 (lint
// results). A cache left out of the config answers 404 everywhere under its
// prefix, which every script takes as "no cache".
import type { Server } from 'bun';
import { createHash } from 'node:crypto';
import { statfs } from 'node:fs/promises';
import {
  decodeRequest, encodingOf, isMethod, notOk, twirpResponse, TWIRP_PREFIX,
  type CreateReq, type Encoding, type FinalizeReq, type GetReq, type Method, type Res,
} from './twirp.ts';
import { signBlobUrl, verifyBlobSig, type UrlHolder } from './hmac.ts';
import { tokenFrom, type BindingResolver, type Claims, type TokenVerifier, type VmBinding } from './auth.ts';
import { decideWrite, lookupPlan, readScopes, writeScope } from './scope.ts';
import { parseBlockList, Store, StoreError, type StoreOptions, type Tenant } from './store.ts';
import { Replicator, type ReplicatorOptions } from './replicate.ts';
import type { GitMirrors } from './gitmirror.ts';
import { CHECKOUT_AUTH, CHECKOUT_HEADER, type CheckoutVerifier } from './checkout.ts';
import { parseReport, type ActionArchives } from './actions.ts';
import type { ReleaseAssets } from './releases.ts';
import { LINT_KEY, decideLintWrite, lintCacheAllowed, lintReadRefs, type LintCache } from './eslint.ts';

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
  /**
   * Without an S3 tier: the cap on every entry this host holds (global LRU,
   * PR first, entries deleted). With one: this host's disk budget for local
   * copies (local LRU, entries kept in S3), unless replication.localMaxBytes
   * is set.
   */
  maxTotalBytes?: number;
  /** Saves stop while the filesystem under the store has less than this free. Unset: no floor. */
  minFreeBytes?: number;
  createsPerMin?: number;     // default 200 per repository
  getsPerMin?: number;        // default 1500 per repository
  bindingWaitMs?: number;     // default 3 s
  downloadUrlTtlS?: number;   // default 30 min
  /** Request bodies buffered at once, every caller together (default BUFFERED_MAX). */
  bufferedMaxBytes?: number;
  /** Git warm cache: per-repository mirrors for checkout. Unset: /git/* answers 404. */
  git?: GitMirrors;
  /** The longest a manifest request waits for its mirror's refresh (default 10 s). */
  gitMaxWaitMs?: number;
  /**
   * Whether a checkout's token can read a repository (checkout.ts). Every
   * git request needs one that can; unset: the git warm cache serves nothing.
   */
  gitCheckout?: CheckoutVerifier;
  /** Action archive cache: public action tarballs for the runner. Unset: /actions/* answers 404. */
  actions?: ActionArchives;
  /** Release asset cache: public GitHub release downloads. Unset: /releases/* answers 404. */
  releases?: ReleaseAssets;
  /** ESLint result cache: small per-ref files for the VM's preload. Unset: /eslint/* answers 404. */
  eslint?: LintCache;
  /** Upload queue, index sync, local LRU and S3 retention options, when the store has an S3 tier. */
  replication?: ReplicatorOptions;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
};

type Ctx = { claims: Claims; binding: VmBinding; tenant: Tenant; holder: UrlHolder };

const KEY_MAX = 512;
// Results calls are small Twirp JSON; artifact and log bytes go to signed
// storage URLs, never through here.
export const PASSTHROUGH_MAX = 16 * 1024 * 1024;
/** Azure Put Block List XML is a list of block ids; 4 MiB covers >50k blocks while staying bounded under BodyBudget. */
export const BLOCKLIST_MAX = 4 * 1024 * 1024;
/** Under run-job.sh's 2 s /healthz timeout, so a cold probe still answers in time. */
const RESULTS_PROBE_MS = 1500;
/**
 * /healthz's body when healthy. run-job.sh takes the results URL here only on
 * exactly this, so another service on the port (which may not pass artifact
 * calls on) is never mistaken for this one.
 */
export const HEALTHY = 'platinum-runner-cache ok\n';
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
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'host', 'content-length', 'x-platinum-guest-ip', CHECKOUT_HEADER]);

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
  const repl = store.s3
    ? new Replicator(store, store.s3, { log, metrics, ...cfg.replication, localMaxBytes: cfg.replication?.localMaxBytes ?? cfg.maxTotalBytes })
    : null;
  const remote = repl ? (t: Tenant, scope: string, version: string) => repl.syncIndex(t, scope, version) : undefined;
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

  // /healthz is what run-job.sh points a job's results URL here on, and that
  // URL carries the job's artifacts and step summaries too: healthy means
  // those reach GitHub through here, not only that the cache is up. Without
  // an upstream, or with it unreachable, the job goes to GitHub directly.
  let results: { ok: boolean; at: number; probe: Promise<boolean> | null } = { ok: false, at: 0, probe: null };
  async function probeResults(): Promise<boolean> {
    if (!o.upstream) return false;
    try {
      const r = await fetch(`${o.upstream}/`, { redirect: 'manual', signal: AbortSignal.timeout(RESULTS_PROBE_MS) });
      await r.arrayBuffer().catch(() => {});
      return r.status < 500;
    } catch { return false; }
  }
  function resultsReachable(): Promise<boolean> | boolean {
    if (results.at && Date.now() - results.at < (results.ok ? 30_000 : 5_000)) return results.ok;
    results.probe ??= probeResults().then((ok) => {
      if (ok !== results.ok) log(ok ? 'results service reachable' : 'results service unreachable: jobs on this host bypass the cache', { upstream: o.upstream || null });
      results = { ok, at: Date.now(), probe: null };
      return ok;
    });
    return results.probe;
  }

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
      const fresh = ip ? await freshBinding(normalizeIp(ip)) : null;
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
    // On its way to S3 at once; until it lands this host's disk is the only copy.
    repl?.kick();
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
    const e = await store.lookup(ctx.tenant, r.version, plan, undefined, remote);
    if (!e) { metrics.inc('miss_total'); await store.count(ctx.tenant, 'misses', 1); return notOk('GetCacheEntryDownloadURL'); }
    metrics.inc('hit_total');
    await store.count(ctx.tenant, 'hits', 1);
    if (repl) {
      // Not on this host's disk: start copying it from S3 now, so the
      // download that follows reads a file that is already filling.
      if (e.where === 's3') { metrics.inc('s3_hit_total'); repl.fill(e); } else repl.touch(e);
      repl.touchRemote(e);
    }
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
        const read = await buffered.read(req, BLOCKLIST_MAX);
        if (read === 'too_large') { metrics.inc('body_refused_total'); return azureError(413, 'RequestBodyTooLarge', 'blocklist too large'); }
        if (read === 'busy') { metrics.inc('body_refused_total'); return azureError(503, 'ServerBusy', 'busy'); }
        try {
          await store.commitBlocks(uploadId, parseBlockList(new TextDecoder().decode(read.body)));
        } finally {
          read.release();
        }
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
    if (!e) return azureError(404, 'BlobNotFound', 'not found');
    const local = store.hasLocal(e);
    // Not here: only an entry already in S3 can be served (filled on the way).
    if (!local && !(repl && e.s3_at != null)) return azureError(404, 'BlobNotFound', 'not found');
    // Keep the local LRU off this copy until the body below has opened it.
    if (local) repl?.touch(e);
    const file = Bun.file(store.blobPath(e));
    const size = e.size ?? file.size;
    const base = { 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream', etag: `"${blobId}"`, 'x-ms-blob-type': 'BlockBlob', ...azureHeaders() };
    const range = parseRange(req.headers.get('range'), size);
    if (range === 'invalid') return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}`, ...base } });
    if (req.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': String(size), ...base } });
    const { start, end } = range ?? { start: 0, end: size - 1 };
    const n = end - start + 1;
    metrics.inc('blob_bytes_out_total', n);
    let body: Blob | ReadableStream<Uint8Array> = range ? file.slice(start, end + 1) : file;
    if (!local) {
      const fill = repl!.fill(e);
      // Fail before the headers when S3 cannot produce the object at all (a
      // miss for the toolkit), not halfway through the body.
      await fill.waitFor(Math.min(size, start + 1));
      if (fill.error) return azureError(404, 'BlobNotFound', 'not found');
      body = fill.stream(start, end);
    }
    await store.count(holder, 'bytes_restored', n);
    const headers: Record<string, string> = { 'content-length': String(n), ...base };
    if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`;
    return new Response(body, { status: range ? 206 : 200, headers });
  }

  // ─── the caches beside actions/cache ───────────────────────────────────────
  //
  // No runtime token: the VM asks before its job starts (git, actions) or
  // from tools that send no header (release mirrors, the ESLint preload). The
  // binding at the caller's address is the whole authority. The one request
  // that names a repository (git's `repo`) is only a selector the binding
  // must agree with: a VM only ever reads what belongs to the (org,
  // repository) it is bound to, or public files.

  const plain = (status: number, msg: string, headers: Record<string, string> = {}) =>
    new Response(`${msg}\n`, { status, headers: { 'content-type': 'text/plain', ...headers } });
  const tenantOf = (b: VmBinding): Tenant => ({ orgId: b.orgId, repoId: b.repoId });

  // Fresh binding lookups for the git warm cache, one in flight per address:
  // however many requests a VM makes while it waits for its job, the
  // control plane is asked at most once per round trip for it.
  const freshInFlight = new Map<string, Promise<VmBinding | null>>();
  function freshBinding(ip: string): Promise<VmBinding | null> {
    let p = freshInFlight.get(ip);
    if (!p) {
      p = cfg.bindings.resolve(ip, { fresh: true }).catch(() => null).finally(() => freshInFlight.delete(ip));
      freshInFlight.set(ip, p);
    }
    return p;
  }

  /**
   * The VM's binding once GitHub has said which job its runner took and that
   * job is of repository `repo`: fresh answers, for up to waitMs while the
   * webhook naming the runner is on its way. Null otherwise (no job yet, a
   * job of another repository, or another VM at the address by now).
   */
  async function jobBinding(req: Request, server: Server<unknown>, b: VmBinding, repo: number, waitMs: number): Promise<VmBinding | null> {
    const ok = (x: VmBinding | null): boolean =>
      !!x && x.jobId != null && x.repoId === repo && x.sandboxId === b.sandboxId && x.orgId === b.orgId;
    if (ok(b)) return b;
    // A job is final: one of another repository is no reason to ask the
    // control plane again (the VM chooses `repo`, and could ask in a loop).
    if (b.jobId != null) return null;
    const ip = addressOf(req, server);
    if (!ip) return null;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const fresh = await freshBinding(normalizeIp(ip));
      if (fresh && ok(fresh)) return fresh;
      // A job is final (a runner takes one): another repository's stays so.
      if (!fresh || fresh.sandboxId !== b.sandboxId || fresh.jobId != null || Date.now() >= deadline) return null;
      await Bun.sleep(Math.min(250, Math.max(0, deadline - Date.now())));
    }
  }

  // Checkout tokens GitHub said can read a repository, per (VM, job,
  // repository, token), for CHECKOUT_GRANT_MS: a checkout's manifest and
  // packs cost one question to GitHub. A job may try only a few tokens, so a
  // VM cannot make this host ask GitHub on its behalf in a loop.
  const CHECKOUT_GRANT_MS = 30 * 60_000, CHECKOUT_TRIES = 4;
  const checkoutGrants = new Map<string, number>();
  const checkoutTries = new Map<string, { n: number; at: number }>();
  const sweep = <V>(m: Map<string, V>, old: (v: V) => boolean) => {
    if (m.size < 10_000) return;
    for (const [k, v] of m) if (old(v)) m.delete(k);
    while (m.size >= 10_000) m.delete(m.keys().next().value!);
  };

  /** Null when the checkout's token (the request's CHECKOUT_HEADER) can read the binding's repository; else why not. */
  async function checkoutRefused(req: Request, b: VmBinding): Promise<{ status: number; why: string } | null> {
    if (!cfg.git || !cfg.gitCheckout) return { status: 403, why: 'this host cannot check a checkout token' };
    const authz = req.headers.get(CHECKOUT_HEADER);
    if (!authz || !CHECKOUT_AUTH.test(authz)) return { status: 403, why: "a mirror is only for a checkout, with the checkout's token" };
    const now = Date.now();
    const grant = createHash('sha256').update(`${b.orgId}\0${b.sandboxId}\0${b.jobId}\0${b.repoId}\0${authz}`).digest('hex');
    if ((checkoutGrants.get(grant) ?? 0) > now) return null;
    const job = `${b.sandboxId}\0${b.jobId}`;
    if ((checkoutTries.get(job)?.n ?? 0) >= CHECKOUT_TRIES) return { status: 403, why: 'too many checkout tokens tried for this job' };
    const src = await cfg.git.source(tenantOf(b));
    if (!src) return { status: 404, why: 'not mirrored' };
    // Re-read, check, and increment synchronously with no await in between so
    // concurrent requests cannot bypass CHECKOUT_TRIES.
    const tries = checkoutTries.get(job) ?? { n: 0, at: now };
    if (tries.n >= CHECKOUT_TRIES) return { status: 403, why: 'too many checkout tokens tried for this job' };
    checkoutTries.set(job, { n: tries.n + 1, at: tries.at });
    sweep(checkoutTries, (v) => now - v.at > CHECKOUT_GRANT_MS);
    if (!(await cfg.gitCheckout.canRead(src.fullName, authz))) {
      return { status: 403, why: `the checkout token cannot read ${src.fullName}` };
    }
    checkoutGrants.set(grant, now + CHECKOUT_GRANT_MS);
    sweep(checkoutGrants, (exp) => exp <= now);
    return null;
  }

  // Which repository's mirror a VM may read, and when: only its job's
  // repository (GitHub's webhook naming this runner, as the control plane
  // recorded it), only during a checkout of it (run-job.git.sh asks from
  // inside the checkout's fetch, forwarding its token), and only when GitHub
  // says that token can read that repository (contents: read). A repository
  // runner is no different: its mirror waits for its job's checkout too.
  // The request's `repo` is only a selector that must agree; never the VM's
  // word alone, and nothing before the job is known.
  async function git(req: Request, server: Server<unknown>, url: URL): Promise<Response> {
    if (!cfg.git || (req.method !== 'GET' && req.method !== 'HEAD')) return plain(404, 'not found');
    const b = await vmOf(req, server);
    if (typeof b === 'string') { metrics.inc('git_auth_denied_total'); return plain(403, b); }
    let repo = b.repoId;
    const asked = url.searchParams.get('repo');
    if (asked !== null) {
      repo = /^[1-9][0-9]{0,15}$/.test(asked) ? Number(asked) : NaN;
      if (!Number.isSafeInteger(repo)) return plain(400, 'repo must be a GitHub repository id');
    }
    const bound = await jobBinding(req, server, b, repo, url.pathname === '/git/v1/manifest' ? o.bindingWaitMs : 0);
    if (!bound) { metrics.inc('git_job_unbound_total'); return plain(404, 'no job of that repository on this vm'); }
    const refused = await checkoutRefused(req, bound);
    if (refused) { metrics.inc('git_checkout_refused_total'); return plain(refused.status, refused.why); }
    try {
      if (url.pathname === '/git/v1/manifest') {
        const wait = Math.min(Math.max(0, Number(url.searchParams.get('wait')) || 0) * 1000, cfg.gitMaxWaitMs ?? 10_000);
        const m = await cfg.git.manifest(tenantOf(bound), wait);
        if (!m) { metrics.inc('git_manifest_miss_total'); return plain(404, 'no mirror yet'); }
        metrics.inc('git_manifest_total');
        return new Response(m, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
      }
      const pm = /^\/git\/v1\/pack\/([^/]+)$/.exec(url.pathname);
      const f = pm ? cfg.git.packPath(tenantOf(bound), pm[1]!) : null;
      if (!f) return plain(404, 'no such pack');
      const file = Bun.file(f);
      if (req.method === 'GET') metrics.inc('git_pack_bytes_total', file.size);
      return new Response(req.method === 'HEAD' ? null : file, {
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(file.size) },
      });
    } catch (e) {
      metrics.inc('internal_error_total');
      log('git error', { err: String(e).slice(0, 300) });
      return plain(503, 'git mirror unavailable');
    }
  }

  // The store holds public archives only, so any runner VM may download any
  // of them; a manifest and a report are about the VM's own (org, repository).
  async function actions(req: Request, server: Server<unknown>, url: URL): Promise<Response> {
    if (!cfg.actions) { await drain(req); return plain(404, 'not found'); }
    const b = await vmOf(req, server);
    if (typeof b === 'string') { metrics.inc('actions_auth_denied_total'); await drain(req); return plain(403, b); }
    try {
      if (url.pathname === '/actions/v1/manifest' && req.method === 'GET') {
        metrics.inc('actions_manifest_total');
        return new Response(cfg.actions.manifest(tenantOf(b)), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
      }
      if (url.pathname === '/actions/v1/report' && req.method === 'POST') {
        const read = await buffered.read(req, 64 * 1024);
        if (read === 'too_large') return plain(413, 'too large');
        if (read === 'busy') return plain(503, 'busy', { 'retry-after': '1' });
        let body: string;
        try { body = new TextDecoder().decode(read.body); } finally { read.release(); }
        if (!rate.hit(`a:${tenantKey(tenantOf(b))}`, 60)) { metrics.inc('rate_limited_total'); return plain(429, 'slow down'); }
        const queued = cfg.actions.report(tenantOf(b), parseReport(body));
        return Response.json({ queued });
      }
      const am = /^\/actions\/v1\/archive\/(.+)$/.exec(url.pathname);
      if (am && (req.method === 'GET' || req.method === 'HEAD')) {
        let rel: string;
        try { rel = decodeURIComponent(am[1]!); } catch { return plain(404, 'no such archive'); }
        const f = cfg.actions.archivePath(rel);
        if (!f) { metrics.inc('actions_archive_miss_total'); return plain(404, 'no such archive'); }
        const file = Bun.file(f);
        if (req.method === 'GET') { cfg.actions.served(file.size); metrics.inc('actions_archive_bytes_total', file.size); }
        return new Response(req.method === 'HEAD' ? null : file, {
          headers: { 'content-type': 'application/gzip', 'content-length': String(file.size) },
        });
      }
      await drain(req);
      return plain(404, 'not found');
    } catch (e) {
      metrics.inc('internal_error_total');
      log('actions error', { err: String(e).slice(0, 300) });
      return plain(503, 'action cache unavailable');
    }
  }

  // Public assets of the listed repositories only. A miss sends the client to
  // GitHub; the asset is fetched for the next job.
  async function releases(req: Request, server: Server<unknown>, url: URL): Promise<Response> {
    if (!cfg.releases || (req.method !== 'GET' && req.method !== 'HEAD')) return plain(404, 'not found');
    const b = await vmOf(req, server);
    if (typeof b === 'string') { metrics.inc('releases_auth_denied_total'); return plain(403, b); }
    if (url.pathname === '/releases/v1/ping') return plain(200, 'ok');
    // The list, one owner/repo a line: a VM redirects only these (release-redirect.cjs).
    if (url.pathname === '/releases/v1/repos') return new Response(cfg.releases.listed().map(r => `${r}\n`).join(''), { headers: { 'content-type': 'text/plain' } });
    const m = /^\/releases\/v1\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    let parts: [string, string, string, string] | null = null;
    try { parts = m ? (m.slice(1, 5).map(decodeURIComponent) as [string, string, string, string]) : null; } catch { parts = null; }
    const k = parts ? cfg.releases.parse(...parts) : null;
    if (!k && parts) {
      // A listed repo's asset the store can't key (an unusual tag or file
      // name): send it to GitHub rather than fail the download a mirror sent here.
      const [owner, repo, tag, file] = parts;
      if (cfg.releases.listed().includes(`${owner}/${repo}`.toLowerCase()) && tag && file && !tag.includes('..') && !file.includes('..')
        && /^[A-Za-z0-9-]{1,39}$/.test(owner) && /^[A-Za-z0-9._-]{1,100}$/.test(repo)) {
        metrics.inc('releases_passthrough_total');
        return Response.redirect(`https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(file)}`, 302);
      }
    }
    if (!k) { metrics.inc('releases_refused_total'); return plain(404, 'not a listed release asset'); }
    try {
      const f = cfg.releases.lookup(k);
      if (!f) { metrics.inc('releases_miss_total'); return Response.redirect(cfg.releases.upstreamUrl(k), 302); }
      const range = parseRange(req.headers.get('range'), f.size);
      if (range === 'invalid') return new Response(null, { status: 416, headers: { 'content-range': `bytes */${f.size}` } });
      const start = range ? range.start : 0, end = range ? range.end : f.size - 1, n = end - start + 1;
      const headers: Record<string, string> = { 'content-type': 'application/octet-stream', 'content-length': String(n), 'accept-ranges': 'bytes' };
      if (range) headers['content-range'] = `bytes ${start}-${end}/${f.size}`;
      if (req.method === 'GET') { cfg.releases.served(n); metrics.inc('releases_bytes_total', n); }
      metrics.inc('releases_hit_total');
      const file = Bun.file(f.path);
      return new Response(req.method === 'HEAD' ? null : (range ? file.slice(start, end + 1) : file), { status: range ? 206 : 200, headers });
    } catch (e) {
      metrics.inc('internal_error_total');
      log('releases error', { err: String(e).slice(0, 300) });
      return Response.redirect(cfg.releases.upstreamUrl(k), 302);
    }
  }

  // The binding says which (org, repository) and which refs (eslint.ts has
  // the read and write rules). Every refusal is a plain status the preload
  // treats as "lint without the cache".
  async function eslintCache(req: Request, server: Server<unknown>, url: URL): Promise<Response> {
    if (!cfg.eslint) { await drain(req); return plain(404, 'not found'); }
    const m = /^\/eslint\/v1\/([^/]+)$/.exec(url.pathname);
    if (!m || !LINT_KEY.test(m[1]!)) { await drain(req); return plain(404, 'not found'); }
    const key = m[1]!;
    const isGet = req.method === 'GET' || req.method === 'HEAD';
    if (!isGet && req.method !== 'PUT') { await drain(req); return plain(405, 'method not allowed'); }
    let b = await vmOf(req, server);
    if (typeof b === 'string') { metrics.inc('eslint_auth_denied_total'); await drain(req); return plain(403, b); }
    if (!lintCacheAllowed(b)) { metrics.inc('eslint_not_opted_in_total'); await drain(req); return plain(403, 'repository not opted in'); }
    // Both directions need the job's ref: give the webhook a moment to land
    // (a read briefly: ESLint waits on it, and a miss only costs a full lint).
    const deadline = Date.now() + (isGet ? Math.min(o.bindingWaitMs, 2000) : o.bindingWaitMs);
    const ip = addressOf(req, server);
    while (!b.enriched && ip && Date.now() < deadline) {
      await Bun.sleep(Math.min(250, Math.max(0, deadline - Date.now())));
      const fresh = await freshBinding(normalizeIp(ip));
      // Only the same VM and tenant: an answer about anything else is not this caller's.
      if (fresh && fresh.sandboxId === b.sandboxId && fresh.orgId === b.orgId && fresh.repoId === b.repoId) b = fresh;
    }
    if (!lintCacheAllowed(b)) { metrics.inc('eslint_not_opted_in_total'); await drain(req); return plain(403, 'repository not opted in'); }
    const t = tenantOf(b);
    try {
      if (isGet) {
        const refs = lintReadRefs(b);
        const hit = refs.length ? cfg.eslint.lookup(t, refs, key) : null;
        if (!hit) { metrics.inc('eslint_miss_total'); return plain(404, 'miss'); }
        metrics.inc('eslint_hit_total');
        return new Response(req.method === 'HEAD' ? null : Bun.file(hit.path), {
          headers: { 'content-type': 'application/json', 'content-length': String(hit.size), 'x-runner-cache-ref': hit.ref },
        });
      }
      const d = decideLintWrite(b);
      if (!d.allow) {
        metrics.inc('eslint_write_denied_total');
        cfg.eslint.stats.refused++;
        log('eslint cache write denied', { org: t.orgId, repo: t.repoId, why: d.why });
        await drain(req);
        return plain(403, `write denied: ${d.why}`);
      }
      const len = Number(req.headers.get('content-length') ?? NaN);
      if (!Number.isSafeInteger(len) || len < 0) { await drain(req); return plain(411, 'content-length required'); }
      if (len > cfg.eslint.maxBytes) { await drain(req); return plain(413, 'too large'); }
      if (!rate.hit(`l:${tenantKey(t)}`, 120)) { metrics.inc('rate_limited_total'); await drain(req); return plain(429, 'slow down'); }
      if (await diskLow()) { await drain(req); return plain(503, 'cache disk low'); }
      const read = await buffered.read(req, cfg.eslint.maxBytes);
      if (read === 'too_large') return plain(413, 'too large');
      if (read === 'busy') return plain(503, 'busy', { 'retry-after': '1' });
      try {
        if (read.body.length !== len) return plain(400, 'body does not match content-length');
        cfg.eslint.save(t, d.ref, key, read.body);
      } finally { read.release(); }
      metrics.inc('eslint_save_total');
      return new Response(null, { status: 204 });
    } catch (e) {
      metrics.inc('internal_error_total');
      log('eslint cache error', { err: String(e).slice(0, 300) });
      return plain(503, 'eslint cache unavailable');
    }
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
      release();
      release = () => {};
      // Buffered with a hard cap: a streamed answer whose source breaks would
      // reach the client as a clean, short body, and a runaway upstream cannot
      // exhaust the cache's memory budget.
      let answer: Uint8Array<ArrayBuffer> | null = null;
      if (req.method !== 'HEAD') {
        const upLen = up.headers.get('content-length');
        if (upLen !== null && Number(upLen) > PASSTHROUGH_MAX) {
          await up.body?.cancel().catch(() => {});
          return new Response('upstream response too large\n', { status: 502 });
        }
        answer = await readStreamUpTo(up.body, PASSTHROUGH_MAX);
        if (answer === null) return new Response('upstream response too large\n', { status: 502 });
      }
      const out = new Headers();
      up.headers.forEach((v, k) => { if (!HOP.has(k)) out.append(k, v); });
      return new Response(answer, { status: up.status, statusText: up.statusText, headers: out });
    } catch (e) {
      metrics.inc('passthrough_failed_total');
      if (!results.probe) results = { ok: false, at: Date.now(), probe: null };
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
    if (p.startsWith('/git/v1/')) return git(req, server, url);
    if (p.startsWith('/actions/v1/')) return actions(req, server, url);
    if (p.startsWith('/releases/v1/')) return releases(req, server, url);
    if (p.startsWith('/eslint/v1/')) return eslintCache(req, server, url);
    if (p === '/healthz') {
      if (!o.upstream) return new Response('no results upstream: artifacts would not reach GitHub\n', { status: 503 });
      return (await resultsReachable()) ? new Response(HEALTHY) : new Response('results service unreachable\n', { status: 503 });
    }
    if (p === '/metrics') {
      // Operators only: the listener is on the bridge, and a guest has no use for it.
      const ip = addressOf(req, server);
      if (!ip || !/^(127\.|::1$)/.test(normalizeIp(ip))) return new Response('not found\n', { status: 404 });
      const st = Object.entries(store.stats).map(([k, v]) => `runner_cache_store_${k.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)} ${v}`).join('\n');
      const gauges = cfg.git ? Object.entries(cfg.git.gauges()).map(([k, v]) => `\nrunner_cache_git_${k} ${v}`).join('') : '';
      // What this host would lose if it died now (entries not in S3 yet).
      const q = repl?.pending();
      const pend = q ? `\nrunner_cache_s3_pending_entries ${q.entries}\nrunner_cache_s3_pending_bytes ${q.bytes}\nrunner_cache_s3_pending_oldest_age_seconds ${q.oldestAt ? Math.round((Date.now() - q.oldestAt) / 1000) : 0}` : '';
      return new Response(`${metrics.text()}${st}${gauges}${pend}\n`, { headers: { 'content-type': 'text/plain; version=0.0.4' } });
    }
    return passthrough(req, url);
  }

  async function housekeeping(now = Date.now()) {
    // The side caches' own upkeep: never in the way of the cache's.
    try { cfg.releases?.housekeeping(now); } catch (e) { log('release cache housekeeping failed', { err: String(e).slice(0, 200) }); }
    try { cfg.eslint?.sweep(now); } catch (e) { log('eslint cache sweep failed', { err: String(e).slice(0, 200) }); }
    const reaped = await store.reapLeases(now);
    const staged = await store.gcStaging(now);
    // With S3 the host-wide cap is a local disk budget, applied to copies
    // (the local LRU below), not entries.
    const evicted = await store.evict({ repoBudgetBytes: o.repoBudgetBytes, prShare: o.prShare, idleMs: o.idleMs, maxTotalBytes: repl ? undefined : o.maxTotalBytes, now });
    metrics.inc('leases_reaped_total', reaped);
    metrics.inc('evicted_total', evicted);
    if (!repl) return { reaped, staged, evicted };
    const localEvicted = await repl.trimLocal();
    return { reaped, staged, evicted, localEvicted };
  }

  // Resume whatever this host had not uploaded when it last stopped.
  repl?.start();

  return {
    fetch: fetchHandler, housekeeping, store, metrics, replicator: repl,
    close: () => { repl?.stop(); cfg.actions?.save(); cfg.releases?.save(); store.close(); },
  };
}

export type RunnerCache = ReturnType<typeof createRunnerCache>;

async function readStreamUpTo(stream: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.byteLength > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    n += value.byteLength;
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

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
