package client2

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/netfault"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Durability under partitions and crashes (lease.go contract). The client
// under test reaches metad through a netfault proxy that drops everything
// while cut (no firewall involved); other clients connect directly.

type henv struct {
	t          *testing.T
	ops, http  string
	pops, phtp *netfault.Proxy
	all        []*Client
	tls        *tlsPair // SFS_TEST_TLS (tls_test.go): metad on require, clients pinned
}

func newHenv(t *testing.T, ttl time.Duration) *henv {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	cfg.LeaseTTL, cfg.Cool = ttl, 500*time.Millisecond
	var kv metad.KV = metad.NewMemKV()
	if os.Getenv("SFS_FDB") != "" { // -tags fdb: real FoundationDB, keys under a fresh prefix
		var err error
		if kv, err = metad.OpenKV("fdb", os.Getenv("SFS_FDB_CLUSTER")); err != nil {
			t.Fatal(err)
		}
		cfg.Prefix = fmt.Sprintf("sfstest-c2-%d", time.Now().UnixNano())
		t.Cleanup(func() { metad.Wipe(kv, cfg.Prefix, "hv") })
	}
	tp := testTLS(t)
	tp.server(&cfg)
	s, err := metad.New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(s.WrapTLS(ol, hl))
	e := &henv{t: t, ops: ol.Addr().String(), http: hl.Addr().String(), tls: tp}
	if e.pops, err = netfault.Listen("127.0.0.1:0", e.ops); err != nil {
		t.Fatal(err)
	}
	if e.phtp, err = netfault.Listen("127.0.0.1:0", e.http); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, c := range e.all {
			c.Close()
		}
		e.pops.Close()
		e.phtp.Close()
		s.Close()
	})
	return e
}

// client: viaProxy = partitionable. cache "" = fresh.
func (e *henv) client(id, cache string, viaProxy bool, reqTimeout time.Duration) *Client {
	if cache == "" {
		cache = e.t.TempDir()
	}
	ops, http := e.ops, e.http
	if viaProxy {
		ops, http = e.pops.Addr(), e.phtp.Addr()
	}
	c, err := New(Config{Metad: ops, HTTP: http, Vol: "hv", Cache: cache, ID: id, Mountpoint: "/x", ReqTimeout: reqTimeout, TLS: e.tls.client()})
	if err != nil {
		e.t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		e.t.Fatal(err)
	}
	e.all = append(e.all, c)
	return c
}

func (e *henv) cut()  { e.pops.Cut(); e.phtp.Cut() }
func (e *henv) heal() { e.pops.Heal(); e.phtp.Heal() }

// lcreate: create + small content under A's lease (acknowledged = returns 0).
func lcreate(t *testing.T, c *Client, dir uint64, name, data string) (uint64, syscall.Errno) {
	in, _, handled, errno := c.leasedNew(wire2.OCreate, dir, name, 0o644, 0, 0, true, "")
	if !handled {
		t.Fatalf("create %s: not handled under the lease", name)
	}
	if errno != 0 {
		return 0, errno
	}
	if data != "" {
		fd, _ := c.file(in.Ino)
		fd.observe(in)
		if _, err := fd.write([]byte(data), 0); err != nil {
			t.Fatal(err)
		}
		if errno := fd.publish(); errno != 0 {
			return in.Ino, errno
		}
	}
	return in.Ino, 0
}

// names lists dir straight from metad (no cache).
func names(t *testing.T, c *Client, dir uint64) []string {
	all, _, _, errno := c.readdirPlus(dir)
	if errno != 0 {
		t.Fatalf("readdir: %v", errno)
	}
	var out []string
	for _, e := range all {
		out = append(out, e.Name)
	}
	sort.Strings(out)
	return out
}

func serverData(t *testing.T, c *Client, dir uint64, name string) string {
	r, errno := c.call(wire2.Req{Op: wire2.OLookup, Parent: dir, Name: name})
	if errno != 0 {
		t.Fatalf("lookup %s: %v", name, errno)
	}
	return string(r.Inode.Inline)
}

func leasedDir(t *testing.T, a *Client, name string) uint64 {
	d := sharedMkdir(t, a, 1, name)
	a.requestLease(d, "test")
	waitLease(t, a, d)
	return d
}

