package client2

import (
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Close-to-open across mounts: once b's close returned, a's open reads b's
// bytes, whether a's event stream lags b's commit (shared mode) or b holds
// the directory's lease and its close is not committed yet.
func TestOpenSeesARemoteClose(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, b, 1, "d")
	ino, errno := b.LibCreateFile(d, "f", []byte("v0"))
	if errno != 0 {
		t.Fatal(errno)
	}
	waitFor(t, func() bool { in, e := a.lookup(d, "f"); return e == 0 && in.Ver >= 2 })
	read := func(want string) {
		t.Helper()
		f, errno := a.OpenIno(ino, false)
		if errno != 0 {
			t.Fatalf("a open: %v", errno)
		}
		defer f.Close()
		if got := readAllT(t, f); got != want {
			t.Fatalf("a read %q after b's close, want %q", got, want)
		}
	}
	read("v0")

	// shared mode, a's stream far behind b's commit
	a.SetApplyDelayForTest(3 * time.Second)
	for i := 1; i <= 3; i++ {
		v := fmt.Sprintf("v%d-shared", i)
		if errno := b.LibWriteFile(ino, []byte(v), true); errno != 0 {
			t.Fatal(errno)
		}
		read(v)
	}
	a.SetApplyDelayForTest(0)

	// b holds the lease: its close returns before its batch commits
	b.requestLease(d, "test")
	waitLease(t, b, d)
	v := "v4-leased, a longer body than before"
	if errno := b.LibWriteFile(ino, []byte(v), true); errno != 0 {
		t.Fatal(errno)
	}
	read(v)
	if b.stats.recalls.Load() == 0 {
		t.Fatal("a's open did not recall b's lease")
	}
}

// A file open for writing here that another mount replaces (renames a file
// over it) before this mount's stream says so: the close drops the data, as
// on a local file system, and does not fail with ENOENT.
func TestCloseOfAFileReplacedElsewhere(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, b, 1, "d")
	ino, errno := b.LibCreateFile(d, "f", []byte("v0"))
	if errno != 0 {
		t.Fatal(errno)
	}
	f, errno := a.OpenIno(ino, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	a.SetApplyDelayForTest(3 * time.Second)
	if _, errno := b.LibCreateFile(d, "f.tmp", []byte("new")); errno != 0 {
		t.Fatal(errno)
	}
	if errno := b.LibRename(d, "f.tmp", d, "f"); errno != 0 {
		t.Fatal(errno)
	}
	if errno := f.WriteAt([]byte("lost"), 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := f.Close(); errno != 0 {
		t.Fatalf("close of the replaced file: %v, want 0", errno)
	}
}

// An open of a file under this mount's own lease asks metad nothing.
func TestOpenUnderOwnLeaseNoRoundTrip(t *testing.T) {
	a, _, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	in, _, handled, errno := a.leasedNew(wire2.OCreate, d, "f", 0o644, 0, 0, true, "")
	if !handled || errno != 0 {
		t.Fatalf("leased create: handled=%v errno=%v", handled, errno)
	}
	if errno := a.LibWriteFile(in.Ino, []byte("x"), true); errno != 0 {
		t.Fatal(errno)
	}
	before := a.stats.rd[rdAttrForced].Load()
	for i := 0; i < 10; i++ {
		f, errno := a.OpenIno(in.Ino, false)
		if errno != 0 {
			t.Fatal(errno)
		}
		f.Close()
	}
	if n := a.stats.rd[rdAttrForced].Load() - before; n != 0 {
		t.Fatalf("%d opens under the own lease asked metad", n)
	}
}
