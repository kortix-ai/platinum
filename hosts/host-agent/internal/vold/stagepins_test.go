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

// pinL2 is a regional cache node seen from one host: one pin per key for
// this host (holder pins, with extend), or, legacy, one pin per key for
// every host, without extend.
type pinL2 struct {
	memL2
	pmu      sync.Mutex
	pins     map[string]time.Time
	pinPuts  map[string]int
	extends  map[string]int
	unpinErr bool
	legacy   bool
	// batches are the sizes of the batch extend requests, singles the
	// count of one-block extends.
	batches []int
	singles int
}

func newPinL2() *pinL2 {
	return &pinL2{memL2: memL2{m: map[string][]byte{}}, pins: map[string]time.Time{}, pinPuts: map[string]int{}, extends: map[string]int{}}
}

func (l *pinL2) PinCapsFor(string) (bool, bool) {
	l.pmu.Lock()
	defer l.pmu.Unlock()
	return !l.legacy, !l.legacy
}

func (l *pinL2) ExtendPin(ctx context.Context, key string, until time.Time) error {
	l.pmu.Lock()
	l.singles++
	l.pmu.Unlock()
	return l.extendOne(ctx, key, until)
}

// ExtendPins is the batch extend: the blocks not extended, with why.
func (l *pinL2) ExtendPins(ctx context.Context, keys []string, until time.Time) map[string]error {
	l.pmu.Lock()
	l.batches = append(l.batches, len(keys))
	l.pmu.Unlock()
	var failed map[string]error
	for _, k := range keys {
		if err := l.extendOne(ctx, k, until); err != nil {
			if failed == nil {
				failed = map[string]error{}
			}
			failed[k] = err
		}
	}
	return failed
}

// restart is a node restart: its blocks and its pins are gone.
func (l *pinL2) restart() {
	l.mu.Lock()
	l.m = map[string][]byte{}
	l.mu.Unlock()
	l.pmu.Lock()
	l.pins = map[string]time.Time{}
	l.pmu.Unlock()
}

