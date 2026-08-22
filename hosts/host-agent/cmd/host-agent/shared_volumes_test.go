package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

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
