package client2

import (
	"bytes"
	"testing"
)

// Two mounts change different chunks of one file from the same base. Both
// publish as merge publishes onto whatever version is current: the second
// is never refused (no ESTALE, no rebase round trip) and both writes stay.
func TestConcurrentPatchesKeepBothWrites(t *testing.T) {
	a, b, mk := realPair(t, nil)
	const n = 6
	base := rnd(n * int(cs))
	ino := create(t, a, "big")
	writeAll(t, a, ino, 0, base)
	if got := readAll(t, b, "big"); !bytes.Equal(got, base) {
		t.Fatal("b: base content")
	}
	ca, cb := rnd(int(cs)), rnd(int(cs)/2)
	fb, _ := b.file(ino)
	if _, err := fb.write(cb, 4*cs+100); err != nil { // b: dirty, not yet published
		t.Fatal(err)
	}
	writeAll(t, a, ino, 1*cs, ca) // a: published (a patch)
	if errno := fb.publish(); errno != 0 {
		t.Fatalf("b publish: %v", errno)
	}
	if a.stats.merges.Load() == 0 || b.stats.merges.Load() == 0 {
		t.Fatalf("merge publishes a=%d b=%d", a.stats.merges.Load(), b.stats.merges.Load())
	}
	if s := b.stats.patchStale.Load(); s != 0 {
		t.Fatalf("b's publish was refused %d times", s)
	}
	want := append([]byte(nil), base...)
	copy(want[1*cs:], ca)
	copy(want[4*cs+100:], cb)
	for _, c := range []*Client{mk("c"), a, b} {
		waitFor(t, func() bool { return bytes.Equal(readAll(t, c, "big"), want) })
	}
}

// A one-chunk-or-smaller file never sends a patch (its list is in the inode).
func TestSmallFilesSendNoPatch(t *testing.T) {
	a, _, _ := realPair(t, nil)
	ino := create(t, a, "s")
	writeAll(t, a, ino, 0, rnd(100))
	writeAll(t, a, ino, 0, rnd(int(cs)))
	writeAll(t, a, ino, 10, rnd(5))
	if p := a.stats.patches.Load(); p != 0 {
		t.Fatalf("%d patches for a one-chunk file", p)
	}
}
