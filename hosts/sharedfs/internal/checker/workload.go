package checker

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/rand"
	"net"
	"net/http"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type Config struct {
	Addr, HTTP, Vol string
	Clients         int
	Duration        time.Duration
	Names           int // name pool per dir (smaller = more contention)
	Holders         int
	Lockers         int
	Brancher        bool
	TimeTravel      bool // time-travel reader on <vol>-ttk (timetravel.go)
	Faults          []Fault
	History         string // JSON lines path ("" = none)
	CrashOdds       int    // a holder crashes mid-batch once per this many flushes (0 = never)
	Stale           int    // staleness pairs (stale.go): a filtered reader must see every acked write to a file it cached
	// Hot files: HotWriters clients that only append to, compare-and-swap
	// (conditional publish from the last version they saw) and read Hot
	// shared files: many writers per inode (metad hotfile.go).
	Hot, HotWriters int
	Seed            int64
}

type Fault struct {
	At   float64 // fraction of the run
	Name string
	Cmd  string
	Fn   func() string // in-process fault (tests): run instead of Cmd
}

// ParseFaults: "name@0.2=cmd;name@0.5=cmd".
func ParseFaults(s string) ([]Fault, error) {
	var out []Fault
	for _, part := range strings.Split(s, ";;") { // ";;" separates faults; commands may contain ";"
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		eq := strings.Index(part, "=")
		at := strings.Index(part, "@")
		if eq < 0 || at < 0 || at > eq {
			return nil, fmt.Errorf("fault %q: want name@frac=cmd", part)
		}
		var f Fault
		f.Name, f.Cmd = part[:at], part[eq+1:]
		if _, err := fmt.Sscanf(part[at+1:eq], "%g", &f.At); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, nil
}

type run struct {
	cfg     Config
	mu      sync.Mutex
	ops     []*Op
	dirs    []uint64
	files   []uint64
	lockIno []uint64
	hotIno  []uint64
	holdDir uint64
	stop    atomic.Bool
	hist    *os.File
	hmu     sync.Mutex
	subs    []*subRec
	notes   []string
	bad     []string
	counts  sync.Map
	// lists: ino → the last chunk list root (and size) a reply showed, the
	// base the random workers' patch publishes guess (often stale: ESTALE)
	lists sync.Map
}

type listSeen struct {
	lr   string
	size int64
}

type subRec struct {
	mu  sync.Mutex
	sub Sub
}

func (r *run) note(f string, a ...any) {
	s := fmt.Sprintf(f, a...)
	log.Print("check: " + s)
	r.mu.Lock()
	r.notes = append(r.notes, s)
	r.mu.Unlock()
}

func (r *run) addBad(s string) {
	log.Print("check: ANOMALY " + s)
	r.mu.Lock()
	r.bad = append(r.bad, "ANOMALY "+s)
	r.mu.Unlock()
}

func (r *run) record(o *Op) {
	r.mu.Lock()
	r.ops = append(r.ops, o)
	r.mu.Unlock()
	if r.hist != nil {
		b, _ := json.Marshal(o)
		r.hmu.Lock()
		r.hist.Write(append(b, '\n'))
		r.hmu.Unlock()
	}
}

// do runs one recorded op.
func (r *run) do(c *Client, q wire2.ReqL, lock bool) *wire2.RespL { return r.doOpt(c, q, lock, true) }

// doOpt: learn=false keeps the op's dir/file out of the random workers' pick
// lists (a staleness pair's private dir).
func (r *run) doOpt(c *Client, q wire2.ReqL, lock, learn bool) *wire2.RespL {
	o := &Op{Client: c.Cid, Epoch: c.Ep, Req: q, Data: q.Data, Lock: lock, Inv: time.Now().UnixNano()}
	for _, n := range q.Ops {
		o.NData = append(o.NData, n.Data)
	}
	resp, id := c.Do(q, 5*time.Minute)
	o.ID = id
	o.Req.ID = id
	if resp != nil {
		o.Cmp = time.Now().UnixNano()
		o.Resp = resp
		o.RData = resp.Data
		if q.Op == wire2.OReaddir && resp.Errno == 0 {
			for _, d := range resp.Dirents {
				o.Names = append(o.Names, d.Name)
			}
			cp := *resp
			cp.Dirents = nil // names are kept in o.Names
			o.Resp = &cp
		}
		if learn {
			r.learn(&q.Req, &resp.Resp)
		}
	}
	r.record(o)
	return resp
}

func (r *run) learn(q *wire2.Req, a *wire2.Resp) {
	if a.Errno != 0 || a.Inode == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	switch a.Inode.Type {
	case "d":
		if len(r.dirs) < 400 {
			r.dirs = append(r.dirs, a.Inode.Ino)
		}
	case "f":
		if len(r.files) < 2000 {
			r.files = append(r.files, a.Inode.Ino)
		}
	}
}

func (r *run) pick(rng *rand.Rand, xs []uint64) uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(xs) == 0 {
		return wire2.RootIno
	}
	return xs[rng.Intn(len(xs))]
}

