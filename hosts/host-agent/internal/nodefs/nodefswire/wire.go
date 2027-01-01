// Package nodefswire is the framing of a node share channel: FUSE messages
// carried over a byte stream between invm-agent's relay in the guest and
// host-agent's nodefs server (docs/internal/volume-node-share.md).
//
// Cloud Hypervisor's hybrid vsock is stream-only (the host end is a unix
// stream socket, <jail>/vsock.sock_<port>), so each FUSE message travels in a
// length-prefixed, versioned frame. The frame also carries what makes the
// channel survive a lost connection with every request applied exactly
// once: requests and replies are numbered per session (Seq), each side
// acknowledges what it has received (Ack), and keeps what the other side has
// not acknowledged. After a reconnect (HELLO naming the session and its
// token), both sides resend only what the other has not received.
//
// This file is shared byte for byte between hosts/invm-agent/internal/nodefswire
// and hosts/host-agent/internal/nodefs/nodefswire (separate Go modules);
// host-agent's TestGuestRelayCopyIsCurrent fails when they drift. It imports
// the standard library only.
package nodefswire

import (
	"bytes"
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"time"
)

// Version is the frame format. A peer that sees another version closes the
// channel (a HELLO of another version is answered with RejectVersion).
const Version = 1

// HeaderLen is the size of a frame header:
//
//	u32 payload length | u8 version | u8 type | u16 flags (0) | u64 seq | u64 ack
const HeaderLen = 24

// MaxPayload bounds a frame's payload. The largest FUSE message either way
// is a WRITE request or a READ reply: a header plus max_write (128 KiB, or
// BigIO on a session whose relay offers FeatureBigIO). A peer from before
// FeatureBigIO accepts 256 KiB; it is never sent more, since only a session
// both ends opened with FeatureBigIO carries bigger messages.
const MaxPayload = BigIO + 64<<10

// Frame types.
const (
	// Hello opens or resumes a session (relay to server). Seq and Ack are 0.
	Hello uint8 = 1
	// Welcome accepts a Hello (server to relay); Ack is the last request Seq
	// the server holds.
	Welcome uint8 = 2
	// Reject refuses a Hello (server to relay) with a RejectCode. Final.
	Reject uint8 = 3
	// Request carries one FUSE request (relay to server), Seq >= 1.
	Request uint8 = 4
	// Reply carries one FUSE reply (Seq >= 1) or notification (Seq 0, not
	// retransmitted: notifications only speed up cache expiry).
	Reply uint8 = 5
	// Ack carries only an acknowledgement (either way).
	Ack uint8 = 6
	// Bye ends the session on purpose (relay to server: unmounting).
	Bye uint8 = 7
	// End says the server ended the session (server to relay). Final.
	End uint8 = 8
	// Note carries a directory lease message (FeatureDirLease, NoteMsg),
	// either way. Seq 0, never kept or resent: a lost connection ends every
	// lease the relay holds.
	Note uint8 = 9
)

// RejectCode says why a Hello was refused or a session ended.
type RejectCode uint32

const (
	RejectUnauthorized   RejectCode = 1 // the peer may not use that attachment
	RejectUnknownSession RejectCode = 2 // nothing to resume: the server lost it
	RejectVersion        RejectCode = 3
	RejectMalformed      RejectCode = 4
	RejectClosed         RejectCode = 5 // the session was closed by the server
)

func (c RejectCode) String() string {
	switch c {
	case RejectUnauthorized:
		return "unauthorized"
	case RejectUnknownSession:
		return "unknown session"
	case RejectVersion:
		return "version mismatch"
	case RejectMalformed:
		return "malformed"
	case RejectClosed:
		return "closed"
	}
	return fmt.Sprintf("code %d", uint32(c))
}

// ErrMalformed is a frame no correct peer sends. The receiver closes the
// channel (the server also ends the session).
var ErrMalformed = errors.New("nodefswire: malformed frame")

// Header is a decoded frame header.
type Header struct {
	Len  uint32
	Type uint8
	Seq  uint64
	Ack  uint64
}

// PutHeader encodes h into b[:HeaderLen].
func PutHeader(b []byte, h Header) {
	binary.LittleEndian.PutUint32(b[0:], h.Len)
	b[4] = Version
	b[5] = h.Type
	b[6], b[7] = 0, 0
	binary.LittleEndian.PutUint64(b[8:], h.Seq)
	binary.LittleEndian.PutUint64(b[16:], h.Ack)
}

