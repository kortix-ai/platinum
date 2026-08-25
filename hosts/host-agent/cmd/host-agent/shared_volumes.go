package main

// Shared Volumes are deliberately a separate data plane from CAS.  The host
// mounts the configured S3 namespace with rclone, then exports *that one
// attachment's* directory through a dedicated virtiofsd device.  The guest
// sees only the virtio-fs tag; it never sees S3 credentials, a bucket name, or
// an endpoint.
//
// This does not re-enable the old generic /mnt/pt-share feature.  That feature
// has different lifecycle semantics and remains disabled in share.go.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	sharedVolumeMountTimeout    = 15 * time.Second
	sharedVolumeVFSCacheMaxSize = "10G"
	// Shared Volumes intentionally use whole-object last-writer-wins semantics.
	// rclone's writes cache otherwise retains a closed file for an hour by
	// default, which let a second sandbox commit a newer object while the first
	// continued to read its own stale bytes. Evict inactive write-cache entries
	// after one second and scan each second. rclone also defaults to retaining a
	// cached VFS handle for five seconds, so disable that closed-handle delay as
	// well. This does not invalidate a still-open file descriptor or create
	// strong consistency; it bounds the measured close-then-reopen visibility
	// path without enabling remote polling (S3 has no change-notify API).
	sharedVolumeVFSCacheMaxAge       = "1s"
	sharedVolumeVFSCachePollInterval = "1s"
	sharedVolumeVFSHandleCaching     = "0s"
	// rclone treats vfs-cache-max-size as an eviction target, not a hard
	// allocation ceiling. Each attachment therefore gets an ext4 loopback cache
	// filesystem of exactly this size under DATA_ROOT; writes cannot consume past
	// its boundary even when VFS eviction is delayed or unavailable.
	sharedVolumeCacheQuotaBytes   int64 = 10 << 30
	sharedVolumeCacheMinFreeBytes int64 = 20 << 30
	// rclone's VFS write-back cache is deliberately enabled. A successful guest
	// write is therefore not proof that the object reached S3. Teardown polls
	// this attachment's rclone RC vfs/stats endpoint until its VFS upload queue
	// is empty before it is allowed to terminate rclone.
	sharedVolumeFlushTimeout   = 30 * time.Second
	sharedVolumeRCPollInterval = 200 * time.Millisecond
	// A successful guest umount fences new opens, but Linux can detach a FUSE
	// mount while an existing guest file descriptor is still writable. Keep the
	// virtio-fs device alive until the guest reports no fd for the detached mount
	// ID, otherwise remove-device turns the writer's final bytes into EIO.
	sharedVolumeOpenFileDrainTimeout = 30 * time.Second
	// Supersession comes from restore admission. Bound the host work even if a
	// malformed command carries an unreasonably large list; each valid record
	// still uses its normal bounded rclone drain in parallel.
	maxSupersededSharedVolumeAttachments = 64
)

type sharedVolumeConfig struct {
	Endpoint  string
	Region    string
	Bucket    string
	Prefix    string
	AccessKey string
	SecretKey string
}

type sharedVolumeMount struct {
	AttachmentID  string
	VolumeID      string
	OrgID         string
	SandboxID     string
	MountPath     string
	Subpath       string
	Mode          string
	Tag           string
	Source        string
	HostMount     string
	ConfigPath    string
	FuseCmd       *exec.Cmd
	VirtiofsCmd   *exec.Cmd
	FusePID       int
	FuseStart     uint64
	VirtiofsPID   int
	VirtiofsStart uint64
	SocketPath    string
	RCAddr        string
	Epoch         uint64

	// cleanupMu serializes explicit detach, VM teardown, recovery, and graceful
	// agent shutdown for this attachment.  Holding vmsMu while waiting for a
	// guest, FUSE, or process is a deadlock: those paths need the VM registry to
	// prove their epoch.  The per-mount lock leaves that registry available.
	cleanupMu sync.Mutex

	// Shared virtiofsd has the same single-connection early-exit behaviour as
	// the generic share daemon.  The supervisor is its sole Wait owner; teardown
	// signals it through this channel and waits for the supervisor to reap the
	// child, avoiding both a zombie and a double-Wait race.
	virtiofsStop     chan struct{}
	virtiofsDone     chan struct{}
	virtiofsStopOnce sync.Once
	virtiofsProcMu   sync.Mutex
	// virtiofsDisconnecting fences the expected vhost-user disconnect caused by
	// remove-device.  That disconnect is not a transport failure: the guest has
	// already been unmounted and teardown is deliberately taking the device
	// away.  Without this edge the supervisor races removal, respawns a fresh
	// daemon, and may schedule a guest remount while detach is still draining.
	// Protected by virtiofsProcMu.
	virtiofsDisconnecting bool

	// Every adopted rclone process gets a fresh generation and done channel.
	// Exactly one goroutine owns Wait for that generation; replacement recovery
	// must never inherit the previous child's already-closed completion signal.
	fuseProcMu     sync.Mutex
	fuseDone       chan struct{}
	fuseGeneration uint64

	// publish is closed while vmsMu is held, at the same time as this mount is
	// placed in both live.sharedVolumes and sharedVolumeActive. The supervisor
	// starts before add-fs, but waits for this edge before acting on an early
	// child exit. That makes ownership publication and Wait ownership one atomic
	// lifecycle rather than a window where teardown can race an unowned child.
	published          chan struct{}
	publishOnce        sync.Once
	guestDetached      bool // protected by cleanupMu
	guestMountID       string
	guestDeviceID      string
	draining           bool // protected by cleanupMu
	drained            bool // protected by cleanupMu; no process signal/Wait after true
	degradeOnce        sync.Once
	cleanupRequired    bool
	cleanupPhase       string
	deviceMayExist     bool
	guestMountMayExist bool
}

// sharedVolumeFuseProcess is an immutable snapshot of one adopted rclone
// generation. cmd and done are process-specific even if the kernel later reuses
// the same PID. Stop and Wait use the complete tuple so an old waiter can never
// clear (or make teardown skip) a replacement process.
type sharedVolumeFuseProcess struct {
	generation uint64
	cmd        *exec.Cmd
	pid        int
	start      uint64
	done       chan struct{}
	rcAddr     string
}

type sharedVolumeVirtiofsProcess struct {
	cmd   *exec.Cmd
	pid   int
	start uint64
}

// sharedVolumeAttachmentMeta is deliberately credential-free. It survives an
// agent restart so the host can recreate its FUSE/virtio-fs plumbing using the
// host's own PT_VOLUME_S3_* settings, never a serialized secret.
type sharedVolumeAttachmentMeta struct {
	AttachmentID       string `json:"attachment_id"`
	VolumeID           string `json:"volume_id"`
	OrgID              string `json:"organization_id"`
	SandboxID          string `json:"sandbox_id"`
	MountPath          string `json:"mount_path"`
	Subpath            string `json:"subpath"`
	Mode               string `json:"mode"`
	FusePID            int    `json:"fuse_pid,omitempty"`
	FuseStart          uint64 `json:"fuse_start_ticks,omitempty"`
	VirtiofsPID        int    `json:"virtiofs_pid,omitempty"`
	VirtiofsStart      uint64 `json:"virtiofs_start_ticks,omitempty"`
	RCAddr             string `json:"rclone_rc_addr,omitempty"`
	CleanupPhase       string `json:"cleanup_phase,omitempty"`
	CleanupRequired    bool   `json:"cleanup_required,omitempty"`
	DeviceMayExist     bool   `json:"device_may_exist,omitempty"`
	GuestMountMayExist bool   `json:"guest_mount_may_exist,omitempty"`
	GuestDetached      bool   `json:"guest_detached,omitempty"`
	GuestMountID       string `json:"guest_mount_id,omitempty"`
	GuestDeviceID      string `json:"guest_device_id,omitempty"`
}

var sharedVolumeMu sync.Mutex
var sharedVolumePending = map[string]bool{}
var sharedVolumeShutdownMu sync.RWMutex
var sharedVolumeShuttingDown bool
var sharedVolumeWork sync.WaitGroup

// sharedVolumeTeardownMu makes the final attach publication indivisible with
// VM teardown. A writer waits for all in-flight attaches to either publish into
// v.sharedVolumes (then teardown drains it) or roll back before it deletes the
// VM registry entry.
var sharedVolumeTeardownMu sync.RWMutex

// snapshotMu blocks new hotplug while pause has quiesced the current set and is
// taking its CH memory snapshot. Otherwise an attach can land between quiesce
// and `ch-remote snapshot`, recreating the stale virtio-fs session we removed.
var sharedVolumeSnapshotMu sync.RWMutex
var sharedVolumeAttachmentLocks sync.Map // attachment ID -> *sync.Mutex
var sharedVolumeMetadataLocks sync.Map   // attachment ID -> *sync.Mutex

var sharedVolumeCacheQuotaMu sync.Mutex
var sharedVolumeCacheReservations = map[string]bool{}
var sharedVolumeCacheReservationsInitialized bool
var sharedVolumeAvailableBytes = func(path string) (int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, err
	}
	return int64(st.Bavail) * int64(st.Bsize), nil
}

// sharedVolumeOwner binds an attachment's live host plumbing to the exact
// sandbox boot epoch that installed the Cloud Hypervisor device. Attachment IDs
// outlive boot epochs, so an old failed drain must never make a new recovery
// silently skip its reattach.
type sharedVolumeOwner struct {
	mount     *sharedVolumeMount
	sandboxID string
	epoch     uint64
}

var sharedVolumeActive sync.Map // attachment ID -> sharedVolumeOwner

func publishSharedVolume(m *sharedVolumeMount) {
	if m == nil {
		return
	}
	sharedVolumeActive.Store(m.AttachmentID, sharedVolumeOwner{mount: m, sandboxID: m.SandboxID, epoch: m.Epoch})
}

func activeSharedVolume(attachmentID string) (sharedVolumeOwner, bool) {
	v, ok := sharedVolumeActive.Load(attachmentID)
	if !ok {
		return sharedVolumeOwner{}, false
	}
	owner, ok := v.(sharedVolumeOwner)
	return owner, ok && owner.mount != nil
}

func clearActiveSharedVolume(m *sharedVolumeMount) {
	if m == nil {
		return
	}
	owner, ok := activeSharedVolume(m.AttachmentID)
	if ok && owner.mount == m && owner.sandboxID == m.SandboxID && owner.epoch == m.Epoch {
		sharedVolumeActive.CompareAndDelete(m.AttachmentID, owner)
	}
}

func activeSharedVolumeOwns(owner sharedVolumeOwner, sandboxID string, epoch uint64) bool {
	return owner.mount != nil && owner.sandboxID == sandboxID && owner.epoch == epoch &&
		owner.mount.SandboxID == sandboxID && owner.mount.Epoch == epoch
}

func claimSharedVolumePending(attachmentID string) bool {
	sharedVolumeMu.Lock()
	defer sharedVolumeMu.Unlock()
	if sharedVolumePending[attachmentID] {
		return false
	}
	sharedVolumePending[attachmentID] = true
	return true
}

func releaseSharedVolumePending(attachmentID string) {
	sharedVolumeMu.Lock()
	delete(sharedVolumePending, attachmentID)
	sharedVolumeMu.Unlock()
}

func beginSharedVolumeWork() bool {
	sharedVolumeShutdownMu.RLock()
	defer sharedVolumeShutdownMu.RUnlock()
	if sharedVolumeShuttingDown {
		return false
	}
	sharedVolumeWork.Add(1)
	return true
}

func beginSharedVolumeShutdown() {
	sharedVolumeShutdownMu.Lock()
	sharedVolumeShuttingDown = true
	sharedVolumeShutdownMu.Unlock()
}

func sharedVolumeShutdownStarted() bool {
	sharedVolumeShutdownMu.RLock()
	defer sharedVolumeShutdownMu.RUnlock()
	return sharedVolumeShuttingDown
}

func sharedVolumeAttachmentLock(attachmentID string) *sync.Mutex {
	lock, _ := sharedVolumeAttachmentLocks.LoadOrStore(attachmentID, &sync.Mutex{})
	return lock.(*sync.Mutex)
}

func sharedVolumeMetadataLock(attachmentID string) *sync.Mutex {
	lock, _ := sharedVolumeMetadataLocks.LoadOrStore(attachmentID, &sync.Mutex{})
	return lock.(*sync.Mutex)
}

func sharedVolumeConfigFromEnv() (sharedVolumeConfig, error) {
	c := sharedVolumeConfig{
		Endpoint:  strings.TrimSpace(os.Getenv("PT_VOLUME_S3_ENDPOINT")),
		Region:    strings.TrimSpace(os.Getenv("PT_VOLUME_S3_REGION")),
		Bucket:    strings.TrimSpace(os.Getenv("PT_VOLUME_S3_BUCKET")),
		Prefix:    strings.Trim(strings.TrimSpace(os.Getenv("PT_VOLUME_S3_PREFIX")), "/"),
		AccessKey: strings.TrimSpace(os.Getenv("PT_VOLUME_S3_ACCESS_KEY")),
		SecretKey: strings.TrimSpace(os.Getenv("PT_VOLUME_S3_SECRET_KEY")),
	}
	if c.Endpoint == "" || c.Region == "" || c.Bucket == "" || c.Prefix == "" || c.AccessKey == "" || c.SecretKey == "" {
		return sharedVolumeConfig{}, fmt.Errorf("shared volumes require PT_VOLUME_S3_ENDPOINT, PT_VOLUME_S3_REGION, PT_VOLUME_S3_BUCKET, PT_VOLUME_S3_PREFIX, PT_VOLUME_S3_ACCESS_KEY, and PT_VOLUME_S3_SECRET_KEY on the host")
	}
	for _, value := range []string{c.Endpoint, c.Region, c.Bucket, c.AccessKey, c.SecretKey} {
		if strings.ContainsAny(value, "\r\n\x00") {
			return sharedVolumeConfig{}, fmt.Errorf("shared-volume S3 configuration is invalid")
		}
	}
	if err := validateSharedSubpath(c.Prefix); err != nil || c.Prefix == "." {
		return sharedVolumeConfig{}, fmt.Errorf("PT_VOLUME_S3_PREFIX is invalid")
	}
	// A shared-volume namespace must never be the CAS namespace. Both clients
	// use the same S3 credentials on many hosts, so a same-bucket ancestor or
	// descendant overlap would let ordinary guest filesystem operations create
	// keys that CAS treats as chunks/manifests (or vice versa). Empty is also
	// rejected above: there is no safe bucket-root shared-volume mode.
	casBucket := strings.TrimSpace(os.Getenv("PT_S3_BUCKET"))
	casPrefix := strings.Trim(strings.TrimSpace(os.Getenv("PT_S3_PREFIX")), "/")
	if casBucket != "" && casBucket == c.Bucket && sharedVolumePrefixesOverlap(c.Prefix, casPrefix) {
		return sharedVolumeConfig{}, fmt.Errorf("PT_VOLUME_S3_PREFIX %q overlaps CAS PT_S3_PREFIX %q in bucket %q", c.Prefix, casPrefix, c.Bucket)
	}
	return c, nil
}

func sharedVolumePrefixesOverlap(a, b string) bool {
	// Empty CAS prefix denotes bucket root, which overlaps every non-empty
	// volume prefix. Prefixes are normalized paths, so segment boundaries avoid
	// treating e.g. cas/foo and cas/foobar as the same namespace.
	return a == b || b == "" || strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

func validateSharedID(label, value string) error {
	if len(value) == 0 || len(value) > 128 {
		return fmt.Errorf("%s must be 1-128 ASCII letters, numbers, underscores, or hyphens", label)
	}
	for _, r := range value {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-') {
			return fmt.Errorf("%s must be 1-128 ASCII letters, numbers, underscores, or hyphens", label)
		}
	}
	return nil
}

// validateSharedSubpath rejects both filesystem and URL traversal.  Object
// keys are not filesystem paths, so accepting e.g. %2e%2e would create a
// second, surprising spelling that the API confinement layer cannot reason
// about consistently.
func validateSharedSubpath(p string) error {
	if p == "" {
		return nil
	}
	if !utf8.ValidString(p) || strings.ContainsRune(p, utf8.RuneError) {
		return fmt.Errorf("subpath must be valid Unicode")
	}
	if strings.HasPrefix(p, "/") || strings.HasSuffix(p, "/") || strings.Contains(p, "//") || strings.ContainsAny(p, "\\%\x00") {
		return fmt.Errorf("subpath must be a normalized relative path")
	}
	for _, segment := range strings.Split(p, "/") {
		if segment == "" || segment == "." || segment == ".." {
			return fmt.Errorf("subpath must not contain traversal")
		}
	}
	return nil
}

func validateSharedMountPath(p string) error {
	return validateGuestMountPath(p)
}

func sharedVolumeTag(attachmentID string) string {
	digest := sha256.Sum256([]byte(attachmentID))
	// Keep tags short; Cloud Hypervisor uses the tag as the guest-visible mount
	// source and some guest tools impose much smaller limits than our IDs do.
	return "ptsv-" + hex.EncodeToString(digest[:12])
}

func sharedVolumeSource(c sharedVolumeConfig, orgID, volumeID, subpath string) string {
	p := c.Prefix + "/orgs/" + orgID + "/volumes/" + volumeID + "/data"
	if subpath != "" {
		p += "/" + subpath
	}
	return p
}

func sharedVolumeAttachmentDir(attachmentID string) string {
	return filepath.Join(dataRoot, "shared-volumes", "attachments", attachmentID)
}

// sharedVolumeCacheDir deliberately lives under DATA_ROOT rather than rclone's
// default (~/.cache/rclone, usually the host root filesystem). It is mounted
// on a per-attachment loopback filesystem, so attachment requests cannot choose
// either the cache location or its hard storage ceiling.
func sharedVolumeCacheDir(hostMount string) string {
	return filepath.Join(filepath.Dir(hostMount), "cache")
}

func sharedVolumeCacheImage(hostMount string) string {
	return filepath.Join(filepath.Dir(hostMount), "cache.ext4")
}

// sharedVolumeCacheReservationRequired distinguishes a real quota allocation
// from durable attachment metadata.  A clean stopped sandbox retains metadata
// so start recovery can reattach it, but successful quiesce removes its cache
// image; reserving another 10 GiB for that metadata alone makes a host look
// full after an agent restart even though no cache can consume the space.
// Unknown filesystem state remains conservative and is counted.
func sharedVolumeCacheReservationRequired(attachmentDir string) bool {
	hostMount := filepath.Join(attachmentDir, "mount")
	image := sharedVolumeCacheImage(hostMount)
	if _, err := os.Lstat(image); err == nil {
		return true
	} else if !os.IsNotExist(err) {
		return true
	}
	cacheDir := sharedVolumeCacheDir(hostMount)
	// mountFstype reports an error for the ordinary not-mounted case; only an
	// actual cache mount proves a live quota allocation here.  Image/contents
	// checks below still fail closed for retained state.
	if fstype, _ := mountFstype(cacheDir); fstype != "" {
		return true
	}
	entries, err := os.ReadDir(cacheDir)
	if os.IsNotExist(err) {
		return false
	}
	if err != nil {
		return true
	}
	for _, entry := range entries {
		if entry.Name() != "lost+found" {
			return true
		}
	}
	return false
}

func initializeSharedVolumeCacheReservationsLocked() {
	if sharedVolumeCacheReservationsInitialized {
		return
	}
	sharedVolumeCacheReservationsInitialized = true
	entries, err := os.ReadDir(filepath.Join(dataRoot, "shared-volumes", "attachments"))
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() && validateSharedID("attachment_id", entry.Name()) == nil {
			if sharedVolumeCacheReservationRequired(filepath.Join(dataRoot, "shared-volumes", "attachments", entry.Name())) {
				sharedVolumeCacheReservations[entry.Name()] = true
			}
		}
	}
}

