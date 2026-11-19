package client2

import (
	"bytes"
	"testing"
)

// Two mounts fill disjoint ranges of one new file (many writers splitting a
// big output by offset). b writes past its EOF first, so the chunks between
// its old EOF and its write are zero only because b never saw a's bytes.
// b's publish must not send those zeros over the chunks a published.
func TestDisjointWritersPastEOFKeepBothRanges(t *testing.T) {
	a, b, mk := realPair(t, nil)
	ino := create(t, a, "big")
	if got := readAll(t, b, "big"); len(got) != 0 {
		t.Fatal("b: not empty")
	}
	ca := rnd(2 * int(cs))
	cb := rnd(2 * int(cs))
	fb, _ := b.file(ino)
	if _, err := fb.write(cb, 4*cs); err != nil { // b: chunks 4,5 (0..3 are a hole on b)
		t.Fatal(err)
	}
	writeAll(t, a, ino, 0, ca) // a: chunks 0,1, published first
	if errno := fb.publish(); errno != 0 {
		t.Fatalf("b publish: %v", errno)
	}
	want := make([]byte, 6*cs)
	copy(want, ca)
	copy(want[4*cs:], cb)
	for _, c := range []*Client{mk("c"), a, b} {
		waitFor(t, func() bool { return bytes.Equal(readAll(t, c, "big"), want) })
	}
}

// The same, with b publishing first: a's later write past its own EOF (it
// is a hole on a's last version too) keeps b's chunks.
func TestDisjointWritersPastEOFOtherOrder(t *testing.T) {
	a, b, mk := realPair(t, nil)
	ino := create(t, a, "big")
	_ = readAll(t, b, "big")
	ca := rnd(2 * int(cs))
	cb := rnd(2 * int(cs))
	fa, _ := a.file(ino)
	if _, err := fa.write(ca, 6*cs); err != nil { // a: chunks 6,7 (0..5 a hole on a)
		t.Fatal(err)
	}
	writeAll(t, b, ino, 2*cs, cb) // b: chunks 2,3, published first
	if errno := fa.publish(); errno != 0 {
		t.Fatalf("a publish: %v", errno)
	}
	want := make([]byte, 8*cs)
	copy(want[2*cs:], cb)
	copy(want[6*cs:], ca)
	for _, c := range []*Client{mk("c"), a, b} {
		waitFor(t, func() bool { return bytes.Equal(readAll(t, c, "big"), want) })
	}
}
