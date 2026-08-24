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
	// rclone's VFS write-back cache is deliberately enabled.  A successful
	// guest write therefore is not proof that the object already reached S3;
	// every teardown must make the host FUSE mount acknowledge a syncfs before
	// it is allowed to terminate rclone.
	sharedVolumeFlushTimeout = 30 * time.Second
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
}

// sharedVolumeAttachmentMeta is deliberately credential-free. It survives an
// agent restart so the host can recreate its FUSE/virtio-fs plumbing using the
// host's own PT_VOLUME_S3_* settings, never a serialized secret.
type sharedVolumeAttachmentMeta struct {
	AttachmentID  string `json:"attachment_id"`
	VolumeID      string `json:"volume_id"`
	OrgID         string `json:"organization_id"`
	SandboxID     string `json:"sandbox_id"`
	MountPath     string `json:"mount_path"`
	Subpath       string `json:"subpath"`
	Mode          string `json:"mode"`
	FusePID       int    `json:"fuse_pid,omitempty"`
	FuseStart     uint64 `json:"fuse_start_ticks,omitempty"`
	VirtiofsPID   int    `json:"virtiofs_pid,omitempty"`
	VirtiofsStart uint64 `json:"virtiofs_start_ticks,omitempty"`
}

var sharedVolumeMu sync.Mutex
var sharedVolumePending = map[string]bool{}
var sharedVolumeActive sync.Map // attachment ID -> *sharedVolumeMount still owning live plumbing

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
	return c, nil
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
	if !utf8.ValidString(p) || strings.ContainsRune(p, utf8.RuneError) || p == "" || !strings.HasPrefix(p, "/") || p == "/" || filepath.Clean(p) != p || strings.Contains(p, "//") || strings.ContainsAny(p, "\\%\x00\n\r\t ") {
		return fmt.Errorf("mount_path must be a normalized absolute guest path")
	}
	for _, blocked := range []string{"/bin", "/dev", "/etc", "/lib", "/lib64", "/proc", "/run", "/sbin", "/sys", "/usr", "/var"} {
		if p == blocked || strings.HasPrefix(p, blocked+"/") {
			return fmt.Errorf("mount_path targets protected guest directory %s", blocked)
		}
	}
	return nil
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

func sharedVolumeFuseArgs(c sharedVolumeConfig, source, hostMount, configPath, cacheDir string, readOnly bool) []string {
	args := []string{"--config", configPath, "mount", "platinum-volume:" + c.Bucket + "/" + source, hostMount,
		"--cache-dir", cacheDir,
		"--vfs-cache-mode", "writes", "--vfs-cache-max-size", sharedVolumeVFSCacheMaxSize,
		"--vfs-write-back", "1s", "--dir-cache-time", "1s", "--poll-interval", "0", "--umask", "077"}
	if readOnly {
		args = append(args, "--read-only")
	}
	return args
}

