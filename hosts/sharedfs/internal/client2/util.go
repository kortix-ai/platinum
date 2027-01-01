package client2

import (
	"sort"
	"sync"
	"time"
)

// samples keeps the last 8192 latencies for p50/p99.
type samples struct {
	mu  sync.Mutex
	buf []time.Duration
	i   int
	n   int64
}

func (s *samples) add(d time.Duration) {
	s.mu.Lock()
	if len(s.buf) < 8192 {
		s.buf = append(s.buf, d)
	} else {
		s.buf[s.i] = d
		s.i = (s.i + 1) % len(s.buf)
	}
	s.n++
	s.mu.Unlock()
}

// pct returns p50/p99 in microseconds and the total sample count.
func (s *samples) pct() (p50, p99 float64, n int64) {
	s.mu.Lock()
	cp := append([]time.Duration(nil), s.buf...)
	n = s.n
	s.mu.Unlock()
	if len(cp) == 0 {
		return 0, 0, n
	}
	sort.Slice(cp, func(i, j int) bool { return cp[i] < cp[j] })
	us := func(d time.Duration) float64 { return float64(d.Microseconds()) }
	return us(cp[len(cp)/2]), us(cp[(len(cp)*99)/100]), n
}

func nchunks(size int64, cs int64) int {
	if size <= 0 {
		return 0
	}
	return int((size + cs - 1) / cs)
}
