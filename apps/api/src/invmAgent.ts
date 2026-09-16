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

const GUEST_PORT = 18047;
// A local vsock session must not let Node's flowing-mode `data` listener turn
// an unread guest response into an unbounded array of Buffers.  Reads below
// resume only while a caller has asked for bytes; one Node high-water chunk is
// the most that can remain after it pauses again.
const VSOCK_SESSION_BUFFER_BYTES = 256 * 1024;
const MAX_STREAM_RPC_ACK_BYTES = 64 * 1024;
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
async function vsockProxyURLFor(sandboxId: string): Promise<string> {
  const now = Date.now();
  const cached = _proxyCache.get(sandboxId);
  if (cached && cached.until > now) return cached.url;
  // host_alive rides along on the lookup the dial already does — no extra query,
  // no extra round-trip — and is what lets a refused connection be told apart
  // from a dead box (see hostHeartbeating below). 60s matches the freshness
  // window the scheduler, /status and probation already use, and is ~3.5x the
  // longest gap a restart can open: the slowest of 72 measured prod restarts had
  // :18048 back in 11.5s and the heartbeat ticker is 5s (main.go 1309).
  const rows = await db.execute(sqlExpr`
    SELECT h.public_ip, h.internal_ip, h.region,
           (h.last_heartbeat > now() - interval '60 seconds') AS host_alive
      FROM ${sandboxes} s
      JOIN ${hosts} h ON h.id = s.host_id
     WHERE s.id = ${sandboxId}
     LIMIT 1
  `) as Array<{ public_ip: string; internal_ip: string | null; region: string | null; host_alive: boolean }>;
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
  const hostRegion = rows[0]?.region ?? null;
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
  const hostIp = rows[0]?.internal_ip || rows[0]?.public_ip;
  if (rows.length === 0 || !hostIp) {
    // Fall back to the legacy single-host env. Useful before the sandbox row
    // exists (rare race) or in single-host dev setups.
    if (VSOCK_PROXY_URL) return VSOCK_PROXY_URL;
    throw new Error(`vsock proxy URL: no host for sandbox ${sandboxId}`);
  }
  const url = `https://${hostIp}:${PROXY_PORT}`;
  // Fail OPEN: only a definite false disables the restart retry. An absent or
  // unexpected value means we did not learn anything about the host, and the
  // retry — which is safe on this error by construction — is the right default.
  _proxyCache.set(sandboxId, { url, hostHeartbeating: rows[0].host_alive !== false, until: now + PROXY_CACHE_TTL_MS });
  return url;
}

/** Was this sandbox's host heartbeating as of the lookup vsockProxyURLFor just
 *  did? Unknown (legacy PT_VSOCK_PROXY_URL path, no host row) reads as yes. */
function hostHeartbeating(sandboxId: string): boolean {
  return _proxyCache.get(sandboxId)?.hostHeartbeating ?? true;
}

// shareRequest forwards an HTTP request to the per-host-agent /v1/share/<sbx>/<op>
// endpoint. It bypasses vsock — the file ops operate directly on the host-side
// virtio-fs share directory (<jailDir>/share), which is mirrored into the guest
// at /mnt/pt-share by the virtio-fs daemon. Used by sandboxesRoute's /share/*
// handlers; the request/response semantics are 1:1 with the host-agent route.
export async function shareRequest(opts: {
  sandboxId: string;
  op: 'list' | 'stat' | 'get' | 'put' | 'mkdir' | 'delete';
  method: 'GET' | 'POST' | 'DELETE';
  path?: string;          // relative inside the share root (default "")
  body?: any;             // for PUT only — passes straight to fetch (Uint8Array/ReadableStream/etc.)
  recursive?: boolean;    // for DELETE only
  timeoutMs?: number;
}): Promise<Response> {
  const proxyURL = await vsockProxyURLFor(opts.sandboxId);
  const tlsOpts = await vsockProxyTLSOpts();
  const q = new URLSearchParams();
  if (opts.path) q.set('path', opts.path);
  if (opts.recursive) q.set('recursive', '1');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 120_000);
  try {
    return await fetch(`${proxyURL}/v1/share/${encodeURIComponent(opts.sandboxId)}/${opts.op}?${q}`, {
      method: opts.method,
      headers: { authorization: `Bearer ${VSOCK_PROXY_TOKEN}` },
      body: opts.body ?? null,
      signal: ctl.signal,
      // @ts-ignore Bun pin
      tls: tlsOpts,
    });
  } finally { clearTimeout(timer); }
}

// Same lookup as vsockProxyURLFor but returns just the hostname — used by the
// terminal WS bridge which speaks raw TLS to the host-agent (not via fetch).
export async function vsockProxyHostFor(sandboxId: string): Promise<string | null> {
  const url = await vsockProxyURLFor(sandboxId).catch(() => '');
  if (!url) return null;
  try { return new URL(url).hostname; } catch { return null; }
}
export const vsockProxyPort: () => number = () => PROXY_PORT;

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

