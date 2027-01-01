// Package vold is the host data plane for volumes: one lazy ublk block device
// per mount, served from a stack of per-epoch overlay files over a committed
// image made of 1 MiB content-addressed blocks (L1 on host NVMe, optionally
// the regional L2, then S3). Commits freeze the guest filesystem for a few
// milliseconds, switch the overlay epoch, and upload only the dirty blocks.
package vold

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Wire constants shared with the control plane, the gateway and the guest.
const (
	BlockSize     = 1 << 20
	SegmentBlocks = 4096
	UnitSize      = 4096 // dirty-tracking granularity inside a block
	unitsPerBlock = BlockSize / UnitSize

	CommitFreezeHold = 10 * time.Second
	PauseFreezeHold  = 30 * time.Second
	// GuestFreezeTimeout bounds the guest's answer to a freeze: its syncfs
	// of the volume (writers keep going) and then FIFREEZE. A guest under a
	// sustained writer takes more than the hold for that, and the hold only
	// starts once FIFREEZE returns, so the two are separate. A guest with
	// the refreeze op gets it once more (freezeGuest).
	GuestFreezeTimeout = 30 * time.Second
	// PauseFreezeTimeout bounds a pause freeze from its call to the guest's
	// answer, wait for freezeMu included: the stop that asks for it gives
	// up after 15 s and runs on as if the volume were never frozen, so one
	// that lands later would be held by nobody.
	PauseFreezeTimeout = 12 * time.Second
	// CrashFallbackAfter bounds how long a running guest whose agent does
	// not freeze (unreachable, wedged, starved) keeps a mount from saving.
	// Past it, and after crashFallbackTries failed freezes in a row, each
	// commit takes the device as it stands (crash-consistent: what a power
	// loss would leave) instead of failing; the first freeze that answers
	// ends it. It stays well under the default RPO throttle (15 minutes),
	// and over a host-wide stall that passes in a few minutes.
	CrashFallbackAfter = 5 * time.Minute
	// crashFallbackCeiling: while hostStallMounts or more mounts of the host
	// fail their freezes within hostStallWindow, the fallback waits for the
	// host to recover, up to this long.
	crashFallbackCeiling = 10 * time.Minute
	hostStallMounts      = 4
	hostStallWindow      = time.Minute

	crashFallbackTries = 3

	GuestCap = "vol1"
)

// CommitRef names an image. Matches the host_commands payload type.
type CommitRef struct {
	CommitID  string `json:"commitId"`
	ImageSha  string `json:"imageSha"`
	IndexSha  string `json:"indexSha"`
	SizeBytes int64  `json:"sizeBytes"`
	SubPath   string `json:"subPath,omitempty"`
}

// cpTakesReports is what the newest commit answer said of POST vol/reports
// (AckPolicy.Reports). Until a commit is answered, and after an answer
// without it (a control plane rolled back), every report goes on its own
// route, as before vol_v 17.
var cpTakesReports atomic.Bool

// CPTakesReports reports whether the host's reports may go batched.
func CPTakesReports() bool { return cpTakesReports.Load() }

// SetCPLacksReports records that the control plane answered the batched
// route as unknown (404): the reports go one route each until a commit
// answer says it takes them. It reports whether this call cleared it.
func SetCPLacksReports() bool { return cpTakesReports.CompareAndSwap(true, false) }

// NoteAckPolicy records what a commit answer's ack policy says of the
// control plane (nil: an answer that carried none, which says nothing).
func NoteAckPolicy(p *AckPolicy) {
	if p != nil {
		cpTakesReports.Store(p.Reports)
	}
}

// cpRefusesZstd is set once the control plane has refused a zstd commit body
// as unsupported (a control plane rolled back to a build without it), so the
// commits after it go out plain at once instead of failing first. A mount
// policy that advertises zstdBody, applied next, clears it: that policy came
// from a control plane that takes it.
var cpRefusesZstd atomic.Bool

// SetCPRefusesZstd records the refusal; it reports whether this call set it.
func SetCPRefusesZstd() bool { return cpRefusesZstd.CompareAndSwap(false, true) }

// policyApplied is called wherever a mount takes a policy from the control plane.
func policyApplied(p Policy) {
	if p.ZstdBody {
		cpRefusesZstd.Store(false)
	}
}

// sendZstd is whether this mount's commit bodies may go out compressed.
func (p Policy) sendZstd() bool { return p.ZstdBody && !cpRefusesZstd.Load() }

