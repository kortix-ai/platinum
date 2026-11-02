// Package volseq is a node replica's side of a volume's sequencer stream
// (docs/internal/volume-node-share-plan.md, P3; the control plane's side is
// apps/api/src/vol/seqStream.ts and seqPump.ts).
//
// A node replica serves one volume to every sandbox on its host through
// nodefs. P2 brings its changes to the volume's other replicas through its
// next commit, about a second later. The stream hands them over as they
// happen instead:
//
//   - Producer. nodefs tells it each path a guest changed (nodefs.Observer).
//     Once the path settles (no writer holds the file open) it reads the
//     path from the replica's host filesystem and queues one op: a file of
//     at most 64 KiB put with its bytes, a file removed, an empty folder
//     made or removed. Each op is a version of its own (a fresh ULID), names
//     the version it replaced (Versions), and is keyed by (replica, epoch,
//     boot, clientSeq) so the control plane takes it once however often it
//     is sent. Ops stay queued until the control plane acknowledges them.
//     Anything else (a big file, a link, a moved tree, a SQLite database)
//     is left to the commit, as before.
//   - Applier. The control plane pushes the volume's ordered stream. The
//     applier applies each entry in seq order, natively, into the replica's
//     host filesystem, only over exactly the version it was based on (a
//     path someone here changed meanwhile is left to the merge), through a
//     temp file and a guarded rename, the copy recorded with vold first so
//     the replica's next commit never sends it back as its own. A durable
//     cursor makes a push delivered twice, or after a restart, a no-op; a
//     push that starts past the cursor (a missed one) is a gap, filled from
//     the log.
//
// The commit and the merge stay the authority: every change the stream
// carries is committed and merged as before, and the replica's sync brings
// head's version in the end.
package volseq

import (
	"crypto/rand"
	"encoding/binary"
	"sync"
	"time"
)

// InlineMax is the largest file the stream hands over (its bytes go inline).
const InlineMax = 64 << 10

// Op is one change a replica hands over (POST /v1/vol-seq/pull's answer).
type Op struct {
	ClientSeq   int64  `json:"clientSeq"`
	Path        string `json:"path"`
	Op          string `json:"op"` // put | del | mkdir | rmdir
	Vid         string `json:"vid,omitempty"`
	BaseVid     string `json:"baseVid"`
	BaseUnknown bool   `json:"baseUnknown,omitempty"`
	Size        int64  `json:"size"`
	Mode        uint32 `json:"mode,omitempty"`
	UID         uint32 `json:"uid,omitempty"`
	GID         uint32 `json:"gid,omitempty"`
	MtimeNs     int64  `json:"mtimeNs,string,omitempty"`
	Holes       bool   `json:"holes,omitempty"`
	Data        []byte `json:"data,omitempty"`

	made time.Time // when the producer read it (lag reporting)
}

// Batch is one replica's queued ops.
type Batch struct {
	ReplicaID string `json:"replicaId"`
	Epoch     int    `json:"epoch"`
	Boot      string `json:"boot"`
	Ops       []Op   `json:"ops"`
}

// Ack is what the control plane decided for a replica's ops up to UpTo
// (every op at or below it is in the log, or the epoch is Fenced).
type Ack struct {
	ReplicaID string `json:"replicaId"`
	Epoch     int    `json:"epoch"`
	Boot      string `json:"boot"`
	UpTo      int64  `json:"upTo"`
	Fenced    bool   `json:"fenced,omitempty"`
}

// Streaming names a replica of this host whose volume streams now.
type Streaming struct {
	ReplicaID string `json:"replicaId"`
	VolumeID  string `json:"volumeId"`
	Epoch     int    `json:"epoch"`
}

// PullReq is the control plane's long poll: what it decided for the ops it
// took last time, which replicas stream, and how long to wait for ops.
type PullReq struct {
	WaitMs   int         `json:"waitMs"`
	Acks     []Ack       `json:"acks,omitempty"`
	Replicas []Streaming `json:"replicas"`
}

// PullResp is every streaming replica's ops not yet acknowledged, and each
// replica's applied cursor.
type PullResp struct {
	Batches []Batch          `json:"batches"`
	Cursors map[string]int64 `json:"cursors,omitempty"`
}

