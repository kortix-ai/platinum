package volseq

import (
	"context"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Stages adds up where a push's time goes: the gate (the replica's file
// gate), hold (vold's commit hold), stat (what is at each path, and what
// version that is), write (temp files), record (vold's records before the
// renames), rename, placed (vold, and the replica's syncs' own notes),
// notify (the replica's guests), cursor (the applied cursor), read (the log,
// for a gap). A Target adds its own (gate, hold) through StagesOf.
type Stages struct {
	mu sync.Mutex
	d  map[string]time.Duration
}

func (s *Stages) Add(stage string, since time.Time) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if s.d == nil {
		s.d = map[string]time.Duration{}
	}
	s.d[stage] += time.Since(since)
	s.mu.Unlock()
}

// Ms is the stages in milliseconds.
func (s *Stages) Ms() map[string]float64 {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]float64, len(s.d))
	for k, v := range s.d {
		out[k] = float64(v.Microseconds()) / 1000
	}
	return out
}

// String is "stage=ms ..." in a fixed order, for a log line.
func (s *Stages) String() string {
	ms := s.Ms()
	keys := make([]string, 0, len(ms))
	for k := range ms {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for i, k := range keys {
		if i > 0 {
			b.WriteByte(' ')
		}
		b.WriteString(k + "=" + strconv.FormatFloat(ms[k], 'f', 1, 64))
	}
	return b.String()
}

type stagesKey struct{}

// StagesOf is the push's Stages a Target is called under (nil outside one).
func StagesOf(ctx context.Context) *Stages {
	s, _ := ctx.Value(stagesKey{}).(*Stages)
	return s
}
