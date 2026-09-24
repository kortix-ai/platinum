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
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	sharedVolumeMountTimeout = 15 * time.Second
	// The kernel FUSE mount and rclone's VFS/RC process can both be healthy
	// while the configured S3 credentials have expired or the object-store
	// endpoint is unavailable.  Before exposing the mount through virtio-fs,
	// force one bounded operation through rclone's backend (not through the
	// FUSE cache) against this attachment's exact prefix.
	sharedVolumeBackendReadinessTimeout = 5 * time.Second
	sharedVolumeVFSCacheMaxSize         = "10G"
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
	sharedVolumeOpenFileDrainTimeout   = 30 * time.Second
	sharedVolumeStartupRecoveryWorkers = 4
	// A process can retain the virtio-fs mount itself in a child mount namespace
	// after the parent namespace successfully unmounts it.  Do not remove the
	// Cloud Hypervisor device until two bounded full /proc mountinfo scans agree
	// that the attachment tag is gone everywhere.
	sharedVolumeMountNamespaceFenceTimeout = 30 * time.Second
	// rclone is one untrusted-tenant-facing process per attachment. Its VFS
	// cache is disk-capped separately; keep the process itself from consuming
	// the host-agent's service cgroup if a mount is wedged or adversarially
	// stressed. These values are deliberately fixed per attachment rather than
	// borrowed from the sandbox VM: an object FUSE relay needs modest steady CPU
	// and memory, not a second copy of the guest's entitlement.
	sharedVolumeRcloneCPUWeight = 100
	sharedVolumeRcloneIOWeight  = 100
	sharedVolumeRcloneTasksMax  = 128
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
	AttachmentID string
	VolumeID     string
	OrgID        string
	// NamespaceFingerprint binds this attachment to the non-secret S3
	// coordinates the control plane scheduled it against. It is never an
	// endpoint, bucket, prefix, or credential itself.
	NamespaceFingerprint string
	SandboxID            string
	MountPath            string
	Subpath              string
	Mode                 string
	Tag                  string
	Source               string
	HostMount            string
	ConfigPath           string
	FuseCmd              *exec.Cmd
	VirtiofsCmd          *exec.Cmd
	FusePID              int
	FuseStart            uint64
	FuseScope            string
	VirtiofsPID          int
	VirtiofsStart        uint64
	VirtiofsScope        string
	SocketPath           string
	RCSocket             string
	Epoch                uint64
	// WriteGateway is populated only by the capability-gated RW constructor.
	// Keeping it on the mount makes startSharedVolumeFuse refuse direct-S3 RW
	// even if a caller accidentally bypasses admission.
	WriteGatewaySession sharedVolumeWriteGatewaySession
	WriteGateway        *sharedVolumeWriteGateway
	// preserveGatewaySpool is set only while replacing a crash-stale v1 writer or
	// fencing a graceful host restart. It keeps the mounted quota image through
	// host/FUSE teardown so the next gateway instance can reconcile its root-only
	// WAL before re-exposure.
	preserveGatewaySpool bool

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
	// virtiofsStopErr is set by the sole supervisor when wrapper Wait completes
	// but the exact process group/scope cannot be proven gone. Teardown reads it
	// after virtiofsDone rather than reporting a false successful detach.
	virtiofsStopErr error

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
	rcSocket   string
	scope      string
}

type sharedVolumeVirtiofsProcess struct {
	cmd   *exec.Cmd
	pid   int
	start uint64
	scope string
}

// sharedVolumeAttachmentMeta is deliberately credential-free. It survives an
// agent restart so the host can recreate its FUSE/virtio-fs plumbing using the
// host's own PT_VOLUME_S3_* settings, never a serialized secret.
type sharedVolumeAttachmentMeta struct {
	AttachmentID            string `json:"attachment_id"`
	VolumeID                string `json:"volume_id"`
	OrgID                   string `json:"organization_id"`
	NamespaceFingerprint    string `json:"namespaceFingerprint,omitempty"`
	SandboxID               string `json:"sandbox_id"`
	MountPath               string `json:"mount_path"`
	Subpath                 string `json:"subpath"`
	Mode                    string `json:"mode"`
	FusePID                 int    `json:"fuse_pid,omitempty"`
	FuseStart               uint64 `json:"fuse_start_ticks,omitempty"`
	FuseScope               string `json:"fuse_scope,omitempty"`
	VirtiofsPID             int    `json:"virtiofs_pid,omitempty"`
	VirtiofsStart           uint64 `json:"virtiofs_start_ticks,omitempty"`
	VirtiofsScope           string `json:"virtiofs_scope,omitempty"`
	RCSocket                string `json:"rclone_rc_socket,omitempty"`
	CleanupPhase            string `json:"cleanup_phase,omitempty"`
	CleanupRequired         bool   `json:"cleanup_required,omitempty"`
	DeviceMayExist          bool   `json:"device_may_exist,omitempty"`
	GuestMountMayExist      bool   `json:"guest_mount_may_exist,omitempty"`
	GuestDetached           bool   `json:"guest_detached,omitempty"`
	GuestMountID            string `json:"guest_mount_id,omitempty"`
	GuestDeviceID           string `json:"guest_device_id,omitempty"`
	WriteGatewaySessionID   string `json:"write_gateway_session_id,omitempty"`
	WriteGatewayGeneration  string `json:"write_gateway_generation,omitempty"`
	WriteGatewayFingerprint string `json:"write_gateway_fingerprint,omitempty"`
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

type sharedVolumeRecoveryFlight struct {
	meta  sharedVolumeAttachmentMeta
	done  chan struct{}
	once  sync.Once
	mount *sharedVolumeMount
	err   error
}

var sharedVolumeRecoveryFlights sync.Map // attachment ID -> *sharedVolumeRecoveryFlight

func (flight *sharedVolumeRecoveryFlight) complete(mount *sharedVolumeMount, err error) {
	flight.once.Do(func() {
		flight.mount = mount
		flight.err = err
		close(flight.done)
	})
}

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
	retireSharedVolumeRecoveryFlightForMount(m)
}

func retireSharedVolumeRecoveryFlightForMount(m *sharedVolumeMount) {
	if m == nil {
		return
	}
	value, ok := sharedVolumeRecoveryFlights.Load(m.AttachmentID)
	if !ok {
		return
	}
	flight := value.(*sharedVolumeRecoveryFlight)
	select {
	case <-flight.done:
		if flight.mount == m {
			sharedVolumeRecoveryFlights.CompareAndDelete(m.AttachmentID, flight)
		}
	default:
		// Never retire the startup publish window. The recovery owner completes
		// the result under the attachment lock before any exact mount can leave.
	}
}

