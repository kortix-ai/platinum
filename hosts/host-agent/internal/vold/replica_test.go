//go:build linux

package vold

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// fakeReplicaFS is the host kernel for replica tests: a mount table, and
// freezes that can block or fail on cue.
type fakeReplicaFS struct {
	mu      sync.Mutex
	mounted map[string]uint64
	frozen  map[string]bool
	mounts  int
	freezes int
	thaws   int
	syncs   int
	busy    bool
	// gate, when set, holds every FIFREEZE until it is closed.
	gate     chan struct{}
	onFreeze func()
	onMount  func() // runs before each mount, outside mu
	thawFail int    // thaws that fail before one succeeds
}

func newFakeReplicaFS() *fakeReplicaFS {
	return &fakeReplicaFS{mounted: map[string]uint64{}, frozen: map[string]bool{}}
}

func (f *fakeReplicaFS) PrepareRoot(string) error { return nil }

func (f *fakeReplicaFS) Mount(src, tgt string) error {
	n, err := strconv.Atoi(strings.TrimPrefix(src, "/dev/ublkb"))
	if err != nil {
		return fmt.Errorf("fake mount of %q", src)
	}
	f.mu.Lock()
	hook := f.onMount
	f.mu.Unlock()
	if hook != nil {
		hook()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.mounts++
	f.mounted[tgt] = unix.Mkdev(259, uint32(n))
	return nil
}

func (f *fakeReplicaFS) Unmount(tgt string, detach bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.busy && !detach {
		return syscall.EBUSY
	}
	delete(f.mounted, tgt)
	delete(f.frozen, tgt)
	return nil
}

func (f *fakeReplicaFS) MountedDev(tgt string) (uint64, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	d, ok := f.mounted[tgt]
	return d, ok, nil
}

func (f *fakeReplicaFS) check(tgt string, dev uint64) error {
	if d, ok := f.mounted[tgt]; !ok || d != dev {
		return errNotReplicaFS
	}
	return nil
}

func (f *fakeReplicaFS) Syncfs(tgt string, dev uint64) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.syncs++
	return f.check(tgt, dev)
}

func (f *fakeReplicaFS) Freeze(tgt string, dev uint64) error {
	f.mu.Lock()
	gate := f.gate
	f.mu.Unlock()
	if gate != nil {
		<-gate
	}
	f.mu.Lock()
	if err := f.check(tgt, dev); err != nil {
		f.mu.Unlock()
		return err
	}
	if f.frozen[tgt] {
		f.mu.Unlock()
		return syscall.EBUSY
	}
	f.freezes++
	f.frozen[tgt] = true
	hook := f.onFreeze
	f.mu.Unlock()
	if hook != nil {
		hook()
	}
	return nil
}

func (f *fakeReplicaFS) Thaw(tgt string, dev uint64) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.thawFail > 0 {
		f.thawFail--
		return syscall.EIO
	}
	if f.check(tgt, dev) != nil {
		return nil
	}
	f.thaws++
	delete(f.frozen, tgt)
	return nil
}

func (f *fakeReplicaFS) isFrozen(tgt string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.frozen[tgt]
}

func (f *fakeReplicaFS) counts() (mounts, freezes, thaws int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.mounts, f.freezes, f.thaws
}

// fakeDevices serves mounts without ublk: a device id per open, kept by a
// recovery (as ublk user recovery keeps it) unless newOnRecover is set.
var fakeDevNext atomic.Int32

func fakeDevices(t *testing.T, newOnRecover *atomic.Bool) {
	t.Helper()
	old := startMountDevice
	fakeDevNext.CompareAndSwap(0, 100)
	startMountDevice = func(m *Mount, recover bool) error {
		m.stMu.Lock()
		id := m.st.DevID
		if id < 0 || !recover || (newOnRecover != nil && newOnRecover.Load()) {
			id = int(fakeDevNext.Add(1))
		}
		m.st.DevID, m.st.BootID = id, m.d.bootID
		err := m.saveStateLocked()
		m.stMu.Unlock()
		m.device = Device{Serial: Serial(m.st.MountID, m.st.Generation), DevID: id, Major: 259, Minor: uint32(id), ReadOnly: !m.st.writable()}
		return err
	}
	t.Cleanup(func() { startMountDevice = old })
}

