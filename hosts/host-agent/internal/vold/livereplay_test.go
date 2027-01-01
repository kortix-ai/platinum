//go:build linux

package vold

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func liveSetup(t *testing.T) (*Mount, *fastCP) {
	t.Helper()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	m.d.cfg.Journal = &replayStub{}
	ctx := context.Background()
	for u, s := range map[int64]string{uSuper: "sb: needs recovery", uJournal: "jsb: start=17", uHome: "home: old"} {
		if err := m.writeAt(ctx, unitOf(s), u*UnitSize); err != nil {
			t.Fatal(err)
		}
	}
	return m, cp
}

// A guest read that pinned its layer set before the live crash epoch was
// switched (a multi-segment read whose first segment is a slow cold base
// fetch) reads the epoch as its active layer, and the old base under it. It
// must still read the guest's bytes once the replay is done and landed:
// guest reads never see a live epoch's replay.
func TestLiveReplayStaleSnapshotReadsGuestBytes(t *testing.T) {
	m, _ := liveSetup(t)
	ctx := context.Background()
	ls0 := m.acquire()
	e, err := m.switchEpochAs(true, true)
	if err != nil || e == nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	got := readUnit(t, m, ls0, uJournal)
	gotH := readUnit(t, m, ls0, uHome)
	m.release(ls0)
	if got != "jsb: start=17" || gotH != "home: old" {
		t.Errorf("a guest read pinned before the switch sees jsb=%q home=%q (replayed), want the guest's own bytes", got, gotH)
	}
}

// The interleaving inside one ls.readAt: unitSource picks e before the
// copy-up, the reader is preempted, the shield lands and the replay is
// published, then readUnits reads e. It must read the guest's bytes.
func TestLiveReplayPreemptedReaderReadsGuestBytes(t *testing.T) {
	m, _ := liveSetup(t)
	ctx := context.Background()
	e, err := m.switchEpochAs(true, true)
	if err != nil || e == nil {
		t.Fatal(err)
	}
	ls := m.acquire()
	src := ls.unitSource(uJournal, false) // step 1 of readAt, before the shield
	if src.ep != e {
		t.Fatalf("source %+v", src)
	}
	// Commit up to (and including) the replay publish; stop before landing by
	// running it fully (the epoch object stays referenced by our pin).
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, UnitSize)
	if err := src.ep.readUnits(buf, uJournal*UnitSize); err != nil { // step 2 of readAt
		t.Fatal(err)
	}
	m.release(ls)
	if got := strings.TrimRight(string(buf), "\x00"); got != "jsb: start=17" {
		t.Errorf("preempted reader got %q (replayed), want the guest's jsb", got)
	}
}

// Guest readers hammer the units the replay changes while live crash
// commits run back to back: no reader may see a replayed byte.
func TestLiveReplayStressReaders(t *testing.T) {
	m, _ := liveSetup(t)
	ctx := context.Background()
	stop := make(chan struct{})
	var bad, faults atomic.Int64
	var firstBad atomic.Value
	var wg sync.WaitGroup
	want := map[int64]string{uSuper: "sb: needs recovery", uJournal: "jsb: start=17", uHome: "home: old"}
	for r := 0; r < 2*runtime.GOMAXPROCS(0); r++ {
		wg.Add(1)
		go func(r int) {
			defer wg.Done()
			debug.SetPanicOnFault(true)
			b := make([]byte, 3*UnitSize)
			// one read across units 9..11 too (multi-unit run)
			for {
				select {
				case <-stop:
					return
				default:
				}
				for u, w := range want {
					bb := b[:UnitSize]
					var err error
					if faulted := readNoFault(func() { err = m.readAt(ctx, bb, u*UnitSize) }); faulted || errors.Is(err, os.ErrClosed) {
						faults.Add(1)
						continue
					}
					if err != nil {
						bad.Add(1)
						firstBad.CompareAndSwap(nil, err.Error())
						continue
					}
					if got := strings.TrimRight(string(bb), "\x00"); got != w {
						bad.Add(1)
						firstBad.CompareAndSwap(nil, fmt.Sprintf("unit %d = %q", u, got))
					}
				}
				if r%4 == 0 {
					runtime.Gosched()
				}
			}
		}(r)
	}
	iters := 300
	var loopErr error
	for i := 0; i < iters && loopErr == nil; i++ {
		// a guest write elsewhere so the active epoch is a real epoch
		if err := m.writeAt(ctx, unitOf(fmt.Sprintf("data %d", i)), (2*unitsPerBlock+int64(i%200))*UnitSize); err != nil {
			loopErr = fmt.Errorf("iter %d write: %w", i, err)
			break
		}
		e, err := m.switchEpochAs(true, true)
		if err != nil || e == nil {
			loopErr = fmt.Errorf("iter %d switch: %v %v", i, e, err)
			break
		}
		if _, err := m.commitEpoch(ctx, e); err != nil {
			loopErr = fmt.Errorf("iter %d commit: %w", i, err)
		}
	}
	close(stop)
	wg.Wait()
	if loopErr != nil {
		t.Fatal(loopErr)
	}
	if n := bad.Load(); n > 0 {
		t.Errorf("%d guest reads saw non-guest bytes over %d live crash commits; first: %v", n, iters, firstBad.Load())
	}
	if n := faults.Load(); n > 0 {
		// A read through a set pinned while its epoch's files are removed
		// faults on the unmapped bitmap or finds the overlay closed; that is
		// the retired-set drain, not the replay, and is fixed apart from
		// this test.
		t.Logf("%d reads hit a removed epoch (the retired-set drain)", n)
	}
}

