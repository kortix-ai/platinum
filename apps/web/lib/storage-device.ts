// The storage-node target picker's pure decisions, lifted out of the admin app
// so they can be tested without rendering it. Twin of lib/cache-device.ts, and
// deliberately a separate file: the two subsystems agree on the SHAPE of an
// inventory and disagree on almost every rule applied to it, so one shared
// module would have to be parameterised on every disagreement.
//
// Every function here mirrors a refusal the control plane makes in
// apps/api/src/api/storageNodes.ts — `inventoryDeviceBlockedReason`,
// `directoryPlanIssue`, `classifyEndpointHost`, `effectiveEndpointPort`,
// PlanBody's zod shape — and the box makes again before it formats anything.
// The panel is not a security boundary and is not trying to be. It exists so an
// operator sees a greyed-out row with a reason instead of a 400 after they have
// clicked, or a failed install after the box has burned its one-time token.
//
// Why this matters more here than on the cache side: the guard was found
// answering "not blocked" for every device, the OS disk included, and the next
// step on that path is mkfs. So each refusal below is derived from the RAW
// inventory fields the box reported, never from a server-computed "status"
// field, and there is a test for every one of them.
//
// The device/filesystem objects are raw inventory rows the box posted, so
// nothing here may assume a field is present: an older installer reports fewer
// of them, and a missing field must never read as a refusal it cannot justify.

type StorageDevice = Record<string, any>;
type StorageFilesystem = Record<string, any>;
type StorageAddress = Record<string, any>;

/**
 * What the box labels a storage filesystem when a plan does not name one. Must
 * stay equal to DEFAULT_STORAGE_FILESYSTEM_LABEL in
 * apps/api/src/api/storageNodes.ts.
 */
export const STORAGE_DEFAULT_FS_LABEL = 'ptstore';

/** The only shape a plan may address a disk by — DEVICE_BY_ID_RE on the server. */
const DEVICE_BY_ID_RE = /^\/dev\/disk\/by-id\/[A-Za-z0-9._:+-]+$/;
/** MD_BY_ID_PREFIX on the server: an array is addressed under by-id/md-*. */
const MD_BY_ID_PREFIX = '/dev/disk/by-id/md-';

/** service_kind's alphabet, from PlanCommon. Lowercase identifier, 1–64 chars. */
const SERVICE_KIND_RE = /^[a-z0-9][a-z0-9._-]*$/;

/** The floor an unprivileged service account can bind — MIN_UNPRIVILEGED_PORT. */
export const STORAGE_MIN_UNPRIVILEGED_PORT = 1024;

export const storageDeviceIsMd = (d: StorageDevice) => d?.kind === 'md';

export const storageDeviceMembers = (d: StorageDevice) => (Array.isArray(d?.members) ? d.members : []);

/**
 * The box chooses each member's canonical id (a disk serial where there is one,
 * the member's kernel name where there is not); this only reads it back. Must
 * produce the same set `deviceMemberIds` derives on the server, because the
 * plan carries it and the box re-derives it from live sysfs.
 */
export const storageDeviceMemberIds = (d: StorageDevice) => [...new Set(
  storageDeviceMembers(d)
    .map((m: any) => String(m?.id || m?.parent_serial || m?.name || '').trim())
    .filter(Boolean),
)].sort();

/**
 * A filesystem or partition table already on the device that is not one of
 * ours. Mirrors `deviceCarriesForeignSignature`: ext4 carrying the label this
 * plan would use is a crashed apply of ours, which the box re-adopts without
 * reformatting. Anything else is somebody's data.
 */
export const storageDeviceHasForeignSignature = (
  d: StorageDevice,
  expectedLabel: string = STORAGE_DEFAULT_FS_LABEL,
) => {
  const fstype = String(d?.fstype ?? '').trim();
  const partitionTable = String(d?.partition_table ?? '').trim();
  if (!fstype && !partitionTable) return false;
  const label = String(d?.fs_label ?? '').trim();
  if (!partitionTable && fstype === 'ext4' && label !== '' && label === expectedLabel) return false;
  return true;
};

/**
 * Why this device can never be formatted for a storage node, or null.
 *
 * The first five are `inventoryDeviceBlockedReason`, in its order. The rest are
 * PlanBody's shape refusals — a plan the panel could assemble from this row
 * would not parse, so the row is unusable for a different reason and must still
 * read as blocked rather than as eligible.
 *
 * Fact-refusals lead deliberately. The server's zod layer runs first and would
 * answer "device_serial is required" for an OS disk with no serial, which is
 * true and useless; the operator needs the fact they can act on.
 */