// reserveSharedVolumeCacheBudget denies an attachment before it creates any
// credentials/processes unless the host can reserve its full hard cache quota
// and still retain a global free-space floor. This is intentionally stricter
// than observing current rclone use: every existing attachment can grow to its
// full loopback quota concurrently.
func reserveSharedVolumeCacheBudget(attachmentID string) error {
	sharedVolumeCacheQuotaMu.Lock()
	defer sharedVolumeCacheQuotaMu.Unlock()
	initializeSharedVolumeCacheReservationsLocked()
	if sharedVolumeCacheReservations[attachmentID] {
		return nil
	}
	available, err := sharedVolumeAvailableBytes(dataRoot)
	if err != nil {
		return fmt.Errorf("stat shared-volume cache filesystem: %w", err)
	}
	need := sharedVolumeCacheMinFreeBytes + sharedVolumeCacheQuotaBytes*int64(len(sharedVolumeCacheReservations)+1)
	if available < need {
		return fmt.Errorf("shared-volume cache admission denied: available=%d reserved_attachments=%d need_at_least=%d (quota=%d min_free=%d)", available, len(sharedVolumeCacheReservations), need, sharedVolumeCacheQuotaBytes, sharedVolumeCacheMinFreeBytes)
	}
	sharedVolumeCacheReservations[attachmentID] = true
	return nil
}

func releaseSharedVolumeCacheBudget(attachmentID string) {
	if attachmentID == "" {
		return
	}
	sharedVolumeCacheQuotaMu.Lock()
	delete(sharedVolumeCacheReservations, attachmentID)
	sharedVolumeCacheQuotaMu.Unlock()
}

// prepareSharedVolumeCacheQuota mounts an attachment-local ext4 loopback image
// at the rclone cache directory. The image is sparse but its filesystem size is
// a real, enforceable cache ceiling. A host without loop/mount support fails
// new attachment admission rather than pretending rclone's soft max is a
// quota. Recovery is allowed to reuse a pre-quota cache only to drain it: that
// cache may contain the only durable copy of a prior acknowledged write and is
// never exposed to a newly attached guest.
func prepareSharedVolumeCacheQuota(hostMount string, allowLegacyCache bool) error {
	cacheDir := sharedVolumeCacheDir(hostMount)
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return fmt.Errorf("create shared-volume cache directory: %w", err)
	}
	image := sharedVolumeCacheImage(hostMount)
	if fstype, err := mountFstype(cacheDir); err == nil && fstype != "" {
		info, imageErr := os.Lstat(image)
		if imageErr != nil || !info.Mode().IsRegular() || info.Size() != sharedVolumeCacheQuotaBytes {
			return fmt.Errorf("shared-volume cache mount %s is not its expected quota image", cacheDir)
		}
		return nil
	}
	if info, err := os.Lstat(image); err == nil {
		if !info.Mode().IsRegular() || info.Size() != sharedVolumeCacheQuotaBytes {
			return fmt.Errorf("shared-volume cache image %s is not the expected %d-byte regular file", image, sharedVolumeCacheQuotaBytes)
		}
	} else if os.IsNotExist(err) {
		entries, readErr := os.ReadDir(cacheDir)
		if readErr != nil {
			return fmt.Errorf("inspect shared-volume cache directory: %w", readErr)
		}
		for _, entry := range entries {
			if entry.Name() == "lost+found" {
				continue
			}
			if allowLegacyCache {
				// Do not mount an empty new image over retained write-back data.
				// This rclone has no guest/backend and exists only for RC draining.
				return nil
			}
			return fmt.Errorf("shared-volume cache has retained pre-quota data; refusing a new guest attach over an unbounded cache")
		}
		file, err := os.OpenFile(image, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return fmt.Errorf("create shared-volume cache image: %w", err)
		}
		if err := file.Truncate(sharedVolumeCacheQuotaBytes); err != nil {
			file.Close()
			return fmt.Errorf("size shared-volume cache image: %w", err)
		}
		if err := file.Close(); err != nil {
			return fmt.Errorf("close shared-volume cache image: %w", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		out, formatErr := exec.CommandContext(ctx, "mkfs.ext4", "-F", "-q", image).CombinedOutput()
		cancel()
		if formatErr != nil {
			return fmt.Errorf("format shared-volume cache image: %w: %s", formatErr, strings.TrimSpace(string(out)))
		}
	} else {
		return fmt.Errorf("inspect shared-volume cache image: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	out, mountErr := exec.CommandContext(ctx, "mount", "-o", "loop,nosuid,nodev,noexec", image, cacheDir).CombinedOutput()
	timedOut := ctx.Err() == context.DeadlineExceeded
	cancel()
	if timedOut {
		return fmt.Errorf("mount shared-volume cache quota timed out")
	}
	if mountErr != nil {
		return fmt.Errorf("mount shared-volume cache quota: %w: %s", mountErr, strings.TrimSpace(string(out)))
	}
	if fstype, err := mountFstype(cacheDir); err != nil || fstype == "" {
		return fmt.Errorf("shared-volume cache quota mount did not become visible")
	}
	return nil
}

func teardownSharedVolumeCacheQuota(hostMount string) error {
	cacheDir := sharedVolumeCacheDir(hostMount)
	_, _, mounted, err := sharedVolumeMountState(cacheDir)
	if err != nil {
		return fmt.Errorf("inspect shared-volume cache mount before cleanup: %w", err)
	}
	if mounted {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		out, unmountErr := exec.CommandContext(ctx, "umount", cacheDir).CombinedOutput()
		timedOut := ctx.Err() == context.DeadlineExceeded
		cancel()
		if timedOut {
			return fmt.Errorf("unmount shared-volume cache quota timed out")
		}
		if unmountErr != nil {
			return fmt.Errorf("unmount shared-volume cache quota: %w: %s", unmountErr, strings.TrimSpace(string(out)))
		}
	}
	if err := requireSharedVolumeMountAbsent(cacheDir, "removing shared-volume cache"); err != nil {
		return err
	}
	if err := os.RemoveAll(cacheDir); err != nil {
		return fmt.Errorf("remove shared-volume cache directory: %w", err)
	}
	if err := os.Remove(sharedVolumeCacheImage(hostMount)); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove shared-volume cache image: %w", err)
	}
	return nil
}

func sharedVolumeMetaPath(attachmentID string) string {
	return filepath.Join(sharedVolumeAttachmentDir(attachmentID), "attachment.json")
}

func writeSharedVolumeMeta(m *sharedVolumeMount) error {
	if m == nil || m.AttachmentID == "" {
		return fmt.Errorf("shared-volume metadata has no attachment identity")
	}
	// Lifecycle fields are written only while the mount is unpublished or while
	// its caller owns cleanupMu. The async virtiofs supervisor uses the narrower
	// process-only writer below instead of reading those fields concurrently.
	// cleanupMu protects a single in-memory mount, but a reboot recovery record
	// and a live supervisor can briefly represent the same attachment with
	// different structs. Serialize the temp-file+rename transaction by ID so a
	// cleanup_required/phase update cannot be clobbered by a stale PID update.
	lock := sharedVolumeMetadataLock(m.AttachmentID)
	lock.Lock()
	defer lock.Unlock()
	// Metadata serialization is the outer lock. Snapshotting the rclone tuple
	// here prevents a completed waiter's PID clear from racing this read, while
	// ensuring an adopter's later metadata write is ordered after this one.
	fuse := snapshotSharedVolumeFuseProcess(m)
	virtiofs := snapshotSharedVolumeVirtiofsProcess(m)
	meta := sharedVolumeAttachmentMeta{
		AttachmentID: m.AttachmentID, VolumeID: m.VolumeID, OrgID: m.OrgID,
		SandboxID: m.SandboxID, MountPath: m.MountPath, Subpath: m.Subpath, Mode: m.Mode,
		FusePID: fuse.pid, FuseStart: fuse.start, VirtiofsPID: virtiofs.pid, VirtiofsStart: virtiofs.start,
		RCAddr: fuse.rcAddr, CleanupPhase: m.cleanupPhase,
		CleanupRequired: m.cleanupRequired, DeviceMayExist: m.deviceMayExist, GuestMountMayExist: m.guestMountMayExist,
		GuestDetached: m.guestDetached, GuestMountID: m.guestMountID, GuestDeviceID: m.guestDeviceID,
	}
	return persistSharedVolumeMetaLocked(meta)
}

// writeSharedVolumeVirtiofsProcessMeta is used by the async supervisor. It
// updates only its process identity in the last serialized lifecycle record,
// so it never races cleanupMu-owned attachment state or resurrects an older
// cleanup phase while detach is in progress.
func writeSharedVolumeVirtiofsProcessMeta(m *sharedVolumeMount) error {
	if m == nil || m.AttachmentID == "" {
		return fmt.Errorf("shared-volume metadata has no attachment identity")
	}
	lock := sharedVolumeMetadataLock(m.AttachmentID)
	lock.Lock()
	defer lock.Unlock()
	meta, err := readSharedVolumeMeta(sharedVolumeMetaPath(m.AttachmentID))
	if err != nil {
		return err
	}
	virtiofs := snapshotSharedVolumeVirtiofsProcess(m)
	meta.VirtiofsPID, meta.VirtiofsStart = virtiofs.pid, virtiofs.start
	return persistSharedVolumeMetaLocked(meta)
}

// persistSharedVolumeMetaLocked commits one fully assembled attachment record.
// The caller must hold sharedVolumeMetadataLock(meta.AttachmentID).
func persistSharedVolumeMetaLocked(meta sharedVolumeAttachmentMeta) error {
	b, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	p := sharedVolumeMetaPath(meta.AttachmentID)
	tmp := p + ".new"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(b); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(p))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func readSharedVolumeMeta(path string) (sharedVolumeAttachmentMeta, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return sharedVolumeAttachmentMeta{}, err
	}
	var m sharedVolumeAttachmentMeta
	if err := json.Unmarshal(b, &m); err != nil {
		return sharedVolumeAttachmentMeta{}, fmt.Errorf("parse attachment metadata: %w", err)
	}
	for label, value := range map[string]string{"attachment_id": m.AttachmentID, "volume_id": m.VolumeID, "organization_id": m.OrgID, "sandbox_id": m.SandboxID} {
		if err := validateSharedID(label, value); err != nil {
			return sharedVolumeAttachmentMeta{}, err
		}
	}
	if err := validateSharedMountPath(m.MountPath); err != nil {
		return sharedVolumeAttachmentMeta{}, err
	}
	if err := validateSharedSubpath(m.Subpath); err != nil {
		return sharedVolumeAttachmentMeta{}, err
	}
	if m.Mode != "rw" && m.Mode != "ro" {
		return sharedVolumeAttachmentMeta{}, fmt.Errorf("invalid attachment mode")
	}
	if m.GuestMountID != "" && !validSharedVolumeGuestMountID(m.GuestMountID) {
		return sharedVolumeAttachmentMeta{}, fmt.Errorf("invalid guest mount identity")
	}
	if m.GuestDeviceID != "" && !validSharedVolumeGuestDeviceID(m.GuestDeviceID) {
		return sharedVolumeAttachmentMeta{}, fmt.Errorf("invalid guest shared-volume device identity")
	}
	for _, p := range []struct {
		name  string
		pid   int
		start uint64
	}{
		{"fuse", m.FusePID, m.FuseStart},
		{"virtiofs", m.VirtiofsPID, m.VirtiofsStart},
	} {
		if p.pid < 0 || (p.pid == 0) != (p.start == 0) {
			return sharedVolumeAttachmentMeta{}, fmt.Errorf("invalid %s process identity", p.name)
		}
	}
	return m, nil
}

// rejectSharedVolumePayloadCredentials makes the host command contract
// explicit: the CP is never allowed to proxy tenant/object-store credentials
// into this handler.  Only host configuration is used to construct rclone's
// root-only temporary config file.
func rejectSharedVolumePayloadCredentials(payload []byte) error {
	var v any
	if err := json.Unmarshal(payload, &v); err != nil {
		return fmt.Errorf("invalid shared-volume command payload")
	}
	var walk func(any) bool
	walk = func(x any) bool {
		switch x := x.(type) {
		case map[string]any:
			for k, child := range x {
				key := strings.ToLower(strings.ReplaceAll(strings.ReplaceAll(k, "_", ""), "-", ""))
				if strings.Contains(key, "secret") || strings.Contains(key, "credential") || strings.Contains(key, "password") || strings.Contains(key, "accesskey") || key == "token" {
					return true
				}
				if walk(child) {
					return true
				}
			}
		case []any:
			for _, child := range x {
				if walk(child) {
					return true
				}
			}
		}
		return false
	}
	if walk(v) {
		return fmt.Errorf("shared-volume credentials are host configuration only")
	}
	return nil
}

func writeSharedVolumeRcloneConfig(path string, c sharedVolumeConfig) error {
	// rclone keeps credentials in a root-only file rather than command-line
	// arguments. Never log this file or command environment.
	body := "[platinum-volume]\n" +
		"type = s3\nprovider = Other\n" +
		"access_key_id = " + c.AccessKey + "\n" +
		"secret_access_key = " + c.SecretKey + "\n" +
		"endpoint = " + c.Endpoint + "\n" +
		"region = " + c.Region + "\n" +
		"force_path_style = true\n"
	return os.WriteFile(path, []byte(body), 0o600)
}

// sharedVolumeProcessEnv gives storage children a deliberately tiny ambient
// environment. The host agent commonly carries control-plane, CAS, vsock, and
// provider credentials in its systemd EnvironmentFiles; filtering only the
// Shared Volume keys would needlessly hand all of those secrets to rclone and
// virtiofsd. rclone receives its one required credential through the root-only
// config file above. The remaining variables cover executable lookup, locale,
// time zone, temporary files, and custom TLS trust stores only.
func sharedVolumeProcessEnv() []string {
	allowed := map[string]bool{
		"PATH": true, "LANG": true, "LC_ALL": true, "LC_CTYPE": true,
		"TZ": true, "TMPDIR": true, "SSL_CERT_FILE": true, "SSL_CERT_DIR": true,
	}
	env := make([]string, 0, len(allowed))
	for _, entry := range os.Environ() {
		key, _, ok := strings.Cut(entry, "=")
		if ok && allowed[key] {
			env = append(env, entry)
		}
	}
	return env
}

func sharedVolumeFuseArgs(c sharedVolumeConfig, source, hostMount, configPath, cacheDir, rcAddr string, readOnly bool) []string {
	args := []string{"--config", configPath, "mount", "platinum-volume:" + c.Bucket + "/" + source, hostMount,
		"--cache-dir", cacheDir,
		"--vfs-cache-mode", "writes", "--vfs-cache-max-size", sharedVolumeVFSCacheMaxSize,
		"--vfs-cache-max-age", sharedVolumeVFSCacheMaxAge, "--vfs-cache-poll-interval", sharedVolumeVFSCachePollInterval,
		"--vfs-handle-caching", sharedVolumeVFSHandleCaching,
		// Keep remote polling disabled. S3 lacks a cheap trustworthy change feed;
		// bounded local VFS eviction above, not background bucket polling, is our
		// visibility mechanism.
		"--vfs-write-back", "1s", "--dir-cache-time", "1s", "--poll-interval", "0", "--umask", "077",
		// rclone protects mount/listmounts and the VFS durability endpoints even
		// on loopback. There is no guest route to host 127.0.0.1 and sandbox hosts
		// are not a multi-user surface, so a random per-attachment loopback port is
		// the narrower boundary than putting an RC password in argv or persisting
		// another credential beside attachment recovery metadata.
		"--rc", "--rc-addr", rcAddr, "--rc-no-auth"}
	if readOnly {
		args = append(args, "--read-only")
	}
	return args
}

// reserveSharedVolumeRCAddr gives each rclone process its own loopback-only RC
// endpoint. rclone 1.60's RC server accepts TCP listeners (not Unix sockets),
// so a socket reservation is released immediately before rclone starts. The
// subsequent vfs/stats probe is mandatory; a bind race is an attach failure,
// never an assumed healthy durability endpoint.
func reserveSharedVolumeRCAddr() (string, func(), error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", nil, fmt.Errorf("reserve rclone RC loopback endpoint: %w", err)
	}
	return listener.Addr().String(), func() { _ = listener.Close() }, nil
}

func startSharedVolumeFuse(m *sharedVolumeMount, c sharedVolumeConfig, source, hostMount, configPath string, readOnly, allowLegacyCache bool) error {
	if m == nil {
		return fmt.Errorf("shared-volume FUSE start has no attachment owner")
	}
	// Never mount over an inherited or unknown filesystem.  A second rclone
	// writer can make an otherwise clean cache look durable while serving a
	// different prefix, so new/recovery attach must have a kernel-confirmed
	// empty target before it starts a child.
	if err := requireSharedVolumeMountAbsent(hostMount, "starting rclone"); err != nil {
		return err
	}
	backend := strings.TrimSpace(os.Getenv("PT_VOLUME_FUSE_BINARY"))
	if backend == "" {
		backend = "rclone"
	}
	if filepath.Base(backend) != "rclone" {
		return fmt.Errorf("shared-volume FUSE backend %q is unsupported; install rclone or set PT_VOLUME_FUSE_BINARY=rclone", filepath.Base(backend))
	}
	binary, err := exec.LookPath(backend)
	if err != nil {
		return fmt.Errorf("shared-volume FUSE backend unavailable: rclone is not installed on this host")
	}
	if err := os.MkdirAll(hostMount, 0o700); err != nil {
		return fmt.Errorf("create shared-volume mount directory: %w", err)
	}
	cacheDir := sharedVolumeCacheDir(hostMount)
	if err := prepareSharedVolumeCacheQuota(hostMount, allowLegacyCache); err != nil {
		return err
	}
	rcAddr, releaseRCAddr, err := reserveSharedVolumeRCAddr()
	if err != nil {
		return err
	}
	args := sharedVolumeFuseArgs(c, source, hostMount, configPath, cacheDir, rcAddr, readOnly)
	cmd := exec.Command(binary, args...)
	cmd.Env = sharedVolumeProcessEnv()
	cmd.Stdout = openLogShared(filepath.Dir(hostMount), "rclone.log")
	cmd.Stderr = cmd.Stdout
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	// rclone must bind this exact endpoint; the mandatory RC probe below turns
	// a local bind race into a failed attach instead of trusting an unknown port.
	releaseRCAddr()
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start shared-volume FUSE backend: %w", err)
	}
	// Adopt the child and install its one-and-only Wait owner before probing
	// mount readiness. A failed readiness probe may leave a SIGKILL-resistant
	// child alive; retaining it on m lets rollback preserve cleanup debt instead
	// of deleting its config/cache as though no process had ever been spawned.
	process := adoptSharedVolumeFuseProcess(m, cmd, rcAddr)
	deadline := time.Now().Add(sharedVolumeMountTimeout)
	wantSource := "platinum-volume:" + c.Bucket + "/" + source

waitForMount:
	for time.Now().Before(deadline) {
		mounted, mountErr := sharedVolumeFUSEMountMatches(hostMount, wantSource)
		if mountErr != nil {
			if err := stopSharedVolumeFuse(m); err != nil {
				return fmt.Errorf("inspect newly started shared-volume FUSE mount: %v; child retained for cleanup retry: %w", mountErr, err)
			}
			return fmt.Errorf("inspect newly started shared-volume FUSE mount: %w", mountErr)
		}
		if mounted {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_, rcErr := sharedVolumeRCStats(ctx, rcAddr)
			cancel()
			if rcErr == nil {
				return nil
			}
		}
		select {
		case <-process.done:
			break waitForMount
		default:
			time.Sleep(50 * time.Millisecond)
		}
	}
	if err := stopSharedVolumeFuse(m); err != nil {
		return fmt.Errorf("shared-volume FUSE mount and RC endpoint did not become ready within %s; child retained for cleanup retry: %w", sharedVolumeMountTimeout, err)
	}
	return fmt.Errorf("shared-volume FUSE mount and RC endpoint did not become ready within %s", sharedVolumeMountTimeout)
}