type ExecResult = { ok: boolean; stdout?: string; stderr?: string; exit_code?: number; error?: string };

// In-flight exec counter per sandbox. The phantom-running reaper in
// reconciler.ts queries this to skip sandboxes that are mid-call (e.g.
// long CUDA inference, multi-GB pip install) — invm-agent legitimately
// can't answer a fresh ping while a heavy exec is hogging vsock.
const _inFlightExecs = new Map<string, number>();
export function hasInFlightExec(sandboxId: string): boolean {
  return (_inFlightExecs.get(sandboxId) ?? 0) > 0;
}

export async function execInvm(sandboxId: string, cmd: string[], timeoutMs = 30000): Promise<ExecResult> {
  _inFlightExecs.set(sandboxId, (_inFlightExecs.get(sandboxId) ?? 0) + 1);
  try {
    return await rpcJSON<ExecResult>(sandboxId, { op: "exec", cmd, timeout_ms: timeoutMs }, timeoutMs + 2000);
  } finally {
    const c = (_inFlightExecs.get(sandboxId) ?? 1) - 1;
    if (c <= 0) _inFlightExecs.delete(sandboxId); else _inFlightExecs.set(sandboxId, c);
  }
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
    const r = await rpcJSON<{ ok: boolean; runtimeReady?: boolean; runtimeReason?: string }>(
      sandboxId, { op: 'ping' }, timeoutMs,
    );
    if (!r?.ok) return { alive: false, runtimeReady: null, runtimeReason: null };
    return {
      alive: true,
      runtimeReady: typeof r.runtimeReady === 'boolean' ? r.runtimeReady : null,
      runtimeReason: r.runtimeReason ?? null,
    };
  } catch {
    return null;
  }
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

