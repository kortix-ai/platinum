package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestSharedVolumeConfigFingerprintStableVector(t *testing.T) {
	c := sharedVolumeConfig{
		Endpoint: "HTTPS://S3.Example.Test:443/base/",
		Region:   "fr-par",
		Bucket:   "volume-bucket",
		Prefix:   "/shared-v1/",
	}
	fingerprint, err := sharedVolumeConfigFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	const want = "2fe13072970a7300bfdd5e28419fe4e9596ea94b5957cb9ef0ef770bc0071bfd"
	if fingerprint != want {
		t.Fatalf("fingerprint=%q want %q", fingerprint, want)
	}
	gatewayFingerprint, err := sharedVolumeWriteGatewayFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	const gatewayWant = "195f3886ae5ba8c63157653d6f8a21b274705ebdfb97795644fc765a8ee8cb52"
	if gatewayFingerprint != gatewayWant {
		t.Fatalf("write gateway fingerprint=%q want %q", gatewayFingerprint, gatewayWant)
	}
}

func TestSharedVolumeConfigFingerprintExcludesCredentials(t *testing.T) {
	a := sharedVolumeConfig{Endpoint: "s3.example.test", Region: "r", Bucket: "b", Prefix: "p", AccessKey: "first", SecretKey: "one"}
	b := a
	b.AccessKey, b.SecretKey = "second", "two"
	aFingerprint, err := sharedVolumeConfigFingerprint(a)
	if err != nil {
		t.Fatal(err)
	}
	bFingerprint, err := sharedVolumeConfigFingerprint(b)
	if err != nil {
		t.Fatal(err)
	}
	if aFingerprint != bFingerprint {
		t.Fatal("credential rotation changed non-secret storage fingerprint")
	}
}

func TestCanonicalSharedVolumeEndpointRejectsTopologyAmbiguity(t *testing.T) {
	for _, endpoint := range []string{"", "ftp://s3.example.test", "https://user@s3.example.test", "https://s3.example.test?bucket=other", "https://s3.example.test#other"} {
		if _, err := canonicalSharedVolumeEndpoint(endpoint); err == nil {
			t.Fatalf("endpoint %q unexpectedly accepted", endpoint)
		}
	}
}

func TestSharedVolumeCapabilityRequiresScopedRuntime(t *testing.T) {
	snapshotLaunchState(t)
	setLaunchMode(launchMode{SystemdRun: true, Reason: "pt-vms.slice not loaded"})
	if sharedVolumeScopedRuntimeAvailable() {
		t.Fatal("Shared capability treated an unloaded pt-vms.slice as scoped")
	}
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true})
	if !sharedVolumeScopedRuntimeAvailable() {
		t.Fatal("Shared capability rejected a ready pt-vms.slice")
	}
}

func TestSharedVolumeRcloneCompatibilityPinsVersionFlagsAndCaches(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rclone")
	if err := os.WriteFile(path, []byte("test"), 0o700); err != nil {
		t.Fatal(err)
	}
	oldLookPath, oldStat, oldOutput := sharedVolumeRcloneLookPath, sharedVolumeRcloneStat, sharedVolumeRcloneCommandOutput
	sharedVolumeRcloneProbe.Lock()
	oldPath, oldSize, oldMtimeNS, oldMode, oldValid := sharedVolumeRcloneProbe.path, sharedVolumeRcloneProbe.size, sharedVolumeRcloneProbe.mtimeNS, sharedVolumeRcloneProbe.mode, sharedVolumeRcloneProbe.valid
	sharedVolumeRcloneProbe.path, sharedVolumeRcloneProbe.size, sharedVolumeRcloneProbe.mtimeNS, sharedVolumeRcloneProbe.mode, sharedVolumeRcloneProbe.valid = "", 0, 0, 0, false
	sharedVolumeRcloneProbe.Unlock()
	t.Cleanup(func() {
		sharedVolumeRcloneLookPath, sharedVolumeRcloneStat, sharedVolumeRcloneCommandOutput = oldLookPath, oldStat, oldOutput
		sharedVolumeRcloneProbe.Lock()
		sharedVolumeRcloneProbe.path, sharedVolumeRcloneProbe.size, sharedVolumeRcloneProbe.mtimeNS, sharedVolumeRcloneProbe.mode, sharedVolumeRcloneProbe.valid = oldPath, oldSize, oldMtimeNS, oldMode, oldValid
		sharedVolumeRcloneProbe.Unlock()
	})
	sharedVolumeRcloneLookPath = func(string) (string, error) { return path, nil }
	sharedVolumeRcloneStat = os.Stat

	version := "rclone v1.60.1\n"
	mountHelp := "--vfs-handle-caching\n"
	globalHelp := "--rc-addr\n"
	calls := 0
	sharedVolumeRcloneCommandOutput = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		calls++
		if len(args) == 1 && args[0] == "version" {
			return []byte(version), nil
		}
		if len(args) == 2 && args[0] == "mount" && args[1] == "--help" {
			return []byte(mountHelp), nil
		}
		if len(args) == 2 && args[0] == "help" && args[1] == "flags" {
			return []byte(globalHelp), nil
		}
		return nil, errors.New("unexpected rclone probe")
	}
	if sharedVolumeRcloneCompatible() {
		t.Fatal("legacy rclone 1.60 was accepted")
	}

	sharedVolumeRcloneProbe.Lock()
	sharedVolumeRcloneProbe.path = ""
	sharedVolumeRcloneProbe.Unlock()
	version = "rclone v1.75.0\n"
	calls = 0
	if !sharedVolumeRcloneCompatible() {
		t.Fatal("pinned rclone 1.75 with required flags was rejected")
	}
	if calls != 3 {
		t.Fatalf("probe calls=%d want version+mount-help+global-help", calls)
	}
	if !sharedVolumeRcloneCompatible() || calls != 3 {
		t.Fatalf("unchanged rclone identity must use cached compatible result; calls=%d", calls)
	}

	sharedVolumeRcloneProbe.Lock()
	sharedVolumeRcloneProbe.path = ""
	sharedVolumeRcloneProbe.Unlock()
	mountHelp = ""
	if sharedVolumeRcloneCompatible() {
		t.Fatal("rclone missing --vfs-handle-caching was accepted")
	}

	sharedVolumeRcloneProbe.Lock()
	sharedVolumeRcloneProbe.path = ""
	sharedVolumeRcloneProbe.Unlock()
	mountHelp = "--vfs-handle-caching\n"
	globalHelp = ""
	if sharedVolumeRcloneCompatible() {
		t.Fatal("rclone missing --rc-addr was accepted")
	}
}
