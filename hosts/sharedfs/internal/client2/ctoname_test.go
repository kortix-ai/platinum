package client2

import (
	"fmt"
	"syscall"
	"testing"
	"time"
)

// Close-to-open for a new name: once b's create and fsync returned, a's
// open (and stat) of that name finds it, even when a has the folder listed
// in full and its event stream has not shown a b's create yet. A missing
// name in a cached listing is a hint, not an answer (the load run on one
// volume saw such opens fail with ENOENT while the stream lagged).
func TestOpenFindsARemoteCreate(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, b, 1, "d")
	if _, errno := b.LibCreateFile(d, "seed", []byte("s")); errno != 0 {
		t.Fatal(errno)
	}
	waitFor(t, func() bool { _, e := a.lookup(d, "seed"); return e == 0 })
	if _, errno := a.readdir(d); errno != 0 { // a holds d's whole listing
		t.Fatal(errno)
	}
	for _, leased := range []bool{false, true} {
		if leased {
			b.requestLease(d, "test")
			waitLease(t, b, d)
		}
		// a's stream is behind b's commits (within the lag it trusts)
		a.SetApplyDelayForTest(3 * time.Second)
		for i := 0; i < 5; i++ {
			name := fmt.Sprintf("new-%v-%d", leased, i)
			ino, errno := b.LibCreateFile(d, name, []byte("fresh"))
			if errno == 0 {
				errno = b.LibFsync(ino)
			}
			if errno != 0 {
				t.Fatal(errno)
			}
			if _, errno := a.Lookup(d, name); errno != 0 {
				t.Fatalf("leased=%v: a's lookup of %s after b's fsync: %v", leased, name, errno)
			}
			f, errno := a.OpenName(d, name, false)
			if errno != 0 {
				t.Fatalf("leased=%v: a's open of %s after b's fsync: %v", leased, name, errno)
			}
			if got := readAllT(t, f); got != "fresh" {
				t.Fatalf("read %q", got)
			}
			f.Close()
		}
		// a name nobody made is still missing
		if _, errno := a.Lookup(d, "never"); errno != syscall.ENOENT {
			t.Fatalf("lookup of a missing name: %v", errno)
		}
		a.SetApplyDelayForTest(0)
	}
}
