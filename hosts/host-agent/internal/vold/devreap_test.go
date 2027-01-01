//go:build linux

package vold

import (
	"errors"
	"fmt"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
)

// fakeHost is the kernel and the daemon's registry, as the reaper sees them.
type fakeHost struct {
	mu       sync.Mutex
	devs     map[int]devState
	owned    func(id, call int) bool // call counts owned() calls for id
	creating bool
	calls    map[int]int
	stopped  []int
	stopErr  error
	infoGone map[int]bool // info answers errNoDev
	alerts   []string
}

func newFakeHost(devs ...int) *fakeHost {
	h := &fakeHost{devs: map[int]devState{}, calls: map[int]int{}, infoGone: map[int]bool{}}
	for _, id := range devs {
		h.devs[id] = devState{State: ublk.StateQuiesced, SrvPid: 4242}
	}
	h.owned = func(int, int) bool { return false }
	return h
}

func (h *fakeHost) reaper(mode ReapMode) *devReaper {
	return &devReaper{
		mode: mode,
		list: func() ([]int, error) {
			h.mu.Lock()
			defer h.mu.Unlock()
			var ids []int
			for id := range h.devs {
				ids = append(ids, id)
			}
			return ids, nil
		},
		info: func(id int) (devState, error) {
			h.mu.Lock()
			defer h.mu.Unlock()
			if h.infoGone[id] {
				return devState{}, errNoDev
			}
			st, ok := h.devs[id]
			if !ok {
				return devState{}, errNoDev
			}
			return st, nil
		},
		stop: func(id int) error {
			h.mu.Lock()
			defer h.mu.Unlock()
			h.stopped = append(h.stopped, id)
			if h.stopErr != nil {
				return h.stopErr
			}
			delete(h.devs, id)
			return nil
		},
		owned: func(id int) (bool, bool) {
			h.mu.Lock()
			defer h.mu.Unlock()
			h.calls[id]++
			return h.owned(id, h.calls[id]), h.creating
		},
		alert: func(kind string, err error, tags map[string]string) {
			h.mu.Lock()
			defer h.mu.Unlock()
			h.alerts = append(h.alerts, kind+":"+tags["dev"])
		},
	}
}

func passes(r *devReaper, n int) {
	for range n {
		r.pass()
		r.wg.Wait()
	}
}

// The devices 10 and 24 of 51.158.248.126: no mount serves them. Seen on two
// passes in a row, each is stopped and deleted, which fails the I/O they
// hold and lets their hypervisor exit.
func TestReaperStopsAnOrphanSeenTwice(t *testing.T) {
	h := newFakeHost(10, 24)
	r := h.reaper(ReapOn)
	passes(r, 1)
	if len(h.stopped) != 0 {
		t.Fatalf("stopped %v on the first sight", h.stopped)
	}
	passes(r, 1)
	got := map[int]bool{}
	for _, id := range h.stopped {
		got[id] = true
	}
	if len(h.stopped) != 2 || !got[10] || !got[24] {
		t.Fatalf("stopped %v, want 10 and 24", h.stopped)
	}
	passes(r, 3)
	if len(h.stopped) != 2 {
		t.Fatalf("stopped again after they were gone: %v", h.stopped)
	}
}

func TestReaperNeverTouchesAnOwnedDevice(t *testing.T) {
	h := newFakeHost(3)
	h.owned = func(int, int) bool { return true }
	passes(h.reaper(ReapOn), reapStuckPasses+2)
	if len(h.stopped) != 0 || len(h.alerts) != 0 {
		t.Fatalf("owned device: stopped %v, alerts %v", h.stopped, h.alerts)
	}
}

// While a device is being created or recovered its id may not be known yet:
// nothing is stopped then.
func TestReaperWaitsOutADeviceStartInFlight(t *testing.T) {
	h := newFakeHost(5)
	h.creating = true
	r := h.reaper(ReapOn)
	passes(r, 4)
	if len(h.stopped) != 0 {
		t.Fatalf("stopped %v with a create in flight", h.stopped)
	}
	h.creating = false
	passes(r, 1)
	if len(h.stopped) != 1 {
		t.Fatalf("stopped %v once the create was done, want [5]", h.stopped)
	}
}

// The owner check is made again right before the stop: an owner that
// appears between the pass's scan and the stop keeps its device.
func TestReaperRechecksTheOwnerRightBeforeTheStop(t *testing.T) {
	h := newFakeHost(8)
	// Calls for dev 8: pass 1 scan (1), pass 2 scan (2), pass 2 re-check (3).
	h.owned = func(id, call int) bool { return call >= 3 }
	r := h.reaper(ReapOn)
	passes(r, 2)
	if len(h.stopped) != 0 {
		t.Fatalf("stopped %v although an owner appeared at the re-check", h.stopped)
	}
	if h.calls[8] != 3 {
		t.Fatalf("owner checked %d times, want 3 (scan, scan, re-check)", h.calls[8])
	}
	passes(r, 3)
	if len(h.stopped) != 0 {
		t.Fatalf("stopped %v once owned", h.stopped)
	}
}

// The device's state is read again right before the stop: one gone by then
// is not stopped.
func TestReaperRereadsTheDeviceBeforeTheStop(t *testing.T) {
	h := newFakeHost(9)
	r := h.reaper(ReapOn)
	passes(r, 1)
	h.infoGone[9] = true
	passes(r, 1)
	if len(h.stopped) != 0 {
		t.Fatalf("stopped %v, a device gone at the re-read", h.stopped)
	}
}

