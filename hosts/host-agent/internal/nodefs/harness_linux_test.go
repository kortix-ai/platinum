package nodefs

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/internal/nodefsrelay"
	"golang.org/x/sys/unix"
)

// The tests mount real FUSE file systems: each "guest" is a FUSE mount in
// this kernel, relayed by the real guest relay over an AF_UNIX
// SOCK_SEQPACKET socketpair (the same message semantics as vsock seqpacket)
// to a Session. They need root and /dev/fuse, i.e. a privileged container:
//
//	docker run --rm --privileged --device /dev/fuse -v "$PWD":/src \
//	  -w /src/hosts/host-agent golang:1 go test ./internal/nodefs/ -v

func needFuse(t testing.TB) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount FUSE")
	}
	if _, err := os.Stat("/dev/fuse"); err != nil {
		t.Skip("needs /dev/fuse")
	}
}

// guest is one mounted session.
type guest struct {
	mnt   string
	sess  *Session
	relay *nodefsrelay.Relay
}

func (g *guest) path(p string) string { return filepath.Join(g.mnt, p) }

var guestSeq int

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

// mountGuest serves opts over a fresh socketpair and mounts it.
func mountGuest(t testing.TB, hub *Hub, opts Options) *guest {
	t.Helper()
	if os.Getenv("NODEFS_DEBUG") != "" {
		opts.Debug = true
		guestSeq++
		opts.Logger = log.New(debugRing, fmt.Sprintf("[g%d] ", guestSeq), log.Lmicroseconds)
	}
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	mnt, err := os.MkdirTemp("", "nodefs-mnt-")
	if err != nil {
		t.Fatal(err)
	}
	type res struct {
		s   *Session
		err error
	}
	ch := make(chan res, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	go func() {
		s, err := hub.Serve(ctx, fds[0], opts)
		ch <- res{s, err}
	}()
	r, err := nodefsrelay.Mount(fds[1], nodefsrelay.Options{Target: mnt})
	if err != nil {
		t.Fatal(err)
	}
	got := <-ch
	if got.err != nil {
		r.Close()
		t.Fatal(got.err)
	}
	g := &guest{mnt: mnt, sess: got.s, relay: r}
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
	hub := NewHub()
	return root, mountGuest(t, hub, opts), mountGuest(t, hub, opts)
}

// TestGuestRelayCopyIsCurrent keeps the test copy of the guest relay
// identical to the one invm-agent ships.
func TestGuestRelayCopyIsCurrent(t *testing.T) {
	ours, err := os.ReadFile("internal/nodefsrelay/relay_linux.go")
	if err != nil {
		t.Fatal(err)
	}
	theirs, err := os.ReadFile("../../../invm-agent/internal/nodefsrelay/relay_linux.go")
	if os.IsNotExist(err) {
		t.Skip("invm-agent is not in this checkout")
	}
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(ours, theirs) {
		t.Fatal("internal/nodefsrelay/relay_linux.go differs from hosts/invm-agent/internal/nodefsrelay/relay_linux.go; copy it over")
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