export const storageDeviceBlocked = (
  d: StorageDevice,
  expectedLabel: string = STORAGE_DEFAULT_FS_LABEL,
): string | null => {
  // ── inventoryDeviceBlockedReason, verbatim order ────────────────────────
  if (d?.is_os_disk === true) return 'OS disk';
  if (typeof d?.mounted_at === 'string' && d.mounted_at.trim() !== '') return 'mounted';
  if (Array.isArray(d?.holders) && d.holders.length > 0) return 'has holders';
  // An array pinned to another host's homehost does not auto-assemble after a
  // rename or a reimage, so a node sized to its whole filesystem comes back one
  // boot later to a bare directory on the root disk.
  if (d?.foreign_homehost === true) return 'foreign homehost';
  if (storageDeviceHasForeignSignature(d, expectedLabel)) return 'has a signature';
  // ── PlanBody's shape, which a row has to be able to satisfy ─────────────
  // by_id is what the plan actually addresses the device with. The inventory
  // schema allows it to be empty (a disk with no by-id symlink still gets
  // reported so it can be shown blocked), and '' can never match DEVICE_BY_ID_RE.
  if (!DEVICE_BY_ID_RE.test(String(d?.by_id ?? ''))) return 'no stable id';
  if (storageDeviceIsMd(d)) {
    // Only a by-id link under md-* is treated as an md target; anything else
    // falls through to the whole-disk branch, which demands a serial, a WWN and
    // a model an array does not have.
    if (!String(d.by_id).startsWith(MD_BY_ID_PREFIX)) return 'no array id';
    // Without the members there is nothing pinning the array to the devices
    // under it, which is the half of an md fingerprint that matters.
    if (storageDeviceMemberIds(d).length === 0) return 'no member ids';
    return null;
  }
  // A whole disk is pinned by serial + WWN + model + size, all four required.
  if (!String(d?.serial ?? '').trim()) return 'no serial';
  if (!String(d?.wwn ?? '').trim()) return 'no wwn';
  if (!String(d?.model ?? '').trim()) return 'no model';
  return null;
};

/**
 * The box's OWN sentences for why a device cannot be used, rendered verbatim
 * next to the device.
 *
 * Nothing here is parsed. `storageDeviceBlocked` answers the same question from
 * the structured fields and that is the answer an approval is refused on. Two
 * independent statements of the same fact is the point: the operator reads one,
 * the guard enforces the other, and a disagreement between them is visible in
 * the panel instead of being resolved silently in favour of whichever ran last.
 */
export const storageDeviceReportedReasons = (d: StorageDevice): string[] =>
  (Array.isArray(d?.blocked_reasons) ? d.blocked_reasons : [])
    .map((r: any) => String(r ?? '').trim())
    .filter(Boolean);

export const storageDeviceIsBlank = (d: StorageDevice) => !d?.fstype && !d?.partition_table;

/** The whole-device facts the confirm dialog has to state before it erases them. */
export const storageDeviceSignatureLabel = (d: StorageDevice) => {
  const fstype = String(d?.fstype ?? '').trim();
  const label = String(d?.fs_label ?? '').trim();
  const partitionTable = String(d?.partition_table ?? '').trim();
  if (fstype && label) return `${fstype} labelled "${label}"`;
  if (fstype) return fstype;
  if (partitionTable) return `${partitionTable} partition table`;
  return 'no filesystem or partition table';
};

/**
 * One line per member, in the words a drive label actually uses. "nvme0n1p2" is
 * not something an operator can check against the hardware in front of them
 * before agreeing to erase it; model, serial and size are.
 */
export const storageDeviceMemberLines = (d: StorageDevice, fmtBytes: (n: number) => string) =>
  storageDeviceMembers(d).map((m: any) => {
    const size = Number(m?.size_bytes) > 0 ? fmtBytes(Number(m.size_bytes)) : '—';
    const parent = m?.parent_disk || 'whole device';
    const model = m?.parent_model || '—';
    const serial = m?.parent_serial || '—';
    return `${m?.name || '?'} · ${size} · on ${parent} · ${model} · serial ${serial}`;
  });