// recIndex records each commit's dirty extents: the input a file index is
// built from.
type recIndex struct {
	mu    sync.Mutex
	dirty map[string][]Extent
}

func (x *recIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	x.mu.Lock()
	x.dirty[r.CommitID] = append([]Extent(nil), r.Dirty...)
	x.mu.Unlock()
	return fakeIndex{pageBytes: 64}.Build(ctx, r)
}

type replicaEnv struct {
	t       *testing.T
	root    string
	store   *memStore
	objs    *memObjects
	cp      *fastCP
	cpc     CPClient // the daemon's control plane when set (cp otherwise)
	index   *recIndex
	fs      *fakeReplicaFS
	base    CommitRef
	timeout time.Duration
}

const replicaTestSize = 8 * BlockSize

func newReplicaEnv(t *testing.T) *replicaEnv {
	t.Helper()
	fakeDevices(t, nil)
	e := &replicaEnv{t: t, root: t.TempDir(), store: &memStore{m: map[string][]byte{}}, objs: &memObjects{m: map[string][]byte{}},
		cp: newFastCP(), index: &recIndex{dirty: map[string][]Extent{}}, fs: newFakeReplicaFS(), timeout: 2 * time.Second}
	e.base = seedImage(t, e.store, e.objs, "vc_base", make([]byte, replicaTestSize))
	return e
}

// seedImage stores raw as the image of commit id.
func seedImage(t *testing.T, st *memStore, objs *memObjects, id string, raw []byte) CommitRef {
	t.Helper()
	img := EmptyImage(int64(len(raw)))
	for b := 0; b < len(img.Blocks); b++ {
		blk := raw[b*BlockSize : (b+1)*BlockSize]
		if isZero(blk) {
			continue
		}
		h, _, err := st.Put(context.Background(), "org", blk)
		if err != nil {
			t.Fatal(err)
		}
		img.Blocks[b], _ = ParseSha(h)
	}
	desc, bodies := img.Describe(nil)
	for _, body := range bodies {
		if _, err := objs.PutMap(context.Background(), "org", body); err != nil {
			t.Fatal(err)
		}
	}
	j := desc.Canonical()
	objs.put(id+"/image.json", j)
	return CommitRef{CommitID: id, ImageSha: sum(j).String(), SizeBytes: int64(len(raw))}
}

// daemon starts a daemon over the env's data dir, as a restarted vold does.
func (e *replicaEnv) daemon() *Daemon {
	e.t.Helper()
	var cp CPClient = e.cp
	if e.cpc != nil {
		cp = e.cpc
	}
	d, err := New(Config{DataDir: filepath.Join(e.root, "vol"), L1Dir: filepath.Join(e.root, "l1"), Store: e.store, Objects: e.objs,
		CP: cp, Index: e.index, Parallelism: 4})
	if err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(func() {
		d.cancel()
		// Cancellation is not a join: a commit may still be writing mount state.
		for _, m := range d.All() {
			m.stopLoop()
			// The base.bin write queued behind the last commit runs off the
			// loop; the temp dir is removed right after this.
			m.baseWG.Wait()
		}
	})
	if _, err := d.Recover(context.Background()); err != nil {
		e.t.Fatal(err)
	}
	if err := d.EnableReplicas(ReplicaConfig{Dir: filepath.Join(e.root, "replicas"), MntRoot: filepath.Join(e.root, "mnt"),
		FS: e.fs, FreezeTimeout: e.timeout}); err != nil {
		e.t.Fatal(err)
	}
	return d
}

func (e *replicaEnv) spec(id string, epoch int) ReplicaSpec {
	return ReplicaSpec{ReplicaID: id, VolumeID: "vol_r", OrgID: "org", Epoch: epoch, Commit: e.base,
		BaseCommitID: e.base.CommitID, Policy: Policy{BackgroundMs: 600_000}}
}

