// Package nodefsrelay mounts a node share in the guest: a FUSE mount whose
// every request is carried to the host's nodefs server over a stream
// connection (vsock) and whose every reply comes back the same way
// (docs/internal/volume-node-share.md). The framing is nodefswire's.
//
// No device is added to the VM: the kernel's own /dev/fuse is the guest end.
// That is the whole point after virtio-fs, whose vhost-user device could not
// be snapshotted, left ghost PCI devices behind restores and wedged guests
// in D state.
//
// A lost connection is not the end of the mount. The relay keeps every
// request the server has not acknowledged, redials, resumes the session
// (HELLO with the session id and token the server issued), and resends what
// the server did not receive; the server resends replies the relay did not
// receive and applies no request twice. Callers only wait. If no connection
// can be made for ReconnectWindow, or the server refuses the session (it
// lost it, or it was closed), the relay aborts the FUSE connection: every
// pending and later request fails with ENOTCONN, never a hang.
//
// The relay does not parse FUSE messages beyond the header, with two
// exceptions, each answered here exactly as the server would answer it, to
// save a round trip: a GETXATTR for a name outside "user." gets EOPNOTSUPP
// (the kernel asks for security.capability before every write), and every
// IOCTL gets ENOTTY (the server refuses all of them; isatty(3), which
// stdio and Python run on every file they open, is one).
//
// It also answers a GETATTR of a directory it holds a lease on, and a
// LOOKUP of a name such a directory does not have (ENOENT), from what the
// lease tells it (lease_linux.go, nodefswire.FeatureDirLease).
//
// And it answers a small WRITE before the server has it, and sends it on
// joined to the ones that follow it (writebehind_linux.go,
// nodefswire.FeatureWriteBehind).
//
// It sees to it that no empty answer to a READ gives the kernel a wrong size of
// the file (readorder_linux.go).
//
// The answer to a WRITE waits, if need be, until the kernel holds no older
// bytes where it wrote (ownwrites_linux.go).
//
// Notifications are written to the kernel from a goroutine of their own,
// except one that only invalidates an inode's attributes and a store of a
// file's bytes, which are written in line, before any reply after them
// (nodefswire.FeatureOrderedAttrInval, FeatureOrderedStore).
package nodefsrelay

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

// MaxWrite is the largest transfer the relay takes (nodefswire.BigIO; it
// offers nodefswire.FeatureBigIO). The server picks max_write in INIT: BigIO,
// or 128 KiB if it does not take the feature. Mounting with
// max_read=MaxWrite bounds READ replies.
const MaxWrite = nodefswire.BigIO

// bufSize holds the largest request (a WRITE: 80 bytes of headers plus
// MaxWrite) and the kernel's minimum read size for /dev/fuse, with room
// to spare.
const bufSize = MaxWrite + 64<<10

// smallSize: a request read from the kernel that fits is copied out of its
// bufSize buffer before it is kept for a resume, so the requests in flight
// (most are a few hundred bytes) hold no MiB each.
const smallSize = 4 << 10

// Options say where and how to mount.
type Options struct {
	// Target is the mount point. It must exist.
	Target string
	// ReadOnly mounts read-only in the guest too (the server refuses
	// writes on a read-only attachment either way).
	ReadOnly bool
	// Workers is the number of goroutines reading requests from the kernel.
	// Zero means 4.
	Workers int
	// Attachment names the share to the server (its authorizer decides
	// whether this guest may have it).
	Attachment string
	// Dial makes a new connection to the server: vsock to the host in
	// production. It is called for the first connection and for every
	// reconnect.
	Dial func(ctx context.Context) (net.Conn, error)
	// ReconnectWindow is how long a lost connection may stay lost before the
	// mount is aborted. Zero means 30 seconds.
	ReconnectWindow time.Duration
	// HandshakeTimeout bounds one dial plus HELLO/WELCOME. Zero means 10
	// seconds.
	HandshakeTimeout time.Duration
	// FlushBehindHook, for tests, is called when the relay has taken a
	// FLUSH to answer itself, before it sends it on.
	FlushBehindHook func()
}

