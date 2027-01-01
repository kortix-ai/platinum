package nodefs

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/internal/nodefsrelay"
	"golang.org/x/sys/unix"
)

type written struct {
	b   []byte
	err error
}

// smallWriter writes 1000-byte pieces to fd until stop is closed or a write
// fails, and sends what it wrote and the error.
func smallWriter(fd int, stop chan struct{}) chan written {
	out := make(chan written, 1)
	go func() {
		var w written
		for i := 0; ; i++ {
			select {
			case <-stop:
				out <- w
				return
			default:
			}
			p := bytes.Repeat([]byte{byte('a' + i%26)}, 1000)
			if w.err = writeAllFd(fd, p); w.err != nil {
				out <- w
				return
			}
			w.b = append(w.b, p...)
		}
	}()
	return out
}

// A sandbox snapshotted in the middle of small writes, and resumed on its
// host after the session let go of its files: every write it was told went
// well is in the file, once, in order.
func TestWriteBehindAcrossALongSnapshot(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	hub := newTestHub(Config{Linger: 10 * time.Millisecond})
	g := mountGuestWith(t, hub, Options{Root: root}, nodefsrelay.Options{ReconnectWindow: 20 * time.Second})
	fd := mustOpen(t, g.path("f"), unix.O_RDWR|unix.O_CREAT)
	stop := make(chan struct{})
	out := smallWriter(fd, stop)
	for i := 0; i < 10; i++ {
		time.Sleep(time.Duration(5+3*i) * time.Millisecond)
		g.link.down.Store(true)
		g.link.kill(i%2 == 0)
		waitFor(t, "dormancy", 5*time.Second, g.sess.Dormant)
		g.link.down.Store(false)
		waitFor(t, "resume", 5*time.Second, func() bool { return g.sess.Attached() && !g.sess.Dormant() })
	}
	close(stop)
	w := <-out
	if w.err != nil {
		t.Fatalf("a write after %d bytes: %v", len(w.b), w.err)
	}
	if err := unix.Close(fd); err != nil {
		t.Fatal(err)
	}
	if g.relay.Writes().Taken == 0 {
		t.Fatal("the relay answered no write itself")
	}
	if got, err := os.ReadFile(filepath.Join(root, "f")); err != nil || !bytes.Equal(got, w.b) {
		t.Fatalf("the host has %d bytes (%v), the guest wrote %d", len(got), err, len(w.b))
	}
}

// The same resumed where the session is gone (another host): writes the
// server never had are lost, so the program must be told, by a later write
// or the close. What is in the file is a beginning of what was written.
func TestWriteBehindTellsOfASnapshotWhoseSessionIsGone(t *testing.T) {
	needFuse(t)
	behind := 0
	for i := 0; i < 10; i++ {
		root := t.TempDir()
		hub := newTestHub(Config{Linger: 5 * time.Millisecond, DormantTTL: 5 * time.Millisecond})
		g := mountGuestWith(t, hub, Options{Root: root}, nodefsrelay.Options{ReconnectWindow: time.Minute})
		fd := mustOpen(t, g.path("f"), unix.O_RDWR|unix.O_CREAT)
		stop := make(chan struct{})
		out := smallWriter(fd, stop)
		time.Sleep(time.Duration(5+3*i) * time.Millisecond)
		g.link.down.Store(true)
		g.link.kill(i%2 == 0)
		if i%3 == 0 {
			close(stop) // the program writes no more: its close must tell
		}
		select {
		case <-g.sess.Done():
		case <-time.After(5 * time.Second):
			t.Fatal("the session did not expire")
		}
		g.link.down.Store(false)
		var w written
		select {
		case w = <-out:
		case <-time.After(10 * time.Second):
			t.Fatal("a write never returned")
		}
		told := w.err
		if err := unix.Close(fd); told == nil {
			told = err
		}
		got, err := os.ReadFile(filepath.Join(root, "f"))
		if err != nil || !bytes.HasPrefix(w.b, got) && !bytes.HasPrefix(got, w.b) {
			t.Fatalf("round %d: the host's %d bytes (%v) are not a beginning of the %d written", i, len(got), err, len(w.b))
		}
		if len(got) < len(w.b) && told == nil {
			t.Fatalf("round %d: %d bytes lost and nobody told", i, len(w.b)-len(got))
		}
		if g.relay.Writes().Taken > 0 {
			behind++
		}
	}
	if behind == 0 {
		t.Fatal("the relay answered no write itself")
	}
}
