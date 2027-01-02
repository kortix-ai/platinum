package wire2

// Land (merge a fork back into its parent) and byte-range / whole-file locks.
// Fields ride in ReqL/RespL (lease.go).

const (
	OLand = "land" // on a connection to the PARENT: ReqL{Name2: child, LandMode, OnConflict} → RespL{Conflicts, Land}

	LandCheck = "check"
	LandApply = "apply"
	// LandBy: Event.By of a land's events. Its creates name inodes that
	// may carry xattrs from the fork (every other create is a new inode).
	LandBy = "metad-land"

	ConflictFail       = "fail"
	ConflictChildWins  = "child-wins"
	ConflictParentWins = "parent-wins"

	OLock   = "lock"   // ReqL{Ino, LockKind, LockType, LockStart, LockLen, LockOwner, LockWait, LockWaitMs, LockTest}
	OUnlock = "unlock" // ReqL{Ino, LockKind, LockStart, LockLen, LockOwner}; LockLen 0 = to EOF
	// OLockEnd: ReqL{Ino, LockKind, LockOwner, LockOf, LockDl, LockDrop, LockKeep}. The OLock
	// with id LockOf is over: RespL.Lock is an entry it left (none: it was
	// not granted, or what it left is released since), and no copy of it
	// still on its way is granted after this answer. With LockDrop its
	// entries go too, but for LockKeep (RespL.LockShort). EINVAL: nothing done, metad cannot say (it predates
	// this, or did when it wrote the owner's entries on the file).
	OLockEnd = "lockend"

	LockFlock = "flock" // whole file; independent of posix/ofd (as on Linux)
	LockPosix = "posix" // fcntl F_SETLK; owner = process
	LockOFD   = "ofd"   // F_OFD_SETLK; owner = open file description (same lock space as posix)

	LockRead  = "r"
	LockWrite = "w"

	EAGAIN = 11 // non-blocking lock conflict (EWOULDBLOCK)
)

type Conflict struct {
	Kind   string `json:"kind"` // dentry | inode | parent | dir-delete | xattr (Ino, Name = the key)
	Parent uint64 `json:"p,omitempty"`
	Name   string `json:"n,omitempty"`
	Ino    uint64 `json:"ino,omitempty"`
	Detail string `json:"d,omitempty"`
}

type LandResult struct {
	ChildChanges  int    `json:"child_changes"`
	ParentChanges int    `json:"parent_changes"`
	XattrChanges  int    `json:"xattr_changes"` // inodes whose xattrs would change (or did)
	Applied       int    `json:"applied"`
	Skipped       int    `json:"skipped"` // parent-wins conflicts / no-op
	Txns          int    `json:"txns"`
	Stamp         string `json:"stamp,omitempty"` // last txn
	// Atomic: every change a reader of the parent can reach became visible
	// in one transaction (the flip); false: the flip was too large for one
	// and readers could see it part by part
	Atomic bool `json:"atomic,omitempty"`
}

type LockInfo struct {
	Kind  string `json:"k"`
	Type  string `json:"t"`
	Start int64  `json:"s"`
	Len   int64  `json:"l"` // 0 = to EOF
	Cid   string `json:"cid"`
	Ep    string `json:"ep"`
	Owner uint64 `json:"o"`
	Exp   int64  `json:"exp"`
}
