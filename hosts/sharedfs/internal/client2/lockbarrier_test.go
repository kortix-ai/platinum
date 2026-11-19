package client2

import (
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"
)

// Two mounts share a file under a lock, as SQLite does with its database
// (read the page, change it, write it back, all under one lock). The
// writer publishes and unlocks; the event of that publish is still on its
// way to the reader (a lagging applier) when the reader takes the lock. The
// reader must read the writer's bytes under the lock, not the version it
// cached, or its write-back drops the writer's change.
func TestLockGrantReadsWhatTheLastHolderWrote(t *testing.T) {
	a, b, _ := realPair(t, nil)
	ino, errno := a.LibCreateFile(1, "db", []byte("v1"))
	if errno != 0 {
		t.Fatal(errno)
	}
	wr := &fuse.FileLock{Start: 0, End: 1<<63 - 1, Typ: fWrlck}
	un := &fuse.FileLock{Start: 0, End: 1<<63 - 1, Typ: fUnlck}

	ra, errno := a.OpenIno(ino, true) // kept open, as a database connection is
	if errno != 0 {
		t.Fatal(errno)
	}
	defer ra.Close()
	if got := readAllT(t, ra); got != "v1" {
		t.Fatalf("a first read %q", got)
	}

	a.SetApplyDelayForTest(5 * time.Second) // b's publish reaches a late

	// b: lock, write, fsync (publish), unlock
	if errno := b.setlk(bg, ino, 2, wr, 0, true); errno != 0 {
		t.Fatal(errno)
	}
	fb, errno := b.OpenIno(ino, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	if errno := fb.WriteAt([]byte("v2"), 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := fb.Fsync(); errno != 0 {
		t.Fatal(errno)
	}
	if errno := b.setlk(bg, ino, 2, un, 0, false); errno != 0 {
		t.Fatal(errno)
	}

	// a: the lock is granted, so b's bytes must be what a reads now
	if errno := a.setlk(bg, ino, 1, wr, 0, true); errno != 0 {
		t.Fatal(errno)
	}
	if got := readAllT(t, ra); got != "v2" {
		t.Fatalf("a read %q under the lock, want b's v2: a write-back now would drop b's commit", got)
	}

	a.SetApplyDelayForTest(0)

	// and the other way round: a writes under the lock and unlocks without
	// a close or an fsync; b's next lock must read it
	if errno := ra.WriteAt([]byte("v3"), 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.setlk(bg, ino, 1, un, 0, false); errno != 0 {
		t.Fatal(errno)
	}
	if errno := b.setlk(bg, ino, 2, wr, 0, true); errno != 0 {
		t.Fatal(errno)
	}
	if got := readAllT(t, fb); got != "v3" {
		t.Fatalf("b read %q under the lock, want a's v3 (written before a unlocked)", got)
	}
	fb.Close()
}

func readAllT(t *testing.T, f *File) string {
	t.Helper()
	b, _, errno := f.ReadAll()
	if errno != 0 {
		t.Fatal(errno)
	}
	return string(b)
}