export async function statFile(sandboxId: string, path: string) {
  return await rpcJSON<{ ok: boolean; size?: number; mode?: number; is_dir?: boolean; mtime?: number; error?: string }>(
    sandboxId, { op: "stat_file", path }, 5000);
}
export async function listDir(sandboxId: string, path: string) {
  return await rpcJSON<{ ok: boolean; entries?: Array<{ name: string; size: number; mode: number; is_dir: boolean }>; error?: string }>(
    sandboxId, { op: "list_dir", path }, 5000);
}
export async function deletePath(sandboxId: string, path: string, recurse = false) {
  return await rpcJSON<{ ok: boolean; error?: string }>(sandboxId, { op: "delete_path", path, recurse }, 10000);
}
export async function mkdir(sandboxId: string, path: string, mode = 0o755) {
  return await rpcJSON<{ ok: boolean; error?: string }>(sandboxId, { op: "mkdir", path, mode }, 5000);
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
 * `admit`, when given, is asked for the bytes ABOUT to be held in memory once
 * the guest has said how big the file is and before they are read - the
 * control plane's in-memory body budget (bodyBudget.ts). The returned release
 * is handed back to the caller, who owns the buffer's lifetime.
 */
export type AdmitBytes = (bytes: number) => Promise<() => void>;

export async function readFile(sandboxId: string, path: string, timeoutMs = 120000, admit?: AdmitBytes): Promise<{ size: number; mode: number; data: Uint8Array; release?: () => void }> {
  if (viaProxy(sandboxId)) return readFileViaProxy(sandboxId, path, timeoutMs, admit);
  const sess = await openSession(sandboxId, timeoutMs);
  try {
    await sess.send(jsonHeader({ op: "read_file", path }));
    const ack = await sess.readJSON<{ ok: boolean; size: number; mode: number; error?: string }>(MAX_STREAM_RPC_ACK_BYTES);
    if (!ack.ok) throw new Error(ack.error || "read_file failed");
    if (ack.size > MAX_BUFFERED_FILE_BYTES) throw new Error(`file too large: ${ack.size} > ${MAX_BUFFERED_FILE_BYTES}`);
    const release = admit ? await admit(ack.size) : undefined;
    try {
      const data = ack.size > 0 ? await sess.readBytes(ack.size) : new Uint8Array(0);
      return { size: ack.size, mode: ack.mode, data, release };
    } catch (e) { release?.(); throw e; }
  } finally {
    sess.close();
  }
}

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
  const rawSize = bodyBytesOf(ack);
  if (!Number.isSafeInteger(rawSize) || rawSize < 0) {
    reader.cancel().catch(() => {});
    throw new Error(`invalid rpc body size ${rawSize}`);
  }
  const size = rawSize;
  if (size > maxBytes) { reader.cancel().catch(() => {}); throw new Error(`file too large: ${size} > ${maxBytes}`); }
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

/** Parse the framed acknowledgement, then expose its payload without buffering it. */
export async function readProxyReplyStream<A extends { ok: boolean; error?: string }>(
  r: Response,
  bodyBytesOf: (ack: A) => number,
  admit?: AdmitBytes,
  maxBytes = MAX_BUFFERED_FILE_BYTES,
  onDone?: () => void,
): Promise<{ ack: A; body: ReadableStream<Uint8Array>; release?: () => void }> {
  if (!r.body) throw new Error('vsock rpc proxy: no response body');
  const reader = r.body.getReader();
  let buf = new Uint8Array(0);
  let pending = new Uint8Array(0);
  let finalized = false;
  const finalize = (reason?: unknown) => {
    if (finalized) return;
    finalized = true;
    // Drop every retained source reference before notifying the caller. The
    // direct response bridge may release its budget immediately in onDone.
    buf = new Uint8Array(0);
    pending = new Uint8Array(0);
    try { onDone?.(); } catch {}
    void reader.cancel(reason).catch(() => {}).finally(() => {
      try { reader.releaseLock(); } catch {}
    });
  };
  const failBeforeBody = (error: Error): never => {
    finalize(error);
    throw error;
  };
  const fill = async (need: number) => {
    while (buf.length < need) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      const next = new Uint8Array(buf.length + value.length);
      next.set(buf); next.set(value, buf.length); buf = next;
    }
  };
  try {
    await fill(4);
    if (buf.length < 4) failBeforeBody(new Error(`short rpc reply (${buf.length}B)`));
    const n = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0, false);
    if (n > MAX_STREAM_RPC_ACK_BYTES) failBeforeBody(new Error(`oversized streamed rpc ack ${n} > ${MAX_STREAM_RPC_ACK_BYTES}`));
    await fill(4 + n);
    if (buf.length < 4 + n) failBeforeBody(new Error(`truncated rpc ack ${buf.length} < 4+${n}`));
    let ack!: A;
    try { ack = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + n))) as A; }
    catch (error) { failBeforeBody(error instanceof Error ? error : new Error(String(error))); }
    if (!ack.ok) failBeforeBody(new Error(ack.error || 'rpc failed'));
    const size = bodyBytesOf(ack);
    if (!Number.isSafeInteger(size) || size < 0) failBeforeBody(new Error(`invalid rpc body size ${size}`));
    if (size > maxBytes) failBeforeBody(new Error(`file too large: ${size} > ${maxBytes}`));
    let release: (() => void) | undefined;
    try { if (admit) release = await admit(size); }
    catch (error) { failBeforeBody(error instanceof Error ? error : new Error(String(error))); }
    pending = buf.subarray(4 + n);
    buf = new Uint8Array(0);
    let remaining = size;
    const fail = (controller: ReadableStreamDefaultController<Uint8Array>, error: Error) => {
      finalize(error);
      try { controller.error(error); } catch {}
    };
    return { ack, release, body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (remaining === 0) { finalize(); controller.close(); return; }
          while (!pending.length) {
            const next = await reader.read();
            if (next.done) { fail(controller, new Error(`truncated rpc body ${size - remaining} < ${size}`)); return; }
            pending = next.value ?? new Uint8Array(0);
          }
          if (pending.length > remaining) { fail(controller, new Error(`extra rpc body bytes after ${size}`)); return; }
          const take = Math.min(pending.length, remaining, BODY_STREAM_CHUNK_BYTES);
          controller.enqueue(pending.slice(0, take));
          pending = pending.slice(take);
          remaining -= take;
        } catch (error) { fail(controller, error instanceof Error ? error : new Error(String(error))); }
      },
      cancel(reason) { finalize(reason); },
    }) };
  } catch (error) {
    finalize(error);
    throw error;
  }
}
const BODY_STREAM_CHUNK_BYTES = 64 * 1024;

function sessionFileStream(sess: Session, sourceBytes: number, skipBytes: number, outputBytes: number): ReadableStream<Uint8Array> {
  let sourceRemaining = sourceBytes;
  let skip = skipBytes;
  let outputRemaining = outputBytes;
  let closed = false;
  const close = () => { if (!closed) { closed = true; sess.close(); } };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (outputRemaining === 0) { close(); controller.close(); return; }
        while (skip > 0) {
          const n = Math.min(skip, sourceRemaining, BODY_STREAM_CHUNK_BYTES);
          if (!n) throw new Error('truncated rpc body while skipping range');
          await sess.readBytes(n); sourceRemaining -= n; skip -= n;
        }
        const n = Math.min(outputRemaining, sourceRemaining, BODY_STREAM_CHUNK_BYTES);
        if (!n) throw new Error('truncated rpc body');
        const bytes = await sess.readBytes(n);
        sourceRemaining -= n; outputRemaining -= n;
        controller.enqueue(bytes);
      } catch (e) { close(); controller.error(e); }
    },
    cancel() { close(); },
  });
}

