import { operationStart, noteOperationStage } from '../reliabilityMetrics';
// The volume gateway: file access without a sandbox. Every vol_v>=1 host-agent
// serves it on the existing vsock-rpc HTTPS listener (:18048) under
// /v1/vol-gw/. The CP picks one gateway host per volume (volumes.gateway_host_id)
// and moves it when that host stops being healthy; all actor state lives in PG
// and S3, so a move loses nothing.
//
// Each request carries the vsock proxy bearer (the listener's own auth) and an
// Ed25519 grant scoped to one host, org, volume and read/write, valid 60 s.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { signPurposeGrant } from '../cacheGrant';
import { hostDialIp, vsockProxyTLSOpts, VSOCK_PROXY_TOKEN_EXPORT, VSOCK_PROXY_PORT_EXPORT } from '../invmAgent';
import { myDatacenters } from '../regions';
import type { CommitRef } from './format';
import { ownerError } from './ownerError';

export const VOL_GRANT_PURPOSE = 'platinum.vol.gateway.v1';
const GRANT_TTL_S = 60;

/**
 * A gateway answered with an error envelope, or could not be reached. Carries
 * the code to pass through. `message` goes out to whoever called the API; `raw`
 * is the host's own text, for the rows and logs that operators read.
 */
export class GatewayError extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}, public raw = message) {
    super(message);
    this.name = 'GatewayError';
  }
}

/** What a gateway says with a 5xx in words of its own (volgw apiErr). Any other text is that of the part that failed. */
const GATEWAY_SAYS = [
  /^the volume gateway is at its limit of uploads in progress\b/, /^the volume is busy merging other writers' commits\b/,
  /^the request ended while it waited for the volume$/, /^the empty image for this size class is not built yet$/,
];

/** A gateway's failure, with a message its caller can read. A 4xx is written for the caller already. */
function gatewayFailed(volumeId: string, hostId: string, status: number, code: string, raw: string, extra?: Record<string, unknown>, says?: string): GatewayError {
  if (status < 500 || GATEWAY_SAYS.some((re) => re.test(raw))) return new GatewayError(status, code, raw, extra);
  console.warn(`[vol] gateway host ${hostId} failed a call for ${volumeId}: ${status} ${code}: ${raw.slice(0, 500)}`);
  return new GatewayError(status, code, says ?? ownerError(raw, `the volume's host could not do it${status === 503 ? '; retry shortly' : ''}`) ?? code, extra, raw);
}

type GatewayVolume = { id: string; orgId: string; gatewayHostId: string | null; storageConfigFingerprint: string | null; region: string | null; volFormat?: number | null };

/** A format 2 volume's gateway must read chunked blocks (heartbeat volChunkV, vol/mounts.ts VOL_CHUNK_READ_V). */
const chunkNeed = (vol: { volFormat?: number | null }): number => (Number(vol.volFormat ?? 1) >= 2 ? 1 : 0);
const chunkGate = (minChunkV: number) => minChunkV > 0 ? sql`COALESCE((h.metadata->>'volChunkV')::int, 0) >= ${minChunkV}` : sql`true`;
type GatewayHost = { id: string; url: string };

/**
 * Vol-capable hosts that take host commands: ready, beating within 60 s, not
 * cordoned, on an object store. A merge, an empty image or a sub_path image is
 * a host command the host polls for, so this is all that work needs.
 */
const COMMANDABLE = sql`h.state = 'ready' AND h.vol_v >= 1 AND h.last_heartbeat > now() - interval '60 seconds'
  AND COALESCE(h.metadata->>'cordoned', '') <> 'true' AND h.vol_config_fingerprint IS NOT NULL`;
/** ...and reachable from this CP on :18048: a file call dials the gateway, and a host that beats but cannot be dialled would take every file call down with it. */
const HEALTHY = sql`${COMMANDABLE} AND COALESCE(h.proxy_reachable, true)`;

/**
 * A random healthy gateway candidate. With a fingerprint, only hosts on that
 * object store; without one (a brand-new volume), any host this CP serves.
 * `dial` false is for work sent as a host command: a host this CP cannot dial
 * still polls for it, so it qualifies, after any host the CP can dial.
 */
