package main

// HOT PAUSE: a pause that keeps the VM in place for a few seconds.
//
// A granted org's POST /v1/sandboxes/:id/pause sends sandbox.stop with
// hotPauseSec (the control plane's hotPauseSecondsFor: limits.org_overrides
// [org].hotPause, at most 60, behind flags.hot_pause). Instead of today's stop
// (pauseAndSave: freeze, pause, memory image, kill), this host syncs the
// guest's disk (fs_freeze + fs_thaw, or sync: a guest that cannot in time is
// stopped as before), pauses the VM's vCPUs where it is (ch-remote pause),
// answers the stop at once, and arms a timer for the window:
//
//	resume inside the window   sandbox.start → ch-remote resume. Nothing is
//	                           restored: same process, same RAM, same TAP.
//	window ends                the spill: ch-remote resume, then exactly the
//	                           stop the pause would have been (zeroize +
//	                           pauseAndSave with the stop's own capture token,
//	                           every gate included: hung guest, prefault of an
//	                           ondemand restore, wedge, fs freeze, reserve).
//	                           The end state is today's stop's. A stop that
//	                           gives up and rolls back (today's stop would
//	                           answer "running") pauses the VM in place again
//	                           and is retried (hotSpillRetryGaps); only after
//	                           the last retry is it stopped disk-only.
//	any other command          sandbox.delete ends the pause with the guest
//	                           still paused, and the delete kills the paused
//	                           hypervisor; egress policy ops act on the TAP it
//	                           kept; every other op (snapshot, archive, clone,
//	                           transfer, backup, push_snap, resize, delete_dir
//	                           ...) spills first and runs on the stopped sandbox
//	                           it would have found. When that spill's stop rolls
//	                           back, the VM is paused in place again with its
//	                           memory and the command fails (a boot of the box,
//	                           hotKeptOps, says the box stays stopped and hot).
//	                           That rollback counts as one of the window's
//	                           retries and never moves the next try later:
//	                           once they are spent, disk-only.
//	host memory pressure       the oldest hot pause spills, one at a time,
//	                           while the VM slice (or the host) is at or over
//	                           PT_HOT_PAUSE_SPILL_PCT (default 85).
//	host going down            (systemd "stopping": a reboot or poweroff) the
//	                           agent spills every hot pause on its way out,
//	                           counted as stops in flight for its drain (45 s
//	                           at most); every VM scope is ordered to stop
//	                           after the agent (cgroup.go vmScopeArgsCap). A
//	                           spill the drain does not wait for is lost with
//	                           the host, as below.
//	agent restart (a roll)     nothing spills on the way out: the paused VMs
//	                           stay paused. The next agent reads the marker
//	                           (<jail>/hot-pause.json) at startup: a VM
//	                           recovery adopted is adopted again
//	                           with what is left of its window (spilled at once
//	                           when none is left); a VM that is gone leaves a
//	                           disk-only stop, so the next start cold-boots the
//	                           kept disk and never resumes an older memory image,
//	                           unless the spill's own stop finished before the
//	                           agent went (its capture names the pause's token):
//	                           that stop is kept.
//
// Every end of a hot pause that leaves the sandbox stopped is reported to the
// control plane (POST .../hot-pause-ended), which then gives the host's
// capacity back; the control plane counts it as held until then (apps/api
// hotPause.ts). The report is kept on disk (<jail>/hot-pause-ended.json) from
// before the marker goes until the control plane has answered it, and sent
// again at startup.
//
// What is kept, and what it risks: until the spill has run, the memory is only
// in the paused VM, and the disk holds what the guest wrote up to the sync just
// before the pause. A host crash or the VM's hypervisor dying inside the window
// loses the memory and at most the writes of the milliseconds between that sync
// and the pause (the next start cold-boots the kept disk), where today's stop
// has the memory on disk at once. A host going down cleanly (a reboot, a
// poweroff) has its hot pauses spilled first, within the agent's drain; an
// agent restart or crash keeps the VM (it is adopted).
//
// Not hot-paused (the stop runs as before): a VM with a GPU, a root volume or
// any volume mount, a cell, a rootfs waiting for repair, a guest whose disk
// cannot be synced in time, a stop that asks to discard memory or names a hung
// guest, and every stop while the host is under memory pressure or
// PT_HOT_PAUSE=0.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/recovery"
)

// hotPauseMaxWindow bounds every hot pause, whatever the control plane asks.
const hotPauseMaxWindow = 60 * time.Second

// hotPauseMarkerName is the per-jail record of a hot pause, for a restart.
const hotPauseMarkerName = "hot-pause.json"

const (
	envHotPause         = "PT_HOT_PAUSE"           // "0": this host never hot-pauses
	envHotPauseSpillPct = "PT_HOT_PAUSE_SPILL_PCT" // memory % at which hot pauses spill
	hotPauseSpillPctDef = 85.0
)

// hotPauseWireVersion is what this agent answers a hot pause with
// (result.hotPause.v), so the control plane can tell it from an older agent,
// which ignores hotPauseSec and stops as before.
const hotPauseWireVersion = 1

type hotMarker struct {
	// Token is the sandbox.stop command id: the capture a spill writes, the one
	// the control plane recorded on the row when the pause completed.
	Token      string `json:"token"`
	PausedAtMs int64  `json:"pausedAtMs"`
	DeadlineMs int64  `json:"deadlineMs"`
	// KeepForkMemory is the stop's keepForkMemory hint, replayed by the spill.
	KeepForkMemory bool `json:"keepForkMemory,omitempty"`
	// The VM's identity, so a VM gone while paused still leaves a disk-only stop.
	IP    string `json:"ip,omitempty"`
	Mac   string `json:"mac,omitempty"`
	Tap   string `json:"tap,omitempty"`
	Cpu   int    `json:"cpu,omitempty"`
	RamMb int    `json:"ramMb,omitempty"`
	Cid   uint32 `json:"cid,omitempty"`
}

type hotEntry struct {
	marker hotMarker
	timer  *time.Timer
	// ending: a resume, unpause or stop of this pause holds hotLock and is under
	// way. The entry stays registered until it is done, so a start or a command
	// that arrives meanwhile sees a hot pause, waits on hotLock, and then finds
	// what the ending left: a running VM, or a stopped sandbox. Never a VM the
	// stop is about to snapshot and kill reported as running.
	ending bool
	// failedStops: how many spills of this pause gave up and rolled back (the
	// VM was paused in place again for a retry), whoever asked for them (the
	// window's timer, memory pressure, a command, a start). In memory only: a
	// restart adopts the pause with none, and spills it at once.
	failedStops int
	// due: when its timer spills it.
	due time.Time
}

