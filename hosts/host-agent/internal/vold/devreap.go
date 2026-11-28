//go:build linux

package vold

import (
	"errors"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
)

// Orphan ublk devices: a device no mount of this daemon serves.
//
// Prod 51.158.248.126, 2026-10-30: a stop's close hung in STOP_DEV, the
// daemon restarted, and its recovery could not delete the two old devices
// (ids 10 and 24) within 5 s, so it "left them and created new ones". Nothing
// looked at them again. Each held a flush its Cloud Hypervisor had sent, the
// recovery device kept it for a server that never came, and the hypervisor's
// io_uring workers sat in submit_bio_wait: the process could not exit, for
// days, and no alert said so.
//
// A device is this daemon's while it is registered (registerDevice, from the
// moment startDevice has it until its stop finished). Any other device on the
// host is an orphan: the reaper stops it (STOP_DEV fails the I/O a recovery
// device holds with EIO, which frees its opener) and deletes it, retrying
// each pass, and alerts once while one will not go. It runs only after
// Recover (until then the mounts being recovered own devices they have not
// registered yet) and never during a handoff.

// ReapMode is what the reaper does with an orphan (PT_VOLD_UBLK_REAP).
type ReapMode string

const (
	// ReapOn stops and deletes orphans (the default).
	ReapOn ReapMode = "on"
	// ReapReport only logs and alerts.
	ReapReport ReapMode = "report"
	// ReapOff does nothing.
	ReapOff ReapMode = "off"
)

// ParseReapMode reads PT_VOLD_UBLK_REAP; anything unknown is ReapOn.
func ParseReapMode(s string) ReapMode {
	switch ReapMode(strings.ToLower(strings.TrimSpace(s))) {
	case ReapReport:
		return ReapReport
	case ReapOff:
		return ReapOff
	}
	return ReapOn
}

// The reaper's cadence and bounds. (Variables for tests.)
var (
	reapEvery = 30 * time.Second
	// reapSeenPasses: an orphan is acted on only once it has been an
	// orphan on this many passes in a row (a device the kernel has just
	// handed to a create is registered within the same pass anyway).
	reapSeenPasses = 2
	// reapStuckPasses: an orphan still there after this many passes pages.
	reapStuckPasses = 6
	reapInfoWait    = 5 * time.Second
	reapStopWait    = 30 * time.Second
	reapDeleteWait  = 10 * time.Second
)

// errNoDev is a device that no longer exists.
var errNoDev = errors.New("no such ublk device")

// devState is what the reaper reads of a device (ublk.DevInfo).
type devState struct {
	State  uint16
	SrvPid int32
}

func devStateName(s uint16) string {
	switch s {
	case ublk.StateDead:
		return "dead"
	case ublk.StateLive:
		return "live"
	case ublk.StateQuiesced:
		return "quiesced"
	}
	return fmt.Sprint(s)
}

// devReaper decides; its seams are the kernel and the daemon's registry.
type devReaper struct {
	mode ReapMode
	list func() ([]int, error)
	info func(id int) (devState, error) // errNoDev when it is gone
	// stop stops and deletes the device, bounded.
	stop func(id int) error
	// owned reports whether a mount owns id, and whether a device is being
	// created or recovered right now (whose id is not known yet). The
	// daemon answers it under d.mu.
	owned func(id int) (owned, creating bool)
	alert func(kind string, err error, tags map[string]string)

	mu      sync.Mutex
	seen    map[int]int  // consecutive passes each orphan was seen
	acting  map[int]bool // a stop in flight (one per device: a second would queue behind the first in the kernel)
	alerted map[int]bool
	wg      sync.WaitGroup
}

func (r *devReaper) init() {
	if r.seen == nil {
		r.seen, r.acting, r.alerted = map[int]int{}, map[int]bool{}, map[int]bool{}
	}
}

