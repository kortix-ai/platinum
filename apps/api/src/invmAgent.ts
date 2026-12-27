// In-VM agent client over Cloud Hypervisor's vsock unix socket.
// CH exposes one unix socket per VM at /var/platinum/data/vms/<sandboxId>/vsock.sock.
// We dial it, speak CH's `CONNECT <port>\n` handshake, then run our framed
// JSON RPC. Replaces the old TCP-on-the-bridge path (security: the in-VM
// agent is no longer reachable from anything on pt-br0).
//
// Wire protocol (matches invm-agent/main.go):
//   request:  4-byte big-endian length || JSON body
//   response: 4-byte big-endian length || JSON body
// For read_file/write_file the body bytes follow the JSON header inline.

import { connect, type Socket } from "node:net";
import { caChangeWatch } from './vsockCaWatch';
import { vsockCaPath } from './vsockCa';
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { db } from "./db/client";
import { sandboxes, hosts } from "./db/schema";
import { myDatacenters } from "./regions";
import { sql as sqlExpr } from "drizzle-orm";
import {
  retryWhileHostAgentRestarts,
  RESTART_RETRY_BUDGET_MS,
  RESTART_RETRY_DELAY_MS,
} from "./hostAgentRestartRetry";
import { acquireBodyBudget, BodyBudgetExhausted, BODY_BUDGET_WAIT_MS } from "./bodyBudget";
import { execOutputBusy, ExecOutputBusy, takeLargeStream } from "./execReplyBudget";
import { EXEC_REPLY_MIN_BYTES_PER_S, EXEC_REPLY_RATE_WINDOW_MS } from "./execReplyLimits";
import { ExecReplyCut, ExecReplyInvalid, ExecReplyScanner, type ExecReplyHead } from "./api/execLargeReply";

const GUEST_PORT = 18047;
// A local vsock session must not let Node's flowing-mode `data` listener turn
// an unread guest response into an unbounded array of Buffers.  Reads below
// resume only while a caller has asked for bytes; one Node high-water chunk is
// the most that can remain after it pauses again.
export const VSOCK_SESSION_BUFFER_BYTES = 256 * 1024;
const MAX_STREAM_RPC_ACK_BYTES = 64 * 1024;
/** A guest RPC reply this size or under takes no body budget (readRpcReply). */
export const RPC_REPLY_FREE_BYTES = 1024 * 1024;
/** The host agent's own frame cap, which keeps exec's 16 MiB output promise (docs/exec.md). */
export const MAX_RPC_REPLY_BYTES = 16 * 1024 * 1024;

/**
 * A guest RPC reply over the frame cap every layer holds it to: the host
 * agent's /v1/vsock-rpc (vsockrpc.go answers 502 "oversized framed reply N"),
 * readRpcReply below, and a local session's readJSON. The guest DID answer, and
 * its answer does not fit, so asking again gets the same answer: a caller must
 * refuse it as too large for one call, never as "the host did not answer, retry"
 * (prod 2026-11-16: GET /files/list of ~80k long names answered 503 unavailable
 * on every try). `bytes` is the frame the guest sent, when it is known. The
 * message is the text these sites always threw, so anything matching on it
 * (pingInvm) reads it as before.
 */
export class RpcReplyTooLarge extends Error {
  readonly code = 'reply_too_large';
  constructor(message: string, public readonly bytes: number | null, public readonly maxBytes: number = MAX_RPC_REPLY_BYTES) {
    super(message);
    this.name = 'RpcReplyTooLarge';
  }
}

/** The host agent's refusal of a guest frame over its cap, as vsockrpc.go's http.Error writes it.
 *  A host asked for a larger cap (x-pt-max-reply-bytes) names the cap it held the frame to: " > <cap>". */
const HOST_OVERSIZED_REPLY = /\boversized framed reply (\d+)(?: > (\d+))?/;
/** The host agent's bound on large replies (vsockrpc_largereply.go), refused before its 200: "... N of M streaming ...; the command ran". */
const HOST_LARGE_STREAMS_BUSY = /\blarge reply streams busy: (\d+) of (\d+)\b/;

/**
 * The most any layer returns for one exec, whatever an org asks for: config.ts
 * EXEC_OUTPUT_MAX_MIB, the host agent's maxLargeReplyBytes and the guest's
 * execOutputCeilingBytes hold the same number.
 */
export const EXEC_REPLY_CEILING_BYTES = 256 * 1024 * 1024;

/**
 * An exec reply over 16 MiB, for an org allowed one (execInvmLargeReply),
 * passed through as it arrives: never held whole, never parsed into strings
 * (that cost ~4x its size). `body` is the guest's JSON reply exactly as framed,
 * chunk by chunk as it is read (pull it, and the host and the guest send
 * more), validated as it goes (ExecReplyScanner): it errors with ExecReplyCut
 * or ExecReplyInvalid when the reply is cut off or turns invalid. Cancelling it
 * stops the host and the guest. `head` resolves to its `ok` and `error` once it
 * has ended well. While it is open it holds one of its org's and this
 * process's large-stream slots (execReplyBudget.ts).
 */
export type StreamedExecReply = {
  kind: 'streamed-exec-reply';
  /** The frame's length, in bytes. */
  bytes: number;
  body: ReadableStream<Uint8Array>;
  head: Promise<ExecReplyHead>;
};
export function isStreamedExecReply(r: unknown): r is StreamedExecReply {
  return (r as StreamedExecReply | null)?.kind === 'streamed-exec-reply';
}
/** Per call: the reply cap the host and guest are asked to hold this RPC to (over 16 MiB), and whose call it is (its slots are the org's). */
type LargeRpc = { maxBytes: number; org: string };

/** Validation runs in slices this size, the event loop let through between them. */
const VALIDATE_SLICE_BYTES = 256 * 1024;
const yieldToLoop = () => new Promise<void>((r) => setImmediate(r));

const LARGE_CHUNK_BYTES = 1024 * 1024;
const EMPTY = new Uint8Array(0);

/**
 * A large frame of `n` bytes as a StreamedExecReply. `read(max)` gives the
 * frame's next bytes (null when its source has ended); `stop(reason)` ends the
 * source (also once the frame is whole). `lead` is what was read past the
 * frame's length already.
 *
 * Its stream slot (execReplyBudget.ts) is taken first, before anything past
 * the length is read: at once, or never. With none free it throws
 * ExecOutputBusy and stops the source, so the host and the guest stop sending
 * and nothing waits. The first chunk is then read and validated before this
 * returns (a reply invalid from its start is refused before any 200), and
 * `started()` is called. Every read is bounded: no bytes for
 * EXEC_REPLY_RATE_WINDOW_MS, or fewer than the floor over the time spent
 * waiting on them, cuts the reply (ExecReplyCut). Validation runs in
 * VALIDATE_SLICE_BYTES slices with the event loop let through between them.
 */
async function frameStream(
  n: number, read: (max: number) => Promise<Uint8Array | null>, stop: (reason?: unknown) => void, lead: Uint8Array,
  opts: { org: string; started?: () => void },
): Promise<StreamedExecReply> {
  const scan = new ExecReplyScanner();
  let have = 0;
  let pending = lead.subarray(0, Math.min(lead.length, n));
  let settled = false;
  let resolveHead!: (h: ExecReplyHead) => void;
  let rejectHead!: (e: unknown) => void;
  const head = new Promise<ExecReplyHead>((res, rej) => { resolveHead = res; rejectHead = rej; });
  head.catch(() => {});
  let release: () => void = () => {};
  const asCut = (e: unknown) => (e instanceof ExecReplyCut || e instanceof ExecReplyInvalid || e instanceof ExecOutputBusy ? e
    : new ExecReplyCut(`the command ran, but its reply was cut off after ${have} of ${n} bytes (${(e as Error)?.message ?? e})`));
  /** Ends the stream once: the slot back, the source stopped, the head settled. */
  const end = (err?: unknown) => {
    if (settled) return;
    settled = true;
    release();
    stop(err);
    if (err) rejectHead(err);
  };
  // Time spent waiting on the source, and what it gave meanwhile (the floor).
  let waited = 0;
  let waitedFor = 0;
  /** One read, never unbounded. */
  const boundedRead = async (max: number): Promise<Uint8Array | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const t0 = Date.now();
    try {
      const stall = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ExecReplyCut(
          `the command ran, but its reply stopped after ${have} of ${n} bytes (nothing for ${EXEC_REPLY_RATE_WINDOW_MS} ms)`)), EXEC_REPLY_RATE_WINDOW_MS);
      });
      const chunk = await Promise.race([read(max), stall]);
      waited += Date.now() - t0;
      waitedFor += chunk?.length ?? 0;
      const due = (EXEC_REPLY_MIN_BYTES_PER_S * waited) / 1000;
      if (waited >= EXEC_REPLY_RATE_WINDOW_MS && waitedFor < due / 2) {
        throw new ExecReplyCut(`the command ran, but its reply came at ${Math.round(waitedFor / (waited / 1000))} B/s after ${have} of ${n} bytes, below the floor`);
      }
      return chunk;
    } finally { clearTimeout(timer); }
  };
  let sinceYield = 0;
  const take = async (): Promise<Uint8Array> => {
    let chunk: Uint8Array | null = pending;
    pending = EMPTY;
    while (!chunk?.length) {
      chunk = await boundedRead(Math.min(LARGE_CHUNK_BYTES, n - have));
      if (chunk === null) throw new ExecReplyCut(`the command ran, but its reply ended after ${have} of ${n} bytes`);
    }
    if (have + chunk.length > n) chunk = chunk.subarray(0, n - have); // bytes past the frame are never passed on
    for (let o = 0; o < chunk.length; o += VALIDATE_SLICE_BYTES) {
      const slice = chunk.subarray(o, Math.min(chunk.length, o + VALIDATE_SLICE_BYTES));
      scan.push(slice);
      scan.check();
      sinceYield += slice.length;
      if (sinceYield >= VALIDATE_SLICE_BYTES) { sinceYield = 0; await yieldToLoop(); }
    }
    have += chunk.length;
    return chunk;
  };
  let first: Uint8Array | null;
  try {
    release = takeLargeStream(opts.org);
    first = await take();
  } catch (e) { const err = asCut(e); end(err); throw err; }
  opts.started?.();
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (settled) return;
      try {
        const chunk = first ?? await take();
        first = null;
        if (settled) return;
        c.enqueue(chunk);
        if (have >= n) {
          const h = scan.finish();
          c.close();
          end();
          resolveHead(h);
        }
      } catch (e) {
        const err = asCut(e);
        try { c.error(err); } catch { /* already over */ }
        end(err);
      }
    },
    cancel(reason) { end(reason instanceof Error ? reason : new ExecReplyCut('the client went away')); },
  }, { highWaterMark: 0 });
  return { kind: 'streamed-exec-reply', bytes: n, body, head };
}

/**
 * How far a failed guest RPC got, set on the error it threw. The guest answers
 * an `exec` only once the command has exited (invm-agent doExec, then the
 * frame). The host agent's /v1/vsock-rpc handler (vsockrpc.go) dials the
 * guest, writes the request, reads the reply's 4-byte header, then its body,
 * and refuses each step with its own 502 text ("vsock dial:", "vsock write:",
 * "vsock read header:", "vsock read body:"); it writes a 2xx only once it holds
 * the whole frame.
 *
 * - rpcReplyStarted: the reply had begun. The proxy path after the host's 2xx
 *   or its "vsock read body:" 502 (it had read the header), the same-box path
 *   after the guest's first byte. The command ran.
 * - rpcRequestDelivered: the request reached the guest and no reply byte came
 *   back. The host's "vsock read header:" 502 (its write had succeeded), or the
 *   same-box path once its send completed. The command may have run.
 *
 * Unmarked: the dial and the write, where nothing ran. The error is otherwise
 * untouched (same object, name, message and code), so every caller that reads
 * those reads what it always did; exec reads the marks and never sends a marked
 * command again. Not set for the proxy path's own deadline (an abort), the reply
 * cap (RpcReplyTooLarge) or the body budget's refusal (BodyBudgetExhausted). The
 * same-box session's deadline ("idle timeout") may carry one; exec's classifier
 * reads a timeout first, as it always has.
 */
const REPLY_STARTED = Symbol('rpcReplyStarted');
const REQUEST_DELIVERED = Symbol('rpcRequestDelivered');
const REQUEST_NOT_SENT = Symbol('rpcRequestNotSent');
const hasMark = (e: unknown, mark: symbol): boolean =>
  !!e && typeof e === 'object' && (e as Record<symbol, unknown>)[mark] === true;
export function rpcReplyStarted(e: unknown): boolean { return hasMark(e, REPLY_STARTED); }
export function rpcRequestDelivered(e: unknown): boolean { return hasMark(e, REQUEST_DELIVERED); }
/** The request never left this process (its session to the guest could not be opened): it cannot have run. */
export function rpcRequestNotSent(e: unknown): boolean { return hasMark(e, REQUEST_NOT_SENT); }
function markRpcError(e: unknown, mark: symbol): unknown {
  // Typed large-reply outcomes keep their own code (exec_output_busy / exec_reply_invalid / exec_reply_cut).
  if (e instanceof RpcReplyTooLarge || e instanceof BodyBudgetExhausted || e instanceof ExecOutputBusy
    || e instanceof ExecReplyInvalid || e instanceof ExecReplyCut) return e;
  if (!e || typeof e !== 'object') return Object.defineProperty(new Error(String(e)), mark, { value: true });
  try { Object.defineProperty(e, mark, { value: true }); } catch { /* a frozen error stays unmarked */ }
  return e;
}
const markReplyStarted = (e: unknown) => markRpcError(e, REPLY_STARTED);
const markRequestDelivered = (e: unknown) => markRpcError(e, REQUEST_DELIVERED);

/** vsockrpc.go's 502 after its write to the guest succeeded, before any reply byte. */
const HOST_READ_HEADER_FAILED = /^vsock read header: /;
/** vsockrpc.go's 502 after it read the reply's header: the guest had begun answering. */
const HOST_READ_BODY_FAILED = /^vsock read body: /;

// Override with PT_VM_DATA_ROOT in deployments where the host-agent jails
// its VMs somewhere other than /var/platinum/data/vms. Single-host today.
const vmDataRoot = () => process.env.PT_VM_DATA_ROOT ?? "/var/platinum/data/vms";

// ── per-host vsock-rpc routing ──
// In multi-host deployments each host runs its own vsock-rpc proxy on :18048.
// We look up the sandbox's host at request time and build the URL from the
// host's public_ip. Single-host deployments still respect PT_VSOCK_PROXY_URL.
// Cache by sandboxId for 5s — the host assignment doesn't change in normal
// operation (only on host-loss reschedule), and re-querying Postgres on every
// /exec call would be silly.
/** Thrown when a CP is asked to dial a host outside its own region. A distinct
 *  type so the router can turn it into a 421/redirect once CP→CP proxying
 *  exists, instead of a generic 500. */
export class CrossRegionDialError extends Error {
  readonly code = 'cross_region_dial';
  constructor(message: string) { super(message); this.name = 'CrossRegionDialError'; }
}

const PROXY_PORT = parseInt(process.env.PT_VSOCK_PROXY_PORT ?? "18048");
const _proxyCache = new Map<string, { url: string; hostHeartbeating: boolean; until: number }>();
const PROXY_CACHE_TTL_MS = 5000;
// One read per sandbox at a time: a caller that misses while a read is out
// waits for that read instead of sending its own (prefetchProxyRoute starts one
// as a files request arrives; the request's own dial then joins it).
const _proxyInflight = new Map<string, Promise<string>>();
async function vsockProxyURLFor(sandboxId: string): Promise<string> {
  const cached = _proxyCache.get(sandboxId);
  if (cached && cached.until > Date.now()) return cached.url;
  const pending = _proxyInflight.get(sandboxId);
  if (pending) return pending;
  const read = readProxyRoute(sandboxId).finally(() => {
    if (_proxyInflight.get(sandboxId) === read) _proxyInflight.delete(sandboxId);
  });
  _proxyInflight.set(sandboxId, read);
  return read;
}

/**
 * Start the host address read for a request about to dial this sandbox's host
 * (flags.files_fast_path, api/sandboxes.ts prefetchFilesRow), so it overlaps
 * the request's other reads instead of following them. Nothing when the
 * address is cached or the sandbox's socket is on this machine. Never throws.
 */
export function prefetchProxyRoute(sandboxId: string): void {
  if ((_proxyCache.get(sandboxId)?.until ?? 0) > Date.now() || !viaProxy(sandboxId)) return;
  vsockProxyURLFor(sandboxId).catch(() => {});
}

// forgetProxyRoute's stamp per sandbox (a global counter), so a read that was
// already out when the host moved the sandbox answers its own callers but never
// stores the address from before the move. Cleared whole past 10k entries: a
// read out across that clear stores as every read did before the stamp.
let _proxyEpoch = 0;
const _proxyForgotten = new Map<string, number>();

async function readProxyRoute(sandboxId: string): Promise<string> {
  const now = Date.now();
  const epoch = _proxyEpoch;
  // host_alive rides along on the lookup the dial already does — no extra query,
  // no extra round-trip — and is what lets a refused connection be told apart
  // from a dead box (see hostHeartbeating below). 60s matches the freshness
  // window the scheduler, /status and probation already use, and is ~3.5x the
  // longest gap a restart can open: the slowest of 72 measured prod restarts had
  // :18048 back in 11.5s and the heartbeat ticker is 5s (main.go 1309).
  const rows = await db.execute(sqlExpr`
    SELECT h.public_ip, h.internal_ip, h.region, h.proxy_via,
           (h.last_heartbeat > now() - interval '60 seconds') AS host_alive
      FROM ${sandboxes} s
      JOIN ${hosts} h ON h.id = s.host_id
     WHERE s.id = ${sandboxId}
     LIMIT 1
  `) as Array<ReadinessProxyRow>;
  return cacheProxyRow(sandboxId, rows[0], now, (_proxyForgotten.get(sandboxId) ?? 0) <= epoch);
}

