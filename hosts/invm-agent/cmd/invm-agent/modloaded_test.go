package main

import (
	"os"
	"path/filepath"
	"testing"
)

// The boot-path module load skips what the kernel already has: pt-init loaded
// it, or it is built in with parameters. Either way /sys/module names it.
func TestModuleLoadedReadsSysModule(t *testing.T) {
	dir := t.TempDir()
	old, oldDrv := sysModuleDir, sysVirtioDriversDir
	sysModuleDir, sysVirtioDriversDir = dir, t.TempDir()
	t.Cleanup(func() { sysModuleDir, sysVirtioDriversDir = old, oldDrv })
	if err := os.Mkdir(filepath.Join(dir, "vsock"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !moduleLoaded("vsock") {
		t.Fatal("a module with a /sys/module entry must count as loaded")
	}
	if moduleLoaded("vmw_vsock_virtio_transport") {
		t.Fatal("a module without a /sys/module entry must still be loaded from its file")
	}
}

// Built into the kernel (the Platinum guest kernel builds in vsock and virtiofs),
// a module has no /sys/module entry, but its virtio driver is registered.
func TestModuleLoadedSeesABuiltInVirtioDriver(t *testing.T) {
	old, oldDrv := sysModuleDir, sysVirtioDriversDir
	sysModuleDir, sysVirtioDriversDir = t.TempDir(), t.TempDir()
	t.Cleanup(func() { sysModuleDir, sysVirtioDriversDir = old, oldDrv })
	if moduleLoaded("vsock") || moduleLoaded("virtiofs") {
		t.Fatal("nothing registered yet: both must still be loaded from their files")
	}
	if err := os.Mkdir(filepath.Join(sysVirtioDriversDir, "vmw_vsock_virtio_transport"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, m := range []string{"vsock", "vmw_vsock_virtio_transport_common", "vmw_vsock_virtio_transport"} {
		if !moduleLoaded(m) {
			t.Fatalf("%s: a registered vsock transport means the chain is built in", m)
		}
	}
	if moduleLoaded("virtiofs") {
		t.Fatal("virtiofs has its own driver; the vsock one says nothing about it")
	}
	if moduleLoaded("virtio_net") {
		t.Fatal("a module with no driver mapping is still read from its file")
	}
}