func (l *pinL2) extendOne(ctx context.Context, key string, until time.Time) error {
	l.pmu.Lock()
	defer l.pmu.Unlock()
	if l.legacy {
		return regionalcache.ErrUnsupported
	}
	if _, err := l.memL2.Get(ctx, key); err != nil {
		return regionalcache.ErrMiss
	}
	l.pins[key] = until
	l.extends[key]++
	return nil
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
	past := time.Now().Add(-time.Second)
	m.d.lingerMu.Lock()
	for k := range m.d.linger {
		m.d.linger[k] = past
	}
	for i := range m.d.lingerQ {
		m.d.lingerQ[i].until = past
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
	l2.pmu.Lock()
	extended, rewritten := len(l2.extends), 0
	for _, n := range l2.pinPuts {
		if n > 1 {
			rewritten++
		}
	}
	l2.pmu.Unlock()
	if extended != 16 || rewritten != 0 {
		t.Fatalf("refresh extended %d pins and wrote %d blocks again, want 16 and none", extended, rewritten)
	}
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
}

// The host's unsaved bound never passes what the data disk can still take:
// what is already unsaved and staged, plus half of the free space less a
// twentieth of the disk.
func TestBehindBoundsFollowTheDisk(t *testing.T) {
	old := behindHostMax
	behindHostMax = 1 << 50
	t.Cleanup(func() { behindHostMax = old })
	m := newTestMount(t, BlockSize)
	m.d.statDisk = func(string) (int64, int64, error) { return 100 << 30, 25 << 30, nil }
	m.d.diskAt.Store(0)
	if _, host := m.d.behindBounds(); host != 10<<30 {
		t.Fatalf("host bound %d MiB on a disk with 20 GiB usable, want 10240", host>>20)
	}
	m.d.stagedBytes.Add(2 << 30)
	defer m.d.stagedBytes.Add(-2 << 30)
	if _, host := m.d.behindBounds(); host != 12<<30 {
		t.Fatalf("host bound %d MiB with 2 GiB staged, want 12288", host>>20)
	}
	// A disk that cannot be read leaves the bound as derived.
	m.d.statDisk = func(string) (int64, int64, error) { return 0, 0, errors.New("statfs") }
	m.d.diskAt.Store(0)
	if _, host := m.d.behindBounds(); host != 1<<50 {
		t.Fatalf("unreadable disk: host bound %d", host)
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
	if r := tier.unpin("org", sha, false); r != pinHeld {
		t.Fatalf("first of two holders: %v", r)
	}
	tier.unpinForeign("org", sha)
	if _, ok := l2.pinned("org", sha); !ok {
		t.Fatal("unpinned while a holder is left")
	}
	if r := tier.unpin("org", sha, false); r != pinReleased {
		t.Fatalf("last holder: %v", r)
	}
	if _, ok := l2.pinned("org", sha); ok || tier.held("org", sha) != 0 {
		t.Fatal("still pinned after the last holder")
	}
}

// A node that has not said its pins are per holder and extendable gets no
// stages: one let go could never be unpinned there (another host may lean
// on its one pin), and would count against the bounds for an hour. The
// commit still acknowledges behind, pinning at its ack. And there a block
// not stored is never unpinned: its pin lingers against the bounds until it
// runs out, and a later unpin of the stored block clears the entry.
func TestNoStagingOnANodeWithoutPinCaps(t *testing.T) {
	const size = 48 * BlockSize
	ctx := context.Background()
	r, l2 := newPinStageRig(t, size)
	l2.legacy = true
	m := r.m
	if err := m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(59)), 33*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	stageIdle(t, m)
	if n := stagedCount(m); n != 0 || l2.count() != 0 || m.d.wb.noCaps.Load() == 0 {
		t.Fatalf("staged %d, %d pins on the node, %d refused for caps", n, l2.count(), m.d.wb.noCaps.Load())
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	if n := len(r.cp.reqs[0].PendingBlocks); n != 33 {
		t.Fatalf("pending %d: the commit did not ack behind", n)
	}
	r.waitIdle(t)
	m.wbForget(e.id)

	one := sum([]byte("one")).String()
	if _, err := m.d.l2.putPinnedHold(ctx, "org", one, []byte("one"), time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	m.d.releaseL2("org", one, false, time.Now().Add(time.Hour))
	if _, ok := l2.pinned("org", one); !ok || m.d.lingerBytes() != BlockSize {
		t.Fatalf("an unstored block unpinned on a legacy node (pinned %v, lingering %d)", ok, m.d.lingerBytes())
	}
	if _, err := m.d.l2.putPinnedHold(ctx, "org", one, []byte("one"), time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	m.d.releaseL2("org", one, true, time.Time{})
	if _, ok := l2.pinned("org", one); ok || m.d.lingerBytes() != 0 {
		t.Fatalf("stored: pinned %v, lingering %d", ok, m.d.lingerBytes())
	}
}

// Refresh extends pins without a write, and writes again only a block the
// node lost. Once the node stops extending, nothing is written: the stages
// go stale and the ack pins their blocks again.
func TestRefreshExtendsAndRewritesOnlyWhatTheNodeLost(t *testing.T) {
	const size = 48 * BlockSize
	r, l2 := newPinStageRig(t, size)
	m := r.m
	if err := m.writeAt(context.Background(), behindTextBytes(rand.New(rand.NewSource(61)), 33*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	stageIdle(t, m)
	var lost string
	m.wb.mu.Lock()
	for k, p := range m.wb.pins {
		p.at = p.at.Add(-stageFresh)
		lost = k
	}
	m.wb.mu.Unlock()
	l2.mu.Lock()
	delete(l2.m, regionalcache.VolKey("org", lost))
	l2.mu.Unlock()
	m.d.wb.refreshStaged(m)
	l2.pmu.Lock()
	if len(l2.extends) != 32 || l2.pinPuts[regionalcache.VolKey("org", lost)] != 2 {
		t.Errorf("extended %d, the lost block written %d times", len(l2.extends), l2.pinPuts[regionalcache.VolKey("org", lost)])
	}
	if len(l2.batches) != 1 || l2.batches[0] != 33 || l2.singles != 0 {
		t.Errorf("extend requests: batches %v, %d single; want one batch of the 33 staged blocks", l2.batches, l2.singles)
	}
	l2.legacy = true
	l2.pmu.Unlock()
	puts := func() int {
		l2.pmu.Lock()
		defer l2.pmu.Unlock()
		n := 0
		for _, c := range l2.pinPuts {
			n += c
		}
		return n
	}
	m.wb.mu.Lock()
	for _, p := range m.wb.pins {
		p.at = time.Now().Add(-stageRefreshAfter - time.Second)
	}
	m.wb.mu.Unlock()
	m.d.wb.refreshStaged(m)
	m.d.wb.refreshStaged(m) // marked legacy: not tried again
	if n := puts(); n != 34 {
		t.Fatalf("%d pinned writes on a node that stopped extending, want 34", n)
	}
	m.wb.mu.Lock()
	for _, p := range m.wb.pins {
		if !p.legacy {
			t.Error("a stage on a node that stopped extending not marked")
		}
	}
	m.wb.mu.Unlock()
}

// A restarted daemon holds the L2 pins its markers name, so a stage of the
// same block let go meanwhile cannot unpin what the recovered commit needs.
func TestRecoveredPinsAreHeld(t *testing.T) {
	r := newBehindRig(t, 8*BlockSize)
	l2 := newPinL2()
	r.m.d.cfg.L2 = l2
	r.m.d.l2 = newL2Tier(r.m.d.ctx, l2)
	r.m.d.behindS.manual = true // no job runs: the restart below plays it
	if err := r.m.writeAt(context.Background(), behindTextBytes(rand.New(rand.NewSource(62)), 2*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := r.m.commitEpoch(context.Background(), takeEpoch(t, r.m)); err != nil {
		t.Fatal(err)
	}
	pending := r.cp.reqs[0].PendingBlocks
	// A new process: no holds, no runs.
	tier := r.m.d.l2
	tier.mu.Lock()
	tier.holds = nil
	tier.mu.Unlock()
	r.m.d.behindS.mu.Lock()
	r.m.d.behindS.runs, r.m.d.behindS.bytes = nil, 0
	r.m.d.behindS.mu.Unlock()
	r.m.d.requeueFastAck()
	if len(pending) == 0 {
		t.Fatal("nothing pending")
	}
	for _, sha := range pending {
		if tier.held("org", sha) < 1 {
			t.Fatalf("block %s not held after the restart", sha)
		}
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
	sha := blockAt(t, r.m.ls.Load().base, 0).String()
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
		key := regionalcache.VolKey("org", sha)
		if n := l2.pinPuts[key]; n != 1 {
			t.Fatalf("block %s written %d times, want the ack's only: the node still had it", sha, n)
		}
		if n := l2.extends[key]; n != 2 {
			t.Fatalf("block %s pin extended %d times, want the last try's and the fallback's", sha, n)
		}
	}
	if len(l2.batches) != 2 || l2.singles != 0 {
		t.Fatalf("extend requests: batches %v, %d single; want one batch per pass", l2.batches, l2.singles)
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

// The L2 pins of a running job are extended every few minutes, so a node
// that restarted mid-job (forgetting its pins and blocks) is told again soon:
// the blocks it lost are written to it again, pinned, long before the job's
// last try.
func TestRunningBehindJobReextendsItsPins(t *testing.T) {
	old := behindRepinEvery
	behindRepinEvery = 20 * time.Millisecond
	t.Cleanup(func() { behindRepinEvery = old })
	const size = 8 * BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	l2 := newPinL2()
	r.m.d.cfg.L2 = l2
	r.m.d.l2 = newL2Tier(r.m.d.ctx, l2)
	if err := r.m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(71)), 3*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, r.m)
	r.ch.hold(e.commitID) // the job waits for the test, running
	if _, err := r.m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	pending := r.cp.reqs[0].PendingBlocks
	if len(pending) != 3 {
		t.Fatalf("pending %d", len(pending))
	}
	// The passes extend the pins of the blocks the node has.
	eventually(t, "a periodic extend of every pending block", func() bool {
		l2.pmu.Lock()
		defer l2.pmu.Unlock()
		for _, sha := range pending {
			if l2.extends[regionalcache.VolKey("org", sha)] < 2 {
				return false
			}
		}
		return true
	})
	l2.pmu.Lock()
	puts := 0
	for _, n := range l2.pinPuts {
		puts += n
	}
	if len(l2.batches) == 0 || l2.singles != 0 || puts != 3 {
		t.Fatalf("batches %v, %d single extends, %d pinned writes: want batches only and no write while the node has the blocks", l2.batches, l2.singles, puts)
	}
	l2.pmu.Unlock()

	// The node restarts: its pins and blocks are gone. The next pass writes
	// the blocks again, pinned.
	l2.restart()
	eventually(t, "the blocks pinned again after the node restart", func() bool {
		for _, sha := range pending {
			if _, ok := l2.pinned("org", sha); !ok {
				return false
			}
		}
		return true
	})
	// The job ends: the passes stop, and none pins a block after the job's
	// pins were released.
	r.ch.letGo()
	r.waitIdle(t)
	l2.pmu.Lock()
	before := len(l2.batches)
	l2.pmu.Unlock()
	time.Sleep(10 * behindRepinEvery)
	l2.pmu.Lock()
	defer l2.pmu.Unlock()
	if len(l2.batches) != before {
		t.Fatalf("%d extend requests after the job ended", len(l2.batches)-before)
	}
}

// A node that cannot extend is left alone by the periodic pass (it would be
// a full rewrite every few minutes).
func TestPeriodicRepinSkipsANodeThatCannotExtend(t *testing.T) {
	old := behindRepinEvery
	behindRepinEvery = 10 * time.Millisecond
	t.Cleanup(func() { behindRepinEvery = old })
	ctx := context.Background()
	r := newBehindRig(t, 8*BlockSize)
	l2 := newPinL2()
	r.m.d.cfg.L2 = l2
	r.m.d.l2 = newL2Tier(r.m.d.ctx, l2)
	if err := r.m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(72)), 2*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, r.m)
	r.ch.hold(e.commitID)
	if _, err := r.m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	l2.pmu.Lock()
	l2.legacy = true
	l2.pmu.Unlock()
	eventually(t, "periodic passes on a legacy node", func() bool {
		l2.pmu.Lock()
		defer l2.pmu.Unlock()
		return len(l2.batches) >= 3
	})
	l2.pmu.Lock()
	puts := 0
	for _, n := range l2.pinPuts {
		puts += n
	}
	l2.pmu.Unlock()
	if puts != 2 {
		t.Fatalf("%d pinned writes: the periodic pass rewrote blocks on a node that cannot extend", puts)
	}
	r.ch.letGo()
	r.waitIdle(t)
}

// singlePinL2 is a node client of the previous build: it extends one block
// at a time and has no batch call.
type singlePinL2 struct {
	memL2
	n *pinL2
}

func (l *singlePinL2) PinCapsFor(k string) (bool, bool) { return l.n.PinCapsFor(k) }
func (l *singlePinL2) ExtendPin(ctx context.Context, k string, u time.Time) error {
	return l.n.ExtendPin(ctx, k, u)
}
func (l *singlePinL2) PutPinned(ctx context.Context, k string, b []byte, u time.Time) (string, error) {
	return l.n.PutPinned(ctx, k, b, u)
}
func (l *singlePinL2) Unpin(ctx context.Context, k string) error { return l.n.Unpin(ctx, k) }

// An L2 client without a batch call is extended block by block: the same
// result, one request each.
func TestExtendPinsFallsBackToSingles(t *testing.T) {
	n := newPinL2()
	tier := newL2Tier(context.Background(), &singlePinL2{n: n})
	var shas []string
	for i := 0; i < 5; i++ {
		raw := behindTextBytes(rand.New(rand.NewSource(int64(80+i))), BlockSize)
		sha := sum(raw).String()
		shas = append(shas, sha)
		if i < 4 { // the fifth is one the node never had
			if _, err := n.PutPinned(context.Background(), regionalcache.VolKey("org", sha), raw, time.Now().Add(time.Minute)); err != nil {
				t.Fatal(err)
			}
		}
	}
	failed := tier.extendPins(context.Background(), "org", shas, time.Now().Add(time.Hour))
	if len(failed) != 1 || !errors.Is(failed[shas[4]], regionalcache.ErrMiss) {
		t.Fatalf("failed %v, want only the last block, a miss", failed)
	}
	if n.singles != 5 || len(n.batches) != 0 {
		t.Fatalf("%d single extends and batches %v", n.singles, n.batches)
	}
}