export type ReadinessProxyRow = {
  public_ip: string; internal_ip: string | null; region: string | null; host_alive: boolean;
  /** hosts.proxy_via: 'public' while the leader's probe reaches this host only on its public address. */
  proxy_via?: string | null;
};

/** GET's org-scoped opening may carry the very same host inputs as the dial's
 * lookup. Only the admitted handler supplies them, and normal region/private-IP/
 * liveness checks still run. Never replace an unexpired routing cache entry. */
export function primeReadinessProxy(sandboxId: string, row: ReadinessProxyRow | null): void {
  const now = Date.now();
  if (!row || (_proxyCache.get(sandboxId)?.until ?? 0) > now) return;
  cacheProxyRow(sandboxId, row, now);
}

/** Drop the cached host address of this sandbox: the host that reported it (api/hosts.ts) moved it off running. */
export function forgetProxyRoute(sandboxId: string): void {
  _proxyCache.delete(sandboxId);
  // A read already out may answer with the address from before the move: the
  // next caller sends its own, and that read stores nothing (readProxyRoute).
  _proxyInflight.delete(sandboxId);
  if (_proxyForgotten.size >= 10_000) _proxyForgotten.clear();
  _proxyForgotten.set(sandboxId, ++_proxyEpoch);
}

/** Is this sandbox's host address cached right now ([exec-timing]: did the dial read it)? */
export function proxyRouteCached(sandboxId: string): boolean {
  return VSOCK_PROXY_URL !== '' || (_proxyCache.get(sandboxId)?.until ?? 0) > Date.now();
}

/**
 * PT_VSOCK_DIAL_PUBLIC=1: this control-plane node is not on the hosts' private network, so it dials every host's
 * public :18048 (TLS pinned to our CA, bearer-token gated, the address hosts admit per CP: setup-vsock-rpc.sh
 * PT_CP_EXTRA_IPS). us-east 2026-12-22: the second CP node in Ashburn cannot reach us-node1's 172.16.8.10 on the
 * Orangeburg VLAN; without this every exec relayed through it to that host waited 32 s for a 504. Unset = today.
 */
export function dialsPublic(): boolean { return process.env.PT_VSOCK_DIAL_PUBLIC === '1'; }

/** Which address this CP dials a host's :18048 on: its private one unless this node dials public, the host's
 *  probe moved RPC to public (proxy_via), or this process's probe found only the public path answering. */
export function proxyDialAddress(
  row: { public_ip: string; internal_ip: string | null; proxy_via?: string | null } | undefined,
  dialPublic: boolean,
  onPublicPath: (publicIp: string) => boolean,
): { hostIp: string | undefined; viaPublic: boolean } {
  const viaPublic = !!row?.internal_ip && !!row?.public_ip && row.internal_ip !== row.public_ip
    && (dialPublic || row.proxy_via === 'public' || onPublicPath(row.public_ip));
  return { hostIp: viaPublic ? row!.public_ip : (row?.internal_ip || row?.public_ip), viaPublic };
}

/** The address this process dials a host's :18048 on (proxyDialAddress with this node's setting and probe): for
 *  callers that build their own URL from a hosts row, such as the volume gateway (vol/gateway.ts). */
export function hostDialIp(row: { public_ip: string; internal_ip: string | null; proxy_via?: string | null } | undefined): string | undefined {
  return proxyDialAddress(row, dialsPublic(), (ip) => publicPathHosts.has(ip)).hostIp;
}

function cacheProxyRow(sandboxId: string, row: ReadinessProxyRow | undefined, now: number, store = true): string {
  // A CP dials ONLY hosts in its own region. Refuse loudly rather than build a
  // URL we should never open.
  //
  // Why refuse instead of allowing a slow path: the dial prefers the host's
  // PRIVATE address, and private ranges are per-region. A US CP resolving an EU
  // sandbox would build https://172.16.4.3:18048 and reach whatever answers on
  // 172.16.4.3 *in the US* — a live US host, not a timeout. Silently talking to
  // the wrong machine is far worse than an error, and the two other guards
  // (per-host nft allowlist, disjoint ranges) are defence in depth, not a
  // substitute for not trying.
  //
  // No-op in a single-region fleet: myDatacenters() is null until PT_REGION is
  // set, so this cannot fire today.
  const dcs = myDatacenters();
  const hostRegion = row?.region ?? null;
  if (dcs && hostRegion && !dcs.includes(hostRegion)) {
    throw new CrossRegionDialError(
      `sandbox ${sandboxId} lives on a host in '${hostRegion}', which this control plane ` +
      `(datacenters: ${dcs.join(',')}) does not serve — the request must be routed to that ` +
      `region's control plane, not dialled from here`,
    );
  }
  // Prefer the host's private-network IP when present (lower latency, no public
  // egress, traffic isolated off the public internet). Falls back to public_ip
  // when no private network is configured, so non-PN deployments are unchanged.
  // ...unless the private path is down and the public one answers (see
  // publicPathHosts below): then RPC follows the probe onto the public address.
  const { hostIp, viaPublic } = proxyDialAddress(row, dialsPublic(), (ip) => publicPathHosts.has(ip));
  if (!row || !hostIp) {
    // Fall back to the legacy single-host env. Useful before the sandbox row
    // exists (rare race) or in single-host dev setups.
    if (VSOCK_PROXY_URL) return VSOCK_PROXY_URL;
    throw new Error(`vsock proxy URL: no host for sandbox ${sandboxId}`);
  }
  const url = `https://${hostIp}:${PROXY_PORT}`;
  // Fail OPEN: only a definite false disables the restart retry. An absent or
  // unexpected value means we did not learn anything about the host, and the
  // retry — which is safe on this error by construction — is the right default.
  if (store) _proxyCache.set(sandboxId, { url, hostHeartbeating: row.host_alive !== false, until: now + PROXY_CACHE_TTL_MS });
  return url;
}

/** Was this sandbox's host heartbeating as of the lookup vsockProxyURLFor just
 *  did? Unknown (legacy PT_VSOCK_PROXY_URL path, no host row) reads as yes. */
export function hostHeartbeating(sandboxId: string): boolean {
  return _proxyCache.get(sandboxId)?.hostHeartbeating ?? true;
}

// Same lookup as vsockProxyURLFor but returns just the hostname — used by the
// terminal WS bridge which speaks raw TLS to the host-agent (not via fetch).
export async function vsockProxyHostFor(sandboxId: string): Promise<string | null> {
  const url = await vsockProxyURLFor(sandboxId).catch(() => '');
  if (!url) return null;
  try { return new URL(url).hostname; } catch { return null; }
}

// Proxy-vs-local decision, per sandbox. PT_VSOCK_PROXY_URL still forces the
// proxy (legacy single-host toggle). Without it, dial the local unix socket
// only when CH's per-VM socket actually exists on this box (same-box layout);
// otherwise route via the per-host HTTPS proxy (vsockProxyURLFor's DB lookup).
// Previously the local path was unconditional whenever the env var was unset,
// so a CP on a separate machine from its sandbox hosts dialed a nonexistent
// local path — `connect ENOENT …/vsock.sock` on every exec/file op, and the
// reconciler's ping misread the same ENOENT as 'guest-dead'.
function viaProxy(sandboxId: string): boolean {
  if (VSOCK_PROXY_URL) return true;
  return !existsSync(join(vmDataRoot(), sandboxId, "vsock.sock"));
}

type ExecResult = {
  ok: boolean; stdout?: string; stderr?: string; exit_code?: number; error?: string;
  /** A guest asked for max_output_bytes answers this instead of output past it (invm-agent execCapped). */
  output_too_large?: boolean; output_bytes?: number;
};

// In-flight exec counter per sandbox. The phantom-running reaper in
// reconciler.ts skips sandboxes that are mid-call (e.g. long CUDA inference,
// multi-GB pip install) — invm-agent legitimately can't answer a fresh ping
// while a heavy exec is hogging vsock.
//
// The map only answers for execs THIS process serves, and the reaper runs on
// the region leader while the exec may be served by any CP process. So a call
// that outlives the reaper's 90 s last_activity_at window also refreshes that
// column while it runs: the reaper's own query then excludes the sandbox no
// matter which process holds the call. One write per EXEC_HEARTBEAT_MS per busy
// sandbox, and none at all for calls that finish sooner.
const EXEC_HEARTBEAT_MS = 30_000;
const _inFlightExecs = new Map<string, number>();
const _execHeartbeats = new Map<string, ReturnType<typeof setInterval>>();
export function hasInFlightExec(sandboxId: string): boolean {
  return (_inFlightExecs.get(sandboxId) ?? 0) > 0;
}

function execHeartbeat(sandboxId: string): Promise<unknown> {
  return db.execute(sqlExpr`UPDATE ${sandboxes} SET last_activity_at = NOW() WHERE id = ${sandboxId}`)
    .catch((e: any) => console.warn(`[invm] exec heartbeat ${sandboxId} failed: ${e?.message ?? e}`));
}

function beginExec(sandboxId: string): () => void {
  const n = (_inFlightExecs.get(sandboxId) ?? 0) + 1;
  _inFlightExecs.set(sandboxId, n);
  if (n === 1) {
    const t = setInterval(() => { void execHeartbeat(sandboxId); }, EXEC_HEARTBEAT_MS);
    t.unref?.();
    _execHeartbeats.set(sandboxId, t);
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const c = (_inFlightExecs.get(sandboxId) ?? 1) - 1;
    if (c > 0) { _inFlightExecs.set(sandboxId, c); return; }
    _inFlightExecs.delete(sandboxId);
    const t = _execHeartbeats.get(sandboxId);
    if (t) { clearInterval(t); _execHeartbeats.delete(sandboxId); }
  };
}

/**
 * One command in the guest. Its whole reply is held to MAX_RPC_REPLY_BYTES
 * twice: by the host, which refuses a larger frame, and by the guest itself,
 * which keeps no more than that. Without a cap the guest holds all a command
 * prints until it ends, more than 4x over: 64 MiB of output, twice, in a 512 MB
 * VM restarted its agent and lost the reply. Past the cap the guest drops the
 * output, lets the command finish and says how much there was, thrown here as
 * the RpcReplyTooLarge the host's refusal is. A guest from before
 * max_output_bytes ignores it, so there only the host's cap holds.
 */
export async function execInvm(sandboxId: string, cmd: string[], timeoutMs = 30000): Promise<ExecResult> {
  const end = beginExec(sandboxId);
  try {
    const r = await rpcJSON<ExecResult>(sandboxId, { op: "exec", cmd, timeout_ms: timeoutMs, max_output_bytes: MAX_RPC_REPLY_BYTES }, timeoutMs + 2000);
    if (r?.output_too_large === true) throw guestOutputTooLarge(r, MAX_RPC_REPLY_BYTES);
    return r;
  } finally {
    end();
  }
}

/** The guest's answer in place of output over the cap it was given. */
function guestOutputTooLarge(r: ExecResult, cap: number): RpcReplyTooLarge {
  const n = Number.isSafeInteger(r.output_bytes) ? r.output_bytes! : null;
  return new RpcReplyTooLarge(`guest: output ${n ?? '?'} bytes over the ${cap} byte cap`, n, cap);
}

/**
 * execInvm for an org whose /exec may return up to `maxReplyBytes` (more than
 * MAX_RPC_REPLY_BYTES, config.ts orgExecOutputMaxBytes). The cap goes down with
 * the call: the host agent reads it from x-pt-max-reply-bytes and the guest from
 * max_output_bytes, and each holds the reply to it or to its own ceiling,
 * whichever is lower. A host or guest that predates them ignores both and holds
 * the reply to 16 MiB, which comes back as the usual RpcReplyTooLarge.
 *
 * A reply at or under 16 MiB is parsed as execInvm's is. A larger one comes back
 * as a StreamedExecReply, passed through as it arrives. Throws RpcReplyTooLarge
 * with `maxBytes` the cap that refused the reply, ExecOutputBusy when a bound
 * on large streams (the org's, this process's, the host's) refused the reply,
 * ExecReplyInvalid and ExecReplyCut: all once the command has run (never to
 * be sent again).
 */
export async function execInvmLargeReply(
  sandboxId: string, cmd: string[], timeoutMs: number, maxReplyBytes: number, org: string,
): Promise<ExecResult | StreamedExecReply> {
  const cap = Math.min(maxReplyBytes, EXEC_REPLY_CEILING_BYTES);
  if (cap <= MAX_RPC_REPLY_BYTES) return execInvm(sandboxId, cmd, timeoutMs);
  const end = beginExec(sandboxId);
  try {
    const r = await rpcJSON<ExecResult | StreamedExecReply>(
      sandboxId, { op: "exec", cmd, timeout_ms: timeoutMs, max_output_bytes: cap }, timeoutMs + 2000, { maxBytes: cap, org });
    if (!isStreamedExecReply(r) && r?.output_too_large === true) throw guestOutputTooLarge(r, cap);
    return r;
  } finally {
    end();
  }
}

/**
 * One guest operation for the platform's own upkeep, which nobody asked for: it says nothing about whether the sandbox
 * is used, so it is no exec in flight to the reaper (hasInFlightExec) and never activity, however long it takes. Asked
 * once, answered within `deadlineMs` of now or not at all: finding the host counts, and one whose agent restarts is not
 * waited for. A caller that has just read the host's row gives it: then nothing is looked up, and nothing stored for others.
 */
