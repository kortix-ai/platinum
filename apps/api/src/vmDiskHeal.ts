// Backoff for the in-guest disk self-heal and its critical event.
//
// freeTempSpaceInvm only sweeps files older than a day at the top of /tmp and
// /var/tmp. A guest whose rootfs is full of the tenant's own data frees nothing,
// and the reconciler used to try again, and emit the critical vm_disk_pressure
// error, once an hour for as long as the box stayed full. Each fruitless heal
// now doubles the wait (1h, 2h, 4h ... capped at 24h); a heal that frees
// something starts over.
import { sql } from 'drizzle-orm';
import { dbControl as db } from './db/client';

/** A heal that frees less than this did nothing for the box. */
export const VM_HEAL_USEFUL_BYTES = 1024 * 1024;
export const VM_HEAL_BASE_MIN = 60;
export const VM_HEAL_MAX_MIN = 24 * 60;
/** How many past heals are read: enough to reach the cap. */
const STREAK_LOOKBACK = 6;

/** Leading run of fruitless heals in `freedBytes`, newest first. */
export function fruitlessStreak(freedBytes: Array<number | null | undefined>): number {
  let n = 0;
  for (const b of freedBytes) {
    if (Number(b ?? 0) >= VM_HEAL_USEFUL_BYTES) break;
    n++;
  }
  return n;
}

/** Minutes to wait before the next heal (and critical event) after `streak` fruitless heals. */
export function vmHealWaitMinutes(streak: number): number {
  return Math.min(VM_HEAL_BASE_MIN * 2 ** Math.max(0, Math.min(streak, 10)), VM_HEAL_MAX_MIN);
}

/** After this many fruitless heals in a row the hourly critical row is a warning, not an error. */
export const VM_HEAL_ERROR_STREAK = 2;

/** This sandbox's fruitless streak and the wait it is under, from its recorded heals (host_events keeps 7 days). */
export async function vmHealStateFor(sandboxId: string): Promise<{ streak: number; waitMin: number }> {
  const rows = await db.execute(sql`
    SELECT (context->>'freedBytes')::bigint AS freed
      FROM host_events
     WHERE sandbox_id = ${sandboxId} AND kind = 'vm_disk_freed' AND ts > now() - interval '7 days'
     ORDER BY ts DESC LIMIT ${STREAK_LOOKBACK}
  `) as Array<{ freed: string | number | null }>;
  const streak = fruitlessStreak(rows.map((r) => (r.freed == null ? null : Number(r.freed))));
  return { streak, waitMin: vmHealWaitMinutes(streak) };
}