// pass looks at every device once. Stops run in the background, one per
// device at a time; wg waits for them (tests).
func (r *devReaper) pass() {
	if r.mode == ReapOff {
		return
	}
	ids, err := r.list()
	if err != nil {
		return // no ublk on this host (or no sysfs): nothing to reap
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.init()
	present := map[int]bool{}
	for _, id := range ids {
		present[id] = true
		if owned, _ := r.owned(id); owned {
			delete(r.seen, id)
			delete(r.alerted, id)
			continue
		}
		r.seen[id]++
		n := r.seen[id]
		if n >= reapStuckPasses && !r.alerted[id] {
			r.alerted[id] = true
			st, ierr := r.info(id)
			r.alert("vold.ublk_orphan_stuck",
				fmt.Errorf("ublk device %d belongs to no mount and is still there after %d passes (%s): an opener of it (a hypervisor) may be stuck in uninterruptible I/O; mode %s", id, n, (time.Duration(n)*reapEvery).Round(time.Second), r.mode),
				map[string]string{"dev": fmt.Sprint(id), "state": devStateName(st.State), "srv_pid": fmt.Sprint(st.SrvPid), "info_err": errString(ierr), "mode": string(r.mode)})
		}
		if n < reapSeenPasses || r.acting[id] {
			continue
		}
		if r.mode == ReapReport {
			if n == reapSeenPasses {
				st, _ := r.info(id)
				log.Printf("[vold] ublk orphan dev %d state=%s srv_pid=%d: no owner; report mode, left alone", id, devStateName(st.State), st.SrvPid)
			}
			continue
		}
		// Right before the stop: the owner check again, under the daemon's
		// lock, and the device's state read again.
		if owned, creating := r.owned(id); owned || creating {
			log.Printf("[vold] ublk orphan dev %d: owned=%v create_in_flight=%v at the re-check; not stopped", id, owned, creating)
			if owned {
				delete(r.seen, id)
			}
			continue
		}
		st, ierr := r.info(id)
		if errors.Is(ierr, errNoDev) {
			delete(r.seen, id)
			continue
		}
		log.Printf("[vold] ublk orphan dev %d state=%s srv_pid=%d: no owner (rechecked); stopping and deleting it (pass %d)", id, devStateName(st.State), st.SrvPid, n)
		r.acting[id] = true
		r.wg.Add(1)
		go func(id int) {
			defer r.wg.Done()
			err := r.stop(id)
			r.mu.Lock()
			delete(r.acting, id)
			r.mu.Unlock()
			if err != nil {
				log.Printf("[vold] ublk orphan dev %d: %v; retried next pass", id, err)
				return
			}
			log.Printf("[vold] ublk orphan dev %d stopped and deleted", id)
		}(id)
	}
	for id := range r.seen {
		if !present[id] {
			if r.alerted[id] {
				log.Printf("[vold] ublk orphan dev %d is gone", id)
			}
			delete(r.seen, id)
			delete(r.alerted, id)
		}
	}
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// ---- the daemon's side ----

// registerDevice records that m serves device id.
func (d *Daemon) registerDevice(id int, m *Mount) {
	d.mu.Lock()
	if d.devs == nil {
		d.devs = map[int]*Mount{}
	}
	d.devs[id] = m
	d.mu.Unlock()
}

// releaseDevice forgets device id once its stop finished (or it is gone).
// A device whose stop did not finish stays an orphan for the reaper.
func (d *Daemon) releaseDevice(id int) {
	d.mu.Lock()
	delete(d.devs, id)
	d.mu.Unlock()
}

// beginDeviceStart marks a device create or recovery in flight; the
// returned func ends it. While any is in flight the reaper acts on nothing:
// the kernel may have handed one of them an id not registered yet.
func (d *Daemon) beginDeviceStart() func() {
	d.mu.Lock()
	d.devStarting++
	d.mu.Unlock()
	return func() {
		d.mu.Lock()
		d.devStarting--
		d.mu.Unlock()
	}
}

func (d *Daemon) deviceOwned(id int) (owned, creating bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	_, owned = d.devs[id]
	return owned, d.devStarting > 0
}

// stopMountDevice stops a mount's device and releases it from the registry
// when the kernel let it go. A stop that did not finish leaves the device to
// the reaper, and pages.
func (d *Daemon) stopMountDevice(m *Mount, dev *ublk.Device) error {
	err := stopDevice(dev)
	if err == nil || errors.Is(err, ublk.ErrNoDevice) {
		d.releaseDevice(dev.ID)
		return err
	}
	// It is no mount's any more either way: the reaper retries it.
	d.releaseDevice(dev.ID)
	if errors.Is(err, ublk.ErrStopTimeout) || errors.Is(err, ublk.ErrDeleteTimeout) {
		d.alert("vold.ublk_stop_stuck", fmt.Errorf("%s: device %d did not stop: %w; the orphan reaper retries it", m.key(), dev.ID, err),
			map[string]string{"mount": m.st.MountID, "dev": fmt.Sprint(dev.ID), "sandbox": m.st.SandboxID})
	}
	return err
}

// StartDeviceReaper starts the orphan reaper (once): call it after Recover
// and after the replicas are back, when every device of this daemon is
// registered.
func (d *Daemon) StartDeviceReaper() {
	d.reapOnce.Do(func() {
		mode := d.cfg.UblkReap
		if mode == "" {
			mode = ReapOn
		}
		r := &devReaper{
			mode:  mode,
			list:  ublkList,
			info:  reapInfo,
			stop:  reapStop,
			owned: d.deviceOwned,
			alert: func(kind string, err error, tags map[string]string) { d.alert(kind, err, tags) },
		}
		log.Printf("[vold] ublk orphan reaper: mode %s, every %s", mode, reapEvery)
		if mode == ReapOff {
			return
		}
		go func() {
			t := time.NewTicker(reapEvery)
			defer t.Stop()
			for {
				if !d.handoff.Load() {
					r.pass()
				}
				select {
				case <-d.ctx.Done():
					return
				case <-t.C:
				}
			}
		}()
	})
}

// The kernel calls of the reaper; a test fakes them.
var (
	ublkList = ublk.List
	reapInfo = func(id int) (devState, error) {
		info, err := ublk.GetInfoWithin(id, reapInfoWait)
		if errors.Is(err, ublk.ErrNoDevice) {
			return devState{}, errNoDev
		}
		return devState{State: info.State, SrvPid: info.SrvPid}, err
	}
	reapStop = reapStopDevice
)

// reapKernelBusy holds the devices a reaper stop or delete is still inside
// the kernel for. One that outlived its deadline is not sent again until it
// returns: a second command would only queue behind the first on the
// device's mutex, and each would keep a control file and ring open.
var reapKernelBusy sync.Map

// reapStopDevice is STOP_DEV then DEL_DEV, bounded as a whole.
func reapStopDevice(id int) error {
	if _, busy := reapKernelBusy.LoadOrStore(id, true); busy {
		return fmt.Errorf("dev %d: an earlier stop or delete of it is still in the kernel", id)
	}
	done := make(chan error, 1)
	go func() {
		defer reapKernelBusy.Delete(id)
		if err := ublk.StopDev(id); err != nil {
			if errors.Is(err, ublk.ErrNoDevice) {
				done <- nil
				return
			}
			done <- fmt.Errorf("STOP_DEV: %w", err)
			return
		}
		done <- ublk.Delete(id) // its STOP_DEV is a no-op now; DEL_DEV waits for the last opener
	}()
	t := time.NewTimer(reapStopWait + reapDeleteWait)
	defer t.Stop()
	select {
	case err := <-done:
		return err
	case <-t.C:
		return fmt.Errorf("dev %d: %w (left to finish in the kernel)", id, ublk.ErrStopTimeout)
	}
}

// StopStuckDevice sends STOP_DEV alone to a device whose server cannot exit
// (the host agent's recovery of a zombie daemon), bounded by reapStopWait,
// and never again while an earlier stop or delete of it is in the kernel
// (reapKernelBusy). owner is the server pid the caller proved stuck: the
// device is read again inside the single-flight slot, right before the stop,
// and left alone unless its server is still owner (a device the zombie let
// go, or one a new daemon now serves, is never stopped). Not DEL_DEV: that
// waits for the last opener, and a node replica's host mount is one, so the
// device would be left half deleted and the next daemon would find it
// unreadable and give the mount up (its overlays with it). Stopped, the
// device is DEAD: the next daemon replaces it with a fresh one and keeps the
// mount and its overlays (Mount.startDevice).
func StopStuckDevice(id, owner int) error {
	if _, busy := reapKernelBusy.LoadOrStore(id, true); busy {
		return fmt.Errorf("dev %d: an earlier stop or delete of it is still in the kernel", id)
	}
	done := make(chan error, 1)
	go func() {
		defer reapKernelBusy.Delete(id)
		st, err := reapInfo(id)
		if errors.Is(err, errNoDev) {
			done <- fmt.Errorf("dev %d: gone: %w", id, ErrStuckOwnerGone)
			return
		}
		if err != nil {
			done <- fmt.Errorf("dev %d: reading it before the stop: %w", id, err)
			return
		}
		if owner <= 0 || int(st.SrvPid) != owner {
			done <- fmt.Errorf("dev %d: server is now pid %d, not %d: %w", id, st.SrvPid, owner, ErrStuckOwnerGone)
			return
		}
		err = stuckStopDev(id)
		if errors.Is(err, ublk.ErrNoDevice) {
			err = nil
		}
		done <- err
	}()
	t := time.NewTimer(reapStopWait)
	defer t.Stop()
	select {
	case err := <-done:
		return err
	case <-t.C:
		return fmt.Errorf("dev %d: STOP_DEV still in the kernel after %s", id, reapStopWait)
	}
}

// ErrStuckOwnerGone: StopStuckDevice found the device gone or no longer
// served by the stuck pid, and sent nothing.
var ErrStuckOwnerGone = errors.New("device no longer served by the stuck daemon; not stopped")

// stuckStopDev is StopStuckDevice's kernel call (a test fakes it).
var stuckStopDev = ublk.StopDev