export async function pickGatewayHost(fingerprint: string | null, exclude: string | string[] | null = null, ex: any = db, minChunkV = 0, dial = true): Promise<{ id: string; fingerprint: string; region: string | null } | null> {
  const dcs = myDatacenters();
  const skip = (Array.isArray(exclude) ? exclude : exclude ? [exclude] : []).filter(Boolean);
  const rows = await ex.execute(sql`
    SELECT h.id, h.vol_config_fingerprint AS fp, h.region FROM hosts h
     WHERE ${dial ? HEALTHY : COMMANDABLE}
       AND ${fingerprint ? sql`h.vol_config_fingerprint = ${fingerprint}` : sql`true`}
       AND ${chunkGate(minChunkV)}
       AND ${skip.length ? sql`h.id <> ALL(ARRAY[${sql.join(skip.map((x) => sql`${x}`), sql`, `)}]::text[])` : sql`true`}
       AND ${dcs ? sql`h.region = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])` : sql`true`}
     ORDER BY COALESCE(h.proxy_reachable, true) DESC, random() LIMIT 1
  `) as any[];
  const r = rows[0];
  return r ? { id: r.id, fingerprint: r.fp, region: r.region ?? null } : null;
}

const hostUrlCache = new Map<string, { url: string; healthy: boolean; commandable: boolean; until: number }>();

async function hostState(hostId: string, fingerprint: string | null, minChunkV = 0): Promise<{ url: string; healthy: boolean; commandable: boolean } | null> {
  const now = Date.now();
  const key = minChunkV ? `${hostId}/c${minChunkV}` : hostId;
  const hit = hostUrlCache.get(key);
  if (hit && hit.until > now) return hit;
  const rows = await db.execute(sql`
    SELECT NULLIF(h.internal_ip, '') AS internal_ip, h.public_ip, h.proxy_via,
           (${COMMANDABLE} AND ${fingerprint ? sql`h.vol_config_fingerprint = ${fingerprint}` : sql`true`} AND ${chunkGate(minChunkV)}) AS commandable,
           COALESCE(h.proxy_reachable, true) AS reachable
      FROM hosts h WHERE h.id = ${hostId}
  `) as any[];
  // The same address the RPC path dials (invmAgent hostDialIp): private unless the private path is down
  // (proxy_via / this process's probe) or this node is off the private network (PT_VSOCK_DIAL_PUBLIC).
  const ip = rows[0] ? hostDialIp(rows[0]) : undefined;
  if (!ip) return null;
  const commandable = rows[0].commandable === true;
  const v = { url: `https://${ip}:${VSOCK_PROXY_PORT_EXPORT}`, healthy: commandable && rows[0].reachable === true, commandable, until: now + 5000 };
  hostUrlCache.set(key, v);
  return v;
}

/**
 * The gateway host for a volume, reassigning it when the current one is gone
 * or unhealthy. The reassign is a compare-and-set on the old value, so two
 * concurrent callers converge on one host. `dial` false is for a caller that
 * only sends the gateway host commands (see pickGatewayHost): a failed
 * reachability probe does not move the gateway, nor stall that work.
 */
export async function ensureGateway(vol: GatewayVolume, dial = true): Promise<GatewayHost> {
  const need = chunkNeed(vol);
  if (vol.gatewayHostId) {
    const st = await hostState(vol.gatewayHostId, vol.storageConfigFingerprint, need);
    if (dial ? st?.healthy : st?.commandable) return { id: vol.gatewayHostId, url: st!.url };
  }
  const pick = await pickGatewayHost(vol.storageConfigFingerprint, vol.gatewayHostId, db, need, dial);
  if (!pick) throw new GatewayError(503, 'unavailable', 'no volume gateway host is available; retry shortly');
  const rows = await db.execute(sql`
    UPDATE volumes SET gateway_host_id = ${pick.id}
     WHERE id = ${vol.id} AND gateway_host_id IS NOT DISTINCT FROM ${vol.gatewayHostId}
    RETURNING gateway_host_id
  `) as any[];
  const chosen = rows[0]?.gateway_host_id
    ?? ((await db.execute(sql`SELECT gateway_host_id FROM volumes WHERE id = ${vol.id}`)) as any[])[0]?.gateway_host_id;
  vol.gatewayHostId = chosen ?? pick.id;
  const st = await hostState(vol.gatewayHostId!, vol.storageConfigFingerprint);
  if (!st) throw new GatewayError(503, 'unavailable', 'volume gateway host has no address');
  return { id: vol.gatewayHostId!, url: st.url };
}

function volGrant(hostId: string, orgId: string, volumeId: string, write: boolean): string {
  const iat = Math.floor(Date.now() / 1000);
  const token = signPurposeGrant(VOL_GRANT_PURPOSE, {
    v: 1, host_id: hostId, org_id: orgId, volume_id: volumeId,
    ops: write ? ['read', 'write'] : ['read'], iat, exp: iat + GRANT_TTL_S,
  });
  if (!token) throw new GatewayError(503, 'unavailable', 'volume gateway grants are not configured on this control plane');
  return token;
}

