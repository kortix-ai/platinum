package volimg

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"time"
)

// slowMeta answers every metadata read after a delay, counting how many are
// in flight at once, and fails the read of one sha when set.
type slowMeta struct {
	BlockStore
	delay          time.Duration
	fail           string
	inFlight, peak atomic.Int64
	gets           atomic.Int64
	// after, when set, is called with the count of reads so far as each
	// read starts.
	after func(n int64)
	// delayOf, when set, is the delay of a read of sha, in place of delay.
	delayOf func(sha string) time.Duration
}

func (s *slowMeta) GetMeta(ctx context.Context, kind Kind, org, sha string) ([]byte, error) {
	g := s.gets.Add(1)
	if s.after != nil {
		s.after(g)
	}
	delay := s.delay
	if s.delayOf != nil {
		delay = s.delayOf(sha)
	}
	n := s.inFlight.Add(1)
	defer s.inFlight.Add(-1)
	for p := s.peak.Load(); n > p && !s.peak.CompareAndSwap(p, n); p = s.peak.Load() {
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(delay):
	}
	if sha == s.fail {
		return nil, errors.New("read failed")
	}
	return s.BlockStore.GetMeta(ctx, kind, org, sha)
}

// readAheadBase is an index of n one-entry path pages and n one-row ino
// pages, and ops that rewrite every entry: a commit that touches every page.
func readAheadBase(t *testing.T, st BlockStore, n int) (*Root, []EntryOp) {
	t.Helper()
	ctx := context.Background()
	root := &Root{}
	var ops []EntryOp
	for i := 0; i < n; i++ {
		e := Entry{Path: fmt.Sprintf("f%06d", i), Type: TypeFile, Ino: uint64(i + 12), Igen: 1, Vid: vidOf("old")}
		sha, _, err := st.PutMeta(ctx, KindIdx, "org", EncodePage([]Entry{e}))
		if err != nil {
			t.Fatal(err)
		}
		h, _ := ParseSHA(sha)
		root.Pages = append(root.Pages, PageRef{FirstKey: e.Path, Sha: h, Entries: 1})
		row := InoRow{Ino: e.Ino, Igen: e.Igen, Path: e.Path}
		sha, _, err = st.PutMeta(ctx, KindIdx, "org", EncodeInoPage([]InoRow{row}))
		if err != nil {
			t.Fatal(err)
		}
		h, _ = ParseSHA(sha)
		root.InoPages = append(root.InoPages, InoPageRef{FirstIno: row.Ino, Sha: h})
		root.EntryCount++
		e.Vid, e.Ino = vidOf("new"), e.Ino+uint64(n)
		ops = append(ops, EntryOp{Entry: &e})
	}
	return root, ops
}

func resetPageCaches() {
	pageCache = newCountLRU[[]Entry](384)
	inoPageCache = newCountLRU[[]InoRow](128)
}

// A commit touching many pages of a large index reads them a bounded number
// at a time: it finishes inside a deadline that one read after another
// overruns, and builds the same index.
func TestBuildIndexReadsPagesAhead(t *testing.T) {
	const n, delay = 400, 5 * time.Millisecond // 4 s of reads one at a time
	st := NewMemStore()
	root, ops := readAheadBase(t, st, n)

	resetPageCaches()
	want, _, err := BuildIndex(context.Background(), st, "org", &Index{st: st, org: "org", Root: root}, ops)
	if err != nil {
		t.Fatal(err)
	}

	resetPageCaches()
	slow := &slowMeta{BlockStore: st, delay: delay}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	start := time.Now()
	got, _, err := BuildIndex(ctx, slow, "org", &Index{st: slow, org: "org", Root: root}, ops)
	if err != nil {
		t.Fatalf("build under a 1s deadline: %v (after %s)", err, time.Since(start))
	}
	if got.Sha != want.Sha {
		t.Fatal("read ahead built a different index")
	}
	if p := slow.peak.Load(); p > readAheadPages {
		t.Fatalf("%d reads in flight, bound is %d", p, readAheadPages)
	}
	t.Logf("%d path + %d ino pages in %s, peak %d reads in flight", n, n, time.Since(start), slow.peak.Load())
}

// A failed page read fails the build, and no read outlives it.
func TestBuildIndexReadAheadStopsOnError(t *testing.T) {
	st := NewMemStore()
	root, ops := readAheadBase(t, st, 100)
	resetPageCaches()
	slow := &slowMeta{BlockStore: st, delay: time.Millisecond, fail: root.Pages[10].Sha.String()}
	if _, _, err := BuildIndex(context.Background(), slow, "org", &Index{st: slow, org: "org", Root: root}, ops); err == nil {
		t.Fatal("build succeeded past a failed page read")
	}
	if n := slow.inFlight.Load(); n != 0 {
		t.Fatalf("%d reads still running after the build returned", n)
	}
}