func startSharedVolumeFuse(c sharedVolumeConfig, source, hostMount, configPath string, readOnly bool) (*exec.Cmd, error) {
	backend := strings.TrimSpace(os.Getenv("PT_VOLUME_FUSE_BINARY"))
	if backend == "" {
		backend = "rclone"
	}
	if filepath.Base(backend) != "rclone" {
		return nil, fmt.Errorf("shared-volume FUSE backend %q is unsupported; install rclone or set PT_VOLUME_FUSE_BINARY=rclone", filepath.Base(backend))
	}
	binary, err := exec.LookPath(backend)
	if err != nil {
		return nil, fmt.Errorf("shared-volume FUSE backend unavailable: rclone is not installed on this host")
	}
	if err := os.MkdirAll(hostMount, 0o700); err != nil {
		return nil, fmt.Errorf("create shared-volume mount directory: %w", err)
	}
	cacheDir := sharedVolumeCacheDir(hostMount)
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return nil, fmt.Errorf("create shared-volume cache directory: %w", err)
	}
	args := sharedVolumeFuseArgs(c, source, hostMount, configPath, cacheDir, readOnly)
	cmd := exec.Command(binary, args...)
	cmd.Env = sharedVolumeProcessEnv()
	cmd.Stdout = openLogShared(filepath.Dir(hostMount), "rclone.log")
	cmd.Stderr = cmd.Stdout
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start shared-volume FUSE backend: %w", err)
	}
	deadline := time.Now().Add(sharedVolumeMountTimeout)
	for time.Now().Before(deadline) {
		if mounted, _ := mountFstype(hostMount); mounted != "" {
			return cmd, nil
		}
		if cmd.ProcessState != nil && cmd.ProcessState.Exited() {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	killSharedVolumeProcess(cmd)
	return nil, fmt.Errorf("shared-volume FUSE mount did not become ready within %s", sharedVolumeMountTimeout)
}

func startSharedVolumeVirtiofsd(sandboxID string, cpu, ramMb int, hostMount, socketPath, logDir string) (*exec.Cmd, error) {
	cmd := launchVirtiofsd(sandboxID, cpu, ramMb, socketPath, hostMount)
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

// killSharedVolumeProcess is only used for an rclone Cmd owned by this agent.
// It reaps that child but, unlike the historical helper, never lets an
// uninterruptible process block lifecycle teardown forever.
func killSharedVolumeProcess(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-time.After(2 * time.Second):
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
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
	if !sharedVolumeRecordedProcessAlive(pid, start) {
		return nil
	}
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if !sharedVolumeRecordedProcessAlive(pid, start) {
			return nil
		}
		time.Sleep(25 * time.Millisecond)
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if !sharedVolumeRecordedProcessAlive(pid, start) {
			return nil
		}
		time.Sleep(25 * time.Millisecond)
	}
	return fmt.Errorf("shared-volume inherited rclone pid=%d survived SIGKILL", pid)
}

var syncSharedVolumeMountFn = syncSharedVolumeMount

// flushSharedVolumeHost has a timeout around syncfs because a dead object
// endpoint must not strand stop/delete forever.  Crucially, a timeout is a
// FAILED detach: the caller retains the FUSE process and mount rather than
// killing rclone with acknowledged write-back data still pending.
func flushSharedVolumeHost(m *sharedVolumeMount) error {
	if m == nil || m.HostMount == "" {
		return nil
	}
	if _, err := mountFstype(m.HostMount); err != nil {
		// No mount means there is no FUSE cache left to drain.  This is the
		// normal stopped-sandbox/recovery case, and lets metadata cleanup stay
		// idempotent without pretending a non-existent mount was flushed.
		return nil
	}
	done := make(chan error, 1)
	go func() { done <- syncSharedVolumeMountFn(m.HostMount) }()
	select {
	case err := <-done:
		if err != nil {
			return fmt.Errorf("shared-volume attachment %s host flush: %w", m.AttachmentID, err)
		}
		return nil
	case <-time.After(sharedVolumeFlushTimeout):
		return fmt.Errorf("shared-volume attachment %s host flush timed out after %s; rclone left running to preserve acknowledged writes", m.AttachmentID, sharedVolumeFlushTimeout)
	}
}

// unmountSharedVolumeHostAfterFlush is deliberately private to the drain path
// below.  A FUSE unmount causes rclone to stop; allowing another call site to
// invoke it without a prior syncfs would silently resurrect the write-loss bug.
func unmountSharedVolumeHostAfterFlush(m *sharedVolumeMount) error {
	if m == nil {
		return nil
	}
	// Do not use lazy unmount here.  By this point guest/CH writers are gone and
	// syncfs has acknowledged the VFS cache, so a regular bounded unmount is the
	// correct proof that the FUSE connection has actually been released.
	if _, err := mountFstype(m.HostMount); err == nil {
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
	if err := killSharedVolumeProcess(m.FuseCmd); err != nil {
		return err
	}
	if err := stopRecordedSharedVolumeProcess(m.FusePID, m.FuseStart); err != nil {
		return err
	}
	_ = os.Remove(m.ConfigPath)
	_ = os.Remove(m.SocketPath)
	_ = os.Remove(m.HostMount)
	return nil
}

// stopUnsupervisedSharedVirtiofsd is used only while an attach is still being
// assembled.  Once an attachment is published, superviseSharedVolumeVirtiofsd
// becomes the sole Wait owner instead.
func stopUnsupervisedSharedVirtiofsd(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-time.After(500 * time.Millisecond):
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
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
// retries the SAME socket path for up to a minute.  Re-spawning a fresh daemon
// at that path prevents a transient backend exit from becoming guest EIO.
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
		_ = cmd.Wait() // sole Wait owner after the attachment is published
		if sharedVolumeStopping(m) {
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
		log.Printf("[host-agent] shared-volume attachment %s virtiofsd exited while %s is live; respawning at %s (reconnect #%d)", m.AttachmentID, m.SandboxID, m.SocketPath, respawns)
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
		cmd = newCmd
	}
}

func startSharedVolumeVirtiofsdSupervisor(m *sharedVolumeMount, cpu, ramMb int) {
	if m == nil || m.VirtiofsCmd == nil || m.virtiofsDone != nil {
		return
	}
	m.virtiofsStop = make(chan struct{})
	m.virtiofsDone = make(chan struct{})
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
		if m.VirtiofsCmd != nil {
			return stopUnsupervisedSharedVirtiofsd(m.VirtiofsCmd)
		}
		return stopRecordedSharedVolumeProcess(m.VirtiofsPID, m.VirtiofsStart)
	}
	m.virtiofsStopOnce.Do(func() { close(m.virtiofsStop) })
	m.virtiofsProcMu.Lock()
	cmd := m.VirtiofsCmd
	m.virtiofsProcMu.Unlock()
	if cmd != nil && cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	}
	select {
	case <-m.virtiofsDone:
		return nil
	case <-time.After(500 * time.Millisecond):
		if cmd != nil && cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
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
// terminate rclone.  The order is non-negotiable: syncfs completes first;
// only then can the vhost-user backend and FUSE mount disappear.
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
// preserve, but still takes the same drain path.  Keeping one rclone teardown
// primitive makes it impossible for a future attach rollback to bypass syncfs.
func discardFailedSharedVolumeAttach(m *sharedVolumeMount) {
	if m == nil {
		return
	}
	if m.FuseCmd == nil && m.FusePID == 0 {
		_ = stopSharedVolumeVirtiofsd(m)
		_ = os.Remove(m.ConfigPath)
		_ = os.Remove(m.SocketPath)
		_ = os.Remove(m.HostMount)
		return
	}
	if err := drainSharedVolumeHost(m); err != nil {
		reportSharedVolumeCleanupError(m, "attach rollback", err)
	}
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

	sharedVolumeMu.Lock()
	if sharedVolumePending[attachmentID] {
		sharedVolumeMu.Unlock()
		return nil, fmt.Errorf("shared-volume attachment %s is already being attached", attachmentID)
	}
	vmsMu.Lock()
	if live := vms[sandboxID]; live != nil {
		if existing := live.sharedVolumes[attachmentID]; existing != nil {
			vmsMu.Unlock()
			sharedVolumeMu.Unlock()
			return existing, nil
		}
		for _, existing := range live.sharedVolumes {
			if existing.MountPath == mountPath {
				vmsMu.Unlock()
				sharedVolumeMu.Unlock()
				return nil, fmt.Errorf("mount_path %s is already used by a shared-volume attachment", mountPath)
			}
		}
	}
	vmsMu.Unlock()
	sharedVolumePending[attachmentID] = true
	sharedVolumeMu.Unlock()
	defer func() { sharedVolumeMu.Lock(); delete(sharedVolumePending, attachmentID); sharedVolumeMu.Unlock() }()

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
	m := &sharedVolumeMount{AttachmentID: attachmentID, VolumeID: volumeID, OrgID: orgID, SandboxID: sandboxID, MountPath: mountPath, Subpath: subpath, Mode: mode, Tag: sharedVolumeTag(attachmentID), Source: sharedVolumeSource(c, orgID, volumeID, subpath), HostMount: hostMount, ConfigPath: configPath, SocketPath: socketPath, Epoch: epoch}
	m.FuseCmd, err = startSharedVolumeFuse(c, m.Source, hostMount, configPath, mode == "ro")
	if err != nil {
		discardFailedSharedVolumeAttach(m)
		return nil, err
	}
	m.FusePID, m.FuseStart = sharedVolumeCmdIdentity(m.FuseCmd)
	m.VirtiofsCmd, err = startSharedVolumeVirtiofsd(sandboxID, cpu, ramMb, hostMount, socketPath, base)
	if err != nil {
		discardFailedSharedVolumeAttach(m)
		return nil, err
	}
	m.VirtiofsPID, m.VirtiofsStart = sharedVolumeCmdIdentity(m.VirtiofsCmd)
	if out, err := chRemoteCtx(apiSock, 15*time.Second, "add-fs", sharedVolumeAddFSArg(m)); err != nil {
		discardFailedSharedVolumeAttach(m)
		return nil, fmt.Errorf("shared-volume add-fs: %w: %s", err, strings.TrimSpace(string(out)))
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
		_ = chRemoveSharedFS(apiSock, m)
		discardFailedSharedVolumeAttach(m)
		if err != nil {
			return nil, fmt.Errorf("guest shared-volume mount: %w", err)
		}
		return nil, fmt.Errorf("guest shared-volume mount failed")
	}
	vmsMu.Lock()
	live := vms[sandboxID]
	if live == nil || live.epoch != epoch {
		vmsMu.Unlock()
		_ = detachSharedVolumeMount(m, true)
		return nil, fmt.Errorf("sandbox restarted while shared volume was attaching")
	}
	if err := writeSharedVolumeMeta(m); err != nil {
		vmsMu.Unlock()
		_ = detachSharedVolumeMount(m, true)
		return nil, fmt.Errorf("persist shared-volume attachment metadata: %w", err)
	}
	if live.sharedVolumes == nil {
		live.sharedVolumes = make(map[string]*sharedVolumeMount)
	}
	live.sharedVolumes[attachmentID] = m
	vmsMu.Unlock()
	sharedVolumeActive.Store(attachmentID, m)
	startSharedVolumeVirtiofsdSupervisor(m, cpu, ramMb)
	log.Printf("[host-agent] shared-volume attachment %s mounted for sandbox %s at %s (%s)", attachmentID, sandboxID, mountPath, mode)
	return m, nil
}

func chRemoveSharedFS(apiSock string, m *sharedVolumeMount) error {
	_, err := chRemoteCtx(apiSock, 15*time.Second, "remove-device", sharedVolumeFSDeviceID(m))
	return err
}

func detachSharedVolumeMount(m *sharedVolumeMount, guestLive bool) error {
	if m == nil {
		return nil
	}
	m.cleanupMu.Lock()
	defer m.cleanupMu.Unlock()
	if guestLive {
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
	}
	return drainSharedVolumeHost(m)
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
		vmsMu.Unlock()
		return nil
	} // idempotent command delivery
	if m.MountPath != mountPath {
		vmsMu.Unlock()
		return fmt.Errorf("attachment %s does not use mount_path %s", attachmentID, mountPath)
	}
	vmsMu.Unlock()
	if err := detachSharedVolumeMount(m, true); err != nil {
		reportSharedVolumeCleanupError(m, "explicit detach", err)
		return err
	}
	vmsMu.Lock()
	if live := vms[sandboxID]; live != nil && live.sharedVolumes[attachmentID] == m {
		delete(live.sharedVolumes, attachmentID)
	}
	vmsMu.Unlock()
	sharedVolumeActive.CompareAndDelete(attachmentID, m)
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
		sharedVolumeActive.CompareAndDelete(m.AttachmentID, m)
	}
}

