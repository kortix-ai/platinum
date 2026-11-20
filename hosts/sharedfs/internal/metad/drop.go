package metad

// Dropping a volume: what deleting a shared volume does to its metadata.
//
// DropVolume removes a volume's rows so that nothing names its chunks any
// more: once they are gone the chunks only it named are outside every
// volume's reach and the chunk collector frees them, while a chunk another
// volume also names (dedupe) is still reached through that volume. There is
// no second deleter of chunks here.
//
// Steps, each idempotent (a drop that stops anywhere is finished by running
// it again, on any metad of the store):
//
//  1. Mark: one transaction writes the drop marker (prefix-drop, vol) and a
//     feed row (prefix-dropq, ns, vol). From then on a hello for the volume
//     is refused with CodeVolumeDeleted (volumeOpt), a create of that name
//     never registers it again (volKeysTx), and a fork of it is refused.
//  2. Fence: every metad polls the feed (dropPoll) and closes its sessions
//     of the volume with CodeVolumeDeleted; the drop waits dropFence after
//     the mark before it deletes anything, so no session of the volume is
//     still writing when its rows go.
//  3. Forks: a fork child reads this volume's rows as of its fork stamp (its
//     "child" pin). While any child exists the volume is retired, not
//     dropped: its snapshots and log go, and of its history only what the
//     children's stamps read is kept (prune); state "retired". When the
//     last child is dropped, the child's drop finishes this one (cascade).
//  4. Rows: every key under the volume's prefix is deleted in transactions
//     of at most dropBatch keys, never in one transaction, so a volume of
//     millions of rows is dropped in bounded steps.
//  5. Finish: one transaction removes the registry row (prefix-vid, vol),
//     the trash and quota rows, the volume's pin in its parent, and marks
//     the drop "dropped". The marker stays: the volume's name is never
//     registered again.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// errVolumeDropped: the volume was deleted (a hello, a fork, a create).
var errVolumeDropped = errors.New("volume deleted")

// dropFenceNs: how long after its mark a drop waits before deleting:
// longer than dropPollNs plus the longest an op's transaction runs, so every
// metad has closed its sessions of the volume and their last writes have
// landed. dropPollNs: how often a metad reads the drop feed. Atomic: a test
// shortens them while servers of earlier tests still poll.
var dropFenceNs, dropPollNs atomic.Int64

func init() {
	dropFenceNs.Store(int64(5 * time.Second))
	dropPollNs.Store(int64(time.Second))
}

func dropFence() time.Duration { return time.Duration(dropFenceNs.Load()) }
func dropPoll() time.Duration  { return time.Duration(dropPollNs.Load()) }

var (
	// dropBatch: keys deleted per transaction.
	dropBatch = 2000
	// dropFeedKeep: how long a feed row stays (well past every fence).
	dropFeedKeep = 10 * time.Minute
)

// SetDropTimingForTest: tests only: the fence and the feed poll interval.
func SetDropTimingForTest(fence, poll time.Duration) {
	dropFenceNs.Store(int64(fence))
	dropPollNs.Store(int64(poll))
}

const (
	DropDropping = "dropping"
	DropRetired  = "retired"
	DropDropped  = "dropped"
)

type dropRec struct {
	Ns     int64  `json:"ns"`
	State  string `json:"st"`
	Parent string `json:"parent,omitempty"` // the volume this one is a fork of (its pin is there)
	Pruned bool   `json:"pruned,omitempty"`
}

func dropKey(prefix, vol string) []byte   { return pack(prefix+"-drop", vol) }
func dropFeedPrefix(prefix string) []byte { return pack(prefix + "-dropq") }
func dropFeedKey(prefix string, ns int64, vol string) []byte {
	return cat(dropFeedPrefix(prefix), pack(uint64(ns), vol))
}

func readDrop(tx Tx, prefix, vol string) (*dropRec, error) {
	b := must(tx.Get(dropKey(prefix, vol)))
	if b == nil {
		return nil, nil
	}
	var r dropRec
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, fmt.Errorf("drop marker %s: %w", vol, err)
	}
	return &r, nil
}

