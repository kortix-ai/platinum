package checker

import (
	"fmt"
	"math/rand"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// stalePair: the staleness check for interest-filtered streams (a hostd).
// A writer W and a reader R share a private dir. R behaves like a caching
// client: it caches a file's version from a lookup only if no event arrived
// while the lookup was in flight, applies publish/attr events to what it
// cached, drops everything on FResync, and declares its cache on every
// connect. After W's publish of a file is acknowledged at stamp S, R waits
// until its stream position passes S; if R has that file cached, its
// version must be at least the published one. Anything else is ANOMALY stale.
// In odd pairs W is a lease HOLDER: it leases the dir and publishes through
// batches (reads by R inside the leased dir never recall it; a recall W gets
// anyway is counted as stale_holder_recalls).
func (r *run) stalePair(i int, wg *sync.WaitGroup) {
	defer wg.Done()
	rng := rand.New(rand.NewSource(r.cfg.Seed + 7000 + int64(i)))
	w := Dial(r.cfg.Addr, r.cfg.Vol, fmt.Sprintf("stw%d", i), false, nil)
	defer w.Close()
	holder := i%2 == 1
	// a holder pair's dir stays private (workers' writes would recall it)
	d := r.doOpt(w, wire2.ReqL{Req: wire2.Req{Op: wire2.OMkdir, Parent: wire2.RootIno, Name: fmt.Sprintf("stale%d", i), Mode: 0o755}}, false, !holder)
	if d == nil || d.Errno != 0 {
		r.note("stale pair %d: mkdir failed: %+v", i, d)
		return
	}
	dir := d.Inode.Ino
	var lmu sync.Mutex
	var lgen uint64
	if holder {
		w.OnRecall = func(rc wire2.Recall) {
			r.count("stale_holder_recalls")
			lmu.Lock()
			lgen = 0
			lmu.Unlock()
			w.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease, Ino: rc.Ino}, Gen: rc.Gen}, time.Minute)
		}
		stopRenew := make(chan struct{})
		defer close(stopRenew)
		go func() {
			for {
				select {
				case <-stopRenew:
					return
				case <-time.After(2 * time.Second):
					w.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}}, 30*time.Second)
				}
			}
		}()
	}
	var files []uint64
	for k := 0; k < 8; k++ {
		a := r.doOpt(w, wire2.ReqL{Req: wire2.Req{Op: wire2.OCreate, Parent: dir, Name: fmt.Sprintf("f%d", k), Mode: 0o644, Excl: true}}, false, !holder)
		if a != nil && a.Errno == 0 {
			files = append(files, a.Inode.Ino)
		}
	}
	var mu sync.Mutex
	cache := map[uint64]uint64{} // ino -> cached version
	gen := 0
	pos := ""
	cond := sync.NewCond(&mu)
	rd := DialWith(&Client{Addr: r.cfg.Addr, Vol: r.cfg.Vol, Cid: fmt.Sprintf("str%d", i), Sub: true,
		Interest: func() ([]uint64, []uint64) {
			mu.Lock()
			defer mu.Unlock()
			var a []uint64
			for k := range cache {
				a = append(a, k)
			}
			return a, []uint64{dir}
		},
		OnEvents: func(es []wire2.Event, head string) {
			mu.Lock()
			defer mu.Unlock()
			defer cond.Broadcast()
			if head == "RESYNC" {
				cache = map[uint64]uint64{}
				gen++
				r.count("stale_resyncs")
				return
			}
			for _, e := range es {
				gen++
				if e.Stamp > pos {
					pos = e.Stamp
				}
				if e.Inode != nil && (e.Kind == wire2.EvPublish || e.Kind == wire2.EvAttr) {
					if v, ok := cache[e.Inode.Ino]; ok && e.Inode.Ver > v {
						cache[e.Inode.Ino] = e.Inode.Ver
					}
				}
				if e.Kind == wire2.EvUnlink && e.Inode == nil {
					delete(cache, e.Ino)
				}
			}
			if head > pos {
				pos = head
			}
		}})
	defer rd.Close()
	for n := 0; !r.stop.Load(); n++ {
		// R looks a file up (and caches it if nothing raced the lookup)
		k := rng.Intn(len(files))
		mu.Lock()
		g0 := gen
		mu.Unlock()
		lr, _ := rd.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: dir, Name: fmt.Sprintf("f%d", k)}}, 30*time.Second)
		if lr != nil && lr.Errno == 0 {
			mu.Lock()
			if gen == g0 {
				if v, ok := cache[lr.Inode.Ino]; !ok || lr.Inode.Ver > v {
					cache[lr.Inode.Ino] = lr.Inode.Ver
				}
			}
			mu.Unlock()
		}
		// W publishes one of the files
		f := files[rng.Intn(len(files))]
		data := []byte(strings.Repeat(string(rune('a'+n%26)), 1+rng.Intn(200)))
		pub := wire2.Req{Op: wire2.OPublish, Ino: f, Size: int64(len(data)), Mtime: time.Now().UnixNano(), Data: data}
		var pr *wire2.RespL
		if holder {
			lmu.Lock()
			g := lgen
			lmu.Unlock()
			if g == 0 {
				if lr, _ := w.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: dir}}, 30*time.Second); lr != nil && lr.Errno == 0 {
					lmu.Lock()
					lgen, g = lr.Gen, lr.Gen
					lmu.Unlock()
				}
			}
			if g != 0 {
				br := r.doOpt(w, wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, Lease: dir, Gen: g, Ops: []wire2.Req{pub}}, false, false)
				if br != nil && br.Errno == 0 && len(br.Results) == 1 {
					r.count("stale_holder_publishes")
					pr = &wire2.RespL{Resp: br.Results[0]}
					pr.Stamp = br.Stamp
				} else if br != nil && br.Errno == wire2.ESTALE {
					lmu.Lock()
					lgen = 0
					lmu.Unlock()
				}
			} else {
				pr = r.doOpt(w, wire2.ReqL{Req: pub}, false, false) // cooling after a recall: shared mode
			}
		} else {
			pr = r.do(w, wire2.ReqL{Req: pub}, false)
		}
		if pr == nil || pr.Errno != 0 || pr.Stamp == "" || pr.Inode == nil {
			continue // unknown outcome (fault): nothing to check
		}
		r.count("stale_checks")
		// wait for R's position to pass the publish
		deadline := time.Now().Add(60 * time.Second)
		timer := time.AfterFunc(61*time.Second, func() { mu.Lock(); cond.Broadcast(); mu.Unlock() })
		mu.Lock()
		for pos < pr.Stamp && time.Now().Before(deadline) {
			t := time.AfterFunc(100*time.Millisecond, func() { mu.Lock(); cond.Broadcast(); mu.Unlock() })
			cond.Wait()
			t.Stop()
		}
		reached := pos >= pr.Stamp
		v, cached := cache[f]
		mu.Unlock()
		timer.Stop()
		if !reached {
			r.note("stale pair %d: reader position %s never reached %s within 60 s (not checked)", i, pos, pr.Stamp)
			continue
		}
		if cached {
			r.count("stale_cached_checks")
			if v < pr.Inode.Ver {
				r.addBad(fmt.Sprintf("stale: reader str%d has ino %d at v%d after the publish of v%d (stamp %s) passed its stream", i, f, v, pr.Inode.Ver, pr.Stamp))
			}
		}
		if n%50 == 49 {
			// sometimes forget everything (eviction): declared again on reconnect
			mu.Lock()
			cache = map[uint64]uint64{}
			mu.Unlock()
		}
	}
}
