package client2

import (
	"fmt"
	"math/rand"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/checker"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/hostd"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// filterRig: metad (memKV) + a hostd with interest filtering; guests are
// real clients (no FUSE) on the hostd, writers are plain wire clients.
type filterRig struct {
	t            *testing.T
	mdOps, mdHTP string
	hOps, hHTP   string
	h            *hostd.Server
	hcfg         hostd.Config
}

func newFilterRig(t *testing.T, filter bool) *filterRig {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	r := &filterRig{t: t, mdOps: ol.Addr().String(), mdHTP: hl.Addr().String()}
	r.hcfg = hostd.Config{Metad: r.mdOps, MetadHTTP: r.mdHTP, ID: "hostd/ft", CacheDir: t.TempDir(),
		NoFilter: !filter, Heartbeat: 10 * time.Millisecond}
	r.startHostd()
	t.Cleanup(func() { r.h.Close(); s.Close() })
	return r
}

func (r *filterRig) startHostd() {
	h, err := hostd.New(r.hcfg)
	if err != nil {
		r.t.Fatal(err)
	}
	var ol, hl net.Listener
	if r.hOps == "" {
		ol, _ = net.Listen("tcp", "127.0.0.1:0")
		hl, _ = net.Listen("tcp", "127.0.0.1:0")
		r.hOps, r.hHTP = ol.Addr().String(), hl.Addr().String()
	} else {
		for i := 0; i < 100; i++ {
			if ol, err = net.Listen("tcp", r.hOps); err == nil {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		hl, _ = net.Listen("tcp", r.hHTP)
	}
	h.Serve(ol, hl, nil)
	r.h = h
}

func (r *filterRig) guest(id string) *Client {
	c, err := New(Config{Metad: r.hOps, HTTP: r.hHTP, Vol: "fv", Cache: r.t.TempDir(), ID: id, Mountpoint: "/x", NoLeases: true})
	if err != nil {
		r.t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(c.Close)
	return c
}

func (r *filterRig) direct(id string) *checker.Client {
	c := checker.Dial(r.mdOps, "fv", id, false, nil)
	r.t.Cleanup(c.Close)
	return c
}

// staleness: every attr, dentry and complete listing the guest has cached
// equals the server's truth once the guest's stream position passed the
// last write.
func checkCache(t *testing.T, g *Client, truth *checker.Client, lastStamp string) []string {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		st, _ := g.k.stamp.Load().(string)
		g.emu.Lock()
		idle := len(g.evq) == 0 && g.applying == nil
		g.emu.Unlock()
		if st >= lastStamp && idle {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("guest %s stream position %s never reached %s", g.cfg.ID, st, lastStamp)
		}
		time.Sleep(2 * time.Millisecond)
	}
	var bad []string
	g.mu.Lock()
	inodes := map[uint64]wire2.Inode{}
	for k, v := range g.inodes {
		inodes[k] = *v
	}
	dirs := map[uint64]map[string]wire2.Dirent{}
	complete := map[uint64]bool{}
	for k, d := range g.dirs {
		m := map[string]wire2.Dirent{}
		for n, e := range d.ents {
			m[n] = e
		}
		dirs[k], complete[k] = m, d.complete
	}
	g.mu.Unlock()
	// only what the guest can still reach counts: walk cached dentries from
	// the root (a removed dir's leftover record is unreachable, harmless)
	reach := map[uint64]bool{wire2.RootIno: true}
	queue := []uint64{wire2.RootIno}
	for len(queue) > 0 {
		d := queue[0]
		queue = queue[1:]
		for _, e := range dirs[d] {
			if !reach[e.Ino] {
				reach[e.Ino] = true
				queue = append(queue, e.Ino)
			}
		}
	}
	for ino, in := range inodes {
		if !reach[ino] {
			continue
		}
		r, _ := truth.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OGetattr, Ino: ino}}, 5*time.Second)
		if r == nil {
			t.Fatal("truth getattr: no response")
		}
		if r.Errno != 0 {
			bad = append(bad, fmt.Sprintf("ino %d cached (v%d) but gone on the server (errno %d)", ino, in.Ver, r.Errno))
			continue
		}
		s := r.Inode
		if s.Ver != in.Ver || s.Size != in.Size || s.Nlink != in.Nlink || s.Mode != in.Mode {
			bad = append(bad, fmt.Sprintf("ino %d cached v%d size %d nlink %d mode %o, server v%d size %d nlink %d mode %o",
				ino, in.Ver, in.Size, in.Nlink, in.Mode, s.Ver, s.Size, s.Nlink, s.Mode))
		}
	}
	for d, ents := range dirs {
		if !reach[d] {
			continue
		}
		r, _ := truth.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: d, Limit: 10000}}, 5*time.Second)
		if r.Errno != 0 {
			bad = append(bad, fmt.Sprintf("dir %d cached but gone (errno %d)", d, r.Errno))
			continue
		}
		srv := map[string]uint64{}
		for _, e := range r.Dirents {
			srv[e.Name] = e.Ino
		}
		for n, e := range ents {
			if srv[n] != e.Ino {
				bad = append(bad, fmt.Sprintf("dir %d entry %q cached -> %d, server -> %d", d, n, e.Ino, srv[n]))
			}
		}
		if complete[d] {
			for n := range srv {
				if _, ok := ents[n]; !ok {
					bad = append(bad, fmt.Sprintf("dir %d complete listing misses %q", d, n))
				}
			}
		}
	}
	sort.Strings(bad)
	return bad
}

