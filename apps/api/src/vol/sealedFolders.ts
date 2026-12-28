// THE FOLDERS A MOVE CLOSED, UNTIL EACH IS SEEN OPEN AGAIN.
//
// While a move between block and shared has a mount off (driveToShared.ts),
// the directory under it is immutable in the guest, so that nothing is written
// to the sandbox's own disk. Under a mount nobody sees that directory. Once the
// path has no mount any more it has to be open: a sealed directory takes no
// file, not even from root.
//
// The sandbox's row remembers it (its metadata, as diskGrow is), because the
// directory is on that sandbox's disk, whichever volume, mount, host or control
// plane comes and goes; a fork has the same disk and carries it too. It is
// noted before the guest is asked to seal, and forgotten once the guest has
// unsealed it. One function unseals, openSealedFolders: for one sandbox as a
// mount is detached (api/volumes.ts), and every minute for all that run (gc.ts),
// so a guest that did not answer, a detach by another control plane and a seal
// that came late are all found.
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { execInvm, upkeepInvm } from '../invmAgent';
import { regionScope } from '../regionSql';

/** The metadata key: mount path -> from when (s) the minute's pass asks for it and it may be forgotten. A caller cannot set it (stripReservedMetadata). */
export const SEALED_FOLDERS_KEY = 'platinum_sealed_folders';
const KEY = sql.raw(`'${SEALED_FOLDERS_KEY}'`);
/** By then a seal has landed or never will: execInvm gives up after 17 s. */
const LANDED_S = 30;
/** A guest that did not answer is asked again after this. */
const AGAIN_S = 300;
/** Folders a pass asks for, and how many at once: at most 40 s of guests that do not answer. */
const BATCH = 64, AT_ONCE = 8;
const NOW = sql`extract(epoch FROM now())::bigint`;

// FS_IOC_GETFLAGS / FS_IOC_SETFLAGS and FS_IMMUTABLE_FL, as the guest agent
// seals a share's mount point; chattr, else python3, else perl (images differ).
// A bind of the parent's file system (no submounts) shows the directory under a
// mount. Nothing to unseal: a directory that is gone, or an image without a tool.
const SEAL_PY = 'import fcntl,os,struct,sys\nfd=os.open(sys.argv[1],os.O_RDONLY)\non=sys.argv[2]=="+i"\nb=bytearray(8)\nfcntl.ioctl(fd,0x80086601,b)\n'
  + 'v=struct.unpack("<q",b)[0]\nfcntl.ioctl(fd,0x40086602,struct.pack("<q",v|0x10 if on else v&~0x10))\nb=bytearray(8)\nfcntl.ioctl(fd,0x80086601,b)\nassert bool(struct.unpack("<q",b)[0]&0x10)==on';
const SEAL_PL = 'use Fcntl; sysopen(my $f,$ARGV[0],O_RDONLY) or die; my $on=$ARGV[1] eq "+i"; my $b=pack("q",0); ioctl($f,0x80086601,$b) or die; my $v=unpack("q",$b); '
  + 'ioctl($f,0x40086602,pack("q",$on ? $v|0x10 : $v&~0x10)) or die; $b=pack("q",0); ioctl($f,0x80086601,$b) or die; die if !(unpack("q",$b)&0x10)==$on';
const SEAL_SH = 'set -e; MP="$1"; [ "$4" = +i ] || [ -d "$MP" ] || exit 0; T=/run/pt-d2s-seal-$$; mkdir -p "$T"; mount --bind "$(dirname "$MP")" "$T"; '
  + 'trap \'umount "$T"; rmdir "$T"\' EXIT; D="$T/$(basename "$MP")"; test -d "$D"; '
  + 'if command -v chattr >/dev/null; then chattr "$4" "$D"; elif command -v python3 >/dev/null; then python3 -c "$2" "$D" "$4"; '
  + 'elif command -v perl >/dev/null; then perl -e "$3" "$D" "$4"; elif [ "$4" = +i ]; then echo "no chattr, python3 or perl" >&2; exit 127; fi';

/** Make the directory at a mount path immutable (+i) or not (-i), under whatever is mounted there. Null, or why not. */
async function setSealed(sandboxId: string, path: string, how: '+i' | '-i'): Promise<string | null> {
  const cmd = ['sh', '-c', SEAL_SH, 'sh', path, SEAL_PY, SEAL_PL, how];
  const what = how === '+i' ? 'seal' : 'unseal';
  try {
    const r = how === '+i' ? await execInvm(sandboxId, cmd, 15_000)
      : await upkeepInvm<Awaited<ReturnType<typeof execInvm>>>(sandboxId, { op: 'exec', cmd, timeout_ms: 5_000 }, 5_000);
    return r.ok && Number(r.exit_code ?? 0) === 0 ? null : `${what} failed: exit ${r.exit_code ?? '?'} ${(r.stderr ?? r.error ?? '').trim().slice(0, 200)}`;
  } catch (e: any) {
    return `${what} failed: ${e?.message ?? e}`;
  }
}

