package main

// HOT PAUSE: a pause that keeps the VM in place for a few seconds.
//
// A granted org's POST /v1/sandboxes/:id/pause sends sandbox.stop with
// hotPauseSec (the control plane's hotPauseSecondsFor: limits.org_overrides
// [org].hotPause, at most 60, behind flags.hot_pause). Instead of today's stop
// (pauseAndSave: freeze, pause, memory image, kill), this host pauses the VM's
// vCPUs where it is (ch-remote pause), answers the stop at once, and arms a
// timer for the window:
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
//	any other command          sandbox.delete/delete_dir unpause it and run on
//	                           a live VM; egress policy ops act on the TAP it
//	                           kept; every other op (snapshot, archive,
//	                           transfer, backup, push_snap, resize...) spills
//	                           first and then runs on the stopped sandbox it
//	                           would have found.
//	host memory pressure       the oldest hot pause spills, one at a time,
//	                           while the VM slice (or the host) is at or over
//	                           PT_HOT_PAUSE_SPILL_PCT (default 85).
//	agent restart              the marker (<jail>/hot-pause.json) is read at
//	                           startup: a VM recovery adopted is adopted again
//	                           with what is left of its window (spilled at once
//	                           when none is left); a VM that is gone leaves a
//	                           disk-only stop, so the next start cold-boots the
//	                           kept disk and never resumes an older memory image,
//	                           unless the spill's own stop finished before the
//	                           agent went (its capture names the pause's token):
//	                           that stop is kept. A graceful shutdown waits for a
//	                           spill under way as for any stop in flight.
//
// Every end of a hot pause that leaves the sandbox stopped is reported to the
// control plane (POST .../hot-pause-ended), which then gives the host's
// capacity back; the control plane counts it as held until then (apps/api
// hotPause.ts).
//
// What it risks: until the spill has run, the memory is only in the paused VM.
// A host reboot or the VM's hypervisor dying inside the window loses it (the
// disk is kept; the next start cold-boots it), where today's stop has it on disk
// at once. An agent restart or crash does not (the VM is adopted, above).
//
// Not hot-paused (the stop runs as before): a VM with a GPU, a root volume or
// any volume mount, a cell, a rootfs waiting for repair, a stop that asks to
// discard memory or names a hung guest, and every stop while the host is under
// memory pressure or PT_HOT_PAUSE=0.

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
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
	// VM was paused in place again for a retry). In memory only: a restart
	// adopts the pause with none, and spills it at once.
	failedStops int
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
	hotReportEnded = postHotPauseEnded
	hotVM          = func(sandboxID string) *vmEntry {
		vmsMu.Lock()
		defer vmsMu.Unlock()
		return vms[sandboxID]
	}
	hotApplyEgress = applyEgressPolicy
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
	e := &hotEntry{marker: m, failedStops: failedStops}
	why := "its window ended"
	if failedStops > 0 {
		why = fmt.Sprintf("retry %d of its stop", failedStops)
	}
	hotMu.Lock()
	hotEntries[sandboxID] = e
	// Only this pause: a timer that fired as a resume took it must not end the
	// next one.
	e.timer = hotAfterFunc(left, func() { hotSpillOf(sandboxID, m.Token, why, true) })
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
// guest runs. A VM that will not resume is spilled first, so the start that
// follows finds today's stopped sandbox.
func hotResume(sandboxID string, egress func() error) (string, bool) {
	// Every start of every sandbox asks: one that was never hot-paused here
	// takes no lock (and leaves none behind).
	if !isHotPaused(sandboxID) {
		return "", false
	}
	unlock := hotLock(sandboxID)
	defer unlock()
	e := takeHotEntry(sandboxID)
	if e == nil {
		return "", false
	}
	defer endHotEntry(sandboxID)
	v := hotVM(sandboxID)
	if v == nil {
		hotEndGone(sandboxID, e.marker, "its VM was gone at the resume")
		return "", false
	}
	if egress != nil {
		if err := egress(); err != nil {
			log.Printf("[hot-pause] %s: the start's egress policy did not apply to the kept TAP (%v); spilling so the start builds a fresh one", sandboxID, err)
			hotSpillEntry(sandboxID, e, "its egress policy could not be applied in place", false)
			return "", false
		}
	}
	t0 := hotNow()
	if out, err := hotCHResume(sandboxID, v.apiSock); err != nil {
		log.Printf("[hot-pause] %s: ch-remote resume failed (%v: %s); spilling so the start finds a stopped sandbox", sandboxID, err, strings.TrimSpace(string(out)))
		hotSpillEntry(sandboxID, e, "the in-place resume failed", false)
		return "", false
	}
	hotAfterResume(sandboxID)
	removeHotMarker(v.jailDir)
	log.Printf("[hot-pause] %s resumed in place in %dms after %dms paused", sandboxID, hotNow().Sub(t0).Milliseconds(), t0.UnixMilli()-e.marker.PausedAtMs)
	return v.ip, true
}

