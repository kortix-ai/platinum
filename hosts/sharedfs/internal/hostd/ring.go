package hostd

import (
	"bufio"
	"cmp"
	"encoding/json"
	"io"
	"net"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// ring is the volume's event stream as received from metad: a bounded list
// of raw frames (FEvents as metad encoded them, or FResync) shared by every
// guest of the host. A guest's position is an element sequence number plus
// an "after" stamp (events at or before it are filtered out: used when a
// guest resumes in the middle of an element). Memory is bounded by
// RingBytes no matter how many guests or how slow they are: a guest whose
// position falls off the ring, or lags by more than GuestLag bytes, gets
// FResync and jumps to the end (metad's rule for slow subscribers).
type ring struct {
	max int64
	st  *stats

	mu     sync.Mutex
	inited bool
	base   uint64 // seq of els[0]
	els    []*rel
	bytes  int64
	cum    int64  // total bytes ever appended
	start  string // every event with stamp > start is in the ring (or later)
	head   string // stream position after the last element
	subs   map[*gconn]struct{}
	subsA  map[*gconn]struct{} // full-stream subscribers (woken per element)
	subsF  map[*gconn]struct{} // filtered subscribers (woken when owed, and per heartbeat)

	// interest filtering (filter.go)
	idx    map[uint64][]idxEnt            // ino -> filtered guests interested in it (bits)
	owners map[string]map[*gconn]struct{} // session -> its filtered connections
	endSeq atomic.Uint64                  // base + len(els)
}

type rel struct {
	frame       []byte
	first, last string // event stamps ("" for a resync)
	head        string
	resync      bool
	cum         int64 // ring.cum before this element
	n           int
	at          time.Time
	seq         uint64
	evs         []wire2.Event      // parsed (filtering)
	deliver     map[*gconn][]int32 // filtered guest -> indices of events it gets
}

func newRing(max int64, st *stats) *ring {
	r := &ring{max: max, st: st, subs: map[*gconn]struct{}{}, subsA: map[*gconn]struct{}{}, subsF: map[*gconn]struct{}{},
		idx: map[uint64][]idxEnt{}, owners: map[string]map[*gconn]struct{}{}}
	return r
}

// heartbeats wakes every filtered subscriber once per period (its position
// moves even when nothing concerns it), spread over the period in 16 slices
// so thousands of guests do not wake at once.
func (r *ring) heartbeats(every time.Duration, quit chan struct{}) {
	const slices = 16
	t := time.NewTicker(every / slices)
	defer t.Stop()
	for n := 0; ; n++ {
		select {
		case <-quit:
			return
		case <-t.C:
		}
		r.mu.Lock()
		gs := make([]*gconn, 0, len(r.subsF)/slices+1)
		for g := range r.subsF {
			if g.slot%slices == n%slices {
				gs = append(gs, g)
			}
		}
		r.mu.Unlock()
		for _, g := range gs {
			g.wake()
		}
	}
}

func (r *ring) init(head string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.inited {
		r.inited, r.start, r.head = true, head, head
	}
}

func (r *ring) resumeStamp() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.head
}

func (r *ring) appendEvents(js, pl []byte) []wire2.Event {
	var es wire2.Events
	if json.Unmarshal(js, &es) != nil {
		return nil
	}
	e := &rel{frame: rawFrame(wire2.FEvents, js, pl), head: es.Head, n: len(es.Events), at: time.Now(), evs: es.Events}
	if len(es.Events) > 0 {
		e.first, e.last = es.Events[0].Stamp, es.Events[len(es.Events)-1].Stamp
		if e.head < e.last {
			e.head = e.last
		}
	}
	return r.add(e)
}

func (r *ring) appendResync(head string) {
	r.add(&rel{frame: encFrame(wire2.FResync, wire2.Resync{Head: head}), head: head, resync: true, at: time.Now()})
}