// world: the random workload of the other clients over a small tree.
type world struct {
	mu    sync.Mutex
	rng   *rand.Rand
	dirs  []uint64 // live dirs (root first)
	files []uint64
	last  string
}

func (w *world) note(r *wire2.RespL) {
	if r != nil && r.Stamp != "" && r.Stamp > w.last {
		w.last = r.Stamp
	}
}

func (w *world) pick(xs []uint64) uint64 { return xs[w.rng.Intn(len(xs))] }

func (w *world) step(c *checker.Client) {
	w.mu.Lock()
	op := w.rng.Intn(10)
	d, d2 := w.pick(w.dirs), w.pick(w.dirs)
	name, name2 := fmt.Sprintf("n%d", w.rng.Intn(6)), fmt.Sprintf("n%d", w.rng.Intn(6))
	var f uint64
	if len(w.files) > 0 {
		f = w.pick(w.files)
	}
	coin, size, mode := w.rng.Intn(2), 1+w.rng.Intn(300), uint32(0o600+w.rng.Intn(0o77))
	w.mu.Unlock()
	var r *wire2.RespL
	switch {
	case op <= 1:
		r, _ = c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OCreate, Parent: d, Name: name, Mode: 0o644}}, 5*time.Second)
		if r != nil && r.Errno == 0 && r.Inode != nil {
			w.mu.Lock()
			w.files = append(w.files, r.Inode.Ino)
			w.mu.Unlock()
		}
	case op == 2 && f != 0:
		data := []byte(strings.Repeat("x", size))
		r, _ = c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OPublish, Ino: f, Size: int64(len(data)), Mtime: time.Now().UnixNano(), Data: data}}, 5*time.Second)
	case op == 3:
		r, _ = c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlink, Parent: d, Name: name}}, 5*time.Second)
	case op == 4: // cross-directory rename (files or dirs: ancestor renames)
		r, _ = c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.ORename, Parent: d, Name: name, Parent2: d2, Name2: name2}}, 5*time.Second)
	case op == 5 && f != 0: // hard link
		r, _ = c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLink, Ino: f, Parent: d2, Name: name2}}, 5*time.Second)
	case op == 6:
		r, _ = c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OMkdir, Parent: d, Name: "s" + name, Mode: 0o755}}, 5*time.Second)
		if r != nil && r.Errno == 0 && r.Inode != nil {
			w.mu.Lock()
			if len(w.dirs) < 40 {
				w.dirs = append(w.dirs, r.Inode.Ino)
			}
			w.mu.Unlock()
		}
	case op == 7: // move a dir under another (ancestor rename), or remove it
		if coin == 0 {
			r, _ = c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.ORename, Parent: d, Name: "s" + name, Parent2: d2, Name2: "s" + name2}}, 5*time.Second)
		} else {
			r, _ = c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.ORmdir, Parent: d, Name: "s" + name}}, 5*time.Second)
		}
	case op == 8 && f != 0:
		r, _ = c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetMode, Mode: mode}}, 5*time.Second)
	default:
		r, _ = c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OCreate, Parent: d2, Name: name2, Mode: 0o644}}, 5*time.Second)
	}
	w.mu.Lock()
	w.note(r)
	w.mu.Unlock()
}

// read: the guest looks around (fills its cache, i.e. its interest).
func read(g *Client, w *world, rng *rand.Rand, gi int) {
	w.mu.Lock()
	// each guest looks at its own quarter of the dirs (and rarely the root),
	// so most events are none of its business
	var mine []uint64
	for i, d := range w.dirs {
		if i%4 == gi%4 {
			mine = append(mine, d)
		}
	}
	d := mine[rng.Intn(len(mine))]
	if rng.Intn(20) == 0 {
		d = wire2.RootIno
	}
	var f uint64
	if len(w.files) > 0 && rng.Intn(5) == 0 {
		f = w.pick(w.files)
	}
	w.mu.Unlock()
	switch rng.Intn(4) {
	case 0:
		g.readdir(d)
	case 1:
		g.lookup(d, fmt.Sprintf("n%d", rng.Intn(6)))
	case 2:
		if f != 0 {
			g.getattr(f, false)
		}
	case 3:
		g.lookup(d, fmt.Sprintf("sn%d", rng.Intn(6)))
	}
}