function sliceReadableStream(source: ReadableStream<Uint8Array>, skipBytes: number, outputBytes: number): ReadableStream<Uint8Array> {
  const reader = source.getReader(); let skip = skipBytes; let remaining = outputBytes;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (remaining === 0) { await reader.cancel(); controller.close(); return; }
        for (;;) {
          const item = await reader.read();
          if (item.done) { controller.error(new Error('truncated rpc body while reading range')); return; }
          let chunk = item.value;
          if (skip) { const n = Math.min(skip, chunk.length); skip -= n; chunk = chunk.subarray(n); if (!chunk.length) continue; }
          const out = chunk.slice(0, Math.min(chunk.length, remaining));
          remaining -= out.length;
          controller.enqueue(out);
          return;
        }
      } catch (e) { controller.error(e); }
    },
    cancel(reason) { reader.cancel(reason).catch(() => {}); },
  });
}

export async function readFileStream(sandboxId: string, path: string, timeoutMs = 120000, admit?: AdmitBytes, range?: { offset: number; length: number }, signal?: AbortSignal): Promise<{ size: number; mode: number; body: ReadableStream<Uint8Array>; returned: number; eof: boolean; release?: () => void }> {
  if (signal?.aborted) throw Object.assign(new Error('file read aborted'), { name: 'AbortError' });
  if (viaProxy(sandboxId)) return readFileStreamViaProxy(sandboxId, path, timeoutMs, admit, range, signal);
  const sess = await openSession(sandboxId, timeoutMs, signal);
  try {
    await sess.send(jsonHeader({ op: 'read_file', path, ...(range ? { offset: range.offset, limit: range.length } : {}) }));
    const ack = await sess.readJSON<{ ok: boolean; size: number; mode: number; returned?: number; eof?: boolean; error?: string }>(MAX_STREAM_RPC_ACK_BYTES);
    if (!ack.ok) throw new Error(ack.error || 'read_file failed');
    if (!Number.isSafeInteger(ack.size) || ack.size < 0 || (!range && ack.size > MAX_BUFFERED_FILE_BYTES)) throw new Error(`file too large: ${ack.size} > ${MAX_BUFFERED_FILE_BYTES}`);
    const legacy = range && ack.returned === undefined;
    const returned = range ? (legacy ? Math.max(0, Math.min(range.length, ack.size - range.offset)) : ack.returned) : ack.size;
    if (!Number.isSafeInteger(returned) || returned! < 0 || returned! > MAX_BUFFERED_FILE_BYTES || (legacy && ack.size > MAX_BUFFERED_FILE_BYTES)) throw new Error(`invalid ranged read size ${returned}`);
    const release = admit ? await admit(legacy ? ack.size : returned!) : undefined;
    const sourceBytes = legacy ? ack.size : returned!;
    const body = sessionFileStream(sess, sourceBytes, legacy ? range!.offset : 0, returned!);
    return { size: ack.size, mode: ack.mode, body, returned: returned!, eof: range ? (legacy ? range.offset + returned! >= ack.size : !!ack.eof) : true, release };
  } catch (e) { sess.close(); throw e; }
}

