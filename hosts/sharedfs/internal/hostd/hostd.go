// Package hostd is the per-host aggregator of shared volumes.
//
// Every sandbox on a host runs the ordinary client (client2) but dials
// the hostd on its own host instead of a metad. hostd terminates the
// guests' wire2 connections and carries them to metad over a small fixed
// number of "mux" connections per volume (wire2/mux.go): each guest request
// keeps the guest's identity (ClientID, Epoch) and its own request id as the
// idempotency key, so leases, fencing, lock ownership, idempotent retries
// and "overwrote" events work per sandbox exactly as on a direct connection.
//
// The volume's event stream is subscribed ONCE per host and fanned out to
// the guests from one shared in-memory ring (no per-guest copies): each
// guest has its own position; a guest that falls too far behind gets
// FResync (as metad does) and a guest that reconnects resumes from its last
// stamp (from the ring, or from metad's log through a short catch-up
// connection when the ring no longer has it).
//
// Chunks go through hostd too (same HTTP routes): a bounded on-disk cache
// shared by every guest of the host, so a file read by many sandboxes is
// fetched from metad once.
package hostd

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/pprof"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type Config struct {
	Listen    string // guest ops TCP
	HTTP      string // guest chunk HTTP
	Debug     string // /stats + pprof ("" = off)
	Metad     string // comma list of upstream metad ops addrs (failover set)
	MetadHTTP string // comma list of upstream metad HTTP addrs
	ID        string // this hostd's id (upstream ClientID prefix)
	// Cred: the control plane's credential for a volume, sent in each
	// upstream hello (metad/access.go); nil = none. Not refreshed in band:
	// an upstream metad ends at its credential's expiry reconnects.
	Cred      func(vol string) string
	Upstreams int    // mux connections per volume (default 1)
	CacheDir  string // chunk cache dir ("" = no cache, pass-through)
	CacheMax  int64  // chunk cache bytes
	RingBytes int64  // shared event ring cap per volume (default 64 MiB)
	GuestLag  int64  // per-guest lag cap (bytes) before FResync (default 32 MiB, as metad)
	Allow     string // comma CIDRs for the guest ports ("any" = no filter)
	MaxGuests int    // refuse more guest connections than this (0 = no cap)
	// ServeFile: a file guests may download at GET /file/<base name> on the
	// chunk port (bootstrap: the client binary for a fresh sandbox).
	ServeFile string
	// Interest filtering (filter.go): on unless NoFilter; a guest whose set
	// grows past MaxInterest gets the full stream.
	NoFilter    bool
	MaxInterest int
	Heartbeat   time.Duration // head-only frame cadence for filtered guests
}

func (c *Config) defaults() {
	if c.Upstreams <= 0 {
		c.Upstreams = 1
	}
	if c.RingBytes <= 0 {
		c.RingBytes = 64 << 20
	}
	if c.GuestLag <= 0 {
		c.GuestLag = 32 << 20
	}
	if c.MaxInterest == 0 {
		c.MaxInterest = 4 << 20
	}
	if c.Heartbeat <= 0 {
		c.Heartbeat = time.Second
	}
	if c.CacheMax <= 0 {
		c.CacheMax = 2 << 30
	}
	if c.ID == "" {
		h, _ := os.Hostname()
		c.ID = "hostd/" + h
	}
}

type Server struct {
	cfg   Config
	epoch string

	mu   sync.Mutex
	vols map[string]*vol

	chunks *chunkCache
	quit   chan struct{}
	lns    []net.Listener
	hsrv   []*http.Server
	gconns sync.Map

	st stats
}

func New(cfg Config) (*Server, error) {
	cfg.defaults()
	if len(wire.Addrs(cfg.Metad)) == 0 {
		return nil, errors.New("hostd: -metad required")
	}
	s := &Server{cfg: cfg, epoch: newEpoch(), vols: map[string]*vol{}, quit: make(chan struct{})}
	cc, err := newChunkCache(s, cfg.CacheDir, cfg.CacheMax, cfg.MetadHTTP)
	if err != nil {
		return nil, err
	}
	s.chunks = cc
	go s.st.sampler(s.quit)
	return s, nil
}