// ParseHeader decodes and checks a frame header.
func ParseHeader(b []byte) (Header, error) {
	if len(b) < HeaderLen {
		return Header{}, ErrMalformed
	}
	h := Header{
		Len:  binary.LittleEndian.Uint32(b[0:]),
		Type: b[5],
		Seq:  binary.LittleEndian.Uint64(b[8:]),
		Ack:  binary.LittleEndian.Uint64(b[16:]),
	}
	if b[4] != Version || b[6] != 0 || b[7] != 0 || h.Len > MaxPayload || h.Type < Hello || h.Type > Note {
		return Header{}, ErrMalformed
	}
	return h, nil
}

// ReadFrame reads one frame. The payload is read into buf, which must hold
// MaxPayload bytes, and returned as a slice of it.
func ReadFrame(r io.Reader, buf []byte) (Header, []byte, error) {
	var hb [HeaderLen]byte
	if _, err := io.ReadFull(r, hb[:]); err != nil {
		return Header{}, nil, err
	}
	h, err := ParseHeader(hb[:])
	if err != nil {
		return Header{}, nil, err
	}
	p := buf[:h.Len]
	if _, err := io.ReadFull(r, p); err != nil {
		if err == io.EOF {
			err = io.ErrUnexpectedEOF
		}
		return Header{}, nil, err
	}
	return h, p, nil
}

// AppendFrame appends one encoded frame to dst.
func AppendFrame(dst []byte, typ uint8, seq, ack uint64, payload []byte) []byte {
	var hb [HeaderLen]byte
	PutHeader(hb[:], Header{Len: uint32(len(payload)), Type: typ, Seq: seq, Ack: ack})
	dst = append(dst, hb[:]...)
	return append(dst, payload...)
}

// Token is a session's resume secret, issued by the server in Welcome.
type Token [16]byte

// Equal compares in constant time.
func (t Token) Equal(o Token) bool { return subtle.ConstantTimeCompare(t[:], o[:]) == 1 }

// HelloMsg opens a session (Session 0) or resumes one.
type HelloMsg struct {
	Session uint64 // 0: a new session
	Token   Token  // the session's token when resuming
	// Recv is the last reply Seq the relay has received (resume only): the
	// server resends what follows.
	Recv uint64
	// Attachment names what to serve, as the caller's authorizer knows it.
	Attachment string
	// Features are what this relay does beyond version 1 (Feature*). A
	// server that does not know a bit ignores it; an older relay sends 0.
	Features uint32
}

// FeatureOrderedAttrInval: the relay hands the kernel a notification that
// only invalidates an inode's attributes (FUSE_NOTIFY_INVAL_INODE with a
// negative offset) before any reply that came after it on the wire. Such a
// notification cannot block in the kernel (it takes no page or inode lock),
// so the relay writes it in line; every other notification it still writes
// from its own goroutine. The server relies on it to let the guest cache file
// attributes briefly: it invalidates them ahead of every OPEN reply.
const FeatureOrderedAttrInval uint32 = 1

// FeatureOrderedStore: the relay hands the kernel a FUSE_NOTIFY_STORE in
// line too, after the notifications before it and before any reply that
// came after it on the wire. The server uses it to put a small file's bytes
// in the guest's page cache ahead of the OPEN reply, which saves the READ
// that would follow. Writing a store takes the file's page locks, which a
// READ or WRITE in flight holds until its reply comes; the server sends one
// only for a file the guest has no handle open on, so no such request can
// be waiting behind it.
const FeatureOrderedStore uint32 = 2

// FeatureDirLease: the relay takes directory leases (NoteMsg). While it
// holds the lease on a directory, nothing but this guest changes the
// directory's names or attributes, or the attributes of the files in it:
// the server recalls the lease first, and the recall waits for the relay's
// NoteRevoked (or for the lease to run out, LeaseTerm after the relay last
// asked for it). So the relay answers, without asking the server, a
// GETATTR of the directory (with the attributes the server pushed last,
// NoteGrant and NoteAttr) and a LOOKUP of a name the directory does not
// have (ENOENT): it knows every name, because a lease is granted only on a
// directory that is empty (a MKDIR's), and it follows every request that
// changes them. It lets the guest cache the entries and attributes of the
// files in the directory until the lease would run out, and drops those
// attributes when the lease ends early.
const FeatureDirLease uint32 = 4

// FeatureLeaseNames: a NoteGrant may lease a directory that already has
// names, which it lists (NoteMsg.Names), and may answer the request whose
// unique is its Ref, whatever its opcode. Without it a lease rides a MKDIR
// reply only, on an empty directory.
const FeatureLeaseNames uint32 = 8

