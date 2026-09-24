// Package vold is the host data plane for volumes: one lazy ublk block device
// per mount, served from a stack of per-epoch overlay files over a committed
// image made of 1 MiB content-addressed blocks (L1 on host NVMe, optionally
// the regional L2, then S3). Commits freeze the guest filesystem for a few
// milliseconds, switch the overlay epoch, and upload only the dirty blocks.
package vold

import (
	"context"
	"errors"
	"time"
)

// Wire constants shared with the control plane, the gateway and the guest.
const (
	BlockSize     = 1 << 20
	SegmentBlocks = 4096
	UnitSize      = 4096 // dirty-tracking granularity inside a block
	unitsPerBlock = BlockSize / UnitSize

	CommitFreezeHold = 10 * time.Second
	PauseFreezeHold  = 30 * time.Second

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

// Policy is the per-mount commit policy from the control plane.
type Policy struct {
	BackgroundMs  int64 `json:"backgroundMs"`
	MinIntervalMs int64 `json:"minIntervalMs"`
	L2            bool  `json:"l2"`
	FastAck       bool  `json:"fastAck"`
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
	Reopen   bool      `json:"reopen,omitempty"`
	Fallback *VolMount `json:"fallback,omitempty"`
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
}

// Control plane requests and responses (section 6 of the volumes contract).
type IntentReq struct {
	VolumeID     string `json:"volumeId"`
	MountID      string `json:"mountId,omitempty"`
	CommitID     string `json:"commitId"`
	BaseCommitID string `json:"baseCommitId"`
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
	ImageSha     string      `json:"imageSha"`
	IndexSha     string      `json:"indexSha"`
	SizeBytes    int64       `json:"sizeBytes"`
	LogicalBytes int64       `json:"logicalBytes"`
	FileCount    int64       `json:"fileCount"`
	Stats        CommitStats `json:"stats"`
}

type CommitResp struct {
	Outcome      string `json:"outcome"`
	HeadCommitID string `json:"headCommitId"`
	Seq          *int64 `json:"seq,omitempty"`
	MergeJobID   string `json:"mergeJobId,omitempty"`
}

type HeadResp struct {
	Head      CommitRef     `json:"head"`
	JobState  string        `json:"jobState,omitempty"`
	JobResult *CommitResult `json:"jobResult,omitempty"`
	JobError  string        `json:"jobError,omitempty"`
}

type MountReport struct {
	State string `json:"state"` // mounted | unflushed | unmounted | lost | failed
	// Code classifies a failure ("template_lacks_volume_support").
	Code string `json:"code,omitempty"`
	// GuestCaps are the guest agent's capabilities, sent with a refusal for
	// lack of support so the CP can mark the template.
	GuestCaps    []string `json:"guestCaps,omitempty"`
	DirtyBytes   int64    `json:"dirtyBytes"`
	LastCommitID string   `json:"lastCommitId,omitempty"`
	LastCommitAt string   `json:"lastCommitAt,omitempty"`
	Error        string   `json:"error,omitempty"`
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
	ReleaseIntent(ctx context.Context, intentID string) error
	SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error)
	AwaitHead(ctx context.Context, mountID, afterJob string, wait time.Duration) (HeadResp, error)
	ReportMount(ctx context.Context, mountID string, r MountReport) error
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
}

// IndexResult is the new index root. Root is the exact index.bin body; vold
// writes it to the commit directory and hashes it.
type IndexResult struct {
	Root []byte
	// RootStored says the builder already stored Root as the commit's
	// index.bin.
	RootStored   bool
	LogicalBytes int64
	FileCount    int64
	ChangedPaths int
	DeletedPaths int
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
	ErrClosed         = errors.New("vold: mount closed")
	ErrNoIndexer      = errors.New("vold: no index builder configured")
	ErrStoreDisabled  = errors.New("vold: object storage is not configured")
)
