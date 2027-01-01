package hostd

import (
	"bufio"
	"encoding/json"
	"sort"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Interest filtering (wire2/mux.go). A filtered guest gets only the events
// that touch an inode or directory in its interest set, plus its own events.
//
// Why this never leaves a guest with stale cache:
//   - The set is a superset of what the guest can have cached. It starts as
//     the set the guest declares in its Hello (its cache), and grows with
//     every inode a request names, every inode/dirent a response returns, and
//     every inode named by an event delivered to the guest (a create event in a
//     cached dir caches the child).
//   - An event touches a cache entry only through its Parent, Parent2, Ino,
//     Ino2 or Inode.Ino; a cached path has every ancestor cached (lookups walk
//     it), so an ancestor rename/unlink touches the set too; a hard link is an
//     inode with several parents: its own ino is in the set.
//   - The one race is a response carrying an inode the set did not have yet,
//     racing an event about it that hostd already decided to drop. Each
//     forwarded request remembers the ring position at send time; when its
//     response is relayed the new inodes are added and every event in the ring
//     since that position that touches them is delivered: either still ahead
//     of the guest (added to that element's delivery list) or, if the guest
//     already passed it, sent right before the response ("late"). The client
//     caches a read result only if no event was applied while it was in
//     flight, so the late event also keeps the possibly stale read out of its
//     cache. If the ring no longer holds the send position, a no-op event is
//     sent instead (same effect on the client).
//   - Delivery lists are computed when an element arrives (index ino ->
//     guests), and updated under the same lock whenever a set grows, so a
//     decision never uses a set older than the element it filters.
//
// Positions: a dropped element still advances the guest's position; a
// head-only FEvents frame (no events) carries it, at most every Heartbeat.

// nopKind: an event kind the client ignores (it only bumps the client's
// event generation, so an in-flight read is not cached).
const nopKind = "nop"

// Interest bits. A directory's dentries/listing (bDir) matter to events that
// name it as Parent/Parent2; any cached record (bAttr or bDir) matters to
// events that name it as Ino/Ino2/Inode (attrs, nlink, rmdir of a cached dir).
const (
	bAttr uint8 = 1
	bDir  uint8 = 2
)

type ikey struct {
	ino  uint64
	bits uint8
}

// evKeys: the keys an event touches, with the bits that make it relevant.
func evKeys(e *wire2.Event, out []ikey) []ikey {
	out = out[:0]
	if e.Parent != 0 {
		out = append(out, ikey{e.Parent, bDir})
	}
	if e.Parent2 != 0 {
		out = append(out, ikey{e.Parent2, bDir})
	}
	for _, k := range [...]uint64{e.Ino, e.Ino2} {
		if k != 0 {
			out = append(out, ikey{k, bAttr | bDir})
		}
	}
	if e.Inode != nil && e.Inode.Ino != 0 {
		out = append(out, ikey{e.Inode.Ino, bAttr | bDir})
	}
	return out
}

// evInos: what a delivered event may add to the guest's cache (a mkdir in a
// cached dir caches the new dir's empty listing too).
func evInos(e *wire2.Event, out []ikey) []ikey {
	for _, k := range [...]uint64{e.Ino, e.Ino2} {
		if k != 0 {
			out = append(out, ikey{k, bAttr})
		}
	}
	if e.Inode != nil && e.Inode.Ino != 0 {
		b := bAttr
		if e.Kind == wire2.EvMkdir {
			b |= bDir
		}
		out = append(out, ikey{e.Inode.Ino, b})
	}
	return out
}

func (g *gconn) filtered() bool { return g.sub && !g.all.Load() }

// touches: e is relevant to g (ring.mu held).
func (g *gconn) touches(e *wire2.Event, ks []ikey) bool {
	if e.By == g.cid && e.Epoch == g.ep {
		return true
	}
	for _, k := range evKeys(e, ks) {
		if g.interest[k.ino]&k.bits != 0 {
			return true
		}
	}
	return false
}

// mapEvents fills the delivery lists of a new element (ring.mu held).
func (r *ring) mapEvents(e *rel) {
	if len(e.evs) == 0 || (len(r.idx) == 0 && len(r.owners) == 0) {
		return
	}
	var ks []ikey
	for i := range e.evs {
		ev := &e.evs[i]
		add := func(g *gconn) {
			l := e.deliver[g]
			if n := len(l); n > 0 && l[n-1] == int32(i) {
				return
			}
			if e.deliver == nil {
				e.deliver = map[*gconn][]int32{}
			}
			if len(l) == 0 {
				r.owe(g, e)
			}
			e.deliver[g] = append(l, int32(i))
		}
		for g := range r.owners[sessKey(ev.By, ev.Epoch)] {
			add(g)
		}
		for _, k := range evKeys(ev, ks) {
			for _, x := range r.idx[k.ino] {
				if x.bits&k.bits != 0 {
					add(x.g)
				}
			}
		}
	}
}

// owe: g has to visit element e (ring.mu held). g.pend stays sorted.
func (r *ring) owe(g *gconn, e *rel) {
	p := g.pend
	i := sort.Search(len(p), func(i int) bool { return p[i] >= e.seq })
	if i < len(p) && p[i] == e.seq {
		return
	}
	p = append(p, 0)
	copy(p[i+1:], p[i:])
	p[i] = e.seq
	g.pend = p
}

// mergeDeliver adds event indices to g's list on element e (sorted, unique);
// an empty idx just creates the entry.
func (e *rel) mergeDeliver(g *gconn, idx []int32) {
	if e.deliver == nil {
		e.deliver = map[*gconn][]int32{}
	}
	l := append(e.deliver[g], idx...)
	sort.Slice(l, func(i, j int) bool { return l[i] < l[j] })
	out := l[:0]
	for i, x := range l {
		if i == 0 || x != l[i-1] {
			out = append(out, x)
		}
	}
	e.deliver[g] = out
}

// addInterest adds inos to g's set; elements from seq `from` on that touch a
// newly added ino get g on their delivery list; for elements before g.seq
// (already passed) the touching events are returned (to send late). late is
// only collected when collectLate. ring.mu held.
type lateEv struct {
	seq uint64
	i   int32
	ev  wire2.Event
}

func (r *ring) addInterest(g *gconn, keys []ikey, from uint64, collectLate bool) (late []lateEv, nop bool) {
	// g.interest == nil: the guest left (dropInterest) while its writer was
	// still relaying a response; nothing to track for a closed connection
	if !g.filtered() || g.interest == nil || len(keys) == 0 {
		return nil, false
	}
	var fresh map[uint64]uint8 // newly set bits
	for _, k := range keys {
		if k.ino == 0 {
			continue
		}
		old := g.interest[k.ino]
		nb := k.bits &^ old
		if nb == 0 {
			continue
		}
		g.interest[k.ino] = old | nb
		r.idxSet(k.ino, g, old|nb)
		if fresh == nil {
			fresh = map[uint64]uint8{}
		}
		fresh[k.ino] |= nb
	}
	if fresh == nil {
		return nil, false
	}
	r.st.interestAdds.Add(int64(len(fresh)))
	if max := g.s.cfg.MaxInterest; max > 0 && len(g.interest) > max {
		r.unfilter(g)
		r.st.interestOverflows.Add(1)
		return nil, true // everything from here on; nop keeps the in-flight read uncached
	}
	if from < r.base {
		nop = collectLate
		from = r.base
	}
	end := r.base + uint64(len(r.els))
	var ks []ikey
	for s := from; s < end; s++ {
		e := r.els[s-r.base]
		var idx []int32
		for i := range e.evs {
			for _, k := range evKeys(&e.evs[i], ks) {
				if fresh[k.ino]&k.bits != 0 {
					idx = append(idx, int32(i))
					break
				}
			}
		}
		if len(idx) == 0 {
			continue
		}
		if s < g.seq {
			if collectLate {
				// not yet sent to g (sent ones are on its list): send late,
				// and mark them sent
				have := map[int32]bool{}
				for _, i := range e.deliver[g] {
					have[i] = true
				}
				var nw []int32
				for _, i := range idx {
					if !have[i] {
						nw = append(nw, i)
						late = append(late, lateEv{s, i, e.evs[i]})
					}
				}
				e.mergeDeliver(g, nw)
			}
			continue
		}
		e.mergeDeliver(g, idx)
		r.owe(g, e)
	}
	return late, nop
}

// unfilter switches g to the full stream (interest set too large).
func (r *ring) unfilter(g *gconn) {
	r.unindex(g)
	g.all.Store(true)
	g.pend = nil
	if _, ok := r.subsF[g]; ok {
		delete(r.subsF, g)
		r.subsA[g] = struct{}{}
	}
}

// unindex removes g from the interest index (ring.mu held).
func (r *ring) unindex(g *gconn) {
	for k := range g.interest {
		r.idxDel(k, g)
	}
	if m := r.owners[sessKey(g.cid, g.ep)]; m != nil {
		delete(m, g)
	}
	g.interest = nil
}

// registerInterest: on join (ring.mu held).
func (r *ring) registerInterest(g *gconn, declared, declaredDirs []uint64) {
	g.interest = map[uint64]uint8{wire2.RootIno: bAttr}
	for _, k := range declared {
		if k != 0 {
			g.interest[k] |= bAttr
		}
	}
	for _, k := range declaredDirs {
		if k != 0 {
			g.interest[k] |= bDir
		}
	}
	for k, b := range g.interest {
		r.idxSet(k, g, b)
	}
	sk := sessKey(g.cid, g.ep)
	if r.owners[sk] == nil {
		r.owners[sk] = map[*gconn]struct{}{}
	}
	r.owners[sk][g] = struct{}{}
	if max := g.s.cfg.MaxInterest; max > 0 && len(g.interest) > max {
		r.unfilter(g)
	}
}

// mapFrom fills g's delivery lists on elements from seq on, against its
// whole set (join: those elements arrived before g did). ring.mu held.
func (r *ring) mapFrom(g *gconn, from uint64) {
	if !g.filtered() {
		return
	}
	if from < r.base {
		from = r.base
	}
	end := r.base + uint64(len(r.els))
	var ks []ikey
	for s := from; s < end; s++ {
		e := r.els[s-r.base]
		var idx []int32
		for i := range e.evs {
			if g.touches(&e.evs[i], ks) {
				idx = append(idx, int32(i))
			}
		}
		if len(idx) > 0 || e.resync {
			e.mergeDeliver(g, idx)
			r.owe(g, e)
		}
	}
}

func (r *ring) dropInterest(g *gconn) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if g.interest != nil {
		r.unindex(g)
	}
	if m := r.owners[sessKey(g.cid, g.ep)]; m != nil {
		delete(m, g)
		if len(m) == 0 {
			delete(r.owners, sessKey(g.cid, g.ep))
		}
	}
}