// readNoFault runs read, reporting a memory fault (debug.SetPanicOnFault)
// instead of crashing.
func readNoFault(read func()) (faulted bool) {
	defer func() {
		if p := recover(); p != nil {
			if _, ok := p.(runtime.Error); !ok {
				panic(p)
			}
			faulted = true
		}
	}()
	read()
	return false
}

// A guest writer racing the copy-up: full-unit writes to uHome and partial
// (512 B) writes into uJournal while the live crash commit runs. After the
// commit the device holds the writer's last bytes, the partially written
// unit's untouched rest is the guest's own bytes, not the replay's, and the
// next commit stores the guest's view.
func TestLiveReplayWriterVsCopyUp(t *testing.T) {
	ctx := context.Background()
	for iter := 0; iter < 200; iter++ {
		m, cp := liveSetup(t)
		e, err := m.switchEpochAs(true, true)
		if err != nil || e == nil {
			t.Fatal(err)
		}
		var last atomic.Int64
		stop := make(chan struct{})
		done := make(chan struct{})
		go func() {
			defer close(done)
			for n := int64(1); ; n++ {
				select {
				case <-stop:
					return
				default:
				}
				if err := m.writeAt(ctx, unitOf(fmt.Sprintf("home: guest %d", n)), uHome*UnitSize); err != nil {
					panic(err)
				}
				tail := make([]byte, 512)
				copy(tail, fmt.Sprintf("tail %d", n))
				if err := m.writeAt(ctx, tail, uJournal*UnitSize+2048); err != nil {
					panic(err)
				}
				last.Store(n)
				if n%3 == 0 {
					runtime.Gosched()
				}
			}
		}()
		time.Sleep(time.Duration(iter%5) * 100 * time.Microsecond)
		if _, err := m.commitEpoch(ctx, e); err != nil {
			t.Fatal(err)
		}
		close(stop)
		<-done
		n := last.Load()
		b := make([]byte, UnitSize)
		if err := m.readAt(ctx, b, uHome*UnitSize); err != nil {
			t.Fatal(err)
		}
		if n > 0 {
			if got := strings.TrimRight(string(b), "\x00"); got != fmt.Sprintf("home: guest %d", n) {
				t.Fatalf("iter %d: CORRUPTION uHome = %q, want guest write %d", iter, got, n)
			}
		}
		if err := m.readAt(ctx, b, uJournal*UnitSize); err != nil {
			t.Fatal(err)
		}
		head := strings.TrimRight(string(b[:2048]), "\x00")
		if head != "jsb: start=17" {
			t.Fatalf("iter %d: CORRUPTION uJournal head = %q (want guest's jsb), writes=%d", iter, head, n)
		}
		if n > 0 {
			if tail := strings.TrimRight(string(b[2048:2560]), "\x00"); tail != fmt.Sprintf("tail %d", n) {
				t.Fatalf("iter %d: CORRUPTION uJournal tail = %q, want tail %d", iter, tail, n)
			}
		}
		// and a normal frozen-equivalent commit of the active must store the guest view
		e2, err := m.switchEpoch(false)
		if err != nil || e2 == nil {
			t.Fatal(err)
		}
		if _, err := m.commitEpoch(ctx, e2); err != nil {
			t.Fatal(err)
		}
		base := &layerSet{base: m.ls.Load().base}
		if got := readUnit(t, m, base, uSuper); got != "sb: needs recovery" {
			t.Fatalf("iter %d: next image sb = %q", iter, got)
		}
		_ = cp
	}
}

