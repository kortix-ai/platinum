package nodefs

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

// A session's channel moves FUSE messages between the guest's stream
// connection (nodefswire frames) and go-fuse, which reads and writes one
// message at a time on an internal SOCK_SEQPACKET pair. It is what makes a
// session outlive its connections with every request applied once:
//
//   - every request frame carries a Seq. The server holds a request from
//     the moment it is read off the wire (it is queued in the session, not
//     the connection) and acknowledges it; the relay keeps what has not
//     been acknowledged and resends it after a reconnect, starting after
//     the last Seq the server reports holding in WELCOME. A Seq at or
//     below that is a duplicate and is dropped, so no request, including
//     the non-idempotent ones (CREATE, MKNOD, MKDIR, RENAME, UNLINK, RMDIR,
//     LINK, SYMLINK, an O_APPEND WRITE) and the ones without a reply
//     (FORGET), ever reaches go-fuse twice;
//   - every reply is numbered and kept (the reply cache) until the relay
//     acknowledges it; after a reconnect the server resends the replies
//     after the last Seq the relay reports in HELLO. A request in flight
//     when the connection dropped is answered when it completes, to
//     whichever connection is current;
//   - a kept reply that a lock is granted says ENOLCK once that lock is gone
//     (lockGrant): the guest was away for so long that its locks were freed;
//   - notifications (unique 0) carry Seq 0 and are never kept: they only
//     speed up cache expiry, and a disconnected guest misses them.
//
// The reply cache is bounded: past Config.MaxRetained bytes of replies the
// guest has not acknowledged, its session ends (a correct relay
// acknowledges within a millisecond). Only that guest's mount fails; the
// server, which every volume of the host shares, keeps its memory.
//
// Fairness: at most Config.MaxInFlight requests of a session are with
// go-fuse at once, the rest wait in the session's queue (up to MaxQueued
// bytes, after which the guest's connection is not read). One guest cannot
// occupy every server thread of a root other guests share. A request that waits
// for a lock takes no place and never queues (waitsForLock), and one that waits
// until the guest has dropped its pages gives its place back (park): what ends
// the wait may be a request of the same guest, and that must not queue behind
// it. So the ones that have a place all end by themselves. FORGETs and
// INTERRUPTs skip the queue; an INTERRUPT of a request still queued
// answers that request EINTR on the spot.
type channel struct {
	s *Session

	fuseFd int // go-fuse's end of the pair; go-fuse owns it
	pumpFd int // ours
	// askFd is go-fuse's end too, for the questions the host asks the guest's
	// kernel (question); -1 once go-fuse is gone.
	askMu sync.Mutex
	askFd int

	// cmu guards the connection state. Never held while writing.
	cmu         sync.Mutex
	conn        net.Conn
	gen         uint64 // +1 per attach: the session epoch
	attachedGen atomic.Uint64
	readerDone  chan struct{}
	closed      bool
	linger      *time.Timer
	expiry      *time.Timer
	dormant     bool
	freed       chan struct{} // closed once no reply can grant a lock that a session gone dormant had

	// wmu serializes writes to the connection and reply numbering.
	wmu     sync.Mutex
	sendSeq uint64

	// rmu guards replies the guest has not acknowledged and the bytes of
	// pooled buffer they hold (bounded by Config.MaxRetained).
	rmu           sync.Mutex
	retained      []retainedReply
	retainedBytes int
	overRetained  atomic.Bool // the session is ending for MaxRetained
	// peerRetained counts retainedBytes in the peer's account too
	// (MaxRetainedPerPeer); released: the session was torn down and keeps
	// no more (its bytes left the account).
	peerRetained *peerRetained
	released     bool

	// qmu guards the request queue, the in-flight set and recvSeq.
	qmu         sync.Mutex
	qcond       *sync.Cond
	queue       []queuedReq
	queuedBytes int
	queued      map[uint64]bool // uniques waiting in queue
	inflight    map[uint64]bool // uniques with go-fuse; true: it has a place
	placed      int             // those that have one
	recvSeq     uint64
	peak        int
	qclosed     bool // the session ended: nothing more is queued or dispatched

	// FLUSHes the relay answered itself (nodefswire.FeatureFlushBehind)
	// that go-fuse has not answered yet, by unique. A later request that
	// must come after them waits in the queue (behindFence), and a recall
	// waits for them (waitBehind).
	behind    map[uint64]behindReq
	behindN   atomic.Uint64 // taken
	behindErr atomic.Uint64 // answered with an error the guest never saw

	// reads holds the finished READ replies whose bytes did not go through
	// go-fuse (rawFS.Read), by unique, until pump sends them. writes holds
	// the bytes of the WRITEs with go-fuse until rawFS.Write takes them.
	reads  map[uint64][]byte
	writes map[uint64][]byte
	// grants holds what the replies to come say was granted, by unique.
	grants map[uint64]*lockGrant

	recvSeqA  atomic.Uint64 // copy of recvSeq for writers
	ackedRecv atomic.Uint64 // last request Seq acknowledged to the guest
	ackKick   chan struct{}

	ops [64]atomic.Uint64 // requests received, by FUSE opcode

	endOnce sync.Once
	wg      sync.WaitGroup // pump and dispatcher
}