func (r *ring) uninterest(g *gconn, inos []uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !g.filtered() {
		return
	}
	for _, k := range inos {
		if k == wire2.RootIno {
			continue
		}
		delete(g.interest, k)
		r.idxDel(k, g)
	}
}

// reqKeys: what a request may put in the guest's cache: dentries of the
// dirs it names as parents (and the listing of a readdir), records of the
// inodes it names.
func reqKeys(js []byte) []ikey {
	var r wire2.ReqL
	if json.Unmarshal(js, &r) != nil {
		return nil
	}
	out := []ikey{}
	add := func(q *wire2.Req) {
		for _, k := range [...]uint64{q.Parent, q.Parent2} {
			if k != 0 {
				out = append(out, ikey{k, bDir})
			}
		}
		if q.Ino != 0 {
			b := bAttr
			if q.Op == wire2.OReaddir {
				b = bDir | bAttr
			}
			out = append(out, ikey{q.Ino, b})
		}
		if q.NewIno != 0 {
			b := bAttr
			if q.Op == wire2.OMkdir {
				b |= bDir
			}
			out = append(out, ikey{q.NewIno, b})
		}
	}
	add(&r.Req)
	for i := range r.Ops {
		add(&r.Ops[i])
	}
	if r.Lease != 0 {
		out = append(out, ikey{r.Lease, bDir | bAttr})
	}
	return out
}

