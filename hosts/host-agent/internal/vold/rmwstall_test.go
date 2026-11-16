//go:build linux

package vold

import (
	"bytes"
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// stallStore holds every Get until the gate opens, the way one object can
// stall for minutes at the provider.
type stallStore struct {
	*memStore
	gate    chan struct{}
	open    sync.Once
	waiting chan struct{}
	gets    atomic.Int64
}

func (s *stallStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	s.gets.Add(1)
	select {
	case s.waiting <- struct{}{}:
	default:
	}
	select {
	case <-s.gate:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return s.memStore.Get(ctx, org, sha)
}

func (s *stallStore) release() { s.open.Do(func() { close(s.gate) }) }

// slowBaseMount is a test mount whose block 0 is in the base, behind a store
// that holds its reads until released, and the bytes the mount reads.
func slowBaseMount(t *testing.T, size int64) (*Mount, *stallStore, []byte) {
	t.Helper()
	m := newTestMount(t, size)
	ms := m.d.cfg.Store.(*memStore)
	raw := make([]byte, BlockSize)
	for i := range raw {
		raw[i] = byte(i*7 + 3)
	}
	h, _, err := ms.Put(context.Background(), "org", raw)
	if err != nil {
		t.Fatal(err)
	}
	sha, err := ParseSha(h)
	if err != nil {
		t.Fatal(err)
	}
	base := EmptyImage(size)
	setBlock(t, base, 0, sha)
	cur := m.ls.Load()
	m.ls.Store(&layerSet{active: cur.active, base: base})
	gs := &stallStore{memStore: ms, gate: make(chan struct{}), waiting: make(chan struct{}, 1)}
	t.Cleanup(gs.release)
	m.d.cfg.Store = gs
	model := make([]byte, size)
	copy(model, raw)
	return m, gs, model
}

// within runs f and fails the test unless it returns inside d.
func within(t *testing.T, d time.Duration, what string, f func() error) {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- f() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
	case <-time.After(d):
		t.Fatalf("%s did not finish in %s while another write waited on the store", what, d)
	}
}

// A write that covers part of a unit reads the rest of it from the base. When
// that read stalls at the store, the epoch switch and other guest writes,
// in the same stripe too, go on; the stalled write lands in the epoch open
// when it finishes, completed from the layers then below it.
func TestSlowBaseReadHoldsNoOtherWriteOrTheEpochSwitch(t *testing.T) {
	const size = 4 * BlockSize
	ctx := context.Background()
	m, gs, model := slowBaseMount(t, size)

	part := []byte("a partial unit")
	const partOff = 100
	slow := make(chan error, 1)
	go func() { slow <- m.writeAt(ctx, part, partOff) }()
	select {
	case <-gs.waiting:
	case <-time.After(10 * time.Second):
		t.Fatal("the partial write never read its base")
	}

	// A whole unit in the same block, so the same stripe.
	whole := bytes.Repeat([]byte{0xab}, UnitSize)
	within(t, 5*time.Second, "a whole-unit write in the same block", func() error {
		return m.writeAt(ctx, whole, 5*UnitSize)
	})
	copy(model[5*UnitSize:], whole)

	var frozen *epoch
	within(t, 5*time.Second, "the epoch switch", func() error {
		var err error
		frozen, err = m.switchEpoch(false)
		return err
	})
	if frozen == nil {
		t.Fatal("the switch froze nothing")
	}

	// A partial write after the switch, over a hole in the base.
	after := []byte("after the switch")
	within(t, 5*time.Second, "a partial write after the switch", func() error {
		return m.writeAt(ctx, after, 2*BlockSize+7)
	})
	copy(model[2*BlockSize+7:], after)

	select {
	case err := <-slow:
		t.Fatalf("the partial write finished before the store answered: %v", err)
	default:
	}
	gs.release()
	select {
	case err := <-slow:
		if err != nil {
			t.Fatalf("the partial write: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the partial write did not finish once the store answered")
	}
	copy(model[partOff:], part)

	// Acknowledged before the switch: in the frozen epoch, and only there.
	active := m.ls.Load().active
	if frozen.bm.state(5) != unitWritten || active.bm.state(5) != unitNone {
		t.Fatalf("whole-unit write: frozen %v, active %v", frozen.bm.state(5), active.bm.state(5))
	}
	// Finished after the switch: in the epoch it opened.
	if active.bm.state(0) != unitWritten || frozen.bm.state(0) != unitNone {
		t.Fatalf("partial write: frozen %v, active %v", frozen.bm.state(0), active.bm.state(0))
	}
	got := make([]byte, size)
	if err := m.readAt(ctx, got, 0); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, model) {
		for i := range got {
			if got[i] != model[i] {
				t.Fatalf("image differs from the model first at byte %d: %#x, want %#x", i, got[i], model[i])
			}
		}
	}
}

// With nothing changing below it, a partial write uses the bytes it read
// before taking its locks: the base is fetched once.
func TestPartialWriteReadsItsBaseOnce(t *testing.T) {
	const size = 2 * BlockSize
	ctx := context.Background()
	m, gs, model := slowBaseMount(t, size)
	gs.release()
	part := []byte("tail of one unit, head of the next")
	off := int64(UnitSize - 10)
	if err := m.writeAt(ctx, part, off); err != nil {
		t.Fatal(err)
	}
	copy(model[off:], part)
	if n := gs.gets.Load(); n != 1 {
		t.Fatalf("store reads: %d, want 1", n)
	}
	got := make([]byte, size)
	if err := m.readAt(ctx, got, 0); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, model) {
		t.Fatal("image differs from the model")
	}
}
