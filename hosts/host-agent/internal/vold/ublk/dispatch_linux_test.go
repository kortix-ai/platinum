package ublk

import "testing"

// Exercise the same tag repeatedly, including the worker handoff, without
// kernel scheduling or device setup dominating the dispatch cost.
func BenchmarkDispatchFlush(b *testing.B) {
	d := testDevice(nil)
	defer d.cancel()
	d.h = func(*Request) int32 { return 0 }
	q := &queue{dev: d, depth: 1, descs: make([]byte, descSize)}
	q.pending = make([]uint64, 1)
	q.workCh = make(chan workItem)
	q.stopCh = make(chan struct{})
	defer close(q.stopCh)
	q.descs[0] = OpFlush
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		q.dispatch(0)
		q.inflight.Wait()
		if len(q.done) != 1 || q.done[0].res != 0 {
			b.Fatal("lost flush")
		}
		q.done = q.done[:0]
	}
}
