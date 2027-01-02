package client2

import (
	"syscall"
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

// Two programs on one mount hold locks on two parts of a file. One has written
// its part and not unlocked yet when the other is granted its lock, on a part
// another mount changed last. The second must read that change, or what it
// writes back drops it, and the first one's bytes must stay.
func TestLockGrantReadsBesideUnpublishedBytes(t *testing.T) {
	for _, size := range []int{8, 3 << 20} { // kept in the inode, and in chunks
		a, b, _ := realPair(t, nil)
		ino, errno := a.LibCreateFile(1, "n", make([]byte, size))
		if errno != 0 {
			t.Fatal(errno)
		}
		lock := func(c *Client, owner, part uint64, typ uint32) {
			t.Helper()
			if errno := c.setlk(bg, ino, owner, &fuse.FileLock{Start: part, End: part, Typ: typ}, 0, true); errno != 0 {
				t.Fatal(errno)
			}
		}
		open := func(c *Client) *File {
			t.Helper()
			f, errno := c.OpenIno(ino, true)
			if errno != 0 {
				t.Fatal(errno)
			}
			t.Cleanup(func() { f.Close() })
			readAllT(t, f)
			return f
		}
		add := func(f *File, part int64) {
			t.Helper()
			now := readAllT(t, f)
			if errno := f.WriteAt([]byte{now[part] + 1}, part); errno != 0 {
				t.Fatal(errno)
			}
		}
		fa, fb := open(a), open(b)

		lock(a, 1, 0, fWrlck)
		add(fa, 0) // not unlocked yet: known to a alone

		lock(b, 2, 1, fWrlck)
		add(fb, 1)
		lock(b, 2, 1, fUnlck)

		lock(a, 3, 1, fWrlck)
		add(fa, 1)
		lock(a, 3, 1, fUnlck)
		lock(a, 1, 0, fUnlck)

		lock(b, 2, 0, fWrlck)
		if got := readAllT(t, fb)[:2]; got != "\x01\x02" {
			t.Errorf("size %d: the parts say %q after one addition to the first and two to the second", size, got)
		}
		lock(b, 2, 0, fUnlck)
	}
}

// The same, but the first one's bytes cannot be published: their upload hangs,
// and then this client dies. The second does not get its lock, for it would
// not read the other mount's change, nor does it keep it from anybody. The other
// mount's change stays whatever becomes of the client.
func TestLockGrantIsRefusedWithoutThePublish(t *testing.T) {
	for _, dies := range []bool{false, true} {
		e := newHenv(t, 1500*time.Millisecond)
		cache := t.TempDir()
		a, b := e.client("a", cache, true, 2*time.Second), e.client("b", "", false, 3*time.Second)
		ino, errno := b.LibCreateFile(1, "n", make([]byte, 3<<20))
		if errno != 0 {
			t.Fatal(errno)
		}
		lock := func(c *Client, owner, part uint64, typ uint32) syscall.Errno {
			return c.setlk(bg, ino, owner, &fuse.FileLock{Start: part, End: part, Typ: typ}, 0, true)
		}
		ok := func(errno syscall.Errno) {
			t.Helper()
			if errno != 0 {
				t.Fatal(errno)
			}
		}
		fa, errno := a.OpenIno(ino, true)
		ok(errno)
		fb, errno := b.OpenIno(ino, true)
		ok(errno)
		readAllT(t, fa)

		ok(lock(a, 1, 0, fWrlck))
		ok(fa.WriteAt([]byte("A"), 0))
		ok(fa.WriteAt(rnd(1<<20), 1<<20)) // too much to send along with the publish
		ok(lock(b, 2, 1, fWrlck))
		ok(fb.WriteAt([]byte("B"), 1))
		ok(lock(b, 2, 1, fUnlck))

		e.phtp.Cut()
		if errno := lock(a, 3, 1, fWrlck); errno == 0 {
			t.Fatal("a granted lock, though the other mount's change cannot be read")
		}
		ok(lock(b, 2, 1, fWrlck)) // it is free
		ok(lock(b, 2, 1, fUnlck))
		want := "AB"
		if dies {
			a.Close()
			want = "\x00B" // never unlocked, nor synced
		}
		e.phtp.Heal()
		if dies {
			a = e.client("a", cache, true, 2*time.Second)
		} else {
			ok(lock(a, 1, 0, fUnlck))
		}
		ok(lock(b, 2, 0, fWrlck))
		if got := readAllT(t, fb)[:2]; got != want {
			t.Errorf("dies %v: the file says %q, want %q", dies, got, want)
		}
		ok(lock(b, 2, 0, fUnlck))
	}
}

func readAllT(t *testing.T, f *File) string {
	t.Helper()
	b, _, errno := f.ReadAll()
	if errno != 0 {
		t.Fatal(errno)
	}
	return string(b)
}