// Policy is the per-mount commit policy from the control plane.
type Policy struct {
	// Format is the volume's storage format, sent for format 2 (chunked
	// blocks, volimg/chunked.go): its blocks are mostly recipes, so reads
	// look for one first. Absent: the store guesses (either way both kinds
	// read).
	Format int `json:"format,omitempty"`
	// DenseRecipes: every host a volume may move to reads recipes above 4096
	// spans (heartbeat volRecipeSpansV), so a format 2 commit may cut git packs
	// at entry boundaries. Absent, a commit's recipes stay within 4096 spans.
	DenseRecipes  bool  `json:"denseRecipes,omitempty"`
	BackgroundMs  int64 `json:"backgroundMs"`
	MinIntervalMs int64 `json:"minIntervalMs"`
	// EarlyCleanCommit lets a guest-confirmed API no-op finish during the minimum interval.
	EarlyCleanCommit bool `json:"earlyCleanCommit,omitempty"`
	L2               bool `json:"l2"`
	// DriveLog (a drive-mode read/write mount, behind the control plane's
	// per-volume flag): after each durable commit the host appends the
	// ordinary files the commit created, replaced or removed to the volume's
	// change log, so the other mounts get them without waiting for a merge
	// (drivelog.go).
	DriveLog bool `json:"driveLog,omitempty"`
	FastAck  bool `json:"fastAck"`
	// InlineMeta: the control plane stores a commit's metadata sent inline
	// with SubmitCommit, serves it back (GET vol/meta) until the host has
	// flushed it to S3, and accepts a commit without an intent. Sent only to
	// hosts that advertise volV >= VolCapability.
	InlineMeta bool `json:"inlineMeta,omitempty"`
	// ZstdBody: the control plane takes a commit request body sent with
	// Content-Encoding: zstd. The host compresses a large body only when this
	// is set, so a control plane without it never receives one.
	ZstdBody bool `json:"zstdBody,omitempty"`
	// WriteBehind allows the write-behind uploads for this mount; the host
	// runs them only where it has them enabled (writebehind.go).
	WriteBehind bool `json:"writeBehind,omitempty"`
	// FlushDebounceMs overrides the host's guest-FLUSH debounce when set.
	FlushDebounceMs int64 `json:"flushDebounceMs,omitempty"`
	// DriveLogFlushGapMinMs and DriveLogFlushGapMaxMs override the spacing of
	// a drive-log mount's flush commits (driveLogFlushGap) when set, so the
	// control plane can trade edit latency against merge load per volume
	// without a host rollout.
	DriveLogFlushGapMinMs int64 `json:"driveLogFlushGapMinMs,omitempty"`
	DriveLogFlushGapMaxMs int64 `json:"driveLogFlushGapMaxMs,omitempty"`
	// SyncBudgetMs (a root disk's policy): a cadence commit whose guest sync
	// took longer than this found a guest writing hard. Freezing it then
	// would stall its writers behind everything still dirty, so the commit
	// is put off, for at most MaxDeferMs; explicit commits never wait.
	SyncBudgetMs int64 `json:"syncBudgetMs,omitempty"`
	MaxDeferMs   int64 `json:"maxDeferMs,omitempty"`
	// Prewarm: a mount opened fresh (not reopened, not a root disk) pulls its
	// commit's blocks into L1 in the background (prewarm.go), ahead of the
	// guest's first walk and full read.
	Prewarm bool `json:"prewarm,omitempty"`
	// Durability is what a guest flush (fsync, FUA) waits for on a
	// read/write mount (flushdur.go): "commit" (absent: the host default,
	// PT_VOL_FLUSH_DURABILITY, else commit) acks at once and the data is
	// durable with the next commit; "node" acks once the overlay is on this
	// host's disk; "peer" also once the blocks and a flush manifest are on
	// the regional L2 (S3 without one).
	Durability string `json:"durability,omitempty"`
	// AsyncIndex (a single-writer mount: a root disk or an exclusive data
	// volume, ptxp-v2 P1, behind the control plane's flag): a commit is
	// accepted once its blocks and image.json are durable, with no file
	// index (CommitReq.IndexPending). The index is built afterwards, in
	// commit order, and reported on its own (asyncindex.go). A failed or
	// too-large index never fails a save, holds a stop or refuses a start.
	// A drive-log, chunked or sub_path mount ignores it (their commits need
	// the index to be merged or logged).
	AsyncIndex bool `json:"asyncIndex,omitempty"`
	// The work RPO (ptxp-v2 section 2, "RPO for work"), for a single-writer
	// mount. Zero turns each part off.
	//   RpoAlertS: past this many seconds with a write not yet in a commit,
	//   alert vold.rpo_breach (at most once an hour per mount).
	//   BackpressureS / BackpressureBytes: past this many seconds unsaved,
	//   or this many dirty bytes, the device's writes are slowed (never
	//   failed) until a commit lands (backpressure.go).
	RpoAlertS         int64 `json:"rpoAlertS,omitempty"`
	BackpressureS     int64 `json:"backpressureS,omitempty"`
	BackpressureBytes int64 `json:"backpressureBytes,omitempty"`
	// RpoTargetS is the mount's bounded RPO (M0, docs/internal/vol-rpo.md):
	// the most seconds of acknowledged writes a host loss may cost it. When
	// set it replaces BackpressureS (an older control plane still sends
	// that one for older hosts) and drives, from the age of the oldest
	// unsaved write:
	//   - the cut deadline (rpoCutAfter, a quarter of it): a cadence commit
	//     past it is taken crash-consistently from the host side, without
	//     asking the guest for a sync or a freeze;
	//   - proportional backpressure (rpoRate): writes are slowed smoothly
	//     once the projected unsaved age (age + dirty bytes / upload rate)
	//     passes half the target, hardest at the target, never failed;
	//   - vold.rpo_at_risk past three quarters of it, and vold.rpo_breach
	//     past it (RpoAlertS, when the control plane sends none).
	// Zero (a policy from before M0: a mount opened before the roll, or an
	// older control plane) takes the host's default (SetDefaultRpoTargetS); negative is
	// the control plane's off switch for the org.
	RpoTargetS int64 `json:"rpoTargetS,omitempty"`
	// ReportSave puts the mount in the heartbeat's volSave list (its dirty
	// bytes and the age of its oldest unsaved write), so the control plane
	// can show and enforce its RPO between commits.
	ReportSave bool `json:"reportSave,omitempty"`
}

// defaultRpoTargetS is the bounded RPO of a writable mount whose policy
// names none (Policy.RpoTargetS zero): the host agent sets it from
// PT_VOL_RPO_TARGET_S (0 turns the default off). It makes the bound hold for
// every mount a host serves the moment the host rolls, not only for mounts
// opened since. Atomic: every stats call (heartbeats, reports, the commit
// loop's rpoCheck) reads it while the agent may set it.
var defaultRpoTargetS atomic.Int64

func init() { defaultRpoTargetS.Store(60) }

// SetDefaultRpoTargetS sets the host's default bounded RPO (seconds; 0: off).
func SetDefaultRpoTargetS(s int64) { defaultRpoTargetS.Store(max(s, 0)) }

// DefaultRpoTargetS is the host's default bounded RPO (seconds; 0: off).
func DefaultRpoTargetS() int64 { return defaultRpoTargetS.Load() }

// rpoTarget is the mount's bounded RPO in seconds (0: none).
func (p Policy) rpoTarget() int64 { return p.rpoTargetWith(defaultRpoTargetS.Load()) }

// rpoTargetWith is rpoTarget with the host default def.
func (p Policy) rpoTargetWith(def int64) int64 {
	switch {
	case p.RpoTargetS > 0:
		return p.RpoTargetS
	case p.RpoTargetS < 0:
		return 0
	}
	return max(def, 0)
}

// recordsFirstWrite reports whether a mount of this policy keeps its epochs'
// first writes in state.json as they happen.
func (p Policy) recordsFirstWrite() bool {
	return p.rpoTarget() > 0 || p.RpoAlertS > 0 || p.BackpressureS > 0 || p.BackpressureBytes > 0 || p.ReportSave
}

// Flush durability levels (Policy.Durability).
const (
	DurabilityCommit = "commit"
	DurabilityNode   = "node"
	DurabilityPeer   = "peer"
)

// VolCapability is the host's volume capability (heartbeat volV). 2 adds
// inline commit metadata, the meta-flushed and blocks-flushed reports, GET
// vol/meta fallbacks, intent-less commits, volume.flush_l2 and the guest
// sync before a freeze. 3 adds volume.sync (drive mode) and adopted files.
// 4: sandbox.restore commits and closes the old guest's mounts and boots
// the restored guest with the volMounts it carries. 5 adds the drive change
// log (volume.logapply, policy.driveLog). 6: read-only drive views apply the
// change log too (volume.logapply on a view), and drive log entries may carry
// small files' bytes inline. 7: a writable sub_path drive mount appends to the
// change log too (its paths relative to its subdir; the control plane puts the
// subdir in front), and a receiver cuts an entry's commitSubPath off before it
// looks the path up in the writer's commit. 8: node replicas
// (volume.replica.open/close): one read/write mount of a volume per host,
// served by no VM, its filesystem mounted by the host kernel and frozen there
// for commits. A host advertises 8 only once its daemon set replicas up
// (VolCapabilityNoReplica otherwise). 9: a node replica is a full drive-sync
// participant: volume.logapply and volume.sync with a replicaId apply other
// writers' changes into the replica's host filesystem (cmd/host-agent
// vol_replica_sync.go), change-log cursors survive an agent restart, and each
// drive log append names the generation that made its commit. 10: the
// sequencer stream (cmd/host-agent vol_seq.go, internal/volseq): the control
// plane long-polls a node replica's host for each closed small-file change
// as it happens and pushes the volume's ordered stream back, applied
// natively into the replica; a change-log entry may name the stream version
// it is again (streamVid), which a receiver relabels instead of rewriting.
// 11: node share moves (P7): a memory image records its mounted shares in
// the S3 sidecar (vol-shares.json), and one whose share is served here from
// another replica of the same volume resumes (its relay is mounted again at
// once) instead of cold-booting. 12 (ptxp-v2 P1): policy.asyncIndex (a
// commit may arrive with indexPending and no index; the host reports the
// index later through POST vol/commits/:id/index), the RPO policy
// (rpoAlertS, backpressureS, backpressureBytes) and the heartbeat's volSave.
// 13: a volume.logapply may carry its append's rows (prev, last, entries:
// cmd/host-agent vol_logapply.go); a run whose cursor is at or past prev
// applies them before it reads the log (it still reads it after them).
// 14: a volume.logapply that arrives while the mount's run goes on hands its
// rows to that run, which applies them instead of reading them from the log
// again (13 dropped them, and every carried row crossed the link twice); a
// run that fails is run again, backing off, and a run deferred past its
// tries goes on at a slow pace instead of stopping; and a run that left
// entries to the merge has the mount synced once the log goes quiet. The
// control plane carries rows only to hosts at 14 (VOL_V_DRIVE_LOG_INLINE).
// 15: a `peer` mount keeps its flush chain in object storage, create-only,
// with a commit marker before each submit, and a fresh open replays the
// generation VolMount.Replay names (flushchain.go, replay.go); the control
// plane sends durability peer and Replay only to hosts at 15 (VOL_V_FSYNC).
// 16: a format 2 save is acknowledged ahead of its chunk write at every size
// (chunkbehind.go, stagebehind.go: the unsaved bound follows L1's size, a
// commit past it puts what fits behind the ack, idle blocks are staged ahead);
// the control plane sends a fork's explicit-commit mount the format 2 policy,
// where it sends whole blocks to a host below 16 (VOL_V_CHUNK_BEHIND).
// 17: once a commit answer says the control plane takes them
// (AckPolicy.Reports), the host's blocks-flushed, meta-flushed and chunk
// stored reports go together in one POST vol/reports per send (every commit
// and upload on the host, cmd/host-agent vol_reports.go), each item answered
// as its own route answers it; the old routes stay for hosts below 17 and for
// a control plane without the batched one.
const VolCapability = 17

