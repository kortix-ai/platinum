package nodefs

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

// One guest cannot hold more than MaxHandlesPerPeer host fds open: past it
// open, create and opendir answer EMFILE, and closing one frees its slot.
// Without the bound a guest opening files until its own limit ran out
// exhausted host-agent's fd limit, which every guest on the host shares.
func TestAGuestCannotOpenMoreHandlesThanItsShare(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	const max = 8
	for i := 0; i < max+2; i++ {
		if err := os.WriteFile(filepath.Join(root, fmt.Sprintf("f%d", i)), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	os.Mkdir(filepath.Join(root, "d"), 0o755)
	hub := newTestHub(Config{MaxHandlesPerPeer: max})
	g := mountGuest(t, hub, Options{Root: root})
	other := mountGuest(t, hub, Options{Root: root})

	var fds []int
	defer func() {
		for _, fd := range fds {
			unix.Close(fd)
		}
	}()
	for i := 0; i < max; i++ {
		fd, err := unix.Open(g.path(fmt.Sprintf("f%d", i)), unix.O_RDONLY, 0)
		if err != nil {
			t.Fatalf("open %d of %d: %v", i+1, max, err)
		}
		fds = append(fds, fd)
	}
	if fd, err := unix.Open(g.path(fmt.Sprintf("f%d", max)), unix.O_RDONLY, 0); !errors.Is(err, unix.EMFILE) {
		unix.Close(fd)
		t.Fatalf("open past the bound: %v, want EMFILE", err)
	}
	if fd, err := unix.Open(g.path("new"), unix.O_RDWR|unix.O_CREAT|unix.O_EXCL, 0o644); !errors.Is(err, unix.EMFILE) {
		unix.Close(fd)
		t.Fatalf("create past the bound: %v, want EMFILE", err)
	}
	if _, err := os.Stat(filepath.Join(root, "new")); !os.IsNotExist(err) {
		t.Fatalf("a refused create left the file on the host: %v", err)
	}
	if fd, err := unix.Open(g.path("d"), unix.O_RDONLY|unix.O_DIRECTORY, 0); !errors.Is(err, unix.EMFILE) {
		unix.Close(fd)
		t.Fatalf("opendir past the bound: %v, want EMFILE", err)
	}
	// another guest has its own share
	fd, err := unix.Open(other.path("f0"), unix.O_RDONLY, 0)
	if err != nil {
		t.Fatalf("another guest's open: %v", err)
	}
	unix.Close(fd)
	// a closed handle frees its slot (RELEASE is asynchronous: retry briefly)
	unix.Close(fds[0])
	fds = fds[1:]
	deadline := time.Now().Add(5 * time.Second)
	for {
		fd, err := unix.Open(g.path(fmt.Sprintf("f%d", max)), unix.O_RDONLY, 0)
		if err == nil {
			fds = append(fds, fd)
			break
		}
		if !errors.Is(err, unix.EMFILE) || time.Now().After(deadline) {
			t.Fatalf("open after a close: %v", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	// the count follows the session: ended, its handles are given back
	for _, fd := range fds {
		unix.Close(fd)
	}
	fds = nil
	g.relay.Close()
	g.sess.Close()
	<-g.sess.Done()
	if n := hub.peerHandles(g.peer).Load(); n != 0 {
		t.Fatalf("handles counted after the session ended: %d", n)
	}
}

// rawSession opens a session of peer on att over a fresh stream pair and
// answers its INIT; the returned conn is the guest's end.
func rawSession(t *testing.T, hub *Hub, peer, att string) (*Session, net.Conn, error) {
	t.Helper()
	srv, cli, err := streamPair()
	if err != nil {
		t.Fatal(err)
	}
	type res struct {
		s   *Session
		err error
	}
	ch := make(chan res, 1)
	go func() {
		s, err := hub.ServeConn(context.Background(), srv, peer)
		ch <- res{s, err}
	}()
	if h, _ := hello(t, cli, nodefswire.HelloMsg{Attachment: att}); h.Type != nodefswire.Welcome {
		cli.Close()
		return nil, nil, (<-ch).err
	}
	r := <-ch
	if r.err != nil {
		cli.Close()
		return nil, nil, r.err
	}
	c := &rawClient{t: t, conn: cli, buf: make([]byte, nodefswire.MaxPayload)}
	init := make([]byte, 64)
	binary.LittleEndian.PutUint32(init[0:], 7)
	binary.LittleEndian.PutUint32(init[4:], 38)
	binary.LittleEndian.PutUint32(init[8:], 128<<10)
	if errno, _ := c.call(rawInit, 0, init); errno != 0 {
		t.Fatalf("INIT: %v", errno)
	}
	t.Cleanup(func() {
		cli.Close()
		r.s.Close()
		<-r.s.Done()
	})
	return r.s, cli, nil
}

func peerSessions(h *Hub, peer string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, s := range h.sessions {
		if s.peer == peer {
			n++
		}
	}
	return n
}

// A guest that connects and drops in a loop leaves a waiting (then
// dormant) session behind each time, each holding its root fd and socket
// pair for DormantTTL. MaxSessionsPerPeer bounds them: a new session ends
// the peer's oldest detached one, and is refused only when every session
// the peer holds is attached.
func TestAGuestCannotPileUpSessions(t *testing.T) {
	root := t.TempDir()
	hub := newTestHub(Config{MaxSessionsPerPeer: 2, HandshakeTimeout: 200 * time.Millisecond})
	peer, id := grantRaw(t, Options{Root: root})

	s1, c1, err := rawSession(t, hub, peer, id)
	if err != nil {
		t.Fatal(err)
	}
	s2, c2, err := rawSession(t, hub, peer, id)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond) // past the handshake grace
	// both attached: a third is refused, and neither is ended
	if _, _, err := rawSession(t, hub, peer, id); !errors.Is(err, ErrTooManySessions) {
		t.Fatalf("a third session with both attached: %v, want ErrTooManySessions", err)
	}
	select {
	case <-s1.Done():
		t.Fatal("an attached session was ended")
	default:
	}
	// the guest drops both: the next sessions end the oldest detached first
	c1.Close()
	c2.Close()
	for deadline := time.Now().Add(5 * time.Second); s1.Attached() || s2.Attached(); {
		if time.Now().After(deadline) {
			t.Fatal("sessions still attached after their connections closed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, _, err := rawSession(t, hub, peer, id); err != nil {
		t.Fatalf("a new session with detached ones to end: %v", err)
	}
	select {
	case <-s1.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the oldest detached session was not ended")
	}
	select {
	case <-s2.Done():
		t.Fatal("a newer detached session was ended while the bound was met")
	default:
	}
	if n := peerSessions(hub, peer); n != 2 {
		t.Fatalf("peer holds %d sessions, want 2", n)
	}
	// another peer is not limited by this one's sessions
	p2, id2 := grantRaw(t, Options{Root: root})
	if _, _, err := rawSession(t, hub, p2, id2); err != nil {
		t.Fatalf("another peer's session: %v", err)
	}
}