// hotSpillRetryGaps: after a spill whose stop gave up and rolled back, how long
// the VM stays paused in place before the next try, one gap per retry. Past the
// last, the stop is disk-only. Well inside the control plane's capacity hold
// (hotPause.ts HOT_PAUSE_HOLD_MAX_S, 20 min past the window).
var hotSpillRetryGaps = []time.Duration{10 * time.Second, 30 * time.Second}

var (
	hotMu       sync.Mutex
	hotEntries  = map[string]*hotEntry{}
	hotWatching bool
	// One pause, resume or spill of a sandbox at a time.
	hotLocks sync.Map // sandbox id -> *sync.Mutex
)

// Seams for the tests; production uses the real thing.
var (
	hotCHRemote    = chRemoteCtx
	hotNow         = time.Now
	hotAfterFunc   = time.AfterFunc
	hotPressureGap = 2 * time.Second
	hotMemPressure = func() (float64, bool) {
		a, aok := readVMSliceMemPct()
		b, bok := readMemUsedPct()
		switch {
		case aok && bok && a >= b:
			return a, true
		case aok && bok:
			return b, true
		case aok:
			return a, true
		default:
			return b, bok
		}
	}
	// hotStop is today's stop of a sandbox, as the sandbox.stop handler runs it.
	hotStop = func(sandboxID, token string, keepFork bool) error {
		noteStopKeepForkMemory(sandboxID, keepFork)
		defer noteStopKeepForkMemory(sandboxID, false)
		zeroizeSandbox(sandboxID, "sandbox.stop (hot pause ended)")
		err := pauseAndSave(sandboxID, token)
		_ = takeStopOutcome(sandboxID) // nothing completes this stop; the next one starts clean
		if err == nil {
			releaseCellS3Identity(sandboxID)
		}
		return err
	}
	// hotStopDiskOnly stops a VM that is running again after a spill that did not
	// stop it: the control plane holds the sandbox stopped.
	hotStopDiskOnly = func(sandboxID string, v *vmEntry, why, token string) error {
		return stopDiskOnly(sandboxID, v, why, token)
	}
	hotPostEnded = postHotPauseEnded
	hotSleep     = time.Sleep
	hotVM        = func(sandboxID string) *vmEntry {
		vmsMu.Lock()
		defer vmsMu.Unlock()
		return vms[sandboxID]
	}
	hotApplyEgress = applyEgressPolicy
	// hotQuiesce gets the guest's writes onto its disk before the pause:
	// hotQuiesceGuest.
	hotQuiesce = hotQuiesceGuest
	// hotEgressNeedsGuest: the start's policy needs a step the paused guest
	// cannot take before it runs (a per-sandbox authority it has not been given:
	// installing it is a guest call, ~20 s to time out against a paused guest,
	// and the proxy then stays closed). Such a start spills and restores as
	// before, which installs the authority once the guest is up.
	hotEgressNeedsGuest = egressNeedsGuestCA
	// hotAfterResume is what startVMAt does for every guest it boots, done for
	// one that runs again in place: the secret lease loop is woken (the control
	// plane withholds a stopped box's credentials, so a lease tick during the
	// pause revoked them; without the wake they come back at the next tick, up
	// to 15 s), and so is the peer-network reconcile.
	hotAfterResume = func(sandboxID string) {
		wakeSecretLeaseReconcile()
		wakePeerReconcileIfMember(sandboxID)
	}
	// hotTrackSpill counts a spill the window or memory pressure started as a
	// stop in flight, so a graceful agent shutdown waits for it (drain.go) as
	// for any other; a spill a command starts is that command's.
	hotTrackSpill = func(token string) func() {
		c := hostCommand{ID: "hot-spill-" + token, Op: "sandbox.stop"}
		trackCommandStart(c)
		return func() { trackCommandDone(c) }
	}
	// hotSyncClock resyncs a resumed guest's clock; nil is guestSyncClock (a test sets a no-op).
	hotSyncClock func(string)
	// hotAwaitPriorStop waits, with the VM still paused, for what a stop would
	// otherwise wait for with the guest running: the previous stop's snapshot
	// upload (cancelled, then waited out, as pauseAndSave does: 69 s seen on
	// prod) and its staging clone. The spill then lets the guest run only for
	// the stop's own guest calls.
	hotAwaitPriorStop = func(sandboxID string) {
		mu := getSnapUploadLock(sandboxID)
		if err := acquireSnapUploadLockForStop(sandboxID, mu); err != nil {
			log.Printf("[hot-pause] %s: %v; the stop decides", sandboxID, err)
		} else {
			mu.Unlock()
		}
		awaitSnapStaging(sandboxID)
	}
	// hotPrefaultPending: the VM was restored on demand and its background
	// prefault has not finished, so stopping it fills its RAM before it frees it.
	hotPrefaultPending = func(v *vmEntry) bool {
		if !v.resumedOndemand && !hasUFFDRestoreMarker(v.jailDir) {
			return false
		}
		b, err := os.ReadFile(filepath.Join(v.jailDir, "ch.log"))
		return err != nil || !strings.Contains(string(b), "UFFD handler: prefault done")
	}
)

// hotCHResume lets a paused VM run again (ch-remote resume) and, once it runs,
// resyncs its clock, which stood still while it was paused. An already-running
// VM counts as resumed.
func hotCHResume(sandboxID, apiSock string) ([]byte, error) {
	out, err := hotCHRemote(apiSock, 10*time.Second, "resume")
	if err != nil && !resumeAlreadyRunning(out) {
		return out, err
	}
	sync := hotSyncClock
	if sync == nil {
		sync = guestSyncClock
	}
	go sync(sandboxID)
	return out, nil
}

