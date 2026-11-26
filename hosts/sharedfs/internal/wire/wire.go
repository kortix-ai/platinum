// Package wire is the protocol between sfs clients (mounts) and seqd (the
// per-volume sequencer).
//
// Model
//
//   - Truth for a volume = an ordered op log (seqd) + periodic checkpoints.
//     A checkpoint is a Merkle tree of directory objects in the content store.
//   - Every op gets a global per-volume Seq. A path's version (Vid) is the Seq of
//     the entry that last wrote it. Clients send BaseVid = the Vid they last saw
//     for that path (0 = "did not exist for me").
//   - Ops from one (ClientID, Epoch) are sequenced in ClientSeq order.
//   - Clients apply locally first (optimistic), then submit. The stream carries
//     every sequenced entry (including the client's own) to every subscriber.
//
// Transport
//
//	Ops: one TCP connection per client to seqd :7400. Frames both ways:
//	  u32 big-endian total length (of everything after these 4 bytes)
//	  u8  frame type
//	  u32 big-endian json length
//	  json (the struct for that type)
//	  raw payload (the rest): op/entry inline bytes, concatenated in order;
//	    each Op/Entry says how many bytes it owns via InlineLen.
//	Content: HTTP on seqd :7401
//	  PUT  /chunk/<sha256hex>        body = bytes (≤ ChunkSize); idempotent
//	  GET  /chunk/<sha256hex>        → bytes | 404
//	  HEAD /chunk/<sha256hex>        → 200 | 404
//	  POST /chunks/missing           body JSON [sha…] → JSON [sha…] not present
//	  GET  /tree/<sha256hex>         → Tree JSON (trees live in the chunk store)
//	  GET  /v/<vol>/checkpoint       → Checkpoint JSON (latest)
//	  POST /v/<vol>/checkpoint       → force one now; returns Checkpoint
//	  GET  /v/<vol>/checkpoints      → [Checkpoint] (history)
//	  POST /v/<vol>/fork?to=<newvol>[&root=<sha>] → new volume starting at a root
//	  GET  /v/<vol>/stats            → JSON counters
package wire

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

const (
	InlineMax = 64 << 10 // file content ≤ this travels inline in the log
	ChunkSize = 1 << 20  // larger content: fixed 1 MiB chunks, sha256 over raw bytes
	MaxFrame  = 256 << 20

	OpsPort  = 7400
	HTTPPort = 7401
)

// Frame types.
const (
	FHello   byte = 1 // client → seqd: Hello
	FHelloOK byte = 2 // seqd → client: HelloOK
	FSubmit  byte = 3 // client → seqd: Submit (batch of ops)
	FAcks    byte = 4 // seqd → client: Acks
	FEntries byte = 5 // seqd → client: Entries (stream)
	FPing    byte = 6 // client → seqd: Ping (lease renew); seqd answers FPong
	FPong    byte = 7
	FError   byte = 8 // seqd → client: ErrorMsg, then close
	FResync  byte = 9 // seqd → client: subscriber fell behind log start; reload checkpoint
)

// Op kinds.
const (
	KPut     = "put"     // whole-file version: Inline or Chunks. Mode, Mtime, Size.
	KAppend  = "append"  // O_APPEND bytes; seqd assigns Offset in its order
	KDel     = "del"     // unlink a file/symlink
	KMkdir   = "mkdir"   // idempotent
	KRmdir   = "rmdir"   // refused if seqd knows children the client did not see (R10)
	KMv      = "mv"      // rename Path → Path2 (file or whole subtree); replaces Path2
	KSymlink = "symlink" // Path = link, Target = target
	KChmod   = "chmod"   // Mode only
	KLock    = "lock"    // lock class: acquire Path (an X.lock). EEXIST if held/exists
	KPublish = "publish" // lock class: atomically put Path2 (= X) with content, release Path lock
	KUnlock  = "unlock"  // lock class: release Path lock without publishing
)

// Ack statuses.
const (
	SOK       = "ok"
	SConflict = "conflict" // op lost (del/rmdir from stale base): seqd re-asserted the current state
	SEExist   = "eexist"   // lock held or target exists
	SDenied   = "denied"   // bad op / fenced / not holder
)

type Hello struct {
	Volume   string `json:"volume"`
	ClientID string `json:"client_id"` // stable per mount, e.g. "<host>/<mountname>"
	Epoch    string `json:"epoch"`     // random per process start (boot)
	// Subscribe: stream entries with Seq > FromSeq. FromSeq < log start → FResync.
	Subscribe bool   `json:"subscribe"`
	FromSeq   uint64 `json:"from_seq"`
	Create    bool   `json:"create"` // create the volume if missing
}

type HelloOK struct {
	LogStart   uint64     `json:"log_start"` // oldest Seq still in the log (entries > this are served)
	Head       uint64     `json:"head"`      // latest sequenced Seq
	Checkpoint Checkpoint `json:"checkpoint"`
}