// add appends e and returns the events it kept: events at or before the
// ring's head were already appended (a stream that resumed from there
// replays nothing older), so they are dropped rather than delivered twice.
func (r *ring) add(e *rel) []wire2.Event {
	r.mu.Lock()
	if e.resync {
		// the stream has a gap here: nothing before it can be resumed from
		r.start = e.head
	} else {
		if e.n > 0 && r.inited && e.first <= r.head {
			k := sort.Search(e.n, func(i int) bool { return e.evs[i].Stamp > r.head })
			e.evs, e.n = e.evs[k:], e.n-k
			if e.n > 0 {
				e.first = e.evs[0].Stamp
			}
			e.frame = encFrame(wire2.FEvents, wire2.Events{Events: e.evs, Head: e.head})
		}
		if e.head <= r.head && e.n == 0 {
			r.mu.Unlock()
			return nil
		}
	}
	e.cum = r.cum
	r.cum += int64(len(e.frame))
	r.bytes += 3 * int64(len(e.frame)) // frame + parsed events + delivery lists
	e.seq = r.base + uint64(len(r.els))
	if e.resync {
		for g := range r.subsF { // every filtered guest gets the resync
			e.mergeDeliver(g, nil)
			r.owe(g, e)
		}
	} else {
		r.mapEvents(e)
		got := 0
		for _, l := range e.deliver {
			got += len(l)
		}
		r.st.eventsFiltered.Add(int64(e.n*len(r.subsF) - got)) // as mapped on arrival
	}
	r.els = append(r.els, e)
	r.endSeq.Store(r.base + uint64(len(r.els)))
	if e.head > r.head || e.resync {
		r.head = e.head
	}
	for r.bytes > r.max && len(r.els) > 1 {
		d := r.els[0]
		for g := range d.deliver {
			// a filtered guest that still owed this element lost it: resync
			if len(g.pend) > 0 && g.pend[0] == d.seq {
				g.pend = g.pend[1:]
				g.lost = true
			}
		}
		r.els[0] = nil
		r.els = r.els[1:]
		r.base++
		r.bytes -= 3 * int64(len(d.frame))
		r.start = d.head
	}
	subs := make([]*gconn, 0, len(r.subsA)+len(e.deliver))
	for g := range r.subsA {
		subs = append(subs, g)
	}
	for g := range e.deliver {
		subs = append(subs, g)
	}
	r.mu.Unlock()
	r.st.eventsIn.Add(int64(e.n))
	r.st.framesIn.Add(1)
	for _, g := range subs {
		g.wake()
	}
	return e.evs
}

// join registers a subscribing guest and sets its position; it returns the
// head to report in HelloOK.
func (r *ring) join(g *gconn, from string, declared, declaredDirs []uint64) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !g.sub {
		return r.head
	}
	r.subs[g] = struct{}{}
	if g.filtered() {
		r.subsF[g] = struct{}{}
	} else {
		r.subsA[g] = struct{}{}
	}
	if g.filtered() {
		r.registerInterest(g, declared, declaredDirs)
		defer func() {
			if g.catchup != "" {
				// a filtered guest resumes from the ring or resyncs (its
				// set is kept: a superset of what it re-caches)
				g.catchup, g.after = "", ""
				g.seq = r.base + uint64(len(r.els))
				g.resyncNow = true
			}
			r.mapFrom(g, g.seq)
			g.posHead = from
			if g.posHead == "" || g.resyncNow {
				g.posHead = r.head
			}
		}()
	}
	end := r.base + uint64(len(r.els))
	switch {
	case from == "" || from >= r.head:
		g.seq, g.after = end, from
	case from >= r.start:
		i := sort.Search(len(r.els), func(i int) bool { return r.els[i].head > from })
		g.seq, g.after = r.base+uint64(i), from
	default:
		// older than the ring: read the gap from metad's log first
		g.catchup, g.after = from, from
	}
	if !g.filtered() {
		g.resume = from
	}
	return r.head
}

func (r *ring) leave(g *gconn) {
	r.mu.Lock()
	delete(r.subs, g)
	delete(r.subsA, g)
	delete(r.subsF, g)
	g.pend = nil
	r.mu.Unlock()
	r.dropInterest(g)
}

