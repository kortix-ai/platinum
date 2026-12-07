// Runners: the volume calls behind sticky disks (runners/sticky.ts), on the
// volume layer itself: the same create, fork and delete the /v1/volumes
// routes run, as the org. A new disk is a block volume (Docker's overlay
// snapshots need one under them), and a fork follows its source's type, so a
// sticky disk is an ordinary volume and never a storage format of its own.
//
// Every call resolves the volume by (org, id): a volume of another org is
// "not found", never forked, deleted or read.

import { db } from '../db/client';
import { volumeMounts } from '../db/schema';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { createSharedfsVolume, createVolume, deleteVolume, forkVolume, resolveRef, resolveVolume, BUSY_MOUNT_STATES, type Author } from '../vol/service';
import { fsTypeOf } from '../vol/sharedfs';
import { sfsFork } from '../vol/sharedfsHistory';
import { sfsFiles } from '../vol/sharedfsFiles';
import { refForRead, statFile } from '../vol/files';
import type { StickyVolumes } from './sticky';

const author: Author = { kind: 'system', id: 'runners' };

export class StickyVolumeError extends Error {}

/** A files-API answer that the path is not there. */
const missing = (e: any) => e?.code === 'path_not_found' || e?.code === 'not_found';
/** A file mtime as unix ms, whatever unit the gateway counts in (s, ms, µs or ns). */
export const mtimeMs = (t: number): number => (t < 1e11 ? t * 1000 : t < 1e14 ? t : t < 1e17 ? t / 1e3 : t / 1e6);

export const stickyVolumes: StickyVolumes = {
  // A block volume (ext4), always: the image puts Docker's data root on the
  // disk (images/run-job.sticky.sh), and overlayfs refuses a FUSE upper
  // directory, so on a shared volume every container of the job failed to
  // start (rig, 2026-11-23). Forks follow their source's type.
  // A named cache's size_gb (runners/apiCaches.ts cacheSizeGiB) arrives as
  // `sizeGiB`: the block volume is made at, or its fork grown to, that class.
  // A shared volume has no block size, so it has nothing to honour it with.
  async create(orgId, name, sizeGiB) {
    return createVolume(orgId, { name, fsType: 'block', author, ...(sizeGiB ? { sizeGiB } : {}) });
  },

  async fork(orgId, sourceId, name, sizeGiB) {
    const src = await resolveVolume(orgId, sourceId);
    if (!src) throw new StickyVolumeError(`volume ${sourceId} is not this organization's`);
    if (fsTypeOf(src) === 'sharedfs') {
      return sfsFork(src, 'head', (from) => createSharedfsVolume(orgId, name, false, author, Date.now(), from));
    }
    const head = await resolveRef(src, 'head');
    if (!head) throw new StickyVolumeError(`volume ${sourceId} has no version yet`);
    return forkVolume(src, head, name, author, sizeGiB ? { sizeGiB } : {});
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

  async fileMtime(orgId, id, path) {
    const vol = await resolveVolume(orgId, id);
    if (!vol) return null;
    try {
      if (fsTypeOf(vol) === 'sharedfs') return Number((await sfsFiles.stat(vol.id, `/${path}`)).entry.mtime);
      return mtimeMs(Number((await statFile(vol, await refForRead(vol, 'head'), path)).mtime));
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  },
};
