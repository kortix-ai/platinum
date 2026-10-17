package nodefsrelay

import (
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// These tests mount a real FUSE file system, so they need root and
// /dev/fuse (a privileged container). The server end is a stub that speaks
// just enough FUSE to answer INIT and the root's GETATTR: what is under
// test is the relay, not a file system.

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
	opLookup  = 1
	opForget  = 2
	opGetattr = 3
	opInit    = 26
	opBForget = 42
	inHdrLen  = 40
	outHdrLen = 16
)

type stub struct {
	fd      int
	lookups chan struct{}
}

func (s *stub) reply(unique uint64, errno syscall.Errno, body []byte) {
	msg := make([]byte, outHdrLen+len(body))
	binary.LittleEndian.PutUint32(msg[0:], uint32(len(msg)))
	binary.LittleEndian.PutUint32(msg[4:], uint32(-int32(errno)))
	binary.LittleEndian.PutUint64(msg[8:], unique)
	copy(msg[outHdrLen:], body)
	unix.Write(s.fd, msg)
}

// serve answers INIT and root GETATTR, swallows LOOKUP (the "server is
// stuck" case) and refuses anything else.
func (s *stub) serve() {
	buf := make([]byte, bufSize)
	for {
		n, err := unix.Read(s.fd, buf)
		if err != nil || n < inHdrLen {
			return
		}
		op := binary.LittleEndian.Uint32(buf[4:])
		unique := binary.LittleEndian.Uint64(buf[8:])
		switch op {
		case opInit:
			out := make([]byte, 64)
			binary.LittleEndian.PutUint32(out[0:], 7)  // major
			binary.LittleEndian.PutUint32(out[4:], 31) // minor
			binary.LittleEndian.PutUint32(out[8:], 128<<10)
			binary.LittleEndian.PutUint16(out[16:], 16)       // max_background
			binary.LittleEndian.PutUint16(out[18:], 12)       // congestion_threshold
			binary.LittleEndian.PutUint32(out[20:], MaxWrite) // max_write
			binary.LittleEndian.PutUint32(out[24:], 1)        // time_gran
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
			case s.lookups <- struct{}{}:
			default:
			}
		case opForget, opBForget:
		default:
			s.reply(unique, syscall.ENOSYS, nil)
		}
	}
}

func mountStub(t *testing.T) (*Relay, *stub, string) {
	t.Helper()
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	mnt := filepath.Join(t.TempDir(), "mnt")
	if err := os.Mkdir(mnt, 0o755); err != nil {
		t.Fatal(err)
	}
	s := &stub{fd: fds[0], lookups: make(chan struct{}, 1)}
	go s.serve()
	r, err := Mount(fds[1], Options{Target: mnt})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close(); unix.Close(fds[0]) })
	return r, s, mnt
}

func TestRelayCarriesRequestsBothWays(t *testing.T) {
	needFuse(t)
	r, _, mnt := mountStub(t)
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

// A server that goes away while a request is in flight must fail that
// request and every later one; it must never leave the caller waiting.
func TestRelayAbortsWhenTheChannelDrops(t *testing.T) {
	needFuse(t)
	r, s, mnt := mountStub(t)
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
	// The host end dies with the request pending. (Shutdown, not Close: a
	// close does not wake the stub thread blocked in read on it, which
	// keeps the socket alive.)
	unix.Shutdown(s.fd, unix.SHUT_RDWR)

	select {
	case err := <-errc:
		if !errors.Is(err, syscall.ENOTCONN) && !errors.Is(err, syscall.ECONNABORTED) {
			t.Fatalf("pending stat: %v, want ENOTCONN", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("pending stat still waiting 5s after the channel dropped")
	}
	select {
	case <-r.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("relay did not stop")
	}
	if _, err := os.Stat(filepath.Join(mnt, "later")); !errors.Is(err, syscall.ENOTCONN) {
		t.Fatalf("stat after the drop: %v, want ENOTCONN", err)
	}
}

func TestRelayCloseUnmounts(t *testing.T) {
	needFuse(t)
	r, _, mnt := mountStub(t)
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

func TestUnescapeMountinfo(t *testing.T) {
	if got := unescapeMountinfo(`/a\040b\134c`); got != `/a b\c` {
		t.Fatalf("got %q", got)
	}
}