// recoverSharedVolumes replays persisted attachment metadata after VM recovery.
// We first remove the old hotplug device/mount best-effort: a systemd restart
// may have killed the backend while CH and its stale device survived. Replaying
// against a fresh backend is safer than claiming the old FUSE session survived.
func recoverSharedVolumes() {
	recoverSharedVolumesForSandbox("")
}

// recoverSharedVolumesForSandbox is also used after a normal stop/start. An
// empty sandboxID means host-agent boot recovery; otherwise it replays just
// that sandbox's persisted attachments before the command reports it running.
func recoverSharedVolumesForSandbox(sandboxID string) {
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
		if _, live := sharedVolumeActive.Load(meta.AttachmentID); live {
			continue // a command won the race and already owns current plumbing
		}
		// All operations are bounded and best-effort. A failure leaves a clear
		// retryable log and the command reconciler can re-send the attachment.
		stale := sharedVolumeMountFromMeta(meta, filepath.Join(root, entry.Name()), v.jailDir, v.epoch)
		if err := detachSharedVolumeMount(stale, true); err != nil {
			reportSharedVolumeCleanupError(stale, "recovery stale cleanup", err)
			continue // never replace a mount whose acknowledged writes did not drain
		}
		if _, err := attachSharedVolume(meta.AttachmentID, meta.VolumeID, meta.OrgID, meta.SandboxID, meta.MountPath, meta.Subpath, meta.Mode); err != nil {
			log.Printf("[host-agent] shared-volume recovery: attachment %s will need retry: %v", meta.AttachmentID, err)
		} else {
			log.Printf("[host-agent] shared-volume recovery: attachment %s remounted", meta.AttachmentID)
		}
	}
}

