package client2

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"
)

// The OPEN retried after an ESTALE (reval.go) sees a close another mount
// acknowledged under its lease before the open began, its batch not yet
// committed: the retry's LOOKUP record (a plain metad read, not fenced by
// that lease) lacks it, and the open's close-to-open getattr (revalCheck)
// recalls the lease and has it.
func TestRetriedOpenSeesCloseAckedUnderLease(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	b := e.client("b", "", false, 2*time.Second)
	d := leasedDir(t, a, "w")
	ino, errno := lcreate(t, a, d, "f", "")
	if errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.flushFor(d); errno != 0 { // the empty file is committed
		t.Fatal(errno)
	}
	entered, release := holdBatches(t, d)
	defer release()
	fd, _ := a.file(ino)
	if _, err := fd.write([]byte(strings.Repeat("x", 500)), 0); err != nil {
		t.Fatal(err)
	}
	if errno := fd.publish(); errno != 0 { // close: acknowledged under the lease
		t.Fatal(errno)
	}
	go a.flushFor(d)
	waitClosed(t, entered, "batch with the 500 B publish parked")

	// mount b: the kernel's retry of an OPEN answered ESTALE
	ctx := fuse.NewContext(context.Background(), &fuse.Caller{Pid: 4242})
	b.revalArm(ctx, d, "f")
	if !b.revalLookup(ctx, d, "f") {
		t.Fatal("not armed")
	}
	in, auth, errno := b.lookupSrc(d, "f", true)
	if errno != 0 || !auth {
		t.Fatalf("lookup: %v auth=%v", errno, auth)
	}
	b.revalRecord(ctx, in)
	rec := b.revalOpen(ctx, ino)
	if rec == nil {
		t.Fatal("no record")
	}
	go func() { time.Sleep(300 * time.Millisecond); release() }()
	got, errno := b.revalCheck(ino, rec)
	if errno != 0 || got.Size != 500 {
		t.Fatalf("retried open's close-to-open check: %+v errno %v, want size 500 (a close acked before the open; the lookup record had %d)", got, errno, rec.Size)
	}
}