func hotLock(sandboxID string) func() {
	m, _ := hotLocks.LoadOrStore(sandboxID, &sync.Mutex{})
	mu := m.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

// isHotPaused reports whether this sandbox's VM is hot-paused here, or its
// hot pause is ending (whoever ends it holds hotLock).
func isHotPaused(sandboxID string) bool {
	hotMu.Lock()
	defer hotMu.Unlock()
	_, ok := hotEntries[sandboxID]
	return ok
}

// hotPauseToken is the capture token of a hot pause in force (not ending), or "".
func hotPauseToken(sandboxID string) string {
	hotMu.Lock()
	defer hotMu.Unlock()
	if e := hotEntries[sandboxID]; e != nil && !e.ending {
		return e.marker.Token
	}
	return ""
}

// takeHotEntry starts ending a sandbox's hot pause: it stops its timer and
// marks it ending, and the caller, which holds hotLock, calls endHotEntry when
// done. nil when none is in force.
func takeHotEntry(sandboxID string) *hotEntry {
	hotMu.Lock()
	defer hotMu.Unlock()
	e := hotEntries[sandboxID]
	if e == nil || e.ending {
		return nil
	}
	e.ending = true
	if e.timer != nil {
		e.timer.Stop()
	}
	return e
}

// endHotEntry takes an ended hot pause out of the registry.
func endHotEntry(sandboxID string) {
	hotMu.Lock()
	defer hotMu.Unlock()
	if e := hotEntries[sandboxID]; e != nil && e.ending {
		delete(hotEntries, sandboxID)
	}
}

// hotPauseWindow is the window this host grants for a stop that asked for sec
// seconds: 0 (no hot pause) when it asked none or PT_HOT_PAUSE=0, never above
// hotPauseMaxWindow.
func hotPauseWindow(sec int) time.Duration {
	if sec <= 0 || strings.TrimSpace(os.Getenv(envHotPause)) == "0" {
		return 0
	}
	if w := time.Duration(sec) * time.Second; w < hotPauseMaxWindow {
		return w
	}
	return hotPauseMaxWindow
}

func hotPauseSpillPct() float64 {
	if v, err := strconv.ParseFloat(strings.TrimSpace(os.Getenv(envHotPauseSpillPct)), 64); err == nil && v > 0 {
		return v
	}
	return hotPauseSpillPctDef
}

// hotPauseRefusal is why this sandbox's stop may not be a hot pause, or "".
func hotPauseRefusal(sandboxID string, v *vmEntry) string {
	switch {
	case v == nil:
		return "no VM of it runs on this host"
	case v.gpus > 0:
		return "it has a GPU"
	case stopsDiskOnly(sandboxID):
		return "it is a cell"
	}
	// A root volume is a mount too. A daemon that cannot be asked refuses: the
	// stop that follows has its own answer for that.
	if ms, err := volSandboxMountsErr(sandboxID); err != nil || len(ms) > 0 {
		return "it has volume mounts"
	}
	if _, pending := rootfsRepairPending(v.jailDir); pending {
		return "its rootfs waits for a repair"
	}
	if pct, ok := hotMemPressure(); ok && pct >= hotPauseSpillPct() {
		return fmt.Sprintf("host memory at %.0f%% (hot pauses spill at %.0f%%)", pct, hotPauseSpillPct())
	}
	return ""
}

// errHotPauseRefused: the stop runs as before.
var errHotPauseRefused = errors.New("hot pause refused")

// hotQuiesceBudget bounds the whole of hotQuiesceGuest's guest calls (the
// thaw after a freeze that held excepted: it gets at least a second);
// hotFreezeHoldMs is the most the guest holds the freeze if the thaw never
// comes.
var hotQuiesceBudget = 5 * time.Second

const hotFreezeHoldMs = 5_000

// The guest calls hotQuiesceGuest makes: seams for the tests.
var (
	hotGuestSend = guestSendRaw
	hotGuestSync = func(sandboxID string, timeout time.Duration) error {
		out, err := guestExec(sandboxID, []string{"sh", "-c", "sync"}, timeout)
		if err != nil {
			return err
		}
		if m, ok := out.(map[string]any); ok {
			if rc, _ := m["exit_code"].(int); rc != 0 {
				return fmt.Errorf("sync exited %d", rc)
			}
		}
		return nil
	}
)

// hotQuiesceGuest flushes the guest's root filesystem to its disk: fs_freeze
// (it waits for writes in flight and the journal commit; the guest's flushes
// reach the image file on the host), then fs_thaw at once. A guest agent
// without fs_freeze runs sync instead. Straight to the resident agent, never
// the legacy exec fallback (vol_legacy.go, ~30 s more), all within
// hotQuiesceBudget: a pause waits that long at most before it stops as before.
// An error (a guest that does not answer in time, a freeze that does not
// complete, a sync that fails) refuses the hot pause.
func hotQuiesceGuest(sandboxID string) error {
	deadline := time.Now().Add(hotQuiesceBudget)
	left := func() time.Duration { return time.Until(deadline) }
	err := hotGuestSend(sandboxID, map[string]any{"op": "fs_freeze", "freeze_timeout_ms": hotFreezeHoldMs}, left())
	switch classifyStopFreeze(err) {
	case stopQuiesceFrozen:
		if terr := hotGuestSend(sandboxID, map[string]any{"op": "fs_thaw"}, max(left(), time.Second)); terr != nil {
			return fmt.Errorf("fs_thaw after the sync: %w (the guest thaws itself within %d ms)", terr, hotFreezeHoldMs)
		}
		return nil
	case stopQuiesceUnsupported:
		if left() <= 0 {
			return fmt.Errorf("no time left to sync within %s", hotQuiesceBudget)
		}
		if serr := hotGuestSync(sandboxID, left()); serr != nil {
			return fmt.Errorf("sync: %w", serr)
		}
		return nil
	default:
		return fmt.Errorf("fs_freeze: %w", err)
	}
}

// hotPauseVM pauses the sandbox's vCPUs in place for window, under the stop
// command token. An error means nothing changed and the caller stops as before.
func hotPauseVM(sandboxID, token string, window time.Duration, keepFork bool, refusal func(string, *vmEntry) string) error {
	if window <= 0 {
		return fmt.Errorf("%w: no window", errHotPauseRefused)
	}
	unlock := hotLock(sandboxID)
	defer unlock()
	if t := hotPauseToken(sandboxID); t != "" {
		if t == token {
			return nil // the same stop delivered again: it is paused already
		}
		return fmt.Errorf("%w: already hot-paused by %s", errHotPauseRefused, t)
	}
	v := hotVM(sandboxID)
	if why := refusal(sandboxID, v); why != "" {
		return fmt.Errorf("%w: %s", errHotPauseRefused, why)
	}
	t0 := hotNow()
	// The guest's disk first, as today's stop freezes it before its pause: a
	// host reboot or a hypervisor crash inside the window then loses the memory
	// and at most the writes of the few milliseconds between this and the
	// pause, never the ~30 s the guest's page cache holds. A guest that cannot
	// sync in time stops as before (whose own freeze then decides).
	if err := hotQuiesce(sandboxID); err != nil {
		return fmt.Errorf("%w: its disk could not be synced first: %v", errHotPauseRefused, err)
	}
	if out, err := hotCHRemote(v.apiSock, 10*time.Second, "pause"); err != nil {
		return fmt.Errorf("%w: ch-remote pause: %v: %s", errHotPauseRefused, err, strings.TrimSpace(string(out)))
	}
	m := hotMarker{
		Token: token, PausedAtMs: t0.UnixMilli(), DeadlineMs: t0.Add(window).UnixMilli(), KeepForkMemory: keepFork,
		IP: v.ip, Mac: v.mac, Tap: v.tapName, Cpu: v.cpu, RamMb: v.ramMb, Cid: v.vsockCid,
	}
	if err := writeHotMarker(v.jailDir, m); err != nil {
		// No marker, no restart can find it: let it run and stop as before.
		if _, rerr := hotCHResume(sandboxID, v.apiSock); rerr != nil {
			log.Printf("[hot-pause] %s: marker write failed (%v) and the resume failed too (%v); the stop that follows tears it down", sandboxID, err, rerr)
		}
		return fmt.Errorf("%w: marker: %v", errHotPauseRefused, err)
	}
	armHotEntry(sandboxID, m)
	log.Printf("[hot-pause] %s paused in place in %dms for %s (token %s)", sandboxID, hotNow().Sub(t0).Milliseconds(), window, token)
	return nil
}

// armHotEntry registers a hot pause and its timer; the spill runs when the
// marker's deadline passes (at once when it already has).
func armHotEntry(sandboxID string, m hotMarker) {
	armHotEntryAt(sandboxID, m, time.UnixMilli(m.DeadlineMs), 0)
}

// armHotEntryAt registers a hot pause whose spill runs at `at`, after
// failedStops spills of it rolled back.
func armHotEntryAt(sandboxID string, m hotMarker, at time.Time, failedStops int) {
	left := at.Sub(hotNow())
	if left < 0 {
		left = 0
	}
	e := &hotEntry{marker: m, failedStops: failedStops, due: at}
	why := "its window ended"
	if failedStops > 0 {
		why = fmt.Sprintf("retry %d of its stop", failedStops)
	}
	hotMu.Lock()
	hotEntries[sandboxID] = e
	// Only this pause: a timer that fired as a resume took it must not end the
	// next one.
	e.timer = hotAfterFunc(left, func() { _ = hotSpillOf(sandboxID, m.Token, why, true) })
	watch := !hotWatching
	hotWatching = true
	gap := hotPressureGap
	hotMu.Unlock()
	if watch {
		go hotPressureLoop(gap)
	}
}

// errHotEgressNeedsGuest: the start's policy cannot go onto the kept TAP while
// the guest is paused (hotEgressNeedsGuest).
var errHotEgressNeedsGuest = errors.New("its policy needs an authority the paused guest has not been given")

// egressNeedsGuestCA reports whether applying w to this sandbox would have to
// install a per-sandbox authority in the guest (a transform rule, and no
// authority this guest is known to trust): a guest call, which a paused guest
// cannot answer. A policy that does not parse is left to the apply, which
// refuses it.
func egressNeedsGuestCA(sandboxID string, w egresspolicy.Wire) bool {
	pol, err := egresspolicy.Parse(w)
	if err != nil || !pol.NeedsCA() {
		return false
	}
	jail := jailDirFor(sandboxID)
	if _, err := os.Stat(filepath.Join(jail, caCertFile)); err != nil {
		return true
	}
	ca, err := loadOrCreateSandboxCA(sandboxID, jail)
	return err != nil || !caPreparedForBoot(sandboxID, ca)
}

// hotStartEgress is the egress step of a start's in-place resume: nil when the
// start carries no policy, else the start's policy onto the TAP the VM kept, or
// errHotEgressNeedsGuest (the start spills and restores as before).
func hotStartEgress(sandboxID string, w *egresspolicy.Wire) func() error {
	if w == nil {
		return nil
	}
	return func() error {
		if hotEgressNeedsGuest(sandboxID, *w) {
			return errHotEgressNeedsGuest
		}
		return hotApplyEgress(sandboxID, *w)
	}
}

// hotResume resumes a hot-paused VM in place for sandbox.start: its address and
// true, or false when the sandbox is not hot-paused here (any more), and the
// start goes on as before. egress, when given, is applied to the TAP before the
// guest runs. A VM that will not resume in place is spilled first, so the start
// that follows finds today's stopped sandbox; when that spill's stop rolls back,
// the VM is paused in place again and err (errHotSpillRolledBack) says the
// start must fail with the sandbox still stopped, its memory whole.
func hotResume(sandboxID string, egress func() error) (string, bool, error) {
	// Every start of every sandbox asks: one that was never hot-paused here
	// takes no lock (and leaves none behind).
	if !isHotPaused(sandboxID) {
		return "", false, nil
	}
	unlock := hotLock(sandboxID)
	defer unlock()
	e := takeHotEntry(sandboxID)
	if e == nil {
		return "", false, nil
	}
	defer endHotEntry(sandboxID)
	v := hotVM(sandboxID)
	if v == nil {
		return "", false, hotEndUntracked(sandboxID, e.marker, e.failedStops, "its VM was gone at the resume")
	}
	if egress != nil {
		if err := egress(); err != nil {
			log.Printf("[hot-pause] %s: the start's egress policy did not apply to the kept TAP (%v); spilling so the start builds a fresh one", sandboxID, err)
			return "", false, hotSpillEntry(sandboxID, e, "its egress policy could not be applied in place", false)
		}
	}
	t0 := hotNow()
	if out, err := hotCHResume(sandboxID, v.apiSock); err != nil {
		log.Printf("[hot-pause] %s: ch-remote resume failed (%v: %s); spilling so the start finds a stopped sandbox", sandboxID, err, strings.TrimSpace(string(out)))
		return "", false, hotSpillEntry(sandboxID, e, "the in-place resume failed", false)
	}
	hotAfterResume(sandboxID)
	removeHotMarker(v.jailDir)
	log.Printf("[hot-pause] %s resumed in place in %dms after %dms paused", sandboxID, hotNow().Sub(t0).Milliseconds(), t0.UnixMilli()-e.marker.PausedAtMs)
	return v.ip, true, nil
}

// errHotSpillRolledBack: the stop that was to end a hot pause for a command
// gave up and rolled back (where today's stop answers "running" and keeps the
// memory). The VM is paused in place again with its memory whole, and the
// command that needed the sandbox stopped fails, to be tried again.
var errHotSpillRolledBack = errors.New("the sandbox's hot pause could not be stopped now (its stop rolled back); it is paused in place again with its memory, try again")

// hotSpill ends a hot pause by stopping the sandbox as the pause would have,
// for a command that must find it stopped: errHotSpillRolledBack when that
// stop rolled back and the VM is paused in place again (the command fails).
func hotSpill(sandboxID, why string) error { return hotSpillOf(sandboxID, "", why, false) }

// hotSpillOf is hotSpill of the pause under token only ("" = whichever is in
// force). retry (the window's timer, memory pressure): a stop that rolls back
// leaves the VM paused in place for a later try, a bounded number of times,
// then it is stopped disk-only. Without retry (a command, a start, the agent's
// shutdown) a stop that rolls back leaves the VM paused in place and returns
// errHotSpillRolledBack; disk-only only when the VM cannot be paused again.
func hotSpillOf(sandboxID, token, why string, retry bool) error {
	unlock := hotLock(sandboxID)
	defer unlock()
	t := hotPauseToken(sandboxID)
	if t == "" || (token != "" && t != token) {
		return nil
	}
	if e := takeHotEntry(sandboxID); e != nil {
		defer endHotEntry(sandboxID)
		if retry {
			defer hotTrackSpill(t)()
		}
		return hotSpillEntry(sandboxID, e, why, retry)
	}
	return nil
}

// hotSpillEntry runs the stop and reports it. The caller holds hotLock and has
// taken e out of the registry. retry and the error: see hotSpillOf.
func hotSpillEntry(sandboxID string, e *hotEntry, why string, retry bool) error {
	markSandboxBusy(sandboxID)
	defer clearSandboxBusy(sandboxID)
	t0 := hotNow()
	v := hotVM(sandboxID)
	if v == nil {
		return hotEndUntracked(sandboxID, e.marker, e.failedStops, why+"; its VM was gone")
	}
	// What the stop would wait for, waited for with the guest still paused.
	hotAwaitPriorStop(sandboxID)
	if v = hotVM(sandboxID); v == nil {
		return hotEndUntracked(sandboxID, e.marker, e.failedStops, why+"; its VM was gone")
	}
	// The stop's own gates talk to the guest (liveness, sync, freeze): it runs
	// again for them, as it ran when today's stop began.
	if out, err := hotCHResume(sandboxID, v.apiSock); err != nil {
		log.Printf("[hot-pause] %s: ch-remote resume before the spill failed (%v: %s); the stop's own pause decides", sandboxID, err, strings.TrimSpace(string(out)))
	}
	err := hotStop(sandboxID, e.marker.Token, e.marker.KeepForkMemory)
	switch {
	case err == nil:
	case errors.Is(err, errAlreadyStopped):
		hotEndGone(sandboxID, e.marker, why+"; its VM was gone at the spill")
		return nil
	default:
		// The stop gave up and left the VM running (pauseAndSave's rollback),
		// where today's stop answers "running" and the box keeps its memory.
		// The control plane has it stopped since the pause, so it may not run:
		// it is paused in place again, its memory still whole, and the stop is
		// tried again after each gap (a command or a start fails meanwhile, to
		// be retried). Once those retries are spent, or when it cannot be
		// paused again, it is stopped disk-only (its memory lost, its disk kept).
		// Every rolled-back stop counts, a command's and a start's too, and a
		// command's never puts the next try later than it was: retries every
		// few seconds (a client, the edge's auto-resume) cannot keep the VM
		// paused past the last gap, and so past the control plane's hold.
		if e.failedStops < len(hotSpillRetryGaps) {
			next := hotNow().Add(hotSpillRetryGaps[e.failedStops])
			if !retry && e.due.Before(next) {
				next = e.due
			}
			if hotRepause(sandboxID, e, err, next, e.failedStops+1) {
				if retry {
					return nil
				}
				return fmt.Errorf("%w (%v)", errHotSpillRolledBack, err)
			}
		}
		log.Printf("[hot-pause] %s: the spill's stop failed (%v) after %d retries; stopping disk-only", sandboxID, err, e.failedStops)
		if cur := hotVM(sandboxID); cur != nil {
			if derr := hotStopDiskOnly(sandboxID, cur, "a hot pause's stop failed ("+err.Error()+")", e.marker.Token); derr != nil {
				log.Printf("[hot-pause] %s: the disk-only stop failed too: %v", sandboxID, derr)
			}
		}
		if hotVM(sandboxID) == nil && vmMayRun(sandboxID) {
			// Not a stop that rolled back: its kill has not ended the VM.
			return hotEndUntracked(sandboxID, e.marker, e.failedStops, why)
		}
	}
	saved, known := stopMemorySaved(jailDirFor(sandboxID))
	log.Printf("[hot-pause] %s spilled (%s) in %dms, memory saved=%v known=%v", sandboxID, why, hotNow().Sub(t0).Milliseconds(), saved, known)
	hotRecordEnd(sandboxID, e.marker.Token, saved, known, why)
	return nil
}

// hotRepause pauses in place again a VM whose spill's stop rolled back (stopErr)
// and arms the next try at `at` (failedStops: the count it is armed with),
// keeping its marker: true when it is paused and armed. The caller holds
// hotLock; its endHotEntry leaves the new entry alone (it is not ending). False
// (the VM is gone, its stop-snap cannot be cleared, or it will not pause)
// leaves it running for the caller's disk-only stop.
func hotRepause(sandboxID string, e *hotEntry, stopErr error, at time.Time, failedStops int) bool {
	v := hotVM(sandboxID)
	if v == nil {
		return false
	}
	// Whatever the rolled-back stop left in stop-snap (an image of RAM the guest
	// has since run on from, with stop-meta) goes: no later start may pair it
	// with the disk the guest goes on writing. Under the /start fence, as
	// pauseAndSave rewrites it.
	fence := getSnapStagingLock(sandboxID)
	fence.Lock()
	terr := trashStopSnapDir(sandboxID, filepath.Join(v.jailDir, "stop-snap"))
	fence.Unlock()
	if terr != nil {
		log.Printf("[hot-pause] %s: clearing the rolled-back stop's stop-snap: %v; stopping disk-only (the VM still runs)", sandboxID, terr)
		return false
	}
	if out, err := hotCHRemote(v.apiSock, 10*time.Second, "pause"); err != nil && !strings.Contains(string(out), "InvalidStateTransition(Paused, Paused)") {
		log.Printf("[hot-pause] %s: the spill's stop failed (%v) and the VM will not pause again (%v: %s)", sandboxID, stopErr, err, strings.TrimSpace(string(out)))
		return false
	}
	log.Printf("[hot-pause] %s: the spill's stop failed (%v); paused in place again, the next try in %s (%d of %d spent)", sandboxID, stopErr, at.Sub(hotNow()).Round(time.Millisecond), failedStops, len(hotSpillRetryGaps))
	armHotEntryAt(sandboxID, e.marker, at, failedStops)
	return true
}

// hotEndUntracked ends a hot pause whose VM is off this host's books, once that VM
// cannot run any more (hotEndGone). Until then nothing is reported, so the control
// plane keeps the room for it; the pause is looked at again after hotEndingGap, and
// a command that needs the sandbox stopped fails.
func hotEndUntracked(sandboxID string, m hotMarker, failedStops int, why string) error {
	if !vmMayRun(sandboxID) {
		hotEndGone(sandboxID, m, why)
		return nil
	}
	log.Printf("[hot-pause] %s: %s, and it has not ended yet; looked at again in %s", sandboxID, why, hotEndingGap)
	armHotEntryAt(sandboxID, m, hotNow().Add(hotEndingGap), failedStops)
	return errHotVMNotEnded
}

const hotEndingGap = 30 * time.Second

// errHotVMNotEnded: the stop that ends a hot pause has killed the VM, and it has
// not ended yet.
var errHotVMNotEnded = errors.New("the sandbox's hot pause is being stopped and its VM has not ended yet, try again")

// hotEndGone ends a hot pause whose VM is no longer here: the jail becomes a
// disk-only stop under the pause's token, so the next start cold-boots the kept
// disk instead of resuming an older memory image left in stop-snap. Unless the
// stop-snap is already the pause's own stop (its capture names the pause's
// token: a spill whose stop finished before the agent went, then its VM was
// reaped as that stop's leftover): that stop is kept, and reported as it is.
func hotEndGone(sandboxID string, m hotMarker, why string) {
	// The /start fence, as pauseAndSave holds it while it rewrites stop-snap.
	fence := getSnapStagingLock(sandboxID)
	fence.Lock()
	defer fence.Unlock()
	jail := jailDirFor(sandboxID)
	snapDir := filepath.Join(jail, "stop-snap")
	// A capture without its stop-meta is no stop to keep.
	_, metaErr := os.Stat(filepath.Join(snapDir, "stop-meta.json"))
	if mk, err := readStopSnapMarker(snapDir); err == nil && mk.CaptureToken == m.Token && metaErr == nil {
		if saved, known := stopMemorySaved(jail); known {
			log.Printf("[hot-pause] %s ended (%s): its own stop had finished (memory saved=%v), kept", sandboxID, why, saved)
			hotRecordEnd(sandboxID, m.Token, saved, true, why)
			return
		}
	}
	if m.Cpu > 0 && m.RamMb > 0 {
		v := &vmEntry{jailDir: jail, ip: m.IP, mac: m.Mac, tapName: m.Tap, vsockCid: m.Cid, cpu: m.Cpu, ramMb: m.RamMb}
		if err := writeDiskOnlyStopMeta(sandboxID, v, snapDir, m.Cpu, m.RamMb, m.Token); err != nil {
			log.Printf("[hot-pause] %s: disk-only stop-meta: %v", sandboxID, err)
		}
	} else if err := trashStopSnapDir(sandboxID, snapDir); err != nil {
		// No shape to cold-boot with: no stop-meta at all, which the next start
		// recovers from the control plane's shape (recoverMissingStopMeta).
		log.Printf("[hot-pause] %s: clearing stop-snap: %v", sandboxID, err)
	}
	log.Printf("[hot-pause] %s ended (%s): stopped disk-only, the next start cold-boots", sandboxID, why)
	hotRecordEnd(sandboxID, m.Token, false, true, why)
}

// hotDiscard ends a hot pause for a delete without letting the guest run
// again: the delete then kills the paused hypervisor (endVM signals it,
// no guest call). A guest that ran again would have its network while the
// control plane counts it gone. Nothing is reported: the delete owns what
// follows.
func hotDiscard(sandboxID string) {
	unlock := hotLock(sandboxID)
	defer unlock()
	e := takeHotEntry(sandboxID)
	if e == nil {
		return
	}
	defer endHotEntry(sandboxID)
	removeHotMarker(jailDirFor(sandboxID))
	log.Printf("[hot-pause] %s: its hot pause ends with its delete, the guest still paused", sandboxID)
}

// hotPauseOpsInPlace act on what a hot pause keeps (the TAP), not on the guest.
var hotPauseOpsInPlace = map[string]bool{
	"sandbox.egress_policy":  true,
	"sandbox.egress_blocked": true,
}

// hotBeforeCommand settles a hot pause before a command for its sandbox runs
// (handle(), the dispatch choke point): see the table at the top of this file.
// An error fails the command: the stop it needed rolled back and the VM is
// paused in place again (errHotSpillRolledBack).
func hotBeforeCommand(op, sandboxID, commandID string) error {
	if sandboxID == "" || !isHotPaused(sandboxID) {
		return nil
	}
	switch {
	case op == "sandbox.start", hotPauseOpsInPlace[op]:
	case op == "sandbox.stop" && hotPauseToken(sandboxID) == commandID:
		// The pause's own stop, delivered again: answered as paused.
	case op == "sandbox.delete":
		hotDiscard(sandboxID)
	default:
		// sandbox.delete_dir included: it skips a running sandbox, so an
		// unpaused guest would be left running as a second copy; stopped, its
		// directory goes.
		return hotSpill(sandboxID, op+" arrived")
	}
	return nil
}

// hotKeptOps boot the box they are for: one that fails because its hot pause
// could not be stopped (the VM paused in place again) reports the box stopped
// with result.hotPauseKept, so the control plane keeps it stopped and hot
// instead of failing its start (apps/api hotPause.ts HOT_PAUSE_KEPT_OPS).
var hotKeptOps = map[string]bool{"sandbox.start": true, "sandbox.resize_boot": true, "sandbox.restore": true}

// hotSettleFailedOp is the op handle() dispatches instead of a command whose
// hot pause could not be settled (hotBeforeCommand's error): it fails.
const hotSettleFailedOp = "hot-pause.settle-failed"

// hotDispatchOp is the op handle() runs: op, or hotSettleFailedOp.
func hotDispatchOp(op string, settleErr error) string {
	if settleErr != nil {
		return hotSettleFailedOp
	}
	return op
}

// hotPressureVictims lists the hot pauses in force in the order memory
// pressure stops them: first those whose stop frees their RAM without filling
// it first (not an on-demand restore still prefaulting), largest first, then
// oldest first.
func hotPressureVictims() []string {
	type cand struct {
		id      string
		pending bool
		ramMb   int
		at      int64
	}
	hotMu.Lock()
	cs := make([]cand, 0, len(hotEntries))
	for id, e := range hotEntries {
		if !e.ending {
			cs = append(cs, cand{id: id, ramMb: e.marker.RamMb, at: e.marker.PausedAtMs})
		}
	}
	hotMu.Unlock()
	for i := range cs {
		if v := hotVM(cs[i].id); v != nil {
			cs[i].pending = hotPrefaultPending(v)
		}
	}
	sort.Slice(cs, func(i, j int) bool {
		a, b := cs[i], cs[j]
		if a.pending != b.pending {
			return !a.pending
		}
		if a.ramMb != b.ramMb {
			return a.ramMb > b.ramMb
		}
		return a.at < b.at
	})
	ids := make([]string, len(cs))
	for i, c := range cs {
		ids[i] = c.id
	}
	return ids
}

// hotPressureLoop spills the oldest hot pause while the host is at its
// spill line, and ends once no hot pause is left.
func hotPressureLoop(gap time.Duration) {
	for {
		time.Sleep(gap)
		hotRelievePressure()
		hotMu.Lock()
		if len(hotEntries) == 0 {
			hotWatching = false
			hotMu.Unlock()
			return
		}
		hotMu.Unlock()
	}
}

// hotRelievePressure spills hot pauses (hotPressureVictims' order) until the
// host is below its spill line or none is left. Returns how many it spilled.
func hotRelievePressure() int {
	n := 0
	for _, id := range hotPressureVictims() {
		pct, ok := hotMemPressure()
		if !ok || pct < hotPauseSpillPct() {
			break
		}
		_ = hotSpillOf(id, "", fmt.Sprintf("host memory at %.0f%%", pct), true)
		n++
	}
	return n
}

// hotPauseAdoptAtStartup takes back the hot pauses an earlier agent left
// (their markers), after recoverRunningVMs: a VM recovery adopted keeps what is
// left of its window, one that is gone becomes a disk-only stop. A VM recovery
// still holds (its probe not answered yet) is decided once recovery has: it is
// adopted, or recovery gives it up (recovery.PendingMaxHeld). Calling a held
// VM gone earlier would write a disk-only stop-meta that makes recovery kill a
// live, paused VM as the leftover of a stop. Nor before one that is ending here has
// stopped running.
func hotPauseAdoptAtStartup() {
	if n := hotResendEndsAtStartup(); n > 0 {
		log.Printf("[hot-pause] %d end report(s) an earlier agent left are sent again", n)
	}
	entries, err := os.ReadDir(filepath.Join(dataRoot, "vms"))
	if err != nil {
		return
	}
	for _, d := range entries {
		if !d.IsDir() || !strings.HasPrefix(d.Name(), "sbx_") {
			continue
		}
		id := d.Name()
		m, ok := readHotMarker(jailDirFor(id))
		if !ok {
			continue
		}
		undecided := func() bool {
			return hotVM(id) == nil && (isPendingRecovery(id) || vmEnding(id) && vmMayRun(id))
		}
		if undecided() {
			go func() {
				for end := time.Now().Add(recovery.PendingMaxHeld + time.Minute); time.Now().Before(end) && undecided(); {
					time.Sleep(2 * time.Second)
				}
				hotAdoptOne(id, m)
			}()
			continue
		}
		hotAdoptOne(id, m)
	}
}

func hotAdoptOne(sandboxID string, m hotMarker) {
	unlock := hotLock(sandboxID)
	defer unlock()
	if isHotPaused(sandboxID) {
		return
	}
	if hotVM(sandboxID) == nil {
		_ = hotEndUntracked(sandboxID, m, 0, "its VM did not survive the agent restart")
		return
	}
	log.Printf("[hot-pause] %s adopted after an agent restart, %dms of its window left", sandboxID, m.DeadlineMs-hotNow().UnixMilli())
	armHotEntry(sandboxID, m)
}

func hotMarkerPath(jailDir string) string { return filepath.Join(jailDir, hotPauseMarkerName) }

func writeHotMarker(jailDir string, m hotMarker) error {
	b, err := json.Marshal(m)
	if err != nil {
		return err
	}
	tmp := hotMarkerPath(jailDir) + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, hotMarkerPath(jailDir))
}

