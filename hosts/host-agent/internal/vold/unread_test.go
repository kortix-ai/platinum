//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// readsAgainFor bounds how long a read that fails is tried again in a test.
func readsAgainFor(t *testing.T, bound time.Duration) {
	t.Helper()
	f, p := readAgainFor, readAgainPause
	readAgainFor, readAgainPause = bound, 2*time.Millisecond
	t.Cleanup(func() { readAgainFor, readAgainPause = f, p })
}

// unreadable puts in the place of p what is there and cannot be read, for
// root either: a link to itself. heal puts p back, in one step.
func unreadable(t *testing.T, p string) (heal func()) {
	t.Helper()
	kept := filepath.Join(t.TempDir(), filepath.Base(p))
	if err := os.Rename(p, kept); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Base(p), p); err != nil {
		t.Fatal(err)
	}
	return func() {
		if err := errors.Join(os.Symlink(kept, p+".heal"), os.Rename(p+".heal", p)); err != nil {
			t.Error(err)
		}
	}
}

// inAMoment runs heal shortly after, and before the test ends.
func inAMoment(t *testing.T, heal func()) {
	t.Helper()
	done := make(chan struct{})
	time.AfterFunc(20*time.Millisecond, func() { defer close(done); heal() })
	t.Cleanup(func() { <-done })
}

// restartedDaemon is a daemon that starts over what another one left: it
// keeps what it reports and alerts, and a device starts without a kernel.
type restartedDaemon struct {
	*Daemon
	cp     *reportCP
	mu     sync.Mutex
	alerts []string
}

func (d *restartedDaemon) alerted() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string(nil), d.alerts...)
}

func newRestartedDaemon(t *testing.T) *restartedDaemon {
	t.Helper()
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	d := &restartedDaemon{Daemon: m.d, cp: &reportCP{fastCP: newFastCP()}}
	d.bootID, d.cfg.CP = "boot", d.cp
	d.cfg.Alert = func(_ error, tags map[string]string) {
		d.mu.Lock()
		defer d.mu.Unlock()
		d.alerts = append(d.alerts, tags["where"])
	}
	old := startMountDevice
	startMountDevice = func(*Mount, bool) error { return nil }
	t.Cleanup(func() { startMountDevice = old })
	t.Cleanup(func() {
		for _, m := range d.All() {
			m.stopLoop()
			m.closeFiles()
			m.baseWG.Wait()
		}
	})
	stopRetiring(t, d.Daemon)
	return d
}

