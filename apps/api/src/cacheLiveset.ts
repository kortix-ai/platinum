// The L2 liveset: every chunk SHA a live template or snapshot manifest
// references, handed from the CAS sweep to the regional cache nodes so they
// can evict unreferenced chunks before referenced ones.
//
// The sweep already builds this set (casGC.ts, as sorted 64-bit SHA prefixes
// in a ShaPrefixSet); this module only stores it beside the chunks and serves
// it. Cache nodes hold no S3 credentials, so they fetch it from the control
// plane, which streams the object through.
//
// Wire format (little-endian):
//   8 bytes  magic "PTLIVE01"
//   8 bytes  built_at, unix seconds
//   8 bytes  count
//   count x 8 bytes  64-bit SHA prefixes, strictly ascending
//
// Prefixes, not SHAs: 8 bytes each, and the error a prefix collision can make
// is the safe one. A dead chunk whose prefix matches a live one reads as live
// and is kept; a live chunk always finds its own prefix.
//
// built_at is set an hour before the sweep started listing manifests. A node
// calls an object dead only if it was written before built_at, so a chunk an
// upload pushed to L2 before its manifest was published is never judged by a
// list that could not yet contain it.

import type { S3Cfg } from './s3';

export const LIVESET_MAGIC = 'PTLIVE01';
export const LIVESET_HEADER_BYTES = 24;
export const LIVESET_BUILT_AT_MARGIN_MS = 60 * 60 * 1000;
const HEADER_CACHE_MS = 5 * 60 * 1000;

export function livesetKey(cfg: { prefix?: string | null }): string {
  return cfg.prefix ? `${cfg.prefix}/gc-state/l2-liveset.bin` : 'gc-state/l2-liveset.bin';
}

export function encodeLiveset(prefixes: BigUint64Array, builtAtSec: number): Uint8Array {
  const out = new Uint8Array(LIVESET_HEADER_BYTES + prefixes.length * 8);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) out[i] = LIVESET_MAGIC.charCodeAt(i);
  view.setBigUint64(8, BigInt(builtAtSec), true);
  view.setBigUint64(16, BigInt(prefixes.length), true);
  for (let i = 0; i < prefixes.length; i++) view.setBigUint64(LIVESET_HEADER_BYTES + i * 8, prefixes[i]!, true);
  return out;
}

export function decodeLivesetHeader(bytes: Uint8Array): { builtAtSec: number; count: number } | null {
  if (bytes.length < LIVESET_HEADER_BYTES) return null;
  for (let i = 0; i < 8; i++) if (bytes[i] !== LIVESET_MAGIC.charCodeAt(i)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { builtAtSec: Number(view.getBigUint64(8, true)), count: Number(view.getBigUint64(16, true)) };
}

/** Store the sweep's sealed live set as the liveset. Telemetry-grade: logs and
 *  returns on any failure, and never affects what the sweep decides. */
export async function publishCacheLiveset(
  client: any, cfg: S3Cfg, live: { sortedPrefixes(): BigUint64Array }, sweepStartedAtMs: number,
): Promise<void> {
  try {
    const builtAtSec = Math.floor((sweepStartedAtMs - LIVESET_BUILT_AT_MARGIN_MS) / 1000);
    const body = encodeLiveset(live.sortedPrefixes(), builtAtSec);
    await client.write(livesetKey(cfg), body, { type: 'application/octet-stream' });
    headerCache = null;
    console.log(`[cas-gc-s3] L2 liveset published: ${(body.length - LIVESET_HEADER_BYTES) / 8} prefixes, built_at=${new Date(builtAtSec * 1000).toISOString()}`);
  } catch (e: any) {
    console.warn(`[cas-gc-s3] L2 liveset not published (nodes keep their last one): ${e?.message ?? e}`);
  }
}

let headerCache: { at: number; header: { builtAtSec: number; count: number } | null } | null = null;

/** The stored liveset's header, cached for a few minutes: every node asks
 *  hourly, and a ranged GET per ask is cheap but not free. */
export async function storedLivesetHeader(client: any, cfg: S3Cfg, now = Date.now()): Promise<{ builtAtSec: number; count: number } | null> {
  if (headerCache && now - headerCache.at < HEADER_CACHE_MS) return headerCache.header;
  let header: { builtAtSec: number; count: number } | null = null;
  try {
    const bytes = new Uint8Array(await client.file(livesetKey(cfg)).slice(0, LIVESET_HEADER_BYTES).arrayBuffer());
    header = decodeLivesetHeader(bytes);
  } catch {
    header = null; // absent or unreadable: no liveset yet
  }
  headerCache = { at: now, header };
  return header;
}

export function resetLivesetCacheForTest(): void { headerCache = null; }
