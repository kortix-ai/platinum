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

// An open's check with read hints that are wrong (dirs the file is not in,
// a chunk it does not name) still finds the lease another mount holds
// above the file, recalls it, and answers the bytes of that mount's close.
func TestOpenCheckWithStaleHints(t *testing.T) {
	a, b, _ := realPair(t, nil)
	top := sharedMkdir(t, b, 1, "top")
	mid := sharedMkdir(t, b, top, "mid")
	other := sharedMkdir(t, b, 1, "other")
	ino, errno := b.LibCreateFile(mid, "f", []byte("v0"))
	if errno != 0 {
		t.Fatal(errno)
	}
	b.requestLease(top, "test")
	waitLease(t, b, top)
	v := "v1 written under the lease, more than InlineKeep bytes long, so it is a small chunk"
	if errno := b.LibWriteFile(ino, []byte(v), true); errno != 0 {
		t.Fatal(errno)
	}
	for _, h := range []struct {
		anc []uint64
		c1  string
	}{
		{[]uint64{other, 1}, "be446731854b6bc9b441c68e4bae73f0edee22c33dba65e7f860228cba3c85b3"},
		{[]uint64{mid}, "zz"},
		{[]uint64{999999, 888888, 1}, ""},
	} {
		r, errno := a.call(wire2.Req{Op: wire2.OGetattr, Ino: ino, CTO: true, Anc: h.anc, HC1: h.c1})
		if errno != 0 {
			t.Fatal(errno)
		}
		if r.Inode.Size != int64(len(v)) || string(r.Inode.Inline) != v {
			t.Fatalf("hints %v %q: size %d bytes %q, want b's close %q", h.anc, h.c1, r.Inode.Size, r.Inode.Inline, v)
		}
	}
	if b.stats.recalls.Load() == 0 {
		t.Fatal("the open's check did not recall b's lease")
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
