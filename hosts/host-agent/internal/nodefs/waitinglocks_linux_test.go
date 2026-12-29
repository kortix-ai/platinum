package nodefs

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func lockPart0(t *testing.T, fd int, typ int16) {
	t.Helper()
	if err := unix.FcntlFlock(uintptr(fd), unix.F_OFD_SETLKW, &unix.Flock_t{Type: typ, Len: 1}); err != nil {
		t.Error(err)
	}
}

// Programs waiting for a lock, however many, do not keep its holder from the
// file, from another lock that is free, nor from letting go.
func TestWaitingLocksLeaveRoomForOtherRequests(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	root := t.TempDir()
	g := mountGuest(t, newTestHub(Config{MaxInFlight: 4, MaxQueued: 1}), Options{Root: root})
	if err := os.WriteFile(filepath.Join(root, "n"), make([]byte, 8), 0o644); err != nil {
		t.Fatal(err)
	}
	const programs = 13
	var fds [programs]int
	for i := range fds {
		fds[i] = mustOpen(t, g.path("n"), unix.O_RDWR)
		t.Cleanup(func() { unix.Close(fds[i]) })
	}
	t.Cleanup(func() {
		if t.Failed() {
			g.relay.Close() // frees whoever still waits
		}
	})
	addAndUnlock := func(fd int) {
		var b [8]byte
		if _, err := unix.Pread(fd, b[:], 0); err != nil {
			t.Error(err)
		}
		binary.LittleEndian.PutUint64(b[:], binary.LittleEndian.Uint64(b[:])+1)
		if _, err := unix.Pwrite(fd, b[:], 0); err != nil {
			t.Error(err)
		}
		lockPart0(t, fd, unix.F_UNLCK)
	}
	lockPart0(t, fds[0], unix.F_WRLCK)
	var wg sync.WaitGroup
	for _, fd := range fds[1:] {
		wg.Go(func() {
			lockPart0(t, fd, unix.F_WRLCK)
			addAndUnlock(fd)
		})
	}
	time.Sleep(200 * time.Millisecond) // they wait
	done := make(chan struct{})
	go func() {
		defer close(done)
		for _, typ := range []int16{unix.F_WRLCK, unix.F_UNLCK} { // another part, without waiting
			if err := unix.FcntlFlock(uintptr(fds[0]), unix.F_OFD_SETLK, &unix.Flock_t{Type: typ, Start: 100, Len: 1}); err != nil {
				t.Error(err)
			}
		}
		addAndUnlock(fds[0])
		wg.Wait()
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("the holder of the lock got no further")
	}
	if got := numbersIn(t, filepath.Join(root, "n"), 1)[0]; got != programs {
		t.Errorf("%d additions, want %d", got, programs)
	}
}

// So many requests may wait for a lock in one guest, and so many on the host.
// One more gets an error at once, and the others get their lock in time.
func TestTooManyWaitingLocks(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	root := t.TempDir()
	hub := newTestHub(Config{MaxLockWaitsPerPeer: 3, MaxLockWaits: 5})
	a, b := mountGuest(t, hub, Options{Root: root}), mountGuest(t, hub, Options{Root: root})
	if err := os.WriteFile(filepath.Join(root, "n"), make([]byte, 8), 0o644); err != nil {
		t.Fatal(err)
	}
	host := mustOpen(t, filepath.Join(root, "n"), unix.O_RDWR)
	defer unix.Close(host)
	lockPart0(t, host, unix.F_WRLCK)

	got := make(chan error, 6)
	ask := func(g *guest) {
		fd := mustOpen(t, g.path("n"), unix.O_RDWR)
		t.Cleanup(func() { unix.Close(fd) })
		go func() {
			err := unix.FcntlFlock(uintptr(fd), unix.F_OFD_SETLKW, &unix.Flock_t{Type: unix.F_WRLCK, Len: 1})
			if err == nil {
				lockPart0(t, fd, unix.F_UNLCK)
			}
			got <- err
		}()
	}
	refused := func(what string) {
		t.Helper()
		select {
		case err := <-got:
			if err != unix.ENOLCK {
				t.Fatalf("%s: %v, want ENOLCK", what, err)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("%s: no answer", what)
		}
	}
	waits := func(n int64) {
		t.Helper()
		waitFor(t, "the waiting requests", 10*time.Second, func() bool { return hub.lockWaits.Load() == n })
	}
	for range 3 {
		ask(a)
	}
	waits(3)
	ask(a)
	refused("the fourth of one guest")
	for range 2 {
		ask(b)
	}
	waits(5)
	ask(b)
	refused("the sixth on the host")

	lockPart0(t, host, unix.F_UNLCK)
	for range 5 {
		select {
		case err := <-got:
			if err != nil {
				t.Error(err)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("a request that waited got nothing")
		}
	}
	waits(0)
}
