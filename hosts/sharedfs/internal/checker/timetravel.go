package checker

import (
	"bufio"
	"encoding/json"
	"fmt"
	"math/rand"
	"net"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// timeTraveler: one writer changes a fork child (<vol>-ttk of <vol>-tt, so
// deletes are tombstones over the parent's rows) and records checkpoints
// (stamp of its last committed op, tree walked right after it; it is the
// volume's only writer, so that walk IS the state at the stamp). A reader
// keeps opening time-travel sessions at random checkpoints and walks them.
// Run history GC on both volumes as a fault (metad-gc -vol <vol>-tt and
// <vol>-ttk): a session must then either show exactly the checkpoint's tree
// or be refused (ESTALE: the point is below the GC floor); anything else is
// an anomaly.
func (r *run) timeTraveler(wg *sync.WaitGroup) {
	defer wg.Done()
	rng := rand.New(rand.NewSource(r.cfg.Seed + 4000))
	base, kid := r.cfg.Vol+"-tt", r.cfg.Vol+"-ttk"
	bc := Dial(r.cfg.Addr, base, "ttb", false, nil)
	defer bc.Close()
	do := func(c *Client, q wire2.ReqL) *wire2.RespL {
		a, _ := c.Do(q, 5*time.Minute)
		return a
	}
	var dirs []uint64
	for i := 0; i < 3; i++ {
		a := do(bc, wire2.ReqL{Req: wire2.Req{Op: wire2.OMkdir, Parent: wire2.RootIno, Name: fmt.Sprintf("D%d", i)}})
		if a == nil || (a.Errno != 0 && a.Errno != wire2.EEXIST) {
			r.addBad(fmt.Sprintf("timetravel setup: %+v", a))
			return
		}
		if a.Errno == wire2.EEXIST {
			a = do(bc, wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: wire2.RootIno, Name: fmt.Sprintf("D%d", i)}})
		}
		dirs = append(dirs, a.Inode.Ino)
		for j := 0; j < 8; j++ {
			c := do(bc, wire2.ReqL{Req: wire2.Req{Op: wire2.OCreate, Parent: a.Inode.Ino, Name: fmt.Sprintf("f%d", j), Mode: 0o644,
				Data: []byte(fmt.Sprintf("base-%d-%d", i, j)), Size: int64(len(fmt.Sprintf("base-%d-%d", i, j)))}})
			if c == nil {
				r.addBad("timetravel setup: create timed out")
				return
			}
		}
	}
	var fk *wire2.RespL
	for try := 0; try < 20; try++ {
		fk = do(bc, wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: kid}})
		if fk == nil || (fk.Errno != wire2.ETIMEDOUT && fk.Errno != wire2.EUNKNOWN) { // outcome unknown: re-run (EEXIST then means it made it)
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	if fk == nil || (fk.Errno != 0 && fk.Errno != wire2.EEXIST) {
		r.addBad(fmt.Sprintf("timetravel fork %s: %+v", kid, fk))
		return
	}
	wc := Dial(r.cfg.Addr, kid, "ttw", false, nil)
	defer wc.Close()

	type ckpt struct {
		stamp string
		tree  map[string]string
	}
	var mu sync.Mutex
	var cks []ckpt
	stop := make(chan struct{})
	var rwg sync.WaitGroup
	rwg.Add(1)
	go func() { // the reader
		defer rwg.Done()
		rr := rand.New(rand.NewSource(r.cfg.Seed + 4001))
		for {
			select {
			case <-stop:
				return
			case <-time.After(100 * time.Millisecond):
			}
			mu.Lock()
			n := len(cks)
			var ck ckpt
			if n > 0 {
				i := n - 1 - rr.Intn(min(n, 8)) // mostly recent points
				if rr.Intn(4) == 0 {
					i = rr.Intn(n) // and any older one
				}
				ck = cks[i]
			}
			mu.Unlock()
			if n == 0 {
				continue
			}
			s, err := dialAtSession(r.cfg.Addr, kid, ck.stamp)
			if err != nil {
				r.count("tt-hello-refused")
				continue
			}
			got, werr := walkFrom(s, wire2.RootIno)
			s.close()
			switch {
			case s.stale:
				r.count("tt-refused")
			case s.broken || werr != nil:
				r.count("tt-broken")
			default:
				if d := diffTree(ck.tree, got); d != "" {
					r.addBad(fmt.Sprintf("time travel %s@%s: %s", kid, ck.stamp, d))
				}
				r.count("tt-reads")
			}
		}
	}()
	defer func() { close(stop); rwg.Wait() }()

	last := ""
	for n := 0; !r.stop.Load(); n++ {
		dir := dirs[rng.Intn(len(dirs))]
		name := fmt.Sprintf("f%d", rng.Intn(8))
		var q wire2.ReqL
		switch rng.Intn(5) {
		case 0:
			q.Req = wire2.Req{Op: wire2.OCreate, Parent: dir, Name: name, Mode: 0o644, Excl: true}
		case 1:
			q.Req = wire2.Req{Op: wire2.OUnlink, Parent: dir, Name: name}
		case 2:
			q.Req = wire2.Req{Op: wire2.ORename, Parent: dir, Name: name, Parent2: dirs[rng.Intn(len(dirs))], Name2: fmt.Sprintf("f%d", rng.Intn(8))}
		default:
			l := do(wc, wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: dir, Name: name}})
			if l == nil || l.Errno != 0 {
				continue
			}
			q.Req = wire2.Req{Op: wire2.OPublish, Ino: l.Inode.Ino}
			if rng.Intn(3) == 0 {
				b := make([]byte, 9000+rng.Intn(3000)) // a one-chunk version (named in the inode)
				rng.Read(b)
				if r.putChunk(b) == nil {
					q.Size, q.Chunks = int64(len(b)), []string{shaHex(b)}
				}
			}
			if q.Chunks == nil {
				q.Data = []byte(fmt.Sprintf("v%d-%d", n, rng.Int()))
				q.Size = int64(len(q.Data))
			}
		}
		a := do(wc, q)
		if a == nil {
			// outcome unknown and the request may still be retried: no
			// checkpoint is trustworthy after this
			r.note("timetravel: writer request timed out; checkpoints stop")
			return
		}
		if a.Errno == 0 && a.Stamp != "" {
			last = a.Stamp
		}
		if n%10 != 9 || last == "" {
			continue
		}
		tree, err := walkFrom(wc, wire2.RootIno)
		if err != nil {
			r.count("tt-ckpt-walk-failed")
			continue
		}
		mu.Lock()
		cks = append(cks, ckpt{last, tree})
		if len(cks) > 2000 {
			cks = cks[len(cks)-2000:]
		}
		mu.Unlock()
		r.count("tt-checkpoints")
	}
}

