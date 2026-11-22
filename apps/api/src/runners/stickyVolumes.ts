// Runners: the volume calls behind sticky disks (runners/sticky.ts), on the
// volume layer itself: the same create, fork and delete the /v1/volumes
// routes run, as the org. A new disk gets the type a new volume gets
// (vol/sharedfs.ts createFsType), and a fork follows its source's type, so a
// sticky disk is an ordinary volume and never a storage format of its own.
//
// Every call resolves the volume by (org, id): a volume of another org is
// "not found", never forked, deleted or read.

import { db } from '../db/client';
import { volumeMounts } from '../db/schema';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { createSharedfsVolume, createVolume, deleteVolume, forkVolume, resolveRef, resolveVolume, BUSY_MOUNT_STATES, type Author } from '../vol/service';
import { createFsType, fsTypeOf, sharedfsServed } from '../vol/sharedfs';
import { sfsFork } from '../vol/sharedfsHistory';
import type { StickyVolumes } from './sticky';

const author: Author = { kind: 'system', id: 'runners' };

export class StickyVolumeError extends Error {}

export const stickyVolumes: StickyVolumes = {
  async create(orgId, name) {
    const fsType = await createFsType({}, () => sharedfsServed(db));
    if (typeof fsType !== 'string') throw new StickyVolumeError('no volume type is available for a new volume');
    return createVolume(orgId, { name, fsType, author });
  },

  async fork(orgId, sourceId, name) {
    const src = await resolveVolume(orgId, sourceId);
    if (!src) throw new StickyVolumeError(`volume ${sourceId} is not this organization's`);
    if (fsTypeOf(src) === 'sharedfs') {
      return sfsFork(src, 'head', (from) => createSharedfsVolume(orgId, name, false, author, Date.now(), from));
    }
    const head = await resolveRef(src, 'head');
    if (!head) throw new StickyVolumeError(`volume ${sourceId} has no version yet`);
    return forkVolume(src, head, name, author);
  },

  async remove(orgId, idOrName) {
    const vol = await resolveVolume(orgId, idOrName);
    if (!vol) return 'gone';
    const r = await deleteVolume(vol);
    return 'ok' in r ? 'gone' : 'busy';
  },

  async mounted(orgId, id) {
    const vol = await resolveVolume(orgId, id);
    if (!vol) return false;
    const [m] = await db.select({ id: volumeMounts.id }).from(volumeMounts).where(and(
      eq(volumeMounts.volumeId, vol.id), isNull(volumeMounts.retryAt),
      or(inArray(volumeMounts.state, [...BUSY_MOUNT_STATES]), and(eq(volumeMounts.state, 'lost'), isNull(volumeMounts.unmountedAt))),
    )).limit(1);
    return !!m;
  },
};