// send writes the guest's next elements (up to budget bytes) to bw.
func (r *ring) send(g *gconn, bw *bufio.Writer, budget int) (int, bool, error) {
	if g.filtered() {
		return r.sendFiltered(g, bw, budget)
	}
	st := &g.s.st
	sent := 0
	for {
		r.mu.Lock()
		end := r.base + uint64(len(r.els))
		if pos := cmp.Or(g.resume, g.after); g.seq < r.base && pos != "" && !g.resyncNow {
			// the ring moved past a guest that has sent nothing from it
			// since it joined or caught up, or is still sending the backlog
			// it resumed into (a catch-up hands off at the ring's oldest
			// element, the next one an append trims; a short ring, a
			// loaded host): it is not slow and its position is exact, so
			// it catches up from metad's log again instead of resyncing
			g.catchup = pos
			r.mu.Unlock()
			return sent, true, nil
		}
		if g.resyncNow || g.seq < r.base || (g.seq < end && !g.catchOnly && r.cum-r.els[g.seq-r.base].cum > g.s.cfg.GuestLag) {
			g.resyncNow = false
			// fell behind: resync (drop caches, revalidate), continue at the end
			h := r.head
			g.seq, g.after, g.resume = end, "", ""
			g.posHead = h
			r.mu.Unlock()
			st.resyncsOut.Add(1)
			if err := wire.WriteFrame(bw, wire2.FResync, wire2.Resync{Head: h}); err != nil {
				return sent, false, err
			}
			continue
		}
		if g.seq >= end {
			g.resume = "" // at the live end: from here on, falling off the ring is slow
			g.lag.Store(0)
			r.mu.Unlock()
			return sent, false, g.beat(bw)
		}
		e := r.els[g.seq-r.base]
		g.lag.Store(r.cum - e.cum)
		var mine []int32
		if g.filtered() && !e.resync {
			mine = r.takeElement(g, e, g.seq)
		}
		r.mu.Unlock()
		g.seq++
		fr := e.frame
		if g.filtered() && !e.resync {
			g.posHead = e.head
			var evs []wire2.Event
			for _, i := range mine {
				if g.after == "" || e.evs[i].Stamp > g.after {
					evs = append(evs, e.evs[i])
				}
			}
			g.after = ""
			st.eventsFiltered.Add(int64(e.n - len(evs)))
			if len(evs) == 0 {
				g.beatPending = true
				continue
			}
			if len(evs) == e.n {
				fr = e.frame
			} else {
				fr = encFrame(wire2.FEvents, wire2.Events{Events: evs, Head: e.head})
			}
			g.nc.SetWriteDeadline(time.Now().Add(guestWriteTimeout))
			if _, err := bw.Write(fr); err != nil {
				return sent, false, err
			}
			g.beatPending, g.lastBeat = false, time.Now()
			st.framesOut.Add(1)
			st.eventsOut.Add(int64(len(evs)))
			st.fanUs.add(time.Since(e.at))
			sent += len(fr)
			if sent >= budget {
				return sent, true, nil
			}
			continue
		}
		if g.resume != "" {
			g.resume = e.head
		}
		switch {
		case e.resync:
			g.after, g.resume = "", ""
			g.posHead = e.head
		case g.after != "" && e.last <= g.after:
			continue
		case g.after != "" && e.first <= g.after:
			fr = filterFrame(fr, g.after)
			g.after = ""
		default:
			g.after = ""
		}
		g.nc.SetWriteDeadline(time.Now().Add(guestWriteTimeout))
		if _, err := bw.Write(fr); err != nil {
			return sent, false, err
		}
		st.framesOut.Add(1)
		st.eventsOut.Add(int64(e.n))
		st.fanUs.add(time.Since(e.at))
		sent += len(fr)
		if sent >= budget {
			return sent, true, nil
		}
	}
}

