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
	// rclone's VFS write-back cache is deliberately enabled. A successful guest
	// write is therefore not proof that the object reached S3. Teardown polls
	// this attachment's rclone RC vfs/stats endpoint until its VFS upload queue
	// is empty before it is allowed to terminate rclone.
	sharedVolumeFlushTimeout   = 30 * time.Second
	sharedVolumeRCPollInterval = 200 * time.Millisecond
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

	// publish is closed while vmsMu is held, at the same time as this mount is
	// placed in both live.sharedVolumes and sharedVolumeActive. The supervisor
	// starts before add-fs, but waits for this edge before acting on an early
	// child exit. That makes ownership publication and Wait ownership one atomic
	// lifecycle rather than a window where teardown can race an unowned child.
	published          chan struct{}
	publishOnce        sync.Once
	guestDetached      bool // protected by cleanupMu
	draining           bool // protected by cleanupMu
	drained            bool // protected by cleanupMu; no process signal/Wait after true
	degradeOnce        sync.Once
	cleanupRequired    bool
	deviceMayExist     bool
	guestMountMayExist bool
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
	CleanupRequired    bool   `json:"cleanup_required,omitempty"`
	DeviceMayExist     bool   `json:"device_may_exist,omitempty"`
	GuestMountMayExist bool   `json:"guest_mount_may_exist,omitempty"`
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
// default (~/.cache/rclone, usually the host root filesystem). The cap is per
// attachment: a noisy tenant cannot make one FUSE writer consume unbounded
// host storage. Attachment requests cannot choose this resource limit.
func sharedVolumeCacheDir(hostMount string) string {
	return filepath.Join(filepath.Dir(hostMount), "cache")
}

func sharedVolumeMetaPath(attachmentID string) string {
	return filepath.Join(sharedVolumeAttachmentDir(attachmentID), "attachment.json")
}

func writeSharedVolumeMeta(m *sharedVolumeMount) error {
	meta := sharedVolumeAttachmentMeta{
		AttachmentID: m.AttachmentID, VolumeID: m.VolumeID, OrgID: m.OrgID,
		SandboxID: m.SandboxID, MountPath: m.MountPath, Subpath: m.Subpath, Mode: m.Mode,
		FusePID: m.FusePID, FuseStart: m.FuseStart, VirtiofsPID: m.VirtiofsPID, VirtiofsStart: m.VirtiofsStart,
		RCAddr:          m.RCAddr,
		CleanupRequired: m.cleanupRequired, DeviceMayExist: m.deviceMayExist, GuestMountMayExist: m.guestMountMayExist,
	}
	b, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	p := sharedVolumeMetaPath(m.AttachmentID)
	if err := os.WriteFile(p+".new", b, 0o600); err != nil {
		return err
	}
	return os.Rename(p+".new", p)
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

// sharedVolumeProcessEnv prevents either the S3 client or virtiofsd process
// from inheriting the host's long-lived shared-volume credentials. rclone gets
// exactly the root-only config file above; virtiofsd needs neither credentials
// nor endpoint information at all.
func sharedVolumeProcessEnv() []string {
	env := make([]string, 0, len(os.Environ()))
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, "PT_VOLUME_S3_") {
			continue
		}
		env = append(env, entry)
	}
	return env
}