// ttSession: one time-travel connection (HelloAt), no reconnects; a lost
// connection or an ESTALE answer marks the walk unusable.
type ttSession struct {
	nc     net.Conn
	br     *bufio.Reader
	id     uint64
	stale  bool
	broken bool
}

func dialAtSession(addr, vol, at string) (*ttSession, error) {
	addrs := wire.Addrs(addr)
	nc, err := wire.DialTuned(addrs[rand.Intn(len(addrs))], 3*time.Second)
	if err != nil {
		return nil, err
	}
	nc.SetDeadline(time.Now().Add(10 * time.Second))
	h := wire2.HelloAt{Hello: wire2.Hello{Volume: vol, ClientID: "tt", Epoch: NewEpoch()}, AtStamp: at}
	if err := wire.WriteFrame(nc, wire2.FHello, h); err != nil {
		nc.Close()
		return nil, err
	}
	br := bufio.NewReaderSize(nc, 256<<10)
	typ, js, _, err := wire.ReadFrame(br)
	if err != nil || typ != wire2.FHelloOK {
		nc.Close()
		if err == nil {
			err = fmt.Errorf("hello at %s: %s", at, js)
		}
		return nil, err
	}
	return &ttSession{nc: nc, br: br}, nil
}

func (s *ttSession) close() { s.nc.Close() }

// Do: synchronous request (walkCollect's interface).
func (s *ttSession) Do(q wire2.ReqL, timeout time.Duration) (*wire2.RespL, uint64) {
	if s.broken {
		return nil, 0
	}
	s.id++
	q.ID = s.id
	s.nc.SetDeadline(time.Now().Add(min(timeout, 30*time.Second)))
	if err := wire.WriteFrame(s.nc, wire2.FReq, q); err != nil {
		s.broken = true
		return nil, q.ID
	}
	for {
		typ, js, pl, err := wire.ReadFrame(s.br)
		if err != nil {
			s.broken = true
			return nil, q.ID
		}
		if typ != wire2.FResp {
			continue
		}
		var resp wire2.RespL
		if json.Unmarshal(js, &resp) != nil {
			s.broken = true
			return nil, q.ID
		}
		if resp.ID != q.ID {
			continue
		}
		if resp.DataLen > 0 && len(pl) >= resp.DataLen {
			resp.Data = pl[:resp.DataLen]
		}
		if resp.Errno == wire2.ESTALE {
			s.stale = true
		}
		return &resp, q.ID
	}
}