// respInos: records a response returns.
func respInos(js []byte, out []ikey) []ikey {
	var r wire2.RespL
	if json.Unmarshal(js, &r) != nil {
		return out
	}
	addR := func(x *wire2.Resp) {
		if x.Inode != nil {
			// (a mkdir's new dir gets bDir from the request's NewIno or
			// from its own event)
			out = append(out, ikey{x.Inode.Ino, bAttr})
		}
		if x.Inode2 != nil {
			out = append(out, ikey{x.Inode2.Ino, bAttr})
		}
		for _, d := range x.Dirents {
			out = append(out, ikey{d.Ino, bAttr})
		}
	}
	addR(&r.Resp)
	for i := range r.Results {
		addR(&r.Results[i])
	}
	for _, in := range r.Inodes {
		out = append(out, ikey{in.Ino, bAttr})
	}
	return out
}

type outItem struct {
	fr   []byte
	keys []ikey // request keys (filtered guests)
	resp []byte // response json (filtered guests)
	from uint64 // ring position when the request was forwarded
}

// relay writes one response/recall to a filtered guest: interest first,
// late events before the response.
func (g *gconn) relay(bw *bufio.Writer, it outItem) error {
	if g.filtered() && (it.keys != nil || it.resp != nil) {
		t0 := time.Now()
		inos := respInos(it.resp, it.keys)
		r := g.v.ring
		r.mu.Lock()
		got, nop := r.addInterest(g, inos, it.from, true)
		var lates []lateEv
		// late events may cache more (a late mkdir caches an empty listing):
		// their records join the set as of the event, which may pull in
		// still later events: repeat until nothing new
		for len(got) > 0 {
			lates = append(lates, got...)
			var more []ikey
			from := got[0].seq
			for i := range got {
				more = evInos(&got[i].ev, more)
				if got[i].seq < from {
					from = got[i].seq
				}
			}
			got, _ = r.addInterest(g, more, from, true)
		}
		r.mu.Unlock()
		sort.Slice(lates, func(a, b int) bool {
			if lates[a].seq != lates[b].seq {
				return lates[a].seq < lates[b].seq
			}
			return lates[a].i < lates[b].i
		})
		var late []wire2.Event
		for _, l := range lates {
			late = append(late, l.ev)
		}
		g.s.st.relayUs.add(time.Since(t0))
		if len(late) > 0 || nop {
			if nop {
				late = append(late, wire2.Event{Stamp: g.posHead, Kind: nopKind})
				g.s.st.lateNops.Add(1)
			}
			g.s.st.lateEvents.Add(int64(len(late)))
			if _, err := bw.Write(encFrame(wire2.FEvents, wire2.Events{Events: late, Head: g.posHead})); err != nil {
				return err
			}
		}
	}
	_, err := bw.Write(it.fr)
	return err
}

