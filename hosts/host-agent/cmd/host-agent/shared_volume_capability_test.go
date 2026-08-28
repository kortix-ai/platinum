package main

import (
	"bytes"
	"context"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAcceptedSharedVolumeCapabilityLogsOnlyTransitions(t *testing.T) {
	acceptedSharedVolumeCapability.Lock()
	oldSeen := acceptedSharedVolumeCapability.seen
	oldVersion := acceptedSharedVolumeCapability.version
	oldFingerprint := acceptedSharedVolumeCapability.fingerprint
	oldGatewayV := acceptedSharedVolumeCapability.gatewayV
	oldGatewayFingerprint := acceptedSharedVolumeCapability.gatewayFingerprint
	oldReason := acceptedSharedVolumeCapability.reason
	acceptedSharedVolumeCapability.seen = false
	acceptedSharedVolumeCapability.version = 0
	acceptedSharedVolumeCapability.fingerprint = ""
	acceptedSharedVolumeCapability.gatewayV = 0
	acceptedSharedVolumeCapability.gatewayFingerprint = ""
	acceptedSharedVolumeCapability.reason = ""
	acceptedSharedVolumeCapability.Unlock()
	t.Cleanup(func() {
		acceptedSharedVolumeCapability.Lock()
		acceptedSharedVolumeCapability.seen = oldSeen
		acceptedSharedVolumeCapability.version = oldVersion
		acceptedSharedVolumeCapability.fingerprint = oldFingerprint
		acceptedSharedVolumeCapability.gatewayV = oldGatewayV
		acceptedSharedVolumeCapability.gatewayFingerprint = oldGatewayFingerprint
		acceptedSharedVolumeCapability.reason = oldReason
		acceptedSharedVolumeCapability.Unlock()
	})
	var out bytes.Buffer
	oldWriter := log.Writer()
	log.SetOutput(&out)
	t.Cleanup(func() { log.SetOutput(oldWriter) })

	body := map[string]any{
		"sharedVolumeV":                       1,
		"sharedVolumeConfigFingerprint":       strings.Repeat("a", 64),
		"sharedVolumeWriteGatewayV":           0,
		"sharedVolumeWriteGatewayFingerprint": nil,
	}
	noteAcceptedSharedVolumeCapability(body, "ready")
	noteAcceptedSharedVolumeCapability(body, "ready")
	if got := strings.Count(out.String(), "[shared-volume] capability heartbeat accepted:"); got != 1 {
		t.Fatalf("accepted capability log count=%d, want one transition: %s", got, out.String())
	}
	if !strings.Contains(out.String(), "sharedVolumeV=1 storageFingerprint="+strings.Repeat("a", 64)+" gatewayV=0 gatewayFingerprint=null") {
		t.Fatalf("accepted capability log misses the non-secret rollout contract: %s", out.String())
	}
	// Gateway drift is an admission change too. It must be observable once, but
	// a steady five-second heartbeat must not turn the journal into a log flood.
	body["sharedVolumeWriteGatewayV"] = 1
	body["sharedVolumeWriteGatewayFingerprint"] = strings.Repeat("b", 64)
	noteAcceptedSharedVolumeCapability(body, "ready")
	noteAcceptedSharedVolumeCapability(body, "ready")
	if got := strings.Count(out.String(), "[shared-volume] capability heartbeat accepted:"); got != 2 {
		t.Fatalf("gateway capability transition log count=%d, want two transitions: %s", got, out.String())
	}
	body["sharedVolumeV"] = 0
	body["sharedVolumeConfigFingerprint"] = nil
	body["sharedVolumeWriteGatewayV"] = 0
	body["sharedVolumeWriteGatewayFingerprint"] = nil
	noteAcceptedSharedVolumeCapability(body, "rclone-incompatible")
	if got := strings.Count(out.String(), "[shared-volume] capability heartbeat accepted:"); got != 3 {
		t.Fatalf("capability retraction was not logged exactly once: %s", out.String())
	}
	if !strings.Contains(out.String(), "sharedVolumeV=0 storageFingerprint=null gatewayV=0 gatewayFingerprint=null reason=rclone-incompatible") {
		t.Fatalf("capability retraction did not carry its stable reason code: %s", out.String())
	}
}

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

func TestCanonicalSharedVolumeEndpointRetainsIPv6AndPathParameters(t *testing.T) {
	got, err := canonicalSharedVolumeEndpoint("HTTP://[::1]:80/api;v=1/")
	if err != nil {
		t.Fatal(err)
	}
	if want := "http://[::1]/api;v=1"; got != want {
		t.Fatalf("canonical endpoint=%q want %q", got, want)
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

func TestSharedVolumeAttachmentRootRequiresRealPrivateDirectory(t *testing.T) {
	root := t.TempDir()
	attachmentRoot := filepath.Join(root, "shared-volumes", "attachments")
	if err := os.MkdirAll(attachmentRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if !sharedVolumeAttachmentRootReadyForOwner(root, uint32(os.Getuid()), uint32(os.Getgid())) {
		t.Fatal("private attachment root was rejected")
	}
	wrongUID := uint32(os.Getuid()) + 1
	if sharedVolumeAttachmentRootReadyForOwner(root, wrongUID, uint32(os.Getgid())) {
		t.Fatal("attachment root owned by a different user was accepted")
	}
	if err := os.Chmod(attachmentRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if sharedVolumeAttachmentRootReadyForOwner(root, uint32(os.Getuid()), uint32(os.Getgid())) {
		t.Fatal("world-readable attachment root was accepted")
	}
	if err := os.RemoveAll(filepath.Join(root, "shared-volumes")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(attachmentRoot), 0o700); err != nil {
		t.Fatal(err)
	}
	target := t.TempDir()
	if err := os.Symlink(target, attachmentRoot); err != nil {
		t.Fatal(err)
	}
	if sharedVolumeAttachmentRootReadyForOwner(root, uint32(os.Getuid()), uint32(os.Getgid())) {
		t.Fatal("symlink attachment root was accepted")
	}
}

func TestSharedVolumeAppArmorRuleMustMatchDataRoot(t *testing.T) {
	root := t.TempDir()
	profile := filepath.Join(root, "profile")
	rule := filepath.Join(root, "local-rule")
	if err := os.WriteFile(profile, []byte("profile"), 0o600); err != nil {
		t.Fatal(err)
	}
	if sharedVolumeAppArmorRuleReady("/var/platinum/data", profile, rule, true) {
		t.Fatal("missing local rule was accepted while AppArmor is active")
	}
	valid := "# BEGIN PLATINUM SHARED VOLUMES\n/var/platinum/data/shared-volumes/attachments/**/mount/\n"
	if err := os.WriteFile(rule, []byte(valid), 0o600); err != nil {
		t.Fatal(err)
	}
	if !sharedVolumeAppArmorRuleReady("/var/platinum/data", profile, rule, true) {
		t.Fatal("matching managed AppArmor rule was rejected")
	}
	if sharedVolumeAppArmorRuleReady("/srv/platinum", profile, rule, true) {
		t.Fatal("rule for a different data root was accepted")
	}
	if !sharedVolumeAppArmorRuleReady("/srv/platinum", profile, rule, false) {
		t.Fatal("inactive AppArmor parser should not require a local rule")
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