func (r *run) pickDir(rng *rand.Rand) uint64 {
	r.mu.Lock()
	xs := r.dirs
	r.mu.Unlock()
	return r.pick(rng, xs)
}

func (r *run) pickFile(rng *rand.Rand) uint64 {
	r.mu.Lock()
	xs := r.files
	r.mu.Unlock()
	return r.pick(rng, xs)
}

func (r *run) name(rng *rand.Rand) string { return fmt.Sprintf("n%d", rng.Intn(r.cfg.Names)) }

func shaHex(b []byte) string { s := sha256.Sum256(b); return hex.EncodeToString(s[:]) }

var chunkHTTP = &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
	DialContext: (&net.Dialer{Timeout: time.Second}).DialContext, MaxIdleConnsPerHost: 16}}

var (
	sickMu sync.Mutex
	sick   = map[string]time.Time{} // chunk HTTP addr → skip until
)

// putChunk PUTs to the HTTP addrs in turn (comma list), moving on after a
// failure and skipping an address for 10 s after it failed.
func (r *run) putChunk(b []byte) error {
	hs := wire.Addrs(r.cfg.HTTP)
	start := int(time.Now().UnixNano() % int64(len(hs)))
	for i := 0; i < 100; i++ {
		h := hs[(start+i)%len(hs)]
		sickMu.Lock()
		skip := time.Now().Before(sick[h]) && i < 3*len(hs)
		sickMu.Unlock()
		if skip {
			continue
		}
		req, _ := http.NewRequest(http.MethodPut, "http://"+h+"/chunk/"+shaHex(b), bytes.NewReader(b))
		resp, err := chunkHTTP.Do(req)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == 200 {
				return nil
			}
		}
		sickMu.Lock()
		sick[h] = time.Now().Add(10 * time.Second)
		sickMu.Unlock()
		time.Sleep(200 * time.Millisecond)
	}
	return fmt.Errorf("chunk put failed")
}

// randomOp builds one random namespace op.
func (r *run) randomOp(rng *rand.Rand) wire2.ReqL {
	q := wire2.ReqL{}
	switch x := rng.Intn(100); {
	case x < 18:
		q.Op, q.Parent, q.Name, q.Excl, q.Mode = wire2.OCreate, r.pickDir(rng), r.name(rng), rng.Intn(2) == 0, 0o644
		if rng.Intn(4) == 0 {
			q.Data = payload(rng, "init")
			q.Size = int64(len(q.Data))
		}
	case x < 26:
		q.Op, q.Parent, q.Name = wire2.OMkdir, r.pickDir(rng), "d"+r.name(rng)
	case x < 29:
		q.Op, q.Parent, q.Name, q.Target = wire2.OSymlink, r.pickDir(rng), r.name(rng), "t"+r.name(rng)
	case x < 32:
		q.Op, q.Ino, q.Parent, q.Name = wire2.OLink, r.pickFile(rng), r.pickDir(rng), r.name(rng)
	case x < 40:
		q.Op, q.Parent, q.Name = wire2.OUnlink, r.pickDir(rng), r.name(rng)
	case x < 44:
		q.Op, q.Parent, q.Name = wire2.ORmdir, r.pickDir(rng), "d"+r.name(rng)
	case x < 58:
		q.Op, q.Parent, q.Name, q.Parent2, q.Name2 = wire2.ORename, r.pickDir(rng), r.name(rng), r.pickDir(rng), r.name(rng)
		if rng.Intn(3) == 0 {
			q.Name, q.Name2 = "d"+q.Name, "d"+q.Name2 // dir moves
		}
		q.Flags = []uint32{0, 0, 0, 1, 2}[rng.Intn(5)]
	case x < 74:
		q.Op, q.Ino = wire2.OPublish, r.pickFile(rng)
		small := func() string { // a chunk name (small bytes; the names are what is checked)
			b := payload(rng, "lc")
			if r.putChunk(b) != nil {
				return ""
			}
			return shaHex(b)
		}
		if k := rng.Intn(8); k == 0 {
			// a multi-chunk version: its list is a list-block tree
			m := 2 + rng.Intn(3)
			q.Size = int64(m-1)*wire2.ChunkSize + 1 + int64(rng.Intn(1000))
			for i := 0; i < m; i++ {
				q.Chunks = append(q.Chunks, small())
			}
			return q
		} else if v, ok := r.lists.Load(q.Ino); ok && k <= 2 {
			// a patch on the last list this run saw for the file
			ls := v.(listSeen)
			q.BaseRoot, q.Size = ls.lr, ls.size
			if rng.Intn(3) == 0 {
				q.Size += wire2.ChunkSize
			}
			for j := 0; j < 1+rng.Intn(2); j++ {
				q.Patch = append(q.Patch, wire2.PatchEnt{I: rng.Intn(nchunks(q.Size)), S: small()})
			}
			return q
		}
		if rng.Intn(5) == 0 {
			b := make([]byte, 9000+rng.Intn(4000))
			rng.Read(b)
			if rng.Intn(2) == 0 {
				// compressible: metad stores it in a zstd envelope
				pat := []byte(fmt.Sprintf("chunk-%d ", rng.Intn(1000)))
				for i := 0; i < len(b)-64; i++ {
					b[i] = pat[i%len(pat)]
				}
			}
			if r.putChunk(b) == nil {
				q.Size, q.Chunks = int64(len(b)), []string{shaHex(b)}
			}
		}
		if q.Chunks == nil {
			q.Data = payload(rng, "v")
			q.Size = int64(len(q.Data))
		}
		if rng.Intn(2) == 0 {
			q.BaseVer = uint64(1 + rng.Intn(4))
		}
	case x < 86:
		q.Op, q.Parent, q.Name = wire2.OLookup, r.pickDir(rng), r.name(rng)
	case x < 93:
		q.Op, q.Ino = wire2.OGetattr, r.pickFile(rng)
	default:
		q.Op, q.Ino, q.Limit = wire2.OReaddir, r.pickDir(rng), 200 // a page (checked as the model's prefix)
	}
	return q
}

