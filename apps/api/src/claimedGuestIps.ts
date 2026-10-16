// The guest addresses the control plane believes are claimed on one host.
//
// A host-agent only sees the stop-metas on its own disk. An ARCHIVED sandbox has
// none (its snapshot lives in the CAS), yet it resumes onto the exact address
// baked into its memory image. allocIP therefore re-issued those addresses, and
// prod 2026-10 showed the result: per host, 10.8k-14.8k resumable boxes on only
// 3.7k-5.7k distinct addresses, up to 34 boxes on one address, and ~8% of all
// starts refused with "guest IP ... already reserved on this host".
//
// The rows are the source of truth: every non-deleted sandbox with this host_id
// and an internal_ip, in any state that can resume (GUEST_IP_CLAIMING_STATES).
// The agent asks for them over POST /internal/hosts/:id/claimed-ips and makes
// allocIP skip them. The answer is a bitmap over the 10.42.0.0/16 pool: a fixed
// 8 KiB (10.9 KiB base64) whatever the box count, and unchanged between polls
// in the common case, so the agent sends the hash it holds and gets a few bytes
// back. A sorted list would be smaller only below ~5k distinct addresses.
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { GUEST_IP_CLAIMING_STATES } from './guestIpPlacement';

export const CLAIMED_IPS_VERSION = 1;
const POOL_BYTES = 65536 / 8;

/** Pool index of 10.42.H.L (H<<8|L), or null for anything outside the pool. */
export function guestIpIndex(ip: string | null | undefined): number | null {
  const m = /^10\.42\.(\d{1,3})\.(\d{1,3})$/.exec(ip ?? '');
  if (!m) return null;
  const hi = Number(m[1]), lo = Number(m[2]);
  if (hi > 255 || lo > 255) return null;
  return (hi << 8) | lo;
}

/** Bit i of byte i>>3 (LSB first) is set when pool index i is claimed. */
export function encodeClaimedIps(ips: Iterable<string | null | undefined>): { bitmap: string; count: number; hash: string } {
  const buf = Buffer.alloc(POOL_BYTES);
  let count = 0;
  for (const ip of ips) {
    const i = guestIpIndex(ip);
    if (i === null || buf[i >> 3] & (1 << (i & 7))) continue;
    buf[i >> 3] |= 1 << (i & 7);
    count++;
  }
  return { bitmap: buf.toString('base64'), count, hash: createHash('sha256').update(buf).digest('hex').slice(0, 16) };
}

export async function claimedGuestIps(hostId: string): Promise<{ bitmap: string; count: number; hash: string }> {
  const rows = await db.execute(sql`
    SELECT DISTINCT internal_ip FROM ${sandboxes}
     WHERE host_id = ${hostId}
       AND internal_ip IS NOT NULL
       AND deleted_at IS NULL
       AND state IN ${sql.raw(`(${GUEST_IP_CLAIMING_STATES.map((s) => `'${s}'`).join(',')})`)}
  `) as Array<{ internal_ip: string }>;
  return encodeClaimedIps(rows.map((r) => r.internal_ip));
}