// VolChunkV is the heartbeat's volChunkV, volume format 2's own capability
// ladder (beside vol_v, so it never races other volume work for a step).
// 1: the host reads chunked blocks (volimg/chunked.go): a block stored as a
// recipe of chunks in packs reads like a whole one, wherever the host reads
// blocks (mounts, the gateway, prewarm). The control plane places format 2
// volumes only on such hosts. 2: a format 2 mount (Policy.Format) commits its
// changed blocks as recipes (Config.Chunks), deduplicated through the chunk
// catalog. 3 is the highest step any host has reported: its meaning (a format
// that is gone) is retired, and the number stays so the ladder never steps
// back during a host roll.
const VolChunkV = 3

// VolRecipeSpansV is the heartbeat's volRecipeSpansV: 1 once the host reads
// recipes of up to 32768 spans (volimg.maxRecipeSpans). The control plane sends
// Policy.DenseRecipes only while every host that can mount volumes advertises
// it, so no host is handed a recipe it would reject.
const VolRecipeSpansV = 1

// Inline metadata bounds (the control plane's META_INLINE_MAX_*): a commit
// whose metadata is larger (or has more objects) uploads it in the commit's
// own wave, as before. A map segment is 128 KiB raw and a small ext4 change
// touches two or three (journal and data), so 1 MiB covers those plus the
// image and the index pages.
const (
	InlineMetaMaxBytes   = 1 << 20
	InlineMetaMaxObjects = 64
)

// Meta kinds, in CommitReq.Meta and the GET vol/meta route.
const (
	MetaImage = "image" // image.json of a commit, by imageSha
	MetaIndex = "index" // index.bin of a commit, by indexSha
	MetaMaps  = "maps"  // a map segment
	MetaIdx   = "idx"   // an index page or ino page
)

// MetaObject is one metadata object sent inline with a commit. Body is raw
// (base64 in JSON); the control plane hashes it again and refuses the commit
// when Sha does not match.
type MetaObject struct {
	Kind string `json:"kind"`
	Sha  string `json:"sha"`
	Body []byte `json:"body"`
}

// VolMount is one mount as the control plane sends it.
type VolMount struct {
	MountID      string    `json:"mountId"`
	VolumeID     string    `json:"volumeId"`
	OrgID        string    `json:"orgId"`
	MountPath    string    `json:"mountPath"`
	ReadOnly     bool      `json:"readOnly"`
	SubPath      string    `json:"subPath"`
	Generation   int       `json:"generation"`
	Commit       CommitRef `json:"commit"`
	BaseCommitID string    `json:"baseCommitId"`
	S3Prefix     string    `json:"s3Prefix"`
	Policy       Policy    `json:"policy"`
	// Reopen marks a generation left unflushed on this host: Open reattaches
	// its overlays. Commit is then the ref the generation first opened at,
	// older than its own writes, so a fresh device is never built from it.
	// When the generation is gone (drained and retired before the control
	// plane heard), Open opens Fallback instead (the next generation, at
	// head), or fails with generation_gone when there is none.
	Reopen bool `json:"reopen,omitempty"`
	// Replay names the previous generation of an fsync-class mount: a fresh
	// open seals its flush chain and lays its acknowledged flushes over the
	// head commit before the guest boots (replay.go).
	Replay   *FlushReplay `json:"replay,omitempty"`
	Fallback *VolMount    `json:"fallback,omitempty"`
	// View: a read-only mount of a drive-mode volume. Its device is writable
	// (the guest shows it read-only), so head's changes can be written into
	// it file by file; nothing written there is ever committed.
	View bool `json:"view,omitempty"`
	// Root marks the sandbox's root disk: host-agent boots the guest from
	// this device (vda) instead of a template copy, and the guest never
	// mounts it through the volume verbs (the kernel mounts it as /).
	Root bool `json:"root,omitempty"`
	// Exclusive marks the volume's one writer (the PTXP v2 work volume): the
	// control plane re-points it at head on every boot, so it is never pulled
	// after one, and it commits on a root disk's cadence (Policy carries it).
	Exclusive bool `json:"exclusive,omitempty"`
	// DeviceBytes (a root disk only): the size the device is built at when
	// the image is smaller. The new space is holes, so nothing is stored for
	// it, and the guest's filesystem stays at its own size: it can then grow
	// online into the space (host-agent disk_grow.go) without the device
	// changing size, which a ublk device cannot do on the hosts' kernel 6.8
	// (UBLK_U_CMD_UPDATE_SIZE is 6.16+). The image never shrinks.
	DeviceBytes int64 `json:"deviceBytes,omitempty"`
	// Drive: a read/write mount of a drive-mode volume. The control plane
	// catches it up with head file by file (volume.sync), without unmounting
	// it, so nothing else swaps its disk to catch it up.
	Drive bool `json:"drive,omitempty"`
	// Optional: the caller marked the mount required: false. A boot whose
	// device for it cannot be opened, or whose guest cannot mount it, goes on
	// without it: the device is closed, nothing is left at the mount path, and
	// the mount is reported failed, which the control plane holds and retries
	// (apps/api/src/vol/optionalMounts.ts). Never set on a root disk, an
	// exclusive mount or an unflushed reopen, and ignored there
	// (host-agent volOptional): those keep the boot strict.
	Optional bool `json:"optional,omitempty"`
}

// MountSpec is what Daemon.Open needs: the mount plus where its sandbox lives.
type MountSpec struct {
	VolMount
	SandboxID string `json:"sandboxId"`
	JailDir   string `json:"jailDir"`
	// Restore opens the mount under a guest restored from a memory image:
	// the device must hold exactly the bytes that guest last saw.
	Restore bool `json:"restore,omitempty"`
}