/**
 * The whole device, in GiB.
 *
 * 'device' is a WHOLE_FILESYSTEM_STORAGE_MODE on the server: the installer
 * formats and mounts this block device for this node alone, so the budget IS
 * the filesystem. The box measures the real filesystem after mounting it and
 * clamps to what mkfs actually left; prefilling a fraction only gives away
 * bytes nobody gets back without a second decision.
 */
export const storageDeviceCeilingGiB = (d: StorageDevice) => Math.floor(Number(d?.size_bytes) / 1024 ** 3);

/**
 * The phrase the operator types back before a device is erased. Fixed shape —
 * "<device> <size>TB" — so it is read off this dialog and off the box, and is
 * never guessable from a node id nor supplied by the control plane on the
 * operator's behalf.
 */
export const storageDeviceConfirmPhrase = (d: StorageDevice) =>
  `${d?.name} ${(Number(d?.size_bytes) / 1e12).toFixed(2)}TB`;

// ── directory targets ─────────────────────────────────────────────────────
//
// A first-class target, not an afterthought. The fleet's real storage box has
// no spare device at all — both NVMe are RAID1 members of / — so a device-only
// picker is useless there.

/**
 * Where a directory-mode node's data lives, derived rather than typed: an
 * absolute dedicated subdirectory under the chosen mount, which is exactly what
 * PlanBody's superRefine and `directoryPlanIssue` require. Nothing else on the
 * filesystem is touched.
 */
export const storageDataRoot = (mount: string) =>
  `${String(mount || '').replace(/\/+$/, '')}/var/platinum/storage`;

/**
 * Mount points a data_root may never BE. `DATA_ROOT_FORBIDDEN_EXACT` on the
 * server, plus — at approval time — every mount the box actually reported.
 */
const DATA_ROOT_FORBIDDEN_EXACT = new Set([
  '/', '/boot', '/etc', '/home', '/var', '/usr', '/opt', '/mnt', '/dev', '/proc', '/sys', '/run', '/var/platinum',
]);

/**
 * THE CEILING, and the one number on this screen that is not ours to invent.
 *
 * `usable_bytes` is how many bytes the BOX will let a directory-mode node take
 * on this filesystem, after both of its headroom reserves. The control plane
 * checks an approval against exactly that and nothing else. The cache picker's
 * `avail_bytes * 0.7` is a DIFFERENT number computed from the same facts — on
 * the fleet's own hardware the two differ by ~155 GiB — so applying it here
 * would tell an operator a ceiling that is not the ceiling, in whichever
 * direction it happens to be wrong.
 *
 * The fraction survives only as the fallback for an installer that predates the
 * field, which is the same fallback `directoryPlanIssue` keeps.
 */
export const storageFilesystemCeiling = (f: StorageFilesystem): { bytes: number; basis: 'reported' | 'legacy_fraction' } => {
  const reported = f?.usable_bytes;
  if (typeof reported === 'number' && Number.isFinite(reported) && reported >= 0) {
    return { bytes: Math.floor(reported), basis: 'reported' };
  }
  const avail = Number(f?.avail_bytes);
  return { bytes: Number.isFinite(avail) ? Math.floor(avail * 0.7) : 0, basis: 'legacy_fraction' };
};

export const storageFilesystemCeilingGiB = (f: StorageFilesystem) =>
  Math.floor(storageFilesystemCeiling(f).bytes / 1024 ** 3);

/** Why this filesystem cannot hold a storage node, or null. */
export const storageFilesystemBlocked = (f: StorageFilesystem): string | null => {
  if (f?.read_only === true) return 'read-only';
  // The data_root this panel derives sits under the mount; a mount whose own
  // path is the forbidden list's is still usable, it is data_root that may not
  // BE a mount point — and storageDataRoot never produces one.
  if (storageFilesystemCeiling(f).bytes <= 0) return 'no usable space';
  return null;
};

/**
 * The arithmetic, spelled out, so the ceiling is a number the operator can
 * check rather than one they have to accept. `headroom` is the box's own
 * reported copy of limits.storage_node_min_free_gib / _pct.
 */