export async function upkeepInvm<T extends { ok: boolean }>(sandboxId: string, body: { op: string; [k: string]: unknown }, deadlineMs: number, host?: ReadinessProxyRow): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${body.op} ${sandboxId}: no answer in ${deadlineMs} ms`)), deadlineMs); });
  try { return await Promise.race([rpcJSON<T>(sandboxId, body, deadlineMs, undefined, { until: Date.now() + deadlineMs, host }), late]); }
  finally { clearTimeout(timer); }
}

// Tri-state ping. The reconciler must distinguish "guest is dead" from
// "I can't reach the host-agent at all", because reaping a sandbox on the
// basis of an unreachable host-agent is the wrong outcome — the guest could
// be perfectly healthy and we just lost CP→host connectivity (firewall
// rollback, TLS cert rotation, network blip). Production incident
// 2026-05-28: waw-3 missed a vsock-proxy systemd drop-in and its TLS cert
// from the CP CA bundle, every CP→waw-3:18048 packet timed out at the
// nft `ct state new drop`, and the reaper unconditionally killed every
// idle sandbox at t+3-4 min — including pure cold-boot kortix that had
// never been touched. The shape of the bug was bad enough that we spent a
// week blaming UFFD before finding it. Belt-and-suspenders fix below: even
// if the operational gap reopens, the reaper will not destroy data.
//
// Classification:
//   - 'alive'            invm-agent replied {ok:true}
//   - 'guest-dead'       host-agent reached, but vsock socket missing /
//                        guest not replying / corrupt frame — proof the
//                        guest side is broken
//   - 'host-unreachable' anything else: TCP timeout, TLS handshake fail,
//                        ECONNREFUSED, DNS, AbortError — CP has no signal
//                        about the guest. Caller must NOT reap.
//
// Readiness, asked LIVE instead of waited for.
//
// The host samples per-sandbox readiness inside its heartbeat, on a 30s cadence
// ("no guest RPC, so we do it inline on the same 30s cadence"). That is fine for
// a background health view and badly wrong for the question a caller actually
// asks: "can I use this sandbox yet?".
//
// Measured on prod 2026-08-05, cold-boot kortix sandbox:
//     +2.8s  state=running
//     +6.0s  guest runtime TRULY ready ({"runtimeReady":true})
//    +30.4s  the API finally reported agent_ready/runtime_ready true
// 24 seconds of pure reporting lag. Kortix polls that field, so a session that
// was usable at 6s made the user wait 30 — against ~6s on Daytona.
//
// runtimeReady/runtimeReason ride on the ping reply already (see the host's
// guestProbe in vsockclient.go), so this is the SAME data the heartbeat carries,
// just fetched on demand. Returns null when the probe could not reach the guest;
// null must read as "no opinion" so a cached verdict is never regressed by a
// transient failure.
// 2500ms, not 1200. The host's own guestProbe budgets 2s to dial + 2s to read,
// and during a cold boot the guest is busy enough that a 1.2s ceiling times out
// intermittently — the probe then returns null, we silently fall back to the 30s
// heartbeat, and the lag reappears at random. Measured on prod: 11.4s on one
// boot and 29.6s (i.e. straight back to heartbeat timing) on the very next.
// This ceiling only ever applies to a young sandbox whose readiness is pending,
// and it is spent to avoid a 30s wait.
export async function probeReadinessInvm(
  sandboxId: string,
  timeoutMs = 2500,
): Promise<{ alive: boolean; runtimeReady: boolean | null; runtimeReason: string | null } | null> {
  try {
    const r = await rpcJSON<PingReply>(sandboxId, { op: 'ping' }, timeoutMs);
    return readinessFromPing(r);
  } catch {
    return null;
  }
}

type PingReply = { ok?: boolean; runtime_ready?: boolean; runtime_reason?: string; runtimeReady?: boolean; runtimeReason?: string };

/**
 * The readiness a guest's ping reply carries. The in-VM agent sends
 * `runtime_ready` / `runtime_reason` (invm-agent main.go resp; the host's
 * heartbeat probe reads the same names, vsockclient.go), and this read
 * `runtimeReady`, which no agent sends: the on-demand probe above never
 * reported a runtime ready, and a box's runtime_ready waited for the 30 s
 * heartbeat after all. Dev 2026-11-10: a stand-in /kortix/health answering
 * {"runtimeReady":true} was reached by every ping (reads fell 1.29 s -> 80 ms)
 * and runtime_ready stayed null for 12 s of polls. camelCase is still read.
 */
export function readinessFromPing(r: PingReply | null | undefined): { alive: boolean; runtimeReady: boolean | null; runtimeReason: string | null } {
  if (!r?.ok) return { alive: false, runtimeReady: null, runtimeReason: null };
  const ready = r.runtime_ready ?? r.runtimeReady;
  return {
    alive: true,
    runtimeReady: typeof ready === 'boolean' ? ready : null,
    runtimeReason: r.runtime_reason ?? r.runtimeReason ?? null,
  };
}

// FAA bias: when in doubt, return 'host-unreachable'. A false-negative on
// reaping leaves an operator-visible "running" sandbox that ops can clean
// up manually; a false-positive destroys user state irrecoverably.
export type PingResult = 'alive' | 'guest-dead' | 'host-unreachable';

export async function pingInvm(sandboxId: string, timeoutMs = 1000): Promise<PingResult> {
  try {
    const r = await rpcJSON<{ ok: boolean }>(sandboxId, { op: "ping" }, timeoutMs);
    return r.ok ? 'alive' : 'guest-dead';
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    // Whitelist the error strings that prove the host-agent answered. Source
    // of truth for these is hosts/host-agent/cmd/host-agent/vsockrpc.go's
    // http.Error() calls in the /v1/vsock-rpc handler.
    if (msg.includes('vsock-rpc proxy 502') && (
        msg.includes('vsock dial') ||
        msg.includes('vsock write') ||
        msg.includes('vsock read') ||
        msg.includes('oversized framed reply'))) {
      return 'guest-dead';
    }
    // Local (no-proxy) path. ENOENT/ECONNREFUSED to the unix socket means
    // CH is gone; vsock CONNECT failed means CH is up but the in-guest
    // listener isn't.
    if (msg.includes('vsock.sock') && (msg.includes('ENOENT') || msg.includes('ECONNREFUSED') || msg.includes('connect timeout'))) {
      return 'guest-dead';
    }
    if (msg.includes('vsock CONNECT failed')) return 'guest-dead';
    return 'host-unreachable';
  }
}

// How long the in-VM agent holds a file request whose path is under a volume a
// pull has unmounted, waiting for the remount (volhold.go volAwaitBound). The
// file verbs' deadlines leave room for it, so the wait ends in an answer, not
// a timeout.
const GUEST_VOLUME_WAIT_MS = 10_000;

export async function statFile(sandboxId: string, path: string) {
  return await rpcJSON<{ ok: boolean; size?: number; mode?: number; is_dir?: boolean; mtime?: number; error?: string }>(
    sandboxId, { op: "stat_file", path }, 5000 + GUEST_VOLUME_WAIT_MS);
}
export async function listDir(sandboxId: string, path: string) {
  return await rpcJSON<{ ok: boolean; entries?: Array<{ name: string; size: number; mode: number; is_dir: boolean }>; error?: string }>(
    sandboxId, { op: "list_dir", path }, 5000 + GUEST_VOLUME_WAIT_MS);
}
export async function deletePath(sandboxId: string, path: string, recurse = false) {
  return await rpcJSON<{ ok: boolean; error?: string }>(sandboxId, { op: "delete_path", path, recurse }, 10000 + GUEST_VOLUME_WAIT_MS);
}
export async function mkdir(sandboxId: string, path: string, mode = 0o755) {
  return await rpcJSON<{ ok: boolean; error?: string }>(sandboxId, { op: "mkdir", path, mode }, 5000 + GUEST_VOLUME_WAIT_MS);
}

// Self-heal: invokes the invm-agent's free_temp_space sweep over vsock.
// Used by the reconciler when a sandbox's reported vmDisk.usedPct crosses
// the critical band. Conservative cleanup; safe to call repeatedly.
export async function freeTempSpaceInvm(sandboxId: string): Promise<{ ok: boolean; freed_bytes?: number; error?: string }> {
  return await rpcJSON<{ ok: boolean; freed_bytes?: number; error?: string }>(
    sandboxId, { op: "free_temp_space" }, 30000,
  );
}

// ─────────────────────── managed processes (proc_* verbs) ───────────────────────
//
// `exec` above SIGKILLs its process group the moment the RPC returns, so nothing
// it starts can outlive the call — that is why `setsid nohup … &` is the only way
// to daemonize through it, and why a long build has to hold an HTTP request open
// for its entire duration. A MANAGED process is the opposite: it is owned by the
// in-VM agent's registry, not by a socket, so the RPC that started it returns
// immediately and the process keeps running until it exits, is signalled, or the
// VM stops. Output lands in a bounded per-stream ring buffer the caller reads by
// ABSOLUTE offset, which is what makes a dropped connection recoverable.
//
// Wire contract: docs/internal/guest-proc-protocol.md. These helpers are a
// 1:1 mirror of the verbs there — same field names, same defaults — so the doc
// stays the single source of truth and this layer adds nothing but types and
// base64 decoding. rpcJSON is a generic forwarder (the host-agent proxies the
// frame verbatim and never parses `op`), so none of this needs a host-agent change.
//
// COMPATIBILITY: there is no handshake. An agent that predates these verbs
// answers `{"ok":false,"error":"unknown op: proc_start"}`, and that negative
// answer IS the version signal. Callers MUST route it to a 409 ("this template's
// guest is too old") via isUnknownOpError below — never a 500, because nothing
// is broken: the request reached a healthy guest that simply does not implement
// the verb, and a 500 would page someone for a template that needs rebuilding.

/** One registry record as `proc_list` reports it. `exit_code` is meaningless
 *  while `running` is true — the guest sends 0 for a live process, not null. */
export type ManagedProc = {
  handle: string;
  pid: number;
  cmd: string[];
  started_at: number;
  running: boolean;
  exit_code: number;
  exited_at: number;
  pty: boolean;
  timed_out: boolean;
  stdout_len: number;
  stderr_len: number;
};

/** `proc_logs` with the two base64 payloads already decoded. Every other field
 *  keeps its wire name so a reader can diff this against the protocol doc
 *  line-for-line. Offsets are ABSOLUTE byte counts since process start: pass
 *  the ones you got back as the next call's offsets and you continue exactly
 *  where you stopped. `*_dropped` is a HOLE, not a count of what you missed
 *  reading — bytes evicted from the ring before you asked for them — so the
 *  returned data starts at `offset + dropped`, and a caller that concatenates
 *  across it without saying so is silently corrupting the log it shows a human. */
export type ProcLogs = {
  ok: boolean;
  stdout: Buffer;
  stderr: Buffer;
  stdout_offset: number;
  stderr_offset: number;
  stdout_dropped: number;
  stderr_dropped: number;
  running: boolean;
  /** True only after both output pumps reached EOF. */
  drained?: boolean;
  exit_code: number;
  timed_out?: boolean;
  /** The signal that killed the process, present ONLY for a signal death — 0 is
   *  not a signal anything can be killed by, so absent and 0 would say the same
   *  thing. It is what separates a SIGTERM from a program that genuinely called
   *  exit(143), which `exit_code` alone cannot do because both are 143. */
  signal?: number;
  error?: string;
};

/** Did the guest answer "I have never heard of this verb"?
 *
 *  Matched on the `unknown op:` prefix the agent's default case emits, NOT on
 *  the verb name, so one predicate covers every proc_* / agent_* call. Anchored
 *  at the start so a process whose own stderr contains the phrase cannot be
 *  mistaken for an old agent (proc output never reaches this field, but the
 *  anchor costs nothing and removes the question). */
export function isUnknownOpError(r: { ok?: boolean; error?: string } | null | undefined): boolean {
  return !!r && r.ok === false && /^unknown op:/i.test((r.error ?? '').trim());
}

// Every proc_* RPC is a registry operation, not a workload: the guest forks (or
// looks up) and answers immediately. 15s is generous enough to absorb a cold
// guest still finishing first boot, and short enough that a wedged agent fails
// the request instead of pinning a CP request slot.
const PROC_RPC_TIMEOUT_MS = 15_000;

/** proc_start — fork a process the agent owns. Returns as soon as the fork
 *  succeeds; the process is NOT waited for.
 *
 *  Fields are sent only when the caller set them, so the guest applies its own
 *  documented defaults (cwd "/", no timeout, no PTY) rather than us re-encoding
 *  them here where they would drift the day the guest's default changes. */
export async function procStart(
  sandboxId: string,
  opts: { cmd: string[]; cwd?: string; env?: string[]; pty?: boolean; cols?: number; rows?: number; timeoutMs?: number },
  timeoutMs = PROC_RPC_TIMEOUT_MS,
): Promise<{ ok: boolean; handle?: string; pid?: number; error?: string }> {
  return await rpcJSON(sandboxId, {
    op: 'proc_start',
    cmd: opts.cmd,
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.pty !== undefined ? { pty: opts.pty } : {}),
    ...(opts.cols !== undefined ? { cols: opts.cols } : {}),
    ...(opts.rows !== undefined ? { rows: opts.rows } : {}),
    ...(opts.timeoutMs !== undefined ? { timeout_ms: opts.timeoutMs } : {}),
  }, timeoutMs);
}

/** proc_list — every record in the registry, INCLUDING exited-but-retained ones
 *  (`PT_PROC_RETAIN_SEC`, default 600s). A caller that missed the exit still
 *  finds the status and the final logs here, which is the whole point of the
 *  retention window. */
export async function procList(
  sandboxId: string,
  timeoutMs = PROC_RPC_TIMEOUT_MS,
): Promise<{ ok: boolean; procs?: ManagedProc[]; error?: string }> {
  return await rpcJSON(sandboxId, { op: 'proc_list' }, timeoutMs);
}

/** proc_logs — offset-addressed read of both ring buffers.
 *
 *  The payloads come back base64 because process output is arbitrary bytes: the
 *  legacy `exec` verb returns stdout as a JSON string, which silently replaces
 *  every invalid sequence with U+FFFD, so a caller downloading a tarball or a
 *  UTF-16 log through it gets mangled data and no error. We decode to Buffers
 *  here so the byte-exactness survives all the way to the route, which is the
 *  last place that can decide how to present it. */
export async function procLogs(
  sandboxId: string,
  handle: string,
  opts: { offset?: number; stderrOffset?: number; limit?: number } = {},
  timeoutMs = PROC_RPC_TIMEOUT_MS,
): Promise<ProcLogs> {
  const r = await rpcJSON<{
    ok: boolean; stdout?: string; stderr?: string;
    stdout_offset?: number; stderr_offset?: number;
    stdout_dropped?: number; stderr_dropped?: number;
    running?: boolean; drained?: boolean; exit_code?: number; timed_out?: boolean; signal?: number; error?: string;
  }>(sandboxId, {
    op: 'proc_logs',
    handle,
    ...(opts.offset !== undefined ? { offset: opts.offset } : {}),
    ...(opts.stderrOffset !== undefined ? { stderr_offset: opts.stderrOffset } : {}),
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
  }, timeoutMs);
  // A failed read has no payload and no offsets. Return the caller's own
  // offsets back rather than 0, so a transient error in a polling loop cannot
  // rewind the reader to the start of the ring and replay the whole log.
  if (!r.ok) {
    return {
      ok: false,
      stdout: Buffer.alloc(0), stderr: Buffer.alloc(0),
      stdout_offset: opts.offset ?? 0, stderr_offset: opts.stderrOffset ?? 0,
      stdout_dropped: 0, stderr_dropped: 0,
      running: false, exit_code: 0,
      error: r.error,
    };
  }
  return {
    ok: true,
    stdout: Buffer.from(r.stdout ?? '', 'base64'),
    stderr: Buffer.from(r.stderr ?? '', 'base64'),
    stdout_offset: r.stdout_offset ?? opts.offset ?? 0,
    stderr_offset: r.stderr_offset ?? opts.stderrOffset ?? 0,
    stdout_dropped: r.stdout_dropped ?? 0,
    stderr_dropped: r.stderr_dropped ?? 0,
    running: r.running ?? false,
    ...(r.drained !== undefined ? { drained: r.drained } : {}),
    exit_code: r.exit_code ?? 0,
    ...(r.timed_out !== undefined ? { timed_out: r.timed_out } : {}),
    ...(r.signal !== undefined ? { signal: r.signal } : {}),
  };
}

/** proc_stdin — write to the child's stdin (or, in PTY mode, to the PTY master,
 *  which is how keystrokes and control characters are delivered).
 *
 *  `closeStdin` closes the pipe AFTER writing, which is the only way to finish
 *  an EOF-terminated reader (`sort`, `cat`, a REPL fed a script). Data may be
 *  empty, so "just close it" is one call. Writing after the close is ok:false. */
export async function procStdin(
  sandboxId: string,
  handle: string,
  data: Uint8Array,
  closeStdin = false,
  timeoutMs = PROC_RPC_TIMEOUT_MS,
): Promise<{ ok: boolean; written?: number; error?: string }> {
  return await rpcJSON(sandboxId, {
    op: 'proc_stdin',
    handle,
    data: Buffer.from(data).toString('base64'),
    close_stdin: closeStdin,
  }, timeoutMs);
}

/** proc_signal — numeric signal to the process group (default) or the direct
 *  child.
 *
 *  `group` is only sent when the caller has an opinion: the guest defaults it to
 *  TRUE through a *bool, and group-true is what actually stops a shell that
 *  spawned children — signalling only the shell leaves the real work running
 *  and reparented. Encoding a default here would mean two places to change. */
export async function procSignal(
  sandboxId: string,
  handle: string,
  signal: number,
  group?: boolean,
  timeoutMs = PROC_RPC_TIMEOUT_MS,
): Promise<{ ok: boolean; error?: string }> {
  return await rpcJSON(sandboxId, {
    op: 'proc_signal',
    handle,
    signal,
    ...(group !== undefined ? { group } : {}),
  }, timeoutMs);
}

/** proc_kill — SIGKILL the group. The record is RETAINED, not deleted, so the
 *  final logs and exit code stay readable for the retention window; killing is
 *  therefore idempotent and a second call is still ok:true. */
export async function procKill(
  sandboxId: string,
  handle: string,
  timeoutMs = PROC_RPC_TIMEOUT_MS,
): Promise<{ ok: boolean; error?: string }> {
  return await rpcJSON(sandboxId, { op: 'proc_kill', handle }, timeoutMs);
}

/** proc_resize — window size for a PTY-mode process. ok:false on a non-PTY one.
 *  The legacy `pty` op hardcodes 80x24 with no resize path, which is why a
 *  browser terminal on that path renders every full-screen program wrong. */
export async function procResize(
  sandboxId: string,
  handle: string,
  cols: number,
  rows: number,
  timeoutMs = PROC_RPC_TIMEOUT_MS,
): Promise<{ ok: boolean; error?: string }> {
  return await rpcJSON(sandboxId, { op: 'proc_resize', handle, cols, rows }, timeoutMs);
}

/** proc_wait — block until the process exits or the wait times out.
 *
 *  `timed_out:true` means the WAIT timed out, NOT that the process did: the
 *  process is left running and a later call still collects its exit code. The
 *  The guest can wait longer, but the control-plane HTTP edge cannot: Bun
 *  aborts idle requests at 60s. A 55s slice leaves transport slack and SDKs
 *  spend longer budgets as consecutive waits. */
const PROC_WAIT_MAX_MS = 55_000;
export async function procWait(
  sandboxId: string,
  handle: string,
  waitMs: number,
): Promise<{ ok: boolean; running?: boolean; exit_code?: number; timed_out?: boolean; error?: string }> {
  const capped = Math.max(0, Math.min(Math.floor(waitMs), PROC_WAIT_MAX_MS));
  return await rpcJSON(sandboxId, { op: 'proc_wait', handle, timeout_ms: capped }, capped + 2000);
}

/** agent_info — the capability probe. Cheap and side-effect free.
 *
 *  `caps` is an unordered set of coarse feature tags, never a version number:
 *  branch on a tag being present, never on `agent_version` comparisons. An old
 *  agent 404s the verb itself (isUnknownOpError), and THAT is the signal that
 *  there are no proc_* verbs either. */
export async function agentInfo(
  sandboxId: string,
  timeoutMs = 5000,
): Promise<{ ok: boolean; agent_version?: string; image_sha256?: string; caps?: string[]; pid?: number; uptime_sec?: number; proc_count?: number; error?: string }> {
  return await rpcJSON(sandboxId, { op: 'agent_info' }, timeoutMs);
}

/** The upgrade is not a registry operation like the proc_* verbs: the guest
 *  hashes the staged file, runs it once to read its `--version`, copies it next
 *  to the installed agent when the two are on different filesystems, and
 *  fsyncs the directory — all before it answers. 30s covers that on a cold,
 *  busy 512 MiB box with room to spare, and still fails the request rather than
 *  pinning a CP request slot against an agent that has stopped answering. */
const AGENT_UPGRADE_TIMEOUT_MS = 30_000;

/** agent_upgrade — replace the running agent binary in place, keeping the vsock
 *  listener and every managed process alive across the handover.
 *
 *  `path` is sent VERBATIM. The staging location is the caller's business: the
 *  guest copies the staged file into the install directory itself when the two
 *  are on different filesystems, so there is no filesystem-layout knowledge for
 *  the control plane to encode here — and encoding one (a hard-coded /tmp) would
 *  be wrong for the first template that mounts /tmp somewhere else.
 *
 *  `agent_version` in the OK reply is the version of the STAGED binary, read
 *  from its own `--version` before installing: what the box is about to run, not
 *  what it is running as it answers.
 *
 *  THE FAILURE MODE THIS SIGNATURE CANNOT HIDE: the guest writes this reply and
 *  then execve()s itself, which closes the connection the reply just travelled
 *  on. A caller that sees the transport fail therefore knows NOTHING — a
 *  successful upgrade and a crashed agent look identical from here, and the only
 *  honest way to tell them apart is to ask the (new) agent afterwards with
 *  agentInfo. So treat a throw from this function as UNKNOWN, never as failure;
 *  POST /v1/sandboxes/:id/agent/upgrade does exactly that. */
export async function agentUpgrade(
  sandboxId: string,
  path: string,
  sha256: string,
  timeoutMs = AGENT_UPGRADE_TIMEOUT_MS,
): Promise<{ ok: boolean; agent_version?: string; error?: string }> {
  return await rpcJSON(sandboxId, { op: 'agent_upgrade', path, sha256 }, timeoutMs);
}

// readFile reads the file from the guest and returns its bytes as a single Uint8Array.
// Caps at MAX_BUFFERED_FILE_BYTES — for larger files, callers should add a streaming
// path (see GAPS.md).
const MAX_BUFFERED_FILE_BYTES = 256 * 1024 * 1024;

/**
 * A guest file over the most one read returns (MAX_BUFFERED_FILE_BYTES for a
 * whole-file GET /files). The guest found the file and said how big it is, so
 * this is not a missing path: GET /files answered it 404 not_found, "file too
 * large: 268435457 > 268435456" (docs verification on prod, 2026-11-16). The
 * route answers 413 file_too_large with both numbers. The message is the text
 * these sites always threw.
 */
export class FileTooLargeToRead extends Error {
  readonly code = 'file_too_large';
  constructor(public readonly size: number, public readonly maxBytes: number) {
    super(`file too large: ${size} > ${maxBytes}`);
    this.name = 'FileTooLargeToRead';
  }
}
/**
 * `admit`, when given, is asked for the bytes ABOUT to be held in memory once
 * the guest has said how big the file is and before they are read - the
 * control plane's in-memory body budget (bodyBudget.ts). The returned release
 * is handed back to the caller, who owns the buffer's lifetime.
 */
type AdmitBytes = (bytes: number) => Promise<() => void>;


// readFile-via-proxy uses the host-agent's streaming endpoint at
// /v1/vsock-rpc-stream/<sbx>. The proxy pipes the vsock socket directly to
// the HTTP response body, so we get: <4-byte BE len><JSON ack frame><raw N
// bytes>. Bun's fetch streams the body so we can decode the frame as soon as
// the first 4 bytes arrive.
/**
 * Read a /v1/vsock-rpc-stream reply: a 4-byte big-endian length, a JSON ack,
 * then a payload whose size the ack states. The ack is parsed BEFORE the body
 * is buffered so the caller's in-memory budget (bodyBudget.ts) can admit
 * exactly the bytes about to be held - the whole reason this is not
 * `await r.arrayBuffer()`.
 *
 * Prod 2026-09-15 21:58 UTC: the control plane handed over at 3.0 GB with the
 * body budget never full, because every GET /files on a split-box fleet goes
 * through this proxy path and it buffered the full reply unbudgeted - 12,635
 * reads in fourteen minutes, `external` 1.2-2.2 GB live.
 */
export async function readProxyReply<A extends { ok: boolean; error?: string }>(
  r: Response,
  bodyBytesOf: (ack: A) => number,
  admit?: AdmitBytes,
  maxBytes = MAX_BUFFERED_FILE_BYTES,
): Promise<{ ack: A; data: Uint8Array; release?: () => void }> {
  if (!r.body) throw new Error('vsock rpc proxy: no response body');
  const reader = r.body.getReader();
  let buf = new Uint8Array(0);
  let done = false;
  const fill = async (need: number) => {
    while (buf.length < need && !done) {
      const { value, done: d } = await reader.read();
      if (d) { done = true; break; }
      if (value && value.length) {
        const next = new Uint8Array(buf.length + value.length);
        next.set(buf, 0); next.set(value, buf.length);
        buf = next;
      }
    }
  };
  await fill(4);
  if (buf.length < 4) throw new Error(`short rpc reply (${buf.length}B)`);
  const n = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0, false);
  if (n > MAX_STREAM_RPC_ACK_BYTES) {
    reader.cancel().catch(() => {});
    throw new Error(`oversized streamed rpc ack ${n} > ${MAX_STREAM_RPC_ACK_BYTES}`);
  }
  await fill(4 + n);
  if (buf.length < 4 + n) throw new Error(`truncated rpc ack ${buf.length} < 4+${n}`);
  let ack: A;
  try { ack = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + n))) as A; }
  catch (e) { reader.cancel(e).catch(() => {}); throw e; }
  if (!ack.ok) { reader.cancel().catch(() => {}); throw new Error(ack.error || 'rpc failed'); }
  let size: number;
  try { size = checkedBodySize(bodyBytesOf(ack), 'ack'); }
  catch (e) { reader.cancel(e).catch(() => {}); throw e; }
  if (size > maxBytes) { reader.cancel().catch(() => {}); throw new FileTooLargeToRead(size, maxBytes); }
  let release: (() => void) | undefined;
  if (admit) {
    try { release = await admit(size); } catch (e) { reader.cancel().catch(() => {}); throw e; }
  }
  try {
    const data = new Uint8Array(size);
    let have = Math.min(size, buf.length - (4 + n));
    data.set(buf.subarray(4 + n, 4 + n + have), 0);
    buf = new Uint8Array(0);
    while (have < size) {
      const { value, done: d } = await reader.read();
      if (d) throw new Error(`truncated rpc body ${have} < ${size}`);
      if (!value) continue;
      const take = Math.min(value.length, size - have);
      data.set(value.subarray(0, take), have);
      have += take;
    }
    reader.cancel().catch(() => {});
    return { ack, data, release };
  } catch (e) { release?.(); throw e; }
}

// ── Streaming file reads ──────────────────────────────────────────────────────
//
// readFile/readProxyReply buffer the WHOLE payload in one Uint8Array and hand
// it to the route, which returns `new Response(data)`. The body budget covered
// only the vsock read: the route released it the moment the Response was
// constructed, while `data` stayed alive until the client had downloaded it.
// Prod 2026-09-16, one tenant reading 100-256 MiB files over slow links: 8-70
// such reads in flight for 15-120 s each, 4-10 GB of live Uint8Array the
// collector could not free, rss to the 6 GB cgroup cap every 10-25 minutes,
// three OOM kills before the self-heal swaps caught up, and a budget that
// reported 0.2 GB in use while holding none of it.
//
// A streamed read holds at most a few network chunks per request. The ack is
// parsed exactly as before (size, mode); the payload is then pulled from the
// guest on demand as the client consumes it. The budget admits a fixed window
// (not the file size) and is released when the stream closes, errors or is
// cancelled — so it now bounds what is actually in memory. Two idle timers
// replace the whole-operation deadline: the upstream must deliver bytes within
// STREAM_IDLE_MS of a pull, and the consumer must pull again within
// STREAM_CONSUMER_IDLE_MS. A slow client is fine; a stalled one is aborted.
//
// The window is a real bound only because this runtime applies backpressure to
// a fetch response body. Bun 1.3.x does not: it drains the whole response into
// native memory whether or not JS pulls it (1.3.9 in prod, 2026-09-16: one
// 1 MiB chunk read from a 300 MB response, then a stall, cost 305 MB of rss;
// 8-11 in-flight reads under this window carried the CP from 1.9 to 3.75 GB).
// Measured 2026-09-17 with a Go server sending 256 MiB and a consumer that
// reads ~1 MiB then pauses 8 s, rss growth / bytes the server got to write:
//   Bun 1.3.14 Linux: http 546 MiB / 256, https 703 / 256, unix 656 / 256
//   Bun 1.4.2  Linux: http 6.2 MiB / 7.1, https 9.1 / 6.9, unix 5.8 / 1.8
//   (macOS alike: 1.3.14 574-730 MiB / 256; 1.4.2 5.8-11.4 MiB / 1.3-3.0)
// bunRuntime.ts refuses to start below 1.4.2, so a stalled read holds a few
// MiB of socket buffers, not the file, and charging the file size would only
// refuse transfers the process can carry.
export const STREAM_WINDOW_BYTES = 8 * 1024 * 1024;
const STREAM_IDLE_MS = 60_000;
// The runtime drains a response into its own socket buffers, so a client on a
// slow link can go minutes between pulls without being stalled. The host-agent's
// read_file connection has a 300 s absolute deadline; match it.
const STREAM_CONSUMER_IDLE_MS = 300_000;
const BODY_STREAM_CHUNK_BYTES = 64 * 1024;

type ProxyReplyStream<A> = { ack: A; size: number; stream: ReadableStream<Uint8Array>; release?: () => void };
type PayloadStreamOpts = { idleMs?: number; consumerIdleMs?: number };

const abortError = (message: string) => Object.assign(new Error(message), { name: 'AbortError' });
const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/**
 * The payload half of a read_file reply as a pull stream. `read(max)` returns
 * the next upstream chunk (it may be larger than `max` over HTTP, never over a
 * session) or null at EOF. The first `skipBytes` are discarded (old guests that
 * ignore a range), then exactly `outputBytes` are yielded. `teardown` closes
 * the upstream and `release` returns the budget; both run exactly once, on
 * close, error, cancel or an idle timeout.
 */
function payloadStream(
  read: (max: number) => Promise<Uint8Array | null>,
  skipBytes: number,
  outputBytes: number,
  teardown: (aborted: boolean, reason?: unknown) => void,
  release: (() => void) | undefined,
  opts: PayloadStreamOpts = {},
): { stream: ReadableStream<Uint8Array>; fail: (error: Error) => void } {
  const idleMs = opts.idleMs ?? STREAM_IDLE_MS;
  const consumerIdleMs = opts.consumerIdleMs ?? STREAM_CONSUMER_IDLE_MS;
  let skip = skipBytes;
  let remaining = outputBytes;
  // An upstream chunk larger than one output chunk is handed out over several pulls.
  let carry: Uint8Array | null = null;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const finish = (aborted: boolean, reason?: unknown) => {
    if (finished) return;
    finished = true;
    if (timer) { clearTimeout(timer); timer = null; }
    carry = null;
    try { teardown(aborted, reason); } catch {}
    try { release?.(); } catch {}
  };
  const fail = (error: Error) => {
    if (finished) return;
    try { ctrl.error(error); } catch {}
    finish(true, error);
  };
  const arm = (ms: number, what: string) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fail(new Error(`file stream stalled: ${what} idle for ${ms} ms at ${outputBytes - remaining}/${outputBytes}`)), ms);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
      if (outputBytes === 0) { c.close(); finish(false); return; }
      arm(consumerIdleMs, 'client');
    },
    async pull(c) {
      if (finished) return;
      try {
        for (;;) {
          let bytes: Uint8Array;
          if (carry) { bytes = carry; carry = null; }
          else {
            // Re-armed per read: skipping a long legacy range is many reads in one pull.
            arm(idleMs, 'upstream');
            const chunk = await read(Math.min(BODY_STREAM_CHUNK_BYTES, skip > 0 ? skip : remaining));
            if (finished) return;
            if (chunk === null) { fail(new Error(`truncated rpc body ${outputBytes - remaining} < ${outputBytes}`)); return; }
            bytes = chunk;
          }
          if (skip > 0) {
            const n = Math.min(skip, bytes.length);
            skip -= n; bytes = bytes.subarray(n);
          }
          if (!bytes.length) continue;
          const take = Math.min(bytes.length, remaining, BODY_STREAM_CHUNK_BYTES);
          // Copy whenever this is a view, so an enqueued chunk never pins a larger upstream buffer.
          const whole = take === bytes.length && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
          c.enqueue(whole ? bytes : bytes.slice(0, take));
          remaining -= take;
          if (remaining > 0 && take < bytes.length) carry = bytes.subarray(take);
          if (remaining === 0) { c.close(); finish(false); return; }
          arm(consumerIdleMs, 'client');
          return;
        }
      } catch (e) { fail(asError(e)); }
    },
    cancel(reason) { finish(true, reason); },
  });
  return { stream, fail };
}

// ── A read_file payload the host sent gzip-encoded ──
//
// readFileStream({ gzip: true }) asks the host for the payload as one gzip
// member (host-agent vsockrpc_gzip.go: Huffman coding only, so text crosses the
// host's and this process's NICs 0.64-0.75 of its size and random bytes pass
// as stored blocks). Prod us-east 2026-12-26: a 179 MB read (128 MiB of
// base64) took 1.6-1.9 s through hosts whose NIC is 1000 Mb/s, while the vsock
// leg alone reads 1.7-2.8 GB/s. The host answers `x-pt-payload-encoding: gzip`
// when it encoded; an older host ignores the ask and answers the plain wire,
// so only that response header says which one arrived.
//
// The member is passed to the caller as it arrives, never decoded here (the
// caller's client decodes it): this process holds the same few chunks as for a
// plain read and spends no CPU on the bytes. What is checked on the way:
// the member's magic, its length against a bound of the payload's size, and its
// trailer's ISIZE against the payload length the ack stated, so a host that
// sends a short or padded member errors the stream instead of ending it.
/** Request and response header of an encoded read_file payload. */
export const PAYLOAD_ENCODING_HEADER = 'x-pt-payload-encoding';
/**
 * The most bytes a gzip member of an `n`-byte payload may take: deflate's
 * stored blocks cost 5 bytes per 64 KiB at worst and the member 18; this
 * allows 1 per KiB plus 1 KiB.
 */
export function maxGzipMemberBytes(n: number): number {
  return n + Math.ceil(n / 1024) + 1024;
}
const GZIP_MAGIC = [0x1f, 0x8b, 0x08] as const;
const GZIP_MIN_MEMBER_BYTES = 18;

/**
 * An encoded payload (one gzip member of `decodedBytes` bytes) as a pull
 * stream, passed through as it arrives. Ends with an error, never cleanly,
 * when the member is not gzip, runs past maxGzipMemberBytes, or ends with a
 * trailer whose ISIZE is not `decodedBytes` (mod 2^32). Timers, teardown and
 * release behave as payloadStream's.
 */
function encodedPayloadStream(
  read: () => Promise<Uint8Array | null>,
  decodedBytes: number,
  teardown: (aborted: boolean, reason?: unknown) => void,
  release: (() => void) | undefined,
  opts: PayloadStreamOpts = {},
): { stream: ReadableStream<Uint8Array>; fail: (error: Error) => void } {
  const idleMs = opts.idleMs ?? STREAM_IDLE_MS;
  const consumerIdleMs = opts.consumerIdleMs ?? STREAM_CONSUMER_IDLE_MS;
  const maxBytes = maxGzipMemberBytes(decodedBytes);
  let got = 0;
  // The member's first 3 and last 8 bytes, wherever the chunks split them.
  const head: number[] = [];
  let tail = new Uint8Array(0);
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const finish = (aborted: boolean, reason?: unknown) => {
    if (finished) return;
    finished = true;
    if (timer) { clearTimeout(timer); timer = null; }
    try { teardown(aborted, reason); } catch {}
    try { release?.(); } catch {}
  };
  const fail = (error: Error) => {
    if (finished) return;
    try { ctrl.error(error); } catch {}
    finish(true, error);
  };
  const arm = (ms: number, what: string) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fail(new Error(`file stream stalled: ${what} idle for ${ms} ms at ${got} encoded bytes`)), ms);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(c) { ctrl = c; arm(consumerIdleMs, 'client'); },
    async pull(c) {
      if (finished) return;
      try {
        let chunk: Uint8Array | null;
        do {
          arm(idleMs, 'upstream');
          chunk = await read();
          if (finished) return;
        } while (chunk !== null && !chunk.length);
        if (chunk === null) {
          const isize = tail.length === 8 ? new DataView(tail.buffer, tail.byteOffset, 8).getUint32(4, true) : -1;
          if (got < GZIP_MIN_MEMBER_BYTES || isize !== decodedBytes % 0x1_0000_0000) {
            fail(new Error(`encoded rpc body ended at ${got} bytes without a gzip trailer for ${decodedBytes} bytes`));
            return;
          }
          c.close();
          finish(false);
          return;
        }
        got += chunk.length;
        if (got > maxBytes) { fail(new Error(`encoded rpc body over ${maxBytes} bytes for a ${decodedBytes}-byte payload`)); return; }
        for (let i = 0; head.length < GZIP_MAGIC.length && i < chunk.length; i++) {
          head.push(chunk[i]);
          if (chunk[i] !== GZIP_MAGIC[head.length - 1]) { fail(new Error('encoded rpc body is not a gzip member')); return; }
        }
        const keep = new Uint8Array(Math.min(8, tail.length + chunk.length));
        const fromChunk = Math.min(keep.length, chunk.length);
        keep.set(tail.subarray(tail.length - (keep.length - fromChunk)), 0);
        keep.set(chunk.subarray(chunk.length - fromChunk), keep.length - fromChunk);
        tail = keep;
        // Copy whenever this is a view, so an enqueued chunk never pins a larger upstream buffer.
        const whole = chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength;
        c.enqueue(whole ? chunk : chunk.slice());
        arm(consumerIdleMs, 'client');
      } catch (e) { fail(asError(e)); }
    },
    cancel(reason) { finish(true, reason); },
  });
  return { stream, fail };
}

/** A chunk source as a ReadableStream (for DecompressionStream); cancelling it runs `cancel`. */
function chunkSourceStream(read: () => Promise<Uint8Array | null>, cancel: (reason?: unknown) => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      const chunk = await read();
      if (chunk === null) c.close(); else c.enqueue(chunk);
    },
    cancel(reason) { cancel(reason); },
  });
}

type ChunkReader = Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel'>;
type FramedAck<A> = { ack: A; reader: ChunkReader; leftover: Uint8Array };

/**
 * Read the framed acknowledgement at the head of a /v1/vsock-rpc-stream reply
 * (4-byte BE length, JSON) without touching the payload. The ack is capped; a
 * failed ack, malformed JSON or a short reply cancels the body before throwing.
 */
async function readFramedAck<A extends { ok: boolean; error?: string }>(r: Response): Promise<FramedAck<A>> {
  if (!r.body) throw new Error('vsock rpc proxy: no response body');
  const reader = r.body.getReader();
  let buf = new Uint8Array(0);
  const fill = async (need: number) => {
    while (buf.length < need) {
      const { value, done } = await reader.read();
      if (done) return;
      if (!value?.length) continue;
      const next = new Uint8Array(buf.length + value.length);
      next.set(buf, 0); next.set(value, buf.length);
      buf = next;
    }
  };
  try {
    await fill(4);
    if (buf.length < 4) throw new Error(`short rpc reply (${buf.length}B)`);
    const n = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0, false);
    if (n > MAX_STREAM_RPC_ACK_BYTES) throw new Error(`oversized streamed rpc ack ${n} > ${MAX_STREAM_RPC_ACK_BYTES}`);
    await fill(4 + n);
    if (buf.length < 4 + n) throw new Error(`truncated rpc ack ${buf.length} < 4+${n}`);
    const ack = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + n))) as A;
    if (!ack || typeof ack !== 'object') throw new Error('malformed rpc ack');
    if (!ack.ok) throw new Error(ack.error || 'rpc failed');
    // Only the bytes that shared a read with the ack are kept; copy them so the
    // ack buffer itself is not pinned for the life of the stream.
    return { ack, reader, leftover: buf.slice(4 + n) };
  } catch (e) {
    reader.cancel(e).catch(() => {});
    throw e;
  }
}

function proxyChunkReader(reader: ChunkReader, leftover: Uint8Array) {
  let first: Uint8Array | null = leftover.length ? leftover : null;
  return async (): Promise<Uint8Array | null> => {
    if (first) { const f = first; first = null; return f; }
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return null;
      if (value?.length) return value;
    }
  };
}

function onceFn(fn: (() => void) | undefined): (() => void) | undefined {
  if (!fn) return undefined;
  let done = false;
  return () => { if (!done) { done = true; fn(); } };
}

function checkedBodySize(raw: unknown, what: string): number {
  // The guest omits zero-valued fields (`omitempty`): an empty file's ack has no `size`.
  const n = raw === undefined ? 0 : raw;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Error(`invalid rpc body size ${String(raw)} (${what})`);
  return n;
}

/**
 * Turn a proxy reply (4-byte BE ack length, JSON ack, raw payload of exactly
 * `bodyBytesOf(ack)` bytes) into an ack plus a payload stream. Pure over the
 * Response so it can be tested with a synthetic body. `onAbort` runs when the
 * consumer cancels or the payload stalls, so the caller can abort its fetch.
 * The returned `release` is the same idempotent function the stream calls when
 * it settles.
 */
export async function openProxyReplyStream<A extends { ok: boolean; error?: string }>(
  r: Response,
  bodyBytesOf: (ack: A) => number,
  admit?: AdmitBytes,
  opts: { maxBytes?: number; windowBytes?: number; idleMs?: number; consumerIdleMs?: number; onAbort?: () => void } = {},
): Promise<ProxyReplyStream<A>> {
  const maxBytes = opts.maxBytes ?? MAX_BUFFERED_FILE_BYTES;
  const windowBytes = opts.windowBytes ?? STREAM_WINDOW_BYTES;
  const { ack, reader, leftover } = await readFramedAck<A>(r);
  let release: (() => void) | undefined;
  let size: number;
  try {
    size = checkedBodySize(bodyBytesOf(ack), 'ack');
    if (size > maxBytes) throw new FileTooLargeToRead(size, maxBytes);
    if (admit) release = onceFn(await admit(Math.min(size, windowBytes)));
  } catch (e) {
    reader.cancel(e).catch(() => {});
    throw e;
  }
  let aborted = false;
  const { stream } = payloadStream(proxyChunkReader(reader, leftover), 0, size, (abort, reason) => {
    reader.cancel(reason).catch(() => {});
    // Only a cancel, error or stall aborts the caller's fetch.
    if (abort && !aborted) { aborted = true; opts.onAbort?.(); }
  }, release, opts);
  return { ack, size, stream, release };
}

export type ReadFileStreamResult = {
  size: number;
  mode: number;
  /** The payload: the whole file, or the requested window when `range` is given. */
  body: ReadableStream<Uint8Array>;
  /** Same object as `body`. */
  stream: ReadableStream<Uint8Array>;
  /** Bytes `body` yields (=== size for a whole-file read). */
  returned: number;
  eof: boolean;
  /** Present iff `admit` was given; idempotent and also called when `body` settles. */
  release?: () => void;
  /**
   * 'gzip': `body` is ONE gzip member of the payload, not the payload (asked for
   * with `gzip: true` and encoded by the host); `returned` is still the decoded
   * length. Absent: `body` is the payload itself.
   */
  encoding?: 'gzip';
};
/** readFileStream options. `gzip`: ask the host for the payload as one gzip member (the caller passes it to a client that decodes it). */
export type ReadFileStreamOpts = { gzip?: boolean };
type ReadFileAck = { ok: boolean; size?: number; mode?: number; returned?: number; eof?: boolean; error?: string };

/**
 * Work out what follows a read_file ack. A guest without native range support
 * ignores offset/limit, streams the WHOLE file and omits `returned` and `eof`;
 * the window is then cut on this side. A current guest omits `returned` only
 * when it is 0 (`omitempty`), in which case `eof` is true.
 */
function planRead(ack: ReadFileAck, range?: { offset: number; length: number }) {
  const size = checkedBodySize(ack.size, 'size');
  if (!range) {
    if (size > MAX_BUFFERED_FILE_BYTES) throw new FileTooLargeToRead(size, MAX_BUFFERED_FILE_BYTES);
    return { size, sourceBytes: size, skip: 0, returned: size, eof: true };
  }
  const legacy = ack.returned === undefined && ack.eof !== true;
  if (legacy) {
    if (size > MAX_BUFFERED_FILE_BYTES) throw new FileTooLargeToRead(size, MAX_BUFFERED_FILE_BYTES);
    const start = Math.min(range.offset, size);
    const returned = Math.max(0, Math.min(range.length, size - start));
    return { size, sourceBytes: size, skip: start, returned, eof: start + returned >= size };
  }
  const returned = checkedBodySize(ack.returned, 'returned');
  if (returned > MAX_BUFFERED_FILE_BYTES || returned > range.length) throw new Error(`invalid ranged read size ${returned}`);
  return { size, sourceBytes: returned, skip: 0, returned, eof: !!ack.eof };
}

/**
 * Stream a guest file (or a byte window of it). `timeoutMs` bounds the dial and
 * the ack; the payload is governed by the idle timers above, so a large file on
 * a slow link is not cut off. `signal` aborts the dial, the ack wait and the
 * payload. On a rejection nothing is held.
 */
export async function readFileStream(
  sandboxId: string, path: string, timeoutMs = 120000, admit?: AdmitBytes,
  range?: { offset: number; length: number }, signal?: AbortSignal, opts: ReadFileStreamOpts = {},
): Promise<ReadFileStreamResult> {
  if (signal?.aborted) throw abortError('file read aborted');
  const req = jsonHeader({ op: 'read_file', path, ...(range ? { offset: range.offset, limit: range.length } : {}) });
  // Only the host proxy encodes; a same-box session reads the guest directly.
  if (viaProxy(sandboxId)) return readFileStreamViaProxy(sandboxId, req, timeoutMs, admit, range, signal, opts.gzip === true);

  const sess = await openSession(sandboxId, timeoutMs, signal);
  let release: (() => void) | undefined;
  try {
    await sess.send(req);
    const ack = await sess.readJSON<ReadFileAck>(MAX_STREAM_RPC_ACK_BYTES);
    if (!ack.ok) throw new Error(ack.error || 'read_file failed');
    const plan = planRead(ack, range);
    if (admit) release = onceFn(await admit(Math.min(plan.sourceBytes, STREAM_WINDOW_BYTES)));
    // The payload is paced by the consumer from here on, not by the dial deadline.
    sess.clearDeadline();
    let left = plan.sourceBytes;
    const { stream } = payloadStream(async (max) => {
      const n = Math.min(max, left);
      if (n === 0) return null;
      const bytes = await sess.readBytes(n);
      left -= n;
      return bytes;
    }, plan.skip, plan.returned, () => sess.close(), release);
    return { size: plan.size, mode: ack.mode ?? 0o644, body: stream, stream, returned: plan.returned, eof: plan.eof, release };
  } catch (e) {
    sess.close();
    release?.();
    throw e;
  }
}

async function readFileStreamViaProxy(
  sandboxId: string, req: Uint8Array, timeoutMs: number, admit: AdmitBytes | undefined,
  range: { offset: number; length: number } | undefined, signal: AbortSignal | undefined, gzip = false,
): Promise<ReadFileStreamResult> {
  const ctl = new AbortController();
  let fail: ((error: Error) => void) | null = null;
  const onAbort = () => { ctl.abort(); fail?.(abortError('file read aborted')); };
  signal?.addEventListener('abort', onAbort, { once: true });
  // The dial deadline covers the response headers AND the ack; the payload is
  // governed by the stream's idle timers.
  let timedOut = false;
  const ackTimer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
  const detach = () => { clearTimeout(ackTimer); signal?.removeEventListener('abort', onAbort); };
  let release: (() => void) | undefined;
  let reader: ChunkReader | undefined;
  try {
    const tlsOpts = await vsockProxyTLSOpts();
    const proxyURL = await vsockProxyURLFor(sandboxId);
    if (signal?.aborted) throw abortError('file read aborted');
    const r = await fetch(`${proxyURL}/v1/vsock-rpc-stream/${encodeURIComponent(sandboxId)}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${VSOCK_PROXY_TOKEN}`, 'content-type': 'application/octet-stream',
        ...(gzip ? { [PAYLOAD_ENCODING_HEADER]: 'gzip' } : {}),
      },
      body: req,
      signal: ctl.signal,
      // The host's encoding is the payload's, under the framed ack: never decoded by fetch.
      decompress: false,
      // @ts-ignore Bun pin
      tls: tlsOpts,
    });
    if (!r.ok) throw new Error(`vsock read_file proxy ${r.status}: ${await r.text().catch(() => '')}`);
    // Only an ask makes an encoded answer acceptable: a host that encodes unasked is refused.
    const encodedAnswer = (r.headers.get(PAYLOAD_ENCODING_HEADER) ?? '').trim().toLowerCase();
    if (encodedAnswer && !(gzip && encodedAnswer === 'gzip')) {
      throw new Error(`vsock read_file proxy: payload encoding ${encodedAnswer} not asked for`);
    }
    const encoded = encodedAnswer === 'gzip';
    const framed = await readFramedAck<ReadFileAck>(r);
    reader = framed.reader;
    const plan = planRead(framed.ack, range);
    if (encoded && plan.sourceBytes === 0) throw new Error('vsock read_file proxy: an encoded answer for an empty payload');
    if (admit) release = onceFn(await admit(Math.min(plan.sourceBytes, STREAM_WINDOW_BYTES)));
    if (signal?.aborted || timedOut) throw abortError('file read aborted');
    clearTimeout(ackTimer);
    const upstream = proxyChunkReader(framed.reader, framed.leftover);
    const teardown = (abort: boolean, reason?: unknown) => {
      detach();
      framed.reader.cancel(reason).catch(() => {});
      if (abort) ctl.abort();
    };
    const mode = framed.ack.mode ?? 0o644;
    // Passed through only when the member is exactly the answer: a guest without
    // native ranges sends the whole file even for offset 0 (skip 0, returned < size).
    if (encoded && plan.skip === 0 && plan.returned === plan.sourceBytes) {
      // Passed through as one gzip member; the caller's client decodes it.
      const payload = encodedPayloadStream(upstream, plan.sourceBytes, teardown, release);
      fail = payload.fail;
      return { size: plan.size, mode, body: payload.stream, stream: payload.stream,
        returned: plan.returned, eof: plan.eof, release, encoding: 'gzip' };
    }
    let read = upstream;
    let end = teardown;
    if (encoded) {
      // A guest without native ranges sent the whole file: decode it here so
      // the window can be cut out of it (DecompressionStream checks the trailer
      // of a member read to its end; a window that ends early cancels the rest).
      const decoded = chunkSourceStream(upstream, (reason) => { framed.reader.cancel(reason).catch(() => {}); })
        .pipeThrough(new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>).getReader();
      read = async () => { const { value, done } = await decoded.read(); return done ? null : value; };
      end = (abort, reason) => { decoded.cancel(reason).catch(() => {}); teardown(abort, reason); };
    }
    const payload = payloadStream(read, plan.skip, plan.returned, end, release);
    fail = payload.fail;
    return { size: plan.size, mode, body: payload.stream, stream: payload.stream,
      returned: plan.returned, eof: plan.eof, release };
  } catch (e) {
    detach();
    reader?.cancel(e).catch(() => {});
    ctl.abort();
    release?.();
    if (signal?.aborted) throw abortError('file read aborted');
    // A deadline is not a client abort: callers map AbortError to "client went away".
    if (timedOut) throw new Error(`vsock read_file: no ack within ${timeoutMs} ms`);
    throw e;
  }
}




function oneChunkStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start(controller) { if (bytes.byteLength) controller.enqueue(bytes); controller.close(); } });
}

/**
 * The proxied write_file request body: the JSON header, then exactly
 * `expectedBytes` from `source`. A source that ends early or runs long errors
 * the upload, so the host never sees a mis-sized payload end cleanly. `abort`
 * cancels the source even after fetch has locked the returned stream (a locked
 * stream's own cancel() rejects without reaching the source). `hooks` see each
 * payload chunk as the consumer (fetch) takes it and the end of the payload.
 */
function prefixedStream(
  prefix: Uint8Array, source: ReadableStream<Uint8Array>, expectedBytes: number,
  hooks: { onBytes?: (n: number) => void; onEnd?: () => void } = {},
): { stream: ReadableStream<Uint8Array>; abort: (reason?: unknown) => void } {
  const reader = source.getReader();
  let headerPending = true;
  let remaining = expectedBytes;
  let closed = false;
  let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
  const abort = (reason?: unknown) => {
    if (closed) return;
    closed = true;
    reader.cancel(reason).catch(() => {});
    try { reader.releaseLock(); } catch {}
    // Settle whoever is still reading the upload (no-op once it closed or was cancelled).
    try { ctrl?.error(reason ?? new Error('write_file upload aborted')); } catch {}
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { ctrl = controller; },
    async pull(controller) {
      if (closed) return;
      try {
        if (headerPending) { headerPending = false; controller.enqueue(prefix); return; }
        const next = await reader.read();
        if (closed) return;
        if (next.done) {
          if (remaining !== 0) throw new Error(`write_file source truncated: ${expectedBytes - remaining} < ${expectedBytes}`);
          closed = true;
          try { reader.releaseLock(); } catch {}
          controller.close();
          hooks.onEnd?.();
          return;
        }
        const bytes = next.value ?? new Uint8Array(0);
        if (bytes.byteLength > remaining) throw new Error(`write_file source exceeds declared ${expectedBytes} bytes`);
        remaining -= bytes.byteLength;
        if (bytes.byteLength) { controller.enqueue(bytes); hooks.onBytes?.(bytes.byteLength); }
      } catch (error) {
        abort(error);
      }
    },
    cancel(reason) { abort(reason); },
  });
  return { stream, abort };
}

const MAX_WRITE_FILE_ACK_BYTES = 64 * 1024;

/** Read exactly one bounded framed acknowledgement without r.arrayBuffer(). */
export async function readWriteFileProxyAck(response: Response): Promise<WriteFileAck> {
  if (!response.body) throw new Error('write_file: missing ack body');
  const reader = response.body.getReader();
  let buffered = new Uint8Array(0);
  const finalize = (reason?: unknown) => {
    buffered = new Uint8Array(0);
    void reader.cancel(reason).catch(() => {}).finally(() => { try { reader.releaseLock(); } catch {} });
  };
  const fill = async (need: number) => {
    while (buffered.length < need) {
      const next = await reader.read();
      if (next.done) break;
      if (!next.value?.length) continue;
      const joined = new Uint8Array(buffered.length + next.value.length);
      joined.set(buffered); joined.set(next.value, buffered.length); buffered = joined;
      if (buffered.length > 4 + MAX_WRITE_FILE_ACK_BYTES) throw new Error('write_file: oversized ack');
    }
  };
  try {
    await fill(4);
    if (buffered.length < 4) throw new Error('write_file: short ack');
    const size = new DataView(buffered.buffer, buffered.byteOffset, 4).getUint32(0, false);
    if (size > MAX_WRITE_FILE_ACK_BYTES) throw new Error(`write_file: oversized ack ${size}`);
    await fill(4 + size);
    if (buffered.length < 4 + size) throw new Error(`write_file: truncated ack ${buffered.length} < ${4 + size}`);
    if (buffered.length > 4 + size) throw new Error('write_file: extra ack bytes');
    for (;;) {
      const extra = await reader.read();
      if (extra.done) break;
      if (extra.value?.length) throw new Error('write_file: extra ack bytes');
    }
    return JSON.parse(new TextDecoder().decode(buffered.subarray(4))) as WriteFileAck;
  } finally { finalize(); }
}

async function sendWriteFileSession(sess: Session, header: Uint8Array, body: ReadableStream<Uint8Array>, size: number, watch: WriteDeadline): Promise<WriteFileAck> {
  const reader = body.getReader();
  let remaining = size;
  // A source that stops producing must not outlive the session: its deadline,
  // an abort or a guest reset closes the socket, and that ends the wait.
  const sessionEnded = sess.closed.then((e) => { throw e; });
  sessionEnded.catch(() => {});
  try {
    await sess.send(header);
    for (;;) {
      const next = await Promise.race([reader.read(), sessionEnded]);
      if (next.done) break;
      const value = next.value ?? new Uint8Array(0);
      if (value.byteLength > remaining) throw new Error(`write_file source exceeds declared ${size} bytes`);
      for (let offset = 0; offset < value.byteLength;) {
        const end = Math.min(value.byteLength, offset + BODY_STREAM_CHUNK_BYTES);
        await sess.send(value.subarray(offset, end));
        watch.progress(end - offset);
        offset = end;
      }
      remaining -= value.byteLength;
    }
    if (remaining !== 0) throw new Error(`write_file source truncated: ${size - remaining} < ${size}`);
    watch.payloadSent();
    const ack = await sess.readJSON<WriteFileAck>(MAX_STREAM_RPC_ACK_BYTES);
    if (!ack.ok) throw new Error(ack.error || 'write_file failed');
    return ack;
  } catch (caught) {
    // A fired deadline closed the session; report it rather than the close.
    const error = watch.error() ?? caught;
    // Not awaited: a source whose cancel never settles must not pin the caller.
    reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

// The host proxy's single-request cap. Before host-agent #1062 (2026-09-16)
// the proxy silently TRUNCATED a body over 16 MiB (prod 2026-09-16: a 24 MiB
// PUT hung 97 s, 500, and left 16,777,141 bytes on the guest), so this cap
// defaulted to 16 MiB and Production raised it with
// PT_VSOCK_RPC_PROXY_MAX_REQUEST_BYTES=128 MiB once its hosts ran #1062. Every
// host has run it since (vsockrpc.go vsockRPCMaxRequestBytes = 128 MiB +
// 64 KiB, maxWriteFileBytes = 128 MiB), so the default is Production's value:
// Development and Staging, which never set it, refused every write over
// 16 MiB - 4 KiB, and the SDKs' 64 MiB parts there went up whole, were thrown
// away and went up again in 16 MiB parts (Dev 2026-12-11: a 128 MiB write
// 7.9 s). A body over it is still refused here, whole, with a 413.
function parseBytesEnv(raw: string | undefined, dflt: number): number {
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt;
}
export const VSOCK_RPC_PROXY_MAX_REQUEST_BYTES = parseBytesEnv(process.env.PT_VSOCK_RPC_PROXY_MAX_REQUEST_BYTES, 128 * 1024 * 1024);
/** Header room reserved inside VSOCK_RPC_PROXY_MAX_REQUEST_BYTES for the JSON write_file frame. */
export const WRITE_FILE_HEADER_ROOM_BYTES = 4096;
export class WriteTooLargeForTransport extends Error {
  readonly code = 'payload_too_large';
  constructor(public readonly bytes: number, public readonly maxBytes: number) {
    super(`file of ${bytes} bytes cannot be written through the host proxy (limit ${maxBytes} bytes per write) — split it or use a smaller file`);
  }
}
/** Largest file payload a single write_file can carry through the proxy. */
export function maxWriteFilePayloadBytes(): number {
  return Math.max(0, VSOCK_RPC_PROXY_MAX_REQUEST_BYTES - WRITE_FILE_HEADER_ROOM_BYTES);
}
export function assertWriteFitsTransport(payloadBytes: number): void {
  const max = maxWriteFilePayloadBytes();
  if (payloadBytes > max) throw new WriteTooLargeForTransport(payloadBytes, max);
}

// ── write_file deadlines ──
//
// A streamed upload used to carry one absolute deadline (the caller's 120 s)
// over connect, the whole payload and the ack, so a 128 MiB PUT needed at least
// 1.07 MiB/s from the CP to the host or it failed with "no ack", leaving the
// guest file truncated (dev rig 2026-09-17). Who bounds what on PUT /files now:
//
//   client -> CP     fileUploadSpool.ts: receive idle + absolute limits (and
//                    Bun.serve idleTimeout, which fires first; see there).
//   CP -> host       here: no payload byte taken for WRITE_FILE_IDLE_MS fails
//                    the write; once the last byte is handed off, the ack must
//                    arrive within the caller's timeoutMs; WRITE_FILE_CEILING_MS
//                    bounds the whole exchange.
//   host -> guest    host-agent vsockrpc.go: execVsockDeadline (305 s) is both
//                    the request read deadline and the guest connection
//                    deadline, taken when the request arrives. That is the
//                    real ceiling on a write; ours sits just below it so the CP
//                    reports a clean error instead of reading a reset. Raising
//                    one without the other buys nothing.
//
// Progress is a payload chunk taken by the transport (fetch pulling the upload
// body, or a session write completing), so a slow link that keeps moving is
// never cut before the ceiling. Buffered writes (writeFile) keep one absolute
// deadline: they are small, and there is no progress to observe.
/**
 * Which guest verb carries a write.
 *
 * `replace_file` streams the bytes into a sibling temp file, fsyncs it and
 * renames it over the destination, so a reader on a shared volume sees either
 * the old file or the new one and never the zero-length window `write_file`
 * opens with O_TRUNC. It is a SEPARATE verb, not a flag, so a guest agent that
 * predates it answers `unknown op: replace_file` and the caller fails closed
 * instead of silently getting the in-place write it asked not to have.
 *
 * Everything else about the exchange — the header shape, the payload framing,
 * the ack, the size cap and the deadlines — is identical.
 */
type WriteOp = 'write_file' | 'replace_file';
/**
 * `setMode` asks the guest to apply `mode` to the file exactly, new or not
 * (invm-agent `set_mode`). Without it `mode` is only the mode a NEW file is
 * created with: an overwrite keeps the file's mode. Sent only when true, so
 * every other write's header is byte-for-byte what it was; an agent that
 * predates it ignores the key.
 */
type WriteFileMode = { atomic?: boolean; setMode?: boolean };
/**
 * The guest's write_file / replace_file ack. `mode` is the mode that was asked
 * for. `file_mode` is the permission bits the written file has, read back from
 * it; an agent that predates it leaves it out, and the caller has to read the
 * mode back itself (PUT /files does, with a stat).
 */
export type WriteFileAck = { ok: boolean; error?: string; size?: number; mode?: number; file_mode?: number; atomic?: boolean };
const writeOp = (opts: WriteFileMode | undefined): WriteOp => (opts?.atomic ? 'replace_file' : 'write_file');
const writeHeader = (path: string, size: number, mode: number, opts: WriteFileMode | undefined): Uint8Array =>
  jsonHeader({ op: writeOp(opts), path, size, mode, ...(opts?.setMode ? { set_mode: true } : {}) });

const WRITE_FILE_IDLE_MS = 120_000;
const WRITE_FILE_CEILING_MS = 300_000;
export type WriteFileLimits = { idleMs?: number; ceilingMs?: number };

type WriteDeadline = {
  /** Arm the timers; `onFire` must tear the transfer down. */
  start(onFire: () => void): void;
  progress(bytes: number): void;
  /** The whole payload is handed off: from here only the ack is awaited. */
  payloadSent(): void;
  /** The error that fired, if any. */
  error(): Error | null;
  stop(): void;
};

function streamedWriteDeadline(size: number, ackMs: number, limits: WriteFileLimits = {}): WriteDeadline {
  const idleMs = limits.idleMs ?? WRITE_FILE_IDLE_MS;
  const ceilingMs = limits.ceilingMs ?? WRITE_FILE_CEILING_MS;
  let sent = 0;
  let fired: Error | null = null;
  let live = false;
  let onFire: () => void = () => {};
  let ceiling: ReturnType<typeof setTimeout> | undefined;
  let phase: ReturnType<typeof setTimeout> | undefined;
  const stop = () => { live = false; clearTimeout(ceiling); clearTimeout(phase); };
  const fire = (error: Error) => {
    if (!live) return;
    fired = error;
    stop();
    onFire();
  };
  const armPhase = (ms: number, error: () => Error) => {
    clearTimeout(phase);
    phase = setTimeout(() => fire(error()), ms);
  };
  const idle = () => armPhase(idleMs, () => new Error(`vsock write_file: no upload progress for ${idleMs} ms at ${sent}/${size} bytes`));
  return {
    start(fn) {
      onFire = fn;
      live = true;
      ceiling = setTimeout(() => fire(new Error(`vsock write_file: not done within ${ceilingMs} ms (${sent}/${size} bytes sent)`)), ceilingMs);
      idle();
    },
    progress(bytes) { if (!live) return; sent += bytes; idle(); },
    payloadSent() { if (live) armPhase(ackMs, () => new Error(`vsock write_file: no ack within ${ackMs} ms`)); },
    error: () => fired,
    stop,
  };
}

function absoluteWriteDeadline(timeoutMs: number): WriteDeadline {
  let fired: Error | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    start(onFire) { timer = setTimeout(() => { fired = new Error(`vsock write_file: no ack within ${timeoutMs} ms`); onFire(); }, timeoutMs); },
    progress() {},
    payloadSent() {},
    error: () => fired,
    stop: () => clearTimeout(timer),
  };
}

/**
 * POST a write_file request (header + payload) to the host's /v1/vsock-rpc
 * proxy and read the framed ack, bounded by `deadline` (see above). Callers
 * check the payload against assertWriteFitsTransport first, so a host proxy
 * with a smaller cap refuses the write up front instead of receiving part of it.
 */
async function postWriteFile(sandboxId: string, body: Uint8Array | ReadableStream<Uint8Array>, deadline: WriteDeadline, signal?: AbortSignal): Promise<WriteFileAck> {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  deadline.start(() => ctl.abort());
  try {
    const tlsOpts = await vsockProxyTLSOpts();
    const proxyURL = await vsockProxyURLFor(sandboxId);
    if (signal?.aborted) throw abortError('file write aborted');
    const r = await fetch(`${proxyURL}/v1/vsock-rpc/${encodeURIComponent(sandboxId)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${VSOCK_PROXY_TOKEN}`, 'content-type': 'application/octet-stream' },
      body,
      signal: ctl.signal,
      ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
      // @ts-ignore Bun pin
      tls: tlsOpts,
    });
    if (!r.ok) throw new Error(`vsock write_file proxy ${r.status}: ${await r.text().catch(() => '')}`);
    const ack = await readWriteFileProxyAck(r);
    if (!ack.ok) throw new Error(ack.error || 'write_file failed');
    return ack;
  } catch (error) {
    ctl.abort();
    if (signal?.aborted) throw abortError('file write aborted');
    throw deadline.error() ?? error;
  } finally {
    deadline.stop();
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Stream a fully validated source into write_file. File-route callers spool
 * the client body first, so a client disconnect cannot make the guest's
 * O_TRUNC-before-CopyN implementation destroy an existing destination.
 * `body` must yield exactly `size` bytes; it is consumed or cancelled on every
 * path, and `signal` aborts the upload. `timeoutMs` bounds the connect and the
 * ack wait; the payload is bounded by the idle and ceiling limits above.
 *
 * `opts.atomic` sends `replace_file` instead (see WriteOp): the destination is
 * never opened in place, so a concurrent reader — on a shared volume, another
 * sandbox, possibly on another host — never sees a truncated or half-written
 * file. The spool above is still what guarantees the guest receives a complete
 * body; atomicity is about what OTHER readers observe while it arrives.
 */
export async function writeFileStream(sandboxId: string, path: string, body: ReadableStream<Uint8Array>, size: number, mode = 0o644, timeoutMs = 120000, signal?: AbortSignal, limits: WriteFileLimits = {}, opts: WriteFileMode = {}): Promise<WriteFileAck> {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BUFFERED_FILE_BYTES) {
    body.cancel().catch(() => {});
    throw new Error(`invalid write_file size ${size}`);
  }
  if (signal?.aborted) {
    body.cancel().catch(() => {});
    throw abortError('file write aborted');
  }
  if (viaProxy(sandboxId)) {
    try { assertWriteFitsTransport(size); }
    catch (error) { body.cancel(error).catch(() => {}); throw error; }
    const deadline = streamedWriteDeadline(size, timeoutMs, limits);
    const upload = prefixedStream(writeHeader(path, size, mode, opts), body, size, {
      onBytes: (n) => deadline.progress(n),
      onEnd: () => deadline.payloadSent(),
    });
    try { return await postWriteFile(sandboxId, upload.stream, deadline, signal); }
    catch (error) { upload.abort(error); throw error; }
    finally { upload.abort(); }
  }
  let sess: Session;
  try { sess = await openSession(sandboxId, timeoutMs, signal); }
  catch (error) { body.cancel(error).catch(() => {}); throw error; }
  // The session's own connect-time deadline would bound the whole payload; the
  // streamed deadline replaces it.
  sess.clearDeadline();
  const deadline = streamedWriteDeadline(size, timeoutMs, limits);
  deadline.start(() => sess.close());
  try { return await sendWriteFileSession(sess, writeHeader(path, size, mode, opts), body, size, deadline); }
  finally { deadline.stop(); sess.close(); }
}

// Small internal writes (authorized_keys, env files, compat file API). Over the
// proxy the request stays one fixed-length buffer, byte-identical to before.
export async function writeFile(sandboxId: string, path: string, body: Uint8Array, mode = 0o644, timeoutMs = 120000): Promise<void> {
  if (viaProxy(sandboxId)) {
    if (body.byteLength > MAX_BUFFERED_FILE_BYTES) throw new Error(`invalid write_file size ${body.byteLength}`);
    assertWriteFitsTransport(body.byteLength);
    const hdr = jsonHeader({ op: 'write_file', path, size: body.byteLength, mode });
    const merged = new Uint8Array(hdr.length + body.length);
    merged.set(hdr, 0); merged.set(body, hdr.length);
    await postWriteFile(sandboxId, merged, absoluteWriteDeadline(timeoutMs));
    return;
  }
  // One absolute deadline, as over the proxy: a buffered write is small.
  await writeFileStream(sandboxId, path, oneChunkStream(body), body.byteLength, mode, timeoutMs, undefined, { ceilingMs: timeoutMs });
}

// ───────────────────────── low-level session ─────────────────────────

type Session = {
  send(buf: Uint8Array): Promise<void>;
  readBytes(n: number): Promise<Uint8Array>;
  /** `admit`, when given, is asked for a frame over RPC_REPLY_FREE_BYTES before it is read, and released once it is parsed. */
  readJSON<T>(maxBytes?: number, admit?: AdmitBytes): Promise<T>;
  /**
   * readJSON for a reply that may be over 16 MiB (execInvmLargeReply): a frame
   * at or under it is parsed as readJSON does; a larger one, up to `maxBytes`, is
   * returned as a stream of 1 MiB reads that owns the session from then on.
   */
  readFrameLarge<T>(maxBytes: number, admit: AdmitBytes, large: { org: string }): Promise<T | StreamedExecReply>;
  /** Settles (never rejects) with the terminal error once the socket has closed. */
  closed: Promise<Error>;
  /** Drop the session deadline; a streamed payload is paced by its consumer instead. */
  clearDeadline(): void;
  /** Bytes received from the guest and not yet handed to a reader (diagnostics and tests). */
  buffered(): { bytes: number; peak: number; largestChunk: number; socketQueued: number };
  close(): void;
};

function jsonHeader(obj: any): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(obj));
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, false);
  out.set(body, 4);
  return out;
}

async function openSession(sandboxId: string, timeoutMs: number, signal?: AbortSignal): Promise<Session> {
  const sockPath = join(vmDataRoot(), sandboxId, "vsock.sock");
  const abortError = () => Object.assign(new Error('vsock session aborted'), { name: 'AbortError' });
  if (signal?.aborted) throw abortError();
  let sock: Socket | undefined;
  let handshakeTail: Buffer | undefined;
  let onAbort = () => {};
  try {
    // Keep this listener for the CONNECT handshake and the whole session. A
    // successful TCP connect is not a successful guest dial: the CH handshake,
    // guest acknowledgement, and every body write still own a cancellable
    // socket until Session.close().
    sock = await new Promise<Socket>((resolve, reject) => {
      const s = connect(sockPath);
      let finished = false;
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        s.removeListener('error', onError);
        s.removeListener('connect', onConnect);
        if (error) {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        } else resolve(s);
      };
      onAbort = () => {
        const error = abortError();
        // finish removes the connect listener, but destroy(error) emits later.
        s.once('error', () => {});
        try { s.destroy(error); } catch {}
        finish(error);
      };
      const timer = setTimeout(() => { const error = new Error(`connect timeout ${timeoutMs}ms to ${sockPath}`); try { s.destroy(error); } catch {} finish(error); }, timeoutMs);
      const onError = (error: Error) => finish(error);
      const onConnect = () => finish();
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      s.once('error', onError);
      s.once('connect', onConnect);
    });

    // CH vsock CONNECT is line based. Bound it separately from framed RPCs:
    // without a newline a malicious/broken bridge used to grow Buffer.concat
    // indefinitely and the timer rejected without closing the socket.
    await new Promise<void>((resolve, reject) => {
      const maxConnectLineBytes = 4096;
      let buf = Buffer.alloc(0);
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock!.removeListener('data', onData);
        sock!.removeListener('error', onError);
        sock!.removeListener('close', onClose);
        // Stop reading before the handshake listener goes: a socket left flowing
        // with no 'data' listener drops what arrives until the session attaches.
        try { sock!.pause(); } catch {}
        if (error) {
          // destroy(error) emits after the handshake listener is removed; keep a
          // one-shot sink so the intentional cancellation is not an unhandled
          // EventEmitter error.
          sock!.once('error', () => {});
          try { sock!.destroy(error); } catch {}
          reject(error);
        } else resolve();
      };
      const onData = (data: Buffer) => {
        const newlineInData = data.indexOf(0x0a);
        if (newlineInData < 0) {
          if (buf.length + data.length > maxConnectLineBytes) {
            finish(new Error(`vsock CONNECT reply exceeds ${maxConnectLineBytes} bytes`)); return;
          }
          const next = Buffer.allocUnsafe(buf.length + data.length);
          buf.copy(next); data.copy(next, buf.length); buf = next;
          return;
        }
        // Only the text line is capped. A valid bridge can coalesce an OK
        // line with an arbitrarily sized binary guest frame in one callback.
        if (buf.length + newlineInData > maxConnectLineBytes) {
          finish(new Error(`vsock CONNECT reply exceeds ${maxConnectLineBytes} bytes`)); return;
        }
        const lineBytes = Buffer.allocUnsafe(buf.length + newlineInData);
        buf.copy(lineBytes); data.copy(lineBytes, buf.length, 0, newlineInData);
        const line = lineBytes.toString('utf8');
        const rest = data.subarray(newlineInData + 1);
        if (!line.startsWith('OK ')) { finish(new Error(`vsock CONNECT failed: ${line}`)); return; }
        // Keep bytes after the handshake binary-exact; they can already be a
        // framed guest acknowledgement and must never pass through UTF-8.
        if (rest.length) handshakeTail = Buffer.from(rest);
        finish();
      };
      const onError = (error: Error) => finish(error);
      const onClose = () => finish(new Error('vsock CONNECT closed'));
      const timer = setTimeout(() => finish(new Error('vsock CONNECT timeout')), Math.min(timeoutMs, 2000));
      sock!.on('data', onData);
      sock!.once('error', onError);
      sock!.once('close', onClose);
      sock!.write(`CONNECT ${GUEST_PORT}\n`, (error) => { if (error) finish(error); });
    });

    const activeSock = sock as Socket;
    // Every failure is also observed through 'close'; this only keeps an error
    // emitted between two listener registrations from being unhandled.
    activeSock.on('error', () => {});
  // Pull-style buffer: collect incoming data, hand out bytes on demand.
  const chunks: Buffer[] = [];
  let total = 0;
  let waiter: { n: number; resolve: (b: Uint8Array) => void; reject: (e: Error) => void } | null = null;
  let endErr: Error | null = null;

  const pauseIfIdle = () => {
    if (!waiter && !activeSock.destroyed) activeSock.pause();
  };

  const tryFulfill = () => {
    if (!waiter) return;
    if (total >= waiter.n) {
      const out = Buffer.alloc(waiter.n);
      let copied = 0;
      while (copied < waiter.n) {
        const c = chunks[0];
        const need = waiter.n - copied;
        if (c.length <= need) {
          c.copy(out, copied);
          copied += c.length;
          chunks.shift();
        } else {
          c.copy(out, copied, 0, need);
          chunks[0] = c.subarray(need);
          copied += need;
        }
      }
      total -= waiter.n;
      const w = waiter; waiter = null;
      w.resolve(new Uint8Array(out));
      pauseIfIdle();
    } else if (endErr) {
      const w = waiter; waiter = null;
      w.reject(endErr);
    }
  };

  let peak = 0;
  let largestChunk = 0;
  const onIncoming = (data: Buffer) => {
    chunks.push(data); total += data.length;
    if (total > peak) peak = total;
    if (data.length > largestChunk) largestChunk = data.length;
    // The peer can hand us one read larger than our desired slice.  Pause
    // promptly; Node's own bounded socket high-water buffer applies after it.
    if (total > VSOCK_SESSION_BUFFER_BYTES && !waiter) activeSock.pause();
    tryFulfill();
    pauseIfIdle();
  };
  activeSock.on("data", onIncoming);
  if (handshakeTail?.length) {
    const tail = handshakeTail; handshakeTail = undefined;
    onIncoming(tail);
  }
  activeSock.on("error", (e) => { endErr = e; tryFulfill(); });
  activeSock.on("end",   () => { endErr = endErr || new Error("connection closed"); tryFulfill(); });
  let markClosed!: (e: Error) => void;
  const closed = new Promise<Error>((resolve) => { markClosed = resolve; });
  activeSock.on("close", () => { signal?.removeEventListener('abort', onAbort); endErr = endErr || new Error("connection closed"); tryFulfill(); markClosed(endErr); });

  const send = (buf: Uint8Array) => new Promise<void>((resolve, reject) => {
    // Node's socket.write returns false on backpressure.  Every terminal path
    // settles the waiter so a peer reset cannot leave an upload promise/live
    // body lease hanging forever.
    if (activeSock.destroyed) return reject(endErr ?? new Error('connection closed while writing'));
    let settled = false;
    const finish = (e?: Error) => {
      if (settled) return;
      settled = true;
      activeSock.removeListener('drain', onDrain);
      activeSock.removeListener('error', onError);
      activeSock.removeListener('close', onClose);
      e ? reject(e) : resolve();
    };
    const onDrain = () => finish();
    const onError = (e: Error) => finish(e);
    const onClose = () => finish(endErr ?? new Error('connection closed while writing'));
    const ok = activeSock.write(buf, (err) => { if (err) finish(err); });
    if (ok) finish();
    else {
      activeSock.once('drain', onDrain);
      activeSock.once('error', onError);
      activeSock.once('close', onClose);
    }
  });

  const readBytes = (n: number): Promise<Uint8Array> => new Promise<Uint8Array>((resolve, reject) => {
    if (waiter) return reject(new Error("concurrent read"));
    waiter = { n, resolve, reject };
    // Resume only for bytes not already buffered: the socket then reads at most
    // one chunk past what this waiter needs before tryFulfill pauses it again.
    if (total < n && !activeSock.destroyed) activeSock.resume();
    tryFulfill();
  });

  /** Up to `max` bytes: what has arrived (at least one), never waiting for all of them. */
  const readUpTo = async (max: number): Promise<Uint8Array> => {
    if (total === 0) {
      const first = await readBytes(1);
      const more = Math.min(max - 1, total);
      if (more <= 0) return first;
      const rest = await readBytes(more);
      const out = new Uint8Array(1 + rest.length);
      out.set(first, 0); out.set(rest, 1);
      return out;
    }
    return readBytes(Math.min(max, total));
  };

  const readJSON = async <T>(maxBytes = MAX_RPC_REPLY_BYTES, admit?: AdmitBytes): Promise<T> => {
    const hdr = await readBytes(4);
    const dv = new DataView(hdr.buffer, hdr.byteOffset, 4);
    const n = dv.getUint32(0, false);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error(`invalid JSON cap ${maxBytes}`);
    if (n > maxBytes) throw new RpcReplyTooLarge(`oversized JSON ${n} > ${maxBytes}`, n, maxBytes);
    const release = admit && n > RPC_REPLY_FREE_BYTES ? await admit(n) : undefined;
    try {
      const body = await readBytes(n);
      return JSON.parse(new TextDecoder().decode(body)) as T;
    } finally { release?.(); }
  };

  const readFrameLarge = async <T>(maxBytes: number, admit: AdmitBytes, large: { org: string }): Promise<T | StreamedExecReply> => {
    const hdr = await readBytes(4);
    const n = new DataView(hdr.buffer, hdr.byteOffset, 4).getUint32(0, false);
    if (n > maxBytes) throw new RpcReplyTooLarge(`oversized JSON ${n} > ${maxBytes}`, n, maxBytes);
    // The frame's length is in: the command has run. Whatever goes wrong from
    // here is never a transport failure to send again (that ran it twice).
    if (n <= MAX_RPC_REPLY_BYTES) {
      const release = n > RPC_REPLY_FREE_BYTES ? await admit(n) : undefined;
      try {
        return JSON.parse(new TextDecoder().decode(await readBytes(n))) as T;
      } catch (e) {
        throw new ExecReplyCut(`the command ran, but its reply was cut off (${(e as Error)?.message ?? e})`);
      } finally { release?.(); }
    }
    // Bounded by the RPC's deadline until its first chunk is in, and paced by
    // the client after (a minimum read rate, api/execLargeReply.ts). Each read
    // takes what has arrived, never waiting for a full chunk.
    return frameStream(n, (max) => readUpTo(max), () => { try { activeSock.destroy(); } catch {} }, EMPTY, {
      org: large.org,
      started: () => clearTimeout(timer),
    });
  };

  // Session deadline (absolute, from connect). A streamed read clears it once
  // the ack is in and relies on its own idle timers instead.
  const timer = setTimeout(() => { if (!activeSock.destroyed) activeSock.destroy(new Error("idle timeout")); }, timeoutMs);
  activeSock.on("close", () => clearTimeout(timer));
  // Begin paused.  A guest is allowed to stream a file immediately after its
  // ack, before the next `readBytes` call is registered.
  activeSock.pause();

  return {
    send,
    readBytes,
    readJSON,
    readFrameLarge,
    closed,
    clearDeadline: () => clearTimeout(timer),
    buffered: () => ({ bytes: total, peak, largestChunk, socketQueued: activeSock.readableLength ?? 0 }),
    close: () => { signal?.removeEventListener('abort', onAbort); try { activeSock.destroy(); } catch {} },
  };
  } catch (error) {
    signal?.removeEventListener('abort', onAbort);
    try { sock?.destroy(error as Error); } catch {}
    throw error;
  }
}

/** Test hooks for Unix-socket lifecycle and upload-framing regressions. */
export const _openSessionForTests = openSession;
export const _prefixedStreamForTests = prefixedStream;

// Cross-box deployment toggle. Unset = dial the local vsock unix socket
// (same-box layout, original behaviour). Set = POST the framed-JSON request
// to the host-agent's HTTPS proxy and treat its body as the framed-JSON
// reply. Same wire on both paths so callers stay naive.
//
// Set on the CP box's systemd unit when CP and sandbox host live on
// separate machines, with the matching cert pinned in PT_VSOCK_PROXY_CA.
const VSOCK_PROXY_URL         = process.env.PT_VSOCK_PROXY_URL ?? '';
export const VSOCK_PROXY_TOKEN_EXPORT = process.env.PT_VSOCK_PROXY_TOKEN ?? process.env.ADMIN_TOKEN ?? '';
export const VSOCK_PROXY_PORT_EXPORT  = parseInt(process.env.PT_VSOCK_PROXY_PORT ?? '18048');
const VSOCK_PROXY_TOKEN       = process.env.PT_VSOCK_PROXY_TOKEN ?? process.env.ADMIN_TOKEN ?? '';
// The trust bundle path always resolves (vsockCa.ts): PT_VSOCK_PROXY_CA when
// set, else /etc/platinum/vsock-ca.pem. An empty or absent bundle means "no
// host trusted yet" and dials proceed without a pinned CA exactly as when the
// variable was unset, rather than failing to read a file.
const VSOCK_PROXY_CA          = vsockCaPath();
// mTLS client cert/key — when the host-agent runs with PT_VSOCK_RPC_CLIENT_CA
// set, the proxy refuses connections that don't present a cert signed by that
// CA. Set the matching cert+key here so the CP can authenticate as itself.
const VSOCK_PROXY_CLIENT_CERT = process.env.PT_VSOCK_PROXY_CLIENT_CERT ?? '';
const VSOCK_PROXY_CLIENT_KEY  = process.env.PT_VSOCK_PROXY_CLIENT_KEY ?? '';

type VsockProxyTLS = { ca?: Buffer; cert?: Buffer; key?: Buffer } | undefined;
let _vsockProxyTLS: VsockProxyTLS;
let _vsockProxyTLSLoaded = false;
let _vsockProxyTLSGen = 0;
// The last value cached, kept across a reload (reloadVsockProxyTLS clears _vsockProxyTLS) for the empty-read
// and unreadable cert/key fallbacks below.
let _vsockProxyTLSLast: VsockProxyTLS;
// The bundle also reloads when its file changed on disk (vsockCaWatch.ts): a cert the region's other
// control-plane node accepted, synced into this node's file. One stat per 10 s window, never per RPC.
const VSOCK_CA_WATCH = VSOCK_PROXY_CA ? caChangeWatch(VSOCK_PROXY_CA, 10_000) : null;
export async function vsockProxyTLSOpts(): Promise<VsockProxyTLS> {
  if (_vsockProxyTLSLoaded) {
    // The cached value as of now: a reload landing during the stat below must not leave this call with nothing.
    const cached = _vsockProxyTLS;
    if (!VSOCK_CA_WATCH || !(await VSOCK_CA_WATCH.changed())) return cached;
    reloadVsockProxyTLS();
  }
  const gen = _vsockProxyTLSGen;
  const previous = _vsockProxyTLSLast;
  const fs = await import('node:fs/promises');
  const opts: { ca?: Buffer; cert?: Buffer; key?: Buffer } = {};
  const stamp = VSOCK_CA_WATCH ? await VSOCK_CA_WATCH.stamp() : null;
  if (VSOCK_PROXY_CA) {
    // An empty or missing bundle is "no host trusted yet", not an error...
    const ca = await fs.readFile(VSOCK_PROXY_CA).catch(() => Buffer.alloc(0));
    if (ca.length > 0) opts.ca = ca;
    // ...unless this process already had one: an empty read of a bundle that had certs is a file caught
    // mid-write (a sync, vsockCaWatch.ts), so keep what we had and look again next window.
    else if (previous?.ca) {
      // Cached without its stamp: the next window sees the mtime still differs and reads again.
      if (gen === _vsockProxyTLSGen) { _vsockProxyTLS = previous; _vsockProxyTLSLoaded = true; }
      return previous;
    }
  }
  // A cert or key that cannot be read right now (mid-rotation) keeps the previous one rather than failing
  // every dial; the first load still throws as before.
  if (VSOCK_PROXY_CLIENT_CERT) opts.cert = await fs.readFile(VSOCK_PROXY_CLIENT_CERT).catch((e) => { if (previous?.cert) return previous.cert; throw e; });
  if (VSOCK_PROXY_CLIENT_KEY)  opts.key  = await fs.readFile(VSOCK_PROXY_CLIENT_KEY).catch((e) => { if (previous?.key) return previous.key; throw e; });
  const val: VsockProxyTLS = Object.keys(opts).length ? opts : undefined;
  // Lost-update guard: if reloadVsockProxyTLS() fired while we were reading (a
  // /vsock-cert append landed mid-read), do NOT cache this possibly-stale snapshot
  // — return it for this call but leave the cache invalid so the next dial re-reads
  // the fresh bundle. Without this a probe load racing the append could re-cache the
  // OLD CA and leave the new host permanently unschedulable until the next reload.
  if (gen !== _vsockProxyTLSGen) return val;
  _vsockProxyTLS = val;
  _vsockProxyTLSLast = val;
  _vsockProxyTLSLoaded = true;
  if (VSOCK_CA_WATCH && stamp !== null) VSOCK_CA_WATCH.record(stamp);
  return _vsockProxyTLS;
}

// Invalidate the cached vsock-proxy TLS material so the NEXT dial re-reads
// PT_VSOCK_PROXY_CA (+ client cert/key) from disk. Called after a new host's
// self-signed vsock cert is appended to the CA bundle (POST .../vsock-cert) so
// the running CP trusts the host WITHOUT a restart — the 30s reachability probe
// re-calls vsockProxyTLSOpts() next cycle and picks up the new trust anchor live.
export function reloadVsockProxyTLS(): void {
  _vsockProxyTLSGen++;
  _vsockProxyTLSLoaded = false;
  _vsockProxyTLS = undefined;
}

// ── Guest RPC replies and the body budget ───────────────────────────────────
//
// A framed RPC reply (exec, run-code, files find/grep/watch, proc logs, ...)
// was read with `await r.arrayBuffer()`: up to the host's 16 MiB frame
// (vsockrpc.go "oversized framed reply"), then decoded and parsed, ~3x its size
// on the CP thread, and never counted. File reads have been budgeted since
// 2026-09-15 (readProxyReply above), and memoryAdmission.ts sheds only
// POST/PUT/PATCH, so ~80 parallel GET files/grep answering a 15 MB line could
// still carry the CP past its 6 GB cgroup.
//
// Now a reply over RPC_REPLY_FREE_BYTES is admitted by the in-memory body
// budget (bodyBudget.ts) for its size BEFORE it is buffered, and the lease is
// returned once the parse is done (parsed, failed, or aborted): exactly once.
// The size is known before the bytes: a declared Content-Length, or else the
// frame's own 4-byte length, read first. A reply the budget cannot admit within
// its normal wait (or the RPC's own deadline) is refused with
// BodyBudgetExhausted, the files path's refusal, holding no more than the
// chunk that carried the length. Replies at or under 1 MiB, nearly all of
// them, take no budget and read exactly as before.
const declaredLength = (h: string | null): number | null => {
  if (h === null || h.trim() === '') return null;
  const n = Number(h);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

/**
 * Parse one /v1/vsock-rpc reply ([u32 BE len][JSON]), admitting a large one
 * against the body budget first. `admit` defaults to acquireBodyBudget with its
 * normal wait, cut short by `signal` (the RPC's deadline).
 */
export async function readRpcReply<T>(r: Response, opts: { admit?: AdmitBytes; signal?: AbortSignal } = {}): Promise<T> {
  const admit: AdmitBytes = opts.admit ?? ((n) => acquireBodyBudget(n, BODY_BUDGET_WAIT_MS, opts.signal));
  const declared = declaredLength(r.headers.get('content-length'));
  if (declared !== null && declared <= RPC_REPLY_FREE_BYTES) {
    // The common case, unchanged: one native read, no budget.
    return parseRpcFrame<T>(new Uint8Array(await r.arrayBuffer()));
  }
  if (declared !== null && declared > 4 + MAX_RPC_REPLY_BYTES) {
    r.body?.cancel().catch(() => {});
    throw new RpcReplyTooLarge(`oversized proxy reply ${declared} > 4+${MAX_RPC_REPLY_BYTES}`, declared - 4);
  }
  if (declared !== null) {
    // Admitted before a byte is read.
    let release: () => void;
    try { release = await admit(declared); } catch (e) { r.body?.cancel().catch(() => {}); throw e; }
    try { return parseRpcFrame<T>(new Uint8Array(await r.arrayBuffer())); }
    finally { release(); }
  }
  // No Content-Length (the host's large replies are chunked): the frame length first.
  if (!r.body) throw new Error('short proxy reply (0B)');
  const reader = r.body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  let head = new Uint8Array(0);
  try {
    while (head.length < 4) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      if (!head.length) { head = value; continue; }
      const next = new Uint8Array(head.length + value.length);
      next.set(head, 0); next.set(value, head.length);
      head = next;
    }
  } catch (e) { cancel(); throw e; }
  if (head.length < 4) throw new Error(`short proxy reply (${head.length}B)`);
  const n = new DataView(head.buffer, head.byteOffset, 4).getUint32(0, false);
  if (n > MAX_RPC_REPLY_BYTES) { cancel(); throw new RpcReplyTooLarge(`oversized proxy reply frame ${n} > ${MAX_RPC_REPLY_BYTES}`, n); }
  let release: (() => void) | undefined;
  if (n > RPC_REPLY_FREE_BYTES) {
    try { release = await admit(n); } catch (e) { cancel(); throw e; }
  }
  try {
    const json = new Uint8Array(n);
    let have = Math.min(n, head.length - 4);
    json.set(head.subarray(4, 4 + have), 0);
    let seen = head.length;
    head = new Uint8Array(0);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      seen += value.length;
      if (have < n) {
        const take = Math.min(value.length, n - have);
        json.set(value.subarray(0, take), have);
        have += take;
      } else if (seen > 4 + MAX_RPC_REPLY_BYTES) {
        cancel(); break; // bytes past the frame are never held, and never read without end
      }
    }
    if (have < n) throw new Error(`truncated proxy reply ${4 + have} < 4+${n}`);
    return JSON.parse(new TextDecoder().decode(json)) as T;
  } catch (e) { cancel(); throw e; }
  finally { release?.(); }
}

/**
 * readRpcReply for an exec allowed a reply over 16 MiB (execInvmLargeReply).
 * The frame's own length is read first, whatever the headers say. A frame over
 * `large.maxBytes` is refused unread. One at or under 16 MiB is admitted by the
 * body budget and parsed, as readRpcReply does. A larger one is passed on as a
 * StreamedExecReply over the response body: never held, never parsed here.
 */
export async function readRpcReplyLarge<T>(
  r: Response, large: LargeRpc,
  opts: { signal?: AbortSignal; admit?: AdmitBytes } = {},
): Promise<T | StreamedExecReply> {
  const admit: AdmitBytes = opts.admit ?? ((n) => acquireBodyBudget(n, BODY_BUDGET_WAIT_MS, opts.signal));
  const declared = declaredLength(r.headers.get('content-length'));
  if (declared !== null && declared > 4 + large.maxBytes) {
    r.body?.cancel().catch(() => {});
    throw new RpcReplyTooLarge(`oversized proxy reply ${declared} > 4+${large.maxBytes}`, declared - 4, large.maxBytes);
  }
  if (!r.body) throw new Error('short proxy reply (0B)');
  const reader = r.body.getReader();
  const cancel = (reason?: unknown) => { reader.cancel(reason).catch(() => {}); };
  let head = new Uint8Array(0);
  try {
    while (head.length < 4) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      if (!head.length) { head = value; continue; }
      const next = new Uint8Array(head.length + value.length);
      next.set(head, 0); next.set(value, head.length);
      head = next;
    }
  } catch (e) { cancel(); throw e; }
  if (head.length < 4) throw new Error(`short proxy reply (${head.length}B)`);
  const n = new DataView(head.buffer, head.byteOffset, 4).getUint32(0, false);
  if (n > large.maxBytes) { cancel(); throw new RpcReplyTooLarge(`oversized proxy reply frame ${n} > ${large.maxBytes}`, n, large.maxBytes); }
  if (n > MAX_RPC_REPLY_BYTES) {
    return frameStream(n, async () => { const { value, done } = await reader.read(); return done ? null : value; }, cancel, head.subarray(4),
      { org: large.org });
  }
  let release: (() => void) | undefined;
  try { release = n > RPC_REPLY_FREE_BYTES ? await admit(n) : undefined; }
  catch (e) { cancel(); throw e; }
  try {
    const json = new Uint8Array(n);
    let have = Math.min(n, head.length - 4);
    json.set(head.subarray(4, 4 + have), 0);
    let seen = head.length;
    head = new Uint8Array(0);
    // Read to the body's end, as readRpcReply does, so the connection goes back
    // to the pool; bytes past the frame are never held, and never read without end.
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      seen += value.length;
      if (have < n) {
        const take = Math.min(value.length, n - have);
        json.set(value.subarray(0, take), have);
        have += take;
      } else if (seen > 4 + n) {
        cancel(); break;
      }
    }
    if (have < n) throw new Error(`truncated proxy reply ${4 + have} < 4+${n}`);
    return JSON.parse(new TextDecoder().decode(json)) as T;
  } catch (e) { cancel(); throw e; }
  finally { release?.(); }
}

function parseRpcFrame<T>(raw: Uint8Array): T {
  if (raw.length < 4) throw new Error(`short proxy reply (${raw.length}B)`);
  const n = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, false);
  if (raw.length < 4 + n) throw new Error(`truncated proxy reply ${raw.length} < 4+${n}`);
  return JSON.parse(new TextDecoder().decode(raw.subarray(4, 4 + n))) as T;
}

/** upkeepInvm's: the call is made once, and not begun past `until`. */
type Upkeep = { until: number; host?: ReadinessProxyRow };

async function rpcJSONViaProxy<T>(sandboxId: string, body: any, timeoutMs: number, large?: LargeRpc, upkeep?: Upkeep): Promise<T> {
  const buf = jsonHeader(body);
  const tlsOpts = await vsockProxyTLSOpts();
  const proxyURL = upkeep?.host ? cacheProxyRow(sandboxId, upkeep.host, Date.now(), false) : await vsockProxyURLFor(sandboxId);
  if (upkeep && (timeoutMs = upkeep.until - Date.now()) <= 0) throw new Error(`no time left to ask ${sandboxId}`);
  // Resolved ONCE, outside the retry, on purpose: the loop must be able to prove
  // that the ConnectionRefused it matches came from dialling the host agent. If
  // the DB lookup were inside it, a refused Postgres connection would wear the
  // same shape and get 12s of retries it has no business receiving.
  const once = async (): Promise<T> => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(`${proxyURL}/v1/vsock-rpc/${encodeURIComponent(sandboxId)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${VSOCK_PROXY_TOKEN}`,
          'content-type': 'application/octet-stream',
          // Only on an org's large exec: every other request is sent as before.
          ...(large ? { 'x-pt-max-reply-bytes': String(large.maxBytes) } : {}),
        },
        body: buf,
        signal: ctl.signal,
        // @ts-ignore Bun-specific: pin the host-agent's self-signed cert + optional client cert
        tls: tlsOpts,
      });
      if (!r.ok) {
        const text = await r.text().catch(() => '');
        const over = r.status === 502 ? HOST_OVERSIZED_REPLY.exec(text) : null;
        // A host that names no cap held the frame to 16 MiB: it predates
        // x-pt-max-reply-bytes, or was not asked (RpcReplyTooLarge's default).
        if (over) throw new RpcReplyTooLarge(`vsock-rpc proxy ${r.status}: ${text}`, Number(over[1]), ...(over[2] ? [Number(over[2])] : []));
        // The host had no slot for the reply when it started, and said so before any 200.
        const busy = large && r.status === 503 ? HOST_LARGE_STREAMS_BUSY.exec(text) : null;
        if (busy) throw execOutputBusy('host', Number(busy[2]));
        const failed = new Error(`vsock-rpc proxy ${r.status}: ${text}`);
        // The host says how far it got (rpcRequestDelivered / rpcReplyStarted).
        if (r.status === 502 && HOST_READ_BODY_FAILED.test(text)) throw markReplyStarted(failed);
        if (r.status === 502 && HOST_READ_HEADER_FAILED.test(text)) throw markRequestDelivered(failed);
        throw failed;
      }
      if (large) {
        // The host answered: the command ran. Whatever goes wrong from here is
        // never a transport failure to send again (that ran it twice).
        try { return await readRpcReplyLarge<T>(r, large, { signal: ctl.signal }) as T; }
        catch (e) {
          if (e instanceof RpcReplyTooLarge || e instanceof ExecReplyInvalid || e instanceof ExecReplyCut || e instanceof ExecOutputBusy) throw e;
          throw new ExecReplyCut(`the command ran, but its reply was cut off (${(e as Error)?.message ?? e})`);
        }
      }
      // A 2xx: the host holds the guest's whole reply (rpcReplyStarted).
      try { return await readRpcReply<T>(r, { signal: ctl.signal }); }
      catch (e) { throw ctl.signal.aborted ? e : markReplyStarted(e); }
    } finally {
      clearTimeout(timer);
    }
  };
  // A ping is a liveness QUESTION and "I could not reach the host agent" is one
  // of its valid answers — pingInvm classifies it 'host-unreachable' and
  // probeReadinessInvm returns null ("no opinion"), neither of which destroys
  // anything. Riding out the restart here would not improve either answer and
  // would cost the reconciler dearly: it pings in batches and AWAITS each batch,
  // so 12s per silent sandbox would stall the tick that keeps the fleet honest.
  if (body?.op === 'ping' || upkeep) return await once();
  return await retryWhileHostAgentRestarts(once, {
    what: `${body?.op ?? 'rpc'} ${sandboxId}`,
    hostHeartbeating: hostHeartbeating(sandboxId),
    budgetMs: RESTART_RETRY_BUDGET_MS,
    delayMs: RESTART_RETRY_DELAY_MS,
  });
}

// Host-level reachability probe of the EXACT path exec/files use: an HTTPS POST
// to the host's vsock-rpc proxy (:18048) with the same TLS + bearer. We don't
// need a real sandbox — ANY HTTP response (even a 502 "no such sandbox") proves
// CP->host:18048 (network + TLS + auth + proxy) is alive. A timeout / refused /
// network error means the CP cannot reach this host's data plane, so it must
// not be scheduled onto (the heartbeat only proves host->CP, the wrong way).
//
// Same-box detection mirrors viaProxy() at host granularity: a host whose
// registered public/internal IP is bound to one of OUR interfaces shares this
// machine, so exec/files dial local unix sockets — there is no CP->host hop
// to probe (and the host-side proxy is legitimately optional there:
// PT_VSOCK_RPC_LISTEN unset = no listener). Gating this on PT_VSOCK_PROXY_URL
// being unset, as before viaProxy() existed, skipped the probe for EVERY host
// in a split-box CP with the var unset — all hosts stayed proxy_reachable and
// the waw-3 blind spot (host->CP heartbeat fine, CP->host:18048 dead) was
// back open in what is now the default multi-host config.
const localAddrCache = { addrs: null as Set<string> | null, at: 0 };
function isLocalInterfaceAddr(ip: string | null | undefined): boolean {
  if (!ip) return false;
  if (!localAddrCache.addrs || Date.now() - localAddrCache.at > 60_000) {
    const set = new Set<string>();
    for (const addrs of Object.values(networkInterfaces())) {
      for (const a of addrs ?? []) set.add(a.address.split('%')[0]);
    }
    localAddrCache.addrs = set;
    localAddrCache.at = Date.now();
  }
  return localAddrCache.addrs.has(ip.split('%')[0]);
}

/** Last probe failure reason per host public IP — surfaced in the
 *  proxy_unreachable host event so a silent scheduling-exclusion explains
 *  itself (FAA). Cleared on the next successful probe. */
export const lastHostProbeError = new Map<string, string>();

/**
 * Hosts this CP currently reaches on their PUBLIC :18048 because the private path
 * is down, keyed by public_ip. RPC (cacheProxyRow) follows it; the next probe that
 * reaches the private address clears it.
 *
 * prod us-east 2026-11-19: a provider power cycle renamed the CP's private NIC,
 * netplan (matched by name) left it with no address, and every RPC and probe
 * dialled only internal_ip. A healthy host was "unreachable" and the region could
 * place nothing for 3 h, while the host's public :18048 (TLS pinned to our CA,
 * bearer-token gated, the path EU hosts already admit) was one firewall rule away.
 * A host that does not admit the CP's public address fails the second dial and is
 * excluded exactly as before. PT_VSOCK_PUBLIC_FALLBACK=0 turns the fallback off.
 */
const publicPathHosts = new Set<string>();
const PUBLIC_FALLBACK = process.env.PT_VSOCK_PUBLIC_FALLBACK !== '0';

/** Test-only. */
export function __resetPublicPathForTest(): void { publicPathHosts.clear(); _proxyCache.clear(); _proxyInflight.clear(); _proxyForgotten.clear(); }
/** Is RPC to this host (by public_ip) currently on the public fallback path? */
export function usingPublicPath(publicIp: string): boolean { return publicPathHosts.has(publicIp); }

/**
 * Which :18048 address answers. Private first (the path RPC prefers); the public
 * address only when the private one fails and it is a different address.
 * `dial` resolves null when the proxy answered, else the failure reason.
 */
export async function probeProxyAddresses(
  publicIp: string | null, internalIp: string | null,
  dial: (address: string) => Promise<string | null>,
  allowPublicFallback: boolean = PUBLIC_FALLBACK,
): Promise<{ ok: boolean; via: 'internal' | 'public' | null; reason: string | null }> {
  const primary = internalIp || publicIp;
  if (!primary) return { ok: false, via: null, reason: 'no address' };
  const first = await dial(primary);
  if (first === null) return { ok: true, via: internalIp ? 'internal' : 'public', reason: null };
  if (!allowPublicFallback || !internalIp || !publicIp || internalIp === publicIp) {
    return { ok: false, via: null, reason: first };
  }
  const second = await dial(publicIp);
  if (second === null) return { ok: true, via: 'public', reason: first };
  return { ok: false, via: null, reason: `internal ${internalIp}: ${first}; public ${publicIp}: ${second}` };
}

async function dialProxyProbe(target: string, timeoutMs: number): Promise<string | null> {
  const tlsOpts = await vsockProxyTLSOpts();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`https://${target}:${PROXY_PORT}/v1/vsock-rpc/__health_probe__`, {
      method: 'POST',
      headers: { authorization: `Bearer ${VSOCK_PROXY_TOKEN}`, 'content-type': 'application/octet-stream' },
      body: jsonHeader({ op: 'ping' }),
      signal: ctl.signal,
      // @ts-ignore Bun-specific TLS pinning, same as rpcJSONViaProxy
      tls: tlsOpts,
    });
    await r.arrayBuffer().catch(() => {});     // drain so the socket is released
    return null;                               // proxy answered → path is reachable
  } catch (e: any) {
    // FAA: record WHY (cert verify / TLS handshake / refused / timeout) so a
    // silent scheduling-exclusion is diagnosable in seconds, not hours. waw-3
    // sat excluded for ~3 weeks because its :18048 served a CA:FALSE cert
    // (rejected by the CP's pinned CA as x509 'self-signed certificate') and
    // this catch logged nothing — looked identical to a network partition.
    return (e?.message ?? String(e)).slice(0, 200);
  } finally {
    clearTimeout(timer);
  }
}

