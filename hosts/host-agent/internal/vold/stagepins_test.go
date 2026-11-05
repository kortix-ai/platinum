//go:build linux

package vold

import (
	"context"
	"errors"
	"math/rand"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// pinL2 is a regional cache node that keeps one pin per key, as the real
// one does (not refcounted).
type pinL2 struct {
	memL2
	pmu      sync.Mutex
	pins     map[string]time.Time
	pinPuts  map[string]int
	unpinErr bool
}

func newPinL2() *pinL2 {
	return &pinL2{memL2: memL2{m: map[string][]byte{}}, pins: map[string]time.Time{}, pinPuts: map[string]int{}}
}

func (l *pinL2) PutPinned(ctx context.Context, key string, blob []byte, until time.Time) (string, error) {
	if err := l.memL2.PutProducer(ctx, key, blob); err != nil {
		return "", err
	}
	l.pmu.Lock()
	defer l.pmu.Unlock()
	l.pins[key] = until
	l.pinPuts[key]++
	return "mem", nil
}

func (l *pinL2) Unpin(_ context.Context, key string) error {
	l.pmu.Lock()
	defer l.pmu.Unlock()
	if l.unpinErr {
		return errors.New("node away")
	}
	delete(l.pins, key)
	return nil
}

func (l *pinL2) pinned(org, sha string) (time.Time, bool) {
	l.pmu.Lock()
	defer l.pmu.Unlock()
	u, ok := l.pins[regionalcache.VolKey(org, sha)]
	return u, ok
}

func (l *pinL2) count() int {
	l.pmu.Lock()
	defer l.pmu.Unlock()
	return len(l.pins)
}

func newPinStageRig(t *testing.T, size int64) (*behindRig, *pinL2) {
	t.Helper()
	r := newStageRig(t, size)
	l2 := newPinL2()
	r.m.d.cfg.L2 = l2
	r.m.d.l2 = newL2Tier(r.m.d.ctx, l2)
	return r, l2
}

// eventually waits for cond (unpins run off the caller's path).
func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("never: %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// A block the guest rewrites after it was staged is not staged again until
// it has been idle for stageRestageIdle, and the stage it replaces lets go
// of its L2 pin: a hot block costs the node one pin, not one per pause.
func TestRestagedBlockReleasesItsL2Pin(t *testing.T) {
	const size = 48 * BlockSize
	ctx := context.Background()
	r, l2 := newPinStageRig(t, size)
	m := r.m
	rng := rand.New(rand.NewSource(51))
	if err := m.writeAt(ctx, behindTextBytes(rng, 33*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	stageIdle(t, m)
	if l2.count() != 33 {
		t.Fatalf("%d pins on the node", l2.count())
	}
	first := m.wb.recs[3].sha.String()
	for i := 0; i < 5; i++ {
		if err := m.writeAt(ctx, behindTextBytes(rng, 4096), 3*BlockSize); err != nil {
			t.Fatal(err)
		}
		stageIdle(t, m) // inside stageRestageIdle: not staged again
	}
	if sha := m.wb.recs[3].sha.String(); sha != first {
		t.Fatal("a block rewritten within stageRestageIdle was staged again")
	}
	old := stageRestageIdle
	stageRestageIdle = 0
	t.Cleanup(func() { stageRestageIdle = old })
	stageIdle(t, m)
	if sha := m.wb.recs[3].sha.String(); sha == first || stagedCount(m) != 33 {
		t.Fatalf("restaged %v, staged %d", sha != first, stagedCount(m))
	}
	eventually(t, "the replaced stage unpinned on the node", func() bool {
		_, ok := l2.pinned("org", first)
		return !ok && l2.count() == 33
	})
	if u, _ := l2.pinned("org", m.wb.recs[3].sha.String()); time.Until(u) < fastAckPinFor {
		t.Fatalf("a stage is pinned for %s, less than an ack's", time.Until(u))
	}
}

// A released stage whose unpin fails is counted against the bounds until
// its pin runs out.
func TestFailedUnpinLingersAgainstTheBound(t *testing.T) {
	const size = 48 * BlockSize
	ctx := context.Background()
	old := behindHostMax
	behindHostMax = 40 * BlockSize
	t.Cleanup(func() { behindHostMax = old })
	r, l2 := newPinStageRig(t, size)
	m := r.m
	if err := m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(52)), 33*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	stageIdle(t, m)
	l2.pmu.Lock()
	l2.unpinErr = true
	l2.pmu.Unlock()
	m.releaseStaged(0, true)
	eventually(t, "33 lingering pins", func() bool { return m.d.lingerBytes() == 33*BlockSize })
	if m.stageRoom() {
		// 33 lingering + 1 > 40? no: 34 <= 40. Fill the rest.
		m.d.stagedBytes.Add(7 * BlockSize)
		defer m.d.stagedBytes.Add(-7 * BlockSize)
	}
	if m.stageRoom() {
		t.Fatal("lingering pins left room past the host bound")
	}
	m.d.lingerMu.Lock()
	for k := range m.d.linger {
		m.d.linger[k] = time.Now().Add(-time.Second)
	}
	m.d.lingerMu.Unlock()
	if m.d.lingerBytes() != 0 {
		t.Fatal("expired pins still counted")
	}
}

// Only a stage pinned within stageFresh is taken; an older one is pinned
// again at the ack. The write-behind keeps stages fresh up to stageTakeMax.
func TestStaleStageIsPinnedAgainAtTheAck(t *testing.T) {
	const size = 48 * BlockSize
	ctx := context.Background()
	r, l2 := newPinStageRig(t, size)
	m := r.m
	if err := m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(53)), 33*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	stageIdle(t, m)
	// Half the stages refreshed by the write-behind, half gone stale.
	m.wb.mu.Lock()
	i := 0
	for _, p := range m.wb.pins {
		p.at = p.at.Add(-2 * stageFresh)
		if i%2 == 0 {
			p.first = p.first.Add(-2 * stageTakeMax) // too old to refresh
		}
		i++
	}
	m.wb.mu.Unlock()
	m.d.wb.refreshStaged(m)
	stale := 0
	m.wb.mu.Lock()
	for _, p := range m.wb.pins {
		if time.Since(p.at) > stageFresh {
			stale++
		}
	}
	m.wb.mu.Unlock()
	if stale != 17 {
		t.Fatalf("%d stale stages, want 17", stale)
	}
	before := map[string]int{}
	l2.pmu.Lock()
	for k, n := range l2.pinPuts {
		before[k] = n
	}
	l2.pmu.Unlock()
	e := takeEpoch(t, m)
	r.ch.hold(e.commitID)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	if n := len(r.cp.reqs[0].PendingBlocks); n != 33 {
		t.Fatalf("pending %d", n)
	}
	again := 0
	l2.pmu.Lock()
	for k, n := range l2.pinPuts {
		if n > before[k] {
			again++
		}
	}
	l2.pmu.Unlock()
	if again != 17 {
		t.Fatalf("the ack pinned %d blocks again, want the 17 stale ones", again)
	}
	r.ch.letGo()
	r.waitIdle(t)
	m.wbForget(e.id)
	eventually(t, "every pin released", func() bool { return l2.count() == 0 && m.d.l1.PinnedBytes() == 0 })
}

// Concurrent commits cannot each take the whole bound: what one admitted
// is reserved until its job holds it, and other mounts' stages count too.
func TestBehindReserveSharesTheBound(t *testing.T) {
	old := behindMountMax
	behindMountMax, behindHostMax = 10*BlockSize, 16*BlockSize
	t.Cleanup(func() { behindMountMax, behindHostMax = old, 0 })
	m := newTestMount(t, BlockSize)
	n1, rel1 := m.behindReserve(8)
	n2, rel2 := m.behindReserve(8)
	if n1 != 8 || n2 != 2 {
		t.Fatalf("reserved %d then %d of a 10-block mount bound", n1, n2)
	}
	rel1()
	rel1() // once
	n3, rel3 := m.behindReserve(20)
	if n3 != 8 {
		t.Fatalf("after a release: %d", n3)
	}
	rel2()
	rel3()
	m.d.stagedBytes.Add(12 * BlockSize) // another mount's stages
	n4, rel4 := m.behindReserve(20)
	rel4()
	m.d.stagedBytes.Add(-12 * BlockSize)
	if n4 != 4 {
		t.Fatalf("with 12 blocks staged elsewhere: %d, want 4", n4)
	}
	if s := &m.d.behindS; s.reserved != 0 || m.behind.reserved.Load() != 0 {
		t.Fatalf("reservations left: host %d, mount %d", s.reserved, m.behind.reserved.Load())
	}
	// The data disk bounds the host too.
	behindHostMax = 1 << 50
	free, ok := m.d.diskFree()
	if !ok {
		t.Skip("no statfs")
	}
	if _, host := m.d.behindBounds(); host > free/2+BlockSize {
		t.Fatalf("host bound %d past half the free disk %d", host, free)
	}
}

// The node keeps one pin per block: a holder that lets go leaves it pinned
// while another holder on this host still needs it.
func TestL2PinsAreHeldPerHolder(t *testing.T) {
	l2 := newPinL2()
	tier := newL2Tier(context.Background(), l2)
	raw := behindTextBytes(rand.New(rand.NewSource(54)), BlockSize)
	sha := sum(raw).String()
	for i := 0; i < 2; i++ {
		if _, err := tier.putPinnedHold(context.Background(), "org", sha, raw, time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	tier.unpin("org", sha)
	tier.unpinForeign("org", sha)
	if _, ok := l2.pinned("org", sha); !ok {
		t.Fatal("unpinned while a holder is left")
	}
	tier.unpin("org", sha)
	if _, ok := l2.pinned("org", sha); ok || tier.held("org", sha) != 0 {
		t.Fatal("still pinned after the last holder")
	}
}

// volume.flush_l2 for a format 2 block that is in S3 as a recipe only (the
// writer's job stored it and died before saying so): flushed, never
// missing.
func TestFlushL2CountsARecipeAsStored(t *testing.T) {
	ctx := context.Background()
	r := newBehindRig(t, 4*BlockSize)
	r.m.st.Policy.FastAck = false // stored as recipes before the ack
	if err := r.m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(55)), BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := r.m.commitEpoch(ctx, takeEpoch(t, r.m)); err != nil {
		t.Fatal(err)
	}
	sha := r.m.ls.Load().base.Blocks[0].String()
	if !r.hasRecipe(sha) {
		t.Fatal("no recipe")
	}
	absent := sum([]byte("never stored")).String()
	res, err := r.m.d.FlushL2(ctx, "org", "mem", []string{sha, absent})
	if err != nil || len(res.Flushed) != 1 || res.Flushed[0] != sha || len(res.Missing) != 1 || res.Missing[0] != absent {
		t.Fatalf("flush_l2: %+v %v", res, err)
	}
}

// The last try of a behind job, and the whole-block fallback, pin the
// blocks on the L2 again.
func TestBehindPinsAgainBeforeItsLastTry(t *testing.T) {
	old := behindRetry
	behindRetry = time.Millisecond
	t.Cleanup(func() { behindRetry = old })
	const size = 8 * BlockSize
	r := newBehindRig(t, size)
	l2 := newPinL2()
	r.m.d.cfg.L2 = l2
	r.m.d.l2 = newL2Tier(r.m.d.ctx, l2)
	r.ch.failAll.Store(true)
	if err := r.m.writeAt(context.Background(), behindTextBytes(rand.New(rand.NewSource(56)), 2*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := r.m.commitEpoch(context.Background(), takeEpoch(t, r.m)); err != nil {
		t.Fatal(err)
	}
	pending := r.cp.reqs[0].PendingBlocks
	r.waitIdle(t)
	l2.pmu.Lock()
	defer l2.pmu.Unlock()
	for _, sha := range pending {
		if n := l2.pinPuts[regionalcache.VolKey("org", sha)]; n != 3 {
			t.Fatalf("block %s pinned %d times, want the ack's, the last try's and the fallback's", sha, n)
		}
	}
}

// A job handed off to the next daemon leaves this one's bounds.
func TestBehindHandoffLeavesTheBound(t *testing.T) {
	r := newBehindRig(t, 8*BlockSize)
	var ho error = ErrHandingOff
	r.ch.failWith.Store(&ho)
	if err := r.m.writeAt(context.Background(), behindTextBytes(rand.New(rand.NewSource(57)), 2*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := r.m.commitEpoch(context.Background(), takeEpoch(t, r.m)); err != nil {
		t.Fatal(err)
	}
	r.waitIdle(t)
	if r.m.behind.bytes.Load() != 0 {
		t.Fatalf("mount still counts %d", r.m.behind.bytes.Load())
	}
}

// A stage a seed is reading is let go only once the seed ends.
func TestSeedingStageReleasedAfterTheSeed(t *testing.T) {
	const size = 48 * BlockSize
	r := newStageRig(t, size)
	m := r.m
	if err := m.writeAt(context.Background(), behindTextBytes(rand.New(rand.NewSource(58)), 33*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	stageIdle(t, m)
	var pins []*stagePin
	m.wb.mu.Lock()
	for _, p := range m.wb.pins {
		p.seeding = true
		pins = append(pins, p)
	}
	m.wb.mu.Unlock()
	m.releaseStaged(0, true)
	if m.d.l1.PinnedBytes() != 33*BlockSize || m.d.stagedBytes.Load() != 33*BlockSize {
		t.Fatalf("let go under a seed: pinned %d, staged %d", m.d.l1.PinnedBytes(), m.d.stagedBytes.Load())
	}
	m.seedDone(pins, nil, nil)
	if m.d.l1.PinnedBytes() != 0 || m.d.stagedBytes.Load() != 0 || len(m.wb.dying) != 0 {
		t.Fatalf("after the seed: pinned %d, staged %d", m.d.l1.PinnedBytes(), m.d.stagedBytes.Load())
	}
}

// A seed's packs are claimed by the job that stores its recipes at most
// stageTakeMax after the seed plus the job's tries: with the pack trust
// window that stays inside the sweep's trash floor.
func TestStageKeepsTheGCMargin(t *testing.T) {
	if sum := stageTakeMax + time.Duration(behindTries)*behindTryCap + volimg.PackTrustedFor; sum >= gcTrashFloor {
		t.Fatalf("a seed of up to %s, %d tries of %s and a pack trusted for %s make %s, not inside the %s trash window",
			stageTakeMax, behindTries, behindTryCap, volimg.PackTrustedFor, sum, gcTrashFloor)
	}
}
