//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
)

// Epoch states in state.json.
const (
	epActive    = "active"
	epFrozen    = "frozen"
	epUploading = "uploading"
)

type epochRec struct {
	E        int    `json:"e"`
	State    string `json:"state"`
	CommitID string `json:"commitId,omitempty"`
	Crash    bool   `json:"crash,omitempty"`
	// LiveCrash: a crash epoch of a guest that kept running (freezeSwitch's
	// fallback), whose journal replay must be kept off the device
	// (shieldReplay). Crash stays false for it: a build that does not know
	// this field commits the image as the guest wrote it, unreplayed (the
	// kernel replays its journal at the next mount), rather than replay it
	// into the base under the running guest.
	LiveCrash bool `json:"liveCrash,omitempty"`
	// FirstWrite (unix ns) is the epoch's first write, recorded as it
	// happens and when the epoch is frozen: the age of the oldest unsaved
	// write survives a restart. An active epoch holding only thaw noise has
	// none (noteWrite, unsavedSince).
	FirstWrite int64 `json:"firstWrite,omitempty"`
}

// mountState is state.json, written durably on every transition.
type mountState struct {
	MountID       string     `json:"mountId"`
	VolumeID      string     `json:"volumeId"`
	OrgID         string     `json:"orgId"`
	SandboxID     string     `json:"sandboxId"`
	JailDir       string     `json:"jailDir"`
	MountPath     string     `json:"mountPath"`
	Generation    int        `json:"generation"`
	ReadOnly      bool       `json:"readOnly"`
	SubPath       string     `json:"subPath"`
	S3Prefix      string     `json:"s3Prefix"`
	Policy        Policy     `json:"policy"`
	MountedCommit CommitRef  `json:"mountedCommit"`
	BaseCommitID  string     `json:"baseCommitId"`
	BaseRef       CommitRef  `json:"baseRef"`
	Epochs        []epochRec `json:"epochs"`
	NextEpoch     int        `json:"nextEpoch"`
	DevID         int        `json:"devId"`
	BootID        string     `json:"bootId"`
	Closed        bool       `json:"closed,omitempty"`
	Orphan        bool       `json:"orphan,omitempty"`
	LastCommitID  string     `json:"lastCommitId,omitempty"`
	LastCommitAt  time.Time  `json:"lastCommitAt,omitempty"`
	UnflushedAt   time.Time  `json:"unflushedAt,omitempty"`
	// LastLogical and LastFiles are the base image's usage, sent again when
	// the base is resubmitted.
	LastLogical int64 `json:"lastLogical,omitempty"`
	// DeviceBytes: the size a root disk's base was grown to when it opened
	// (VolMount.DeviceBytes). A base rebuilt from an older image is grown to
	// it again, so it always matches the epochs sized from it.
	DeviceBytes int64 `json:"deviceBytes,omitempty"`
	LastFiles   int64 `json:"lastFiles,omitempty"`
	// PendingJobs are this mount's side commits not yet seen merged, oldest
	// first. Kept here, not only in memory, so a pull after a daemon restart
	// still waits for the mount's own queued writes to reach head.
	PendingJobs []pendingJob `json:"pendingJobs,omitempty"`
	// Replayed is set once a crash epoch's journal replay became part of the
	// base: the device no longer holds the bytes a paused guest's memory
	// expects, so the mount can never back a memory resume again.
	Replayed bool `json:"replayed,omitempty"`
	// SealedChains are the generations of this mount whose flush chains this
	// generation's replay sealed. Once a commit of this generation is head
	// they are pruned (pruneSealedChains) down to their seals, an empty one
	// too: each seal keeps that generation's writer refused.
	SealedChains []sealedChain `json:"sealedChains,omitempty"`
	// Synced is set when a closed mount's overlays were made durable: they
	// survive a host reboot and keep retrying their commit after it.
	Synced bool `json:"synced,omitempty"`
	// Fenced: the control plane answered mount_fenced, so this generation is
	// no longer the writer (markFenced). Kept across a daemon restart.
	Fenced bool `json:"fenced,omitempty"`
	// LocalWrites: a read-only mount shown through a guest view (VolMount.View).
	// Its device takes writes into an overlay that is never committed: a
	// drive-mode catch-up writes head's files through it. MountedCommit is
	// then the commit whose files the view shows.
	LocalWrites bool `json:"localWrites,omitempty"`
	// Drive: a read/write mount of a drive-mode volume (VolMount.Drive).
	Drive bool `json:"drive,omitempty"`
	// Toward are the commits a view's catch-up began writing and did not
	// finish (it failed part way, or the host-agent stopped under it): the
	// view shows MountedCommit's files except where one of these changed
	// them, which may be at that commit's version. The next catch-up
	// rewrites those paths too. A finished catch-up clears them.
	Toward []CommitRef `json:"toward,omitempty"`
}

// writable reports whether the device takes writes: every read/write mount,
// and a read-only view (its writes stay on this host).
func (s *mountState) writable() bool { return !s.ReadOnly || s.LocalWrites }

// pendingJob is one queued side commit of the mount.
type pendingJob struct {
	JobID    string `json:"jobId"`
	CommitID string `json:"commitId"`
	// BaseID is the commit the side commit was submitted against: a
	// resubmission diffs from there, so it carries the same changes.
	BaseID    string `json:"baseId"`
	Resubmits int    `json:"resubmits,omitempty"`
	// Origin is the side commit a resubmission carries ("" for one that
	// is no resubmission): the first one that failed.
	Origin string `json:"origin,omitempty"`
}

// MountStats is a mount's live counters.
type MountStats struct {
	MountID    string `json:"mountId"`
	Generation int    `json:"generation"`
	SandboxID  string `json:"sandboxId"`
	ReadOnly   bool   `json:"readOnly"`
	// DirtyBytes: what a commit still has to take (0 for a clean mount).
	DirtyBytes int64 `json:"dirtyBytes"`
	// NoiseBytes: the last thaw's superblock bookkeeping a clean mount
	// holds, which no commit takes (onlyThawNoise) and DirtyBytes leaves
	// out. A stop's late-write check still counts it.
	NoiseBytes int64 `json:"noiseBytes,omitempty"`
	// SaveSeq: the oldest live epoch, the one the next landing commit
	// takes. It only grows as commits land (a generation's epochs are
	// numbered in order and persist), so it orders samples of DirtyBytes
	// against the figure a commit carries (SaveFigure.Seq).
	SaveSeq       int64     `json:"saveSeq,omitempty"`
	Epochs        int       `json:"epochs"`
	PendingEpochs int       `json:"pendingEpochs"`
	BaseCommitID  string    `json:"baseCommitId"`
	LastCommitID  string    `json:"lastCommitId,omitempty"`
	LastCommitAt  time.Time `json:"lastCommitAt,omitempty"`
	Unflushed     bool      `json:"unflushed"`
	Clean         bool      `json:"clean"` // nothing left to commit
	Closed        bool      `json:"closed"`
	LastError     string    `json:"lastError,omitempty"`
	Reads         int64     `json:"reads"`
	Writes        int64     `json:"writes"`
	Flushes       int64     `json:"flushes"`
	ColdReads     int64     `json:"coldReads"`
	Device        Device    `json:"device"`
	// UnsavedSince: the oldest write not yet in a commit (zero: none).
	UnsavedSince time.Time `json:"unsavedSince,omitempty"`
	// ReportSave: the policy puts this mount in the heartbeat's volSave.
	ReportSave bool `json:"reportSave,omitempty"`
	// Backpressure: writes are being slowed (Policy.RpoTargetS, or the
	// older BackpressureS/Bytes).
	Backpressure bool `json:"backpressure,omitempty"`
	// ThrottleBps: the write rate backpressure allows now, bytes/s (0: not
	// slowed). RpoTargetS: the mount's bounded RPO (0: none). DrainBps: how
	// fast its commits drain dirty bytes. RpoCuts: cadence commits taken
	// crash-consistently on the RPO's deadline.
	ThrottleBps int64 `json:"throttleBps,omitempty"`
	RpoTargetS  int64 `json:"rpoTargetS,omitempty"`
	DrainBps    int64 `json:"drainBps,omitempty"`
	RpoCuts     int64 `json:"rpoCuts,omitempty"`
	// VolumeDeleted: the control plane deleted the volume under this open
	// mount. Its writes can no longer be saved; it is neither unflushed nor
	// waiting on a commit.
	VolumeDeleted bool `json:"volumeDeleted,omitempty"`
	// Faulted: a memory fault hit one of the mount's live epoch files. It
	// fails every request and commits nothing; a new daemon reopens it from
	// its files (the host agent hands the daemon off).
	Faulted bool `json:"faulted,omitempty"`
	// Wedged: the host agent fenced the mount after its state lock stayed
	// held past any state write (Mount.Wedge). Every new request fails with
	// EIO; its commits go on, so what the guest was acknowledged still lands.
	Wedged bool `json:"wedged,omitempty"`
}