func sharedVolumeFuseArgs(c sharedVolumeConfig, source, hostMount, configPath, cacheDir, rcAddr string, readOnly bool) []string {
	args := []string{"--config", configPath, "mount", "platinum-volume:" + c.Bucket + "/" + source, hostMount,
		"--cache-dir", cacheDir,
		"--vfs-cache-mode", "writes", "--vfs-cache-max-size", sharedVolumeVFSCacheMaxSize,
		"--vfs-write-back", "1s", "--dir-cache-time", "1s", "--poll-interval", "0", "--umask", "077",
		"--rc", "--rc-addr", rcAddr}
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

func startSharedVolumeFuse(c sharedVolumeConfig, source, hostMount, configPath string, readOnly bool) (*exec.Cmd, string, error) {
	backend := strings.TrimSpace(os.Getenv("PT_VOLUME_FUSE_BINARY"))
	if backend == "" {
		backend = "rclone"
	}
	if filepath.Base(backend) != "rclone" {
		return nil, "", fmt.Errorf("shared-volume FUSE backend %q is unsupported; install rclone or set PT_VOLUME_FUSE_BINARY=rclone", filepath.Base(backend))
	}
	binary, err := exec.LookPath(backend)
	if err != nil {
		return nil, "", fmt.Errorf("shared-volume FUSE backend unavailable: rclone is not installed on this host")
	}
	if err := os.MkdirAll(hostMount, 0o700); err != nil {
		return nil, "", fmt.Errorf("create shared-volume mount directory: %w", err)
	}
	cacheDir := sharedVolumeCacheDir(hostMount)
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return nil, "", fmt.Errorf("create shared-volume cache directory: %w", err)
	}
	rcAddr, releaseRCAddr, err := reserveSharedVolumeRCAddr()
	if err != nil {
		return nil, "", err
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
		return nil, "", fmt.Errorf("start shared-volume FUSE backend: %w", err)
	}
	deadline := time.Now().Add(sharedVolumeMountTimeout)
	for time.Now().Before(deadline) {
		if mounted, _ := mountFstype(hostMount); mounted != "" {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_, rcErr := sharedVolumeRCStats(ctx, rcAddr)
			cancel()
			if rcErr == nil {
				return cmd, rcAddr, nil
			}
		}
		if cmd.ProcessState != nil && cmd.ProcessState.Exited() {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	killSharedVolumeProcess(cmd)
	return nil, "", fmt.Errorf("shared-volume FUSE mount and RC endpoint did not become ready within %s", sharedVolumeMountTimeout)
}

func startSharedVolumeVirtiofsd(sandboxID string, cpu, ramMb int, hostMount, socketPath, logDir string) (*exec.Cmd, error) {
	cmd := launchSharedVolumeVirtiofsd(sandboxID, cpu, ramMb, socketPath, hostMount)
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

// killSharedVolumeProcess is only used for an rclone Cmd owned by this agent.
// It reaps that child but, unlike the historical helper, never lets an
// uninterruptible process block lifecycle teardown forever.
func killSharedVolumeProcess(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	pid, start := sharedVolumeCmdIdentity(cmd)
	if !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGTERM) {
		// No trustworthy /proc identity means never issue a raw group signal.
		// Process.Signal addresses the Cmd's child only and is safe for the
		// attach-time failure path where no other Wait owner exists.
		_ = cmd.Process.Signal(syscall.SIGTERM)
	}
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-time.After(2 * time.Second):
		if !signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGKILL) {
			_ = cmd.Process.Signal(syscall.SIGKILL)
		}
		select {
		case <-done:
			return nil
		case <-time.After(2 * time.Second):
			return fmt.Errorf("shared-volume rclone pid=%d survived SIGKILL for 2s", cmd.Process.Pid)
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

// sharedVolumeRCStats is deliberately a small, context-aware HTTP request.
// rclone 1.60's VFS File.Sync is a no-op and Linux syncfs only reaches the FUSE
// kernel boundary; neither says whether the VFS write-back queue reached S3.
// vfs/stats is the rclone-side acknowledgement that matters here.
func sharedVolumeRCStats(ctx context.Context, addr string) (sharedVolumeVFSStats, error) {
	if addr == "" {
		return sharedVolumeVFSStats{}, fmt.Errorf("rclone RC endpoint is unavailable")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+addr+"/vfs/stats", strings.NewReader("{}"))
	if err != nil {
		return sharedVolumeVFSStats{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	response, err := (&http.Client{Timeout: 2 * time.Second}).Do(req)
	if err != nil {
		return sharedVolumeVFSStats{}, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return sharedVolumeVFSStats{}, fmt.Errorf("rclone RC vfs/stats returned %s", response.Status)
	}
	var stats sharedVolumeVFSStats
	if err := json.NewDecoder(response.Body).Decode(&stats); err != nil {
		return sharedVolumeVFSStats{}, fmt.Errorf("decode rclone RC vfs/stats: %w", err)
	}
	if stats.DiskCache == nil {
		return sharedVolumeVFSStats{}, fmt.Errorf("rclone RC vfs/stats omitted diskCache")
	}
	return stats, nil
}

var sharedVolumeRCStatsFn = sharedVolumeRCStats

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
	return len(entries) != 0, nil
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
	if fstype, err := mountFstype(m.HostMount); err != nil || fstype == "" {
		dirty, cacheErr := sharedVolumeCacheHasEntries(m)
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
	return waitForSharedVolumeRcloneDrain(ctx, m.AttachmentID, m.RCAddr)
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
	if fstype, err := mountFstype(m.HostMount); err == nil && fstype != "" {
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
	if m.FuseCmd != nil {
		if err := killSharedVolumeProcess(m.FuseCmd); err != nil {
			return err
		}
		// Wait above completed. Clear both the Cmd and its identity while the
		// attachment lifecycle lock is held, so a second cleanup cannot Wait or
		// signal a recycled PID/PGID.
		m.FuseCmd = nil
		m.FusePID, m.FuseStart = 0, 0
	} else if err := stopRecordedSharedVolumeProcess(m.FusePID, m.FuseStart); err != nil {
		return err
	} else {
		m.FusePID, m.FuseStart = 0, 0
	}
	_ = os.Remove(m.ConfigPath)
	_ = os.Remove(m.SocketPath)
	_ = os.Remove(m.HostMount)
	// The drain above proved there are no queued/in-progress/errored VFS writes.
	// Only now may stale clean cache metadata be discarded; failed/unknown drains
	// return before this point and retain it for a retry.
	_ = os.RemoveAll(sharedVolumeCacheDir(m.HostMount))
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
	if m == nil || m.virtiofsStop == nil {
		return false
	}
	select {
	case <-m.virtiofsStop:
		return true
	default:
		return false
	}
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
		vmsMu.Lock()
		v, live = vms[m.SandboxID]
		live = live && v != nil && v.epoch == m.Epoch && v.sharedVolumes[m.AttachmentID] == m && !sharedVolumeStopping(m)
		if live {
			m.virtiofsProcMu.Lock()
			m.VirtiofsCmd = newCmd
			m.VirtiofsPID, m.VirtiofsStart = sharedVolumeCmdIdentity(newCmd)
			m.virtiofsProcMu.Unlock()
		}
		vmsMu.Unlock()
		if !live {
			_ = stopUnsupervisedSharedVirtiofsd(newCmd)
			return
		}
		if err := writeSharedVolumeMeta(m); err != nil {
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
		_ = signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGTERM)
	}
	select {
	case <-m.virtiofsDone:
		return nil
	case <-time.After(500 * time.Millisecond):
		if cmd != nil && cmd.Process != nil {
			_ = signalRecordedSharedVolumeProcessGroup(pid, start, syscall.SIGKILL)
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

// discardFailedSharedVolumeAttach has no guest-visible successful mount to
// preserve, but still takes the same drain path. Keeping one rclone teardown
// primitive makes it impossible for a future attach rollback to bypass the
// rclone VFS durability check.
func discardFailedSharedVolumeAttach(m *sharedVolumeMount) error {
	if m == nil {
		return nil
	}
	if m.FuseCmd == nil && m.FusePID == 0 {
		_ = stopSharedVolumeVirtiofsd(m)
		_ = os.Remove(m.ConfigPath)
		_ = os.Remove(m.SocketPath)
		_ = os.Remove(m.HostMount)
		clearActiveSharedVolume(m)
		if err := os.Remove(sharedVolumeMetaPath(m.AttachmentID)); err != nil && !os.IsNotExist(err) {
			return fmt.Errorf("remove cleaned attach rollback metadata: %w", err)
		}
		return nil
	}
	if err := detachSharedVolumeMountLocked(m, true); err != nil {
		return err
	}
	clearActiveSharedVolume(m)
	if err := os.Remove(sharedVolumeMetaPath(m.AttachmentID)); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove cleaned attach rollback metadata: %w", err)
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
	m := &sharedVolumeMount{AttachmentID: attachmentID, VolumeID: volumeID, OrgID: orgID, SandboxID: sandboxID, MountPath: mountPath, Subpath: subpath, Mode: mode, Tag: sharedVolumeTag(attachmentID), Source: sharedVolumeSource(c, orgID, volumeID, subpath), HostMount: hostMount, ConfigPath: configPath, SocketPath: socketPath, Epoch: epoch, cleanupRequired: true}
	// Persist the credential-free cleanup record and attachment owner BEFORE a
	// child is spawned. Every later failure can now be retried by recovery; it
	// cannot strand a root-only rclone config/process outside all ownership.
	if err := writeSharedVolumeMeta(m); err != nil {
		_ = os.Remove(configPath)
		return nil, fmt.Errorf("persist shared-volume assembling metadata: %w", err)
	}
	publishSharedVolume(m)
	m.FuseCmd, m.RCAddr, err = startSharedVolumeFuse(c, m.Source, hostMount, configPath, mode == "ro")
	if err != nil {
		rollbackSharedVolumeAttach(m, "rclone start rollback")
		return nil, err
	}
	if sharedVolumeShutdownStarted() {
		rollbackSharedVolumeAttach(m, "shutdown attach rollback")
		return nil, fmt.Errorf("host-agent is shutting down; shared-volume attachment %s was not published", attachmentID)
	}
	m.FusePID, m.FuseStart = sharedVolumeCmdIdentity(m.FuseCmd)
	if err := writeSharedVolumeMeta(m); err != nil {
		rollbackSharedVolumeAttach(m, "rclone identity persistence rollback")
		return nil, fmt.Errorf("persist shared-volume rclone identity: %w", err)
	}
	m.VirtiofsCmd, err = startSharedVolumeVirtiofsd(sandboxID, cpu, ramMb, hostMount, socketPath, base)
	if err != nil {
		rollbackSharedVolumeAttach(m, "virtiofsd start rollback")
		return nil, err
	}
	m.VirtiofsPID, m.VirtiofsStart = sharedVolumeCmdIdentity(m.VirtiofsCmd)
	if err := writeSharedVolumeMeta(m); err != nil {
		rollbackSharedVolumeAttach(m, "virtiofsd identity persistence rollback")
		return nil, fmt.Errorf("persist shared-volume virtiofsd identity: %w", err)
	}
	// Start the sole Wait owner before add-fs. It waits for atomic publication,
	// so an early virtiofsd exit cannot fall into the old attach→publish→watcher
	// hole where teardown raced an unowned child and left a zombie/EIO backend.
	startSharedVolumeVirtiofsdSupervisor(m, cpu, ramMb)
	// add-fs can succeed while ch-remote times out. Persist its cleanup intent
	// before issuing it so that ambiguous replies never orphan a hotplug device.
	m.deviceMayExist = true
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
	if err := writeSharedVolumeMeta(m); err != nil {
		rollbackSharedVolumeAttach(m, "guest mount intent persistence rollback")
		return nil, fmt.Errorf("persist shared-volume guest mount intent: %w", err)
	}
	script := "mkdir -p -- " + shellQuote(mountPath) + " && mount -t virtiofs " + shellQuote(m.Tag) + " " + shellQuote(mountPath)
	if mode == "ro" {
		script = "mkdir -p -- " + shellQuote(mountPath) + " && mount -t virtiofs -o ro " + shellQuote(m.Tag) + " " + shellQuote(mountPath)
	}
	r, err := guestExec(sandboxID, []string{"sh", "-c", script}, 15*time.Second)
	mountOK := false
	if rm, ok := r.(map[string]any); ok {
		mountOK = exitCodeOf(rm) == 0
	}
	if err != nil || !mountOK {
		rollbackSharedVolumeAttach(m, "guest mount rollback")
		if err != nil {
			return nil, fmt.Errorf("guest shared-volume mount: %w", err)
		}
		return nil, fmt.Errorf("guest shared-volume mount failed")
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
		apiSock := ""
		if v != nil && v.epoch == m.Epoch {
			if current := v.sharedVolumes[m.AttachmentID]; current == nil || current == m {
				apiSock = v.apiSock
			}
		}
		vmsMu.Unlock()
		if apiSock == "" {
			return fmt.Errorf("shared-volume attachment %s is no longer attached to its original VM epoch; refusing to touch a replacement guest", m.AttachmentID)
		}
		// A normal (not lazy) guest unmount is the fence between a running guest
		// and the host FUSE cache.  If it fails, leave every backend alive and
		// return an observable error; disconnecting rclone here would turn open
		// file handles into EIO and can lose the final write-back window.
		guestDrain := "if grep -F -- " + shellQuote(" "+m.MountPath+" ") + " /proc/mounts >/dev/null; then sync; sync; umount " + shellQuote(m.MountPath) + "; fi"
		r, err := guestExec(m.SandboxID, []string{"sh", "-c", guestDrain}, 15*time.Second)
		if err != nil {
			return fmt.Errorf("guest shared-volume unmount: %w", err)
		}
		if rm, ok := r.(map[string]any); ok && exitCodeOf(rm) != 0 {
			return fmt.Errorf("guest shared-volume unmount failed (exit=%d): %s", exitCodeOf(rm), strings.TrimSpace(asString(rm["stderr"])))
		}
		if err := chRemoveSharedFS(apiSock, m); err != nil {
			return fmt.Errorf("shared-volume remove-fs: %w", err)
		}
		m.guestDetached = true
		m.deviceMayExist = false
	}
	if guestLive && m.deviceMayExist {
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
		if err := chRemoveSharedFS(apiSock, m); err != nil {
			return fmt.Errorf("shared-volume remove-fs: %w", err)
		}
		m.deviceMayExist = false
	}
	if err := drainSharedVolumeHost(m); err != nil {
		return err
	}
	m.drained = true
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
	if err := detachSharedVolumeMount(m, true); err != nil {
		if sharedVolumeGuestWasDetached(m) {
			unregisterSharedVolume(m)
		}
		reportSharedVolumeCleanupError(m, "virtiofsd degraded guest remount", err)
		return
	}
	unregisterSharedVolume(m)
	if _, err := attachSharedVolume(m.AttachmentID, m.VolumeID, m.OrgID, m.SandboxID, m.MountPath, m.Subpath, m.Mode); err != nil {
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
		if err := detachSharedVolumeMount(stale, false); err != nil {
			reportSharedVolumeCleanupError(stale, "explicit detach retry", err)
			return err
		}
		if removeErr := os.Remove(sharedVolumeMetaPath(attachmentID)); removeErr != nil && !os.IsNotExist(removeErr) {
			return fmt.Errorf("remove shared-volume attachment metadata: %w", removeErr)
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
	if err := detachSharedVolumeMount(m, true); err != nil {
		// Guest removal can succeed before the rclone RC drain reports a
		// durable failure. Do not leave the registry claiming a stale guest
		// mount in that case; retain metadata/cache and let a retry drain it.
		if sharedVolumeGuestWasDetached(m) {
			unregisterSharedVolume(m)
		}
		reportSharedVolumeCleanupError(m, "explicit detach", err)
		return err
	}
	unregisterSharedVolume(m)
	if removeErr := os.Remove(sharedVolumeMetaPath(attachmentID)); removeErr != nil && !os.IsNotExist(removeErr) {
		return fmt.Errorf("remove shared-volume attachment metadata: %w", removeErr)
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
			if sharedVolumeGuestWasDetached(m) {
				unregisterSharedVolume(m)
			}
			releaseSharedVolumePending(m.AttachmentID)
			return fmt.Errorf("shared-volume attachment %s pause quiesce: %w", m.AttachmentID, err)
		}
		unregisterSharedVolume(m)
		releaseSharedVolumePending(m.AttachmentID)
	}
	return nil
}

func reattachQuiescedSharedVolumes(sandboxID string, v *vmEntry, phase string) {
	if v == nil {
		return
	}
	log.Printf("[host-agent] sandbox %s: %s; reattaching quiesced shared volumes", sandboxID, phase)
	recoverSharedVolumesForSandbox(sandboxID)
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
		if err := os.RemoveAll(filepath.Join(root, entry.Name())); err != nil {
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
			if err := os.RemoveAll(filepath.Join(root, entry.Name())); err != nil {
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
		cleanupRequired: meta.CleanupRequired, deviceMayExist: meta.DeviceMayExist, guestMountMayExist: meta.GuestMountMayExist,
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
		if err := os.RemoveAll(filepath.Join(root, entry.Name())); err != nil {
			log.Printf("[host-agent] sandbox.delete %s: remove shared-volume attachment %s: %v", sandboxID, entry.Name(), err)
			cleanupErr = fmt.Errorf("remove shared-volume attachment %s: %w", meta.AttachmentID, err)
		}
		releaseSharedVolumePending(meta.AttachmentID)
	}
	return cleanupErr
}
