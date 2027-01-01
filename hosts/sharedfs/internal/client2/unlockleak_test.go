package client2

import (
	"syscall"
	"testing"

	"github.com/hanwen/go-fuse/v2/fuse"
)

// An unlock whose publish-before-unlock fails still releases the lock: the
// caller gets the publish's error, and another mount can take the lock. A
// lock left in metad would never expire while this mount holds any other
// (its lease is renewed), and every other writer would wait for it forever
// (SQLite across hosts: all writers in their busy handler).
func TestUnlockReleasesTheLockWhenItsPublishFails(t *testing.T) {
	a, b, _ := realPair(t, nil)
	ino, errno := a.LibCreateFile(1, "db", []byte("v1"))
	if errno != 0 {
		t.Fatal(errno)
	}
	wr := &fuse.FileLock{Start: 0x40000001, End: 0x40000001, Typ: fWrlck}
	un := &fuse.FileLock{Start: 0x40000001, End: 0x40000001, Typ: fUnlck}
	other := &fuse.FileLock{Start: 0, End: 0, Typ: fWrlck} // a lock a also holds: keeps its lease renewed
	if errno := a.setlk(bg, ino, 1, other, 0, false); errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.setlk(bg, ino, 1, wr, 0, false); errno != 0 {
		t.Fatal(errno)
	}
	fa, errno := a.OpenIno(ino, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	defer fa.Close()
	if errno := fa.WriteAt([]byte("v2"), 0); errno != 0 {
		t.Fatal(errno)
	}
	fd := a.fileIf(ino)
	fd.mu.Lock()
	fd.lost = true // the publish fails (EIO), the data stays dirty
	fd.mu.Unlock()
	if errno := a.setlk(bg, ino, 1, un, 0, false); errno != syscall.EIO {
		t.Fatalf("unlock answered %v, want the publish's EIO", errno)
	}
	if errno := b.setlk(bg, ino, 2, wr, 0, false); errno != 0 {
		t.Fatalf("b cannot take the lock a unlocked: %v (left held in metad)", errno)
	}
}
