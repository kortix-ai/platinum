package nodefsrelay

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/invm-agent/internal/nodefswire"
	"golang.org/x/sys/unix"
)

// These tests mount a real FUSE file system, so they need root and
// /dev/fuse. The server end is a stub that speaks the framing and just
// enough FUSE to answer INIT, the root's GETATTR and (when told to) LOOKUP:
// what is under test is the relay, not a file system.

func needFuse(t *testing.T) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount FUSE")
	}
	if _, err := os.Stat("/dev/fuse"); err != nil {
		t.Skip("needs /dev/fuse")
	}
}

const (
	opForget  = 2
	opInit    = 26
	opBForget = 42
	inHdrLen  = 40
	outHdrLen = 16
)

// stub is a one-session server. Its state survives connections, as a real
// session does.
type stub struct {
	mu       sync.Mutex
	conn     net.Conn
	sendSeq  uint64
	recvSeq  uint64
	sent     map[uint64][]byte // replies by seq, for resends
	answer   bool              // answer LOOKUP (else swallow it)
	lookups  chan uint64       // uniques of LOOKUPs received
	refuse   bool              // Reject every resume
	down     bool              // refuse to connect at all
	sessions int
	conns    int
	answers  chan int                                      // the connection each answer of the kernel to a question came on
	file     func(op uint32, unique uint64, p []byte) bool // answers a request itself, or says no
}

func newStub() *stub {
	return &stub{sent: make(map[uint64][]byte), lookups: make(chan uint64, 16), answers: make(chan int, 16)}
}

func (s *stub) dial(ctx context.Context) (net.Conn, error) {
	s.mu.Lock()
	down := s.down
	s.mu.Unlock()
	if down {
		return nil, errors.New("down")
	}
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	var conns [2]net.Conn
	for i, fd := range fds {
		f := os.NewFile(uintptr(fd), "")
		conns[i], _ = net.FileConn(f)
		f.Close()
	}
	go s.serve(conns[0])
	return conns[1], nil
}

func (s *stub) serve(c net.Conn) {
	buf := make([]byte, nodefswire.MaxPayload)
	h, p, err := nodefswire.ReadFrame(c, buf)
	if err != nil || h.Type != nodefswire.Hello {
		c.Close()
		return
	}
	m, _ := nodefswire.DecodeHello(p)
	s.mu.Lock()
	if m.Session != 0 && s.refuse {
		s.mu.Unlock()
		c.Write(nodefswire.AppendFrame(nil, nodefswire.Reject, 0, 0, nodefswire.EncodeReject(nodefswire.RejectUnknownSession, "")))
		c.Close()
		return
	}
	if m.Session == 0 {
		s.sessions++
	}
	if s.conn != nil {
		s.conn.Close()
	}
	s.conn = c
	s.conns++
	w := nodefswire.WelcomeMsg{Session: 7, Epoch: 1, Resumed: m.Session != 0}
	c.Write(nodefswire.AppendFrame(nil, nodefswire.Welcome, 0, s.recvSeq, w.Encode()))
	for seq := m.Recv + 1; seq <= s.sendSeq; seq++ {
		c.Write(nodefswire.AppendFrame(nil, nodefswire.Reply, seq, s.recvSeq, s.sent[seq]))
	}
	s.mu.Unlock()
	for {
		h, p, err := nodefswire.ReadFrame(c, buf)
		if err != nil {
			return
		}
		if h.Type != nodefswire.Request {
			continue
		}
		s.mu.Lock()
		if h.Seq <= s.recvSeq {
			s.mu.Unlock()
			continue
		}
		s.recvSeq = h.Seq
		s.mu.Unlock()
		s.handle(append([]byte(nil), p...))
	}
}

func (s *stub) reply(unique uint64, errno syscall.Errno, body []byte) {
	msg := make([]byte, outHdrLen+len(body))
	binary.LittleEndian.PutUint32(msg[0:], uint32(len(msg)))
	e := int32(errno)
	binary.LittleEndian.PutUint32(msg[4:], uint32(-e))
	binary.LittleEndian.PutUint64(msg[8:], unique)
	copy(msg[outHdrLen:], body)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sendSeq++
	s.sent[s.sendSeq] = msg
	if s.conn != nil {
		s.conn.Write(nodefswire.AppendFrame(nil, nodefswire.Reply, s.sendSeq, s.recvSeq, msg))
	}
}