func startSharedVolumeVirtiofsd(sandboxID string, cpu, ramMb int, hostMount, socketPath, logDir string) (*exec.Cmd, error) {
	cmd := launchSharedVolumeVirtiofsd(sandboxID, cpu, ramMb, socketPath, hostMount)
	if err := setSharedVolumeVirtiofsdCacheNever(cmd); err != nil {
		return nil, err
	}
	cmd.Env = sharedVolumeProcessEnv()
	lg := openLogShared(logDir, filepath.Base(socketPath)+".log")
	cmd.Stdout, cmd.Stderr = lg, lg
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("shared-volume virtiofsd start: %w", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(socketPath); err == nil {
			_ = os.Chmod(socketPath, 0o660)
			return cmd, nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	killVirtiofsd(cmd)
	return nil, fmt.Errorf("shared-volume virtiofsd socket never appeared")
}

// The backing rclone FUSE already owns caching and write-back.  A second
// virtiofsd page cache can retain stale object bytes across a concurrent
// writer, while providing no durability benefit.  Keep this policy local to
// Shared Volumes: the legacy generic share retains its measured --cache=auto
// behavior and is deliberately not changed here.
func setSharedVolumeVirtiofsdCacheNever(cmd *exec.Cmd) error {
	if cmd == nil {
		return fmt.Errorf("shared-volume virtiofsd command is nil")
	}
	for i := 0; i+1 < len(cmd.Args); i++ {
		if cmd.Args[i] != "--cache" {
			continue
		}
		if cmd.Args[i+1] != "auto" {
			return fmt.Errorf("shared-volume virtiofsd has unexpected cache policy %q", cmd.Args[i+1])
		}
		cmd.Args[i+1] = "never"
		return nil
	}
	return fmt.Errorf("shared-volume virtiofsd command has no cache policy")
}

var sharedVolumeVirtiofsIdentityForPublication = sharedVolumeCmdIdentity

// verifiedSharedVolumeVirtiofsIdentity returns only an identity that recovery
// can later match safely.  This daemon has not been handed to a supervisor yet,
// so a failed /proc lookup must be reaped here by the one unsupervised Wait
// owner rather than published as pid=0 and leaked across an agent restart.
func verifiedSharedVolumeVirtiofsIdentity(cmd *exec.Cmd) (int, uint64, error) {
	pid, start := sharedVolumeVirtiofsIdentityForPublication(cmd)
	if pid > 0 && start != 0 {
		return pid, start, nil
	}
	if err := stopUnsupervisedSharedVirtiofsd(cmd); err != nil {
		return 0, 0, fmt.Errorf("shared-volume virtiofsd process identity is unavailable and child cleanup failed: %w", err)
	}
	return 0, 0, fmt.Errorf("shared-volume virtiofsd process identity is unavailable; child was reaped before publication")
}

// sharedVolumeFSDeviceID is supplied explicitly to Cloud Hypervisor on add-fs
// and then used for remove-device. Without it CH auto-generates _fsN names;
// removing the guest-visible tag would leave stale hotplug devices behind.
func sharedVolumeFSDeviceID(m *sharedVolumeMount) string { return m.Tag }

func sharedVolumeAddFSArg(m *sharedVolumeMount) string {
	return fmt.Sprintf("id=%s,tag=%s,socket=%s,num_queues=1,queue_size=1024", sharedVolumeFSDeviceID(m), m.Tag, m.SocketPath)
}

// sharedVolumeProcStartTicks is deliberately paired with a PID whenever an
// attachment is persisted.  KillMode=process leaves direct rclone children
// alive across a host-agent roll, so recovery must be able to stop the exact
// old process without ever signalling an unrelated PID which happened to be
// recycled in the meantime.
func sharedVolumeProcStartTicks(pid int) (uint64, error) {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return 0, err
	}
	// comm is parenthesized and may itself contain spaces.  Field 22 (starttime)
	// is therefore item 19 after the final ')': state is field 3 at index 0.
	i := strings.LastIndexByte(string(b), ')')
	if i < 0 {
		return 0, fmt.Errorf("parse /proc/%d/stat", pid)
	}
	fields := strings.Fields(string(b[i+1:]))
	if len(fields) <= 19 {
		return 0, fmt.Errorf("parse /proc/%d/stat starttime", pid)
	}
	var ticks uint64
	if _, err := fmt.Sscan(fields[19], &ticks); err != nil {
		return 0, fmt.Errorf("parse /proc/%d/stat starttime: %w", pid, err)
	}
	return ticks, nil
}

func sharedVolumeCmdIdentity(cmd *exec.Cmd) (int, uint64) {
	if cmd == nil || cmd.Process == nil {
		return 0, 0
	}
	pid := cmd.Process.Pid
	ticks, err := sharedVolumeProcStartTicks(pid)
	if err != nil {
		// Persisted identities must always be PID-reuse safe.  The live Cmd
		// remains controllable in this process; recovery simply will not signal
		// an inherited process unless it has both pieces of identity.
		return 0, 0
	}
	return pid, ticks
}

func sharedVolumeRecordedProcessAlive(pid int, wantStart uint64) bool {
	if pid <= 0 || wantStart == 0 {
		return false
	}
	got, err := sharedVolumeProcStartTicks(pid)
	return err == nil && got == wantStart
}

// signalRecordedSharedVolumeProcessGroup is the only raw negative-PGID signal
// path for attachment children. Verify the group leader's start tick
// immediately before every signal: a Cmd whose Wait already completed can keep
// a recycled PID value, and signalling -pid then would hit an unrelated group.
func signalRecordedSharedVolumeProcessGroup(pid int, start uint64, sig syscall.Signal) bool {
	if !sharedVolumeRecordedProcessAlive(pid, start) {
		return false
	}
	_ = syscall.Kill(-pid, sig)
	return true
}

func snapshotSharedVolumeFuseProcess(m *sharedVolumeMount) sharedVolumeFuseProcess {
	if m == nil {
		return sharedVolumeFuseProcess{}
	}
	m.fuseProcMu.Lock()
	defer m.fuseProcMu.Unlock()
	return sharedVolumeFuseProcess{
		generation: m.fuseGeneration,
		cmd:        m.FuseCmd,
		pid:        m.FusePID,
		start:      m.FuseStart,
		done:       m.fuseDone,
		rcAddr:     m.RCAddr,
	}
}

func snapshotSharedVolumeVirtiofsProcess(m *sharedVolumeMount) sharedVolumeVirtiofsProcess {
	if m == nil {
		return sharedVolumeVirtiofsProcess{}
	}
	m.virtiofsProcMu.Lock()
	defer m.virtiofsProcMu.Unlock()
	return sharedVolumeVirtiofsProcess{cmd: m.VirtiofsCmd, pid: m.VirtiofsPID, start: m.VirtiofsStart}
}

func sharedVolumeFuseProcessMatchesLocked(m *sharedVolumeMount, process sharedVolumeFuseProcess) bool {
	return m.fuseGeneration == process.generation &&
		m.FuseCmd == process.cmd &&
		m.FusePID == process.pid &&
		m.FuseStart == process.start &&
		m.fuseDone == process.done
}

// adoptSharedVolumeFuseProcess gives every successful Cmd.Start a distinct
// lifecycle. It installs the sole Wait owner before returning, so callers can
// immediately probe or roll back without racing a second Wait or inheriting a
// prior generation's closed done channel.
func adoptSharedVolumeFuseProcess(m *sharedVolumeMount, cmd *exec.Cmd, rcAddr string) sharedVolumeFuseProcess {
	if m == nil || cmd == nil || cmd.Process == nil {
		return sharedVolumeFuseProcess{}
	}
	pid, start := sharedVolumeCmdIdentity(cmd)
	done := make(chan struct{})
	m.fuseProcMu.Lock()
	m.fuseGeneration++
	process := sharedVolumeFuseProcess{
		generation: m.fuseGeneration,
		cmd:        cmd,
		pid:        pid,
		start:      start,
		done:       done,
		rcAddr:     rcAddr,
	}
	m.FuseCmd, m.RCAddr = cmd, rcAddr
	m.FusePID, m.FuseStart = pid, start
	m.fuseDone = done
	m.fuseProcMu.Unlock()
	startSharedVolumeFuseWaiter(m, process)
	return process
}

// startSharedVolumeFuseWaiter installs the sole Wait owner for one adopted
// rclone generation. An old waiter may finish after recovery has adopted a
// replacement; the complete process tuple prevents it from clearing the new
// child or closing the replacement's completion signal.
func startSharedVolumeFuseWaiter(m *sharedVolumeMount, process sharedVolumeFuseProcess) {
	if m == nil || process.cmd == nil || process.cmd.Process == nil || process.done == nil {
		return
	}
	go func() {
		_ = process.cmd.Wait() // sole Wait owner for this adopted rclone child
		m.fuseProcMu.Lock()
		if sharedVolumeFuseProcessMatchesLocked(m, process) {
			m.FuseCmd = nil
			m.FusePID, m.FuseStart = 0, 0
			m.fuseDone = nil
			m.RCAddr = ""
		}
		m.fuseProcMu.Unlock()
		close(process.done)
	}()
}

func stopSharedVolumeFuse(m *sharedVolumeMount) error {
	if m == nil {
		return nil
	}
	for {
		process := snapshotSharedVolumeFuseProcess(m)
		if process.cmd == nil || process.done == nil {
			if err := stopRecordedSharedVolumeProcess(process.pid, process.start); err != nil {
				return err
			}
			m.fuseProcMu.Lock()
			if sharedVolumeFuseProcessMatchesLocked(m, process) {
				m.FusePID, m.FuseStart = 0, 0
				m.RCAddr = ""
			}
			replaced := m.fuseGeneration != process.generation && (m.FuseCmd != nil || m.FusePID != 0)
			m.fuseProcMu.Unlock()
			if replaced {
				continue
			}
			return nil
		}
		if !signalRecordedSharedVolumeProcessGroup(process.pid, process.start, syscall.SIGTERM) && process.cmd.Process != nil {
			_ = process.cmd.Process.Signal(syscall.SIGTERM)
		}
		select {
		case <-process.done:
		case <-time.After(2 * time.Second):
			if !signalRecordedSharedVolumeProcessGroup(process.pid, process.start, syscall.SIGKILL) && process.cmd.Process != nil {
				_ = process.cmd.Process.Signal(syscall.SIGKILL)
			}
			select {
			case <-process.done:
			case <-time.After(2 * time.Second):
				return fmt.Errorf("shared-volume rclone pid=%d survived SIGKILL for 2s; sole waiter retained", process.cmd.Process.Pid)
			}
		}

		m.fuseProcMu.Lock()
		replaced := m.fuseGeneration != process.generation && (m.FuseCmd != nil || m.FusePID != 0)
		m.fuseProcMu.Unlock()
		if !replaced {
			return nil
		}
	}
}

// stopRecordedSharedVolumeProcess is for a rclone left behind by a previous
// agent.  It cannot be Waited by this process (PID 1 owns it), but the start
// tick check makes its signal target deterministic and avoids PID-reuse harm.
func stopRecordedSharedVolumeProcess(pid int, start uint64) error {
	if !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGTERM) {
		return nil
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if !sharedVolumeRecordedProcessAlive(pid, start) {
			return nil
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGKILL) {
		return nil
	}
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if !sharedVolumeRecordedProcessAlive(pid, start) {
			return nil
		}
		time.Sleep(25 * time.Millisecond)
	}
	return fmt.Errorf("shared-volume inherited rclone pid=%d survived SIGKILL", pid)
}

type sharedVolumeVFSStats struct {
	DiskCache *struct {
		ErroredFiles      int64 `json:"erroredFiles"`
		UploadsInProgress int64 `json:"uploadsInProgress"`
		UploadsQueued     int64 `json:"uploadsQueued"`
	} `json:"diskCache"`
}

func sharedVolumeRCCall(ctx context.Context, addr, endpoint string, out any) error {
	if addr == "" {
		return fmt.Errorf("rclone RC endpoint is unavailable")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+addr+endpoint, strings.NewReader("{}"))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	response, err := (&http.Client{Timeout: 2 * time.Second}).Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("rclone RC %s returned %s", endpoint, response.Status)
	}
	if err := json.NewDecoder(response.Body).Decode(out); err != nil {
		return fmt.Errorf("decode rclone RC %s: %w", endpoint, err)
	}
	return nil
}

// sharedVolumeRCStats is deliberately a small, context-aware HTTP request.
// rclone 1.60's VFS File.Sync is a no-op and Linux syncfs only reaches the FUSE
// kernel boundary; neither says whether the VFS write-back queue reached S3.
// vfs/stats is the rclone-side acknowledgement that matters here.
func sharedVolumeRCStats(ctx context.Context, addr string) (sharedVolumeVFSStats, error) {
	var stats sharedVolumeVFSStats
	if err := sharedVolumeRCCall(ctx, addr, "/vfs/stats", &stats); err != nil {
		return sharedVolumeVFSStats{}, err
	}
	if stats.DiskCache == nil {
		return sharedVolumeVFSStats{}, fmt.Errorf("rclone RC vfs/stats omitted diskCache")
	}
	return stats, nil
}

var sharedVolumeRCStatsFn = sharedVolumeRCStats

var errSharedVolumeMountAbsent = errors.New("shared-volume mount is absent")