// Serve starts serving on the given listeners (debugLn may be nil).
func (s *Server) Serve(opsLn, httpLn, debugLn net.Listener) {
	s.lns = append(s.lns, opsLn)
	go func() {
		for {
			nc, err := opsLn.Accept()
			if err != nil {
				select {
				case <-s.quit:
					return
				default:
				}
				time.Sleep(20 * time.Millisecond)
				continue
			}
			go s.serveGuest(nc)
		}
	}()
	if httpLn != nil {
		hh := s.chunks.handler().(*http.ServeMux)
		if f := s.cfg.ServeFile; f != "" {
			name := f[strings.LastIndexByte(f, '/')+1:]
			hh.HandleFunc("GET /file/"+name, func(w http.ResponseWriter, r *http.Request) { http.ServeFile(w, r, f) })
		}
		h := &http.Server{Handler: hh}
		s.hsrv = append(s.hsrv, h)
		go h.Serve(httpLn)
	}
	if debugLn != nil {
		mux := http.NewServeMux()
		mux.HandleFunc("GET /stats", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(s.Stats())
		})
		mux.HandleFunc("/debug/pprof/", pprof.Index)
		mux.HandleFunc("/debug/pprof/profile", pprof.Profile)
		mux.HandleFunc("/debug/pprof/symbol", pprof.Symbol)
		h := &http.Server{Handler: mux}
		s.hsrv = append(s.hsrv, h)
		go h.Serve(debugLn)
	}
}

func (s *Server) Close() {
	select {
	case <-s.quit:
		return
	default:
	}
	close(s.quit)
	for _, ln := range s.lns {
		ln.Close()
	}
	for _, h := range s.hsrv {
		h.Close()
	}
	s.gconns.Range(func(k, _ any) bool { k.(*gconn).close(); return true })
	s.mu.Lock()
	for _, v := range s.vols {
		for _, u := range v.ups {
			u.close()
		}
	}
	s.mu.Unlock()
}

// Run listens per cfg and serves until the process is killed.
func Run(cfg Config) error {
	s, err := New(cfg)
	if err != nil {
		return err
	}
	allow, err := metad.ParseAllow(cfg.Allow)
	if err != nil {
		return err
	}
	ol, err := net.Listen("tcp", s.cfg.Listen)
	if err != nil {
		return err
	}
	hl, err := net.Listen("tcp", s.cfg.HTTP)
	if err != nil {
		return err
	}
	var dl net.Listener
	if s.cfg.Debug != "" {
		if dl, err = net.Listen("tcp", s.cfg.Debug); err != nil {
			return err
		}
	}
	log.Printf("hostd %s listening ops=%s http=%s debug=%s metad=%s upstreams=%d cache=%s max=%d ring=%d allow=%q",
		s.cfg.ID, ol.Addr(), hl.Addr(), s.cfg.Debug, s.cfg.Metad, s.cfg.Upstreams, s.cfg.CacheDir, s.cfg.CacheMax, s.cfg.RingBytes, cfg.Allow)
	s.Serve(metad.WrapAllow(ol, allow, "hostd-ops"), metad.WrapAllow(hl, allow, "hostd-http"), dl)
	select {}
}

// ---- volumes and sessions ----

type vol struct {
	s         *Server
	name      string
	noHist    bool // Hello.NoHistory on the upstream connects
	ups       []*upstream
	ring      *ring
	ready     chan struct{}
	err       error
	rootMu    sync.Mutex
	batchMark atomic.Bool // upstream metad marks lease-batch events (HelloOK.BatchMark)
	held      atomic.Bool // and checks the locks publishes name (HelloOK.Held)
	// store: the store id the first upstream hello was given
	// (HelloOK.Store), sent on later ones and handed to guests
	store atomic.Pointer[string]
	root  wire2.Inode

	smu      sync.Mutex
	sessions map[string]*session
}

type session struct {
	cid, ep string
	up      *upstream
	conns   map[*gconn]struct{}
	pending [][]byte // recall frames that arrived with no guest connected
	idle    *time.Timer
}

func sessKey(cid, ep string) string { return cid + "\x00" + ep }

// volume returns the volume's aggregator, connecting upstream on first use.
// noHist (with create): a volume created by this hostd keeps no history
// (Hello.NoHistory); it only matters for the connect that creates it.
func (s *Server) volume(name string, create, noHist bool) (*vol, error) {
	s.mu.Lock()
	v := s.vols[name]
	if v == nil || v.err != nil {
		v = &vol{s: s, name: name, noHist: noHist, ready: make(chan struct{}), sessions: map[string]*session{}}
		v.ring = newRing(s.cfg.RingBytes, &s.st)
		go v.ring.heartbeats(s.cfg.Heartbeat, s.quit)
		for i := 0; i < s.cfg.Upstreams; i++ {
			v.ups = append(v.ups, newUpstream(v, i, i == 0))
		}
		s.vols[name] = v
		go v.start(create)
	}
	s.mu.Unlock()
	select {
	case <-v.ready:
	case <-time.After(30 * time.Second):
		return nil, errors.New("hostd: upstream metad not reachable")
	}
	if v.err != nil {
		s.mu.Lock()
		if s.vols[name] == v {
			delete(s.vols, name)
		}
		s.mu.Unlock()
		return nil, v.err
	}
	return v, nil
}