func (s *stub) handle(p []byte) {
	op := binary.LittleEndian.Uint32(p[4:])
	unique := binary.LittleEndian.Uint64(p[8:])
	if s.file != nil && s.file(op, unique, p) {
		return
	}
	switch op {
	case opInit:
		out := make([]byte, 64)
		binary.LittleEndian.PutUint32(out[0:], 7)  // major
		binary.LittleEndian.PutUint32(out[4:], 31) // minor
		binary.LittleEndian.PutUint32(out[8:], 128<<10)
		binary.LittleEndian.PutUint32(out[12:], 1|1<<5|1<<22) // FUSE_ASYNC_READ, FUSE_BIG_WRITES, FUSE_MAX_PAGES
		binary.LittleEndian.PutUint16(out[16:], 16)           // max_background
		binary.LittleEndian.PutUint16(out[18:], 12)           // congestion_threshold
		binary.LittleEndian.PutUint32(out[20:], MaxWrite)     // max_write
		binary.LittleEndian.PutUint32(out[24:], 1)            // time_gran
		binary.LittleEndian.PutUint16(out[28:], MaxWrite/4096)
		s.reply(unique, 0, out)
	case opGetattr:
		out := make([]byte, 16+88)
		binary.LittleEndian.PutUint64(out[16+0:], 1)                      // ino
		binary.LittleEndian.PutUint32(out[16+60:], syscall.S_IFDIR|0o755) // mode
		binary.LittleEndian.PutUint32(out[16+64:], 2)                     // nlink
		s.reply(unique, 0, out)
	case opLookup:
		select {
		case s.lookups <- unique:
		default:
		}
		s.mu.Lock()
		answer := s.answer
		s.mu.Unlock()
		if answer {
			s.reply(unique, syscall.ENOENT, nil)
		}
	case opNotifyReply:
		s.mu.Lock()
		s.answers <- s.conns
		s.mu.Unlock()
	case opForget, opBForget:
	default:
		s.reply(unique, syscall.ENOSYS, nil)
	}
}

func (s *stub) cut() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn != nil {
		s.conn.Close()
		s.conn = nil
	}
}

func mountStub(t *testing.T, window time.Duration) (*Relay, *stub, string) {
	t.Helper()
	return mountOn(t, newStub(), window)
}

func mountOn(t *testing.T, s *stub, window time.Duration) (*Relay, *stub, string) {
	t.Helper()
	mnt := filepath.Join(t.TempDir(), "mnt")
	if err := os.Mkdir(mnt, 0o755); err != nil {
		t.Fatal(err)
	}
	r, err := Mount(Options{Target: mnt, Attachment: "a", Dial: s.dial, ReconnectWindow: window})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	return r, s, mnt
}

func TestRelayCarriesRequestsBothWays(t *testing.T) {
	needFuse(t)
	r, _, mnt := mountStub(t, 0)
	fi, err := os.Stat(mnt)
	if err != nil {
		t.Fatalf("stat through the relay: %v", err)
	}
	if !fi.IsDir() {
		t.Fatalf("root is %v, want a directory", fi.Mode())
	}
	if r.connID == 0 {
		t.Fatalf("no fusectl id found for %s", mnt)
	}
}