const note = (sandboxId: string, path: string, afterS: number) => db.execute(sql`
  UPDATE sandboxes SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(${KEY},
           COALESCE(metadata->${KEY}, '{}'::jsonb) || jsonb_build_object(${path}::text, ${NOW} + ${afterS}::int))
   WHERE id = ${sandboxId} AND deleted_at IS NULL`);

/**
 * Remember that the directory under a mount is about to be sealed. The answer
 * seals it (null, or why not): so none is sealed that no row remembers. One
 * that came back so late that the note may be gone is noted again.
 */
export async function noteSeal(sandboxId: string, path: string): Promise<() => Promise<string | null>> {
  const since = Date.now();
  await note(sandboxId, path, LANDED_S);
  return async () => {
    const why = await setSealed(sandboxId, path, '+i');
    if (Date.now() - since > LANDED_S * 1000) await note(sandboxId, path, LANDED_S);
    return why;
  };
}

/** No mount is at the path, and no move has one off that it will put back. */
const free = (sandboxId: SQL, path: SQL) => sql`(
  NOT EXISTS (SELECT 1 FROM volume_mounts m WHERE m.sandbox_id = ${sandboxId} AND m.mount_path = ${path} AND m.unmounted_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM volume_move_recovery r CROSS JOIN LATERAL jsonb_array_elements(r.slots) slot
                   WHERE slot->>'sandboxId' = ${sandboxId} AND slot->>'mountPath' = ${path}))`;

/** Whether a sandbox's row, as read, remembers a sealed directory at the path. */
export const isSealed = (metadata: unknown, path: string) => (metadata as any)?.[SEALED_FOLDERS_KEY]?.[path] != null;

/** Unseal the directories no mount covers any more: one sandbox's, at once, or those due in every sandbox that runs. */
export async function openSealedFolders(sandboxId?: string): Promise<void> {
  const rows = await db.execute(sql`
    SELECT s.id, f.path, f.due FROM sandboxes s JOIN hosts h ON h.id = s.host_id
      CROSS JOIN LATERAL jsonb_each(CASE jsonb_typeof(s.metadata->${KEY}) WHEN 'object' THEN s.metadata->${KEY} END) AS f(path, due)
     WHERE s.state = 'running' AND s.deleted_at IS NULL
       AND ${sandboxId ? sql`s.id = ${sandboxId}` : sql`${regionScope(sql`h.region`)} AND f.due <= to_jsonb(${NOW})`}
       AND ${free(sql`s.id`, sql`f.path`)}
     ORDER BY f.due LIMIT ${BATCH}`) as Array<{ id: string; path: string; due: unknown }>;
  for (let i = 0; i < rows.length; i += AT_ONCE) {
    await Promise.all(rows.slice(i, i + AT_ONCE).map((r) => unseal(r.id, r.path, r.due)
      .catch((e: any) => console.warn(`[vol] ${r.id}: the folder ${r.path}: ${e?.message ?? e}`))));
  }
}

async function unseal(sandboxId: string, path: string, due: unknown): Promise<void> {
  const why = await setSealed(sandboxId, path, '-i');
  if (why) {
    await note(sandboxId, path, AGAIN_S);
    throw new Error(`${why}; asked again in ${AGAIN_S} s`);
  }
  const [now] = await db.execute(sql`SELECT ${free(sql`${sandboxId}`, sql`${path}`)} AS free`) as Array<{ free: boolean }>;
  if (!now!.free) {
    // Taken again while this call was on its way: a move may have sealed the directory just before it.
    const failed = await (await noteSeal(sandboxId, path))();
    if (failed) throw new Error(failed);
    return;
  }
  // Not before it is due: a seal may still be on its way, and the next pass finds what it did.
  await db.execute(sql`
    UPDATE sandboxes SET metadata = CASE WHEN (metadata->${KEY}) - ${path}::text = '{}'::jsonb THEN metadata - ${KEY}
                                         ELSE metadata #- ARRAY[${KEY}, ${path}]::text[] END
     WHERE id = ${sandboxId} AND metadata->${KEY}->${path}::text = ${JSON.stringify(due)}::jsonb
       AND metadata->${KEY}->${path}::text <= to_jsonb(${NOW})`);
}
