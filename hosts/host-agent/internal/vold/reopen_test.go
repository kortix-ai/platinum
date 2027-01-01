//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// gateCP holds SubmitCommit of one commit id until released.
type gateCP struct {
	*fastCP
	hold    string
	entered chan struct{}
	release chan struct{}
	fail    atomic.Pointer[error] // every submit fails with it, once released
}

func (c *gateCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	if r.CommitID == c.hold {
		select {
		case c.entered <- struct{}{}:
		default:
		}
		select {
		case <-c.release:
		case <-ctx.Done():
			return CommitResp{}, ctx.Err()
		}
	}
	if err := c.fail.Load(); err != nil {
		return CommitResp{}, *err
	}
	return c.fastCP.SubmitCommit(ctx, r)
}

// reopenRig is a closed generation 2 whose last epoch is in its commit try,
// held at the head CAS, and the spec of a start that reopens it (with a
// fallback generation 3 at the head the control plane read before).
type reopenRig struct {
	d       *Daemon
	m       *Mount
	cp      *gateCP
	fcp     *fastCP
	spec    MountSpec
	last    []byte // the session's last writes, at block 2
	devices atomic.Int32
}

func newReopenRig(t *testing.T) *reopenRig {
	t.Helper()
	const size = 8 * BlockSize
	m0, fcp, _ := newFastMount(t, size, false)
	d := m0.d
	r := &reopenRig{d: d, fcp: fcp, cp: &gateCP{fastCP: fcp, entered: make(chan struct{}, 1), release: make(chan struct{})}}
	d.cfg.CP = r.cp
	old := startMountDevice
	startMountDevice = func(*Mount, bool) error { r.devices.Add(1); return nil }
	t.Cleanup(func() { startMountDevice = old })

	dir := d.mountDir("vm_rt", 2)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	m := d.newMount(dir)
	m.st = mountState{MountID: "vm_rt", VolumeID: "vol_fast", OrgID: "org", SandboxID: "sbx", JailDir: t.TempDir(),
		Generation: 2, NextEpoch: 2, DevID: -1, BootID: d.bootID, Epochs: []epochRec{{E: 1, State: epActive}}}
	e1, err := openEpoch(dir, 1, size)
	if err != nil {
		t.Fatal(err)
	}
	m.ls.Store(&layerSet{active: e1, base: EmptyImage(size)})
	t.Cleanup(func() { stopLoopForCleanup(t, m) })
	ctx := context.Background()

	// Commit 1 lands: the head the control plane hands out as the fallback.
	if err := m.writeAt(ctx, bytes.Repeat([]byte("A"), 4096), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	stale := m.BaseRef()
	m.baseWG.Wait()

	// The session's last writes: frozen, not yet committed, then the VM stops.
	r.last = bytes.Repeat([]byte("B"), 4096)
	if err := m.writeAt(ctx, r.last, 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	r.cp.hold = takeEpoch(t, m).commitID
	if err := m.Close(ctx, CloseOpts{}); err != nil {
		t.Fatal(err)
	}
	d.mu.Lock()
	d.mounts[m.key()] = m
	d.mu.Unlock()
	m.startLoop()
	// Cleanups run last-registered first: the gate opens, then the closed
	// generation's loop is stopped and any retire it started has removed its
	// directories, and only then do the temp dirs go. Left running, the loop
	// kept committing and retiring into a directory being removed (CI
	// 2026-11-04: "TempDir RemoveAll cleanup: ... mounts/vm_rt: directory not
	// empty" in TestReopenedUnflushedGenerationKeepsItsWritesThroughAClose).
	t.Cleanup(func() {
		m.stopLoop()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if left, _ := filepath.Glob(dir + ".retired.*"); len(left) == 0 {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
	})
	t.Cleanup(func() {
		select {
		case <-r.cp.release:
		default:
			close(r.cp.release)
		}
	})
	select {
	case <-r.cp.entered:
	case <-time.After(10 * time.Second):
		t.Fatal("the background try never reached the head CAS")
	}
	r.m = m
	r.spec = MountSpec{VolMount: VolMount{MountID: "vm_rt", VolumeID: "vol_fast", OrgID: "org", Generation: 2, Reopen: true,
		Commit: stale, BaseCommitID: stale.CommitID,
		Fallback: &VolMount{MountID: "vm_rt", VolumeID: "vol_fast", OrgID: "org", Generation: 3, Commit: stale, BaseCommitID: stale.CommitID}},
		SandboxID: "sbx2", JailDir: t.TempDir()}
	return r
}

// awaitReopening waits until an Open has fenced the closed Mount off for
// its reopen; from then on the generation is not retired under it.
func (r *reopenRig) awaitReopening(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !r.m.reopened.Load() {
		if time.Now().After(deadline) {
			t.Fatal("the Open never took the generation for its reopen")
		}
		time.Sleep(time.Millisecond)
	}
}

type openOut struct {
	m   *Mount
	err error
}

func (r *reopenRig) open(ctx context.Context) chan openOut {
	ch := make(chan openOut, 1)
	go func() {
		m, err := r.d.Open(ctx, r.spec)
		ch <- openOut{m, err}
	}()
	return ch
}

func await(t *testing.T, ch chan openOut) openOut {
	t.Helper()
	select {
	case o := <-ch:
		if o.m != nil {
			// An Open starts the commit loop: stop it before waiting on baseWG, or
			// its persistBase Adds while this Waits (go test -race, staging deploy
			// 41969049393, 2026-11-05).
			t.Cleanup(func() { stopLoopForCleanup(t, o.m) })
		}
		return o
	case <-time.After(20 * time.Second):
		t.Fatal("open hung")
	}
	return openOut{}
}

// checkReopened: the device is generation 2 at the landed commit, holding
// the generation's own last writes, and it is the only Mount of it.
func (r *reopenRig) checkReopened(t *testing.T, m *Mount) {
	t.Helper()
	if m.st.Generation != 2 {
		t.Fatalf("opened generation %d, want the reopened 2", m.st.Generation)
	}
	got := make([]byte, 4096)
	if err := m.readAt(context.Background(), got, 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, r.last) {
		t.Fatalf("block 2 reads %q..., want the generation's last writes", got[:8])
	}
	r.fcp.mu.Lock()
	head := r.fcp.head
	r.fcp.mu.Unlock()
	if m.BaseRef().CommitID != head {
		t.Fatalf("base %s, want the landed head %s", m.BaseRef().CommitID, head)
	}
	if cur, _ := r.d.GetGen("vm_rt", 2); cur != m {
		t.Fatal("the registry holds another Mount of the generation")
	}
	if n := r.devices.Load(); n != 1 {
		t.Fatalf("%d devices started, want one", n)
	}
}

// A reopen that waits out the closed generation's last try, which lands and
// settles it, boots on the landed commit: the generation is not retired
// under the reopen (which would open the fallback generation at the head
// read before the landing, without the session's last writes).
func TestReopenAfterLandingTry(t *testing.T) {
	r := newReopenRig(t)
	done := r.open(context.Background())
	time.Sleep(200 * time.Millisecond) // Open is waiting out the try
	close(r.cp.release)
	o := await(t, done)
	if o.err != nil {
		t.Fatalf("open: %v", o.err)
	}
	r.checkReopened(t, o.m)
}

// The host gives a reopen a deadline that the commit in flight can outlast,
// and retries. The Open it gave up on publishes nothing, the retries wait
// for the generation, and exactly one Mount (one load, one device) comes of
// them all. They used to load a Mount each over the same directory.
func TestRetriedReopenOpensOneMount(t *testing.T) {
	r := newReopenRig(t)
	short, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	first := r.open(short)
	time.Sleep(300 * time.Millisecond) // the host gave up on it
	// Meanwhile the generation is the closed Mount's, fenced off.
	if cur, _ := r.d.GetGen("vm_rt", 2); cur != r.m {
		t.Fatal("the closed Mount left the registry while its try ran")
	}
	if _, err := (&Server{d: r.d}).mount("vm_rt", 2); !errors.Is(err, ErrReopening) {
		t.Fatalf("an RPC for the generation mid-reopen = %v, want retry", err)
	}
	if _, err := r.m.Commit(context.Background(), nil, CommitOpts{}); !errors.Is(err, ErrClosed) {
		t.Fatalf("a commit of the Mount being replaced = %v, want closed", err)
	}
	var retries []chan openOut
	for i := 0; i < 8; i++ {
		retries = append(retries, r.open(context.Background()))
	}
	time.Sleep(100 * time.Millisecond)
	close(r.cp.release)
	mounts := map[*Mount]bool{}
	var got *Mount
	for _, ch := range retries {
		o := await(t, ch)
		if o.err != nil {
			t.Fatalf("retry: %v", o.err)
		}
		mounts[o.m], got = true, o.m
	}
	f := await(t, first)
	if f.m != nil {
		mounts[f.m] = true
	}
	if len(mounts) != 1 || f.m != nil || !errors.Is(f.err, context.DeadlineExceeded) {
		t.Fatalf("%d Mounts of one generation; the open given up on returned %p, %v", len(mounts), f.m, f.err)
	}
	r.checkReopened(t, got)
	if !r.m.superseded.Load() {
		t.Fatal("the replaced Mount may still write the generation's directory")
	}
	if err := r.m.saveState(); !errors.Is(err, ErrClosed) {
		t.Fatalf("the replaced Mount's state write = %v, want refused", err)
	}
}

// A stop's flush that waited out the try in flight behind commitMu starts
// nothing on the Mount a reopen replaces, and writes nothing over the new
// Mount's state.
func TestReopenFencesAWaitingFlush(t *testing.T) {
	r := newReopenRig(t)
	flushed := make(chan error, 1)
	go func() {
		_, err := r.m.AwaitFlushed(context.Background())
		flushed <- err
	}()
	time.Sleep(100 * time.Millisecond) // parked on commitMu behind the try
	done := r.open(context.Background())
	time.Sleep(100 * time.Millisecond)
	close(r.cp.release)
	o := await(t, done)
	if o.err != nil {
		t.Fatalf("open: %v", o.err)
	}
	select {
	case err := <-flushed:
		if !errors.Is(err, ErrClosed) {
			t.Fatalf("flush of the replaced Mount = %v, want closed", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the flush never returned")
	}
	if st := readState(t, o.m.dir); st.Closed || st.SandboxID != "sbx2" {
		t.Fatalf("state.json after the reopen: closed=%v sandbox=%s", st.Closed, st.SandboxID)
	}
	r.checkReopened(t, o.m)
}

// A reopen given up on parks the generation for its retry; with no retry,
// the closed Mount takes its loop back: durable as closed (a reboot keeps
// it), reporting again, and retired once settled.
func TestGivenUpReopenResumesWithoutARetry(t *testing.T) {
	park := reopenParkFor
	reopenParkFor = 200 * time.Millisecond
	t.Cleanup(func() { reopenParkFor = park })
	r := newReopenRig(t)
	short, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if o := await(t, r.open(short)); !errors.Is(o.err, context.DeadlineExceeded) {
		t.Fatalf("open = %v", o.err)
	}
	close(r.cp.release)
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, ok := r.d.GetGen("vm_rt", 2); !ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the parked generation never resumed and settled (reopened=%v)", r.m.reopened.Load())
		}
		time.Sleep(20 * time.Millisecond)
	}
	if r.m.reopened.Load() || !r.m.gone.Load() {
		t.Fatalf("reopened=%v retired=%v", r.m.reopened.Load(), r.m.gone.Load())
	}
	if n := r.devices.Load(); n != 0 {
		t.Fatalf("%d devices started for a reopen given up on", n)
	}
}

// A reopen that fails after the load (here the device) leaves the closed
// Mount registered with its commit loop back, and its state closed and
// durable again (the load had rewritten it open): a reboot keeps its
// overlays.
func TestFailedReopenReinstatesTheClosedMount(t *testing.T) {
	r := newReopenRig(t)
	startMountDevice = func(*Mount, bool) error { return errors.New("no ublk") }
	cpDown := errors.New("control plane down")
	r.cp.fail.Store(&cpDown) // the epoch stays frozen
	done := r.open(context.Background())
	time.Sleep(100 * time.Millisecond)
	close(r.cp.release)
	if o := await(t, done); o.err == nil {
		t.Fatal("open succeeded without a device")
	}
	if cur, _ := r.d.GetGen("vm_rt", 2); cur != r.m {
		t.Fatal("the closed Mount is not the generation's any more")
	}
	if r.m.reopened.Load() || r.m.superseded.Load() || r.m.gone.Load() {
		t.Fatalf("reinstated Mount: reopened=%v superseded=%v retired=%v", r.m.reopened.Load(), r.m.superseded.Load(), r.m.gone.Load())
	}
	if _, err := (&Server{d: r.d}).mount("vm_rt", 2); err != nil {
		t.Fatalf("an RPC for the reinstated generation = %v", err)
	}
	if st := readState(t, r.m.dir); !st.Closed || !st.Synced || st.SandboxID != "sbx" {
		t.Fatalf("state after a failed reopen: closed=%v synced=%v sandbox=%s", st.Closed, st.Synced, st.SandboxID)
	}
	// A host reboot keeps it.
	r.m.stopLoop()
	r.m.closeFiles()
	r.d.bootID = "after"
	rm, err := r.d.recoverOne(r.m.dir)
	if err != nil || rm == nil {
		t.Fatalf("a reboot dropped the generation: %v %v", rm, err)
	}
	t.Cleanup(func() { rm.stopLoop(); rm.closeFiles(); rm.baseWG.Wait() })
}

// freshSpec is the rig's generation 3, opened fresh (no reopen).
func (r *reopenRig) freshSpec() MountSpec {
	return MountSpec{VolMount: *r.spec.Fallback, SandboxID: "sbx3", JailDir: r.spec.JailDir}
}

// devAs7 stands in for startDevice: it records device id 7 in the state, as
// startDevice does once the kernel hands it out, then runs then.
func devAs7(seen *[]int, then func() error) func(*Mount, bool) error {
	return func(m *Mount, _ bool) error {
		m.stMu.Lock()
		*seen = append(*seen, m.st.DevID)
		m.st.DevID = 7
		err := m.saveStateLocked()
		m.stMu.Unlock()
		if err != nil {
			return err
		}
		return then()
	}
}

// A fresh Open whose caller gives up while it starts the device is
// published all the same: its retry reattaches to it. Abandoned, its
// directory kept an id the kernel hands the next device, another mount's,
// which a later load would delete or recover onto these overlays.
func TestFreshOpenOutlivingItsCallerIsPublished(t *testing.T) {
	r := newReopenRig(t)
	close(r.cp.release)
	var seen []int
	short, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	startMountDevice = devAs7(&seen, func() error { <-short.Done(); return nil })
	spec := r.freshSpec()
	m, err := r.d.Open(short, spec)
	if err != nil || m == nil {
		t.Fatalf("open = %v, %v", m, err)
	}
	t.Cleanup(func() { m.stopLoop(); m.closeFiles(); m.baseWG.Wait() })
	if cur, _ := r.d.GetGen("vm_rt", 3); cur != m {
		t.Fatal("the Open was not published")
	}
	again, err := r.d.Open(context.Background(), spec)
	if err != nil || again != m {
		t.Fatalf("the retry = %p, %v; want the published %p", again, err, m)
	}
	if len(seen) != 1 {
		t.Fatalf("%d device starts, want one", len(seen))
	}
}

// An Open that fails after its device started leaves no device id in the
// directory it keeps: the next load creates a device, it does not delete
// (or recover) whatever the kernel gave that id to since.
func TestFailedOpenClearsItsDeviceID(t *testing.T) {
	r := newReopenRig(t)
	close(r.cp.release)
	var seen []int
	startMountDevice = devAs7(&seen, func() error { return errors.New("node") })
	spec := r.freshSpec()
	if _, err := r.d.Open(context.Background(), spec); err == nil {
		t.Fatal("open succeeded")
	}
	if st := readState(t, r.d.mountDir("vm_rt", 3)); st.DevID != -1 {
		t.Fatalf("state.json keeps device id %d", st.DevID)
	}
	startMountDevice = devAs7(&seen, func() error { return nil })
	m, err := r.d.Open(context.Background(), spec)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { m.stopLoop(); m.closeFiles(); m.baseWG.Wait() })
	if len(seen) != 2 || seen[1] != -1 {
		t.Fatalf("device starts saw ids %v, want the retry to see none", seen)
	}
}

// A reopen given up on while its device starts stops that device and
// leaves no id for it: a retry, or a restart's recovery, creates a new one.
func TestGivenUpReopenClearsItsDeviceID(t *testing.T) {
	r := newReopenRig(t)
	var seen []int
	short, cancel := context.WithCancel(context.Background())
	startMountDevice = devAs7(&seen, func() error { cancel(); return nil })
	first := r.open(short)
	// The try lands only once the Open has taken the generation for its
	// reopen: released before, it could settle and retire the generation,
	// and the Open would take the fallback instead.
	r.awaitReopening(t)
	close(r.cp.release)
	if o := await(t, first); !errors.Is(o.err, context.Canceled) {
		t.Fatalf("open = %v", o.err)
	}
	if st := readState(t, r.m.dir); st.DevID != -1 || !st.Closed {
		t.Fatalf("state after the given-up reopen: devId=%d closed=%v", st.DevID, st.Closed)
	}
	startMountDevice = devAs7(&seen, func() error { r.devices.Add(1); return nil })
	o := await(t, r.open(context.Background()))
	if o.err != nil {
		t.Fatal(o.err)
	}
	if len(seen) != 2 || seen[1] != -1 {
		t.Fatalf("device starts saw ids %v, want the retry to see none", seen)
	}
	r.checkReopened(t, o.m)
}

// A generation a stop kept open, reattached by a start whose policy says
// format 2 (its volume was converted while it was stopped), commits format 2
// from its next commit boundary. The start does not wait for it.
func TestReattachTakesTheConvertedFormat(t *testing.T) {
	r := newReopenRig(t)
	close(r.cp.release)
	r.d.cfg.Chunks = &testChunker{st: volimg.NewMemStore()}
	spec := r.freshSpec()
	m, err := r.d.Open(context.Background(), spec)
	if err != nil || m == nil {
		t.Fatalf("open = %v, %v", m, err)
	}
	t.Cleanup(func() { m.stopLoop(); m.closeFiles(); m.baseWG.Wait() })
	if f := m.snapshotState().Policy.Format; f != 0 {
		t.Fatalf("opened format %d", f)
	}
	spec.Policy.Format = FormatChunked
	again, err := r.d.Open(context.Background(), spec)
	if err != nil || again != m {
		t.Fatalf("reattach = %p, %v; want %p", again, err, m)
	}
	deadline := time.Now().Add(10 * time.Second)
	for m.snapshotState().Policy.Format != FormatChunked {
		if time.Now().After(deadline) {
			t.Fatal("the reattached generation never moved to format 2")
		}
		time.Sleep(10 * time.Millisecond)
	}
}