func TestPartitionShorterThanTTL(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", true, 2*time.Second)
	b := e.client("b", "", false, 2*time.Second)
	d := leasedDir(t, a, "short")
	for i := 0; i < 5; i++ {
		lcreate(t, a, d, fmt.Sprintf("f%d", i), fmt.Sprintf("v%d", i))
	}
	e.cut()
	time.Sleep(200 * time.Millisecond)
	if _, errno := lcreate(t, a, d, "during", "x"); errno != 0 { // lease still valid: local apply
		t.Fatalf("create during a short partition: %v", errno)
	}
	time.Sleep(800 * time.Millisecond)
	e.heal()
	if errno := a.flushFor(d); errno != 0 {
		t.Fatalf("fsync dir after heal: %v", errno)
	}
	got := names(t, b, d)
	if len(got) != 6 || len(a.Losses()) != 0 {
		t.Fatalf("B sees %v, losses %v", got, a.Losses())
	}
}

func TestPartitionLongerThanTTLNoWriterReplays(t *testing.T) {
	e := newHenv(t, 2*time.Second)
	a := e.client("a", "", true, 1500*time.Millisecond)
	b := e.client("b", "", false, 2*time.Second)
	d := leasedDir(t, a, "long")
	e.cut()
	t0 := time.Now()
	for i := 0; i < 3; i++ { // acknowledged, not durable
		if _, errno := lcreate(t, a, d, fmt.Sprintf("f%d", i), fmt.Sprintf("v%d", i)); errno != 0 {
			t.Fatalf("create f%d: %v", i, errno)
		}
	}
	// after TTL/2 without a renew (metad silent: partitioned): self-fenced,
	// a new op is not applied locally; it goes to shared mode at once
	time.Sleep(time.Until(t0.Add(1100 * time.Millisecond)))
	t1 := time.Now()
	_, _, handled, errno := a.leasedNew(wire2.OCreate, d, "fenced", 0o644, 0, 0, true, "")
	if handled || errno != 0 {
		t.Fatalf("op on a fenced lease: handled=%v errno=%v, want shared mode", handled, errno)
	}
	if w := time.Since(t1); w > 100*time.Millisecond {
		t.Fatalf("fenced op waited %v before going to shared mode", w)
	}
	if errno := a.flushFor(d); errno != syscall.ETIMEDOUT {
		t.Fatalf("fsync while partitioned: %v, want ETIMEDOUT", errno)
	}
	time.Sleep(time.Until(t0.Add(5 * time.Second))) // 2.5 × TTL: expired at metad
	// another client READS the subtree meanwhile: allowed, does not break it
	if _, errno := b.call(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "f0"}); errno != syscall.ENOENT {
		t.Fatalf("B lookup during the partition: %v", errno)
	}
	e.heal()
	if errno := a.flushFor(d); errno != 0 {
		t.Fatalf("fsync after heal: %v", errno)
	}
	if got := names(t, b, d); strings.Join(got, ",") != "f0,f1,f2" {
		t.Fatalf("after heal B sees %v, want f0,f1,f2", got)
	}
	if serverData(t, b, d, "f1") != "v1" || len(a.Losses()) != 0 || a.stats.lostOps.Load() != 0 {
		t.Fatalf("data %q losses %v", serverData(t, b, d, "f1"), a.Losses())
	}
	// (A's lease is live again after the replay; B's reads did not recall it)
	ino, _ := a.allocIno()
	if _, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "after", Mode: 0o644, NewIno: ino}); errno != 0 {
		t.Fatal(errno)
	}
}

