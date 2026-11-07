//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// pt-volfs parses guest-written ext4 and asks for whatever offsets it finds
// there. Every range outside the image is an error, never an index past the
// dirty bitmap (which took the whole daemon, and every mount on the host,
// down).
func TestReadsOutsideTheImageFail(t *testing.T) {
	const size = 4 * BlockSize
	m := newTestMount(t, size)
	ctx := context.Background()
	v := view{ls: m.ls.Load(), br: m}
	for _, c := range []struct {
		off int64
		n   int
		ok  bool
	}{
		{0, UnitSize, true},
		{size - UnitSize, UnitSize, true},
		{size, 0, true},
		{size, 1, false},
		{size - 1, 2, false},
		{0xFFFFFFF0 * 4096, 4096, false},
		{-4096, 4096, false},
		{1<<63 - 1, 4096, false},
	} {
		err := v.ReadAt(ctx, make([]byte, c.n), c.off)
		if (err == nil) != c.ok {
			t.Errorf("read %d+%d: err=%v, want ok=%v", c.off, c.n, err, c.ok)
		}
		if err != nil && !errors.Is(err, syscall.EIO) {
			t.Errorf("read %d+%d: %v is not EIO", c.off, c.n, err)
		}
	}
	sc, err := NewScratch(v, filepath.Join(t.TempDir(), "replay"), UnitSize*4)
	if err != nil {
		t.Fatal(err)
	}
	defer sc.Remove()
	if err := sc.WriteAt(ctx, make([]byte, 8), size-4); !errors.Is(err, syscall.EIO) {
		t.Errorf("scratch write past the end: %v", err)
	}
	if err := sc.ReadAt(ctx, make([]byte, 8), -8); !errors.Is(err, syscall.EIO) {
		t.Errorf("scratch read before the start: %v", err)
	}
}

// A guest picks its journal size; a replay that rewrites more than the cap
// fails the commit instead of growing without bound, and what it rewrote so
// far lives in a file, not on the heap.
func TestScratchIsCapped(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	ctx := context.Background()
	sc, err := NewScratch(view{ls: m.ls.Load(), br: m}, filepath.Join(t.TempDir(), "replay"), 3*UnitSize)
	if err != nil {
		t.Fatal(err)
	}
	defer sc.Remove()
	unit := make([]byte, UnitSize)
	for u := int64(0); u < 3; u++ {
		unit[0] = byte(u + 1)
		if err := sc.WriteAt(ctx, unit, u*UnitSize); err != nil {
			t.Fatalf("unit %d: %v", u, err)
		}
	}
	if err := sc.WriteAt(ctx, unit, 1*UnitSize); err != nil { // a rewrite costs nothing
		t.Fatal(err)
	}
	if err := sc.WriteAt(ctx, unit[:10], 10*UnitSize+5); !errors.Is(err, ErrReplayTooLarge) {
		t.Fatalf("over the cap: %v", err)
	}
	got := make([]byte, 1)
	if err := sc.ReadAt(ctx, got, 2*UnitSize); err != nil || got[0] != 3 {
		t.Fatalf("read back: %v %v", got, err)
	}
}

// A request that trips a bug fails with EIO; the daemon keeps serving.
func TestHandleRecovers(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.ls.Store(nil) // any dereference in the request path now panics
	r := &ublk.Request{Ctx: context.Background(), Op: ublk.OpRead, Off: 0, Len: UnitSize, Buf: make([]byte, UnitSize)}
	if got := m.handle(r); got != -int32(syscall.EIO) {
		t.Fatalf("handle = %d, want -EIO", got)
	}
}

// A request that reads an epoch whose files were unmapped under it (the
// use-after-unmap a racing retire caused) fails with EIO. Before, the fault
// was a SIGSEGV that ended the daemon: every mount on the host stalled until
// the next daemon recovered them, and this test binary died with it.
//
// The fault hit a live epoch, so the mount is fenced: once the address is
// mapped again (the next epoch's bitmap tends to land there), its reads no
// longer fault and would be answered from foreign bytes. Every request then
// fails, nothing commits, and the stats say so for the host agent to hand
// the daemon off.
func TestHandleSurvivesUnmappedEpoch(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	ctx := context.Background()
	w := &ublk.Request{Ctx: ctx, Op: ublk.OpWrite, Off: 0, Len: UnitSize, Buf: bytes.Repeat([]byte{7}, UnitSize)}
	if got := m.handle(w); got != int32(UnitSize) {
		t.Fatalf("write = %d", got)
	}
	bm := m.ls.Load().active.bm
	old, n := bm.mem, len(bm.mem)
	if err := syscall.Munmap(old); err != nil { // the slices into it stay, as after a racing close
		t.Fatal(err)
	}
	r := &ublk.Request{Ctx: ctx, Op: ublk.OpRead, Off: 0, Len: UnitSize, Buf: make([]byte, UnitSize)}
	if got := m.handle(r); got != -int32(syscall.EIO) {
		t.Fatalf("read of an unmapped epoch = %d, want -EIO", got)
	}
	if !m.faulted.Load() {
		t.Fatal("a fault in the live epoch's mapping did not fence the mount")
	}
	// The address is mapped again: no fault now, so only the fence keeps
	// the read from being served from the new mapping's zeros.
	fresh, err := syscall.Mmap(-1, 0, n, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_ANON|syscall.MAP_PRIVATE)
	if err != nil {
		t.Fatal(err)
	}
	bm.mem = fresh // the cleanup unmaps the replacement
	for _, op := range []uint8{ublk.OpRead, ublk.OpWrite} {
		r := &ublk.Request{Ctx: ctx, Op: op, Off: 0, Len: UnitSize, Buf: make([]byte, UnitSize)}
		if got := m.handle(r); got != -int32(syscall.EIO) {
			t.Fatalf("op %d on a fenced mount = %d, want -EIO", op, got)
		}
	}
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "api"}); !errors.Is(err, errMountFaulted) {
		t.Fatalf("commit of a fenced mount: %v, want errMountFaulted", err)
	}
	if st, _, _ := m.stats(false); !st.Faulted || st.Clean {
		t.Fatalf("stats of a fenced mount: faulted=%v clean=%v", st.Faulted, st.Clean)
	}
}