func (r *run) worker(i int, wg *sync.WaitGroup) {
	defer wg.Done()
	rng := rand.New(rand.NewSource(r.cfg.Seed + int64(i)*7919))
	c := Dial(r.cfg.Addr, r.cfg.Vol, fmt.Sprintf("w%d", i), false, nil)
	defer c.Close()
	for !r.stop.Load() {
		if a := r.do(c, r.randomOp(rng), false); a != nil && a.Inode != nil && a.Inode.LR != "" {
			r.lists.Store(a.Inode.Ino, listSeen{a.Inode.LR, a.Inode.Size})
		}
	}
}

// hotWriter: many writers per file. Appends (metad assigns the offset),
// compare-and-swaps from the last version this writer saw (ESTALE answers
// carry the current one) and reads, all on the few hot files.
func (r *run) hotWriter(i int, wg *sync.WaitGroup) {
	defer wg.Done()
	rng := rand.New(rand.NewSource(r.cfg.Seed + 5000 + int64(i)))
	c := Dial(r.cfg.Addr, r.cfg.Vol, fmt.Sprintf("hw%d", i), false, nil)
	defer c.Close()
	seen := map[uint64]uint64{}
	for n := 0; !r.stop.Load(); n++ {
		ino := r.hotIno[rng.Intn(len(r.hotIno))]
		q := wire2.ReqL{}
		switch x := rng.Intn(100); {
		case x < 55:
			q.Op, q.Ino = wire2.OAppend, ino
			q.Data = []byte(fmt.Sprintf("hw%d.%d|", i, n))
			q.Size = int64(len(q.Data))
		case x < 85:
			q.Op, q.Ino, q.BaseVer = wire2.OPublish, ino, max(seen[ino], 1)
			q.Data = []byte(fmt.Sprintf("cas hw%d.%d|", i, n))
			if rng.Intn(4) == 0 {
				q.Data = nil
			}
			q.Size = int64(len(q.Data))
		default:
			q.Op, q.Ino = wire2.OGetattr, ino
		}
		a := r.doOpt(c, q, false, false)
		if a != nil && a.Inode != nil && a.Inode.Ino == ino {
			seen[ino] = a.Inode.Ver
		}
	}
}

