package client2

import (
	"bytes"
	"testing"
)

// A client that never fetched most chunks of a big file writes into one of
// them and publishes: the chunks it never fetched must still read back as
// the file's bytes (not the zeros of its sparse cache file).
func TestPublishKeepsUnfetchedChunksAbsent(t *testing.T) {
	_, a, b := startPair(t)
	ino := create(t, a, "big")
	data := rnd(4 << 20)
	writeAll(t, a, ino, 0, data)
	in, errno := b.lookup(1, "big")
	if errno != 0 {
		t.Fatal(errno)
	}
	in, _ = b.getattr(in.Ino, true)
	fd, _ := b.file(ino)
	fd.observe(in)
	patch := []byte("patched in chunk 2")
	if _, err := fd.write(patch, 2<<20+9); err != nil {
		t.Fatal(err)
	}
	if errno := fd.publish(); errno != 0 {
		t.Fatal(errno)
	}
	copy(data[2<<20+9:], patch)
	got := make([]byte, len(data))
	for off := 0; off < len(data); off += 128 << 10 {
		if _, err := fd.read(got[off:off+128<<10], int64(off)); err != nil {
			t.Fatal(err)
		}
	}
	if !bytes.Equal(got, data) {
		for i := range got {
			if got[i] != data[i] {
				t.Fatalf("first mismatch at %d (chunk %d)", i, i>>20)
			}
		}
	}
}
