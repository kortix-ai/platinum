package client2

import (
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"net"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/netfault"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Ref updates (git-style: O_EXCL lock file, read the ref, write the lock,
// fsync, rename over the ref) from clients whose metad connection drops
// (reset) every so often, one of them taking a lease on the refs dir right
// after a reconnect. Every acknowledged update must be on the final chain
// of its ref, and no two acknowledged updates may build on the same base
// (the swarm's LOST ACK / LOST UPDATE). SFS_REFCAS_SEED, SFS_REFCAS_D.

type casAck struct {
	ref, id, prev string
	n             int64
	lockIno       uint64 // the lock file's inode (it becomes the ref)
	trace         string // what this update saw (printed with an anomaly)
}

func casOnce(c *Client, dir uint64, ref, id string) (casAck, bool, string) {
	lock := ref + ".lock"
	var f *File
	start := time.Now()
	for try := 0; ; try++ {
		var e syscall.Errno
		f, _, e = c.Create(dir, lock, 0o644, true, false)
		if e == 0 {
			break
		}
		if e != syscall.EEXIST {
			return casAck{}, false, "lock:" + e.Error()
		}
		if time.Since(start) > 300*time.Millisecond {
			return casAck{}, false, "busy"
		}
		time.Sleep(time.Duration(1<<min(try, 5)) * time.Millisecond)
	}
	abort := func(why string) (casAck, bool, string) {
		f.Close()
		c.Unlink(dir, lock)
		return casAck{}, false, why
	}
	n, prev := int64(0), "root"
	t0 := time.Now()
	lockIno := f.Ino
	trace := ""
	if in, e := c.Lookup(dir, ref); e == 0 {
		trace = fmt.Sprintf("lock ino %d; ref lookup ino %d ver %d fresh=%v loaded=%v", lockIno, in.Ino, in.Ver, c.fresh(), c.isLoaded(dir))
		rf, e := c.OpenIno(in.Ino, false)
		if e != 0 {
			return abort("refopen:" + e.Error())
		}
		b, _, e := rf.ReadAll()
		rf.Close()
		if e != 0 {
			return abort("refread:" + e.Error())
		}
		fs := strings.Fields(string(b))
		if len(fs) != 3 {
			srv := "?"
			if r, e := c.call(wire2.Req{Op: wire2.OLookup, Parent: dir, Name: ref}); e == 0 && r.Inode != nil {
				srv = fmt.Sprintf("ino %d ver %d size %d inline %d", r.Inode.Ino, r.Inode.Ver, r.Inode.Size, len(r.Inode.Inline))
			}
			return abort(fmt.Sprintf("refbad %q: read ino %d ver %d size %d (%s); metad now: %s", b, in.Ino, in.Ver, in.Size, trace, srv))
		}
		n, _ = strconv.ParseInt(fs[0], 10, 64)
		prev = fs[1]
	} else if e == syscall.ENOENT {
		trace = fmt.Sprintf("lock ino %d; ref lookup ENOENT fresh=%v loaded=%v", lockIno, c.fresh(), c.isLoaded(dir))
	} else if e != syscall.ENOENT {
		return abort("reflookup:" + e.Error())
	}
	rec := casAck{ref: ref, id: id, prev: prev, n: n + 1, lockIno: lockIno}
	e := f.WriteAt([]byte(fmt.Sprintf("%d %s %s\n", n+1, id, prev)), 0)
	if e == 0 {
		e = f.Fsync()
	}
	if e2 := f.Close(); e == 0 {
		e = e2
	}
	if e != 0 {
		c.Unlink(dir, lock)
		return casAck{}, false, "lockwrite:" + e.Error()
	}
	e = c.Rename(dir, lock, dir, ref, 0)
	rec.trace = fmt.Sprintf("%s; rename errno %v at %s (+%v)", trace, e, time.Now().Format("15:04:05.000"), time.Since(t0).Round(time.Millisecond))
	if e != 0 {
		c.Unlink(dir, lock)
		return rec, false, "rename:" + e.Error()
	}
	return rec, true, ""
}

func TestRefCASAcrossReconnects(t *testing.T) {
	seed := time.Now().UnixNano()
	if s := os.Getenv("SFS_REFCAS_SEED"); s != "" {
		seed, _ = strconv.ParseInt(s, 10, 64)
	}
	d := 4 * time.Second
	if s := os.Getenv("SFS_REFCAS_D"); s != "" {
		d, _ = time.ParseDuration(s)
	}
	for _, fault := range []string{"reset", "widen", "restart", "lag", "recall"} {
		for _, lease := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/lease=%v", fault, lease), func(t *testing.T) { refCASRun(t, seed, d, lease, fault) })
		}
	}
}