type Op struct {
	ClientSeq   uint64   `json:"cs"`
	Kind        string   `json:"k"`
	Path        string   `json:"p"`            // volume-relative, no leading slash, "" = root
	Path2       string   `json:"p2,omitempty"` // mv dst / publish target
	Target      string   `json:"t,omitempty"`  // symlink target
	BaseVid     uint64   `json:"b,omitempty"`
	Mode        uint32   `json:"m,omitempty"`
	Mtime       int64    `json:"mt,omitempty"` // unix nanos
	Size        int64    `json:"sz,omitempty"`
	Chunks      []string `json:"c,omitempty"` // sha256 hex, in order; content = concat
	InlineLen   int      `json:"il,omitempty"`
	Sync        bool     `json:"sy,omitempty"` // client is blocked on this ack (fsync/lock) — seqd flushes the group now
	SubmitNanos int64    `json:"sn,omitempty"` // writer wall clock when the op was captured (bench)
	Inline      []byte   `json:"-"`            // carried in the frame payload
}

type Submit struct {
	Ops []Op `json:"ops"`
}

type Ack struct {
	ClientSeq uint64 `json:"cs"`
	Seq       uint64 `json:"seq"` // 0 if not sequenced
	Vid       uint64 `json:"vid"` // resulting version of Path (Path2 for mv/publish)
	Status    string `json:"st"`
	Detail    string `json:"d,omitempty"`
	// LatestSeq: for KLock grants, the head Seq at grant time. The client must
	// apply the stream up to it before letting the create return, so git reads
	// the current ref under its lock.
	LatestSeq uint64 `json:"ls,omitempty"`
}

type Acks struct {
	Acks []Ack `json:"acks"`
}

// Entry is a sequenced op as every subscriber applies it.
type Entry struct {
	Seq       uint64   `json:"seq"`
	ClientID  string   `json:"cid"`
	Epoch     string   `json:"ep"`
	ClientSeq uint64   `json:"cs"`
	Kind      string   `json:"k"` // as Op, plus KPut for conflict copies / re-asserts
	Path      string   `json:"p"`
	Path2     string   `json:"p2,omitempty"`
	Target    string   `json:"t,omitempty"`
	Mode      uint32   `json:"m,omitempty"`
	Mtime     int64    `json:"mt,omitempty"`
	Size      int64    `json:"sz,omitempty"`
	Offset    int64    `json:"off,omitempty"` // KAppend: where the bytes go
	Chunks    []string `json:"c,omitempty"`
	InlineLen int      `json:"il,omitempty"`
	// Reason marks entries seqd generated itself: "conflict-copy", "reassert", "lock-broken".
	Reason string `json:"r,omitempty"`
	Inline []byte `json:"-"`
	// SubmitNanos: wall clock at the writer when the op was created (for benches).
	SubmitNanos int64 `json:"sn,omitempty"`
}

type Entries struct {
	Entries []Entry `json:"es"`
}

type ErrorMsg struct {
	Error string `json:"error"`
	// Code: a machine-readable reason a client acts on (wire2.CodeVolumeDeleted).
	Code string `json:"code,omitempty"`
}

type Resync struct {
	Checkpoint Checkpoint `json:"checkpoint"`
}

// Tree is one directory in a checkpoint. Stored in the chunk store under
// sha256(json). Names sorted.
type Tree struct {
	Entries []TreeEntry `json:"e"`
}

type TreeEntry struct {
	Name   string   `json:"n"`
	Type   string   `json:"y"` // "f" file, "d" dir, "l" symlink
	Mode   uint32   `json:"m"`
	Size   int64    `json:"s,omitempty"`
	Mtime  int64    `json:"mt,omitempty"`
	Vid    uint64   `json:"v,omitempty"`
	Tree   string   `json:"tr,omitempty"` // dir: sha of its Tree
	Chunks []string `json:"c,omitempty"`  // file content chunks (inline files are stored as one chunk)
	Target string   `json:"t,omitempty"`  // symlink
}

type Checkpoint struct {
	Volume string `json:"volume"`
	Seq    uint64 `json:"seq"`  // covers every entry ≤ Seq
	Root   string `json:"root"` // sha of root Tree ("" = empty volume)
	Files  int64  `json:"files"`
	Bytes  int64  `json:"bytes"`
	At     int64  `json:"at"` // unix nanos
}

// ---- framing ----

var ErrFrameTooBig = errors.New("wire: frame too big")

