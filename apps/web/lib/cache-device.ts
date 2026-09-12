// The storage picker's pure decisions, lifted out of the admin app so they can
// be tested without rendering it.
//
// Every one of these is a mirror of a refusal the control plane makes in
// apps/api/src/api/cacheNodes.ts (inventoryDeviceBlockedReason) and the box
// makes again in infra/scripts/install-cache-node.sh. The panel is not a
// security boundary and is not trying to be: it exists so an admin sees a
// greyed-out row with a reason instead of a 400 after they have clicked, or a
// failed install after the box has burned its one-time token.
//
// The device objects are raw inventory rows the box posted, so nothing here may
// assume a field is present: an older installer reports fewer of them, and a
// missing field must never read as a refusal it cannot justify.

type CacheDevice = Record<string, any>;

/**
 * What the box labels a cache filesystem when a plan does not name one. Must
 * stay equal to ENROLL_DEFAULT_FS_LABEL in install-cache-node.sh and to
 * DEFAULT_CACHE_FILESYSTEM_LABEL in apps/api/src/api/cacheNodes.ts.
 */
export const CACHE_DEFAULT_FS_LABEL = 'ptcache';

/**
 * An md array the operator assembled is a first-class target: it has no serial,
 * WWN or model of its own, and is pinned instead by the array UUID in its by-id
 * link plus the physical disks its members sit on.
 */
export const cacheDeviceIsMd = (d: CacheDevice) => d?.kind === 'md';

export const cacheDeviceMembers = (d: CacheDevice) => (Array.isArray(d?.members) ? d.members : []);

/**
 * The box chooses each member's canonical id (a disk serial where there is one,
 * the member's kernel name where there is not); this only reads it back.
 */
export const cacheDeviceMemberIds = (d: CacheDevice) => [...new Set(
  cacheDeviceMembers(d)
    .map((m: any) => String(m?.id || m?.parent_serial || m?.name || '').trim())
    .filter(Boolean),
)].sort();

/**
 * A device already carrying a filesystem or a partition table, that is not one
 * of ours.
 *
 * The carve-out mirrors is_our_own_prior_format on the box: ext4 carrying the
 * label a plan would use is a crashed apply of ours, which phase 2 re-adopts
 * without reformatting. Anything else is somebody's data, and both the control
 * plane and the box refuse it.
 */
export const cacheDeviceHasForeignSignature = (
  d: CacheDevice,
  expectedLabel: string = CACHE_DEFAULT_FS_LABEL,
) => {
  const fstype = String(d?.fstype ?? '').trim();
  const partitionTable = String(d?.partition_table ?? '').trim();
  if (!fstype && !partitionTable) return false;
  const label = String(d?.fs_label ?? '').trim();
  if (!partitionTable && fstype === 'ext4' && label !== '' && label === expectedLabel) return false;
  return true;
};

/** Why this device can never be formatted, or null. Order mirrors the control plane. */
export const cacheDeviceBlocked = (d: CacheDevice, expectedLabel: string = CACHE_DEFAULT_FS_LABEL) => {
  if (d?.is_os_disk) return 'OS disk';
  // fstype-based checks first: an LVM/RAID member disk usually also shows up in
  // /sys/block/*/holders, but the signature is the more specific reason.
  if (d?.fstype === 'LVM2_member') return 'LVM member';
  if (d?.fstype === 'linux_raid_member') return 'RAID member';
  if (d?.mounted_at) return 'mounted';
  if (Array.isArray(d?.holders) && d.holders.length > 0) return 'mounted';
  // by_id is what the plan actually addresses the device with, so one without
  // it is unusable no matter how much else it reports.
  if (!d?.by_id) return 'no stable id';
  if (cacheDeviceIsMd(d)) {
    // The box reports only the array-UUID form, never md-name-* (which moves
    // with the hostname); a row without one cannot be pinned.
    if (!String(d.by_id).includes('/md-uuid-')) return 'no array uuid';
    // Without the members there is nothing pinning the array to the devices
    // under it, which is the half of an md fingerprint that matters.
    if (cacheDeviceMemberIds(d).length === 0) return 'no member ids';
    // An array pinned to another host's homehost does not auto-assemble after a
    // rename or a reimage, so a node sized to its whole filesystem comes back
    // one boot later to a bare directory on the root disk.
    if (d.foreign_homehost) return 'foreign homehost';
    if (cacheDeviceHasForeignSignature(d, expectedLabel)) return 'has a signature';
    return null;
  }
  // A whole disk is pinned by serial/wwn; the control plane requires them to
  // match before it will approve a plan.
  if (!d.serial && !d.wwn) return 'no stable serial';
  if (cacheDeviceHasForeignSignature(d, expectedLabel)) return 'has a signature';
  return null;
};

export const cacheDeviceIsBlank = (d: CacheDevice) => !d?.fstype && !d?.partition_table;

/** The whole-array facts the confirm dialog has to state before it erases them. */
export const cacheDeviceSignatureLabel = (d: CacheDevice) => {
  const fstype = String(d?.fstype ?? '').trim();
  const label = String(d?.fs_label ?? '').trim();
  const partitionTable = String(d?.partition_table ?? '').trim();
  if (fstype && label) return `${fstype} labelled "${label}"`;
  if (fstype) return fstype;
  if (partitionTable) return `${partitionTable} partition table`;
  return 'no filesystem or partition table';
};

/**
 * The phrase the admin types back. Fixed shape — "<device> <size>TB" — so it is
 * read off this dialog and off the box, and is never guessable from a node id
 * nor supplied by the control plane on the operator's behalf.
 */
export const cacheDeviceConfirmPhrase = (d: CacheDevice) =>
  `${d?.name} ${(Number(d?.size_bytes) / 1e12).toFixed(2)}TB`;

/**
 * The whole device, in GiB, and the number to accept.
 *
 * A device the installer formats for the cache is the cache's alone, so the
 * budget IS the filesystem. The 1-2% mkfs spends on the md data offset and
 * ext4's own metadata is not knowable from here; the box measures the real
 * filesystem after mounting it and clamps the budget to what is actually there,
 * logging the clamp. Prefilling a fraction only gives away bytes nobody gets
 * back without a second decision.
 */
export const cacheDeviceCeilingGiB = (d: CacheDevice) => Math.floor(Number(d?.size_bytes) / 1024 ** 3);

/**
 * One line per member, in the words a drive label actually uses. "nvme0n1p2" is
 * not something an admin can check against the hardware in front of them before
 * agreeing to erase it; model, serial and size are.
 */
export const cacheDeviceMemberLines = (d: CacheDevice, fmtBytes: (n: number) => string) =>
  cacheDeviceMembers(d).map((m: any) => {
    const size = Number(m?.size_bytes) > 0 ? fmtBytes(Number(m.size_bytes)) : '—';
    const parent = m?.parent_disk || 'whole device';
    const model = m?.parent_model || '—';
    const serial = m?.parent_serial || '—';
    return `${m?.name || '?'} · ${size} · on ${parent} · ${model} · serial ${serial}`;
  });