// casEnv: metad restartable in place (same addresses, same store); A and A2
// reach it through a proxy; B too when metad restarts (every client drops).
type casEnv struct {
	*henv
	mu     sync.Mutex
	kv     metad.KV
	cfg    metad.Config
	s      *metad.Server
	ol, hl string
}

func newCasEnv(t *testing.T) *casEnv {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	cfg.LeaseTTL, cfg.Cool = 2*time.Second, 500*time.Millisecond
	var kv metad.KV = metad.NewMemKV()
	if os.Getenv("SFS_FDB") != "" { // -tags fdb: real FoundationDB, keys under a fresh prefix
		var err error
		if kv, err = metad.OpenKV("fdb", os.Getenv("SFS_FDB_CLUSTER")); err != nil {
			t.Fatal(err)
		}
		cfg.Prefix = fmt.Sprintf("sfstest-cas-%d", time.Now().UnixNano())
		t.Cleanup(func() { metad.Wipe(kv, cfg.Prefix, "hv") })
	}
	tp := testTLS(t)
	tp.server(&cfg)
	e := &casEnv{henv: &henv{t: t, tls: tp}, kv: kv, cfg: cfg}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	e.ol, e.hl = ol.Addr().String(), hl.Addr().String()
	e.start(ol, hl)
	e.ops, e.http = e.ol, e.hl
	var err error
	if e.pops, err = netfault.Listen("127.0.0.1:0", e.ol); err != nil {
		t.Fatal(err)
	}
	if e.phtp, err = netfault.Listen("127.0.0.1:0", e.hl); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, c := range e.all {
			c.Close()
		}
		e.pops.Close()
		e.phtp.Close()
		e.mu.Lock()
		e.s.Close()
		e.mu.Unlock()
	})
	return e
}

func (e *casEnv) start(ol, hl net.Listener) {
	s, err := metad.New(e.cfg, e.kv)
	if err != nil {
		e.t.Fatal(err)
	}
	s.Serve(s.WrapTLS(ol, hl))
	e.s = s
}