func (v *vol) start(create bool) {
	// the first connect decides whether the volume exists; later reconnects
	// run in each upstream's own loop
	var err error
	for try := 0; try < 40; try++ {
		if err = v.ups[0].dial(create); err == nil {
			break
		}
		var he *helloErr
		if errors.As(err, &he) {
			break // metad refused (bad volume, ...): tell the guest
		}
		time.Sleep(time.Duration(50*(try+1)) * time.Millisecond)
	}
	if err != nil {
		v.err = err
		close(v.ready)
		return
	}
	v.ups[0].create = true
	go v.ups[0].loop()
	for _, u := range v.ups[1:] {
		u.create = true
		u.kick()
		go u.loop()
	}
	close(v.ready)
}

func (v *vol) upFor(cid string) *upstream {
	if len(v.ups) == 1 {
		return v.ups[0]
	}
	h := fnv.New32a()
	h.Write([]byte(cid))
	return v.ups[h.Sum32()%uint32(len(v.ups))]
}

func (v *vol) join(g *gconn) *session {
	v.smu.Lock()
	defer v.smu.Unlock()
	k := sessKey(g.cid, g.ep)
	ss := v.sessions[k]
	if ss == nil {
		ss = &session{cid: g.cid, ep: g.ep, up: v.upFor(g.cid), conns: map[*gconn]struct{}{}}
		v.sessions[k] = ss
		v.s.st.sessions.Add(1)
	}
	if ss.idle != nil {
		ss.idle.Stop()
		ss.idle = nil
	}
	ss.conns[g] = struct{}{}
	for _, fr := range ss.pending {
		g.push(fr)
	}
	ss.pending = nil
	return ss
}

// sessIdle: how long a session with no guest connection keeps its metad-side
// recall watcher (a reconnecting guest picks it up again).
var sessIdle = 30 * time.Second

func (v *vol) leave(g *gconn) {
	v.smu.Lock()
	defer v.smu.Unlock()
	k := sessKey(g.cid, g.ep)
	ss := v.sessions[k]
	if ss == nil {
		return
	}
	delete(ss.conns, g)
	if len(ss.conns) > 0 || ss.idle != nil {
		return
	}
	ss.idle = time.AfterFunc(sessIdle, func() {
		v.smu.Lock()
		if len(ss.conns) > 0 || v.sessions[k] != ss {
			v.smu.Unlock()
			return
		}
		delete(v.sessions, k)
		v.s.st.sessions.Add(-1)
		v.smu.Unlock()
		ss.up.sessEnd(ss.cid, ss.ep)
	})
}

// recall routes an upstream FRecall to its session.
func (v *vol) recall(rc wire2.Recall) {
	fr := encFrame(wire2.FRecall, wire2.Recall{Ino: rc.Ino, Gen: rc.Gen})
	v.s.st.recalls.Add(1)
	v.smu.Lock()
	defer v.smu.Unlock()
	ss := v.sessions[sessKey(rc.Cid, rc.Ep)]
	if ss == nil {
		return // session gone: its leases expire; a new epoch is a new client
	}
	if len(ss.conns) == 0 {
		if len(ss.pending) < 1024 {
			ss.pending = append(ss.pending, fr)
		}
		return
	}
	for g := range ss.conns {
		g.push(fr)
	}
}

func (v *vol) setRoot(in *wire2.Inode) {
	v.rootMu.Lock()
	v.root = *in
	v.rootMu.Unlock()
}

func (v *vol) getRoot() wire2.Inode {
	v.rootMu.Lock()
	defer v.rootMu.Unlock()
	return v.root
}

// ---- guest connections ----