async function readFileStreamViaProxy(sandboxId: string, path: string, timeoutMs: number, admit?: AdmitBytes, range?: { offset: number; length: number }, signal?: AbortSignal): Promise<{ size: number; mode: number; body: ReadableStream<Uint8Array>; returned: number; eof: boolean; release?: () => void }> {
  if (signal?.aborted) throw Object.assign(new Error('file read aborted'), { name: 'AbortError' });
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  };
  try {
    const tlsOpts = await vsockProxyTLSOpts();
    const proxyURL = await vsockProxyURLFor(sandboxId);
    if (signal?.aborted) throw Object.assign(new Error('file read aborted'), { name: 'AbortError' });
    const r = await fetch(`${proxyURL}/v1/vsock-rpc-stream/${encodeURIComponent(sandboxId)}`, { method: 'POST', headers: { authorization: `Bearer ${VSOCK_PROXY_TOKEN}`, 'content-type': 'application/octet-stream' }, body: jsonHeader({ op: 'read_file', path, ...(range ? { offset: range.offset, limit: range.length } : {}) }), signal: ctl.signal, // @ts-ignore Bun pin
      tls: tlsOpts });
    if (!r.ok) throw new Error(`vsock read_file proxy ${r.status}: ${await r.text().catch(() => '')}`);
    type Ack = { ok: boolean; size: number; mode: number; returned?: number; eof?: boolean; error?: string };
    const { ack, body: source, release } = await readProxyReplyStream<Ack>(r, (a) => a.returned === undefined ? a.size : a.returned, admit, MAX_BUFFERED_FILE_BYTES, cleanup);
    const legacy = range && ack.returned === undefined;
    const returned = range ? (legacy ? Math.max(0, Math.min(range.length, ack.size - range.offset)) : ack.returned) : ack.size;
    if (!Number.isSafeInteger(ack.size) || ack.size < 0 || (!range && ack.size > MAX_BUFFERED_FILE_BYTES) || !Number.isSafeInteger(returned) || returned! < 0 || returned! > MAX_BUFFERED_FILE_BYTES || (legacy && ack.size > MAX_BUFFERED_FILE_BYTES)) {
      release?.(); await source.cancel('invalid ranged read size').catch(() => {}); throw new Error(`invalid ranged read size ${returned}`);
    }
    return { size: ack.size, mode: ack.mode, body: legacy ? sliceReadableStream(source, range!.offset, returned!) : source,
      returned: returned!, eof: range ? (legacy ? range.offset + returned! >= ack.size : !!ack.eof) : true, release };
  } catch (error) { cleanup(); throw error; }
}
async function readFileViaProxy(sandboxId: string, path: string, timeoutMs: number, admit?: AdmitBytes): Promise<{ size: number; mode: number; data: Uint8Array; release?: () => void }> {
  const reqBody = jsonHeader({ op: 'read_file', path });
  const tlsOpts = await vsockProxyTLSOpts();
  const proxyURL = await vsockProxyURLFor(sandboxId);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`${proxyURL}/v1/vsock-rpc-stream/${encodeURIComponent(sandboxId)}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${VSOCK_PROXY_TOKEN}`,
        'content-type': 'application/octet-stream',
      },
      body: reqBody,
      signal: ctl.signal,
      // @ts-ignore Bun pin
      tls: tlsOpts,
    });
    if (!r.ok) throw new Error(`vsock read_file proxy ${r.status}: ${await r.text().catch(() => '')}`);
    const { ack, data, release } = await readProxyReply<{ ok: boolean; size: number; mode: number; error?: string }>(
      r, (a) => a.size, admit);
    return { size: ack.size, mode: ack.mode, data, release };
  } finally {
    clearTimeout(timer);
  }
}

// readFileRange reads a byte window [offset, offset+length) from a guest file.
// Additive sibling of readFile — the whole-file path above is untouched. It sends
// offset/limit in the read_file RPC frame; the agent seeks and streams only the
// ranged bytes. `totalBytes` is the full file size (independent of the window),
// `returned` is how many bytes came back, `eof` marks the window reaching EOF.
export async function readFileRange(
  sandboxId: string,
  path: string,
  opts: { offset: number; length: number },
  timeoutMs = 120000,
  admit?: AdmitBytes,
): Promise<{ totalBytes: number; returned: number; eof: boolean; mode: number; data: Uint8Array ; release?: () => void }> {
  const offset = Math.max(0, Math.floor(opts.offset));
  const limit = Math.max(1, Math.floor(opts.length)); // the API route validates the real cap
  if (viaProxy(sandboxId)) return readFileRangeViaProxy(sandboxId, path, offset, limit, timeoutMs, admit);
  const sess = await openSession(sandboxId, timeoutMs);
  try {
    await sess.send(jsonHeader({ op: "read_file", path, offset, limit }));
    const ack = await sess.readJSON<{ ok: boolean; size: number; mode: number; returned?: number; eof?: boolean; error?: string }>(MAX_STREAM_RPC_ACK_BYTES);
    if (!ack.ok) throw new Error(ack.error || "read_file failed");
    // Old-agent fallback: a guest agent without native ranged support ignores
    // offset/limit, streams the WHOLE file, and omits `returned` from the ack.
    // Detect that (no `returned`), read the full `size` bytes it is sending, and
    // slice the window here so ranged reads stay correct (and stay in frame)
    // until the in-VM agent is redeployed. No transfer win in this mode — the
    // whole file is still buffered — but no desync and exact bytes.
    if (ack.returned === undefined) {
      if (ack.size > MAX_BUFFERED_FILE_BYTES) throw new Error(`file too large: ${ack.size} > ${MAX_BUFFERED_FILE_BYTES}`);
      const release = admit ? await admit(ack.size) : undefined;
      let full: Uint8Array;
      try { full = ack.size > 0 ? await sess.readBytes(ack.size) : new Uint8Array(0); } catch (e) { release?.(); throw e; }
      const start = Math.min(offset, full.length);
      const end = Math.min(start + limit, full.length);
      const data = full.subarray(start, end);
      return { totalBytes: full.length, returned: data.length, eof: end >= full.length, mode: ack.mode, data, release };
    }
    const returned = ack.returned;
    if (returned > MAX_BUFFERED_FILE_BYTES) throw new Error(`ranged read too large: ${returned} > ${MAX_BUFFERED_FILE_BYTES}`);
    const release = admit ? await admit(returned) : undefined;
    let data: Uint8Array;
    try { data = returned > 0 ? await sess.readBytes(returned) : new Uint8Array(0); } catch (e) { release?.(); throw e; }
    return { totalBytes: ack.size, returned, eof: !!ack.eof, mode: ack.mode, data, release };
  } finally {
    sess.close();
  }
}