// ErrNotRestorable refuses a memory resume on a mount whose device no longer
// holds what the paused guest saw (a crash epoch's journal replay went into
// its base). The resume cold-boots instead.
var ErrNotRestorable = &CodedError{Code: "not_restorable", Msg: "the volume device changed under the paused guest; a cold boot is needed"}

// Device is what CH and the guest need to know about a mount's disk.
type Device struct {
	NodePath string `json:"node"`
	Serial   string `json:"serial"`
	CHID     string `json:"chId"`
	DevID    int    `json:"devId"`
	Major    uint32 `json:"major"`
	Minor    uint32 `json:"minor"`
	ReadOnly bool   `json:"readOnly"`
}

// Overwrite is one path a merge replaced or skipped.
type Overwrite struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

// CommitResult is HostCommitResult on the wire.
type CommitResult struct {
	CommitID         string      `json:"commitId"`
	Outcome          string      `json:"outcome"` // fast | merged | queued | noop
	HeadCommitID     string      `json:"headCommitId"`
	MergeJobID       string      `json:"mergeJobId,omitempty"`
	Overwritten      []Overwrite `json:"overwritten"`
	Skipped          []Overwrite `json:"skipped"`
	OverwrittenCount int         `json:"overwrittenCount"`
	DurationMs       int64       `json:"durationMs"`
	// Ref is the image this mount now serves as its base. Not on the wire to
	// the control plane; host-agent uses it for vol-meta.json.
	Ref *CommitRef `json:"ref,omitempty"`
	// HeadRef is the head a merge wait saw land (the derived image for a
	// sub_path mount), so a pull can open it without asking again.
	HeadRef *CommitRef `json:"headRef,omitempty"`
	// Finished: the host commands (CommitOpts.CommandID) the control plane
	// finished with this result at the head CAS (CommitReq.Command). Like
	// Ref, between vold and host-agent only: the agent clears it before it
	// completes the command, so its completion carries what was recorded.
	Finished []string `json:"finished,omitempty"`
}

// CommitStats is the `stats` object sent with a commit.
type CommitStats struct {
	ChangedPaths    int   `json:"changed_paths"`
	DeletedPaths    int   `json:"deleted_paths"`
	DirtyBlocks     int   `json:"dirty_blocks"`
	UploadedBlocks  int   `json:"uploaded_blocks"`
	UploadedBytes   int64 `json:"uploaded_bytes"`
	DurationMs      int64 `json:"duration_ms"`
	PauseMs         int64 `json:"pause_ms,omitempty"`
	CrashConsistent bool  `json:"crash_consistent,omitempty"`
	// RemovedCopies (IndexResult.Removed) go to the merge job with the
	// commit: a commit that carries any is never a noop or foreign-only.
	RemovedCopies []RemovedCopy `json:"removed_copies,omitempty"`
	// ResubmitOf: this commit is the mount's resubmission of a side commit
	// whose merge job failed (the first one, through any resubmissions in
	// between): a copy of the mount's image under a new id, whose entries
	// keep the vids of the commits that wrote them.
	ResubmitOf string `json:"resubmit_of,omitempty"`
	// SettlesBehind: UploadedBytes counts every pending block whole, and this
	// host may report what they really stored with the last of them
	// (FlushedReport.StoredBytes, settle.go). A control plane that does not
	// know it keeps the whole count.
	SettlesBehind bool `json:"settles_behind,omitempty"`
}

// Holder is a guest process that keeps a mount busy.
type Holder struct {
	Pid  int    `json:"pid"`
	Comm string `json:"comm"`
	Kind string `json:"kind"`
	Path string `json:"path"`
}

// GuestMountReq asks the guest to mount a device.
type GuestMountReq struct {
	Serial    string `json:"serial"`
	MountPath string `json:"mountPath"`
	ReadOnly  bool   `json:"readOnly"`
	// View: mount a read-only view of a writable device (guest cap
	// vol1.roview; an older agent mounts it in place).
	View bool `json:"view,omitempty"`
}

// Control plane requests and responses (section 6 of the volumes contract).
type IntentReq struct {
	VolumeID     string `json:"volumeId"`
	MountID      string `json:"mountId,omitempty"`
	CommitID     string `json:"commitId"`
	BaseCommitID string `json:"baseCommitId"`
	// Generation is the mount generation this host holds. The control plane
	// fences a root volume's commits on it.
	Generation int `json:"generation,omitempty"`
}

type Intent struct {
	IntentID       string `json:"intentId"`
	LeaseExpiresAt string `json:"leaseExpiresAt"`
}

type CommitReq struct {
	VolumeID     string      `json:"volumeId"`
	MountID      string      `json:"mountId,omitempty"`
	CommitID     string      `json:"commitId"`
	IntentID     string      `json:"intentId"`
	BaseCommitID string      `json:"baseCommitId"`
	SubPath      string      `json:"subPath,omitempty"`
	Generation   int         `json:"generation,omitempty"`
	ImageSha     string      `json:"imageSha"`
	IndexSha     string      `json:"indexSha"`
	SizeBytes    int64       `json:"sizeBytes"`
	LogicalBytes int64       `json:"logicalBytes"`
	FileCount    int64       `json:"fileCount"`
	Stats        CommitStats `json:"stats"`
	// Meta is the commit's image.json, new map segments, new index pages and
	// index.bin, when they were not uploaded to S3 before the commit (policy
	// policy.inlineMeta). The host flushes them to S3 after the ack and reports
	// meta-flushed.
	Meta []MetaObject `json:"meta,omitempty"`
	// Zstd (Policy.ZstdBody) lets the CP client send this request zstd
	// compressed. Not part of the body.
	Zstd bool `json:"-"`
	// PendingBlocks are the blocks a fast-acked commit wrote to the host's L1
	// and the L2 but not yet to S3 (reported flushed as they land). L2Node is
	// the cache node the first of them went to.
	PendingBlocks []string `json:"pendingBlocks,omitempty"`
	L2Node        string   `json:"l2Node,omitempty"`
	// SaveAfter: what the mount holds unsaved once this commit lands
	// (Mount.saveAfter); the control plane writes it on the mount row
	// with the commit.
	SaveAfter *SaveFigure `json:"saveAfter,omitempty"`
	// PendingNodes[i] is the L2 node PendingBlocks[i] was written to.
	PendingNodes []string `json:"pendingNodes,omitempty"`
	// ForeignOnly (IndexResult.ForeignOnly): the control plane records the
	// commit without a merge job to run. A drive mount commits every copy
	// another mount's change brought in, and merging each of those (one per
	// receiver per change) is merge work that changes nothing.
	ForeignOnly bool `json:"foreignOnly,omitempty"`
	// FoldersOnly (IndexResult.FoldersOnly): a foreign-only commit that holds
	// no copy, only its own folders' times. The control plane still settles
	// it as a side commit, but takes it onto head when its base is head and
	// nothing is queued (a lone writer's temp file made and removed between
	// two commits looks the same, and a side commit there would leave the
	// mount's base behind head for good).
	FoldersOnly bool `json:"foldersOnly,omitempty"`
	// Unchanged: the commit's file index is its base's (IndexResult.Unchanged),
	// so a merge of it would change nothing on head. The image still moved
	// (the mount and unmount rewrite ext4's own metadata), so the commit is
	// recorded and becomes the mount's base, but a side commit is recorded
	// with its job already done instead of queueing a merge.
	Unchanged bool `json:"unchanged,omitempty"`
	// IndexPending (Policy.AsyncIndex): IndexSha is empty and the file index
	// follows (IndexCP.CommitIndexed). The control plane takes such a commit
	// only as a fast-forward of a single-writer mount; anything else is
	// refused with index_required and the mount indexes inline again.
	IndexPending bool `json:"indexPending,omitempty"`
	// Command: the volume.commit host commands this commit answers, and the
	// result each would be completed with if the commit lands on the head.
	// The control plane finishes them in the head CAS's transaction and
	// names them in CommitResp.CommandsFinished; one that does not know the
	// field ignores it, and the host completes them as before.
	Command *CommitCommand `json:"command,omitempty"`
}