func sharedVolumeMountFromMeta(meta sharedVolumeAttachmentMeta, attachmentDir, jailDir string, epoch uint64) *sharedVolumeMount {
	return &sharedVolumeMount{
		AttachmentID: meta.AttachmentID, VolumeID: meta.VolumeID, OrgID: meta.OrgID, SandboxID: meta.SandboxID,
		MountPath: meta.MountPath, Subpath: meta.Subpath, Mode: meta.Mode, Tag: sharedVolumeTag(meta.AttachmentID),
		HostMount: filepath.Join(attachmentDir, "mount"), ConfigPath: filepath.Join(attachmentDir, "rclone.conf"),
		SocketPath: filepath.Join(jailDir, "shared-volume-"+sharedVolumeTag(meta.AttachmentID)+".sock"), Epoch: epoch,
		FusePID: meta.FusePID, FuseStart: meta.FuseStart, VirtiofsPID: meta.VirtiofsPID, VirtiofsStart: meta.VirtiofsStart,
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
		if _, active := sharedVolumeActive.Load(meta.AttachmentID); active {
			continue // the in-memory owner will perform the same serialized drain
		}
		m := sharedVolumeMountFromMeta(meta, filepath.Join(root, entry.Name()), filepath.Join(dataRoot, "vms", sandboxID), 0)
		if err := detachSharedVolumeMount(m, false); err != nil {
			reportSharedVolumeCleanupError(m, phase, err)
		}
	}
}

