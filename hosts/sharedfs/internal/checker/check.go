package checker

import (
	"fmt"
	"sort"
	"strings"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Op is one history record (JSON lines).
type Op struct {
	Client string       `json:"c"`
	Epoch  string       `json:"ep"`
	ID     uint64       `json:"id"`
	Req    wire2.ReqL   `json:"req"`
	Data   []byte       `json:"data,omitempty"` // inline payload (Req.Data is not in JSON)
	NData  [][]byte     `json:"ndata,omitempty"`
	Inv    int64        `json:"inv"`
	Cmp    int64        `json:"cmp"` // 0 = no completion (unknown)
	Resp   *wire2.RespL `json:"resp,omitempty"`
	RData  []byte       `json:"rdata,omitempty"`
	Names  []string     `json:"names,omitempty"` // readdir result
	Lock   bool         `json:"lock,omitempty"`
}

// Ev is one stream event as a subscriber saw it.
type Ev struct {
	Stamp string `json:"st"`
	Kind  string `json:"k"`
	By    string `json:"by"`
	Ep    string `json:"ep"`
	Ino   uint64 `json:"ino"`
	Name  string `json:"n"`
}

type Sub struct {
	Name   string `json:"name"`
	Start  string `json:"start"`
	Events []Ev   `json:"events"`
	Resync int    `json:"resync"`
}

type Report struct {
	Ops, Committed, Windowed, Unknown, Resolved, Batches, BatchOps int
	ReadsChecked, FailedChecked, LockIntervals                     int
	Shed                                                           int // admission-shed EBUSY (nothing done)
	Anomalies                                                      []string
	Kinds                                                          map[string]int
	Errnos                                                         map[int]int
}

func (r *Report) bad(f string, a ...any) {
	if len(r.Anomalies) < 200 {
		r.Anomalies = append(r.Anomalies, fmt.Sprintf(f, a...))
	} else if len(r.Anomalies) == 200 {
		r.Anomalies = append(r.Anomalies, "… (more anomalies suppressed)")
	}
}

func isNS(op string) bool {
	switch op {
	case wire2.OCreate, wire2.OMkdir, wire2.OSymlink, wire2.OLink, wire2.OUnlink, wire2.ORmdir, wire2.ORename,
		wire2.OPublish, wire2.OLookup, wire2.OGetattr, wire2.OReaddir, wire2.OBatch, wire2.OAppend:
		return true
	}
	return false
}

func (o *Op) req() *wire2.Req {
	r := o.Req.Req
	r.Data = o.Data
	return &r
}

func (o *Op) nested() []wire2.Req {
	out := make([]wire2.Req, len(o.Req.Ops))
	for i := range o.Req.Ops {
		out[i] = o.Req.Ops[i]
		if i < len(o.NData) {
			out[i].Data = o.NData[i]
		}
	}
	return out
}

func (o *Op) resp() *wire2.Resp {
	r := o.Resp.Resp
	r.Data = o.RData
	return &r
}

// Check verifies a history.
//   - committed mutations (Stamp set) are replayed in stamp order; each must
//     get exactly the model's response at that point, and its stamp must
//     respect real time (after every op that completed before it started,
//     before every op that started after it completed);
//   - every other op (reads, failures, no-op successes) must match the model
//     at some cut inside its window;
//   - ops without a completion are resolved from the stream (committed iff a
//     subscriber saw events of that client epoch that no acked op explains);
//   - final tree == model; streams have no gaps/dups; exclusive locks never
//     overlapped.
func Check(ops []*Op, subs []Sub, final map[string]string) *Report {
	rep := &Report{Kinds: map[string]int{}, Errnos: map[int]int{}}
	type cop struct {
		o     *Op
		stamp string
		seq   int // place among the ops of a hot-file group sharing stamp
	}
	var committed []cop
	var windowed []*Op
	acked := map[string]bool{}
	unknownBy := map[string][]*Op{}
	shedBy := map[string][]*Op{}
	for _, o := range ops {
		rep.Ops++
		rep.Kinds[o.Req.Op]++
		if o.Lock {
			continue
		}
		if !isNS(o.Req.Op) {
			continue
		}
		if o.Resp == nil {
			rep.Unknown++
			unknownBy[o.Client+"|"+o.Epoch] = append(unknownBy[o.Client+"|"+o.Epoch], o)
			continue
		}
		rep.Errnos[o.Resp.Errno]++
		if o.Resp.Errno == 0 && o.Resp.Stamp != "" {
			committed = append(committed, cop{o, o.Resp.Stamp, o.Resp.Seq})
			acked[o.Resp.Stamp+"|"+o.Client+"|"+o.Epoch] = true
			continue
		}
		if o.Resp.Errno == wire2.EBUSY && strings.Contains(o.Resp.Detail, "shed") {
			// metad's admission control shed it before running it: nothing
			// was done, so it has no linearization point to find. That is
			// asserted, not assumed: an event of this client epoch that no
			// acked op explains and that matches it is reported below, and
			// any other effect differs from the model (final state, later
			// responses).
			rep.Shed++
			shedBy[o.Client+"|"+o.Epoch] = append(shedBy[o.Client+"|"+o.Epoch], o)
			continue
		}
		if o.Req.Op == wire2.OBatch {
			if o.Resp.Errno != wire2.ESTALE && o.Resp.Errno != wire2.EBUSY && o.Resp.Errno != 0 {
				rep.bad("batch by %s failed with errno %d: %s", o.Client, o.Resp.Errno, o.Resp.Detail)
			}
			continue
		}
		windowed = append(windowed, o)
	}
	// resolve unknown outcomes from the streams
	for _, s := range subs {
		idx, last := 0, ""
		for _, e := range s.Events {
			// the event's place in its txn: a hot-file group's ops share
			// a stamp and their events are in commit order (Resp.Seq)
			if e.Stamp != last {
				idx, last = 0, e.Stamp
			} else {
				idx++
			}
			// acked per (stamp, client epoch): batches of different
			// clients committed in one group share a versionstamp
			key := e.By + "|" + e.Ep
			if acked[e.Stamp+"|"+key] {
				continue
			}
			if o := shedMatch(shedBy[key], e); o != nil {
				rep.bad("op shed by admission control (EBUSY, nothing done) took effect: %s %s %+v, event %s %s at stamp %s",
					o.Client, o.Req.Op, brief(o.req()), e.Kind, e.Name, e.Stamp)
				acked[e.Stamp+"|"+key] = true // reported; not an unknown op's commit
				continue
			}
			us := unknownBy[key]
			if len(us) == 0 {
				continue
			}
			o := us[len(us)-1] // an abandoned client's last op
			unknownBy[key] = us[:len(us)-1]
			committed = append(committed, cop{o, e.Stamp, idx})
			acked[e.Stamp+"|"+key] = true
			rep.Resolved++
			if o.Req.Op != wire2.OBatch && e.Ino != 0 && o.Req.NewIno == 0 {
				o.Req.NewIno = e.Ino
			}
		}
	}
	sort.SliceStable(committed, func(i, j int) bool {
		if committed[i].stamp != committed[j].stamp {
			return committed[i].stamp < committed[j].stamp
		}
		return committed[i].seq < committed[j].seq
	})
	rep.Committed = len(committed)
	M := len(committed)
	const inf = int64(1) << 62
	cmpOf := func(o *Op) int64 {
		if o.Cmp == 0 {
			return inf
		}
		return o.Cmp
	}
	// lo(t) = max pos among committed with cmp < t; hi(t) = min pos among committed with inv > t, minus 1
	type tp struct {
		t   int64
		pos int
	}
	byCmp := make([]tp, M)
	byInv := make([]tp, M)
	for i, c := range committed {
		byCmp[i] = tp{cmpOf(c.o), i + 1}
		byInv[i] = tp{c.o.Inv, i + 1}
	}
	sort.Slice(byCmp, func(i, j int) bool { return byCmp[i].t < byCmp[j].t })
	sort.Slice(byInv, func(i, j int) bool { return byInv[i].t < byInv[j].t })
	prefMax := make([]int, M+1)
	for i := 0; i < M; i++ {
		prefMax[i+1] = max(prefMax[i], byCmp[i].pos)
	}
	sufMin := make([]int, M+1)
	sufMin[M] = M + 1
	for i := M - 1; i >= 0; i-- {
		sufMin[i] = min(sufMin[i+1], byInv[i].pos)
	}
	lo := func(t int64) int { // committed that completed strictly before t
		i := sort.Search(M, func(i int) bool { return byCmp[i].t >= t })
		return prefMax[i]
	}
	hi := func(t int64) int { // last cut before any committed op that started after t
		i := sort.Search(M, func(i int) bool { return byInv[i].t > t })
		return sufMin[i] - 1
	}
	for p, c := range committed {
		pos := p + 1
		if l := lo(c.o.Inv); l >= pos {
			rep.bad("real-time order: %s %s (stamp %s, pos %d) committed before op at pos %d that completed before it started", c.o.Client, c.o.Req.Op, c.stamp, pos, l)
		}
		if c.o.Cmp != 0 {
			if h := hi(c.o.Cmp); h < pos {
				rep.bad("real-time order: %s %s (stamp %s, pos %d) committed after op at pos %d that started after it completed", c.o.Client, c.o.Req.Op, c.stamp, pos, h+1)
			}
		}
	}
	type win struct {
		o      *Op
		lo, hi int
		ok     bool
		why    string
	}
	ws := make([]*win, 0, len(windowed))
	for _, o := range windowed {
		w := &win{o: o, lo: lo(o.Inv), hi: hi(cmpOf(o))}
		if w.hi > M {
			w.hi = M
		}
		if w.hi < w.lo { // can only happen if real time itself is inconsistent; widen
			w.hi = w.lo
		}
		ws = append(ws, w)
	}
	rep.Windowed = len(ws)
	sort.Slice(ws, func(i, j int) bool { return ws[i].lo < ws[j].lo })
	m := NewModel()
	next := 0
	var active []*win
	evalWin := func(c int) {
		for next < len(ws) && ws[next].lo <= c {
			active = append(active, ws[next])
			next++
		}
		keep := active[:0]
		for _, w := range active {
			if !w.ok && c >= w.lo {
				r := w.o.req()
				e, _ := m.Eval(r, 0)
				if why := Match(r, e, w.o.resp(), w.o.Names); why == "" {
					w.ok = true
				} else if w.why == "" {
					w.why = why
				}
			}
			if !w.ok && c >= w.hi {
				rep.bad("no linearization point: %s %s %+v → errno %d: %s (window cuts %d..%d)", w.o.Client, w.o.Req.Op, brief(w.o.req()), w.o.Resp.Errno, w.why, w.lo, w.hi)
				continue
			}
			if w.ok {
				if w.o.Req.Op == wire2.OLookup || w.o.Req.Op == wire2.OGetattr || w.o.Req.Op == wire2.OReaddir {
					rep.ReadsChecked++
				} else {
					rep.FailedChecked++
				}
				continue
			}
			keep = append(keep, w)
		}
		active = keep
	}
	evalWin(0)
	for p, c := range committed {
		o := c.o
		if o.Req.Op == wire2.OBatch {
			rep.Batches++
			nested := o.nested()
			for i := range nested {
				rep.BatchOps++
				r := &nested[i]
				ni := r.NewIno
				e, apply := m.Eval(r, ni)
				if e.Errno != 0 {
					rep.bad("batch by %s (stamp %s) op %d %s %+v committed but model says errno %d", o.Client, c.stamp, i, r.Op, brief(r), e.Errno)
					continue
				}
				if o.Resp != nil && i < len(o.Resp.Results) {
					if why := Match(r, e, &o.Resp.Results[i], nil); why != "" {
						rep.bad("batch by %s (stamp %s) op %d %s: %s", o.Client, c.stamp, i, r.Op, why)
					}
				}
				if apply != nil {
					apply()
				}
			}
		} else {
			r := o.req()
			ni := r.NewIno
			if o.Resp != nil && o.Resp.Inode != nil && (r.Op == wire2.OCreate || r.Op == wire2.OMkdir || r.Op == wire2.OSymlink) {
				ni = o.Resp.Inode.Ino
			}
			e, apply := m.Eval(r, ni)
			if o.Resp != nil {
				if why := Match(r, e, o.resp(), nil); why != "" {
					rep.bad("committed %s %s %+v (stamp %s, pos %d): %s", o.Client, r.Op, brief(r), c.stamp, p+1, why)
				}
			} else if e.Errno != 0 {
				rep.bad("unacked %s %s committed (stamp %s) but model says errno %d", o.Client, r.Op, c.stamp, e.Errno)
			}
			if apply != nil {
				apply()
			}
		}
		evalWin(p + 1)
	}
	for _, w := range active {
		if !w.ok {
			rep.bad("no linearization point (end): %s %s %+v → errno %d: %s", w.o.Client, w.o.Req.Op, brief(w.o.req()), w.o.Resp.Errno, w.why)
		}
	}
	// final state
	if final != nil {
		mt := m.Tree()
		var diffs []string
		for p, d := range mt {
			if final[p] != d {
				diffs = append(diffs, fmt.Sprintf("%s: metad %q model %q", p, final[p], d))
			}
		}
		for p, d := range final {
			if _, ok := mt[p]; !ok {
				diffs = append(diffs, fmt.Sprintf("%s: metad %q, not in model", p, d))
			}
		}
		sort.Strings(diffs)
		for i, d := range diffs {
			if i >= 30 {
				rep.bad("final state: %d more differences", len(diffs)-30)
				break
			}
			rep.bad("final state: %s", d)
		}
	}
	// streams
	want := map[string]int{}
	var stamps []string
	for _, c := range committed {
		n := 1
		if c.o.Req.Op == wire2.OBatch {
			n = len(c.o.Req.Ops)
		}
		// batches of one group commit share a versionstamp
		if want[c.stamp] == 0 {
			stamps = append(stamps, c.stamp)
		}
		want[c.stamp] += n
	}
	for _, s := range subs {
		if s.Resync > 0 {
			rep.bad("subscriber %s got %d resyncs", s.Name, s.Resync)
		}
		got := map[string]int{}
		last := ""
		for _, e := range s.Events {
			if e.Stamp < last {
				rep.bad("subscriber %s: stamp %s after %s (out of order)", s.Name, e.Stamp, last)
			}
			if e.Stamp != last && got[e.Stamp] > 0 {
				rep.bad("subscriber %s: stamp %s delivered twice", s.Name, e.Stamp)
			}
			last = e.Stamp
			got[e.Stamp]++
		}
		missing, extra := 0, 0
		for _, st := range stamps {
			if st > s.Start && got[st] != want[st] {
				if got[st] == 0 {
					missing++
				} else if missing+extra < 5 {
					rep.bad("subscriber %s: stamp %s has %d events, want %d", s.Name, st, got[st], want[st])
				}
			}
		}
		for st := range got {
			if _, ok := want[st]; !ok && st > s.Start {
				extra++
			}
		}
		if missing > 0 {
			rep.bad("subscriber %s: %d committed txns missing from its stream", s.Name, missing)
		}
		if extra > 0 {
			rep.bad("subscriber %s: %d stream txns not explained by any recorded op", s.Name, extra)
		}
	}
	checkLocks(ops, rep)
	return rep
}

// shedMatch: a shed op of the event's client epoch that the event could
// be the effect of (same kind and name).
func shedMatch(shed []*Op, e Ev) *Op {
	for _, o := range shed {
		r := &o.Req.Req
		if e.Kind == r.Op && (e.Name == r.Name || (r.Op == wire2.ORename && e.Name == r.Name2)) {
			return o
		}
	}
	return nil
}

func brief(r *wire2.Req) string {
	var b strings.Builder
	fmt.Fprintf(&b, "{p=%d n=%s", r.Parent, r.Name)
	if r.Op == wire2.ORename {
		fmt.Fprintf(&b, " p2=%d n2=%s f=%d", r.Parent2, r.Name2, r.Flags)
	}
	if r.Ino != 0 {
		fmt.Fprintf(&b, " ino=%d", r.Ino)
	}
	if r.BaseVer != 0 {
		fmt.Fprintf(&b, " bv=%d", r.BaseVer)
	}
	b.WriteString("}")
	return b.String()
}

// checkLocks: exclusive holds [grant completed, unlock invoked] of different
// owners on one inode must never overlap.
func checkLocks(ops []*Op, rep *Report) {
	type iv struct {
		owner      string
		start, end int64
	}
	held := map[string]map[uint64]int64{} // owner → ino → grant time
	byIno := map[uint64][]iv{}
	for _, o := range ops {
		if !o.Lock || o.Resp == nil {
			continue
		}
		owner := fmt.Sprintf("%s|%s|%d", o.Client, o.Epoch, o.Req.LockOwner)
		ino := o.Req.Ino
		switch o.Req.Op {
		case wire2.OLock:
			if o.Resp.Errno == 0 && !o.Req.LockTest && o.Req.LockType == wire2.LockWrite {
				if held[owner] == nil {
					held[owner] = map[uint64]int64{}
				}
				held[owner][ino] = o.Cmp
			}
		case wire2.OUnlock:
			if t, ok := held[owner][ino]; ok {
				byIno[ino] = append(byIno[ino], iv{owner, t, o.Inv})
				delete(held[owner], ino)
			}
		}
	}
	for ino, ivs := range byIno {
		rep.LockIntervals += len(ivs)
		sort.Slice(ivs, func(i, j int) bool { return ivs[i].start < ivs[j].start })
		for i := 1; i < len(ivs); i++ {
			for j := i - 1; j >= 0 && j >= i-8; j-- {
				if ivs[j].owner != ivs[i].owner && ivs[i].start < ivs[j].end {
					rep.bad("lock ino %d: %s held [%d,%d] while %s held [%d,%d]", ino, ivs[j].owner, ivs[j].start, ivs[j].end, ivs[i].owner, ivs[i].start, ivs[i].end)
				}
			}
		}
	}
}