// replicaWrites are the device writes a host filesystem makes for a few
// files: data, inode table and directory blocks, a discard.
func replicaWrites(t *testing.T, m *Mount) {
	t.Helper()
	ctx := context.Background()
	for _, w := range []struct {
		off int64
		b   []byte
	}{
		{4096, []byte("superblock v2")},
		{BlockSize + 8192, bytes.Repeat([]byte("hello.txt "), 400)},
		{3*BlockSize - 512, bytes.Repeat([]byte{7}, 2048)},
		{5 * BlockSize, bytes.Repeat([]byte("big"), BlockSize/3)},
	} {
		if err := m.writeAt(ctx, w.b, w.off); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.zeroRange(ctx, 5*BlockSize+UnitSize, 4*UnitSize); err != nil {
		t.Fatal(err)
	}
}

// A replica's commit is a private mount's commit: the same device writes on
// the same base give the same image (byte for byte, so the same imageSha)
// and the same dirty ranges for the file index. Only the freeze differs:
// the host filesystem's, thawed after.
func TestReplicaCommitMatchesPrivateCommit(t *testing.T) {
	e := newReplicaEnv(t)
	d := e.daemon()
	ctx := context.Background()
	ri, err := d.OpenReplica(ctx, e.spec("vr_1", 1))
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(e.root, "mnt", "vol_r", "mnt"); ri.Mountpoint != want || !ri.Mounted || ri.MountedCommitID != e.base.CommitID {
		t.Fatalf("open: %+v", ri)
	}
	if mounts, _, _ := e.fs.counts(); mounts != 1 {
		t.Fatalf("%d host mounts", mounts)
	}
	rm, ok := d.GetGen("vr_1", 1)
	if !ok || rm.SandboxID() != ReplicaOwner("vr_1") {
		t.Fatalf("replica mount: %v", ok)
	}
	replicaWrites(t, rm)
	rres, err := rm.Commit(ctx, nil, CommitOpts{Reason: "api"})
	if err != nil {
		t.Fatal(err)
	}
	if _, freezes, thaws := e.fs.counts(); freezes != 1 || thaws < 1 || e.fs.isFrozen(ri.Mountpoint) {
		t.Fatalf("host freeze: %d freezes %d thaws, frozen=%v", freezes, thaws, e.fs.isFrozen(ri.Mountpoint))
	}
	if e.fs.syncs == 0 {
		t.Fatal("the commit did not syncfs the host filesystem first")
	}

	// The same writes through a private mount (a guest's).
	d.setGuest(&fakeGuest{caps: []string{GuestCap}})
	pm, err := d.Open(ctx, MountSpec{VolMount: VolMount{MountID: "vm_priv", VolumeID: "vol_r", OrgID: "org", MountPath: "/data",
		Generation: 1, Commit: e.base, BaseCommitID: e.base.CommitID, Policy: Policy{BackgroundMs: 600_000}},
		SandboxID: "sbx_1", JailDir: filepath.Join(e.root, "jail")})
	if err != nil {
		t.Fatal(err)
	}
	replicaWrites(t, pm)
	pres, err := pm.Commit(ctx, nil, CommitOpts{Reason: "api"})
	if err != nil {
		t.Fatal(err)
	}
	if rres.Ref == nil || pres.Ref == nil || rres.Ref.ImageSha != pres.Ref.ImageSha || rres.Ref.ImageSha == e.base.ImageSha {
		t.Fatalf("replica image %+v, private image %+v", rres.Ref, pres.Ref)
	}
	e.index.mu.Lock()
	rd, pd := e.index.dirty[rres.CommitID], e.index.dirty[pres.CommitID]
	e.index.mu.Unlock()
	if len(rd) == 0 || !slices.Equal(rd, pd) {
		t.Fatalf("index input: replica %v, private %v", rd, pd)
	}
	// Byte for byte, through the committed images.
	if !bytes.Equal(readImage(t, d, *rres.Ref), readImage(t, d, *pres.Ref)) {
		t.Fatal("the committed images differ")
	}

	// Close: unmounted, committed (nothing left), fenced, gone.
	cres, err := d.CloseReplica(ctx, ReplicaCloseReq{ReplicaID: "vr_1", Epoch: 1, Commit: true})
	if err != nil || cres.Commit == nil {
		t.Fatalf("close: %+v %v", cres, err)
	}
	if _, mounted, _ := e.fs.MountedDev(ri.Mountpoint); mounted {
		t.Fatal("still mounted after the close")
	}
	if rs, _ := d.Replicas(); len(rs) != 0 {
		t.Fatalf("replicas after close: %+v", rs)
	}
}

// readImage reads a committed image whole.
func readImage(t *testing.T, d *Daemon, ref CommitRef) []byte {
	t.Helper()
	img, _, err := d.loadImage(context.Background(), "org", "vol_r", ref)
	if err != nil {
		t.Fatal(err)
	}
	out := make([]byte, img.SizeBytes)
	for b, sha := range img.Blocks {
		if sha.IsZero() {
			continue
		}
		raw, err := d.cfg.Store.Get(context.Background(), "org", sha.String())
		if err != nil {
			t.Fatal(err)
		}
		copy(out[b*BlockSize:], raw)
	}
	return out
}

// Writes after the replica's commit go on, and a later commit holds them.
func TestReplicaCommitsKeepGoing(t *testing.T) {
	e := newReplicaEnv(t)
	d := e.daemon()
	ctx := context.Background()
	if _, err := d.OpenReplica(ctx, e.spec("vr_1", 1)); err != nil {
		t.Fatal(err)
	}
	m, _ := d.GetGen("vr_1", 1)
	for i := 0; i < 3; i++ {
		if err := m.writeAt(ctx, []byte(fmt.Sprintf("round %d", i)), int64(i)*BlockSize+UnitSize); err != nil {
			t.Fatal(err)
		}
		if _, err := m.Commit(ctx, nil, CommitOpts{Reason: "api"}); err != nil {
			t.Fatal(err)
		}
	}
	img := readImage(t, d, m.BaseRef())
	for i := 0; i < 3; i++ {
		if got := string(img[int64(i)*BlockSize+UnitSize:][:7]); got != fmt.Sprintf("round %d", i) {
			t.Fatalf("block %d: %q", i, got)
		}
	}
}

// A freeze never leaves the host filesystem frozen: a commit failing after
// the freeze thaws it; a FIFREEZE past its timeout fails the commit and is
// thawed when it returns; a freeze nobody thaws is thawed by the watchdog;
// a failing FITHAW is retried.
func TestReplicaFreezeBoundedAndAlwaysThaws(t *testing.T) {
	e := newReplicaEnv(t)
	e.timeout = 150 * time.Millisecond
	d := e.daemon()
	ctx := context.Background()
	ri, err := d.OpenReplica(ctx, e.spec("vr_1", 1))
	if err != nil {
		t.Fatal(err)
	}
	mp := ri.Mountpoint
	m, _ := d.GetGen("vr_1", 1)

	t.Run("failure after the freeze", func(t *testing.T) {
		if err := m.writeAt(ctx, []byte("x"), UnitSize); err != nil {
			t.Fatal(err)
		}
		var blocker string
		e.fs.mu.Lock()
		e.fs.onFreeze = func() {
			// The epoch switch that follows the freeze cannot open its
			// next overlay.
			m.stMu.Lock()
			blocker, _ = epochPaths(m.dir, m.st.NextEpoch)
			m.stMu.Unlock()
			_ = os.MkdirAll(blocker, 0o700)
		}
		e.fs.mu.Unlock()
		cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		_, err := m.Commit(cctx, nil, CommitOpts{Reason: "api"})
		cancel()
		e.fs.mu.Lock()
		e.fs.onFreeze = nil
		e.fs.mu.Unlock()
		if err == nil {
			t.Fatal("the commit succeeded with no overlay to switch to")
		}
		if e.fs.isFrozen(mp) {
			t.Fatal("the host filesystem stayed frozen after the failed commit")
		}
		_ = os.RemoveAll(blocker)
		// Settled now, so the loop's retry has nothing left to freeze for.
		if _, err := m.Commit(ctx, nil, CommitOpts{Reason: "api"}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("freeze past its timeout", func(t *testing.T) {
		z := d.replicas.Load().fz
		dev := e.fs.mounted[mp]
		gate := make(chan struct{})
		e.fs.mu.Lock()
		e.fs.gate = gate
		e.fs.mu.Unlock()
		t0 := time.Now()
		if err := z.Freeze(ctx, mp, dev, CommitFreezeHold); err == nil {
			t.Fatal("a FIFREEZE that did not return reported a freeze")
		}
		if el := time.Since(t0); el > time.Second {
			t.Fatalf("the freeze took %s against a %s bound", el, e.timeout)
		}
		e.fs.mu.Lock()
		e.fs.gate = nil
		e.fs.mu.Unlock()
		close(gate) // the ioctl returns: the filesystem froze late
		waitFor(t, "the late freeze to be thawed", func() bool { return !e.fs.isFrozen(mp) && z.idle(mp) })
		// The next freeze works.
		if err := z.Freeze(ctx, mp, dev, CommitFreezeHold); err != nil {
			t.Fatal(err)
		}
		if err := z.Thaw(mp, dev); err != nil || e.fs.isFrozen(mp) {
			t.Fatalf("thaw: %v", err)
		}
	})

	t.Run("watchdog", func(t *testing.T) {
		z := d.replicas.Load().fz
		dev := e.fs.mounted[mp]
		if err := z.Freeze(ctx, mp, dev, 100*time.Millisecond); err != nil {
			t.Fatal(err)
		}
		waitFor(t, "the watchdog thaw", func() bool { return !e.fs.isFrozen(mp) })
	})

	t.Run("thaw retried", func(t *testing.T) {
		z := d.replicas.Load().fz
		dev := e.fs.mounted[mp]
		if err := z.Freeze(ctx, mp, dev, CommitFreezeHold); err != nil {
			t.Fatal(err)
		}
		e.fs.mu.Lock()
		e.fs.thawFail = 2
		e.fs.mu.Unlock()
		if err := z.Thaw(mp, dev); err != nil || e.fs.isFrozen(mp) {
			t.Fatalf("thaw with two failures: %v frozen=%v", err, e.fs.isFrozen(mp))
		}
	})

	t.Run("commit after all that", func(t *testing.T) {
		if _, err := m.Commit(ctx, nil, CommitOpts{Reason: "api"}); err != nil {
			t.Fatal(err)
		}
		if e.fs.isFrozen(mp) {
			t.Fatal("frozen after the commit")
		}
	})
}

func (z *hostFreezer) idle(mp string) bool {
	z.mu.Lock()
	defer z.mu.Unlock()
	return z.inflight[mp] == nil && z.frozen[mp] == nil
}

// A restarted daemon re-adopts the mounted replica (no second mount, its
// uncommitted writes still there), thaws a freeze the dead daemon left, and
// an open of the same replica and epoch returns it.
func TestReplicaReadoptedAfterRestart(t *testing.T) {
	e := newReplicaEnv(t)
	d1 := e.daemon()
	ctx := context.Background()
	ri, err := d1.OpenReplica(ctx, e.spec("vr_1", 3))
	if err != nil {
		t.Fatal(err)
	}
	m1, _ := d1.GetGen("vr_1", 3)
	if err := m1.writeAt(ctx, []byte("not yet committed"), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	// The daemon dies inside a freeze.
	if err := e.fs.Freeze(ri.Mountpoint, e.fs.mounted[ri.Mountpoint]); err != nil {
		t.Fatal(err)
	}
	d1.Shutdown()

	d2 := e.daemon()
	if mounts, _, _ := e.fs.counts(); mounts != 1 {
		t.Fatalf("re-adoption mounted again (%d mounts)", mounts)
	}
	if e.fs.isFrozen(ri.Mountpoint) {
		t.Fatal("the dead daemon's freeze is still held")
	}
	rs, err := d2.Replicas()
	if err != nil || len(rs) != 1 || !rs[0].Mounted || rs[0].Epoch != 3 || rs[0].Mountpoint != ri.Mountpoint {
		t.Fatalf("replicas after restart: %+v %v", rs, err)
	}
	again, err := d2.OpenReplica(ctx, e.spec("vr_1", 3))
	if err != nil || again.Mountpoint != ri.Mountpoint {
		t.Fatalf("open after restart: %+v %v", again, err)
	}
	if mounts, _, _ := e.fs.counts(); mounts != 1 {
		t.Fatalf("the open after the restart mounted again (%d mounts)", mounts)
	}
	m2, _ := d2.GetGen("vr_1", 3)
	buf := make([]byte, 17)
	if err := m2.readAt(ctx, buf, 2*BlockSize); err != nil || string(buf) != "not yet committed" {
		t.Fatalf("the uncommitted write after the restart: %q %v", buf, err)
	}
	res, err := d2.CloseReplica(ctx, ReplicaCloseReq{ReplicaID: "vr_1", Epoch: 3, Commit: true})
	if err != nil || res.Commit == nil || res.Commit.Outcome != "fast" {
		t.Fatalf("close after restart: %+v %v", res, err)
	}
	img := readImage(t, d2, *res.Commit.Ref)
	if string(img[2*BlockSize:][:17]) != "not yet committed" {
		t.Fatal("the final commit lacks the write made before the restart")
	}
}

// A device re-created by the restarted daemon (recovery failed) leaves the
// host mount on a dead device: the replica is remounted from the new one.
func TestReplicaRemountedOnANewDevice(t *testing.T) {
	var fresh atomic.Bool
	e := newReplicaEnv(t)
	fakeDevices(t, &fresh)
	d1 := e.daemon()
	ri, err := d1.OpenReplica(context.Background(), e.spec("vr_1", 1))
	if err != nil {
		t.Fatal(err)
	}
	old := e.fs.mounted[ri.Mountpoint]
	d1.Shutdown()
	fresh.Store(true)
	d2 := e.daemon()
	m2, _ := d2.GetGen("vr_1", 1)
	dv := m2.Device()
	if got := e.fs.mounted[ri.Mountpoint]; got == old || got != unix.Mkdev(dv.Major, dv.Minor) {
		t.Fatalf("mounted from %d, the device is %d:%d (was %d)", got, dv.Major, dv.Minor, old)
	}
}

func TestReplicaOpenIsIdempotent(t *testing.T) {
	e := newReplicaEnv(t)
	d := e.daemon()
	ctx := context.Background()
	a, err := d.OpenReplica(ctx, e.spec("vr_1", 1))
	if err != nil {
		t.Fatal(err)
	}
	b, err := d.OpenReplica(ctx, e.spec("vr_1", 1))
	if err != nil || a != b {
		t.Fatalf("second open: %+v (first %+v) %v", b, a, err)
	}
	if mounts, _, _ := e.fs.counts(); mounts != 1 || len(d.All()) != 1 {
		t.Fatalf("%d host mounts, %d daemon mounts", mounts, len(d.All()))
	}
	// Another replica of the same volume is refused while this one is open.
	var ce *CodedError
	if _, err := d.OpenReplica(ctx, e.spec("vr_2", 1)); !errors.As(err, &ce) || ce.Code != "replica_conflict" {
		t.Fatalf("a second replica of the volume: %v", err)
	}
}

func TestReplicaFencedEpochs(t *testing.T) {
	e := newReplicaEnv(t)
	d := e.daemon()
	ctx := context.Background()
	fenced := func(err error) bool {
		var ce *CodedError
		return errors.As(err, &ce) && ce.Code == "replica_fenced"
	}
	if _, err := d.OpenReplica(ctx, e.spec("vr_1", 2)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.OpenReplica(ctx, e.spec("vr_1", 1)); !fenced(err) {
		t.Fatalf("open at an older epoch: %v", err)
	}
	if _, err := d.CloseReplica(ctx, ReplicaCloseReq{ReplicaID: "vr_1", Epoch: 1, Commit: true}); !fenced(err) {
		t.Fatalf("close at an older epoch: %v", err)
	}
	// A newer epoch replaces this host's.
	m2, _ := d.GetGen("vr_1", 2)
	if err := m2.writeAt(ctx, []byte("epoch 2"), UnitSize); err != nil {
		t.Fatal(err)
	}
	ri, err := d.OpenReplica(ctx, e.spec("vr_1", 3))
	if err != nil || ri.Epoch != 3 {
		t.Fatalf("open at a newer epoch: %+v %v", ri, err)
	}
	if !m2.closed.Load() {
		t.Fatal("the replaced epoch's mount is still open")
	}
	if _, err := d.OpenReplica(ctx, e.spec("vr_1", 2)); !fenced(err) {
		t.Fatalf("reopen of the replaced epoch: %v", err)
	}
	// A busy filesystem refuses the close and stays.
	e.fs.mu.Lock()
	e.fs.busy = true
	e.fs.mu.Unlock()
	var ce *CodedError
	if _, err := d.CloseReplica(ctx, ReplicaCloseReq{ReplicaID: "vr_1", Epoch: 3, Commit: true}); !errors.As(err, &ce) || ce.Code != "volume_busy" || !ce.Retryable {
		t.Fatalf("busy close: %v", err)
	}
	if rs, _ := d.Replicas(); len(rs) != 1 || !rs[0].Mounted {
		t.Fatalf("after a busy close: %+v", rs)
	}
	e.fs.mu.Lock()
	e.fs.busy = false
	e.fs.mu.Unlock()
	// commit=false drops the uncommitted writes.
	m3, _ := d.GetGen("vr_1", 3)
	if err := m3.writeAt(ctx, []byte("dropped"), UnitSize); err != nil {
		t.Fatal(err)
	}
	res, err := d.CloseReplica(ctx, ReplicaCloseReq{ReplicaID: "vr_1", Epoch: 3, Commit: false})
	if err != nil || res.Commit != nil {
		t.Fatalf("close without commit: %+v %v", res, err)
	}
	// Closed: a second close is a no-op, an older one fenced, a reopen fenced.
	if res, err := d.CloseReplica(ctx, ReplicaCloseReq{ReplicaID: "vr_1", Epoch: 3, Commit: true}); err != nil || res.Commit != nil {
		t.Fatalf("repeated close: %+v %v", res, err)
	}
	if _, err := d.CloseReplica(ctx, ReplicaCloseReq{ReplicaID: "vr_1", Epoch: 2}); !fenced(err) {
		t.Fatalf("close of an older epoch after the close: %v", err)
	}
	if _, err := d.OpenReplica(ctx, e.spec("vr_1", 3)); !fenced(err) {
		t.Fatalf("reopen of a closed epoch: %v", err)
	}
	if _, err := d.OpenReplica(ctx, e.spec("vr_1", 4)); err != nil {
		t.Fatalf("open at the next epoch: %v", err)
	}
}

func TestMountedDevIn(t *testing.T) {
	info := `22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw
40 22 259:7 / /var/platinum/vol-replicas/vol_a/mnt rw,nosuid,nodev,noexec,noatime - ext4 /dev/ublkb7 rw,discard
41 22 259:9 / /mnt/with\040space rw - ext4 /dev/ublkb9 rw
42 40 259:8 / /var/platinum/vol-replicas/vol_a/mnt rw - ext4 /dev/ublkb8 rw
`
	for _, c := range []struct {
		target string
		dev    uint64
		ok     bool
	}{
		{"/var/platinum/vol-replicas/vol_a/mnt", unix.Mkdev(259, 8), true}, // the topmost
		{"/mnt/with space", unix.Mkdev(259, 9), true},
		{"/var/platinum/vol-replicas/vol_b/mnt", 0, false},
	} {
		dev, ok, err := mountedDevIn(bufio.NewScanner(strings.NewReader(info)), c.target)
		if err != nil || ok != c.ok || dev != c.dev {
			t.Fatalf("%s: %d %v %v", c.target, dev, ok, err)
		}
	}
}

// TestReplicaRealHostMount runs a replica on the host kernel: a real ublk
// device, mkfs'd ext4, files written through the host mount, committed, and
// read back from a replica of the next epoch opened at that commit. It needs
// root, ublk_drv and mkfs.ext4: PT_VOL_REPLICA_REAL=1.
func TestReplicaRealHostMount(t *testing.T) {
	if os.Getenv("PT_VOL_REPLICA_REAL") != "1" {
		t.Skip("PT_VOL_REPLICA_REAL=1 runs it (root, ublk_drv, mkfs.ext4)")
	}
	root := t.TempDir()
	// PrepareRoot binds the mount root onto itself to make it private, and in
	// production that bind stays for the host's life. Here it must go before
	// TempDir's RemoveAll (cleanups run last-registered first), or the removal
	// meets a busy mount and the bind outlives the test.
	t.Cleanup(func() { _ = unix.Unmount(filepath.Join(root, "mnt"), unix.MNT_DETACH) })
	img := filepath.Join(root, "fs.img")
	if err := os.WriteFile(img, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(img, 64*BlockSize); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-b", "4096", img).CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	raw, err := os.ReadFile(img)
	if err != nil {
		t.Fatal(err)
	}
	st, objs, cp := &memStore{m: map[string][]byte{}}, &memObjects{m: map[string][]byte{}}, newFastCP()
	base := seedImage(t, st, objs, "vc_base", raw)
	d, err := New(Config{DataDir: filepath.Join(root, "vol"), L1Dir: filepath.Join(root, "l1"), Store: st, Objects: objs, CP: cp,
		Index: fakeIndex{pageBytes: 64}})
	if err != nil {
		t.Fatal(err)
	}
	defer d.cancel()
	if err := d.EnableReplicas(ReplicaConfig{Dir: filepath.Join(root, "replicas"), MntRoot: filepath.Join(root, "mnt")}); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	spec := ReplicaSpec{ReplicaID: "vr_real", VolumeID: "vol_real", OrgID: "org", Epoch: 1, Commit: base, BaseCommitID: base.CommitID}
	ri, err := d.OpenReplica(ctx, spec)
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{"a.txt": "alpha", "dir/b.txt": strings.Repeat("beta ", 100000)}
	for p, body := range files {
		_ = os.MkdirAll(filepath.Dir(filepath.Join(ri.Mountpoint, p)), 0o755)
		if err := os.WriteFile(filepath.Join(ri.Mountpoint, p), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	m, _ := d.GetGen("vr_real", 1)
	t0 := time.Now()
	if _, err := m.Commit(ctx, nil, CommitOpts{Reason: "api"}); err != nil {
		t.Fatal(err)
	}
	t.Logf("live commit (syncfs + FIFREEZE + switch + FITHAW + upload) %s", time.Since(t0))
	res, err := d.CloseReplica(ctx, ReplicaCloseReq{ReplicaID: "vr_real", Epoch: 1, Commit: true})
	if err != nil || res.Commit == nil || res.Commit.Ref == nil {
		t.Fatalf("close: %+v %v", res, err)
	}
	spec.Epoch, spec.Commit, spec.BaseCommitID = 2, *res.Commit.Ref, res.Commit.Ref.CommitID
	ri, err = d.OpenReplica(ctx, spec)
	if err != nil {
		t.Fatal(err)
	}
	for p, body := range files {
		b, err := os.ReadFile(filepath.Join(ri.Mountpoint, p))
		if err != nil || string(b) != body {
			t.Fatalf("%s after the round trip: %d bytes, %v", p, len(b), err)
		}
	}
	if _, err := d.CloseReplica(ctx, ReplicaCloseReq{ReplicaID: "vr_real", Epoch: 2, Commit: false}); err != nil {
		t.Fatal(err)
	}
}
