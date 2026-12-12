package wire2

// POSIX additions: special files, extended attributes.

const (
	// OMknod: Parent, Name, Mode (S_IFIFO or S_IFSOCK | permission bits),
	// NewIno → Inode with Type "p" (fifo) or "s" (socket).
	OMknod = "mknod"

	// Extended attributes, user.* only (others: ENOTSUP at the client).
	// Stored as ("x", ino, name) rows; a change logs EvAttr with the inode
	// (its ctime moves) so other mounts drop their xattr cache.
	OSetxattr    = "setxattr"    // Ino, Name, Data, Flags (1 = XATTR_CREATE, 2 = XATTR_REPLACE)
	OGetxattrs   = "getxattrs"   // Ino → RespL.Xattrs (all of them: names and values)
	ORemovexattr = "removexattr" // Ino, Name

	XattrCreate  = 1
	XattrReplace = 2
	XattrNameMax = 255
	XattrSizeMax = 64 << 10 // per value, as Linux XATTR_SIZE_MAX
	XattrListMax = 64 << 10 // all names + values of one inode

	ENODATA = 61
	E2BIG   = 7
	ERANGE  = 34
	ENOTSUP = 95
)

type Xattr struct {
	Name  string `json:"n"`
	Value []byte `json:"v"`
}