type retainedReply struct {
	seq  uint64
	msg  []byte     // a bufPool buffer, sliced
	lock *lockGrant // msg says that this lock is granted
}

type queuedReq struct {
	unique uint64
	seq    uint64
	msg    []byte // a bufPool buffer, sliced
}

// behindReq is a FLUSH the relay answered itself: its Seq and its file's
// node id.
type behindReq struct{ seq, node uint64 }

// Message buffers come in two sizes: bufSize, which holds any message of a
// MaxWrite session and every small message of a big-I/O one, and
// bigBufSize, for the WRITEs and READ replies of a big-I/O session. A small
// message read into a big buffer is copied out (smallCopy), so the replies
// and requests kept for a resume hold no more than they need.
var (
	bufPool    = sync.Pool{New: func() any { b := make([]byte, bufSize); return &b }}
	bigBufPool = sync.Pool{New: func() any { b := make([]byte, bigBufSize); return &b }}
)

// getBuf returns a pooled buffer of at least n bytes (n <= bigBufSize).
func getBuf(n int) []byte {
	if n <= bufSize {
		return *bufPool.Get().(*[]byte)
	}
	return *bigBufPool.Get().(*[]byte)
}

// maxMsg is the largest FUSE message of the session either way.
func (c *channel) maxMsg() int {
	if c.s.maxIO > MaxWrite {
		return bigBufSize
	}
	return bufSize
}

func putBuf(b []byte) {
	b = b[:cap(b)]
	switch len(b) {
	case bufSize:
		bufPool.Put(&b)
	case bigBufSize:
		bigBufPool.Put(&b)
	}
}

// smallCopy moves msg, read into a big buffer, into a small one when it
// fits, returning the big buffer to its pool.
func smallCopy(msg []byte) []byte {
	if cap(msg) != bigBufSize || len(msg) > bufSize {
		return msg
	}
	b := getBuf(len(msg))[:len(msg)]
	copy(b, msg)
	putBuf(msg)
	return b
}

func (c *channel) init(s *Session, fuseFd, pumpFd int) {
	c.s = s
	c.fuseFd, c.pumpFd = fuseFd, pumpFd
	c.qcond = sync.NewCond(&c.qmu)
	c.queued = make(map[uint64]bool)
	c.inflight = make(map[uint64]bool)
	c.behind = make(map[uint64]behindReq)
	c.reads = make(map[uint64][]byte)
	c.writes = make(map[uint64][]byte)
	c.grants = make(map[uint64]*lockGrant)
	c.ackKick = make(chan struct{}, 1)
	c.wg.Add(2)
	go c.pump()
	go c.dispatcher()
	go c.acker()
	go func() {
		c.wg.Wait()
		<-s.served
		unix.Close(c.pumpFd)
	}()
}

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

// attach makes conn the session's connection: the previous one (if any)
// is closed and its reader waited for, so recvSeq is final; then WELCOME
// and every reply after relayRecv go out before anything new.
func (s *Session) attach(conn net.Conn, relayRecv uint64, resumed bool) error {
	c := &s.ch
	conn = nodefswire.Blocking(conn)
	c.cmu.Lock()
	if c.closed {
		c.cmu.Unlock()
		reject(conn, nodefswire.RejectUnknownSession, "")
		return ErrUnknownSession
	}
	old, oldDone := c.conn, c.readerDone
	c.conn = nil
	c.attachedGen.Store(0)
	c.gen++
	gen := c.gen
	if c.linger != nil {
		c.linger.Stop()
	}
	if c.expiry != nil {
		c.expiry.Stop()
	}
	wasDormant, freed := c.dormant, c.freed
	c.dormant = false
	c.cmu.Unlock()
	c.wake()
	if old != nil {
		old.Close()
	}
	if oldDone != nil {
		<-oldDone
	}
	if wasDormant {
		<-freed // so that no reply below grants one of them
		s.opts.Logger.Printf("nodefs: session %x resumed from dormant: files reopen by path", s.id)
	}

	c.trim(relayRecv)
	if wasDormant {
		c.checkGrants()
		s.guestIsBack()
	}
	c.wmu.Lock()
	recv := c.recvSeqA.Load()
	w := nodefswire.WelcomeMsg{Session: s.id, Token: s.token, Epoch: gen, Resumed: resumed, FlushBehind: true, WriteBehind: !testNoWriteBehind.Load()}
	err := writeFrame(conn, nodefswire.Welcome, 0, recv, w.Encode())
	if err == nil {
		c.rmu.Lock()
		pending := append([]retainedReply(nil), c.retained...)
		c.rmu.Unlock()
		for _, r := range pending {
			r.lock.check(r.msg)
			if err = writeFrame(conn, nodefswire.Reply, r.seq, recv, r.msg); err != nil {
				break
			}
		}
	}
	if err != nil {
		c.wmu.Unlock()
		conn.Close()
		c.cmu.Lock()
		if c.gen == gen && !c.closed {
			c.startLinger(gen)
		}
		c.cmu.Unlock()
		return err
	}
	c.ackedRecv.Store(recv)
	done := make(chan struct{})
	c.cmu.Lock()
	if c.closed || c.gen != gen {
		c.cmu.Unlock()
		c.wmu.Unlock()
		conn.Close()
		return ErrUnknownSession
	}
	c.conn = conn
	c.readerDone = done
	c.attachedGen.Store(gen)
	c.cmu.Unlock()
	s.notes.connected()
	c.wmu.Unlock()
	go c.reader(conn, gen, done)
	return nil
}