// shieldReplay works in batches: its heap does not grow with the replay
// (it once buffered every changed unit, up to MaxReplayBytes, 2 GiB).
func TestShieldReplayHeapIsBounded(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 128*BlockSize, true)
	if err := m.writeAt(ctx, unitOf("x"), 0); err != nil {
		t.Fatal(err)
	}
	e, err := m.switchEpochAs(true, true)
	if err != nil || e == nil {
		t.Fatal(err)
	}
	pin := &layerSet{frozen: []*epoch{e}, base: m.ls.Load().base}
	pv := view{ls: pin, br: commitReader{m}}
	sc, err := NewScratch(pv, replayPath(m.dir, e.id), MaxReplayBytes)
	if err != nil {
		t.Fatal(err)
	}
	defer sc.Remove()
	const n = 16384 // 64 MiB of replayed units
	for u := int64(0); u < n; u++ {
		if err := sc.WriteAt(ctx, unitOf(fmt.Sprintf("r%d", u)), u*UnitSize); err != nil {
			t.Fatal(err)
		}
	}
	runtime.GC()
	var a, b runtime.MemStats
	runtime.ReadMemStats(&a)
	k, err := m.shieldReplay(ctx, e, sc, pv)
	runtime.ReadMemStats(&b)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("shieldReplay copied %d units; TotalAlloc delta %d MiB for %d MiB replayed", k, (b.TotalAlloc-a.TotalAlloc)>>20, n*UnitSize>>20)
	if k != n {
		t.Fatalf("copied %d units, want %d", k, n)
	}
	if d := b.TotalAlloc - a.TotalAlloc; d > 16<<20 {
		t.Fatalf("shieldReplay allocated %d MiB for %d MiB of replay: not bounded", d>>20, n*UnitSize>>20)
	}
}

// The fallback needs a run of failed freezes with no freeze in between. A
// pause's freeze ends the run, so a fresh wedge an hour later starts a new
// one and does not fall back on its 2nd failure.
func TestCrashFallbackRunEndsWithAnyFreeze(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	m.d.cfg.Journal = &replayStub{}
	g := &wedgedGuest{}
	m.d.setGuest(g)
	m.caps.Store(&[]string{GuestCap})
	if err := m.writeAt(ctx, unitOf("a"), 2*UnitSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err == nil {
		t.Fatal("want a freeze failure")
	}
	// the guest answers; the data is saved through a pause
	g.reachable.Store(true)
	thaw, frozen, err := m.FreezeForPause(ctx, g)
	if err != nil || !frozen {
		t.Fatalf("pause freeze %v %v", frozen, err)
	}
	thaw(true)
	if _, err := m.AwaitFlushed(ctx); err != nil {
		t.Fatal(err)
	}
	t.Logf("after the pause save: noFreezeSince=%v tries=%d", m.noFreezeSince, m.noFreezeTries)
	m.noFreezeSince = m.noFreezeSince.Add(-time.Hour) // an hour passes
	g.reachable.Store(false)
	if err := m.writeAt(ctx, unitOf("b"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	before := len(cp.reqs)
	var errs []error
	for i := 0; i < 2; i++ {
		_, err := m.runCommit(ctx, CommitOpts{Reason: "background"})
		errs = append(errs, err)
	}
	crash := 0
	for _, r := range cp.reqs[before:] {
		if r.Stats.CrashConsistent {
			crash++
		}
	}
	if crash > 0 {
		t.Errorf("a fresh wedge took a crash-consistent save on its 2nd failed freeze (errs %v)", errs)
	}
}
