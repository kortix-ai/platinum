package metad

import (
	"fmt"
	"net"
	"os"
	"sort"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// envOn starts a metad on an existing store (several metads share one).
// noTrash: its reclaimer never runs (a metad that died before waking it).
func envOn(t *testing.T, kv KV, prefix string, noTrash bool) *tenv {
	t.Helper()
	cfg := DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = prefix, t.TempDir(), false
	s, err := New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	if noTrash {
		s.trash.started.Store(true)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	e := &tenv{t: t, s: s, kv: kv, prefix: prefix, ops: ol.Addr().String(), http: hl.Addr().String()}
	t.Cleanup(s.Close)
	return e
}

func wipeAfter(t *testing.T, kv KV, prefix string, vols ...string) {
	t.Cleanup(func() {
		if os.Getenv("SFS_FDB") != "" {
			for _, v := range vols {
				Wipe(kv, prefix, v)
			}
		}
	})
}

func fastTrash(t *testing.T, scan, ttl time.Duration) {
	os, ot := trashScanEvery, trashClaimTTL
	trashScanEvery, trashClaimTTL = scan, ttl
	t.Cleanup(func() { trashScanEvery, trashClaimTTL = os, ot })
}

func (c *tc) mkdir(p uint64, n string) uint64 {
	c.t.Helper()
	return c.ok(wire2.Req{Op: wire2.OMkdir, Parent: p, Name: n, Mode: 0o755}).Inode.Ino
}

// mkTree makes dir n under p with dirs×files entries; returns its ino and
// the number of entries in it (itself included).
func (c *tc) mkTree(p uint64, n string, dirs, files int) (uint64, int) {
	top := c.mkdir(p, n)
	for i := 0; i < dirs; i++ {
		d := c.mkdir(top, fmt.Sprintf("d%d", i))
		for j := 0; j < files; j++ {
			c.ok(wire2.Req{Op: wire2.OCreate, Parent: d, Name: fmt.Sprintf("f%d", j)})
		}
	}
	return top, 1 + dirs*(1+files)
}

// globalTrash finds or makes /.sfs-trash-global the way client2 does.
func (c *tc) globalTrash() uint64 {
	if in := c.look(wire2.RootIno, globalTrashName); in != nil {
		return in.Ino
	}
	return c.mkdir(wire2.RootIno, globalTrashName)
}

// retire moves p/n into the global trash (client2's retireLeaseRoot rename).
func (c *tc) retire(p uint64, n string, ino uint64, gt uint64) *wire2.Resp {
	return c.ok(wire2.Req{Op: wire2.ORename, Parent: p, Name: n, Parent2: gt, Name2: fmt.Sprint(ino), Flags: renameNoReplace})
}

func pending(t *testing.T, kv KV, prefix, vol string) bool {
	r, err := kv.Read(func(tx Tx) (any, error) { return must(tx.Get(trashPendKey(prefix, vol))), nil })
	if err != nil {
		t.Fatal(err)
	}
	return r.([]byte) != nil
}

func waitEmpty(t *testing.T, c *tc, gt uint64, d time.Duration) time.Duration {
	t.Helper()
	t0 := time.Now()
	for {
		r := c.do(wire2.Req{Op: wire2.OReaddir, Ino: gt, Limit: 10})
		if r.Errno == 0 && len(r.Dirents) == 0 {
			return time.Since(t0)
		}
		if time.Since(t0) > d {
			t.Fatalf("global trash not reclaimed in %v: %+v", d, r)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// A subtree retired into /.sfs-trash-global is deleted entry by entry
// through the normal op path until the trash dir is empty; nothing outside
// it is touched; the pending row is set by the retire and cleared with the
// last entry; the trash dir cannot be removed or replaced.
func TestTrashReclaim(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "c1", false, "")
	gt := c.globalTrash()
	keep := c.mkdir(wire2.RootIno, "keep")
	c.ok(wire2.Req{Op: wire2.OCreate, Parent: keep, Name: "k"})
	trashDebug = func(n string, errno int, d string) { t.Logf("reclaim %s: %d %s", n, errno, d) }
	defer func() { trashDebug = nil }()
	bg := e.s.stats.trashReclaimed.Load()
	sub, n := c.mkTree(wire2.RootIno, "1234", 5, 30)
	if pending(t, e.kv, e.prefix, "v") {
		t.Fatal("pending before any retire")
	}
	c.retire(wire2.RootIno, "1234", sub, gt)
	waitEmpty(t, c, gt, 10*time.Second)
	waitFor(t, "trash settled", func() bool { return !pending(t, e.kv, e.prefix, "v") })
	if got := e.s.stats.trashReclaimed.Load() - bg; got != int64(n) {
		t.Fatalf("reclaimed %d ops, want %d", got, n)
	}
	if c.look(keep, "k") == nil {
		t.Fatal("outside the trash touched")
	}
	c.errno(wire2.Req{Op: wire2.ORmdir, Parent: wire2.RootIno, Name: globalTrashName}, EPERM)
	c.errno(wire2.Req{Op: wire2.ORename, Parent: wire2.RootIno, Name: globalTrashName, Parent2: keep, Name2: "x"}, EPERM)
	d := c.mkdir(wire2.RootIno, "d")
	c.errno(wire2.Req{Op: wire2.ORename, Parent: wire2.RootIno, Name: "d", Parent2: wire2.RootIno, Name2: globalTrashName}, EPERM)
	c.ok(wire2.Req{Op: wire2.ORmdir, Parent: wire2.RootIno, Name: "d"})
	_ = d
}

// Reclaim latency after a retire acked by the metad that runs the reclaimer
// (in-process wake), and by one whose reclaimer is dead (the other metad's
// keyspace scan picks it up).
func TestTrashLatency(t *testing.T) {
	fastTrash(t, time.Second, 3*time.Second)
	kv, prefix := testKV(t)
	a := envOn(t, kv, prefix, false)
	b := envOn(t, kv, prefix, true) // acks retires, never wakes a reclaimer
	wipeAfter(t, kv, prefix, "lat")
	ca := a.dial("lat", "ca", false, "")
	cb := b.dial("lat", "cb", false, "")
	gt := ca.globalTrash()
	measure := func(c *tc, rounds int) []time.Duration {
		var out []time.Duration
		for i := 0; i < rounds; i++ {
			n := fmt.Sprintf("t%d", i)
			ino, _ := c.mkTree(wire2.RootIno, n, 2, 3)
			c.retire(wire2.RootIno, n, ino, gt)
			t0 := time.Now()
			for c.look(gt, fmt.Sprint(ino)) != nil {
				time.Sleep(time.Millisecond)
				if time.Since(t0) > 20*time.Second {
					t.Fatalf("retire %s not reclaimed", n)
				}
			}
			out = append(out, time.Since(t0))
		}
		sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
		return out
	}
	pct := func(d []time.Duration, p float64) time.Duration { return d[int(p*float64(len(d)-1))] }
	w := measure(ca, 200)
	t.Logf("LATENCY woken (same metad): n=%d p50=%v p99=%v max=%v", len(w), pct(w, .5), pct(w, .99), w[len(w)-1])
	s := measure(cb, 20)
	t.Logf("LATENCY dead waker (scan every %v on the other metad): n=%d p50=%v p99=%v max=%v", trashScanEvery, len(s), pct(s, .5), pct(s, .99), s[len(s)-1])
	if pct(w, .99) > time.Second {
		t.Errorf("woken reclaim p99 %v", pct(w, .99))
	}
	if s[len(s)-1] > trashScanEvery+3*time.Second {
		t.Errorf("scan pickup max %v", s[len(s)-1])
	}
}

// Crash: a metad dies mid-reclaim holding the claim. Its ops after the
// claim moves are refused; another metad takes over once the claim expires
// and finishes; the pending row is cleared exactly when the trash is empty.
func TestTrashCrashMidReclaim(t *testing.T) {
	fastTrash(t, 500*time.Millisecond, 2*time.Second)
	kv, prefix := testKV(t)
	a := envOn(t, kv, prefix, true) // reclaimer driven by hand below
	wipeAfter(t, kv, prefix, "cr")
	ca := a.dial("cr", "ca", false, "")
	gt := ca.globalTrash()
	total := 0
	for i := 0; i < 4; i++ {
		n := fmt.Sprintf("t%d", i)
		ino, k := ca.mkTree(wire2.RootIno, n, 4, 10)
		ca.retire(wire2.RootIno, n, ino, gt)
		total += k
	}
	if !a.s.trashClaim("cr") {
		t.Fatal("claim")
	}
	va := a.s.vols["cr"]
	run := &reclaimRun{budget: 30}
	if va.reclaimTrash(run) || run.n != 30 || run.lost {
		t.Fatalf("partial pass: %+v", run)
	}
	// a dies here (claim held, trash half done). b starts, waits out the claim.
	b := envOn(t, kv, prefix, false)
	time.Sleep(trashClaimTTL / 2)
	if b.s.stats.trashReclaimed.Load() != 0 {
		t.Fatal("b reclaimed under a live claim")
	}
	cb := b.dial("cr", "cb", false, "")
	waitEmpty(t, cb, gt, 15*time.Second)
	waitFor(t, "trash settled", func() bool { return !pending(t, kv, prefix, "cr") })
	if got := int(b.s.stats.trashReclaimed.Load()) + run.n; got != total {
		t.Fatalf("ops a+b = %d, want %d (no entry twice)", got, total)
	}
	// a "comes back" with its old claim: fenced
	n := "late"
	ino, _ := cb.mkTree(wire2.RootIno, n, 1, 1)
	// b holds no claim now; give b a fresh one and check a's op is refused
	cb.retire(wire2.RootIno, n, ino, gt)
	r, _ := va.do(a.s.trashCid, "", nil, trashReq(wire2.Req{Op: wire2.ORmdir, Parent: gt, Name: fmt.Sprint(ino)}))
	if r.Errno != wire2.EBUSY {
		t.Fatalf("stale reclaimer op: %+v", r)
	}
	waitEmpty(t, cb, gt, 15*time.Second)
}

// Two metads, many volumes with trash, both reclaimers running: everything
// is reclaimed, the ops total is exactly the entries (no entry handled by
// both), every pending row is cleared.
func TestTrashTwoMetads(t *testing.T) {
	fastTrash(t, 300*time.Millisecond, 3*time.Second)
	kv, prefix := testKV(t)
	a := envOn(t, kv, prefix, false)
	b := envOn(t, kv, prefix, false)
	x := envOn(t, kv, prefix, true) // acks retires, never reclaims: a and b race for those
	const vols, trees = 12, 6
	var total atomic.Int64
	var wg sync.WaitGroup
	names := []string{}
	for i := 0; i < vols; i++ {
		names = append(names, fmt.Sprintf("two%d", i))
	}
	wipeAfter(t, kv, prefix, names...)
	gts := make([]uint64, vols)
	cs := make([]*tc, vols)
	for i, vol := range names {
		e := []*tenv{a, b, x}[i%3]
		cs[i] = e.dial(vol, "c", false, "")
		gts[i] = cs[i].globalTrash()
	}
	for i := range names {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < trees; j++ {
				n := fmt.Sprintf("t%d", j)
				ino, k := cs[i].mkTree(wire2.RootIno, n, 3, 8)
				cs[i].retire(wire2.RootIno, n, ino, gts[i])
				total.Add(int64(k))
			}
		}(i)
	}
	wg.Wait()
	for i, vol := range names {
		waitEmpty(t, cs[i], gts[i], 30*time.Second)
		waitFor(t, "trash settled", func() bool { return !pending(t, kv, prefix, vol) })
	}
	// A reclaimer adds its pass's count after the pass returns, so a pass
	// whose last unlink emptied the trash may not have counted yet when the
	// other metad settles the row. Wait for the counts to land; an entry
	// handled twice still overshoots and fails below.
	waitFor(t, "reclaim counts", func() bool {
		return a.s.stats.trashReclaimed.Load()+b.s.stats.trashReclaimed.Load() >= total.Load()
	})
	ra, rb := a.s.stats.trashReclaimed.Load(), b.s.stats.trashReclaimed.Load()
	t.Logf("TWO a=%d b=%d total=%d", ra, rb, total.Load())
	if ra+rb != total.Load() {
		t.Fatalf("reclaim ops %d+%d != entries %d", ra, rb, total.Load())
	}
}

// Forks and time travel of a volume with trash: a time-travel session at a
// stamp before the reclaim still sees the retired tree in the trash; a fork
// at that stamp gets its own pending row and reclaims its own copy; the
// parent's history is untouched by the child's reclaim.
func TestTrashForkTimeTravel(t *testing.T) {
	kv, prefix := testKV(t)
	e := envOn(t, kv, prefix, true) // reclaimer started below
	c := e.dial("ft", "c1", false, "")
	wipeAfter(t, e.kv, e.prefix, "ft", "ftk")
	gt := c.globalTrash()
	ino, _ := c.mkTree(wire2.RootIno, "t", 2, 3)
	st := c.retire(wire2.RootIno, "t", ino, gt).Stamp
	if !pending(t, e.kv, e.prefix, "ft") {
		t.Fatal("retire did not mark pending")
	}
	e.s.trash.started.Store(false)
	go e.s.trashLoop()
	waitEmpty(t, c, gt, 10*time.Second)
	waitFor(t, "trash settled", func() bool { return !pending(t, e.kv, e.prefix, "ft") })
	tt := e.dialAt("ft", st, "")
	in := tt.look(gt, fmt.Sprint(ino))
	if in == nil || len(tt.names(in.Ino, 100)) != 2 {
		t.Fatalf("time travel at the retire stamp: %+v", in)
	}
	c.fork("ftk", st)
	k := e.dial("ftk", "c2", false, "")
	if in := k.look(gt, fmt.Sprint(ino)); in != nil {
		// not reclaimed yet: fine; it must go
		_ = in
	}
	waitEmpty(t, k, gt, 10*time.Second)
	waitFor(t, "trash settled", func() bool { return !pending(t, e.kv, e.prefix, "ftk") })
	if k.look(wire2.RootIno, "t") != nil {
		t.Fatal("fork sees the retired tree outside the trash")
	}
	tt2 := e.dialAt("ft", st, "")
	if in := tt2.look(gt, fmt.Sprint(ino)); in == nil || len(tt2.names(in.Ino, 100)) != 2 {
		t.Fatalf("parent history changed by the fork's reclaim: %+v", in)
	}
}

// Reclaim throughput of one volume: one retired tree of SFS_TRASH_TP
// entries (default 2,000), time until the trash is empty.
func TestTrashThroughput(t *testing.T) {
	n := 2000
	if s := os.Getenv("SFS_TRASH_TP"); s != "" {
		fmt.Sscan(s, &n)
	}
	kv, prefix := testKV(t)
	e := envOn(t, kv, prefix, true) // started after the tree is built
	wipeAfter(t, kv, prefix, "tp")
	c := e.dial("tp", "c", false, "")
	gt := c.globalTrash()
	dirs := n / 101
	ino, k := c.mkTree(wire2.RootIno, "big", dirs, 100)
	c.retire(wire2.RootIno, "big", ino, gt)
	e.s.trash.started.Store(false)
	t0 := time.Now()
	go e.s.trashLoop()
	waitEmpty(t, c, gt, 10*time.Minute)
	d := time.Since(t0)
	t.Logf("THROUGHPUT entries=%d in %v = %.0f ops/s", k, d.Round(time.Millisecond), float64(k)/d.Seconds())
}