func retireSharedVolumeRecoveryFlightWithoutMount(flight *sharedVolumeRecoveryFlight, mount *sharedVolumeMount, err error) {
	if flight == nil || (err == nil && mount != nil) {
		return
	}
	sharedVolumeRecoveryFlights.CompareAndDelete(flight.meta.AttachmentID, flight)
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

func sharedVolumePendingClaimed(attachmentID string) bool {
	sharedVolumeMu.Lock()
	defer sharedVolumeMu.Unlock()
	return sharedVolumePending[attachmentID]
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
	if !validSharedVolumeBucketName(c.Bucket) {
		return sharedVolumeConfig{}, fmt.Errorf("PT_VOLUME_S3_BUCKET is invalid")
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

// Keep this semantic contract aligned with
// sharedVolumeStorage.validSharedVolumeBucketName and the root-only carrier.
func validSharedVolumeBucketName(name string) bool {
	if len(name) < 3 || len(name) > 63 {
		return false
	}
	isLowerOrDigit := func(c byte) bool {
		return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
	}
	if !isLowerOrDigit(name[0]) || !isLowerOrDigit(name[len(name)-1]) || strings.Contains(name, "..") {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if !isLowerOrDigit(c) && c != '.' && c != '-' {
			return false
		}
	}
	parts := strings.Split(name, ".")
	if len(parts) == 4 {
		numeric := true
		for _, part := range parts {
			if part == "" {
				numeric = false
				break
			}
			for i := 0; i < len(part); i++ {
				if part[i] < '0' || part[i] > '9' {
					numeric = false
					break
				}
			}
		}
		if numeric {
			return false
		}
	}
	return true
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
	// A leading hyphen would let an identifier that reaches a git argv as a
	// positional ref be read as an option instead. Every such use is already
	// either a flag value or `refs/heads/`-prefixed, and the argvs below now
	// carry an explicit `--`, but a value that can never look like a flag is
	// one fewer thing to keep true.
	if value[0] == '-' {
		return fmt.Errorf("%s must not begin with a hyphen", label)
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

// sharedVolumeProcessScope is persisted before systemd-run is allowed to fork.
// A SIGKILL between exec and /proc identity persistence would otherwise leave a
// root-owned storage process with no safe recovery handle. The transient unit
// name is non-secret, unique per generation, and is enough for recovery to ask
// systemd to kill the exact control group even when the direct child was never
// recorded.
func sharedVolumeProcessScope(kind, attachmentID string) string {
	return fmt.Sprintf("pt-sv%s-%s-%d", kind, sharedVolumeTag(attachmentID), time.Now().UnixNano())
}

func validSharedVolumeProcessScope(scope, kind string) bool {
	prefix := "pt-sv" + kind + "-ptsv-"
	if !strings.HasPrefix(scope, prefix) || len(scope) > 128 {
		return false
	}
	for _, r := range scope {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-') {
			return false
		}
	}
	return true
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
	limit := sharedVolumeHostAttachmentLimit()
	if limit < 1 || len(sharedVolumeCacheReservations) >= limit {
		return sharedVolumeAttachmentCapacityError(limit, len(sharedVolumeCacheReservations))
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

// unmountSharedVolumeCacheQuotaPreservingImage detaches the quota filesystem
// without deleting its backing image.  It is used only while a valid v1 writer
// is being remounted after a transport failure: the image contains the
// root-only multipart WAL which must be reconciled before another rclone or
// guest can see the attachment.
func unmountSharedVolumeCacheQuotaPreservingImage(hostMount string) error {
	cacheDir := sharedVolumeCacheDir(hostMount)
	_, _, mounted, err := sharedVolumeMountState(cacheDir)
	if err != nil {
		return fmt.Errorf("inspect shared-volume cache mount before preserving gateway spool: %w", err)
	}
	if mounted {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		out, unmountErr := exec.CommandContext(ctx, "umount", cacheDir).CombinedOutput()
		timedOut := ctx.Err() == context.DeadlineExceeded
		cancel()
		if timedOut {
			return fmt.Errorf("unmount shared-volume cache quota while preserving gateway spool timed out")
		}
		if unmountErr != nil {
			return fmt.Errorf("unmount shared-volume cache quota while preserving gateway spool: %w: %s", unmountErr, strings.TrimSpace(string(out)))
		}
	}
	if err := requireSharedVolumeMountAbsent(cacheDir, "preserving shared-volume gateway spool"); err != nil {
		return err
	}
	// The ordinary cache directory is just the mount point.  Removing it is
	// safe; cache.ext4 remains beside it and is remounted by the next attach.
	return os.RemoveAll(cacheDir)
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
		NamespaceFingerprint: m.NamespaceFingerprint,
		SandboxID:            m.SandboxID, MountPath: m.MountPath, Subpath: m.Subpath, Mode: m.Mode,
		FusePID: fuse.pid, FuseStart: fuse.start, FuseScope: fuse.scope,
		VirtiofsPID: virtiofs.pid, VirtiofsStart: virtiofs.start, VirtiofsScope: virtiofs.scope,
		RCSocket: fuse.rcSocket, CleanupPhase: m.cleanupPhase,
		CleanupRequired: m.cleanupRequired, DeviceMayExist: m.deviceMayExist, GuestMountMayExist: m.guestMountMayExist,
		GuestDetached: m.guestDetached, GuestMountID: m.guestMountID, GuestDeviceID: m.guestDeviceID,
		WriteGatewaySessionID: m.WriteGatewaySession.SessionID, WriteGatewayGeneration: m.WriteGatewaySession.Generation, WriteGatewayFingerprint: m.WriteGatewaySession.CapabilityFingerprint,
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
	virtiofs := snapshotSharedVolumeVirtiofsProcess(m)
	return writeSharedVolumeVirtiofsIdentityMeta(m, virtiofs.pid, virtiofs.start, virtiofs.scope)
}

// writeSharedVolumeFuseIdentityMeta mirrors the narrow virtiofs writer for the
// rclone process. The rclone waiter is deliberately installed immediately after
// Start, so it may observe an early child exit before the caller returns; this
// direct tuple writer must not snapshot mutable in-memory fields and erase the
// exact identity we are trying to make crash-recoverable.
func writeSharedVolumeFuseIdentityMeta(m *sharedVolumeMount, pid int, start uint64, scope, rcSocket string) error {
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
	meta.FusePID, meta.FuseStart, meta.FuseScope, meta.RCSocket = pid, start, scope, rcSocket
	return persistSharedVolumeMetaLocked(meta)
}

// writeSharedVolumeVirtiofsIdentityMeta persists only the process tuple. It is
// safe both before a child is published to the supervisor and from the async
// supervisor itself, because it never reads cleanupMu-owned lifecycle fields.
func writeSharedVolumeVirtiofsIdentityMeta(m *sharedVolumeMount, pid int, start uint64, scope string) error {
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
	meta.VirtiofsPID, meta.VirtiofsStart, meta.VirtiofsScope = pid, start, scope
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
	if m.NamespaceFingerprint != "" && !validSharedVolumeNamespaceFingerprint(m.NamespaceFingerprint) {
		return sharedVolumeAttachmentMeta{}, fmt.Errorf("invalid shared-volume namespace fingerprint")
	}
	for label, scope := range map[string]string{"fuse": m.FuseScope, "virtiofs": m.VirtiofsScope} {
		if scope != "" && !validSharedVolumeProcessScope(scope, label) {
			return sharedVolumeAttachmentMeta{}, fmt.Errorf("invalid %s process scope", label)
		}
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

// sharedVolumeCapabilityForAttach is injectable only for host-agent unit
// tests. The production value is the heartbeat capability calculation, which
// checks both the canonical non-secret S3 namespace and the local FUSE runtime
// prerequisites.
var sharedVolumeCapabilityForAttach = sharedVolumeCapabilityForBeat

// validateSharedVolumeNamespaceFingerprint prevents a host whose configured
// volume namespace changed after scheduling from mounting a different prefix
// under an otherwise valid attachment. The fingerprint carries no secrets and
// is recomputed from the host's current canonical configuration immediately
// before every rclone start, including retained-cache recovery.
func validateSharedVolumeNamespaceFingerprint(fingerprint string, c sharedVolumeConfig) error {
	if !validSharedVolumeNamespaceFingerprint(fingerprint) {
		return fmt.Errorf("shared-volume namespace fingerprint is invalid")
	}
	// sharedVolumeFuseCommand intentionally retains a bare-exec path for unit
	// helpers and unprovisioned local development. Attachment admission must
	// never take it: a real Shared Volume needs the pt-vms.slice Memory/CPU/IO
	// boundary before it may create a tenant rclone process.
	if !sharedVolumeScopedRuntimeAvailable() {
		return fmt.Errorf("shared-volume scoped runtime is unavailable")
	}
	// The command's already-built source and root-only rclone config must agree
	// with the advertised current configuration too. Otherwise an env rotation
	// between admission and exec could validate one namespace then mount another.
	commandFingerprint, err := sharedVolumeConfigFingerprint(c)
	if err != nil || commandFingerprint != fingerprint {
		return fmt.Errorf("shared-volume command namespace fingerprint does not match attachment")
	}
	version, current := sharedVolumeCapabilityForAttach()
	if version != sharedVolumeHostWireVersion || !validSharedVolumeNamespaceFingerprint(current) {
		return fmt.Errorf("shared-volume runtime namespace capability is unavailable")
	}
	if current != fingerprint {
		return fmt.Errorf("shared-volume namespace fingerprint does not match this host configuration")
	}
	return nil
}

func sharedVolumeFuseArgs(c sharedVolumeConfig, source, hostMount, configPath, cacheDir, rcSocket string, readOnly bool) []string {
	args := []string{"--config", configPath, "mount", "platinum-volume:" + c.Bucket + "/" + source, hostMount,
		"--cache-dir", cacheDir,
		"--vfs-cache-mode", "writes", "--vfs-cache-max-size", sharedVolumeVFSCacheMaxSize,
		"--vfs-cache-max-age", sharedVolumeVFSCacheMaxAge, "--vfs-cache-poll-interval", sharedVolumeVFSCachePollInterval,
		"--vfs-handle-caching", sharedVolumeVFSHandleCaching,
		// Keep remote polling disabled. S3 lacks a cheap trustworthy change feed;
		// bounded local VFS eviction above, not background bucket polling, is our
		// visibility mechanism.
		"--vfs-write-back", "1s", "--dir-cache-time", "1s", "--poll-interval", "0", "--umask", "077",
		// Direct-API empty-directory markers are implementation metadata. Keep
		// them out of the guest namespace in both directions: otherwise a guest
		// can overwrite/remove a marker, or create a root marker that makes a
		// subsequently-ready snapshot impossible to restore.
		"--exclude", "/.platinum-dir", "--exclude", "**/.platinum-dir",
		// rclone requires --rc-no-auth for the VFS and PID endpoints. Its listener
		// is never TCP: it is a per-attachment Unix socket under a root-owned 0700
		// directory and is chmod 0600 before the first request. That filesystem
		// boundary is the authentication mechanism, without putting a password in
		// argv or persistence.
		"--rc", "--rc-addr", "unix://" + rcSocket, "--rc-no-auth"}
	if readOnly {
		args = append(args, "--read-only")
	}
	return args
}

// sharedVolumeFuseCommand always runs rclone in its own transient scope.
// Attachment admission verifies pt-vms.slice immediately before construction,
// but this constructor deliberately does not re-read the mutable capability
// flag: a concurrent refresh must never turn a Shared helper into a bare,
// uncapped process. systemd-run remains the direct child
// and process-group leader; rclone is its child in the scoped cgroup. Keeping
// the wrapper as the Cmd preserves the existing sole-Wait-owner and negative
// process-group signal protocol: SIGTERM/SIGKILL reaches both wrapper and
// rclone, while --collect reaps the transient unit after exit. Unprovisioned
// hosts fail attachment admission instead of receiving a bare-exec fallback.
func sharedVolumeFuseCommand(binary string, rcloneArgs []string, attachmentID, scope string) *exec.Cmd {
	if scope == "" {
		// Kept only for focused command-construction tests. Attachment admission
		// writes a non-empty scope into durable metadata before this point.
		scope = sharedVolumeProcessScope("fuse", attachmentID)
	}
	args := []string{
		"--scope", "--quiet", "--collect",
		"--unit=" + scope,
		"--slice=pt-vms.slice",
		fmt.Sprintf("--property=CPUWeight=%d", sharedVolumeRcloneCPUWeight),
		fmt.Sprintf("--property=IOWeight=%d", sharedVolumeRcloneIOWeight),
		fmt.Sprintf("--property=TasksMax=%d", sharedVolumeRcloneTasksMax),
		fmt.Sprintf("--property=MemoryMax=%dM", sharedVolumeRcloneMemoryMaxMiB),
		"--", binary,
	}
	args = append(args, rcloneArgs...)
	return exec.Command("systemd-run", args...)
}

// prepareSharedVolumeRCSocket returns the one rclone RC socket path for an
// attachment. The parent attachment directory is created 0700, so no other
// unprivileged host user can race the pathname. A stale socket can only be
// removed after the caller has already proved the host FUSE target absent.
func prepareSharedVolumeRCSocket(hostMount string) (string, error) {
	socket := filepath.Join(filepath.Dir(hostMount), "rclone.rc.sock")
	info, err := os.Lstat(socket)
	if err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return "", fmt.Errorf("shared-volume RC path %s is not a socket", socket)
		}
		if err := os.Remove(socket); err != nil {
			return "", fmt.Errorf("remove stale shared-volume RC socket: %w", err)
		}
	} else if !os.IsNotExist(err) {
		return "", fmt.Errorf("inspect shared-volume RC socket: %w", err)
	}
	return socket, nil
}

func secureSharedVolumeRCSocket(socket string) error {
	info, err := os.Lstat(socket)
	if err != nil {
		return fmt.Errorf("inspect shared-volume RC socket: %w", err)
	}
	if info.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("shared-volume RC path %s is not a socket", socket)
	}
	if err := os.Chmod(socket, 0o600); err != nil {
		return fmt.Errorf("chmod shared-volume RC socket: %w", err)
	}
	info, err = os.Lstat(socket)
	if err != nil || info.Mode().Perm() != 0o600 {
		return fmt.Errorf("shared-volume RC socket does not have mode 0600")
	}
	return nil
}

// startSharedVolumeLoggedCommand closes the host-agent's copy of a log FD as
// soon as exec has duplicated it into the child. Shared attachment processes
// can restart indefinitely; keeping the parent copy until their eventual Wait
// leaks one host-agent FD per rclone/virtiofsd generation.
func startSharedVolumeLoggedCommand(cmd *exec.Cmd, logFile *os.File) error {
	err := cmd.Start()
	if logFile != nil {
		_ = logFile.Close()
	}
	return err
}

// persistStartedSharedVolumeFuse immediately turns a successful exec into a
// durable PID/start-tick record. The scope intent has already been synced before
// exec, so SIGKILL at either side of this write remains recoverable. A write
// failure is not merely observability loss: keeping an unrecorded S3 writer
// would make later recovery unsafe, so the exact owned child is synchronously
// reaped before returning the error.
func persistStartedSharedVolumeFuse(m *sharedVolumeMount, process sharedVolumeFuseProcess) error {
	if process.cmd == nil || process.pid <= 0 || process.start == 0 {
		if err := stopSharedVolumeFuse(m); err != nil {
			return fmt.Errorf("shared-volume rclone identity unavailable and cleanup failed: %w", err)
		}
		return fmt.Errorf("shared-volume rclone process identity is unavailable")
	}
	if err := writeSharedVolumeFuseIdentityMeta(m, process.pid, process.start, process.scope, process.rcSocket); err != nil {
		if stopErr := stopSharedVolumeFuse(m); stopErr != nil {
			return fmt.Errorf("persist shared-volume rclone process identity: %v; child retained for recovery: %w", err, stopErr)
		}
		return fmt.Errorf("persist shared-volume rclone process identity: %w", err)
	}
	return nil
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
	if m.WriteGateway != nil {
		// The spool lives inside the per-attachment ext4 quota image, not beside
		// it on the host root. The image is the actual hard disk boundary for
		// dirty multipart bytes and survives rclone restarts with the mount.
		m.WriteGateway.state.SpoolDir = sharedVolumeGatewaySpoolDir(m.AttachmentID)
		if err := os.MkdirAll(m.WriteGateway.state.SpoolDir, 0o700); err != nil {
			return fmt.Errorf("create write-gateway quota spool: %w", err)
		}
		if err := m.WriteGateway.persist(); err != nil {
			return fmt.Errorf("persist write-gateway quota spool: %w", err)
		}
		// The quota image is mounted now, so this is the first point at which
		// every durable virtual-multipart WAL record is visible. Reconcile CP and
		// provider evidence before rclone can expose the writer again.
		if err := m.WriteGateway.recoverVirtualMultipart(context.Background()); err != nil {
			return fmt.Errorf("recover write-gateway spool before rclone start: %w", err)
		}
	}
	rcSocket, err := prepareSharedVolumeRCSocket(hostMount)
	if err != nil {
		return err
	}
	// Persist the deterministic socket path and systemd scope before spawning.
	// The scope is a durable recovery handle for the otherwise unavoidable
	// SIGKILL window between exec and PID/start-tick persistence.
	m.fuseProcMu.Lock()
	// This is a NEW process generation, not an update to an inherited tuple.
	// Commit the complete intent atomically in the next metadata rename: a dead
	// stale PID must never be allowed to ride alongside a new scope and make
	// recovery skip that scope's cleanup.
	m.fuseGeneration++
	m.FuseCmd = nil
	m.FusePID, m.FuseStart = 0, 0
	m.fuseDone = nil
	m.RCSocket = rcSocket
	// Real Shared starts are scope-only. Derive the durable intent without a
	// second mutable capability read; the final validation and unconditional
	// systemd-run constructor close the admission-to-exec race.
	m.FuseScope = sharedVolumeProcessScope("fuse", m.AttachmentID)
	m.fuseProcMu.Unlock()
	if err := writeSharedVolumeMeta(m); err != nil {
		return fmt.Errorf("persist shared-volume rclone spawn intent: %w", err)
	}
	args := sharedVolumeFuseArgs(c, source, hostMount, configPath, cacheDir, rcSocket, readOnly)
	// The current attachment constructors still reject RW commands fail-closed.
	// Keep the eventual gateway launch shape here, however, so no later caller
	// can accidentally start an RW rclone with the RO VFS/direct-S3 arguments.
	if m.Mode == "rw" {
		if m.WriteGateway == nil {
			return fmt.Errorf("read-write shared-volume mount has no quota gateway")
		}
		if err := writeSharedVolumeWriteGatewayRcloneConfig(configPath, c, m.WriteGateway); err != nil {
			return fmt.Errorf("write shared-volume gateway rclone config: %w", err)
		}
		args = sharedVolumeWriteGatewayFuseArgs(c, source, hostMount, configPath, cacheDir, rcSocket)
		if err := requireSharedVolumeWriteGatewayRuntime(c, m.WriteGateway.state.CapabilityFingerprint); err != nil {
			return fmt.Errorf("recheck shared-volume RW gateway before rclone exec: %w", err)
		}
	}
	// This is deliberately the last admission check before starting the FUSE
	// process. A host whose endpoint/bucket/prefix changed since the CP selected
	// it must retain recovery state rather than attach a namespace it was not
	// authorized to serve.
	if err := validateSharedVolumeNamespaceFingerprint(m.NamespaceFingerprint, c); err != nil {
		return err
	}
	intent := snapshotSharedVolumeFuseProcess(m)
	if intent.scope == "" {
		return fmt.Errorf("shared-volume rclone start has no durable scope owner")
	}
	cmd := sharedVolumeFuseCommand(binary, args, m.AttachmentID, intent.scope)
	cmd.Env = sharedVolumeProcessEnv()
	logFile := openLogShared(filepath.Dir(hostMount), "rclone.log")
	cmd.Stdout, cmd.Stderr = logFile, logFile
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := startSharedVolumeLoggedCommand(cmd, logFile); err != nil {
		return fmt.Errorf("start shared-volume FUSE backend: %w", err)
	}
	// Adopt the child and install its one-and-only Wait owner before probing
	// mount readiness. A failed readiness probe may leave a SIGKILL-resistant
	// child alive; retaining it on m lets rollback preserve cleanup debt instead
	// of deleting its config/cache as though no process had ever been spawned.
	process := adoptSharedVolumeFuseProcess(m, cmd, rcSocket)
	if err := persistStartedSharedVolumeFuse(m, process); err != nil {
		return err
	}
	deadline := time.Now().Add(sharedVolumeMountTimeout)
	wantSource := "platinum-volume:" + c.Bucket + "/" + source
	rcSocketSecured := false

waitForMount:
	for time.Now().Before(deadline) {
		if !rcSocketSecured {
			if _, err := os.Lstat(rcSocket); err == nil {
				if err := secureSharedVolumeRCSocket(rcSocket); err != nil {
					if stopErr := stopSharedVolumeFuse(m); stopErr != nil {
						return fmt.Errorf("secure shared-volume RC socket: %v; child retained for cleanup retry: %w", err, stopErr)
					}
					return err
				}
				rcSocketSecured = true
			} else if !os.IsNotExist(err) {
				if stopErr := stopSharedVolumeFuse(m); stopErr != nil {
					return fmt.Errorf("inspect shared-volume RC socket: %v; child retained for cleanup retry: %w", err, stopErr)
				}
				return fmt.Errorf("inspect shared-volume RC socket: %w", err)
			}
		}
		mounted, mountErr := sharedVolumeFUSEMountMatches(hostMount, wantSource)
		if mountErr != nil {
			if err := stopSharedVolumeFuse(m); err != nil {
				return fmt.Errorf("inspect newly started shared-volume FUSE mount: %v; child retained for cleanup retry: %w", mountErr, err)
			}
			return fmt.Errorf("inspect newly started shared-volume FUSE mount: %w", mountErr)
		}
		if mounted {
			if !rcSocketSecured {
				// Mount readiness without the private RC socket is not ready: the
				// socket is our durability and identity control channel.
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_, rcErr := sharedVolumeRCStats(ctx, rcSocket)
			cancel()
			if rcErr == nil {
				backendCtx, backendCancel := context.WithTimeout(context.Background(), sharedVolumeBackendReadinessTimeout)
				backendErr := sharedVolumeBackendReadyFn(backendCtx, rcSocket, c.Bucket, source, m.AttachmentID)
				backendCancel()
				if backendErr == nil {
					return nil
				}
				// Do not publish a locally mounted-but-unusable FUSE relay. The
				// operation above has its own bounded timeout; after it fails, stop
				// the owned process now instead of repeatedly probing a bad endpoint
				// (and delaying a command retry that may have fresh credentials).
				if stopErr := stopSharedVolumeFuse(m); stopErr != nil {
					return fmt.Errorf("shared-volume backend readiness: %v; child retained for cleanup retry: %w", backendErr, stopErr)
				}
				return fmt.Errorf("shared-volume backend readiness: %w", backendErr)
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

// startSharedVolumeVirtiofsd commits both a pre-spawn scope and the exact
// PID/start-tick immediately after exec, before socket/readiness probing. The
// scope makes the crash-before-PID-write window recoverable; the exact identity
// makes normal recovery PID-reuse safe. Neither daemon may continue when either
// persistence step fails.
func startSharedVolumeVirtiofsd(m *sharedVolumeMount, cpu, ramMb int, hostMount, socketPath, logDir string) (*exec.Cmd, int, uint64, error) {
	if m == nil {
		return nil, 0, 0, fmt.Errorf("shared-volume virtiofsd start has no attachment owner")
	}
	// Initial attach checks this before rclone starts, but supervisor respawn
	// and failed-detach rollback enter here directly. Never let either path
	// escape into launchVirtiofsd's development-only bare-exec fallback.
	if !sharedVolumeScopedRuntimeAvailable() {
		return nil, 0, 0, fmt.Errorf("shared-volume scoped runtime is unavailable for virtiofsd start")
	}
	// Derive the scope from the successful admission check above without a
	// second mutable capability read. The Shared constructor is unconditionally
	// scoped, so a concurrent capability refresh can only make systemd-run fail.
	intentScope := sharedVolumeProcessScope("virtiofs", m.AttachmentID)
	m.virtiofsProcMu.Lock()
	m.VirtiofsScope = intentScope
	m.virtiofsProcMu.Unlock()
	if err := writeSharedVolumeVirtiofsIdentityMeta(m, 0, 0, intentScope); err != nil {
		return nil, 0, 0, fmt.Errorf("persist shared-volume virtiofsd spawn intent: %w", err)
	}
	intent := snapshotSharedVolumeVirtiofsProcess(m)
	cmd := launchSharedVolumeVirtiofsdWithScope(m.SandboxID, cpu, ramMb, socketPath, hostMount, intent.scope)
	if err := setSharedVolumeVirtiofsdCacheNever(cmd); err != nil {
		return nil, 0, 0, err
	}
	cmd.Env = sharedVolumeProcessEnv()
	lg := openLogShared(logDir, filepath.Base(socketPath)+".log")
	cmd.Stdout, cmd.Stderr = lg, lg
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := startSharedVolumeLoggedCommand(cmd, lg); err != nil {
		return nil, 0, 0, fmt.Errorf("shared-volume virtiofsd start: %w", err)
	}
	pid, start, err := verifiedSharedVolumeVirtiofsIdentity(cmd)
	if err != nil {
		return nil, 0, 0, err
	}
	if err := writeSharedVolumeVirtiofsIdentityMeta(m, pid, start, intent.scope); err != nil {
		if stopErr := stopUnsupervisedSharedVirtiofsd(cmd); stopErr != nil {
			return nil, 0, 0, fmt.Errorf("persist shared-volume virtiofsd process identity: %v; child retained for recovery: %w", err, stopErr)
		}
		return nil, 0, 0, fmt.Errorf("persist shared-volume virtiofsd process identity: %w", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(socketPath); err == nil {
			_ = os.Chmod(socketPath, 0o660)
			return cmd, pid, start, nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := stopUnsupervisedSharedVirtiofsd(cmd); err != nil {
		return nil, 0, 0, fmt.Errorf("shared-volume virtiofsd socket never appeared and cleanup failed: %w", err)
	}
	return nil, 0, 0, fmt.Errorf("shared-volume virtiofsd socket never appeared")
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

// sharedVolumeProcessGroupLeader returns /proc's pgrp field for a live process.
// A scoped rclone is a child of systemd-run, which remains the Cmd/process-group
// leader so the established teardown protocol can signal the whole pair. The
// RC endpoint reports the child PID, therefore identity verification accepts it
// only when the kernel proves it belongs to that exact leader's group.
func sharedVolumeProcessGroupLeader(pid int) (int, error) {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return 0, err
	}
	i := strings.LastIndexByte(string(b), ')')
	if i < 0 {
		return 0, fmt.Errorf("parse /proc/%d/stat", pid)
	}
	fields := strings.Fields(string(b[i+1:]))
	// state, ppid, pgrp are fields 3, 4, 5 respectively.
	if len(fields) <= 2 {
		return 0, fmt.Errorf("parse /proc/%d/stat process group", pid)
	}
	var group int
	if _, err := fmt.Sscan(fields[2], &group); err != nil || group <= 0 {
		return 0, fmt.Errorf("parse /proc/%d/stat process group", pid)
	}
	return group, nil
}

func sharedVolumeRecordedProcessAlive(pid int, wantStart uint64) bool {
	if pid <= 0 || wantStart == 0 {
		return false
	}
	state, err := sharedVolumeProcState(pid)
	return err == nil && state.start == wantStart && !state.exited()
}

func sharedVolumeRecordedProcessConfirmedDead(pid int, wantStart uint64) (bool, error) {
	if pid <= 0 || wantStart == 0 {
		return false, fmt.Errorf("shared-volume process identity is incomplete")
	}
	// The recorded PID is also the systemd-run process-group leader. The leader
	// may exit before its rclone child, so /proc/<pid> absence alone is not death
	// proof: no member of that exact process group may remain.
	groupAlive := false
	if err := syscall.Kill(-pid, 0); err == nil || err == syscall.EPERM {
		groupAlive = true
	} else if err != syscall.ESRCH {
		return false, fmt.Errorf("inspect shared-volume process group %d: %w", pid, err)
	}
	got, err := sharedVolumeProcStartTicks(pid)
	if err != nil {
		if sharedVolumeProcGone(err) {
			return !groupAlive, nil
		}
		return false, fmt.Errorf("inspect shared-volume process identity: %w", err)
	}
	if got == wantStart || groupAlive {
		return false, nil
	}
	return true, nil // reused PID plus an absent old process group proves death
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
		rcSocket:   m.RCSocket,
		scope:      m.FuseScope,
	}
}

func snapshotSharedVolumeVirtiofsProcess(m *sharedVolumeMount) sharedVolumeVirtiofsProcess {
	if m == nil {
		return sharedVolumeVirtiofsProcess{}
	}
	m.virtiofsProcMu.Lock()
	defer m.virtiofsProcMu.Unlock()
	return sharedVolumeVirtiofsProcess{cmd: m.VirtiofsCmd, pid: m.VirtiofsPID, start: m.VirtiofsStart, scope: m.VirtiofsScope}
}

func sharedVolumeFuseProcessMatchesLocked(m *sharedVolumeMount, process sharedVolumeFuseProcess) bool {
	return m.fuseGeneration == process.generation &&
		m.FuseCmd == process.cmd &&
		m.FusePID == process.pid &&
		m.FuseStart == process.start &&
		m.FuseScope == process.scope &&
		m.fuseDone == process.done
}

// adoptSharedVolumeFuseProcess gives every successful Cmd.Start a distinct
// lifecycle. It installs the sole Wait owner before returning, so callers can
// immediately probe or roll back without racing a second Wait or inheriting a
// prior generation's closed done channel.
func adoptSharedVolumeFuseProcess(m *sharedVolumeMount, cmd *exec.Cmd, rcSocket string) sharedVolumeFuseProcess {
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
		rcSocket:   rcSocket,
		scope:      m.FuseScope,
	}
	m.FuseCmd, m.RCSocket = cmd, rcSocket
	m.FusePID, m.FuseStart = pid, start
	m.fuseDone = done
	m.fuseProcMu.Unlock()
	startSharedVolumeFuseWaiter(m, process)
	return process
}

// startSharedVolumeFuseWaiter installs the sole Wait owner for one adopted
// rclone generation. An old waiter may finish after recovery has adopted a
// replacement; the complete process tuple prevents it from clearing the new
// child or closing the replacement's completion signal. Unexpected exit keeps
// the PID/start/socket identity as a reaped-generation proof until the exact
// stale FUSE superblock is detached; intentional stop clears it afterwards.
func startSharedVolumeFuseWaiter(m *sharedVolumeMount, process sharedVolumeFuseProcess) {
	if m == nil || process.cmd == nil || process.cmd.Process == nil || process.done == nil {
		return
	}
	go func() {
		_ = process.cmd.Wait() // sole Wait owner for this adopted rclone child
		m.fuseProcMu.Lock()
		if sharedVolumeFuseProcessMatchesLocked(m, process) {
			m.FuseCmd = nil
			m.fuseDone = nil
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
			if err := stopRecordedSharedVolumeProcess(process.pid, process.start, process.scope); err != nil {
				return err
			}
			m.fuseProcMu.Lock()
			if sharedVolumeFuseProcessMatchesLocked(m, process) {
				m.FusePID, m.FuseStart = 0, 0
				m.FuseScope = ""
				m.RCSocket = ""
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
		// Cmd.Wait reaps only the systemd-run wrapper. Do not clear the durable
		// tuple until the wrapper's process group and transient scope are both
		// proven gone; rclone may otherwise survive as an invisible writer.
		if err := stopRecordedSharedVolumeProcess(process.pid, process.start, process.scope); err != nil {
			return err
		}

		m.fuseProcMu.Lock()
		if m.fuseGeneration == process.generation && m.FuseCmd == nil && m.FusePID == process.pid && m.FuseStart == process.start && m.fuseDone == nil {
			m.FusePID, m.FuseStart = 0, 0
			m.FuseScope = ""
			m.RCSocket = ""
		}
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
func sharedVolumeProcessGroupAbsent(pid int) (bool, error) {
	if pid <= 0 {
		return false, fmt.Errorf("shared-volume process group is incomplete")
	}
	err := syscall.Kill(-pid, 0)
	if err == nil || err == syscall.EPERM {
		return false, nil
	}
	if err == syscall.ESRCH {
		return true, nil
	}
	return false, fmt.Errorf("inspect shared-volume process group %d: %w", pid, err)
}

func validAnySharedVolumeProcessScope(scope string) bool {
	return validSharedVolumeProcessScope(scope, "fuse") || validSharedVolumeProcessScope(scope, "virtiofs") || validSharedVolumeProcessScope(scope, "jfs")
}

type sharedVolumeSystemdScopeState struct {
	LoadState    string
	ActiveState  string
	SubState     string
	ControlGroup string
}

var (
	sharedVolumeScopeStateForStop       = sharedVolumeSystemdScopeStateForStop
	sharedVolumeScopeCgroupEmptyForStop = sharedVolumeSystemdScopeCgroupEmpty
	sharedVolumeScopeSignalForStop      = sharedVolumeSystemdScopeSignal
)

const sharedVolumeSystemctlTimeout = 750 * time.Millisecond

func sharedVolumeSystemdScopeStateForStop(scope string) (sharedVolumeSystemdScopeState, error) {
	unit := scope + ".scope"
	ctx, cancel := context.WithTimeout(context.Background(), sharedVolumeSystemctlTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "systemctl", "show", "--no-page",
		"--property=LoadState", "--property=ActiveState", "--property=SubState", "--property=ControlGroup", unit).CombinedOutput()
	if err != nil {
		if ctx.Err() != nil {
			return sharedVolumeSystemdScopeState{}, fmt.Errorf("inspect shared-volume process scope %s: %w", scope, ctx.Err())
		}
		return sharedVolumeSystemdScopeState{}, fmt.Errorf("inspect shared-volume process scope %s: %w: %s", scope, err, strings.TrimSpace(string(out)))
	}
	state := sharedVolumeSystemdScopeState{}
	for _, line := range strings.Split(string(out), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		switch key {
		case "LoadState":
			state.LoadState = value
		case "ActiveState":
			state.ActiveState = value
		case "SubState":
			state.SubState = value
		case "ControlGroup":
			state.ControlGroup = value
		}
	}
	if state.LoadState == "" {
		return sharedVolumeSystemdScopeState{}, fmt.Errorf("inspect shared-volume process scope %s: systemd returned no LoadState", scope)
	}
	return state, nil
}

// sharedVolumeSystemdScopeCgroupEmpty proves the exact transient scope no
// longer contains any process. cgroup.events' populated flag covers descendants
// too; checking only cgroup.procs would miss a surviving helper sub-cgroup.
// sharedVolumeSystemdScopeCgroupEmpty proves a transient scope holds no
// processes, from the cgroup systemd reports for it.
//
// THE SLICE IS NOT AT THE ROOT OF THE HIERARCHY. systemd derives slice nesting
// from the unit NAME, so `pt-vms.slice` is a child of `pt.slice` and every scope
// in it is reported at `/pt.slice/pt-vms.slice/<scope>.scope`. Demanding a
// `/pt-vms.slice/` PREFIX therefore rejected the path systemd actually returns —
// on every host, for every scope — and turned "prove this daemon is gone" into a
// hard error. Live consequence, reproduced on the rig: starting a stopped
// sandbox that carried a JuiceFS attachment failed with "daemon cleanup is
// uncertain" for ever, because an empty leftover scope could never be proven
// empty. Accept the slice wherever the hierarchy puts it; the exact scope-name
// suffix, the membership of pt-vms.slice and the traversal guard are what make
// the path safe, not its depth.
func sharedVolumeSystemdScopeCgroupEmpty(scope, controlGroup string) (bool, error) {
	if controlGroup == "" {
		controlGroup = "/pt-vms.slice/" + scope + ".scope"
	}
	if !strings.HasPrefix(controlGroup, "/") || !strings.Contains(controlGroup, "/pt-vms.slice/") ||
		!strings.HasSuffix(controlGroup, "/"+scope+".scope") || strings.Contains(controlGroup, "..") {
		return false, fmt.Errorf("invalid shared-volume scope cgroup %q", controlGroup)
	}
	path := filepath.Join("/sys/fs/cgroup", strings.TrimPrefix(controlGroup, "/"), "cgroup.events")
	b, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return true, nil
	}
	if err != nil {
		return false, fmt.Errorf("inspect shared-volume scope cgroup %s: %w", scope, err)
	}
	for _, line := range strings.Split(string(b), "\n") {
		if strings.TrimSpace(line) == "populated 0" {
			return true, nil
		}
	}
	return false, nil
}

func sharedVolumeSystemdScopeSignal(scope, signal string) error {
	unit := scope + ".scope"
	ctx, cancel := context.WithTimeout(context.Background(), sharedVolumeSystemctlTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "systemctl", "kill", "--kill-who=all", "--signal="+signal, unit).CombinedOutput()
	if err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("signal shared-volume process scope %s: %w", scope, ctx.Err())
		}
		return fmt.Errorf("signal shared-volume process scope %s: %w: %s", scope, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// sharedVolumeScopeGone accepts an exact scope only once cgroup.events proves
// it empty (or the cgroup is absent). systemd can retain an otherwise harmless
// transient unit in loaded/deactivating/inactive/failed state while its GC runs;
// unit state alone must neither create a false failure nor create a false
// success. Unknown unit states still fail closed.
func sharedVolumeScopeGone(scope string) (bool, sharedVolumeSystemdScopeState, error) {
	state, err := sharedVolumeScopeStateForStop(scope)
	if err != nil {
		return false, state, err
	}
	switch state.LoadState {
	case "not-found":
		// A removed unit normally has no state fields, but accept the stable
		// inactive/dead pair returned by older systemd versions too.
		if state.ActiveState != "" && state.ActiveState != "inactive" {
			return false, state, fmt.Errorf("shared-volume process scope %s has impossible not-found state %s/%s", scope, state.ActiveState, state.SubState)
		}
	case "loaded":
		switch state.ActiveState {
		case "active", "activating", "deactivating", "inactive", "failed":
			// The exact cgroup proof below decides whether any child remains.
		default:
			return false, state, fmt.Errorf("shared-volume process scope %s has unknown active state %q", scope, state.ActiveState)
		}
	default:
		return false, state, fmt.Errorf("shared-volume process scope %s has unknown load state %q", scope, state.LoadState)
	}
	empty, err := sharedVolumeScopeCgroupEmptyForStop(scope, state.ControlGroup)
	if err != nil {
		return false, state, err
	}
	if !empty {
		return false, state, nil
	}
	return true, state, nil
}

type sharedVolumeScopeRegistrar struct {
	pid   int
	start uint64
}

var (
	sharedVolumeScopeRegistrarsForStop         = sharedVolumeSystemdScopeRegistrars
	sharedVolumeScopeRegistrarSignalForStop    = sharedVolumeSystemdScopeRegistrarSignal
	sharedVolumeScopeStableAbsencePauseForStop = time.Sleep
)

// sharedVolumeSystemdScopeRegistrars finds only direct `systemd-run` children
// whose exact --unit value matches this pre-recorded scope. This closes the
// pre-registration crash window: immediately after exec.Cmd.Start succeeds,
// systemd-run can exist before it has registered the scope or entered its
// cgroup, so scope/cgroup absence alone is not death proof.
func sharedVolumeSystemdScopeRegistrars(scope string) ([]sharedVolumeScopeRegistrar, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, fmt.Errorf("list processes for shared-volume scope registrar: %w", err)
	}
	if len(entries) > 32768 {
		return nil, fmt.Errorf("too many processes while inspecting shared-volume scope registrar")
	}
	wantUnit := "--unit=" + scope
	registrars := make([]sharedVolumeScopeRegistrar, 0, 1)
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 0 {
			continue
		}
		cmdline, err := procCmdline(entry.Name())
		if os.IsNotExist(err) || errors.Is(err, errProcWedged) {
			continue // exited, or wedged inside its own exit (procread.go)
		}
		if err != nil {
			return nil, fmt.Errorf("inspect shared-volume scope registrar pid=%d: %w", pid, err)
		}
		args := strings.Split(strings.TrimSuffix(string(cmdline), "\x00"), "\x00")
		if len(args) == 0 || filepath.Base(args[0]) != "systemd-run" {
			continue
		}
		matched := false
		for _, arg := range args[1:] {
			if arg == wantUnit {
				matched = true
				break
			}
		}
		if !matched {
			continue
		}
		start, err := sharedVolumeProcStartTicks(pid)
		if sharedVolumeProcGone(err) {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("inspect shared-volume scope registrar identity pid=%d: %w", pid, err)
		}
		registrars = append(registrars, sharedVolumeScopeRegistrar{pid: pid, start: start})
	}
	return registrars, nil
}

func sharedVolumeSystemdScopeRegistrarSignal(registrar sharedVolumeScopeRegistrar, sig syscall.Signal) error {
	if registrar.pid <= 0 || registrar.start == 0 || !sharedVolumeRecordedProcessAlive(registrar.pid, registrar.start) {
		return nil // it exited after our exact /proc snapshot; the next proof pass observes that
	}
	if err := syscall.Kill(registrar.pid, sig); err != nil && err != syscall.ESRCH {
		return fmt.Errorf("signal shared-volume scope registrar pid=%d: %w", registrar.pid, err)
	}
	return nil
}

// sharedVolumePendingScopeAbsent is stricter than sharedVolumeScopeGone. It is
// used only for persisted {pid:0,start:0,scope} intent: two consecutive passes
// must see a *not-found* scope, an empty/absent exact cgroup, and no matching
// registrar. Loaded-but-empty scopes are ordinary clean termination for a
// known PID, but are unsafe here because a late systemd-run registration can
// still create the scope after this host clears its only recovery metadata.
func sharedVolumePendingScopeAbsent(scope string) (bool, error) {
	for pass := 0; pass < 2; pass++ {
		state, err := sharedVolumeScopeStateForStop(scope)
		if err != nil {
			return false, err
		}
		if state.LoadState == "not-found" {
			if state.ActiveState != "" && state.ActiveState != "inactive" {
				return false, fmt.Errorf("shared-volume pending process scope %s has impossible not-found state %s/%s", scope, state.ActiveState, state.SubState)
			}
		} else if state.LoadState == "loaded" {
			switch state.ActiveState {
			case "active", "activating", "deactivating", "inactive", "failed":
				return false, nil // PID-zero recovery may not clear a late registrar's scope.
			default:
				return false, fmt.Errorf("shared-volume pending process scope %s has unknown active state %q", scope, state.ActiveState)
			}
		} else {
			return false, fmt.Errorf("shared-volume pending process scope %s has unknown load state %q", scope, state.LoadState)
		}
		if state.LoadState != "not-found" {
			return false, nil
		}
		empty, err := sharedVolumeScopeCgroupEmptyForStop(scope, state.ControlGroup)
		if err != nil {
			return false, err
		}
		if !empty {
			return false, nil
		}
		registrars, err := sharedVolumeScopeRegistrarsForStop(scope)
		if err != nil {
			return false, err
		}
		if len(registrars) != 0 {
			return false, nil
		}
		if pass == 0 {
			sharedVolumeScopeStableAbsencePauseForStop(50 * time.Millisecond)
		}
	}
	return true, nil
}

func stopPendingSharedVolumeScope(scope string) error {
	if scope == "" {
		return nil
	}
	if !validAnySharedVolumeProcessScope(scope) {
		return fmt.Errorf("invalid shared-volume process scope")
	}
	terminateRegistrars := func(sig syscall.Signal) error {
		registrars, err := sharedVolumeScopeRegistrarsForStop(scope)
		if err != nil {
			return err
		}
		for _, registrar := range registrars {
			if err := sharedVolumeScopeRegistrarSignalForStop(registrar, sig); err != nil {
				return err
			}
		}
		return nil
	}
	for _, phase := range []struct {
		signal syscall.Signal
		name   string
	}{
		{signal: syscall.SIGTERM, name: "TERM"},
		{signal: syscall.SIGKILL, name: "KILL"},
	} {
		for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
			absent, err := sharedVolumePendingScopeAbsent(scope)
			if err != nil || absent {
				return err
			}
			state, err := sharedVolumeScopeStateForStop(scope)
			if err != nil {
				return err
			}
			if state.LoadState == "loaded" {
				if err := sharedVolumeScopeSignalForStop(scope, phase.name); err != nil {
					return err
				}
			}
			if err := terminateRegistrars(phase.signal); err != nil {
				return err
			}
		}
	}
	return fmt.Errorf("shared-volume pending process scope %s could not be proven absent before recovery metadata would be cleared", scope)
}

// stopRecordedSharedVolumeScope is the recovery path for a child spawned after
// its scope intent reached disk but before a host-agent SIGKILL allowed the PID
// tuple to be persisted. Scope identity is non-secret and generation-specific;
// it is therefore the only safe handle in that narrow crash window.
func stopRecordedSharedVolumeScope(scope string) error {
	if scope == "" {
		return nil
	}
	if !validAnySharedVolumeProcessScope(scope) {
		return fmt.Errorf("invalid shared-volume process scope")
	}
	gone, _, err := sharedVolumeScopeGone(scope)
	if err != nil || gone {
		return err
	}
	if err := sharedVolumeScopeSignalForStop(scope, "TERM"); err != nil {
		return err
	}
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
		gone, _, err = sharedVolumeScopeGone(scope)
		if err != nil || gone {
			return err
		}
	}
	if err := sharedVolumeScopeSignalForStop(scope, "KILL"); err != nil {
		return err
	}
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
		gone, _, err = sharedVolumeScopeGone(scope)
		if err != nil || gone {
			return err
		}
	}
	return fmt.Errorf("shared-volume inherited process scope %s survived SIGKILL or remains registered", scope)
}

// stopRecordedSharedVolumeProcess is for a child left behind by a previous
// agent. It must prove the *whole* original process group is gone, not merely
// observe that the direct systemd-run leader exited. If the leader has gone but
// a member remains, no signal is safe (the PID could be recycled); preserve the
// metadata and return an observable error for manual/retry recovery.
func stopRecordedSharedVolumeProcess(pid int, start uint64, scope string) error {
	if pid <= 0 || start == 0 {
		return stopPendingSharedVolumeScope(scope)
	}
	dead, err := sharedVolumeRecordedProcessConfirmedDead(pid, start)
	if err != nil {
		return err
	}
	if dead {
		// A dead/reused wrapper PID never proves its transient scope is empty.
		// Do this before clearing metadata so an inherited stale PID cannot
		// short-circuit cleanup of a surviving rclone/virtiofsd child.
		return stopRecordedSharedVolumeScope(scope)
	}
	// kill(0) and start ticks both continue to succeed for a zombie. It has no
	// executable I/O left and SIGKILL cannot reap it; only its parent can Wait.
	// Still prove the exact scope/registrar is gone and that no live process
	// remains in its group before allowing inherited cleanup to converge.
	if state, stateErr := sharedVolumeProcState(pid); stateErr == nil && state.start == start && state.exited() && scope != "" {
		if err := stopPendingSharedVolumeScope(scope); err != nil {
			return err
		}
		live, err := sharedVolumeProcessGroupHasLiveMembers(pid)
		if err != nil {
			return err
		}
		if !live {
			return nil
		}
		return fmt.Errorf("shared-volume exited wrapper pid=%d still has a live process group; preserving recovery metadata", pid)
	}
	if !sharedVolumeRecordedProcessAlive(pid, start) {
		if scope != "" {
			if err := stopRecordedSharedVolumeScope(scope); err != nil {
				return err
			}
			absent, err := sharedVolumeProcessGroupAbsent(pid)
			if err != nil {
				return err
			}
			if absent {
				return nil
			}
		}
		return fmt.Errorf("shared-volume inherited rclone pid=%d leader is gone but its process group remains live; preserving recovery metadata", pid)
	}
	if !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGTERM) {
		return fmt.Errorf("shared-volume inherited rclone pid=%d could not be safely signalled; preserving recovery metadata", pid)
	}
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
		dead, err = sharedVolumeRecordedProcessConfirmedDead(pid, start)
		if err != nil || dead {
			if err != nil {
				return err
			}
			return stopRecordedSharedVolumeScope(scope)
		}
	}
	if !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGKILL) {
		dead, err = sharedVolumeRecordedProcessConfirmedDead(pid, start)
		if err != nil || dead {
			if err != nil {
				return err
			}
			return stopRecordedSharedVolumeScope(scope)
		}
		return fmt.Errorf("shared-volume inherited rclone pid=%d leader exited but its process group remains live; preserving recovery metadata", pid)
	}
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
		dead, err = sharedVolumeRecordedProcessConfirmedDead(pid, start)
		if err != nil || dead {
			if err != nil {
				return err
			}
			return stopRecordedSharedVolumeScope(scope)
		}
	}
	return fmt.Errorf("shared-volume inherited rclone process group led by pid=%d survived SIGKILL", pid)
}

type sharedVolumeVFSStats struct {
	DiskCache *struct {
		ErroredFiles      int64 `json:"erroredFiles"`
		UploadsInProgress int64 `json:"uploadsInProgress"`
		UploadsQueued     int64 `json:"uploadsQueued"`
	} `json:"diskCache"`
}

func sharedVolumeRCCall(ctx context.Context, socket, endpoint string, out any) error {
	return sharedVolumeRCCallWithBody(ctx, socket, endpoint, map[string]any{}, out)
}

// sharedVolumeRCCallWithBody is the sole route to the private rclone RC
// socket. Its caller supplies only locally-derived, non-secret parameters;
// credentials remain exclusively in rclone's root-only config file. Keeping
// this transport Unix-only matters because RC operations can otherwise operate
// on arbitrary rclone filesystems as the host-agent user.
func sharedVolumeRCCallWithBody(ctx context.Context, socket, endpoint string, body any, out any) error {
	if socket == "" {
		return fmt.Errorf("rclone RC socket is unavailable")
	}
	if !filepath.IsAbs(socket) {
		return fmt.Errorf("rclone RC socket path is invalid")
	}
	// Recovery may adopt a socket created before this agent started. Re-check the
	// type and restrictive mode at every control-plane use instead of assuming
	// the readiness-time chmod is still true.
	if err := secureSharedVolumeRCSocket(socket); err != nil {
		return err
	}
	dialer := net.Dialer{}
	transport := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", socket)
		},
	}
	defer transport.CloseIdleConnections()
	// The URL host is deliberately inert: DialContext always reaches the
	// attachment's Unix socket and proxy use is disabled.
	payload, err := json.Marshal(body)
	if err != nil {
		return fmt.Errorf("encode rclone RC %s request: %w", endpoint, err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://rclone-rc"+endpoint, strings.NewReader(string(payload)))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	response, err := (&http.Client{Transport: transport, Timeout: 2 * time.Second}).Do(req)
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
func sharedVolumeRCStats(ctx context.Context, socket string) (sharedVolumeVFSStats, error) {
	var stats sharedVolumeVFSStats
	if err := sharedVolumeRCCall(ctx, socket, "/vfs/stats", &stats); err != nil {
		return sharedVolumeVFSStats{}, err
	}
	// VFS-off mounts intentionally omit diskCache. Callers that require a
	// write-back queue (the existing RO/direct-S3 path) enforce its presence;
	// gateway RW uses this response only as an authenticated RC readiness proof.
	return stats, nil
}

var sharedVolumeRCStatsFn = sharedVolumeRCStats

// sharedVolumeBackendReady performs a read-only exact-object probe through
// rclone's S3 backend. `operations/stat` of a unique, intentionally absent
// sentinel is a HEAD-like request for S3-compatible providers: rclone returns
// item:null for a 404 but surfaces authentication, TLS, DNS, timeout, and
// endpoint failures. It neither writes a marker nor lists the tenant's volume
// tree, and because it is an RC operation it bypasses the mounted FUSE/VFS
// caches completely.
func sharedVolumeBackendReady(ctx context.Context, socket, bucket, source, attachmentID string) error {
	if strings.TrimSpace(bucket) == "" || strings.TrimSpace(source) == "" {
		return fmt.Errorf("shared-volume backend readiness has incomplete remote identity")
	}
	if err := validateSharedID("attachment_id", attachmentID); err != nil {
		return err
	}
	if err := validateSharedSubpath(source); err != nil {
		return fmt.Errorf("shared-volume backend readiness source is invalid: %w", err)
	}
	// The sentinel contains only the validated attachment ID and is never
	// created. A customer object at this unusual exact key is also harmless:
	// either item result proves the authenticated backend path is reachable.
	probeName := ".platinum-volume-readiness-" + attachmentID
	var reply struct {
		Item any `json:"item"`
	}
	if err := sharedVolumeRCCallWithBody(ctx, socket, "/operations/stat", map[string]any{
		"fs":     "platinum-volume:" + bucket,
		"remote": source + "/" + probeName,
		"opt": map[string]any{
			"noModTime": true,
			"filesOnly": true,
		},
	}, &reply); err != nil {
		return fmt.Errorf("probe exact shared-volume backend path: %w", err)
	}
	return nil
}

var sharedVolumeBackendReadyFn = sharedVolumeBackendReady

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

// verifySharedVolumeRCIdentity proves that the private Unix endpoint belongs
// to this exact rclone PID and owns this exact mount/source. A stale socket
// from another process must never be accepted as a durability barrier.
func verifySharedVolumeRCIdentity(ctx context.Context, m *sharedVolumeMount) error {
	process := snapshotSharedVolumeFuseProcess(m)
	return verifySharedVolumeRCProcessIdentity(ctx, m, process)
}

func verifySharedVolumeRCProcessIdentity(ctx context.Context, m *sharedVolumeMount, process sharedVolumeFuseProcess) error {
	if process.pid <= 0 || process.start == 0 || process.rcSocket == "" {
		return fmt.Errorf("shared-volume rclone identity is incomplete")
	}
	var pidReply struct {
		PID int `json:"pid"`
	}
	if err := sharedVolumeRCCall(ctx, process.rcSocket, "/core/pid", &pidReply); err != nil {
		return fmt.Errorf("read rclone RC pid: %w", err)
	}
	if !sharedVolumeRecordedProcessAlive(process.pid, process.start) {
		return fmt.Errorf("shared-volume rclone supervisor identity is no longer live")
	}
	if pidReply.PID <= 0 {
		return fmt.Errorf("rclone RC returned an invalid PID")
	}
	if pidReply.PID != process.pid {
		group, err := sharedVolumeProcessGroupLeader(pidReply.PID)
		if err != nil || group != process.pid {
			return fmt.Errorf("rclone RC pid=%d is not in attachment process group %d", pidReply.PID, process.pid)
		}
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
			if disk == nil {
				return fmt.Errorf("shared-volume attachment %s rclone VFS stats omitted disk cache; preserving rclone and cache", attachmentID)
			}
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
	if m.Mode == "rw" {
		if m.WriteGateway == nil {
			return fmt.Errorf("shared-volume attachment %s RW flush has no quota gateway", m.AttachmentID)
		}
		// Gateway v1 has VFS caching off: guest close is synchronous with the
		// loopback proxy, whose durable spool and CP ledger own recovery. Still
		// query the exact rclone RC endpoint and reject any surprise disk cache;
		// silently draining a cache here would reintroduce acknowledged bytes
		// outside the quota-aware spool.
		stats, err := sharedVolumeRCStatsFn(ctx, process.rcSocket)
		if err != nil {
			return fmt.Errorf("shared-volume attachment %s read RW rclone RC stats: %w", m.AttachmentID, err)
		}
		if stats.DiskCache != nil {
			return fmt.Errorf("shared-volume attachment %s RW rclone unexpectedly has a VFS disk cache; preserving state", m.AttachmentID)
		}
		return nil
	}
	return waitForSharedVolumeRcloneDrain(ctx, m.AttachmentID, process.rcSocket)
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

func detachConfirmedDeadSharedVolumeFuseMount(hostMount string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var out []byte
	var err error
	if binary, lookErr := exec.LookPath("fusermount3"); lookErr == nil {
		out, err = exec.CommandContext(ctx, binary, "-uz", hostMount).CombinedOutput()
	} else {
		out, err = exec.CommandContext(ctx, "umount", "-l", hostMount).CombinedOutput()
	}
	if ctx.Err() == context.DeadlineExceeded {
		return fmt.Errorf("detach confirmed-dead shared-volume FUSE mount timed out")
	}
	if err != nil {
		return fmt.Errorf("detach confirmed-dead shared-volume FUSE mount: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return requireSharedVolumeMountAbsent(hostMount, "recovering confirmed-dead rclone")
}

var sharedVolumeMountStateForDrain = sharedVolumeMountState
var detachConfirmedDeadSharedVolumeFuseMountForDrain = detachConfirmedDeadSharedVolumeFuseMount

func restartRetainedSharedVolumeFuseForDrain(m *sharedVolumeMount, c sharedVolumeConfig) error {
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

var restartRetainedSharedVolumeFuseForDrainFn = restartRetainedSharedVolumeFuseForDrain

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
	fstype, mountSource, mounted, err := sharedVolumeMountStateForDrain(m.HostMount)
	if err != nil {
		return fmt.Errorf("inspect retained shared-volume mount: %w", err)
	}
	if mounted {
		inherited := snapshotSharedVolumeFuseProcess(m)
		if m.cleanupPhase == sharedVolumeRcloneAbortedPhase {
			if sharedVolumeRecordedProcessAlive(inherited.pid, inherited.start) {
				return fmt.Errorf("shared-volume attachment %s aborted rclone is unexpectedly still alive; refusing a second writer", m.AttachmentID)
			}
			if err := detachAbortedSharedVolumeFuseMount(m.HostMount); err != nil {
				return fmt.Errorf("retry aborted recovery rclone mount cleanup: %w", err)
			}
		} else {
			dead, identityErr := sharedVolumeRecordedProcessConfirmedDead(inherited.pid, inherited.start)
			if identityErr != nil {
				return fmt.Errorf("shared-volume attachment %s mounted rclone death is unproven: %w", m.AttachmentID, identityErr)
			}
			if !dead {
				return nil // the ordinary RC drain below remains authority for a live process
			}
			if !m.guestDetached && (m.guestMountMayExist || m.deviceMayExist) {
				return fmt.Errorf("shared-volume attachment %s rclone died beneath a potentially live guest; stop/start is required before backend recovery", m.AttachmentID)
			}
			c, configErr := sharedVolumeConfigFromEnv()
			if configErr != nil {
				return configErr
			}
			m.Source = sharedVolumeSource(c, m.OrgID, m.VolumeID, m.Subpath)
			wantSource := "platinum-volume:" + c.Bucket + "/" + m.Source
			if fstype != "fuse.rclone" || mountSource != wantSource {
				return fmt.Errorf("shared-volume attachment %s dead mount is %s from %s, want fuse.rclone from %s", m.AttachmentID, fstype, mountSource, wantSource)
			}
			if err := detachConfirmedDeadSharedVolumeFuseMountForDrain(m.HostMount); err != nil {
				return err
			}
			m.fuseProcMu.Lock()
			if sharedVolumeFuseProcessMatchesLocked(m, inherited) {
				m.FuseCmd = nil
				m.FusePID, m.FuseStart = 0, 0
				m.fuseDone = nil
				m.RCSocket = ""
			}
			m.fuseProcMu.Unlock()
			m.cleanupPhase = "dead-rclone-detached"
			if err := writeSharedVolumeMeta(m); err != nil {
				return fmt.Errorf("persist confirmed-dead rclone detach: %w", err)
			}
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
	return restartRetainedSharedVolumeFuseForDrainFn(m, c)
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
	if m.WriteGateway != nil {
		// rclone is now stopped, so no request can add a new spool record. Resolve
		// the durable WAL while its quota filesystem is still mounted; otherwise a
		// lost CP response could be hidden by an apparently clean transport drain.
		if err := m.WriteGateway.recoverVirtualMultipart(context.Background()); err != nil {
			return fmt.Errorf("recover write gateway before cache teardown: %w", err)
		}
	}
	if m.preserveGatewaySpool && m.Mode == "rw" {
		if err := unmountSharedVolumeCacheQuotaPreservingImage(m.HostMount); err != nil {
			return err
		}
	} else if err := teardownSharedVolumeCacheQuota(m.HostMount); err != nil {
		return err
	}
	if !m.preserveGatewaySpool {
		releaseSharedVolumeCacheBudget(m.AttachmentID)
	}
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
	scope := sharedVolumeScopeFromCommand(cmd)
	hasIdentity := pid > 0 && start != 0
	if !hasIdentity || !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGTERM) {
		_ = cmd.Process.Signal(syscall.SIGTERM)
	}
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	select {
	case <-done:
		if !hasIdentity {
			if err := stopRecordedSharedVolumeScope(scope); err != nil {
				return err
			}
			return fmt.Errorf("shared-volume virtiofsd process identity was unavailable; wrapper was reaped but process-group cleanup is unproven")
		}
		return stopRecordedSharedVolumeProcess(pid, start, scope)
	case <-time.After(500 * time.Millisecond):
		if !hasIdentity || !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGKILL) {
			_ = cmd.Process.Signal(syscall.SIGKILL)
		}
		select {
		case <-done:
			if !hasIdentity {
				if err := stopRecordedSharedVolumeScope(scope); err != nil {
					return err
				}
				return fmt.Errorf("shared-volume virtiofsd process identity was unavailable; wrapper was reaped but process-group cleanup is unproven")
			}
			return stopRecordedSharedVolumeProcess(pid, start, scope)
		case <-time.After(2 * time.Second):
			return fmt.Errorf("shared-volume virtiofsd pid=%d survived SIGKILL", cmd.Process.Pid)
		}
	}
}

func sharedVolumeScopeFromCommand(cmd *exec.Cmd) string {
	if cmd == nil {
		return ""
	}
	for _, arg := range cmd.Args {
		if !strings.HasPrefix(arg, "--unit=") {
			continue
		}
		scope := strings.TrimPrefix(arg, "--unit=")
		if validAnySharedVolumeProcessScope(scope) {
			return scope
		}
		return ""
	}
	return ""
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
	m.virtiofsStopErr = nil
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
		m.virtiofsProcMu.Lock()
		pid, start, scope := m.VirtiofsPID, m.VirtiofsStart, m.VirtiofsScope
		m.virtiofsProcMu.Unlock()
		_ = cmd.Wait() // sole Wait owner, including an attach-time early exit
		// A waitable systemd-run wrapper is not the storage daemon's lifecycle
		// proof. Refuse to clear its metadata or respawn a replacement until the
		// original process group and exact transient scope are both gone.
		if err := stopRecordedSharedVolumeProcess(pid, start, scope); err != nil {
			err = fmt.Errorf("shared-volume attachment %s virtiofsd wrapper exited but cleanup is unproven: %w", m.AttachmentID, err)
			m.virtiofsProcMu.Lock()
			m.virtiofsStopErr = err
			m.virtiofsProcMu.Unlock()
			log.Printf("[host-agent] %v", err)
			captureErr(err, "shared-volume-virtiofsd", map[string]string{"attachment": m.AttachmentID, "sandbox": m.SandboxID, "phase": "whole-group-reap"})
			return
		}
		m.virtiofsProcMu.Lock()
		if m.VirtiofsCmd == cmd {
			// A completed Cmd retains its numeric PID. Clear it immediately so
			// later teardown cannot signal a recycled process group or Wait twice.
			m.VirtiofsCmd = nil
			m.VirtiofsPID, m.VirtiofsStart = 0, 0
			m.VirtiofsScope = ""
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
		// RW may be either a legacy record or a valid quota-gateway v1 writer.
		// The remediation worker revalidates metadata plus the root-only gateway
		// WAL under the attachment lock before deciding: legacy state drains; v1
		// quiesces, resolves its WAL, and remounts through the gateway.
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
		newCmd, newPID, newStart, err := startSharedVolumeVirtiofsd(m, cpu, ramMb, m.HostMount, m.SocketPath, filepath.Dir(m.HostMount))
		if err != nil {
			err = fmt.Errorf("shared-volume attachment %s virtiofsd respawn: %w", m.AttachmentID, err)
			log.Printf("[host-agent] %v", err)
			captureErr(err, "shared-volume-virtiofsd", map[string]string{"attachment": m.AttachmentID, "sandbox": m.SandboxID})
			return
		}
		// startSharedVolumeVirtiofsd verifies and durably records the child, but
		// the process can still exit in the interval before this supervisor
		// publishes it into the live attachment. Re-check the exact PID/start
		// identity at that final publication boundary; a dead replacement is
		// reaped here instead of becoming a stale live handle.
		publishedPID, publishedStart, verifyErr := verifiedSharedVolumeVirtiofsIdentity(newCmd)
		if verifyErr != nil || publishedPID != newPID || publishedStart != newStart {
			if verifyErr == nil {
				verifyErr = fmt.Errorf("identity changed from %d/%d to %d/%d", newPID, newStart, publishedPID, publishedStart)
				_ = stopUnsupervisedSharedVirtiofsd(newCmd)
			}
			err = fmt.Errorf("shared-volume attachment %s virtiofsd respawn publication: %w", m.AttachmentID, verifyErr)
			log.Printf("[host-agent] %v", err)
			captureErr(err, "shared-volume-virtiofsd", map[string]string{"attachment": m.AttachmentID, "sandbox": m.SandboxID, "phase": "publication"})
			return
		}
		if sharedVolumeStopping(m) {
			_ = stopUnsupervisedSharedVirtiofsd(newCmd)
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
			err = fmt.Errorf("shared-volume attachment %s: persist respawned virtiofsd identity: %w", m.AttachmentID, err)
			log.Printf("[host-agent] %v", err)
			captureErr(err, "shared-volume-virtiofsd", map[string]string{"attachment": m.AttachmentID, "sandbox": m.SandboxID, "phase": "persistence"})
			// The replacement has no safely durable lifecycle publication. Do not
			// leave an unowned root daemon serving a guest just because the first
			// daemon exited cleanly: fence the supervisor, terminate this exact
			// child, and loop once solely to reap it before reporting degraded.
			m.virtiofsStopOnce.Do(func() { close(m.virtiofsStop) })
			if !signalRecordedSharedVolumeProcessGroup(newPID, newStart, syscall.SIGTERM) && newCmd.Process != nil {
				_ = newCmd.Process.Signal(syscall.SIGTERM)
			}
			cmd = newCmd
			continue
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
	m.virtiofsStopErr = nil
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
		scope := m.VirtiofsScope
		m.virtiofsProcMu.Unlock()
		if cmd != nil {
			if err := stopUnsupervisedSharedVirtiofsd(cmd); err != nil {
				return err
			}
			m.virtiofsProcMu.Lock()
			if m.VirtiofsCmd == cmd {
				m.VirtiofsCmd = nil
				m.VirtiofsPID, m.VirtiofsStart = 0, 0
				m.VirtiofsScope = ""
			}
			m.virtiofsProcMu.Unlock()
			return nil
		}
		if err := stopRecordedSharedVolumeProcess(pid, start, scope); err != nil {
			return err
		}
		m.virtiofsProcMu.Lock()
		m.VirtiofsPID, m.VirtiofsStart = 0, 0
		m.VirtiofsScope = ""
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
		m.virtiofsProcMu.Lock()
		err := m.virtiofsStopErr
		m.virtiofsProcMu.Unlock()
		return err
	case <-time.After(500 * time.Millisecond):
		if cmd != nil && cmd.Process != nil {
			if !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGKILL) {
				_ = cmd.Process.Signal(syscall.SIGKILL)
			}
		}
		select {
		case <-m.virtiofsDone:
			m.virtiofsProcMu.Lock()
			err := m.virtiofsStopErr
			m.virtiofsProcMu.Unlock()
			return err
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
	if m != nil && m.preserveGatewaySpool && m.Mode == "rw" {
		// A crash-stale v1 writer uses rclone with VFS off. Its only dirty bytes
		// are already fsync'd in the root-only quota-image spool, so restarting a
		// dead rclone merely to run the ordinary VFS flush would be both useless
		// and unsafe (the old loopback gateway credential is intentionally dead).
		m.cleanupPhase = "gateway-spool-preserved"
		if err := writeSharedVolumeMeta(m); err != nil {
			return err
		}
		return unmountSharedVolumeHostAfterFlush(m)
	}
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
		if m.WriteGateway != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			closeErr := m.WriteGateway.close(ctx)
			cancel()
			if closeErr != nil {
				// A failed close means CP still owns durable reservations. Preserve
				// config, quota image, and root-only WAL for recovery instead of
				// converting an uncertain write into an unrecoverable cleanup.
				return fmt.Errorf("close shared-volume write gateway during rollback: %w", closeErr)
			}
		}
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

// markSharedVolumeCleanupRequired is reserved for an unpublished attach that
// must be rolled back, or terminal sandbox deletion. A published attachment's
// explicit detach is still CP-attached until the command succeeds; marking it
// as cleanup debt before that acknowledgement would make startup destroy it
// instead of restoring the attached state after a host-agent crash.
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

func sharedVolumeRecoveryRequiresCleanup(meta sharedVolumeAttachmentMeta) bool {
	// CleanupRequired is an explicit ownership distinction, not an inference
	// from a guest-unmounted/device-removed/drained phase. Those phases can be a
	// crashed explicit detach that the CP still considers attached, and must be
	// replayed to attached on recovery.
	return meta.CleanupRequired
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
	// same virtio-fs filesystem. Include map_files because a MAP_SHARED mapping
	// can outlive its original descriptor. Stream a bounded reference snapshot
	// and require two consecutive clear scans so ordinary close/dup/mmap churn
	// cannot make one transiently clear pass authoritative. A still-live but
	// unreadable reference fails closed before the backend can be disconnected.
	iterations := int(timeout / (250 * time.Millisecond))
	if iterations < 2 {
		iterations = 2
	}
	script := "mount_id=" + shellQuote(mountID) + "; device_id=" + shellQuote(deviceID) + "; iteration=0; stable=0; " +
		"command -v find >/dev/null 2>&1 && command -v mktemp >/dev/null 2>&1 || { echo 'guest reference scan tools are unavailable' >&2; exit 81; }; " +
		"umask 077; scan_state=$(mktemp -d /tmp/pt-shared-ref-scan.XXXXXX) || { echo 'guest reference scan state could not be created' >&2; exit 82; }; " +
		"trap 'rm -rf -- \"$scan_state\"' EXIT HUP INT TERM; " +
		"while [ \"$iteration\" -lt " + fmt.Sprintf("%d", iterations) + " ]; do " +
		"busy=0; " +
		"references=$({ find /proc -mindepth 3 -maxdepth 3 -type l \\( -path '/proc/[0-9]*/fd/[0-9]*' -o -path '/proc/[0-9]*/map_files/*' \\) -print 2>/dev/null; printf '%s\\n' \"$?\" >\"$scan_state/find-status\"; } | awk 'NR <= 65537 { print } NR == 65537 { exit }'); enumeration_rc=$?; " +
		"if [ \"$enumeration_rc\" -ne 0 ]; then echo 'guest filesystem reference enumeration failed' >&2; exit 82; fi; " +
		"scanned=$(printf '%s\\n' \"$references\" | awk 'NF { count++ } END { print count + 0 }'); " +
		"case \"$scanned\" in *[!0-9]*|'') echo 'guest filesystem reference scan returned malformed count' >&2; exit 80;; esac; " +
		"if [ \"$scanned\" -gt 65536 ]; then echo 'guest filesystem reference scan limit exceeded' >&2; exit 72; fi; " +
		"find_status=$(cat \"$scan_state/find-status\" 2>/dev/null); case \"$find_status\" in *[!0-9]*|'') echo 'guest filesystem reference enumeration returned malformed status' >&2; exit 80;; esac; " +
		// BusyBox find has no -ignore_readdir_race. A disappearing PID is safe to
		// retry, while a persistent permission/read error can never count as clear
		// and therefore fails closed at the overall deadline.
		"if [ \"$find_status\" -ne 0 ]; then stable=0; iteration=$((iteration + 1)); sleep 0.25; continue; fi; " +
		"for reference in $references; do " +
		"[ -L \"$reference\" ] || continue; " +
		"reference_device=$(stat -Lc '%d' -- \"$reference\" 2>/dev/null); rc=$?; " +
		"if [ \"$rc\" -ne 0 ]; then if [ -L \"$reference\" ]; then echo 'guest filesystem reference became unreadable' >&2; exit 73; fi; continue; fi; " +
		"case \"$reference_device\" in *[!0-9]*|'') echo 'guest filesystem reference returned malformed device identity' >&2; exit 80;; esac; " +
		"if [ \"$reference_device\" = \"$device_id\" ]; then busy=1; break; fi; " +
		"done; " +
		"if [ \"$busy\" -eq 0 ]; then stable=$((stable + 1)); if [ \"$stable\" -ge 2 ]; then exit 0; fi; else stable=0; fi; " +
		"iteration=$((iteration + 1)); sleep 0.25; done; " +
		"echo 'guest still has live shared-volume filesystem references' >&2; exit 75"
	r, err := execFn(sandboxID, []string{"sh", "-c", script}, timeout+5*time.Second)
	if err != nil {
		return fmt.Errorf("inspect guest shared-volume filesystem references: %w", err)
	}
	rm, ok := r.(map[string]any)
	if !ok || exitCodeOf(rm) != 0 {
		return fmt.Errorf("guest shared-volume open-file drain failed (exit=%d): %s", exitCodeOf(rm), strings.TrimSpace(asString(rm["stderr"])))
	}
	return nil
}

// waitForSharedVolumeGuestMountNamespacesClear proves that no guest mount
// namespace still has this attachment's virtio-fs mount.  A parent-namespace
// umount alone is not enough: an unshare -m child can retain a live mount and
// continue issuing I/O after the parent has detached.  The tag is derived from
// the attachment ID rather than trusted from persisted metadata, and the guest
// scan fails closed on a live unreadable proc entry, malformed mountinfo, or a
// bounded-work cap.  Two consecutive clear scans close the exit/unshare race
// between a one-off clear result and remove-device.
func waitForSharedVolumeGuestMountNamespacesClear(sandboxID, attachmentID string, timeout time.Duration) error {
	return waitForSharedVolumeGuestMountNamespacesClearWith(guestExec, sandboxID, attachmentID, timeout)
}

func waitForSharedVolumeGuestMountNamespacesClearWith(execFn func(string, []string, time.Duration) (any, error), sandboxID, attachmentID string, timeout time.Duration) error {
	if err := validateSharedID("attachment_id", attachmentID); err != nil {
		return err
	}
	if timeout <= 0 {
		return fmt.Errorf("invalid guest shared-volume mount namespace fence timeout")
	}
	iterations := int(timeout / (250 * time.Millisecond))
	if iterations < 2 {
		iterations = 2
	}
	tag := sharedVolumeTag(attachmentID)
	// Keep this entirely in the guest: host /proc cannot see the sandbox's
	// child mount namespaces.  The aggregate line/process limits are per scan,
	// not just per mountinfo file, so an adversarial guest cannot stretch this
	// detach fence indefinitely by creating many namespaces.
	script := "tag=" + shellQuote(tag) + "; iteration=0; stable=0; " +
		"while [ \"$iteration\" -lt " + fmt.Sprintf("%d", iterations) + " ]; do " +
		// Do not accept a missing or overmounted /proc as proof that no child
		// namespace retained the mount.  Parse self first, then require the
		// numeric /proc scan below to observe at least one process as well.
		"self_result=$(awk -v tag=\"$tag\" -v max_lines=65536 '" +
		"{ count++; if (count > max_lines) { capped=1; exit } " +
		"sep=0; for (i=1; i<=NF; i++) if ($i == \"-\") { sep=i; break } " +
		"if (sep == 0 || sep + 2 > NF) { malformed=1; exit } " +
		"if ($(sep + 1) == \"virtiofs\" && $(sep + 2) == tag) found=1 } " +
		"END { if (capped) print \"cap:\" count; else if (malformed) print \"malformed:\" count; else if (found) print \"busy:\" count; else print \"clear:\" count }' /proc/self/mountinfo 2>/dev/null); self_rc=$?; " +
		"if [ \"$self_rc\" -ne 0 ]; then echo 'guest self mountinfo became unreadable' >&2; exit 77; fi; " +
		"case \"$self_result\" in clear:*|busy:*) self_count=${self_result#*:};; malformed:*) echo 'guest self mountinfo is malformed' >&2; exit 78;; cap:*) echo 'guest self mountinfo line limit exceeded' >&2; exit 74;; *) echo 'guest self mountinfo returned malformed scan result' >&2; exit 80;; esac; " +
		"case \"$self_count\" in *[!0-9]*|'') echo 'guest self mountinfo returned malformed line count' >&2; exit 80;; esac; " +
		"if [ \"$self_count\" -eq 0 ]; then echo 'guest self mountinfo was empty' >&2; exit 77; fi; " +
		"case \"$self_result\" in busy:*) echo 'guest still retains shared-volume mount in a mount namespace' >&2; exit 75;; esac; " +
		"busy=0; processes=0; lines=0; " +
		"for mountinfo in /proc/[0-9]*/mountinfo; do " +
		"[ -e \"$mountinfo\" ] || continue; processes=$((processes + 1)); " +
		"if [ \"$processes\" -gt 4096 ]; then echo 'guest mountinfo process limit exceeded' >&2; exit 76; fi; " +
		"remaining=$((65536 - lines)); if [ \"$remaining\" -le 0 ]; then echo 'guest mountinfo line limit exceeded' >&2; exit 74; fi; " +
		"result=$(awk -v tag=\"$tag\" -v max_lines=\"$remaining\" '" +
		"{ count++; if (count > max_lines) { capped=1; exit } " +
		"sep=0; for (i=1; i<=NF; i++) if ($i == \"-\") { sep=i; break } " +
		"if (sep == 0 || sep + 2 > NF) { malformed=1; exit } " +
		"if ($(sep + 1) == \"virtiofs\" && $(sep + 2) == tag) found=1 } " +
		"END { if (capped) print \"cap:\" count; else if (malformed) print \"malformed:\" count; else if (found) print \"busy:\" count; else print \"clear:\" count }' \"$mountinfo\" 2>/dev/null); rc=$?; " +
		"if [ \"$rc\" -ne 0 ]; then if [ -e \"$mountinfo\" ]; then echo 'guest mountinfo became unreadable' >&2; exit 77; fi; continue; fi; " +
		"case \"$result\" in clear:*|busy:*) count=${result#*:};; malformed:*) echo 'guest mountinfo is malformed' >&2; exit 78;; cap:*) echo 'guest mountinfo line limit exceeded' >&2; exit 74;; *) echo 'guest mountinfo returned malformed scan result' >&2; exit 80;; esac; " +
		"case \"$count\" in *[!0-9]*|'') echo 'guest mountinfo returned malformed line count' >&2; exit 80;; esac; " +
		"lines=$((lines + count)); if [ \"$lines\" -gt 65536 ]; then echo 'guest mountinfo line limit exceeded' >&2; exit 74; fi; " +
		"case \"$result\" in busy:*) busy=1; break;; esac; " +
		"done; " +
		"if [ \"$processes\" -eq 0 ]; then echo 'guest mountinfo process scan observed no processes' >&2; exit 77; fi; " +
		"if [ \"$busy\" -eq 0 ]; then stable=$((stable + 1)); if [ \"$stable\" -ge 2 ]; then exit 0; fi; else stable=0; fi; " +
		"iteration=$((iteration + 1)); sleep 0.25; " +
		"done; echo 'guest still retains shared-volume mount in a mount namespace' >&2; exit 75"
	r, err := execFn(sandboxID, []string{"sh", "-c", script}, timeout+5*time.Second)
	if err != nil {
		return fmt.Errorf("inspect guest shared-volume mount namespaces: %w", err)
	}
	rm, ok := r.(map[string]any)
	if !ok || exitCodeOf(rm) != 0 {
		return fmt.Errorf("guest shared-volume mount namespace fence failed (exit=%d): %s", exitCodeOf(rm), strings.TrimSpace(asString(rm["stderr"])))
	}
	return nil
}

// Guest publication verdicts. A virtio-fs mount already at the path is either
// this attachment's own earlier success or the unusable remains of a transport
// that has been replaced, and the two demand opposite answers, so the guest
// script reports which one it found instead of collapsing both to "mounted".
const (
	// A mount THIS invocation created has not answered yet. It is not evidence
	// of anything: mount(2) on virtio-fs returns as soon as FUSE_INIT is queued,
	// so a brand-new mount can be silent for a moment while the device finishes
	// probing and the daemon starts serving. Retryable, and never terminal.
	guestPublishExitFreshMountSilent  = 88
	guestPublishExitPlaceholderStuck  = 89 // the pt-held tmpfs barrier would not unmount
	guestPublishExitMountsUnreadable  = 90 // /proc/mounts could not be scanned at all
	guestPublishExitMountUnresponsive = 91 // a virtio-fs mount is here and does not answer
	guestPublishExitMkdirFailed       = 92 // the mount point could not be created
	guestPublishExitProbeUnavailable  = 93 // liveness of the existing mount cannot be bounded
)

// mountSharedVolumeInGuest waits for the hot-plugged virtio-fs PCI device to
// finish probing before treating the attachment as published. Cloud
// Hypervisor's add-fs returns once the PCI device is advertised, slightly
// before the guest driver is guaranteed to accept the tag. A single immediate
// mount therefore fails intermittently with exit 32. The /proc/mounts guard is
// intentionally metadata-only: stat(2), mountpoint(1), or any path lookup can
// block forever against a degraded FUSE session.
//
// That last sentence is the whole contract, and two things used to break it.
//
// The script opened with `mkdir -p -- <path>`, which stats the mount point
// before anything has looked at /proc/mounts. Against a mount whose virtio-fs
// device is gone that stat never returns: measured on a live guest, `mkdir -p`
// on such a path sits in
//
//	request_wait_answer -> __fuse_simple_request -> fuse_do_getattr
//
// for ever, so the publication attempt died on its own guard rather than on the
// mount. The /proc/mounts scan now runs first and nothing touches the path until
// that scan has said it is safe to.
//
// The scan itself then matched " <path> virtiofs " — fstype and location, never
// the transport. A mount left behind by a previous session matches that needle
// exactly, so the step reported the attachment published while every read under
// it blocked. It cannot be repaired in place either: once a virtio-fs device is
// removed from a guest while its FUSE session still has unanswered requests, the
// guest driver keeps its global mutex and EVERY later mount -t virtiofs in that
// guest blocks in virtio_fs_get_tree, including a healthy unrelated tag. So a
// stale mount is terminal for that guest and the only honest answer is to name
// it: the caller gets a distinct error instead of a false success, and the
// sandbox is repaired by unmounting BEFORE the snapshot, never after it.
// priorPublication says whether this host has ever published this tag into this
// guest before. It decides one thing only: whether a mount already at the path
// that does not answer may be diagnosed as a dead binding. On a first
// publication it cannot be one, so it never is.
func mountSharedVolumeInGuest(sandboxID, mountPath, tag, mode string, priorPublication bool) error {
	return mountSharedVolumeInGuestWith(guestExec, time.Sleep, sandboxID, mountPath, tag, mode, 25, priorPublication)
}

// guestPublishScript builds the publication script. It is a function of its
// arguments alone so the ordering the contract depends on — the /proc/mounts
// scan before anything that touches the path — is assertable without a guest.
func guestPublishScript(mountPath, tag, mode string, priorPublication bool) string {
	mountCommand := "mount -t virtiofs " + shellQuote(tag) + " " + shellQuote(mountPath)
	if mode == "ro" {
		mountCommand = "mount -t virtiofs -o ro " + shellQuote(tag) + " " + shellQuote(mountPath)
	}
	quoted := shellQuote(mountPath)
	// One procfs read classifies the path. Reading /proc/mounts never enters the
	// filesystem it describes, so this is the only inspection that is safe to run
	// before the path's state is known.
	classify := "state=$(awk -v p=" + quoted + " '$2 == p { src = $1; fs = $3 } " +
		"END { if (fs == \"\") print \"none\"; " +
		"else if (fs == \"virtiofs\") print \"virtiofs\"; " +
		"else if (src == \"" + juicefsHeldPlaceholderSource + "\" && fs == \"tmpfs\") print \"held\"; " +
		"else print \"other\" }' /proc/mounts) || exit " + strconv.Itoa(guestPublishExitMountsUnreadable) + "; "
	// A previously held path still carries the agent's read-only tmpfs barrier.
	// Remove exactly that placeholder first: mounting virtio-fs over it would
	// succeed but leave the barrier stacked underneath, so a later unmount would
	// silently reveal an unwritable path instead of a clean detach. Only the
	// exact pt-held/tmpfs pair is unmounted; anything else the guest put there
	// is left alone and the mount is allowed to fail loudly.
	dropPlaceholder := "umount " + quoted + " || exit " + strconv.Itoa(guestPublishExitPlaceholderStuck) + "; "
	makePoint := "mkdir -p -- " + quoted + " || exit " + strconv.Itoa(guestPublishExitMkdirFailed) + "; "
	// MOUNT(8) REPORTS ITS OWN FAILURE, ALWAYS.
	//
	// Cloud Hypervisor's add-fs returns once the PCI device is ADVERTISED,
	// slightly before the guest driver is guaranteed to accept the tag, so a
	// first mount routinely fails with mount(8)'s exit 32 and the caller's retry
	// loop exists for exactly that. Letting any later verdict overwrite that
	// status turns the ordinary device-probe race into a terminal diagnosis
	// about a transport that is in fact perfectly healthy.
	mountOrReport := mountCommand + " || exit $?; "
	// The only metadata op that ever touches the path, and it is bounded: a live
	// mount answers at once, a stale one never answers at all. `ls -d` is the
	// cheapest portable getattr; timeout(1) missing is reported as its own
	// verdict rather than guessed in either direction. The loop is what
	// separates "has not answered YET" from "is bound to a device that is gone":
	// a settling mount answers on a later pass, a corpse never does.
	probe := func(tries, failExit int) string {
		return "probe_try=0; while :; do " +
			"timeout 2 ls -d -- " + quoted + " >/dev/null 2>&1; rc=$?; " +
			"if [ \"$rc\" -eq 0 ]; then break; fi; " +
			"if [ \"$rc\" -eq 127 ]; then exit " + strconv.Itoa(guestPublishExitProbeUnavailable) + "; fi; " +
			"probe_try=$((probe_try + 1)); " +
			"if [ \"$probe_try\" -ge " + strconv.Itoa(tries) + " ]; then exit " + strconv.Itoa(failExit) + "; fi; " +
			"sleep 0.25; done; "
	}
	// A MOUNT IS PUBLISHED WHEN IT ANSWERS, NOT WHEN mount(8) EXITS 0.
	//
	// mount(2) against virtio-fs returns as soon as FUSE_INIT has been QUEUED:
	// virtio_fs_fill_super sends it as a background request, so a tag that
	// resolves to a driver instance whose device is gone mounts successfully and
	// appears in /proc/mounts, and only the first real operation blocks. That is
	// how a wedged sandbox came to read `running` with an `attached` row over a
	// mount that never answered.
	//
	// WHICH SILENCE IS TERMINAL DEPENDS ON WHO PUT THE MOUNT THERE.
	//
	// A mount that was already at the path when this script arrived, for a tag
	// this host has published into this guest before, and that does not answer,
	// is the dead-binding case: nothing can repair it and republishing over it
	// would hand the guest a corpse. That is the pre-existing terminal verdict
	// and it keeps it.
	//
	// Everything else is "not yet". A mount this invocation just created has no
	// prior instance to be bound to, and on a FIRST publication of this tag
	// there is no prior instance in the guest at all, by construction — so the
	// dead-binding verdict is unreachable there and the caller retries instead.
	existingSilent := guestPublishExitFreshMountSilent
	if priorPublication {
		existingSilent = guestPublishExitMountUnresponsive
	}
	return classify + "case \"$state\" in " +
		"virtiofs) " + probe(2, existingSilent) + ";; " +
		"held) " + dropPlaceholder + makePoint + mountOrReport + probe(4, guestPublishExitFreshMountSilent) + ";; " +
		"*) " + makePoint + mountOrReport + probe(4, guestPublishExitFreshMountSilent) + ";; " +
		"esac"
}

// guestPublishMaxSilentProbes bounds how many whole exec rounds a mount is given
// to start answering. Each round already gives it four bounded getattrs inside
// the guest, so a mount that is merely settling is finished long before the
// first round ends; this is the ceiling on a mount that is not settling at all.
// Without it, a genuinely silent mount would burn the caller's full retry budget
// at the probe timeout each time.
//
// The in-guest probe loop is sized to stay well inside the exec budget below:
// four 2s getattrs plus three 0.25s waits is under 9s of a 15s lease, so a
// script that has to spend its whole budget still answers rather than being
// reported as a lost exec, which is a different and much weaker verdict.
const guestPublishMaxSilentProbes = 3

func mountSharedVolumeInGuestWith(execFn func(string, []string, time.Duration) (any, error), sleepFn func(time.Duration), sandboxID, mountPath, tag, mode string, attempts int, priorPublication bool) error {
	script := guestPublishScript(mountPath, tag, mode, priorPublication)
	var last map[string]any
	silent := 0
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
		// Retrying buys nothing once the guest has told us why it cannot publish.
		// The device-probe race these attempts exist for reports mount(8)'s own
		// exit 32, never one of these verdicts.
		if err := guestPublishVerdictError(mountPath, exitCodeOf(last)); err != nil {
			return err
		}
		if exitCodeOf(last) == guestPublishExitFreshMountSilent {
			silent++
			if silent >= guestPublishMaxSilentProbes {
				// THE EVIDENCE IS THE SAME; THE INTERPRETATION IS NOT.
				//
				// What happened is "this mount has not answered a bounded getattr
				// in roughly half a minute of asking". On a tag this host has
				// published into this guest before, that is the dead-binding
				// case -- the mount is bound to an instance whose device is
				// gone, nothing can repair it, and the attachment must fail
				// closed so the memory image is discarded and the next start
				// cold-boots. On a FIRST publication there is no prior instance
				// for it to be bound to, so the same silence means only that the
				// transport has not started answering, and the caller must not
				// diagnose a ghost the guest cannot be holding.
				//
				// Both share one rule: never ask the guest to unmount a mount
				// that has never answered. Its teardown drains the queues under
				// the driver's global mutex and does not return.
				if priorPublication {
					return fmt.Errorf("%w at %s after %d rounds of probing; its transport is gone and the guest's "+
						"virtio-fs driver cannot mount a replacement, so this sandbox cannot be republished and must be cold-booted",
						errSharedVolumeGuestMountUnresponsive, mountPath, silent)
				}
				return fmt.Errorf("%w at %s after %d rounds of probing; this tag has never been published into this guest, "+
					"so the mount is not bound to a dead device -- its transport has not started answering",
					errSharedVolumeGuestMountSilent, mountPath, silent)
			}
		}
		if attempt+1 < attempts {
			sleepFn(200 * time.Millisecond)
		}
	}
	return fmt.Errorf("guest shared-volume mount failed after %d attempts (exit=%d): stdout=%q stderr=%q error=%q", attempts, exitCodeOf(last), asString(last["stdout"]), asString(last["stderr"]), asString(last["error"]))
}

// errSharedVolumeGuestMountUnresponsive names the one verdict whose rollback
// must differ from every other. The guest has a virtio-fs mount at the path
// that does not answer, which means its driver instance has requests it can
// never complete; unmounting it -- even lazily -- enters
// virtio_fs_drain_all_queues under the driver's global mutex and blocks for
// ever, taking every later virtio-fs mount in that guest with it. So a caller
// that sees this must roll back the device, the daemon and the export, and must
// NOT ask the guest to unmount.
var errSharedVolumeGuestMountUnresponsive = errors.New("the guest holds a virtio-fs mount that does not answer")

// errSharedVolumeGuestMountSilent is the WEAKER of the two, and the difference
// matters because one of them is a diagnosis and the other is a timeout.
//
// Unresponsive means: a mount was already at this path, for a tag this host has
// published into this guest before, and it does not answer. That is a dead
// binding, it is not repairable, and the attachment fails closed.
//
// Silent means: the mount is there and has not answered yet, and nothing here
// knows why. It is NOT a dead binding — on a first publication of a tag there is
// no prior instance in the guest for it to be bound to. It shares only the
// rollback rule: do not ask the guest to unmount a mount that has never
// answered, because the teardown of one that never will drains its queues under
// the driver's global mutex and does not return.
var errSharedVolumeGuestMountSilent = errors.New("the guest's virtio-fs mount has not started answering")

// guestPublishVerdictError turns a terminal guest verdict into the error the
// caller should surface, and returns nil for anything that is worth retrying.
func guestPublishVerdictError(mountPath string, exit int) error {
	switch exit {
	case guestPublishExitMountsUnreadable:
		return fmt.Errorf("guest shared-volume mount: /proc/mounts could not be scanned, so the state of %s is unknown", mountPath)
	case guestPublishExitMountUnresponsive:
		return fmt.Errorf("%w at %s; its transport is gone and the guest's virtio-fs driver cannot mount a replacement, "+
			"so this sandbox cannot be republished and must be recreated or cold-booted",
			errSharedVolumeGuestMountUnresponsive, mountPath)
	case guestPublishExitProbeUnavailable:
		return fmt.Errorf("guest shared-volume mount: a virtio-fs mount is already at %s and the guest has no timeout(1), "+
			"so it cannot be proven live without risking an unbounded wait", mountPath)
	}
	return nil
}

// attachSharedVolume owns the normal admission path.  The attachment-ID lock
// is deliberately acquired before any registry state is inspected: explicit
// detach and supervisor remediation use the same lock, so an old generation
// can never be looked up, then torn down after a replacement is published.
func attachSharedVolume(attachmentID, volumeID, orgID, namespaceFingerprint, sandboxID, mountPath, subpath, mode string) (*sharedVolumeMount, error) {
	return attachSharedVolumeWithGateway(attachmentID, volumeID, orgID, namespaceFingerprint, sandboxID, mountPath, subpath, mode, sharedVolumeWriteGatewaySession{})
}

func attachSharedVolumeWithGateway(attachmentID, volumeID, orgID, namespaceFingerprint, sandboxID, mountPath, subpath, mode string, gatewaySession sharedVolumeWriteGatewaySession) (*sharedVolumeMount, error) {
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
		if !validSharedVolumeWriteGatewayFingerprint(gatewaySession.CapabilityFingerprint) {
			return nil, fmt.Errorf("read-write shared-volume mount is missing a fresh quota-gateway capability fingerprint")
		}
	}
	if !validSharedVolumeNamespaceFingerprint(namespaceFingerprint) {
		return nil, fmt.Errorf("shared-volume namespace fingerprint is invalid")
	}
	if value, ok := sharedVolumeRecoveryFlights.Load(attachmentID); ok {
		return waitForSharedVolumeRecoveryFlight(value.(*sharedVolumeRecoveryFlight), volumeID, orgID, namespaceFingerprint, sandboxID, mountPath, subpath, mode)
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
	return attachSharedVolumeLocked(attachmentID, volumeID, orgID, namespaceFingerprint, sandboxID, mountPath, subpath, mode, c, false, gatewaySession)
}

func sharedVolumeRecoveryIdentityMatches(meta sharedVolumeAttachmentMeta, volumeID, orgID, namespaceFingerprint, sandboxID, mountPath, subpath, mode string) bool {
	return meta.VolumeID == volumeID && meta.OrgID == orgID && meta.NamespaceFingerprint == namespaceFingerprint &&
		meta.SandboxID == sandboxID && meta.MountPath == mountPath && meta.Subpath == subpath && meta.Mode == mode
}

func waitForSharedVolumeRecoveryFlight(flight *sharedVolumeRecoveryFlight, volumeID, orgID, namespaceFingerprint, sandboxID, mountPath, subpath, mode string) (*sharedVolumeMount, error) {
	if flight == nil || !sharedVolumeRecoveryIdentityMatches(flight.meta, volumeID, orgID, namespaceFingerprint, sandboxID, mountPath, subpath, mode) {
		return nil, fmt.Errorf("shared-volume attachment identity conflicts with persisted startup recovery state")
	}
	// Do not return a terminal timeout while the owner can still publish a live
	// mount. Every recovery primitive is independently bounded; joining the exact
	// flight keeps the host command in progress through arbitrary reservation
	// queue depth and makes success/failure agree with the eventual host state.
	<-flight.done
	if flight.err != nil {
		return nil, fmt.Errorf("shared-volume attachment %s startup recovery failed: %w", flight.meta.AttachmentID, flight.err)
	}
	return matchingActiveSharedVolumeRecoveryMount(flight)
}

func matchingActiveSharedVolumeRecoveryMount(flight *sharedVolumeRecoveryFlight) (*sharedVolumeMount, error) {
	m := flight.mount
	if m == nil || !sharedVolumeRecoveryIdentityMatches(flight.meta, m.VolumeID, m.OrgID, m.NamespaceFingerprint, m.SandboxID, m.MountPath, m.Subpath, m.Mode) || m.AttachmentID != flight.meta.AttachmentID {
		return nil, fmt.Errorf("shared-volume attachment %s startup recovery completed without a matching active mount", flight.meta.AttachmentID)
	}
	owner, active := activeSharedVolume(m.AttachmentID)
	vmsMu.Lock()
	current := vms[m.SandboxID]
	currentOwns := current != nil && current.apiSock != "" && active && activeSharedVolumeOwns(owner, m.SandboxID, current.epoch) && owner.mount == m && current.sharedVolumes[m.AttachmentID] == m
	vmsMu.Unlock()
	if !currentOwns {
		return nil, fmt.Errorf("shared-volume attachment %s startup recovery result is not active on the current sandbox epoch", m.AttachmentID)
	}
	return m, nil
}

func waitForSharedVolumeRecoveryDetachFlight(flight *sharedVolumeRecoveryFlight, sandboxID, mountPath string) (*sharedVolumeMount, error) {
	if flight == nil || flight.meta.SandboxID != sandboxID || flight.meta.MountPath != mountPath {
		return nil, fmt.Errorf("shared-volume detach identity conflicts with persisted startup recovery state")
	}
	<-flight.done
	if flight.err != nil {
		return nil, fmt.Errorf("shared-volume attachment %s startup recovery failed before detach: %w", flight.meta.AttachmentID, flight.err)
	}
	return matchingActiveSharedVolumeRecoveryMount(flight)
}

// registerSharedVolumeRecoveryFlight closes the only creation-side gap with
// explicit detach. Recovery discovers metadata without holding lifecycle
// locks, but it must revalidate and publish its flight while holding the same
// attachment lock detach uses. If detach won first and removed or changed the
// record, recovery cannot later replay its stale in-memory copy.
func registerSharedVolumeRecoveryFlight(meta sharedVolumeAttachmentMeta, attachmentDir string) (*sharedVolumeRecoveryFlight, error) {
	attachmentLock := sharedVolumeAttachmentLock(meta.AttachmentID)
	attachmentLock.Lock()
	defer attachmentLock.Unlock()
	persisted, err := readSharedVolumeMeta(filepath.Join(attachmentDir, "attachment.json"))
	if err != nil {
		return nil, fmt.Errorf("revalidate shared-volume attachment %s before recovery: %w", meta.AttachmentID, err)
	}
	if persisted != meta {
		return nil, fmt.Errorf("shared-volume attachment %s changed while recovery was being reserved", meta.AttachmentID)
	}
	flight := &sharedVolumeRecoveryFlight{meta: meta, done: make(chan struct{})}
	for {
		actual, loaded := sharedVolumeRecoveryFlights.LoadOrStore(meta.AttachmentID, flight)
		if !loaded {
			return flight, nil
		}
		previous := actual.(*sharedVolumeRecoveryFlight)
		select {
		case <-previous.done:
			// Completed results stay joinable for host-command redelivery until a
			// later lifecycle generation genuinely supersedes them. The caller owns
			// the pending reservation and attachment lock, persisted metadata was
			// revalidated above, and an active old mount still vetoes replacement.
		default:
			return nil, fmt.Errorf("shared-volume attachment %s already has a recovery result owner", meta.AttachmentID)
		}
		if !sharedVolumeRecoveryIdentityMatches(previous.meta, meta.VolumeID, meta.OrgID, meta.NamespaceFingerprint, meta.SandboxID, meta.MountPath, meta.Subpath, meta.Mode) {
			return nil, fmt.Errorf("shared-volume attachment %s completed recovery identity conflicts with the persisted lifecycle generation", meta.AttachmentID)
		}
		if previous.mount != nil {
			if owner, active := activeSharedVolume(meta.AttachmentID); active && owner.mount == previous.mount {
				return nil, fmt.Errorf("shared-volume attachment %s completed recovery mount is still active; refusing lifecycle supersession", meta.AttachmentID)
			}
		}
		if sharedVolumeRecoveryFlights.CompareAndSwap(meta.AttachmentID, previous, flight) {
			return flight, nil
		}
	}
}

func requireNewSharedVolumeAttachmentState(attachmentID string) error {
	path := sharedVolumeAttachmentDir(attachmentID)
	if _, err := os.Lstat(path); err == nil {
		return fmt.Errorf("shared-volume attachment %s already has persisted host state; refusing normal attach outside recovery", attachmentID)
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("inspect persisted shared-volume attachment %s: %w", attachmentID, err)
	}
	return nil
}

// attachSharedVolumeLocked is the lifecycle-critical half of attach.  The
// caller must hold sharedVolumeAttachmentLock(attachmentID), plus the normal
// work/teardown/snapshot admission guards.  It is intentionally shared with
// virtiofs remediation so detach -> unregister -> reattach is one generation
// rather than three independently interleavable operations.
func attachSharedVolumeLocked(attachmentID, volumeID, orgID, namespaceFingerprint, sandboxID, mountPath, subpath, mode string, c sharedVolumeConfig, recovery bool, gatewaySessions ...sharedVolumeWriteGatewaySession) (*sharedVolumeMount, error) {
	// Every caller, including persisted recovery and internal remount paths, must
	// cross the mounted-write quota boundary. Recovery drains legacy RW state
	// before it can reach this constructor; never let a future call site silently
	// resurrect it by passing recovery=true.
	var gatewaySession sharedVolumeWriteGatewaySession
	if len(gatewaySessions) > 1 {
		return nil, fmt.Errorf("invalid shared-volume RW gateway session count")
	}
	if len(gatewaySessions) == 1 {
		gatewaySession = gatewaySessions[0]
	}
	if mode == "rw" && !validSharedVolumeWriteGatewayFingerprint(gatewaySession.CapabilityFingerprint) {
		return nil, fmt.Errorf("read-write shared-volume mount is disabled without a fresh quota-gateway capability")
	}
	unlockNamespace := lockGuestVolumeMountNamespace(sandboxID)
	defer unlockNamespace()
	if !recovery {
		if err := requireNewSharedVolumeAttachmentState(attachmentID); err != nil {
			return nil, err
		}
	}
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
			if volumeMountPathsOverlap(existing.MountPath, mountPath) {
				vmsMu.Unlock()
				return nil, fmt.Errorf("mount_path %s overlaps shared-volume attachment at %s", mountPath, existing.MountPath)
			}
		}
	}
	vmsMu.Unlock()

	occupied, err := guestVolumeMountPathCollision(sandboxID, mountPath)
	if err != nil {
		return nil, err
	}
	if occupied != "" {
		return nil, fmt.Errorf("mount_path %s overlaps managed volume mount %s", mountPath, occupied)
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
	m := &sharedVolumeMount{AttachmentID: attachmentID, VolumeID: volumeID, OrgID: orgID, NamespaceFingerprint: namespaceFingerprint, SandboxID: sandboxID, MountPath: mountPath, Subpath: subpath, Mode: mode, Tag: sharedVolumeTag(attachmentID), Source: sharedVolumeSource(c, orgID, volumeID, subpath), HostMount: hostMount, ConfigPath: configPath, SocketPath: socketPath, Epoch: epoch, WriteGatewaySession: gatewaySession, cleanupRequired: true, cleanupPhase: "assembling"}
	if mode == "rw" {
		gateway, gatewayErr := newSharedVolumeWriteGateway(context.Background(), c, sharedVolumeGatewayAttachment{OrgID: orgID, VolumeID: volumeID, AttachmentID: attachmentID, SandboxID: sandboxID, Subpath: subpath}, gatewaySession)
		if gatewayErr != nil {
			return nil, gatewayErr
		}
		m.WriteGateway = gateway
		m.WriteGatewaySession = sharedVolumeWriteGatewaySession{SessionID: gateway.state.SessionID, Generation: gateway.state.Generation, CapabilityFingerprint: gateway.state.CapabilityFingerprint}
		// This root-only WAL is written before rclone sees its synthetic
		// credentials. A restart cannot silently fall back to direct S3.
		if gatewayErr := gateway.persist(); gatewayErr != nil {
			_ = gateway.close(context.Background())
			return nil, fmt.Errorf("persist shared-volume write gateway: %w", gatewayErr)
		}
		if gatewayErr := writeSharedVolumeWriteGatewayRcloneConfig(configPath, c, gateway); gatewayErr != nil {
			_ = gateway.close(context.Background())
			return nil, gatewayErr
		}
	} else if err := writeSharedVolumeRcloneConfig(configPath, c); err != nil {
		return nil, fmt.Errorf("write shared-volume credential config: %w", err)
	}
	// Persist the credential-free cleanup record and attachment owner BEFORE a
	// child is spawned. Every later failure can now be retried by recovery; it
	// cannot strand a root-only rclone config/process outside all ownership.
	if err := writeSharedVolumeMeta(m); err != nil {
		if m.WriteGateway != nil {
			_ = m.WriteGateway.close(context.Background())
		}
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
	virtiofsCmd, virtiofsPID, virtiofsStart, err := startSharedVolumeVirtiofsd(m, cpu, ramMb, hostMount, socketPath, base)
	if err != nil {
		rollbackSharedVolumeAttach(m, "virtiofsd start rollback")
		return nil, err
	}
	publishedPID, publishedStart, err := verifiedSharedVolumeVirtiofsIdentity(virtiofsCmd)
	if err != nil || publishedPID != virtiofsPID || publishedStart != virtiofsStart {
		if err == nil {
			err = fmt.Errorf("shared-volume virtiofsd identity changed before publication from %d/%d to %d/%d", virtiofsPID, virtiofsStart, publishedPID, publishedStart)
			_ = stopUnsupervisedSharedVirtiofsd(virtiofsCmd)
		}
		rollbackSharedVolumeAttach(m, "virtiofsd publication identity rollback")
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
	if m.WriteGateway != nil {
		// Opening only reserves a capability. Activate it after the durable local
		// gateway, rclone, and virtiofsd identities exist, but before any device is
		// added to the guest. Recovery repeats this idempotently, so a stale or
		// partial attach can never expose RW bytes before CP admission is live.
		if err := m.WriteGateway.activate(); err != nil {
			rollbackSharedVolumeAttach(m, "write gateway activation rollback")
			return nil, fmt.Errorf("activate shared-volume write gateway: %w", err)
		}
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
	// A fresh object-FUSE attach: this tag has never been published into this
	// guest, so an unanswering mount cannot be a dead binding.
	if err := mountSharedVolumeInGuest(sandboxID, mountPath, m.Tag, mode, false); err != nil {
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

// detachSharedVolumeMountAfterGuestDeath is only for callers that have already
// proved Cloud Hypervisor is absent. Clear old-epoch guest/device identities
// durably before draining the host backend: if the agent crashes after the
// drain record but before a later fresh-epoch recovery, recovery must never
// probe or unmount the replacement guest using stale may-exist flags.
func detachSharedVolumeMountAfterGuestDeath(m *sharedVolumeMount) error {
	if m == nil {
		return nil
	}
	attachmentLock := sharedVolumeAttachmentLock(m.AttachmentID)
	attachmentLock.Lock()
	defer attachmentLock.Unlock()
	m.cleanupMu.Lock()
	m.guestMountMayExist = false
	m.deviceMayExist = false
	m.guestMountID = ""
	m.guestDeviceID = ""
	m.guestDetached = true
	if m.cleanupPhase != "drained" {
		m.cleanupPhase = "guest-dead"
	}
	err := writeSharedVolumeMeta(m)
	m.cleanupMu.Unlock()
	if err != nil {
		return fmt.Errorf("persist shared-volume dead-guest fence: %w", err)
	}
	return detachSharedVolumeMountLocked(m, false)
}

// normalizeDrainedSharedVolumeMetaForRecovery upgrades records written by an
// older agent after confirmed-dead teardown. Those records could say drained
// while retaining old guest mount/device may-exist flags. A drained host
// backend cannot service that device, so probing a fresh guest with stale IDs
// is both unsafe and unnecessary; persist the dead generation fence first.
func normalizeDrainedSharedVolumeMetaForRecovery(meta sharedVolumeAttachmentMeta) (sharedVolumeAttachmentMeta, error) {
	if meta.CleanupPhase != "drained" || (!meta.GuestMountMayExist && !meta.DeviceMayExist && meta.GuestMountID == "" && meta.GuestDeviceID == "") {
		return meta, nil
	}
	meta.GuestMountMayExist = false
	meta.DeviceMayExist = false
	meta.GuestMountID = ""
	meta.GuestDeviceID = ""
	meta.GuestDetached = true
	metadataLock := sharedVolumeMetadataLock(meta.AttachmentID)
	metadataLock.Lock()
	err := persistSharedVolumeMetaLocked(meta)
	metadataLock.Unlock()
	if err != nil {
		return sharedVolumeAttachmentMeta{}, fmt.Errorf("persist drained shared-volume dead-guest normalization: %w", err)
	}
	return meta, nil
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
			// A child mount namespace can retain the virtio-fs mount after the
			// parent guest namespace unmount succeeds.  This tag fence must clear
			// before either FD draining or remove-device: an otherwise idle child
			// mount would become a delayed EIO/data-loss edge once the backend is
			// disconnected.
			if err := waitForSharedVolumeGuestMountNamespacesClear(m.SandboxID, m.AttachmentID, sharedVolumeMountNamespaceFenceTimeout); err != nil {
				return fmt.Errorf("wait for guest mount namespaces before shared-volume detach: %w", err)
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
	if m.WriteGateway != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		var err error
		if m.preserveGatewaySpool && m.Mode == "rw" {
			// A virtiofs transport remediation keeps the CP capability open. The
			// following attach reopens the same attachment/generation only after its
			// durable spool has recovered; closing here would make that replay stale.
			err = m.WriteGateway.stopLocal(ctx)
		} else {
			err = m.WriteGateway.close(ctx)
		}
		cancel()
		if err != nil {
			// Do not discard spool state or report a clean detach while CP has
			// not fenced the capability; recovery retains all reservations.
			return fmt.Errorf("close shared-volume write gateway: %w", err)
		}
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

	cmd, pid, start, err := startSharedVolumeVirtiofsd(m, cpu, ramMb, m.HostMount, m.SocketPath, filepath.Dir(m.HostMount))
	if err != nil {
		return fmt.Errorf("restart shared-volume virtiofsd for rollback: %w", err)
	}
	publishedPID, publishedStart, verifyErr := verifiedSharedVolumeVirtiofsIdentity(cmd)
	if verifyErr != nil || publishedPID != pid || publishedStart != start {
		if verifyErr == nil {
			verifyErr = fmt.Errorf("identity changed from %d/%d to %d/%d", pid, start, publishedPID, publishedStart)
			_ = stopUnsupervisedSharedVirtiofsd(cmd)
		}
		return fmt.Errorf("restart shared-volume virtiofsd for rollback publication: %w", verifyErr)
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

var errSharedVolumeRecoveryDeferred = errors.New("shared-volume recovery deferred until VM liveness is known")

// drainLegacyReadWriteSharedVolumeLockedForRecovery is shared by asynchronous
// boot recovery and normal stop/start recovery. Both callers already own the
// attachment claim and lifecycle lock, so this helper must not claim them
// again. It drains even for an unregistered VM because helper processes and a
// write-back cache may have survived the host-agent restart.
func drainLegacyReadWriteSharedVolumeLockedForRecovery(meta sharedVolumeAttachmentMeta, attachmentDir string, v *vmEntry) (*sharedVolumeMount, error) {
	unlockNamespace := lockGuestVolumeMountNamespace(meta.SandboxID)
	defer unlockNamespace()
	jailDir := filepath.Join(dataRoot, "vms", meta.SandboxID)
	epoch := uint64(0)
	if v != nil {
		if v.jailDir != "" {
			jailDir = v.jailDir
		}
		epoch = v.epoch
	}
	legacy := sharedVolumeMountFromMeta(meta, attachmentDir, jailDir, epoch)
	// v == nil is not proof that the guest is dead. During startup a live CH
	// whose first info probe failed is deliberately held in pendingVMs before it
	// can be adopted into vms. Stopping rclone/virtiofsd in that window would
	// pull storage out from under the running guest without first fencing its
	// mounts, devices, or open files. Only the exact CH /proc lookup may prove
	// absence; an unavailable /proc is unknown and therefore fails closed.
	if v == nil {
		if isPendingRecovery(meta.SandboxID) {
			return legacy, fmt.Errorf("%w: sandbox %s is pending adoption", errSharedVolumeRecoveryDeferred, meta.SandboxID)
		}
		pid, lookupOK := chPidForSock(filepath.Join(jailDir, "api.sock"))
		if !lookupOK {
			return legacy, fmt.Errorf("%w: cannot prove cloud-hypervisor absence for sandbox %s", errSharedVolumeRecoveryDeferred, meta.SandboxID)
		}
		if pid > 0 {
			return legacy, fmt.Errorf("%w: sandbox %s still has cloud-hypervisor pid %d", errSharedVolumeRecoveryDeferred, meta.SandboxID, pid)
		}
	}
	guestLive := v != nil && (meta.GuestMountMayExist || meta.DeviceMayExist)
	if owner, active := activeSharedVolume(meta.AttachmentID); active {
		if owner.mount.AttachmentID != meta.AttachmentID || !sharedVolumeRecoveryIdentityMatches(meta, owner.mount.VolumeID, owner.mount.OrgID, owner.mount.NamespaceFingerprint, owner.mount.SandboxID, owner.mount.MountPath, owner.mount.Subpath, owner.mount.Mode) {
			return legacy, fmt.Errorf("disabled read-write attachment %s conflicts with its active recovery owner", meta.AttachmentID)
		}
		legacy = owner.mount
		guestLive = v != nil && activeSharedVolumeOwns(owner, meta.SandboxID, v.epoch)
	}
	return legacy, drainLegacyReadWriteSharedVolumeLocked(legacy, guestLive)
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
	var gatewaySession sharedVolumeWriteGatewaySession
	if m.Mode == "rw" {
		// The supervisor must never infer that an RW mount is legacy from its
		// mode alone. Re-read both durable records before touching the guest: a
		// valid v1 attachment is remounted through the gateway; missing or mismatched
		// state is the only legacy case and is permanently drained.
		var err error
		gatewaySession, err = sharedVolumeGatewaySessionForVirtiofsRemediation(m)
		if err != nil {
			if drainErr := drainLegacyReadWriteSharedVolumeLocked(m, true); drainErr != nil {
				reportSharedVolumeCleanupError(m, "legacy read-write virtiofsd remediation drain", drainErr)
			}
			return
		}
		// Retain cache.ext4 and the active CP capability across this transport-only
		// replacement. startSharedVolumeFuse reconciles the root-only WAL before
		// it starts rclone, and only then can the new virtiofsd reach the guest.
		m.preserveGatewaySpool = true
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
	var attachErr error
	if m.Mode == "rw" {
		attachErr = func() error {
			_, err := attachSharedVolumeLocked(m.AttachmentID, m.VolumeID, m.OrgID, m.NamespaceFingerprint, m.SandboxID, m.MountPath, m.Subpath, m.Mode, c, true, gatewaySession)
			return err
		}()
	} else {
		_, attachErr = attachSharedVolumeLocked(m.AttachmentID, m.VolumeID, m.OrgID, m.NamespaceFingerprint, m.SandboxID, m.MountPath, m.Subpath, m.Mode, c, true)
	}
	if attachErr != nil {
		reportSharedVolumeCleanupError(m, "virtiofsd guest remount attach", attachErr)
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
	sharedVolumeTeardownMu.RLock()
	defer sharedVolumeTeardownMu.RUnlock()
	sharedVolumeSnapshotMu.RLock()
	defer sharedVolumeSnapshotMu.RUnlock()
	attachmentLock := sharedVolumeAttachmentLock(attachmentID)
	var joined *sharedVolumeRecoveryFlight
	var recovered *sharedVolumeMount
	for {
		if value, ok := sharedVolumeRecoveryFlights.Load(attachmentID); ok {
			flight := value.(*sharedVolumeRecoveryFlight)
			if joined != flight {
				var err error
				recovered, err = waitForSharedVolumeRecoveryDetachFlight(flight, sandboxID, mountPath)
				if err != nil {
					return err
				}
				joined = flight
			}
		}
		attachmentLock.Lock()
		// Recovery flight registration is serialized by this same lock. If one
		// appeared after the optimistic lookup above, release the lock and join
		// its real result; waiting here would deadlock its recovery owner.
		if value, ok := sharedVolumeRecoveryFlights.Load(attachmentID); ok && value.(*sharedVolumeRecoveryFlight) != joined {
			attachmentLock.Unlock()
			continue
		}
		break
	}
	defer attachmentLock.Unlock()
	if recovered != nil {
		vmsMu.Lock()
		current := vms[sandboxID]
		exact := current != nil && current.epoch == recovered.Epoch && current.sharedVolumes[attachmentID] == recovered
		vmsMu.Unlock()
		if !exact {
			return fmt.Errorf("shared-volume attachment %s recovery generation changed before detach", attachmentID)
		}
	}
	if err := detachSharedVolumeLocked(attachmentID, sandboxID, mountPath); err != nil {
		return err
	}
	if joined != nil {
		sharedVolumeRecoveryFlights.CompareAndDelete(attachmentID, joined)
	}
	return nil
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
	mounts := make([]*sharedVolumeMount, 0, len(v.sharedVolumes))
	for _, m := range v.sharedVolumes {
		mounts = append(mounts, m)
	}
	sortSharedVolumeMountsDeepestFirst(mounts)
	for _, m := range mounts {
		if err := detachSharedVolumeMountAfterGuestDeath(m); err != nil {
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
	sortSharedVolumeMountsDeepestFirst(mounts)

	for _, m := range mounts {
		if !claimSharedVolumePending(m.AttachmentID) {
			return fmt.Errorf("shared-volume attachment %s is changing while pause requested; refusing a stale snapshot", m.AttachmentID)
		}
		if m.Mode == "rw" {
			// Pause is nonterminal: its persisted attachment is reattached when
			// the sandbox starts again. Preserve only a proven v1 capability/WAL;
			// legacy state follows the ordinary terminal drain.
			_, _ = preserveSharedVolumeGatewayForRestart(m)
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

func sortSharedVolumeMountsDeepestFirst(mounts []*sharedVolumeMount) {
	sort.SliceStable(mounts, func(i, j int) bool {
		leftDepth := strings.Count(mounts[i].MountPath, "/")
		rightDepth := strings.Count(mounts[j].MountPath, "/")
		if leftDepth != rightDepth {
			return leftDepth > rightDepth
		}
		return mounts[i].MountPath > mounts[j].MountPath
	})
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

type sharedVolumeRecoveryReservation struct {
	meta          sharedVolumeAttachmentMeta
	attachmentDir string
	flight        *sharedVolumeRecoveryFlight
}

// reservePersistedSharedVolumeAttachments is the synchronous, disk-only phase
// of boot recovery. It must finish before pollLoop starts: otherwise a
// redelivered shared_attach can claim an attachment ID and overwrite its
// credential/config/cleanup record while the asynchronous recovery goroutine
// is still discovering it. Reading metadata is cheap; all guest/FUSE work stays
// asynchronous so heartbeat startup is never coupled to a wedged mount.
func reservePersistedSharedVolumeAttachments() []sharedVolumeRecoveryReservation {
	root := filepath.Join(dataRoot, "shared-volumes", "attachments")
	entries, err := os.ReadDir(root)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("[host-agent] shared-volume startup reservation scan: %v", err)
		}
		return nil
	}
	reservations := make([]sharedVolumeRecoveryReservation, 0, len(entries))
	seen := make(map[string]bool)
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		attachmentDir := filepath.Join(root, entry.Name())
		meta, err := readSharedVolumeMeta(filepath.Join(attachmentDir, "attachment.json"))
		if err != nil {
			log.Printf("[host-agent] shared-volume startup reservation: skip malformed metadata %s: %v", entry.Name(), err)
			continue
		}
		if seen[meta.AttachmentID] {
			log.Printf("[host-agent] shared-volume startup reservation: duplicate persisted attachment id %s; keeping the first owner", meta.AttachmentID)
			continue
		}
		if !claimSharedVolumePending(meta.AttachmentID) {
			log.Printf("[host-agent] shared-volume startup reservation: attachment %s was already claimed before command polling", meta.AttachmentID)
			continue
		}
		flight, err := registerSharedVolumeRecoveryFlight(meta, attachmentDir)
		if err != nil {
			releaseSharedVolumePending(meta.AttachmentID)
			log.Printf("[host-agent] shared-volume startup reservation: %v", err)
			continue
		}
		seen[meta.AttachmentID] = true
		reservations = append(reservations, sharedVolumeRecoveryReservation{meta: meta, attachmentDir: attachmentDir, flight: flight})
	}
	return reservations
}

// recoverSharedVolumes replays the exact records synchronously reserved before
// pollLoop. Each record retains ownership until its recovery/cleanup decision
// is complete, then releases it on every exit path.
func recoverSharedVolumes(reservations []sharedVolumeRecoveryReservation) {
	if len(reservations) == 0 {
		retrySharedVolumeCleanupDebt()
		return
	}
	workers := sharedVolumeStartupRecoveryWorkers
	if workers > len(reservations) {
		workers = len(reservations)
	}
	jobs := make(chan sharedVolumeRecoveryReservation)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for reservation := range jobs {
				_, err := recoverSharedVolumeReservation(reservation)
				// recoverSharedVolumeReservation publishes the exact result while
				// still holding the attachment lifecycle lock. Keep the startup
				// claim until after that publication returns.
				releaseSharedVolumePending(reservation.meta.AttachmentID)
				if err != nil {
					log.Printf("[host-agent] shared-volume startup recovery: attachment %s will need retry: %v", reservation.meta.AttachmentID, err)
				}
			}
		}()
	}
	for _, reservation := range reservations {
		jobs <- reservation
	}
	close(jobs)
	wg.Wait()
	// Cleanup-required rows for stopped VMs were intentionally only released by
	// the pass above. Give the ordinary debt reaper one immediate opportunity
	// rather than waiting for its one-minute ticker.
	retrySharedVolumeCleanupDebt()
}

// retrySharedVolumeCleanupDebt is the bounded host-side reaper for records
// left by an ambiguous attach or a disabled legacy writer. Ordinary cleanup
// debt is host-only after positive CH-absence proof. A tracked legacy RW guest
// uses the full guest/device/open-file drain before helper teardown.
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
		attachmentDir := filepath.Join(root, entry.Name())
		meta, err := readSharedVolumeMeta(filepath.Join(attachmentDir, "attachment.json"))
		if err != nil || (!meta.CleanupRequired && meta.Mode != "rw") {
			continue
		}
		vmsMu.Lock()
		live := vms[meta.SandboxID]
		if live != nil {
			live = &vmEntry{apiSock: live.apiSock, jailDir: live.jailDir, epoch: live.epoch}
		}
		vmsMu.Unlock()
		if !claimSharedVolumePending(meta.AttachmentID) {
			continue
		}
		attachmentLock := sharedVolumeAttachmentLock(meta.AttachmentID)
		attachmentLock.Lock()
		if meta.Mode == "rw" {
			// A healthy v1 writer is intentionally not cleanup debt merely because
			// it is RW. Its root-only state/WAL is the recovery authority and must
			// survive repeated periodic passes until its owning sandbox recovery or
			// explicit detach completes. Only metadata that cannot prove v1 is legacy.
			if _, gatewayErr := sharedVolumeGatewayRecoverySession(meta); gatewayErr == nil {
				attachmentLock.Unlock()
				releaseSharedVolumePending(meta.AttachmentID)
				continue
			}
			m, drainErr := drainLegacyReadWriteSharedVolumeLockedForRecovery(meta, attachmentDir, live)
			attachmentLock.Unlock()
			releaseSharedVolumePending(meta.AttachmentID)
			if drainErr != nil {
				if !errors.Is(drainErr, errSharedVolumeRecoveryDeferred) {
					reportSharedVolumeCleanupError(m, "periodic disabled read-write recovery drain", drainErr)
				}
				continue
			}
			log.Printf("[host-agent] shared-volume cleanup debt: disabled read-write attachment %s drained", meta.AttachmentID)
			continue
		}
		// Cleanup debt for a non-RW attachment is host-only. Like the legacy RW
		// path above, require positive hypervisor absence rather than reading a
		// failed /proc scan as death.
		if live != nil {
			attachmentLock.Unlock()
			releaseSharedVolumePending(meta.AttachmentID)
			continue
		}
		pid, lookupOK := chPidForSock(filepath.Join(dataRoot, "vms", meta.SandboxID, "api.sock"))
		if !lookupOK || pid > 0 {
			attachmentLock.Unlock()
			releaseSharedVolumePending(meta.AttachmentID)
			continue
		}
		m := sharedVolumeMountFromMeta(meta, attachmentDir, filepath.Join(dataRoot, "vms", meta.SandboxID), 0)
		if err := detachSharedVolumeMountAfterGuestDeath(m); err != nil {
			reportSharedVolumeCleanupError(m, "periodic attach cleanup debt", err)
			attachmentLock.Unlock()
			releaseSharedVolumePending(meta.AttachmentID)
			continue
		}
		clearActiveSharedVolume(m)
		if err := removeSharedVolumeAttachmentDir(meta.AttachmentID); err != nil {
			log.Printf("[host-agent] shared-volume cleanup debt: remove %s: %v", meta.AttachmentID, err)
		}
		attachmentLock.Unlock()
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
		// Legacy RW metadata has no durable quota identity and is permanently
		// drained. A v1 gateway record is recovered below through the normal
		// reservation path; it remains fail-closed until its quota-image spool and
		// CP outstanding operations reconcile successfully.
		if meta.Mode == "rw" {
			if _, gatewayErr := sharedVolumeGatewayRecoverySession(meta); gatewayErr == nil {
				if v == nil || v.apiSock == "" {
					// Do not expose a writer without its live guest. The persisted WAL
					// remains for the later sandbox recovery/CP cleanup path.
					continue
				}
			} else {
				if !claimSharedVolumePending(meta.AttachmentID) {
					recoveryErr = fmt.Errorf("attachment %s recovery is already in progress", meta.AttachmentID)
					continue
				}
				attachmentLock := sharedVolumeAttachmentLock(meta.AttachmentID)
				attachmentLock.Lock()
				legacy, err := drainLegacyReadWriteSharedVolumeLockedForRecovery(meta, filepath.Join(root, entry.Name()), v)
				attachmentLock.Unlock()
				releaseSharedVolumePending(meta.AttachmentID)
				if err != nil {
					if !errors.Is(err, errSharedVolumeRecoveryDeferred) {
						reportSharedVolumeCleanupError(legacy, "disabled read-write recovery drain", err)
					}
					recoveryErr = err
				} else {
					log.Printf("[host-agent] shared-volume recovery: disabled read-write attachment %s drained", meta.AttachmentID)
				}
				continue
			}
		}
		if v == nil || v.apiSock == "" {
			continue
		} // stopped/deleted sandbox; CP reconciliation owns its record
		if !claimSharedVolumePending(meta.AttachmentID) {
			recoveryErr = fmt.Errorf("attachment %s recovery is already in progress", meta.AttachmentID)
			continue
		}
		attachmentDir := filepath.Join(root, entry.Name())
		flight, err := registerSharedVolumeRecoveryFlight(meta, attachmentDir)
		if err != nil {
			releaseSharedVolumePending(meta.AttachmentID)
			recoveryErr = err
			continue
		}
		reservation := sharedVolumeRecoveryReservation{meta: meta, attachmentDir: attachmentDir, flight: flight}
		_, err = recoverSharedVolumeReservation(reservation)
		releaseSharedVolumePending(meta.AttachmentID)
		if err != nil {
			log.Printf("[host-agent] shared-volume recovery: attachment %s will need retry: %v", meta.AttachmentID, err)
			recoveryErr = err
		} else {
			log.Printf("[host-agent] shared-volume recovery: attachment %s remounted", meta.AttachmentID)
		}
	}
	return recoveryErr
}

func recoverSharedVolumeReservation(reservation sharedVolumeRecoveryReservation) (*sharedVolumeMount, error) {
	meta := reservation.meta
	if !sharedVolumePendingClaimed(meta.AttachmentID) {
		err := fmt.Errorf("attachment %s lost its recovery reservation", meta.AttachmentID)
		reservation.flight.complete(nil, err)
		retireSharedVolumeRecoveryFlightWithoutMount(reservation.flight, nil, err)
		return nil, err
	}
	if !beginSharedVolumeWork() {
		err := fmt.Errorf("host-agent is shutting down; shared-volume recovery %s was not started", meta.AttachmentID)
		reservation.flight.complete(nil, err)
		retireSharedVolumeRecoveryFlightWithoutMount(reservation.flight, nil, err)
		return nil, err
	}
	defer sharedVolumeWork.Done()
	sharedVolumeTeardownMu.RLock()
	defer sharedVolumeTeardownMu.RUnlock()
	sharedVolumeSnapshotMu.RLock()
	defer sharedVolumeSnapshotMu.RUnlock()
	attachmentLock := sharedVolumeAttachmentLock(meta.AttachmentID)
	attachmentLock.Lock()
	defer attachmentLock.Unlock()

	mount, err := recoverSharedVolumeReservationLocked(reservation)
	// Wake attach/detach joiners while the lifecycle lock is still held. They
	// can observe the exact result now, but cannot mutate it until this recovery
	// generation has fully left stale-cleanup/replacement publication.
	reservation.flight.complete(mount, err)
	retireSharedVolumeRecoveryFlightWithoutMount(reservation.flight, mount, err)
	return mount, err
}

func recoverSharedVolumeReservationLocked(reservation sharedVolumeRecoveryReservation) (*sharedVolumeMount, error) {
	meta := reservation.meta

	vmsMu.Lock()
	v := vms[meta.SandboxID]
	if v != nil {
		// Copy the only fields recovery needs while the registry lock is held;
		// no guest/FUSE I/O is allowed under vmsMu.
		v = &vmEntry{apiSock: v.apiSock, jailDir: v.jailDir, epoch: v.epoch}
	}
	vmsMu.Unlock()
	// Boot recovery is a separate path from recoverSharedVolumesForSandbox.
	// Retire only legacy RW state before the missing-VM skip, active-owner reuse,
	// cleanup normalization, or reserved reattach can preserve it. A v1 record
	// must instead retain its quota-image spool until CP reconciliation.
	if meta.Mode == "rw" {
		if _, gatewayErr := sharedVolumeGatewayRecoverySession(meta); gatewayErr != nil {
			legacy, err := drainLegacyReadWriteSharedVolumeLockedForRecovery(meta, reservation.attachmentDir, v)
			if err != nil {
				if !errors.Is(err, errSharedVolumeRecoveryDeferred) {
					reportSharedVolumeCleanupError(legacy, "disabled read-write startup recovery drain", err)
				}
				return nil, err
			}
			log.Printf("[host-agent] shared-volume startup recovery: disabled legacy read-write attachment %s drained", meta.AttachmentID)
			return nil, nil
		}
	}
	if v == nil || v.apiSock == "" {
		return nil, nil // stopped/deleted sandbox; CP reconciliation owns its record
	}

	// An active mount only wins this recovery race when it belongs to the same
	// currently-registered VM epoch. Old-epoch plumbing is cleanup debt.
	if owner, active := activeSharedVolume(meta.AttachmentID); active {
		vmsMu.Lock()
		current := vms[meta.SandboxID]
		currentOwns := current != nil && activeSharedVolumeOwns(owner, meta.SandboxID, current.epoch) && current.sharedVolumes[meta.AttachmentID] == owner.mount
		vmsMu.Unlock()
		if currentOwns {
			return owner.mount, nil
		}
		if meta.Mode == "rw" {
			if _, gatewayErr := sharedVolumeGatewayRecoverySession(meta); gatewayErr == nil {
				owner.mount.preserveGatewaySpool = true
			}
		}
		if err := detachSharedVolumeForRecoveryLocked(owner.mount, false); err != nil {
			reportSharedVolumeCleanupError(owner.mount, "recovery stale active cleanup", err)
			return nil, err
		}
		clearActiveSharedVolume(owner.mount)
	}
	if sharedVolumeRecoveryRequiresCleanup(meta) {
		debt := sharedVolumeMountFromMeta(meta, reservation.attachmentDir, v.jailDir, v.epoch)
		if err := detachSharedVolumeForRecoveryLocked(debt, meta.GuestMountMayExist || meta.DeviceMayExist); err != nil {
			reportSharedVolumeCleanupError(debt, "recovery attach cleanup debt", err)
			return nil, err
		}
		clearActiveSharedVolume(debt)
		if err := removeSharedVolumeAttachmentDir(meta.AttachmentID); err != nil {
			log.Printf("[host-agent] shared-volume recovery: remove cleaned attach debt %s: %v", meta.AttachmentID, err)
		}
		return nil, nil
	}
	var err error
	meta, err = normalizeDrainedSharedVolumeMetaForRecovery(meta)
	if err != nil {
		return nil, err
	}

	stale := sharedVolumeMountFromMeta(meta, reservation.attachmentDir, v.jailDir, v.epoch)
	if meta.Mode == "rw" {
		stale.preserveGatewaySpool = true
	}
	if err := detachSharedVolumeForRecoveryLocked(stale, true); err != nil {
		reportSharedVolumeCleanupError(stale, "recovery stale cleanup", err)
		return nil, err // never replace a mount whose acknowledged writes did not drain
	}
	return attachReservedSharedVolumeLocked(meta)
}

func detachSharedVolumeForRecoveryLocked(m *sharedVolumeMount, guestLive bool) error {
	unlockNamespace := lockGuestVolumeMountNamespace(m.SandboxID)
	defer unlockNamespace()
	return detachSharedVolumeMountLocked(m, guestLive)
}

// attachReservedSharedVolumeLocked is the only path allowed to reuse persisted
// host state. Its caller owns sharedVolumePending plus the attachment lifecycle
// lock and the teardown/snapshot admission guards.
func attachReservedSharedVolumeLocked(meta sharedVolumeAttachmentMeta) (*sharedVolumeMount, error) {
	c, err := sharedVolumeConfigFromEnv()
	if err != nil {
		return nil, err
	}
	if meta.Mode == "rw" {
		session, err := sharedVolumeGatewayRecoverySession(meta)
		if err != nil {
			return nil, err
		}
		return attachSharedVolumeLocked(meta.AttachmentID, meta.VolumeID, meta.OrgID, meta.NamespaceFingerprint, meta.SandboxID, meta.MountPath, meta.Subpath, meta.Mode, c, true, session)
	}
	return attachSharedVolumeLocked(meta.AttachmentID, meta.VolumeID, meta.OrgID, meta.NamespaceFingerprint, meta.SandboxID, meta.MountPath, meta.Subpath, meta.Mode, c, true)
}

// sharedVolumeGatewayRecoverySession distinguishes a v1 writer from legacy RW
// metadata. Legacy sessions are permanently drained; a v1 session can recover
// only when the credential-free attachment metadata and root-only state WAL
// agree and the spool location is exactly the quota-image mountpoint.
func sharedVolumeGatewayRecoverySession(meta sharedVolumeAttachmentMeta) (sharedVolumeWriteGatewaySession, error) {
	if meta.Mode != "rw" || meta.WriteGatewaySessionID == "" || meta.WriteGatewayGeneration == "" || !validSharedVolumeWriteGatewayFingerprint(meta.WriteGatewayFingerprint) {
		return sharedVolumeWriteGatewaySession{}, fmt.Errorf("missing v1 shared-volume gateway recovery metadata")
	}
	state, err := readSharedVolumeWriteGatewayState(meta.AttachmentID)
	if err != nil {
		return sharedVolumeWriteGatewaySession{}, err
	}
	wantSpool := sharedVolumeGatewaySpoolDir(meta.AttachmentID)
	if state.SessionID != meta.WriteGatewaySessionID || state.Generation != meta.WriteGatewayGeneration || state.CapabilityFingerprint != meta.WriteGatewayFingerprint || state.SpoolDir == "" || filepath.Clean(state.SpoolDir) != filepath.Clean(wantSpool) {
		return sharedVolumeWriteGatewaySession{}, fmt.Errorf("v1 shared-volume gateway recovery state does not match attachment metadata")
	}
	return sharedVolumeWriteGatewaySession{SessionID: state.SessionID, Generation: state.Generation, CapabilityFingerprint: state.CapabilityFingerprint}, nil
}

// sharedVolumeGatewaySessionForVirtiofsRemediation verifies durable v1 state
// against the active attachment before a crashed virtiofs transport is allowed
// to remount RW.
func sharedVolumeGatewaySessionForVirtiofsRemediation(m *sharedVolumeMount) (sharedVolumeWriteGatewaySession, error) {
	if m == nil || m.Mode != "rw" {
		return sharedVolumeWriteGatewaySession{}, fmt.Errorf("not a read-write shared-volume attachment")
	}
	meta, err := readSharedVolumeMeta(sharedVolumeMetaPath(m.AttachmentID))
	if err != nil {
		return sharedVolumeWriteGatewaySession{}, err
	}
	if meta.AttachmentID != m.AttachmentID || meta.SandboxID != m.SandboxID || meta.VolumeID != m.VolumeID || meta.OrgID != m.OrgID {
		return sharedVolumeWriteGatewaySession{}, fmt.Errorf("write gateway remediation metadata does not match active attachment")
	}
	return sharedVolumeGatewayRecoverySession(meta)
}

// preserveSharedVolumeGatewayForRestart proves that a running writer is the
// durable v1 gateway before graceful shutdown treats it as restartable.  The
// proof is intentionally the same one used by virtiofs remediation: metadata
// and the root-only state must agree before we retain either its spool or CP
// capability.  Missing or mismatched state is legacy and follows the ordinary
// drain/close path instead of being silently revived on the next agent boot.
func preserveSharedVolumeGatewayForRestart(m *sharedVolumeMount) (sharedVolumeWriteGatewaySession, bool) {
	if m == nil {
		return sharedVolumeWriteGatewaySession{}, false
	}
	m.cleanupMu.Lock()
	defer m.cleanupMu.Unlock()
	session, err := sharedVolumeGatewaySessionForVirtiofsRemediation(m)
	if err != nil {
		return sharedVolumeWriteGatewaySession{}, false
	}
	m.preserveGatewaySpool = true
	m.WriteGatewaySession = session
	return session, true
}

func sharedVolumeMountFromMeta(meta sharedVolumeAttachmentMeta, attachmentDir, jailDir string, epoch uint64) *sharedVolumeMount {
	return &sharedVolumeMount{
		AttachmentID: meta.AttachmentID, VolumeID: meta.VolumeID, OrgID: meta.OrgID, NamespaceFingerprint: meta.NamespaceFingerprint, SandboxID: meta.SandboxID,
		MountPath: meta.MountPath, Subpath: meta.Subpath, Mode: meta.Mode, Tag: sharedVolumeTag(meta.AttachmentID),
		HostMount: filepath.Join(attachmentDir, "mount"), ConfigPath: filepath.Join(attachmentDir, "rclone.conf"),
		SocketPath: filepath.Join(jailDir, "shared-volume-"+sharedVolumeTag(meta.AttachmentID)+".sock"), Epoch: epoch,
		FusePID: meta.FusePID, FuseStart: meta.FuseStart, FuseScope: meta.FuseScope,
		VirtiofsPID: meta.VirtiofsPID, VirtiofsStart: meta.VirtiofsStart, VirtiofsScope: meta.VirtiofsScope,
		RCSocket:            meta.RCSocket,
		WriteGatewaySession: sharedVolumeWriteGatewaySession{SessionID: meta.WriteGatewaySessionID, Generation: meta.WriteGatewayGeneration, CapabilityFingerprint: meta.WriteGatewayFingerprint},
		cleanupRequired:     meta.CleanupRequired, cleanupPhase: meta.CleanupPhase,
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
		if err := detachSharedVolumeMountAfterGuestDeath(m); err != nil {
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
			if m.Mode == "rw" {
				if _, ok := preserveSharedVolumeGatewayForRestart(m); ok {
					log.Printf("[host-agent] graceful shutdown: preserving valid v1 shared-volume writer %s for fenced recovery", m.AttachmentID)
				}
			}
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
	if err := detachSharedVolumeMountAfterGuestDeath(m); err != nil {
		reportSharedVolumeCleanupError(m, "restore superseded attachment", err)
		return fmt.Errorf("attachment %s: %w", attachmentID, err)
	}
	clearActiveSharedVolume(m)
	if err := removeSharedVolumeAttachmentDir(attachmentID); err != nil {
		return fmt.Errorf("attachment %s: %w", attachmentID, err)
	}
	return nil
}
