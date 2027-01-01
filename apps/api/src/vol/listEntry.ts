// The public shape of a files-API entry, from the host gateway's JSON.

/** The base entry every list, stat and diff row carries. */
export const entryOut = (e: any) => ({ path: e.path, type: e.type, size: Number(e.size ?? 0), mtime: Number(e.mtime ?? 0) });

/**
 * A listing entry: the base shape plus, from hosts whose gateway sends them,
 * the permission bits, owner and symlink target, so a mount (clients/ptfs)
 * shows a tree without a stat per file. Absent on older hosts.
 */
export const listEntryOut = (e: any) => ({
  ...entryOut(e),
  ...(e.nlink !== undefined ? { nlink: Number(e.nlink) } : {}),
  ...(e.mode !== undefined ? { mode: Number(e.mode), uid: Number(e.uid ?? 0), gid: Number(e.gid ?? 0) } : {}),
  ...(typeof e.symlinkTarget === 'string' ? { symlink_target: e.symlinkTarget } : {}),
});