// holder: leases a private dir, applies ops locally, flushes batches,
// answers recalls (flush + unlease), and now and then crashes mid-batch.
func (r *run) holder(i int, wg *sync.WaitGroup) {
	defer wg.Done()
	rng := rand.New(rand.NewSource(r.cfg.Seed + 1000 + int64(i)))
	cid := fmt.Sprintf("h%d", i)
	for gen := 0; !r.stop.Load(); gen++ {
		c := Dial(r.cfg.Addr, r.cfg.Vol, cid, false, nil)
		var mu sync.Mutex
		var lease, lgen uint64
		var pend []wire2.Req
		flush := func() {
			if lease == 0 || len(pend) == 0 {
				return
			}
			q := wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, Lease: lease, Gen: lgen, Ops: pend}
			pend = nil
			r.do(c, q, false)
		}
		release := func() {
			if lease != 0 {
				c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease, Ino: lease}, Gen: lgen}, time.Minute)
			}
			lease = 0
		}
		c.OnRecall = func(rc wire2.Recall) {
			mu.Lock()
			defer mu.Unlock()
			if rc.Ino == lease {
				flush()
				release()
				r.count("recalls")
			} else if rc.Ino != 0 {
				// an older lease this holder kept (the loop releases only half
				// the time before leasing the next dir): it has nothing
				// unflushed, so answer the recall by releasing it.
				c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease, Ino: rc.Ino}, Gen: rc.Gen}, time.Minute)
				r.count("recalls_old")
			}
		}
		stopRenew := make(chan struct{})
		go func() {
			for {
				select {
				case <-stopRenew:
					return
				case <-time.After(2 * time.Second):
					c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}}, 30*time.Second)
				}
			}
		}()
		var next, end uint64
		crashed := false
		for k := 0; k < 40 && !r.stop.Load() && !crashed; k++ {
			d := r.do(c, wire2.ReqL{Req: wire2.Req{Op: wire2.OMkdir, Parent: r.holdDir, Name: fmt.Sprintf("hold-%s-%d-%d", cid, gen, k)}}, false)
			if d == nil || d.Errno != 0 {
				continue
			}
			g, _ := c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: d.Inode.Ino}}, time.Minute)
			if g == nil || g.Errno != 0 {
				continue
			}
			mu.Lock()
			lease, lgen = d.Inode.Ino, g.Gen
			mu.Unlock()
			var mine []uint64
			for j := 0; j < 1+rng.Intn(300) && !r.stop.Load(); j++ {
				mu.Lock()
				if lease == 0 { // recalled
					mu.Unlock()
					break
				}
				if next == end {
					a, _ := c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OAllocInos}}, time.Minute)
					if a != nil && a.Errno == 0 {
						next, end = a.First, a.First+wire2.InoRange
					}
				}
				if len(mine) > 0 && rng.Intn(3) == 0 {
					data := []byte(fmt.Sprintf("hb-%d", rng.Int()))
					pend = append(pend, wire2.Req{Op: wire2.OPublish, Ino: mine[rng.Intn(len(mine))], Size: int64(len(data)), Data: data})
				} else {
					pend = append(pend, wire2.Req{Op: wire2.OCreate, Parent: lease, Name: fmt.Sprintf("hf%d", j), Excl: true, Mode: 0o644, NewIno: next})
					mine = append(mine, next)
					next++
				}
				if len(pend) >= 50 || rng.Intn(10) == 0 {
					if r.cfg.CrashOdds > 0 && rng.Intn(r.cfg.CrashOdds) == 0 { // crash mid-batch: send it, drop the connection, never retry
						q := wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, Lease: lease, Gen: lgen, Ops: pend}
						o := &Op{Client: c.Cid, Epoch: c.Ep, Req: q, Inv: time.Now().UnixNano()}
						for _, n := range q.Ops {
							o.NData = append(o.NData, n.Data)
						}
						o.ID = c.Fire(q)
						o.Req.ID = o.ID
						time.Sleep(time.Duration(rng.Intn(3)) * time.Millisecond)
						c.Abandon()
						r.record(o)
						r.count("holder_crashes")
						crashed = true
						mu.Unlock()
						break
					}
					flush()
				}
				mu.Unlock()
				r.mu.Lock()
				if len(r.dirs) < 400 && j == 0 && rng.Intn(3) == 0 {
					r.dirs = append(r.dirs, d.Inode.Ino) // let others wander in (recalls); lease is mu's, and 0 once recalled
				}
				r.mu.Unlock()
			}
			if crashed {
				break
			}
			mu.Lock()
			flush()
			if rng.Intn(2) == 0 {
				release()
			}
			mu.Unlock()
		}
		close(stopRenew)
		if !crashed {
			mu.Lock()
			flush()
			release()
			mu.Unlock()
			c.Close()
		}
	}
}

func (r *run) count(k string) {
	v, _ := r.counts.LoadOrStore(k, new(atomic.Int64))
	v.(*atomic.Int64).Add(1)
}

// locker: exclusive posix locks on a few shared files.
func (r *run) locker(i int, wg *sync.WaitGroup) {
	defer wg.Done()
	rng := rand.New(rand.NewSource(r.cfg.Seed + 2000 + int64(i)))
	c := Dial(r.cfg.Addr, r.cfg.Vol, fmt.Sprintf("l%d", i), false, nil)
	defer c.Close()
	stopRenew := make(chan struct{})
	defer close(stopRenew)
	go func() {
		for {
			select {
			case <-stopRenew:
				return
			case <-time.After(2 * time.Second):
				c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}}, 30*time.Second)
			}
		}
	}()
	for !r.stop.Load() {
		ino := r.lockIno[rng.Intn(len(r.lockIno))]
		owner := uint64(1 + rng.Intn(3))
		q := wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: wire2.LockPosix, LockType: wire2.LockWrite,
			LockOwner: owner, LockWait: rng.Intn(2) == 0, LockWaitMs: 3000}
		a := r.do(c, q, true)
		if a != nil && a.Errno == 0 {
			time.Sleep(time.Duration(rng.Intn(15)) * time.Millisecond)
			r.do(c, wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlock, Ino: ino}, LockKind: wire2.LockPosix, LockOwner: owner}, true)
		} else {
			time.Sleep(time.Millisecond)
		}
	}
}