// hotSpill ends a hot pause by stopping the sandbox as the pause would have,
// for a command that must find it stopped (no retry: see hotSpillEntry).
func hotSpill(sandboxID, why string) { hotSpillOf(sandboxID, "", why, false) }

// hotSpillOf is hotSpill of the pause under token only ("" = whichever is in
// force). retry: a stop that rolls back leaves the VM paused in place for a
// later try (the window's timer and memory pressure); without it, the sandbox
// is stopped disk-only at once (a command waits for it).
func hotSpillOf(sandboxID, token, why string, retry bool) {
	unlock := hotLock(sandboxID)
	defer unlock()
	t := hotPauseToken(sandboxID)
	if t == "" || (token != "" && t != token) {
		return
	}
	if e := takeHotEntry(sandboxID); e != nil {
		defer endHotEntry(sandboxID)
		if retry {
			defer hotTrackSpill(t)()
		}
		hotSpillEntry(sandboxID, e, why, retry)
	}
}

// hotSpillEntry runs the stop and reports it. The caller holds hotLock and has
// taken e out of the registry. retry: see hotSpillOf.
func hotSpillEntry(sandboxID string, e *hotEntry, why string, retry bool) {
	markSandboxBusy(sandboxID)
	defer clearSandboxBusy(sandboxID)
	t0 := hotNow()
	v := hotVM(sandboxID)
	if v == nil {
		hotEndGone(sandboxID, e.marker, why+"; its VM was gone")
		return
	}
	// What the stop would wait for, waited for with the guest still paused.
	hotAwaitPriorStop(sandboxID)
	if v = hotVM(sandboxID); v == nil {
		hotEndGone(sandboxID, e.marker, why+"; its VM was gone")
		return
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
		return
	default:
		// The stop gave up and left the VM running (pauseAndSave's rollback),
		// where today's stop answers "running" and the box keeps its memory.
		// The control plane has it stopped since the pause, so it may not run:
		// it is paused in place again and the stop tried later, its memory
		// still whole. Only once the retries are spent (or for a command that
		// must find it stopped now) is it stopped disk-only: its memory lost,
		// its disk kept.
		if retry && e.failedStops < len(hotSpillRetryGaps) && hotRepause(sandboxID, e, err) {
			return
		}
		log.Printf("[hot-pause] %s: the spill's stop failed (%v) after %d retries; stopping disk-only", sandboxID, err, e.failedStops)
		if cur := hotVM(sandboxID); cur != nil {
			if derr := hotStopDiskOnly(sandboxID, cur, "a hot pause's stop failed ("+err.Error()+")", e.marker.Token); derr != nil {
				log.Printf("[hot-pause] %s: the disk-only stop failed too: %v", sandboxID, derr)
			}
		}
	}
	jail := jailDirFor(sandboxID)
	removeHotMarker(jail)
	saved, known := stopMemorySaved(jail)
	log.Printf("[hot-pause] %s spilled (%s) in %dms, memory saved=%v known=%v", sandboxID, why, hotNow().Sub(t0).Milliseconds(), saved, known)
	go hotReportEnded(sandboxID, e.marker.Token, saved, known, why)
}