// readFileRange-via-proxy — same streaming endpoint as readFileViaProxy, but the
// ack carries {returned,eof} and only `returned` bytes follow (not `size`).
async function readFileRangeViaProxy(sandboxId: string, path: string, offset: number, limit: number, timeoutMs: number, admit?: AdmitBytes): Promise<{ totalBytes: number; returned: number; eof: boolean; mode: number; data: Uint8Array; release?: () => void }> {
  const reqBody = jsonHeader({ op: 'read_file', path, offset, limit });
  const tlsOpts = await vsockProxyTLSOpts();
  const proxyURL = await vsockProxyURLFor(sandboxId);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`${proxyURL}/v1/vsock-rpc-stream/${encodeURIComponent(sandboxId)}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${VSOCK_PROXY_TOKEN}`,
        'content-type': 'application/octet-stream',
      },
      body: reqBody,
      signal: ctl.signal,
      // @ts-ignore Bun pin
      tls: tlsOpts,
    });
    if (!r.ok) throw new Error(`vsock read_file proxy ${r.status}: ${await r.text().catch(() => '')}`);
    type Ack = { ok: boolean; size: number; mode: number; returned?: number; eof?: boolean; error?: string };
    // An older guest streams the WHOLE file and omits `returned`; the body is
    // then `size` bytes and the window is cut here.
    const { ack, data: body, release } = await readProxyReply<Ack>(r, (a) => a.returned === undefined ? a.size : a.returned, admit);
    if (ack.returned === undefined) {
      const s = Math.min(offset, body.length);
      const e = Math.min(s + limit, body.length);
      const data = body.subarray(s, e);
      return { totalBytes: body.length, returned: data.length, eof: e >= body.length, mode: ack.mode, data, release };
    }
    return { totalBytes: ack.size, returned: ack.returned, eof: !!ack.eof, mode: ack.mode, data: body, release };
  } finally {
    clearTimeout(timer);
  }
}

function oneChunkStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start(controller) { if (bytes.byteLength) controller.enqueue(bytes); controller.close(); } });
}

function prefixedStream(prefix: Uint8Array, source: ReadableStream<Uint8Array>, expectedBytes: number): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let headerPending = true;
  let remaining = expectedBytes;
  let closed = false;
  const cancel = async (reason?: unknown) => {
    if (closed) return;
    closed = true;
    await reader.cancel(reason).catch(() => {});
    reader.releaseLock();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (headerPending) { headerPending = false; controller.enqueue(prefix); return; }
        const next = await reader.read();
        if (next.done) {
          if (remaining !== 0) throw new Error(`write_file source truncated: ${expectedBytes - remaining} < ${expectedBytes}`);
          await cancel(); controller.close(); return;
        }
        const bytes = next.value ?? new Uint8Array(0);
        if (bytes.byteLength > remaining) throw new Error(`write_file source exceeds declared ${expectedBytes} bytes`);
        remaining -= bytes.byteLength;
        if (bytes.byteLength) controller.enqueue(bytes);
      } catch (error) { await cancel(error); controller.error(error); }
    },
    async cancel(reason) { await cancel(reason); },
  });
}

const MAX_WRITE_FILE_ACK_BYTES = 64 * 1024;

/** Read exactly one bounded framed acknowledgement without r.arrayBuffer(). */
export async function readWriteFileProxyAck(response: Response): Promise<{ ok: boolean; error?: string }> {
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
    return JSON.parse(new TextDecoder().decode(buffered.subarray(4))) as { ok: boolean; error?: string };
  } finally { finalize(); }
}