// Relay is one mounted node share.
type Relay struct {
	opts   Options
	target string
	dev    int    // /dev/fuse
	connID uint64 // fusectl connection id, for abort

	session uint64
	token   nodefswire.Token
	epoch   atomic.Uint64

	// wmu serializes writes to the connection and the numbering of
	// requests, so Seq order is wire order. Only writers take it: the
	// reader never waits for a writer (that could deadlock with a server
	// that waits for us to read).
	wmu     sync.Mutex
	conn    net.Conn // nil while disconnected
	sendSeq uint64

	// rmu guards the requests the server has not acknowledged yet.
	rmu      sync.Mutex
	retained []retainedReq

	recvSeq   atomic.Uint64 // last reply Seq written to the kernel
	ackedRecv atomic.Uint64 // last reply Seq we acknowledged
	ackKick   chan struct{}

	reconnects atomic.Uint64

	notes chan []byte // notifications, written by one goroutine of their own
	// notesQ / notesW count notifications queued and written to the kernel;
	// lockReqs holds the unique ids of the lock requests out (lockReply).
	notesQ, notesW atomic.Uint64
	notesErr       atomic.Uint64 // written but refused by the kernel (ENOENT aside)
	lockReqs       sync.Map

	// Directory leases (lease_linux.go).
	lmu          sync.Mutex
	ls           leaseState
	noteOut      chan nodefswire.NoteMsg
	leaseGrants  atomic.Uint64
	leaseDrops   atomic.Uint64
	localAnswers atomic.Uint64
	flushBehinds atomic.Uint64
	behindOK     atomic.Bool // the server takes FLUSHes answered here (WelcomeMsg.FlushBehind)

	wb  writeBehind // small WRITEs answered here (writebehind_linux.go)
	own ownWrites   // answers to WRITEs that wait (ownwrites_linux.go)

	sizes sizes // told ahead of an answer (sizes_linux.go)

	reads readEnds // no empty answer sets a wrong size (readorder_linux.go)

	wg       sync.WaitGroup
	failOnce sync.Once
	err      error
	done     chan struct{}

	closeOnce sync.Once
}

type retainedReq struct {
	seq uint64
	msg []byte // a bufPool buffer, sliced
}

var bufPool = sync.Pool{New: func() any { b := make([]byte, bufSize); return &b }}

// ErrClosed is the error of a relay that was closed by Close.
var ErrClosed = errors.New("nodefsrelay: closed")

// RejectedError is a server's refusal of the session.
type RejectedError struct {
	Code nodefswire.RejectCode
	Msg  string
}

func (e *RejectedError) Error() string {
	return fmt.Sprintf("nodefsrelay: server refused the session: %s %s", e.Code, e.Msg)
}

// Mount connects to the server, opens a session for opts.Attachment, mounts a
// FUSE file system at opts.Target and starts relaying. It returns once the
// mount exists; the server answers INIT when it reads it, and the first
// access to the mount waits for that.
func Mount(opts Options) (*Relay, error) {
	if opts.Workers <= 0 {
		opts.Workers = 4
	}
	if opts.ReconnectWindow <= 0 {
		opts.ReconnectWindow = 30 * time.Second
	}
	if opts.HandshakeTimeout <= 0 {
		opts.HandshakeTimeout = 10 * time.Second
	}
	if opts.Dial == nil {
		return nil, errors.New("nodefsrelay: no Dial")
	}
	r := &Relay{
		opts:    opts,
		target:  filepath.Clean(opts.Target),
		done:    make(chan struct{}),
		notes:   make(chan []byte, 1024),
		ackKick: make(chan struct{}, 1),
	}
	r.leaseInit()
	r.wb.init()
	r.sizes.init()
	if err := r.own.init(); err != nil {
		return nil, fmt.Errorf("nodefsrelay: %w", err)
	}
	conn, w, err := r.connect()
	if err != nil {
		return nil, err
	}
	r.session, r.token = w.Session, w.Token
	r.epoch.Store(w.Epoch)

	dev, err := unix.Open("/dev/fuse", unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		conn.Close()
		return nil, fmt.Errorf("nodefsrelay: open /dev/fuse: %w", err)
	}
	flags := uintptr(unix.MS_NOSUID | unix.MS_NODEV)
	if opts.ReadOnly {
		flags |= unix.MS_RDONLY
	}
	// default_permissions: the guest kernel checks modes and owners itself,
	// as on its own ext4, so the server never sees a request the guest
	// user may not make (a hostile guest root can still forge any request;
	// the server confines those). allow_other: the share belongs to every
	// user in the sandbox, not to whoever mounted it.
	data := fmt.Sprintf("fd=%d,rootmode=40000,user_id=0,group_id=0,allow_other,default_permissions,max_read=%d", dev, MaxWrite)
	if err := unix.Mount("nodefs", r.target, "fuse.nodefs", flags, data); err != nil {
		unix.Close(dev)
		conn.Close()
		return nil, fmt.Errorf("nodefsrelay: mount %s: %w", r.target, err)
	}
	r.dev = dev
	r.reads.ahead = aheadSize()
	r.reads.send = func(p []byte) { r.toKernel(p) }
	// The fusectl id is needed to abort. stat(target) would give it, but
	// the kernel answers that only after INIT, which nobody relays yet;
	// mountinfo names the device without asking.
	r.connID = connIDOf(r.target)
	r.conn = conn

	r.wg.Add(6)
	go r.writeSender()
	go r.invalidator()
	go r.leaser()
	go r.notifications()
	go r.acker()
	go r.supervise(conn)
	for i := 0; i < opts.Workers; i++ {
		r.wg.Add(1)
		go r.toServer()
	}
	return r, nil
}

