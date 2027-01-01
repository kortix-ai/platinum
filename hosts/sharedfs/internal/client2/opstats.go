package client2

import (
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// per-FUSE-handler counters (requests that reach us, and time spent in us)
type opStat struct {
	n, ns atomic.Int64
}

var opStats sync.Map // name → *opStat

// tracker: one timed handler call. A value (no closure, no allocation):
// `defer track("x").done()`.
type tracker struct {
	s  *opStat
	t0 time.Time
}

func statFor(name string) *opStat {
	v, ok := opStats.Load(name)
	if !ok {
		v, _ = opStats.LoadOrStore(name, &opStat{})
	}
	return v.(*opStat)
}

func track(name string) tracker { return tracker{s: statFor(name), t0: time.Now()} }

func (t tracker) done() {
	t.s.n.Add(1)
	t.s.ns.Add(int64(time.Since(t.t0)))
}

// OpStats: name → {n, mean_us}
func OpStats() map[string][2]float64 {
	out := map[string][2]float64{}
	opStats.Range(func(k, v any) bool {
		s := v.(*opStat)
		n := s.n.Load()
		if n > 0 {
			out[k.(string)] = [2]float64{float64(n), float64(s.ns.Load()) / float64(n) / 1e3}
		}
		return true
	})
	return out
}

func ResetOpStats() {
	var keys []string
	opStats.Range(func(k, _ any) bool { keys = append(keys, k.(string)); return true })
	sort.Strings(keys)
	for _, k := range keys {
		opStats.Delete(k)
	}
}