func (r *run) subscriber(name string) *subRec {
	s := &subRec{sub: Sub{Name: name}}
	var c *Client
	// the stream checker needs every event: the unfiltered stream at a hostd
	c = DialWith(&Client{Addr: r.cfg.Addr, Vol: r.cfg.Vol, Cid: name, Sub: true, All: true, OnEvents: func(es []wire2.Event, head string) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if head == "RESYNC" {
			s.sub.Resync++
			return
		}
		for _, e := range es {
			s.sub.Events = append(s.sub.Events, Ev{Stamp: e.Stamp, Kind: e.Kind, By: e.By, Ep: e.Epoch, Ino: e.Ino, Name: e.Name})
		}
	}})
	c.mu.Lock()
	s.sub.Start = c.from
	c.mu.Unlock()
	return s
}

// Run executes the workload with faults and returns the history and final tree.
func Run(cfg Config) ([]*Op, []Sub, map[string]string, []string, map[string]int64, error) {
	if cfg.Names <= 0 {
		cfg.Names = 8
	}
	r := &run{cfg: cfg, dirs: []uint64{wire2.RootIno}}
	if cfg.History != "" {
		f, err := os.Create(cfg.History)
		if err != nil {
			return nil, nil, nil, nil, nil, err
		}
		r.hist = f
		defer f.Close()
	}
	setup := Dial(cfg.Addr, cfg.Vol, "setup", false, nil)
	for _, n := range []string{"da", "db", "dc"} {
		r.do(setup, wire2.ReqL{Req: wire2.Req{Op: wire2.OMkdir, Parent: wire2.RootIno, Name: n}}, false)
	}
	for i := 0; i < 3; i++ {
		a := r.do(setup, wire2.ReqL{Req: wire2.Req{Op: wire2.OCreate, Parent: wire2.RootIno, Name: fmt.Sprintf("lock%d", i), Excl: true}}, false)
		if a != nil && a.Errno == 0 {
			r.lockIno = append(r.lockIno, a.Inode.Ino)
		}
	}
	for i := 0; i < cfg.Hot; i++ {
		// learn=false: the random workers do not rename or unlink them
		a := r.doOpt(setup, wire2.ReqL{Req: wire2.Req{Op: wire2.OCreate, Parent: wire2.RootIno, Name: fmt.Sprintf("hot%d", i), Excl: true, Mode: 0o644}}, false, false)
		if a != nil && a.Errno == 0 {
			r.hotIno = append(r.hotIno, a.Inode.Ino)
		}
	}
	hd := r.do(setup, wire2.ReqL{Req: wire2.Req{Op: wire2.OMkdir, Parent: wire2.RootIno, Name: "holds"}}, false)
	if hd != nil && hd.Errno == 0 {
		r.holdDir = hd.Inode.Ino
	}
	for i := 0; i < 2; i++ {
		s := r.subscriber(fmt.Sprintf("sub%d", i))
		r.subs = append(r.subs, s)
	}
	var wg sync.WaitGroup
	for i := 0; i < cfg.Clients; i++ {
		wg.Add(1)
		go r.worker(i, &wg)
	}
	for i := 0; i < cfg.Holders; i++ {
		wg.Add(1)
		go r.holder(i, &wg)
	}
	for i := 0; i < cfg.Lockers && len(r.lockIno) > 0; i++ {
		wg.Add(1)
		go r.locker(i, &wg)
	}
	if cfg.Brancher {
		wg.Add(1)
		go r.brancher(&wg)
	}
	if cfg.TimeTravel {
		wg.Add(1)
		go r.timeTraveler(&wg)
	}
	for i := 0; i < cfg.Stale; i++ {
		wg.Add(1)
		go r.stalePair(i, &wg)
	}
	for i := 0; i < cfg.HotWriters && len(r.hotIno) > 0; i++ {
		wg.Add(1)
		go r.hotWriter(i, &wg)
	}
	start := time.Now()
	faults := append([]Fault(nil), cfg.Faults...)
	sort.Slice(faults, func(i, j int) bool { return faults[i].At < faults[j].At })
	for _, f := range faults {
		at := start.Add(time.Duration(f.At * float64(cfg.Duration)))
		time.Sleep(time.Until(at))
		t0 := time.Now()
		var out []byte
		var err error
		if f.Fn != nil {
			out = []byte(f.Fn())
		} else {
			out, err = exec.Command("sh", "-c", f.Cmd).CombinedOutput()
		}
		r.note("fault %s at %.0fs (unix_ms %d..%d): %q → err=%v %s (%v)", f.Name, t0.Sub(start).Seconds(), t0.UnixMilli(), time.Now().UnixMilli(), f.Cmd, err, strings.TrimSpace(string(out)), time.Since(t0).Round(time.Millisecond))
	}
	time.Sleep(time.Until(start.Add(cfg.Duration)))
	r.stop.Store(true)
	wg.Wait()
	time.Sleep(2 * time.Second) // let streams catch up
	final, err := r.finalTree(setup)
	if err != nil {
		return nil, nil, nil, nil, nil, err
	}
	var subs []Sub
	for _, s := range r.subs {
		s.mu.Lock()
		subs = append(subs, s.sub)
		s.mu.Unlock()
	}
	counts := map[string]int64{}
	r.counts.Range(func(k, v any) bool { counts[k.(string)] = v.(*atomic.Int64).Load(); return true })
	return r.ops, subs, final, append(r.notes, r.bad...), counts, nil
}