// volumeDropped: whether vol has a drop marker.
func volumeDropped(kv KV, prefix, vol string) (bool, error) {
	r, err := kv.Read(func(tx Tx) (any, error) { return must(tx.Get(dropKey(prefix, vol))) != nil, nil })
	if err != nil {
		return false, err
	}
	return r.(bool), nil
}

// DropResult reports one DropVolume call.
type DropResult struct {
	State    string   `json:"state"`              // dropped | retired | dropping (another call is running it)
	Children []string `json:"children,omitempty"` // retired: the forks that still read it
	Rows     int64    `json:"rows_deleted"`
	Batches  int      `json:"batches"`
	MaxBatch int      `json:"max_batch"`          // most keys one transaction deleted
	Pruned   int64    `json:"pruned,omitempty"`   // retired: history and live rows no fork reads
	Cascaded []string `json:"cascaded,omitempty"` // retired ancestors this drop finished
}

func (r *DropResult) batch(n int) {
	r.Rows += int64(n)
	r.Batches++
	if n > r.MaxBatch {
		r.MaxBatch = n
	}
}

// DropVolume drops vol (see the top of this file). local, if set, closes
// this metad's sessions of the volume at once (others do it from the feed).
func DropVolume(kv KV, prefix, vol string, local func(string)) (*DropResult, error) {
	res := &DropResult{}
	return res, dropOne(kv, prefix, vol, local, res, 0)
}

func dropOne(kv KV, prefix, vol string, local func(string), res *DropResult, depth int) error {
	if depth > maxForkDepth+1 {
		return errors.New("drop: fork chain too deep")
	}
	rec, err := markDrop(kv, prefix, vol)
	if err != nil {
		return err
	}
	if rec.State == DropDropped {
		res.State = DropDropped
		return nil
	}
	if local != nil {
		local(vol)
	}
	if w := time.Until(time.Unix(0, rec.Ns).Add(dropFence())); w > 0 {
		time.Sleep(w)
	}
	k, err := volKeys(kv, prefix, vol, false)
	if errors.Is(err, errNoVolume) {
		// never made here, or its rows went before an earlier run stopped:
		// what may be left is under the name prefix of a legacy volume
		if err := clearRange(kv, newKeys(prefix, vol).p, res); err != nil {
			return err
		}
		return finishDrop(kv, prefix, vol, rec, local, res, depth)
	} else if err != nil {
		return err
	}
	kids, pins, err := readChildren(kv, k)
	if err != nil {
		return err
	}
	if len(kids) > 0 {
		if !rec.Pruned {
			if err := pruneForForks(kv, k, pins, res); err != nil {
				return err
			}
		}
		if _, _, _, err := kv.Update(func(tx Tx) (any, error) {
			cur, err := readDrop(tx, prefix, vol)
			if err != nil || cur == nil {
				return nil, err
			}
			cur.State, cur.Pruned = DropRetired, true
			b, _ := json.Marshal(cur)
			tx.Set(dropKey(prefix, vol), b)
			return nil, nil
		}); err != nil {
			return err
		}
		res.State, res.Children = DropRetired, kids
		return nil
	}
	if err := clearRange(kv, k.p, res); err != nil {
		return err
	}
	return finishDrop(kv, prefix, vol, rec, local, res, depth)
}

// markDrop writes the marker and the feed row (once) and returns the marker.
// A volume that is a fork records its parent now, before its record goes.
func markDrop(kv KV, prefix, vol string) (*dropRec, error) {
	r, _, _, err := kv.Update(func(tx Tx) (any, error) {
		cur, err := readDrop(tx, prefix, vol)
		if err != nil || cur != nil {
			return cur, err
		}
		rec := &dropRec{Ns: time.Now().UnixNano(), State: DropDropping}
		if k, err := volKeysTx(tx, prefix, vol, false); err == nil {
			if vr, err := readVolRec(tx, k); err == nil && vr != nil {
				rec.Parent = vr.Parent
			}
		}
		b, _ := json.Marshal(rec)
		tx.Set(dropKey(prefix, vol), b)
		tx.Set(dropFeedKey(prefix, rec.Ns, vol), nil)
		return rec, nil
	})
	if err != nil {
		return nil, err
	}
	return r.(*dropRec), nil
}