func runWorld(t *testing.T, r *filterRig, seed int64, guests []*Client, rounds int, mid func(round int)) (*world, *checker.Client) {
	w := &world{rng: rand.New(rand.NewSource(seed)), dirs: []uint64{wire2.RootIno}}
	writers := []*checker.Client{r.direct("w1"), r.direct("w2")}
	for i := 0; i < 12; i++ {
		resp, _ := writers[0].Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OMkdir, Parent: 1, Name: fmt.Sprintf("d%d", i), Mode: 0o755}}, 5*time.Second)
		w.dirs = append(w.dirs, resp.Inode.Ino)
		w.note(resp)
	}
	for round := 0; round < rounds; round++ {
		var wg sync.WaitGroup
		for _, c := range writers {
			wg.Add(1)
			go func(c *checker.Client) {
				defer wg.Done()
				for i := 0; i < 10; i++ {
					w.step(c)
				}
			}(c)
		}
		for gi, g := range guests {
			wg.Add(1)
			go func(gi int, g *Client) {
				defer wg.Done()
				rng := rand.New(rand.NewSource(seed + int64(round*100+gi)))
				for i := 0; i < 15; i++ {
					read(g, w, rng, gi)
				}
			}(gi, g)
		}
		wg.Wait()
		if mid != nil {
			mid(round)
		}
	}
	return w, r.direct("truth")
}

func TestFilteredGuestCacheMatchesTruth(t *testing.T) {
	for _, filter := range []bool{false, true} {
		for seed := int64(1); seed <= int64(seeds()); seed++ {
			t.Run(fmt.Sprintf("filter=%v/seed=%d", filter, seed), func(t *testing.T) {
				r := newFilterRig(t, filter)
				var hmu sync.Mutex
				applied := map[string][]string{}
				hook := func(c *Client, e *wire2.Event) {
					hmu.Lock()
					applied[c.cfg.ID] = append(applied[c.cfg.ID], fmt.Sprintf("%s %s p=%d n=%s p2=%d n2=%s ino=%d ino2=%d in=%v", e.Stamp, e.Kind, e.Parent, e.Name, e.Parent2, e.Name2, e.Ino, e.Ino2, e.Inode != nil))
					hmu.Unlock()
				}
				testEventHook.Store(&hook)
				defer testEventHook.Store(nil)
				var all []string
				var amu sync.Mutex
				sub := checker.Dial(r.mdOps, "fv", "allsub", true, func(es []wire2.Event, head string) {
					amu.Lock()
					for _, e := range es {
						nl := uint32(0)
						if e.Inode != nil {
							nl = e.Inode.Nlink
						}
						all = append(all, fmt.Sprintf("%s %s by=%s p=%d n=%s p2=%d n2=%s ino=%d ino2=%d nl=%d", e.Stamp, e.Kind, e.By, e.Parent, e.Name, e.Parent2, e.Name2, e.Ino, e.Ino2, nl))
					}
					amu.Unlock()
				})
				defer sub.Close()
				gs := []*Client{r.guest("ga"), r.guest("gb"), r.guest("gc")}
				w, truth := runWorld(t, r, seed, gs, 30, nil)
				for _, g := range gs {
					if bad := checkCache(t, g, truth, w.last); len(bad) > 0 {
						var ino uint64
						fmt.Sscanf(bad[0], "ino %d", &ino)
						if ino == 0 {
							fmt.Sscanf(bad[0], "dir %d", &ino)
						}
						key := fmt.Sprintf("=%d ", ino)
						for _, l := range all {
							if strings.Contains(l+" ", key) {
								t.Logf("server: %s", l)
							}
						}
						for _, l := range applied[g.cfg.ID] {
							if strings.Contains(l+" ", key) {
								t.Logf("%s applied: %s", g.cfg.ID, l)
							}
						}
						t.Fatalf("%s: %d stale entries, e.g. %v", g.cfg.ID, len(bad), bad[:min(5, len(bad))])
					}
				}
				st := r.h.Stats()
				f := st["filter"].(map[string]any)
				t.Logf("events_in=%v events_out=%v filtered=%v late=%v nops=%v heartbeats=%v",
					st["events_in"], st["events_out"], f["events_filtered"], f["late_events"], f["late_nops"], f["heartbeats"])
				if filter && f["events_filtered"].(int64) == 0 {
					t.Fatalf("filter on but nothing filtered")
				}
			})
		}
	}
}