func readHotMarker(jailDir string) (hotMarker, bool) {
	var m hotMarker
	b, err := os.ReadFile(hotMarkerPath(jailDir))
	if err != nil || json.Unmarshal(b, &m) != nil || m.Token == "" {
		return hotMarker{}, false
	}
	return m, true
}

func removeHotMarker(jailDir string) {
	if err := os.Remove(hotMarkerPath(jailDir)); err != nil && !os.IsNotExist(err) {
		log.Printf("[hot-pause] removing %s: %v", hotMarkerPath(jailDir), err)
	}
}

// hotPauseCompletionResult is a hot pause's sandbox.stop completion result. No
// memorySaved: nothing is saved yet, the memory is only in the paused VM. The
// stop that ends the pause reports what it saved (hot-pause-ended).
func hotPauseCompletionResult(window time.Duration) map[string]any {
	return map[string]any{
		"hotPause": map[string]any{"v": hotPauseWireVersion, "windowS": int(window / time.Second)},
	}
}

// ── the end report: durable until the control plane has it ─────────────────
//
// What a hot pause's end left is written to <jail>/hot-pause-ended.json BEFORE
// the pause's marker goes (so a restart always finds one of the two), and sent
// until the control plane answers it for good: ended, or nothing of that pause
// to end (a newer stop, a start, a delete). It answers pending while the
// pause's own completion has not landed yet (a report can overtake it), and
// the report is sent again. The file goes only after a final answer; a report
// left by an earlier agent is sent again at startup.