// connect dials and runs the handshake, opening a new session (before the
// mount) or resuming ours.
func (r *Relay) connect() (net.Conn, nodefswire.WelcomeMsg, error) {
	ctx, cancel := context.WithTimeout(context.Background(), r.opts.HandshakeTimeout)
	defer cancel()
	conn, err := r.opts.Dial(ctx)
	if err != nil {
		return nil, nodefswire.WelcomeMsg{}, fmt.Errorf("nodefsrelay: dial: %w", err)
	}
	deadline, _ := ctx.Deadline()
	conn.SetDeadline(deadline)
	hello := nodefswire.HelloMsg{Session: r.session, Token: r.token, Recv: r.recvSeq.Load(), Attachment: r.opts.Attachment,
		Features: nodefswire.FeatureOrderedAttrInval | nodefswire.FeatureOrderedStore | nodefswire.FeatureDirLease |
			nodefswire.FeatureLeaseNames | nodefswire.FeatureFlushBehind | nodefswire.FeatureBigIO | nodefswire.FeatureWriteBehind}
	if _, err := conn.Write(nodefswire.AppendFrame(nil, nodefswire.Hello, 0, 0, hello.Encode())); err != nil {
		conn.Close()
		return nil, nodefswire.WelcomeMsg{}, fmt.Errorf("nodefsrelay: hello: %w", err)
	}
	buf := make([]byte, nodefswire.MaxPayload)
	h, p, err := nodefswire.ReadFrame(conn, buf)
	if err != nil {
		conn.Close()
		return nil, nodefswire.WelcomeMsg{}, fmt.Errorf("nodefsrelay: welcome: %w", err)
	}
	switch h.Type {
	case nodefswire.Welcome:
	case nodefswire.Reject, nodefswire.End:
		conn.Close()
		code, msg := nodefswire.DecodeReject(p)
		return nil, nodefswire.WelcomeMsg{}, &RejectedError{Code: code, Msg: msg}
	default:
		conn.Close()
		return nil, nodefswire.WelcomeMsg{}, fmt.Errorf("nodefsrelay: welcome: %w", nodefswire.ErrMalformed)
	}
	w, err := nodefswire.DecodeWelcome(p)
	if err != nil || (r.session != 0 && (w.Session != r.session || !w.Resumed)) {
		conn.Close()
		return nil, nodefswire.WelcomeMsg{}, fmt.Errorf("nodefsrelay: welcome: %w", nodefswire.ErrMalformed)
	}
	conn.SetDeadline(time.Time{})
	conn = nodefswire.Blocking(conn)
	r.behindOK.Store(w.FlushBehind)
	r.wb.on.Store(w.WriteBehind)
	// Everything up to h.Ack reached the server.
	r.trim(h.Ack)
	return conn, w, nil
}