async function sendWriteFileSession(sess: Session, path: string, body: ReadableStream<Uint8Array>, size: number, mode: number) {
  const reader = body.getReader();
  let remaining = size;
  try {
    await sess.send(jsonHeader({ op: 'write_file', path, size, mode }));
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const value = next.value ?? new Uint8Array(0);
      if (value.byteLength > remaining) throw new Error(`write_file source exceeds declared ${size} bytes`);
      for (let offset = 0; offset < value.byteLength;) {
        const end = Math.min(value.byteLength, offset + BODY_STREAM_CHUNK_BYTES);
        await sess.send(value.subarray(offset, end));
        offset = end;
      }
      remaining -= value.byteLength;
    }
    if (remaining !== 0) throw new Error(`write_file source truncated: ${size - remaining} < ${size}`);
    const ack = await sess.readJSON<{ ok: boolean; error?: string }>(MAX_STREAM_RPC_ACK_BYTES);
    if (!ack.ok) throw new Error(ack.error || 'write_file failed');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * Stream a fully validated source into write_file.  File-route callers spool
 * the browser body first, so a client disconnect cannot make the guest's
 * O_TRUNC-before-CopyN implementation destroy an existing destination.
 */
export async function writeFileStream(sandboxId: string, path: string, body: ReadableStream<Uint8Array>, size: number, mode = 0o644, timeoutMs = 120000, signal?: AbortSignal): Promise<void> {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BUFFERED_FILE_BYTES) throw new Error(`invalid write_file size ${size}`);
  if (signal?.aborted) throw Object.assign(new Error('file write aborted'), { name: 'AbortError' });
  if (viaProxy(sandboxId)) {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let upload: ReadableStream<Uint8Array> | undefined;
    const cancelSource = (reason: unknown) => void (upload?.cancel(reason) ?? body.cancel(reason)).catch(() => {});
    try {
      const tlsOpts = await vsockProxyTLSOpts();
      const proxyURL = await vsockProxyURLFor(sandboxId);
      if (signal?.aborted) throw Object.assign(new Error('file write aborted'), { name: 'AbortError' });
      upload = prefixedStream(jsonHeader({ op: 'write_file', path, size, mode }), body, size);
      const r = await fetch(`${proxyURL}/v1/vsock-rpc/${encodeURIComponent(sandboxId)}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${VSOCK_PROXY_TOKEN}`, 'content-type': 'application/octet-stream' },
        body: upload,
        signal: ctl.signal,
        // @ts-ignore Bun fetch accepts stream request bodies.
        duplex: 'half',
        // @ts-ignore Bun pin
        tls: tlsOpts,
      });
      if (!r.ok) throw new Error(`vsock write_file proxy ${r.status}: ${await r.text().catch(() => '')}`);
      const ack = await readWriteFileProxyAck(r);
      if (!ack.ok) throw new Error(ack.error || 'write_file failed');
      return;
    } catch (error) { cancelSource(error); throw error; }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
  }
  const sess = await openSession(sandboxId, timeoutMs, signal);
  try { await sendWriteFileSession(sess, path, body, size, mode); }
  finally { sess.close(); }
}
// Compatibility wrapper for small internal callers.  The public files route
// uses writeFileStream with a disk spool and never creates a merged payload.
export async function writeFile(sandboxId: string, path: string, body: Uint8Array, mode = 0o644, timeoutMs = 120000): Promise<void> {
  await writeFileStream(sandboxId, path, oneChunkStream(body), body.byteLength, mode, timeoutMs);
}

// ───────────────────────── low-level session ─────────────────────────

type Session = {
  send(buf: Uint8Array): Promise<void>;
  readBytes(n: number): Promise<Uint8Array>;
  readJSON<T>(maxBytes?: number): Promise<T>;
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

  const onIncoming = (data: Buffer) => {
    chunks.push(data); total += data.length;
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
  activeSock.on("close", () => { signal?.removeEventListener('abort', onAbort); endErr = endErr || new Error("connection closed"); tryFulfill(); });

  const send = (buf: Uint8Array) => new Promise<void>((resolve, reject) => {
    // Node's socket.write returns false on backpressure.  Every terminal path
    // settles the waiter so a peer reset cannot leave an upload promise/live
    // body lease hanging forever.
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
    if (!activeSock.destroyed) activeSock.resume();
    tryFulfill();
  });

  const readJSON = async <T>(maxBytes = 16 * 1024 * 1024): Promise<T> => {
    const hdr = await readBytes(4);
    const dv = new DataView(hdr.buffer, hdr.byteOffset, 4);
    const n = dv.getUint32(0, false);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error(`invalid JSON cap ${maxBytes}`);
    if (n > maxBytes) throw new Error(`oversized JSON ${n} > ${maxBytes}`);
    const body = await readBytes(n);
    return JSON.parse(new TextDecoder().decode(body)) as T;
  };

  // Idle-timeout protection.
  const timer = setTimeout(() => { if (!activeSock.destroyed) activeSock.destroy(new Error("idle timeout")); }, timeoutMs);
  activeSock.on("close", () => clearTimeout(timer));
  // Begin paused.  A guest is allowed to stream a file immediately after its
  // ack, before the next `readBytes` call is registered.
  activeSock.pause();

  return {
    send,
    readBytes,
    readJSON,
    close: () => { signal?.removeEventListener('abort', onAbort); try { activeSock.destroy(); } catch {} },
  };
  } catch (error) {
    signal?.removeEventListener('abort', onAbort);
    try { sock?.destroy(error as Error); } catch {}
    throw error;
  }
}