// startLinger arms the dormancy timer of a detached session. cmu is held.
func (c *channel) startLinger(gen uint64) {
	c.linger = time.AfterFunc(c.s.hub.cfg.Linger, func() { c.goDormant(gen) })
}

// detach forgets conn (of epoch gen) if it is still current: the session
// waits for the guest to come back.
func (c *channel) detach(gen uint64) {
	c.cmu.Lock()
	if c.closed || c.attachedGen.Load() != gen {
		c.cmu.Unlock()
		return
	}
	conn := c.conn
	c.conn = nil
	c.attachedGen.Store(0)
	c.startLinger(gen)
	c.cmu.Unlock()
	conn.Close()
	c.wake()
}

// goDormant releases the host fds of a session whose guest stayed away for
// Linger. Its nodes stay (they hold no fds), and its files reopen by path.
func (c *channel) goDormant(gen uint64) {
	c.cmu.Lock()
	if c.closed || c.gen != gen || c.attachedGen.Load() != 0 {
		c.cmu.Unlock()
		return
	}
	c.dormant = true
	freed := make(chan struct{})
	c.freed = freed
	c.expiry = time.AfterFunc(c.s.hub.cfg.DormantTTL, func() { c.expire(gen) })
	c.cmu.Unlock()
	c.s.opts.Logger.Printf("nodefs: session %x dormant: host fds and locks released", c.s.id)
	c.s.suspendFiles(func() { close(freed) })
}

func (c *channel) expire(gen uint64) {
	c.cmu.Lock()
	stale := c.closed || c.gen != gen || c.attachedGen.Load() != 0
	c.cmu.Unlock()
	if !stale {
		c.s.end(nodefswire.RejectUnknownSession, "expired")
	}
}

// Dormant says the session released its host fds while its guest was away.
func (s *Session) Dormant() bool {
	s.ch.cmu.Lock()
	defer s.ch.cmu.Unlock()
	return s.ch.dormant
}

// Epoch is the session's connection generation: 1 for the first
// connection, +1 for every resume.
func (s *Session) Epoch() uint64 {
	s.ch.cmu.Lock()
	defer s.ch.cmu.Unlock()
	return s.ch.gen
}

// Attached says a connection is current.
func (s *Session) Attached() bool { return s.ch.attachedGen.Load() != 0 }

// PeakInFlight is the most requests of this session go-fuse had at once.
func (s *Session) PeakInFlight() int {
	s.ch.qmu.Lock()
	defer s.ch.qmu.Unlock()
	return s.ch.peak
}

// Requests is how many requests with FUSE opcode op the guest has sent
// (resends after a reconnect included).
func (s *Session) Requests(op uint32) uint64 {
	if op >= uint32(len(s.ch.ops)) {
		return 0
	}
	return s.ch.ops[op].Load()
}

// Retained is how many replies the guest has not acknowledged yet.
func (s *Session) Retained() int {
	s.ch.rmu.Lock()
	defer s.ch.rmu.Unlock()
	return len(s.ch.retained)
}

// Disconnect drops the current connection as if the transport had failed
// (the guest reconnects and resumes). For tests and for a host that knows
// its guest is gone (pause).
func (s *Session) Disconnect() {
	s.ch.cmu.Lock()
	conn := s.ch.conn
	s.ch.cmu.Unlock()
	if conn != nil {
		conn.Close()
	}
}

// end closes the session for good: the guest is told why (End), the
// connection closes, every host fd and lock is released, and go-fuse stops.
func (s *Session) end(code nodefswire.RejectCode, msg string) {
	c := &s.ch
	c.endOnce.Do(func() {
		c.cmu.Lock()
		c.closed = true
		conn := c.conn
		c.conn = nil
		c.attachedGen.Store(0)
		if c.linger != nil {
			c.linger.Stop()
		}
		if c.expiry != nil {
			c.expiry.Stop()
		}
		c.cmu.Unlock()
		if conn != nil {
			// A writer stuck on this connection holds wmu; the deadline
			// frees it.
			conn.SetWriteDeadline(time.Now().Add(time.Second))
			c.wmu.Lock()
			writeFrame(conn, nodefswire.End, 0, c.recvSeqA.Load(), nodefswire.EncodeReject(code, msg))
			c.wmu.Unlock()
			conn.Close()
		}
		c.qmu.Lock()
		c.qclosed = true
		c.qcond.Broadcast()
		c.qmu.Unlock()
		s.tearDown()
		// go-fuse reads EOF and its Serve returns; the pump stops too.
		unix.Shutdown(c.pumpFd, unix.SHUT_RDWR)
	})
}

