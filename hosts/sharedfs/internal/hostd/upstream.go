package hostd

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// upstream is one mux connection to metad for one volume. Requests of every
// guest session mapped to it are forwarded with a fresh connection-local id
// (the response is matched back to the guest's own id) and kept until their
// response arrives; after a reconnect (same or another metad) they are all
// resent in their original order, carrying the guest's id as the
// idempotency key, so nothing acknowledged is lost or applied twice.
type upstream struct {
	v      *vol
	idx    int
	sub    bool // carries the volume's event stream
	create bool
	cid    string

	wmu  sync.Mutex
	nc   net.Conn
	bw   *bufio.Writer
	gen  int
	up   bool
	addr string

	// evmu orders the event stream against a lost connection: evGen is the
	// gen whose reader may still append to the ring, cleared by broken
	// before the redial reads the ring's resume stamp, so a reader of a
	// lost connection never appends what the next one replays
	evmu  sync.Mutex
	evGen int

	pmu      sync.Mutex
	inflight map[uint64]*fwd
	nextID   atomic.Uint64

	ai    int
	needC chan struct{}
	quit  chan struct{}
	once  sync.Once
}

type fwd struct {
	g       *gconn
	gid     uint64
	keys    []ikey // filtered guest: what the request names
	from    uint64 // ring position at send
	frame   []byte
	sentGen int // guarded by upstream.wmu
}

func newUpstream(v *vol, idx int, sub bool) *upstream {
	u := &upstream{v: v, idx: idx, sub: sub, cid: fmt.Sprintf("%s/%s/%d", v.s.cfg.ID, v.name, idx),
		inflight: map[uint64]*fwd{}, needC: make(chan struct{}, 1), quit: make(chan struct{})}
	// u.ai = 0: the first metad in the list is the preferred one (the
	// host's own); later ones are the failover set
	u.nextID.Store(uint64(time.Now().UnixNano()) & 0xffffffffff)
	return u
}

func (u *upstream) kick() {
	select {
	case u.needC <- struct{}{}:
	default:
	}
}

func (u *upstream) close() {
	u.once.Do(func() {
		close(u.quit)
		u.wmu.Lock()
		if u.nc != nil {
			u.nc.Close()
		}
		u.wmu.Unlock()
	})
}

func (u *upstream) isUp() bool {
	u.wmu.Lock()
	defer u.wmu.Unlock()
	return u.up
}