type gconn struct {
	s     *Server
	nc    net.Conn
	v     *vol
	ss    *session
	cid   string
	ep    string
	sub   bool
	hello []byte // raw hello json (for pass-through)

	all atomic.Bool // unfiltered stream (Hello.All, -no-filter, or set overflow)
	// catchOnly: a client's catch-up reader (Hello.Catchup): never resynced
	// for lag, it reads through a head and closes
	catchOnly bool

	mu     sync.Mutex
	out    []outItem // responses, recalls for the writer
	wakeC  chan struct{}
	closed chan struct{}
	once   sync.Once

	// stream position (writer goroutine only, after setup)
	seq     uint64 // next ring element to send
	after   string // skip events with stamp <= after
	catchup string // resume stamp older than the ring: read it from metad first
	// resume: the exact stream position (head of the last element passed)
	// of a full-stream guest still sending the backlog it resumed into
	// (join from a stamp, or a catch-up handoff, which lands at the ring's
	// oldest element); "" once it reached the ring's end or resynced
	resume string
	lag    atomic.Int64

	// filtering: interest guarded by ring.mu; the rest writer-only
	interest    map[uint64]uint8
	pend        []uint64 // ring seqs this filtered guest still has to visit (ring.mu)
	lost        bool     // an owed element was trimmed: resync (ring.mu)
	slot        int      // heartbeat slice
	posHead     string   // stream position of the last element passed
	resyncNow   bool     // guarded by ring.mu until the writer starts
	beatPending bool
	beatTimer   bool
	lastBeat    time.Time
	beatFire    atomic.Bool
}

func (g *gconn) push(fr []byte) { g.pushItem(outItem{fr: fr}) }

func (g *gconn) pushItem(it outItem) {
	g.mu.Lock()
	g.out = append(g.out, it)
	g.mu.Unlock()
	g.wake()
}

func (g *gconn) wake() {
	select {
	case g.wakeC <- struct{}{}:
	default:
	}
}

func (g *gconn) close() {
	g.once.Do(func() {
		close(g.closed)
		g.nc.Close()
	})
}

func (v *vol) storeID() string {
	if p := v.store.Load(); p != nil {
		return *p
	}
	return ""
}

// helloErr: metad refused the hello; code is its ErrorMsg.Code (a guest
// told of it gets the same code)
type helloErr struct{ msg, code string }

func (e *helloErr) Error() string { return "metad: " + e.msg }

func (s *Server) serveGuest(nc net.Conn) {
	if tc, ok := nc.(*net.TCPConn); ok {
		tc.SetNoDelay(true)
	}
	t0 := time.Now()
	failCode := func(err error, code string) {
		nc.SetWriteDeadline(time.Now().Add(5 * time.Second))
		wire.WriteFrame(nc, wire2.FError, wire.ErrorMsg{Error: err.Error(), Code: code})
		nc.Close()
	}
	fail := func(err error) { failCode(err, "") }
	if m := s.cfg.MaxGuests; m > 0 && int(s.st.guests.Load()) >= m {
		fail(errors.New("hostd: too many guests"))
		return
	}
	nc.SetReadDeadline(time.Now().Add(30 * time.Second))
	br := bufio.NewReaderSize(nc, 16<<10)
	typ, js, _, err := wire.ReadFrame(br)
	if err != nil {
		nc.Close()
		return
	}
	nc.SetReadDeadline(time.Time{})
	if typ != wire2.FHello {
		fail(fmt.Errorf("expected hello, got frame %d", typ))
		return
	}
	var h wire2.HelloAt
	if err := json.Unmarshal(js, &h); err != nil || h.ClientID == "" {
		fail(errors.New("bad hello"))
		return
	}
	if h.AtStamp != "" || h.AtSnap != "" || h.Mux {
		// time-travel (read-only, rare) sessions: plain pass-through
		s.passThrough(nc, br, js)
		return
	}
	v, err := s.volume(h.Volume, h.Create, h.NoHistory)
	if he := (*helloErr)(nil); errors.As(err, &he) && he.code == wire2.CodeStoreMismatch {
		failCode(err, he.code)
		return
	}
	if err != nil {
		fail(err)
		return
	}
	if vs := v.storeID(); h.Store != "" && vs != "" && h.Store != vs {
		// the guest read another store than the one metad serves this host
		failCode(fmt.Errorf("hostd: the guest was served store %s, metad serves store %s", h.Store, vs), wire2.CodeStoreMismatch)
		return
	}
	g := &gconn{s: s, nc: nc, v: v, cid: h.ClientID, ep: h.Epoch, sub: h.Subscribe,
		wakeC: make(chan struct{}, 1), closed: make(chan struct{})}
	g.all.Store(h.All || s.cfg.NoFilter)
	g.catchOnly = h.Catchup
	g.slot = int(s.st.mounts.Load())
	head := v.ring.join(g, h.FromStamp, h.Interest, h.InterestDirs)
	ok := wire2.HelloOK{Head: head, Root: v.getRoot(), BatchMark: v.batchMark.Load(), Held: v.held.Load(), Filtered: g.filtered(), Store: v.storeID()}
	g.ss = v.join(g)
	s.gconns.Store(g, struct{}{})
	s.st.guests.Add(1)
	s.st.mounts.Add(1)
	s.st.helloUs.add(time.Since(t0))
	go g.writer(&ok)
	g.reader(br)
	g.close()
	v.ring.leave(g)
	v.leave(g)
	s.gconns.Delete(g)
	s.st.guests.Add(-1)
}