// wake rouses everything waiting on the queue to recheck its conditions.
func (c *channel) wake() {
	c.qmu.Lock()
	c.qcond.Broadcast()
	c.qmu.Unlock()
}

// reader reads frames from conn until it fails. A frame no correct relay
// sends ends the session.
func (c *channel) reader(conn net.Conn, gen uint64, done chan struct{}) {
	defer close(done)
	defer c.detach(gen)
	// Buffered: a header and its payload (and often the next frames) come
	// in one read(2).
	br := bufio.NewReaderSize(conn, 64<<10)
	hb := make([]byte, nodefswire.HeaderLen)
	for {
		if _, err := io.ReadFull(br, hb); err != nil {
			return
		}
		h, err := nodefswire.ParseHeader(hb)
		if err != nil {
			c.s.end(nodefswire.RejectMalformed, "bad frame header")
			return
		}
		// Read the payload straight into a pooled buffer the queue keeps.
		if int(h.Len) > c.maxMsg() {
			c.s.end(nodefswire.RejectMalformed, "frame too large")
			return
		}
		buf := getBuf(int(h.Len))
		p := buf[:h.Len]
		if _, err := io.ReadFull(br, p); err != nil {
			putBuf(buf)
			return
		}
		c.trim(h.Ack)
		switch h.Type {
		case nodefswire.Request:
			ok, bad := c.enqueue(gen, h.Seq, p)
			if bad != "" {
				c.s.end(nodefswire.RejectMalformed, bad)
				return
			}
			if !ok {
				return // the connection was replaced or the session ended
			}
			c.kickAck()
		case nodefswire.Ack:
			putBuf(buf)
		case nodefswire.Note:
			c.s.onNote(p)
			putBuf(buf)
		case nodefswire.Bye:
			putBuf(buf)
			c.s.end(nodefswire.RejectClosed, "bye")
			return
		default:
			putBuf(buf)
			c.s.end(nodefswire.RejectMalformed, "unexpected frame type")
			return
		}
	}
}

// enqueue takes ownership of request p (a pooled buffer) with sequence
// number seq. ok is false if the request was not taken because the
// connection is no longer current (the relay will resend it); bad names a
// protocol violation.
func (c *channel) enqueue(gen, seq uint64, p []byte) (ok bool, bad string) {
	if len(p) < nodefswire.FuseInHeaderLen || binary.LittleEndian.Uint32(p[0:]) != uint32(len(p)) {
		putBuf(p)
		return false, "bad FUSE request header"
	}
	op := binary.LittleEndian.Uint32(p[4:])
	unique := binary.LittleEndian.Uint64(p[8:])
	if op < uint32(len(c.ops)) {
		c.ops[op].Add(1)
	}
	if unique == 0 {
		putBuf(p)
		return false, "FUSE request without unique"
	}
	if bad := checkRequest(p, c.s.maxIO); bad != "" {
		putBuf(p)
		return false, bad
	}

	c.qmu.Lock()
	if seq <= c.recvSeq {
		// Resent across a reconnect, and already held.
		c.qmu.Unlock()
		putBuf(p)
		return true, ""
	}
	if seq != c.recvSeq+1 {
		c.qmu.Unlock()
		putBuf(p)
		return false, "request sequence gap"
	}

	if op == nodefswire.OpNotifyReply { // the answer to a question of the host's
		c.received(seq)
		c.qmu.Unlock()
		c.s.notes.answered(unique)
		putBuf(p)
		return true, ""
	}
	if nodefswire.NoReply(op) {
		var reply []byte
		forward := true
		if op == nodefswire.OpInterrupt && len(p) >= nodefswire.FuseInHeaderLen+8 {
			target := binary.LittleEndian.Uint64(p[nodefswire.FuseInHeaderLen:])
			if c.queued[target] {
				// Not with go-fuse yet: answer it EINTR here.
				c.removeQueued(target)
				reply = errReply(target, syscall.EINTR)
				forward = false
			}
		}
		c.received(seq)
		c.qmu.Unlock()
		if reply != nil {
			c.s.emit(reply, nil)
		}
		if forward {
			c.toFuse(p)
		}
		putBuf(p)
		return true, ""
	}

	if _, out := c.inflight[unique]; out || c.queued[unique] {
		c.qmu.Unlock()
		putBuf(p)
		return false, "duplicate FUSE unique"
	}
	if op == nodefswire.OpFlush && c.s.behindOK.Load() && flushBehind(p) {
		// The guest already has its answer: straight to go-fuse, past the
		// queue and the in-flight bound (nothing it does waits for a later
		// request), and every later request that may change anything
		// waits for it. At most maxBehind at once: past that, the guest's
		// connection is not read.
		for len(c.behind) >= maxBehind && !c.qclosed && c.attachedGen.Load() == gen {
			c.qcond.Wait()
		}
		if c.qclosed || c.attachedGen.Load() != gen {
			c.qmu.Unlock()
			putBuf(p)
			return false, ""
		}
		c.behind[unique] = behindReq{seq: seq, node: binary.LittleEndian.Uint64(p[16:])}
		c.behindN.Add(1)
		c.inflight[unique] = true
		c.placed++
		c.received(seq)
		c.qmu.Unlock()
		c.toFuse(p)
		putBuf(p)
		return true, ""
	}
	if waitsForLock(p) {
		c.take(unique, false)
		c.received(seq)
		c.qmu.Unlock()
		c.toFuse(p)
		putBuf(p)
		return true, ""
	}
	for c.queuedBytes > 0 && c.queuedBytes+len(p) > c.s.hub.cfg.MaxQueued && !c.qclosed && c.attachedGen.Load() == gen {
		c.qcond.Wait()
	}
	if c.qclosed || c.attachedGen.Load() != gen {
		c.qmu.Unlock()
		putBuf(p)
		return false, ""
	}
	if c.placed < c.s.hub.cfg.MaxInFlight && !c.behindFence(p, seq) && !c.ready() {
		// Fast path: a free slot and nobody waiting, so straight to go-fuse
		// from here, without a hand-off to the dispatcher.
		c.take(unique, true)
		c.received(seq)
		c.qmu.Unlock()
		c.toFuse(p)
		putBuf(p)
		return true, ""
	}
	c.queue = append(c.queue, queuedReq{unique: unique, seq: seq, msg: p})
	c.queued[unique] = true
	c.queuedBytes += len(p)
	c.received(seq)
	c.qcond.Broadcast()
	c.qmu.Unlock()
	return true, ""
}

