package client2

import (
	"context"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"
)

// A program that stops waiting for a lock (it was killed, or its time was up)
// is let go at once. The request it had with metad may still be granted: then
// the lock is given back, and a lock its owner takes later stays.
func TestAWaitForALockEndsWithItsProgram(t *testing.T) {
	a, b, _ := realPair(t, nil)
	ino, errno := a.LibCreateFile(1, "f", []byte("x"))
	if errno != 0 {
		t.Fatal(errno)
	}
	wr := &fuse.FileLock{End: 1<<63 - 1, Typ: fWrlck}
	un := &fuse.FileLock{End: 1<<63 - 1, Typ: fUnlck}
	if errno := a.setlk(bg, ino, 1, wr, 0, true); errno != 0 {
		t.Fatal(errno)
	}
	leave := func() {
		t.Helper()
		ctx, cancel := context.WithTimeout(bg, 300*time.Millisecond)
		defer cancel()
		t0 := time.Now()
		if errno := b.setlk(ctx, ino, 2, wr, 0, true); errno != syscall.EINTR {
			t.Fatalf("a wait that was given up: %v, want EINTR", errno)
		}
		if d := time.Since(t0); d > 2*time.Second {
			t.Fatalf("the program was let go after %v", d)
		}
	}

	leave()
	if errno := a.setlk(bg, ino, 1, un, 0, false); errno != 0 {
		t.Fatal(errno)
	}
	// nobody has the lock now, or only until the grant is given back
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if errno = b.setlk(bg, ino, 3, wr, 0, false); errno == 0 {
			break
		}
		if time.Now().After(end) {
			t.Fatalf("the lock nobody waits for any more is taken: %v", errno)
		}
	}
	if errno := b.setlk(bg, ino, 3, un, 0, false); errno != 0 {
		t.Fatal(errno)
	}

	if errno := a.setlk(bg, ino, 1, wr, 0, true); errno != 0 {
		t.Fatal(errno)
	}
	leave()
	go func() {
		time.Sleep(300 * time.Millisecond)
		a.setlk(bg, ino, 1, un, 0, false)
	}()
	if errno := b.setlk(bg, ino, 2, wr, 0, true); errno != 0 { // the same owner again
		t.Fatal(errno)
	}
	time.Sleep(time.Second)
	if errno := a.setlk(bg, ino, 1, wr, 0, false); errno != syscall.EAGAIN {
		t.Fatalf("a second lock beside the owner's new one: %v, want EAGAIN", errno)
	}
}