// payload: inline data for a create/publish: mostly tiny (stays inline in
// the inode), sometimes small and compressible (65 B - 6 KiB: metad stores
// it once as a content-addressed blob in a zstd envelope).
func payload(rng *rand.Rand, tag string) []byte {
	s := fmt.Sprintf("%s-%d", tag, rng.Int())
	if rng.Intn(3) != 0 {
		return []byte(s)
	}
	n := 65 + rng.Intn(6000)
	b := make([]byte, 0, n+len(s))
	for len(b) < n {
		b = append(b, s...)
		b = append(b, ' ')
	}
	return b[:n]
}

// finalTree walks metad (readdirplus + getchunks), then fetches every chunk
// the tree references over HTTP and checks its bytes through the chunk codec
// (named by the sha of the raw bytes, possibly stored enveloped).
func (r *run) finalTree(c *Client) (map[string]string, error) {
	shas := map[string]bool{}
	out, err := walkCollect(c, wire2.RootIno, shas)
	if err != nil {
		return out, err
	}
	bad := 0
	for sha := range shas {
		if err := r.verifyChunk(sha); err != nil {
			bad++
			if bad <= 20 {
				r.addBad(fmt.Sprintf("chunk %s: %v", sha, err))
			}
		}
	}
	r.note("final chunks verified: %d (%d bad)", len(shas), bad)
	return out, nil
}

func (r *run) verifyChunk(sha string) error {
	var last error
	for _, h := range wire.Addrs(r.cfg.HTTP) {
		resp, err := chunkHTTP.Get("http://" + h + "/chunk/" + sha)
		if err != nil {
			last = err
			continue
		}
		b, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil || resp.StatusCode != 200 {
			last = fmt.Errorf("GET %s: HTTP %d %v", h, resp.StatusCode, err)
			continue
		}
		if _, err := dedupe.Verify(sha, b); err != nil {
			return fmt.Errorf("from %s: %v", h, err)
		}
		return nil
	}
	return last
}

// doer: a Client or a time-travel session.
type doer interface {
	Do(r wire2.ReqL, timeout time.Duration) (*wire2.RespL, uint64)
}

func walkFrom(c doer, top uint64) (map[string]string, error) { return walkCollect(c, top, nil) }

func walkCollect(c doer, top uint64, shas map[string]bool) (map[string]string, error) {
	out := map[string]string{}
	var walk func(dir uint64, path string, depth int) error
	walk = func(dir uint64, path string, depth int) error {
		if depth > 64 {
			return nil
		}
		cur := ""
		for {
			var a *wire2.RespL
			for try := 0; try < 10; try++ {
				a, _ = c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: dir, Cursor: cur, Limit: 2000}, Plus: true}, time.Minute)
				if a != nil && a.Errno != wire2.EIO {
					break
				}
				time.Sleep(time.Second)
			}
			if a == nil || a.Errno != 0 {
				return fmt.Errorf("final readdir %s: %+v", path, a)
			}
			for i, d := range a.Dirents {
				in := a.Inodes[i]
				p := path + "/" + d.Name
				var chunks []string
				if in.NChunks > 0 {
					g, _ := c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OGetChunks, Ino: in.Ino, Limit: 10000}}, time.Minute)
					if g != nil {
						chunks = g.Chunks
					}
					for _, h := range chunks {
						if shas != nil && h != "" {
							shas[h] = true
						}
					}
				}
				out[p] = describe(in.Type, in.Nlink, in.Ver, in.Size, string(in.Inline), chunks, in.Target)
				if in.Type == "d" {
					if err := walk(in.Ino, p, depth+1); err != nil {
						return err
					}
				}
			}
			if a.Cursor == "" {
				return nil
			}
			cur = a.Cursor
		}
	}
	return out, walk(top, "", 0)
}