function notePath(publicIp: string, internalIp: string | null, viaPublic: boolean, reason: string | null): void {
  const had = publicPathHosts.has(publicIp);
  if (viaPublic === had) return;
  if (viaPublic) publicPathHosts.add(publicIp); else publicPathHosts.delete(publicIp);
  _proxyCache.clear();                         // RPC re-resolves onto the path that answers
  if (viaPublic) {
    console.warn(`[host-health] CP->${internalIp}:${PROXY_PORT} (private) failed: ${reason}; RPC to ${publicIp} now uses its public address`);
    void import('./capabilityLoss').then(({ capabilityLost }) => capabilityLost(
      'host.proxy.private_path_down',
      `the private path to host ${publicIp} (${internalIp}) does not answer on :${PROXY_PORT} (${reason}); the control ` +
        `plane is using the host's public address instead, so sandboxes keep working. Check this CP's private ` +
        `network interface and route.`,
      { publicIp, internalIp, reason }, 'warning')).catch(() => {});
  } else {
    console.log(`[host-health] CP->${internalIp}:${PROXY_PORT} (private) answers again; RPC to ${publicIp} back on the private path`);
  }
}

/** Whether a probe that answered on `via` says the host's private path is down: only from a node that tried it
 *  (not one that dials public), for a host whose private address differs from its public one. */