const hotEndReportName = "hot-pause-ended.json"

type hotEndReport struct {
	Token string `json:"token"`
	Saved bool   `json:"saved"`
	Known bool   `json:"known"`
	Why   string `json:"why,omitempty"`
}

type hotEndOutcome int

const (
	hotEndDone  hotEndOutcome = iota // answered for good: the file goes
	hotEndRetry                      // not yet (pending, a 5xx, no answer): sent again
)

var (
	hotSendersMu sync.Mutex
	hotSenders   = map[string]bool{}
	// hotSendersWG counts the senders running (a test waits for them).
	hotSendersWG sync.WaitGroup
	// hotEndBackoff is the wait before the n-th resend (1-based).
	hotEndBackoff = func(n int) time.Duration {
		if n > 6 {
			return time.Minute
		}
		return time.Second << (n - 1)
	}
)

func hotEndReportPath(sandboxID string) string {
	return filepath.Join(jailDirFor(sandboxID), hotEndReportName)
}

func readHotEndReport(sandboxID string) (hotEndReport, bool) {
	var r hotEndReport
	b, err := os.ReadFile(hotEndReportPath(sandboxID))
	if err != nil || json.Unmarshal(b, &r) != nil || r.Token == "" {
		return hotEndReport{}, false
	}
	return r, true
}