// received records that the session holds request seq. qmu is held.
func (c *channel) received(seq uint64) {
	c.recvSeq = seq
	c.recvSeqA.Store(seq)
}

// take notes that a request goes to go-fuse. qmu is held.
func (c *channel) take(unique uint64, place bool) {
	c.inflight[unique] = place
	if place {
		c.placed++
		c.peak = max(c.peak, c.placed)
	}
}

// park: request unique, which go-fuse has, waits for the guest from here on.
func (c *channel) park(unique uint64) {
	c.qmu.Lock()
	defer c.qmu.Unlock()
	if c.inflight[unique] {
		c.inflight[unique] = false
		c.placed--
		c.qcond.Broadcast()
	}
}

// waitsForLock: request p is a SETLKW that takes a lock (an unlock never
// waits), and may wait for as long as another program has it.
func waitsForLock(p []byte) bool {
	const typ = nodefswire.FuseInHeaderLen + 32 // fuse_lk_in: fh, owner, lk{start, end, type}
	return binary.LittleEndian.Uint32(p[4:]) == 33 && len(p) >= typ+4 &&
		binary.LittleEndian.Uint32(p[typ:]) != syscall.F_UNLCK
}

// removeQueued drops a queued request. qmu is held.
func (c *channel) removeQueued(unique uint64) {
	for i, q := range c.queue {
		if q.unique == unique {
			c.queuedBytes -= len(q.msg)
			putBuf(q.msg)
			c.queue = append(c.queue[:i], c.queue[i+1:]...)
			break
		}
	}
	delete(c.queued, unique)
	c.qcond.Broadcast()
}

// testNoWriteBehind, if set, makes the server one from before
// nodefswire.FeatureWriteBehind.
var testNoWriteBehind atomic.Bool

func errReply(unique uint64, errno syscall.Errno) []byte {
	b := getBuf(nodefswire.FuseOutHeaderLen)[:nodefswire.FuseOutHeaderLen]
	binary.LittleEndian.PutUint32(b[0:], nodefswire.FuseOutHeaderLen)
	binary.LittleEndian.PutUint32(b[4:], uint32(-int32(errno)))
	binary.LittleEndian.PutUint64(b[8:], unique)
	return b
}

// replyProblem says why the guest kernel would refuse reply msg before
// matching it to its request (fuse_dev_do_write: a length that is not the
// message's, an errno outside (-512, 0]), which would leave that request
// waiting forever; "" if it would take it. A host error number of 512 or
// more (ENOTSUPP, 524, leaks from some host file systems) passed through
// is how a correct server makes one.
func replyProblem(msg []byte) string {
	if int(binary.LittleEndian.Uint32(msg[0:])) != len(msg) {
		return "length"
	}
	if e := int32(binary.LittleEndian.Uint32(msg[4:])); e > 0 || e <= -512 {
		return fmt.Sprintf("errno %d", -e)
	}
	return ""
}

// testMangleReply, when set (tests), changes each reply go-fuse makes
// before it is checked; testMangleWire changes each reply after the check,
// as it goes out to the guest. Atomic: the sessions of earlier tests
// still pump replies while a test sets them.
var testMangleReply, testMangleWire atomic.Pointer[func(msg []byte)]

// pumpWrite writes one message on the pump end of the pair (a test
// replaces it).
var pumpWrite = unix.Write

