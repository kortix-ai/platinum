// The control plane's reach into a shared volume's files (volumes.fs_type
// 'sharedfs'): the file API that `sharedfs metad -files ADDR` serves next to
// the metadata service (hosts/sharedfs/internal/fileapi). No FUSE, no host:
// reads are read-only sessions as of one stamp, writes go through one
// shared-volume client per volume, so a sandbox with the volume mounted sees
// them live, as a write from another mount.
//
//   PT_SHAREDFS_FILES_URL    http://<metad host>:7602 (private network), or a
//                            comma list of every metad that serves -files
//                            (http://a:7602,http://b:7602): a call goes to
//                            the first address that answers (failover below).
//                            An https:// address is TLS verified against
//                            PT_SHAREDFS_TLS_PINS (sharedfsTls.ts), never sent
//                            unverified or in clear; with those pins set an
//                            http:// address is upgraded to https://
//   PT_SHAREDFS_FILES_TOKEN  the secret metad was started with (its
//                            SFS_FILES_TOKEN): sent as the bearer, and the
//                            key of the per-volume credential each call
//                            carries (sharedfsAccess.ts); a comma list
//                            (rotation) sends and signs with its first entry
//
// Unset: every call answers 503 sharedfs_files_unavailable.

import { createConnection } from 'node:net';
import { VolConflict } from './volConflict';
import { activeSharedfsSecret, mintSharedfsCred, SHAREDFS_CALL_CRED_TTL_S, SHAREDFS_CP_HOST } from './sharedfsAccess';
import { recordSfsCall } from './volApiStats';
import { recordMetadataFailure } from './sharedfsEvidence';
import { sfsUpgradeUrl, sharedfsTlsFor } from './sharedfsTls';

/** One file, folder or link of a shared volume. `mtime` is unix ms. */
export type SfsEntry = {
  path: string; type: 'file' | 'dir' | 'symlink'; size: number; mtime: number; mode: number;
  ino: number; ver: number; fp: string; symlink_target?: string;
};
export type SfsList = { stamp: string | null; entries: SfsEntry[]; next_cursor: string | null };
/**
 * signal: the caller's stop. Aborting it aborts the attempt in flight and
 * every later one, moves on to no other file API address and marks none
 * down. metad can still apply an aborted call: a request it received in
 * full; and an aborted streaming put without a declared `size`, which metad
 * publishes with the bytes it received, possibly none (an empty or truncated
 * file). With `size`, metad refuses the short body and publishes nothing.
 */
export type CallOpts = { signal?: AbortSignal };
export type PutOpts = CallOpts & {
  /** 'absent' = only when nothing has the name; a fingerprint = only while the file still has it. */
  if?: string; mtimeMs?: number; mode?: number; mkdirs?: boolean; size?: number;
};

/** The calls the control plane makes; a test swaps in its own. */
export interface SfsFiles {
  head(vol: string): Promise<string | null>;
  list(vol: string, q: { path: string; at?: string; recursive?: boolean; conversion?: boolean; max?: number; limit?: number; cursor?: string }): Promise<SfsList>;
  stat(vol: string, path: string, at?: string): Promise<{ stamp: string | null; entry: SfsEntry }>;
  read(vol: string, path: string, q?: { at?: string; off?: number; len?: number }): Promise<Response>;
  put(vol: string, path: string, body: ReadableStream<Uint8Array> | Uint8Array, o?: PutOpts): Promise<{ entry: SfsEntry; stamp: string | null }>;
  /** mkdir -p; `attrs` sets the last folder's mode and mtime (unix ms). */
  mkdir(vol: string, path: string, attrs?: { mode?: number; mtimeMs?: number }, o?: CallOpts): Promise<{ entry: SfsEntry; stamp: string | null }>;
  /** Make path a link to target (a link already there is replaced). */
  symlink(vol: string, path: string, target: string, mtimeMs?: number, o?: CallOpts): Promise<{ entry: SfsEntry; stamp: string | null }>;
  move(vol: string, src: string, dst: string, overwrite: boolean): Promise<{ entry: SfsEntry; stamp: string | null }>;
  /** chmod and/or set the mtime (unix ms) of an existing entry; its bytes and fp stay. */
  setattr(vol: string, path: string, attrs: { mode?: number; mtimeMs?: number }): Promise<{ entry: SfsEntry; stamp: string | null }>;
  remove(vol: string, path: string, recursive: boolean, o?: CallOpts & { expected?: string }): Promise<{ stamp: string | null }>;
}

