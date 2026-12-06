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
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

// Version is the frame format. A peer that sees another version closes the
// channel (a HELLO of another version is answered with RejectVersion).
const Version = 1

// HeaderLen is the size of a frame header:
//
//	u32 payload length | u8 version | u8 type | u16 flags (0) | u64 seq | u64 ack
const HeaderLen = 24

// MaxPayload bounds a frame's payload. The largest FUSE message either way
// is a WRITE request or a READ reply: a header plus max_write (128 KiB).
const MaxPayload = 256 << 10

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
	if b[4] != Version || b[6] != 0 || b[7] != 0 || h.Len > MaxPayload || h.Type < Hello || h.Type > End {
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