// supervise reads from the connection, and when it is lost, reconnects,
// until the relay fails.
func (r *Relay) supervise(conn net.Conn) {
	defer r.wg.Done()
	for {
		err := r.readLoop(conn)
		r.dropConn(conn)
		// Nothing the server sends from here on reaches us: a revoke may
		// be lost, so no lease is used again (lease_linux.go).
		r.dropAllLeases()
		var rej *RejectedError
		if errors.As(err, &rej) || r.stopped() {
			r.fail(err)
			return
		}
		conn = r.reconnect()
		if conn == nil {
			return
		}
	}
}

func (r *Relay) stopped() bool {
	select {
	case <-r.done:
		return true
	default:
		return false
	}
}

// reconnect redials with backoff until a session resumes, the window
// passes, or the server refuses. It returns nil once the relay has failed.
func (r *Relay) reconnect() net.Conn {
	deadline := time.Now().Add(r.opts.ReconnectWindow)
	backoff := 5 * time.Millisecond
	for {
		if r.stopped() {
			return nil
		}
		conn, _, err := r.connect()
		if err == nil {
			if r.attach(conn) {
				r.reconnects.Add(1)
				return conn
			}
			conn.Close()
		} else {
			var rej *RejectedError
			if errors.As(err, &rej) {
				r.fail(err)
				return nil
			}
		}
		if time.Now().After(deadline) {
			r.fail(fmt.Errorf("nodefsrelay: no connection to the server for %v: %w", r.opts.ReconnectWindow, err))
			return nil
		}
		select {
		case <-r.done:
			return nil
		case <-time.After(backoff):
		}
		if backoff *= 2; backoff > 500*time.Millisecond {
			backoff = 500 * time.Millisecond
		}
	}
}

// attach makes conn current, first resending every request the server did
// not acknowledge, in order. Writers are held off meanwhile, so nothing new
// overtakes them. Not once the relay has failed: nobody would close conn
// (fail), and Close would wait for its reader for ever.
func (r *Relay) attach(conn net.Conn) bool {
	r.wmu.Lock()
	defer r.wmu.Unlock()
	if r.stopped() {
		return false
	}
	r.rmu.Lock()
	pending := make([]retainedReq, len(r.retained))
	copy(pending, r.retained)
	r.rmu.Unlock()
	ack := r.recvSeq.Load()
	for _, q := range pending {
		if err := writeFrame(conn, nodefswire.Request, q.seq, ack, q.msg); err != nil {
			return false
		}
	}
	r.ackedRecv.Store(ack)
	r.conn = conn
	return true
}

// dropConn forgets conn if it is still current.
func (r *Relay) dropConn(conn net.Conn) {
	conn.Close()
	r.wmu.Lock()
	if r.conn == conn {
		r.conn = nil
	}
	r.wmu.Unlock()
}

// trim releases requests the server has acknowledged.
func (r *Relay) trim(ack uint64) {
	r.rmu.Lock()
	i := 0
	for i < len(r.retained) && r.retained[i].seq <= ack {
		if b := r.retained[i].msg[:cap(r.retained[i].msg)]; len(b) == bufSize && !r.own.keeps(b) {
			bufPool.Put(&b)
		}
		r.retained[i] = retainedReq{}
		i++
	}
	if i > 0 {
		r.retained = append(r.retained[:0], r.retained[i:]...)
	}
	r.rmu.Unlock()
}

// Pending is how many requests the server has not acknowledged yet.
func (r *Relay) Pending() int {
	r.rmu.Lock()
	defer r.rmu.Unlock()
	return len(r.retained)
}

// Reconnects is how many times the relay resumed its session.
func (r *Relay) Reconnects() uint64 { return r.reconnects.Load() }

func writeFrame(conn net.Conn, typ uint8, seq, ack uint64, payload []byte) error {
	var hb [nodefswire.HeaderLen]byte
	nodefswire.PutHeader(hb[:], nodefswire.Header{Len: uint32(len(payload)), Type: typ, Seq: seq, Ack: ack})
	if fw, ok := conn.(nodefswire.FrameWriter); ok {
		return fw.WriteFrame(hb[:], payload)
	}
	bufs := net.Buffers{hb[:], payload}
	_, err := bufs.WriteTo(conn)
	return err
}

