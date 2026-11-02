// Bytes in flight on the /v1 volume file API, per volume and per org, in this
// CP process: the bound on how much one volume (or one org) moves through the
// control plane at a given time, and the counters that show it.
//
// A write admits its declared size (an upload block: 1 MiB; a PUT: its
// Content-Length, or the single-PUT cap when it declares none) before a byte
// of its body is read, and gives it back when it answers. Past the cap it is
// refused with 429 transfer_limit_exceeded and Retry-After: 1, so the CP never
// holds more than the cap of one volume's bodies in memory and never sends
// more than that at its gateway at once. Reads are counted (bytes_out), not
// capped: they stream from the gateway, and the client's own pace bounds them.
//
// Caps: limits.vol_transfer_volume_inflight_bytes (default 256 MiB) and
// limits.vol_transfer_org_inflight_bytes ({"<orgId>"|"*": bytes}, default
// none), both read live. Everything here is per process: N control planes
// admit N x the cap, and the counters are the serving process's own.
import { K, cfgJson, cfgNumber } from '../config';
import { limitRefusal } from './limits';

export type TransferStats = {
  inflight_bytes: number; inflight_requests: number;
  bytes_in: number; bytes_out: number; requests: number; refused: number;
};
type Entry = TransferStats & { at: number };

const startedAt = new Date().toISOString();
// replica-local: per-process counters; the API says so (scope "process").
const byVolume = new Map<string, Entry>();
// replica-local: per-process counters; the API says so (scope "process").
const byOrg = new Map<string, Entry>();
/** Idle volume entries kept for their totals, at most. The oldest idle ones go first. */
const MAX_IDLE_VOLUMES = 10_000;

const fresh = (): Entry => ({ inflight_bytes: 0, inflight_requests: 0, bytes_in: 0, bytes_out: 0, requests: 0, refused: 0, at: Date.now() });
function entry(m: Map<string, Entry>, k: string): Entry {
  let e = m.get(k);
  if (!e) {
    e = fresh();
    m.set(k, e);
    if (m === byVolume && m.size > MAX_IDLE_VOLUMES) evictIdle();
  }
  return e;
}
function evictIdle(): void {
  for (const [k, e] of byVolume) {
    if (byVolume.size <= MAX_IDLE_VOLUMES) return;
    if (e.inflight_requests === 0) byVolume.delete(k);
  }
}

/** The volume cap in bytes; 0 = none. */
export function volumeInflightCap(): number {
  const n = cfgNumber(K.VOL_TRANSFER_VOLUME_INFLIGHT);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** The org cap in bytes; 0 = none. */
export function orgInflightCap(orgId: string): number {
  let map: Record<string, number> | null = null;
  try { map = cfgJson<Record<string, number>>(K.VOL_TRANSFER_ORG_INFLIGHT); } catch { map = null; }
  const n = Number(map?.[orgId] ?? map?.['*'] ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export type TransferTicket = { release(bytesIn?: number): void };

/**
 * Admit `bytes` of request body for one volume of `orgId`, or throw the
 * typed 429. A request larger than an idle cap is still admitted alone: a cap
 * below the largest legal request must slow it, never make it impossible.
 * The ticket's release() is idempotent; pass the bytes really received.
 */
export function admitTransfer(orgId: string, volumeId: string, bytes: number): TransferTicket {
  const v = entry(byVolume, volumeId), o = entry(byOrg, orgId);
  const want = Math.max(0, Math.floor(bytes));
  const vCap = volumeInflightCap(), oCap = orgInflightCap(orgId);
  const over = (e: Entry, cap: number) => cap > 0 && e.inflight_requests > 0 && e.inflight_bytes + want > cap;
  const scope = over(v, vCap) ? 'volume' : over(o, oCap) ? 'org' : null;
  if (scope) {
    v.refused++; o.refused++;
    const e = scope === 'volume' ? v : o;
    throw limitRefusal(429, 'transfer_limit_exceeded', 'transfer_bytes', { max: scope === 'volume' ? vCap : oCap, used: e.inflight_bytes, requested: want },
      `this ${scope} already has ${e.inflight_bytes} request bytes in flight; the cap is ${scope === 'volume' ? vCap : oCap}. Retry after 1 s`,
      { scope, retry_after: 1 });
  }
  for (const e of [v, o]) { e.inflight_bytes += want; e.inflight_requests++; e.requests++; e.at = Date.now(); }
  let done = false;
  return {
    release(bytesIn?: number) {
      if (done) return;
      done = true;
      const got = bytesIn === undefined ? 0 : Math.max(0, Math.floor(bytesIn));
      for (const e of [v, o]) { e.inflight_bytes -= want; e.inflight_requests--; e.bytes_in += got; e.at = Date.now(); }
    },
  };
}

/** Run `fn` holding an admission of `bytes`; `received` says how many body bytes it took in. */
export async function withTransfer<T>(orgId: string, volumeId: string, bytes: number, fn: () => Promise<T>, received: (r: T) => number = () => bytes): Promise<T> {
  const t = admitTransfer(orgId, volumeId, bytes);
  let r: T;
  try { r = await fn(); }
  catch (e) { t.release(0); throw e; }
  t.release(received(r));
  return r;
}

/** Count bytes a read sends (its declared length). */
export function countOut(orgId: string, volumeId: string, bytes: number): void {
  const n = Math.max(0, Math.floor(bytes));
  if (!n) return;
  for (const e of [entry(byVolume, volumeId), entry(byOrg, orgId)]) { e.bytes_out += n; e.at = Date.now(); }
}

const view = (e: Entry | undefined, cap: number) => ({
  scope: 'process' as const, since: startedAt, max_inflight_bytes: cap > 0 ? cap : null,
  inflight_bytes: e?.inflight_bytes ?? 0, inflight_requests: e?.inflight_requests ?? 0,
  bytes_in: e?.bytes_in ?? 0, bytes_out: e?.bytes_out ?? 0, requests: e?.requests ?? 0, refused: e?.refused ?? 0,
});

/** The volume's transfer state in this process (GET /v1/volumes/:v `transfer`). */
export const volumeTransfer = (volumeId: string) => view(byVolume.get(volumeId), volumeInflightCap());
/** The org's transfer state in this process (GET /v1/volumes/limits `transfer`). */
export const orgTransfer = (orgId: string) => ({ ...view(byOrg.get(orgId), orgInflightCap(orgId)), max_inflight_bytes_per_volume: volumeInflightCap() || null });

/** For tests. */
export function resetTransferState(): void { byVolume.clear(); byOrg.clear(); }
