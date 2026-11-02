// Live per-org throttle on the /v1 volume file API (limits.vol_file_org_rate).
//
// The lever for one tenant flooding volume files: prod 2026-10-30, two Kortix
// volumes took 150-200 file calls a minute and starved the control plane for
// everyone, and there was no way to slow that one org without a deploy. Set
// {"<orgId>": 2} and that org gets 2 requests a second (burst 2 s of rate);
// past it, 429 with Retry-After. "*" applies to every org not listed. Absent
// or 0 means no limit, the default. In-memory per CP process.
import { K, cfgJson } from '../config';

type Bucket = { tokens: number; at: number; rate: number };
const buckets = new Map<string, Bucket>();

/** The configured rate for `orgId` in requests per second; 0 = unlimited. */
export function volumeFileRate(orgId: string): number {
  let map: Record<string, number> | null = null;
  try { map = cfgJson<Record<string, number>>(K.VOL_FILE_ORG_RATE); } catch { map = null; }
  const r = Number(map?.[orgId] ?? map?.['*'] ?? 0);
  return Number.isFinite(r) && r > 0 ? r : 0;
}

/** Take one request from `orgId`'s bucket. */
export function takeVolumeFileToken(orgId: string, now = Date.now()): { ok: true } | { ok: false; retryAfterS: number; rate: number } {
  const rate = volumeFileRate(orgId);
  if (rate === 0) { buckets.delete(orgId); return { ok: true }; }
  const burst = Math.max(1, Math.ceil(rate * 2));
  let b = buckets.get(orgId);
  if (!b || b.rate !== rate) { b = { tokens: burst, at: now, rate }; buckets.set(orgId, b); }
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * rate);
  b.at = now;
  if (b.tokens >= 1) { b.tokens -= 1; return { ok: true }; }
  return { ok: false, retryAfterS: Math.max(1, Math.ceil((1 - b.tokens) / rate)), rate };
}