func (u *upstream) dial(create bool) error {
	addrs := wire.Addrs(u.v.s.cfg.Metad)
	addr := addrs[u.ai%len(addrs)]
	nc, err := wire.DialTuned(addr, 5*time.Second)
	if err != nil {
		u.ai++
		return err
	}
	bw := bufio.NewWriterSize(nc, 1<<20)
	br := bufio.NewReaderSize(nc, 1<<20)
	h := wire2.Hello{Volume: u.v.name, ClientID: u.cid, Epoch: u.v.s.epoch, Create: create,
		NoHistory: create && u.v.noHist, Subscribe: u.sub, Mux: true, Store: u.v.storeID()}
	if u.sub {
		h.FromStamp = u.v.ring.resumeStamp()
	}
	if f := u.v.s.cfg.Cred; f != nil {
		h.Cred = f(u.v.name)
	}
	if err := wire.WriteFrame(bw, wire2.FHello, h); err == nil {
		err = bw.Flush()
	}
	if err != nil {
		nc.Close()
		u.ai++
		return err
	}
	nc.SetReadDeadline(time.Now().Add(10 * time.Second))
	typ, js, _, err := wire.ReadFrame(br)
	nc.SetReadDeadline(time.Time{})
	if err != nil {
		nc.Close()
		u.ai++
		return err
	}
	if typ == wire2.FError {
		var em wire.ErrorMsg
		json.Unmarshal(js, &em)
		nc.Close()
		if em.Code == wire2.CodeStoreMismatch {
			u.ai++ // another metad of the set may serve the right store
			return &helloErr{"REFUSED STORE (not adopted; retrying): " + em.Error, em.Code}
		}
		return &helloErr{em.Error, em.Code}
	}
	if typ != wire2.FHelloOK {
		nc.Close()
		return fmt.Errorf("metad: frame %d before HelloOK", typ)
	}
	var ok wire2.HelloOK
	if err := json.Unmarshal(js, &ok); err != nil {
		nc.Close()
		return err
	}
	if ok.Store != "" {
		if vs := u.v.storeID(); vs != "" && vs != ok.Store {
			nc.Close()
			u.ai++
			return &helloErr{fmt.Sprintf("REFUSED STORE (not adopted; retrying): metad %s serves store %s, this host was served store %s", addr, ok.Store, vs), wire2.CodeStoreMismatch}
		}
		st := ok.Store
		u.v.store.CompareAndSwap(nil, &st)
	}
	u.v.setRoot(&ok.Root)
	u.v.batchMark.Store(ok.BatchMark)
	u.v.held.Store(ok.Held)
	if u.sub {
		u.v.ring.init(ok.Head)
	}
	u.wmu.Lock()
	u.nc, u.bw, u.addr = nc, bw, addr
	u.gen++
	gen := u.gen
	u.up = true
	u.evmu.Lock()
	u.evGen = gen
	u.evmu.Unlock()
	u.pmu.Lock()
	var re []uint64
	for id, f := range u.inflight {
		select {
		case <-f.g.closed:
			delete(u.inflight, id) // the guest resends it on its new connection
			continue
		default:
		}
		re = append(re, id)
	}
	sort.Slice(re, func(i, j int) bool { return re[i] < re[j] })
	fs := make([]*fwd, len(re))
	for i, id := range re {
		fs[i] = u.inflight[id]
	}
	u.pmu.Unlock()
	var werr error
	for _, f := range fs {
		if _, werr = bw.Write(f.frame); werr != nil {
			break
		}
		f.sentGen = gen
	}
	if werr == nil {
		werr = bw.Flush()
	}
	u.wmu.Unlock()
	u.v.s.st.upConnects.Add(1)
	u.v.s.st.resent.Add(int64(len(fs)))
	log.Printf("hostd upstream %s connected metad=%s head=%s resent=%d", u.cid, addr, ok.Head, len(fs))
	if werr != nil {
		u.broken(gen, werr)
		return nil // the loop reconnects
	}
	go u.reader(br, gen)
	return nil
}

func (u *upstream) broken(gen int, err error) {
	u.wmu.Lock()
	defer u.wmu.Unlock()
	if gen != u.gen || u.nc == nil {
		return
	}
	log.Printf("hostd upstream %s lost metad=%s: %v", u.cid, u.addr, err)
	u.nc.Close()
	u.nc, u.bw, u.up = nil, nil, false
	u.evmu.Lock()
	u.evGen = 0
	u.evmu.Unlock()
	u.ai++ // try the next metad first
	u.v.s.st.upLost.Add(1)
	u.kick()
}

func (u *upstream) loop() {
	for {
		select {
		case <-u.quit:
			return
		case <-u.needC:
		}
		back := 20 * time.Millisecond
		for {
			if err := u.dial(u.create); err == nil {
				break
			} else {
				log.Printf("hostd upstream %s reconnect: %v (retry in %v)", u.cid, err, back)
			}
			select {
			case <-u.quit:
				return
			case <-time.After(back):
			}
			if back < time.Second {
				back *= 2
			}
		}
	}
}

