package main

// Staging the boot env must not die because its directory vanished.
//
// Prod 2026-08-09 produced a run of customer-visible failures:
//
//   [failed_start] inject boot environment: stage env file:
//   open /var/platinum/data/vms/sbx_…/env: no such file or directory
//
// The jail dir IS created earlier in the create path, so it was removed
// mid-create — almost certainly a cleanup from a previous attempt on the same
// sandbox, on a host that was churning through failed creates at load 29 with
// sandboxes stuck in provisioning.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEnvStagingRecreatesAVanishedJailDir(t *testing.T) {
	// THE PROD FAILURE. The directory is gone by the time we stage.
	jail := filepath.Join(t.TempDir(), "vms", "sbx_01TEST")
	// deliberately NOT created
	overlay := filepath.Join(t.TempDir(), "overlay.ext4")
	err := writeEnvIntoOverlay(overlay, map[string]string{"FOO": "bar"}, jail)
	// debugfs is absent in CI, so the ext4 write below will fail — but it must
	// fail THERE, not at staging. Anything mentioning the staged env file means
	// we never got past the missing directory.
	if err != nil && strings.Contains(err.Error(), "stage env file") {
		t.Fatalf("still dies on a missing jail dir: %v", err)
	}
	if _, statErr := os.Stat(jail); statErr != nil {
		t.Fatalf("jail dir was not created: %v", statErr)
	}
}

func TestEnvStagingIsANoOpWithoutEnv(t *testing.T) {
	// No env means no staging and no directory creation — the common path must
	// not start making directories as a side effect.
	jail := filepath.Join(t.TempDir(), "vms", "sbx_01TEST")
	if err := writeEnvIntoOverlay("/nonexistent.ext4", nil, jail); err != nil {
		t.Fatalf("empty env should be a no-op, got %v", err)
	}
	if _, err := os.Stat(jail); !os.IsNotExist(err) {
		t.Fatal("no-op path created the jail dir anyway")
	}
}

func TestEnvStagingLeavesAnExistingDirAlone(t *testing.T) {
	// MkdirAll on an existing directory must not disturb what is already there —
	// the jail holds the sandbox's CA key.
	jail := t.TempDir()
	secret := filepath.Join(jail, "egress-ca.key")
	if err := os.WriteFile(secret, []byte("private"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = writeEnvIntoOverlay(filepath.Join(t.TempDir(), "o.ext4"), map[string]string{"A": "b"}, jail)
	got, err := os.ReadFile(secret)
	if err != nil || string(got) != "private" {
		t.Fatalf("existing jail contents disturbed: %q %v", got, err)
	}
}