// Reconnects with a filtered history: guest connections dropped, then the
// hostd restarted (new hostd: empty sets, the client declares its cache).
func TestFilteredResumeAcrossReconnects(t *testing.T) {
	r := newFilterRig(t, true)
	var hmu sync.Mutex
	applied := map[string][]string{}
	hook := func(c *Client, e *wire2.Event) {
		hmu.Lock()
		var ii uint64
		if e.Inode != nil {
			ii = e.Inode.Ino
		}
		applied[c.cfg.ID] = append(applied[c.cfg.ID], fmt.Sprintf("%s %s p=%d n=%s p2=%d n2=%s ino=%d ino2=%d inode=%d ", e.Stamp, e.Kind, e.Parent, e.Name, e.Parent2, e.Name2, e.Ino, e.Ino2, ii))
		hmu.Unlock()
	}
	testEventHook.Store(&hook)
	defer testEventHook.Store(nil)
	var all []string
	sub := checker.Dial(r.mdOps, "fv", "allsub", true, func(es []wire2.Event, head string) {
		hmu.Lock()
		for _, e := range es {
			nl, ii := uint32(0), uint64(0)
			if e.Inode != nil {
				nl, ii = e.Inode.Nlink, e.Inode.Ino
			}
			all = append(all, fmt.Sprintf("%s %s by=%s p=%d n=%s p2=%d n2=%s ino=%d ino2=%d inode=%d nl=%d ", e.Stamp, e.Kind, e.By, e.Parent, e.Name, e.Parent2, e.Name2, e.Ino, e.Ino2, ii, nl))
		}
		hmu.Unlock()
	})
	defer sub.Close()
	gs := []*Client{r.guest("ra"), r.guest("rb")}
	var marks []string
	w, truth := runWorld(t, r, 7, gs, 40, func(round int) {
		for _, g := range gs {
			st, _ := g.k.stamp.Load().(string)
			hmu.Lock()
			marks = append(marks, fmt.Sprintf("round %d end: %s stamp=%s", round, g.cfg.ID, st))
			hmu.Unlock()
		}
		switch round {
		case 10, 25:
			for _, g := range gs {
				g.k.wmu.Lock()
				if g.k.nc != nil {
					g.k.nc.Close()
				}
				g.k.wmu.Unlock()
			}
		case 18:
			r.h.Close()
			time.Sleep(30 * time.Millisecond)
			r.startHostd()
		}
	})
	for _, g := range gs {
		if bad := checkCache(t, g, truth, w.last); len(bad) > 0 {
			hmu.Lock()
			for _, m := range marks {
				t.Logf("%s", m)
			}
			for _, b := range bad {
				var a, b2 uint64
				var nm string
				keys := []string{}
				if n, _ := fmt.Sscanf(b, "dir %d entry %q cached -> %d", &a, &nm, &b2); n == 3 {
					keys = append(keys, fmt.Sprintf("p=%d n=%s ", a, nm), fmt.Sprintf("p2=%d n2=%s ", a, nm), fmt.Sprintf("ino=%d ", b2), fmt.Sprintf("inode=%d ", b2), fmt.Sprintf("ino2=%d ", b2))
				} else if n, _ := fmt.Sscanf(b, "ino %d", &a); n == 1 {
					keys = append(keys, fmt.Sprintf("ino=%d ", a), fmt.Sprintf("ino2=%d ", a), fmt.Sprintf("inode=%d ", a))
				}
				t.Logf("BAD %s", b)
				for _, l := range all {
					for _, k := range keys {
						if strings.Contains(l+" ", k) {
							t.Logf("  server: %s", l)
							break
						}
					}
				}
				for _, l := range applied[g.cfg.ID] {
					for _, k := range keys {
						if strings.Contains(l+" ", k) {
							t.Logf("  %s applied: %s", g.cfg.ID, l)
							break
						}
					}
				}
			}
			hmu.Unlock()
			t.Fatalf("%s: %d stale entries, e.g. %v", g.cfg.ID, len(bad), bad[:min(5, len(bad))])
		}
		if g.stats.reconnects.Load() < 3 {
			t.Fatalf("%s reconnected %d times", g.cfg.ID, g.stats.reconnects.Load())
		}
	}
}

func seeds() int {
	if n, err := strconv.Atoi(os.Getenv("SFS_FILTER_SEEDS")); err == nil {
		return n
	}
	return 3
}