// brancher: fork/land on a side volume. Parent and child change disjoint
// subtrees (P<n> / K<n>), so the land must be conflict-free and the parent
// must end up with its own P<n> and the child's K<n>, exactly.
func (r *run) brancher(wg *sync.WaitGroup) {
	defer wg.Done()
	rng := rand.New(rand.NewSource(r.cfg.Seed + 3000))
	side := r.cfg.Vol + "-side"
	pc := Dial(r.cfg.Addr, side, "br", false, nil)
	defer pc.Close()
	do := func(c *Client, q wire2.Req) *wire2.RespL {
		a, _ := c.Do(wire2.ReqL{Req: q}, 5*time.Minute)
		return a
	}
	mutate := func(c *Client, dir uint64, files *[]uint64) {
		for i := 0; i < 5+rng.Intn(30); i++ {
			switch rng.Intn(4) {
			case 0, 1:
				if a := do(c, wire2.Req{Op: wire2.OCreate, Parent: dir, Name: fmt.Sprintf("f%d", rng.Intn(20)), Excl: true}); a != nil && a.Errno == 0 {
					*files = append(*files, a.Inode.Ino)
				}
			case 2:
				if len(*files) > 0 {
					d := []byte(fmt.Sprintf("x%d", rng.Int()))
					do(c, wire2.Req{Op: wire2.OPublish, Ino: (*files)[rng.Intn(len(*files))], Size: int64(len(d)), Data: d})
				}
			case 3:
				do(c, wire2.Req{Op: wire2.OUnlink, Parent: dir, Name: fmt.Sprintf("f%d", rng.Intn(20))})
			}
		}
	}
	for n := 0; !r.stop.Load(); n++ {
		pd := do(pc, wire2.Req{Op: wire2.OMkdir, Parent: wire2.RootIno, Name: fmt.Sprintf("P%d", n)})
		kd := do(pc, wire2.Req{Op: wire2.OMkdir, Parent: wire2.RootIno, Name: fmt.Sprintf("K%d", n)})
		if pd == nil || kd == nil || pd.Errno != 0 || kd.Errno != 0 {
			r.addBad(fmt.Sprintf("brancher setup failed: %+v %+v", pd, kd))
			return
		}
		var pf, kf []uint64
		mutate(pc, pd.Inode.Ino, &pf)
		mutate(pc, kd.Inode.Ino, &kf)
		child := fmt.Sprintf("%s-f%d", side, n)
		var fk *wire2.RespL
		for try := 0; try < 20; try++ {
			fk, _ = pc.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: child}}, 5*time.Minute)
			if fk == nil || fk.Errno != wire2.EUNKNOWN {
				break // (Client.Do already re-sent EUNKNOWN under the same id; a later re-run: EEXIST = it made it)
			}
			r.count("fork-retries")
			time.Sleep(500 * time.Millisecond)
		}
		if fk == nil || (fk.Errno != 0 && fk.Errno != wire2.EEXIST) {
			r.addBad(fmt.Sprintf("fork %s: %+v", child, fk))
			continue
		}
		kc := Dial(r.cfg.Addr, child, fmt.Sprintf("brk%d", n), false, nil)
		mutate(pc, pd.Inode.Ino, &pf)
		mutate(kc, kd.Inode.Ino, &kf)
		wantP, err1 := walkFrom(pc, pd.Inode.Ino)
		wantK, err2 := walkFrom(kc, kd.Inode.Ino)
		kc.Close()
		if err1 != nil || err2 != nil {
			r.addBad(fmt.Sprintf("brancher walk: %v %v", err1, err2))
			continue
		}
		var la *wire2.RespL
		for try := 0; try < 20; try++ {
			la, _ = pc.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLand, Name2: child}, LandMode: wire2.LandApply}, 5*time.Minute)
			if la == nil || (la.Errno != wire2.EBUSY && la.Errno != wire2.EUNKNOWN) {
				break // EBUSY: not quiescent yet; EUNKNOWN: outcome unknown, re-run to complete
			}
			if la.Errno == wire2.EUNKNOWN {
				r.count("land-retries")
			}
			time.Sleep(500 * time.Millisecond)
		}
		if la == nil || la.Errno != 0 || len(la.Conflicts) != 0 {
			r.addBad(fmt.Sprintf("land %s: %+v", child, la))
			continue
		}
		gotP, _ := walkFrom(pc, pd.Inode.Ino)
		gotK, _ := walkFrom(pc, kd.Inode.Ino)
		if d := diffTree(wantP, gotP); d != "" {
			r.addBad(fmt.Sprintf("land %s: parent subtree changed: %s", child, d))
		}
		if d := diffTree(wantK, gotK); d != "" {
			r.addBad(fmt.Sprintf("land %s: child subtree not landed exactly: %s", child, d))
		}
		r.count("lands")
		r.siblingRound(pc, side, n, rng, do)
	}
}