// CommitCommand is CommitReq.Command.
type CommitCommand struct {
	IDs    []string     `json:"ids"`
	Result CommitResult `json:"result"`
}

// IndexReport is the file index of a commit accepted without one
// (CommitReq.IndexPending): index.bin and its pages are in S3 when it is sent.
type IndexReport struct {
	VolumeID     string `json:"volumeId"`
	IndexSha     string `json:"indexSha"`
	LogicalBytes int64  `json:"logicalBytes"`
	FileCount    int64  `json:"fileCount"`
	ChangedPaths int    `json:"changedPaths"`
	DeletedPaths int    `json:"deletedPaths"`
}

// IndexCP reports late indexes. A CPClient that lacks it never commits
// without an index.
type IndexCP interface {
	CommitIndexed(ctx context.Context, commitID string, r IndexReport) error
}

type CommitResp struct {
	Outcome      string `json:"outcome"`
	HeadCommitID string `json:"headCommitId"`
	Seq          *int64 `json:"seq,omitempty"`
	MergeJobID   string `json:"mergeJobId,omitempty"`
	// CommandsFinished: the ids of CommitReq.Command finished with this
	// commit as their answer (CommitReq.Command's result).
	CommandsFinished []string `json:"commandsFinished,omitempty"`
	// AckPolicy: the operator's L2 and fast-ack flags as they are now. Absent
	// from an older control plane.
	AckPolicy *AckPolicy `json:"ackPolicy,omitempty"`
}

// AckPolicy is the part of a mount's Policy the operator's flags decide, sent
// with each commit's answer: a mount's Policy is otherwise fixed when it opens,
// and a sandbox can run for weeks after a flag changes.
type AckPolicy struct {
	L2      bool `json:"l2"`
	FastAck bool `json:"fastAck"`
	// Reports: the control plane takes POST vol/reports, the flushed,
	// meta-flushed and stored reports of every commit on the host in one
	// request (CPTakesReports). Absent from one that does not.
	Reports bool `json:"reports,omitempty"`
}

// SupersededBy is the resubmission that carries a superseded job's changes:
// its commit, and its merge job ("" when it landed on head at once).
type SupersededBy struct {
	JobID    string `json:"jobId"`
	CommitID string `json:"commitId"`
	ImageSha string `json:"imageSha"`
}

type HeadResp struct {
	Head      CommitRef     `json:"head"`
	JobState  string        `json:"jobState,omitempty"`
	JobResult *CommitResult `json:"jobResult,omitempty"`
	JobError  string        `json:"jobError,omitempty"`
	// JobGivenUp: a failed job the control plane gave up (an operator
	// abandoned it, the fast-acked blocks it needed were lost, or its volume
	// was deleted). It is never retried and never lands: the mount stops
	// following it.
	JobGivenUp bool `json:"jobGivenUp,omitempty"`
	// JobSupersededBy: a failed job a resubmission of the mount replaced
	// (the same changes committed again on its base). The mount follows
	// that commit's job instead; it is here when the answer to the
	// resubmission never reached the mount.
	JobSupersededBy *SupersededBy `json:"jobSupersededBy,omitempty"`
	// Unsettled (settled heads only): a merge of the mount's own commits was
	// still waiting when the wait ran out, so head may not contain them.
	Unsettled bool `json:"unsettled,omitempty"`
	// A sub_path mount's sync that named the commit its mount shows (from):
	// Behind, Head is the folder's image at an earlier head (HeadCommitID is
	// the head) that already contains the mount's commits; Deriving, there is
	// no newer image of the folder yet (Head is empty). Either way the control
	// plane sends the mount another sync once the head's image is derived.
	Behind       bool   `json:"behind,omitempty"`
	Deriving     bool   `json:"deriving,omitempty"`
	HeadCommitID string `json:"headCommitId,omitempty"`
	// FromLanded (a read that asked for it, fromLanded=1, of a mount without
	// a sub_path): whether the commit named by from is on Head, as a head
	// commit at or before it or a side commit whose merge landed at or
	// before it. Ordered by the control plane's head sequence, never by
	// commit ids. nil: the control plane did not say (one that predates it).
	FromLanded *bool `json:"fromLanded,omitempty"`
}

type MountReport struct {
	State string `json:"state"` // mounted | unflushed | unmounted | lost | failed
	// Code classifies a failure ("template_lacks_volume_support").
	Code string `json:"code,omitempty"`
	// GuestCaps are the guest agent's capabilities, sent with a refusal for
	// lack of support so the CP can mark the template.
	GuestCaps  []string `json:"guestCaps,omitempty"`
	DirtyBytes int64    `json:"dirtyBytes"`
	// DroppedBlocks: with code mount_fenced, the 1 MiB blocks DirtyBytes
	// (the unsaved bytes the fenced generation dropped) lie in.
	DroppedBlocks int64  `json:"droppedBlocks,omitempty"`
	LastCommitID  string `json:"lastCommitId,omitempty"`
	LastCommitAt  string `json:"lastCommitAt,omitempty"`
	Error         string `json:"error,omitempty"`
	// What the device now serves, sent with "mounted". A memory resume
	// reopens the generation its snapshot recorded, which is not the one the
	// start command asked for, so the host is the authority here.
	Generation      int    `json:"generation,omitempty"`
	MountedCommitID string `json:"mountedCommitId,omitempty"`
	BaseCommitID    string `json:"baseCommitId,omitempty"`
	DeviceID        string `json:"deviceId,omitempty"`
	Serial          string `json:"serial,omitempty"`
}

// CPClient is the host's view of the control plane's /vol endpoints.
type CPClient interface {
	BeginIntent(ctx context.Context, r IntentReq) (Intent, error)
	SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error)
	AwaitHead(ctx context.Context, mountID, afterJob string, wait time.Duration) (HeadResp, error)
	ReportMount(ctx context.Context, mountID string, r MountReport) error
}

// MetaCP is the part of the control plane client the inline commit needs
// (policy.inlineMeta). A CPClient that lacks it never sends inline metadata.
type MetaCP interface {
	// MetaFlushed reports that a commit's inline metadata is in S3.
	MetaFlushed(ctx context.Context, volumeID, commitID string) error
	// GetMeta reads a metadata object the control plane still holds for a
	// commit whose flush has not landed. ErrMetaNotFound when it has none.
	GetMeta(ctx context.Context, kind, org, volumeID, sha string) ([]byte, error)
}