/** Test hook for Unix-socket lifecycle regressions. */
export const _openSessionForTests = openSession;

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
const VSOCK_PROXY_CA          = process.env.PT_VSOCK_PROXY_CA ?? '';
// mTLS client cert/key — when the host-agent runs with PT_VSOCK_RPC_CLIENT_CA
// set, the proxy refuses connections that don't present a cert signed by that
// CA. Set the matching cert+key here so the CP can authenticate as itself.
const VSOCK_PROXY_CLIENT_CERT = process.env.PT_VSOCK_PROXY_CLIENT_CERT ?? '';
const VSOCK_PROXY_CLIENT_KEY  = process.env.PT_VSOCK_PROXY_CLIENT_KEY ?? '';

type VsockProxyTLS = { ca?: Buffer; cert?: Buffer; key?: Buffer } | undefined;
let _vsockProxyTLS: VsockProxyTLS;
let _vsockProxyTLSLoaded = false;
let _vsockProxyTLSGen = 0;
export async function vsockProxyTLSOpts(): Promise<VsockProxyTLS> {
  if (_vsockProxyTLSLoaded) return _vsockProxyTLS;
  const gen = _vsockProxyTLSGen;
  const fs = await import('node:fs/promises');
  const opts: { ca?: Buffer; cert?: Buffer; key?: Buffer } = {};
  if (VSOCK_PROXY_CA)          opts.ca   = await fs.readFile(VSOCK_PROXY_CA);
  if (VSOCK_PROXY_CLIENT_CERT) opts.cert = await fs.readFile(VSOCK_PROXY_CLIENT_CERT);
  if (VSOCK_PROXY_CLIENT_KEY)  opts.key  = await fs.readFile(VSOCK_PROXY_CLIENT_KEY);
  const val: VsockProxyTLS = Object.keys(opts).length ? opts : undefined;
  // Lost-update guard: if reloadVsockProxyTLS() fired while we were reading (a
  // /vsock-cert append landed mid-read), do NOT cache this possibly-stale snapshot
  // — return it for this call but leave the cache invalid so the next dial re-reads
  // the fresh bundle. Without this a probe load racing the append could re-cache the
  // OLD CA and leave the new host permanently unschedulable until the next reload.
  if (gen !== _vsockProxyTLSGen) return val;
  _vsockProxyTLS = val;
  _vsockProxyTLSLoaded = true;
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

async function rpcJSONViaProxy<T>(sandboxId: string, body: any, timeoutMs: number): Promise<T> {
  const buf = jsonHeader(body);
  const tlsOpts = await vsockProxyTLSOpts();
  const proxyURL = await vsockProxyURLFor(sandboxId);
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
        },
        body: buf,
        signal: ctl.signal,
        // @ts-ignore Bun-specific: pin the host-agent's self-signed cert + optional client cert
        tls: tlsOpts,
      });
      if (!r.ok) {
        const text = await r.text().catch(() => '');
        throw new Error(`vsock-rpc proxy ${r.status}: ${text}`);
      }
      const raw = new Uint8Array(await r.arrayBuffer());
      if (raw.length < 4) throw new Error(`short proxy reply (${raw.length}B)`);
      const n = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, false);
      if (raw.length < 4 + n) throw new Error(`truncated proxy reply ${raw.length} < 4+${n}`);
      return JSON.parse(new TextDecoder().decode(raw.subarray(4, 4 + n))) as T;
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
  if (body?.op === 'ping') return await once();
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
  // private network is configured, the public IP may not even carry :18048, so
  // probing it would wrongly exclude the host. If the private path is down the
  // host is genuinely unreachable for exec/file RPC → excluding it is correct.
  const target = internalIp || publicIp;
  if (!target) return false;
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
    lastHostProbeError.delete(publicIp);
    return true;                               // proxy answered → path is reachable
  } catch (e: any) {
    // FAA: record WHY (cert verify / TLS handshake / refused / timeout) so a
    // silent scheduling-exclusion is diagnosable in seconds, not hours. waw-3
    // sat excluded for ~3 weeks because its :18048 served a CA:FALSE cert
    // (rejected by the CP's pinned CA as x509 'self-signed certificate') and
    // this catch logged nothing — looked identical to a network partition.
    const reason = (e?.message ?? String(e)).slice(0, 200);
    lastHostProbeError.set(publicIp, reason);
    console.warn(`[host-health] CP->${publicIp}:${PROXY_PORT} probe failed: ${reason}`);
    return false;                              // timeout / ECONNREFUSED / TLS / network — unreachable
  } finally {
    clearTimeout(timer);
  }
}

async function rpcJSON<T>(sandboxId: string, body: any, timeoutMs: number): Promise<T> {
  if (viaProxy(sandboxId)) return rpcJSONViaProxy<T>(sandboxId, body, timeoutMs);
  const sess = await openSession(sandboxId, timeoutMs);
  try {
    await sess.send(jsonHeader(body));
    return await sess.readJSON<T>();
  } finally {
    sess.close();
  }
}