// connIDOf finds the fusectl id of the FUSE mount at target in
// /proc/self/mountinfo. fusectl names a connection by the kernel-internal
// dev_t (major<<20 | minor), not the user-space encoding of st_dev.
func connIDOf(target string) uint64 {
	b, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return 0
	}
	var id uint64
	for _, line := range strings.Split(string(b), "\n") {
		var mid, pid, major, minor uint64
		var root, mnt string
		if n, _ := fmt.Sscanf(line, "%d %d %d:%d %s %s", &mid, &pid, &major, &minor, &root, &mnt); n != 6 {
			continue
		}
		if unescapeMountinfo(mnt) == target {
			id = major<<20 | minor // last match wins: the newest mount on top
		}
	}
	return id
}

// unescapeMountinfo undoes mountinfo's octal escapes (\040 for space).
func unescapeMountinfo(s string) string {
	isOct := func(c byte) bool { return c >= '0' && c <= '7' }
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) && isOct(s[i+1]) && isOct(s[i+2]) && isOct(s[i+3]) {
			out = append(out, (s[i+1]-'0')<<6|(s[i+2]-'0')<<3|(s[i+3]-'0'))
			i += 3
			continue
		}
		out = append(out, s[i])
	}
	return string(out)
}

// toServer reads requests from the kernel, numbers them, keeps them until
// the server acknowledges them and sends them if connected. Several run at
// once: the kernel hands each request to one reader, and the server answers
// them in any order by their unique ids.
func (r *Relay) toServer() {
	defer r.wg.Done()
	for {
		bp := bufPool.Get().(*[]byte)
		buf := *bp
		n, err := unix.Read(r.dev, buf)
		switch err {
		case nil:
		case unix.EINTR, unix.EAGAIN, unix.ENOENT:
			// ENOENT: the request was interrupted before we read it.
			bufPool.Put(bp)
			continue
		case unix.ENODEV:
			bufPool.Put(bp)
			r.fail(errors.New("nodefsrelay: fuse connection ended"))
			return
		default:
			bufPool.Put(bp)
			r.fail(fmt.Errorf("nodefsrelay: read /dev/fuse: %w", err))
			return
		}
		msg := buf[:n]
		if r.own.answered(bp, msg) {
			continue // the buffer goes with it
		}
		r.reads.note(msg)
		if r.writeLocally(msg) {
			bufPool.Put(bp)
			continue
		}
		if len(msg) >= nodefswire.FuseInHeaderLen {
			if op := binary.LittleEndian.Uint32(msg[4:]); op == opSetlk || op == opSetlkw {
				r.lockReqs.Store(binary.LittleEndian.Uint64(msg[8:]), struct{}{})
				r.noteLock(binary.LittleEndian.Uint64(msg[16:]))
			} else if op == opGetlk {
				r.noteLock(binary.LittleEndian.Uint64(msg[16:]))
			}
		}
		// A small request is copied out of its big buffer first, so what is
		// kept for a resume (a FLUSH sent behind included) holds no more
		// than it needs.
		if len(msg) <= smallSize {
			msg = append(make([]byte, 0, len(msg)), msg...)
			bufPool.Put(bp)
			bp = nil
		}
		if r.answerStat(msg) {
			continue
		}
		r.own.request(msg)
		r.writeBarrier(msg)
		if r.flushBehind(msg) {
			continue // sent: the message is retained
		}
		if r.leaseAnswer(msg) || r.answerLocally(msg) {
			if bp != nil {
				bufPool.Put(bp)
			}
			continue
		}
		r.leaseTrack(msg)
		r.sizes.request(msg)
		r.send(msg)
	}
}

// send numbers msg, retains it and writes it if a connection is up. A
// failed write drops the connection; the request goes out again after the
// reconnect.
func (r *Relay) send(msg []byte) {
	r.wmu.Lock()
	defer r.wmu.Unlock()
	r.sendSeq++
	seq := r.sendSeq
	r.rmu.Lock()
	r.retained = append(r.retained, retainedReq{seq: seq, msg: msg})
	r.rmu.Unlock()
	if r.conn == nil {
		return
	}
	ack := r.recvSeq.Load()
	if err := writeFrame(r.conn, nodefswire.Request, seq, ack, msg); err != nil {
		r.conn.Close() // the reader sees it and reconnects
		r.conn = nil
		return
	}
	r.ackedRecv.Store(ack)
}