// readChildren: the forks of the volume (its "child" pins) and their stamps.
func readChildren(kv KV, k *keys) ([]string, [][]byte, error) {
	type out struct {
		names []string
		pins  [][]byte
	}
	r, err := kv.Read(func(tx Tx) (any, error) {
		pre := cat(k.p, pack("child"))
		b, e := prefixRange(pre)
		var o out
		for _, p := range mustRange(tx.GetRange(b, e, 0)) {
			if n, _, err := decodeStr(p.Key[len(pre):]); err == nil {
				o.names = append(o.names, n)
				o.pins = append(o.pins, append([]byte(nil), p.Value...))
			}
		}
		return o, nil
	})
	if err != nil {
		return nil, nil, err
	}
	o := r.(out)
	return o.names, o.pins, nil
}

// clearRange deletes every key under prefix p, dropBatch keys per
// transaction, until none is left.
func clearRange(kv KV, p []byte, res *DropResult) error {
	b, e := prefixRange(p)
	for {
		r, err := kv.Read(func(tx Tx) (any, error) { return mustRange(tx.SnapGetRange(b, e, dropBatch)), nil })
		if err != nil {
			return err
		}
		kvs := r.([]KVPair)
		if len(kvs) == 0 {
			return nil
		}
		lo, hi := kvs[0].Key, cat(kvs[len(kvs)-1].Key, []byte{0x00})
		if _, _, _, err := kv.Update(func(tx Tx) (any, error) { tx.ClearRange(lo, hi); return nil, nil }); err != nil {
			return err
		}
		res.batch(len(kvs))
		// from the start again: a row a late write put below hi is found too
	}
}

// finishDrop: the registry, trash and quota rows, the pin in the parent, and
// the marker's final state, in one transaction; then the parent, when it was
// retired for this fork alone.
func finishDrop(kv KV, prefix, vol string, rec *dropRec, local func(string), res *DropResult, depth int) error {
	_, _, _, err := kv.Update(func(tx Tx) (any, error) {
		cur, err := readDrop(tx, prefix, vol)
		if err != nil {
			return nil, err
		}
		if cur == nil {
			cur = rec
		}
		tx.Clear(vidRegKey(prefix, vol))
		tx.Clear(trashPendKey(prefix, vol))
		tx.Clear(trashClaimKey(prefix, vol))
		tx.Clear(quotaKey(prefix, vol))
		if cur.Parent != "" {
			if pk, err := volKeysTx(tx, prefix, cur.Parent, false); err == nil {
				tx.Clear(pk.child(vol))
			}
		}
		cur.State = DropDropped
		b, _ := json.Marshal(cur)
		tx.Set(dropKey(prefix, vol), b)
		return nil, nil
	})
	if err != nil {
		return err
	}
	res.State = DropDropped
	if rec.Parent == "" {
		return nil
	}
	// the parent: finished here when it was deleted and this was its last fork
	pr, err := kv.Read(func(tx Tx) (any, error) { return readDrop(tx, prefix, rec.Parent) })
	if err != nil {
		return err
	}
	if p, _ := pr.(*dropRec); p == nil || p.State == DropDropped {
		return nil
	}
	sub := &DropResult{}
	if err := dropOne(kv, prefix, rec.Parent, local, sub, depth+1); err != nil {
		return fmt.Errorf("drop %s: parent %s: %w", vol, rec.Parent, err)
	}
	res.Rows += sub.Rows
	res.Batches += sub.Batches
	res.MaxBatch = max(res.MaxBatch, sub.MaxBatch)
	if sub.State == DropDropped {
		res.Cascaded = append(append(res.Cascaded, rec.Parent), sub.Cascaded...)
	}
	return nil
}