// CommitLookupCP reads what the control plane recorded for a commit id: its
// ref, or nil when the id is not recorded. A try of a commit that an earlier
// try may have landed asks before it writes the commit's index.bin (see
// lookupLanded), and so does a late index before it stores one. verify asks
// the control plane to repair the commit's row to its stored index first,
// when they differ (a base whose index no longer loads).
type CommitLookupCP interface {
	LookupCommit(ctx context.Context, volumeID, mountID, commitID string, verify bool) (*CommitRef, error)
}

// BlocksCP reports fast-acked blocks that reached S3.
type BlocksCP interface {
	// BlocksFlushed reports blocks of one commit ("" when not known).
	BlocksFlushed(ctx context.Context, commitID string, shas []string) error
}

// FlushedReport is one commit's blocks in a batched blocks-flushed report
// (CommitID "" for blocks whose commit is not known).
type FlushedReport struct {
	CommitID string
	Shas     []string
	// StoredBytes: what storing all of the commit's pending blocks uploaded
	// (settle.go); nil when that is not known for certain.
	StoredBytes *int64
}

// BlocksBatchCP reports the flushed blocks of several commits in one request
// (vol_v 17, CPTakesReports). errs[i] is reports[i]'s answer, as BlocksFlushed
// would have answered it; err (errs nil) when none was recorded.
type BlocksBatchCP interface {
	BlocksFlushedBatch(ctx context.Context, reports []FlushedReport) (errs []error, err error)
}

// ErrMetaNotFound: the control plane holds no such metadata object.
var ErrMetaNotFound = errors.New("vold: metadata not held by the control plane")

// GuestSyncCap is the guest capability for the sync op.
const GuestSyncCap = "vol1.sync"

// GuestSyncer is a Guest that can syncfs one volume's filesystem.
type GuestSyncer interface {
	Sync(ctx context.Context, sandboxID, serial string) error
}

// GuestRefreezeCap is the guest capability for the refreeze op.
const GuestRefreezeCap = "vol1.refreeze"

// GuestRefreezer is a Guest whose freezes can be tagged with an id and kept.
// Refreeze is Freeze tagged id; a volume the guest holds frozen under the
// same id keeps that freeze, its watchdog re-armed for hold, and answers as
// a freeze does. A freeze held under any other id, or none, is refused
// "already frozen" as Freeze refuses it. The guest runs one freeze of a
// volume at a time, so a refreeze sent while the freeze it names is still
// in its syncfs or FIFREEZE answers once that freeze has frozen.
type GuestRefreezer interface {
	Refreeze(ctx context.Context, sandboxID, serial string, hold time.Duration, id string) error
}

// Guest is implemented by host-agent over the in-VM agent's vsock.
type Guest interface {
	Caps(ctx context.Context, sandboxID string) ([]string, error)
	Freeze(ctx context.Context, sandboxID, serial string, hold time.Duration) error
	Thaw(ctx context.Context, sandboxID, serial string) error
	Mount(ctx context.Context, sandboxID string, r GuestMountReq) (guestDev string, err error)
	Unmount(ctx context.Context, sandboxID, serial, mountPath string) (holders []Holder, err error)
	Busy(ctx context.Context, sandboxID, serial string) ([]Holder, error)
}

// BlockStore holds image blocks, map segments and index pages by sha, per
// org. Get returns raw (decoded, verified) bytes. Put hashes raw itself and
// applies the claim-on-dedup rules.
type BlockStore interface {
	Get(ctx context.Context, org, sha string) ([]byte, error)
	Put(ctx context.Context, org string, raw []byte) (sha string, uploaded bool, err error)
	Has(ctx context.Context, org, sha string) (bool, error)
}

// ObjectStore is the part of the store that deals in map segments and the
// per-commit files (image.json, index.bin) rather than image blocks.
type ObjectStore interface {
	PutMap(ctx context.Context, org string, raw []byte) (sha string, err error)
	GetMap(ctx context.Context, org, sha string) ([]byte, error)
	// PutCommitFile writes P/vol/<org>/<volumeID>/commits/<commitID>/<name>.
	PutCommitFile(ctx context.Context, org, volumeID, commitID, name string, body []byte) error
	// PutIdx stores one index or ino page.
	PutIdx(ctx context.Context, org string, raw []byte) error
	// GetRefFile reads a file of the image a CommitRef names: the commit
	// directory, or the derived sub_path directory when ref.SubPath is set.
	GetRefFile(ctx context.Context, org, volumeID string, ref CommitRef, name string) ([]byte, error)
}

// L2 is the optional regional block cache. Values are the stored envelope.
type L2 interface {
	Get(ctx context.Context, sha string) ([]byte, error)
	Put(ctx context.Context, sha string, encoded []byte) error
	PutProducer(ctx context.Context, sha string, encoded []byte) error
}

// L2Ready is the optional side of an L2 that says whether it can take a write
// now (regionalcache.Manager: a ring is selected). An L2 without it is taken
// as always ready.
type L2Ready interface {
	Ready() bool
}

// ImageView is a read-only view of an image at a point in time.
type ImageView interface {
	ReadAt(ctx context.Context, p []byte, off int64) error
	Size() int64
}

// Extent is a byte range of the image.
type Extent struct {
	Off int64 `json:"off"`
	Len int64 `json:"len"`
}

// IndexReq asks for the file index of a new commit.
type IndexReq struct {
	Org      string
	VolumeID string
	CommitID string
	Base     CommitRef // the index to diff against
	Image    ImageView // the new image, frozen
	Dirty    []Extent  // 4 KiB-granular ranges that changed since Base
	Helper   string
	// NoUpload returns the new pages in IndexResult.Pages instead of storing
	// them (and index.bin): the commit sends or uploads them itself.
	NoUpload bool
	// Adopt are files a drive-mode sync copied in from head (see AdoptEntry).
	Adopt []AdoptEntry
	// DriveLog asks for IndexResult.LogChanges, small files and new folders
	// with their content inline (LogChange.Inline).
	DriveLog bool
	// Files asks for IndexResult.Files (a format 2 commit).
	Files bool
	// Drive: the mount is a read/write mount of a drive-mode volume
	// (Mount.Drive), whose merge never applies a folder whose times alone
	// moved: IndexResult.ForeignOnly is decided for it even with no copy
	// recorded (a sync or a change-log batch stages its copies before it
	// records them).
	Drive bool
}

