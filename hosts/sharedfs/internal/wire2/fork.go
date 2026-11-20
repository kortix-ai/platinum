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
	// OUnsnapshot: Name → RespL{}: the snapshot is gone (ENOENT if it was
	// not there). Its pin goes with it: history GC may then collect what
	// only it held.
	OUnsnapshot = "unsnapshot"
	// ORetain: ReqL{Retain} → RespL{Retained}: one retention pass of the
	// volume (metad/retain.go): an automatic snapshot when the volume
	// changed since its newest one, expiry of the snapshots that fell out
	// of retention, and history GC up to the retention horizon.
	ORetain = "retain"
)

// Snapshot kinds (Snap.Kind, ReqL.SnapKind). A snapshot without a kind
// (made by an older build or by hand) is kept like a tag.
const (
	SnapTag     = "tag"     // named by its owner: kept until removed
	SnapAPI     = "api"     // an explicit commit: never thinned
	SnapRestore = "restore" // the state a restore left: never thinned
	SnapFork    = "fork"    // the point a fork was made at: never thinned
	SnapAuto    = "auto"    // taken by the retention pass: thinned
)

// RetainReq: the rules of one retention pass, the block volumes' rules:
// the newest KeepLast commits stay, so does everything younger than Days
// (one per 10 minutes once older than an hour, except api, restore and
// fork snapshots), and tags stay until removed.
type RetainReq struct {
	KeepLast int     `json:"keep_last"`
	Days     float64 `json:"days"`
	// Auto: take an automatic snapshot first when the volume changed
	// since its newest snapshot.
	Auto bool `json:"auto,omitempty"`
	// GCEveryS: run history GC only if the last one was at least this
	// long ago (seconds; 0 = every pass).
	GCEveryS int64 `json:"gc_every_s,omitempty"`
	// NowNs: the pass's clock (tests; 0 = metad's wall clock).
	NowNs int64 `json:"now_ns,omitempty"`
	Dry   bool  `json:"dry,omitempty"`
}

type RetainResult struct {
	Auto    *Snap    `json:"auto,omitempty"`    // the automatic snapshot taken
	Expired []string `json:"expired,omitempty"` // snapshot names removed
	Kept    int      `json:"kept"`
	// Cutoff: the history GC cutoff of this pass ("" = none: nothing is
	// older than the horizon yet, or GC ran recently).
	Cutoff    string `json:"cutoff,omitempty"`
	GCRan     bool   `json:"gc_ran,omitempty"`
	Scanned   int64  `json:"scanned,omitempty"`
	Deleted   int64  `json:"deleted,omitempty"`
	Collapsed int64  `json:"collapsed,omitempty"`
}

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
	// Ns: metad's wall clock when it was made (unix ns); 0 for snapshots
	// made before snapshots carried it. Kind: Snap*, "" for those too.
	Ns   int64  `json:"ns,omitempty"`
	Kind string `json:"kind,omitempty"`
	// Files, Bytes: the volume's file count and bytes when the snapshot
	// was made (0 for one named at an earlier point)
	Files int64 `json:"files,omitempty"`
	Bytes int64 `json:"bytes,omitempty"`
}