// shutdownSharedVolumes runs on a graceful host-agent stop.  KillMode=process
// intentionally leaves child processes alive across a roll, so merely letting
// main return would strand rclone's write-back cache and live virtiofsd scopes.
// Detach every active attachment concurrently; each individual drain has its
// own strict timeout and deliberately leaves rclone alive on flush failure.
func shutdownSharedVolumes() {
	var mounts []*sharedVolumeMount
	sharedVolumeActive.Range(func(_, value any) bool {
		if m, ok := value.(*sharedVolumeMount); ok && m != nil {
			mounts = append(mounts, m)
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
			sharedVolumeActive.CompareAndDelete(m.AttachmentID, m)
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
func removeSharedVolumeMetadataForSandbox(sandboxID string) {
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
		if _, active := sharedVolumeActive.Load(meta.AttachmentID); active {
			log.Printf("[host-agent] sandbox.delete %s: shared-volume attachment %s still has an undrained mount; preserving its local state for retry", sandboxID, meta.AttachmentID)
			continue
		}
		// A host-agent restart can leave rclone alive because the unit uses
		// KillMode=process.  Drain the persisted mount before removing the
		// attachment directory; deleting its cache/config underneath that process
		// would make an already-acknowledged write unrecoverable.
		stale := sharedVolumeMountFromMeta(meta, filepath.Join(root, entry.Name()), filepath.Join(dataRoot, "vms", sandboxID), 0)
		if err := detachSharedVolumeMount(stale, false); err != nil {
			reportSharedVolumeCleanupError(stale, "delete stale cleanup", err)
			continue
		}
		if err := os.RemoveAll(filepath.Join(root, entry.Name())); err != nil {
			log.Printf("[host-agent] sandbox.delete %s: remove shared-volume attachment %s: %v", sandboxID, entry.Name(), err)
		}
	}
}