export const storageFilesystemCeilingExplanation = (
  f: StorageFilesystem,
  headroom: Record<string, any> | null | undefined,
  fmtBytes: (n: number) => string,
) => {
  const { bytes, basis } = storageFilesystemCeiling(f);
  const size = Number(f?.size_bytes) || 0;
  const avail = Number(f?.avail_bytes) || 0;
  if (basis === 'legacy_fraction') {
    return `this box predates usable_bytes, so the control plane falls back to 70% of ${fmtBytes(avail)} free = ${fmtBytes(bytes)}`;
  }
  const gib = Number(headroom?.min_free_gib);
  const pct = Number(headroom?.min_free_pct);
  const rule = Number.isFinite(gib) && Number.isFinite(pct)
    ? `the box holds back ${fmtBytes(gib * 1024 ** 3)} + ${pct}% of ${fmtBytes(size)}`
    : 'the box holds back its configured floor';
  return `${fmtBytes(size)} total · ${fmtBytes(avail)} free · ${rule} → usable ${fmtBytes(bytes)}, which is the number the control plane checks`;
};

/**
 * Would the control plane refuse this directory plan? Mirrors
 * `directoryPlanIssue` against the inventory the box reported.
 */
export const storageDirectoryPlanIssue = (
  plan: { mount: string; data_root: string; capacity_bytes: number },
  filesystems: StorageFilesystem[],
): 'mount_not_reported' | 'read_only_mount' | 'capacity_exceeds_available' | 'data_root_is_mount_point' | null => {
  const list = Array.isArray(filesystems) ? filesystems : [];
  const fs = list.find((f) => f?.mount === plan.mount);
  if (!fs) return 'mount_not_reported';
  if (fs.read_only === true) return 'read_only_mount';
  if (plan.capacity_bytes > storageFilesystemCeiling(fs).bytes) return 'capacity_exceeds_available';
  if (DATA_ROOT_FORBIDDEN_EXACT.has(plan.data_root)) return 'data_root_is_mount_point';
  if (list.some((f) => f?.mount === plan.data_root)) return 'data_root_is_mount_point';
  return null;
};

/**
 * The phrase the operator types back before a directory plan is approved. The
 * data_root, which has the mount as its prefix — so typing it states both the
 * filesystem being dedicated and the directory that will be created on it.
 */
export const storageDirectoryConfirmPhrase = (mount: string) => storageDataRoot(mount);

// ── endpoint ──────────────────────────────────────────────────────────────

/**
 * The addresses the picker may offer: ONLY the ones the box itself flagged
 * private.
 *
 * A stock cloud box reports its public address and often a 100.64/10 tailnet
 * one as well, and both are perfectly pickable-looking rows. The installer
 * binds neither, so offering one produces a plan that reads as accepted and a
 * box that quietly dies half-installed.
 */
export const storagePrivateAddresses = (addresses: StorageAddress[]) =>
  (Array.isArray(addresses) ? addresses : []).filter((a) => a?.private === true && String(a?.address ?? '').trim() !== '');

/**
 * `classifyEndpointHost`, for a bare host rather than a URL.
 *
 * ULA is checked on the leading byte rather than by an `fc*`/`fd*` glob, which
 * would also accept a non-ULA address such as fc0::1 — the same choice the
 * server makes, and in the same direction: refusing slightly more than the box
 * would costs one re-pick, the reverse costs a half-installed node.
 */
export const storageAddressClass = (address: string): 'private' | 'loopback' | 'other' => {
  const host = String(address ?? '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '') return 'other';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a! > 255 || host.split('.').some((o) => Number(o) > 255)) return 'other';
    if (a === 127) return 'loopback';
    if (a === 10) return 'private';
    if (a === 192 && b === 168) return 'private';
    if (a === 172 && b! >= 16 && b! <= 31) return 'private';
    return 'other';
  }
  if (host.includes(':')) {
    if (host === '::1') return 'loopback';
    const leading = host.startsWith('::') ? 0 : parseInt(host.split(':')[0]!, 16) >> 8;
    if (leading === 0xfc || leading === 0xfd) return 'private';
    return 'other';
  }
  // A DNS name is not something the box can bind.
  return 'other';
};

