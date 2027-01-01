package main

import (
	"math"
	"runtime/metrics"
	"sync"
)

// gcPressure reports how hard the Go runtime is working to stay under
// GOMEMLIMIT. PROD 2026-10-15: both cache nodes sat at a 7.88 GB limit with a
// heap that no longer fit, spent ~14 of 16 cores in GC mark, and served reads so
// slowly that hosts sent ~55% of them to S3 — while every heartbeat field said
// the node was healthy. These are the fields that would have said otherwise.
type gcPressure struct {
	mu                sync.Mutex
	prevGC, prevTotal float64
	primed            bool
	samples           []metrics.Sample
}

func newGCPressure() *gcPressure {
	return &gcPressure{samples: []metrics.Sample{
		{Name: "/cpu/classes/gc/total:cpu-seconds"},
		{Name: "/cpu/classes/total:cpu-seconds"},
		{Name: "/gc/heap/live:bytes"},
		{Name: "/gc/gomemlimit:bytes"},
	}}
}

// fields returns the heartbeat additions. gc_cpu_fraction is the share of the
// process's available CPU (GOMAXPROCS x wall time) spent in GC since the
// previous call, so it is omitted on the first beat. go_memory_limit_bytes is
// omitted when no limit is set.
func (g *gcPressure) fields() map[string]any {
	g.mu.Lock()
	defer g.mu.Unlock()
	metrics.Read(g.samples)
	out := map[string]any{}
	gc, total := float64Value(g.samples[0]), float64Value(g.samples[1])
	// The runtime refreshes its CPU classes at each GC cycle, so between
	// cycles both totals stand still and there is nothing new to report.
	if g.primed && total > g.prevTotal {
		frac := (gc - g.prevGC) / (total - g.prevTotal)
		out["gc_cpu_fraction"] = math.Max(0, math.Min(1, frac))
	}
	g.prevGC, g.prevTotal, g.primed = gc, total, true
	if g.samples[2].Value.Kind() == metrics.KindUint64 {
		out["heap_live_bytes"] = g.samples[2].Value.Uint64()
	}
	if g.samples[3].Value.Kind() == metrics.KindUint64 {
		if limit := g.samples[3].Value.Uint64(); limit < math.MaxInt64 {
			out["go_memory_limit_bytes"] = limit
		}
	}
	return out
}

func float64Value(s metrics.Sample) float64 {
	if s.Value.Kind() != metrics.KindFloat64 {
		return 0
	}
	return s.Value.Float64()
}
