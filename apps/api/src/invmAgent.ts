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

const GUEST_PORT = 18047;
// Override with PT_VM_DATA_ROOT in deployments where the host-agent jails
// its VMs somewhere other than /var/platinum/data/vms. Single-host today.
const VM_DATA_ROOT = process.env.PT_VM_DATA_ROOT ?? "/var/platinum/data/vms";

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
const _proxyCache = new Map<string, { url: string; until: number }>();
const PROXY_CACHE_TTL_MS = 5000;
async function vsockProxyURLFor(sandboxId: string): Promise<string> {
  const now = Date.now();
  const cached = _proxyCache.get(sandboxId);
  if (cached && cached.until > now) return cached.url;
  const rows = await db.execute(sqlExpr`
    SELECT h.public_ip, h.internal_ip, h.region
      FROM ${sandboxes} s
      JOIN ${hosts} h ON h.id = s.host_id
     WHERE s.id = ${sandboxId}
     LIMIT 1
  `) as Array<{ public_ip: string; internal_ip: string | null; region: string | null }>;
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
  _proxyCache.set(sandboxId, { url, until: now + PROXY_CACHE_TTL_MS });
  return url;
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
  return !existsSync(join(VM_DATA_ROOT, sandboxId, "vsock.sock"));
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

// readFile reads the file from the guest and returns its bytes as a single Uint8Array.
// Caps at MAX_BUFFERED_FILE_BYTES — for larger files, callers should add a streaming
// path (see GAPS.md).
const MAX_BUFFERED_FILE_BYTES = 256 * 1024 * 1024;
export async function readFile(sandboxId: string, path: string, timeoutMs = 120000): Promise<{ size: number; mode: number; data: Uint8Array }> {
  if (viaProxy(sandboxId)) return readFileViaProxy(sandboxId, path, timeoutMs);
  const sess = await openSession(sandboxId, timeoutMs);
  try {
    await sess.send(jsonHeader({ op: "read_file", path }));
    const ack = await sess.readJSON<{ ok: boolean; size: number; mode: number; error?: string }>();
    if (!ack.ok) throw new Error(ack.error || "read_file failed");
    if (ack.size > MAX_BUFFERED_FILE_BYTES) throw new Error(`file too large: ${ack.size} > ${MAX_BUFFERED_FILE_BYTES}`);
    const data = ack.size > 0 ? await sess.readBytes(ack.size) : new Uint8Array(0);
    return { size: ack.size, mode: ack.mode, data };
  } finally {
    sess.close();
  }
}

// readFile-via-proxy uses the host-agent's streaming endpoint at
// /v1/vsock-rpc-stream/<sbx>. The proxy pipes the vsock socket directly to
// the HTTP response body, so we get: <4-byte BE len><JSON ack frame><raw N
// bytes>. Bun's fetch streams the body so we can decode the frame as soon as
// the first 4 bytes arrive.
async function readFileViaProxy(sandboxId: string, path: string, timeoutMs: number): Promise<{ size: number; mode: number; data: Uint8Array }> {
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
    if (!r.body) throw new Error('vsock read_file proxy: no response body');
    // Pull the whole body in. We could decode the ack frame on-the-fly and
    // expose a streaming API to callers, but every existing caller wants the
    // whole file as a Uint8Array — keep that contract.
    const raw = new Uint8Array(await r.arrayBuffer());
    if (raw.length < 4) throw new Error(`short read_file reply (${raw.length}B)`);
    const n = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, false);
    if (raw.length < 4 + n) throw new Error(`truncated read_file ack ${raw.length} < 4+${n}`);
    const ack = JSON.parse(new TextDecoder().decode(raw.subarray(4, 4 + n))) as { ok: boolean; size: number; mode: number; error?: string };
    if (!ack.ok) throw new Error(ack.error || 'read_file failed');
    if (ack.size > MAX_BUFFERED_FILE_BYTES) throw new Error(`file too large: ${ack.size} > ${MAX_BUFFERED_FILE_BYTES}`);
    const start = 4 + n;
    const end = start + ack.size;
    if (raw.length < end) throw new Error(`truncated read_file body ${raw.length} < ${end}`);
    return { size: ack.size, mode: ack.mode, data: raw.subarray(start, end) };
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
): Promise<{ totalBytes: number; returned: number; eof: boolean; mode: number; data: Uint8Array }> {
  const offset = Math.max(0, Math.floor(opts.offset));
  const limit = Math.max(1, Math.floor(opts.length)); // the API route validates the real cap
  if (viaProxy(sandboxId)) return readFileRangeViaProxy(sandboxId, path, offset, limit, timeoutMs);
  const sess = await openSession(sandboxId, timeoutMs);
  try {
    await sess.send(jsonHeader({ op: "read_file", path, offset, limit }));
    const ack = await sess.readJSON<{ ok: boolean; size: number; mode: number; returned?: number; eof?: boolean; error?: string }>();
    if (!ack.ok) throw new Error(ack.error || "read_file failed");
    // Old-agent fallback: a guest agent without native ranged support ignores
    // offset/limit, streams the WHOLE file, and omits `returned` from the ack.
    // Detect that (no `returned`), read the full `size` bytes it is sending, and
    // slice the window here so ranged reads stay correct (and stay in frame)
    // until the in-VM agent is redeployed. No transfer win in this mode — the
    // whole file is still buffered — but no desync and exact bytes.
    if (ack.returned === undefined) {
      if (ack.size > MAX_BUFFERED_FILE_BYTES) throw new Error(`file too large: ${ack.size} > ${MAX_BUFFERED_FILE_BYTES}`);
      const full = ack.size > 0 ? await sess.readBytes(ack.size) : new Uint8Array(0);
      const start = Math.min(offset, full.length);
      const end = Math.min(start + limit, full.length);
      const data = full.subarray(start, end);
      return { totalBytes: full.length, returned: data.length, eof: end >= full.length, mode: ack.mode, data };
    }
    const returned = ack.returned;
    if (returned > MAX_BUFFERED_FILE_BYTES) throw new Error(`ranged read too large: ${returned} > ${MAX_BUFFERED_FILE_BYTES}`);
    const data = returned > 0 ? await sess.readBytes(returned) : new Uint8Array(0);
    return { totalBytes: ack.size, returned, eof: !!ack.eof, mode: ack.mode, data };
  } finally {
    sess.close();
  }
}

