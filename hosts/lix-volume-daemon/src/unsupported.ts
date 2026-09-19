import { LixvolError } from "./errors.js";

/**
 * Operations a caller may reasonably attempt that the Lix data model cannot
 * perform. Each one is refused with the verbatim limitation. None of them is
 * silently ignored or silently emulated.
 */
export const UNSUPPORTED: Record<string, string> = {
  append:
    "lix_file.content is whole bytes per row; Lix 0.17.1 has no partial write, append or offset write at the SQL layer",
  truncate:
    "lix_file.content is whole bytes per row; Lix 0.17.1 has no truncate at the SQL layer — rewrite the file with the desired bytes instead",
  range_write:
    "lix_file.content is whole bytes per row; a Content-Range PUT cannot be expressed as a Lix write",
  range_read:
    "a Lix read returns the whole lix_file.content row; serving a byte range would still read the whole object, so the daemon refuses rather than implying a partial read",
  symlink:
    "Lix 0.17.1 has no symlink entry type and @lix-js/storage-filesystem does not import symlinks; POSIX metadata belongs in the ptlixfs sidecar, not in lix_file",
  hardlink:
    "Lix 0.17.1 models a file as one row keyed by a unique path; there is no link count and no way to express two paths sharing one inode",
  chmod:
    "Lix 0.17.1 stores no mode bits; mode/uid/gid live in the ptlixfs sidecar (<repo>/.ptlixfs/meta.json), not in lix_file",
  chown:
    "Lix 0.17.1 stores no ownership; uid/gid live in the ptlixfs sidecar (<repo>/.ptlixfs/meta.json), not in lix_file",
  xattr:
    "Lix 0.17.1 has no extended-attribute storage on lix_file; xattrs live in the ptlixfs sidecar",
  lock:
    "Lix 0.17.1 offers no advisory locking and virtio-fs never negotiates the FUSE lock protocol; flock/fcntl(F_SETLK) are refused rather than silently succeeding",
  fsync_range:
    "Lix commits whole statements; there is no range-scoped flush to acknowledge",
  set_active_branch:
    "changing a volume's active branch is not exposed by this protocol; merge selects its target branch explicitly",
};

export function refuse(operation: keyof typeof UNSUPPORTED | string): never {
  const reason = UNSUPPORTED[operation] ?? "the Lix data model does not provide this operation";
  throw LixvolError.unsupported(String(operation), reason);
}
