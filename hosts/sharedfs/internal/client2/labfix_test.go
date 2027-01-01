package client2

import (
	"context"
	"math"
	"os"
	"testing"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A lock on a file created under our lease (still only in the local queue)
// must work: metad answered ENOENT for an inode it had not seen yet, which
// made `go build`'s cache trim fail on the mount.
func TestLockOnLeasedCreate(t *testing.T) {
	a, _, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	in, _, handled, errno := a.leasedNew(wire2.OCreate, d, "trim.txt", 0o644, 0, 0, true, "")
	if !handled || errno != 0 {
		t.Fatalf("leased create: handled=%v errno=%v", handled, errno)
	}
	lk := &fuse.FileLock{Start: 0, End: math.MaxUint64, Typ: fWrlck}
	if errno := a.setlk(context.Background(), in.Ino, 7, lk, 0, false); errno != 0 {
		t.Fatalf("lock on an inode created under the lease: %v", errno)
	}
	var out fuse.FileLock
	if errno := a.getlk(in.Ino, 8, lk, 0, &out); errno != 0 {
		t.Fatalf("getlk: %v", errno)
	}
}

// The cache file of an inode closed while idle (closeIdle) is still deleted
// when the inode goes away (it used to leak in <cache>/data).
func TestIdleClosedCacheFileRemoved(t *testing.T) {
	a, _, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "d")
	ino, _ := a.allocIno()
	r, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "f", Mode: 0o644, NewIno: ino})
	if errno != 0 {
		t.Fatal(errno)
	}
	fd, _ := a.file(r.Inode.Ino)
	fd.observe(r.Inode)
	if _, err := fd.write([]byte("hello"), 0); err != nil {
		t.Fatal(err)
	}
	if errno := fd.publish(); errno != 0 {
		t.Fatal(errno)
	}
	fd.closeIdle()
	if _, err := os.Stat(fd.path); err != nil {
		t.Fatalf("cache file should exist after closeIdle: %v", err)
	}
	a.dropFile(r.Inode.Ino)
	if _, err := os.Stat(fd.path); !os.IsNotExist(err) {
		t.Fatalf("cache file of a dropped inode still there: %v", err)
	}
}