func (g *gconn) reader(br *bufio.Reader) {
	up := g.ss.up
	for {
		typ, js, pl, err := wire.ReadFrame(br)
		if err != nil {
			return
		}
		if typ != wire2.FReq {
			return
		}
		var id struct {
			ID uint64 `json:"id"`
		}
		if json.Unmarshal(js, &id) != nil {
			return
		}
		g.s.st.reqs.Add(1)
		var keys []ikey
		if g.filtered() {
			var op struct {
				Op   string   `json:"op"`
				Inos []uint64 `json:"inos"`
			}
			json.Unmarshal(js, &op)
			if op.Op == wire2.OUninterest {
				g.v.ring.uninterest(g, op.Inos)
				g.push(encFrame(wire2.FResp, wire2.Resp{ID: id.ID}))
				continue
			}
			if keys = reqKeys(js); keys == nil {
				keys = []ikey{}
			}
		}
		up.send(g, id.ID, js, pl, keys)
	}
}

const guestWriteTimeout = 60 * time.Second

func (g *gconn) writer(ok *wire2.HelloOK) {
	defer g.close()
	bw := bufio.NewWriterSize(g.nc, 32<<10)
	flush := func() error {
		g.nc.SetWriteDeadline(time.Now().Add(guestWriteTimeout))
		return bw.Flush()
	}
	if wire.WriteFrame(bw, wire2.FHelloOK, ok) != nil || flush() != nil {
		return
	}
	st := &g.s.st
	for {
		if g.catchup != "" {
			if g.runCatchup(bw) != nil {
				return
			}
			if testAfterCatchup != nil {
				testAfterCatchup(g.cid)
			}
		}
		more := false
		if g.sub {
			n, m, err := g.v.ring.send(g, bw, 4<<20)
			if err != nil {
				return
			}
			more = m
			_ = n
		}
		g.mu.Lock()
		out := g.out
		g.out = nil
		g.mu.Unlock()
		for _, it := range out {
			if err := g.relay(bw, it); err != nil {
				return
			}
			st.respsOut.Add(1)
		}
		if g.filtered() && g.beat(bw) != nil {
			return
		}
		if bw.Buffered() > 0 && flush() != nil {
			return
		}
		if more {
			continue
		}
		select {
		case <-g.wakeC:
		case <-g.closed:
			return
		}
	}
}

// passThrough splices a guest connection to a dedicated metad connection
// (time-travel sessions only).
func (s *Server) passThrough(nc net.Conn, br *bufio.Reader, hello []byte) {
	s.st.passthrough.Add(1)
	addrs := wire.Addrs(s.cfg.Metad)
	var mc net.Conn
	var err error
	for _, a := range addrs {
		if mc, err = wire.DialTuned(a, 5*time.Second); err == nil {
			break
		}
	}
	if mc == nil {
		nc.Close()
		return
	}
	mc.Write(rawFrame(wire2.FHello, hello, nil))
	go func() { io.Copy(nc, mc); nc.Close() }()
	io.Copy(mc, br)
	mc.Close()
}

// ---- helpers ----

func encFrame(typ byte, v any) []byte {
	js, _ := json.Marshal(v)
	return rawFrame(typ, js, nil)
}

func rawFrame(typ byte, js, payload []byte) []byte {
	n := 1 + 4 + len(js) + len(payload)
	b := make([]byte, 4+n)
	b[0], b[1], b[2], b[3] = byte(n>>24), byte(n>>16), byte(n>>8), byte(n)
	b[4] = typ
	jl := len(js)
	b[5], b[6], b[7], b[8] = byte(jl>>24), byte(jl>>16), byte(jl>>8), byte(jl)
	copy(b[9:], js)
	copy(b[9+len(js):], payload)
	return b
}

// spliceJSON appends fields to a JSON object. encoding/json keeps the LAST
// value of a duplicated key, so appending "id" overrides the original.
func spliceJSON(js []byte, extra string) []byte {
	i := len(js) - 1
	for i >= 0 && js[i] != '}' {
		i--
	}
	if i < 0 {
		return js
	}
	out := make([]byte, 0, len(js)+len(extra)+2)
	out = append(out, js[:i]...)
	if strings.TrimSpace(string(js[1:i])) != "" {
		out = append(out, ',')
	}
	out = append(out, extra...)
	out = append(out, '}')
	return out
}

func jsonStr(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
