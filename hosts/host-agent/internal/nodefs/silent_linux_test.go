package nodefs

import (
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// quickly makes the host give up on a silent guest within a second.
func quickly(t *testing.T) {
	again, last := askAgain, askLast
	askAgain, askLast = 5*time.Millisecond, 40*time.Millisecond
	t.Cleanup(func() { askAgain, askLast = again, last })
}

// A guest that is there but never says its pages are gone does not get the
// lock, and does not keep it from others. What it did under other locks of that
// handle must not go on: the handle is stale from then on.
func TestASilentGuestGetsNoLock(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	quickly(t)
	l := newSharedFile(t, Config{})
	release := l.holdRead(t)
	defer release()
	l.write(t, 'B')
	select {
	case err := <-l.lock():
		if err != unix.ESTALE {
			t.Fatalf("lock: %v, want ESTALE", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("no answer after 20 s")
	}
	if err := unix.FcntlFlock(uintptr(l.host), unix.F_OFD_SETLK, &unix.Flock_t{Type: unix.F_WRLCK, Len: 1}); err != nil {
		t.Errorf("the lock is not free for another writer: %v", err)
	}
	release()
	if _, err := unix.Pwrite(l.fd, []byte("C"), page8); err != unix.ESTALE {
		t.Errorf("a write through the handle: %v, want ESTALE", err)
	}
}

// The relay drops notifications past the end of its queue. The host counts them
// and sends the one that matters again.
func TestLockGrantFindsTheRelaysQueueFull(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	l := newSharedFile(t, Config{})
	release := l.holdRead(t)
	defer release()
	s := l.g.sess
	n := s.known("f")
	if n == nil {
		t.Fatal("no node")
	}
	for range 1500 {
		s.dropNote(n)
	}
	l.write(t, 'B')
	c := l.lock()
	time.Sleep(100 * time.Millisecond)
	release()
	granted(t, c)
	l.reads(t, 'B')
}