// disconnect drops the connection: the reader sees it and reconnects.
func (r *Relay) disconnect() {
	r.wmu.Lock()
	defer r.wmu.Unlock()
	if r.conn != nil {
		r.conn.Close()
		r.conn = nil
	}
}

// answerLocally replies without asking the server to a GETXATTR outside
// the user namespace (the server only serves user.*) and to an IOCTL (the
// server refuses every one), with the server's own answer (see the package
// comment).
func (r *Relay) answerLocally(msg []byte) bool {
	if len(msg) < nodefswire.FuseInHeaderLen {
		return false
	}
	var errno syscall.Errno
	switch binary.LittleEndian.Uint32(msg[4:]) {
	case nodefswire.OpIoctl:
		errno = syscall.ENOTTY
	case nodefswire.OpGetxattr:
		const in = nodefswire.FuseInHeaderLen + 8 // fuse_getxattr_in
		if len(msg) <= in {
			return false
		}
		name := msg[in:]
		if i := bytes.IndexByte(name, 0); i >= 0 {
			name = name[:i]
		}
		if bytes.HasPrefix(name, []byte("user.")) {
			return false
		}
		errno = syscall.EOPNOTSUPP
	default:
		return false
	}
	var out [nodefswire.FuseOutHeaderLen]byte
	binary.LittleEndian.PutUint32(out[0:], uint32(len(out)))
	binary.LittleEndian.PutUint32(out[4:], uint32(-int32(errno)))
	binary.LittleEndian.PutUint64(out[8:], binary.LittleEndian.Uint64(msg[8:]))
	if writeDev(r.dev, out[:]) == unix.ENODEV {
		r.fail(errors.New("nodefsrelay: fuse connection ended"))
	}
	return true
}

// readLoop copies replies and notifications from conn to the kernel until
// conn fails. It never waits for a writer.
func (r *Relay) readLoop(conn net.Conn) error {
	buf := make([]byte, nodefswire.MaxPayload)
	// Buffered: a header and its payload (and often the next frames) come
	// in one read(2).
	br := bufio.NewReaderSize(conn, 64<<10)
	for {
		h, p, err := nodefswire.ReadFrame(br, buf)
		if err != nil {
			return err
		}
		r.trim(h.Ack)
		switch h.Type {
		case nodefswire.Reply:
			r.sizes.seen.Add(1)
		case nodefswire.Ack:
			continue
		case nodefswire.Note:
			r.onNote(p) // in line: ahead of the replies after it
			continue
		case nodefswire.End:
			code, msg := nodefswire.DecodeReject(p)
			return &RejectedError{Code: code, Msg: msg}
		default:
			return nodefswire.ErrMalformed
		}
		if h.Seq == 0 {
			if nodefswire.AttrOnlyInval(p) || nodefswire.IsStore(p) {
				// In line, so it reaches the kernel before the reply the
				// server sent after it (FeatureOrderedAttrInval), and after
				// the notifications the server sent before it: one of
				// those landing after the reply would make the guest kernel
				// discard the attributes its first GETATTR after the open
				// brings (they raced an invalidation), and a read would use
				// the size from before. Waiting is bounded as for a lock
				// reply. An invalidation cannot block itself: it drops
				// attributes only, no pages. A store takes page locks, and
				// the server sends one only for a file the guest has no
				// handle open on (FeatureOrderedStore), so no READ or WRITE
				// holds them. ENOENT: the kernel no longer has the inode.
				r.waitNotes()
				if b := p[nodefswire.FuseOutHeaderLen:]; nodefswire.IsStore(p) {
					r.sizes.grew(binary.LittleEndian.Uint64(b), binary.LittleEndian.Uint64(b[8:])+uint64(binary.LittleEndian.Uint32(b[16:])))
				}
				if writeDev(r.dev, p) == unix.ENODEV {
					return &RejectedError{Code: nodefswire.RejectClosed, Msg: "fuse connection ended"}
				}
				continue
			}
			r.notify(p)
			continue
		}
		last := r.recvSeq.Load()
		if h.Seq <= last {
			continue // resent across a reconnect, already delivered
		}
		if h.Seq != last+1 || len(p) < nodefswire.FuseOutHeaderLen {
			return &RejectedError{Code: nodefswire.RejectMalformed, Msg: fmt.Sprintf("reply %d after %d", h.Seq, last)}
		}
		if r.writeReply(p) || r.behindReply(p) || r.holdWrite(p) {
			r.recvSeq.Store(h.Seq)
			r.kickAck()
			continue
		}
		unique := binary.LittleEndian.Uint64(p[8:])
		if _, ok := r.lockReqs.LoadAndDelete(unique); ok {
			r.lockReply()
		}
		r.leaseReply(p)
		r.own.opened(p)
		if r.holdSize(p) {
			// its answer goes later
		} else if a := r.reads.take(p); a != nil {
			if r.toKernel(a) == unix.ENODEV {
				return &RejectedError{Code: nodefswire.RejectClosed, Msg: "fuse connection ended"}
			}
			r.reads.answered(a)
		}
		r.recvSeq.Store(h.Seq)
		r.kickAck() // the acker waits a moment for more to coalesce
	}
}

