package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// Volume mounts in the sandbox lifecycle: devices are opened in the volume
// daemon before CH boots or restores, attached as plain virtio-blk disks, and
// mounted by the in-VM agent once it answers. Every path that stops the guest
// runs a final commit first.

// ---- boot ----

type volBootDisk struct {
	Mount  vold.VolMount
	Device vold.Device
	// Reopened: the boot asked for a generation left unflushed on this host
	// (VolMount.Reopen), whether the daemon reopened it or, gone, opened its
	// fallback. Its device is never closed with a discard (volCloseBootDisk).
	Reopened bool
}

// volCloseBootDisk closes the device of a boot that failed or left it out.
// A device that is only the boot's is discarded: no guest wrote to it that
// anything else needs. A reopened unflushed generation holds the only copy
// of the last session's writes in its overlays (and its fallback, once a
// guest ran, writes of its own): a discard retired it and they were gone.
// It is closed without one, and the closed mount commits what it holds. kept
// reports such a close, flushed whether nothing was left to commit.
func volCloseBootDisk(sandboxID string, c *vold.Client, d volBootDisk) (kept, flushed bool) {
	if !d.Reopened {
		ctx, cancel := context.WithTimeout(context.Background(), volCloseWait)
		defer cancel()
		_, _ = c.Close(ctx, d.Mount.MountID, d.Mount.Generation, true, false)
		return false, false
	}
	cr, end := volCloseMount(c, sandboxID, d.Mount.MountID, d.Mount.Generation, false, false, volCloseWait)
	return end != volCloseGone, end == volCloseDone && cr.Flushed && cr.Dropped == ""
}

// volCloseBootDisks closes the devices of a boot that ends without them, and returns those
// it closed with writes still to commit. They are reported unflushed, so no start opens
// them afresh before the writes land (the closed mount reports their landing itself).
// Where the boot's VM may still run it closes none and returns them all.
func volCloseBootDisks(sandboxID string, disks []volBootDisk, why string) (unflushed map[string]bool) {
	unflushed = map[string]bool{}
	if len(disks) > 0 && vmMayRun(sandboxID) {
		volKeepWithVM(sandboxID)
		for _, d := range disks {
			unflushed[d.Mount.MountID] = true
		}
		return unflushed
	}
	c := volClient()
	if c == nil {
		return nil
	}
	for _, d := range disks {
		if kept, flushed := volCloseBootDisk(sandboxID, c, d); kept && !flushed {
			unflushed[d.Mount.MountID] = true
			volReport(sandboxID, d.Mount.MountID, vold.MountReport{State: "unflushed", Generation: d.Mount.Generation, Error: why})
		}
	}
	return unflushed
}

var (
	volBootMu    sync.Mutex
	volBootDisks = map[string][]volBootDisk{}
	// volPendingStart holds the volMounts of a sandbox.start until the resume
	// path knows whether it cold-boots (it uses them) or restores memory (it
	// reopens what vol-meta.json names instead).
	volPendingStart = map[string][]vold.VolMount{}
)

// volSteps times the steps of one volume operation for its [perf] line.
type volSteps struct {
	t0, last time.Time
	b        strings.Builder
}

func newVolSteps() *volSteps {
	now := time.Now()
	return &volSteps{t0: now, last: now}
}

func (s *volSteps) mark(step string) {
	now := time.Now()
	fmt.Fprintf(&s.b, " %s=%dms", step, now.Sub(s.last).Milliseconds())
	s.last = now
}

func (s *volSteps) String() string {
	return fmt.Sprintf("%s total=%dms", s.b.String(), time.Since(s.t0).Milliseconds())
}

func jailDirFor(sandboxID string) string { return filepath.Join(dataRoot, "vms", sandboxID) }

func volSpec(sandboxID string, m vold.VolMount) vold.MountSpec {
	return vold.MountSpec{VolMount: m, SandboxID: sandboxID, JailDir: jailDirFor(sandboxID)}
}

// volOptional: a mount its boot may go on without (vold.VolMount.Optional).
// A root disk boots the guest, an exclusive mount is the box's one writer, and
// an unflushed reopen holds writes that exist only on this host: each keeps
// the boot strict whatever the payload says.
func volOptional(m vold.VolMount) bool {
	return m.Optional && !m.Root && !m.Exclusive && !m.Reopen
}

// volFailCode is the code a failed mount is reported with: the error's own,
// else dflt.
func volFailCode(err error, dflt string) string {
	var ce *vold.CodedError
	if errors.As(err, &ce) && ce.Code != "" {
		return ce.Code
	}
	return dflt
}

// Codes an optional mount the boot went on without is reported failed with,
// when its error carries none.
const (
	volOptionalOpenFailed  = "device_open_failed"
	volOptionalNoDaemon    = "volume_daemon_unavailable"
	volOptionalGuestFailed = "guest_mount_failed"
)

// volBootDropped names, per sandbox, the optional mounts its last boot went
// on without: the pull after that boot leaves them out (they have no device).
var volBootDropped = map[string]map[string]bool{}

func volNoteDropped(sandboxID, mountID string) {
	volBootMu.Lock()
	defer volBootMu.Unlock()
	if volBootDropped[sandboxID] == nil {
		volBootDropped[sandboxID] = map[string]bool{}
	}
	volBootDropped[sandboxID][mountID] = true
}

func volWasDropped(sandboxID, mountID string) bool {
	volBootMu.Lock()
	defer volBootMu.Unlock()
	return volBootDropped[sandboxID][mountID]
}

// volDropOptionalBeforeBoot reports an optional mount whose device could not
// be opened: the boot goes on without it, and the control plane holds it and
// attaches it later (apps/api/src/vol/optionalMounts.ts).
func volDropOptionalBeforeBoot(sandboxID string, m vold.VolMount, code string, err error) {
	log.Printf("[host-agent] %s: optional volume mount %s at %s: %v; the sandbox boots without it", sandboxID, m.MountID, m.MountPath, err)
	volNoteDropped(sandboxID, m.MountID)
	volReport(sandboxID, m.MountID, vold.MountReport{State: "failed", Code: code, Generation: m.Generation, Error: "device open failed: " + err.Error()})
}

// volLeaveOutBeforeBoot reports a mount whose device could not be opened
// for a boot that goes on without it: an optional one is held for the retry
// loop (volDropOptionalBeforeBoot), a required one is kept for the next start
// (volHoldOutOfBoot).
func volLeaveOutBeforeBoot(sandboxID string, m vold.VolMount, code string, err error) {
	if volOptional(m) {
		volDropOptionalBeforeBoot(sandboxID, m, code, err)
		return
	}
	volHoldOutOfBoot(sandboxID, m, code, false, "device open failed: "+err.Error())
}

// volHoldOutOfBoot reports a required mount a boot went on without: the
// sandbox runs, the volume is not mounted in it, and the control plane keeps
// the row with why (parked) for the next start to mount. One whose device
// took writes before it was closed (dirty) is reported unflushed: those
// writes are this host's, and the daemon commits them. Never an exclusive
// mount or an unflushed reopen (volMayLeaveOut).
func volHoldOutOfBoot(sandboxID string, m vold.VolMount, code string, dirty bool, why string) {
	log.Printf("[host-agent] %s: volume mount %s at %s: %s; the sandbox starts without it", sandboxID, m.MountID, m.MountPath, why)
	volNoteDropped(sandboxID, m.MountID)
	state := "unmounted"
	if dirty {
		state = "unflushed"
	}
	volReport(sandboxID, m.MountID, vold.MountReport{State: state, Code: code, Generation: m.Generation,
		Error: "the sandbox started without this volume: " + why})
}

// volLeaveOutOfBoot takes a sandbox's volume disks out of its boot, for a
// cold boot whose guest did not come ready with them attached (a device that
// does not answer can hold up the guest's boot), so the next attempt boots the
// sandbox without them. Each device is closed without a discard: whatever the
// guest wrote is committed by the closed mount. Each mount is reported as volLeaveOutBeforeBoot does. It
// reports false, leaving everything as it was, when the boot has no volume
// disk, or one it must never run without (volMayLeaveOut).
func volLeaveOutOfBoot(sandboxID, why string) bool {
	volBootMu.Lock()
	disks := volBootDisks[sandboxID]
	for _, d := range disks {
		if d.Reopened || !volMayLeaveOut(d.Mount, true) {
			volBootMu.Unlock()
			return false
		}
	}
	if len(disks) == 0 {
		volBootMu.Unlock()
		return false
	}
	delete(volBootDisks, sandboxID)
	volBootMu.Unlock()
	c := volClient()
	var wg sync.WaitGroup
	for _, d := range disks {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var cr vold.CloseResult
			if c != nil {
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				var err error
				cr, err = c.CloseFull(ctx, d.Mount.MountID, d.Mount.Generation, false, false, true)
				cancel()
				if err != nil {
					log.Printf("[host-agent] %s: close volume mount %s left out of the boot: %v", sandboxID, d.Mount.MountID, err)
				}
			}
			if volOptional(d.Mount) {
				log.Printf("[host-agent] %s: optional volume mount %s at %s: %s; the sandbox boots without it", sandboxID, d.Mount.MountID, d.Mount.MountPath, why)
				volNoteDropped(sandboxID, d.Mount.MountID)
				volReport(sandboxID, d.Mount.MountID, vold.MountReport{State: "failed", Code: volGuestNotReady, Generation: d.Mount.Generation, Error: why})
				return
			}
			volHoldOutOfBoot(sandboxID, d.Mount, volGuestNotReady, c != nil && !cr.Flushed, why)
		}()
	}
	wg.Wait()
	return true
}

// volGuestNotReady is the code a mount left out of a boot whose guest did not
// come ready with it is reported with.
const volGuestNotReady = "guest_not_ready_with_volume"

// volOpenRestartWait bounds how long an open the daemon died under waits for
// the supervisor's next daemon: the kill's wait (30 s) and a new daemon's
// recovery of every mount on the host (volEnsureDaemon gives it 60 s).
const volOpenRestartWait = 90 * time.Second

// volOpen opens a mount's device, once more on the next daemon when the one
// serving the call died under it (killed as wedged, or crashed): a sandbox
// create then sees a restart's latency instead of failing. Sending it again
// is safe: an open is keyed by mount and generation, and the next daemon
// either recovered what the dead one began (Daemon.Open answers the live
// Mount) or never saw it (it opens afresh).
func volOpen(ctx context.Context, c *vold.Client, spec vold.MountSpec) (vold.MountInfo, error) {
	was := volDaemonPid.Load()
	mi, err := c.Open(ctx, spec)
	if err == nil || !volDaemonDiedUnder(err) || ctx.Err() != nil {
		return mi, err
	}
	next := volAwaitNextDaemon(ctx, was, volOpenRestartWait)
	if next == nil {
		return mi, err
	}
	log.Printf("[host-agent] %s: open %s/g%d: %v; the volume daemon was replaced under it, opening on the next one", spec.SandboxID, spec.MountID, spec.Generation, err)
	return next.Open(ctx, spec)
}