// hotRecordEnd records what a hot pause's end left, durably, then lets its
// marker go and sends the report. The caller holds hotLock.
func hotRecordEnd(sandboxID, token string, saved, known bool, why string) {
	jail := jailDirFor(sandboxID)
	b, _ := json.Marshal(hotEndReport{Token: token, Saved: saved, Known: known, Why: why})
	if err := writeJSONDurable(hotEndReportPath(sandboxID), json.RawMessage(b)); err != nil {
		log.Printf("[hot-pause] %s: the end report could not be kept on disk (%v); sent from memory", sandboxID, err)
		removeHotMarker(jail)
		hotSendersWG.Add(1)
		go func() {
			defer hotSendersWG.Done()
			hotSendEndOnce(sandboxID, hotEndReport{Token: token, Saved: saved, Known: known, Why: why})
		}()
		return
	}
	removeHotMarker(jail)
	hotSendEnd(sandboxID)
}

// hotSendEnd sends the sandbox's recorded end report until it is answered for
// good, one sender per sandbox; a newer report written meanwhile is the one
// sent next.
func hotSendEnd(sandboxID string) {
	hotSendersMu.Lock()
	if hotSenders[sandboxID] {
		hotSendersMu.Unlock()
		return
	}
	hotSenders[sandboxID] = true
	hotSendersWG.Add(1)
	hotSendersMu.Unlock()
	go func() {
		defer hotSendersWG.Done()
		defer func() {
			hotSendersMu.Lock()
			delete(hotSenders, sandboxID)
			hotSendersMu.Unlock()
		}()
		for n := 1; ; n++ {
			r, ok := readHotEndReport(sandboxID)
			if !ok {
				return // answered, or the sandbox and its jail are gone
			}
			if hotPostEnded(sandboxID, r) == hotEndDone {
				// Only the report answered: a newer one written meanwhile stays.
				if cur, ok := readHotEndReport(sandboxID); ok && cur.Token == r.Token {
					_ = os.Remove(hotEndReportPath(sandboxID))
				}
				n = 0
				continue
			}
			hotSleep(hotEndBackoff(n))
		}
	}()
}

