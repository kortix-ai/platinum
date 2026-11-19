//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
)

// reportCP records mount reports.
type reportCP struct {
	*fastCP
	mu  sync.Mutex
	got []string
}

func (c *reportCP) ReportMount(_ context.Context, id string, r MountReport) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.got = append(c.got, fmt.Sprintf("%s g%d %s", id, r.Generation, r.State))
	return nil
}

func (c *reportCP) reports(t *testing.T, want int) []string {
	t.Helper()
	for i := 0; i < 200; i++ {
		c.mu.Lock()
		n := len(c.got)
		c.mu.Unlock()
		if n >= want {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.got...)
}

// openMountOnDisk leaves an open mount (its VM running) at its place under
// the daemon's data dir, as a daemon that died while serving it does.
func openMountOnDisk(t *testing.T, d *Daemon, id string, gen, devID int) string {
	t.Helper()
	const size = 4 * BlockSize
	dir := d.mountDir(id, gen)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	m := d.newMount(dir)
	m.st = mountState{MountID: id, VolumeID: "vol_held", OrgID: "org", SandboxID: "sbx", JailDir: t.TempDir(),
		Generation: gen, NextEpoch: 2, DevID: devID, BootID: d.bootID, Epochs: []epochRec{{E: 1, State: epActive}}}
	e, err := openEpoch(dir, 1, size)
	if err != nil {
		t.Fatal(err)
	}
	m.ls.Store(&layerSet{active: e, base: EmptyImage(size)})
	if err := writeFileDurable(filepath.Join(dir, "base.bin"), m.ls.Load().base.marshal()); err != nil {
		t.Fatal(err)
	}
	if err := m.writeAt(context.Background(), []byte("guest data"), 0); err != nil {
		t.Fatal(err)
	}
	if err := m.saveState(); err != nil {
		t.Fatal(err)
	}
	m.closeFiles()
	return dir
}

// fakeUblk swaps the kernel calls startDevice makes for a device id 9 that is
// still LIVE under its previous server, and counts what recovery does to it.
type fakeUblk struct {
	recoverErr       error
	waits            []time.Duration
	created, deleted atomic.Int32
}

func useFakeUblk(t *testing.T, f *fakeUblk) {
	t.Helper()
	gi, rc, cr, dw := ublkGetInfo, ublkRecover, ublkCreate, ublkDeleteWithin
	ublkGetInfo = func(int) (ublk.DevInfo, error) {
		return ublk.DevInfo{State: ublk.StateLive, SrvPid: 4242, Flags: ublk.FUserRecovery | ublk.FUserRecoveryReissue}, nil
	}
	ublkRecover = func(_ int, _ ublk.Handler, wait time.Duration) (*ublk.Device, error) {
		f.waits = append(f.waits, wait)
		return nil, f.recoverErr
	}
	ublkCreate = func(ublk.Config, ublk.Handler) (*ublk.Device, error) {
		f.created.Add(1)
		return nil, errors.New("fake: no ublk")
	}
	ublkDeleteWithin = func(int, time.Duration) error { f.deleted.Add(1); return nil }
	t.Cleanup(func() { ublkGetInfo, ublkRecover, ublkCreate, ublkDeleteWithin = gi, rc, cr, dw })
}

// stopRetiring ends the daemon's retireUnrecovered goroutines before the
// fakes they call are swapped back (cleanups run last-registered first).
func stopRetiring(t *testing.T, d *Daemon) {
	t.Cleanup(func() {
		d.cancel()
		d.retiring.Wait()
	})
}

func shortRecoveryWaits(t *testing.T, wait time.Duration) {
	t.Helper()
	w, r, p := deviceRecoverWait, deviceInfoRetry, unrecoveredPoll
	deviceRecoverWait, deviceInfoRetry, unrecoveredPoll = wait, 5*time.Millisecond, 10*time.Millisecond
	t.Cleanup(func() { deviceRecoverWait, deviceInfoRetry, unrecoveredPoll = w, r, p })
}

// After a daemon restart, a device whose previous server has not let go of it
// in time is the guest's disk all the same: recovery must neither delete it
// nor hand the mount a new one (Cloud Hypervisor keeps the old one open, so
// the guest's I/O would fail for good). The mount is reported lost (its row
// stays, for the sandbox's next start to remount at head) and marked so no
// later recovery revives it. Its VM is left running.
func TestRecoveryNeverReplacesTheDeviceItsVMHolds(t *testing.T) {
	m0, _, _ := newFastMount(t, 4*BlockSize, false)
	d := m0.d
	cp := &reportCP{fastCP: newFastCP()}
	d.cfg.CP = cp
	d.bootID = "boot"
	dir := openMountOnDisk(t, d, "vm_held", 3, 9)

	f := &fakeUblk{recoverErr: fmt.Errorf("ublk device 9 state=1: %w", ublk.ErrNotQuiesced)}
	useFakeUblk(t, f)
	shortRecoveryWaits(t, 2*time.Minute)
	stopRetiring(t, d)
	m, err := d.recoverOne(dir)
	if m != nil || !errors.Is(err, errDeviceNotRecovered) {
		t.Fatalf("recoverOne = %v, %v; want errDeviceNotRecovered", m, err)
	}
	if n := f.deleted.Load(); n != 0 {
		t.Fatalf("the held device was deleted %d times", n)
	}
	if n := f.created.Load(); n != 0 {
		t.Fatalf("%d new devices created in place of the held one", n)
	}
	if len(f.waits) != 1 || f.waits[0] < time.Minute {
		t.Fatalf("recovery waits %v; want one wait bounded in minutes", f.waits)
	}
	if got := cp.reports(t, 1); len(got) != 1 || got[0] != "vm_held g3 lost" {
		t.Fatalf("reports = %v, want the mount reported lost", got)
	}
	if _, err := os.Stat(filepath.Join(dir, unrecoveredMarker)); err != nil {
		t.Fatalf("the mount is not marked unrecovered: %v", err)
	}
	// Its previous server still serves the device: the directory stays
	// until the device is gone.
	time.Sleep(50 * time.Millisecond)
	if _, err := os.Stat(filepath.Join(dir, "state.json")); err != nil {
		t.Fatalf("the mount's state went while its device is held: %v", err)
	}
	if _, ok := d.GetGen("vm_held", 3); ok {
		t.Fatal("a mount without its device was registered")
	}
	// Still LIVE under its previous server: stopping it now would loop in
	// the kernel, so nothing is sent to it.
	if n := f.deleted.Load(); n != 0 {
		t.Fatalf("a device still LIVE under its previous server was stopped %d times", n)
	}
}

// A device not recovered in time is failed, not its VM: once the kernel has
// quiesced it (its previous server is dead), it is stopped, so the guest's
// queued and later I/O fails with EIO and the sandbox keeps running. The stop
// is never sent while the device is LIVE, and sent once: the kernel removes
// the device when the VM lets go of it, and the mount's directory goes.
func TestUnrecoveredDeviceIsStoppedNotItsVM(t *testing.T) {
	m0, _, _ := newFastMount(t, 4*BlockSize, false)
	d := m0.d
	cp := &reportCP{fastCP: newFastCP()}
	d.cfg.CP = cp
	var rootLost atomic.Int32
	d.cfg.RootLost = func(string) { rootLost.Add(1) }
	d.bootID = "boot"
	dir := openMountOnDisk(t, d, "vm_stuck", 4, 9)

	// Recovery fails: START_USER_RECOVERY stays EBUSY while an fd on the old
	// char device survives.
	f := &fakeUblk{recoverErr: fmt.Errorf("START_USER_RECOVERY: device or resource busy: %w", ublk.ErrNotQuiesced)}
	useFakeUblk(t, f)
	shortRecoveryWaits(t, 50*time.Millisecond)
	const (
		live = iota
		quiesced
		dead
		gone
	)
	var state atomic.Int32 // the device as the kernel reports it
	var liveDeletes atomic.Int32
	ublkGetInfo = func(int) (ublk.DevInfo, error) {
		switch state.Load() {
		case live:
			return ublk.DevInfo{State: ublk.StateLive, SrvPid: 4242, Flags: ublk.FUserRecovery}, nil
		case quiesced:
			return ublk.DevInfo{State: ublk.StateQuiesced, SrvPid: 4242, Flags: ublk.FUserRecovery}, nil
		case dead:
			return ublk.DevInfo{State: ublk.StateDead, Flags: ublk.FUserRecovery}, nil
		}
		return ublk.DevInfo{}, ublk.ErrNoDevice
	}
	ublkDeleteWithin = func(int, time.Duration) error {
		f.deleted.Add(1)
		if state.Load() == live {
			liveDeletes.Add(1)
		}
		// STOP_DEV went through; DEL_DEV waits for the VM to close the disk.
		state.Store(dead)
		return ublk.ErrDeleteTimeout
	}
	stopRetiring(t, d)

	if m, err := d.recoverOne(dir); m != nil || !errors.Is(err, errDeviceNotRecovered) {
		t.Fatalf("recoverOne = %v, %v; want errDeviceNotRecovered", m, err)
	}
	if got := cp.reports(t, 1); len(got) != 1 || got[0] != "vm_stuck g4 lost" {
		t.Fatalf("reports = %v, want the mount reported lost while its device is still held", got)
	}
	time.Sleep(50 * time.Millisecond)
	if n := f.deleted.Load(); n != 0 {
		t.Fatalf("stopped %d times while its previous server holds it", n)
	}

	// The previous server dies; the kernel quiesces the device.
	state.Store(quiesced)
	waitFor(t, "the quiesced device to be stopped", func() bool { return f.deleted.Load() == 1 })
	waitFor(t, "the unrecovered mount to be retired", func() bool { _, err := os.Stat(dir); return os.IsNotExist(err) })
	time.Sleep(50 * time.Millisecond)
	if n, l := f.deleted.Load(), liveDeletes.Load(); n != 1 || l != 0 {
		t.Fatalf("stops = %d (%d while LIVE); want one, once quiesced", n, l)
	}
	if f.created.Load() != 0 {
		t.Fatal("a new device was created for the held one")
	}
	if n := rootLost.Load(); n != 0 {
		t.Fatalf("the VM of a sandbox that lost a non-root volume was failed %d times", n)
	}
}

// A root disk's device that does not come back fails its VM (RootLost): with
// "/" failing its I/O the sandbox would run on as a shell, while failed it
// reads as a crash its next start recovers from.
func TestUnrecoveredRootDiskFailsItsVM(t *testing.T) {
	m0, _, _ := newFastMount(t, 4*BlockSize, false)
	d := m0.d
	d.cfg.CP = &reportCP{fastCP: newFastCP()}
	var lost []string
	var mu sync.Mutex
	d.cfg.RootLost = func(sbx string) { mu.Lock(); lost = append(lost, sbx); mu.Unlock() }
	d.bootID = "boot"
	dir := openMountOnDisk(t, d, "vm_rootdisk", 1, 9)
	b, _ := os.ReadFile(filepath.Join(dir, "state.json"))
	var st mountState
	_ = json.Unmarshal(b, &st)
	st.MountPath = "/"
	b, _ = json.Marshal(&st)
	if err := os.WriteFile(filepath.Join(dir, "state.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}
	useFakeUblk(t, &fakeUblk{recoverErr: ublk.ErrNotQuiesced})
	shortRecoveryWaits(t, 30*time.Millisecond)
	stopRetiring(t, d)
	if _, err := d.recoverOne(dir); !errors.Is(err, errDeviceNotRecovered) {
		t.Fatalf("err = %v, want errDeviceNotRecovered", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(lost) != 1 || lost[0] != "sbx" {
		t.Fatalf("root lost for %v; want the mount's sandbox", lost)
	}
}

// failingCP fails every mount report until up.
type failingCP struct {
	*reportCP
	up atomic.Bool
}

func (c *failingCP) ReportMount(ctx context.Context, id string, r MountReport) error {
	if !c.up.Load() {
		return errors.New("dial tcp: connection refused")
	}
	return c.reportCP.ReportMount(ctx, id, r)
}

// A device failed while the lost report could not get through: the mount's
// directory stays for the next daemon to report it, and must no longer name
// the device. The kernel hands a deleted device's id to the next one it
// creates (another mount's), and a later daemon failed that one.
func TestUnrecoveredMountForgetsTheDeviceItFailed(t *testing.T) {
	m0, _, _ := newFastMount(t, 4*BlockSize, false)
	d := m0.d
	cp := &failingCP{reportCP: &reportCP{fastCP: newFastCP()}}
	d.cfg.CP = cp
	d.bootID = "boot"
	dir := openMountOnDisk(t, d, "vm_lost", 5, 9)
	f := &fakeUblk{recoverErr: fmt.Errorf("START_USER_RECOVERY: busy: %w", ublk.ErrNotQuiesced)}
	useFakeUblk(t, f)
	shortRecoveryWaits(t, 30*time.Millisecond)
	var reused atomic.Bool // id 9 now belongs to another mount's device
	var deletedOther atomic.Int32
	ublkGetInfo = func(int) (ublk.DevInfo, error) {
		return ublk.DevInfo{State: ublk.StateQuiesced, SrvPid: 4242, Flags: ublk.FUserRecovery}, nil
	}
	ublkDeleteWithin = func(int, time.Duration) error {
		if reused.Load() {
			deletedOther.Add(1)
		}
		f.deleted.Add(1)
		return nil
	}

	// Daemon 1 fails the device, but stops before its report gets through.
	if m, err := d.recoverOne(dir); m != nil || !errors.Is(err, errDeviceNotRecovered) {
		t.Fatalf("recoverOne = %v, %v", m, err)
	}
	waitFor(t, "the device to be failed", func() bool { return f.deleted.Load() == 1 })
	waitFor(t, "the failed device to be forgotten", func() bool {
		b, err := os.ReadFile(filepath.Join(dir, "state.json"))
		var st mountState
		return err == nil && json.Unmarshal(b, &st) == nil && st.DevID == -1
	})
	d.cancel()
	d.retiring.Wait()

	// The kernel reuses id 9; daemon 2 reports the mount and retires it,
	// leaving the device alone.
	reused.Store(true)
	cp.up.Store(true)
	d.ctx, d.cancel = context.WithCancel(context.Background())
	stopRetiring(t, d)
	if _, err := d.Recover(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the unrecovered mount to be retired", func() bool { _, err := os.Stat(dir); return os.IsNotExist(err) })
	if n := deletedOther.Load(); n != 0 {
		t.Fatalf("daemon 2 failed device id 9, now another mount's, %d times", n)
	}
	if got := cp.reports(t, 1); len(got) != 1 || got[0] != "vm_lost g5 lost" {
		t.Fatalf("reports = %v; want the mount reported lost once the CP answers", got)
	}
}

// A mount an earlier daemon gave up on is never revived: a later Recover
// leaves its device alone, reports it lost again, and retires its directory
// once the device is gone.
func TestRecoverRetiresAnUnrecoveredMount(t *testing.T) {
	m0, _, _ := newFastMount(t, 4*BlockSize, false)
	d := m0.d
	cp := &reportCP{fastCP: newFastCP()}
	d.cfg.CP = cp
	d.bootID = "boot"
	dir := openMountOnDisk(t, d, "vm_gaveup", 2, 9)
	if err := writeFileDurable(filepath.Join(dir, unrecoveredMarker), []byte("not quiesced")); err != nil {
		t.Fatal(err)
	}
	f := &fakeUblk{}
	useFakeUblk(t, f)
	shortRecoveryWaits(t, time.Second)
	var gone atomic.Bool
	ublkGetInfo = func(int) (ublk.DevInfo, error) {
		if gone.Load() {
			return ublk.DevInfo{}, ublk.ErrNoDevice
		}
		return ublk.DevInfo{State: ublk.StateLive, SrvPid: 4242, Flags: ublk.FUserRecovery}, nil
	}
	stopRetiring(t, d)
	old := startMountDevice
	var started atomic.Int32
	startMountDevice = func(*Mount, bool) error { started.Add(1); return nil }
	t.Cleanup(func() { startMountDevice = old })

	ms, err := d.Recover(context.Background())
	if err != nil || len(ms) != 0 || started.Load() != 0 {
		t.Fatalf("Recover = %d mounts, %v, %d devices started; want the marked mount left alone", len(ms), err, started.Load())
	}
	if got := cp.reports(t, 1); len(got) != 1 || got[0] != "vm_gaveup g2 lost" {
		t.Fatalf("reports = %v, want the mount reported lost", got)
	}
	time.Sleep(50 * time.Millisecond)
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("retired while its device is still served: %v", err)
	}
	gone.Store(true)
	for i := 0; i < 200; i++ {
		if _, err := os.Stat(dir); os.IsNotExist(err) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("the unrecovered mount's directory stays once its device is gone: %v", err)
	}
	if f.created.Load() != 0 {
		t.Fatal("a device was created for a mount given up on")
	}
}

// The control file not answering is no proof the device is gone: it is not
// replaced, and the read is retried within the recovery's bound before the
// mount is given up on.
func TestRecoveryKeepsADeviceItCannotRead(t *testing.T) {
	m0, _, _ := newFastMount(t, 4*BlockSize, false)
	d := m0.d
	d.bootID = "boot"
	dir := openMountOnDisk(t, d, "vm_unread", 2, 9)
	f := &fakeUblk{}
	useFakeUblk(t, f)
	shortRecoveryWaits(t, 100*time.Millisecond)
	stopRetiring(t, d)
	var reads atomic.Int32
	ublkGetInfo = func(int) (ublk.DevInfo, error) {
		reads.Add(1)
		return ublk.DevInfo{}, errors.New("open /dev/ublk-control: EMFILE")
	}
	if _, err := d.recoverOne(dir); !errors.Is(err, errDeviceNotRecovered) {
		t.Fatalf("err = %v, want errDeviceNotRecovered", err)
	}
	if f.created.Load() != 0 || f.deleted.Load() != 0 {
		t.Fatalf("created=%d deleted=%d; want neither", f.created.Load(), f.deleted.Load())
	}
	if reads.Load() < 3 {
		t.Fatalf("the device's state was read %d times; want retries", reads.Load())
	}
}

// A transient failure to read the device's state (fd pressure at the
// daemon's start) does not cost the mount: once the read answers, the device
// is recovered.
func TestRecoveryRetriesATransientDeviceRead(t *testing.T) {
	m0, _, _ := newFastMount(t, 4*BlockSize, false)
	d := m0.d
	d.bootID = "boot"
	dir := openMountOnDisk(t, d, "vm_flaky", 1, 9)
	f := &fakeUblk{recoverErr: ublk.ErrNotQuiesced}
	useFakeUblk(t, f)
	shortRecoveryWaits(t, 5*time.Second)
	stopRetiring(t, d)
	var reads atomic.Int32
	ublkGetInfo = func(int) (ublk.DevInfo, error) {
		if reads.Add(1) <= 2 {
			return ublk.DevInfo{}, errors.New("open /dev/ublk-control: EMFILE")
		}
		return ublk.DevInfo{State: ublk.StateLive, SrvPid: 4242, Flags: ublk.FUserRecovery}, nil
	}
	_, _ = d.recoverOne(dir)
	if len(f.waits) != 1 {
		t.Fatalf("recover attempts %d after a transient read failure; want 1", len(f.waits))
	}
}

// Mounts recover in parallel, so one slow device does not add its wait to
// every other mount's; Recover returns once every mount is back.
func TestRecoverBringsMountsBackInParallel(t *testing.T) {
	m0, _, _ := newFastMount(t, 4*BlockSize, false)
	d := m0.d
	d.bootID = "boot"
	openMountOnDisk(t, d, "vm_slow", 1, 5)
	openMountOnDisk(t, d, "vm_fast", 1, 6)
	openMountOnDisk(t, d, "vm_fast2", 1, 7)

	var inFlight, peak atomic.Int32
	old := startMountDevice
	startMountDevice = func(m *Mount, recover bool) error {
		if !recover {
			return errors.New("not a recovery")
		}
		n := inFlight.Add(1)
		defer inFlight.Add(-1)
		for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
		}
		if m.st.MountID == "vm_slow" {
			time.Sleep(300 * time.Millisecond)
		} else {
			time.Sleep(50 * time.Millisecond)
		}
		return nil
	}
	t.Cleanup(func() { startMountDevice = old })
	t.Cleanup(func() {
		for _, m := range d.All() {
			m.stopLoop()
			m.closeFiles()
			m.baseWG.Wait()
		}
	})

	ms, err := d.Recover(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(ms) != 3 {
		t.Fatalf("recovered %d mounts; want all three before Recover returns", len(ms))
	}
	if peak.Load() < 2 {
		t.Fatalf("mounts recovered one at a time (peak %d)", peak.Load())
	}
	for _, id := range []string{"vm_slow", "vm_fast", "vm_fast2"} {
		if _, ok := d.GetGen(id, 1); !ok {
			t.Fatalf("%s not served after Recover", id)
		}
	}
}

// While Recover runs the server answers only version, config and handoff: a
// listing then would leave out the mounts still waiting for their devices,
// and the host-agent would take their sandboxes for volume-less.
func TestServerRefusesMountCallsWhileRecovering(t *testing.T) {
	m0, _, _ := newFastMount(t, 4*BlockSize, false)
	srv := NewServer(m0.d, ServerHooks{Version: "v1"})
	get := func(path string) (int, map[string]any) {
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/v1/"+path, nil))
		var body map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &body)
		return w.Code, body
	}
	srv.SetRecovering(true)
	if code, body := get("version"); code != 200 || body["recovering"] != true {
		t.Fatalf("version while recovering = %d %v", code, body)
	}
	for _, p := range []string{"mounts", "mounts?sandbox=sbx", "mounts/vm_x", "stats", "replicas"} {
		code, body := get(p)
		if code == 200 || body["code"] != "unavailable" || body["retryable"] != true {
			t.Fatalf("%s while recovering = %d %v; want a retryable refusal", p, code, body)
		}
	}
	srv.SetRecovering(false)
	if code, body := get("version"); code != 200 || body["recovering"] != false {
		t.Fatalf("version after recovery = %d %v", code, body)
	}
	if code, _ := get("mounts"); code != 200 {
		t.Fatalf("mounts after recovery = %d", code)
	}
}
