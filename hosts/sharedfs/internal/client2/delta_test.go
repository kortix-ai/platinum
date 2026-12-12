package client2

import (
	"bytes"
	"crypto/rand"
	"syscall"
	"testing"
)

// fsyncs of small writes under a lease PUT only the written ranges of a
// chunk (a delta on the chunk the previous fsync stored); in shared mode they
// go as merge publishes (merge.go). Either way every byte reads back on
// another mount: appends, overwrites inside a chunk, and writes after a
// truncate (whose delta is refused and the whole chunk sent).
func TestFsyncSendsDeltas(t *testing.T) {
	for _, leased := range []bool{true, false} {
		name := map[bool]string{true: "leased", false: "shared"}[leased]
		t.Run(name, func(t *testing.T) { fsyncDeltas(t, leased) })
	}
}

func fsyncDeltas(t *testing.T, leased bool) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, b, 1, "d")
	if leased {
		b.requestLease(d, "test")
		waitLease(t, b, d)
	} else {
		b.cfg.NoLeases = true
	}
	f, _, errno := b.Create(d, "db", 0o644, false, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	want := make([]byte, 2*cs+300<<10)
	rand.Read(want)
	must := func(e syscall.Errno) {
		t.Helper()
		if e != 0 {
			t.Fatal(e)
		}
	}
	write := func(off int64, n int) {
		t.Helper()
		p := make([]byte, n)
		rand.Read(p)
		if end := off + int64(n); end > int64(len(want)) {
			want = append(want, make([]byte, end-int64(len(want)))...)
		}
		copy(want[off:], p)
		must(f.WriteAt(p, off))
		must(f.Fsync())
	}
	must(f.WriteAt(want, 0))
	must(f.Fsync())
	for i := 0; i < 20; i++ {
		write(int64(len(want)), 4096) // append into the tail chunk
	}
	for i := 0; i < 10; i++ {
		write(int64(i)*cs/10+777, 4096) // a "page" inside the first chunk
	}
	write(cs-2048, 4096) // across a chunk boundary
	sent := b.stats.deltaPuts.Load()
	if leased && sent < 25 {
		t.Fatalf("%d chunks went as deltas, want most of the 32 small fsyncs", sent)
	}
	// shrink inside the tail chunk, then grow past the old end: the base's
	// bytes past the cut must not come back (metad refuses that delta)
	cut := int64(2*cs + 1000)
	must(f.Truncate(cut))
	want = want[:cut]
	write(cut+5000, 4096) // [cut, cut+5000) is zeros
	must(f.Close())

	g, errno := a.OpenIno(f.fd.ino, false)
	if errno != 0 {
		t.Fatal(errno)
	}
	defer g.Close()
	got := []byte(readAllT(t, g))
	if !bytes.Equal(got, want) {
		n := 0
		for n < len(got) && n < len(want) && got[n] == want[n] {
			n++
		}
		t.Fatalf("read back %d bytes, want %d; first difference at %d", len(got), len(want), n)
	}
	if !leased && b.LeaseCount() != 0 {
		t.Fatal("the shared-mode mount took a lease")
	}
	t.Logf("delta puts %d, refused %d", b.stats.deltaPuts.Load(), b.st.deltaRefused.Load())
}