// hotRepause pauses in place again a VM whose spill's stop rolled back (stopErr)
// and arms the next try, keeping its marker: true when it is paused and armed.
// The caller holds hotLock; its endHotEntry leaves the new entry alone (it is
// not ending). False (the VM is gone, its stop-snap cannot be cleared, or it
// will not pause) leaves it running for the caller's disk-only stop.
func hotRepause(sandboxID string, e *hotEntry, stopErr error) bool {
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
	gap := hotSpillRetryGaps[e.failedStops]
	log.Printf("[hot-pause] %s: the spill's stop failed (%v); paused in place again, retry %d of %d in %s", sandboxID, stopErr, e.failedStops+1, len(hotSpillRetryGaps), gap)
	armHotEntryAt(sandboxID, e.marker, hotNow().Add(gap), e.failedStops+1)
	return true
}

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
			removeHotMarker(jail)
			log.Printf("[hot-pause] %s ended (%s): its own stop had finished (memory saved=%v), kept", sandboxID, why, saved)
			go hotReportEnded(sandboxID, m.Token, saved, true, why)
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
	removeHotMarker(jail)
	log.Printf("[hot-pause] %s ended (%s): stopped disk-only, the next start cold-boots", sandboxID, why)
	go hotReportEnded(sandboxID, m.Token, false, true, why)
}

// hotUnpause ends a hot pause by letting the VM run again, for a command that
// wants the live VM (a delete). Nothing is reported: the command owns what
// happens next.
func hotUnpause(sandboxID, why string) {
	unlock := hotLock(sandboxID)
	defer unlock()
	e := takeHotEntry(sandboxID)
	if e == nil {
		return
	}
	defer endHotEntry(sandboxID)
	v := hotVM(sandboxID)
	if v == nil {
		removeHotMarker(jailDirFor(sandboxID))
		return
	}
	if out, err := hotCHResume(sandboxID, v.apiSock); err != nil {
		log.Printf("[hot-pause] %s: resume for %s failed (%v: %s)", sandboxID, why, err, strings.TrimSpace(string(out)))
	}
	removeHotMarker(v.jailDir)
	log.Printf("[hot-pause] %s unpaused for %s", sandboxID, why)
}

// hotPauseOpsInPlace act on what a hot pause keeps (the TAP), not on the guest.
var hotPauseOpsInPlace = map[string]bool{
	"sandbox.egress_policy":  true,
	"sandbox.egress_blocked": true,
}

// hotBeforeCommand settles a hot pause before a command for its sandbox runs
// (handle(), the dispatch choke point): see the table at the top of this file.
func hotBeforeCommand(op, sandboxID, commandID string) {
	if sandboxID == "" || !isHotPaused(sandboxID) {
		return
	}
	switch {
	case op == "sandbox.start", hotPauseOpsInPlace[op]:
	case op == "sandbox.stop" && hotPauseToken(sandboxID) == commandID:
		// The pause's own stop, delivered again: answered as paused.
	case op == "sandbox.delete", op == "sandbox.delete_dir":
		hotUnpause(sandboxID, op)
	default:
		hotSpill(sandboxID, op+" arrived")
	}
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
		hotSpillOf(id, "", fmt.Sprintf("host memory at %.0f%%", pct), true)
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
// live, paused VM as the leftover of a stop.
func hotPauseAdoptAtStartup() {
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
		if hotVM(id) == nil && isPendingRecovery(id) {
			go func() {
				for end := time.Now().Add(recovery.PendingMaxHeld + time.Minute); time.Now().Before(end) && hotVM(id) == nil && isPendingRecovery(id); {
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
		hotEndGone(sandboxID, m, "its VM did not survive the agent restart")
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

// postHotPauseEnded tells the control plane a hot pause ended with the sandbox
// stopped, and what that stop saved, so it gives back the host capacity it held.
// Retried for about ten minutes: the control plane keeps the capacity booked
// until it hears this, or until its own bound runs out (hotPause.ts
// HOT_PAUSE_HOLD_MAX_S).
func postHotPauseEnded(sandboxID, token string, saved, known bool, why string) {
	body := map[string]any{"captureToken": token, "reason": why}
	if known {
		body["memorySaved"] = saved
	}
	path := fmt.Sprintf("/internal/hosts/%s/sandboxes/%s/hot-pause-ended", hostID, sandboxID)
	var err error
	for i, wait := 0, time.Second; i < 14; i, wait = i+1, time.Duration(min64(int64(wait*2), int64(time.Minute))) {
		if err = postJSONTimeout(path, body, nil, 10*time.Second); err == nil {
			return
		}
		time.Sleep(wait)
	}
	log.Printf("[hot-pause] %s: could not report the end of its hot pause: %v", sandboxID, err)
}