/** Why the control plane would refuse this endpoint, or null. */
export const storageEndpointRefusal = (address: string, port: number): string | null => {
  const cls = storageAddressClass(address);
  if (cls === 'loopback') return 'loopback — the installer refuses it for a managed enrollment';
  if (cls !== 'private') return 'not an RFC1918/ULA address — the installer binds no other class';
  if (!Number.isFinite(Number(port)) || Number(port) < STORAGE_MIN_UNPRIVILEGED_PORT) {
    return `port ${port} is privileged — the agent runs unprivileged and cannot bind below ${STORAGE_MIN_UNPRIVILEGED_PORT}`;
  }
  if (Number(port) > 65535) return `port ${port} is out of range`;
  return null;
};

/**
 * The endpoint string a plan carries. Always https: `normalizeStorageEndpoint`
 * allows plain HTTP only on a literal loopback, and a loopback endpoint is
 * refused for a managed enrollment anyway.
 */
export const storageEndpointUrl = (address: string, port: number) => {
  const host = String(address ?? '').trim().replace(/^\[|\]$/g, '');
  return host.includes(':') ? `https://[${host}]:${Number(port)}` : `https://${host}:${Number(port)}`;
};

// ── service kind ──────────────────────────────────────────────────────────

/**
 * Which read-accelerator service the node will run. REQUIRED by the plan, and
 * opaque to the control plane on purpose — this validates the shape of the
 * string and nothing about its meaning, exactly as PlanCommon does.
 */
export const storageServiceKindIssue = (value: string): string | null => {
  const v = String(value ?? '').trim();
  if (v === '') return 'service kind is required';
  if (v.length > 64) return 'service kind must be at most 64 characters';
  if (!SERVICE_KIND_RE.test(v)) return 'service kind must be a lowercase identifier (letters, digits, . _ -)';
  return null;
};

// ── capacity, after enrollment ────────────────────────────────────────────

/**
 * How fresh a node's telemetry has to be for the control plane to validate a
 * raise against it — CAPACITY_TELEMETRY_MAX_AGE_MS. Two heartbeat intervals:
 * generous enough to survive a blip, tight enough that the numbers describe the
 * box as it is now rather than before somebody filled the disk.
 */
export const STORAGE_CAPACITY_TELEMETRY_MAX_AGE_S = 120;

/**
 * The ceiling POST /storage-nodes/:id/capacity will enforce, recomputed from
 * the node's own last heartbeat exactly as `storageNodeRaiseCeiling` does.
 * Null when the telemetry cannot support any ceiling — in which case the input
 * is not offered at all, rather than offered and refused.
 *
 * 'device' is a whole-filesystem mode: the installer formatted and mounted that
 * block device for this node, so the bound is the filesystem's SIZE less the
 * floor the store will not spend. Everything else keeps the 70%-of-available
 * rule, which is exactly what that rule is for.
 */
export const storageNodeRaiseCeiling = (
  metadata: Record<string, any> | null | undefined,
  usedBytes: number,
  heartbeatAgeSeconds: number | null,
): { bytes: number; basis: 'filesystem_size' | 'available_fraction' } | null => {
  if (heartbeatAgeSeconds === null || !Number.isFinite(heartbeatAgeSeconds)) return null;
  if (heartbeatAgeSeconds > STORAGE_CAPACITY_TELEMETRY_MAX_AGE_S) return null;
  const m = metadata ?? {};
  const total = Number(m.filesystem_total_bytes);
  if (String(m.storage_mode ?? '') === 'device' && Number.isFinite(total) && total > 0) {
    const minFree = Number(m.min_free_bytes);
    const floor = Number.isFinite(minFree) && minFree > 0 ? minFree : 0;
    return { bytes: Math.max(0, Math.floor(total - floor)), basis: 'filesystem_size' };
  }
  const available = Number(m.filesystem_available_bytes);
  if (!Number.isFinite(available)) return null;
  return { bytes: Math.floor(0.7 * (available + (Number(usedBytes) || 0))), basis: 'available_fraction' };
};

/**
 * The port the box says it WILL bind, read off `inventory.listen`. An endpoint
 * approved that disagrees with it is a node that installs and then cannot be
 * reached, so this is the number to preselect — falling back to the fleet
 * default only when the box reported nothing.
 */
export const storageListenPort = (listen: unknown, fallback: number): number => {
  const raw = String(listen ?? '').trim();
  // Last colon, so an IPv6 `[fd00::5]:18450` keeps its port rather than its
  // first hextet.
  const port = Number(raw.slice(raw.lastIndexOf(':') + 1));
  return Number.isFinite(port) && port > 0 && port <= 65535 ? Math.trunc(port) : fallback;
};