// The directory of a mount is the only copy of what its guest wrote since
// the last commit. A daemon that starts and cannot read the state in it used
// to remove it, mostly without a word. Now only what is surely not there
// counts as not there, and nothing is removed that may hold a guest's writes.
func TestAMountWhoseStateCannotBeReadKeepsItsWrites(t *testing.T) {
	state := func(dir string) string { return filepath.Join(dir, "state.json") }
	tear := func(t *testing.T, dir string) { mustDo(t, os.Truncate(state(dir), 7)) }
	remove := func(t *testing.T, dir string) { mustDo(t, os.Remove(state(dir))) }
	recoveredIn := func(t *testing.T, d *restartedDaemon, boot string) {
		mustDo(t, os.WriteFile(filepath.Join(d.cfg.DataDir, bootFile), []byte(boot), 0o600))
	}
	const served, aside, gone = "served", "set aside", "gone"
	for _, c := range []struct {
		name string
		left func(t *testing.T, d *restartedDaemon, dir string)
		want string
		told bool // the control plane hears it lost
	}{
		{"it cannot be read for a moment", func(t *testing.T, _ *restartedDaemon, dir string) {
			inAMoment(t, unreadable(t, state(dir)))
		}, served, false},
		{"it is there, and so is the mark of the replay it came from", func(t *testing.T, _ *restartedDaemon, dir string) {
			mustDo(t, writeFile(filepath.Join(dir, replayingMarker), nil))
		}, served, false},
		{"it cannot be read", func(t *testing.T, _ *restartedDaemon, dir string) { unreadable(t, state(dir)) }, aside, true},
		{"it cannot be read, and its device was given up before", func(t *testing.T, _ *restartedDaemon, dir string) {
			mustDo(t, writeFile(filepath.Join(dir, unrecoveredMarker), []byte("held")))
			unreadable(t, state(dir))
		}, aside, true},
		{"it is torn", func(t *testing.T, _ *restartedDaemon, dir string) { tear(t, dir) }, aside, true},
		{"it is torn, in the boot of the last recovery", func(t *testing.T, d *restartedDaemon, dir string) {
			tear(t, dir)
			recoveredIn(t, d, "boot")
		}, aside, true},
		{"it is not there", func(t *testing.T, _ *restartedDaemon, dir string) { remove(t, dir) }, aside, true},
		{"it is not there, and nothing was written", func(t *testing.T, _ *restartedDaemon, dir string) {
			remove(t, dir)
			ovl, _ := epochPaths(dir, 1)
			mustDo(t, errors.Join(os.Truncate(ovl, 0), os.Truncate(ovl, 4*BlockSize)))
		}, gone, false},
		{"it is not there, as its replay did not finish", func(t *testing.T, _ *restartedDaemon, dir string) {
			remove(t, dir)
			mustDo(t, writeFile(filepath.Join(dir, replayingMarker), nil))
		}, gone, false},
		// The host was reset: what the files hold is not what was written
		// last, and the volume goes on from its last commit by contract.
		{"it is torn after a reset", func(t *testing.T, d *restartedDaemon, dir string) {
			tear(t, dir)
			recoveredIn(t, d, "the boot before")
		}, gone, true},
		{"it is not there after a reset", func(t *testing.T, d *restartedDaemon, dir string) {
			remove(t, dir)
			recoveredIn(t, d, "the boot before")
		}, gone, true},
		{"it cannot be read after a reset", func(t *testing.T, d *restartedDaemon, dir string) {
			unreadable(t, state(dir))
			recoveredIn(t, d, "the boot before")
		}, aside, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			readsAgainFor(t, 400*time.Millisecond)
			d, ctx := newRestartedDaemon(t), context.Background()
			dir := openMountOnDisk(t, d.Daemon, "vm_a", 3, 9)
			c.left(t, d, dir)
			old := time.Now().Add(-droppedKeepFor - time.Hour) // it was opened long ago
			mustDo(t, os.Chtimes(dir, old, old))
			if _, err := d.Recover(ctx); err != nil {
				t.Fatal(err)
			}

			kept := filepath.Join(d.cfg.DataDir, "unreadable", "vm_a.g3")
			at := func() string {
				if _, ok := d.GetGen("vm_a", 3); ok {
					return served
				} else if _, err := os.Lstat(kept); err == nil {
					return aside
				} else if _, err := os.Lstat(dir); err == nil {
					return "left in place"
				}
				return gone
			}
			waitFor(t, "the mount to be "+c.want, func() bool { return at() == c.want })
			var alerts, reports []string
			got := make([]byte, len("guest data"))
			switch c.want {
			case served:
				m, _ := d.GetGen("vm_a", 3)
				mustDo(t, m.readAt(ctx, got, 0))
				if _, err := os.Lstat(filepath.Join(dir, replayingMarker)); !os.IsNotExist(err) {
					t.Errorf("it is still marked as one whose replay did not finish (%v)", err)
				}
			case aside:
				alerts = []string{"vold.mount_state_unreadable"}
				waitFor(t, "the report to be noted", func() bool { _, err := os.Stat(filepath.Join(kept, reportedMarker)); return err == nil })
				f, err := os.Open(filepath.Join(kept, "epoch-1.ovl"))
				mustDo(t, err)
				defer f.Close()
				_, err = f.ReadAt(got, 0)
				mustDo(t, err)

				// Nobody gets that generation as a new one: not the start that
				// asks for it again, nor one that would reopen it, which goes
				// on with the next generation.
				spec := MountSpec{VolMount: VolMount{MountID: "vm_a", OrgID: "org", VolumeID: "vol_fast", Generation: 3}, SandboxID: "sbx", JailDir: t.TempDir()}
				if m, err := d.Open(ctx, spec); !errors.Is(err, ErrGenerationGone) {
					t.Fatalf("an open of it = %v, %v; want it gone", m, err)
				}
				spec.Reopen, spec.Fallback = true, &VolMount{MountID: "vm_a", Generation: 4}
				if _, next, err := d.openGated(ctx, spec, "vm_a/3", func() {}); err != nil || next == nil || next.Generation != 4 {
					t.Fatalf("a reopen of it goes on with %+v, %v; want generation 4", next, err)
				}
				if _, err := os.Lstat(dir); !os.IsNotExist(err) {
					t.Fatalf("something was made in its place (%v)", err)
				}
			default:
				copy(got, "guest data") // nothing to read
			}
			if string(got) != "guest data" {
				t.Errorf("its overlay reads %q", got)
			}
			if c.told {
				reports = []string{"vm_a g3 lost"}
			} else {
				time.Sleep(30 * time.Millisecond)
			}
			if got := d.cp.reports(t, len(reports)); !reflect.DeepEqual(got, reports) {
				t.Errorf("told the control plane %v, want %v", got, reports)
			}
			if got := d.alerted(); !reflect.DeepEqual(got, alerts) {
				t.Errorf("alerts %v, want %v", got, alerts)
			}
		})
	}
}