export const refQuery = (ref: CommitRef, prefix = ''): Record<string, string> => prefix
  ? { [prefix]: ref.commitId, [`${prefix}Image`]: ref.imageSha, [`${prefix}Index`]: ref.indexSha, [`${prefix}Size`]: String(ref.sizeBytes) }
  : { commit: ref.commitId, image: ref.imageSha, index: ref.indexSha, size: String(ref.sizeBytes) };

type CallOpts = {
  query?: Record<string, string | undefined>;
  json?: unknown;
  body?: ReadableStream<Uint8Array> | Uint8Array | null;
  headers?: Record<string, string>;
  write?: boolean;
  timeoutMs?: number;
  /** Return the raw Response on success instead of parsing JSON (reads). */
  raw?: boolean;
  /**
   * Send to this host rather than the volume's gateway: an upload plan lives
   * on the host that accepted it. Refused (503) when that host is unhealthy.
   */
  hostId?: string;
};

async function targetHost(vol: GatewayVolume, hostId: string | undefined): Promise<GatewayHost> {
  if (!hostId || hostId === vol.gatewayHostId) return ensureGateway(vol);
  const st = await hostState(hostId, vol.storageConfigFingerprint);
  if (!st?.healthy) throw new GatewayError(503, 'unavailable', 'the gateway host holding this upload is not available; start the upload again');
  return { id: hostId, url: st.url };
}

const CONNECT_RETRY_MS = 10_000;

/** The connection was refused or never opened: the request did not reach the gateway. */
function isConnectRefused(e: any): boolean {
  const code = String(e?.code ?? '');
  return code === 'ConnectionRefused' || code === 'ECONNREFUSED' || /Unable to connect|ConnectionRefused|ECONNREFUSED/i.test(String(e?.message ?? ''));
}

/** One gateway request. Non-2xx answers become a GatewayError carrying the gateway's code. */
export async function gatewayCall(vol: GatewayVolume, method: string, path: string, opts: CallOpts = {}): Promise<any> {
  const gw = await targetHost(vol, opts.hostId);
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) qs.set(k, v);
  const url = `${gw.url}/v1/vol-gw/${path}${qs.size ? `?${qs}` : ''}`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${VSOCK_PROXY_TOKEN_EXPORT}`,
    'x-pt-vol-grant': volGrant(gw.id, vol.orgId, vol.id, opts.write === true),
    ...(opts.headers ?? {}),
  };
  let body: any = undefined;
  if (opts.json !== undefined) { body = JSON.stringify(opts.json); headers['content-type'] = 'application/json'; }
  else if (opts.body) { body = opts.body; headers['content-type'] ??= 'application/octet-stream'; }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 120_000);
  let res: Response;
  // A gateway whose agent is restarting refuses the connection for a second
  // or two. Nothing reached it, so the call is sent again (for up to
  // CONNECT_RETRY_MS) unless its body is a stream that cannot be replayed.
  const replayable = !(body instanceof ReadableStream);
  const started = Date.now();
  for (;;) {
    let metric: ReturnType<typeof operationStart> = null;
    try {
      const tls = await vsockProxyTLSOpts();
      metric = operationStart();
      res = await fetch(url, {
        method, headers, body, signal: ctl.signal,
        // @ts-ignore Bun-specific TLS options, same as every vsock-proxy dial
        tls,
        // A streamed request body needs half-duplex.
        ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
      } as any);
      noteOperationStage(metric, 'storage_gateway_round_trip', res.ok ? 'ok' : 'error');
      break;
    } catch (e: any) {
      noteOperationStage(metric, 'storage_gateway_round_trip', e?.name === 'AbortError' ? 'deadline' : 'error');
      if (replayable && e?.name !== 'AbortError' && isConnectRefused(e) && Date.now() - started < CONNECT_RETRY_MS) {
        await Bun.sleep(250);
        continue;
      }
      clearTimeout(timer);
      throw gatewayFailed(vol.id, gw.id, 503, 'unavailable', `volume gateway unreachable: ${e?.name === 'AbortError' ? 'timed out' : e?.message ?? e}`,
        {}, 'the storage of the volume did not answer; retry shortly');
    }
  }
  if (!opts.raw) clearTimeout(timer);
  if (!res.ok) {
    clearTimeout(timer);
    const text = await res.text().catch(() => '');
    // A read that failed on a commit whose stored index is not the one its
    // row names (a files-API read of a single writer's volume, which runs no
    // merge to notice it) heals it for the next read (vol/indexRepair.ts).
    if (text.includes('index.bin sha mismatch')) {
      void import('./indexRepair').then((m) => m.repairMismatchedIndexes(text)).catch(() => {});
    }
    let parsed: any = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    if (parsed && typeof parsed === 'object' && typeof parsed.code === 'string') {
      const { code, error, ...extra } = parsed;
      throw gatewayFailed(vol.id, gw.id, res.status, code, String(error ?? code), extra);
    }
    // A gateway that predates a path (404 with no envelope) or a proxy failure.
    const raw = `volume gateway ${res.status}: ${text.slice(0, 200)}`;
    if (res.status >= 500) throw gatewayFailed(vol.id, gw.id, 503, 'unavailable', raw);
    throw new GatewayError(res.status, 'bad_request', `the volume's host does not take this request (status ${res.status})`, {}, raw);
  }
  if (opts.raw) {
    // The body is the caller's now; its lifetime is bounded by the stream, not the timer.
    clearTimeout(timer);
    return res;
  }
  if (res.status === 204) return null;
  return res.json();
}

