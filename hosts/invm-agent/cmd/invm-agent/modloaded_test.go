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
	old := sysModuleDir
	sysModuleDir = dir
	t.Cleanup(func() { sysModuleDir = old })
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