func mustDo(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// Writes that cannot be set aside stay where they are. An open of that
// generation makes nothing over them either, and tries the move again.
func TestWritesThatCannotBeSetAsideStayWhereTheyAre(t *testing.T) {
	d, ctx := newRestartedDaemon(t), context.Background()
	dir := openMountOnDisk(t, d.Daemon, "vm_a", 3, 9)
	mustDo(t, os.Remove(filepath.Join(dir, "state.json")))
	root := filepath.Join(d.cfg.DataDir, "unreadable")
	mustDo(t, os.WriteFile(root, nil, 0o600)) // no directory can be made there
	if _, err := d.Recover(ctx); err != nil {
		t.Fatal(err)
	}
	spec := MountSpec{VolMount: VolMount{MountID: "vm_a", OrgID: "org", VolumeID: "vol_fast", Generation: 3}, SandboxID: "sbx", JailDir: t.TempDir()}
	for _, at := range []string{dir, filepath.Join(root, "vm_a.g3")} {
		if m, err := d.Open(ctx, spec); !errors.Is(err, ErrGenerationGone) {
			t.Fatalf("an open of it = %v, %v; want it gone", m != nil, err)
		}
		if b, err := os.ReadFile(filepath.Join(at, "epoch-1.ovl")); err != nil || !bytes.HasPrefix(b, []byte("guest data")) {
			t.Fatalf("its writes are not at %s (%v)", at, err)
		}
		_ = os.Remove(root) // the next open can move them
	}
}

// A daemon that cannot list its mounts says so. One that served without them
// would fail the device of each as an orphan (devreap.go).
func TestAListingThatFailsIsNotNoMounts(t *testing.T) {
	d, ctx := newRestartedDaemon(t), context.Background()
	openMountOnDisk(t, d.Daemon, "vm_a", 3, 9)
	heal := unreadable(t, filepath.Join(d.cfg.DataDir, "mounts"))
	readsAgainFor(t, 20*time.Millisecond)
	if ms, err := d.Recover(ctx); err == nil {
		t.Fatalf("recovered %d mounts from a directory it cannot list", len(ms))
	}
	readsAgainFor(t, 3*time.Second)
	inAMoment(t, heal)
	if ms, err := d.Recover(ctx); err != nil || len(ms) != 1 {
		t.Fatalf("once it can be listed: %d mounts, %v; want one", len(ms), err)
	}
}

// One mount whose directory cannot be listed is neither served nor touched,
// and the others are served. The recovery is noted all the same: from here on
// a torn state is no reset's work, and what is not sure is kept.
func TestAMountThatCannotBeListedIsLeftAsItIs(t *testing.T) {
	readsAgainFor(t, 20*time.Millisecond)
	d := newRestartedDaemon(t)
	dir := openMountOnDisk(t, d.Daemon, "vm_a", 3, 9)
	openMountOnDisk(t, d.Daemon, "vm_b", 1, 10)
	heal := unreadable(t, filepath.Dir(dir))
	ms, err := d.Recover(context.Background())
	if err != nil || len(ms) != 1 || ms[0].st.MountID != "vm_b" {
		t.Fatalf("recovered %d mounts, %v; want vm_b alone", len(ms), err)
	}
	if got := d.alerted(); !reflect.DeepEqual(got, []string{"vold.mount_state_unreadable"}) {
		t.Errorf("alerts %v, want one for vm_a", got)
	}
	if b, err := os.ReadFile(filepath.Join(d.cfg.DataDir, bootFile)); string(b) != "boot" {
		t.Errorf("the last recovery is noted for boot %q (%v)", b, err)
	}
	heal()
	if m, err := d.recoverOne(dir); err != nil || m == nil {
		t.Fatalf("once it can be listed: %v, %v", m != nil, err)
	}
}

// An open that cannot look at the state of its generation makes nothing in
// its place, and a closed mount that it would have reopened goes on saving.
func TestAnOpenThatCannotSeeItsGenerationMakesNone(t *testing.T) {
	readsAgainFor(t, 20*time.Millisecond)
	r := newReopenRig(t)
	cpDown := errors.New("control plane down")
	r.cp.fail.Store(&cpDown)       // the last epoch stays unsaved
	heal := unreadable(t, r.m.dir) // its own saves of the state fail too
	done := r.open(context.Background())
	r.awaitReopening(t)
	close(r.cp.release)
	var coded *CodedError
	if o := await(t, done); !errors.As(o.err, &coded) || !coded.Retryable {
		t.Fatalf("opened: %v, %v; want a refusal that is tried again", o.m != nil, o.err)
	}
	if cur, _ := r.d.GetGen("vm_rt", 2); cur != r.m || r.m.reopened.Load() || r.devices.Load() != 0 {
		t.Fatalf("the closed mount is not what it was: %p, want %p (%d devices)", cur, r.m, r.devices.Load())
	}
	heal()
	r.cp.fail.Store(nil)
	o := await(t, r.open(context.Background()))
	if o.err != nil {
		t.Fatal(o.err)
	}
	r.checkReopened(t, o.m)
}

// One bad look at a state that is there is no answer either way: the open
// looks again.
func TestAnOpenLooksAgainForItsGeneration(t *testing.T) {
	readsAgainFor(t, 3*time.Second)
	d, ctx := newRestartedDaemon(t), context.Background()
	dir := openMountOnDisk(t, d.Daemon, "vm_a", 3, 9)
	inAMoment(t, unreadable(t, filepath.Join(dir, "state.json")))
	m, err := d.Open(ctx, MountSpec{VolMount: VolMount{MountID: "vm_a", OrgID: "org", VolumeID: "vol_fast", Generation: 3}, SandboxID: "sbx", JailDir: t.TempDir()})
	mustDo(t, err)
	got := make([]byte, len("guest data"))
	mustDo(t, m.readAt(ctx, got, 0))
	if string(got) != "guest data" {
		t.Errorf("its overlay reads %q", got)
	}
}

// A boot id that cannot be read is no other boot: every mount of the host
// would count as one from before a reset, and go.
func TestABootThatCannotBeToldIsNotAReset(t *testing.T) {
	old := bootIDFile
	bootIDFile = filepath.Join(t.TempDir(), "boot_id")
	t.Cleanup(func() { bootIDFile = old })
	mustDo(t, os.WriteFile(bootIDFile, []byte("this-boot\n"), 0o600))
	heal := unreadable(t, bootIDFile)
	readsAgainFor(t, 20*time.Millisecond)
	dir := t.TempDir()
	if d, err := New(Config{DataDir: dir, L1Dir: filepath.Join(dir, "l1"), Store: &memStore{m: map[string][]byte{}}}); err == nil {
		d.cancel()
		t.Fatal("a daemon that does not know its boot started")
	}
	readsAgainFor(t, 3*time.Second)
	inAMoment(t, heal)
	if got := BootID(); got != "this-boot" {
		t.Fatalf("boot %q once it can be read", got)
	}
}

// What says that base.bin is behind the last commit, or where its blocks
// are, cannot be read: the base is not served as it is. Blocks would read as
// they were before that commit, or as zeros.
func TestABaseThatCannotBeReadWholeIsNoBase(t *testing.T) {
	readsAgainFor(t, 20*time.Millisecond)
	d := newRestartedDaemon(t)
	dir := openMountOnDisk(t, d.Daemon, "vm_a", 3, 9)
	st := readState(t, dir)
	if _, err := d.loadBase(dir, st); err != nil {
		t.Fatal(err)
	}
	mustDo(t, os.Symlink("base.tag", filepath.Join(dir, "base.tag")))
	if _, err := d.loadBase(dir, st); err == nil {
		t.Error("a base whose tag cannot be read was taken for the last commit")
	}
	mustDo(t, os.Remove(filepath.Join(dir, "base.tag")))
	sparse := filepath.Join(dir, "sparse")
	mustDo(t, writeBaseFile(sparse, EmptyImage(1024*BlockSize), false))
	if m, err := readBaseFile(sparse, nil); err != nil || m.NBlocks() != 1024 {
		t.Fatalf("a base that ends in a hole, as most do: %v", err)
	}
	old := seekFile
	seekFile = func(int, int64, int) (int64, error) { return 0, unix.EIO }
	t.Cleanup(func() { seekFile = old })
	if _, err := d.loadBase(dir, st); !errors.Is(err, unix.EIO) {
		t.Errorf("a base whose blocks cannot be found = %v, want the error", err)
	}
}

// A commit was acknowledged with blocks that only this host has, and the
// record of them cannot be read as the next daemon starts, or no record can.
// It is read again until it can be, and the blocks go to the store. It used
// to be removed. Two reads need it, and either can fail: the one before the
// cache may drop a block, and the one that queues its upload.
func TestBlocksWhoseRecordCannotBeReadStillGoToTheStore(t *testing.T) {
	for _, c := range []struct {
		name               string
		all, first, second bool
	}{
		{"one record", false, true, true},
		{"the directory of all records", true, true, true},
		{"one record, as the cache starts", false, true, false},
		{"one record, as its blocks are queued", false, false, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			readsAgainFor(t, 20*time.Millisecond)
			d := newRestartedDaemon(t)
			cp := d.cp.fastCP
			raw := bytes.Repeat([]byte{7}, BlockSize)
			sha := sum(raw).String()
			mustDo(t, d.l1.InsertDurable("org", sha, raw))
			b, _ := json.Marshal(fastAckMarker{Org: "org", Shas: []string{sha}})
			marker, torn := d.markerPath("vc_fast1"), d.markerPath("vc_torn")
			mustDo(t, errors.Join(writeFileSynced(marker, b), writeFileSynced(torn, b[:9])))
			bad := marker
			if c.all {
				bad = filepath.Dir(marker)
				// A commit of this process records its own blocks meanwhile,
				// and stores them itself.
				mustDo(t, writeFileSynced(d.markerPath("vc_own"), b))
				d.claimMarkerKey("vc_own")
			}
			heal := func() {}
			if c.first {
				heal = unreadable(t, bad)
			} else { // not at once: one bad read does not count
				readsAgainFor(t, 3*time.Second)
				inAMoment(t, unreadable(t, bad))
			}
			pins := pendingPins(d.cfg.DataDir)
			readsAgainFor(t, 20*time.Millisecond)
			if (len(pins) == 0) != c.first {
				t.Fatalf("pins %v as the cache starts", pins)
			}
			d.l1 = openL1(t, filepath.Join(d.cfg.DataDir, "l1"), 0, pins...)
			if c.first && !c.second {
				heal()
			} else if c.second && !c.first {
				heal = unreadable(t, bad)
			}
			goLoop(t, d.Daemon, d.requeueFastAck)
			var alerts []string
			if c.second {
				alerts = []string{"vold.fastack_marker_unreadable"}
				waitFor(t, "the alert", func() bool { return len(d.alerted()) > 0 })
				time.Sleep(50 * time.Millisecond) // it is not told again
				if n := len(d.s3Queue); n != 0 {
					t.Fatalf("%d blocks were queued from a record that cannot be read", n)
				}
				heal()
			}
			waitFor(t, "the block to be queued", func() bool { return len(d.s3Queue) > 0 })
			waitFor(t, "the torn record, which no acknowledged commit has, to go", func() bool { _, err := os.Lstat(torn); return os.IsNotExist(err) })
			if n := len(d.s3Queue); n != 1 {
				t.Errorf("%d blocks queued, want the one that the earlier daemon left", n)
			}
			if n := d.l1.PinnedBytes(); n != BlockSize {
				t.Errorf("%d bytes pinned while the block waits, want its %d", n, BlockSize)
			}
			goLoop(t, d.Daemon, d.fastAckLoop)
			goLoop(t, d.Daemon, d.flushedLoop)
			waitFor(t, "the block to be told as stored", func() bool {
				cp.mu.Lock()
				defer cp.mu.Unlock()
				return reflect.DeepEqual(cp.blocks["vc_fast1"], []string{sha})
			})
			waitFor(t, "the record to go", func() bool { _, err := os.Lstat(marker); return os.IsNotExist(err) })
			if ok, _ := d.cfg.Store.Has(context.Background(), "org", sha); !ok || d.l1.PinnedBytes() != 0 {
				t.Errorf("in the store: %v, and %d bytes are still pinned", ok, d.l1.PinnedBytes())
			}
			if got := d.alerted(); !reflect.DeepEqual(got, alerts) {
				t.Errorf("alerts %v, want %v", got, alerts)
			}
		})
	}
}