func TestPartitionLongerThanTTLConflictServerWins(t *testing.T) {
	e := newHenv(t, 2*time.Second)
	a := e.client("a", "", true, 1500*time.Millisecond)
	b := e.client("b", "", false, 3*time.Second)
	d := leasedDir(t, a, "conf")
	keep, _ := lcreate(t, a, d, "keep", "k") // durable before the cut
	if errno := a.flushFor(d); errno != 0 {
		t.Fatal(errno)
	}
	e.cut()
	ino0, _ := lcreate(t, a, d, "f0", "v0")
	lcreate(t, a, d, "f1", "v1")
	if h, errno := a.leasedRename(d, "keep", d, "kept", 0); !h || errno != 0 {
		t.Fatal(h, errno)
	}
	// an "open file" of f0 at the time of the loss
	fd0, _ := a.file(ino0)
	fd0.mu.Lock()
	fd0.opens++
	fd0.mu.Unlock()
	h0 := &handle{fd: fd0}
	time.Sleep(2500 * time.Millisecond) // expired at metad
	bino, _ := b.allocIno()
	if _, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "fromB", Mode: 0o644, NewIno: bino}); errno != 0 {
		t.Fatalf("B create in the expired subtree: %v", errno)
	}
	e.heal()
	waitFor(t, func() bool { return a.stats.leaseLosses.Load() == 1 })
	var lost []string
	for _, l := range a.Losses() {
		s := l.Op + ":" + l.Name
		if l.Op == wire2.ORename {
			s += "->" + l.Name2
		}
		lost = append(lost, s)
	}
	sort.Strings(lost)
	if strings.Join(lost, " ") != "create:f0 create:f1 rename:keep->kept" {
		t.Fatalf("loss report %v", lost)
	}
	recs, _ := filepath.Glob(filepath.Join(a.cfg.Cache, "lost", "lost-*.jsonl"))
	if len(recs) != 1 {
		t.Fatalf("durable loss records %v", recs)
	}
	if b, _ := os.ReadFile(recs[0]); strings.Count(string(b), "\n") != 3 {
		t.Fatalf("loss record:\n%s", b)
	}
	if got := strings.Join(names(t, b, d), ","); got != "fromB,keep" {
		t.Fatalf("server state %s", got)
	}
	// the open file fails loudly; the subtree is usable again without a restart
	if _, errno := h0.Read(nil, make([]byte, 4), 0); errno != syscall.EIO {
		t.Fatalf("read of a lost open file: %v", errno)
	}
	if in, errno := a.lookup(d, "keep"); errno != 0 || in.Ino != keep {
		t.Fatalf("lookup after loss: %v", errno)
	}
	if _, errno := a.lookup(d, "f0"); errno != syscall.ENOENT {
		t.Fatalf("lookup of a lost create: %v", errno)
	}
	ents, errno := a.readdir(d)
	if errno != 0 || len(ents) != 2 {
		t.Fatalf("A readdir after loss: %v %v", ents, errno)
	}
	ino, _ := a.allocIno()
	if _, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "again", Mode: 0o644, NewIno: ino}); errno != 0 {
		t.Fatalf("create after loss: %v", errno)
	}
}

// crash (no flush, no release) with a journal on disk → replay on restart
func TestCrashJournalReplay(t *testing.T) {
	for _, conflict := range []bool{false, true} {
		t.Run(fmt.Sprintf("conflict=%v", conflict), func(t *testing.T) {
			e := newHenv(t, 1500*time.Millisecond)
			cache := t.TempDir()
			a := e.client("a", cache, true, 2*time.Second)
			b := e.client("b", "", false, 3*time.Second)
			d := leasedDir(t, a, "crash")
			lcreate(t, a, d, "durable", "d")
			if errno := a.flushFor(d); errno != 0 {
				t.Fatal(errno)
			}
			// Cut holds bytes rather than dropping them (netfault): a batch
			// the flusher sends while cut reaches metad when the network
			// heals, even though the process died. So the heal comes after
			// B's conflicting change: whatever A sent is then rejected, and
			// the outcome does not depend on when the 5 ms flusher ran.
			e.cut()
			lcreate(t, a, d, "j1", "one")
			lcreate(t, a, d, "j2", "two")
			a.leasedUnlink(d, "durable")
			a.Close()
			if conflict {
				time.Sleep(2 * time.Second) // A's lease expired at metad
				bino, _ := b.allocIno()
				if _, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "fromB", Mode: 0o644, NewIno: bino}); errno != 0 {
					t.Fatal(errno)
				}
			}
			e.heal()
			a2 := e.client("a", cache, false, 2*time.Second)
			got := strings.Join(names(t, b, d), ",")
			if !conflict {
				if got != "j1,j2" || a2.stats.replayedOps.Load() != 3 || len(a2.Losses()) != 0 {
					t.Fatalf("after replay: %s replayed=%d losses=%v", got, a2.stats.replayedOps.Load(), a2.Losses())
				}
				if serverData(t, b, d, "j2") != "two" {
					t.Fatal("j2 content")
				}
			} else {
				if got != "durable,fromB" || len(a2.Losses()) != 3 {
					t.Fatalf("after conflict: %s losses=%v", got, a2.Losses())
				}
			}
			if js, _ := filepath.Glob(filepath.Join(cache, "journal-*")); len(js) != 0 {
				t.Fatalf("journal left behind: %v", js)
			}
		})
	}
}