// A request in flight when the connection drops is answered after the
// relay reconnects: it was resent, and the caller only waited.
func TestRelayResendsAcrossAReconnect(t *testing.T) {
	needFuse(t)
	r, s, mnt := mountStub(t, 10*time.Second)
	if _, err := os.Stat(mnt); err != nil {
		t.Fatal(err)
	}
	errc := make(chan error, 1)
	go func() {
		_, err := os.Stat(filepath.Join(mnt, "x"))
		errc <- err
	}()
	select {
	case <-s.lookups:
	case <-time.After(5 * time.Second):
		t.Fatal("LOOKUP never reached the server")
	}
	// The stub "lost" the request with the connection: forget that it was
	// received, so the relay must send it again.
	s.mu.Lock()
	s.recvSeq--
	s.answer = true
	s.mu.Unlock()
	s.cut()
	select {
	case err := <-errc:
		if !errors.Is(err, syscall.ENOENT) {
			t.Fatalf("stat across the reconnect: %v, want ENOENT", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("stat still waiting 5s after the connection came back")
	}
	if r.Reconnects() == 0 {
		t.Fatal("relay did not reconnect")
	}
	if s.sessions != 1 {
		t.Fatalf("%d sessions opened, want 1 (resumed)", s.sessions)
	}
}

// A server that stays away past the window aborts the mount: pending and
// later callers get ENOTCONN, never a hang.
func TestRelayAbortsAfterTheReconnectWindow(t *testing.T) {
	needFuse(t)
	r, s, mnt := mountStub(t, 300*time.Millisecond)
	if _, err := os.Stat(mnt); err != nil {
		t.Fatal(err)
	}
	errc := make(chan error, 1)
	go func() {
		_, err := os.Stat(filepath.Join(mnt, "never-answered"))
		errc <- err
	}()
	select {
	case <-s.lookups:
	case <-time.After(5 * time.Second):
		t.Fatal("LOOKUP never reached the server")
	}
	s.mu.Lock()
	s.down = true
	s.mu.Unlock()
	s.cut()
	select {
	case err := <-errc:
		if !errors.Is(err, syscall.ENOTCONN) && !errors.Is(err, syscall.ECONNABORTED) {
			t.Fatalf("pending stat: %v, want ENOTCONN", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("pending stat still waiting 5s after the window")
	}
	select {
	case <-r.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("relay did not stop")
	}
	if _, err := os.Stat(filepath.Join(mnt, "later")); !errors.Is(err, syscall.ENOTCONN) {
		t.Fatalf("stat after the abort: %v, want ENOTCONN", err)
	}
}

// A server that no longer has the session refuses the resume: the relay
// aborts at once instead of retrying for the window.
func TestRelayAbortsWhenTheServerRefusesTheResume(t *testing.T) {
	needFuse(t)
	r, s, mnt := mountStub(t, time.Minute)
	if _, err := os.Stat(mnt); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	s.refuse = true
	s.mu.Unlock()
	s.cut()
	select {
	case <-r.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("relay kept retrying a refused session")
	}
	var rej *RejectedError
	if !errors.As(r.Err(), &rej) || rej.Code != nodefswire.RejectUnknownSession {
		t.Fatalf("Err = %v, want an unknown-session rejection", r.Err())
	}
	if _, err := os.Stat(filepath.Join(mnt, "x")); !errors.Is(err, syscall.ENOTCONN) && !errors.Is(err, syscall.ECONNABORTED) {
		t.Fatalf("stat after the refusal: %v, want ENOTCONN", err)
	}
}

func TestRelayCloseUnmounts(t *testing.T) {
	needFuse(t)
	r, _, mnt := mountStub(t, 0)
	if _, err := os.Stat(mnt); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { r.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Close hung")
	}
	if !errors.Is(r.Err(), ErrClosed) {
		t.Fatalf("Err = %v, want ErrClosed", r.Err())
	}
	if id := connIDOf(mnt); id != 0 {
		t.Fatalf("%s is still a FUSE mount after Close", mnt)
	}
}

// Close comes while the relay reconnects: the connection that is there a moment
// later must not keep it.
func TestRelayCloseWhileItReconnects(t *testing.T) {
	dev, err := unix.Open("/dev/null", unix.O_RDONLY|unix.O_CLOEXEC, 0) // no mount: root is not needed
	if err != nil {
		t.Fatal(err)
	}
	s := newStub()
	r := &Relay{target: t.TempDir(), session: 7, dev: dev, done: make(chan struct{}), notes: make(chan []byte, 1), ackKick: make(chan struct{}, 1)}
	r.leaseInit()
	r.wb.init()
	dialing, failed := make(chan struct{}), make(chan struct{})
	r.opts = Options{HandshakeTimeout: 10 * time.Second, ReconnectWindow: 10 * time.Second, Dial: func(ctx context.Context) (net.Conn, error) {
		close(dialing)
		<-failed
		return s.dial(ctx)
	}}
	lost, server := net.Pipe()
	server.Close()
	r.wg.Add(1)
	go r.supervise(lost)
	<-dialing
	r.fail(ErrClosed) // Close's first step: it finds no connection to close
	close(failed)
	closed := make(chan struct{})
	go func() { r.Close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("Close still waits, though the relay has nothing left to do")
	}
}

func TestMountFailsWhenTheServerRefuses(t *testing.T) {
	mnt := t.TempDir()
	dial := func(ctx context.Context) (net.Conn, error) {
		a, b := net.Pipe()
		go func() {
			nodefswire.ReadFrame(a, make([]byte, nodefswire.MaxPayload))
			a.Write(nodefswire.AppendFrame(nil, nodefswire.Reject, 0, 0, nodefswire.EncodeReject(nodefswire.RejectUnauthorized, "no")))
			a.Close()
		}()
		return b, nil
	}
	_, err := Mount(Options{Target: mnt, Attachment: "a", Dial: dial})
	var rej *RejectedError
	if !errors.As(err, &rej) || rej.Code != nodefswire.RejectUnauthorized {
		t.Fatalf("Mount = %v, want an unauthorized rejection", err)
	}
}

func TestUnescapeMountinfo(t *testing.T) {
	if got := unescapeMountinfo(`/a\040b\134c`); got != `/a b\c` {
		t.Fatalf("got %q", got)
	}
}

func TestFrameRoundTrip(t *testing.T) {
	m := nodefswire.HelloMsg{Session: 9, Recv: 4, Attachment: "vol/x"}
	m.Token[3] = 1
	got, err := nodefswire.DecodeHello(m.Encode())
	if err != nil || got != m {
		t.Fatalf("hello round trip: %+v, %v", got, err)
	}
	fr := nodefswire.AppendFrame(nil, nodefswire.Request, 5, 3, []byte("abc"))
	h, p, err := nodefswire.ReadFrame(bytesReader(fr), make([]byte, nodefswire.MaxPayload))
	if err != nil || h.Seq != 5 || h.Ack != 3 || string(p) != "abc" {
		t.Fatalf("frame round trip: %+v %q %v", h, p, err)
	}
}

type byteReader struct{ b []byte }

func bytesReader(b []byte) *byteReader { return &byteReader{b} }

func (r *byteReader) Read(p []byte) (int, error) {
	if len(r.b) == 0 {
		return 0, errors.New("eof")
	}
	n := copy(p, r.b)
	r.b = r.b[n:]
	return n, nil
}