// On a root disk the request whose fault fenced the mount is held too, not
// answered EIO (which can abort the guest's ext4 journal or SIGBUS its
// init): the next daemon gets it reissued. A device that stops ends it.
func TestRootRequestThatFaultsIsHeld(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.st.MountPath = "/"
	ctx := context.Background()
	w := &ublk.Request{Ctx: ctx, Op: ublk.OpWrite, Off: 0, Len: UnitSize, Buf: bytes.Repeat([]byte{7}, UnitSize)}
	if got := m.handle(w); got != int32(UnitSize) {
		t.Fatalf("write = %d", got)
	}
	bm := m.ls.Load().active.bm
	n := len(bm.mem)
	if err := syscall.Munmap(bm.mem); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		// The cleanup unmaps a replacement, never the unmapped range.
		if fresh, err := syscall.Mmap(-1, 0, n, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_ANON|syscall.MAP_PRIVATE); err == nil {
			bm.mem = fresh
		}
	})
	dev, stop := context.WithCancel(ctx)
	got := make(chan int32, 1)
	go func() {
		got <- m.handle(&ublk.Request{Ctx: dev, Op: ublk.OpRead, Off: 0, Len: UnitSize, Buf: make([]byte, UnitSize)})
	}()
	eventually(t, "the fault fenced the root mount", m.faulted.Load)
	select {
	case r := <-got:
		t.Fatalf("the faulting root request answered %d; want it held", r)
	case <-time.After(200 * time.Millisecond):
	}
	stop()
	select {
	case r := <-got:
		if r != -int32(syscall.EIO) {
			t.Fatalf("a stopped device's held request = %d, want -EIO", r)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the held request outlived its device")
	}
}

// A fault outside the mount's live epochs (a stale reader of a retired one)
// fails only its own work: the mount keeps serving. The same fault anywhere
// safely runs (prefetch, the commit's helpers) is an error, not a crash.
func TestStaleFaultDoesNotFenceTheMount(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	gone, err := syscall.Mmap(-1, 0, 4096, syscall.PROT_READ, syscall.MAP_ANON|syscall.MAP_PRIVATE)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Munmap(gone); err != nil {
		t.Fatal(err)
	}
	var p any
	func() {
		defer faultsAsPanics()()
		defer func() { p = recover() }()
		faultSink = uint64(gone[0])
	}()
	if _, ok := memFault(p); !ok {
		t.Fatalf("recovered %v, want a memory fault", p)
	}
	m.notePanic("stale reader", p)
	if m.faulted.Load() {
		t.Fatal("a fault outside the live epochs fenced the mount")
	}
	if err := safely(func() error { faultSink = uint64(gone[0]); return nil }); err == nil {
		t.Fatal("safely: a fault on unmapped memory read as success")
	}
	if err := volimg.Safely(func() error { faultSink = uint64(gone[0]); return nil }); err == nil {
		t.Fatal("volimg.Safely: a fault on unmapped memory read as success")
	}
	r := &ublk.Request{Ctx: context.Background(), Op: ublk.OpRead, Off: 0, Len: UnitSize, Buf: make([]byte, UnitSize)}
	if got := m.handle(r); got != int32(UnitSize) {
		t.Fatalf("read after a stale fault = %d", got)
	}
}

