package wire2

// O(1) forks, snapshots and time travel.
//
// A fork is a new volume that reads through to its parent as of the fork
// versionstamp; nothing is copied. A snapshot is a named versionstamp. A
// time-travel session is a read-only connection whose reads all see the
// volume as of AtStamp (or a named snapshot): send HelloAt instead of Hello
// (same frame type FHello; extra fields are ignored by older metads).

const (
	OFork      = "fork"      // ReqL{Name2: new volume, AtStamp: optional hex} → RespL{Stamp: fork stamp}
	OSnapshot  = "snapshot"  // Name → RespL{Stamp}: the volume as of now
	OSnapshots = "snapshots" // → RespL{Snaps}
	// OVersions: the history of the entry Name in dir Parent (ReqL) →
	// RespL{Versions}, oldest first; also on a time-travel session (history
	// up to its point). AtTime (unix ns, optional): RespL.Stamp is the
	// read point for that time (stores with a version clock: FDB); with
	// Name "" that is all it returns.
	OVersions = "versions"
	EROFS     = 30 // mutation on a time-travel session, or on a read-only credential
	EACCES    = 13 // an op the session's credential does not cover
)

type HelloAt struct {
	Hello
	AtStamp string `json:"at_stamp,omitempty"` // hex versionstamp: read-only view as of it
	AtSnap  string `json:"at_snap,omitempty"`  // or a snapshot name
}

// Version: one content of a name. Inode is the record as of Stamp, without
// inline bytes; read the content in a time-travel session at At.
type Version struct {
	Stamp string `json:"st"`             // when the name got this content
	At    string `json:"at,omitempty"`   // a read point that sees it; "" = collected by history GC
	Gone  bool   `json:"gone,omitempty"` // the name did not exist from Stamp
	Inode *Inode `json:"in,omitempty"`
}

type Snap struct {
	Name  string `json:"name"`
	Stamp string `json:"stamp"`
}