// readFileRange-via-proxy — same streaming endpoint as readFileViaProxy, but the
// ack carries {returned,eof} and only `returned` bytes follow (not `size`).
async function readFileRangeViaProxy(sandboxId: string, path: string, offset: number, limit: number, timeoutMs: number): Promise<{ totalBytes: number; returned: number; eof: boolean; mode: number; data: Uint8Array }> {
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
    if (!r.body) throw new Error('vsock read_file proxy: no response body');
    const raw = new Uint8Array(await r.arrayBuffer());
    if (raw.length < 4) throw new Error(`short read_file reply (${raw.length}B)`);
    const n = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, false);
    if (raw.length < 4 + n) throw new Error(`truncated read_file ack ${raw.length} < 4+${n}`);
    const ack = JSON.parse(new TextDecoder().decode(raw.subarray(4, 4 + n))) as { ok: boolean; size: number; mode: number; returned?: number; eof?: boolean; error?: string };
    if (!ack.ok) throw new Error(ack.error || 'read_file failed');
    const bodyStart = 4 + n;
    // Old-agent fallback (see readFileRange): no `returned` → the agent streamed
    // the whole file; slice the window from the buffered body server-side.
    if (ack.returned === undefined) {
      if (ack.size > MAX_BUFFERED_FILE_BYTES) throw new Error(`file too large: ${ack.size} > ${MAX_BUFFERED_FILE_BYTES}`);
      const full = raw.subarray(bodyStart, bodyStart + ack.size);
      const s = Math.min(offset, full.length);
      const e = Math.min(s + limit, full.length);
      const data = full.subarray(s, e);
      return { totalBytes: full.length, returned: data.length, eof: e >= full.length, mode: ack.mode, data };
    }
    const returned = ack.returned;
    if (returned > MAX_BUFFERED_FILE_BYTES) throw new Error(`ranged read too large: ${returned} > ${MAX_BUFFERED_FILE_BYTES}`);
    const end = bodyStart + returned;
    if (raw.length < end) throw new Error(`truncated read_file body ${raw.length} < ${end}`);
    return { totalBytes: ack.size, returned, eof: !!ack.eof, mode: ack.mode, data: raw.subarray(bodyStart, end) };
  } finally {
    clearTimeout(timer);
  }
}

// writeFile sends a JSON header + raw bytes. Body is buffered (caller passes Uint8Array).
// When VSOCK_PROXY_URL is set the whole `<json-hdr><data>` payload goes in one
// HTTP body and the proxy passes it verbatim to the in-VM agent; the agent
// replies with a single framed-JSON ack which our proxy returns.
export async function writeFile(sandboxId: string, path: string, body: Uint8Array, mode = 0o644, timeoutMs = 120000): Promise<void> {
  if (viaProxy(sandboxId)) {
    const hdr = jsonHeader({ op: "write_file", path, size: body.length, mode });
    const merged = new Uint8Array(hdr.length + body.length);
    merged.set(hdr, 0); merged.set(body, hdr.length);
    const tlsOpts = await vsockProxyTLSOpts();
    const proxyURL = await vsockProxyURLFor(sandboxId);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(`${proxyURL}/v1/vsock-rpc/${encodeURIComponent(sandboxId)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${VSOCK_PROXY_TOKEN}`,
          'content-type': 'application/octet-stream',
        },
        body: merged,
        signal: ctl.signal,
        // @ts-ignore Bun pin
        tls: tlsOpts,
      });
      if (!r.ok) throw new Error(`vsock write_file proxy ${r.status}: ${await r.text().catch(() => '')}`);
      const raw = new Uint8Array(await r.arrayBuffer());
      if (raw.length < 4) throw new Error('write_file: short ack');
      const n = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, false);
      const ack = JSON.parse(new TextDecoder().decode(raw.subarray(4, 4 + n))) as { ok: boolean; error?: string };
      if (!ack.ok) throw new Error(ack.error || 'write_file failed');
      return;
    } finally {
      clearTimeout(timer);
    }
  }
  const sess = await openSession(sandboxId, timeoutMs);
  await sess.send(jsonHeader({ op: "write_file", path, size: body.length, mode }));
  await sess.send(body);
  const ack = await sess.readJSON<{ ok: boolean; error?: string }>();
  sess.close();
  if (!ack.ok) throw new Error(ack.error || "write_file failed");
}