// FeatureFlushBehind: while the relay holds the lease on a file's
// directory, it may answer the file's FLUSH itself and send the FLUSH on
// marked (FlushBehindMark in fuse_flush_in.unused). The server then holds
// every later fsync, change of names or attributes, and RELEASE of that
// file, of the session until that FLUSH is done, and a recall of the
// lease waits for it too, so the close is in order with what the guest
// does next and with every other client. The relay answers a NoteRevoke,
// or gives up a lease in a NoteRenew, only once every FLUSH it answered
// from that lease is sent, and puts its last request Seq in Node.
const FeatureFlushBehind uint32 = 16

// FlushBehindMark is fuse_flush_in.unused of a FLUSH the relay answered
// itself (FeatureFlushBehind).
const FlushBehindMark uint32 = 0x70746662

// LeaseTerm is how long a lease lasts on the relay's clock from the moment
// it sent the request it rests on: the MKDIR a NoteGrant answers, or the
// NoteRenew a NoteRenewed answers. The server counts it from when it
// received that request, which is later, so the server's end of a lease is
// never before the relay's.
const LeaseTerm = time.Second

// Lease message kinds (NoteMsg.Kind).
const (
	// NoteGrant (server to relay, ahead of the MKDIR reply it rides on): the
	// new directory Node is leased as Lease; Ref is the MKDIR's unique; Attr
	// its attributes.
	NoteGrant uint32 = 1
	// NoteAttr (server to relay, ahead of the reply of the request that
	// changed them): the leased directory's attributes are now Attr.
	NoteAttr uint32 = 2
	// NoteRevoke (server to relay): stop using Lease; answer NoteRevoked
	// with the same Ref once nothing the guest kernel holds rests on it.
	NoteRevoke uint32 = 3
	// NoteRenewed (server to relay): every lease the relay holds that the
	// server has not revoked before this note lasts LeaseTerm from when the
	// relay sent NoteRenew Ref.
	NoteRenewed uint32 = 4
	// NoteRevoked (relay to server): the answer to NoteRevoke Ref.
	NoteRevoked uint32 = 5
	// NoteRenew (relay to server): renew my leases (answered NoteRenewed
	// Ref); IDs are leases I gave up by myself since the last one.
	NoteRenew uint32 = 6
)

// AttrLen is the size of struct fuse_attr.
const AttrLen = 88

// MaxNoteIDs bounds the IDs of one NoteMsg.
const MaxNoteIDs = 4096

// NoteMsg is the payload of a Note frame.
type NoteMsg struct {
	Kind  uint32
	Lease uint64
	Node  uint64
	Ref   uint64
	Attr  []byte   // NoteGrant, NoteAttr: AttrLen bytes
	IDs   []uint64 // NoteRenew
	Names []string // NoteGrant (FeatureLeaseNames): the directory's names
}

// MaxNoteNames bounds the names of one NoteGrant; MaxNoteNameBytes their
// size.
const (
	MaxNoteNames     = 4096
	MaxNoteNameBytes = 128 << 10
)

// Encode returns the payload of a Note frame:
//
//	u32 kind | u32 names len | u64 lease | u64 node | u64 ref | u32 attr len | u32 ids | attr | ids | names
//
// names is each name followed by a NUL byte (FeatureLeaseNames only; a
// peer without it sees a malformed note and ignores it).
func (m NoteMsg) Encode() []byte {
	nb := 0
	for _, n := range m.Names {
		nb += len(n) + 1
	}
	b := make([]byte, 0, 40+len(m.Attr)+8*len(m.IDs)+nb)
	b = binary.LittleEndian.AppendUint32(b, m.Kind)
	b = binary.LittleEndian.AppendUint32(b, uint32(nb))
	b = binary.LittleEndian.AppendUint64(b, m.Lease)
	b = binary.LittleEndian.AppendUint64(b, m.Node)
	b = binary.LittleEndian.AppendUint64(b, m.Ref)
	b = binary.LittleEndian.AppendUint32(b, uint32(len(m.Attr)))
	b = binary.LittleEndian.AppendUint32(b, uint32(len(m.IDs)))
	b = append(b, m.Attr...)
	for _, id := range m.IDs {
		b = binary.LittleEndian.AppendUint64(b, id)
	}
	for _, n := range m.Names {
		b = append(b, n...)
		b = append(b, 0)
	}
	return b
}