// WriteFrame writes one frame. payload may be nil.
func WriteFrame(w io.Writer, typ byte, v any, payload ...[]byte) error {
	js, err := json.Marshal(v)
	if err != nil {
		return err
	}
	n := 1 + 4 + len(js)
	for _, p := range payload {
		n += len(p)
	}
	if n > MaxFrame {
		return ErrFrameTooBig
	}
	hdr := make([]byte, 9)
	binary.BigEndian.PutUint32(hdr[0:4], uint32(n))
	hdr[4] = typ
	binary.BigEndian.PutUint32(hdr[5:9], uint32(len(js)))
	bw, ok := w.(*bufio.Writer)
	if !ok {
		buf := make([]byte, 0, 4+n)
		buf = append(buf, hdr...)
		buf = append(buf, js...)
		for _, p := range payload {
			buf = append(buf, p...)
		}
		_, err = w.Write(buf)
		return err
	}
	if _, err = bw.Write(hdr); err != nil {
		return err
	}
	if _, err = bw.Write(js); err != nil {
		return err
	}
	for _, p := range payload {
		if _, err = bw.Write(p); err != nil {
			return err
		}
	}
	return nil
}

// ReadFrame reads one frame: type, json bytes, raw payload.
func ReadFrame(r io.Reader) (byte, []byte, []byte, error) {
	n, err := readFrameLen(r)
	if err != nil {
		return 0, nil, nil, err
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(r, buf); err != nil {
		return 0, nil, nil, err
	}
	return splitFrame(buf)
}

// ReadFrameUnverified is ReadFrame for a peer that has not authenticated
// yet (a server reading a hello): the buffer grows with the bytes that
// arrive instead of being allocated at the length the peer announced, so
// four bytes cannot make the reader hold MaxFrame (256 MiB) per
// connection. A legitimate hello can be large (a client's interest set),
// so the limit itself stays MaxFrame.
func ReadFrameUnverified(r io.Reader) (byte, []byte, []byte, error) {
	n, err := readFrameLen(r)
	if err != nil {
		return 0, nil, nil, err
	}
	var b bytes.Buffer
	b.Grow(min(int(n), 64<<10))
	if m, err := io.CopyN(&b, r, int64(n)); err != nil {
		if err == io.EOF && m < int64(n) {
			err = io.ErrUnexpectedEOF
		}
		return 0, nil, nil, err
	}
	return splitFrame(b.Bytes())
}

func readFrameLen(r io.Reader) (uint32, error) {
	var l [4]byte
	if _, err := io.ReadFull(r, l[:]); err != nil {
		return 0, err
	}
	n := binary.BigEndian.Uint32(l[:])
	if n > MaxFrame || n < 5 {
		return 0, fmt.Errorf("wire: bad frame length %d", n)
	}
	return n, nil
}

func splitFrame(buf []byte) (byte, []byte, []byte, error) {
	jl := binary.BigEndian.Uint32(buf[1:5])
	if int(jl) > len(buf)-5 {
		return 0, nil, nil, fmt.Errorf("wire: bad json length %d", jl)
	}
	return buf[0], buf[5 : 5+jl], buf[5+jl:], nil
}

// WriteSubmit / WriteEntries pack Inline bytes into the payload.
func WriteSubmit(w io.Writer, ops []Op) error {
	pl := make([][]byte, 0, len(ops))
	for i := range ops {
		ops[i].InlineLen = len(ops[i].Inline)
		if len(ops[i].Inline) > 0 {
			pl = append(pl, ops[i].Inline)
		}
	}
	return WriteFrame(w, FSubmit, Submit{Ops: ops}, pl...)
}

func WriteEntries(w io.Writer, es []Entry) error {
	pl := make([][]byte, 0, len(es))
	for i := range es {
		es[i].InlineLen = len(es[i].Inline)
		if len(es[i].Inline) > 0 {
			pl = append(pl, es[i].Inline)
		}
	}
	return WriteFrame(w, FEntries, Entries{Entries: es}, pl...)
}

func DecodeSubmit(js, payload []byte) (Submit, error) {
	var s Submit
	if err := json.Unmarshal(js, &s); err != nil {
		return s, err
	}
	off := 0
	for i := range s.Ops {
		n := s.Ops[i].InlineLen
		if n < 0 || n > len(payload)-off { // never off+n: it can wrap
			return s, fmt.Errorf("wire: inline overrun")
		}
		if n > 0 {
			s.Ops[i].Inline = payload[off : off+n]
		}
		off += n
	}
	return s, nil
}

func DecodeEntries(js, payload []byte) (Entries, error) {
	var s Entries
	if err := json.Unmarshal(js, &s); err != nil {
		return s, err
	}
	off := 0
	for i := range s.Entries {
		n := s.Entries[i].InlineLen
		if n < 0 || n > len(payload)-off { // never off+n: it can wrap
			return s, fmt.Errorf("wire: inline overrun")
		}
		if n > 0 {
			s.Entries[i].Inline = payload[off : off+n]
		}
		off += n
	}
	return s, nil
}