// toFuse hands one request to go-fuse. The request is already acknowledged
// (the relay has let go of it), so it must not be lost here: a write the
// kernel refuses for want of buffer memory (a host under memory pressure)
// is retried, and any other failure ends the session, so the guest's
// request fails with ENOTCONN instead of waiting forever for a reply no one
// will send.
//
// A WRITE's bytes stay here for rawFS.Write: a message that large needs a
// contiguous piece of kernel memory, and a host short of those would keep
// the write waiting for one (see rawFS.Read).
func (c *channel) toFuse(p []byte) {
	if len(p) > writeInLen && binary.LittleEndian.Uint32(p[4:]) == opWrite {
		p = c.putWrite(p)
	}
	backoff := time.Millisecond
	for {
		_, err := pumpWrite(c.pumpFd, p)
		switch err {
		case nil:
			return
		case unix.EINTR:
			continue
		case unix.ENOBUFS, unix.ENOMEM, unix.EAGAIN:
			select {
			case <-c.s.teardown:
				return
			case <-time.After(backoff):
			}
			if backoff < 100*time.Millisecond {
				backoff *= 2
			}
			continue
		}
		select {
		case <-c.s.teardown:
			// ending already: the pair is shut down
		default:
			c.s.opts.Logger.Printf("nodefs: session %x: request lost handing it to go-fuse: %v; ending the session", c.s.id, err)
			c.s.end(nodefswire.RejectClosed, "request lost")
		}
		return
	}
}

// dispatcher moves queued requests to go-fuse, at most MaxInFlight at once.
func (c *channel) dispatcher() {
	defer c.wg.Done()
	max := c.s.hub.cfg.MaxInFlight
	for {
		c.qmu.Lock()
		i := -1
		for !c.qclosed {
			if c.placed < max {
				if i = c.next(); i >= 0 {
					break
				}
			}
			c.qcond.Wait()
		}
		if c.qclosed {
			for _, q := range c.queue {
				putBuf(q.msg)
			}
			c.queue = nil
			c.qmu.Unlock()
			return
		}
		q := c.queue[i]
		c.queue = append(c.queue[:i], c.queue[i+1:]...)
		delete(c.queued, q.unique)
		c.queuedBytes -= len(q.msg)
		c.take(q.unique, true)
		c.qcond.Broadcast()
		c.qmu.Unlock()
		c.toFuse(q.msg)
		putBuf(q.msg)
	}
}

// pump reads go-fuse's replies and notifications and sends them on.
func (c *channel) pump() {
	defer c.wg.Done()
	for {
		buf := getBuf(c.maxMsg())
		n, err := unix.Read(c.pumpFd, buf)
		if err == unix.EINTR {
			putBuf(buf)
			continue
		}
		if err != nil || n == 0 {
			putBuf(buf)
			c.qmu.Lock()
			c.qclosed = true // go-fuse is gone: nothing more to dispatch
			c.qcond.Broadcast()
			c.qmu.Unlock()
			return
		}
		if n < nodefswire.FuseOutHeaderLen {
			putBuf(buf)
			continue
		}
		msg := smallCopy(buf[:n])
		unique := binary.LittleEndian.Uint64(msg[8:])
		if unique == 0 {
			c.notification(msg)
			putBuf(msg)
			continue
		}
		if b, ok := c.takeWrite(unique); ok {
			putBuf(b) // go-fuse refused the WRITE without asking rawFS
		}
		if full := c.takeRead(unique); full != nil {
			putBuf(msg)
			msg = full
		}
		if m := testMangleReply.Load(); m != nil {
			(*m)(msg)
		}
		if why := replyProblem(msg); why != "" {
			c.s.opts.Logger.Printf("nodefs: session %x: reply to request %d the guest kernel would refuse (%s): answered EIO", c.s.id, unique, why)
			putBuf(msg)
			msg = errReply(unique, syscall.EIO)
		}
		c.qmu.Lock()
		lock := c.grants[unique]
		delete(c.grants, unique)
		if place, ok := c.inflight[unique]; ok {
			delete(c.inflight, unique)
			if place {
				c.placed--
			}
			c.qcond.Broadcast()
		}
		var freed []queuedReq
		if _, ok := c.behind[unique]; ok {
			delete(c.behind, unique)
			if e := int32(binary.LittleEndian.Uint32(msg[4:])); e != 0 {
				c.behindErr.Add(1)
				c.s.opts.Logger.Printf("nodefs: session %x: a FLUSH the relay answered failed here: errno %d; closes wait for the host for %v", c.s.id, -e, behindOff)
				go c.s.behindFailed()
			}
			// What waited for it goes to go-fuse from here, without a
			// hand-off to the dispatcher: it is what the guest waits on.
			freed = c.takeReady()
		}
		c.qmu.Unlock()
		for _, q := range freed {
			c.toFuse(q.msg)
			putBuf(q.msg)
		}
		c.s.emit(msg, lock)
	}
}

// putRead keeps msg, the whole reply to READ unique, for pump to send when
// go-fuse answers it. It takes ownership of msg (a pooled buffer).
func (c *channel) putRead(unique uint64, msg []byte) {
	binary.LittleEndian.PutUint32(msg[0:], uint32(len(msg)))
	binary.LittleEndian.PutUint32(msg[4:], 0)
	binary.LittleEndian.PutUint64(msg[8:], unique)
	c.qmu.Lock()
	c.reads[unique] = msg
	c.qmu.Unlock()
}

