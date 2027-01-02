package nodefs

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/internal/nodefsrelay"
	"golang.org/x/sys/unix"
)

// The tests mount real FUSE file systems: each "guest" is a FUSE mount in
// this kernel, relayed by the real guest relay over an AF_UNIX SOCK_STREAM
// socketpair (the same byte-stream semantics as Cloud Hypervisor's hybrid
// vsock, whose host end is a unix stream socket) to a Session. They need
// root and /dev/fuse (a VM, or a container with --device /dev/fuse and
// CAP_SYS_ADMIN):
//
//	go test ./internal/nodefs/... -count=1
//
// Every mount a test makes is its own: aborts and unmounts only ever touch
// the fusectl connection of a mount the test created.

func needFuse(t testing.TB) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount FUSE")
	}
	if _, err := os.Stat("/dev/fuse"); err != nil {
		t.Skip("needs /dev/fuse")
	}
}

// grants is the test authorizer's table: peer label -> attachments.
var grants sync.Map

func testAuthorize(peer string) ([]Attachment, error) {
	v, ok := grants.Load(peer)
	if !ok {
		return nil, nil
	}
	return v.([]Attachment), nil
}

// newTestHub is a hub whose authorizer is the grants table.
func newTestHub(cfg ...Config) *Hub {
	var c Config
	if len(cfg) > 0 {
		c = cfg[0]
	}
	c.Authorize = testAuthorize
	return NewHub(c)
}

// guest is one mounted session.
type guest struct {
	mnt   string
	sess  *Session
	relay *nodefsrelay.Relay
	peer  string
	link  *link
}

func (g *guest) path(p string) string { return filepath.Join(g.mnt, p) }

// link is a guest's transport: every Dial makes a fresh stream socketpair
// and serves its host end. Tests cut it (kill) or refuse new connections
// (down) to play a lost vsock.
type link struct {
	hub   *Hub
	peer  string
	down  atomic.Bool
	dials atomic.Uint64

	mu     sync.Mutex
	srv    int // dup of the host end of the current connection, for kill
	cli    int // dup of the guest end
	dialed bool
	first  chan *Session
}

func streamPair() (net.Conn, net.Conn, error) { return streamPairConns() }

// stacks returns every goroutine's stack, for a test that found a hang.
func stacks() string {
	buf := make([]byte, 8<<20)
	return string(buf[:runtime.Stack(buf, true)])
}

// streamPairFds also returns a dup of each end: shutdown(2) on one cuts
// the connection whatever the end's owner did with its own fd.
func streamPairFds() (net.Conn, net.Conn, int, int, error) {
	srv, cli, err := streamPairConns()
	if err != nil {
		return nil, nil, -1, -1, err
	}
	dup := func(c net.Conn) int {
		f, err := c.(*net.UnixConn).File()
		if err != nil {
			return -1
		}
		defer f.Close()
		d, _ := unix.FcntlInt(f.Fd(), unix.F_DUPFD_CLOEXEC, 0)
		return d
	}
	return srv, cli, dup(srv), dup(cli), nil
}

func streamPairConns() (net.Conn, net.Conn, error) {
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, nil, err
	}
	conns := make([]net.Conn, 2)
	for i, fd := range fds {
		f := os.NewFile(uintptr(fd), "nodefs-link")
		c, err := net.FileConn(f)
		f.Close()
		if err != nil {
			return nil, nil, err
		}
		conns[i] = c
	}
	return conns[0], conns[1], nil
}

func (l *link) dial(ctx context.Context) (net.Conn, error) {
	if l.down.Load() {
		return nil, errors.New("link down")
	}
	srv, cli, sfd, cfd, err := streamPairFds()
	if err != nil {
		return nil, err
	}
	l.mu.Lock()
	if l.dialed {
		unix.Close(l.srv)
		unix.Close(l.cli)
	}
	l.srv, l.cli, l.dialed = sfd, cfd, true
	l.dials.Add(1) // after the fds: a kill that saw this dial cuts this connection
	l.mu.Unlock()
	if dialWrap != nil {
		cli = dialWrap(cli)
	}
	go func() {
		s, err := l.hub.ServeConn(context.Background(), srv, l.peer)
		if err == nil {
			select {
			case l.first <- s:
			default:
			}
		}
	}()
	return cli, nil
}