// pruneForForks keeps of a retired volume only what its forks read: per
// history-tracked key, the newest version at or before each fork stamp; the
// live row of every key that has history rows goes (a read at a point uses
// history whenever the key has any), and so do its snapshots and its log.
// A key without history rows (collapsed: its live row holds since before
// every pin) keeps its live row. Counters, records and chunk rows stay.
func pruneForForks(kv KV, k *keys, pins [][]byte, res *DropResult) error {
	pins = append([][]byte(nil), pins...)
	sort.Slice(pins, func(i, j int) bool { return bytes.Compare(pins[i], pins[j]) < 0 })
	never := bytes.Repeat([]byte{0xff}, stampLen) // nothing is newer: only the pins keep a row
	for _, kd := range []vkind{kI, kD, kPA, kX} {
		pre := cat(k.p, pack(kd.hist))
		b, e := prefixRange(pre)
		for {
			rr, err := kv.Read(func(tx Tx) (any, error) { return mustRange(tx.SnapGetRange(b, e, 5000)), nil })
			if err != nil {
				return err
			}
			kvs := rr.([]KVPair)
			done := len(kvs) < 5000
			end := len(kvs)
			if !done { // whole key groups only; the last carries into the next page
				lk := kvs[len(kvs)-1].Key
				base := lk[:len(lk)-stampLen]
				for end > 0 && bytes.HasPrefix(kvs[end-1].Key, base) && len(kvs[end-1].Key) == len(lk) {
					end--
				}
				if end == 0 {
					end = len(kvs)
				}
			}
			var del [][]byte
			for i := 0; i < end; {
				base := kvs[i].Key[:len(kvs[i].Key)-stampLen]
				j := i
				for j < end && len(kvs[j].Key) == len(kvs[i].Key) && bytes.HasPrefix(kvs[j].Key, base) {
					j++
				}
				del = append(del, gcGroup(kvs[i:j], pins, never)...)
				if lk := liveKeyOf(k, kvs[i].Key); lk != nil {
					del = append(del, lk)
				}
				i = j
			}
			if err := inParts(len(del), dropBatch, func(a, b int) error {
				_, _, _, err := kv.Update(func(tx Tx) (any, error) {
					for _, d := range del[a:b] {
						tx.Clear(d)
					}
					return nil, nil
				})
				if err == nil {
					res.batch(b - a)
				}
				return err
			}); err != nil {
				return err
			}
			res.Pruned += int64(len(del))
			if done || end == 0 {
				break
			}
			b = cat(kvs[end-1].Key, []byte{0x00})
		}
	}
	for _, tag := range []string{"snap", "snapm", "clk"} {
		if err := clearRange(kv, cat(k.p, pack(tag)), res); err != nil {
			return err
		}
	}
	for bkt := 0; bkt < logBuckets; bkt++ {
		if err := clearRange(kv, k.logPrefix(bkt), res); err != nil {
			return err
		}
	}
	return nil
}

// ---- the server side: sessions, the feed, one drop at a time per volume ----

type dropRuns struct {
	mu  sync.Mutex
	run map[string]*dropRun
}

type dropRun struct {
	done chan struct{}
	res  *DropResult
	err  error
}