// takeElement decides which events of element e (at seq s, the guest's next)
// go to g: its delivery list, closed over the element itself (an event
// delivered here may cache a record that a later event of the same element
// changes, e.g. a create and a setattr in one frame). The records the
// delivered events cache join the set, and later elements are mapped for
// them. Returns the sorted indices. ring.mu held.
func (r *ring) takeElement(g *gconn, e *rel, s uint64) []int32 {
	sel := map[int32]bool{}
	for _, i := range e.deliver[g] {
		sel[i] = true
	}
	local := map[uint64]uint8{}
	var keys []ikey
	var ks []ikey
	done := map[int32]bool{}
	for {
		for i := range sel {
			if done[i] {
				continue
			}
			done[i] = true
			for _, k := range evInos(&e.evs[i], nil) {
				local[k.ino] |= k.bits
				keys = append(keys, k)
			}
		}
		grew := false
		if len(local) > 0 {
			for j := range e.evs {
				if sel[int32(j)] {
					continue
				}
				for _, k := range evKeys(&e.evs[j], ks) {
					if local[k.ino]&k.bits != 0 {
						sel[int32(j)], grew = true, true
						break
					}
				}
			}
		}
		if !grew {
			break
		}
	}
	out := make([]int32, 0, len(sel))
	for i := range sel {
		out = append(out, i)
	}
	sort.Slice(out, func(a, b int) bool { return out[a] < out[b] })
	if len(out) > 0 {
		if e.deliver == nil {
			e.deliver = map[*gconn][]int32{}
		}
		e.deliver[g] = out
	}
	r.addInterest(g, keys, s+1, false)
	return out
}

// idxEnt: one guest interested in an inode. Most inodes have one or a few
// guests, so the index holds a short slice per inode, not a map.
type idxEnt struct {
	g    *gconn
	bits uint8
}

func (r *ring) idxSet(ino uint64, g *gconn, bits uint8) {
	l := r.idx[ino]
	for i := range l {
		if l[i].g == g {
			l[i].bits = bits
			return
		}
	}
	r.idx[ino] = append(l, idxEnt{g, bits})
}

func (r *ring) idxDel(ino uint64, g *gconn) {
	l := r.idx[ino]
	for i := range l {
		if l[i].g == g {
			l[i] = l[len(l)-1]
			l = l[:len(l)-1]
			break
		}
	}
	if len(l) == 0 {
		delete(r.idx, ino)
	} else {
		r.idx[ino] = l
	}
}
