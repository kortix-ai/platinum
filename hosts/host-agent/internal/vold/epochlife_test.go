//go:build linux

package vold

import (
	"context"
	"fmt"
	"math/rand/v2"
	"os"
	"runtime"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func lifeWrite(t testing.TB, m *Mount, u int64, s string) {
	t.Helper()
	b := make([]byte, UnitSize)
	copy(b, s)
	if err := m.writeAt(context.Background(), b, u*UnitSize); err != nil {
		t.Fatal(err)
	}
}

// readPinned reads unit u through a pinned set, turning a fault on an
// unmapped bitmap into a test failure instead of a crash.
func readPinned(t *testing.T, m *Mount, ls *layerSet, u int64) (got string) {
	t.Helper()
	old := debug.SetPanicOnFault(true)
	defer debug.SetPanicOnFault(old)
	defer func() {
		if p := recover(); p != nil {
			t.Fatalf("a read through a pinned layer set faulted: its epoch was freed under it: %v", p)
		}
	}()
	b := make([]byte, UnitSize)
	if err := ls.readAt(context.Background(), m, b, u*UnitSize, false); err != nil {
		t.Fatalf("read through the pinned set: %v", err)
	}
	return strings.TrimRight(string(b), "\x00")
}

func epochFileGone(m *Mount, id int) bool {
	op, bp := epochPaths(m.dir, id)
	_, e1 := os.Stat(op)
	_, e2 := os.Stat(bp)
	return os.IsNotExist(e1) && os.IsNotExist(e2)
}

// A reader pins {active: e2, frozen: [e1]} (a guest read whose first segment
// is a slow base fetch). e1 lands, then e2 is frozen and lands too. e2 is in
// the pinned set, so its files must outlive that pin, though the set was
// retired before e2's own landing.
func TestEpochOutlivesSetPinnedBeforeEarlierLanding(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 8*BlockSize, true)
	lifeWrite(t, m, 3, "one")
	e1 := takeEpoch(t, m)
	pinned := m.acquire()
	if _, err := m.commitEpoch(ctx, e1); err != nil {
		t.Fatal(err)
	}
	lifeWrite(t, m, 4, "two")
	e2 := takeEpoch(t, m)
	if e2 != pinned.active {
		t.Fatal("the pinned set's active epoch is not the one frozen")
	}
	if _, err := m.commitEpoch(ctx, e2); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond) // any release that would run, has
	if got := readPinned(t, m, pinned, 4); got != "two" {
		t.Fatalf("unit 4 through the pinned set = %q", got)
	}
	if epochFileGone(m, e2.id) {
		t.Fatal("e2's files were removed while a pinned set still reads it")
	}
	m.release(pinned)
	waitFor(t, "the landed epochs' files to go", func() bool { return epochFileGone(m, e1.id) && epochFileGone(m, e2.id) })
}

// The same pin across a retire: the retire releases the epochs of the set it
// replaces, and an older retired set still pinned reads them too.
func TestRetireKeepsEpochsOfOlderPinnedSet(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 8*BlockSize, true)
	lifeWrite(t, m, 3, "one")
	e1 := takeEpoch(t, m)
	pinned := m.acquire() // {active: e2, frozen: [e1]}
	if _, err := m.commitEpoch(ctx, e1); err != nil {
		t.Fatal(err)
	}
	lifeWrite(t, m, 4, "two")
	m.d.retireOnce(m)
	time.Sleep(50 * time.Millisecond)
	if got := readPinned(t, m, pinned, 4); got != "two" {
		t.Fatalf("unit 4 through the pinned set = %q", got)
	}
	a := pinned.active
	m.release(pinned)
	waitFor(t, "the retired mount's epoch to close", func() bool { return a.freed.Load() })
}