// Mount is one generation of one volume mount on this host.
type Mount struct {
	d   *Daemon
	dir string

	stMu sync.Mutex
	st   mountState
	// view: the part of st that Stats and Info report, published whenever
	// stMu is held to read or save st, so /v1/stats never waits on stMu
	// (held across a state.json write that a loaded disk can stall).
	view atomic.Pointer[stView]
	// logView: LogApplied's last answer, for the same reason (adoptMu);
	// logSeen: when adoptMu was last seen free (a monoclock stamp), which dates it.
	logView atomic.Pointer[[]AdoptEntry]
	logSeen atomic.Int64

	dev    *ublk.Device
	device Device

	ls   atomic.Pointer[layerSet]
	lsMu sync.Mutex

	wmu      sync.RWMutex // writes vs the epoch switch
	stripes  [512]sync.Mutex
	inflight atomic.Int64 // writes in flight

	// gone: retire took the mount out of the registry (under d.mu). It
	// commits nothing more.
	gone atomic.Bool
	// baseMu orders base.bin writes; baseGen names the newest one wanted.
	baseMu  sync.Mutex
	baseGen atomic.Int64
	// baseOnDisk is the map base.bin holds, when this process wrote it
	// (under baseMu): the next write rewrites only the leaves it changed.
	baseOnDisk *ImageMap
	baseWG     sync.WaitGroup
	freezeMu   sync.Mutex // one guest freeze sequence at a time
	// thawUnconfirmed: a thaw that ended a freeze timed out, and may still
	// be queued in the guest (see freezeGuest). Guarded by freezeMu.
	thawUnconfirmed bool
	commitMu        sync.Mutex // one commit in flight
	// cpRetry: the control plane retry schedule of the commit that needed
	// one (cpRetryState). Under commitMu.
	cpRetry cpRetryState
	// retryYield counts callers waiting on a commit try; a background try's
	// retries end for them, and retryKickCh wakes one pausing (yieldRetries).
	retryYield    atomic.Int32
	retryKickOnce sync.Once
	retryKickCh   chan struct{}
	// switchMu is held by the commit in flight from its start until its
	// epoch switch is done (the guest thawed): what a stream step's hold
	// waits for (StreamHolderPrefix), not the rest of the commit.
	switchMu sync.Mutex
	// uploading: a try is committing an epoch it already took (its guest
	// thawed): an explicit commit may cut its own epoch meanwhile
	// (cutAhead).
	uploading atomic.Bool
	// cutCancel cancels the cut ahead in flight (its guest sync and freeze),
	// nil when there is none; under cutMu. cutBarred counts the pauses and
	// shutdowns waiting for freezeMu: no cut starts while one waits
	// (preemptCut).
	cutMu     sync.Mutex
	cutCancel context.CancelCauseFunc
	cutBarred atomic.Int32

	// adopt: files a drive-mode sync copied in from head, by path, until a
	// commit indexes them (see AdoptEntry).
	adoptMu sync.Mutex
	adopt   map[string]AdoptEntry
	// adoptNext: a copy record not yet in place for a path whose record in
	// adopt is (PlacedAt set). It waits here until its rename is reported
	// (Placed promotes it) or a commit settles the path; meanwhile both go
	// to the index, which adopts whichever copy the guest holds.
	adoptNext map[string]AdoptEntry
	// logRecs: the adopted copies and removals the drive change log made, by
	// path, kept past the commit that settles their adoption (see logRecFile).
	logRecs map[string]AdoptEntry
	// fromHead: blocks of head a sync or the change log is copying into the
	// guest, by sha, with when each was named (see FromHead).
	fromHeadMu sync.Mutex
	fromHead   map[Sha]time.Time
	// coldReopen: this Mount reopened a closed generation under a guest that
	// booted cold (no memory image). Set by Open before the loop starts; the
	// restored records lose their PlacedAt (see takeAdoptStash).
	coldReopen bool
	// cleanCut (unix ns, commitMu): set by freezeSwitch when the guest's
	// sync or freeze left nothing new on the device: every guest change
	// that completed before it is in the base. 0: not known.
	cleanCut atomic.Int64
	// carrierAt is when the loop may next look for removed copies to carry
	// (see carrierWanted).
	carrierAt time.Time
	// holdUntil (a monoclock stamp): a drive-mode sync is writing into the guest,
	// and no commit starts before it ends or this passes, so none captures
	// a file mid-write. A closing mount's final commit never waits.
	holdUntil atomic.Int64
	// holdMu guards holds, the live hold of each holder (unix nanos until;
	// holdUntil is their max), and holdSeq, which counts each holder's calls
	// so a hold that waited out a commit renews itself only if that holder
	// did not release (or hold again) meanwhile.
	holdMu  sync.Mutex
	holds   map[string]int64
	holdSeq map[string]uint64
	// stepping: copy-step holders (StepHolderPrefix) whose hold is past
	// its wait for the commit in flight, so the step may be recording and
	// placing copies now (see awaitCopySteps). Under holdMu.
	stepping map[string]bool

	flushCh chan struct{}
	// guestFlush: the pending flushCh signal is a guest FLUSH (paced).
	guestFlush atomic.Bool
	// lastPause: how long the last commit freeze held the guest.
	lastPause atomic.Int64
	probing   atomic.Bool // a guest writeback probe is running (probeGuest)
	awaiting  atomic.Bool // a follower waits for the oldest merge (awaitOldestJob)
	commitCh  chan *commitWaiter
	stopCh    chan struct{}
	stopOnce  *sync.Once
	loopDone  chan struct{}
	closed    atomic.Bool
	// reopened: a later Open took this closed generation over with a new
	// Mount. This one's reports are stale from then on (an "unmounted" from
	// its drain would park the live mount the reopen just reported), it is
	// never retired (the reopen loads its directory), and no commit starts
	// on it. Set and cleared under d.mu.
	reopened atomic.Bool
	// pruning is set while pruneSealedChains runs.
	pruning atomic.Bool
	// superseded: past its last commit, this Mount's directory belongs to
	// the reopen loading it. Nothing of this Mount writes there any more
	// (saveStateLocked, persistBase, mergeDown).
	superseded atomic.Bool
	// replaying: create has not finished laying the lost generation's
	// flushes over the base. state.json is not written until it has, so a
	// retried open or a restarted daemon finds no mount to load and the
	// replay runs again from the start.
	replaying atomic.Bool
	// reopenSeq counts the Opens that took this Mount over (under d.mu),
	// so a parked reopen knows whether another took it since (parkReopen).
	reopenSeq int
	// closeMu is held for the whole of Close: a reopen waits for it
	// (Daemon.quiesce).
	closeMu sync.Mutex
	// reportMu serializes report.
	reportMu sync.Mutex
	// ext4: what the mount last told the control plane about the ext4
	// features its image carries that the host does not handle
	// (noteExt4Features).
	ext4 ext4State
	// fenced: the control plane refused this generation's commits for good
	// (a root disk started elsewhere). It commits nothing more.
	fenced atomic.Bool
	// faulted: a memory fault hit one of this mount's live epoch files
	// (notePanic). It serves no request and commits nothing until the
	// daemon is replaced and reopens it from its files.
	faulted atomic.Bool
	// wedged: the host agent fenced this mount after its state lock stayed
	// held for minutes (Wedge). It fails every new request with EIO until it
	// closes; the host's other mounts, and the daemon, serve on.
	wedged atomic.Bool
	// wedgeMsg: the error Wedge set, cleared from lastErr with the fence.
	wedgeMsg atomic.Pointer[string]
	// volGone: the control plane answered a commit of this still-open mount
	// with volume_not_found (the volume was deleted). Like fenced, nothing
	// it holds can ever land: it commits nothing more and is retired once
	// its device closes.
	volGone atomic.Bool
	// deferSince: when cadence commits started being put off for a guest
	// writing hard (Policy.SyncBudgetMs). Under commitMu.
	deferSince time.Time
	// putOff: why the last cadence commit was put off without failing (a
	// guest writing hard), until a commit goes ahead; nil: none was. The
	// RPO alerts name it when there is no commit error.
	putOff atomic.Pointer[string]
	// noFreezeSince / noFreezeLast / noFreezeTries: the run of commits
	// whose guest did not freeze, from its first failure to its last (crash
	// fallback); noFreezeStall: the run was told the host is stalled. Under
	// freezeMu.
	noFreezeSince time.Time
	noFreezeLast  time.Time
	noFreezeTries int
	noFreezeStall bool
	// shieldEp / shieldUnits: the epoch the last shieldReplay copied units
	// into, and how many. Such an epoch holds no guest write until its
	// firstWrite is set (onlyShield). shieldEp holds the epoch's id+1 (0:
	// none).
	shieldEp    atomic.Int64
	shieldUnits atomic.Int64
	// freezing: a commit's freeze holds the guest filesystem. The FLUSH the
	// freeze itself sends is the commit's own write-back, already in the
	// epoch it takes; it must not schedule the next commit.
	freezing atomic.Bool
	lastThaw atomic.Int64 // monoclock stamp
	// superRef is the committed superblock onlyThawNoise compares with.
	superRef atomic.Pointer[superRef]
	caps     atomic.Pointer[[]string]
	lastErr  atomic.Pointer[string]
	// lastAlert throttles this mount's unflushed alert (monoclock stamp).
	lastAlert atomic.Int64
	// tooLarge: the last commit failed because the folder tree is too large
	// to index (treeTooLarge). Commits back off to every 15 minutes; a close
	// keeps the changes and the retries go on (stranded).
	tooLarge atomic.Bool
	// diskFull: the last commit could not open the next epoch because the
	// host disk can not hold its files with the reserve left over
	// (ErrHostDiskFull). Reported degraded (HostDiskFullCode); commits back
	// off to every diskFullBackoffMax, each refused before it allocates.
	diskFull atomic.Bool
	// otherImage: a try refused to write over a commit recorded with
	// another image; alerted once per mount, not on every retry.
	otherImage atomic.Bool
	// stranded: closed while tooLarge, its writes kept and retried; the
	// alert for it went out.
	stranded atomic.Bool
	// noAsync: the control plane refused a commit without its index
	// (index_required); this mount indexes inline from then on.
	noAsync atomic.Bool
	// indexSlow: this mount's inline index ran past softIndexBudget. Its
	// commits go without one from then on and the late index follows.
	indexSlow atomic.Bool
	// bp: the mount is past its RPO backpressure limits (backpressure.go);
	// writes are slowed until a commit lands.
	bp    atomic.Bool
	rpoOn atomic.Bool // the policy has an RPO (rpoCheck keeps it)
	// persists: persistFirstWrite goroutines in flight (goPersistFirstWrite),
	// so a caller that is done with the mount's directory can wait them out.
	persists sync.WaitGroup
	// loadedAt (a monoclock stamp): when this process recovered the mount (0: created
	// here), the floor of an epoch of unknown age (rpoCheck).
	loadedAt atomic.Int64
	bpMu     sync.Mutex // guards bpNext
	// bpRate is the write rate backpressure allows, bytes/s (0: none);
	// bpNext is when the next throttled byte may go (a monoclock stamp,
	// the token bucket's clock).
	bpRate atomic.Int64
	bpNext int64
	// bpZeroAt: when the rate first went to 0 while bp was still set (a
	// monoclock stamp; 0: not lifting). setRate keeps bp until bpLiftAfter later.
	bpZeroAt atomic.Int64
	// drainBps is an EWMA of how fast this mount's commits drain their
	// dirty bytes (noteDrain), bytes/s; 0 until the first commit.
	drainBps atomic.Int64
	// fixedNs is an EWMA of the part of this mount's commits that does not
	// scale with their bytes (noteFixed), nanoseconds; 0 until the first.
	fixedNs atomic.Int64
	// commitSince is when the commit try in flight began (a monoclock
	// stamp; 0: none). Set and cleared by commitEpochFinish, under commitMu.
	commitSince atomic.Int64
	// failedAt is when the last commit try failed (noteFailure; a monoclock
	// stamp, 0: none): a breach of the RPO alerts at once only after a try
	// failed (breachDue), not while the first one still retries.
	failedAt atomic.Int64
	// rpoAlert throttles the vold.rpo_breach alert, rpoRiskAlert the
	// vold.rpo_at_risk warning and bpAlert vold.rpo_backpressure (unix nanos).
	rpoAlert     atomic.Int64
	rpoRiskAlert atomic.Int64
	bpAlert      atomic.Int64
	// The backpressure episode (bp set until it lifts, setRate): whether
	// its at-risk and backpressure warnings were raised (once an episode),
	// when it began (monoclock; 0: none) and the most it held unsaved, for
	// the line that says it lifted.
	riskWarned, bpWarned atomic.Bool
	bpSince              atomic.Int64
	bpPeakAge            atomic.Int64
	bpPeakDirty          atomic.Int64
	// rpoCuts counts the cadence commits taken crash-consistently because
	// the RPO's cut deadline passed (or the guest's sync timed out).
	rpoCuts atomic.Int64
	// fixed is when this mount's commits replayed a journal (no brake
	// shortens that), replays what those replays cost (fixedcost.go).
	fixed   fixedStages
	replays replayCosts
	// dropped is the warning of a close that dropped unsaveable changes: a
	// mount whose volume was deleted (markVolumeGone). The close answers it,
	// so the host reports the mount ended instead of unflushed.
	dropped atomic.Pointer[string]
	// journalLost: a closed mount dropped a crash epoch whose journal no
	// replay can make clean, with no later epoch to carry it
	// (dropUnreplayable). It ends failed, with that code.
	journalLost atomic.Bool
	// unreplayAlerted, replayFaultAlerted: the alerts of a set-aside crash
	// epoch and of a replay that fails on the host's side, once per mount.
	unreplayAlerted, replayFaultAlerted atomic.Bool
	// keepAlerted: a drop refused for want of room to keep its copy was
	// alerted (dropUnreplayable). frozenWaitSince (a monoclock stamp) is when the
	// mount began to wait for a frozen cut to carry such an epoch, and
	// frozenWaitAlerted that the wait was alerted (waitFrozen).
	keepAlerted, frozenWaitAlerted atomic.Bool
	frozenWaitSince                atomic.Int64

	ra   readahead
	meta metaState
	// trace: the boot trace this mount records (boottrace.go).
	trace bootTrace
	wb    mountWB
	// behind: this mount's acknowledged, unsaved format 2 bytes (chunkbehind.go).
	behind behindGate
	// faUnsaved: this mount's fast-acked format 1 bytes still waiting for
	// S3 (fastack.go), counted in the same bounds.
	faUnsaved atomic.Int64

	// fdur: the dirty-since-flush set, made by the first flush under the
	// node or peer level (flushdur.go). nil under commit.
	fdur atomic.Pointer[flushState]

	reads, writes, flushes, coldReads atomic.Int64
	// cold: this mount's guest reads that waited on a block not in L1, over its
	// first minute (coldread.go).
	cold atomic.Pointer[coldWindow]
}

