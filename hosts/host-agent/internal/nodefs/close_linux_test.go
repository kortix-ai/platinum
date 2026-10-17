package nodefs

import (
	"os"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A detach ends the attachment's session at once: its guest's mount aborts
// (ENOTCONN, never a hang) and the root is no longer held, so the replica
// mounted there can be unmounted. Other guests on the root keep serving.
func TestCloseAttachmentEndsOnlyThatSession(t *testing.T) {
	root, a, b := pair(t, Options{})
	writeFile(a.path("f"), []byte("x"), 0o644)
	if n := a.sess.hub.CloseAttachment(a.peer, a.sess.attachID, 5*time.Second); n != 1 {
		t.Fatalf("closed %d sessions, want 1", n)
	}
	select {
	case <-a.sess.Done():
	default:
		t.Fatal("CloseAttachment returned before the session stopped")
	}
	select {
	case <-a.relay.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the guest relay did not stop")
	}
	if _, err := os.ReadFile(a.path("f")); err == nil {
		t.Fatal("a detached guest still reads the share")
	}
	if got, err := os.ReadFile(b.path("f")); err != nil || string(got) != "x" {
		t.Fatalf("the other guest: %q %v", got, err)
	}
	_ = root
	// Unknown attachments and peers end nothing.
	if n := b.sess.hub.CloseAttachment(b.peer, "att-none", time.Second); n != 0 {
		t.Fatalf("closed %d sessions of an unknown attachment", n)
	}
}

// CloseRoot ends a dormant session too: its host fds would otherwise keep
// the root's file system busy until DormantTTL.
func TestCloseRootReleasesADormantSession(t *testing.T) {
	needFuse(t)
	parent := t.TempDir()
	mp := parent + "/mnt"
	if err := os.Mkdir(mp, 0o755); err != nil {
		t.Fatal(err)
	}
	// A tmpfs of our own stands in for the replica's file system.
	if err := unix.Mount("tmpfs", mp, "tmpfs", 0, "size=4m"); err != nil {
		t.Skipf("tmpfs: %v", err)
	}
	t.Cleanup(func() { unix.Unmount(mp, unix.MNT_DETACH) })
	hub := newTestHub(Config{Linger: 50 * time.Millisecond})
	g := mountGuest(t, hub, Options{Root: mp})
	writeFile(g.path("f"), []byte("x"), 0o644)
	g.link.down.Store(true)
	g.link.kill(false)
	time.Sleep(200 * time.Millisecond) // lingered, now dormant
	if err := unix.Unmount(mp, 0); err == nil {
		t.Fatal("the root unmounted while a session held it")
	}
	if n := hub.CloseRoot(mp+"/", 5*time.Second); n != 1 {
		t.Fatalf("closed %d sessions, want 1", n)
	}
	if hub.Sessions() != 0 {
		t.Fatalf("%d sessions left", hub.Sessions())
	}
	if err := unix.Unmount(mp, 0); err != nil {
		t.Fatalf("the root is still busy after CloseRoot: %v", err)
	}
}
