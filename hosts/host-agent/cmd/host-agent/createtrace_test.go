package main

import (
	"testing"
	"time"
)

func TestCreateTraceMarksAndEnd(t *testing.T) {
	const sbx = "sbx_trace_test"
	t0 := time.Unix(1_800_000_000, 0)
	traceMark(sbx, "launch") // no trace open: dropped, no panic
	traceCreateBegin(sbx, t0)
	traceMarkAt(sbx, "launch", t0.Add(10*time.Millisecond))
	traceMarkAt(sbx, "launch", t0.Add(20*time.Millisecond)) // a relaunch: the last attempt's
	traceMarkAt(sbx, "guest.ready", t0.Add(900*time.Millisecond))
	traceAttempt(sbx, 3)
	traceAttempt(sbx, 2)
	tr := traceCreateEnd(sbx)
	if tr == nil {
		t.Fatal("no trace returned")
	}
	marks := tr["marks"].(map[string]int64)
	if marks["recv"] != t0.UnixMicro() {
		t.Fatalf("recv = %d, want %d", marks["recv"], t0.UnixMicro())
	}
	if marks["launch"] != t0.Add(20*time.Millisecond).UnixMicro() {
		t.Fatalf("launch = %d, want the last attempt's", marks["launch"])
	}
	if marks["guest.ready"] != t0.Add(900*time.Millisecond).UnixMicro() {
		t.Fatalf("guest.ready = %d", marks["guest.ready"])
	}
	if tr["attempts"] != 2 || tr["dials"] != 5 || tr["clock"] != "host" || tr["v"] != 1 {
		t.Fatalf("trace = %v", tr)
	}
	if traceCreateEnd(sbx) != nil {
		t.Fatal("a closed trace was returned twice")
	}
	traceMark(sbx, "done") // closed: dropped
	if _, ok := createTraces.Load(sbx); ok {
		t.Fatal("a mark after the end reopened the trace")
	}
}