// kill cuts the current connection from the host side or the guest side.
func (l *link) kill(guestSide bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.dialed {
		return
	}
	fd := l.srv
	if guestSide {
		fd = l.cli
	}
	// SHUT_RD or SHUT_WR alone also happens to a real transport; RDWR is
	// the common case.
	unix.Shutdown(fd, unix.SHUT_RDWR)
}

var guestSeq atomic.Uint64

// debugRing keeps the last lines of NODEFS_DEBUG request logs, printed by
// dumpDebug when a test fails (logging every request live changes timing
// enough to hide races).
var debugRing = &ring{}

type ring struct {
	mu    sync.Mutex
	lines []string
}

func (r *ring) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.lines = append(r.lines, string(p))
	if len(r.lines) > 400 {
		r.lines = r.lines[len(r.lines)-400:]
	}
	return len(p), nil
}

func dumpDebug(t testing.TB) {
	debugRing.mu.Lock()
	defer debugRing.mu.Unlock()
	for _, l := range debugRing.lines {
		t.Log(strings.TrimRight(l, "\n"))
	}
}

// mountGuest grants opts to a new peer and mounts it through the relay.
func mountGuest(t testing.TB, hub *Hub, opts Options) *guest {
	t.Helper()
	return mountGuestWith(t, hub, opts, nodefsrelay.Options{})
}

func mountGuestWith(t testing.TB, hub *Hub, opts Options, ro nodefsrelay.Options) *guest {
	t.Helper()
	n := guestSeq.Add(1)
	if os.Getenv("NODEFS_DEBUG") != "" {
		opts.Debug = true
		opts.Logger = log.New(debugRing, fmt.Sprintf("[g%d] ", n), log.Lmicroseconds)
		t.Cleanup(func() {
			if t.Failed() {
				dumpDebug(t)
			}
		})
	}
	peer := fmt.Sprintf("/jail/g%d/vsock.sock_18050", n)
	att := Attachment{ID: fmt.Sprintf("att-%d", n), Options: opts}
	grants.Store(peer, []Attachment{att})
	t.Cleanup(func() { grants.Delete(peer) })

	mnt, err := os.MkdirTemp("", "nodefs-mnt-")
	if err != nil {
		t.Fatal(err)
	}
	l := &link{hub: hub, peer: peer, first: make(chan *Session, 1)}
	ro.Target = mnt
	ro.Attachment = att.ID
	ro.Dial = l.dial
	r, err := nodefsrelay.Mount(ro)
	if err != nil {
		os.Remove(mnt)
		t.Fatal(err)
	}
	watchMount(t, mnt)
	var sess *Session
	select {
	case sess = <-l.first:
	case <-time.After(10 * time.Second):
		r.Close()
		t.Fatal("no session")
	}
	g := &guest{mnt: mnt, sess: sess, relay: r, peer: peer, link: l}
	t.Cleanup(func() {
		g.relay.Close()
		g.sess.Close()
		select {
		case <-g.sess.Done():
		case <-time.After(10 * time.Second):
			t.Errorf("session for %s did not stop", mnt)
		}
		os.Remove(mnt)
	})
	return g
}

// pair mounts two guests on one fresh host root.
func pair(t testing.TB, opts Options) (root string, a, b *guest) {
	t.Helper()
	needFuse(t)
	root = t.TempDir()
	if opts.Root == "" {
		opts.Root = root
	}
	hub := newTestHub()
	return root, mountGuest(t, hub, opts), mountGuest(t, hub, opts)
}