// sharedVolumeMountIdentityFrom reads the kernel's authoritative identity for
// the topmost mount at target. rclone's mount/listmounts RC method lists mounts
// created through the RC API only; it deliberately returns an empty list for
// the primary `rclone mount ...` command used here, so it cannot prove this
// attachment. Linux mountinfo does: after the mandatory separator post[0] is
// the filesystem type and post[1] is the mount source.
func sharedVolumeMountIdentityFrom(path, target string) (fstype, source string, err error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", "", err
	}
	unescape := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`).Replace
	for _, line := range strings.Split(string(b), "\n") {
		sep := strings.Index(line, " - ")
		if sep < 0 {
			continue
		}
		pre := strings.Fields(line[:sep])
		post := strings.Fields(line[sep+3:])
		if len(pre) < 5 || len(post) < 2 || unescape(pre[4]) != target {
			continue
		}
		fstype, source = post[0], unescape(post[1]) // last match is the visible topmost mount
	}
	if fstype == "" {
		return "", "", fmt.Errorf("%w: %s in %s", errSharedVolumeMountAbsent, target, path)
	}
	return fstype, source, nil
}

func sharedVolumeMountIdentity(target string) (fstype, source string, err error) {
	return sharedVolumeMountIdentityFrom("/proc/self/mountinfo", target)
}

// sharedVolumeMountState makes the critical distinction between a kernel-
// confirmed absent mount and an inability to inspect mountinfo.  Cleanup may
// proceed only on the former; treating a mountinfo read failure as absence can
// remove a live FUSE cache beneath rclone.
func sharedVolumeMountStateFrom(path, target string) (fstype, source string, present bool, err error) {
	fstype, source, err = sharedVolumeMountIdentityFrom(path, target)
	if errors.Is(err, errSharedVolumeMountAbsent) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, err
	}
	return fstype, source, true, nil
}

func sharedVolumeMountState(target string) (fstype, source string, present bool, err error) {
	return sharedVolumeMountStateFrom("/proc/self/mountinfo", target)
}

func requireSharedVolumeMountAbsent(target, phase string) error {
	fstype, source, present, err := sharedVolumeMountState(target)
	if err != nil {
		return fmt.Errorf("inspect shared-volume mount before %s: %w", phase, err)
	}
	if present {
		return fmt.Errorf("shared-volume mount %s is still occupied by %s from %s before %s", target, fstype, source, phase)
	}
	return nil
}

func sharedVolumeFUSEMountMatchesFrom(path, target, wantSource string) (bool, error) {
	fstype, source, present, err := sharedVolumeMountStateFrom(path, target)
	if err != nil {
		return false, err
	}
	if !present {
		return false, nil
	}
	if fstype != "fuse.rclone" || source != wantSource {
		return false, fmt.Errorf("shared-volume mount %s is %s from %s, want fuse.rclone from %s", target, fstype, source, wantSource)
	}
	return true, nil
}

func sharedVolumeFUSEMountMatches(target, wantSource string) (bool, error) {
	return sharedVolumeFUSEMountMatchesFrom("/proc/self/mountinfo", target, wantSource)
}

// verifySharedVolumeRCIdentity proves that the loopback endpoint belongs to
// this exact rclone PID and owns this exact mount/source. A stale port reused
// by another local service must never be accepted as a durability barrier.
func verifySharedVolumeRCIdentity(ctx context.Context, m *sharedVolumeMount) error {
	process := snapshotSharedVolumeFuseProcess(m)
	return verifySharedVolumeRCProcessIdentity(ctx, m, process)
}

func verifySharedVolumeRCProcessIdentity(ctx context.Context, m *sharedVolumeMount, process sharedVolumeFuseProcess) error {
	if process.pid <= 0 || process.start == 0 || process.rcAddr == "" {
		return fmt.Errorf("shared-volume rclone identity is incomplete")
	}
	var pidReply struct {
		PID int `json:"pid"`
	}
	if err := sharedVolumeRCCall(ctx, process.rcAddr, "/core/pid", &pidReply); err != nil {
		return fmt.Errorf("read rclone RC pid: %w", err)
	}
	if pidReply.PID != process.pid || !sharedVolumeRecordedProcessAlive(process.pid, process.start) {
		return fmt.Errorf("rclone RC identity pid=%d does not match attachment pid=%d", pidReply.PID, process.pid)
	}
	c, err := sharedVolumeConfigFromEnv()
	if err != nil {
		return err
	}
	if m.Source == "" {
		m.Source = sharedVolumeSource(c, m.OrgID, m.VolumeID, m.Subpath)
	}
	wantFS := "platinum-volume:" + c.Bucket + "/" + m.Source
	fstype, source, err := sharedVolumeMountIdentity(m.HostMount)
	if err != nil {
		return fmt.Errorf("read rclone kernel mount identity: %w", err)
	}
	if fstype != "fuse.rclone" || source != wantFS {
		return fmt.Errorf("rclone kernel mount identity at %s is %s from %s, want fuse.rclone from %s", m.HostMount, fstype, source, wantFS)
	}
	m.fuseProcMu.Lock()
	current := sharedVolumeFuseProcessMatchesLocked(m, process)
	m.fuseProcMu.Unlock()
	if !current {
		return fmt.Errorf("rclone process generation changed during RC identity verification")
	}
	return nil
}

func sharedVolumeCacheHasEntries(m *sharedVolumeMount) (bool, error) {
	if m == nil || m.HostMount == "" {
		return false, fmt.Errorf("shared-volume mount identity is incomplete")
	}
	entries, err := os.ReadDir(sharedVolumeCacheDir(m.HostMount))
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("inspect rclone VFS cache: %w", err)
	}
	for _, entry := range entries {
		// Fresh ext4 cache images always contain lost+found. It is not a VFS
		// write-back entry and must not turn an otherwise clean attach into a
		// permanent recovery debt.
		if entry.Name() != "lost+found" {
			return true, nil
		}
	}
	return false, nil
}

// sharedVolumeCacheRetained is deliberately stricter than checking visible
// directory entries. After a reboot a loopback image may be unmounted, so the
// VFS cache is no longer visible through cache/, yet that image is still the
// only possible home of acknowledged rclone write-back. Treat it as dirty until
// a recovery rclone has verified and drained it.
func sharedVolumeCacheRetained(m *sharedVolumeMount) (bool, error) {
	if m == nil || m.HostMount == "" {
		return false, fmt.Errorf("shared-volume mount identity is incomplete")
	}
	if _, err := os.Lstat(sharedVolumeCacheImage(m.HostMount)); err == nil {
		return true, nil
	} else if !os.IsNotExist(err) {
		return false, fmt.Errorf("inspect shared-volume cache image: %w", err)
	}
	return sharedVolumeCacheHasEntries(m)
}

func waitForSharedVolumeRcloneDrain(ctx context.Context, attachmentID, addr string) error {
	var lastErr error
	for {
		stats, err := sharedVolumeRCStatsFn(ctx, addr)
		if err == nil {
			disk := stats.DiskCache
			if disk.ErroredFiles != 0 {
				return fmt.Errorf("shared-volume attachment %s rclone VFS has %d errored file(s); preserving rclone and cache", attachmentID, disk.ErroredFiles)
			}
			if disk.UploadsQueued == 0 && disk.UploadsInProgress == 0 {
				return nil
			}
			lastErr = fmt.Errorf("rclone VFS uploads queued=%d in_progress=%d", disk.UploadsQueued, disk.UploadsInProgress)
		} else {
			lastErr = fmt.Errorf("read rclone RC vfs/stats: %w", err)
		}
		timer := time.NewTimer(sharedVolumeRCPollInterval)
		select {
		case <-ctx.Done():
			if lastErr == nil {
				lastErr = ctx.Err()
			}
			return fmt.Errorf("shared-volume attachment %s rclone drain timed out after %s (%v); preserving rclone and cache", attachmentID, sharedVolumeFlushTimeout, lastErr)
		case <-timer.C:
		}
	}
}

// flushSharedVolumeHost is a bounded, cancellable rclone VFS drain. A missing
// mount is only clean when the cache directory is provably empty/absent. An
// inherited mount without this process's per-attachment RC endpoint is unknown
// state and fails closed, retaining both metadata and local cache for retry.
func flushSharedVolumeHost(m *sharedVolumeMount) error {
	if m == nil || m.HostMount == "" {
		return fmt.Errorf("shared-volume host flush has no mount identity")
	}
	_, _, mounted, err := sharedVolumeMountState(m.HostMount)
	if err != nil {
		return fmt.Errorf("shared-volume attachment %s cannot inspect host mount state: %w", m.AttachmentID, err)
	}
	if !mounted {
		dirty, cacheErr := sharedVolumeCacheRetained(m)
		if cacheErr != nil || dirty {
			if cacheErr != nil {
				return fmt.Errorf("shared-volume attachment %s host mount is absent and cache state is unknown: %w", m.AttachmentID, cacheErr)
			}
			return fmt.Errorf("shared-volume attachment %s host mount is absent while rclone VFS cache is non-empty; preserving local state", m.AttachmentID)
		}
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), sharedVolumeFlushTimeout)
	defer cancel()
	process := snapshotSharedVolumeFuseProcess(m)
	if err := verifySharedVolumeRCProcessIdentity(ctx, m, process); err != nil {
		return fmt.Errorf("shared-volume attachment %s RC identity: %w", m.AttachmentID, err)
	}
	return waitForSharedVolumeRcloneDrain(ctx, m.AttachmentID, process.rcAddr)
}

// abortOwnedSharedVolumeFuseBeforePublication is the fail-closed exit for a
// rclone child this agent started but cannot safely publish or use as a drain
// authority.  The exec.Cmd is still exact process ownership even when reading
// /proc starttime or proving the RC endpoint failed.  Reap that child now so it
// cannot become an untracked second writer, detach only its dead FUSE mount,
// and deliberately retain the cache image/config: during recovery those files
// may contain the sole copy of an acknowledged write and a later attempt must
// be able to resume the drain.
const sharedVolumeRcloneAbortedPhase = "rclone-aborted-before-publication"

func detachAbortedSharedVolumeFuseMount(hostMount string) error {
	_, _, mounted, err := sharedVolumeMountState(hostMount)
	if err != nil {
		return fmt.Errorf("inspect unpublished shared-volume FUSE mount: %w", err)
	}
	if !mounted {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	var out []byte
	var unmountErr error
	if binary, lookErr := exec.LookPath("fusermount3"); lookErr == nil {
		out, unmountErr = exec.CommandContext(ctx, binary, "-uz", hostMount).CombinedOutput()
	} else {
		out, unmountErr = exec.CommandContext(ctx, "umount", "-l", hostMount).CombinedOutput()
	}
	timedOut := ctx.Err() == context.DeadlineExceeded
	cancel()
	if timedOut {
		return fmt.Errorf("detach unpublished shared-volume FUSE mount timed out")
	}
	if unmountErr != nil {
		return fmt.Errorf("detach unpublished shared-volume FUSE mount: %w: %s", unmountErr, strings.TrimSpace(string(out)))
	}
	if err := requireSharedVolumeMountAbsent(hostMount, "finishing unpublished rclone cleanup"); err != nil {
		return err
	}
	return nil
}

func abortOwnedSharedVolumeFuseBeforePublication(m *sharedVolumeMount) error {
	if m == nil {
		return fmt.Errorf("shared-volume FUSE abort has no attachment owner")
	}
	process := snapshotSharedVolumeFuseProcess(m)
	if process.cmd == nil {
		return fmt.Errorf("shared-volume FUSE abort has no owned child")
	}
	if err := stopSharedVolumeFuse(m); err != nil {
		return fmt.Errorf("stop unpublished shared-volume rclone: %w", err)
	}
	// Persist the proof before touching the dead superblock. If unmount itself is
	// interrupted, recovery may retry that exact lazy detach without mistaking an
	// unknown inherited process for one this agent already reaped.
	m.cleanupPhase = sharedVolumeRcloneAbortedPhase
	metaErr := writeSharedVolumeMeta(m)
	// Once the exact child is reaped and no guest device has been published, a
	// lazy detach is safe and prevents a dead FUSE superblock from blocking the
	// next recovery attempt.  The cache filesystem is a separate mount and is
	// intentionally untouched.
	detachErr := detachAbortedSharedVolumeFuseMount(m.HostMount)
	if metaErr != nil && detachErr != nil {
		return fmt.Errorf("persist reaped unpublished shared-volume rclone identity: %v; detach dead FUSE mount: %w", metaErr, detachErr)
	}
	if metaErr != nil {
		return fmt.Errorf("persist reaped unpublished shared-volume rclone identity: %w", metaErr)
	}
	if detachErr != nil {
		return detachErr
	}
	return nil
}

var verifySharedVolumeRCForPublication = verifySharedVolumeRCProcessIdentity

// validateOwnedSharedVolumeFuseForPublication proves the two pieces of process
// identity and the loopback RC mount identity before a newly adopted rclone is
// allowed to become lifecycle authority.  Every rejection synchronously reaps
// the exact owned Cmd; returning while it still runs would strand an invisible
// writer that recovery can neither identify nor safely signal.
func validateOwnedSharedVolumeFuseForPublication(m *sharedVolumeMount) error {
	process := snapshotSharedVolumeFuseProcess(m)
	if process.cmd == nil || process.pid <= 0 || process.start == 0 {
		cause := fmt.Errorf("shared-volume rclone process identity is unavailable; refusing publication")
		if abortErr := abortOwnedSharedVolumeFuseBeforePublication(m); abortErr != nil {
			return fmt.Errorf("%w; abort failed: %v", cause, abortErr)
		}
		return cause
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	err := verifySharedVolumeRCForPublication(ctx, m, process)
	cancel()
	if err == nil {
		return nil
	}
	cause := fmt.Errorf("verify shared-volume rclone RC identity: %w", err)
	if abortErr := abortOwnedSharedVolumeFuseBeforePublication(m); abortErr != nil {
		return fmt.Errorf("%w; abort failed: %v", cause, abortErr)
	}
	return cause
}

// recoverMissingSharedVolumeFuseForDrain recreates only the host rclone mount
// after an agent reboot left its cache behind. It deliberately uses the current
// validated host configuration plus the stable metadata-derived source and the
// same attachment cache; opening a fresh empty cache would make old write-back
// data disappear from the only durability proof. No guest or virtiofsd device
// is started here: this path exists solely to drain/retire stale host state.
func recoverMissingSharedVolumeFuseForDrain(m *sharedVolumeMount) error {
	if m == nil || m.HostMount == "" {
		return fmt.Errorf("shared-volume recovery has no host mount identity")
	}
	_, _, mounted, err := sharedVolumeMountState(m.HostMount)
	if err != nil {
		return fmt.Errorf("inspect retained shared-volume mount: %w", err)
	}
	if mounted {
		if m.cleanupPhase != sharedVolumeRcloneAbortedPhase {
			return nil
		}
		inherited := snapshotSharedVolumeFuseProcess(m)
		if sharedVolumeRecordedProcessAlive(inherited.pid, inherited.start) {
			return fmt.Errorf("shared-volume attachment %s aborted rclone is unexpectedly still alive; refusing a second writer", m.AttachmentID)
		}
		if err := detachAbortedSharedVolumeFuseMount(m.HostMount); err != nil {
			return fmt.Errorf("retry aborted recovery rclone mount cleanup: %w", err)
		}
	}
	dirty, err := sharedVolumeCacheRetained(m)
	if err != nil {
		return fmt.Errorf("inspect retained shared-volume cache: %w", err)
	}
	if !dirty {
		return nil
	}
	inherited := snapshotSharedVolumeFuseProcess(m)
	if sharedVolumeRecordedProcessAlive(inherited.pid, inherited.start) {
		return fmt.Errorf("shared-volume attachment %s has a live inherited rclone but no mount; refusing a second writer", m.AttachmentID)
	}
	c, err := sharedVolumeConfigFromEnv()
	if err != nil {
		return err
	}
	m.Source = sharedVolumeSource(c, m.OrgID, m.VolumeID, m.Subpath)
	if err := writeSharedVolumeRcloneConfig(m.ConfigPath, c); err != nil {
		return fmt.Errorf("write recovery rclone config: %w", err)
	}
	m.cleanupPhase = "recovery-rclone-starting"
	if err := writeSharedVolumeMeta(m); err != nil {
		return fmt.Errorf("persist recovery rclone intent: %w", err)
	}
	if err := startSharedVolumeFuse(m, c, m.Source, m.HostMount, m.ConfigPath, m.Mode == "ro", true); err != nil {
		return fmt.Errorf("start recovery rclone against retained cache: %w", err)
	}
	if err := validateOwnedSharedVolumeFuseForPublication(m); err != nil {
		return fmt.Errorf("validate recovery rclone: %w", err)
	}
	m.cleanupPhase = "recovery-rclone-ready"
	if err := writeSharedVolumeMeta(m); err != nil {
		return fmt.Errorf("persist recovery rclone identity: %w", err)
	}
	return nil
}

// unmountSharedVolumeHostAfterFlush is deliberately private to the drain path
// below. A FUSE unmount causes rclone to stop; allowing another call site to
// invoke it without the rclone VFS drain would silently resurrect the
// write-loss bug.
func unmountSharedVolumeHostAfterFlush(m *sharedVolumeMount) error {
	if m == nil {
		return nil
	}
	// Do not use lazy unmount here. By this point guest/CH writers are gone and
	// rclone RC has acknowledged the VFS upload queue, so a regular bounded
	// unmount is the correct proof that the FUSE connection has been released.
	_, _, mounted, err := sharedVolumeMountState(m.HostMount)
	if err != nil {
		return fmt.Errorf("inspect shared-volume host mount before unmount: %w", err)
	}
	if mounted {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		var out []byte
		var unmountErr error
		if binary, lookErr := exec.LookPath("fusermount3"); lookErr == nil {
			out, unmountErr = exec.CommandContext(ctx, binary, "-u", m.HostMount).CombinedOutput()
		} else {
			out, unmountErr = exec.CommandContext(ctx, "umount", m.HostMount).CombinedOutput()
		}
		if ctx.Err() == context.DeadlineExceeded {
			return fmt.Errorf("shared-volume host unmount timed out after 10s")
		}
		if unmountErr != nil {
			return fmt.Errorf("shared-volume host unmount: %w: %s", unmountErr, strings.TrimSpace(string(out)))
		}
	}
	if err := requireSharedVolumeMountAbsent(m.HostMount, "stopping rclone"); err != nil {
		return err
	}
	if err := stopSharedVolumeFuse(m); err != nil {
		return err
	}
	if err := teardownSharedVolumeCacheQuota(m.HostMount); err != nil {
		return err
	}
	releaseSharedVolumeCacheBudget(m.AttachmentID)
	_ = os.Remove(m.ConfigPath)
	_ = os.Remove(m.SocketPath)
	_ = os.Remove(m.HostMount)
	// The drain above proved there are no queued/in-progress/errored VFS writes.
	// Only now may stale clean cache metadata be discarded; failed/unknown drains
	// return before this point and retain it for a retry.
	return nil
}

// stopUnsupervisedSharedVirtiofsd is used only while an attach is still being
// assembled.  Once an attachment is published, superviseSharedVolumeVirtiofsd
// becomes the sole Wait owner instead.
func stopUnsupervisedSharedVirtiofsd(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	pid, start := sharedVolumeCmdIdentity(cmd)
	if !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGTERM) {
		_ = cmd.Process.Signal(syscall.SIGTERM)
	}
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-time.After(500 * time.Millisecond):
		if !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGKILL) {
			_ = cmd.Process.Signal(syscall.SIGKILL)
		}
		select {
		case <-done:
			return nil
		case <-time.After(2 * time.Second):
			return fmt.Errorf("shared-volume virtiofsd pid=%d survived SIGKILL", cmd.Process.Pid)
		}
	}
}

func sharedVolumeStopping(m *sharedVolumeMount) bool {
	if m == nil {
		return false
	}
	m.virtiofsProcMu.Lock()
	disconnecting := m.virtiofsDisconnecting
	m.virtiofsProcMu.Unlock()
	if disconnecting {
		return true
	}
	if m.virtiofsStop != nil {
		select {
		case <-m.virtiofsStop:
			return true
		default:
		}
	}
	return false
}

// markSharedVolumeVirtiofsdDisconnecting suppresses the supervisor's recovery
// reaction to the expected client disconnect caused by CH remove-device.  It
// must be called before remove-device, while the guest is already unmounted.
func markSharedVolumeVirtiofsdDisconnecting(m *sharedVolumeMount) {
	if m == nil {
		return
	}
	m.virtiofsProcMu.Lock()
	m.virtiofsDisconnecting = true
	m.virtiofsProcMu.Unlock()
}

// restoreSharedVolumeVirtiofsdSupervision clears a detach fence on the only
// rollback path that returns a guest mount to service. If the daemon exited
// while the fence was active, the existing rollback restart path observes the
// dead process and creates a fresh supervisor; if it did not exit, its current
// supervisor remains live and simply resumes normal recovery semantics.
func restoreSharedVolumeVirtiofsdSupervision(m *sharedVolumeMount) {
	if m == nil {
		return
	}
	m.virtiofsProcMu.Lock()
	m.virtiofsDisconnecting = false
	m.virtiofsProcMu.Unlock()
}

// superviseSharedVolumeVirtiofsd matches the established generic-share
// supervisor: stock virtiofsd exits after one vhost-user disconnect, while CH
// retries the SAME socket path for up to a minute. Re-spawning keeps CH's
// transport alive, but it does NOT claim that an already-mounted guest session
// healed: that session is explicitly marked degraded and remounted below.
func superviseSharedVolumeVirtiofsd(m *sharedVolumeMount, cpu, ramMb int) {
	defer close(m.virtiofsDone)
	const (
		maxRespawns   = 5
		respawnWindow = 2 * time.Minute
	)
	cmd := m.VirtiofsCmd
	respawns := 0
	windowStart := time.Now()
	for {
		if cmd == nil || cmd.Process == nil {
			return
		}
		_ = cmd.Wait() // sole Wait owner, including an attach-time early exit
		m.virtiofsProcMu.Lock()
		if m.VirtiofsCmd == cmd {
			// A completed Cmd retains its numeric PID. Clear it immediately so
			// later teardown cannot signal a recycled process group or Wait twice.
			m.VirtiofsCmd = nil
			m.VirtiofsPID, m.VirtiofsStart = 0, 0
		}
		m.virtiofsProcMu.Unlock()
		if sharedVolumeStopping(m) {
			return
		}
		// The supervisor is installed before the mount is published. If the
		// initial daemon dies while add-fs/guest mount is still in progress, do
		// not race attach or teardown: wait for the atomic publish-or-abort edge.
		select {
		case <-m.published:
		case <-m.virtiofsStop:
			return
		}

		vmsMu.Lock()
		v, live := vms[m.SandboxID]
		live = live && v != nil && v.epoch == m.Epoch && v.sharedVolumes[m.AttachmentID] == m
		vmsMu.Unlock()
		if !live {
			return // explicit teardown/death/replacement removed the registry entry
		}
		// Legacy RW attachments predate quota-aware mounted-write accounting.
		// Never respawn their transport: remediation owns the permanent drain and
		// deliberately cannot route back through attachSharedVolumeLocked.
		if m.Mode == "rw" {
			go remediateSharedVolumeGuestSession(m)
			return
		}
		if time.Since(windowStart) > respawnWindow {
			windowStart, respawns = time.Now(), 0
		}
		if respawns >= maxRespawns {
			err := fmt.Errorf("shared-volume attachment %s virtiofsd exited %d times in %s; leaving attachment degraded", m.AttachmentID, respawns, respawnWindow)
			log.Printf("[host-agent] %v", err)
			captureErr(err, "shared-volume-virtiofsd", map[string]string{"attachment": m.AttachmentID, "sandbox": m.SandboxID})
			return
		}
		respawns++
		log.Printf("[host-agent] shared-volume attachment %s virtiofsd exited while %s is live; respawning transport at %s (reconnect #%d) and scheduling guest remount", m.AttachmentID, m.SandboxID, m.SocketPath, respawns)
		newCmd, err := startSharedVolumeVirtiofsd(m.SandboxID, cpu, ramMb, m.HostMount, m.SocketPath, filepath.Dir(m.HostMount))
		if err != nil {
			err = fmt.Errorf("shared-volume attachment %s virtiofsd respawn: %w", m.AttachmentID, err)
			log.Printf("[host-agent] %v", err)
			captureErr(err, "shared-volume-virtiofsd", map[string]string{"attachment": m.AttachmentID, "sandbox": m.SandboxID})
			return
		}
		if sharedVolumeStopping(m) {
			_ = stopUnsupervisedSharedVirtiofsd(newCmd)
			return
		}
		newPID, newStart, identityErr := verifiedSharedVolumeVirtiofsIdentity(newCmd)
		if identityErr != nil {
			err = fmt.Errorf("shared-volume attachment %s virtiofsd respawn identity: %w", m.AttachmentID, identityErr)
			log.Printf("[host-agent] %v", err)
			captureErr(err, "shared-volume-virtiofsd", map[string]string{"attachment": m.AttachmentID, "sandbox": m.SandboxID})
			return
		}
		vmsMu.Lock()
		v, live = vms[m.SandboxID]
		live = live && v != nil && v.epoch == m.Epoch && v.sharedVolumes[m.AttachmentID] == m && !sharedVolumeStopping(m)
		if live {
			m.virtiofsProcMu.Lock()
			m.VirtiofsCmd = newCmd
			m.VirtiofsPID, m.VirtiofsStart = newPID, newStart
			m.virtiofsProcMu.Unlock()
		}
		vmsMu.Unlock()
		if !live {
			_ = stopUnsupervisedSharedVirtiofsd(newCmd)
			return
		}
		if err := writeSharedVolumeVirtiofsProcessMeta(m); err != nil {
			log.Printf("[host-agent] shared-volume attachment %s: persist respawned virtiofsd identity: %v", m.AttachmentID, err)
		}
		m.degradeOnce.Do(func() {
			err := fmt.Errorf("shared-volume attachment %s virtiofsd exited; guest virtio-fs session is degraded and will be remounted", m.AttachmentID)
			log.Printf("[host-agent] %v", err)
			captureErr(err, "shared-volume-virtiofsd", map[string]string{"attachment": m.AttachmentID, "sandbox": m.SandboxID, "phase": "guest-remount"})
			go remediateSharedVolumeGuestSession(m)
		})
		cmd = newCmd
	}
}

func startSharedVolumeVirtiofsdSupervisor(m *sharedVolumeMount, cpu, ramMb int) {
	if m == nil || m.VirtiofsCmd == nil || m.virtiofsDone != nil {
		return
	}
	m.virtiofsProcMu.Lock()
	m.virtiofsDisconnecting = false
	m.virtiofsProcMu.Unlock()
	m.virtiofsStop = make(chan struct{})
	m.virtiofsDone = make(chan struct{})
	m.published = make(chan struct{})
	go superviseSharedVolumeVirtiofsd(m, cpu, ramMb)
}

// stopSharedVolumeVirtiofsd requests an intentional stop and gives the
// supervisor bounded time to reap its current child.  It never races a second
// Wait against the supervisor, which was the source of defunct virtiofsd
// processes under repeated detach/restart cycles.
func stopSharedVolumeVirtiofsd(m *sharedVolumeMount) error {
	if m == nil {
		return nil
	}
	if m.virtiofsStop == nil {
		m.virtiofsProcMu.Lock()
		cmd := m.VirtiofsCmd
		pid, start := m.VirtiofsPID, m.VirtiofsStart
		m.virtiofsProcMu.Unlock()
		if cmd != nil {
			if err := stopUnsupervisedSharedVirtiofsd(cmd); err != nil {
				return err
			}
			m.virtiofsProcMu.Lock()
			if m.VirtiofsCmd == cmd {
				m.VirtiofsCmd = nil
				m.VirtiofsPID, m.VirtiofsStart = 0, 0
			}
			m.virtiofsProcMu.Unlock()
			return nil
		}
		if err := stopRecordedSharedVolumeProcess(pid, start); err != nil {
			return err
		}
		m.virtiofsProcMu.Lock()
		m.VirtiofsPID, m.VirtiofsStart = 0, 0
		m.virtiofsProcMu.Unlock()
		return nil
	}
	m.virtiofsStopOnce.Do(func() { close(m.virtiofsStop) })
	m.virtiofsProcMu.Lock()
	cmd := m.VirtiofsCmd
	pid, start := m.VirtiofsPID, m.VirtiofsStart
	m.virtiofsProcMu.Unlock()
	if cmd != nil && cmd.Process != nil {
		if !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGTERM) {
			_ = cmd.Process.Signal(syscall.SIGTERM)
		}
	}
	select {
	case <-m.virtiofsDone:
		return nil
	case <-time.After(500 * time.Millisecond):
		if cmd != nil && cmd.Process != nil {
			if !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGKILL) {
				_ = cmd.Process.Signal(syscall.SIGKILL)
			}
		}
		select {
		case <-m.virtiofsDone:
			return nil
		case <-time.After(2 * time.Second):
			return fmt.Errorf("shared-volume virtiofsd attachment %s did not reap within 2.5s", m.AttachmentID)
		}
	}
}

type sharedVolumeDrainOps struct {
	flush   func(*sharedVolumeMount) error
	stop    func(*sharedVolumeMount) error
	unmount func(*sharedVolumeMount) error
}

// drainSharedVolumeWith is factored so the ordering invariant is executable in
// a unit test without a privileged FUSE mount: a failed flush never reaches
// either termination step.
func drainSharedVolumeWith(m *sharedVolumeMount, ops sharedVolumeDrainOps) error {
	if err := ops.flush(m); err != nil {
		return err
	}
	if err := ops.stop(m); err != nil {
		return err
	}
	return ops.unmount(m)
}

// drainSharedVolumeHost is the durability gate used by every path that can
// terminate rclone. The order is non-negotiable: rclone RC proves the VFS
// upload queue drained first; only then can the vhost-user backend and FUSE
// mount disappear.
func drainSharedVolumeHost(m *sharedVolumeMount) error {
	if err := recoverMissingSharedVolumeFuseForDrain(m); err != nil {
		return err
	}
	m.cleanupPhase = "draining"
	if err := writeSharedVolumeMeta(m); err != nil {
		return fmt.Errorf("persist shared-volume drain phase: %w", err)
	}
	return drainSharedVolumeWith(m, sharedVolumeDrainOps{
		flush: flushSharedVolumeHost, stop: stopSharedVolumeVirtiofsd, unmount: unmountSharedVolumeHostAfterFlush,
	})
}

func reportSharedVolumeCleanupError(m *sharedVolumeMount, phase string, err error) {
	if err == nil || m == nil {
		return
	}
	log.Printf("[host-agent] shared-volume attachment %s %s: %v", m.AttachmentID, phase, err)
	captureErr(err, "shared-volume-cleanup", map[string]string{"attachment": m.AttachmentID, "sandbox": m.SandboxID, "phase": phase})
}

// removeSharedVolumeAttachmentDir is reached only after the rclone RC drain
// and cache-quota teardown have succeeded. Keeping a clean, metadata-less
// attachment directory would both retain root-only logs forever and cause the
// next process to conservatively reserve cache capacity for an attachment that
// no longer exists.
func removeSharedVolumeAttachmentDir(attachmentID string) error {
	if err := validateSharedID("attachment_id", attachmentID); err != nil {
		return err
	}
	lock := sharedVolumeMetadataLock(attachmentID)
	lock.Lock()
	defer lock.Unlock()
	if err := os.RemoveAll(sharedVolumeAttachmentDir(attachmentID)); err != nil {
		return fmt.Errorf("remove shared-volume attachment directory: %w", err)
	}
	releaseSharedVolumeCacheBudget(attachmentID)
	return nil
}

// discardFailedSharedVolumeAttach has no guest-visible successful mount to
// preserve, but still takes the same drain path. Keeping one rclone teardown
// primitive makes it impossible for a future attach rollback to bypass the
// rclone VFS durability check.
func discardFailedSharedVolumeAttach(m *sharedVolumeMount) error {
	if m == nil {
		return nil
	}
	process := snapshotSharedVolumeFuseProcess(m)
	if process.cmd == nil && process.pid == 0 {
		_, _, mounted, err := sharedVolumeMountState(m.HostMount)
		if err != nil {
			return fmt.Errorf("inspect failed-attach FUSE mount: %w", err)
		} else if mounted {
			if m.cleanupPhase != sharedVolumeRcloneAbortedPhase {
				return fmt.Errorf("failed shared-volume attach has an unowned FUSE mount without a reaped-child proof; preserving it for recovery")
			}
			if err := detachAbortedSharedVolumeFuseMount(m.HostMount); err != nil {
				return err
			}
		}
		_ = stopSharedVolumeVirtiofsd(m)
		if err := teardownSharedVolumeCacheQuota(m.HostMount); err != nil {
			return fmt.Errorf("remove unmounted shared-volume cache quota: %w", err)
		}
		releaseSharedVolumeCacheBudget(m.AttachmentID)
		_ = os.Remove(m.ConfigPath)
		_ = os.Remove(m.SocketPath)
		_ = os.Remove(m.HostMount)
		clearActiveSharedVolume(m)
		if err := removeSharedVolumeAttachmentDir(m.AttachmentID); err != nil {
			return fmt.Errorf("remove cleaned attach rollback state: %w", err)
		}
		return nil
	}
	if err := detachSharedVolumeMountLocked(m, true); err != nil {
		return err
	}
	clearActiveSharedVolume(m)
	if err := removeSharedVolumeAttachmentDir(m.AttachmentID); err != nil {
		return fmt.Errorf("remove cleaned attach rollback state: %w", err)
	}
	return nil
}

func rollbackSharedVolumeAttach(m *sharedVolumeMount, phase string) {
	if err := discardFailedSharedVolumeAttach(m); err != nil {
		// cleanupRequired metadata + active ownership remain in place. This is a
		// cleanup debt, not a best-effort log: boot/reaper recovery will retry it.
		reportSharedVolumeCleanupError(m, phase, err)
	}
}

// markSharedVolumeCleanupRequired persists the intent to permanently remove an
// attachment before its guest device or rclone cache is touched.  A partial
// detach must survive an agent crash as retryable cleanup debt; otherwise boot
// recovery would mistake its still-dirty cache for an ordinary mount to replay.
// Pause/recovery use a fresh-session reattach and intentionally do not call it.
func markSharedVolumeCleanupRequired(m *sharedVolumeMount) error {
	if m == nil {
		return fmt.Errorf("shared-volume cleanup debt has no attachment")
	}
	m.cleanupMu.Lock()
	defer m.cleanupMu.Unlock()
	if m.cleanupRequired {
		return nil
	}
	m.cleanupRequired = true
	if err := writeSharedVolumeMeta(m); err != nil {
		return fmt.Errorf("persist shared-volume cleanup debt: %w", err)
	}
	return nil
}

func sharedMountPathInUse(sandboxID, mountPath string) (bool, error) {
	r, err := guestExec(sandboxID, []string{"sh", "-c", "grep -F -- " + shellQuote(" "+mountPath+" ") + " /proc/mounts >/dev/null"}, 5*time.Second)
	if err != nil {
		return false, fmt.Errorf("check guest mount paths: %w", err)
	}
	if m, ok := r.(map[string]any); ok {
		return exitCodeOf(m) == 0, nil
	}
	return false, nil
}

func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'" }

func validSharedVolumeGuestMountID(id string) bool {
	if id == "" {
		return false
	}
	for _, c := range id {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

func validSharedVolumeGuestDeviceID(id string) bool {
	return validSharedVolumeGuestMountID(id)
}

// sharedVolumeGuestMountID captures the kernel mount identity before umount.
// Paths are insufficient after an unlink or rename; fdinfo's mnt_id remains
// stable for every duplicated/inherited descriptor until the final close.
func sharedVolumeGuestMountID(sandboxID, mountPath string) (string, bool, error) {
	return sharedVolumeGuestMountIDWith(guestExec, sandboxID, mountPath)
}

func sharedVolumeGuestMountIDWith(execFn func(string, []string, time.Duration) (any, error), sandboxID, mountPath string) (string, bool, error) {
	if err := validateSharedMountPath(mountPath); err != nil {
		return "", false, err
	}
	// validateSharedMountPath excludes whitespace and backslashes, so field 5
	// is directly comparable to the path rather than requiring mountinfo escape
	// decoding. Confirm the separator's filesystem type to avoid fencing an
	// unrelated mount that replaced the attachment path.
	script := "mount_id=$(awk -v p=" + shellQuote(mountPath) + " '$5 == p { for (i = 6; i <= NF; i++) if ($i == \"-\" && $(i + 1) == \"virtiofs\") { print $1; exit } }' /proc/self/mountinfo) || exit 71; " +
		"if [ -n \"$mount_id\" ]; then printf '%s\\n' \"$mount_id\"; else printf 'absent\\n'; fi"
	r, err := execFn(sandboxID, []string{"sh", "-c", script}, 5*time.Second)
	if err != nil {
		return "", false, fmt.Errorf("capture guest shared-volume mount identity: %w", err)
	}
	rm, ok := r.(map[string]any)
	if !ok || exitCodeOf(rm) != 0 {
		return "", false, fmt.Errorf("capture guest shared-volume mount identity failed (exit=%d): %s", exitCodeOf(rm), strings.TrimSpace(asString(rm["stderr"])))
	}
	id := strings.TrimSpace(asString(rm["stdout"]))
	if id == "absent" {
		return "", false, nil
	}
	if !validSharedVolumeGuestMountID(id) {
		return "", false, fmt.Errorf("guest returned malformed shared-volume mount identity %q", id)
	}
	return id, true, nil
}

// sharedVolumeGuestMountDeviceID captures st_dev while the virtio-fs mount is
// live. Unlike mnt_id it is stable for the same filesystem through bind mounts
// and child mount namespaces, so every guest FD can be checked after parent
// namespace umount without trusting a path or namespace-local mount identity.
func sharedVolumeGuestMountDeviceID(sandboxID, mountPath string) (string, error) {
	return sharedVolumeGuestMountDeviceIDWith(guestExec, sandboxID, mountPath)
}

func sharedVolumeGuestMountDeviceIDWith(execFn func(string, []string, time.Duration) (any, error), sandboxID, mountPath string) (string, error) {
	if err := validateSharedMountPath(mountPath); err != nil {
		return "", err
	}
	script := "device_id=$(stat -Lc '%d' -- " + shellQuote(mountPath) + ") || exit 71; printf '%s\\n' \"$device_id\""
	r, err := execFn(sandboxID, []string{"sh", "-c", script}, 5*time.Second)
	if err != nil {
		return "", fmt.Errorf("capture guest shared-volume device identity: %w", err)
	}
	rm, ok := r.(map[string]any)
	if !ok || exitCodeOf(rm) != 0 {
		return "", fmt.Errorf("capture guest shared-volume device identity failed (exit=%d): %s", exitCodeOf(rm), strings.TrimSpace(asString(rm["stderr"])))
	}
	deviceID := strings.TrimSpace(asString(rm["stdout"]))
	if !validSharedVolumeGuestDeviceID(deviceID) {
		return "", fmt.Errorf("guest returned malformed shared-volume device identity %q", deviceID)
	}
	return deviceID, nil
}

func waitForSharedVolumeGuestOpenFiles(sandboxID, mountID, deviceID string, timeout time.Duration) error {
	return waitForSharedVolumeGuestOpenFilesWith(guestExec, sandboxID, mountID, deviceID, timeout)
}

func waitForSharedVolumeGuestOpenFilesWith(execFn func(string, []string, time.Duration) (any, error), sandboxID, mountID, deviceID string, timeout time.Duration) error {
	if !validSharedVolumeGuestMountID(mountID) || !validSharedVolumeGuestDeviceID(deviceID) {
		return fmt.Errorf("invalid guest shared-volume mount identity")
	}
	if timeout <= 0 {
		return fmt.Errorf("invalid guest shared-volume open-file drain timeout")
	}
	// Scan every guest process, irrespective of mount namespace. st_dev is
	// captured before umount and is shared by inherited/bind-mounted views of the
	// same virtio-fs filesystem. `-L` examines the proc fd symlink itself, so a
	// close race is harmless while a still-live but unreadable descriptor fails
	// closed before the backend can be disconnected.
	iterations := int(timeout / (250 * time.Millisecond))
	if iterations < 1 {
		iterations = 1
	}
	script := "mount_id=" + shellQuote(mountID) + "; device_id=" + shellQuote(deviceID) + "; iteration=0; " +
		"while [ \"$iteration\" -lt " + fmt.Sprintf("%d", iterations) + " ]; do " +
		"busy=0; scanned=0; " +
		"for fd in /proc/[0-9]*/fd/[0-9]*; do " +
		"[ -L \"$fd\" ] || continue; scanned=$((scanned + 1)); " +
		"if [ \"$scanned\" -gt 65536 ]; then echo 'guest fdinfo scan limit exceeded' >&2; exit 72; fi; " +
		"fd_device=$(stat -Lc '%d' -- \"$fd\" 2>/dev/null); rc=$?; " +
		"if [ \"$rc\" -ne 0 ]; then if [ -L \"$fd\" ]; then echo 'guest fd became unreadable' >&2; exit 73; fi; continue; fi; " +
		"case \"$fd_device\" in *[!0-9]*|'') echo 'guest fd returned malformed device identity' >&2; exit 80;; esac; " +
		"if [ \"$fd_device\" = \"$device_id\" ]; then busy=1; break; fi; " +
		"done; " +
		"if [ \"$busy\" -eq 0 ]; then exit 0; fi; " +
		"iteration=$((iteration + 1)); sleep 0.25; done; " +
		"echo 'guest still has open shared-volume file descriptors' >&2; exit 75"
	r, err := execFn(sandboxID, []string{"sh", "-c", script}, timeout+5*time.Second)
	if err != nil {
		return fmt.Errorf("inspect guest shared-volume file descriptors: %w", err)
	}
	rm, ok := r.(map[string]any)
	if !ok || exitCodeOf(rm) != 0 {
		return fmt.Errorf("guest shared-volume open-file drain failed (exit=%d): %s", exitCodeOf(rm), strings.TrimSpace(asString(rm["stderr"])))
	}
	return nil
}

// mountSharedVolumeInGuest waits for the hot-plugged virtio-fs PCI device to
// finish probing before treating the attachment as published. Cloud
// Hypervisor's add-fs returns once the PCI device is advertised, slightly
// before the guest driver is guaranteed to accept the tag. A single immediate
// mount therefore fails intermittently with exit 32. The /proc/mounts guard is
// intentionally metadata-only: stat(2), mountpoint(1), or any path lookup can
// block forever against a degraded FUSE session.
func mountSharedVolumeInGuest(sandboxID, mountPath, tag, mode string) error {
	return mountSharedVolumeInGuestWith(guestExec, time.Sleep, sandboxID, mountPath, tag, mode, 25)
}

func mountSharedVolumeInGuestWith(execFn func(string, []string, time.Duration) (any, error), sleepFn func(time.Duration), sandboxID, mountPath, tag, mode string, attempts int) error {
	mountCommand := "mount -t virtiofs " + shellQuote(tag) + " " + shellQuote(mountPath)
	if mode == "ro" {
		mountCommand = "mount -t virtiofs -o ro " + shellQuote(tag) + " " + shellQuote(mountPath)
	}
	needle := " " + mountPath + " virtiofs "
	script := "mkdir -p -- " + shellQuote(mountPath) + " && (grep -F -- " + shellQuote(needle) + " /proc/mounts >/dev/null || " + mountCommand + ")"
	var last map[string]any
	for attempt := 0; attempt < attempts; attempt++ {
		r, err := execFn(sandboxID, []string{"sh", "-c", script}, 15*time.Second)
		if err != nil {
			// A transport timeout can mean mount(2) is stuck in an uninterruptible
			// FUSE wait. Never pile up additional guest processes on that path.
			return fmt.Errorf("guest shared-volume mount: %w", err)
		}
		last, _ = r.(map[string]any)
		if exitCodeOf(last) == 0 {
			return nil
		}
		if attempt+1 < attempts {
			sleepFn(200 * time.Millisecond)
		}
	}
	return fmt.Errorf("guest shared-volume mount failed after %d attempts (exit=%d): stdout=%q stderr=%q error=%q", attempts, exitCodeOf(last), asString(last["stdout"]), asString(last["stderr"]), asString(last["error"]))
}

// attachSharedVolume owns the normal admission path.  The attachment-ID lock
// is deliberately acquired before any registry state is inspected: explicit
// detach and supervisor remediation use the same lock, so an old generation
// can never be looked up, then torn down after a replacement is published.
func attachSharedVolume(attachmentID, volumeID, orgID, sandboxID, mountPath, subpath, mode string) (*sharedVolumeMount, error) {
	for label, value := range map[string]string{"attachment_id": attachmentID, "volume_id": volumeID, "organization_id": orgID, "sandbox_id": sandboxID} {
		if err := validateSharedID(label, value); err != nil {
			return nil, err
		}
	}
	if err := validateSharedMountPath(mountPath); err != nil {
		return nil, err
	}
	if err := validateSharedSubpath(subpath); err != nil {
		return nil, err
	}
	if mode != "rw" && mode != "ro" {
		return nil, fmt.Errorf("mode must be rw or ro")
	}
	// Defense in depth: the control plane rejects RW admission, but a stale,
	// replayed, or forged host command must not bypass the quota boundary. RW
	// can be enabled here only after a host-side gateway reserves every object
	// and byte before the provider accepts it.
	if mode == "rw" {
		return nil, fmt.Errorf("read-write shared-volume mounts are disabled until quota-aware mounted-write accounting is available")
	}
	c, err := sharedVolumeConfigFromEnv()
	if err != nil {
		return nil, err
	}
	if !beginSharedVolumeWork() {
		return nil, fmt.Errorf("host-agent is shutting down; shared-volume attachment %s was not started", attachmentID)
	}
	defer sharedVolumeWork.Done()
	sharedVolumeTeardownMu.RLock()
	defer sharedVolumeTeardownMu.RUnlock()
	sharedVolumeSnapshotMu.RLock()
	defer sharedVolumeSnapshotMu.RUnlock()
	if !claimSharedVolumePending(attachmentID) {
		return nil, fmt.Errorf("shared-volume attachment %s is already being attached or recovered", attachmentID)
	}
	defer releaseSharedVolumePending(attachmentID)
	attachmentLock := sharedVolumeAttachmentLock(attachmentID)
	attachmentLock.Lock()
	defer attachmentLock.Unlock()
	return attachSharedVolumeLocked(attachmentID, volumeID, orgID, sandboxID, mountPath, subpath, mode, c)
}

// attachSharedVolumeLocked is the lifecycle-critical half of attach.  The
// caller must hold sharedVolumeAttachmentLock(attachmentID), plus the normal
// work/teardown/snapshot admission guards.  It is intentionally shared with
// virtiofs remediation so detach -> unregister -> reattach is one generation
// rather than three independently interleavable operations.
func attachSharedVolumeLocked(attachmentID, volumeID, orgID, sandboxID, mountPath, subpath, mode string, c sharedVolumeConfig) (*sharedVolumeMount, error) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	if !ok || v == nil || v.apiSock == "" {
		vmsMu.Unlock()
		return nil, fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}
	epoch, apiSock, jailDir, cpu, ramMb := v.epoch, v.apiSock, v.jailDir, v.cpu, v.ramMb
	vmsMu.Unlock()
	if !waitForGuestReady(sandboxID, 10*time.Second) {
		return nil, fmt.Errorf("sandbox %s guest is not ready for shared-volume hot attach", sandboxID)
	}

	vmsMu.Lock()
	if live := vms[sandboxID]; live != nil {
		if existing := live.sharedVolumes[attachmentID]; existing != nil {
			vmsMu.Unlock()
			return existing, nil
		}
		for _, existing := range live.sharedVolumes {
			if existing.MountPath == mountPath {
				vmsMu.Unlock()
				return nil, fmt.Errorf("mount_path %s is already used by a shared-volume attachment", mountPath)
			}
		}
	}
	vmsMu.Unlock()

	occupied, err := sharedMountPathInUse(sandboxID, mountPath)
	if err != nil {
		return nil, err
	}
	if occupied {
		return nil, fmt.Errorf("mount_path %s is already mounted in the sandbox", mountPath)
	}
	if err := reserveSharedVolumeCacheBudget(attachmentID); err != nil {
		return nil, err
	}
	cacheBudgetHeld := true
	defer func() {
		if cacheBudgetHeld {
			releaseSharedVolumeCacheBudget(attachmentID)
		}
	}()

	base := sharedVolumeAttachmentDir(attachmentID)
	hostMount := filepath.Join(base, "mount")
	configPath := filepath.Join(base, "rclone.conf")
	socketPath := filepath.Join(jailDir, "shared-volume-"+sharedVolumeTag(attachmentID)+".sock")
	if err := os.MkdirAll(base, 0o700); err != nil {
		return nil, fmt.Errorf("create shared-volume attachment directory: %w", err)
	}
	if err := writeSharedVolumeRcloneConfig(configPath, c); err != nil {
		return nil, fmt.Errorf("write shared-volume credential config: %w", err)
	}
	m := &sharedVolumeMount{AttachmentID: attachmentID, VolumeID: volumeID, OrgID: orgID, SandboxID: sandboxID, MountPath: mountPath, Subpath: subpath, Mode: mode, Tag: sharedVolumeTag(attachmentID), Source: sharedVolumeSource(c, orgID, volumeID, subpath), HostMount: hostMount, ConfigPath: configPath, SocketPath: socketPath, Epoch: epoch, cleanupRequired: true, cleanupPhase: "assembling"}
	// Persist the credential-free cleanup record and attachment owner BEFORE a
	// child is spawned. Every later failure can now be retried by recovery; it
	// cannot strand a root-only rclone config/process outside all ownership.
	if err := writeSharedVolumeMeta(m); err != nil {
		_ = os.Remove(configPath)
		return nil, fmt.Errorf("persist shared-volume assembling metadata: %w", err)
	}
	publishSharedVolume(m)
	if err := startSharedVolumeFuse(m, c, m.Source, hostMount, configPath, mode == "ro", false); err != nil {
		rollbackSharedVolumeAttach(m, "rclone start rollback")
		return nil, err
	}
	if sharedVolumeShutdownStarted() {
		rollbackSharedVolumeAttach(m, "shutdown attach rollback")
		return nil, fmt.Errorf("host-agent is shutting down; shared-volume attachment %s was not published", attachmentID)
	}
	if err := validateOwnedSharedVolumeFuseForPublication(m); err != nil {
		rollbackSharedVolumeAttach(m, "rclone RC identity rollback")
		return nil, err
	}
	m.cleanupPhase = "rclone-ready"
	if err := writeSharedVolumeMeta(m); err != nil {
		rollbackSharedVolumeAttach(m, "rclone identity persistence rollback")
		return nil, fmt.Errorf("persist shared-volume rclone identity: %w", err)
	}
	virtiofsCmd, err := startSharedVolumeVirtiofsd(sandboxID, cpu, ramMb, hostMount, socketPath, base)
	if err != nil {
		rollbackSharedVolumeAttach(m, "virtiofsd start rollback")
		return nil, err
	}
	virtiofsPID, virtiofsStart, err := verifiedSharedVolumeVirtiofsIdentity(virtiofsCmd)
	if err != nil {
		rollbackSharedVolumeAttach(m, "virtiofsd identity unavailable rollback")
		return nil, err
	}
	m.virtiofsProcMu.Lock()
	m.VirtiofsCmd = virtiofsCmd
	m.VirtiofsPID, m.VirtiofsStart = virtiofsPID, virtiofsStart
	m.virtiofsProcMu.Unlock()
	// Identity is proven before handing the child to its sole long-lived Wait
	// owner, so recovery never receives an unsignalable pid=0 generation.
	startSharedVolumeVirtiofsdSupervisor(m, cpu, ramMb)
	m.cleanupPhase = "virtiofsd-ready"
	if err := writeSharedVolumeMeta(m); err != nil {
		rollbackSharedVolumeAttach(m, "virtiofsd identity persistence rollback")
		return nil, fmt.Errorf("persist shared-volume virtiofsd identity: %w", err)
	}
	// The supervisor waits for atomic publication, so an early exit cannot race
	// an unowned child during add-fs/guest mount.
	// add-fs can succeed while ch-remote times out. Persist its cleanup intent
	// before issuing it so that ambiguous replies never orphan a hotplug device.
	m.deviceMayExist = true
	m.cleanupPhase = "device-add-pending"
	if err := writeSharedVolumeMeta(m); err != nil {
		rollbackSharedVolumeAttach(m, "add-fs intent persistence rollback")
		return nil, fmt.Errorf("persist shared-volume add-fs intent: %w", err)
	}
	if out, err := chRemoteCtx(apiSock, 15*time.Second, "add-fs", sharedVolumeAddFSArg(m)); err != nil {
		rollbackSharedVolumeAttach(m, "add-fs rollback")
		return nil, fmt.Errorf("shared-volume add-fs: %w: %s", err, strings.TrimSpace(string(out)))
	}
	// The guest mount command may succeed even when its reply is lost. Mark the
	// record before issuing it so a crash/timeout takes the guest+CH cleanup
	// path rather than silently treating a writable mount as pre-guest state.
	m.guestMountMayExist = true
	m.cleanupPhase = "guest-mount-pending"
	if err := writeSharedVolumeMeta(m); err != nil {
		rollbackSharedVolumeAttach(m, "guest mount intent persistence rollback")
		return nil, fmt.Errorf("persist shared-volume guest mount intent: %w", err)
	}
	if err := mountSharedVolumeInGuest(sandboxID, mountPath, m.Tag, mode); err != nil {
		rollbackSharedVolumeAttach(m, "guest mount rollback")
		return nil, err
	}
	if sharedVolumeShutdownStarted() {
		rollbackSharedVolumeAttach(m, "shutdown post-guest rollback")
		return nil, fmt.Errorf("host-agent is shutting down; shared-volume attachment %s was not published", attachmentID)
	}
	vmsMu.Lock()
	live := vms[sandboxID]
	if live == nil || live.epoch != epoch {
		vmsMu.Unlock()
		rollbackSharedVolumeAttach(m, "epoch-change post-guest rollback")
		return nil, fmt.Errorf("sandbox restarted while shared volume was attaching")
	}
	m.cleanupRequired = false
	m.cleanupPhase = "attached"
	if err := writeSharedVolumeMeta(m); err != nil {
		vmsMu.Unlock()
		// The last durable record still says cleanup_required, so preserve it
		// and surface the rollback failure rather than returning an untracked
		// writable guest mount.
		m.cleanupRequired = true
		rollbackSharedVolumeAttach(m, "final metadata persistence rollback")
		return nil, fmt.Errorf("persist shared-volume attachment metadata: %w", err)
	}
	if live.sharedVolumes == nil {
		live.sharedVolumes = make(map[string]*sharedVolumeMount)
	}
	live.sharedVolumes[attachmentID] = m
	publishSharedVolume(m)
	m.publishOnce.Do(func() { close(m.published) })
	vmsMu.Unlock()
	cacheBudgetHeld = false
	log.Printf("[host-agent] shared-volume attachment %s mounted for sandbox %s at %s (%s)", attachmentID, sandboxID, mountPath, mode)
	return m, nil
}

func chRemoveSharedFS(apiSock string, m *sharedVolumeMount) error {
	out, err := chRemoteCtx(apiSock, 15*time.Second, "remove-device", sharedVolumeFSDeviceID(m))
	if err != nil && sharedVolumeFSDeviceAlreadyAbsent(string(out)) {
		// A successful pause/agent shutdown deliberately removes the device but
		// retains metadata for next-start reattach. Recovery must be able to
		// replay that metadata without treating an absent old hotplug as a hard
		// error (and without claiming a stale device is still live).
		return nil
	}
	return err
}

func sharedVolumeFSDeviceAlreadyAbsent(output string) bool {
	output = strings.ToLower(output)
	return strings.Contains(output, "not found") || strings.Contains(output, "no such device") ||
		strings.Contains(output, "unknown device") || strings.Contains(output, "does not exist") || strings.Contains(output, "not present")
}

func unregisterSharedVolume(m *sharedVolumeMount) {
	if m == nil {
		return
	}
	vmsMu.Lock()
	if v := vms[m.SandboxID]; v != nil && v.epoch == m.Epoch && v.sharedVolumes[m.AttachmentID] == m {
		delete(v.sharedVolumes, m.AttachmentID)
	}
	vmsMu.Unlock()
	clearActiveSharedVolume(m)
}

func sharedVolumeGuestWasDetached(m *sharedVolumeMount) bool {
	if m == nil {
		return false
	}
	m.cleanupMu.Lock()
	defer m.cleanupMu.Unlock()
	return m.guestDetached
}

func detachSharedVolumeMount(m *sharedVolumeMount, guestLive bool) error {
	if m == nil {
		return nil
	}
	attachmentLock := sharedVolumeAttachmentLock(m.AttachmentID)
	attachmentLock.Lock()
	defer attachmentLock.Unlock()
	return detachSharedVolumeMountLocked(m, guestLive)
}

// detachSharedVolumeMountLocked is for attach rollback only: attach already
// holds the attachment-ID lock from its assembling record through publication.
func detachSharedVolumeMountLocked(m *sharedVolumeMount, guestLive bool) error {
	if m == nil {
		return nil
	}
	m.cleanupMu.Lock()
	defer m.cleanupMu.Unlock()
	if m.drained {
		return nil
	}
	m.draining = true
	defer func() { m.draining = false }()
	if guestLive && m.guestMountMayExist && !m.guestDetached {
		vmsMu.Lock()
		v := vms[m.SandboxID]
		originalEpochLive := false
		if v != nil && v.epoch == m.Epoch {
			if current := v.sharedVolumes[m.AttachmentID]; current == nil || current == m {
				originalEpochLive = true
			}
		}
		vmsMu.Unlock()
		if !originalEpochLive {
			return fmt.Errorf("shared-volume attachment %s is no longer attached to its original VM epoch; refusing to touch a replacement guest", m.AttachmentID)
		}
		mountID, mounted, err := sharedVolumeGuestMountID(m.SandboxID, m.MountPath)
		if err != nil {
			return err
		}
		if mounted {
			if m.guestMountID != "" && m.guestMountID != mountID {
				return fmt.Errorf("guest shared-volume mount identity changed from %s to %s; refusing ambiguous detach", m.guestMountID, mountID)
			}
			deviceID, err := sharedVolumeGuestMountDeviceID(m.SandboxID, m.MountPath)
			if err != nil {
				return err
			}
			if m.guestDeviceID != "" && m.guestDeviceID != deviceID {
				return fmt.Errorf("guest shared-volume device identity changed from %s to %s; refusing ambiguous detach", m.guestDeviceID, deviceID)
			}
			m.guestMountID = mountID
			m.guestDeviceID = deviceID
			m.cleanupPhase = "guest-unmount-fenced"
			if err := writeSharedVolumeMeta(m); err != nil {
				return fmt.Errorf("persist shared-volume guest mount/device identity: %w", err)
			}
		} else if m.guestMountID == "" || m.guestDeviceID == "" {
			// Without the pre-unmount mount/device identity there is no safe way to prove that
			// an already-detached guest descriptor has finished writing.
			return fmt.Errorf("guest shared-volume mount is absent without persisted mount/device identity; preserving backend")
		}
		// A normal (not lazy) guest unmount is the fence between a running guest
		// and the host FUSE cache.  If it fails, leave every backend alive and
		// return an observable error; disconnecting rclone here would turn open
		// file handles into EIO and can lose the final write-back window.
		if mounted {
			guestDrain := "sync; sync; umount " + shellQuote(m.MountPath)
			r, execErr := guestExec(m.SandboxID, []string{"sh", "-c", guestDrain}, 15*time.Second)
			if execErr != nil {
				// A lost reply is ambiguous. Probe only mount metadata: if the old
				// identity is absent, continue with its already-persisted fd fence;
				// otherwise preserve the live mount and surface the transport error.
				_, stillMounted, probeErr := sharedVolumeGuestMountID(m.SandboxID, m.MountPath)
				if probeErr != nil || stillMounted {
					return fmt.Errorf("guest shared-volume unmount: %w", execErr)
				}
			} else if rm, ok := r.(map[string]any); ok && exitCodeOf(rm) != 0 {
				return fmt.Errorf("guest shared-volume unmount failed (exit=%d): %s", exitCodeOf(rm), strings.TrimSpace(asString(rm["stderr"])))
			}
		}
		// From this point the guest no longer has the mount, even if the
		// following remove-device or rclone drain fails. Keep that fact in the
		// in-memory lifecycle so pause rollback can re-add the still-running
		// backend instead of unregistering it and silently losing the mount.
		m.guestDetached = true
		m.guestMountMayExist = false
		m.cleanupPhase = "guest-unmounted"
		if err := writeSharedVolumeMeta(m); err != nil {
			return fmt.Errorf("persist shared-volume guest-unmounted state: %w", err)
		}
	}
	if guestLive && m.deviceMayExist {
		if m.guestDetached {
			if !validSharedVolumeGuestMountID(m.guestMountID) || !validSharedVolumeGuestDeviceID(m.guestDeviceID) {
				return fmt.Errorf("detached guest shared-volume has no valid mount/device identity; preserving backend")
			}
			// umount prevents new opens, but existing descriptors remain writable.
			// Wait on their kernel filesystem device identity across every guest mount
			// namespace before disconnecting virtio-fs;
			// the rclone queue drain below then proves final bytes reached S3.
			if err := waitForSharedVolumeGuestOpenFiles(m.SandboxID, m.guestMountID, m.guestDeviceID, sharedVolumeOpenFileDrainTimeout); err != nil {
				return fmt.Errorf("wait for guest open files before shared-volume detach: %w", err)
			}
		}
		vmsMu.Lock()
		v := vms[m.SandboxID]
		apiSock := ""
		if v != nil && v.epoch == m.Epoch {
			if current := v.sharedVolumes[m.AttachmentID]; current == nil || current == m {
				apiSock = v.apiSock
			}
		}
		vmsMu.Unlock()
		if apiSock == "" {
			return fmt.Errorf("shared-volume attachment %s device cleanup lost original VM epoch", m.AttachmentID)
		}
		markSharedVolumeVirtiofsdDisconnecting(m)
		if err := chRemoveSharedFS(apiSock, m); err != nil {
			return fmt.Errorf("shared-volume remove-fs: %w", err)
		}
		m.deviceMayExist = false
		m.cleanupPhase = "device-removed"
		if err := writeSharedVolumeMeta(m); err != nil {
			return fmt.Errorf("persist shared-volume device-removed state: %w", err)
		}
	}
	if err := drainSharedVolumeHost(m); err != nil {
		return err
	}
	m.drained = true
	m.cleanupPhase = "drained"
	if err := writeSharedVolumeMeta(m); err != nil {
		return fmt.Errorf("persist shared-volume drained phase: %w", err)
	}
	return nil
}

// restartSharedVolumeVirtiofsdForRollbackLocked recreates the transport only
// after a drain reached stopSharedVolumeVirtiofsd and later failed while
// unmounting FUSE.  The host rclone mount remains live in that failure shape;
// a fresh vhost-user listener is enough to put the guest back exactly where it
// was before an explicit detach reported failure.  The caller owns the
// attachment lifecycle lock and the previous supervisor must already be done.
func restartSharedVolumeVirtiofsdForRollbackLocked(m *sharedVolumeMount, cpu, ramMb int) error {
	if m == nil {
		return fmt.Errorf("shared-volume rollback has no attachment")
	}
	m.virtiofsProcMu.Lock()
	if sharedVolumeRecordedProcessAlive(m.VirtiofsPID, m.VirtiofsStart) {
		m.virtiofsProcMu.Unlock()
		return nil
	}
	done := m.virtiofsDone
	if done != nil {
		select {
		case <-done:
		default:
			m.virtiofsProcMu.Unlock()
			return fmt.Errorf("shared-volume virtiofsd is still reaping; cannot safely replace it")
		}
	}
	// The old supervisor is reaped.  Its stop channel and completion channel
	// describe that old child only, so a rollback must never inherit them.
	m.VirtiofsCmd = nil
	m.VirtiofsPID, m.VirtiofsStart = 0, 0
	m.virtiofsStop = nil
	m.virtiofsDone = nil
	m.virtiofsStopOnce = sync.Once{}
	m.degradeOnce = sync.Once{}
	m.virtiofsProcMu.Unlock()

	cmd, err := startSharedVolumeVirtiofsd(m.SandboxID, cpu, ramMb, m.HostMount, m.SocketPath, filepath.Dir(m.HostMount))
	if err != nil {
		return fmt.Errorf("restart shared-volume virtiofsd for rollback: %w", err)
	}
	pid, start, err := verifiedSharedVolumeVirtiofsIdentity(cmd)
	if err != nil {
		return fmt.Errorf("restart shared-volume virtiofsd for rollback: %w", err)
	}
	m.virtiofsProcMu.Lock()
	m.VirtiofsCmd = cmd
	m.VirtiofsPID, m.VirtiofsStart = pid, start
	m.virtiofsProcMu.Unlock()
	startSharedVolumeVirtiofsdSupervisor(m, cpu, ramMb)
	// This attachment was already published.  The new supervisor must not wait
	// on the first attach's publishOnce edge before it can reap this child.
	close(m.published)
	if err := writeSharedVolumeVirtiofsProcessMeta(m); err != nil {
		_ = stopSharedVolumeVirtiofsd(m)
		return fmt.Errorf("persist rollback virtiofsd identity: %w", err)
	}
	return nil
}

// restoreSharedVolumeAfterFailedPause repairs the only dangerous partial
// quiesce shape: guest unmount/remove-device completed, but the host rclone
// drain failed and therefore intentionally left the FUSE + virtiofsd backends
// alive. Re-add the same live backend rather than terminating a dirty cache or
// leaving the control plane believing an attached guest mount still exists.
func restoreSharedVolumeAfterFailedPause(m *sharedVolumeMount) error {
	if m == nil {
		return nil
	}
	attachmentLock := sharedVolumeAttachmentLock(m.AttachmentID)
	attachmentLock.Lock()
	defer attachmentLock.Unlock()
	return restoreSharedVolumeAfterFailedPauseLocked(m)
}

// restoreSharedVolumeAfterFailedPauseLocked is the rollback half of a failed
// guest-first detach.  Keeping it under the attachment lifecycle lock is what
// lets explicit detach report failure while the control plane still correctly
// considers the attachment mounted: no concurrent remediation can publish a
// second generation in between the failed drain and this guest remount.
func restoreSharedVolumeAfterFailedPauseLocked(m *sharedVolumeMount) error {
	if m == nil {
		return nil
	}
	m.cleanupMu.Lock()
	defer m.cleanupMu.Unlock()
	if !m.guestDetached {
		return nil
	}
	// A detach fence suppresses expected remove-device disconnect recovery. The
	// caller is now rolling that detach back, so restore normal supervisor
	// semantics before deciding whether its daemon must be recreated.
	restoreSharedVolumeVirtiofsdSupervision(m)
	fail := func(operation string, cause error) error {
		m.cleanupPhase = "pause-rollback-failed"
		if metaErr := writeSharedVolumeMeta(m); metaErr != nil {
			return fmt.Errorf("shared-volume attachment %s pause rollback %s: %w; also failed to persist degraded state: %v", m.AttachmentID, operation, cause, metaErr)
		}
		return fmt.Errorf("shared-volume attachment %s pause rollback %s: %w; attachment remains guest-detached and degraded", m.AttachmentID, operation, cause)
	}
	if m.drained {
		return fail("after complete drain", fmt.Errorf("fresh reattach is required"))
	}
	vmsMu.Lock()
	v := vms[m.SandboxID]
	apiSock := ""
	cpu, ramMb := 0, 0
	if v != nil && v.epoch == m.Epoch && v.sharedVolumes[m.AttachmentID] == m {
		apiSock = v.apiSock
		cpu, ramMb = v.cpu, v.ramMb
	}
	vmsMu.Unlock()
	if apiSock == "" {
		return fail("lost VM ownership", fmt.Errorf("original sandbox epoch is not live"))
	}
	_, _, mounted, err := sharedVolumeMountState(m.HostMount)
	if err != nil {
		return fail("live rclone check", fmt.Errorf("cannot inspect rclone mount: %w", err))
	}
	if !mounted {
		return fail("live rclone check", fmt.Errorf("no rclone mount"))
	}
	identityCtx, identityCancel := context.WithTimeout(context.Background(), 2*time.Second)
	identityErr := verifySharedVolumeRCIdentity(identityCtx, m)
	identityCancel()
	if identityErr != nil {
		return fail("rclone identity check", identityErr)
	}
	m.virtiofsProcMu.Lock()
	vfsPID, vfsStart := m.VirtiofsPID, m.VirtiofsStart
	m.virtiofsProcMu.Unlock()
	if !sharedVolumeRecordedProcessAlive(vfsPID, vfsStart) {
		if err := restartSharedVolumeVirtiofsdForRollbackLocked(m, cpu, ramMb); err != nil {
			return fail("restart virtiofsd", err)
		}
	}
	// The remove-device reply may have been lost. Establish an absent device
	// before hot-adding the existing socket so an old tag cannot collide.
	if m.deviceMayExist {
		// If remove-device itself returned an ambiguous error, the old device may
		// still be live. Prefer restoring the just-unmounted guest directly before
		// touching that known-good backend; this avoids turning a transient CH API
		// failure into an unnecessary CP-attached/guest-detached degraded state.
		script := "mkdir -p -- " + shellQuote(m.MountPath) + " && mount -t virtiofs " + shellQuote(m.Tag) + " " + shellQuote(m.MountPath)
		if m.Mode == "ro" {
			script = "mkdir -p -- " + shellQuote(m.MountPath) + " && mount -t virtiofs -o ro " + shellQuote(m.Tag) + " " + shellQuote(m.MountPath)
		}
		if r, err := guestExec(m.SandboxID, []string{"sh", "-c", script}, 15*time.Second); err == nil {
			if rm, ok := r.(map[string]any); ok && exitCodeOf(rm) == 0 {
				m.guestDetached = false
				m.guestMountID = ""
				m.guestDeviceID = ""
				m.guestMountMayExist = true
				m.cleanupRequired = false
				m.cleanupPhase = "attached"
				if err := writeSharedVolumeMeta(m); err != nil {
					return fail("persist direct guest remount", err)
				}
				return nil
			}
		}
		markSharedVolumeVirtiofsdDisconnecting(m)
		if err := chRemoveSharedFS(apiSock, m); err != nil {
			return fail("remove stale device", err)
		}
		m.deviceMayExist = false
	}
	// CH has either just dropped the old client or a prior remove reply was
	// ambiguous. Start a known-fresh single-client virtiofsd before re-adding;
	// otherwise an old daemon can exit asynchronously after add-fs and leave the
	// replacement guest mount attached to a dead transport.
	if err := stopSharedVolumeVirtiofsd(m); err != nil {
		return fail("stop stale virtiofsd", err)
	}
	if err := restartSharedVolumeVirtiofsdForRollbackLocked(m, cpu, ramMb); err != nil {
		return fail("restart virtiofsd", err)
	}
	m.deviceMayExist = true
	m.guestMountMayExist = true
	m.cleanupPhase = "pause-rollback-device-add-pending"
	if err := writeSharedVolumeMeta(m); err != nil {
		return fail("persist device-add intent", err)
	}
	if out, err := chRemoteCtx(apiSock, 15*time.Second, "add-fs", sharedVolumeAddFSArg(m)); err != nil {
		return fail("add-fs", fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out))))
	}
	script := "mkdir -p -- " + shellQuote(m.MountPath) + " && mount -t virtiofs " + shellQuote(m.Tag) + " " + shellQuote(m.MountPath)
	if m.Mode == "ro" {
		script = "mkdir -p -- " + shellQuote(m.MountPath) + " && mount -t virtiofs -o ro " + shellQuote(m.Tag) + " " + shellQuote(m.MountPath)
	}
	r, err := guestExec(m.SandboxID, []string{"sh", "-c", script}, 15*time.Second)
	if err != nil {
		return fail("guest mount", err)
	}
	if rm, ok := r.(map[string]any); ok && exitCodeOf(rm) != 0 {
		return fail("guest mount", fmt.Errorf("exit=%d: %s", exitCodeOf(rm), strings.TrimSpace(asString(rm["stderr"]))))
	}
	m.guestDetached = false
	m.guestMountID = ""
	m.guestDeviceID = ""
	m.guestMountMayExist = true
	m.cleanupRequired = false
	m.cleanupPhase = "attached"
	if err := writeSharedVolumeMeta(m); err != nil {
		return fail("persist completion", err)
	}
	return nil
}

// sharedVolumeCurrentAndAttachedLocked verifies that the supervisor still owns
// the registry generation it observed before scheduling remediation.  The
// caller must hold the attachment-ID lifecycle lock; VM and cleanup state are
// sampled without holding both locks at once because detach takes cleanupMu
// before consulting the VM registry.
func sharedVolumeCurrentAndAttachedLocked(m *sharedVolumeMount) bool {
	if m == nil {
		return false
	}
	vmsMu.Lock()
	v := vms[m.SandboxID]
	current := v != nil && v.epoch == m.Epoch && v.sharedVolumes[m.AttachmentID] == m
	vmsMu.Unlock()
	if !current {
		return false
	}
	m.cleanupMu.Lock()
	deleting := m.cleanupRequired || m.drained || m.guestDetached
	m.cleanupMu.Unlock()
	return !deleting
}

// drainLegacyReadWriteSharedVolumeLocked permanently retires an RW attachment
// discovered by recovery or supervisor remediation. The caller owns the
// attachment lifecycle lock. In particular, this helper has no rollback or
// reattach path: an incomplete drain remains durable cleanup debt for retry.
func drainLegacyReadWriteSharedVolumeLocked(m *sharedVolumeMount, guestLive bool) error {
	if m == nil {
		return nil
	}
	if err := detachSharedVolumeMountLocked(m, guestLive); err != nil {
		return fmt.Errorf("drain disabled read-write shared-volume attachment %s: %w", m.AttachmentID, err)
	}
	unregisterSharedVolume(m)
	if err := removeSharedVolumeAttachmentDir(m.AttachmentID); err != nil {
		return fmt.Errorf("remove disabled read-write shared-volume attachment %s: %w", m.AttachmentID, err)
	}
	return nil
}

// remediateSharedVolumeGuestSession is intentionally asynchronous from the
// supervisor's Wait loop. A new vhost-user listener lets CH survive the brief
// disconnect, but virtio-fs does not guarantee that an existing guest mount
// reconnects without EIO. Remove the old device/mount and attach a new one on
// the same sandbox epoch; failed drains preserve metadata and cache for retry.
func remediateSharedVolumeGuestSession(m *sharedVolumeMount) {
	if m == nil {
		return
	}
	if !beginSharedVolumeWork() {
		return
	}
	defer sharedVolumeWork.Done()
	sharedVolumeTeardownMu.RLock()
	defer sharedVolumeTeardownMu.RUnlock()
	sharedVolumeSnapshotMu.RLock()
	defer sharedVolumeSnapshotMu.RUnlock()
	if !claimSharedVolumePending(m.AttachmentID) {
		return
	}
	defer releaseSharedVolumePending(m.AttachmentID)

	attachmentLock := sharedVolumeAttachmentLock(m.AttachmentID)
	attachmentLock.Lock()
	defer attachmentLock.Unlock()
	// An explicit detach may have been queued while virtiofsd was exiting. It
	// must win: never recreate an attachment once its cleanup tombstone is
	// durable or its old generation has left the VM registry.
	if !sharedVolumeCurrentAndAttachedLocked(m) {
		return
	}
	if m.Mode == "rw" {
		if err := drainLegacyReadWriteSharedVolumeLocked(m, true); err != nil {
			reportSharedVolumeCleanupError(m, "disabled read-write virtiofsd remediation drain", err)
		}
		return
	}
	if err := detachSharedVolumeMountLocked(m, true); err != nil {
		if sharedVolumeGuestWasDetached(m) {
			if rollbackErr := restoreSharedVolumeAfterFailedPauseLocked(m); rollbackErr != nil {
				reportSharedVolumeCleanupError(m, "virtiofsd degraded guest remount rollback", rollbackErr)
			}
		}
		reportSharedVolumeCleanupError(m, "virtiofsd degraded guest remount", err)
		return
	}
	unregisterSharedVolume(m)
	c, err := sharedVolumeConfigFromEnv()
	if err != nil {
		reportSharedVolumeCleanupError(m, "virtiofsd guest remount configuration", err)
		return
	}
	if _, err := attachSharedVolumeLocked(m.AttachmentID, m.VolumeID, m.OrgID, m.SandboxID, m.MountPath, m.Subpath, m.Mode, c); err != nil {
		reportSharedVolumeCleanupError(m, "virtiofsd guest remount attach", err)
	}
}

func detachSharedVolume(attachmentID, sandboxID, mountPath string) error {
	if err := validateSharedID("attachment_id", attachmentID); err != nil {
		return err
	}
	if err := validateSharedID("sandbox_id", sandboxID); err != nil {
		return err
	}
	if err := validateSharedMountPath(mountPath); err != nil {
		return err
	}
	attachmentLock := sharedVolumeAttachmentLock(attachmentID)
	attachmentLock.Lock()
	defer attachmentLock.Unlock()
	return detachSharedVolumeLocked(attachmentID, sandboxID, mountPath)
}

// detachSharedVolumeLocked re-looks up the active mount after acquiring the
// attachment lifecycle lock.  An old registry pointer is never safe to drain:
// the virtiofs supervisor can replace it after an unexpected disconnect.
func detachSharedVolumeLocked(attachmentID, sandboxID, mountPath string) error {
	vmsMu.Lock()
	v := vms[sandboxID]
	if v == nil {
		vmsMu.Unlock()
		return fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}
	m := v.sharedVolumes[attachmentID]
	if m == nil {
		jailDir, epoch := v.jailDir, v.epoch
		vmsMu.Unlock()
		// A prior attempt may have removed the guest device successfully but
		// failed the host rclone drain. Its metadata is intentionally retained;
		// finish that drain here instead of reporting a false idempotent detach.
		meta, err := readSharedVolumeMeta(sharedVolumeMetaPath(attachmentID))
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return fmt.Errorf("read detached shared-volume metadata: %w", err)
		}
		if meta.SandboxID != sandboxID || meta.MountPath != mountPath {
			return fmt.Errorf("attachment %s does not use mount_path %s", attachmentID, mountPath)
		}
		stale := sharedVolumeMountFromMeta(meta, sharedVolumeAttachmentDir(attachmentID), jailDir, epoch)
		if err := markSharedVolumeCleanupRequired(stale); err != nil {
			return err
		}
		if err := detachSharedVolumeMountLocked(stale, false); err != nil {
			reportSharedVolumeCleanupError(stale, "explicit detach retry", err)
			return err
		}
		if removeErr := removeSharedVolumeAttachmentDir(attachmentID); removeErr != nil {
			return removeErr
		}
		return nil
	} // idempotent command delivery
	if m.MountPath != mountPath {
		vmsMu.Unlock()
		return fmt.Errorf("attachment %s does not use mount_path %s", attachmentID, mountPath)
	}
	vmsMu.Unlock()
	if err := markSharedVolumeCleanupRequired(m); err != nil {
		return err
	}
	if err := detachSharedVolumeMountLocked(m, true); err != nil {
		// Guest removal happens before the host VFS drain.  Returning this error
		// with the CP row still attached used to unregister the mount and leave a
		// split-brain state (CP says attached, guest has no device).  Restore the
		// same backend before reporting failure, under the very same attachment
		// generation lock.  If rollback itself fails, retain the registry and
		// cleanup debt for an explicit retry rather than claiming a successful
		// detach or racing a replacement mount.
		if sharedVolumeGuestWasDetached(m) {
			if rollbackErr := restoreSharedVolumeAfterFailedPauseLocked(m); rollbackErr != nil {
				reportSharedVolumeCleanupError(m, "explicit detach rollback", rollbackErr)
				return fmt.Errorf("shared-volume detach failed after guest removal: %w; guest remount rollback also failed: %v", err, rollbackErr)
			}
		}
		reportSharedVolumeCleanupError(m, "explicit detach", err)
		return err
	}
	unregisterSharedVolume(m)
	if removeErr := removeSharedVolumeAttachmentDir(attachmentID); removeErr != nil {
		return removeErr
	}
	return nil
}

func cleanupSharedVolumesForTeardown(v *vmEntry) {
	if v == nil {
		return
	}
	for _, m := range v.sharedVolumes {
		if err := detachSharedVolumeMount(m, false); err != nil {
			reportSharedVolumeCleanupError(m, "VM teardown", err)
			continue
		}
		clearActiveSharedVolume(m)
	}
}

// quiesceSharedVolumesForPause removes every hot-plugged shared device before
// Cloud Hypervisor snapshots RAM. The attachment metadata intentionally stays:
// the next start recreates a fresh rclone + virtiofsd + guest mount instead of
// restoring a stale vhost-user session captured in the stop snapshot.
func quiesceSharedVolumesForPause(sandboxID string, v *vmEntry) error {
	if v == nil {
		return nil
	}
	vmsMu.Lock()
	current := vms[sandboxID]
	if current != v || current.epoch != v.epoch {
		vmsMu.Unlock()
		return fmt.Errorf("shared-volume pause quiesce lost sandbox %s ownership", sandboxID)
	}
	mounts := make([]*sharedVolumeMount, 0, len(v.sharedVolumes))
	for _, m := range v.sharedVolumes {
		mounts = append(mounts, m)
	}
	vmsMu.Unlock()

	for _, m := range mounts {
		if !claimSharedVolumePending(m.AttachmentID) {
			return fmt.Errorf("shared-volume attachment %s is changing while pause requested; refusing a stale snapshot", m.AttachmentID)
		}
		err := detachSharedVolumeMount(m, true)
		if err != nil {
			// Keep a partially-detached mount registered. Its live rclone and
			// virtiofsd are the only safe rollback backend while a VFS drain has
			// failed; unregistering here made recovery skip it and left a running
			// sandbox with its control-plane attachment but no guest mount.
			releaseSharedVolumePending(m.AttachmentID)
			return fmt.Errorf("shared-volume attachment %s pause quiesce: %w", m.AttachmentID, err)
		}
		unregisterSharedVolume(m)
		releaseSharedVolumePending(m.AttachmentID)
	}
	return nil
}

func reattachQuiescedSharedVolumes(sandboxID string, v *vmEntry, phase string) error {
	if v == nil {
		return nil
	}
	log.Printf("[host-agent] sandbox %s: %s; reattaching quiesced shared volumes", sandboxID, phase)
	// A failed drain leaves its FUSE and virtiofsd intentionally alive. Restore
	// those partial entries first; recoverSharedVolumesForSandbox handles the
	// fully drained/unregistered entries with a fresh session afterwards.
	vmsMu.Lock()
	current := vms[sandboxID]
	candidates := make([]*sharedVolumeMount, 0)
	if current == v && current.epoch == v.epoch {
		for _, m := range current.sharedVolumes {
			candidates = append(candidates, m)
		}
	}
	vmsMu.Unlock()
	partial := make([]*sharedVolumeMount, 0, len(candidates))
	for _, m := range candidates {
		if sharedVolumeGuestWasDetached(m) {
			partial = append(partial, m)
		}
	}
	var rollbackErr error
	for _, m := range partial {
		if err := restoreSharedVolumeAfterFailedPause(m); err != nil {
			reportSharedVolumeCleanupError(m, "pause rollback guest remount", err)
			rollbackErr = fmt.Errorf("attachment %s remains degraded after pause rollback: %w", m.AttachmentID, err)
		}
	}
	if err := recoverSharedVolumesForSandbox(sandboxID); err != nil {
		if rollbackErr != nil {
			return fmt.Errorf("%v; fresh reattach: %w", rollbackErr, err)
		}
		return err
	}
	return rollbackErr
}

// recoverSharedVolumes replays persisted attachment metadata after VM recovery.
// We first remove the old hotplug device/mount best-effort: a systemd restart
// may have killed the backend while CH and its stale device survived. Replaying
// against a fresh backend is safer than claiming the old FUSE session survived.
func recoverSharedVolumes() {
	retrySharedVolumeCleanupDebt()
	recoverSharedVolumesForSandbox("")
}

// retrySharedVolumeCleanupDebt is the bounded host-side reaper for records
// left by an ambiguous attach. It never touches a sandbox with a live CH; once
// confirmed absent, it retries the same rclone drain and only then removes the
// root-only config/cache directory.
func retrySharedVolumeCleanupDebt() {
	root := filepath.Join(dataRoot, "shared-volumes", "attachments")
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		meta, err := readSharedVolumeMeta(filepath.Join(root, entry.Name(), "attachment.json"))
		if err != nil || !meta.CleanupRequired {
			continue
		}
		vmsMu.Lock()
		live := vms[meta.SandboxID]
		vmsMu.Unlock()
		if live != nil || findCHPidForSock(filepath.Join(dataRoot, "vms", meta.SandboxID, "api.sock")) > 0 {
			continue
		}
		if !claimSharedVolumePending(meta.AttachmentID) {
			continue
		}
		m := sharedVolumeMountFromMeta(meta, filepath.Join(root, entry.Name()), filepath.Join(dataRoot, "vms", meta.SandboxID), 0)
		if err := detachSharedVolumeMount(m, false); err != nil {
			reportSharedVolumeCleanupError(m, "periodic attach cleanup debt", err)
			releaseSharedVolumePending(meta.AttachmentID)
			continue
		}
		clearActiveSharedVolume(m)
		if err := removeSharedVolumeAttachmentDir(meta.AttachmentID); err != nil {
			log.Printf("[host-agent] shared-volume cleanup debt: remove %s: %v", meta.AttachmentID, err)
		}
		releaseSharedVolumePending(meta.AttachmentID)
	}
}

func sharedVolumeCleanupDebtLoop(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			retrySharedVolumeCleanupDebt()
		}
	}
}

// recoverSharedVolumesForSandbox is also used after a normal stop/start. An
// empty sandboxID means host-agent boot recovery; otherwise it replays just
// that sandbox's persisted attachments before the command reports it running.
func recoverSharedVolumesForSandbox(sandboxID string) error {
	root := filepath.Join(dataRoot, "shared-volumes", "attachments")
	entries, err := os.ReadDir(root)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var recoveryErr error
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		meta, err := readSharedVolumeMeta(filepath.Join(root, entry.Name(), "attachment.json"))
		if err != nil {
			log.Printf("[host-agent] shared-volume recovery: skip malformed attachment metadata %s: %v", entry.Name(), err)
			continue
		}
		if sandboxID != "" && meta.SandboxID != sandboxID {
			continue
		}
		vmsMu.Lock()
		v := vms[meta.SandboxID]
		if v != nil {
			// Copy the only fields recovery needs while the registry lock is
			// held; no guest/FUSE I/O is allowed under vmsMu.
			v = &vmEntry{apiSock: v.apiSock, jailDir: v.jailDir, epoch: v.epoch}
		}
		vmsMu.Unlock()
		// RW mounts are disabled until every mounted byte is admitted through a
		// quota-aware gateway. Retire legacy persisted sessions even when their VM
		// is no longer registered: rclone/FUSE processes may have survived the
		// agent restart and must not be mistaken for harmless stopped metadata.
		if meta.Mode == "rw" {
			if !claimSharedVolumePending(meta.AttachmentID) {
				recoveryErr = fmt.Errorf("attachment %s recovery is already in progress", meta.AttachmentID)
				continue
			}
			attachmentLock := sharedVolumeAttachmentLock(meta.AttachmentID)
			attachmentLock.Lock()
			jailDir := filepath.Join(dataRoot, "vms", meta.SandboxID)
			epoch := uint64(0)
			if v != nil {
				jailDir, epoch = v.jailDir, v.epoch
			}
			legacy := sharedVolumeMountFromMeta(meta, filepath.Join(root, entry.Name()), jailDir, epoch)
			guestLive := v != nil && (meta.GuestMountMayExist || meta.DeviceMayExist)
			if owner, active := activeSharedVolume(meta.AttachmentID); active {
				legacy = owner.mount
				guestLive = v != nil && activeSharedVolumeOwns(owner, meta.SandboxID, v.epoch)
			}
			err := drainLegacyReadWriteSharedVolumeLocked(legacy, guestLive)
			attachmentLock.Unlock()
			releaseSharedVolumePending(meta.AttachmentID)
			if err != nil {
				reportSharedVolumeCleanupError(legacy, "disabled read-write recovery drain", err)
				recoveryErr = err
			} else {
				log.Printf("[host-agent] shared-volume recovery: disabled read-write attachment %s drained", meta.AttachmentID)
			}
			continue
		}
		if v == nil || v.apiSock == "" {
			continue
		} // stopped/deleted sandbox; CP reconciliation owns its record
		if !claimSharedVolumePending(meta.AttachmentID) {
			recoveryErr = fmt.Errorf("attachment %s recovery is already in progress", meta.AttachmentID)
			continue // attach/recovery for this exact attachment is already serialized
		}
		// An active mount only wins this recovery race when it belongs to the
		// same currently-registered VM epoch. A failed old-epoch drain is stale
		// plumbing, not authority to skip the new guest's reattach.
		if owner, active := activeSharedVolume(meta.AttachmentID); active {
			vmsMu.Lock()
			current := vms[meta.SandboxID]
			currentOwns := current != nil && activeSharedVolumeOwns(owner, meta.SandboxID, current.epoch) && current.sharedVolumes[meta.AttachmentID] == owner.mount
			vmsMu.Unlock()
			if currentOwns {
				releaseSharedVolumePending(meta.AttachmentID)
				continue
			}
			if err := detachSharedVolumeMount(owner.mount, false); err != nil {
				reportSharedVolumeCleanupError(owner.mount, "recovery stale active cleanup", err)
				recoveryErr = err
				releaseSharedVolumePending(meta.AttachmentID)
				continue
			}
			clearActiveSharedVolume(owner.mount)
		}
		if meta.CleanupRequired {
			// This was an assembling/ambiguous attach, not a durable attachment
			// the next boot should mount. Drain it first and only remove its
			// credential/config directory after the rclone RC barrier succeeds.
			debt := sharedVolumeMountFromMeta(meta, filepath.Join(root, entry.Name()), v.jailDir, v.epoch)
			if err := detachSharedVolumeMount(debt, meta.GuestMountMayExist || meta.DeviceMayExist); err != nil {
				reportSharedVolumeCleanupError(debt, "recovery attach cleanup debt", err)
				recoveryErr = err
				releaseSharedVolumePending(meta.AttachmentID)
				continue
			}
			clearActiveSharedVolume(debt)
			if err := removeSharedVolumeAttachmentDir(meta.AttachmentID); err != nil {
				log.Printf("[host-agent] shared-volume recovery: remove cleaned attach debt %s: %v", meta.AttachmentID, err)
			}
			releaseSharedVolumePending(meta.AttachmentID)
			continue
		}
		// All operations are bounded and best-effort. A failure leaves a clear
		// retryable log and the command reconciler can re-send the attachment.
		// On a host-agent restart the old guest mount/device may still exist, so
		// remove it before creating a new virtio-fs session; a restored snapshot
		// never inherits a live vhost-user socket.
		stale := sharedVolumeMountFromMeta(meta, filepath.Join(root, entry.Name()), v.jailDir, v.epoch)
		if err := detachSharedVolumeMount(stale, true); err != nil {
			reportSharedVolumeCleanupError(stale, "recovery stale cleanup", err)
			recoveryErr = err
			releaseSharedVolumePending(meta.AttachmentID)
			continue // never replace a mount whose acknowledged writes did not drain
		}
		releaseSharedVolumePending(meta.AttachmentID)
		if _, err := attachSharedVolume(meta.AttachmentID, meta.VolumeID, meta.OrgID, meta.SandboxID, meta.MountPath, meta.Subpath, meta.Mode); err != nil {
			log.Printf("[host-agent] shared-volume recovery: attachment %s will need retry: %v", meta.AttachmentID, err)
			recoveryErr = err
		} else {
			log.Printf("[host-agent] shared-volume recovery: attachment %s remounted", meta.AttachmentID)
		}
	}
	return recoveryErr
}

func sharedVolumeMountFromMeta(meta sharedVolumeAttachmentMeta, attachmentDir, jailDir string, epoch uint64) *sharedVolumeMount {
	return &sharedVolumeMount{
		AttachmentID: meta.AttachmentID, VolumeID: meta.VolumeID, OrgID: meta.OrgID, SandboxID: meta.SandboxID,
		MountPath: meta.MountPath, Subpath: meta.Subpath, Mode: meta.Mode, Tag: sharedVolumeTag(meta.AttachmentID),
		HostMount: filepath.Join(attachmentDir, "mount"), ConfigPath: filepath.Join(attachmentDir, "rclone.conf"),
		SocketPath: filepath.Join(jailDir, "shared-volume-"+sharedVolumeTag(meta.AttachmentID)+".sock"), Epoch: epoch,
		FusePID: meta.FusePID, FuseStart: meta.FuseStart, VirtiofsPID: meta.VirtiofsPID, VirtiofsStart: meta.VirtiofsStart,
		RCAddr:          meta.RCAddr,
		cleanupRequired: meta.CleanupRequired, cleanupPhase: meta.CleanupPhase,
		deviceMayExist: meta.DeviceMayExist, guestMountMayExist: meta.GuestMountMayExist,
		guestDetached: meta.GuestDetached || meta.CleanupPhase == "guest-unmounted" || meta.CleanupPhase == "device-removed",
		guestMountID:  meta.GuestMountID, guestDeviceID: meta.GuestDeviceID,
	}
}

// cleanupSharedVolumesForSandboxFromDisk covers paths where the VM registry is
// unavailable (for example a recovered VMM that became permanently wedged
// before re-adoption).  The metadata carries only process identity and mount
// plumbing, never credentials, so this is safe to use during last-resort
// crash/stale cleanup.  Metadata is retained: a failed-start can be retried
// and the control plane alone decides when an attachment is deleted.
func cleanupSharedVolumesForSandboxFromDisk(sandboxID, phase string) {
	root := filepath.Join(dataRoot, "shared-volumes", "attachments")
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !entry.IsDir() || validateSharedID("attachment_id", entry.Name()) != nil {
			continue
		}
		meta, err := readSharedVolumeMeta(filepath.Join(root, entry.Name(), "attachment.json"))
		if err != nil || meta.SandboxID != sandboxID {
			continue
		}
		if !claimSharedVolumePending(meta.AttachmentID) {
			continue
		}
		m := sharedVolumeMountFromMeta(meta, filepath.Join(root, entry.Name()), filepath.Join(dataRoot, "vms", sandboxID), 0)
		if owner, active := activeSharedVolume(meta.AttachmentID); active && owner.sandboxID == sandboxID {
			m = owner.mount
		}
		if err := detachSharedVolumeMount(m, false); err != nil {
			reportSharedVolumeCleanupError(m, phase, err)
			releaseSharedVolumePending(meta.AttachmentID)
			continue
		}
		clearActiveSharedVolume(m)
		if strings.Contains(phase, "stale") {
			// This path has the control-plane proof that the sandbox no longer
			// belongs on this host. A clean drain without removing the attachment
			// directory left root-only config/cache debt forever and made the
			// periodic cleanup reaper mistake it for an intentional stopped mount.
			if err := removeSharedVolumeAttachmentDir(meta.AttachmentID); err != nil {
				reportSharedVolumeCleanupError(m, phase+" remove attachment directory", err)
			}
		}
		releaseSharedVolumePending(meta.AttachmentID)
	}
}

// shutdownSharedVolumes runs on a graceful host-agent stop.  KillMode=process
// intentionally leaves child processes alive across a roll, so merely letting
// main return would strand rclone's write-back cache and live virtiofsd scopes.
// Detach every active attachment concurrently; each individual drain has its
// own strict timeout and deliberately leaves rclone alive on flush failure.
func shutdownSharedVolumes() {
	// Close the attach admission gate before looking at active mounts. pollLoop
	// dispatches commands independently, so without this handshake an attach can
	// create rclone after Range saw zero entries and leave an unowned credential
	// config/process as the service exits.
	beginSharedVolumeShutdown()
	workDone := make(chan struct{})
	go func() { sharedVolumeWork.Wait(); close(workDone) }()
	select {
	case <-workDone:
	case <-time.After(sharedVolumeMountTimeout + sharedVolumeFlushTimeout):
		err := fmt.Errorf("graceful shutdown timed out waiting for in-flight shared-volume attach/recovery work; preserving any unconfirmed rclone cache")
		log.Printf("[host-agent] %v", err)
		captureErr(err, "shared-volume-cleanup", map[string]string{"phase": "graceful-shutdown-admission"})
	}
	var mounts []*sharedVolumeMount
	sharedVolumeActive.Range(func(_, value any) bool {
		if owner, ok := value.(sharedVolumeOwner); ok && owner.mount != nil {
			mounts = append(mounts, owner.mount)
		}
		return true
	})
	if len(mounts) == 0 {
		return
	}
	log.Printf("[host-agent] graceful shutdown: draining %d shared-volume attachment(s) before rclone can exit", len(mounts))
	var wg sync.WaitGroup
	for _, m := range mounts {
		wg.Add(1)
		go func(m *sharedVolumeMount) {
			defer wg.Done()
			vmsMu.Lock()
			v := vms[m.SandboxID]
			guestLive := v != nil && v.epoch == m.Epoch && v.sharedVolumes[m.AttachmentID] == m
			vmsMu.Unlock()
			if err := detachSharedVolumeMount(m, guestLive); err != nil {
				reportSharedVolumeCleanupError(m, "graceful shutdown", err)
				return
			}
			clearActiveSharedVolume(m)
		}(m)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
		log.Printf("[host-agent] graceful shutdown: shared-volume drain complete")
	case <-time.After(sharedVolumeFlushTimeout + 20*time.Second):
		err := fmt.Errorf("graceful shutdown exceeded %s while shared-volume drains are still running; live rclone processes were intentionally not terminated", sharedVolumeFlushTimeout+20*time.Second)
		log.Printf("[host-agent] %v", err)
		captureErr(err, "shared-volume-cleanup", map[string]string{"phase": "graceful-shutdown"})
	}
}

// removeSharedVolumeMetadataForSandbox is local lifecycle cleanup only. It
// never touches S3 data (the control-plane tombstone/reaper owns that) and
// only removes validated attachment directories for a sandbox already being
// deleted by the normal host command.
func removeSharedVolumeMetadataForSandbox(sandboxID string) error {
	root := filepath.Join(dataRoot, "shared-volumes", "attachments")
	entries, err := os.ReadDir(root)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var cleanupErr error
	for _, entry := range entries {
		if !entry.IsDir() || validateSharedID("attachment_id", entry.Name()) != nil {
			continue
		}
		meta, err := readSharedVolumeMeta(filepath.Join(root, entry.Name(), "attachment.json"))
		if err != nil || meta.SandboxID != sandboxID {
			continue
		}
		if !claimSharedVolumePending(meta.AttachmentID) {
			log.Printf("[host-agent] sandbox.delete %s: shared-volume attachment %s is already draining; preserving its local state for retry", sandboxID, meta.AttachmentID)
			cleanupErr = fmt.Errorf("shared-volume attachment %s is already draining", meta.AttachmentID)
			continue
		}
		// A host-agent restart can leave rclone alive because the unit uses
		// KillMode=process.  Drain the persisted mount before removing the
		// attachment directory; deleting its cache/config underneath that process
		// would make an already-acknowledged write unrecoverable.
		stale := sharedVolumeMountFromMeta(meta, filepath.Join(root, entry.Name()), filepath.Join(dataRoot, "vms", sandboxID), 0)
		if owner, active := activeSharedVolume(meta.AttachmentID); active && owner.sandboxID == sandboxID {
			stale = owner.mount
		}
		if err := markSharedVolumeCleanupRequired(stale); err != nil {
			reportSharedVolumeCleanupError(stale, "persist delete cleanup debt", err)
			cleanupErr = fmt.Errorf("shared-volume attachment %s cleanup intent: %w", meta.AttachmentID, err)
			releaseSharedVolumePending(meta.AttachmentID)
			continue
		}
		if err := detachSharedVolumeMount(stale, false); err != nil {
			reportSharedVolumeCleanupError(stale, "delete stale cleanup", err)
			cleanupErr = fmt.Errorf("shared-volume attachment %s cleanup: %w", meta.AttachmentID, err)
			releaseSharedVolumePending(meta.AttachmentID)
			continue
		}
		clearActiveSharedVolume(stale)
		if err := removeSharedVolumeAttachmentDir(meta.AttachmentID); err != nil {
			log.Printf("[host-agent] sandbox.delete %s: remove shared-volume attachment %s: %v", sandboxID, entry.Name(), err)
			cleanupErr = fmt.Errorf("remove shared-volume attachment %s: %w", meta.AttachmentID, err)
		}
		releaseSharedVolumePending(meta.AttachmentID)
	}
	return cleanupErr
}

// cleanupSupersededSharedVolumeAttachments retires host-only attachment
// records whose IDs were replaced by restore admission. A restored sandbox must
// never replay an old attachment.json merely because its stale local record
// survived stopVM's normal mount teardown. The caller must first prove that the
// old VMM is gone; then each record drains before its config/cache directory is
// removed. Any uncertainty is returned to the restore command, leaving durable
// cleanup debt instead of deleting a potentially dirty cache.
func cleanupSupersededSharedVolumeAttachments(sandboxID string, attachmentIDs []string) error {
	if len(attachmentIDs) == 0 {
		return nil
	}
	if len(attachmentIDs) > maxSupersededSharedVolumeAttachments {
		return fmt.Errorf("restore supplied %d superseded shared-volume attachments (limit %d)", len(attachmentIDs), maxSupersededSharedVolumeAttachments)
	}
	vmsMu.Lock()
	live := vms[sandboxID]
	vmsMu.Unlock()
	if live != nil || findCHPidForSock(filepath.Join(dataRoot, "vms", sandboxID, "api.sock")) > 0 {
		return fmt.Errorf("cannot retire superseded shared-volume attachments while sandbox %s may still be running", sandboxID)
	}

	seen := make(map[string]struct{}, len(attachmentIDs))
	var wg sync.WaitGroup
	errCh := make(chan error, len(attachmentIDs))
	for _, attachmentID := range attachmentIDs {
		if err := validateSharedID("attachment_id", attachmentID); err != nil {
			return err
		}
		if _, duplicate := seen[attachmentID]; duplicate {
			continue
		}
		seen[attachmentID] = struct{}{}
		attachmentID := attachmentID
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := cleanupSupersededSharedVolumeAttachment(sandboxID, attachmentID); err != nil {
				errCh <- err
			}
		}()
	}
	wg.Wait()
	close(errCh)
	var failures []string
	for err := range errCh {
		failures = append(failures, err.Error())
	}
	if len(failures) != 0 {
		return fmt.Errorf("superseded shared-volume cleanup failed: %s", strings.Join(failures, "; "))
	}
	return nil
}

func cleanupSupersededSharedVolumeAttachment(sandboxID, attachmentID string) error {
	if !claimSharedVolumePending(attachmentID) {
		return fmt.Errorf("attachment %s is already changing", attachmentID)
	}
	defer releaseSharedVolumePending(attachmentID)
	meta, err := readSharedVolumeMeta(sharedVolumeMetaPath(attachmentID))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read attachment %s metadata: %w", attachmentID, err)
	}
	if meta.SandboxID != sandboxID {
		return fmt.Errorf("attachment %s belongs to sandbox %s, not restore sandbox %s", attachmentID, meta.SandboxID, sandboxID)
	}
	m := sharedVolumeMountFromMeta(meta, sharedVolumeAttachmentDir(attachmentID), filepath.Join(dataRoot, "vms", sandboxID), 0)
	if owner, active := activeSharedVolume(attachmentID); active && owner.sandboxID == sandboxID {
		m = owner.mount
	}
	if err := detachSharedVolumeMount(m, false); err != nil {
		reportSharedVolumeCleanupError(m, "restore superseded attachment", err)
		return fmt.Errorf("attachment %s: %w", attachmentID, err)
	}
	clearActiveSharedVolume(m)
	if err := removeSharedVolumeAttachmentDir(attachmentID); err != nil {
		return fmt.Errorf("attachment %s: %w", attachmentID, err)
	}
	return nil
}