func (m *Mount) key() string { return mountKey(m.st.MountID, m.st.Generation) }

func mountKey(id string, gen int) string { return fmt.Sprintf("%s/g%d", id, gen) }

// Device returns the disk CH attaches.
func (m *Mount) Device() Device { return m.device }

// ID is the mount id.
func (m *Mount) ID() string { return m.st.MountID }

// Generation is the mount generation.
func (m *Mount) Generation() int { return m.st.Generation }

// SandboxID is the sandbox the mount belongs to.
func (m *Mount) SandboxID() string { return m.st.SandboxID }

// ReadOnly reports whether the mount is read-only.
func (m *Mount) ReadOnly() bool { return m.st.ReadOnly }

// SetMounted records the commit whose files a read-only view now shows.
func (m *Mount) SetMounted(ref CommitRef) error {
	if !m.st.LocalWrites {
		return ErrReadOnly
	}
	m.stMu.Lock()
	defer m.stMu.Unlock()
	m.st.MountedCommit, m.st.Toward = ref, nil
	return m.saveStateLocked()
}

// maxToward bounds mountState.Toward (the host swaps the view's disk long
// before, unless something holds the view open all along).
const maxToward = 64

// AddToward records, before a view's catch-up writes anything, the commit
// it moves toward (mountState.Toward).
func (m *Mount) AddToward(ref CommitRef) error {
	if !m.st.LocalWrites {
		return ErrReadOnly
	}
	m.stMu.Lock()
	defer m.stMu.Unlock()
	for _, t := range m.st.Toward {
		if t.CommitID == ref.CommitID {
			return nil
		}
	}
	if len(m.st.Toward) >= maxToward {
		return fmt.Errorf("vold: %d catch-ups of this view did not finish; it needs a disk swap", len(m.st.Toward))
	}
	m.st.Toward = append(m.st.Toward, ref)
	return m.saveStateLocked()
}

// MountPath is the guest mount path.
func (m *Mount) MountPath() string { return m.st.MountPath }

// BaseRef is the image the mount's committed state equals.
func (m *Mount) BaseRef() CommitRef {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	return m.st.BaseRef
}

func (m *Mount) org() string { return m.st.OrgID }

// restorable reports whether the device still holds exactly what the guest
// last saw: no journal replay went into the base, and no epoch taken without
// a freeze waits to be committed (committing it would replay its journal
// under the resumed guest).
func (m *Mount) restorable() bool {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	if m.st.Replayed {
		return false
	}
	for _, r := range m.st.Epochs {
		if r.Crash || r.LiveCrash {
			return false
		}
	}
	return true
}

// stView is the part of mountState that Stats and Info report.
type stView struct {
	MountID, SandboxID, VolumeID, OrgID, MountPath, SubPath string
	Generation, Epochs                                      int
	ReadOnly, Unflushed, Closed, Orphan, LocalWrites, Drive bool
	BaseCommitID, LastCommitID                              string
	LastCommitAt                                            time.Time
	BaseRef, Mounted                                        CommitRef
	Policy                                                  Policy
	Toward                                                  []CommitRef
	PendingJobIDs                                           []string
	// At: when it was published. A view reported stale is as old as the
	// hold of stMu that keeps it from being refreshed.
	At time.Time
}

// viewLocked builds the reported state and publishes it. Callers hold stMu.
func (m *Mount) viewLocked() *stView {
	v := &stView{MountID: m.st.MountID, SandboxID: m.st.SandboxID, VolumeID: m.st.VolumeID, OrgID: m.st.OrgID,
		MountPath: m.st.MountPath, SubPath: m.st.SubPath, Generation: m.st.Generation, Epochs: len(m.st.Epochs),
		ReadOnly: m.st.ReadOnly, Unflushed: !m.st.UnflushedAt.IsZero(), Closed: m.st.Closed, Orphan: m.st.Orphan,
		LocalWrites: m.st.LocalWrites, Drive: m.st.Drive, BaseCommitID: m.st.BaseCommitID, LastCommitID: m.st.LastCommitID,
		LastCommitAt: m.st.LastCommitAt, BaseRef: m.st.BaseRef, Mounted: m.st.MountedCommit, Policy: m.st.Policy,
		Toward: append([]CommitRef(nil), m.st.Toward...), At: time.Now()}
	for _, j := range m.st.PendingJobs {
		v.PendingJobIDs = append(v.PendingJobIDs, j.JobID)
	}
	m.view.Store(v)
	return v
}

// policy is the mount's policy as last published (lock free): what the read
// and write-behind paths take, since a policy can change live (SetFormat).
func (m *Mount) policy() Policy {
	if v := m.view.Load(); v != nil {
		return v.Policy
	}
	m.stMu.Lock()
	defer m.stMu.Unlock()
	return m.st.Policy
}

// publishView publishes the reported state of a Mount about to be served.
func (m *Mount) publishView() {
	m.stMu.Lock()
	m.viewLocked()
	m.stMu.Unlock()
	m.logSeen.CompareAndSwap(0, monoclock.Now())
}

// viewNow is the reported state without waiting on stMu: current when the
// lock is free, else the last one published (stale), which is at most as old
// as the state.json write that holds the lock.
func (m *Mount) viewNow() (v *stView, stale bool) {
	if m.stMu.TryLock() {
		v = m.viewLocked()
		m.stMu.Unlock()
		return v, false
	}
	if v = m.view.Load(); v != nil {
		return v, true
	}
	// Never published: a Mount not yet in the registry (publishView runs
	// before it goes in).
	m.stMu.Lock()
	defer m.stMu.Unlock()
	return m.viewLocked(), false
}

// Stats reports the mount's counters.
func (m *Mount) Stats() MountStats {
	s, _, _ := m.stats(true)
	return s
}

// StatsNow is Stats without waiting on the state lock (see viewNow).
func (m *Mount) StatsNow() (MountStats, bool) {
	s, _, stale := m.stats(false)
	return s, stale
}

// stats reports the counters and the state view they were built with. With
// wait false nothing it does takes stMu.
func (m *Mount) stats(wait bool) (MountStats, *stView, bool) {
	ls := m.acquire()
	defer m.release(ls)
	var dirty, seq int64
	if ls.active != nil {
		dirty += ls.active.bm.setUnits.Load() * UnitSize
		seq = minSeq(seq, ls.active.id)
	}
	for _, e := range ls.frozen {
		dirty += e.bm.setUnits.Load() * UnitSize
		seq = minSeq(seq, e.id)
	}
	var v *stView
	var stale bool
	var unsaved time.Time
	if wait {
		if dirty > 0 {
			unsaved = m.UnsavedSince() // before stMu: it may take it
		}
		m.stMu.Lock()
		v = m.viewLocked()
		m.stMu.Unlock()
	} else {
		v, stale = m.viewNow()
		if dirty > 0 {
			unsaved = m.unsavedSince(v, nil)
		}
	}
	s := MountStats{
		UnsavedSince: monoclock.WallOf(unsaved), ReportSave: v.Policy.ReportSave, Backpressure: m.bp.Load(),
		ThrottleBps: m.bpRate.Load(), RpoTargetS: v.Policy.rpoTarget(), DrainBps: m.drain(), RpoCuts: m.rpoCuts.Load(),
		MountID: v.MountID, Generation: v.Generation, SandboxID: v.SandboxID, ReadOnly: v.ReadOnly,
		DirtyBytes: dirty, SaveSeq: seq, Epochs: v.Epochs, PendingEpochs: len(ls.frozen),
		BaseCommitID: v.BaseCommitID, LastCommitID: v.LastCommitID, LastCommitAt: v.LastCommitAt,
		Unflushed: v.Unflushed, Closed: v.Closed, VolumeDeleted: m.volGone.Load(), Faulted: m.faulted.Load(), Wedged: m.wedged.Load(),
		Reads: m.reads.Load(), Writes: m.writes.Load(), Flushes: m.flushes.Load(), ColdReads: m.coldReads.Load(),
		Device: m.device,
		// A faulted mount's epoch files are not read again (notePanic).
		Clean: !m.faulted.Load() && len(ls.frozen) == 0 && (ls.active == nil || ls.active.bm.empty() || m.onlyThawNoise()),
	}
	if s.Clean && s.DirtyBytes > 0 {
		// Thaw noise only: counted, it read as unsaved bytes that never
		// drain on every surface that shows them (the heartbeat's volSave,
		// a guest's vol.status), and a commit asked for them answers noop.
		s.NoiseBytes, s.DirtyBytes = s.DirtyBytes, 0
	}
	if e := m.lastErr.Load(); e != nil {
		s.LastError = *e
	}
	return s, v, stale
}