// TestGuestRelayCopyIsCurrent keeps the test copy of the guest relay, and
// host-agent's copy of the wire format, identical to what invm-agent ships
// (up to the module path of the nodefswire import).
func TestGuestRelayCopyIsCurrent(t *testing.T) {
	for _, c := range []struct{ ours, theirs string }{
		{"internal/nodefsrelay/relay_linux.go", "../../../invm-agent/internal/nodefsrelay/relay_linux.go"},
		{"internal/nodefsrelay/lease_linux.go", "../../../invm-agent/internal/nodefsrelay/lease_linux.go"},
		{"internal/nodefsrelay/readorder_linux.go", "../../../invm-agent/internal/nodefsrelay/readorder_linux.go"},
		{"internal/nodefsrelay/writebehind_linux.go", "../../../invm-agent/internal/nodefsrelay/writebehind_linux.go"},
		{"internal/nodefsrelay/ownwrites_linux.go", "../../../invm-agent/internal/nodefsrelay/ownwrites_linux.go"},
		{"internal/nodefsrelay/sizes_linux.go", "../../../invm-agent/internal/nodefsrelay/sizes_linux.go"},
		{"nodefswire/wire.go", "../../../invm-agent/internal/nodefswire/wire.go"},
	} {
		ours, err := os.ReadFile(c.ours)
		if err != nil {
			t.Fatal(err)
		}
		theirs, err := os.ReadFile(c.theirs)
		if os.IsNotExist(err) {
			t.Skip("invm-agent is not in this checkout")
		}
		if err != nil {
			t.Fatal(err)
		}
		theirs = bytes.ReplaceAll(theirs,
			[]byte("github.com/kortix-ai/platinum/hosts/invm-agent/internal/nodefswire"),
			[]byte("github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"))
		if !bytes.Equal(ours, theirs) {
			t.Errorf("%s differs from %s; copy it over (rewriting the nodefswire import)", c.ours, c.theirs)
		}
	}
}

// File I/O on a mount goes through these, never os.Open*: Go registers
// every file it opens with epoll, and for a FUSE file that epoll_ctl is a
// FUSE POLL request made from runtime code that cannot be preempted. In a
// process that is also the server, a GC stop-the-world landing during it
// waits for that thread, and the server goroutines that would answer the
// POLL are stopped: the test deadlocks. A guest program talks to a server on
// another machine, so production never meets this.

func openFd(p string, flags int, perm uint32) (int, error) {
	return unix.Open(p, flags|unix.O_CLOEXEC, perm)
}

// openFile is os.OpenFile without that: Go does not poll a file it did not
// open itself, if reads of it block.
func openFile(t *testing.T, p string, flags int) *os.File {
	t.Helper()
	return os.NewFile(uintptr(mustOpen(t, p, flags)), p)
}

func readFile(p string) ([]byte, error) {
	fd, err := openFd(p, unix.O_RDONLY, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: p, Err: err}
	}
	defer unix.Close(fd)
	return readAllFd(fd, p)
}

func readAllFd(fd int, p string) ([]byte, error) {
	var out []byte
	buf := make([]byte, 128<<10)
	for {
		n, err := unix.Read(fd, buf)
		if err == unix.EINTR {
			continue
		}
		if err != nil {
			return out, &os.PathError{Op: "read", Path: p, Err: err}
		}
		if n == 0 {
			return out, nil
		}
		out = append(out, buf[:n]...)
	}
}

func writeFile(p string, data []byte, perm uint32) error {
	fd, err := openFd(p, unix.O_WRONLY|unix.O_CREAT|unix.O_TRUNC, perm)
	if err != nil {
		return &os.PathError{Op: "open", Path: p, Err: err}
	}
	if err := writeAllFd(fd, data); err != nil {
		unix.Close(fd)
		return &os.PathError{Op: "write", Path: p, Err: err}
	}
	return unix.Close(fd)
}

func writeAllFd(fd int, data []byte) error {
	for len(data) > 0 {
		n, err := unix.Write(fd, data)
		if err == unix.EINTR {
			continue
		}
		if err != nil {
			return err
		}
		data = data[n:]
	}
	return nil
}
