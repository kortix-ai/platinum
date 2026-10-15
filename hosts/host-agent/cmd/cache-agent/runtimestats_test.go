package main

import (
	"runtime"
	"testing"
)

func TestGCPressureReportsAFractionAfterTheFirstBeat(t *testing.T) {
	g := newGCPressure()
	if _, ok := g.fields()["gc_cpu_fraction"]; ok {
		t.Fatal("first beat has no previous sample, so it must not report a fraction")
	}
	sink := make([][]byte, 0, 1024)
	for i := 0; i < 1024; i++ {
		sink = append(sink, make([]byte, 64<<10))
	}
	runtime.GC()
	_ = sink
	f := g.fields()
	frac, ok := f["gc_cpu_fraction"].(float64)
	if !ok || frac < 0 || frac > 1 {
		t.Fatalf("gc_cpu_fraction=%v, want a value in [0,1]", f["gc_cpu_fraction"])
	}
	if live, ok := f["heap_live_bytes"].(uint64); !ok || live == 0 {
		t.Fatalf("heap_live_bytes=%v", f["heap_live_bytes"])
	}
}