// notify queues a notification for its own writer. Writing one can block
// (FUSE_NOTIFY_INVAL_INODE waits for the page locks of a READ in flight),
// and that READ's reply would then wait behind it: the guest deadlocks. A
// full queue drops one: they only speed up cache expiry, the server never
// relies on them.
func (r *Relay) notify(p []byte) {
	if len(p) < nodefswire.FuseOutHeaderLen {
		return
	}
	select {
	case r.notes <- append([]byte(nil), p...):
		r.notesQ.Add(1)
	default:
	}
}

// FUSE_SETLK, FUSE_SETLKW (flock(2) too, with FUSE_LK_FLOCK).
const (
	opSetlk  = 32
	opSetlkw = 33
)

// lockWait bounds how long a lock reply waits for the notifications before it.
const lockWait = 500 * time.Millisecond

// lockReply holds a lock reply until the notifications the server sent
// before it are in the kernel. A granted lock is a cache barrier: the server
// drops this guest's pages of a file another writer changed (an
// FUSE_NOTIFY_INVAL_INODE) before it answers, and a reply that overtook
// that notification would let the lock holder read the stale pages (an
// SQLite commit then writes them back over the other writer's). The wait is
// bounded: a notification waiting for a READ whose reply is behind this
// one would otherwise deadlock the guest; past lockWait the reply goes as
// before.
func (r *Relay) lockReply() {
	want := r.notesQ.Load()
	for t := time.Now().Add(lockWait); r.notesW.Load() < want && time.Now().Before(t); {
		time.Sleep(50 * time.Microsecond)
	}
}

// waitNotes holds the reader until the notifications queued so far are in
// the kernel, bounded as lockReply is (same wait).
func (r *Relay) waitNotes() { r.lockReply() }

func (r *Relay) kickAck() {
	select {
	case r.ackKick <- struct{}{}:
	default:
	}
}

// acker acknowledges replies the kernel has, so the server can let go of
// them, when no request is going out to carry the acknowledgement.
func (r *Relay) acker() {
	defer r.wg.Done()
	for {
		select {
		case <-r.done:
			return
		case <-r.ackKick:
		}
		// Coalesce: a burst of replies is acknowledged once.
		select {
		case <-r.done:
			return
		case <-time.After(time.Millisecond):
		}
		r.wmu.Lock()
		ack := r.recvSeq.Load()
		if r.conn != nil && ack > r.ackedRecv.Load() {
			if err := writeFrame(r.conn, nodefswire.Ack, 0, ack, nil); err != nil {
				r.conn.Close()
				r.conn = nil
			} else {
				r.ackedRecv.Store(ack)
			}
		}
		r.wmu.Unlock()
	}
}

// eioReply is an error-only answer (EIO) to the request reply p answers.
func eioReply(p []byte) []byte {
	b := make([]byte, nodefswire.FuseOutHeaderLen)
	binary.LittleEndian.PutUint32(b[0:], nodefswire.FuseOutHeaderLen)
	errno := -int32(syscall.EIO)
	binary.LittleEndian.PutUint32(b[4:], uint32(errno))
	copy(b[8:16], p[8:16])
	return b
}

