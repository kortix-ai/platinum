package client2

import (
	"bytes"
	"math/rand"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Chunks stored by the write-behind and then rewritten, truncated or
// extended must publish the final bytes, seen by another client.
func TestWriteBehindRewrites(t *testing.T) {
	t.Setenv("SFS_EXP", "wbehind,memfile")
	a, b, _ := realPair(t, nil)
	ino, _ := a.allocIno()
	r, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: 1, Name: "big", Mode: 0o644, NewIno: ino})
	if errno != 0 {
		t.Fatal(errno)
	}
	a.settle(r.Stamp)
	fd, _ := a.file(r.Inode.Ino)
	fd.observe(r.Inode)
	rng := rand.New(rand.NewSource(1))
	want := make([]byte, 5*cs+1234)
	rng.Read(want)
	for off := 0; off < len(want); off += 6000 { // git-like small sequential writes
		end := min(off+6000, len(want))
		if _, err := fd.write(want[off:end], int64(off)); err != nil {
			t.Fatal(err)
		}
	}
	patch := bytes.Repeat([]byte("Z"), 777)
	copy(want[int(cs)+100:], patch) // rewrite inside an already stored chunk
	fd.write(patch, cs+100)
	want = want[:4*cs+10] // truncate drops stored tail chunks
	if err := fd.truncate(int64(len(want))); err != nil {
		t.Fatal(err)
	}
	if errno := fd.publish(); errno != 0 {
		t.Fatal(errno)
	}
	waitFor(t, func() bool {
		in, errno := b.getattr(r.Inode.Ino, true)
		return errno == 0 && in.Size == int64(len(want))
	})
	bfd, _ := b.file(r.Inode.Ino)
	got := make([]byte, len(want))
	n, err := bfd.read(got, 0)
	if err != nil || n != len(want) || !bytes.Equal(got, want) {
		t.Fatalf("read back %d bytes err %v equal=%v", n, err, bytes.Equal(got[:n], want[:n]))
	}
	if OpStats()["c:wbehind"][0] < 3 {
		t.Fatalf("write-behind ran %v times", OpStats()["c:wbehind"][0])
	}
}
