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
	SandboxID    string
	MountPath    string
	Subpath      string
	Mode         string
	Tag          string
	Source       string
	HostMount    string
	ConfigPath   string
	FuseCmd      *exec.Cmd
	VirtiofsCmd  *exec.Cmd
	SocketPath   string
	Epoch        uint64
}

// sharedVolumeAttachmentMeta is deliberately credential-free. It survives an
// agent restart so the host can recreate its FUSE/virtio-fs plumbing using the
// host's own PT_VOLUME_S3_* settings, never a serialized secret.
type sharedVolumeAttachmentMeta struct {
	AttachmentID string `json:"attachment_id"`
	VolumeID     string `json:"volume_id"`
	OrgID        string `json:"organization_id"`
	SandboxID    string `json:"sandbox_id"`
	MountPath    string `json:"mount_path"`
	Subpath      string `json:"subpath"`
	Mode         string `json:"mode"`
}

var sharedVolumeMu sync.Mutex
var sharedVolumePending = map[string]bool{}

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
	meta := sharedVolumeAttachmentMeta{AttachmentID: m.AttachmentID, VolumeID: m.VolumeID, OrgID: m.OrgID, SandboxID: m.SandboxID, MountPath: m.MountPath, Subpath: m.Subpath, Mode: m.Mode}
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

func killSharedVolumeProcess(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-done
	}
}

func unmountSharedVolumeHost(m *sharedVolumeMount) {
	if m == nil {
		return
	}
	// FUSE mount teardown is intentionally best-effort and idempotent.  The
	// process is killed after unmount so open handles get a clean disconnect.
	if _, err := mountFstype(m.HostMount); err == nil {
		if binary, lookErr := exec.LookPath("fusermount3"); lookErr == nil {
			_ = exec.Command(binary, "-u", "-z", m.HostMount).Run()
		} else {
			_ = exec.Command("umount", "-l", m.HostMount).Run()
		}
	}
	killSharedVolumeProcess(m.FuseCmd)
	_ = os.Remove(m.ConfigPath)
	_ = os.Remove(m.SocketPath)
	_ = os.Remove(m.HostMount)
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
		unmountSharedVolumeHost(m)
		return nil, err
	}
	m.VirtiofsCmd, err = startSharedVolumeVirtiofsd(sandboxID, cpu, ramMb, hostMount, socketPath, base)
	if err != nil {
		unmountSharedVolumeHost(m)
		return nil, err
	}
	if out, err := chRemoteCtx(apiSock, 15*time.Second, "add-fs", sharedVolumeAddFSArg(m)); err != nil {
		killVirtiofsd(m.VirtiofsCmd)
		unmountSharedVolumeHost(m)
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
		killVirtiofsd(m.VirtiofsCmd)
		unmountSharedVolumeHost(m)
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
	var first error
	if guestLive {
		if _, err := guestExec(m.SandboxID, []string{"sh", "-c", "sync; umount " + shellQuote(m.MountPath)}, 15*time.Second); err != nil {
			first = fmt.Errorf("guest shared-volume unmount: %w", err)
		}
		vmsMu.Lock()
		v := vms[m.SandboxID]
		apiSock := ""
		if v != nil && v.epoch == m.Epoch {
			apiSock = v.apiSock
		}
		vmsMu.Unlock()
		if apiSock != "" {
			if err := chRemoveSharedFS(apiSock, m); err != nil && first == nil {
				first = fmt.Errorf("shared-volume remove-fs: %w", err)
			}
		}
	}
	killVirtiofsd(m.VirtiofsCmd)
	unmountSharedVolumeHost(m)
	return first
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
	delete(v.sharedVolumes, attachmentID)
	vmsMu.Unlock()
	err := detachSharedVolumeMount(m, true)
	if removeErr := os.Remove(sharedVolumeMetaPath(attachmentID)); removeErr != nil && !os.IsNotExist(removeErr) && err == nil {
		err = fmt.Errorf("remove shared-volume attachment metadata: %w", removeErr)
	}
	return err
}

func cleanupSharedVolumesForTeardown(v *vmEntry) {
	if v == nil {
		return
	}
	for _, m := range v.sharedVolumes {
		_ = detachSharedVolumeMount(m, false)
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
		apiSock := ""
		if v != nil {
			apiSock = v.apiSock
		}
		vmsMu.Unlock()
		if apiSock == "" {
			continue
		} // stopped/deleted sandbox; CP reconciliation owns its record
		// All operations are bounded and best-effort. A failure leaves a clear
		// retryable log and the command reconciler can re-send the attachment.
		_, _ = guestExec(meta.SandboxID, []string{"sh", "-c", "umount " + shellQuote(meta.MountPath)}, 10*time.Second)
		stale := &sharedVolumeMount{AttachmentID: meta.AttachmentID, Tag: sharedVolumeTag(meta.AttachmentID), HostMount: filepath.Join(root, entry.Name(), "mount"), ConfigPath: filepath.Join(root, entry.Name(), "rclone.conf"), SocketPath: filepath.Join(v.jailDir, "shared-volume-"+sharedVolumeTag(meta.AttachmentID)+".sock")}
		_ = chRemoveSharedFS(apiSock, stale)
		unmountSharedVolumeHost(stale)
		if _, err := attachSharedVolume(meta.AttachmentID, meta.VolumeID, meta.OrgID, meta.SandboxID, meta.MountPath, meta.Subpath, meta.Mode); err != nil {
			log.Printf("[host-agent] shared-volume recovery: attachment %s will need retry: %v", meta.AttachmentID, err)
		} else {
			log.Printf("[host-agent] shared-volume recovery: attachment %s remounted", meta.AttachmentID)
		}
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
		if err := os.RemoveAll(filepath.Join(root, entry.Name())); err != nil {
			log.Printf("[host-agent] sandbox.delete %s: remove shared-volume attachment %s: %v", sandboxID, entry.Name(), err)
		}
	}
}