// A commit that faults while the guest is frozen thaws it on the way out,
// instead of leaving the guest's writers held until its own watchdog.
func TestCommitPanicWhileFrozenThaws(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	if err := m.writeAt(context.Background(), make([]byte, UnitSize), 0); err != nil {
		t.Fatal(err)
	}
	g := &unmapOnFreeze{fakeGuest: fakeGuest{caps: []string{GuestCap}}, m: m}
	m.d.cfg.Guest = g
	_, err := m.runCommit(context.Background(), CommitOpts{Reason: "api"})
	if err == nil {
		t.Fatal("a commit that faulted reported success")
	}
	if g.freezes != 1 || g.thaws != 1 {
		t.Fatalf("freezes=%d thaws=%d, want the frozen guest thawed once", g.freezes, g.thaws)
	}
	if !m.faulted.Load() {
		t.Fatal("the fault in the live epoch did not fence the mount")
	}
}

// A fault only the chunk planner sees (its goroutines read the epoch through
// Dirty and the image, under volimg.Safely, whose recover returns it as an
// error) fences the mount like one in vold's own goroutines: the commit
// fails, and no retry can commit bytes read from a reused address.
func TestPlannerFaultFencesTheMount(t *testing.T) {
	m, _, _ := newFastMount(t, 4*BlockSize, true)
	m.d.cfg.Store, m.d.cfg.Index = chunkStore{volimg.NewMemStore()}, &fakeIndex{pageBytes: 64}
	m.st.Policy.Format = FormatChunked
	var e *epoch
	m.d.cfg.Chunks = chunkerFunc(func(ctx context.Context, r ChunkedReq) (ChunkedResult, error) {
		bm := e.bm
		if err := syscall.Munmap(bm.mem); err != nil {
			return ChunkedResult{}, err
		}
		bm.mem = nil // already unmapped: the cleanup must not unmap it again
		err := volimg.Safely(func() error { r.Dirty(0); return nil })
		if err == nil {
			t.Error("the planner's read of an unmapped epoch did not fault")
		}
		return ChunkedResult{}, err
	})
	if err := m.writeAt(context.Background(), bytes.Repeat([]byte{7}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	e = takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err == nil {
		t.Fatal("a commit whose planner faulted reported success")
	}
	if !m.faulted.Load() {
		t.Fatal("a planner fault in the epoch being committed did not fence the mount")
	}
	if _, err := m.runCommit(context.Background(), CommitOpts{Reason: "api"}); !errors.Is(err, errMountFaulted) {
		t.Fatalf("commit after a planner fault: %v, want errMountFaulted", err)
	}
}

// unmapOnFreeze unmaps the active epoch's bitmap as the guest freezes: the
// commit's next read of it, before the thaw, faults.
type unmapOnFreeze struct {
	fakeGuest
	m     *Mount
	thaws int
}

func (g *unmapOnFreeze) Freeze(ctx context.Context, sb, serial string, hold time.Duration) error {
	bm := g.m.ls.Load().active.bm
	if err := syscall.Munmap(bm.mem); err != nil {
		return err
	}
	bm.mem = nil // already unmapped: the cleanup must not unmap it again
	return g.fakeGuest.Freeze(ctx, sb, serial, hold)
}

func (g *unmapOnFreeze) Thaw(context.Context, string, string) error {
	g.thaws++
	return nil
}

// faultSink keeps a read the test means to fault from being optimized away.
var faultSink uint64

type fakeGuest struct {
	caps      []string
	freezeErr error
	freezes   int
}

func (g *fakeGuest) Caps(context.Context, string) ([]string, error) { return g.caps, nil }
func (g *fakeGuest) Freeze(context.Context, string, string, time.Duration) error {
	g.freezes++
	return g.freezeErr
}
func (g *fakeGuest) Thaw(context.Context, string, string) error { return nil }
func (g *fakeGuest) Mount(context.Context, string, GuestMountReq) (string, error) {
	return "", nil
}
func (g *fakeGuest) Unmount(context.Context, string, string, string) ([]Holder, error) {
	return nil, nil
}
func (g *fakeGuest) Busy(context.Context, string, string) ([]Holder, error) { return nil, nil }

// A running guest that cannot freeze fails the commit (it retries) and
// leaves the epoch alone, until the crash fallback's bound has passed (see
// TestCrashFallbackSavesAWedgedGuest); a pause that cannot freeze says so,
// so the stop is not resumed from memory.
func TestNoCrashEpochUnderARunningGuest(t *testing.T) {
	cases := []struct {
		name       string
		guest      *fakeGuest
		opts       CommitOpts
		closed     bool
		wantSwitch bool
		wantCrash  bool
		wantErr    bool
	}{
		{"freeze fails", &fakeGuest{caps: []string{GuestCap}, freezeErr: errors.New("EBUSY")}, CommitOpts{Reason: "api"}, false, false, false, true},
		{"no vol1 cap", &fakeGuest{}, CommitOpts{Reason: "api"}, false, false, false, true},
		{"freezes", &fakeGuest{caps: []string{GuestCap}}, CommitOpts{Reason: "api"}, false, true, false, false},
		{"vm down", &fakeGuest{}, CommitOpts{Reason: "final", NoFreeze: true}, false, true, true, false},
		{"closed mount", &fakeGuest{}, CommitOpts{Reason: "background"}, true, true, true, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			m := newTestMount(t, 4*BlockSize)
			m.d.cfg.Guest = c.guest
			m.closed.Store(c.closed)
			if err := m.writeAt(context.Background(), make([]byte, 3*UnitSize), 7*UnitSize); err != nil {
				t.Fatal(err)
			}
			e, _, err := m.freezeSwitch(context.Background(), c.opts)
			if (err != nil) != c.wantErr {
				t.Fatalf("err = %v, want error %v", err, c.wantErr)
			}
			if (e != nil) != c.wantSwitch {
				t.Fatalf("epoch switched = %v, want %v", e != nil, c.wantSwitch)
			}
			if e != nil && e.crash != c.wantCrash {
				t.Fatalf("crash = %v, want %v", e.crash, c.wantCrash)
			}
		})
	}
	for _, g := range []*fakeGuest{{caps: []string{GuestCap}, freezeErr: errors.New("EBUSY")}, {}} {
		m := newTestMount(t, 4*BlockSize)
		if err := m.writeAt(context.Background(), make([]byte, UnitSize), 0); err != nil {
			t.Fatal(err)
		}
		thaw, frozen, err := m.FreezeForPause(context.Background(), g)
		thaw(true)
		if err != nil || frozen || len(m.ls.Load().frozen) != 0 {
			t.Fatalf("pause with guest %+v: frozen=%v err=%v epochs=%d", g, frozen, err, len(m.ls.Load().frozen))
		}
	}
}

// A closed mount's overlays wait only for S3; a host reboot must keep them
// (a planned kernel update during an S3 incident lost stops' final commits).
// A mount whose VM was running when the host went down is still dropped.
func TestRebootKeepsClosedMounts(t *testing.T) {
	for _, closed := range []bool{true, false} {
		m := newTestMount(t, 4*BlockSize)
		m.st.BootID = "before"
		if err := writeFileDurable(filepath.Join(m.dir, "base.bin"), m.ls.Load().base.marshal()); err != nil {
			t.Fatal(err)
		}
		if err := m.writeAt(context.Background(), []byte("final commit"), 3*UnitSize); err != nil {
			t.Fatal(err)
		}
		if closed {
			m.st.Closed = true
			if err := m.makeDurable(); err != nil {
				t.Fatal(err)
			}
		} else if err := m.saveState(); err != nil {
			t.Fatal(err)
		}
		m.closeFiles()
		d := m.d
		d.bootID = "after"
		got, err := d.recoverOne(m.dir)
		if err != nil {
			t.Fatalf("closed=%v: %v", closed, err)
		}
		_, statErr := os.Stat(filepath.Join(m.dir, "state.json"))
		if closed {
			if got == nil || statErr != nil {
				t.Fatalf("a closed, synced mount was dropped (%v)", statErr)
			}
			b, _ := os.ReadFile(filepath.Join(m.dir, "state.json"))
			var st mountState
			_ = json.Unmarshal(b, &st)
			if st.BootID != "after" || !st.Closed {
				t.Fatalf("state after reboot: %+v", st)
			}
			buf := make([]byte, 12)
			if err := got.readAt(context.Background(), buf, 3*UnitSize); err != nil || string(buf) != "final commit" {
				t.Fatalf("overlay after reboot: %q %v", buf, err)
			}
			got.stopLoop()
			got.closeFiles()
		} else if got != nil || statErr == nil {
			t.Fatal("a running VM's mount survived the host restart")
		}
	}
}

// Fast-acked blocks whose S3 PUT is still pending are the only durable copy
// besides the L2: eviction and disk-pressure reclaim must skip them.
func TestL1KeepsPinnedBlocks(t *testing.T) {
	l, err := newL1(t.TempDir(), 0, [][2]string{{"org", sum([]byte{1}).String()}})
	if err != nil {
		t.Fatal(err)
	}
	for l.scanned.Load() == false {
		time.Sleep(time.Millisecond)
	}
	blocks := map[string][]byte{}
	for i := byte(1); i <= 4; i++ {
		raw := make([]byte, BlockSize)
		raw[0] = i
		sha := sum([]byte{i}).String() // any name will do for the cache
		blocks[sha] = raw
		if err := l.Insert("org", sha, raw); err != nil {
			t.Fatal(err)
		}
	}
	pinned := sum([]byte{1}).String()
	l.Pin("org", sum([]byte{2}).String())
	l.EvictTo(0)
	for sha := range blocks {
		want := sha == pinned || sha == sum([]byte{2}).String()
		if got := l.Has("org", sha); got != want {
			t.Errorf("block %s present=%v, want %v", sha[:8], got, want)
		}
	}
	l.Unpin("org", sum([]byte{2}).String())
	l.EvictTo(0)
	if l.Has("org", sum([]byte{2}).String()) || !l.Has("org", pinned) {
		t.Fatal("unpin did not release, or a pin taken at startup was dropped")
	}
}

// A generation that is reopened for a new VM gets written into again: its
// overlays stop being durable as of the close. Synced must go with the
// reopen, or a reboot before the next close finishes makeDurable adopts
// torn overlays as a durable closed mount.
func TestReopenClearsSynced(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.st.BootID = "before"
	if err := writeFileDurable(filepath.Join(m.dir, "base.bin"), m.ls.Load().base.marshal()); err != nil {
		t.Fatal(err)
	}
	if err := m.writeAt(context.Background(), []byte("first stop"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.st.Closed = true
	if err := m.makeDurable(); err != nil {
		t.Fatal(err)
	}
	m.stMu.Lock()
	err := m.reopenLocked(MountSpec{SandboxID: "sbx", JailDir: t.TempDir()})
	m.stMu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if st := readState(t, m.dir); st.Synced || st.Closed {
		t.Fatalf("state after reopen: closed=%v synced=%v", st.Closed, st.Synced)
	}
	// The next stop records the close before makeDurable runs (or fails).
	m.stMu.Lock()
	m.markClosedLocked()
	m.stMu.Unlock()
	if st := readState(t, m.dir); !st.Closed || st.Synced {
		t.Fatalf("state after close: closed=%v synced=%v", st.Closed, st.Synced)
	}
	m.closeFiles()
	m.d.bootID = "after"
	if got, err := m.d.recoverOne(m.dir); err != nil || got != nil {
		t.Fatalf("a reboot adopted overlays never made durable after the reopen: %v %v", got, err)
	}
}

// A clean closed mount whose side commits are still queued is not settled:
// it must survive a reboot to keep following them to head.
func TestCleanClosedMountWithPendingJobsIsDurable(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.st.PendingJobs = []pendingJob{{JobID: "vj_1", CommitID: "vc_1", BaseID: "vc_0"}}
	if err := writeFileDurable(filepath.Join(m.dir, "base.bin"), m.ls.Load().base.marshal()); err != nil {
		t.Fatal(err)
	}
	if err := m.Close(context.Background(), CloseOpts{}); err != nil {
		t.Fatal(err)
	}
	if st := readState(t, m.dir); !st.Closed || !st.Synced || len(st.PendingJobs) != 1 {
		t.Fatalf("state after close: %+v", st)
	}
}

// Reopening an unflushed generation that is gone never builds a fresh
// device from the ref it first opened at (older than its own writes).
func TestReopenOfAGoneGenerationIsRefused(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	spec := MountSpec{VolMount: VolMount{MountID: "vm_gone", Generation: 3, Reopen: true,
		Commit: CommitRef{CommitID: "vc_stale"}}, SandboxID: "sbx", JailDir: t.TempDir()}
	if _, err := m.d.Open(context.Background(), spec); !errors.Is(err, ErrGenerationGone) {
		t.Fatalf("open = %v, want generation_gone", err)
	}
	// A fallback that is not a later generation of the same mount is not
	// taken either.
	spec.Fallback = &VolMount{MountID: "vm_other", Generation: 4}
	if _, err := m.d.Open(context.Background(), spec); !errors.Is(err, ErrGenerationGone) {
		t.Fatalf("open with a foreign fallback = %v", err)
	}
}

func readState(t *testing.T, dir string) mountState {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	var st mountState
	if err := json.Unmarshal(b, &st); err != nil {
		t.Fatal(err)
	}
	return st
}

// lostCP records the mount reports a daemon sends.
type lostCP struct {
	CPClient
	mu  sync.Mutex
	got []string
}

func (c *lostCP) ReportMount(_ context.Context, id string, r MountReport) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.got = append(c.got, fmt.Sprintf("%s g%d %s", id, r.Generation, r.State))
	return nil
}

// A host reset can leave state.json empty (it is renamed into place without
// an fsync). Recovery used to skip such a mount silently, so the control
// plane kept it "mounted" forever; it must be reported lost and cleared.
func TestTornStateIsReportedLost(t *testing.T) {
	cp := &lostCP{}
	d := &Daemon{cfg: Config{DataDir: t.TempDir(), CP: cp}, mounts: map[string]*Mount{}, bootID: "after"}
	d.ctx, d.cancel = context.WithCancel(context.Background())
	t.Cleanup(d.cancel)
	dir := d.mountDir("vm_01M39H878YXPZ3Y5Y6TPR7R8JE", 3)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "state.json"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if m, err := d.recoverOne(dir); m != nil || err != nil {
		t.Fatalf("recoverOne = %v, %v; want the mount dropped", m, err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("the torn mount's directory is still there: %v", err)
	}
	for i := 0; i < 100; i++ {
		cp.mu.Lock()
		n := len(cp.got)
		cp.mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if len(cp.got) != 1 || cp.got[0] != "vm_01M39H878YXPZ3Y5Y6TPR7R8JE g3 lost" {
		t.Fatalf("reports = %v, want one lost report for g3", cp.got)
	}
}

// A closed generation's drain can finish while a start reopens it. The old
// Mount's "unmounted" report would then land after the new one's "mounted"
// and park a live mount (every commit refused until the next start). Once
// reopened, the old Mount reports nothing.
func TestReopenedMountReportsNothing(t *testing.T) {
	cp := &lostCP{}
	m := newTestMount(t, 4*BlockSize)
	m.d.cfg.CP = cp
	m.closed.Store(true)
	m.st.Closed = true
	m.report(context.Background())
	m.reopened.Store(true)
	m.report(context.Background())
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if len(cp.got) != 1 || cp.got[0] != "vm_test g1 unmounted" {
		t.Fatalf("reports = %v, want only the one before the reopen", cp.got)
	}
}

// damagedObjects serves a side commit whose stored index.bin was truncated
// and records what gets written.
type damagedObjects struct {
	ObjectStore
	image, index []byte
	puts         []string
}

func (o *damagedObjects) GetRefFile(_ context.Context, _, _ string, _ CommitRef, name string) ([]byte, error) {
	if name == "image.json" {
		return o.image, nil
	}
	return o.index[:12], nil
}

func (o *damagedObjects) PutCommitFile(_ context.Context, _, _, commitID, name string, _ []byte) error {
	o.puts = append(o.puts, commitID+"/"+name)
	return nil
}

// A merge job parks because its side commit's stored index is damaged. The
// resubmission used to copy that damage into a new commit (which then
// superseded the parked job, so no repair plus admin retry could land it).
// It must refuse instead, and write nothing.
func TestResubmitRefusesADamagedCopy(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	img, idx := []byte(`{"v":1}`), []byte("PTVI index bytes of the side commit")
	objs := &damagedObjects{image: img, index: idx}
	m.d.cfg.Objects = objs
	m.d.cfg.CP = &lostCP{}
	m.st.OrgID, m.st.VolumeID = "org", "vol_x"
	m.st.BaseRef = CommitRef{CommitID: "vc_side", ImageSha: sum(img).String(), IndexSha: sum(idx).String(), SizeBytes: 4 * BlockSize}
	_, err := m.resubmit(context.Background(), pendingJob{JobID: "vj_x", CommitID: "vc_side", BaseID: "vc_base"}, "merge_job_failed")
	if err == nil || !strings.Contains(err.Error(), "damaged copy") {
		t.Fatalf("resubmit err = %v, want a refusal", err)
	}
	if len(objs.puts) != 0 {
		t.Fatalf("wrote %v; nothing of a damaged side commit may be copied", objs.puts)
	}
}

// A demand read that joins a readahead's fetch of the same block must not
// inherit the readahead's failure: readahead reads S3 only, and a fast-acked
// block is on the L2 before it is in S3.
func TestL1JoinerRefetchesAfterSharedFailure(t *testing.T) {
	l1, err := NewL1(t.TempDir(), 1<<30)
	if err != nil {
		t.Fatal(err)
	}
	raw := bytes.Repeat([]byte{7}, BlockSize)
	sha := sum(raw).String()
	started, release := make(chan struct{}), make(chan struct{})
	narrow := func(context.Context) ([]byte, error) {
		close(started)
		<-release
		return nil, fs.ErrNotExist
	}
	go func() { _, _ = l1.Ensure(context.Background(), "org", sha, narrow) }()
	<-started
	done := make(chan error, 1)
	go func() {
		p := make([]byte, 4096)
		_, err := l1.ReadAt(context.Background(), "org", sha, p, 0, func(context.Context) ([]byte, error) { return raw, nil })
		if err == nil && !bytes.Equal(p, raw[:4096]) {
			err = errors.New("wrong bytes")
		}
		done <- err
	}()
	time.Sleep(50 * time.Millisecond) // the reader is waiting on the readahead's flight
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("demand read after a failed shared readahead: %v", err)
	}
}

// A read-only view takes a catch-up's writes but is never committed. After a
// stop that saved the guest's memory its overlay is kept (only it can back
// the resume); any other close, or a discard of the kept one, drops it.
func TestReadOnlyViewKeepsItsOverlayOnlyForAResume(t *testing.T) {
	for _, keep := range []bool{true, false} {
		m := newTestMount(t, 4*BlockSize)
		m.st.ReadOnly, m.st.LocalWrites = true, true
		m.startLoop()
		if err := writeFileDurable(filepath.Join(m.dir, "base.bin"), m.ls.Load().base.marshal()); err != nil {
			t.Fatal(err)
		}
		if err := m.writeAt(context.Background(), []byte("from head"), 2*UnitSize); err != nil {
			t.Fatalf("a view refused a write: %v", err)
		}
		if _, err := m.Commit(context.Background(), nil, CommitOpts{Reason: "api"}); !errors.Is(err, ErrReadOnly) {
			t.Fatalf("commit of a view = %v, want read_only_mount", err)
		}
		if err := m.Close(context.Background(), CloseOpts{KeepView: keep}); err != nil {
			t.Fatal(err)
		}
		_, statErr := os.Stat(filepath.Join(m.dir, "state.json"))
		if !keep {
			if statErr == nil {
				t.Fatal("a view closed without a resume kept its overlay")
			}
			continue
		}
		if st := readState(t, m.dir); statErr != nil || !st.Closed || !st.Synced || !st.LocalWrites {
			t.Fatalf("kept view state: %+v (%v)", st, statErr)
		}
		// The resume reloads it with its overlay and a writable device.
		got, err := m.d.load(m.dir)
		if err != nil {
			t.Fatal(err)
		}
		buf := make([]byte, 9)
		if err := got.readAt(context.Background(), buf, 2*UnitSize); err != nil || string(buf) != "from head" {
			t.Fatalf("kept overlay: %q %v", buf, err)
		}
		if !got.st.writable() || got.ls.Load().active == nil {
			t.Fatal("a reloaded view has no writable layer")
		}
		got.closeFiles()
		// Its sandbox is gone: the discard drops what was kept.
		if err := m.Close(context.Background(), CloseOpts{Discard: true}); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(m.dir, "state.json")); err == nil {
			t.Fatal("a discarded kept view is still on disk")
		}
	}
}

// A view's catch-up says what it moves toward before it writes, durably, so
// one that stops part way (even with the host-agent) is retraced by the
// next; the one that finishes clears it.
func TestReadOnlyViewRemembersAnUnfinishedCatchUp(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.st.ReadOnly, m.st.LocalWrites = true, true
	if err := writeFileDurable(filepath.Join(m.dir, "base.bin"), m.ls.Load().base.marshal()); err != nil {
		t.Fatal(err)
	}
	b, c := CommitRef{CommitID: "vc_b"}, CommitRef{CommitID: "vc_c"}
	for _, ref := range []CommitRef{b, b} {
		if err := m.AddToward(ref); err != nil {
			t.Fatal(err)
		}
	}
	if got := readState(t, m.dir).Toward; len(got) != 1 || got[0].CommitID != "vc_b" || len(m.Info().Toward) != 1 {
		t.Fatalf("toward on disk: %+v", got)
	}
	if err := m.SetMounted(c); err != nil {
		t.Fatal(err)
	}
	if st := readState(t, m.dir); len(st.Toward) != 0 || st.MountedCommit.CommitID != "vc_c" {
		t.Fatalf("after the catch-up: %+v", st)
	}
}

// goneCP is a control plane whose volume was deleted: every queued merge
// job is failed and a new intent is refused volume_not_found.
type goneCP struct {
	lostCP
	intents int
}

func (c *goneCP) AwaitHead(context.Context, string, string, time.Duration) (HeadResp, error) {
	return HeadResp{JobState: "failed", JobError: "the volume was deleted before this merge ran"}, nil
}

func (c *goneCP) BeginIntent(context.Context, IntentReq) (Intent, error) {
	c.intents++
	return Intent{}, errors.New(`status=404 body={"error":"volume was deleted","code":"volume_not_found"}`)
}

// goneObjects is a store the deleted volume's commit files were purged from.
type goneObjects struct{ ObjectStore }

func (goneObjects) GetRefFile(context.Context, string, string, CommitRef, string) ([]byte, error) {
	return nil, fs.ErrNotExist
}

// A closed mount's queued side commits on a deleted volume used to be
// resubmitted every 10 s for ever ("begin intent: status=404 volume was
// deleted", or "read image.json: object not found" once the volume was
// purged), keeping the mount, its overlays and its state on the host. Both
// answers are final: the jobs are dropped and the mount settles.
func TestQueuedSideCommitsOfADeletedVolumeAreDropped(t *testing.T) {
	img, idx := []byte(`{"v":1}`), []byte("PTVI index bytes of the side commit")
	for _, purged := range []bool{false, true} {
		m := newTestMount(t, 4*BlockSize)
		cp := &goneCP{}
		m.d.cfg.CP = cp
		if purged {
			m.d.cfg.Objects = goneObjects{}
		} else {
			m.d.cfg.Objects = &damagedObjects{image: img, index: idx}
		}
		m.st.OrgID, m.st.VolumeID = "org", "vol_gone"
		m.st.BaseRef = CommitRef{CommitID: "vc_side", ImageSha: sum(img).String(), IndexSha: sum(idx[:12]).String(), SizeBytes: 4 * BlockSize}
		m.st.PendingJobs = []pendingJob{{JobID: "vj_1", CommitID: "vc_1", BaseID: "vc_0"}, {JobID: "vj_2", CommitID: "vc_2", BaseID: "vc_1"}}
		m.closed.Store(true)
		m.st.Closed = true
		for i := 0; i < 3 && len(m.pendingJobs()) > 0; i++ {
			if _, err := m.settleJobs(context.Background(), CommitResult{}, false); err == nil {
				t.Fatalf("purged=%v: settleJobs reported nothing for jobs it could not land", purged)
			}
		}
		if n := len(m.pendingJobs()); n != 0 {
			t.Fatalf("purged=%v: %d queued side commit(s) of a deleted volume left to retry for ever", purged, n)
		}
		if !m.settled() {
			t.Fatalf("purged=%v: the closed mount never settles, so it is never retired", purged)
		}
		if !purged && cp.intents != 1 {
			t.Fatalf("intents=%d: one refusal is enough to drop every job", cp.intents)
		}
		if purged && cp.intents != 0 {
			t.Fatalf("intents=%d: nothing to resend once the image is gone", cp.intents)
		}
	}
}

// purgedIndex is an index builder whose base index.bin was purged with its
// volume: S3 and the control plane both answer not found.
type purgedIndex struct{}

func (purgedIndex) Build(context.Context, IndexReq) (IndexResult, error) {
	return IndexResult{}, fmt.Errorf("base index: volimg: object not found: %w", fs.ErrNotExist)
}

type deletedVolCP struct{ *fastCP }

func (deletedVolCP) BeginIntent(context.Context, IntentReq) (Intent, error) {
	return Intent{}, errors.New(`status=404 body={"error":"volume was deleted","code":"volume_not_found"}`)
}

// A mount whose volume was deleted and purged failed its commit loading the
// base index, before the control plane was ever asked, so the loop never
// learned the volume was gone: it retried and paged
// "vold.mount_unflushed ... base index: object not found" every hour for
// days. The commit now carries the control plane's verdict.
func TestCommitOnPurgedBaseCarriesVolumeGone(t *testing.T) {
	for _, inline := range []bool{true, false} {
		m, cp, _ := newFastMount(t, 8*BlockSize, inline)
		m.d.cfg.CP, m.d.cfg.Index = deletedVolCP{cp}, purgedIndex{}
		m.st.BaseRef = CommitRef{CommitID: "vc_purged", ImageSha: "img", IndexSha: "idx"}
		ctx := context.Background()
		if err := m.writeAt(ctx, bytes.Repeat([]byte("x"), 4096), BlockSize); err != nil {
			t.Fatal(err)
		}
		_, err := m.commitEpoch(ctx, takeEpoch(t, m))
		if err == nil || !volumeGone(err) {
			t.Fatalf("inline=%v: commit on a purged base: %v, want the control plane's volume_not_found", inline, err)
		}
	}
}

// givenMissingCP parks every job on a live volume: its mount's given (or its
// base) was purged by retention, not by a delete.
type givenMissingCP struct {
	lostCP
	intents int
}

func (c *givenMissingCP) AwaitHead(context.Context, string, string, time.Duration) (HeadResp, error) {
	return HeadResp{JobState: "failed", JobError: "the commit its mount was given is missing"}, nil
}

func (c *givenMissingCP) BeginIntent(context.Context, IntentReq) (Intent, error) {
	c.intents++
	return Intent{}, errors.New("unexpected intent")
}

// A live volume's mount whose own base image is gone cannot resend its side
// commit, as for a deleted volume, but nothing says the volume is gone: the
// side commit's data will not reach head, and the host must page instead of
// giving it up quietly. A deleted volume's still gives up quietly.
func TestAMissingBaseImageOfALiveVolumePages(t *testing.T) {
	for _, deleted := range []bool{false, true} {
		m := newTestMount(t, 4*BlockSize)
		var cp CPClient
		if deleted {
			cp = &goneCP{}
		} else {
			cp = &givenMissingCP{}
		}
		m.d.cfg.CP = cp
		m.d.cfg.Objects = goneObjects{}
		var paged []string
		m.d.cfg.Alert = func(_ error, tags map[string]string) { paged = append(paged, tags["where"]) }
		m.st.OrgID, m.st.VolumeID = "org", "vol_live"
		m.st.BaseRef = CommitRef{CommitID: "vc_side", ImageSha: sum([]byte("i")).String(), IndexSha: sum([]byte("x")).String(), SizeBytes: 4 * BlockSize}
		m.st.PendingJobs = []pendingJob{{JobID: "vj_1", CommitID: "vc_1", BaseID: "vc_0"}}
		if _, err := m.settleJobs(context.Background(), CommitResult{}, false); err == nil {
			t.Fatalf("deleted=%v: settleJobs reported nothing for a job it could not land", deleted)
		}
		if n := len(m.pendingJobs()); n != 0 {
			t.Fatalf("deleted=%v: %d job(s) left to retry for ever", deleted, n)
		}
		abandoned := false
		for _, w := range paged {
			abandoned = abandoned || w == "vold.merge_abandoned"
		}
		if abandoned == deleted {
			t.Fatalf("deleted=%v: paged %v; a live volume's lost side commit must page, a deleted one's must not", deleted, paged)
		}
	}
}