// toKernel gives the kernel answer p of the server.
func (r *Relay) toKernel(p []byte) error {
	err := writeDev(r.dev, p)
	switch err {
	case nil, unix.ENODEV, unix.ENOENT:
		// ENOENT: a reply to a request the kernel already gave up on
		// (interrupted). Nothing to do.
	default:
		// The kernel refused the reply. If it refused it before
		// matching it to its request (a length or errno it does not
		// take), that request would wait for an answer forever: answer
		// it EIO. If the kernel had matched it (and failed it EIO
		// itself), this write finds no request (ENOENT) and does nothing.
		_ = writeDev(r.dev, eioReply(p))
	}
	r.own.readDone(binary.LittleEndian.Uint64(p[8:]))
	return err
}

func writeDev(dev int, msg []byte) error {
	for {
		_, err := unix.Write(dev, msg)
		if err != unix.EINTR {
			return err
		}
	}
}

// notifications writes the server's cache invalidations to the kernel, one
// at a time, off the reply path.
func (r *Relay) notifications() {
	defer r.wg.Done()
	for {
		select {
		case <-r.done:
			return
		case msg := <-r.notes:
			err := writeDev(r.dev, msg)
			if f := r.own.testNote; f != nil {
				err = f(msg)
			}
			if err != nil && err != unix.ENOENT {
				r.notesErr.Add(1)
				if binary.LittleEndian.Uint32(msg[4:]) == notifyInvalInode {
					// The kernel may still hold pages that the server believes
					// dropped once a question it sent behind this is answered.
					// What was sent on a connection that broke counts as lost,
					// and the server sends it again.
					r.disconnect()
				}
			}
			r.notesW.Add(1) // handled: lockWait waits for it either way
			if err == unix.ENODEV {
				r.fail(errClosedDev)
				return
			}
		}
	}
}

// fail ends the relay for good: the FUSE connection is aborted, so every
// pending and future request on the mount fails with ENOTCONN instead of
// waiting for a server that is gone, and the connection is closed.
func (r *Relay) fail(err error) {
	r.failOnce.Do(func() {
		r.err = err
		close(r.done)
		r.wb.wake()
		r.abort()
		r.wmu.Lock()
		if r.conn != nil {
			r.conn.Close()
			r.conn = nil
		}
		r.wmu.Unlock()
	})
}

// abort aborts the FUSE connection through fusectl. Closing /dev/fuse
// would too, but not while our own readers sit in read(2) on it: they hold
// the file open, so the abort would wait for a request that never comes.
// It only ever touches the connection of the mount this relay made.
func (r *Relay) abort() {
	if r.connID == 0 {
		r.connID = connIDOf(r.target)
	}
	p := fmt.Sprintf("/sys/fs/fuse/connections/%d/abort", r.connID)
	if r.connID != 0 {
		if err := os.WriteFile(p, []byte("1"), 0); err == nil {
			return
		}
		// fusectl may not be mounted in a minimal guest.
		os.MkdirAll("/sys/fs/fuse/connections", 0o755)
		unix.Mount("fusectl", "/sys/fs/fuse/connections", "fusectl", 0, "")
		if err := os.WriteFile(p, []byte("1"), 0); err == nil {
			return
		}
	}
	// Last resort: a detached unmount with no users left destroys the
	// superblock, which aborts the connection as well.
	unix.Unmount(r.target, unix.MNT_DETACH)
}

// Done is closed when the relay stopped (server gone for good, or Close).
func (r *Relay) Done() <-chan struct{} { return r.done }

// Err is why the relay stopped, once Done is closed.
func (r *Relay) Err() error {
	select {
	case <-r.done:
		return r.err
	default:
		return nil
	}
}

// Close tells the server the session is over (it releases the guest's
// handles and locks at once), aborts the connection, detaches the mount and
// releases the fds.
func (r *Relay) Close() error {
	r.closeOnce.Do(func() {
		r.wmu.Lock()
		if r.conn != nil {
			r.conn.SetWriteDeadline(time.Now().Add(time.Second))
			writeFrame(r.conn, nodefswire.Bye, 0, r.recvSeq.Load(), nil)
		}
		r.wmu.Unlock()
		r.fail(ErrClosed)
		unix.Unmount(r.target, unix.MNT_DETACH)
		r.wg.Wait()
		r.reads.drop() // before the device goes
		unix.Close(r.dev)
		r.rmu.Lock()
		r.retained = nil
		r.rmu.Unlock()
	})
	return nil
}