// Entry is one entry of the volume's change log, as the control plane
// serves it (a drive log entry; vol_drivelog.go volLogEntry's fields).
type Entry struct {
	Seq       int64  `json:"seq"`
	Path      string `json:"path"`
	Op        string `json:"op"`
	Vid       string `json:"vid"`
	BaseVid   string `json:"baseVid"`
	Size      int64  `json:"size"`
	MountID   string `json:"mountId"`
	At        int64  `json:"at,omitempty"`
	StreamVid string `json:"streamVid,omitempty"`
	SrcPath   string `json:"srcPath,omitempty"`
	Inline    bool   `json:"inline,omitempty"`
	Mode      uint32 `json:"mode,omitempty"`
	UID       uint32 `json:"uid,omitempty"`
	GID       uint32 `json:"gid,omitempty"`
	MtimeNs   int64  `json:"mtimeNs,string,omitempty"`
	Holes     bool   `json:"holes,omitempty"`
	Data      []byte `json:"data,omitempty"`
	Commit    struct {
		CommitID string `json:"commitId"`
	} `json:"commit"`
}

// stream reports an entry the applier applies from the entry alone: a put
// with its bytes, a mkdir with its metadata, a removal. A stream row always
// is one; a commit's row is one when it is inline.
func (e *Entry) stream() bool {
	switch e.Op {
	case "put":
		return e.Inline && int64(len(e.Data)) == e.Size && e.Size <= InlineMax
	case "mkdir":
		return e.Inline
	case "del", "rmdir":
		return e.SrcPath == ""
	}
	return false
}

// PushReq is the ordered stream for one replica: its stream entries after
// Prev (what the control plane's previous push to it covered) up to Last.
// Entries not sent (this replica's own, contested ones, the commits' rows)
// are not the stream's to apply here.
type PushReq struct {
	ReplicaID string  `json:"replicaId"`
	Epoch     int     `json:"epoch"`
	Prev      int64   `json:"prev"`
	Last      int64   `json:"last"`
	Entries   []Entry `json:"entries"`
}

// PushResp is how a push went. Gap: Prev was past the cursor; the entries
// in between were read from the log first (or Cursor stayed where it was,
// when that read failed).
type PushResp struct {
	Cursor  int64 `json:"cursor"`
	Applied int   `json:"applied"`
	There   int   `json:"there"`
	Kept    int   `json:"kept"`
	Gap     bool  `json:"gap,omitempty"`
	LagMs   int64 `json:"lagMs,omitempty"`
	// StagesMs: where the push's time went, by stage (Stages).
	StagesMs map[string]float64 `json:"stagesMs,omitempty"`
}

// ---- ULIDs ----

var (
	ulidMu   sync.Mutex
	ulidLast [16]byte
)

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// NewVid is a fresh version id: a ULID, monotonic within the process, so a
// later op of this host never sorts before an earlier one (the log's
// hold-back compares versions by their time).
func NewVid() string {
	ulidMu.Lock()
	defer ulidMu.Unlock()
	var u [16]byte
	ms := uint64(time.Now().UnixMilli())
	binary.BigEndian.PutUint16(u[0:2], uint16(ms>>32))
	binary.BigEndian.PutUint32(u[2:6], uint32(ms))
	if string(u[:6]) == string(ulidLast[:6]) {
		u = ulidLast
		for i := 15; i >= 6; i-- { // the same millisecond: the last one plus one
			u[i]++
			if u[i] != 0 {
				break
			}
		}
	} else {
		_, _ = rand.Read(u[6:])
	}
	ulidLast = u
	return ulidString(u)
}

func ulidString(u [16]byte) string {
	var out [26]byte
	// 128 bits as 26 base-32 digits, most significant first (the top digit
	// holds 3 bits).
	hi := binary.BigEndian.Uint64(u[0:8])
	lo := binary.BigEndian.Uint64(u[8:16])
	for i := 25; i >= 0; i-- {
		out[i] = crockford[lo&31]
		lo = lo>>5 | hi<<59
		hi >>= 5
	}
	return string(out[:])
}

// NewBoot is a producer instance id: ops a restarted agent makes under the
// same epoch get keys of their own.
func NewBoot() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	out := make([]byte, 0, 16)
	for _, c := range b {
		out = append(out, crockford[c>>4], crockford[c&15])
	}
	return string(out)
}