// saveState writes state.json durably. Callers hold stMu.
func (m *Mount) saveStateLocked() error {
	if m.superseded.Load() {
		return ErrClosed
	}
	b, err := json.MarshalIndent(&m.st, "", " ")
	if err != nil {
		return err
	}
	// Published before the write, which is what may stall under the lock.
	m.viewLocked()
	if m.replaying.Load() {
		return nil
	}
	return writeFileDurable(filepath.Join(m.dir, "state.json"), b)
}

func (m *Mount) saveState() error {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	return m.saveStateLocked()
}

// writeFile replaces p atomically without the fsyncs: for local caches whose
// entries are checked against their sha on every read.
func writeFile(p string, b []byte) error {
	tmp := fmt.Sprintf("%s.%d.tmp", p, time.Now().UnixNano())
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// writeFileDurable replaces p atomically, durable across a daemon crash or
// handoff, which is all vold's state has to survive: a host crash discards it
// anyway (Recover drops state from an earlier boot, and the volume is its
// last commit by contract). So there is no fsync; on the data filesystem one
// costs 5 to 10 ms, and state.json is written inside the commit pause.
func writeFileDurable(p string, b []byte) error { return writeFile(p, b) }

// ---- block I/O ----

// guestReadTimeout bounds one guest read. A block fetch retries for minutes
// (a missing block alone is waited for blockWait); past this the read fails
// with EIO and the fetch goes on for the next reader (L1.ensure).
var guestReadTimeout = 90 * time.Second

// isRoot: the mount is a sandbox's root disk. MountPath is set at open and
// never changes (readCtx reads it the same way).
func (m *Mount) isRoot() bool { return m.st.MountPath == "/" }

// handle serves one ublk request. A request that trips a bug fails with EIO
// and leaves the daemon, and every other mount on the host, serving. That
// includes a memory fault: a read of an epoch file already unmapped is a
// panic here, not a SIGSEGV that ends the daemon (faultsAsPanics).
func (m *Mount) handle(r *ublk.Request) (res int32) {
	defer faultsAsPanics()()
	defer func() {
		if p := recover(); p != nil {
			m.ioErr("request", r.Off, r.Len, fmt.Errorf("panic: %v", p))
			m.notePanic("request", p)
			// The request that faulted the mount (and any faulting with
			// it) is held like every later one: on a root disk an EIO can
			// abort the guest's filesystem, and held it is reissued to the
			// next daemon. A stopped device ends the wait.
			if m.faulted.Load() && m.isRoot() && r.Ctx != nil {
				<-r.Ctx.Done()
			}
			res = -int32(syscall.EIO)
		}
	}()
	ctx := r.Ctx
	if m.faulted.Load() {
		// A root disk's request is held instead: an EIO there can abort
		// the guest's ext4 journal or SIGBUS its init, and nothing lifts
		// that once the mount is served again. Held, it is reissued to the
		// next daemon (UBLK_F_USER_RECOVERY_REISSUE), which reopens the
		// mount from its files. Only a device that stops ends the wait.
		if m.isRoot() {
			<-ctx.Done()
		}
		return -int32(syscall.EIO)
	}
	if m.wedged.Load() {
		return -int32(syscall.EIO)
	}
	// A fenced generation can never save a write again, at any durability
	// level: acknowledging one (or a flush, which under commit was answered
	// at once) told the guest data was kept that is dropped. Reads go on, so
	// the guest can still read what it has and shut down.
	if r.Op != ublk.OpRead && m.fenced.Load() {
		return -int32(syscall.EIO)
	}
	switch r.Op {
	case ublk.OpRead:
		m.reads.Add(1)
		// Bounded: a block the store does not answer for fails this read
		// with EIO instead of holding the guest's I/O for as long as the
		// fetch retries. The handler itself returns, so the request's buffer
		// is never written after its answer (the queue hands it to the next
		// request, a write's data included), and a read changes nothing a
		// write was acknowledged with.
		//
		// Not a root disk's: an EIO there can leave an ext4 group corrupt
		// until a remount, or SIGBUS the guest's init into a panic. Its read
		// waits for the fetch, as it always did.
		rctx := ctx
		if !m.isRoot() {
			var cancel context.CancelFunc
			rctx, cancel = context.WithTimeout(WithGiveUp(ctx), guestReadTimeout)
			defer cancel()
		}
		if err := m.readAt(rctx, r.Buf, r.Off); err != nil {
			m.ioErr("read", r.Off, r.Len, err)
			return -int32(syscall.EIO)
		}
		return int32(r.Len)
	case ublk.OpWrite:
		m.writes.Add(1)
		// Outside the write lock, so an epoch switch never waits on it.
		m.throttle(ctx, int64(r.Len))
		if err := m.writeAt(ctx, r.Buf, r.Off); err != nil {
			m.ioErr("write", r.Off, r.Len, err)
			return -int32(syscall.EIO)
		}
		if r.Flags&ublk.FlagFUA != 0 {
			if level := m.durability(); level != DurabilityCommit {
				if err := m.durableFlush(ctx, level); err != nil {
					m.ioErr("fua", r.Off, r.Len, err)
					return -int32(syscall.EIO)
				}
			}
		}
		return int32(r.Len)
	case ublk.OpFlush:
		m.flushes.Add(1)
		if level := m.durability(); level != DurabilityCommit {
			return m.handleDurableFlush(ctx, level)
		}
		// Under the commit level (the default) the volume's durability is
		// the S3 commit: a host crash loses the VM anyway, and a server
		// crash keeps the page cache. So a flush is acknowledged at once and
		// schedules a commit, unless it is the write-back of a commit's own
		// freeze: that one would only schedule the next commit, and a guest
		// writing a little all the time then committed (and uploaded its
		// journal blocks) at the minimum interval for good. The node and peer
		// levels wait for their copies first (flushdur.go).
		if m.freezing.Load() {
			return 0
		}
		m.signalGuestFlush()
		return 0
	case ublk.OpDiscard, ublk.OpWriteZeroes:
		// A discard dirties units but stores holes: it costs a commit
		// little, so it is charged as one unit.
		m.throttle(ctx, UnitSize)
		if err := m.zeroRange(ctx, r.Off, int64(r.Len)); err != nil {
			m.ioErr("discard", r.Off, r.Len, err)
			return -int32(syscall.EIO)
		}
		return 0
	}
	return -int32(syscall.EOPNOTSUPP)
}

func (m *Mount) ioErr(op string, off int64, n int, err error) {
	if errors.Is(err, context.Canceled) {
		return
	}
	log.Printf("[vold] %s %s %d+%d: %v", m.key(), op, off, n, err)
	s := fmt.Sprintf("%s: %v", op, err)
	m.lastErr.Store(&s)
}

func (m *Mount) readAt(ctx context.Context, p []byte, off int64) error {
	ls := m.acquire()
	defer m.release(ls)
	return ls.readAt(ctx, m, p, off, false)
}

// readBase implements blockReader for the mount's own reads. Their lane is
// "r/" (volimg.DemandLanePrefix): the store keeps slots for it that hedges,
// commits and a lowered share cannot take.
func (m *Mount) readBase(ctx context.Context, sha Sha, blk int64, p []byte, off int64) error {
	return m.readBaseOf(ctx, sha, blk, p, off, true)
}

// readBaseOf is readBase; traced says the read is the guest's, which the
// boot trace records (a commit's own reads of its image are not).
func (m *Mount) readBaseOf(ctx context.Context, sha Sha, blk int64, p []byte, off int64, traced bool) error {
	var t0 time.Time
	if traced {
		t0 = m.coldStart()
	}
	miss, err := m.d.readImageBlock(m.readCtx(m.d.lane(ctx, "r/"+m.key())), m.org(), m.ls.Load().base, sha, p, off, m.st.Policy.L2, m.policy().Format)
	if miss {
		m.coldReads.Add(1)
		m.noteMetaMiss(blk)
		m.coldEnd(t0, sha)
	}
	if traced {
		m.noteTrace(blk)
	}
	m.noteBaseRead(blk)
	return err
}

// commitReader reads the mount's image for the host's own work (a commit's
// index, chunks and journal replay, a durable flush's copies): as the guest's
// reads do, but outside the boot trace.
type commitReader struct{ m *Mount }

func (r commitReader) readBase(ctx context.Context, sha Sha, blk int64, p []byte, off int64) error {
	return r.m.readBaseOf(ctx, sha, blk, p, off, false)
}

// lockBlocks locks the stripes of blocks [b0, b1] in ascending stripe order.
func (m *Mount) lockBlocks(b0, b1 int64) func() {
	idx := make([]int, 0, 2)
	seen := map[int]bool{}
	for b := b0; b <= b1; b++ {
		i := int(b % int64(len(m.stripes)))
		if !seen[i] {
			seen[i] = true
			idx = append(idx, i)
		}
	}
	sort.Ints(idx)
	for _, i := range idx {
		m.stripes[i].Lock()
	}
	return func() {
		for j := len(idx) - 1; j >= 0; j-- {
			m.stripes[idx[j]].Unlock()
		}
	}
}

// writeAt writes p at off into the active epoch. A unit written for the first
// time in this epoch is completed from the layers below when the write covers
// only part of it; the base is never copied up wholesale.
//
// That completion can read the base from S3, which takes minutes when the
// bucket stalls. It is read before the write takes the write lock or any
// stripe: held through it, the write lock would queue an epoch switch, and
// with it every later guest write, behind one slow object. Under the locks
// the read is used only if the layers below the unit are still the ones it
// went through; otherwise it is read again, unlocked, a few times before the
// write falls back to reading under the locks.
func (m *Mount) writeAt(ctx context.Context, p []byte, off int64) error {
	for try := 0; ; try++ {
		pre := m.preReadEdges(ctx, p, off)
		stale, err := m.writeAtWith(ctx, p, off, pre, try < edgeRereads)
		if !stale {
			return err
		}
	}
}

// edgeRereads is how many times a write reads its partial units again,
// unlocked, when the layers below them changed under the first read (an
// epoch switch, a commit merged into the base) before it reads them under
// the locks.
const edgeRereads = 3

// edgeRead is one partial unit's bytes from the layers below the active
// epoch, read before writeAt takes its locks.
type edgeRead struct {
	u   int64
	buf []byte
	err error
}

// edgeReads are the partial units of one write read through ls. They stand
// for the layers below the active epoch while ls is still the mount's layer
// set and no journal replay was stored since: a set is replaced whenever an
// epoch freezes, merges into the base or the mount retires, and in place a
// frozen epoch only gains a replay (once) or units a fold or a shield copies
// in with the bytes the guest already reads there.
type edgeReads struct {
	ls      *layerSet
	replays int
	r       [2]edgeRead
	n       int
}

// storedReplays counts the crash epochs of ls whose journal replay is stored.
func (ls *layerSet) storedReplays() int {
	n := 0
	for _, e := range ls.frozen {
		if e.crash && e.rp() != nil {
			n++
		}
	}
	return n
}

// current: the reads still stand for the layers below ls's active epoch.
func (e *edgeReads) current(ls *layerSet) bool {
	return e != nil && e.ls == ls && e.replays == ls.storedReplays()
}

func (e *edgeReads) get(ls *layerSet, u int64) *edgeRead {
	if !e.current(ls) {
		return nil
	}
	for i := 0; i < e.n; i++ {
		if e.r[i].u == u {
			return &e.r[i]
		}
	}
	return nil
}

// partialEdges returns the units of [off, end) the write covers only in
// part: at most the first and the last.
func partialEdges(off, end int64) (us [2]int64, n int) {
	u0, u1 := off/UnitSize, (end+UnitSize-1)/UnitSize
	partial := func(u int64) bool { return u*UnitSize < off || (u+1)*UnitSize > end }
	if partial(u0) {
		us[n] = u0
		n++
	}
	if u1-1 != u0 && partial(u1-1) {
		us[n] = u1 - 1
		n++
	}
	return us, n
}

// preReadEdges reads, with no lock held, the partial units of a write that
// the active epoch does not hold yet. nil when there is none.
func (m *Mount) preReadEdges(ctx context.Context, p []byte, off int64) *edgeReads {
	end := off + int64(len(p))
	if len(p) == 0 {
		return nil
	}
	us, n := partialEdges(off, end)
	if n == 0 {
		return nil
	}
	ls := m.acquire()
	defer m.release(ls)
	a := ls.active
	if a == nil {
		return nil
	}
	var e *edgeReads
	for i := 0; i < n; i++ {
		u := us[i]
		if st := a.bm.state(u); st == unitWritten || st == unitZero {
			continue
		}
		if e == nil {
			e = &edgeReads{ls: ls, replays: ls.storedReplays()}
		}
		buf := make([]byte, UnitSize)
		err := ls.readAt(ctx, m, buf, u*UnitSize, true)
		e.r[e.n] = edgeRead{u: u, buf: buf, err: err}
		e.n++
	}
	return e
}

// writeAtWith is writeAt with the partial units pre read. stale: a partial
// unit needs the layers below and pre does not stand for them, and retry
// asked for that to be reported instead of read under the locks; nothing was
// written.
func (m *Mount) writeAtWith(ctx context.Context, p []byte, off int64, pre *edgeReads, retry bool) (stale bool, err error) {
	m.wmu.RLock()
	defer m.wmu.RUnlock()
	m.inflight.Add(1)
	defer m.inflight.Add(-1)
	ls := m.acquire()
	defer m.release(ls)
	a := ls.active
	if a == nil {
		return false, syscall.EROFS
	}
	end := off + int64(len(p))
	u0, u1 := off/UnitSize, (end+UnitSize-1)/UnitSize
	fast := true
	for u := u0; u < u1; u++ {
		if a.bm.state(u) != unitWritten {
			fast = false
			break
		}
	}
	if fast {
		m.noteWrite(a)
		_, err := a.ovl.WriteAt(p, off)
		a.bm.bump(off/BlockSize, (end-1)/BlockSize)
		m.markFlushDirty(off/BlockSize, (end-1)/BlockSize)
		return false, err
	}
	unlock := m.lockBlocks(off/BlockSize, (end-1)/BlockSize)
	defer unlock()
	partial := func(u int64) bool { return u*UnitSize < off || (u+1)*UnitSize > end }
	// needsBelow: u is completed from the layers below in this write.
	needsBelow := func(u int64) bool {
		st := a.bm.state(u)
		return partial(u) && st != unitWritten && st != unitZero
	}
	if retry && !pre.current(ls) {
		us, n := partialEdges(off, end)
		for i := 0; i < n; i++ {
			if needsBelow(us[i]) {
				return true, nil
			}
		}
	}
	// The bitmap's pages for these units first: a full disk fails the write
	// here, before anything is written, never in a page fault later.
	if err := a.bm.reserve(u0, u1); err != nil {
		return false, err
	}
	m.noteWrite(a)
	// rmw completes a unit this write covers only in part, the first time
	// the unit is written in this epoch, from the layers below.
	rmw := func(u int64) error {
		buf := make([]byte, UnitSize)
		if a.bm.state(u) != unitZero {
			if r := pre.get(ls, u); r != nil {
				if r.err != nil {
					return r.err
				}
				copy(buf, r.buf)
			} else if err := ls.readAt(ctx, m, buf, u*UnitSize, true); err != nil {
				return err
			}
		}
		s, e := max(off, u*UnitSize), min(end, (u+1)*UnitSize)
		copy(buf[s-u*UnitSize:], p[s-off:e-off])
		_, err := a.ovl.WriteAt(buf, u*UnitSize)
		return err
	}
	mo, me := off, end
	if partial(u0) && a.bm.state(u0) != unitWritten {
		if err := rmw(u0); err != nil {
			return false, err
		}
		mo = (u0 + 1) * UnitSize
	}
	if u1-1 != u0 && partial(u1-1) && a.bm.state(u1-1) != unitWritten {
		if err := rmw(u1 - 1); err != nil {
			return false, err
		}
		me = (u1 - 1) * UnitSize
	}
	if me > mo {
		if _, err := a.ovl.WriteAt(p[mo-off:me-off], mo); err != nil {
			return false, err
		}
	}
	if err := a.bm.setWritten(u0, u1); err != nil {
		return false, err
	}
	a.bm.bump(off/BlockSize, (end-1)/BlockSize)
	m.markFlushDirty(off/BlockSize, (end-1)/BlockSize)
	return false, nil
}

var zeroUnit = make([]byte, UnitSize)

// zeroRange handles DISCARD and WRITE_ZEROES: whole units become holes in the
// overlay and read as zero, unless they already do; partial units are written
// with zeros.
func (m *Mount) zeroRange(ctx context.Context, off, n int64) error {
	end := off + n
	for off < end {
		u := off / UnitSize
		in := off % UnitSize
		if in != 0 || end-off < UnitSize {
			l := min(UnitSize-in, end-off)
			if err := m.writeAt(ctx, zeroUnit[:l], off); err != nil {
				return err
			}
			off += l
			continue
		}
		// A run of whole units.
		ue := end / UnitSize
		if err := m.punch(u, ue); err != nil {
			return err
		}
		off = ue * UnitSize
	}
	return nil
}

func (m *Mount) punch(u0, u1 int64) error {
	m.wmu.RLock()
	defer m.wmu.RUnlock()
	ls := m.acquire()
	defer m.release(ls)
	a := ls.active
	if a == nil {
		return syscall.EROFS
	}
	unlock := m.lockBlocks(u0/unitsPerBlock, (u1-1)/unitsPerBlock)
	defer unlock()
	// What reads as zeros below is asked of the base map: its segments
	// must be loaded (one that cannot be fetched fails the discard).
	if err := ls.base.Ready(m.d.ctx, u0/unitsPerBlock, (u1-1)/unitsPerBlock+1); err != nil {
		return err
	}
	// Units that already read as zeros are left alone: zeroing them changes
	// nothing, and marking them would make the next commit compose, hash
	// and record each of their blocks as the hole it already was. A guest's
	// first fstrim discards every free extent of its filesystem (ext4 keeps
	// what it trimmed in memory only), and on a fresh fork nearly all of
	// them are holes in the base. A unit that holds data is still zeroed:
	// Cloud Hypervisor sends a guest discard as WRITE_ZEROES.
	zeroRun := func(u int64) int64 { return 0 }
	if !ls.replayPending() {
		zeroRun = func(u int64) int64 { return ls.zeroRun(u, u1) }
	}
	for u := u0; u < u1; {
		if n := zeroRun(u); n > 0 {
			u += n
			continue
		}
		v := ls.dataEnd(u, u1)
		for v < u1 && zeroRun(v) == 0 {
			v = ls.dataEnd(v, u1)
		}
		if err := a.bm.reserve(u, v); err != nil {
			return err
		}
		m.noteWrite(a)
		if err := unix.Fallocate(int(a.ovl.Fd()), unix.FALLOC_FL_PUNCH_HOLE|unix.FALLOC_FL_KEEP_SIZE, u*UnitSize, (v-u)*UnitSize); err != nil {
			return err
		}
		if err := a.bm.setZero(u, v); err != nil {
			return err
		}
		a.bm.bump(u/unitsPerBlock, (v-1)/unitsPerBlock)
		m.markFlushDirty(u/unitsPerBlock, (v-1)/unitsPerBlock)
		u = v
	}
	return nil
}

// ---- epochs ----

// switchEpoch freezes the active epoch and opens a new one, with writes
// excluded. It returns the frozen epoch, or nil when nothing was written.
func (m *Mount) switchEpoch(crash bool) (*epoch, error) { return m.switchEpochAs(crash, false) }

// switchEpochAs is switchEpoch; live marks a crash epoch of a guest that is
// still running (see epoch.live).
func (m *Mount) switchEpochAs(crash, live bool) (*epoch, error) {
	return m.switchEpochAt(crash, live, 0)
}

// Set the cut before publishing the frozen epoch. The backpressure monitor
// can read it through the layer set as soon as publish returns.
func (m *Mount) switchEpochAt(crash, live bool, cut int64) (*epoch, error) {
	t0 := time.Now()
	// The records the image can hold copies of. Every caller has the guest
	// frozen or not writing here, and a record goes in before its copy is
	// renamed into place, so none recorded from now on is in this epoch.
	adopt := m.adoptSnapshot()
	m.wmu.Lock()
	defer m.wmu.Unlock()
	m.lsMu.Lock()
	defer m.lsMu.Unlock()
	cur := m.ls.Load()
	if cur.active == nil {
		return nil, ErrReadOnly
	}
	if cur.active.bm.empty() {
		return nil, nil
	}
	m.stMu.Lock()
	next := m.st.NextEpoch
	m.stMu.Unlock()
	ne, err := openEpoch(m.dir, next, cur.base.SizeBytes)
	if err != nil {
		return nil, fmt.Errorf("open epoch %d: %w", next, err)
	}
	// No msync: the bitmap is a shared mapping, so the page cache carries it
	// across a daemon crash, and a host crash discards the epoch anyway.
	frozen := cur.active
	frozen.commitID = NewID("vc")
	frozen.crash = crash
	frozen.cut = cut
	frozen.live.Store(crash && live)
	frozen.adopt, frozen.adoptTaken = adopt, true
	m.stMu.Lock()
	for i := range m.st.Epochs {
		if m.st.Epochs[i].E == frozen.id {
			m.st.Epochs[i].State = epFrozen
			m.st.Epochs[i].CommitID = frozen.commitID
			m.st.Epochs[i].Crash = crash && !frozen.live.Load()
			m.st.Epochs[i].LiveCrash = frozen.live.Load()
			m.st.Epochs[i].FirstWrite = wallStamp(frozen.firstWrite.Load())
		}
	}
	m.st.Epochs = append(m.st.Epochs, epochRec{E: next, State: epActive})
	m.st.NextEpoch = next + 1
	err = m.saveStateLocked()
	m.stMu.Unlock()
	if err != nil {
		ne.remove(m.dir)
		return nil, fmt.Errorf("persist epoch switch: %w", err)
	}
	fz := append([]*epoch{frozen}, cur.frozen...)
	m.publish(&layerSet{active: ne, frozen: fz, base: cur.base})
	if d := time.Since(t0); d > 20*time.Millisecond {
		log.Printf("[vold] %s epoch switch %d->%d took %s", m.key(), frozen.id, next, d)
	}
	return frozen, nil
}

// oldestFrozen is the next epoch to commit.
func (m *Mount) oldestFrozen() *epoch {
	ls := m.ls.Load()
	if len(ls.frozen) == 0 {
		return nil
	}
	return ls.frozen[len(ls.frozen)-1]
}

// mergeDown makes epoch e part of the base: newBase already contains its
// blocks. The epoch's files go once no reader can still reach them.
func (m *Mount) mergeDown(e *epoch, newBase *ImageMap) {
	m.lsMu.Lock()
	cur := m.ls.Load()
	fz := make([]*epoch, 0, len(cur.frozen))
	for _, f := range cur.frozen {
		if f != e {
			fz = append(fz, f)
		}
	}
	// Not in the stack: a retire already released it with the rest.
	held := len(fz) < len(cur.frozen)
	m.publish(&layerSet{active: cur.active, frozen: fz, base: newBase})
	m.lsMu.Unlock()
	m.stMu.Lock()
	recs := m.st.Epochs[:0]
	for _, r := range m.st.Epochs {
		if r.E != e.id {
			recs = append(recs, r)
		}
	}
	m.st.Epochs = recs
	m.stMu.Unlock()
	if newBase != cur.base {
		m.noteExt4Features(e) // landed (a fold or a noop keeps the base it had)
	}
	if !held {
		return
	}
	dir := m.dir
	e.release(func() {
		if m.superseded.Load() { // the paths belong to the reopen's Mount now
			e.close()
			return
		}
		e.remove(dir)
	})
}

// ---- readahead ----

// readahead detects sequential streams over base reads. A run of consecutive
// blocks opens a window ahead that is fetched straight from S3 (bulk never
// goes through the L2), bounded by the daemon's readahead budget. The window
// grows with the run: a reader that keeps going is given a deeper one, so a
// long scan is read as far ahead as the S3 round trips it must hide need.
//
// Several streams are followed at once: a reader walking a directory tree
// reads file data front to back but visits the filesystem's metadata blocks
// between files, and that is one stream plus noise, not no stream.
type readahead struct {
	mu      sync.Mutex
	streams [raStreams]raStream // most recently used first
	n       int
}

// raStream is one run: last is the block read last, streak the blocks it
// advanced through, high the furthest block already scheduled, back the
// reads that landed behind last since it last advanced.
type raStream struct {
	last   int64
	streak int
	high   int64
	back   int
}

const (
	// raStreams is how many runs are tracked at once.
	raStreams = 8
	// raGap is how far past a run's last block a read may land and continue it.
	raGap = 1
	// raBehind is how far behind a run's last block a read may land (readers
	// at depth reach neighbouring blocks out of order) and not start a run.
	raBehind = 8
)

// raBackPerStep is how many reads behind a run's last block cost it one
// block of streak when it next advances. A reader at depth lands one block
// behind now and then and loses nothing; reads that wander back and forth
// while the run creeps forward lose as much as they gain, so a short drift
// never ramps to the deepest window.
const raBackPerStep = 2

// raWindowCap bounds raMax, the readahead window in blocks, whatever the
// environment asks for: a window is held in the daemon's readahead budget.
const raWindowCap = 1024

// raMin is the window of a run's second advance, raMax its largest. The
// window doubles with each advance in between.
var raMin, raMax = clampRAWindow(envInt("VOLD_RA_MIN_BLOCKS", 16), envInt("VOLD_RA_MAX_BLOCKS", 512))

// clampRAWindow makes the readahead window bounds usable: both at least one
// block, raMax at most raWindowCap, and raMin no larger than raMax.
func clampRAWindow(lo, hi int64) (int64, int64) {
	l, h := min(max(lo, 1), raWindowCap), min(max(hi, 1), raWindowCap)
	l = min(l, h)
	if l != lo || h != hi {
		log.Printf("[vold] readahead window %d..%d blocks out of range, using %d..%d", lo, hi, l, h)
	}
	return l, h
}

// raWindow is the readahead window of a run that has advanced streak blocks
// (streak >= 2).
func raWindow(streak int) int64 {
	w := raMin
	for i := 2; i < streak && w < raMax; i++ {
		w *= 2
	}
	return min(w, raMax)
}

// note records a read of block blk and returns the range of blocks to read
// ahead (from > to when none) and the run it belongs to.
func (r *readahead) note(blk, nb int64) (from, to int64, s *raStream) {
	r.mu.Lock()
	defer r.mu.Unlock()
	at := -1
	for i := 0; i < r.n; i++ {
		st := &r.streams[i]
		if blk >= st.last-raBehind && blk <= st.last+raGap {
			at = i
			break
		}
	}
	if at < 0 {
		// A new run replaces the least recently used.
		if r.n < raStreams {
			r.n++
		}
		at = r.n - 1
		r.streams[at] = raStream{last: blk, high: blk}
	}
	st := r.streams[at]
	copy(r.streams[1:at+1], r.streams[:at])
	switch {
	case blk > st.last:
		st.streak = max(st.streak+1-st.back/raBackPerStep, 1)
		st.back = 0
		st.last = blk
	case blk < st.last:
		st.back++
	}
	r.streams[0] = st
	if st.streak < 2 {
		return 1, 0, nil
	}
	w := raWindow(st.streak)
	if st.high >= blk+w/2 {
		// Still half a window ahead: refilling now would schedule a block or
		// two at a time, each its own recipe and ranged read. Wait for a
		// batch's worth.
		return 1, 0, nil
	}
	from = max(st.high+1, blk+1)
	to = min(blk+w, nb-1)
	if to > st.high {
		r.streams[0].high = to
	}
	return from, to, &r.streams[0]
}

// unschedule pulls the run's scheduled blocks back to before block from: the
// readahead of from onward found no free slot, so the next read of the run
// asks for it again.
func (r *readahead) unschedule(blk, from int64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i := 0; i < r.n; i++ {
		if st := &r.streams[i]; st.last == blk && st.high >= from {
			st.high = from - 1
			return
		}
	}
}

func (m *Mount) noteBaseRead(blk int64) {
	ls := m.ls.Load()
	nb := ls.base.NBlocks()
	from, to, _ := m.ra.note(blk, nb)
	if from <= to && !ls.base.loadedRange(from, to+1) {
		// Read-ahead into map segments not loaded yet waits for them
		// (the base fills in the background): it never fetches one.
		m.ra.unschedule(blk, from)
		return
	}
	if from <= to {
		if bb := m.d.batcher(m.policy().Format, false); bb != nil {
			if done := m.d.prefetchBatch(bb, m.org(), ls.base.Range(from, to+1)); done < int(to-from+1) {
				m.ra.unschedule(blk, from+int64(done))
			}
			return
		}
	}
	for b := from; b <= to; b++ {
		sha := ls.base.At(b)
		if sha.IsZero() {
			continue
		}
		m.d.prefetch(m.org(), sha)
	}
}

// Adopt records files a drive-mode sync copied in from head.
func (m *Mount) Adopt(entries []AdoptEntry) { _ = m.AdoptFor(context.Background(), entries) }

// AdoptFor is Adopt for a sender that may have given up (ctx), also while this
// waited for its turn. Then nothing is recorded: the hold the sender counted on
// may be over, and newer records be here.
func (m *Mount) AdoptFor(ctx context.Context, entries []AdoptEntry) error {
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if m.adopt == nil {
		m.adopt = map[string]AdoptEntry{}
	}
	logged := false
	for _, e := range entries {
		m.adoptLocked(e)
		if e.LogAt > 0 {
			if m.logRecs == nil {
				m.logRecs = map[string]AdoptEntry{}
			}
			m.logRecs[e.Path] = e
			logged = true
		}
	}
	m.saveAdoptLocked()
	if logged {
		m.pruneLogRecsLocked(time.Now())
		m.saveLogRecsLocked()
	}
	return nil
}

// adoptLocked records e for its path. A copy record not yet in place never
// replaces one already in place: the copy it names may never land (its
// guarded rename refused because another applier's copy is there now), and
// that copy, still in place, would then match no record and commit as the
// mount's own write. It waits in adoptNext instead. So does a removal (Gone),
// which the guest may refuse, and a copy behind a removal that was made. A new
// removal takes the place of an earlier one, made or not: a file is there again.
// A placed record (restored from disk or a stash) takes the path as before.
func (m *Mount) adoptLocked(e AdoptEntry) {
	cur, ok := m.adopt[e.Path]
	switch {
	case ok && sameAdopt(cur, e) && !(e.Gone && e.PlacedAt == 0):
		if e.PlacedAt > cur.PlacedAt {
			if e.CtimeNs == 0 {
				e.CtimeNs = cur.CtimeNs
			}
			m.adopt[e.Path] = e
		}
	case ok && cur.PlacedAt > 0 && e.PlacedAt == 0 && !(cur.Gone && e.Gone):
		if m.adoptNext == nil {
			m.adoptNext = map[string]AdoptEntry{}
		}
		m.adoptNext[e.Path] = e
	default:
		if ok && cur.PlacedAt == 0 && e.PlacedAt > 0 {
			// Restored out of order: the unplaced one waits behind it.
			if m.adoptNext == nil {
				m.adoptNext = map[string]AdoptEntry{}
			}
			m.adoptNext[e.Path] = cur
		} else {
			delete(m.adoptNext, e.Path)
		}
		m.adopt[e.Path] = e
	}
}

// logRecFile holds a mount generation's log-applied records on disk, written
// with the adoption records (before the apply's renames). The receiver holds
// a sync back from putting head's older copy over a path the log brought
// further than head has yet; after a host agent restart those records would
// be gone, and a sync could briefly bring the older copy back.
const logRecFile = "logapplied.json"

// logRecKeep is how long a record lives: the sync's hold-back window
// (volLogHoldFor in the host agent) is over by then, so it decides nothing.
const logRecKeep = 60 * time.Second

// logRecMax bounds the records kept; the oldest go first.
const logRecMax = 2048

// pruneLogRecsLocked drops expired records, and the oldest past logRecMax.
func (m *Mount) pruneLogRecsLocked(now time.Time) {
	cut := now.Add(-logRecKeep).UnixMilli()
	for p, e := range m.logRecs {
		if e.LogAt < cut {
			delete(m.logRecs, p)
		}
	}
	for len(m.logRecs) > logRecMax {
		oldest, at := "", int64(1<<62)
		for p, e := range m.logRecs {
			if e.LogAt < at {
				oldest, at = p, e.LogAt
			}
		}
		delete(m.logRecs, oldest)
	}
}

func (m *Mount) saveLogRecsLocked() {
	if m.dir == "" {
		return
	}
	p := filepath.Join(m.dir, logRecFile)
	if len(m.logRecs) == 0 {
		_ = os.Remove(p)
		return
	}
	out := make([]AdoptEntry, 0, len(m.logRecs))
	for _, e := range m.logRecs {
		out = append(out, e)
	}
	b, err := json.Marshal(out)
	if err == nil {
		err = writeFile(p, b)
	}
	if err != nil {
		log.Printf("[vold] %s: save log-applied records: %v", m.key(), err)
	}
}

// loadLogRecs reads the records an earlier host agent left for this
// generation, dropping the expired.
func (m *Mount) loadLogRecs() {
	if m.dir == "" {
		return
	}
	b, err := os.ReadFile(filepath.Join(m.dir, logRecFile))
	if err != nil {
		return
	}
	var in []AdoptEntry
	if json.Unmarshal(b, &in) != nil {
		return
	}
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	if m.logRecs == nil {
		m.logRecs = map[string]AdoptEntry{}
	}
	for _, e := range in {
		if e.LogAt > 0 {
			m.logRecs[e.Path] = e
		}
	}
	m.pruneLogRecsLocked(time.Now())
	m.saveLogRecsLocked()
}

// AdoptedFolders returns the folder records no commit has settled yet:
// folders a sync or the drive change log made, as the version they were
// made as (matched by inode once known). Unlike LogApplied they last until
// a commit indexes the folder, however long that takes.
func (m *Mount) AdoptedFolders() []AdoptEntry {
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	var out []AdoptEntry
	for _, e := range m.adopt {
		if e.Dir && !e.Gone {
			out = append(out, e)
		}
	}
	return out
}

// LogApplied returns the live log-applied records.
func (m *Mount) LogApplied() []AdoptEntry {
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	return m.logAppliedLocked()
}

func (m *Mount) logAppliedLocked() []AdoptEntry {
	m.logSeen.Store(monoclock.Now())
	if len(m.logRecs) == 0 {
		m.logView.Store(nil)
		return nil
	}
	before := len(m.logRecs)
	m.pruneLogRecsLocked(time.Now())
	if len(m.logRecs) != before {
		m.saveLogRecsLocked()
	}
	out := make([]AdoptEntry, 0, len(m.logRecs))
	for _, e := range m.logRecs {
		out = append(out, e)
	}
	m.logView.Store(&out)
	return out
}

// logAppliedNow is LogApplied without waiting on adoptMu: the last answer
// (stale) while another holds it. It writes nothing.
func (m *Mount) logAppliedNow() ([]AdoptEntry, bool) {
	if !m.adoptMu.TryLock() {
		if p := m.logView.Load(); p != nil {
			return append([]AdoptEntry(nil), (*p)...), true
		}
		return nil, true
	}
	defer m.adoptMu.Unlock()
	m.logSeen.Store(monoclock.Now())
	if len(m.logRecs) == 0 {
		return nil, false
	}
	cut := time.Now().Add(-logRecKeep).UnixMilli()
	var out []AdoptEntry
	for _, e := range m.logRecs {
		if e.LogAt >= cut {
			out = append(out, e)
		}
	}
	return out, false
}

// adoptFile holds a mount generation's adoption records on disk: a host
// agent killed between a sync's copies and the commit that indexes them
// would otherwise come back without them, and that commit would carry every
// copy as the mount's own change (bringing back what other mounts removed).
const adoptFile = "adopt.json"

// saveAdoptLocked writes the records (callers hold adoptMu).
func (m *Mount) saveAdoptLocked() {
	if m.dir == "" {
		return
	}
	p := filepath.Join(m.dir, adoptFile)
	if len(m.adopt) == 0 {
		_ = os.Remove(p)
		return
	}
	b, err := json.Marshal(m.adoptAllLocked())
	if err == nil {
		err = writeFile(p, b)
	}
	if err != nil {
		log.Printf("[vold] %s: save adoption records: %v", m.key(), err)
	}
}

// loadAdopt reads the records an earlier host agent left for this generation.
func (m *Mount) loadAdopt() []AdoptEntry {
	if m.dir == "" {
		return nil
	}
	b, err := os.ReadFile(filepath.Join(m.dir, adoptFile))
	if err != nil {
		return nil
	}
	var out []AdoptEntry
	if json.Unmarshal(b, &out) != nil {
		return nil
	}
	return out
}

func (m *Mount) adoptSnapshot() []AdoptEntry {
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	return m.adoptAllLocked()
}

// adoptAllLocked lists every record, the ones in place first, then the
// copies waiting behind them (a path can appear twice).
func (m *Mount) adoptAllLocked() []AdoptEntry {
	out := make([]AdoptEntry, 0, len(m.adopt)+len(m.adoptNext))
	for _, e := range m.adopt {
		out = append(out, e)
	}
	for _, e := range m.adoptNext {
		out = append(out, e)
	}
	return out
}

// adoptSettled drops entries a committed index has decided, unless a newer
// sync replaced them meanwhile.
func (m *Mount) adoptSettled(sent []AdoptEntry, paths []string) {
	if len(paths) == 0 {
		return
	}
	byPath := make(map[string][]AdoptEntry, len(sent))
	for _, e := range sent {
		byPath[e.Path] = append(byPath[e.Path], e)
	}
	wasSent := func(cur AdoptEntry) bool {
		for _, e := range byPath[cur.Path] {
			if sameAdopt(cur, e) {
				return true
			}
		}
		return false
	}
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	for _, p := range paths {
		if cur, ok := m.adoptNext[p]; ok && wasSent(cur) {
			delete(m.adoptNext, p)
		}
		if cur, ok := m.adopt[p]; ok && wasSent(cur) {
			delete(m.adopt, p)
			if next, ok := m.adoptNext[p]; ok {
				m.adopt[p] = next // a newer copy the commit did not see
				delete(m.adoptNext, p)
			}
		}
	}
	m.saveAdoptLocked()
}

// sameAdopt reports whether two records are the same copy: PlacedAt and
// CtimeNs aside, which the host's report sets on the record a commit may
// have just sent.
func sameAdopt(a, b AdoptEntry) bool {
	a.PlacedAt, b.PlacedAt = 0, 0
	a.CtimeNs, b.CtimeNs = 0, 0
	return a == b
}

// FromHead names blocks of head that a sync or the change log is about to
// copy into the guest (the blocks under a file it writes). A copy laid out
// in the guest as on the mount that wrote it composes back to the same
// blocks, which that mount's commit stored, but this daemon's store has not
// seen them: PUT blind (PutFresh), every one went up again. A block named
// here is checked in storage first (Put: HEAD, then PUT on a miss or an
// object too old to claim by a copy), so it is never skipped unless storage
// has it. A name is only ever a hint: it saves an upload, never stands in
// for one.
func (m *Mount) FromHead(shas []Sha) {
	now := time.Now()
	m.fromHeadMu.Lock()
	defer m.fromHeadMu.Unlock()
	if m.fromHead == nil {
		m.fromHead = map[Sha]time.Time{}
	}
	for _, s := range shas {
		if s.IsZero() {
			continue
		}
		if len(m.fromHead) >= fromHeadMax {
			// Names no commit took (a copy the guest laid out
			// differently) go first; past that, the oldest half.
			for k, at := range m.fromHead {
				if now.Sub(at) > fromHeadKeep {
					delete(m.fromHead, k)
				}
			}
			if len(m.fromHead) >= fromHeadMax {
				m.fromHead = map[Sha]time.Time{}
			}
		}
		m.fromHead[s] = now
	}
}

// fromHeadMax bounds the blocks a mount keeps named (32 GiB of copies, about
// 2.5 MB); fromHeadKeep is how long a name no commit took is worth keeping.
const (
	fromHeadMax  = 1 << 15
	fromHeadKeep = 10 * time.Minute
)

// isFromHead reports whether sha was named by FromHead.
func (m *Mount) isFromHead(sha Sha) bool {
	m.fromHeadMu.Lock()
	defer m.fromHeadMu.Unlock()
	_, ok := m.fromHead[sha]
	return ok
}

// tookFromHead drops sha's name once a commit has it in storage: the store's
// own known set covers it from then on.
func (m *Mount) tookFromHead(sha Sha) {
	m.fromHeadMu.Lock()
	defer m.fromHeadMu.Unlock()
	delete(m.fromHead, sha)
}

// Placed records that the copies of entries are in place in the guest (the
// rename that put each at its path reported back), with the ctime each has
// there when the report carries one (AdoptEntry.CtimeNs), and that the
// removals among them (Gone) were made. Only a record still standing for
// exactly that copy is marked; one a newer sync replaced, or a commit already
// settled, is left alone.
func (m *Mount) Placed(entries []AdoptEntry) { _ = m.PlacedFor(context.Background(), entries) }

// PlacedFor is Placed for a sender that may have given up (AdoptFor).
func (m *Mount) PlacedFor(ctx context.Context, entries []AdoptEntry) error {
	now := time.Now().UnixNano()
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	changed := false
	for _, e := range entries {
		if cur, ok := m.adopt[e.Path]; ok && cur.PlacedAt == 0 && sameAdopt(cur, e) {
			cur.PlacedAt = now
			if e.CtimeNs != 0 {
				cur.CtimeNs = e.CtimeNs
			}
			m.adopt[e.Path] = cur
			changed = true
		} else if next, ok := m.adoptNext[e.Path]; ok && sameAdopt(next, e) {
			// The waiting copy landed: it replaces the one it went over.
			next.PlacedAt = now
			if e.CtimeNs != 0 {
				next.CtimeNs = e.CtimeNs
			}
			m.adopt[e.Path] = next
			delete(m.adoptNext, e.Path)
			changed = true
		}
	}
	if changed {
		m.saveAdoptLocked()
	}
	return nil
}

// removable reports whether a record can name a removed copy in a commit
// whose image includes every guest change before cut: a placed file or
// link copy, placed before cut.
func (e AdoptEntry) removable(cut int64) bool {
	return cut > 0 && e.PlacedAt > 0 && e.PlacedAt < cut && !e.Gone && !e.Dir && !e.Pending
}

// carrierWanted reports whether a record placed before cut is still
// unsettled: no commit has indexed its copy, so if the guest removed it the
// removal has not been carried. A carrier commit (an empty epoch) looks.
// Whole-volume mounts only: a sub_path mount's merge takes no removals.
func (m *Mount) carrierWanted(cut int64) bool {
	if m.st.SubPath != "" {
		return false
	}
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	for _, e := range m.adopt {
		if e.removable(cut) {
			return true
		}
	}
	return false
}

// adoptStash keeps the adoption records a mount generation still held when
// it retired, for the next open of the same generation. A stop that froze a
// drive sync's rename batch leaves the batch to finish once the memory image
// resumes, on the generation reopened as a new Mount: without its records
// those copies read as the mount's own writes and come back as conflict
// copies.
var adoptStash sync.Map // "<daemon>|<mount key>" -> adoptStashed

type adoptStashed struct {
	at      time.Time
	entries []AdoptEntry
}

// adoptStashFor bounds how long a retired generation's records wait.
const adoptStashFor = time.Hour

func (m *Mount) adoptStashKey() string { return fmt.Sprintf("%p|%s", m.d, m.key()) }

// stashAdopt keeps what a retiring mount still has to adopt.
func (m *Mount) stashAdopt() {
	now := time.Now()
	adoptStash.Range(func(k, v any) bool {
		if now.Sub(v.(adoptStashed).at) > adoptStashFor {
			adoptStash.Delete(k)
		}
		return true
	})
	if e := m.adoptSnapshot(); len(e) > 0 {
		adoptStash.Store(m.adoptStashKey(), adoptStashed{at: now, entries: e})
	}
}

// takeAdoptStash gives a reopened generation the records it had.
func (m *Mount) takeAdoptStash() {
	m.loadLogRecs()
	if v, ok := adoptStash.LoadAndDelete(m.adoptStashKey()); ok && time.Since(v.(adoptStashed).at) <= adoptStashFor {
		m.restoreAdopt(v.(adoptStashed).entries)
	} else if e := m.loadAdopt(); len(e) > 0 {
		log.Printf("[vold] %s: %d adoption records from an earlier process", m.key(), len(e))
		m.restoreAdopt(e)
	}
}

// restoreAdopt takes back a generation's records. Under a guest that booted
// cold they are no longer known to be in place: a rename reported placed may
// have lived only in the old guest's page cache, so the device can lack the
// copy. Still placed, the record went out as a removed copy and the merge
// deleted head's version, another mount's file. Unplaced, a record only
// matches what the guest holds. Every record is kept, in its order (the copy
// in place first, then the one staged over it).
func (m *Mount) restoreAdopt(entries []AdoptEntry) {
	if !m.coldReopen {
		m.Adopt(entries)
		return
	}
	n := 0
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	if m.adopt == nil {
		m.adopt = map[string]AdoptEntry{}
	}
	for _, e := range entries {
		if e.PlacedAt != 0 {
			e.PlacedAt = 0
			n++
		}
		if cur, ok := m.adopt[e.Path]; ok && !sameAdopt(cur, e) {
			if m.adoptNext == nil {
				m.adoptNext = map[string]AdoptEntry{}
			}
			m.adoptNext[e.Path] = e
			continue
		}
		m.adopt[e.Path] = e
	}
	m.saveAdoptLocked()
	if n > 0 {
		log.Printf("[vold] %s: cold boot: %d copies no longer known in place", m.key(), n)
	}
}

// stopDevice stops a mount's ublk device (STOP_DEV then DEL_DEV, which can
// take seconds); a test models a slow one.
var stopDevice = func(d *ublk.Device) error { return d.Stop() }

// MaxHold bounds a commit hold, whatever the caller asks.
const MaxHold = 60 * time.Second

// Hold keeps commits from starting for d (0 ends a hold), as the unnamed holder.
func (m *Mount) Hold(d time.Duration) { m.HoldFor("", d) }

// HoldFor keeps commits from starting for d on behalf of holder; 0 ends that
// holder's hold only. Commits wait while any holder's hold lasts: a drive-mode
// sync finishing inside a discarding detach must not release the detach's
// hold (its flush would then commit the writes being discarded), nor a busy
// detach giving up end a sync's hold mid-write.
//
// A new hold returns once no commit is in flight: the sync that asked for it
// compares the mount's base with the commit it diffed from, and a background
// commit still uploading would land after that check with the guest's newest
// writes, which the sync then also moves aside (two conflict copies of one
// write). The hold counts from when that commit ends, so a commit slower than
// the hold does not use it up. Renewing a live hold does not wait: an explicit
// commit running under it would otherwise delay the renewer (and the release).
func (m *Mount) HoldFor(holder string, d time.Duration) {
	m.holdMu.Lock()
	if m.holdSeq == nil {
		m.holdSeq = map[string]uint64{}
	}
	m.holdSeq[holder]++
	seq := m.holdSeq[holder]
	if d <= 0 {
		delete(m.holds, holder)
		delete(m.stepping, holder)
		m.storeHoldUntilLocked()
		m.holdMu.Unlock()
		return
	}
	d = min(d, MaxHold)
	renew := m.holds[holder] > monoclock.Now()
	m.setHoldLocked(holder, d) // no cadence commit starts meanwhile
	m.holdMu.Unlock()
	if renew {
		return
	}
	// A cut ahead freezing the guest for an API commit gives way: it holds
	// switchMu through the guest's sync and freeze, and the commit it was
	// cut for waits for the hold like any other (cutAhead).
	m.stopCut()
	if strings.HasPrefix(holder, StreamHolderPrefix) {
		// A stream step only must not be frozen between its record and its
		// rename: the commit in flight past its epoch switch can no longer
		// freeze, and one that has not reached it waits for the step
		// (awaitCopySteps) or, a cadence commit, starts under the hold and
		// stops. Waiting for its upload too was most of a stream apply's
		// time (docs/internal/volume-node-share.md, P3).
		m.switchMu.Lock()
		m.switchMu.Unlock() //nolint:staticcheck // waits out the switch in flight
	} else {
		m.commitMu.Lock()
		m.commitMu.Unlock() //nolint:staticcheck // waits out the commit in flight
	}
	m.holdMu.Lock()
	if m.holdSeq[holder] == seq {
		m.setHoldLocked(holder, d)
		if strings.HasPrefix(holder, StepHolderPrefix) {
			if m.stepping == nil {
				m.stepping = map[string]bool{}
			}
			m.stepping[holder] = true
		}
	}
	m.holdMu.Unlock()
}

// ReleaseHolds ends every holder's hold. The host agent calls it once when it
// adopts this daemon after a restart: every hold was taken by the process
// that died, and none of them is ever released otherwise, so the mount's
// commits (and the change-log edits they carry) waited out the full lease,
// a minute after every agent kill.
func (m *Mount) ReleaseHolds() {
	m.holdMu.Lock()
	defer m.holdMu.Unlock()
	if m.holdSeq == nil {
		m.holdSeq = map[string]uint64{}
	}
	for h := range m.holds {
		m.holdSeq[h]++ // a hold still waiting for the commit in flight does not come back
		delete(m.holds, h)
		delete(m.stepping, h)
	}
	m.storeHoldUntilLocked()
}

// StepHolderPrefix names the holds of a step that records copies and then
// renames (or removes) them in the guest (a change-log batch). A commit that
// freezes the running guest waits for such a step to end: frozen between
// the record and the rename, its image holds the copy the record replaced,
// the commit settles the path with both records, and the new copy, renamed
// after the thaw, then matches none and commits as the mount's own write.
const StepHolderPrefix = "log:"

// StreamHolderPrefix names a sequencer-stream step's holds (a copy step,
// so it starts with StepHolderPrefix). Its hold waits only for the commit in
// flight to switch epochs, not for that commit to upload: its records and
// renames are host-side and short, and a commit that has switched freezes
// nothing any more.
const StreamHolderPrefix = StepHolderPrefix + "seq:"

// copyStepWaitMax bounds that wait; a step's hold lease ends it sooner.
var copyStepWaitMax = 20 * time.Second

// awaitCopySteps waits (holding commitMu) until no copy step that is past
// its hold's wait is still running. A step whose hold waits for commitMu has
// recorded nothing yet, and waits for this commit: it is not waited for.
func (m *Mount) awaitCopySteps(ctx context.Context) {
	end := time.Now().Add(copyStepWaitMax)
	for {
		m.holdMu.Lock()
		m.storeHoldUntilLocked()
		busy := false
		for h := range m.stepping {
			if _, ok := m.holds[h]; ok {
				busy = true
				break
			}
			delete(m.stepping, h)
		}
		m.holdMu.Unlock()
		if !busy || ctx.Err() != nil {
			return
		}
		if time.Now().After(end) {
			log.Printf("[vold] %s commit: a change-log step still runs after %s; freezing anyway", m.key(), copyStepWaitMax)
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func (m *Mount) setHoldLocked(holder string, d time.Duration) {
	if m.holds == nil {
		m.holds = map[string]int64{}
	}
	m.holds[holder] = monoclock.Now() + int64(d)
	m.storeHoldUntilLocked()
}

// storeHoldUntilLocked drops lapsed holds and publishes the latest end.
func (m *Mount) storeHoldUntilLocked() {
	now := monoclock.Now()
	var until int64
	for h, u := range m.holds {
		if u <= now {
			delete(m.holds, h)
			continue
		}
		until = max(until, u)
	}
	m.holdUntil.Store(until)
}

// cadenceCommit reports a commit the background cadence started, not a
// caller: one a hold keeps from running.
func (o CommitOpts) cadenceCommit() bool {
	switch o.Reason {
	case "background", "flush", "retry", "pending":
		return true
	}
	return false
}

func (m *Mount) held(now time.Time) bool {
	return !m.closed.Load() && monoclock.FromTime(now) < m.holdUntil.Load()
}
