package client2

import (
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Lost CAS update (swarm s2, 17 forks): git's update-ref takes ref.lock with
// O_EXCL, then reads the ref. The lock create is acked with a stamp later than
// the other client's rename of the ref, but when this client's stream lags,
// settle() gives up after 2 s and the read is served from the cache, which
// still holds the old ref: the update is built on a stale value.
func TestReadAfterSettleTimeoutIsNotStale(t *testing.T) {
	a, b, _ := realPair(t, nil)
	root := uint64(wire2.RootIno)
	write := func(c *Client, dir uint64, name string, data string) {
		f, _, e := c.Create(dir, name, 0o644, false, true)
		if e != 0 {
			t.Fatalf("create %s: %v", name, e)
		}
		if e := f.WriteAt([]byte(data), 0); e != 0 {
			t.Fatal(e)
		}
		if e := f.Close(); e != 0 {
			t.Fatal(e)
		}
	}
	read := func(c *Client, dir uint64, name string) string {
		in, e := c.Lookup(dir, name)
		if e != 0 {
			t.Fatalf("lookup %s: %v", name, e)
		}
		f, e := c.OpenIno(in.Ino, false)
		if e != 0 {
			t.Fatalf("open %s: %v", name, e)
		}
		b, _, e := f.ReadAll()
		f.Close()
		if e != 0 {
			t.Fatal(e)
		}
		return string(b)
	}
	d, e := a.Mkdir(root, "refs", 0o755)
	if e != 0 {
		t.Fatal(e)
	}
	write(a, d.Ino, "ref", "v1")
	time.Sleep(100 * time.Millisecond)
	if got := read(b, d.Ino, "ref"); got != "v1" {
		t.Fatalf("b sees %q, want v1", got)
	}
	b.testHold.Store(true) // b's stream stops applying
	write(a, d.Ino, "ref.lock", "v2")
	if e := a.Rename(d.Ino, "ref.lock", d.Ino, "ref", 0); e != 0 {
		t.Fatal(e)
	}
	// b takes the lock: acked after a's rename; settle times out (2 s)
	f, _, e := b.Create(d.Ino, "ref.lock", 0o644, true, false)
	if e != 0 {
		t.Fatalf("b lock: %v", e)
	}
	defer f.Close()
	r0 := b.stats.reqs.Load()
	got := read(b, d.Ino, "ref")
	t.Logf("read under the lock: %q, %d metad requests, fresh=%v", got, b.stats.reqs.Load()-r0, b.fresh())
	b.testHold.Store(false)
	if got != "v2" {
		t.Fatalf("under the lock b read %q: stale (a's acked update v2 committed before b's lock)", got)
	}
	_ = syscall.EIO
}