func (u *upstream) reader(br *bufio.Reader, gen int) {
	st := &u.v.s.st
	for {
		typ, js, pl, err := wire.ReadFrame(br)
		if err != nil {
			u.broken(gen, err)
			return
		}
		switch typ {
		case wire2.FResp:
			var id struct {
				ID uint64 `json:"id"`
			}
			json.Unmarshal(js, &id)
			u.pmu.Lock()
			f := u.inflight[id.ID]
			delete(u.inflight, id.ID)
			u.pmu.Unlock()
			if f == nil {
				continue // a duplicate's answer
			}
			st.resps.Add(1)
			var hold chan struct{}
			if testHoldResp != nil {
				hold = testHoldResp(f.g.cid)
			}
			it := outItem{fr: rawFrame(wire2.FResp, spliceJSON(js, `"id":`+strconv.FormatUint(f.gid, 10)), pl)}
			if f.keys != nil {
				it.keys, it.resp, it.from = f.keys, js, f.from
			}
			if hold != nil {
				go func(g *gconn) { <-hold; g.pushItem(it) }(f.g)
				continue
			}
			f.g.pushItem(it)
		case wire2.FEvents:
			var evs []wire2.Event
			if !u.stream(gen, func() { evs = u.v.ring.appendEvents(js, pl) }) {
				return // the connection was lost: the next one replays the rest
			}
			for _, e := range evs {
				if e.Inode != nil && e.Inode.Ino == wire2.RootIno {
					u.v.setRoot(e.Inode)
				}
			}
		case wire2.FResync:
			var r wire2.Resync
			json.Unmarshal(js, &r)
			if !u.stream(gen, func() { u.v.ring.appendResync(r.Head) }) {
				return
			}
		case wire2.FRecall:
			var rc wire2.Recall
			if json.Unmarshal(js, &rc) == nil {
				u.v.recall(rc)
			}
		case wire2.FError:
			var em wire.ErrorMsg
			json.Unmarshal(js, &em)
			u.broken(gen, fmt.Errorf("metad error: %s", em.Error))
			return
		}
	}
}

// stream runs add (an append to the ring) if connection gen is still the
// live one; false means it was lost and nothing was appended.
func (u *upstream) stream(gen int, add func()) bool {
	u.evmu.Lock()
	defer u.evmu.Unlock()
	if gen != u.evGen {
		return false
	}
	add()
	return true
}

// send forwards one guest request.
func (u *upstream) send(g *gconn, gid uint64, js, pl []byte, keys []ikey) {
	id := u.nextID.Add(1)
	extra := `"id":` + strconv.FormatUint(id, 10) + `,"scid":` + jsonStr(g.cid) + `,"sep":` + jsonStr(g.ep) +
		`,"soid":` + strconv.FormatUint(gid, 10)
	f := &fwd{g: g, gid: gid, keys: keys, from: u.v.ring.endSeq.Load(), frame: rawFrame(wire2.FReq, spliceJSON(js, extra), pl)}
	u.pmu.Lock()
	u.inflight[id] = f
	n := len(u.inflight)
	u.pmu.Unlock()
	st := &u.v.s.st
	st.fwdQ.max(int64(n))
	u.wmu.Lock()
	if u.bw != nil && f.sentGen != u.gen {
		gen := u.gen
		_, err := u.bw.Write(f.frame)
		if err == nil {
			err = u.bw.Flush()
		}
		f.sentGen = gen
		u.wmu.Unlock()
		if err != nil {
			u.broken(gen, err)
		}
		return
	}
	u.wmu.Unlock()
}

func (u *upstream) sessEnd(cid, ep string) {
	js := []byte(`{"id":0,"op":"` + wire2.OSessEnd + `","scid":` + jsonStr(cid) + `,"sep":` + jsonStr(ep) + `}`)
	u.wmu.Lock()
	defer u.wmu.Unlock()
	if u.bw != nil {
		u.bw.Write(rawFrame(wire2.FReq, js, nil))
		u.bw.Flush()
	}
}

func (u *upstream) inflightN() int {
	u.pmu.Lock()
	defer u.pmu.Unlock()
	return len(u.inflight)
}

func newEpoch() string {
	var b [6]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// testHoldResp: tests only (holds a response before it is relayed).
var testHoldResp func(cid string) chan struct{}

// testAfterCatchup: tests only (runs in a guest's writer right after its
// catch-up from metad, before it continues from the ring).
var testAfterCatchup func(cid string)
