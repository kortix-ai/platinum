//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

// bigIndex refuses the tree while big is set, as the index does a tree whose
// paths outgrow the walk budget (volimg.ErrWalkTooLarge, wrapped).
type bigIndex struct {
	fakeIndex
	big atomic.Bool
}

func (x *bigIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	if x.big.Load() {
		return IndexResult{}, errors.New("delta: volimg: the volume's tree is too large to index: over 256 MiB of paths")
	}
	return x.fakeIndex.Build(ctx, r)
}

// Only the guest deleting files fixes a tree too large to index: the retries
// back off from 30 s to 15 minutes; any other failure keeps the 30 s cap.
func TestTreeTooLargeBackoff(t *testing.T) {
	var got []time.Duration
	var b time.Duration
	for i := 0; i < 7; i++ {
		b = commitBackoff(b, true)
		got = append(got, b)
	}
	want := []time.Duration{30 * time.Second, time.Minute, 2 * time.Minute, 4 * time.Minute, 8 * time.Minute, 15 * time.Minute, 15 * time.Minute}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("schedule %v, want %v", got, want)
		}
	}
	if b := commitBackoff(10*time.Minute, false); b != 30*time.Second {
		t.Fatalf("an ordinary failure waits %v", b)
	}
}

// A tree too large to index alerts once (not per retry) and reads degraded;
// a commit after the guest shrank it clears that; and a close of a mount
// still too large keeps its writes (the only copy) and saves them once the
// index can take the tree, never dropping them.
func TestTreeTooLargeAlertsOnceRecoversAndKeepsAClosedMountsWrites(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 8*BlockSize, false)
	idx := &bigIndex{fakeIndex: fakeIndex{pageBytes: 64}}
	m.d.cfg.Index = idx
	var alerts atomic.Int32
	m.d.cfg.Alert = func(err error, tags map[string]string) {
		if tags["where"] == "vold.mount_tree_too_large" {
			alerts.Add(1)
		}
	}
	write := func(off int64) *epoch {
		if err := m.writeAt(ctx, bytes.Repeat([]byte{'x'}, 4096), off); err != nil {
			t.Fatal(err)
		}
		return takeEpoch(t, m)
	}

	idx.big.Store(true)
	e := write(BlockSize)
	for i := 0; i < 3; i++ {
		if _, err := m.commitEpoch(ctx, e); !treeTooLarge(err) {
			t.Fatalf("attempt %d: %v", i, err)
		}
	}
	if !m.tooLarge.Load() || alerts.Load() != 1 {
		t.Fatalf("degraded=%v alerts=%d, want degraded and one alert", m.tooLarge.Load(), alerts.Load())
	}

	// The guest deletes the tree: its writes since land in a newer epoch.
	// The stuck epoch (the big image) can never index alone; it is folded
	// into the newer one, and the commit of both lands.
	before := m.ls.Load().base.Clone()
	write(2 * BlockSize)
	idx.big.Store(false)
	if _, err := m.drainFrozen(ctx); err != nil {
		t.Fatal(err)
	}
	if m.tooLarge.Load() || len(m.ls.Load().frozen) != 0 {
		t.Fatalf("degraded=%v frozen=%d after a commit that landed", m.tooLarge.Load(), len(m.ls.Load().frozen))
	}
	after := m.ls.Load().base
	if blockAt(t, after, 1) == blockAt(t, before, 1) || blockAt(t, after, 2) == blockAt(t, before, 2) {
		t.Fatal("the folded commit lost the stuck epoch's writes or the newer ones")
	}

	idx.big.Store(true)
	e = write(3 * BlockSize)
	if _, err := m.commitEpoch(ctx, e); !treeTooLarge(err) {
		t.Fatal(err)
	}
	old := tooLargeBackoffMin
	tooLargeBackoffMin = 20 * time.Millisecond
	t.Cleanup(func() { tooLargeBackoffMin = old })
	// Registered as the daemon registers a mount, so a retire shows.
	m.d.mu.Lock()
	m.d.mounts[m.key()] = m
	m.d.mu.Unlock()
	m.startLoop()
	done := make(chan error, 1)
	go func() { done <- m.Close(ctx, CloseOpts{}) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the close of a mount too large to save hangs")
	}
	if m.Dropped() != "" {
		t.Fatalf("the close dropped the only copy of the guest's writes: %s", m.Dropped())
	}
	if _, ok := m.d.Get(m.st.MountID); !ok {
		t.Fatal("the close of a mount too large to save forgot its writes")
	}
	if !m.Stats().Unflushed {
		t.Fatal("a stranded mount does not read unflushed")
	}
	// The index can take the tree again (an operator raised the walk
	// budget, a new build): the closed mount's retry saves the writes and
	// only then does the mount go.
	before = m.ls.Load().base.Clone()
	idx.big.Store(false)
	deadline := time.Now().Add(30 * time.Second)
	for {
		if _, ok := m.d.Get(m.st.MountID); !ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the stranded mount never saved its writes")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if after := m.ls.Load().base; blockAt(t, after, 3) == blockAt(t, before, 3) {
		t.Fatal("the stranded writes were not committed")
	}
	if alerts.Load() != 2 {
		t.Fatalf("alerts=%d: one per episode", alerts.Load())
	}
}