export const STAMP_RE = /^[0-9a-f]{20}$/;

type Conf = { urls: string[]; token: string };
let override: { url: string; token: string } | null = null;
/** Test seam: point the client at a file API, `url` a comma list like the env (null = the environment). */
export function __setSharedfsFilesForTests(c: { url: string; token: string } | null): void {
  override = c;
  downUntil.clear();
  okAt.clear();
}

function conf(): Conf | null {
  const url = override ? override.url : process.env.PT_SHAREDFS_FILES_URL?.trim();
  // a comma list (key rotation) sends only its active entry: metad compares the bearer with each entry
  const token = activeSharedfsSecret(override ? override.token : process.env.PT_SHAREDFS_FILES_TOKEN);
  // with pins configured, every address is reached over TLS (an http:// one is upgraded)
  const urls = (url ?? '').split(',').map((u) => sfsUpgradeUrl(u.trim().replace(/\/+$/, ''))).filter(Boolean);
  return urls.length > 0 && token ? { urls, token } : null;
}

// ---- failover across the metads of PT_SHAREDFS_FILES_URL -------------------
//
// Every metad serves the same store, so any of them answers any call. A call
// tries the addresses in order, starting with those not marked down, and moves
// to the next one only while nothing can have reached the first:
//   - the connect failed (refused, no route, name not found: Bun reports all
//     as ConnectionRefused), or a TCP probe of the address failed;
//   - or the call is idempotent (a read, a usage read) and failed any way
//     before its answer's headers, a timeout included.
// A write that failed after it may have been sent is never resent here: it
// answers the usual retryable 503 and the caller's retry goes to the next
// address, because the failed one is marked down for SFS_DOWN_MS.
//
// A powered-off box answers no SYN, so a fetch to it waits for the call's
// whole timeout. With more than one address, an address with no answer in the
// last SFS_PROBE_FRESH_MS is first probed with a TCP connect (SFS_PROBE_MS).
// One address: no probe, no marking; the behaviour is the single-URL one.
// An answer of any status counts as reached: a metad answering 503 is not
// skipped (the other one reads the same store).
export const SFS_DOWN_MS = 30_000;
export const SFS_PROBE_FRESH_MS = 15_000;
export const SFS_PROBE_MS = 2_000;
const downUntil = new Map<string, number>();
const okAt = new Map<string, number>();

/** The addresses in the order to try: not marked down first, each group in configured order. */
export function sfsTryOrder(urls: string[], now = Date.now()): string[] {
  const up = urls.filter((u) => (downUntil.get(u) ?? 0) <= now);
  return [...up, ...urls.filter((u) => !up.includes(u))];
}