// ───────────────────────── low-level session ─────────────────────────

type Session = {
  send(buf: Uint8Array): Promise<void>;
  readBytes(n: number): Promise<Uint8Array>;
  readJSON<T>(): Promise<T>;
  close(): void;
};

function jsonHeader(obj: any): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(obj));
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, false);
  out.set(body, 4);
  return out;
}

async function openSession(sandboxId: string, timeoutMs: number): Promise<Session> {
  const sockPath = join(VM_DATA_ROOT, sandboxId, "vsock.sock");
  // Connect phase + CONNECT handshake are bounded by timeoutMs together. A
  // dead unix socket fails fast (ENOENT/ECONNREFUSED), so this rarely sits
  // on the deadline; we still cap it to avoid hangs when CH is paused mid-RPC.
  const sock: Socket = await new Promise((resolve, reject) => {
    const s = connect(sockPath);
    const cancel = setTimeout(() => { s.destroy(new Error(`connect timeout ${timeoutMs}ms to ${sockPath}`)); }, timeoutMs);
    const onErr = (e: Error) => { clearTimeout(cancel); s.removeAllListeners(); reject(e); };
    s.once("error", onErr);
    s.once("connect", () => { clearTimeout(cancel); s.removeListener("error", onErr); resolve(s); });
  });

  // CH vsock CONNECT handshake. We send `CONNECT <port>\n`; CH replies
  // `OK <peer_port>\n` on success, otherwise closes the socket. We have to
  // consume the OK line before any framed-JSON traffic flows.
  await new Promise<void>((resolve, reject) => {
    const cancel = setTimeout(() => reject(new Error('vsock CONNECT timeout')), 2000);
    let buf = '';
    const onData = (d: Buffer) => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      sock.removeListener('data', onData);
      clearTimeout(cancel);
      const line = buf.slice(0, nl);
      const rest = buf.slice(nl + 1);
      if (!line.startsWith('OK ')) { reject(new Error(`vsock CONNECT failed: ${line}`)); return; }
      // CH sometimes packs guest payload in the same TCP segment as the OK
      // reply. Re-emit any post-newline bytes so the chunks listener picks
      // them up.
      if (rest.length > 0) sock.unshift(Buffer.from(rest, 'utf8'));
      resolve();
    };
    sock.on('data', onData);
    sock.write(`CONNECT ${GUEST_PORT}\n`);
  });

  // Pull-style buffer: collect incoming data, hand out bytes on demand.
  const chunks: Buffer[] = [];
  let total = 0;
  let waiter: { n: number; resolve: (b: Uint8Array) => void; reject: (e: Error) => void } | null = null;
  let endErr: Error | null = null;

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
    } else if (endErr) {
      const w = waiter; waiter = null;
      w.reject(endErr);
    }
  };

  sock.on("data", (data: Buffer) => { chunks.push(data); total += data.length; tryFulfill(); });
  sock.on("error", (e) => { endErr = e; tryFulfill(); });
  sock.on("end",   () => { endErr = endErr || new Error("connection closed"); tryFulfill(); });
  sock.on("close", () => { endErr = endErr || new Error("connection closed"); tryFulfill(); });

  const send = (buf: Uint8Array) => new Promise<void>((resolve, reject) => {
    // Node's socket.write returns false on backpressure; wait for 'drain' before resolving.
    const ok = sock.write(buf, (err) => err ? reject(err) : undefined);
    if (ok) resolve();
    else sock.once("drain", () => resolve());
  });

  const readBytes = (n: number): Promise<Uint8Array> => new Promise<Uint8Array>((resolve, reject) => {
    if (waiter) return reject(new Error("concurrent read"));
    waiter = { n, resolve, reject };
    tryFulfill();
  });

  const readJSON = async <T>(): Promise<T> => {
    const hdr = await readBytes(4);
    const dv = new DataView(hdr.buffer, hdr.byteOffset, 4);
    const n = dv.getUint32(0, false);
    if (n > 16 * 1024 * 1024) throw new Error(`oversized JSON ${n}`);
    const body = await readBytes(n);
    return JSON.parse(new TextDecoder().decode(body)) as T;
  };

  // Idle-timeout protection.
  const timer = setTimeout(() => { if (!sock.destroyed) sock.destroy(new Error("idle timeout")); }, timeoutMs);
  sock.on("close", () => clearTimeout(timer));

  return {
    send,
    readBytes,
    readJSON,
    close: () => { try { sock.end(); } catch {} },
  };
}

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