export function privatePathDown(dialPublic: boolean, via: string | null | undefined, publicIp: string, internalIp: string | null): boolean {
  return !dialPublic && via === 'public' && !!internalIp && internalIp !== publicIp;
}

export async function probeHostProxy(publicIp: string, timeoutMs = 4000, internalIp?: string | null): Promise<boolean> {
  // With PT_VSOCK_PROXY_URL set (legacy forced-proxy mode) every RPC travels
  // the network even same-box, so the network path is always the one to probe.
  if (!VSOCK_PROXY_URL) {
    // Escape hatch for NAT'd single-box layouts where neither registered IP
    // is bound to a local interface (the old unconditional fail-open).
    if (process.env.PT_VSOCK_SAME_BOX === '1') return true;
    if (isLocalInterfaceAddr(publicIp) || isLocalInterfaceAddr(internalIp)) return true;
  }
  // Probe the SAME path RPC uses (vsockProxyURLFor prefers internal_ip): when a
  // private network is configured, the public IP may not even carry :18048. If
  // the private path is down, the public address is tried before the host is
  // called unreachable (publicPathHosts above).
  // A node that dials public (PT_VSOCK_DIAL_PUBLIC) probes the address its RPC uses, not a private one it cannot
  // reach. It never tried the private path, so it says nothing about it: no publicPathHosts entry, no
  // private_path_down warning, and (hostHealth.ts) no hosts.proxy_via write that would move the region's other
  // nodes, which are on the private network, onto public addresses.
  const pub = dialsPublic();
  const verdict = await probeProxyAddresses(publicIp || null, pub ? null : (internalIp ?? null), (a) => dialProxyProbe(a, timeoutMs));
  if (verdict.ok) {
    lastHostProbeError.delete(publicIp);
    notePath(publicIp, internalIp ?? null, privatePathDown(pub, verdict.via, publicIp, internalIp ?? null), verdict.reason);
    return true;
  }
  const reason = verdict.reason ?? 'unreachable';
  lastHostProbeError.set(publicIp, reason);
  console.warn(`[host-health] CP->${publicIp}:${PROXY_PORT} probe failed: ${reason}`);
  return false;                                // timeout / ECONNREFUSED / TLS / network — unreachable
}