// Readers, some holding their pin across several landings, against rapid
// write, switch and commit cycles. Run with -race.
func TestEpochLifetimeStress(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 8*BlockSize, true)
	lifeWrite(t, m, 1, "stable")
	stop := make(chan struct{})
	var wg sync.WaitGroup
	var bad atomic.Int64
	var first atomic.Value
	fail := func(s string) {
		bad.Add(1)
		first.CompareAndSwap(nil, s)
	}
	for r := 0; r < 2*runtime.GOMAXPROCS(0); r++ {
		wg.Add(1)
		go func(r int) {
			defer wg.Done()
			debug.SetPanicOnFault(true)
			defer func() {
				if p := recover(); p != nil {
					fail(fmt.Sprintf("reader %d faulted: %v\n%s", r, p, debug.Stack()))
				}
			}()
			rng := rand.New(rand.NewPCG(uint64(r), 1))
			b := make([]byte, UnitSize)
			for {
				select {
				case <-stop:
					return
				default:
				}
				ls := m.acquire()
				if r%2 == 0 {
					// A slow read: the pin spans landings.
					time.Sleep(time.Duration(rng.IntN(500)) * time.Microsecond)
				}
				if err := ls.readAt(ctx, m, b, UnitSize, false); err != nil {
					fail(err.Error())
				} else if got := strings.TrimRight(string(b), "\x00"); got != "stable" {
					fail(fmt.Sprintf("unit 1 = %q", got))
				}
				u := 2*unitsPerBlock + int64(rng.IntN(64))
				if err := ls.readAt(ctx, m, b, u*UnitSize, false); err != nil {
					fail(err.Error())
				}
				m.release(ls)
			}
		}(r)
	}
	var eps []*epoch
	for i := 0; i < 300; i++ {
		lifeWrite(t, m, 2*unitsPerBlock+int64(i%64), fmt.Sprintf("data %d", i))
		e := takeEpoch(t, m)
		eps = append(eps, e)
		if _, err := m.commitEpoch(ctx, e); err != nil {
			close(stop)
			wg.Wait()
			t.Fatal(err)
		}
	}
	close(stop)
	wg.Wait()
	if n := bad.Load(); n > 0 {
		t.Fatalf("%d bad reads; first: %v", n, first.Load())
	}
	// Nothing leaks: once the readers are gone every landed epoch goes.
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		var left []string
		for _, e := range eps {
			if !epochFileGone(m, e.id) {
				left = append(left, fmt.Sprintf("%d(users=%d released=%v freed=%v)", e.id, e.users.Load(), e.free.Load() != nil, e.freed.Load()))
			}
		}
		if len(left) == 0 {
			break
		}
		if time.Now().After(end) {
			cur := m.acquire()
			t.Fatalf("landed epochs still on disk: %v; current set refs=%d", left, cur.refs.Load()-1)
		}
	}
}

// panicCP fails a commit the hard way: a panic inside the try, which
// runCommit recovers.
type panicCP struct{ *fastCP }

func (panicCP) SubmitCommit(context.Context, CommitReq) (CommitResp, error) {
	panic("a fault inside the commit")
}

// A commit try that panics still unpins the set it read its epoch through:
// otherwise the retire that follows could never free the epoch, and its
// files, mappings and retired directory stayed until a restart.
func TestCommitPanicUnpins(t *testing.T) {
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	lifeWrite(t, m, 3, "one")
	e := takeEpoch(t, m)
	m.d.cfg.CP = panicCP{cp}
	pinned := m.ls.Load()
	func() {
		defer func() { _ = recover() }() // runCommit's recover
		m.commitMu.Lock()
		defer m.commitMu.Unlock()
		_, _ = m.drainFrozen(context.Background())
		t.Fatal("the commit did not panic")
	}()
	if r := pinned.refs.Load(); r != 0 {
		t.Fatalf("the set the panicked try pinned has refs=%d", r)
	}
	m.d.retireOnce(m)
	waitFor(t, "the retired mount's epoch to be freed", e.freed.Load)
}

// The read path: pin, read units held by an epoch, unpin.
func BenchmarkReadPinnedEpoch(b *testing.B) {
	m := newTestMount(b, 8*BlockSize)
	for u := int64(0); u < 64; u++ {
		lifeWrite(b, m, u, fmt.Sprintf("u%d", u))
	}
	b.SetBytes(UnitSize)
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		p := make([]byte, UnitSize)
		var u int64
		for pb.Next() {
			if err := m.readAt(context.Background(), p, (u%64)*UnitSize); err != nil {
				b.Error(err)
				return
			}
			u++
		}
	})
}