// AdoptEntry is a file a drive-mode sync wrote into the guest as a copy of
// head's version. While the file still has the size and mtime the sync left
// it with, a commit indexes it with head's vid (Vid, a ULID) instead of its
// own: it is not this writer's change, so a merge never lets it replace a
// newer version, and other mounts see nothing new to sync.
type AdoptEntry struct {
	Path    string `json:"path"`
	Vid     string `json:"vid"`
	Size    int64  `json:"size"`
	MtimeMs int64  `json:"mtimeMs"`
	// Ino, when known, must match too: the sync gives a copy head's mtime,
	// so size and mtime alone could also describe a file the guest wrote
	// over it and dated back (a restore, rsync -t).
	Ino uint64 `json:"ino,omitempty"`
	// CtimeNs, when set, must match too: the copy's ctime once it is in
	// place (the rename moves it, so it is learned after: see Mount.Placed).
	// A guest that writes over the copy in place and dates it back (cp -p,
	// rsync --inplace -t) keeps its size, mtime and inode; not its ctime.
	// 0: unknown, matched without.
	CtimeNs int64 `json:"ctimeNs,omitempty"`
	// Dir: a directory the sync made, matched by Ino alone.
	Dir bool `json:"dir,omitempty"`
	// Pending: recorded before the sync made the directory or link, so a
	// host agent killed in between leaves the copy recorded. It matches by
	// type (and a link's size) until the record with the inode replaces it.
	Pending bool `json:"pending,omitempty"`
	// Gone: a sync removed the path (another mount's delete of version Vid).
	// The commit's delete of it is that mount's change, not this one's: it
	// is never adopted as anything, and the drive change log does not send
	// it back.
	Gone bool `json:"gone,omitempty"`
	// LogAt (unix ms), when set, says the drive change log brought this
	// change (a copy at Vid, or the removal of Vid), so the mount also keeps
	// it as a log-applied record (Mount.LogApplied) after the commit settles
	// the adoption: it outlives a host agent restart until head catches up.
	LogAt int64 `json:"logAt,omitempty"`
	// PlacedAt (unix ns) is when the host reported the copy at Path (see
	// Mount.Placed); 0 until then. A record is written before its copy is
	// renamed into place, so only a placed one tells a copy the guest
	// removed from one the sync never finished: a commit whose image was
	// taken after PlacedAt and holds nothing at Path carries the removal
	// (IndexResult.Removed). Set by vold, never by the sender.
	PlacedAt int64 `json:"placedAt,omitempty"`
}

// RemovedCopy is a copy a sync or the change log placed at Path (version
// Vid, another commit's) that the guest removed or moved away before any
// commit of this mount indexed it. The commit's delta cannot show it (its
// base never had the path), so the commit names it: the merge removes Path
// from head only while head still holds exactly Vid there.
type RemovedCopy struct {
	Path string `json:"path"`
	Vid  string `json:"vid"`
}

// IndexResult is the new index root. Root is the exact index.bin body; vold
// writes it to the commit directory and hashes it.
type IndexResult struct {
	// Adopted are the paths of IndexReq.Adopt this commit indexed, with
	// head's vid or its own: either way they are settled.
	Adopted []string
	Root    []byte
	// RootStored says the builder already stored Root as the commit's
	// index.bin.
	RootStored bool
	// Pages are the new index and ino pages, with NoUpload.
	Pages        [][]byte
	LogicalBytes int64
	FileCount    int64
	ChangedPaths int
	DeletedPaths int
	// LogChanges are the commit's own changes the drive change log can carry
	// (nil when it has none or any it cannot): see LogChange.
	LogChanges []LogChange
	// ForeignOnly: every change is a copy another mount made (adopted with
	// head's vid, or a removal recorded as head's) or a directory's times
	// moving with its children. Nothing in it is this mount's own, so there
	// is nothing for a merge to fold in (see CommitReq.ForeignOnly).
	ForeignOnly bool
	// FoldersOnly: ForeignOnly from a drive mount's own folders' times alone,
	// no copy (see CommitReq.FoldersOnly).
	FoldersOnly bool
	// Unchanged: the delta against the base index is empty and no placed
	// copy went missing. Every path is as the base's index has it, so a merge
	// (which works from the index alone) has nothing to fold in; what moved
	// is typically filesystem metadata (the superblock, the journal, group
	// descriptors a mount or unmount rewrites). The index sees a write only
	// through the inode (mtime, ctime, size, extents): an in-place write of
	// the same size whose timestamp never reached the disk (lazytime, or the
	// guest gone before jbd2 committed it) looks unchanged here, as it does
	// to the merge.
	Unchanged bool
	// Removed are the placed copies (IndexReq.Adopt with PlacedAt) the
	// image no longer holds and the delta does not decide: see RemovedCopy.
	// Their paths are in Adopted too.
	Removed []RemovedCopy
	// Files are the regular files the commit created or changed, with their
	// extents: a format 2 commit cuts their data along each file
	// (ChunkWriter), so the same file stores the same chunks in any image.
	Files []FileExtents
}

// FileExtents is one regular file's data in the image.
type FileExtents struct {
	Ino     uint64
	Extents []FileExtent
}

// FileExtent maps Len bytes of a file at FileOff to the image at ImageOff.
type FileExtent struct {
	FileOff, ImageOff, Len int64
}

// LogChange is one ordinary change a commit made itself: "put" (a file
// created or replaced, Vid the commit's own), "del", "mv" (a file moved
// unchanged from SrcPath, whose base version was SrcBaseVid, to Path),
// "mkdir" (a new empty folder) or "rmdir" (a folder that was empty in the
// base). BaseVid is the version the commit's base held at Path ("" for
// none). Everything else a commit does (links, moved or removed trees, type
// changes, SQLite databases, copies a sync adopted) reaches other mounts
// through the merge.
type LogChange struct {
	Path       string `json:"path"`
	Op         string `json:"op"`
	Vid        string `json:"vid,omitempty"`
	BaseVid    string `json:"baseVid"`
	Size       int64  `json:"size"`
	SrcPath    string `json:"srcPath,omitempty"`
	SrcBaseVid string `json:"srcBaseVid,omitempty"`
	// Inline: the entry carries everything a receiver needs to apply it
	// without reading the writer's commit: a small file's bytes (Data,
	// exactly Size of them) and its mode, owner and mtime; a new folder's
	// mode, owner and mtime. Holes: the file has unallocated ranges (a
	// receiver stages it sparse, as a sync would).
	Inline  bool   `json:"inline,omitempty"`
	Mode    uint32 `json:"mode,omitempty"`
	UID     uint32 `json:"uid,omitempty"`
	GID     uint32 `json:"gid,omitempty"`
	MtimeNs int64  `json:"mtimeNs,string,omitempty"` // a string: past 2^53
	Holes   bool   `json:"holes,omitempty"`
	Data    []byte `json:"data,omitempty"`
}

// Inline log entries: a file at most LogInlineMax bytes long carries its
// bytes, up to LogInlineCommitMax of them per commit (the rest go without,
// through the writer's commit as before).
const (
	LogInlineMax       = 64 << 10
	LogInlineCommitMax = 4 << 20
)

// SelfContained: a receiver applies the entry without the writer's commit,
// so it may be appended before the commit is recorded.
func (c LogChange) SelfContained() bool {
	switch c.Op {
	case "del", "rmdir":
		return true
	case "put", "mkdir":
		return c.Inline
	}
	return false
}

// plain is the entry as an append after the commit sends it: no inline
// data (the rows the early append wrote keep theirs).
func (c LogChange) plain() LogChange {
	c.Inline, c.Mode, c.UID, c.GID, c.MtimeNs, c.Holes, c.Data = false, 0, 0, 0, 0, false, nil
	return c
}

// DriveLogReq is one commit's append to the drive change log.
type DriveLogReq struct {
	Commit  CommitRef   `json:"commit"`
	Entries []LogChange `json:"entries"`
	// Generation is the mount generation that made the commit (a replica's
	// epoch). The control plane fences an append from a generation that is no
	// longer the writer (409 mount_fenced, never retried).
	Generation int `json:"generation,omitempty"`
}

// DriveLogCP appends to a drive volume's change log. A CPClient that lacks
// it never appends.
type DriveLogCP interface {
	AppendDriveLog(ctx context.Context, mountID string, r DriveLogReq) error
}

// ChunkWriter stores a format 2 commit's changed blocks: each as a recipe
// of file-aligned, content-defined chunks in packs, deduplicated through the
// control plane's chunk catalog (volimg.WriteChunked).
type ChunkWriter interface {
	WriteChunked(ctx context.Context, r ChunkedReq) (ChunkedResult, error)
}