// siblingRound: 2-4 forks of the side volume live at once, each creating
// files and directories (new inodes) under its own dir S<n>/k<i>, landed in
// random order. Every sibling's subtree must land exactly; the parent's
// other subtrees are not touched.
func (r *run) siblingRound(pc *Client, side string, n int, rng *rand.Rand, do func(*Client, wire2.Req) *wire2.RespL) {
	bad := func(f string, a ...any) {
		r.addBad(fmt.Sprintf("sibling round %d: "+f, append([]any{n}, a...)...))
	}
	sd := do(pc, wire2.Req{Op: wire2.OMkdir, Parent: wire2.RootIno, Name: fmt.Sprintf("S%d", n)})
	if sd == nil || sd.Errno != 0 {
		r.addBad(fmt.Sprintf("sibling setup failed: %+v", sd))
		return
	}
	k := 2 + rng.Intn(3)
	dirs := make([]uint64, k)
	for i := range k {
		a := do(pc, wire2.Req{Op: wire2.OMkdir, Parent: sd.Inode.Ino, Name: fmt.Sprintf("k%d", i)})
		if a == nil || a.Errno != 0 {
			r.addBad(fmt.Sprintf("sibling setup failed: %+v", a))
			return
		}
		dirs[i] = a.Inode.Ino
	}
	names := make([]string, k)
	for i := range k {
		names[i] = fmt.Sprintf("%s-s%d-%d", side, n, i)
		var fk *wire2.RespL
		for try := 0; try < 20; try++ {
			fk, _ = pc.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: names[i]}}, 5*time.Minute)
			if fk == nil || fk.Errno != wire2.EUNKNOWN {
				break
			}
			time.Sleep(500 * time.Millisecond)
		}
		if fk == nil || (fk.Errno != 0 && fk.Errno != wire2.EEXIST) {
			r.addBad(fmt.Sprintf("fork %s: %+v", names[i], fk))
			return
		}
	}
	want := make([]map[string]string, k)
	for i := range k {
		kc := Dial(r.cfg.Addr, names[i], fmt.Sprintf("brs%d-%d", n, i), false, nil)
		parents := []uint64{dirs[i]}
		for j := 0; j < 3+rng.Intn(12); j++ {
			p := parents[rng.Intn(len(parents))]
			if rng.Intn(3) == 0 {
				if a := do(kc, wire2.Req{Op: wire2.OMkdir, Parent: p, Name: fmt.Sprintf("d%d", j)}); a != nil && a.Errno == 0 {
					parents = append(parents, a.Inode.Ino)
				}
				continue
			}
			d := []byte(fmt.Sprintf("sib%d-%d-%d", n, i, j))
			do(kc, wire2.Req{Op: wire2.OCreate, Parent: p, Name: fmt.Sprintf("f%d", j), Excl: true, Data: d, Size: int64(len(d))})
		}
		w, err := walkFrom(kc, dirs[i])
		kc.Close()
		if err != nil {
			r.addBad(fmt.Sprintf("sibling walk %s: %v", names[i], err))
			return
		}
		want[i] = w
	}
	for _, i := range rng.Perm(k) {
		var la *wire2.RespL
		for try := 0; try < 20; try++ {
			la, _ = pc.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLand, Name2: names[i]}, LandMode: wire2.LandApply}, 5*time.Minute)
			if la == nil || (la.Errno != wire2.EBUSY && la.Errno != wire2.EUNKNOWN) {
				break
			}
			time.Sleep(500 * time.Millisecond)
		}
		if la == nil || la.Errno != 0 || len(la.Conflicts) != 0 {
			bad("land %s: %+v", names[i], la)
		}
	}
	for i := range k {
		got, err := walkFrom(pc, dirs[i])
		if err != nil {
			r.addBad(fmt.Sprintf("sibling walk after land: %v", err))
			continue
		}
		if d := diffTree(want[i], got); d != "" {
			bad("%s not landed exactly: %s", names[i], d)
		}
	}
	r.count("sibling-lands")
}

func diffTree(want, got map[string]string) string {
	for p, w := range want {
		if got[p] != w {
			return fmt.Sprintf("%s: got %q want %q", p, got[p], w)
		}
	}
	for p := range got {
		if _, ok := want[p]; !ok {
			return fmt.Sprintf("%s: unexpected", p)
		}
	}
	return ""
}