// restart: metad dies (every connection drops, its in-memory state is gone)
// and a new one starts on the same addresses and store.
func (e *casEnv) restart() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.s.Close()
	for {
		ol, err1 := net.Listen("tcp", e.ol)
		hl, err2 := net.Listen("tcp", e.hl)
		if err1 == nil && err2 == nil {
			e.start(ol, hl)
			return
		}
		if ol != nil {
			ol.Close()
		}
		if hl != nil {
			hl.Close()
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func refCASRun(t *testing.T, seed int64, d time.Duration, useLease bool, fault string) {
	t.Logf("seed %d", seed)
	e := newCasEnv(t)
	a := e.client("A", "", true, 2*time.Second)   // through the proxy: its connection drops
	a2 := e.client("A2", "", true, 2*time.Second) // a second dropping client
	b := e.client("B", "", false, 2*time.Second)
	clients := map[string]*Client{"A": a, "A2": a2, "B": b}
	var dir, top uint64
	if fault == "recall" {
		// A made the layout: its mkdir lease covers refs, which it creates
		// under that lease; B's ops under top recall it while A's sandboxes
		// update refs (the swarm's start-up)
		in, e := a.Mkdir(1, "top", 0o755)
		if e != 0 {
			t.Fatal(e)
		}
		top = in.Ino
		waitLease(t, a, top)
		rin, e := a.Mkdir(top, "refs", 0o755)
		if e != 0 {
			t.Fatal(e)
		}
		dir = rin.Ino
	} else {
		dir = sharedMkdir(t, b, 1, "refs")
	}
	refs := []string{"r0", "r1", "r2"}
	// every client's applied events in the refs dir (printed with an anomaly)
	var evMu sync.Mutex
	evLog := map[*Client][]string{}
	lag := fault == "lag" || fault == "restart" // A's and A2's streams stall now and then past the settle bound
	lr := rand.New(rand.NewSource(seed + 99))
	hook := func(c *Client, ev *wire2.Event) {
		var line string
		if ev.Parent == dir || ev.Parent2 == dir {
			rec := uint64(0)
			if ev.Inode != nil {
				rec = ev.Inode.Ino
			}
			c.mu.Lock() // before evMu (the dirent hook takes evMu under c.mu)
			cur := uint64(0)
			if dc := c.dirs[dir]; dc != nil {
				cur = dc.ents[ev.Name2].Ino
				if ev.Name2 == "" {
					cur = dc.ents[ev.Name].Ino
				}
			}
			c.mu.Unlock()
			line = fmt.Sprintf("%s %s %s->%s ino %d rec %d ino2 %d by %s; cache before: %d; at %s", ev.Stamp, ev.Kind, ev.Name, ev.Name2, ev.Ino, rec, ev.Ino2, ev.By, cur, time.Now().Format("15:04:05.000"))
		}
		evMu.Lock()
		if line != "" {
			evLog[c] = append(evLog[c], line)
		}
		x := lr.Intn(400)
		evMu.Unlock()
		if lag && (c == a || c == a2) && x == 0 {
			time.Sleep(2500 * time.Millisecond)
		}
	}
	testEventHook.Store(&hook)
	t.Cleanup(func() { testEventHook.Store(nil) })
	dh := func(c *Client, parent uint64, name string, ino uint64, why string) {
		if parent != dir || strings.HasSuffix(name, ".lock") {
			return
		}
		_, file, line, _ := runtime.Caller(3)
		evMu.Lock()
		evLog[c] = append(evLog[c], fmt.Sprintf("WRITE %s->%d (%s from %s:%d) at %s", name, ino, why, filepath.Base(file), line, time.Now().Format("15:04:05.000")))
		evMu.Unlock()
	}
	testDirentHook.Store(&dh)
	if fault == "widen" {
		// as reset, with every lease load paused between its read and its
		// install: a recall answered meanwhile lets another client's change
		// commit and be applied first (the window that put an older listing
		// back); SFS_LOAD_WIDEN_MS sets the pause (default 30)
		ms := 30
		if s := os.Getenv("SFS_LOAD_WIDEN_MS"); s != "" {
			ms, _ = strconv.Atoi(s)
		}
		lh := func(c *Client, dir uint64) { time.Sleep(time.Duration(ms) * time.Millisecond) }
		testLoadHook.Store(&lh)
		t.Cleanup(func() { testLoadHook.Store(nil) })
	}
	t.Cleanup(func() { testDirentHook.Store(nil) })
	dumpEvents := func(who string, c *Client, ref string) {
		evMu.Lock()
		defer evMu.Unlock()
		for _, l := range evLog[c] {
			if strings.Contains(l, " "+ref+"->") || strings.Contains(l, "->"+ref+" ") || strings.Contains(l, ref+".lock") || strings.HasPrefix(l, "WRITE "+ref+"->") {
				t.Logf("    %s applied: %s", who, l)
			}
		}
	}
	var mu sync.Mutex
	var acks, maybes []casAck // maybes: renames that failed (their outcome may be unknown)
	var fails = map[string]int{}
	stop := make(chan struct{})
	var wg sync.WaitGroup
	worker := func(c *Client, name string, k int) {
		defer wg.Done()
		rng := rand.New(rand.NewSource(seed + int64(k)))
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			ref := refs[rng.Intn(len(refs))]
			rec, ok, why := casOnce(c, dir, ref, fmt.Sprintf("%s.w%d.c%d", name, k, i))
			mu.Lock()
			if ok {
				acks = append(acks, rec)
			} else if rec.id != "" {
				maybes = append(maybes, rec)
				fails[strings.SplitN(why, ":", 2)[0]]++
			} else {
				fails[strings.SplitN(why, ":", 2)[0]]++
				if strings.HasPrefix(why, "refbad") && fails[strings.SplitN(why, ":", 2)[0]] <= 3 {
					t.Logf("%s %s", name, why)
				}
			}
			mu.Unlock()
			time.Sleep(time.Duration(rng.Intn(3)) * time.Millisecond)
		}
	}
	for k := 0; k < 3; k++ {
		wg.Add(3)
		go worker(a, "A", k)
		go worker(a2, "A2", 10+k)
		go worker(b, "B", 20+k)
	}
	rng := rand.New(rand.NewSource(seed))
	resets, leases := 0, 0
	t0 := time.Now()
	for time.Since(t0) < d {
		time.Sleep(time.Duration(50+rng.Intn(250)) * time.Millisecond)
		if fault == "widen" {
			e.pops.Reset()
			e.phtp.Reset()
		} else if fault == "recall" {
			switch rng.Intn(4) {
			case 0:
				b.Lookup(top, "refs") // B's walk recalls A's lease on top
				b.Readdir(dir)
			case 1:
				e.pops.Reset()
				e.phtp.Reset()
				b.Readdir(dir)
			case 2:
				a.requestLease(top, "busy")
				leases++
			default:
				f, _, e := b.Create(top, fmt.Sprintf("b%d", resets), 0o644, true, false)
				if e == 0 {
					f.Close()
				}
			}
		} else if fault == "restart" {
			e.restart()
		} else if fault == "lag" {
			if rng.Intn(3) == 0 {
				e.pops.Reset()
				e.phtp.Reset()
			}
		} else {
			e.pops.Reset()
			e.phtp.Reset()
		}
		resets++
		if useLease && rng.Intn(2) == 0 {
			a.requestLease(dir, "busy") // right after the reconnect, while others commit renames
			leases++
		}
	}
	close(stop)
	wg.Wait()
	// final refs, straight from metad
	final := map[string]string{}
	for _, ref := range refs {
		r, errno := b.call(wire2.Req{Op: wire2.OLookup, Parent: dir, Name: ref})
		if errno != 0 {
			continue
		}
		fs := strings.Fields(string(r.Inode.Inline))
		if len(fs) == 3 {
			final[ref] = fs[1]
		}
	}
	// an acknowledged update the client later REPORTED lost (its lease was
	// broken while it could not renew: the contract's "server state wins")
	// is not an anomaly: its lock inode is in that client's loss records
	lostIno := map[string]map[uint64]bool{}
	reported := 0
	for name, c := range clients {
		m := map[uint64]bool{}
		for _, lo := range c.Losses() {
			m[lo.Ino], m[lo.NewIno] = true, true
		}
		lostIno[name] = m
	}
	keep := acks[:0]
	for _, x := range acks {
		if lostIno[strings.SplitN(x.id, ".", 2)[0]][x.lockIno] {
			reported++
			maybes = append(maybes, x) // it may still have reached the store before the loss
			continue
		}
		keep = append(keep, x)
	}
	acks = keep
	prevOf := map[string]string{}
	byBase := map[string]string{}
	bad := 0
	for _, m := range maybes {
		prevOf[m.id] = m.prev
	}
	for _, a := range acks {
		prevOf[a.id] = a.prev
		k := a.ref + "|" + a.prev
		if o, ok := byBase[k]; ok {
			t.Errorf("LOST UPDATE ref %s: %s and %s both built on %s", a.ref, o, a.id, a.prev)
			for _, x := range acks {
				if x.id == o || x.id == a.id {
					t.Logf("  %s: %s", x.id, x.trace)
				}
			}
			for name, c := range clients {
				if strings.HasPrefix(o, name+".") || strings.HasPrefix(a.id, name+".") {
					dumpEvents(name, c, a.ref)
				}
			}
			bad++
		}
		byBase[k] = a.id
	}
	for _, a := range acks {
		on := false
		for x, n := final[a.ref], 0; x != "" && x != "root" && n < 100000; n++ {
			if x == a.id {
				on = true
				break
			}
			x = prevOf[x]
		}
		if !on {
			t.Errorf("LOST ACK cas %s on %s (n=%d) not on the final chain", a.id, a.ref, a.n)
			bad++
		}
	}
	t.Logf("lease=%v: %d acked updates (%d more reported lost), %d resets, %d lease requests, failures %v, anomalies %d", useLease, len(acks), reported, resets, leases, fails, bad)
	if len(acks) < 5 {
		t.Fatalf("only %d acked updates", len(acks))
	}
}
