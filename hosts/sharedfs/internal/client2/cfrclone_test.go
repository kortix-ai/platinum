package client2

import (
	"bytes"
	"testing"
)

func TestCfrCloneSharesChunks(t *testing.T) {
	f, a, b := startPair(t)
	_ = f
	src := create(t, a, "src")
	data := rnd(5<<20 + 123)
	writeAll(t, a, src, 0, data)
	dst := create(t, a, "dst")
	sfd, _ := a.file(src)
	dfd, _ := a.file(dst)
	dfd.mu.Lock()
	dfd.ensureCurrent()
	dfd.mu.Unlock()
	hs := &handle{n: &node{c: a, ino: src}, fd: sfd}
	hd := &handle{n: &node{c: a, ino: dst}, fd: dfd, write: true}
	n, ok := cfrClone(hs, hd, 0, 0, 1<<30)
	if !ok || n != uint32(len(data)) {
		t.Fatalf("clone: ok=%v n=%d", ok, n)
	}
	shas := OpStats()["c:sha"][0]
	if errno := dfd.publish(); errno != 0 {
		t.Fatal(errno)
	}
	if got := OpStats()["c:sha"][0] - shas; got != 0 {
		t.Fatalf("clone publish hashed %v chunks", got)
	}
	if !bytes.Equal(readAll(t, b, "dst"), data) {
		t.Fatal("other client: dst differs")
	}
	got := make([]byte, len(data))
	for off := 0; off < len(data); off += 1 << 20 {
		end := min(off+1<<20, len(data))
		if _, err := dfd.read(got[off:end], int64(off)); err != nil {
			t.Fatal(err)
		}
	}
	if !bytes.Equal(got, data) {
		t.Fatal("same client: dst differs")
	}
	// a later write to dst does not touch src
	writeAll(t, a, dst, 3<<20, []byte("only dst"))
	if !bytes.Equal(readAll(t, b, "src"), data) {
		t.Fatal("src changed")
	}
}