// Drop runs DropVolume for vol, or joins the one this metad is running, and
// waits up to wait for it (0: no limit). Not finished by then: State
// "dropping" (the drop goes on; a later call joins or finds it done).
func (s *Server) Drop(vol string, wait time.Duration) (*DropResult, error) {
	if !validVolName(vol) {
		return nil, errors.New("bad volume name")
	}
	s.drops.mu.Lock()
	if s.drops.run == nil {
		s.drops.run = map[string]*dropRun{}
	}
	r := s.drops.run[vol]
	if r == nil {
		r = &dropRun{done: make(chan struct{})}
		s.drops.run[vol] = r
		go func() {
			r.res, r.err = DropVolume(s.kv, s.cfg.Prefix, vol, s.dropLocal)
			if r.err != nil {
				log.Printf("metad drop %s: %v", vol, r.err)
			} else {
				log.Printf("metad drop %s: %s rows=%d batches=%d pruned=%d children=%v cascaded=%v",
					vol, r.res.State, r.res.Rows, r.res.Batches, r.res.Pruned, r.res.Children, r.res.Cascaded)
			}
			s.drops.mu.Lock()
			delete(s.drops.run, vol)
			s.drops.mu.Unlock()
			close(r.done)
		}()
	}
	s.drops.mu.Unlock()
	var tc <-chan time.Time
	if wait > 0 {
		t := time.NewTimer(wait)
		defer t.Stop()
		tc = t.C
	}
	select {
	case <-r.done:
		return r.res, r.err
	case <-tc:
		return &DropResult{State: DropDropping}, nil
	}
}

// dropLocal forgets the volume on this metad and ends its sessions with
// CodeVolumeDeleted.
func (s *Server) dropLocal(vol string) { s.dropLocalSet(map[string]bool{vol: true}) }

func (s *Server) dropLocalSet(vols map[string]bool) {
	s.mu.Lock()
	for v := range vols {
		delete(s.vols, v)
	}
	s.mu.Unlock()
	s.conns.Range(func(_, x any) bool {
		if c, ok := x.(*conn); ok && vols[c.hello.Volume] {
			c.endDeleted()
		}
		return true
	})
}

// dropWatch reads the drop feed every dropPoll and ends this metad's
// sessions of every volume in it; once a minute it trims the feed.
func (s *Server) dropWatch() {
	t := time.NewTicker(dropPoll())
	defer t.Stop()
	var trimmed time.Time
	pre := dropFeedPrefix(s.cfg.Prefix)
	for {
		select {
		case <-s.quit:
			return
		case <-t.C:
		}
		b, e := prefixRange(pre)
		r, err := s.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.SnapGetRange(b, e, 0)), nil })
		if err != nil {
			continue
		}
		vols := map[string]bool{}
		for _, p := range r.([]KVPair) {
			rest := p.Key[len(pre):]
			if _, tail, err := decodeInt(rest); err == nil {
				if v, _, err := decodeStr(tail); err == nil {
					vols[v] = true
				}
			}
		}
		if len(vols) > 0 {
			s.dropLocalSet(vols)
		}
		if time.Since(trimmed) > time.Minute {
			trimmed = time.Now()
			cut := dropFeedKey(s.cfg.Prefix, time.Now().Add(-dropFeedKeep).UnixNano(), "")
			s.kv.Update(func(tx Tx) (any, error) { tx.ClearRange(b, cut); return nil, nil })
		}
	}
}

// dropHTTP: POST /vol/{vol}/drop[?wait=SECONDS] from this host only (the
// file API next to this metad proxies it for the control plane). Answers
// the DropResult: 200 once dropped or retired, 202 while still dropping
// (default wait 25 s; the drop goes on and the next call joins it).
func (s *Server) dropHTTP(mux *http.ServeMux) {
	mux.HandleFunc("POST /vol/{vol}/drop", func(w http.ResponseWriter, r *http.Request) {
		if !fromThisHost(r) {
			http.Error(w, "this host only", 403)
			return
		}
		vol := r.PathValue("vol")
		if !validVolName(vol) {
			http.Error(w, "bad volume name", 400)
			return
		}
		wait := 25 * time.Second
		if q := r.URL.Query().Get("wait"); q != "" {
			n, err := strconv.Atoi(q)
			if err != nil || n < 0 || n > 600 {
				http.Error(w, "wait is seconds, 0..600", 400)
				return
			}
			wait = time.Duration(n) * time.Second
		}
		res, err := s.Drop(vol, wait)
		if err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if res.State == DropDropping {
			w.WriteHeader(202)
		}
		json.NewEncoder(w).Encode(res)
	})
}
