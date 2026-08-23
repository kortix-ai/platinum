package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func sharedVolumeArgValue(args []string, flag string) string {
	for i := range args[:len(args)-1] {
		if args[i] == flag {
			return args[i+1]
		}
	}
	return ""
}

func TestSharedVolumePathValidation(t *testing.T) {
	for _, p := range []string{"", "users/alice", "deep/path/with-unicode-\u2603"} {
		if err := validateSharedSubpath(p); err != nil {
			t.Fatalf("subpath %q rejected: %v", p, err)
		}
	}
	for _, p := range []string{"/absolute", "../x", "a/../x", "a//b", "a/%2e%2e/x", "a\\b", "a/"} {
		if err := validateSharedSubpath(p); err == nil {
			t.Fatalf("unsafe subpath %q accepted", p)
		}
	}
	for _, p := range []string{"/mnt/project", "/workspace/data", "/home/oai/share"} {
		if err := validateSharedMountPath(p); err != nil {
			t.Fatalf("mount path %q rejected: %v", p, err)
		}
	}
	for _, p := range []string{"/", "mnt/data", "/mnt//data", "/proc/x", "/etc/hosts", "/var/lib/x", "/mnt/../etc", "/mnt/%2e%2e/etc"} {
		if err := validateSharedMountPath(p); err == nil {
			t.Fatalf("unsafe mount path %q accepted", p)
		}
	}
}

func TestSharedVolumeSourceIsStableIDScoped(t *testing.T) {
	c := sharedVolumeConfig{Prefix: "platinum-volumes"}
	got := sharedVolumeSource(c, "org_abc", "vol_stable_id", "users/alice")
	want := "platinum-volumes/orgs/org_abc/volumes/vol_stable_id/data/users/alice"
	if got != want {
		t.Fatalf("source=%q want %q", got, want)
	}
	if sharedVolumeTag("att_one") != sharedVolumeTag("att_one") || sharedVolumeTag("att_one") == sharedVolumeTag("att_two") {
		t.Fatal("attachment tags must be deterministic and attachment-specific")
	}
}

func TestSharedVolumeRejectsCredentialPayload(t *testing.T) {
	for _, payload := range [][]byte{
		[]byte(`{"attachmentId":"att_1","accessKey":"not-allowed"}`),
		[]byte(`{"nested":{"secret_key":"not-allowed"}}`),
		[]byte(`{"token":"not-allowed"}`),
	} {
		if err := rejectSharedVolumePayloadCredentials(payload); err == nil {
			t.Fatalf("credential payload accepted: %s", payload)
		}
	}
	if err := rejectSharedVolumePayloadCredentials([]byte(`{"attachmentId":"att_1","volumeId":"vol_1"}`)); err != nil {
		t.Fatalf("ordinary payload rejected: %v", err)
	}
}

func TestSharedVolumeConfigNeverLeaksIntoChildEnvironment(t *testing.T) {
	t.Setenv("PT_VOLUME_S3_ACCESS_KEY", "only-in-config")
	t.Setenv("PT_VOLUME_S3_SECRET_KEY", "never-in-child")
	t.Setenv("PT_VOLUME_S3_ENDPOINT", "http://minio.local")
	for _, entry := range sharedVolumeProcessEnv() {
		if strings.HasPrefix(entry, "PT_VOLUME_S3_") {
			t.Fatalf("FUSE child inherited shared-volume setting %q", entry)
		}
	}
}

func TestSharedVolumeRcloneConfigIsRootOnly(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rclone.conf")
	c := sharedVolumeConfig{Endpoint: "http://127.0.0.1:9000", Region: "us-east-1", Bucket: "volumes", Prefix: "pt", AccessKey: "access", SecretKey: "secret"}
	if err := writeSharedVolumeRcloneConfig(path, c); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("config mode=%#o want 0600", info.Mode().Perm())
	}
}

func TestSharedVolumeFuseArgsUseBoundDataRootCache(t *testing.T) {
	hostMount := "/var/platinum/data/shared-volumes/attachments/att_1/mount"
	cacheDir := sharedVolumeCacheDir(hostMount)
	args := sharedVolumeFuseArgs(
		sharedVolumeConfig{Bucket: "volume-bucket"},
		"isolated/orgs/org_1/volumes/vol_1/data", hostMount, "/root-only/rclone.conf", cacheDir, true,
	)
	if got, want := cacheDir, "/var/platinum/data/shared-volumes/attachments/att_1/cache"; got != want {
		t.Fatalf("cache directory=%q want %q", got, want)
	}
	if got := sharedVolumeArgValue(args, "--cache-dir"); got != cacheDir {
		t.Fatalf("cache dir arg=%q want %q", got, cacheDir)
	}
	if got := sharedVolumeArgValue(args, "--vfs-cache-max-size"); got != sharedVolumeVFSCacheMaxSize {
		t.Fatalf("cache cap=%q want %q", got, sharedVolumeVFSCacheMaxSize)
	}
	if !strings.Contains(strings.Join(args, "\x00"), "--read-only") {
		t.Fatal("read-only attachment did not pass rclone's enforced read-only option")
	}
}

func TestSharedVolumeCHDeviceIDIsExplicitAndStable(t *testing.T) {
	m := &sharedVolumeMount{AttachmentID: "att_1", Tag: sharedVolumeTag("att_1"), SocketPath: "/jail/shared.sock"}
	arg := sharedVolumeAddFSArg(m)
	if !strings.Contains(arg, "id="+m.Tag+",") {
		t.Fatalf("add-fs lacks explicit device id: %q", arg)
	}
	if !strings.Contains(arg, "tag="+m.Tag+",") {
		t.Fatalf("add-fs lacks guest tag: %q", arg)
	}
	if got := sharedVolumeFSDeviceID(m); got != m.Tag {
		t.Fatalf("remove-device id=%q want %q", got, m.Tag)
	}
}

func TestSharedVolumeBootRecoveryIsAsynchronous(t *testing.T) {
	src := srcOf(t, "main.go")
	heartbeat := strings.Index(src, "go func() { defer guard(\"heartbeat\"); heartbeatLoop(ctx) }()")
	recovery := strings.Index(src, "go func() { defer guard(\"sharedVolumeRecovery\"); recoverSharedVolumes() }()")
	poll := strings.Index(src, "\tpollLoop(ctx)")
	if heartbeat < 0 || recovery < 0 || poll < 0 {
		t.Fatal("main no longer starts the heartbeat, asynchronous shared-volume recovery, and command poll loop")
	}
	if recovery < heartbeat || recovery > poll {
		t.Fatal("shared-volume recovery must start after heartbeat and before command polling blocks main")
	}
}