// DecodeNote parses a Note payload.
func DecodeNote(p []byte) (NoteMsg, error) {
	if len(p) < 40 {
		return NoteMsg{}, ErrMalformed
	}
	var m NoteMsg
	m.Kind = binary.LittleEndian.Uint32(p)
	m.Lease = binary.LittleEndian.Uint64(p[8:])
	m.Node = binary.LittleEndian.Uint64(p[16:])
	m.Ref = binary.LittleEndian.Uint64(p[24:])
	nb := int(binary.LittleEndian.Uint32(p[4:]))
	na := int(binary.LittleEndian.Uint32(p[32:]))
	ni := int(binary.LittleEndian.Uint32(p[36:]))
	if (na != 0 && na != AttrLen) || ni > MaxNoteIDs || nb > MaxNoteNameBytes || len(p) != 40+na+8*ni+nb {
		return NoteMsg{}, ErrMalformed
	}
	if nb > 0 {
		names := p[40+na+8*ni:]
		if names[len(names)-1] != 0 {
			return NoteMsg{}, ErrMalformed
		}
		for len(names) > 0 {
			i := bytes.IndexByte(names, 0)
			if i <= 0 || i > 255 || len(m.Names) >= MaxNoteNames {
				return NoteMsg{}, ErrMalformed
			}
			m.Names = append(m.Names, string(names[:i]))
			names = names[i+1:]
		}
	}
	if na > 0 {
		m.Attr = append([]byte(nil), p[40:40+na]...)
	}
	for i := 0; i < ni; i++ {
		m.IDs = append(m.IDs, binary.LittleEndian.Uint64(p[40+na+8*i:]))
	}
	return m, nil
}

// FeatureBigIO: the relay mounted with max_read=BigIO and reads the kernel
// with buffers that hold a BigIO WRITE, so the server may answer INIT with
// max_write=BigIO: one round trip per MiB of a sequential read or write
// instead of eight. A server without big buffers keeps 128 KiB.
const FeatureBigIO uint32 = 32

// BigIO is the transfer size of a FeatureBigIO session.
const BigIO = 1 << 20

// FeatureWriteBehind: the relay may answer a small WRITE itself and send it
// on joined to the ones that follow it in the file, if the server says so
// (WelcomeMsg.WriteBehind). Such a WRITE is an ordinary request to the
// server, whose unique has WriteBehindUnique set (the kernel's never has).
const FeatureWriteBehind uint32 = 64

// WriteBehindUnique marks the unique of a WRITE the relay made itself.
const WriteBehindUnique uint64 = 1 << 63

// MaxAttachment bounds an attachment id.
const MaxAttachment = 1024

// Encode returns the payload of a Hello frame.
func (m HelloMsg) Encode() []byte {
	b := make([]byte, 0, 2+2+4+8+16+8+2+len(m.Attachment))
	b = binary.LittleEndian.AppendUint16(b, Version)
	b = binary.LittleEndian.AppendUint16(b, 0)
	b = binary.LittleEndian.AppendUint32(b, m.Features)
	b = binary.LittleEndian.AppendUint64(b, m.Session)
	b = append(b, m.Token[:]...)
	b = binary.LittleEndian.AppendUint64(b, m.Recv)
	b = binary.LittleEndian.AppendUint16(b, uint16(len(m.Attachment)))
	return append(b, m.Attachment...)
}

// ErrVersion is a Hello of another protocol version.
var ErrVersion = errors.New("nodefswire: protocol version mismatch")

// DecodeHello parses a Hello payload.
func DecodeHello(p []byte) (HelloMsg, error) {
	const fixed = 2 + 2 + 4 + 8 + 16 + 8 + 2
	if len(p) < 2 {
		return HelloMsg{}, ErrMalformed
	}
	if binary.LittleEndian.Uint16(p) != Version {
		return HelloMsg{}, ErrVersion
	}
	if len(p) < fixed {
		return HelloMsg{}, ErrMalformed
	}
	var m HelloMsg
	m.Features = binary.LittleEndian.Uint32(p[4:])
	m.Session = binary.LittleEndian.Uint64(p[8:])
	copy(m.Token[:], p[16:32])
	m.Recv = binary.LittleEndian.Uint64(p[32:])
	n := int(binary.LittleEndian.Uint16(p[40:]))
	if n > MaxAttachment || len(p) != fixed+n {
		return HelloMsg{}, ErrMalformed
	}
	m.Attachment = string(p[fixed:])
	return m, nil
}

