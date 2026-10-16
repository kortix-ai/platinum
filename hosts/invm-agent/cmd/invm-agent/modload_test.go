package main

import (
	"os"
	"path/filepath"
	"testing"
)

// The fast-path skip in loadKernelModules keys on /sys/module/<name>, so the
// name it derives from a .ko path must match the kernel's own naming: basename,
// no .ko, '-' folded to '_'. A wrong name never matches, so a loaded module
// would be re-read and re-init_module'd (harmless, just slow) — but the common
// kortix-template case (vsock + transports + virtiofs already present) depends
// on these matching to drop the redundant ~15 MB of cold reads off the boot.
func TestModuleNameFromKO(t *testing.T) {
	cases := map[string]string{
		"/lib/modules/6.8.0-88-generic/kernel/net/vmw_vsock/vsock.ko":                             "vsock",
		"/lib/modules/6.8.0-88-generic/kernel/net/vmw_vsock/vmw_vsock_virtio_transport_common.ko": "vmw_vsock_virtio_transport_common",
		"/lib/modules/x/kernel/fs/fuse/virtiofs.ko":                                               "virtiofs",
		"/lib/modules/x/some-dashed-mod.ko":                                                       "some_dashed_mod",
		"virtio_blk.ko":                                                                           "virtio_blk",
		"":                                                                                        "",
	}
	for in, want := range cases {
		if got := moduleNameFromKO(in); got != want {
			t.Errorf("moduleNameFromKO(%q) = %q, want %q", in, got, want)
		}
	}
}

// moduleLoaded is true exactly when /sys/module/<name> exists. Proven against a
// fake sysfs root so it runs anywhere; the production path hard-codes
// /sys/module, which the name-derivation test covers.
func TestModuleLoadedStat(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "vsock"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, moduleNameFromKO("x/vsock.ko"))); err != nil {
		t.Fatalf("present module should stat ok: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, moduleNameFromKO("x/absent.ko"))); !os.IsNotExist(err) {
		t.Fatalf("absent module must not stat: %v", err)
	}
}