const (
	opWrite    = 16                              // FUSE_WRITE
	writeInLen = nodefswire.FuseInHeaderLen + 40 // fuse_in_header, fuse_write_in
)

// putWrite keeps the bytes of WRITE p for rawFS.Write and returns what
// go-fuse gets: the request without them. p is still the caller's.
func (c *channel) putWrite(p []byte) []byte {
	// A buffer of its own, so the bytes start page aligned: a host fd
	// opened O_DIRECT takes no others.
	b := getBuf(len(p) - writeInLen)[:len(p)-writeInLen]
	copy(b, p[writeInLen:])
	c.qmu.Lock()
	c.writes[binary.LittleEndian.Uint64(p[8:])] = b
	c.qmu.Unlock()
	head := append([]byte(nil), p[:writeInLen]...)
	binary.LittleEndian.PutUint32(head, writeInLen)
	return head
}

// takeWrite is the bytes putWrite kept for unique, the caller's now.
func (c *channel) takeWrite(unique uint64) ([]byte, bool) {
	c.qmu.Lock()
	defer c.qmu.Unlock()
	b, ok := c.writes[unique]
	delete(c.writes, unique)
	return b, ok
}

// takeRead is the reply putRead kept for unique, or nil.
func (c *channel) takeRead(unique uint64) []byte {
	c.qmu.Lock()
	defer c.qmu.Unlock()
	msg := c.reads[unique]
	delete(c.reads, unique)
	return msg
}

// takeReady takes the queued requests that may go to go-fuse now, within
// the in-flight bound. qmu held.
func (c *channel) takeReady() []queuedReq {
	var out []queuedReq
	for c.placed < c.s.hub.cfg.MaxInFlight {
		i := c.next()
		if i < 0 {
			break
		}
		q := c.queue[i]
		c.queue = append(c.queue[:i], c.queue[i+1:]...)
		delete(c.queued, q.unique)
		c.queuedBytes -= len(q.msg)
		c.take(q.unique, true)
		out = append(out, q)
	}
	if len(out) > 0 {
		c.qcond.Broadcast()
	}
	return out
}

// emit numbers a reply, keeps it until the guest acknowledges it and sends
// it if connected. It takes ownership of msg (a pooled buffer). lock is what
// msg grants, if it does.
func (s *Session) emit(msg []byte, lock *lockGrant) {
	c := &s.ch
	c.wmu.Lock()
	c.sendSeq++
	seq := c.sendSeq
	lock.check(msg)
	c.rmu.Lock()
	over, peerOver := false, false
	if !c.released {
		c.retained = append(c.retained, retainedReply{seq: seq, msg: msg, lock: lock})
		c.retainedBytes += cap(msg)
		over = c.retainedBytes > s.hub.cfg.MaxRetained
		peerOver = c.peerRetained.add(cap(msg)) > int64(s.hub.cfg.MaxRetainedPerPeer)
	}
	c.rmu.Unlock()
	c.write(nodefswire.Reply, seq, msg)
	c.wmu.Unlock()
	// Off this goroutine: end takes wmu and waits for the session's
	// leases, and this is the pump or the reader.
	if over && c.overRetained.CompareAndSwap(false, true) {
		s.opts.Logger.Printf("nodefs: session %x: guest left more than %d bytes of replies unacknowledged; ending the session", s.id, s.hub.cfg.MaxRetained)
		go s.end(nodefswire.RejectClosed, "too many unacknowledged replies")
	} else if peerOver && c.peerRetained.ending.CompareAndSwap(false, true) {
		go func() {
			defer c.peerRetained.ending.Store(false)
			s.hub.endBiggestRetainer(s.peer)
		}()
	}
}

// releaseRetained drops the replies of a torn-down session, and their
// bytes from its peer's account; it keeps none after.
func (c *channel) releaseRetained() {
	c.rmu.Lock()
	defer c.rmu.Unlock()
	if c.released {
		return
	}
	c.released = true
	c.peerRetained.add(-c.retainedBytes)
	c.retained, c.retainedBytes = nil, 0
}

// notification sends a notification if connected, never keeping it.
func (c *channel) notification(msg []byte) {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	c.write(nodefswire.Reply, 0, msg)
}

// write sends one frame on the current connection, if any. wmu is held. A
// failed write drops the connection; the guest reconnects.
func (c *channel) write(typ uint8, seq uint64, msg []byte) {
	c.cmu.Lock()
	conn := c.conn
	gen := c.attachedGen.Load()
	c.cmu.Unlock()
	if conn == nil {
		return
	}
	ack := c.recvSeqA.Load()
	if m := testMangleWire.Load(); m != nil && seq != 0 {
		(*m)(msg)
	}
	if err := writeFrame(conn, typ, seq, ack, msg); err != nil {
		conn.Close() // the reader sees it and detaches
		c.detach(gen)
		return
	}
	c.ackedRecv.Store(ack)
}

