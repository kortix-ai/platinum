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
// file, nor from letting go of the lock.
func TestWaitingLocksLeaveRoomForOtherRequests(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	root := t.TempDir()
	g := mountGuest(t, newTestHub(Config{MaxInFlight: 4}), Options{Root: root})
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
	go func() { addAndUnlock(fds[0]); wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("the holder of the lock got no further")
	}
	if got := numbersIn(t, filepath.Join(root, "n"), 1)[0]; got != programs {
		t.Errorf("%d additions, want %d", got, programs)
	}
}