// filterFrame re-encodes an FEvents frame keeping only events after stamp.
func filterFrame(fr []byte, after string) []byte {
	_, js, _, err := wire.ReadFrame(bytesReader(fr))
	if err != nil {
		return fr
	}
	var es wire2.Events
	json.Unmarshal(js, &es)
	k := sort.Search(len(es.Events), func(i int) bool { return es.Events[i].Stamp > after })
	es.Events = es.Events[k:]
	return encFrame(wire2.FEvents, es)
}

func (r *ring) stats() (elems int, bytes int64, subs int, head string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.els), r.bytes, len(r.subs), r.head
}

// runCatchup serves a guest whose resume stamp is older than the ring: it
// reads the gap from metad's log over a short-lived plain connection, then
// continues from the ring. Any failure falls back to FResync.
func (g *gconn) runCatchup(bw *bufio.Writer) error {
	from := g.catchup
	g.catchup = ""
	st := &g.s.st
	st.catchups.Add(1)
	if g.catchupFrom(bw, from) {
		return nil
	}
	st.catchupFails.Add(1)
	r := g.v.ring
	r.mu.Lock()
	g.seq, g.after, g.resume = r.base+uint64(len(r.els)), "", ""
	h := r.head
	r.mu.Unlock()
	st.resyncsOut.Add(1)
	return wire.WriteFrame(bw, wire2.FResync, wire2.Resync{Head: h})
}

func (g *gconn) catchupFrom(bw *bufio.Writer, from string) bool {
	r := g.v.ring
	addrs := wire.Addrs(g.s.cfg.Metad)
	var nc net.Conn
	for i := 0; i < len(addrs) && nc == nil; i++ {
		nc, _ = wire.DialTuned(addrs[(g.ss.up.ai+i)%len(addrs)], 3*time.Second)
	}
	if nc == nil {
		return false
	}
	defer nc.Close()
	h := wire2.Hello{Volume: g.v.name, ClientID: g.s.cfg.ID + "/catchup", Epoch: g.s.epoch, Subscribe: true, FromStamp: from, Catchup: true}
	if f := g.s.cfg.Cred; f != nil {
		h.Cred = f(g.v.name)
	}
	if wire.WriteFrame(nc, wire2.FHello, h) != nil {
		return false
	}
	br := bufio.NewReaderSize(nc, 256<<10)
	deadline := time.Now().Add(30 * time.Second)
	nc.SetReadDeadline(deadline)
	if typ, _, _, err := wire.ReadFrame(br); err != nil || typ != wire2.FHelloOK {
		return false
	}
	pos := from
	for {
		r.mu.Lock()
		if pos >= r.start {
			i := sort.Search(len(r.els), func(i int) bool { return r.els[i].head > pos })
			g.seq, g.after, g.resume = r.base+uint64(i), pos, pos
			r.mu.Unlock()
			return true
		}
		r.mu.Unlock()
		typ, js, pl, err := wire.ReadFrame(br)
		if err != nil || time.Now().After(deadline) {
			return false
		}
		switch typ {
		case wire2.FEvents:
			var es wire2.Events
			if json.Unmarshal(js, &es) != nil {
				return false
			}
			if n := len(es.Events); n > 0 && es.Events[n-1].Stamp > pos {
				pos = es.Events[n-1].Stamp
			}
			if es.Head > pos {
				pos = es.Head
			}
			g.nc.SetWriteDeadline(time.Now().Add(guestWriteTimeout))
			if _, err := bw.Write(rawFrame(wire2.FEvents, js, pl)); err != nil {
				return false
			}
			g.s.st.eventsOut.Add(int64(len(es.Events)))
		case wire2.FResync:
			return false
		}
		g.mu.Lock()
		out := g.out
		g.out = nil
		g.mu.Unlock()
		for _, it := range out {
			g.relay(bw, it)
		}
		if bw.Flush() != nil {
			return false
		}
	}
}

type byteReader struct {
	b []byte
	i int
}

func (r *byteReader) Read(p []byte) (int, error) {
	if r.i >= len(r.b) {
		return 0, io.EOF
	}
	n := copy(p, r.b[r.i:])
	r.i += n
	return n, nil
}

func bytesReader(b []byte) io.Reader { return &byteReader{b: b} }