// a batch that committed just before the crash (journal has its send line
// but not its commit) is not applied twice on replay
func TestCrashAfterCommitReplayIdempotent(t *testing.T) {
	e := newHenv(t, 1500*time.Millisecond)
	cache := t.TempDir()
	a := e.client("a", cache, false, 2*time.Second)
	b := e.client("b", "", false, 3*time.Second)
	d := leasedDir(t, a, "idem")
	lcreate(t, a, d, "x1", "1")
	if errno := a.flushFor(d); errno != 0 {
		t.Fatal(errno)
	}
	l := a.leaseFor(d)
	l.mu.Lock()
	jp := l.j.path
	l.mu.Unlock()
	a.Close()
	// drop the commit lines: the crash happened between commit and journal write
	raw, _ := os.ReadFile(jp)
	var keep []string
	for _, ln := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if !strings.HasPrefix(ln, `{"c":`) {
			keep = append(keep, ln)
		}
	}
	os.WriteFile(jp, []byte(strings.Join(keep, "\n")+"\n"), 0o600)
	a2 := e.client("a", cache, false, 2*time.Second)
	if len(a2.Losses()) != 0 || a2.stats.replayedOps.Load() != 1 {
		t.Fatalf("losses %v replayed %d", a2.Losses(), a2.stats.replayedOps.Load())
	}
	if got := strings.Join(names(t, b, d), ","); got != "x1" {
		t.Fatalf("server %s", got)
	}
}

// fsync returns only once the ops are committed in metad
func TestFsyncIsDurabilityPoint(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", true, 1500*time.Millisecond)
	b := e.client("b", "", false, 2*time.Second)
	d := leasedDir(t, a, "fs")
	l := a.leaseFor(d)
	l.mu.Lock()
	l.timer = time.AfterFunc(time.Hour, func() {}) // no timed flush: only fsync sends
	l.mu.Unlock()
	lcreate(t, a, d, "a1", "x")
	l.mu.Lock()
	queued := len(l.ops)
	l.mu.Unlock()
	if queued != 1 {
		t.Fatalf("queued %d", queued)
	}
	if errno := a.flushFor(d); errno != 0 {
		t.Fatal(errno)
	}
	l.mu.Lock()
	if len(l.ops) != 0 || l.committed != l.jseq {
		t.Fatalf("fsync returned with %d ops queued, committed %d/%d", len(l.ops), l.committed, l.jseq)
	}
	l.mu.Unlock()
	if serverData(t, b, d, "a1") != "x" {
		t.Fatal("fsync returned before the op was committed")
	}
	if a.leaseFor(d) == nil || a.stats.recalls.Load() != 0 {
		t.Fatal("B's reads recalled A's lease")
	}
	d2 := leasedDir(t, a, "fs2")
	e.cut()
	lcreate(t, a, d2, "a2", "y")
	t0 := time.Now()
	if errno := a.flushFor(d2); errno != syscall.ETIMEDOUT {
		t.Fatalf("fsync while partitioned: %v", errno)
	}
	if w := time.Since(t0); w > 2500*time.Millisecond {
		t.Fatalf("fsync blocked %v", w)
	}
	// metad does not have it (B reads the committed state, no recall)
	if _, errno := b.call(wire2.Req{Op: wire2.OLookup, Parent: d2, Name: "a2"}); errno != syscall.ENOENT {
		t.Fatalf("a2 visible although fsync failed: %v", errno)
	}
	e.heal()
	d = d2
	if errno := a.flushFor(d); errno != 0 {
		t.Fatal(errno)
	}
	if serverData(t, b, d, "a2") != "y" {
		t.Fatal("a2 not durable after fsync")
	}
}