// hotSendEndOnce is the end report of a pause whose report could not be kept
// on disk: sent until answered, while this agent runs.
func hotSendEndOnce(sandboxID string, r hotEndReport) {
	for n := 1; hotPostEnded(sandboxID, r) != hotEndDone; n++ {
		hotSleep(hotEndBackoff(n))
	}
}

// hotResendEndsAtStartup sends again every end report an earlier agent left.
func hotResendEndsAtStartup() int {
	entries, err := os.ReadDir(filepath.Join(dataRoot, "vms"))
	if err != nil {
		return 0
	}
	n := 0
	for _, d := range entries {
		if d.IsDir() && strings.HasPrefix(d.Name(), "sbx_") {
			if _, ok := readHotEndReport(d.Name()); ok {
				hotSendEnd(d.Name())
				n++
			}
		}
	}
	return n
}

// postHotPauseEnded is one try at telling the control plane a hot pause ended
// with the sandbox stopped, and what that stop saved, so it gives back the host
// capacity it held (hotPause.ts endHotPause).
func postHotPauseEnded(sandboxID string, r hotEndReport) hotEndOutcome {
	body := map[string]any{"captureToken": r.Token, "reason": r.Why}
	if r.Known {
		body["memorySaved"] = r.Saved
	}
	var resp struct {
		Ended   bool `json:"ended"`
		Pending bool `json:"pending"`
	}
	path := fmt.Sprintf("/internal/hosts/%s/sandboxes/%s/hot-pause-ended", hostID, sandboxID)
	code, err := cpPostStatus(path, body, &resp, 10*time.Second)
	switch {
	case err == nil && resp.Pending:
		return hotEndRetry // the pause's own completion has not landed yet
	case err == nil:
		return hotEndDone
	case code >= 400 && code < 500:
		// Refused for good (a malformed report, another host's sandbox):
		// sending it again cannot change the answer.
		log.Printf("[hot-pause] %s: the end report of %s was refused: %v", sandboxID, r.Token, err)
		return hotEndDone
	default:
		return hotEndRetry
	}
}