async function rpcJSON<T>(sandboxId: string, body: any, timeoutMs: number, large?: LargeRpc, upkeep?: Upkeep): Promise<T> {
  if (viaProxy(sandboxId)) return rpcJSONViaProxy<T>(sandboxId, body, timeoutMs, large, upkeep);
  let sess: Awaited<ReturnType<typeof openSession>>;
  try { sess = await openSession(sandboxId, timeoutMs); }
  catch (e) { throw markRpcError(e, REQUEST_NOT_SENT); }
  let sent = false;
  let handedOff = false;
  try {
    await sess.send(jsonHeader(body));
    sent = true;
    if (large) {
      const out = await sess.readFrameLarge<T>(large.maxBytes, (n) => acquireBodyBudget(n, Math.min(BODY_BUDGET_WAIT_MS, timeoutMs)),
        { org: large.org });
      // A streamed reply owns the session now; it closes it when it ends.
      handedOff = isStreamedExecReply(out);
      return out as T;
    }
    // Same budget as the proxy path (readRpcReply), its wait bounded by this RPC's deadline.
    return await sess.readJSON<T>(undefined, (n) => acquireBodyBudget(n, Math.min(BODY_BUDGET_WAIT_MS, timeoutMs)));
  } catch (e) {
    // Any byte from the guest is its reply to this request (rpcReplyStarted);
    // a sent request with none back may have run (rpcRequestDelivered).
    if (sess.buffered().peak > 0) throw markReplyStarted(e);
    throw sent ? markRequestDelivered(e) : e;
  } finally {
    if (!handedOff) sess.close();
  }
}