// Part 2: every request has a deadline; the mount recovers by itself.
func TestDeadlineWhileUnreachable(t *testing.T) {
	e := newHenv(t, 10*time.Second)
	a := e.client("a", "", true, 2*time.Second)
	d := leasedDir(t, a, "dl") // a leased, loaded subtree: served from cache
	lcreate(t, a, d, "cached", "c")
	a.flushFor(d)
	e.cut()
	time.Sleep(100 * time.Millisecond)
	var worst time.Duration
	for i, op := range []func() syscall.Errno{
		func() syscall.Errno { _, e := a.getattr(1, true); return e },
		func() syscall.Errno { _, e := a.call(wire2.Req{Op: wire2.OLookup, Parent: 1, Name: "nope"}); return e },
		func() syscall.Errno {
			ino, _ := a.allocIno()
			_, e := a.call(wire2.Req{Op: wire2.OCreate, Parent: 1, Name: "x", NewIno: ino, Mode: 0o644})
			return e
		},
		func() syscall.Errno { _, _, _, e := a.readdirPlus(1); return e },
	} {
		t0 := time.Now()
		errno := op()
		dt := time.Since(t0)
		worst = max(worst, dt)
		if errno != syscall.ETIMEDOUT || dt > 2600*time.Millisecond {
			t.Fatalf("op %d during the partition: %v after %v, want ETIMEDOUT ≤ deadline", i, errno, dt)
		}
	}
	// served from the leased cache while it is valid
	t0 := time.Now()
	if in, errno := a.lookup(d, "cached"); errno != 0 || in == nil || time.Since(t0) > 50*time.Millisecond {
		t.Fatalf("cached lookup under a valid lease: %v (%v)", errno, time.Since(t0))
	}
	time.Sleep(4 * time.Second) // well past the dead-connection detection
	if a.k.connected() {
		t.Fatal("silent connection not detected")
	}
	e.heal()
	waitFor(t, func() bool { _, e := a.getattr(1, true); return e == 0 })
	ino, _ := a.allocIno()
	if _, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: 1, Name: "after", NewIno: ino, Mode: 0o644}); errno != 0 {
		t.Fatalf("after heal: %v", errno)
	}
	t.Logf("worst op during the partition: %v (deadline 2 s)", worst)
}

// 30 s outage with the default 15 s deadline: no op blocks longer than the
// deadline (+ slack); the mount recovers by itself. SFS_LONG=1.
func TestDeadline30sOutage(t *testing.T) {
	if os.Getenv("SFS_LONG") == "" {
		t.Skip("SFS_LONG=1")
	}
	e := newHenv(t, 10*time.Second)
	a := e.client("a", "", true, 0) // default deadline
	d := leasedDir(t, a, "out")
	lcreate(t, a, d, "c0", "x")
	a.flushFor(d)
	e.cut()
	t0 := time.Now()
	type st struct {
		n            int
		worst        time.Duration
		ok, timedout int
	}
	res := map[string]*st{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	run := func(name string, f func() syscall.Errno) {
		defer wg.Done()
		for time.Since(t0) < 30*time.Second {
			s := time.Now()
			errno := f()
			dt := time.Since(s)
			mu.Lock()
			r := res[name]
			if r == nil {
				r = &st{}
				res[name] = r
			}
			r.n++
			r.worst = max(r.worst, dt)
			if errno == 0 {
				r.ok++
			} else if errno == syscall.ETIMEDOUT {
				r.timedout++
			}
			mu.Unlock()
		}
	}
	i := 0
	wg.Add(5)
	go run("shared create", func() syscall.Errno { i++; _, e := a.LibCreateFile(1, fmt.Sprintf("s%d", i), []byte("x")); return e })
	go run("leased create", func() syscall.Errno {
		_, e := a.LibCreateFile(d, fmt.Sprintf("l%d", time.Now().UnixNano()), []byte("x"))
		return e
	})
	go run("stat uncached", func() syscall.Errno { _, e := a.getattr(1, true); return e })
	go run("lookup cached (lease)", func() syscall.Errno { _, e := a.lookup(d, "c0"); return e })
	go run("fsync dir", func() syscall.Errno { return a.flushFor(d) })
	wg.Wait()
	e.heal()
	waitFor(t, func() bool { _, e := a.getattr(1, true); return e == 0 })
	if _, errno := a.LibCreateFile(1, "after", []byte("y")); errno != 0 {
		t.Fatalf("after heal: %v", errno)
	}
	for name, r := range res {
		t.Logf("%-22s n=%d ok=%d etimedout=%d worst=%v", name, r.n, r.ok, r.timedout, r.worst.Round(time.Millisecond))
		if r.worst > 15*time.Second+time.Second {
			t.Errorf("%s blocked %v (> deadline 15 s)", name, r.worst)
		}
	}
}