// trim releases replies the guest has acknowledged.
func (c *channel) trim(ack uint64) {
	c.rmu.Lock()
	i := 0
	for i < len(c.retained) && c.retained[i].seq <= ack {
		if g := c.retained[i].lock; g != nil {
			g.arrived.Store(true)
		}
		c.retainedBytes -= cap(c.retained[i].msg)
		c.peerRetained.add(-cap(c.retained[i].msg))
		putBuf(c.retained[i].msg)
		c.retained[i] = retainedReply{}
		i++
	}
	if i > 0 {
		c.retained = append(c.retained[:0], c.retained[i:]...)
	}
	c.rmu.Unlock()
}

// checkGrants: of the locks let go while the guest was away, it has none that no
// answer told it of.
func (c *channel) checkGrants() {
	c.rmu.Lock()
	defer c.rmu.Unlock()
	for _, r := range c.retained {
		r.lock.check(r.msg)
	}
}

func (c *channel) kickAck() {
	select {
	case c.ackKick <- struct{}{}:
	default:
	}
}

// acker acknowledges requests when no reply is going out to carry the
// acknowledgement (a burst of FORGETs, requests waiting in the queue).
func (c *channel) acker() {
	for {
		select {
		case <-c.s.teardown:
			return
		case <-c.ackKick:
		}
		select {
		case <-c.s.teardown:
			return
		case <-time.After(time.Millisecond):
		}
		if c.recvSeqA.Load() > c.ackedRecv.Load() {
			c.wmu.Lock()
			if c.recvSeqA.Load() > c.ackedRecv.Load() {
				c.write(nodefswire.Ack, 0, nil)
			}
			c.wmu.Unlock()
		}
	}
}

// maxBehind bounds the FLUSHes a session has with go-fuse past its
// queue (enqueue).
const maxBehind = 256

// flushBehind: FLUSH request p is one the relay answered itself
// (nodefswire.FlushBehindMark).
func flushBehind(p []byte) bool {
	return len(p) >= nodefswire.FuseInHeaderLen+24 &&
		binary.LittleEndian.Uint32(p[nodefswire.FuseInHeaderLen+8:]) == nodefswire.FlushBehindMark
}

// behindFence: request p (Seq seq) must wait, because a FLUSH the relay
// answered itself before it is still with go-fuse.
//
//   - an fsync of anything waits for every such FLUSH: the host client
//     commits in order, so it covers their publishes, as it did when the
//     guest waited for each close;
//   - so does a change of names or attributes (rename, link, unlink,
//     setattr, xattrs): no state the host client commits shows it
//     without the publishes before it (a file renamed into place with
//     its old bytes);
//   - a RELEASE or another FLUSH of the same file waits for that file's
//     FLUSH (the handle must outlive it);
//   - the rest (lookups, stats, opens, creates, writes, reads, locks) go
//     on while the publish is made: a burst of creates is not held up.
//
// qmu held.
func (c *channel) behindFence(p []byte, seq uint64) bool {
	if len(c.behind) == 0 {
		return false
	}
	var node uint64
	switch binary.LittleEndian.Uint32(p[4:]) {
	case 20, 30, 50, // FSYNC FSYNCDIR SYNCFS
		4, 10, 11, 12, 13, 21, 24, 43, 45, 47: // SETATTR UNLINK RMDIR RENAME LINK SETXATTR REMOVEXATTR FALLOCATE RENAME2 COPY_FILE_RANGE
	case 18, 25: // RELEASE FLUSH
		node = binary.LittleEndian.Uint64(p[16:])
	default:
		return false
	}
	for _, b := range c.behind {
		if b.seq < seq && (node == 0 || b.node == node) {
			return true
		}
	}
	return false
}

// next is the index of the first queued request that may go to go-fuse
// now, or -1. qmu held.
func (c *channel) next() int {
	for i, q := range c.queue {
		if !c.behindFence(q.msg, q.seq) {
			return i
		}
	}
	return -1
}

// ready: a queued request may go to go-fuse now (it goes first). qmu held.
func (c *channel) ready() bool {
	if len(c.behind) == 0 {
		return len(c.queue) > 0
	}
	return c.next() >= 0
}

// waitBehind waits until the session holds every request up to Seq upTo
// and no FLUSH the relay answered itself among them is left with go-fuse,
// or until deadline. It reports whether that happened.
func (c *channel) waitBehind(upTo uint64, deadline time.Time) bool {
	stop := time.AfterFunc(time.Until(deadline), func() {
		c.qmu.Lock()
		c.qcond.Broadcast()
		c.qmu.Unlock()
	})
	defer stop.Stop()
	c.qmu.Lock()
	defer c.qmu.Unlock()
	for {
		left := c.recvSeq < upTo
		for _, b := range c.behind {
			if b.seq <= upTo {
				left = true
				break
			}
		}
		if !left {
			return true
		}
		if c.qclosed || !time.Now().Before(deadline) {
			return false
		}
		c.qcond.Wait()
	}
}
