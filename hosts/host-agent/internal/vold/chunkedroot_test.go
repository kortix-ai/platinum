//go:build linux

package vold

import (
	"context"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A format 2 root disk whose guest stops answering is saved crash-
// consistently like a format 1 one: the chunk writer stores the journal-
// replayed image (every block a recipe, read back with L1 emptied), the
// running guest keeps reading what it wrote, and the first freeze that
// answers saves its own device again.
func TestCrashFallbackChunkedRoot(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	ms := volimg.NewMemStore()
	ch := &testChunker{st: ms}
	m.d.cfg.Store, m.d.cfg.Chunks, m.d.cfg.Index = chunkStore{ms}, ch, &filesIndex{fakeIndex: fakeIndex{pageBytes: 64}}
	m.st.MountPath = "/"
	m.st.Policy.Format = FormatChunked
	rs := &replayStub{}
	m.d.cfg.Journal = rs
	g := &wedgedGuest{}
	m.d.setGuest(g)
	m.caps.Store(&[]string{GuestCap})

	write := func(u int64, s string) {
		t.Helper()
		if err := m.writeAt(ctx, unitOf(s), u*UnitSize); err != nil {
			t.Fatal(err)
		}
	}
	write(uSuper, "sb: needs recovery")
	write(uJournal, "jsb: start=17")
	write(uHome, "home: old")
	write(uSame, "same either way")
	write(2*unitsPerBlock, "file data")

	for i := 0; i < crashFallbackTries-1; i++ {
		if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err == nil || !strings.Contains(err.Error(), "could not be frozen") {
			t.Fatalf("try %d: err = %v, want the freeze failure", i+1, err)
		}
	}
	m.noFreezeSince = m.noFreezeSince.Add(-CrashFallbackAfter)
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatalf("crash-consistent fallback: %v", err)
	}
	if len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent || rs.calls.Load() != 1 {
		t.Fatalf("want one crash-consistent commit after one replay: %d submits, replays %d", len(cp.reqs), rs.calls.Load())
	}
	if len(ch.reqs) == 0 {
		t.Fatal("the crash-consistent commit did not go through the chunk writer")
	}
	committedReadsBack := func(want map[int64]string) {
		t.Helper()
		base := m.ls.Load().base
		for _, s := range base.Range(0, base.NBlocks()) {
			if s.IsZero() {
				continue
			}
			if _, err := ms.GetRecipe(ctx, "org", s.String()); err != nil {
				t.Fatalf("committed block %s has no recipe: %v", s, err)
			}
			m.d.l1.Evict("org", s.String())
		}
		for u, w := range want {
			if got := readUnit(t, m, &layerSet{base: base}, u); got != w {
				t.Fatalf("committed unit %d = %q, want %q", u, got, w)
			}
		}
	}
	committedReadsBack(map[int64]string{uSuper: "sb: clean", uJournal: "jsb: empty", uHome: "home: replayed", uSame: "same either way", 2 * unitsPerBlock: "file data"})
	for u, want := range map[int64]string{uSuper: "sb: needs recovery", uJournal: "jsb: start=17", uHome: "home: old", uSame: "same either way"} {
		if got := readUnit(t, m, nil, u); got != want {
			t.Fatalf("device unit %d = %q after the replay, want %q (what the guest wrote)", u, got, want)
		}
	}

	// The guest answers again: a frozen commit of its own device, chunked.
	g.reachable.Store(true)
	write(4*unitsPerBlock, "after recovery")
	n := len(ch.reqs)
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "api"}); err != nil {
		t.Fatalf("commit after the guest came back: %v", err)
	}
	if last := cp.reqs[len(cp.reqs)-1]; len(cp.reqs) != 2 || last.Stats.CrashConsistent || len(ch.reqs) == n {
		t.Fatalf("want a normal chunked commit: %d submits, crash=%v, chunk writes %d -> %d", len(cp.reqs), last.Stats.CrashConsistent, n, len(ch.reqs))
	}
	committedReadsBack(map[int64]string{uSuper: "sb: needs recovery", uJournal: "jsb: start=17", uHome: "home: old", 4 * unitsPerBlock: "after recovery"})
}