/** What the volume's gateway host says about the volume (GET /v1/vol-gw/health, volgw/health.go). */
export type GatewayHealth = {
  /** gateway_host_id now; null before the volume's first file call picked one. */
  hostId: string | null;
  /** Ready, beating, on the volume's object store, reachable: a file call would go there. */
  healthy: boolean;
  /** ok: answered. skipped: no healthy gateway to ask. unsupported: a host from before the route. unreachable: no answer in time. */
  probe: 'ok' | 'skipped' | 'unsupported' | 'unreachable';
  lock?: { held: boolean; op: string | null; since: string | null; heldMs: number; waiters: number };
  uploads?: Array<{ uploadId: string; commitId: string; expiresAt: string; usedAt: string; ended: boolean }>;
  error?: string;
};

/**
 * Ask the volume's current gateway host about its lock and upload plans.
 * Read-only on both ends: it never reassigns the gateway (ensureGateway
 * would), never retries a refused connection (gatewayCall does, for 10 s),
 * and gives up after timeoutMs, so a stuck volume's health still answers.
 */
export async function probeGatewayHealth(vol: GatewayVolume, timeoutMs = 1_500, ask = true): Promise<GatewayHealth> {
  const hostId = vol.gatewayHostId;
  if (!hostId) return { hostId: null, healthy: false, probe: 'skipped' };
  const st = await hostState(hostId, vol.storageConfigFingerprint, chunkNeed(vol));
  if (!st?.healthy) return { hostId, healthy: false, probe: 'skipped' };
  if (!ask) return { hostId, healthy: true, probe: 'skipped' };
  // The volume's owner reads `error`; what the host or the dial said is for the log.
  const unanswered = (error: string, raw?: string): GatewayHealth => {
    if (raw) console.warn(`[vol] health probe of ${vol.id} on gateway host ${hostId}: ${error}: ${raw.slice(0, 200)}`);
    return { hostId, healthy: true, probe: 'unreachable', error };
  };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const qs = new URLSearchParams({ org: vol.orgId, volume: vol.id });
    const res = await fetch(`${st.url}/v1/vol-gw/health?${qs}`, {
      headers: { authorization: `Bearer ${VSOCK_PROXY_TOKEN_EXPORT}`, 'x-pt-vol-grant': volGrant(hostId, vol.orgId, vol.id, false) },
      signal: ctl.signal,
      // @ts-ignore Bun-specific TLS options, same as every vsock-proxy dial
      tls: await vsockProxyTLSOpts(),
    } as any);
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return { hostId, healthy: true, probe: 'unsupported' };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return unanswered(`status ${res.status}`, text);
    }
    const b = await res.json() as any;
    const l = b?.lock ?? {};
    return {
      hostId, healthy: true, probe: 'ok',
      lock: {
        held: l.held === true, op: typeof l.op === 'string' && l.op ? l.op : null, since: typeof l.since === 'string' && l.since ? l.since : null,
        heldMs: Number(l.heldMs ?? 0) || 0, waiters: Number(l.waiters ?? 0) || 0,
      },
      uploads: (Array.isArray(b?.uploads) ? b.uploads : []).map((u: any) => ({
        uploadId: String(u.uploadId ?? ''), commitId: String(u.commitId ?? ''), expiresAt: String(u.expiresAt ?? ''), usedAt: String(u.usedAt ?? ''), ended: u.ended === true,
      })),
    };
  } catch (e: any) {
    return e?.name === 'AbortError' ? unanswered(`no answer in ${timeoutMs} ms`) : unanswered('it could not be reached', String(e?.message ?? e));
  } finally {
    clearTimeout(timer);
  }
}
