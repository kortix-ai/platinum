package client2

import (
	"fmt"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// "write tmp, rename, fsync the dir, then tell someone": under a lease the
// rename is acknowledged once journaled and is visible to others when its
// batch commits. fsync(dir) (LibFsync on the dir, FUSE Fsyncdir) returns only
// after that commit, so another client told afterwards (out of band) sees the
// new file at once, and its reads never recall the writer's lease.
func TestRenameThenFsyncDirIsVisibleToOthers(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	b := e.client("b", "", false, 2*time.Second)
	d := leasedDir(t, a, "cto")
	l := a.leaseFor(d)
	l.mu.Lock()
	l.timer = time.AfterFunc(time.Hour, func() {}) // no timed flush: only fsync sends
	l.mu.Unlock()
	for round := 0; round < 3; round++ {
		tmp, final := fmt.Sprintf("tmp%d", round), fmt.Sprintf("final%d", round)
		lcreate(t, a, d, tmp, fmt.Sprintf("payload-%d", round))
		if errno := a.LibRename(d, tmp, d, final); errno != 0 {
			t.Fatalf("rename: %v", errno)
		}
		// before fsync: acknowledged, journaled, not committed: absent for
		// others (a legitimate negative lookup under the contract)
		if _, errno := b.LibServerLookup(d, final); errno != syscall.ENOENT {
			t.Fatalf("round %d: %s visible before the batch committed: %v", round, final, errno)
		}
		if errno := a.LibFsync(d); errno != 0 { // fsync(dir)
			t.Fatalf("fsync dir: %v", errno)
		}
		l.mu.Lock()
		if len(l.ops) != 0 || l.committed != l.jseq {
			l.mu.Unlock()
			t.Fatalf("fsync(dir) returned with %d ops queued", len(l.ops))
		}
		l.mu.Unlock()
		// "signal" b: it must see the renamed file and its bytes
		in, errno := b.LibServerLookup(d, final)
		if errno != 0 || string(in.Inline) != fmt.Sprintf("payload-%d", round) {
			t.Fatalf("round %d: after fsync(dir) b sees %v %+v", round, errno, in)
		}
		if _, errno := b.LibServerLookup(d, tmp); errno != syscall.ENOENT {
			t.Fatalf("round %d: tmp name still there: %v", round, errno)
		}
	}
	if a.leaseFor(d) == nil || a.stats.recalls.Load() != 0 {
		t.Fatal("b's reads recalled a's lease")
	}
}

// Holder-to-reader visibility with the default flush interval: the reader
// polls the committed state (no recall) and sees a holder's create within
// about one flush interval plus a commit.
func TestLeasedCreateVisibleToReaderWithinFlush(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	b := e.client("b", "", false, 2*time.Second)
	d := leasedDir(t, a, "vis")
	var lat []time.Duration
	for i := 0; i < 50; i++ {
		name := fmt.Sprintf("v%d", i)
		t0 := time.Now()
		lcreate(t, a, d, name, "x")
		for {
			if _, errno := b.call(wire2.Req{Op: wire2.OLookup, Parent: d, Name: name}); errno == 0 {
				break
			}
			if time.Since(t0) > 2*time.Second {
				t.Fatalf("%s not visible after 2 s", name)
			}
			time.Sleep(200 * time.Microsecond)
		}
		lat = append(lat, time.Since(t0))
	}
	p50, p99 := pctl(lat, 50), pctl(lat, 99)
	t.Logf("holder create -> reader sees it: p50 %v p99 %v (flush interval %v)", p50, p99, batchInterval)
	if a.stats.recalls.Load() != 0 || a.leaseFor(d) == nil {
		t.Fatal("reader recalled the lease")
	}
	if p50 > 30*time.Millisecond || p99 > 250*time.Millisecond {
		t.Fatalf("visibility p50 %v p99 %v", p50, p99)
	}
}

func pctl(xs []time.Duration, p int) time.Duration {
	s := append([]time.Duration(nil), xs...)
	for i := range s {
		for j := i + 1; j < len(s); j++ {
			if s[j] < s[i] {
				s[i], s[j] = s[j], s[i]
			}
		}
	}
	return s[(len(s)-1)*p/100]
}