function tcpReachable(base: string, ms: number): Promise<boolean> {
  let host: string; let port: number;
  try {
    const u = new URL(base);
    host = u.hostname.replace(/^\[|\]$/g, '');
    port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch { return Promise.resolve(false); }
  return new Promise((resolve) => {
    const sock = createConnection({ host, port });
    const done = (ok: boolean) => { clearTimeout(t); sock.destroy(); resolve(ok); };
    const t = setTimeout(() => done(false), ms);
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function connectFailed(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && ['ConnectionRefused', 'ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'FailedToOpenSocket'].includes(code);
}

/**
 * Run `go` against each address in try order until one answers. `canResend`
 * says whether this call's body can still be sent again (a stream that has
 * not been read). Throws the last error when no address answered.
 */
async function withFailover(c: Conf, idempotent: boolean, canResend: () => boolean, go: (base: string) => Promise<Response>, stopped: () => boolean = () => false): Promise<Response> {
  const many = c.urls.length > 1;
  const order = sfsTryOrder(c.urls);
  let last: unknown = new Error('no address');
  for (let i = 0; i < order.length; i++) {
    const base = order[i]!;
    const final = i === order.length - 1;
    if (many && !final && Date.now() - (okAt.get(base) ?? 0) > SFS_PROBE_FRESH_MS && !(await tcpReachable(base, SFS_PROBE_MS))) {
      downUntil.set(base, Date.now() + SFS_DOWN_MS);
      console.warn(`[sharedfs-files] ${base} did not accept a connection; trying the next file API address`);
      continue;
    }
    try {
      const res = await go(base);
      okAt.set(base, Date.now());
      downUntil.delete(base);
      return res;
    } catch (e) {
      last = e;
      // The caller stopped it: not this address's fault, and no other address is tried.
      if (!many || stopped()) throw e;
      downUntil.set(base, Date.now() + SFS_DOWN_MS);
      if (final || !canResend() || !(connectFailed(e) || idempotent)) throw e;
      console.warn(`[sharedfs-files] ${base} failed (${(e as Error)?.message ?? e}); trying the next file API address`);
    }
  }
  throw last;
}

/**
 * A request body that can be offered to several addresses: each attempt gets
 * its own stream over one reader of `src`, and the body can be resent while
 * no attempt has read from it (Bun reads it only once connected, and each attempt
 * connects afresh: call() never offers it a pooled connection).
 */
function resendable(src: ReadableStream<Uint8Array>) {
  const reader = src.getReader();
  let started = false;
  return {
    started: () => started,
    stream(deadline: { touch(): void }): ReadableStream<Uint8Array> {
      return new ReadableStream<Uint8Array>({
        async pull(ctl) {
          started = true;
          const { done, value } = await reader.read();
          if (done) ctl.close(); else { deadline.touch(); ctl.enqueue(value); }
        },
        cancel(reason) { if (started) return reader.cancel(reason); },
      }, { highWaterMark: 0 });
    },
    release() { if (!started) reader.cancel().catch(() => {}); },
  };
}

export function sharedfsFilesConfigured(): boolean { return conf() !== null; }

/** Whether the file API answers its health check within `ms` (false when not configured). */
export async function sharedfsFilesReachable(ms = 10_000): Promise<boolean> {
  const c = conf();
  if (!c) return false;
  try {
    const res = await withFailover(c, true, () => true, (base) => fetch(`${base}/healthz`, { signal: AbortSignal.timeout(ms), ...sharedfsTlsFor(base) }));
    await res.body?.cancel().catch(() => {});
    return res.ok;
  } catch {
    return false;
  }
}

/** Codes the file API answers with that are the caller's to see; anything else is a public word only. */
const PASS = new Set([
  'path_not_found', 'not_a_directory', 'is_a_directory', 'is_a_symlink', 'path_exists', 'not_empty', 'precondition_failed',
  'bad_request', 'range_not_satisfiable', 'too_many_entries', 'read_point_gone', 'sharedfs_writers_full',
  'snapshot_exists', 'snapshot_not_found', 'volume_exists', 'fork_refused', 'log_trimmed', 'conversion_busy', 'incomplete_listing',
]);

type CallInit = {
  body?: ReadableStream<Uint8Array> | Uint8Array; headers?: Record<string, string>;
  /**
   * How long the call may go without progress. Until the answer's headers
   * arrive, a streamed request body's every chunk starts it again: a large
   * upload from a slow client is bounded by its stalls, not by its length.
   */
  timeoutMs?: number;
  /**
   * The answer's body is the caller's (a file read streamed to a client): the
   * timer stops at the headers. A 1.5 GB read at 1 MB/s takes 25 minutes; a
   * timer over the whole body cut it at 10 (AbortSignal.timeout(600_000)),
   * and the client saw a short body. A stalled read is ended by the client
   * socket's idle timeout (server.ts idleTimeout), which cancels this fetch.
   */
  streamAnswer?: boolean;
  /** The caller's stop (CallOpts.signal). */
  signal?: AbortSignal;
};

/** A timer that aborts `ctl` after `ms` without a touch(). stop() ends it. */
function progressDeadline(ctl: AbortController, ms: number) {
  let timer = setTimeout(() => ctl.abort(), ms);
  return {
    touch() { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), ms); },
    stop() { clearTimeout(timer); },
  };
}

export async function call(method: string, vol: string, op: string, q: Record<string, string | number | boolean | undefined>, init: CallInit = {}): Promise<Response> {
  const c = conf();
  // Not configured is a deployment fact (no shared volumes here), not a failing service: not counted.
  if (!c) throw new VolConflict(503, 'sharedfs_files_unavailable', 'this control plane is not connected to the Drive service; Drive files cannot be reached from here');
  const started = Date.now();
  let attempts = 0;
  let endpointIndex: number | null = null;
  let phase: 'tls_config' | 'headers' | 'response' = 'tls_config';
  let deadlineExpired = false;
  // Only the two metadata reads under diagnosis capture failures, never writes.
  const evidence = (outcome: 'unreachable' | 'busy' | 'failed', cause: 'connect' | 'deadline' | 'other', status: number | null = null, code = '') => {
    if (method !== 'GET' || (op !== 'list' && op !== 'stat')) return;
    try {
      recordMetadataFailure({ operation: op, outcome, phase, cause, elapsedMs: Date.now() - started,
        timeoutMs: init.timeoutMs ?? 60_000, attempts, endpointIndex, upstreamStatus: status,
        upstreamCode: code === 'volume_busy' || code === 'unavailable' ? code : code ? 'other' : 'empty' });
    } catch { /* diagnostics never replace the caller's error */ }
  };
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== false && v !== '') qs.set(k, v === true ? '1' : String(v));
  // A credential for this volume alone (read-only for a read); the bearer
  // still goes along for a file API that predates credentials, until every
  // metad runs with "cred" in -allow.
  const cred = mintSharedfsCred(SHAREDFS_CP_HOST, vol, method === 'GET' ? 'ro' : 'rw', SHAREDFS_CALL_CRED_TTL_S);
  const stream = init.body instanceof ReadableStream ? resendable(init.body) : null;
  // The timer of the attempt that answered (each attempt has its own).
  const cur: { d: ReturnType<typeof progressDeadline> | null } = { d: null };
  let res: Response;
  try {
    res = await withFailover(c, method === 'GET', () => !stream?.started(), (base) => {
      attempts++;
      endpointIndex = c.urls.indexOf(base);
      phase = 'tls_config';
      deadlineExpired = false;
      const tlsOpt = sharedfsTlsFor(base); // throws for an https:// address without pins, before anything starts
      phase = 'headers';
      const ctl = new AbortController();
      const attempt = progressDeadline(ctl, init.timeoutMs ?? 60_000);
      cur.d = attempt;
      ctl.signal.addEventListener('abort', () => { deadlineExpired = !init.signal?.aborted; }, { once: true });
      const stop = () => ctl.abort();
      if (init.signal?.aborted) stop();
      init.signal?.addEventListener('abort', stop, { once: true });
      const body = stream ? stream.stream(attempt) : init.body as Uint8Array | undefined;
      return fetch(`${base}/v1/volumes/${encodeURIComponent(vol)}/${op}?${qs}`, {
        method, body,
        headers: { authorization: `Bearer ${c.token}`, ...(cred ? { 'x-sfs-access': cred.token } : {}), ...(init.headers ?? {}) },
        signal: ctl.signal,
        ...tlsOpt,
        // A streamed upload rides a connection of its own. Reusing a pooled one is how an upload
        // lost its failover: a socket left from an earlier call to an address that has since gone
        // away takes the body, then resets, which reads as a write that address may have received
        // (not resent). A fresh connect to that address is refused before any byte, and the upload
        // goes to the next one.
        ...(stream ? { keepalive: false } : {}),
        // a streamed request body
        ...(stream ? { duplex: 'half' } : {}),
      } as RequestInit).catch((e) => { attempt.stop(); throw e; })
        .finally(() => init.signal?.removeEventListener('abort', stop));
    }, () => init.signal?.aborted === true);
  } catch (e) {
    cur.d?.stop();
    stream?.release();
    if (init.signal?.aborted) {
      recordSfsCall('stopped');
      throw new VolConflict(503, 'unavailable', 'the call was stopped by its caller');
    }
    recordSfsCall('unreachable');
    evidence('unreachable', deadlineExpired ? 'deadline' : connectFailed(e) ? 'connect' : 'other');
    throw new VolConflict(503, 'unavailable', 'the Drive service could not be reached; try again');
  }
  phase = 'response';
  // A JSON answer is read under the same timer, started again at its headers.
  if (res.ok && init.streamAnswer) cur.d?.stop(); else cur.d?.touch();
  if (res.ok) { recordSfsCall('ok'); return res; }
  let b: any = null;
  try { b = await res.json(); } catch { /* not json */ }
  const code = typeof b?.code === 'string' ? b.code : '';
  // The volume's byte quota (metad ENOSPC): block's refusal for a full volume.
  if (code === 'volume_full') {
    recordSfsCall('ok');
    throw new VolConflict(403, 'quota_exceeded', 'the volume is full: it holds as many bytes as its size allows. Remove files or use another volume', { limit: 'bytes', scope: 'volume' });
  }
  // The volume's metadata service is backed up on it: a fast refusal, retryable.
  if (code === 'volume_busy') {
    recordSfsCall('busy');
    evidence('busy', 'other', res.status, code);
    const retryAfter = typeof b?.retry_after === 'number' && b.retry_after > 0 ? b.retry_after : 2;
    throw new VolConflict(503, 'unavailable', 'the volume is busy; try again shortly', { retryable: true, retry_after: retryAfter });
  }
  if (PASS.has(code)) {
    recordSfsCall('ok');
    const { code: _c, error, ...extra } = b;
    throw new VolConflict(res.status, code, String(error ?? code), extra);
  }
  if (res.status === 401) console.warn('[sharedfs-files] the file API refused the token (PT_SHAREDFS_FILES_TOKEN)');
  recordSfsCall('failed');
  evidence('failed', deadlineExpired ? 'deadline' : 'other', res.status, code);
  throw new VolConflict(503, 'unavailable', 'the Drive service could not complete the request; try again');
}

const json = async <T>(r: Promise<Response>): Promise<T> => (await r).json() as Promise<T>;

// Read the current token BEFORE proving ownership. Even an open → open
// transition advances the token, invalidating delayed calls from prior owners.
export async function sfsConversionFence(vol: string, frozen: boolean, checkLease: () => Promise<boolean>): Promise<void> {
  type Fence = { token: string; frozen: boolean };
  const op = 'conversion-fence';
  const prior = await json<Fence>(call('GET', vol, op, {}));
  if (typeof prior?.token !== 'string' || typeof prior.frozen !== 'boolean') throw new Error('invalid shared volume fence');
  if (!await checkLease()) throw new Error('the volume move lease was lost before fencing');
  const next = await json<Fence>(call('POST', vol, op, { expected: prior.token, state: frozen ? 'frozen' : 'open' }));
  if (!next?.token || next.token === prior.token || next.frozen !== frozen) throw new Error('shared volume fence change was not confirmed');
}

export const sfsFiles: SfsFiles = {
  async head(vol) { return (await json<{ stamp: string | null }>(call('GET', vol, 'head', {}))).stamp; },
  async list(vol, q) {
    const r = await json<SfsList>(call('GET', vol, 'list', { path: q.path || '/', at: q.at, recursive: q.recursive, conversion: q.conversion, max: q.max, limit: q.limit, cursor: q.cursor }, { timeoutMs: 300_000 }));
    // An empty folder lists as "entries": null (metad's nil slice): no entries.
    return { ...r, entries: r.entries ?? [] };
  },
  stat(vol, path, at) { return json(call('GET', vol, 'stat', { path, at })); },
  read(vol, path, q = {}) { return call('GET', vol, 'read', { path, at: q.at, off: q.off, len: q.len }, { timeoutMs: 600_000, streamAnswer: true }); },
  put(vol, path, body, o = {}) {
    return json(call('PUT', vol, 'file', { path, if: o.if, mtime_ms: o.mtimeMs && o.mtimeMs > 0 ? Math.floor(o.mtimeMs) : undefined, mode: o.mode !== undefined ? o.mode.toString(8) : undefined, mkdirs: o.mkdirs }, {
      body, timeoutMs: 600_000, signal: o.signal,
      headers: { 'content-type': 'application/octet-stream', ...(o.size !== undefined ? { 'content-length': String(o.size) } : {}) },
    }));
  },
  mkdir(vol, path, a = {}, o = {}) {
    return json(call('POST', vol, 'mkdir', { path, mode: a.mode !== undefined ? (a.mode & 0o7777).toString(8) : undefined, mtime_ms: a.mtimeMs && a.mtimeMs > 0 ? Math.floor(a.mtimeMs) : undefined }, { signal: o.signal }));
  },
  symlink(vol, path, target, mtimeMs, o = {}) {
    return json(call('POST', vol, 'symlink', { path, target, mtime_ms: mtimeMs && mtimeMs > 0 ? Math.floor(mtimeMs) : undefined }, { signal: o.signal }));
  },
  move(vol, src, dst, overwrite) { return json(call('POST', vol, 'move', { src, dst, overwrite })); },
  setattr(vol, path, a) {
    return json(call('POST', vol, 'attr', { path, mode: a.mode ? (a.mode & 0o7777).toString(8) : undefined, mtime_ms: a.mtimeMs && a.mtimeMs > 0 ? Math.floor(a.mtimeMs) : undefined }));
  },
  remove(vol, path, recursive, o = {}) { return json(call('DELETE', vol, o.expected ? 'file-if' : 'file', { path, recursive, expected: o.expected }, { signal: o.signal })); },
};

/** A file's content as format 2 pieces of the org's store: the body the file API's adopt takes (the gateway's pieces read). */
export type FilePieces = { size: number; refs: unknown[]; spans: unknown[]; blocks?: string[] };

/**
 * Create (or replace) the file at `path` whose content is `pieces`, already
 * in the store of `org`: metad names them and stores no file byte again
 * (hosts/sharedfs/internal/fileapi format2.go, metad adopt.go). Answers the
 * entry, as a put does.
 */
export function sfsAdopt(vol: string, path: string, pieces: FilePieces, o: CallOpts & { org: string; mtimeMs?: number; mode?: number; mkdirs?: boolean }): Promise<{ entry: SfsEntry; stamp: string | null }> {
  return json(call('POST', vol, 'adopt', {
    path, org: o.org, mtime_ms: o.mtimeMs && o.mtimeMs > 0 ? Math.floor(o.mtimeMs) : undefined,
    mode: o.mode !== undefined ? o.mode.toString(8) : undefined, mkdirs: o.mkdirs,
  }, { body: new TextEncoder().encode(JSON.stringify(pieces)), timeoutMs: 600_000, signal: o.signal, headers: { 'content-type': 'application/json' } }));
}

/**
 * A shared volume's counters as the metadata service keeps them: inodes
 * (files, folders and links, the root left out), logical bytes (the sizes of
 * its files), stored bytes (each distinct chunk once; the logical bytes when
 * not measured yet: stored_exact false) and its byte quota (max, absent = none).
 */
export type SfsMeter = {
  files: number; bytes: number; stored: number; stored_exact: boolean; stored_at?: number; max?: number; exists: boolean;
  /** A fork: `stored` leaves out what it shares with the volume it was forked from (billed there). */
  fork?: boolean;
  /** Volumes above it in its fork chain, and the depth that takes no more forks. */
  depth?: number; max_depth?: number;
  /** The volume's head stamp (absent for a volume never written). */
  head?: string;
};

async function usageFetch(path: string, init: RequestInit, timeoutMs: number, extra: Record<string, string> = {}): Promise<any> {
  const c = conf();
  // Not configured is a deployment fact (no shared volumes here), not a failing service: not counted.
  if (!c) throw new VolConflict(503, 'sharedfs_files_unavailable', 'this control plane is not connected to the Drive service');
  let res: Response;
  try {
    // Both usage calls are idempotent (a read; quotas set to given values), so any failure moves on.
    res = await withFailover(c, true, () => true, (base) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json', ...extra }, signal: AbortSignal.timeout(timeoutMs), ...sharedfsTlsFor(base) }));
  } catch {
    recordSfsCall('unreachable');
    throw new VolConflict(503, 'unavailable', 'the Drive service could not be reached; try again');
  }
  if (!res.ok) {
    recordSfsCall('failed');
    throw new VolConflict(503, 'unavailable', `the Drive service answered ${res.status}`);
  }
  recordSfsCall('ok');
  return res.json();
}

/** One shared volume's counters (two key reads at the metadata service). */
export async function sfsMeter(vol: string, timeoutMs = 3_000): Promise<SfsMeter> {
  // the volume's read credential: a file API that requires one ("cred" in -allow) refuses the bearer alone
  const cred = mintSharedfsCred(SHAREDFS_CP_HOST, vol, 'ro', SHAREDFS_CALL_CRED_TTL_S);
  return usageFetch(`/v1/volumes/${encodeURIComponent(vol)}/usage`, { method: 'GET' }, timeoutMs, cred ? { 'x-sfs-access': cred.token } : {});
}

/**
 * Set each named volume's byte quota (max_bytes; omitted = left as it is, 0 =
 * no room; no_limit = none) and org (whose store of the block volumes holds its chunks; a
 * volume's org never changes) and read every volume's counters, in one call.
 * org_write_ops sets the org's write budget at the service (ops/s; 0 = its default). A volume the service
 * could not answer for is in `errors`.
 */
export async function sfsMeterBatch(items: Array<{ id: string; max_bytes?: number; no_limit?: boolean; org?: string; org_write_ops?: number }>): Promise<{ volumes: Record<string, SfsMeter>; errors: Record<string, string> }> {
  const r = await usageFetch('/v1/usage', { method: 'POST', body: JSON.stringify({ volumes: items }) }, 60_000);
  return { volumes: r?.volumes ?? {}, errors: r?.errors ?? {} };
}

/**
 * The public listing shape (vol/listEntry.ts) of a shared-volume entry, with
 * its version (the read ETag, the If-Match a write names): equal versions are
 * the same bytes, so a mount (clients/ptfs) keeps a file's cached bytes while
 * the version stays.
 */
export function sfsEntryOut(e: SfsEntry) {
  return {
    path: e.path, type: e.type, size: Number(e.size ?? 0), mtime: Number(e.mtime ?? 0), mode: Number(e.mode ?? 0), uid: 0, gid: 0,
    ...(e.symlink_target ? { symlink_target: e.symlink_target } : {}),
    ...(e.fp ? { version: e.fp } : {}),
  };
}

/**
 * A listing cursor pins the stamp its first page read, so every later page
 * lists the same state: `s.<stamp>.<base64url of the file API's cursor>`.
 */
export function pinSfsCursor(stamp: string | null, cursor: string | null): string | null {
  if (!cursor) return null;
  return `s.${stamp ?? ''}.${Buffer.from(cursor, 'utf8').toString('base64url')}`;
}

export function unpinSfsCursor(c: string | undefined): { stamp: string | undefined; cursor: string } | null {
  if (!c) return null;
  const m = /^s\.([0-9a-f]{20})?\.([A-Za-z0-9_-]*)$/.exec(c);
  if (!m) throw new VolConflict(400, 'bad_request', 'cursor is not one this listing returned');
  return { stamp: m[1] || undefined, cursor: Buffer.from(m[2]!, 'base64url').toString('utf8') };
}

/** A usable Range ("bytes=a-b" | "bytes=a-") as the file API's off/len; a suffix range reads the whole file. */
export function sfsRange(r: string | undefined): { off: number; len?: number } | null {
  const m = r ? /^bytes=(\d+)-(\d*)$/.exec(r) : null;
  if (!m) return null;
  const off = Number(m[1]);
  return m[2] ? { off, len: Number(m[2]) - off + 1 } : { off };
}

/** The most entries a usage walk reads; a bigger volume answers its size as unknown. */
export const SFS_USAGE_MAX_ENTRIES = 20_000;
const USAGE_TTL_MS = 15_000;
const USAGE_CACHE_MAX = 1_000;
export type SfsUsage = { used_bytes: number | null; file_count: number | null; last_change_at: string | null; too_large: boolean };
const usageCache = new Map<string, { at: number; v: Promise<SfsUsage> }>();

/**
 * What a shared volume holds now: the bytes of its files, how many there are,
 * and when anything in it last changed (the newest mtime of any entry or the
 * root). Read from one recursive listing of the head, so it is exact; a
 * volume past SFS_USAGE_MAX_ENTRIES answers nulls with too_large. Kept for a
 * few seconds per volume, so a page that polls it costs one walk.
 */
export function sharedfsUsage(vol: string, files: SfsFiles = sfsFiles): Promise<SfsUsage> {
  const hit = usageCache.get(vol);
  if (hit && Date.now() - hit.at < USAGE_TTL_MS) return hit.v;
  const v = (async (): Promise<SfsUsage> => {
    const root = files.stat(vol, '/').then((r) => Number(r.entry.mtime ?? 0)).catch(() => 0);
    let list: SfsList;
    try {
      list = await files.list(vol, { path: '/', recursive: true, max: SFS_USAGE_MAX_ENTRIES });
    } catch (e) {
      if (e instanceof VolConflict && e.code === 'too_many_entries') return { used_bytes: null, file_count: null, last_change_at: null, too_large: true };
      throw e;
    }
    let bytes = 0, count = 0, newest = await root;
    for (const e of list.entries) {
      if (e.type === 'file') { bytes += Number(e.size ?? 0); count++; }
      newest = Math.max(newest, Number(e.mtime ?? 0));
    }
    return { used_bytes: bytes, file_count: count, last_change_at: newest > 0 ? new Date(newest).toISOString() : null, too_large: false };
  })();
  usageCache.set(vol, { at: Date.now(), v });
  v.catch(() => { if (usageCache.get(vol)?.v === v) usageCache.delete(vol); });
  if (usageCache.size > USAGE_CACHE_MAX) usageCache.delete(usageCache.keys().next().value!);
  return v;
}