// volAwaitNextDaemon waits, for at most wait, for the supervisor to serve a
// daemon other than pid was; nil when none came.
func volAwaitNextDaemon(ctx context.Context, was int64, wait time.Duration) *vold.Client {
	deadline := time.Now().Add(wait)
	for {
		if pid := volDaemonPid.Load(); pid > 0 && pid != was {
			if c := volClient(); c != nil {
				return c
			}
		}
		if time.Now().After(deadline) {
			return nil
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// volPrepareBoot opens every mount's device ahead of a cold boot, so startVM
// can put them on the CH command line. A required mount that cannot be
// opened fails the boot; an optional one is left out and reported failed.
func volPrepareBoot(ctx context.Context, sandboxID string, mounts []vold.VolMount) error {
	return volPrepareBootMode(ctx, sandboxID, mounts, false)
}

// volPrepareBootDegrading is volPrepareBoot for a boot a volume must never
// fail: a disk-only resume, which is also where a memory resume that cannot
// reopen its volumes lands. A mount whose device cannot be opened (the daemon
// is down, or the open failed) is left out, required or not, and the sandbox
// starts without it (volLeaveOutBeforeBoot). Those it must never run without
// still fail the boot (volMayLeaveOut).
func volPrepareBootDegrading(ctx context.Context, sandboxID string, mounts []vold.VolMount) error {
	return volPrepareBootMode(ctx, sandboxID, mounts, true)
}

// volMayLeaveOut: a boot may go on without m. An optional mount, always; in a
// degrading boot a required one too, but never the root disk the guest boots
// from, the box's exclusive mount (its one writer: an app would write into
// the empty directory, hidden once the volume comes back), or an unflushed
// reopen (writes that exist only on this host).
func volMayLeaveOut(m vold.VolMount, degrade bool) bool {
	return volOptional(m) || (degrade && !m.Root && !m.Exclusive && !m.Reopen)
}

// volPrepareBootMax bounds a boot's volume opens when the command that boots
// carries no deadline (an older control plane, or a call outside a command):
// sandbox.create, restore, restore_from_backup and resize_boot run under the
// agent's own context, and one daemon call that never answered held the
// sandbox's start, and the locks it holds, for good. Past it a mount that has
// not opened is a failed open: required, it fails the boot; optional, it is
// left out.
var volPrepareBootMax = 2 * time.Minute

// A boot's opens are otherwise bounded by the command that boots: a root
// disk's open loads its image and indexes from the object store, which under
// throttling (each request patient for up to ~18 s) runs past two minutes, and
// a boot failed for it was a start refused for a wait that would have ended.
// The open of an unflushed generation (Reopen) first waits out the commit in
// flight on it (quiesce), which for a large volume runs longer still. Every
// open must still end inside the command's life on the control plane: a
// reaped command's VM must not boot late, after the control plane has failed
// it and moved on. So they end volReopenBootMargin before the command's
// reaper deadline (volCmdDeadline): 13 minutes of a 900 s sandbox.restore, 38
// of a 2400 s sandbox.create. A cold start bounds its own opens at 2 minutes
// (pause.go).
const volReopenBootMargin = 2 * time.Minute

// volReopenBootMax bounds a reopen when the command carries no deadline: the
// shortest op that boots under the agent's context, sandbox.restore (900 s),
// less the margin.
var volReopenBootMax = 13 * time.Minute

// volBootOpenMin is the least time a boot's open is given when its command's
// budget is already spent (a create that waited out everything before it): the
// open is tried once instead of failed before it is sent.
var volBootOpenMin = 30 * time.Second

type volCmdDeadlineKey struct{}

// withVolCmdDeadline records c's reaper deadline in ctx for a boot's opens
// (volBootOpenDeadline), measured from receipt as offloadUploadDeadline is.
// It is a value, not a deadline on ctx: nothing else the command does is cut.
func withVolCmdDeadline(ctx context.Context, c hostCommand) context.Context {
	if c.VisibilityTimeoutS == nil || *c.VisibilityTimeoutS <= 0 || c.receivedAt.IsZero() {
		return ctx
	}
	return context.WithValue(ctx, volCmdDeadlineKey{}, c.receivedAt.Add(time.Duration(*c.VisibilityTimeoutS)*time.Second))
}

// volBootOpenDeadline: when a boot's open gives up. With a command deadline,
// volReopenBootMargin before it, and never less than volBootOpenMin from now;
// without one, volReopenBootMax for a reopen and volPrepareBootMax for any
// other open.
func volBootOpenDeadline(ctx context.Context, now time.Time, reopen bool) time.Time {
	if dl, ok := ctx.Value(volCmdDeadlineKey{}).(time.Time); ok {
		return volLater(dl.Add(-volReopenBootMargin), now.Add(volBootOpenMin))
	}
	if reopen {
		return now.Add(volReopenBootMax)
	}
	return now.Add(volPrepareBootMax)
}

func volLater(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// volLateOpenWatch is how long a fresh open a boot gave up on is watched for
// the daemon to publish it, and volLateOpenPoll how often.
var (
	volLateOpenWatch = 15 * time.Minute
	volLateOpenPoll  = 5 * time.Second
)

// volLateWatch is a sandbox's watch over the opens its last boot gave up on.
type volLateWatch struct {
	superseded bool
	// closing is set while a late mount is being closed: a boot that
	// starts meanwhile waits for it, so it never attaches a closing device.
	closing chan struct{}
}

// volLateOpens: the watch of each sandbox, under volBootMu.
var volLateOpens = map[string]*volLateWatch{}

// volWatchLateOpens closes the mounts in ms if the daemon publishes them
// after the boot gave up on their open. The daemon publishes a fresh open
// whose caller left (a retry reattaches to it, and an abandoned one could
// leave a device id the kernel hands the next device); with no retry, it was
// a live device and commit loop that no VM attaches until the sandbox's stop,
// and none at all when the stop ran before the open ended. A later boot of
// the sandbox ends the watch (volSupersedeLateOpens): that boot may attach
// it.
func volWatchLateOpens(sandboxID string, ms []vold.VolMount) {
	if len(ms) == 0 {
		return
	}
	w := &volLateWatch{}
	volBootMu.Lock()
	if old := volLateOpens[sandboxID]; old != nil {
		old.superseded = true
	}
	volLateOpens[sandboxID] = w
	volBootMu.Unlock()
	end, poll := time.Now().Add(volLateOpenWatch), volLateOpenPoll
	go func() {
		defer func() {
			volBootMu.Lock()
			if volLateOpens[sandboxID] == w {
				delete(volLateOpens, sandboxID)
			}
			volBootMu.Unlock()
		}()
		left := ms
		for len(left) > 0 && time.Now().Before(end) {
			time.Sleep(poll)
			c := volClient()
			if c == nil {
				continue
			}
			lctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			list, err := c.Mounts(lctx, sandboxID)
			cancel()
			if err != nil {
				continue
			}
			var still []vold.VolMount
			for _, m := range left {
				open := false
				for _, mi := range list {
					if mi.MountID == m.MountID && mi.Generation == m.Generation && !mi.Closed {
						open = true
					}
				}
				if !open {
					still = append(still, m)
					continue
				}
				volBootMu.Lock()
				if w.superseded {
					volBootMu.Unlock()
					return
				}
				done := make(chan struct{})
				w.closing = done
				volBootMu.Unlock()
				cctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				_, err := c.Close(cctx, m.MountID, m.Generation, true, false)
				cancel()
				log.Printf("[host-agent] %s: volume mount %s/g%d opened after its boot gave up on it; closed it (%v)", sandboxID, m.MountID, m.Generation, err)
				volBootMu.Lock()
				w.closing = nil
				volBootMu.Unlock()
				close(done)
			}
			left = still
		}
	}()
}

// volSupersedeLateOpens ends the sandbox's late-open watch for a boot that
// starts, waiting (under ctx) for a close it has under way.
func volSupersedeLateOpens(ctx context.Context, sandboxID string) {
	volBootMu.Lock()
	w := volLateOpens[sandboxID]
	var closing chan struct{}
	if w != nil {
		w.superseded = true
		closing = w.closing
		delete(volLateOpens, sandboxID)
	}
	volBootMu.Unlock()
	if closing != nil {
		select {
		case <-closing:
		case <-ctx.Done():
		}
	}
}

func volPrepareBootMode(ctx context.Context, sandboxID string, mounts []vold.VolMount, degrade bool) error {
	now := time.Now()
	rctx, rcancel := context.WithDeadline(ctx, volBootOpenDeadline(ctx, now, true))
	defer rcancel()
	ctx, cancel := context.WithDeadline(ctx, volBootOpenDeadline(ctx, now, false))
	defer cancel()
	// A late open of an earlier boot of this sandbox is no longer closed
	// under this one, which may attach it (volWatchLateOpens).
	volSupersedeLateOpens(ctx, sandboxID)
	mayLeaveOut := func(m vold.VolMount) bool { return volMayLeaveOut(m, degrade) }
	// A new VM: no node share session of the old one can be resumed.
	volShareColdBoot(sandboxID)
	volBootMu.Lock()
	delete(volBootDropped, sandboxID)
	volBootMu.Unlock()
	if len(mounts) == 0 {
		return nil
	}
	c := volClientWait(ctx, sandboxID, volWaitStart)
	if c == nil {
		for _, m := range mounts {
			if !mayLeaveOut(m) {
				return errVolUnavailable
			}
		}
		for _, m := range mounts {
			volLeaveOutBeforeBoot(sandboxID, m, volOptionalNoDaemon, errVolUnavailable)
		}
		return nil
	}
	volNoteSandbox(sandboxID)
	steps := newVolSteps()
	defer func() { log.Printf("[perf] %s volPrepareBoot mounts=%d%s", sandboxID, len(mounts), steps) }()
	// The mounts are opened at once. Each open is the daemon's own work on its
	// own generation (state files with their fsyncs, a ublk device), and the
	// daemon gates opens per generation, so nothing orders one mount's open
	// before another's. One after another, a root disk and two volumes paid
	// three opens before the VM could start.
	opened := make([]volBootDisk, len(mounts))
	errs := make([]error, len(mounts))
	late := make([]bool, len(mounts))
	var wg sync.WaitGroup
	for i, m := range mounts {
		wg.Add(1)
		go func() {
			defer wg.Done()
			octx := ctx
			if m.Reopen {
				octx = rctx
			}
			mi, err := volOpen(octx, c, volSpec(sandboxID, m))
			if err != nil {
				errs[i] = err
				// The daemon publishes a fresh open its caller gave up on
				// (its retry reattaches): watched, so one nothing attaches
				// is closed.
				late[i] = !m.Reopen && octx.Err() != nil
				return
			}
			reopened := m.Reopen
			if m.Reopen && m.Fallback != nil && mi.Generation == m.Fallback.Generation {
				// The unflushed generation was gone: the daemon opened the next
				// one at head, and that is what the mount report must name.
				m = *m.Fallback
			}
			opened[i] = volBootDisk{Mount: m, Device: mi.Device, Reopened: reopened}
		}()
	}
	wg.Wait()
	steps.mark("open")
	var lateOpens []vold.VolMount
	for i, l := range late {
		if l {
			lateOpens = append(lateOpens, mounts[i])
		}
	}
	volWatchLateOpens(sandboxID, lateOpens)
	// A required mount that did not open fails the boot: every device that
	// did open goes again, the boot never uses them. An optional one is left
	// out and reported failed; the boot goes on with the rest.
	for i, err := range errs {
		if err == nil || mayLeaveOut(mounts[i]) {
			continue
		}
		var open []volBootDisk
		for j, d := range opened {
			if errs[j] == nil {
				open = append(open, d)
			}
		}
		// A reopened generation still holding writes stays unflushed:
		// left as the start found it, the control plane parked it, and
		// the next start opened the next generation at head while this
		// one still committed (refused for an exclusive mount).
		volCloseBootDisks(sandboxID, open, fmt.Sprintf("the boot failed: open volume mount %s: %v", mounts[i].MountID, err))
		return fmt.Errorf("open volume mount %s: %w", mounts[i].MountID, err)
	}
	disks := make([]volBootDisk, 0, len(mounts))
	for i, err := range errs {
		if err != nil {
			volLeaveOutBeforeBoot(sandboxID, mounts[i], volFailCode(err, volOptionalOpenFailed), err)
			continue
		}
		disks = append(disks, opened[i])
	}
	volBootMu.Lock()
	volBootDisks[sandboxID] = disks
	volBootMu.Unlock()
	volEnsureHelperListener(sandboxID)
	return nil
}

// volDiskSpec is the CH --disk / add-disk spec of a volume device. direct=on:
// otherwise the host caches every block three times (guest page cache, the
// ublk bdev cache, the daemon's overlay) and hides IO from the daemon.
func volDiskSpec(d vold.Device, queues int) string {
	ro := "off"
	if queues < 1 {
		queues = 1
	}
	if d.ReadOnly {
		ro = "on"
	}
	return fmt.Sprintf("path=%s,readonly=%s,image_type=raw,direct=on,num_queues=%d,queue_size=256,id=%s,serial=%s",
		d.NodePath, ro, queues, d.CHID, d.Serial)
}

// volDiskSpecs are the volume disks startVM appends after the rootfs. The
// nodes are re-created if a failed boot attempt's teardown removed the jail.
func volDiskSpecs(sandboxID string, queues int) []string {
	volBootMu.Lock()
	disks := volBootDisks[sandboxID]
	volBootMu.Unlock()
	if len(disks) > 0 {
		volEnsureHelperListener(sandboxID)
	}
	out := make([]string, 0, len(disks))
	for _, d := range disks {
		if d.Mount.Root {
			continue // the root disk is vda (startVM)
		}
		if err := volEnsureNode(d.Device); err != nil {
			log.Printf("[host-agent] %s: volume node %s: %v", sandboxID, d.Device.NodePath, err)
		}
		out = append(out, volDiskSpec(d.Device, queues))
	}
	return out
}

// volEnsureNode creates the block node CH opens, at its stable path.
func volEnsureNode(d vold.Device) error {
	// CH (PT_CH_UID user) opens this block node with direct=on, so it must own
	// both the node and the jail/vol dir it sits in (0700, so the user has to own
	// it to traverse). The node is often pre-made by the vold daemon as root, and
	// a hotplug add-disk runs with no launch (so no jail chown) — so re-assert
	// ownership on EVERY path here, including the already-present one. A hotplug
	// serves a CH that is already running, so the owner is that CH's own uid
	// (chOwnerForRunningCH); before a launch it is the configured user.
	defer func() {
		apiSock := filepath.Join(filepath.Dir(filepath.Dir(d.NodePath)), "api.sock")
		chownForRunningCH(apiSock, filepath.Dir(d.NodePath))
		chownForRunningCH(apiSock, d.NodePath)
	}()
	want := unix.Mkdev(d.Major, d.Minor)
	var st unix.Stat_t
	if err := unix.Stat(d.NodePath, &st); err == nil {
		if st.Mode&unix.S_IFMT == unix.S_IFBLK && uint64(st.Rdev) == want {
			return nil
		}
		_ = os.Remove(d.NodePath)
	}
	if err := os.MkdirAll(filepath.Dir(d.NodePath), 0o700); err != nil {
		return err
	}
	return unix.Mknod(d.NodePath, unix.S_IFBLK|0o600, int(want))
}

// volTemplateLacksSupport is the code of a mount refused because the guest's
// agent (baked into its template) has no volume verbs.
const volTemplateLacksSupport = "template_lacks_volume_support"

// volTemplateLacksShare is the code of a share attach refused because the
// guest's agent predates shared volumes (no vol_share_mount). The control
// plane refuses the next attach up front (vol/sharedfs.ts GUEST_LACKS_SHARE).
const volTemplateLacksShare = "template_lacks_shared_volume_support"

// volGuestSupport reports whether the guest can mount volumes: its agent
// answers with the vol1 capability. An agent that cannot answer the caps
// probe at all is no evidence either way (err != nil); the mount is tried.
func volGuestSupport(ctx context.Context, sandboxID string) (bool, []string, error) {
	return guestHasCap(ctx, sandboxID, vold.GuestCap)
}

// guestHasCap reports whether the guest's agent answers with cap, and the
// caps it answered with.
func guestHasCap(ctx context.Context, sandboxID, cap string) (bool, []string, error) {
	caps, err := (volGuest{}).nativeCaps(ctx, sandboxID)
	if err != nil {
		return false, nil, err
	}
	return slices.Contains(caps, cap), caps, nil
}

func volUnsupportedErr() *vold.CodedError {
	return &vold.CodedError{Code: volTemplateLacksSupport,
		Msg: "this sandbox's template was built before volumes were available; build a new template from any image (for example 'pt template build my-template --image ubuntu:24.04 --wait') and create the sandbox from it; see the Templates docs"}
}

// volBootOps are the ops that boot a guest; their result carries the guest's
// caps (templates.guest_caps on the CP) whenever the probe got an answer.
var volBootOps = map[string]bool{
	"sandbox.create":              true,
	"sandbox.start":               true,
	"sandbox.restore_from_backup": true,
	"sandbox.resize_boot":         true,
}

// volBootCapsAfterComplete asks a guest a boot op left running for its caps
// AFTER the op's completion has gone out, not before it. The completion used to
// wait for this RPC on every create and start: prod 2026-11-05 node-5, guest
// ready to the CP's finished_at p50 53 ms (p90 85) for creates and 24 ms (p90
// 91) for starts, against 1-2 ms for stops, which ask nothing.
//
// The CP takes a boot's caps as evidence about the template from a create only
// (capsEvidenceTemplate), so a create's caps are posted to it once known
// (POST /internal/hosts/:id/sandboxes/:sbxId/guest-caps). A start's caps only
// drive the old-agent upgrade below. sandbox.resize_boot reports before its
// guest is up: its mount reports carry the caps instead. A probe that gets no
// answer reports nothing (no evidence either way), as before. A CP without the
// route answers 404: the caps stay unknown, exactly as when the probe failed.
func volBootCapsAfterComplete(op, commandID string, stateUpdate map[string]any) {
	if !volBootOps[op] || op == "sandbox.resize_boot" || stateUpdate == nil || stateUpdate["state"] != "running" {
		return
	}
	id, _ := stateUpdate["sandboxId"].(string)
	if id == "" {
		return
	}
	caps, err := volBootCapsFn(id)
	if err != nil {
		log.Printf("[host-agent] %s: guest caps after %s: %v", id, op, err)
		return
	}
	if op != "sandbox.create" {
		return
	}
	if caps == nil {
		caps = []string{}
	}
	if err := volPostGuestCapsFn(id, commandID, caps); err != nil {
		log.Printf("[host-agent] %s: guest caps of %s not reported: %v", id, commandID, err)
	}
}

// volBootCapsFn asks the guest for its caps and, when it lacks volume verbs,
// brings it onto the host's agent. A guest restored from memory (a resume, or a
// create from a captured template) runs whatever agent it had; upgrading it
// here means what the CP records is what a mount on this host would find.
var volBootCapsFn = func(sandboxID string) ([]string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	caps, err := (volGuest{}).nativeCaps(ctx, sandboxID)
	cancel()
	if err != nil {
		return nil, err
	}
	if (platformAgentEnabled() || legacyVolEnabled()) && !slices.Contains(caps, vold.GuestCap) {
		uctx, ucancel := context.WithTimeout(context.Background(), 40*time.Second)
		if _, upgraded, uerr := ensureGuestAgentAfterBoot(uctx, sandboxID); uerr == nil {
			caps = upgraded
		}
		ucancel()
	}
	return caps, nil
}

// volPostGuestCapsFn reports a create's guest caps to the CP.
var volPostGuestCapsFn = func(sandboxID, commandID string, caps []string) error {
	return postJSON(fmt.Sprintf("/internal/hosts/%s/sandboxes/%s/guest-caps", hostID, sandboxID),
		map[string]any{"commandId": commandID, "guestCaps": caps}, nil)
}

// volBootRefused is volAfterBoot's answer when the boot must not go on with
// its volumes: the guest's agent has no volume verbs, or a mount could not be
// made in the guest. The boot's disks are still attached, so the caller that
// fails the boot stops the VM first and then closes them.
type volBootRefused struct {
	*vold.CodedError
	sandboxID string
	disks     []volBootDisk
	// mountFailed: a guest mount failed (rather than the template lacking
	// support). Every boot fails on it, a start as well as a create.
	mountFailed bool
	// reports say how its mounts end. They give the volumes to the next
	// sandbox, so closeDisks sends them, with the VM down.
	reports []volCarriedReport
}

// closeDisks drops the refused boot's devices and reports its mounts, with the
// VM down. kill is how its end came out: after one that failed the disks stay
// with the VM, and the control plane has been told so (volKeepWithVM).
func (r *volBootRefused) closeDisks(kill error) {
	if kill != nil {
		return
	}
	unflushed := volCloseBootDisks(r.sandboxID, r.disks, "not mounted: "+r.Msg)
	volReportAll(r.sandboxID, slices.DeleteFunc(r.reports, func(rep volCarriedReport) bool { return unflushed[rep.MountID] }))
}

// createFailed is closeDisks for a create, and what the create answers. The result ends
// its mounts for the control plane: none is given while they stay with a VM that has not
// ended.
func (r *volBootRefused) createFailed(kill error) (result any, why string) {
	r.closeDisks(kill)
	if kill != nil {
		return nil, r.Error() + "; its VM has not ended yet: " + kill.Error()
	}
	res := map[string]any{"code": r.Code, "guestCaps": r.GuestCaps}
	if r.mountFailed {
		res["volumeMountFailed"] = true
	}
	return res, r.Error()
}

// volMountFailed is the code of a boot that failed because a volume could not
// be mounted in the guest for a reason other than the mount path.
const volMountFailed = "volume_mount_failed"

// volMountRetryDelays space the extra attempts at a guest mount that failed:
// a disk the guest has not finished probing or an agent that answers late
// mounts on a later try. Two retries bound the wait at a few seconds.
var volMountRetryDelays = []time.Duration{time.Second, 3 * time.Second}

// volMountRetryable: a refused mount path (coded) or a malformed request
// fails the same way every time.
func volMountRetryable(err error) bool {
	var ce *vold.CodedError
	if errors.As(err, &ce) {
		return false
	}
	return !strings.Contains(err.Error(), "unknown op") && !strings.Contains(err.Error(), "bad_request")
}

// volGuestMount mounts a volume in the guest, retrying a failure that may
// pass.
func volGuestMount(ctx context.Context, sandboxID string, req vold.GuestMountReq) (string, error) {
	for i := 0; ; i++ {
		dev, err := volGuestMountFn(ctx, sandboxID, req)
		if err == nil || i >= len(volMountRetryDelays) || !volMountRetryable(err) {
			return dev, err
		}
		log.Printf("[host-agent] %s: guest mount at %s (attempt %d): %v; retrying", sandboxID, req.MountPath, i+1, err)
		select {
		case <-ctx.Done():
			return "", err
		case <-time.After(volMountRetryDelays[i]):
		}
	}
}

// volGuestMountFn and volReportFn are the guest and CP calls of a boot's
// mounts (replaced in tests).
var (
	volGuestMountFn = func(ctx context.Context, sandboxID string, req vold.GuestMountReq) (string, error) {
		return volGuest{}.Mount(ctx, sandboxID, req)
	}
	volReportFn = func(ctx context.Context, mountID string, r vold.MountReport) error {
		return volCP{}.ReportMount(ctx, mountID, r)
	}
	volGuestSupportFn = volEnsureGuestSupport
	// volDropBootDiskFn takes an optional mount's disk out of the running VM
	// and closes its device; volDropShareFn ends an optional node share.
	volDropBootDiskFn = volDropBootDisk
	volDropShareFn    = volDropShare
)

// volDropBootDisk takes a disk the guest could not mount out of the running
// VM and closes its device, discarding nothing the guest wrote (it never
// mounted it). The pull after the boot leaves it out (volBootDropped).
func volDropBootDisk(sandboxID string, d volBootDisk) {
	volNoteDropped(sandboxID, d.Mount.MountID)
	apiSock, _ := volChAPISock(sandboxID)
	volDropOpening(sandboxID, apiSock, d.Mount.MountID, d.Mount.Generation)
}

// volDropOpening ends an opening that its guest does not use: of an attach or a pull that
// failed, of an optional mount left out of a boot, of what a pull has replaced. Its disk
// leaves the VM, and its device closes with nothing of it kept. A daemon that does not
// answer is asked again: the next pull would be given an opening that is left behind, with
// the head of this one.
func volDropOpening(sandboxID, apiSock, mountID string, gen int) {
	if err := volTakeDiskOut(sandboxID, apiSock, mountID, gen); err != nil {
		log.Printf("[host-agent] %s: volume mount %s g%d: %v", sandboxID, mountID, gen, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	for ctx.Err() == nil {
		if c := volClient(); c != nil {
			cr, err := c.CloseFull(ctx, mountID, gen, true, false, false)
			if _, end := volCloseEndOf(ctx, c, sandboxID, mountID, gen, cr, err); end != volCloseOpen {
				return
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
		}
	}
	log.Printf("[host-agent] %s: volume mount %s g%d may still be open: the volume daemon does not answer", sandboxID, mountID, gen)
}

// volDropShare ends a node share the guest could not mount: out of the
// registry (a resume would mount it again and report it mounted) and its
// daemon session closed.
func volDropShare(sandboxID string, a volShareAtt) {
	volShareDeregister(sandboxID, a.AttachmentID)
	volShareEnd(vold.ShareCloseReq{Attachment: a.AttachmentID})
}

// volBootFailState is what a boot's mounts are reported as when the boot
// fails on one of them: a create never runs, so its mounts end (failed); a
// start of an existing sandbox leaves them for its next start (unmounted,
// which parks them). volBootGoesOn is a boot that already reported running:
// each mount is reported as it is.
const (
	volBootFailCreate = "failed"
	volBootFailStart  = "unmounted"
	volBootGoesOn     = ""
)

// volAfterBoot mounts every prepared disk in the guest and reports it. A
// sandbox must never run with an empty directory where a volume should be:
// its writes would land on its root disk and never reach the volume. So a
// required mount that fails (after retries) refuses the boot, and every mount
// of the boot is reported failState; the caller stops the VM and fails the
// create or start. An optional mount (volOptional) that fails does not: its
// disk comes out of the VM and closes, the guest leaves nothing at its path
// (invm-agent volMkdirMountPoint), and it is reported failed for the control
// plane to hold and attach later. A guest whose agent has no volume verbs (a template built before
// volumes) is reported failed with template_lacks_volume_support and refused
// too: sandbox.create fails on it, while a later boot of an existing sandbox
// keeps running (the CP refuses new attaches for that template up front).
func volAfterBoot(ctx context.Context, sandboxID, failState string) *volBootRefused {
	volBootMu.Lock()
	disks := volBootDisks[sandboxID]
	delete(volBootDisks, sandboxID)
	volBootMu.Unlock()
	shares := volSharesOf(sandboxID)
	steps := newVolSteps()
	defer func() {
		if len(disks) > 0 || len(shares) > 0 {
			log.Printf("[perf] %s volAfterBoot mounts=%d shares=%d%s", sandboxID, len(disks), len(shares), steps)
		}
	}()
	if len(disks) == 0 && len(shares) == 0 {
		return nil
	}
	// The root disk's report went out while the guest booted. Every report
	// below is sent after it has landed, so the boot's outcome is the last
	// word on the row; the probe and the mounts do not wait for it.
	rootReported := sync.OnceValue(func() bool { return volAwaitBootReports(sandboxID) })
	supported, caps, cerr := volGuestSupportFn(ctx, sandboxID, false)
	steps.mark("caps")
	allOptional := true
	for _, d := range disks {
		allOptional = allOptional && volOptional(d.Mount)
	}
	for _, a := range shares {
		allOptional = allOptional && a.Optional
	}
	if cerr == nil && !supported && allOptional {
		// Only optional mounts, and a guest with no volume verbs: the box
		// runs without them, each reported failed with why.
		rootReported()
		for _, d := range disks {
			log.Printf("[host-agent] %s: guest agent has no %s capability; optional volume %s at %s is left out", sandboxID, vold.GuestCap, d.Mount.MountID, d.Mount.MountPath)
			volDropBootDiskFn(sandboxID, d)
			volReport(sandboxID, d.Mount.MountID, vold.MountReport{State: "failed", Code: volTemplateLacksSupport, Generation: d.Mount.Generation,
				GuestCaps: caps, Error: volUnsupportedErr().Msg})
		}
		for _, a := range shares {
			volDropShareFn(sandboxID, a)
			volReport(sandboxID, a.AttachmentID, vold.MountReport{State: "failed", Code: volTemplateLacksSupport, GuestCaps: caps, Error: volUnsupportedErr().Msg})
		}
		return nil
	}
	if cerr == nil && !supported {
		rootReported()
		ce := volUnsupportedErr()
		ce.GuestCaps = caps
		if ce.GuestCaps == nil {
			ce.GuestCaps = []string{}
		}
		var reports []volCarriedReport
		for _, d := range disks {
			log.Printf("[host-agent] %s: guest agent has no %s capability; volume %s at %s is not mounted", sandboxID, vold.GuestCap, d.Mount.MountID, d.Mount.MountPath)
			reports = append(reports, volCarriedReport{MountID: d.Mount.MountID, MountReport: vold.MountReport{State: "failed", Code: volTemplateLacksSupport,
				Generation: d.Mount.Generation, GuestCaps: caps, Error: volUnsupportedErr().Msg}})
		}
		for _, a := range shares {
			reports = append(reports, volCarriedReport{MountID: a.AttachmentID, MountReport: vold.MountReport{State: "failed", Code: volTemplateLacksSupport,
				GuestCaps: caps, Error: volUnsupportedErr().Msg}})
		}
		refused := &volBootRefused{CodedError: ce, sandboxID: sandboxID, disks: disks}
		if failState == volBootFailCreate {
			refused.reports = reports
		} else {
			volReportAll(sandboxID, reports) // the sandbox runs on without them
		}
		return refused
	}
	// The guest mounts go out together. Each is its own disk at its own path
	// (the CP refuses volume mounts that nest), the agent serves every request
	// on its own connection, and a mount's time is mostly its first reads of
	// the filesystem, which come through the daemon from cache or S3. One
	// after another, a sandbox with two volumes waited for both in turn. A
	// guest served through exec (an agent without the verbs, or one the probe
	// could not reach) keeps them one at a time: each call there may stage
	// the host's agent at the same path in the guest.
	together := cerr == nil && !slices.Contains(caps, volExecCap)
	errs := make([]error, len(disks))
	var mounts sync.WaitGroup
	guestMounts := 0
	for i, d := range disks {
		if d.Mount.Root {
			continue // the kernel mounted the root disk as /
		}
		guestMounts++
		mount := func() {
			_, errs[i] = volGuestMount(ctx, sandboxID, volGuestMountReq(d.Mount.MountPath, d.Mount.ReadOnly, d.Mount.View, d.Device))
		}
		if !together {
			mount()
			continue
		}
		mounts.Add(1)
		go func() {
			defer mounts.Done()
			mount()
		}()
	}
	mounts.Wait()
	if guestMounts > 0 {
		steps.mark("guestMount")
	}
	var refused *volBootRefused
	for i, d := range disks {
		if d.Mount.Root {
			continue
		}
		err := errs[i]
		if err == nil {
			if d.Mount.ReadOnly && d.Mount.View {
				go volViewEnsureWALAfterMount(sandboxID, d.Mount.MountID)
			}
			continue
		}
		log.Printf("[host-agent] %s: guest mount of %s at %s: %v", sandboxID, d.Mount.MountID, d.Mount.MountPath, err)
		if volOptional(d.Mount) {
			continue // left out below, unless a required mount fails the boot
		}
		if refused == nil && failState != volBootGoesOn {
			code := volMountFailed
			var ce *vold.CodedError
			if errors.As(err, &ce) && ce.Code != "" {
				code = ce.Code
			}
			refused = &volBootRefused{sandboxID: sandboxID, CodedError: &vold.CodedError{Code: code, GuestCaps: caps,
				Msg: fmt.Sprintf("the volume for %s could not be mounted in the sandbox: %v", d.Mount.MountPath, err)},
				disks: disks, mountFailed: true}
		}
	}
	// Node shares: no device; the guest mounts its shared volume over nodefs.
	shareErrs := make([]error, len(shares))
	for i, a := range shares {
		shareErrs[i] = volShareGuestMount(ctx, sandboxID, a, false)
		steps.mark("shareMount")
		if shareErrs[i] != nil && a.Optional {
			log.Printf("[host-agent] %s: optional node share %s at %s: %v", sandboxID, a.AttachmentID, a.MountPath, shareErrs[i])
			continue
		}
		if shareErrs[i] != nil && refused == nil && failState != volBootGoesOn {
			code := volMountFailed
			var ce *vold.CodedError
			if errors.As(shareErrs[i], &ce) && ce.Code != "" {
				code = ce.Code
			}
			refused = &volBootRefused{sandboxID: sandboxID, CodedError: &vold.CodedError{Code: code, GuestCaps: caps,
				Msg: fmt.Sprintf("the node share for %s could not be mounted in the sandbox: %v", a.MountPath, shareErrs[i])},
				disks: disks, mountFailed: true}
		}
	}
	// The optional mounts that failed, when the boot goes on: out of the VM
	// and closed, before any report, so a retry from the control plane finds
	// neither a device nor a share left behind.
	if refused == nil {
		for i, d := range disks {
			if errs[i] != nil && volOptional(d.Mount) {
				volDropBootDiskFn(sandboxID, d)
			}
		}
		for i, a := range shares {
			if shareErrs[i] != nil && a.Optional {
				volDropShareFn(sandboxID, a)
			}
		}
	}
	early := rootReported()
	var reports []volCarriedReport
	for i, d := range disks {
		if d.Mount.Root && early && refused == nil {
			continue // reported mounted while the guest booted (volReportRootWhileBooting)
		}
		r := volMountedReport(d)
		switch {
		case refused != nil:
			r = vold.MountReport{State: failState, Generation: d.Mount.Generation, Error: "not mounted: " + refused.Msg}
			if errs[i] != nil {
				r.Code = refused.Code
				r.Error = "guest mount failed: " + errs[i].Error()
			}
		case errs[i] != nil && volOptional(d.Mount):
			r = vold.MountReport{State: "failed", Code: volFailCode(errs[i], volOptionalGuestFailed), Generation: d.Mount.Generation,
				Error: "guest mount failed: " + errs[i].Error()}
		case errs[i] != nil:
			r = vold.MountReport{State: "unmounted", Generation: d.Mount.Generation, Error: "guest mount failed: " + errs[i].Error()}
		}
		if cerr == nil {
			// Every report of a boot carries the caps the probe saw, so the
			// CP learns them even from a boot op that answers before the
			// guest is up (sandbox.resize_boot).
			r.GuestCaps = caps
		}
		// A disk's mounted report rides the boot's completion when the control
		// plane asked for that (vol_carry.go); anything else goes now.
		if refused != nil || !volCarried(sandboxID, d.Mount.MountID, r) {
			reports = append(reports, volCarriedReport{MountID: d.Mount.MountID, MountReport: r})
		}
	}
	for i, a := range shares {
		r := vold.MountReport{State: "mounted"}
		switch {
		case refused != nil:
			r = vold.MountReport{State: failState, Error: "not mounted: " + refused.Msg}
			if shareErrs[i] != nil {
				r.Code = refused.Code
				r.Error = "guest share mount failed: " + shareErrs[i].Error()
			}
		case shareErrs[i] != nil && a.Optional:
			r = vold.MountReport{State: "failed", Code: volFailCode(shareErrs[i], volOptionalGuestFailed), Error: "guest share mount failed: " + shareErrs[i].Error()}
		case shareErrs[i] != nil:
			r = vold.MountReport{State: "unmounted", Error: "guest share mount failed: " + shareErrs[i].Error()}
		}
		if cerr == nil {
			r.GuestCaps = caps
		}
		reports = append(reports, volCarriedReport{MountID: a.AttachmentID, MountReport: r})
	}
	if refused != nil {
		refused.reports = reports
		return refused
	}
	volReportAll(sandboxID, reports)
	steps.mark("report")
	return nil
}

// volReportAll sends reports side by side, and returns once every one has
// landed. Every report is its own mount's state, so nothing orders them: a create
// with two mounts spent ~50 ms per report in sequence before it could finish.
func volReportAll(sandboxID string, reports []volCarriedReport) {
	var wg sync.WaitGroup
	for _, r := range reports {
		wg.Add(1)
		go func() {
			defer wg.Done()
			volReport(sandboxID, r.MountID, r.MountReport)
		}()
	}
	wg.Wait()
}

// volMountedReport is the report of a boot disk the guest has mounted.
func volMountedReport(d volBootDisk) vold.MountReport {
	return vold.MountReport{State: "mounted", Generation: d.Mount.Generation, MountedCommitID: d.Mount.Commit.CommitID,
		BaseCommitID: d.Mount.BaseCommitID, DeviceID: d.Device.CHID, Serial: d.Device.Serial}
}

// volBootReports are the reports a boot sent while its guest came up, by
// sandbox; each channel closes once they have landed.
var (
	volBootReportsMu sync.Mutex
	volBootReports   = map[string]chan struct{}{}
)

// volReportRootWhileBooting reports a boot's root disk mounted as soon as CH
// has it, while the guest boots. The guest's kernel mounts the root disk
// itself, so nothing after the launch changes what the report says, and it
// was a round trip to the control plane (and its two statements there) on
// every root-volume create and start, after the guest was up and before the
// boot could complete. Sent once per boot; volAfterBoot and volAbortBoot wait
// for it (volAwaitBootReports) before anything else is reported, so the boot's own outcome is
// always the last word on the row. A boot without a root volume sends nothing.
func volReportRootWhileBooting(sandboxID string) {
	volBootMu.Lock()
	var roots []volBootDisk
	for _, d := range volBootDisks[sandboxID] {
		if d.Mount.Root {
			roots = append(roots, d)
		}
	}
	volBootMu.Unlock()
	if len(roots) == 0 {
		return
	}
	volSendWhileBooting(sandboxID, func() {
		for _, d := range roots {
			volReport(sandboxID, d.Mount.MountID, volMountedReport(d))
		}
	})
}

// volSendWhileBooting runs send beside the boot of sandboxID, once per boot.
// volAwaitBootReports waits for it.
func volSendWhileBooting(sandboxID string, send func()) {
	volBootReportsMu.Lock()
	if _, sent := volBootReports[sandboxID]; sent {
		volBootReportsMu.Unlock()
		return
	}
	done := make(chan struct{})
	volBootReports[sandboxID] = done
	volBootReportsMu.Unlock()
	go func() {
		defer close(done)
		send()
	}()
}

// volAwaitBootReports waits for the reports volSendWhileBooting sent for this
// boot, and says whether there were any.
func volAwaitBootReports(sandboxID string) bool {
	volBootReportsMu.Lock()
	done, sent := volBootReports[sandboxID]
	delete(volBootReports, sandboxID)
	volBootReportsMu.Unlock()
	if sent {
		<-done
	}
	return sent
}

// volAbortBoot drops the devices of a boot that failed. A reopened unflushed
// generation keeps its writes (volCloseBootDisk) and, still holding some, is
// reported unflushed.
func volAbortBoot(sandboxID string) {
	volAbortBootFor(sandboxID, "the boot failed")
}

// volAbortBootFor is volAbortBoot, and reports which mounts it closed still
// holding writes, why going with their unflushed report.
func volAbortBootFor(sandboxID, why string) map[string]bool {
	// A root report sent while the guest booted lands first: the boot's
	// failure (its completion, or the reports below) is what the row ends on.
	volAwaitBootReports(sandboxID)
	volBootMu.Lock()
	disks := volBootDisks[sandboxID]
	delete(volBootDisks, sandboxID)
	volBootMu.Unlock()
	return volCloseBootDisks(sandboxID, disks, why)
}

// volAbortBootReport is volAbortBoot for a boot that goes on without the
// devices: each mount is reported unmounted, which parks it (the sandbox is
// alive), so the next start remounts it at head. One closed still holding
// writes is reported unflushed instead.
func volAbortBootReport(sandboxID, why string) {
	volBootMu.Lock()
	disks := volBootDisks[sandboxID]
	volBootMu.Unlock()
	unflushed := volAbortBootFor(sandboxID, why)
	for _, d := range disks {
		if unflushed[d.Mount.MountID] {
			continue
		}
		volReport(sandboxID, d.Mount.MountID, vold.MountReport{State: "unmounted", Generation: d.Mount.Generation, Error: why})
	}
}

// volReportRetryDelays space the attempts of a device-close report
// (unflushed, unmounted): nothing resends it, and lost, the row keeps what it
// said before. A refusal (4xx) is final; a CP that is down or failing (5xx,
// timeout, connection) is asked again, within volReportBudget. An unflushed
// one only while the daemon still holds the mount unflushed: once its drain
// lands the daemon reports the mount itself, and a late unflushed from here
// would undo that report.
var (
	volReportRetryDelays = []time.Duration{2 * time.Second, 5 * time.Second}
	volReportBudget      = 30 * time.Second
)

func volReport(sandboxID, mountID string, r vold.MountReport) {
	volReportWhile(sandboxID, mountID, r, func() bool {
		return r.State != "unflushed" || volMayStillBeUnflushed(sandboxID, mountID, r.Generation)
	})
}

// volReportWhile is volReport with the caller's own word on whether the report
// still holds when it is to be sent again.
func volReportWhile(sandboxID, mountID string, r vold.MountReport, holds func() bool) {
	if len(r.Error) > 1000 {
		r.Error = r.Error[:1000]
	}
	retry := r.State == "unflushed" || r.State == "unmounted"
	end := time.Now().Add(volReportBudget)
	for i := 0; ; i++ {
		wait := 15 * time.Second
		if left := time.Until(end); left < wait {
			wait = left
		}
		ctx, cancel := context.WithTimeout(context.Background(), wait)
		err := volReportFn(ctx, mountID, r)
		cancel()
		if err == nil {
			return
		}
		var se *httpStatusError
		if !retry || i >= len(volReportRetryDelays) || (errors.As(err, &se) && se.status < 500) ||
			time.Until(end) <= volReportRetryDelays[i] {
			log.Printf("[host-agent] %s: report mount %s %s: %v", sandboxID, mountID, r.State, err)
			return
		}
		time.Sleep(volReportRetryDelays[i])
		if !holds() {
			log.Printf("[host-agent] %s: report mount %s %s: %v; the daemon reports it now", sandboxID, mountID, r.State, err)
			return
		}
	}
}

// volMayStillBeUnflushed: the daemon has not said that this generation of the
// mount drained (it still lists it unflushed, or could not be asked).
func volMayStillBeUnflushed(sandboxID, mountID string, gen int) bool {
	c := volClient()
	if c == nil {
		return true
	}
	ctx, cancel := context.WithTimeout(context.Background(), volListTimeout())
	defer cancel()
	ms, err := c.Mounts(ctx, sandboxID)
	if err != nil {
		return true
	}
	for _, m := range ms {
		if m.MountID == mountID && m.Generation == gen {
			return m.Unflushed
		}
	}
	return false
}

func volParseMounts(raw json.RawMessage) []vold.VolMount {
	if len(raw) == 0 {
		return nil
	}
	var entries []json.RawMessage
	if err := json.Unmarshal(raw, &entries); err != nil {
		log.Printf("[host-agent] volMounts: %v", err)
		return nil
	}
	// Node attachments have no device (volParseShares takes them).
	var ms []vold.VolMount
	for _, e := range entries {
		if isVolShareEntry(e) {
			continue
		}
		var m vold.VolMount
		if err := json.Unmarshal(e, &m); err != nil {
			log.Printf("[host-agent] volMounts: %v", err)
			return nil
		}
		ms = append(ms, m)
	}
	return ms
}

// ---- host commands ----

type volCommandFunc func(ctx context.Context, payload json.RawMessage) (any, error)

// volCommandHandlers are the mount-side volume.* host commands. The
// volume.gateway.* ops are dispatched by volGatewayCommand (vol_gateway.go).
var volCommandHandlers = map[string]volCommandFunc{
	"volume.mount":    volCmdMount,
	"volume.unmount":  volCmdUnmount,
	"volume.commit":   volCmdCommit,
	"volume.status":   volCmdStatus,
	"volume.pull":     volCmdPull,
	"volume.sync":     volCmdSync,
	"volume.logapply": volCmdLogApply,
	"volume.flush_l2": volCmdFlushL2,

	"volume.share.attach": volCmdShareAttach,
	"volume.share.detach": volCmdShareDetach,

	"volume.prewarm": volCmdPrewarm,
	// A mount's bounded RPO changed live (no reopen): vold SetRpoTarget.
	"volume.rpo": volCmdRpo,
	// A live mount of a volume flipped to format 2 commits format 2 from
	// its next commit (no reopen): vold SetFormat.
	"volume.format": volCmdFormat,
	// ptxp-v2 P1: build the file index of a commit accepted without one.
	"volume.index": volCmdIndex,
	// An operator drops an unflushed or lost mount generation's unsaved
	// writes on this host (vol/discardMount.ts): vold Discard.
	"volume.discard": volCmdDiscard,
}

// volFlushL2Max bounds one volume.flush_l2 command.
const volFlushL2Max = 4096

// volCmdFlushL2 stores in S3 the blocks a host fast-acked (on its L1 and the
// L2) and died before storing: read back from the L2 verified, stored,
// reported flushed. Blocks the L2 no longer has come back as missing.
func volCmdFlushL2(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		OrgID      string            `json:"orgId"`
		VolumeID   string            `json:"volumeId"`
		FromHostID string            `json:"fromHostId"`
		L2Node     string            `json:"l2Node"`
		Blocks     []json.RawMessage `json:"blocks"` // {sha, commitId} or a bare sha
	}
	if err := json.Unmarshal(payload, &p); err != nil || p.OrgID == "" || len(p.Blocks) == 0 || len(p.Blocks) > volFlushL2Max {
		return nil, fmt.Errorf("volume.flush_l2: invalid payload")
	}
	shas := make([]string, 0, len(p.Blocks))
	for _, raw := range p.Blocks {
		var b struct {
			Sha string `json:"sha"`
		}
		if err := json.Unmarshal(raw, &b); err != nil {
			if err := json.Unmarshal(raw, &b.Sha); err != nil {
				return nil, fmt.Errorf("volume.flush_l2: invalid block %s", raw)
			}
		}
		shas = append(shas, b.Sha)
	}
	c := volClientWait(ctx, "", volWaitMount)
	if c == nil {
		return nil, errVolUnavailable
	}
	return c.FlushL2(ctx, p.OrgID, p.L2Node, shas)
}

// handleVolCommand runs a volume.* command. A coded failure puts its code in
// the result, which the control plane turns into the API error.
func handleVolCommand(ctx context.Context, c hostCommand) (result any, errMsg string, ok bool) {
	if res, msg, ok := volGatewayCommand(ctx, c); ok {
		return res, msg, true
	}
	h := volCommandHandlers[c.Op]
	if h == nil {
		return nil, "", false
	}
	res, err := h(context.WithValue(ctx, volCommandIDKey{}, c.ID), c.Payload)
	if err != nil {
		var ce *vold.CodedError
		if errors.As(err, &ce) {
			r := map[string]any{"code": ce.Code}
			if ce.Retryable {
				r["retryable"] = true
			}
			if ce.Holders != nil {
				r["holders"] = ce.Holders
			}
			if ce.GuestCaps != nil {
				r["guestCaps"] = ce.GuestCaps
			}
			if ce.Unmounted {
				r["unmounted"] = true
			}
			return r, err.Error(), true
		}
		// Only the ops that commit can fail to commit; any other op's failure
		// leaves the code unset and the control plane picks the op's own.
		if volCommittingOps[c.Op] {
			return map[string]any{"code": "commit_failed", "retryable": true}, err.Error(), true
		}
		return map[string]any{"retryable": true}, err.Error(), true
	}
	return res, "", true
}

// errGuestUnavailable codes a detach the guest did not answer before
// anything changed (volCmdUnmount): the control plane keeps the mount
// mounted (vol/hostApi.ts, a refused detach) and the caller retries.
const errGuestUnavailable = "guest_unavailable"

var volCommittingOps = map[string]bool{"volume.commit": true, "volume.pull": true, "volume.unmount": true, "volume.sync": true}

func volChAPISock(sandboxID string) (string, error) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	if !ok {
		return "", &vold.CodedError{Code: "sandbox_not_running", Msg: "sandbox is not running on this host"}
	}
	return v.apiSock, nil
}

// volHotplugQueues is the queue count of a disk added to a running VM: one per
// vCPU, capped at 8, the rule the boot disks follow. CH refuses a disk with
// more queues than the VM booted vCPUs, so a fixed 2 failed every attach to a
// 1-vCPU sandbox.
func volHotplugQueues(sandboxID string) int {
	vmsMu.Lock()
	cpu := 0
	if v, ok := vms[sandboxID]; ok {
		cpu = v.cpu
	}
	vmsMu.Unlock()
	return min(max(cpu, 1), 8)
}

// volDiskConfig is volDiskSpec as CH's DiskConfig JSON (the shape vm.info
// reports), with the disk rate limiter a cold boot gives the same disk.
func volDiskConfig(d vold.Device, queues int, l vmRateLimits) map[string]any {
	c := map[string]any{
		"path": d.NodePath, "readonly": d.ReadOnly, "image_type": "Raw", "direct": true,
		"num_queues": max(queues, 1), "queue_size": 256, "id": d.CHID, "serial": d.Serial,
	}
	if rl := l.diskRateLimiterJSON(); rl != nil {
		c["rate_limiter_config"] = rl
	}
	return c
}

// volAddDisk hot-plugs a volume disk through CH's API socket, in process: a
// ch-remote exec cost more than CH's own add-disk on every attach.
func volAddDisk(sandboxID, apiSock string, d vold.Device) error {
	if err := volEnsureNode(d); err != nil {
		return err
	}
	// The same per-disk speed limit a cold boot gives this volume (vm_ratelimit.go).
	body, err := json.Marshal(volDiskConfig(d, volHotplugQueues(sandboxID), vmRateLimitsFor(sandboxID)))
	if err != nil {
		return err
	}
	if _, err := chAPIRequestBody(apiSock, 30*time.Second, http.MethodPut, "vm.add-disk", body); err != nil {
		return fmt.Errorf("ch add-disk: %w", err)
	}
	return nil
}

func volRemoveDisk(apiSock, chID string) error {
	body, _ := json.Marshal(volDevice{ID: chID})
	if _, err := chAPIRequestBody(apiSock, 30*time.Second, http.MethodPut, "vm.remove-device", body); err != nil {
		return fmt.Errorf("ch remove-device: %w", err)
	}
	return nil
}

func volCmdMount(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		SandboxID string        `json:"sandboxId"`
		Mount     vold.VolMount `json:"mount"`
	}
	if err := json.Unmarshal(payload, &p); err != nil || validateIdentifier("sandbox_id", p.SandboxID) != nil {
		return nil, fmt.Errorf("volume.mount: invalid payload")
	}
	c := volClientWait(ctx, p.SandboxID, volWaitMount)
	if c == nil {
		return nil, errVolUnavailable
	}
	apiSock, err := volChAPISock(p.SandboxID)
	if err != nil {
		return nil, err
	}
	att := volBeginAttach(p.Mount.MountID)
	if att == nil {
		return nil, errVolMountGone // detached before this attach started
	}
	defer volEndAttach(p.Mount.MountID, att)
	steps := newVolSteps()
	defer func() { log.Printf("[perf] %s volume.mount %s%s", p.SandboxID, p.Mount.MountID, steps) }()
	// A disk that its guest has not let go holds up every other one, and each try would add
	// one more. Said at once, with nothing opened.
	if err := volAwaitLetGo(p.SandboxID, apiSock, volLetGoWait); err != nil {
		return nil, err
	}
	steps.mark("letGo")
	volNoteSandbox(p.SandboxID)
	mi, err := volOpen(ctx, c, volSpec(p.SandboxID, p.Mount))
	steps.mark("open")
	if err != nil {
		return nil, err
	}
	d := mi.Device
	rollback := func() { volDropOpening(p.SandboxID, apiSock, p.Mount.MountID, p.Mount.Generation) }
	if !att.wanted() {
		rollback()
		return nil, errVolMountGone
	}
	ok, caps, cerr := volEnsureGuestSupport(ctx, p.SandboxID, true)
	if errors.Is(cerr, errGuestBusy) {
		rollback()
		return nil, cerr
	}
	if cerr == nil && !ok {
		rollback()
		ue := volUnsupportedErr()
		ue.GuestCaps = caps
		if ue.GuestCaps == nil {
			ue.GuestCaps = []string{}
		}
		return nil, ue
	}
	steps.mark("caps")
	volEnsureHelperListener(p.SandboxID)
	if !att.wanted() {
		rollback()
		return nil, errVolMountGone
	}
	if err := volAddDisk(p.SandboxID, apiSock, d); err != nil {
		rollback()
		return nil, err
	}
	steps.mark("addDisk")
	if !att.wanted() {
		rollback()
		return nil, errVolMountGone
	}
	// A hot attach that cannot be mounted fails as a whole: the disk comes
	// out again and the CP ends the mount, so nothing reads as attached.
	guestDev, err := volGuestMount(ctx, p.SandboxID, volGuestMountReq(p.Mount.MountPath, p.Mount.ReadOnly, p.Mount.View, d))
	steps.mark("guestMount")
	if err != nil {
		rollback()
		return nil, err
	}
	if p.Mount.ReadOnly && p.Mount.View {
		go volViewEnsureWALAfterMount(p.SandboxID, p.Mount.MountID)
	}
	// The completion is the mounted report: the CP applies it before it
	// answers the attach (vol/hostApi.ts), one round trip fewer than a
	// report sent first.
	res := map[string]any{
		"mountId": p.Mount.MountID, "deviceId": d.CHID, "serial": d.Serial, "guestDevice": guestDev,
		"generation": p.Mount.Generation, "mountedCommitId": p.Mount.Commit.CommitID,
	}
	if cerr == nil {
		res["guestCaps"] = caps
	}
	return res, nil
}

// errDetachDaemonUnavailable: a detach that could not reach the volume daemon
// (none on this host yet, or one still coming back after a restart) before it
// touched the guest or the device. Nothing changed, so it is not a failed
// commit: coded commit_failed (errVolUnavailable, or the generic code of a
// committing op) the control plane parked the mount unflushed, a state only a
// drain ends, for a mount that was still attached and clean. The control plane
// sends the detach again instead (vol/hostApi.ts).
var errDetachDaemonUnavailable = &vold.CodedError{Code: "volume_unavailable", Msg: "volume daemon unavailable on this host; the detach changed nothing", Retryable: true}

// errDetachVMNotTracked: a VM of the sandbox may run that this agent has not adopted
// (recovery_pending.go). Taken for stopped, its volume closed under its programs, and the
// final commit lacked what they had not written back.
var errDetachVMNotTracked = &vold.CodedError{Code: errDetachDaemonUnavailable.Code, Msg: "this host cannot reach the sandbox's VM yet; the detach changed nothing", Retryable: true}

// volHalfDetached is a detach that the guest has done its part of and that is not
// finished. The control plane keeps the mount "unmounting" and sends the detach again, each
// time a whole one.
func volHalfDetached(why error) error {
	return &vold.CodedError{Code: errDetachDaemonUnavailable.Code, Msg: "unmounted in the guest, but " + why.Error() + "; the detach goes on with the next try", Retryable: true, Unmounted: true}
}

// volVMToDetach is the VM a detach takes a disk out of, nil when none of the sandbox can
// run on this host. One that recovery still holds is picked up on the spot, as for a stop.
func volVMToDetach(sandboxID string) (*vmEntry, error) {
	vmsMu.Lock()
	v, held := vms[sandboxID], pendingEntry(sandboxID)
	vmsMu.Unlock()
	if v == nil && held != nil {
		var err error
		if v, err = adoptHeldNow(sandboxID, "a detach", held); err != nil {
			return nil, errDetachVMNotTracked
		}
	}
	if v == nil && vmMayRun(sandboxID) {
		return nil, errDetachVMNotTracked
	}
	return v, nil
}

// volDetachCloseWait bounds the close of a detach. One that discards waits for a commit
// that runs already.
var volDetachCloseWait = 2 * time.Minute

// volCmdUnmount detaches a volume. It is done once the guest has unmounted it, its last
// writes are saved (or are to be thrown away), the hypervisor's config no longer names
// its disk, and the daemon has answered the close. In this order: each step is what makes
// the next one safe, and a detach that is sent again goes through all of them again.
func volCmdUnmount(ctx context.Context, payload json.RawMessage) (_ any, err error) {
	var p struct {
		SandboxID string `json:"sandboxId"`
		MountID   string `json:"mountId"`
		Commit    *bool  `json:"commit"`
	}
	if err := json.Unmarshal(payload, &p); err != nil || validateIdentifier("sandbox_id", p.SandboxID) != nil {
		return nil, fmt.Errorf("volume.unmount: invalid payload")
	}
	// An attach of this mount still running here stops before the guest
	// sees the disk, and the detach answers only once it has: answered
	// while the attach went on, the CP ended the row and the guest then
	// mounted a volume nothing tracked.
	if done := volStopAttach(p.MountID); done != nil {
		select {
		case <-done:
		case <-ctx.Done():
		}
	}
	defer func() {
		var ce *vold.CodedError
		if errors.As(err, &ce) && ce.Unmounted {
			log.Printf("[host-agent] %s: detach of %s: %v", p.SandboxID, p.MountID, err)
		} else if err != nil {
			volForgetDetach(p.MountID) // refused: the mount stays attached
		}
	}()
	// One device swap at a time per sandbox: a pull that raced this detach
	// swapped the disk out from under it and failed on the device the detach
	// had just removed. A drive sync of this mount holding the lock is cut
	// (volLockForDetach).
	unlock, err := volLockForDetach(ctx, p.SandboxID, p.MountID, volDetachSyncGrace)
	if err != nil {
		return nil, &vold.CodedError{Code: errDetachDaemonUnavailable.Code, Msg: "waiting for the sandbox's device lock: " + err.Error() + "; the detach changed nothing", Retryable: true}
	}
	defer unlock()
	c := volClientWait(ctx, p.SandboxID, volWaitMount)
	if c == nil {
		return nil, errDetachDaemonUnavailable
	}
	// A drive sync writing into this mount stops at its next chunk: after
	// the guest unmount its writes would land in the bare mount point.
	defer volMountOp(p.MountID)()
	v, err := volVMToDetach(p.SandboxID)
	if err != nil {
		return nil, err
	}
	takeOut := func() error {
		if v == nil {
			return nil
		}
		return volTakeDiskOut(p.SandboxID, v.apiSock, p.MountID, 0)
	}
	mi, err := c.Mount(ctx, p.MountID, 0)
	if errors.Is(err, vold.ErrNotFound) {
		// Closed already. Its disk can be in the VM all the same, left by a detach whose
		// removal the hypervisor had not taken.
		if err := takeOut(); err != nil {
			return nil, volHalfDetached(err)
		}
		return map[string]any{"finalCommit": nil}, nil
	}
	if err != nil {
		var ce *vold.CodedError
		if errors.As(err, &ce) {
			return nil, err
		}
		return nil, &vold.CodedError{Code: errDetachDaemonUnavailable.Code, Msg: "volume daemon: " + err.Error() + "; the detach changed nothing", Retryable: true}
	}
	if volIsRootMount(mi) {
		return nil, errRootVolumeFixed
	}
	commit := !mi.ReadOnly && (p.Commit == nil || *p.Commit)
	discard := p.Commit != nil && !*p.Commit
	running := v != nil && !mi.Closed
	g := volGuest{}
	// A discarding detach holds the mount's commits first. The guest unmount
	// writes the page cache back, and that flush started a commit which then
	// landed the very writes the caller asked to throw away. A commit already
	// running when the hold lands still finishes; the close below waits for
	// it, so it is on the volume before this command answers.
	held := false
	holder := "detach:" + p.SandboxID
	if discard && !mi.ReadOnly && !mi.Closed {
		if err := c.HoldAs(ctx, p.MountID, mi.Generation, holder, vold.MaxHold); err != nil {
			log.Printf("[host-agent] %s: hold commits of %s for a discarding detach: %v", p.SandboxID, p.MountID, err)
		} else {
			held = true
		}
	}
	release := func() {
		if held {
			rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = c.HoldAs(rctx, p.MountID, mi.Generation, holder, 0)
			cancel()
		}
	}
	// Unmount in the guest first: an open file refuses it before anything
	// changed, and the final commit then captures a cleanly unmounted image.
	if running {
		if holders, err := g.Busy(ctx, p.SandboxID, mi.Device.Serial); err == nil && len(holders) > 0 {
			release()
			return nil, volBusy(holders)
		}
		if holders, err := g.Unmount(ctx, p.SandboxID, mi.Device.Serial, mi.MountPath); err != nil {
			release()
			if len(holders) > 0 {
				return nil, volBusy(holders)
			}
			var ce *vold.CodedError
			if errors.As(err, &ce) {
				return nil, err
			}
			// The guest did not unmount and named no holder: it could not be
			// reached, or failed without saying why. Nothing was committed or
			// removed, and the disk is attached and serving, so this is a
			// refusal, not a failed final commit. Uncoded, handleVolCommand
			// called it commit_failed and the control plane parked the mount
			// as unflushed, which nothing drains: prod 2026-11-05, a Kortix
			// /drives/me detach sent 3 s after a resume met "guest vsock
			// unreachable", and every retry of it answered 503 commit_failed.
			return nil, &vold.CodedError{Code: errGuestUnavailable, Msg: "guest unmount: " + err.Error() + "; the detach changed nothing", Retryable: true}
		}
	}
	var final *vold.CommitResult
	var unsaved error
	if commit {
		res, err := c.Commit(ctx, p.MountID, mi.Generation, vold.CommitOpts{Reason: "final", Unmounted: running, NoFreeze: !running})
		if err != nil {
			unsaved = err
		} else {
			res.Ref, res.HeadRef = nil, nil
			final = &res
		}
	}
	closeMount := func() (vold.CloseResult, volCloseEnd) {
		cctx, cancel := context.WithTimeout(ctx, volDetachCloseWait)
		defer cancel()
		cr, err := c.CloseFull(cctx, p.MountID, mi.Generation, discard, false, false)
		return volCloseEndOf(cctx, c, p.SandboxID, p.MountID, mi.Generation, cr, err)
	}
	if err := takeOut(); err != nil {
		// The mount stays open, for the next reboot of the guest opens the disk again. Not
		// one whose writes are to be thrown away: once the hold on its commits ends
		// (vold.MaxHold) they would be saved.
		if discard {
			closeMount()
		}
		return nil, volHalfDetached(err)
	}
	cr, end := closeMount()
	if end == volCloseOpen || end == volClosePending {
		return nil, volHalfDetached(errors.New("its close has no answer yet"))
	}
	// The close has the last word on what is left to save: a commit that failed can have
	// landed since, and something can have come after one that did not. Where the daemon
	// has the mount no longer, its own report says what became of a commit that failed.
	if commit && !cr.Flushed && (unsaved != nil || end != volCloseGone) {
		if unsaved == nil {
			unsaved = errors.New("the mount took writes after it")
		}
		// The detach completes as unflushed: the overlay stays on this
		// host and keeps retrying its commit (contract: any state ->
		// unflushed on a failed final commit).
		if cr.Dropped != "" {
			// No retry saves it (the volume was deleted), so the detach
			// goes through and the mount ends.
			volReport(p.SandboxID, p.MountID, cr.DroppedReport(mi.Generation))
			return map[string]any{"finalCommit": nil, "warning": cr.Dropped}, nil
		}
		dirty := cr.DirtyBytes
		if dirty == 0 {
			dirty = mi.DirtyBytes
		}
		if end != volCloseGone {
			volReport(p.SandboxID, p.MountID, vold.MountReport{State: "unflushed", DirtyBytes: dirty, Error: "final commit failed; retrying: " + unsaved.Error()})
		}
		return nil, &vold.CodedError{Code: "commit_failed", Msg: unsaved.Error(), Retryable: true}
	}
	volLogSettleForget(p.MountID)
	volSyncedForget(p.MountID)
	if mi.ReadOnly {
		volViewLogForget(p.MountID)
	}
	volReport(p.SandboxID, p.MountID, vold.MountReport{State: "unmounted"})
	return map[string]any{"finalCommit": final}, nil
}

// A hot attach in flight, by mount id, and the detaches this process ran,
// so that an attach and a detach of one mount never both win. A detach
// marks a running attach unwanted and waits for it: the attach checks after
// the daemon's open (the slow step, which is not cut short: a half-open
// device would outlive it in the daemon) and around the add-disk, and
// closes what it opened instead of handing it to the guest. A detach that
// ran first leaves a mark that refuses the attach outright. A restart loses
// both, and the attach with them; a late completion the CP no longer wants
// is unmounted by the CP (vol/hostApi.ts).
type volAttach struct {
	unwanted bool
	done     chan struct{}
}

const volDetachedTTL = 30 * time.Minute

var (
	volAttachMu sync.Mutex
	volAttaches = map[string]*volAttach{}
	volDetached = map[string]time.Time{}
)

// volBeginAttach registers an attach of mountID; nil if it was detached already.
func volBeginAttach(mountID string) *volAttach {
	volAttachMu.Lock()
	defer volAttachMu.Unlock()
	if at, ok := volDetached[mountID]; ok && time.Since(at) < volDetachedTTL {
		return nil
	}
	a := &volAttach{done: make(chan struct{})}
	volAttaches[mountID] = a
	return a
}

func (a *volAttach) wanted() bool {
	volAttachMu.Lock()
	defer volAttachMu.Unlock()
	return !a.unwanted
}

func volEndAttach(mountID string, a *volAttach) {
	volAttachMu.Lock()
	if volAttaches[mountID] == a {
		delete(volAttaches, mountID)
	}
	volAttachMu.Unlock()
	close(a.done)
}

// volStopAttach records a detach of mountID and returns what to wait on
// when an attach of it is running (nil when none is).
func volStopAttach(mountID string) <-chan struct{} {
	volAttachMu.Lock()
	defer volAttachMu.Unlock()
	now := time.Now()
	for id, at := range volDetached {
		if now.Sub(at) >= volDetachedTTL {
			delete(volDetached, id)
		}
	}
	volDetached[mountID] = now
	if a := volAttaches[mountID]; a != nil {
		a.unwanted = true
		return a.done
	}
	return nil
}

func volForgetDetach(mountID string) {
	volAttachMu.Lock()
	delete(volDetached, mountID)
	volAttachMu.Unlock()
}

// errVolMountGone answers a command for a mount that a detach, stop or
// delete took away while the command waited: nothing is wrong with the host.
var errVolMountGone = &vold.CodedError{Code: "mount_gone", Msg: "the mount was detached or its sandbox stopped while the operation waited"}

func volBusy(holders []vold.Holder) error {
	return &vold.CodedError{Code: "volume_busy", Msg: "there are open files preventing the operation", Holders: holders}
}

// volCmdStatus answers, read-only, whether this host still holds a mount:
// what the daemon knows of it (any generation) and what of it is on disk.
// The control plane asks before it releases a stopped sandbox's root disk
// whose close never reached it: only a host that holds nothing of the mount
// lets it go (known false, onDisk empty).
// volStatusIDRe is a mount id: it becomes a path under the data dir.
var volStatusIDRe = regexp.MustCompile(`^vm_[0-9A-Za-z]{10,40}$`)

func volCmdStatus(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		MountID string `json:"mountId"`
	}
	if err := json.Unmarshal(payload, &p); err != nil || !volStatusIDRe.MatchString(p.MountID) {
		return nil, fmt.Errorf("volume.status: invalid payload")
	}
	c := volClientWait(ctx, "", volWaitMount)
	if c == nil {
		return nil, errVolUnavailable
	}
	out := map[string]any{"mountId": p.MountID, "known": false}
	mi, err := c.Mount(ctx, p.MountID, 0)
	switch {
	case errors.Is(err, vold.ErrNotFound):
	case err != nil:
		return nil, err
	default:
		out["known"] = true
		out["generation"] = mi.Generation
		out["closed"] = mi.Closed
		out["clean"] = mi.Clean
		out["unflushed"] = mi.Unflushed
		out["dirtyBytes"] = mi.DirtyBytes
		out["lastCommitId"] = mi.LastCommitID
		if mi.LastError != "" {
			out["lastError"] = mi.LastError
		}
	}
	// Generations on disk, including any the daemon has not loaded (yet).
	var onDisk []string
	ents, err := os.ReadDir(filepath.Join(volDataDir(), "mounts", p.MountID))
	if err != nil && !os.IsNotExist(err) {
		return nil, fmt.Errorf("volume.status: %w", err)
	}
	for _, e := range ents {
		onDisk = append(onDisk, e.Name())
	}
	out["onDisk"] = onDisk
	return out, nil
}

// volCommandIDKey carries the id of the volume.* command a handler runs.
type volCommandIDKey struct{}

func volCommandID(ctx context.Context) string {
	id, _ := ctx.Value(volCommandIDKey{}).(string)
	return id
}

func volCmdCommit(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		SandboxID string `json:"sandboxId"`
		MountID   string `json:"mountId"`
		Reason    string `json:"reason"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		return nil, fmt.Errorf("volume.commit: invalid payload")
	}
	c := volClientWait(ctx, p.SandboxID, volWaitMount)
	if c == nil {
		return nil, errVolUnavailable
	}
	mi, err := c.Mount(ctx, p.MountID, 0)
	if errors.Is(err, vold.ErrNotFound) || (err == nil && mi.Closed) {
		return nil, errVolMountGone
	}
	if err != nil {
		return nil, err
	}
	if mi.ReadOnly {
		return nil, vold.ErrReadOnly
	}
	if p.Reason == "" {
		p.Reason = "api"
	}
	// The command id goes with the commit: one that lands on the head is
	// finished by the control plane at its head CAS, with this result, and
	// the completion that follows is a duplicate it acknowledges.
	res, err := c.Commit(ctx, p.MountID, mi.Generation, vold.CommitOpts{Reason: p.Reason, WaitMerge: true, CommandID: volCommandID(ctx)})
	if err != nil {
		return nil, err
	}
	res.Ref, res.HeadRef, res.Finished = nil, nil, nil
	return res, nil
}

// volCmdRpo sets a running mount's bounded RPO target (seconds, -1 off, 0
// the host default) without a reopen. The control plane persists the same
// override for the mount's next open.
func volCmdRpo(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		SandboxID  string `json:"sandboxId"`
		MountID    string `json:"mountId"`
		RpoTargetS *int64 `json:"rpoTargetS"`
	}
	if err := json.Unmarshal(payload, &p); err != nil || p.MountID == "" || p.RpoTargetS == nil {
		return nil, fmt.Errorf("volume.rpo: invalid payload")
	}
	c := volClientWait(ctx, p.SandboxID, volWaitMount)
	if c == nil {
		return nil, errVolUnavailable
	}
	mi, err := c.Mount(ctx, p.MountID, 0)
	if errors.Is(err, vold.ErrNotFound) || (err == nil && mi.Closed) {
		return nil, errVolMountGone
	}
	if err != nil {
		return nil, err
	}
	eff, err := c.SetRpoTarget(ctx, p.MountID, mi.Generation, *p.RpoTargetS)
	if err != nil {
		return nil, err
	}
	return map[string]any{"mountId": p.MountID, "rpoTargetS": eff}, nil
}

// volCmdDiscard drops one mount generation's local state with every write
// no commit saved (vold Daemon.Discard). The control plane sends it only
// for a row an operator discarded, unflushed or lost, and ends the row from
// this command's result. A generation already gone answers found=false.
func volCmdDiscard(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		SandboxID  string `json:"sandboxId"`
		MountID    string `json:"mountId"`
		Generation int    `json:"generation"`
		Reason     string `json:"reason"`
	}
	if err := json.Unmarshal(payload, &p); err != nil || validateIdentifier("mount_id", p.MountID) != nil || p.Generation <= 0 {
		return nil, fmt.Errorf("volume.discard: invalid payload")
	}
	c := volClientWait(ctx, p.SandboxID, volWaitMount)
	if c == nil {
		return nil, errVolUnavailable
	}
	res, err := c.Discard(ctx, p.MountID, p.Generation, p.Reason)
	if err != nil {
		return nil, err
	}
	volLogSettleForget(p.MountID)
	volSyncedForget(p.MountID)
	log.Printf("[host-agent] volume.discard %s g%d: found=%v loaded=%v dropped %d bytes in %d blocks since %s (device failing: %v)",
		p.MountID, p.Generation, res.Found, res.Loaded, res.DroppedBytes, res.DroppedBlocks, res.LastCommitID, res.DeviceFailing)
	return res, nil
}

// volCmdFormat moves a live mount to the format its volume was flipped to
// (vol/convert.ts). The generation pins the mount the flip saw: a later one
// was opened from the flipped row, format 2 already.
func volCmdFormat(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		SandboxID  string `json:"sandboxId"`
		MountID    string `json:"mountId"`
		Generation int    `json:"generation"`
		Format     int    `json:"format"`
	}
	if err := json.Unmarshal(payload, &p); err != nil || p.MountID == "" || p.Format == 0 {
		return nil, fmt.Errorf("volume.format: invalid payload")
	}
	c := volClientWait(ctx, p.SandboxID, volWaitMount)
	if c == nil {
		return nil, errVolUnavailable
	}
	mi, err := c.Mount(ctx, p.MountID, p.Generation)
	if errors.Is(err, vold.ErrNotFound) || (err == nil && mi.Closed) {
		return nil, errVolMountGone
	}
	if err != nil {
		return nil, err
	}
	f, err := c.SetFormat(ctx, p.MountID, mi.Generation, p.Format)
	if err != nil {
		return nil, err
	}
	return map[string]any{"mountId": p.MountID, "generation": mi.Generation, "format": f}, nil
}

func volCmdPull(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		SandboxID string          `json:"sandboxId"`
		MountID   string          `json:"mountId"`
		Head      *vold.CommitRef `json:"head"`
	}
	if err := json.Unmarshal(payload, &p); err != nil || validateIdentifier("sandbox_id", p.SandboxID) != nil {
		return nil, fmt.Errorf("volume.pull: invalid payload")
	}
	return volPull(ctx, p.SandboxID, p.MountID, p.Head)
}

// volPullSyncedClean syncs the guest's filesystem on mi's device and reads
// the mount again: ok with the fresh MountInfo when that worked, false when
// the sync or the read failed (the caller then takes the mount as dirty).
func volPullSyncedClean(ctx context.Context, c *vold.Client, g volGuest, sandboxID, mountID string, mi vold.MountInfo) (vold.MountInfo, bool) {
	if err := g.Sync(ctx, sandboxID, mi.Device.Serial); err != nil {
		log.Printf("[host-agent] %s: pull %s: guest sync: %v; committing as if dirty", sandboxID, mountID, err)
		return mi, false
	}
	fresh, err := c.Mount(ctx, mountID, 0)
	if err != nil || fresh.Generation != mi.Generation || fresh.Closed {
		return mi, false
	}
	return fresh, true
}

// volPullHeadAfterNoop is the head a pull opens at when its commit was a
// noop on a base other than the request's head: the head once the mount's
// own commits are on it, else the mount's base, which holds everything the
// guest shows. Never the request's head alone: it may predate them.
//
// A base other than the request's head is either behind it (another
// writer, a files-API write or a restore moved the head: every pull of a
// clean git-mode mount that has something to bring in) or ahead of it (a
// save of the mount's own landed after the control plane read that head,
// rig 2026-11-08). A settled head other than the request's is taken as it
// is. The same head as the request's is taken when the mount committed
// nothing of its own since it opened (its base is then older than that head,
// #3441), or when the control plane says the base is on it
// (HeadResp.FromLanded, by its head sequence): then the base is behind and
// that head was current. Otherwise the base may hold a save of the mount's
// that is on no head, and the pull opens there.
//
// The settled read alone does not prove it: the noop commit's merge wait
// ends without the mount's side commit on the head when the control plane
// gave the merge up or does not know the job (vold settleJobs drops both
// and answers noop), and a settled read counts only queued and running
// merges. Prod 2026-11-16: with every same-head answer read as stale, a
// git-mode pull after a files-API write reopened the mount at its own old
// base, answered noop and left it stale.
func volPullHeadAfterNoop(ctx context.Context, mountID string, mi vold.MountInfo, base, reqHead *vold.CommitRef) *vold.CommitRef {
	if mi.SubPath == "" {
		// Only the mount's own commits move its base off the commit its
		// generation opened at. Without one, the base is older than the
		// request's head (another mount committed), not newer (#3441).
		own := base.CommitID != mi.Mounted.CommitID
		hr, err := (volCP{}).AwaitSettledHeadLanded(ctx, mountID, base.CommitID, 10*time.Second)
		if err == nil && !hr.Unsettled && hr.Head.ImageSha != "" {
			if hr.Head.CommitID != reqHead.CommitID || !own {
				return &hr.Head
			}
			if hr.FromLanded != nil && *hr.FromLanded {
				return &hr.Head // the base is on the head: the request's head was current
			}
			log.Printf("[host-agent] pull %s: the settled head is the request's %s and the base %s holds the mount's own commits, not known to be on it (fromLanded=%v); opening at the mount's base", mountID, reqHead.CommitID, base.CommitID, fmtLanded(hr.FromLanded))
			return base
		}
		log.Printf("[host-agent] pull %s: no settled head after a noop on %s (%v, unsettled=%v); opening at the mount's base", mountID, base.CommitID, err, hr.Unsettled)
		return base
	}
	// A sub_path mount's head is a derived image: ask for it again.
	hr, err := (volCP{}).AwaitHeadFrom(ctx, mountID, base.CommitID, 10*time.Second)
	if err == nil && hr.Head.ImageSha != "" {
		return &hr.Head
	}
	return reqHead
}

// fmtLanded prints HeadResp.FromLanded: true, false, or unknown.
func fmtLanded(b *bool) string {
	if b == nil {
		return "unknown"
	}
	return fmt.Sprint(*b)
}

// volPullLocks serializes pulls per sandbox: a device swap must not race another.
var volPullLocks sync.Map

// volPull commits pending changes, then swaps the mount to the head on a new
// device generation. An open file at any step aborts it without swapping.
//
// Order: busy check, head; nothing to do when the device already serves head
// and holds nothing uncommitted. Otherwise unmount in the guest (the busy
// refusal leaves everything as it was), commit the cleanly unmounted image,
// open the next generation lazily at the new head, and swap the disks.
func volPull(ctx context.Context, sandboxID, mountID string, head *vold.CommitRef) (map[string]any, error) {
	return volPullOpts(ctx, sandboxID, mountID, head, false)
}

// volPullOpts is volPull; view opens a read-only mount's next generation as a
// view (a drive-mode catch-up that had to swap).
func volPullOpts(ctx context.Context, sandboxID, mountID string, head *vold.CommitRef, view bool) (map[string]any, error) {
	lk, _ := volPullLocks.LoadOrStore(sandboxID, &sync.Mutex{})
	lk.(*sync.Mutex).Lock()
	defer lk.(*sync.Mutex).Unlock()
	defer volMountOp(mountID)() // never under a drive sync (vol_sync.go)
	pg := volPullGate(mountID)  // never across a stop's snapshot (volQuiesceForPause)
	pg.Lock()
	defer pg.Unlock()
	steps := newVolSteps()
	defer func() { log.Printf("[perf] %s volume.pull %s%s", sandboxID, mountID, steps) }()
	c := volClientWait(ctx, sandboxID, volWaitMount)
	if c == nil {
		return nil, errVolUnavailable
	}
	apiSock, err := volChAPISock(sandboxID)
	if err != nil {
		return nil, err
	}
	mi, err := c.Mount(ctx, mountID, 0)
	if errors.Is(err, vold.ErrNotFound) {
		return nil, errVolMountGone
	}
	if err != nil {
		return nil, err
	}
	if mi.SandboxID != sandboxID || mi.Closed {
		return nil, errVolMountGone
	}
	if volIsRootMount(mi) {
		return nil, errRootVolumeFixed
	}
	g := volGuest{}
	steps.mark("lookup")
	if holders, err := g.Busy(ctx, sandboxID, mi.Device.Serial); err != nil {
		return nil, err
	} else if len(holders) > 0 {
		return nil, volBusy(holders)
	}
	steps.mark("busy")
	latest := func() (*vold.CommitRef, error) {
		hr, err := (volCP{}).AwaitHead(ctx, mountID, "", 0)
		if err == nil && hr.Head.ImageSha != "" {
			return &hr.Head, nil
		}
		if head != nil {
			return head, nil
		}
		return nil, fmt.Errorf("pull: no head: %v", err)
	}
	// The command carries the head as of the request; asking again would
	// only cost a round trip to the control plane.
	h := head
	if h == nil || h.ImageSha == "" {
		if h, err = latest(); err != nil {
			return nil, err
		}
	}
	steps.mark("head")
	shown := mi.BaseRef
	if mi.ReadOnly && mi.Mounted.ImageSha != "" {
		shown = mi.Mounted // a read-only view: what its files show
	}
	out := map[string]any{"commit": nil, "generation": mi.Generation, "deviceId": mi.Device.CHID, "serial": mi.Device.Serial,
		"mountedCommitId": shown.CommitID}
	if !mi.ReadOnly && mi.Clean && h.ImageSha == shown.ImageSha {
		// Clean is the device's view. A change the guest still holds in its
		// page cache or journal (an unlink, a write not yet synced) is not
		// on the device: answering "nothing to commit" here acknowledged a
		// pull that left it out. Sync the guest's filesystem, then ask again.
		if fresh, ok := volPullSyncedClean(ctx, c, g, sandboxID, mountID, mi); !ok {
			mi.Clean = false
		} else {
			mi = fresh
		}
		steps.mark("sync")
	}
	if (mi.Clean || mi.ReadOnly) && h.ImageSha == shown.ImageSha {
		return out, nil // the device already serves head
	}
	// The next generation is a new disk for the guest, which takes none while it has not let
	// go of an old one. Asked before anything changes.
	if err := volAwaitLetGo(sandboxID, apiSock, volLetGoWait); err != nil {
		return nil, err
	}
	steps.mark("letGo")
	remount := func() {
		if _, err := g.Mount(ctx, sandboxID, volGuestMountReq(mi.MountPath, mi.ReadOnly, mi.View, mi.Device)); err != nil {
			log.Printf("[host-agent] %s: remount %s after an abandoned pull: %v", sandboxID, mountID, err)
		}
	}
	unmount := func() error {
		holders, err := g.UnmountHold(ctx, sandboxID, mi.Device.Serial, mi.MountPath)
		steps.mark("unmount")
		if err != nil && len(holders) > 0 {
			return volBusy(holders)
		}
		return err
	}
	if !mi.ReadOnly {
		if err := unmount(); err != nil {
			return nil, err
		}
		volReadopt(ctx, c, mountID, mi.Generation) // a drive sync's copies a stop cut short
		res, err := c.Commit(ctx, mountID, mi.Generation, vold.CommitOpts{Reason: "pull", WaitMerge: true, Unmounted: true})
		if err != nil {
			remount()
			return nil, err
		}
		ref, merged := res.Ref, res.HeadRef
		res.Ref, res.HeadRef = nil, nil
		out["commit"] = &res
		steps.mark("commit")
		switch {
		case res.Outcome == "noop" && ref != nil && ref.CommitID != h.CommitID:
			// Nothing was committed now, but the mount's base is not the head
			// the request carried: the mount is behind it (the usual git-mode
			// pull), or a save of its own landed after the control plane read
			// that head (rig 2026-11-08: the request carried the head before
			// the mount's fsync save, and the next generation opened there
			// showed the guest without its own saved file). Open at the head
			// once the mount's commits are on it.
			h = volPullHeadAfterNoop(ctx, mountID, mi, ref, h)
			steps.mark("head2")
		case res.Outcome == "noop":
			// Nothing was committed: the head as of the request stands.
		case res.Outcome == "fast" && ref != nil && mi.SubPath == "":
			h = ref // our own commit is the head
		case res.Outcome == "merged" && merged != nil:
			h = merged // the head the merge wait saw land
		default:
			// Merged, or a sub_path mount whose head is a derived image.
			if h, err = latest(); err != nil {
				remount()
				return nil, err
			}
			steps.mark("head2")
		}
	}
	// The next generation is lazy: opening it costs the image map, not data.
	next := vold.VolMount{MountID: mountID, VolumeID: mi.VolumeID, OrgID: mi.OrgID, MountPath: mi.MountPath,
		ReadOnly: mi.ReadOnly, SubPath: mi.SubPath, Generation: mi.Generation + 1, Commit: *h,
		BaseCommitID: h.CommitID, Policy: mi.Policy, View: mi.ReadOnly && (mi.View || view), Drive: mi.Drive}
	volNoteSandbox(sandboxID)
	nmi, err := c.Open(ctx, volSpec(sandboxID, next))
	if err != nil {
		remount()
		return nil, err
	}
	steps.mark("open")
	// Its disk goes in, and is mounted, before the old one comes out: the guest has it by
	// then, should it not let the old one go (vol_disks.go), and when anything fails the
	// old one is still there.
	err = volAddDisk(sandboxID, apiSock, nmi.Device)
	steps.mark("addDisk")
	if err == nil && mi.ReadOnly {
		// A read-only mount commits nothing, and comes off as late as this. A reader of the
		// mount path finds it gone only between the guest's unmount and mount, two calls in
		// a row, not while the guest probes the new disk: a SQLite reader opening its
		// database in that gap gets "unable to open database file".
		err = unmount()
	}
	if err == nil {
		_, err = g.Mount(ctx, sandboxID, volGuestMountReq(mi.MountPath, mi.ReadOnly, nmi.View, nmi.Device))
		steps.mark("guestMount")
	}
	if err != nil {
		remount()
		volDropOpening(sandboxID, apiSock, mountID, next.Generation)
		return nil, err
	}
	return volPullDone(sandboxID, apiSock, mi, nmi, next, h, out, steps), nil
}

// volPullDone finishes a pull whose new device is mounted in the guest:
// the old generation goes and the new one is reported.
func volPullDone(sandboxID, apiSock string, mi, nmi vold.MountInfo, next vold.VolMount, h *vold.CommitRef, out map[string]any, steps *volSteps) map[string]any {
	mountID := mi.MountID
	if mi.ReadOnly && nmi.View {
		go volViewEnsureWALAfterMount(sandboxID, mountID)
	}
	// The old generation is committed and unmounted: nothing in it is kept.
	// Ending it and reporting the new one touch different things, so they
	// run side by side.
	closed := make(chan struct{})
	go func() {
		defer close(closed)
		volDropOpening(sandboxID, apiSock, mountID, mi.Generation)
	}()
	volReport(sandboxID, mountID, vold.MountReport{State: "mounted", Generation: next.Generation, MountedCommitID: h.CommitID,
		BaseCommitID: h.CommitID, DeviceID: nmi.Device.CHID, Serial: nmi.Device.Serial})
	<-closed
	steps.mark("closeAndReport")
	out["mountedCommitId"] = h.CommitID
	out["generation"] = next.Generation
	out["deviceId"] = nmi.Device.CHID
	out["serial"] = nmi.Device.Serial
	return out
}

// ---- stop, pause, resume, delete ----

// volMeta is one entry of <snapDir>/vol-meta.json: what a memory resume must
// reopen, at the same node path, before CH restores.
type volMeta struct {
	Mount    vold.VolMount  `json:"mount"`
	DeviceID string         `json:"deviceId"`
	Serial   string         `json:"serial"`
	Node     string         `json:"node"`
	Commit   vold.CommitRef `json:"commit"`
	ReadOnly bool           `json:"readOnly"`
	Portable bool           `json:"portable"`
	// NotFrozen: the stop could not freeze this mount's guest filesystem, so
	// the memory image is never resumed (cold boot).
	NotFrozen bool `json:"notFrozen,omitempty"`
	// View: a read-only view. Its device holds writes no commit has (a
	// catch-up's), so only its kept overlay on this host can resume it.
	View bool `json:"view,omitempty"`
}

const volMetaFile = "vol-meta.json"

// volPauseState carries a stop's frozen mounts from before the CH pause to
// after the snapshot.
type volPauseState struct {
	sandboxID string
	mounts    []vold.MountInfo
	frozen    []vold.MountInfo
	// gates are the stopped mounts' pull gates, held through the snapshot.
	gates []func()
	// notFrozen are read/write mounts whose guest could not be frozen: no
	// commit holds what the memory image expects of them.
	notFrozen map[string]bool
}

// volSandboxMounts lists the sandbox's open mounts. A sandbox this agent
// never opened a device for is answered without asking the daemon.
func volSandboxMounts(sandboxID string) []vold.MountInfo {
	ms, _ := volSandboxMountsErr(sandboxID)
	return ms
}

// volMountsOnDisk lists the open mounts of a sandbox from the daemon's
// durable state (data/vol/mounts/<mount>/<gen>/state.json), for a stop that
// finds no daemon to ask: it reads files only. A state that cannot be read does not say
// whose it is; the device node in the sandbox's jail does.
func volMountsOnDisk(sandboxID string) (ms []vold.MountInfo) {
	unread := volEachStateOnDisk(func(b []byte) error {
		var mi vold.MountInfo
		if err := json.Unmarshal(b, &mi); err != nil {
			return err
		}
		if mi.SandboxID == sandboxID && !mi.Closed && mi.MountID != "" {
			ms = append(ms, mi)
		}
		return nil
	})
	if len(unread) > 0 {
		for _, node := range volNodes(sandboxID) {
			id, gen, _ := strings.Cut(node, ".g")
			state := filepath.Join(volDataDir(), "mounts", id, "g"+gen, "state.json")
			if slices.ContainsFunc(unread, func(p string) bool { return p == state || strings.HasPrefix(state, p+"/") }) {
				mi := vold.MountInfo{}
				mi.MountID, mi.SandboxID = id, sandboxID
				mi.Generation, _ = strconv.Atoi(gen)
				ms = append(ms, mi)
			}
		}
	}
	sort.Slice(ms, func(i, j int) bool { return ms[i].MountPath < ms[j].MountPath })
	return ms
}

// volTeardownMounts is what a teardown has to commit, hold and close: the open
// mounts of the sandbox. c is nil when no daemon says which they are; the list is
// then the one on its disk. For a sandbox without volumes nobody is asked.
func volTeardownMounts(sandboxID string, daemonWait time.Duration) (c *vold.Client, ms []vold.MountInfo) {
	if !volMayHaveMounts(sandboxID) {
		return nil, nil
	}
	ms, err := volSandboxMountsWithin(sandboxID, daemonWait)
	if err != nil {
		return nil, volMountsOnDisk(sandboxID)
	}
	return volClient(), ms
}

// volSandboxMountsErr is volSandboxMounts that tells a sandbox with no mounts
// (nil, nil) from a daemon that could not be asked (errVolUnavailable, or the
// listing's error).
func volSandboxMountsErr(sandboxID string) ([]vold.MountInfo, error) {
	return volSandboxMountsWithin(sandboxID, volWaitStop)
}

// volSandboxMountsWithin is volSandboxMountsErr with its own bound for a daemon
// that is still coming up.
func volSandboxMountsWithin(sandboxID string, daemonWait time.Duration) ([]vold.MountInfo, error) {
	mark, known := volKnownMark(sandboxID)
	if !known {
		return nil, nil
	}
	c := volClientWait(context.Background(), sandboxID, daemonWait)
	if c == nil {
		return nil, errVolUnavailable
	}
	ctx, cancel := context.WithTimeout(context.Background(), volListTimeout())
	defer cancel()
	ms, err := c.Mounts(ctx, sandboxID)
	if err != nil {
		volDaemonSlow.Store(true)
		log.Printf("[host-agent] %s: list volume mounts: %v", sandboxID, err)
		return nil, err
	}
	volDaemonSlow.Store(false)
	if len(ms) == 0 {
		volForget(sandboxID, mark)
	}
	out := ms[:0]
	for _, m := range ms {
		if !m.Closed {
			out = append(out, m)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].MountPath < out[j].MountPath })
	return out, nil
}

// volQuiesceForPause freezes every read/write mount's filesystem and switches
// its epoch, holding the freeze through the CH pause and snapshot. A read-only
// view is frozen too (its device takes writes), without an epoch.
//
// Every mount's gates are taken before any mount is frozen, and the freezes
// then run back to back. A pause freeze lasts only PauseFreezeHold: frozen
// first and then left waiting behind a later mount's pull (up to
// volStopGateWait per gate), a mount could thaw before the CH pause, and the
// writes it took after that were in the memory image and in no commit.
func volQuiesceForPause(sandboxID string) *volPauseState {
	ms, err := volSandboxMountsErr(sandboxID)
	c := volClient()
	if err != nil {
		// No daemon to freeze them: the memory image cannot be paired with
		// any commit of them (notFrozen, below), and they are reported
		// unflushed, never left out as if the sandbox had none.
		c = nil
		ms = volMountsOnDisk(sandboxID)
	}
	s := &volPauseState{sandboxID: sandboxID, mounts: ms, notFrozen: map[string]bool{}}
	var ready []int
	for i := range s.mounts {
		m := s.mounts[i]
		if m.ReadOnly && !m.View {
			continue
		}
		if c == nil {
			s.notFrozen[m.MountID] = true
			continue
		}
		// No pull may be under way across the snapshot: one cut between its
		// guest unmount and remount left a memory image with the volume
		// unmounted, and every resume of it ran on with the guest writing
		// into an empty directory while the mount read as mounted.
		if !m.ReadOnly {
			// Nor a drive sync: one still writing head's files into the guest
			// when the freeze switched the epoch left copies in the stop's
			// commit it had not recorded, which then read as this mount's
			// own changes for good. The sync stops at its next chunk (or is
			// cut), and none starts until the snapshot is taken.
			opRelease, ok := volMountOpWithin(m.MountID, volStopGateWait, volStopSyncGrace)
			if !ok {
				log.Printf("[host-agent] %s: volume %s is mid-sync at stop; its memory image will not be resumed", sandboxID, m.MountID)
				s.notFrozen[m.MountID] = true
				continue
			}
			s.gates = append(s.gates, opRelease)
		}
		release, ok := volPullGateWithin(m.MountID, volStopGateWait)
		if !ok {
			log.Printf("[host-agent] %s: volume %s is mid-pull at stop; its memory image will not be resumed", sandboxID, m.MountID)
			s.notFrozen[m.MountID] = true
			continue
		}
		s.gates = append(s.gates, release)
		ready = append(ready, i)
	}
	for _, i := range ready {
		m := s.mounts[i]
		// The pull a gate waited for (a resume's catch-up, typically) moved
		// the mount to its next generation: freezing the one listed before
		// the wait found no such mount, and the memory image was thrown away.
		if cur, ok := volCurrentMount(c, m); ok {
			m = cur
			s.mounts[i] = cur
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		frozen, err := c.Freeze(ctx, m.MountID, m.Generation)
		cancel()
		if err != nil || !frozen {
			log.Printf("[host-agent] %s: volume %s could not be frozen for stop (%v); its memory image will not be resumed", sandboxID, m.MountID, err)
			s.notFrozen[m.MountID] = true
			continue
		}
		s.frozen = append(s.frozen, m)
	}
	return s
}

// volCurrentMount is m as vold has it now (its current generation).
func volCurrentMount(c *vold.Client, m vold.MountInfo) (vold.MountInfo, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cur, err := c.Mount(ctx, m.MountID, 0)
	if err != nil || cur.Closed || cur.SandboxID != m.SandboxID {
		return m, false
	}
	return cur, true
}

// volStopGateWait bounds how long a stop waits for a mount's pull.
var volStopGateWait = 20 * time.Second

// volStopSyncGrace is how long a stop lets a running drive sync reach its
// next chunk before cancelling it.
var volStopSyncGrace = 3 * time.Second

// release lets pulls of the stopped mounts run again, once the
// snapshot is taken or the stop abandoned.
func (s *volPauseState) release() {
	if s == nil {
		return
	}
	for _, r := range s.gates {
		r()
	}
	s.gates = nil
}

// thaw undoes the freeze when the stop is abandoned and the guest runs on.
func (s *volPauseState) thaw() {
	if s == nil {
		return
	}
	c := volClient()
	for _, m := range s.frozen {
		if c == nil {
			break
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		if err := c.Thaw(ctx, m.MountID, m.Generation); err != nil {
			log.Printf("[host-agent] %s: thaw volume %s: %v (the guest watchdog thaws it)", s.sandboxID, m.MountID, err)
		}
		cancel()
	}
	s.frozen = nil
}

// finish runs after the snapshot, with the VM down: the final commit of every
// frozen epoch, vol-meta.json for the resume, and the devices closed. The
// mounts finish side by side, their final commits within volTeardownBudget. A
// mount whose final commit failed or did not land in time keeps its overlays
// (same-host resume reopens them) and is reported unflushed.
func (s *volPauseState) finish(snapDir string) []map[string]any {
	if s == nil || len(s.mounts) == 0 {
		return nil
	}
	c := volClient()
	metas := make([]volMeta, len(s.mounts))
	report := make([]map[string]any, len(s.mounts))
	flushCtx, flushCancel := context.WithTimeout(context.Background(), stopStep(s.sandboxID, volTeardownBudget, volCloseWait, volCommitFloor))
	defer flushCancel()
	volEachMount(s.mounts, func(i int, m vold.MountInfo) {
		portable := true
		flushed := true
		ref := m.BaseRef
		if !m.ReadOnly && c == nil {
			// No daemon to flush it: its writes wait on disk for the next one.
			portable, flushed = false, false
		}
		if !m.ReadOnly && c != nil {
			res, err := c.Flush(flushCtx, m.MountID, m.Generation)
			if err != nil {
				portable, flushed = false, false
				log.Printf("[host-agent] %s: final commit of %s at stop: %v", s.sandboxID, m.MountID, err)
			} else if res.Ref != nil {
				ref = *res.Ref
			}
			if err == nil && !s.notFrozen[m.MountID] {
				var late bool
				ref, late = s.commitLateWrites(c, m, ref)
				if late {
					portable = false
				}
			}
		}
		if m.View {
			// The memory image holds the view's filesystem as its overlay
			// has it: the overlay stays here, and only this host resumes it.
			portable = false
		}
		var cr vold.CloseResult
		dirty, end := m.DirtyBytes, volCloseDone
		if c != nil {
			cr, end = volCloseMount(c, s.sandboxID, m.MountID, m.Generation, false, m.View, stopStep(s.sandboxID, volCloseWait, 0, volCloseFloor))
			if cr.DirtyBytes > 0 {
				dirty = cr.DirtyBytes
			}
			if !m.ReadOnly {
				// The close has the last word on what is left to save. A commit
				// the stop gave up on runs on in vold: landed before the close,
				// the close retired the generation, and an unflushed report now
				// would never be cleared. And what the VM had under way may have
				// landed after the commit that was the last.
				flushed = end == volCloseGone || end == volCloseDone && cr.Flushed
				portable = portable && flushed
			}
		}
		dropped := cr.Dropped
		vm := vold.VolMount{MountID: m.MountID, VolumeID: m.VolumeID, OrgID: m.OrgID, MountPath: m.MountPath,
			ReadOnly: m.ReadOnly, SubPath: m.SubPath, Generation: m.Generation, Commit: ref, BaseCommitID: ref.CommitID,
			Policy: m.Policy, View: m.View, Drive: m.Drive}
		// A mount the pause could not freeze took writes up to the CH pause
		// that no commit holds: the memory image cannot be paired with any
		// commit of it, here or anywhere (resume cold-boots).
		notFrozen := s.notFrozen[m.MountID]
		if dropped != "" {
			// The close dropped the writes no commit could save (a tree too
			// large to index): the memory image holds them, the volume does
			// not, so the resume cold-boots.
			notFrozen, flushed = true, true
		}
		if notFrozen {
			portable = false
		}
		metas[i] = volMeta{Mount: vm, DeviceID: m.Device.CHID, Serial: m.Device.Serial, Node: m.Device.NodePath,
			Commit: ref, ReadOnly: m.ReadOnly, Portable: portable, NotFrozen: notFrozen, View: m.View}
		report[i] = map[string]any{"mountId": m.MountID, "flushed": flushed, "commitId": ref.CommitID}
		// Unflushed only when data is still waiting: a mount that could not
		// be frozen but whose final commit landed is clean (its generation is
		// already retired), and only the memory image is unusable, which
		// vol-meta's NotFrozen says. Reported unflushed, the row stayed so
		// for good, refusing the volume's delete and paging.
		if dropped != "" {
			volReport(s.sandboxID, m.MountID, cr.DroppedReport(m.Generation))
		}
		if !flushed {
			why := "final commit at stop failed; retrying"
			if notFrozen {
				why = "final commit at stop failed (the guest filesystem could not be frozen either); retrying, and the sandbox resumes with a cold boot"
			}
			if end == volCloseOpen {
				why = volCloseUnanswered
			}
			volReport(s.sandboxID, m.MountID, vold.MountReport{State: "unflushed", Generation: m.Generation, DirtyBytes: dirty, Error: why})
		}
	})
	if b, err := json.MarshalIndent(metas, "", " "); err == nil {
		if err := os.WriteFile(filepath.Join(snapDir, volMetaFile), b, 0o644); err != nil {
			log.Printf("[host-agent] %s: write %s: %v", s.sandboxID, volMetaFile, err)
		}
	}
	return report
}

// commitLateWrites looks, with the VM down and every frozen epoch committed,
// for writes the device took after the pause froze m: a guest that thawed
// before the CH pause (its watchdog, or vold's hold timer) wrote on into the
// next epoch, and its memory image expects those blocks. Every unit counts,
// the superblock a thaw rewrites included: the device at ref is the frozen
// filesystem, not the one in guest memory. Such a mount's memory image is not
// portable (a resume that cannot reopen these overlays cold-boots), and its
// writes are committed now, without a freeze, so that commit is head before
// the stop completes and no later boot opens a head missing them. One not
// committed in time is left to the closed mount, whose close says so. It
// returns the ref the mount ends at, and whether it took late writes.
func (s *volPauseState) commitLateWrites(c *vold.Client, m vold.MountInfo, ref vold.CommitRef) (vold.CommitRef, bool) {
	within := func(d time.Duration) (context.Context, context.CancelFunc) {
		return context.WithTimeout(context.Background(), stopStep(s.sandboxID, d, volCloseFloor, time.Second))
	}
	ctx, cancel := within(10 * time.Second)
	cur, err := c.Mount(ctx, m.MountID, m.Generation)
	cancel()
	if err != nil {
		log.Printf("[host-agent] %s: volume %s after its final commit at stop: %v; its memory image is not portable", s.sandboxID, m.MountID, err)
		return ref, true
	}
	// The thaw's superblock bookkeeping counts too (NoiseBytes): the memory
	// image holds the superblock as the guest last wrote it.
	late := cur.DirtyBytes + cur.NoiseBytes
	if late == 0 {
		return ref, false
	}
	log.Printf("[host-agent] %s: volume %s took %d bytes after its pause freeze (thawed before the VM paused); its memory image is not portable, committing them", s.sandboxID, m.MountID, late)
	// The pause freeze still holds the mount's freeze lock, and a commit
	// takes no epoch while it does: it would answer at ref with the writes
	// still pending. So a thaw that failed leaves them to the closed mount.
	ctx, cancel = within(10 * time.Second)
	err = c.ThawStopped(ctx, m.MountID, m.Generation)
	cancel()
	if err != nil {
		log.Printf("[host-agent] %s: end the pause freeze of %s: %v; its late writes are left to the closed mount", s.sandboxID, m.MountID, err)
		return ref, true
	}
	ctx, cancel = within(volLateCommitWait)
	res, err := c.Commit(ctx, m.MountID, m.Generation, vold.CommitOpts{Reason: "final", NoFreeze: true})
	cancel()
	if err != nil {
		log.Printf("[host-agent] %s: commit of the writes %s took after its pause freeze: %v; overlay kept, retrying", s.sandboxID, m.MountID, err)
		return ref, true
	}
	if res.Ref != nil {
		ref = *res.Ref
	}
	return ref, true
}

// volLateCommitWait bounds how long a stop waits for the commit of a mount's
// late writes. One still running is finished by the closed mount, which
// clears the unflushed report when it lands; the stop does not wait it out.
var volLateCommitWait = 20 * time.Second

// volTeardownBudget bounds the final commits of a teardown, all of a
// sandbox's mounts together: they run side by side, and nothing behind them
// (the VM's teardown, the close) waits for them longer than this. A commit
// still running when it is spent is no longer waited for: the close keeps its
// mount's overlays, durable, and the closed mount commits them (reported
// unflushed until it lands, across restarts of the agent, the daemon and the
// host). One after another, 90 s each, two mounts of an unanswering guest
// kept a stale-reaped VM up for 42 s, and an uncommittable mount held a stop
// for 67 s.
var volTeardownBudget = 45 * time.Second

// volCloseWait bounds each mount's close. A close never waits on the object
// store: it stops the device and makes the overlays durable.
var volCloseWait = 30 * time.Second

// volEachMount runs fn for every mount at once and returns when all are done.
func volEachMount(ms []vold.MountInfo, fn func(i int, m vold.MountInfo)) {
	var wg sync.WaitGroup
	for i, m := range ms {
		wg.Add(1)
		go func() {
			defer wg.Done()
			fn(i, m)
		}()
	}
	wg.Wait()
}

// volFinalCommit is the final commit of a stop that keeps no memory image,
// and of a delete. With the guest alive it freezes; otherwise the epoch is
// crash-consistent and the journal is replayed in userspace. The mounts commit
// side by side within volTeardownBudget. It returns the mounts whose commit
// failed or did not land in time: they keep their overlays and keep retrying.
func volFinalCommit(sandboxID string, guestAlive bool) map[string]bool {
	c, ms := volTeardownMounts(sandboxID, volWaitStop)
	return volCommitMounts(c, sandboxID, ms, guestAlive, stopStep(sandboxID, volTeardownBudget, vmEndFloor+volCloseWait, volCommitFloor))
}

// volFinalCommitWithin is volFinalCommit with its own bounds: daemonWait for a
// daemon that is still coming up, budget for the commits. The hung-guest stop
// (guest_liveness.go) gives it what is left of its total budget.
func volFinalCommitWithin(sandboxID string, guestAlive bool, budget, daemonWait time.Duration) map[string]bool {
	c, ms := volTeardownMounts(sandboxID, daemonWait)
	return volCommitMounts(c, sandboxID, ms, guestAlive, budget)
}

// volCommitMounts is the final commit of these mounts. Without a daemon (c nil)
// every read/write one keeps its overlay and is failed, never read as committed.
func volCommitMounts(c *vold.Client, sandboxID string, ms []vold.MountInfo, guestAlive bool, budget time.Duration) map[string]bool {
	ctx, cancel := context.WithTimeout(context.Background(), budget)
	defer cancel()
	var mu sync.Mutex
	failed := map[string]bool{}
	volEachMount(ms, func(_ int, m vold.MountInfo) {
		if m.ReadOnly {
			return
		}
		var err error = errVolUnavailable
		if c != nil {
			_, err = c.Commit(ctx, m.MountID, m.Generation, vold.CommitOpts{Reason: "final", NoFreeze: !guestAlive})
		}
		if err != nil {
			mu.Lock()
			failed[m.MountID] = true
			mu.Unlock()
			log.Printf("[host-agent] %s: final commit of %s: %v; overlay kept, retrying", sandboxID, m.MountID, err)
		}
	})
	return failed
}

// volHoldForTeardown holds the commits of a sandbox's read/write mounts from
// their final commit until their devices close, for a teardown that stops the
// VM next. Between the two a mount is still open, and a commit it started
// (the cadence, a flush, a stale reap's) found the guest gone: its sync and
// freeze waited on a vsock that no longer answers, then thawed, seconds per
// try, and the close behind it stalled with the mount still read as saving
// (volume_flushing). Held, it starts none; once closed it commits whatever
// the guest wrote after the final commit, without a freeze (a closed mount is
// never held), so nothing is lost. A hold outlives a teardown that stops
// short by at most vold.MaxHold.
func volHoldForTeardown(sandboxID string) {
	c, ms := volTeardownMounts(sandboxID, volWaitStop)
	if c == nil {
		return
	}
	volEachMount(ms, func(_ int, m vold.MountInfo) {
		if m.ReadOnly {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		if err := c.HoldAs(ctx, m.MountID, m.Generation, "teardown:"+sandboxID, vold.MaxHold); err != nil {
			log.Printf("[host-agent] %s: hold commits of %s for the teardown: %v", sandboxID, m.MountID, err)
		}
		cancel()
	})
}

// volCloseAll closes every device of a sandbox whose VM is down (volCloseMounts).
// It returns the mounts it left unflushed: sandbox.delete's completion carries
// them (volUnflushed), so the CP marks those rows unflushed before it ends the
// sandbox's mounts even when the report was lost.
//
// It asks for the VM itself, whatever its caller knows. A volume that is closed under a
// VM can be opened by the next one while the first still writes.
func volCloseAll(sandboxID string, orphan bool) []volUnflushedMount {
	c, ms := volTeardownMounts(sandboxID, volWaitStop)
	if vmMayRun(sandboxID) {
		log.Printf("[host-agent] %s: a VM of it may still run; its %d open volume mount(s) stay open", sandboxID, len(ms))
		return volTellHeld(sandboxID, ms, volHeldByVM)
	}
	// The runner cache relay socket goes with the VM (runner_cache_relay.go).
	rcRelayStop(sandboxID)
	// Node shares: the VM is down, so its socket goes. A stopped or paused
	// sandbox keeps its sessions (a memory resume here resumes them); a gone
	// one ends them and leaves the registry.
	if orphan {
		volShareDropSandbox(sandboxID)
	} else {
		volShareStopListener(sandboxID)
	}
	unflushed := volCloseMounts(c, sandboxID, ms, orphan)
	if orphan && c != nil {
		// The sandbox is gone: a read-only view kept closed for its memory
		// resume never will be.
		ctx, cancel := context.WithTimeout(context.Background(), volListTimeout())
		if ms, err := c.Mounts(ctx, sandboxID); err == nil {
			for _, m := range ms {
				if m.Closed && m.View {
					_, _ = c.Close(ctx, m.MountID, m.Generation, true, false)
				}
				if m.ReadOnly {
					volViewLogForget(m.MountID)
				}
			}
		}
		cancel()
	}
	volStopHelperListener(sandboxID)
	return unflushed
}

// volStopListeners closes the sockets that a VM had here, for one whose end is
// followed (vm_end.go). Its node share sessions stay, as at any stop.
func volStopListeners(sandboxID string) {
	rcRelayStop(sandboxID)
	volShareStopListener(sandboxID)
	volStopHelperListener(sandboxID)
}

// volCloseMounts closes these devices of a sandbox whose VM is down, side by
// side, and reports each: unmounted, or unflushed while it is dirty (it keeps
// retrying its commit) or its close has no answer. That their VM has ended is for
// whoever made the list to know. orphan marks one whose sandbox
// is gone, so the retry goes through the merge path. It returns those reported
// unflushed.
func volCloseMounts(c *vold.Client, sandboxID string, ms []vold.MountInfo, orphan bool) (unflushed []volUnflushedMount) {
	if c == nil {
		// No daemon to close them: what they hold on disk is unflushed (the
		// next daemon commits it), never "nothing to do".
		return volTellHeld(sandboxID, ms, "volume daemon unavailable at the close; its writes wait on disk")
	}
	// A read-only view keeps its overlay for a memory image that can still be resumed.
	memory, _ := stopMemorySaved(jailDirFor(sandboxID))
	var mu sync.Mutex
	within := stopStep(sandboxID, volCloseWait, 0, volCloseFloor)
	volEachMount(ms, func(_ int, m vold.MountInfo) {
		cr, end := volCloseMount(c, sandboxID, m.MountID, m.Generation, orphan, memory && m.View, within)
		volLogSettleForget(m.MountID)
		if end == volCloseDone {
			volSyncedForget(m.MountID)
		}
		if cr.Dropped != "" {
			volReport(sandboxID, m.MountID, cr.DroppedReport(m.Generation))
			return
		}
		// The generation rides along: a boot that already re-pointed the
		// mount at the next one (restore_from_backup on this host) must not
		// read this close as its own and park.
		if m.ReadOnly || end == volCloseDone && cr.Flushed {
			volReport(sandboxID, m.MountID, vold.MountReport{State: "unmounted", Generation: m.Generation})
			return
		}
		u := volUnflushedMount{MountID: m.MountID, Generation: m.Generation, SandboxID: sandboxID, DirtyBytes: m.DirtyBytes,
			Closed: true, Error: "final commit failed; retrying"}
		switch end {
		case volCloseGone:
			return
		case volCloseOpen:
			u.Closed, u.Error = false, volCloseUnanswered
		}
		mu.Lock()
		unflushed = append(unflushed, u)
		mu.Unlock()
		volReport(sandboxID, m.MountID, vold.MountReport{State: "unflushed", Generation: m.Generation, DirtyBytes: u.DirtyBytes, Error: u.Error})
	})
	sort.Slice(unflushed, func(i, j int) bool { return unflushed[i].MountID < unflushed[j].MountID })
	return unflushed
}

// volCloseEnd is what a close is known to have come to.
type volCloseEnd int

const (
	volCloseDone    volCloseEnd = iota // the daemon says that it is closed
	volCloseGone                       // the daemon does not have it any more, and reports how it ended
	volClosePending                    // it is, with writes that the daemon still saves
	volCloseOpen                       // no answer: it may still be open
)

const volCloseUnanswered = "its close has no answer yet, it may still be open; trying again"

// volCloseMount closes one mount and says what came of it. The daemon's answer is
// the only proof that a VM no longer reaches the volume, whatever became of the
// VM: before it, the daemon has taken the device away, and every request the VM had
// under way has landed or failed.
//
// A close that fails (it timed out, most often: a device slow to stop under a
// wedged VM) can still have been carried out. The daemon finished it after this
// caller gave up, or had already retired the mount, and reports how the mount ended
// itself: reported unflushed from here, the row stayed unflushed for good with
// nothing left on the host to end it, and refused every new writer of the volume
// (prod 2026-10-29, three mounts for over an hour).
func volCloseMount(c *vold.Client, sandboxID, mountID string, gen int, orphan, keepView bool, within time.Duration) (cr vold.CloseResult, end volCloseEnd) {
	ctx, cancel := context.WithTimeout(context.Background(), within)
	defer cancel()
	var err error
	if keepView {
		cr.Flushed, err = c.CloseStoppedForResume(ctx, mountID, gen)
	} else {
		cr, err = c.CloseFull(ctx, mountID, gen, false, orphan, true)
	}
	return volCloseEndOf(ctx, c, sandboxID, mountID, gen, cr, err)
}

// volCloseEndOf is what came of a close that was answered cr and err within ctx.
func volCloseEndOf(ctx context.Context, c *vold.Client, sandboxID, mountID string, gen int, cr vold.CloseResult, err error) (vold.CloseResult, volCloseEnd) {
	if err == nil {
		return cr, volCloseDone
	}
	log.Printf("[host-agent] %s: close %s/g%d: %v", sandboxID, mountID, gen, err)
	lctx, lcancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer lcancel()
	var answer *vold.CodedError
	switch now, lerr := c.Mount(lctx, mountID, gen); {
	case lerr == nil && now.Closed:
		return cr, volClosePending
	case !errors.Is(lerr, vold.ErrNotFound):
		return cr, volCloseOpen
	case errors.As(err, &answer) && answer.Code == "commit_failed":
		// Closed and settled, only its device did not stop as it should. The daemon has
		// given that answer to this caller, and reports nothing.
		cr.Flushed = true
		return cr, volCloseDone
	}
	// Ended before this close or after this caller gave up, or a daemon that died in the
	// close has not come back with it: with its writes lost, perhaps.
	log.Printf("[host-agent] %s: close %s: the daemon no longer holds it; its end is the daemon's report", sandboxID, mountID)
	return cr, volCloseGone
}

// volFinalCommitAndClose commits and closes what a VM had open that is down already. Its
// sandbox can be stopped and started again meanwhile: only the mounts of this one list go,
// what the next VM opens is its own.
func volFinalCommitAndClose(sandboxID string) {
	c, ms := volTeardownMounts(sandboxID, volWaitStop)
	if vmMayRun(sandboxID) {
		// The next one runs already, and nothing here says which of these it has.
		log.Printf("[host-agent] %s: its next VM runs; what the last one left open closes after it", sandboxID)
		return
	}
	volStopListeners(sandboxID)
	volCommitMounts(c, sandboxID, ms, false, stopStep(sandboxID, volTeardownBudget, vmEndFloor+volCloseWait, volCommitFloor))
	volCloseMounts(c, sandboxID, ms, false)
}

// volReaping holds the sandboxes whose stale reap is running, staleReapSlots
// how many run at once.
var (
	volReaping     sync.Map
	staleReapSlots = make(chan struct{}, 16)
)

// volReapStaleVM is reapStaleVM for the heartbeat's stale list, with what every
// other path that stops a guest runs first: the final commit of its volumes,
// and for a guest with GPUs the sync of a normal stop. A sandbox the control
// plane no longer places here was deleted (and its delete deferred behind other
// work) or moved to another host (restore_from_backup), and one with GPUs may
// only be stopped, its disk kept for the next start: killed bare, its guest's
// last writes died with it, and its devices stayed open with nothing left to
// close them.
//
// It runs off the heartbeat, once per sandbox however often the list repeats
// it. The guest, the volume daemon and the kill each take their time, and a VM
// whose disk does not answer takes a minute (chReapTimeout): five of those in a
// row on the beat are five silent minutes, and then the control plane gives the
// host up with every sandbox on it. One that finds no slot free is left for the
// next beat, which names it again.
func volReapStaleVM(sandboxID string, reported reportedVM) {
	if _, running := volReaping.LoadOrStore(sandboxID, true); running {
		return
	}
	select {
	case staleReapSlots <- struct{}{}:
	default:
		volReaping.Delete(sandboxID)
		return
	}
	go func() {
		defer guard("staleReap")
		defer volReaping.Delete(sandboxID)
		defer func() { <-staleReapSlots }()
		volReapFenced(sandboxID, reported)
	}()
}

// volReapFenced does the reap under the sandbox's lifecycle fence, to the last
// volume closed. A command that came before the kill has the sandbox: its VM
// is left alone with its volumes open. One that comes later waits for the fence
// and finds no VM.
func volReapFenced(sandboxID string, reported reportedVM) {
	unlock, ok := staleReapFence(sandboxID)
	if !ok {
		return
	}
	defer unlock()
	if !stillStale(sandboxID, reported) {
		log.Printf("[host-agent] %s: booted or torn down before its stale reap; left as it is", sandboxID)
		return
	}
	mounts := len(volSandboxMounts(sandboxID)) > 0
	alive := reported.vm != nil || reported.pending != nil
	// A VM held for re-adoption does not say whether it has GPUs.
	if reported.pending != nil || alive && reported.vm.gpus > 0 {
		// A hung guest cannot sync or freeze: what reached its disk is kept. It
		// is asked now: the probe's record (guestHung) can be of a hang it is
		// over.
		if !guestPingQuick(sandboxID) && !guestPingQuick(sandboxID) {
			log.Printf("[host-agent] %s: its guest does not answer; stale reap without a sync", sandboxID)
			alive = false
		} else if _, err := guestExec(sandboxID, []string{"sh", "-c", "sync"}, 10*time.Second); err != nil {
			log.Printf("[host-agent] %s: sync before the stale reap: %v", sandboxID, err)
		}
	}
	if mounts {
		log.Printf("[host-agent] %s: committing its volumes before the stale reap", sandboxID)
		volFinalCommit(sandboxID, alive)
		if stillStale(sandboxID, reported) {
			volHoldForTeardown(sandboxID)
		}
	}
	if err := reapStaleVM(sandboxID, reported); err != nil {
		log.Printf("[host-agent] %s: not reaped, its volumes stay open: %v", sandboxID, err)
		return
	}
	if mounts {
		// Orphan: the head has moved on without this generation, so what is
		// left merges like any side commit.
		volCloseAll(sandboxID, true)
	}
}

// volResumeDaemonWait bounds how long a memory resume waits for a volume
// daemon that is not up (restarting, or still recovering its mounts) before
// it gives up the memory image and cold-boots.
var volResumeDaemonWait = 20 * time.Second

// volReopenRetryDelay spaces a memory resume's second try at a reopen.
var volReopenRetryDelay = 2 * time.Second

// volPrepareForRestore reopens every mount vol-meta.json names at the same
// node path before CH restores. It returns coldBoot=true, with why, when the
// memory image cannot be resumed with its volumes here: a mount's final
// commit failed on another host, the volume daemon is not up, or a reopen
// failed twice. The caller then cold-boots the kept disk instead, with whatever
// volumes that boot can open (volPrepareBootDegrading): a volume never fails
// the start.
func volPrepareForRestore(ctx context.Context, sandboxID, snapDir string) (coldBoot bool, why string) {
	// The guest's share relays redial the moment it runs again.
	volShareEnsureListener(sandboxID)
	var metas []volMeta
	b, rerr := os.ReadFile(filepath.Join(snapDir, volMetaFile))
	if rerr == nil {
		rerr = json.Unmarshal(b, &metas)
	}
	if rerr != nil && !os.IsNotExist(rerr) {
		return true, fmt.Sprintf("%s unreadable: %v", volMetaFile, rerr)
	}
	disks, err := volDisksIn(snapDir)
	if err != nil {
		return true, fmt.Sprintf("the memory image does not say which volumes' disks it holds: %v", err)
	}
	if left := disks.halfOut(); len(left) > 0 {
		return true, fmt.Sprintf("the memory image holds disks (%s) of volumes that were detached and that its guest had not let go", strings.Join(left, ","))
	}
	// A stop that died between the memory snapshot and its volumes' finish (a
	// host-agent crash), that could not list every mount, or that came while the
	// hypervisor kept the disk of a closed mount (volCmdUnmount), leaves an image
	// whose VM config holds volume devices that nothing here says how to
	// reopen: restored, CH exits on the missing device nodes and the start
	// fails. It boots cold instead.
	if devs := volDevicesNotNamed(disks, metas); len(devs) > 0 {
		return true, fmt.Sprintf("the memory image holds volume devices (%s) that %s does not name: its stop did not finish, or they were being detached", strings.Join(devs, ","), volMetaFile)
	}
	if len(metas) == 0 {
		return false, ""
	}
	c := volClientWait(ctx, sandboxID, volWaitStart)
	if c == nil {
		c = volAwaitNextDaemon(ctx, 0, volResumeDaemonWait)
	}
	if c == nil {
		return true, "the volume daemon is not available on this host"
	}
	volNoteSandbox(sandboxID)
	// Mounts reopened before one refused are closed again, never discarded:
	// a reopened generation may carry overlays still waiting for S3.
	closeOpened := func(opened []vold.VolMount) {
		for _, o := range opened {
			_, _ = c.CloseStopped(context.Background(), o.MountID, o.Generation, false)
		}
	}
	const elsewhere = "a volume mount's final commit never landed and its overlay is on another host"
	// The checks that need no daemon come first, so a mount that cannot be
	// restored here sends the start to a cold boot before anything is opened.
	specs := make([]vold.MountSpec, len(metas))
	for i, m := range metas {
		if m.NotFrozen && (!m.ReadOnly || m.View) {
			return true, fmt.Sprintf("volume mount %s was not frozen with the memory image", m.Mount.MountID)
		}
		spec := volSpec(sandboxID, m.Mount)
		spec.Restore = true
		// The volume converted to format 2 while the sandbox was stopped:
		// the start says so, the stop's meta does not. A root disk keeps its
		// format until its next generation (its format 2 policy differs in
		// more than the format).
		if f := volStartFormat(sandboxID, m.Mount.MountID); f > spec.Policy.Format && !m.Mount.Root && m.Mount.MountPath != "/" {
			spec.Policy.Format = f
		}
		if !m.Portable {
			// Only this host's overlays can restore it.
			if _, err := os.Stat(filepath.Join(volDataDir(), "mounts", m.Mount.MountID, fmt.Sprintf("g%d", m.Mount.Generation), "state.json")); err != nil {
				return true, elsewhere
			}
			// And they must still be there when the daemon opens it: the
			// generation may finish draining and retire in between. Opened
			// afresh from vol-meta's commit (the one from before the failed
			// final commit) the device would lack the writes the guest's RAM
			// holds, and its next commit writes that mix back (a file whose
			// inode survived but whose data reads as zeros, seen on the rig).
			spec.Reopen = true
		}
		specs[i] = spec
	}
	// The first mount reopens alone: a start that has to go cold, or a daemon
	// that refuses, shows on it before anything else is opened. The rest then
	// reopen at once: each is its own generation and device, and a reopen is
	// mostly the read of its base map, so N mounts cost two reopens, not N.
	// A mount that did not come back leaves why (the start then cold-boots).
	type reopened struct {
		opened bool
		why    string
	}
	res := make([]reopened, len(metas))
	reopen := func(i int) {
		m := metas[i]
		cl := c
		mi, err := volOpen(ctx, cl, specs[i])
		var ce *vold.CodedError
		gone := errors.As(err, &ce) && (ce.Code == vold.ErrNotRestorable.Code || ce.Code == "generation_gone")
		if err != nil && !gone && ctx.Err() == nil {
			// Once more before the memory image is given up: an error of the
			// moment (a daemon restart, an I/O error) must not cost the guest
			// its memory.
			log.Printf("[host-agent] %s: reopen volume mount %s: %v; trying once more", sandboxID, m.Mount.MountID, err)
			select {
			case <-ctx.Done():
			case <-time.After(volReopenRetryDelay):
			}
			if next := volClient(); next != nil {
				cl = next
			}
			mi, err = volOpen(ctx, cl, specs[i])
			gone = errors.As(err, &ce) && (ce.Code == vold.ErrNotRestorable.Code || ce.Code == "generation_gone")
		}
		if err != nil {
			if gone {
				res[i].why = elsewhere
			} else {
				res[i].why = fmt.Sprintf("reopen volume mount %s: %v", m.Mount.MountID, err)
			}
			return
		}
		res[i].opened = true
		if mi.Device.NodePath != m.Node {
			log.Printf("[host-agent] %s: volume node moved %s -> %s", sandboxID, m.Node, mi.Device.NodePath)
		}
		if err := volEnsureNode(mi.Device); err != nil {
			res[i].why = fmt.Sprintf("volume mount %s: %v", m.Mount.MountID, err)
			return
		}
		if !m.ReadOnly {
			// Copies a drive sync wrote and the stop cut off before it
			// reported them are recorded again before the guest runs: the
			// mount's first commit after the resume would otherwise carry
			// them as its own changes, and the sync then keeps them as the
			// mount's work for good (files of a tree another mount moved
			// away stayed on this one).
			volLoadSyncState(m.Mount.MountID)
			volReadopt(ctx, cl, m.Mount.MountID, mi.Generation)
		}
	}
	var wg sync.WaitGroup
	reopen(0)
	if res[0].why != "" {
		metas = metas[:1]
		res = res[:1]
	}
	for i := 1; i < len(metas) && len(res) == len(metas); i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			reopen(i)
		}()
	}
	wg.Wait()
	// The first mount in order that did not come back decides, as it did when
	// they opened one after another.
	for _, r := range res {
		if r.why == "" {
			continue
		}
		// Every mount that reopened goes back, a mount whose node could not
		// be made included: nothing is left open for a start that goes cold.
		var back []vold.VolMount
		for j, o := range res {
			if o.opened {
				back = append(back, metas[j].Mount)
			}
		}
		closeOpened(back)
		return true, r.why
	}
	volEnsureHelperListener(sandboxID)
	return false, ""
}

// volDevicesNotNamed lists the volumes' disks that a memory image's config names
// (vold.DeviceNames) and metas does not.
func volDevicesNotNamed(disks volDisks, metas []volMeta) []string {
	named := maps.Clone(disks.named)
	for _, m := range metas {
		id, _, _ := vold.DeviceNames(m.Mount.MountID, m.Mount.Generation, "")
		delete(named, id)
	}
	return slices.Sorted(maps.Keys(named))
}

// volReadMetas reads the vol-meta.json of a memory image (nil without one).
func volReadMetas(snapDir string) []volMeta {
	b, err := os.ReadFile(filepath.Join(snapDir, volMetaFile))
	if err != nil {
		return nil
	}
	var metas []volMeta
	if json.Unmarshal(b, &metas) != nil {
		return nil
	}
	return metas
}

// volPreThawFn thaws one volume in the guest (replaced in tests).
var volPreThawFn = func(ctx context.Context, sandboxID, serial string) error {
	return volGuest{}.Thaw(ctx, sandboxID, serial)
}

// volThawBeforeMountCheck thaws each volume the stop froze before
// volEnsureMountedAfterRestore asks the guest to mount it again. A guest agent
// built between #1784 and #1912 grows an already-mounted volume's filesystem on
// vol_mount, and that ioctl waits out the freeze: both mount attempts timed out
// and the resume took ~45 s (prod 2026-10-29: 80 of 433 memory resumes, 27
// sandboxes). A memory resume keeps the agent its image carries, so those
// guests never pick up the fix.
//
// The root disk stays frozen until the mount check passes, so a volume that is
// missing still cannot have its writes land in the empty directory beneath it.
// A volume with another volume mounted beneath it stays frozen for the same
// reason, and so does a root mount. A failed thaw costs only the wait it was
// meant to save; volAfterRestore thaws every volume again.
func volThawBeforeMountCheck(sandboxID, snapDir string, together bool) {
	metas := volReadMetas(snapDir)
	// Each volume is its own device and its own guest request, so they thaw
	// together: with N volumes the resume waits for the slowest, not the sum.
	volEachN(together, len(metas), func(i int) {
		m := metas[i]
		if m.Serial == "" || m.Mount.Root || (m.ReadOnly && !m.View) || volHasMountBeneath(m, metas) {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		if err := volPreThawFn(ctx, sandboxID, m.Serial); err != nil {
			log.Printf("[host-agent] %s: thaw volume %s before the mount check: %v", sandboxID, m.Mount.MountID, err)
		}
		cancel()
	})
}

// volEachN runs fn(0..n-1), at once when together and one after another in
// order otherwise, and returns when every call has.
func volEachN(together bool, n int, fn func(i int)) {
	if !together || n < 2 {
		for i := range n {
			fn(i)
		}
		return
	}
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			fn(i)
		}()
	}
	wg.Wait()
}

// volResumeCapsFn is the read-only caps probe of a resume (replaced in tests):
// the agent's own answer, never the upgrade or swap volEnsureGuestSupport may
// run. A resume keeps the agent its memory image carries and must not pay for
// moving it, least of all while the root disk is still frozen.
var volResumeCapsFn = func(ctx context.Context, sandboxID string) ([]string, error) {
	return volGuest{}.nativeCaps(ctx, sandboxID)
}

// volResumeTogether reports whether a resume may ask the guest about its
// volumes at the same moment. Not when one mounts beneath another or at the
// same path (the outer must be in place before the inner, as the image has
// them in order), and not unless the guest's own agent answered with the
// volume verbs: a guest served through exec (each call may stage the host's
// agent at the same path in the guest), one with no volume verbs, one that
// cannot be asked, and one whose answer is unknown are all served one at a
// time. It asks once, and the caller passes the answer to every step of the
// resume.
func volResumeTogether(sandboxID string, metas []volMeta) bool {
	var vols []volMeta
	for _, m := range metas {
		if m.Serial != "" && !m.Mount.Root {
			vols = append(vols, m)
		}
	}
	if len(vols) < 2 {
		return false
	}
	for _, m := range vols {
		if volHasMountBeneath(m, vols) {
			return false
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	caps, err := volResumeCapsFn(ctx, sandboxID)
	return err == nil && slices.Contains(caps, vold.GuestCap) && !slices.Contains(caps, volExecCap)
}

// volHasMountBeneath reports whether another volume in metas mounts below m.
func volHasMountBeneath(m volMeta, metas []volMeta) bool {
	parent := strings.TrimSuffix(filepath.Clean(m.Mount.MountPath), "/") + "/"
	for _, o := range metas {
		op := filepath.Clean(o.Mount.MountPath)
		if o.Serial != m.Serial && (op+"/" == parent || strings.HasPrefix(op, parent)) {
			return true
		}
	}
	return false
}

// volEnsureMountedAfterRestore checks, before the guest's root disk is
// thawed, that every volume the memory image carries is still mounted where it
// belongs, and mounts it again if not. The image is trusted to have it, but a
// guest that lost it (an older stop cut a pull mid-way) would run on writing
// into an empty directory on its root disk. vol_mount is a no-op when the
// volume is already mounted where asked. An error means a volume is not
// mounted: the caller must not let the guest run.
func volEnsureMountedAfterRestore(sandboxID, snapDir string, together bool) error {
	metas := volReadMetas(snapDir)
	errs := make([]error, len(metas))
	volEachN(together, len(metas), func(i int) {
		m := metas[i]
		if m.Serial == "" {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		_, err := volGuestMount(ctx, sandboxID, vold.GuestMountReq{Serial: m.Serial, MountPath: m.Mount.MountPath,
			ReadOnly: m.ReadOnly, View: m.ReadOnly && m.View})
		cancel()
		errs[i] = err
	})
	for i, err := range errs {
		if err != nil {
			m := metas[i]
			log.Printf("[host-agent] %s: volume %s is not mounted after resume and could not be mounted again: %v", sandboxID, m.Mount.MountID, err)
			return &vold.CodedError{Code: volMountFailed, Msg: fmt.Sprintf("the volume for %s is not mounted after the resume and could not be mounted again: %v", m.Mount.MountPath, err)}
		}
	}
	return nil
}

// volAfterRestore thaws what the pause froze. The guest's own watchdog may
// have thawed it already; the verb is idempotent.
func volAfterRestore(sandboxID, snapDir string, together bool) {
	// Node shares resume on their own (their sessions outlived the VM); a
	// relay that gave up meanwhile is mounted again. Either way each is
	// reported mounted (the start left its row pending).
	if len(volSharesOf(sandboxID)) > 0 {
		volShareBackground(func() { volShareRemountAndReport(sandboxID) })
	}
	b, err := os.ReadFile(filepath.Join(snapDir, volMetaFile))
	if err != nil {
		return
	}
	var metas []volMeta
	if json.Unmarshal(b, &metas) != nil {
		return
	}
	// Each mount is thawed; the guest can take the thaws together when
	// together (from volResumeTogether). A mount's report went out while the
	// image restored (volReportResumeWhileRestoring), unless it rides the
	// completion; the resume returns only once every one has landed.
	volEachN(together, len(metas), func(i int) {
		m := metas[i]
		if !m.ReadOnly || m.View {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			if err := (volGuest{}).Thaw(ctx, sandboxID, m.Serial); err != nil {
				log.Printf("[host-agent] %s: thaw volume %s after resume: %v", sandboxID, m.Mount.MountID, err)
			}
			cancel()
		}
		if volResumeRidesCompletion(sandboxID, m) {
			volCarried(sandboxID, m.Mount.MountID, volResumeReport(m))
		}
	})
	volAwaitBootReports(sandboxID)
	// The memory image had to come back on the commit it was frozen at. Other
	// mounts may have committed while the sandbox was stopped, and a merged
	// final commit leaves the head past it, so each mount now pulls to head.
	// Off the resume path; a mount with open files stays where it is. Only
	// once the control plane knows the mounts: after the reports above, and
	// after the completion that carries the rest (vol_carry.go). An exclusive
	// mount is not pulled (volResumePullTargets).
	targets := volResumePullTargets(sandboxID, metas)
	pull := func() { volPullAfterRestore(sandboxID, targets) }
	if !volCarryAfter(sandboxID, pull) {
		go pull()
	}
}

// volResumePullTargets are the mounts a memory resume pulls to head
// afterwards: all but an exclusive mount, which is the volume's one writer
// and is never pulled (volPullToHead). The control plane resumes one only at
// the head its stop saved, so there is nothing to pull; a pull would unmount
// it in the guest and open a generation the control plane did not choose.
// vol-meta.json does not say which mounts are exclusive; the start's own
// mount set does, and it is read now, while the start still holds it.
func volResumePullTargets(sandboxID string, metas []volMeta) []volMeta {
	volBootMu.Lock()
	start := volPendingStart[sandboxID]
	volBootMu.Unlock()
	exclusive := map[string]bool{}
	for _, s := range start {
		if s.Exclusive {
			exclusive[s.MountID] = true
		}
	}
	var out []volMeta
	for _, m := range metas {
		if !m.Mount.Exclusive && !exclusive[m.Mount.MountID] {
			out = append(out, m)
		}
	}
	return out
}

// volResumeReport is the mounted report of a mount a memory image serves.
// Read-only mounts too: the start left every row pending.
func volResumeReport(m volMeta) vold.MountReport {
	return vold.MountReport{State: "mounted", Generation: m.Mount.Generation,
		MountedCommitID: m.Commit.CommitID, BaseCommitID: m.Mount.BaseCommitID, DeviceID: m.DeviceID, Serial: m.Serial}
}

// volResumeRidesCompletion: m's mounted report is carried by the start's
// completion instead of being sent on its own.
func volResumeRidesCompletion(sandboxID string, m volMeta) bool {
	return volCarryArmed(sandboxID) && volResumeMayCarry(sandboxID, m)
}

// volReportResumeWhileRestoring sends the mounted reports of a memory image's
// mounts as soon as the restore is decided, beside it. A start re-points each
// row at a new generation and the image serves the one before, so no report
// but the host's own can put the row back: until one lands the daemon's
// commits are fenced (mount_fenced). All it says comes from vol-meta.json, not
// from the guest, so it does not wait for the guest: sent after the thaw it was
// one more control-plane round trip at the end of every resume with a volume
// (prod 2026-11-08: ready to done 65 ms with a volume, 3.5 ms without).
//
// The row reads mounted while the sandbox is still starting, as a root disk's
// does. Every way out of the resume waits for the reports first
// (volAwaitBootReports): a failed start parks the mounts, and a report that
// landed after that would undo it.
func volReportResumeWhileRestoring(sandboxID, snapDir string) {
	var send []volMeta
	for _, m := range volReadMetas(snapDir) {
		if !volResumeRidesCompletion(sandboxID, m) {
			send = append(send, m)
		}
	}
	if len(send) == 0 {
		return
	}
	volSendWhileBooting(sandboxID, func() {
		var reports sync.WaitGroup
		for _, m := range send {
			reports.Add(1)
			go func() {
				defer reports.Done()
				volReport(sandboxID, m.Mount.MountID, volResumeReport(m))
			}()
		}
		reports.Wait()
	})
}

// volResumeMayCarry: a memory resume's mounted report of m may ride the
// start's completion. Not for an exclusive mount, and not unless the start's
// own mount set names m at the generation the image serves.
func volResumeMayCarry(sandboxID string, m volMeta) bool {
	if m.Mount.Exclusive {
		return false
	}
	volBootMu.Lock()
	start, known := volPendingStart[sandboxID]
	volBootMu.Unlock()
	if !known {
		return false
	}
	for _, s := range start {
		if s.MountID == m.Mount.MountID {
			return !s.Exclusive && s.Generation == m.Mount.Generation
		}
	}
	return false
}

// volPullAfterResumeFn is the pull of a resumed mount (replaced in tests).
var volPullAfterResumeFn = volPull

func volPullAfterRestore(sandboxID string, metas []volMeta) {
	for _, m := range metas {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		var out map[string]any
		var err error
		if m.Mount.Drive && !m.ReadOnly {
			// A drive mount catches up through the control plane's
			// volume.sync, in place. A pull would unmount it in the guest
			// until its commit merged, and the guest's writes meanwhile
			// would land in the bare directory on its root disk.
			cancel()
			continue
		}
		if m.View {
			// A view catches up in place, open files and all.
			out, err = volSync(ctx, sandboxID, m.Mount.MountID)
		} else {
			out, err = volPullAfterResumeFn(ctx, sandboxID, m.Mount.MountID, nil)
		}
		cancel()
		if err != nil {
			log.Printf("[host-agent] %s: pull %s after resume: %v", sandboxID, m.Mount.MountID, err)
			continue
		}
		if id, _ := out["mountedCommitId"].(string); id != m.Commit.CommitID {
			log.Printf("[host-agent] %s: %s moved to head %s after resume", sandboxID, m.Mount.MountID, id)
		}
	}
}

// volBootPullTargets are the mounts of a cold boot that a pull brings to head
// afterwards: git-mode mounts. A drive-mode mount (read/write, or a read-only
// view) is caught up in place by the control plane's volume.sync (a pull
// would unmount a read/write one in the guest until its commit merged, and
// the guest's writes meanwhile would land in the bare directory on its root
// disk), and a root disk or an exclusive mount (opened at head, the volume's
// one writer) is never pulled.
func volBootPullTargets(mounts []vold.VolMount) []vold.VolMount {
	var out []vold.VolMount
	for _, m := range mounts {
		if m.Root || m.Exclusive || m.Drive || m.View {
			continue
		}
		out = append(out, m)
	}
	return out
}

// volPullToHead pulls each mount of a boot to the volume's head, for a boot
// whose devices opened at a head read before the old guest's final commit.
// A pull of a mount already at head is a lookup and nothing else.
func volPullToHead(sandboxID string, mounts []vold.VolMount) {
	for _, m := range mounts {
		if m.Root || m.Exclusive {
			continue // one writer, opened at head: never pulled
		}
		if volWasDropped(sandboxID, m.MountID) {
			continue // an optional mount the boot went on without: no device
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		out, err := volPull(ctx, sandboxID, m.MountID, nil)
		cancel()
		if err != nil {
			log.Printf("[host-agent] %s: pull %s after boot: %v", sandboxID, m.MountID, err)
			continue
		}
		if id, _ := out["mountedCommitId"].(string); id != m.Commit.CommitID {
			log.Printf("[host-agent] %s: %s moved to head %s after boot", sandboxID, m.MountID, id)
		}
	}
}

// volStashStart keeps a start's volMounts for the resume path. An empty list
// is kept too: it says the sandbox has no mounts now, which a memory image
// that still carries one must hear (volDetachedFromImage).
func volStashStart(sandboxID string, mounts []vold.VolMount) {
	volBootMu.Lock()
	defer volBootMu.Unlock()
	volPendingStart[sandboxID] = mounts
}

// volDetachedFromImage names a mount the memory image carries that the
// start's mount set no longer has ("" when every one is still there, or when
// no start set is known). The control plane ends a mount detached while the
// sandbox is stopped, but the image still has it mounted in the guest:
// restored, the guest keeps serving the detached volume at its path, its
// writes still commit into the volume, and the path cannot be mounted again.
// Such an image cannot be resumed; the start cold-boots on what is mounted now.
func volDetachedFromImage(sandboxID string, metas []volMeta) string {
	volBootMu.Lock()
	start, known := volPendingStart[sandboxID]
	volBootMu.Unlock()
	if !known {
		return ""
	}
	have := make(map[string]bool, len(start))
	for _, m := range start {
		have[m.MountID] = true
	}
	for _, m := range metas {
		if !have[m.Mount.MountID] {
			return m.Mount.MountID
		}
	}
	return ""
}

// volStartFormat is the storage format the pending start names for a mount
// (0 when the start is unknown or does not name it). A memory resume reopens
// its mounts from the stop's vol-meta.json, whose policy predates a
// conversion of the volume while the sandbox was stopped.
func volStartFormat(sandboxID, mountID string) int {
	volBootMu.Lock()
	defer volBootMu.Unlock()
	for _, m := range volPendingStart[sandboxID] {
		if m.MountID == mountID {
			return m.Policy.Format
		}
	}
	return 0
}

func volTakeStart(sandboxID string) []vold.VolMount {
	volBootMu.Lock()
	defer volBootMu.Unlock()
	ms := volPendingStart[sandboxID]
	delete(volPendingStart, sandboxID)
	return ms
}