// ChunkedReq is one commit's format 2 write.
type ChunkedReq struct {
	Org, VolumeID, CommitID string
	// Image is the new image, frozen.
	Image ImageView
	// Dirty reports a 4 KiB unit the commit changed; a changed block's other
	// units are its base block's.
	Dirty func(unit int64) bool
	// Blocks are the changed blocks to store (none all zero) and their shas;
	// Base the base image's sha of each (zero: a hole).
	Blocks map[int64]Sha
	Base   map[int64]Sha
	// Files are the commit's changed regular files (IndexResult.Files).
	Files []FileExtents
	// Known looks up a chunk an earlier try of this commit stored.
	Known func(Sha) (ChunkRef, bool)
	// DenseRecipes (Policy.DenseRecipes): the write may produce recipes above
	// 4096 spans. False: it plans within that bound.
	DenseRecipes bool
	// ClaimBase: the write runs after the commit was acknowledged (a behind
	// job), so the base commit no longer holds the packs the new recipes
	// inherit from it. The writer claims each pack of a base recipe it
	// inherits from before it uses it, as it claims any pack it reuses, and
	// stores the chunks again when one is gone.
	ClaimBase bool
	// OnStored is handed each pack's chunks once the pack is stored, from
	// the upload that stored it (concurrently): what the next try passes as
	// Known. A memory refusal fails this attempt before publication; records
	// already buffered remain on disk for the next attempt.
	OnStored func([]ChunkRef) error
	// Prefetch are packs Known names that the write claims ahead, in
	// parallel, before it reuses their chunks: an earlier process stored
	// them, so this one's store has claimed none.
	Prefetch []Sha
	// Reported, when set, is handed the wait for the write's catalog
	// reports still in flight when it returns (volimg.ChunkedWrite.Reported):
	// the caller runs it before it is done, and it answers those reports'
	// catalog errors. Bounded once the write's context is done. Unset, the
	// write waits itself.
	Reported func(wait func() (catalogErrors int))
	// Seed: a write ahead of any commit (stagebehind.go). Its chunks are
	// stored and reported; its recipes are checked and handed back
	// (ChunkedResult.Seeded), never stored, so no block names a chunk of it.
	Seed bool
	// Prepared are recipes a seed handed back, by block sha: the writer
	// stores each after claiming its packs, and plans only the blocks it
	// could not store that way.
	Prepared map[Sha][]byte
}

// ChunkedResult describes a format 2 write.
type ChunkedResult struct {
	Recipes, RawBlocks, Packs                           int
	NewChunks, DedupChunks, WaitedChunks, CatalogErrors int
	NewBytes, UploadedBytes                             int64
	PlanMs, WaitMs                                      int64
	// PlanMs split: blocked handing batches off, draining them at the end;
	// catalog wall time per lane and the summed reports.
	PlanBlockedMs, PlanDrainMs          int64
	ClaimsMs, RegMs, PollsMs, ReportsMs int64
	// Wall time beside PlanMs and WaitMs: storing Prepared recipes before the
	// plan, resolving the last batch after it, waiting for the pack uploads
	// still running, and building, checking and storing the recipes.
	PreparedMs, TailFlushMs, PackDrainMs, RecipeMs int64
	// The store requests of the packs and of the planned blocks' recipes
	// (Prepared ones are not in it).
	PackPuts, RecipePuts PutTimes
	// Seeded (Seed): each checked recipe, encoded, by block.
	Seeded map[int64][]byte
	// Prepared: the blocks stored from ChunkedReq.Prepared.
	Prepared int
}

// PutTimes sums one kind of store request (volimg.PutTimes). Requests
// overlap, so the sums exceed wall time; SlotMs is a part of StoreMs.
type PutTimes struct{ Calls, GateMs, StoreMs, SlotMs int64 }

// timing is the phase and store request times for a log line.
func (r ChunkedResult) timing() string {
	put := func(p PutTimes) string {
		return fmt.Sprintf("n:%d,gate:%dms,store:%dms,slot:%dms", p.Calls, p.GateMs, p.StoreMs, p.SlotMs)
	}
	return fmt.Sprintf("prepared=%dms tailFlush=%dms packDrain=%dms recipeWrite=%dms packPuts=%s recipePuts=%s",
		r.PreparedMs, r.TailFlushMs, r.PackDrainMs, r.RecipeMs, put(r.PackPuts), put(r.RecipePuts))
}

// ChunkRef is where a format 2 write stored one chunk (volimg.ChunkRef).
type ChunkRef struct {
	Sha, Pack                 Sha
	Off                       uint64
	Stored, FrameRaw, At, Raw uint32
}

// IndexBuilder turns a frozen image plus its dirty ranges into the commit's
// file index (pt-volfs delta, then the index writer).
type IndexBuilder interface {
	Build(ctx context.Context, r IndexReq) (IndexResult, error)
}

// JournalReplayer replays the ext4 journal of a crash-consistent epoch into a
// scratch overlay (the image it reads is the scratch's own).
type JournalReplayer interface {
	Replay(ctx context.Context, into *Scratch, helper string) error
}

// JournalMarker is a JournalReplayer that replays from a mark (replaymark.go):
// from nil replays the whole log. The outcome is nil from a helper too old
// for marks (it replayed the whole log).
type JournalMarker interface {
	ReplayFrom(ctx context.Context, into *Scratch, helper string, from *volimg.JournalMark) (*volimg.ReplayOutcome, error)
}

// Errors with a code the control plane maps to an API error.
type CodedError struct {
	Code      string
	Msg       string
	Retryable bool
	Holders   []Holder
	// GuestCaps go with template_lacks_volume_support: what the guest's
	// agent said it can do.
	GuestCaps []string
}

func (e *CodedError) Error() string { return e.Code + ": " + e.Msg }

func coded(code, msg string) error { return &CodedError{Code: code, Msg: msg} }

var (
	ErrReadOnly       = coded("read_only_mount", "the mount is read-only")
	ErrNotFound       = errors.New("vold: mount not found")
	ErrGenerationGone = coded("generation_gone", "the unflushed generation to reopen is no longer on this host")
	ErrFenced         = coded("mount_fenced", "this generation of the mount is no longer its writer: the sandbox was started elsewhere")
	ErrVolumeDeleted  = &CodedError{Code: "volume_not_found", Msg: "the mount's volume was deleted; its writes can no longer be saved"}
	ErrClosed         = errors.New("vold: mount closed")
	ErrNoIndexer      = errors.New("vold: no index builder configured")
	ErrStoreDisabled  = errors.New("vold: object storage is not configured")
	// ErrReopening answers a request for a generation an Open is taking over.
	ErrReopening = &CodedError{Code: "unavailable", Msg: "the mount is being reopened; retry shortly", Retryable: true}
	// ErrRecovering answers every mount call while the daemon is still
	// bringing back the mounts an earlier daemon served (Server.SetRecovering):
	// a mount not back yet must not read as absent.
	ErrRecovering = &CodedError{Code: "unavailable", Msg: "the volume daemon is recovering its mounts; retry shortly", Retryable: true}
	// ErrHandingOff answers every mount call while the daemon hands its
	// mounts to the next one (Daemon.Handoff).
	ErrHandingOff = &CodedError{Code: "unavailable", Msg: "the volume daemon is handing off to a new one; retry shortly", Retryable: true}
)