// beat sends a head-only frame when the guest's position moved past dropped
// events and nothing carried it for Heartbeat; otherwise it arranges a wake.
func (g *gconn) beat(bw *bufio.Writer) error {
	if g.beatFire.Swap(false) {
		g.beatTimer = false
	}
	if !g.beatPending {
		return nil
	}
	hb := g.s.cfg.Heartbeat
	if d := time.Since(g.lastBeat); d < hb {
		if !g.beatTimer {
			g.beatTimer = true
			time.AfterFunc(hb-d, func() { g.beatFire.Store(true); g.wake() })
		}
		return nil
	}
	g.beatPending, g.beatTimer, g.lastBeat = false, false, time.Now()
	g.s.st.heartbeats.Add(1)
	g.nc.SetWriteDeadline(time.Now().Add(guestWriteTimeout))
	_, err := bw.Write(encFrame(wire2.FEvents, wire2.Events{Head: g.posHead}))
	return err
}

// sendFiltered: a filtered guest visits only the elements it is owed
// (g.pend); everything in between is skipped without being looked at, and
// its position jumps over it.
func (r *ring) sendFiltered(g *gconn, bw *bufio.Writer, budget int) (int, bool, error) {
	st := &g.s.st
	sent := 0
	for {
		r.mu.Lock()
		if !g.filtered() { // overflowed to the full stream meanwhile
			r.mu.Unlock()
			return sent, true, nil
		}
		end := r.base + uint64(len(r.els))
		if g.lost || g.resyncNow {
			g.lost, g.resyncNow = false, false
			h := r.head
			g.seq, g.after, g.pend = end, "", nil
			g.posHead = h
			r.mu.Unlock()
			st.resyncsOut.Add(1)
			if err := wire.WriteFrame(bw, wire2.FResync, wire2.Resync{Head: h}); err != nil {
				return sent, false, err
			}
			continue
		}
		for len(g.pend) > 0 && g.pend[0] < g.seq {
			g.pend = g.pend[1:]
		}
		if len(g.pend) == 0 {
			if g.seq < end {
				g.seq = end
				g.after = ""
			}
			if r.head > g.posHead {
				g.posHead = r.head
				g.beatPending = true
			}
			g.lag.Store(0)
			r.mu.Unlock()
			return sent, false, g.beat(bw)
		}
		sq := g.pend[0]
		g.pend = g.pend[1:]
		if sq >= end || sq < r.base {
			r.mu.Unlock()
			continue
		}
		if sq > g.seq && sq-1 >= r.base {
			if h := r.els[sq-1-r.base].head; h > g.posHead {
				g.posHead = h
				g.beatPending = true
			}
		}
		g.seq = sq
		e := r.els[sq-r.base]
		g.lag.Store(r.cum - e.cum)
		var mine []int32
		if !e.resync {
			mine = r.takeElement(g, e, sq)
		}
		g.seq = sq + 1
		r.mu.Unlock()
		if e.resync {
			g.after = ""
			g.posHead = e.head
			st.resyncsOut.Add(1)
			if _, err := bw.Write(e.frame); err != nil {
				return sent, false, err
			}
			continue
		}
		g.posHead = e.head
		var evs []wire2.Event
		for _, i := range mine {
			if g.after == "" || e.evs[i].Stamp > g.after {
				evs = append(evs, e.evs[i])
			}
		}
		g.after = ""
		if len(evs) == 0 {
			g.beatPending = true
			continue
		}
		fr := e.frame
		if len(evs) != e.n {
			fr = encFrame(wire2.FEvents, wire2.Events{Events: evs, Head: e.head})
		}
		g.nc.SetWriteDeadline(time.Now().Add(guestWriteTimeout))
		if _, err := bw.Write(fr); err != nil {
			return sent, false, err
		}
		g.beatPending, g.lastBeat = false, time.Now()
		st.framesOut.Add(1)
		st.eventsOut.Add(int64(len(evs)))
		st.fanUs.add(time.Since(e.at))
		sent += len(fr)
		if sent >= budget {
			return sent, true, nil
		}
	}
}
