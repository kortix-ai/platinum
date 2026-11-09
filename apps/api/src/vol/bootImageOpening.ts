// The read-only part of required folder-image settlement. START can carry it
// in the sandbox opening snapshot; image work itself stays at the route gate.
// Native attach only writes required folder mounts to a locked RUNNING sandbox;
// stopped layouts add whole-volume mounts, and a stopping START re-reads after
// settlement. Concurrent detach can leave surplus image work (also possible
// after the old standalone SELECT), never boot authority: enqueue reads live
// rows under its original locks.
import { and, eq, isNull, ne, sql, type SQLWrapper } from 'drizzle-orm';
import { volumeMounts } from '../db/schema';

export type BootImageMount = Pick<typeof volumeMounts.$inferSelect,
  'volumeId' | 'orgId' | 'subPath' | 'mountedCommitId'>;
export const bootImageMountColumns = {
  volumeId: volumeMounts.volumeId, orgId: volumeMounts.orgId,
  subPath: volumeMounts.subPath, mountedCommitId: volumeMounts.mountedCommitId,
};
export const bootImageMountWhere = (sandboxId: string | SQLWrapper) => and(
  eq(volumeMounts.sandboxId, sandboxId), isNull(volumeMounts.unmountedAt),
  ne(volumeMounts.subPath, ''), sql`${volumeMounts.required} IS NOT FALSE`, isNull(volumeMounts.pinnedCommitId),
);
export const bootImageMountOpening = (sandboxId: SQLWrapper) => sql<BootImageMount[]>`COALESCE((
  SELECT jsonb_agg(jsonb_build_object(
    'volumeId', ${volumeMounts.volumeId}, 'orgId', ${volumeMounts.orgId},
    'subPath', ${volumeMounts.subPath}, 'mountedCommitId', ${volumeMounts.mountedCommitId}))
  FROM ${volumeMounts} WHERE ${bootImageMountWhere(sandboxId)}
), '[]'::jsonb)`;