func TestReaperReportModeOnlyAlertsOnce(t *testing.T) {
	h := newFakeHost(11)
	passes(h.reaper(ReapReport), reapStuckPasses*3)
	if len(h.stopped) != 0 {
		t.Fatalf("report mode stopped %v", h.stopped)
	}
	if len(h.alerts) != 1 || h.alerts[0] != "vold.ublk_orphan_stuck:11" {
		t.Fatalf("alerts %v, want one vold.ublk_orphan_stuck for 11", h.alerts)
	}
}

// An orphan the kernel will not let go is retried each pass and pages once.
func TestReaperPagesOnceForAnOrphanThatStays(t *testing.T) {
	h := newFakeHost(12)
	h.stopErr = fmt.Errorf("dev 12: %w", ublk.ErrStopTimeout)
	passes(h.reaper(ReapOn), reapStuckPasses+4)
	if len(h.stopped) < reapStuckPasses {
		t.Fatalf("retried %d times, want every pass from the second", len(h.stopped))
	}
	if len(h.alerts) != 1 || h.alerts[0] != "vold.ublk_orphan_stuck:12" {
		t.Fatalf("alerts %v, want one vold.ublk_orphan_stuck for 12", h.alerts)
	}
}

func TestReaperOffDoesNothing(t *testing.T) {
	h := newFakeHost(1)
	passes(h.reaper(ReapOff), reapStuckPasses+1)
	if len(h.stopped) != 0 || len(h.alerts) != 0 || len(h.calls) != 0 {
		t.Fatalf("off: stopped %v alerts %v calls %v", h.stopped, h.alerts, h.calls)
	}
}

func TestParseReapMode(t *testing.T) {
	for in, want := range map[string]ReapMode{"": ReapOn, "on": ReapOn, "ON": ReapOn, "report": ReapReport, " off ": ReapOff, "junk": ReapOn} {
		if got := ParseReapMode(in); got != want {
			t.Errorf("ParseReapMode(%q) = %q, want %q", in, got, want)
		}
	}
}

// The registry: a device is owned from its start until its stop finished; a
// stop that did not finish leaves it to the reaper, and pages.
func TestDeviceRegistryAndStuckStop(t *testing.T) {
	var alerts []string
	d := &Daemon{cfg: Config{Alert: func(err error, tags map[string]string) { alerts = append(alerts, tags["where"]+":"+tags["dev"]) }}}
	m := &Mount{d: d}
	m.st.MountID = "vm_test"

	end := d.beginDeviceStart()
	if _, creating := d.deviceOwned(4); !creating {
		t.Fatal("a device start in flight is not seen")
	}
	d.registerDevice(4, m)
	end()
	if owned, creating := d.deviceOwned(4); !owned || creating {
		t.Fatalf("after the start: owned=%v creating=%v", owned, creating)
	}

	old := stopDevice
	t.Cleanup(func() { stopDevice = old })
	stopDevice = func(dev *ublk.Device) error { return fmt.Errorf("dev %d: %w", dev.ID, ublk.ErrStopTimeout) }
	err := d.stopMountDevice(m, &ublk.Device{ID: 4})
	if !errors.Is(err, ublk.ErrStopTimeout) {
		t.Fatalf("err = %v", err)
	}
	if owned, _ := d.deviceOwned(4); owned {
		t.Fatal("a device whose stop did not finish is still a mount's: the reaper would never retry it")
	}
	if len(alerts) != 1 || alerts[0] != "vold.ublk_stop_stuck:4" {
		t.Fatalf("alerts %v, want one vold.ublk_stop_stuck for 4", alerts)
	}

	d.registerDevice(6, m)
	stopDevice = func(*ublk.Device) error { return nil }
	if err := d.stopMountDevice(m, &ublk.Device{ID: 6}); err != nil {
		t.Fatal(err)
	}
	if owned, _ := d.deviceOwned(6); owned {
		t.Fatal("a stopped device is still registered")
	}
	if len(alerts) != 1 {
		t.Fatalf("a clean stop paged: %v", alerts)
	}
}

// A stuck-daemon stop reads the device again right before STOP_DEV and
// sends it only while the device's server is still the stuck pid.
func TestReapStuckStopRechecksTheOwner(t *testing.T) {
	prevInfo, prevStop := reapInfo, stuckStopDev
	t.Cleanup(func() { reapInfo, stuckStopDev = prevInfo, prevStop })
	devs := map[int]devState{0: {State: ublk.StateLive, SrvPid: 4242}, 1: {State: ublk.StateLive, SrvPid: 5151}}
	reapInfo = func(id int) (devState, error) {
		st, ok := devs[id]
		if !ok {
			return devState{}, errNoDev
		}
		return st, nil
	}
	var stopped []int
	stuckStopDev = func(id int) error { stopped = append(stopped, id); return nil }
	if err := StopStuckDevice(0, 4242); err != nil {
		t.Fatalf("owner matches: %v", err)
	}
	for name, c := range map[string]struct{ id, owner int }{"another server": {1, 4242}, "gone": {7, 4242}, "no owner": {0, 0}} {
		if err := StopStuckDevice(c.id, c.owner); !errors.Is(err, ErrStuckOwnerGone) {
			t.Fatalf("%s: %v, want ErrStuckOwnerGone", name, err)
		}
	}
	if fmt.Sprint(stopped) != "[0]" {
		t.Fatalf("stopped %v, want [0]", stopped)
	}
}