// What was set aside stays a week, and is told to the control plane until it
// has heard: a daemon may have ended before that. What is set aside later is
// told at once, not with the next sweep.
func TestWhatIsSetAsideStaysAWeekAndIsToldOnce(t *testing.T) {
	d := newRestartedDaemon(t)
	at := func(name string) string { return filepath.Join(d.cfg.DataDir, "unreadable", name) }
	told := func(name string) func() bool {
		return func() bool { _, err := os.Stat(filepath.Join(at(name), reportedMarker)); return err == nil }
	}
	for _, n := range []string{"vm_told.g2", "vm_untold.g3", "vm_old.g1"} {
		mustDo(t, os.MkdirAll(at(n), 0o700))
	}
	mustDo(t, writeFile(filepath.Join(at("vm_told.g2"), reportedMarker), nil))
	old := time.Now().Add(-droppedKeepFor - time.Minute)
	mustDo(t, os.Chtimes(at("vm_old.g1"), old, old))
	recent := time.Now().Add(-droppedKeepFor + time.Hour)
	mustDo(t, os.Chtimes(at("vm_told.g2"), recent, recent))

	if _, err := d.Recover(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the report to be noted", told("vm_untold.g3"))
	waitFor(t, "the old one to go", func() bool { _, err := os.Lstat(at("vm_old.g1")); return os.IsNotExist(err) })
	dir := openMountOnDisk(t, d.Daemon, "vm_later", 1, 9)
	mustDo(t, os.Remove(filepath.Join(dir, "state.json")))
	if m, err := d.recoverOne(dir); m != nil || err != nil {
		t.Fatalf("a mount without a state: %v, %v", m != nil, err)
	}
	waitFor(t, "the later one to be told", told("vm_later.g1"))
	d.sweepAside()
	time.Sleep(30 * time.Millisecond)
	if got := d.cp.reports(t, 2); !reflect.DeepEqual(got, []string{"vm_untold g3 lost", "vm_later g1 lost"}) {
		t.Errorf("told %v, want each once", got)
	}
	if ents, _ := os.ReadDir(filepath.Join(d.cfg.DataDir, "unreadable")); len(ents) != 3 {
		t.Errorf("%d kept, want the three that are less than a week old", len(ents))
	}
}

// What a sync has put into a mount is known from two files beside its state.
// One bad read of them made those copies the guest's own changes.
func TestTheRecordsOfASyncAreReadAgain(t *testing.T) {
	readsAgainFor(t, 3*time.Second)
	m := newTestMount(t, 4*BlockSize)
	b, _ := json.Marshal([]AdoptEntry{{Path: "a", Vid: "v1", LogAt: time.Now().UnixMilli()}})
	for f, read := range map[string]func() int{
		adoptFile:  func() int { return len(m.loadAdopt()) },
		logRecFile: func() int { m.loadLogRecs(); return len(m.logRecs) },
	} {
		p := filepath.Join(m.dir, f)
		mustDo(t, writeFile(p, b))
		inAMoment(t, unreadable(t, p))
		if n := read(); n != 1 {
			t.Errorf("%d records in %s, want its one", n, f)
		}
	}
}
