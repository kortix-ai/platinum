//go:build linux

package vold

import (
	"context"
	"errors"
	"math/rand"
	"sync/atomic"
	"testing"
)

// errNoRing stands for regionalcache.ErrDisabled: what every write gets from
// a manager with no ring selected.
var errNoRing = errors.New("regional cache disabled: unsupported operation")

// notReadyL2 is an L2 with no ring selected (a host in a region without an
// L2): it says so through Ready, refuses every write as prod's manager does
// while not ready, and counts any write that still reaches it.
type notReadyL2 struct {
	memL2
	ready  bool
	writes atomic.Int64
}

func (l *notReadyL2) Ready() bool { return l.ready }
func (l *notReadyL2) Put(ctx context.Context, key string, b []byte) error {
	l.writes.Add(1)
	if !l.ready {
		return errNoRing
	}
	return l.memL2.Put(ctx, key, b)
}
func (l *notReadyL2) PutProducer(ctx context.Context, key string, b []byte) error {
	l.writes.Add(1)
	if !l.ready {
		return errNoRing
	}
	return l.memL2.PutProducer(ctx, key, b)
}

func TestL2WritableAsksAnL2ThatCanSay(t *testing.T) {
	d := &Daemon{}
	if d.l2Writable() {
		t.Fatal("writable with no L2")
	}
	d.cfg.L2 = &memL2{m: map[string][]byte{}}
	if !d.l2Writable() {
		t.Fatal("an L2 that cannot say whether it is ready must count as writable")
	}
	l := &notReadyL2{memL2: memL2{m: map[string][]byte{}}}
	d.cfg.L2 = l
	if d.l2Writable() {
		t.Fatal("writable while the L2 says it has no ring")
	}
	l.ready = true
	if !d.l2Writable() {
		t.Fatal("not writable while the L2 says it is ready")
	}
}

// A format 2 mount whose policy asks for fast ack, on a host whose L2 has no
// ring: the commit stores its blocks before the ack without asking the L2 or
// pinning L1. On main every block was pinned on L1, sent to the L2, refused
// ("regional cache disabled") and logged before being stored the same way.
func TestBehindWithoutAnL2RingSkipsTheFastAck(t *testing.T) {
	const size = 6 * BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	l := &notReadyL2{memL2: memL2{m: map[string][]byte{}}}
	r.m.d.cfg.L2 = l
	r.m.d.l2 = newL2Tier(r.m.d.ctx, l)
	if r.m.stageOK(r.m.st.Policy) {
		t.Fatal("the write-behind would stage blocks for an L2 with no ring")
	}
	data := behindTextBytes(rand.New(rand.NewSource(23)), 2*BlockSize)
	if err := r.m.writeAt(ctx, data, BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := r.m.commitEpoch(ctx, takeEpoch(t, r.m)); err != nil {
		t.Fatal(err)
	}
	if n := len(r.cp.reqs[0].PendingBlocks); n != 0 {
		t.Fatalf("acknowledged %d blocks with no L2 ring", n)
	}
	for blk := int64(1); blk < 3; blk++ {
		if !r.hasRecipe(blockAt(t, r.m.ls.Load().base, int64(blk)).String()) {
			t.Fatalf("block %d has no recipe", blk)
		}
	}
	if n := l.writes.Load(); n != 0 {
		t.Fatalf("%d writes sent to an L2 with no ring", n)
	}
	if n, _ := r.m.d.BehindBacklog(); n != 0 || r.m.d.l1.PinnedBytes() != 0 {
		t.Fatalf("backlog %d, pinned %d", n, r.m.d.l1.PinnedBytes())
	}
}

// The same for a format 1 mount: no fast ack, no L2 write, every block stored
// before the ack.
func TestFormat1WithoutAnL2RingSkipsTheFastAck(t *testing.T) {
	const size = 6 * BlockSize
	ctx := context.Background()
	m, cp, _ := newFastMount(t, size, false)
	l := &notReadyL2{memL2: memL2{m: map[string][]byte{}}}
	m.d.cfg.L2 = l
	m.d.l2 = newL2Tier(m.d.ctx, l)
	m.st.Policy.L2, m.st.Policy.FastAck = true, true
	data := behindTextBytes(rand.New(rand.NewSource(29)), 2*BlockSize)
	if err := m.writeAt(ctx, data, BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	if n := len(cp.reqs[len(cp.reqs)-1].PendingBlocks); n != 0 {
		t.Fatalf("acknowledged %d blocks with no L2 ring", n)
	}
	if n := l.writes.Load(); n != 0 {
		t.Fatalf("%d writes sent to an L2 with no ring", n)
	}
	if got := m.d.l1.PinnedBytes(); got != 0 {
		t.Fatalf("%d bytes left pinned on L1", got)
	}
}