// WelcomeMsg accepts a Hello.
type WelcomeMsg struct {
	Session uint64
	Token   Token
	Epoch   uint64 // 1 for a new session, +1 per resume
	// Resumed is set when the session existed (its nodes and handles are
	// the ones the guest kernel knows).
	Resumed bool
	// FlushBehind: the server takes FLUSHes marked FlushBehindMark
	// (FeatureFlushBehind). An older server leaves the bit clear.
	FlushBehind bool
	// WriteBehind: the relay may answer small WRITEs itself
	// (FeatureWriteBehind). An older server leaves the bit clear.
	WriteBehind bool
}

// Encode returns the payload of a Welcome frame.
func (m WelcomeMsg) Encode() []byte {
	b := make([]byte, 0, 8+16+8+4)
	b = binary.LittleEndian.AppendUint64(b, m.Session)
	b = append(b, m.Token[:]...)
	b = binary.LittleEndian.AppendUint64(b, m.Epoch)
	var fl uint32
	if m.Resumed {
		fl |= 1
	}
	if m.FlushBehind {
		fl |= 2
	}
	if m.WriteBehind {
		fl |= 4
	}
	return binary.LittleEndian.AppendUint32(b, fl)
}

// DecodeWelcome parses a Welcome payload.
func DecodeWelcome(p []byte) (WelcomeMsg, error) {
	if len(p) != 8+16+8+4 {
		return WelcomeMsg{}, ErrMalformed
	}
	var m WelcomeMsg
	m.Session = binary.LittleEndian.Uint64(p)
	copy(m.Token[:], p[8:24])
	m.Epoch = binary.LittleEndian.Uint64(p[24:])
	m.Resumed = binary.LittleEndian.Uint32(p[32:])&1 != 0
	m.FlushBehind = binary.LittleEndian.Uint32(p[32:])&2 != 0
	m.WriteBehind = binary.LittleEndian.Uint32(p[32:])&4 != 0
	return m, nil
}

// EncodeReject returns the payload of a Reject or End frame.
func EncodeReject(code RejectCode, msg string) []byte {
	if len(msg) > 512 {
		msg = msg[:512]
	}
	b := binary.LittleEndian.AppendUint32(nil, uint32(code))
	return append(b, msg...)
}

// DecodeReject parses a Reject or End payload.
func DecodeReject(p []byte) (RejectCode, string) {
	if len(p) < 4 {
		return RejectMalformed, ""
	}
	return RejectCode(binary.LittleEndian.Uint32(p)), string(p[4:])
}

// FUSE message layout the two ends look at. Neither end interprets FUSE
// beyond these fields.
const (
	FuseInHeaderLen  = 40 // len u32, opcode u32, unique u64, nodeid u64, uid, gid, pid, padding
	FuseOutHeaderLen = 16 // len u32, error i32, unique u64
)

// FUSE opcodes that have no reply, or that one end treats specially.
const (
	OpForget      = 2
	OpFlush       = 25
	OpGetxattr    = 22
	OpInit        = 26
	OpIoctl       = 39
	OpInterrupt   = 36
	OpNotifyReply = 41
	OpBatchForget = 42
)

// NotifyInvalInode is the FUSE_NOTIFY_INVAL_INODE code, carried in the
// error field of a notification (unique 0); its body is fuse_notify_inval_inode_out
// (ino u64, off i64, len i64).
const NotifyInvalInode = 2

// NotifyStore is the FUSE_NOTIFY_STORE code; its body is
// fuse_notify_store_out (nodeid u64, offset u64, size u32, padding u32)
// and the bytes.
const NotifyStore = 4

// IsStore reports whether notification p is a FUSE_NOTIFY_STORE.
func IsStore(p []byte) bool {
	return len(p) >= FuseOutHeaderLen+24 && binary.LittleEndian.Uint64(p[8:]) == 0 &&
		int32(binary.LittleEndian.Uint32(p[4:])) == NotifyStore
}

// AttrOnlyInval reports whether notification p (a FUSE message with unique
// 0) only invalidates an inode's attributes: FUSE_NOTIFY_INVAL_INODE with a
// negative offset, which drops no pages.
func AttrOnlyInval(p []byte) bool {
	if len(p) < FuseOutHeaderLen+24 || binary.LittleEndian.Uint64(p[8:]) != 0 {
		return false
	}
	if int32(binary.LittleEndian.Uint32(p[4:])) != NotifyInvalInode {
		return false
	}
	return int64(binary.LittleEndian.Uint64(p[FuseOutHeaderLen+8:])) < 0
}

// NoReply says the kernel expects no reply to a request with this opcode.
func NoReply(opcode uint32) bool {
	switch opcode {
	case OpForget, OpBatchForget, OpInterrupt, OpNotifyReply:
		return true
	}
	return false
}