// hotSystemStopping reports whether the whole host is going down (systemd's
// state is "stopping": a reboot or a poweroff), not just this agent (a roll's
// systemctl restart, which keeps the paused VMs for the next agent to adopt).
var hotSystemStopping = func() bool { return systemIsStopping(hotSystemState, hotSystemStateTimeout) }

// hotSystemState is systemd's answer to is-system-running (a seam for the tests).
var (
	hotSystemState = func(ctx context.Context) (string, error) {
		out, err := exec.CommandContext(ctx, "systemctl", "is-system-running").Output()
		return string(out), err
	}
	hotSystemStateTimeout = 2 * time.Second
)

// systemIsStopping is true only for an exact "stopping" answered in time. Every
// other state (running, degraded, starting, maintenance, ...), no answer and a
// timeout read as "not going down": the guard that keeps every roll's restart
// from spilling. is-system-running exits non-zero for every state but
// "running", so its exit status says nothing; the state is on stdout.
func systemIsStopping(state func(context.Context) (string, error), timeout time.Duration) bool {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, _ := state(ctx)
	if ctx.Err() != nil {
		return false
	}
	return strings.TrimSpace(out) == "stopping"
}

// hotSpillAllIfSystemStopping is the agent's graceful stop: when the host
// itself is going down, every hot pause is spilled first (its memory is
// nowhere else, and the VM scopes stop only after this agent:
// vmScopeArgsCap's Before=); on a plain restart nothing is, and the next agent
// adopts them. Returns how many it started.
func hotSpillAllIfSystemStopping() int {
	hotMu.Lock()
	n := len(hotEntries)
	hotMu.Unlock()
	if n == 0 || !hotSystemStopping() {
		return 0
	}
	return hotSpillAllForShutdown()
}

// hotSpillAllForShutdown spills every hot pause in force: each counted as a
// stop in flight, so drainInFlightCommands waits for them (up to its bound,
// inflightDrainTimeout) as for any stop. A stop that rolls back leaves its VM
// paused in place. Returns how many it started.
func hotSpillAllForShutdown() int {
	type hot struct{ id, token string }
	var all []hot
	hotMu.Lock()
	for id, e := range hotEntries {
		if !e.ending {
			all = append(all, hot{id, e.marker.Token})
		}
	}
	hotMu.Unlock()
	for _, h := range all {
		done := hotTrackSpill(h.token) // before the drain counts what is in flight
		go func() {
			defer done()
			if err := hotSpillOf(h.id, h.token, "the agent is stopping", false); err != nil {
				log.Printf("[hot-pause] %s: %v; adopted by the next agent", h.id, err)
			}
		}()
	}
	if len(all) > 0 {
		log.Printf("[hot-pause] shutdown: spilling %d hot pause(s) before the agent stops", len(all))
	}
	return len(all)
}
