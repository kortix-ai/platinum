// The volume work inside the sandbox spawn transaction, kept from stalling it.
//
// That transaction holds the org's advisory lock and a spawn slot while it takes
// the volumes' locks (assertSingleWriter's rootvol advisory lock and row lock,
// a node share's replica lock). Under only the 30 s statement timeout, one stuck
// volume row stalled every create in the org and ate the spawn slots. Here the
// volume statements run under a short lock_timeout, and an optional mount runs
// in its own savepoint, so a lock timeout or any other failure drops just that
// mount (held, with the error) and the create goes on. A required mount fails
// the create as before, but within the timeout and with a 503 volume_busy.
import { sql } from 'drizzle-orm';
import { VolConflict } from './commits';
import { holdFor, insertMountRows, specOfPrepared, type HeldMount, type PreparedMount } from './mounts';
import { assertSingleWriter } from './rootVolume';

type Tx = any;

export const MOUNT_LOCK_TIMEOUT_MS = 2_000;

const pgCode = (e: unknown): string | undefined => {
  for (let x: any = e, i = 0; x && i < 4; x = x.cause, i++) if (typeof x.code === 'string' && /^[0-9A-Z]{5}$/.test(x.code)) return x.code;
  return undefined;
};
/** lock_not_available (a lock_timeout) or deadlock_detected. */
export const isLockContention = (e: unknown): boolean => ['55P03', '40P01'].includes(pgCode(e) ?? '');

const busy = (e: unknown): VolConflict =>
  new VolConflict(503, 'volume_busy', 'a volume this sandbox mounts is busy; try again shortly', { retry_after: 2, cause: String((e as Error)?.message ?? e).slice(0, 200) });

export async function writeCreateMounts(
  tx: Tx, sandboxId: string, orgId: string, hostId: string, prepared: PreparedMount[], templateId: string | null | undefined,
  held: HeldMount[], mayCreateSubdirs: boolean,
): Promise<{ prepared: PreparedMount[]; held: HeldMount[] }> {
  const [{ v: prior }] = await tx.execute(sql`SELECT current_setting('lock_timeout') AS v`) as Array<{ v: string }>;
  await tx.execute(sql`SELECT set_config('lock_timeout', ${`${MOUNT_LOCK_TIMEOUT_MS}ms`}, true)`);
  const keep: PreparedMount[] = [];
  const holds: HeldMount[] = [];
  try {
    // In the order the caller listed them (the boot payload follows insert
    // order): a run of required mounts is one batch, each optional mount is
    // its own savepoint, held rows with a volume go last.
    const batch: PreparedMount[] = [];
    const flush = async () => {
      if (!batch.length) return;
      const run = batch.splice(0);
      try {
        await insertMountRows(tx, sandboxId, orgId, hostId, run, templateId, []);
        await assertSingleWriter(tx, run, sandboxId);
      } catch (e) {
        throw isLockContention(e) ? busy(e) : e;
      }
      keep.push(...run);
    };
    for (const p of prepared) {
      if (!p.optional) { batch.push(p); continue; }
      await flush();
      try {
        await tx.transaction(async (sp: Tx) => {
          await insertMountRows(sp, sandboxId, orgId, hostId, [p], templateId, []);
          await assertSingleWriter(sp, [p], sandboxId);
        });
        keep.push(p);
      } catch (e) {
        if (isLockContention(e)) console.warn(`[spawn] optional mount ${p.mountPath} (${p.vol.id}) held: ${(e as Error)?.message}`);
        holds.push(await rowedHold(tx, sandboxId, orgId, hostId, templateId, await holdFor(orgId, specOfPrepared(p), e, mayCreateSubdirs)));
      }
    }
    await flush();
    for (const h of held) holds.push(h.vol ? await rowedHold(tx, sandboxId, orgId, hostId, templateId, h) : h);
  } catch (e) {
    // The transaction is aborted: nothing to restore, the caller rolls back.
    throw isLockContention(e) ? busy(e) : e;
  }
  await tx.execute(sql`SELECT set_config('lock_timeout', ${prior}, true)`);
  return { prepared: keep, held: holds };
}

/** A hold needs its row; a row that cannot be written either is only reported. */
async function rowedHold(tx: Tx, sandboxId: string, orgId: string, hostId: string, templateId: string | null | undefined, h: HeldMount): Promise<HeldMount> {
  if (!h.vol) return h;
  try { await tx.transaction((sp: Tx) => insertMountRows(sp, sandboxId, orgId, hostId, [], templateId, [h])); return h; }
  catch { return { ...h, vol: null }; }
}
